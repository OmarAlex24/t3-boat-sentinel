import { isAuthMcpClientAccess, mcpClientScopes } from "./auth.ts";
import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "./hub-attachments.ts";
import type { HubSharedPeerRpc } from "./hub-shared-peer-rpc.ts";
import { parseSharedPeerLinkInput, type HubSharedPeers } from "./hub-shared-peers.ts";
import type { TerminalBridge, TerminalClientSocket, TerminalRpcExit } from "./hub-terminals.ts";
import { PeerLinkFailure } from "./peer-link-client.ts";
import type { HubPeerOwnerRecord, HubSandboxRecord, StateStore } from "./state.ts";

/**
 * `peerLinks.*` for a Hub of many chat VMs. Each VM is its own T3 environment with its own links to
 * other environments; the Hub lists them together, remembers which VM holds which link (also while
 * it sleeps), and sends every link action to that VM only.
 *
 * With `hub.sharedPeerLinks` a new link is the Hub's own instead (`HubSharedPeers`): listed once, and
 * managed and read here without any VM. The links VMs hold through it are never shown as theirs.
 */

const PEER_LINK_TAGS = new Set([
  "peerLinks.list",
  "peerLinks.names",
  "peerLinks.link",
  "peerLinks.unlink",
  "peerLinks.answerRequest",
  "peerLinks.subscribeThread",
  "peerLinks.threadHistoryPage",
  "peerLinks.threadItem",
  "peerLinks.pairClient",
  "peerLinks.pairLink",
]);
const THREAD_READ_TAGS = new Set(["peerLinks.subscribeThread", "peerLinks.threadHistoryPage", "peerLinks.threadItem"]);

/** Permission T3 requires for link management (`access:write`), and for thread commands (`orchestration:operate`). */
export const LINK_MANAGE_PERMISSION = "access:write";
export const ORCHESTRATION_OPERATE_PERMISSION = "orchestration:operate";

const FANOUT_TIMEOUT_MS = 10_000;
const LINK_ACTION_TIMEOUT_MS = 60_000;
/** How long an approved link request waits for its chat's VM to be linked through the Hub. */
const SHARED_ANSWER_TIMEOUT_MS = 45_000;

/** A Git bundle a thread handoff sends (T3's attachment limit). */
export const PEER_HANDOFF_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** Any other request on a peer route. */
export const PEER_HELPER_MAX_BYTES = 16 * 1024 * 1024;

export type PeerRoute = { ok: true; maxBodyBytes: number } | { ok: false; status: 403 | 404 };

const PEER_ROUTES: Record<string, readonly string[]> = {
  "/.well-known/t3/environment": ["GET", "HEAD"],
  "/.well-known/oauth-authorization-server": ["GET", "HEAD"],
  "/.well-known/oauth-protected-resource": ["GET", "HEAD"],
  "/.well-known/oauth-protected-resource/mcp": ["GET", "HEAD"],
  "/oauth/mcp/register": ["POST"],
  "/oauth/mcp/authorize": ["GET", "POST"],
  "/oauth/mcp/decision": ["POST"],
  "/oauth/mcp/approval": ["GET", "POST"],
  "/oauth/mcp/token": ["POST"],
  "/oauth/mcp/revoke": ["POST"],
  "/mcp": ["GET", "POST", "DELETE"],
  "/api/peer-link/client-pairing": ["POST"],
  "/api/links/thread/stream": ["GET"],
  "/api/links/thread/history": ["GET"],
  "/api/links/thread/item": ["GET"],
};
const PEER_PREFIXES = ["/api/links/", "/api/peer-link/", "/oauth/mcp/"];

/**
 * The allowlist of routes another environment uses to reach a private (NAT) peer through the Hub:
 * discovery, pairing, MCP, linked-thread reads and the signed handoff upload (up to 50 MiB). Every
 * other peer-scoped path is 404, and any non-peer endpoint 403.
 */
export function privatePeerRoute(method: string, pathname: string): PeerRoute {
  const m = method.toUpperCase();
  if (pathname.startsWith(ATTACHMENT_UPLOAD_ROUTE_PREFIX)) {
    const token = pathname.slice(ATTACHMENT_UPLOAD_ROUTE_PREFIX.length);
    return m === "POST" && /^[A-Za-z0-9_-]+$/.test(token) ? { ok: true, maxBodyBytes: PEER_HANDOFF_UPLOAD_MAX_BYTES } : { ok: false, status: 404 };
  }
  const methods = PEER_ROUTES[pathname];
  if (methods) return methods.includes(m) ? { ok: true, maxBodyBytes: PEER_HELPER_MAX_BYTES } : { ok: false, status: 404 };
  return { ok: false, status: PEER_PREFIXES.some((p) => pathname.startsWith(p)) ? 404 : 403 };
}

/** True for a path only peers use (served by the allowlist, never proxied to an arbitrary VM). */
export function isPeerScopedPath(pathname: string): boolean {
  return PEER_PREFIXES.some((p) => pathname.startsWith(p));
}

/** A body over `maxBytes` by its `content-length`; a chunked body is bounded by `readBoundedBody`. */
export function declaredBodyTooLarge(req: Request, maxBytes: number): boolean {
  const raw = req.headers.get("content-length");
  return raw !== null && (!/^\d+$/.test(raw) || Number(raw) > maxBytes);
}

/** Reads a request body, giving up (null) past `maxBytes` instead of buffering it all. */
export async function readBoundedBody(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (declaredBodyTooLarge(req, maxBytes)) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** A bridge that can abort a unary call (`HubVmBridge`). */
export interface PeerBridge extends TerminalBridge {
  callUnary(tag: string, payload: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<TerminalRpcExit>;
}

/** T3's `EnvironmentAuthorizationError` for a missing permission (`authScopeRequiredResponse`). */
export function authorizationError(permission: string, message: string): Record<string, unknown> {
  return { _tag: "EnvironmentAuthorizationError", message, requiredScope: permission, requiredPermission: permission };
}

/** Gives a link id to every entry whose destination another VM also links; entries keep the id they had. */
export function assignPeerLinkIds(owners: HubPeerOwnerRecord[]): HubPeerOwnerRecord[] {
  const sources = new Map<string, Set<string>>();
  for (const o of owners) sources.set(o.environmentId, (sources.get(o.environmentId) ?? new Set()).add(o.source));
  return owners.map((o) =>
    o.linkId || (sources.get(o.environmentId)?.size ?? 0) < 2 ? o : { ...o, linkId: `${o.environmentId}@${o.source}` },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function errorOf(exit: TerminalRpcExit): Record<string, unknown> | null {
  if (exit._tag !== "Failure" || !Array.isArray(exit.cause)) return null;
  const fail = exit.cause.find((c) => isRecord(c) && c._tag === "Fail") as { error?: unknown } | undefined;
  return isRecord(fail?.error) ? fail.error : null;
}

export interface HubPeerLinksDeps {
  state: StateStore;
  getSandbox(sandboxId: string): HubSandboxRecord | undefined;
  threadToSandbox(threadId: string): string | undefined;
  /** True for the id a chat VM's link to this same Hub goes by: never listed, named or managed. */
  isSelfLink?(environmentId: string): boolean;
  /** Environments linked once for the whole Hub, and `peerLinks.*` for them. */
  shared?: { peers: HubSharedPeers; rpc: HubSharedPeerRpc };
  /** Running VMs with an open bridge, by sandbox id; a sleeping, parked or busy-sleeping VM is never one. */
  openBridges(): Array<{ sandbox: HubSandboxRecord; bridge: PeerBridge }>;
  /** Wakes an idle-sleeping VM; refuses a parked or gone one. */
  wakeSandbox(sandboxId: string): Promise<HubSandboxRecord>;
  ensureBridgeOpen(sandbox: HubSandboxRecord): Promise<PeerBridge>;
  isDestroying(sandboxId: string): boolean;
  /** How a VM is told apart when two link the same environment (its chat's title). */
  sandboxLabel(sandboxId: string): string;
  /** The VM this client last used, for a link it creates from no chat. */
  lastActiveSandbox(clientId: string): string | undefined;
  clientPermissions(clientId: string): readonly string[];
  /** The chat-bound forward (never another chat's VM; typed error when parked or gone). */
  forwardToThreadVm(
    ws: TerminalClientSocket,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
    threadId: string,
  ): Promise<void>;
  sendExit(socket: TerminalClientSocket, requestId: string | number, exit: TerminalRpcExit): void;
  sendExitSuccess(socket: TerminalClientSocket, requestId: string | number, value: unknown): void;
  sendExitFail(socket: TerminalClientSocket, requestId: string | number, error: Record<string, unknown>): void;
}

type OwnerLookup =
  | { kind: "owner"; owner: HubPeerOwnerRecord }
  | { kind: "ambiguous"; owners: HubPeerOwnerRecord[] }
  | { kind: "unknown" };

export class HubPeerLinks {
  private readonly operations = new WeakMap<object, Map<string, AbortController>>();

  constructor(private readonly deps: HubPeerLinksDeps) {}

  handlesTag(tag: string): boolean {
    return PEER_LINK_TAGS.has(tag);
  }

  owners(): HubPeerOwnerRecord[] {
    return this.deps.state.getHub()?.peerOwners ?? [];
  }

  /** The real destination of an id a client sent: a link id this Hub gave, or an environment id. */
  destinationOf(id: string): string {
    return this.owners().find((o) => o.linkId === id)?.environmentId ?? id;
  }

  /** Aborts a fan-out or a wait this request started; true when there was one. */
  handleInterrupt(ws: object, reqKey: string): boolean {
    const ops = this.operations.get(ws);
    const controller = ops?.get(reqKey);
    if (!controller) return false;
    controller.abort();
    ops!.delete(reqKey);
    return true;
  }

  handleClientClose(ws: object): void {
    for (const controller of this.operations.get(ws)?.values() ?? []) controller.abort();
    this.operations.delete(ws);
  }

  /** An abort signal for this request, ended by `Interrupt` or the client's disconnect. */
  beginOperation(ws: object, reqKey: string): { signal: AbortSignal; end: () => void } {
    let ops = this.operations.get(ws);
    if (!ops) {
      ops = new Map();
      this.operations.set(ws, ops);
    }
    ops.get(reqKey)?.abort();
    const controller = new AbortController();
    ops.set(reqKey, controller);
    return {
      signal: controller.signal,
      end: () => {
        if (ops!.get(reqKey) === controller) ops!.delete(reqKey);
      },
    };
  }

  async handleRequest(
    ws: TerminalClientSocket,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
  ): Promise<void> {
    const p = isRecord(payload) ? payload : {};
    if (tag === "peerLinks.list" || tag === "peerLinks.names") {
      await this.serveListing(ws, reqId, tag);
      return;
    }
    const shared = this.deps.shared;
    const sharedId = typeof p.environmentId === "string" && shared?.peers.owns(p.environmentId) ? p.environmentId : undefined;
    if (THREAD_READ_TAGS.has(tag)) {
      if (shared && sharedId) await shared.rpc.readThread(ws, reqId, tag, sharedId, p);
      else await this.routeThreadRead(ws, reqId, tag, p, headers);
      return;
    }

    // Link management: `access:write`, and for `pairLink` the scopes of the access it grants
    const needed = tag === "peerLinks.pairLink" ? [LINK_MANAGE_PERMISSION, ...(isAuthMcpClientAccess(p.access) ? mcpClientScopes(p.access) : [])] : [LINK_MANAGE_PERMISSION];
    const perms = this.deps.clientPermissions(ws.data.clientId ?? "");
    const missing = needed.find((perm) => !perms.includes(perm));
    if (missing) {
      this.deps.sendExitFail(ws, reqId, authorizationError(missing, "This device cannot manage linked environments."));
      return;
    }

    if (tag === "peerLinks.answerRequest") {
      const threadId = typeof p.threadId === "string" ? p.threadId : "";
      if (!threadId) {
        this.deps.sendExitFail(ws, reqId, { _tag: "PeerLinkRequestError", reason: "not_found" });
        return;
      }
      const answer = isRecord(p.answer) ? p.answer : null;
      if (shared && answer && (await this.answerShared(ws, reqId, p, answer, headers, threadId))) return;
      const forwarded =
        answer && typeof answer.environmentId === "string"
          ? { ...p, answer: { ...answer, environmentId: this.destinationOf(answer.environmentId) } }
          : p;
      await this.deps.forwardToThreadVm(ws, reqId, tag, forwarded, headers, threadId);
      // A `link` or `use-existing` answer may have added a link on that VM
      const sandboxId = this.deps.threadToSandbox(threadId);
      if (sandboxId) void this.refreshSandbox(sandboxId);
      return;
    }
    if (tag === "peerLinks.link") {
      if (shared?.peers.enabled) await shared.rpc.link(ws, reqId, p);
      else await this.createLink(ws, reqId, p);
      return;
    }
    if (shared && sharedId) {
      if (tag === "peerLinks.unlink") await shared.rpc.unlink(ws, reqId, sharedId);
      else await shared.rpc.pair(ws, reqId, sharedId, tag === "peerLinks.pairLink" && isAuthMcpClientAccess(p.access) ? p.access : undefined);
      return;
    }
    // `unlink`, `pairClient`, `pairLink`: the VM holding that link, never another VM's link to the same place
    await this.routeOwnedLinkAction(ws, reqId, tag, p);
  }

  /**
   * A person's answer to an agent's `t3_environment_link`. With sharing on, approving one links the
   * environment for the whole Hub, and the chat's T3 is told to use that link: no VM is ever sent the
   * pairing code. False for an answer that is the VM's alone.
   *
   * A link that could not be made leaves the request open, so a new code can be tried on the same card.
   * Its reason goes in an `EnvironmentAuthorizationError`, the only error of this call with a message of
   * its own (`PeerLinkRequestError` has four fixed ones).
   */
  private async answerShared(
    ws: TerminalClientSocket,
    reqId: string | number,
    p: Record<string, unknown>,
    answer: Record<string, unknown>,
    headers: unknown,
    threadId: string,
  ): Promise<boolean> {
    const { peers, rpc } = this.deps.shared!;
    const existing = answer.type === "use-existing" && typeof answer.environmentId === "string" && peers.owns(answer.environmentId) ? answer.environmentId : undefined;
    if (!existing && !(answer.type === "link" && peers.enabled)) return false;
    const refuse = (message: string) => this.deps.sendExitFail(ws, reqId, authorizationError(LINK_MANAGE_PERMISSION, message));
    const sandboxId = this.deps.threadToSandbox(threadId);
    const sb = sandboxId ? this.deps.getSandbox(sandboxId) : undefined;
    // No VM for it, or a parked one: the ordinary path gives the typed answer
    if (!sandboxId || !sb || sb.parkedAt) return false;
    if (!peers.wantedFor(sb.threadIds)) {
      refuse("Another agent started this chat, so it cannot use the environments shared by this Hub. Link it from a chat you started.");
      return true;
    }
    if (sb.phase === "running" && !sb.sharedPeers) {
      refuse("This chat's VM started before this Hub shared linked environments. Let it sleep once, then answer again.");
      return true;
    }
    let environmentId = existing;
    if (!environmentId) {
      const [url, ...alternateUrls] = Array.isArray(answer.urls) ? answer.urls : [];
      const linked = await rpc.tryLink(
        parseSharedPeerLinkInput({ ...answer, url, alternateUrls, expectedEnvironmentId: answer.environmentId, expectedLabel: answer.label }),
      );
      if (linked instanceof PeerLinkFailure) {
        refuse(linked.message);
        return true;
      }
      environmentId = linked.environmentId;
    }
    if (!peers.isLinked(sandboxId, environmentId)) {
      try {
        if (!this.openBridgeFor(sandboxId)) await this.deps.ensureBridgeOpen(await this.deps.wakeSandbox(sandboxId));
      } catch {
        this.deps.sendExitFail(ws, reqId, { _tag: "PeerLinkRequestError", reason: "load_failed" });
        return true;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([peers.connect(sandboxId), new Promise<void>((resolve) => (timer = setTimeout(resolve, SHARED_ANSWER_TIMEOUT_MS)))]);
      clearTimeout(timer);
      if (!peers.isLinked(sandboxId, environmentId)) {
        refuse("The environment is linked to this Hub, but this chat's VM could not be given the link yet. Answer again in a moment.");
        return true;
      }
    }
    await this.deps.forwardToThreadVm(ws, reqId, "peerLinks.answerRequest", { ...p, answer: { type: "use-existing", environmentId } }, headers, threadId);
    return true;
  }

  // ── list / names ──────────────────────────────────────────────────────────────────────────────

  private async serveListing(ws: TerminalClientSocket, reqId: string | number, tag: "peerLinks.list" | "peerLinks.names"): Promise<void> {
    const op = this.beginOperation(ws, String(reqId));
    try {
      const [answers, sharedLinks] = await Promise.all([
        this.fanOut(tag, op.signal),
        (tag === "peerLinks.list" ? this.deps.shared?.peers.list() : this.deps.shared?.peers.names()) ?? [],
      ]);
      if (op.signal.aborted) return;
      for (const { sandboxId, links } of answers) this.rememberLinks(sandboxId, links);
      const owners = this.owners();
      const shared = (environmentId: string) => owners.filter((o) => o.environmentId === environmentId).length > 1;
      if (tag === "peerLinks.names") {
        // One name per destination; a sleeping VM's links still name theirs
        const names = new Map<string, string>(sharedLinks.map((link) => [link.environmentId, link.label]));
        for (const { links } of answers) {
          for (const link of links) if (!names.has(link.environmentId as string)) names.set(link.environmentId as string, String(link.label ?? ""));
        }
        for (const o of [...owners].sort((a, b) => a.source.localeCompare(b.source))) {
          if (!names.has(o.environmentId)) names.set(o.environmentId, o.label);
        }
        this.deps.sendExitSuccess(ws, reqId, { links: [...names].map(([environmentId, label]) => ({ environmentId, label })) });
        return;
      }
      const links: Array<Record<string, unknown>> = sharedLinks.map((link) => ({ ...link }));
      for (const { sandboxId, links: vmLinks } of answers) {
        for (const link of vmLinks) {
          const environmentId = link.environmentId as string;
          if (!shared(environmentId)) {
            links.push(link);
            continue;
          }
          const owner = owners.find((o) => o.source === sandboxId && o.environmentId === environmentId);
          links.push({
            ...link,
            environmentId: owner?.linkId ?? environmentId,
            label: `${String(link.label ?? "")} via ${this.deps.sandboxLabel(sandboxId)}`,
          });
        }
      }
      this.deps.sendExitSuccess(ws, reqId, { links });
    } finally {
      op.end();
    }
  }

  /** Asks every open VM at once; one that fails or is too slow is left out (its remembered links stay). */
  private async fanOut(tag: string, signal?: AbortSignal): Promise<Array<{ sandboxId: string; links: Array<Record<string, unknown>> }>> {
    const answers = await Promise.all(
      this.deps.openBridges().map(async ({ sandbox, bridge }) => {
        const exit = await bridge.callUnary(tag, {}, FANOUT_TIMEOUT_MS, signal).catch(() => null);
        if (exit?._tag !== "Success" || !isRecord(exit.value) || !Array.isArray(exit.value.links)) return null;
        return { sandboxId: sandbox.sandboxId, links: this.userLinks(sandbox.sandboxId, exit.value.links) };
      }),
    );
    return answers.filter((a): a is NonNullable<typeof a> => a !== null).sort((a, b) => a.sandboxId.localeCompare(b.sandboxId));
  }

  /** Replaces what this VM holds with what it just listed, keeping link ids already given. */
  private rememberLinks(sandboxId: string, links: Array<Record<string, unknown>>): void {
    if (!this.deps.getSandbox(sandboxId)) return;
    const before = this.owners();
    const kept = before.filter((o) => o.source !== sandboxId);
    const fresh = links.map((link) => {
      const environmentId = link.environmentId as string;
      const prev = before.find((o) => o.source === sandboxId && o.environmentId === environmentId);
      return {
        source: sandboxId,
        environmentId,
        label: typeof link.label === "string" ? link.label : (prev?.label ?? ""),
        ...(prev?.linkId ? { linkId: prev.linkId } : {}),
      };
    });
    this.saveOwners([...kept, ...fresh]);
  }

  private saveOwners(next: HubPeerOwnerRecord[]): void {
    const owners = assignPeerLinkIds([...next].sort((a, b) => a.source.localeCompare(b.source) || a.environmentId.localeCompare(b.environmentId)));
    if (JSON.stringify(owners) === JSON.stringify(this.owners())) return;
    this.deps.state.updateHub((h) => {
      if (owners.length > 0) h.peerOwners = owners;
      else delete h.peerOwners;
    });
  }

  /** Re-reads one VM's links after it changed them (best effort, never wakes it). */
  async refreshSandbox(sandboxId: string): Promise<void> {
    const open = this.deps.openBridges().find((b) => b.sandbox.sandboxId === sandboxId);
    if (!open) return;
    const exit = await open.bridge.callUnary("peerLinks.list", {}, FANOUT_TIMEOUT_MS).catch(() => null);
    if (exit?._tag !== "Success" || !isRecord(exit.value) || !Array.isArray(exit.value.links)) return;
    this.rememberLinks(sandboxId, this.userLinks(sandboxId, exit.value.links));
  }

  /** The links a VM listed that someone made in it, without those the Hub gave it. */
  private userLinks(sandboxId: string, links: unknown[]): Array<Record<string, unknown>> {
    return links.filter(
      (l): l is Record<string, unknown> =>
        isRecord(l) &&
        typeof l.environmentId === "string" &&
        l.environmentId !== "" &&
        !this.deps.isSelfLink?.(l.environmentId) &&
        !this.deps.shared?.peers.covers(sandboxId, l.environmentId),
    );
  }

  // ── Routing ───────────────────────────────────────────────────────────────────────────────────

  private lookup(id: string): OwnerLookup {
    const owners = this.owners();
    const byLinkId = owners.find((o) => o.linkId === id);
    if (byLinkId) return { kind: "owner", owner: byLinkId };
    const matching = owners.filter((o) => o.environmentId === id);
    if (matching.length === 1) return { kind: "owner", owner: matching[0] };
    return matching.length > 1 ? { kind: "ambiguous", owners: matching } : { kind: "unknown" };
  }

  private openBridgeFor(sandboxId: string): PeerBridge | undefined {
    return this.deps.openBridges().find((b) => b.sandbox.sandboxId === sandboxId)?.bridge;
  }

  /**
   * Linked-thread reads go to the VM holding the link: by link id, else (a thread URL naming only the
   * destination) a connected VM linking it, else the first by sandbox id. Sent once: a VM that refuses
   * the read is never retried under another VM's link.
   */
  private async routeThreadRead(
    ws: TerminalClientSocket,
    reqId: string | number,
    tag: string,
    p: Record<string, unknown>,
    headers: unknown,
  ): Promise<void> {
    const id = typeof p.environmentId === "string" ? p.environmentId : "";
    let found = id ? this.lookup(id) : ({ kind: "unknown" } as OwnerLookup);
    if (found.kind === "unknown" && id) {
      // Not remembered yet (a link made before this Hub knew): ask the open VMs once
      const op = this.beginOperation(ws, String(reqId));
      try {
        for (const { sandboxId, links } of await this.fanOut("peerLinks.list", op.signal)) this.rememberLinks(sandboxId, links);
        if (op.signal.aborted) return;
      } finally {
        op.end();
      }
      found = this.lookup(id);
    }
    const candidates = found.kind === "owner" ? [found.owner] : found.kind === "ambiguous" ? found.owners : [];
    const owner =
      candidates.find((o) => this.openBridgeFor(o.source)) ?? [...candidates].sort((a, b) => a.source.localeCompare(b.source))[0];
    if (!owner) {
      this.deps.sendExitFail(ws, reqId, {
        _tag: "PeerLinkThreadReadError",
        reason: "unknown_link",
        label: null,
        message: "No Boat VM is linked to the environment this thread is on.",
      });
      return;
    }
    const bridge = this.openBridgeFor(owner.source);
    if (!bridge) {
      // Reading never wakes a VM
      this.deps.sendExitFail(ws, reqId, {
        _tag: "PeerLinkThreadReadError",
        reason: "unreachable",
        label: owner.label || null,
        message: `The Boat VM linked to ${owner.label || "that environment"} is asleep. Open one of its chats to wake it.`,
      });
      return;
    }
    bridge.forwardToClient(ws, reqId, tag, { ...p, environmentId: owner.environmentId }, headers);
  }

  /** A new link goes to the VM this client last used, else the first open one; it never wakes one. */
  private async createLink(ws: TerminalClientSocket, reqId: string | number, p: Record<string, unknown>): Promise<void> {
    const open = this.deps.openBridges().sort((a, b) => a.sandbox.sandboxId.localeCompare(b.sandbox.sandboxId));
    const last = this.deps.lastActiveSandbox(ws.data.clientId ?? "");
    const target = open.find((b) => b.sandbox.sandboxId === last) ?? open[0];
    if (!target) {
      this.deps.sendExitFail(ws, reqId, {
        _tag: "PeerLinkError",
        reason: "unreachable",
        message: "Links are made from a running Boat VM, and none is running. Open a chat, then link again.",
      });
      return;
    }
    await this.callAndReply(ws, reqId, "peerLinks.link", p, target.sandbox.sandboxId, target.bridge);
  }

  private async routeOwnedLinkAction(ws: TerminalClientSocket, reqId: string | number, tag: string, p: Record<string, unknown>): Promise<void> {
    const id = typeof p.environmentId === "string" ? p.environmentId : "";
    const found = id ? this.lookup(id) : ({ kind: "unknown" } as OwnerLookup);
    if (found.kind !== "owner") {
      this.deps.sendExitFail(ws, reqId, {
        _tag: "PeerLinkError",
        reason: "unknown_link",
        message:
          found.kind === "ambiguous"
            ? "More than one Boat VM links this environment. Pick the link from the list again."
            : "No Boat VM holds this link.",
      });
      return;
    }
    const { owner } = found;
    const sb = this.deps.getSandbox(owner.source);
    if (!sb || this.deps.isDestroying(owner.source)) {
      this.deps.sendExitFail(ws, reqId, { _tag: "PeerLinkError", reason: "unknown_link", message: "The Boat VM holding this link no longer exists." });
      return;
    }
    if (sb.parkedAt) {
      this.deps.sendExitFail(ws, reqId, {
        _tag: "PeerLinkError",
        reason: "unreachable",
        message: "The Boat VM holding this link is parked with its settled chats. Reopen one of them first.",
      });
      return;
    }
    let bridge = this.openBridgeFor(owner.source);
    if (!bridge) {
      // A link action needs its VM: wake an idle-sleeping one, unless the client gives up first
      const op = this.beginOperation(ws, String(reqId));
      try {
        bridge = await abortable(
          (async () => this.deps.ensureBridgeOpen(await this.deps.wakeSandbox(owner.source)))(),
          op.signal,
        );
      } catch (err) {
        if (op.signal.aborted) return;
        this.deps.sendExitFail(ws, reqId, { _tag: "PeerLinkError", reason: "unreachable", message: err instanceof Error ? err.message : String(err) });
        return;
      } finally {
        op.end();
      }
    }
    await this.callAndReply(ws, reqId, tag, { ...p, environmentId: owner.environmentId }, owner.source, bridge);
  }

  /** One call on one VM; its answer (or typed error) goes back as is, then that VM's links are re-read. */
  private async callAndReply(
    ws: TerminalClientSocket,
    reqId: string | number,
    tag: string,
    payload: Record<string, unknown>,
    sandboxId: string,
    bridge: PeerBridge,
  ): Promise<void> {
    const op = this.beginOperation(ws, String(reqId));
    let exit: TerminalRpcExit;
    try {
      exit = await bridge.callUnary(tag, payload, LINK_ACTION_TIMEOUT_MS, op.signal);
    } finally {
      op.end();
    }
    if (op.signal.aborted) return;
    if (exit._tag === "Success" && tag === "peerLinks.unlink" && isRecord(exit.value) && exit.value.removed === true) {
      const environmentId = payload.environmentId;
      this.saveOwners(this.owners().filter((o) => !(o.source === sandboxId && o.environmentId === environmentId)));
    }
    this.deps.sendExit(ws, reqId, exit);
    if (exit._tag === "Success" || errorOf(exit)?._tag === "PeerLinkError") void this.refreshSandbox(sandboxId);
  }
}

/** Waits for `promise` unless `signal` aborts first (the work itself goes on: a wake is shared). */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("interrupted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("interrupted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

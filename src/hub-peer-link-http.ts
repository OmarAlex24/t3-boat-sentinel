import { createHash } from "node:crypto";
import {
  AUTH_STANDARD_CLIENT_SCOPES,
  authenticateToken,
  extractBearer,
  isAuthMcpClientAccess,
  renewPeerLinkExpiry,
  type AuthMcpClientAccess,
  type ClientCredentialRecord,
  type SlotAuth,
} from "./auth.ts";
import { readBoundedBody } from "./hub-peer-links.ts";
import type { TerminalRpcExit } from "./hub-terminals.ts";
import { applySecurityHeaders, clientIpFromRequest, rateLimitedResponse, type AuthRateLimiter } from "./security.ts";
import type { HubSandboxRecord, StateStore } from "./state.ts";

/**
 * The Hub as a peer link's destination: another T3 environment linked to it reads its threads
 * (`linkThreadStream`) and asks it to pair a client or another link (`linkClientPairing`,
 * `linkPairingForLink`), matching T3 Code's `linkThreadHttp.ts` and `peer/http.ts`.
 *
 * A chat whose VM runs is read from that VM; any other chat (booting, asleep, parked, read only) from
 * the Hub's own copy, never waking its VM. An open stream on the Hub's copy moves to the VM on the
 * same connection once the VM is up.
 */

export const LINK_THREAD_STREAM_PATH = "/api/links/thread/stream";
export const LINK_THREAD_HISTORY_PATH = "/api/links/thread/history";
export const LINK_THREAD_ITEM_PATH = "/api/links/thread/item";
export const PEER_LINK_CLIENT_PAIRING_PATH = "/api/peer-link/client-pairing";
export const LINK_EXPIRES_AT_HEADER = "t3-link-expires-at";

/** T3's link pairing (`PeerClientPairingIssuer`): a client pairing lasts 3 minutes. */
export const LINK_CLIENT_PAIRING_TTL_MS = 3 * 60_000;
const CLIENT_PAIRING_MAX_BODY_BYTES = 64 * 1024;
const CLIENT_LABEL_MAX_CODE_POINTS = 80;
/** The label T3 gives the session of a link it made; the pairing names the environment without it. */
const LINK_SESSION_LABEL_PREFIX = "T3 Code · ";

const RATE_BUCKET = "hub-peer-link";
const RATE_MAX_FAILURES = 15;
const RATE_WINDOW_MS = 5 * 60_000;

const THREAD_NO_STORE = { "cache-control": "no-store" } as const;
const PAIRING_NO_STORE = { "cache-control": "no-store", pragma: "no-cache" } as const;
const SNAPSHOT_HASH = /^[a-f0-9]{64}$/;
const SYNCHRONIZED_EVENT = `data: ${JSON.stringify({ kind: "synchronized" })}\n\n`;
const encoder = new TextEncoder();

/** The bridge to a chat's VM a link read needs (`HubVmBridge`). */
export interface PeerLinkStreamBridge {
  isOpen(): boolean;
  openStream(
    tag: string,
    payload: unknown,
    onValues: (values: unknown[]) => void,
    onEnd: (exit?: TerminalRpcExit, transportFailure?: boolean) => void,
  ): string;
  sendInterrupt(upReqId: string): void;
  callUnary(tag: string, payload: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<TerminalRpcExit>;
}

/**
 * Where a linked environment reads a chat now: nowhere (unknown or deleted), the Hub's copy (served,
 * with `delegatedFrom`; null when it has none), or the chat's running VM.
 */
export type PeerThreadRead =
  | { kind: "missing" }
  | { kind: "local"; projection: Record<string, unknown> | null }
  | { kind: "running"; sandbox: HubSandboxRecord };

export interface HubPeerLinkHttpDeps {
  state: StateStore;
  auth: SlotAuth;
  rateLimiter?: AuthRateLimiter;
  readThread(threadId: string): PeerThreadRead;
  /** A turn item of the Hub's copy of a chat (booting placeholder or projection cache). */
  localTurnItem(threadId: string, itemId: string): unknown;
  ensureBridgeOpen(sandbox: HubSandboxRecord): Promise<PeerLinkStreamBridge>;
  /** The VM's bridge, if the Hub has one. */
  bridgeFor(sandboxId: string): PeerLinkStreamBridge | undefined;
  rewriteToHub(value: unknown, sandbox: HubSandboxRecord): unknown;
  /** A VM's thread stream item as served (a chat delegated over a peer link names its parent). */
  decorateStreamItem(threadId: string, item: unknown): unknown;
  broadcastAuthAccess(): void;
  /** Whether a chat VM's self-link still holds; undefined for any other client id. */
  selfLinkLive?(clientId: string): boolean | undefined;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

interface LinkThreadStream {
  clientId: string;
  threadId: string;
  subscribePayload: Record<string, unknown>;
  /** `ifSnapshotMatches`, until the first snapshot is sent. */
  snapshotHash: string | null;
  controller: ReadableStreamDefaultController<Uint8Array>;
  upstream: { bridge: PeerLinkStreamBridge; upReqId: string } | null;
  timers: Array<ReturnType<typeof setInterval>>;
  detachAbort: () => void;
  /** Runs once when the stream ends, whatever ended it. */
  onClosed: (() => void) | null;
  closed: boolean;
}

type FirstUpstreamEvent = { kind: "chunk" } | { kind: "end"; exit?: TerminalRpcExit } | { kind: "timeout" } | { kind: "aborted" };

export type Admitted = { client: ClientCredentialRecord; linkExpiresAt: string | undefined };

export class HubPeerLinkHttpHandler {
  /** `: ping` comment interval of an open thread stream (T3: 20 s). */
  heartbeatMs = 20_000;
  /** How often an open thread stream checks its link was not revoked (T3: 30 s). */
  revocationCheckMs = 30_000;
  /** How long a stream from a running VM waits for its first item before failing the read. */
  firstItemTimeoutMs = 30_000;
  /** Bound of a history page or turn item read from a VM. */
  upstreamTimeoutMs = 30_000;

  private readonly streams = new Set<LinkThreadStream>();
  /** Streams served from the Hub's copy, by thread. */
  private readonly localStreams = new Map<string, Set<LinkThreadStream>>();

  constructor(private readonly deps: HubPeerLinkHttpDeps) {}

  /** The route's response, or undefined for a request this handler does not serve. */
  async handleHttp(req: Request, url: URL): Promise<Response | undefined> {
    const path = url.pathname;
    if (req.method === "GET" && path === LINK_THREAD_STREAM_PATH) return this.handleThreadStream(req, url);
    if (req.method === "GET" && path === LINK_THREAD_HISTORY_PATH) return this.handleThreadHistory(req, url);
    if (req.method === "GET" && path === LINK_THREAD_ITEM_PATH) return this.handleThreadItem(req, url);
    if (req.method === "POST" && path === PEER_LINK_CLIENT_PAIRING_PATH) return this.handleClientPairing(req);
    return undefined;
  }

  /** Linked-thread reads for a self-link its own handler admitted; undefined for any other route (pairing included). */
  async handleAdmittedRead(req: Request, url: URL, admitted: Admitted): Promise<Response | undefined> {
    if (req.method !== "GET") return undefined;
    if (url.pathname === LINK_THREAD_STREAM_PATH) return this.handleThreadStream(req, url, admitted);
    if (url.pathname === LINK_THREAD_HISTORY_PATH) return this.handleThreadHistory(req, url, admitted);
    if (url.pathname === LINK_THREAD_ITEM_PATH) return this.handleThreadItem(req, url, admitted);
    return undefined;
  }

  /** Open thread streams (all, or a thread's). */
  streamCount(threadId?: string): number {
    if (threadId === undefined) return this.streams.size;
    let n = 0;
    for (const s of this.streams) if (s.threadId === threadId) n++;
    return n;
  }

  hasLocalStreams(threadId: string): boolean {
    return (this.localStreams.get(threadId)?.size ?? 0) > 0;
  }

  /** A newer Hub copy of a chat (served, sequence 0) for its streams on the Hub's copy. */
  pushLocalSnapshot(threadId: string, projection: Record<string, unknown> | null): void {
    if (!projection) return;
    for (const stream of this.localStreams.get(threadId) ?? []) {
      this.writeItem(stream, { kind: "snapshot", snapshotSequence: 0, projection });
    }
  }

  /** The chat's VM is up: its streams on the Hub's copy follow the VM, on the same connection. */
  handOff(threadId: string, sandbox: HubSandboxRecord): void {
    const local = this.localStreams.get(threadId);
    if (!local) return;
    this.localStreams.delete(threadId);
    const bridge = this.deps.bridgeFor(sandbox.sandboxId);
    for (const stream of local) {
      if (stream.closed) continue;
      // No VM to follow: the stream ends and the linked environment opens it again
      if (!bridge?.isOpen()) this.closeStream(stream, false);
      else this.attachUpstream(stream, sandbox, bridge);
    }
  }

  /** The VM created a booting chat under another id: its streams follow that id. */
  moveThread(fromThreadId: string, toThreadId: string): void {
    if (fromThreadId === toThreadId) return;
    const moving = this.localStreams.get(fromThreadId);
    if (!moving) return;
    this.localStreams.delete(fromThreadId);
    const target = this.localStreams.get(toThreadId) ?? new Set<LinkThreadStream>();
    for (const stream of moving) {
      stream.threadId = toThreadId;
      stream.subscribePayload = { ...stream.subscribePayload, threadId: toThreadId };
      target.add(stream);
    }
    this.localStreams.set(toThreadId, target);
  }

  /** The chat is gone: its open streams end (a new read answers `thread_not_found`). */
  closeThread(threadId: string): void {
    for (const stream of [...this.streams]) {
      if (stream.threadId === threadId) this.closeStream(stream, true);
    }
  }

  /** Ends the streams of links revoked or expired since they opened. */
  pruneRevokedClients(): void {
    for (const stream of [...this.streams]) {
      if (!this.stillLinked(stream.clientId)) this.closeStream(stream, true);
    }
  }

  stop(): void {
    for (const stream of [...this.streams]) this.closeStream(stream, true);
  }

  // ── Admission ─────────────────────────────────────────────────────────────────────────────────

  /**
   * T3's admission for link routes: no browser request (checked before any credential), then a
   * live peer-link session. Thread reads admit every access level; pairing only a full-access link.
   */
  private admit(req: Request, route: "thread" | "pairing"): Response | Admitted {
    if (req.headers.get("origin") !== null) {
      return route === "thread"
        ? threadRefusal(403, "origin_not_allowed")
        : pairingRefusal(403, "EnvironmentHttpForbiddenError", "This route does not accept browser requests.");
    }
    const ip = clientIpFromRequest(req);
    if (this.deps.rateLimiter) {
      const limit = this.deps.rateLimiter.check(RATE_BUCKET, ip, RATE_MAX_FAILURES, RATE_WINDOW_MS);
      if (!limit.allowed) return withHeaders(rateLimitedResponse(limit.retryAfterSecs), route === "thread" ? THREAD_NO_STORE : PAIRING_NO_STORE);
    }
    const token = extractBearer(req.headers);
    const client = token ? authenticateToken(this.deps.state.getHub()?.clients ?? [], token, { allowMcpOnly: true }) : null;
    // An interactive client's session (desktop, mobile) is never a link's
    if (!client || (!client.mcpOnly && !client.peerLink)) {
      this.deps.rateLimiter?.recordFailure(RATE_BUCKET, ip, RATE_WINDOW_MS);
      return route === "thread"
        ? threadRefusal(401, "unauthorized")
        : pairingRefusal(401, "EnvironmentHttpUnauthorizedError", "Only a linked environment's session is accepted here.");
    }
    this.deps.rateLimiter?.recordSuccess(RATE_BUCKET, ip);
    if (client.peerLink !== true) {
      return route === "thread"
        ? threadRefusal(403, "not_a_link_session")
        : pairingRefusal(403, "EnvironmentHttpForbiddenError", "Only a full-access link may pair a client here.");
    }
    if (route === "pairing" && client.access !== "full-access") {
      return pairingRefusal(403, "EnvironmentHttpForbiddenError", "Only a full-access link may pair a client here.");
    }
    return { client, linkExpiresAt: renewPeerLinkExpiry(this.deps.state, client) };
  }

  /** Admission plus the named thread, as T3's `linkThreadHttp` resolves it; `required` names other query params. */
  private admitThreadRead(
    req: Request,
    url: URL,
    required: readonly string[] = [],
    already?: Admitted,
  ): Response | (Admitted & { threadId: string; read: Exclude<PeerThreadRead, { kind: "missing" }> }) {
    const admitted = already ?? this.admit(req, "thread");
    if (admitted instanceof Response) return admitted;
    const threadId = url.searchParams.get("thread")?.trim();
    if (!threadId || required.some((name) => !url.searchParams.get(name)?.trim())) {
      return threadRefusal(400, "invalid_request", admitted.linkExpiresAt);
    }
    const read = this.deps.readThread(threadId);
    // Never a bare 404: the linked environment reads that as a T3 too old to share threads
    if (read.kind === "missing") return threadRefusal(404, "thread_not_found", admitted.linkExpiresAt);
    return { ...admitted, threadId, read };
  }

  private stillLinked(clientId: string): boolean {
    const selfLink = this.deps.selfLinkLive?.(clientId);
    if (selfLink !== undefined) return selfLink;
    const client = this.deps.state.getHub()?.clients.find((c) => c.id === clientId);
    if (!client || client.peerLink !== true) return false;
    if (!client.expiresAt) return true;
    const expiresMs = Date.parse(client.expiresAt);
    return Number.isFinite(expiresMs) && expiresMs > Date.now();
  }

  // ── GET /api/links/thread/stream ──────────────────────────────────────────────────────────────

  private async handleThreadStream(req: Request, url: URL, already?: Admitted): Promise<Response> {
    const admitted = this.admitThreadRead(req, url, [], already);
    if (admitted instanceof Response) return admitted;
    const { client, linkExpiresAt, threadId, read } = admitted;
    const params = url.searchParams;
    const subscribePayload: Record<string, unknown> = {
      threadId,
      acceptBoundedSnapshot: true,
      ...(params.get("compactTurnItems") === "1" ? { acceptCompactTurnItems: true } : {}),
      ...(params.get("dedupeBodies") === "1" ? { acceptDedupedBodies: true } : {}),
      ...(params.get("compactIds") === "1" ? { acceptCompactIds: true } : {}),
      ...(params.get("textDeltas") === "1" ? { acceptTextDeltas: true } : {}),
      ...(params.get("compactItemBodies") === "1" ? { acceptCompactItemBodies: true } : {}),
    };
    const ifSnapshotMatches = params.get("ifSnapshotMatches");
    const snapshotHash = ifSnapshotMatches && SNAPSHOT_HASH.test(ifSnapshotMatches) ? ifSnapshotMatches : null;

    if (read.kind === "local") {
      // Booting, asleep, parked or read only: the Hub's copy, never a wake
      if (!read.projection) return threadRefusal(503, "thread_vm_sleeping", linkExpiresAt);
      const { stream, body } = this.openStream(client.id, threadId, subscribePayload, snapshotHash, req.signal);
      if (stream.closed) return threadRefusal(503, "thread_vm_sleeping", linkExpiresAt);
      const local = this.localStreams.get(threadId) ?? new Set<LinkThreadStream>();
      local.add(stream);
      this.localStreams.set(threadId, local);
      if (this.writeItem(stream, { kind: "snapshot", snapshotSequence: 0, projection: read.projection })) {
        this.write(stream, SYNCHRONIZED_EVENT);
      }
      return eventStreamResponse(body, linkExpiresAt);
    }

    const sandbox = read.sandbox;
    let bridge: PeerLinkStreamBridge;
    try {
      bridge = await this.deps.ensureBridgeOpen(sandbox);
    } catch {
      return threadRefusal(500, "thread_read_failed", linkExpiresAt);
    }
    if (!bridge.isOpen() || req.signal.aborted) return threadRefusal(500, "thread_read_failed", linkExpiresAt);
    const { stream, body } = this.openStream(client.id, threadId, subscribePayload, snapshotHash, req.signal);
    if (stream.closed) return threadRefusal(500, "thread_read_failed", linkExpiresAt);
    let settle: ((event: FirstUpstreamEvent) => void) | null = null;
    const first = new Promise<FirstUpstreamEvent>((resolve) => {
      settle = resolve;
    });
    const report = (event: FirstUpstreamEvent) => {
      const done = settle;
      settle = null;
      done?.(event);
    };
    const timer = setTimeout(() => report({ kind: "timeout" }), this.firstItemTimeoutMs);
    // Gone before the VM answered (the client left, or the link was revoked)
    stream.onClosed = () => report({ kind: "aborted" });
    this.attachUpstream(stream, sandbox, bridge, report);
    const event = await first;
    clearTimeout(timer);
    stream.onClosed = null;
    if (!this.stillLinked(client.id)) {
      this.closeStream(stream, true);
      return threadRefusal(401, "unauthorized");
    }
    if (event.kind === "chunk" || (event.kind === "end" && event.exit?._tag === "Success")) {
      // Items that arrived meanwhile are queued on the stream; it stays open for the live ones
      return eventStreamResponse(body, linkExpiresAt);
    }
    this.closeStream(stream, true);
    if (event.kind === "end" && event.exit?._tag === "Failure" && isThreadNotFoundCause(event.exit.cause)) {
      return threadRefusal(404, "thread_not_found", linkExpiresAt);
    }
    return threadRefusal(500, "thread_read_failed", linkExpiresAt);
  }

  private openStream(
    clientId: string,
    threadId: string,
    subscribePayload: Record<string, unknown>,
    snapshotHash: string | null,
    signal: AbortSignal,
  ): { stream: LinkThreadStream; body: ReadableStream<Uint8Array> } {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let stream!: LinkThreadStream;
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
      // The linked environment went away: the VM's stream (if any) stops at once
      cancel: () => this.closeStream(stream, true),
    });
    stream = {
      clientId,
      threadId,
      subscribePayload,
      snapshotHash,
      controller,
      upstream: null,
      timers: [],
      detachAbort: () => {},
      onClosed: null,
      closed: false,
    };
    this.streams.add(stream);
    const heartbeat = setInterval(() => this.write(stream, ": ping\n\n"), this.heartbeatMs);
    const recheck = setInterval(() => {
      if (!this.stillLinked(stream.clientId)) this.closeStream(stream, true);
    }, this.revocationCheckMs);
    for (const timer of [heartbeat, recheck]) (timer as { unref?: () => void }).unref?.();
    stream.timers.push(heartbeat, recheck);
    const onAbort = () => this.closeStream(stream, true);
    signal.addEventListener("abort", onAbort, { once: true });
    stream.detachAbort = () => signal.removeEventListener("abort", onAbort);
    if (signal.aborted) this.closeStream(stream, true);
    return { stream, body };
  }

  /** Follows the chat's VM stream on `stream`; `onFirst` hears its first item or its end. */
  private attachUpstream(
    stream: LinkThreadStream,
    sandbox: HubSandboxRecord,
    bridge: PeerLinkStreamBridge,
    onFirst?: (event: FirstUpstreamEvent) => void,
  ): void {
    let ended = false;
    const upReqId = bridge.openStream(
      "orchestration.subscribeThread",
      stream.subscribePayload,
      (values) => {
        if (stream.closed) return;
        for (const raw of values) {
          this.writeItem(stream, this.deps.decorateStreamItem(stream.threadId, this.deps.rewriteToHub(raw, sandbox)));
        }
        onFirst?.({ kind: "chunk" });
      },
      (exit) => {
        ended = true;
        if (stream.upstream?.upReqId === upReqId) stream.upstream = null;
        onFirst?.({ kind: "end", exit });
        // The VM ended it (or went away): the stream ends and the linked environment opens it again
        this.closeStream(stream, false);
      },
    );
    if (ended) return;
    if (stream.closed) {
      bridge.sendInterrupt(upReqId);
      return;
    }
    stream.upstream = { bridge, upReqId };
  }

  /** Writes a thread stream item; a first snapshot the linked environment already holds is `synchronized`. */
  private writeItem(stream: LinkThreadStream, item: unknown): boolean {
    const json = JSON.stringify(item);
    if (json === undefined) return false;
    if (stream.snapshotHash !== null && (item as { kind?: unknown } | null)?.kind === "snapshot") {
      const expected = stream.snapshotHash;
      stream.snapshotHash = null;
      if (createHash("sha256").update(json, "utf8").digest("hex") === expected) {
        this.write(stream, SYNCHRONIZED_EVENT);
        return false;
      }
    }
    return this.write(stream, `data: ${json}\n\n`);
  }

  private write(stream: LinkThreadStream, text: string): boolean {
    if (stream.closed) return false;
    try {
      stream.controller.enqueue(encoder.encode(text));
      return true;
    } catch {
      this.closeStream(stream, true);
      return false;
    }
  }

  /** Ends a stream: its timers stop, its body ends, and its VM stream too unless the VM ended it (`interrupt`). */
  private closeStream(stream: LinkThreadStream, interrupt: boolean): void {
    if (stream.closed) return;
    stream.closed = true;
    for (const timer of stream.timers) clearInterval(timer);
    stream.timers = [];
    stream.detachAbort();
    this.streams.delete(stream);
    const local = this.localStreams.get(stream.threadId);
    if (local?.delete(stream) && local.size === 0) this.localStreams.delete(stream.threadId);
    const upstream = stream.upstream;
    stream.upstream = null;
    if (upstream && interrupt) upstream.bridge.sendInterrupt(upstream.upReqId);
    try {
      stream.controller.close();
    } catch {
      // already cancelled by the reader
    }
    const onClosed = stream.onClosed;
    stream.onClosed = null;
    onClosed?.();
  }

  // ── GET /api/links/thread/history ─────────────────────────────────────────────────────────────

  private async handleThreadHistory(req: Request, url: URL, already?: Admitted): Promise<Response> {
    const admitted = this.admitThreadRead(req, url, ["cursor"], already);
    if (admitted instanceof Response) return admitted;
    const { linkExpiresAt, threadId, read } = admitted;
    // Older history lives on the VM: a chat whose VM does not run cannot page it now (never a wake)
    if (read.kind !== "running") return threadRefusal(503, "thread_vm_sleeping", linkExpiresAt);
    const sandbox = read.sandbox;
    const query = new URLSearchParams({ cursor: url.searchParams.get("cursor")!.trim() });
    if (url.searchParams.get("compactIds") === "1") query.set("compactIds", "1");
    const headers = new Headers(sandbox.upstreamHeaders ?? {});
    headers.set("authorization", `Bearer ${sandbox.upstreamToken}`);
    headers.set("x-t3-orchestration-protocol", "2");
    headers.set("accept", "application/json");
    let body: unknown;
    try {
      const res = await (this.deps.fetch ?? fetch)(
        `${sandbox.upstreamUrl}/api/orchestration/threads/${encodeURIComponent(threadId)}/history?${query}`,
        {
          method: "GET",
          headers,
          redirect: "manual",
          signal: AbortSignal.any([req.signal, AbortSignal.timeout(this.upstreamTimeoutMs)]),
        },
      );
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        return threadRefusal(404, "thread_not_found", linkExpiresAt);
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return threadRefusal(500, "thread_read_failed", linkExpiresAt);
      }
      body = await res.json();
    } catch {
      return threadRefusal(500, "thread_read_failed", linkExpiresAt);
    }
    return linkJson(this.deps.rewriteToHub(body, sandbox), 200, linkExpiresAt);
  }

  // ── GET /api/links/thread/item ────────────────────────────────────────────────────────────────

  private async handleThreadItem(req: Request, url: URL, already?: Admitted): Promise<Response> {
    const admitted = this.admitThreadRead(req, url, ["item"], already);
    if (admitted instanceof Response) return admitted;
    const { linkExpiresAt, threadId, read } = admitted;
    const itemId = url.searchParams.get("item")!.trim();
    if (read.kind === "local") {
      const item = findProjectionTurnItem(read.projection, itemId) ?? this.deps.localTurnItem(threadId, itemId);
      return item ? linkJson({ item }, 200, linkExpiresAt) : threadRefusal(503, "thread_vm_sleeping", linkExpiresAt);
    }
    const sandbox = read.sandbox;
    let exit: TerminalRpcExit;
    try {
      const bridge = await this.deps.ensureBridgeOpen(sandbox);
      exit = await bridge.callUnary("orchestration.getTurnItem", { threadId, itemId }, this.upstreamTimeoutMs, req.signal);
    } catch {
      return threadRefusal(500, "thread_read_failed", linkExpiresAt);
    }
    if (exit._tag === "Success") return linkJson(this.deps.rewriteToHub(exit.value, sandbox), 200, linkExpiresAt);
    return isThreadNotFoundCause(exit.cause)
      ? threadRefusal(404, "thread_not_found", linkExpiresAt)
      : threadRefusal(500, "thread_read_failed", linkExpiresAt);
  }

  // ── POST /api/peer-link/client-pairing ────────────────────────────────────────────────────────

  private async handleClientPairing(req: Request): Promise<Response> {
    const admitted = this.admit(req, "pairing");
    if (admitted instanceof Response) return admitted;
    const { client, linkExpiresAt } = admitted;
    const invalid = (message: string) => pairingJson({ error: "invalid_request", message }, 400, linkExpiresAt);
    const raw = await readBoundedBody(req, CLIENT_PAIRING_MAX_BODY_BYTES).catch(() => null);
    if (!raw) return pairingJson({ error: "payload_too_large", message: "The request body is too large." }, 413, linkExpiresAt);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return invalid("Invalid JSON body");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return invalid("Expected a JSON object");
    const body = parsed as { scopes?: unknown; clientLabel?: unknown; link?: unknown };
    if (!Array.isArray(body.scopes) || !body.scopes.every((s) => typeof s === "string")) {
      return invalid("scopes must be an array of strings");
    }
    if (typeof body.clientLabel !== "string" || !body.clientLabel.trim()) return invalid("clientLabel must be a non-empty string");
    let linkAccess: AuthMcpClientAccess | undefined;
    if (body.link !== undefined) {
      const access = (body.link as { access?: unknown } | null)?.access;
      if (!body.link || typeof body.link !== "object" || Array.isArray(body.link) || !isAuthMcpClientAccess(access)) {
        return invalid("link must be { access } with a valid access level");
      }
      linkAccess = access;
    }
    const via = client.label.startsWith(LINK_SESSION_LABEL_PREFIX) ? client.label.slice(LINK_SESSION_LABEL_PREFIX.length) : client.label;

    if (linkAccess !== undefined) {
      // `linkPairingForLink`: a peer-link code, redeemable only by a link's OAuth up to this access
      const issued = this.deps.auth.newPairingCode({ purpose: "peer-link", access: linkAccess, label: `Link · via ${via}` });
      this.deps.broadcastAuthAccess();
      console.log(`[hub] linked environment "${via}" minted a ${linkAccess} link pairing`);
      return pairingJson({ credential: issued.code, expiresAt: issued.expiresAt }, 200, linkExpiresAt);
    }

    const requested = body.scopes as string[];
    const scopes = AUTH_STANDARD_CLIENT_SCOPES.filter((s) => requested.includes(s));
    if (scopes.length === 0) {
      return pairingRefusal(403, "EnvironmentHttpForbiddenError", "The client holds no access a pairing could carry.", linkExpiresAt);
    }
    const clientLabel = Array.from(body.clientLabel.trim()).slice(0, CLIENT_LABEL_MAX_CODE_POINTS).join("");
    const issued = this.deps.auth.newPairingCode({ scopes, ttlMs: LINK_CLIENT_PAIRING_TTL_MS, label: `${clientLabel} · via ${via}` });
    this.deps.broadcastAuthAccess();
    console.log(`[hub] linked environment "${via}" minted a client pairing (${scopes.length} permission(s))`);
    return pairingJson({ credential: issued.code, expiresAt: issued.expiresAt }, 200, linkExpiresAt);
  }
}

/** A turn item by id in a thread projection (`turnItems`, or a `visibleTurnItems` row's `item`). */
export function findProjectionTurnItem(projection: unknown, itemId: string): Record<string, unknown> | undefined {
  const p = projection as { turnItems?: unknown; visibleTurnItems?: unknown } | null;
  if (!p || typeof p !== "object") return undefined;
  if (Array.isArray(p.turnItems)) {
    for (const item of p.turnItems) {
      if (item && typeof item === "object" && (item as { id?: unknown }).id === itemId) return item as Record<string, unknown>;
    }
  }
  if (Array.isArray(p.visibleTurnItems)) {
    for (const row of p.visibleTurnItems) {
      const item = (row as { item?: unknown } | null)?.item;
      if (item && typeof item === "object" && (item as { id?: unknown }).id === itemId) return item as Record<string, unknown>;
    }
  }
  return undefined;
}

/** True when a VM's RPC failure says the thread does not exist there. */
export function isThreadNotFoundCause(cause: unknown): boolean {
  let text: string;
  try {
    text = JSON.stringify(cause) ?? "";
  } catch {
    text = String(cause);
  }
  return /ThreadNotFound|thread_not_found|\bthread\b[^"]{0,120}\bnot found\b|\bno such thread\b/i.test(text);
}

function expiryHeaders(linkExpiresAt: string | undefined): Record<string, string> {
  return linkExpiresAt ? { [LINK_EXPIRES_AT_HEADER]: linkExpiresAt } : {};
}

function withHeaders(res: Response, extra: Record<string, string>): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function linkJson(body: unknown, status: number, linkExpiresAt?: string): Response {
  return applySecurityHeaders(Response.json(body, { status, headers: { ...THREAD_NO_STORE, ...expiryHeaders(linkExpiresAt) } }));
}

function threadRefusal(status: number, error: string, linkExpiresAt?: string): Response {
  return linkJson({ error }, status, linkExpiresAt);
}

function pairingJson(body: unknown, status: number, linkExpiresAt?: string): Response {
  return applySecurityHeaders(Response.json(body, { status, headers: { ...PAIRING_NO_STORE, ...expiryHeaders(linkExpiresAt) } }));
}

function pairingRefusal(status: 401 | 403, tag: string, message: string, linkExpiresAt?: string): Response {
  return pairingJson({ _tag: tag, message }, status, linkExpiresAt);
}

function eventStreamResponse(body: ReadableStream<Uint8Array>, linkExpiresAt: string | undefined): Response {
  return applySecurityHeaders(
    new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
        ...expiryHeaders(linkExpiresAt),
      },
    }),
  );
}

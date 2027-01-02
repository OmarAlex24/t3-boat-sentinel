import { createHash } from "node:crypto";
import { extractBearer, hashToken, PEER_LINK_RENEWAL_STEP_MS, PEER_LINK_TOKEN_TTL_SECS, safeEqual, SlotAuth, type ClientCredentialRecord } from "./auth.ts";
import { resolveHubSelfLink, type HubSelfLinkAccess, type SentinelConfig } from "./config.ts";
import { HubMcpOAuthHandler } from "./hub-mcp-oauth.ts";
import type { HubMcpHandler } from "./hub-mcp.ts";
import type { HubPeerLinkHttpHandler } from "./hub-peer-link-http.ts";
import type { TerminalRpcExit } from "./hub-terminals.ts";
import { applySecurityHeaders, clientIpFromRequest, rateLimitedResponse, type AuthRateLimiter } from "./security.ts";
import type { HubSandboxRecord, HubSelfLinkRecord, StateStore } from "./state.ts";

/**
 * `hub.selfLink`: each primary chat VM is linked to its own Hub, so its agents can list the Hub's other
 * projects and chats and delegate to them with T3's own tools.
 *
 * A chat VM carries the Hub's `environmentId` (linked environments answer its chats by that id), and T3
 * refuses a link to its own id. So the VM reaches the Hub through a forwarder its watchdog runs on
 * loopback, and there the Hub goes by an alias id. Ids a VM sends out are turned back into the Hub's.
 *
 * The link is made with T3's own sign-in over the VM's live connection, on every boot and wake. Its token
 * belongs to one VM, only works through this handler, and stops with the VM (`HubSelfLinkRecord`).
 */

/** Sent by the VM's forwarder; mirrored by `SELF_LINK_HEADER` in scripts/watchdog.mjs. */
export const SELF_LINK_HEADER = "t3-sentinel-self-link";
/** Loopback port of the forwarder inside each VM. */
export const SELF_LINK_PORT = 3779;
export const SELF_LINK_ORIGIN = `http://127.0.0.1:${SELF_LINK_PORT}`;

const CLIENT_ID_PREFIX = "self-link:";
const RATE_BUCKET = "hub-self-link";
const RATE_MAX_FAILURES = 15;
const RATE_WINDOW_MS = 5 * 60_000;
const PAIRING_TTL_MS = 60_000;
const LINK_TIMEOUT_MS = 30_000;
/** The forwarder starts alongside the VM's T3, so a first try may find it not listening yet. */
const RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000, 60_000];

/** What the Hub serves other environments but not its own chats: pairing, moving chats in, and claims it does not keep. */
export const WITHHELD_CAPABILITIES: readonly string[] = ["linkClientPairing", "linkPairingForLink", "peerLinkPairingCodes", "threadImport", "delegationClaims", "captainClaims"];

/**
 * Whether a VM with these chats only holds chats a person started. A chat another agent started
 * (delegated over any link, or launched through a self-link) is not one: it gets no link of the Hub's,
 * so work an agent hands out can never hand out more VMs in turn.
 */
export function holdsOnlyPrimaryChats(state: Pick<StateStore, "getHub">, threadIds: readonly string[]): boolean {
  const origins = state.getHub()?.threadLinkOrigins ?? {};
  return !threadIds.some((id) => {
    const origin = origins[id];
    return !!origin && (!!origin.delegatedFrom || isSelfLinkClient(origin.sessionId));
  });
}

/** Whether a client id is a chat VM's self-link. */
export function isSelfLinkClient(clientId: string): boolean {
  return clientId.startsWith(CLIENT_ID_PREFIX);
}

/** The id a Hub goes by on its self-links: a stable UUID derived from its own. */
export function selfLinkEnvironmentId(hubEnvironmentId: string): string {
  const hex = createHash("sha256").update(`t3-sentinel-self-link:${hubEnvironmentId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Turns the alias back into the Hub's id wherever it appears, thread links in text included. */
export function rewriteSelfLinkId(value: unknown, link: Pick<HubSelfLinkRecord, "environmentId" | "hubEnvironmentId">): unknown {
  if (typeof value === "string") {
    return value.includes(link.environmentId) ? value.replaceAll(link.environmentId, link.hubEnvironmentId) : value;
  }
  if (Array.isArray(value)) return value.map((item) => rewriteSelfLinkId(item, link));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = rewriteSelfLinkId(item, link);
  return out;
}

/** A VM's local servers without the forwarder: it is Sentinel's, not something a chat started. */
export function withoutSelfLinkForwarder<T>(servers: T[]): T[] {
  return servers.filter((server) => (server as { port?: unknown } | null)?.port !== SELF_LINK_PORT);
}

export interface HubSelfLinkDeps {
  config: SentinelConfig;
  state: StateStore;
  mcp: Pick<HubMcpHandler, "serveClient">;
  threadReads: Pick<HubPeerLinkHttpHandler, "handleAdmittedRead" | "pruneRevokedClients">;
  /** The Hub's own descriptor (`/.well-known/t3/environment`). */
  descriptor(): Record<string, unknown>;
  isDestroying(sandboxId: string): boolean;
  /** A unary call on the VM's T3, over its open connection. */
  callVm(sandboxId: string, tag: string, payload: unknown, timeoutMs: number): Promise<TerminalRpcExit>;
  rateLimiter?: AuthRateLimiter;
}

type Session =
  | { kind: "live"; sandbox: HubSandboxRecord; client: ClientCredentialRecord }
  /** The VM's token before this one: no access, but its T3 is to try again with the new one. */
  | { kind: "renewing" }
  | { kind: "invalid" };

export class HubSelfLink {
  /** Delays between tries of one link. */
  retryDelaysMs: readonly number[] = RETRY_DELAYS_MS;

  /** Codes of self-links only: never listed to a person, nor accepted where devices and peers pair. */
  private readonly codes = new SlotAuth();
  private readonly oauth: HubMcpOAuthHandler;
  private readonly connecting = new Map<string, Promise<boolean>>();
  private stopped = false;

  constructor(private readonly deps: HubSelfLinkDeps) {
    this.oauth = new HubMcpOAuthHandler(deps.config, deps.state, this.codes, deps.rateLimiter, undefined, {
      origin: SELF_LINK_ORIGIN,
      issue: (grant) => {
        const sb = this.deps.state.getHubSandbox(grant.sandboxId);
        const config = resolveHubSelfLink(this.deps.config);
        if (!sb?.selfLink || !config || !this.mayHold(sb)) return false;
        this.deps.state.updateHubSandbox(grant.sandboxId, (s) => {
          s.selfLink = {
            ...s.selfLink!,
            tokenHash: grant.tokenHash,
            // A call T3 already had under way still carries the old one: told to retry, not refused for good
            previousTokenHash: s.selfLink!.tokenHash ?? s.selfLink!.previousTokenHash ?? null,
            access: grant.access,
            expiresAt: grant.expiresAt,
          };
        });
        return true;
      },
      revoke: (tokenHash) => {
        const sb = this.deps.state.listHubSandboxes().find((s) => s.selfLink?.tokenHash && safeEqual(s.selfLink.tokenHash, tokenHash));
        if (sb) this.endToken(sb.sandboxId);
      },
    });
  }

  stop(): void {
    this.stopped = true;
  }

  // ── Which VMs get one ─────────────────────────────────────────────────────────────────────────

  /** Whether a VM with these chats gets a self-link: primary chats only. */
  wantedFor(threadIds: readonly string[]): boolean {
    return !!resolveHubSelfLink(this.deps.config) && !!this.deps.config.hub?.host && holdsOnlyPrimaryChats(this.deps.state, threadIds);
  }

  /** What the VM's watchdog needs to run the forwarder (no secret). */
  forwarderConfig(): { port: number; origin: string } {
    return { port: SELF_LINK_PORT, origin: `https://${this.deps.config.hub!.host}` };
  }

  /** The record of a VM that was given the forwarder and has no token yet. */
  newRecord(): HubSelfLinkRecord {
    const hubEnvironmentId = this.deps.state.ensureHub().environmentId;
    return {
      environmentId: selfLinkEnvironmentId(hubEnvironmentId),
      hubEnvironmentId,
      tokenHash: null,
      access: resolveHubSelfLink(this.deps.config)?.access ?? "read-only",
      expiresAt: null,
    };
  }

  /** True for the alias id, also while the setting is off (a VM may still list an old link). */
  owns(environmentId: string): boolean {
    const hub = this.deps.state.getHub();
    return !!hub && environmentId === selfLinkEnvironmentId(hub.environmentId);
  }

  private mayHold(sb: HubSandboxRecord): boolean {
    return sb.phase === "running" && !this.deps.isDestroying(sb.sandboxId) && this.wantedFor(sb.threadIds);
  }

  // ── Making the link ───────────────────────────────────────────────────────────────────────────

  /**
   * Links a running VM, or takes its link away when it should have none. Never throws and never holds a
   * boot or wake: a chat without its self-link works as before. True when the VM ends up linked.
   */
  connect(sandboxId: string): Promise<boolean> {
    const existing = this.connecting.get(sandboxId);
    if (existing) return existing;
    const work = this.doConnect(sandboxId)
      .catch((err) => {
        console.warn(`[hub] self-link of ${sandboxId} failed: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      })
      .finally(() => this.connecting.delete(sandboxId));
    this.connecting.set(sandboxId, work);
    return work;
  }

  private async doConnect(sandboxId: string): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      const sb = this.deps.state.getHubSandbox(sandboxId);
      // No forwarder in this VM (it booted before the setting was on): its next wake brings one
      if (this.stopped || !sb?.selfLink || sb.phase !== "running" || this.deps.isDestroying(sandboxId)) return false;
      const config = resolveHubSelfLink(this.deps.config);
      if (!config || !this.wantedFor(sb.threadIds)) {
        await this.disconnect(sb);
        return false;
      }
      if (sb.selfLink.tokenHash && sb.selfLink.access === config.access) return true;
      const failure = await this.link(sandboxId, config.access);
      if (failure === null) {
        console.log(`[hub] linked ${sandboxId} to this Hub (access=${config.access})`);
        return true;
      }
      const delay = this.retryDelaysMs[attempt];
      if (delay === undefined) {
        console.warn(`[hub] could not link ${sandboxId} to this Hub: ${failure}; its chats see only their own project until its next wake`);
        return false;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        (timer as { unref?: () => void }).unref?.();
      });
    }
  }

  /** One `peerLinks.link` on the VM, with a code only that VM can turn into a token; null when it took. */
  private async link(sandboxId: string, access: HubSelfLinkAccess): Promise<string | null> {
    const pairing = this.codes.newPairingCode({ purpose: "peer-link", access, sandboxId, ttlMs: PAIRING_TTL_MS });
    try {
      const exit = await this.deps.callVm(
        sandboxId,
        "peerLinks.link",
        { url: SELF_LINK_ORIGIN, pairingCode: pairing.code, access },
        LINK_TIMEOUT_MS,
      );
      if (exit._tag === "Success" && this.deps.state.getHubSandbox(sandboxId)?.selfLink?.tokenHash) return null;
      return exit._tag === "Success" ? "the VM kept no token" : failureReason(exit.cause);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      this.codes.revokePairingLink(pairing.id);
    }
  }

  private async disconnect(sb: HubSandboxRecord): Promise<void> {
    const link = sb.selfLink!;
    if (!link.tokenHash && !link.previousTokenHash) return;
    // The token goes first: the VM's own copy of the link is then worth nothing, whatever it answers
    this.deps.state.updateHubSandbox(sb.sandboxId, (s) => {
      s.selfLink = { ...link, tokenHash: null, previousTokenHash: null, expiresAt: null };
    });
    this.deps.threadReads.pruneRevokedClients();
    await this.deps.callVm(sb.sandboxId, "peerLinks.unlink", { environmentId: link.environmentId }, LINK_TIMEOUT_MS).catch(() => {});
  }

  private endToken(sandboxId: string): void {
    this.deps.state.updateHubSandbox(sandboxId, (s) => {
      if (s.selfLink) s.selfLink = { ...s.selfLink, tokenHash: null, previousTokenHash: null, expiresAt: null };
    });
    this.deps.threadReads.pruneRevokedClients();
  }

  // ── Serving it ────────────────────────────────────────────────────────────────────────────────

  /** Whether the client id of a self-link still has access; undefined for any other client id. */
  isLive(clientId: string): boolean | undefined {
    if (!isSelfLinkClient(clientId)) return undefined;
    const sb = this.deps.state.getHubSandbox(clientId.slice(CLIENT_ID_PREFIX.length));
    return !!sb?.selfLink?.tokenHash && !isPast(sb.selfLink.expiresAt) && this.mayHold(sb);
  }

  private sessionOf(req: Request): Session {
    const token = extractBearer(req.headers);
    const config = resolveHubSelfLink(this.deps.config);
    if (!token || !config) return { kind: "invalid" };
    const digest = hashToken(token);
    for (const sandbox of this.deps.state.listHubSandboxes()) {
      const link = sandbox.selfLink;
      if (link?.tokenHash && safeEqual(link.tokenHash, digest)) {
        if (isPast(link.expiresAt) || !this.mayHold(sandbox)) return { kind: "invalid" };
        return {
          kind: "live",
          sandbox,
          client: {
            id: `${CLIENT_ID_PREFIX}${sandbox.sandboxId}`,
            tokenHash: link.tokenHash,
            label: config.label,
            pairedAt: sandbox.createdAt,
            lastSyncedSandboxId: null,
            peerLink: true,
            mcpOnly: true,
            // A setting lowered since the link was made counts at once
            access: config.access === "read-only" ? "read-only" : link.access,
          },
        };
      }
      if (link?.previousTokenHash && safeEqual(link.previousTokenHash, digest)) {
        return this.deps.isDestroying(sandbox.sandboxId) || !this.wantedFor(sandbox.threadIds) ? { kind: "invalid" } : { kind: "renewing" };
      }
    }
    return { kind: "invalid" };
  }

  /** Every request that came through a VM's forwarder. Nothing else of the Hub is reachable this way. */
  async handleHttp(req: Request, url: URL): Promise<Response> {
    const config = resolveHubSelfLink(this.deps.config);
    // T3's server sends no Origin; a page in the VM's browser does
    if (!config || req.headers.get("origin") !== null) return refusal(config ? 403 : 404, "not_available");
    const path = url.pathname;

    if (path === "/.well-known/t3/environment") {
      return req.method === "GET" ? json(this.descriptor(config.label), 200) : refusal(404, "not_found");
    }
    const signIn = await this.oauth.handleHttp(req, url);
    if (signIn) return applySecurityHeaders(signIn);

    const ip = clientIpFromRequest(req);
    const limit = this.deps.rateLimiter?.check(RATE_BUCKET, ip, RATE_MAX_FAILURES, RATE_WINDOW_MS);
    if (limit && !limit.allowed) return rateLimitedResponse(limit.retryAfterSecs);
    const session = this.sessionOf(req);
    if (session.kind === "invalid") {
      this.deps.rateLimiter?.recordFailure(RATE_BUCKET, ip, RATE_WINDOW_MS);
      return refusal(401, "invalid_token");
    }
    if (session.kind === "renewing") {
      // Not a 401: T3 takes that as final, and would fail the tasks the chat delegated before it slept
      return refusal(503, "link_renewing", { "retry-after": "2" });
    }
    this.deps.rateLimiter?.recordSuccess(RATE_BUCKET, ip);

    const { client, sandbox } = session;
    if (path === "/mcp") return this.deps.mcp.serveClient(req, client, () => this.renewExpiry(sandbox.sandboxId));
    const read = await this.deps.threadReads.handleAdmittedRead(req, url, { client, linkExpiresAt: this.renewExpiry(sandbox.sandboxId) });
    return read ?? refusal(404, "not_found");
  }

  private descriptor(label: string): Record<string, unknown> {
    const own = this.deps.descriptor();
    const capabilities = { ...(own.capabilities as Record<string, unknown> | undefined) };
    for (const name of WITHHELD_CAPABILITIES) delete capabilities[name];
    return { ...own, environmentId: selfLinkEnvironmentId(String(own.environmentId)), label, capabilities };
  }

  /** The same rolling expiry as any peer link, for a VM that runs for weeks. */
  private renewExpiry(sandboxId: string): string | undefined {
    const link = this.deps.state.getHubSandbox(sandboxId)?.selfLink;
    if (!link?.tokenHash) return undefined;
    const target = Date.now() + PEER_LINK_TOKEN_TTL_SECS * 1000;
    if (link.expiresAt && target - Date.parse(link.expiresAt) < PEER_LINK_RENEWAL_STEP_MS) return link.expiresAt;
    const expiresAt = new Date(target).toISOString();
    this.deps.state.updateHubSandbox(sandboxId, (s) => {
      if (s.selfLink?.tokenHash) s.selfLink = { ...s.selfLink, expiresAt };
    });
    return expiresAt;
  }
}

function isPast(iso: string | null): boolean {
  const ms = iso ? Date.parse(iso) : NaN;
  return !Number.isFinite(ms) || ms <= Date.now();
}

/** T3's own message for a typed failure; the payload itself (it held the code) is never quoted. */
export function failureReason(cause: unknown): string {
  for (const entry of Array.isArray(cause) ? cause : []) {
    const error = (entry as { error?: { message?: unknown } } | null)?.error;
    if (typeof error?.message === "string") return error.message.slice(0, 300);
  }
  return "its T3 refused the link";
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return applySecurityHeaders(Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } }));
}

function refusal(status: number, error: string, headers?: Record<string, string>): Response {
  return json({ error }, status, headers);
}

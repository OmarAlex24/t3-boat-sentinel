import { createHmac, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractBearer, hashToken, isAuthMcpClientAccess, safeEqual, SlotAuth, type AuthMcpClientAccess } from "./auth.ts";
import { resolveHubSharedPeerLinks, type SentinelConfig } from "./config.ts";
import { HubMcpOAuthHandler } from "./hub-mcp-oauth.ts";
import { declaredBodyTooLarge, PEER_HELPER_MAX_BYTES, readBoundedBody } from "./hub-peer-links.ts";
import { LINK_EXPIRES_AT_HEADER, LINK_THREAD_HISTORY_PATH, LINK_THREAD_ITEM_PATH, LINK_THREAD_STREAM_PATH } from "./hub-peer-link-http.ts";
import { failureReason, holdsOnlyPrimaryChats, WITHHELD_CAPABILITIES } from "./hub-self-link.ts";
import type { TerminalRpcExit } from "./hub-terminals.ts";
import { keepsLinkLimits, PeerLinkClient, PeerLinkFailure, peerOrigin, sendsInClear, type PeerDescriptor } from "./peer-link-client.ts";
import { applySecurityHeaders, clientIpFromRequest, rateLimitedResponse, type AuthRateLimiter } from "./security.ts";
import type { HubSandboxRecord, HubSharedPeerRecord, HubVmSharedPeerLinkRecord, HubVmSharedPeersRecord, StateStore } from "./state.ts";

/**
 * `hub.sharedPeerLinks`: an environment linked once to the Hub (someone's own computer, say) is reachable
 * from every primary chat VM, with T3's own tools.
 *
 * The Hub signs in to the peer itself and is the only one to hold its token, in a file on Sentinel's
 * host. Each VM's T3 is linked to a loopback address its watchdog forwards to the Hub (T3 keeps only the
 * origin of a link's address, so each peer takes a port), with a token of its own that the Hub swaps for
 * the peer's on the way out. That token works for one VM and one peer, only together with a key only that
 * VM has, and stops with the VM. The peer keeps its own environment id throughout: nothing is rewritten.
 *
 * A peer never calls a chat back: T3 follows the work it delegated by asking the peer, so everything a
 * chat does there goes through this relay, and stops with it.
 */

/** Sent by the VM's forwarder (`<slot>.<key>.<sandbox id>`); mirrored by `SHARED_PEER_HEADER` in scripts/watchdog.mjs. */
export const SHARED_PEER_HEADER = "t3-sentinel-shared-peer";
/** First loopback port of a VM's forwarder; outside Linux's ephemeral range and the usual dev servers'. */
export const SHARED_PEER_PORT_BASE = 13780;
/** Ports the forwarder listens on from boot, so a peer linked later reaches VMs already running. */
export const SHARED_PEER_SLOTS = 8;

const VM_KEY_PURPOSE = "t3-sentinel-shared-peers";
const RATE_BUCKET_VM = "hub-shared-peer-vm";
const RATE_BUCKET_TOKEN = "hub-shared-peer-token";
const RATE_MAX_FAILURES = 15;
const RATE_WINDOW_MS = 5 * 60_000;
const PAIRING_TTL_MS = 60_000;
const VM_CALL_TIMEOUT_MS = 30_000;
/** As for a self-link: the forwarder starts alongside the VM's T3. */
const RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000, 60_000];
/** T3 asks a peer who it is right before each call; the call itself then need not ask again. */
const REACHED_TTL_MS = 10_000;
const REACHED_SAVE_STEP_MS = 60_000;
const STATUS_TIMEOUT_MS = 3_000;
const RECHECK_MS = 30_000;
const MAX_OPEN_PER_VM = 64;

const ROUTES: Record<string, readonly string[]> = {
  "/mcp": ["POST", "DELETE"],
  [LINK_THREAD_STREAM_PATH]: ["GET"],
  [LINK_THREAD_HISTORY_PATH]: ["GET"],
  [LINK_THREAD_ITEM_PATH]: ["GET"],
};
const SIGN_IN_ROUTES = new Set(["/oauth/mcp/register", "/oauth/mcp/decision", "/oauth/mcp/token"]);

/** What T3 sends a peer. Not `t3-link-label` (the Hub names its own session) nor `t3-captain-claim` (withheld). */
const REQUEST_HEADERS = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id", "t3-mode-limit", "t3-question-cursor"];
const SENDER_HEADER = "t3-sender-thread";
const RESPONSE_HEADERS = ["content-type", "cache-control", "mcp-session-id", "mcp-protocol-version", "retry-after", "x-accel-buffering"];

/**
 * Refused also when called directly, whatever the descriptor says. All chats share the Hub's one session
 * at the peer and the Hub's environment id, so a claims call could take another chat's work away; the
 * rest move threads in or reach and manage the peer's own links.
 */
const WITHHELD_TOOLS = new Set([
  "t3_thread_import",
  "t3_thread_captain_claim",
  "t3_thread_delegation_claims",
  "t3_thread_handoff",
  "t3_environment_link",
  "t3_environment_unlink",
  "t3_environment_links",
]);

/** A link as T3's `peerLinks.list` describes it. */
export interface SharedPeerView {
  environmentId: string;
  label: string;
  urls: string[];
  access: AuthMcpClientAccess;
  linkedAt: string;
  expiresAt: string;
  lastReachedAt: string | null;
  lastError: string | null;
}

export interface SharedPeerLinkInput {
  url: string;
  alternateUrls?: readonly string[];
  pairingCode: string;
  access: AuthMcpClientAccess;
  expectedEnvironmentId?: string;
  expectedLabel?: string;
}

export interface HubSharedPeersDeps {
  config: SentinelConfig;
  state: StateStore;
  isDestroying(sandboxId: string): boolean;
  /** The VM a chat of this Hub runs on. */
  sandboxOfThread(threadId: string): string | undefined;
  /** A unary call on the VM's T3, over its open connection. */
  callVm(sandboxId: string, tag: string, payload: unknown, timeoutMs: number): Promise<TerminalRpcExit>;
  rateLimiter?: AuthRateLimiter;
  client?: PeerLinkClient;
}

interface Reached {
  origin: string;
  descriptor: PeerDescriptor;
  at: number;
}

/** A VM signing in to one peer's port: the only time its sign-in routes exist. */
interface Attempt {
  oauth: HubMcpOAuthHandler;
  descriptor: Record<string, unknown>;
}

interface OpenRelay {
  sandboxId: string;
  environmentId: string;
  tokenHash: string;
  controller: AbortController;
}

/** What a VM proves with each request: that it came from its own forwarder, not just with its token. */
export function sharedPeerVmKey(watchdogSecret: string): string {
  return createHmac("sha256", watchdogSecret).update(VM_KEY_PURPOSE).digest("hex");
}

/** A VM's local servers without its forwarder's ports: they are Sentinel's, not something a chat started. */
export function withoutSharedPeerPorts<T>(servers: T[], record: HubVmSharedPeersRecord | undefined): T[] {
  if (!record) return servers;
  return servers.filter((server) => {
    const port = (server as { port?: unknown } | null)?.port;
    return typeof port !== "number" || port < record.basePort || port >= record.basePort + SHARED_PEER_SLOTS;
  });
}

export class HubSharedPeers {
  /** Delays between tries of one VM's link. */
  retryDelaysMs: readonly number[] = RETRY_DELAYS_MS;
  recheckMs = RECHECK_MS;

  private readonly client: PeerLinkClient;
  private readonly tokens: PeerTokenStore;
  private readonly reached = new Map<string, Reached>();
  private readonly probing = new Map<string, Promise<Reached>>();
  private readonly attempts = new Map<string, Attempt>();
  private readonly connecting = new Map<string, Promise<void>>();
  private readonly open = new Set<OpenRelay>();
  /** Ends every request still open on a peer's session, whoever asked, once the Hub gives that session up. */
  private readonly sessions = new Map<string, AbortController>();
  private recheckTimer: ReturnType<typeof setInterval> | null = null;
  /** Links under way, one at a time. Unlinking never waits for them: a slow peer must not hold up a cut-off. */
  private linking: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: HubSharedPeersDeps) {
    this.client =
      deps.client ?? new PeerLinkClient({ policy: () => ({ allowLoopback: resolveHubSharedPeerLinks(deps.config)?.allowLoopback === true }) });
    this.tokens = new PeerTokenStore(join(deps.config.stateDir, "peer-tokens"));
    if (deps.config.hub) this.tokens.keepOnly(this.peers().map((p) => p.secretId));
  }

  stop(): void {
    this.stopped = true;
    for (const session of this.sessions.values()) session.abort();
    for (const relay of [...this.open]) relay.controller.abort();
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    this.recheckTimer = null;
  }

  // ── The Hub's own links ───────────────────────────────────────────────────────────────────────

  get enabled(): boolean {
    return !!resolveHubSharedPeerLinks(this.deps.config);
  }

  private peers(): HubSharedPeerRecord[] {
    return this.deps.state.getHub()?.sharedPeers ?? [];
  }

  private peer(environmentId: string): HubSharedPeerRecord | undefined {
    return this.peers().find((p) => p.environmentId === environmentId);
  }

  /** True for a peer the Hub holds, also while the setting is off (it can still be unlinked). */
  owns(environmentId: string): boolean {
    return !!this.peer(environmentId);
  }

  /** True for a link of this VM that only stands for one of the Hub's: never listed as the VM's own. */
  covers(sandboxId: string, environmentId: string): boolean {
    return this.owns(environmentId) || !!this.deps.state.getHubSandbox(sandboxId)?.sharedPeers?.links.some((l) => l.environmentId === environmentId);
  }

  names(): Array<{ environmentId: string; label: string }> {
    return this.peers().map(({ environmentId, label }) => ({ environmentId, label }));
  }

  /** Every peer with whether it answers now, as T3 lists its own links. */
  async list(): Promise<Array<SharedPeerView & { status: "reachable" | "unreachable" | "expired" }>> {
    return Promise.all(
      this.peers().map(async (peer) => {
        if (isPast(peer.expiresAt)) return { ...viewOf(peer), status: "expired" as const };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), STATUS_TIMEOUT_MS);
        });
        const answered = await Promise.race([this.reach(peer.environmentId).then(() => true, () => false), late]);
        clearTimeout(timer);
        return { ...viewOf(this.peer(peer.environmentId) ?? peer), status: answered ? ("reachable" as const) : ("unreachable" as const) };
      }),
    );
  }

  /** Links an environment for the whole Hub, or links it again (a new code, another access level). */
  link(input: SharedPeerLinkInput): Promise<SharedPeerView> {
    const work = this.linking.then(() => this.doLink(input));
    this.linking = work.catch(() => {});
    return work;
  }

  private async doLink(input: SharedPeerLinkInput): Promise<SharedPeerView> {
    const config = resolveHubSharedPeerLinks(this.deps.config);
    if (!config) throw new PeerLinkFailure("disabled", "This Hub does not share linked environments.");
    const typed = [input.url, ...(input.alternateUrls ?? [])].map((url) => {
      try {
        return peerOrigin(url, config);
      } catch (err) {
        return err as PeerLinkFailure;
      }
    });
    const { primary, peer, origins } = input.expectedEnvironmentId
      ? await this.answeringAs(typed, input.expectedEnvironmentId, input.expectedLabel ?? input.expectedEnvironmentId)
      : await this.answeringAt(typed);

    const hub = this.deps.state.ensureHub();
    if (peer.environmentId === hub.environmentId) throw new PeerLinkFailure("self", "That address is this Hub.");
    if (!keepsLinkLimits(peer)) {
      throw new PeerLinkFailure("incompatible", `${peer.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`);
    }
    const current = this.peer(peer.environmentId);
    if (current && sendsInClear(primary) && current.urls.some((url) => !sendsInClear(url))) {
      throw new PeerLinkFailure(
        "pairing_rejected",
        `${current.label} is already linked over an encrypted address (${current.urls.join(", ")}), so it will not be replaced with plain http (${primary}). Forget that link first if you intend to switch to plain http.`,
      );
    }
    if (!input.expectedEnvironmentId && current && !isPast(current.expiresAt) && !current.urls.includes(primary)) {
      throw new PeerLinkFailure(
        "pairing_rejected",
        `${primary} answers as ${current.label}, which is already linked at another address. If ${current.label} moved, forget that link first.`,
      );
    }
    const slot = current?.slot ?? this.freeSlot();
    if (slot === undefined) {
      throw new PeerLinkFailure("disabled", `This Hub already shares ${SHARED_PEER_SLOTS} environments, its limit. Forget one first.`);
    }

    const grant = await this.client.signIn(primary, { pairingCode: input.pairingCode, access: input.access, clientName: `T3 Code · ${hub.label}` });
    const now = new Date().toISOString();
    const secretId = randomUUID();
    const record: HubSharedPeerRecord = {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: origins,
      access: input.access,
      linkedAt: now,
      expiresAt: grant.expiresAt,
      lastReachedAt: now,
      lastError: null,
      slot,
      secretId,
      descriptor: peer,
    };
    try {
      this.tokens.write(secretId, grant.token);
      this.deps.state.updateHub((h) => {
        h.sharedPeers = [...(h.sharedPeers ?? []).filter((p) => p.environmentId !== peer.environmentId), record];
      });
    } catch (err) {
      console.error(`[hub] could not store the link to "${peer.label}": ${err instanceof Error ? err.message : String(err)}`);
      this.tokens.remove(secretId);
      await this.client.revoke(primary, grant.token);
      throw new PeerLinkFailure("storage", "Linked environments could not be saved here. Sentinel's log has details.");
    }
    this.reached.set(peer.environmentId, { origin: primary, descriptor: peer, at: Date.now() });
    if (current) {
      // What is under way still uses the session this one replaces
      this.endSession(current);
      const old = this.tokens.read(current.secretId);
      this.tokens.remove(current.secretId);
      if (old) await this.client.revoke(primary, old);
    }
    console.log(`[hub] linked environment "${peer.label}" for every chat (access=${input.access})`);
    this.connectRunning();
    return viewOf(record);
  }

  /** T3's choice among addresses someone typed: the first one, unless an encrypted one is given too. */
  private async answeringAt(typed: Array<string | PeerLinkFailure>) {
    const refused = typed.find((t) => t instanceof PeerLinkFailure);
    if (refused) throw refused;
    const all = [...new Set(typed as string[])];
    const origins = preferEncrypted(all);
    const tried = origins.includes(all[0]!) ? [all[0]!] : origins;
    let failure: unknown;
    for (const primary of tried) {
      try {
        return { primary, peer: await this.client.describe(primary), origins };
      } catch (err) {
        failure ??= err;
      }
    }
    throw failure;
  }

  /** T3's choice among the addresses a known environment gave: those that answer as it. */
  private async answeringAs(typed: Array<string | PeerLinkFailure>, environmentId: string, label: string) {
    const failures = typed.filter((t) => t instanceof PeerLinkFailure);
    const all = [...new Set(typed.filter((t) => typeof t === "string"))];
    const origins = preferEncrypted(all);
    const answers = await Promise.all(
      origins.map(async (origin) => {
        try {
          const peer = await this.client.describe(origin);
          if (peer.environmentId === environmentId) return { origin, peer };
          return new PeerLinkFailure("unreachable", `${origin} answered as another environment, ${peer.label}.`, peer.label);
        } catch (err) {
          return err as PeerLinkFailure;
        }
      }),
    );
    const good = answers.filter((a): a is { origin: string; peer: PeerDescriptor } => !(a instanceof Error));
    if (good.length > 0) return { primary: good[0]!.origin, peer: good[0]!.peer, origins: good.map((g) => g.origin) };
    failures.push(...answers.filter((a): a is PeerLinkFailure => a instanceof PeerLinkFailure));
    throw new PeerLinkFailure(
      "unreachable",
      `This Hub could not reach ${label}: ${failures.map((f) => f.message).join(" ")}`,
      failures.find((f) => f.answeredAs !== undefined)?.answeredAs,
    );
  }

  private freeSlot(): number | undefined {
    const taken = new Set(this.peers().map((p) => p.slot));
    for (let slot = 0; slot < SHARED_PEER_SLOTS; slot++) if (!taken.has(slot)) return slot;
    return undefined;
  }

  /**
   * Forgets a peer: every VM's token for it is dead and every open relay cut before anything is asked of
   * the peer, whose own session is ended next. `endedThere` is false when it could not be told.
   */
  async unlink(environmentId: string): Promise<{ removed: boolean; endedThere: boolean }> {
    const peer = this.peer(environmentId);
    if (!peer) return { removed: false, endedThere: false };
    const token = this.tokens.read(peer.secretId);
    this.deps.state.updateHub((h) => {
      h.sharedPeers = (h.sharedPeers ?? []).filter((p) => p.environmentId !== environmentId);
      if (h.sharedPeers.length === 0) delete h.sharedPeers;
      for (const sb of Object.values(h.sandboxes)) {
        // The entry stays, without any token, until that VM's T3 forgot its link
        if (sb.sharedPeers) sb.sharedPeers.links = sb.sharedPeers.links.map((l) => (l.environmentId === environmentId ? { ...l, tokenHash: null, previousTokenHash: null } : l));
      }
    });
    this.endSession(peer);
    this.tokens.remove(peer.secretId);
    const recent = this.recentlyReached(environmentId);
    this.reached.delete(environmentId);
    console.log(`[hub] unlinked environment "${peer.label}" for every chat`);
    this.connectRunning();
    let endedThere = false;
    if (token) {
      const origin = recent?.origin ?? (await this.probe(peer).then((r) => r.origin, () => undefined));
      endedThere = origin !== undefined && (await this.client.revoke(origin, token));
    }
    if (!endedThere) console.warn(`[hub] "${peer.label}" could not be told to end this Hub's session; revoke it there`);
    return { removed: true, endedThere };
  }

  private sessionOf(peer: HubSharedPeerRecord): AbortSignal {
    let session = this.sessions.get(peer.secretId);
    if (!session) this.sessions.set(peer.secretId, (session = new AbortController()));
    return session.signal;
  }

  private endSession(peer: HubSharedPeerRecord): void {
    this.endRelays((relay) => relay.environmentId === peer.environmentId);
    this.sessions.get(peer.secretId)?.abort();
    this.sessions.delete(peer.secretId);
  }

  // ── Reaching a peer ───────────────────────────────────────────────────────────────────────────

  /** Where a peer answers now. The token only ever goes to an origin that just answered as that peer. */
  private reach(environmentId: string): Promise<Reached> {
    const recent = this.recentlyReached(environmentId);
    if (recent) return Promise.resolve(recent);
    const under = this.probing.get(environmentId);
    if (under) return under;
    const peer = this.peer(environmentId);
    if (!peer) return Promise.reject(new PeerLinkFailure("unknown_link", "This Hub is no longer linked to that environment."));
    const work = this.probe(peer)
      .then((found) => {
        // Unlinked or linked anew while it was asked: what it answered is not this link's any more
        if (this.peer(environmentId)?.secretId === peer.secretId) this.noteReached(environmentId, found);
        return found;
      })
      .finally(() => this.probing.delete(environmentId));
    this.probing.set(environmentId, work);
    return work;
  }

  private recentlyReached(environmentId: string): Reached | undefined {
    const last = this.reached.get(environmentId);
    return last && Date.now() - last.at < REACHED_TTL_MS ? last : undefined;
  }

  private async probe(peer: HubSharedPeerRecord): Promise<Reached> {
    const settled = new AbortController();
    try {
      return await Promise.any(
        peer.urls.map(async (origin) => {
          const descriptor = await this.client.describe(origin, settled.signal);
          if (descriptor.environmentId !== peer.environmentId) throw new PeerLinkFailure("unreachable", `${origin} answered as another environment.`);
          return { origin, descriptor, at: Date.now() };
        }),
      );
    } catch {
      throw new PeerLinkFailure("unreachable", `${peer.label} did not answer at ${peer.urls.join(", ")}.`);
    } finally {
      settled.abort();
    }
  }

  private noteReached(environmentId: string, found: Reached): void {
    this.reached.set(environmentId, found);
    const peer = this.peer(environmentId)!;
    const stale = !peer.lastReachedAt || found.at - Date.parse(peer.lastReachedAt) >= REACHED_SAVE_STEP_MS;
    const changed = JSON.stringify(peer.descriptor) !== JSON.stringify(found.descriptor);
    if (!stale && !changed) return;
    this.updatePeer(environmentId, { lastReachedAt: new Date(found.at).toISOString(), label: found.descriptor.label, descriptor: found.descriptor });
  }

  private updatePeer(environmentId: string, patch: Partial<HubSharedPeerRecord>): void {
    this.deps.state.updateHub((h) => {
      h.sharedPeers = h.sharedPeers?.map((p) => (p.environmentId === environmentId ? { ...p, ...patch } : p));
    });
  }

  /**
   * One request to a peer with the Hub's token. T3 extends a link as it is used: the token stays the same
   * and the new expiry comes back in a header, which only ever moves the stored one forward, so requests
   * answering out of order cannot undo each other.
   */
  async request(environmentId: string, path: string, init: RequestInit): Promise<Response> {
    const peer = this.peer(environmentId);
    if (!peer) throw new PeerLinkFailure("unknown_link", "This Hub is no longer linked to that environment.");
    if (isPast(peer.expiresAt)) throw new PeerLinkFailure("expired", `The link to ${peer.label} expired. Link it again with a new pairing code from ${peer.label}.`);
    const token = this.tokens.read(peer.secretId);
    if (!token) throw new PeerLinkFailure("unknown_link", `The link to ${peer.label} lost its credential. Link it again.`);
    const { origin } = await this.reach(environmentId);
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("accept-encoding", "identity");
    const session = this.sessionOf(peer);
    const signal = init.signal ? AbortSignal.any([init.signal, session]) : session;
    let res: Response;
    try {
      // `timeout: false` (Bun): a thread's stream stays open for as long as someone follows it
      res = await this.client.send(origin, path, { ...init, headers, signal, timeout: false } as RequestInit);
    } catch (err) {
      this.reached.delete(environmentId);
      if (session.aborted) throw new PeerLinkFailure("unknown_link", `This Hub is no longer linked to ${peer.label}.`);
      if (err instanceof PeerLinkFailure || init.signal?.aborted) throw err;
      throw new PeerLinkFailure("unreachable", `${peer.label} did not answer.`);
    }
    const now = this.peer(environmentId);
    if (now?.secretId === peer.secretId) {
      const renewed = Date.parse(res.headers.get(LINK_EXPIRES_AT_HEADER) ?? "");
      if (Number.isFinite(renewed) && renewed > Date.parse(now.expiresAt)) this.updatePeer(environmentId, { expiresAt: new Date(renewed).toISOString() });
      const lastError =
        res.status === 401
          ? `${peer.label} no longer accepts this link. It may have been revoked there; link it again.`
          : res.status === 403
            ? `${peer.label} has linked environments turned off.`
            : res.ok
              ? null
              : now.lastError;
      if (lastError !== now.lastError) this.updatePeer(environmentId, { lastError });
    }
    return res;
  }

  /** The access a person's client may be paired with through this link, and where (T3's `PeerClientPairing`). */
  access(environmentId: string): Pick<SharedPeerView, "environmentId" | "label" | "urls" | "access"> | undefined {
    const peer = this.peer(environmentId);
    return peer && { environmentId, label: peer.label, urls: peer.urls, access: peer.access };
  }

  /** What the peer can do, by its own account just now; undefined while it does not answer. */
  async capabilities(environmentId: string): Promise<Record<string, unknown> | undefined> {
    return this.reach(environmentId).then((r) => r.descriptor.capabilities, () => undefined);
  }

  // ── Which VMs get them ────────────────────────────────────────────────────────────────────────

  /** Whether a VM with these chats reaches the shared peers: primary chats only, as for `hub.selfLink`. */
  wantedFor(threadIds: readonly string[]): boolean {
    return this.enabled && !!this.deps.config.hub?.host && holdsOnlyPrimaryChats(this.deps.state, threadIds);
  }

  /** What the VM's watchdog needs to run the forwarder (no secret: it derives its key from its own). */
  forwarderConfig(): { basePort: number; count: number; origin: string } {
    return { basePort: SHARED_PEER_PORT_BASE, count: SHARED_PEER_SLOTS, origin: `https://${this.deps.config.hub!.host}` };
  }

  /** The record of a VM that was given the forwarder and has no link yet. */
  newRecord(): HubVmSharedPeersRecord {
    return { basePort: SHARED_PEER_PORT_BASE, links: [] };
  }

  /** Whether this VM holds a live link to the peer. */
  isLinked(sandboxId: string, environmentId: string): boolean {
    const sb = this.deps.state.getHubSandbox(sandboxId);
    return !!sb && this.mayHold(sb) && !!linkOf(sb, environmentId)?.tokenHash;
  }

  private mayHold(sb: HubSandboxRecord): boolean {
    return sb.phase === "running" && !this.deps.isDestroying(sb.sandboxId) && this.wantedFor(sb.threadIds);
  }

  // ── Linking a VM ──────────────────────────────────────────────────────────────────────────────

  private connectRunning(): void {
    for (const sb of this.deps.state.listHubSandboxes()) {
      if (sb.sharedPeers && sb.phase === "running") void this.connect(sb.sandboxId);
    }
  }

  /**
   * Gives a running VM a link to every shared peer and takes away those it should not have. Never throws
   * and never holds a boot or wake. Calls for one VM run in turn, so a peer linked meanwhile is not missed.
   */
  connect(sandboxId: string): Promise<void> {
    const work = (this.connecting.get(sandboxId) ?? Promise.resolve())
      .then(() => this.doConnect(sandboxId))
      .catch((err) => console.warn(`[hub] shared peers of ${sandboxId} failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        if (this.connecting.get(sandboxId) === work) this.connecting.delete(sandboxId);
      });
    this.connecting.set(sandboxId, work);
    return work;
  }

  private async doConnect(sandboxId: string): Promise<void> {
    const sb = this.deps.state.getHubSandbox(sandboxId);
    // No forwarder in this VM (it booted before the setting was on): its next wake brings one
    if (this.stopped || !sb?.sharedPeers || sb.phase !== "running" || this.deps.isDestroying(sandboxId)) return;
    const wanted = this.wantedFor(sb.threadIds) ? this.peers().map((p) => p.environmentId) : [];
    const dropped = sb.sharedPeers.links.map((l) => l.environmentId).filter((id) => !wanted.includes(id));
    await Promise.all([...dropped.map((id) => this.unlinkVm(sandboxId, id)), ...wanted.map((id) => this.linkVm(sandboxId, id))]);
  }

  private async linkVm(sandboxId: string, environmentId: string): Promise<void> {
    let replaced = false;
    for (let attempt = 0; ; ) {
      const sb = this.deps.state.getHubSandbox(sandboxId);
      const peer = this.peer(environmentId);
      if (this.stopped || !peer || isPast(peer.expiresAt) || !sb?.sharedPeers || !this.mayHold(sb)) return;
      const link = linkOf(sb, environmentId);
      if (link?.tokenHash && link.access === peer.access) return;
      const failure = await this.tryLink(sandboxId, sb.sharedPeers.basePort, peer);
      if (!failure) {
        console.log(`[hub] linked ${sandboxId} to "${peer.label}" through this Hub`);
        return;
      }
      if (failure.reason === "pairing_rejected" && !replaced) {
        // Its T3 holds a link to that environment already (one made in this chat, or at another port):
        // the Hub's takes its place, and T3 ends the old one's session
        replaced = true;
        await this.deps.callVm(sandboxId, "peerLinks.unlink", { environmentId }, VM_CALL_TIMEOUT_MS).catch(() => {});
        continue;
      }
      const delay = this.retryDelaysMs[attempt++];
      if (delay === undefined) {
        console.warn(`[hub] could not link ${sandboxId} to "${peer.label}": ${failure.message}; its chats go without until its next wake`);
        return;
      }
      await new Promise<void>((resolve) => {
        (setTimeout(resolve, delay) as { unref?: () => void }).unref?.();
      });
    }
  }

  /** One `peerLinks.link` on the VM, with a code only that VM can turn into a token; null when it took. */
  private async tryLink(sandboxId: string, basePort: number, peer: HubSharedPeerRecord): Promise<{ reason?: unknown; message: string } | null> {
    const { environmentId, access, slot, secretId } = peer;
    const origin = `http://127.0.0.1:${basePort + slot}`;
    const codes = new SlotAuth();
    // No rate limiter: only this VM reaches this sign-in, and only to get the token it is about to get
    const oauth = new HubMcpOAuthHandler(this.deps.config, this.deps.state, codes, undefined, undefined, {
      origin,
      ttlSecs: () => Math.max(1, Math.floor((Date.parse(this.peer(environmentId)?.expiresAt ?? "") - Date.now()) / 1000) || 1),
      issue: (grant) => {
        const sb = this.deps.state.getHubSandbox(sandboxId);
        if (grant.sandboxId !== sandboxId || this.peer(environmentId)?.secretId !== secretId || !sb?.sharedPeers || !this.mayHold(sb)) return false;
        this.setVmLink(sandboxId, environmentId, (before) => ({
          environmentId,
          tokenHash: grant.tokenHash,
          // A call T3 already had under way still carries the old one: told to retry, not refused for good
          previousTokenHash: before?.tokenHash ?? before?.previousTokenHash ?? null,
          access: grant.access,
        }));
        return true;
      },
      revoke: () => {},
    });
    const key = attemptKey(sandboxId, slot);
    const attempt: Attempt = { oauth, descriptor: peer.descriptor };
    this.attempts.set(key, attempt);
    try {
      const pairingCode = codes.newPairingCode({ purpose: "peer-link", access, sandboxId, ttlMs: PAIRING_TTL_MS }).code;
      const exit = await this.deps.callVm(sandboxId, "peerLinks.link", { url: origin, pairingCode, access }, VM_CALL_TIMEOUT_MS);
      if (exit._tag !== "Success") return { reason: failureKind(exit.cause), message: failureReason(exit.cause) };
      return this.isLinked(sandboxId, environmentId) ? null : { message: "the VM kept no token" };
    } catch (err) {
      return { message: err instanceof Error ? err.message : String(err) };
    } finally {
      if (this.attempts.get(key) === attempt) this.attempts.delete(key);
    }
  }

  private async unlinkVm(sandboxId: string, environmentId: string): Promise<void> {
    // The token goes first: the VM's own copy of the link is then worth nothing, whatever it answers
    this.endVmToken(sandboxId, environmentId);
    const exit = await this.deps.callVm(sandboxId, "peerLinks.unlink", { environmentId }, VM_CALL_TIMEOUT_MS).catch(() => null);
    // Not told (it stopped, say): the entry stays and its next wake tries again
    if (exit?._tag === "Success") this.setVmLink(sandboxId, environmentId, () => null);
  }

  private endVmToken(sandboxId: string, environmentId: string): void {
    this.setVmLink(sandboxId, environmentId, (link) => link && { ...link, tokenHash: null, previousTokenHash: null });
    this.endRelays((relay) => relay.sandboxId === sandboxId && relay.environmentId === environmentId);
  }

  private setVmLink(
    sandboxId: string,
    environmentId: string,
    change: (link: HubVmSharedPeerLinkRecord | undefined) => HubVmSharedPeerLinkRecord | null | undefined,
  ): void {
    this.deps.state.updateHubSandbox(sandboxId, (sb) => {
      if (!sb.sharedPeers) return;
      const next = change(linkOf(sb, environmentId));
      sb.sharedPeers = { ...sb.sharedPeers, links: [...sb.sharedPeers.links.filter((l) => l.environmentId !== environmentId), ...(next ? [next] : [])] };
    });
  }

  // ── Relaying for the VMs ──────────────────────────────────────────────────────────────────────

  /** Ends what a VM or peer no longer linked still has open. */
  prune(): void {
    this.endRelays((relay) => !this.holds(relay));
  }

  private holds(relay: OpenRelay): boolean {
    const sb = this.deps.state.getHubSandbox(relay.sandboxId);
    return !!sb && this.mayHold(sb) && this.owns(relay.environmentId) && linkOf(sb, relay.environmentId)?.tokenHash === relay.tokenHash;
  }

  private endRelays(which: (relay: OpenRelay) => boolean): void {
    for (const relay of [...this.open]) {
      if (!which(relay)) continue;
      this.closeRelay(relay);
      relay.controller.abort();
    }
  }

  private openRelay(relay: OpenRelay): void {
    this.open.add(relay);
    // Whatever stopped a VM without telling this class, its streams end within this
    this.recheckTimer ??= setInterval(() => this.prune(), this.recheckMs);
    (this.recheckTimer as { unref?: () => void }).unref?.();
  }

  private closeRelay(relay: OpenRelay): void {
    this.open.delete(relay);
    if (this.open.size > 0 || !this.recheckTimer) return;
    clearInterval(this.recheckTimer);
    this.recheckTimer = null;
  }

  /** Requests open to peers (all, or one VM's). */
  relayCount(sandboxId?: string): number {
    return sandboxId === undefined ? this.open.size : [...this.open].filter((r) => r.sandboxId === sandboxId).length;
  }

  /** The VM a request's forwarder belongs to, by the key derived from its own watchdog secret. */
  private callerOf(req: Request): { sandbox: HubSandboxRecord; slot: number } | null {
    const match = /^(\d{1,2})\.([0-9a-f]{64})\.([\x21-\x7e]{1,256})$/.exec(req.headers.get(SHARED_PEER_HEADER) ?? "");
    const sandbox = match ? this.deps.state.getHubSandbox(match[3]!) : undefined;
    if (!match || !sandbox?.sharedPeers || !sandbox.watchdogSecret) return null;
    return safeEqual(match[2]!, sharedPeerVmKey(sandbox.watchdogSecret)) ? { sandbox, slot: Number(match[1]) } : null;
  }

  /** Every request that came through a VM's forwarder. Nothing of the Hub itself is reachable this way. */
  async handleHttp(req: Request, url: URL): Promise<Response> {
    // T3's server sends no Origin; a page in the VM's browser does
    if (!this.enabled || req.headers.get("origin") !== null) return refusal(this.enabled ? 403 : 404, "not_available");
    const ip = clientIpFromRequest(req);
    const caller = this.callerOf(req);
    if (!caller) {
      // Only who fails is slowed down: many VMs may share the address of one that misbehaves
      const limit = this.deps.rateLimiter?.check(RATE_BUCKET_VM, ip, RATE_MAX_FAILURES, RATE_WINDOW_MS);
      if (limit && !limit.allowed) return rateLimitedResponse(limit.retryAfterSecs);
      this.deps.rateLimiter?.recordFailure(RATE_BUCKET_VM, ip, RATE_WINDOW_MS);
      return refusal(401, "unknown_vm");
    }
    if (this.deps.isDestroying(caller.sandbox.sandboxId)) return refusal(401, "unknown_vm");
    const { sandbox, slot } = caller;
    const { sandboxId } = sandbox;
    if (!this.wantedFor(sandbox.threadIds)) return refusal(403, "not_available");
    // Waking: its T3 is up before the Hub counts it as running. Not a 401, which T3 takes as final
    if (sandbox.phase !== "running") return renewing();
    const peer = this.peers().find((p) => p.slot === slot);
    if (!peer) return refusal(404, "not_linked");
    const { environmentId } = peer;
    const path = url.pathname;

    const attempt = this.attempts.get(attemptKey(sandboxId, slot));
    if (path === "/.well-known/t3/environment") {
      if (req.method !== "GET") return refusal(404, "not_found");
      // While the VM signs in, from what the peer last said: a computer that is off can still be linked
      if (attempt) return json(forVm(attempt.descriptor), 200);
      const found = await this.reach(environmentId).catch(() => null);
      return found ? json(forVm(found.descriptor), 200) : refusal(502, "peer_unreachable");
    }
    if (req.method === "POST" && path === "/oauth/mcp/revoke") return this.revokeFromVm(req, sandboxId, environmentId);
    if (SIGN_IN_ROUTES.has(path)) {
      const answer = await attempt?.oauth.handleHttp(req, url);
      return answer ? applySecurityHeaders(answer) : refusal(404, "not_found");
    }

    const limit = this.deps.rateLimiter?.check(RATE_BUCKET_TOKEN, sandboxId, RATE_MAX_FAILURES, RATE_WINDOW_MS);
    if (limit && !limit.allowed) return rateLimitedResponse(limit.retryAfterSecs);
    const link = linkOf(sandbox, environmentId);
    const token = extractBearer(req.headers);
    const digest = token ? hashToken(token) : "";
    if (!link?.tokenHash || !safeEqual(link.tokenHash, digest)) {
      if (link?.previousTokenHash && safeEqual(link.previousTokenHash, digest)) return renewing();
      this.deps.rateLimiter?.recordFailure(RATE_BUCKET_TOKEN, sandboxId, RATE_WINDOW_MS);
      return refusal(401, "invalid_token");
    }
    this.deps.rateLimiter?.recordSuccess(RATE_BUCKET_TOKEN, sandboxId);
    if (isPast(peer.expiresAt)) return refusal(401, "link_expired");
    if (!Object.hasOwn(ROUTES, path) || !ROUTES[path]!.includes(req.method)) return refusal(404, "not_found");
    return this.relay(req, url, { sandboxId, environmentId, tokenHash: link.tokenHash, controller: new AbortController() });
  }

  /** A VM's T3 giving up its own token (an agent unlinked the peer there): that VM's access ends, no other's. */
  private async revokeFromVm(req: Request, sandboxId: string, environmentId: string): Promise<Response> {
    const body = await readBoundedBody(req, 64 * 1024).catch(() => null);
    const token = body ? new URLSearchParams(new TextDecoder().decode(body)).get("token")?.trim() : undefined;
    const current = linkOf(this.deps.state.getHubSandbox(sandboxId), environmentId)?.tokenHash;
    if (token && current && safeEqual(current, hashToken(token))) this.endVmToken(sandboxId, environmentId);
    return applySecurityHeaders(new Response(null, { status: 200, headers: { "cache-control": "no-store" } }));
  }

  private async relay(req: Request, url: URL, relay: OpenRelay): Promise<Response> {
    const { sandboxId, environmentId, controller } = relay;
    if (this.relayCount(sandboxId) >= MAX_OPEN_PER_VM) return refusal(429, "too_many_open_requests", { "retry-after": "5" });
    this.openRelay(relay);
    let streaming = false;
    try {
      const headers = new Headers();
      for (const name of REQUEST_HEADERS) {
        const value = req.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      const sender = req.headers.get(SENDER_HEADER);
      if (sender !== null && this.isOwnThread(sandboxId, sender.split("/").slice(0, 2).map(decode))) headers.set(SENDER_HEADER, sender);
      let body: string | undefined;
      if (req.method === "POST") {
        if (declaredBodyTooLarge(req, PEER_HELPER_MAX_BYTES)) return refusal(413, "payload_too_large");
        const raw = await readBoundedBody(req, PEER_HELPER_MAX_BYTES);
        if (!raw) return refusal(413, "payload_too_large");
        const checked = this.checkCall(raw, sandboxId, environmentId);
        if (checked instanceof Response) return checked;
        body = checked;
      }
      const signal = AbortSignal.any([req.signal, controller.signal]);
      const res = await this.request(environmentId, `${url.pathname}${url.search}`, { method: req.method, headers, body, signal });
      if (controller.signal.aborted || !this.holds(relay)) {
        await res.body?.cancel().catch(() => {});
        return refusal(401, "invalid_token");
      }
      const answered = new Headers();
      for (const name of RESPONSE_HEADERS) {
        const value = res.headers.get(name);
        if (value !== null) answered.set(name, value);
      }
      // The VM's link lasts exactly as long as the Hub's own
      const expiresAt = this.peer(environmentId)?.expiresAt;
      if (expiresAt) answered.set(LINK_EXPIRES_AT_HEADER, expiresAt);
      streaming = res.body !== null;
      return applySecurityHeaders(new Response(res.body && this.followed(res.body, relay), { status: res.status, headers: answered }));
    } catch (err) {
      if (controller.signal.aborted) return refusal(401, "invalid_token");
      if (err instanceof PeerLinkFailure && (err.reason === "expired" || err.reason === "unknown_link")) return refusal(401, "link_ended");
      return refusal(502, "peer_unreachable");
    } finally {
      if (!streaming) this.closeRelay(relay);
    }
  }

  /** A peer's answer passed on as it comes, cut the moment the relay is no longer allowed. */
  private followed(body: ReadableStream<Uint8Array>, relay: OpenRelay): ReadableStream<Uint8Array> {
    const reader = body.getReader();
    const { signal } = relay.controller;
    let onAbort = () => {};
    const end = () => {
      signal.removeEventListener("abort", onAbort);
      this.closeRelay(relay);
    };
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        onAbort = () => {
          end();
          void reader.cancel().catch(() => {});
          try {
            controller.close();
          } catch {
            // already ended
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
      },
      pull: async (controller) => {
        try {
          const { done, value } = await reader.read();
          if (signal.aborted) return;
          if (!done) return controller.enqueue(value);
          end();
          controller.close();
        } catch (err) {
          end();
          if (!signal.aborted) controller.error(err);
        }
      },
      cancel: async () => {
        end();
        await reader.cancel().catch(() => {});
      },
    });
  }

  /**
   * The MCP message to pass on, serialized anew so the peer reads exactly what was checked here; or the
   * answer that refuses it, in the shape T3 reads a peer's refusal in.
   */
  private checkCall(raw: Uint8Array, sandboxId: string, environmentId: string): string | Response {
    let message: unknown;
    try {
      message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      return refusal(400, "invalid_json");
    }
    // T3 takes no batches, and one could carry a call past the checks below
    if (!isRecord(message)) return refusal(400, "invalid_request");
    if (message.method === "tools/call") {
      const params = isRecord(message.params) ? message.params : {};
      const args = isRecord(params.arguments) ? params.arguments : {};
      const target = isRecord(args.target) ? args.target.environmentId : undefined;
      // T3 takes the peer's own id out before it forwards a call, so any other one here leads on from it
      const elsewhere = [args.environmentId, target].some((id) => id !== undefined && id !== null && id !== environmentId);
      const parent = isRecord(args.delegatedFrom) ? [args.delegatedFrom.environmentId, args.delegatedFrom.threadId] : null;
      const reason =
        typeof params.name !== "string" || WITHHELD_TOOLS.has(params.name)
          ? "This tool is not available on an environment shared through the Hub."
          : elsewhere
            ? "An environment shared through the Hub does not lead on to the ones linked to it."
            : parent && !this.isOwnThread(sandboxId, parent)
              ? "A chat can only delegate in its own name."
              : null;
      if (reason) {
        const text = JSON.stringify({ _tag: "OrchestratorMcpFailure", code: "capability_denied", message: reason });
        return json({ jsonrpc: "2.0", id: message.id ?? null, result: { content: [{ type: "text", text }], isError: true } }, 200);
      }
    }
    return JSON.stringify(message);
  }

  /** Whether a thread a VM names as its own is one: of this Hub, and not known to be on another VM. */
  private isOwnThread(sandboxId: string, [environmentId, threadId]: unknown[]): boolean {
    if (environmentId !== this.deps.state.getHub()?.environmentId || typeof threadId !== "string") return false;
    return (this.deps.sandboxOfThread(threadId) ?? sandboxId) === sandboxId;
  }
}

/**
 * The peers' tokens, each in a file only this user reads (0600 in a 0700 folder), apart from the state
 * file so nothing that reads or shows the state can carry one. Nothing here is ever uploaded to a VM.
 */
export class PeerTokenStore {
  constructor(private readonly dir: string) {}

  read(secretId: string): string | undefined {
    try {
      return readFileSync(join(this.dir, secretId), "utf8") || undefined;
    } catch {
      return undefined;
    }
  }

  write(secretId: string, token: string): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const path = join(this.dir, secretId);
    writeFileSync(`${path}.tmp`, token, { mode: 0o600, flag: "wx" });
    renameSync(`${path}.tmp`, path);
  }

  remove(secretId: string): void {
    for (const name of [secretId, `${secretId}.tmp`]) rmSync(join(this.dir, name), { force: true });
  }

  /** Drops tokens no link refers to (Sentinel stopped between storing one and recording it). */
  keepOnly(secretIds: readonly string[]): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) if (!secretIds.includes(name)) rmSync(join(this.dir, name), { force: true });
  }
}

/** A `peerLinks.link` payload, or undefined when it is not one. */
export function parseSharedPeerLinkInput(value: Record<string, unknown>): SharedPeerLinkInput | undefined {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const url = text(value.url);
  const pairingCode = text(value.pairingCode);
  if (!url || !pairingCode || !isAuthMcpClientAccess(value.access)) return undefined;
  const expectedEnvironmentId = text(value.expectedEnvironmentId);
  const expectedLabel = text(value.expectedLabel);
  const alternateUrls = Array.isArray(value.alternateUrls) ? value.alternateUrls.flatMap((u) => text(u) ?? []).slice(0, 16) : [];
  return {
    url,
    pairingCode,
    access: value.access,
    ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
    ...(expectedEnvironmentId ? { expectedEnvironmentId } : {}),
    ...(expectedLabel ? { expectedLabel } : {}),
  };
}

function viewOf(peer: HubSharedPeerRecord): SharedPeerView {
  const { environmentId, label, urls, access, linkedAt, expiresAt, lastReachedAt, lastError } = peer;
  return { environmentId, label, urls, access, linkedAt, expiresAt, lastReachedAt, lastError };
}

/** A peer's descriptor as a VM sees it: its own, without what a shared link does not offer. */
function forVm(descriptor: Record<string, unknown>): Record<string, unknown> {
  const capabilities = { ...(descriptor.capabilities as Record<string, unknown> | undefined) };
  for (const name of WITHHELD_CAPABILITIES) delete capabilities[name];
  return { ...descriptor, capabilities };
}

function linkOf(sb: HubSandboxRecord | undefined, environmentId: string): HubVmSharedPeerLinkRecord | undefined {
  return sb?.sharedPeers?.links.find((l) => l.environmentId === environmentId);
}

function preferEncrypted(origins: string[]): string[] {
  const encrypted = origins.filter((origin) => !sendsInClear(origin));
  return encrypted.length > 0 ? encrypted : origins;
}

const attemptKey = (sandboxId: string, slot: number) => `${slot}:${sandboxId}`;

function failureKind(cause: unknown): unknown {
  for (const entry of Array.isArray(cause) ? cause : []) {
    const reason = (entry as { error?: { reason?: unknown } } | null)?.error?.reason;
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return "";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isPast(iso: string): boolean {
  const ms = Date.parse(iso);
  return !Number.isFinite(ms) || ms <= Date.now();
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return applySecurityHeaders(Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } }));
}

function refusal(status: number, error: string, headers?: Record<string, string>): Response {
  return json({ error }, status, headers);
}

const renewing = () => refusal(503, "link_renewing", { "retry-after": "2" });

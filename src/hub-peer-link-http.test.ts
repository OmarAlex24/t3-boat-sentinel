import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTH_STANDARD_CLIENT_SCOPES, PEER_LINK_TOKEN_TTL_SECS, hashToken, type AuthMcpClientAccess } from "./auth.ts";
import type { SentinelConfig } from "./config.ts";
import { HubServer } from "./hub.ts";
import { MCP_PEER_LINK_SOFTWARE_ID } from "./hub-mcp-oauth.ts";
import { HubPeerLinkHttpHandler, LINK_CLIENT_PAIRING_TTL_MS } from "./hub-peer-link-http.ts";
import { buildPlaceholderThread, placeholderInputFrom } from "./hub-placeholder.ts";
import type { TerminalRpcExit } from "./hub-terminals.ts";
import { LifecycleManager } from "./lifecycle.ts";
import type { ExposedEndpoint, ExecResult, ResumeResult, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { AuthRateLimiter } from "./security.ts";
import { StateStore, type HubSandboxRecord } from "./state.ts";
import { loadT3Contracts } from "./testing/t3-contracts.ts";

const t3Contracts = await loadT3Contracts();

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const HUB_HOST = "hub.boat.example.com";
const FULL_LINK_LABEL = "T3 Code · MacBook Pro";

function makeConfig(dir: string): SentinelConfig {
  return {
    domain: "boat.example.com",
    controlHost: "ctrl.boat.example.com",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir: dir,
    controlSecret: "ctrl-secret",
    t3: { version: "0.1.0", channel: "stable", autoUpdateOnWake: false },
    boat: {
      defaultSize: "default",
      baseSnapshot: "base-t3",
      sleepAfterSecs: 600,
      archiveGraceSecs: 20,
      deleteWhen: "archived",
      archiveAction: "delete",
      settleAction: "park",
      reaperIntervalSecs: 300,
      maxSleepingHours: 0,
      sandboxPrefix: "t3s-",
      injectFiles: [],
    },
    wakePolicy: "manual",
    slots: [{ name: "boat-1", label: "Boat 1" }],
    hub: { host: HUB_HOST, label: "Boat", maxSandboxes: 5 },
    projects: {
      app: { snapshot: "env-app", workdir: "/home/user/app", repo: "https://github.com/acme/app.git" },
    },
  };
}

/** A provider that must never be asked to wake (resume) or start a VM in these tests. */
class FakeProvider implements SandboxProvider {
  readonly name = "fake";
  readonly capabilities = new Set(["pause", "snapshots"] as const);
  readonly appliesSizeOnResume = true;
  readonly sandboxes = new Map<string, SandboxInfo>();
  readonly created: string[] = [];
  readonly resumed: string[] = [];

  async create(opts: { name: string }): Promise<string> {
    const id = `sb-new-${this.created.length + 1}`;
    this.created.push(id);
    this.sandboxes.set(id, { id, name: opts.name, state: "running", stoppedAt: null });
    return id;
  }
  async info(id: string): Promise<SandboxInfo> {
    return this.sandboxes.get(id) ?? { id, name: id, state: "running", stoppedAt: null };
  }
  async list(): Promise<SandboxInfo[]> {
    return [...this.sandboxes.values()];
  }
  async delete(id: string): Promise<void> {
    this.sandboxes.delete(id);
  }
  async exposePort(): Promise<ExposedEndpoint> {
    return { url: "http://127.0.0.1:1" };
  }
  async exec(): Promise<ExecResult> {
    return { exitCode: 0, stdout: "", stderr: "" };
  }
  async execOk(): Promise<string> {
    return "";
  }
  async upload(): Promise<void> {}
  async pause(): Promise<void> {}
  async resume(id: string): Promise<ResumeResult> {
    this.resumed.push(id);
    return "resumed";
  }
  async saveSnapshot(): Promise<void> {}
  async listSnapshots(): Promise<string[]> {
    return ["base-t3", "env-app"];
  }
}

type UpstreamStream = {
  tag: string;
  payload: Record<string, unknown>;
  onValues: (values: unknown[]) => void;
  onEnd: (exit?: TerminalRpcExit, transportFailure?: boolean) => void;
};

/** A chat VM's bridge whose `subscribeThread` streams and unary answers each test scripts. */
class FakeVmBridge {
  readonly opened: Array<{ upReqId: string; tag: string; payload: Record<string, unknown> }> = [];
  readonly streams = new Map<string, UpstreamStream>();
  readonly interrupts: string[] = [];
  readonly calls: Array<{ tag: string; payload: unknown }> = [];
  responder: (tag: string, payload: unknown) => TerminalRpcExit = () => ({ _tag: "Success", value: {} });
  /** Runs (after a microtask) for each stream the Hub opens: the VM's first answer. */
  onOpen: ((upReqId: string, payload: Record<string, unknown>) => void) | null = null;
  open = true;
  private seq = 0;

  constructor(public sandbox: HubSandboxRecord) {}

  isOpen(): boolean {
    return this.open;
  }
  async waitUntilOpen(): Promise<void> {
    if (!this.open) throw new Error("VM bridge closed");
  }
  forwardToClient(): string {
    return `fwd-${++this.seq}`;
  }
  async callUnary(tag: string, payload: unknown): Promise<TerminalRpcExit> {
    this.calls.push({ tag, payload });
    return this.responder(tag, payload);
  }
  openStream(tag: string, payload: unknown, onValues: UpstreamStream["onValues"], onEnd: UpstreamStream["onEnd"]): string {
    const upReqId = `up-${++this.seq}`;
    const p = payload as Record<string, unknown>;
    this.streams.set(upReqId, { tag, payload: p, onValues, onEnd });
    this.opened.push({ upReqId, tag, payload: p });
    queueMicrotask(() => this.onOpen?.(upReqId, p));
    return upReqId;
  }
  push(upReqId: string, values: unknown[]): void {
    this.streams.get(upReqId)?.onValues(values);
  }
  end(upReqId: string, exit: TerminalRpcExit): void {
    const s = this.streams.get(upReqId);
    this.streams.delete(upReqId);
    s?.onEnd(exit);
  }
  sendInterrupt(upReqId: string): void {
    this.interrupts.push(upReqId);
    this.streams.delete(upReqId);
  }
  sendAck(): void {}
  stop(): void {
    this.open = false;
    for (const [id, s] of [...this.streams]) {
      this.streams.delete(id);
      s.onEnd({ _tag: "Failure", cause: [{ _tag: "Die", defect: "Sandbox stopped" }] }, true);
    }
  }
  last(): { upReqId: string; tag: string; payload: Record<string, unknown> } {
    return this.opened[this.opened.length - 1]!;
  }
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-hub-peer-link-http-"));
  tempDirs.push(dir);
  return dir;
}

interface HubInternals {
  bridges: Map<string, FakeVmBridge>;
  threadToSandbox: Map<string, string>;
  threadShells: Map<string, Record<string, unknown>>;
  peerLinkHttp: HubPeerLinkHttpHandler;
  storeProjectionCache(threadId: string, projection: Record<string, unknown>): void;
  registerExternalPendingLaunch(input: { threadId: string; projectKey: string; hubProjectId: string; payload: Record<string, unknown> }): void;
  updateExternalPendingLaunch(threadId: string, update: { step: string }): void;
  completeExternalPendingLaunch(threadId: string, sb: HubSandboxRecord, completion?: { actualThreadId?: string }): void;
  cancelExternalPendingLaunch(threadId: string, command: string): void;
  onWakeStatus(sandboxId: string, status: null): void;
  clientPermissions(clientId: string): readonly string[];
  buildAuthAccessSnapshot(currentClientId: string): { payload: { clientSessions: Array<Record<string, unknown>>; pairingLinks: Array<Record<string, unknown>> } };
}

function makeHub(opts: { rateLimiter?: AuthRateLimiter } = {}) {
  const cfg = makeConfig(tempDir());
  const state = new StateStore(cfg.stateDir, cfg);
  const provider = new FakeProvider();
  const lifecycle = new LifecycleManager(cfg, state, provider);
  const hub = new HubServer(cfg, state, provider, lifecycle, undefined, opts.rateLimiter);
  cleanups.push(() => hub.stop());
  state.ensureHub("Boat", Object.keys(cfg.projects));
  const internals = hub as unknown as HubInternals;
  // Liveness timers are driven per test (T3: 20 s ping, 30 s revocation recheck)
  internals.peerLinkHttp.heartbeatMs = 60_000;
  internals.peerLinkHttp.revocationCheckMs = 60_000;
  return { cfg, state, hub, provider, internals, hubProjectId: state.getHub()!.projectIds.app };
}

type Hub = ReturnType<typeof makeHub>;

function seedSandbox(h: Hub, sandboxId: string, overrides: Partial<HubSandboxRecord> = {}, opts: { bridge?: boolean; shell?: boolean } = {}) {
  const now = new Date().toISOString();
  const record: HubSandboxRecord = {
    sandboxId,
    project: "app",
    hubProjectId: h.hubProjectId,
    vmProjectId: `vm-app-${sandboxId}`,
    snapshot: "env-app",
    size: "default",
    upstreamUrl: "http://vm.invalid",
    upstreamHeaders: null,
    upstreamToken: "vm-token",
    watchdogSecret: "watchdog",
    llmToken: null,
    mcpToken: null,
    klavAgentName: null,
    threadIds: [`thread-${sandboxId}`],
    worktreePaths: [],
    phase: "running",
    createdAt: now,
    lastActiveAt: now,
    lastHeartbeatAt: now,
    sleepingSince: null,
    sleepReason: null,
    ...overrides,
  };
  h.state.setHubSandbox(record);
  const bridge = new FakeVmBridge(record);
  if (opts.bridge !== false) h.internals.bridges.set(sandboxId, bridge);
  for (const threadId of record.threadIds) {
    h.internals.threadToSandbox.set(threadId, sandboxId);
    if (opts.shell !== false) h.internals.threadShells.set(threadId, threadRow(threadId, h.hubProjectId));
  }
  return { record, bridge, threadId: record.threadIds[0]! };
}

/** A thread row as T3 lists it (every key `OrchestrationV2ThreadShell` requires). */
function threadRow(threadId: string, projectId: string, title = `Chat ${threadId}`): Record<string, unknown> {
  const input = placeholderInputFrom(
    "launch",
    { title, modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" }, runtimeMode: "full-access", interactionMode: "default" },
    threadId,
    projectId,
  )!;
  const { lastVisitedAt: _visited, ...row } = buildPlaceholderThread(input).shell;
  return { ...row, status: "idle" };
}

/** A settled chat's projection as a T3 VM answers it: one earlier user message. */
function threadProjection(threadId: string, projectId: string, text = "What we said before"): Record<string, unknown> {
  const input = placeholderInputFrom(
    "launch",
    {
      title: "Linked chat",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      initialMessage: { messageId: `msg-${threadId}`, text, attachments: [] },
    },
    threadId,
    projectId,
  )!;
  const { projection } = buildPlaceholderThread(input);
  const settled = <T extends Record<string, unknown>>(rows: T[]) => rows.map((r) => ({ ...r, runId: null }));
  const turnItems = settled(projection.turnItems as Record<string, unknown>[]).filter((i) => i.type === "user_message");
  const visible = (projection.visibleTurnItems as Array<{ item: Record<string, unknown> }>)
    .filter((r) => r.item.type === "user_message")
    .map((r) => ({ ...r, item: { ...r.item, runId: null } }));
  return { ...projection, runs: [], messages: settled(projection.messages as Record<string, unknown>[]), turnItems, visibleTurnItems: visible };
}

function addClient(
  h: Hub,
  id: string,
  opts: { peerLink?: boolean; mcpOnly?: boolean; access?: AuthMcpClientAccess; label?: string; expiresAt?: string; scopes?: string[] } = {},
): string {
  const token = `${id}-token`;
  h.state.updateHub((hub) => {
    hub.clients.push({
      id,
      tokenHash: hashToken(token),
      label: opts.label ?? id,
      pairedAt: new Date().toISOString(),
      lastSyncedSandboxId: null,
      ...(opts.peerLink ? { peerLink: true } : {}),
      ...(opts.mcpOnly ? { mcpOnly: true } : {}),
      ...(opts.access ? { access: opts.access } : {}),
      ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
      ...(opts.scopes ? { scopes: opts.scopes } : {}),
    });
  });
  return token;
}

/** A peer link session another T3 environment holds (MCP OAuth with `software_id=t3code-peer-link`). */
function addLink(h: Hub, id: string, access: AuthMcpClientAccess, expiresAt = new Date(Date.now() + 29 * 86_400_000).toISOString()): string {
  return addClient(h, id, { peerLink: true, mcpOnly: true, access, label: FULL_LINK_LABEL, expiresAt });
}

const noUpgrade = { upgrade: () => false } as never;

async function call(
  h: Hub,
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; headers?: Record<string, string>; body?: BodyInit; signal?: AbortSignal } = {},
): Promise<Response> {
  const res = await h.hub.handleHttp(
    new Request(`http://hub.test${path}`, {
      method,
      headers: { host: HUB_HOST, ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }),
    noUpgrade,
  );
  expect(res).toBeDefined();
  return res!;
}

const streamPath = (threadId: string, extra: Record<string, string> = {}) =>
  `/api/links/thread/stream?${new URLSearchParams({ thread: threadId, ...extra })}`;
const historyPath = (threadId: string, extra: Record<string, string> = { cursor: "cursor-1" }) =>
  `/api/links/thread/history?${new URLSearchParams({ thread: threadId, ...extra })}`;
const itemPath = (threadId: string, itemId: string) => `/api/links/thread/item?${new URLSearchParams({ thread: threadId, item: itemId })}`;

function pairingBody(body: Record<string, unknown>): BodyInit {
  return JSON.stringify(body);
}

/** Reads an SSE body as it arrives: `data:` items, `: ping` comments, and whether it ended. */
function sse(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: string[] = [];
  let buf = "";
  let done = false;
  void (async () => {
    try {
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        buf += decoder.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          events.push(buf.slice(0, i));
          buf = buf.slice(i + 2);
        }
      }
    } catch {
      // cancelled
    }
    done = true;
  })();
  const waitUntil = async (cond: () => boolean, timeoutMs = 2_000) => {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > timeoutMs) throw new Error(`timed out; events=${JSON.stringify(events).slice(0, 2_000)}`);
      await Bun.sleep(5);
    }
  };
  return {
    events,
    /** The next raw event matching `pred` (removed from the queue). */
    async nextRaw(pred: (raw: string) => boolean = () => true, timeoutMs?: number): Promise<string> {
      let found = -1;
      await waitUntil(() => (found = events.findIndex(pred)) >= 0, timeoutMs);
      return events.splice(found, 1)[0]!;
    },
    /** The next `data:` item matching `pred`, parsed, with its raw JSON. */
    async next(pred: (item: Record<string, unknown>) => boolean = () => true, timeoutMs?: number) {
      const raw = await this.nextRaw((e) => e.startsWith("data: ") && pred(JSON.parse(e.slice(6))), timeoutMs);
      return { item: JSON.parse(raw.slice(6)) as Record<string, unknown>, json: raw.slice(6) };
    },
    async ended(timeoutMs?: number): Promise<void> {
      await waitUntil(() => done, timeoutMs);
    },
    isDone: () => done,
    cancel: () => reader.cancel(),
  };
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const snapshotOf = (item: Record<string, unknown>) =>
  item as { kind: string; snapshotSequence: number; projection: { thread: Record<string, unknown>; messages: Array<{ text: string }> }; ids?: unknown[] };

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
}

/** The VM answers a `subscribeThread` with its (VM project id) snapshot, then `synchronized`. */
function answerWithSnapshot(bridge: FakeVmBridge, opts: { ids?: boolean } = {}): void {
  // The VM's copy of each thread stays the same between reads (same JSON, same hash)
  const projections = new Map<string, Record<string, unknown>>();
  bridge.onOpen = (upReqId, payload) => {
    const threadId = String(payload.threadId);
    if (!projections.has(threadId)) projections.set(threadId, threadProjection(threadId, bridge.sandbox.vmProjectId, "Live from the VM"));
    bridge.push(upReqId, [
      {
        kind: "snapshot",
        snapshotSequence: 5,
        projection: projections.get(threadId),
        ...(opts.ids ? { ids: [threadId, bridge.sandbox.vmProjectId] } : {}),
      },
      { kind: "synchronized" },
    ]);
  };
}

// ── Admission ────────────────────────────────────────────────────────────────────────────────────

describe("link destination admission", () => {
  test("every route refuses browsers, missing/invalid/expired bearers, interactive clients and non-link MCP sessions with T3's bodies", async () => {
    const h = makeHub();
    const { threadId } = seedSandbox(h, "sb-1");
    const full = addLink(h, "link-full", "full-access");
    const expired = addLink(h, "link-expired", "full-access", new Date(Date.now() - 1_000).toISOString());
    const owner = addClient(h, "owner");
    const mcpPlain = addClient(h, "mcp-plain", { mcpOnly: true, access: "full-access" });

    const threadRoutes = [streamPath(threadId), historyPath(threadId), itemPath(threadId, "item-1")];
    for (const path of threadRoutes) {
      const cases: Array<[string | undefined, Record<string, string>, number, string]> = [
        [undefined, {}, 401, "unauthorized"],
        ["not-a-token", {}, 401, "unauthorized"],
        [expired, {}, 401, "unauthorized"],
        [owner, {}, 401, "unauthorized"],
        [mcpPlain, {}, 403, "not_a_link_session"],
        // Before any credential check: even a valid full-access link from a browser
        [full, { origin: "https://evil.example" }, 403, "origin_not_allowed"],
      ];
      for (const [token, headers, status, error] of cases) {
        const res = await call(h, "GET", path, { token, headers });
        expect({ path, token, status: res.status }).toEqual({ path, token, status });
        expect(await res.json()).toEqual({ error });
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("access-control-allow-origin")).toBeNull();
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      }
    }

    const pairing = pairingBody({ scopes: ["orchestration:read"], clientLabel: "iPhone" });
    const pairingCases: Array<[string | undefined, Record<string, string>, number, string, string]> = [
      [undefined, {}, 401, "EnvironmentHttpUnauthorizedError", "Only a linked environment's session is accepted here."],
      ["not-a-token", {}, 401, "EnvironmentHttpUnauthorizedError", "Only a linked environment's session is accepted here."],
      [expired, {}, 401, "EnvironmentHttpUnauthorizedError", "Only a linked environment's session is accepted here."],
      [owner, {}, 401, "EnvironmentHttpUnauthorizedError", "Only a linked environment's session is accepted here."],
      [mcpPlain, {}, 403, "EnvironmentHttpForbiddenError", "Only a full-access link may pair a client here."],
      [full, { origin: "https://evil.example" }, 403, "EnvironmentHttpForbiddenError", "This route does not accept browser requests."],
    ];
    for (const [token, headers, status, tag, message] of pairingCases) {
      const res = await call(h, "POST", "/api/peer-link/client-pairing", { token, headers: { "content-type": "application/json", ...headers }, body: pairing });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ _tag: tag, message });
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("pragma")).toBe("no-cache");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
    // Nothing reached the VM, nothing was minted
    expect(h.internals.bridges.get("sb-1")!.opened).toHaveLength(0);
    expect(h.hub.getAuth().listPairingLinks()).toHaveLength(0);
  });

  test("thread reads admit every link access level; pairing only a full-access link", async () => {
    const h = makeHub();
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    answerWithSnapshot(bridge);
    const levels: AuthMcpClientAccess[] = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];
    for (const access of levels) {
      const token = addLink(h, `link-${access}`, access);
      const res = await call(h, "GET", streamPath(threadId), { token });
      expect({ access, status: res.status }).toEqual({ access, status: 200 });
      const reader = sse(res);
      expect(snapshotOf((await reader.next((i) => i.kind === "snapshot")).item).projection.messages[0]!.text).toBe("Live from the VM");
      await reader.cancel();

      const pair = await call(h, "POST", "/api/peer-link/client-pairing", {
        token,
        body: pairingBody({ scopes: ["orchestration:read"], clientLabel: "iPhone" }),
      });
      if (access === "full-access") {
        expect(pair.status).toBe(200);
      } else {
        expect({ access, status: pair.status }).toEqual({ access, status: 403 });
        expect(await pair.json()).toEqual({ _tag: "EnvironmentHttpForbiddenError", message: "Only a full-access link may pair a client here." });
      }
    }
  });

  test("an admitted read renews the link's rolling 30-day expiry and returns it as t3-link-expires-at", async () => {
    const h = makeHub();
    const { threadId } = seedSandbox(h, "sb-1", {}, { bridge: false });
    const stale = new Date(Date.now() + 86_400_000).toISOString();
    const token = addLink(h, "link-full", "full-access", stale);
    const before = Date.now();
    const unauthenticated = await call(h, "GET", itemPath(threadId, "missing-item"));
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("t3-link-expires-at")).toBeNull();
    const admitted = await call(h, "GET", historyPath(threadId, {}), { token });
    // Admitted (renewed) even though the request itself is invalid
    expect(admitted.status).toBe(400);
    expect(await admitted.json()).toEqual({ error: "invalid_request" });
    const renewed = admitted.headers.get("t3-link-expires-at")!;
    expect(Date.parse(renewed)).toBeGreaterThanOrEqual(before + PEER_LINK_TOKEN_TTL_SECS * 1000 - 5_000);
    expect(h.state.getHub()!.clients.find((c) => c.id === "link-full")!.expiresAt).toBe(renewed);
    // Within a day of the window: kept as is (no write per request)
    const again = await call(h, "GET", historyPath(threadId, {}), { token });
    expect(again.headers.get("t3-link-expires-at")).toBe(renewed);
  });

  test("repeated bad bearers are rate limited per IP", async () => {
    const h = makeHub({ rateLimiter: new AuthRateLimiter() });
    const { threadId } = seedSandbox(h, "sb-1", {}, { bridge: false });
    for (let i = 0; i < 15; i++) {
      const res = await call(h, "GET", streamPath(threadId), { token: `bad-${i}`, headers: { "x-forwarded-for": "203.0.113.9" } });
      expect(res.status).toBe(401);
    }
    const limited = await call(h, "GET", streamPath(threadId), { token: "bad-x", headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    // Another IP is not affected
    const other = await call(h, "GET", streamPath(threadId), { token: "bad-y", headers: { "x-forwarded-for": "203.0.113.10" } });
    expect(other.status).toBe(401);
  });
});

// ── GET /api/links/thread/stream (running VM) ────────────────────────────────────────────────────

describe("linked thread stream from a running VM", () => {
  test("relays the VM's bounded snapshot and live items as SSE with compact opt-ins, Hub project ids and delegatedFrom", async () => {
    const h = makeHub();
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    const delegatedFrom = { environmentId: "env-mac", threadId: "coord-1", title: "Coordinator" };
    h.state.updateHub((hub) => {
      hub.threadLinkOrigins = { [threadId]: { sessionId: "link-full", label: FULL_LINK_LABEL, access: "full-access", delegatedFrom } };
    });
    answerWithSnapshot(bridge, { ids: true });
    const token = addLink(h, "link-full", "full-access");
    const res = await call(h, "GET", streamPath(threadId, { compactTurnItems: "1", dedupeBodies: "1", compactIds: "1", textDeltas: "1", compactItemBodies: "1" }), {
      token,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.headers.get("t3-link-expires-at")).toBeTruthy();
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(bridge.opened).toHaveLength(1);
    expect(bridge.last().tag).toBe("orchestration.subscribeThread");
    expect(bridge.last().payload).toEqual({
      threadId,
      acceptBoundedSnapshot: true,
      acceptCompactTurnItems: true,
      acceptDedupedBodies: true,
      acceptCompactIds: true,
      acceptTextDeltas: true,
      acceptCompactItemBodies: true,
    });

    const reader = sse(res);
    const { item: snapItem } = await reader.next((i) => i.kind === "snapshot");
    const snap = snapshotOf(snapItem);
    expect(snap.snapshotSequence).toBe(5);
    expect(snap.projection.thread.projectId).toBe(h.hubProjectId);
    expect(snap.projection.thread.delegatedFrom).toEqual(delegatedFrom);
    // The compact id table is rewritten too
    expect(snap.ids).toEqual([threadId, h.hubProjectId]);
    expect((await reader.next()).item).toEqual({ kind: "synchronized" });
    if (t3Contracts) {
      const { ids: _ids, ...plain } = snapItem;
      expect(t3Contracts.decodeSuccess("peerLinks.subscribeThread", plain)).toEqual({ ok: true });
    }

    // Live: a thread event replacing the record keeps Hub ids and the remote parent
    const row = { ...threadRow(threadId, bridge.sandbox.vmProjectId), title: "Renamed" };
    bridge.push(bridge.last().upReqId, [{ kind: "event", sequence: 6, event: { type: "thread.metadata-updated", payload: row } }]);
    const live = (await reader.next((i) => i.kind === "event")).item as { event: { payload: Record<string, unknown> } };
    expect(live.event.payload).toMatchObject({ id: threadId, title: "Renamed", projectId: h.hubProjectId, delegatedFrom });
    await reader.cancel();
  });

  test("a minimal subscription asks the VM only for a bounded snapshot", async () => {
    const h = makeHub();
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    answerWithSnapshot(bridge);
    const token = addLink(h, "link-full", "full-access");
    const reader = sse(await call(h, "GET", streamPath(threadId), { token }));
    await reader.next((i) => i.kind === "snapshot");
    expect(bridge.last().payload).toEqual({ threadId, acceptBoundedSnapshot: true });
    await reader.cancel();
  });

  test("ifSnapshotMatches answers synchronized for the snapshot the linked environment holds, and the full snapshot otherwise", async () => {
    const h = makeHub();
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    answerWithSnapshot(bridge);
    const token = addLink(h, "link-full", "full-access");

    const first = sse(await call(h, "GET", streamPath(threadId), { token }));
    const { json } = await first.next((i) => i.kind === "snapshot");
    await first.cancel();
    const hash = sha256(json);

    const matching = sse(await call(h, "GET", streamPath(threadId, { ifSnapshotMatches: hash }), { token }));
    expect(await matching.nextRaw()).toBe('data: {"kind":"synchronized"}');
    // Only the first snapshot is compared: a later one is sent in full
    bridge.push(bridge.last().upReqId, [
      { kind: "snapshot", snapshotSequence: 5, projection: threadProjection(threadId, bridge.sandbox.vmProjectId, "Live from the VM") },
    ]);
    expect(snapshotOf((await matching.next((i) => i.kind === "snapshot")).item).snapshotSequence).toBe(5);
    await matching.cancel();

    const stale = sse(await call(h, "GET", streamPath(threadId, { ifSnapshotMatches: "0".repeat(64) }), { token }));
    const full = await stale.next();
    expect(full.item.kind).toBe("snapshot");
    expect(full.json).toBe(json);
    await stale.cancel();
  });

  test("heartbeats keep the stream alive; a client that goes away stops the VM stream at once", async () => {
    const h = makeHub();
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    answerWithSnapshot(bridge);
    h.internals.peerLinkHttp.heartbeatMs = 20;
    const token = addLink(h, "link-full", "full-access");

    const reader = sse(await call(h, "GET", streamPath(threadId), { token }));
    await reader.next((i) => i.kind === "snapshot");
    expect(await reader.nextRaw((e) => e === ": ping")).toBe(": ping");
    const upReqId = bridge.last().upReqId;
    await reader.cancel();
    await waitFor(() => bridge.interrupts.includes(upReqId));
    expect(h.internals.peerLinkHttp.streamCount()).toBe(0);

    // A request abort (the socket closed) does the same
    const controller = new AbortController();
    const aborted = sse(await call(h, "GET", streamPath(threadId), { token, signal: controller.signal }));
    await aborted.next((i) => i.kind === "snapshot");
    const abortedUp = bridge.last().upReqId;
    controller.abort();
    await waitFor(() => bridge.interrupts.includes(abortedUp));
    expect(h.internals.peerLinkHttp.streamCount()).toBe(0);
    await aborted.ended();
  });

  test("over a real socket, the SSE stream flows live and a linked environment that disconnects stops the VM stream at once", async () => {
    const h = makeHub();
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    answerWithSnapshot(bridge);
    const token = addLink(h, "link-full", "full-access");
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req, srv) => (await h.hub.handleHttp(req, srv as never)) ?? new Response("unhandled", { status: 500 }),
    });
    cleanups.push(() => server.stop(true));
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${server.port}${streamPath(threadId)}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = sse(res);
    await reader.next((i) => i.kind === "snapshot");
    const upReqId = bridge.last().upReqId;
    bridge.push(upReqId, [{ kind: "event", sequence: 6, event: { type: "thread.visited", payload: { id: threadId } } }]);
    expect((await reader.next((i) => i.kind === "event")).item).toMatchObject({ sequence: 6 });
    controller.abort();
    await waitFor(() => bridge.interrupts.includes(upReqId));
    expect(h.internals.peerLinkHttp.streamCount()).toBe(0);
  });

  test("the stream ends when the VM ends it or goes to sleep, so the linked environment reopens it", async () => {
    const h = makeHub();
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    answerWithSnapshot(bridge);
    const token = addLink(h, "link-full", "full-access");
    const reader = sse(await call(h, "GET", streamPath(threadId), { token }));
    await reader.next((i) => i.kind === "snapshot");
    bridge.end(bridge.last().upReqId, { _tag: "Success", value: undefined });
    await reader.ended();
    expect(bridge.interrupts).toHaveLength(0);

    const second = sse(await call(h, "GET", streamPath(threadId), { token }));
    await second.next((i) => i.kind === "snapshot");
    bridge.stop();
    await second.ended();
    expect(h.internals.peerLinkHttp.streamCount()).toBe(0);
  });

  test("revoking the link ends its open streams at once (revoke, revoke-others, /oauth/mcp/revoke) and on the periodic recheck", async () => {
    const h = makeHub();
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    answerWithSnapshot(bridge);
    const owner = addClient(h, "owner");

    const open = async (token: string) => {
      const reader = sse(await call(h, "GET", streamPath(threadId), { token }));
      await reader.next((i) => i.kind === "snapshot");
      return { reader, upReqId: bridge.last().upReqId };
    };

    // 1. The owner revokes the link's session
    const a = addLink(h, "link-a", "full-access");
    const streamA = await open(a);
    const revoke = await call(h, "POST", "/api/auth/clients/revoke", { token: owner, body: JSON.stringify({ sessionId: "link-a" }) });
    expect(await revoke.json()).toEqual({ revoked: true });
    await streamA.reader.ended();
    expect(bridge.interrupts).toContain(streamA.upReqId);

    // 2. The owner revokes every other session
    const b = addLink(h, "link-b", "full-access");
    const streamB = await open(b);
    const others = await call(h, "POST", "/api/auth/clients/revoke-others", { token: owner });
    expect(((await others.json()) as { revokedCount: number }).revokedCount).toBe(1);
    await streamB.reader.ended();
    expect(bridge.interrupts).toContain(streamB.upReqId);

    // 3. The linked environment revokes its own token (RFC 7009)
    const c = addLink(h, "link-c", "full-access");
    const streamC = await open(c);
    const mcpRevoke = await call(h, "POST", "/oauth/mcp/revoke", {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: c }).toString(),
    });
    expect(mcpRevoke.status).toBe(200);
    await streamC.reader.ended();
    expect(bridge.interrupts).toContain(streamC.upReqId);

    // 4. Gone without a broadcast (another process, expiry): the periodic recheck ends it
    h.internals.peerLinkHttp.revocationCheckMs = 20;
    const d = addLink(h, "link-d", "full-access");
    const streamD = await open(d);
    h.state.updateHub((hub) => {
      hub.clients = hub.clients.filter((cl) => cl.id !== "link-d");
    });
    await streamD.reader.ended();
    expect(bridge.interrupts).toContain(streamD.upReqId);
    expect(h.internals.peerLinkHttp.streamCount()).toBe(0);

    // 5. Revoked while its VM has not answered yet: the read fails as 401 unauthorized now, not after the first-item bound
    bridge.onOpen = null;
    const e = addLink(h, "link-e", "full-access");
    const started = Date.now();
    const pending = call(h, "GET", streamPath(threadId), { token: e });
    await waitFor(() => bridge.streams.size === 1);
    const waitingUp = bridge.last().upReqId;
    await call(h, "POST", "/api/auth/clients/revoke", { token: owner, body: JSON.stringify({ sessionId: "link-e" }) });
    const refused = await pending;
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: "unauthorized" });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(bridge.interrupts).toContain(waitingUp);
  });

  test("an unknown or deleted thread is thread_not_found, never a bare 404; a VM failure before the first item is mapped", async () => {
    const h = makeHub();
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    const token = addLink(h, "link-full", "full-access");

    const unknown = await call(h, "GET", streamPath("no-such-thread"), { token });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "thread_not_found" });

    const missingParam = await call(h, "GET", "/api/links/thread/stream", { token });
    expect(missingParam.status).toBe(400);
    expect(await missingParam.json()).toEqual({ error: "invalid_request" });

    // The VM no longer has it
    bridge.onOpen = (upReqId) =>
      bridge.end(upReqId, {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2GetThreadProjectionError", threadId, message: `Thread ${threadId} was not found.` } }],
      });
    const gone = await call(h, "GET", streamPath(threadId), { token });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "thread_not_found" });

    // Any other VM failure
    bridge.onOpen = (upReqId) => bridge.end(upReqId, { _tag: "Failure", cause: [{ _tag: "Die", defect: "boom" }] });
    const failed = await call(h, "GET", streamPath(threadId), { token });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "thread_read_failed" });
    expect(bridge.interrupts).toHaveLength(0);

    // A VM that never answers: bounded, and its stream is stopped
    h.internals.peerLinkHttp.firstItemTimeoutMs = 30;
    bridge.onOpen = null;
    const silent = await call(h, "GET", streamPath(threadId), { token });
    expect(silent.status).toBe(500);
    expect(bridge.interrupts).toContain(bridge.last().upReqId);

    // Deleted on the Hub
    h.internals.threadShells.set(threadId, { ...h.internals.threadShells.get(threadId)!, deletedAt: new Date().toISOString() });
    const deleted = await call(h, "GET", streamPath(threadId), { token });
    expect(deleted.status).toBe(404);
    expect(await deleted.json()).toEqual({ error: "thread_not_found" });
    expect(h.internals.peerLinkHttp.streamCount()).toBe(0);
  });
});

// ── GET /api/links/thread/stream (the Hub's copy) ─────────────────────────────────────────────────

describe("linked thread stream from the Hub's copy", () => {
  test("a sleeping, parked or read-only chat is served from the Hub's copy without waking its VM", async () => {
    const h = makeHub();
    const token = addLink(h, "link-ro", "read-only");
    const sleeping = seedSandbox(h, "sb-sleep", { phase: "sleeping", sleepingSince: new Date().toISOString() });
    const parked = seedSandbox(h, "sb-park", { phase: "sleeping", sleepingSince: new Date().toISOString(), parkedAt: new Date().toISOString() });
    for (const { threadId } of [sleeping, parked]) {
      h.internals.storeProjectionCache(threadId, threadProjection(threadId, h.hubProjectId, `Cached ${threadId}`));
    }
    // A read-only chat whose parked VM expired: no sandbox left at all
    const expiredId = "thread-expired";
    h.internals.threadShells.set(expiredId, threadRow(expiredId, h.hubProjectId));
    h.internals.storeProjectionCache(expiredId, threadProjection(expiredId, h.hubProjectId, "Cached thread-expired"));
    h.state.updateHub((hub) => {
      hub.expiredThreads = {
        [expiredId]: {
          threadId: expiredId,
          project: "app",
          hubProjectId: h.hubProjectId,
          sandboxId: "sb-gone",
          parkedAt: null,
          expiredAt: new Date().toISOString(),
          reason: "parked-ttl",
        },
      };
    });

    for (const threadId of [sleeping.threadId, parked.threadId, expiredId]) {
      const res = await call(h, "GET", streamPath(threadId), { token });
      expect({ threadId, status: res.status }).toEqual({ threadId, status: 200 });
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      const reader = sse(res);
      const { item } = await reader.next();
      const snap = snapshotOf(item);
      expect(snap.kind).toBe("snapshot");
      expect(snap.snapshotSequence).toBe(0);
      expect(snap.projection.messages[0]!.text).toBe(`Cached ${threadId}`);
      expect((await reader.next()).item).toEqual({ kind: "synchronized" });
      if (t3Contracts) {
        expect(t3Contracts.decodeSuccess("peerLinks.subscribeThread", item)).toEqual({ ok: true });
        expect(t3Contracts.decodeSuccess("peerLinks.subscribeThread", { kind: "synchronized" })).toEqual({ ok: true });
      }
      await reader.cancel();
    }
    expect(h.provider.resumed).toEqual([]);
    expect(sleeping.bridge.opened).toHaveLength(0);
    expect(parked.bridge.opened).toHaveLength(0);
    expect(h.state.getHubSandbox("sb-sleep")!.phase).toBe("sleeping");
    expect(h.state.getHubSandbox("sb-park")!.phase).toBe("sleeping");

    // No copy at all (no cached history, no row): 503, never a bare 404 and never a wake
    const bare = seedSandbox(h, "sb-bare", { phase: "sleeping", sleepingSince: new Date().toISOString() }, { shell: false });
    const none = await call(h, "GET", streamPath(bare.threadId), { token });
    expect(none.status).toBe(503);
    expect(await none.json()).toEqual({ error: "thread_vm_sleeping" });
    expect(h.provider.resumed).toEqual([]);
  });

  test("ifSnapshotMatches applies to the Hub's copy too", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    // A booting chat's placeholder is the same copy on every read
    const threadId = "thread-booting";
    h.internals.registerExternalPendingLaunch({
      threadId,
      projectKey: "app",
      hubProjectId: h.hubProjectId,
      payload: {
        threadId,
        projectId: h.hubProjectId,
        title: "Booting worker",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
    const first = sse(await call(h, "GET", streamPath(threadId), { token }));
    const { json } = await first.next((i) => i.kind === "snapshot");
    await first.cancel();
    const again = sse(await call(h, "GET", streamPath(threadId, { ifSnapshotMatches: sha256(json) }), { token }));
    expect(await again.nextRaw()).toBe('data: {"kind":"synchronized"}');
    await again.cancel();
  });

  test("a sleeping chat's open stream follows its VM on the same connection once the VM wakes", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    const { threadId, bridge } = seedSandbox(h, "sb-sleep", { phase: "sleeping", sleepingSince: new Date().toISOString() });
    answerWithSnapshot(bridge);
    h.internals.storeProjectionCache(threadId, threadProjection(threadId, h.hubProjectId, "Cached before sleep"));
    const reader = sse(await call(h, "GET", streamPath(threadId, { compactIds: "1" }), { token }));
    expect(snapshotOf((await reader.next((i) => i.kind === "snapshot")).item).projection.messages[0]!.text).toBe("Cached before sleep");
    expect(bridge.opened).toHaveLength(0);

    // Woken by someone else (a message): the stream moves to the VM
    h.state.updateHubSandbox("sb-sleep", (s) => {
      s.phase = "running";
      s.sleepingSince = null;
    });
    h.internals.onWakeStatus("sb-sleep", null);
    expect(bridge.opened).toHaveLength(1);
    expect(bridge.last().payload).toEqual({ threadId, acceptBoundedSnapshot: true, acceptCompactIds: true });
    const live = snapshotOf((await reader.next((i) => i.kind === "snapshot")).item);
    expect(live.snapshotSequence).toBe(5);
    expect(live.projection.messages[0]!.text).toBe("Live from the VM");
    expect(live.projection.thread.projectId).toBe(h.hubProjectId);
    expect(reader.isDone()).toBe(false);
    expect(h.provider.resumed).toEqual([]);
    await reader.cancel();
    await waitFor(() => bridge.interrupts.includes(bridge.last().upReqId));
  });

  test("a booting chat serves its placeholder, follows boot steps, and hands off to the VM on the same connection", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    const threadId = "thread-booting";
    h.internals.registerExternalPendingLaunch({
      threadId,
      projectKey: "app",
      hubProjectId: h.hubProjectId,
      payload: {
        threadId,
        projectId: h.hubProjectId,
        title: "Booting worker",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        initialMessage: { messageId: "msg-boot", text: "Start while booting", attachments: [] },
      },
    });
    const res = await call(h, "GET", streamPath(threadId), { token });
    expect(res.status).toBe(200);
    const reader = sse(res);
    const placeholder = (await reader.next((i) => i.kind === "snapshot")).item as {
      snapshotSequence: number;
      projection: { runs: Array<{ status: string }>; messages: Array<{ text: string }> };
    };
    expect(placeholder.snapshotSequence).toBe(0);
    expect(placeholder.projection.runs[0]!.status).toBe("preparing");
    expect(placeholder.projection.messages[0]!.text).toBe("Start while booting");
    if (t3Contracts) expect(t3Contracts.decodeSuccess("peerLinks.subscribeThread", placeholder)).toEqual({ ok: true });

    h.internals.updateExternalPendingLaunch(threadId, { step: "Cloning the repository" });
    const step = (await reader.next((i) => i.kind === "snapshot")).item;
    expect(JSON.stringify(step)).toContain("Cloning the repository");

    // History is not readable until the VM runs (503, never a wake)
    const history = await call(h, "GET", historyPath(threadId), { token });
    expect(history.status).toBe(503);
    expect(await history.json()).toEqual({ error: "thread_vm_sleeping" });

    const { record, bridge } = seedSandbox(h, "sb-boot", { threadIds: [] });
    answerWithSnapshot(bridge);
    h.internals.completeExternalPendingLaunch(threadId, record);
    expect(bridge.last().payload).toEqual({ threadId, acceptBoundedSnapshot: true });
    const live = snapshotOf((await reader.next((i) => i.kind === "snapshot")).item);
    expect(live.snapshotSequence).toBe(5);
    expect(live.projection.messages[0]!.text).toBe("Live from the VM");
    expect(reader.isDone()).toBe(false);
    await reader.cancel();
  });

  test("a booting chat the VM creates under another id keeps its open stream; a cancelled launch ends it", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    const launch = (threadId: string) =>
      h.internals.registerExternalPendingLaunch({
        threadId,
        projectKey: "app",
        hubProjectId: h.hubProjectId,
        payload: {
          threadId,
          projectId: h.hubProjectId,
          title: `Worker ${threadId}`,
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });

    launch("thread-remap");
    const remapped = sse(await call(h, "GET", streamPath("thread-remap"), { token }));
    await remapped.next((i) => i.kind === "snapshot");
    const { record, bridge } = seedSandbox(h, "sb-remap", { threadIds: [] });
    answerWithSnapshot(bridge);
    h.internals.completeExternalPendingLaunch("thread-remap", record, { actualThreadId: "vm-actual" });
    expect(bridge.last().payload.threadId).toBe("vm-actual");
    expect(snapshotOf((await remapped.next((i) => i.kind === "snapshot")).item).projection.thread.id).toBe("vm-actual");
    await remapped.cancel();

    launch("thread-cancel");
    const cancelled = sse(await call(h, "GET", streamPath("thread-cancel"), { token }));
    await cancelled.next((i) => i.kind === "snapshot");
    h.internals.cancelExternalPendingLaunch("thread-cancel", "thread.archive");
    await cancelled.ended();
    const after = await call(h, "GET", streamPath("thread-cancel"), { token });
    expect(after.status).toBe(404);
    expect(await after.json()).toEqual({ error: "thread_not_found" });
  });
});

// ── GET /api/links/thread/history ─────────────────────────────────────────────────────────────────

describe("linked thread history", () => {
  function startHistoryVm(answer: (url: URL) => Response) {
    const seen: Array<{ path: string; query: Record<string, string>; headers: Record<string, string> }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        seen.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), headers: Object.fromEntries(req.headers) });
        return answer(url);
      },
    });
    cleanups.push(() => server.stop(true));
    return { url: `http://127.0.0.1:${server.port}`, seen };
  }

  test("pages a running chat's history from its VM with Hub project ids", async () => {
    const h = makeHub();
    const token = addLink(h, "link-ro", "read-only");
    let vmProjectId = "";
    let status = 200;
    const vm = startHistoryVm((url) => {
      if (status !== 200) return Response.json({ _tag: "EnvironmentNotFound", reason: "thread_not_found" }, { status });
      const threadId = decodeURIComponent(url.pathname.split("/")[4]!);
      const projection = threadProjection(threadId, vmProjectId) as { visibleTurnItems: unknown[] };
      return Response.json({ snapshotSequence: 3, items: projection.visibleTurnItems, nextCursor: null, hasMoreHistory: false, ids: [vmProjectId] });
    });
    const { threadId, record } = seedSandbox(h, "sb-1", { upstreamUrl: vm.url, upstreamHeaders: { "x-boat-route": "sb-1" } });
    vmProjectId = record.vmProjectId;

    const res = await call(h, "GET", historyPath(threadId, { cursor: "cursor 1", compactIds: "1" }), { token });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("t3-link-expires-at")).toBeTruthy();
    const page = (await res.json()) as { items: unknown[]; ids: string[]; hasMoreHistory: boolean };
    expect(page.ids).toEqual([h.hubProjectId]);
    expect(page.items).toHaveLength(1);
    expect(vm.seen).toHaveLength(1);
    expect(vm.seen[0]!.path).toBe(`/api/orchestration/threads/${encodeURIComponent(threadId)}/history`);
    expect(vm.seen[0]!.query).toEqual({ cursor: "cursor 1", compactIds: "1" });
    expect(vm.seen[0]!.headers["x-t3-orchestration-protocol"]).toBe("2");
    expect(vm.seen[0]!.headers.authorization).toBe("Bearer vm-token");
    expect(vm.seen[0]!.headers["x-boat-route"]).toBe("sb-1");
    if (t3Contracts) {
      const { ids: _ids, ...plain } = page as unknown as Record<string, unknown>;
      expect(t3Contracts.decodeSuccess("peerLinks.threadHistoryPage", plain)).toEqual({ ok: true });
    }

    // Without compactIds the VM is not asked for an id table
    await call(h, "GET", historyPath(threadId, { cursor: "c2" }), { token });
    expect(vm.seen[1]!.query).toEqual({ cursor: "c2" });

    status = 404;
    const gone = await call(h, "GET", historyPath(threadId), { token });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "thread_not_found" });
    status = 500;
    const failed = await call(h, "GET", historyPath(threadId), { token });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "thread_read_failed" });
  });

  test("an unknown thread is thread_not_found; a sleeping or parked chat is 503 without waking it; a missing cursor is invalid", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    const vm = startHistoryVm(() => Response.json({}));
    const sleeping = seedSandbox(h, "sb-sleep", { phase: "sleeping", sleepingSince: new Date().toISOString(), upstreamUrl: vm.url });
    const parked = seedSandbox(h, "sb-park", { phase: "sleeping", parkedAt: new Date().toISOString(), upstreamUrl: vm.url });
    h.internals.storeProjectionCache(sleeping.threadId, threadProjection(sleeping.threadId, h.hubProjectId));

    const unknown = await call(h, "GET", historyPath("no-such-thread"), { token });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "thread_not_found" });

    for (const { threadId } of [sleeping, parked]) {
      const res = await call(h, "GET", historyPath(threadId), { token });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "thread_vm_sleeping" });
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("t3-link-expires-at")).toBeTruthy();
    }
    const noCursor = await call(h, "GET", historyPath(sleeping.threadId, {}), { token });
    expect(noCursor.status).toBe(400);
    expect(await noCursor.json()).toEqual({ error: "invalid_request" });
    expect(vm.seen).toHaveLength(0);
    expect(h.provider.resumed).toEqual([]);
  });
});

// ── GET /api/links/thread/item ────────────────────────────────────────────────────────────────────

describe("linked thread item", () => {
  test("reads a turn item from a running VM with Hub project ids, mapping VM failures", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    const { threadId, bridge } = seedSandbox(h, "sb-1");
    const turnItem = (threadProjection(threadId, h.hubProjectId).turnItems as Array<Record<string, unknown>>)[0]!;
    bridge.responder = (tag, payload) => {
      const { itemId } = payload as { itemId: string };
      if (tag !== "orchestration.getTurnItem") return { _tag: "Success", value: {} };
      if (itemId === "vm-ids") return { _tag: "Success", value: { item: { ...turnItem, id: itemId, origin: { projectId: bridge.sandbox.vmProjectId } } } };
      if (itemId === "gone") {
        return { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2GetThreadProjectionError", threadId, message: "Thread not found" } }] };
      }
      if (itemId === "boom") return { _tag: "Failure", cause: [{ _tag: "Die", defect: "boom" }] };
      return { _tag: "Success", value: { item: turnItem } };
    };

    const res = await call(h, "GET", itemPath(threadId, String(turnItem.id)), { token });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("t3-link-expires-at")).toBeTruthy();
    const body = (await res.json()) as { item: Record<string, unknown> };
    expect(body.item.id).toBe(turnItem.id);
    expect(bridge.calls.at(-1)).toEqual({ tag: "orchestration.getTurnItem", payload: { threadId, itemId: String(turnItem.id) } });
    if (t3Contracts) expect(t3Contracts.decodeSuccess("peerLinks.threadItem", body)).toEqual({ ok: true });

    const rewritten = (await (await call(h, "GET", itemPath(threadId, "vm-ids"), { token })).json()) as { item: { origin: { projectId: string } } };
    expect(rewritten.item.origin.projectId).toBe(h.hubProjectId);

    const gone = await call(h, "GET", itemPath(threadId, "gone"), { token });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "thread_not_found" });
    const boom = await call(h, "GET", itemPath(threadId, "boom"), { token });
    expect(boom.status).toBe(500);
    expect(await boom.json()).toEqual({ error: "thread_read_failed" });
    const noItem = await call(h, "GET", `/api/links/thread/item?thread=${threadId}`, { token });
    expect(noItem.status).toBe(400);
  });

  test("a sleeping or parked chat's cached turn item is served without waking its VM; an uncached one is 503", async () => {
    const h = makeHub();
    const token = addLink(h, "link-ro", "read-only");
    for (const [id, extra] of [
      ["sb-sleep", {}],
      ["sb-park", { parkedAt: new Date().toISOString() }],
    ] as const) {
      const { threadId, bridge } = seedSandbox(h, id, { phase: "sleeping", sleepingSince: new Date().toISOString(), ...extra });
      const projection = threadProjection(threadId, h.hubProjectId);
      h.internals.storeProjectionCache(threadId, projection);
      const turnItem = (projection.turnItems as Array<Record<string, unknown>>)[0]!;
      const res = await call(h, "GET", itemPath(threadId, String(turnItem.id)), { token });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ item: turnItem });
      if (t3Contracts) expect(t3Contracts.decodeSuccess("peerLinks.threadItem", body)).toEqual({ ok: true });
      const missing = await call(h, "GET", itemPath(threadId, "not-cached"), { token });
      expect(missing.status).toBe(503);
      expect(await missing.json()).toEqual({ error: "thread_vm_sleeping" });
      expect(bridge.calls).toHaveLength(0);
    }
    expect(h.provider.resumed).toEqual([]);
  });
});

// ── POST /api/peer-link/client-pairing ────────────────────────────────────────────────────────────

describe("pairing through a linked environment", () => {
  test("mints a 3-minute one-time client pairing narrowed to the standard scopes it holds, named via the link", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    const before = Date.now();
    const res = await call(h, "POST", "/api/peer-link/client-pairing", {
      token,
      headers: { "content-type": "application/json" },
      body: pairingBody({ scopes: [...AUTH_STANDARD_CLIENT_SCOPES, "relay:configure", "review:write", "bogus"], clientLabel: "  iPhone 17 Pro  " }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    expect(res.headers.get("t3-link-expires-at")).toBeTruthy();
    const minted = (await res.json()) as { credential: string; expiresAt: string };
    expect(Object.keys(minted).sort()).toEqual(["credential", "expiresAt"]);
    expect(Date.parse(minted.expiresAt) - before).toBeGreaterThan(LINK_CLIENT_PAIRING_TTL_MS - 5_000);
    expect(Date.parse(minted.expiresAt) - before).toBeLessThanOrEqual(LINK_CLIENT_PAIRING_TTL_MS + 1_000);
    if (t3Contracts) expect(t3Contracts.decodeHttp("peerLink", "clientPairing", minted)).toEqual({ ok: true });
    const [entry] = h.hub.getAuth().listPairingLinks();
    expect(entry!.label).toBe("iPhone 17 Pro · via MacBook Pro");
    expect(entry!.scopes).toEqual([...AUTH_STANDARD_CLIENT_SCOPES]);
    expect(entry!.scopes).not.toContain("relay:configure");
    expect(entry!.purpose).toBeUndefined();

    // Only what the client holds (and the standard set allows)
    const narrow = await call(h, "POST", "/api/peer-link/client-pairing", {
      token,
      body: pairingBody({ scopes: ["relay:configure", "orchestration:read", "terminal:operate"], clientLabel: "iPad" }),
    });
    expect(narrow.status).toBe(200);
    const narrowEntry = h.hub.getAuth().listPairingLinks().find((e) => e.label === "iPad · via MacBook Pro")!;
    expect(narrowEntry.scopes).toEqual(["orchestration:read", "terminal:operate"]);

    // Nothing to carry
    const empty = await call(h, "POST", "/api/peer-link/client-pairing", { token, body: pairingBody({ scopes: ["relay:configure"], clientLabel: "Watch" }) });
    expect(empty.status).toBe(403);
    expect(await empty.json()).toEqual({ _tag: "EnvironmentHttpForbiddenError", message: "The client holds no access a pairing could carry." });

    // A label is cut at 80 code points (never inside a surrogate pair)
    const longLabel = "📱".repeat(100);
    await call(h, "POST", "/api/peer-link/client-pairing", { token, body: pairingBody({ scopes: ["orchestration:read"], clientLabel: longLabel }) });
    const longEntry = h.hub.getAuth().listPairingLinks().find((e) => e.label?.startsWith("📱"))!;
    expect(longEntry.label).toBe(`${"📱".repeat(80)} · via MacBook Pro`);
  });

  test("rejects malformed and oversized bodies", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    const post = (body: BodyInit) => call(h, "POST", "/api/peer-link/client-pairing", { token, body });
    for (const body of [
      "not json",
      "[]",
      pairingBody({ clientLabel: "iPhone" }),
      pairingBody({ scopes: "orchestration:read", clientLabel: "iPhone" }),
      pairingBody({ scopes: [1], clientLabel: "iPhone" }),
      pairingBody({ scopes: ["orchestration:read"], clientLabel: "   " }),
      pairingBody({ scopes: ["orchestration:read"] }),
      pairingBody({ scopes: [], clientLabel: "Mac", link: { access: "root" } }),
      pairingBody({ scopes: [], clientLabel: "Mac", link: "full-access" }),
    ]) {
      const res = await post(body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
      expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
    }
    const huge = await post(pairingBody({ scopes: ["orchestration:read"], clientLabel: "x".repeat(70 * 1024) }));
    expect(huge.status).toBe(413);
    expect(h.hub.getAuth().listPairingLinks()).toHaveLength(0);
  });

  test("a client pairing is redeemed once on /oauth/token and its scopes hold on the token, the session and every permission check", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    const owner = addClient(h, "owner");
    const scopes = ["orchestration:read", "orchestration:operate", "terminal:read", "terminal:operate", "access:read"];
    const minted = (await (
      await call(h, "POST", "/api/peer-link/client-pairing", { token, body: pairingBody({ scopes, clientLabel: "iPhone" }) })
    ).json()) as { credential: string };

    const exchange = (code: string, extra: Record<string, string> = {}) =>
      call(h, "POST", "/oauth/token", {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token: code,
          subject_token_type: "urn:t3:params:oauth:token-type:pairing-code",
          ...extra,
        }).toString(),
      });
    const tokenRes = await exchange(minted.credential);
    expect(tokenRes.status).toBe(200);
    const tok = (await tokenRes.json()) as { access_token: string; scope: string };
    expect(tok.scope).toBe(scopes.join(" "));
    // One time only
    const reused = await exchange(minted.credential);
    expect(reused.status).toBe(400);
    expect(await reused.json()).toEqual({ error: "invalid_grant" });

    const client = h.state.getHub()!.clients.at(-1)!;
    expect(client.scopes).toEqual(scopes);
    expect(client.label).toBe("iPhone · via MacBook Pro");
    expect(h.internals.clientPermissions(client.id)).toEqual(scopes);
    expect(h.internals.clientPermissions("owner")).toContain("relay:configure");

    const session = await call(h, "GET", "/api/auth/session", { token: tok.access_token });
    expect(session.status).toBe(200);
    const sessionBody = (await session.json()) as { permissions: string[]; scopes: string[] };
    expect(sessionBody.permissions).toEqual(scopes);
    expect(sessionBody.scopes).toEqual(["orchestration:read", "orchestration:operate", "terminal:operate", "access:read"]);
    if (t3Contracts) expect(t3Contracts.decodeHttp("auth", "session", sessionBody)).toEqual({ ok: true });

    const snapshot = h.internals.buildAuthAccessSnapshot("owner");
    const row = snapshot.payload.clientSessions.find((s) => s.sessionId === client.id)!;
    expect(row.permissions).toEqual(scopes);
    expect(row.scopes).toEqual(["orchestration:read", "orchestration:operate", "terminal:operate", "access:read"]);
    // The owner's legacy session is unchanged
    const ownerSession = (await (await call(h, "GET", "/api/auth/session", { token: owner })).json()) as { permissions: string[] };
    expect(ownerSession.permissions).toContain("relay:configure");

    // `scope` narrows a scoped pairing further; one granting nothing is invalid_scope
    const narrowed = (await (
      await call(h, "POST", "/api/peer-link/client-pairing", { token, body: pairingBody({ scopes, clientLabel: "iPad" }) })
    ).json()) as { credential: string };
    const narrowRes = await exchange(narrowed.credential, { scope: "terminal:read  orchestration:read bogus", client_label: "My iPad" });
    expect(((await narrowRes.json()) as { scope: string }).scope).toBe("orchestration:read terminal:read");
    expect(h.state.getHub()!.clients.at(-1)!.label).toBe("My iPad");
    const nothing = (await (
      await call(h, "POST", "/api/peer-link/client-pairing", { token, body: pairingBody({ scopes, clientLabel: "Watch" }) })
    ).json()) as { credential: string };
    const invalidScope = await exchange(nothing.credential, { scope: "relay:configure" });
    expect(invalidScope.status).toBe(400);
    expect(await invalidScope.json()).toEqual({ error: "invalid_scope" });
  });

  test("a link pairing mints a peer-link code /oauth/token refuses and link approval accepts only up to its access", async () => {
    const h = makeHub();
    const token = addLink(h, "link-full", "full-access");
    const res = await call(h, "POST", "/api/peer-link/client-pairing", {
      token,
      body: pairingBody({ scopes: [], clientLabel: "Mac mini", link: { access: "auto" } }),
    });
    expect(res.status).toBe(200);
    const minted = (await res.json()) as { credential: string; expiresAt: string };
    if (t3Contracts) expect(t3Contracts.decodeHttp("peerLink", "clientPairing", minted)).toEqual({ ok: true });
    const [entry] = h.hub.getAuth().listPairingLinks();
    expect(entry).toMatchObject({ purpose: "peer-link", access: "auto", label: "Link · via MacBook Pro" });

    // Never an interactive session (and the code stays usable)
    const asClient = await call(h, "POST", "/oauth/token", {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ subject_token: minted.credential }).toString(),
    });
    expect(asClient.status).toBe(400);
    expect(h.hub.getAuth().listPairingLinks()).toHaveLength(1);

    // A link's OAuth approval: not beyond `auto`, then `auto` once
    const redirectUri = "http://127.0.0.1:41234/callback";
    const reg = await call(h, "POST", "/oauth/mcp/register", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Mac mini",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        software_id: MCP_PEER_LINK_SOFTWARE_ID,
      }),
    });
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };
    const decide = (access: AuthMcpClientAccess) =>
      call(h, "POST", "/oauth/mcp/decision", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: { _tag: "pairing-code", access, code: minted.credential },
          authorization: {
            response_type: "code",
            client_id,
            redirect_uri: redirectUri,
            code_challenge: createHash("sha256").update("v".repeat(64)).digest("base64url"),
            code_challenge_method: "S256",
            state: "s",
            resource: `https://${HUB_HOST}/mcp`,
          },
        }),
      });
    const tooBroad = await decide("full-access");
    expect(JSON.stringify(await tooBroad.json())).toContain("cannot grant this access");
    expect(h.hub.getAuth().listPairingLinks()).toHaveLength(1);
    const ok = await decide("auto");
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { redirectTo: string }).redirectTo).toContain("code=");
    expect(h.hub.getAuth().listPairingLinks()).toHaveLength(0);
  });

  test("scoped clients cannot escalate privileges via /api/auth/pairing-token or revoke endpoints", async () => {
    const h = makeHub();
    const linkToken = addLink(h, "link-full", "full-access");
    const pairAs = async (scopes: string[], label: string) => {
      const minted = (await (
        await call(h, "POST", "/api/peer-link/client-pairing", { token: linkToken, body: pairingBody({ scopes, clientLabel: label }) })
      ).json()) as { credential: string };
      const tok = (await (
        await call(h, "POST", "/oauth/token", {
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ subject_token: minted.credential }).toString(),
        })
      ).json()) as { access_token: string };
      return tok.access_token;
    };

    const readOnlyToken = await pairAs(["orchestration:read"], "Reader");
    for (const [path, body] of [
      ["/api/auth/pairing-token", {}],
      ["/api/auth/pairing-links/revoke", { id: "any" }],
      ["/api/auth/clients/revoke", { sessionId: "other" }],
      ["/api/auth/clients/revoke-others", {}],
    ] as const) {
      const res = await call(h, "POST", path, {
        token: readOnlyToken,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        _tag: "EnvironmentScopeRequiredError",
        code: "insufficient_scope",
        requiredPermission: "access:write",
      });
    }

    const accessWriterToken = await pairAs(["orchestration:read", "access:write"], "Delegator");
    // Cannot escalate by omitting scopes (defaults to all standard client scopes) or requesting unheld scopes
    for (const body of [
      {},
      { scopes: ["orchestration:read", "orchestration:operate"] },
      { purpose: "peer-link", access: "auto" },
    ]) {
      const res = await call(h, "POST", "/api/auth/pairing-token", {
        token: accessWriterToken,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ _tag: "EnvironmentScopeRequiredError", code: "insufficient_scope" });
    }
    // Can mint within the scopes it holds
    const okScoped = await call(h, "POST", "/api/auth/pairing-token", {
      token: accessWriterToken,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scopes: ["orchestration:read"] }),
    });
    expect(okScoped.status).toBe(200);
    const okLink = await call(h, "POST", "/api/auth/pairing-token", {
      token: accessWriterToken,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: "peer-link", access: "read-only" }),
    });
    expect(okLink.status).toBe(200);
  });

  test("whitespace-only thread/cursor/item params return 400 and local /item resolves streamed status items without waking", async () => {
    const h = makeHub();
    const token = addLink(h, "link-ro", "read-only");
    for (const path of [
      "/api/links/thread/stream?thread=%20%20",
      "/api/links/thread/history?thread=t1&cursor=%20",
      "/api/links/thread/item?thread=t1&item=%20",
    ]) {
      const res = await call(h, "GET", path, { token });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request" });
    }

    const sleeping = seedSandbox(h, "sb-sleep", { phase: "sleeping", sleepingSince: new Date().toISOString() });
    const streamRes = await call(h, "GET", streamPath(sleeping.threadId), { token });
    expect(streamRes.status).toBe(200);
    const reader = sse(streamRes);
    const { item } = await reader.next();
    await reader.cancel();
    const snapshot = item as {
      projection: { visibleTurnItems: Array<{ item?: { id?: string } }> };
    };
    const noticeId = snapshot.projection.visibleTurnItems.find((r) => r.item?.id)?.item?.id;
    expect(noticeId).toBeTruthy();
    if (!noticeId) throw new Error("expected status notice turn item in sleeping snapshot");

    const itemRes = await call(
      h,
      "GET",
      `/api/links/thread/item?thread=${encodeURIComponent(sleeping.threadId)}&item=${encodeURIComponent(noticeId)}`,
      { token },
    );
    expect(itemRes.status).toBe(200);
    const itemBody = (await itemRes.json()) as { item: { id: string } };
    expect(itemBody.item.id).toBe(noticeId);
    if (t3Contracts) expect(t3Contracts.decodeSuccess("peerLinks.threadItem", itemBody)).toEqual({ ok: true });
    expect(h.provider.resumed).toEqual([]);
    expect(h.state.getHubSandbox("sb-sleep")?.phase).toBe("sleeping");
  });
});

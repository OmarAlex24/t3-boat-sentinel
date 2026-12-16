import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SentinelConfig } from "./config.ts";
import { HubServer } from "./hub.ts";
import { qualifiedMcpServerAlias, type HubMcpGateway } from "./hub-mcp-gateway.ts";
import { LifecycleManager } from "./lifecycle.ts";
import type { ExecResult, ExposedEndpoint, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { StateStore, type HubSandboxRecord } from "./state.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-hub-mcp-gateway-"));
  tempDirs.push(dir);
  return dir;
}

async function flush(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) await Bun.sleep(0);
}

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

function makeConfig(stateDir: string): SentinelConfig {
  return {
    domain: "boat.example.com",
    controlHost: "sentinel.boat.example.com",
    controlSecret: "test-secret-0123456789abcdef",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir,
    hub: { host: "boat.boat.example.com", label: "Boat", maxSandboxes: 6 },
    boat: {
      baseSnapshot: "base-t3",
      defaultSize: "large",
      sleepAfterSecs: 1800,
      archiveGraceSecs: 60,
      deleteWhen: "archived-or-settled",
      archiveAction: "delete",
      settleAction: "park",
      reaperIntervalSecs: 600,
      maxSleepingHours: 0,
      sandboxPrefix: "t3-",
      hostVisibility: "public",
      injectFiles: [],
    },
    t3: { version: "0.1.17", channel: "stable", autoUpdateOnWake: false },
    projects: {
      "my-app": {
        repo: "https://github.com/example/my-app.git",
        snapshot: "env-my-app",
        workdir: "/home/user/my-app",
      },
    },
    wakePolicy: "manual",
    slots: [],
  };
}

class FakeProvider implements SandboxProvider {
  readonly name = "fake";
  readonly capabilities = new Set<"pause" | "snapshots">(["pause", "snapshots"]);
  readonly appliesSizeOnResume = true;
  readonly resumeCalls: string[] = [];
  async create(): Promise<string> { return "created"; }
  async info(id: string): Promise<SandboxInfo> { return { id, state: "running" }; }
  async list(): Promise<SandboxInfo[]> { return []; }
  async delete(): Promise<void> {}
  async exposePort(_id: string, port: number): Promise<ExposedEndpoint> { return { url: `http://127.0.0.1:${port}` }; }
  async exec(): Promise<ExecResult> { return { exitCode: 0, stdout: "", stderr: "" }; }
  async execOk(): Promise<string> { return ""; }
  async upload(): Promise<void> {}
  async pause(): Promise<void> {}
  async resume(id: string): Promise<"resumed"> {
    this.resumeCalls.push(id);
    return "resumed";
  }
  async saveSnapshot(): Promise<void> {}
  async listSnapshots(): Promise<string[]> { return []; }
}

function sandboxRecord(
  sandboxId: string,
  phase: HubSandboxRecord["phase"],
  hubProjectId = "hub-project-1",
  vmProjectId = `vm-${sandboxId}`,
  parked = false,
): HubSandboxRecord {
  const now = new Date().toISOString();
  return {
    sandboxId,
    project: "my-app",
    hubProjectId,
    vmProjectId,
    snapshot: "env-my-app",
    size: "large",
    upstreamUrl: "ws://127.0.0.1:1/ws",
    upstreamToken: "upstream-token",
    watchdogSecret: "watchdog-secret",
    llmToken: null,
    klavAgentName: null,
    threadIds: [],
    worktreePaths: [],
    phase,
    createdAt: now,
    lastActiveAt: now,
    lastHeartbeatAt: null,
    sleepingSince: phase === "sleeping" ? now : null,
    ...(parked ? { parkedAt: now } : {}),
  };
}

class FakeSocket {
  readonly data: {
    clientId: string;
    frameParts: boolean;
    localStreams: Map<string, unknown>;
    upstreamRequests: Map<string, { sandboxId: string; upReqId: string }>;
  };
  readonly frames: Array<Record<string, unknown>> = [];
  readonly rawSends: Array<{ data: string; compress?: boolean }> = [];
  private framePartBuffer = "";

  constructor(readonly clientId = "client-1") {
    this.data = { clientId, frameParts: false, localStreams: new Map(), upstreamRequests: new Map() };
  }

  sendText(data: string, compress?: boolean): void {
    this.rawSends.push({ data, compress });
    let encoded = data;
    if (this.data.frameParts) {
      if (data.startsWith("\u001e")) {
        this.framePartBuffer += data.slice(1);
        return;
      }
      encoded = this.framePartBuffer + data;
      this.framePartBuffer = "";
      if (encoded === "") return;
    }
    this.frames.push(JSON.parse(encoded) as Record<string, unknown>);
  }

  exits(requestId: string | number): Array<Record<string, unknown>> {
    return this.frames
      .filter((frame) => frame._tag === "Exit" && String(frame.requestId) === String(requestId))
      .map((frame) => frame.exit as Record<string, unknown>);
  }
}

type RpcExit = { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown };

class FakeBridge {
  open = true;
  readonly unaryCalls: Array<{ tag: string; payload: unknown }> = [];
  readonly unarySignals: Array<AbortSignal | undefined> = [];
  responder: ((tag: string, payload: unknown, signal?: AbortSignal) => RpcExit | Promise<RpcExit>) | null = null;

  constructor(readonly sandbox: HubSandboxRecord) {}

  isOpen(): boolean {
    return this.open;
  }

  async waitUntilOpen(): Promise<void> {
    if (!this.open) throw new Error("fake bridge closed");
  }

  async callUnary(tag: string, payload: unknown, _timeoutMs?: number, signal?: AbortSignal): Promise<RpcExit> {
    this.unaryCalls.push({ tag, payload });
    this.unarySignals.push(signal);
    const response = Promise.resolve(
      this.responder ? this.responder(tag, payload, signal) : ({ _tag: "Success", value: null } satisfies RpcExit),
    );
    if (!signal) return response;
    return new Promise((resolve) => {
      const interrupted: RpcExit = { _tag: "Failure", cause: [{ _tag: "Die", defect: `${tag} interrupted` }] };
      const finish = () => resolve(interrupted);
      if (signal.aborted) return finish();
      signal.addEventListener("abort", finish, { once: true });
      void response.then((exit) => {
        signal.removeEventListener("abort", finish);
        if (!signal.aborted) resolve(exit);
      });
    });
  }

  stop(): void {
    this.open = false;
  }
}

interface HubInternals {
  threadToSandbox: Map<string, string>;
  bridges: Map<string, FakeBridge>;
  inFlightWakes: Map<string, Promise<HubSandboxRecord>>;
  inFlightSleeps: Map<string, Promise<void>>;
  destroyingSandboxes: Set<string>;
  mcpGateway: HubMcpGateway;
}

function makeHubHarness() {
  const stateDir = tempDir();
  const config = makeConfig(stateDir);
  const state = new StateStore(stateDir, config);
  state.ensureHub("Boat", Object.keys(config.projects));
  state.updateHub((hub) => {
    hub.projectIds["my-app"] = "hub-project-1";
  });
  const provider = new FakeProvider();
  const lifecycle = new LifecycleManager(config, state, provider);
  const hub = new HubServer(config, state, provider, lifecycle);
  cleanups.push(() => hub.stop());
  const internals = hub as unknown as HubInternals;
  const wakeCalls: string[] = [];
  let wakeImplementation: ((sandboxId: string) => Promise<HubSandboxRecord>) | null = null;
  (hub as unknown as { wakeHubSandbox: (sandboxId: string) => Promise<HubSandboxRecord> }).wakeHubSandbox = async (sandboxId) => {
    wakeCalls.push(sandboxId);
    if (wakeImplementation) return wakeImplementation(sandboxId);
    state.updateHubSandbox(sandboxId, (sb) => {
      sb.phase = "running";
      sb.sleepingSince = null;
      sb.parkedAt = null;
    });
    const updated = state.getHubSandbox(sandboxId);
    if (!updated) throw new Error(`Sandbox ${sandboxId} is gone`);
    return updated;
  };

  const addSandbox = (
    sandboxId: string,
    phase: HubSandboxRecord["phase"] = "running",
    hubProjectId = "hub-project-1",
    vmProjectId = `vm-${sandboxId}`,
    parked = false,
  ) => {
    const record = sandboxRecord(sandboxId, phase, hubProjectId, vmProjectId, parked);
    state.setHubSandbox(record);
    return record;
  };

  const addBridge = (sandbox: HubSandboxRecord, responder?: FakeBridge["responder"]) => {
    const bridge = new FakeBridge(sandbox);
    if (responder) bridge.responder = responder;
    internals.bridges.set(sandbox.sandboxId, bridge);
    return bridge;
  };

  const assignThread = (threadId: string, sandbox: HubSandboxRecord) => {
    internals.threadToSandbox.set(threadId, sandbox.sandboxId);
    if (!sandbox.threadIds.includes(threadId)) sandbox.threadIds.push(threadId);
  };

  const expireThread = (threadId: string) => {
    state.updateHub((hubState) => {
      hubState.expiredThreads = {
        ...(hubState.expiredThreads ?? {}),
        [threadId]: {
          threadId,
          project: "my-app",
          hubProjectId: "hub-project-1",
          sandboxId: "gone-sandbox",
          parkedAt: "2024-01-01T00:00:00.000Z",
          expiredAt: "2024-01-02T00:00:00.000Z",
          reason: "parked-ttl",
        },
      };
    });
  };

  const seedSettings = (settings: Record<string, unknown> = {}) => {
    state.updateHub((hubState) => {
      hubState.serverConfig = {
        ...(hubState.serverConfig ?? {}),
        providers: [],
        settings: { providerInstances: {}, ...settings },
      };
    });
  };

  const socket = (clientId = "client-1") => {
    const ws = new FakeSocket(clientId);
    hub.onWsOpen(ws as never);
    return ws;
  };

  const request = (ws: FakeSocket, id: string, tag: string, payload: unknown) => {
    hub.onWsMessage(ws as never, JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  };

  const interrupt = (ws: FakeSocket, id: string) => {
    hub.onWsMessage(ws as never, JSON.stringify({ _tag: "Interrupt", requestId: id }));
  };

  return {
    stateDir,
    config,
    state,
    provider,
    lifecycle,
    hub,
    internals,
    wakeCalls,
    setWakeImplementation: (impl: ((sandboxId: string) => Promise<HubSandboxRecord>) | null) => {
      wakeImplementation = impl;
    },
    addSandbox,
    addBridge,
    assignThread,
    expireThread,
    seedSettings,
    socket,
    request,
    interrupt,
  };
}

function failError(exit: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const cause = exit?.cause;
  const first = Array.isArray(cause) ? cause[0] : undefined;
  return first && typeof first === "object" && (first as { _tag?: unknown })._tag === "Fail"
    ? ((first as { error?: Record<string, unknown> }).error as Record<string, unknown>)
    : undefined;
}

async function exitFor(ws: FakeSocket, requestId: string): Promise<Record<string, unknown>> {
  await until(() => ws.exits(requestId).length > 0);
  return ws.exits(requestId).at(-1)!;
}

function httpServer(url: string): Record<string, unknown> {
  return { enabled: true, transport: { type: "http", url, headers: [] } };
}

function seedDuplicateGatewayServers(h: ReturnType<typeof makeHubHarness>) {
  h.seedSettings({
    mcpGatewayEnabled: true,
    mcpServers: {
      github: httpServer("https://one.example/mcp"),
      local: { enabled: true, transport: { type: "stdio", command: "one-local", args: [], env: [] } },
    },
    projectSettingsOverrides: {
      "hub-project-1": {
        mcpServers: {
          "project-only": httpServer("https://project-only.example/mcp"),
        },
      },
    },
  });
}

interface GatewayTestInternals {
  rememberedQualifiedAliases: Map<string, { nativeName: string; sandboxId: string }>;
  bridgeCloseEpochs: Map<string, number>;
  pendingSignIns: Map<string, { expiresAt: number }>;
  serverConfigSnapshot(): {
    settings: Record<string, unknown>;
    overlayPatch: Record<string, unknown>;
    configs: Map<string, unknown>;
  };
  cacheGatewayServers(sandbox: HubSandboxRecord, value: unknown, context: unknown): void;
}

function gatewayInternals(h: ReturnType<typeof makeHubHarness>): GatewayTestInternals {
  return h.internals.mcpGateway as unknown as GatewayTestInternals;
}

function seedCachedGatewayServer(
  h: ReturnType<typeof makeHubHarness>,
  sandbox: HubSandboxRecord,
  name: string,
  summary: string,
  signIn = "signed-out",
  icon?: string,
): void {
  const gateway = gatewayInternals(h);
  gateway.cacheGatewayServers(
    sandbox,
    { enabled: true, servers: [{ name, summary, signIn, ...(icon ? { icon } : {}) }] },
    gateway.serverConfigSnapshot(),
  );
}

describe("qualified MCP server aliases", () => {
  test("stay within 48 characters and change deterministically for collisions", () => {
    const native = "a-very-long-mcp-server-name-that-overflows";
    const sandbox = "Boat-Sandbox-With-Uppercase-And-A-Long-Id";
    const alias = qualifiedMcpServerAlias(native, sandbox);
    expect(alias.length).toBeLessThanOrEqual(48);
    expect(alias).toBe(qualifiedMcpServerAlias(native, sandbox));
    expect(alias).not.toBe(qualifiedMcpServerAlias(native, sandbox, 1));
    expect(qualifiedMcpServerAlias(native, sandbox, 1).length).toBeLessThanOrEqual(48);
  });
});

describe("Hub MCP gateway mcpApps routing", () => {
  test("toolInfo/readResource/callTool never wake sleeping or parked VMs, missing threads are not apps, and expired threads are stopped", async () => {
    const h = makeHubHarness();
    const sleeping = h.addSandbox("sb-1", "sleeping");
    h.assignThread("thread-sleeping", sleeping);
    const parked = h.addSandbox("sb-2", "sleeping", "hub-project-1", "vm-sb-2", true);
    h.assignThread("thread-parked", parked);
    h.expireThread("thread-expired");
    const ws = h.socket();

    let seq = 0;
    for (const [threadId, reason] of [
      ["thread-sleeping", "session-stopped"],
      ["thread-parked", "session-stopped"],
      ["thread-missing", "not-an-app"],
      ["thread-expired", "session-stopped"],
    ] as const) {
      for (const tag of ["mcpApps.toolInfo", "mcpApps.readResource", "mcpApps.callTool"]) {
        const id = `app-${++seq}`;
        h.request(ws, id, tag, { threadId, server: "github" });
        const exit = await exitFor(ws, id);
        expect(failError(exit)).toEqual({ _tag: "McpAppRequestError", threadId, reason });
      }
    }
    expect(h.provider.resumeCalls).toEqual([]);
    expect(h.wakeCalls).toEqual([]);
  });

  test("running MCP apps forward, already-waking VMs are awaited, and interrupts cancel before forwarding", async () => {
    const h = makeHubHarness();
    const sb = h.addSandbox("sb-1", "running");
    h.assignThread("thread-app", sb);
    const bridge = h.addBridge(sb, (tag, payload) => ({ _tag: "Success", value: { ok: tag, payload } }));
    const ws = h.socket();

    h.request(ws, "tool-info", "mcpApps.toolInfo", { threadId: "thread-app", server: "github", tool: "search" });
    const runningExit = await exitFor(ws, "tool-info");
    expect(runningExit._tag).toBe("Success");
    expect((runningExit.value as { ok: string }).ok).toBe("mcpApps.toolInfo");
    expect(bridge.unaryCalls.at(-1)).toEqual({
      tag: "mcpApps.toolInfo",
      payload: { threadId: "thread-app", server: "github", tool: "search" },
    });

    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "sleeping";
      record.sleepingSince = new Date().toISOString();
    });
    let finishWake!: () => void;
    h.internals.inFlightWakes.set(
      "sb-1",
      new Promise<HubSandboxRecord>((resolve) => {
        finishWake = () => {
          h.state.updateHubSandbox("sb-1", (record) => {
            record.phase = "running";
            record.sleepingSince = null;
          });
          resolve(h.state.getHubSandbox("sb-1")!);
        };
      }),
    );
    h.request(ws, "read-resource", "mcpApps.readResource", { threadId: "thread-app", server: "github", uri: "mcp://one" });
    await Bun.sleep(30);
    expect(bridge.unaryCalls.filter((call) => call.tag === "mcpApps.readResource")).toHaveLength(0);
    finishWake();
    h.internals.inFlightWakes.delete("sb-1");
    const wakingExit = await exitFor(ws, "read-resource");
    expect(wakingExit._tag).toBe("Success");
    expect(bridge.unaryCalls.filter((call) => call.tag === "mcpApps.readResource")).toHaveLength(1);

    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "sleeping";
    });
    h.internals.inFlightWakes.set("sb-1", new Promise<HubSandboxRecord>(() => {}));
    h.request(ws, "cancelled-call", "mcpApps.callTool", { threadId: "thread-app", server: "github", tool: "write", arguments: {} });
    await Bun.sleep(20);
    h.interrupt(ws, "cancelled-call");
    const interrupted = await exitFor(ws, "cancelled-call");
    expect(interrupted).toEqual({ _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] });
    await flush();
    expect(bridge.unaryCalls.filter((call) => call.tag === "mcpApps.callTool")).toHaveLength(0);
  });

  test("updateModelContext wakes an idle-sleeping VM, never un-parks, and rejects cross-VM conversations", async () => {
    const h = makeHubHarness();
    const sb1 = h.addSandbox("sb-1", "sleeping");
    const sb2 = h.addSandbox("sb-2", "running");
    h.assignThread("thread-one", sb1);
    h.assignThread("thread-two", sb2);
    const bridge1 = h.addBridge(sb1, () => ({ _tag: "Success", value: null }));
    h.addBridge(sb2);
    const ws = h.socket();

    h.request(ws, "model-context", "mcpApps.updateModelContext", { threadId: "thread-one", server: "github", context: {} });
    const exit = await exitFor(ws, "model-context");
    expect(exit).toEqual({ _tag: "Success", value: null });
    expect(h.wakeCalls).toEqual(["sb-1"]);
    expect(bridge1.unaryCalls.map((call) => call.tag)).toEqual(["mcpApps.updateModelContext"]);

    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "sleeping";
      record.parkedAt = new Date().toISOString();
    });
    h.request(ws, "parked-context", "mcpApps.updateModelContext", { threadId: "thread-one", server: "github", context: {} });
    const parkedExit = await exitFor(ws, "parked-context");
    expect(failError(parkedExit)).toEqual({ _tag: "McpAppRequestError", threadId: "thread-one", reason: "session-stopped" });
    expect(h.wakeCalls).toEqual(["sb-1"]);

    h.request(ws, "cross-context", "mcpApps.updateModelContext", {
      threadId: "thread-two",
      server: "github",
      context: {},
      conversationThreadId: "thread-one",
    });
    const crossExit = await exitFor(ws, "cross-context");
    expect(failError(crossExit)).toEqual({ _tag: "McpAppRequestError", threadId: "thread-two", reason: "not-an-app" });
  });

  test("updateModelContext cancellation while its wake is still starting prevents forwarding", async () => {
    const h = makeHubHarness();
    const sb = h.addSandbox("sb-1", "sleeping");
    h.assignThread("thread-one", sb);
    const bridge = h.addBridge(sb);
    let finishWake!: (record: HubSandboxRecord) => void;
    h.setWakeImplementation(
      () =>
        new Promise<HubSandboxRecord>((resolve) => {
          finishWake = resolve;
        }),
    );
    const ws = h.socket();
    h.request(ws, "context-cancel", "mcpApps.updateModelContext", { threadId: "thread-one", server: "github", context: {} });
    await until(() => h.wakeCalls.length === 1);
    h.interrupt(ws, "context-cancel");
    const interrupted = await exitFor(ws, "context-cancel");
    expect(interrupted).toEqual({ _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] });
    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "running";
      record.sleepingSince = null;
    });
    finishWake(h.state.getHubSandbox("sb-1")!);
    await flush();
    expect(bridge.unaryCalls).toEqual([]);
  });
});

describe("Hub MCP gateway tools discovery", () => {
  test("tools.list routes to its thread or project owner without waking stopped VMs", async () => {
    const h = makeHubHarness();
    const sb1 = h.addSandbox("sb-1", "running", "hub-project-1", "vm-project-1");
    const sb2 = h.addSandbox("sb-2", "sleeping", "hub-project-2", "vm-project-2");
    h.assignThread("thread-live", sb1);
    h.assignThread("thread-sleeping", sb2);
    const bridge1 = h.addBridge(sb1, () => ({ _tag: "Success", value: { mcpServers: [], skills: [] } }));
    const bridge2 = h.addBridge(sb2);
    const ws = h.socket();

    h.request(ws, "tools-sleeping", "tools.list", { threadId: "thread-sleeping" });
    const sleepingExit = await exitFor(ws, "tools-sleeping");
    expect(failError(sleepingExit)?._tag).toBe("AgentToolsListError");
    expect(bridge2.unaryCalls).toEqual([]);
    expect(h.wakeCalls).toEqual([]);

    h.request(ws, "tools-thread", "tools.list", { threadId: "thread-live" });
    const threadExit = await exitFor(ws, "tools-thread");
    expect(threadExit._tag).toBe("Success");
    expect(bridge1.unaryCalls.at(-1)?.payload).toEqual({ threadId: "thread-live" });

    h.request(ws, "tools-project", "tools.list", { projectId: "hub-project-1" });
    const projectExit = await exitFor(ws, "tools-project");
    expect(projectExit._tag).toBe("Success");
    expect(bridge1.unaryCalls.at(-1)?.payload).toEqual({ projectId: "vm-project-1" });
  });

  test("tools.agentMcpServers disconnects abort every upstream discovery call", async () => {
    const h = makeHubHarness();
    const sb1 = h.addSandbox("sb-1", "running");
    const sb2 = h.addSandbox("sb-2", "running");
    const pending = () => new Promise<RpcExit>(() => {});
    const bridge1 = h.addBridge(sb1, pending);
    const bridge2 = h.addBridge(sb2, pending);
    const ws = h.socket();
    h.request(ws, "discover-close", "tools.agentMcpServers", {});
    await until(() => bridge1.unarySignals.length === 1 && bridge2.unarySignals.length === 1);
    h.hub.onWsClose(ws as never);
    await until(() => bridge1.unarySignals[0]?.aborted === true && bridge2.unarySignals[0]?.aborted === true);
    await flush();
    expect(ws.exits("discover-close")).toEqual([]);
  });

  test("tools.agentMcpServers merges live and cached discovery, prunes destroyed sandboxes, and interrupts upstream calls", async () => {
    const h = makeHubHarness();
    const sb1 = h.addSandbox("sb-1", "running");
    const sb2 = h.addSandbox("sb-2", "running");
    const shared = { name: "shared", transport: { type: "stdio", command: "shared", args: [], env: [] }, valuesToEnter: [], dropped: [], sources: [] };
    const one = { name: "one", transport: { type: "stdio", command: "one", args: [], env: [] }, valuesToEnter: [], dropped: [], sources: [] };
    const two = { name: "two", transport: { type: "http", url: "https://two.example", headers: [] }, valuesToEnter: [], dropped: [], sources: [] };
    const bridge1 = h.addBridge(sb1, () => ({ _tag: "Success", value: { servers: [shared, one] } }));
    const bridge2 = h.addBridge(sb2, () => ({ _tag: "Success", value: { servers: [shared, two] } }));
    const ws = h.socket();

    h.request(ws, "discover", "tools.agentMcpServers", {});
    const first = await exitFor(ws, "discover");
    expect(first._tag).toBe("Success");
    expect(((first.value as { servers: Array<{ name: string }> }).servers).map((server) => server.name)).toEqual(["one", "shared", "two"]);

    h.state.updateHubSandbox("sb-2", (record) => {
      record.phase = "sleeping";
    });
    bridge2.open = false;
    h.request(ws, "discover-cached", "tools.agentMcpServers", {});
    const cached = await exitFor(ws, "discover-cached");
    expect(((cached.value as { servers: Array<{ name: string }> }).servers).map((server) => server.name)).toEqual(["one", "shared", "two"]);
    expect(bridge2.unaryCalls.filter((call) => call.tag === "tools.agentMcpServers")).toHaveLength(1);

    h.internals.mcpGateway.onSandboxDestroyed("sb-2");
    h.state.removeHubSandbox("sb-2");
    h.request(ws, "discover-pruned", "tools.agentMcpServers", {});
    const pruned = await exitFor(ws, "discover-pruned");
    expect(((pruned.value as { servers: Array<{ name: string }> }).servers).map((server) => server.name)).toEqual(["one", "shared"]);

    let releaseOne!: () => void;
    bridge1.responder = () =>
      new Promise<RpcExit>((resolve) => {
        releaseOne = () => resolve({ _tag: "Success", value: { servers: [one] } });
      });
    h.request(ws, "discover-cancel", "tools.agentMcpServers", {});
    await until(() => bridge1.unaryCalls.filter((call) => call.tag === "tools.agentMcpServers").length >= 3);
    h.interrupt(ws, "discover-cancel");
    const interrupted = await exitFor(ws, "discover-cancel");
    expect(interrupted).toEqual({ _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] });
    expect(bridge1.unarySignals.at(-1)?.aborted).toBe(true);
    releaseOne();
    await flush();
    expect(ws.exits("discover-cancel")).toHaveLength(1);
  });
});

describe("Hub MCP gateway server merge", () => {
  test("servers and icons qualify duplicates, use cached sleeping state, and invalidate it when config changes", async () => {
    const h = makeHubHarness();
    seedDuplicateGatewayServers(h);
    const sb1 = h.addSandbox("sb-1", "running", "hub-project-1", "vm-project-1");
    const sb2 = h.addSandbox("sb-2", "running", "hub-project-2", "vm-project-2");
    const alias1 = qualifiedMcpServerAlias("github", "sb-1");
    const alias2 = qualifiedMcpServerAlias("github", "sb-2");
    const bridge1 = h.addBridge(sb1, (tag) => {
      if (tag === "mcpGateway.servers") {
        return {
          _tag: "Success",
          value: {
            enabled: true,
            servers: [{ name: "github", summary: "https://one.example/mcp", signIn: "signed-in", icon: "icon-one" }],
          },
        };
      }
      if (tag === "mcpGateway.serverIcons") return { _tag: "Success", value: { icons: { github: "icon-one" } } };
      return { _tag: "Success", value: null };
    });
    const bridge2 = h.addBridge(sb2, (tag) => {
      if (tag === "mcpGateway.servers") {
        return {
          _tag: "Success",
          value: { enabled: true, servers: [{ name: "github", summary: "https://two.example/mcp", signIn: "signed-out", icon: "icon-two" }] },
        };
      }
      if (tag === "mcpGateway.serverIcons") return { _tag: "Success", value: { icons: { github: "icon-two" } } };
      return { _tag: "Success", value: null };
    });
    const ws = h.socket();

    h.request(ws, "servers-live", "mcpGateway.servers", {});
    const live = await exitFor(ws, "servers-live");
    expect(live._tag).toBe("Success");
    const liveValue = live.value as { enabled: boolean; servers: Array<Record<string, unknown>> };
    expect(liveValue.enabled).toBe(true);
    expect(liveValue.servers.map((server) => server.name)).toEqual([alias1, alias2, "local"]);
    expect(liveValue.servers.find((server) => server.name === alias1)).toMatchObject({ signIn: "signed-in", icon: "icon-one" });
    expect(liveValue.servers.find((server) => server.name === alias2)).toMatchObject({ signIn: "signed-out", icon: "icon-two" });
    expect(liveValue.servers.find((server) => server.name === "local")).toMatchObject({ unavailable: "runs-locally", signIn: "no-sign-in" });
    expect(liveValue.servers.some((server) => server.name === "github")).toBe(false);
    for (const name of [alias1, alias2, "local"]) expect(String(name).length).toBeLessThanOrEqual(48);

    h.request(ws, "icons-live", "mcpGateway.serverIcons", {});
    const iconsLive = await exitFor(ws, "icons-live");
    expect((iconsLive.value as { icons: Record<string, string> }).icons).toEqual({ [alias1]: "icon-one", [alias2]: "icon-two" });

    for (const [sb, bridge] of [
      [sb1, bridge1],
      [sb2, bridge2],
    ] as const) {
      h.state.updateHubSandbox(sb.sandboxId, (record) => {
        record.phase = "sleeping";
      });
      bridge.open = false;
    }
    h.request(ws, "servers-cached", "mcpGateway.servers", {});
    const cached = await exitFor(ws, "servers-cached");
    const cachedServers = (cached.value as { servers: Array<Record<string, unknown>> }).servers;
    expect(cachedServers.find((server) => server.name === alias1)).toMatchObject({ signIn: "signed-in", icon: "icon-one" });
    expect(cachedServers.find((server) => server.name === alias2)).toMatchObject({ signIn: "signed-out", icon: "icon-two" });

    h.state.updateHub((hubState) => {
      hubState.settingsOverlay = {
        version: 1,
        modelOrders: {},
        providerInstances: {},
        updatedAt: new Date().toISOString(),
        patch: {
          mcpServers: {
            github: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://one.example/mcp",
                headers: [{ name: "Authorization", value: "first-secret", sensitive: true }],
              },
            },
          },
        },
      };
    });
    h.request(ws, "servers-secret-changed", "mcpGateway.servers", {});
    const secretChanged = await exitFor(ws, "servers-secret-changed");
    const secretChangedServers = (secretChanged.value as { servers: Array<Record<string, unknown>> }).servers;
    expect(secretChangedServers.map((server) => server.name)).toEqual(["github", "local"]);
    expect(secretChangedServers.find((server) => server.name === "github")).toMatchObject({ signIn: "unreachable" });
    expect(secretChangedServers.find((server) => server.name === "github")).not.toHaveProperty("icon");

    h.state.updateHub((hubState) => {
      hubState.settingsOverlay = null;
    });
    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: {
        github: httpServer("https://changed.example/mcp"),
        local: { enabled: true, transport: { type: "stdio", command: "one-local", args: [], env: [] } },
      },
      projectSettingsOverrides: {},
    });
    h.request(ws, "servers-changed", "mcpGateway.servers", {});
    const changed = await exitFor(ws, "servers-changed");
    const changedServers = (changed.value as { servers: Array<Record<string, unknown>> }).servers;
    expect(changedServers.find((server) => server.name === "github")).toMatchObject({
      summary: "https://changed.example/mcp",
      signIn: "unreachable",
    });
    expect(changedServers.find((server) => server.name === "github")).not.toHaveProperty("icon");
  });
  test("projectSettingsOverrides are never listed or used to disable environment-level gateway rows", async () => {
    const h = makeHubHarness();
    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: { github: httpServer("https://global.example/mcp") },
      projectSettingsOverrides: {
        "hub-project-1": {
          mcpServers: {
            github: { enabled: false },
            "project-only": httpServer("https://project-only.example/mcp"),
          },
        },
      },
    });
    const sb = h.addSandbox("sb-1", "sleeping", "hub-project-1", "vm-project-1");
    seedCachedGatewayServer(h, sb, "project-only", "https://project-only.example/mcp", "signed-in", "project-icon");
    const ws = h.socket();

    h.request(ws, "servers-project-overrides", "mcpGateway.servers", {});
    const exit = await exitFor(ws, "servers-project-overrides");
    const servers = (exit.value as { servers: Array<Record<string, unknown>> }).servers;
    expect(servers).toEqual([
      {
        name: "github",
        summary: "https://global.example/mcp",
        signIn: "unreachable",
      },
    ]);

    h.request(ws, "icons-project-overrides", "mcpGateway.serverIcons", {});
    const icons = await exitFor(ws, "icons-project-overrides");
    expect((icons.value as { icons: Record<string, string> }).icons).toEqual({});
  });
});

describe("Hub MCP gateway alias collisions", () => {
  test("a qualified alias never displaces a native server with the same visible name", () => {
    const h = makeHubHarness();
    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: {
        x: httpServer("https://base.example/mcp"),
        "x--sb-1": httpServer("https://native.example/mcp"),
      },
    });
    const sb1 = h.addSandbox("sb-1", "sleeping", "hub-project-1", "vm-project-1");
    const sb2 = h.addSandbox("sb-2", "sleeping", "hub-project-2", "vm-project-2");
    seedCachedGatewayServer(h, sb1, "x", "https://one.example/mcp");
    seedCachedGatewayServer(h, sb2, "x", "https://two.example/mcp");
    const snapshot = h.internals.mcpGateway.routeSnapshot();
    expect(snapshot.routes.get("x")).toBeNull();
    expect(snapshot.routes.get("x--sb-1")?.nativeName).toBe("x--sb-1");
    const qualified = snapshot.exposed.filter((route) => route.nativeName === "x").map((route) => route.exposedName);
    expect(qualified).toHaveLength(2);
    expect(qualified).not.toContain("x--sb-1");
    for (const alias of qualified) expect(alias.length).toBeLessThanOrEqual(48);
  });
});

describe("Hub MCP gateway OAuth binding", () => {
  function gatewaySignInHarness() {
    const h = makeHubHarness();
    seedDuplicateGatewayServers(h);
    const sb1 = h.addSandbox("sb-1", "sleeping", "hub-project-1", "vm-project-1");
    const sb2 = h.addSandbox("sb-2", "running", "hub-project-2", "vm-project-2");
    seedCachedGatewayServer(h, sb1, "github", "https://one.example/mcp", "signed-out", "icon-one");
    seedCachedGatewayServer(h, sb2, "github", "https://two.example/mcp", "signed-out", "icon-two");
    const starts: unknown[] = [];
    const completes: unknown[] = [];
    const bridge1 = h.addBridge(sb1, (tag, payload) => {
      if (tag === "mcpGateway.signIn.start") {
        starts.push(payload);
        return { _tag: "Success", value: { authorizationUrl: "https://auth.example/authorize?state=state-1" } };
      }
      if (tag === "mcpGateway.signIn.complete") {
        completes.push(payload);
        return { _tag: "Success", value: { signedInAt: "2025-01-01T00:00:00.000Z" } };
      }
      if (tag === "mcpGateway.signOut") return { _tag: "Success", value: null };
      return { _tag: "Success", value: null };
    });
    h.addBridge(sb2);
    return { h, sb1, sb2, bridge1, starts, completes };
  }

  test("rejects ambiguous unqualified names, wakes idle-sleeping owners, and binds complete to socket client bridge and state", async () => {
    const { h, sb1, bridge1, starts, completes } = gatewaySignInHarness();
    const ws = h.socket("client-a");
    const ws2 = h.socket("client-b");
    const alias1 = qualifiedMcpServerAlias("github", "sb-1");

    h.request(ws, "start-ambiguous", "mcpGateway.signIn.start", { server: "github" });
    const ambiguous = await exitFor(ws, "start-ambiguous");
    expect(failError(ambiguous)?._tag).toBe("ProviderMcpSignInError");
    expect(starts).toEqual([]);

    h.request(ws, "start-qualified", "mcpGateway.signIn.start", { server: alias1 });
    const started = await exitFor(ws, "start-qualified");
    expect(started._tag).toBe("Success");
    expect(h.wakeCalls).toEqual(["sb-1"]);
    expect(starts).toEqual([{ server: "github" }]);
    expect(h.state.getHubSandbox(sb1.sandboxId)?.phase).toBe("running");

    h.request(ws, "complete-qualified", "mcpGateway.signIn.complete", {
      server: alias1,
      callbackUrl: "https://callback.example/cb?state=state-1&code=secret",
    });
    const complete = await exitFor(ws, "complete-qualified");
    expect(complete._tag).toBe("Success");
    expect(completes).toEqual([{ server: "github", callbackUrl: "https://callback.example/cb?state=state-1&code=secret" }]);

    h.request(ws, "start-two", "mcpGateway.signIn.start", { server: alias1 });
    await exitFor(ws, "start-two");
    h.request(ws2, "complete-wrong-client", "mcpGateway.signIn.complete", {
      server: alias1,
      callbackUrl: "https://callback.example/cb?state=state-1&code=secret",
    });
    const wrongClient = await exitFor(ws2, "complete-wrong-client");
    expect(failError(wrongClient)).toMatchObject({ _tag: "ProviderMcpSignInError", server: alias1 });
    expect(completes).toHaveLength(1);

    const wsSameClient = h.socket("client-a");
    h.request(wsSameClient, "complete-wrong-socket", "mcpGateway.signIn.complete", {
      server: alias1,
      callbackUrl: "https://callback.example/cb?state=state-1&code=secret",
    });
    const wrongSocket = await exitFor(wsSameClient, "complete-wrong-socket");
    expect(failError(wrongSocket)).toMatchObject({ _tag: "ProviderMcpSignInError", server: alias1 });
    expect(completes).toHaveLength(1);

    h.request(ws2, "start-ws2", "mcpGateway.signIn.start", { server: alias1 });
    await exitFor(ws2, "start-ws2");
    h.request(ws2, "complete-wrong-state", "mcpGateway.signIn.complete", {
      server: alias1,
      callbackUrl: "https://callback.example/cb?state=other-state&code=secret",
    });
    const wrongState = await exitFor(ws2, "complete-wrong-state");
    expect(failError(wrongState)).toMatchObject({ _tag: "ProviderMcpSignInError", server: alias1 });
    expect(completes).toHaveLength(1);

    h.internals.mcpGateway.onBridgeClose("sb-1");
    h.request(ws2, "complete-after-close", "mcpGateway.signIn.complete", {
      server: alias1,
      callbackUrl: "https://callback.example/cb?state=state-1&code=secret",
    });
    const afterClose = await exitFor(ws2, "complete-after-close");
    expect(failError(afterClose)).toMatchObject({ _tag: "ProviderMcpSignInError", server: alias1 });
    expect(completes).toHaveLength(1);
    expect(bridge1.unaryCalls.filter((call) => call.tag === "mcpGateway.signIn.complete")).toHaveLength(1);
  });

  test("complete follows the recorded pending attempt even if the route disappears before callback", async () => {
    const { h, starts, completes } = gatewaySignInHarness();
    const ws = h.socket("client-a");
    const alias1 = qualifiedMcpServerAlias("github", "sb-1");
    h.request(ws, "start-disappearing-route", "mcpGateway.signIn.start", { server: alias1 });
    const started = await exitFor(ws, "start-disappearing-route");
    expect(started._tag).toBe("Success");
    expect(starts).toHaveLength(1);

    h.seedSettings({ mcpGatewayEnabled: true, mcpServers: {}, projectSettingsOverrides: {} });
    h.request(ws, "complete-disappearing-route", "mcpGateway.signIn.complete", {
      server: alias1,
      callbackUrl: "https://callback.example/cb?state=state-1&code=secret",
    });
    const complete = await exitFor(ws, "complete-disappearing-route");
    expect(complete._tag).toBe("Success");
    expect(completes).toEqual([{ server: "github", callbackUrl: "https://callback.example/cb?state=state-1&code=secret" }]);
  });

  test("provider sign-in routes only to the thread VM and rejects stopped or parked owners", async () => {
    const h = makeHubHarness();
    const sb = h.addSandbox("sb-1", "running");
    h.assignThread("thread-provider", sb);
    const starts: unknown[] = [];
    const completes: unknown[] = [];
    h.addBridge(sb, (tag, payload) => {
      if (tag === "provider.mcpSignIn.start") {
        starts.push(payload);
        return { _tag: "Success", value: { authorizationUrl: "https://auth.example/authorize?state=provider-state", signedInAt: null } };
      }
      if (tag === "provider.mcpSignIn.complete") {
        completes.push(payload);
        return { _tag: "Success", value: { signedInAt: "2025-01-01T00:00:00.000Z" } };
      }
      return { _tag: "Success", value: null };
    });
    const ws = h.socket();

    h.request(ws, "provider-start", "provider.mcpSignIn.start", {
      threadId: "thread-provider",
      providerThreadId: "provider-thread-1",
      server: "github",
    });
    const started = await exitFor(ws, "provider-start");
    expect(started._tag).toBe("Success");
    expect(starts).toEqual([{ threadId: "thread-provider", providerThreadId: "provider-thread-1", server: "github" }]);

    h.request(ws, "provider-complete", "provider.mcpSignIn.complete", {
      threadId: "thread-provider",
      providerThreadId: "provider-thread-1",
      server: "github",
      callbackUrl: "https://callback.example/cb?state=provider-state&code=secret",
    });
    const completed = await exitFor(ws, "provider-complete");
    expect(completed._tag).toBe("Success");
    expect(completes).toHaveLength(1);

    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "sleeping";
    });
    h.request(ws, "provider-sleeping", "provider.mcpSignIn.start", {
      threadId: "thread-provider",
      providerThreadId: "provider-thread-1",
      server: "github",
    });
    const sleeping = await exitFor(ws, "provider-sleeping");
    expect(failError(sleeping)).toEqual({
      _tag: "ProviderMcpSignInError",
      server: "github",
      detail: "This chat's VM is asleep, so it cannot answer this. Send a message to wake it.",
    });
    expect(h.wakeCalls).toEqual([]);
    expect(starts).toHaveLength(1);

    h.state.updateHubSandbox("sb-1", (record) => {
      record.parkedAt = new Date().toISOString();
    });
    h.request(ws, "provider-parked", "provider.mcpSignIn.start", {
      threadId: "thread-provider",
      providerThreadId: "provider-thread-1",
      server: "github",
    });
    const parked = await exitFor(ws, "provider-parked");
    expect(failError(parked)).toEqual({
      _tag: "ProviderMcpSignInError",
      server: "github",
      detail: "This chat is settled and its VM is parked, so it cannot answer this. Unsettle the chat or send a message to wake it.",
    });
    expect(starts).toHaveLength(1);

    h.expireThread("thread-expired-provider");
    h.request(ws, "provider-expired", "provider.mcpSignIn.start", {
      threadId: "thread-expired-provider",
      providerThreadId: "provider-thread-1",
      server: "github",
    });
    const expired = await exitFor(ws, "provider-expired");
    expect(failError(expired)).toEqual({
      _tag: "ProviderMcpSignInError",
      server: "github",
      detail: "This chat's VM expired after 2 days settled, so the chat is read only. Its history stays here; start a new chat to continue the work.",
    });
  });

  test("signOut with removingFrom routes to the project VM and rewrites the project id", async () => {
    const h = makeHubHarness();
    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: {},
      projectSettingsOverrides: {
        "hub-project-1": { mcpServers: { github: httpServer("https://one.example/mcp") } },
      },
    });
    const sb = h.addSandbox("sb-1", "running", "hub-project-1", "vm-project-1");
    const calls: unknown[] = [];
    h.addBridge(sb, (tag, payload) => {
      if (tag === "mcpGateway.signOut") calls.push(payload);
      return { _tag: "Success", value: null };
    });
    const ws = h.socket();
    h.request(ws, "sign-out", "mcpGateway.signOut", { server: "github", removingFrom: "hub-project-1" });
    const exit = await exitFor(ws, "sign-out");
    expect(exit).toEqual({ _tag: "Success", value: null });
    expect(h.wakeCalls).toEqual([]);
    expect(calls).toEqual([{ server: "github", removingFrom: "vm-project-1" }]);

    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "sleeping";
      record.parkedAt = new Date().toISOString();
    });
    h.request(ws, "sign-out-parked", "mcpGateway.signOut", { server: "github", removingFrom: "hub-project-1" });
    const parked = await exitFor(ws, "sign-out-parked");
    expect(parked).toEqual({ _tag: "Success", value: null });
    expect(h.wakeCalls).toEqual([]);
  });
});

describe("Hub MCP gateway qualified aliases in settings", () => {
  test("server.updateSettings translates qualified keys and drops cross-VM storedAs.server references", async () => {
    const h = makeHubHarness();
    seedDuplicateGatewayServers(h);
    const sb1 = h.addSandbox("sb-1", "running", "hub-project-1", "vm-project-1");
    const sb2 = h.addSandbox("sb-2", "running", "hub-project-2", "vm-project-2");
    seedCachedGatewayServer(h, sb1, "github", "https://one.example/mcp");
    seedCachedGatewayServer(h, sb2, "github", "https://two.example/mcp");
    const bridge1 = h.addBridge(sb1, () => ({ _tag: "Success", value: null }));
    const bridge2 = h.addBridge(sb2, () => ({ _tag: "Success", value: null }));
    const alias1 = qualifiedMcpServerAlias("github", "sb-1");
    const alias2 = qualifiedMcpServerAlias("github", "sb-2");
    const ws = h.socket();

    h.request(ws, "update-alias", "server.updateSettings", {
      patch: {
        projectSettingsOverrides: {
          "hub-project-1": {
            mcpServers: {
              [alias1]: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://one.example/mcp",
                  headers: [
                    {
                      name: "Authorization",
                      value: "",
                      sensitive: true,
                      valueRedacted: true,
                      storedAs: { server: alias2, variable: "Authorization" },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    });
    const exit = await exitFor(ws, "update-alias");
    expect(exit._tag).toBe("Success");
    const overlay = h.state.getHub()?.settingsOverlay?.patch.projectSettingsOverrides as Record<string, { mcpServers?: Record<string, unknown> }>;
    const stored = overlay["hub-project-1"]?.mcpServers ?? {};
    expect(Object.hasOwn(stored, "github")).toBe(true);
    expect(Object.hasOwn(stored, alias1)).toBe(false);

    const forwarded = bridge1.unaryCalls.find((call) => call.tag === "server.updateSettings")?.payload as {
      patch?: { projectSettingsOverrides?: Record<string, { mcpServers?: Record<string, { transport?: { headers?: Array<Record<string, unknown>> } }> }> };
    };
    const vmPatch = forwarded.patch?.projectSettingsOverrides?.["vm-project-1"]?.mcpServers ?? {};
    expect(Object.hasOwn(vmPatch, "github")).toBe(true);
    expect(Object.hasOwn(vmPatch, alias1)).toBe(false);
    const header = vmPatch.github?.transport?.headers?.[0];
    expect(header).not.toHaveProperty("storedAs");
    expect(bridge2.unaryCalls.some((call) => call.tag === "server.updateSettings")).toBe(true);

    h.request(ws, "remove-alias", "server.updateSettings", {
      patch: { projectSettingsOverrides: { "hub-project-1": { mcpServers: { [alias1]: null } } } },
    });
    const removeExit = await exitFor(ws, "remove-alias");
    expect(removeExit._tag).toBe("Success");
    const overlayAfterRemove = h.state.getHub()?.settingsOverlay?.patch.projectSettingsOverrides as Record<string, { mcpServers?: Record<string, unknown> }>;
    const storedAfterRemove = overlayAfterRemove["hub-project-1"]?.mcpServers ?? {};
    expect(Object.hasOwn(storedAfterRemove, "github")).toBe(true);
    expect(storedAfterRemove.github).toBeNull();
    expect(Object.hasOwn(storedAfterRemove, alias1)).toBe(false);
    const removeForward = bridge1.unaryCalls.filter((call) => call.tag === "server.updateSettings").at(-1)?.payload as {
      patch?: { projectSettingsOverrides?: Record<string, { mcpServers?: Record<string, unknown> }> };
    };
    const vmRemovePatch = removeForward.patch?.projectSettingsOverrides?.["vm-project-1"]?.mcpServers ?? {};
    expect(vmRemovePatch.github).toBeNull();
    expect(Object.hasOwn(vmRemovePatch, alias1)).toBe(false);
  });

  test("a remembered qualified alias still translates after the duplicate route disappears", () => {
    const h = makeHubHarness();
    seedDuplicateGatewayServers(h);
    const sb1 = h.addSandbox("sb-1", "sleeping", "hub-project-1", "vm-project-1");
    const sb2 = h.addSandbox("sb-2", "sleeping", "hub-project-2", "vm-project-2");
    seedCachedGatewayServer(h, sb1, "github", "https://one.example/mcp");
    seedCachedGatewayServer(h, sb2, "github", "https://two.example/mcp");
    const alias1 = qualifiedMcpServerAlias("github", "sb-1");
    expect(h.internals.mcpGateway.routeSnapshot().routes.get(alias1)?.nativeName).toBe("github");

    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: {},
      projectSettingsOverrides: {
        "hub-project-1": { mcpServers: { github: httpServer("https://one.example/mcp") } },
      },
    });
    const translated = h.internals.mcpGateway.translateSettingsUpdateAliases({
      patch: { projectSettingsOverrides: { "hub-project-1": { mcpServers: { [alias1]: null } } } },
    });
    const servers = (translated.patch.projectSettingsOverrides as Record<string, { mcpServers: Record<string, unknown> }>)["hub-project-1"].mcpServers;
    expect(servers.github).toBeNull();
    expect(Object.hasOwn(servers, alias1)).toBe(false);
  });
});

describe("Hub MCP gateway adversarial review regressions", () => {
  test("the same environment-level config is one native row and icon, with signed-in live status winning", async () => {
    const h = makeHubHarness();
    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: { linear: httpServer("https://linear.example/mcp") },
    });
    const signedIn = h.addSandbox("sb-in", "running", "hub-project-1", "vm-in");
    const signedOut = h.addSandbox("sb-out", "running", "hub-project-1", "vm-out");
    h.addSandbox("sb-asleep", "sleeping", "hub-project-1", "vm-asleep");
    h.addBridge(signedIn, (tag) => {
      if (tag === "mcpGateway.servers") {
        return {
          _tag: "Success",
          value: { enabled: true, servers: [{ name: "linear", summary: "https://linear.example/mcp", signIn: "signed-in", icon: "icon-in" }] },
        };
      }
      if (tag === "mcpGateway.serverIcons") return { _tag: "Success", value: { icons: { linear: "icon-in" } } };
      return { _tag: "Success", value: null };
    });
    h.addBridge(signedOut, (tag) => {
      if (tag === "mcpGateway.servers") {
        return {
          _tag: "Success",
          value: { enabled: true, servers: [{ name: "linear", summary: "https://linear.example/mcp", signIn: "signed-out", icon: "icon-out" }] },
        };
      }
      if (tag === "mcpGateway.serverIcons") return { _tag: "Success", value: { icons: { linear: "icon-out" } } };
      return { _tag: "Success", value: null };
    });
    const ws = h.socket();

    h.request(ws, "unified-servers", "mcpGateway.servers", {});
    const serversExit = await exitFor(ws, "unified-servers");
    const servers = (serversExit.value as { servers: Array<Record<string, unknown>> }).servers;
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: "linear", signIn: "signed-in", icon: "icon-in" });
    expect(servers[0]?.name).not.toContain("--");

    h.request(ws, "unified-icons", "mcpGateway.serverIcons", {});
    const iconsExit = await exitFor(ws, "unified-icons");
    expect((iconsExit.value as { icons: Record<string, string> }).icons).toEqual({ linear: "icon-in" });
  });

  test("offline insecure-address rows report no-sign-in even with zero VMs", async () => {
    const h = makeHubHarness();
    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: { insecure: httpServer("http://insecure.example/mcp") },
    });
    const ws = h.socket();
    h.request(ws, "insecure-servers", "mcpGateway.servers", {});
    const exit = await exitFor(ws, "insecure-servers");
    expect((exit.value as { servers: Array<Record<string, unknown>> }).servers).toEqual([
      {
        name: "insecure",
        summary: "http://insecure.example/mcp",
        unavailable: "insecure-address",
        signIn: "no-sign-in",
      },
    ]);
  });

  test("signOut succeeds with zero VMs, fans out to every running project VM, and never wakes parked-only owners", async () => {
    const h = makeHubHarness();
    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: { linear: httpServer("https://linear.example/mcp") },
    });
    const ws = h.socket();

    h.request(ws, "signout-zero-vms", "mcpGateway.signOut", { server: "linear", removingFrom: null });
    expect(await exitFor(ws, "signout-zero-vms")).toEqual({ _tag: "Success", value: null });

    const calls: Array<{ sandboxId: string; payload: unknown }> = [];
    const sb1 = h.addSandbox("sb-project-1", "running", "hub-project-1", "vm-project-a");
    const sb2 = h.addSandbox("sb-project-2", "running", "hub-project-1", "vm-project-b");
    for (const sb of [sb1, sb2]) {
      h.addBridge(sb, (tag, payload) => {
        if (tag === "mcpGateway.signOut") calls.push({ sandboxId: sb.sandboxId, payload });
        return { _tag: "Success", value: null };
      });
    }
    h.request(ws, "signout-project", "mcpGateway.signOut", { server: "linear", removingFrom: "hub-project-1" });
    expect(await exitFor(ws, "signout-project")).toEqual({ _tag: "Success", value: null });
    expect(calls).toEqual([
      { sandboxId: "sb-project-1", payload: { server: "linear", removingFrom: "vm-project-a" } },
      { sandboxId: "sb-project-2", payload: { server: "linear", removingFrom: "vm-project-b" } },
    ]);
    expect(h.wakeCalls).toEqual([]);

    for (const sb of [sb1, sb2]) {
      h.state.updateHubSandbox(sb.sandboxId, (record) => {
        record.phase = "sleeping";
        record.parkedAt = new Date().toISOString();
      });
      h.internals.bridges.get(sb.sandboxId)!.open = false;
    }
    h.request(ws, "signout-parked", "mcpGateway.signOut", { server: "linear", removingFrom: null });
    expect(await exitFor(ws, "signout-parked")).toEqual({ _tag: "Success", value: null });
    expect(calls).toHaveLength(2);
    expect(h.wakeCalls).toEqual([]);
  });

  test("large MCP app responses use the Hub frameParts sender with compression", async () => {
    const h = makeHubHarness();
    const sb = h.addSandbox("sb-large", "running");
    h.assignThread("thread-large", sb);
    const large = "x".repeat(300 * 1024);
    h.addBridge(sb, () => ({ _tag: "Success", value: { contents: [{ text: large }] } }));
    const ws = h.socket();
    ws.data.frameParts = true;

    h.request(ws, "large-resource", "mcpApps.readResource", { threadId: "thread-large", server: "linear", uri: "mcp://large" });
    const exit = await exitFor(ws, "large-resource");
    expect(exit._tag).toBe("Success");
    expect((exit.value as { contents: Array<{ text: string }> }).contents[0]?.text).toBe(large);
    expect(ws.rawSends.length).toBeGreaterThan(1);
    expect(ws.rawSends.some((send) => send.compress === true)).toBe(true);
  });

  test("provider.mcpSignIn.complete rejects a mismatched providerThreadId without consuming the attempt", async () => {
    const h = makeHubHarness();
    const sb = h.addSandbox("sb-provider-binding", "running");
    h.assignThread("thread-provider-binding", sb);
    const completes: unknown[] = [];
    h.addBridge(sb, (tag, payload) => {
      if (tag === "provider.mcpSignIn.start") {
        return { _tag: "Success", value: { authorizationUrl: "https://auth.example/authorize?state=provider-state" } };
      }
      if (tag === "provider.mcpSignIn.complete") {
        completes.push(payload);
        return { _tag: "Success", value: { signedInAt: "2025-01-01T00:00:00.000Z" } };
      }
      return { _tag: "Success", value: null };
    });
    const ws = h.socket();

    h.request(ws, "provider-binding-start", "provider.mcpSignIn.start", {
      threadId: "thread-provider-binding",
      providerThreadId: "provider-thread-right",
      server: "linear",
    });
    expect((await exitFor(ws, "provider-binding-start"))._tag).toBe("Success");

    h.request(ws, "provider-binding-wrong", "provider.mcpSignIn.complete", {
      threadId: "thread-provider-binding",
      providerThreadId: "provider-thread-wrong",
      server: "linear",
      callbackUrl: "https://callback.example/cb?state=provider-state&code=secret",
    });
    const wrong = await exitFor(ws, "provider-binding-wrong");
    expect(failError(wrong)).toMatchObject({ _tag: "ProviderMcpSignInError", server: "linear" });
    expect(completes).toEqual([]);

    h.request(ws, "provider-binding-right", "provider.mcpSignIn.complete", {
      threadId: "thread-provider-binding",
      providerThreadId: "provider-thread-right",
      server: "linear",
      callbackUrl: "https://callback.example/cb?state=provider-state&code=secret",
    });
    expect((await exitFor(ws, "provider-binding-right"))._tag).toBe("Success");
    expect(completes).toHaveLength(1);
  });

  test("tools.list falls back to projectId for a draft thread and agentMcpServers preserves source project paths", async () => {
    const h = makeHubHarness();
    const sourceProject = "/home/user/my-app";
    const sb = h.addSandbox("sb-tools", "running", "hub-project-1", sourceProject);
    const bridge = h.addBridge(sb, (tag) => {
      if (tag === "tools.list") return { _tag: "Success", value: { mcpServers: [], skills: [] } };
      if (tag === "tools.agentMcpServers") {
        return {
          _tag: "Success",
          value: {
            servers: [
              {
                name: "linear",
                transport: { type: "http", url: "https://linear.example/mcp", headers: [] },
                valuesToEnter: [],
                dropped: [],
                sources: [{ project: sourceProject }],
              },
            ],
          },
        };
      }
      return { _tag: "Success", value: null };
    });
    const ws = h.socket();

    h.request(ws, "tools-draft-project", "tools.list", { threadId: "draft-no-vm", projectId: "hub-project-1" });
    const toolsExit = await exitFor(ws, "tools-draft-project");
    expect(toolsExit._tag).toBe("Success");
    expect(bridge.unaryCalls.find((call) => call.tag === "tools.list")?.payload).toEqual({
      threadId: "draft-no-vm",
      projectId: sourceProject,
    });

    h.request(ws, "agent-server-sources", "tools.agentMcpServers", {});
    const agentExit = await exitFor(ws, "agent-server-sources");
    const servers = (agentExit.value as { servers: Array<{ sources?: Array<{ project?: string }> }> }).servers;
    expect(servers[0]?.sources?.[0]?.project).toBe(sourceProject);
  });

  test("settings alias handling keeps new -- names, never drops collisions, translates native storedAs refs, and prunes destroyed owners", () => {
    const h = makeHubHarness();
    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: { native: httpServer("https://native.example/mcp") },
    });
    const sb = h.addSandbox("sb-alias", "running", "hub-project-1", "vm-alias");
    const alias = qualifiedMcpServerAlias("native", sb.sandboxId);
    const brandNew = `brand--${sb.sandboxId}`;

    const untouched = h.internals.mcpGateway.translateSettingsUpdateAliases({
      patch: { mcpServers: { [brandNew]: null } },
    });
    expect(Object.keys(untouched.patch.mcpServers as Record<string, unknown>)).toEqual([brandNew]);

    gatewayInternals(h).rememberedQualifiedAliases.set(alias, { nativeName: "native", sandboxId: sb.sandboxId });
    const colliding = h.internals.mcpGateway.translateSettingsUpdateAliases({
      patch: { mcpServers: { native: null, [alias]: null } },
    });
    expect(Object.hasOwn(colliding.patch.mcpServers as Record<string, unknown>, "native")).toBe(true);
    expect(Object.hasOwn(colliding.patch.mcpServers as Record<string, unknown>, alias)).toBe(true);

    const withStoredAs = h.internals.mcpGateway.translateSettingsUpdateAliases({
      patch: {
        mcpServers: {
          native: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://native.example/mcp",
              headers: [{ name: "Authorization", value: "", sensitive: true, storedAs: { server: alias, variable: "Authorization" } }],
            },
          },
        },
      },
    });
    const nativeServer = (withStoredAs.patch.mcpServers as Record<string, { transport?: { headers?: Array<Record<string, unknown>> } }>).native;
    expect(nativeServer.transport?.headers?.[0]?.storedAs).toMatchObject({ server: "native" });

    const goneAlias = qualifiedMcpServerAlias("native", "sb-gone");
    gatewayInternals(h).rememberedQualifiedAliases.set(goneAlias, { nativeName: "native", sandboxId: "sb-gone" });
    h.internals.mcpGateway.onSandboxDestroyed("sb-gone");
    const staleRemoval = h.internals.mcpGateway.translateSettingsUpdateAliases({
      patch: { mcpServers: { [goneAlias]: null, native: httpServer("https://native.example/mcp") } },
    });
    expect(Object.hasOwn(staleRemoval.patch.mcpServers as Record<string, unknown>, goneAlias)).toBe(true);
    expect((staleRemoval.patch.mcpServers as Record<string, unknown>).native).not.toBeNull();
  });

  test("sandbox destruction clears bridge epochs and remembered aliases, and starts sweep expired sign-ins", async () => {
    const h = makeHubHarness();
    h.seedSettings({
      mcpGatewayEnabled: true,
      mcpServers: { x: httpServer("https://x.example/mcp") },
    });
    const sandboxIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const sandboxId = `sb-leak-${i}`;
      sandboxIds.push(sandboxId);
      const sb = h.addSandbox(sandboxId, "sleeping", "hub-project-1", `vm-${i}`);
      seedCachedGatewayServer(h, sb, "x", `https://${i}.example/mcp`);
      h.internals.mcpGateway.onBridgeClose(sandboxId);
    }
    h.internals.mcpGateway.routeSnapshot();
    const gateway = gatewayInternals(h);
    expect(gateway.rememberedQualifiedAliases.size).toBe(50);
    expect(gateway.bridgeCloseEpochs.size).toBe(50);
    for (const sandboxId of sandboxIds) h.internals.mcpGateway.onSandboxDestroyed(sandboxId);
    expect(gateway.rememberedQualifiedAliases.size).toBe(0);
    expect(gateway.bridgeCloseEpochs.size).toBe(0);

    const sb = h.addSandbox("sb-sweep", "running", "hub-project-1", "vm-sweep");
    h.addBridge(sb, (tag) =>
      tag === "mcpGateway.signIn.start"
        ? { _tag: "Success", value: { authorizationUrl: "https://auth.example/authorize?state=sweep" } }
        : { _tag: "Success", value: null },
    );
    gateway.pendingSignIns.set("expired-test-attempt", { expiresAt: Date.now() - 1 });
    const ws = h.socket();
    h.request(ws, "sweep-start", "mcpGateway.signIn.start", { server: "x" });
    expect((await exitFor(ws, "sweep-start"))._tag).toBe("Success");
    expect(gateway.pendingSignIns.has("expired-test-attempt")).toBe(false);
  });
});

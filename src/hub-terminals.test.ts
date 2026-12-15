import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SentinelConfig } from "./config.ts";
import { HubServer } from "./hub.ts";
import { HubTerminalManager, type TerminalBridge, type TerminalClientSocket, type TerminalRpcExit } from "./hub-terminals.ts";
import { LifecycleManager } from "./lifecycle.ts";
import type { SandboxProvider, ExecResult, ExposedEndpoint, SandboxInfo } from "./providers/types.ts";
import { StateStore, type HubSandboxRecord } from "./state.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeConfig(stateDir: string): SentinelConfig {
  return {
    domain: "boat.example.com",
    controlHost: "sentinel.boat.example.com",
    controlSecret: "test-secret-0123456789abcdef",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir,
    hub: { host: "boat.boat.example.com", label: "Boat", maxSandboxes: 4 },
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
    t3: { version: "0.1.14", channel: "stable", autoUpdateOnWake: false },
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

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-hub-terminals-"));
  tempDirs.push(dir);
  return dir;
}

function sandboxRecord(sandboxId: string, phase: HubSandboxRecord["phase"]): HubSandboxRecord {
  const now = new Date().toISOString();
  return {
    sandboxId,
    project: "my-app",
    hubProjectId: "hub-project-1",
    vmProjectId: "vm-project-1",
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
  };
}

class FakeSocket {
  readonly data: { clientId: string; frameParts: false; upstreamRequests: Map<string, unknown> };
  readonly frames: Array<Record<string, unknown>> = [];

  constructor(readonly clientId = "client-1") {
    this.data = { clientId, frameParts: false, upstreamRequests: new Map() };
  }

  sendText(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }

  values(requestId: string): unknown[] {
    return this.frames
      .filter((frame) => frame._tag === "Chunk" && String(frame.requestId) === requestId)
      .flatMap((frame) => (Array.isArray(frame.values) ? frame.values : []));
  }

  exits(requestId: string): Array<Record<string, unknown>> {
    return this.frames
      .filter((frame) => frame._tag === "Exit" && String(frame.requestId) === requestId)
      .map((frame) => frame.exit as Record<string, unknown>);
  }
}

interface FakeUpstreamStream {
  id: string;
  tag: string;
  payload: unknown;
  ended: boolean;
  onValues: (values: unknown[]) => void;
  onEnd: (exit?: TerminalRpcExit, transportFailure?: boolean) => void;
}

class FakeBridge {
  open = true;
  readonly streams: FakeUpstreamStream[] = [];
  readonly unaryCalls: Array<{ tag: string; payload: unknown }> = [];
  readonly forwarded: Array<{ tag: string; payload: unknown; requestId: string | number }> = [];
  readonly interrupts: string[] = [];
  private sequence = 0;

  constructor(readonly sandbox: HubSandboxRecord) {}

  isOpen(): boolean {
    return this.open;
  }

  openStream(
    tag: string,
    payload: unknown,
    onValues: (values: unknown[]) => void,
    onEnd: (exit?: TerminalRpcExit, transportFailure?: boolean) => void,
  ): string {
    const stream: FakeUpstreamStream = { id: `up-${++this.sequence}`, tag, payload, ended: false, onValues, onEnd };
    this.streams.push(stream);
    return stream.id;
  }

  callUnary(tag: string, payload: unknown): Promise<TerminalRpcExit> {
    this.unaryCalls.push({ tag, payload });
    return Promise.resolve({ _tag: "Success", value: null });
  }

  forwardToClient(
    ws: TerminalClientSocket,
    requestId: string | number,
    tag: string,
    payload: unknown,
    _headers?: unknown,
    onExit?: (exit: TerminalRpcExit) => void,
  ): string {
    this.forwarded.push({ tag, payload, requestId });
    const exit: TerminalRpcExit = {
      _tag: "Success",
      value: tag === "terminal.open" ? { terminalId: (payload as { terminalId?: unknown }).terminalId, status: "running" } : null,
    };
    onExit?.(exit);
    ws.sendText(JSON.stringify({ _tag: "Exit", requestId, exit }));
    return `fwd-${this.sequence++}`;
  }

  sendInterrupt(id: string): void {
    this.interrupts.push(id);
    const stream = this.streams.find((candidate) => candidate.id === id);
    if (stream) stream.ended = true;
  }

  emit(stream: FakeUpstreamStream, values: unknown[]): void {
    if (stream.ended) throw new Error(`stream ${stream.id} is ended`);
    stream.onValues(values);
  }

  emitTag(tag: string, values: unknown[]): void {
    const stream = this.activeStreams(tag).at(-1);
    if (!stream) throw new Error(`no active ${tag} stream`);
    this.emit(stream, values);
  }

  endTag(tag: string, exit?: TerminalRpcExit, transportFailure = false): void {
    const stream = this.activeStreams(tag).at(-1);
    if (!stream) throw new Error(`no active ${tag} stream`);
    stream.ended = true;
    stream.onEnd(exit, transportFailure);
  }

  activeStreams(tag: string): FakeUpstreamStream[] {
    return this.streams.filter((stream) => stream.tag === tag && !stream.ended);
  }

  allStreams(tag: string): FakeUpstreamStream[] {
    return this.streams.filter((stream) => stream.tag === tag);
  }

  drop(): void {
    this.open = false;
    for (const stream of this.streams) {
      if (stream.ended) continue;
      stream.ended = true;
      stream.onEnd({ _tag: "Failure", cause: [{ _tag: "Die", defect: "Upstream VM disconnected" }] }, true);
    }
  }

  stop(): void {
    this.drop();
  }
}

function exitSuccess(exit: Record<string, unknown> | undefined): boolean {
  return exit?._tag === "Success";
}

async function flush(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Bun.sleep(0);
}

function makeHarness(existingStateDir?: string) {
  const stateDir = existingStateDir ?? tempDir();
  const config = makeConfig(stateDir);
  const state = new StateStore(stateDir, config);
  state.ensureHub("Boat", Object.keys(config.projects));
  const threadMap = new Map<string, string>();
  const bridges = new Map<string, FakeBridge>();
  const inFlightSleeps = new Set<string>();
  const wakeCalls: string[] = [];
  const resolveCalls: string[] = [];

  const wakeSandbox = async (sandboxId: string) => {
    wakeCalls.push(sandboxId);
    inFlightSleeps.delete(sandboxId);
    state.updateHubSandbox(sandboxId, (sb) => {
      sb.phase = "running";
      sb.sleepingSince = null;
    });
    const bridge = bridges.get(sandboxId);
    if (bridge) bridge.open = true;
    const updated = state.getHubSandbox(sandboxId);
    if (!updated) throw new Error(`Sandbox "${sandboxId}" no longer exists`);
    return updated;
  };

  const manager = new HubTerminalManager({
    state,
    getSandbox: (sandboxId) => state.getHubSandbox(sandboxId),
    threadToSandbox: (threadId) => threadMap.get(threadId),
    expiredThread: (threadId) => !!state.getHub()?.expiredThreads?.[threadId],
    resolveSandboxForThread: async (threadId) => {
      resolveCalls.push(threadId);
      const sandboxId = threadMap.get(threadId);
      if (!sandboxId) throw new Error(`No Boat sandbox found for thread "${threadId}"`);
      const sb = state.getHubSandbox(sandboxId);
      if (!sb) throw new Error(`Sandbox "${sandboxId}" no longer exists`);
      if (sb.phase === "sleeping" || inFlightSleeps.has(sandboxId)) return wakeSandbox(sandboxId);
      if (sb.phase !== "running") throw new Error(`Sandbox "${sandboxId}" is ${sb.phase}`);
      return sb;
    },
    wakeSandbox,
    selectDraftSandbox: () => state.listHubSandboxes().find((sb) => sb.phase === "running"),
    ensureBridgeOpen: async (sandbox) => {
      let bridge = bridges.get(sandbox.sandboxId);
      if (!bridge) {
        bridge = new FakeBridge(sandbox);
        bridges.set(sandbox.sandboxId, bridge);
      }
      return bridge as TerminalBridge;
    },
    bridgeForSandbox: (sandboxId) => bridges.get(sandboxId) as TerminalBridge | undefined,
    isSandboxSleeping: (sandboxId) => inFlightSleeps.has(sandboxId),
    sendChunk: (ws, requestId, values) => ws.sendText(JSON.stringify({ _tag: "Chunk", requestId, values })),
    sendExit: (ws, requestId, exit) => ws.sendText(JSON.stringify({ _tag: "Exit", requestId, exit })),
    sendExitSuccess: (ws, requestId, value) =>
      ws.sendText(JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value: value === undefined ? null : value } })),
    sendExitFailure: (ws, requestId, message) =>
      ws.sendText(
        JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: message }] } }),
      ),
  });

  const addSandbox = (sandboxId: string, phase: HubSandboxRecord["phase"] = "running") => {
    const record = sandboxRecord(sandboxId, phase);
    state.setHubSandbox(record);
    return record;
  };

  const expireThread = (threadId: string) => {
    state.updateHub((hub) => {
      hub.expiredThreads = {
        ...(hub.expiredThreads ?? {}),
        [threadId]: {
          threadId,
          project: "my-app",
          hubProjectId: "hub-project-1",
          sandboxId: "gone",
          parkedAt: null,
          expiredAt: new Date().toISOString(),
          reason: "parked-ttl",
        },
      };
    });
  };

  return { stateDir, config, state, manager, threadMap, bridges, inFlightSleeps, wakeCalls, resolveCalls, addSandbox, expireThread };
}

class FakeProvider implements SandboxProvider {
  readonly name = "fake";
  readonly capabilities = new Set<"pause" | "snapshots">(["pause", "snapshots"]);
  readonly appliesSizeOnResume = true;
  async create(): Promise<string> { return "created"; }
  async info(id: string): Promise<SandboxInfo> { return { id, state: "running" }; }
  async list(): Promise<SandboxInfo[]> { return []; }
  async delete(): Promise<void> {}
  async exposePort(id: string, port: number): Promise<ExposedEndpoint> { return { url: `http://127.0.0.1:${port}` }; }
  async exec(): Promise<ExecResult> { return { exitCode: 0, stdout: "", stderr: "" }; }
  async execOk(): Promise<string> { return ""; }
  async upload(): Promise<void> {}
  async pause(): Promise<void> {}
  async resume(): Promise<"resumed"> { return "resumed"; }
  async saveSnapshot(): Promise<void> {}
  async listSnapshots(): Promise<string[]> { return []; }
}

describe("HubTerminalManager metadata fanout", () => {
  test("merges multiple VMs, filters foreign threads, forwards upsert/remove, and bumps managerId across reconnects", async () => {
    const h = makeHarness();
    const sb1 = h.addSandbox("sb-1");
    const sb2 = h.addSandbox("sb-2");
    h.threadMap.set("thread-a", "sb-1");
    h.threadMap.set("thread-b", "sb-2");
    const bridge1 = new FakeBridge(sb1);
    const bridge2 = new FakeBridge(sb2);
    h.bridges.set("sb-1", bridge1);
    h.bridges.set("sb-2", bridge2);

    const ws = new FakeSocket();
    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "meta", "subscribeTerminalMetadata", {});
    expect(ws.values("meta")).toEqual([{ type: "snapshot", terminals: [] }]);

    h.manager.adoptBridge(bridge1 as TerminalBridge);
    h.manager.adoptBridge(bridge2 as TerminalBridge);
    bridge1.emitTag("subscribeTerminalMetadata", [
      {
        type: "snapshot",
        managerId: "vm-1-manager",
        terminals: [
          { threadId: "thread-a", terminalId: "term-a", title: "owned", status: "running" },
          { threadId: "thread-a", terminalId: "term-a-sleep", title: "kept while asleep", status: "running" },
          { threadId: "foreign-thread", terminalId: "foreign", title: "foreign", status: "running" },
        ],
      },
    ]);
    bridge2.emitTag("subscribeTerminalMetadata", [
      { type: "snapshot", managerId: "vm-2-manager", terminals: [{ threadId: "thread-b", terminalId: "term-b", title: "second", status: "running" }] },
    ]);

    let snapshots = ws.values("meta").filter((value) => (value as { type?: unknown }).type === "snapshot") as Array<Record<string, unknown>>;
    let merged = snapshots.at(-1)!;
    expect((merged.terminals as Array<{ terminalId: string }>).map((terminal) => terminal.terminalId).sort()).toEqual(["term-a", "term-a-sleep", "term-b"]);
    expect((merged.terminals as Array<{ terminalId: string }>).some((terminal) => terminal.terminalId === "foreign")).toBe(false);
    const firstManagerId = merged.managerId;
    expect(typeof firstManagerId).toBe("string");

    const chunksBeforeForeignUpsert = ws.values("meta").length;
    bridge1.emitTag("subscribeTerminalMetadata", [
      { type: "upsert", terminal: { threadId: "foreign-thread", terminalId: "foreign", title: "foreign", status: "running" } },
    ]);
    expect(ws.values("meta")).toHaveLength(chunksBeforeForeignUpsert);

    bridge1.emitTag("subscribeTerminalMetadata", [
      { type: "upsert", terminal: { threadId: "thread-a", terminalId: "term-a", title: "renamed", status: "running" } },
    ]);
    expect(ws.values("meta").at(-1)).toEqual({
      type: "upsert",
      terminal: { threadId: "thread-a", terminalId: "term-a", title: "renamed", status: "running" },
    });
    bridge1.emitTag("subscribeTerminalMetadata", [{ type: "remove", threadId: "thread-a", terminalId: "term-a" }]);
    expect(ws.values("meta").at(-1)).toEqual({ type: "remove", threadId: "thread-a", terminalId: "term-a" });

    bridge1.endTag(
      "subscribeTerminalMetadata",
      { _tag: "Failure", cause: [{ _tag: "Die", defect: "Upstream VM disconnected" }] },
      true,
    );
    snapshots = ws.values("meta").filter((value) => (value as { type?: unknown }).type === "snapshot") as Array<Record<string, unknown>>;
    const afterDisconnect = snapshots.at(-1)!;
    expect(afterDisconnect.managerId).not.toBe(firstManagerId);
    expect((afterDisconnect.terminals as Array<{ terminalId: string }>).map((terminal) => terminal.terminalId).sort()).toEqual(["term-a-sleep", "term-b"]);

    bridge1.open = false;
    const replacement1 = new FakeBridge(sb1);
    h.bridges.set("sb-1", replacement1);
    h.manager.adoptBridge(replacement1 as TerminalBridge);
    replacement1.emitTag("subscribeTerminalMetadata", [
      { type: "snapshot", managerId: "vm-1-manager-new", terminals: [{ threadId: "thread-a", terminalId: "term-a2", title: "resumed", status: "running" }] },
    ]);
    snapshots = ws.values("meta").filter((value) => (value as { type?: unknown }).type === "snapshot") as Array<Record<string, unknown>>;
    const afterReconnect = snapshots.at(-1)!;
    expect(afterReconnect.managerId).not.toBe(afterDisconnect.managerId);
    expect((afterReconnect.terminals as Array<{ terminalId: string }>).map((terminal) => terminal.terminalId).sort()).toEqual(["term-a2", "term-b"]);
  });
});

describe("HubTerminalManager open and close ownership", () => {
  test("open/close wake sleeping owners, expired threads fail without a wake, and close-all uses drafts across restart", async () => {
    const h = makeHarness();
    h.addSandbox("sb-1", "sleeping");
    h.threadMap.set("thread-live", "sb-1");
    const ws = new FakeSocket();

    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "open-live", "terminal.open", { threadId: "thread-live", terminalId: "term-live" });
    await flush();
    expect(h.wakeCalls).toEqual(["sb-1"]);
    expect(exitSuccess(ws.exits("open-live").at(-1))).toBe(true);
    expect(h.bridges.get("sb-1")?.forwarded.map((call) => call.tag)).toContain("terminal.open");

    // A targeted close resolves the same thread owner and wakes it again when it went back to sleep.
    h.state.updateHubSandbox("sb-1", (sb) => {
      sb.phase = "sleeping";
    });
    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "close-live", "terminal.close", { threadId: "thread-live", terminalId: "term-live" });
    await flush();
    expect(h.wakeCalls).toEqual(["sb-1", "sb-1"]);
    expect(exitSuccess(ws.exits("close-live").at(-1))).toBe(true);
    expect(h.bridges.get("sb-1")?.forwarded.map((call) => call.tag)).toContain("terminal.close");

    // An unbound draft chat chooses a running sandbox and persists that owner only after upstream success.
    h.state.removeHubSandbox("sb-1");
    h.threadMap.delete("thread-live");
    h.addSandbox("sb-2", "running");
    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "open-draft", "terminal.open", { threadId: "draft-thread", terminalId: "draft-1" });
    await flush();
    expect(exitSuccess(ws.exits("open-draft").at(-1))).toBe(true);
    expect(h.state.getHubDraftTerminal("draft-thread", "draft-1")).toMatchObject({ sandboxId: "sb-2" });

    // A second draft terminal for the same chat can live on another sandbox; make that ownership durable.
    h.addSandbox("sb-3", "running");
    h.state.setHubDraftTerminal({ threadId: "draft-thread", terminalId: "draft-2", sandboxId: "sb-3" });
    h.state.updateHubSandbox("sb-2", (sb) => {
      sb.phase = "sleeping";
    });
    h.state.updateHubSandbox("sb-3", (sb) => {
      sb.phase = "sleeping";
    });

    const restarted = makeHarness(h.stateDir);
    restarted.state.updateHubSandbox("sb-2", (sb) => {
      sb.phase = "sleeping";
    });
    restarted.state.updateHubSandbox("sb-3", (sb) => {
      sb.phase = "sleeping";
    });
    const ws2 = new FakeSocket("client-after-restart");
    restarted.manager.handleRequest(ws2 as unknown as TerminalClientSocket, "close-all", "terminal.close", { threadId: "draft-thread" });
    await flush(12);
    expect(exitSuccess(ws2.exits("close-all").at(-1))).toBe(true);
    expect([...restarted.wakeCalls].sort()).toEqual(["sb-2", "sb-3"]);
    expect(restarted.bridges.get("sb-2")?.unaryCalls.filter((call) => call.tag === "terminal.close")).toHaveLength(1);
    expect(restarted.bridges.get("sb-3")?.unaryCalls.filter((call) => call.tag === "terminal.close")).toHaveLength(1);
    expect(restarted.state.listHubDraftTerminals("draft-thread")).toEqual([]);

    restarted.expireThread("thread-expired");
    const wakesBefore = restarted.wakeCalls.length;
    restarted.manager.handleRequest(ws2 as unknown as TerminalClientSocket, "open-expired", "terminal.open", { threadId: "thread-expired", terminalId: "term-x" });
    restarted.manager.handleRequest(ws2 as unknown as TerminalClientSocket, "close-expired", "terminal.close", { threadId: "thread-expired" });
    await flush();
    expect(ws2.exits("open-expired").at(-1)?._tag).toBe("Failure");
    expect(ws2.exits("close-expired").at(-1)?._tag).toBe("Failure");
    expect(restarted.wakeCalls).toHaveLength(wakesBefore);
  });
});

describe("HubTerminalManager attach and observe streams", () => {
  test("attach wakes once, survives sleep, resumes with cursor and latest grid, observe waits, and destroy closes cleanly", async () => {
    const h = makeHarness();
    const sb = h.addSandbox("sb-1", "sleeping");
    h.threadMap.set("thread-a", "sb-1");
    const ws = new FakeSocket();

    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "attach", "terminal.attach", {
      threadId: "thread-a",
      terminalId: "term-a",
      cols: 100,
      rows: 30,
    });
    await flush(10);
    expect(h.wakeCalls).toEqual(["sb-1"]);
    const bridge1 = h.bridges.get("sb-1")!;
    const firstAttach = bridge1.allStreams("terminal.attach").at(-1)!;
    expect(firstAttach.payload).toMatchObject({ threadId: "thread-a", terminalId: "term-a", cols: 100, rows: 30 });

    bridge1.emit(firstAttach, [
      { type: "snapshot", snapshot: { sessionGeneration: "gen-1", sequence: 5, incremental: false, status: "running" } },
      { type: "output", sequence: 8, data: "abcdef" },
    ]);
    expect(ws.values("attach")).toHaveLength(2);

    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "resize", "terminal.resize", {
      threadId: "thread-a",
      terminalId: "term-a",
      cols: 120,
      rows: 40,
    });
    await flush();
    expect(exitSuccess(ws.exits("resize").at(-1))).toBe(true);

    // Sleep tears down the upstream stream but not the client-side request.
    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "sleeping";
    });
    h.manager.onSandboxSleeping("sb-1");
    bridge1.drop();
    await flush();
    expect(ws.exits("attach")).toEqual([]);

    // Reconnect reissues attach with resume, the terminal generation/cursor, and the newest grid.
    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "running";
    });
    const bridge2 = new FakeBridge(sb);
    h.bridges.set("sb-1", bridge2);
    h.manager.adoptBridge(bridge2 as TerminalBridge);
    await flush(10);
    const secondAttach = bridge2.allStreams("terminal.attach").at(-1)!;
    expect(secondAttach.payload).toMatchObject({
      threadId: "thread-a",
      terminalId: "term-a",
      resume: true,
      sessionGeneration: "gen-1",
      afterSequence: 8,
      cols: 120,
      rows: 40,
    });

    // A clear invalidates the incremental cursor; the next reconnect cannot use it.
    bridge2.emit(secondAttach, [{ type: "cleared" }]);
    bridge2.drop();
    await flush();
    const bridge3 = new FakeBridge(sb);
    h.bridges.set("sb-1", bridge3);
    h.manager.adoptBridge(bridge3 as TerminalBridge);
    await flush(10);
    const thirdAttach = bridge3.allStreams("terminal.attach").at(-1)!;
    expect(thirdAttach.payload).toMatchObject({ resume: true, cols: 120, rows: 40 });
    expect(thirdAttach.payload).not.toHaveProperty("sessionGeneration");
    expect(thirdAttach.payload).not.toHaveProperty("afterSequence");

    // Observe is passive while the VM sleeps: it waits and never starts a wake.
    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "sleeping";
    });
    h.manager.onSandboxSleeping("sb-1");
    bridge3.drop();
    const wakesBeforeObserve = h.wakeCalls.length;
    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "observe", "terminal.observe", {
      threadId: "thread-a",
      terminalId: "term-a",
    });
    await flush(10);
    expect(h.wakeCalls).toHaveLength(wakesBeforeObserve);
    expect(bridge3.allStreams("terminal.observe")).toHaveLength(0);

    h.state.updateHubSandbox("sb-1", (record) => {
      record.phase = "running";
    });
    const bridge4 = new FakeBridge(sb);
    h.bridges.set("sb-1", bridge4);
    h.manager.adoptBridge(bridge4 as TerminalBridge);
    await flush(10);
    const observe = bridge4.allStreams("terminal.observe").at(-1)!;
    expect(observe.payload).toMatchObject({ threadId: "thread-a", terminalId: "term-a", cols: 120, rows: 40 });
    expect(observe.payload).not.toHaveProperty("resume");

    h.manager.onSandboxDestroyed("sb-1");
    expect(exitSuccess(ws.exits("attach").at(-1))).toBe(true);
    expect(exitSuccess(ws.exits("observe").at(-1))).toBe(true);
  });
});

describe("HubTerminalManager draft attach closure", () => {
  test("first attach confirms a draft owner, and an upstream closed event forgets it and closes successfully", async () => {
    const h = makeHarness();
    const sb = h.addSandbox("sb-1", "running");
    const ws = new FakeSocket();

    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "attach-draft", "terminal.attach", {
      threadId: "draft-thread",
      terminalId: "draft-term",
    });
    await flush(10);
    const bridge = h.bridges.get("sb-1")!;
    const upstream = bridge.allStreams("terminal.attach").at(-1)!;
    expect(h.state.getHubDraftTerminal("draft-thread", "draft-term")).toBeUndefined();

    bridge.emit(upstream, [
      { type: "snapshot", snapshot: { sessionGeneration: "gen-draft", sequence: 2, status: "running" } },
    ]);
    expect(h.state.getHubDraftTerminal("draft-thread", "draft-term")).toMatchObject({ sandboxId: sb.sandboxId });

    bridge.emit(upstream, [{ type: "closed" }]);
    expect((ws.values("attach-draft").at(-1) as Record<string, unknown>).type).toBe("closed");
    expect(exitSuccess(ws.exits("attach-draft").at(-1))).toBe(true);
    expect(h.state.getHubDraftTerminal("draft-thread", "draft-term")).toBeUndefined();
  });
});

describe("HubTerminalManager stream cleanup", () => {
  test("interrupting attach cancels upstream and prevents a later reconnect duplicate", async () => {
    const h = makeHarness();
    h.addSandbox("sb-1", "running");
    h.threadMap.set("thread-a", "sb-1");
    const ws = new FakeSocket();
    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "attach", "terminal.attach", { threadId: "thread-a", terminalId: "term-a" });
    await flush(10);
    const bridge = h.bridges.get("sb-1")!;
    const upstream = bridge.allStreams("terminal.attach").at(-1)!;

    expect(h.manager.handleInterrupt(ws as unknown as TerminalClientSocket, "attach")).toBe(true);
    expect(bridge.interrupts).toContain(upstream.id);

    const replacement = new FakeBridge(h.state.getHubSandbox("sb-1")!);
    h.bridges.set("sb-1", replacement);
    h.manager.adoptBridge(replacement as TerminalBridge);
    await flush(10);
    expect(replacement.allStreams("terminal.attach")).toHaveLength(0);
  });
});

describe("HubTerminalManager offline input", () => {
  test("write while asleep fails immediately, prewakes in the background, is never replayed, and starts the keep-alive only on success", async () => {
    const h = makeHarness();
    h.addSandbox("sb-1", "sleeping");
    h.threadMap.set("thread-a", "sb-1");
    const ws = new FakeSocket();

    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "write-offline", "terminal.write", {
      threadId: "thread-a",
      terminalId: "term-a",
      data: "echo nope\n",
    });
    await flush(12);
    expect(ws.exits("write-offline").at(-1)?._tag).toBe("Failure");
    expect(h.wakeCalls).toEqual(["sb-1"]);

    // Even after the prewake finishes and a bridge appears, the failed keystroke is not replayed.
    const bridge = new FakeBridge(h.state.getHubSandbox("sb-1")!);
    h.bridges.set("sb-1", bridge);
    h.manager.adoptBridge(bridge as TerminalBridge);
    await flush();
    expect(bridge.forwarded.filter((call) => call.tag === "terminal.write")).toHaveLength(0);

    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "resize-invalid", "terminal.resize", {
      threadId: "thread-a",
      terminalId: "term-a",
      cols: 0,
      rows: 20,
    });
    await flush();
    expect(ws.exits("resize-invalid").at(-1)?._tag).toBe("Failure");
    expect(bridge.forwarded.filter((call) => call.tag === "terminal.resize")).toHaveLength(0);

    h.manager.handleRequest(ws as unknown as TerminalClientSocket, "write-online", "terminal.write", {
      threadId: "thread-a",
      terminalId: "term-a",
      data: "echo ok\n",
    });
    await flush();
    expect(exitSuccess(ws.exits("write-online").at(-1))).toBe(true);
    expect(bridge.forwarded.filter((call) => call.tag === "terminal.write")).toHaveLength(1);
    const now = Date.now();
    expect(h.manager.holdUntilMs("sb-1", now)).toBeGreaterThan(now);
    expect(h.manager.holdUntilMs("sb-1", now + 61_000)).toBeUndefined();
  });
});

describe("Hub watchdog terminal holds", () => {
  test("watchdogEventAck and idle handling hold for a running subprocess, then allow sleep; recent input also holds", async () => {
    const stateDir = tempDir();
    const config = makeConfig(stateDir);
    const state = new StateStore(stateDir, config);
    state.ensureHub("Boat", Object.keys(config.projects));
    const provider = new FakeProvider();
    const lifecycle = new LifecycleManager(config, state, provider);
    const hub = new HubServer(config, state, provider, lifecycle);
    cleanups.push(() => hub.stop());

    const sb = sandboxRecord("sb-1", "running");
    state.setHubSandbox(sb);
    state.setHubDraftTerminal({ threadId: "draft-thread", terminalId: "term-a", sandboxId: "sb-1" });
    const manager = (hub as unknown as { terminals: HubTerminalManager }).terminals;
    const bridges = (hub as unknown as { bridges: Map<string, FakeBridge> }).bridges;
    const bridge = new FakeBridge(sb);
    bridges.set("sb-1", bridge);
    manager.adoptBridge(bridge as TerminalBridge);
    bridge.emitTag("subscribeTerminalMetadata", [
      {
        type: "snapshot",
        managerId: "vm-manager",
        terminals: [{ threadId: "draft-thread", terminalId: "term-a", status: "running", hasRunningSubprocess: true }],
      },
    ]);

    const ack = hub.watchdogEventAck({ slot: "hub:sb-1", sandboxId: "sb-1", event: "idle" });
    expect(ack.hold).toBe(true);
    expect(ack.holdUntilMs).toBeGreaterThan(Date.now());

    let sleepCalls = 0;
    (hub as unknown as { sleepHubSandbox: (sandboxId: string) => Promise<void> }).sleepHubSandbox = async () => {
      sleepCalls += 1;
    };
    await hub.handleWatchdogEvent({ slot: "hub:sb-1", sandboxId: "sb-1", event: "idle" });
    expect(sleepCalls).toBe(0);

    bridge.emitTag("subscribeTerminalMetadata", [
      { type: "upsert", terminal: { threadId: "draft-thread", terminalId: "term-a", status: "exited", hasRunningSubprocess: false } },
    ]);
    expect(hub.watchdogEventAck({ slot: "hub:sb-1", sandboxId: "sb-1", event: "idle" })).toEqual({});
    await hub.handleWatchdogEvent({ slot: "hub:sb-1", sandboxId: "sb-1", event: "idle" });
    expect(sleepCalls).toBe(1);

    const ws = new FakeSocket();
    manager.handleRequest(ws as unknown as TerminalClientSocket, "write", "terminal.write", {
      threadId: "draft-thread",
      terminalId: "term-a",
      data: "still typing",
    });
    await flush();
    expect(exitSuccess(ws.exits("write").at(-1))).toBe(true);
    expect(hub.watchdogEventAck({ slot: "hub:sb-1", sandboxId: "sb-1", event: "idle" }).hold).toBe(true);
    expect(manager.holdUntilMs("sb-1", Date.now() + 61_000)).toBeUndefined();
  });
});

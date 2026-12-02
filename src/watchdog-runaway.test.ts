import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadConfig,
  resolveAutoKillRunawayConfig,
  validateAutoKillRunawayConfig,
  type SentinelConfig,
} from "./config.ts";
import { createSentinelServer } from "./index.ts";
import type { HubSandboxRecord } from "./state.ts";
import { loadWatchdogDeclarations } from "./testing/watchdog-script.ts";
import { VmHealthMonitor } from "./hub-vm-health.ts";
import {
  DEFAULT_AUTO_KILL_RUNAWAY,
  createOrphanCommandScanState,
  createRunawayKillState,
  evaluateRunawayKill,
  updateOrphanCommandScan,
  type ResolvedAutoKillRunawayConfig,
  type RunawayChatInput,
  type RunawayKillAction,
  type RunawayKillState,
  type RunawayProcess,
} from "./watchdog-runaway.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-runaway-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const NOW = Date.parse("2026-12-01T12:00:00Z");
const oldIso = new Date(NOW - 30 * 60_000).toISOString();
const cfg: ResolvedAutoKillRunawayConfig = { ...DEFAULT_AUTO_KILL_RUNAWAY, confirmScans: 2, noProgressSecs: 900, cooldownSecs: 300, termGraceMs: 5000 };

function configWith(patch?: (c: SentinelConfig) => void): SentinelConfig {
  const c: SentinelConfig = {
    domain: "example.com",
    controlHost: "ctrl.example.com",
    controlSecret: "test-secret-0123456789abcdef",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir: tempDir(),
    t3: { version: "latest", channel: "stable", autoUpdateOnWake: false },
    boat: {
      baseSnapshot: "base",
      defaultSize: "large",
      sleepAfterSecs: 600,
      archiveGraceSecs: 20,
      deleteWhen: "archived-or-settled",
      archiveAction: "delete",
      settleAction: "park",
      reaperIntervalSecs: 300,
      maxSleepingHours: 0,
      sandboxPrefix: "t3s-",
      hostVisibility: "private",
      injectFiles: [],
    },
    wakePolicy: "manual",
    slots: [],
    projects: { app: { snapshot: "env-app", workdir: "/home/user/app" } },
  };
  patch?.(c);
  return c;
}

function commandProcess(pid: number, ppid: number, extra: Partial<RunawayProcess> = {}): RunawayProcess {
  return { pid, ppid, startTicks: 10_000 + pid, comm: `cmd${pid}`, state: "D", rssKb: 100 * 1024, cpuTicks: 500, ...extra };
}

function runawayChat(patch: Partial<RunawayChatInput> = {}): RunawayChatInput {
  return {
    threadId: "chat-a",
    row: { id: "chat-a", status: "running", activeRunId: "run-a", activityRunStatus: null, updatedAt: oldIso },
    updatedAgeSecs: 1200,
    itemCount: 40,
    blockedOnThreadWait: false,
    tasks: [],
    commands: { agentPid: 100, agentComm: "claude", count: 2, dCount: 1, cpuSecs: 8 },
    processes: [commandProcess(200, 100, { comm: "bash", rssKb: 300 * 1024 }), commandProcess(201, 200, { comm: "bun", rssKb: 700 * 1024 })],
    ...patch,
  };
}

function input(chats: RunawayChatInput[] | null, patch: Record<string, unknown> = {}) {
  return {
    nowMs: NOW,
    canUpsize: false,
    selfPid: 50,
    protectedPids: [51, 52],
    vm: { ioSomeAvg300: 90, memAvailPct: 40, load1PerCpu: 1 },
    chats,
    ...patch,
  };
}

function saturatedToAction(state: RunawayKillState, chat: RunawayChatInput, cfgOverride = cfg) {
  const first = evaluateRunawayKill(cfgOverride, state, input([chat]));
  const second = evaluateRunawayKill(cfgOverride, first.nextState, input([chat], { nowMs: NOW + 60_000 }));
  return { first, second };
}

describe("autoKillRunaway config", () => {
  test("is enabled with defaults when omitted, false disables, and project objects replace global objects", () => {
    const base = configWith();
    expect(resolveAutoKillRunawayConfig(base)).toEqual(DEFAULT_AUTO_KILL_RUNAWAY);
    expect(resolveAutoKillRunawayConfig(configWith((c) => {
      c.boat.autoKillRunaway = false;
    }))).toBeNull();
    const disabledProject = configWith((c) => {
      c.projects.app!.autoKillRunaway = false;
    });
    expect(resolveAutoKillRunawayConfig(disabledProject, disabledProject.projects.app)).toBeNull();

    const custom = configWith((c) => {
      c.boat.autoKillRunaway = { noProgressSecs: 600, confirmScans: 4 };
      c.projects.app!.autoKillRunaway = { saturatedIoSomeAvg300: 70, termGraceMs: 1000 };
    });
    expect(resolveAutoKillRunawayConfig(custom, custom.projects.app)).toEqual({
      ...DEFAULT_AUTO_KILL_RUNAWAY,
      saturatedIoSomeAvg300: 70,
      termGraceMs: 1000,
    });
    // A project object can re-enable/override a global false, mirroring autoUpsize precedence.
    const projectOverride = configWith((c) => {
      c.boat.autoKillRunaway = false;
      c.projects.app!.autoKillRunaway = { cooldownSecs: 60 };
    });
    expect(resolveAutoKillRunawayConfig(projectOverride, projectOverride.projects.app)).toMatchObject({ cooldownSecs: 60 });
  });

  test("loadConfig accepts global and per-project autoKillRunaway YAML", () => {
    const dir = tempDir();
    const file = join(dir, "sentinel.yaml");
    writeFileSync(file, `
domain: example.com
controlSecret: test-secret-0123456789abcdef
stateDir: ./data
hub:
  host: boat.example.com
  label: Boat
t3:
  version: latest
boat:
  defaultSize: large
  baseSnapshot: base-t3
  sleepAfterSecs: 600
  archiveGraceSecs: 20
  deleteWhen: archived-or-settled
  archiveAction: delete
  settleAction: park
  reaperIntervalSecs: 300
  maxSleepingHours: 0
  sandboxPrefix: t3s-
  injectFiles: []
  autoKillRunaway:
    saturatedIoSomeAvg300: 75
    confirmScans: 4
wakePolicy: manual
slots: []
projects:
  app:
    snapshot: env-app
    workdir: /home/user/app
    autoKillRunaway:
      noProgressSecs: 600
      termGraceMs: 1000
`);
    const loaded = loadConfig(file);
    expect(loaded.boat.autoKillRunaway).toEqual({ saturatedIoSomeAvg300: 75, confirmScans: 4 });
    expect(resolveAutoKillRunawayConfig(loaded, loaded.projects.app)).toEqual({
      ...DEFAULT_AUTO_KILL_RUNAWAY,
      noProgressSecs: 600,
      termGraceMs: 1000,
    });
  });

  test("validation rejects out-of-range values", () => {
    expect(() => validateAutoKillRunawayConfig(false, "x")).not.toThrow();
    for (const raw of [
      true,
      { saturatedIoSomeAvg300: 101 },
      { saturatedMemAvailPct: 96 },
      { saturatedLoadPerCpu: -1 },
      { confirmScans: 0 },
      { confirmScans: 1.5 },
      { noProgressSecs: 59 },
      { termGraceMs: 499 },
      { termGraceMs: 60_001 },
      { cooldownSecs: 29 },
    ]) {
      expect(() => validateAutoKillRunawayConfig(raw, "boat.autoKillRunaway")).toThrow(/autoKillRunaway/);
    }
  });
});

describe("runaway kill evaluator", () => {
  test("requires the saturation confirmation streak, then picks the command tree deepest-first", () => {
    const { first, second } = saturatedToAction(createRunawayKillState(), runawayChat());
    expect(first.action).toBeNull();
    expect(first.nextState.saturatedScans).toBe(1);
    expect(second.action).toMatchObject({ threadId: "chat-a", agentPid: 100, agentComm: "claude" });
    expect(second.action?.reason).toContain("io some avg300 90");
    expect(second.action?.pids.map((p) => p.pid)).toEqual([201, 200]);
    expect(second.nextState.saturatedScans).toBe(0);
    expect(second.nextState.lastKilledByThread.get("chat-a")).toBe(NOW + 60_000);

    const duringCooldown = evaluateRunawayKill(cfg, second.nextState, input([runawayChat()], { nowMs: NOW + 90_000 }));
    expect(duringCooldown.action).toBeNull();
  });

  test("auto-upsize precedence, missing chats, and unsaturated scans never kill", () => {
    const chat = runawayChat();
    const upsize = evaluateRunawayKill(cfg, createRunawayKillState(), input([chat], { canUpsize: true }));
    expect(upsize.action).toBeNull();
    expect(upsize.nextState.saturatedScans).toBe(0);
    expect(evaluateRunawayKill(cfg, createRunawayKillState(), input(null)).action).toBeNull();
    const cool = evaluateRunawayKill(cfg, createRunawayKillState(), input([chat], { vm: { ioSomeAvg300: 20, memAvailPct: 50, load1PerCpu: 1 } }));
    expect(cool.action).toBeNull();
    expect(cool.nextState.saturatedScans).toBe(0);
    expect(evaluateRunawayKill(false, createRunawayKillState(), input([chat])).action).toBeNull();
  });

  test("an itemCount increase makes the chat ineligible on that scan", () => {
    let state = createRunawayKillState();
    const before = evaluateRunawayKill(cfg, state, input([runawayChat()]));
    state = before.nextState;
    const advancing = evaluateRunawayKill(cfg, state, input([runawayChat({ itemCount: 41 })], { nowMs: NOW + 60_000 }));
    expect(advancing.action).toBeNull();
    const settledAgain = evaluateRunawayKill(cfg, advancing.nextState, input([runawayChat({ itemCount: 41 })], { nowMs: NOW + 120_000 }));
    expect(settledAgain.action).not.toBeNull();
  });

  test("legitimate waits and person input are never killed", () => {
    const liveChildTask = { id: "turn:1", awaited: false, childThreadId: "child", child: { status: "running", activeRun: false, activityRunStatus: null } };
    const cases = [
      runawayChat({ blockedOnThreadWait: true }),
      runawayChat({ tasks: [{ id: "turn:x", awaited: false, childThreadId: "elsewhere", child: null }] }),
      runawayChat({ tasks: [liveChildTask] }),
      runawayChat({ tasks: [{ id: "pull-request-watch:o/r#1", awaited: true, childThreadId: null, child: null }] }),
      runawayChat({ row: { id: "chat-a", status: "waiting", activeRunId: "run-a", pendingRuntimeRequest: { kind: "user_input", blocking: true } } }),
      runawayChat({ row: { id: "chat-a", status: "completed", activeRunId: null, activityRunStatus: null } }),
    ];
    for (const chat of cases) {
      const { second } = saturatedToAction(createRunawayKillState(), chat);
      expect(second.action).toBeNull();
    }
  });

  test("selects the heaviest eligible offender and filters protected/system processes", () => {
    const light = runawayChat({ threadId: "light", row: { ...runawayChat().row, id: "light" }, commands: { agentPid: 300, agentComm: "claude", count: 1, dCount: 0, cpuSecs: 50 }, processes: [commandProcess(301, 300, { rssKb: 100 * 1024 })] });
    const heavy = runawayChat({ threadId: "heavy", row: { ...runawayChat().row, id: "heavy" }, commands: { agentPid: 100, agentComm: "claude", count: 2, dCount: 2, cpuSecs: 1 } });
    const first = evaluateRunawayKill(cfg, createRunawayKillState(), input([light, heavy]));
    const second = evaluateRunawayKill(cfg, first.nextState, input([light, heavy], { nowMs: NOW + 60_000 }));
    expect(second.action?.threadId).toBe("heavy");

    const protectedOnly = runawayChat({
      processes: [
        commandProcess(1, 0),
        commandProcess(50, 100),
        commandProcess(100, 100),
        commandProcess(51, 100),
        commandProcess(202, 100, { comm: "systemd" }),
      ],
    });
    expect(saturatedToAction(createRunawayKillState(), protectedOnly).second.action).toBeNull();
  });

  test("scripts/watchdog.mjs evaluator agrees with the TypeScript mirror", () => {
    const fns = loadWatchdogDeclarations<{
      evaluateRunawayKill: typeof evaluateRunawayKill;
      createRunawayKillState: typeof createRunawayKillState;
    }>([
      "LIVE_STATUSES",
      "TERMINAL_STATUSES",
      "ORPHAN_CHILD_GRACE_SECS",
      "ORPHAN_COMMAND_GRACE_SECS",
      "ORPHAN_COMMAND_CONFIRM_SCANS",
      "DEFAULT_AUTO_KILL_RUNAWAY",
      "PROTECTED_RUNAWAY_COMMS",
      "SELF_SETTLED",
      "waitsOnPerson",
      "isLiveThreadRow",
      "pendingBackgroundWork",
      "isOrphanChildThreadTask",
      "hasPendingBackgroundWork",
      "isWorkBackgroundTask",
      "waitingOnThreadOrWatch",
      "deepestFirst",
      "createRunawayKillState",
      "copyRunawayKillState",
      "evaluateRunawayKill",
    ]);
    const chat = runawayChat();
    let tsState = createRunawayKillState();
    let jsState = fns.createRunawayKillState();
    for (const at of [NOW, NOW + 60_000]) {
      const ts = evaluateRunawayKill(cfg, tsState, input([chat], { nowMs: at }));
      const js = fns.evaluateRunawayKill(cfg, jsState, input([chat], { nowMs: at }));
      expect(js.action).toEqual(ts.action);
      expect(js.nextState.saturatedScans).toBe(ts.nextState.saturatedScans);
      expect([...js.nextState.lastKilledByThread.entries()]).toEqual([...ts.nextState.lastKilledByThread.entries()]);
      tsState = ts.nextState;
      jsState = js.nextState;
    }
  });
});

describe("runaway kill execution", () => {
  test("reads redacted commands, SIGTERMs matching pids deepest-first, then SIGKILLs survivors", async () => {
    const events: string[] = [];
    const notifications: unknown[] = [];
    const alive = new Map([
      [200, { pid: 200, startTicks: 10_200 }],
      [201, { pid: 201, startTicks: 10_201 }],
    ]);
    const fns = loadWatchdogDeclarations<{
      executeRunawayKill: (action: RunawayKillAction, cfg: ResolvedAutoKillRunawayConfig, deps?: Record<string, unknown>) => Promise<void>;
    }>(["REDACTIONS", "redactCommand", "readCommandLine", "parseProcStat", "executeRunawayKill"], {
      readFile: async (path: string) => {
        events.push(`read:${path}`);
        return "bun test --token verysecretvalue\0";
      },
      log: (line: string) => events.push(`log:${line}`),
    });
    const action: RunawayKillAction = {
      threadId: "chat-a",
      agentPid: 100,
      agentComm: "claude",
      reason: "test saturation",
      pids: [
        { pid: 201, startTicks: 10_201, comm: "bun", rssMb: 700, state: "D" },
        { pid: 200, startTicks: 10_200, comm: "bash", rssMb: 300, state: "D" },
      ],
      vm: { ioSomeAvg300: 90, memAvailPct: 8, load1PerCpu: 4 },
    };
    await fns.executeRunawayKill(action, { ...cfg, termGraceMs: 123 }, {
      readStat: async (pid: number) => alive.get(pid) ?? null,
      kill: (pid: number, signal: string) => {
        events.push(`${signal}:${pid}`);
        if (signal === "SIGTERM" && pid === 201) alive.delete(pid);
      },
      sleep: async (ms: number) => {
        events.push(`sleep:${ms}`);
      },
      notify: async (event: string, detail: unknown) => {
        notifications.push({ event, detail });
        return true;
      },
    });

    expect(events.filter((e) => e.startsWith("read:")).length).toBeGreaterThanOrEqual(2);
    expect(events.indexOf("read:/proc/201/cmdline")).toBeLessThan(events.indexOf("SIGTERM:201"));
    expect(events.filter((e) => e.startsWith("SIG"))).toEqual(["SIGTERM:201", "SIGTERM:200", "SIGKILL:200"]);
    expect(events).toContain("sleep:123");
    expect(notifications).toEqual([
      {
        event: "runaway-killed",
        detail: {
          threadId: "chat-a",
          agentComm: "claude",
          reason: "test saturation",
          killedCount: 2,
          sigkillCount: 1,
          topCommands: ["bun test --token <redacted>", "bun test --token <redacted>"],
          vm: { ioSomeAvg300: 90, memAvailPct: 8, load1PerCpu: 4 },
        },
      },
    ]);
  });

  test("a reused or exited pid is not signaled", async () => {
    const kills: string[] = [];
    const fns = loadWatchdogDeclarations<{
      executeRunawayKill: (action: RunawayKillAction, cfg: ResolvedAutoKillRunawayConfig, deps?: Record<string, unknown>) => Promise<void>;
    }>(["REDACTIONS", "redactCommand", "readCommandLine", "parseProcStat", "executeRunawayKill"], {
      readFile: async () => "cmd",
      log: () => {},
    });
    await fns.executeRunawayKill(
      { threadId: "t", agentPid: 1, agentComm: "a", reason: "r", pids: [{ pid: 9, startTicks: 111, comm: "x", rssMb: 1, state: "R" }], vm: { ioSomeAvg300: null, memAvailPct: null, load1PerCpu: null } },
      cfg,
      {
        readStat: async () => ({ pid: 9, startTicks: 999 }),
        kill: (pid: number, signal: string) => kills.push(`${signal}:${pid}`),
        sleep: async () => {},
        notify: async () => true,
      },
    );
    expect(kills).toEqual([]);
  });
});

describe("verified orphan command scan", () => {
  const orphanRow = (updatedAt = oldIso) => ({
    id: "done",
    status: "completed",
    activeRunId: null,
    activityRunStatus: null,
    updatedAt,
    pendingBackgroundTasks: [{ taskId: "exec:0#1", kind: "command" }],
  });
  const fact = { threadId: "done", updatedAgeSecs: 400, commands: { count: 0 } };

  test("requires two matching scans and resets when updatedAt changes", () => {
    let state = createOrphanCommandScanState();
    state = updateOrphanCommandScan(state, { liveRows: [orphanRow()], threads: [orphanRow()], chats: [fact], nowMs: NOW });
    expect(state.verified.has("done")).toBe(false);
    state = updateOrphanCommandScan(state, { liveRows: [orphanRow()], threads: [orphanRow()], chats: [fact], nowMs: NOW + 60_000 });
    expect(state.verified.has("done")).toBe(true);

    let changing = createOrphanCommandScanState();
    changing = updateOrphanCommandScan(changing, { liveRows: [orphanRow(oldIso)], threads: [orphanRow(oldIso)], chats: [fact], nowMs: NOW });
    changing = updateOrphanCommandScan(changing, { liveRows: [orphanRow(new Date(NOW).toISOString())], threads: [orphanRow(new Date(NOW).toISOString())], chats: [{ ...fact, updatedAgeSecs: 400 }], nowMs: NOW + 60_000 });
    expect(changing.verified.has("done")).toBe(false);
    expect(changing.scans.get("done")?.count).toBe(1);
    expect(updateOrphanCommandScan(changing, { liveRows: [], threads: [], chats: [], nowMs: NOW + 120_000, sleepGap: true }).verified.size).toBe(0);

    // A verified orphan that is continued (or otherwise stops matching) becomes visible to idle detection again.
    const liveAgain = { ...orphanRow(), status: "running", activeRunId: "run-again" };
    const revoked = updateOrphanCommandScan(state, { liveRows: [liveAgain], threads: [liveAgain], chats: [fact], nowMs: NOW + 120_000 });
    expect(revoked.verified.has("done")).toBe(false);
  });

  test("rejects commands still present, unknown process facts, child tasks, non-terminal or fresh rows", () => {
    const base = orphanRow();
    const cases = [
      { row: base, chat: { ...fact, commands: { count: 1 } } },
      { row: base, chat: { ...fact, commands: { unknown: "shared-worktree" } } },
      { row: { ...base, pendingBackgroundTasks: [{ taskId: "turn:1", childThreadId: "child" }] }, chat: fact },
      { row: { ...base, status: "running", activeRunId: "run" }, chat: fact },
      { row: base, chat: { ...fact, updatedAgeSecs: 299 } },
    ];
    for (const c of cases) {
      let state = createOrphanCommandScanState();
      state = updateOrphanCommandScan(state, { liveRows: [c.row], threads: [c.row], chats: [c.chat], nowMs: NOW });
      state = updateOrphanCommandScan(state, { liveRows: [c.row], threads: [c.row], chats: [c.chat], nowMs: NOW + 60_000 });
      expect(state.verified.size).toBe(0);
    }
  });
});

describe("Hub runaway-killed event", () => {
  test("re-redacts topCommands, logs the kill, records it in VmHealthMonitor memory, and forget clears it", async () => {
    const dir = tempDir();
    const cfg = configWith((c) => {
      c.stateDir = dir;
      c.hub = { host: "boat.example.com", label: "Boat", maxSandboxes: 2 };
    });
    const fakeBoat = {
      name: "fake",
      capabilities: new Set(),
      info: async () => ({ id: "sb-1", name: "sb-1", state: "running", stoppedAt: null }),
      list: async () => [],
    };
    const handle = createSentinelServer(cfg, fakeBoat as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const now = new Date().toISOString();
    const record: HubSandboxRecord = {
      sandboxId: "sb-1",
      project: "app",
      hubProjectId: "hub-proj",
      vmProjectId: "vm-proj",
      snapshot: "env-app",
      size: "xlarge",
      upstreamUrl: "http://127.0.0.1:1",
      upstreamToken: "u",
      watchdogSecret: "w",
      llmToken: null,
      klavAgentName: null,
      threadIds: [],
      worktreePaths: [],
      phase: "running",
      createdAt: now,
      lastActiveAt: now,
      lastHeartbeatAt: now,
      sleepingSince: null,
    };
    handle.state.setHubSandbox(record);

    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    try {
      await handle.hub!.handleWatchdogEvent({
        slot: "hub:sb-1",
        sandboxId: "sb-1",
        event: "runaway-killed",
        detail: {
          threadId: "chat-a",
          agentComm: "claude",
          reason: "saturated",
          killedCount: 2,
          sigkillCount: 1,
          topCommands: ["bun test --token verysecretvalue"],
          vm: { ioSomeAvg300: 90 },
        },
      });
    } finally {
      console.log = originalLog;
    }
    expect(lines.join("\n")).toContain("[hub] sandbox sb-1 (app) killed 2 runaway process(es) (sigkill=1) for chat chat-a");
    expect(lines.join("\n")).toContain("--token <redacted>");
    expect(lines.join("\n")).not.toContain("verysecretvalue");

    const hub = handle.hub as unknown as { vmHealth: VmHealthMonitor };
    const status = hub.vmHealth.status({ sandboxId: "sb-1", project: "app", phase: "running", size: "xlarge", canUpsize: false, lastHeartbeatAt: now }, Date.now(), false);
    expect(status.lastRunawayKill).toMatchObject({ threadId: "chat-a", killedCount: 2, sigkillCount: 1 });
    expect((status.lastRunawayKill as { topCommands: string[] }).topCommands[0]).toBe("bun test --token <redacted>");
    hub.vmHealth.forget("sb-1");
    expect(hub.vmHealth.status({ sandboxId: "sb-1", project: "app", phase: "running", size: "xlarge", canUpsize: false, lastHeartbeatAt: now }, Date.now(), false)).not.toHaveProperty("lastRunawayKill");
  });
});

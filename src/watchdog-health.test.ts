import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VM_HEALTH_THRESHOLDS } from "./config.ts";
import { classifyVmHealth } from "./hub-vm-health.ts";
import { WATCHDOG_SCRIPT, loadWatchdogDeclarations } from "./testing/watchdog-script.ts";

/**
 * The health facts `scripts/watchdog.mjs` adds to its heartbeat: per live chat, the agent process
 * (by cwd), the commands it runs and their CPU over the window, and VM pressure. Fixtures are
 * read-only scans of prod VMs on 2026-11-30.
 */

type Proc = {
  pid: number;
  ppid: number;
  comm: string;
  state: string;
  cpuTicks: number;
  startTicks: number;
  rssKb: number;
  cwd: string | null;
};
type Sample = { atMs: number; byKey: Map<string, number> };
type Top = { pid: number; comm: string; ageSecs: number; cpuSecs: number | null; state: string; rssMb: number };
type Commands =
  | { unknown: string }
  | { agentPid: number | null; agentComm: string | null; count: number; dCount: number; cpuSecs: number | null; top: Top[] };
type Chat = {
  threadId: string;
  subagent: boolean;
  status: string | null;
  activityRunStatus: string | null;
  updatedAgeSecs: number | null;
  itemCount: number | null;
  blockedOnThreadWait: boolean;
  tasks: Array<{ id: string; kind: string | null; awaited: boolean; childThreadId: string | null; child: Record<string, unknown> | null }>;
  commands: Commands;
  totalDescendants: number | null;
  anyProcUnderPath: boolean;
  otherProcUnderPath: boolean;
  hasUnmappedRetiredMountProc: boolean;
  sharedNonArchivedWorktree: boolean;
};
type PathCanonicalizer = {
  cache: Map<string, string>;
  normalize: (path: string) => string;
  canonical: (path: string) => string;
  same: (a: string, b: string) => boolean;
  atOrUnder: (cwd: string, root: string) => boolean;
  prime: (paths: Array<string | null | undefined>) => Promise<Map<string, string>>;
};

const fns = loadWatchdogDeclarations<{
  parseProcStat: (text: string) => Proc | null;
  parsePressure: (text: string) => Record<string, number> | null;
  redactCommand: (cmd: string) => string;
  buildChatsHealth: (
    liveRows: Array<Record<string, unknown>>,
    threads: Array<Record<string, unknown>>,
    procs: Proc[],
    prev: Sample | null,
    uptimeSecs: number,
    nowMs: number,
    options?: { projectWorkdir?: string | null; protectedSystemPids?: Set<number>; cmdlineByPid?: Map<number, string | null>; homeDir?: string; extraRetiredPrefixes?: string[]; pathCanonicalizer?: PathCanonicalizer },
  ) => { chats: Chat[]; chatsOmitted: number; commandProcesses: Map<string, Proc[]> };
  topProcesses: (procs: Proc[], prev: Sample | null, uptimeSecs: number, n: number) => Top[];
  cpuSampleOf: (procs: Proc[], atMs: number) => Sample;
  createOrphanCommandScanState: () => { scans: Map<string, { count: number; updatedAt: string | null }>; verified: Map<string, string> };
  updateOrphanCommandScan: (
    state: { scans: Map<string, { count: number; updatedAt: string | null }>; verified: Map<string, string> },
    input: {
      liveRows: Array<Record<string, unknown>>;
      threads: Array<Record<string, unknown>>;
      chats: Array<Record<string, unknown>>;
      nowMs: number;
      sleepGap?: boolean;
    },
  ) => { scans: Map<string, { count: number; updatedAt: string | null }>; verified: Map<string, string> };
  identifyT3ServerPids: (procs: Proc[], deps?: { readCmdline?: (pid: number) => Promise<string | null> }) => Promise<Set<number>>;
  pidsWithAncestors: (pids: Iterable<number>, byPid: Map<number, Proc>) => Set<number>;
  createPathCanonicalizer: (homeDir: string, extraRetiredPrefixes?: string[], cache?: Map<string, string>) => PathCanonicalizer;
  retiredHomePrefixesFromMountinfo: (text: string) => string[];
  normalizeRetiredHomePath: (path: string, homeDir: string, extraRetiredPrefixes?: string[]) => string;
  chatWorkdirOf: (row: Record<string, unknown>, projectWorkdir?: string | null) => string;
  readAgentCandidateCmdlines: (
    liveRows: Array<Record<string, unknown>>,
    procs: Proc[],
    protectedSystemPids: Set<number>,
    pathCanonicalizer?: PathCanonicalizer | null,
    projectWorkdir?: string | null,
  ) => Promise<Map<number, string | null>>;
}>(
  [
    "HOME",
    "CLK_TCK",
    "PAGE_KB",
    "LIVE_STATUSES",
    "TERMINAL_STATUSES",
    "ORPHAN_CHILD_GRACE_SECS",
    "COMMAND_AFTER_SECS",
    "HEALTH_MAX_CHATS",
    "HEALTH_MAX_TASKS",
    "HEALTH_TOP",
    "isLiveThreadRow",
    "pendingBackgroundWork",
    "isOrphanChildThreadTask",
    "hasPendingBackgroundWork",
    "heartbeatBackgroundTasks",
    "isWorkBackgroundTask",
    "PROVIDER_AGENT_CLIS",
    "NON_PROVIDER_AGENT_COMMS",
    "AGENT_RUNTIME_TOKENS",
    "RUNTIME_FLAGS_WITH_VALUE",
    "DEFAULT_RETIRED_HOME_PREFIX",
    "normalizeRetiredHomePath",
    "commandTokenBasename",
    "commandLineTokens",
    "isProviderAgentToken",
    "isT3ServerCommandLine",
    "isProviderAgentCli",
    "ancestorsOf",
    "pidsWithAncestors",
    "readProcessCmdline",
    "identifyT3ServerPids",
    "canonicalPath",
    "canonicalizePaths",
    "samePath",
    "pathAtOrUnder",
    "unescapeMountinfoField",
    "retiredHomePrefixesFromMountinfo",
    "createPathCanonicalizer",
    "chatWorkdirOf",
    "readAgentCandidateCmdlines",
    "parseProcStat",
    "parsePressure",
    "REDACTIONS",
    "redactCommand",
    "procKey",
    "procCpuSecs",
    "topEntry",
    "rankByCpu",
    "isoAgeSecs",
    "buildChatsHealth",
    "topProcesses",
    "cpuSampleOf",
    "ORPHAN_COMMAND_GRACE_SECS",
    "ORPHAN_COMMAND_CONFIRM_SCANS",
    "createOrphanCommandScanState",
    "updateOrphanCommandScan",
  ],
  { realpath, readFile, homedir },
);

const WT = "/home/user/.t3/worktrees/zumith-v2";
const NOW = Date.parse("2026-11-30T17:45:00Z");
const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

let nextPid = 1000;
/** A process: start and CPU in seconds (CLK_TCK 100), RSS in MB. */
function proc(ppid: number, comm: string, o: { cwd?: string | null; start: number; cpu?: number; state?: string; rssMb?: number; pid?: number }): Proc {
  return {
    pid: o.pid ?? nextPid++,
    ppid,
    comm,
    state: o.state ?? "S",
    cpuTicks: Math.round((o.cpu ?? 0) * 100),
    startTicks: Math.round(o.start * 100),
    rssKb: Math.round((o.rssMb ?? 10) * 1024),
    cwd: o.cwd === undefined ? null : o.cwd,
  };
}
/** The previous sample: each listed process had `cpu - delta` seconds 60 s ago. */
function prevSample(deltas: Array<[Proc, number]>): Sample {
  const byKey = new Map<string, number>();
  for (const [p, delta] of deltas) byKey.set(`${p.pid}:${p.startTicks}`, p.cpuTicks - Math.round(delta * 100));
  return { atMs: NOW - 60_000, byKey };
}
const row = (id: string, o: Record<string, unknown> = {}) => ({
  id,
  status: "running",
  activityRunStatus: "running",
  updatedAt: minsAgo(0),
  itemCount: 40,
  blockedOnThreadWait: false,
  pendingBackgroundTasks: [],
  ...o,
});
const mapped = (c: Commands) => {
  if ("unknown" in c) throw new Error(`commands unknown: ${c.unknown}`);
  return c;
};

describe("watchdog /proc parsing", () => {
  test("parseProcStat reads state, ppid, utime+stime, starttime and RSS past a comm with spaces and parens", () => {
    // Fields after comm: state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime
    // priority nice threads itrealvalue starttime vsize rss ...
    const stat = "4242 (node (Main) x) D 4100 4242 4242 0 -1 4194560 1 0 0 0 1500 250 0 0 20 0 11 0 987654 123456789 2048 18446744073709551615";
    expect(fns.parseProcStat(stat)).toEqual({
      pid: 4242,
      ppid: 4100,
      comm: "node (Main) x",
      state: "D",
      cpuTicks: 1750,
      startTicks: 987654,
      rssKb: 2048 * 4,
      cwd: null,
    });
    expect(fns.parseProcStat("garbage")).toBeNull();
  });

  test("parsePressure reads some and full avg60 and avg300", () => {
    const io = "some avg10=99.10 avg60=98.90 avg300=98.70 total=123\nfull avg10=85.00 avg60=83.20 avg300=82.00 total=99\n";
    expect(fns.parsePressure(io)).toEqual({ someAvg60: 98.9, someAvg300: 98.7, fullAvg60: 83.2, fullAvg300: 82 });
    expect(fns.parsePressure("")).toBeNull();
    const memory = "some avg10=98.00 avg60=97.50 avg300=95.10 total=88\nfull avg10=96.00 avg60=94.25 avg300=91.30 total=77\n";
    expect(fns.parsePressure(memory)).toEqual({ someAvg60: 97.5, someAvg300: 95.1, fullAvg60: 94.25, fullAvg300: 91.3 });
  });
});

describe("watchdog command redaction", () => {
  test("worktree paths become <wt>/ and secrets are redacted", () => {
    const r = fns.redactCommand;
    expect(r(`node ${WT}/t3-ab12cd/node_modules/.bin/vitest run src/a.test.ts`)).toBe("node <wt>/node_modules/.bin/vitest run src/a.test.ts");
    expect(r(`git -C ${WT}/t3-ab12cd status`)).toBe("git -C <wt> status");
    expect(r("curl -H Authorization: Bearer sk-live.abc https://api.x.dev")).toBe("curl -H Authorization: Bearer <redacted> https://api.x.dev");
    expect(r("gh auth login --token ghp_short --password=hunter2")).toBe("gh auth login --token <redacted> --password=<redacted>");
    expect(r("tool --api-key abc --auth=xyz --secret s")).toBe("tool --api-key <redacted> --auth=<redacted> --secret <redacted>");
    expect(r("git clone https://bob:pa55@github.com/o/r.git")).toBe("git clone https://<redacted>@github.com/o/r.git");
    expect(r("GITHUB_TOKEN=abc ./run")).toBe("GITHUB_TOKEN=<redacted> ./run");
    expect(r("git checkout 0123456789abcdef0123456789abcdef01234567")).toBe("git checkout <redacted>");
    expect(r("echo eyJhbGciOiJIUzI1NiJ9eyJzdWIiOiIxMjM0NTY3ODkwIn0")).toBe("echo <redacted>");
  });

  test("truncates to about 80 characters after redacting", () => {
    const out = fns.redactCommand(`bun test ${"x/".repeat(30)}.ts --token ${"a".repeat(10)} ${"y ".repeat(40)}`);
    expect(out.length).toBeLessThanOrEqual(81);
    expect(out.endsWith("…")).toBe(true);
    expect(out).toContain("--token <redacted>");
    expect(fns.redactCommand("a   b\tc")).toBe("a b c");
  });
});

describe("watchdog chat health from processes", () => {
  test("healthy busy VM: helpers at +0/+1 s are not commands; later descendants are, with CPU over the window", () => {
    const wt = `${WT}/t3-busy1`;
    const t3 = proc(1, "t3", { start: 100, cwd: "/home/user" });
    const agent = proc(t3.pid, "claude", { cwd: wt, start: 5000, cpu: 300 });
    const sh = proc(agent.pid, "sh", { cwd: wt, start: 5000 });
    const py = proc(agent.pid, "python3", { cwd: wt, start: 5001 });
    const cua = proc(py.pid, "cua-driver", { cwd: wt, start: 5001 });
    const mainThread = proc(agent.pid, "node-MainThread", { cwd: wt, start: 5001, cpu: 20 });
    const bash = proc(agent.pid, "bash", { cwd: wt, start: 5603, cpu: 0.1 });
    const timeout = proc(bash.pid, "timeout", { cwd: wt, start: 5604 });
    const vitest = proc(timeout.pid, "node", { cwd: wt, start: 5605, cpu: 120, state: "D", rssMb: 900 });
    const esbuild = proc(vitest.pid, "esbuild", { cwd: wt, start: 5606, cpu: 30 });
    const workerd = Array.from({ length: 6 }, (_, i) =>
      proc(vitest.pid, "workerd", { cwd: wt, start: 5610, cpu: 40 + i, state: i % 2 === 0 ? "D" : "R", rssMb: 300 }),
    );
    const procs = [t3, agent, sh, py, cua, mainThread, bash, timeout, vitest, esbuild, ...workerd];
    const prev = prevSample([
      [agent, 2],
      [mainThread, 1],
      [bash, 0],
      [timeout, 0],
      [vitest, 30],
      [esbuild, 5],
      ...workerd.map((w, i) => [w, 10 + i] as [Proc, number]),
    ]);

    const { chats } = fns.buildChatsHealth([row("busy", { worktreePath: wt, updatedAt: minsAgo(8) })], [], procs, prev, 6300, NOW);
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ threadId: "busy", subagent: false, status: "running", updatedAgeSecs: 480, itemCount: 40 });
    const c = mapped(chats[0]!.commands);
    expect(c.agentPid).toBe(agent.pid);
    expect(c.agentComm).toBe("claude");
    // bash, timeout, vitest, esbuild and 6 workerd; sh, python3, cua-driver and node-MainThread are helpers
    expect(c.count).toBe(10);
    expect(c.dCount).toBe(4);
    expect(c.cpuSecs).toBe(30 + 5 + (10 + 11 + 12 + 13 + 14 + 15));
    expect(c.top.map((t) => t.comm)).toEqual(["node", "workerd", "workerd"]);
    expect(c.top[0]).toMatchObject({ pid: vitest.pid, cpuSecs: 30, state: "D", rssMb: 900, ageSecs: 695 });
  });

  test("saturated VM: the verify tree under devin's late MainThread counts, D workers lead by CPU delta", () => {
    const wt = `${WT}/t3-sub9`;
    const devin = proc(1, "devin", { cwd: wt, start: 0, cpu: 900 });
    const mainThread = proc(devin.pid, "MainThread", { cwd: wt, start: 71 * 60, cpu: 50 });
    const sh = proc(mainThread.pid, "sh", { cwd: wt, start: 4300 });
    const pnpm = proc(sh.pid, "node", { cwd: wt, start: 4320, cpu: 12 });
    const runCov = proc(pnpm.pid, "bun", { cwd: wt, start: 4330, cpu: 5, state: "D" });
    const bunTest = proc(runCov.pid, "bun", { cwd: wt, start: 4335, cpu: 40, state: "D", rssMb: 600 });
    const rss = [3.3, 7.1, 7.6, 6.4];
    const cpu = [158, 433, 390, 210];
    const workers = rss.map((gb, i) => proc(bunTest.pid, "bun", { cwd: wt, start: 4340, cpu: cpu[i], state: "D", rssMb: gb * 1024 }));
    const uptime = 4320 + 130 * 60;
    const procs = [devin, mainThread, sh, pnpm, runCov, bunTest, ...workers];
    const prev = prevSample([[devin, 0], [mainThread, 0], [sh, 0], [pnpm, 0], [runCov, 0], [bunTest, 1], ...workers.map((w, i) => [w, [3, 9, 7, 4][i]!] as [Proc, number])]);

    const rows = [
      row("sub9", { lineage: { relationshipToParent: "subagent" }, worktreePath: wt, updatedAt: minsAgo(119) }),
      row("parent", { worktreePath: `${WT}/t3-parent`, updatedAt: minsAgo(118), pendingBackgroundTasks: [{ taskId: "turn-item-77", kind: "subagent", childThreadId: "sub9" }] }),
    ];
    const { chats } = fns.buildChatsHealth(rows, rows, procs, prev, uptime, NOW);
    const sub = chats.find((c) => c.threadId === "sub9")!;
    expect(sub).toMatchObject({ subagent: true, updatedAgeSecs: 119 * 60 });
    const c = mapped(sub.commands);
    expect(c.agentComm).toBe("devin");
    expect(c.count).toBe(9);
    expect(c.dCount).toBe(6);
    expect(c.cpuSecs).toBe(1 + 3 + 9 + 7 + 4);
    expect(c.top.map((t) => t.cpuSecs)).toEqual([9, 7, 4]);
    expect(c.top[0]).toMatchObject({ comm: "bun", state: "D", rssMb: Math.round(7.1 * 1024) });

    // The parent's process is gone from this scan: no command behind it, and its child task carries the child's facts
    const parent = chats.find((c) => c.threadId === "parent")!;
    expect(parent.commands).toEqual({ agentPid: null, agentComm: null, count: 0, dCount: 0, cpuSecs: 0, top: [] });
    expect(parent.tasks).toEqual([
      {
        id: "turn-item-77",
        kind: "subagent",
        awaited: false,
        childThreadId: "sub9",
        child: { status: "running", activeRun: false, activityRunStatus: "running", updatedAgeSecs: 119 * 60 },
      },
    ]);
  });

  test("long run with no commands: only the agent's helpers, so zero commands", () => {
    const wt = `${WT}/t3-long`;
    const agent = proc(1, "claude", { cwd: wt, start: 100, cpu: 103 });
    const procs = [agent, proc(agent.pid, "sh", { cwd: wt, start: 100 }), proc(agent.pid, "python3", { cwd: wt, start: 101 })];
    const { chats } = fns.buildChatsHealth([row("long", { worktreePath: wt })], [], procs, prevSample([[agent, 1]]), 100 + 154 * 60, NOW);
    expect(chats[0]!.updatedAgeSecs).toBe(0);
    expect(mapped(chats[0]!.commands)).toMatchObject({ agentComm: "claude", count: 0, dCount: 0, cpuSecs: 0, top: [] });
  });

  test("project root: maps when exactly one live row has it, even when the T3 server shares that cwd", () => {
    const root = "/home/user/zumith-v2";
    const wt = `${WT}/t3-other`;
    const t3 = proc(1, "t3", { cwd: root, start: 10 });
    const rootAgent = proc(t3.pid, "claude", { cwd: root, start: 200 });
    const rootCmd = proc(rootAgent.pid, "bash", { cwd: root, start: 400, cpu: 2 });
    const otherAgent = proc(t3.pid, "claude", { cwd: wt, start: 300 });
    const procs = [t3, rootAgent, rootCmd, otherAgent];
    const { chats } = fns.buildChatsHealth(
      [row("root", { worktreePath: root }), row("other", { worktreePath: wt })],
      [],
      procs,
      prevSample([[rootCmd, 1]]),
      1000,
      NOW,
    );
    expect(mapped(chats.find((c) => c.threadId === "root")!.commands)).toMatchObject({ agentPid: rootAgent.pid, count: 1, cpuSecs: 1 });
    expect(mapped(chats.find((c) => c.threadId === "other")!.commands)).toMatchObject({ agentPid: otherAgent.pid, count: 0 });
  });

  test("missing facts mark the commands unknown, never zero", () => {
    const wt = `${WT}/t3-shared`;
    const agent = proc(1, "claude", { cwd: wt, start: 10 });
    const procs = [agent, proc(agent.pid, "bash", { cwd: wt, start: 500 })];
    const shared = fns.buildChatsHealth([row("a", { worktreePath: wt }), row("b", { worktreePath: wt })], [], procs, null, 1000, NOW).chats;
    expect(shared.map((c) => c.commands)).toEqual([{ unknown: "shared-worktree" }, { unknown: "shared-worktree" }]);

    expect(fns.buildChatsHealth([row("a")], [], procs, null, 1000, NOW).chats[0]!.commands).toEqual({ unknown: "no-worktree" });

    // Two unrelated topmost processes in one worktree: which is the agent is unknown
    const twoAgents = [agent, proc(1, "claude", { cwd: wt, start: 20 })];
    expect(fns.buildChatsHealth([row("a", { worktreePath: wt })], [], twoAgents, null, 1000, NOW).chats[0]!.commands).toEqual({
      unknown: "several-agents",
    });

    // First heartbeat after start (no previous sample): CPU over the window is unknown, not 0
    const first = mapped(fns.buildChatsHealth([row("a", { worktreePath: wt })], [], procs, null, 1000, NOW).chats[0]!.commands);
    expect(first).toMatchObject({ count: 1, cpuSecs: null });
    expect(first.top[0]!.cpuSecs).toBeNull();
  });

  test("background tasks: id prefix, awaited, and the child's facts when it is in the local shell", () => {
    const threads = [
      row("p", {
        pendingBackgroundTasks: [
          { taskId: "pull-request-watch:OmarAlex24/t3-boat-sentinel#70", kind: "watch", awaited: true },
          { taskId: "call_9f76abc", kind: "subagent", childThreadId: "elsewhere" },
          { taskId: "exec:0#32f2", kind: "command" },
        ],
      }),
    ];
    const tasks = fns.buildChatsHealth(threads, threads, [], null, 1000, NOW).chats[0]!.tasks;
    expect(tasks).toEqual([
      { id: "pull-request-watch:OmarA", kind: "watch", awaited: true, childThreadId: null, child: null },
      { id: "call_9f76abc", kind: "subagent", awaited: false, childThreadId: "elsewhere", child: null },
      { id: "exec:0#32f2", kind: "command", awaited: false, childThreadId: null, child: null },
    ]);

    const done = row("kid", { status: "completed", activityRunStatus: null, updatedAt: minsAgo(20) });
    const parent = row("p", { pendingBackgroundTasks: [{ taskId: "turn-item-1", childThreadId: "kid" }] });
    const built = fns.buildChatsHealth([parent], [parent, done], [], null, 1000, NOW);
    expect(built.chats[0]!.tasks[0]!.child).toEqual({
      status: "completed",
      activeRun: false,
      activityRunStatus: null,
      updatedAgeSecs: 20 * 60,
    });
    // The heartbeat keeps terminal child tasks past the liveness orphan grace, so the Hub can diagnose them.
    const classified = classifyVmHealth({
      facts: {
        shellUnavailable: false,
        windowSecs: 60,
        vm: { cpus: 8, load1PerCpu: 0.5, memAvailPct: 90, io: null },
        chats: [built.chats[0] as never],
        top: [],
      },
      receivedAtMs: NOW,
      lastHeartbeatAtMs: NOW,
      checkSilent: false,
      sandbox: { size: "large", canUpsize: true },
      thresholds: DEFAULT_VM_HEALTH_THRESHOLDS,
      nowMs: NOW,
    });
    expect(classified.orphanChildTasks).toEqual([
      { threadId: "p", taskId: "turn-item-1", childThreadId: "kid", childStatus: "completed", childAgeSecs: 20 * 60 },
    ]);
  });

  test("bounds the payload", () => {
    const rows = Array.from({ length: 25 }, (_, i) =>
      row(`t${i}`, { pendingBackgroundTasks: Array.from({ length: 14 }, (_, j) => ({ taskId: `bash:${j}` })) }),
    );
    const { chats, chatsOmitted } = fns.buildChatsHealth(rows, rows, [], null, 1000, NOW);
    expect(chats).toHaveLength(20);
    expect(chatsOmitted).toBe(5);
    expect(chats[0]!.tasks).toHaveLength(10);
  });

  test("VM-wide top processes by CPU delta, and the sample keyed by pid and start time", () => {
    const a = proc(1, "bun", { start: 10, cpu: 100, state: "D" });
    const b = proc(1, "node", { start: 10, cpu: 500 });
    const c = proc(1, "tsc", { start: 10, cpu: 50 });
    const d = proc(1, "sh", { start: 10, cpu: 1 });
    const prev = prevSample([[a, 40], [b, 1], [c, 20], [d, 0]]);
    expect(fns.topProcesses([a, b, c, d], prev, 1000, 3).map((t) => [t.comm, t.cpuSecs])).toEqual([["bun", 40], ["tsc", 20], ["node", 1]]);
    // No previous sample: rank by total CPU, deltas unknown
    expect(fns.topProcesses([a, b, c, d], null, 1000, 2).map((t) => [t.comm, t.cpuSecs])).toEqual([["node", null], ["bun", null]]);

    const sample = fns.cpuSampleOf([a, b], NOW);
    expect(sample.atMs).toBe(NOW);
    expect(sample.byKey.get(`${a.pid}:${a.startTicks}`)).toBe(a.cpuTicks);
    // A reused pid (new start time) is a new process: its whole CPU is in the window
    const reused = { ...a, startTicks: a.startTicks + 1, cpuTicks: 300 };
    expect(fns.topProcesses([reused], sample, 1000, 1)[0]!.cpuSecs).toBe(3);
  });
});

describe("watchdog heartbeat with health", () => {
  type Sent = Array<Record<string, unknown>>;
  const load = (collectHealth: (shell: unknown, now: number) => Promise<unknown>) => {
    const sent: Sent = [];
    const fn = loadWatchdogDeclarations<{
      maybeSendHeartbeat: (now: number, shell: Record<string, unknown> | null) => unknown;
      settled: () => Promise<void>;
    }>(["withTimeout", "maybeSendHeartbeat"], {
      HEARTBEAT_EVERY_MS: 60_000,
      HEALTH_TIMEOUT_MS: 30,
      lastHeartbeatAt: 0,
      healthCollection: null,
      lastSend: null,
      cpuLoad: 0.42,
      collectHealth,
      logThrottled: () => {},
      notifySentinel: async (event: string, detail: Record<string, unknown>) => {
        sent.push({ event, ...detail });
        return true;
      },
    });
    return { ...fn, sent };
  };
  const shell = { activeTopLevelCount: 1, liveAgentCount: 2 };
  const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  test("sends health with the counts, fire-and-forget, at most once per HEARTBEAT_EVERY_MS", async () => {
    const hb = load(async () => ({ v: 1, vm: { cpus: 8 } }));
    expect(hb.maybeSendHeartbeat(100_000, shell)).toBeUndefined();
    expect(hb.sent).toHaveLength(0);
    await flush();
    expect(hb.sent).toEqual([{ event: "heartbeat", activeThreads: 1, liveAgents: 2, cpuLoad: 0.42, health: { v: 1, vm: { cpus: 8 } } }]);
    hb.maybeSendHeartbeat(159_999, shell);
    await flush();
    expect(hb.sent).toHaveLength(1);
  });

  test("the shell-failure path still sends a heartbeat, marked shellUnavailable", async () => {
    const hb = load(async (s) => ({ v: 1, top: s === null ? [{ comm: "bun" }] : [] }));
    hb.maybeSendHeartbeat(100_000, null);
    await flush();
    expect(hb.sent).toEqual([{ event: "heartbeat", shellUnavailable: true, cpuLoad: 0.42, health: { v: 1, top: [{ comm: "bun" }] } }]);
  });

  test("a failing or hung collection never stops the heartbeat, and a hung one is not started again", async () => {
    const failing = load(async () => {
      throw new Error("EACCES");
    });
    failing.maybeSendHeartbeat(100_000, shell);
    await flush();
    expect(failing.sent).toEqual([{ event: "heartbeat", activeThreads: 1, liveAgents: 2, cpuLoad: 0.42 }]);

    let calls = 0;
    const hung = load(() => {
      calls++;
      return new Promise(() => {});
    });
    hung.maybeSendHeartbeat(100_000, shell);
    await flush(60);
    expect(hung.sent).toHaveLength(1);
    expect(hung.sent[0]!.health).toBeUndefined();
    hung.maybeSendHeartbeat(160_000, shell);
    await flush(5);
    expect(hung.sent).toHaveLength(2);
    expect(calls).toBe(1);
  });

  test("tick sends the heartbeat on both paths without awaiting it, before the shell-failure return", () => {
    const tickStart = WATCHDOG_SCRIPT.indexOf("async function tick()");
    const shellFailure = WATCHDOG_SCRIPT.indexOf("shellFailingSince ??= now;", tickStart);
    const failureReturn = WATCHDOG_SCRIPT.indexOf("return;", shellFailure);
    const failureBeat = WATCHDOG_SCRIPT.indexOf("maybeSendHeartbeat(now, null);", shellFailure);
    expect(failureBeat).toBeGreaterThan(shellFailure);
    expect(failureBeat).toBeLessThan(failureReturn);
    expect(WATCHDOG_SCRIPT.indexOf("maybeSendHeartbeat(now, shell);", failureReturn)).toBeGreaterThan(failureReturn);
    expect(WATCHDOG_SCRIPT).not.toContain("await maybeSendHeartbeat");
    // A sleep gap invalidates the CPU window
    const gap = WATCHDOG_SCRIPT.indexOf("resumed after sleep gap");
    expect(WATCHDOG_SCRIPT.indexOf("procSample = null;", gap)).toBeLessThan(WATCHDOG_SCRIPT.indexOf("lastTickAt = now;", gap));
  });
});

describe.skipIf(process.platform !== "linux")("watchdog reads the real /proc (Linux)", () => {
  test("finds this test process with its cwd, and VM facts", async () => {
    const fns = loadWatchdogDeclarations<{
      readProcs: () => Promise<{ uptimeSecs: number; procs: Proc[] }>;
      readCommandLine: (pid: number, comm: string) => Promise<string>;
      readVmFacts: () => Promise<Record<string, unknown>>;
    }>(
      [
        "CLK_TCK",
        "PAGE_KB",
        "GIB",
        "DEFAULT_DISK_PATH",
        "roundTo",
        "parseProcStat",
        "parsePressure",
        "REDACTIONS",
        "redactCommand",
        "readProcs",
        "readCommandLine",
        "CGROUP_ROOT",
        "readTextOrNull",
        "readHostMemInfo",
        "readCgroupLimits",
        "isContained",
        "effectiveCpuCount",
        "pressurePath",
        "readMemInfo",
        "readLoadAvg",
        "diskStatsFromStatfs",
        "readDiskStats",
        "readHeartbeatDisk",
        "readVmFacts",
      ],
      {
        readFile,
        readdir,
        readlink,
        readFileSync: (await import("node:fs")).readFileSync,
        statfsSync: (await import("node:fs")).statfsSync,
        HOME: process.cwd(),
        autoGrowDiskConfig: null,
        CPU_COUNT: 2,
        // No limit is below these, so this reads /proc even when the tests run in a limited container
        HOST_CPU_COUNT: 0,
        containerLoad: null,
      },
    );
    const { uptimeSecs, procs } = await fns.readProcs();
    expect(uptimeSecs).toBeGreaterThan(0);
    const me = procs.find((p) => p.pid === process.pid)!;
    expect(me.cwd).toBe(process.cwd());
    expect(me.cpuTicks).toBeGreaterThan(0);
    expect((await fns.readCommandLine(process.pid, me.comm)).length).toBeGreaterThan(0);
    const vm = await fns.readVmFacts();
    expect(vm.cpus).toBe(2);
    expect(typeof vm.memAvailPct).toBe("number");
    // Memory PSI comes from /proc/pressure/memory with the same parser as IO; null without PSI
    const { existsSync } = await import("node:fs");
    if (existsSync("/proc/pressure/memory")) {
      expect(vm.memPsi).toMatchObject({ someAvg300: expect.any(Number), fullAvg60: expect.any(Number), fullAvg300: expect.any(Number) });
    } else {
      expect(vm.memPsi).toBeNull();
    }
    // The disk: `/data` where it exists (InstaBox), else the home's, from statfs as `df` shows it
    const disk = vm.disk as { path: string; totalGiB: number; usedGiB: number; availGiB: number; usedPct: number };
    expect(disk.path).toBe(existsSync("/data") ? "/data" : process.cwd());
    for (const key of ["totalGiB", "usedGiB", "availGiB", "usedPct"] as const) expect(typeof disk[key]).toBe("number");
    expect(disk.totalGiB).toBeGreaterThan(0);
    expect(disk.availGiB).toBeLessThanOrEqual(disk.totalGiB);
    expect(disk.usedPct).toBeGreaterThanOrEqual(0);
    expect(disk.usedPct).toBeLessThanOrEqual(100);
  });
});


describe("project workdir fallback and /proc-verified orphan commands", () => {
  test("a row without worktreePath stays no-worktree without a project workdir", () => {
    const fallback = "/home/user/project";
    const agent = proc(1, "claude", { cwd: fallback, start: 10, cpu: 10 });
    const cmd = proc(agent.pid, "bun", { cwd: fallback, start: 80, cpu: 4, state: "D" });
    for (const worktreePath of [null, undefined, ""]) {
      const noPath = row("no-path", { worktreePath });
      for (const options of [undefined, { projectWorkdir: null }, { projectWorkdir: "" }]) {
        const built = fns.buildChatsHealth([noPath], [noPath], [agent, cmd], null, 100, NOW, options);
        expect(built.chats[0]!.commands).toEqual({ unknown: "no-worktree" });
        expect(built.chats[0]!.sharedNonArchivedWorktree).toBe(false);
        expect(built.commandProcesses.size).toBe(0);
      }
    }
    expect(fns.chatWorkdirOf({ worktreePath: null }, null)).toBe("");
    expect(fns.chatWorkdirOf({ worktreePath: null }, fallback)).toBe(fallback);
    expect(fns.chatWorkdirOf({ worktreePath: "/wt" }, fallback)).toBe("/wt");
  });

  test("the T3 server is identified by cmdline and project-root sibling sessions are never a kill tree", async () => {
    const project = "/home/user/project";
    const t3 = proc(1, "node-MainThread", { cwd: project, start: 10 });
    const claude = proc(t3.pid, "claude", { cwd: project, start: 20, cpu: 5 });
    const codex = proc(t3.pid, "codex", { cwd: project, start: 30, cpu: 5 });
    const zsh = proc(t3.pid, "zsh", { cwd: project, start: 40 });
    const procs = [t3, claude, codex, zsh];
    const cmdlineByPid = new Map<number, string | null>([
      [t3.pid, "node /opt/t3/bin/t3 serve"],
      [claude.pid, "node /opt/providers/bin/claude"],
      [codex.pid, "codex"],
      [zsh.pid, "zsh"],
    ]);
    const serverPids = await fns.identifyT3ServerPids(procs, { readCmdline: async (pid) => cmdlineByPid.get(pid) ?? null });
    expect(serverPids.has(t3.pid)).toBe(true);
    const systemPids = fns.pidsWithAncestors(serverPids, new Map(procs.map((p) => [p.pid, p])));
    const options = { projectWorkdir: project, protectedSystemPids: systemPids, cmdlineByPid };

    // A null worktreePath is a root checkout: at the project root two provider sessions are ambiguous, so
    // there is no process mapping and no kill tree. T3 is never a candidate.
    const nullPath = row("null-path", { worktreePath: null });
    const unmapped = fns.buildChatsHealth([nullPath], [nullPath], procs, null, 100, NOW, options);
    expect(unmapped.chats[0]!.commands).toEqual({ unknown: "several-agents" });
    expect(unmapped.commandProcesses.size).toBe(0);

    // Explicitly at the project root, two provider sessions make the agent ambiguous. T3 is not a
    // candidate, and neither provider CLI nor the sibling shell enters the kill process list.
    const explicit = row("explicit-root", { worktreePath: project });
    const shared = fns.buildChatsHealth([explicit], [explicit], procs, null, 100, NOW, options);
    expect(shared.chats[0]!.commands).toEqual({ unknown: "several-agents" });
    expect(shared.commandProcesses.size).toBe(0);

    // With exactly one provider CLI the project-root chat can still map: the server is excluded and
    // the non-provider shell is not counted as an agent candidate.
    const oneProvider = [t3, claude, zsh];
    const oneServerPids = await fns.identifyT3ServerPids(oneProvider, { readCmdline: async (pid) => cmdlineByPid.get(pid) ?? null });
    const oneOptions = {
      ...options,
      protectedSystemPids: fns.pidsWithAncestors(oneServerPids, new Map(oneProvider.map((p) => [p.pid, p]))),
    };
    const one = fns.buildChatsHealth([explicit], [explicit], oneProvider, null, 100, NOW, oneOptions);
    expect(mapped(one.chats[0]!.commands)).toMatchObject({ agentPid: claude.pid, agentComm: "claude", count: 0 });
  });

  test("root-checkout chat (InstaBox): one live chat maps the provider CLI at the project workdir, never T3 or a shell", async () => {
    const project = "/home/user/horizon-stack";
    const t3 = proc(1, "node-MainThread", { cwd: "/home/user", start: 5 });
    const claude = proc(t3.pid, "claude", { cwd: project, start: 100, cpu: 50 });
    const helper = proc(claude.pid, "sh", { cwd: project, start: 100 });
    const build = proc(claude.pid, "bash", { cwd: project, start: 400, cpu: 3 });
    const tsc = proc(build.pid, "node", { cwd: `${project}/packages/app`, start: 401, cpu: 120, state: "D", rssMb: 900 });
    const terminal = proc(t3.pid, "zsh", { cwd: project, start: 50 });
    const procs = [t3, claude, helper, build, tsc, terminal];
    const cmdlineByPid = new Map<number, string | null>([
      [t3.pid, "node /data/home/.t3/runtime/t3 serve"],
      [claude.pid, "claude --print"],
      [terminal.pid, "zsh"],
    ]);
    const serverPids = await fns.identifyT3ServerPids(procs, { readCmdline: async (pid) => cmdlineByPid.get(pid) ?? null });
    const options = {
      projectWorkdir: project,
      protectedSystemPids: fns.pidsWithAncestors(serverPids, new Map(procs.map((p) => [p.pid, p]))),
      cmdlineByPid,
    };
    const chatRow = row("root-chat", { worktreePath: null });
    const built = fns.buildChatsHealth([chatRow], [chatRow], procs, prevSample([[build, 1], [tsc, 30]]), 1000, NOW, options);
    const chat = built.chats[0]!;
    expect(mapped(chat.commands)).toMatchObject({ agentPid: claude.pid, agentComm: "claude", count: 2, dCount: 1, cpuSecs: 31 });
    expect(chat.sharedNonArchivedWorktree).toBe(false);
    expect(built.commandProcesses.get("root-chat")!.map((p) => p.pid).sort()).toEqual([build.pid, tsc.pid].sort());

    // The VM health log sees the commands instead of `cmds=unknown(no-worktree)`
    const health = classifyVmHealth({
      facts: { shellUnavailable: false, windowSecs: 60, vm: { cpus: 4, load1PerCpu: 1, memAvailPct: 35, io: null }, chats: [{ ...chat, updatedAgeSecs: 200 * 60 } as never], top: [] },
      receivedAtMs: NOW,
      lastHeartbeatAtMs: NOW,
      checkSilent: false,
      sandbox: { size: "large", canUpsize: false },
      thresholds: DEFAULT_VM_HEALTH_THRESHOLDS,
      nowMs: NOW,
    });
    expect(health.chats[0]!.class).toBe("long-command");

    // And the runaway killer gets a provider-CLI agent and its command tree, never T3, the shell or the agent
    const { DEFAULT_AUTO_KILL_RUNAWAY, createRunawayKillState, evaluateRunawayKill } = await import("./watchdog-runaway.ts");
    const runawayChat = {
      threadId: "root-chat",
      row: { ...chatRow, updatedAt: minsAgo(30) },
      updatedAgeSecs: 30 * 60,
      itemCount: chat.itemCount,
      blockedOnThreadWait: false,
      tasks: [],
      commands: chat.commands as { agentPid: number; agentComm: string; count: number; dCount: number; cpuSecs: number },
      agentCmdline: cmdlineByPid.get(claude.pid) ?? null,
      sharedNonArchivedWorktree: chat.sharedNonArchivedWorktree,
      processes: built.commandProcesses.get("root-chat")!,
    };
    const cfg = { ...DEFAULT_AUTO_KILL_RUNAWAY, confirmScans: 1 };
    const vm = { ioSomeAvg300: 5, memAvailPct: 35, memFullAvg300: 91.3, load1PerCpu: 1 };
    const kill = evaluateRunawayKill(cfg, createRunawayKillState(), { nowMs: NOW, canUpsize: false, selfPid: 9999, protectedPids: [t3.pid], vm, chats: [runawayChat] });
    expect(kill.action?.agentPid).toBe(claude.pid);
    expect(kill.action?.pids.map((p) => p.pid)).toEqual([tsc.pid, build.pid]);
  });

  test("root-checkout chats: several live ones at the project workdir are shared-worktree; explicit worktrees still map", () => {
    const project = "/home/user/horizon-stack";
    const wt = `${WT}/t3-explicit`;
    const rootAgent = proc(1, "claude", { cwd: project, start: 10 });
    const wtAgent = proc(1, "codex", { cwd: wt, start: 20 });
    const procs = [rootAgent, proc(rootAgent.pid, "bun", { cwd: project, start: 200 }), wtAgent];
    const options = { projectWorkdir: project };

    const a = row("root-a", { worktreePath: null });
    const b = row("root-b", { worktreePath: null });
    const explicit = row("explicit", { worktreePath: wt });
    const built = fns.buildChatsHealth([a, b, explicit], [a, b, explicit], procs, null, 1000, NOW, options);
    expect(built.chats.map((c) => [c.threadId, "unknown" in c.commands ? c.commands.unknown : (c.commands as { agentPid: number }).agentPid])).toEqual([
      ["root-a", "shared-worktree"],
      ["root-b", "shared-worktree"],
      ["explicit", wtAgent.pid],
    ]);
    expect(built.commandProcesses.has("root-a")).toBe(false);
    expect(built.commandProcesses.has("root-b")).toBe(false);

    // A root checkout and a chat whose explicit worktree is the project root share that path too
    const atRoot = row("at-root", { worktreePath: project });
    const sharedRoot = fns.buildChatsHealth([a, atRoot], [a, atRoot], procs, null, 1000, NOW, options);
    expect(sharedRoot.chats.map((c) => c.commands)).toEqual([{ unknown: "shared-worktree" }, { unknown: "shared-worktree" }]);

    // One live root checkout with a non-archived (idle) root-checkout sibling maps, but vetoes runaway kills
    // like any shared worktree; archived or deleted siblings do not
    const idle = row("idle", { worktreePath: null, status: "completed", activityRunStatus: null });
    const archived = row("archived", { worktreePath: null, archivedAt: minsAgo(5) });
    const withIdle = fns.buildChatsHealth([a], [a, idle], procs, null, 1000, NOW, options).chats[0]!;
    expect(mapped(withIdle.commands)).toMatchObject({ agentPid: rootAgent.pid });
    expect(withIdle.sharedNonArchivedWorktree).toBe(true);
    expect(fns.buildChatsHealth([a], [a, archived], procs, null, 1000, NOW, options).chats[0]!.sharedNonArchivedWorktree).toBe(false);
  });

  test("agent cmdlines are prefetched at the project workdir for a single root-checkout chat only", async () => {
    // This test process is the candidate: its real /proc cmdline is read
    const me = proc(1, "bun", { cwd: process.cwd(), start: 1, pid: process.pid });
    const root = row("root", { worktreePath: null });
    const read = (rows: Array<Record<string, unknown>>, projectWorkdir: string | null, protectedPids = new Set<number>()) =>
      fns.readAgentCandidateCmdlines(rows, [me], protectedPids, null, projectWorkdir);

    const single = await read([root], process.cwd());
    expect([...single.keys()]).toEqual([process.pid]);
    expect(single.get(process.pid)).toContain("bun");
    expect((await read([root, row("root-2", { worktreePath: null })], process.cwd())).size).toBe(0);
    expect((await read([root], null)).size).toBe(0);
    expect((await read([root], process.cwd(), new Set([process.pid]))).size).toBe(0);
    // Explicit worktrees are unchanged, and a path two live chats share is not read either
    const explicit = row("explicit", { worktreePath: process.cwd() });
    expect((await read([explicit], null)).size).toBe(1);
    expect((await read([explicit, row("explicit-2", { worktreePath: process.cwd() })], null)).size).toBe(0);
    // collectHealth gives both the prefetch and buildChatsHealth the configured project workdir
    expect(WATCHDOG_SCRIPT).toContain("readAgentCandidateCmdlines(shell.liveRows, procs, systemPids, pathCanonicalizer, config.projectWorkdir || null)");
    expect(WATCHDOG_SCRIPT).toContain("projectWorkdir: config.projectWorkdir || null,");
  });

  test("symlinked worktree paths match canonical /proc cwd values", async () => {
    const base = mkdtempSync(join(tmpdir(), "t3-watchdog-link-"));
    try {
      const target = join(base, "target");
      const link = join(base, "link");
      mkdirSync(target);
      symlinkSync(target, link);
      const agent = proc(1, "claude", { cwd: target, start: 10, cpu: 2 });
      expect(realpathSync(link)).toBe(target);
      const pathCanonicalizer = fns.createPathCanonicalizer(homedir());
      await pathCanonicalizer.prime([link, target]);
      const built = fns.buildChatsHealth([row("linked", { worktreePath: link })], [], [agent], null, 100, NOW, { pathCanonicalizer });
      expect(mapped(built.chats[0]!.commands)).toMatchObject({ agentPid: agent.pid, agentComm: "claude" });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("orphan verification rejects a +2s background descendant and a reparented child in a subdirectory", () => {
    const wt = `${WT}/t3-orphan-facts`;
    const terminal = row("done", {
      status: "completed",
      activeRunId: null,
      activityRunStatus: null,
      worktreePath: wt,
      updatedAt: minsAgo(10),
      pendingBackgroundTasks: [{ taskId: "exec:0#1", kind: "command" }],
    });
    const scanTwice = (chat: Record<string, unknown>) => {
      let state = fns.createOrphanCommandScanState();
      state = fns.updateOrphanCommandScan(state, { liveRows: [terminal], threads: [terminal], chats: [chat], nowMs: NOW });
      state = fns.updateOrphanCommandScan(state, { liveRows: [terminal], threads: [terminal], chats: [chat], nowMs: NOW + 60_000 });
      return state;
    };

    const agent = proc(1, "claude", { cwd: wt, start: 100 });
    const earlyCommand = proc(agent.pid, "bash", { cwd: wt, start: 102 });
    const early = fns.buildChatsHealth([terminal], [terminal], [agent, earlyCommand], null, 1000, NOW).chats[0]!;
    expect(mapped(early.commands).count).toBe(0);
    expect(early.totalDescendants).toBe(1);
    expect(scanTwice(early).verified.size).toBe(0);

    const childInSubdir = proc(1, "bash", { cwd: `${wt}/subdir`, start: 102 });
    const reparented = fns.buildChatsHealth([terminal], [terminal], [childInSubdir], null, 1000, NOW).chats[0]!;
    expect(mapped(reparented.commands).agentPid).toBeNull();
    expect(reparented.anyProcUnderPath).toBe(true);
    expect(scanTwice(reparented).verified.size).toBe(0);
  });

  test("a terminal completed row with only leaked command tasks and zero /proc commands verifies after two scans", () => {
    const done = row("done", {
      status: "completed",
      activeRunId: null,
      activityRunStatus: null,
      updatedAt: minsAgo(10),
      pendingBackgroundTasks: [{ taskId: "exec:0#1", kind: "command" }],
    });
    const fact = { threadId: "done", updatedAgeSecs: 600, commands: { count: 0, agentPid: null }, totalDescendants: null, anyProcUnderPath: false };
    let state = fns.createOrphanCommandScanState();
    state = fns.updateOrphanCommandScan(state, { liveRows: [done], threads: [done], chats: [fact], nowMs: NOW });
    expect(state.verified.has("done")).toBe(false);
    state = fns.updateOrphanCommandScan(state, { liveRows: [done], threads: [done], chats: [fact], nowMs: NOW + 60_000 });
    expect(state.verified.has("done")).toBe(true);

    // A command still visible in /proc, an unknown mapping, live work, or a fresh update never verifies.
    for (const [chatPatch, rowPatch] of [
      [{ commands: { count: 1, agentPid: null } }, {}],
      [{ commands: { unknown: "shared-worktree" } }, {}],
      [{}, { pendingBackgroundTasks: [{ taskId: "turn:1", childThreadId: "missing" }] }],
      [{}, { status: "running", activeRunId: "run" }],
      [{ updatedAgeSecs: 299 }, {}],
    ] as Array<[Record<string, unknown>, Record<string, unknown>]>) {
      const r = { ...done, ...rowPatch };
      const chat = { ...fact, ...chatPatch };
      let s = fns.createOrphanCommandScanState();
      s = fns.updateOrphanCommandScan(s, { liveRows: [r], threads: [r], chats: [chat], nowMs: NOW });
      s = fns.updateOrphanCommandScan(s, { liveRows: [r], threads: [r], chats: [chat], nowMs: NOW + 60_000 });
      expect(s.verified.size).toBe(0);
    }
  });

  test("retired lazy-home cwds map onto the live home, subdirectories count, and unknown retired mounts fail safe", () => {
    const home = "/home/user";
    const wt = `${home}/t3-boat-sentinel`;
    const retiredWt = `/var/lib/ascii-lazy/retired/home/t3-boat-sentinel`;
    const terminal = row("done", {
      status: "completed",
      activeRunId: null,
      activityRunStatus: null,
      worktreePath: wt,
      updatedAt: minsAgo(10),
      pendingBackgroundTasks: [{ taskId: "exec:0#1", kind: "command" }],
    });
    const scanTwice = (chat: Record<string, unknown>) => {
      let state = fns.createOrphanCommandScanState();
      state = fns.updateOrphanCommandScan(state, { liveRows: [terminal], threads: [terminal], chats: [chat], nowMs: NOW });
      state = fns.updateOrphanCommandScan(state, { liveRows: [terminal], threads: [terminal], chats: [chat], nowMs: NOW + 60_000 });
      return state;
    };

    expect(fns.normalizeRetiredHomePath(retiredWt, home)).toBe(wt);
    expect(fns.normalizeRetiredHomePath(`${retiredWt}/subdir`, home)).toBe(`${wt}/subdir`);
    const agent = proc(1, "claude", { cwd: retiredWt, start: 100 });
    const mappedRetired = fns.buildChatsHealth([terminal], [terminal], [agent], null, 1000, NOW, { homeDir: home }).chats[0]!;
    expect(mapped(mappedRetired.commands).agentPid).toBe(agent.pid);
    expect(mappedRetired.hasUnmappedRetiredMountProc).toBe(false);

    const daemonInSubdir = proc(1, "bun", { cwd: `${retiredWt}/subdir`, start: 200 });
    const subdirOnly = fns.buildChatsHealth([terminal], [terminal], [daemonInSubdir], null, 1000, NOW, { homeDir: home }).chats[0]!;
    expect(mapped(subdirOnly.commands).agentPid).toBeNull();
    expect(subdirOnly.anyProcUnderPath).toBe(true);
    expect(subdirOnly.hasUnmappedRetiredMountProc).toBe(false);
    expect(scanTwice(subdirOnly).verified.size).toBe(0);

    const unmappedProc = proc(1, "bun", { cwd: "/var/lib/ascii-lazy/retired/unknown-home/t3-boat-sentinel", start: 300 });
    const unmapped = fns.buildChatsHealth([terminal], [terminal], [unmappedProc], null, 1000, NOW, { homeDir: home }).chats[0]!;
    expect(mapped(unmapped.commands).agentPid).toBeNull();
    expect(unmapped.anyProcUnderPath).toBe(false);
    expect(unmapped.hasUnmappedRetiredMountProc).toBe(true);
    expect(scanTwice(unmapped).verified.size).toBe(0);

    const dynamicPrefix = "/mnt/boat-instance/retired/home";
    const mountinfo = `31 23 0:30 / ${dynamicPrefix} rw,relatime shared:12 - fuse.ascii lazy rw\n`;
    expect(fns.retiredHomePrefixesFromMountinfo(mountinfo)).toContain(dynamicPrefix);
    expect(fns.normalizeRetiredHomePath(`${dynamicPrefix}/t3-boat-sentinel`, home, [dynamicPrefix])).toBe(wt);
  });

  test("orphan verification rejects non-provider top processes and daemonized work under the worktree", () => {
    const wt = `${WT}/t3-orphan-live-processes`;
    const terminal = row("done", {
      status: "completed",
      activeRunId: null,
      activityRunStatus: null,
      worktreePath: wt,
      updatedAt: minsAgo(10),
      pendingBackgroundTasks: [{ taskId: "exec:0#1", kind: "command" }],
    });
    const scanTwice = (chat: Record<string, unknown>) => {
      let state = fns.createOrphanCommandScanState();
      state = fns.updateOrphanCommandScan(state, { liveRows: [terminal], threads: [terminal], chats: [chat], nowMs: NOW });
      state = fns.updateOrphanCommandScan(state, { liveRows: [terminal], threads: [terminal], chats: [chat], nowMs: NOW + 60_000 });
      return state;
    };
    const build = (procs: Proc[]) => fns.buildChatsHealth([terminal], [terminal], procs, null, 1000, NOW).chats[0]!;

    const reparentedPython = build([proc(1, "python3", { cwd: wt, start: 100 })]);
    expect(mapped(reparentedPython.commands).agentComm).toBe("python3");
    expect(mapped(reparentedPython.commands).agentPid).not.toBeNull();
    expect(scanTwice(reparentedPython).verified.size).toBe(0);

    const idleBash = proc(1, "bash", { cwd: wt, start: 100 });
    const appServer = proc(1, "bun", { cwd: `${wt}/packages/app`, start: 110 });
    const shellPlusServer = build([idleBash, appServer]);
    expect(mapped(shellPlusServer.commands).agentComm).toBe("bash");
    expect(shellPlusServer.otherProcUnderPath).toBe(true);
    expect(scanTwice(shellPlusServer).verified.size).toBe(0);

    const claude = proc(1, "claude", { cwd: wt, start: 100 });
    const daemonizedBun = proc(1, "bun", { cwd: `${wt}/sub`, start: 110 });
    const providerPlusDaemon = build([claude, daemonizedBun]);
    expect(mapped(providerPlusDaemon.commands).agentComm).toBe("claude");
    expect(providerPlusDaemon.totalDescendants).toBe(0);
    expect(providerPlusDaemon.otherProcUnderPath).toBe(true);
    expect(scanTwice(providerPlusDaemon).verified.size).toBe(0);

    const cleanProvider = build([proc(1, "claude", { cwd: wt, start: 100 })]);
    expect(mapped(cleanProvider.commands).agentComm).toBe("claude");
    expect(cleanProvider.totalDescendants).toBe(0);
    expect(cleanProvider.otherProcUnderPath).toBe(false);
    expect(scanTwice(cleanProvider).verified.has("done")).toBe(true);

    const noProcesses = build([]);
    expect(mapped(noProcesses.commands).agentPid).toBeNull();
    expect(noProcesses.anyProcUnderPath).toBe(false);
    expect(scanTwice(noProcesses).verified.has("done")).toBe(true);
  });

  test("a non-archived sibling marks a shared worktree while archived or deleted siblings do not", () => {
    const wt = `${WT}/t3-shared-nonarchived`;
    const live = row("live", { worktreePath: wt });
    const interrupted = row("interrupted", { status: "interrupted", activeRunId: null, activityRunStatus: null, worktreePath: wt });
    const codex = proc(1, "codex", { cwd: wt, start: 100 });
    const shared = fns.buildChatsHealth([live], [live, interrupted], [codex], null, 1000, NOW).chats[0]!;
    expect(shared.sharedNonArchivedWorktree).toBe(true);

    const archived = { ...interrupted, archivedAt: minsAgo(1) };
    const archivedOnly = fns.buildChatsHealth([live], [live, archived], [codex], null, 1000, NOW).chats[0]!;
    expect(archivedOnly.sharedNonArchivedWorktree).toBe(false);
    const deleted = { ...interrupted, deletedAt: minsAgo(1) };
    const deletedOnly = fns.buildChatsHealth([live], [live, deleted], [codex], null, 1000, NOW).chats[0]!;
    expect(deletedOnly.sharedNonArchivedWorktree).toBe(false);
  });

  test("tick gates workingNow on effective live rows and reports ignored orphan threads in idle sleep", () => {
    expect(WATCHDOG_SCRIPT).toContain("const orphanFilter = filterVerifiedOrphans(shell.liveRows, orphanCommandScanState?.verified ?? new Map());");
    expect(WATCHDOG_SCRIPT).toContain("orphanCommandScanState?.scans.delete(threadId);");
    expect(WATCHDOG_SCRIPT).toContain("const workingNow = effectiveLiveRows.length > 0;");
    expect(WATCHDOG_SCRIPT).toContain("let prevEffectiveLiveIds = new Set();");
    expect(WATCHDOG_SCRIPT).toContain("const liveRowIds = new Set(shell.liveRows.map((row) => String(row.id ?? \"\")));");
    expect(WATCHDOG_SCRIPT).toContain("const effectiveLiveIds = new Set(effectiveLiveRows.map((row) => String(row.id ?? \"\")));");
    expect(WATCHDOG_SCRIPT).toContain("const agentWork = agentWorkTransition(prevEffectiveLiveIds, liveRowIds, effectiveLiveIds, shell.waitingOnPersonCount);");
    expect(WATCHDOG_SCRIPT).toContain("prevEffectiveLiveIds = agentWork.nextEffectiveLiveIds;");
    expect(WATCHDOG_SCRIPT).toContain("ignoredOrphanThreads");
    expect(WATCHDOG_SCRIPT.indexOf("updateOrphanCommandScan(orphanCommandScanState")).toBeGreaterThan(-1);
    expect(WATCHDOG_SCRIPT.indexOf("orphanCommandScanState = createOrphanCommandScanState();")).toBeGreaterThan(-1);
  });

  type AgentWorkTransition = (
    prevEffectiveLiveIds: ReadonlySet<string>,
    liveRowIds: ReadonlySet<string>,
    effectiveLiveIds: ReadonlySet<string>,
    waitingOnPersonCount: number,
  ) => { notification: "agent-done" | "needs-input" | null; nextEffectiveLiveIds: ReadonlySet<string> };
  const loadTransition = () => loadWatchdogDeclarations<{ agentWorkTransition: AgentWorkTransition }>(["agentWorkTransition"]).agentWorkTransition;

  test("S1a/S1b: legitimate pending background work prevents an early agent-done until it genuinely finishes", () => {
    const transition = loadTransition();
    let step = transition(new Set(), new Set(), new Set(), 0);
    expect(step.notification).toBeNull();

    step = transition(step.nextEffectiveLiveIds, new Set(["chat-y"]), new Set(["chat-y"]), 0);
    expect(step.notification).toBeNull();
    step = transition(step.nextEffectiveLiveIds, new Set(["chat-y"]), new Set(["chat-y"]), 0);
    expect(step.notification).toBeNull();

    step = transition(step.nextEffectiveLiveIds, new Set(), new Set(), 0);
    expect(step.notification).toBe("agent-done");
  });

  test("S2/S3: a verified orphan does not notify while another chat runs, but does when that chat finishes", () => {
    const transition = loadTransition();
    let step = transition(new Set(["chat-x", "chat-y"]), new Set(["chat-x", "chat-y"]), new Set(["chat-y"]), 0);
    expect(step.notification).toBeNull();
    expect([...step.nextEffectiveLiveIds]).toEqual(["chat-y"]);

    step = transition(step.nextEffectiveLiveIds, new Set(["chat-x"]), new Set(), 0);
    expect(step.notification).toBe("agent-done");
  });

  test("S4: a real chat blocked on a person emits needs-input while a verified orphan remains in liveRows", () => {
    const transition = loadTransition();
    const step = transition(new Set(["chat-y"]), new Set(["chat-x"]), new Set(), 1);
    expect(step.notification).toBe("needs-input");
  });

  test("S5: a verified orphan moving only into ignoredThreadIds emits no late agent-done", () => {
    const transition = loadTransition();
    const step = transition(new Set(["chat-x"]), new Set(["chat-x"]), new Set(), 0);
    expect(step.notification).toBeNull();
  });
});

describe("agent slice MemoryHigh lift", () => {
  type Deps = {
    dir: string | null;
    readText: (path: string) => Promise<string>;
    run: (cmd: string, args: string[]) => Promise<void>;
    log: (...args: unknown[]) => void;
    logThrottled: (key: string, ...args: unknown[]) => void;
  };
  type State = { checkedAt: number; inFlight: boolean; lifts: number };
  const wd = loadWatchdogDeclarations<{
    agentsSliceCgroupDir: (selfCgroup: string | null, uid: number | undefined) => string | null;
    agentsMemoryHighAction: (high: string | null, max: string | null) => string;
    createAgentsMemoryHighState: () => State;
    liftAgentsMemoryHigh: (state: State, nowMs: number, deps: Deps) => Promise<string>;
  }>(["T3_AGENTS_SLICE", "AGENTS_MEMORY_HIGH_CHECK_MS", "agentsSliceCgroupDir", "agentsMemoryHighAction", "createAgentsMemoryHighState", "liftAgentsMemoryHigh"]);
  const SLICE = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.slice/app-t3code-agents.slice";

  /** A fake slice: values as the kernel prints them (newline-terminated); `set-property` writes memory.high. */
  function fakeSlice(files: Record<string, string | null>, opts: { runError?: string } = {}) {
    const runs: Array<[string, string[]]> = [];
    const logs: string[] = [];
    const throttled: string[] = [];
    const reads: string[] = [];
    const deps: Deps = {
      dir: SLICE,
      readText: async (path) => {
        reads.push(path);
        const value = files[path.slice(SLICE.length + 1)];
        if (value === null || value === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return value;
      },
      run: async (cmd, args) => {
        runs.push([cmd, args]);
        if (opts.runError) throw new Error(opts.runError);
        files["memory.high"] = "max\n";
      },
      log: (...args) => logs.push(args.join(" ")),
      logThrottled: (key, ...args) => throttled.push(`${key}: ${args.join(" ")}`),
    };
    return { deps, runs, logs, throttled, reads, files };
  }

  test("finds the agent slice from the watchdog's own cgroup, an agent scope's, or the uid", () => {
    expect(wd.agentsSliceCgroupDir("0::/user.slice/user-1000.slice/user@1000.service/app.slice/t3-sentinel-watchdog.service\n", 1000)).toBe(SLICE);
    expect(
      wd.agentsSliceCgroupDir(
        "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-506bd1a4b19b.slice/t3code-claude-c24631fc.scope\n",
        1000,
      ),
    ).toBe(SLICE);
    // cgroup v1 lines, the root cgroup or a container: the uid's user manager
    expect(wd.agentsSliceCgroupDir("12:memory:/\n0::/\n", 1000)).toBe(SLICE);
    expect(wd.agentsSliceCgroupDir("", 1001)).toBe(SLICE.replaceAll("1000", "1001"));
    expect(wd.agentsSliceCgroupDir(null, undefined)).toBeNull();
  });

  test("lifts memory.high only when it is finite under a finite memory.max", () => {
    expect(wd.agentsMemoryHighAction("4174606336\n", "6261907456\n")).toBe("lift");
    expect(wd.agentsMemoryHighAction("max\n", "6261907456\n")).toBe("clear");
    // Without T3's MemoryMax wall nothing protects t3 serve and sshd: never lift then
    expect(wd.agentsMemoryHighAction("4174606336\n", "max\n")).toBe("no-memory-max");
    expect(wd.agentsMemoryHighAction("4174606336\n", "0\n")).toBe("no-memory-max");
    expect(wd.agentsMemoryHighAction("4174606336\n", "lots\n")).toBe("no-memory-max");
    expect(wd.agentsMemoryHighAction("high\n", "6261907456\n")).toBe("unknown");
    expect(wd.agentsMemoryHighAction(null, "6261907456\n")).toBe("missing");
    expect(wd.agentsMemoryHighAction("4174606336\n", null)).toBe("missing");
  });

  test("lifts MemoryHigh at runtime without touching MemoryMax, logs once, and re-lifts when T3 applies it again", async () => {
    const slice = fakeSlice({ "memory.high": "4174606336\n", "memory.max": "6261907456\n" });
    const state = wd.createAgentsMemoryHighState();
    const t0 = 1_000_000;

    expect(await wd.liftAgentsMemoryHigh(state, t0, slice.deps)).toBe("lifted");
    expect(slice.runs).toEqual([["systemctl", ["--user", "set-property", "--runtime", "app-t3code-agents.slice", "MemoryHigh=infinity"]]]);
    expect(slice.logs).toEqual(["lifted app-t3code-agents.slice MemoryHigh=4174606336 (MemoryMax=6261907456 kept)"]);
    expect(slice.files["memory.max"]).toBe("6261907456\n");

    // Rate-limited: no cgroup read at all within the minute
    const readsBefore = slice.reads.length;
    expect(await wd.liftAgentsMemoryHigh(state, t0 + 59_999, slice.deps)).toBe("skipped");
    expect(slice.reads.length).toBe(readsBefore);

    // Once cleared, each minute costs two reads and runs nothing
    expect(await wd.liftAgentsMemoryHigh(state, t0 + 60_000, slice.deps)).toBe("clear");
    expect(slice.runs).toHaveLength(1);

    // T3 applies it again (a restart or a live memory change): lifted again, logged throttled
    slice.files["memory.high"] = "9663676416\n";
    expect(await wd.liftAgentsMemoryHigh(state, t0 + 120_000, slice.deps)).toBe("lifted");
    expect(slice.runs).toHaveLength(2);
    expect(slice.logs).toHaveLength(1);
    expect(slice.throttled).toEqual([
      "agents-memory-high-again: lifted app-t3code-agents.slice MemoryHigh=9663676416 (MemoryMax=6261907456 kept); T3 had applied it again",
    ]);
  });

  test("hosts without systemd, the slice or MemoryMax do nothing and log nothing; a failed lift is retried a minute later", async () => {
    for (const files of [{ "memory.high": null, "memory.max": null }, { "memory.high": "4174606336\n", "memory.max": "max\n" }]) {
      const slice = fakeSlice(files);
      const state = wd.createAgentsMemoryHighState();
      expect(["missing", "no-memory-max"]).toContain(await wd.liftAgentsMemoryHigh(state, 1, slice.deps));
      expect(slice.runs).toEqual([]);
      expect([...slice.logs, ...slice.throttled]).toEqual([]);
    }
    const noDir = fakeSlice({});
    expect(await wd.liftAgentsMemoryHigh(wd.createAgentsMemoryHighState(), 1, { ...noDir.deps, dir: null })).toBe("missing");
    expect(noDir.reads).toEqual([]);

    const failing = fakeSlice({ "memory.high": "4174606336\n", "memory.max": "6261907456\n" }, { runError: "Failed to connect to bus" });
    const state = wd.createAgentsMemoryHighState();
    expect(await wd.liftAgentsMemoryHigh(state, 1_000, failing.deps)).toBe("failed");
    expect(failing.throttled).toEqual(["agents-memory-high: could not lift app-t3code-agents.slice MemoryHigh: Failed to connect to bus"]);
    expect(state.inFlight).toBe(false);
    expect(await wd.liftAgentsMemoryHigh(state, 61_000, failing.deps)).toBe("failed");
    expect(failing.runs).toHaveLength(2);
  });

  test("a check still in flight is never started twice", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slice = fakeSlice({ "memory.high": "4174606336\n", "memory.max": "6261907456\n" });
    const slowRead = slice.deps.readText;
    slice.deps.readText = async (path) => {
      await gate;
      return slowRead(path);
    };
    const state = wd.createAgentsMemoryHighState();
    const first = wd.liftAgentsMemoryHigh(state, 1_000, slice.deps);
    state.checkedAt = 0; // even past the rate limit
    expect(await wd.liftAgentsMemoryHigh(state, 120_000, slice.deps)).toBe("skipped");
    release();
    expect(await first).toBe("lifted");
    expect(slice.runs).toHaveLength(1);
  });

  test("tick starts the check first, never awaits it, and no set-property call names MemoryMax", () => {
    const tickStart = WATCHDOG_SCRIPT.indexOf("async function tick()");
    const lift = WATCHDOG_SCRIPT.indexOf("maybeLiftAgentsMemoryHigh(now);", tickStart);
    expect(lift).toBeGreaterThan(WATCHDOG_SCRIPT.indexOf("lastTickAt = now;", tickStart));
    expect(lift).toBeLessThan(WATCHDOG_SCRIPT.indexOf("await checkOverload(now);", tickStart));
    expect(WATCHDOG_SCRIPT).not.toContain("await maybeLiftAgentsMemoryHigh");
    expect(WATCHDOG_SCRIPT).not.toMatch(/set-property[^\n]*MemoryMax/);
    expect(WATCHDOG_SCRIPT).toContain('agentsSliceCgroupDir(selfCgroup, process.getuid?.())');
  });
});

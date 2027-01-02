import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResumeRejectedError, type BoatExecResult, type BoatSandbox, type ResumeResult } from "./boat.ts";
import { loadConfig, resolveAutoUpsizeConfig, type ResolvedAutoKillRunawayConfig, type SentinelConfig } from "./config.ts";
import { createSentinelServer, type SentinelServerHandle } from "./index.ts";
import { InstaBoxProvider } from "./providers/instabox.ts";
import { StateStore, type HubSandboxRecord } from "./state.ts";
import type { ResizeDiskResult, SandboxProvider } from "./providers/types.ts";
import { loadWatchdogDeclarations } from "./testing/watchdog-script.ts";
import { evaluateWatchdogOverload } from "./watchdog-overload.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(prefix = "t3-auto-upsize-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeConfig(stateDir: string, patch?: (cfg: SentinelConfig) => void): SentinelConfig {
  const cfg: SentinelConfig = {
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
      autoUpsize: { to: "xlarge", sustainSecs: 5 },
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
  patch?.(cfg);
  return cfg;
}

function yamlConfig(extraBoat = "", extraProject = ""): string {
  return `
domain: example.com
controlSecret: test-secret-0123456789abcdef
listenPort: 0
stateDir: ./data
hub:
  host: boat.example.com
  label: Boat
  maxSandboxes: 2
t3:
  version: latest
  channel: stable
  autoUpdateOnWake: false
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
${extraBoat}
wakePolicy: manual
slots: []
projects:
  my-app:
    snapshot: env-my-app
    workdir: /home/user/my-app
${extraProject}
`;
}

function loadYaml(extraBoat = "", extraProject = ""): SentinelConfig {
  const dir = tempDir("t3-auto-upsize-config-");
  const file = join(dir, "sentinel.yaml");
  writeFileSync(file, yamlConfig(extraBoat, extraProject));
  return loadConfig(file);
}

describe("autoUpsize config", () => {
  test("resolveAutoUpsizeConfig applies defaults, global values, per-repo overrides, and per-repo false", () => {
    const dir = tempDir();
    const cfg = makeConfig(dir, (c) => {
      c.boat.autoUpsize = {
        to: "xlarge",
        minAvailableMemPct: 12,
        minLoadPerCpu: 1.5,
        sustainSecs: 30,
        onOomKill: false,
        autoContinue: false,
      };
    });
    expect(resolveAutoUpsizeConfig(cfg)).toEqual({
      to: "xlarge",
      minAvailableMemPct: 12,
      minLoadPerCpu: 1.5,
      highLoadPerCpu: 3,
      sustainSecs: 30,
      onOomKill: false,
      minMemPressureFullPct: 50,
      autoContinue: false,
    });

    const project = { ...cfg.projects["my-app"], autoUpsize: { to: "xxlarge", sustainSecs: 45 } };
    expect(resolveAutoUpsizeConfig(cfg, project)).toEqual({
      to: "xxlarge",
      minAvailableMemPct: 15,
      minLoadPerCpu: 2,
      highLoadPerCpu: 3,
      sustainSecs: 45,
      onOomKill: true,
      minMemPressureFullPct: 50,
      autoContinue: true,
    });
    expect(
      resolveAutoUpsizeConfig(cfg, { ...cfg.projects["my-app"], autoUpsize: { to: "xxlarge", minLoadPerCpu: 4 } }),
    ).toMatchObject({ minLoadPerCpu: 4, highLoadPerCpu: 4 });
    expect(
      resolveAutoUpsizeConfig(cfg, { ...cfg.projects["my-app"], autoUpsize: { to: "xxlarge", highLoadPerCpu: 0 } }),
    ).toMatchObject({ minLoadPerCpu: 2, highLoadPerCpu: 0 });
    expect(
      resolveAutoUpsizeConfig(cfg, { ...cfg.projects["my-app"], autoUpsize: { to: "xxlarge", minMemPressureFullPct: 0 } }),
    ).toMatchObject({ minMemPressureFullPct: 0 });
    expect(resolveAutoUpsizeConfig(cfg, { ...cfg.projects["my-app"], autoUpsize: false })).toBeNull();

    cfg.boat.autoUpsize = undefined;
    expect(resolveAutoUpsizeConfig(cfg, project)).toEqual({
      to: "xxlarge",
      minAvailableMemPct: 15,
      minLoadPerCpu: 2,
      highLoadPerCpu: 3,
      sustainSecs: 45,
      onOomKill: true,
      minMemPressureFullPct: 50,
      autoContinue: true,
    });
  });

  test("loadConfig accepts global and per-project autoUpsize and rejects invalid values", () => {
    const good = loadYaml(
      `  autoUpsize:\n    to: xlarge\n    minAvailableMemPct: 20\n    minLoadPerCpu: 1.25\n    highLoadPerCpu: 2.5\n    sustainSecs: 10\n    onOomKill: false\n    autoContinue: false`,
      `    autoUpsize:\n      to: xxlarge\n      highLoadPerCpu: 0\n      sustainSecs: 15\n      minMemPressureFullPct: 0`,
    );
    expect(good.boat.autoUpsize).toMatchObject({ to: "xlarge", minAvailableMemPct: 20, highLoadPerCpu: 2.5, sustainSecs: 10 });
    expect(good.projects["my-app"].autoUpsize).toMatchObject({ to: "xxlarge", highLoadPerCpu: 0, sustainSecs: 15 });
    expect(resolveAutoUpsizeConfig(good, good.projects["my-app"])).toMatchObject({
      to: "xxlarge",
      highLoadPerCpu: 0,
      sustainSecs: 15,
      minMemPressureFullPct: 0,
    });
    expect(resolveAutoUpsizeConfig(good)).toMatchObject({ minMemPressureFullPct: 50 });

    const invalidGlobalValues = [
      `  autoUpsize:\n    to: ""`,
      `  autoUpsize:\n    to: xlarge\n    minAvailableMemPct: 0`,
      `  autoUpsize:\n    to: xlarge\n    minAvailableMemPct: 100`,
      `  autoUpsize:\n    to: xlarge\n    minLoadPerCpu: 0`,
      `  autoUpsize:\n    to: xlarge\n    highLoadPerCpu: -1`,
      `  autoUpsize:\n    to: xlarge\n    sustainSecs: 4`,
      `  autoUpsize:\n    to: xlarge\n    minMemPressureFullPct: -1`,
      `  autoUpsize:\n    to: xlarge\n    minMemPressureFullPct: 101`,
      `  autoUpsize:\n    to: xlarge\n    minMemPressureFullPct: "50"`,
    ];
    for (const extra of invalidGlobalValues) {
      expect(() => loadYaml(extra)).toThrow(/autoUpsize/);
    }
    expect(() => loadYaml("", `    autoUpsize:\n      sustainSecs: 10`)).toThrow(/projects\.my-app\.autoUpsize\.to/);
    expect(() => loadYaml("", `    autoUpsize: true`)).toThrow(/projects\.my-app\.autoUpsize/);
  });
});

describe("watchdog overload evaluator", () => {
  const cfg = { minAvailableMemPct: 15, minLoadPerCpu: 2, sustainSecs: 10, onOomKill: true };
  const input = (patch: Record<string, unknown> = {}) => ({
    now: 100_000,
    cpus: 4,
    memTotalKb: 16 * 1024 * 1024,
    memAvailableKb: 1024 * 1024,
    load1: 8,
    oomKill: 7,
    baselineOomKill: 7,
    shellFailingSince: null,
    overloadedSince: null,
    ...patch,
  });

  test("OOM kill delta triggers immediately, while the startup baseline does not", () => {
    const baseline = evaluateWatchdogOverload(cfg, input({ baselineOomKill: null }));
    expect(baseline.baselineOomKill).toBe(7);
    expect(baseline.trigger).toBeNull();

    const triggered = evaluateWatchdogOverload(cfg, input({ oomKill: 9, baselineOomKill: 7 }));
    expect(triggered.trigger?.reason).toBe("oom-kill");
    expect(triggered.trigger?.detail).toMatchObject({ reason: "oom-kill", oomKillsDelta: 2, memAvailPct: 6.25, cpus: 4, load1: 8 });
    expect(evaluateWatchdogOverload({ ...cfg, onOomKill: false }, input({ oomKill: 9 })).trigger).toBeNull();
  });

  test("sustained memory pressure with high load triggers only after sustainSecs", () => {
    const first = evaluateWatchdogOverload(cfg, input({ overloadedSince: null }));
    expect(first.pressure).toBe(true);
    expect(first.overloadedSince).toBe(100_000);
    expect(first.trigger).toBeNull();

    const early = evaluateWatchdogOverload(cfg, input({ now: 109_999, overloadedSince: first.overloadedSince }));
    expect(early.trigger).toBeNull();
    const due = evaluateWatchdogOverload(cfg, input({ now: 110_000, overloadedSince: first.overloadedSince }));
    expect(due.trigger?.reason).toBe("sustained-pressure");
    expect(due.trigger?.detail).toMatchObject({ sustainedSecs: 10, memAvailMb: 1024, load1: 8, cpus: 4 });
  });

  test("low memory plus an unresponsive shell qualifies even without high load; recovery resets the timer", () => {
    const failing = evaluateWatchdogOverload(cfg, input({ load1: 0.2, shellFailingSince: 90_000, overloadedSince: 95_000, now: 105_000 }));
    expect(failing.trigger?.reason).toBe("shell-unresponsive-low-mem");

    const quiet = evaluateWatchdogOverload(cfg, input({ memAvailableKb: 12 * 1024 * 1024, overloadedSince: 90_000 }));
    expect(quiet.pressure).toBe(false);
    expect(quiet.overloadedSince).toBeNull();
    expect(evaluateWatchdogOverload(cfg, input({ memTotalKb: null, memAvailableKb: null })).pressure).toBe(false);
  });

  test("sustained high CPU/IO load triggers even with plenty of free RAM unless highLoadPerCpu is 0", () => {
    const highLoadInput = (patch: Record<string, unknown> = {}) =>
      input({
        cpus: 8,
        memTotalKb: 16 * 1024 * 1024,
        memAvailableKb: 12 * 1024 * 1024,
        load1: 24,
        ...patch,
      });

    const first = evaluateWatchdogOverload(cfg, highLoadInput({ overloadedSince: null }));
    expect(first.pressure).toBe(true);
    expect(first.overloadedSince).toBe(100_000);
    expect(first.trigger).toBeNull();

    const early = evaluateWatchdogOverload(cfg, highLoadInput({ now: 109_999, overloadedSince: first.overloadedSince }));
    expect(early.trigger).toBeNull();

    const due = evaluateWatchdogOverload(cfg, highLoadInput({ now: 110_000, overloadedSince: first.overloadedSince }));
    expect(due.trigger?.reason).toBe("sustained-high-load");
    expect(due.trigger?.detail).toMatchObject({
      reason: "sustained-high-load",
      sustainedSecs: 10,
      memAvailPct: 75,
      load1: 24,
      cpus: 8,
    });

    // An unresponsive shell under high load with plentiful RAM still reports sustained-high-load (not low-mem).
    const withFailingShell = evaluateWatchdogOverload(
      cfg,
      highLoadInput({ now: 110_000, overloadedSince: first.overloadedSince, shellFailingSince: 95_000 }),
    );
    expect(withFailingShell.trigger?.reason).toBe("sustained-high-load");

    // Load dipping below highLoadPerCpu resets the timer when memory is healthy.
    const cooled = evaluateWatchdogOverload(cfg, highLoadInput({ load1: 16, overloadedSince: first.overloadedSince }));
    expect(cooled.pressure).toBe(false);
    expect(cooled.overloadedSince).toBeNull();

    // Setting highLoadPerCpu: 0 disables standalone load-only triggering.
    const disabled = evaluateWatchdogOverload({ ...cfg, highLoadPerCpu: 0 }, highLoadInput({ load1: 40 }));
    expect(disabled.pressure).toBe(false);
    expect(disabled.trigger).toBeNull();
  });

  test("sustained memory PSI full triggers while MemAvailable still looks healthy, unless disabled", () => {
    // The 2026-12-16 freeze: swap full and the agent slice throttled at MemoryHigh, 35 % of RAM "available"
    const thrashing = (patch: Record<string, unknown> = {}) =>
      input({ memAvailableKb: 0.35 * 16 * 1024 * 1024, load1: 2, memFullAvg60: 92.4, memFullAvg300: 88.1, ...patch });
    const first = evaluateWatchdogOverload(cfg, thrashing({ overloadedSince: null }));
    expect(first.pressure).toBe(true);
    expect(first.overloadedSince).toBe(100_000);
    expect(first.trigger).toBeNull();

    const due = evaluateWatchdogOverload(cfg, thrashing({ now: 110_000, overloadedSince: first.overloadedSince }));
    expect(due.trigger?.reason).toBe("sustained-memory-pressure");
    expect(due.trigger?.detail).toMatchObject({
      reason: "sustained-memory-pressure",
      sustainedSecs: 10,
      memAvailPct: 35,
      memFullAvg60: 92.4,
      memFullAvg300: 88.1,
      load1: 2,
      cpus: 4,
    });

    // Default threshold 50; below it, absent PSI, or 0 disables the rule
    expect(evaluateWatchdogOverload(cfg, thrashing({ memFullAvg60: 49.9 })).pressure).toBe(false);
    expect(evaluateWatchdogOverload(cfg, thrashing({ memFullAvg60: 50 })).pressure).toBe(true);
    expect(evaluateWatchdogOverload(cfg, thrashing({ memFullAvg60: null, memFullAvg300: null })).pressure).toBe(false);
    expect(evaluateWatchdogOverload(cfg, thrashing({ memFullAvg60: undefined })).pressure).toBe(false);
    expect(evaluateWatchdogOverload({ ...cfg, minMemPressureFullPct: 0 }, thrashing({ memFullAvg60: 99 })).pressure).toBe(false);
    expect(evaluateWatchdogOverload({ ...cfg, minMemPressureFullPct: 90 }, thrashing({ memFullAvg60: 89 })).pressure).toBe(false);

    // Low memory with load keeps its own reason; memory pressure outranks plain high load
    const lowMem = evaluateWatchdogOverload(cfg, input({ now: 110_000, overloadedSince: 100_000, memFullAvg60: 95 }));
    expect(lowMem.trigger?.reason).toBe("sustained-pressure");
    const loaded = evaluateWatchdogOverload(cfg, thrashing({ now: 110_000, overloadedSince: 100_000, load1: 16 }));
    expect(loaded.trigger?.reason).toBe("sustained-memory-pressure");
  });

  test("scripts/watchdog.mjs evaluateOverload agrees with evaluateWatchdogOverload", () => {
    const { evaluateOverload } = loadWatchdogDeclarations<{ evaluateOverload: typeof evaluateWatchdogOverload }>([
      "DEFAULT_MIN_AVAILABLE_MEM_PCT",
      "DEFAULT_MIN_LOAD_PER_CPU",
      "DEFAULT_HIGH_LOAD_PER_CPU",
      "DEFAULT_SUSTAIN_SECS",
      "DEFAULT_MIN_MEM_PRESSURE_FULL_PCT",
      "evaluateOverload",
    ]);
    const configs = [cfg, {}, { ...cfg, minMemPressureFullPct: 0 }, { ...cfg, highLoadPerCpu: 0 }, { ...cfg, onOomKill: false }];
    const inputs = [
      input({ baselineOomKill: null }),
      input({ oomKill: 9 }),
      input({ overloadedSince: null }),
      input({ now: 110_000, overloadedSince: 100_000 }),
      input({ load1: 0.2, shellFailingSince: 90_000, overloadedSince: 95_000, now: 105_000 }),
      input({ memAvailableKb: 12 * 1024 * 1024, load1: 24, cpus: 8, now: 110_000, overloadedSince: 100_000 }),
      input({ memAvailableKb: 6 * 1024 * 1024, load1: 2, memFullAvg60: 92.4, memFullAvg300: 88.1, now: 110_000, overloadedSince: 100_000 }),
      input({ memAvailableKb: 6 * 1024 * 1024, load1: 2, memFullAvg60: 12, memFullAvg300: 3 }),
      input({ memTotalKb: null, memAvailableKb: null, memFullAvg60: null }),
    ];
    for (const config of configs) {
      for (const sample of inputs) {
        expect(evaluateOverload(config, sample)).toEqual(evaluateWatchdogOverload(config, sample));
      }
    }
  });

  test("checkOverload feeds /proc/pressure/memory full avg60/avg300 into the evaluator", () => {
    const script = readFileSync(join(import.meta.dir, "..", "scripts", "watchdog.mjs"), "utf8");
    expect(script).toContain('return parsePressure(readTextOrNull(pressurePath("memory")) ?? "");');
    expect(script).toContain("`/proc/pressure/${kind}`");
    const check = script.slice(script.indexOf("async function checkOverload("), script.indexOf("function waitsOnPerson("));
    expect(check).toContain("const memPsi = readMemoryPressure();");
    expect(check).toContain("memFullAvg60: memPsi?.fullAvg60 ?? null,");
    expect(check).toContain("memFullAvg300: memPsi?.fullAvg300 ?? null,");
  });

  test("scripts/watchdog.mjs stays self-contained and checks overload before the shell-failure return", () => {
    const script = readFileSync(join(import.meta.dir, "..", "scripts", "watchdog.mjs"), "utf8");
    const imports = [...script.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((spec) => spec.startsWith("node:"))).toBe(true);
    expect(script).toContain("/proc/meminfo");
    expect(script).toContain("/proc/loadavg");
    expect(script).toContain("/proc/vmstat");
    expect(script).toContain("baselineOomKill");
    expect(script).toContain("DEFAULT_HIGH_LOAD_PER_CPU");
    expect(script).toContain("sustained-high-load");
    const tickStart = script.indexOf("lastTickAt = now;");
    const firstOverloadCheck = script.indexOf("await checkOverload(now);", tickStart);
    expect(firstOverloadCheck).toBeGreaterThan(tickStart);
    expect(firstOverloadCheck).toBeLessThan(script.indexOf("readDbActivity();", tickStart));
    const shellFailure = script.indexOf("shellFailingSince ??= now;");
    const overloadCheck = script.indexOf("await checkOverload(now);", shellFailure);
    const earlyReturn = script.indexOf("return;", shellFailure);
    expect(shellFailure).toBeGreaterThan(-1);
    expect(overloadCheck).toBeGreaterThan(shellFailure);
    expect(overloadCheck).toBeLessThan(earlyReturn);
  });
});

class MiniBoatClient {
  sandboxes = new Map<string, BoatSandbox>();
  stopped: string[] = [];
  resumed: Array<{ id: string; size: string }> = [];
  execScripts: string[] = [];
  resumeGate: Promise<void> | null = null;
  /** Like Boat: when set, `stop` leaves the VM `stopping` until `info` has been polled this many times. */
  stopPolls = 0;
  /** The transient state `stop` leaves: `stopping` like the CLI, or `archiving` like the REST API. */
  stoppingState: "stopping" | "archiving" = "stopping";
  private stoppingPollsLeft = new Map<string, number>();
  infoCalls = 0;
  /** Resumes refused with `sandbox_stopping`. */
  resumeRefusals = 0;

  constructor(id: string) {
    this.sandboxes.set(id, { id, name: `test-${id}`, state: "running", stoppedAt: null });
  }
  async create(name: string, _size: string, _fromSnapshot?: string): Promise<string> {
    const id = `sb-${this.sandboxes.size + 1}`;
    this.sandboxes.set(id, { id, name, state: "running", stoppedAt: null });
    return id;
  }
  async info(id: string): Promise<BoatSandbox> {
    const sb = this.sandboxes.get(id);
    if (!sb) throw new Error(`sandbox ${id} not found`);
    this.infoCalls++;
    const left = this.stoppingPollsLeft.get(id);
    if ((sb.state === "stopping" || sb.state === "archiving") && left !== undefined) {
      if (left <= 1) {
        this.stoppingPollsLeft.delete(id);
        sb.state = "stopped";
      } else {
        this.stoppingPollsLeft.set(id, left - 1);
      }
    }
    return { ...sb };
  }
  async list(): Promise<BoatSandbox[]> {
    return [...this.sandboxes.values()];
  }
  async resume(id: string, size: string): Promise<ResumeResult> {
    if (this.resumeGate) await this.resumeGate;
    const sb = this.sandboxes.get(id);
    if (!sb) return "data_expired";
    if (sb.state === "stopping" || sb.state === "archiving") {
      this.resumeRefusals++;
      throw new Error(`boat resume failed: {"error":{"code":"sandbox_stopping","message":"sandbox is stopping"}}`);
    }
    this.resumed.push({ id, size });
    sb.state = "running";
    sb.stoppedAt = null;
    return "resumed";
  }
  async stop(id: string): Promise<void> {
    this.stopped.push(id);
    const sb = this.sandboxes.get(id);
    if (sb) {
      sb.state = this.stopPolls > 0 ? this.stoppingState : "stopped";
      if (this.stopPolls > 0) this.stoppingPollsLeft.set(id, this.stopPolls);
      sb.stoppedAt = new Date().toISOString();
    }
  }
  async delete(id: string): Promise<void> {
    this.sandboxes.delete(id);
  }
  async saveSnapshot(): Promise<void> {}
  async namedSnapshots(): Promise<string[]> {
    return ["base-t3", "env-my-app"];
  }
  async hostPublic(id: string): Promise<string> {
    return this.urls.get(id) ?? `http://127.0.0.1:1`;
  }
  urls = new Map<string, string>();
  async exec(_id: string, script: string): Promise<BoatExecResult> {
    this.execScripts.push(script);
    return { exitCode: 0, stdout: "{}", stderr: "" };
  }
  async execOk(id: string, script: string): Promise<string> {
    const res = await this.exec(id, script);
    if (res.exitCode !== 0) throw new Error(res.stderr);
    return res.stdout;
  }
  uploads: Array<{ remotePath: string; content: string | null }> = [];
  async upload(_id: string, localPath: string, remotePath: string): Promise<void> {
    let content: string | null = null;
    try {
      content = readFileSync(localPath, "utf8");
    } catch {}
    this.uploads.push({ remotePath, content });
  }
}

function startFakeVm() {
  const dispatches: Array<Record<string, unknown>> = [];
  /** While set, a `message.dispatch` is answered only once it resolves (the VM is slow to take it). */
  const ctl: { dispatchGate: Promise<void> | null } = { dispatchGate: null };
  /** Every `orchestration.dispatchCommand` type the VM got, in order. */
  const commandTypes: string[] = [];
  const failDispatches = new Set<string>();
  const threads: Array<Record<string, unknown>> = [];
  /** `orchestration.getThreadProjection` answers, by thread id (absent: the generic `{ ok: true }`). */
  const projections = new Map<string, Record<string, unknown>>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return srv.upgrade(req) ? undefined : new Response("upgrade failed", { status: 500 });
      }
      return Response.json({ ok: true });
    },
    websocket: {
      async message(ws, raw) {
        const frame = JSON.parse(String(raw)) as { _tag?: string; id?: string | number; tag?: string; payload?: Record<string, unknown> };
        if (frame._tag === "Ping") {
          ws.send(JSON.stringify({ _tag: "Pong" }));
          return;
        }
        if (frame._tag !== "Request" || !frame.tag) return;
        const id = frame.id!;
        if (frame.tag === "orchestration.dispatchCommand") commandTypes.push(String(frame.payload?.type));
        if (frame.tag === "orchestration.subscribeShell") {
          ws.send(JSON.stringify({
            _tag: "Chunk",
            requestId: id,
            values: [{ kind: "snapshot", snapshot: { schemaVersion: 2, snapshotSequence: 1, projects: [], threads, archivedThreads: [] } }],
          }));
          return;
        }
        if (frame.tag === "subscribeServerConfig") {
          ws.send(JSON.stringify({
            _tag: "Chunk",
            requestId: id,
            values: [{ type: "snapshot", config: { providers: [], settings: {} } }],
          }));
          return;
        }
        if (frame.tag === "subscribeServerLifecycle") {
          ws.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [{ version: 1, sequence: 1, type: "ready", payload: {} }] }));
          return;
        }
        if (frame.tag === "orchestration.getThreadProjection" && projections.has(String(frame.payload?.threadId))) {
          ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: projections.get(String(frame.payload?.threadId)) } }));
          return;
        }
        if (frame.tag === "orchestration.dispatchCommand" && frame.payload?.type === "message.dispatch") {
          dispatches.push(frame.payload);
          if (ctl.dispatchGate) await ctl.dispatchGate;
          if (failDispatches.has(String(frame.payload.threadId))) {
            ws.send(JSON.stringify({
              _tag: "Exit",
              requestId: id,
              exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "DispatchRejectedError", message: "injected dispatch failure" } }] },
            }));
          } else {
            ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { sequence: 2, runId: "run-continuation", status: "running" } } }));
          }
          return;
        }
        ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { ok: true } } }));
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { server, url: `http://127.0.0.1:${server.port}`, dispatches, failDispatches, ctl, threads, commandTypes, projections };
}

function threadRow(threadId: string, projectId: string, live: boolean, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: threadId,
    projectId,
    title: threadId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    status: live ? "running" : "idle",
    activeRunId: live ? `run-${threadId}` : null,
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    ...extra,
  };
}

function seedHubSandbox(handle: SentinelServerHandle, cfg: SentinelConfig, vmUrl: string, sandboxId = "sb-1"): HubSandboxRecord {
  const hub = handle.state.ensureHub(cfg.hub?.label ?? "Boat", Object.keys(cfg.projects));
  const now = new Date().toISOString();
  const record: HubSandboxRecord = {
    sandboxId,
    project: "my-app",
    hubProjectId: hub.projectIds["my-app"],
    vmProjectId: "vm-proj-my-app",
    snapshot: "env-my-app",
    size: "large",
    upstreamUrl: vmUrl,
    upstreamHeaders: null,
    upstreamToken: "upstream-token",
    watchdogSecret: "watchdog-secret",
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
  return record;
}

function seedThread(handle: SentinelServerHandle, sandboxId: string, row: Record<string, unknown>): void {
  const hub = handle.hub as unknown as {
    threadToSandbox: Map<string, string>;
    threadShells: Map<string, Record<string, unknown>>;
  };
  const threadId = String(row.id);
  hub.threadToSandbox.set(threadId, sandboxId);
  hub.threadShells.set(threadId, row);
  handle.state.updateHubSandbox(sandboxId, (s) => {
    if (!s.threadIds.includes(threadId)) s.threadIds.push(threadId);
  });
}

async function setupHub(patch?: (cfg: SentinelConfig) => void) {
  const dir = tempDir();
  const vm = startFakeVm();
  const boat = new MiniBoatClient("sb-1");
  boat.urls.set("sb-1", vm.url);
  const cfg = makeConfig(dir, patch);
  const handle = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
  cleanups.push(() => handle.stop());
  seedHubSandbox(handle, cfg, vm.url, "sb-1");
  return { dir, vm, boat, cfg, handle };
}

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

const overloaded = (sandboxId = "sb-1") => ({
  slot: `hub:${sandboxId}`,
  sandboxId,
  event: "overloaded" as const,
  detail: { reason: "oom-kill", oomKillsDelta: 1 },
});

const bootSecrets = (boat: MiniBoatClient) =>
  boat.uploads
    .filter((u) => u.remotePath === "~/.t3-sentinel/boot-secrets.json" && u.content)
    .map((u) => JSON.parse(u.content!) as Record<string, unknown>);

function markUpsizedSleeping(
  handle: SentinelServerHandle,
  opts: { size?: string; upsizedFrom?: string; upsizedBy?: "auto" | "manual" | null } = {},
): void {
  handle.state.updateHubSandbox("sb-1", (s) => {
    s.phase = "sleeping";
    s.size = opts.size ?? "xlarge";
    s.upsizedFrom = opts.upsizedFrom ?? "large";
    s.upsizedAt = new Date().toISOString();
    s.upsizedBy = opts.upsizedBy === undefined ? "auto" : opts.upsizedBy;
  });
}

type HubInternals = {
  threadShells: Map<string, Record<string, unknown>>;
  servedShellRow(threadId: string, row: Record<string, unknown>): Record<string, unknown>;
  sleepingThreadView(threadId: string, sandboxId: string): Record<string, unknown> | null;
  storeProjectionCache(threadId: string, projection: Record<string, unknown>): void;
  broadcastShellItem(item: Record<string, unknown>): void;
};
const internals = (handle: SentinelServerHandle) => handle.hub as unknown as HubInternals;
/** The chat's sidebar row as the Hub serves it now. */
const served = (handle: SentinelServerHandle, threadId: string) => {
  const hub = internals(handle);
  return hub.servedShellRow(threadId, hub.threadShells.get(threadId)!);
};
/** Records the sidebar rows the Hub broadcasts; returns those of one chat, oldest first. */
function captureBroadcastRows(handle: SentinelServerHandle) {
  const hub = internals(handle);
  const items: Array<Record<string, unknown>> = [];
  const broadcast = hub.broadcastShellItem.bind(hub);
  hub.broadcastShellItem = (item) => {
    items.push(item);
    broadcast(item);
  };
  return (threadId: string) =>
    items
      .filter((i) => i.kind === "thread.updated" && (i.thread as Record<string, unknown>).id === threadId)
      .map((i) => i.thread as Record<string, unknown>);
}
/** A gate and the function that opens it. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  cleanups.push(() => open());
  return { promise, open };
}
/** The row the VM's T3 lists after the restart: the run it was in the middle of ended `interrupted`. */
const restartedRow = (row: Record<string, unknown>) => ({ ...row, status: "interrupted", activeRunId: null, activityRunStatus: null });

/** A WebSocket client of the Hub, paired like the T3 app (as `connectHubClient` in sentinel.test.ts). */
async function connectHubClient(handle: SentinelServerHandle, cfg: SentinelConfig) {
  const base = `http://127.0.0.1:${handle.server.port}`;
  const pairRes = await fetch(`${base}/api/pair`, {
    method: "POST",
    headers: { host: cfg.controlHost, authorization: `Bearer ${cfg.controlSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ slot: "hub" }),
  });
  const { code } = (await pairRes.json()) as { code: string };
  const tokRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { host: cfg.hub!.host, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ subject_token: code, client_label: "Mac" }),
  });
  const { access_token: bearer } = (await tokRes.json()) as { access_token: string };
  const tickRes = await fetch(`${base}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: { host: cfg.hub!.host, authorization: `Bearer ${bearer}` },
  });
  const { ticket } = (await tickRes.json()) as { ticket: string };
  const ws = new WebSocket(`ws://127.0.0.1:${handle.server.port}/ws?wsTicket=${ticket}&orchestrationProtocol=2`, {
    headers: { host: cfg.hub!.host },
  } as unknown as string[]);
  cleanups.push(() => ws.close());
  const inbox: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("hub ws failed")));
    ws.addEventListener("message", (ev) => inbox.push(JSON.parse(String(ev.data)) as Record<string, unknown>));
  });
  const exitOf = async (id: string) => {
    await waitFor(() => inbox.some((f) => f._tag === "Exit" && f.requestId === id), 5_000);
    return inbox.find((f) => f._tag === "Exit" && f.requestId === id)!.exit as { _tag: string };
  };
  const request = (id: string, tag: string, payload: unknown = {}) => ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  return { request, exitOf };
}

describe("a chat whose VM scales stays Working (served preparing, not interrupted)", () => {
  test("while an upsize that will continue it runs: sidebar row and open view show it preparing, through the post-wake window", async () => {
    const { handle, boat, vm } = await setupHub();
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-live", projectId, true, { latestRunId: "run-thread-live" }));
    seedThread(handle, "sb-1", threadRow("thread-idle", projectId, false));
    internals(handle).storeProjectionCache("thread-live", {
      thread: { id: "thread-live" },
      runs: [{ id: "run-thread-live", ordinal: 1, status: "running" }],
      turnItems: [{ id: "item-1", runId: "run-thread-live", status: "running" }],
      visibleTurnItems: [],
      providerThreads: [{ id: "pt-1", pendingBackgroundTasks: [{ taskId: "bash:1", kind: "command" }] }],
    });
    const rowsOf = captureBroadcastRows(handle);
    const resume = gate();
    boat.resumeGate = resume.promise;

    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");

    // Sidebar: preparing (T3 puts it in Working), never the ended run; the Hub's stored row is untouched
    expect(served(handle, "thread-live")).toMatchObject({ status: "preparing", activityRunStatus: "preparing", activeRunId: null });
    expect(rowsOf("thread-live").at(-1)).toMatchObject({ status: "preparing", activityRunStatus: "preparing" });
    expect(internals(handle).threadShells.get("thread-live")).toMatchObject({ status: "running", activeRunId: "run-thread-live" });
    expect(served(handle, "thread-idle").status).toBe("idle");
    // Open view: the run is preparing (not interrupted), its dead items ended, no dead background work
    const view = internals(handle).sleepingThreadView("thread-live", "sb-1")!;
    expect((view.runs as Array<Record<string, unknown>>).find((r) => r.id === "run-thread-live")?.status).toBe("preparing");
    expect((view.turnItems as Array<Record<string, unknown>>).find((i) => i.id === "item-1")?.status).toBe("interrupted");
    expect((view.providerThreads as Array<Record<string, unknown>>)[0].pendingBackgroundTasks).toEqual([]);

    // Up again, the VM lists the old run interrupted until the continue lands: still served preparing
    vm.threads.push(restartedRow(internals(handle).threadShells.get("thread-live")!), internals(handle).threadShells.get("thread-idle")!);
    const dispatch = gate();
    vm.ctl.dispatchGate = dispatch.promise;
    resume.open();
    await waitFor(() => vm.dispatches.length === 1);
    await waitFor(() => internals(handle).threadShells.get("thread-live")?.status === "interrupted");
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("running");
    expect(served(handle, "thread-live")).toMatchObject({ status: "preparing", activityRunStatus: "preparing" });

    // The continue landed: the VM's own row (its new run) follows; the Hub broadcasts no stale interrupted row
    dispatch.open();
    expect((await upsize).ok).toBe(true);
    expect(rowsOf("thread-live").some((r) => r.status === "interrupted")).toBe(false);
  });

  test("resizing a VM already asleep moves the chat it stopped mid-run from interrupted back to Working", async () => {
    const { handle, boat } = await setupHub();
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
    await handle.hub!.sleepHubSandbox("sb-1");
    expect(served(handle, "thread-live").status).toBe("interrupted");
    const rowsOf = captureBroadcastRows(handle);
    const resume = gate();
    boat.resumeGate = resume.promise;
    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "manual" });
    await waitFor(() => rowsOf("thread-live").length > 0);
    expect(rowsOf("thread-live").at(-1)).toMatchObject({ status: "preparing", activityRunStatus: "preparing" });
    resume.open();
    expect((await upsize).ok).toBe(true);
  });

  test("autoContinue false: the chat is shown interrupted while the VM scales, as before", async () => {
    const { handle, boat } = await setupHub((cfg) => {
      cfg.boat.autoUpsize = { to: "xlarge", autoContinue: false, sustainSecs: 5 };
    });
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
    const resume = gate();
    boat.resumeGate = resume.promise;
    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test", autoContinue: false });
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");
    expect(served(handle, "thread-live")).toMatchObject({ status: "interrupted", activityRunStatus: null });
    resume.open();
    expect((await upsize).ok).toBe(true);
  });

  test("a failed upsize shows the chat interrupted again, and says so to the sidebar", async () => {
    const { handle, boat } = await setupHub();
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
    const rowsOf = captureBroadcastRows(handle);
    const resume = gate();
    boat.resumeGate = resume.promise;
    boat.resume = async () => {
      await resume.promise;
      throw new Error("capacity unavailable");
    };
    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" }).catch((err: unknown) => err);
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");
    expect(served(handle, "thread-live").status).toBe("preparing");
    resume.open();
    await upsize;
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("sleeping");
    expect(served(handle, "thread-live")).toMatchObject({ status: "interrupted", activityRunStatus: null });
    expect(rowsOf("thread-live").at(-1)).toMatchObject({ status: "interrupted" });
  });

  test("a continue the VM refuses shows that chat interrupted; the others stay preparing until theirs lands", async () => {
    const { handle, boat, vm } = await setupHub();
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-a", projectId, true));
    seedThread(handle, "sb-1", threadRow("thread-b", projectId, true));
    vm.failDispatches.add("thread-b");
    const rowsOf = captureBroadcastRows(handle);
    const resume = gate();
    boat.resumeGate = resume.promise;
    const dispatch = gate();
    vm.ctl.dispatchGate = dispatch.promise;
    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");
    for (const tid of ["thread-a", "thread-b"]) vm.threads.push(restartedRow(internals(handle).threadShells.get(tid)!));
    resume.open();
    await waitFor(() => vm.dispatches.length === 1);
    dispatch.open();
    const result = await upsize;
    expect(result.ok && Object.keys(result.continueErrors)).toEqual(["thread-b"]);
    expect(served(handle, "thread-b")).toMatchObject({ status: "interrupted" });
    expect(rowsOf("thread-b").at(-1)).toMatchObject({ status: "interrupted" });
    expect(rowsOf("thread-a").some((r) => r.status === "interrupted")).toBe(false);
  });

  test("a message sent while the VM scales (a steer, as the app sends to a preparing run) is held and delivered once it is up", async () => {
    const { handle, boat, vm, cfg } = await setupHub();
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
    const client = await connectHubClient(handle, cfg);
    const resume = gate();
    boat.resumeGate = resume.promise;
    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");
    expect(served(handle, "thread-live").status).toBe("preparing");

    // The composer of a chat shown preparing steers (`resolveComposerDispatchMode`); T3 starts it as a
    // new turn when no run is active (`resolveDeliveryIntent`)
    const steer = {
      type: "message.dispatch",
      commandId: "cmd-steer",
      createdBy: "user",
      creationSource: "web",
      threadId: "thread-live",
      messageId: "msg-steer",
      text: "Also check the logs",
      attachments: [],
      deliveryIntent: "steer",
      dispatchMode: { type: "start_immediately" },
    };
    client.request("send", "orchestration.dispatchCommand", steer);
    expect((await client.exitOf("send"))._tag).toBe("Success");
    expect(boat.resumed).toEqual([]);
    expect(served(handle, "thread-live").status).toBe("preparing");

    resume.open();
    expect((await upsize).ok).toBe(true);
    await waitFor(() => vm.dispatches.some((d) => d.messageId === "msg-steer"));
    expect(vm.dispatches.find((d) => d.messageId === "msg-steer")).toMatchObject({ deliveryIntent: "steer", text: "Also check the logs" });
    expect(boat.resumed).toHaveLength(1);
  });

  test("a Hub stopped while the VM takes a held message sends nothing more and leaves it queued; the next Hub delivers it", async () => {
    const { dir, handle, boat, vm, cfg } = await setupHub();
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
    const client = await connectHubClient(handle, cfg);
    const resume = gate();
    boat.resumeGate = resume.promise;
    const dispatch = gate();
    vm.ctl.dispatchGate = dispatch.promise;
    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");
    client.request("send", "orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId: "cmd-held",
      createdBy: "user",
      creationSource: "web",
      threadId: "thread-live",
      messageId: "msg-held",
      text: "Also check the logs",
      attachments: [],
      deliveryIntent: "steer",
      dispatchMode: { type: "start_immediately" },
    });
    expect((await client.exitOf("send"))._tag).toBe("Success");
    resume.open();
    const heldSends = () => vm.dispatches.filter((d) => d.messageId === "msg-held");
    await waitFor(() => heldSends().length === 1);

    // The VM has not answered yet: stopping the Hub drops the send, which would be retried
    handle.hub!.heldTurnRetryMs = 5;
    handle.hub!.wakeBridgeTimeoutMs = 50;
    handle.stop();
    await upsize.catch(() => {});
    await Bun.sleep(300);
    expect(heldSends()).toHaveLength(1);
    const held = new StateStore(dir, cfg).getHub()?.heldTurns?.["thread-live"];
    expect(held?.turns.map((t) => t.status)).toEqual(["queued"]);
    expect(held?.failedDelivery).toBeUndefined();

    dispatch.open();
    const next = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
    cleanups.push(() => next.stop());
    await waitFor(() => heldSends().length === 2);
    // Same command: T3 answers it from its receipt if the VM had already taken it
    expect(heldSends().map((d) => d.commandId)).toEqual(["cmd-held", "cmd-held"]);
    await waitFor(() => next.state.getHub()?.heldTurns?.["thread-live"] === undefined);
  });

  test("Stop while the VM scales cancels that chat's continue: answered at once, shown interrupted, never continued", async () => {
    const { handle, boat, vm, cfg } = await setupHub();
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-live", projectId, true));
    seedThread(handle, "sb-1", threadRow("thread-other", projectId, true));
    const client = await connectHubClient(handle, cfg);
    const resume = gate();
    boat.resumeGate = resume.promise;
    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");

    client.request("stop", "orchestration.dispatchCommand", {
      type: "run.interrupt",
      commandId: "cmd-stop",
      threadId: "thread-live",
      runId: "run-thread-live",
    });
    expect((await client.exitOf("stop"))._tag).toBe("Success");
    expect(boat.resumed).toEqual([]);
    expect(served(handle, "thread-live")).toMatchObject({ status: "interrupted" });
    expect(served(handle, "thread-other").status).toBe("preparing");

    resume.open();
    const result = await upsize;
    expect(result.ok && result.continuedThreadIds).toEqual(["thread-other"]);
    expect(vm.dispatches.map((d) => d.threadId)).toEqual(["thread-other"]);
    expect(vm.commandTypes).not.toContain("run.interrupt");
  });
});

test("Stop while that chat's continue is being sent goes to the VM (the continue may already run there)", async () => {
  const { handle, boat, vm, cfg } = await setupHub();
  seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
  const client = await connectHubClient(handle, cfg);
  const dispatch = gate();
  vm.ctl.dispatchGate = dispatch.promise;
  const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
  await waitFor(() => vm.dispatches.length === 1);
  client.request("stop", "orchestration.dispatchCommand", {
    type: "run.interrupt",
    commandId: "cmd-stop-late",
    threadId: "thread-live",
    runId: "run-thread-live",
  });
  // Forwarded to the VM, which answers it (the Hub does not claim to have cancelled a continue it is sending)
  expect((await client.exitOf("stop"))._tag).toBe("Success");
  expect(vm.commandTypes).toContain("run.interrupt");
  dispatch.open();
  const result = await upsize;
  expect(result.ok && result.continuedThreadIds).toEqual(["thread-live"]);
  expect(boat.resumed).toHaveLength(1);
});

test("a sleeping VM strips dead VM process tasks even when the chat was not stopped mid-run", async () => {
  const { handle } = await setupHub();
  const projectId = handle.state.getHub()!.projectIds["my-app"];
  for (const status of ["interrupted", "failed"]) {
    const threadId = `thread-${status}`;
    seedThread(handle, "sb-1", threadRow(threadId, projectId, false, {
      status,
      pendingBackgroundTasks: [
        { taskId: "bash:1", kind: "command" },
        { taskId: "pull-request-watch:7", kind: "watch" },
      ],
    }));
    internals(handle).storeProjectionCache(threadId, {
      thread: { id: threadId },
      runs: [],
      turnItems: [],
      visibleTurnItems: [],
      providerThreads: [{
        id: `pt-${status}`,
        pendingBackgroundTasks: [{ taskId: "bash:1", kind: "command" }],
      }],
    });
  }
  handle.state.updateHubSandbox("sb-1", (s) => {
    s.phase = "sleeping";
  });

  for (const status of ["interrupted", "failed"]) {
    const threadId = `thread-${status}`;
    const row = served(handle, threadId);
    expect(row.status).toBe(status);
    expect((row.pendingBackgroundTasks as Array<{ taskId: string }>).map((t) => t.taskId)).toEqual(["pull-request-watch:7"]);
    const view = internals(handle).sleepingThreadView(threadId, "sb-1")!;
    expect((view.providerThreads as Array<Record<string, unknown>>)[0]!.pendingBackgroundTasks).toEqual([]);
  }
});

describe("watchdog autoUpsize propagation", () => {
  test("wake writes resolved thresholds to watchdog boot secrets and omits them at target size", async () => {
    const { handle, boat } = await setupHub();
    handle.state.updateHubSandbox("sb-1", (s) => {
      s.phase = "sleeping";
    });
    await handle.hub!.wakeHubSandbox("sb-1");

    const bootSecrets = () =>
      boat.uploads
        .filter((u) => u.remotePath === "~/.t3-sentinel/boot-secrets.json" && u.content)
        .map((u) => JSON.parse(u.content!) as Record<string, unknown>);
    expect(bootSecrets().at(-1)?.autoUpsize).toEqual({
      to: "xlarge",
      minAvailableMemPct: 15,
      minLoadPerCpu: 2,
      highLoadPerCpu: 3,
      sustainSecs: 5,
      onOomKill: true,
      minMemPressureFullPct: 50,
      autoContinue: true,
    });
    // The runaway safety net is default-enabled and is injected whenever a wake re-provisions boot secrets.
    expect(bootSecrets().at(-1)?.autoKillRunaway).toEqual({
      saturatedIoSomeAvg300: 80,
      saturatedMemAvailPct: 10,
      saturatedMemFullAvg300: 50,
      saturatedLoadPerCpu: 3,
      confirmScans: 3,
      noProgressSecs: 900,
      termGraceMs: 5000,
      cooldownSecs: 300,
    });
    expect(handle.state.getHubSandbox("sb-1")?.autoKillRunaway).toEqual(bootSecrets().at(-1)?.autoKillRunaway as ResolvedAutoKillRunawayConfig | false | undefined);

    handle.state.updateHubSandbox("sb-1", (s) => {
      s.size = "xlarge";
      s.phase = "sleeping";
    });
    await handle.hub!.wakeHubSandbox("sb-1");
    expect(bootSecrets().at(-1)).not.toHaveProperty("autoUpsize");
  });

  test("wake injects explicit autoKillRunaway false and a later project override", async () => {
    const { handle, boat, cfg } = await setupHub((c) => {
      delete c.boat.autoUpsize;
      c.boat.autoKillRunaway = false;
    });
    const bootSecrets = () =>
      boat.uploads
        .filter((u) => u.remotePath === "~/.t3-sentinel/boot-secrets.json" && u.content)
        .map((u) => JSON.parse(u.content!) as Record<string, unknown>);
    handle.state.updateHubSandbox("sb-1", (s) => {
      s.phase = "sleeping";
    });
    await handle.hub!.wakeHubSandbox("sb-1");
    expect(bootSecrets().at(-1)?.autoKillRunaway).toBe(false);
    expect(handle.state.getHubSandbox("sb-1")?.autoKillRunaway).toBe(false);

    cfg.boat.autoKillRunaway = { noProgressSecs: 600, confirmScans: 4 };
    handle.state.updateHubSandbox("sb-1", (s) => {
      s.phase = "sleeping";
    });
    await handle.hub!.wakeHubSandbox("sb-1");
    expect(bootSecrets().at(-1)?.autoKillRunaway).toMatchObject({ noProgressSecs: 600, confirmScans: 4, termGraceMs: 5000 });
    expect(handle.state.getHubSandbox("sb-1")?.autoKillRunaway).toEqual(bootSecrets().at(-1)?.autoKillRunaway as ResolvedAutoKillRunawayConfig | false | undefined);
  });

  test("autoKillRunaway alone re-provisions only when the resolved value changes", async () => {
    const provisionCounts = async (setValue: false | { confirmScans: number } | undefined) => {
      const { handle } = await setupHub((c) => {
        delete c.boat.autoUpsize;
        if (setValue !== undefined) c.boat.autoKillRunaway = setValue;
      });
      const lifecycle = handle.lifecycle as unknown as {
        provisionStandaloneVm: (opts: Record<string, unknown>) => Promise<unknown>;
      };
      const original = lifecycle.provisionStandaloneVm.bind(lifecycle);
      let provisions = 0;
      lifecycle.provisionStandaloneVm = async (opts) => {
        provisions++;
        return original(opts);
      };
      const counts: number[] = [];
      for (let i = 0; i < 3; i++) {
        handle.state.updateHubSandbox("sb-1", (s) => {
          s.phase = "sleeping";
        });
        const before = provisions;
        await handle.hub!.wakeHubSandbox("sb-1");
        counts.push(provisions - before);
      }
      return counts;
    };

    expect(await provisionCounts(undefined)).toEqual([0, 0, 0]);
    expect(await provisionCounts(false)).toEqual([1, 0, 0]);
    expect(await provisionCounts({ confirmScans: 4 })).toEqual([1, 0, 0]);
  });
});

describe("Hub automatic sandbox upsize", () => {
  test("overloaded event stops, persists the new size, resumes the same sandbox, and continues only interrupted top-level chats", async () => {
    const { handle, boat, vm, cfg, dir } = await setupHub();
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-live", projectId, true));
    seedThread(handle, "sb-1", threadRow("thread-idle", projectId, false));
    seedThread(handle, "sb-1", threadRow("thread-archived", projectId, true, { archivedAt: new Date().toISOString() }));
    seedThread(handle, "sb-1", threadRow("thread-child", projectId, true, {
      lineage: { parentThreadId: "thread-live", relationshipToParent: "subagent", rootThreadId: "thread-live" },
    }));

    await handle.hub!.handleWatchdogEvent(overloaded());

    expect(boat.stopped).toEqual(["sb-1"]);
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
    const record = handle.state.getHubSandbox("sb-1")!;
    expect(record).toMatchObject({ size: "xlarge", upsizedFrom: "large", upsizedBy: "auto", phase: "running" });
    expect(typeof record.upsizedAt).toBe("string");

    const continuations = vm.dispatches.filter((d) => d.type === "message.dispatch");
    expect(continuations).toHaveLength(1);
    const sent = continuations[0];
    expect(sent.threadId).toBe("thread-live");
    expect(sent.commandId).toBe(`cmd_upsize_continue_sb-1_thread-live_${record.upsizedAt}`);
    expect(sent.messageId).toBe(`msg_upsize_continue_sb-1_thread-live_${record.upsizedAt}`);
    expect(sent.dispatchMode).toEqual({ type: "start_immediately" });
    expect(sent.deliveryIntent).toBe("auto");
    expect(sent.createdBy).toBe("agent");
    expect(sent.creationSource).toBe("mcp");
    expect(String(sent.text)).toContain("large");
    expect(String(sent.text)).toContain("xlarge");
    expect(String(sent.text)).toContain("git status");

    // State normalization after a Hub restart keeps the upsize provenance and guard.
    const reloaded = new StateStore(dir, cfg);
    expect(reloaded.getHubSandbox("sb-1")).toMatchObject({ size: "xlarge", upsizedFrom: "large", upsizedAt: record.upsizedAt, upsizedBy: "auto" });
  });

  test("a cancelled chat with orphaned background tasks is not continued after the upsize (2026-11-30)", async () => {
    const { handle, vm } = await setupHub();
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-live", projectId, true));
    seedThread(handle, "sb-1", threadRow("thread-cancelled", projectId, false, {
      status: "cancelled",
      pendingBackgroundTasks: [{ taskId: "exec:0#32f2", kind: "command" }],
    }));
    const result = await handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    expect(result.ok && result.continuedThreadIds).toEqual(["thread-live"]);
    expect(vm.dispatches.map((d) => d.threadId)).toEqual(["thread-live"]);
  });

  test("autoContinue false performs the resize without dispatching a continuation", async () => {
    const { handle, boat, vm } = await setupHub((cfg) => {
      cfg.boat.autoUpsize = { to: "xlarge", autoContinue: false, sustainSecs: 5 };
    });
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
    await handle.hub!.handleWatchdogEvent(overloaded());
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
    expect(vm.dispatches.filter((d) => d.type === "message.dispatch")).toEqual([]);
  });

  test("a failing continuation dispatch is recorded while other chats still continue", async () => {
    const { handle, vm } = await setupHub();
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-a", projectId, true));
    seedThread(handle, "sb-1", threadRow("thread-b", projectId, true));
    vm.failDispatches.add("thread-b");

    const result = await handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.continuedThreadIds).toEqual(["thread-a"]);
      expect(Object.keys(result.continueErrors)).toEqual(["thread-b"]);
      expect(result.continueErrors["thread-b"]).toContain("injected dispatch failure");
    }
    expect(vm.dispatches.map((d) => d.threadId).sort()).toEqual(["thread-a", "thread-b"]);
  });

  test("per-repo autoUpsize false ignores overloaded events even when enabled globally", async () => {
    const { handle, boat } = await setupHub((cfg) => {
      cfg.projects["my-app"].autoUpsize = false;
    });
    await handle.hub!.handleWatchdogEvent(overloaded());
    expect(boat.stopped).toEqual([]);
    expect(boat.resumed).toEqual([]);
    expect(handle.state.getHubSandbox("sb-1")!.size).toBe("large");
  });

  test("at most one automatic upsize: a second overloaded event is skipped", async () => {
    const { handle, boat } = await setupHub();
    await handle.hub!.handleWatchdogEvent(overloaded());
    await handle.hub!.handleWatchdogEvent(overloaded());
    expect(boat.stopped).toEqual(["sb-1"]);
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
  });

  test("simultaneous overloaded events share one in-flight resize", async () => {
    const { handle, boat } = await setupHub();
    await Promise.all([handle.hub!.handleWatchdogEvent(overloaded()), handle.hub!.handleWatchdogEvent(overloaded())]);
    expect(boat.stopped).toEqual(["sb-1"]);
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
  });

  test("direct upsize skips cleanly when already at target size or already upsized without force", async () => {
    const { handle, boat } = await setupHub();
    const first = await handle.hub!.upsizeHubSandbox("sb-1", "large", { trigger: "test" });
    expect(first).toMatchObject({ ok: false, skipped: "already-target-size" });
    const second = await handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    expect(second.ok).toBe(true);
    const third = await handle.hub!.upsizeHubSandbox("sb-1", "xxlarge", { trigger: "test" });
    expect(third).toMatchObject({ ok: false, skipped: "already-upsized" });
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
  });
});

describe("an upsize never leaves the VM paused", () => {
  /** The provider the Hub drives (the adapter around `MiniBoatClient`). */
  const providerOf = (handle: SentinelServerHandle) => (handle.hub as unknown as { boat: SandboxProvider }).boat;

  test("a resize the provider refuses is skipped before the pause: the VM keeps running and is not asked again", async () => {
    const { handle, boat, vm } = await setupHub();
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
    const provider = providerOf(handle);
    const asked: string[] = [];
    provider.canResize = async (_id, size) => {
      asked.push(size);
      return { ok: false, reason: "size not offered" };
    };
    const pauses: unknown[] = [];
    const pause = provider.pause!.bind(provider);
    provider.pause = async (id, opts) => {
      pauses.push(opts);
      return pause(id, opts);
    };

    const result = await handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    expect(result).toMatchObject({ ok: false, skipped: "unsupported-resize" });
    expect(String((result as { error?: string }).error)).toContain("size not offered");
    expect(pauses).toEqual([]);
    expect(boat.stopped).toEqual([]);
    expect(boat.resumed).toEqual([]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "large", phase: "running" });
    expect(handle.state.getHubSandbox("sb-1")!.upsizedAt ?? null).toBeNull();
    expect(served(handle, "thread-live").status).toBe("running");

    // Later overload reports neither pause the VM nor ask the provider again
    await handle.hub!.handleWatchdogEvent(overloaded());
    await handle.hub!.handleWatchdogEvent(overloaded());
    expect(asked).toEqual(["xlarge"]);
    expect(pauses).toEqual([]);
    expect(vm.dispatches).toEqual([]);
  });

  test("a failed wake at the new size resumes the VM at its previous size and continues its chats", async () => {
    const { handle, boat, vm } = await setupHub();
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-live", projectId, true));
    seedThread(handle, "sb-1", threadRow("thread-idle", projectId, false));
    const originalResume = boat.resume.bind(boat);
    const attempts: string[] = [];
    boat.resume = async (id, size) => {
      attempts.push(size);
      if (size === "xlarge") {
        throw new Error('instabox start failed: {"error":{"code":"spec_not_allowed","message":"requested size is not available on this plan"}}');
      }
      return originalResume(id, size);
    };

    await expect(handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" })).rejects.toThrow(/spec_not_allowed/);

    expect(boat.stopped).toEqual(["sb-1"]);
    expect(attempts).toEqual(["xlarge", "large"]);
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "large" }]);
    const record = handle.state.getHubSandbox("sb-1")!;
    expect(record).toMatchObject({ size: "large", phase: "running" });
    expect(record.upsizedAt ?? null).toBeNull();
    expect(record.upsizedFrom ?? null).toBeNull();
    expect(record.wakeFailure ?? null).toBeNull();

    const continuations = vm.dispatches.filter((d) => d.type === "message.dispatch");
    expect(continuations.map((d) => d.threadId)).toEqual(["thread-live"]);
    expect(String(continuations[0].text)).toContain("could not be scaled from large to xlarge");
    expect(String(continuations[0].text)).toContain("resumed at large");
    expect(String(continuations[0].text)).toContain("git status");

    // The next overload report does not pause the VM for the same failing resize right away
    await handle.hub!.handleWatchdogEvent(overloaded());
    expect(boat.stopped).toEqual(["sb-1"]);
    expect(attempts).toEqual(["xlarge", "large"]);
  });

  test("autoContinue false still resumes the VM after a failed upsize, without continuing chats", async () => {
    const { handle, boat, vm } = await setupHub();
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
    const originalResume = boat.resume.bind(boat);
    boat.resume = async (id, size) => {
      if (size === "xlarge") throw new ResumeRejectedError("transient resize failure");
      return originalResume(id, size);
    };
    await expect(handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test", autoContinue: false })).rejects.toThrow();
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "large", phase: "running" });
    expect(vm.dispatches).toEqual([]);
  });

  test("the upsize pauses with discardMemory; an idle sleep does not", async () => {
    const { handle } = await setupHub();
    const provider = providerOf(handle);
    const pauses: unknown[] = [];
    const pause = provider.pause!.bind(provider);
    provider.pause = async (id, opts) => {
      pauses.push(opts);
      return pause(id, opts);
    };

    await handle.hub!.sleepHubSandbox("sb-1", { reason: "idle" });
    expect(pauses).toEqual([undefined]);
    await handle.hub!.wakeHubSandbox("sb-1");

    const result = await handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    expect(result.ok).toBe(true);
    expect(pauses).toEqual([undefined, { discardMemory: true }]);
  });
});

/**
 * InstaBox's API for one VM restored from a size-locked base snapshot (4 vCPU / 8 GiB), answering as
 * the live API does: the lock only fixed the create spec, so a stopped machine starts at any spec.
 */
/** A VM restored before `create()` resized size-locked restores: still at base-t3's 4 vCPU, recorded as `large`. */
function sizeLockedInstaBox(opts: { rejectStartSpec?: boolean } = {}) {
  const machine = {
    id: "m_locked",
    name: "t3-locked",
    state: "running",
    spec: { vcpus: 4, memMiB: 8192 },
    runtime: { ready: true },
    metadata: { "t3-sentinel-size": "large", "t3-sentinel-size-locked": "1" },
    snapshot: { id: "sn_locked" },
  };
  const posts: Array<{ action: string; body: Record<string, unknown> }> = [];
  let ops = 0;
  const json = (status: number, data: unknown) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(String(input)).pathname.replace(/^\/v1/, "");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (path === `/machines/${machine.id}` && (init.method ?? "GET") === "GET") return json(200, machine);
    if (path === "/snapshots/sn_locked") {
      return json(200, { id: "sn_locked", name: "base-t3", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } });
    }
    const action = new RegExp(`^/machines/${machine.id}/(stop|start|suspend|resume)$`).exec(path)?.[1];
    if (action && init.method === "POST") {
      posts.push({ action, body });
      if (action === "start" && opts.rejectStartSpec && body.vcpus !== undefined) {
        return json(400, { error: { code: "spec_not_allowed", message: "requested size is not available on this plan", retryable: false } });
      }
      if (action === "stop") machine.state = "stopped";
      if (action === "suspend") machine.state = "suspended";
      if (action === "start" || action === "resume") machine.state = "running";
      if (action === "start" && typeof body.vcpus === "number") machine.spec = { vcpus: body.vcpus, memMiB: Number(body.memMiB) };
      return json(202, { id: `op_${++ops}`, machineId: machine.id, type: action, state: "succeeded", error: null });
    }
    return json(404, { error: { code: "not_found", message: `no route ${path}` } });
  };
  const provider = new InstaBoxProvider({ apiKey: "ibk_test", fetch, sleep: async () => {}, pollIntervalMs: 1 });
  return { provider, machine, posts };
}

describe("upsizing an InstaBox VM restored from a size-locked snapshot", () => {
  /** Routes the Hub's resize decisions through InstaBox; the Hub's own VM bookkeeping stays on `MiniBoatClient`. */
  function driveThroughInstaBox(handle: SentinelServerHandle, instabox: ReturnType<typeof sizeLockedInstaBox>): void {
    const provider = (handle.hub as unknown as { boat: SandboxProvider }).boat;
    const pause = provider.pause!.bind(provider);
    const resume = provider.resume!.bind(provider);
    provider.canResize = (_id, size) => instabox.provider.canResize(instabox.machine.id, size);
    provider.pause = async (id, opts) => {
      await instabox.provider.pause(instabox.machine.id, opts);
      return pause(id, opts);
    };
    provider.resume = async (id, size) => {
      const res = await instabox.provider.resume(instabox.machine.id, size);
      return res === "resumed" ? resume(id, size) : res;
    };
  }

  test("the provider allows it, the stop discards memory, and the start sends the new spec", async () => {
    const { handle, boat } = await setupHub();
    const instabox = sizeLockedInstaBox();
    driveThroughInstaBox(handle, instabox);

    const result = await handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    expect(result).toMatchObject({ ok: true, previousSize: "large", targetSize: "xlarge" });
    expect(instabox.posts).toEqual([
      { action: "stop", body: {} },
      { action: "start", body: { vcpus: 16, memMiB: 32768 } },
    ]);
    expect(instabox.machine).toMatchObject({ state: "running", spec: { vcpus: 16, memMiB: 32768 } });
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "xlarge", upsizedFrom: "large", phase: "running" });
  });

  test("a size the plan refuses boots the VM at its current spec and rolls the upsize back", async () => {
    const { handle, boat } = await setupHub();
    const instabox = sizeLockedInstaBox({ rejectStartSpec: true });
    driveThroughInstaBox(handle, instabox);

    await expect(handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" })).rejects.toThrow(/spec_not_allowed/);
    expect(instabox.posts).toEqual([
      { action: "stop", body: {} },
      { action: "start", body: { vcpus: 16, memMiB: 32768 } },
      { action: "start", body: {} },
    ]);
    expect(instabox.machine).toMatchObject({ state: "running", spec: { vcpus: 4, memMiB: 8192 } });
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "large" }]);
    const record = handle.state.getHubSandbox("sb-1")!;
    expect(record).toMatchObject({ size: "large", phase: "running" });
    expect(record.upsizedAt ?? null).toBeNull();
  });
});

describe("automatic upsize revert on wake", () => {
  test("an auto-upsized sleeping sandbox wakes at its original size and re-arms the watchdog", async () => {
    const { handle, boat } = await setupHub();
    markUpsizedSleeping(handle);

    await handle.hub!.wakeHubSandbox("sb-1");

    expect(boat.resumed).toEqual([{ id: "sb-1", size: "large" }]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({
      size: "large",
      upsizedFrom: null,
      upsizedAt: null,
      upsizedBy: null,
      phase: "running",
    });
    expect(bootSecrets(boat).at(-1)?.autoUpsize).toMatchObject({ to: "xlarge" });
  });

  test("a refused shrink still wakes at the upsized size and keeps the resize metadata", async () => {
    const { handle, boat } = await setupHub();
    markUpsizedSleeping(handle);
    const originalResume = boat.resume.bind(boat);
    const attempts: string[] = [];
    boat.resume = async (id, size) => {
      attempts.push(size);
      if (size === "large") throw new ResumeRejectedError("boat refused the smaller size");
      return originalResume(id, size);
    };

    await handle.hub!.wakeHubSandbox("sb-1");

    expect(attempts).toEqual(["large", "xlarge"]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({
      size: "xlarge",
      upsizedFrom: "large",
      upsizedBy: "auto",
      phase: "running",
    });
    expect(typeof handle.state.getHubSandbox("sb-1")!.upsizedAt).toBe("string");
  });

  test("an HTTP 4xx refusal of the shrink also falls back to the upsized size", async () => {
    const { handle, boat } = await setupHub();
    markUpsizedSleeping(handle);
    const originalResume = boat.resume.bind(boat);
    const attempts: string[] = [];
    boat.resume = async (id, size) => {
      attempts.push(size);
      if (size === "large") throw Object.assign(new Error("Boat API POST /sandboxes/sb-1/resume failed (422)"), { status: 422 });
      return originalResume(id, size);
    };

    await handle.hub!.wakeHubSandbox("sb-1");

    expect(attempts).toEqual(["large", "xlarge"]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "xlarge", upsizedFrom: "large", upsizedBy: "auto", phase: "running" });
  });

  test("a readiness failure after an accepted shrink does not resume a second time at the upsized size", async () => {
    const { handle, boat } = await setupHub();
    markUpsizedSleeping(handle);
    const originalResume = boat.resume.bind(boat);
    const attempts: string[] = [];
    boat.resume = async (id, size) => {
      attempts.push(size);
      if (size === "large") throw new Error("Timed out waiting for Boat sandbox sb-1 to reach running/idle");
      return originalResume(id, size);
    };

    await expect(handle.hub!.wakeHubSandbox("sb-1")).rejects.toThrow("failed at resume");

    expect(attempts).toEqual(["large"]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "xlarge", upsizedFrom: "large", upsizedBy: "auto" });
  });

  test("a legacy record at the resolved automatic target size counts as automatic", async () => {
    const { handle, boat } = await setupHub();
    markUpsizedSleeping(handle, { upsizedBy: null });

    await handle.hub!.wakeHubSandbox("sb-1");

    expect(boat.resumed).toEqual([{ id: "sb-1", size: "large" }]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "large", upsizedFrom: null, upsizedAt: null, upsizedBy: null });
  });

  test("a legacy record away from the resolved automatic target size is left alone", async () => {
    const { handle, boat } = await setupHub((cfg) => {
      cfg.boat.autoUpsize = { to: "xxlarge", sustainSecs: 5 };
    });
    markUpsizedSleeping(handle, { upsizedBy: null });

    await handle.hub!.wakeHubSandbox("sb-1");

    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "xlarge", upsizedFrom: "large", upsizedBy: null });
  });

  test("a provider whose resume ignores size does not revert", async () => {
    const { handle, boat } = await setupHub();
    markUpsizedSleeping(handle);
    (handle.hub as unknown as { boat: { appliesSizeOnResume?: boolean } }).boat.appliesSizeOnResume = false;

    await handle.hub!.wakeHubSandbox("sb-1");

    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "xlarge", upsizedFrom: "large", upsizedBy: "auto" });
  });
});

describe("resume after a stop that is still stopping", () => {
  test("upsize waits until Boat reports the stopped VM `stopped`, then resumes it once at the target size", async () => {
    const { handle, boat } = await setupHub();
    handle.hub!.stopSettlePollMs = 5;
    boat.stopPolls = 3;
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));

    await handle.hub!.handleWatchdogEvent(overloaded());

    expect(boat.stopped).toEqual(["sb-1"]);
    expect(boat.resumeRefusals).toBe(0);
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "xlarge", upsizedFrom: "large", phase: "running" });
    expect(handle.state.getHubSandbox("sb-1")!.wakeFailure ?? null).toBeNull();
  });

  test("boat-api: upsize also waits while the REST API reports the stopped VM `archiving` (2026-11-29: 409 sandbox_stopping)", async () => {
    const { handle, boat } = await setupHub();
    handle.hub!.stopSettlePollMs = 5;
    boat.stopPolls = 3;
    boat.stoppingState = "archiving";

    await handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });

    expect(boat.stopped).toEqual(["sb-1"]);
    expect(boat.resumeRefusals).toBe(0);
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
    expect(handle.state.getHubSandbox("sb-1")!.wakeFailure ?? null).toBeNull();
  });

  test("a VM stuck stopping fails the upsize without resuming, keeps its size and records no wake failure", async () => {
    const { handle, boat } = await setupHub();
    handle.hub!.stopSettlePollMs = 5;
    handle.hub!.stopSettleTimeoutMs = 60;
    boat.stopPolls = Number.POSITIVE_INFINITY;

    await expect(handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" })).rejects.toThrow(
      "Sandbox sb-1 is still stopping after 0s",
    );

    expect(boat.stopped).toEqual(["sb-1"]);
    expect(boat.resumed).toEqual([]);
    expect(boat.resumeRefusals).toBe(0);
    const record = handle.state.getHubSandbox("sb-1")!;
    expect(record).toMatchObject({ size: "large", phase: "sleeping" });
    expect(record.upsizedAt ?? null).toBeNull();
    expect(record.wakeFailure ?? null).toBeNull();
  });

  test("a wake that arrives while the upsize waits for the stop resumes at the target size", async () => {
    const { handle, boat } = await setupHub();
    handle.hub!.stopSettlePollMs = 5;
    boat.stopPolls = 10;

    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    await waitFor(() => boat.stopped.length > 0 && handle.state.getHubSandbox("sb-1")!.phase === "sleeping");
    const wake = handle.hub!.wakeHubSandbox("sb-1");
    const [result] = await Promise.all([upsize, wake]);

    expect(result.ok).toBe(true);
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "xlarge", phase: "running" });
  });

  test("a wake right after a sleep retries the refused resume once the stop finishes", async () => {
    const { handle, boat } = await setupHub();
    handle.hub!.stopSettlePollMs = 5;
    boat.stopPolls = 3;

    await handle.hub!.sleepHubSandbox("sb-1");
    expect(handle.state.getHubSandbox("sb-1")!.phase).toBe("sleeping");
    await handle.hub!.wakeHubSandbox("sb-1");

    expect(boat.resumeRefusals).toBe(1);
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "large" }]);
    const record = handle.state.getHubSandbox("sb-1")!;
    expect(record.phase).toBe("running");
    expect(record.wakeFailure ?? null).toBeNull();
  });

  test("an already stopped VM or a failing `info` adds no wait", async () => {
    const { handle, boat } = await setupHub();
    handle.hub!.stopSettlePollMs = 60_000;
    const started = Date.now();
    const first = await handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    expect(first.ok).toBe(true);

    boat.info = async () => {
      throw new Error("boat info failed");
    };
    const second = await handle.hub!.upsizeHubSandbox("sb-1", "xxlarge", { trigger: "test", force: true });
    expect(second.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(boat.resumed).toEqual([
      { id: "sb-1", size: "xlarge" },
      { id: "sb-1", size: "xxlarge" },
    ]);
  });
});

describe("manual Control API resize", () => {
  test("POST /api/hub/sandboxes/:id/resize validates input, returns 404, resizes, and force allows another resize", async () => {
    const { handle, boat, cfg } = await setupHub();
    const base = `http://127.0.0.1:${handle.server.port}`;
    const post = (sandboxId: string, body: unknown) =>
      fetch(`${base}/api/hub/sandboxes/${encodeURIComponent(sandboxId)}/resize`, {
        method: "POST",
        headers: { host: cfg.controlHost, authorization: `Bearer ${cfg.controlSecret}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const missing = await post("sb-1", {});
    expect(missing.status).toBe(400);
    const badFlag = await post("sb-1", { size: "xlarge", autoContinue: "yes" });
    expect(badFlag.status).toBe(400);
    const badJson = await fetch(`${base}/api/hub/sandboxes/sb-1/resize`, {
      method: "POST",
      headers: { host: cfg.controlHost, authorization: `Bearer ${cfg.controlSecret}`, "content-type": "application/json" },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);
    const unknown = await post("missing-sb", { size: "xlarge" });
    expect(unknown.status).toBe(404);
    const unauthorized = await fetch(`${base}/api/hub/sandboxes/sb-1/resize`, {
      method: "POST",
      headers: { host: cfg.controlHost, "content-type": "application/json" },
      body: JSON.stringify({ size: "xlarge" }),
    });
    expect(unauthorized.status).toBe(401);

    const first = await post("sb-1", { size: "xlarge", autoContinue: false });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, previousSize: "large", targetSize: "xlarge", continuedThreadIds: [] });
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "xlarge" }]);

    // force:true in the Control API bypasses the one-automatic-upsize guard.
    const second = await post("sb-1", { size: "xxlarge", autoContinue: false });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, previousSize: "xlarge", targetSize: "xxlarge" });
    expect(boat.stopped).toEqual(["sb-1", "sb-1"]);
    expect(boat.resumed).toEqual([
      { id: "sb-1", size: "xlarge" },
      { id: "sb-1", size: "xxlarge" },
    ]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "xxlarge", upsizedFrom: "xlarge", upsizedBy: "manual" });

    await handle.hub!.sleepHubSandbox("sb-1");
    await handle.hub!.wakeHubSandbox("sb-1");
    expect(boat.resumed).toEqual([
      { id: "sb-1", size: "xlarge" },
      { id: "sb-1", size: "xxlarge" },
      { id: "sb-1", size: "xxlarge" },
    ]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ size: "xxlarge", upsizedFrom: "xlarge", upsizedBy: "manual", phase: "running" });
  });
});

describe("Hub sandbox pause reasons", () => {
  test("persist idle, watchdog-backstop, external-stop and settled-park reasons, and clear them on wake", async () => {
    const { handle, boat, cfg, dir } = await setupHub();
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    const row = threadRow("thread-rest", projectId, false);
    seedThread(handle, "sb-1", row);

    await handle.hub!.handleWatchdogEvent({ slot: "hub:sb-1", sandboxId: "sb-1", event: "idle" });
    expect(handle.state.getHubSandbox("sb-1")?.sleepReason).toBe("Paused after inactivity (idle timeout)");
    const reloaded = new StateStore(dir, cfg);
    expect(reloaded.getHubSandbox("sb-1")?.sleepReason).toBe("Paused after inactivity (idle timeout)");

    await handle.hub!.wakeHubSandbox("sb-1");
    expect(handle.state.getHubSandbox("sb-1")?.sleepReason ?? null).toBeNull();

    await handle.hub!.handleWatchdogEvent({
      slot: "hub:sb-1",
      sandboxId: "sb-1",
      event: "idle",
      detail: { reason: "t3-unreachable" },
    });
    expect(handle.state.getHubSandbox("sb-1")?.sleepReason).toBe(
      "T3 server inside the VM became unreachable (watchdog backstop)",
    );

    await handle.hub!.wakeHubSandbox("sb-1");
    expect(handle.state.getHubSandbox("sb-1")?.sleepReason ?? null).toBeNull();

    const remote = boat.sandboxes.get("sb-1")!;
    remote.state = "stopped";
    remote.stoppedAt = new Date().toISOString();
    await handle.lifecycle.reaperTick();
    expect(handle.state.getHubSandbox("sb-1")?.sleepReason).toBe("Stopped externally in Boat (or by watchdog backstop)");

    row.settledAt = new Date().toISOString();
    expect(await handle.hub!.parkHubSandbox("sb-1", { trigger: "watchdog all-archived" })).toBe(true);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({
      parkedAt: expect.any(String),
      sleepReason: "Settled (all chats settled; VM parked)",
    });

    await handle.hub!.wakeHubSandbox("sb-1");
    expect(handle.state.getHubSandbox("sb-1")?.sleepReason ?? null).toBeNull();
  });

  test("an in-flight upsize records the scaling reason and replaces the sleeping notice while the VM resumes", async () => {
    const { handle, boat } = await setupHub();
    seedThread(handle, "sb-1", threadRow("thread-scale", handle.state.getHub()!.projectIds["my-app"], false));
    let releaseResume!: () => void;
    boat.resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });

    const upsize = handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test-trigger", autoContinue: false });
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");

    expect(handle.state.getHubSandbox("sb-1")?.sleepReason).toBe("Scaling VM from large to xlarge (test-trigger)");
    const notice = (
      handle.hub as unknown as { sleepNotice(sandboxId: string): { summary: string; detail?: string } }
    ).sleepNotice("sb-1");
    expect(notice.summary).toBe("Scaling this chat's VM from large to xlarge…");
    expect(notice.detail).toBe("Trigger: test-trigger. The same disk, worktree, and chat history will resume automatically.");

    releaseResume();
    expect((await upsize).ok).toBe(true);
    expect(handle.state.getHubSandbox("sb-1")?.sleepReason ?? null).toBeNull();
  });
});

describe("Hub VM health (observational)", () => {
  const status = async (handle: SentinelServerHandle) => {
    const mcp = (handle.hub as unknown as { mcp: { dispatchTool(name: string, args: Record<string, unknown>, caller: unknown): Promise<Record<string, unknown>> } }).mcp;
    const out = await mcp.dispatchTool("sentinel_status", {}, { clientId: "test", scope: "full-access" });
    return (out.sandboxes as Array<Record<string, unknown>>).find((s) => s.sandboxId === "sb-1")!;
  };
  const heartbeat = (health: unknown) => ({
    slot: "hub:sb-1",
    sandboxId: "sb-1",
    event: "heartbeat" as const,
    detail: { activeThreads: 1, liveAgents: 1, cpuLoad: 0.1, health },
  });
  const quietChat = {
    threadId: "thread-q",
    subagent: false,
    status: "running",
    activityRunStatus: "running",
    updatedAgeSecs: 200 * 60,
    itemCount: 12,
    blockedOnThreadWait: false,
    tasks: [],
    commands: {
      agentPid: 10,
      agentComm: "claude",
      count: 1,
      dCount: 1,
      cpuSecs: 0,
      top: [{ pid: 11, comm: "bun", cmd: "bun test --token sekret-value", ageSecs: 9000, cpuSecs: 0, state: "D", rssMb: 700 }],
    },
  };
  const health = {
    v: 1,
    windowSecs: 60,
    vm: { cpus: 8, load1PerCpu: 0.3, memAvailPct: 55, io: { someAvg60: 1, someAvg300: 2, fullAvg60: 0, fullAvg300: 1 } },
    chats: [quietChat],
  };

  test("a heartbeat's health shows in sentinel_status, redacted, and never reaches state.json or changes the VM", async () => {
    const { handle, boat, dir } = await setupHub();
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-q", projectId, true, { title: "Fix flaky test" }));
    handle.state.updateHubSandbox("sb-1", (s) => {
      s.lastHeartbeatAt = "2026-01-01T00:00:00.000Z";
    });
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      await handle.hub!.handleWatchdogEvent(heartbeat(health));
    } finally {
      console.log = origLog;
    }
    expect(handle.state.getHubSandbox("sb-1")!.lastHeartbeatAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect(lines.filter((l) => l.startsWith("[vm-health]")).map((l) => l.split(" | ")[0])).toEqual([
      "[vm-health] vm sb-1 (my-app) new -> ok",
      "[vm-health] chat sb-1/thread-q new -> quiet-command: no progress 200m; 1 command(s) used 0.0% of a core over 60s",
    ]);

    const sb = await status(handle);
    expect(sb.health).toMatchObject({
      class: "ok",
      size: "large",
      canUpsize: true,
      memAvailPct: 55,
      chats: [{ threadId: "thread-q", title: "Fix flaky test", class: "quiet-command", minsWithoutProgress: 200, topCommand: "bun test --token <redacted>" }],
    });
    expect(JSON.stringify(sb)).not.toContain("sekret");
    expect(readFileSync(join(dir, "state.json"), "utf8")).not.toContain("bun test");
    // Observational only
    expect(handle.state.getHubSandbox("sb-1")!.phase).toBe("running");
    expect(boat.stopped).toEqual([]);
  });

  test("a malformed or missing health still records the heartbeat, as unknown", async () => {
    const { handle } = await setupHub();
    handle.state.updateHubSandbox("sb-1", (s) => {
      s.lastHeartbeatAt = "2026-01-01T00:00:00.000Z";
    });
    await handle.hub!.handleWatchdogEvent(heartbeat({ v: 1, vm: "nope", chats: 7 }));
    expect(handle.state.getHubSandbox("sb-1")!.lastHeartbeatAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect((await status(handle)).health).toMatchObject({ class: "unknown", reason: "no health facts", chats: [] });

    await handle.hub!.handleWatchdogEvent({ slot: "hub:sb-1", sandboxId: "sb-1", event: "heartbeat" });
    expect((await status(handle)).health).toMatchObject({ class: "unknown", chats: [] });
  });

  test("a wake forgets the VM's health; a sleeping VM shows none", async () => {
    const { handle } = await setupHub();
    await handle.hub!.handleWatchdogEvent(heartbeat(health));
    expect(((await status(handle)).health as { chats: unknown[] }).chats).toHaveLength(1);

    await handle.hub!.handleWatchdogEvent({ slot: "hub:sb-1", sandboxId: "sb-1", event: "idle" });
    expect((await status(handle)).health).toBeUndefined();
    handle.hub!.sweepVmHealth();
    await handle.hub!.wakeHubSandbox("sb-1");
    expect((await status(handle)).health).toMatchObject({ class: "unknown", chats: [] });
  });
});

describe("Hub automatic disk growth (autoGrowDisk)", () => {
  type ResizeCall = { id: string; target: number; phase: string | undefined };
  /**
   * Gives the Hub's provider InstaBox's `resize-disk` capability and a scripted `resizeDisk`
   * (by default it grows online from `diskGiB`). Returns the calls it got.
   */
  function enableDiskGrowth(
    handle: SentinelServerHandle,
    impl?: (call: ResizeCall, n: number) => Promise<ResizeDiskResult> | ResizeDiskResult,
    diskGiB = { current: 20 },
  ) {
    const provider = (handle.hub as unknown as { boat: SandboxProvider }).boat;
    (provider.capabilities as Set<string>).add("resize-disk");
    const calls: ResizeCall[] = [];
    provider.resizeDisk = async (id, target) => {
      const call = { id, target, phase: handle.state.getHubSandbox(id)?.phase };
      calls.push(call);
      if (impl) return impl(call, calls.length);
      const previousDiskGiB = diskGiB.current;
      diskGiB.current = Math.max(diskGiB.current, target);
      return { ok: true, previousDiskGiB, diskGiB: diskGiB.current };
    };
    return { calls, diskGiB };
  }

  const diskPressure = (detail: Record<string, unknown> = {}, sandboxId = "sb-1") => ({
    slot: `hub:${sandboxId}`,
    sandboxId,
    event: "disk-pressure" as const,
    detail: { reason: "threshold-pct", path: "/data", usedPct: 91.2, availGiB: 1.7, totalGiB: 19.5, sustainedSecs: 16, ...detail },
  });

  /** A running run the VM's projection confirms (status running, its provider turn running). */
  const runningProjection = (runId: string) => ({
    runs: [{ id: runId, status: "running", activeAttemptId: `${runId}-a1` }],
    providerTurns: [{ id: `${runId}-t1`, runAttemptId: `${runId}-a1`, status: "running" }],
  });

  function seedDiskChats(handle: SentinelServerHandle, vm: ReturnType<typeof startFakeVm>) {
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-live", projectId, true));
    seedThread(handle, "sb-1", threadRow("thread-idle", projectId, false));
    seedThread(handle, "sb-1", threadRow("thread-completed", projectId, false, { status: "completed", latestRunId: "run-done" }));
    seedThread(handle, "sb-1", threadRow("thread-interrupted", projectId, false, { status: "interrupted" }));
    seedThread(handle, "sb-1", threadRow("thread-waiting", projectId, true, {
      status: "waiting",
      pendingRuntimeRequest: { kind: "approval", blocking: true },
    }));
    seedThread(handle, "sb-1", threadRow("thread-archived", projectId, true, { archivedAt: new Date().toISOString() }));
    seedThread(handle, "sb-1", threadRow("thread-child", projectId, true, {
      lineage: { parentThreadId: "thread-live", relationshipToParent: "subagent", rootThreadId: "thread-live" },
    }));
    // The Hub's row still says running, but the VM's run already finished: never steered
    seedThread(handle, "sb-1", threadRow("thread-just-done", projectId, true));
    vm.projections.set("thread-live", runningProjection("run-thread-live"));
    vm.projections.set("thread-child", runningProjection("run-thread-child"));
    vm.projections.set("thread-archived", runningProjection("run-thread-archived"));
    vm.projections.set("thread-waiting", runningProjection("run-thread-waiting"));
    vm.projections.set("thread-just-done", { runs: [{ id: "run-thread-just-done", status: "completed" }], providerTurns: [] });
  }

  test("online growth: stored, logged, and a steer notice only into running top-level chats (never idle, finished, waiting or subagent ones)", async () => {
    const { handle, boat, vm, cfg, dir } = await setupHub((c) => {
      delete c.boat.autoUpsize;
    });
    const disk = enableDiskGrowth(handle);
    seedDiskChats(handle, vm);
    const logs: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      await handle.hub!.handleWatchdogEvent(diskPressure());
    } finally {
      console.log = log;
    }

    expect(disk.calls).toEqual([{ id: "sb-1", target: 40, phase: "running" }]);
    expect(boat.stopped).toEqual([]);
    const record = handle.state.getHubSandbox("sb-1")!;
    expect(record).toMatchObject({ phase: "running", diskGiB: 40, diskGrownFromGiB: 20, diskGrowCount: 1 });
    expect(typeof record.diskGrownAt).toBe("string");
    expect(logs).toContain(`[hub] sandbox sb-1 (my-app) disk expanded online 20 -> 40 GiB (/data 91% full, 1.7 GiB free)`);

    expect(vm.dispatches.map((d) => d.threadId)).toEqual(["thread-live"]);
    const sent = vm.dispatches[0]!;
    expect(sent).toEqual({
      type: "message.dispatch",
      commandId: `cmd_disk_grow_sb-1_thread-live_${record.diskGrownAt}`,
      messageId: `msg_disk_grow_sb-1_thread-live_${record.diskGrownAt}`,
      threadId: "thread-live",
      text:
        "[t3-sentinel] This chat's sandbox disk (/data) was automatically expanded online from 20 GiB to 40 GiB " +
        "(/data 91% full, 1.7 GiB free; no restart). Your running processes, worktree, and files were not interrupted — continue normally.",
      attachments: [],
      dispatchMode: { type: "steer_active", targetRunId: "run-thread-live" },
      createdBy: "agent",
      creationSource: "mcp",
    });
    // T3 re-picks the run (and starts a turn when none is active) under a deliveryIntent, and refuses a
    // `notification` on anything but its own queued messages: the steer carries neither
    expect(sent).not.toHaveProperty("deliveryIntent");
    expect(sent).not.toHaveProperty("notification");

    // A Hub restart keeps the disk size and its growth
    const reloaded = new StateStore(dir, cfg);
    expect(reloaded.getHubSandbox("sb-1")).toMatchObject({ diskGiB: 40, diskGrownFromGiB: 20, diskGrownAt: record.diskGrownAt, diskGrowCount: 1 });
  });

  test("the next report steps from the stored size (20 -> 40 -> 60), capped at maxGiB; at the cap the watchdog is told to stop", async () => {
    const { handle } = await setupHub((c) => {
      c.boat.autoGrowDisk = { maxGiB: 50 };
    });
    const disk = enableDiskGrowth(handle);
    await handle.hub!.handleWatchdogEvent(diskPressure());
    // The filesystem shows ext4's ~1.5 % less than the disk: the stored size wins over the rounded report
    await handle.hub!.handleWatchdogEvent(diskPressure({ totalGiB: 39.4 }));
    expect(disk.calls.map((c) => c.target)).toEqual([40, 50]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ diskGiB: 50, diskGrownFromGiB: 40, diskGrowCount: 2 });

    expect(handle.hub!.watchdogEventAck(diskPressure({ totalGiB: 49.3 }))).toEqual({ stopDiskGrow: true });
    await handle.hub!.handleWatchdogEvent(diskPressure({ totalGiB: 49.3 }));
    expect(disk.calls).toHaveLength(2);
    const direct = await handle.hub!.growHubSandboxDisk("sb-1", { trigger: "test" });
    expect(direct).toMatchObject({ ok: false, skipped: "at-max-disk" });
  });

  test("notifyChat false grows the disk without telling any chat", async () => {
    const { handle, vm } = await setupHub((c) => {
      c.boat.autoGrowDisk = { notifyChat: false };
    });
    const disk = enableDiskGrowth(handle);
    seedDiskChats(handle, vm);
    await handle.hub!.handleWatchdogEvent(diskPressure());
    expect(disk.calls).toHaveLength(1);
    expect(handle.state.getHubSandbox("sb-1")?.diskGiB).toBe(40);
    expect(vm.dispatches).toEqual([]);
  });

  test("simultaneous reports share one growth", async () => {
    const { handle } = await setupHub();
    const release = gate();
    const disk = enableDiskGrowth(handle, async (call) => {
      await release.promise;
      return { ok: true, previousDiskGiB: 20, diskGiB: call.target };
    });
    const first = handle.hub!.growHubSandboxDisk("sb-1", { trigger: "a", reportedTotalGiB: 19.5 });
    const second = handle.hub!.growHubSandboxDisk("sb-1", { trigger: "b", reportedTotalGiB: 19.5 });
    await handle.hub!.handleWatchdogEvent(diskPressure());
    release.open();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(disk.calls).toHaveLength(1);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ diskGiB: 40, diskGrowCount: 1 });
  });

  test("a plan or quota refusal is permanent: never tried again, and the watchdog is told to stop reporting", async () => {
    const { handle } = await setupHub();
    const disk = enableDiskGrowth(handle, () => ({ ok: false, permanent: true, reason: "instabox PATCH failed with 403 [plan_limit_exceeded]" }));
    expect(handle.hub!.watchdogEventAck(diskPressure())).toEqual({});
    await handle.hub!.handleWatchdogEvent(diskPressure());
    expect(handle.hub!.watchdogEventAck(diskPressure())).toEqual({ stopDiskGrow: true });
    await handle.hub!.handleWatchdogEvent(diskPressure());
    expect(disk.calls).toHaveLength(1);
    expect(handle.state.getHubSandbox("sb-1")?.diskGiB ?? null).toBeNull();
    // An operator can still force one through the Control API path
    const forced = await handle.hub!.growHubSandboxDisk("sb-1", { trigger: "control-api", force: true });
    expect(forced).toMatchObject({ ok: false, permanent: true });
    expect(disk.calls).toHaveLength(2);
  });

  test("a transient failure backs off (15 min by default) without stopping the watchdog, then retries", async () => {
    const { handle } = await setupHub();
    let fail = true;
    const disk = enableDiskGrowth(handle, (call) =>
      fail ? { ok: false, permanent: false, reason: "instabox PATCH failed with 503" } : { ok: true, previousDiskGiB: 20, diskGiB: call.target },
    );
    await handle.hub!.handleWatchdogEvent(diskPressure());
    expect(handle.hub!.watchdogEventAck(diskPressure())).toEqual({});
    await handle.hub!.handleWatchdogEvent(diskPressure());
    expect(disk.calls).toHaveLength(1);
    expect(handle.hub!.failedDiskGrowRetryMs).toBe(15 * 60_000);
    // The backoff has passed
    const failed = (handle.hub as unknown as { failedDiskGrows: Map<string, { retryAtMs: number }> }).failedDiskGrows;
    failed.get("sb-1")!.retryAtMs = Date.now() - 1;
    fail = false;
    await handle.hub!.handleWatchdogEvent(diskPressure());
    expect(disk.calls).toHaveLength(2);
    expect(handle.state.getHubSandbox("sb-1")?.diskGiB).toBe(40);
  });

  test("grow_needs_stop: the VM stops (shown as expanding its disk, chats preparing), grows, starts and its interrupted chats continue", async () => {
    const { handle, boat, vm } = await setupHub((c) => {
      delete c.boat.autoUpsize;
    });
    const projectId = handle.state.getHub()!.projectIds["my-app"];
    seedThread(handle, "sb-1", threadRow("thread-live", projectId, true, { latestRunId: "run-thread-live" }));
    seedThread(handle, "sb-1", threadRow("thread-idle", projectId, false));
    const stopped = gate();
    let sleepReasonSeen: string | null | undefined;
    let servedWhileStopped: Record<string, unknown> | undefined;
    let mcpStep: unknown;
    const disk = enableDiskGrowth(handle, async (call, n) => {
      if (n === 1) return { ok: false, needsStop: true, reason: "instabox PATCH failed with 409 [grow_needs_stop]" };
      if (n === 2) {
        sleepReasonSeen = handle.state.getHubSandbox("sb-1")?.sleepReason;
        servedWhileStopped = served(handle, "thread-live");
        const mcp = (handle.hub as unknown as { mcp: { sandboxMcpView(sb: HubSandboxRecord): Record<string, unknown> } }).mcp;
        mcpStep = mcp.sandboxMcpView(handle.state.getHubSandbox("sb-1")!).step;
        stopped.open();
        return { ok: true, previousDiskGiB: 20, diskGiB: call.target };
      }
      return { ok: true, previousDiskGiB: call.target, diskGiB: call.target };
    });

    const result = await handle.hub!.growHubSandboxDisk("sb-1", { trigger: "/data 96% full, 0.8 GiB free", reportedTotalGiB: 19.5 });
    await stopped.promise;
    expect(result).toMatchObject({ ok: true, previousDiskGiB: 20, diskGiB: 40, grew: true, mode: "stop-start", notifiedThreadIds: ["thread-live"] });
    // Grown while stopped, then checked once more after the start (the guest filesystem)
    expect(disk.calls.map((c) => [c.target, c.phase])).toEqual([
      [40, "running"],
      [40, "sleeping"],
      [40, "running"],
    ]);
    expect(boat.stopped).toEqual(["sb-1"]);
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "large" }]);
    expect(sleepReasonSeen).toBe("Expanding disk /data from 20 GiB to 40 GiB (/data 96% full, 0.8 GiB free)");
    expect(servedWhileStopped).toMatchObject({ status: "preparing" });
    expect(mcpStep).toBe("Expanding disk /data from 20 GiB to 40 GiB (/data 96% full, 0.8 GiB free)");

    const record = handle.state.getHubSandbox("sb-1")!;
    expect(record).toMatchObject({ phase: "running", diskGiB: 40, diskGrownFromGiB: 20, diskGrowCount: 1, size: "large" });
    expect(vm.dispatches.map((d) => d.threadId)).toEqual(["thread-live"]);
    const sent = vm.dispatches[0]!;
    expect(sent.dispatchMode).toEqual({ type: "start_immediately" });
    expect(String(sent.text)).toStartWith(
      "[t3-sentinel] This chat's sandbox disk (/data) was automatically expanded from 20 GiB to 40 GiB (/data 96% full, 0.8 GiB free). ",
    );
    expect(String(sent.text)).toContain("git status");
    expect(sent.commandId).toBe(`cmd_upsize_continue_sb-1_thread-live_${record.diskGrownAt}`);
  });

  test("grow_needs_stop with allowStopFallback false leaves the VM running", async () => {
    const { handle, boat } = await setupHub((c) => {
      c.boat.autoGrowDisk = { allowStopFallback: false };
    });
    const disk = enableDiskGrowth(handle, () => ({ ok: false, needsStop: true, reason: "409 [grow_needs_stop]" }));
    const result = await handle.hub!.growHubSandboxDisk("sb-1", { trigger: "test", reportedTotalGiB: 19.5 });
    expect(result).toMatchObject({ ok: false, skipped: "needs-stop-disabled" });
    expect(disk.calls).toHaveLength(1);
    expect(boat.stopped).toEqual([]);
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("running");
  });

  test("a growth that fails while stopped still starts the VM and continues its chats; the failure is held back", async () => {
    const { handle, boat, vm } = await setupHub((c) => {
      delete c.boat.autoUpsize;
    });
    seedThread(handle, "sb-1", threadRow("thread-live", handle.state.getHub()!.projectIds["my-app"], true));
    enableDiskGrowth(handle, (_call, n) =>
      n === 1
        ? { ok: false, needsStop: true, reason: "409 [grow_needs_stop]" }
        : { ok: false, permanent: true, reason: "instabox PATCH failed with 403 [plan_limit_exceeded]" },
    );
    const result = await handle.hub!.growHubSandboxDisk("sb-1", { trigger: "test", reportedTotalGiB: 19.5 });
    expect(result).toMatchObject({ ok: false, permanent: true });
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "large" }]);
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ phase: "running" });
    expect(handle.state.getHubSandbox("sb-1")?.diskGiB ?? null).toBeNull();
    expect(String(vm.dispatches[0]?.text)).toStartWith(
      "[t3-sentinel] This chat's sandbox VM was restarted to expand its disk (/data) to 40 GiB (test), but the disk could not grow; it keeps its current size. ",
    );
    expect(handle.hub!.watchdogEventAck(diskPressure())).toEqual({ stopDiskGrow: true });
  });

  test("an upsize waits out a disk growth's restart instead of racing it", async () => {
    const { handle, boat } = await setupHub();
    const release = gate();
    enableDiskGrowth(handle, async (call, n) => {
      if (n === 1) return { ok: false, needsStop: true, reason: "409 [grow_needs_stop]" };
      if (n === 2) await release.promise;
      return { ok: true, previousDiskGiB: 20, diskGiB: call.target };
    });
    const growth = handle.hub!.growHubSandboxDisk("sb-1", { trigger: "test", reportedTotalGiB: 19.5 });
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");
    const upsize = await handle.hub!.upsizeHubSandbox("sb-1", "xlarge", { trigger: "test" });
    expect(upsize).toMatchObject({ ok: false, skipped: "invalid-phase" });
    release.open();
    expect(await growth).toMatchObject({ ok: true, mode: "stop-start" });
    expect(boat.resumed).toEqual([{ id: "sb-1", size: "large" }]);
  });

  test("a provider that cannot grow disks (Boat): the watchdog is told to stop and nothing is resized", async () => {
    const { handle } = await setupHub();
    expect(handle.hub!.watchdogEventAck(diskPressure())).toEqual({ stopDiskGrow: true });
    await handle.hub!.handleWatchdogEvent(diskPressure());
    expect(await handle.hub!.growHubSandboxDisk("sb-1", { trigger: "test", force: true })).toMatchObject({
      ok: false,
      skipped: "unsupported-provider",
    });
    // Other events keep their own answers
    expect(handle.hub!.watchdogEventAck({ slot: "hub:sb-1", sandboxId: "sb-1", event: "heartbeat" })).toEqual({});
  });

  test("per-project autoGrowDisk false: reports are ignored and the watchdog is told to stop", async () => {
    const { handle } = await setupHub((c) => {
      c.projects["my-app"].autoGrowDisk = false;
    });
    const disk = enableDiskGrowth(handle);
    expect(handle.hub!.watchdogEventAck(diskPressure())).toEqual({ stopDiskGrow: true });
    await handle.hub!.handleWatchdogEvent(diskPressure());
    expect(disk.calls).toEqual([]);
  });

  test("a wake writes the resolved autoGrowDisk thresholds to the watchdog's boot secrets (only where disks can grow)", async () => {
    const { handle, boat } = await setupHub();
    handle.state.updateHubSandbox("sb-1", (s) => {
      s.phase = "sleeping";
    });
    await handle.hub!.wakeHubSandbox("sb-1");
    expect(bootSecrets(boat).at(-1)).not.toHaveProperty("autoGrowDisk");

    enableDiskGrowth(handle);
    handle.state.updateHubSandbox("sb-1", (s) => {
      s.phase = "sleeping";
    });
    await handle.hub!.wakeHubSandbox("sb-1");
    expect(bootSecrets(boat).at(-1)?.autoGrowDisk).toEqual({
      path: "/data",
      thresholdPct: 85,
      minFreeGiB: 2,
      stepGiB: 20,
      maxGiB: 100,
      sustainSecs: 15,
      cooldownSecs: 120,
      notifyChat: true,
      allowStopFallback: true,
    });
  });

  test("POST /api/hub/sandboxes/:id/grow-disk validates, 404s, grows, and status shows the disk", async () => {
    const { handle, cfg } = await setupHub();
    const base = `http://127.0.0.1:${handle.server.port}`;
    const headers = { host: cfg.controlHost, authorization: `Bearer ${cfg.controlSecret}`, "content-type": "application/json" };
    const post = (sandboxId: string, body?: string) =>
      fetch(`${base}/api/hub/sandboxes/${encodeURIComponent(sandboxId)}/grow-disk`, { method: "POST", headers, body });

    const unsupported = await post("sb-1");
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({ ok: false, skipped: "unsupported-provider" });

    const disk = enableDiskGrowth(handle);
    expect((await post("sb-1", "{bad")).status).toBe(400);
    expect((await post("sb-1", JSON.stringify({ diskGiB: 30.5 }))).status).toBe(400);
    expect((await post("sb-1", JSON.stringify({ diskGiB: 2048 }))).status).toBe(400);
    expect((await post("missing-sb", "{}")).status).toBe(404);
    const unauthorized = await fetch(`${base}/api/hub/sandboxes/sb-1/grow-disk`, { method: "POST", headers: { host: cfg.controlHost } });
    expect(unauthorized.status).toBe(401);

    const stepped = await post("sb-1");
    expect(stepped.status).toBe(200);
    expect(await stepped.json()).toMatchObject({ ok: true, previousDiskGiB: 20, diskGiB: 20, grew: false });
    const explicit = await post("sb-1", JSON.stringify({ diskGiB: 64 }));
    expect(await explicit.json()).toMatchObject({ ok: true, previousDiskGiB: 20, diskGiB: 64, grew: true, mode: "online" });
    expect(disk.calls.map((c) => c.target)).toEqual([20, 64]);

    const status = (await (await fetch(`${base}/api/status`, { headers })).json()) as { hub?: { sandboxes?: Array<Record<string, unknown>> } };
    const listed = JSON.stringify(status);
    expect(listed).toContain('"diskGiB":64');
    expect(listed).toContain('"diskGrownFromGiB":20');
  });
});

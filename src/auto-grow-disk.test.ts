import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AUTO_GROW_DISK, loadConfig, resolveAutoGrowDiskConfig, type SentinelConfig } from "./config.ts";
import { loadWatchdogDeclarations } from "./testing/watchdog-script.ts";
import {
  diskStatsFromStatfs,
  evaluateWatchdogDisk,
  type StatfsLike,
  type WatchdogDiskConfig,
  type WatchdogDiskInput,
  type WatchdogDiskStats,
} from "./watchdog-disk.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const GIB = 1024 ** 3;
const BSIZE = 4096;
/** statfs of a filesystem of `totalGiB` with `usedGiB` used and `reservedGiB` held back for root. */
const statfs = (totalGiB: number, usedGiB: number, reservedGiB = 0): StatfsLike => {
  const blocks = Math.round((totalGiB * GIB) / BSIZE);
  const bfree = blocks - Math.round((usedGiB * GIB) / BSIZE);
  return { bsize: BSIZE, blocks, bfree, bavail: bfree - Math.round((reservedGiB * GIB) / BSIZE) };
};
const disk = (totalGiB: number, usedGiB: number, reservedGiB = 0): WatchdogDiskStats =>
  diskStatsFromStatfs("/data", statfs(totalGiB, usedGiB, reservedGiB));
const input = (patch: Partial<WatchdogDiskInput> = {}): WatchdogDiskInput => ({
  now: 100_000,
  disk: disk(19.5, 17), // 87 % used, 2.5 GiB free
  pressureSince: null,
  lastGrowAt: null,
  lastGrowTotalGiB: null,
  growDisabled: false,
  ...patch,
});
const cfg: WatchdogDiskConfig = { ...DEFAULT_AUTO_GROW_DISK };

describe("diskStatsFromStatfs (what the watchdog reads with fs.statfsSync)", () => {
  test("matches df -B1 on the real 20 GiB InstaBox /data (Use% as a non-root user)", () => {
    // statfs of /data on an InstaBox VM, 2026-12-16 (df: 20957446144 size, 8.1G used, 42% — df rounds up)
    const real = diskStatsFromStatfs("/data", { bsize: 4096, blocks: 5116564, bfree: 2994007, bavail: 2989911 });
    expect(real).toEqual({ path: "/data", totalGiB: 19.52, usedGiB: 8.1, availGiB: 11.41, usedPct: 41.5 });
  });

  test("ext4 reserved blocks count as unavailable: used % is of what a user can fill, like df", () => {
    const reserved = disk(100, 90, 5);
    expect(reserved.availGiB).toBe(5);
    expect(reserved.usedPct).toBe(94.7); // 90 / (90 + 5), not 90 / 100
    expect(diskStatsFromStatfs("/x", { bsize: 4096, blocks: 0, bfree: 0, bavail: 0 }).usedPct).toBeNull();
  });
});

describe("evaluateWatchdogDisk", () => {
  test("no disk read, or no pressure: nothing, and the pressure timer resets", () => {
    expect(evaluateWatchdogDisk(cfg, input({ disk: null, pressureSince: 1 }))).toEqual({ pressureSince: null, pressure: false, held: null, trigger: null });
    expect(evaluateWatchdogDisk(cfg, input({ disk: disk(19.5, 10), pressureSince: 1 }))).toMatchObject({ pressureSince: null, pressure: false });
  });

  test("usedPct >= thresholdPct triggers only after sustainSecs of continuous pressure", () => {
    const first = evaluateWatchdogDisk(cfg, input());
    expect(first).toMatchObject({ pressure: true, pressureSince: 100_000, held: "sustain", trigger: null });
    const early = evaluateWatchdogDisk(cfg, input({ now: 114_999, pressureSince: first.pressureSince }));
    expect(early.trigger).toBeNull();
    const due = evaluateWatchdogDisk(cfg, input({ now: 115_000, pressureSince: first.pressureSince }));
    expect(due.trigger).toEqual({
      reason: "threshold-pct",
      detail: { reason: "threshold-pct", path: "/data", usedPct: 87.2, availGiB: 2.5, totalGiB: 19.5, sustainedSecs: 15 },
    });
    // A dip below the threshold restarts the window
    expect(evaluateWatchdogDisk(cfg, input({ disk: disk(19.5, 15), pressureSince: 100_000, now: 200_000 })).pressureSince).toBeNull();
    expect(evaluateWatchdogDisk({ ...cfg, thresholdPct: 90 }, input({ now: 200_000, pressureSince: 100_000 })).pressure).toBe(false);
  });

  test("minFreeGiB triggers on little free space below the threshold %, unless 0", () => {
    // 84 % used (under the 85 % threshold) but only 1.8 GiB free
    const lowFree = { path: "/data", totalGiB: 60, usedGiB: 49, availGiB: 1.8, usedPct: 84 };
    const held = evaluateWatchdogDisk({ ...cfg, maxGiB: 200 }, input({ disk: lowFree }));
    expect(held).toMatchObject({ pressure: true, held: "sustain" });
    expect(evaluateWatchdogDisk({ ...cfg, maxGiB: 200 }, input({ disk: lowFree, pressureSince: 80_000 })).trigger?.reason).toBe("min-free-gib");
    expect(evaluateWatchdogDisk({ ...cfg, maxGiB: 200, minFreeGiB: 0 }, input({ disk: lowFree })).pressure).toBe(false);
  });

  test("critical (>= 95 % used or <= 1 GiB free) triggers at once, without waiting sustainSecs", () => {
    const fullPct = evaluateWatchdogDisk(cfg, input({ disk: disk(19.5, 18.6) }));
    expect(fullPct.trigger?.reason).toBe("critical");
    expect(fullPct.trigger?.detail).toMatchObject({ sustainedSecs: 0 });
    const oneGiBFree = { path: "/data", totalGiB: 40, usedGiB: 30, availGiB: 1, usedPct: 86 };
    expect(evaluateWatchdogDisk(cfg, input({ disk: oneGiBFree })).trigger?.reason).toBe("critical");
    expect(evaluateWatchdogDisk({ ...cfg, sustainSecs: 3600 }, input({ disk: disk(19.5, 19.5) })).trigger?.reason).toBe("critical");
  });

  test("cooldown after a report; skipped once the disk grew since and filled again", () => {
    const reported = { lastGrowAt: 100_000, lastGrowTotalGiB: 19.5 };
    const critical = disk(19.5, 19);
    expect(evaluateWatchdogDisk(cfg, input({ ...reported, disk: critical, now: 150_000 }))).toMatchObject({ held: "cooldown", trigger: null });
    expect(evaluateWatchdogDisk(cfg, input({ ...reported, disk: critical, now: 220_000 })).trigger?.reason).toBe("critical");
    // Grown to 40 GiB and already full again inside the cooldown: report at once
    expect(evaluateWatchdogDisk(cfg, input({ ...reported, disk: disk(39.4, 38.5), now: 150_000 })).trigger?.reason).toBe("critical");
  });

  test("maxGiB cap and a Hub stopDiskGrow hold reports back for good", () => {
    expect(evaluateWatchdogDisk({ ...cfg, maxGiB: 40 }, input({ disk: disk(39.6, 39.5) }))).toMatchObject({ held: "at-max", trigger: null });
    expect(evaluateWatchdogDisk(cfg, input({ disk: disk(100, 99) }))).toMatchObject({ held: "at-max", trigger: null });
    expect(evaluateWatchdogDisk(cfg, input({ disk: disk(19.5, 19.4), growDisabled: true }))).toMatchObject({ held: "disabled", pressure: true });
  });

  test("multi-step: a filling disk is reported at 20, 40 and 60 GiB, then held at maxGiB 60", () => {
    const steps = { ...cfg, maxGiB: 60, stepGiB: 20 };
    let state = { pressureSince: null as number | null, lastGrowAt: null as number | null, lastGrowTotalGiB: null as number | null };
    const reportedAt: number[] = [];
    let totalGiB = 19.5;
    let now = 0;
    for (let tick = 0; tick < 400 && now < 2_000_000; tick++, now += 5_000) {
      const used = Math.min(totalGiB, 15 + now / 40_000); // ~0.125 GiB/s of build output
      const evaluation = evaluateWatchdogDisk(steps, input({ now, disk: disk(totalGiB, used), ...state }));
      state = { ...state, pressureSince: evaluation.pressureSince };
      if (evaluation.trigger) {
        reportedAt.push(Math.round(totalGiB));
        state = { ...state, lastGrowAt: now, lastGrowTotalGiB: totalGiB };
        totalGiB = Math.min(60, Math.round(totalGiB) + 20) - 0.5; // the Hub grows it; ext4 shows ~0.5 GiB less
      }
      if (evaluation.held === "at-max") break;
    }
    expect(reportedAt).toEqual([20, 40]);
    expect(Math.round(totalGiB)).toBe(60);
  });
});

describe("scripts/watchdog.mjs disk mirror", () => {
  const mirror = () =>
    loadWatchdogDeclarations<{
      diskStatsFromStatfs: typeof diskStatsFromStatfs;
      evaluateWatchdogDisk: typeof evaluateWatchdogDisk;
    }>([
      "GIB",
      "DEFAULT_DISK_PATH",
      "DEFAULT_DISK_THRESHOLD_PCT",
      "DEFAULT_DISK_MIN_FREE_GIB",
      "DEFAULT_DISK_MAX_GIB",
      "DEFAULT_DISK_SUSTAIN_SECS",
      "DEFAULT_DISK_COOLDOWN_SECS",
      "DISK_CRITICAL_PCT",
      "DISK_CRITICAL_FREE_GIB",
      "roundTo",
      "diskStatsFromStatfs",
      "evaluateWatchdogDisk",
    ]);

  test("diskStatsFromStatfs and evaluateWatchdogDisk agree with src/watchdog-disk.ts", () => {
    const wd = mirror();
    const statfsCases = [statfs(19.5, 8.1), statfs(100, 90, 5), statfs(40, 39.99), { bsize: 4096, blocks: 0, bfree: 0, bavail: 0 }];
    for (const s of statfsCases) expect(wd.diskStatsFromStatfs("/data", s)).toEqual(diskStatsFromStatfs("/data", s));

    const configs: WatchdogDiskConfig[] = [
      {},
      cfg,
      { ...cfg, thresholdPct: 50, minFreeGiB: 0, sustainSecs: 0 },
      { ...cfg, maxGiB: 40, cooldownSecs: 10, path: "/data/home" },
    ];
    const inputs = [
      input(),
      input({ disk: null }),
      input({ now: 115_000, pressureSince: 100_000 }),
      input({ disk: disk(19.5, 10) }),
      input({ disk: disk(19.5, 19) }),
      input({ disk: { path: "/data", totalGiB: 60, usedGiB: 49, availGiB: 1.8, usedPct: 84 }, pressureSince: 1 }),
      input({ disk: disk(19.5, 19), lastGrowAt: 90_000, lastGrowTotalGiB: 19.5 }),
      input({ disk: disk(39.4, 38.9), lastGrowAt: 90_000, lastGrowTotalGiB: 19.5 }),
      input({ disk: disk(99.5, 99) }),
      input({ disk: disk(19.5, 19.4), growDisabled: true }),
    ];
    for (const config of configs) {
      for (const sample of inputs) expect(wd.evaluateWatchdogDisk(config, sample)).toEqual(evaluateWatchdogDisk(config, sample));
    }
  });

  /** `checkDisk` lifted from the script, with statfs and the callback stubbed. Returns the callbacks it sent. */
  function watchdogCheckDisk(opts: { stats: () => StatfsLike; answer?: () => Record<string, unknown> | null; ok?: () => boolean; config?: Record<string, unknown> }) {
    const sent: Array<{ event: string; detail: Record<string, unknown> }> = [];
    const logs: string[] = [];
    const fns = loadWatchdogDeclarations<{ checkDisk: (now: number) => Promise<void> }>(
      [
        "GIB",
        "DEFAULT_DISK_PATH",
        "DEFAULT_DISK_THRESHOLD_PCT",
        "DEFAULT_DISK_MIN_FREE_GIB",
        "DEFAULT_DISK_MAX_GIB",
        "DEFAULT_DISK_SUSTAIN_SECS",
        "DEFAULT_DISK_COOLDOWN_SECS",
        "DISK_CRITICAL_PCT",
        "DISK_CRITICAL_FREE_GIB",
        "DISK_NOTIFY_RETRY_MS",
        "roundTo",
        "diskStatsFromStatfs",
        "evaluateWatchdogDisk",
        "readDiskStats",
        "checkDisk",
      ],
      {
        autoGrowDiskConfig: opts.config ?? { ...DEFAULT_AUTO_GROW_DISK },
        statfsSync: (path: string) => {
          if (path !== "/data") throw new Error(`unexpected path ${path}`);
          return opts.stats();
        },
        notifySentinel: async (event: string, detail: Record<string, unknown>, answer: { body?: unknown }) => {
          sent.push({ event, detail });
          if (answer) answer.body = opts.answer?.() ?? { accepted: true };
          return opts.ok?.() ?? true;
        },
        log: (...args: unknown[]) => logs.push(args.join(" ")),
        logThrottled: (_key: string, ...args: unknown[]) => logs.push(args.join(" ")),
        diskPressureSince: null,
        lastDiskGrowAt: null,
        lastDiskGrowTotalGiB: null,
        diskGrowDisabled: false,
        lastDiskNotifyAttemptAt: 0,
        diskNotifyInFlight: false,
      },
    );
    return { checkDisk: fns.checkDisk, sent, logs };
  }

  test("checkDisk reports a sustained full disk once per cooldown, with the statfs facts", async () => {
    const wd = watchdogCheckDisk({ stats: () => statfs(19.5, 17) });
    await wd.checkDisk(1_000_000);
    expect(wd.sent).toEqual([]);
    await wd.checkDisk(1_016_000);
    expect(wd.sent).toEqual([
      { event: "disk-pressure", detail: { reason: "threshold-pct", path: "/data", usedPct: 87.2, availGiB: 2.5, totalGiB: 19.5, sustainedSecs: 16 } },
    ]);
    await wd.checkDisk(1_050_000);
    expect(wd.sent).toHaveLength(1);
    await wd.checkDisk(1_137_000);
    expect(wd.sent).toHaveLength(2);
  });

  test("checkDisk retries a failed callback after 15s, and stops for good on stopDiskGrow", async () => {
    let ok = false;
    let answer: Record<string, unknown> = { accepted: true };
    const wd = watchdogCheckDisk({ stats: () => statfs(19.5, 19.2), ok: () => ok, answer: () => answer });
    await wd.checkDisk(0 + 1);
    expect(wd.sent).toHaveLength(1);
    await wd.checkDisk(10_000);
    expect(wd.sent).toHaveLength(1);
    ok = true;
    answer = { accepted: true, stopDiskGrow: true };
    await wd.checkDisk(16_001);
    expect(wd.sent).toHaveLength(2);
    expect(wd.logs.at(-1)).toContain("will not grow it further");
    await wd.checkDisk(500_000);
    await wd.checkDisk(900_000);
    expect(wd.sent).toHaveLength(2);
  });

  test("checkDisk does nothing without an autoGrowDisk config (Boat, or disabled)", async () => {
    const fns = loadWatchdogDeclarations<{ checkDisk: (now: number) => Promise<void> }>(["checkDisk"], {
      autoGrowDiskConfig: null,
      diskNotifyInFlight: false,
      notifySentinel: () => {
        throw new Error("must not report");
      },
    });
    await fns.checkDisk(1);
  });

  test("the tick checks the disk before T3's SQLite; statfs only, and the heartbeat carries the disk", () => {
    const script = readFileSync(join(import.meta.dir, "..", "scripts", "watchdog.mjs"), "utf8");
    expect(script).toContain('import { existsSync, readFileSync, realpathSync, statfsSync, writeFileSync } from "node:fs";');
    const tickStart = script.indexOf("lastTickAt = now;");
    const diskCheck = script.indexOf("await checkDisk(now);", tickStart);
    expect(diskCheck).toBeGreaterThan(tickStart);
    expect(diskCheck).toBeLessThan(script.indexOf("readDbActivity();", tickStart));
    const check = script.slice(script.indexOf("async function checkDisk("), script.indexOf("function maybeLiftAgentsMemoryHigh("));
    expect(check).toContain('notifySentinel("disk-pressure", detail, answer)');
    expect(check).toContain("answer.body.stopDiskGrow === true");
    expect(check).not.toMatch(/execFile|spawn|child_process/);
    const facts = script.slice(script.indexOf("async function readVmFacts("), script.indexOf("async function collectHealth("));
    expect(facts).toContain("const disk = readHeartbeatDisk();");
    expect(facts).toContain("...(disk ? { disk } : {})");
  });
});

describe("autoGrowDisk config", () => {
  const instabox = { capabilities: new Set(["pause", "snapshots", "private-preview", "resize-disk"]) };
  const boat = { capabilities: new Set(["pause", "snapshots"]) };

  function loadYaml(extraBoat = "", extraProject = ""): SentinelConfig {
    const dir = mkdtempSync(join(tmpdir(), "t3-auto-grow-disk-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "sentinel.yaml");
    writeFileSync(
      file,
      `domain: example.com
controlSecret: test-secret-0123456789abcdef
listenPort: 0
stateDir: ./data
hub:
  host: boat.example.com
boat:
  defaultSize: large
${extraBoat}
slots: []
projects:
  my-app:
    snapshot: env-my-app
    workdir: /home/user/my-app
${extraProject}
`,
    );
    return loadConfig(file);
  }

  test("an existing sentinel.yaml without the key: enabled with defaults on InstaBox, off on Boat and Celesto", () => {
    const cfg = loadYaml();
    expect(cfg.boat.autoGrowDisk).toBeUndefined();
    expect(resolveAutoGrowDiskConfig(cfg, cfg.projects["my-app"], instabox)).toEqual({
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
    expect(resolveAutoGrowDiskConfig(cfg, cfg.projects["my-app"], boat)).toBeNull();
    expect(resolveAutoGrowDiskConfig(cfg, cfg.projects["my-app"], { capabilities: new Set(["pause"]) })).toBeNull();
    expect(resolveAutoGrowDiskConfig(cfg, cfg.projects["my-app"], null)).toBeNull();
    // Explicitly configured on Boat still does nothing: Boat cannot grow disks
    const explicit = loadYaml("  autoGrowDisk:\n    enabled: true");
    expect(resolveAutoGrowDiskConfig(explicit, undefined, boat)).toBeNull();
  });

  test("global values, per-project field overrides, and false / enabled:false at either level", () => {
    const cfg = loadYaml(
      "  autoGrowDisk:\n    thresholdPct: 80\n    stepGiB: 30\n    maxGiB: 200\n    notifyChat: false",
      "    autoGrowDisk:\n      maxGiB: 60\n      allowStopFallback: false",
    );
    expect(resolveAutoGrowDiskConfig(cfg, undefined, instabox)).toMatchObject({ thresholdPct: 80, stepGiB: 30, maxGiB: 200, notifyChat: false });
    expect(resolveAutoGrowDiskConfig(cfg, cfg.projects["my-app"], instabox)).toMatchObject({
      thresholdPct: 80,
      stepGiB: 30,
      maxGiB: 60,
      notifyChat: false,
      allowStopFallback: false,
    });

    const off = loadYaml("  autoGrowDisk: false");
    expect(resolveAutoGrowDiskConfig(off, off.projects["my-app"], instabox)).toBeNull();
    const projectOn = loadYaml("  autoGrowDisk: false", "    autoGrowDisk:\n      maxGiB: 40");
    expect(resolveAutoGrowDiskConfig(projectOn, projectOn.projects["my-app"], instabox)).toMatchObject({ maxGiB: 40, thresholdPct: 85 });
    const projectOff = loadYaml("", "    autoGrowDisk: false");
    expect(resolveAutoGrowDiskConfig(projectOff, projectOff.projects["my-app"], instabox)).toBeNull();
    const disabledField = loadYaml("", "    autoGrowDisk:\n      enabled: false");
    expect(resolveAutoGrowDiskConfig(disabledField, disabledField.projects["my-app"], instabox)).toBeNull();
    const globalDisabledField = loadYaml("  autoGrowDisk:\n    enabled: false");
    expect(resolveAutoGrowDiskConfig(globalDisabledField, globalDisabledField.projects["my-app"], instabox)).toBeNull();
  });

  test("validation rejects out-of-range and unknown values", () => {
    expect(() => loadYaml("  autoGrowDisk:\n    thresholdPct: 50\n    stepGiB: 5\n    maxGiB: 20\n    sustainSecs: 0\n    cooldownSecs: 10\n    minFreeGiB: 0")).not.toThrow();
    expect(() => loadYaml("  autoGrowDisk:\n    thresholdPct: 99\n    stepGiB: 256\n    maxGiB: 1024\n    path: /data/home")).not.toThrow();
    const invalid = [
      "  autoGrowDisk:\n    thresholdPct: 49",
      "  autoGrowDisk:\n    thresholdPct: 100",
      "  autoGrowDisk:\n    thresholdPct: \"85\"",
      "  autoGrowDisk:\n    minFreeGiB: -1",
      "  autoGrowDisk:\n    stepGiB: 4",
      "  autoGrowDisk:\n    stepGiB: 257",
      "  autoGrowDisk:\n    stepGiB: 10.5",
      "  autoGrowDisk:\n    maxGiB: 19",
      "  autoGrowDisk:\n    maxGiB: 1025",
      "  autoGrowDisk:\n    maxGiB: 50.5",
      "  autoGrowDisk:\n    sustainSecs: -1",
      "  autoGrowDisk:\n    cooldownSecs: 9",
      "  autoGrowDisk:\n    notifyChat: yes please",
      "  autoGrowDisk:\n    allowStopFallback: 1",
      "  autoGrowDisk:\n    path: data",
      "  autoGrowDisk:\n    path: /da ta",
      "  autoGrowDisk:\n    diskGiB: 40",
      "  autoGrowDisk: true",
      "  autoGrowDisk: [1]",
    ];
    for (const extra of invalid) expect(() => loadYaml(extra)).toThrow(/autoGrowDisk/);
    expect(() => loadYaml("", "    autoGrowDisk:\n      stepGiB: 1")).toThrow(/projects\.my-app\.autoGrowDisk\.stepGiB/);
    expect(() => loadYaml("", "    autoGrowDisk: true")).toThrow(/projects\.my-app\.autoGrowDisk/);
  });
});

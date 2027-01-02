import { describe, expect, test } from "bun:test";
import { loadWatchdogDeclarations } from "./testing/watchdog-script.ts";

const TICK_SECS = 5;

/** Runs the script's own `tick` on a fake clock, with T3, Sentinel and the self-stop replaced. */
function setup(sleepAfterSecs: number, archiveGraceSecs = 20) {
  const start = 1_800_000_000_000;
  let now = start;
  const config = { sleepAfterSecs, archiveGraceSecs, deleteWhen: "archived-or-settled" };
  const world = { activeChats: 1, sentinelUp: true, t3Up: true };
  /** What the watchdog did, as `[seconds since start, what]`. */
  const notices: Array<[number, string]> = [];
  const stops: Array<[number, string]> = [];
  const at = () => (now - start) / 1000;
  const noop = () => {};
  const { tick } = loadWatchdogDeclarations<{ tick: () => Promise<void> }>(
    [
      "TICK_MS",
      "CPU_HOLD_MS",
      "MAX_SHELL_FAIL_MS",
      "IDLE_SLEEP_ENABLED",
      "ARCHIVED_BACKSTOP_SECS",
      "filterVerifiedOrphans",
      "agentWorkTransition",
      "idleBackstopDecision",
      "tick",
    ],
    {
      config,
      Date: { now: () => now },
      lastTickAt: now,
      lastActivityAt: now,
      lastUsedAt: now,
      everHadTopLevelThread: true,
      allArchivedSince: null,
      idleUnheldSince: null,
      shellFailingSince: null,
      overloadedSince: null,
      diskPressureSince: null,
      procSample: null,
      containerLoad: null,
      containerTaskSample: null,
      gitCheck: null,
      orphanCommandScanState: null,
      runawayKillState: null,
      prevEffectiveLiveIds: new Set(),
      cpuLoad: 0,
      CPU_BUSY_CORES: 1,
      log: noop,
      logThrottled: noop,
      maybeLiftAgentsMemoryHigh: noop,
      sampleContainerLoad: noop,
      checkOverload: noop,
      checkDisk: noop,
      sampleCpu: noop,
      markSawThread: noop,
      maybeSendHeartbeat: noop,
      readDbActivity: () => ({ personActed: false, sawCreatedEvent: false }),
      inspectShell: async () => {
        if (!world.t3Up) throw new Error("shell HTTP 503");
        return { activeTopLevelCount: world.activeChats, liveAgentCount: 0, waitingOnPersonCount: 0, threads: [], liveRows: [] };
      },
      unsavedWorkReport: async () => ({}),
      notifySentinel: async (event: string) => {
        notices.push([at(), event]);
        return world.sentinelUp;
      },
      stopSelfBackstop: async (reason: string) => void stops.push([at(), reason]),
    },
  );
  const run = async (secs: number) => {
    for (let left = secs; left > 0; left -= TICK_SECS) {
      now += TICK_SECS * 1000;
      await tick();
    }
  };
  return { world, notices, stops, run };
}

describe("watchdog idle sleep", () => {
  test("a positive sleepAfterSecs still asks Sentinel to sleep, and stops itself when nobody answers", async () => {
    const { world, notices, stops, run } = setup(180);
    await run(175);
    expect(notices).toEqual([]);
    world.sentinelUp = false;
    await run(5);
    expect(notices).toEqual([[180, "idle"]]);
    expect(stops).toEqual([[180, "idle-backstop"]]);
  });

  test("sleepAfterSecs 0 never sleeps on idle, with Sentinel up or down", async () => {
    const { world, notices, stops, run } = setup(0);
    await run(24 * 3600);
    world.sentinelUp = false;
    await run(24 * 3600);
    expect(notices).toEqual([]);
    expect(stops).toEqual([]);
  });

  test("sleepAfterSecs 0 still reports closed chats after the grace, and one failed notice does not stop the VM", async () => {
    const { world, notices, stops, run } = setup(0);
    await run(3600);
    Object.assign(world, { activeChats: 0, sentinelUp: false });
    await run(25); // the first tick starts the 20 s grace
    expect(notices).toEqual([[3625, "all-archived"]]);
    expect(stops).toEqual([]);
    world.sentinelUp = true;
    await run(1200);
    expect(notices.length).toBe(241);
    expect(stops).toEqual([]);
  });

  test.each([20, 1200])("sleepAfterSecs 0 with closed chats stops itself only 10 minutes past a %d s grace without Sentinel", async (grace) => {
    const { world, stops, run } = setup(0, grace);
    Object.assign(world, { activeChats: 0, sentinelUp: false });
    await run(grace + 600);
    expect(stops).toEqual([]);
    await run(5);
    expect(stops).toEqual([[grace + 605, "all-archived-sentinel-unreachable"]]);
  });

  test("sleepAfterSecs 0 keeps the backstop for a T3 that stays unreachable", async () => {
    const { world, notices, stops, run } = setup(0);
    world.t3Up = false;
    await run(20 * 60);
    expect(notices).toEqual([]);
    await run(5);
    expect(notices.map(([, event]) => event)).toEqual(["idle"]);
    expect(stops.map(([, reason]) => reason)).toEqual(["t3-unreachable"]);
  });
});

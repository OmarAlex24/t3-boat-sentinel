/**
 * Pure overload evaluator mirrored by `scripts/watchdog.mjs` (which runs inside VMs and cannot import
 * this file). Keeping the decision here testable while the VM-side script stays self-contained.
 */
export interface WatchdogOverloadConfig {
  minAvailableMemPct?: number;
  minLoadPerCpu?: number;
  highLoadPerCpu?: number;
  sustainSecs?: number;
  onOomKill?: boolean;
  /** `/proc/pressure/memory` `full avg60` at or above which memory counts as thrashing (default 50; 0 disables). */
  minMemPressureFullPct?: number;
}

export interface WatchdogOverloadInput {
  now: number;
  cpus: number;
  memTotalKb: number | null;
  memAvailableKb: number | null;
  load1: number | null;
  oomKill: number | null;
  baselineOomKill: number | null;
  /** `/proc/pressure/memory` `full avg60`/`avg300`; null (or absent) without PSI. */
  memFullAvg60?: number | null;
  memFullAvg300?: number | null;
  shellFailingSince: number | null;
  overloadedSince: number | null;
}

export interface WatchdogOverloadEvaluation {
  baselineOomKill: number | null;
  overloadedSince: number | null;
  memAvailPct: number | null;
  memAvailMb: number | null;
  pressure: boolean;
  trigger: {
    reason: "oom-kill" | "shell-unresponsive-low-mem" | "sustained-pressure" | "sustained-memory-pressure" | "sustained-high-load";
    detail: Record<string, unknown>;
  } | null;
}

const DEFAULT_MIN_AVAILABLE_MEM_PCT = 15;
const DEFAULT_MIN_LOAD_PER_CPU = 2.0;
const DEFAULT_HIGH_LOAD_PER_CPU = 3.0;
const DEFAULT_SUSTAIN_SECS = 180;
const DEFAULT_MIN_MEM_PRESSURE_FULL_PCT = 50;

export function evaluateWatchdogOverload(
  config: WatchdogOverloadConfig,
  input: WatchdogOverloadInput,
): WatchdogOverloadEvaluation {
  const minAvailableMemPct = config.minAvailableMemPct ?? DEFAULT_MIN_AVAILABLE_MEM_PCT;
  const minLoadPerCpu = config.minLoadPerCpu ?? DEFAULT_MIN_LOAD_PER_CPU;
  const highLoadPerCpu = config.highLoadPerCpu ?? Math.max(DEFAULT_HIGH_LOAD_PER_CPU, minLoadPerCpu);
  const sustainSecs = config.sustainSecs ?? DEFAULT_SUSTAIN_SECS;
  const onOomKill = config.onOomKill !== false;
  const minMemPressureFullPct = config.minMemPressureFullPct ?? DEFAULT_MIN_MEM_PRESSURE_FULL_PCT;
  const memFullAvg60 = input.memFullAvg60 ?? null;
  const memFullAvg300 = input.memFullAvg300 ?? null;

  const memAvailPct =
    input.memTotalKb !== null && input.memTotalKb > 0 && input.memAvailableKb !== null
      ? (input.memAvailableKb / input.memTotalKb) * 100
      : null;
  const memAvailMb = input.memAvailableKb !== null ? input.memAvailableKb / 1024 : null;

  let baselineOomKill = input.baselineOomKill;
  if (baselineOomKill === null && input.oomKill !== null) {
    // The first readable value is the baseline: OOM kills that predate this watchdog never trigger.
    baselineOomKill = input.oomKill;
  }
  const oomKillsDelta = input.oomKill !== null && baselineOomKill !== null ? input.oomKill - baselineOomKill : 0;
  if (onOomKill && oomKillsDelta > 0) {
    const detail = {
      reason: "oom-kill",
      oomKillsDelta,
      memAvailPct,
      memAvailMb,
      load1: input.load1,
      cpus: input.cpus,
    };
    return {
      baselineOomKill,
      overloadedSince: input.overloadedSince,
      memAvailPct,
      memAvailMb,
      pressure: false,
      trigger: { reason: "oom-kill", detail },
    };
  }

  const lowMemory = memAvailPct !== null && memAvailPct < minAvailableMemPct;
  const saturatedLoad = input.cpus > 0 && input.load1 !== null && input.load1 >= minLoadPerCpu * input.cpus;
  const highLoad =
    highLoadPerCpu > 0 && input.cpus > 0 && input.load1 !== null && input.load1 >= highLoadPerCpu * input.cpus;
  const lowMemPressure = lowMemory && (saturatedLoad || input.shellFailingSince !== null);
  // Memory stalls (swap full, or a cgroup throttled at memory.high) keep MemAvailable high while every
  // task waits on reclaim: PSI `full` sees that thrashing where the free-memory rule cannot.
  const memThrashing = minMemPressureFullPct > 0 && memFullAvg60 !== null && memFullAvg60 >= minMemPressureFullPct;
  const pressure = lowMemPressure || memThrashing || highLoad;
  if (!pressure) {
    return { baselineOomKill, overloadedSince: null, memAvailPct, memAvailMb, pressure, trigger: null };
  }

  const overloadedSince = input.overloadedSince ?? input.now;
  const sustainedMs = input.now - overloadedSince;
  if (sustainedMs < sustainSecs * 1000) {
    return { baselineOomKill, overloadedSince, memAvailPct, memAvailMb, pressure, trigger: null };
  }

  const reason =
    lowMemory && input.shellFailingSince !== null
      ? "shell-unresponsive-low-mem"
      : lowMemPressure
        ? "sustained-pressure"
        : memThrashing
          ? "sustained-memory-pressure"
          : "sustained-high-load";
  const detail = {
    reason,
    sustainedSecs: Math.floor(sustainedMs / 1000),
    memAvailPct,
    memAvailMb,
    memFullAvg60,
    memFullAvg300,
    load1: input.load1,
    cpus: input.cpus,
  };
  return {
    baselineOomKill,
    overloadedSince,
    memAvailPct,
    memAvailMb,
    pressure,
    trigger: { reason, detail },
  };
}

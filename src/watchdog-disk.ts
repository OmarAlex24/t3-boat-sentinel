/**
 * Pure disk-pressure evaluator mirrored by `scripts/watchdog.mjs` (which runs inside VMs and cannot
 * import this file): `diskStatsFromStatfs` and `evaluateWatchdogDisk` there must stay in step with
 * these (a parity test runs both).
 *
 * The watchdog reads the persistent disk with `fs.statfsSync` (no subprocess, and it still answers on
 * a full disk) and reports `disk-pressure` to the Hub, which grows the disk (`autoGrowDisk`).
 */
export interface WatchdogDiskConfig {
  path?: string;
  thresholdPct?: number;
  minFreeGiB?: number;
  maxGiB?: number;
  sustainSecs?: number;
  cooldownSecs?: number;
}

/** The fields of `fs.statfsSync` the stats need. */
export interface StatfsLike {
  bsize: number;
  blocks: number;
  bfree: number;
  bavail: number;
}

export interface WatchdogDiskStats {
  path: string;
  totalGiB: number;
  usedGiB: number;
  availGiB: number;
  /** Used share of what non-root users can fill, as `df`'s `Use%` (ext4's reserved blocks excluded); null on an empty filesystem. */
  usedPct: number | null;
}

export interface WatchdogDiskInput {
  now: number;
  /** Null when the path could not be read. */
  disk: WatchdogDiskStats | null;
  /** When the current pressure started (the previous evaluation's `pressureSince`). */
  pressureSince: number | null;
  /** When the Hub last accepted a `disk-pressure` report. */
  lastGrowAt: number | null;
  /** `totalGiB` at that report: a disk that grew since and filled again skips the cooldown. */
  lastGrowTotalGiB: number | null;
  /** The Hub answered `stopDiskGrow` (at its cap, or refused for good): never report again. */
  growDisabled: boolean;
}

export type WatchdogDiskReason = "critical" | "threshold-pct" | "min-free-gib";

export interface WatchdogDiskEvaluation {
  pressureSince: number | null;
  pressure: boolean;
  /** Why a pressure did not trigger now (null when it did, or there is none). */
  held: "disabled" | "at-max" | "cooldown" | "sustain" | null;
  trigger: { reason: WatchdogDiskReason; detail: Record<string, unknown> } | null;
}

const GIB = 1024 ** 3;
const DEFAULT_DISK_PATH = "/data";
const DEFAULT_DISK_THRESHOLD_PCT = 85;
const DEFAULT_DISK_MIN_FREE_GIB = 2;
const DEFAULT_DISK_MAX_GIB = 100;
const DEFAULT_DISK_SUSTAIN_SECS = 15;
const DEFAULT_DISK_COOLDOWN_SECS = 120;
/** At or above this used %, or at or below `DISK_CRITICAL_FREE_GIB` free, the disk grows without waiting `sustainSecs`. */
const DISK_CRITICAL_PCT = 95;
const DISK_CRITICAL_FREE_GIB = 1;

const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;

/** Disk stats from `fs.statfsSync(path)`, as `df -B1` shows them to a non-root user. */
export function diskStatsFromStatfs(path: string, s: StatfsLike): WatchdogDiskStats {
  const totalBytes = s.blocks * s.bsize;
  const availBytes = s.bavail * s.bsize;
  const usedBytes = (s.blocks - s.bfree) * s.bsize;
  const usableBytes = usedBytes + availBytes;
  return {
    path,
    totalGiB: round(totalBytes / GIB, 2),
    usedGiB: round(usedBytes / GIB, 2),
    availGiB: round(availBytes / GIB, 2),
    usedPct: usableBytes > 0 ? round((usedBytes / usableBytes) * 100, 1) : null,
  };
}

export function evaluateWatchdogDisk(config: WatchdogDiskConfig, input: WatchdogDiskInput): WatchdogDiskEvaluation {
  const thresholdPct = config.thresholdPct ?? DEFAULT_DISK_THRESHOLD_PCT;
  const minFreeGiB = config.minFreeGiB ?? DEFAULT_DISK_MIN_FREE_GIB;
  const maxGiB = config.maxGiB ?? DEFAULT_DISK_MAX_GIB;
  const sustainSecs = config.sustainSecs ?? DEFAULT_DISK_SUSTAIN_SECS;
  const cooldownSecs = config.cooldownSecs ?? DEFAULT_DISK_COOLDOWN_SECS;
  const disk = input.disk;
  if (!disk) return { pressureSince: null, pressure: false, held: null, trigger: null };

  const highPct = disk.usedPct !== null && disk.usedPct >= thresholdPct;
  const lowFree = minFreeGiB > 0 && disk.availGiB <= minFreeGiB;
  const pressure = highPct || lowFree;
  if (!pressure) return { pressureSince: null, pressure, held: null, trigger: null };

  const pressureSince = input.pressureSince ?? input.now;
  if (input.growDisabled) return { pressureSince, pressure, held: "disabled", trigger: null };
  const totalGiB = Math.round(disk.totalGiB);
  if (totalGiB >= maxGiB) return { pressureSince, pressure, held: "at-max", trigger: null };
  // A growth already reported is under way (or just done): wait, unless the disk grew since and filled again
  const grewSinceReport = input.lastGrowTotalGiB !== null && totalGiB > Math.round(input.lastGrowTotalGiB);
  if (input.lastGrowAt !== null && input.now - input.lastGrowAt < cooldownSecs * 1000 && !grewSinceReport) {
    return { pressureSince, pressure, held: "cooldown", trigger: null };
  }
  const critical = (disk.usedPct !== null && disk.usedPct >= DISK_CRITICAL_PCT) || disk.availGiB <= DISK_CRITICAL_FREE_GIB;
  const sustainedMs = input.now - pressureSince;
  if (!critical && sustainedMs < sustainSecs * 1000) return { pressureSince, pressure, held: "sustain", trigger: null };

  const reason: WatchdogDiskReason = critical ? "critical" : highPct ? "threshold-pct" : "min-free-gib";
  return {
    pressureSince,
    pressure,
    held: null,
    trigger: {
      reason,
      detail: {
        reason,
        path: config.path ?? disk.path ?? DEFAULT_DISK_PATH,
        usedPct: disk.usedPct,
        availGiB: disk.availGiB,
        totalGiB: disk.totalGiB,
        sustainedSecs: Math.floor(sustainedMs / 1000),
      },
    },
  };
}

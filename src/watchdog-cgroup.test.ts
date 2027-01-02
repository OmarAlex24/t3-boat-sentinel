import { describe, expect, test } from "bun:test";
import { loadWatchdogDeclarations } from "./testing/watchdog-script.ts";

const GIB = 1024 ** 3;
const PSI = (full: number) => `some avg10=0.00 avg60=${full}.00 avg300=${full}.00 total=1\nfull avg10=0.00 avg60=${full}.00 avg300=${full}.00 total=1\n`;

/** A 16-core, 32 GiB host under load from its other containers. */
const HOST: Record<string, string> = {
  "/proc/meminfo": "MemTotal:       33554432 kB\nMemFree:         1000000 kB\nMemAvailable:   30000000 kB\n",
  "/proc/stat": "cpu  1000 0 0 1000 0 0 0 0 0 0\n",
  "/proc/loadavg": "64.00 60.00 50.00 70/2000 12345\n",
  "/proc/vmstat": "nr_free_pages 1\noom_kill 7\n",
  "/proc/pressure/memory": PSI(90),
};

/** A 2 CPU, 4 GiB container on it. */
const CONTAINER: Record<string, string> = {
  ...HOST,
  "/sys/fs/cgroup/memory.max": `${4 * GIB}\n`,
  "/sys/fs/cgroup/memory.current": `${3.5 * GIB}\n`,
  "/sys/fs/cgroup/memory.stat": `anon ${2 * GIB}\nfile ${1.5 * GIB}\ninactive_file ${0.5 * GIB}\nactive_file ${0.25 * GIB}\nslab_reclaimable ${0.25 * GIB}\n`,
  "/sys/fs/cgroup/memory.events": "low 0\nhigh 0\nmax 3\noom 1\noom_kill 1\noom_group_kill 0\n",
  "/sys/fs/cgroup/memory.pressure": PSI(5),
  "/sys/fs/cgroup/cpu.max": "200000 100000\n",
  "/sys/fs/cgroup/cpu.stat": "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\n",
};

interface Fns {
  readCgroupLimits: () => { memoryKb: number | null; cpus: number | null };
  effectiveCpuCount: () => number;
  readCpu: () => { source: string; busy: number; total: number };
  cpuCoresUsed: (a: object, b: object) => number;
  readMemInfo: () => { totalKb: number; availableKb: number } | null;
  readLoadAvg: () => number | null;
  readMemoryPressure: () => { fullAvg60: number } | null;
  pressurePath: (kind: string) => string;
  readOomKill: () => number | null;
  nextLoadAverage: (prev: number | null, active: number, elapsedMs: number) => number;
}

function load(files: Record<string, string>): Fns {
  return loadWatchdogDeclarations<Fns>(
    [
      "CGROUP_ROOT",
      "LOAD_WINDOW_MS",
      "readTextOrNull",
      "readHostMemInfo",
      "readCgroupLimits",
      "isContained",
      "effectiveCpuCount",
      "OOM_KILL_PATH",
      "readCpu",
      "cpuCoresUsed",
      "readMemInfo",
      "readLoadAvg",
      "pressurePath",
      "parsePressure",
      "readMemoryPressure",
      "readOomKill",
      "nextLoadAverage",
    ],
    {
      CPU_COUNT: 16,
      HOST_CPU_COUNT: 16,
      containerLoad: 1.5,
      readFileSync: (path: string) => {
        const text = files[path];
        if (text === undefined) throw new Error(`ENOENT: ${path}`);
        return text;
      },
    },
  );
}

describe("watchdog inside a container with cgroup v2 limits", () => {
  test("memory is the container's limit and what it can still use, cache included", () => {
    expect(load(CONTAINER).readMemInfo()).toEqual({ totalKb: 4 * 1024 * 1024, availableKb: 1.5 * 1024 * 1024 });
  });

  test("usage that cannot be read is unknown, never the host's", () => {
    const { "/sys/fs/cgroup/memory.current": _gone, ...files } = CONTAINER;
    expect(load(files).readMemInfo()).toBeNull();
  });

  test("CPU count, usage, load, memory stalls and OOM kills are the container's", () => {
    const fns = load(CONTAINER);
    expect(fns.effectiveCpuCount()).toBe(2);
    expect(fns.readLoadAvg()).toBe(1.5);
    expect(fns.readMemoryPressure()?.fullAvg60).toBe(5);
    expect(fns.pressurePath("io")).toBe("/sys/fs/cgroup/io.pressure");
    expect(fns.readOomKill()).toBe(1);
    expect(fns.readCpu()).toMatchObject({ source: "cgroup", busy: 5_000_000 });
    // 7.5 s of CPU in 5 s: one and a half cores
    expect(fns.cpuCoresUsed({ source: "cgroup", busy: 0, total: 0 }, { source: "cgroup", busy: 7_500_000, total: 5_000_000 })).toBe(1.5);
  });

  test("fractional CPU limits are kept, and one limit alone is enough for the container's own usage", () => {
    const fns = load({ ...CONTAINER, "/sys/fs/cgroup/cpu.max": "150000 100000\n", "/sys/fs/cgroup/memory.max": "max\n" });
    expect(fns.readCgroupLimits()).toEqual({ memoryKb: null, cpus: 1.5 });
    expect(fns.readCpu().source).toBe("cgroup");
    expect(fns.readMemInfo()).toEqual({ totalKb: 33554432, availableKb: 30000000 });
    const memoryOnly = load({ ...CONTAINER, "/sys/fs/cgroup/cpu.max": "max 100000\n" });
    expect(memoryOnly.effectiveCpuCount()).toBe(16);
    expect(memoryOnly.readCpu().source).toBe("cgroup");
  });

  test("the container's load approaches the number of active threads as the kernel's does", () => {
    const { nextLoadAverage } = load(CONTAINER);
    let load1: number | null = null;
    for (let i = 0; i < 12; i++) load1 = nextLoadAverage(load1, 8, 5_000);
    expect(load1!).toBeCloseTo(8 * (1 - Math.exp(-1)), 5);
    expect(nextLoadAverage(8, 0, 60_000)).toBeCloseTo(8 / Math.E, 5);
  });
});

describe("watchdog on a full VM", () => {
  const unlimited = { ...CONTAINER, "/sys/fs/cgroup/memory.max": "max\n", "/sys/fs/cgroup/cpu.max": "max 100000\n" };
  const aboveHost = { ...CONTAINER, "/sys/fs/cgroup/memory.max": `${64 * GIB}\n`, "/sys/fs/cgroup/cpu.max": "1600000 100000\n" };
  for (const [name, files] of Object.entries({ "no limit files": HOST, "limits at max": unlimited, "limits the host does not reach": aboveHost })) {
    test(`reads /proc with ${name}`, () => {
      const fns = load(files);
      expect(fns.readCgroupLimits()).toEqual({ memoryKb: null, cpus: null });
      expect(fns.readMemInfo()).toEqual({ totalKb: 33554432, availableKb: 30000000 });
      expect(fns.effectiveCpuCount()).toBe(16);
      expect(fns.readCpu()).toEqual({ source: "proc", busy: 1000, total: 2000 });
      expect(fns.cpuCoresUsed({ source: "proc", busy: 0, total: 0 }, { source: "proc", busy: 50, total: 100 })).toBe(8);
      expect(fns.readLoadAvg()).toBe(64);
      expect(fns.readMemoryPressure()?.fullAvg60).toBe(90);
      expect(fns.readOomKill()).toBe(7);
    });
  }
});

import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { multiConfig } from "./testing/multi-env-config.ts";
import type { SentinelConfig } from "./config.ts";
import {
  UsageHarvestStore,
  aggregateHarvestedUsage,
  buildMergedUsageSummary,
  canonicalUsageSummaryInput,
  decodeAntigravityUsageCache,
  decodeCursorUsageCache,
  decodeOpenCodeUsageCache,
  decodeUsageScanCache,
  decodeUsageScanCacheWithChanges,
  usageFromProjections,
  dedupeSharedAccountUsageParts,
  namespaceUsagePartForSandbox,
  usagePartFromHarvest,
  usageSummaryRevision,
  type UsageHarvest,
  type UsageRecord,
  type UsageSummary,
  type UsageSummaryInput,
} from "./hub-usage.ts";
import { createSentinelServer } from "./index.ts";
import { loadT3Contracts } from "./testing/t3-contracts.ts";
import type { HubSandboxRecord } from "./state.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(prefix = "t3-hub-usage-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function record(timestampMs: number, extra: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs,
    model: "claude-test",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 1_000,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 100,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: null,
    ...extra,
  };
}

function ratesDocument(): Record<string, unknown> {
  return {
    "claude-test": {
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000005,
      cache_read_input_token_cost: 0.0000001,
      cache_creation_input_token_cost: 0.00000125,
    },
  };
}

function summaryBucket(tokens: number, costUsd = 0) {
  return {
    day: "2026-01-02",
    provider: "claude",
    model: "claude-test",
    totals: {
      uncachedInputTokens: tokens,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    costUsd,
    cacheSavingsUsd: 0,
    costSource: "modelPriced" as const,
    records: 1,
    unpricedRecords: 0,
    sessions: 1,
  };
}

function harvest(sandboxId: string, records: UsageRecord[], extra: Partial<UsageHarvest> = {}): UsageHarvest {
  return {
    version: 1,
    sandboxId,
    harvestedAt: "2026-01-02T12:00:00.000Z",
    hostId: `host-${sandboxId}`,
    scan: {
      files:
        records.length > 0
          ? [{ path: "/home/user/.claude/projects/chat/one.jsonl", provider: "claude", records, malformedRecords: [] }]
          : [],
      sources: [{ provider: "claude", dir: "/home/user/.claude/projects/chat", volumeId: "volume-a" }],
    },
    rates: { fetchedAtMs: Date.parse("2026-01-02T12:00:00.000Z"), document: ratesDocument() },
    summary: null,
    pricing: { status: "fresh", source: "test-rates", fetchedAt: "2026-01-02T12:00:00.000Z", knownModels: 1 },
    ...extra,
  };
}

function hourlyInput(): UsageSummaryInput {
  return {
    sinceDay: "2026-01-02",
    untilDay: "2026-01-03",
    timeZone: "UTC",
    resolution: "hour",
    sinceTime: "2026-01-02T10:37:00.000Z",
    untilTime: "2026-01-03T10:37:00.000Z",
  };
}

describe("harvested T3 usage records", () => {
  test("recovers complete main-agent turns once, without counting context, local commands or cache twice", () => {
    const counts = { usageScope: "main_agent", usageStatus: "complete", inputTokens: 120, cachedInputTokens: 20,
      cacheCreationTokens: 10, outputTokens: 50, reasoningTokens: 5, models: ["claude-test"] };
    const turn = { id: "t1", completedAt: "2026-01-02T11:40:00Z", providerThreadId: "claude", turnTokenUsage: counts };
    const projection = {
      providerThreads: [{ id: "claude", providerInstanceId: "claudeAgent" }, { id: "swe", providerInstanceId: "acpRegistry_devin" }],
      providerTurns: [turn, { ...turn, id: "local", turnTokenUsage: { ...counts, localCommand: true } },
        { ...turn, id: "incomplete", turnTokenUsage: { ...counts, usageStatus: "partial" } },
        { ...turn, id: "swe-turn", providerThreadId: "swe", turnTokenUsage: { usageStatus: "unavailable" }, tokenUsage: { usedTokens: 9000 } }],
    };
    const recovered = usageFromProjections("gone", [projection, projection, null])!;
    const part = usagePartFromHarvest(recovered, hourlyInput(), {});
    expect(part.buckets).toHaveLength(1);
    expect(part.buckets[0]).toMatchObject({ provider: "claude", model: "claude-test", records: 1,
      totals: { uncachedInputTokens: 90, cachedInputTokens: 20, cacheCreationTokens: 10, outputTokens: 50, reasoningTokens: 5 } });
    expect(usageFromProjections("empty", [null, { providerTurns: [], providerThreads: null }])).toBeNull();
  });

  test("canonicalizes model filters before deriving a summary revision", () => {
    const base: UsageSummaryInput = {
      sinceDay: "2026-01-02",
      untilDay: "2026-01-02",
      timeZone: "UTC",
      resolution: "day",
    };
    const first = canonicalUsageSummaryInput({
      ...base,
      modelFilter: { include: [{ model: "b" }, { model: "a" }, { model: "b" }] },
    });
    const second = canonicalUsageSummaryInput({
      ...base,
      modelFilter: { include: [{ model: "a" }, { model: "b" }] },
    });
    expect(first.modelFilter).toEqual(second.modelFilter);
    expect(usageSummaryRevision(first, [])).toBe(usageSummaryRevision(second, []));
  });

  test.each([15, 16, 17, 18, 19, 20, 21])("decodes T3 compact scan cache v%i", (version) => {
    const ts = Date.parse("2026-01-02T11:00:00.000Z");
    const decoded = decodeUsageScanCache({
      version,
      models: ["claude-test"],
      sessions: ["session-a"],
      files: {
        "/home/user/.claude/projects/chat/one.jsonl": {
          p: "claude",
          r: [[ts, 0, 0, 1_000, 0, 0, 100, 0, null, null, 0, null]],
          t: [],
          mt: [],
        },
      },
      sources: {
        "claude\0/home/user/.claude/projects/chat": { dir: "/home/user/.claude/projects/chat", volumeId: "volume-a" },
      },
    });
    expect(decoded?.files).toHaveLength(1);
    expect(decoded?.files[0]?.records[0]).toMatchObject({
      provider: "claude",
      timestampMs: ts,
      model: "claude-test",
      sessionId: "session-a",
      speed: "standard",
      dedupeKey: null,
    });
    expect(decoded?.sources[0]).toMatchObject({ dir: "/home/user/.claude/projects/chat", volumeId: "volume-a" });
  });

  test("reads optional tail fields and rejects unknown future layouts", () => {
    const ts = Date.parse("2026-01-02T11:00:00Z");
    const cache = {
      version: 21, models: ["claude-test"], sessions: ["test-session"],
      files: { "/claude/chat": { p: "claude", r: [], t: [[ts, 0, 0, 100, 10, 30, 50, 0, "message", null, 0, null, null, 20, 3]] } },
    };
    expect(decodeUsageScanCache(cache)?.files[0].records[0]).toMatchObject({ cacheCreation1hTokens: 20, modelCalls: 3 });
    expect(decodeUsageScanCache({ ...cache, version: 22 })).toBeNull();
  });

  test("applies T3's changes file over the base it belongs to", () => {
    const at = (time: string) => Date.parse(`2026-01-02T${time}:00Z`);
    const file = (p: string, ...rows: unknown[][]) => ({ p, r: rows, t: [], mr: 0 });
    const row = (time: string, model: number, output: number) => [at(time), model, 0, 0, 0, 0, output, 0, null, null, 0, null];
    const base = {
      version: 21, baseId: "base-a", models: ["claude-test", "other"], sessions: ["one"],
      files: { "/claude/a.jsonl": file("claude", row("10:00", 0, 1)), "/claude/b.jsonl": file("claude", row("10:10", 0, 2)) },
      sources: { "claude\0/claude": { dir: "/claude", volumeId: "disk" } },
    };
    // The changes file has its own model table: index 0 is a different model here.
    const changes = {
      version: 21, baseId: "base-a", models: ["other"], sessions: ["two"],
      files: { "/claude/b.jsonl": file("claude", row("10:10", 0, 2), row("10:20", 0, 3)), "/claude/c.jsonl": file("claude", row("10:30", 0, 4)) },
      sources: { "claude\0/claude": { dir: "/claude", volumeId: "disk" } },
    };
    const read = (patch: unknown) => decodeUsageScanCacheWithChanges(base, patch)!.files
      .flatMap(f => f.records.map(r => [f.path, r.model, r.sessionId, r.totals.outputTokens]));
    const alone = [["/claude/a.jsonl", "claude-test", "one", 1], ["/claude/b.jsonl", "claude-test", "one", 2]];
    expect(read(changes)).toEqual([
      ["/claude/a.jsonl", "claude-test", "one", 1],
      ["/claude/b.jsonl", "other", "two", 2],
      ["/claude/b.jsonl", "other", "two", 3],
      ["/claude/c.jsonl", "other", "two", 4],
    ]);
    expect(decodeUsageScanCacheWithChanges(base, changes)!.sources).toHaveLength(1);
    expect(read({ ...changes, baseId: "base-b" })).toEqual(alone);
    expect(read(null)).toEqual(alone);
    expect(decodeUsageScanCacheWithChanges(null, changes)).toBeNull();
  });

  test("reaggregates timestamped records into the client's exact rolling 24h window", () => {
    const input = hourlyInput();
    const before = record(Date.parse("2026-01-02T10:36:59.000Z"));
    const first = record(Date.parse("2026-01-02T11:05:00.000Z"), { dedupeKey: "dedupe-a" });
    const second = record(Date.parse("2026-01-02T11:50:00.000Z"), { sessionId: "session-b", dedupeKey: "dedupe-b" });
    const atEnd = record(Date.parse("2026-01-03T10:37:00.000Z"));
    const result = aggregateHarvestedUsage(harvest("sb-old", [before, first, second, atEnd]), input, {});

    expect(result).not.toBeNull();
    expect(result!.buckets).toHaveLength(2);
    expect(result!.buckets.map((bucket) => bucket.hourStart)).toEqual([
      "2026-01-02T10:37:00.000Z",
      "2026-01-02T11:37:00.000Z",
    ]);
    for (const bucket of result!.buckets) {
      expect(bucket.totals.uncachedInputTokens).toBe(1_000);
      expect(bucket.totals.outputTokens).toBe(100);
      expect(bucket.costUsd).toBeCloseTo(0.0015, 10);
      expect(bucket.costSource).toBe("modelPriced");
    }
    expect(result!.buckets[0]!.sessions).toBe(1);
    expect(result!.sources[0]).toMatchObject({
      status: "ok",
      scannedFiles: 1,
      distinctSessions: 2,
      fingerprint: { hostId: "host-sb-old", volumeId: "volume-a" },
    });
  });

  test("decodes OpenCode and Cursor usage caches as timestamped scan sources", () => {
    const ts = Date.parse("2026-01-02T11:00:00.000Z");
    const openCode = decodeOpenCodeUsageCache({
      version: 1,
      strings: ["opencode-test", "opencode_go/opencode-test", "opencode-session"],
      databases: {
        "/home/user/.local/share/opencode/opencode.db": {
          s: "stamp",
          c: 0,
          r: [[ts, 0, 1, 2, 700, 200, 100, 50, 10, 0.02, "opencode:message"]],
        },
      },
    });
    expect(openCode?.sources).toEqual([{ provider: "opencode", dir: "/home/user/.local/share/opencode", volumeId: "" }]);
    expect(openCode?.files[0]?.records[0]).toMatchObject({
      provider: "opencode",
      timestampMs: ts,
      model: "opencode-test",
      rateModel: "opencode_go/opencode-test",
      dedupeKey: "opencode:message",
    });

    const cursor = decodeCursorUsageCache({
      version: 2,
      strings: ["grok-4-fast", "cursor-session"],
      accounts: {
        credential: {
          accountKey: "account-a",
          sinceMs: 0,
          untilMs: ts,
          fetchedAtMs: ts,
          records: [[ts, 0, 1, 300, 0, 0, 30, 0.01, "cursor:event"]],
        },
        olderDuplicateCredential: {
          accountKey: "account-a",
          sinceMs: 0,
          untilMs: ts - 1,
          fetchedAtMs: ts - 1,
          records: [[ts, 0, 1, 300, 0, 0, 30, 0.01, "cursor:event"]],
        },
      },
    });
    expect(cursor?.sources[0]).toMatchObject({
      provider: "cursor",
      dir: "cursor-account:account-a",
      volumeId: "account-a",
      hostId: "cursor.com",
    });
    expect(cursor?.files).toHaveLength(1);
    expect(cursor?.files[0]?.records[0]).toMatchObject({
      provider: "cursor",
      timestampMs: ts,
      model: "grok-4-fast",
      rateModel: "xai/grok-4",
      dedupeKey: "cursor:event",
    });
  });

  test("decodes Antigravity cache candidates and merges duplicate database rows", () => {
    const ts = Date.parse("2026-01-02T11:00:00.000Z");
    const decoded = decodeAntigravityUsageCache({
      version: 1,
      strings: ["", "anti-session", "gemini-3.7-flash-safety-le"],
      databases: {
        "/home/user/.gemini/antigravity/conversations/one.db": {
          f: "one",
          m: [[1026, null]],
          c: [[ts + 1_000, 0, 1, 10, 0, 0, 5, 1, "anti-a", 1026, 2, 1, ["shared-generation"]]],
        },
        "/home/user/.gemini/antigravity/conversations/two.db": {
          f: "two",
          m: [],
          c: [[ts, 2, 1, 20, 3, 0, 8, 2, "anti-b", 1026, 4, 2, ["shared-generation"]]],
        },
      },
    });

    expect(decoded?.files).toHaveLength(2);
    const records = decoded!.files.flatMap((file) => file.records);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      provider: "antigravity",
      timestampMs: ts,
      model: "gemini-3.7-flash-safety-le",
      rateModel: "gemini-3.7-flash",
      sessionId: "anti-session",
      dedupeKey: "anti-a",
      totals: {
        uncachedInputTokens: 20,
        cachedInputTokens: 3,
        cacheCreationTokens: 0,
        outputTokens: 8,
        reasoningTokens: 2,
      },
    });
    expect(decoded?.sources).toEqual([
      { provider: "antigravity", dir: "/home/user/.gemini/antigravity/conversations", volumeId: "" },
    ]);
  });

  test("uses broad summary buckets only for providers missing from harvested scan caches", () => {
    const input: UsageSummaryInput = { sinceDay: "2026-01-02", untilDay: "2026-01-02", timeZone: "UTC", resolution: "day" };
    const data = harvest("sb-mixed", [record(Date.parse("2026-01-02T11:00:00.000Z"))]);
    const antigravityBucket = { ...summaryBucket(500, 0.5), provider: "antigravity", model: "gemini-test" };
    const source = (provider: "claude" | "antigravity") => ({
      fingerprint: { hostId: "host-sb-mixed", provider, resolvedHomePath: `/${provider}`, volumeId: "volume-a" },
      status: "ok" as const,
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 1,
      message: null,
    });
    data.summary = {
      contractVersion: 6,
      readAt: "2026-01-02T12:00:00.000Z",
      timeZone: "UTC",
      sinceDay: "1970-01-01",
      untilDay: "2100-12-31",
      buckets: [
        { ...summaryBucket(999, 9), sourcePath: "/claude" } as never,
        { ...antigravityBucket, sourcePath: "/antigravity" } as never,
      ],
      sources: [source("claude"), source("antigravity")],
      pricing: data.pricing!,
      scanDurationMs: 1,
    };

    const part = usagePartFromHarvest(data, input, {});
    const claudeRows = part.buckets.filter((bucket) => bucket.provider === "claude");
    const antigravityRows = part.buckets.filter((bucket) => bucket.provider === "antigravity");
    expect(claudeRows).toHaveLength(1);
    expect(claudeRows[0]?.totals.uncachedInputTokens).toBe(1_000);
    expect(antigravityRows).toHaveLength(1);
    expect(antigravityRows[0]?.totals.uncachedInputTokens).toBe(500);
    expect(part.sources.some((row) => row.fingerprint.provider === "antigravity")).toBe(true);
  });

  test("deduplicates copied keyed records once instead of double counting them", () => {
    const input: UsageSummaryInput = {
      sinceDay: "2026-01-02",
      untilDay: "2026-01-02",
      timeZone: "UTC",
      resolution: "day",
    };
    const original = record(Date.parse("2026-01-02T11:00:00.000Z"), { dedupeKey: "same-message" });
    const copy = record(Date.parse("2026-01-02T11:00:00.000Z"), { dedupeKey: "same-message" });
    const data = harvest("sb-old", []);
    data.scan!.files = [
      { path: "/home/user/.claude/projects/chat/a.jsonl", provider: "claude", records: [original], malformedRecords: [] },
      { path: "/home/user/.claude/projects/chat-copy/b.jsonl", provider: "claude", records: [copy], malformedRecords: [] },
    ];
    data.scan!.sources.push({ provider: "claude", dir: "/home/user/.claude/projects/chat-copy", volumeId: "volume-a" });
    const result = aggregateHarvestedUsage(data, input, {})!;
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]!.records).toBe(1);
    expect(result.buckets[0]!.totals.uncachedInputTokens).toBe(1_000);
  });
});

describe("UsageHarvestStore", () => {
  test("persists the exact hours through a summary-only scan and keeps uncovered daily usage", () => {
    const dir = tempDir();
    const store = new UsageHarvestStore(dir);
    const time = Date.parse("2026-01-02T11:00:00Z");
    const original = harvest("sb-1", [record(time), record(time + 100)]);
    store.save(original);
    const partial = harvest("sb-1", []);
    partial.summary = {
      contractVersion: 6, readAt: partial.harvestedAt, timeZone: "UTC", sinceDay: "2026-01-02", untilDay: "2026-01-03",
      sources: [], pricing: partial.pricing!, scanDurationMs: 0,
      buckets: [summaryBucket(300), { ...summaryBucket(700), day: "2026-01-03" }],
    };
    store.save(partial);
    const item = new UsageHarvestStore(dir).load("sb-1")!;
    const hourly = usagePartFromHarvest(item, hourlyInput(), {});
    expect(hourly.buckets.map(b => b.totals.uncachedInputTokens)).toEqual([2000]);
    const daily = { ...hourlyInput(), resolution: "day" as const };
    expect(usagePartFromHarvest(item, daily, {}).buckets.map(b => b.totals.uncachedInputTokens)).toEqual([2000, 700]);
    expect(usagePartFromHarvest(partial, daily, {}).buckets.map(b => b.totals.uncachedInputTokens)).toEqual([300, 700]);
    expect(usagePartFromHarvest(partial, hourlyInput(), {}).buckets).toEqual([]);
    expect(usagePartFromHarvest(item, { ...daily, modelFilter: { exclude: [{ model: "claude-test" }] } }, {}).buckets).toEqual([]);
  });

  test("a newer daily report fills missing events and distinct homes without inventing hours", () => {
    const store = new UsageHarvestStore(tempDir());
    const original = harvest("s", [record(Date.parse("2026-01-02T11:00:00Z"))]);
    store.save(original);
    const home = original.scan!.sources[0].dir;
    const summary: UsageSummary = {
      contractVersion: 6, readAt: original.harvestedAt, timeZone: "UTC", sinceDay: "2026-01-02", untilDay: "2026-01-03",
      sources: [home, "/other"].map(resolvedHomePath => ({
        fingerprint: { hostId: "host-s", provider: "claude", resolvedHomePath, volumeId: "v" },
        status: "ok", scannedFiles: 1, skippedFiles: 0, malformedRecords: 0, distinctSessions: 1, message: null,
      })),
      pricing: original.pricing!, scanDurationMs: 0,
      buckets: [{ ...summaryBucket(2300), records: 2, sourcePath: home }, { ...summaryBucket(700), sourcePath: "/other" }],
    };
    store.save(harvest("s", [], { summary, scan: null }));
    const daily = { ...hourlyInput(), resolution: "day" as const };
    const totals = (input: UsageSummaryInput) => usagePartFromHarvest(store.load("s")!, input, {}).buckets.map(b => b.totals.uncachedInputTokens);
    expect(totals(daily)).toEqual([2300, 700]);
    expect(store.source("s")).toBe("mixed");
    expect(totals(hourlyInput())).toEqual([1000]);
    store.save(harvest("s", [], { summary: { ...summary, buckets: [{ ...summaryBucket(250), sourcePath: home }] } }));
    expect(totals(daily)).toEqual([2300, 700]);
    store.save(harvest("s", [], { summary: { ...summary, buckets: [{ ...summaryBucket(2200), records: 2, sourcePath: home }] } }));
    expect(totals(daily)).toEqual([2200, 700]);
  });

  test("preserves unkeyed occurrences but accepts corrected readings and a native replacement for turns", () => {
    const store = new UsageHarvestStore(tempDir());
    const time = Date.parse("2026-01-02T11:00:00Z");
    const r = record(time);
    const projected = harvest("s", [r], { fromTurns: true });
    projected.scan!.files[0].path = "/turns/claude/usage";
    projected.scan!.sources[0].dir = "/turns/claude";
    store.save(projected);
    store.save(harvest("s", [r, r]));
    store.save(harvest("s", [record(time, { totals: { ...r.totals, uncachedInputTokens: 75 } })]));
    const saved = store.load("s")!;
    expect(saved.fromTurns).toBeUndefined();
    expect(usagePartFromHarvest(saved, hourlyInput(), {}).buckets.map(b => b.totals.uncachedInputTokens)).toEqual([1075]);
  });

  test("retains events from truncated and repeated scans without inflating totals", () => {
    const dir = tempDir();
    const store = new UsageHarvestStore(dir);
    const first = harvest("sb-1", [record(Date.parse("2026-01-02T11:00:00.000Z"))]);
    const second = harvest("sb-1", [record(Date.parse("2026-01-02T12:00:00.000Z"), { sessionId: "replacement" })]);
    store.save(first);
    store.save(second);
    store.save(second);

    expect(store.list()).toHaveLength(1);
    const loaded = store.load("sb-1")!;
    expect(loaded.scan?.files[0]?.records).toHaveLength(2);
    expect(loaded.scan?.files[0]?.records[0]?.sessionId).toBe("replacement");

    const reloaded = new UsageHarvestStore(dir);
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.load("sb-1")?.scan?.files[0]?.records.map(r => r.sessionId)).toEqual(["replacement", "session-a"]);
  });

  test("keeps one shared rate document and only replaces it with a newer fetch", () => {
    const dir = tempDir();
    const store = new UsageHarvestStore(dir);
    store.saveRates({ fetchedAtMs: 2_000, document: { newer: true } });
    store.saveRates({ fetchedAtMs: 1_000, document: { older: true } });
    expect(store.loadRates()).toEqual({ fetchedAtMs: 2_000, document: { newer: true } });
    expect(new UsageHarvestStore(dir).loadRates()).toEqual({ fetchedAtMs: 2_000, document: { newer: true } });
    expect(store.list()).toEqual([]);
  });
});

describe("sandbox source namespacing", () => {
  test("gives identical VM home paths distinct source identities for the T3 client merge", () => {
    const input: UsageSummaryInput = { sinceDay: "2026-01-02", untilDay: "2026-01-02", timeZone: "UTC", resolution: "day" };
    const one = aggregateHarvestedUsage(harvest("sb-one", [record(Date.parse("2026-01-02T11:00:00.000Z"))]), input, {})!;
    const two = aggregateHarvestedUsage(harvest("sb-two", [record(Date.parse("2026-01-02T11:00:00.000Z"))]), input, {})!;
    const first = namespaceUsagePartForSandbox("sb-one", one);
    const second = namespaceUsagePartForSandbox("sb-two", two);
    expect(first.sources[0]?.fingerprint.resolvedHomePath).not.toBe(second.sources[0]?.fingerprint.resolvedHomePath);
    expect(first.sources[0]?.fingerprint.resolvedHomePath).toBe("/boat-vm/sb-one/home/user/.claude/projects/chat");
    expect(first.buckets[0]?.sourcePath).toBe(first.sources[0]?.fingerprint.resolvedHomePath);
    expect(second.buckets[0]?.sourcePath).toBe(second.sources[0]?.fingerprint.resolvedHomePath);
    expect(first.sources[0]?.fingerprint.hostId).toBe("boat-vm-sb-one");
  });
});

describe("merged environment usage summaries", () => {
  test("combines disjoint live and harvested buckets and honors conditional revisions", () => {
    const input: UsageSummaryInput = {
      sinceDay: "2026-01-02",
      untilDay: "2026-01-02",
      timeZone: "UTC",
      resolution: "day",
    };
    const bucket = (tokens: number, costUsd: number) => ({
      day: "2026-01-02",
      provider: "claude",
      model: "claude-test",
      totals: {
        uncachedInputTokens: tokens,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costUsd,
      cacheSavingsUsd: 0,
      costSource: "modelPriced" as const,
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    });
    const pricing = { status: "fresh" as const, source: "test-rates", fetchedAt: null, knownModels: 1 };
    const merged = buildMergedUsageSummary(
      input,
      [
        { buckets: [bucket(100, 0.1)], sources: [], pricing },
        { buckets: [bucket(200, 0.2)], sources: [], pricing },
      ],
      12,
    );
    expect(merged.buckets).toHaveLength(2);
    expect(merged.buckets.reduce((sum, row) => sum + row.totals.uncachedInputTokens, 0)).toBe(300);
    expect(merged.buckets.reduce((sum, row) => sum + row.costUsd, 0)).toBeCloseTo(0.3, 10);
    expect(merged.revision).toBeTruthy();

    const unchanged = buildMergedUsageSummary({ ...input, ifRevision: merged.revision }, [
      { buckets: [bucket(100, 0.1)], sources: [], pricing },
      { buckets: [bucket(200, 0.2)], sources: [], pricing },
    ], 4);
    expect(unchanged.notModified).toBe(true);
    expect(unchanged.buckets).toEqual([]);
    expect(unchanged.revision).toBe(merged.revision);
  });

  test("keeps only one copy of account-wide Cursor usage across VM parts", () => {
    const sourcePath = "cursor-account:account-a";
    const source = {
      fingerprint: { hostId: "cursor.com", provider: "cursor" as const, resolvedHomePath: sourcePath, volumeId: "account-a" },
      status: "ok" as const,
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 1,
      message: null,
    };
    const bucket = {
      day: "2026-01-02",
      provider: "cursor" as const,
      model: "grok-4-fast",
      sourcePath,
      totals: { uncachedInputTokens: 100, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 10, reasoningTokens: 0 },
      costUsd: 0.01,
      cacheSavingsUsd: 0,
      costSource: "providerReported" as const,
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    };
    const pricing = { status: "fresh" as const, source: "test-rates", fetchedAt: null, knownModels: 1 };
    const harvested = { buckets: [bucket], sources: [source], pricing, sharedAccountPriority: 0 };
    const live = { buckets: [bucket], sources: [source], pricing, sharedAccountPriority: 1 };
    const deduped = dedupeSharedAccountUsageParts([harvested, live]);
    expect(deduped[0]?.buckets).toEqual([]);
    expect(deduped[0]?.sources).toEqual([]);
    expect(deduped[1]?.buckets).toHaveLength(1);
    expect(deduped[1]?.sources).toHaveLength(1);

    const older = { ...harvested, harvestedAt: "2026-01-02T11:00:00Z" };
    const latest = { ...harvested, harvestedAt: "2026-01-02T12:00:00Z",
      buckets: [{ ...bucket, totals: { ...bucket.totals, uncachedInputTokens: 75 } }] };
    const failed = { ...live, sources: [{ ...source, status: "failed" as const }], buckets: [] };
    const local = { ...live, sources: [], buckets: [{ ...bucket, sourcePath: "/local" }] };
    const otherDay = { ...older, buckets: [{ ...bucket, day: "2026-01-01" }] };
    for (const parts of [[older, latest], [latest, older]]) {
      const rows = dedupeSharedAccountUsageParts([...parts, failed, otherDay, local]).flatMap(p => p.buckets);
      expect(rows).toEqual([...latest.buckets, ...otherDay.buckets, ...local.buckets]);
    }

    const namespaced = namespaceUsagePartForSandbox("sb-live", deduped[1]!);
    expect(namespaced.sources[0]?.fingerprint.hostId).toBe("cursor.com");
    expect(namespaced.sources[0]?.fingerprint.resolvedHomePath).toBe(sourcePath);
    expect(namespaced.buckets[0]?.sourcePath).toBe(sourcePath);
  });
});

class StubBoatClient {
  upstreamBaseUrl = "http://127.0.0.1:1";
  async create(name: string): Promise<string> {
    return `sb-${name}`;
  }
  async info(id: string) {
    return { id, name: id, state: "running", stoppedAt: null };
  }
  async list() {
    return [];
  }
  async resume(_id: string, _size?: string) {
    return "resumed" as const;
  }
  async stop(_id: string): Promise<void> {}
  async delete(_id: string): Promise<void> {}
  async saveSnapshot(): Promise<void> {}
  async namedSnapshots(): Promise<string[]> {
    return [];
  }
  async hostPublic(): Promise<string> {
    return this.upstreamBaseUrl;
  }
  async exec() {
    return { exitCode: 0, stdout: "", stderr: "" };
  }
  async execOk(): Promise<string> {
    return "";
  }
  async upload(): Promise<void> {}
}

function makeHubConfig(stateDir: string): SentinelConfig {
  return {
    domain: "boat.example.com",
    controlHost: "sentinel.boat.example.com",
    controlSecret: "test-secret-0123456789abcdef",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir,
    hub: { host: "boat.boat.example.com", label: "Boat Cloud", maxSandboxes: 4 },
    boat: {
      baseSnapshot: "base-t3",
      defaultSize: "2gb",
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
    t3: { version: "0.1.16", channel: "stable", autoUpdateOnWake: false },
    projects: {
      "my-app": {
        repo: "https://github.com/OmarAlex24/my-app.git",
        snapshot: "env-my-app",
        workdir: "/home/user/my-app",
      },
    },
    wakePolicy: "on-connect",
    slots: [],
  };
}

async function openHubClient(cfg: SentinelConfig, port: number, env?: string): Promise<WebSocket> {
  const base = `http://127.0.0.1:${port}`;
  const pairRes = await fetch(`${base}/api/pair${env ? "?env=" + encodeURIComponent(env) : ""}`, {
    method: "POST",
    headers: { host: cfg.controlHost, authorization: `Bearer ${cfg.controlSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ slot: "hub" }),
  });
  expect(pairRes.status).toBe(200);
  const { code } = (await pairRes.json()) as { code: string };
  const tokRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { host: cfg.hub!.host, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ subject_token: code, client_label: "usage-test" }),
  });
  expect(tokRes.status).toBe(200);
  const { access_token: token } = (await tokRes.json()) as { access_token: string };
  const ticketRes = await fetch(`${base}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: { host: cfg.hub!.host, authorization: `Bearer ${token}` },
  });
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${encodeURIComponent(ticket)}`, {
    headers: { host: cfg.hub!.host },
  } as unknown as string[]);
  cleanups.push(() => ws.close());
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("hub websocket failed")), { once: true });
  });
  return ws;
}

async function rpc(ws: WebSocket, id: string, tag: string, payload: unknown): Promise<Record<string, unknown>> {
  const inbox: Array<Record<string, unknown>> = [];
  const listener = (ev: MessageEvent) => inbox.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
  ws.addEventListener("message", listener);
  try {
    ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    const started = Date.now();
    while (Date.now() - started < 5_000) {
      const frame = inbox.find((row) => row._tag === "Exit" && row.requestId === id);
      if (frame) return frame;
      await Bun.sleep(10);
    }
    throw new Error(`timed out waiting for ${tag}`);
  } finally {
    ws.removeEventListener("message", listener);
  }
}

describe("hub usage RPCs with no running VM", () => {
  test("the same VM id in two Hubs keeps separate usage and pairing identities when the default changes", async () => {
    const cfg = multiConfig(tempDir());
    const boot = () => createSentinelServer(cfg, undefined, {
      providers: { boat: new StubBoatClient() as never, instabox: new StubBoatClient() as never },
      startBackgroundLoops: false,
    });
    const first = boot();
    const owners = new Map<string, string>();
    const tokens = { boat: 120, instabox: 800 };
    try {
      for (const [id, env] of first.environments) {
        owners.set(id, env.state.getHub()!.environmentId);
        const event = record(Date.parse("2026-01-02T11:00:00Z"));
        event.totals.uncachedInputTokens = tokens[id as keyof typeof tokens];
        new UsageHarvestStore(env.config.stateDir).save(harvest("same-id", [event]));
      }
    } finally {
      first.stop();
    }
    cfg.environments!.boat.default = false;
    cfg.environments!.instabox.default = true;
    const restarted = boot();
    cleanups.push(() => restarted.stop());
    expect(restarted.defaultEnvironmentId).toBe("instabox");
    for (const [id, env] of restarted.environments) {
      const ws = await openHubClient(env.config, restarted.server.port!, id);
      const { exit } = await rpc(ws, "usage-" + id, "server.getUsageSummary", hourlyInput());
      const buckets = (exit as { value: UsageSummary }).value.buckets;
      expect(buckets.map(b => b.totals.uncachedInputTokens)).toEqual([tokens[id as keyof typeof tokens]]);
      expect(env.state.getHub()?.environmentId).toBe(owners.get(id));
    }
  });

  test("restores the old Mac backup layout to a normal Hub with rates, source identity and exact hours", async () => {
    const source = join(tempDir(), "sources", "boat");
    const store = new UsageHarvestStore(source);
    const item = harvest("sb-1", [record(Date.parse("2026-01-02T11:00:00Z"))]);
    store.saveRates(item.rates!);
    store.save({ ...item, rates: null });
    const restored = tempDir();
    cpSync(join(source, "hub-usage"), join(restored, "hub-usage"), { recursive: true });
    const cfg = makeHubConfig(restored);
    const contracts = await loadT3Contracts();
    const expected = namespaceUsagePartForSandbox(item.sandboxId, usagePartFromHarvest(item, hourlyInput(), {}));
    for (let restart = 0; restart < 2; restart++) {
      const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
      try {
        const ws = await openHubClient(cfg, handle.server.port!);
        const frame = await rpc(ws, "restored", "server.getUsageSummary", hourlyInput());
        if (contracts) expect(contracts.decodeExit("server.getUsageSummary", frame.exit)).toEqual({ ok: true });
        const summary = (frame.exit as { value: UsageSummary }).value;
        expect(summary.sources).toEqual(expected.sources);
        expect(summary.buckets).toEqual(expected.buckets);
        expect(summary.buckets[0].costUsd).toBeGreaterThan(0);
        expect(handle.state.listHubSandboxes()).toEqual([]);
        ws.close();
      } finally {
        handle.stop();
      }
    }
  });

  test("status counts expired VMs once per disk, including empty and partial history", async () => {
    const dir = tempDir();
    const cfg = makeHubConfig(dir);
    const store = new UsageHarvestStore(dir);
    const at = "2026-01-02T12:00:00Z";
    store.save(harvest("empty", []));
    store.save(harvest("partial", [record(Date.parse(at))], { fromTurns: true }));
    store.save(harvest("full", [record(Date.parse(at))]));
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    handle.state.updateHub(h => {
      h.expiredThreads = {};
      for (const [i, sandboxId] of ["empty", "missing", "missing", "partial", "full"].entries()) {
        const threadId = "t" + i;
        h.expiredThreads[threadId] = { threadId, hubProjectId: "p", sandboxId, project: "my-app",
          expiredAt: at, parkedAt: at, reason: "parked-ttl" };
      }
    });
    const res = await fetch(`http://127.0.0.1:${handle.server.port}/api/status`, {
      headers: { host: cfg.controlHost, authorization: `Bearer ${cfg.controlSecret}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ hub: { expiredUsage: { total: 4, missing: 2, partial: 1 } } });
  });

  test("recovers an expired VM at startup without waking it or appending duplicate counts on restart", async () => {
    const dir = tempDir();
    const cfg = makeHubConfig(dir);
    const seed = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    const at = "2026-01-02T12:00:00Z";
    seed.state.updateHub(h => {
      h.expiredThreads = { t: { threadId: "t", hubProjectId: "p", sandboxId: "gone", project: "my-app",
        expiredAt: at, parkedAt: at, reason: "parked-ttl" } };
    });
    seed.stop();
    mkdirSync(join(dir, "hub-thread-cache"), { recursive: true });
    writeFileSync(join(dir, "hub-thread-cache", "t.json"), JSON.stringify({
      thread: { id: "t" }, providerThreads: [{ id: "a", driver: "antigravity" }],
      providerTurns: [{ id: "turn", providerThreadId: "a", completedAt: at, model: "gemini",
        turnTokenUsage: { usageStatus: "complete", usageScope: "main_agent", inputTokens: 42, outputTokens: 7 } }],
    }));
    for (let restart = 0; restart < 2; restart++) {
      const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
      try {
        const ws = await openHubClient(cfg, handle.server.port!);
        const frame = await rpc(ws, "recovered", "server.getUsageSummary", hourlyInput());
        expect((frame.exit as { value: { buckets: unknown[] } }).value.buckets).toMatchObject([
          { provider: "antigravity", records: 1, totals: { uncachedInputTokens: 42, outputTokens: 7 } },
        ]);
        expect(handle.state.listHubSandboxes()).toEqual([]);
        ws.close();
      } finally {
        handle.stop();
      }
    }
  });

  test("server.getUsageSummary answers from durable harvests instead of failing", async () => {
    const dir = tempDir();
    const seeded = new UsageHarvestStore(dir);
    seeded.save(harvest("sb-destroyed", [record(Date.parse("2026-01-02T11:00:00.000Z"))]));

    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const ws = await openHubClient(cfg, handle.server.port!);
    const frame = await rpc(ws, "usage-1", "server.getUsageSummary", {
      sinceDay: "2026-01-02",
      untilDay: "2026-01-02",
      timeZone: "UTC",
      resolution: "day",
    });
    const exit = frame.exit as { _tag: string; value?: { buckets?: Array<{ totals: { uncachedInputTokens: number } }> } };
    expect(exit._tag).toBe("Success");
    expect(exit.value?.buckets).toHaveLength(1);
    expect(exit.value?.buckets?.[0]?.totals.uncachedInputTokens).toBe(1_000);
  });

  test("server.refreshUsageRates answers locally from harvested pricing when no VM runs", async () => {
    const dir = tempDir();
    new UsageHarvestStore(dir).save(harvest("sb-destroyed", []));

    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const ws = await openHubClient(cfg, handle.server.port!);
    const frame = await rpc(ws, "rates-1", "server.refreshUsageRates", {});
    const exit = frame.exit as { _tag: string; value?: { status?: string; knownModels?: number; source?: string } };
    expect(exit._tag).toBe("Success");
    expect(exit.value).toMatchObject({ status: "fresh", knownModels: 1, source: "test-rates" });
  });
});


function compactScanCache(records: UsageRecord[]): Record<string, unknown> {
  return {
    version: 18,
    models: ["claude-test"],
    sessions: [...new Set(records.map((row) => row.sessionId))],
    files: {
      "/home/user/.claude/projects/chat/one.jsonl": {
        p: "claude",
        r: records.map((row) => [
          row.timestampMs,
          0,
          row.sessionId === "session-a" ? 0 : 0,
          row.totals.uncachedInputTokens,
          row.totals.cachedInputTokens,
          row.totals.cacheCreationTokens,
          row.totals.outputTokens,
          row.totals.reasoningTokens,
          row.dedupeKey,
          row.reportedCostUsd,
          0,
          null,
        ]),
        t: [],
        mt: [],
      },
    },
    sources: {
      "claude\0/home/user/.claude/projects/chat": { dir: "/home/user/.claude/projects/chat", volumeId: "volume-a" },
    },
  };
}

function startUsageVm(
  scanInputs: unknown[],
  opts: { sources?: UsageSummary["sources"]; summaryBuckets?: Array<Record<string, unknown>>; hangUsage?: boolean; threads?: Array<Record<string, unknown>> } = {},
): { server: Bun.Server<unknown>; url: string } {
  const pricing = { status: "fresh", source: "test-rates", fetchedAt: "2026-01-02T12:00:00.000Z", knownModels: 1 };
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
      message(ws, raw) {
        const frame = JSON.parse(String(raw)) as { _tag?: string; id?: string; tag?: string; payload?: unknown };
        if (frame._tag === "Ping") {
          ws.send(JSON.stringify({ _tag: "Pong" }));
          return;
        }
        if (frame._tag !== "Request" || !frame.tag) return;
        const id = frame.id!;
        const exit = (value: unknown) => ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } }));
        if (frame.tag === "orchestration.subscribeShell") {
          ws.send(JSON.stringify({
            _tag: "Chunk",
            requestId: id,
            values: [
              {
                kind: "snapshot",
                snapshot: { schemaVersion: 2, snapshotSequence: 1, projects: [], threads: opts.threads ?? [], archivedThreads: [] },
              },
            ],
          }));
          return;
        }
        if (frame.tag === "subscribeServerConfig") {
          ws.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [{ type: "snapshot", config: { providers: [], settings: {} } }] }));
          return;
        }
        if (frame.tag === "subscribeServerLifecycle") {
          ws.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [{ version: 1, sequence: 1, type: "ready", payload: {} }] }));
          return;
        }
        if (frame.tag === "server.refreshUsageRates") {
          exit(pricing);
          return;
        }
        if (frame.tag === "server.getUsageSummary") {
          scanInputs.push(frame.payload);
          if (opts.hangUsage) return;
          const input = frame.payload as { sinceDay?: string; untilDay?: string; timeZone?: string };
          exit({
            contractVersion: 6,
            readAt: "2026-01-02T12:00:00.000Z",
            timeZone: input.timeZone ?? "UTC",
            sinceDay: input.sinceDay ?? "1970-01-01",
            untilDay: input.untilDay ?? "2100-12-31",
            buckets: opts.summaryBuckets ?? [],
            sources: opts.sources ?? [],
            pricing,
            scanDurationMs: 1,
          });
          return;
        }
        exit({ ok: true });
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { server, url: `http://127.0.0.1:${server.port}` };
}

function seedRunningSandbox(handle: ReturnType<typeof createSentinelServer>, cfg: SentinelConfig, vmUrl: string, sandboxId = "sb-1"): void {
  const hub = handle.state.ensureHub("Boat Cloud", Object.keys(handle.state.getAllProjects(cfg)));
  const now = new Date().toISOString();
  const record: HubSandboxRecord = {
    sandboxId,
    project: "my-app",
    hubProjectId: hub.projectIds["my-app"]!,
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
}

describe("destroy-time usage harvesting", () => {
  test("tries the previous cache after a truncated new file and retains the exact hour", async () => {
    const dir = tempDir();
    const vm = startUsageVm([]);
    const cfg = makeHubConfig(dir);
    class UpgradingVm extends StubBoatClient {
      async download(_id: string, path: string, local: string) {
        if (path.endsWith("cache-v19.json")) writeFileSync(local, "{");
        else if (path.endsWith("cache-v18.json")) writeFileSync(local, JSON.stringify(compactScanCache([record(Date.parse("2026-01-02T11:00:00Z"))])));
        else throw new Error("not found");
      }
    }
    const handle = createSentinelServer(cfg, new UpgradingVm() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url);
    handle.hub!.usageHarvestPersistWaitMs = 1;
    await handle.hub!.destroyHubSandbox("sb-1", "archive");
    const part = usagePartFromHarvest(new UsageHarvestStore(dir).load("sb-1")!, hourlyInput(), {});
    expect(part.buckets[0].totals.uncachedInputTokens).toBe(1000);
  });

  test("harvests the VM scan cache and rates before deleting the sandbox", async () => {
    const dir = tempDir();
    const scanInputs: unknown[] = [];
    const vm = startUsageVm(scanInputs);
    const usageRecord = record(Date.parse("2026-01-02T11:00:00.000Z"), { dedupeKey: "dedupe-a" });
    const latestRecord = record(Date.parse("2026-01-02T12:00:00.000Z"), { dedupeKey: "dedupe-b" });
    const deleted: string[] = [];
    const scans: string[] = [];

    class UsageBoat extends StubBoatClient {
      async download(_id: string, remotePath: string, localPath: string): Promise<void> {
        if (remotePath.includes("usage-scan-cache")) {
          scans.push(remotePath);
          // T3 writes the latest turns to the changes file, which carries the whole transcript again.
          const records = remotePath.endsWith(".changes") ? [usageRecord, latestRecord] : [usageRecord];
          writeFileSync(localPath, JSON.stringify({ ...compactScanCache(records), version: 21, baseId: "base-a" }));
        } else if (remotePath.includes("usage-model-rates")) {
          writeFileSync(localPath, JSON.stringify({ fetchedAtMs: Date.parse("2026-01-02T12:00:00.000Z"), document: ratesDocument() }));
        } else {
          throw new Error(`unexpected download ${remotePath}`);
        }
      }
      override async exec() {
        return { exitCode: 0, stdout: "vm-host-id\n", stderr: "" };
      }
      override async delete(id: string): Promise<void> {
        deleted.push(id);
      }
    }

    const cfg = makeHubConfig(dir);
    const boat = new UsageBoat();
    const handle = createSentinelServer(cfg, boat as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url, "sb-1");
    handle.hub!.usageHarvestPersistWaitMs = 5;

    await handle.hub!.destroyHubSandbox("sb-1", "test-archive");

    expect(scanInputs.length).toBeGreaterThanOrEqual(1);
    expect(scanInputs[0]).toMatchObject({
      sinceDay: "1970-01-01",
      untilDay: "2100-12-31",
      timeZone: "UTC",
      resolution: "day",
    });
    expect(deleted).toEqual(["sb-1"]);
    const cache = "/home/user/.t3/userdata/usage-scan-cache-v21.json";
    expect(scans).toEqual([`${cache}.changes`, cache]);
    const store = new UsageHarvestStore(dir);
    const saved = store.load("sb-1")!;
    expect(saved.hostId).toBe("vm-host-id");
    expect(saved.scan?.files.flatMap(f => f.records.map(r => r.dedupeKey))).toEqual(["dedupe-a", "dedupe-b"]);
    // The VM is gone, yet its hours still reach T3's rolling 24-hour view.
    expect(usagePartFromHarvest(saved, hourlyInput(), {}).buckets.map(b => [b.hourStart, b.records])).toHaveLength(2);
    expect(saved.rates).toBeNull();
    expect(store.loadRates()).toMatchObject({
      fetchedAtMs: Date.parse("2026-01-02T12:00:00.000Z"),
      document: ratesDocument(),
    });
    expect(saved.pricing).toMatchObject({ status: "fresh", source: "test-rates" });
    const aggregated = aggregateHarvestedUsage({ ...saved, rates: store.loadRates() }, {
      sinceDay: "2026-01-02",
      untilDay: "2026-01-02",
      timeZone: "UTC",
      resolution: "day",
    }, {});
    expect(aggregated?.buckets[0]?.costUsd).toBeCloseTo(0.003, 10);
  });

  test("warns when only another provider's empty cache could be read", async () => {
    const dir = tempDir();
    const vm = startUsageVm([], { summaryBuckets: [summaryBucket(1000)] });
    class NewerT3 extends StubBoatClient {
      async download(_id: string, remotePath: string, localPath: string): Promise<void> {
        if (!remotePath.includes("opencode")) throw new Error("not found");
        writeFileSync(localPath, JSON.stringify({ version: 1, strings: [], databases: { "/home/user/opencode.db": { r: [] } } }));
      }
    }
    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new NewerT3() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url);
    handle.hub!.usageHarvestPersistWaitMs = 1;
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      await handle.hub!.harvestHubSandboxUsage("sb-1");
    } finally {
      console.warn = warn;
    }
    expect(warnings.filter(w => w.includes("no decodable usage cache"))).toHaveLength(1);
    expect(new UsageHarvestStore(dir).load("sb-1")!.summary?.buckets).toHaveLength(1);
  });
});

describe("hub live plus persisted usage merging", () => {
  test.each([false, true])("a live local day does not double-count an overlapping saved UTC report (mixed=%s)", async mixed => {
    const dir = tempDir();
    const item = harvest("live", mixed ? [record(Date.parse("2026-01-05T11:00:00Z"))] : []);
    if (!mixed) item.scan = null;
    item.summary = {
      contractVersion: 6, readAt: item.harvestedAt, timeZone: "UTC", sinceDay: "2026-01-01", untilDay: "2026-01-05",
      sources: [], pricing: item.pricing!, scanDurationMs: 0,
      buckets: [summaryBucket(1000), { ...summaryBucket(700), day: "2026-01-04" }],
    };
    new UsageHarvestStore(dir).save(item);
    // The event at 02:00 UTC is on the previous local day in Mexico City.
    const vm = startUsageVm([], { summaryBuckets: [{ ...summaryBucket(1000), day: "2026-01-01" }] });
    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url, "live");
    const ws = await openHubClient(cfg, handle.server.port!);
    const { exit } = await rpc(ws, "local-day", "server.getUsageSummary", {
      sinceDay: "2026-01-01", untilDay: "2026-01-04", timeZone: "America/Mexico_City", resolution: "day",
    });
    const buckets = (exit as { value: UsageSummary }).value.buckets;
    expect(buckets.map(b => [b.day, b.totals.uncachedInputTokens])).toEqual([["2026-01-01", 1000], ["2026-01-04", 700]]);
  });

  test("keeps the last reading while a running VM returns an empty result for the same window", async () => {
    const dir = tempDir();
    new UsageHarvestStore(dir).save(harvest("live", [record(Date.parse("2026-01-02T11:00:00Z"))]));
    const vm = startUsageVm([]);
    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url, "live");
    const ws = await openHubClient(cfg, handle.server.port!);
    const read = async (id: string, input: UsageSummaryInput) => {
      const { exit } = await rpc(ws, id, "server.getUsageSummary", input);
      return (exit as { value: UsageSummary }).value.buckets;
    };
    expect((await read("same", hourlyInput())).map(b => b.totals.uncachedInputTokens)).toEqual([1000]);
    expect(await read("other", { sinceDay: "2026-01-05", untilDay: "2026-01-05", timeZone: "UTC" })).toEqual([]);
  });

  test("answers with all running VMs and excludes their stale harvests while they answer", async () => {
    const dir = tempDir();
    const store = new UsageHarvestStore(dir);
    store.save(harvest("sb-destroyed", [record(Date.parse("2026-01-02T11:00:00.000Z"))]));
    store.save(harvest("sb-live", [record(Date.parse("2026-01-02T11:00:00.000Z"), { sessionId: "stale-live-copy" })]));

    const scanInputs: unknown[] = [];
    const vm = startUsageVm(scanInputs, { summaryBuckets: [summaryBucket(2_000, 0.2)] });
    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url, "sb-live");
    const sb = handle.state.getHubSandbox("sb-live")!;
    await (handle.hub as unknown as { ensureBridgeOpen(sb: unknown): Promise<unknown> }).ensureBridgeOpen(sb);

    const ws = await openHubClient(cfg, handle.server.port!);
    const frame = await rpc(ws, "usage-live", "server.getUsageSummary", {
      sinceDay: "2026-01-02",
      untilDay: "2026-01-02",
      timeZone: "UTC",
      resolution: "day",
      ifRevision: "aggregate-revision-not-valid-per-vm",
    });
    const exit = frame.exit as {
      _tag: string;
      value?: { buckets?: Array<{ totals: { uncachedInputTokens: number } }> };
    };
    expect(exit._tag).toBe("Success");
    expect(exit.value?.buckets).toHaveLength(2);
    expect(exit.value?.buckets?.reduce((sum, bucket) => sum + bucket.totals.uncachedInputTokens, 0)).toBe(3_000);
    expect(scanInputs[0]).not.toHaveProperty("ifRevision");
  });

  test("uses a running VM's last harvest as fallback when its usage read times out", async () => {
    const dir = tempDir();
    new UsageHarvestStore(dir).save(
      harvest("sb-live", [record(Date.parse("2026-01-02T11:00:00.000Z"), { sessionId: "fallback-copy" })]),
    );

    const scanInputs: unknown[] = [];
    const vm = startUsageVm(scanInputs, { hangUsage: true });
    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url, "sb-live");
    handle.hub!.usageLiveQueryTimeoutMs = 30;
    const sb = handle.state.getHubSandbox("sb-live")!;
    await (handle.hub as unknown as { ensureBridgeOpen(sb: unknown): Promise<unknown> }).ensureBridgeOpen(sb);

    const ws = await openHubClient(cfg, handle.server.port!);
    const frame = await rpc(ws, "usage-timeout", "server.getUsageSummary", {
      sinceDay: "2026-01-02",
      untilDay: "2026-01-02",
      timeZone: "UTC",
      resolution: "day",
    });
    const exit = frame.exit as {
      _tag: string;
      value?: { buckets?: Array<{ totals: { uncachedInputTokens: number } }> };
    };
    expect(exit._tag).toBe("Success");
    expect(exit.value?.buckets).toHaveLength(1);
    expect(exit.value?.buckets?.[0]?.totals.uncachedInputTokens).toBe(1_000);
  });
});

describe("parked VM usage backfill", () => {
  function backfillBoat(vm: { url: string }, events: string[], usageRecord: UsageRecord): StubBoatClient {
    class BackfillBoat extends StubBoatClient {
      override async hostPublic(): Promise<string> {
        return vm.url;
      }
      override async resume(id: string): Promise<"resumed"> {
        events.push(`resume:${id}`);
        return "resumed";
      }
      override async stop(id: string): Promise<void> {
        events.push(`stop:${id}`);
      }
      async download(_id: string, remotePath: string, localPath: string): Promise<void> {
        if (remotePath.includes("usage-scan-cache")) {
          writeFileSync(localPath, JSON.stringify(compactScanCache([usageRecord])));
        } else if (remotePath.includes("usage-model-rates")) {
          writeFileSync(localPath, JSON.stringify({ fetchedAtMs: Date.parse("2026-01-02T12:00:00.000Z"), document: ratesDocument() }));
        } else {
          throw new Error(`unexpected download ${remotePath}`);
        }
      }
      override async exec() {
        return { exitCode: 0, stdout: "backfill-host\n", stderr: "" };
      }
    }
    return new BackfillBoat();
  }

  function delegatedStopThread(): Record<string, unknown> {
    return {
      id: "thread-delegated",
      title: "Delegated worker",
      status: "interrupted",
      settled: false,
      settledAt: null,
      activeRunId: null,
      activityRunStatus: null,
      archivedAt: null,
      deletedAt: null,
      pendingBackgroundTasks: [],
      delegatedFrom: { environmentId: "env-coordinator", threadId: "coordinator-thread" },
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-delegated" },
    };
  }

  function seedDelegatedParkedSandbox(
    handle: ReturnType<typeof createSentinelServer>,
    cfg: SentinelConfig,
    vmUrl: string,
    sandboxId: string,
  ) {
    seedRunningSandbox(handle, cfg, vmUrl, sandboxId);
    const parkedState = {
      sleepingSince: "2026-01-02T11:20:00.000Z",
      parkedAt: "2026-01-02T11:30:00.000Z",
      sleepReason: "Stopped (delegated task stopped; VM parked)",
    };
    handle.state.updateHubSandbox(sandboxId, (sb) => {
      sb.phase = "sleeping";
      sb.threadIds = ["thread-delegated"];
      sb.sleepingSince = parkedState.sleepingSince;
      sb.parkedAt = parkedState.parkedAt;
      sb.sleepReason = parkedState.sleepReason;
    });
    return parkedState;
  }

  test("sleep with no bridge saves the on-disk scan without reconnecting the shell", async () => {
    const cfg = makeHubConfig(tempDir());
    const events: string[] = [];
    const boat = backfillBoat({ url: "http://127.0.0.1:1" }, events, record(Date.now()));
    const handle = createSentinelServer(cfg, boat as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, "http://127.0.0.1:1");
    await handle.hub!.sleepHubSandbox("sb-1");
    expect(events).toEqual(["stop:sb-1"]);
    expect(new UsageHarvestStore(cfg.stateDir).source("sb-1")).toBe("scan");
  });

  test("a stalled rate download cannot block sleep or discard a completed scan", async () => {
    const cfg = makeHubConfig(tempDir());
    const vm = startUsageVm([]);
    const boat = backfillBoat(vm, [], record(Date.now())) as StubBoatClient & {
      download(id: string, path: string, local: string): Promise<void>;
    };
    const download = boat.download.bind(boat);
    boat.download = (id, path, local) => path.includes("usage-model-rates") ? new Promise(() => {}) : download(id, path, local);
    const handle = createSentinelServer(cfg, boat as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url);
    handle.hub!.usageHarvestTransferTimeoutSecs = 0.1;
    await handle.hub!.sleepHubSandbox("sb-1");
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("sleeping");
    expect(new UsageHarvestStore(cfg.stateDir).source("sb-1")).toBe("scan");
  });

  test("a timed-out final scan salvages the existing file and still leaves the disk eligible for retry", async () => {
    const cfg = makeHubConfig(tempDir());
    const vm = startUsageVm([], { hangUsage: true });
    const handle = createSentinelServer(cfg, backfillBoat(vm, [], record(Date.now())) as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url);
    await (handle.hub as unknown as { ensureBridgeOpen(sb: unknown): Promise<unknown> }).ensureBridgeOpen(handle.state.getHubSandbox("sb-1"));
    handle.hub!.usageHarvestScanTimeoutMs = 100;
    await handle.hub!.sleepHubSandbox("sb-1");
    expect(new UsageHarvestStore(cfg.stateDir).source("sb-1")).toBe("scan");
    expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ phase: "sleeping", usageCaptureFailed: true });
  });

  test("a partial source with saved records can still archive without a billable retry loop", async () => {
    const cfg = makeHubConfig(tempDir());
    cfg.hub!.autoArchiveAfterHours = 1;
    const vm = startUsageVm([], { sources: [{
      fingerprint: { provider: "claude", resolvedHomePath: "/home/user/.claude/projects/chat", hostId: "h", volumeId: "v" },
      status: "partial", scannedFiles: 1, skippedFiles: 0, malformedRecords: 1, distinctSessions: 1, message: "bad line",
    }] });
    const handle = createSentinelServer(cfg, backfillBoat(vm, [], record(Date.now())) as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url);
    await (handle.hub as unknown as { ensureBridgeOpen(sb: unknown): Promise<unknown> }).ensureBridgeOpen(handle.state.getHubSandbox("sb-1"));
    handle.hub!.usageHarvestPersistWaitMs = 1;
    await handle.hub!.sleepHubSandbox("sb-1");
    expect(handle.state.getHubSandbox("sb-1")?.usageCaptureFailed).toBeUndefined();
    expect((await handle.hub!.backfillSleepingUsage()).total).toBe(0);
    expect(await handle.hub!.autoArchiveSleepingSandboxes(Date.now() + 7200000)).toBe(1);
    expect(new UsageHarvestStore(cfg.stateDir).source("sb-1")).toBe("scan");
  });

  test("a VM with no chats, bridge or history can sleep without blocking idle cleanup", async () => {
    const cfg = makeHubConfig(tempDir());
    cfg.hub!.autoArchiveAfterHours = 1;
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, "http://127.0.0.1:1");
    await handle.hub!.sleepHubSandbox("sb-1");
    expect(await handle.hub!.autoArchiveSleepingSandboxes(Date.now() + 7200000)).toBe(1);
  });

  test("a failed scan cannot silently auto-archive the only disk, including after restart", async () => {
    const cfg = makeHubConfig(tempDir());
    cfg.hub!.autoArchiveAfterHours = 1;
    const scans: unknown[] = [];
    const vm = startUsageVm(scans, { hangUsage: true });
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    try {
      seedRunningSandbox(handle, cfg, vm.url);
      await (handle.hub as unknown as { ensureBridgeOpen(sb: unknown): Promise<unknown> }).ensureBridgeOpen(handle.state.getHubSandbox("sb-1"));
      handle.hub!.usageHarvestScanTimeoutMs = 100;
      await handle.hub!.sleepHubSandbox("sb-1");
      expect(scans).toHaveLength(1);
      expect(handle.state.getHubSandbox("sb-1")).toMatchObject({ phase: "sleeping", usageCaptureFailed: true });
    } finally {
      handle.stop();
    }
    const ready = startUsageVm([]);
    const events: string[] = [];
    const retry = createSentinelServer(cfg, backfillBoat(ready, events, record(Date.now())) as never, { startBackgroundLoops: false });
    cleanups.push(() => retry.stop());
    const later = Date.now() + 7200000;
    expect(await retry.hub!.autoArchiveSleepingSandboxes(later)).toBe(0);
    retry.hub!.usageHarvestPersistWaitMs = 1;
    expect(await retry.hub!.backfillSleepingUsage()).toMatchObject({ harvested: 1, failed: 0 });
    expect(await retry.hub!.autoArchiveSleepingSandboxes(later)).toBe(1);
    expect(new UsageHarvestStore(cfg.stateDir).source("sb-1")).toBe("scan");
  });

  test("an empty snapshot cannot block recovery, later turns survive a truncated projection and deletion", async () => {
    const dir = tempDir();
    const cfg = makeHubConfig(dir);
    new UsageHarvestStore(dir).save(harvest("sb-1", []));
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, "http://127.0.0.1:1");
    handle.state.updateHubSandbox("sb-1", s => { s.threadIds = ["t"]; s.phase = "sleeping"; });
    mkdirSync(join(dir, "hub-thread-cache"), { recursive: true });
    const write = (id: string, inputTokens: number) => writeFileSync(join(dir, "hub-thread-cache/t.json"), JSON.stringify({
      thread: { id: "t" }, providerThreads: [{ id: "a", driver: "claudeAgent" }],
      providerTurns: [{ id, providerThreadId: "a", completedAt: "2026-01-02T12:00:00Z", model: "claude-test",
        turnTokenUsage: { usageStatus: "complete", usageScope: "main_agent", inputTokens, outputTokens: 7 } }],
    }));
    write("one", 42);
    handle.hub!.announceStoppedRuns("sb-1");
    expect(new UsageHarvestStore(dir).source("sb-1")).toBe("turns");
    write("two", 500);
    await handle.hub!.forgetVanishedSandbox("sb-1");
    const saved = new UsageHarvestStore(dir).load("sb-1")!;
    expect(usagePartFromHarvest(saved, hourlyInput(), {}).buckets).toMatchObject([
      { records: 2, totals: { uncachedInputTokens: 542, outputTokens: 14 } },
    ]);
  });

  test("a completed run saves a scan before sleep and ignores repeated updates", async () => {
    const dir = tempDir();
    const cfg = makeHubConfig(dir);
    const scans: unknown[] = [];
    const vm = startUsageVm(scans);
    const boat = backfillBoat(vm, [], record(Date.now()));
    const handle = createSentinelServer(cfg, boat as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url);
    handle.hub!.usageHarvestPersistWaitMs = 1;
    const hub = handle.hub as unknown as {
      handleVmShellItems(id: string, items: unknown[]): void;
      usageHarvests: Map<string, Promise<boolean>>;
    };
    const update = (status: string) => hub.handleVmShellItems("sb-1", [
      { kind: "thread.updated", thread: { id: "t", status, providerInstanceId: "claudeAgent" } },
    ]);
    update("running");
    expect(scans).toHaveLength(0);
    update("completed");
    update("completed");
    expect(await hub.usageHarvests.get("sb-1")).toBe(true);
    expect(scans).toHaveLength(1);
    const before = new UsageHarvestStore(dir).load("sb-1");
    expect(before?.scan?.files).toHaveLength(1);
  });

  test("an empty read with no usable cache preserves the last nonempty scan", async () => {
    const dir = tempDir();
    const cfg = makeHubConfig(dir);
    const before = harvest("sb-1", [record(Date.now())]);
    new UsageHarvestStore(dir).save(before);
    const vm = startUsageVm([]);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url);
    handle.hub!.usageHarvestPersistWaitMs = 1;
    expect(await handle.hub!.harvestHubSandboxUsage("sb-1")).toBe(false);
    expect(new UsageHarvestStore(dir).load("sb-1")).toEqual(before);
  });

  test("includes missing idle sleepers and restores their original timestamp without parking them", async () => {
    const dir = tempDir();
    const vm = startUsageVm([]);
    const events: string[] = [];
    const cfg = makeHubConfig(dir);
    new UsageHarvestStore(dir).save(harvest("covered", [record(Date.now())]));
    new UsageHarvestStore(dir).save(harvest("empty", []));
    const handle = createSentinelServer(cfg, backfillBoat(vm, events, record(Date.now())) as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const before = { phase: "sleeping" as const, sleepingSince: "2026-01-02T12:04:00Z", parkedAt: null, sleepReason: "idle" };
    for (const id of ["idle", "covered", "empty"]) {
      seedRunningSandbox(handle, cfg, vm.url, id);
      handle.state.updateHubSandbox(id, sb => Object.assign(sb, before, id === "covered" ? { parkedAt: before.sleepingSince } : {}));
    }
    handle.hub!.usageHarvestPersistWaitMs = 5;
    expect(await handle.hub!.backfillSleepingUsage()).toMatchObject({ total: 2, harvested: 2, failed: 0 });
    expect(events).toEqual(["resume:idle", "stop:idle", "resume:empty", "stop:empty"]);
    expect(handle.state.getHubSandbox("idle")).toMatchObject(before);
  });

  test("wakes a parked VM, harvests it once, and parks it again", async () => {
    const dir = tempDir();
    const scanInputs: unknown[] = [];
    const vm = startUsageVm(scanInputs);
    const usageRecord = record(Date.parse("2026-01-02T11:00:00.000Z"), { dedupeKey: "backfill-dedupe" });
    const events: string[] = [];

    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, backfillBoat(vm, events, usageRecord) as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    seedRunningSandbox(handle, cfg, vm.url, "sb-parked");
    handle.state.updateHubSandbox("sb-parked", (sb) => {
      sb.phase = "sleeping";
      sb.sleepingSince = "2026-01-02T11:30:00.000Z";
      sb.parkedAt = "2026-01-02T11:30:00.000Z";
      sb.sleepReason = "settled";
    });
    handle.hub!.usageHarvestPersistWaitMs = 5;

    const result = await handle.hub!.backfillSleepingUsage();

    expect(result).toMatchObject({ ok: true, total: 1, harvested: 1, reparked: 1, failed: 0 });
    expect(events).toEqual(["resume:sb-parked", "stop:sb-parked"]);
    expect(scanInputs.length).toBeGreaterThanOrEqual(1);
    expect(new UsageHarvestStore(dir).load("sb-parked")?.scan?.files[0]?.records[0]?.dedupeKey).toBe("backfill-dedupe");
    const after = handle.state.getHubSandbox("sb-parked")!;
    expect(after.phase).toBe("sleeping");
    expect(after.parkedAt).toBeTruthy();
  });

  test("restores a delegated-stop park exactly when its chat is not settled", async () => {
    const dir = tempDir();
    const scanInputs: unknown[] = [];
    const vm = startUsageVm(scanInputs, { threads: [delegatedStopThread()] });
    const usageRecord = record(Date.parse("2026-01-02T11:00:00.000Z"), { dedupeKey: "delegated-backfill-dedupe" });
    const events: string[] = [];

    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, backfillBoat(vm, events, usageRecord) as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const parkedState = seedDelegatedParkedSandbox(handle, cfg, vm.url, "sb-delegated-parked");
    handle.hub!.usageHarvestPersistWaitMs = 5;

    const result = await handle.hub!.backfillSleepingUsage();

    expect(result).toMatchObject({ ok: true, total: 1, harvested: 1, reparked: 1, failed: 0 });
    expect(events).toEqual(["resume:sb-delegated-parked", "stop:sb-delegated-parked"]);
    expect(scanInputs.length).toBeGreaterThanOrEqual(1);
    expect(new UsageHarvestStore(dir).load("sb-delegated-parked")?.scan?.files[0]?.records[0]?.dedupeKey).toBe(
      "delegated-backfill-dedupe",
    );
    expect(handle.state.getHubSandbox("sb-delegated-parked")).toMatchObject({
      phase: "sleeping",
      sleepingSince: parkedState.sleepingSince,
      parkedAt: parkedState.parkedAt,
      sleepReason: parkedState.sleepReason,
    });
  });

  test("restores the prior park state when the harvest step throws", async () => {
    const dir = tempDir();
    const scanInputs: unknown[] = [];
    const vm = startUsageVm(scanInputs, { threads: [delegatedStopThread()] });
    const usageRecord = record(Date.parse("2026-01-02T11:00:00.000Z"), { dedupeKey: "throwing-backfill-dedupe" });
    const events: string[] = [];

    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, backfillBoat(vm, events, usageRecord) as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const parkedState = seedDelegatedParkedSandbox(handle, cfg, vm.url, "sb-throwing-parked");
    handle.hub!.usageHarvestPersistWaitMs = 5;
    (handle.hub as unknown as { harvestHubSandboxUsage: unknown }).harvestHubSandboxUsage = async () => {
      throw new Error("harvest exploded");
    };

    const result = await handle.hub!.backfillSleepingUsage();

    expect(result).toMatchObject({ ok: false, total: 1, harvested: 0, reparked: 1, failed: 1 });
    expect(result.results[0]).toMatchObject({ sandboxId: "sb-throwing-parked", harvested: false, reparked: true, error: "harvest exploded" });
    expect(events).toEqual(["resume:sb-throwing-parked", "stop:sb-throwing-parked"]);
    expect(handle.state.getHubSandbox("sb-throwing-parked")).toMatchObject({
      phase: "sleeping",
      sleepingSince: parkedState.sleepingSince,
      parkedAt: parkedState.parkedAt,
      sleepReason: parkedState.sleepReason,
    });
  });
});

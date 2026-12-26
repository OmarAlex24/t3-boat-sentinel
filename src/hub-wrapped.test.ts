import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SentinelConfig } from "./config.ts";
import { UsageHarvestStore, type UsageHarvest, type UsageRecord } from "./hub-usage.ts";
import {
  WRAPPED_END_MS,
  WRAPPED_START_MS,
  WRAPPED_TURNS_START_MS,
  WrappedHarvestStore,
  buildWrappedModelCatalog,
  extractParentDelegationsBackfill,
  extractSpendFromUsageHarvest,
  extractWrappedFromProjection,
  mergeWrappedHistories,
  resolveWrappedModelName,
  validateWrappedHistory,
  wrappedFamilyOf,
  wrappedModelName,
  type WrappedHistory,
} from "./hub-wrapped.ts";
import {
  createSentinelServer,
  parseWrappedExportParentArgs,
  parseWrappedImportArgs,
} from "./index.ts";
import type { HubSandboxRecord } from "./state.ts";
import { multiConfig } from "./testing/multi-env-config.ts";
import { loadT3Contracts } from "./testing/t3-contracts.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(prefix = "t3-hub-wrapped-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ratesDocument(): Record<string, unknown> {
  return {
    "claude-opus-5-5": {
      input_cost_per_token: 0.000015,
      output_cost_per_token: 0.000075,
      cache_read_input_token_cost: 0.0000015,
      cache_creation_input_token_cost: 0.00001875,
    },
    "gemini-4-neon": {
      input_cost_per_token: 0.000005,
      output_cost_per_token: 0.000025,
      cache_read_input_token_cost: 0.0000005,
      cache_creation_input_token_cost: 0.00000625,
    },
    "gpt-6.3-astra": {
      input_cost_per_token: 0.00001,
      output_cost_per_token: 0.00004,
      cache_read_input_token_cost: 0.000001,
      cache_creation_input_token_cost: 0.00001,
    },
  };
}

function usageRecord(timestampMs: number, extra: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs,
    model: "claude-opus-5-5",
    sessionId: "sess-1",
    totals: {
      uncachedInputTokens: 100_000,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 20_000,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: null,
    ...extra,
  };
}

function usageHarvest(sandboxId: string, records: UsageRecord[], extra: Partial<UsageHarvest> = {}): UsageHarvest {
  return {
    version: 1,
    sandboxId,
    harvestedAt: "2026-12-05T12:00:00.000Z",
    hostId: `host-${sandboxId}`,
    scan: {
      files:
        records.length > 0
          ? [{ path: "/home/user/.claude/projects/chat/one.jsonl", provider: "claude", records, malformedRecords: [] }]
          : [],
      sources: [{ provider: "claude", dir: "/home/user/.claude/projects/chat", volumeId: "vol-a" }],
    },
    rates: { fetchedAtMs: Date.parse("2026-12-05T12:00:00.000Z"), document: ratesDocument() },
    summary: null,
    pricing: { status: "fresh", source: "test-rates", fetchedAt: "2026-12-05T12:00:00.000Z", knownModels: 3 },
    ...extra,
  };
}

function makeWrappedHistory(overrides: Partial<WrappedHistory> = {}): WrappedHistory {
  return {
    threads: ["thread-1"],
    models: [{ name: "Opus 5.5", family: "claude" }],
    prompts: [{ t: 0, at: Date.parse("2026-11-25T10:00:00.000Z"), f: "claude", m: 0 }],
    settled: [[0, Date.parse("2026-11-25T11:00:00.000Z")]],
    turns: [[0, Date.parse("2026-11-25T10:00:00.000Z"), Date.parse("2026-11-25T10:05:00.000Z")]],
    tasks: [],
    spend: {
      since: Date.parse("2026-11-25T00:00:00.000Z"),
      items: [{ t: 0, m: 0, d: "claudeAgent", usd: 2.5 }],
      byDay: [[0, Date.UTC(2026, 10, 25), 2.5]],
    },
    ...overrides,
  };
}

describe("model family & display name normalization", () => {
  test("maps families and display names matching T3 server.mjs", () => {
    expect(wrappedFamilyOf("claudeAgent", "claude-opus-5-5")).toBe("claude");
    expect(wrappedFamilyOf("antigravity", "gemini-4-neon")).toBe("gemini");
    expect(wrappedFamilyOf("codex", "gpt-6.3-astra")).toBe("codex");
    expect(wrappedFamilyOf("cursor", "grok-4")).toBe("cursor");
    expect(wrappedFamilyOf("opencode", "glm-5")).toBe("opencode");
    expect(wrappedFamilyOf("opencode", "anthropic/claude-sonnet-4-6")).toBe("claude");
    expect(wrappedFamilyOf("kiro", "custom")).toBe("kiro");
    expect(wrappedFamilyOf("muse", "muse-1")).toBe("muse");
    expect(wrappedFamilyOf("pi", "custom")).toBe("pi");
    expect(wrappedFamilyOf("fx", "custom")).toBe("fx");
    expect(wrappedFamilyOf("unknown-driver", "mystery")).toBe("other");

    expect(wrappedModelName("Claude Opus 5.5 (High)")).toBe("Opus 5.5");
    expect(wrappedModelName("Claude Sonnet 4.6 (Max)")).toBe("Sonnet 4.6");
    expect(wrappedModelName("Gemini Neon")).toBe("Gemini 4 Neon");
    expect(wrappedModelName("GPT-6.3-Astra")).toBe("GPT-6.3 Astra");

    expect(resolveWrappedModelName("claude-opus-5-5")).toBe("Opus 5.5");
    expect(resolveWrappedModelName("claude-opus-5-6-high")).toBe("Opus 5.6");
    expect(resolveWrappedModelName("claude-fable-5-2-xhigh")).toBe("Fable 5.2");
    expect(resolveWrappedModelName("gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(resolveWrappedModelName("gemini-4-neon-xhigh")).toBe("Gemini 4 Neon");
    expect(resolveWrappedModelName("gpt-6.3-astra")).toBe("GPT-6.3 Astra");
    expect(resolveWrappedModelName("gpt-6.3-astra-medium")).toBe("GPT-6.3 Astra");

    const catalog = buildWrappedModelCatalog([
      { models: [{ slug: "custom-slug", name: "Claude Opus 5.6 (Max)" }] },
    ]);
    expect(resolveWrappedModelName("custom-slug", catalog)).toBe("Opus 5.6");
  });
});

describe("validateWrappedHistory", () => {
  test("accepts valid payloads, normalizes unknown families to other, truncates timestamps, and strips fromThreads", () => {
    const validated = validateWrappedHistory({
      threads: ["t1"],
      models: [{ name: "Custom", family: "future-family" }],
      prompts: [{ t: 0, at: 1767225600123.9, f: "unknown-fam", m: 0, phone: 1, untyped: 1 }],
      settled: [[0, 1767225700000.4]],
      turns: [[0, 1767225600000.1, 1767225660000.8]],
      tasks: [{ t: 0, at: 1767225650000.2, from: 0, to: 0 }],
      spend: {
        since: 1767225600000.5,
        items: [
          { t: 0, m: 0, d: "claudeAgent", usd: 1.25 },
          { t: 0, m: 0, d: "", usd: 0.5 },
          { t: 0, m: 0, usd: 0.25 },
        ],
        byDay: [[0, 1767225600000.9, 1.25]],
      },
      fromThreads: 1,
    });
    expect(validated).not.toBeNull();
    expect(validated!.models[0]?.family).toBe("other");
    expect(validated!.prompts[0]).toEqual({ t: 0, at: 1767225600123, f: "other", m: 0, phone: 1, untyped: 1 });
    expect(validated!.settled[0]).toEqual([0, 1767225700000]);
    expect(validated!.turns[0]).toEqual([0, 1767225600000, 1767225660000]);
    expect(validated!.spend?.since).toBe(1767225600000);
    expect(validated!.spend?.items.map((item) => item.d)).toEqual(["claudeAgent", "", ""]);
    expect(validated!.spend?.items.every(({ d }) => d !== undefined)).toBe(true);
    expect("fromThreads" in (validated as unknown as Record<string, unknown>)).toBe(false);
  });

  test("rejects malformed payloads, out-of-bounds indices, and negative/NaN values", () => {
    const base = makeWrappedHistory();
    expect(validateWrappedHistory(null)).toBeNull();
    expect(validateWrappedHistory("not-an-object")).toBeNull();
    expect(validateWrappedHistory({ ok: true })).toBeNull();
    expect(validateWrappedHistory({ ...base, threads: [""] })).toBeNull();
    expect(validateWrappedHistory({ ...base, prompts: [{ t: 1, at: 1000, f: "claude" }] })).toBeNull();
    expect(validateWrappedHistory({ ...base, prompts: [{ t: -1, at: 1000, f: "claude" }] })).toBeNull();
    expect(validateWrappedHistory({ ...base, prompts: [{ t: 0, at: 1000, f: "claude", m: 5 }] })).toBeNull();
    expect(validateWrappedHistory({ ...base, prompts: [{ t: 0, at: Number.NaN, f: "claude" }] })).toBeNull();
    expect(validateWrappedHistory({ ...base, prompts: [{ t: 0, at: -5, f: "claude" }] })).toBeNull();
    expect(validateWrappedHistory({ ...base, prompts: [{ t: 0, at: 1000, f: "claude", phone: 2 }] })).toBeNull();
    expect(validateWrappedHistory({ ...base, settled: [[0, 1000, 2000]] })).toBeNull();
    expect(validateWrappedHistory({ ...base, turns: [[9, 1000, 2000]] })).toBeNull();
    expect(validateWrappedHistory({ ...base, tasks: [{ t: 0, at: 1000, to: 99 }] })).toBeNull();
    expect(
      validateWrappedHistory({
        ...base,
        spend: { since: 0, items: [{ t: 0, usd: -0.5 }] },
      }),
    ).toBeNull();
    expect(
      validateWrappedHistory({
        ...base,
        spend: { since: 0, items: [{ t: 0, usd: Number.POSITIVE_INFINITY }] },
      }),
    ).toBeNull();
    expect(
      validateWrappedHistory({
        ...base,
        spend: { since: 0, items: [], byDay: [[0, 1000, Number.NaN]] },
      }),
    ).toBeNull();
  });
});

describe("extractWrappedFromProjection", () => {
  test("extracts prompts (with pre-PR-#165 delegated safeguard), untyped, phone, settled, turns, tasks, and priced spend", () => {
    const projection = {
      thread: {
        id: "thread-delegated-1",
        providerInstanceId: "claudeAgent",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        delegatedFrom: { environmentId: "env-mac", threadId: "parent-1", title: "Parent" },
        settledAt: "2026-12-01T15:00:00.000Z",
        deletedAt: null,
      },
      messages: [
        // Pre-PR-#165 delegated agent message -> MUST be excluded!
        {
          id: "m-delegated-mcp",
          role: "user",
          createdBy: "user",
          creationSource: "mcp",
          text: "Do the delegated work",
          runId: "r1",
          createdAt: "2026-12-01T10:00:00.000Z",
        },
        // Direct human web prompt on the same delegated thread -> MUST be counted!
        {
          id: "m-human-web",
          role: "user",
          createdBy: "user",
          creationSource: "web",
          text: "Thanks, also check the tests",
          runId: "r2",
          createdAt: "2026-12-01T10:10:00.000Z",
        },
        // Mobile slash command -> phone: 1, untyped: 1
        {
          id: "m-mobile-slash",
          role: "user",
          createdBy: "user",
          creationSource: "mobile",
          text: "   /compact",
          runId: "r3",
          createdAt: "2026-12-01T10:20:00.000Z",
        },
        // Async answer -> untyped: 1
        {
          id: "async-answer:req-1",
          role: "user",
          createdBy: "user",
          creationSource: "web",
          text: "Yes proceed",
          runId: "r4",
          createdAt: "2026-12-01T10:30:00.000Z",
        },
        // Server-sourced message with run -> untyped: 1
        {
          id: "m-server",
          role: "user",
          createdBy: "user",
          creationSource: "server",
          text: "Auto continue",
          runId: "r5",
          createdAt: "2026-12-01T10:40:00.000Z",
        },
        // Scheduled task -> excluded
        {
          id: "m-sched",
          role: "user",
          createdBy: "user",
          creationSource: "server",
          scheduledTaskId: "sched-1",
          text: "Nightly check",
          runId: "r6",
          createdAt: "2026-12-01T10:50:00.000Z",
        },
        // Assistant message -> excluded
        {
          id: "m-assistant",
          role: "assistant",
          createdBy: "agent",
          creationSource: "provider",
          text: "Done!",
          createdAt: "2026-12-01T11:05:00.000Z",
        },
      ],
      runs: [
        { id: "r2", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" } },
        { id: "r3", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" } },
        { id: "r4", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" } },
        { id: "r5", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" } },
      ],
      providerThreads: [{ id: "pt-1", driver: "claudeAgent" }],
      providerTurns: [
        // Before Nov 22 -> excluded from turns, still priced for spend (in 2026 year window)
        {
          id: "turn-early",
          providerThreadId: "pt-1",
          model: "claude-opus-5-5",
          startedAt: "2026-10-15T10:00:00.000Z",
          completedAt: "2026-10-15T10:02:00.000Z",
          turnTokenUsage: {
            usageStatus: "complete",
            inputTokens: 100_000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 10_000,
          },
        },
        // In Nov 22..Dec 21 -> included in BOTH turns and spend
        {
          id: "turn-nov",
          providerThreadId: "pt-1",
          model: "claude-opus-5-5",
          startedAt: "2026-12-01T10:10:00.000Z",
          completedAt: "2026-12-01T10:15:00.000Z",
          turnTokenUsage: {
            usageStatus: "complete",
            inputTokens: 100_000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 10_000,
          },
        },
        // Local command -> excluded from spend
        {
          id: "turn-local",
          providerThreadId: "pt-1",
          model: "claude-opus-5-5",
          startedAt: "2026-12-01T10:20:00.000Z",
          completedAt: "2026-12-01T10:20:05.000Z",
          turnTokenUsage: {
            usageStatus: "complete",
            localCommand: true,
            inputTokens: 500_000,
            outputTokens: 100_000,
          },
        },
        // Partial usage -> excluded from spend
        {
          id: "turn-partial",
          providerThreadId: "pt-1",
          model: "claude-opus-5-5",
          startedAt: "2026-12-01T10:25:00.000Z",
          completedAt: "2026-12-01T10:26:00.000Z",
          turnTokenUsage: {
            usageStatus: "partial",
            inputTokens: 500_000,
            outputTokens: 100_000,
          },
        },
      ],
      subagents: [
        {
          id: "sub-app",
          origin: "app_owned",
          runId: "r2",
          driver: "antigravity",
          model: "gemini-4-neon",
          completedAt: "2026-12-01T10:14:00.000Z",
        },
        {
          id: "sub-native",
          origin: "provider_native",
          driver: "claudeAgent",
          model: "claude-opus-5-5",
          completedAt: "2026-12-01T10:14:30.000Z",
        },
      ],
    };

    const extracted = extractWrappedFromProjection(projection, { rates: ratesDocument() })!;
    expect(extracted.threads).toEqual(["thread-delegated-1"]);
    // 4 human/server prompts counted; mcp-on-delegated, scheduled, import-without-run, assistant excluded
    expect(extracted.prompts).toHaveLength(4);
    expect(extracted.prompts[0]).toMatchObject({ at: Date.parse("2026-12-01T10:10:00.000Z"), f: "claude" });
    expect(extracted.prompts[0]!.phone).toBeUndefined();
    expect(extracted.prompts[0]!.untyped).toBeUndefined();
    expect(extracted.prompts[1]).toMatchObject({
      at: Date.parse("2026-12-01T10:20:00.000Z"),
      phone: 1,
      untyped: 1,
    });
    expect(extracted.prompts[2]).toMatchObject({
      at: Date.parse("2026-12-01T10:30:00.000Z"),
      untyped: 1,
    });
    expect(extracted.prompts[3]).toMatchObject({
      at: Date.parse("2026-12-01T10:40:00.000Z"),
      untyped: 1,
    });

    expect(extracted.settled).toEqual([[0, Date.parse("2026-12-01T15:00:00.000Z")]]);
    // Only turns >= Nov 22 (3 turns on Dec 1; Oct 15 excluded)
    expect(extracted.turns).toHaveLength(3);
    expect(extracted.turns[0]).toEqual([
      0,
      Date.parse("2026-12-01T10:10:00.000Z"),
      Date.parse("2026-12-01T10:15:00.000Z"),
    ]);

    // Only app_owned subagent counted; from Opus 5.5 -> to Gemini 4 Neon
    expect(extracted.tasks).toHaveLength(1);
    const task = extracted.tasks[0]!;
    expect(extracted.models[task.from!]).toEqual({ name: "Opus 5.5", family: "claude" });
    expect(extracted.models[task.to!]).toEqual({ name: "Gemini 4 Neon", family: "gemini" });

    // 2 complete non-local turns * (100k * 15e-6 + 10k * 75e-6) = 2 * ($1.50 + $0.75) = $4.50
    expect(extracted.spend?.items).toHaveLength(1);
    expect(extracted.spend?.items[0]?.usd).toBe(4.5);
    expect(extracted.spend?.byDay).toEqual([
      [0, Date.UTC(2026, 9, 15), 2.25],
      [0, Date.UTC(2026, 11, 1), 2.25],
    ]);
  });

  test("excludes turns AND spend when thread.deletedAt is set and respects Hub-side options.delegatedFrom", () => {
    const projection = {
      thread: {
        id: "thread-deleted",
        providerInstanceId: "claudeAgent",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        deletedAt: "2026-12-02T00:00:00.000Z",
      },
      messages: [
        {
          id: "m1",
          role: "user",
          createdBy: "user",
          creationSource: "mcp",
          text: "Delegated brief (provenance stored only in Hub state)",
          runId: "r1",
          createdAt: "2026-12-01T10:00:00.000Z",
        },
      ],
      providerThreads: [{ id: "pt-1", driver: "claudeAgent" }],
      providerTurns: [
        {
          id: "t1",
          providerThreadId: "pt-1",
          model: "claude-opus-5-5",
          startedAt: "2026-12-01T10:00:00.000Z",
          completedAt: "2026-12-01T10:05:00.000Z",
          turnTokenUsage: {
            usageStatus: "complete",
            inputTokens: 100_000,
            outputTokens: 20_000,
          },
        },
      ],
    };

    const extracted = extractWrappedFromProjection(projection, {
      delegatedFrom: { environmentId: "env-parent", threadId: "p1", title: "P" },
      rates: ratesDocument(),
    })!;
    expect(extracted.prompts).toEqual([]);
    expect(extracted.turns).toEqual([]);
    expect(extracted.spend).toBeUndefined();
    expect(extracted.threads).toEqual([]);
  });

  test("filters imported threads by threadId (not msgId) and links messages via run.userMessageId", () => {
    // 1. Imported thread: message with no run excluded; message linked via run.userMessageId counted!
    const importedProjection = {
      thread: {
        id: "thread:import:legacy-1",
        providerInstanceId: "claudeAgent",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        deletedAt: null,
      },
      messages: [
        {
          id: "m-imported-no-run",
          role: "user",
          createdBy: "user",
          creationSource: "web",
          text: "Imported historical prompt without a run",
          createdAt: "2026-11-25T10:00:00.000Z",
        },
        {
          id: "m-imported-with-run",
          role: "user",
          createdBy: "user",
          creationSource: "server",
          text: "Follow-up linked via run.userMessageId",
          createdAt: "2026-11-25T10:05:00.000Z",
        },
        {
          id: "m-scheduled-via-run",
          role: "user",
          createdBy: "user",
          creationSource: "server",
          text: "Scheduled via run.userMessageId",
          createdAt: "2026-11-25T10:10:00.000Z",
        },
      ],
      runs: [
        {
          id: "run-follow-up",
          userMessageId: "m-imported-with-run",
          modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
        },
        {
          id: "run-sched",
          userMessageId: "m-scheduled-via-run",
          scheduledTaskId: "task-1",
        },
      ],
      providerThreads: [],
      providerTurns: [],
      subagents: [],
    };
    const importedRes = extractWrappedFromProjection(importedProjection)!;
    expect(importedRes.prompts).toEqual([
      { t: 0, at: Date.parse("2026-11-25T10:05:00.000Z"), f: "gemini", m: 0, untyped: 1 },
    ]);
    expect(importedRes.models).toEqual([{ name: "Gemini 4 Neon", family: "gemini" }]);

    // 2. Also exclude `import:` thread prefix with no run
    const importShort = extractWrappedFromProjection({
      thread: { id: "import:abc", deletedAt: null },
      messages: [
        { id: "m1", role: "user", createdBy: "user", creationSource: "web", text: "old", createdAt: "2026-11-25T10:00:00.000Z" },
      ],
    })!;
    expect(importShort.prompts).toEqual([]);

    // 3. Normal thread with a message whose id starts with `import:` is still counted
    const normalThread = extractWrappedFromProjection({
      thread: { id: "normal-thread", providerInstanceId: "claudeAgent", deletedAt: null },
      messages: [
        { id: "import:user-msg", role: "user", createdBy: "user", creationSource: "web", text: "real", createdAt: "2026-11-25T10:00:00.000Z" },
      ],
    })!;
    expect(normalThread.prompts).toHaveLength(1);
  });

  test("prices turns with multi-model turnTokenUsage.models[0], clamped cache tokens, missing outputTokens, and empty-string driver d", () => {
    const projection = {
      thread: {
        id: "thread-spend-edge",
        deletedAt: null,
      },
      messages: [],
      runs: [],
      providerThreads: [{ id: "pt-nodriver" }],
      providerTurns: [
        // Multi-model list -> uses models[0] (gpt-6.3-astra); missing outputTokens -> 0;
        // cached + cacheCreate exceeds inputTokens -> clamped so uncached=0, cached=80k, cacheCreate=20k!
        // No driver -> emits d: "" (never undefined)
        {
          id: "turn-clamped",
          providerThreadId: "pt-nodriver",
          startedAt: "2026-12-01T10:00:00.000Z",
          completedAt: "2026-12-01T10:01:00.000Z",
          turnTokenUsage: {
            usageStatus: "complete",
            models: ["gpt-6.3-astra", "claude-opus-5-5"],
            inputTokens: 100_000,
            cachedInputTokens: 80_000,
            cacheCreationTokens: 50_000,
          },
        },
      ],
      subagents: [],
    };
    const extracted = extractWrappedFromProjection(projection, { rates: ratesDocument() })!;
    // gpt-6.3-astra: cached 80k * 1e-6 ($0.08) + cacheCreate 20k * 1e-5 ($0.20) = $0.28
    expect(extracted.models).toEqual([{ name: "GPT-6.3 Astra", family: "codex" }]);
    expect(extracted.spend?.items).toEqual([{ t: 0, m: 0, d: "", usd: 0.28 }]);
    expect(extracted.spend?.items.every(({ d }) => d !== undefined)).toBe(true);

    // Merged result also keeps d: "" (never undefined)
    const merged = mergeWrappedHistories([{ source: "projection", history: extracted }]);
    expect(merged.spend?.items).toEqual([{ t: 0, m: 0, d: "", usd: 0.28 }]);
    expect(merged.spend?.items.every(({ d }) => d !== undefined)).toBe(true);
  });
});

describe("extractSpendFromUsageHarvest", () => {
  test("recovers spend from timestamped scan records inside the 2026 Wrapped window", () => {
    const inWindow = usageRecord(Date.parse("2026-11-10T14:00:00.000Z"), {
      model: "claude-opus-alias",
    });
    const afterWindow = usageRecord(Date.parse("2026-12-22T00:00:00.000Z"));
    const beforeWindow = usageRecord(Date.parse("2025-12-31T23:59:59.000Z"));

    const h = usageHarvest("sb-gone", [beforeWindow, inWindow, afterWindow], { rates: null });
    const extracted = extractSpendFromUsageHarvest(
      h,
      { fetchedAtMs: Date.parse("2026-12-05T00:00:00.000Z"), document: ratesDocument() },
      { "claude-opus-alias": "claude-opus-5-5" },
    )!;

    expect(extracted.threads).toEqual(["usage:sb-gone:claude"]);
    expect(extracted.models).toEqual([{ name: "Opus 5.5", family: "claude" }]);
    expect(extracted.prompts).toEqual([]);
    expect(extracted.turns).toEqual([]);
    // 100k * 15e-6 + 20k * 75e-6 = $1.50 + $1.50 = $3.00
    expect(extracted.spend).toEqual({
      since: Date.UTC(2026, 10, 10),
      items: [{ t: 0, m: 0, d: "claudeAgent", usd: 3 }],
      byDay: [[0, Date.UTC(2026, 10, 10), 3]],
    });
  });

  test("falls back to summary daily buckets when scan cache is absent", () => {
    const h = usageHarvest("sb-summary-only", [], {
      scan: null,
      summary: {
        contractVersion: 6,
        readAt: "2026-12-10T00:00:00.000Z",
        timeZone: "UTC",
        sinceDay: "2026-01-01",
        untilDay: "2026-12-31",
        buckets: [
          {
            day: "2026-12-08",
            provider: "antigravity",
            model: "gemini-4-neon",
            totals: { uncachedInputTokens: 1000, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 100, reasoningTokens: 0 },
            costUsd: 4.25,
            cacheSavingsUsd: 0,
            costSource: "modelPriced",
            records: 1,
            unpricedRecords: 0,
            sessions: 1,
          },
          {
            day: "2026-12-23",
            provider: "antigravity",
            model: "gemini-4-neon",
            totals: { uncachedInputTokens: 1000, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 100, reasoningTokens: 0 },
            costUsd: 9.99,
            cacheSavingsUsd: 0,
            costSource: "modelPriced",
            records: 1,
            unpricedRecords: 0,
            sessions: 1,
          },
        ],
        sources: [],
        pricing: { status: "fresh", source: "test", fetchedAt: "2026-12-10T00:00:00.000Z", knownModels: 3 },
        scanDurationMs: 1,
      },
    });

    const extracted = extractSpendFromUsageHarvest(h)!;
    expect(extracted.threads).toEqual(["usage:sb-summary-only:antigravity"]);
    expect(extracted.models).toEqual([{ name: "Gemini 4 Neon", family: "gemini" }]);
    expect(extracted.spend).toEqual({
      since: Date.UTC(2026, 11, 8),
      items: [{ t: 0, m: 0, d: "antigravity", usd: 4.25 }],
      byDay: [[0, Date.UTC(2026, 11, 8), 4.25]],
    });
  });
});

describe("extractParentDelegationsBackfill", () => {
  test("reads only completed remote delegations for targetEnvironmentId within Nov 22..Dec 21 and <= 3h", () => {
    const dir = tempDir();
    const dbPath = join(dir, "statev2.sqlite");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_subagents (
        id TEXT PRIMARY KEY,
        origin TEXT NOT NULL,
        driver TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        payload_json TEXT
      );
    `);

    const insert = db.prepare(`
      INSERT INTO orchestration_v2_projection_subagents (id, origin, driver, status, started_at, completed_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const targetEnv = "env-boat-prod";
    // 1. Valid remote delegation (30 min)
    insert.run(
      "sub-ok-1",
      "app_owned",
      "remote",
      "completed",
      "2026-12-01T10:00:00.000Z",
      "2026-12-01T10:30:00.000Z",
      JSON.stringify({
        remoteChild: {
          environmentId: targetEnv,
          threadId: "11111111-2222-3333-4444-555555555555",
          driver: "claudeAgent",
          model: "claude-opus-5-6",
        },
      }),
    );
    // 2. Valid remote delegation right at exact 3h cap
    insert.run(
      "sub-ok-3h",
      "app_owned",
      "remote",
      "completed",
      "2026-12-02T01:00:00.000Z",
      "2026-12-02T04:00:00.000Z",
      JSON.stringify({
        remoteChild: {
          environmentId: targetEnv,
          threadId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          driver: "antigravity",
          model: "gemini-4-neon",
        },
      }),
    );
    // 3. Over 3h cap -> excluded
    insert.run(
      "sub-over-3h",
      "app_owned",
      "remote",
      "completed",
      "2026-12-03T01:00:00.000Z",
      "2026-12-03T04:00:01.000Z",
      JSON.stringify({ remoteChild: { environmentId: targetEnv, threadId: "over-3h-uuid" } }),
    );
    // 4. Before Nov 22 -> excluded
    insert.run(
      "sub-early",
      "app_owned",
      "remote",
      "completed",
      "2026-11-21T23:00:00.000Z",
      "2026-11-21T23:59:59.000Z",
      JSON.stringify({ remoteChild: { environmentId: targetEnv, threadId: "too-early-uuid" } }),
    );
    // 5. On Dec 22 (exclusive end) -> excluded
    insert.run(
      "sub-late",
      "app_owned",
      "remote",
      "completed",
      "2026-12-21T23:30:00.000Z",
      "2026-12-22T00:00:00.000Z",
      JSON.stringify({ remoteChild: { environmentId: targetEnv, threadId: "too-late-uuid" } }),
    );
    // 6. Different environmentId -> excluded
    insert.run(
      "sub-other-env",
      "app_owned",
      "remote",
      "completed",
      "2026-12-04T10:00:00.000Z",
      "2026-12-04T10:10:00.000Z",
      JSON.stringify({ remoteChild: { environmentId: "env-other", threadId: "other-env-uuid" } }),
    );
    // 7. Failed / non-completed status -> excluded
    insert.run(
      "sub-failed",
      "app_owned",
      "remote",
      "failed",
      "2026-12-04T10:00:00.000Z",
      "2026-12-04T10:10:00.000Z",
      JSON.stringify({ remoteChild: { environmentId: targetEnv, threadId: "failed-uuid" } }),
    );
    // 8. Local (non-remote) driver -> excluded
    insert.run(
      "sub-local",
      "app_owned",
      "claudeAgent",
      "completed",
      "2026-12-04T10:00:00.000Z",
      "2026-12-04T10:10:00.000Z",
      JSON.stringify({ remoteChild: { environmentId: targetEnv, threadId: "local-uuid" } }),
    );
    // 9. Zero duration -> excluded
    insert.run(
      "sub-zero",
      "app_owned",
      "remote",
      "completed",
      "2026-12-04T10:00:00.000Z",
      "2026-12-04T10:00:00.000Z",
      JSON.stringify({ remoteChild: { environmentId: targetEnv, threadId: "zero-uuid" } }),
    );
    db.close();

    const exported = extractParentDelegationsBackfill(dbPath, targetEnv);
    expect(exported.threads).toEqual([
      "11111111-2222-3333-4444-555555555555",
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    ]);
    expect(exported.models).toEqual([
      { name: "Opus 5.6", family: "claude" },
      { name: "Gemini 4 Neon", family: "gemini" },
    ]);
    expect(exported.turns).toEqual([
      [0, Date.parse("2026-12-01T10:00:00.000Z"), Date.parse("2026-12-01T10:30:00.000Z")],
      [1, Date.parse("2026-12-02T01:00:00.000Z"), Date.parse("2026-12-02T04:00:00.000Z")],
    ]);
    expect(exported.prompts).toEqual([]);
    expect(exported.settled).toEqual([]);
    expect(exported.tasks).toEqual([]);
    expect(exported.spend).toBeUndefined();
  });
});

describe("mergeWrappedHistories", () => {
  test("enforces live > vm > projection > backfill > usage precedence and exact deduplication", () => {
    const tLive = Date.parse("2026-12-01T10:00:00.000Z");
    const tProj = Date.parse("2026-12-02T10:00:00.000Z");
    const tBack = Date.parse("2026-12-03T10:00:00.000Z");

    const live: WrappedHistory = {
      threads: ["t-shared-live"],
      models: [{ name: "Opus 5.5", family: "claude" }],
      prompts: [{ t: 0, at: tLive, f: "claude", m: 0 }],
      settled: [[0, tLive + 5000]],
      turns: [[0, tLive, tLive + 3000]],
      tasks: [{ t: 0, at: tLive + 1000, from: 0, to: 0 }],
      spend: {
        since: tLive,
        items: [{ t: 0, m: 0, d: "claudeAgent", usd: 3.126 }],
        byDay: [[0, Date.UTC(2026, 11, 1), 3.126]],
      },
    };

    const vm: WrappedHistory = {
      threads: ["t-shared-live", "t-vm-only"],
      models: [{ name: "Claude Opus 5.5", family: "claude" }],
      prompts: [
        // Duplicate of live (same threadId + at)
        { t: 0, at: tLive, f: "claude", m: 0 },
        // Extra prompt on VM-only thread
        { t: 1, at: tLive + 60_000, f: "claude", m: 0 },
      ],
      settled: [[0, tLive + 9000]], // Higher settledAt wins via max
      turns: [[0, tLive, tLive + 3000]], // Duplicate turn
      tasks: [{ t: 0, at: tLive + 1000, from: 0, to: 0 }], // Duplicate task (same normalized model name)
      spend: {
        since: tLive - 10_000,
        items: [{ t: 0, m: 0, d: "claudeAgent", usd: 2.0 }], // Lower than live -> live max 3.13 wins
        byDay: [[0, Date.UTC(2026, 11, 1), 2.0]],
      },
    };

    const projection: WrappedHistory = {
      threads: ["t-shared-live", "t-proj-only"],
      models: [{ name: "Gemini 4 Neon", family: "gemini" }],
      prompts: [
        // Superseded because t-shared-live is in live/vm!
        { t: 0, at: tLive + 500, f: "gemini", m: 0 },
        // Kept
        { t: 1, at: tProj, f: "gemini", m: 0 },
      ],
      settled: [],
      turns: [[1, tProj, tProj + 5000]],
      tasks: [],
      spend: {
        since: tProj,
        items: [
          { t: 0, m: 0, d: "antigravity", usd: 99 }, // Superseded!
          { t: 1, m: 0, d: "antigravity", usd: 0.001 }, // Rounds to 0 -> dropped!
        ],
      },
    };

    const backfill: WrappedHistory = {
      threads: ["t-shared-live", "t-proj-only", "t-backfill-only"],
      models: [{ name: "GPT-6.3 Astra", family: "codex" }],
      prompts: [],
      settled: [],
      turns: [
        [0, tLive + 1, tLive + 2], // Superseded by live/vm!
        [1, tProj + 1, tProj + 2], // Superseded by projection!
        [2, tBack, tBack + 60_000], // Kept!
      ],
      tasks: [],
    };

    const usage: WrappedHistory = {
      threads: ["usage:sb-old:codex"],
      models: [{ name: "GPT-6.3 Astra", family: "codex" }],
      prompts: [],
      settled: [],
      turns: [],
      tasks: [],
      spend: {
        since: Date.UTC(2026, 10, 1),
        items: [{ t: 0, m: 0, d: "codex", usd: 5.554 }],
        byDay: [[0, Date.UTC(2026, 10, 1), 5.554]],
      },
    };

    // Intentionally pass out of priority order to prove priority sorting
    const merged = mergeWrappedHistories([
      { source: "usage", history: usage },
      { source: "backfill", history: backfill },
      { source: "projection", history: projection },
      { source: "vm", history: vm },
      { source: "live", history: live },
    ]);

    expect("fromThreads" in (merged as unknown as Record<string, unknown>)).toBe(false);
    expect(merged.prompts.map((p) => [merged.threads[p.t], p.at])).toEqual([
      ["t-shared-live", tLive],
      ["t-vm-only", tLive + 60_000],
      ["t-proj-only", tProj],
    ]);
    expect(merged.settled).toEqual([[merged.threads.indexOf("t-shared-live"), tLive + 9000]]);
    expect(merged.turns.map(([t, s, e]) => [merged.threads[t], s, e])).toEqual([
      ["t-shared-live", tLive, tLive + 3000],
      ["t-proj-only", tProj, tProj + 5000],
      ["t-backfill-only", tBack, tBack + 60_000],
    ]);
    expect(merged.tasks).toHaveLength(1);
    expect(merged.spend?.since).toBe(Date.UTC(2026, 10, 1));
    expect(merged.spend?.items.map((i) => [merged.threads[i.t], i.usd])).toEqual([
      ["t-shared-live", 3.13],
      ["usage:sb-old:codex", 5.55],
    ]);
    expect(merged.spend?.byDay?.map(([t, d, u]) => [merged.threads[t], d, u])).toEqual([
      ["usage:sb-old:codex", Date.UTC(2026, 10, 1), 5.55],
      ["t-shared-live", Date.UTC(2026, 11, 1), 3.13],
    ]);

    // Empty merge still emits spend with since: 0
    const empty = mergeWrappedHistories([]);
    expect(empty).toEqual({
      threads: [],
      models: [],
      prompts: [],
      settled: [],
      turns: [],
      tasks: [],
      spend: { since: 0, items: [], byDay: [] },
    });
  });
});

describe("WrappedHarvestStore", () => {
  test("persists atomically with 0700/0600 modes, merges without regressing on empty re-harvest, and stores backfills", () => {
    const dir = tempDir();
    const store = new WrappedHarvestStore(dir);
    const first = makeWrappedHistory();

    expect(store.saveVmHarvest("sb-1", first)).toBe(true);
    // Unchanged save returns false
    expect(store.saveVmHarvest("sb-1", first)).toBe(false);
    // Empty re-harvest does NOT overwrite non-empty existing record
    expect(
      store.saveVmHarvest("sb-1", {
        threads: [],
        models: [],
        prompts: [],
        settled: [],
        turns: [],
        tasks: [],
      }),
    ).toBe(false);

    // Re-harvest with a new thread preserves thread-1 AND adds thread-2
    const second = makeWrappedHistory({
      threads: ["thread-2"],
      prompts: [{ t: 0, at: Date.parse("2026-11-26T10:00:00.000Z"), f: "claude", m: 0 }],
      settled: [],
      turns: [],
      spend: { since: 0, items: [], byDay: [] },
    });
    expect(store.saveVmHarvest("sb-1", second)).toBe(true);

    // Verify permissions on disk
    const wrappedDirMode = statSync(join(dir, "hub-wrapped")).mode & 0o777;
    const vmFileMode = statSync(join(dir, "hub-wrapped", "sb-1.json")).mode & 0o777;
    expect(wrappedDirMode).toBe(0o700);
    expect(vmFileMode).toBe(0o600);

    // Reload with a fresh store instance
    const reloaded = new WrappedHarvestStore(dir);
    const loaded = reloaded.loadVmHarvest("sb-1")!;
    expect([...loaded.history.threads].sort()).toEqual(["thread-1", "thread-2"]);
    expect(loaded.history.prompts).toHaveLength(2);
    expect(reloaded.listVmHarvests()).toHaveLength(1);

    // Backfill persistence & unsafe ID rejection
    expect(() => store.saveBackfill("../escape", first)).toThrow(/Invalid backfill id/);
    const savedBackfill = store.saveBackfill("mac-parent-2026", {
      threads: ["remote-thread-1"],
      models: [{ name: "Opus 5.6", family: "claude" }],
      prompts: [],
      settled: [],
      turns: [[0, Date.parse("2026-12-01T10:00:00.000Z"), Date.parse("2026-12-01T10:10:00.000Z")]],
      tasks: [],
    });
    expect(savedBackfill.id).toBe("mac-parent-2026");
    expect(reloaded.listBackfills().map((b) => b.id)).toEqual(["mac-parent-2026"]);
  });
});

// ── Hub WebSocket + Lifecycle + Control API integration helpers ────────────────────────────────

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
    body: new URLSearchParams({ subject_token: code, client_label: "wrapped-test" }),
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

function startWrappedVm(opts: {
  wrappedHistory?: WrappedHistory;
  hangWrapped?: boolean;
  failWrapped?: boolean;
  wrappedCalls?: number[];
} = {}): { server: Bun.Server<unknown>; url: string } {
  const pricing = { status: "fresh", source: "test-rates", fetchedAt: "2026-12-05T12:00:00.000Z", knownModels: 3 };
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
            values: [{ kind: "snapshot", snapshot: { schemaVersion: 2, snapshotSequence: 1, projects: [], threads: [], archivedThreads: [] } }],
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
        if (frame.tag === "server.getUsageSummary") {
          exit({
            contractVersion: 6,
            readAt: "2026-12-05T12:00:00.000Z",
            timeZone: "UTC",
            sinceDay: "1970-01-01",
            untilDay: "2100-12-31",
            buckets: [],
            sources: [],
            pricing,
            scanDurationMs: 1,
          });
          return;
        }
        if (frame.tag === "server.getWrappedHistory") {
          opts.wrappedCalls?.push(Date.now());
          if (opts.hangWrapped) return;
          if (opts.failWrapped) {
            ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: { _tag: "Fail", error: "unsupported" } } }));
            return;
          }
          exit(
            opts.wrappedHistory ?? {
              threads: [],
              models: [],
              prompts: [],
              settled: [],
              turns: [],
              tasks: [],
              spend: { since: 0, items: [], byDay: [] },
            },
          );
          return;
        }
        exit({ ok: true });
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { server, url: `http://127.0.0.1:${server.port}` };
}

function seedRunningSandbox(
  handle: ReturnType<typeof createSentinelServer>,
  cfg: SentinelConfig,
  vmUrl: string,
  sandboxId = "sb-1",
): void {
  const hub = handle.state.ensureHub("Boat Cloud", Object.keys(handle.state.getAllProjects(cfg)));
  const now = new Date().toISOString();
  const rec: HubSandboxRecord = {
    sandboxId,
    project: "my-app",
    hubProjectId: hub.projectIds["my-app"]!,
    vmProjectId: "vm-proj-my-app",
    snapshot: "env-my-app",
    size: "2gb",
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
  handle.state.setHubSandbox(rec);
}

describe("Hub server.getWrappedHistory integration", () => {
  test("server.getConfig and descriptor advertise capabilities.wrappedHistory === true", async () => {
    const dir = tempDir();
    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());

    const descRes = await fetch(`http://127.0.0.1:${handle.server.port}/.well-known/t3/environment`, {
      headers: { host: cfg.hub!.host },
    });
    expect(descRes.status).toBe(200);
    const desc = (await descRes.json()) as { capabilities?: Record<string, unknown> };
    expect(desc.capabilities?.wrappedHistory).toBe(true);

    const ws = await openHubClient(cfg, handle.server.port!);
    const frame = await rpc(ws, "cfg-1", "server.getConfig", {});
    const exit = frame.exit as { _tag: string; value?: { environment?: { capabilities?: Record<string, unknown> } } };
    expect(exit._tag).toBe("Success");
    expect(exit.value?.environment?.capabilities?.wrappedHistory).toBe(true);
  });

  test("answers server.getWrappedHistory with 0 running VMs from harvests, projections, backfills, and uncovered usage spend", async () => {
    const dir = tempDir();
    const wrappedStore = new WrappedHarvestStore(dir);
    const usageStore = new UsageHarvestStore(dir);

    // 1. Saved durable VM harvest (has spend -> sb-vm-harvest MUST NOT be double-counted from usageStore!)
    wrappedStore.saveVmHarvest(
      "sb-vm-harvest",
      makeWrappedHistory({
        threads: ["t-vm-1"],
        prompts: [{ t: 0, at: Date.parse("2026-11-24T10:00:00.000Z"), f: "claude", m: 0 }],
        settled: [[0, Date.parse("2026-11-24T11:00:00.000Z")]],
        turns: [[0, Date.parse("2026-11-24T10:00:00.000Z"), Date.parse("2026-11-24T10:05:00.000Z")]],
        spend: {
          since: Date.UTC(2026, 10, 24),
          items: [{ t: 0, m: 0, d: "claudeAgent", usd: 2.5 }],
          byDay: [[0, Date.UTC(2026, 10, 24), 2.5]],
        },
      }),
    );
    // Matching usageStore entry for sb-vm-harvest -> must be skipped to prevent double-counting!
    usageStore.save(usageHarvest("sb-vm-harvest", [usageRecord(Date.parse("2026-11-24T10:00:00.000Z"))]));
    // Uncovered destroyed VM in usageStore -> MUST be included as usage:sb-destroyed:claude ($3.00)!
    usageStore.save(usageHarvest("sb-destroyed", [usageRecord(Date.parse("2026-11-20T12:00:00.000Z"))]));
    usageStore.saveRates({ fetchedAtMs: Date.parse("2026-12-05T12:00:00.000Z"), document: ratesDocument() });

    // 2. Cached thread projection on disk (sleeping/expired thread)
    mkdirSync(join(dir, "hub-thread-cache"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "hub-thread-cache", "t-cached-1.json"),
      JSON.stringify({
        thread: {
          id: "t-cached-1",
          providerInstanceId: "antigravity",
          modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
          settledAt: "2026-11-28T16:00:00.000Z",
          deletedAt: null,
        },
        messages: [
          {
            id: "m-cached-1",
            role: "user",
            createdBy: "user",
            creationSource: "mobile",
            text: "Build the feature",
            runId: "r-cached",
            createdAt: "2026-11-28T15:00:00.000Z",
          },
        ],
        runs: [{ id: "r-cached", modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" } }],
        providerThreads: [{ id: "pt-ag", driver: "antigravity" }],
        providerTurns: [
          {
            id: "turn-ag-1",
            providerThreadId: "pt-ag",
            model: "gemini-4-neon",
            startedAt: "2026-11-28T15:00:00.000Z",
            completedAt: "2026-11-28T15:04:00.000Z",
            turnTokenUsage: {
              usageStatus: "complete",
              inputTokens: 200_000,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 20_000,
            },
          },
        ],
        subagents: [],
      }),
    );

    // 3. Imported historical backfill (one thread superseded by t-cached-1, one unique t-backfill-1)
    wrappedStore.saveBackfill("parent-mac", {
      threads: ["t-cached-1", "t-backfill-1"],
      models: [{ name: "GPT-6.3 Astra", family: "codex" }],
      prompts: [],
      settled: [],
      turns: [
        [0, Date.parse("2026-11-28T15:00:01.000Z"), Date.parse("2026-11-28T15:04:01.000Z")], // Superseded!
        [1, Date.parse("2026-11-29T10:00:00.000Z"), Date.parse("2026-11-29T10:20:00.000Z")], // Kept!
      ],
      tasks: [],
    });

    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());

    const ws = await openHubClient(cfg, handle.server.port!);
    const frame = await rpc(ws, "wrapped-0", "server.getWrappedHistory", {});
    const contracts = await loadT3Contracts();
    if (contracts && contracts.hasRpc("server.getWrappedHistory")) {
      expect(contracts.decodeExit("server.getWrappedHistory", frame.exit)).toEqual({ ok: true });
    }
    const exit = frame.exit as { _tag: string; value?: WrappedHistory };
    expect(exit._tag).toBe("Success");
    const history = exit.value!;
    expect("fromThreads" in (history as unknown as Record<string, unknown>)).toBe(false);

    expect([...history.threads].sort()).toEqual(["t-backfill-1", "t-cached-1", "t-vm-1", "usage:sb-destroyed:claude"]);
    expect(history.prompts).toHaveLength(2);
    expect(history.prompts.find((p) => history.threads[p.t] === "t-cached-1")?.phone).toBe(1);
    expect(history.turns).toHaveLength(3); // t-vm-1, t-cached-1, t-backfill-1 (no dup from backfill on t-cached-1)
    // Spend: t-vm-1 ($2.50), t-cached-1 (200k*5e-6 + 20k*25e-6 = $1.50), usage:sb-destroyed:claude ($3.00)
    // Notice usage:sb-vm-harvest:claude is NOT present (no double-count)!
    const spendByThread = new Map(history.spend!.items.map((item) => [history.threads[item.t], item.usd]));
    expect(spendByThread.get("t-vm-1")).toBe(2.5);
    expect(spendByThread.get("t-cached-1")).toBe(1.5);
    expect(spendByThread.get("usage:sb-destroyed:claude")).toBe(3);
    expect(spendByThread.has("usage:sb-vm-harvest:claude")).toBe(false);
  });

  test("aggregates BOTH running VMs in parallel, isolates a hanging VM, and opportunistically persists live harvests", async () => {
    const dir = tempDir();
    const vmA = startWrappedVm({
      wrappedHistory: makeWrappedHistory({
        threads: ["t-vm-a"],
        prompts: [{ t: 0, at: Date.parse("2026-12-01T10:00:00.000Z"), f: "claude", m: 0 }],
        settled: [],
        turns: [[0, Date.parse("2026-12-01T10:00:00.000Z"), Date.parse("2026-12-01T10:02:00.000Z")]],
        spend: { since: Date.UTC(2026, 11, 1), items: [{ t: 0, m: 0, d: "claudeAgent", usd: 1.5 }], byDay: [[0, Date.UTC(2026, 11, 1), 1.5]] },
      }),
    });
    const vmB = startWrappedVm({
      wrappedHistory: makeWrappedHistory({
        threads: ["t-vm-b"],
        models: [{ name: "Gemini 4 Neon", family: "gemini" }],
        prompts: [{ t: 0, at: Date.parse("2026-12-02T10:00:00.000Z"), f: "gemini", m: 0 }],
        settled: [],
        turns: [[0, Date.parse("2026-12-02T10:00:00.000Z"), Date.parse("2026-12-02T10:04:00.000Z")]],
        spend: { since: Date.UTC(2026, 11, 2), items: [{ t: 0, m: 0, d: "antigravity", usd: 2.25 }], byDay: [[0, Date.UTC(2026, 11, 2), 2.25]] },
      }),
    });
    const vmHang = startWrappedVm({ hangWrapped: true });

    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    handle.hub!.wrappedLiveQueryTimeoutMs = 150;

    seedRunningSandbox(handle, cfg, vmA.url, "sb-a");
    seedRunningSandbox(handle, cfg, vmB.url, "sb-b");
    seedRunningSandbox(handle, cfg, vmHang.url, "sb-hang");

    const ws = await openHubClient(cfg, handle.server.port!);
    const frame = await rpc(ws, "wrapped-multi", "server.getWrappedHistory", {});
    const exit = frame.exit as { _tag: string; value?: WrappedHistory };
    expect(exit._tag).toBe("Success");
    const history = exit.value!;
    expect([...history.threads].sort()).toEqual(["t-vm-a", "t-vm-b"]);
    expect(history.prompts).toHaveLength(2);
    expect(history.spend?.items.reduce((sum, item) => sum + item.usd, 0)).toBeCloseTo(3.75, 5);

    // Opportunistically persisted for both healthy VMs
    const store = new WrappedHarvestStore(dir);
    expect(store.loadVmHarvest("sb-a")?.history.threads).toEqual(["t-vm-a"]);
    expect(store.loadVmHarvest("sb-b")?.history.threads).toEqual(["t-vm-b"]);
  });

  test("harvests Wrapped history before VM sleep and before VM destroy so data survives deletion", async () => {
    const dir = tempDir();
    const vmSleep = startWrappedVm({
      wrappedHistory: makeWrappedHistory({
        threads: ["t-before-sleep"],
        prompts: [{ t: 0, at: Date.parse("2026-12-03T10:00:00.000Z"), f: "claude", m: 0 }],
      }),
    });
    const vmDestroy = startWrappedVm({
      wrappedHistory: makeWrappedHistory({
        threads: ["t-before-destroy"],
        prompts: [{ t: 0, at: Date.parse("2026-12-04T10:00:00.000Z"), f: "claude", m: 0 }],
      }),
    });

    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    handle.hub!.usageHarvestPersistWaitMs = 1;

    seedRunningSandbox(handle, cfg, vmSleep.url, "sb-sleep");
    await (handle.hub as unknown as { ensureBridgeOpen(sb: unknown): Promise<unknown> }).ensureBridgeOpen(
      handle.state.getHubSandbox("sb-sleep")!,
    );
    await handle.hub!.sleepHubSandbox("sb-sleep");
    expect(handle.state.getHubSandbox("sb-sleep")?.phase).toBe("sleeping");
    expect(new WrappedHarvestStore(dir).loadVmHarvest("sb-sleep")?.history.threads).toEqual(["t-before-sleep"]);

    seedRunningSandbox(handle, cfg, vmDestroy.url, "sb-destroy");
    await handle.hub!.destroyHubSandbox("sb-destroy", "test-archive");
    expect(handle.state.getHubSandbox("sb-destroy")).toBeUndefined();
    expect(new WrappedHarvestStore(dir).loadVmHarvest("sb-destroy")?.history.threads).toEqual(["t-before-destroy"]);

    // With 0 running VMs, BOTH harvested histories are returned by server.getWrappedHistory!
    const ws = await openHubClient(cfg, handle.server.port!);
    const frame = await rpc(ws, "wrapped-after-lifecycle", "server.getWrappedHistory", {});
    const history = (frame.exit as { value: WrappedHistory }).value;
    expect([...history.threads].sort()).toEqual(["t-before-destroy", "t-before-sleep"]);
  });

  test("salvages cached projections before deleting a sleeping VM and avoids double-counting projection spend with usageStore", async () => {
    const dir = tempDir();
    const usageStore = new UsageHarvestStore(dir);
    usageStore.save(usageHarvest("sb-expired", [usageRecord(Date.parse("2026-11-28T15:00:00.000Z"))]));
    usageStore.saveRates({ fetchedAtMs: Date.parse("2026-12-05T12:00:00.000Z"), document: ratesDocument() });

    const cfg = makeHubConfig(dir);
    const handle = createSentinelServer(cfg, new StubBoatClient() as never, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());

    // 1. Expired thread whose projection has spend -> sb-expired must NOT also emit usage:sb-expired:claude
    handle.state.updateHub((h) => {
      h.expiredThreads = {
        "t-exp-1": {
          threadId: "t-exp-1",
          project: "my-app",
          hubProjectId: h.projectIds["my-app"]!,
          sandboxId: "sb-expired",
          parkedAt: "2026-11-28T16:00:00.000Z",
          expiredAt: "2026-12-01T00:00:00.000Z",
          reason: "parked-ttl",
        },
      };
    });
    mkdirSync(join(dir, "hub-thread-cache"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "hub-thread-cache", "t-exp-1.json"),
      JSON.stringify({
        thread: { id: "t-exp-1", providerInstanceId: "claudeAgent", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" }, deletedAt: null },
        messages: [{ id: "m-exp", role: "user", createdBy: "user", creationSource: "web", text: "hi", runId: "r-exp", createdAt: "2026-11-28T15:00:00.000Z" }],
        runs: [{ id: "r-exp", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" } }],
        providerThreads: [{ id: "pt-exp", driver: "claudeAgent" }],
        providerTurns: [{
          id: "turn-exp",
          providerThreadId: "pt-exp",
          model: "claude-opus-5-5",
          startedAt: "2026-11-28T15:00:00.000Z",
          completedAt: "2026-11-28T15:03:00.000Z",
          turnTokenUsage: { usageStatus: "complete", inputTokens: 100_000, outputTokens: 20_000 },
        }],
        subagents: [],
      }),
    );

    // 2. Sleeping VM deleted without waking -> cached projection salvaged before hub-thread-cache file is removed
    seedRunningSandbox(handle, cfg, "http://127.0.0.1:1", "sb-asleep-del");
    handle.state.updateHubSandbox("sb-asleep-del", (sb) => {
      sb.phase = "sleeping";
      sb.threadIds = ["t-asleep-del"];
      sb.sleepingSince = "2026-12-02T00:00:00.000Z";
    });
    writeFileSync(
      join(dir, "hub-thread-cache", "t-asleep-del.json"),
      JSON.stringify({
        thread: { id: "t-asleep-del", providerInstanceId: "claudeAgent", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" }, deletedAt: null },
        messages: [{ id: "m-del", role: "user", createdBy: "user", creationSource: "web", text: "salvage me", runId: "r-del", createdAt: "2026-12-01T12:00:00.000Z" }],
        runs: [{ id: "r-del", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" } }],
        providerThreads: [{ id: "pt-del", driver: "claudeAgent" }],
        providerTurns: [],
        subagents: [],
      }),
    );
    await handle.hub!.destroyHubSandbox("sb-asleep-del", "test-sleeping-delete");
    expect(existsSync(join(dir, "hub-thread-cache", "t-asleep-del.json"))).toBe(false);

    const ws = await openHubClient(cfg, handle.server.port!);
    const frame = await rpc(ws, "wrapped-salvage", "server.getWrappedHistory", {});
    const history = (frame.exit as { value: WrappedHistory }).value;
    expect([...history.threads].sort()).toEqual(["t-asleep-del", "t-exp-1"]);
    expect(history.spend?.items.map((item) => [history.threads[item.t], item.usd])).toEqual([["t-exp-1", 3]]);
  });

  test("Control API POST /api/wrapped/backfill validates input, routes multi-env, and feeds server.getWrappedHistory", async () => {
    const cfg = multiConfig(tempDir());
    const handle = createSentinelServer(cfg, undefined, {
      providers: { boat: new StubBoatClient() as never, instabox: new StubBoatClient() as never },
      startBackgroundLoops: false,
    });
    cleanups.push(() => handle.stop());

    const base = `http://127.0.0.1:${handle.server.port}`;
    const authHeaders = {
      host: cfg.controlHost,
      authorization: `Bearer ${cfg.controlSecret}`,
      "content-type": "application/json",
    };

    // Unauthenticated -> 401
    const unauthRes = await fetch(`${base}/api/wrapped/backfill`, {
      method: "POST",
      headers: { host: cfg.controlHost, "content-type": "application/json" },
      body: JSON.stringify({ id: "bad", history: {} }),
    });
    expect(unauthRes.status).toBe(401);

    // Invalid id -> 400
    const badIdRes = await fetch(`${base}/api/wrapped/backfill`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: "../evil", history: makeWrappedHistory() }),
    });
    expect(badIdRes.status).toBe(400);

    // Invalid history -> 400
    const badHistRes = await fetch(`${base}/api/wrapped/backfill`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: "valid-id", history: { threads: ["t1"], models: [], prompts: [{ t: 99, at: 1, f: "claude" }], settled: [], turns: [], tasks: [] } }),
    });
    expect(badHistRes.status).toBe(400);

    // Valid import targeted to `instabox` environment
    const backfillHistory: WrappedHistory = {
      threads: ["instabox-remote-thread-1"],
      models: [{ name: "Opus 5.6", family: "claude" }],
      prompts: [],
      settled: [],
      turns: [[0, Date.parse("2026-12-05T10:00:00.000Z"), Date.parse("2026-12-05T10:15:00.000Z")]],
      tasks: [],
    };
    const okRes = await fetch(`${base}/api/wrapped/backfill?env=instabox`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: "parent-mac-instabox", history: backfillHistory }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      id: "parent-mac-instabox",
      counts: { threads: 1, prompts: 0, turns: 1, tasks: 0, spendItems: 0 },
    });

    // Instabox Hub sees the backfill; Boat Hub stays isolated and empty
    const instaWs = await openHubClient(handle.environments.get("instabox")!.config, handle.server.port!, "instabox");
    const instaFrame = await rpc(instaWs, "w-insta", "server.getWrappedHistory", {});
    const instaHistory = (instaFrame.exit as { value: WrappedHistory }).value;
    expect(instaHistory.threads).toEqual(["instabox-remote-thread-1"]);
    expect(instaHistory.turns).toHaveLength(1);

    const boatWs = await openHubClient(handle.environments.get("boat")!.config, handle.server.port!, "boat");
    const boatFrame = await rpc(boatWs, "w-boat", "server.getWrappedHistory", {});
    const boatHistory = (boatFrame.exit as { value: WrappedHistory }).value;
    expect(boatHistory.threads).toEqual([]);
  });
});

describe("CLI wrapped-export-parent & wrapped-import", () => {
  test("parses CLI arguments cleanly and rejects invalid combinations", () => {
    expect(
      parseWrappedExportParentArgs(["--db", "/tmp/statev2.sqlite", "--environment-id", "env-1", "--out", "/tmp/out.json"]),
    ).toEqual({ dbPath: "/tmp/statev2.sqlite", environmentId: "env-1", outPath: "/tmp/out.json" });
    expect(
      parseWrappedExportParentArgs(["--db=/tmp/statev2.sqlite", "--environment-id=env-1"]),
    ).toEqual({ dbPath: "/tmp/statev2.sqlite", environmentId: "env-1" });
    expect(() => parseWrappedExportParentArgs(["--db", "/tmp/statev2.sqlite"])).toThrow(/Usage/);

    expect(parseWrappedImportArgs(["/tmp/parent-backfill.json", "--hub", "instabox"])).toEqual({
      filePath: "/tmp/parent-backfill.json",
      id: "parent-backfill",
      hub: "instabox",
    });
    expect(parseWrappedImportArgs(["/tmp/file.json", "--id=custom-id", "--state-dir=/tmp/state"])).toEqual({
      filePath: "/tmp/file.json",
      id: "custom-id",
      stateDir: "/tmp/state",
    });
    expect(() => parseWrappedImportArgs(["/tmp/file.json", "--hub", "boat", "--state-dir", "/tmp/state"])).toThrow(
      /cannot be combined/,
    );
  });

  test("wrapped-export-parent and wrapped-import --state-dir run locally without sentinel.yaml", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "parent.sqlite");
    const outPath = join(dir, "exported.json");
    const stateDir = join(dir, "state");

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_subagents (
        id TEXT PRIMARY KEY,
        origin TEXT NOT NULL,
        driver TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT,
        completed_at TEXT,
        payload_json TEXT
      );
    `);
    db.prepare(`
      INSERT INTO orchestration_v2_projection_subagents (id, origin, driver, status, started_at, completed_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "sub-cli-1",
      "app_owned",
      "remote",
      "completed",
      "2026-12-06T12:00:00.000Z",
      "2026-12-06T12:25:00.000Z",
      JSON.stringify({ remoteChild: { environmentId: "env-cli", threadId: "cli-thread-uuid", driver: "claudeAgent", model: "claude-opus-5-5" } }),
    );
    db.close();

    const exportProc = Bun.spawnSync(
      ["bun", "run", join(process.cwd(), "src/index.ts"), "wrapped-export-parent", "--db", dbPath, "--environment-id", "env-cli", "--out", outPath],
      { cwd: dir, env: { ...process.env, SENTINEL_CONFIG: join(dir, "does-not-exist.yaml") } },
    );
    expect(exportProc.exitCode).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    expect(exportProc.stderr.toString()).toContain("1 thread(s), 1 turn(s)");
    const exportedJson = JSON.parse(readFileSync(outPath, "utf8")) as WrappedHistory;
    expect(exportedJson.threads).toEqual(["cli-thread-uuid"]);

    const importProc = Bun.spawnSync(
      ["bun", "run", join(process.cwd(), "src/index.ts"), "wrapped-import", outPath, "--id", "cli-backfill", "--state-dir", stateDir],
      { cwd: dir, env: { ...process.env, SENTINEL_CONFIG: join(dir, "does-not-exist.yaml") } },
    );
    expect(importProc.exitCode).toBe(0);
    const importOut = JSON.parse(importProc.stdout.toString()) as { ok: boolean; id: string; counts: { threads: number; turns: number } };
    expect(importOut).toMatchObject({ ok: true, id: "cli-backfill", counts: { threads: 1, turns: 1 } });
    expect(new WrappedHarvestStore(stateDir).loadBackfill("cli-backfill")?.history.threads).toEqual(["cli-thread-uuid"]);

    // Also test wrapped-import posting over Control API to a targeted multi-env Hub (--hub instabox)
    const cfg = multiConfig(tempDir());
    const handle = createSentinelServer(cfg, undefined, {
      providers: { boat: new StubBoatClient() as never, instabox: new StubBoatClient() as never },
      startBackgroundLoops: false,
    });
    cleanups.push(() => handle.stop());

    const apiImportProc = Bun.spawn(
      ["bun", "run", join(process.cwd(), "src/index.ts"), "wrapped-import", outPath, "--id", "cli-api-backfill", "--hub", "instabox"],
      {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          SENTINEL_URL: `http://127.0.0.1:${handle.server.port}`,
          CONTROL_SECRET: cfg.controlSecret,
        },
      },
    );
    const [apiExitCode, apiStdout] = await Promise.all([
      apiImportProc.exited,
      new Response(apiImportProc.stdout).text(),
    ]);
    expect(apiExitCode).toBe(0);
    const apiOut = JSON.parse(apiStdout) as { ok: boolean; id: string; counts: { threads: number; turns: number } };
    expect(apiOut).toMatchObject({ ok: true, id: "cli-api-backfill", counts: { threads: 1, turns: 1 } });
    expect(
      new WrappedHarvestStore(handle.environments.get("instabox")!.config.stateDir).loadBackfill("cli-api-backfill")?.history.threads,
    ).toEqual(["cli-thread-uuid"]);
    expect(
      new WrappedHarvestStore(handle.environments.get("boat")!.config.stateDir).loadBackfill("cli-api-backfill"),
    ).toBeNull();
  });
});

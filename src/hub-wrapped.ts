import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  createOverrideRateTable,
  parseUsageRateTable,
  priceUsageWithCacheSavings,
  providerRateModel,
  resolveModelAliases,
  usagePartFromHarvest,
  type RateTable,
  type UsageBucket,
  type UsageHarvest,
  type UsageRecord,
  type UsageSpeed,
  type UsageSummaryInput,
} from "./hub-usage.ts";

/**
 * T3 Code 2026 Wrapped history aggregation, durable per-sandbox harvesting,
 * cached-projection / usage-spend recovery, and parent-DB historical backfill.
 *
 * Matches T3 Code's `server.getWrappedHistory` RPC contract so the Hub returns
 * an environment-wide history across all live, sleeping, parked, archived, and
 * previously-destroyed sandboxes (even when 0 VMs are currently running).
 */

export const WRAPPED_START_MS = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
export const WRAPPED_END_MS = Date.UTC(2026, 11, 22, 0, 0, 0, 0);
export const WRAPPED_TURNS_START_MS = Date.UTC(2026, 10, 22, 0, 0, 0, 0);
export const WRAPPED_MAX_TURN_MS = 3 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export const WRAPPED_USAGE_WINDOW: UsageSummaryInput = {
  sinceDay: "2026-01-01",
  untilDay: "2026-12-21",
  timeZone: "UTC",
  resolution: "day",
};

export const WRAPPED_FAMILIES = [
  "claude",
  "codex",
  "gemini",
  "cursor",
  "opencode",
  "kiro",
  "muse",
  "pi",
  "fx",
  "other",
] as const;

export type WrappedFamily = (typeof WRAPPED_FAMILIES)[number];

const WRAPPED_FAMILY_SET: ReadonlySet<string> = new Set(WRAPPED_FAMILIES);

export interface WrappedModel {
  name: string;
  family: WrappedFamily;
}

export interface WrappedPrompt {
  t: number;
  at: number;
  f: WrappedFamily;
  m?: number;
  phone?: 1;
  untyped?: 1;
}

export interface WrappedTask {
  t: number;
  at: number;
  from?: number;
  to?: number;
}

export interface WrappedSpendItem {
  t: number;
  m?: number;
  d?: string;
  usd: number;
}

export interface WrappedSpend {
  since: number;
  items: WrappedSpendItem[];
  byDay?: Array<[number, number, number]>;
}

export interface WrappedHistory {
  threads: string[];
  models: WrappedModel[];
  prompts: WrappedPrompt[];
  settled: Array<[number, number]>;
  turns: Array<[number, number, number]>;
  tasks: WrappedTask[];
  spend?: WrappedSpend;
}

export type WrappedHistorySource = "live" | "vm" | "projection" | "backfill" | "usage";

export interface WrappedHistoryPart {
  source: WrappedHistorySource;
  history: WrappedHistory;
}

export interface WrappedVmHarvestRecord {
  version: 1;
  sandboxId: string;
  harvestedAt: string;
  source: "vm";
  history: WrappedHistory;
}

export interface WrappedBackfillRecord {
  version: 1;
  id: string;
  importedAt: string;
  source: "backfill";
  history: WrappedHistory;
}

const SOURCE_PRIORITY: Record<WrappedHistorySource, number> = {
  live: 0,
  vm: 1,
  projection: 2,
  backfill: 3,
  usage: 4,
};

const WRAPPED_BACKFILL_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;

export function isValidWrappedBackfillId(id: string): boolean {
  return id.length > 0 && id !== "." && id !== ".." && WRAPPED_BACKFILL_ID_RE.test(id);
}

export function sanitizeWrappedBackfillId(raw: string): string {
  const base = basename(raw).replace(/\.json$/i, "");
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 120);
  return isValidWrappedBackfillId(cleaned) ? cleaned : "backfill";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeFamily(value: unknown): WrappedFamily | null {
  if (typeof value !== "string") return null;
  return WRAPPED_FAMILY_SET.has(value) ? (value as WrappedFamily) : "other";
}

function isValidIndex(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < length;
}

function toSafeNonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const truncated = Math.trunc(value);
  return Number.isSafeInteger(truncated) && truncated >= 0 ? truncated : null;
}

function toFiniteNonNegNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseEpochMs(value: unknown): number | null {
  if (typeof value === "number") return toSafeNonNegInt(value);
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return toSafeNonNegInt(ms);
  }
  return null;
}

function roundSpendUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

function utcDayStartMs(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

const DRIVER_FAMILY_MAP: Record<string, WrappedFamily> = {
  claudeagent: "claude",
  claude: "claude",
  codex: "codex",
  antigravity: "gemini",
  gemini: "gemini",
  cursor: "cursor",
  grok: "cursor",
  opencode: "opencode",
  kiro: "kiro",
  muse: "muse",
  pi: "pi",
  fx: "fx",
};

/** Maps a T3 driver + model slug/name to a WrappedFamily matching T3 `server.mjs`. */
export function wrappedFamilyOf(driver?: string | null, slugOrName?: string | null): WrappedFamily {
  const model = typeof slugOrName === "string" ? slugOrName.trim() : "";
  if (model) {
    if (/claude/i.test(model)) return "claude";
    if (/gemini/i.test(model)) return "gemini";
    if (/gpt|codex/i.test(model)) return "codex";
    if (/grok/i.test(model)) return "cursor";
    if (/muse/i.test(model)) return "muse";
  }
  const drv = typeof driver === "string" ? driver.trim().toLowerCase() : "";
  if (drv && Object.hasOwn(DRIVER_FAMILY_MAP, drv)) {
    return DRIVER_FAMILY_MAP[drv]!;
  }
  if (model && /^(?:opus|sonnet|haiku|fable)(?:[\s-]|$)/i.test(model)) return "claude";
  return "other";
}

/** Normalizes a display model name matching T3 `server.mjs`. */
export function wrappedModelName(name: string): string {
  return name
    .trim()
    .replace(/^Claude /u, "")
    .replace(/ \((?:Minimal|Low|Medium|High|XHigh|Max)\)$/u, "")
    .replace(/^Gemini Neon$/u, "Gemini 4 Neon")
    .replace(/^(GPT-[\d.]+)((?:-[A-Z][a-z]+)+)$/u, (_, p: string, s: string) => p + s.replaceAll("-", " "));
}

/** Builds a lowercase slug -> normalized display name catalog from `ServerConfig.providers`. */
export function buildWrappedModelCatalog(providers: unknown): Map<string, string> {
  const catalog = new Map<string, string>();
  if (!Array.isArray(providers)) return catalog;
  for (const provider of providers) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!isRecord(model)) continue;
      const slug = nonEmptyString(model.slug);
      const name = nonEmptyString(model.name);
      if (!slug || !name) continue;
      const normalized = wrappedModelName(name);
      if (!normalized) continue;
      const key = slug.toLowerCase();
      if (!catalog.has(key)) catalog.set(key, normalized);
      const slash = key.lastIndexOf("/");
      if (slash !== -1) {
        const bare = key.slice(slash + 1);
        if (bare && !catalog.has(bare)) catalog.set(bare, normalized);
      }
    }
  }
  return catalog;
}

const SLUG_EFFORT_SUFFIX_RE =
  /(?:-(?:thinking|tiered|control|extra-low|minimal|low|medium|high|xhigh|max|fast|agent(?:-[ab])?))+$/i;

function titleWord(word: string): string {
  const lower = word.toLowerCase();
  if (lower === "oss") return "OSS";
  if (lower === "pro") return "Pro";
  if (lower === "lite") return "Lite";
  if (/^\d+(?:\.\d+)*$/u.test(word)) return word;
  return word.length > 0 ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : word;
}

function titleTail(tail: string): string {
  return tail
    .split(/[-_\s]+/u)
    .filter(Boolean)
    .map(titleWord)
    .join(" ");
}

/**
 * Resolves a raw model slug or display name to its canonical T3 Wrapped display name.
 * Prefers the Hub's cached provider catalog when available, falling back to clean slug formatting.
 */
export function resolveWrappedModelName(slugOrName: string, catalog?: ReadonlyMap<string, string>): string {
  const raw = slugOrName.trim();
  if (!raw) return "";

  if (catalog && catalog.size > 0) {
    const exact = catalog.get(raw.toLowerCase());
    if (exact) return exact;
    const noBracket = raw.replace(/\[[^\]]*\]$/u, "").trim();
    const slash = noBracket.lastIndexOf("/");
    const bare = slash === -1 ? noBracket : noBracket.slice(slash + 1);
    const bareHit = catalog.get(bare.toLowerCase());
    if (bareHit) return bareHit;
    const stripped = bare.replace(/-\d{8}$/u, "").replace(SLUG_EFFORT_SUFFIX_RE, "");
    const strippedHit = catalog.get(stripped.toLowerCase());
    if (strippedHit) return strippedHit;
  }

  // Already a human-readable display name (contains spaces or capitalized T3 prefix).
  if (/\s/u.test(raw) || /^(?:Claude |Gemini |GPT-|Opus |Sonnet |Haiku |Fable |Grok |Muse )/u.test(raw)) {
    return wrappedModelName(raw);
  }

  let slug = raw.replace(/\[[^\]]*\]$/u, "").trim();
  const slash = slug.lastIndexOf("/");
  if (slash !== -1) slug = slug.slice(slash + 1);
  if (/^cursor-(?:claude|gpt|gemini|grok|codex)-/i.test(slug)) {
    slug = slug.slice("cursor-".length);
  }
  slug = slug.replace(/-\d{8}$/u, "");

  // Antigravity orchestrator aliases before general suffix stripping.
  const lower = slug.toLowerCase();
  if (lower === "gemini-pro-orchestrator-neon" || lower === "gemini-neon") return "Gemini 4 Neon";
  if (lower === "gemini-pro-orchestrator-argon" || lower === "gemini-pro-orchestrator-g1-pro") return "Gemini 4 Argon";
  if (lower === "gemini-pro-orchestrator") return "Gemini 4 Carbon";
  if (lower === "gemini-4-hydrogen-orchestrator") return "Gemini 4 Hydrogen";

  slug = slug.replace(SLUG_EFFORT_SUFFIX_RE, "");

  // Claude: claude-opus-5-5 -> Opus 5.5, claude-fable-5-2 -> Fable 5.2, claude-opus-4 -> Opus 4
  const claudeModern = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[-.](\d+))?(?:-(.+))?$/i.exec(slug);
  if (claudeModern) {
    const tier = titleWord(claudeModern[1]!);
    const ver = claudeModern[3] ? `${claudeModern[2]}.${claudeModern[3]}` : claudeModern[2]!;
    const extra = claudeModern[4] ? ` ${titleTail(claudeModern[4])}` : "";
    return wrappedModelName(`${tier} ${ver}${extra}`);
  }
  // Older Claude: claude-3-5-sonnet -> Sonnet 3.5
  const claudeLegacy = /^claude-(\d+)(?:[-.](\d+))?-(opus|sonnet|haiku|fable)(?:-(.+))?$/i.exec(slug);
  if (claudeLegacy) {
    const tier = titleWord(claudeLegacy[3]!);
    const ver = claudeLegacy[2] ? `${claudeLegacy[1]}.${claudeLegacy[2]}` : claudeLegacy[1]!;
    const extra = claudeLegacy[4] ? ` ${titleTail(claudeLegacy[4])}` : "";
    return wrappedModelName(`${tier} ${ver}${extra}`);
  }

  // Gemini: gemini-4-neon -> Gemini 4 Neon, gemini-3.1-pro -> Gemini 3.1 Pro
  const geminiMatch = /^gemini-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(slug);
  if (geminiMatch) {
    const ver = geminiMatch[1]!;
    const tail = geminiMatch[2] ? ` ${titleTail(geminiMatch[2])}` : "";
    return wrappedModelName(`Gemini ${ver}${tail}`);
  }

  // GPT: gpt-6.3-astra -> GPT-6.3 Astra, gpt-5.4-codex -> GPT-5.4 Codex, gpt-oss-120b -> GPT-OSS 120b
  const gptNumMatch = /^gpt-([\d.]+)(?:-(.+))?$/i.exec(slug);
  if (gptNumMatch) {
    const ver = gptNumMatch[1]!;
    const tail = gptNumMatch[2] ? ` ${titleTail(gptNumMatch[2])}` : "";
    return wrappedModelName(`GPT-${ver}${tail}`);
  }
  const gptOtherMatch = /^gpt-(.+)$/i.exec(slug);
  if (gptOtherMatch) {
    return wrappedModelName(`GPT-${titleTail(gptOtherMatch[1]!)}`);
  }

  // Grok: grok-4 -> Grok 4, grok-4.1 -> Grok 4.1
  const grokMatch = /^grok-([\d.]+)(?:-(.+))?$/i.exec(slug);
  if (grokMatch) {
    const ver = grokMatch[1]!;
    const tail = grokMatch[2] ? ` ${titleTail(grokMatch[2])}` : "";
    return wrappedModelName(`Grok ${ver}${tail}`);
  }

  // Muse / Codex
  const museMatch = /^muse-(.+)$/i.exec(slug);
  if (museMatch) return wrappedModelName(`Muse ${titleTail(museMatch[1]!)}`);
  const codexMatch = /^codex-(.+)$/i.exec(slug);
  if (codexMatch) return wrappedModelName(`Codex ${titleTail(codexMatch[1]!)}`);

  return wrappedModelName(slug);
}

export function hasWrappedData(history: WrappedHistory): boolean {
  return (
    history.prompts.length > 0 ||
    history.settled.length > 0 ||
    history.turns.length > 0 ||
    history.tasks.length > 0 ||
    (history.spend?.items.length ?? 0) > 0 ||
    (history.spend?.byDay?.length ?? 0) > 0
  );
}

export function hasWrappedSpend(history: WrappedHistory): boolean {
  return (history.spend?.items.length ?? 0) > 0 || (history.spend?.byDay?.length ?? 0) > 0;
}

/**
 * Validates an untrusted `WrappedHistory` payload.
 * Ensures in-bounds non-negative integer indices, finite truncated integer timestamps,
 * finite non-negative `usd` amounts, and valid `WrappedFamily` values (normalizing
 * unknown strings to `"other"`). Rejects malformed payloads by returning `null`.
 */
export function validateWrappedHistory(raw: unknown): WrappedHistory | null {
  if (!isRecord(raw)) return null;
  if (
    !Array.isArray(raw.threads) ||
    !Array.isArray(raw.models) ||
    !Array.isArray(raw.prompts) ||
    !Array.isArray(raw.settled) ||
    !Array.isArray(raw.turns) ||
    !Array.isArray(raw.tasks)
  ) {
    return null;
  }

  const threads: string[] = [];
  for (const item of raw.threads) {
    if (typeof item !== "string" || item.length === 0) return null;
    threads.push(item);
  }

  const models: WrappedModel[] = [];
  for (const item of raw.models) {
    if (!isRecord(item)) return null;
    const name = nonEmptyString(item.name);
    const family = normalizeFamily(item.family);
    if (!name || !family) return null;
    models.push({ name, family });
  }

  const prompts: WrappedPrompt[] = [];
  for (const item of raw.prompts) {
    if (!isRecord(item)) return null;
    if (!isValidIndex(item.t, threads.length)) return null;
    const at = toSafeNonNegInt(item.at);
    const f = normalizeFamily(item.f);
    if (at === null || !f) return null;
    let m: number | undefined;
    if (item.m !== undefined) {
      if (!isValidIndex(item.m, models.length)) return null;
      m = item.m;
    }
    if (item.phone !== undefined && item.phone !== 1) return null;
    if (item.untyped !== undefined && item.untyped !== 1) return null;
    const prompt: WrappedPrompt = {
      t: item.t,
      at,
      f,
      ...(m !== undefined ? { m } : {}),
      ...(item.phone === 1 ? { phone: 1 as const } : {}),
      ...(item.untyped === 1 ? { untyped: 1 as const } : {}),
    };
    prompts.push(prompt);
  }

  const settled: Array<[number, number]> = [];
  for (const row of raw.settled) {
    if (!Array.isArray(row) || row.length !== 2) return null;
    if (!isValidIndex(row[0], threads.length)) return null;
    const settledAt = toSafeNonNegInt(row[1]);
    if (settledAt === null) return null;
    settled.push([row[0], settledAt]);
  }

  const turns: Array<[number, number, number]> = [];
  for (const row of raw.turns) {
    if (!Array.isArray(row) || row.length !== 3) return null;
    if (!isValidIndex(row[0], threads.length)) return null;
    const startedAt = toSafeNonNegInt(row[1]);
    const endedAt = toSafeNonNegInt(row[2]);
    if (startedAt === null || endedAt === null) return null;
    turns.push([row[0], startedAt, endedAt]);
  }

  const tasks: WrappedTask[] = [];
  for (const item of raw.tasks) {
    if (!isRecord(item)) return null;
    if (!isValidIndex(item.t, threads.length)) return null;
    const at = toSafeNonNegInt(item.at);
    if (at === null) return null;
    let from: number | undefined;
    if (item.from !== undefined) {
      if (!isValidIndex(item.from, models.length)) return null;
      from = item.from;
    }
    let to: number | undefined;
    if (item.to !== undefined) {
      if (!isValidIndex(item.to, models.length)) return null;
      to = item.to;
    }
    tasks.push({
      t: item.t,
      at,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    });
  }

  let spend: WrappedSpend | undefined;
  if (raw.spend !== undefined) {
    if (!isRecord(raw.spend)) return null;
    const since = toSafeNonNegInt(raw.spend.since);
    if (since === null || !Array.isArray(raw.spend.items)) return null;
    const items: WrappedSpendItem[] = [];
    for (const item of raw.spend.items) {
      if (!isRecord(item)) return null;
      if (!isValidIndex(item.t, threads.length)) return null;
      let m: number | undefined;
      if (item.m !== undefined) {
        if (!isValidIndex(item.m, models.length)) return null;
        m = item.m;
      }
      let d: string;
      if (item.d === undefined) {
        d = "";
      } else if (typeof item.d === "string") {
        d = item.d.trim();
      } else {
        return null;
      }
      const usd = toFiniteNonNegNumber(item.usd);
      if (usd === null) return null;
      items.push({
        t: item.t,
        ...(m !== undefined ? { m } : {}),
        d,
        usd,
      });
    }
    let byDay: Array<[number, number, number]> | undefined;
    if (raw.spend.byDay !== undefined) {
      if (!Array.isArray(raw.spend.byDay)) return null;
      byDay = [];
      for (const row of raw.spend.byDay) {
        if (!Array.isArray(row) || row.length !== 3) return null;
        if (!isValidIndex(row[0], threads.length)) return null;
        const dayMs = toSafeNonNegInt(row[1]);
        const usd = toFiniteNonNegNumber(row[2]);
        if (dayMs === null || usd === null) return null;
        byDay.push([row[0], dayMs, usd]);
      }
    }
    spend = {
      since,
      items,
      ...(byDay !== undefined ? { byDay } : {}),
    };
  }

  return {
    threads,
    models,
    prompts,
    settled,
    turns,
    tasks,
    ...(spend !== undefined ? { spend } : {}),
  };
}

function normalizeWrappedModel(model: WrappedModel | undefined): WrappedModel | undefined {
  if (!model) return undefined;
  const name = wrappedModelName(model.name);
  if (!name) return undefined;
  const family = WRAPPED_FAMILY_SET.has(model.family) ? model.family : "other";
  return { name, family };
}

/**
 * Merges prioritized `WrappedHistory` parts into one canonical environment-wide response.
 *
 * Priority order: `"live"` > `"vm"` > `"projection"` > `"backfill"` > `"usage"`.
 * - Any `threadId` present in `"live"` or `"vm"` sources is NOT duplicated from `"projection"` or `"backfill"`.
 * - Any `threadId` present in `"projection"` is NOT duplicated from `"backfill"`.
 * - Always emits `spend: { since, items, byDay }` (with `since: 0` when empty) and never sets `fromThreads`.
 */
export function mergeWrappedHistories(parts: readonly WrappedHistoryPart[]): WrappedHistory {
  const ordered = parts
    .map((part, index) => ({ part, index }))
    .sort((a, b) => SOURCE_PRIORITY[a.part.source] - SOURCE_PRIORITY[b.part.source] || a.index - b.index)
    .map((entry) => entry.part);

  const vmCoveredThreads = new Set<string>();
  for (const part of ordered) {
    if (part.source === "live" || part.source === "vm") {
      for (const threadId of part.history.threads) vmCoveredThreads.add(threadId);
    }
  }

  const projectionCoveredThreads = new Set<string>();
  for (const part of ordered) {
    if (part.source === "projection") {
      for (const threadId of part.history.threads) {
        if (!vmCoveredThreads.has(threadId)) projectionCoveredThreads.add(threadId);
      }
    }
  }

  const isThreadAllowed = (source: WrappedHistorySource, threadId: string): boolean => {
    if (source === "live" || source === "vm" || source === "usage") return true;
    if (source === "projection") return !vmCoveredThreads.has(threadId);
    return !vmCoveredThreads.has(threadId) && !projectionCoveredThreads.has(threadId);
  };

  interface MergedPrompt {
    threadId: string;
    at: number;
    f: WrappedFamily;
    model?: WrappedModel;
    phone?: 1;
    untyped?: 1;
  }
  interface MergedTask {
    threadId: string;
    at: number;
    from?: WrappedModel;
    to?: WrappedModel;
  }
  interface MergedSpendItem {
    threadId: string;
    model?: WrappedModel;
    driver: string;
    usd: number;
  }

  const promptMap = new Map<string, MergedPrompt>();
  const settledMap = new Map<string, number>();
  const turnMap = new Map<string, { threadId: string; startedAt: number; endedAt: number }>();
  const taskMap = new Map<string, MergedTask>();
  const spendItemMap = new Map<string, MergedSpendItem>();
  const spendByDayMap = new Map<string, { threadId: string; dayMs: number; usd: number }>();
  const extraModels: WrappedModel[] = [];
  let minSpendSince = Number.POSITIVE_INFINITY;

  for (const { source, history } of ordered) {
    const modelAt = (idx: number | undefined): WrappedModel | undefined =>
      idx !== undefined ? normalizeWrappedModel(history.models[idx]) : undefined;
    const threadAt = (idx: number): string | null => {
      const tid = history.threads[idx];
      return typeof tid === "string" && tid.length > 0 && isThreadAllowed(source, tid) ? tid : null;
    };

    let partKeptRecord = false;
    let partKeptSpend = false;

    for (const prompt of history.prompts) {
      const threadId = threadAt(prompt.t);
      if (!threadId) continue;
      const at = toSafeNonNegInt(prompt.at);
      if (at === null) continue;
      partKeptRecord = true;
      const key = `${threadId}\0${at}`;
      if (!promptMap.has(key)) {
        const model = modelAt(prompt.m);
        const f = normalizeFamily(prompt.f) ?? "other";
        promptMap.set(key, {
          threadId,
          at,
          f,
          ...(model ? { model } : {}),
          ...(prompt.phone === 1 ? { phone: 1 as const } : {}),
          ...(prompt.untyped === 1 ? { untyped: 1 as const } : {}),
        });
      }
    }

    for (const [tIdx, rawSettledAt] of history.settled) {
      const threadId = threadAt(tIdx);
      if (!threadId) continue;
      const settledAt = toSafeNonNegInt(rawSettledAt);
      if (settledAt === null) continue;
      partKeptRecord = true;
      const existing = settledMap.get(threadId);
      if (existing === undefined || settledAt > existing) settledMap.set(threadId, settledAt);
    }

    for (const [tIdx, rawStart, rawEnd] of history.turns) {
      const threadId = threadAt(tIdx);
      if (!threadId) continue;
      const startedAt = toSafeNonNegInt(rawStart);
      const endedAt = toSafeNonNegInt(rawEnd);
      if (startedAt === null || endedAt === null) continue;
      partKeptRecord = true;
      const key = `${threadId}\0${startedAt}\0${endedAt}`;
      if (!turnMap.has(key)) turnMap.set(key, { threadId, startedAt, endedAt });
    }

    for (const task of history.tasks) {
      const threadId = threadAt(task.t);
      if (!threadId) continue;
      const at = toSafeNonNegInt(task.at);
      if (at === null) continue;
      partKeptRecord = true;
      const from = modelAt(task.from);
      const to = modelAt(task.to);
      const key = `${threadId}\0${at}\0${from?.name ?? ""}\0${to?.name ?? ""}`;
      if (!taskMap.has(key)) {
        taskMap.set(key, {
          threadId,
          at,
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
        });
      }
    }

    if (history.spend) {
      for (const item of history.spend.items) {
        const threadId = threadAt(item.t);
        if (!threadId) continue;
        const usd = toFiniteNonNegNumber(item.usd);
        if (usd === null || usd <= 0) continue;
        partKeptRecord = true;
        partKeptSpend = true;
        const model = modelAt(item.m);
        const driver = typeof item.d === "string" ? item.d.trim() : "";
        const key = `${threadId}\0${model?.name ?? ""}\0${driver}`;
        const existing = spendItemMap.get(key);
        if (!existing) {
          spendItemMap.set(key, {
            threadId,
            ...(model ? { model } : {}),
            driver,
            usd,
          });
        } else if (usd > existing.usd) {
          existing.usd = usd;
        }
      }

      for (const [tIdx, rawDayMs, rawUsd] of history.spend.byDay ?? []) {
        const threadId = threadAt(tIdx);
        if (!threadId) continue;
        const dayMs = toSafeNonNegInt(rawDayMs);
        const usd = toFiniteNonNegNumber(rawUsd);
        if (dayMs === null || usd === null || usd <= 0) continue;
        partKeptRecord = true;
        partKeptSpend = true;
        const key = `${threadId}\0${dayMs}`;
        const existing = spendByDayMap.get(key);
        if (!existing) {
          spendByDayMap.set(key, { threadId, dayMs, usd });
        } else if (usd > existing.usd) {
          existing.usd = usd;
        }
      }

      const partSince = toSafeNonNegInt(history.spend.since);
      if (partKeptSpend && partSince !== null && partSince > 0 && partSince < minSpendSince) {
        minSpendSince = partSince;
      }
    }

    // Preserve unreferenced models from kept backfill parts (turns tuples don't index models[]).
    if (source === "backfill" && partKeptRecord) {
      for (const rawModel of history.models) {
        const normalized = normalizeWrappedModel(rawModel);
        if (normalized) extraModels.push(normalized);
      }
    }
  }

  const threads: string[] = [];
  const threadIndex = new Map<string, number>();
  const internThread = (threadId: string): number => {
    let idx = threadIndex.get(threadId);
    if (idx === undefined) {
      idx = threads.length;
      threads.push(threadId);
      threadIndex.set(threadId, idx);
    }
    return idx;
  };

  const models: WrappedModel[] = [];
  const modelIndex = new Map<string, number>();
  const internModel = (model: WrappedModel): number => {
    const key = `${model.name}\0${model.family}`;
    let idx = modelIndex.get(key);
    if (idx === undefined) {
      idx = models.length;
      models.push(model);
      modelIndex.set(key, idx);
    }
    return idx;
  };

  const prompts: WrappedPrompt[] = [...promptMap.values()]
    .sort((a, b) => a.at - b.at || a.threadId.localeCompare(b.threadId))
    .map((entry) => ({
      t: internThread(entry.threadId),
      at: entry.at,
      f: entry.f,
      ...(entry.model ? { m: internModel(entry.model) } : {}),
      ...(entry.phone === 1 ? { phone: 1 as const } : {}),
      ...(entry.untyped === 1 ? { untyped: 1 as const } : {}),
    }));

  const settled: Array<[number, number]> = [...settledMap.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([threadId, settledAt]) => [internThread(threadId), settledAt]);

  const turns: Array<[number, number, number]> = [...turnMap.values()]
    .sort((a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt || a.threadId.localeCompare(b.threadId))
    .map((entry) => [internThread(entry.threadId), entry.startedAt, entry.endedAt]);

  const tasks: WrappedTask[] = [...taskMap.values()]
    .sort(
      (a, b) =>
        a.at - b.at ||
        a.threadId.localeCompare(b.threadId) ||
        (a.from?.name ?? "").localeCompare(b.from?.name ?? "") ||
        (a.to?.name ?? "").localeCompare(b.to?.name ?? ""),
    )
    .map((entry) => ({
      t: internThread(entry.threadId),
      at: entry.at,
      ...(entry.from ? { from: internModel(entry.from) } : {}),
      ...(entry.to ? { to: internModel(entry.to) } : {}),
    }));

  const spendItems: WrappedSpendItem[] = [];
  for (const entry of [...spendItemMap.values()].sort(
    (a, b) =>
      a.threadId.localeCompare(b.threadId) ||
      (a.model?.name ?? "").localeCompare(b.model?.name ?? "") ||
      a.driver.localeCompare(b.driver),
  )) {
    const usd = roundSpendUsd(entry.usd);
    if (usd <= 0) continue;
    spendItems.push({
      t: internThread(entry.threadId),
      ...(entry.model ? { m: internModel(entry.model) } : {}),
      d: entry.driver,
      usd,
    });
  }

  const spendByDay: Array<[number, number, number]> = [];
  let minByDayMs = Number.POSITIVE_INFINITY;
  for (const entry of [...spendByDayMap.values()].sort(
    (a, b) => a.dayMs - b.dayMs || a.threadId.localeCompare(b.threadId),
  )) {
    const usd = roundSpendUsd(entry.usd);
    if (usd <= 0) continue;
    if (entry.dayMs > 0 && entry.dayMs < minByDayMs) minByDayMs = entry.dayMs;
    spendByDay.push([internThread(entry.threadId), entry.dayMs, usd]);
  }

  for (const model of extraModels) internModel(model);

  const hasSpend = spendItems.length > 0 || spendByDay.length > 0;
  const since = !hasSpend
    ? 0
    : Number.isFinite(minSpendSince)
      ? Math.trunc(minSpendSince)
      : Number.isFinite(minByDayMs)
        ? Math.trunc(minByDayMs)
        : 0;

  return {
    threads,
    models,
    prompts,
    settled,
    turns,
    tasks,
    spend: {
      since,
      items: spendItems,
      byDay: spendByDay,
    },
  };
}

function writeAtomicJson(dir: string, file: string, data: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Durable per-sandbox Wrapped VM harvest and backfill store.
 * Persists atomic `0600` JSON files inside `<stateDir>/hub-wrapped/` (`0700`).
 */
export class WrappedHarvestStore {
  private readonly dir: string;
  private readonly backfillDir: string;
  private readonly vmCache = new Map<string, { mtimeMs: number; size: number; record: WrappedVmHarvestRecord }>();
  private readonly backfillCache = new Map<string, { mtimeMs: number; size: number; record: WrappedBackfillRecord }>();

  constructor(stateDir: string) {
    this.dir = join(stateDir, "hub-wrapped");
    this.backfillDir = join(this.dir, "backfill");
  }

  private vmFile(sandboxId: string): string {
    return join(this.dir, `${encodeURIComponent(sandboxId)}.json`);
  }

  private backfillFile(id: string): string {
    return join(this.backfillDir, `${encodeURIComponent(id)}.json`);
  }

  loadVmHarvest(sandboxId: string): WrappedVmHarvestRecord | null {
    const file = this.vmFile(sandboxId);
    if (!existsSync(file)) {
      this.vmCache.delete(sandboxId);
      return null;
    }
    try {
      const st = statSync(file);
      const cached = this.vmCache.get(sandboxId);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.record;
      }
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<WrappedVmHarvestRecord>;
      if (!isRecord(raw) || raw.version !== 1 || raw.source !== "vm" || raw.sandboxId !== sandboxId) {
        return null;
      }
      const history = validateWrappedHistory(raw.history);
      if (!history) return null;
      const record: WrappedVmHarvestRecord = {
        version: 1,
        sandboxId,
        harvestedAt: typeof raw.harvestedAt === "string" ? raw.harvestedAt : new Date(st.mtimeMs).toISOString(),
        source: "vm",
        history,
      };
      this.vmCache.set(sandboxId, { mtimeMs: st.mtimeMs, size: st.size, record });
      return record;
    } catch {
      return null;
    }
  }

  /**
   * Merges with any existing `"vm"` harvest for `sandboxId` so re-harvesting never regresses
   * previously saved records. Skips writing if incoming is empty when existing is non-empty,
   * or if the merged history is unchanged.
   */
  saveVmHarvest(sandboxId: string, history: WrappedHistory): boolean {
    const validated = validateWrappedHistory(history);
    if (!validated) return false;
    const existing = this.loadVmHarvest(sandboxId);
    if (existing && hasWrappedData(existing.history) && !hasWrappedData(validated)) {
      return false;
    }
    const merged = existing
      ? mergeWrappedHistories([
          { source: "vm", history: validated },
          { source: "vm", history: existing.history },
        ])
      : mergeWrappedHistories([{ source: "vm", history: validated }]);
    if (existing && JSON.stringify(existing.history) === JSON.stringify(merged)) {
      return false;
    }
    const record: WrappedVmHarvestRecord = {
      version: 1,
      sandboxId,
      harvestedAt: new Date().toISOString(),
      source: "vm",
      history: merged,
    };
    const file = this.vmFile(sandboxId);
    writeAtomicJson(this.dir, file, record);
    try {
      const st = statSync(file);
      this.vmCache.set(sandboxId, { mtimeMs: st.mtimeMs, size: st.size, record });
    } catch {
      this.vmCache.delete(sandboxId);
    }
    return true;
  }

  listVmHarvests(): WrappedVmHarvestRecord[] {
    if (!existsSync(this.dir)) return [];
    const out: WrappedVmHarvestRecord[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      let sandboxId: string;
      try {
        sandboxId = decodeURIComponent(name.slice(0, -".json".length));
      } catch {
        continue;
      }
      const record = this.loadVmHarvest(sandboxId);
      if (record) out.push(record);
    }
    return out.sort((a, b) => a.sandboxId.localeCompare(b.sandboxId));
  }

  loadBackfill(id: string): WrappedBackfillRecord | null {
    if (!isValidWrappedBackfillId(id)) return null;
    const file = this.backfillFile(id);
    if (!existsSync(file)) {
      this.backfillCache.delete(id);
      return null;
    }
    try {
      const st = statSync(file);
      const cached = this.backfillCache.get(id);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.record;
      }
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<WrappedBackfillRecord>;
      if (!isRecord(raw) || raw.version !== 1 || raw.source !== "backfill" || raw.id !== id) {
        return null;
      }
      const history = validateWrappedHistory(raw.history);
      if (!history) return null;
      const record: WrappedBackfillRecord = {
        version: 1,
        id,
        importedAt: typeof raw.importedAt === "string" ? raw.importedAt : new Date(st.mtimeMs).toISOString(),
        source: "backfill",
        history,
      };
      this.backfillCache.set(id, { mtimeMs: st.mtimeMs, size: st.size, record });
      return record;
    } catch {
      return null;
    }
  }

  saveBackfill(id: string, history: WrappedHistory): WrappedBackfillRecord {
    if (!isValidWrappedBackfillId(id)) {
      throw new Error(`Invalid backfill id "${id}"`);
    }
    const validated = validateWrappedHistory(history);
    if (!validated) {
      throw new Error("Invalid WrappedHistory payload");
    }
    const record: WrappedBackfillRecord = {
      version: 1,
      id,
      importedAt: new Date().toISOString(),
      source: "backfill",
      history: validated,
    };
    const file = this.backfillFile(id);
    writeAtomicJson(this.backfillDir, file, record);
    try {
      const st = statSync(file);
      this.backfillCache.set(id, { mtimeMs: st.mtimeMs, size: st.size, record });
    } catch {
      this.backfillCache.delete(id);
    }
    return record;
  }

  listBackfills(): WrappedBackfillRecord[] {
    if (!existsSync(this.backfillDir)) return [];
    const out: WrappedBackfillRecord[] = [];
    for (const name of readdirSync(this.backfillDir)) {
      if (!name.endsWith(".json")) continue;
      let id: string;
      try {
        id = decodeURIComponent(name.slice(0, -".json".length));
      } catch {
        continue;
      }
      const record = this.loadBackfill(id);
      if (record) out.push(record);
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }
}

export interface ExtractProjectionOptions {
  /** Fallback threadId if `projection.thread.id` is absent. */
  threadId?: string;
  /** Hub-side delegation provenance (`threadLinkOrigins[threadId].delegatedFrom`) when not embedded on `thread`. */
  delegatedFrom?: unknown;
  /** Parsed `RateTable`, shared rates envelope `{ fetchedAtMs, document }`, or raw LiteLLM rate document. */
  rates?: RateTable | UsageHarvest["rates"] | Record<string, unknown> | null;
  /** Parsed override `RateTable` or raw `settings.usagePriceOverrides` object. */
  priceOverrides?: RateTable | Record<string, unknown> | null;
  /** Resolved alias map or raw `settings.usageModelAliases` object. */
  modelAliases?: ReadonlyMap<string, string> | Record<string, string> | null;
  /** Provider catalog slug -> display name map from `buildWrappedModelCatalog(config.providers)`. */
  modelCatalog?: ReadonlyMap<string, string>;
  startMs?: number;
  endMs?: number;
  turnsStartMs?: number;
}

function coerceRateTable(input: ExtractProjectionOptions["rates"]): RateTable {
  if (!input) return new Map();
  if (input instanceof Map) return input;
  if (isRecord(input) && "document" in input && typeof input.fetchedAtMs === "number") {
    return parseUsageRateTable(input.document);
  }
  return parseUsageRateTable(input);
}

function coerceOverrideTable(input: ExtractProjectionOptions["priceOverrides"]): RateTable | undefined {
  if (!input) return undefined;
  if (input instanceof Map) return input;
  const parsed = createOverrideRateTable(input);
  return parsed.size > 0 ? parsed : undefined;
}

function coerceAliasMap(input: ExtractProjectionOptions["modelAliases"]): ReadonlyMap<string, string> {
  if (!input) return new Map();
  if (input instanceof Map) return input;
  return resolveModelAliases(input);
}

function coerceRatesEnvelope(
  input: UsageHarvest["rates"] | Record<string, unknown> | null | undefined,
): UsageHarvest["rates"] {
  if (!input || !isRecord(input)) return null;
  if (typeof input.fetchedAtMs === "number" && "document" in input) {
    return { fetchedAtMs: input.fetchedAtMs, document: input.document };
  }
  return { fetchedAtMs: Date.now(), document: input };
}

function coerceAliasesRecord(
  input: Record<string, string> | ReadonlyMap<string, string> | null | undefined,
): Record<string, string> | undefined {
  if (!input) return undefined;
  if (input instanceof Map) {
    const out: Record<string, string> = {};
    for (const [k, v] of input) out[k] = v;
    return out;
  }
  return input as Record<string, string>;
}

function extractSelection(obj: unknown): { driver: string | null; model: string | null } {
  if (!isRecord(obj)) return { driver: null, model: null };
  const sel = isRecord(obj.modelSelection) ? obj.modelSelection : null;
  const driver =
    nonEmptyString(sel?.driver) ??
    nonEmptyString(sel?.provider) ??
    nonEmptyString(sel?.instanceId) ??
    nonEmptyString(obj.driver) ??
    nonEmptyString(obj.providerInstanceId);
  const model = nonEmptyString(sel?.model) ?? nonEmptyString(obj.model);
  return { driver, model };
}

function usageProviderForDriver(driver: string | null): string {
  if (!driver) return "other";
  if (driver === "claudeAgent") return "claude";
  return driver;
}

function driverForUsageProvider(provider: string): string {
  if (provider === "claude") return "claudeAgent";
  return provider;
}

/**
 * Recovers `WrappedHistory` from a cached `hub-thread-cache/*.json` thread projection,
 * matching T3's `WrappedService` SQL semantics plus the pre-PR-#165 safeguard excluding
 * `creationSource === "mcp"` messages on delegated threads.
 */
export function extractWrappedFromProjection(
  projection: Record<string, unknown> | null,
  options: ExtractProjectionOptions = {},
): WrappedHistory | null {
  if (!isRecord(projection)) return null;
  const thread = isRecord(projection.thread) ? projection.thread : null;
  const threadId = nonEmptyString(thread?.id) ?? nonEmptyString(options.threadId);
  if (!threadId) return null;

  const startMs = options.startMs ?? WRAPPED_START_MS;
  const endMs = options.endMs ?? WRAPPED_END_MS;
  const turnsStartMs = options.turnsStartMs ?? WRAPPED_TURNS_START_MS;
  const inYear = (ms: number | null): ms is number => ms !== null && ms >= startMs && ms < endMs;

  const rates = coerceRateTable(options.rates);
  const priceOverrides = coerceOverrideTable(options.priceOverrides);
  const modelAliases = coerceAliasMap(options.modelAliases);
  const modelCatalog = options.modelCatalog;

  const rawMessages = Array.isArray(projection.messages) ? projection.messages.filter(isRecord) : [];
  const rawRuns = Array.isArray(projection.runs) ? projection.runs.filter(isRecord) : [];
  const rawProviderThreads = Array.isArray(projection.providerThreads) ? projection.providerThreads.filter(isRecord) : [];
  const rawProviderTurns = Array.isArray(projection.providerTurns) ? projection.providerTurns.filter(isRecord) : [];
  const rawSubagents = Array.isArray(projection.subagents) ? projection.subagents.filter(isRecord) : [];

  const providerThreadById = new Map<string, Record<string, unknown>>();
  let firstProviderThreadDriver: string | null = null;
  for (const pt of rawProviderThreads) {
    const id = nonEmptyString(pt.id);
    if (id) providerThreadById.set(id, pt);
    if (!firstProviderThreadDriver) {
      firstProviderThreadDriver = nonEmptyString(pt.driver) ?? nonEmptyString(pt.providerInstanceId);
    }
  }

  const runById = new Map<string, Record<string, unknown>>();
  const runIdByMessageId = new Map<string, string>();
  for (const run of rawRuns) {
    const runId = nonEmptyString(run.id) ?? nonEmptyString(run.runId);
    if (!runId) continue;
    runById.set(runId, run);
    const inputMsgId =
      nonEmptyString(run.userMessageId) ?? nonEmptyString(run.inputMessageId) ?? nonEmptyString(run.messageId);
    if (inputMsgId && !runIdByMessageId.has(inputMsgId)) runIdByMessageId.set(inputMsgId, runId);
  }

  const turnByRunId = new Map<string, Record<string, unknown>>();
  for (const turn of rawProviderTurns) {
    const runId = nonEmptyString(turn.runId);
    if (runId && !turnByRunId.has(runId)) turnByRunId.set(runId, turn);
  }

  const threadSel = extractSelection(thread);
  const defaultDriver = threadSel.driver ?? firstProviderThreadDriver;
  const defaultModel = threadSel.model;

  const models: WrappedModel[] = [];
  const modelIndex = new Map<string, number>();
  const registerModel = (driver: string | null, slug: string | null): { family: WrappedFamily; index?: number } => {
    const family = wrappedFamilyOf(driver, slug);
    if (!slug) return { family };
    const name = resolveWrappedModelName(slug, modelCatalog);
    if (!name || name.toLowerCase() === "unknown") return { family };
    const key = `${name}\0${family}`;
    let idx = modelIndex.get(key);
    if (idx === undefined) {
      idx = models.length;
      models.push({ name, family });
      modelIndex.set(key, idx);
    }
    return { family, index: idx };
  };

  const isDelegatedThread = thread?.delegatedFrom != null || options.delegatedFrom != null;

  // 1. Settled
  const settled: Array<[number, number]> = [];
  const settledAtMs = parseEpochMs(thread?.settledAt);
  if (inYear(settledAtMs)) {
    settled.push([0, settledAtMs]);
  }

  // 2. Prompts
  const prompts: WrappedPrompt[] = [];
  const seenPromptAt = new Set<number>();
  const isImportedThread = threadId.startsWith("import:") || threadId.startsWith("thread:import:");
  for (const msg of rawMessages) {
    if (msg.role !== "user" || msg.createdBy !== "user") continue;
    const msgId = nonEmptyString(msg.id) ?? nonEmptyString(msg.messageId) ?? "";
    const runId = nonEmptyString(msg.runId) ?? (msgId ? runIdByMessageId.get(msgId) ?? null : null);
    const run = runId ? runById.get(runId) : undefined;
    if (msg.scheduledTaskId != null || run?.scheduledTaskId != null) continue;
    if (runId === null && isImportedThread) continue;
    // Pre-PR-#165 safeguard: delegated MCP turns were recorded with createdBy="user", creationSource="mcp".
    if (isDelegatedThread && msg.creationSource === "mcp") continue;

    const at = parseEpochMs(msg.createdAt ?? msg.timestamp ?? msg.updatedAt);
    if (!inYear(at) || seenPromptAt.has(at)) continue;
    seenPromptAt.add(at);

    const runSel = extractSelection(run);
    const linkedTurn = runId ? turnByRunId.get(runId) : undefined;
    const linkedPt =
      linkedTurn && typeof linkedTurn.providerThreadId === "string"
        ? providerThreadById.get(linkedTurn.providerThreadId)
        : undefined;
    const driver =
      runSel.driver ??
      nonEmptyString(linkedPt?.driver) ??
      nonEmptyString(linkedPt?.providerInstanceId) ??
      defaultDriver;
    const slug =
      runSel.model ??
      nonEmptyString(linkedTurn?.model) ??
      nonEmptyString(linkedPt?.model) ??
      defaultModel;

    const { family, index } = registerModel(driver, slug);
    const textStr = typeof msg.text === "string" ? msg.text : "";
    const isPhone = msg.creationSource === "mobile";
    const isUntyped =
      textStr.trimStart().startsWith("/") ||
      msgId.startsWith("async-answer:") ||
      (msg.creationSource === "server" && runId !== null);

    prompts.push({
      t: 0,
      at,
      f: family,
      ...(index !== undefined ? { m: index } : {}),
      ...(isPhone ? { phone: 1 as const } : {}),
      ...(isUntyped ? { untyped: 1 as const } : {}),
    });
  }
  prompts.sort((a, b) => a.at - b.at);

  // 3. Turns & 4. Spend from providerTurns (both match T3's `WHERE thread.deleted_at IS NULL`)
  const turns: Array<[number, number, number]> = [];
  const seenTurnSpan = new Set<string>();
  const seenSpendTurnId = new Set<string>();
  const spendItemTotals = new Map<string, { m?: number; d: string; usd: number }>();
  const spendByDayTotals = new Map<number, number>();
  let minSpendAtMs = Number.POSITIVE_INFINITY;
  const threadNotDeleted = thread?.deletedAt == null;

  if (threadNotDeleted) {
    for (const turn of rawProviderTurns) {
      const startedAt = parseEpochMs(turn.startedAt);
      const completedAt = parseEpochMs(turn.completedAt);

      if (
        startedAt !== null &&
        completedAt !== null &&
        completedAt >= turnsStartMs &&
        completedAt < endMs &&
        completedAt >= startedAt
      ) {
        const spanKey = `${startedAt}\0${completedAt}`;
        if (!seenTurnSpan.has(spanKey)) {
          seenTurnSpan.add(spanKey);
          turns.push([0, startedAt, completedAt]);
        }
      }

      const u = isRecord(turn.turnTokenUsage) ? turn.turnTokenUsage : null;
      if (!u || u.usageStatus !== "complete" || u.localCommand) continue;
      const spendAt = completedAt ?? startedAt;
      if (!inYear(spendAt)) continue;
      const turnId = nonEmptyString(turn.id);
      if (turnId) {
        if (seenSpendTurnId.has(turnId)) continue;
        seenSpendTurnId.add(turnId);
      }

      const cachedRaw = toFiniteNonNegNumber(u.cachedInputTokens) ?? 0;
      const cacheCreateRaw = toFiniteNonNegNumber(u.cacheCreationTokens) ?? 0;
      const cacheCreation1hTokens = toFiniteNonNegNumber(u.cacheCreation1hTokens) ?? 0;
      const outputTokens = toFiniteNonNegNumber(u.outputTokens) ?? 0;
      const reasoningTokens = toFiniteNonNegNumber(u.reasoningTokens) ?? 0;
      const inputTokens = toFiniteNonNegNumber(u.inputTokens);
      const explicitUncached = toFiniteNonNegNumber(u.uncachedInputTokens);
      const cachedInputTokens = inputTokens !== null ? Math.min(inputTokens, cachedRaw) : cachedRaw;
      const cacheCreationTokens =
        inputTokens !== null ? Math.min(Math.max(0, inputTokens - cachedInputTokens), cacheCreateRaw) : cacheCreateRaw;
      const uncachedInputTokens =
        inputTokens !== null
          ? Math.max(0, inputTokens - cachedInputTokens - cacheCreationTokens)
          : (explicitUncached ?? 0);
      const reportedCostUsd = toFiniteNonNegNumber(u.reportedCostUsd ?? u.costUsd);

      const totalTokens = uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;
      if (totalTokens === 0 && (reportedCostUsd === null || reportedCostUsd <= 0)) continue;

      const pt =
        typeof turn.providerThreadId === "string" ? providerThreadById.get(turn.providerThreadId) : undefined;
      const rawDriver = nonEmptyString(pt?.driver) ?? nonEmptyString(pt?.providerInstanceId) ?? defaultDriver;
      const driverStr = rawDriver ?? "";
      const usageProvider = usageProviderForDriver(rawDriver);
      const rawModel =
        (Array.isArray(u.models) ? nonEmptyString(u.models[0]) : null) ??
        nonEmptyString(turn.model) ??
        nonEmptyString(pt?.model) ??
        defaultModel;

      const aliasedModel = rawModel ? (modelAliases.get(rawModel) ?? rawModel) : null;
      const rateModel = aliasedModel ? providerRateModel(usageProvider, aliasedModel) : undefined;
      const speed: UsageSpeed =
        u.speed === "fast" || u.speed === "ultrafast" ? u.speed : "standard";

      const usageRecord: UsageRecord = {
        provider: usageProvider,
        timestampMs: spendAt,
        model: aliasedModel ?? "unknown",
        ...(rateModel && rateModel !== aliasedModel ? { rateModel } : {}),
        sessionId: typeof turn.providerThreadId === "string" ? turn.providerThreadId : threadId,
        totals: {
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          reasoningTokens,
        },
        ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
        reportedCostUsd,
        speed,
        dedupeKey: turnId,
      };

      const priced = priceUsageWithCacheSavings(rates, usageRecord, priceOverrides);
      if (!Number.isFinite(priced.costUsd) || priced.costUsd <= 0) continue;

      const { index: mIdx } = registerModel(rawDriver, aliasedModel);
      const itemKey = `${mIdx ?? -1}\0${driverStr}`;
      const existingItem = spendItemTotals.get(itemKey);
      if (existingItem) {
        existingItem.usd += priced.costUsd;
      } else {
        spendItemTotals.set(itemKey, {
          ...(mIdx !== undefined ? { m: mIdx } : {}),
          d: driverStr,
          usd: priced.costUsd,
        });
      }

      const dayMs = utcDayStartMs(spendAt);
      spendByDayTotals.set(dayMs, (spendByDayTotals.get(dayMs) ?? 0) + priced.costUsd);
      if (spendAt < minSpendAtMs) minSpendAtMs = spendAt;
    }
  }

  // 5. Tasks (app-owned subagents completed in year window)
  const tasks: WrappedTask[] = [];
  for (const sub of rawSubagents) {
    if (sub.origin !== "app_owned") continue;
    const completedAt = parseEpochMs(sub.completedAt);
    if (!inYear(completedAt)) continue;

    const parentRunId = nonEmptyString(sub.runId) ?? nonEmptyString(sub.parentRunId);
    const parentRun = parentRunId ? runById.get(parentRunId) : undefined;
    const fromSel = extractSelection(parentRun);
    const fromDriver = fromSel.driver ?? defaultDriver;
    const fromModelSlug = fromSel.model ?? defaultModel;
    const fromModel = registerModel(fromDriver, fromModelSlug);

    const remoteChild = isRecord(sub.remoteChild) ? sub.remoteChild : null;
    const target = isRecord(sub.target) ? sub.target : null;
    const subSel = extractSelection(sub);
    const toDriver =
      nonEmptyString(remoteChild?.driver) ??
      nonEmptyString(remoteChild?.providerInstanceId) ??
      nonEmptyString(target?.driver) ??
      nonEmptyString(target?.providerInstanceId) ??
      (subSel.driver && subSel.driver !== "remote" ? subSel.driver : null);
    const toModelSlug =
      nonEmptyString(remoteChild?.model) ??
      nonEmptyString(target?.model) ??
      subSel.model;
    const toModel = registerModel(toDriver, toModelSlug);

    tasks.push({
      t: 0,
      at: completedAt,
      ...(fromModel.index !== undefined ? { from: fromModel.index } : {}),
      ...(toModel.index !== undefined ? { to: toModel.index } : {}),
    });
  }

  const spendItems: WrappedSpendItem[] = [];
  for (const item of spendItemTotals.values()) {
    const usd = roundSpendUsd(item.usd);
    if (usd <= 0) continue;
    spendItems.push({
      t: 0,
      ...(item.m !== undefined ? { m: item.m } : {}),
      d: item.d,
      usd,
    });
  }

  const spendByDay: Array<[number, number, number]> = [];
  for (const [dayMs, rawUsd] of [...spendByDayTotals.entries()].sort((a, b) => a[0] - b[0])) {
    const usd = roundSpendUsd(rawUsd);
    if (usd <= 0) continue;
    spendByDay.push([0, dayMs, usd]);
  }

  const hasSpend = spendItems.length > 0 || spendByDay.length > 0;
  const hasAny =
    prompts.length > 0 ||
    settled.length > 0 ||
    turns.length > 0 ||
    tasks.length > 0 ||
    hasSpend;

  return {
    threads: hasAny ? [threadId] : [],
    models: hasAny ? models : [],
    prompts,
    settled,
    turns,
    tasks,
    ...(hasSpend
      ? {
          spend: {
            since: Number.isFinite(minSpendAtMs) ? Math.trunc(minSpendAtMs) : spendByDay[0]?.[1] ?? 0,
            items: spendItems,
            byDay: spendByDay,
          },
        }
      : {}),
  };
}

export interface ExtractUsageSpendOptions {
  priceOverrides?: unknown;
  modelCatalog?: ReadonlyMap<string, string>;
  startMs?: number;
  endMs?: number;
}

/** Converts already-aggregated UTC daily `UsageBucket`s for one sandbox into a `WrappedHistory` spend payload. */
export function extractSpendFromUsageBuckets(
  sandboxId: string,
  buckets: readonly UsageBucket[],
  options: ExtractUsageSpendOptions = {},
): WrappedHistory | null {
  const startMs = options.startMs ?? WRAPPED_START_MS;
  const endMs = options.endMs ?? WRAPPED_END_MS;
  const modelCatalog = options.modelCatalog;

  const itemTotals = new Map<
    string,
    { threadId: string; model?: WrappedModel; driver: string; usd: number }
  >();
  const byDayTotals = new Map<string, { threadId: string; dayMs: number; usd: number }>();
  let minDayMs = Number.POSITIVE_INFINITY;

  for (const bucket of buckets) {
    if (!Number.isFinite(bucket.costUsd) || bucket.costUsd <= 0) continue;
    const dayMs = Date.parse(`${bucket.day}T00:00:00.000Z`);
    if (!Number.isFinite(dayMs) || dayMs < startMs || dayMs >= endMs) continue;

    const threadId = `usage:${sandboxId}:${bucket.provider}`;
    const driver = driverForUsageProvider(bucket.provider);
    const modelName = resolveWrappedModelName(bucket.model, modelCatalog);
    const model =
      modelName && modelName.toLowerCase() !== "unknown"
        ? { name: modelName, family: wrappedFamilyOf(driver, bucket.model) }
        : undefined;

    const itemKey = `${threadId}\0${model?.name ?? ""}\0${driver}`;
    const existingItem = itemTotals.get(itemKey);
    if (existingItem) {
      existingItem.usd += bucket.costUsd;
    } else {
      itemTotals.set(itemKey, {
        threadId,
        ...(model ? { model } : {}),
        driver,
        usd: bucket.costUsd,
      });
    }

    const dayKey = `${threadId}\0${dayMs}`;
    const existingDay = byDayTotals.get(dayKey);
    if (existingDay) {
      existingDay.usd += bucket.costUsd;
    } else {
      byDayTotals.set(dayKey, { threadId, dayMs, usd: bucket.costUsd });
    }
    if (dayMs < minDayMs) minDayMs = dayMs;
  }

  const threads: string[] = [];
  const threadIndex = new Map<string, number>();
  const internThread = (threadId: string): number => {
    let idx = threadIndex.get(threadId);
    if (idx === undefined) {
      idx = threads.length;
      threads.push(threadId);
      threadIndex.set(threadId, idx);
    }
    return idx;
  };

  const models: WrappedModel[] = [];
  const modelIndex = new Map<string, number>();
  const internModel = (model: WrappedModel): number => {
    const key = `${model.name}\0${model.family}`;
    let idx = modelIndex.get(key);
    if (idx === undefined) {
      idx = models.length;
      models.push(model);
      modelIndex.set(key, idx);
    }
    return idx;
  };

  const items: WrappedSpendItem[] = [];
  for (const entry of [...itemTotals.values()].sort(
    (a, b) =>
      a.threadId.localeCompare(b.threadId) ||
      (a.model?.name ?? "").localeCompare(b.model?.name ?? "") ||
      a.driver.localeCompare(b.driver),
  )) {
    const usd = roundSpendUsd(entry.usd);
    if (usd <= 0) continue;
    items.push({
      t: internThread(entry.threadId),
      ...(entry.model ? { m: internModel(entry.model) } : {}),
      d: entry.driver,
      usd,
    });
  }

  const byDay: Array<[number, number, number]> = [];
  for (const entry of [...byDayTotals.values()].sort(
    (a, b) => a.dayMs - b.dayMs || a.threadId.localeCompare(b.threadId),
  )) {
    const usd = roundSpendUsd(entry.usd);
    if (usd <= 0) continue;
    byDay.push([internThread(entry.threadId), entry.dayMs, usd]);
  }

  if (items.length === 0 && byDay.length === 0) return null;

  return {
    threads,
    models,
    prompts: [],
    settled: [],
    turns: [],
    tasks: [],
    spend: {
      since: Number.isFinite(minDayMs) ? Math.trunc(minDayMs) : 0,
      items,
      byDay,
    },
  };
}

/**
 * Recovers 2026 Wrapped spend for a destroyed/absent sandbox from its `UsageHarvest`
 * (reusing `usagePartFromHarvest` / `aggregateHarvestedUsage` + LiteLLM pricing from `hub-usage.ts`),
 * keyed under synthetic thread IDs `usage:${sandboxId}:${provider}`.
 */
export function extractSpendFromUsageHarvest(
  harvest: UsageHarvest,
  rates?: UsageHarvest["rates"] | Record<string, unknown> | null,
  aliases?: Record<string, string> | ReadonlyMap<string, string> | null,
  options: ExtractUsageSpendOptions = {},
): WrappedHistory | null {
  const sharedRates = coerceRatesEnvelope(rates);
  const effectiveHarvest =
    sharedRates !== null &&
    (harvest.rates === null || sharedRates.fetchedAtMs >= harvest.rates.fetchedAtMs)
      ? { ...harvest, rates: sharedRates }
      : harvest;

  const usageModelAliases = coerceAliasesRecord(aliases);
  const settings: Record<string, unknown> = {
    ...(usageModelAliases ? { usageModelAliases } : {}),
    ...(options.priceOverrides !== undefined ? { usagePriceOverrides: options.priceOverrides } : {}),
  };

  const part = usagePartFromHarvest(effectiveHarvest, WRAPPED_USAGE_WINDOW, settings, sharedRates);
  return extractSpendFromUsageBuckets(harvest.sandboxId, part.buckets, options);
}

export interface ExtractParentBackfillOptions {
  modelCatalog?: ReadonlyMap<string, string>;
  turnsStartMs?: number;
  endMs?: number;
  maxTurnMs?: number;
}

/**
 * Read-only `bun:sqlite` extractor for historical remote delegations from a parent T3 Code
 * `statev2.sqlite` (`orchestration_v2_projection_subagents`).
 *
 * Emits ONLY `threads` (exact `remoteChild.threadId` UUIDs), `models`, and `turns`
 * — with empty `prompts: []`, `settled: []`, and `tasks: []`.
 */
export function extractParentDelegationsBackfill(
  sqlitePath: string,
  targetEnvironmentId: string,
  options: ExtractParentBackfillOptions = {},
): WrappedHistory {
  const envId = targetEnvironmentId.trim();
  if (!envId) throw new Error("targetEnvironmentId must be a non-empty string");

  const turnsStartMs = options.turnsStartMs ?? WRAPPED_TURNS_START_MS;
  const endMs = options.endMs ?? WRAPPED_END_MS;
  const maxTurnMs = options.maxTurnMs ?? WRAPPED_MAX_TURN_MS;
  const modelCatalog = options.modelCatalog;

  const db = new Database(sqlitePath, { readonly: true });
  try {
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(orchestration_v2_projection_subagents)")
      .all();
    if (columns.length === 0) {
      throw new Error(`Table "orchestration_v2_projection_subagents" not found in ${sqlitePath}`);
    }
    const colSet = new Set(columns.map((c) => c.name));
    const selectCols = ["started_at", "completed_at", "payload_json"];
    if (colSet.has("model")) selectCols.push("model");
    if (colSet.has("provider_instance_id")) selectCols.push("provider_instance_id");

    const startIsoBound = new Date(turnsStartMs).toISOString().replace(/\.000Z$/u, "");
    const endIsoBound = new Date(endMs).toISOString();

    const rows = db
      .query<
        {
          started_at: string | null;
          completed_at: string | null;
          payload_json: string | null;
          model?: string | null;
          provider_instance_id?: string | null;
        },
        [string, string, string]
      >(
        `SELECT ${selectCols.join(", ")}
         FROM orchestration_v2_projection_subagents
         WHERE origin = 'app_owned'
           AND driver = 'remote'
           AND status = 'completed'
           AND started_at IS NOT NULL
           AND completed_at IS NOT NULL
           AND completed_at >= ?
           AND completed_at < ?
           AND json_extract(payload_json, '$.remoteChild.environmentId') = ?`,
      )
      .all(startIsoBound, endIsoBound, envId);

    const threads: string[] = [];
    const threadIndex = new Map<string, number>();
    const internThread = (threadId: string): number => {
      let idx = threadIndex.get(threadId);
      if (idx === undefined) {
        idx = threads.length;
        threads.push(threadId);
        threadIndex.set(threadId, idx);
      }
      return idx;
    };

    const models: WrappedModel[] = [];
    const modelIndex = new Map<string, number>();
    const internModel = (driver: string | null, slug: string | null): void => {
      if (!slug) return;
      const name = resolveWrappedModelName(slug, modelCatalog);
      if (!name || name.toLowerCase() === "unknown") return;
      const family = wrappedFamilyOf(driver, slug);
      const key = `${name}\0${family}`;
      if (!modelIndex.has(key)) {
        modelIndex.set(key, models.length);
        models.push({ name, family });
      }
    };

    const turnEntries: Array<{ threadId: string; startedAt: number; endedAt: number }> = [];
    const seenTurns = new Set<string>();

    for (const row of rows) {
      const startedAt = parseEpochMs(row.started_at);
      const endedAt = parseEpochMs(row.completed_at);
      if (startedAt === null || endedAt === null) continue;
      if (endedAt < turnsStartMs || endedAt >= endMs) continue;
      const duration = endedAt - startedAt;
      if (duration <= 0 || duration > maxTurnMs) continue;

      if (!row.payload_json) continue;
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        continue;
      }
      if (!isRecord(payload)) continue;
      const remoteChild = isRecord(payload.remoteChild) ? payload.remoteChild : null;
      if (!remoteChild || remoteChild.environmentId !== envId) continue;
      const threadId = nonEmptyString(remoteChild.threadId);
      if (!threadId) continue;

      const target = isRecord(payload.target) ? payload.target : null;
      const modelSel = isRecord(payload.modelSelection) ? payload.modelSelection : null;
      const driver =
        nonEmptyString(remoteChild.driver) ??
        nonEmptyString(remoteChild.providerInstanceId) ??
        nonEmptyString(target?.driver) ??
        nonEmptyString(target?.providerInstanceId) ??
        nonEmptyString(modelSel?.driver) ??
        nonEmptyString(modelSel?.instanceId) ??
        (nonEmptyString(row.provider_instance_id) !== "remote" ? nonEmptyString(row.provider_instance_id) : null);
      const modelSlug =
        nonEmptyString(remoteChild.model) ??
        nonEmptyString(target?.model) ??
        nonEmptyString(modelSel?.model) ??
        nonEmptyString(payload.model) ??
        nonEmptyString(row.model);
      internModel(driver, modelSlug);

      const turnKey = `${threadId}\0${startedAt}\0${endedAt}`;
      if (!seenTurns.has(turnKey)) {
        seenTurns.add(turnKey);
        turnEntries.push({ threadId, startedAt, endedAt });
      }
    }

    turnEntries.sort(
      (a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt || a.threadId.localeCompare(b.threadId),
    );
    const turns: Array<[number, number, number]> = turnEntries.map((entry) => [
      internThread(entry.threadId),
      entry.startedAt,
      entry.endedAt,
    ]);

    return {
      threads,
      models,
      prompts: [],
      settled: [],
      turns,
      tasks: [],
    };
  } finally {
    db.close();
  }
}

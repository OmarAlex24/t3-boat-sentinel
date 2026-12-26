import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * T3 Code usage harvesting and merging.
 *
 * The summary RPC is already grouped, so it cannot be rebucketed into the Usage panel's rolling
 * 24-hour window. The hub therefore persists T3's scan cache (individual timestamped usage records)
 * plus the model-rate document, and aggregates those records for the exact window a client asks for.
 */

export const USAGE_CONTRACT_VERSION = 6;
const SCAN_CACHE_VERSIONS = [21, 20, 19, 18, 17, 16, 15];
/** Since v20, T3 saves recently changed files in `<cache>.changes` until it rewrites the base. */
const SCAN_CACHE_CHANGES_SINCE_VERSION = 20;
export const USAGE_MODEL_RATES_FILE_NAME = "usage-model-rates.json";
export const USAGE_OPENCODE_CACHE_FILE_NAME = "usage-opencode-cache-v1.json";
export const USAGE_CURSOR_CACHE_FILE_NAME = "usage-cursor-account-cache-v2.json";
export const USAGE_ANTIGRAVITY_CACHE_FILE_NAME = "usage-antigravity-cache-v1.json";
export const USAGE_HOST_ID_PATH = "/home/user/.t3/usage-host-id";
export const VM_USAGE_SCAN_CACHE_PATHS = SCAN_CACHE_VERSIONS.map(version => {
  const base = `/home/user/.t3/userdata/usage-scan-cache-v${version}.json`;
  return { base, changes: version >= SCAN_CACHE_CHANGES_SINCE_VERSION ? `${base}.changes` : null };
});
export const VM_USAGE_MODEL_RATES_PATH = `/home/user/.t3/userdata/${USAGE_MODEL_RATES_FILE_NAME}`;
export const VM_USAGE_OPENCODE_CACHE_PATH = `/home/user/.t3/userdata/${USAGE_OPENCODE_CACHE_FILE_NAME}`;
export const VM_USAGE_CURSOR_CACHE_PATH = `/home/user/.t3/userdata/${USAGE_CURSOR_CACHE_FILE_NAME}`;
export const VM_USAGE_ANTIGRAVITY_CACHE_PATH = `/home/user/.t3/userdata/${USAGE_ANTIGRAVITY_CACHE_FILE_NAME}`;
export const USAGE_RATES_SOURCE =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

export type UsageProviderKind = string;
export type UsageSpeed = "standard" | "fast" | "ultrafast";
export type UsageCostSource = "providerReported" | "modelPriced" | "unpriced";

export interface UsageTokenTotals {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

export interface UsageCategoryCost {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface UsageBucket {
  day: string;
  hourStart?: string;
  provider: UsageProviderKind;
  model: string;
  sourcePath?: string;
  totals: UsageTokenTotals;
  costUsd: number;
  cacheSavingsUsd: number;
  categoryCostUsd?: UsageCategoryCost;
  fastCostUsd?: number;
  ultrafastCostUsd?: number;
  speedPremiumUsd?: number;
  costSource: UsageCostSource;
  records: number;
  unpricedRecords: number;
  unpricedTokens?: number;
  sessions: number;
}

export interface UsageSource {
  fingerprint: {
    hostId: string;
    provider: UsageProviderKind;
    resolvedHomePath: string;
    volumeId: string;
    physicalSourceId?: string;
  };
  status: "ok" | "missing" | "partial" | "failed";
  scannedFiles: number;
  skippedFiles: number;
  malformedRecords: number;
  distinctSessions: number;
  message: string | null;
  refreshing?: true;
}

export interface UsagePricing {
  status: "fresh" | "cached" | "unavailable";
  source: string;
  fetchedAt: string | null;
  knownModels: number;
}

export interface UsageModelSelector {
  provider?: string;
  model: string;
}

export interface UsageModelFilter {
  include?: UsageModelSelector[];
  exclude?: UsageModelSelector[];
}

export interface UsageSummaryInput {
  sinceDay: string;
  untilDay: string;
  timeZone: string;
  resolution?: "day" | "hour";
  sinceTime?: string;
  untilTime?: string;
  awaitRefresh?: boolean;
  provisional?: boolean;
  maxStaleMs?: number;
  modelFilter?: UsageModelFilter;
  ifRevision?: string;
}

export interface UsageAccessRequest {
  instanceId: string;
  driver: string;
  provider: UsageProviderKind;
  paths: string[];
}

export interface UsageSummary {
  contractVersion: number;
  readAt: string;
  timeZone: string;
  sinceDay: string;
  untilDay: string;
  buckets: UsageBucket[];
  sources: UsageSource[];
  pricing: UsagePricing;
  scanDurationMs: number;
  modelFilter?: UsageModelFilter;
  accessRequests?: UsageAccessRequest[];
  revision?: string;
  notModified?: true;
}

export interface UsageRecord {
  provider: UsageProviderKind;
  timestampMs: number;
  model: string;
  rateModel?: string;
  sessionId: string;
  totals: UsageTokenTotals;
  cacheCreation1hTokens?: number;
  reportedCostUsd: number | null;
  speed: UsageSpeed;
  modelCalls?: number;
  unresolvedServiceTierTurnId?: string;
  dedupeKey: string | null;
}

export interface UsageScanFile {
  path: string;
  provider: UsageProviderKind;
  records: UsageRecord[];
  malformedRecords: number[];
}

export interface UsageScanSource {
  provider: UsageProviderKind;
  dir: string;
  volumeId: string;
  hostId?: string;
}

export interface UsageScanData {
  files: UsageScanFile[];
  sources: UsageScanSource[];
}

export interface UsageHarvest {
  version: 1;
  /** Main-agent counters recovered from a saved thread when the VM scan was missing. */
  fromTurns?: boolean;
  sandboxId: string;
  harvestedAt: string;
  hostId: string | null;
  scan: UsageScanData | null;
  rates: { fetchedAtMs: number; document: unknown } | null;
  /** Broad UTC daily summary returned by the scan that populated the cache; a fallback when no cache survived. */
  summary: UsageSummary | null;
  pricing: UsagePricing | null;
}

export function hasUsageRecords(item: Pick<UsageHarvest, "summary" | "scan">): boolean {
  return Boolean(item.summary?.buckets.length || item.scan?.files.some(file => file.records.length));
}

const SPEEDS: readonly UsageSpeed[] = ["standard", "fast", "ultrafast"];
const USAGE_PROVIDER_KINDS = new Set(["claude", "codex", "grok", "cursor", "opencode", "antigravity", "pi", "muse"]);
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * HOUR_MS;
const MAX_DATE_MS = 8_640_000_000_000_000;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegativeNumber(value: unknown): number | null {
  const n = finiteNumber(value);
  return n !== null && n >= 0 ? n : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Older payloads may also be present in a cache migrated by T3. */
export function decodeUsageScanCache(document: unknown): UsageScanData | null {
  if (typeof document !== "object" || document === null) return null;
  const root = document as {
    version?: unknown;
    models?: unknown;
    sessions?: unknown;
    files?: unknown;
    sources?: unknown;
  };
  const version = root.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 4 || version > SCAN_CACHE_VERSIONS[0]) return null;
  if (!Array.isArray(root.models) || !root.models.every((v) => typeof v === "string")) return null;
  if (!Array.isArray(root.sessions) || !root.sessions.every((v) => typeof v === "string")) return null;
  if (typeof root.files !== "object" || root.files === null) return null;
  const models = root.models as string[];
  const sessions = root.sessions as string[];

  const decodeRows = (rows: unknown, provider: string): UsageRecord[] | null => {
    if (!Array.isArray(rows)) return null;
    const out: UsageRecord[] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 11) return null;
      const timestampMs = row[0];
      const model = typeof row[1] === "number" ? models[row[1]] : undefined;
      const sessionId = typeof row[2] === "number" ? (sessions[row[2]] ?? "") : "";
      const uncachedInputTokens = nonNegativeNumber(row[3]);
      const cachedInputTokens = nonNegativeNumber(row[4]);
      const cacheCreationTokens = nonNegativeNumber(row[5]);
      const outputTokens = nonNegativeNumber(row[6]);
      const reasoningTokens = nonNegativeNumber(row[7]);
      const speed = typeof row[10] === "number" ? SPEEDS[row[10]] : undefined;
      const rateModel = typeof row[11] === "number" ? models[row[11]] : undefined;
      if (
        typeof timestampMs !== "number" ||
        !Number.isFinite(timestampMs) ||
        !model ||
        uncachedInputTokens === null ||
        cachedInputTokens === null ||
        cacheCreationTokens === null ||
        outputTokens === null ||
        reasoningTokens === null ||
        !speed
      ) {
        return null;
      }
      // Claude's local placeholder messages are unbilled and are not usage records.
      if (provider === "claude" && model === "<synthetic>") continue;
      const record: UsageRecord = {
        provider,
        timestampMs,
        model,
        sessionId,
        totals: {
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          reasoningTokens,
        },
        reportedCostUsd: typeof row[9] === "number" && Number.isFinite(row[9]) ? row[9] : null,
        speed,
        dedupeKey:
          typeof row[8] !== "string"
            ? null
            : provider === "grok" && version < 17 && row[8].endsWith(`:${model}`) && !row[8].endsWith(`:${timestampMs}:${model}`)
              ? `${row[8].slice(0, -model.length)}${timestampMs}:${model}`
              : row[8],
      };
      if (rateModel !== undefined) record.rateModel = rateModel;
      if (version >= 7 && typeof row[12] === "string") record.unresolvedServiceTierTurnId = row[12];
      const cache1h = nonNegativeNumber(row[13]);
      if (cache1h !== null && cache1h > 0) record.cacheCreation1hTokens = cache1h;
      const modelCalls = nonNegativeNumber(row[14]);
      if (modelCalls !== null && modelCalls > 1) record.modelCalls = Math.trunc(modelCalls);
      out.push(record);
    }
    return out;
  };

  const files: UsageScanFile[] = [];
  for (const [path, raw] of Object.entries(root.files as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as { p?: unknown; r?: unknown; t?: unknown; mt?: unknown; mr?: unknown };
    const provider = text(entry.p);
    if (!provider || !USAGE_PROVIDER_KINDS.has(provider)) continue;
    const records = decodeRows(entry.r, provider);
    const tailRecords = decodeRows(entry.t, provider);
    if (!records || !tailRecords) continue;
    let malformedRecords: number[] = [];
    if (Array.isArray(entry.mt)) {
      malformedRecords = entry.mt.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    } else {
      const count = typeof entry.mr === "number" && Number.isSafeInteger(entry.mr) ? entry.mr : 0;
      malformedRecords = count > 0 ? [Number.POSITIVE_INFINITY] : [];
    }
    files.push({ path, provider, records: [...records, ...tailRecords], malformedRecords });
  }

  const sources: UsageScanSource[] = [];
  if (typeof root.sources === "object" && root.sources !== null) {
    for (const [key, raw] of Object.entries(root.sources as Record<string, unknown>)) {
      if (typeof raw !== "object" || raw === null) continue;
      const value = raw as { dir?: unknown; volumeId?: unknown };
      const dir = text(value.dir);
      if (!dir) continue;
      const provider = key.split("\0")[0] || "";
      if (!USAGE_PROVIDER_KINDS.has(provider)) continue;
      sources.push({
        provider,
        dir,
        volumeId: typeof value.volumeId === "string" ? value.volumeId : "",
      });
    }
  }
  return { files, sources };
}

/**
 * Applies T3's `.changes` file, which replaces whole files of the base it was written against.
 * Each document has its own model and session tables. Changes for another base are out of date.
 */
export function decodeUsageScanCacheWithChanges(base: unknown, changes: unknown): UsageScanData | null {
  const decoded = decodeUsageScanCache(base);
  if (!decoded) return null;
  const baseId = (base as { baseId?: unknown }).baseId;
  const patch = decodeUsageScanCache(changes);
  if (!patch || typeof baseId !== "string" || (changes as { baseId?: unknown }).baseId !== baseId) return decoded;
  const replaced = new Set(patch.files.map(file => file.path));
  const merged = mergeUsageScanData([decoded, patch])!;
  return { ...merged, files: [...decoded.files.filter(file => !replaced.has(file.path)), ...patch.files] };
}

/** A fallback for pre-harvest VMs. Context size is not usage and input already includes cache. */
export function usageFromProjections(sandboxId: string, projections: Array<Record<string, unknown> | null>): UsageHarvest | null {
  const files = new Map<string, UsageScanFile>();
  const seen = new Set<string>();
  for (const projection of projections) {
    if (!Array.isArray(projection?.providerThreads) || !Array.isArray(projection.providerTurns)) continue;
    const providers = new Map<string, string>();
    for (const thread of projection.providerThreads) {
      if (!text(thread?.id)) continue;
      const driver = thread.driver ?? thread.providerInstanceId;
      const provider = driver === "claudeAgent" ? "claude" : driver;
      if (USAGE_PROVIDER_KINDS.has(provider)) providers.set(thread.id, provider);
    }
    for (const turn of projection.providerTurns) {
      const u = turn?.turnTokenUsage;
      if (u?.usageStatus !== "complete" || u.usageScope !== "main_agent" || u.localCommand) continue;
      const provider = providers.get(turn.providerThreadId);
      const timestampMs = Date.parse(turn.completedAt);
      if (!provider || !Number.isFinite(timestampMs) || !text(turn.id) || seen.has(turn.id)) continue;
      const { inputTokens, outputTokens, cachedInputTokens = 0, cacheCreationTokens = 0, reasoningTokens = 0 } = u;
      if (![inputTokens, outputTokens, cachedInputTokens, cacheCreationTokens, reasoningTokens]
        .every(n => Number.isSafeInteger(n) && n >= 0)) continue;
      const uncachedInputTokens = inputTokens - cachedInputTokens - cacheCreationTokens;
      if (uncachedInputTokens < 0 || reasoningTokens > outputTokens || inputTokens + outputTokens === 0) continue;
      seen.add(turn.id);
      const model = Array.isArray(u.models) && u.models.length === 1 ? text(u.models[0]) :
        u.models?.length ? null : text(turn.model);
      const path = `/turns/${provider}/usage`;
      let file = files.get(provider);
      if (!file) {
        file = { path, provider, records: [], malformedRecords: [] };
        files.set(provider, file);
      }
      file.records.push({
        provider, timestampMs, model: model ?? "unknown", sessionId: turn.providerThreadId,
        totals: { uncachedInputTokens, cachedInputTokens, cacheCreationTokens, outputTokens, reasoningTokens },
        speed: "standard", reportedCostUsd: null, dedupeKey: turn.id,
      });
    }
  }
  if (!files.size) return null;
  return {
    version: 1, sandboxId, fromTurns: true, harvestedAt: new Date().toISOString(), hostId: null,
    scan: {
      files: [...files.values()],
      sources: [...files.keys()].map(provider => ({ provider, dir: `/turns/${provider}`, volumeId: "" })),
    },
    rates: null, pricing: null, summary: null,
  };
}

function parentDir(filePath: string): string {
  const index = filePath.lastIndexOf("/");
  return index <= 0 ? "/" : filePath.slice(0, index);
}

export function mergeUsageScanData(parts: Array<UsageScanData | null>): UsageScanData | null {
  const present = parts.filter((part): part is UsageScanData => part !== null);
  if (present.length === 0) return null;
  const sources = new Map<string, UsageScanSource>();
  for (const part of present) {
    for (const source of part.sources) {
      const key = `${source.provider}\0${source.dir}`;
      const existing = sources.get(key);
      sources.set(key, existing === undefined ? source : { ...source, volumeId: source.volumeId || existing.volumeId });
    }
  }
  return { files: present.flatMap((part) => part.files), sources: [...sources.values()] };
}

/** Decodes OpenCode's timestamped usage database cache (version 1). */
export function decodeOpenCodeUsageCache(document: unknown): UsageScanData | null {
  if (typeof document !== "object" || document === null) return null;
  const root = document as { version?: unknown; strings?: unknown; databases?: unknown };
  if (root.version !== 1 || !Array.isArray(root.strings) || !root.strings.every((v) => typeof v === "string")) return null;
  if (typeof root.databases !== "object" || root.databases === null) return null;
  const strings = root.strings as string[];
  const stringAt = (index: unknown) => (typeof index === "number" ? strings[index] : undefined);
  const files: UsageScanFile[] = [];
  const sources = new Map<string, UsageScanSource>();
  for (const [dbPath, raw] of Object.entries(root.databases as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const rows = (raw as { r?: unknown }).r;
    if (!Array.isArray(rows)) continue;
    const records: UsageRecord[] = [];
    let valid = true;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 11) {
        valid = false;
        break;
      }
      const model = stringAt(row[1]);
      const rateModel = row[2] === null ? undefined : stringAt(row[2]);
      const sessionId = stringAt(row[3]);
      const totals = {
        uncachedInputTokens: nonNegativeNumber(row[4]),
        cachedInputTokens: nonNegativeNumber(row[5]),
        cacheCreationTokens: nonNegativeNumber(row[6]),
        outputTokens: nonNegativeNumber(row[7]),
        reasoningTokens: nonNegativeNumber(row[8]),
      };
      if (
        typeof row[0] !== "number" ||
        !Number.isFinite(row[0]) ||
        model === undefined ||
        (row[2] !== null && rateModel === undefined) ||
        sessionId === undefined ||
        totals.uncachedInputTokens === null ||
        totals.cachedInputTokens === null ||
        totals.cacheCreationTokens === null ||
        totals.outputTokens === null ||
        totals.reasoningTokens === null ||
        (row[9] !== null && (typeof row[9] !== "number" || !Number.isFinite(row[9]))) ||
        (row[10] !== null && typeof row[10] !== "string")
      ) {
        valid = false;
        break;
      }
      records.push({
        provider: "opencode",
        timestampMs: row[0],
        model,
        ...(rateModel === undefined ? {} : { rateModel }),
        sessionId,
        totals: {
          uncachedInputTokens: totals.uncachedInputTokens,
          cachedInputTokens: totals.cachedInputTokens,
          cacheCreationTokens: totals.cacheCreationTokens,
          outputTokens: totals.outputTokens,
          reasoningTokens: totals.reasoningTokens,
        },
        reportedCostUsd: typeof row[9] === "number" ? row[9] : null,
        speed: "standard",
        dedupeKey: typeof row[10] === "string" ? row[10] : null,
      });
    }
    if (!valid) continue;
    files.push({ path: dbPath, provider: "opencode", records, malformedRecords: [] });
    const dir = parentDir(dbPath);
    sources.set(dir, { provider: "opencode", dir, volumeId: "" });
  }
  return { files, sources: [...sources.values()] };
}

/** Decodes Cursor's account usage cache (version 2) into the same synthetic sources T3 scans. */
export function decodeCursorUsageCache(document: unknown): UsageScanData | null {
  if (typeof document !== "object" || document === null) return null;
  const root = document as { version?: unknown; strings?: unknown; accounts?: unknown };
  if (root.version !== 2 || !Array.isArray(root.strings) || !root.strings.every((v) => typeof v === "string")) return null;
  if (typeof root.accounts !== "object" || root.accounts === null) return null;
  const strings = root.strings as string[];
  const stringAt = (index: unknown) => (typeof index === "number" ? strings[index] : undefined);
  const byAccount = new Map<string, { fetchedAtMs: number; file: UsageScanFile; source: UsageScanSource }>();
  for (const raw of Object.values(root.accounts as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const account = raw as { accountKey?: unknown; records?: unknown; fetchedAtMs?: unknown };
    if (typeof account.accountKey !== "string" || !Array.isArray(account.records)) continue;
    const records: UsageRecord[] = [];
    let valid = true;
    for (const row of account.records) {
      if (!Array.isArray(row) || row.length !== 9) {
        valid = false;
        break;
      }
      const model = stringAt(row[1]);
      const sessionId = stringAt(row[2]);
      const uncachedInputTokens = nonNegativeNumber(row[3]);
      const cachedInputTokens = nonNegativeNumber(row[4]);
      const cacheCreationTokens = nonNegativeNumber(row[5]);
      const outputTokens = nonNegativeNumber(row[6]);
      if (
        typeof row[0] !== "number" ||
        !Number.isFinite(row[0]) ||
        model === undefined ||
        sessionId === undefined ||
        uncachedInputTokens === null ||
        cachedInputTokens === null ||
        cacheCreationTokens === null ||
        outputTokens === null ||
        (row[7] !== null && (typeof row[7] !== "number" || !Number.isFinite(row[7]))) ||
        (row[8] !== null && typeof row[8] !== "string")
      ) {
        valid = false;
        break;
      }
      const rateModel = providerRateModel("cursor", model);
      records.push({
        provider: "cursor",
        timestampMs: row[0],
        model,
        ...(rateModel === undefined || rateModel === model ? {} : { rateModel }),
        sessionId,
        totals: {
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          reasoningTokens: 0,
        },
        reportedCostUsd: typeof row[7] === "number" ? row[7] : null,
        speed: "standard",
        dedupeKey: typeof row[8] === "string" ? row[8] : null,
      });
    }
    if (!valid) continue;
    const source = `cursor-account:${account.accountKey}`;
    const fetchedAtMs = typeof account.fetchedAtMs === "number" && Number.isFinite(account.fetchedAtMs) ? account.fetchedAtMs : 0;
    const existing = byAccount.get(source);
    if (existing !== undefined && existing.fetchedAtMs >= fetchedAtMs) continue;
    byAccount.set(source, {
      fetchedAtMs,
      file: { path: source, provider: "cursor", records, malformedRecords: [] },
      source: { provider: "cursor", dir: source, volumeId: account.accountKey, hostId: "cursor.com" },
    });
  }
  const merged = [...byAccount.values()];
  return { files: merged.map((entry) => entry.file), sources: merged.map((entry) => entry.source) };
}

// Offline fallback for records without names. New names are learned from the scanned metadata.
const ANTIGRAVITY_MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1427: "gemini-4-carbon",
  1437: "gemini-4-carbon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1527: "gemini-4-hydrogen",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1537: "gemini-pro-orchestrator-neon",
  1667: "gemini-pro-orchestrator",
  1669: "gemini-4-hydrogen-orchestrator",
  1681: "gemini-pro-orchestrator-argon",
};

interface AntigravityUsageCandidate {
  record: UsageRecord;
  modelId: number;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

function rememberAntigravityModel(models: Map<number, string | null>, id: number, model: string | null): void {
  const previous = models.get(id);
  if (previous === undefined) {
    models.set(id, model);
    return;
  }
  if (
    previous !== model &&
    (previous === null ||
      model === null ||
      providerRateModel("antigravity", previous) !== providerRateModel("antigravity", model))
  ) {
    models.set(id, null);
  }
}

/**
 * Decodes Antigravity's database cache and resolves the duplicate candidate rows T3 keeps for
 * one generation across SQLite databases. T3 uses the best model/timestamp evidence and the
 * maximum token channels, while the earliest database copy remains the session/identity owner.
 */
export function decodeAntigravityUsageCache(document: unknown): UsageScanData | null {
  if (typeof document !== "object" || document === null) return null;
  const root = document as { version?: unknown; strings?: unknown; databases?: unknown };
  if (
    root.version !== 1 ||
    !Array.isArray(root.strings) ||
    !root.strings.every((value): value is string => typeof value === "string") ||
    typeof root.databases !== "object" ||
    root.databases === null
  ) {
    return null;
  }
  const strings = root.strings;
  const stringAt = (index: unknown): string | undefined => (typeof index === "number" ? strings[index] : undefined);
  const pending: Array<{ path: string; candidates: AntigravityUsageCandidate[]; modelRows: Array<[number, string | null]> }> = [];

  for (const [canonical, raw] of Object.entries(root.databases as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as { f?: unknown; n?: unknown; m?: unknown; c?: unknown };
    if (typeof entry.f !== "string" || entry.n === true) continue;
    if (!Array.isArray(entry.m) || !Array.isArray(entry.c)) continue;
    const modelRows: Array<[number, string | null]> = [];
    const candidates: AntigravityUsageCandidate[] = [];
    let valid = true;
    for (const row of entry.m) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "number" || !Number.isSafeInteger(row[0]) || row[0] < 0) {
        valid = false;
        break;
      }
      const value = row[1] === null ? null : stringAt(row[1]);
      if (row[1] !== null && value === undefined) {
        valid = false;
        break;
      }
      modelRows.push([row[0], value ?? null]);
    }
    if (!valid) continue;
    for (const row of entry.c) {
      if (!Array.isArray(row) || row.length !== 13) {
        valid = false;
        break;
      }
      const [
        timestampMs,
        modelIndex,
        sessionIndex,
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        dedupeKey,
        modelId,
        modelQuality,
        timestampQuality,
        keys,
      ] = row as readonly unknown[];
      const model = stringAt(modelIndex);
      const sessionId = stringAt(sessionIndex);
      const isNonNegativeInt = (value: unknown): value is number =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
      if (
        typeof timestampMs !== "number" ||
        !Number.isFinite(timestampMs) ||
        model === undefined ||
        sessionId === undefined ||
        !isNonNegativeInt(uncachedInputTokens) ||
        !isNonNegativeInt(cachedInputTokens) ||
        !isNonNegativeInt(cacheCreationTokens) ||
        !isNonNegativeInt(outputTokens) ||
        !isNonNegativeInt(reasoningTokens) ||
        (dedupeKey !== null && typeof dedupeKey !== "string") ||
        !isNonNegativeInt(modelId) ||
        !isNonNegativeInt(modelQuality) ||
        !isNonNegativeInt(timestampQuality) ||
        !Array.isArray(keys) ||
        !keys.every((key): key is string => typeof key === "string")
      ) {
        valid = false;
        break;
      }
      candidates.push({
        record: {
          provider: "antigravity",
          sessionId,
          timestampMs,
          model,
          totals: {
            uncachedInputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            reasoningTokens,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey,
        },
        modelId,
        modelQuality,
        keys,
        timestampQuality,
      });
    }
    if (!valid) continue;
    pending.push({ path: canonical, candidates, modelRows });
  }
  if (pending.length === 0) return null;

  const models = new Map<number, string | null>();
  for (const { modelRows } of pending) {
    for (const [id, model] of modelRows) rememberAntigravityModel(models, id, model);
  }
  const files: UsageScanFile[] = pending.map(({ path }) => ({ path, provider: "antigravity", records: [], malformedRecords: [] }));
  type Group = AntigravityUsageCandidate & { parent: number; size: number; owner: number; fileIndex: number };
  const groups: Group[] = [];
  const identities = new Map<string, number>();
  const find = (index: number): number => {
    let rootIndex = index;
    while (groups[rootIndex]!.parent !== rootIndex) rootIndex = groups[rootIndex]!.parent;
    while (index !== rootIndex) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = rootIndex;
      index = parent;
    }
    return rootIndex;
  };
  const mergeGroups = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const bestModel =
      source.modelQuality === target.modelQuality ? first : source.modelQuality > target.modelQuality ? source : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality && source.record.timestampMs < target.record.timestampMs)
        ? source
        : target;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...first.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.timestampQuality = bestTime.timestampQuality;
    target.modelQuality = bestModel.modelQuality;
    target.owner = first.owner;
    target.fileIndex = first.fileIndex;
    target.size += source.size;
    source.parent = a;
    return a;
  };
  const append = (candidate: AntigravityUsageCandidate, fileIndex: number): void => {
    const index = groups.length;
    groups.push({ ...candidate, parent: index, size: 1, owner: index, fileIndex });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) mergeGroups(index, existing);
      identities.set(key, index);
    }
  };
  for (const [fileIndex, database] of pending.entries()) {
    for (const candidate of database.candidates) {
      const learned = models.get(candidate.modelId);
      const fallback = learned === null ? undefined : ANTIGRAVITY_MODEL_IDS[candidate.modelId];
      const model =
        (candidate.modelQuality === 4 ? candidate.record.model : "") ||
        learned ||
        fallback ||
        candidate.record.model ||
        (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : "antigravity-unknown");
      append(
        {
          ...candidate,
          record: { ...candidate.record, model },
          modelQuality: candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
        },
        fileIndex,
      );
    }
  }
  for (const [index, group] of groups.entries()) {
    if (group.parent !== index) continue;
    const rateModel = providerRateModel("antigravity", group.record.model);
    files[group.fileIndex]!.records.push(
      rateModel === undefined || rateModel === group.record.model ? group.record : { ...group.record, rateModel },
    );
  }

  const sources = new Map<string, UsageScanSource>();
  for (const file of files) {
    const dir = parentDir(file.path);
    if (!sources.has(dir)) sources.set(dir, { provider: "antigravity", dir, volumeId: "" });
  }
  return { files, sources: [...sources.values()] };
}

function usageDay(provider: string, timestampMs: number): string {
  return provider + "\0" + Math.floor(timestampMs / DAY_MS);
}

function scanDays(scan: UsageScanData | null): Set<string> {
  const days = new Set<string>();
  for (const file of scan?.files ?? []) {
    for (const r of file.records) days.add(usageDay(r.provider, r.timestampMs));
  }
  return days;
}

// T3 returns cumulative files. An interrupted download, rotation or a partial scan can
// omit previous events. Match repeated unkeyed calls by occurrence within the same file.
function retainUsageRecords(previous: UsageScanData | null, next: UsageScanData | null): UsageScanData | null {
  if (!previous || !next) return next ?? previous;
  const files = new Map<string, UsageScanFile>();
  const combined = mergeUsageScanData([previous, next])!;
  for (const file of combined.files) {
    const key = file.provider + "\0" + file.path;
    const old = files.get(key);
    if (!old?.records.length) {
      files.set(key, file);
      continue;
    }
    const id = (r: UsageRecord) => r.dedupeKey ?? JSON.stringify([r.sessionId, r.timestampMs, r.model]);
    const counts = new Map<string, number>();
    for (const r of file.records) counts.set(id(r), (counts.get(id(r)) ?? 0) + 1);
    const retained = old.records.filter(r => {
      const k = id(r);
      const remaining = counts.get(k) ?? 0;
      if (!remaining) return true;
      counts.set(k, remaining - 1);
      return false;
    });
    files.set(key, { ...file, records: [...file.records, ...retained] });
  }
  // Recovered turn counters and native events use different ids. Never sum both for
  // the same provider and UTC day. Keep old days when a VM returns only recent files.
  const native = [...files.values()].filter(f => !f.path.startsWith("/turns/"));
  if (native.length !== files.size) {
    const days = scanDays({ files: native, sources: [] });
    for (const [key, file] of files) {
      if (!file.path.startsWith("/turns/")) continue;
      const records = file.records.filter(r => !days.has(usageDay(r.provider, r.timestampMs)));
      if (records.length) files.set(key, { ...file, records });
      else files.delete(key);
    }
    combined.sources = combined.sources.filter(s => !s.dir.startsWith("/turns/") || files.has(s.provider + "\0" + s.dir + "/usage"));
  }
  return { files: [...files.values()], sources: combined.sources };
}

// Compare reports for the same VM and window before namespacing. A complete live
// bucket supersedes its saved counterpart even when the provider corrected it down.
export function withSavedUsage(
  current: UsageSummary,
  saved: Pick<UsageSummary, "sources" | "buckets"> & { utcDaily?: UsageBucket[] },
): UsageSummary {
  const sourceKey = (s: UsageSource) => s.fingerprint.provider + "\0" + s.fingerprint.resolvedHomePath;
  const sources = new Map(saved.sources.map(s => [sourceKey(s), s]));
  const weak = new Set<string>();
  for (const s of current.sources) {
    const key = sourceKey(s);
    if (s.status !== "ok" || s.refreshing) weak.add(key);
    sources.set(key, s);
  }
  // A VM may omit sourcePath when a provider has just one home. The recovery
  // paths are synthetic, so never count them alongside the native home.
  const paths = new Map<string, string | null>();
  for (const s of sources.values()) {
    const { provider, resolvedHomePath: path } = s.fingerprint;
    if (path.startsWith("/turns/")) continue;
    paths.set(provider, paths.has(provider) ? null : path);
  }
  const source = (b: UsageBucket) => b.provider + "\0" + (b.sourcePath ?? paths.get(b.provider) ?? "");
  const period = (b: UsageBucket) => b.provider + "\0" + (b.hourStart ?? b.day);
  const key = (b: UsageBucket) => [period(b), b.model, source(b)].join("\0");
  // A UTC-only total can overlap two local days. A live reading for either
  // day must not be added to that total. Exact events are already rebucketed.
  const overlap = new Map<UsageBucket, string>();
  const previous = new Map(saved.buckets.map(b => [key(b), b]));
  if (current.timeZone !== "UTC" && saved.utcDaily?.length) {
    const localDay = makeDayFormatter(current.timeZone);
    for (const bucket of saved.utcDaily) {
      const start = Date.parse(bucket.day);
      const day = localDay(start) === bucket.day ? localDay(start + DAY_MS - 1) : localDay(start);
      if (!day || day === bucket.day) continue;
      const adjacent = key({ ...bucket, day });
      overlap.set(bucket, adjacent);
      if (!previous.has(adjacent)) previous.set(adjacent, bucket);
    }
  }
  const buckets = current.buckets.filter(b => {
    const prior = previous.get(key(b));
    return !prior || (!weak.has(source(b)) && b.records >= prior.records);
  });
  const covered = new Set(buckets.map(key));
  const native = new Set(buckets.map(period));
  for (const b of saved.buckets) {
    if (b.sourcePath?.startsWith("/turns/") ? native.has(period(b)) : covered.has(key(b))) continue;
    const adjacent = overlap.get(b);
    if (adjacent && covered.has(adjacent)) continue;
    buckets.push(b);
  }
  return { ...current, sources: [...sources.values()], buckets };
}

/** One atomic file per sandbox. Keep the last usable records through incomplete scans. */
export class UsageHarvestStore {
  private readonly dir: string;
  private readonly loaded = new Map<string, UsageHarvest | null>();
  private sharedRates: UsageHarvest["rates"] | undefined;

  constructor(stateDir: string) {
    this.dir = join(stateDir, "hub-usage");
  }

  private file(sandboxId: string): string {
    return join(this.dir, `${encodeURIComponent(sandboxId)}.json`);
  }

  private ratesFile(): string {
    return join(this.dir, "rates", "usage-model-rates.json");
  }

  /** The LiteLLM document prices all history at its current rates in T3, so keep one freshest copy. */
  saveRates(rates: NonNullable<UsageHarvest["rates"]>): void {
    const existing = this.loadRates();
    if (existing !== null && existing.fetchedAtMs >= rates.fetchedAtMs) return;
    mkdirSync(join(this.dir, "rates"), { recursive: true, mode: 0o700 });
    const file = this.ratesFile();
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(rates), { mode: 0o600 });
    renameSync(tmp, file);
    this.sharedRates = rates;
  }

  loadRates(): UsageHarvest["rates"] {
    if (this.sharedRates !== undefined) return this.sharedRates;
    const file = this.ratesFile();
    let rates: UsageHarvest["rates"] = null;
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as UsageHarvest["rates"];
        if (
          raw &&
          typeof raw.fetchedAtMs === "number" &&
          typeof raw.document === "object" &&
          raw.document !== null
        ) {
          rates = raw;
        }
      } catch {
        rates = null;
      }
    }
    this.sharedRates = rates;
    return rates;
  }

  private readonly mixed = new WeakMap<UsageHarvest, boolean>();

  source(sandboxId: string) {
    const saved = this.load(sandboxId);
    if (!saved) return "missing";
    if (!hasUsageRecords(saved)) return "empty";
    if (saved.fromTurns) return "turns";
    if (!saved.scan?.files.some(f => f.records.length)) return "daily";
    if (!saved.summary?.buckets.length) return "scan";
    // The dashboard polls frequently. Inspect each immutable capture just once.
    if (!this.mixed.has(saved)) this.mixed.set(saved, dailyCoverage(saved.scan, saved.summary, new Map()).buckets.length > 0);
    return this.mixed.get(saved) ? "mixed" : "scan";
  }

  save(harvest: UsageHarvest): boolean {
    const previous = this.load(harvest.sandboxId);
    if (previous && hasUsageRecords(previous)) {
      if (!hasUsageRecords(harvest)) return false;
      const scan = retainUsageRecords(previous.scan, harvest.scan);
      harvest = {
        ...harvest,
        scan,
        fromTurns: scan?.files.some(file => file.path.startsWith("/turns/")) || undefined,
        hostId: harvest.hostId ?? previous.hostId,
        pricing: harvest.pricing ?? previous.pricing,
        rates: harvest.rates ?? (this.loadRates() ? null : previous.rates),
        summary: harvest.summary && previous.summary ? withSavedUsage(harvest.summary, previous.summary) : harvest.summary ?? previous.summary,
      };
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.file(harvest.sandboxId);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(harvest), { mode: 0o600 });
    renameSync(tmp, file);
    this.loaded.set(harvest.sandboxId, harvest);
    return true;
  }

  load(sandboxId: string): UsageHarvest | null {
    if (this.loaded.has(sandboxId)) return this.loaded.get(sandboxId) ?? null;
    const file = this.file(sandboxId);
    let harvest: UsageHarvest | null = null;
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as UsageHarvest;
        if (raw && raw.version === 1 && raw.sandboxId === sandboxId) harvest = raw;
      } catch {
        harvest = null;
      }
    }
    this.loaded.set(sandboxId, harvest);
    return harvest;
  }

  list(): UsageHarvest[] {
    if (!existsSync(this.dir)) return [];
    const out: UsageHarvest[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      let sandboxId: string;
      try {
        sandboxId = decodeURIComponent(name.slice(0, -".json".length));
      } catch {
        continue;
      }
      const harvest = this.load(sandboxId);
      if (harvest) out.push(harvest);
    }
    return out.sort((a, b) => a.sandboxId.localeCompare(b.sandboxId));
  }
}

interface TokenRates {
  inputCostPerToken: number;
  outputCostPerToken: number;
  cacheReadCostPerToken: number;
  cacheCreationCostPerToken: number;
  cacheCreation1hCostPerToken: number;
}

interface SpeedRates extends TokenRates {
  fast: TokenRates | null;
  ultrafast: TokenRates | null;
}

interface ContextTier {
  thresholdTokens: number;
  rate: SpeedRates;
}

interface ModelRate extends SpeedRates {
  contextTiers: ContextTier[];
}

export type RateTable = ReadonlyMap<string, ModelRate>;

function readTokenRates(
  entry: Readonly<Record<string, unknown>>,
  suffix: string,
  standard?: TokenRates,
  outputFallback?: number,
): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null;
  if (input === null || output === null) return null;
  const cacheRate = (
    name: string,
    field: "cacheReadCostPerToken" | "cacheCreationCostPerToken" | "cacheCreation1hCostPerToken",
    fallback = input,
  ) =>
    finiteNumber(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.inputCostPerToken > 0
      ? (standard[field] / standard.inputCostPerToken) * input
      : fallback);
  const cacheCreationCostPerToken = cacheRate("cache_creation_input_token_cost", "cacheCreationCostPerToken");
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken: cacheRate("cache_read_input_token_cost", "cacheReadCostPerToken"),
    cacheCreationCostPerToken,
    cacheCreation1hCostPerToken: cacheRate(
      "cache_creation_input_token_cost_above_1hr",
      "cacheCreation1hCostPerToken",
      cacheCreationCostPerToken,
    ),
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken: rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
    cacheCreation1hCostPerToken: rates.cacheCreation1hCostPerToken * multiple,
  };
}

function fastMultiplier(entry: Readonly<Record<string, unknown>>): number | null {
  const specific = entry.provider_specific_entry;
  if (typeof specific !== "object" || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>).fast);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: Readonly<Record<string, unknown>>, standard: TokenRates, suffix = ""): SpeedRates {
  const multiple = fastMultiplier(entry);
  return {
    ...standard,
    fast:
      multiple === null
        ? readTokenRates(entry, `${suffix}_priority`, standard)
        : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
  };
}

const CONTEXT_TIER_INPUT_KEY = /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;

function readContextTiers(entry: Readonly<Record<string, unknown>>, base: TokenRates): ContextTier[] {
  const thresholds = new Set<string>();
  for (const key of Object.keys(entry)) {
    const match = CONTEXT_TIER_INPUT_KEY.exec(key);
    if (match) thresholds.add(match[1]);
  }
  return [...thresholds]
    .map((threshold) => {
      const suffix = `_above_${threshold}k_tokens`;
      const standard = readTokenRates(entry, suffix, base, base.outputCostPerToken) ?? base;
      return { thresholdTokens: Number(threshold) * 1_000, rate: readSpeedRates(entry, standard, suffix) };
    })
    .toSorted((a, b) => b.thresholdTokens - a.thresholdTokens);
}

const FIRST_PARTY_PROVIDERS = new Set(["anthropic", "deepseek", "gemini", "meta", "mistral", "openai", "xai"]);

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

function bedrockBaseModelName(key: string): string {
  return key.startsWith("anthropic.") ? key.slice("anthropic.".length) : key;
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.inputCostPerToken === b.inputCostPerToken &&
    a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
    a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
    a.cacheCreation1hCostPerToken === b.cacheCreation1hCostPerToken
  );
}

function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const fast = a.fast ?? b.fast;
  const ultrafast = a.ultrafast ?? b.ultrafast;
  if (!sameTokenRates(a, b) || !sameTokenRates(fast, b.fast ?? fast) || !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)) {
    return null;
  }
  return { ...a, fast, ultrafast };
}

function mergeContextTiers(a: readonly ContextTier[], b: readonly ContextTier[]): ContextTier[] | null {
  if (a.length === 0) return [...b];
  if (b.length === 0) return [...a];
  if (a.length !== b.length) return null;
  const merged: ContextTier[] = [];
  for (const [index, tier] of a.entries()) {
    const other = b[index]!;
    const rate = mergeSpeedRates(tier.rate, other.rate);
    if (tier.thresholdTokens !== other.thresholdTokens || rate === null) return null;
    merged.push({ thresholdTokens: tier.thresholdTokens, rate });
  }
  return merged;
}

function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  const speeds = mergeSpeedRates(a, b);
  const contextTiers = mergeContextTiers(a.contextTiers, b.contextTiers);
  return speeds === null || contextTiers === null ? null : { ...speeds, contextTiers };
}

/** Parses the LiteLLM rate document cached by T3. */
const parsedRateTables = new WeakMap<object, RateTable>();

export function parseUsageRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;
  const cached = parsedRateTables.get(document);
  if (cached !== undefined) return cached;
  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const standard = readTokenRates(entry, "");
    if (standard === null) continue;
    const key = normalizeRateKey(name);
    if (!key) continue;
    table.set(key, { ...readSpeedRates(entry, standard), contextTiers: readContextTiers(entry, standard) });
  }

  const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>();
  for (const [key, rate] of table) {
    const slash = key.indexOf("/");
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);
    if (!alias || alias === key || table.has(alias)) continue;
    const firstParty = slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash));
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
    }
  }
  for (const [alias, { rate }] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }
  parsedRateTables.set(document, table);
  return table;
}

const UNPRICEABLE_MODELS = new Set(["<synthetic>", "synthetic", "opus", "sonnet", "haiku", "fable"]);

function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}

function lookupRate(table: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (!bareName || UNPRICEABLE_MODELS.has(bareName)) return null;
  return table.get(key) ?? null;
}

export function providerRateModel(provider: string, model: string): string | undefined {
  if (provider === "pi") return model.slice(model.indexOf("/") + 1);
  if (provider === "cursor") {
    const base = model.replace(/^cursor-/, "").replace(/(?:-thinking)?(?:-(?:none|minimal|low|medium|high|xhigh|max))?(?:-fast)?$/, "");
    return base.startsWith("grok-") ? `xai/${base}` : base;
  }
  if (provider === "antigravity") {
    const base = model.replace(/-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/, "");
    return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
      ? "gemini-3.5-flash"
      : model === "gemini-3.7-flash-safety-le"
        ? "gemini-3.7-flash"
        : model === "gemini-pro-orchestrator-neon"
          ? "gemini-4-neon"
          : model === "gemini-pro-orchestrator-argon" || model === "gemini-pro-orchestrator-g1-pro"
            ? "gemini-4-argon"
            : model === "gemini-pro-orchestrator"
              ? "gemini-4-carbon"
              : base === "gemini-3-flash"
                ? "gemini-3-flash-preview"
                : base;
  }
  return undefined;
}

function promptTokens(totals: UsageTokenTotals): number {
  return totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
}

function ratesAt(rate: ModelRate, speed: UsageSpeed, totals: UsageTokenTotals, modelCalls?: number): TokenRates {
  const prompt = promptTokens(totals) / Math.max(1, modelCalls ?? 1);
  const tier = rate.contextTiers.find((candidate) => prompt > candidate.thresholdTokens)?.rate;
  if (speed === "standard") return tier ?? rate;
  return tier?.[speed] ?? rate[speed] ?? tier ?? rate;
}

function recordRate(table: RateTable, record: UsageRecord): ModelRate | null {
  const rate = record.rateModel === undefined ? null : lookupRate(table, record.rateModel);
  return rate ?? lookupRate(table, record.model);
}

function costByCategory(record: UsageRecord, rates: TokenRates): UsageCategoryCost {
  const { totals } = record;
  const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, totals.cacheCreationTokens);
  return {
    input: totals.uncachedInputTokens * rates.inputCostPerToken,
    cacheRead: totals.cachedInputTokens * rates.cacheReadCostPerToken,
    cacheWrite:
      (totals.cacheCreationTokens - oneHour) * rates.cacheCreationCostPerToken +
      oneHour * rates.cacheCreation1hCostPerToken,
    output: totals.outputTokens * rates.outputCostPerToken,
  };
}

function sumCategories(cost: UsageCategoryCost): number {
  return cost.input + cost.cacheRead + cost.cacheWrite + cost.output;
}

export interface PricedUsage {
  costUsd: number;
  costSource: UsageCostSource;
  categoryCostUsd: UsageCategoryCost | null;
  speedPremiumUsd: number;
  cacheSavingsUsd: number;
}

export function priceUsageWithCacheSavings(table: RateTable, record: UsageRecord, overrides?: RateTable): PricedUsage {
  const override = overrides?.get(record.model.trim());
  const reported =
    override === undefined && record.reportedCostUsd !== null && Number.isFinite(record.reportedCostUsd)
      ? record.reportedCostUsd
      : null;
  const unsplit = (costUsd: number, costSource: UsageCostSource, savings: number): PricedUsage => ({
    costUsd,
    costSource,
    categoryCostUsd: null,
    speedPremiumUsd: 0,
    cacheSavingsUsd: savings,
  });
  const rate = override ?? recordRate(table, record);
  if (rate === null) return reported === null ? unsplit(0, "unpriced", 0) : unsplit(reported, "providerReported", 0);

  const effectiveRates = ratesAt(rate, record.speed, record.totals, record.modelCalls);
  const savings = record.totals.cachedInputTokens * (effectiveRates.inputCostPerToken - effectiveRates.cacheReadCostPerToken);
  const listCost = costByCategory(record, effectiveRates);
  const listCostUsd = sumCategories(listCost);
  if (reported !== null && listCostUsd <= 0) return unsplit(reported, "providerReported", savings);
  const premiumUsd =
    record.speed === "standard"
      ? 0
      : listCostUsd - sumCategories(costByCategory(record, ratesAt(rate, "standard", record.totals, record.modelCalls)));
  const scale = reported === null ? 1 : reported / listCostUsd;
  return {
    costUsd: reported ?? listCostUsd,
    costSource: reported === null ? "modelPriced" : "providerReported",
    categoryCostUsd: {
      input: listCost.input * scale,
      cacheRead: listCost.cacheRead * scale,
      cacheWrite: listCost.cacheWrite * scale,
      output: listCost.output * scale,
    },
    speedPremiumUsd: premiumUsd * scale,
    cacheSavingsUsd: savings,
  };
}

export function createOverrideRateTable(overrides: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof overrides !== "object" || overrides === null) return table;
  for (const [model, raw] of Object.entries(overrides as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const prices = raw as Record<string, unknown>;
    const input = finiteNumber(prices.inputCostPerMillionTokens);
    const output = finiteNumber(prices.outputCostPerMillionTokens);
    if (input === null || output === null) continue;
    const cacheCreation = ((finiteNumber(prices.cacheWriteCostPerMillionTokens) ?? input) / 1_000_000);
    table.set(model.trim(), {
      inputCostPerToken: input / 1_000_000,
      outputCostPerToken: output / 1_000_000,
      cacheReadCostPerToken: (finiteNumber(prices.cacheReadCostPerMillionTokens) ?? input) / 1_000_000,
      cacheCreationCostPerToken: cacheCreation,
      cacheCreation1hCostPerToken: cacheCreation,
      fast: null,
      ultrafast: null,
      contextTiers: [],
    });
  }
  return table;
}

export function resolveModelAliases(aliases: unknown): ReadonlyMap<string, string> {
  if (typeof aliases !== "object" || aliases === null) return new Map();
  const raw = aliases as Record<string, unknown>;
  const models = Object.keys(raw).filter((key) => typeof raw[key] === "string");
  const memo = new Map<string, string | null>();
  for (const model of models) {
    if (memo.has(model)) continue;
    const path: string[] = [];
    let target = model;
    while (Object.hasOwn(raw, target) && !memo.has(target)) {
      path.push(target);
      memo.set(target, null);
      target = String(raw[target]);
    }
    const terminal = Object.hasOwn(raw, target) ? (memo.get(target) ?? null) : target;
    for (const alias of path) memo.set(alias, terminal);
  }
  const resolved = new Map<string, string>();
  for (const model of models) {
    const target = memo.get(model);
    if (target !== null && target !== undefined) resolved.set(model, target);
  }
  return resolved;
}

const selectorKey = (selector: UsageModelSelector) => JSON.stringify([selector.provider ?? null, selector.model]);

function canonicalSelectors(selectors: readonly UsageModelSelector[]): UsageModelSelector[] {
  return [...new Map(selectors.map((selector) => [selectorKey(selector), selector]))]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, selector]) => selector);
}

/** Equal filters get one form, so equal reads share one revision just as T3's own server does. */
export function canonicalUsageModelFilter(filter: UsageModelFilter | undefined): UsageModelFilter | undefined {
  if (filter === undefined) return undefined;
  const exclude = filter.exclude?.length ? canonicalSelectors(filter.exclude) : undefined;
  if (filter.include === undefined && exclude === undefined) return undefined;
  return {
    ...(filter.include === undefined ? {} : { include: canonicalSelectors(filter.include) }),
    ...(exclude === undefined ? {} : { exclude }),
  };
}

export function canonicalUsageSummaryInput(input: UsageSummaryInput): UsageSummaryInput {
  const modelFilter = canonicalUsageModelFilter(input.modelFilter);
  const { modelFilter: _filter, ...rest } = input;
  return modelFilter === undefined ? rest : { ...rest, modelFilter };
}

function keepsUsageRecord(filter: UsageModelFilter | undefined, record: UsageRecord): boolean {
  if (!filter) return true;
  const model = record.model.trim();
  const matches = (selector: UsageModelSelector) =>
    selector.model === model && (selector.provider === undefined || selector.provider === record.provider);
  return (filter.include?.some(matches) ?? true) && !(filter.exclude?.some(matches) ?? false);
}

function makeDayFormatter(timeZone: string): (timestampMs: number) => string | null {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    format = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit" });
  }
  const days = new Map<number, string | null>();
  const quarterHourMs = 15 * 60 * 1000;
  return (timestampMs) => {
    if (!Number.isFinite(timestampMs) || Math.abs(timestampMs) > MAX_DATE_MS) return null;
    const slot = Math.floor(timestampMs / quarterHourMs);
    let day = days.get(slot);
    if (day === undefined) {
      const first = format.format(new Date(Math.max(-MAX_DATE_MS, slot * quarterHourMs)));
      const last = format.format(new Date(Math.min(MAX_DATE_MS, (slot + 1) * quarterHourMs - 1)));
      day = first === last ? first : null;
      days.set(slot, day);
    }
    return day ?? format.format(new Date(timestampMs));
  };
}

function usageTimestampFilter(input: UsageSummaryInput, hourlyWindow: { sinceTimeMs: number; untilTimeMs: number } | null) {
  const toDay = makeDayFormatter(input.timeZone);
  return (timestampMs: number) => {
    if (hourlyWindow) return timestampMs >= hourlyWindow.sinceTimeMs && timestampMs < hourlyWindow.untilTimeMs;
    const day = toDay(timestampMs);
    return day !== null && day >= input.sinceDay && day <= input.untilDay;
  };
}

interface MutableBucket {
  totals: UsageTokenTotals;
  costUsd: number;
  cacheSavingsUsd: number;
  categoryCostUsd: UsageCategoryCost | null;
  fastCostUsd: number;
  ultrafastCostUsd: number;
  speedPremiumUsd: number;
  records: number;
  unpricedRecords: number;
  unpricedTokens: number;
  providerReportedRecords: number;
  sessions: Set<string>;
}

function emptyMutableBucket(): MutableBucket {
  return {
    totals: {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    costUsd: 0,
    cacheSavingsUsd: 0,
    categoryCostUsd: null,
    fastCostUsd: 0,
    ultrafastCostUsd: 0,
    speedPremiumUsd: 0,
    records: 0,
    unpricedRecords: 0,
    unpricedTokens: 0,
    providerReportedRecords: 0,
    sessions: new Set(),
  };
}

function mergeUsageCopies(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.max(held.reportedCostUsd, copy.reportedCostUsd);
  const cacheCreation1hTokens = Math.max(held.cacheCreation1hTokens ?? 0, copy.cacheCreation1hTokens ?? 0);
  const modelCalls = Math.max(held.modelCalls ?? 0, copy.modelCalls ?? 0);
  if (
    b.uncachedInputTokens <= a.uncachedInputTokens &&
    b.cachedInputTokens <= a.cachedInputTokens &&
    b.cacheCreationTokens <= a.cacheCreationTokens &&
    b.outputTokens <= a.outputTokens &&
    b.reasoningTokens <= a.reasoningTokens &&
    (copy.cacheCreation1hTokens ?? 0) <= (held.cacheCreation1hTokens ?? 0) &&
    (copy.modelCalls ?? 0) <= (held.modelCalls ?? 0) &&
    reportedCostUsd === held.reportedCostUsd
  ) {
    return held;
  }
  return {
    ...held,
    ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
    ...(modelCalls > 1 ? { modelCalls } : {}),
    totals: {
      uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.max(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

function smallestGrokCopy(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.min(held.reportedCostUsd, copy.reportedCostUsd);
  const modelCalls =
    held.modelCalls !== undefined && copy.modelCalls !== undefined
      ? Math.min(held.modelCalls, copy.modelCalls)
      : (held.modelCalls ?? copy.modelCalls);
  return {
    ...held,
    ...(modelCalls !== undefined && modelCalls > 1 ? { modelCalls } : {}),
    totals: {
      uncachedInputTokens: Math.min(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.min(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.min(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.min(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.min(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

class HarvestUsageAggregator {
  private readonly buckets = new Map<string, MutableBucket>();
  private readonly seen = new Map<string, { record: UsageRecord; bucket: MutableBucket | null }>();
  private readonly toDay: (timestampMs: number) => string | null;

  constructor(
    private readonly input: UsageSummaryInput,
    private readonly hourlyWindow: { sinceTimeMs: number; untilTimeMs: number } | null,
    private readonly rates: RateTable,
    private readonly priceOverrides: RateTable,
    private readonly modelAliases: ReadonlyMap<string, string>,
  ) {
    this.toDay = makeDayFormatter(input.timeZone);
  }

  add(inputRecord: UsageRecord, sourcePath: string): boolean {
    if (!keepsUsageRecord(this.input.modelFilter, inputRecord)) return false;
    const record = this.mapModel(inputRecord);
    if (record.dedupeKey !== null) {
      const held = this.seen.get(record.dedupeKey);
      if (held !== undefined) {
        if (held.bucket !== null) {
          held.record = record.provider === "grok" ? smallestGrokCopy(held.record, record) : mergeUsageCopies(held.record, record);
        }
        return false;
      }
    }
    const bucket = this.placeInWindow(record, sourcePath);
    if (record.dedupeKey !== null) this.seen.set(record.dedupeKey, { record, bucket });
    if (bucket === null) return false;
    if (record.dedupeKey === null) this.accumulate(bucket, record);
    if (record.sessionId) bucket.sessions.add(record.sessionId);
    return true;
  }

  private mapModel(record: UsageRecord): UsageRecord {
    const model = this.modelAliases.get(record.model);
    if (model === undefined) return record;
    const { rateModel: _rateModel, ...rest } = record;
    const rateModel = lookupRate(this.rates, model) === null ? providerRateModel(record.provider, model) : undefined;
    return rateModel === undefined ? { ...rest, model } : { ...rest, model, rateModel };
  }

  private placeInWindow(record: UsageRecord, sourcePath: string): MutableBucket | null {
    if (
      this.hourlyWindow &&
      (record.timestampMs < this.hourlyWindow.sinceTimeMs || record.timestampMs >= this.hourlyWindow.untilTimeMs)
    ) {
      return null;
    }
    const day = this.toDay(record.timestampMs);
    if (!day || (!this.hourlyWindow && (day < this.input.sinceDay || day > this.input.untilDay))) return null;
    const hourIndex = this.hourlyWindow ? Math.floor((record.timestampMs - this.hourlyWindow.sinceTimeMs) / HOUR_MS) : -1;
    const hourStart = this.hourlyWindow ? new Date(this.hourlyWindow.sinceTimeMs + hourIndex * HOUR_MS).toISOString() : "";
    const key = `${day}\0${hourStart}\0${record.provider}\0${record.model}\0${sourcePath}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = emptyMutableBucket();
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private accumulate(bucket: MutableBucket, record: UsageRecord): void {
    const priced = priceUsageWithCacheSavings(this.rates, record, this.priceOverrides);
    const totals = bucket.totals;
    totals.uncachedInputTokens += record.totals.uncachedInputTokens;
    totals.cachedInputTokens += record.totals.cachedInputTokens;
    totals.cacheCreationTokens += record.totals.cacheCreationTokens;
    totals.outputTokens += record.totals.outputTokens;
    totals.reasoningTokens += record.totals.reasoningTokens;
    bucket.costUsd += priced.costUsd;
    if (priced.categoryCostUsd !== null) {
      bucket.categoryCostUsd =
        bucket.categoryCostUsd === null
          ? priced.categoryCostUsd
          : {
              input: bucket.categoryCostUsd.input + priced.categoryCostUsd.input,
              cacheRead: bucket.categoryCostUsd.cacheRead + priced.categoryCostUsd.cacheRead,
              cacheWrite: bucket.categoryCostUsd.cacheWrite + priced.categoryCostUsd.cacheWrite,
              output: bucket.categoryCostUsd.output + priced.categoryCostUsd.output,
            };
    }
    if (record.speed === "fast") bucket.fastCostUsd += priced.costUsd;
    if (record.speed === "ultrafast") bucket.ultrafastCostUsd += priced.costUsd;
    bucket.speedPremiumUsd += priced.speedPremiumUsd;
    bucket.cacheSavingsUsd += priced.cacheSavingsUsd;
    bucket.records += 1;
    if (priced.costSource === "unpriced") {
      bucket.unpricedRecords += 1;
      bucket.unpricedTokens +=
        record.totals.uncachedInputTokens +
        record.totals.cachedInputTokens +
        record.totals.cacheCreationTokens +
        record.totals.outputTokens;
    }
    if (priced.costSource === "providerReported") bucket.providerReportedRecords += 1;
  }

  finish(): UsageBucket[] {
    for (const { record, bucket } of this.seen.values()) {
      if (bucket !== null) this.accumulate(bucket, record);
    }
    this.seen.clear();
    const out: UsageBucket[] = [];
    for (const [key, bucket] of this.buckets) {
      const [day = "", hourStart = "", provider = ""] = key.split("\0", 3);
      const modelStart = day.length + hourStart.length + provider.length + 3;
      const sourceSeparator = key.lastIndexOf("\0");
      const model = key.slice(modelStart, sourceSeparator);
      const sourcePath = key.slice(sourceSeparator + 1);
      const category = bucket.categoryCostUsd;
      const fastCostUsd = roundUsd(bucket.fastCostUsd);
      const ultrafastCostUsd = roundUsd(bucket.ultrafastCostUsd);
      const speedPremiumUsd = roundUsd(bucket.speedPremiumUsd);
      out.push({
        day,
        ...(hourStart ? { hourStart } : {}),
        provider,
        model,
        ...(sourcePath ? { sourcePath } : {}),
        totals: { ...bucket.totals },
        costUsd: bucket.costUsd,
        cacheSavingsUsd: bucket.cacheSavingsUsd,
        ...(category
          ? {
              categoryCostUsd: {
                input: roundUsd(category.input),
                cacheRead: roundUsd(category.cacheRead),
                cacheWrite: roundUsd(category.cacheWrite),
                output: roundUsd(category.output),
              },
            }
          : {}),
        ...(fastCostUsd === 0 ? {} : { fastCostUsd }),
        ...(ultrafastCostUsd === 0 ? {} : { ultrafastCostUsd }),
        ...(speedPremiumUsd === 0 ? {} : { speedPremiumUsd }),
        costSource:
          bucket.unpricedRecords === bucket.records
            ? "unpriced"
            : bucket.providerReportedRecords === bucket.records
              ? "providerReported"
              : "modelPriced",
        records: bucket.records,
        unpricedRecords: bucket.unpricedRecords,
        unpricedTokens: bucket.unpricedTokens,
        sessions: bucket.sessions.size,
      });
    }
    out.sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        (a.hourStart ?? "").localeCompare(b.hourStart ?? "") ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    );
    return out;
  }
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

const USAGE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function validUsageDay(day: unknown): day is string {
  if (typeof day !== "string" || !USAGE_DAY_PATTERN.test(day)) return false;
  const atMs = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(atMs) && new Date(atMs).toISOString().slice(0, 10) === day;
}

export function validateUsageSummaryInput(input: UsageSummaryInput): { hourlyWindow: { sinceTimeMs: number; untilTimeMs: number } | null } {
  if (!input || typeof input !== "object" || !USAGE_DAY_PATTERN.test(String(input.sinceDay)) || !USAGE_DAY_PATTERN.test(String(input.untilDay))) {
    throw new Error("Usage summary requires YYYY-MM-DD sinceDay and untilDay values");
  }
  if (!validUsageDay(input.sinceDay)) {
    throw new Error(`sinceDay '${input.sinceDay}' is not a valid date`);
  }
  if (typeof input.timeZone !== "string" || input.timeZone.trim().length === 0) {
    throw new Error("Usage summary requires a non-empty IANA timeZone");
  }
  if (input.sinceDay > input.untilDay) {
    throw new Error(`sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`);
  }
  if (input.resolution !== undefined && input.resolution !== "day" && input.resolution !== "hour") {
    throw new Error("Usage summary resolution must be 'day' or 'hour'");
  }
  if (input.resolution !== "hour") return { hourlyWindow: null };
  const sinceTimeMs = Date.parse(String(input.sinceTime));
  const untilTimeMs = Date.parse(String(input.untilTime));
  const durationMs = untilTimeMs - sinceTimeMs;
  if (!Number.isFinite(sinceTimeMs) || !Number.isFinite(untilTimeMs)) {
    throw new Error("Hourly usage requires valid sinceTime and untilTime instants");
  }
  if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
    throw new Error("Hourly usage window must be greater than zero and at most 24 hours");
  }
  return { hourlyWindow: { sinceTimeMs, untilTimeMs } };
}

function sourceForFile(filePath: string, provider: string, sources: UsageScanSource[]): UsageScanSource {
  const candidates = sources
    .filter((source) => source.provider === provider)
    .filter((source) => filePath === source.dir || filePath.startsWith(source.dir.endsWith("/") ? source.dir : `${source.dir}/`))
    .sort((a, b) => b.dir.length - a.dir.length);
  const found = candidates[0];
  if (found) return found;
  const dir = filePath.slice(0, Math.max(1, filePath.lastIndexOf("/"))) || "/";
  return { provider, dir, volumeId: "" };
}

function sharedCodexSessions(files: readonly UsageScanFile[]): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    if (file.provider !== "codex") continue;
    const sessions = new Set(file.records.map((record) => record.sessionId).filter(Boolean));
    for (const sessionId of sessions) {
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}

function usageEventKey(record: UsageRecord): string {
  return JSON.stringify([record.provider, record.sessionId, record.timestampMs, record.model, record.totals]);
}

export function aggregateHarvestedUsage(
  harvest: UsageHarvest,
  input: UsageSummaryInput,
  settings: unknown,
): { buckets: UsageBucket[]; sources: UsageSource[]; pricing: UsagePricing } | null {
  if (!harvest.scan) return null;
  const { hourlyWindow } = validateUsageSummaryInput(input);
  const rates = parseUsageRateTable(harvest.rates?.document);
  const settingsObj = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>) : {};
  const priceOverrides = createOverrideRateTable(settingsObj.usagePriceOverrides);
  const modelAliases = resolveModelAliases(settingsObj.usageModelAliases);
  const aggregator = new HarvestUsageAggregator(input, hourlyWindow, rates, priceOverrides, modelAliases);
  const inWindow = usageTimestampFilter(input, hourlyWindow);
  const hostId = harvest.hostId || `boat-vm-${harvest.sandboxId}`;
  const stats = new Map<string, { scannedFiles: number; skippedFiles: number; malformedRecords: number; sessions: Set<string> }>();
  const stat = (source: UsageScanSource) => {
    const key = `${source.provider}\0${source.dir}`;
    let value = stats.get(key);
    if (!value) {
      value = { scannedFiles: 0, skippedFiles: 0, malformedRecords: 0, sessions: new Set() };
      stats.set(key, value);
    }
    return value;
  };

  const knownSources = new Map<string, UsageScanSource>();
  for (const source of harvest.scan.sources) knownSources.set(`${source.provider}\0${source.dir}`, source);
  const fileRows = new Map<string, UsageScanFile[]>();
  for (const file of harvest.scan.files) {
    const source = sourceForFile(file.path, file.provider, harvest.scan.sources);
    knownSources.set(`${source.provider}\0${source.dir}`, source);
    const key = `${source.provider}\0${source.dir}`;
    const rows = fileRows.get(key) ?? [];
    rows.push(file);
    fileRows.set(key, rows);
  }

  for (const [key, source] of knownSources) {
    const sourceStats = stat(source);
    const sourceFiles = fileRows.get(key) ?? [];
    const crossFileCodexSessions = sharedCodexSessions(sourceFiles);
    for (const file of sourceFiles) {
      const records = file.records.filter((record) => record.dedupeKey !== null || inWindow(record.timestampMs));
      const malformed = file.malformedRecords.filter((timestampMs) => {
        if (timestampMs === Number.POSITIVE_INFINITY) return true;
        return inWindow(timestampMs);
      });
      sourceStats.malformedRecords += malformed.length;
      if (records.length === 0) {
        if (malformed.length > 0) sourceStats.skippedFiles += 1;
        continue;
      }
      sourceStats.scannedFiles += 1;
      const eventOccurrences = new Map<string, number>();
      for (const record of records) {
        let usageRecord = record;
        if (record.provider === "codex" && crossFileCodexSessions.has(record.sessionId)) {
          // Codex can split one session across rollout files. Preserve repeated equal events by
          // occurrence while still deduplicating copies moved between those files, as T3 does.
          const key = usageEventKey(record);
          const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
          eventOccurrences.set(key, occurrence);
          usageRecord = { ...record, dedupeKey: `${key}:${occurrence}` };
        }
        if (aggregator.add(usageRecord, source.dir) && record.sessionId) sourceStats.sessions.add(record.sessionId);
      }
    }
  }

  const buckets = aggregator.finish();
  const scannedSources = new Map(
    (harvest.summary?.sources ?? []).map((source) => [
      `${source.fingerprint.provider}\0${source.fingerprint.resolvedHomePath}`,
      source,
    ]),
  );
  const sources: UsageSource[] = [...knownSources.values()].map((source) => {
    const sourceStats = stat(source);
    const files = fileRows.get(`${source.provider}\0${source.dir}`) ?? [];
    const scanned = scannedSources.get(`${source.provider}\0${source.dir}`);
    const malformedWarning =
      sourceStats.malformedRecords > 0
        ? `${sourceStats.malformedRecords} malformed or inconsistent usage record(s) were skipped; usage may be incomplete.`
        : null;
    return {
      fingerprint: {
        hostId: source.hostId ?? hostId,
        provider: source.provider,
        resolvedHomePath: source.dir,
        volumeId: source.volumeId || scanned?.fingerprint.volumeId || "",
        ...(scanned?.fingerprint.physicalSourceId ? { physicalSourceId: scanned.fingerprint.physicalSourceId } : {}),
      },
      // The scan cache proves usage files, not whether their parent directory still exists; the broad
      // scan's source status carries that fact. Window-specific counts still come from the raw records.
      status:
        scanned?.status === "missing" || (scanned === undefined && files.length === 0)
          ? "missing"
          : scanned?.status === "partial" || scanned?.status === "failed"
            ? scanned.status
            : sourceStats.malformedRecords > 0
              ? "partial"
              : "ok",
      scannedFiles: sourceStats.scannedFiles,
      skippedFiles: sourceStats.skippedFiles,
      malformedRecords: sourceStats.malformedRecords,
      distinctSessions: sourceStats.sessions.size,
      message: [scanned?.message ?? null, malformedWarning].filter(Boolean).join(" ") || null,
    };
  });

  return {
    buckets,
    sources,
    pricing: harvest.pricing ?? harvest.summary?.pricing ?? unavailablePricing(rates.size, harvest.rates?.fetchedAtMs ?? null),
  };
}

export function unavailablePricing(knownModels = 0, fetchedAtMs: number | null = null): UsagePricing {
  return {
    status: knownModels > 0 ? "cached" : "unavailable",
    source: USAGE_RATES_SOURCE,
    fetchedAt: fetchedAtMs === null ? null : new Date(fetchedAtMs).toISOString(),
    knownModels,
  };
}

function filterFallbackBuckets(buckets: UsageBucket[], input: UsageSummaryInput): UsageBucket[] {
  const inWindow = (bucket: UsageBucket) => {
    if (input.resolution === "hour") {
      if (!bucket.hourStart) return false;
      const since = Date.parse(String(input.sinceTime));
      const until = Date.parse(String(input.untilTime));
      const at = Date.parse(bucket.hourStart);
      return Number.isFinite(at) && at >= since && at < until;
    }
    return bucket.day >= input.sinceDay && bucket.day <= input.untilDay;
  };
  const matches = (selector: UsageModelSelector, bucket: UsageBucket) =>
    selector.model === bucket.model && (selector.provider === undefined || selector.provider === bucket.provider);
  return buckets.filter(
    (bucket) =>
      inWindow(bucket) &&
      (input.modelFilter?.include?.some((selector) => matches(selector, bucket)) ?? true) &&
      !(input.modelFilter?.exclude?.some((selector) => matches(selector, bucket)) ?? false),
  );
}

// A broad UTC summary can arrive before T3 flushes the matching files. Compare
// record counts per home, model and day. Never distribute a daily total over hours.
function dailyCoverage(scan: UsageScanData, summary: UsageSummary, aliases: ReadonlyMap<string, string>) {
  const homes = new Map<string, Set<string>>();
  for (const { fingerprint: { provider, resolvedHomePath } } of summary.sources) {
    if (!homes.has(provider)) homes.set(provider, new Set());
    homes.get(provider)!.add(resolvedHomePath);
  }
  const key = (provider: string, path: string | undefined, model: string, ms: number) =>
    [usageDay(provider, ms), (homes.get(provider)?.size ?? 0) > 1 ? path : "", model].join("\0");
  const recordKey = (r: UsageRecord, path: string) => key(r.provider, path, aliases.get(r.model) ?? r.model, r.timestampMs);
  const counts = new Map<string, number>();
  for (const file of scan.files) {
    const { dir } = sourceForFile(file.path, file.provider, scan.sources);
    for (const r of file.records) {
      if (dir.startsWith("/turns/")) continue;
      const k = recordKey(r, dir);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  const replaced = new Set<string>();
  const buckets = summary.buckets.filter(b => {
    const k = key(b.provider, b.sourcePath, b.model, Date.parse(b.day));
    const n = counts.get(k) ?? 0;
    if (!n) return true;
    if (n >= b.records) return false;
    replaced.add(k);
    return true;
  });
  // Complete VM summaries supersede reconstructed turns even if model names differ.
  if (!replaced.size && !scan.files.some(f => f.path.startsWith("/turns/"))) return { scan, buckets };
  const nativeDays = new Set(buckets.map(b => usageDay(b.provider, Date.parse(b.day))));
  const files = scan.files.map(file => {
    const { dir } = sourceForFile(file.path, file.provider, scan.sources);
    const records = file.records.filter(r => dir.startsWith("/turns/")
      ? !nativeDays.has(usageDay(r.provider, r.timestampMs))
      : !replaced.has(recordKey(r, dir)));
    return { ...file, records };
  });
  return { scan: { ...scan, files }, buckets };
}

/** Persisted usage for one sandbox in the client's exact window, preferring timestamped scan records. */
export function usagePartFromHarvest(
  harvest: UsageHarvest,
  input: UsageSummaryInput,
  settings: unknown,
  sharedRates: UsageHarvest["rates"] = null,
): { buckets: UsageBucket[]; sources: UsageSource[]; pricing: UsagePricing; accessRequests?: UsageAccessRequest[]; utcDaily?: UsageBucket[] } {
  const effectiveHarvest = harvest.rates === null && sharedRates !== null ? { ...harvest, rates: sharedRates } : harvest;
  const summary = harvest.summary;
  const coverage = summary?.buckets.length && harvest.scan && input.resolution !== "hour"
    ? dailyCoverage(harvest.scan, summary, resolveModelAliases((settings as { usageModelAliases?: unknown } | null)?.usageModelAliases))
    : null;
  const raw = aggregateHarvestedUsage(coverage ? { ...effectiveHarvest, scan: coverage.scan } : effectiveHarvest, input, settings);
  if (harvest.summary) {
    const fallbackBuckets = filterFallbackBuckets(coverage?.buckets ?? harvest.summary.buckets, input);
    const utcDaily = input.resolution !== "hour" && input.timeZone !== "UTC" ? fallbackBuckets : undefined;
    const fallbackSources = harvest.summary.sources.filter(source => !raw?.sources.some(s =>
      s.fingerprint.provider === source.fingerprint.provider &&
      s.fingerprint.resolvedHomePath === source.fingerprint.resolvedHomePath));
    if (raw) {
      return {
        buckets: [...raw.buckets, ...fallbackBuckets],
        utcDaily,
        sources: [...raw.sources, ...fallbackSources],
        pricing: betterPricing(raw.pricing, harvest.summary.pricing) ?? raw.pricing,
        ...(harvest.summary.accessRequests ? { accessRequests: harvest.summary.accessRequests } : {}),
      };
    }
    return {
      buckets: fallbackBuckets,
      utcDaily,
      sources: harvest.summary.sources,
      pricing: harvest.summary.pricing,
      ...(harvest.summary.accessRequests ? { accessRequests: harvest.summary.accessRequests } : {}),
    };
  }
  return raw ?? { buckets: [], sources: [], pricing: harvest.pricing ?? unavailablePricing() };
}

function betterPricing(a: UsagePricing | null, b: UsagePricing | null): UsagePricing | null {
  if (!a) return b;
  if (!b) return a;
  const rank = (p: UsagePricing) => (p.status === "fresh" ? 2 : p.status === "cached" ? 1 : 0);
  if (rank(a) !== rank(b)) return rank(a) > rank(b) ? a : b;
  const atA = Date.parse(a.fetchedAt ?? "") || 0;
  const atB = Date.parse(b.fetchedAt ?? "") || 0;
  if (atA !== atB) return atA > atB ? a : b;
  return a.knownModels >= b.knownModels ? a : b;
}

export function usageSummaryRevision(input: UsageSummaryInput, buckets: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        USAGE_CONTRACT_VERSION,
        input.timeZone,
        input.sinceDay,
        input.untilDay,
        input.resolution ?? "day",
        input.sinceTime ?? null,
        input.untilTime ?? null,
        input.modelFilter ?? null,
        buckets,
      ]),
    )
    .digest("base64url");
}

function isCursorAccountSource(provider: string, path: string): boolean {
  return provider === "cursor" && path.startsWith("cursor-account:");
}

type MergeableUsagePart = {
  buckets: UsageBucket[];
  sources: UsageSource[];
  pricing: UsagePricing;
  accessRequests?: UsageAccessRequest[];
  scanDurationMs?: number;
  sharedAccountPriority?: number;
  harvestedAt?: string;
};

function cursorSourceKey(source: UsageSource): string {
  return `${source.fingerprint.resolvedHomePath}\0${source.fingerprint.volumeId}`;
}

/** A shared Cursor account can have older days in one VM and newer days in another.
 * Choose one reading per account and period, leaving local transcript sources alone. */
export function dedupeSharedAccountUsageParts(parts: readonly MergeableUsagePart[]): MergeableUsagePart[] {
  const winners = new Map<string, { index: number; quality: number; at: number; tokens: number }>();
  const keys = new Map<UsageBucket, string>();
  const accounts = new Map<string, number>();
  for (const [index, part] of parts.entries()) {
    const cursor = part.sources.filter(s => s.fingerprint.provider === "cursor");
    if (!cursor.length) continue;
    for (const source of cursor) {
      if (isCursorAccountSource("cursor", source.fingerprint.resolvedHomePath)) {
        const key = cursorSourceKey(source);
        if (!accounts.has(key)) accounts.set(key, index);
      }
    }
    for (const bucket of part.buckets) {
      if (bucket.provider !== "cursor") continue;
      const source = bucket.sourcePath === undefined
        ? cursor.length === 1 ? cursor[0] : undefined
        : cursor.find(s => s.fingerprint.resolvedHomePath === bucket.sourcePath);
      if (!source || !isCursorAccountSource("cursor", source.fingerprint.resolvedHomePath)) continue;
      const key = [cursorSourceKey(source), bucket.hourStart ?? bucket.day, bucket.model].join("\0");
      keys.set(bucket, key);
      const quality = source.status === "ok" && !source.refreshing ? 2 : source.status === "partial" || source.refreshing ? 1 : 0;
      const at = part.sharedAccountPriority ? Infinity : Date.parse(part.harvestedAt ?? "") || 0;
      const tokens = promptTokens(bucket.totals) + bucket.totals.outputTokens;
      const held = winners.get(key);
      if (!held || quality > held.quality || (quality === held.quality && (at > held.at || (at === held.at && tokens > held.tokens)))) {
        winners.set(key, { index, quality, at, tokens });
        accounts.set(cursorSourceKey(source), index);
      }
    }
  }
  if (!accounts.size) return [...parts];
  return parts.map((part, index) => ({
    ...part,
    sources: part.sources.filter(source => !isCursorAccountSource(source.fingerprint.provider, source.fingerprint.resolvedHomePath)
      || accounts.get(cursorSourceKey(source)) === index),
    buckets: part.buckets.filter(bucket => !keys.has(bucket) || winners.get(keys.get(bucket)!)?.index === index),
  }));
}

/**
 * T3's client assumes one transcript path is one physical source. Boat VMs are different machines
 * with the same home paths, so every sandbox's source path and host identity must be namespaced;
 * otherwise the client-side cross-environment merge treats independent VMs as duplicate readers.
 */
export function namespaceUsagePartForSandbox<T extends { buckets: UsageBucket[]; sources: UsageSource[] }>(
  sandboxId: string,
  part: T,
): T {
  const sourceByProvider = new Map<string, string[]>();
  for (const source of part.sources) {
    const rows = sourceByProvider.get(source.fingerprint.provider) ?? [];
    rows.push(source.fingerprint.resolvedHomePath);
    sourceByProvider.set(source.fingerprint.provider, rows);
  }
  const encode = (path: string) => `/boat-vm/${encodeURIComponent(sandboxId)}${path.startsWith("/") ? path : `/${path}`}`;
  const buckets = part.buckets.map((bucket) => {
    const inferred =
      bucket.sourcePath ??
      (sourceByProvider.get(bucket.provider)?.length === 1 ? sourceByProvider.get(bucket.provider)![0] : undefined);
    return inferred === undefined || isCursorAccountSource(bucket.provider, inferred)
      ? bucket
      : { ...bucket, sourcePath: encode(inferred) };
  });
  const sources = part.sources.map((source) => {
    if (isCursorAccountSource(source.fingerprint.provider, source.fingerprint.resolvedHomePath)) return source;
    return {
      ...source,
      fingerprint: {
        ...source.fingerprint,
        hostId: `boat-vm-${sandboxId}`,
        resolvedHomePath: encode(source.fingerprint.resolvedHomePath),
        ...(source.fingerprint.physicalSourceId === undefined
          ? {}
          : { physicalSourceId: `${sandboxId}:${source.fingerprint.physicalSourceId}` }),
      },
    };
  });
  return { ...part, buckets, sources };
}

/** Combines already-disjoint live VM answers and persisted sandbox answers into one environment summary. */
export function buildMergedUsageSummary(
  input: UsageSummaryInput,
  parts: Array<{ buckets: UsageBucket[]; sources: UsageSource[]; pricing: UsagePricing; accessRequests?: UsageAccessRequest[]; scanDurationMs?: number }>,
  scanDurationMs: number,
): UsageSummary {
  const buckets = parts.flatMap((part) => part.buckets);
  const sources = parts.flatMap((part) => part.sources);
  let pricing: UsagePricing | null = null;
  const access = new Map<string, UsageAccessRequest>();
  for (const part of parts) {
    pricing = betterPricing(pricing, part.pricing);
    for (const request of part.accessRequests ?? []) {
      access.set(`${request.instanceId}\0${request.driver}\0${request.provider}`, request);
    }
  }
  const revision = usageSummaryRevision(input, buckets);
  const unchanged = input.ifRevision !== undefined && input.ifRevision === revision;
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: new Date().toISOString(),
    timeZone: input.timeZone,
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    buckets: unchanged ? [] : buckets,
    sources,
    pricing: pricing ?? unavailablePricing(),
    scanDurationMs: Math.max(0, Math.trunc(scanDurationMs)),
    ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    ...(access.size > 0 ? { accessRequests: [...access.values()] } : {}),
    revision,
    ...(unchanged ? { notModified: true as const } : {}),
  };
}

/** Chooses the best pricing answer returned by live VMs or stored harvests. */
export function chooseUsagePricing(values: Array<UsagePricing | null | undefined>): UsagePricing {
  let best: UsagePricing | null = null;
  for (const value of values) best = betterPricing(best, value ?? null);
  return best ?? unavailablePricing();
}

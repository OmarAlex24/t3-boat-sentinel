/** Shared offline thread search engine used by both the Hub RPC multiplexer and the Hub MCP tools. */

export interface SearchMatch {
  threadId: string;
  projectId: string;
  source: "user" | "assistant";
  snippet: string;
  messageCreatedAt: string | null;
  quality?: number;
  hits?: number;
  messageId?: string;
}

export interface SavedSearchCandidate {
  threadId: string;
  projectId: string;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface OrchestrationV2SearchThreadInput {
  query: string;
  index?: number;
  offset?: number;
  start?: {
    entryId: string;
    occurrence: number;
    near?: { before: string; after: string };
  };
}

export interface OrchestrationV2SearchThreadResult {
  snapshotSequence: number;
  totalMatches: number;
  activeIndex: number;
  match: { entryId: string; runId: string | null; occurrence: number } | null;
  navigation: Array<{ entryId: string; runId: string | null; startIndex: number; count: number }>;
}

export class SearchAbortError extends Error {
  override name = "SearchAbortError";
  constructor() {
    super("The search was interrupted");
  }
}

export class SearchInputError extends Error {
  override name = "SearchInputError";
}

const MESSAGE_CACHE_TOTAL_CHARS = 8 * 1024 * 1024;
const MESSAGE_CACHE_THREAD_CHARS = 1024 * 1024;
const FIND_CACHE_MAX_DOCUMENTS = 8192;
const FIND_CACHE_MAX_CHARS = 2 * 1024 * 1024;
const SEARCH_SNIPPET_CHARS = 240;

type JsonObject = Record<string, unknown>;

interface ExtractedMessage {
  threadId: string;
  projectId: string;
  source: "user" | "assistant";
  text: string;
  messageCreatedAt: string | null;
  messageId?: string;
  ordinal: number;
}

interface FindDocument {
  entryId: string;
  runId: string | null;
  segments: string[];
  sourceLength: number;
  position: number;
  count: number;
}

function objectOf(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const ATTACHMENT_ONLY_BOOTSTRAP_PROMPT =
  "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";

/** True for a user prompt whose only content is its attachments (never a searchable text hit). */
export function isAttachmentOnlyPrompt(text: unknown, attachments: unknown): boolean {
  if (typeof text !== "string") return false;
  if (text.replace(/^Ultrathink:\s*/i, "") === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT) return true;
  return text.trim().length === 0 && Array.isArray(attachments) && attachments.length > 0;
}

/** Lightweight Markdown-to-readable-text conversion for find-in-thread documents. */
export function markdownToReadableSegments(markdown: string): string[] {
  const segments: string[] = [];
  const codeSpans: string[] = [];
  const restoreCode = (text: string) => text.replace(/\uE000(\d+)\uE001/g, (_match, index) => codeSpans[Number(index)] ?? "");
  let inFence = false;
  let paragraph: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    segments.push(restoreCode(paragraph.join(" ").replace(/[ \t]+/g, " ").trim()));
    paragraph = [];
  };
  const inlineText = (line: string): string => {
    // 1. Replace inline code spans with placeholders first so emphasis markers wrapping
    //    inline code (e.g. **`bun test`**) still see their matching delimiters while
    //    code contents stay verbatim.
    let masked = "";
    let at = 0;
    while (at < line.length) {
      if (line[at] !== "`") {
        masked += line[at];
        at += 1;
        continue;
      }
      let openEnd = at;
      while (line[openEnd] === "`") openEnd += 1;
      const ticks = openEnd - at;
      let close = -1;
      for (let scan = openEnd; scan < line.length; scan += 1) {
        if (line[scan] !== "`") continue;
        let closeEnd = scan;
        while (line[closeEnd] === "`") closeEnd += 1;
        if (closeEnd - scan === ticks) {
          close = scan;
          break;
        }
        scan = closeEnd - 1;
      }
      if (close < 0) {
        masked += line.slice(at, openEnd);
        at = openEnd;
        continue;
      }
      codeSpans.push(line.slice(openEnd, close));
      masked += `\uE000${codeSpans.length - 1}\uE001`;
      at = close + ticks;
    }

    // 2. Unwrap links/images/autolinks before glob shielding so `[docs/*.md](https://...)`
    //    still strips its URL target.
    const unlinked = masked
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
      .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1");

    // 3. Shield actual path/extension globs (containing `/*` or `*.`) without catching
    //    bold/italic slash terms like `**CI/CD**` or `*and/or*`.
    const globTokens: string[] = [];
    const protectedText = unlinked.replace(/\S+/g, (token) => {
      if (!/(?:\/\*|\*\.)/.test(token)) return token;
      globTokens.push(token);
      return `\uE100${globTokens.length - 1}\uE101`;
    });

    return protectedText
      .replace(/(?<![\p{L}\p{N}_])__(?=\S)(.*?\S)__(?![\p{L}\p{N}_])/gu, "$1")
      .replace(/(?<![\p{L}\p{N}*/.])\*\*(?=\S)(?!\.)(.*?\S)\*\*(?![\p{L}\p{N}*])/gu, "$1")
      .replace(/(?<![\p{L}\p{N}~])~~(?=\S)(.*?\S)~~(?![\p{L}\p{N}~])/gu, "$1")
      .replace(/(?<![\p{L}\p{N}_])_(\S(?:.*?\S)?)_(?![\p{L}\p{N}_])/gu, "$1")
      .replace(/(?<![\p{L}\p{N}*/.])\*(?=\S)(?![.*])(\S(?:.*?\S)?)\*(?![\p{L}\p{N}*])/gu, "$1")
      .replace(/\uE100(\d+)\uE101/g, (_match, index) => globTokens[Number(index)] ?? "")
      .replace(/[ \t]+/g, " ")
      .trim();
  };

  for (const originalLine of markdown.replace(/\r\n|\r/g, "\n").split("\n")) {
    const line = originalLine.trimEnd();
    if (/^\s*(```|~~~)/.test(line)) {
      flushParagraph();
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      if (line.trim().length > 0) segments.push(line.trim());
      continue;
    }
    if (line.trim().length === 0) {
      flushParagraph();
      continue;
    }
    if (/^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushParagraph();
      continue;
    }

    const block = line
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/^\s{0,3}>\s?/, "")
      .replace(/^\s*[-+*]\s+(?:\[[ xX]\]\s+)?/, "")
      .replace(/^\s*\d+[.)]\s+/, "");
    const isBlock =
      block !== line ||
      /^\s{0,3}(?:#{1,6}\s+|>|(?:[-+*]\s+|\d+[.)]\s+))/.test(line);
    const text = inlineText(block);
    if (!text) continue;
    if (isBlock) {
      flushParagraph();
      segments.push(restoreCode(text));
    } else {
      paragraph.push(text);
    }
  }
  flushParagraph();
  return segments.filter((segment) => segment.length > 0);
}

const WEBHOOK_URL_TOKEN = /(\/(?:v1\/hooks\/[0-9a-f]{16}|api\/hooks)\/[^/\s"'\\]+\/)[A-Za-z0-9_-]+/g;

/** Webhook secrets are searchable in T3's index only in redacted form, never in a snippet. */
function withoutWebhookUrlToken(text: string): string {
  return text.replace(WEBHOOK_URL_TOKEN, "$1[withheld]");
}

function searchableText(raw: string): string {
  // Separate paragraphs/blocks with a blank line so cross-thread phrases never bridge
  // across distinct paragraphs or headings, matching T3's matcher.
  return withoutWebhookUrlToken(markdownToReadableSegments(raw).join("\n\n"));
}

const SMART_QUOTES = /[‘’]/g;
const SMART_DOUBLE_QUOTES = /[“”]/g;
const DIACRITICS = /\p{Diacritic}/gu;

function foldCharacters(value: string): string {
  return value.replace(/ς/g, "σ").replace(SMART_QUOTES, "'").replace(SMART_DOUBLE_QUOTES, '"');
}

function foldCharPreserveLength(char: string): string {
  const stripped = foldCharacters(char.normalize("NFD").replace(DIACRITICS, "").toLowerCase());
  return stripped.length === char.length ? stripped : char;
}

/**
 * Case- and accent-fold without changing string offsets (so occurrence indexes still address the
 * source text). Decomposed combining marks are stripped in cross-thread matching via
 * `foldSearchQueryText` when offset identity is not required.
 */
function foldSearchText(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      out += value.slice(i, i + 2).toLowerCase();
      i += 1;
      continue;
    }
    out += foldCharPreserveLength(value[i]!);
  }
  return out;
}

function foldSearchTextStripped(value: string): string {
  return foldCharacters(value.normalize("NFD").replace(DIACRITICS, "").toLowerCase());
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

function isLetter(char: string | undefined): boolean {
  return char !== undefined && /\p{L}/u.test(char);
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && /\p{N}/u.test(char);
}

function isLower(char: string | undefined): boolean {
  return char !== undefined && /\p{Ll}/u.test(char);
}

function isUpper(char: string | undefined): boolean {
  return char !== undefined && /\p{Lu}/u.test(char);
}

function isSubwordBoundary(prev: string | undefined, curr: string | undefined, next: string | undefined): boolean {
  if (!isWordChar(prev) || !isWordChar(curr)) return true;
  // Letter <-> digit transitions (e.g. `v2Release`, `http2`)
  if (isLetter(prev) !== isLetter(curr) && (isDigit(prev) || isDigit(curr))) return true;
  // camelCase / PascalCase transitions (`savedThreadSearch`, `HTTPServer`)
  if (isLower(prev) && isUpper(curr)) return true;
  if (isUpper(prev) && isUpper(curr) && isLower(next)) return true;
  return false;
}

function boundaryQuality(originalText: string, start: number, length: number): number {
  const before = start > 0 ? originalText[start - 1] : undefined;
  const first = originalText[start];
  const second = start + 1 < originalText.length ? originalText[start + 1] : undefined;
  const last = originalText[start + length - 1];
  const after = start + length < originalText.length ? originalText[start + length] : undefined;
  const afterNext = start + length + 1 < originalText.length ? originalText[start + length + 1] : undefined;
  const startsAtBoundary = isSubwordBoundary(before, first, second);
  const endsAtBoundary = isSubwordBoundary(last, after, afterNext);
  if (startsAtBoundary && endsAtBoundary) return 1.0;
  if (startsAtBoundary) return 0.8;
  return 0.3;
}

function phrasePattern(query: string, singleNewlineMax = false): RegExp | null {
  const terms = query.split(/\s+/);
  if (terms.length <= 1) return null;
  // T3 keeps leading/trailing split terms significant instead of trimming find-in-thread queries.
  const leading = terms[0] === "" ? "(?<!\\s)" : "";
  const sep = singleNewlineMax ? "[ \\t]*(?:\\n[ \\t]*)?" : "\\s+";
  return new RegExp(leading + terms.map(escapeRegExp).join(sep), "g");
}

function occurrencesInFoldedText(
  foldedText: string,
  foldedQuery: string,
  singleNewlineMax = false,
): Array<{ index: number; length: number }> {
  if (!foldedText || !foldedQuery) return [];
  const pattern = phrasePattern(foldedQuery, singleNewlineMax);
  const out: Array<{ index: number; length: number }> = [];
  if (pattern) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(foldedText); match !== null; match = pattern.exec(foldedText)) {
      if (match[0].length === 0) pattern.lastIndex += 1;
      else out.push({ index: match.index, length: match[0].length });
    }
    return out;
  }
  for (let at = 0; at <= foldedText.length - foldedQuery.length; ) {
    const index = foldedText.indexOf(foldedQuery, at);
    if (index < 0) break;
    out.push({ index, length: foldedQuery.length });
    at = index + Math.max(1, foldedQuery.length);
  }
  return out;
}

function occurrencesOf(text: string, query: string): Array<{ index: number; length: number }> {
  return occurrencesInFoldedText(foldSearchText(text), foldSearchText(query));
}

function countOccurrences(text: string, query: string): number {
  return occurrencesOf(text, query).length;
}

export function normalizeSearchQuery(query: string): string {
  return query.trim().slice(0, 200);
}

interface PreparedSearchQuery {
  rawQuery: string;
  foldedQuery: string;
  exactPhrase: boolean;
  terms: string[];
  foldedTerms: string[];
}

function unwrapSearchQuery(query: string): { text: string; exactPhrase: boolean } {
  const trimmed = foldCharacters(query).trim();
  if (trimmed.length >= 2) {
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return { text: trimmed.slice(1, -1).trim(), exactPhrase: true };
    }
    if (trimmed.startsWith("`") && trimmed.endsWith("`")) {
      return { text: trimmed.replace(/^`+|`+$/g, "").trim(), exactPhrase: false };
    }
  }
  return { text: trimmed, exactPhrase: false };
}

function prepareSearchQuery(query: string): PreparedSearchQuery {
  const unwrapped = unwrapSearchQuery(query);
  const terms = unwrapped.text.split(/\s+/).filter(Boolean);
  return {
    rawQuery: unwrapped.text,
    foldedQuery: foldSearchTextStripped(unwrapped.text),
    exactPhrase: unwrapped.exactPhrase,
    terms,
    foldedTerms: terms.map((term) => foldSearchTextStripped(term)),
  };
}

function acceptQualityForTerm(termLength: number, quality: number): boolean {
  // T3 rejects substring-only matches (< 0.8) for tokens shorter than 4 characters.
  return termLength >= 4 || quality >= 0.8;
}

function scorePreparedSearchText(text: string, query: PreparedSearchQuery): { quality: number; offset: number; hits: number } | null {
  if (!query.foldedQuery) return null;
  // Normalize text to NFC first so 1-to-1 folded offsets align with `originalText` for
  // camelCase/digit boundary checks and snippet slicing.
  const normalizedText = text.normalize("NFC");
  const foldedText = foldSearchText(normalizedText);
  const exact = occurrencesInFoldedText(foldedText, query.foldedQuery, true);
  if (exact.length > 0) {
    let best: { index: number; length: number } | null = null;
    let bestQuality = -1;
    let validHits = 0;
    const minLen = query.terms.length === 1 ? query.foldedTerms[0]!.length : query.foldedQuery.length;
    for (const hit of exact) {
      const quality = boundaryQuality(normalizedText, hit.index, hit.length);
      if (!acceptQualityForTerm(minLen, quality)) continue;
      validHits += 1;
      if (quality > bestQuality) {
        bestQuality = quality;
        best = hit;
      }
    }
    if (best) {
      const phraseBoost = query.terms.length > 1 || query.exactPhrase ? 0.25 : 0;
      return { quality: Math.min(1.25, bestQuality + phraseBoost), offset: best.index, hits: validHits };
    }
  }

  if (query.exactPhrase || query.terms.length <= 1) return null;
  let hits = 0;
  let baseQuality = Number.POSITIVE_INFINITY;
  const positions: number[][] = [];
  for (const foldedTerm of query.foldedTerms) {
    const rawHits = occurrencesInFoldedText(foldedText, foldedTerm, true);
    const scored = rawHits
      .map((hit) => ({ ...hit, quality: boundaryQuality(normalizedText, hit.index, hit.length) }))
      .filter((hit) => acceptQualityForTerm(foldedTerm.length, hit.quality));
    if (scored.length === 0) return null;
    hits += scored.length;
    const bestForTerm = Math.max(...scored.map((hit) => hit.quality));
    baseQuality = Math.min(baseQuality, bestForTerm);
    positions.push(scored.filter((hit) => hit.quality === bestForTerm).map((hit) => hit.index));
  }
  const near = shortestSpan(positions);
  const quality = Math.min(1.25, baseQuality + (near.length <= 60 ? 0.1 : 0));
  return { quality, offset: near.start, hits };
}

function shortestSpan(places: ReadonlyArray<ReadonlyArray<number>>): { start: number; length: number } {
  const hits = places.flatMap((at, word) => at.map((index) => ({ index, word }))).sort((left, right) => left.index - right.index);
  const counts = places.map(() => 0);
  let covered = 0;
  let best = { start: hits[0]?.index ?? 0, length: Number.POSITIVE_INFINITY };
  let left = 0;
  for (const hit of hits) {
    counts[hit.word] = (counts[hit.word] ?? 0) + 1;
    if (counts[hit.word] === 1) covered += 1;
    while (covered === places.length) {
      const first = hits[left]!;
      if (hit.index - first.index < best.length) best = { start: first.index, length: hit.index - first.index };
      counts[first.word] = (counts[first.word] ?? 1) - 1;
      if (counts[first.word] === 0) covered -= 1;
      left += 1;
    }
  }
  return best;
}

/** Scores a message on T3's cross-thread quality scale: 0.3 substring, 0.8 word start, 1.0 whole word, capped at 1.25. */
export function scoreSearchText(text: string, rawQuery: string): { quality: number; offset: number; hits: number } | null {
  const query = normalizeSearchQuery(rawQuery);
  return query ? scorePreparedSearchText(text, prepareSearchQuery(query)) : null;
}

/** Builds a bounded, readable snippet centered on a hit, never cutting words when avoidable. */
export function searchSnippet(text: string, offset: number, maxChars = SEARCH_SNIPPET_CHARS): string {
  const room = maxChars - 2;
  const flattenedLength = text.replace(/\s+/g, " ").trim().length;
  if (flattenedLength <= room) return text.replace(/\s+/g, " ").trim();

  // Offsets address the source text. Slice before whitespace compression; compressing first would
  // shift long whitespace runs and could move the hit outside the window.
  const hit = Math.max(0, Math.min(offset, text.length));
  let start = Math.max(0, hit - Math.floor(room / 2));
  let end = Math.min(text.length, start + room);
  if (end - start < room && end === text.length) start = Math.max(0, end - room);

  if (start > 0) {
    let boundary = start;
    while (boundary < hit && !/\s/.test(text[boundary] ?? "")) boundary += 1;
    if (boundary < hit) start = boundary + 1;
  }
  end = Math.min(text.length, start + room);
  if (end < text.length) {
    let boundary = end;
    while (boundary > start + Math.floor(room / 2) && !/\s/.test(text[boundary - 1] ?? "")) boundary -= 1;
    if (boundary > start + Math.floor(room / 2)) end = boundary - 1;
  }

  let body = text.slice(start, end).replace(/\s+/g, " ").trim();
  let truncated = false;
  if (body.length > room) {
    let cut = room;
    const space = body.lastIndexOf(" ", room);
    if (space > Math.floor(room / 2)) cut = space;
    body = body.slice(0, cut).trimEnd();
    truncated = true;
  }
  return `${start > 0 ? "…" : ""}${body}${end < text.length || truncated ? "…" : ""}`;
}

function sortedVisibleRows(projection: JsonObject): JsonObject[] {
  const rows = Array.isArray(projection.visibleTurnItems) ? projection.visibleTurnItems.map(objectOf).filter((r): r is JsonObject => !!r) : [];
  return rows.sort((a, b) => {
      const pa = typeof a.position === "number" ? a.position : 0;
      const pb = typeof b.position === "number" ? b.position : 0;
      return pa - pb;
    });
}

function turnItems(projection: JsonObject): JsonObject[] {
  return Array.isArray(projection.turnItems) ? projection.turnItems.map(objectOf).filter((r): r is JsonObject => !!r) : [];
}

function messageRows(projection: JsonObject): JsonObject[] {
  return Array.isArray(projection.messages) ? projection.messages.map(objectOf).filter((r): r is JsonObject => !!r) : [];
}

function entryIdOf(item: JsonObject): string | null {
  if (item.type === "user_message" || item.type === "assistant_message") {
    return stringOf(item.messageId) ?? stringOf(item.id);
  }
  return stringOf(item.id);
}

function isAsyncAnswerId(entryId: string | null): entryId is string {
  return entryId !== null && entryId.startsWith("async-answer:");
}

/** `async-answer:<requestId>` -> the run of the question card that displays that answer. */
function foldedAnswerRuns(rows: JsonObject[]): Map<string, string | null> {
  const answers = new Map<string, string | null>();
  for (const row of rows) {
    const item = objectOf(row.item) ?? row;
    if (item.type !== "user_input_request") continue;
    const answer = objectOf(item.questionAnswer);
    const requestId = stringOf(answer?.requestId);
    if (!requestId) continue;
    answers.set(`async-answer:${requestId}`, typeof item.runId === "string" ? item.runId : null);
  }
  return answers;
}

/** True only when this answer is folded into a visible question card for the same run. */
function isFoldedTimelineAnswer(entryId: string | null, runId: string | null, foldedRuns: Map<string, string | null>): boolean {
  return isAsyncAnswerId(entryId) && foldedRuns.has(entryId) && foldedRuns.get(entryId) === runId;
}

function runRows(projection: JsonObject): Map<string, JsonObject> {
  const out = new Map<string, JsonObject>();
  for (const run of Array.isArray(projection.runs) ? projection.runs : []) {
    const row = objectOf(run);
    const id = stringOf(row?.id) ?? stringOf(row?.runId);
    if (id && row) out.set(id, row);
  }
  return out;
}

function carriedMessageKeys(items: JsonObject[], runs: Map<string, JsonObject>): Set<string> {
  const keys = new Set<string>();
  for (const item of items) {
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const id = entryIdOf(item);
    if (!id) continue;
    const runId = typeof item.runId === "string" ? item.runId : "";
    // A queued prompt whose cancelled run never started is not carried by the timeline; every
    // other shown message item is. This mirrors the projection search's cancelled-turn carve-out.
    if (item.inputIntent === "queued_turn" && typeof runs.get(runId)?.startedAt !== "string") continue;
    keys.add(`${id}\0${runId}`);
  }
  return keys;
}

/** Extracts the searchable user/assistant messages represented by a saved thread projection. */
export function extractSearchableMessages(
  projection: Record<string, unknown>,
  threadId: string,
  projectId: string,
): ExtractedMessage[] {
  const messages = messageRows(projection);
  const visible = sortedVisibleRows(projection);
  const items = turnItems(projection);
  const runs = runRows(projection);
  const carried = carriedMessageKeys([...items, ...visible.map((row) => objectOf(row.item)).filter((item): item is JsonObject => !!item)], runs);
  const out: ExtractedMessage[] = [];
  const seen = new Set<string>();

  const add = (
    source: "user" | "assistant",
    id: string | null,
    runId: string | null,
    rawText: unknown,
    attachments: unknown,
    createdAt: unknown,
    ordinal: number,
  ) => {
    if (typeof rawText !== "string") return;
    if (source === "user" && isAttachmentOnlyPrompt(rawText, attachments)) return;
    // Folded question answers render inside their question card, never as independent hits.
    if (isAsyncAnswerId(id)) return;
    const status = runId ? runs.get(runId)?.status : undefined;
    if (status === "rolled_back") return;
    if (status === "cancelled" && id && !carried.has(`${id}\0${runId ?? ""}`)) return;
    const key = id ?? `${source}:${ordinal}`;
    if (seen.has(key)) return;
    seen.add(key);
    const text = searchableText(rawText);
    if (!text.trim()) return;
    out.push({
      threadId,
      projectId,
      source,
      text,
      messageCreatedAt: stringOf(createdAt),
      ...(id ? { messageId: id } : {}),
      ordinal,
    });
  };

  if (messages.length > 0) {
    // The projection's message table is authoritative for cross-thread search; visibility only
    // decides whether a cancelled-turn message is still carried by the timeline.
    messages.forEach((message, index) => {
      const role = message.role;
      if (role !== "user" && role !== "assistant") return;
      const id = stringOf(message.id) ?? stringOf(message.messageId);
      const runId = typeof message.runId === "string" ? message.runId : null;
      add(role, id, runId, message.text, message.attachments, message.createdAt ?? message.updatedAt, index);
    });
  } else {
    // Older/minimal cache fixtures may carry only timeline items, sometimes by reference.
    const lookup = turnItemLookup(projection);
    visible.forEach((row, index) => {
      const item = resolveTimelineItem(row, lookup);
      if (!item || (item.type !== "user_message" && item.type !== "assistant_message")) return;
      const source = item.type === "user_message" ? "user" : "assistant";
      const id = entryIdOf(item);
      const runId = typeof item.runId === "string" ? item.runId : null;
      add(source, id, runId, item.text, item.attachments, item.startedAt ?? item.completedAt ?? item.updatedAt, index);
    });
  }
  return out.sort((a, b) => a.ordinal - b.ordinal);
}

export interface SavedProjectionSource {
  version(threadId: string): string;
  load(threadId: string, version: string): Record<string, unknown> | null | undefined;
}

export interface SavedThreadSearchOptions {
  query: string;
  candidates: readonly SavedSearchCandidate[];
  signal?: AbortSignal;
}

interface MessageCacheEntry {
  version: string;
  messages: ExtractedMessage[];
  chars: number;
}

/** Bounded, abortable cross-thread message search over saved projections. It never touches a VM. */
export class SavedThreadSearch {
  private readonly entries = new Map<string, MessageCacheEntry>();
  private cachedChars = 0;

  constructor(private readonly source: SavedProjectionSource) {}

  private static abort(signal?: AbortSignal): void {
    if (signal?.aborted) throw new SearchAbortError();
  }

  private messagesFor(candidate: SavedSearchCandidate): ExtractedMessage[] {
    const version = this.source.version(candidate.threadId);
    const hit = this.entries.get(candidate.threadId);
    if (hit?.version === version) {
      this.entries.delete(candidate.threadId);
      this.entries.set(candidate.threadId, hit);
      return hit.messages;
    }
    if (hit) this.cachedChars -= hit.chars;
    this.entries.delete(candidate.threadId);

    const projection = this.source.load(candidate.threadId, version);
    if (!projection) return [];
    const messages = extractSearchableMessages(projection, candidate.threadId, candidate.projectId);
    const chars = messages.reduce((total, message) => total + message.text.length, 0);
    if (chars > 0 && chars <= MESSAGE_CACHE_THREAD_CHARS) {
      const entry = { version, messages, chars };
      this.entries.set(candidate.threadId, entry);
      this.cachedChars += chars;
      while (this.cachedChars > MESSAGE_CACHE_TOTAL_CHARS && this.entries.size > 0) {
        const oldestKey = this.entries.keys().next().value as string | undefined;
        if (oldestKey === undefined) break;
        const oldest = this.entries.get(oldestKey);
        this.entries.delete(oldestKey);
        if (oldest) this.cachedChars -= oldest.chars;
      }
    }
    return messages;
  }

  async search(options: SavedThreadSearchOptions): Promise<SearchMatch[]> {
    const query = options.query;
    if (!query) return [];
    const preparedQuery = prepareSearchQuery(query);
    const matches: SearchMatch[] = [];
    let scanned = 0;
    for (const candidate of options.candidates) {
      SavedThreadSearch.abort(options.signal);
      let best: { message: ExtractedMessage; score: NonNullable<ReturnType<typeof scoreSearchText>> } | null = null;
      let bestQualityHits = 0;
      for (const message of this.messagesFor(candidate)) {
        const score = scorePreparedSearchText(message.text, preparedQuery);
        if (!score) continue;
        if (!best || score.quality > best.score.quality) bestQualityHits = 1;
        else if (score.quality === best.score.quality) bestQualityHits += 1;
        if (!best || compareScoredMessages(score, best.score, message, best.message) < 0) best = { message, score };
      }
      if (best) {
        matches.push({
          threadId: candidate.threadId,
          projectId: candidate.projectId,
          source: best.message.source,
          snippet: searchSnippet(best.message.text, best.score.offset),
          messageCreatedAt: best.message.messageCreatedAt,
          quality: best.score.quality,
          hits: bestQualityHits,
          ...(best.message.messageId ? { messageId: best.message.messageId } : {}),
        });
      }
      scanned += 1;
      if (scanned % 8 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        SavedThreadSearch.abort(options.signal);
      }
    }
    return matches;
  }
}

function compareScoredMessages(
  leftScore: { quality: number },
  rightScore: { quality: number },
  left: ExtractedMessage,
  right: ExtractedMessage,
): number {
  return (
    rightScore.quality - leftScore.quality ||
    Number(left.source !== "user") - Number(right.source !== "user") ||
    (right.messageCreatedAt ?? "").localeCompare(left.messageCreatedAt ?? "") ||
    left.ordinal - right.ordinal
  );
}

/** Sort comparator shared by Hub RPC merging and MCP message hits. */
export function compareSearchMatches(left: SearchMatch, right: SearchMatch): number {
  return (
    (right.quality ?? 0) - (left.quality ?? 0) ||
    Number(left.source !== "user") - Number(right.source !== "user") ||
    (right.messageCreatedAt ?? "").localeCompare(left.messageCreatedAt ?? "")
  );
}

export function dedupeSearchMatches<T extends { threadId: string }>(allMatches: readonly T[], limit: number): T[] {
  const seen = new Set<string>();
  const matches: T[] = [];
  for (const match of allMatches) {
    if (seen.has(match.threadId)) continue;
    seen.add(match.threadId);
    matches.push(match);
    if (matches.length >= limit) break;
  }
  return matches;
}

function normalizeFindInput(raw: unknown): OrchestrationV2SearchThreadInput {
  const obj = objectOf(raw);
  if (!obj || typeof obj.query !== "string") throw new SearchInputError("Missing search query");
  const query = obj.query.slice(0, 200);
  if (!query) throw new SearchInputError("Missing search query");
  const out: OrchestrationV2SearchThreadInput = { query };
  if (obj.index !== undefined) {
    if (!Number.isInteger(obj.index) || (obj.index as number) < 0) throw new SearchInputError("index must be a non-negative integer");
    out.index = obj.index as number;
  }
  if (obj.offset !== undefined) {
    if (!Number.isInteger(obj.offset)) throw new SearchInputError("offset must be an integer");
    out.offset = obj.offset as number;
  }
  if (obj.start !== undefined) {
    const start = objectOf(obj.start);
    const entryId = stringOf(start?.entryId);
    if (!start || !entryId || !Number.isInteger(start.occurrence) || (start.occurrence as number) < 0) {
      throw new SearchInputError("start must name an entryId and a non-negative occurrence");
    }
    const normalized: NonNullable<OrchestrationV2SearchThreadInput["start"]> = {
      entryId,
      occurrence: start.occurrence as number,
    };
    if (start.near !== undefined) {
      const near = objectOf(start.near);
      if (!near || typeof near.before !== "string" || typeof near.after !== "string") {
        throw new SearchInputError("start.near must contain before and after text");
      }
      normalized.near = { before: near.before.slice(0, 256), after: near.after.slice(0, 256) };
    }
    out.start = normalized;
  }
  return out;
}

function planTitleFromMarkdown(markdown: string): string | null {
  for (const line of markdown.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match?.[1]?.trim()) return match[1].replace(/[*_`]/g, "").trim();
    if (line.trim()) break;
  }
  return null;
}

function stripFirstPlanHeading(markdown: string): string {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  let index = 0;
  while (index < lines.length && !lines[index]!.trim()) index += 1;
  if (index < lines.length && /^\s{0,3}#{1,6}\s+/.test(lines[index]!)) lines.splice(index, 1);
  return lines.join("\n");
}

function documentFor(item: JsonObject, position: number): Omit<FindDocument, "count"> | null {
  const type = item.type;
  if (type !== "user_message" && type !== "assistant_message" && type !== "proposed_plan") return null;
  const entryId = entryIdOf(item);
  if (!entryId) return null;
  const markdown = type === "proposed_plan" ? item.markdown : item.text;
  let text = typeof markdown === "string" ? markdown : "";
  if (type === "assistant_message" && item.streaming !== true && text.trim().length === 0) text = "(empty response)";
  const segments =
    type === "user_message" && isAttachmentOnlyPrompt(text, item.attachments)
      ? []
      : type === "proposed_plan"
        ? [
            (typeof item.title === "string" && item.title.trim()) || planTitleFromMarkdown(text) || "Proposed plan",
            ...markdownToReadableSegments(stripFirstPlanHeading(text)),
          ]
        : markdownToReadableSegments(text);
  return {
    entryId,
    runId: typeof item.runId === "string" ? item.runId : null,
    segments,
    sourceLength: text.length,
    position,
  };
}

function turnItemLookup(projection: JsonObject): Map<string, JsonObject> {
  const lookup = new Map<string, JsonObject>();
  for (const item of turnItems(projection)) {
    const id = stringOf(item.id);
    if (id) lookup.set(id, item);
  }
  return lookup;
}

/**
 * Visible rows normally embed their item, but older cached snapshots may carry only the reference
 * fields. Hydrate those from the projection's turn-item table without letting the reference hide
 * fields the row does embed.
 */
function resolveTimelineItem(row: JsonObject, lookup: Map<string, JsonObject>): JsonObject | null {
  const embedded = objectOf(row.item);
  const sourceId = stringOf(row.sourceItemId) ?? (embedded ? stringOf(embedded.id) : null);
  const stored = sourceId ? lookup.get(sourceId) : undefined;
  if (!embedded) return stored ?? null;
  return stored ? { ...stored, ...embedded } : embedded;
}

function parseFindDocuments(projection: JsonObject): Array<Omit<FindDocument, "count">> {
  const visible = sortedVisibleRows(projection);
  const rawRows = visible.length > 0 ? visible : turnItems(projection);
  const lookup = turnItemLookup(projection);
  const rows = rawRows.flatMap((row) => {
    const item = resolveTimelineItem(row, lookup);
    return item ? [{ ...row, item }] : [];
  });
  const foldedRuns = foldedAnswerRuns([...rows, ...turnItems(projection)]);
  const out: Array<Omit<FindDocument, "count">> = [];
  rows.forEach((row, position) => {
    const item = objectOf(row.item) ?? row;
    const doc = documentFor(item, position);
    if (!doc) return;
    if (isFoldedTimelineAnswer(doc.entryId, doc.runId, foldedRuns)) return;
    out.push(doc);
  });
  return out;
}

function countSegments(segments: readonly string[], query: string): number {
  return segments.reduce((count, segment) => count + countOccurrences(segment, query), 0);
}

const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;

function sharedRun(left: string, leftStart: number, right: string, rightStart: number, step: 1 | -1): number {
  let shared = 0;
  let li = leftStart;
  let ri = rightStart;
  for (;;) {
    while (left[li] !== undefined && !LETTER_OR_NUMBER.test(left[li]!)) li += step;
    while (right[ri] !== undefined && !LETTER_OR_NUMBER.test(right[ri]!)) ri += step;
    if (left[li] === undefined || right[ri] === undefined || left[li] !== right[ri]) return shared;
    shared += 1;
    li += step;
    ri += step;
  }
}

function startOccurrence(segments: readonly string[], query: string, start: NonNullable<OrchestrationV2SearchThreadInput["start"]>): number {
  const near = start.near;
  if (!near) return start.occurrence;
  const allText = segments.join("\n");
  let best = { occurrence: 0, shared: 0 };
  let occurrence = 0;
  let segmentOffset = 0;
  for (const segment of segments) {
    const hits = occurrencesOf(segment, query);
    for (const hit of hits) {
      const absolute = segmentOffset + hit.index;
      const shared =
        sharedRun(near.before, near.before.length - 1, allText, absolute - 1, -1) +
        sharedRun(near.after, 0, allText, absolute + hit.length, 1);
      if (shared > best.shared) best = { occurrence, shared };
      occurrence += 1;
    }
    segmentOffset += segment.length + 1;
  }
  return best.occurrence;
}

function selectMatch(
  documents: readonly FindDocument[],
  input: OrchestrationV2SearchThreadInput,
): { totalMatches: number; activeIndex: number; document: FindDocument | null; occurrence: number } {
  const total = documents.reduce((count, doc) => count + doc.count, 0);
  let base = input.index ?? 0;
  if (input.index === undefined && input.start) {
    const startIndex = documents.findIndex((doc) => doc.entryId === input.start?.entryId);
    if (startIndex >= 0) {
      base = documents.slice(0, startIndex).reduce((count, doc) => count + doc.count, 0) + Math.min(input.start.occurrence, documents[startIndex]!.count);
      if (base >= total) base = 0;
    }
  }
  const active =
    input.index === undefined && total > 0
      ? ((base + (input.offset ?? 0)) % total + total) % total
      : Math.min(base, Math.max(0, total - 1));
  let remaining = active;
  for (const doc of documents) {
    if (remaining < doc.count) return { totalMatches: total, activeIndex: active, document: doc, occurrence: remaining };
    remaining -= doc.count;
  }
  return { totalMatches: total, activeIndex: active, document: null, occurrence: 0 };
}

function resultForSelection(
  selection: { totalMatches: number; activeIndex: number; document: FindDocument | null; occurrence: number },
  documents: readonly FindDocument[],
  snapshotSequence: number,
): OrchestrationV2SearchThreadResult {
  let start = 0;
  const navigation = documents.flatMap(({ entryId, runId, count }) => {
    const row = { entryId, runId, startIndex: start, count };
    start += count;
    return count > 0 ? [row] : [];
  });
  const activeNavigationIndex = Math.max(0, navigation.findIndex((row) => row.entryId === selection.document?.entryId));
  const window =
    navigation.length <= 17
      ? navigation
      : Array.from({ length: 17 }, (_, index) => navigation[(activeNavigationIndex + index - 8 + navigation.length) % navigation.length]!);
  return {
    snapshotSequence,
    totalMatches: selection.totalMatches,
    activeIndex: selection.activeIndex,
    navigation: window,
    match:
      selection.document === null
        ? null
        : { entryId: selection.document.entryId, runId: selection.document.runId, occurrence: selection.occurrence },
  };
}

interface ParsedFindCache {
  threadId: string;
  version: string;
  documents: Array<Omit<FindDocument, "count">>;
}

/** In-thread find over one saved projection, with a one-thread parsed-document cache. */
export class SavedThreadFind {
  private cached: ParsedFindCache | null = null;

  constructor(private readonly source: SavedProjectionSource) {}

  private documentsFor(threadId: string, version: string): Array<Omit<FindDocument, "count">> | null {
    if (this.cached?.threadId === threadId && this.cached.version === version) return this.cached.documents;
    const projection = this.source.load(threadId, version);
    if (!projection) {
      if (this.cached?.threadId === threadId) this.cached = null;
      return null;
    }
    const documents = parseFindDocuments(projection);
    const chars = documents.reduce(
      (total, doc) => total + doc.sourceLength + doc.segments.reduce((sum, segment) => sum + segment.length, 0),
      0,
    );
    this.cached =
      documents.length <= FIND_CACHE_MAX_DOCUMENTS && chars <= FIND_CACHE_MAX_CHARS ? { threadId, version, documents } : null;
    return documents;
  }

  find(
    threadId: string,
    rawInput: unknown,
    snapshotSequence: number,
  ): OrchestrationV2SearchThreadResult | null {
    const version = this.source.version(threadId);
    const input = normalizeFindInput(rawInput);
    const parsed = this.documentsFor(threadId, version);
    if (parsed === null) return null;
    const documents: FindDocument[] = parsed.map((doc) => ({ ...doc, count: countSegments(doc.segments, input.query) }));
    let effectiveInput = input;
    if (input.start?.near) {
      const active = documents.find((doc) => doc.entryId === input.start?.entryId);
      if (active) {
        effectiveInput = {
          ...input,
          start: { entryId: input.start.entryId, occurrence: startOccurrence(active.segments, input.query, input.start) },
        };
      }
    }
    return resultForSelection(selectMatch(documents, effectiveInput), documents, snapshotSequence);
  }
}

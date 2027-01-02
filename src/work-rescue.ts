import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactForLog } from "./hub-wake.ts";
import { shellQuote } from "./providers/boat-api.ts";
import { sandboxTraits, type SandboxProvider } from "./providers/types.ts";

/**
 * Keeps a copy of the Git work a chat VM has not pushed, so deleting that VM to free a slot loses none of it.
 *
 * The VM is asked right before it stops, while it still answers: waking it later, when a new chat needs
 * its slot, would make that chat wait. Unpushed commits, stashes and uncommitted changes go into one Git
 * bundle under `<stateDir>/rescues/` (dir 0700, file 0600). A VM found with nothing to push drops its copy.
 *
 * Nothing the user sees changes in the VM: uncommitted files are staged in a throwaway index and the
 * temporary refs are deleted. File names and contents never reach logs, state or command output.
 */

/** What the last check before a stop found. `at-risk`: there is unpushed work and it could not be copied. */
export type UnsavedWorkState = "clean" | "saved" | "at-risk" | "unknown";

export interface UnsavedWork {
  state: UnsavedWorkState;
  checkedAt: string;
}

/** What the VM's watchdog found right before it asked for a stop (`checkGitDirty` in `scripts/watchdog.mjs`). */
export interface UnsavedWorkReport {
  dirty: boolean;
  unpushed: boolean;
  stashed: boolean;
  /** Git failed or ran out of time somewhere: the rest is not proof of a clean VM. */
  unknown: boolean;
  /** Found in repositories below a project folder that is not one itself, which this copy does not cover. */
  nested: boolean;
}

/** Null when the event reports nothing unsaved, or comes from a watchdog that does not say. */
export function parseUnsavedWorkReport(detail: Record<string, unknown> | undefined): UnsavedWorkReport | null {
  const is = (key: keyof UnsavedWorkReport) => detail?.[key] === true;
  const report = { dirty: is("dirty"), unpushed: is("unpushed"), stashed: is("stashed"), unknown: is("unknown"), nested: is("nested") };
  return report.dirty || report.unpushed || report.stashed || report.unknown ? report : null;
}

export function describeUnsavedWorkReport(report: UnsavedWorkReport): string {
  return [
    report.dirty && "uncommitted changes",
    report.unpushed && "unpushed commits",
    report.stashed && "stashed changes",
    report.unknown && "Git work that could not be checked",
  ]
    .filter(Boolean)
    .join(" & ");
}

/**
 * The check before a stop, corrected by the watchdog's report where it looked at less. Otherwise the check
 * wins: it also asks the remote, so it knows a branch was pushed when the clone does not.
 */
export function reconcileUnsavedWork(work: UnsavedWork | null, report: UnsavedWorkReport | null): UnsavedWork | null {
  if (!work || !report) return work;
  const found = report.dirty || report.unpushed || report.stashed;
  if (found && (work.state === "unknown" || (work.state === "clean" && report.nested))) return { ...work, state: "at-risk" };
  if (work.state === "clean" && report.unknown) return { ...work, state: "unknown" };
  return work;
}

export interface RescueRecord {
  sandboxId: string;
  project: string;
  threadIds: string[];
  savedAt: string;
  commits: number;
  dirtyWorktrees: number;
  /** The untracked files were too large together: those of 1 MiB or more are not in the bundle. */
  untrackedOmitted: boolean;
  bytes: number;
}

export interface WorkRescueOptions {
  enabled?: boolean;
  /** Largest bundle copied out of a VM. */
  maxBundleBytes?: number;
  /** Above this total, untracked files of 1 MiB or more are left out of the bundle. */
  maxUntrackedBytes?: number;
  /** Oldest copies are deleted above this total. */
  maxTotalBytes?: number;
  keepMs?: number;
  timeoutSecs?: number;
}

const MIB = 1024 * 1024;
const DAY_MS = 24 * 3_600_000;
const REMOTE_DIR = ".t3-sentinel/rescue";
const RESULT_PREFIX = "T3_RESCUE ";
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** How long the VM waits for its Git remote to say which commits it has; part of the script's `timeoutSecs`. */
const REMOTE_CHECK_SECS = 10;

/** InstaBox serves VM files at about 350 KB/s; a copy gets the time it needs at a slower rate than that. */
const MIN_DOWNLOAD_BYTES_PER_SEC = 250_000;

/** How long the idle sweep keeps a sleeping VM whose work could not be copied. */
export const AT_RISK_KEEP_MS = 7 * DAY_MS;

/**
 * Prints one `T3_RESCUE {json}` line: `clean`, `saved` (the bundle is at `remotePath`), or `too-large`.
 * Any other outcome (no line, non-zero exit) is a failed check.
 */
export function buildRescueScript(opts: { workdir: string; fileName: string; maxBundleBytes: number; maxUntrackedBytes: number }): string {
  return `set -u
W=${shellQuote(opts.workdir)}
OUT="$HOME/${REMOTE_DIR}/"${shellQuote(opts.fileName)}
say() { printf '${RESULT_PREFIX}%s\\n' "$1"; }
if ! git -C "$W" rev-parse --git-dir >/dev/null 2>&1; then
  # A repository Git cannot read is not a clean one: fail the check and keep the previous copy
  [ -e "$W/.git" ] && exit 1
  say '{"state":"clean"}'; exit 0
fi
export GIT_OPTIONAL_LOCKS=0 GIT_AUTHOR_NAME=t3-sentinel GIT_AUTHOR_EMAIL=t3-sentinel@localhost
export GIT_COMMITTER_NAME=t3-sentinel GIT_COMMITTER_EMAIL=t3-sentinel@localhost
TMP=$(mktemp -d) || exit 1
drop_refs() { git -C "$W" for-each-ref --format='delete %(refname)' refs/t3-rescue | git -C "$W" update-ref --stdin; }
trap 'drop_refs; rm -rf "$TMP"' EXIT
drop_refs
n=0; dirty=0; omitted=false
git -C "$W" worktree list --porcelain | sed -n 's/^worktree //p' > "$TMP/worktrees"
while IFS= read -r wt; do
  [ -d "$wt" ] || continue
  head=$(git -C "$wt" rev-parse -q --verify HEAD) || continue
  n=$((n + 1))
  git -C "$W" update-ref "refs/t3-rescue/head-$n" "$head" || exit 1
  changes=$(git -C "$wt" status --porcelain) || exit 1
  [ -n "$changes" ] || continue
  dirty=$((dirty + 1))
  index="$TMP/index-$n"
  cp "$(git -C "$wt" rev-parse --path-format=absolute --git-path index)" "$index" 2>/dev/null || true
  untracked=$(cd "$wt" && git ls-files --others --exclude-standard -z | xargs -0 -r stat -c %s -- 2>/dev/null | awk '{s += $1} END {printf "%.0f", s}')
  if [ "\${untracked:-0}" -le ${opts.maxUntrackedBytes} ]; then
    GIT_INDEX_FILE="$index" git -C "$wt" add -A -- . >/dev/null 2>&1 || exit 1
  else
    omitted=true
    (cd "$wt" && git ls-files --others --exclude-standard -z | sed -z 's|^|./|' |
      xargs -0 -r sh -c 'find "$@" -maxdepth 0 -type f -size -2048 -print0' _) > "$TMP/small-$n"
    GIT_INDEX_FILE="$index" git -C "$wt" add -u -- . >/dev/null 2>&1 || exit 1
    if [ -s "$TMP/small-$n" ]; then
      GIT_INDEX_FILE="$index" git -C "$wt" add --pathspec-from-file="$TMP/small-$n" --pathspec-file-nul >/dev/null 2>&1 || exit 1
    fi
  fi
  tree=$(GIT_INDEX_FILE="$index" git -C "$wt" write-tree) || exit 1
  commit=$(git -C "$wt" commit-tree "$tree" -p "$head" -m "Uncommitted work saved by t3-sentinel") || exit 1
  git -C "$W" update-ref "refs/t3-rescue/uncommitted-$n" "$commit" || exit 1
done < "$TMP/worktrees"
s=0
git -C "$W" stash list --format=%H 2>/dev/null | head -20 > "$TMP/stashes"
while IFS= read -r stash; do
  s=$((s + 1)); git -C "$W" update-ref "refs/t3-rescue/stash-$s" "$stash" || exit 1
done < "$TMP/stashes"
commits=$(git -C "$W" rev-list --count --branches --glob='refs/t3-rescue/*' --not --remotes) || exit 1
# A clone that only tracks main has no remote-tracking ref for another branch it pushed or fetched, so its
# commits still count here. Ask the remote which ones it already has; what it does not answer for is copied.
: > "$TMP/known"
if [ "$commits" -gt 0 ]; then
  deadline=$(($(date +%s) + ${REMOTE_CHECK_SECS}))
  # One tip per request: Git fails the whole answer when one tip is an ancestor of another
  for tip in $(git -C "$W" merge-base --independent $(git -C "$W" for-each-ref --format='%(objectname)' refs/heads refs/t3-rescue)); do
    left=$((deadline - $(date +%s)))
    [ "$left" -gt 0 ] || break
    GIT_TERMINAL_PROMPT=0 timeout "$left" git -C "$W" fetch --negotiate-only --negotiation-tip="$tip" origin > "$TMP/acked" 2>/dev/null || continue
    sed -n 's/^[0-9a-f][0-9a-f]*$/^&/p' "$TMP/acked" >> "$TMP/known"
  done
  commits=$(git -C "$W" rev-list --count --branches --glob='refs/t3-rescue/*' --not --remotes --stdin < "$TMP/known") || exit 1
fi
if [ "$commits" -eq 0 ]; then say '{"state":"clean"}'; exit 0; fi
(umask 077 && mkdir -p "$HOME/${REMOTE_DIR}") && chmod 700 "$HOME/${REMOTE_DIR}" || exit 1
(umask 077 && git -C "$W" bundle create "$OUT" --branches --glob='refs/t3-rescue/*' --not --remotes --stdin < "$TMP/known" >/dev/null 2>&1) || { rm -f "$OUT"; exit 1; }
bytes=$(stat -c %s "$OUT") || exit 1
if [ "$bytes" -gt ${opts.maxBundleBytes} ]; then rm -f "$OUT"; say '{"state":"too-large"}'; exit 0; fi
say "{\\"state\\":\\"saved\\",\\"commits\\":$commits,\\"dirtyWorktrees\\":$dirty,\\"untrackedOmitted\\":$omitted,\\"bytes\\":$bytes}"
`;
}

type ScriptResult =
  | { state: "clean" }
  | { state: "too-large" }
  | { state: "saved"; commits: number; dirtyWorktrees: number; untrackedOmitted: boolean; bytes: number };

export function parseRescueResult(stdout: string): ScriptResult | null {
  const line = stdout.split(/\r?\n/).filter((l) => l.startsWith(RESULT_PREFIX)).at(-1);
  if (!line) return null;
  try {
    const raw = JSON.parse(line.slice(RESULT_PREFIX.length)) as Record<string, unknown>;
    if (raw.state === "clean" || raw.state === "too-large") return { state: raw.state };
    const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    if (raw.state !== "saved" || !count(raw.commits) || !count(raw.dirtyWorktrees) || !count(raw.bytes) || raw.bytes === 0) return null;
    return {
      state: "saved",
      commits: raw.commits,
      dirtyWorktrees: raw.dirtyWorktrees,
      untrackedOmitted: raw.untrackedOmitted === true,
      bytes: raw.bytes,
    };
  } catch {
    return null;
  }
}

export class WorkRescue {
  readonly dir: string;
  private readonly enabled: boolean;
  private readonly maxBundleBytes: number;
  private readonly maxUntrackedBytes: number;
  private readonly maxTotalBytes: number;
  private readonly keepMs: number;
  private readonly timeoutSecs: number;

  constructor(
    stateDir: string,
    private readonly provider: SandboxProvider,
    opts: WorkRescueOptions = {},
  ) {
    this.dir = join(stateDir, "rescues");
    this.enabled = opts.enabled !== false;
    this.maxBundleBytes = opts.maxBundleBytes ?? 50 * MIB;
    this.maxUntrackedBytes = opts.maxUntrackedBytes ?? 25 * MIB;
    this.maxTotalBytes = opts.maxTotalBytes ?? 512 * MIB;
    this.keepMs = opts.keepMs ?? 14 * DAY_MS;
    this.timeoutSecs = opts.timeoutSecs ?? 30;
  }

  /** Checks a running VM and copies its unpushed work out. Never throws. Null when the check is off. */
  async capture(sb: { sandboxId: string; project: string; threadIds: string[] }, workdir: string): Promise<UnsavedWork | null> {
    if (!this.enabled || !this.provider.download || !sandboxTraits(this.provider, sb.sandboxId).canDownload || !SAFE_ID_RE.test(sb.sandboxId)) return null;
    const result = (state: UnsavedWorkState): UnsavedWork => ({ state, checkedAt: new Date().toISOString() });
    const fileName = `${sb.sandboxId}.bundle`;
    let found: ScriptResult | null = null;
    try {
      const script = buildRescueScript({
        workdir,
        fileName,
        maxBundleBytes: this.maxBundleBytes,
        maxUntrackedBytes: this.maxUntrackedBytes,
      });
      const res = await this.provider.exec(sb.sandboxId, script, this.timeoutSecs);
      found = res.exitCode === 0 ? parseRescueResult(res.stdout) : null;
      if (!found) {
        console.warn(`[rescue] could not check ${sb.sandboxId} (${sb.project}) for unpushed work (exit ${res.exitCode})`);
        return result("unknown");
      }
      if (found.state === "clean") {
        this.remove(sb.sandboxId);
        return result("clean");
      }
      if (found.state === "too-large") {
        console.warn(`[rescue] ${sb.sandboxId} (${sb.project}) has unpushed work too large to copy; it is not deleted to free a slot`);
        return result("at-risk");
      }
      await this.store(sb, fileName, found);
      console.log(
        `[rescue] saved unpushed work of ${sb.sandboxId} (${sb.project}): ${found.commits} commit(s), ` +
          `${found.dirtyWorktrees} worktree(s) with uncommitted changes, ${found.bytes} bytes` +
          (found.untrackedOmitted ? "; large untracked files left out" : ""),
      );
      return result("saved");
    } catch (err) {
      const size = found?.state === "saved" ? ` (${found.bytes} bytes)` : "";
      console.warn(`[rescue] saving unpushed work of ${sb.sandboxId} (${sb.project})${size} failed: ${redactForLog(err)}`);
      return result(found?.state === "saved" ? "at-risk" : "unknown");
    } finally {
      if (found?.state === "saved") {
        await this.provider.exec(sb.sandboxId, `rm -f "$HOME/${REMOTE_DIR}/"${shellQuote(fileName)}`, 10).catch(() => {});
      }
    }
  }

  private async store(
    sb: { sandboxId: string; project: string; threadIds: string[] },
    fileName: string,
    found: Extract<ScriptResult, { state: "saved" }>,
  ): Promise<void> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const tmp = join(this.dir, `.download-${randomBytes(6).toString("hex")}.tmp`);
    try {
      closeSync(openSync(tmp, "wx", 0o600));
      const downloadSecs = Math.max(this.timeoutSecs, Math.ceil(found.bytes / MIN_DOWNLOAD_BYTES_PER_SEC));
      await this.provider.download!(sb.sandboxId, `~/${REMOTE_DIR}/${fileName}`, tmp, downloadSecs);
      chmodSync(tmp, 0o600);
      const size = statSync(tmp).size;
      if (size !== found.bytes) throw new Error(`the copy has ${size} bytes, expected ${found.bytes}`);
      const record: RescueRecord = {
        sandboxId: sb.sandboxId,
        project: sb.project,
        threadIds: [...sb.threadIds],
        savedAt: new Date().toISOString(),
        commits: found.commits,
        dirtyWorktrees: found.dirtyWorktrees,
        untrackedOmitted: found.untrackedOmitted,
        bytes: found.bytes,
      };
      // The bundle first: a record without its bundle would promise a copy that is not there
      renameSync(tmp, this.bundlePath(sb.sandboxId));
      const recordTmp = `${tmp}.json`;
      writeFileSync(recordTmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      renameSync(recordTmp, this.recordPath(sb.sandboxId));
    } finally {
      rmSync(tmp, { force: true });
    }
    this.prune();
  }

  bundlePath(sandboxId: string): string {
    return join(this.dir, `${sandboxId}.bundle`);
  }

  private recordPath(sandboxId: string): string {
    return join(this.dir, `${sandboxId}.json`);
  }

  private remove(sandboxId: string): void {
    rmSync(this.recordPath(sandboxId), { force: true });
    rmSync(this.bundlePath(sandboxId), { force: true });
  }

  /** Saved copies, newest first. */
  list(): RescueRecord[] {
    if (!existsSync(this.dir)) return [];
    const out: RescueRecord[] = [];
    for (const name of readdirSync(this.dir)) {
      if (name.startsWith(".") || !name.endsWith(".json")) continue;
      try {
        const record = JSON.parse(readFileSync(join(this.dir, name), "utf8")) as RescueRecord;
        if (`${record.sandboxId}.json` === name && existsSync(this.bundlePath(record.sandboxId))) out.push(record);
      } catch {
        // An unreadable record is skipped; its bundle stays on disk
      }
    }
    return out.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  /** Deletes copies past `keepMs`, then the oldest ones above `maxTotalBytes`. Returns how many were deleted. */
  prune(now = Date.now()): number {
    let total = 0;
    let removed = 0;
    for (const record of this.list()) {
      total += record.bytes;
      const age = now - Date.parse(record.savedAt);
      if (age <= this.keepMs && total <= this.maxTotalBytes) continue;
      total -= record.bytes;
      this.remove(record.sandboxId);
      removed++;
    }
    if (removed > 0) console.log(`[rescue] deleted ${removed} old copies of unpushed work`);
    return removed;
  }
}

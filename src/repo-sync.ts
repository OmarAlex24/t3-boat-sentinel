import { createHash } from "node:crypto";
import { withoutRemoteUrlCredentials } from "./repository-identity.ts";

/**
 * Moves a FRESH chat VM's project checkout to the remote's current default branch before T3 starts,
 * so a chat never works on code as old as its snapshot. Only for a VM just created from a snapshot,
 * which holds no user work: the bake may have left the tree dirty (lockfiles, generated files) or
 * on an older commit, and both are discarded. Ignored files (node_modules, build caches) are kept.
 *
 * The script prints one JSON line with SHAs, the branch name and a count, never a path, a remote
 * URL or git's own output (which can carry a token in a URL).
 */

export type RepoSyncSkipReason = "no-workdir" | "not-a-repository" | "not-repo-root" | "no-origin";
export type RepoSyncFailReason = "fetch-failed" | "no-default-branch" | "out-of-time" | "reset-failed" | "exec-failed" | "timeout" | "no-result";

export type RepoSyncResult =
  | { status: "synced"; from: string | null; to: string; branch: string; discarded: number; originVerified?: boolean }
  | { status: "skipped"; reason: RepoSyncSkipReason }
  | { status: "failed"; reason: RepoSyncFailReason };

/** Extra skip/failure reasons inferred by the Hub around the repo-sync script, never from raw Git output. */
export type GitCheckoutSkipReason = RepoSyncSkipReason | "sync-disabled";
export type GitCheckoutFailReason = RepoSyncFailReason | "recovery-failed";
export type GitCheckoutUnverifiedReason = "origin-unverified" | "recovery-clone-unverified" | "fallback-clone-unverified";
export type GitCheckoutReason = GitCheckoutSkipReason | GitCheckoutFailReason | GitCheckoutUnverifiedReason;

/**
 * The safe, minimal checkout fact Sentinel may persist and expose for a fresh Hub VM. `sha` is the
 * short form of the already validated post-sync SHA and is present only for `synced`.
 */
export interface GitCheckoutOutcome {
  status: "synced" | "skipped" | "failed" | "unverified";
  reason: GitCheckoutReason | null;
  sha?: string;
}

const SKIP_REASONS = new Set<string>(["no-workdir", "not-a-repository", "not-repo-root", "no-origin"]);
const CHECKOUT_SKIP_REASONS = new Set<string>([...SKIP_REASONS, "sync-disabled"]);
const CHECKOUT_FAIL_REASONS = new Set<string>([
  "fetch-failed",
  "no-default-branch",
  "out-of-time",
  "reset-failed",
  "exec-failed",
  "timeout",
  "no-result",
  "recovery-failed",
]);
const CHECKOUT_UNVERIFIED_REASONS = new Set<string>(["origin-unverified", "recovery-clone-unverified", "fallback-clone-unverified"]);
const SHORT_SHA_RE = /^[0-9a-f]{7}$/;

/** Narrows a persisted/in-memory checkout outcome to the enumerated shapes the API may return. */
export function sanitizeGitCheckoutOutcome(value: unknown): GitCheckoutOutcome | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { status?: unknown; reason?: unknown; sha?: unknown };
  if (raw.status === "synced") {
    return raw.reason === null && typeof raw.sha === "string" && SHORT_SHA_RE.test(raw.sha)
      ? { status: "synced", reason: null, sha: raw.sha }
      : null;
  }
  if (raw.sha !== undefined || typeof raw.reason !== "string") return null;
  if (raw.status === "skipped" && CHECKOUT_SKIP_REASONS.has(raw.reason)) {
    return { status: "skipped", reason: raw.reason as GitCheckoutSkipReason };
  }
  if (raw.status === "failed" && CHECKOUT_FAIL_REASONS.has(raw.reason)) {
    return { status: "failed", reason: raw.reason as GitCheckoutFailReason };
  }
  if (raw.status === "unverified" && CHECKOUT_UNVERIFIED_REASONS.has(raw.reason)) {
    return { status: "unverified", reason: raw.reason as GitCheckoutUnverifiedReason };
  }
  return null;
}

/** Converts the repo-sync script's validated result into the minimal fact persisted for a Hub project. */
export function gitCheckoutOutcomeFromRepoSync(result: RepoSyncResult): GitCheckoutOutcome {
  if (result.status === "synced" && result.originVerified === false) return { status: "unverified", reason: "origin-unverified" };
  if (result.status === "synced") return { status: "synced", reason: null, sha: result.to.slice(0, 7) };
  return result.status === "skipped"
    ? { status: "skipped", reason: result.reason }
    : { status: "failed", reason: result.reason };
}

/**
 * Unstable configuration inputs for one environment-local project identity. The hash lets Sentinel
 * recognize when a stored checkout belongs to another repository, workdir, Git profile or project
 * incarnation without ever persisting the repository URL or profile name in the checkout record.
 */
export function gitCheckoutFingerprint(input: {
  projectKey: string;
  projectId: string;
  repo?: string;
  workdir: string;
  gitProfile?: string | null;
  syncEnabled: boolean;
}): string {
  // Keep the exact repository spelling significant (only credentials/query are stripped): hashing is
  // non-reversible, and treating two textual remotes as different is safer than retaining a stale result.
  const fingerprintRepo = input.repo?.trim() ? withoutRemoteUrlCredentials(input.repo.trim()) : "";
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.projectKey,
        input.projectId,
        fingerprintRepo,
        input.workdir,
        input.gitProfile ?? "",
        input.syncEnabled ? 1 : 0,
      ]),
    )
    .digest("hex");
}

const FAIL_REASONS = new Set<string>(["fetch-failed", "no-default-branch", "out-of-time", "reset-failed"]);
const SHA_RE = /^[0-9a-f]{7,64}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Marker in the script, so tests (and logs of exec calls) can tell it apart. */
export const REPO_SYNC_MARKER = "t3-sentinel-repo-sync";

/** POSIX shell shared by fresh sync and generated setup commands. Leaves $branch and $def for checkout. */
export function buildDefaultBranchFetchScript(mode: "sync" | "setup"): string {
  const git = mode === "sync" ? "bounded git" : "git";
  const noDefault = mode === "sync" ? "out failed no-default-branch" : "exit 1";
  const failed = mode === "sync" ? "out failed fetch-failed" : "exit 1";
  return `read_default() { def=$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true); }
select_branch() {
  case "$def" in origin/*) candidate=\${def#origin/} ;; *) return 1 ;; esac
  case "$candidate" in ''|-*|HEAD|*[!A-Za-z0-9._/-]*) return 1 ;; esac
  [ "\${#candidate}" -le 200 ] && git check-ref-format "refs/heads/$candidate" >/dev/null 2>&1 || return 1
  branch=$candidate
}
fetch_branch() {
  ${git} fetch --quiet --no-tags origin "+refs/heads/$branch:refs/remotes/origin/$branch" >/dev/null 2>&1
}
read_default
if [ -z "$def" ]; then
  ${git} remote set-head origin --auto >/dev/null 2>&1 || true
  read_default
fi
select_branch || ${noDefault}
if ! fetch_branch; then
  previous=$branch
  if ${git} remote set-head origin --auto >/dev/null 2>&1; then
    read_default
  else
    # set-head needs an existing tracking ref. A renamed branch can be new to the snapshot.
    ref=$(${git} ls-remote --symref origin HEAD 2>/dev/null | awk '$1 == "ref:" && $3 == "HEAD" {print $2}')
    case "$ref" in refs/heads/*) def="origin/\${ref#refs/heads/}" ;; *) ${failed} ;; esac
  fi
  select_branch && [ "$branch" != "$previous" ] && fetch_branch || ${failed}
  git symbolic-ref refs/remotes/origin/HEAD "refs/remotes/$def" >/dev/null 2>&1 || ${failed}
  # Update only a single-branch clone's old refspec so the new branch can track its upstream.
  if [ "$(git config --get-all remote.origin.fetch 2>/dev/null)" = "+refs/heads/$previous:refs/remotes/origin/$previous" ]; then
    git config remote.origin.fetch "+refs/heads/$branch:refs/remotes/origin/$branch" >/dev/null 2>&1 || ${failed}
  fi
fi`;
}

/**
 * @param workdir the project checkout (must be the repo root, or nothing happens)
 * @param budgetSecs no step that changes the tree starts after this many seconds: if the Hub gave up
 *   waiting, a late fetch must not reset files while the next boot step uses them
 * @param keepPaths absolute paths sentinel placed inside the workdir; `git clean` keeps them
 * @param expectedRepo when set, attest the configured origin without logging it or expanding Git proxy rewrites
 */
export function buildRepoSyncScript(workdir: string, budgetSecs: number, keepPaths: string[] = [], expectedRepo?: string): string {
  // Compare the raw Git config before insteadOf routing. Never embed a URL in the script or its output.
  // A different spelling or a missing checksum tool only leaves the diagnostic unverified.
  const originDigest = expectedRepo
    ? createHash("sha256").update(withoutRemoteUrlCredentials(expectedRepo.trim()) + "\n").digest("hex")
    : null;
  const budget = Math.max(1, Math.floor(budgetSecs));
  const excludes = keepPaths
    .filter((p) => p.startsWith(`${workdir}/`) && p.length > workdir.length + 1)
    .map((p) => `-e ${shellQuote(`/${p.slice(workdir.length + 1)}`)}`)
    .join(" ");
  return `# ${REPO_SYNC_MARKER}
set -u
# Never prompt (no TTY here); credentials come from the VM's own git config, as for T3's Pull
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never
BUDGET=${budget}
from="" to="" branch="" discarded=0 originVerified=false
out() { printf '{"status":"%s","reason":"%s","from":"%s","to":"%s","branch":"%s","discarded":%s,"originVerified":%s}\\n' "$1" "$2" "$from" "$to" "$branch" "$discarded" "$originVerified"; exit 0; }
left() { r=$((BUDGET - SECONDS)); [ "$r" -lt 1 ] && r=1; echo "$r"; }
bounded() { s=$(left); if command -v timeout >/dev/null 2>&1; then timeout "$s" "$@"; else "$@"; fi; }
cd ${shellQuote(workdir)} 2>/dev/null || out skipped no-workdir
top=$(git rev-parse --show-toplevel 2>/dev/null) || out skipped not-a-repository
[ "$top" = "$(pwd -P)" ] || out skipped not-repo-root
git remote get-url origin >/dev/null 2>&1 || out skipped no-origin
from=$(git rev-parse -q --verify HEAD 2>/dev/null || true)
${buildDefaultBranchFetchScript("sync")}
[ "$SECONDS" -lt "$BUDGET" ] || out failed out-of-time
changed=$(git status --porcelain --untracked-files=no 2>/dev/null | wc -l | tr -d ' ')
stray=$(git clean -n -d ${excludes} 2>/dev/null | wc -l | tr -d ' ')
discarded=$((changed + stray))
git checkout -q -f -B "$branch" "$def" >/dev/null 2>&1 || out failed reset-failed
git reset -q --hard "$def" >/dev/null 2>&1 || out failed reset-failed
git clean -q -f -d ${excludes} >/dev/null 2>&1 || out failed reset-failed
to=$(git rev-parse HEAD 2>/dev/null)
${originDigest ? `checksum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; }
digest=$(git config --get-all remote.origin.url 2>/dev/null | checksum 2>/dev/null)
[ "\${digest%% *}" = "${originDigest}" ] && originVerified=true` : ""}
out synced ""
`;
}

/** Reads the script's last JSON line; anything unexpected is a failure, never a thrown error. */
export function parseRepoSyncOutput(stdout: string, verifyOrigin = false): RepoSyncResult {
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.trimStart().startsWith("{"));
  if (!line) return { status: "failed", reason: "no-result" };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return { status: "failed", reason: "no-result" };
  }
  const reason = String(raw.reason ?? "");
  if (raw.status === "skipped" && SKIP_REASONS.has(reason)) return { status: "skipped", reason: reason as RepoSyncSkipReason };
  if (raw.status === "failed" && FAIL_REASONS.has(reason)) return { status: "failed", reason: reason as RepoSyncFailReason };
  if (raw.status === "synced" && typeof raw.to === "string" && SHA_RE.test(raw.to) && typeof raw.branch === "string" && BRANCH_RE.test(raw.branch)) {
    const from = typeof raw.from === "string" && SHA_RE.test(raw.from) ? raw.from : null;
    const discarded = Number(raw.discarded);
    return {
      status: "synced", from, to: raw.to, branch: raw.branch,
      discarded: Number.isFinite(discarded) && discarded >= 0 ? discarded : 0,
      ...(verifyOrigin ? { originVerified: raw.originVerified === true } : {}),
    };
  }
  return { status: "failed", reason: "no-result" };
}

/** One log line, safe to print: SHAs, branch, counts and fixed reasons only. */
export function describeRepoSync(project: string, sandboxId: string, r: RepoSyncResult): string {
  if (r.status === "synced") {
    const from = r.from ? r.from.slice(0, 7) : "none";
    const moved = from === r.to.slice(0, 7) ? `already at ${r.to.slice(0, 7)}` : `${from} -> ${r.to.slice(0, 7)}`;
    return `[sync] ${project} on ${sandboxId}: origin/${r.branch} ${moved}, ${r.discarded} file(s) from the snapshot discarded`;
  }
  if (r.status === "skipped") return `[sync] ${project} on ${sandboxId}: skipped (${r.reason})`;
  return `[sync] ${project} on ${sandboxId}: failed (${r.reason}); this chat starts on the snapshot's code`;
}

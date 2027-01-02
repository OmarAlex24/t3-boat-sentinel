import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WATCHDOG_SCRIPT, loadWatchdogDeclarations } from "./testing/watchdog-script.ts";

interface Report {
  dirty: boolean;
  unpushed: boolean;
  stashed: boolean;
  unknown: boolean;
  nested: boolean;
}

const CLEAN: Report = { dirty: false, unpushed: false, stashed: false, unknown: false, nested: false };

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(["git", "-c", "user.name=dev", "-c", "user.email=dev@example.com", ...args], { cwd });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

const commit = (repo: string) => git(repo, "commit", "-q", "--allow-empty", "-m", "work");

/** A clone with everything pushed, in `<root>/<name>`. */
function pushedClone(name = "app"): { root: string; repo: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "watchdog-git-")));
  roots.push(root);
  const repo = join(root, name);
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", "origin.git", repo);
  git(repo, "checkout", "-q", "-B", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  git(repo, "push", "-q", "-u", "origin", "main");
  return { root, repo };
}

function check(projectWorkdir: string | null, consts: Record<string, unknown> = {}): Promise<Report> {
  const names = ["GIT_CMD_TIMEOUT_MS", "GIT_CHECK_BUDGET_MS", "GIT_MAX_CHECKOUTS", "GIT_SCAN_MAX_DEPTH", "GIT_SCAN_MAX_DIRS"].filter(
    (name) => !(name in consts),
  );
  const fns = loadWatchdogDeclarations<{ checkGitDirty: () => Promise<Report> }>(
    [...names, "runGit", "parseGitWorktrees", "inspectGitRepo", "findNestedGitRepos", "checkGitDirty"],
    { config: { projectWorkdir }, execFile, existsSync, realpathSync, readdir, dirname, join, ...consts },
  );
  return fns.checkGitDirty();
}

describe("watchdog unsaved work check", () => {
  test("a pushed clone is clean, and so are its pushed worktrees", async () => {
    const { root, repo } = pushedClone();
    git(repo, "worktree", "add", "-q", "-b", "feature", join(root, "wt"));
    expect(await check(repo)).toEqual(CLEAN);
  });

  test("modified and untracked files are dirty", async () => {
    const { repo } = pushedClone();
    writeFileSync(join(repo, "a.txt"), "two\n");
    expect(await check(repo)).toEqual({ ...CLEAN, dirty: true });
    git(repo, "checkout", "-q", "a.txt");
    writeFileSync(join(repo, "new.txt"), "new\n");
    expect(await check(repo)).toEqual({ ...CLEAN, dirty: true });
  });

  test("commits on a new branch without upstream are unpushed, checked out or not", async () => {
    const { repo } = pushedClone();
    git(repo, "checkout", "-q", "-b", "feature");
    commit(repo);
    expect(await check(repo)).toEqual({ ...CLEAN, unpushed: true });
    git(repo, "checkout", "-q", "main");
    expect(await check(repo)).toEqual({ ...CLEAN, unpushed: true });
    git(repo, "push", "-q", "origin", "feature");
    expect(await check(repo)).toEqual(CLEAN);
  });

  test("commits on a detached HEAD are unpushed", async () => {
    const { repo } = pushedClone();
    git(repo, "checkout", "-q", "--detach");
    commit(repo);
    expect(await check(repo)).toEqual({ ...CLEAN, unpushed: true });
  });

  test("a linked worktree's files and detached commits count, from either checkout", async () => {
    const { root, repo } = pushedClone();
    const wt = join(root, "wt");
    git(repo, "worktree", "add", "-q", "--detach", wt);
    commit(wt);
    expect(await check(repo)).toEqual({ ...CLEAN, unpushed: true });
    git(wt, "checkout", "-q", "main~0");
    git(wt, "reset", "-q", "--hard", "origin/main");
    writeFileSync(join(wt, "new.txt"), "new\n");
    expect(await check(repo)).toEqual({ ...CLEAN, dirty: true });
    expect(await check(wt)).toEqual({ ...CLEAN, dirty: true });
  });

  test("a worktree whose folder was deleted does not make the check fail", async () => {
    const { root, repo } = pushedClone();
    const wt = join(root, "wt");
    git(repo, "worktree", "add", "-q", "-b", "feature", wt);
    rmSync(wt, { recursive: true });
    expect(await check(repo)).toEqual(CLEAN);
  });

  test("a stash counts", async () => {
    const { repo } = pushedClone();
    writeFileSync(join(repo, "a.txt"), "two\n");
    git(repo, "stash", "-q");
    expect(await check(repo)).toEqual({ ...CLEAN, stashed: true });
  });

  test("finds repositories up to two folders below a scratch folder, not deeper, hidden or in node_modules", async () => {
    const { root } = pushedClone("scratch/chat/app");
    const scratch = join(root, "scratch");
    expect(await check(scratch)).toEqual({ ...CLEAN, nested: true });
    commit(join(scratch, "chat", "app"));
    expect(await check(scratch)).toEqual({ ...CLEAN, unpushed: true, nested: true });

    for (const skipped of ["a/b/deep", ".tool", "node_modules/pkg"]) {
      const dir = join(root, "other", skipped);
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q");
      writeFileSync(join(dir, "x"), "x");
    }
    expect(await check(join(root, "other"))).toEqual(CLEAN);
  });

  test("a new repository without commits is clean until it has files or commits", async () => {
    const { root } = pushedClone();
    const fresh = join(root, "fresh");
    git(root, "init", "-q", fresh);
    expect(await check(fresh)).toEqual(CLEAN);
    writeFileSync(join(fresh, "x"), "x");
    expect((await check(fresh)).dirty).toBe(true);
    git(fresh, "add", ".");
    commit(fresh);
    expect(await check(fresh)).toEqual({ ...CLEAN, unpushed: true });
  });

  test("no project folder, or one that does not exist, has nothing to lose", async () => {
    const { root } = pushedClone();
    expect(await check(null)).toEqual(CLEAN);
    expect(await check(join(root, "missing"))).toEqual(CLEAN);
  });

  test("a repository Git cannot read is unknown, never clean", async () => {
    const index = pushedClone().repo;
    writeFileSync(join(index, ".git", "index"), "junk");
    expect((await check(index)).unknown).toBe(true);

    const ref = pushedClone().repo;
    git(ref, "branch", "feature");
    writeFileSync(join(ref, ".git", "refs", "heads", "feature"), "junk\n");
    expect((await check(ref)).unknown).toBe(true);

    // Inside another clean repository: Git must not answer for that one instead
    const { repo } = pushedClone();
    writeFileSync(join(repo, ".git", "info", "exclude"), "inner\n");
    mkdirSync(join(repo, "inner", ".git"), { recursive: true });
    expect((await check(join(repo, "inner"))).unknown).toBe(true);
  });

  test("running out of time, checkouts or folders is unknown", async () => {
    const { root, repo } = pushedClone();
    git(repo, "worktree", "add", "-q", "-b", "feature", join(root, "wt"));
    expect((await check(repo, { GIT_CHECK_BUDGET_MS: 0 })).unknown).toBe(true);
    expect((await check(repo, { GIT_MAX_CHECKOUTS: 1 })).unknown).toBe(true);
    mkdirSync(join(root, "many", "a"), { recursive: true });
    mkdirSync(join(root, "many", "b"));
    expect((await check(join(root, "many"), { GIT_SCAN_MAX_DIRS: 1 })).unknown).toBe(true);
  });

  test("both stop notices carry the report; repeated notices share one check, and a failed one is unknown", async () => {
    expect(WATCHDOG_SCRIPT).toContain('notifySentinel("all-archived", git)');
    expect(WATCHDOG_SCRIPT).toContain("{ idleSecs: Math.round(idleSecs), ...(await unsavedWorkReport(now)),");
    let checks = 0;
    const { unsavedWorkReport } = loadWatchdogDeclarations<{ unsavedWorkReport: (now: number) => Promise<Report> }>(
      ["GIT_CHECK_BUDGET_MS", "GIT_CMD_TIMEOUT_MS", "GIT_REPORT_MAX_AGE_MS", "withTimeout", "unsavedWorkReport"],
      {
        gitCheck: null,
        logThrottled: () => {},
        checkGitDirty: async () => {
          if (++checks > 1) throw new Error("boom");
          return { ...CLEAN, dirty: true };
        },
      },
    );
    expect(await unsavedWorkReport(0)).toEqual({ ...CLEAN, dirty: true });
    expect(await unsavedWorkReport(29_999)).toEqual({ ...CLEAN, dirty: true });
    expect(checks).toBe(1);
    expect(await unsavedWorkReport(30_000)).toEqual({ ...CLEAN, unknown: true });
  });
});

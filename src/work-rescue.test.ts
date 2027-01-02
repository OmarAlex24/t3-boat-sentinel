import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSandboxProvider } from "./providers/types.ts";
import { WorkRescue, parseRescueResult, parseUnsavedWorkReport, reconcileUnsavedWork, type WorkRescueOptions } from "./work-rescue.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "work-rescue-"));
  roots.push(root);
  return root;
}

const sb = { sandboxId: "m_1", project: "app", threadIds: ["t1"] };

function run(cmd: string[], cwd: string, env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(cmd, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      ...env,
    },
  });
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

function git(cwd: string, ...args: string[]): string {
  const res = run(["git", ...args], cwd);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

/** A pushed clone in a fake VM home, with a provider that runs scripts there and copies files out of it. */
function fakeVm(opts: WorkRescueOptions = {}) {
  const root = tempRoot();
  const home = join(root, "home");
  const origin = join(root, "origin.git");
  const repo = join(home, "app");
  mkdirSync(home);
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, repo);
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  git(repo, "checkout", "-q", "-B", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  git(repo, "push", "-q", "-u", "origin", "main");
  const provider = asSandboxProvider({
    name: "fake",
    capabilities: new Set(["pause"] as const),
    create: async () => "m_1",
    list: async () => [],
    info: async (id: string) => ({ id, name: id, state: "running" }),
    exec: async (_id: string, script: string) => run(["bash", "-c", script], home, { HOME: home }),
    execOk: async () => "",
    upload: async () => {},
    download: async (_id: string, remote: string, local: string) => copyFileSync(remote.replace("~", home), local),
    exposePort: async () => ({ url: "https://example.invalid" }),
    delete: async () => {},
  } as never);
  const rescue = new WorkRescue(join(root, "state"), provider, opts);
  /** What someone recovering the work sees: a fresh clone plus the bundle. */
  const recover = () => {
    const clone = join(root, `recovered-${Math.random().toString(36).slice(2)}`);
    git(root, "clone", "-q", origin, clone);
    git(clone, "fetch", "-q", rescue.bundlePath("m_1"), "refs/heads/*:refs/rescue/heads/*", "refs/t3-rescue/*:refs/rescue/*");
    return clone;
  };
  return { home, repo, rescue, recover };
}

// The script runs in Linux VMs and uses GNU tools
describe.skipIf(process.platform !== "linux")("work rescue script", () => {
  test("a pushed, clean checkout leaves no copy", async () => {
    const { repo, rescue } = fakeVm();
    expect((await rescue.capture(sb, repo))?.state).toBe("clean");
    expect(rescue.list()).toEqual([]);
  });

  test("a folder that is not a Git repository is clean", async () => {
    const { home, rescue } = fakeVm();
    expect((await rescue.capture(sb, join(home, "nothing")))?.state).toBe("clean");
  });

  test("commits on a branch that was never pushed are recovered", async () => {
    const { repo, rescue, recover } = fakeVm();
    git(repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, "b.txt"), "two\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "second");
    expect((await rescue.capture(sb, repo))?.state).toBe("saved");
    expect(rescue.list()[0]).toMatchObject({ sandboxId: "m_1", project: "app", threadIds: ["t1"], commits: 1, dirtyWorktrees: 0 });
    expect(git(recover(), "show", "refs/rescue/heads/feature:b.txt")).toBe("two");
  });

  test("uncommitted and new files are recovered, ignored ones are not copied, and the checkout stays as it was", async () => {
    const { home, repo, rescue, recover } = fakeVm();
    writeFileSync(join(repo, "a.txt"), "changed\n");
    writeFileSync(join(repo, "staged.txt"), "staged\n");
    git(repo, "add", "staged.txt");
    writeFileSync(join(repo, "new file.txt"), "new\n");
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    const before = git(repo, "status", "--porcelain=v2");
    expect((await rescue.capture(sb, repo))?.state).toBe("saved");
    expect(git(repo, "status", "--porcelain=v2")).toBe(before);
    expect(git(repo, "for-each-ref", "refs/t3-rescue")).toBe("");
    expect(existsSync(join(home, ".t3-sentinel/rescue/m_1.bundle"))).toBe(false);
    const clone = recover();
    expect(git(clone, "show", "refs/rescue/uncommitted-1:a.txt")).toBe("changed");
    expect(git(clone, "show", "refs/rescue/uncommitted-1:staged.txt")).toBe("staged");
    expect(git(clone, "show", "refs/rescue/uncommitted-1:new file.txt")).toBe("new");
    expect(git(clone, "ls-tree", "-r", "--name-only", "refs/rescue/uncommitted-1").split("\n")).not.toContain(".env");
    expect(statSync(rescue.bundlePath("m_1")).mode & 0o777).toBe(0o600);
    expect(statSync(rescue.dir).mode & 0o777).toBe(0o700);
  });

  test("other worktrees, detached commits and stashes are recovered", async () => {
    const { home, repo, rescue, recover } = fakeVm();
    writeFileSync(join(repo, "a.txt"), "stashed\n");
    git(repo, "stash", "-q");
    const wt = join(home, "work tree");
    git(repo, "worktree", "add", "-q", "--detach", wt);
    writeFileSync(join(wt, "detached.txt"), "detached\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "detached");
    writeFileSync(join(wt, "loose.txt"), "loose\n");
    expect((await rescue.capture(sb, repo))?.state).toBe("saved");
    const clone = recover();
    expect(git(clone, "show", "refs/rescue/head-2:detached.txt")).toBe("detached");
    expect(git(clone, "show", "refs/rescue/uncommitted-2:loose.txt")).toBe("loose");
    expect(git(clone, "show", "refs/rescue/stash-1:a.txt")).toBe("stashed");
  });

  test("above the untracked limit only small new files are copied", async () => {
    const { repo, rescue, recover } = fakeVm({ maxUntrackedBytes: 1024 * 1024 });
    writeFileSync(join(repo, "-small.txt"), "small\n");
    writeFileSync(join(repo, "video.bin"), Buffer.alloc(3 * 1024 * 1024, 7));
    expect((await rescue.capture(sb, repo))?.state).toBe("saved");
    expect(rescue.list()[0]?.untrackedOmitted).toBe(true);
    const files = git(recover(), "ls-tree", "-r", "--name-only", "refs/rescue/uncommitted-1").split("\n");
    expect(files).toContain("-small.txt");
    expect(files).not.toContain("video.bin");
  });

  test("a bundle over the limit marks the VM at risk", async () => {
    const { repo, rescue } = fakeVm({ maxBundleBytes: 10 });
    writeFileSync(join(repo, "a.txt"), "changed\n");
    expect((await rescue.capture(sb, repo))?.state).toBe("at-risk");
    expect(rescue.list()).toEqual([]);
  });

  test("the copy is dropped once the work is pushed", async () => {
    const { repo, rescue } = fakeVm();
    git(repo, "commit", "-q", "--allow-empty", "-m", "later");
    expect((await rescue.capture(sb, repo))?.state).toBe("saved");
    git(repo, "push", "-q");
    expect((await rescue.capture(sb, repo))?.state).toBe("clean");
    expect(existsSync(rescue.bundlePath("m_1"))).toBe(false);
  });

  // Chat VMs are cloned like this: pushing or fetching another branch leaves no remote-tracking ref for it
  const trackOnlyMain = (repo: string) => git(repo, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
  const commitFile = (repo: string, name: string, content: string | Buffer) => {
    writeFileSync(join(repo, name), content);
    git(repo, "add", ".");
    git(repo, "commit", "-qm", name);
  };

  test("a branch pushed from a clone that only tracks main leaves no copy", async () => {
    const { repo, rescue } = fakeVm({ maxBundleBytes: 10 });
    trackOnlyMain(repo);
    git(repo, "checkout", "-q", "-b", "feature");
    commitFile(repo, "b.txt", "two\n");
    git(repo, "push", "-q", "origin", "feature");
    expect(git(repo, "for-each-ref", "refs/remotes/origin/feature")).toBe("");
    const refs = git(repo, "for-each-ref");
    expect((await rescue.capture(sb, repo))?.state).toBe("clean");
    expect(git(repo, "for-each-ref")).toBe(refs);
  });

  test("a reviewed commit whose branch moved on leaves no copy", async () => {
    const { home, repo, rescue } = fakeVm({ maxBundleBytes: 10 });
    trackOnlyMain(repo);
    const author = join(home, "author");
    git(home, "clone", "-q", git(repo, "remote", "get-url", "origin"), author);
    git(author, "checkout", "-q", "-b", "feature");
    commitFile(author, "b.txt", "two\n");
    git(author, "push", "-q", "origin", "feature");
    git(repo, "fetch", "-q", "origin", "feature");
    git(repo, "checkout", "-q", "--detach", "FETCH_HEAD");
    commitFile(author, "c.txt", "three\n");
    git(author, "push", "-q", "origin", "feature");
    expect((await rescue.capture(sb, repo))?.state).toBe("clean");
  });

  test("on top of a pushed branch only the new work is copied", async () => {
    const { repo, rescue, recover } = fakeVm({ maxBundleBytes: 100_000 });
    trackOnlyMain(repo);
    git(repo, "checkout", "-q", "-b", "feature");
    commitFile(repo, "pushed.bin", randomBytes(300_000));
    git(repo, "push", "-q", "origin", "feature");
    commitFile(repo, "b.txt", "two\n");
    writeFileSync(join(repo, "loose.txt"), "loose\n");
    expect((await rescue.capture(sb, repo))?.state).toBe("saved");
    expect(rescue.list()[0]).toMatchObject({ commits: 2, dirtyWorktrees: 1 });
    const clone = recover();
    expect(git(clone, "show", "refs/rescue/heads/feature:b.txt")).toBe("two");
    expect(git(clone, "show", "refs/rescue/uncommitted-1:loose.txt")).toBe("loose");
  });

  test("when the remote does not answer, everything it might lack is copied", async () => {
    const { repo, rescue, recover } = fakeVm();
    trackOnlyMain(repo);
    git(repo, "checkout", "-q", "-b", "feature");
    commitFile(repo, "b.txt", "two\n");
    git(repo, "push", "-q", "origin", "feature");
    git(repo, "remote", "set-url", "origin", join(repo, "missing.git"));
    expect((await rescue.capture(sb, repo))?.state).toBe("saved");
    expect(rescue.list()[0]).toMatchObject({ commits: 1 });
    expect(git(recover(), "show", "refs/rescue/heads/feature:b.txt")).toBe("two");
  });
});

describe("the watchdog's report next to the check before a stop", () => {
  const work = (state: "clean" | "saved" | "at-risk" | "unknown") => ({ state, checkedAt: "2026-12-12T00:00:00.000Z" });
  const after = (state: Parameters<typeof work>[0], detail: Record<string, unknown>) =>
    reconcileUnsavedWork(work(state), parseUnsavedWorkReport(detail))?.state;

  test("an event without unsaved work is no report", () => {
    expect(parseUnsavedWorkReport(undefined)).toBeNull();
    expect(parseUnsavedWorkReport({ dirty: false, unpushed: false, unknown: false, nested: true })).toBeNull();
    expect(parseUnsavedWorkReport({ dirty: true, unpushed: false })).toMatchObject({ dirty: true, unknown: false });
  });

  test("it only corrects a check that looked at less", () => {
    expect(after("clean", { unpushed: true })).toBe("clean"); // the check asked the remote: it was pushed
    expect(after("clean", { unpushed: true, nested: true })).toBe("at-risk");
    expect(after("clean", { unknown: true })).toBe("unknown");
    expect(after("unknown", { stashed: true })).toBe("at-risk");
    expect(after("saved", { dirty: true, unknown: true })).toBe("saved");
    expect(after("clean", {})).toBe("clean");
    expect(reconcileUnsavedWork(null, parseUnsavedWorkReport({ dirty: true }))).toBeNull();
  });
});

describe("work rescue store", () => {
  test("a repository Git cannot read is unknown, a folder without one is clean", async () => {
    const home = tempRoot();
    mkdirSync(join(home, "broken", ".git"), { recursive: true });
    mkdirSync(join(home, "plain"));
    const provider = asSandboxProvider({
      name: "fake",
      capabilities: new Set(["pause"] as const),
      exec: async (_id: string, script: string) => run(["bash", "-c", script], home, { HOME: home }),
      download: async () => {},
    } as never);
    const rescue = new WorkRescue(join(tempRoot(), "state"), provider);
    expect((await rescue.capture(sb, join(home, "broken")))?.state).toBe("unknown");
    expect((await rescue.capture(sb, join(home, "plain")))?.state).toBe("clean");
  });

  const saved = (bytes: number) =>
    `T3_RESCUE {"state":"saved","commits":1,"dirtyWorktrees":0,"untrackedOmitted":false,"bytes":${bytes}}\n`;

  function store(exec: () => Promise<unknown>, download: (local: string) => void, opts: WorkRescueOptions = {}) {
    const provider = asSandboxProvider({
      name: "fake",
      capabilities: new Set(["pause"] as const),
      exec,
      download: async (_id: string, _remote: string, local: string) => download(local),
    } as never);
    return new WorkRescue(join(tempRoot(), "state"), provider, opts);
  }

  test("a VM that does not answer is unknown; unpushed work that cannot be copied is at risk", async () => {
    const dead = store(async () => Promise.reject(new Error("timeout")), () => {});
    expect((await dead.capture(sb, "/w"))?.state).toBe("unknown");
    const garbled = store(async () => ({ exitCode: 1, stdout: "", stderr: "" }), () => {});
    expect((await garbled.capture(sb, "/w"))?.state).toBe("unknown");
    const truncated = store(async () => ({ exitCode: 0, stdout: saved(9), stderr: "" }), (local) => writeFileSync(local, "half"));
    expect((await truncated.capture(sb, "/w"))?.state).toBe("at-risk");
    expect(truncated.list()).toEqual([]);
  });

  test("a failed copy keeps the previous one", async () => {
    let content = "first";
    const rescue = store(async () => ({ exitCode: 0, stdout: saved(5), stderr: "" }), (local) => writeFileSync(local, content));
    expect((await rescue.capture(sb, "/w"))?.state).toBe("saved");
    content = "no";
    expect((await rescue.capture(sb, "/w"))?.state).toBe("at-risk");
    expect(readFileSync(rescue.bundlePath("m_1"), "utf8")).toBe("first");
    expect(rescue.list()).toHaveLength(1);
  });

  test("a large copy gets download time in proportion to its size", async () => {
    const timeouts: Array<number | undefined> = [];
    const captureOf = async (bytes: number) => {
      const provider = asSandboxProvider({
        name: "fake",
        capabilities: new Set(["pause"] as const),
        exec: async () => ({ exitCode: 0, stdout: saved(bytes), stderr: "" }),
        download: async (_id: string, _remote: string, _local: string, timeoutSecs?: number) => {
          timeouts.push(timeoutSecs);
        },
      } as never);
      await new WorkRescue(join(tempRoot(), "state"), provider).capture(sb, "/w");
    };
    await captureOf(400_000);
    await captureOf(50 * 1024 * 1024);
    expect(timeouts).toEqual([30, 210]);
  });

  test("does nothing when it is off", async () => {
    let calls = 0;
    const rescue = store(async () => { calls++; }, () => {}, { enabled: false });
    expect(await rescue.capture(sb, "/w")).toBeNull();
    expect(calls).toBe(0);
  });

  test("deletes copies past their age and the oldest ones over the total size", async () => {
    const rescue = store(async () => ({ exitCode: 0, stdout: saved(5), stderr: "" }), (local) => writeFileSync(local, "12345"), {
      maxTotalBytes: 10,
    });
    for (const sandboxId of ["m_1", "m_2", "m_3"]) {
      await rescue.capture({ ...sb, sandboxId }, "/w");
      await Bun.sleep(3);
    }
    expect(rescue.list().map((r) => r.sandboxId)).toEqual(["m_3", "m_2"]);
    expect(rescue.prune(Date.now() + 15 * 24 * 3_600_000)).toBe(2);
    expect(rescue.list()).toEqual([]);
  });

  test("rejects malformed results", () => {
    expect(parseRescueResult("noise")).toBeNull();
    expect(parseRescueResult('T3_RESCUE {"state":"saved","commits":-1}')).toBeNull();
    expect(parseRescueResult('x\nT3_RESCUE {"state":"clean"}\n')).toEqual({ state: "clean" });
  });
});

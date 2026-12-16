import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAutoProjectConfig, projectBakeCommand } from "./state.ts";

test("generated cold checkout contacts the remote once, then fetches new commits on reuse", () => {
  const dir = mkdtempSync(join(tmpdir(), "git-bake-"));
  try {
    const repo = join(dir, "source");
    const workdir = join(dir, "checkout with spaces");
    const trace = join(dir, "trace");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" };
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    git(dir, "init", "-q", "-b", "main", repo);
    const commit = (msg: string) =>
      git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", msg);
    commit("one");
    commit("two");
    const { project } = buildAutoProjectConfig({ repo: "example/project", workdir });
    const command = projectBakeCommand(project, project.bakeCmd!, true);
    const run = () => {
      writeFileSync(trace, "");
      execFileSync("sh", ["-c", command.replace("https://github.com/example/project.git", "file://" + repo)], {
        cwd: dir, env: { ...env, GIT_TRACE2_EVENT: trace }, stdio: "pipe",
      });
      return readFileSync(trace, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
        .filter(e => e.event === "cmd_name" && ["clone", "fetch"].includes(e.name)).map(e => e.name);
    };
    expect(run()).toEqual(["clone"]);
    expect(git(workdir, "rev-list", "--count", "HEAD")).toBe("2");
    commit("three");
    expect(run()).toEqual(["fetch"]);
    expect(git(workdir, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only exact generated commands qualify, including projects saved before the optimization", () => {
  const { project } = buildAutoProjectConfig({ repo: "example/project", workdir: "/home/user/demo" });
  const bake = project.bakeCmd!;
  const previous = [
    "set -e",
    "if [ ! -d '/home/user/demo'/.git ]; then git clone 'https://github.com/example/project.git' '/home/user/demo'; fi",
    "cd '/home/user/demo'",
    "git fetch --all --prune",
    ...bake.split("\n").slice(3),
  ].join("\n");
  expect(projectBakeCommand(project, previous)).toBe(bake);
  expect(projectBakeCommand(project, previous, true)).toBe(bake);
  const custom = bake + "\necho customized";
  expect(projectBakeCommand(project, custom, true)).toBe(custom + "\n" + project.bootCmd);
  const bootCmd = project.bootCmd + "\necho after";
  expect(projectBakeCommand({ ...project, bootCmd }, bake, true)).toBe(bake + "\n" + bootCmd);
  expect(projectBakeCommand({ ...project, repo: "https://github.com/example/other.git" }, previous)).toBe(previous);
  expect(projectBakeCommand({ ...project, workdir: "/elsewhere" }, previous)).toBe(previous);
});

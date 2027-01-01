import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProvisionBundle, parseTmpfsStageDir, PREPARE_TMPFS_STAGE_SCRIPT } from "./provision-bundle.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-provision-bundle-"));
  dirs.push(dir);
  return dir;
}

const bash = (script: string, env: Record<string, string>) => {
  const proc = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env } });
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
};

describe("tmpfs staging dir", () => {
  const prepare = (shm: string) => bash(PREPARE_TMPFS_STAGE_SCRIPT, { T3_SENTINEL_SHM_DIR: shm });

  test("is created empty and 0700, whatever an interrupted boot left there", () => {
    const shm = tempDir();
    const stage = join(shm, ".t3-sentinel-stage");
    mkdirSync(join(stage, "provider-sessions"), { recursive: true });
    chmodSync(stage, 0o755);
    const r = prepare(shm);
    expect(r).toMatchObject({ exitCode: 0, stderr: "" });
    expect(parseTmpfsStageDir(r.stdout)).toBe(stage);
    expect(readdirSync(stage)).toEqual([]);
    expect(statSync(stage).mode & 0o777).toBe(0o700);
  });

  test("replaces a link instead of following it", () => {
    const shm = tempDir();
    const elsewhere = tempDir();
    writeFileSync(join(elsewhere, "keep"), "");
    symlinkSync(elsewhere, join(shm, ".t3-sentinel-stage"));
    expect(parseTmpfsStageDir(prepare(shm).stdout)).toBe(join(shm, ".t3-sentinel-stage"));
    expect(readdirSync(join(shm, ".t3-sentinel-stage"))).toEqual([]);
    expect(readdirSync(elsewhere)).toEqual(["keep"]);
  });

  test("is not available, and nothing is created, without the tmpfs", () => {
    const missing = join(tempDir(), "shm");
    expect(prepare(missing)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(existsSync(missing)).toBe(false);
  });

  test("only a plain absolute path is accepted, also after login-shell noise", () => {
    expect(parseTmpfsStageDir("Welcome!\nT3S_TMPFS_STAGE /dev/shm/.t3-sentinel-stage\r\n")).toBe("/dev/shm/.t3-sentinel-stage");
    for (const bad of [
      "",
      "ok\n",
      "/dev/shm/.t3-sentinel-stage\n",
      "T3S_TMPFS_STAGE shm/.t3-sentinel-stage\n",
      "T3S_TMPFS_STAGE /dev/shm/../etc/.t3-sentinel-stage\n",
      "T3S_TMPFS_STAGE /dev/shm/$(id)/.t3-sentinel-stage\n",
      "T3S_TMPFS_STAGE /dev/my shm/.t3-sentinel-stage\n",
      "T3S_TMPFS_STAGE /dev/shm/.t3-sentinel-stage; id\n",
      "T3S_TMPFS_STAGE /dev/shm\n",
    ]) {
      expect(parseTmpfsStageDir(bad), bad).toBeNull();
    }
  });
});

describe("buildProvisionBundle with a stageDir", () => {
  const file = (dest: string, content: string) => ({ source: new TextEncoder().encode(content), dest, mode: "600" });

  test("extracts there and never touches ~/.t3-sentinel; the archive goes away on success and on failure", () => {
    const home = tempDir();
    const stage = join(tempDir(), ".t3-sentinel-stage");
    mkdirSync(stage, { mode: 0o700 });
    for (const blocked of [false, true]) {
      if (blocked) writeFileSync(join(stage, "blocked"), "");
      const dest = `${stage}/${blocked ? "blocked" : "provider-sessions"}/.codex/auth.json`;
      const bundle = buildProvisionBundle([file(dest, "sk-SECRET")], { stageDir: stage });
      expect(bundle.remoteArchive).toStartWith(`${stage}/bundle-`);
      expect(bundle.placeScript).not.toContain(".t3-sentinel'");
      expect(bundle.placeScript).not.toContain("SECRET");
      writeFileSync(bundle.remoteArchive, bundle.archive, { mode: 0o600 });
      const r = bash(bundle.placeScript, { HOME: home });
      expect(r.exitCode === 0).toBe(!blocked);
      expect(readdirSync(stage).filter((f) => f.startsWith("bundle-"))).toEqual([]);
    }
    expect(readFileSync(join(stage, "provider-sessions/.codex/auth.json"), "utf8")).toBe("sk-SECRET");
    expect(statSync(join(stage, "provider-sessions/.codex/auth.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).toEqual([]);
  });

  test("without one it stays under ~/.t3-sentinel", () => {
    const bundle = buildProvisionBundle([file("~/x", "1")], { deferred: [file("~/y", "2")] });
    expect(bundle.stageDir).toBe("~/.t3-sentinel");
    expect(bundle.remoteArchive).toStartWith("~/.t3-sentinel/bundle-");
    expect(bundle.deferred[0]!.staged).toStartWith("~/.t3-sentinel/deferred-");
  });
});

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KlavClient, KlavProvisionOptions } from "./klav.ts";
import { BakeCancelledError, LifecycleManager, type BakeOptions } from "./lifecycle.ts";
import { PoolProvider, type PoolBackend } from "./providers/pool.ts";
import type { CreateSandboxOptions, ProviderCapability, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { StateStore } from "./state.ts";
import { multiConfig } from "./testing/multi-env-config.ts";

const dirs: string[] = [];
let warnings: string[] = [];
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  warnings = [];
  warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warnings.push(args.join(" ")));
});
afterEach(() => {
  warn.mockRestore();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-pool-bake-"));
  dirs.push(dir);
  return dir;
}

/** A backend whose saved snapshots can be booted from, and which can fail or wait at create and save. */
class Backend implements SandboxProvider {
  readonly capabilities = new Set<ProviderCapability>(["pause", "snapshots"]);
  readonly creates: CreateSandboxOptions[] = [];
  readonly deleted: string[] = [];
  readonly scripts: string[] = [];
  snapshots: string[] = [];
  sandboxes = new Map<string, SandboxInfo>();
  down = false;
  onCreate: (() => Promise<void>) | null = null;
  onSave: (() => void) | null = null;

  constructor(readonly name: string) {}
  private reach() {
    if (this.down) throw new Error("ECONNREFUSED");
  }
  async create(opts: CreateSandboxOptions) {
    this.reach();
    const id = `${this.name}-${this.creates.push(opts)}`;
    this.sandboxes.set(id, { id, name: opts.name, state: "running" });
    await this.onCreate?.();
    return id;
  }
  async info(id: string) {
    return this.sandboxes.get(id) ?? { id, state: "deleted" };
  }
  async list() {
    this.reach();
    return [...this.sandboxes.values()];
  }
  async delete(id: string) {
    this.deleted.push(id);
    this.sandboxes.delete(id);
  }
  async exposePort() {
    return { url: "http://127.0.0.1:1" };
  }
  async exec(_id: string, script: string) {
    this.scripts.push(script);
    const stdout = script.includes("BAKE_CLEAN=1") ? JSON.stringify({ t3Version: `t3 v0.1.0-${this.name}`, cleaned: true }) : "";
    return { exitCode: 0, stdout, stderr: "" };
  }
  async execOk(id: string, script: string) {
    return (await this.exec(id, script)).stdout;
  }
  async upload() {}
  async pause(id: string) {
    this.sandboxes.get(id)!.state = "stopped";
  }
  async resume() {
    return "resumed" as const;
  }
  async saveSnapshot(_id: string, name: string) {
    this.onSave?.();
    if (!this.snapshots.includes(name)) this.snapshots.push(name);
  }
  async listSnapshots() {
    this.reach();
    return [...this.snapshots];
  }
}

function setup(extra: Partial<Record<"a" | "b" | "c", Partial<PoolBackend>>> = {}) {
  const [a, b, c] = [new Backend("a"), new Backend("b"), new Backend("c")];
  const pool = new PoolProvider({
    backends: [
      { id: "a", provider: a, ...extra.a },
      { id: "b", provider: b, ...extra.b },
      ...(extra.c ? [{ id: "c", provider: c, ...extra.c }] : []),
    ],
  });
  const config = multiConfig(tempDir());
  delete config.environments;
  const state = new StateStore(config.stateDir, config);
  const klavCalls: Array<{ sandboxId: string; opts?: KlavProvisionOptions }> = [];
  const klav: KlavClient = {
    async provisionForSandbox(_boat, sandboxId, _project, _home, opts) {
      klavCalls.push({ sandboxId, opts });
      return { agentName: `klav-${sandboxId}`, project: "" };
    },
    async revokeForSandbox() {},
  };
  const lifecycle = new LifecycleManager(config, state, pool, klav);
  const bake = (target: string, opts?: BakeOptions) => lifecycle.bake(target, opts);
  return { a, b, c, config, state, lifecycle, bake, klavCalls };
}

const sources = (backend: Backend) => backend.creates.map((c) => c.fromSnapshot);

describe("base bakes on a pool", () => {
  test("every backend with snapshots gets its own base, each built from what that backend has", async () => {
    const { a, b, c, bake, state } = setup({ b: { roles: ["subagent", "fallback"], maxActive: 1 }, c: {} });
    a.snapshots = ["base-t3"];
    c.capabilities.delete("snapshots");

    const result = await bake("base");
    expect(sources(a)).toEqual(["base-t3"]);
    expect(sources(b)).toEqual([undefined]);
    expect(b.snapshots).toEqual(["base-t3"]);
    expect(c.creates).toEqual([]);
    expect(result).toMatchObject({ snapshot: "base-t3", t3Version: "t3 v0.1.0-a" });
    expect(result.backends).toEqual([
      { id: "a", ok: true, snapshot: "base-t3", durationSecs: expect.any(Number) },
      { id: "b", ok: true, snapshot: "base-t3", durationSecs: expect.any(Number) },
    ]);
    expect(state.getBake("base")?.snapshot).toBe("base-t3");
    expect([a.sandboxes.size, b.sandboxes.size]).toEqual([0, 0]);

    await bake("base");
    expect(sources(b)).toEqual([undefined, "base-t3"]);
  });

  test("one backend failing is reported and the others still bake, wherever it is in the order", async () => {
    for (const broken of ["a", "b"] as const) {
      const env = setup();
      env[broken].down = true;
      const result = await env.bake("base");
      const healthy = broken === "a" ? "b" : "a";
      expect(env[healthy].snapshots).toEqual(["base-t3"]);
      expect(result.t3Version).toBe(`t3 v0.1.0-${healthy}`);
      expect(result.backends!.map((r) => [r.id, r.ok])).toEqual([["a", broken !== "a"], ["b", broken !== "b"]]);
      expect(result.backends!.find((r) => r.id === broken)!.error).toContain("ECONNREFUSED");
      expect(warnings.join("\n")).toContain(`backend "${broken}" was not baked: ECONNREFUSED`);
    }
  });

  test("it fails only when no backend could be baked, and then records nothing", async () => {
    const { a, b, c, bake, state } = setup({ c: {} });
    a.down = true;
    b.down = true;
    c.capabilities.delete("snapshots");
    await expect(bake("base")).rejects.toThrow('Bake of "base" failed on every pool backend: a: ECONNREFUSED; b: ECONNREFUSED');
    expect(state.getBake("base")).toBeNull();
    a.capabilities.delete("snapshots");
    b.capabilities.delete("snapshots");
    await expect(bake("base")).rejects.toThrow("does not support named snapshots");
  });

  test("a cancel stops the current backend, skips the rest and keeps what was saved", async () => {
    const { a, b, bake, state } = setup();
    const controller = new AbortController();
    a.onSave = () => controller.abort();
    await expect(bake("base", { signal: controller.signal })).rejects.toBeInstanceOf(BakeCancelledError);
    expect(a.snapshots).toEqual(["base-t3"]);
    expect(state.getBake("base")).not.toBeNull();
    expect(b.creates).toEqual([]);

    const during = new AbortController();
    a.onSave = null;
    a.onCreate = async () => during.abort();
    await expect(bake("base", { signal: during.signal })).rejects.toBeInstanceOf(BakeCancelledError);
    expect(a.deleted).toEqual(["a-1", "a-2"]);
    expect(b.creates).toEqual([]);
  });

  test("the reaper leaves a VM alone while its backend is still creating it, and the bake counts as active throughout", async () => {
    const { b, bake, lifecycle } = setup();
    const active: Array<string | null> = [];
    b.onCreate = async () => {
      active.push(lifecycle.hasActiveWork());
      await lifecycle.reaperTick();
      expect(b.deleted).toEqual([]);
    };
    const listSnapshots = b.listSnapshots.bind(b);
    b.listSnapshots = async () => {
      active.push(lifecycle.hasActiveWork());
      return listSnapshots();
    };
    await bake("base");
    expect(b.snapshots).toEqual(["base-t3"]);
    expect(active.length).toBeGreaterThanOrEqual(2);
    expect(active).not.toContain(null);
    expect(lifecycle.hasActiveWork()).toBeNull();
  });

  test("files deleted from syncDirs are removed from each backend's base, also one that missed a bake", async () => {
    const { a, b, config, bake, state } = setup();
    const local = tempDir();
    for (const name of ["one.md", "two.md", "three.md"]) writeFileSync(join(local, name), name);
    config.boat.syncDirs = [{ from: local, to: "~/.claude/skills" }];
    const removals = (backend: Backend, name: string) => backend.scripts.filter((s) => s.startsWith("rm -f ") && s.includes(name)).length;

    await bake("base");
    rmSync(join(local, "two.md"));
    await bake("base");
    expect([removals(a, "two.md"), removals(b, "two.md")]).toEqual([1, 1]);

    rmSync(join(local, "three.md"));
    b.down = true;
    await bake("base");
    b.down = false;
    const record = state.getBake("base")!;
    expect(record.backendSyncManifests!.a.rootHash).toBe(record.syncManifest!.rootHash);
    expect(record.backendSyncManifests!.b.rootHash).not.toBe(record.syncManifest!.rootHash);
    expect([removals(a, "three.md"), removals(b, "three.md")]).toEqual([1, 0]);
    await bake("base", { backend: "b" });
    expect(removals(b, "three.md")).toBe(1);
  });
});

describe("bakes for one backend", () => {
  test("only that backend is baked, and its own failure is the error", async () => {
    const { a, b, bake } = setup();
    a.snapshots = ["base-t3"];
    const result = await bake("base", { backend: "b" });
    expect(result.backends!.map((r) => r.id)).toEqual(["b"]);
    expect(sources(b)).toEqual([undefined]);
    expect(a.creates).toEqual([]);
    b.down = true;
    await expect(bake("base", { backend: "b" })).rejects.toThrow(/^ECONNREFUSED$/);
  });

  test("an unknown, disabled or snapshotless backend is refused, and so is any backend without a pool", async () => {
    const { b, config, state, bake } = setup({ b: {}, c: { enabled: false } });
    b.capabilities.delete("snapshots");
    for (const backend of ["nope", "b", "c"]) {
      await expect(bake("base", { backend })).rejects.toThrow(`Cannot bake on backend "${backend}": not an enabled pool backend with snapshots (available: a)`);
    }
    const single = new Backend("single");
    const lifecycle = new LifecycleManager(config, state, single);
    await expect(lifecycle.bake("base", { backend: "a" })).rejects.toThrow('provider "single" is not a pool');
    expect(single.creates).toEqual([]);

    const result = await lifecycle.bake("base");
    expect(result).not.toHaveProperty("backends");
    expect(single.creates).toEqual([{ name: expect.any(String), size: "default", fromSnapshot: undefined }]);
  });
});

describe("project bakes on a pool", () => {
  test("every backend builds the project from its own base", async () => {
    const { a, b, bake } = setup();
    await bake("base");
    const result = await bake("my-app");
    expect([sources(a), sources(b)]).toEqual([[undefined, "base-t3"], [undefined, "base-t3"]]);
    expect([a.snapshots, b.snapshots]).toEqual([["base-t3", "env-my-app"], ["base-t3", "env-my-app"]]);
    expect(result.backends!.every((r) => r.ok && r.snapshot === "env-my-app")).toBe(true);
  });

  test("a backend without the base is skipped with the command that fixes it, and the others bake", async () => {
    const { a, b, bake } = setup();
    b.snapshots = ["base-t3"];
    const result = await bake("my-app");
    expect(a.creates).toEqual([]);
    expect(b.snapshots).toContain("env-my-app");
    expect(result.backends![0]).toMatchObject({ id: "a", ok: false, error: expect.stringContaining("sentinel bake base --backend a") });
    await expect(bake("my-app", { backend: "a" })).rejects.toThrow('it has no "base-t3" snapshot');
    await expect(bake("nope")).rejects.toThrow(/^Unknown bake target "nope"/);
  });

  test("with an unreachable backend, one without the base still does not build on the plain image", async () => {
    const { a, b, bake } = setup();
    a.down = true;
    await expect(bake("my-app")).rejects.toThrow(/a: ECONNREFUSED; b: it has no "base-t3" snapshot/);
    expect(b.creates).toEqual([]);
  });

  test("with no base anywhere, projects build on the plain image as before, bringing klav-forward for Git", async () => {
    const { a, b, config, bake, klavCalls } = setup();
    config.klav = { mode: "proxy", defaultTtl: "1h", defaultAllow: [], defaultDeny: [], defaultExpires: "1h", gitProfile: "github-git" };
    await bake("my-app");
    expect([sources(a), sources(b)]).toEqual([[undefined], [undefined]]);
    expect(klavCalls.map((c) => c.opts?.ensureForwarder)).toEqual([true, true]);

    await bake("base");
    klavCalls.length = 0;
    await bake("my-app");
    expect(klavCalls).toHaveLength(2);
    for (const call of klavCalls) expect(call.opts).not.toHaveProperty("ensureForwarder");
  });
});

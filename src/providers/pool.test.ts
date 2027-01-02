import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoatOAuthManagerFromConfig } from "../boat-oauth.ts";
import { boatApiProviderConfig, loadConfig, parseProviderConfig, resolveEnvironmentConfigs, type SentinelConfig } from "../config.ts";
import { qualifiedMcpServerAlias } from "../hub-mcp-gateway.ts";
import { parseGatewayHost, sandboxSlug } from "../hub-port-gateway.ts";
import { LifecycleManager } from "../lifecycle.ts";
import type { StateStore } from "../state.ts";
import { multiConfig } from "../testing/multi-env-config.ts";
import { assertRequiredProviderApiKey, createSandboxProvider, defaultPreviewAllowedHosts } from "./index.ts";
import { parsePooledId, POOL_ROLE_LABEL, PoolProvider, type PoolBackend, type PoolProviderOptions } from "./pool.ts";
import {
  listSandboxes,
  sandboxTraits,
  type CreateSandboxOptions,
  type ProviderCapability,
  type SandboxInfo,
  type SandboxProvider,
} from "./types.ts";

const dirs: string[] = [];
let warnings: string[] = [];
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  warnings = [];
  warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warnings.push(args.join(" ")));
});
afterEach(() => {
  warn.mockRestore();
  setSystemTime();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A backend that records every call it gets, with the raw sandbox ID. */
class Backend implements SandboxProvider {
  readonly capabilities: Set<ProviderCapability>;
  readonly creates: CreateSandboxOptions[] = [];
  readonly calls: unknown[][] = [];
  sandboxes: SandboxInfo[] = [];
  snapshots: string[] = [];
  createError: string | null = null;
  listError: string | null = null;
  createGate: Promise<void> | null = null;

  constructor(
    readonly name: string,
    capabilities: ProviderCapability[] = ["pause", "snapshots", "resize-disk"],
  ) {
    this.capabilities = new Set(capabilities);
  }
  async create(opts: CreateSandboxOptions) {
    const id = `${this.name}-${this.creates.push(opts)}`;
    await this.createGate;
    if (this.createError) throw new Error(this.createError);
    this.sandboxes.push({ id, name: opts.name, state: "running" });
    return id;
  }
  async list() {
    if (this.listError) throw new Error(this.listError);
    return this.sandboxes.map((s) => ({ ...s }));
  }
  async listSnapshots() {
    if (this.listError) throw new Error(this.listError);
    return [...this.snapshots];
  }
  private record<T>(result: T, ...call: unknown[]): Promise<T> {
    this.calls.push(call);
    return Promise.resolve(result);
  }
  info = (id: string) => this.record({ id, state: "running" }, "info", id);
  delete = (id: string) => this.record(undefined, "delete", id);
  exposePort = (id: string, port: number, opts?: unknown) => this.record({ url: "https://x" }, "exposePort", id, port, opts);
  exec = (id: string, ...rest: unknown[]) => this.record({ exitCode: 0, stdout: this.name, stderr: "" }, "exec", id, ...rest);
  execOk = (id: string, ...rest: unknown[]) => this.record(this.name, "execOk", id, ...rest);
  upload = (id: string, ...rest: unknown[]) => this.record(undefined, "upload", id, ...rest);
  download? = (id: string, ...rest: unknown[]) => this.record(undefined, "download", id, ...rest);
  pause = (id: string, opts?: unknown) => this.record(undefined, "pause", id, opts);
  resume = (id: string, size: string) => this.record("resumed" as const, "resume", id, size);
  canResize = (id: string, size: string) => this.record({ ok: true as const }, "canResize", id, size);
  resizeDisk = (id: string, gib: number, opts?: unknown) =>
    this.record({ ok: true as const, previousDiskGiB: 10, diskGiB: gib }, "resizeDisk", id, gib, opts);
  saveSnapshot = (id: string, name: string, opts?: unknown) => this.record(undefined, "saveSnapshot", id, name, opts);
}

function setup(extra: Partial<Record<"a" | "b" | "c", Partial<PoolBackend>>> = {}, opts: Partial<PoolProviderOptions> = {}) {
  const a = new Backend("a");
  const b = new Backend("b");
  const c = new Backend("c");
  const pool = new PoolProvider({
    backends: [
      { id: "a", provider: a, ...extra.a },
      { id: "b", provider: b, ...extra.b },
      ...(extra.c ? [{ id: "c", provider: c, ...extra.c }] : []),
    ],
    ...opts,
  });
  let n = 0;
  const create = (more: Partial<CreateSandboxOptions> = {}) => pool.create({ name: `t3s-${++n}`, size: "default", ...more });
  const createAs = (role: string) => create({ labels: { [POOL_ROLE_LABEL]: role } });
  return { a, b, c, pool, create, createAs };
}

describe("pool scheduling", () => {
  test("priority-fill fills the first backend up to maxActive, then spills over, and goes back once there is room", async () => {
    const { a, pool, create } = setup({ a: { maxActive: 2 } });
    a.sandboxes.push({ id: "old", name: "old", state: "stopped" });
    expect([await create(), await create(), await create()]).toEqual(["a__a-1", "a__a-2", "b__b-1"]);
    a.sandboxes = a.sandboxes.filter((s) => s.id !== "a-1");
    await pool.delete("a__a-1");
    expect(await create()).toBe("a__a-3");
  });

  test("parallel creates never pass maxActive, whatever the backend lists meanwhile", async () => {
    const { a, b, create } = setup({ a: { maxActive: 2 } });
    a.createGate = Bun.sleep(20);
    const ids = await Promise.all([create(), create(), create(), create()]);
    expect(ids.filter((id) => id.startsWith("a__"))).toHaveLength(2);
    expect(b.creates).toHaveLength(2);
    // Created but not listed yet: still takes up its place
    a.sandboxes = [];
    expect(await create()).toStartWith("b__");
  });

  test("a failed create moves on to the next backend and skips the failed one until the cooldown ends", async () => {
    const { a, create } = setup({}, { cooldownSecs: 60 });
    a.createError = "HTTP 503";
    expect(await create()).toBe("b__b-1");
    expect(warnings.join()).toContain('backend "a" (a) could not create t3s-1; skipping it for 60s: HTTP 503');
    a.createError = null;
    expect(await create()).toBe("b__b-2");
    expect(a.creates).toHaveLength(1);
    setSystemTime(Date.now() + 61_000);
    expect(await create()).toBe("a__a-2");
  });

  test("cooldownSecs 0 never skips a backend", async () => {
    const { a, create } = setup({}, { cooldownSecs: 0 });
    a.createError = "boom";
    await create();
    await create();
    expect(a.creates).toHaveLength(2);
  });

  test("a capped backend that cannot be listed, or never answers, is failed over", async () => {
    const down = setup({ a: { maxActive: 5 } });
    down.a.listError = "ECONNREFUSED";
    expect(await down.create()).toBe("b__b-1");
    const hung = setup({ a: { maxActive: 5 } }, { listTimeoutMs: 20 });
    hung.a.list = () => new Promise(() => {});
    expect(await hung.create()).toBe("b__b-1");
  });

  test("when every backend fails, the error gives each one's reason", async () => {
    const { a, b, create } = setup({ b: {}, c: { maxActive: 1 } });
    a.createError = "no capacity";
    await create();
    b.createError = "HTTP 500";
    await create();
    const err = (await create().catch((e) => e)) as Error;
    expect(err.message).toMatch(/a: skipped for another \d+s after: no capacity; b: skipped .* HTTP 500; c: full \(1\/1 active\)/);
  });

  test("round-robin takes turns, skips full backends and fails over", async () => {
    const { b, create } = setup({ b: {}, c: { maxActive: 1 } }, { strategy: "round-robin" });
    const turns = [];
    for (let i = 0; i < 6; i++) turns.push((await create()).slice(0, 1));
    expect(turns.join("")).toBe("abcaba");
    b.createError = "down";
    expect(await create()).toStartWith("a__");
  });

  test("roles: matching backends first, then burst, then fallback", async () => {
    const { a, b, c, createAs, create } = setup({ a: { roles: ["fallback"] }, b: { roles: ["burst"] }, c: { roles: ["primary"] } });
    expect(await create()).toStartWith("c__");
    expect(await createAs("subagent")).toStartWith("b__");
    c.createError = "down";
    expect(await create()).toStartWith("b__");
    b.createError = "down";
    expect(await create()).toStartWith("a__");
    expect(a.creates).toHaveLength(1);

    const only = setup({ a: { roles: ["primary"] }, b: { roles: ["subagent"] } });
    expect(await only.createAs("subagent")).toStartWith("b__");
    only.a.createError = "down";
    await expect(only.create()).rejects.toThrow(/a: down$/);
    await expect(only.createAs("burst")).rejects.toThrow('No pool backend accepts role "burst"');
    // Without roles, a backend takes any
    expect(await setup().createAs("subagent")).toStartWith("a__");
  });

  test("a disabled backend gets no new sandboxes but still serves the ones it has", async () => {
    const { a, pool, create } = setup({ a: { enabled: false } });
    expect(await create()).toStartWith("b__");
    await pool.exec("a__old", "true");
    expect(a.calls[0].slice(0, 3)).toEqual(["exec", "old", "true"]);
    expect((await listSandboxes(pool)).covers("a__old")).toBe(false);
  });
});

describe("pool snapshots", () => {
  test("a backend without the snapshot, or without snapshots at all, boots from its base image", async () => {
    const { a, b, pool, create } = setup();
    a.snapshots = ["env-app"];
    const fromSnapshot = "env-app";
    const onA = await create({ fromSnapshot });
    expect(a.creates[0].fromSnapshot).toBe("env-app");
    expect(pool.pool.bootedWithoutSnapshot(onA)).toBe(false);

    a.createError = "down";
    const onB = await create({ fromSnapshot });
    expect(b.creates[0].fromSnapshot).toBeUndefined();
    expect(pool.pool.bootedWithoutSnapshot(onB)).toBe(true);
    b.capabilities.delete("snapshots");
    b.snapshots = ["env-app"];
    await create({ fromSnapshot });
    expect(b.creates[1].fromSnapshot).toBeUndefined();
  });

  test("a snapshot baked after the backend cached its list is found", async () => {
    const { a, create } = setup();
    let fresh = false;
    Object.assign(a, {
      listSnapshots: async () => (fresh ? ["env-app"] : []),
      invalidateSnapshotCache: () => void (fresh = true),
    });
    await create({ fromSnapshot: "env-app" });
    expect(a.creates[0].fromSnapshot).toBe("env-app");
  });

  test("bakes go to the first backend that has the source snapshot, even when it is full or has another role", async () => {
    const { a, b, c, create } = setup({ b: { maxActive: 1, roles: ["subagent"] }, c: {} }, { strategy: "round-robin" });
    a.capabilities.delete("snapshots");
    b.sandboxes.push({ id: "busy", state: "running" });
    expect(await create({ forBake: true })).toStartWith("b__");
    c.snapshots = ["base-t3"];
    expect(await create({ forBake: true, fromSnapshot: "base-t3" })).toStartWith("c__");
    expect(c.creates[0]).toEqual({ name: "t3s-2", size: "default", fromSnapshot: "base-t3" });
    await expect(create({ forBake: true, fromSnapshot: "gone" })).rejects.toThrow(/b: has no snapshot "gone"/);
  });

  test("a bake for one backend goes there or nowhere, and its flags never reach the backend", async () => {
    const { a, b, create } = setup({ a: {}, b: { maxActive: 0, roles: ["fallback"] } }, { strategy: "round-robin" });
    b.snapshots = ["base-t3"];
    expect(await create({ forBake: true, forBakeBackend: "b" })).toBe("b__b-1");
    expect(await create({ forBake: true, forBakeBackend: "b", fromSnapshot: "base-t3" })).toBe("b__b-2");
    expect(b.creates).toEqual([
      { name: "t3s-1", size: "default", fromSnapshot: undefined },
      { name: "t3s-2", size: "default", fromSnapshot: "base-t3" },
    ]);

    b.createError = "HTTP 503";
    await expect(create({ forBake: true, forBakeBackend: "b" })).rejects.toThrow("Pool backend could not create t3s-3: b: HTTP 503");
    // The cooldown that failure started keeps chats away, not the next bake
    b.createError = null;
    expect(await create({ forBake: true, forBakeBackend: "b" })).toBe("b__b-4");
    expect(a.creates).toEqual([]);
  });

  test("a bake is refused on a backend that is unknown, disabled, without snapshots or without the source snapshot", async () => {
    const { a, b, c, create } = setup({ b: { enabled: false }, c: {} });
    c.capabilities.delete("snapshots");
    const bakeOn = (forBakeBackend: string, fromSnapshot?: string) => create({ forBake: true, forBakeBackend, fromSnapshot });
    await expect(bakeOn("nope")).rejects.toThrow('Unknown pool backend "nope" (configured: a, b, c)');
    await expect(bakeOn("b")).rejects.toThrow('Pool backend "b" is disabled');
    await expect(bakeOn("c")).rejects.toThrow('Pool backend "c" (c) does not support snapshots');
    await expect(bakeOn("a", "base-t3")).rejects.toThrow('a: has no snapshot "base-t3"');
    expect([...a.creates, ...b.creates, ...c.creates]).toEqual([]);
  });

  test("snapshotBackendIds lists the enabled backends that can save and list snapshots, in order", () => {
    const { a, b, c, pool } = setup({ c: {} });
    expect(pool.pool.snapshotBackendIds()).toEqual(["a", "b", "c"]);
    a.capabilities.delete("snapshots");
    Object.assign(b, { saveSnapshot: undefined });
    expect(pool.pool.snapshotBackendIds()).toEqual(["c"]);
    Object.assign(c, { listSnapshots: undefined });
    expect(pool.pool.snapshotBackendIds()).toEqual([]);
    expect(setup({ a: { enabled: false } }).pool.pool.snapshotBackendIds()).toEqual(["b"]);
  });

  test("listBackendSnapshots answers for one backend alone, past its cache", async () => {
    const { a, b, pool } = setup({ c: { enabled: false } });
    a.snapshots = ["base-t3"];
    let cached: string[] | null = ["old"];
    Object.assign(b, { listSnapshots: async () => cached ?? ["new"], invalidateSnapshotCache: () => void (cached = null) });
    expect(await pool.pool.listBackendSnapshots("a")).toEqual(["base-t3"]);
    expect(await pool.pool.listBackendSnapshots("b")).toEqual(["new"]);
    a.listError = "down";
    await expect(pool.pool.listBackendSnapshots("a")).rejects.toThrow("down");
    await expect(pool.pool.listBackendSnapshots("c")).rejects.toThrow("disabled");
    await expect(pool.pool.listBackendSnapshots("nope")).rejects.toThrow("Unknown pool backend");
  });

  test("listSnapshots joins what the reachable backends have", async () => {
    const { a, b, c, pool } = setup({ c: {} });
    a.snapshots = ["base-t3", "env-a"];
    b.snapshots = ["base-t3", "env-b"];
    c.listError = "down";
    expect((await pool.listSnapshots()).sort()).toEqual(["base-t3", "env-a", "env-b"]);
  });
});

describe("pool listing", () => {
  test("one unreachable backend does not hide the others, and its sandboxes are not reported gone", async () => {
    const { a, b, pool } = setup();
    a.listError = "ECONNREFUSED";
    b.sandboxes = [{ id: "1", name: "t3s-x", state: "idle", stoppedAt: null }];
    expect(await pool.list()).toEqual([{ id: "b__1", name: "t3s-x", state: "idle", stoppedAt: null }]);
    expect(warnings.join()).toContain("could not list backend a: ECONNREFUSED");
    const { covers } = await listSandboxes(pool);
    expect([covers("b__gone"), covers("a__1"), covers("removed__1"), covers("before-the-pool")]).toEqual([true, false, false, false]);
  });

  test("list fails when no backend answers, like a single provider", async () => {
    const { a, b, pool } = setup();
    a.listError = "x";
    b.listError = "y";
    await expect(pool.list()).rejects.toThrow("a: x; b: y");
  });

  test("two backends that turn out to share an account leave its sandboxes alone", async () => {
    const { a, b, pool } = setup();
    a.sandboxes = [{ id: "1", name: "t3s-x", state: "running" }];
    b.sandboxes = [{ id: "1", name: "t3s-x", state: "running" }, { id: "2", name: "t3s-y", state: "running" }];
    const { sandboxes, covers } = await listSandboxes(pool);
    expect(sandboxes.map((s) => s.id)).toEqual(["b__2"]);
    expect(covers("a__1")).toBe(false);
  });
});

describe("pool routing", () => {
  test("every call reaches the owning backend with its raw ID and the same arguments", async () => {
    const { a, b, pool } = setup();
    const signal = new AbortController().signal;
    expect(await pool.info("b__x__y")).toEqual({ id: "b__x__y", state: "running" });
    expect((await pool.exec("b__1", "ls", 5, { signal })).stdout).toBe("b");
    expect(await pool.execOk("b__1", "ls", 6, { signal })).toBe("b");
    await pool.upload("b__1", "/l", "/r", { signal });
    await pool.download!("b__1", "/r", "/l", 7);
    await pool.exposePort("b__1", 3773, { visibility: "public" });
    await pool.pause("b__1", { discardMemory: true });
    expect(await pool.resume("b__1", "large")).toBe("resumed");
    expect(await pool.canResize("b__1", "xlarge")).toEqual({ ok: true });
    expect(await pool.resizeDisk("b__1", 40)).toEqual({ ok: true, previousDiskGiB: 10, diskGiB: 40 });
    await pool.saveSnapshot("b__1", "env-app", { diskOnly: true });
    await pool.delete("b__1");
    expect(b.calls).toEqual([
      ["info", "x__y"],
      ["exec", "1", "ls", 5, { signal }],
      ["execOk", "1", "ls", 6, { signal }],
      ["upload", "1", "/l", "/r", { signal }],
      ["download", "1", "/r", "/l", 7],
      ["exposePort", "1", 3773, { visibility: "public" }],
      ["pause", "1", { discardMemory: true }],
      ["resume", "1", "large"],
      ["canResize", "1", "xlarge"],
      ["resizeDisk", "1", 40, undefined],
      ["saveSnapshot", "1", "env-app", { diskOnly: true }],
      ["delete", "1"],
    ]);
    expect(a.calls).toEqual([]);
  });

  test("unknown backends and malformed IDs are refused", async () => {
    const { pool } = setup();
    await expect(pool.info("nope__1")).rejects.toThrow('Unknown pool backend "nope" of sandbox "nope__1" (configured: a, b)');
    for (const id of ["plain", "__1", "a__", "A__1", "a_b__1"]) {
      await expect(pool.exec(id, "true")).rejects.toThrow("does not belong to this pool");
    }
  });

  test("traits and refusals are those of the sandbox's own backend", async () => {
    const { a, b, pool } = setup();
    b.capabilities.clear();
    b.download = undefined;
    Object.assign(a, { appliesSizeOnResume: true });
    expect([...pool.capabilities].sort()).toEqual(["pause", "resize-disk", "snapshots"]);
    expect(sandboxTraits(pool, "a__1")).toEqual({ name: "a", capabilities: a.capabilities, appliesSizeOnResume: true, canDownload: true });
    expect(sandboxTraits(pool, "b__1")).toEqual({ name: "b", capabilities: new Set(), appliesSizeOnResume: false, canDownload: false });
    await expect(pool.pause("b__1")).rejects.toThrow('"b" (b) does not support pause');
    await expect(pool.resume("b__1", "x")).rejects.toThrow("does not support resume");
    await expect(pool.download!("b__1", "/r", "/l")).rejects.toThrow("does not support file download");
    await expect(pool.saveSnapshot("b__1", "s")).rejects.toThrow("does not support snapshots");
    expect(await pool.canResize("b__1", "x")).toEqual({ ok: false, reason: expect.stringContaining("pause/resume") });
    expect(await pool.resizeDisk("b__1", 9)).toEqual({ ok: false, permanent: true, reason: expect.stringContaining("growing disks") });
    expect(b.calls).toEqual([]);
  });

  test("pooled IDs are safe where Sentinel puts sandbox IDs in names", () => {
    const id = `${"a".repeat(24)}__${"sb_0123456789abcdefghijklmnopqrstuvwxyz"}`;
    expect(parsePooledId(id)).toEqual({ backendId: "a".repeat(24), rawId: "sb_0123456789abcdefghijklmnopqrstuvwxyz" });
    expect(encodeURIComponent(id)).toBe(id);
    expect(id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/); // work-rescue file names
    expect(parseGatewayHost(`p3000-${sandboxSlug(id)}.example.com`, "example.com")?.slug).toBe(sandboxSlug(id));
    for (const alias of [qualifiedMcpServerAlias("github", id), qualifiedMcpServerAlias("github", "vps__1a2b")]) {
      expect(alias).toMatch(/^[a-z][a-z0-9_-]{0,47}$/);
    }
  });
});

test("dispose reaches every backend, disabled ones included, even when one fails", async () => {
  const { a, b, c, pool } = setup({ b: { enabled: false }, c: {} });
  const disposed: string[] = [];
  Object.assign(a, {
    dispose() {
      disposed.push("a");
      throw new Error("stuck");
    },
  });
  Object.assign(b, { dispose: async () => void disposed.push("b") });
  expect("dispose" in c).toBe(false);
  const done = pool.dispose();
  // Sentinel does not wait for it while stopping
  expect(disposed).toEqual(["a", "b"]);
  await done;
  expect(warnings.join()).toContain('could not shut down backend "a": stuck');
});

describe("pool config", () => {
  const backend = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    provider: { type: "instabox", apiKey: `key-${id}` },
    ...extra,
  });
  const parse = (raw: Record<string, unknown>) => parseProviderConfig({ type: "pool", ...raw });
  const poolOf = (raw: Record<string, unknown>) => {
    const cfg = parse(raw);
    if (cfg?.type !== "pool") throw new Error("not a pool");
    return cfg;
  };
  const withProvider = (provider: SentinelConfig["provider"], preview = true): SentinelConfig => ({
    ...multiConfig("/nonexistent"),
    environments: undefined,
    provider,
    hub: { host: "hub.test", ...(preview ? { preview: { mode: "desktop-proxy" } } : {}) } as SentinelConfig["hub"],
  });

  test("defaults and explicit fields", () => {
    expect(poolOf({ backends: [backend("vps")] })).toEqual({
      type: "pool",
      strategy: "priority-fill",
      cooldownSecs: 60,
      backends: [{ id: "vps", enabled: true, provider: { type: "instabox", apiKey: "key-vps" } }],
    });
    const full = backend("vps", { maxActive: 6, enabled: true, roles: ["primary", "subagent"], sleepAfterSecs: 0 });
    expect(poolOf({ strategy: "round-robin", cooldownSecs: 0, backends: [full] }).backends[0]).toEqual(full as never);
  });

  test.each([
    ["no backends", { backends: [] }, /backends must list at least one/],
    ["missing backends", {}, /backends must list at least one/],
    ["all disabled", { backends: [backend("a", { enabled: false })] }, /at least one enabled/],
    ["nested pool", { backends: [{ id: "a", provider: { type: "pool", backends: [backend("b")] } }] }, /pools do not nest/],
    ["duplicate id", { backends: [backend("a"), { ...backend("b"), id: "a" }] }, /backends\[1\]\.id "a" is used by another/],
    ["underscore id", { backends: [backend("a__b")] }, /backends\[0\]\.id must match/],
    ["uppercase id", { backends: [backend("VPS")] }, /\.id must match/],
    ["long id", { backends: [backend("a".repeat(25))] }, /\.id must match/],
    ["missing id", { backends: [{ provider: { type: "boat" } }] }, /\.id must match/],
    ["maxActive 0", { backends: [backend("a", { maxActive: 0 })] }, /maxActive must be a positive integer/],
    ["maxActive 1.5", { backends: [backend("a", { maxActive: 1.5 })] }, /maxActive must be a positive integer/],
    ...[-1, NaN, Infinity, "180", null].map(
      (bad) => [`sleepAfterSecs ${JSON.stringify(bad)} (${typeof bad})`, { backends: [backend("a", { sleepAfterSecs: bad })] }, /backends\[0\]\.sleepAfterSecs must be a number >= 0/] as [string, unknown, RegExp],
    ),
    ["cooldown", { cooldownSecs: -1, backends: [backend("a")] }, /cooldownSecs must be a number >= 0/],
    ["strategy", { strategy: "random", backends: [backend("a")] }, /strategy must be one of/],
    ["role", { backends: [backend("a", { roles: ["boss"] })] }, /roles must be a non-empty list/],
    ["empty roles", { backends: [backend("a", { roles: [] })] }, /roles must be a non-empty list/],
    ["enabled", { backends: [backend("a", { enabled: "no" })] }, /enabled must be true or false/],
    ["no provider", { backends: [{ id: "a" }] }, /backends\[0\]\.provider is required/],
    ["bad nested provider", { backends: [{ id: "a", provider: { type: "instabox", portAccess: "x" } }] }, /backends\[0\]\.provider\.portAccess/],
    ["same account", { backends: [backend("a"), { ...backend("b"), provider: backend("a").provider }] }, /same instabox account as backend "a"/],
    [
      "two OAuth backends",
      { backends: ["a", "b"].map((id) => ({ id, provider: { type: "boat-api", clientId: `boatapp_${id}` } })) },
      /only one boat-api backend using Sign in with Boat/,
    ],
  ])("rejects %s", (_name, raw, message) => {
    expect(() => parse(raw as Record<string, unknown>)).toThrow(message);
  });

  test("sleepAfterSecs reaches the sandboxes of its own backend; the others keep the environment's", () => {
    const provider = poolOf({ backends: [backend("vps", { sleepAfterSecs: 0 }), backend("cloud", { sleepAfterSecs: 180 }), backend("other")] });
    const config = withProvider(provider);
    const pool = createSandboxProvider(config);
    const lifecycle = new LifecycleManager(config, {} as StateStore, pool);
    expect(["vps__1", "cloud__1", "other__1", "gone__1"].map((id) => lifecycle.sleepAfterSecsFor(id))).toEqual([0, 180, 600, 600]);
  });

  test("boat.sleepAfterSecs takes 0 (never sleep on idle) and refuses what is not a number >= 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "pool-sleep-"));
    dirs.push(dir);
    const path = join(dir, "sentinel.yaml");
    const load = (value: string) => {
      writeFileSync(path, `domain: example.com\ncontrolSecret: s\nstateDir: ${dir}\nslots: [{ name: one }]\nboat: { sleepAfterSecs: ${value} }\n`);
      return loadConfig(path).boat.sleepAfterSecs;
    };
    expect(load("0")).toBe(0);
    expect(load("180")).toBe(180);
    for (const bad of ["-1", ".nan", "never", "true"]) expect(() => load(bad)).toThrow(/boat\.sleepAfterSecs" must be/);
  });

  test("serve requires the keys of enabled backends only", () => {
    const keyless = { type: "instabox", apiKey: "" } as const;
    const pool = poolOf({ backends: [backend("a"), backend("b")] });
    expect(() => assertRequiredProviderApiKey(pool)).not.toThrow();
    pool.backends[1].provider = keyless;
    expect(() => assertRequiredProviderApiKey(pool)).toThrow(/Pool backend "b": .*INSTABOX_API_KEY/s);
    pool.backends[1].enabled = false;
    expect(() => assertRequiredProviderApiKey(pool)).not.toThrow();
  });

  test("previews allow the domain of the backend that runs the sandbox", () => {
    const config = withProvider(poolOf({ backends: [backend("vps"), { id: "boat", provider: { type: "boat" } }] }));
    expect(defaultPreviewAllowedHosts(config, "vps__1")).toBe(".instabox.tech");
    expect(defaultPreviewAllowedHosts(config, "boat__1")).toBe(".on.boat.dev");
    expect(defaultPreviewAllowedHosts(config, "other__1")).toBeNull();
    expect(defaultPreviewAllowedHosts(withProvider(config.provider, false), "vps__1")).toBeNull();
    expect(defaultPreviewAllowedHosts(withProvider(undefined), "any")).toBe(".on.boat.dev");
  });

  test("Sign in with Boat works for a boat-api backend", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "pool-oauth-"));
    dirs.push(stateDir);
    const provider = poolOf({ backends: [backend("vps"), { id: "boat", provider: { type: "boat-api", clientId: "boatapp_x" } }] });
    expect(boatApiProviderConfig(provider)?.clientId).toBe("boatapp_x");
    expect(createBoatOAuthManagerFromConfig({ ...withProvider(provider), stateDir })).toBeDefined();
    expect(boatApiProviderConfig(poolOf({ backends: [backend("vps")] }))).toBeUndefined();
  });

  test("the factory builds every backend; single providers are untouched", () => {
    const pool = createSandboxProvider(
      withProvider(poolOf({ backends: [backend("vps"), { id: "cel", provider: { type: "celesto", apiKey: "k" } }] })),
    );
    expect(pool).toBeInstanceOf(PoolProvider);
    expect(sandboxTraits(pool, "vps__1").name).toBe("instabox");
    expect(sandboxTraits(pool, "cel__1")).toMatchObject({ name: "celesto", canDownload: false });
    for (const [provider, name] of [
      [undefined, "boat"],
      [{ type: "boat" }, "boat"],
      [{ type: "instabox", apiKey: "k" }, "instabox"],
    ] as Array<[SentinelConfig["provider"], string]>) {
      const single = createSandboxProvider(withProvider(provider));
      expect(single.pool).toBeUndefined();
      expect(single.name).toBe(name);
      expect(sandboxTraits(single, "a__b").capabilities).toBe(single.capabilities);
    }
  });

  test("sentinel.yaml: a pool per environment, still isolated from environments on the same provider", () => {
    const dir = mkdtempSync(join(tmpdir(), "pool-yaml-"));
    dirs.push(dir);
    const path = join(dir, "sentinel.yaml");
    const write = (boatPrefix: string) =>
      writeFileSync(
        path,
        `domain: example.com
controlSecret: s
stateDir: ${dir}
slots: []
environments:
  main:
    default: true
    host: main.example.com
    provider:
      type: pool
      backends:
        - { id: vps, maxActive: 6, provider: { type: instabox, apiKey: k1 } }
        - { id: boat, provider: { type: boat } }
    boat: { sandboxPrefix: t3s- }
  other:
    host: other.example.com
    provider: { type: boat }
    boat: { sandboxPrefix: ${boatPrefix} }
`,
      );
    write("t3o-");
    const envs = resolveEnvironmentConfigs(loadConfig(path));
    expect(envs.map((e) => e.config.provider?.type)).toEqual(["pool", "boat"]);
    write("t3s-other-");
    expect(() => resolveEnvironmentConfigs(loadConfig(path))).toThrow(/share the boat provider account family/);
  });

  const docker = (id: string, extra: Record<string, unknown> = {}) => ({ id, provider: { type: "docker", ...extra } });

  test("docker backends: distinct hosts, ports or container prefixes are separate", () => {
    const backends = [
      docker("local"),
      docker("local-b", { containerPrefix: "b-" }),
      docker("vps", { ssh: { host: "vps.test" } }),
      docker("vps-b", { containerPrefix: "b-", ssh: { host: "vps.test" } }),
      docker("vps-port", { ssh: { host: "vps.test", port: 2222 } }),
      docker("other", { ssh: { host: "other.test" } }),
    ];
    expect(poolOf({ backends }).backends.map((b) => b.provider)).toEqual(backends.map((b) => b.provider) as never);
  });

  test.each([
    ["the local daemon", {}, { baseImage: "debian:13" }],
    ["one SSH host", { ssh: { host: "vps.test" } }, { ssh: { host: "VPS.test", port: 22, user: "deploy" }, sizeMap: { big: { cpus: 1, memory: "1g" } } }],
    ["one prefix", { containerPrefix: "x-" }, { containerPrefix: "x-", network: "chats" }],
  ])("docker backends: two on %s are refused", (_name, first, second) => {
    expect(() => parse({ backends: [docker("a", first), docker("b", second)] })).toThrow(
      /backends\[1\]\.provider manages the same containers as docker backend "a"/,
    );
  });

  test("docker backends: an explicit prefix may not repeat the default one, at the root or in an environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "pool-docker-"));
    dirs.push(dir);
    const path = join(dir, "sentinel.yaml");
    const load = (body: string) => {
      writeFileSync(path, `domain: example.com\ncontrolSecret: s\nstateDir: ${dir}\n${body}`);
      return loadConfig(path);
    };
    const pool = (prefix: string) =>
      `{ type: pool, backends: [{ id: a, provider: { type: docker } }, { id: b, provider: { type: docker, containerPrefix: ${prefix} } }] }`;
    const root = (prefix: string) => `slots: [{ name: one }]\nboat: { sandboxPrefix: mine- }\nprovider: ${pool(prefix)}\n`;
    const env = (prefix: string) =>
      `slots: []\nenvironments:\n  main: { default: true, host: main.example.com, boat: { sandboxPrefix: mine- }, provider: ${pool(prefix)} }\n`;
    for (const [body, where] of [[root, "provider"], [env, "environments.main.provider"]] as const) {
      expect(() => load(body("mine-"))).toThrow(`${where}.backends[1].provider manages the same containers as docker backend "a"`);
      expect(() => load(body("other-"))).not.toThrow();
    }
  });

  test("docker backends: the factory gives each its own state directory and prefix; previews use the Sentinel domain", async () => {
    const provider = poolOf({ backends: [docker("vps", { ssh: { host: "vps.test" } }), docker("home", { containerPrefix: "home-" }), backend("ib")] });
    const config = { ...withProvider(provider), stateDir: "/nonexistent/state" };
    const pool = createSandboxProvider(config);
    const inner = (pool as unknown as { backends: Array<{ provider: Record<string, any> }> }).backends.map((b) => b.provider);
    expect(inner[0].tunnels.opts.registryPath).toBe("/nonexistent/state/pool/vps/docker-tunnels.json");
    expect(inner.slice(0, 2).map((p) => p.prefix)).toEqual([config.boat.sandboxPrefix, "home-"]);
    expect(sandboxTraits(pool, "vps__1")).toMatchObject({ name: "docker", appliesSizeOnResume: true, canDownload: true });
    expect(defaultPreviewAllowedHosts(config, "vps__1")).toBe(`.${config.domain}`);
    expect(defaultPreviewAllowedHosts(config, "ib__1")).toBe(".instabox.tech");
    expect(() => assertRequiredProviderApiKey(provider)).not.toThrow();
    await pool.dispose?.();
    await expect(inner[0].tunnels.open("c", 3773, "127.0.0.1:1")).rejects.toThrow("shut down");
  });
});

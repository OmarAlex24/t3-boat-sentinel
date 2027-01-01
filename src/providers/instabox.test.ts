import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveProviderPortVisibility } from "../config.ts";
import { createSandboxProvider, defaultPreviewAllowedHosts, InstaBoxProvider, INSTABOX_MISSING_KEY_MESSAGE } from "./index.ts";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
  rawBody?: Uint8Array;
}

interface FakeMachine {
  id: string;
  name: string;
  state: string;
  spec: { vcpus: number; memMiB: number; persistentDiskGiB?: number };
  runtime: { ready: boolean };
  metadata?: Record<string, string>;
  snapshot?: { id: string };
  updatedAt: string;
}

interface FakeOperation {
  id: string;
  machineId: string;
  type: string;
  state: "queued" | "running" | "succeeded" | "failed";
  error: { code?: string; message?: string } | null;
  pendingPolls: number;
}

interface FakeSnapshot {
  id: string;
  name: string;
  status: "pending" | "ready" | "failed";
  sizeLocked?: boolean;
  defaultSpec?: { vcpus: number; memMiB: number };
  pendingGets?: number;
  error?: string;
  createdAt?: string;
}

class FakeInstaBox {
  calls: Call[] = [];
  machines = new Map<string, FakeMachine>();
  operations = new Map<string, FakeOperation>();
  snapshots: FakeSnapshot[] = [];
  ports = new Map<string, { id: string; url: string; access: string; token: string }>();
  files = new Map<string, Uint8Array>();
  failNextOperation: { code: string; message: string } | null = null;
  createFailures: Array<{ status: number; code: string; message: string; retryable?: boolean; retryAfterSeconds?: number }> = [];
  execFailureHandler: ((cmd: string) => { status: number; code: string; message: string; retryable?: boolean; retryAfterSeconds?: number } | undefined) | undefined;
  failNextSnapshotError: string | null = null;
  deleteConflicts = 0;
  rejectStartSpec = false;
  snapshotPendingGets = 1;
  operationPendingPolls = 1;
  /** `PATCH /machines/{id}` answers 202 with an operation, or 200 with the machine (`inline`). */
  patchMode: "operation" | "inline" = "operation";
  /** Errors the next PATCHes answer, in order. */
  patchFailures: Array<{ status: number; code: string; message: string; retryable?: boolean }> = [];
  /** PATCHes refused with `409 operation_conflict` naming a running operation, like deletes. */
  patchConflicts = 0;
  /** An inline PATCH answer without `spec.persistentDiskGiB` (the provider then reads the machine). */
  patchOmitsDisk = false;
  execHandler: (
    cmd: string,
    timeout: number,
  ) => { stdout?: string; stderr?: string; exitCode?: number | null; timedOut?: boolean; truncated?: boolean } | undefined = () => undefined;
  private machineSeq = 1;
  private operationSeq = 1;
  private snapshotSeq = 1;
  private portTokenSeq = 1;

  seedMachine(id: string, state = "running", spec: FakeMachine["spec"] = { vcpus: 4, memMiB: 8192 }): FakeMachine {
    const machine: FakeMachine = {
      id,
      name: `box-${id}`,
      state,
      spec,
      runtime: { ready: state === "running" },
      updatedAt: "2025-01-01T00:00:00Z",
    };
    this.machines.set(id, machine);
    return machine;
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(String(input));
    const path = u.pathname.replace(/^\/v1/, "");
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
    let body: Record<string, unknown> | undefined;
    let rawBody: Uint8Array | undefined;
    if (init.body !== undefined) {
      if (typeof init.body === "string") body = JSON.parse(init.body) as Record<string, unknown>;
      else rawBody = new Uint8Array(init.body as Uint8Array);
    }
    const call: Call = { method: init.method ?? "GET", path, query: u.searchParams, headers, body, rawBody };
    this.calls.push(call);

    const json = (status: number, data: unknown) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    const error = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
      json(status, { error: { code, message, requestId: "req_test", retryable: false, ...extra } });
    const header = (name: string) =>
      Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
    if (header("x-api-key") !== "ibk_test") return error(401, "invalid_key", "bad API key");

    const newOperation = (type: string, machineId: string): FakeOperation => {
      const op: FakeOperation = {
        id: `op_${this.operationSeq++}`,
        machineId,
        type,
        state: "running",
        error: null,
        pendingPolls: this.operationPendingPolls,
      };
      if (this.failNextOperation) {
        op.error = this.failNextOperation;
        op.pendingPolls = 0;
        this.failNextOperation = null;
      }
      this.operations.set(op.id, op);
      return op;
    };
    const needsIdempotency =
      (call.method === "POST" && (path === "/machines" || /^\/machines\/[^/]+\/(start|stop|suspend|resume|snapshots)$/.test(path))) ||
      (call.method === "DELETE" && (/^\/machines\/[^/]+$/.test(path) || /^\/snapshots\/[^/]+$/.test(path))) ||
      (call.method === "PATCH" && /^\/machines\/[^/]+$/.test(path));
    if (needsIdempotency && !header("idempotency-key")) return error(400, "bad_request", "missing Idempotency-Key");

    if (call.method === "POST" && path === "/machines") {
      const failure = this.createFailures.shift();
      if (failure) {
        return error(failure.status, failure.code, failure.message, {
          ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
          ...(failure.retryAfterSeconds !== undefined ? { retryAfterSeconds: failure.retryAfterSeconds } : {}),
        });
      }
      // Like InstaBox: a size-locked snapshot is restored at its own spec and refuses another one
      const source = this.snapshots.find((s) => s.id === body?.snapshotId);
      if (source?.sizeLocked && (body?.vcpus !== undefined || body?.memMiB !== undefined)) {
        return error(400, "spec_not_allowed", "this snapshot is size-locked");
      }
      const inherited = source?.sizeLocked ? source.defaultSpec : undefined;
      const id = `m_test${String(this.machineSeq++).padStart(3, "0")}`;
      const machine = this.seedMachine(id, "running", {
        vcpus: Number(body?.vcpus ?? inherited?.vcpus ?? 4),
        memMiB: Number(body?.memMiB ?? inherited?.memMiB ?? 8192),
      });
      machine.name = String(body?.name ?? machine.name);
      if (body?.metadata && typeof body.metadata === "object") {
        machine.metadata = Object.fromEntries(Object.entries(body.metadata as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
      }
      if (body?.snapshotId) machine.snapshot = { id: String(body.snapshotId) };
      const op = newOperation("create", id);
      return json(202, op);
    }

    if (call.method === "GET" && path === "/machines") {
      return json(200, { machines: [...this.machines.values()], nextCursor: null });
    }

    const opMatch = path.match(/^\/operations\/([^/]+)$/);
    if (call.method === "GET" && opMatch) {
      const op = this.operations.get(opMatch[1]);
      if (!op) return error(404, "not_found", "operation not found");
      if (op.error) op.state = "failed";
      else if (op.pendingPolls > 0) op.pendingPolls--;
      else op.state = "succeeded";
      return json(200, op);
    }

    if (call.method === "GET" && path === "/snapshots") {
      return json(200, { snapshots: this.snapshots });
    }
    const snapMatch = path.match(/^\/snapshots\/([^/]+)$/);
    if (snapMatch) {
      const snap = this.snapshots.find((s) => s.id === snapMatch[1]);
      if (!snap) return error(404, "not_found", "snapshot not found");
      if (call.method === "GET") {
        if (snap.status === "pending" && (snap.pendingGets ?? this.snapshotPendingGets) > 0) {
          snap.pendingGets = (snap.pendingGets ?? this.snapshotPendingGets) - 1;
        } else if (snap.status === "pending") {
          if (this.failNextSnapshotError) {
            snap.status = "failed";
            snap.error = this.failNextSnapshotError;
            this.failNextSnapshotError = null;
          } else {
            snap.status = "ready";
          }
        }
        return json(200, snap);
      }
      if (call.method === "DELETE") {
        if (header("x-confirm-delete") !== snap.id && header("x-confirm-delete") !== snap.name) {
          return error(409, "delete_confirmation_required", "send the snapshot ID or exact name");
        }
        this.snapshots = this.snapshots.filter((s) => s.id !== snap.id);
        return new Response(null, { status: 204 });
      }
    }

    const machineMatch = path.match(/^\/machines\/([^/]+)(?:\/(.*))?$/);
    if (!machineMatch) return error(404, "not_found", "route not found");
    const machine = this.machines.get(machineMatch[1]);
    if (!machine) return error(404, "not_found", "machine not found");
    const sub = machineMatch[2];

    if (!sub && call.method === "GET") return json(200, machine);
    if (!sub && call.method === "PATCH") {
      const failure = this.patchFailures.shift();
      if (failure) {
        return error(failure.status, failure.code, failure.message, failure.retryable !== undefined ? { retryable: failure.retryable } : {});
      }
      if (this.patchConflicts > 0) {
        this.patchConflicts--;
        const active = newOperation("start", machine.id);
        return error(409, "operation_conflict", "another operation is active", { operationId: active.id, retryable: true });
      }
      const target = Number(body?.persistentDiskGiB);
      if (!Number.isInteger(target)) return error(400, "invalid_request", "persistentDiskGiB must be an integer");
      if (target < (machine.spec.persistentDiskGiB ?? 20)) return error(400, "disk_too_small", "disks cannot shrink");
      machine.spec.persistentDiskGiB = target;
      if (this.patchMode === "inline") {
        const shown = this.patchOmitsDisk ? { ...machine, spec: { vcpus: machine.spec.vcpus, memMiB: machine.spec.memMiB } } : machine;
        return json(200, shown);
      }
      return json(202, newOperation("resize-disk", machine.id));
    }
    if (!sub && call.method === "DELETE") {
      if (header("x-confirm-delete") !== machine.id && header("x-confirm-delete") !== machine.name) {
        return error(409, "delete_confirmation_required", "send the machine ID or exact name");
      }
      if (this.deleteConflicts > 0) {
        this.deleteConflicts--;
        const active = newOperation("create", machine.id);
        return error(409, "operation_conflict", "another operation is active", { operationId: active.id, retryable: true });
      }
      machine.state = "deleting";
      const op = newOperation("delete", machine.id);
      this.machines.delete(machine.id);
      return json(202, op);
    }

    if (["suspend", "resume", "start", "stop"].includes(sub ?? "") && call.method === "POST") {
      if (sub === "start" && this.rejectStartSpec && (body?.vcpus !== undefined || body?.memMiB !== undefined)) {
        return error(400, "spec_not_allowed", "requested size is not available on this plan", { retryable: false });
      }
      if (sub === "suspend") machine.state = "suspended";
      if (sub === "resume" || sub === "start") {
        machine.state = "running";
        machine.runtime.ready = true;
        if (body?.vcpus) machine.spec.vcpus = Number(body.vcpus);
        if (body?.memMiB) machine.spec.memMiB = Number(body.memMiB);
      }
      if (sub === "stop") {
        machine.state = "stopped";
        machine.runtime.ready = false;
      }
      return json(202, newOperation(sub!, machine.id));
    }

    if (sub === "snapshots" && call.method === "POST") {
      const snap: FakeSnapshot = {
        id: `sn_test${this.snapshotSeq++}`,
        name: String(body?.name ?? ""),
        status: "pending",
        // Like InstaBox: every snapshot, of a stopped machine too, locks its restores' create spec
        sizeLocked: true,
        defaultSpec: { ...machine.spec },
        pendingGets: this.snapshotPendingGets,
      };
      this.snapshots.push(snap);
      return json(202, snap);
    }

    if (sub === "ports" && call.method === "POST") {
      const port = Number(body?.port);
      const key = `${machine.id}:${port}`;
      const access = String(body?.access ?? "public");
      const existing = this.ports.get(key);
      if (existing && !body?.rotateToken) {
        if (existing.access !== access) {
          existing.access = access;
          existing.id = `pub_${access}`;
        }
        return json(200, { id: existing.id, port, url: existing.url, access: existing.access });
      }
      const token = `ibp_${this.portTokenSeq++}`;
      const entry = { id: `pub_${access}`, url: `https://${port}-${machine.id}.instabox.tech`, access, token };
      this.ports.set(key, entry);
      return json(existing ? 200 : 201, {
        id: entry.id,
        port,
        url: entry.url,
        access,
        token,
        tokenUrl: `${entry.url}?_token=${token}`,
      });
    }

    if (sub === "exec" && call.method === "POST") {
      const cmd = String(body?.cmd ?? "");
      const timeout = Number(body?.timeoutSeconds ?? 60);
      const failure = this.execFailureHandler?.(cmd);
      if (failure) {
        return error(failure.status, failure.code, failure.message, {
          ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
          ...(failure.retryAfterSeconds !== undefined ? { retryAfterSeconds: failure.retryAfterSeconds } : {}),
        });
      }
      const custom = this.execHandler(cmd, timeout);
      if (custom) return json(200, { stdout: "", stderr: "", timedOut: false, truncated: false, ...custom });
      return json(200, { stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false, truncated: false });
    }

    if (sub === "files" && call.method === "PUT") {
      const p = u.searchParams.get("path") ?? "";
      const bytes = rawBody ?? new Uint8Array();
      this.files.set(`${machine.id}:${p}`, bytes);
      return json(201, {
        path: p,
        size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mode: u.searchParams.get("mode") ?? "0644",
        created: true,
      });
    }

    if (sub === "files/content" && call.method === "GET") {
      const p = u.searchParams.get("path") ?? "";
      if (p.startsWith("/dev/shm/")) return error(400, "invalid_path", "path outside the machine home");
      const bytes = this.files.get(`${machine.id}:${p}`);
      if (!bytes) return error(404, "not_found", "file not found");
      return new Response(bytes as unknown as BodyInit, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }

    return error(404, "not_found", "route not found");
  };

  callsTo(pathPart: string): Call[] {
    return this.calls.filter((c) => c.path.includes(pathPart));
  }
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(opts: Partial<ConstructorParameters<typeof InstaBoxProvider>[0]> = {}) {
  const fake = new FakeInstaBox();
  const provider = new InstaBoxProvider({
    apiKey: "ibk_test",
    fetch: fake.fetch,
    sleep: async () => {},
    pollIntervalMs: 1,
    ...opts,
  });
  return { fake, provider };
}

function header(call: Call | undefined, name: string): string | undefined {
  return Object.entries(call?.headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];
}

describe("InstaBoxProvider", () => {
  test("declares pause, snapshots, private-preview and resize-disk; missing key fails lazily", async () => {
    const { provider } = setup();
    expect([...provider.capabilities].sort()).toEqual(["pause", "private-preview", "resize-disk", "snapshots"]);
    const keyless = new InstaBoxProvider({ apiKey: " ", fetch: async () => new Response("{}") });
    await expect(keyless.info("m_missing")).rejects.toThrow(INSTABOX_MISSING_KEY_MESSAGE);
  });

  test("create sends auth/idempotency headers, template, spec, metadata, and polls the operation", async () => {
    const { fake, provider } = setup();
    const id = await provider.create({
      name: "t3s-hub-test",
      size: "4cpu-8gb",
      environment: "boat-only-environment",
      labels: { project: "app" },
    });
    expect(id).toBe("m_test001");
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/machines")!;
    expect(header(create, "x-api-key")).toBe("ibk_test");
    expect(header(create, "idempotency-key")).toBeTruthy();
    expect(create.body).toMatchObject({
      name: "t3s-hub-test",
      templateId: "agent-browser",
      vcpus: 4,
      memMiB: 8192,
      metadata: { project: "app" },
    });
    expect(create.body).not.toHaveProperty("env");
    expect(create.body).not.toHaveProperty("persistentDiskGiB");
    const polls = fake.callsTo("/operations/");
    expect(polls.length).toBeGreaterThanOrEqual(2);
    expect(polls[0]!.query.get("wait")).toMatch(/^\d+s$/);
  });

  test("custom template, baseUrl trailing /v1, size map aliases/specs, and idle suspend are applied", async () => {
    const { fake, provider } = setup({
      baseUrl: "https://instabox.example/v1/",
      templateId: "custom-template",
      idleSuspendMinutes: 15,
      sizeMap: { medium: "4cpu-8gb", huge: { vcpus: 16, memMiB: 32768 } },
    });
    await provider.create({ name: "x", size: "huge" });
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/machines")!;
    expect(create.body).toMatchObject({
      templateId: "custom-template",
      vcpus: 16,
      memMiB: 32768,
      autoSuspendAfterSeconds: 900,
    });
    await provider.create({ name: "medium-test", size: "medium" });
    const aliased = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines").at(-1)!;
    expect(aliased.body).toMatchObject({ vcpus: 4, memMiB: 8192 });

    const plain = setup();
    await plain.provider.create({ name: "legacy-default", size: "default" });
    const legacy = plain.fake.calls.find((c) => c.method === "POST" && c.path === "/machines")!;
    expect(legacy.body).toMatchObject({ vcpus: 4, memMiB: 8192 });
  });

  test("create from a snapshot omits size fields only when the snapshot is sizeLocked", async () => {
    const { fake, provider } = setup();
    fake.snapshots.push(
      { id: "sn_locked", name: "locked", status: "ready", sizeLocked: true },
      { id: "sn_open", name: "open", status: "ready", sizeLocked: false },
    );

    await provider.create({ name: "from-locked", size: "8cpu-16gb", fromSnapshot: "locked" });
    let create = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines").at(-1)!;
    expect(create.body).toMatchObject({ snapshotId: "sn_locked" });
    expect(create.body).not.toHaveProperty("vcpus");
    expect(create.body).not.toHaveProperty("memMiB");

    await provider.create({ name: "from-open", size: "8cpu-16gb", fromSnapshot: "open" });
    create = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines").at(-1)!;
    expect(create.body).toMatchObject({ snapshotId: "sn_open", vcpus: 8, memMiB: 16384 });

    await expect(provider.create({ name: "missing", size: "4cpu-8gb", fromSnapshot: "missing" })).rejects.toThrow(
      /snapshot not found/,
    );
  });

  test("Boat size names map to Boat's real specs; explicit specs are unchanged", async () => {
    const { fake, provider } = setup();
    const expected: Array<[string, { vcpus: number; memMiB: number }]> = [
      ["default", { vcpus: 4, memMiB: 8192 }],
      ["medium", { vcpus: 4, memMiB: 8192 }],
      ["large", { vcpus: 8, memMiB: 16384 }],
      ["xlarge", { vcpus: 16, memMiB: 32768 }],
      ["xxlarge", { vcpus: 32, memMiB: 65536 }],
      ["xxxlarge", { vcpus: 32, memMiB: 65536 }],
      ["2cpu-4gb", { vcpus: 2, memMiB: 4096 }],
      ["4cpu-8gb", { vcpus: 4, memMiB: 8192 }],
      ["8cpu-16gb", { vcpus: 8, memMiB: 16384 }],
      ["16cpu-32gb", { vcpus: 16, memMiB: 32768 }],
      ["32cpu-64gb", { vcpus: 32, memMiB: 65536 }],
    ];
    for (const [size] of expected) await provider.create({ name: `size-${size}`, size });
    const creates = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines");
    expect(creates.map((c) => [c.body?.metadata && (c.body.metadata as Record<string, string>)["t3-sentinel-size"], { vcpus: c.body?.vcpus, memMiB: c.body?.memMiB }])).toEqual(
      expected,
    );
  });

  test("create resizes a size-locked restore to the requested size before first use; routine wakes keep it", async () => {
    const { fake, provider } = setup();
    fake.snapshots.push({ id: "sn_base", name: "base-t3", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } });
    const id = await provider.create({ name: "horizon", size: "large", fromSnapshot: "base-t3" });
    const machine = fake.machines.get(id)!;
    const lifecycle = () =>
      fake.calls
        .filter((c) => c.method === "POST" && /^\/machines\/[^/]+\/(start|stop|suspend|resume)$/.test(c.path) && c.path.startsWith(`/machines/${id}/`))
        .map((c) => [c.path.split("/").pop(), c.body]);

    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/machines")!;
    expect(create.body).not.toHaveProperty("vcpus");
    expect(lifecycle()).toEqual([
      ["stop", {}],
      ["start", { vcpus: 8, memMiB: 16384 }],
    ]);
    expect(machine).toMatchObject({ state: "running", spec: { vcpus: 8, memMiB: 16384 } });
    expect(machine.metadata).toMatchObject({ "t3-sentinel-size": "large", "t3-sentinel-size-locked": "1" });
    // /home/user is aligned on the resized machine, after its start
    const startIndex = fake.calls.findIndex((c) => c.path === `/machines/${id}/start`);
    const homeIndex = fake.calls.findIndex((c) => c.path === `/machines/${id}/exec` && String(c.body?.cmd).includes("/home/user"));
    expect(homeIndex).toBeGreaterThan(startIndex);
    expect(fake.calls.some((c) => c.method === "DELETE")).toBe(false);

    // Routine wakes at the recorded size keep the resized spec: memory resumed, a cold start sends no spec
    await provider.pause(id);
    await expect(provider.resume(id, "large")).resolves.toBe("resumed");
    await provider.pause(id, { discardMemory: true });
    await expect(provider.resume(id, "large")).resolves.toBe("resumed");
    expect(lifecycle().slice(2)).toEqual([
      ["suspend", {}],
      ["resume", {}],
      ["stop", {}],
      ["start", {}],
    ]);
    expect(machine).toMatchObject({ state: "running", spec: { vcpus: 8, memMiB: 16384 } });

    // An auto-upsize still resizes it
    await expect(provider.canResize(id, "xlarge")).resolves.toEqual({ ok: true });
    await provider.pause(id, { discardMemory: true });
    await expect(provider.resume(id, "xlarge")).resolves.toBe("resumed");
    expect(lifecycle().at(-1)).toEqual(["start", { vcpus: 16, memMiB: 32768 }]);
  });

  test("a project bake at a larger size snapshots that spec, so its restores take the fast path", async () => {
    const { fake, provider } = setup();
    fake.snapshots.push({ id: "sn_base", name: "base-t3", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } });
    // The bake VM: restored from base-t3 at "large", resized, then snapshotted disk-only
    const bakeId = await provider.create({ name: "bake-horizon-stack", size: "large", fromSnapshot: "base-t3" });
    await provider.saveSnapshot(bakeId, "env-horizon-stack", { diskOnly: true });
    const baked = fake.snapshots.find((s) => s.name.startsWith("env-horizon-stack--"))!;
    expect(baked).toMatchObject({ status: "ready", sizeLocked: true, defaultSpec: { vcpus: 8, memMiB: 16384 } });

    const callsBefore = fake.calls.length;
    const id = await provider.create({ name: "chat-horizon", size: "large", fromSnapshot: "env-horizon-stack" });
    const later = fake.calls.slice(callsBefore);
    expect(later.some((c) => c.method === "POST" && /\/(start|stop|suspend|resume)$/.test(c.path))).toBe(false);
    expect(fake.machines.get(id)).toMatchObject({ state: "running", spec: { vcpus: 8, memMiB: 16384 } });
    expect(later.some((c) => c.path === `/machines/${id}/exec` && String(c.body?.cmd).includes("/home/user"))).toBe(true);
  });

  test("a plan-refused size during create keeps the restore at the snapshot's spec instead of failing the chat", async () => {
    const { fake, provider } = setup();
    fake.snapshots.push({ id: "sn_base", name: "base-t3", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } });
    fake.rejectStartSpec = true;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const id = await provider.create({ name: "free-plan", size: "large", fromSnapshot: "base-t3" });
      const starts = fake.calls.filter((c) => c.method === "POST" && c.path === `/machines/${id}/start`);
      expect(starts.map((c) => c.body)).toEqual([{ vcpus: 8, memMiB: 16384 }, {}]);
      expect(fake.machines.get(id)).toMatchObject({ state: "running", spec: { vcpus: 4, memMiB: 8192 } });
      expect(fake.calls.some((c) => c.method === "DELETE")).toBe(false);
      expect(fake.calls.some((c) => c.path === `/machines/${id}/exec` && String(c.body?.cmd).includes("/home/user"))).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/size "large" \(8 vCPU \/ 16384 MiB\) was refused; keeping the snapshot's 4 vCPU \/ 8192 MiB[\s\S]*free plan/);
    } finally {
      warn.mockRestore();
    }
  });

  test("failed operations surface their InstaBox error code and message", async () => {
    const { fake, provider } = setup();
    fake.failNextOperation = { code: "no_capacity", message: "no host capacity" };
    await expect(provider.create({ name: "x", size: "4cpu-8gb" })).rejects.toThrow(/no_capacity: no host capacity/);

    const specRejected = setup();
    specRejected.fake.failNextOperation = { code: "spec_not_allowed", message: "size unavailable on this plan" };
    await expect(specRejected.provider.create({ name: "spec", size: "8cpu-16gb" })).rejects.toThrow(/free plan supports only 4 vCPU/);
  });

  test("delete requires and sends X-Confirm-Delete, then polls the delete operation", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_del");
    await provider.delete("m_del");
    const del = fake.calls.find((c) => c.method === "DELETE" && c.path === "/machines/m_del")!;
    expect(header(del, "idempotency-key")).toBeTruthy();
    expect(header(del, "x-confirm-delete")).toBe("m_del");
    expect(fake.callsTo("/operations/").length).toBeGreaterThanOrEqual(2);
    expect(fake.machines.has("m_del")).toBe(false);
    await expect(provider.delete("m_del")).resolves.toBeUndefined();
  });

  test("delete waits out a retryable operation_conflict and retries", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_busy");
    fake.deleteConflicts = 1;
    await provider.delete("m_busy");
    const deletes = fake.calls.filter((c) => c.method === "DELETE" && c.path === "/machines/m_busy");
    expect(deletes.length).toBe(2);
    expect(fake.machines.has("m_busy")).toBe(false);
  });

  test("pause suspends a running machine", async () => {
    const { fake, provider } = setup();
    const machine = fake.seedMachine("m_pause");
    await provider.pause("m_pause");
    const suspend = fake.calls.find((c) => c.method === "POST" && c.path === "/machines/m_pause/suspend")!;
    expect(header(suspend, "idempotency-key")).toBeTruthy();
    expect(machine.state).toBe("suspended");
  });

  test("pause with discardMemory stops a running machine directly instead of suspending it", async () => {
    const { fake, provider } = setup();
    const machine = fake.seedMachine("m_fast");
    await provider.pause("m_fast", { discardMemory: true });
    const stop = fake.calls.find((c) => c.method === "POST" && c.path === "/machines/m_fast/stop")!;
    expect(stop.body).toEqual({});
    expect(header(stop, "idempotency-key")).toBeTruthy();
    expect(fake.calls.some((c) => c.path === "/machines/m_fast/suspend")).toBe(false);
    expect(machine.state).toBe("stopped");

    // A suspended machine drops its memory image the same way; a stopped one needs nothing
    const suspended = fake.seedMachine("m_fast_susp", "suspended");
    await provider.pause("m_fast_susp", { discardMemory: true });
    expect(fake.calls.find((c) => c.path === "/machines/m_fast_susp/stop")!.body).toEqual({ discardMemory: true });
    expect(suspended.state).toBe("stopped");
    fake.seedMachine("m_fast_stopped", "stopped");
    await provider.pause("m_fast_stopped", { discardMemory: true });
    expect(fake.calls.some((c) => c.method === "POST" && c.path.startsWith("/machines/m_fast_stopped/"))).toBe(false);

    // An ordinary pause still suspends with memory intact
    const idle = fake.seedMachine("m_idle");
    await provider.pause("m_idle");
    expect(fake.calls.some((c) => c.path === "/machines/m_idle/suspend")).toBe(true);
    expect(fake.calls.some((c) => c.path === "/machines/m_idle/stop")).toBe(false);
    expect(idle.state).toBe("suspended");
  });

  test("canResize allows every configured size, size-locked restores included, and refuses unknown sizes or gone machines", async () => {
    const { fake, provider } = setup();
    const locked = fake.seedMachine("m_can_locked", "running", { vcpus: 4, memMiB: 8192 });
    locked.snapshot = { id: "sn_locked" };
    fake.snapshots.push({ id: "sn_locked", name: "locked", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } });
    await expect(provider.canResize("m_can_locked", "8cpu-16gb")).resolves.toEqual({ ok: true });
    await expect(provider.canResize("m_can_locked", "4cpu-8gb")).resolves.toEqual({ ok: true });

    const recorded = fake.seedMachine("m_can_meta", "suspended", { vcpus: 4, memMiB: 8192 });
    recorded.metadata = { "t3-sentinel-size": "4cpu-8gb", "t3-sentinel-size-locked": "1" };
    await expect(provider.canResize("m_can_meta", "8cpu-16gb")).resolves.toEqual({ ok: true });

    const free = fake.seedMachine("m_can_free", "running", { vcpus: 4, memMiB: 8192 });
    free.metadata = { "t3-sentinel-size": "4cpu-8gb", "t3-sentinel-size-locked": "0" };
    await expect(provider.canResize("m_can_free", "8cpu-16gb")).resolves.toEqual({ ok: true });
    await expect(provider.canResize("m_can_free", "no-such-size")).resolves.toMatchObject({ ok: false });
    await expect(provider.canResize("m_can_missing", "8cpu-16gb")).resolves.toEqual({ ok: false, reason: "machine not found" });
    fake.seedMachine("m_can_error", "error");
    await expect(provider.canResize("m_can_error", "8cpu-16gb")).resolves.toEqual({ ok: false, reason: "machine is error" });
    // Only reads: nothing was paused or stopped
    expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  test("resume uses resume for suspended machines and start for stopped machines", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_susp", "suspended");
    fake.seedMachine("m_stop", "stopped");

    await expect(provider.resume("m_susp", "4cpu-8gb")).resolves.toBe("resumed");
    expect(fake.calls.some((c) => c.path === "/machines/m_susp/resume")).toBe(true);
    expect(fake.calls.some((c) => c.path === "/machines/m_susp/start")).toBe(false);

    await expect(provider.resume("m_stop", "4cpu-8gb")).resolves.toBe("resumed");
    const start = fake.calls.find((c) => c.path === "/machines/m_stop/start")!;
    expect(start.body).toEqual({});
  });

  test("resume resizing a suspended machine discards memory, then starts with the requested spec", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_resize", "suspended", { vcpus: 4, memMiB: 8192 });
    await expect(provider.resume("m_resize", "8cpu-16gb")).resolves.toBe("resumed");
    const stop = fake.calls.find((c) => c.path === "/machines/m_resize/stop")!;
    expect(stop.body).toEqual({ discardMemory: true });
    const start = fake.calls.find((c) => c.path === "/machines/m_resize/start")!;
    expect(start.body).toEqual({ vcpus: 8, memMiB: 16384 });
  });

  test("resume returns data_expired when the machine is gone", async () => {
    const { provider } = setup();
    await expect(provider.resume("m_gone", "4cpu-8gb")).resolves.toBe("data_expired");
  });

  test("saveSnapshot replaces an existing same-name snapshot and waits until ready", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_snap", "stopped");
    fake.snapshots.push({ id: "sn_old", name: "base", status: "ready" });
    await provider.saveSnapshot("m_snap", "base");

    const del = fake.calls.find((c) => c.method === "DELETE" && c.path === "/snapshots/sn_old")!;
    expect(header(del, "idempotency-key")).toBeTruthy();
    expect(header(del, "x-confirm-delete")).toBe("sn_old");
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/machines/m_snap/snapshots")!;
    expect(String(create.body?.name)).toMatch(/^base--[a-z0-9-]+$/);
    expect(header(create, "idempotency-key")).toBeTruthy();
    const newSnap = fake.snapshots.find((s) => s.name.startsWith("base--"))!;
    expect(newSnap.status).toBe("ready");
    expect(fake.calls.filter((c) => c.method === "GET" && c.path === `/snapshots/${newSnap.id}`).length).toBeGreaterThanOrEqual(2);
  });

  test("listSnapshots returns sorted ready snapshot names", async () => {
    const { fake, provider } = setup();
    fake.snapshots.push(
      { id: "sn_c", name: "zeta", status: "ready" },
      { id: "sn_b", name: "pending", status: "pending" },
      { id: "sn_a", name: "alpha", status: "ready" },
    );
    await expect(provider.listSnapshots()).resolves.toEqual(["alpha", "zeta"]);
  });

  test("exposePort private returns a Cookie gate and never Authorization, reuses cached token, and rotates on cold re-expose", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_port");
    const first = await provider.exposePort("m_port", 3000);
    expect(first.url).toBe("https://3000-m_port.instabox.tech");
    expect(first.headers?.Cookie).toBe("__Host-instabox_port_auth=ibp_1");
    expect(first.headers?.Authorization).toBeUndefined();
    const firstPost = fake.calls.find((c) => c.path === "/machines/m_port/ports")!;
    expect(firstPost.body).toMatchObject({ port: 3000, access: "private" });

    const second = await provider.exposePort("m_port", 3000);
    expect(second.headers?.Cookie).toBe("__Host-instabox_port_auth=ibp_1");
    expect(second.headers?.Authorization).toBeUndefined();
    const postsBeforeCold = fake.callsTo("/machines/m_port/ports").length;
    expect(postsBeforeCold).toBe(2);
    expect(fake.callsTo("/machines/m_port/ports").some((c) => c.body?.rotateToken === true)).toBe(false);

    const cold = new InstaBoxProvider({ apiKey: "ibk_test", fetch: fake.fetch, sleep: async () => {} });
    const rotated = await cold.exposePort("m_port", 3000);
    expect(rotated.headers?.Cookie).toBe("__Host-instabox_port_auth=ibp_2");
    expect(rotated.headers?.Authorization).toBeUndefined();
    const rotate = fake.callsTo("/machines/m_port/ports").find((c) => c.body?.rotateToken === true);
    expect(rotate).toBeTruthy();
  });

  test("switching a private port public invalidates the cached token, so returning private rotates", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_flip");
    const first = await provider.exposePort("m_flip", 3000);
    expect(first.headers?.Cookie).toBe("__Host-instabox_port_auth=ibp_1");
    expect(first.headers?.Authorization).toBeUndefined();
    await provider.exposePort("m_flip", 3000, { visibility: "public" });
    const backPrivate = await provider.exposePort("m_flip", 3000);
    expect(backPrivate.headers?.Cookie).toBeTruthy();
    expect(backPrivate.headers?.Cookie).not.toBe("__Host-instabox_port_auth=ibp_1");
    expect(backPrivate.headers?.Authorization).toBeUndefined();
    expect(fake.callsTo("/machines/m_flip/ports").some((c) => c.body?.rotateToken === true)).toBe(true);
  });

  test("exposePort can publish a public port without a token header", async () => {
    const { fake, provider } = setup({ portAccess: "public" });
    fake.seedMachine("m_public");
    const endpoint = await provider.exposePort("m_public", 8080);
    expect(endpoint).toEqual({ url: "https://8080-m_public.instabox.tech" });
    const post = fake.calls.find((c) => c.path === "/machines/m_public/ports")!;
    expect(post.body).toMatchObject({ port: 8080, access: "public" });
  });

  test("exec and execOk use cmd/timeoutSeconds and handle non-zero exits", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_exec");
    fake.execHandler = (cmd, timeout) => {
      if (cmd === "fail") return { exitCode: 7, stdout: "bad out", stderr: "bad err" };
      return { exitCode: 0, stdout: `ran:${cmd}:${timeout}` };
    };
    const result = await provider.exec("m_exec", "echo hi", 42);
    expect(result).toMatchObject({ exitCode: 0, stdout: "ran:echo hi:42", stderr: "", timedOut: false, truncated: false });
    const call = fake.calls.find((c) => c.path === "/machines/m_exec/exec")!;
    expect(call.body).toEqual({ cmd: "echo hi", timeoutSeconds: 42 });
    expect(header(call, "idempotency-key")).toBeUndefined();
    await expect(provider.execOk("m_exec", "echo hi", 42)).resolves.toBe("ran:echo hi:42");
    await expect(provider.execOk("m_exec", "fail")).rejects.toThrow(/exit 7.*bad err/);
  });

  test("upload and download use the files API, preserve binary bytes, and expand ~", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_files");
    const dir = mkdtempSync(join(tmpdir(), "instabox-files-"));
    dirs.push(dir);
    const local = join(dir, "in.bin");
    const bytes = randomBytes(257);
    writeFileSync(local, bytes);
    chmodSync(local, 0o600);

    await provider.upload("m_files", local, "~/data/in.bin");
    const upload = fake.calls.find((c) => c.method === "PUT" && c.path === "/machines/m_files/files")!;
    expect(upload.query.get("path")).toBe("/data/home/data/in.bin");
    expect(upload.query.get("parents")).toBe("true");
    expect(upload.query.get("mode")).toBe("0600");
    expect(Buffer.from(upload.rawBody!).equals(bytes)).toBe(true);

    // An absolute path outside the home (secrets staged in tmpfs) goes as is, 0600
    await provider.upload("m_files", local, "/dev/shm/.t3-sentinel-stage/bundle-1.tar");
    const shmUpload = fake.calls.filter((c) => c.method === "PUT" && c.path === "/machines/m_files/files").at(-1)!;
    expect(shmUpload.query.get("path")).toBe("/dev/shm/.t3-sentinel-stage/bundle-1.tar");
    expect(shmUpload.query.get("mode")).toBe("0600");

    const out = join(dir, "nested", "out.bin");
    await provider.download("m_files", "~/data/in.bin", out, 10);
    expect(Buffer.from(readFileSync(out)).equals(bytes)).toBe(true);
    const download = fake.calls.find((c) => c.path === "/machines/m_files/files/content")!;
    expect(download.query.get("path")).toBe("/data/home/data/in.bin");
  });

  test("download falls back through a shredded in-home staging copy when files/content rejects /dev/shm", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_files");
    const secret = randomBytes(193);
    fake.files.set("m_files:/dev/shm/.t3-sentinel-auth/hash/credentials.toml", secret);
    fake.execHandler = (cmd) => {
      const dst = cmd.match(/dst='([^']+)'/)?.[1];
      if (dst) {
        fake.files.set(`m_files:${dst}`, secret);
        return { exitCode: 0 };
      }
      return { exitCode: 0 };
    };
    const dir = mkdtempSync(join(tmpdir(), "instabox-shm-download-"));
    dirs.push(dir);
    const out = join(dir, "credentials.toml");

    await provider.download("m_files", "/dev/shm/.t3-sentinel-auth/hash/credentials.toml", out, 10);
    expect(Buffer.from(readFileSync(out)).equals(secret)).toBe(true);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const reads = fake.calls.filter((c) => c.path === "/machines/m_files/files/content");
    expect(reads).toHaveLength(2);
    expect(reads[0]!.query.get("path")).toBe("/dev/shm/.t3-sentinel-auth/hash/credentials.toml");
    expect(reads[1]!.query.get("path")).toMatch(/^\/data\/home\/\.t3s-download-/);
    const execs = fake.calls.filter((c) => c.path === "/machines/m_files/exec").map((c) => String(c.body?.cmd));
    expect(execs.some((cmd) => cmd.includes("cp ") && cmd.includes(".t3s-download-"))).toBe(true);
    expect(execs.some((cmd) => cmd.includes("shred -u") && cmd.includes(".t3s-download-"))).toBe(true);
    expect(execs.join("\n")).not.toContain(secret.toString("base64"));
  });

  test("create aligns /home/user with /data/home and normalizes machine names", async () => {
    const { fake, provider } = setup();
    await provider.create({ name: "MyBox-Test", size: "4cpu-8gb" });
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/machines")!;
    expect(create.body?.name).toBe("mybox-test");
    const homeExec = fake.calls.find((c) => c.path === "/machines/m_test001/exec" && String(c.body?.cmd).includes("/home/user"))!;
    expect(homeExec).toBeTruthy();
    expect(String(homeExec.body?.cmd)).toContain("ln -s /data/home /home/user");
    expect(String(homeExec.body?.cmd)).toContain("test -w /home/user");
    expect(header(homeExec, "x-instabox-exec-keepalive")).toBe("1");

    const before = fake.callsTo("/machines").length;
    await expect(provider.create({ name: "bad_name", size: "4cpu-8gb" })).rejects.toThrow(/sandbox name/);
    expect(fake.calls.filter((c) => c.method === "POST" && c.path === "/machines").length).toBe(1);
    expect(before).toBeGreaterThan(0);
  });

  test("create cleans up the orphan machine when the create operation fails", async () => {
    const { fake, provider } = setup();
    fake.failNextOperation = { code: "no_capacity", message: "no host capacity" };
    await expect(provider.create({ name: "orphan", size: "4cpu-8gb" })).rejects.toThrow(/no_capacity/);
    const del = fake.calls.find((c) => c.method === "DELETE" && c.path === "/machines/m_test001");
    expect(del).toBeTruthy();
    expect(header(del, "x-confirm-delete")).toBe("m_test001");
    expect(fake.machines.has("m_test001")).toBe(false);
  });

  test("create cleans up the orphan machine when post-create home alignment fails", async () => {
    const { fake, provider } = setup();
    fake.execHandler = (cmd) => {
      if (cmd.includes("/home/user")) return { exitCode: 1, stderr: "sudo unavailable" };
      return { exitCode: 0, stdout: "" };
    };
    await expect(provider.create({ name: "post-fail", size: "4cpu-8gb" })).rejects.toThrow(/home alignment failed/);
    expect(fake.calls.some((c) => c.method === "DELETE" && c.path === "/machines/m_test001")).toBe(true);
    expect(fake.machines.has("m_test001")).toBe(false);
  });

  test("saveSnapshot keeps the old snapshot when the replacement fails", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_snapfail", "stopped");
    fake.snapshots.push({ id: "sn_old", name: "base", status: "ready" });
    fake.failNextSnapshotError = "snapshot storage full";
    await expect(provider.saveSnapshot("m_snapfail", "base")).rejects.toThrow(/snapshot storage full/);
    expect(fake.snapshots.some((s) => s.id === "sn_old" && s.status === "ready")).toBe(true);
    expect(fake.calls.some((c) => c.method === "DELETE" && c.path === "/snapshots/sn_old")).toBe(false);
  });

  test("saveSnapshot versions atomically and create resolves the latest ready logical snapshot", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_atomic", "stopped");
    fake.snapshots.push(
      { id: "sn_exact_old", name: "base", status: "ready", createdAt: "2025-01-01T00:00:00Z" },
      { id: "sn_old_version", name: "base--m000001-00aa", status: "ready", createdAt: "2025-01-02T00:00:00Z" },
    );
    await provider.saveSnapshot("m_atomic", "base");
    const replacement = fake.snapshots.find((s) => s.name.startsWith("base--") && s.status === "ready" && s.id.startsWith("sn_test"))!;
    expect(replacement).toBeTruthy();
    expect(fake.snapshots.some((s) => s.id === "sn_exact_old" || s.id === "sn_old_version")).toBe(false);

    const snapshotPost = fake.calls.findIndex((c) => c.method === "POST" && c.path === "/machines/m_atomic/snapshots");
    const firstOldDelete = fake.calls.findIndex((c) => c.method === "DELETE" && c.path.startsWith("/snapshots/sn_"));
    expect(snapshotPost).toBeGreaterThanOrEqual(0);
    expect(firstOldDelete).toBeGreaterThan(snapshotPost);
    await expect(provider.listSnapshots()).resolves.toEqual(["base"]);

    await provider.create({ name: "from-base", size: "4cpu-8gb", fromSnapshot: "base" });
    const create = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines").at(-1)!;
    expect(create.body?.snapshotId).toBe(replacement.id);
  });

  test("create resolves numeric snapshot revisions latest-first and exact pins exactly", async () => {
    const { fake, provider } = setup();
    fake.snapshots.push(
      { id: "sn_rev2", name: "base--2", status: "ready" },
      { id: "sn_rev10", name: "base--10", status: "ready" },
    );
    await provider.create({ name: "latest-rev", size: "4cpu-8gb", fromSnapshot: "base" });
    let create = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines").at(-1)!;
    expect(create.body?.snapshotId).toBe("sn_rev10");

    await provider.create({ name: "pinned-rev", size: "4cpu-8gb", fromSnapshot: "base--2" });
    create = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines").at(-1)!;
    expect(create.body?.snapshotId).toBe("sn_rev2");
    await expect(provider.create({ name: "missing-rev", size: "4cpu-8gb", fromSnapshot: "base--3" })).rejects.toThrow(
      /snapshot not found/,
    );
  });

  test("saveSnapshot resumes a suspended machine for the snapshot and restores suspension", async () => {
    const { fake, provider } = setup();
    const machine = fake.seedMachine("m_snapsusp", "suspended");
    await provider.saveSnapshot("m_snapsusp", "sleepy");
    const resumeIndex = fake.calls.findIndex((c) => c.method === "POST" && c.path === "/machines/m_snapsusp/resume");
    const snapshotIndex = fake.calls.findIndex((c) => c.method === "POST" && c.path === "/machines/m_snapsusp/snapshots");
    const suspendIndexes = fake.calls
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => c.method === "POST" && c.path === "/machines/m_snapsusp/suspend")
      .map(({ i }) => i);
    expect(resumeIndex).toBeGreaterThanOrEqual(0);
    expect(snapshotIndex).toBeGreaterThan(resumeIndex);
    expect(suspendIndexes.some((i) => i > snapshotIndex)).toBe(true);
    expect(machine.state).toBe("suspended");
  });

  test("saveSnapshot diskOnly stops a running machine first; its size-locked restores can still be resized", async () => {
    const { fake, provider } = setup();
    const machine = fake.seedMachine("m_bake", "running");
    await provider.saveSnapshot("m_bake", "base-t3", { diskOnly: true });
    const stopIndex = fake.calls.findIndex((c) => c.method === "POST" && c.path === "/machines/m_bake/stop");
    const snapshotIndex = fake.calls.findIndex((c) => c.method === "POST" && c.path === "/machines/m_bake/snapshots");
    expect(stopIndex).toBeGreaterThanOrEqual(0);
    expect(snapshotIndex).toBeGreaterThan(stopIndex);
    expect(fake.calls.some((c) => c.path === "/machines/m_bake/suspend" || c.path === "/machines/m_bake/resume")).toBe(false);
    expect(machine.state).toBe("stopped");
    // InstaBox size-locks a snapshot of a stopped machine too
    const snap = fake.snapshots.find((s) => s.name.startsWith("base-t3--"))!;
    expect(snap).toMatchObject({ status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } });

    // Restores of it are created at its spec, and can be resized later
    const restored = await provider.create({ name: "from-bake", size: "4cpu-8gb", fromSnapshot: "base-t3" });
    const create = fake.calls.find((c) => c.method === "POST" && c.path === "/machines" && c.body?.snapshotId === snap.id)!;
    expect(create.body).not.toHaveProperty("vcpus");
    expect(create.body).not.toHaveProperty("memMiB");
    await expect(provider.canResize(restored, "8cpu-16gb")).resolves.toEqual({ ok: true });

    // Without diskOnly a running machine is snapshotted live
    fake.seedMachine("m_live", "running");
    await provider.saveSnapshot("m_live", "live");
    expect(fake.calls.some((c) => c.path === "/machines/m_live/stop")).toBe(false);
    expect(fake.snapshots.find((s) => s.name.startsWith("live--"))).toMatchObject({ sizeLocked: true });
  });

  test("a size-locked restore upsizes: pause discards memory, then start sends the new spec", async () => {
    const { fake, provider } = setup();
    fake.snapshots.push({ id: "sn_locked", name: "locked", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } });
    const id = await provider.create({ name: "locked-upsize", size: "default", fromSnapshot: "locked" });
    const machine = fake.machines.get(id)!;
    expect(machine.spec).toEqual({ vcpus: 4, memMiB: 8192 });
    expect(machine.metadata).toMatchObject({ "t3-sentinel-size": "default", "t3-sentinel-size-locked": "1" });

    await expect(provider.canResize(id, "large")).resolves.toEqual({ ok: true });
    await provider.pause(id, { discardMemory: true });
    expect(machine.state).toBe("stopped");
    await expect(provider.resume(id, "large")).resolves.toBe("resumed");
    const starts = fake.calls.filter((c) => c.method === "POST" && c.path === `/machines/${id}/start`);
    expect(starts.map((c) => c.body)).toEqual([{ vcpus: 8, memMiB: 16384 }]);
    expect(machine).toMatchObject({ state: "running", spec: { vcpus: 8, memMiB: 16384 } });

    // Routine sleeps and wakes at the new size keep the memory image and the spec
    await provider.pause(id);
    await expect(provider.resume(id, "large")).resolves.toBe("resumed");
    expect(fake.calls.filter((c) => c.method === "POST" && c.path === `/machines/${id}/resume`)).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "POST" && c.path === `/machines/${id}/stop`)).toHaveLength(1);
    expect(machine.spec).toEqual({ vcpus: 8, memMiB: 16384 });
  });

  test("an explicit upgrade of a suspended size-locked restore discards memory and starts at the new spec", async () => {
    const { fake, provider } = setup();
    const machine = fake.seedMachine("m_locked_upsize", "suspended", { vcpus: 4, memMiB: 8192 });
    machine.snapshot = { id: "sn_locked" };
    machine.metadata = { "t3-sentinel-size": "large", "t3-sentinel-size-locked": "1" };
    fake.snapshots.push({ id: "sn_locked", name: "locked", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } });
    await expect(provider.resume("m_locked_upsize", "xlarge")).resolves.toBe("resumed");
    expect(fake.calls.find((c) => c.method === "POST" && c.path === "/machines/m_locked_upsize/stop")!.body).toEqual({ discardMemory: true });
    expect(fake.calls.find((c) => c.method === "POST" && c.path === "/machines/m_locked_upsize/start")!.body).toEqual({ vcpus: 16, memMiB: 32768 });
    expect(fake.calls.some((c) => c.method === "POST" && c.path === "/machines/m_locked_upsize/resume")).toBe(false);
    expect(machine).toMatchObject({ state: "running", spec: { vcpus: 16, memMiB: 32768 } });
  });

  test("a routine wake of a suspended size-locked restore preserves memory whatever its spec", async () => {
    const { fake, provider } = setup();
    fake.snapshots.push({ id: "sn_small", name: "small", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 2, memMiB: 4096 } });
    // Inherited a smaller spec than its recorded size ("default" is 4 vCPU)
    const inherited = fake.seedMachine("m_locked", "suspended", { vcpus: 2, memMiB: 4096 });
    inherited.snapshot = { id: "sn_small" };
    inherited.metadata = { "t3-sentinel-size": "default", "t3-sentinel-size-locked": "1" };
    // Upsized to 16 vCPU earlier, slept normally, now woken at its recorded size ("large" is 8 vCPU)
    const upsized = fake.seedMachine("m_upsized", "suspended", { vcpus: 16, memMiB: 32768 });
    upsized.snapshot = { id: "sn_small" };
    upsized.metadata = { "t3-sentinel-size": "large", "t3-sentinel-size-locked": "1" };

    await expect(provider.resume("m_locked", "default")).resolves.toBe("resumed");
    await expect(provider.resume("m_upsized", "large")).resolves.toBe("resumed");
    for (const [id, machine] of [["m_locked", inherited], ["m_upsized", upsized]] as const) {
      expect(fake.calls.some((c) => c.method === "POST" && c.path === `/machines/${id}/resume`)).toBe(true);
      expect(fake.calls.some((c) => c.method === "POST" && (c.path === `/machines/${id}/stop` || c.path === `/machines/${id}/start`))).toBe(false);
      expect(machine.state).toBe("running");
    }
    expect(inherited.spec).toEqual({ vcpus: 2, memMiB: 4096 });
    expect(upsized.spec).toEqual({ vcpus: 16, memMiB: 32768 });
  });

  test("a routine cold start keeps a size-locked restore's inherited spec; one resized since gets its size back", async () => {
    const { fake, provider } = setup();
    fake.snapshots.push(
      { id: "sn_big", name: "big", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 8, memMiB: 16384 } },
      { id: "sn_std", name: "std", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } },
    );
    const seedLocked = (id: string, snapshotId: string, spec: { vcpus: number; memMiB: number }) => {
      const machine = fake.seedMachine(id, "stopped", spec);
      machine.snapshot = { id: snapshotId };
      machine.metadata = { "t3-sentinel-size": "default", "t3-sentinel-size-locked": "1" };
      return machine;
    };
    const startBody = (id: string) => fake.calls.find((c) => c.method === "POST" && c.path === `/machines/${id}/start`)!.body;

    // Never resized: still at the snapshot's 8 vCPU, started at "default" (4 vCPU) as it was created
    const inherited = seedLocked("m_inherited", "sn_big", { vcpus: 8, memMiB: 16384 });
    await expect(provider.resume("m_inherited", "default")).resolves.toBe("resumed");
    expect(startBody("m_inherited")).toEqual({});
    expect(inherited.spec).toEqual({ vcpus: 8, memMiB: 16384 });

    // Upsized to 8 vCPU since its 4 vCPU restore, then sized back to "default"
    const resized = seedLocked("m_resized", "sn_std", { vcpus: 8, memMiB: 16384 });
    await expect(provider.resume("m_resized", "default")).resolves.toBe("resumed");
    expect(startBody("m_resized")).toEqual({ vcpus: 4, memMiB: 8192 });
    expect(resized.spec).toEqual({ vcpus: 4, memMiB: 8192 });

    // Its source snapshot is gone: the spec it runs is kept
    const orphan = seedLocked("m_orphan", "sn_deleted", { vcpus: 8, memMiB: 16384 });
    await expect(provider.resume("m_orphan", "default")).resolves.toBe("resumed");
    expect(startBody("m_orphan")).toEqual({});
    expect(orphan.spec).toEqual({ vcpus: 8, memMiB: 16384 });
  });

  test("a plan-rejected resize of a size-locked restore boots it at its current spec, then throws spec_not_allowed", async () => {
    const { fake, provider } = setup();
    const machine = fake.seedMachine("m_locked_plan", "stopped", { vcpus: 4, memMiB: 8192 });
    machine.snapshot = { id: "sn_locked" };
    machine.metadata = { "t3-sentinel-size": "large", "t3-sentinel-size-locked": "1" };
    fake.snapshots.push({ id: "sn_locked", name: "locked", status: "ready", sizeLocked: true, defaultSpec: { vcpus: 4, memMiB: 8192 } });
    fake.rejectStartSpec = true;
    await expect(provider.resume("m_locked_plan", "xlarge")).rejects.toThrow(/spec_not_allowed[\s\S]*free plan supports only 4 vCPU/);
    const starts = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines/m_locked_plan/start");
    expect(starts.map((c) => c.body)).toEqual([{ vcpus: 16, memMiB: 32768 }, {}]);
    expect(machine).toMatchObject({ state: "running", spec: { vcpus: 4, memMiB: 8192 } });
  });

  test("stopped resize falls back to current spec without wedging, then throws spec_not_allowed so Hub rolls back", async () => {
    const { fake, provider } = setup();
    const machine = fake.seedMachine("m_spec", "stopped", { vcpus: 2, memMiB: 4096 });
    fake.rejectStartSpec = true;
    await expect(provider.resume("m_spec", "4cpu-8gb")).rejects.toThrow(/spec_not_allowed/);
    const starts = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines/m_spec/start");
    expect(starts.length).toBe(2);
    expect(starts[0]!.body).toEqual({ vcpus: 4, memMiB: 8192 });
    expect(starts[1]!.body).toEqual({});
    expect(machine.state).toBe("running");
    expect(machine.spec).toEqual({ vcpus: 2, memMiB: 4096 });
  });

  test("snapshot names containing '--' stay isolated and are never deleted by another logical snapshot", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_dash", "running");
    fake.snapshots.push({ id: "sn_backup", name: "base-t3--backup", status: "ready" });

    await provider.saveSnapshot("m_dash", "acme--web");
    expect(await provider.listSnapshots()).toEqual(["acme--web", "base-t3--backup"]);

    const created = await provider.create({ name: "from-dash", size: "4cpu-8gb", fromSnapshot: "acme--web" });
    expect(created).toBeTruthy();

    await provider.saveSnapshot("m_dash", "base-t3");
    expect(await provider.listSnapshots()).toEqual(["acme--web", "base-t3", "base-t3--backup"]);
    expect(fake.snapshots.some((s) => s.id === "sn_backup")).toBe(true);
  });

  test("private port Cookie gate merges cleanly with T3's upstream Authorization bearer", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_gate");
    const endpoint = await provider.exposePort("m_gate", 3773);
    expect(endpoint.headers?.Cookie).toBe("__Host-instabox_port_auth=ibp_1");
    expect(Object.keys(endpoint.headers ?? {}).some((k) => k.toLowerCase() === "authorization")).toBe(false);
    const merged: Record<string, string> = { ...(endpoint.headers ?? {}), authorization: "Bearer t3-upstream-token" };
    expect(merged["Cookie"]).toBe("__Host-instabox_port_auth=ibp_1");
    expect(merged.authorization).toBe("Bearer t3-upstream-token");
  });

  test("concurrent cold exposePort calls share one rotation flight", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_sf");
    fake.ports.set("m_sf:3000", {
      id: "pub_private",
      url: "https://3000-m_sf.instabox.tech",
      access: "private",
      token: "ibp_old",
    });
    const [a, b] = await Promise.all([provider.exposePort("m_sf", 3000), provider.exposePort("m_sf", 3000)]);
    expect(a).toBe(b);
    expect(a.headers?.Cookie).toBe("__Host-instabox_port_auth=ibp_1");
    const posts = fake.callsTo("/machines/m_sf/ports");
    expect(posts.length).toBe(2);
    expect(posts.filter((c) => c.body?.rotateToken === true).length).toBe(1);
  });

  test("exec surfaces timedOut/truncated and annotates stderr", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_flags");
    fake.execHandler = (cmd) => {
      if (cmd === "long") return { exitCode: null, stdout: "partial", stderr: "err", timedOut: true, truncated: true };
      return { exitCode: 0, stdout: "" };
    };
    const result = await provider.exec("m_flags", "long", 42);
    expect(result.exitCode).toBeNull();
    expect(result.timedOut).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.stderr).toContain("err");
    expect(result.stderr).toContain("timed out after 42s");
    expect(result.stderr).toContain("truncated");
    const call = fake.calls.find((c) => c.path === "/machines/m_flags/exec" && c.body?.cmd === "long")!;
    expect(header(call, "x-instabox-exec-keepalive")).toBe("1");
  });

  test("detached exec retries a transient 503 poll and returns captured output", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_detached");
    let failures = 0;
    let successfulPolls = 0;
    fake.execFailureHandler = (cmd) => {
      if (cmd.includes("/rc 2>/dev/null") && failures === 0) {
        failures++;
        return { status: 503, code: "host_unavailable", message: "temporary host failure", retryable: true };
      }
      return undefined;
    };
    fake.execHandler = (cmd) => {
      if (cmd.includes("/rc 2>/dev/null")) {
        successfulPolls++;
        return { exitCode: 0, stdout: "0\n" };
      }
      if (cmd.includes("tail -c 1048576")) return { exitCode: 0, stdout: "detached output\n" };
      if (cmd.includes("tail -c 65536")) return { exitCode: 0, stdout: "" };
      return { exitCode: 0, stdout: "" };
    };
    const result = await provider.exec("m_detached", "echo long", 601);
    expect(result).toEqual({ exitCode: 0, stdout: "detached output\n", stderr: "" });
    expect(failures).toBe(1);
    expect(successfulPolls).toBeGreaterThanOrEqual(1);
  });

  test("detached exec abort kills the remote process group before cleaning the workdir", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_abort");
    const controller = new AbortController();
    let polls = 0;
    fake.execHandler = (cmd) => {
      if (cmd.includes("/rc 2>/dev/null")) {
        if (polls++ === 0) controller.abort();
        return { exitCode: 0, stdout: "" };
      }
      return { exitCode: 0, stdout: "" };
    };
    await expect(provider.exec("m_abort", "sleep forever", 601, { signal: controller.signal })).rejects.toThrow(/Aborted/);
    const commands = fake.calls.filter((c) => c.path === "/machines/m_abort/exec").map((c) => String(c.body?.cmd ?? ""));
    const killIndex = commands.findIndex((cmd) => cmd.includes("kill -TERM --"));
    const cleanupIndex = commands.findIndex((cmd) => cmd.startsWith("rm -rf /tmp/t3s-exec-"));
    expect(killIndex).toBeGreaterThanOrEqual(0);
    expect(cleanupIndex).toBeGreaterThan(killIndex);
  });

  test("mutation retry honors the Retry-After header on a 429", async () => {
    const fake = new FakeInstaBox();
    const realFetch = fake.fetch;
    let firstCreate = true;
    const sleeps: number[] = [];
    const headerOnlyFetch: typeof fake.fetch = async (input, init) => {
      const u = new URL(String(input));
      if (firstCreate && init?.method === "POST" && u.pathname.endsWith("/v1/machines")) {
        firstCreate = false;
        return new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down", retryable: true } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "1" },
        });
      }
      return realFetch(input, init);
    };
    const provider = new InstaBoxProvider({
      apiKey: "ibk_test",
      fetch: headerOnlyFetch,
      sleep: async (ms) => void sleeps.push(ms),
      pollIntervalMs: 1,
    });
    await provider.create({ name: "retry-header", size: "4cpu-8gb" });
    expect(sleeps).toContain(1000);
    expect(fake.calls.filter((c) => c.method === "POST" && c.path === "/machines").length).toBe(1);
  });

  test("mutation retry honors retryAfterSeconds on a 429", async () => {
    const sleeps: number[] = [];
    const { fake, provider } = setup({ sleep: async (ms) => void sleeps.push(ms) });
    fake.createFailures.push({ status: 429, code: "rate_limited", message: "slow down", retryable: true, retryAfterSeconds: 0.2 });
    await provider.create({ name: "retry-create", size: "4cpu-8gb" });
    const posts = fake.calls.filter((c) => c.method === "POST" && c.path === "/machines");
    expect(posts.length).toBe(2);
    const keys = posts.map((c) => header(c, "idempotency-key"));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(sleeps).toContain(200);
  });

  test("info/list map suspended and transitional states for Sentinel's live-state logic", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_live", "running");
    fake.seedMachine("m_sleep", "suspended");
    fake.seedMachine("m_wake", "resuming");
    expect((await provider.info("m_sleep")).state).toBe("stopped");
    expect((await provider.info("m_wake")).state).toBe("starting");
    const listed = await provider.list();
    expect(listed.find((m) => m.id === "m_live")?.state).toBe("running");
    expect(listed.find((m) => m.id === "m_sleep")?.stoppedAt).toBe("2025-01-01T00:00:00Z");
  });
});

describe("instabox provider config", () => {
  function writeYaml(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "t3-sentinel-instabox-cfg-"));
    dirs.push(dir);
    const path = join(dir, "sentinel.yaml");
    writeFileSync(path, `domain: example.com\ncontrolSecret: s\nstateDir: ${dir}\nslots: [{ name: boat-1 }]\n${body}`);
    return path;
  }

  test("parses all instabox settings and falls back to INSTABOX_API_KEY", () => {
    const prev = process.env.INSTABOX_API_KEY;
    try {
      process.env.INSTABOX_API_KEY = "ibk_from_env";
      const cfg = loadConfig(
        writeYaml(
          "provider:\n" +
            "  type: instabox\n" +
            "  baseUrl: https://instabox.example/v1\n" +
            "  templateId: custom-template\n" +
            "  portAccess: public\n" +
            "  idleSuspendMinutes: 20\n" +
            "  sizeMap:\n" +
            "    huge: { vcpus: 16, memMiB: 32768 }\n" +
            "    medium: 4cpu-8gb\n",
        ),
      );
      expect(cfg.provider).toEqual({
        type: "instabox",
        apiKey: "ibk_from_env",
        baseUrl: "https://instabox.example/v1",
        templateId: "custom-template",
        portAccess: "public",
        idleSuspendMinutes: 20,
        sizeMap: { huge: { vcpus: 16, memMiB: 32768 }, medium: "4cpu-8gb" },
      });
      expect(createSandboxProvider(cfg)).toBeInstanceOf(InstaBoxProvider);

      delete process.env.INSTABOX_API_KEY;
      expect(loadConfig(writeYaml("provider:\n  type: instabox\n  apiKey: ${INSTABOX_UNSET_X}\n")).provider).toEqual({
        type: "instabox",
        apiKey: "",
      });
      expect(loadConfig(writeYaml("provider:\n  type: instabox\n  apiKey: ibk_explicit\n")).provider).toMatchObject({
        apiKey: "ibk_explicit",
      });
    } finally {
      if (prev === undefined) delete process.env.INSTABOX_API_KEY;
      else process.env.INSTABOX_API_KEY = prev;
    }
  });

  test("provider.portAccess wins over boat.hostVisibility, which is only the fallback", () => {
    const explicit = loadConfig(
      writeYaml("boat:\n  hostVisibility: private\nprovider:\n  type: instabox\n  apiKey: ibk_x\n  portAccess: public\n"),
    );
    expect(resolveProviderPortVisibility(explicit)).toBe("public");

    const fallback = loadConfig(writeYaml("boat:\n  hostVisibility: public\nprovider:\n  type: instabox\n  apiKey: ibk_x\n"));
    expect(fallback.provider).toMatchObject({ type: "instabox" });
    expect(fallback.provider).not.toHaveProperty("portAccess");
    expect(resolveProviderPortVisibility(fallback)).toBe("public");
  });

  test("strictly rejects coercible idleSuspendMinutes and sizeMap values", () => {
    for (const yaml of ["idleSuspendMinutes:", "idleSuspendMinutes: false", 'idleSuspendMinutes: ""']) {
      expect(() => loadConfig(writeYaml(`provider:\n  type: instabox\n  ${yaml}\n`))).toThrow(/idleSuspendMinutes/);
    }
    const numericString = loadConfig(writeYaml('provider:\n  type: instabox\n  idleSuspendMinutes: "20"\n'));
    expect(numericString.provider).toMatchObject({ idleSuspendMinutes: 20 });

    for (const spec of [
      "{ vcpus: true, memMiB: 1024 }",
      "{ vcpus: [4], memMiB: 1024 }",
      '{ vcpus: "4", memMiB: 1024 }',
      "{ vcpus: 4, memMiB: false }",
    ]) {
      expect(() => loadConfig(writeYaml(`provider:\n  type: instabox\n  sizeMap: { huge: ${spec} }\n`))).toThrow(/sizeMap\.huge/);
    }
  });

  test("validates instabox baseUrl as https except local development hosts", () => {
    expect(() => loadConfig(writeYaml("provider:\n  type: instabox\n  baseUrl: http://api.example.com\n"))).toThrow(/https/);
    expect(() => loadConfig(writeYaml("provider:\n  type: instabox\n  baseUrl: not-a-url\n"))).toThrow(/baseUrl/);
    for (const local of ["http://localhost:4321/v1", "http://127.0.0.1:4321"]) {
      expect(loadConfig(writeYaml(`provider:\n  type: instabox\n  baseUrl: ${local}\n`)).provider).toMatchObject({ baseUrl: local });
    }
    expect(() => new InstaBoxProvider({ apiKey: "ibk_x", baseUrl: "http://api.example.com" })).toThrow(/https/);
    expect(() => new InstaBoxProvider({ apiKey: "ibk_x", baseUrl: "http://localhost:4321" })).not.toThrow();
  });

  test("desktop-proxy previews allow InstaBox's published-port host suffix", () => {
    const cfg = loadConfig(
      writeYaml(
        "provider:\n  type: instabox\n  apiKey: ibk_x\nhub:\n  host: hub.example.com\n  preview:\n    mode: desktop-proxy\n",
      ),
    );
    expect(defaultPreviewAllowedHosts(cfg)).toBe(".instabox.tech");
  });

  test("serve startup rejects a missing instabox API key before listening", async () => {
    const cfgPath = writeYaml("provider:\n  type: instabox\n");
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "index.ts"), "serve"], {
      cwd: tmpdir(),
      env: { ...process.env, SENTINEL_CONFIG: cfgPath, INSTABOX_API_KEY: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    await Promise.race([proc.exited, Bun.sleep(1_500)]);
    if (proc.exitCode === null) proc.kill();
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(proc.exitCode).not.toBe(0);
    expect(stderr).toContain(INSTABOX_MISSING_KEY_MESSAGE);
    expect(stdout).not.toContain("listening on");
  });

  test("rejects invalid portAccess, sizeMap, and idleSuspendMinutes values", () => {
    expect(() => loadConfig(writeYaml("provider:\n  type: instabox\n  portAccess: teammates\n"))).toThrow(/portAccess/);
    expect(() => loadConfig(writeYaml("provider:\n  type: instabox\n  idleSuspendMinutes: 4\n"))).toThrow(/idleSuspendMinutes/);
    expect(() => loadConfig(writeYaml("provider:\n  type: instabox\n  sizeMap: { huge: { vcpus: 0, memMiB: 1024 } }\n"))).toThrow(
      /sizeMap\.huge/,
    );
  });
});

describe("InstaBoxProvider.resizeDisk (online /data growth)", () => {
  /** A running machine with a 20 GiB persistent disk, and the guest scripts the provider ran on it. */
  function diskSetup(opts: { state?: string; diskGiB?: number; fsOutcome?: string } = {}) {
    const { fake, provider } = setup();
    const machine = fake.seedMachine("m_disk", opts.state ?? "running", { vcpus: 4, memMiB: 8192, persistentDiskGiB: opts.diskGiB ?? 20 });
    const guestScripts: string[] = [];
    fake.execHandler = (cmd) => {
      guestScripts.push(cmd);
      return { stdout: `${opts.fsOutcome ?? "fs:ok:already-expanded"}\n`, exitCode: 0 };
    };
    const patches = () => fake.calls.filter((c) => c.method === "PATCH");
    return { fake, provider, machine, guestScripts, patches };
  }

  test("202: PATCHes persistentDiskGiB with an idempotency key, waits for the operation, then checks the guest filesystem", async () => {
    const { fake, provider, machine, guestScripts, patches } = diskSetup();
    const res = await provider.resizeDisk("m_disk", 40);
    expect(res).toEqual({ ok: true, previousDiskGiB: 20, diskGiB: 40 });
    expect(patches()).toHaveLength(1);
    expect(patches()[0]!.path).toBe("/machines/m_disk");
    expect(patches()[0]!.body).toEqual({ persistentDiskGiB: 40 });
    expect(patches()[0]!.body).not.toHaveProperty("diskGiB");
    expect(header(patches()[0], "idempotency-key")).toBeTruthy();
    expect(fake.callsTo("/operations/").length).toBeGreaterThanOrEqual(1);
    expect(machine.spec.persistentDiskGiB).toBe(40);
    // The guest check compares the block device with the mounted filesystem before any resize2fs
    expect(guestScripts).toHaveLength(1);
    expect(guestScripts[0]).toContain("mnt='/data'");
    expect(guestScripts[0]).toContain("blockdev --getsize64");
    expect(guestScripts[0]).toContain("df -B1 --output=size");
    expect(guestScripts[0]).toContain('sudo -n "$r2fs" "$dev"');
    expect(guestScripts[0]).toContain("512 * 1024 * 1024");
  });

  test("200: an inline machine answer is read directly; without the disk field the machine is read again", async () => {
    const inline = diskSetup();
    inline.fake.patchMode = "inline";
    expect(await inline.provider.resizeDisk("m_disk", 40)).toEqual({ ok: true, previousDiskGiB: 20, diskGiB: 40 });
    expect(inline.fake.callsTo("/operations/")).toHaveLength(0);
    const getsAfterPatch = (f: FakeInstaBox) => f.calls.slice(f.calls.findIndex((c) => c.method === "PATCH")).filter((c) => c.method === "GET");
    expect(getsAfterPatch(inline.fake)).toHaveLength(0);

    const omitted = diskSetup();
    omitted.fake.patchMode = "inline";
    omitted.fake.patchOmitsDisk = true;
    expect(await omitted.provider.resizeDisk("m_disk", 60)).toEqual({ ok: true, previousDiskGiB: 20, diskGiB: 60 });
    expect(getsAfterPatch(omitted.fake).map((c) => c.path)).toEqual(["/machines/m_disk"]);
  });

  test("a disk already at least the target is a no-op (no PATCH); a running one still gets its filesystem checked", async () => {
    const { provider, patches, guestScripts } = diskSetup({ diskGiB: 40 });
    expect(await provider.resizeDisk("m_disk", 40)).toEqual({ ok: true, previousDiskGiB: 40, diskGiB: 40 });
    expect(await provider.resizeDisk("m_disk", 30)).toEqual({ ok: true, previousDiskGiB: 40, diskGiB: 40 });
    expect(patches()).toHaveLength(0);
    expect(guestScripts).toHaveLength(2);
  });

  test("a stopped machine grows without any guest command", async () => {
    const { provider, guestScripts } = diskSetup({ state: "stopped" });
    expect(await provider.resizeDisk("m_disk", 40)).toEqual({ ok: true, previousDiskGiB: 20, diskGiB: 40 });
    expect(guestScripts).toHaveLength(0);
  });

  test("409 grow_needs_stop (HTTP, or the operation's error) asks for the stop fallback", async () => {
    const http = diskSetup();
    http.fake.patchFailures.push({ status: 409, code: "grow_needs_stop", message: "online growth is not available on this host" });
    const res = await http.provider.resizeDisk("m_disk", 40);
    expect(res).toMatchObject({ ok: false, needsStop: true });
    expect(!res.ok && res.reason).toContain("grow_needs_stop");
    expect(http.patches()).toHaveLength(1);
    expect(http.machine.spec.persistentDiskGiB).toBe(20);

    const op = diskSetup();
    op.fake.failNextOperation = { code: "grow_needs_stop", message: "stop the machine to grow its disk" };
    expect(await op.provider.resizeDisk("m_disk", 40)).toMatchObject({ ok: false, needsStop: true });
    expect(op.guestScripts).toHaveLength(0);
  });

  test("409 operation_conflict waits for the conflicting operation once, then PATCHes again", async () => {
    const { fake, provider, patches } = diskSetup();
    fake.patchConflicts = 1;
    expect(await provider.resizeDisk("m_disk", 40)).toEqual({ ok: true, previousDiskGiB: 20, diskGiB: 40 });
    expect(patches()).toHaveLength(2);
    const conflictOp = [...fake.operations.values()].find((o) => o.type === "start")!;
    expect(fake.callsTo(`/operations/${conflictOp.id}`).length).toBeGreaterThanOrEqual(1);
  });

  test("plan, quota and spec refusals are permanent; 5xx and timeouts are transient; nothing throws", async () => {
    for (const failure of [
      { status: 403, code: "plan_limit_exceeded", message: "the free plan includes 20 GiB" },
      { status: 400, code: "spec_not_allowed", message: "plan max disk exceeded" },
      { status: 402, code: "payment_required", message: "add a card" },
      { status: 422, code: "quota_exceeded", message: "workspace disk quota exceeded" },
    ]) {
      const { fake, provider, patches } = diskSetup();
      fake.patchFailures.push(failure);
      const res = await provider.resizeDisk("m_disk", 40);
      expect(res).toMatchObject({ ok: false, permanent: true });
      expect(!res.ok && res.reason).toContain(failure.code);
      expect(patches()).toHaveLength(1);
    }

    const flaky = diskSetup();
    flaky.fake.patchFailures.push({ status: 500, code: "internal", message: "host agent unavailable", retryable: false });
    expect(await flaky.provider.resizeDisk("m_disk", 40)).toMatchObject({ ok: false, permanent: false });

    // Retryable 5xx: retried with the same idempotency key, then reported transient
    const retried = diskSetup();
    for (let i = 0; i < 3; i++) retried.fake.patchFailures.push({ status: 503, code: "unavailable", message: "busy", retryable: true });
    expect(await retried.provider.resizeDisk("m_disk", 40)).toMatchObject({ ok: false, permanent: false });
    const keys = new Set(retried.patches().map((c) => header(c, "idempotency-key")));
    expect(retried.patches()).toHaveLength(3);
    expect(keys.size).toBe(1);

    const thrown = setup({ fetch: async () => Promise.reject(new TypeError("fetch failed")) });
    expect(await thrown.provider.resizeDisk("m_disk", 40)).toMatchObject({ ok: false, permanent: false });
  });

  test("invalid targets and missing machines are permanent refusals without a PATCH", async () => {
    const { provider, patches } = diskSetup();
    for (const bad of [0, -5, 20.5, 1025, Number.NaN]) {
      expect(await provider.resizeDisk("m_disk", bad)).toMatchObject({ ok: false, permanent: true });
    }
    expect(await provider.resizeDisk("m_missing", 40)).toMatchObject({ ok: false, permanent: true });
    expect(patches()).toHaveLength(0);
  });

  test("guest filesystem: resize2fs output or failure never fails the growth", async () => {
    for (const outcome of ["fs:expanded", "fs:ok:nothing-to-do", "fs:skip:no-resize2fs", "fs:failed:resize2fs: Permission denied"]) {
      const { provider } = diskSetup({ fsOutcome: outcome });
      expect(await provider.resizeDisk("m_disk", 40)).toEqual({ ok: true, previousDiskGiB: 20, diskGiB: 40 });
    }
    const broken = diskSetup();
    broken.fake.execFailureHandler = () => ({ status: 502, code: "bad_gateway", message: "guest agent down" });
    expect(await broken.provider.resizeDisk("m_disk", 40)).toEqual({ ok: true, previousDiskGiB: 20, diskGiB: 40 });
  });
});

describe("guest /data filesystem growth script", () => {
  /** Runs the provider's guest script with stubbed findmnt/blockdev/df/resize2fs/sudo on PATH. */
  async function runGuestScript(opts: { devBytes: number; fsBytes: number; fstype?: string; resize2fs?: { rc: number; out: string } | null }) {
    const captured: string[] = [];
    const { fake, provider } = setup();
    fake.seedMachine("m_fs", "running", { vcpus: 4, memMiB: 8192, persistentDiskGiB: 20 });
    fake.execHandler = (cmd) => {
      captured.push(cmd);
      return { stdout: "fs:ok:already-expanded\n", exitCode: 0 };
    };
    await provider.resizeDisk("m_fs", 40);
    const script = captured[0]!;
    const bin = mkdtempSync(join(tmpdir(), "t3-fsgrow-"));
    dirs.push(bin);
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stub("blockdev", `echo ${opts.devBytes}`);
    stub("df", `echo "1B-blocks"; echo " ${opts.fsBytes}"`);
    // Only ever runs the stubs in `bin`: never a real blockdev/resize2fs against a host device
    stub(
      "sudo",
      `[ "$1" = "-n" ] && shift; echo "$*" >> "${join(bin, "sudo.log")}"; p="$(command -v "$1")"; ` +
        `case "$p" in "${bin}"/*) exec "$@";; *) echo "sudo: refused $1" >&2; exit 1;; esac`,
    );
    if (opts.resize2fs) stub("resize2fs", `echo "${opts.resize2fs.out}"; exit ${opts.resize2fs.rc}`);
    // `[ -b "$dev" ]` needs a block device: point the stubbed findmnt at a real one when the host has it
    const blockDev = ["/dev/vdb", "/dev/vda", "/dev/sda", "/dev/nvme0n1", "/dev/loop0"].find((d) => {
      try {
        return statSync(d).isBlockDevice();
      } catch {
        return false;
      }
    });
    if (!blockDev) return null;
    stub("findmnt", `case "$*" in *SOURCE*) echo "${blockDev}";; *FSTYPE*) echo "${opts.fstype ?? "ext4"}";; esac`);
    const proc = Bun.spawn(["bash", "-c", script], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    let sudoLog = "";
    try {
      sudoLog = readFileSync(join(bin, "sudo.log"), "utf8");
    } catch {}
    return { stdout: stdout.trim(), exitCode: proc.exitCode, sudoLog };
  }

  const GIB = 1024 ** 3;

  test("runs resize2fs only when the device outgrew the filesystem; 'Nothing to do' and failures still exit 0", async () => {
    const grown = await runGuestScript({ devBytes: 40 * GIB, fsBytes: 19.5 * GIB, resize2fs: { rc: 0, out: "The filesystem is now 10485760 blocks long." } });
    if (!grown) return; // no block device on this host to stand in for /data
    expect(grown).toMatchObject({ stdout: "fs:expanded", exitCode: 0 });
    expect(grown.sudoLog).toContain("resize2fs");

    // The real 20 GiB /data: ext4 metadata leaves df ~493 MiB under the device; no resize2fs then
    const same = await runGuestScript({ devBytes: 20 * GIB, fsBytes: 20957446144, resize2fs: { rc: 0, out: "" } });
    expect(same).toMatchObject({ stdout: "fs:ok:already-expanded", exitCode: 0, sudoLog: expect.not.stringContaining("resize2fs") });

    const nothing = await runGuestScript({ devBytes: 40 * GIB, fsBytes: 19.5 * GIB, resize2fs: { rc: 0, out: "The filesystem is already 10485760 (4k) blocks long.  Nothing to do!" } });
    expect(nothing).toMatchObject({ stdout: "fs:ok:nothing-to-do", exitCode: 0 });

    const failed = await runGuestScript({ devBytes: 40 * GIB, fsBytes: 19.5 * GIB, resize2fs: { rc: 1, out: "resize2fs: Permission denied" } });
    expect(failed!.stdout).toStartWith("fs:failed:");
    expect(failed!.exitCode).toBe(0);

    const missing = await runGuestScript({ devBytes: 40 * GIB, fsBytes: 19.5 * GIB, resize2fs: null });
    if (["/sbin/resize2fs", "/usr/sbin/resize2fs"].some((p) => existsSync(p))) {
      // The host's own resize2fs is found by path; the test's sudo refuses to run it
      expect(missing!.stdout).toStartWith("fs:failed:sudo: refused");
    } else {
      expect(missing!.stdout).toBe("fs:skip:no-resize2fs");
    }
    expect(missing!.exitCode).toBe(0);

    const xfs = await runGuestScript({ devBytes: 40 * GIB, fsBytes: 19.5 * GIB, fstype: "xfs", resize2fs: { rc: 0, out: "" } });
    expect(xfs).toMatchObject({ stdout: "fs:skip:fstype-xfs", exitCode: 0 });
  });
});

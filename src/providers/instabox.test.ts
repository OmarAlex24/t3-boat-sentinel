import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { createSandboxProvider, InstaBoxProvider, INSTABOX_MISSING_KEY_MESSAGE } from "./index.ts";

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
  spec: { vcpus: number; memMiB: number };
  runtime: { ready: boolean };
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
  pendingGets?: number;
  error?: string;
}

class FakeInstaBox {
  calls: Call[] = [];
  machines = new Map<string, FakeMachine>();
  operations = new Map<string, FakeOperation>();
  snapshots: FakeSnapshot[] = [];
  ports = new Map<string, { id: string; url: string; access: string; token: string }>();
  files = new Map<string, Uint8Array>();
  failNextOperation: { code: string; message: string } | null = null;
  deleteConflicts = 0;
  snapshotPendingGets = 1;
  operationPendingPolls = 1;
  execHandler: (cmd: string, timeout: number) => { stdout?: string; stderr?: string; exitCode: number } | undefined = () => undefined;
  private machineSeq = 1;
  private operationSeq = 1;
  private snapshotSeq = 1;
  private portTokenSeq = 1;

  seedMachine(id: string, state = "running", spec = { vcpus: 4, memMiB: 8192 }): FakeMachine {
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
      (call.method === "DELETE" && (/^\/machines\/[^/]+$/.test(path) || /^\/snapshots\/[^/]+$/.test(path)));
    if (needsIdempotency && !header("idempotency-key")) return error(400, "bad_request", "missing Idempotency-Key");

    if (call.method === "POST" && path === "/machines") {
      const id = `m_test${String(this.machineSeq++).padStart(3, "0")}`;
      const machine = this.seedMachine(id, "running", {
        vcpus: Number(body?.vcpus ?? 4),
        memMiB: Number(body?.memMiB ?? 8192),
      });
      machine.name = String(body?.name ?? machine.name);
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
          snap.status = "ready";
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
      const entry = { id: `pub_${access}`, url: `https://${port}-${machine.id}.instabox.app`, access, token };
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
  test("declares pause, snapshots and private-preview; missing key fails lazily", async () => {
    const { provider } = setup();
    expect([...provider.capabilities].sort()).toEqual(["pause", "private-preview", "snapshots"]);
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
    expect(legacy.body).toMatchObject({ vcpus: 2, memMiB: 4096 });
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

  test("failed operations surface their InstaBox error code and message", async () => {
    const { fake, provider } = setup();
    fake.failNextOperation = { code: "no_capacity", message: "no host capacity" };
    await expect(provider.create({ name: "x", size: "4cpu-8gb" })).rejects.toThrow(/no_capacity: no host capacity/);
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
    expect(create.body).toEqual({ name: "base" });
    expect(header(create, "idempotency-key")).toBeTruthy();
    const newSnap = fake.snapshots.find((s) => s.name === "base")!;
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

  test("exposePort private returns bearer auth, reuses cached token, and rotates on cold re-expose", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_port");
    const first = await provider.exposePort("m_port", 3000);
    expect(first.url).toBe("https://3000-m_port.instabox.app");
    expect(first.headers?.Authorization).toBe("Bearer ibp_1");
    const firstPost = fake.calls.find((c) => c.path === "/machines/m_port/ports")!;
    expect(firstPost.body).toMatchObject({ port: 3000, access: "private" });

    const second = await provider.exposePort("m_port", 3000);
    expect(second.headers?.Authorization).toBe("Bearer ibp_1");
    const postsBeforeCold = fake.callsTo("/machines/m_port/ports").length;
    expect(postsBeforeCold).toBe(2);
    expect(fake.callsTo("/machines/m_port/ports").some((c) => c.body?.rotateToken === true)).toBe(false);

    const cold = new InstaBoxProvider({ apiKey: "ibk_test", fetch: fake.fetch, sleep: async () => {} });
    const rotated = await cold.exposePort("m_port", 3000);
    expect(rotated.headers?.Authorization).toBe("Bearer ibp_2");
    const rotate = fake.callsTo("/machines/m_port/ports").find((c) => c.body?.rotateToken === true);
    expect(rotate).toBeTruthy();
  });

  test("switching a private port public invalidates the cached token, so returning private rotates", async () => {
    const { fake, provider } = setup();
    fake.seedMachine("m_flip");
    const first = await provider.exposePort("m_flip", 3000);
    expect(first.headers?.Authorization).toBe("Bearer ibp_1");
    await provider.exposePort("m_flip", 3000, { visibility: "public" });
    const backPrivate = await provider.exposePort("m_flip", 3000);
    expect(backPrivate.headers?.Authorization).not.toBe("Bearer ibp_1");
    expect(fake.callsTo("/machines/m_flip/ports").some((c) => c.body?.rotateToken === true)).toBe(true);
  });

  test("exposePort can publish a public port without a token header", async () => {
    const { fake, provider } = setup({ portAccess: "public" });
    fake.seedMachine("m_public");
    const endpoint = await provider.exposePort("m_public", 8080);
    expect(endpoint).toEqual({ url: "https://8080-m_public.instabox.app" });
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
    expect(result).toEqual({ exitCode: 0, stdout: "ran:echo hi:42", stderr: "" });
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

    const out = join(dir, "nested", "out.bin");
    await provider.download("m_files", "~/data/in.bin", out, 10);
    expect(Buffer.from(readFileSync(out)).equals(bytes)).toBe(true);
    const download = fake.calls.find((c) => c.path === "/machines/m_files/files/content")!;
    expect(download.query.get("path")).toBe("/data/home/data/in.bin");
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

  test("rejects invalid portAccess, sizeMap, and idleSuspendMinutes values", () => {
    expect(() => loadConfig(writeYaml("provider:\n  type: instabox\n  portAccess: teammates\n"))).toThrow(/portAccess/);
    expect(() => loadConfig(writeYaml("provider:\n  type: instabox\n  idleSuspendMinutes: 4\n"))).toThrow(/idleSuspendMinutes/);
    expect(() => loadConfig(writeYaml("provider:\n  type: instabox\n  sizeMap: { huge: { vcpus: 0, memMiB: 1024 } }\n"))).toThrow(
      /sizeMap\.huge/,
    );
  });
});

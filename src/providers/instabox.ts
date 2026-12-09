/**
 * InstaBox provider — talks directly to InstaBox's REST API (`https://api.instabox.sh/v1`).
 *
 * InstaBox lifecycle calls are asynchronous operations: a mutation returns 202 with an
 * operation and completion is observed through `GET /v1/operations/{id}?wait=25s`.
 * Destructive calls additionally use InstaBox's `X-Confirm-Delete` guard.
 */
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExecResult, ExposedEndpoint, ProviderCapability, ResumeResult, SandboxInfo, SandboxProvider } from "./types.ts";

export const INSTABOX_DEFAULT_BASE_URL = "https://api.instabox.sh";
export const INSTABOX_DEFAULT_TEMPLATE_ID = "agent-browser";
export const INSTABOX_MISSING_KEY_MESSAGE =
  "instabox provider requires an API key (provider.apiKey or INSTABOX_API_KEY)";

const MAX_DIRECT_EXEC_TIMEOUT_SECS = 600;
const MAX_DIRECT_EXEC_CMD_BYTES = 60 * 1024; // API hard limit is 64 KiB; leave framing headroom.
const OPERATION_WAIT_SECONDS = 25;
const SANDBOX_HOME = "/data/home";

/** Sentinel's Boat sizes, translated into InstaBox's machine-spec units. */
export const INSTABOX_SIZE_MAP: Record<string, InstaBoxSizeSpec> = {
  "2cpu-4gb": { vcpus: 2, memMiB: 4096 },
  "4cpu-8gb": { vcpus: 4, memMiB: 8192 },
  "8cpu-16gb": { vcpus: 8, memMiB: 16384 },
  "16cpu-32gb": { vcpus: 16, memMiB: 32768 },
  "32cpu-64gb": { vcpus: 32, memMiB: 65536 },
  // Sentinel's legacy Boat size names. `medium` rounds up to `large`: there is no
  // intermediate documented InstaBox-sized Sentinel tier and over-provisioning is safer
  // than failing a configuration that works on Boat today.
  default: { vcpus: 2, memMiB: 4096 },
  medium: { vcpus: 4, memMiB: 8192 },
  large: { vcpus: 4, memMiB: 8192 },
  xlarge: { vcpus: 8, memMiB: 16384 },
  xxlarge: { vcpus: 16, memMiB: 32768 },
  xxxlarge: { vcpus: 32, memMiB: 65536 },
};

export interface InstaBoxSizeSpec {
  vcpus: number;
  memMiB: number;
}

export type InstaBoxSizeMapEntry = InstaBoxSizeSpec | string;

export interface InstaBoxProviderOptions {
  apiKey: string;
  /** API host. Both `https://api.instabox.sh` and `.../v1` are accepted. */
  baseUrl?: string;
  templateId?: string;
  /** Default publication access for exposePort; explicit per-call visibility wins. */
  portAccess?: "private" | "public";
  /** Override/add size mappings. Entries may be specs or aliases to another size key. */
  sizeMap?: Record<string, InstaBoxSizeMapEntry>;
  /** InstaBox accepts 5-30 whole minutes, or 0 where the plan permits always-on. */
  idleSuspendMinutes?: number;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  operationTimeoutMs?: number;
  machineReadyTimeoutMs?: number;
  snapshotTimeoutMs?: number;
  pollIntervalMs?: number;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface ApiRequestOptions {
  body?: unknown;
  rawBody?: BodyInit;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  timeoutMs?: number;
  signal?: AbortSignal;
  redactBody?: boolean;
}

interface ApiResponse {
  status: number;
  headers: Headers;
  text: string;
}

interface InstaBoxOperation {
  id: string;
  machineId?: string | null;
  type?: string;
  state: "queued" | "running" | "succeeded" | "failed" | string;
  phase?: string;
  error?: { code?: string; message?: string; retryable?: boolean } | null;
  machine?: InstaBoxMachine | null;
}

interface InstaBoxMachine {
  id: string;
  name: string;
  state: string;
  desiredState?: string;
  operationId?: string | null;
  spec?: { vcpus?: number; memMiB?: number };
  runtime?: { ready?: boolean; processesPreserved?: boolean };
  createdAt?: string;
  updatedAt?: string;
}

interface InstaBoxSnapshot {
  id: string;
  name: string;
  status: "pending" | "ready" | "failed" | string;
  sizeLocked?: boolean;
  error?: string;
  defaultSpec?: { vcpus?: number; memMiB?: number };
}

interface InstaBoxPort {
  id?: string;
  machineId?: string;
  port: number;
  name?: string;
  url: string;
  access: "public" | "private" | string;
  token?: string;
  tokenUrl?: string;
}

class InstaBoxHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly retryable: boolean | undefined,
    readonly operationId: string | undefined,
  ) {
    super(message);
    this.name = "InstaBoxHttpError";
  }
}

interface CachedPrivatePort {
  id?: string;
  url: string;
  token: string;
}

export class InstaBoxProvider implements SandboxProvider {
  readonly name = "instabox";
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set(["pause", "snapshots", "private-preview"]);

  private readonly baseUrl: string;
  private readonly templateId: string;
  private readonly portAccess: "private" | "public";
  private readonly sizeMap: Record<string, InstaBoxSizeMapEntry>;
  private readonly idleSuspendMinutes?: number;
  private readonly fetchImpl: FetchLike;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly operationTimeoutMs: number;
  private readonly machineReadyTimeoutMs: number;
  private readonly snapshotTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly privatePortTokens = new Map<string, CachedPrivatePort>();
  private snapshotCache: { expiresAt: number; names: string[] } | null = null;

  constructor(private readonly opts: InstaBoxProviderOptions) {
    this.baseUrl = (opts.baseUrl ?? INSTABOX_DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.templateId = opts.templateId ?? INSTABOX_DEFAULT_TEMPLATE_ID;
    this.portAccess = opts.portAccess ?? "private";
    this.sizeMap = { ...INSTABOX_SIZE_MAP, ...(opts.sizeMap ?? {}) };
    this.idleSuspendMinutes = opts.idleSuspendMinutes;
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleepImpl = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.operationTimeoutMs = opts.operationTimeoutMs ?? 10 * 60_000;
    this.machineReadyTimeoutMs = opts.machineReadyTimeoutMs ?? 10 * 60_000;
    this.snapshotTimeoutMs = opts.snapshotTimeoutMs ?? 15 * 60_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  }

  // ---------------------------------------------------------- HTTP plumbing

  private requireApiKey(): string {
    const key = this.opts.apiKey?.trim();
    if (!key) throw new Error(INSTABOX_MISSING_KEY_MESSAGE);
    return key;
  }

  /** The documented host is the root; accepting a trailing `/v1` makes configuration forgiving. */
  private apiRoot(): string {
    return this.baseUrl.replace(/\/v1$/i, "") + "/v1";
  }

  private url(path: string, query?: ApiRequestOptions["query"]): string {
    const u = new URL(`${this.apiRoot()}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  private async rawRequest(method: string, path: string, opts: ApiRequestOptions = {}): Promise<ApiResponse> {
    const headers: Record<string, string> = {
      "X-API-Key": this.requireApiKey(),
      Accept: "application/json",
      ...(opts.headers ?? {}),
    };
    let body: BodyInit | undefined;
    if (opts.rawBody !== undefined) {
      body = opts.rawBody;
      headers["Content-Type"] ??= "application/octet-stream";
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers["Content-Type"] = "application/json";
    }
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (opts.signal) signals.push(opts.signal);
    const init: RequestInit & { timeout?: false } = {
      method,
      headers,
      body,
      signal: AbortSignal.any(signals),
      timeout: false,
    };
    const res = await this.fetchImpl(this.url(path, opts.query), init);
    return { status: res.status, headers: res.headers, text: await res.text() };
  }

  private parseError(status: number, text: string, method: string, path: string): InstaBoxHttpError {
    let code: string | undefined;
    let message = text.trim().slice(0, 400);
    let retryable: boolean | undefined;
    let operationId: string | undefined;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const err = (parsed.error && typeof parsed.error === "object" ? parsed.error : parsed) as Record<string, unknown>;
      if (typeof err.code === "string") code = err.code;
      if (typeof err.message === "string") message = err.message;
      if (typeof err.retryable === "boolean") retryable = err.retryable;
      if (typeof err.operationId === "string") operationId = err.operationId;
    } catch {
      // Non-JSON error body (proxy/edge failure); use the text fallback.
    }
    const where = `${method} ${path}`;
    const suffix = code ? ` [${code}]` : "";
    return new InstaBoxHttpError(status, code, `instabox ${where} failed with ${status}${suffix}: ${message}`, retryable, operationId);
  }

  private async request<T>(
    method: string,
    path: string,
    opts: ApiRequestOptions & { allowStatuses?: number[] } = {},
  ): Promise<{ status: number; headers: Headers; data: T | null }> {
    const res = await this.rawRequest(method, path, opts);
    const allowed = opts.allowStatuses ?? [];
    if ((res.status < 200 || res.status >= 300) && !allowed.includes(res.status)) {
      throw this.parseError(res.status, res.text, method, path);
    }
    if (res.status === 204 || !res.text) return { status: res.status, headers: res.headers, data: null };
    return { status: res.status, headers: res.headers, data: JSON.parse(res.text) as T };
  }

  private async requestBytes(method: string, path: string, opts: ApiRequestOptions = {}): Promise<Uint8Array> {
    const headers: Record<string, string> = {
      "X-API-Key": this.requireApiKey(),
      Accept: "application/octet-stream",
      ...(opts.headers ?? {}),
    };
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (opts.signal) signals.push(opts.signal);
    const response = await this.fetchImpl(this.url(path, opts.query), {
      method,
      headers,
      signal: AbortSignal.any(signals),
      timeout: false,
    } as RequestInit & { timeout?: false });
    if (response.status < 200 || response.status >= 300) {
      throw this.parseError(response.status, await response.text(), method, path);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  // ---------------------------------------------------------- API decoding

  private resolveSize(size: string): InstaBoxSizeSpec {
    const seen = new Set<string>();
    let key = size;
    for (;;) {
      if (seen.has(key)) throw new Error(`instabox sizeMap contains a cycle involving "${size}"`);
      seen.add(key);
      const entry = this.sizeMap[key];
      if (!entry) {
        throw new Error(
          `Unknown instabox sandbox size "${size}". Configure provider.sizeMap["${size}"] ` +
            `with { vcpus, memMiB } or use one of: ${Object.keys(this.sizeMap).join(", ")}`,
        );
      }
      if (typeof entry === "string") {
        key = entry;
        continue;
      }
      if (!Number.isInteger(entry.vcpus) || entry.vcpus < 1 || !Number.isInteger(entry.memMiB) || entry.memMiB < 1) {
        throw new Error(`instabox sizeMap["${key}"] must contain positive integer vcpus and memMiB`);
      }
      return { vcpus: entry.vcpus, memMiB: entry.memMiB };
    }
  }

  private machineInfo(m: InstaBoxMachine): SandboxInfo {
    return {
      id: m.id,
      name: m.name,
      state: normalizeMachineState(m.state),
      stoppedAt: m.state === "stopped" || m.state === "suspended" ? (m.updatedAt ?? null) : null,
    };
  }

  private async getMachine(id: string, opts?: { signal?: AbortSignal }): Promise<InstaBoxMachine | null> {
    try {
      const res = await this.request<InstaBoxMachine>("GET", `/machines/${encodeURIComponent(id)}`, { signal: opts?.signal });
      return res.data;
    } catch (err) {
      if (err instanceof InstaBoxHttpError && err.status === 404) return null;
      throw err;
    }
  }

  private machineReady(m: InstaBoxMachine): boolean {
    return m.state === "running" && m.runtime?.ready !== false;
  }

  private async waitForMachineReady(id: string, timeoutMs: number, what: string, signal?: AbortSignal): Promise<InstaBoxMachine> {
    const deadline = Date.now() + timeoutMs;
    let last = "unknown";
    for (;;) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const m = await this.getMachine(id, { signal });
      if (!m) throw new Error(`instabox machine ${id} disappeared while waiting to ${what}`);
      last = m.state;
      if (this.machineReady(m)) return m;
      if (m.state === "error" || m.state === "deleted" || m.state === "deleting") {
        throw new Error(`instabox machine ${id} is ${m.state} while waiting to ${what}`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for instabox machine ${id} to ${what} (last state ${last})`);
      }
      await this.sleepImpl(this.pollIntervalMs);
    }
  }

  private async waitOperation(initial: InstaBoxOperation, timeoutMs: number, what: string, signal?: AbortSignal): Promise<InstaBoxOperation> {
    let op = initial;
    const deadline = Date.now() + timeoutMs;
    while (op.state !== "succeeded" && op.state !== "failed") {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for instabox ${what} operation ${op.id}`);
      const waitSeconds = Math.min(OPERATION_WAIT_SECONDS, Math.max(1, Math.ceil(remaining / 1000)));
      const res = await this.request<InstaBoxOperation>(
        "GET",
        `/operations/${encodeURIComponent(op.id)}`,
        { query: { wait: `${waitSeconds}s` }, timeoutMs: waitSeconds * 1000 + 10_000, signal },
      );
      op = res.data ?? op;
    }
    if (op.state === "failed") {
      const code = op.error?.code ? `${op.error.code}: ` : "";
      throw new Error(`instabox ${what} operation ${op.id} failed: ${code}${op.error?.message ?? "unknown error"}`);
    }
    return op;
  }

  /** Retry a lost/5xx mutation response with the SAME idempotency key and body. */
  private async requestIdempotent<T>(
    method: string,
    path: string,
    opts: ApiRequestOptions & { allowStatuses?: number[] } = {},
  ): Promise<{ status: number; headers: Headers; data: T | null }> {
    const idempotencyKey = randomUUID();
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.request<T>(method, path, {
          ...opts,
          headers: { ...(opts.headers ?? {}), "Idempotency-Key": idempotencyKey },
        });
      } catch (err) {
        last = err;
        if (opts.signal?.aborted || attempt === 2 || !isRetryableMutationError(err)) throw err;
        await this.sleepImpl(250 * (attempt + 1));
      }
    }
    throw last;
  }

  /** Waits for a conflicting operation once, then retries the intended transition. */
  private async lifecyclePost(
    machineId: string,
    action: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<InstaBoxOperation> {
    const path = `/machines/${encodeURIComponent(machineId)}/${action}`;
    const post = () =>
      this.requestIdempotent<InstaBoxOperation>("POST", path, {
        body,
        timeoutMs: 30_000,
        signal,
      });
    try {
      const res = await post();
      return res.data as InstaBoxOperation;
    } catch (err) {
      if (!(err instanceof InstaBoxHttpError) || err.status !== 409 || err.code !== "operation_conflict" || !err.operationId) throw err;
      await this.waitOperation({ id: err.operationId, state: "queued" }, timeoutMs, `conflicting ${action}`, signal);
      const res = await post();
      return res.data as InstaBoxOperation;
    }
  }

  private invalidateSnapshotCache(): void {
    this.snapshotCache = null;
  }

  private async listSnapshotObjects(opts?: { signal?: AbortSignal }): Promise<InstaBoxSnapshot[]> {
    const res = await this.request<{ snapshots?: InstaBoxSnapshot[] }>("GET", "/snapshots", { signal: opts?.signal });
    return res.data?.snapshots ?? [];
  }

  private async waitSnapshotReady(id: string, timeoutMs: number, signal?: AbortSignal): Promise<InstaBoxSnapshot> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const res = await this.request<InstaBoxSnapshot>("GET", `/snapshots/${encodeURIComponent(id)}`, { signal });
      const snap = res.data;
      if (snap?.status === "ready") return snap;
      if (snap?.status === "failed") throw new Error(`instabox snapshot ${snap.name} failed: ${snap.error ?? "unknown error"}`);
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for instabox snapshot ${id} to become ready`);
      await this.sleepImpl(this.pollIntervalMs);
    }
  }

  // ---------------------------------------------------------- SandboxProvider

  async create(opts: Parameters<SandboxProvider["create"]>[0]): Promise<string> {
    let snapshot: InstaBoxSnapshot | undefined;
    if (opts.fromSnapshot) {
      const matches = (await this.listSnapshotObjects()).filter((s) => s.name === opts.fromSnapshot);
      snapshot = matches.find((s) => s.status === "ready") ?? matches[0];
      if (!snapshot) throw new Error(`instabox snapshot not found: ${opts.fromSnapshot}`);
      if (snapshot.status !== "ready") {
        throw new Error(`instabox snapshot ${opts.fromSnapshot} is ${snapshot.status}, not ready`);
      }
    }

    const body: Record<string, unknown> = {
      name: opts.name,
      // `environment` is a Boat-environment concept; providers without environments ignore it.
      ...(opts.labels ? { metadata: opts.labels } : {}),
    };
    if (snapshot) body.snapshotId = snapshot.id;
    else body.templateId = this.templateId;

    // A size-locked snapshot has exactly one valid spec: its source machine's. Passing any
    // size fields is rejected, so omit them entirely there.
    if (!snapshot?.sizeLocked) {
      const spec = this.resolveSize(opts.size);
      body.vcpus = spec.vcpus;
      body.memMiB = spec.memMiB;
    }
    if (this.idleSuspendMinutes !== undefined) {
      body.autoSuspendAfterSeconds = Math.round(this.idleSuspendMinutes * 60);
    }

    const res = await this.requestIdempotent<InstaBoxOperation>("POST", "/machines", {
      body,
      timeoutMs: 30_000,
    });
    const operation = res.data;
    if (!operation?.id) throw new Error("instabox create returned no operation");
    const done = await this.waitOperation(operation, this.operationTimeoutMs, "create");
    const id = done.machineId ?? operation.machineId;
    if (!id) throw new Error(`instabox create operation ${operation.id} succeeded without a machineId`);
    await this.waitForMachineReady(id, this.machineReadyTimeoutMs, "become ready");
    return id;
  }

  async info(id: string): Promise<SandboxInfo> {
    const m = await this.getMachine(id);
    if (!m) throw new Error(`instabox machine not found: ${id}`);
    return this.machineInfo(m);
  }

  async list(): Promise<SandboxInfo[]> {
    const out: SandboxInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const res = await this.request<{ machines?: InstaBoxMachine[]; nextCursor?: string | null }>("GET", "/machines", {
        query: { limit: 200, cursor },
      });
      for (const m of res.data?.machines ?? []) {
        if (m.state !== "deleted") out.push(this.machineInfo(m));
      }
      cursor = res.data?.nextCursor ?? undefined;
      if (!cursor) return out;
    }
    throw new Error("instabox machine list pagination did not terminate after 100 pages");
  }

  async delete(id: string): Promise<void> {
    const deadline = Date.now() + this.operationTimeoutMs;
    for (;;) {
      try {
        const res = await this.requestIdempotent<InstaBoxOperation>("DELETE", `/machines/${encodeURIComponent(id)}`, {
          headers: {
            "X-Confirm-Delete": id,
          },
          allowStatuses: [404],
        });
        if (res.status === 404) return;
        if (res.data?.id) await this.waitOperation(res.data, Math.max(1, deadline - Date.now()), `delete ${id}`);
        return;
      } catch (err) {
        if (err instanceof InstaBoxHttpError && err.status === 404) return;
        if (
          !(err instanceof InstaBoxHttpError) ||
          err.status !== 409 ||
          err.code !== "operation_conflict" ||
          !err.operationId ||
          Date.now() >= deadline
        ) {
          throw err;
        }
        // Deletes are refused while create/restore setup is still finishing. That operation is
        // named in the conflict; wait for it, then retry the delete with a fresh idempotency key.
        await this.waitOperation({ id: err.operationId, state: "queued" }, Math.max(1, deadline - Date.now()), `conflicting delete of ${id}`);
      }
    }
  }

  async pause(id: string, opts?: { signal?: AbortSignal }): Promise<void> {
    const m = await this.getMachine(id, opts);
    if (!m) throw new Error(`instabox machine not found: ${id}`);
    if (m.state === "suspended" || m.state === "stopped") return;
    if (m.state === "suspending" || m.state === "stopping") {
      const deadline = Date.now() + this.machineReadyTimeoutMs;
      for (;;) {
        if (opts?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const now = await this.getMachine(id, opts);
        if (!now) throw new Error(`instabox machine not found: ${id}`);
        if (now.state === "suspended" || now.state === "stopped") return;
        if (now.state !== "suspending" && now.state !== "stopping") break;
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for instabox machine ${id} to finish ${now.state}`);
        await this.sleepImpl(this.pollIntervalMs);
      }
    }
    if (m.state !== "running") {
      if (m.state === "error" || m.state === "deleted" || m.state === "deleting") {
        throw new Error(`instabox machine ${id} is ${m.state}; cannot pause it`);
      }
      await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `pause ${id}`, opts?.signal);
    }
    const op = await this.lifecyclePost(id, "suspend", {}, this.operationTimeoutMs, opts?.signal);
    await this.waitOperation(op, this.operationTimeoutMs, `suspend ${id}`, opts?.signal);
  }

  async resume(id: string, size: string, opts?: { signal?: AbortSignal }): Promise<ResumeResult> {
    const m = await this.getMachine(id, opts);
    if (!m || m.state === "deleted" || m.state === "deleting" || m.state === "error") return "data_expired";
    const spec = this.resolveSize(size);
    const currentSpec = m.spec ?? {};
    const sizeDiffers = currentSpec.vcpus !== spec.vcpus || currentSpec.memMiB !== spec.memMiB;

    if (m.state === "running") {
      return "resumed";
    }

    if (m.state === "stopping" || m.state === "suspending" || m.state === "creating") {
      const deadline = Date.now() + this.machineReadyTimeoutMs;
      for (;;) {
        if (opts?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const now = await this.getMachine(id, opts);
        if (!now || now.state === "deleted" || now.state === "deleting" || now.state === "error") return "data_expired";
        if (now.state !== "stopping" && now.state !== "suspending" && now.state !== "creating") {
          return this.resume(id, size, opts);
        }
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for instabox machine ${id} to finish ${now.state}`);
        await this.sleepImpl(this.pollIntervalMs);
      }
    }

    if (m.state === "starting" || m.state === "resuming") {
      await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `resume ${id}`, opts?.signal);
      return "resumed";
    }

    if (m.state === "suspended") {
      if (sizeDiffers) {
        // InstaBox cannot resize while memory is suspended. Discard only memory/processes;
        // disk state remains, then perform the resize as part of `start`.
        const stopOp = await this.lifecyclePost(id, "stop", { discardMemory: true }, this.operationTimeoutMs, opts?.signal);
        await this.waitOperation(stopOp, this.operationTimeoutMs, `stop suspended ${id}`, opts?.signal);
      } else {
        const op = await this.lifecyclePost(id, "resume", {}, this.operationTimeoutMs, opts?.signal);
        await this.waitOperation(op, this.operationTimeoutMs, `resume ${id}`, opts?.signal);
        await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `resume ${id}`, opts?.signal);
        return "resumed";
      }
    }

    const latest = await this.getMachine(id, opts);
    if (!latest || latest.state === "deleted" || latest.state === "deleting" || latest.state === "error") return "data_expired";
    if (latest.state !== "stopped") {
      await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `resume ${id}`, opts?.signal);
      return "resumed";
    }
    const startBody: Record<string, unknown> = {};
    if (sizeDiffers) {
      startBody.vcpus = spec.vcpus;
      startBody.memMiB = spec.memMiB;
    }
    const op = await this.lifecyclePost(id, "start", startBody, this.operationTimeoutMs, opts?.signal);
    await this.waitOperation(op, this.operationTimeoutMs, `start ${id}`, opts?.signal);
    await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `start ${id}`, opts?.signal);
    return "resumed";
  }

  async saveSnapshot(id: string, name: string, opts?: { signal?: AbortSignal }): Promise<void> {
    // InstaBox snapshot names are unique. Mirror Boat's save semantics by replacing an
    // existing snapshot of the same name before creating the refreshed one.
    const existing = (await this.listSnapshotObjects(opts)).filter((s) => s.name === name);
    for (const snap of existing) {
      this.invalidateSnapshotCache();
      await this.requestIdempotent("DELETE", `/snapshots/${encodeURIComponent(snap.id)}`, {
        headers: {
          "X-Confirm-Delete": snap.id,
        },
        allowStatuses: [404],
        signal: opts?.signal,
      });
    }

    const res = await this.requestIdempotent<InstaBoxSnapshot>("POST", `/machines/${encodeURIComponent(id)}/snapshots`, {
      body: { name },
      timeoutMs: 60_000,
      signal: opts?.signal,
    });
    const snap = res.data;
    if (!snap?.id) throw new Error("instabox snapshot create returned no snapshot");
    const ready = await this.waitSnapshotReady(snap.id, this.snapshotTimeoutMs, opts?.signal);
    this.invalidateSnapshotCache();
    if (ready.name !== name) throw new Error(`instabox snapshot name mismatch: wanted ${name}, got ${ready.name}`);
  }

  async listSnapshots(): Promise<string[]> {
    if (this.snapshotCache && this.snapshotCache.expiresAt > Date.now()) return [...this.snapshotCache.names];
    const snapshots = await this.listSnapshotObjects();
    const names = snapshots.filter((s) => s.status === "ready").map((s) => s.name).sort();
    this.snapshotCache = { expiresAt: Date.now() + 60_000, names };
    return [...names];
  }

  async exposePort(id: string, port: number, opts?: { visibility?: "private" | "public" }): Promise<ExposedEndpoint> {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(`instabox public ports must be integers in [1024, 65535], got ${port}`);
    }
    const access = opts?.visibility ?? this.portAccess;
    const path = `/machines/${encodeURIComponent(id)}/ports`;
    const publish = (rotateToken?: boolean) =>
      this.request<InstaBoxPort>("POST", path, {
        body: { port, access, ...(rotateToken ? { rotateToken: true } : {}) },
        timeoutMs: 30_000,
      });

    const first = (await publish()).data;
    if (!first?.url) throw new Error(`instabox published no URL for port ${port} on ${id}`);
    const url = first.url.replace(/\/+$/, "");
    const cacheKey = `${id}:${port}`;
    if (access === "public") {
      // An access change creates a new publication server-side; any earlier private token is dead.
      this.privatePortTokens.delete(cacheKey);
      return { url };
    }

    const cached = this.privatePortTokens.get(cacheKey);
    if (first.token) {
      this.privatePortTokens.set(cacheKey, { id: first.id, url, token: first.token });
      return { url, headers: { Authorization: `Bearer ${first.token}` } };
    }
    if (cached?.url === url && (!first.id || !cached.id || cached.id === first.id)) {
      return { url, headers: { Authorization: `Bearer ${cached.token}` } };
    }

    // InstaBox only reveals a private port token at creation or rotation. On a cold process
    // (or after access changed), rotate once and cache the replacement token.
    const rotated = (await publish(true)).data;
    if (!rotated?.token) throw new Error(`instabox private port ${port} on ${id} did not return a rotated token`);
    const rotatedUrl = (rotated.url || first.url).replace(/\/+$/, "");
    this.privatePortTokens.set(cacheKey, { id: rotated.id, url: rotatedUrl, token: rotated.token });
    return { url: rotatedUrl, headers: { Authorization: `Bearer ${rotated.token}` } };
  }

  // -------------------------------------------------------------- Exec

  private async rawExec(id: string, script: string, timeoutSecs: number, signal?: AbortSignal): Promise<ExecResult> {
    const timeoutSeconds = Math.max(1, Math.min(MAX_DIRECT_EXEC_TIMEOUT_SECS, Math.ceil(timeoutSecs)));
    const res = await this.request<{
      stdout?: string;
      stderr?: string;
      exitCode?: number | null;
      timedOut?: boolean;
    }>("POST", `/machines/${encodeURIComponent(id)}/exec`, {
      body: { cmd: script, timeoutSeconds },
      timeoutMs: (timeoutSeconds + 30) * 1000,
      signal,
      redactBody: true,
    });
    const data = res.data;
    return {
      exitCode: data?.exitCode ?? null,
      stdout: data?.stdout ?? "",
      stderr: data?.stderr ?? "",
    };
  }

  /** Upload a long script and execute it as a file, staying below the 64 KiB `cmd` limit. */
  private async execScript(id: string, script: string, timeoutSecs: number, signal?: AbortSignal): Promise<ExecResult> {
    if (Buffer.byteLength(script, "utf8") <= MAX_DIRECT_EXEC_CMD_BYTES) {
      return this.rawExec(id, script, timeoutSecs, signal);
    }
    const dir = `/tmp/t3s-exec-${randomBytes(8).toString("hex")}`;
    await this.uploadBytes(id, Buffer.from(script, "utf8"), `${dir}/script.sh`, { parents: true, mode: "0600", signal });
    try {
      return await this.rawExec(id, `bash -l ${dir}/script.sh`, timeoutSecs, signal);
    } finally {
      await this.rawExec(id, `rm -rf ${dir}`, 30).catch(() => {});
    }
  }

  async exec(id: string, script: string, timeoutSecs = 120, opts?: { signal?: AbortSignal }): Promise<ExecResult> {
    if (timeoutSecs <= MAX_DIRECT_EXEC_TIMEOUT_SECS) return this.execScript(id, script, timeoutSecs, opts?.signal);
    return this.detachedExec(id, script, timeoutSecs, opts?.signal);
  }

  /** Runs long commands detached because InstaBox caps a synchronous exec at 600 seconds. */
  private async detachedExec(id: string, script: string, timeoutSecs: number, signal?: AbortSignal): Promise<ExecResult> {
    const dir = `/tmp/t3s-exec-${randomBytes(8).toString("hex")}`;
    await this.uploadBytes(id, Buffer.from(script, "utf8"), `${dir}/script.sh`, { parents: true, mode: "0600", signal });
    const kill = async () => {
      await this.rawExec(
        id,
        `pid="$(cat ${dir}/pid 2>/dev/null)"; [ -n "$pid" ] && kill -TERM -- "-$pid" 2>/dev/null || true`,
        30,
      ).catch(() => {});
    };
    try {
      const inner =
        `bash -l ${dir}/script.sh >${dir}/stdout 2>${dir}/stderr </dev/null; ` +
        `echo $? > ${dir}/rc.tmp; mv ${dir}/rc.tmp ${dir}/rc`;
      await this.rawExec(
        id,
        `nohup setsid timeout -k 10 ${Math.ceil(timeoutSecs)} bash -c ${shellQuote(inner)} </dev/null >/dev/null 2>&1 & echo $! > ${dir}/pid`,
        30,
        signal,
      );
      const pollMs = Math.max(this.pollIntervalMs, 3_000);
      const deadline = Date.now() + (timeoutSecs + 30) * 1000;
      for (;;) {
        if (signal?.aborted) {
          await kill();
          throw new DOMException("Aborted", "AbortError");
        }
        const probe = await this.rawExec(id, `cat ${dir}/rc 2>/dev/null || true`, 30, signal);
        const rcText = probe.stdout.trim();
        if (probe.exitCode === 0 && /^\d+$/.test(rcText)) {
          const stdout = (await this.rawExec(id, `tail -c 1048576 ${dir}/stdout 2>/dev/null || true`, 60, signal)).stdout;
          const stderr = (await this.rawExec(id, `tail -c 65536 ${dir}/stderr 2>/dev/null || true`, 60, signal)).stdout;
          return { exitCode: Number(rcText), stdout, stderr };
        }
        if (Date.now() >= deadline) {
          await kill();
          const stderr = (await this.rawExec(id, `tail -c 4096 ${dir}/stderr 2>/dev/null || true`, 30).catch(() => ({ stdout: "" }))).stdout;
          return { exitCode: null, stdout: "", stderr: `${stderr}\n[instabox] command timed out after ${timeoutSecs}s` };
        }
        await this.sleepImpl(pollMs);
      }
    } finally {
      await this.rawExec(id, `rm -rf ${dir}`, 30).catch(() => {});
    }
  }

  async execOk(id: string, script: string, timeoutSecs = 120, opts?: { signal?: AbortSignal }): Promise<string> {
    const r = await this.exec(id, script, timeoutSecs, opts);
    if (r.exitCode !== 0) {
      const detail = (r.stderr.trim() || r.stdout.trim()).slice(-600);
      throw new Error(`remote command failed (exit ${r.exitCode}): ${detail}`);
    }
    return r.stdout;
  }

  // -------------------------------------------------------------- Files

  /** The files API requires absolute paths. `/data/home` is the guest user's home (`~`). */
  private resolveRemotePath(remotePath: string): string {
    if (remotePath === "~") return SANDBOX_HOME;
    if (remotePath.startsWith("~/")) return `${SANDBOX_HOME}/${remotePath.slice(2)}`;
    if (!remotePath.startsWith("/")) return `${SANDBOX_HOME}/${remotePath}`;
    return remotePath;
  }

  private async uploadBytes(
    id: string,
    bytes: Uint8Array,
    remotePath: string,
    opts?: { parents?: boolean; mode?: string; signal?: AbortSignal },
  ): Promise<void> {
    const dest = this.resolveRemotePath(remotePath);
    const res = await this.request<{ path?: string; size?: number; sha256?: string }>(
      "PUT",
      `/machines/${encodeURIComponent(id)}/files`,
      {
        query: { path: dest, parents: opts?.parents ?? true, mode: opts?.mode },
        rawBody: bytes as unknown as BodyInit,
        timeoutMs: 30 * 60_000,
        signal: opts?.signal,
      },
    );
    const written = res.data;
    if (!written) return;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (written.sha256 && written.sha256 !== sha256) {
      throw new Error(`instabox upload checksum mismatch for ${dest}`);
    }
    if (typeof written.size === "number" && written.size !== bytes.byteLength) {
      throw new Error(`instabox upload size mismatch for ${dest}`);
    }
  }

  async upload(id: string, localPath: string, remotePath: string, opts?: { signal?: AbortSignal }): Promise<void> {
    const bytes = readFileSync(localPath);
    const mode = `0${(statSync(localPath).mode & 0o777).toString(8).padStart(3, "0")}`;
    await this.uploadBytes(id, bytes, remotePath, { parents: true, mode, signal: opts?.signal });
  }

  async download(id: string, remotePath: string, localPath: string, timeoutSecs = 60, opts?: { signal?: AbortSignal }): Promise<void> {
    const bytes = await this.requestBytes("GET", `/machines/${encodeURIComponent(id)}/files/content`, {
      query: { path: this.resolveRemotePath(remotePath) },
      timeoutMs: Math.max(30_000, timeoutSecs * 1000),
      signal: opts?.signal,
    });
    mkdirSync(dirname(localPath), { recursive: true });
    writeFileSync(localPath, bytes, { mode: 0o600 });
  }
}

function isRetryableMutationError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (err instanceof DOMException && err.name === "TimeoutError") return true;
  return err instanceof InstaBoxHttpError && (err.status === 429 || err.status >= 500) && err.retryable !== false;
}

function normalizeMachineState(state: string): string {
  switch (state) {
    case "suspended":
      return "stopped";
    case "suspending":
      return "stopping";
    case "resuming":
      return "starting";
    default:
      return state || "unknown";
  }
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

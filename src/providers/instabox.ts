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
import type {
  ExecResult,
  ExposedEndpoint,
  ProviderCapability,
  ResizeDiskResult,
  ResumeResult,
  SandboxInfo,
  SandboxProvider,
} from "./types.ts";

export const INSTABOX_DEFAULT_BASE_URL = "https://api.instabox.sh";
export const INSTABOX_DEFAULT_TEMPLATE_ID = "agent-browser";
export const INSTABOX_MISSING_KEY_MESSAGE =
  "instabox provider requires an API key (provider.apiKey or INSTABOX_API_KEY)";

const MAX_DIRECT_EXEC_TIMEOUT_SECS = 600;
const MAX_DIRECT_EXEC_CMD_BYTES = 60 * 1024; // API hard limit is 64 KiB; leave framing headroom.
const OPERATION_WAIT_SECONDS = 25;
const SANDBOX_HOME = "/data/home";
const INSTABOX_PORT_COOKIE = "__Host-instabox_port_auth";
const SIZE_METADATA_KEY = "t3-sentinel-size";
const SIZE_LOCKED_METADATA_KEY = "t3-sentinel-size-locked";
const MAX_RETRY_AFTER_MS = 30_000;
/** InstaBox's largest persistent disk; the plan may cap it lower (refused as a permanent failure). */
const MAX_PERSISTENT_DISK_GIB = 1024;
/** The guest mount the persistent disk backs (`/data/home` is the login home). */
const PERSISTENT_DISK_MOUNT = "/data";
/** Error codes of a disk growth the plan, quota or spec refuses for good: never retried automatically. */
const PERMANENT_DISK_ERROR_CODES = new Set([
  "spec_not_allowed",
  "plan_limit_exceeded",
  "plan_limit",
  "disk_too_small",
  "disk_too_large",
  "disk_shrink_not_allowed",
  "quota_exceeded",
  "invalid_request",
  "invalid_disk_size",
  "payment_required",
  "forbidden",
]);

/** Sentinel's Boat sizes, translated into InstaBox's machine-spec units. */
export const INSTABOX_SIZE_MAP: Record<string, InstaBoxSizeSpec> = {
  "2cpu-4gb": { vcpus: 2, memMiB: 4096 },
  "4cpu-8gb": { vcpus: 4, memMiB: 8192 },
  "8cpu-16gb": { vcpus: 8, memMiB: 16384 },
  "16cpu-32gb": { vcpus: 16, memMiB: 32768 },
  "32cpu-64gb": { vcpus: 32, memMiB: 65536 },
  // Sentinel's Boat size names at Boat's real specs: `default` (and `medium`) is 4 vCPU / 8 GiB,
  // `large` 8 / 16 and `xlarge` 16 / 32. The two largest names cap at InstaBox's largest spec.
  default: { vcpus: 4, memMiB: 8192 },
  medium: { vcpus: 4, memMiB: 8192 },
  large: { vcpus: 8, memMiB: 16384 },
  xlarge: { vcpus: 16, memMiB: 32768 },
  xxlarge: { vcpus: 32, memMiB: 65536 },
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
  error?: { code?: string; message?: string; retryable?: boolean; retryAfterSeconds?: number } | null;
  machine?: InstaBoxMachine | null;
}

interface InstaBoxMachine {
  id: string;
  name: string;
  state: string;
  desiredState?: string;
  operationId?: string | null;
  spec?: { vcpus?: number; memMiB?: number; persistentDiskGiB?: number; rootDiskGiB?: number };
  runtime?: { ready?: boolean; processesPreserved?: boolean };
  metadata?: Record<string, string>;
  snapshot?: { id?: string };
  createdAt?: string;
  updatedAt?: string;
}

interface InstaBoxSnapshot {
  id: string;
  name: string;
  status: "pending" | "ready" | "failed" | string;
  sizeLocked?: boolean;
  error?: string;
  defaultSpec?: { vcpus?: number; memMiB?: number; persistentDiskGiB?: number; rootDiskGiB?: number };
  createdAt?: string;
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
    readonly retryAfterSeconds: number | undefined,
  ) {
    super(message);
    this.name = "InstaBoxHttpError";
  }
}

class InstaBoxOperationError extends Error {
  constructor(
    message: string,
    readonly operation: InstaBoxOperation,
  ) {
    super(message);
    this.name = "InstaBoxOperationError";
  }
}

interface CachedPrivatePort {
  id?: string;
  url: string;
  token: string;
}

export class InstaBoxProvider implements SandboxProvider {
  readonly name = "instabox";
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set(["pause", "snapshots", "private-preview", "resize-disk"]);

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
  private readonly exposePortFlights = new Map<string, Promise<ExposedEndpoint>>();
  private snapshotCache: { expiresAt: number; names: string[] } | null = null;

  constructor(private readonly opts: InstaBoxProviderOptions) {
    this.baseUrl = validateInstaBoxBaseUrl(opts.baseUrl ?? INSTABOX_DEFAULT_BASE_URL);
    this.templateId = opts.templateId ?? INSTABOX_DEFAULT_TEMPLATE_ID;
    this.portAccess = opts.portAccess ?? "private";
    this.sizeMap = { ...INSTABOX_SIZE_MAP, ...(opts.sizeMap ?? {}) };
    if (
      opts.idleSuspendMinutes !== undefined &&
      (!Number.isInteger(opts.idleSuspendMinutes) || (opts.idleSuspendMinutes !== 0 && (opts.idleSuspendMinutes < 5 || opts.idleSuspendMinutes > 30)))
    ) {
      throw new Error("instabox idleSuspendMinutes must be 0 or a whole number from 5 through 30");
    }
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

  private async sendRequest(method: string, path: string, opts: ApiRequestOptions, accept: string): Promise<Response> {
    const headers: Record<string, string> = {
      "X-API-Key": this.requireApiKey(),
      Accept: accept,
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
    return this.fetchImpl(this.url(path, opts.query), init);
  }

  private async rawRequest(method: string, path: string, opts: ApiRequestOptions = {}): Promise<ApiResponse> {
    const res = await this.sendRequest(method, path, opts, "application/json");
    return { status: res.status, headers: res.headers, text: await res.text() };
  }

  private parseError(status: number, text: string, method: string, path: string, headers?: Headers): InstaBoxHttpError {
    let code: string | undefined;
    let message = text.trim().slice(0, 400);
    let retryable: boolean | undefined;
    let operationId: string | undefined;
    let retryAfterSeconds: number | undefined;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const err = (parsed.error && typeof parsed.error === "object" ? parsed.error : parsed) as Record<string, unknown>;
      if (typeof err.code === "string") code = err.code;
      if (typeof err.message === "string") message = err.message;
      if (typeof err.retryable === "boolean") retryable = err.retryable;
      if (typeof err.operationId === "string") operationId = err.operationId;
      if (typeof err.retryAfterSeconds === "number" && Number.isFinite(err.retryAfterSeconds) && err.retryAfterSeconds > 0) {
        retryAfterSeconds = err.retryAfterSeconds;
      }
    } catch {
      // Non-JSON error body (proxy/edge failure); use the text fallback.
    }
    retryAfterSeconds ??= parseRetryAfterHeader(headers?.get("retry-after") ?? null);
    const where = `${method} ${path}`;
    const suffix = code ? ` [${code}]` : "";
    return new InstaBoxHttpError(
      status,
      code,
      `instabox ${where} failed with ${status}${suffix}: ${message}`,
      retryable,
      operationId,
      retryAfterSeconds,
    );
  }

  private async request<T>(
    method: string,
    path: string,
    opts: ApiRequestOptions & { allowStatuses?: number[] } = {},
  ): Promise<{ status: number; headers: Headers; data: T | null }> {
    const res = await this.rawRequest(method, path, opts);
    const allowed = opts.allowStatuses ?? [];
    if ((res.status < 200 || res.status >= 300) && !allowed.includes(res.status)) {
      throw this.parseError(res.status, res.text, method, path, res.headers);
    }
    if (res.status === 204 || !res.text) return { status: res.status, headers: res.headers, data: null };
    return { status: res.status, headers: res.headers, data: JSON.parse(res.text) as T };
  }

  private async requestBytes(method: string, path: string, opts: ApiRequestOptions = {}): Promise<Uint8Array> {
    const response = await this.sendRequest(method, path, opts, "application/octet-stream");
    if (response.status < 200 || response.status >= 300) {
      throw this.parseError(response.status, await response.text(), method, path, response.headers);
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
      throw new InstaBoxOperationError(`instabox ${what} operation ${op.id} failed: ${code}${op.error?.message ?? "unknown error"}`, op);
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
        await this.sleepImpl(retryDelayMs(err, 250 * (attempt + 1)));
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

  private resolveSnapshot(snapshots: InstaBoxSnapshot[], name: string): InstaBoxSnapshot | undefined {
    const candidates = VERSIONED_SNAPSHOT_SUFFIX.test(name)
      ? snapshots.filter((s) => s.name === name)
      : snapshots.filter((s) => logicalSnapshotName(s.name) === name);
    if (candidates.length === 0) return undefined;
    const ready = candidates.filter((s) => s.status === "ready");
    return latestSnapshot(ready.length > 0 ? ready : candidates);
  }

  private async waitSnapshotSourceState(id: string, signal?: AbortSignal): Promise<InstaBoxMachine> {
    const deadline = Date.now() + this.machineReadyTimeoutMs;
    for (;;) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const m = await this.getMachine(id, { signal });
      if (!m) throw new Error(`instabox machine not found: ${id}`);
      if (this.machineReady(m) || m.state === "stopped" || m.state === "suspended") return m;
      if (m.state === "error" || m.state === "deleted" || m.state === "deleting") {
        throw new Error(`instabox machine ${id} is ${m.state}; cannot snapshot it`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for instabox machine ${id} to become snapshotable (last state ${m.state})`);
      }
      await this.sleepImpl(this.pollIntervalMs);
    }
  }

  /** Align Sentinel's stable `/home/user` paths with InstaBox's persistent login home (`/data/home`). */
  private async prepareHomeUser(id: string): Promise<void> {
    const inner = [
      "set -e",
      "mkdir -p /data/home /home",
      'if [ -L /home/user ]; then [ "$(readlink /home/user)" = "/data/home" ]',
      "elif [ -e /home/user ]; then " +
        'if [ -d /home/user ] && [ -z "$(ls -A /home/user)" ]; then rmdir /home/user; ' +
        'else echo "/home/user exists and is not the /data/home symlink" >&2; exit 1; fi',
      "fi",
      "[ -e /home/user ] || ln -s /data/home /home/user",
      '[ "$(readlink -f /home/user)" = "/data/home" ]',
    ].join("; ");
    const script = `sudo -n bash -c ${shellQuote(inner)} && test -w /home/user`;
    const r = await this.rawExec(id, script, 60);
    if (r.exitCode !== 0) {
      throw new Error(`instabox home alignment failed (exit ${r.exitCode}): ${(r.stderr.trim() || r.stdout.trim()).slice(-600)}`);
    }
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
    const machineName = normalizeInstaBoxMachineName(opts.name);
    let snapshot: InstaBoxSnapshot | undefined;
    if (opts.fromSnapshot) {
      snapshot = this.resolveSnapshot(await this.listSnapshotObjects(), opts.fromSnapshot);
      if (!snapshot) throw new Error(`instabox snapshot not found: ${opts.fromSnapshot}`);
      if (snapshot.status !== "ready") {
        throw new Error(`instabox snapshot ${opts.fromSnapshot} is ${snapshot.status}, not ready`);
      }
    }

    const spec = this.resolveSize(opts.size);
    const metadata: Record<string, string> = {
      ...(opts.labels ?? {}),
      [SIZE_METADATA_KEY]: opts.size,
      [SIZE_LOCKED_METADATA_KEY]: snapshot?.sizeLocked === true ? "1" : "0",
    };
    const body: Record<string, unknown> = {
      name: machineName,
      // `environment` is a Boat-environment concept; providers without environments ignore it.
      metadata,
    };
    if (snapshot) body.snapshotId = snapshot.id;
    else body.templateId = this.templateId;

    // A size-locked snapshot is restored at its source machine's spec: size fields on the create are
    // rejected, so omit them there. A restore at another spec is resized below, before first use.
    if (!snapshot?.sizeLocked) {
      body.vcpus = spec.vcpus;
      body.memMiB = spec.memMiB;
    }
    if (this.idleSuspendMinutes !== undefined) {
      body.autoSuspendAfterSeconds = Math.round(this.idleSuspendMinutes * 60);
    }

    let res: { status: number; headers: Headers; data: InstaBoxOperation | null };
    try {
      res = await this.requestIdempotent<InstaBoxOperation>("POST", "/machines", {
        body,
        timeoutMs: 30_000,
      });
    } catch (err) {
      throw withSpecNotAllowedHint(err);
    }
    const operation = res.data;
    if (!operation?.id) throw new Error("instabox create returned no operation");
    let machineId = operation.machineId ?? undefined;
    try {
      const done = await this.waitOperation(operation, this.operationTimeoutMs, "create");
      machineId = done.machineId ?? machineId;
      const id = machineId;
      if (!id) throw new Error(`instabox create operation ${operation.id} succeeded without a machineId`);
      const restored = await this.waitForMachineReady(id, this.machineReadyTimeoutMs, "become ready");
      if (snapshot?.sizeLocked === true && (restored.spec?.vcpus !== spec.vcpus || restored.spec?.memMiB !== spec.memMiB)) {
        await this.resizeSizeLockedRestore(id, opts.size, spec, restored.spec);
      }
      await this.prepareHomeUser(id);
      return id;
    } catch (err) {
      if (err instanceof InstaBoxOperationError) machineId = err.operation.machineId ?? machineId;
      // The caller never learns this id, so nothing else would clean the machine up promptly.
      if (machineId) await this.delete(machineId).catch(() => {});
      throw withSpecNotAllowedHint(err);
    }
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

  /**
   * `discardMemory` stops instead of suspending: a resize discards memory anyway, so writing the
   * RAM image first only delays it. A machine already suspended drops its image the same way.
   */
  async pause(id: string, opts?: { signal?: AbortSignal; discardMemory?: boolean }): Promise<void> {
    const m = await this.getMachine(id, opts);
    if (!m) throw new Error(`instabox machine not found: ${id}`);
    if (m.state === "stopped") return;
    if (m.state === "suspended") {
      if (opts?.discardMemory) await this.stopMachine(id, { discardMemory: true }, opts.signal);
      return;
    }
    if (m.state === "suspending" || m.state === "stopping") {
      const deadline = Date.now() + this.machineReadyTimeoutMs;
      for (;;) {
        if (opts?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const now = await this.getMachine(id, opts);
        if (!now) throw new Error(`instabox machine not found: ${id}`);
        if (now.state === "suspended" && opts?.discardMemory) return this.pause(id, opts);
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
    if (opts?.discardMemory) {
      await this.stopMachine(id, {}, opts.signal);
      return;
    }
    const op = await this.lifecyclePost(id, "suspend", {}, this.operationTimeoutMs, opts?.signal);
    await this.waitOperation(op, this.operationTimeoutMs, `suspend ${id}`, opts?.signal);
  }

  private async stopMachine(id: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    const op = await this.lifecyclePost(id, "stop", body, this.operationTimeoutMs, signal);
    await this.waitOperation(op, this.operationTimeoutMs, `stop ${id}`, signal);
  }

  /**
   * `sizeLocked` only fixes the spec a snapshot restore is created with: a stopped machine starts at
   * any spec, so every machine can be resized. A spec the plan refuses fails at start instead
   * (`startStoppedMachine` boots the machine at its current spec then).
   */
  async canResize(id: string, targetSize: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      this.resolveSize(targetSize);
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const m = await this.getMachine(id);
    if (!m) return { ok: false, reason: "machine not found" };
    if (m.state === "deleted" || m.state === "deleting" || m.state === "error") return { ok: false, reason: `machine is ${m.state}` };
    return { ok: true };
  }

  private isUpgradeSpec(current: { vcpus?: number; memMiB?: number }, spec: InstaBoxSizeSpec): boolean {
    const vcpus = current.vcpus ?? 0;
    const memMiB = current.memMiB ?? 0;
    return spec.vcpus >= vcpus && spec.memMiB >= memMiB && (spec.vcpus > vcpus || spec.memMiB > memMiB);
  }

  /**
   * Whether `m` still runs the spec it inherited from a size-locked snapshot: such a restore is created
   * at the snapshot's spec, whatever size it was asked for. False once the machine was resized since
   * (its spec no longer matches the snapshot's `defaultSpec`). When the source snapshot can no longer
   * be read, an inherited spec is assumed, so a routine start never changes it.
   */
  private async keepsSizeLockedSpec(m: InstaBoxMachine): Promise<boolean> {
    const recorded = m.metadata?.[SIZE_LOCKED_METADATA_KEY];
    if (recorded === "0") return false;
    const snapshotId = m.snapshot?.id;
    if (!snapshotId) return recorded === "1";
    let snapshot: InstaBoxSnapshot | null;
    try {
      snapshot = (await this.request<InstaBoxSnapshot>("GET", `/snapshots/${encodeURIComponent(snapshotId)}`)).data;
    } catch {
      return true;
    }
    if (recorded !== "1" && snapshot?.sizeLocked !== true) return false;
    const inherited = snapshot?.defaultSpec;
    if (!inherited?.vcpus || !inherited.memMiB) return true;
    return inherited.vcpus === m.spec?.vcpus && inherited.memMiB === m.spec?.memMiB;
  }

  /**
   * Normal wakes pass the size the machine was created with; auto-upsize is the caller that changes
   * it. Only an explicit upgrade may discard suspended memory: a routine wake resumes the memory image
   * as-is, even when a size-locked restore runs another spec than its recorded size.
   */
  private shouldResizeSuspended(m: InstaBoxMachine, size: string, spec: InstaBoxSizeSpec): boolean {
    const currentSpec = m.spec ?? {};
    if (currentSpec.vcpus === spec.vcpus && currentSpec.memMiB === spec.memMiB) return false;
    if (!this.isUpgradeSpec(currentSpec, spec)) return false;
    const originalSize = m.metadata?.[SIZE_METADATA_KEY];
    return originalSize ? originalSize !== size : true;
  }

  /**
   * Whether a cold start sends `spec`. It does on an explicit resize (another size than the create-time
   * one) or an upgrade. A routine start of a size-locked restore keeps the spec it inherited from its
   * snapshot; one resized since gets its recorded size back.
   */
  private async shouldResizeStopped(m: InstaBoxMachine, size: string, spec: InstaBoxSizeSpec): Promise<boolean> {
    const currentSpec = m.spec ?? {};
    if (currentSpec.vcpus === spec.vcpus && currentSpec.memMiB === spec.memMiB) return false;
    const originalSize = m.metadata?.[SIZE_METADATA_KEY];
    if ((originalSize && originalSize !== size) || this.isUpgradeSpec(currentSpec, spec)) return true;
    return !(await this.keepsSizeLockedSpec(m));
  }

  private async startStoppedMachine(
    id: string,
    startBody: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const op = await this.lifecyclePost(id, "start", startBody, this.operationTimeoutMs, signal);
      await this.waitOperation(op, this.operationTimeoutMs, `start ${id}`, signal);
    } catch (err) {
      if (Object.keys(startBody).length === 0 || !isSpecNotAllowedError(err)) throw err;
      // A size the plan rejects must never wedge the VM stopped. Boot it at its current spec, then
      // rethrow so the Hub rolls back its requested size instead of retrying failed resizes on wake.
      const fallback = await this.lifecyclePost(id, "start", {}, this.operationTimeoutMs, signal);
      await this.waitOperation(fallback, this.operationTimeoutMs, `start ${id} at its current size`, signal);
      await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `start ${id}`, signal);
      throw withSpecNotAllowedHint(err);
    }
    await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `start ${id}`, signal);
  }

  /**
   * A size-locked restore comes up at its snapshot's spec whatever size was asked for. Before first use,
   * stop it once and start it at the requested spec, so chats and project bakes get their configured
   * size. A spec the plan refuses keeps the restore at the snapshot's spec (`startStoppedMachine` boots
   * it there): the chat still starts, as it did before restores were resized.
   */
  private async resizeSizeLockedRestore(
    id: string,
    size: string,
    spec: InstaBoxSizeSpec,
    current: InstaBoxMachine["spec"],
  ): Promise<void> {
    await this.pause(id, { discardMemory: true });
    try {
      await this.startStoppedMachine(id, { vcpus: spec.vcpus, memMiB: spec.memMiB });
    } catch (err) {
      if (!isSpecNotAllowedError(err)) throw err;
      console.warn(
        `[instabox] ${id}: size "${size}" (${spec.vcpus} vCPU / ${spec.memMiB} MiB) was refused; ` +
          `keeping the snapshot's ${current?.vcpus ?? "?"} vCPU / ${current?.memMiB ?? "?"} MiB.${specNotAllowedHint()}`,
      );
    }
  }

  async resume(id: string, size: string, opts?: { signal?: AbortSignal }): Promise<ResumeResult> {
    const m = await this.getMachine(id, opts);
    if (!m || m.state === "deleted" || m.state === "deleting" || m.state === "error") return "data_expired";
    const spec = this.resolveSize(size);

    if (m.state === "running") {
      if (!this.machineReady(m)) await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `resume ${id}`, opts?.signal);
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
      if (this.shouldResizeSuspended(m, size, spec)) {
        // Only an explicit upgrade may discard memory. The resize needs a stopped machine; disk state remains.
        await this.stopMachine(id, { discardMemory: true }, opts?.signal);
      } else {
        // A normal wake must preserve the suspended memory image even when the recorded logical size
        // differs from the machine's actual spec.
        const op = await this.lifecyclePost(id, "resume", {}, this.operationTimeoutMs, opts?.signal);
        await this.waitOperation(op, this.operationTimeoutMs, `resume ${id}`, opts?.signal);
        await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `resume ${id}`, opts?.signal);
        return "resumed";
      }
    }

    const latest = await this.getMachine(id, opts);
    if (!latest || latest.state === "deleted" || latest.state === "deleting" || latest.state === "error") return "data_expired";
    if (latest.state === "suspended") return this.resume(id, size, opts);
    if (latest.state !== "stopped") {
      await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `resume ${id}`, opts?.signal);
      return "resumed";
    }
    const startBody: Record<string, unknown> = {};
    if (await this.shouldResizeStopped(latest, size, spec)) {
      startBody.vcpus = spec.vcpus;
      startBody.memMiB = spec.memMiB;
    }
    await this.startStoppedMachine(id, startBody, opts?.signal);
    return "resumed";
  }

  /**
   * Grows the machine's persistent disk (`/data`) to `targetDiskGiB` with `PATCH /v1/machines/{id}`
   * (`{ persistentDiskGiB }`). InstaBox applies it online, without a restart, where the host can; a
   * `409 grow_needs_stop` asks for the stop/patch/start fallback (`needsStop`), left to the caller.
   * Never shrinks: a disk already at least that large is a no-op. Plan, quota and spec refusals are
   * `permanent`; anything else (5xx, timeouts) is a transient failure. Refusals are results, not throws.
   * After an online growth of a running machine the guest's ext4 is checked (and grown when the
   * guest agent did not), so `/data` shows the new size at once.
   */
  async resizeDisk(id: string, targetDiskGiB: number, opts?: { signal?: AbortSignal }): Promise<ResizeDiskResult> {
    if (!Number.isInteger(targetDiskGiB) || targetDiskGiB < 1 || targetDiskGiB > MAX_PERSISTENT_DISK_GIB) {
      return {
        ok: false,
        permanent: true,
        reason: `instabox persistentDiskGiB must be a whole number from 1 through ${MAX_PERSISTENT_DISK_GIB}, got ${targetDiskGiB}`,
      };
    }
    try {
      const current = await this.getMachine(id, opts);
      if (!current || current.state === "deleted" || current.state === "deleting") {
        return { ok: false, permanent: true, reason: `instabox machine ${id} ${current ? `is ${current.state}` : "not found"}` };
      }
      const previousDiskGiB = diskGiBOf(current);
      if (previousDiskGiB !== null && previousDiskGiB >= targetDiskGiB) {
        // Already that large: only make sure the guest sees it (a growth the guest agent did not apply)
        if (current.state === "running") await this.ensureGuestFilesystemGrown(id, opts?.signal);
        return { ok: true, previousDiskGiB, diskGiB: previousDiskGiB };
      }

      const path = `/machines/${encodeURIComponent(id)}`;
      const patch = () =>
        this.requestIdempotent<InstaBoxOperation | InstaBoxMachine>("PATCH", path, {
          body: { persistentDiskGiB: targetDiskGiB },
          timeoutMs: 30_000,
          signal: opts?.signal,
        });
      let res: { status: number; headers: Headers; data: InstaBoxOperation | InstaBoxMachine | null };
      try {
        res = await patch();
      } catch (err) {
        // Another lifecycle operation holds the machine: wait for it once, then patch again
        if (!(err instanceof InstaBoxHttpError) || err.status !== 409 || err.code !== "operation_conflict" || !err.operationId) throw err;
        await this.waitOperation({ id: err.operationId, state: "queued" }, this.operationTimeoutMs, `conflicting resize-disk of ${id}`, opts?.signal);
        res = await patch();
      }

      let reported: number | null = null;
      let machine: InstaBoxMachine | null = null;
      const data = res.data;
      if (data && (res.status === 202 || isOperationShape(data))) {
        const done = await this.waitOperation(data as InstaBoxOperation, this.operationTimeoutMs, "resize-disk", opts?.signal);
        machine = done.machine ?? null;
      } else if (data && !isOperationShape(data)) {
        machine = data as InstaBoxMachine;
      }
      reported = machine ? diskGiBOf(machine) : null;
      if (reported === null || !machine?.state) {
        machine = (await this.getMachine(id, opts)) ?? machine;
        reported = machine ? (diskGiBOf(machine) ?? reported) : reported;
      }
      const diskGiB = reported ?? targetDiskGiB;
      if (diskGiB < targetDiskGiB) {
        return {
          ok: false,
          permanent: false,
          reason: `instabox machine ${id} still reports persistentDiskGiB ${diskGiB} after growing it to ${targetDiskGiB}`,
        };
      }
      if (machine?.state === "running") await this.ensureGuestFilesystemGrown(id, opts?.signal);
      return { ok: true, previousDiskGiB, diskGiB };
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      return classifyDiskResizeError(err);
    }
  }

  /**
   * Best effort, never throws: when the block device behind `/data` is larger than its mounted ext4
   * filesystem (by more than ext4's own overhead), grows the filesystem online with `resize2fs`.
   * InstaBox's guest agent normally does this itself; this covers images where it does not.
   */
  private async ensureGuestFilesystemGrown(id: string, signal?: AbortSignal): Promise<string> {
    let outcome: string;
    try {
      const r = await this.rawExec(id, guestFilesystemGrowScript(PERSISTENT_DISK_MOUNT), 120, signal);
      outcome = /^fs:\S+/m.exec(r.stdout)?.[0] ?? `fs:unknown(exit ${r.exitCode})`;
    } catch (err) {
      outcome = `fs:check-failed(${err instanceof Error ? err.message : String(err)})`;
    }
    if (outcome === "fs:expanded") console.log(`[instabox] ${id}: grew the ${PERSISTENT_DISK_MOUNT} filesystem to its new disk size`);
    else if (!outcome.startsWith("fs:ok") && !outcome.startsWith("fs:skip")) {
      console.warn(`[instabox] ${id}: ${PERSISTENT_DISK_MOUNT} filesystem check after the disk growth: ${outcome.slice(0, 300)}`);
    }
    return outcome;
  }

  /**
   * `diskOnly` stops the machine first (discarding its memory), so restores boot fresh instead of
   * resuming the source's processes. Meant for throwaway VMs.
   */
  async saveSnapshot(id: string, name: string, opts?: { signal?: AbortSignal; diskOnly?: boolean }): Promise<void> {
    validateInstaBoxSnapshotName(name);
    let source = await this.waitSnapshotSourceState(id, opts?.signal);
    if (opts?.diskOnly && source.state !== "stopped") {
      await this.pause(id, { signal: opts.signal, discardMemory: true });
      source = await this.waitSnapshotSourceState(id, opts.signal);
      if (source.state !== "stopped") throw new Error(`instabox machine ${id} is ${source.state}, not stopped, for a disk-only snapshot`);
    }
    let restoreSuspended = false;
    if (source.state === "suspended") {
      // The API documents snapshots of running or stopped machines, not paused ones. Resume with
      // memory intact, take a live snapshot, then put the machine back to sleep.
      const op = await this.lifecyclePost(id, "resume", {}, this.operationTimeoutMs, opts?.signal);
      await this.waitOperation(op, this.operationTimeoutMs, `resume ${id} for snapshot`, opts?.signal);
      await this.waitForMachineReady(id, this.machineReadyTimeoutMs, `resume ${id} for snapshot`, opts?.signal);
      restoreSuspended = true;
    }

    try {
      // InstaBox snapshot names are immutable and unique. Build the replacement under a versioned
      // name first; the previously good logical snapshot is deleted only after the new one is ready.
      const existing = await this.listSnapshotObjects(opts);
      const versionedName = `${name}--${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
      const res = await this.requestIdempotent<InstaBoxSnapshot>("POST", `/machines/${encodeURIComponent(id)}/snapshots`, {
        body: { name: versionedName },
        timeoutMs: 60_000,
        signal: opts?.signal,
      });
      const snap = res.data;
      if (!snap?.id) throw new Error("instabox snapshot create returned no snapshot");
      const ready = await this.waitSnapshotReady(snap.id, this.snapshotTimeoutMs, opts?.signal);
      this.invalidateSnapshotCache();
      if (ready.name !== versionedName) throw new Error(`instabox snapshot name mismatch: wanted ${versionedName}, got ${ready.name}`);

      const stale = existing.filter((s) => s.id !== snap.id && logicalSnapshotName(s.name) === name);
      for (const old of stale) {
        await this.requestIdempotent("DELETE", `/snapshots/${encodeURIComponent(old.id)}`, {
          headers: {
            "X-Confirm-Delete": old.id,
          },
          allowStatuses: [404],
          signal: opts?.signal,
        });
      }
      this.invalidateSnapshotCache();
    } finally {
      if (restoreSuspended) {
        const op = await this.lifecyclePost(id, "suspend", {}, this.operationTimeoutMs).catch(() => null);
        if (op) await this.waitOperation(op, this.operationTimeoutMs, `re-suspend ${id}`).catch(() => {});
      }
    }
  }

  async listSnapshots(): Promise<string[]> {
    if (this.snapshotCache && this.snapshotCache.expiresAt > Date.now()) return [...this.snapshotCache.names];
    const snapshots = await this.listSnapshotObjects();
    const logical = new Set<string>();
    for (const snap of snapshots) {
      if (snap.status === "ready") logical.add(logicalSnapshotName(snap.name));
    }
    const names = [...logical].sort();
    this.snapshotCache = { expiresAt: Date.now() + 60_000, names };
    return [...names];
  }

  async exposePort(id: string, port: number, opts?: { visibility?: "private" | "public" }): Promise<ExposedEndpoint> {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(`instabox public ports must be integers in [1024, 65535], got ${port}`);
    }
    const access = opts?.visibility ?? this.portAccess;
    const flightKey = `${id}:${port}:${access}`;
    const existing = this.exposePortFlights.get(flightKey);
    if (existing) return existing;
    const flight = this.doExposePort(id, port, access);
    this.exposePortFlights.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      if (this.exposePortFlights.get(flightKey) === flight) this.exposePortFlights.delete(flightKey);
    }
  }

  private async doExposePort(id: string, port: number, access: "private" | "public"): Promise<ExposedEndpoint> {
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

    const gate = (token: string): ExposedEndpoint => ({
      url,
      headers: { Cookie: `${INSTABOX_PORT_COOKIE}=${token}` },
    });
    const cached = this.privatePortTokens.get(cacheKey);
    if (first.token) {
      this.privatePortTokens.set(cacheKey, { id: first.id, url, token: first.token });
      return gate(first.token);
    }
    if (cached?.url === url && (!first.id || !cached.id || cached.id === first.id)) {
      return gate(cached.token);
    }

    // InstaBox only reveals a private port token at creation or rotation. On a cold process
    // (or after access changed), rotate once and cache the replacement token.
    const rotated = (await publish(true)).data;
    if (!rotated?.token) throw new Error(`instabox private port ${port} on ${id} did not return a rotated token`);
    const rotatedUrl = (rotated.url || first.url).replace(/\/+$/, "");
    this.privatePortTokens.set(cacheKey, { id: rotated.id, url: rotatedUrl, token: rotated.token });
    return {
      url: rotatedUrl,
      headers: { Cookie: `${INSTABOX_PORT_COOKIE}=${rotated.token}` },
    };
  }

  // -------------------------------------------------------------- Exec

  private async rawExec(id: string, script: string, timeoutSecs: number, signal?: AbortSignal): Promise<ExecResult> {
    const timeoutSeconds = Math.max(1, Math.min(MAX_DIRECT_EXEC_TIMEOUT_SECS, Math.ceil(timeoutSecs)));
    const path = `/machines/${encodeURIComponent(id)}/exec`;
    const res = await this.request<{
      stdout?: string;
      stderr?: string;
      exitCode?: number | null;
      timedOut?: boolean;
      truncated?: boolean;
      error?: unknown;
      status?: number;
    }>("POST", path, {
      body: { cmd: script, timeoutSeconds },
      headers: { "X-Instabox-Exec-Keepalive": "1" },
      timeoutMs: (timeoutSeconds + 30) * 1000,
      signal,
    });
    const data = res.data;
    if (data?.error !== undefined) {
      throw this.parseError(typeof data.status === "number" ? data.status : 500, JSON.stringify({ error: data.error }), "POST", path, res.headers);
    }
    const notes: string[] = [];
    if (data?.timedOut === true) notes.push(`[instabox] command timed out after ${timeoutSeconds}s`);
    if (data?.truncated === true) notes.push("[instabox] stdout or stderr exceeded InstaBox's 1 MiB response cap and was truncated");
    let stderr = data?.stderr ?? "";
    if (notes.length > 0) stderr = `${stderr}${stderr.endsWith("\n") || !stderr ? "" : "\n"}${notes.join("\n")}`;
    return {
      exitCode: data?.exitCode ?? null,
      stdout: data?.stdout ?? "",
      stderr,
      ...(data?.timedOut !== undefined ? { timedOut: data.timedOut } : {}),
      ...(data?.truncated !== undefined ? { truncated: data.truncated } : {}),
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
    let killPromise: Promise<void> | null = null;
    const kill = async () => {
      await this.rawExec(
        id,
        `pid="$(cat ${dir}/pid 2>/dev/null)"; [ -n "$pid" ] && kill -TERM -- "-$pid" 2>/dev/null || true`,
        30,
      ).catch(() => {});
    };
    const startKill = () => {
      killPromise ??= kill();
      return killPromise;
    };
    const onAbort = () => {
      void startKill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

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
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        let probe: ExecResult;
        try {
          probe = await this.rawExec(id, `cat ${dir}/rc 2>/dev/null || true`, 30, signal);
        } catch (err) {
          if (signal?.aborted) throw err;
          if (!isTransientExecPollError(err) || Date.now() >= deadline) throw err;
          await this.sleepWithAbort(retryDelayMs(err, pollMs), signal);
          continue;
        }
        const rcText = probe.stdout.trim();
        if (probe.exitCode === 0 && /^\d+$/.test(rcText)) {
          const stdout = (await this.rawExec(id, `tail -c 1048576 ${dir}/stdout 2>/dev/null || true`, 60, signal)).stdout;
          const stderr = (await this.rawExec(id, `tail -c 65536 ${dir}/stderr 2>/dev/null || true`, 60, signal)).stdout;
          return { exitCode: Number(rcText), stdout, stderr };
        }
        if (Date.now() >= deadline) {
          await startKill();
          const stderr = (await this.rawExec(id, `tail -c 4096 ${dir}/stderr 2>/dev/null || true`, 30).catch(() => ({ stdout: "" }))).stdout;
          return { exitCode: null, stdout: "", stderr: `${stderr}\n[instabox] command timed out after ${timeoutSecs}s` };
        }
        await this.sleepWithAbort(pollMs, signal);
      }
    } catch (err) {
      // Once launch has been attempted, abandoning the exec must not leave a remote process running
      // while its workdir is removed. The pid file may not exist yet; in that case the kill is a no-op.
      await startKill();
      if (signal?.aborted) {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        throw new DOMException("Aborted", "AbortError");
      }
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // Never remove the workdir before a best-effort remote process-group kill has finished.
      if (killPromise) await killPromise;
      await this.rawExec(id, `rm -rf ${dir}`, 30).catch(() => {});
    }
  }

  /** Sleep that observes aborts even when the poll interval implementation itself cannot be cancelled. */
  private sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) return this.sleepImpl(ms);
    if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal.removeEventListener("abort", onAbort);
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onAbort = () => finish(() => reject(new DOMException("Aborted", "AbortError")));
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(this.sleepImpl(ms)).then(
        () => finish(resolve),
        (err) => finish(() => reject(err)),
      );
    });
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
    const resolved = this.resolveRemotePath(remotePath);
    let bytes: Uint8Array;
    try {
      bytes = await this.requestBytes("GET", `/machines/${encodeURIComponent(id)}/files/content`, {
        query: { path: resolved },
        timeoutMs: Math.max(30_000, timeoutSecs * 1000),
        signal: opts?.signal,
      });
    } catch (err) {
      // Some InstaBox file backends only serve the guest home (or do not follow symlinks leaving it,
      // exactly the shape of tmpfs-backed credentials). Copy through a short-lived 0600 file inside
      // the home, download that, then shred it. Command output carries no file bytes.
      if (!(err instanceof InstaBoxHttpError) || ![400, 403, 404].includes(err.status)) throw err;
      bytes = await this.downloadThroughHomeStaging(id, resolved, timeoutSecs, opts);
    }
    mkdirSync(dirname(localPath), { recursive: true });
    writeFileSync(localPath, bytes, { mode: 0o600 });
  }

  private async downloadThroughHomeStaging(
    id: string,
    resolvedRemotePath: string,
    timeoutSecs: number,
    opts?: { signal?: AbortSignal },
  ): Promise<Uint8Array> {
    const staged = `${SANDBOX_HOME}/.t3s-download-${randomUUID()}`;
    const copyScript = [
      "umask 077",
      `src=${shellQuote(resolvedRemotePath)}`,
      `dst=${shellQuote(staged)}`,
      'cp "$src" "$dst" 2>/dev/null',
      'chmod 600 "$dst" 2>/dev/null',
    ].join("\n");
    const cleanupScript = `{ shred -u ${shellQuote(staged)} 2>/dev/null || rm -f ${shellQuote(staged)} 2>/dev/null || true; }`;
    try {
      const copied = await this.exec(id, copyScript, Math.min(60, Math.max(5, timeoutSecs)), opts);
      if (copied.exitCode !== 0) throw new Error("copy to home staging failed");
      return await this.requestBytes("GET", `/machines/${encodeURIComponent(id)}/files/content`, {
        query: { path: staged },
        timeoutMs: Math.max(30_000, timeoutSecs * 1000),
        signal: opts?.signal,
      });
    } finally {
      await this.exec(id, cleanupScript, 30).catch(() => {});
    }
  }
}

function validateInstaBoxBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`instabox baseUrl must be a valid URL, got ${JSON.stringify(raw)}`);
  }
  const localDev = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !localDev) {
    throw new Error("instabox baseUrl must use https:// (http:// is allowed only for localhost/127.0.0.1)");
  }
  return trimmed;
}

function normalizeInstaBoxMachineName(name: string): string {
  const normalized = name.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(normalized)) {
    throw new Error(`instabox sandbox name "${name}" is invalid: use 1-63 lowercase letters, digits or '-', starting with a letter or digit`);
  }
  return normalized;
}

function validateInstaBoxSnapshotName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || /^(sn|im)_/.test(name)) {
    throw new Error(`instabox snapshot name "${name}" is invalid: use 1-128 letters, digits, '.', '_' or '-', starting with a letter or digit`);
  }
  if (name.length > 113) {
    throw new Error(`instabox snapshot name "${name}" is too long for atomic versioned replacement (maximum 113 characters)`);
  }
}

const VERSIONED_SNAPSHOT_SUFFIX = /--(\d+|[0-9a-z]{7,9}-[0-9a-f]{4})$/;

function logicalSnapshotName(name: string): string {
  const m = VERSIONED_SNAPSHOT_SUFFIX.exec(name);
  return m && m.index > 0 ? name.slice(0, m.index) : name;
}

function snapshotVersion(name: string): string {
  const m = VERSIONED_SNAPSHOT_SUFFIX.exec(name);
  return m && m.index > 0 ? m[1]! : "";
}

function snapshotRevision(version: string): number | null {
  const first = version.split("-")[0] ?? "";
  if (/^\d+$/.test(first)) return Number(first);
  // This provider's generated revisions are millisecond base36 timestamps followed by random hex.
  if (/^[0-9a-z]{7,9}$/.test(first) && /\d/.test(first)) {
    const n = Number.parseInt(first, 36);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function compareSnapshots(a: InstaBoxSnapshot, b: InstaBoxSnapshot): number {
  const at = Date.parse(a.createdAt ?? "");
  const bt = Date.parse(b.createdAt ?? "");
  const aHas = Number.isFinite(at);
  const bHas = Number.isFinite(bt);
  if (aHas && bHas && at !== bt) return at - bt;
  if (aHas !== bHas) return aHas ? 1 : -1;
  const av = snapshotVersion(a.name);
  const bv = snapshotVersion(b.name);
  const ar = snapshotRevision(av);
  const br = snapshotRevision(bv);
  if (ar !== null && br !== null && ar !== br) return ar - br;
  if ((ar !== null) !== (br !== null)) return ar !== null ? 1 : -1;
  if (av !== bv) return av < bv ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function latestSnapshot(snapshots: InstaBoxSnapshot[]): InstaBoxSnapshot | undefined {
  let latest: InstaBoxSnapshot | undefined;
  for (const snap of snapshots) {
    if (!latest || compareSnapshots(latest, snap) < 0) latest = snap;
  }
  return latest;
}

function parseRetryAfterHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(1, Math.ceil((date - Date.now()) / 1000));
  return undefined;
}

function retryDelayMs(err: unknown, fallbackMs: number): number {
  if (err instanceof InstaBoxHttpError && (err.status === 429 || err.status === 503) && err.retryAfterSeconds) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(1, Math.ceil(err.retryAfterSeconds * 1000)));
  }
  return fallbackMs;
}

/** `spec.persistentDiskGiB` of a machine, when it reports a positive whole size. */
function diskGiBOf(m: InstaBoxMachine): number | null {
  const value = m.spec?.persistentDiskGiB;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** An operation body (`id` + an operation state), as opposed to a machine (which has `name`/`spec`). */
function isOperationShape(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  return (
    typeof d.id === "string" &&
    typeof d.state === "string" &&
    ["queued", "running", "succeeded", "failed"].includes(d.state) &&
    !("spec" in d) &&
    !("name" in d)
  );
}

/** A failed disk growth as a `ResizeDiskResult`: stop needed, refused for good, or transient. */
function classifyDiskResizeError(err: unknown): ResizeDiskResult {
  const reason = (err instanceof Error ? err.message : String(err)).slice(0, 600);
  const code =
    err instanceof InstaBoxHttpError ? err.code : err instanceof InstaBoxOperationError ? (err.operation.error?.code ?? undefined) : undefined;
  if (code === "grow_needs_stop" || (!code && /\bgrow_needs_stop\b/.test(reason))) return { ok: false, needsStop: true, reason };
  if (code && PERMANENT_DISK_ERROR_CODES.has(code)) return { ok: false, permanent: true, reason };
  if (err instanceof InstaBoxHttpError) {
    if ([400, 402, 403, 404, 422].includes(err.status)) return { ok: false, permanent: true, reason };
    if (err.status === 401) return { ok: false, permanent: false, reason };
  }
  if (err instanceof InstaBoxOperationError && err.operation.error?.retryable === false) return { ok: false, permanent: true, reason };
  return { ok: false, permanent: false, reason };
}

/**
 * Guest script for `ensureGuestFilesystemGrown`. Prints one `fs:<outcome>` line and always exits 0.
 * Grows only ext2/3/4 on a whole block device, only when the device is larger than the filesystem
 * by more than max(512 MiB, 5 %) (more than ext4's inode tables and journal take).
 */
function guestFilesystemGrowScript(mount: string): string {
  return [
    `mnt=${shellQuote(mount)}`,
    'dev="$(findmnt -n -o SOURCE --target "$mnt" 2>/dev/null || awk -v m="$mnt" \'$2 == m { print $1; exit }\' /proc/mounts)"',
    'fstype="$(findmnt -n -o FSTYPE --target "$mnt" 2>/dev/null || awk -v m="$mnt" \'$2 == m { print $3; exit }\' /proc/mounts)"',
    'if [ -z "$dev" ] || [ ! -b "$dev" ]; then echo "fs:skip:no-block-device"; exit 0; fi',
    'case "$fstype" in ext2|ext3|ext4) ;; *) echo "fs:skip:fstype-${fstype:-unknown}"; exit 0;; esac',
    'dev_bytes="$(sudo -n blockdev --getsize64 "$dev" 2>/dev/null || blockdev --getsize64 "$dev" 2>/dev/null)"',
    'if [ -z "$dev_bytes" ]; then name="$(basename "$(readlink -f "$dev")")"; sectors="$(cat "/sys/class/block/$name/size" 2>/dev/null)"; [ -n "$sectors" ] && dev_bytes=$((sectors * 512)); fi',
    'fs_bytes="$(df -B1 --output=size "$mnt" 2>/dev/null | tail -n 1 | tr -d \' \')"',
    'case "$dev_bytes$fs_bytes" in ""|*[!0-9]*) echo "fs:skip:unknown-sizes"; exit 0;; esac',
    "gap=$((dev_bytes - fs_bytes))",
    "min_gap=$((512 * 1024 * 1024))",
    "pct_gap=$((dev_bytes / 20))",
    'if [ "$pct_gap" -gt "$min_gap" ]; then min_gap=$pct_gap; fi',
    'if [ "$gap" -le "$min_gap" ]; then echo "fs:ok:already-expanded"; exit 0; fi',
    'if ! command -v resize2fs >/dev/null 2>&1 && [ ! -x /sbin/resize2fs ] && [ ! -x /usr/sbin/resize2fs ]; then echo "fs:skip:no-resize2fs"; exit 0; fi',
    'r2fs="$(command -v resize2fs 2>/dev/null || { [ -x /usr/sbin/resize2fs ] && echo /usr/sbin/resize2fs; } || echo /sbin/resize2fs)"',
    'out="$(sudo -n "$r2fs" "$dev" 2>&1)"; rc=$?',
    'if [ "$rc" -eq 0 ]; then case "$out" in *"Nothing to do"*) echo "fs:ok:nothing-to-do";; *) echo "fs:expanded";; esac; exit 0; fi',
    'case "$out" in *"Nothing to do"*) echo "fs:ok:nothing-to-do"; exit 0;; esac',
    'printf "fs:failed:%s\\n" "$(printf "%s" "$out" | tr "\\n" " " | cut -c1-240)"',
    "exit 0",
  ].join("\n");
}

function specNotAllowedHint(): string {
  return " InstaBox rejected the requested machine spec. The free plan supports only 4 vCPU / 8192 MiB; upgrade the workspace or adjust provider.sizeMap.";
}

function withSpecNotAllowedHint(err: unknown): unknown {
  if (!isSpecNotAllowedError(err) || !(err instanceof Error)) return err;
  return new Error(`${err.message}${specNotAllowedHint()}`);
}

function isSpecNotAllowedError(err: unknown): boolean {
  if (err instanceof InstaBoxHttpError) {
    return (err.status === 400 || err.status === 403) && err.code === "spec_not_allowed";
  }
  if (err instanceof InstaBoxOperationError) {
    return err.operation.error?.code === "spec_not_allowed";
  }
  return err instanceof Error && err.message.includes("spec_not_allowed");
}

function isTransientExecPollError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (err instanceof DOMException && err.name === "TimeoutError") return true;
  return err instanceof InstaBoxHttpError && (err.status === 429 || err.status === 502 || err.status === 503 || err.status === 504);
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

import {
  hasCapability,
  isLiveSandboxState,
  type CommandOptions,
  type CreateSandboxOptions,
  type ExecResult,
  type ExposedEndpoint,
  type ProviderCapability,
  type ResizeDiskResult,
  type ResumeResult,
  type SandboxInfo,
  type SandboxListing,
  type SandboxPool,
  type SandboxProvider,
  type SandboxTraits,
} from "./types.ts";

export const POOL_STRATEGIES = ["priority-fill", "round-robin"] as const;
export type PoolStrategy = (typeof POOL_STRATEGIES)[number];

/** `burst` takes what the matching backends cannot, `fallback` what the burst ones cannot either. */
export const POOL_ROLES = ["primary", "subagent", "burst", "fallback"] as const;
export type PoolRole = (typeof POOL_ROLES)[number];

/** Create label naming the role a sandbox is for (`primary` when unset). */
export const POOL_ROLE_LABEL = "t3.role";

/** No underscore, so the first `__` of a pooled ID always ends the backend ID. */
export const POOL_BACKEND_ID_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const ID_SEPARATOR = "__";

/** States besides the live ones that already take up a backend's capacity. */
const BOOTING_STATES: readonly string[] = ["creating", "provisioning", "starting", "restoring"];
/** How long a sandbox created here counts as active while its backend does not list it yet. */
const RECENT_CREATE_MS = 120_000;
/** A backend that does not answer a listing in this time counts as unreachable. */
const DEFAULT_LIST_TIMEOUT_MS = 30_000;

export interface PoolBackend {
  id: string;
  provider: SandboxProvider;
  maxActive?: number;
  enabled?: boolean;
  roles?: readonly PoolRole[];
  /** Preview access this backend always uses, whatever the caller asks for. */
  portVisibility?: "private" | "public";
  /** Overrides `boat.sleepAfterSecs` for its sandboxes (0: never sleep on idle). */
  sleepAfterSecs?: number;
}

export interface PoolProviderOptions {
  backends: PoolBackend[];
  strategy?: PoolStrategy;
  cooldownSecs?: number;
  listTimeoutMs?: number;
}

interface BackendState extends PoolBackend {
  cooldownUntil: number;
  lastError: string;
  /** Creates in progress: they hold a place under `maxActive` before the backend lists them. */
  creating: Set<CreateSandboxOptions>;
  /** Raw IDs created here lately -> when. */
  recent: Map<string, number>;
}

export function pooledId(backendId: string, rawId: string): string {
  return `${backendId}${ID_SEPARATOR}${rawId}`;
}

/** Splits `<backendId>__<rawId>`; null when `id` does not have that shape. */
export function parsePooledId(id: string): { backendId: string; rawId: string } | null {
  const at = id.indexOf(ID_SEPARATOR);
  if (at < 0) return null;
  const backendId = id.slice(0, at);
  const rawId = id.slice(at + ID_SEPARATOR.length);
  return rawId && POOL_BACKEND_ID_RE.test(backendId) ? { backendId, rawId } : null;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 300);
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000}s`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Spreads the sandboxes of one environment over several ordered backends. `create` picks a backend
 * and moves on to the next when one is full or fails; everything else goes to the backend named in
 * the sandbox's ID, `<backendId>__<rawId>`.
 */
export class PoolProvider implements SandboxProvider {
  readonly name = "pool";
  readonly pool: SandboxPool = {
    traitsOf: (id) => this.traitsOf(id),
    listWithCoverage: () => this.listWithCoverage(),
    bootedWithoutSnapshot: (id) => this.withoutSnapshot.has(id),
    rawIdOf: (id) => parsePooledId(id)?.rawId,
    snapshotBackendIds: () => this.enabled().filter(canSnapshot).map((b) => b.id),
    listBackendSnapshots: async (backendId) => {
      const backend = this.snapshotBackend(backendId);
      // A bake decides what to build from on this list: one from before another bake would mislead it
      invalidateSnapshots(backend.provider);
      return this.listBackendSnapshots(backend);
    },
  };
  readonly download?: SandboxProvider["download"];

  private readonly backends: BackendState[];
  private readonly strategy: PoolStrategy;
  private readonly cooldownMs: number;
  private readonly listTimeoutMs: number;
  /** Round-robin: index of the backend whose turn is next. */
  private nextTurn = 0;
  private readonly withoutSnapshot = new Set<string>();

  constructor(opts: PoolProviderOptions) {
    this.backends = opts.backends.map((b) => ({ ...b, cooldownUntil: 0, lastError: "", creating: new Set(), recent: new Map() }));
    this.strategy = opts.strategy ?? "priority-fill";
    this.cooldownMs = (opts.cooldownSecs ?? 60) * 1000;
    this.listTimeoutMs = opts.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
    if (this.backends.some((b) => b.provider.download)) {
      this.download = async (id, remotePath, localPath, timeoutSecs) => {
        const { backend, rawId } = this.route(id);
        if (!backend.provider.download) throw this.unsupported(backend, "file download");
        return backend.provider.download(rawId, remotePath, localPath, timeoutSecs);
      };
    }
  }

  /** What at least one enabled backend can do; `pool.traitsOf` answers for one sandbox. */
  get capabilities(): ReadonlySet<ProviderCapability> {
    // Read every time: boat-api and sandbox-sdk backends learn theirs at runtime
    return new Set(this.enabled().flatMap((b) => [...b.provider.capabilities]));
  }

  get appliesSizeOnResume(): boolean {
    return this.enabled().some((b) => b.provider.appliesSizeOnResume === true);
  }

  private enabled(): BackendState[] {
    return this.backends.filter((b) => b.enabled !== false);
  }

  /** The backend a bake named. Throws, saying why, when it cannot take one. */
  private snapshotBackend(backendId: string): BackendState {
    const backend = this.backends.find((b) => b.id === backendId);
    if (!backend) {
      throw new Error(`Unknown pool backend "${backendId}" (configured: ${this.backends.map((b) => b.id).join(", ")})`);
    }
    if (backend.enabled === false) throw new Error(`Pool backend "${backendId}" is disabled`);
    if (!canSnapshot(backend)) throw this.unsupported(backend, "snapshots");
    return backend;
  }

  // ---------------------------------------------------------- Scheduling

  async create(opts: CreateSandboxOptions): Promise<string> {
    const role = opts.labels?.[POOL_ROLE_LABEL]?.trim() || "primary";
    const reasons: string[] = [];
    let cause: unknown;
    const only = opts.forBakeBackend === undefined ? null : this.snapshotBackend(opts.forBakeBackend);
    for (const tier of only ? [[only]] : opts.forBake ? [this.enabled()] : this.tiersFor(role)) {
      const untried = new Set(tier);
      while (untried.size > 0) {
        const backend = this.takeNext(untried, isBake(opts) ? "priority-fill" : this.strategy);
        try {
          const refusal = await this.reserve(backend, opts);
          if (refusal) {
            reasons.push(`${backend.id}: ${refusal}`);
            continue;
          }
          return await this.createOn(backend, opts);
        } catch (err) {
          cause = err;
          const reason = errorText(err);
          reasons.push(`${backend.id}: ${reason}`);
          backend.lastError = reason;
          backend.cooldownUntil = Date.now() + this.cooldownMs;
          const skipped = this.cooldownMs > 0 ? `; skipping it for ${this.cooldownMs / 1000}s` : "";
          console.warn(`[pool] backend "${backend.id}" (${backend.provider.name}) could not create ${opts.name}${skipped}: ${reason}`);
        } finally {
          backend.creating.delete(opts);
        }
      }
    }
    if (only) throw new Error(`Pool backend could not create ${opts.name}: ${reasons.join("; ")}`, { cause });
    if (reasons.length === 0) throw new Error(`No pool backend accepts role "${role}"`);
    throw new Error(`No pool backend could create ${opts.name}: ${reasons.join("; ")}`, { cause });
  }

  /** Backends for `role` in the order they are tried: the matching ones, then burst, then fallback. */
  private tiersFor(role: string): BackendState[][] {
    const accepts = (b: BackendState, r: string) => b.roles?.some((own) => own === r) === true;
    const tiers: BackendState[][] = [[], [], []];
    for (const b of this.enabled()) {
      if (!b.roles || accepts(b, role)) tiers[0].push(b);
      else if (accepts(b, "burst")) tiers[1].push(b);
      else if (accepts(b, "fallback")) tiers[2].push(b);
    }
    return tiers;
  }

  /** Removes the backend whose turn it is from `untried`. Synchronous, so parallel creates take different turns. */
  private takeNext(untried: Set<BackendState>, strategy: PoolStrategy): BackendState {
    const start = strategy === "round-robin" ? this.nextTurn : 0;
    const order = [...this.backends.slice(start), ...this.backends.slice(0, start)];
    const backend = order.find((b) => untried.has(b))!;
    untried.delete(backend);
    if (strategy === "round-robin") this.nextTurn = (this.backends.indexOf(backend) + 1) % this.backends.length;
    return backend;
  }

  /** Holds a place on `backend`, or says why it cannot take the sandbox. Throws when it is unreachable. */
  private async reserve(backend: BackendState, opts: CreateSandboxOptions): Promise<string | null> {
    if (isBake(opts) && !hasCapability(backend.provider, "snapshots")) return "does not support snapshots";
    // A cooldown sends creates elsewhere; a bake for this very backend has nowhere else to go
    const waitMs = opts.forBakeBackend === undefined ? backend.cooldownUntil - Date.now() : 0;
    if (waitMs > 0) return `skipped for another ${Math.ceil(waitMs / 1000)}s after: ${backend.lastError}`;
    if (isBake(opts)) {
      // A project snapshot built without the base one would miss what only base bakes install
      if (opts.fromSnapshot !== undefined && !(await this.hasSnapshot(backend, opts.fromSnapshot))) {
        return `has no snapshot "${opts.fromSnapshot}"`;
      }
    } else if (backend.maxActive !== undefined) {
      const listed = await this.listBackend(backend);
      // No await from here on: parallel creates must see each other's place
      const active = this.activeCount(backend, listed);
      if (active >= backend.maxActive) return `full (${active}/${backend.maxActive} active)`;
    }
    backend.creating.add(opts);
    return null;
  }

  private activeCount(backend: BackendState, listed: SandboxInfo[]): number {
    const now = Date.now();
    for (const [id, at] of backend.recent) if (now - at > RECENT_CREATE_MS) backend.recent.delete(id);
    const creatingNames = new Set([...backend.creating].map((c) => c.name));
    const active = new Set(backend.recent.keys());
    for (const sb of listed) {
      active.delete(sb.id);
      // Still being created here: counted once, by its reservation
      if (sb.name !== undefined && creatingNames.has(sb.name)) continue;
      if (isLiveSandboxState(sb.state) || BOOTING_STATES.includes(sb.state)) active.add(sb.id);
    }
    return active.size + backend.creating.size;
  }

  private async createOn(backend: BackendState, opts: CreateSandboxOptions): Promise<string> {
    const { forBake: _forBake, forBakeBackend: _forBakeBackend, ...rest } = opts;
    const hasSnapshot = opts.fromSnapshot !== undefined && (await this.hasSnapshot(backend, opts.fromSnapshot));
    const rawId = await backend.provider.create({ ...rest, fromSnapshot: hasSnapshot ? opts.fromSnapshot : undefined });
    const id = pooledId(backend.id, rawId);
    // In one step, so a parallel create never counts this sandbox twice
    backend.recent.set(rawId, Date.now());
    backend.creating.delete(opts);
    backend.cooldownUntil = 0;
    if (opts.fromSnapshot !== undefined && !hasSnapshot) {
      this.withoutSnapshot.add(id);
      console.warn(`[pool] backend "${backend.id}" has no snapshot "${opts.fromSnapshot}"; ${id} boots from its base image`);
    }
    return id;
  }

  private async hasSnapshot(backend: BackendState, name: string): Promise<boolean> {
    if (!hasCapability(backend.provider, "snapshots") || !backend.provider.listSnapshots) return false;
    if ((await this.listBackendSnapshots(backend)).includes(name)) return true;
    // It may have been baked after the backend cached its list
    if (!invalidateSnapshots(backend.provider)) return false;
    return (await this.listBackendSnapshots(backend)).includes(name);
  }

  // ------------------------------------------------------------- Listing

  private listBackend(backend: BackendState): Promise<SandboxInfo[]> {
    return withTimeout(backend.provider.list(), this.listTimeoutMs, "list");
  }

  private listBackendSnapshots(backend: BackendState): Promise<string[]> {
    return withTimeout(backend.provider.listSnapshots!(), this.listTimeoutMs, "listSnapshots");
  }

  /** Sandboxes of every backend that answered. Callers that act on missing ones need `pool.listWithCoverage`. */
  async list(): Promise<SandboxInfo[]> {
    return (await this.listWithCoverage()).sandboxes;
  }

  private async listWithCoverage(): Promise<SandboxListing> {
    const backends = this.enabled();
    const results = await Promise.allSettled(backends.map((b) => this.listBackend(b)));
    const reached = new Set<string>();
    const failures: string[] = [];
    /** Same sandbox ID and name -> its pooled IDs: more than one means two backends manage one account. */
    const views = new Map<string, string[]>();
    const all: SandboxInfo[] = [];
    results.forEach((result, i) => {
      const backend = backends[i];
      if (result.status === "rejected") {
        failures.push(`${backend.id}: ${errorText(result.reason)}`);
        return;
      }
      reached.add(backend.id);
      for (const sb of result.value) {
        const id = pooledId(backend.id, sb.id);
        all.push({ ...sb, id });
        if (sb.name) {
          const key = `${sb.id}\0${sb.name}`;
          views.set(key, [...(views.get(key) ?? []), id]);
        }
      }
    });
    if (reached.size === 0) throw new Error(`No pool backend could list its sandboxes: ${failures.join("; ")}`);
    for (const failure of failures) console.warn(`[pool] could not list backend ${failure}; its sandboxes are left as they are`);

    // Hidden and not covered: as an unknown copy, the reaper would delete the VM a chat is using
    const ambiguous = new Set([...views.values()].filter((ids) => ids.length > 1).flat());
    if (ambiguous.size > 0) {
      console.warn(`[pool] backends share an account, so these sandboxes are not managed: ${[...ambiguous].join(", ")}`);
    }
    return {
      sandboxes: all.filter((sb) => !ambiguous.has(sb.id)),
      covers: (id) => {
        const parsed = parsePooledId(id);
        return parsed !== null && reached.has(parsed.backendId) && !ambiguous.has(id);
      },
    };
  }

  /** Snapshot names found on any enabled backend; `create` checks the one it picks. */
  async listSnapshots(): Promise<string[]> {
    const backends = this.enabled().filter((b) => hasCapability(b.provider, "snapshots") && b.provider.listSnapshots);
    const results = await Promise.allSettled(backends.map((b) => this.listBackendSnapshots(b)));
    const names = new Set<string>();
    results.forEach((result, i) => {
      if (result.status === "fulfilled") for (const name of result.value) names.add(name);
      else console.warn(`[pool] could not list the snapshots of backend "${backends[i].id}": ${errorText(result.reason)}`);
    });
    return [...names];
  }

  invalidateSnapshotCache(): void {
    for (const b of this.backends) invalidateSnapshots(b.provider);
  }

  // ------------------------------------------------------------- Routing

  private route(id: string): { backend: BackendState; rawId: string } {
    const parsed = parsePooledId(id);
    if (!parsed) {
      throw new Error(`Sandbox "${id}" does not belong to this pool: expected an ID like "<backendId>${ID_SEPARATOR}<sandboxId>"`);
    }
    // Disabled backends still serve the sandboxes they have
    const backend = this.backends.find((b) => b.id === parsed.backendId);
    if (!backend) {
      throw new Error(
        `Unknown pool backend "${parsed.backendId}" of sandbox "${id}" (configured: ${this.backends.map((b) => b.id).join(", ")})`,
      );
    }
    return { backend, rawId: parsed.rawId };
  }

  private unsupported(backend: BackendState, what: string): Error {
    return new Error(`Pool backend "${backend.id}" (${backend.provider.name}) does not support ${what}`);
  }

  private traitsOf(id: string): SandboxTraits | undefined {
    const parsed = parsePooledId(id);
    const backend = this.backends.find((b) => b.id === parsed?.backendId);
    if (!backend) return undefined;
    const { provider, sleepAfterSecs } = backend;
    return {
      name: provider.name,
      capabilities: provider.capabilities,
      appliesSizeOnResume: provider.appliesSizeOnResume === true,
      canDownload: typeof provider.download === "function",
      ...(sleepAfterSecs !== undefined ? { sleepAfterSecs } : {}),
    };
  }

  async info(id: string): Promise<SandboxInfo> {
    const { backend, rawId } = this.route(id);
    return { ...(await backend.provider.info(rawId)), id };
  }

  async delete(id: string): Promise<void> {
    const { backend, rawId } = this.route(id);
    await backend.provider.delete(rawId);
    backend.recent.delete(rawId);
    this.withoutSnapshot.delete(id);
  }

  async exposePort(id: string, port: number, opts?: { visibility?: "private" | "public" }): Promise<ExposedEndpoint> {
    const { backend, rawId } = this.route(id);
    return backend.provider.exposePort(rawId, port, backend.portVisibility ? { visibility: backend.portVisibility } : opts);
  }

  async exec(id: string, script: string, timeoutSecs?: number, opts?: CommandOptions): Promise<ExecResult> {
    const { backend, rawId } = this.route(id);
    return backend.provider.exec(rawId, script, timeoutSecs, opts);
  }

  async execOk(id: string, script: string, timeoutSecs?: number, opts?: CommandOptions): Promise<string> {
    const { backend, rawId } = this.route(id);
    return backend.provider.execOk(rawId, script, timeoutSecs, opts);
  }

  async upload(id: string, localPath: string, remotePath: string, opts?: CommandOptions): Promise<void> {
    const { backend, rawId } = this.route(id);
    return backend.provider.upload(rawId, localPath, remotePath, opts);
  }

  async pause(id: string, opts?: { signal?: AbortSignal; discardMemory?: boolean }): Promise<void> {
    const { backend, rawId } = this.route(id);
    if (!hasCapability(backend.provider, "pause") || !backend.provider.pause) throw this.unsupported(backend, "pause");
    await backend.provider.pause(rawId, opts);
    backend.recent.delete(rawId);
  }

  async resume(id: string, size: string): Promise<ResumeResult> {
    const { backend, rawId } = this.route(id);
    if (!hasCapability(backend.provider, "pause") || !backend.provider.resume) throw this.unsupported(backend, "resume");
    return backend.provider.resume(rawId, size);
  }

  async canResize(id: string, targetSize: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const { backend, rawId } = this.route(id);
    if (!hasCapability(backend.provider, "pause") || !backend.provider.resume) {
      return { ok: false, reason: this.unsupported(backend, "pause/resume").message };
    }
    return (await backend.provider.canResize?.(rawId, targetSize)) ?? { ok: true };
  }

  async resizeDisk(id: string, targetDiskGiB: number, opts?: { signal?: AbortSignal }): Promise<ResizeDiskResult> {
    const { backend, rawId } = this.route(id);
    if (!hasCapability(backend.provider, "resize-disk") || !backend.provider.resizeDisk) {
      return { ok: false, permanent: true, reason: this.unsupported(backend, "growing disks").message };
    }
    return backend.provider.resizeDisk(rawId, targetDiskGiB, opts);
  }

  async saveSnapshot(id: string, name: string, opts?: { signal?: AbortSignal; diskOnly?: boolean }): Promise<void> {
    const { backend, rawId } = this.route(id);
    if (!hasCapability(backend.provider, "snapshots") || !backend.provider.saveSnapshot) throw this.unsupported(backend, "snapshots");
    return backend.provider.saveSnapshot(rawId, name, opts);
  }

  /** Disabled backends too: they still serve the sandboxes they have. Every backend is asked before the first await. */
  async dispose(): Promise<void> {
    const results = await Promise.allSettled(this.backends.map(async (backend) => await backend.provider.dispose?.()));
    results.forEach((result, i) => {
      if (result.status === "rejected") console.warn(`[pool] could not shut down backend "${this.backends[i].id}": ${errorText(result.reason)}`);
    });
  }
}

function isBake(opts: CreateSandboxOptions): boolean {
  return opts.forBake === true || opts.forBakeBackend !== undefined;
}

function canSnapshot({ provider }: PoolBackend): boolean {
  return hasCapability(provider, "snapshots") && !!provider.saveSnapshot && !!provider.listSnapshots;
}

/** Drops a provider's cached snapshot list; false when it keeps none. */
function invalidateSnapshots(provider: SandboxProvider): boolean {
  const cached = provider as { invalidateSnapshotCache?: () => void };
  if (typeof cached.invalidateSnapshotCache !== "function") return false;
  cached.invalidateSnapshotCache();
  return true;
}

export type ProviderCapability = "pause" | "snapshots" | "private-preview" | "resize-disk";

export interface SandboxInfo {
  id: string;
  name?: string;
  state: string;
  stoppedAt?: string | null;
}

/** Sandbox states that mean the VM is up: Boat reports `running`, or `idle` when nothing in it is busy. */
export const LIVE_SANDBOX_STATES: readonly string[] = ["running", "idle"];

/** True when a provider state means the VM is up and usable (`running` or `idle`). */
export function isLiveSandboxState(state: string | undefined): boolean {
  return state !== undefined && LIVE_SANDBOX_STATES.includes(state);
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** True when the provider timed the command out server-side. */
  timedOut?: boolean;
  /** True when the provider capped stdout or stderr before returning it. */
  truncated?: boolean;
}

export type ResumeResult = "resumed" | "data_expired";

/** The provider refused the resume request itself (as opposed to failing after accepting it). */
export class ResumeRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeRejectedError";
  }
}

export interface ExposedEndpoint {
  /** Base HTTPS/HTTP URL (no trailing slash) reaching the exposed sandbox port. */
  url: string;
  /** Optional provider gate headers (e.g. Boat/Sandboxer Cookie, Upstash Bearer) sent on every upstream HTTP & WS request. */
  headers?: Record<string, string>;
  /** Optional ISO-8601 expiry timestamp if the provider issues short-lived preview URLs/cookies. */
  expiresAt?: string;
}

/**
 * Outcome of growing a sandbox's persistent disk (`SandboxProvider.resizeDisk`). Never thrown for
 * provider refusals: callers branch on it instead.
 * - `ok`: the disk is at least `diskGiB` (`previousDiskGiB` null when the provider did not report it).
 * - `needsStop`: the provider can only apply the growth while the machine is stopped.
 * - `permanent`: refused for good (plan or quota limit, invalid size); retrying will not help.
 */
export type ResizeDiskResult =
  | { ok: true; previousDiskGiB: number | null; diskGiB: number }
  | { ok: false; needsStop: true; reason: string }
  | { ok: false; needsStop?: false; permanent: boolean; reason: string };

export interface CommandOptions {
  signal?: AbortSignal;
}

export interface CreateSandboxOptions {
  name: string;
  size: string;
  fromSnapshot?: string;
  /** Optional named Boat environment for a brand-new sandbox; providers without environments ignore it. */
  environment?: string;
  labels?: Record<string, string>;
  /**
   * Only read by providers with a `pool`: this sandbox is about to be saved as a snapshot, so it must go to a
   * backend that supports them and has `fromSnapshot`, whatever its role or `maxActive`.
   */
  forBake?: boolean;
  /** Only read by providers with a `pool`: like `forBake`, but on this backend ID or not at all. */
  forBakeBackend?: string;
}

/** What the backend behind one sandbox can do. */
export interface SandboxTraits {
  name: string;
  capabilities: ReadonlySet<ProviderCapability>;
  appliesSizeOnResume: boolean;
  canDownload: boolean;
  /** Set when its pool backend overrides `boat.sleepAfterSecs`. */
  sleepAfterSecs?: number;
}

/** One listing of a provider's sandboxes, and how far it can be trusted about the ones it lacks. */
export interface SandboxListing {
  sandboxes: SandboxInfo[];
  /** False when this listing could not see `id`'s backend, so its absence does not mean the sandbox is gone. */
  covers(id: string): boolean;
}

/** What Sentinel needs to know beyond `SandboxProvider` when one provider spans several backends. */
export interface SandboxPool {
  /** The traits of `id`'s own backend; undefined when no configured backend owns it. */
  traitsOf(id: string): SandboxTraits | undefined;
  listWithCoverage(): Promise<SandboxListing>;
  /** True when `create` was asked for a snapshot its chosen backend does not have, and booted without it. */
  bootedWithoutSnapshot(id: string): boolean;
  /** The backend's own ID for `id`: how state saved before the pool was configured names the same sandbox. */
  rawIdOf(id: string): string | undefined;
  /** IDs of the enabled backends that can save and list snapshots, in configured order. */
  snapshotBackendIds(): string[];
  /** Snapshot names on one backend, read anew. Rejects when it is unknown, disabled, unreachable or has no snapshots. */
  listBackendSnapshots(backendId: string): Promise<string[]>;
}

/**
 * Provider-agnostic sandbox contract (inspired by `@opencoredev/sandbox-sdk`).
 *
 * Implement this interface to plug any cloud VM / microVM / container platform
 * (Boat, E2B, Daytona, Docker, Freestyle, boxd, Upstash Box, Railway, etc.) into
 * `t3-sentinel` without changing Hub, Proxy, Lifecycle, or Klav orchestration.
 *
 * Capability-gated methods (`pause`/`resume`, `saveSnapshot`/`listSnapshots`) are
 * optional and declared in `capabilities` so Sentinel degrades gracefully on providers
 * that do not support snapshots or pause/resume.
 */
export interface SandboxProvider {
  readonly name: string;
  readonly capabilities: ReadonlySet<ProviderCapability>;
  /** True when `resume(id, size)` applies `size` to the sandbox instead of ignoring it. */
  readonly appliesSizeOnResume?: boolean;
  /** Set only by providers that spread sandboxes over several backends; read it through the helpers below. */
  readonly pool?: SandboxPool;

  create(opts: CreateSandboxOptions): Promise<string>;
  info(id: string): Promise<SandboxInfo>;
  list(): Promise<SandboxInfo[]>;
  delete(id: string): Promise<void>;

  exposePort(
    id: string,
    port: number,
    opts?: { visibility?: "private" | "public" },
  ): Promise<ExposedEndpoint>;

  /** `opts.signal` stops waiting on the command; providers that can also stop it remotely or locally do so. */
  exec(id: string, script: string, timeoutSecs?: number, opts?: CommandOptions): Promise<ExecResult>;
  execOk(id: string, script: string, timeoutSecs?: number, opts?: CommandOptions): Promise<string>;
  upload(id: string, localPath: string, remotePath: string, opts?: CommandOptions): Promise<void>;
  /**
   * Copies one file out of the sandbox by file transfer, never through command output (which
   * providers such as Boat keep in their command history). Optional: providers without a
   * transfer that keeps contents out of logs leave it undefined, and callers must degrade.
   */
  download?(id: string, remotePath: string, localPath: string, timeoutSecs?: number): Promise<void>;

  /**
   * Present when `capabilities.has("pause")`. `discardMemory`: the caller will discard the VM's
   * memory anyway (a resize), so providers that keep it on pause may stop instead.
   */
  pause?(id: string, opts?: { signal?: AbortSignal; discardMemory?: boolean }): Promise<void>;
  /** Present when `capabilities.has("pause")`. */
  resume?(id: string, size: string): Promise<ResumeResult>;
  /** Whether `resume(id, targetSize)` can apply `targetSize`; checked before an upsize pauses the VM. Absent: assumed yes. */
  canResize?(id: string, targetSize: string): Promise<{ ok: true } | { ok: false; reason: string }>;

  /**
   * Present when `capabilities.has("resize-disk")`: grows the persistent disk to `targetDiskGiB`
   * (never shrinks it; a disk already that large is a no-op), online when the provider can.
   */
  resizeDisk?(id: string, targetDiskGiB: number, opts?: { signal?: AbortSignal }): Promise<ResizeDiskResult>;

  /**
   * Present when `capabilities.has("snapshots")`. `diskOnly`: the source VM may be stopped first so the
   * snapshot carries no memory image (providers that lock a memory snapshot's size can then resize restores).
   */
  saveSnapshot?(id: string, name: string, opts?: { signal?: AbortSignal; diskOnly?: boolean }): Promise<void>;
  /** Present when `capabilities.has("snapshots")`. */
  listSnapshots?(): Promise<string[]>;

  /** Ends host-side helpers of this process (e.g. SSH tunnels) when Sentinel stops. Sandboxes keep running. */
  dispose?(): void | Promise<void>;
}

export function hasCapability(provider: Pick<SandboxProvider, "capabilities">, cap: ProviderCapability): boolean {
  return provider.capabilities.has(cap);
}

/** What `id`'s backend can do. Single-backend providers answer the same for every sandbox. */
export function sandboxTraits(provider: SandboxProvider, id: string): SandboxTraits {
  return (
    provider.pool?.traitsOf(id) ?? {
      name: provider.name,
      capabilities: provider.capabilities,
      appliesSizeOnResume: provider.appliesSizeOnResume === true,
      canDownload: typeof provider.download === "function",
    }
  );
}

/** Lists sandboxes for callers that act on the missing ones. A single-backend listing is complete or throws. */
export async function listSandboxes(provider: SandboxProvider): Promise<SandboxListing> {
  if (provider.pool) return provider.pool.listWithCoverage();
  return { sandboxes: await provider.list(), covers: () => true };
}

/**
 * Legacy BoatClient shape preserved for backwards compatibility with existing callers and tests.
 */
export interface LegacyBoatClient {
  create(name: string, size: string, fromSnapshot?: string): Promise<string>;
  info(id: string): Promise<SandboxInfo>;
  list(): Promise<SandboxInfo[]>;
  resume(id: string, size: string): Promise<ResumeResult>;
  stop(id: string): Promise<void>;
  delete(id: string): Promise<void>;
  saveSnapshot(id: string, name: string): Promise<void>;
  namedSnapshots(): Promise<string[]>;
  hostPublic(id: string, port: number): Promise<string>;
  exec(id: string, script: string, timeoutSecs?: number, opts?: CommandOptions): Promise<ExecResult>;
  execOk(id: string, script: string, timeoutSecs?: number, opts?: CommandOptions): Promise<string>;
  upload(id: string, localPath: string, remotePath: string, opts?: CommandOptions): Promise<void>;
  download?(id: string, remotePath: string, localPath: string, timeoutSecs?: number): Promise<void>;
}

export function isSandboxProvider(value: SandboxProvider | LegacyBoatClient): value is SandboxProvider {
  return "capabilities" in value && "exposePort" in value;
}

/** Adapt a legacy `BoatClient` mock/implementation into a full `SandboxProvider`. */
export function asSandboxProvider(client: SandboxProvider | LegacyBoatClient): SandboxProvider {
  if (isSandboxProvider(client)) return client;
  return {
    name: "boat-legacy",
    capabilities: new Set<ProviderCapability>(["pause", "snapshots"]),
    appliesSizeOnResume: true,
    create: (opts) => client.create(opts.name, opts.size, opts.fromSnapshot),
    info: (id) => client.info(id),
    list: () => client.list(),
    delete: (id) => client.delete(id),
    exposePort: async (id, port) => ({ url: await client.hostPublic(id, port) }),
    exec: (id, script, timeoutSecs, opts) => client.exec(id, script, timeoutSecs, opts),
    execOk: (id, script, timeoutSecs, opts) => client.execOk(id, script, timeoutSecs, opts),
    upload: (id, localPath, remotePath, opts) => client.upload(id, localPath, remotePath, opts),
    ...(typeof client.download === "function"
      ? {
          download: (id: string, remotePath: string, localPath: string, timeoutSecs?: number) =>
            client.download!(id, remotePath, localPath, timeoutSecs),
        }
      : {}),
    pause: (id) => client.stop(id),
    resume: (id, size) => client.resume(id, size),
    saveSnapshot: (id, name) => client.saveSnapshot(id, name),
    listSnapshots: () => client.namedSnapshots(),
  };
}

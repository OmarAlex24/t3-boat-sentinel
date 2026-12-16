/**
 * Provider status and provider setup across the Hub's chat VMs.
 *
 * Every chat VM runs its own T3 server and reports its own provider list, but the app sees one
 * environment with one list. These helpers keep that list from flapping between VMs, and keep
 * provider sign-in (which restarts the provider on the VM that runs it) away from running chats.
 */

import { compareT3Versions } from "./t3-release.ts";

/** Shell thread statuses (`OrchestrationV2ShellThreadStatus`) whose run still holds its provider session. */
export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/**
 * Setup RPCs that continue a flow already started on one VM (`flowId` / `operationId` live there).
 * They follow the client's sticky VM even when a chat on it is now running.
 */
export const FLOW_CONTINUATION_COMMANDS: ReadonlySet<string> = new Set([
  "provider.auth.respond",
  "provider.auth.complete",
  "provider.auth.cancel",
  "provider.install.cancel",
]);

interface ProviderEntry {
  instanceId?: unknown;
  enabled?: unknown;
  installed?: unknown;
  version?: unknown;
  status?: unknown;
  auth?: { status?: unknown; action?: unknown } | null;
  models?: unknown;
  supportedRuntimeModes?: unknown;
}

/** Fields that describe the provider CLI a VM runs; they change together with its `version`. */
const PROVIDER_VERSION_FIELDS = ["version", "versionAdvisory", "compatibilityAdvisory"] as const;

/** A provider CLI's `x.y.z[-pre]` version from the forms CLIs print (`0.178.0`, `v2.1.348`, `codex-cli 0.178.0`). */
export function providerCliVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?(?=$|[\s(,;])/.exec(value.trim());
  return match ? match[1] : null;
}

/** Orders provider CLI versions like semver; 0 unless both parse, so an unknown version never wins. */
export function compareProviderVersions(a: unknown, b: unknown): number {
  const av = providerCliVersion(a);
  const bv = providerCliVersion(b);
  return av && bv ? compareT3Versions(av, bv) : 0;
}

function entryOf(raw: unknown): (ProviderEntry & { instanceId: string }) | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as ProviderEntry;
  return typeof p.instanceId === "string" ? (p as ProviderEntry & { instanceId: string }) : null;
}

function modelCount(p: ProviderEntry): number {
  return Array.isArray(p.models) ? p.models.length : 0;
}

function isCustomModel(raw: unknown): boolean {
  return Boolean(raw && typeof raw === "object" && (raw as { isCustom?: unknown }).isCustom === true);
}

function modelSlug(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const slug = (raw as { slug?: unknown }).slug;
  return typeof slug === "string" && slug ? slug : undefined;
}

/**
 * Catalog probes own only stock models. User-defined models (`isCustom: true`) are runtime state of
 * the live provider entry, so they survive every catalog refresh unless a stock model uses the slug.
 */
function mergeCatalogModels(catalogModels: unknown[], liveModels: unknown): unknown[] {
  const stockCatalogModels = catalogModels.filter((model) => !isCustomModel(model));
  const catalogSlugs = new Set(stockCatalogModels.map(modelSlug).filter((slug): slug is string => typeof slug === "string"));
  const merged = [...stockCatalogModels];
  if (Array.isArray(liveModels)) {
    for (const model of liveModels) {
      if (!isCustomModel(model)) continue;
      const slug = modelSlug(model);
      if (slug === undefined || !catalogSlugs.has(slug)) merged.push(model);
    }
  }
  return merged;
}

/** The T3 server version stamped on a harvested ServerConfig, when it carries one. */
export function serverConfigT3Version(serverConfig: Record<string, unknown> | null | undefined): string | null {
  const environment = serverConfig?.environment;
  if (!environment || typeof environment !== "object" || Array.isArray(environment)) return null;
  const version = (environment as { serverVersion?: unknown }).serverVersion;
  return typeof version === "string" && version.trim() ? version : null;
}

/**
 * Merges catalog metadata from a newer provider list into live provider reports.
 *
 * `liveProviders` owns runtime state (`auth`, `status`, `enabled`, `installed`, `message`,
 * `usageLimits`, ...). `catalogProviders` may only replace catalog metadata (`models`,
 * `supportedRuntimeModes`, `displayName`) and, with `appendMissing`, contribute instances the live
 * list does not have. Nothing else is copied, so an unauthenticated bake or an older VM cannot sign
 * a provider out or otherwise overwrite live state.
 */
export function mergeProviderCatalogMetadata(
  liveProviders: unknown[],
  catalogProviders: unknown[],
  opts: { appendMissing?: boolean } = {},
): unknown[] {
  const catalogById = new Map<string, Record<string, unknown>>();
  for (const raw of catalogProviders) {
    const entry = entryOf(raw);
    if (entry) catalogById.set(entry.instanceId, raw as Record<string, unknown>);
  }

  let changed = false;
  const merged = liveProviders.map((raw) => {
    const entry = entryOf(raw);
    if (!entry) return raw;
    const catalog = catalogById.get(entry.instanceId);
    if (!catalog) return raw;
    const live = raw as Record<string, unknown>;
    let next: Record<string, unknown> | null = null;
    const copy = (key: "models" | "displayName" | "supportedRuntimeModes", value: unknown) => {
      if (JSON.stringify(live[key]) === JSON.stringify(value)) return;
      next ??= { ...live };
      next[key] = value;
    };
    if (Array.isArray(catalog.models) && catalog.models.some((model) => !isCustomModel(model))) {
      const models = mergeCatalogModels(catalog.models, live.models);
      if (models.length > 0) {
        copy("models", models);
        if (typeof catalog.displayName === "string") copy("displayName", catalog.displayName);
        if (Array.isArray(catalog.supportedRuntimeModes)) copy("supportedRuntimeModes", catalog.supportedRuntimeModes);
      }
    }
    if (!next) return raw;
    changed = true;
    return next;
  });

  const additions: unknown[] = [];
  if (opts.appendMissing === true) {
    const liveIds = new Set(liveProviders.map((raw) => entryOf(raw)?.instanceId).filter((id): id is string => typeof id === "string"));
    for (const raw of catalogProviders) {
      const entry = entryOf(raw);
      if (entry && !liveIds.has(entry.instanceId)) additions.push(raw);
    }
  }
  if (additions.length > 0) {
    changed = true;
    merged.push(...additions);
  }
  return changed ? merged : liveProviders;
}

function hasStockModels(entry: Record<string, unknown>): boolean {
  return Array.isArray(entry.models) && entry.models.some((model) => !isCustomModel(model));
}

function copyVersionFields(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const key of PROVIDER_VERSION_FIELDS) {
    if (Object.hasOwn(source, key)) target[key] = source[key];
    else delete target[key];
  }
}

/**
 * Keeps each provider's CLI version from moving backwards. VMs (and bakes) on the same T3 can run
 * different CLIs: an older one reports an older `version`, a stale `versionAdvisory` and fewer models.
 *
 * An entry of `providers` whose `version` is strictly older than the newest version `references`
 * hold for its instance takes that reference's version fields (`version`, `versionAdvisory`,
 * `compatibilityAdvisory`) and, when a reference at that version lists stock models, its catalog
 * metadata (`models`, keeping the entry's custom ones, `displayName`, `supportedRuntimeModes`).
 * Runtime state (`auth`, `status`, `enabled`, `message`, `usageLimits`, ...) stays as reported, so a
 * sign-out, a disable or an uninstall still wins, and references never add instances. Versions that
 * do not parse never compare; earlier references win ties. Returns the same array when unchanged.
 */
export function keepNewestProviderVersions(providers: unknown[], references: Iterable<unknown>): unknown[] {
  const newest = new Map<string, { version: Record<string, unknown>; catalog: Record<string, unknown> | null }>();
  for (const raw of references) {
    const ref = entryOf(raw);
    if (!ref || providerCliVersion(ref.version) === null) continue;
    const entry = raw as Record<string, unknown>;
    const current = newest.get(ref.instanceId);
    const order = current ? compareProviderVersions(ref.version, current.version.version) : 1;
    if (order > 0) newest.set(ref.instanceId, { version: entry, catalog: hasStockModels(entry) ? entry : null });
    else if (order === 0 && current && !current.catalog && hasStockModels(entry)) current.catalog = entry;
  }

  let changed = false;
  const merged = providers.map((raw) => {
    const entry = entryOf(raw);
    if (!entry || entry.installed === false) return raw;
    const fresher = newest.get(entry.instanceId);
    if (!fresher || compareProviderVersions(fresher.version.version, entry.version) <= 0) return raw;
    const live = raw as Record<string, unknown>;
    const next: Record<string, unknown> = { ...live };
    copyVersionFields(next, fresher.version);
    if (fresher.catalog) {
      next.models = mergeCatalogModels(fresher.catalog.models as unknown[], live.models);
      if (typeof fresher.catalog.displayName === "string") next.displayName = fresher.catalog.displayName;
      if (Array.isArray(fresher.catalog.supportedRuntimeModes)) next.supportedRuntimeModes = fresher.catalog.supportedRuntimeModes;
    }
    changed = true;
    return next;
  });
  return changed ? merged : providers;
}

/** A VM confirmed this provider works: signed in or ready, with models to pick. */
export function isConfirmedProvider(p: ProviderEntry): boolean {
  return p.enabled !== false && p.installed !== false && modelCount(p) > 0 && (p.auth?.status === "authenticated" || p.status === "ready");
}

/**
 * A report that knows less than a confirmed one: enabled and installed, not reported signed out,
 * not confirmed itself, and either its sign-in is not checked yet (`auth.status: "unknown"`) or it
 * has no models. A fresh VM reports Antigravity like this until a session starts on it.
 */
export function isLessInformedProvider(p: ProviderEntry): boolean {
  if (p.enabled === false || p.installed === false || isConfirmedProvider(p)) return false;
  const auth = p.auth?.status;
  if (auth === "unauthenticated") return false;
  return auth !== "authenticated" || modelCount(p) === 0;
}

/**
 * The latest provider report of each VM, per instance, and the merge that turns one VM's report
 * into the Hub's list.
 *
 * Rule: an entry a VM reports less informed (`isLessInformedProvider`) is replaced by the latest
 * entry of another running VM that confirmed that instance (`isConfirmedProvider`). Everything
 * else passes through as reported, so real changes win: a sign-out (the VM reports
 * `unauthenticated`, and `forgetInstance` drops every voucher), a disable, an install or removal
 * (`installed` flips), a failed sign-in check. A VM never vouches against itself: its own newer
 * report replaces its older one. A VM that goes away (`forgetSandbox`) stops vouching, so the next
 * report wins again.
 */
export class ProviderStatusBook {
  private readonly byVm = new Map<string, Map<string, Record<string, unknown>>>();
  /** Latest T3 version each VM reported, for catalog freshness across mixed-version VMs. */
  private readonly reportVersions = new Map<string, string | null>();
  /** `(instanceId, elicitationId) -> the VM whose provider status raised that elicitation. */
  private readonly elicitations = new Map<string, string>();

  private elicitationKey(instanceId: string, elicitationId: string): string {
    return `${instanceId}\0${elicitationId}`;
  }

  /** Stores a VM's report. A partial list (one instance refreshed) updates only those instances. */
  record(sandboxId: string, providers: unknown[], reportVersion?: string | null): void {
    if (reportVersion !== undefined) this.reportVersions.set(sandboxId, reportVersion);
    let entries = this.byVm.get(sandboxId);
    if (!entries) {
      entries = new Map();
      this.byVm.set(sandboxId, entries);
    }
    for (const raw of providers) {
      const p = entryOf(raw);
      if (!p) continue;
      entries.set(p.instanceId, raw as Record<string, unknown>);
      const action = p.auth?.action;
      const elicitationId = action && typeof action === "object" ? (action as { elicitationId?: unknown }).elicitationId : undefined;
      if (typeof elicitationId === "string" && elicitationId) {
        this.elicitations.set(this.elicitationKey(p.instanceId, elicitationId), sandboxId);
      }
    }
  }

  /** The VM that reported this registry-auth elicitation, if any. */
  sandboxForElicitation(instanceId: string, elicitationId: string): string | undefined {
    return this.elicitations.get(this.elicitationKey(instanceId, elicitationId));
  }

  /**
   * Records a VM's report and returns it with less informed entries replaced as described above.
   * Returns the same array when nothing is replaced.
   */
  merge(sandboxId: string, providers: unknown[], isLive: (sandboxId: string) => boolean, reportVersion?: string | null): unknown[] {
    this.record(sandboxId, providers, reportVersion);
    let changed = false;
    const reporterVersion = this.reportVersions.get(sandboxId) ?? null;
    const merged = providers.map((raw) => {
      const p = entryOf(raw);
      if (!p || !isLessInformedProvider(p)) return raw;
      const voucher = this.voucherFor(p.instanceId, sandboxId, isLive);
      if (!voucher) return raw;
      changed = true;
      // An older VM's confirmation fills in auth/runtime state, but must not downgrade the model
      // catalog (older T3) or the CLI version (older provider CLI) the reporting VM already probed.
      const olderT3 = compareT3Versions(this.reportVersions.get(voucher.sandboxId) ?? null, reporterVersion) < 0;
      const olderCli = compareProviderVersions(voucher.entry.version, p.version) < 0;
      if (!olderT3 && !olderCli) return voucher.entry;
      const mergedVoucher: Record<string, unknown> = { ...voucher.entry };
      if (olderCli) copyVersionFields(mergedVoucher, raw as Record<string, unknown>);
      if (modelCount(p) > 0) {
        mergedVoucher.models = p.models;
        if (Array.isArray(p.supportedRuntimeModes)) mergedVoucher.supportedRuntimeModes = p.supportedRuntimeModes;
        else delete mergedVoucher.supportedRuntimeModes;
      }
      return mergedVoucher;
    });
    return changed ? merged : providers;
  }

  /**
   * The latest entries of the other live VMs on `reportVersion`'s T3 or a newer one (an older T3 may
   * describe its catalog in an older shape), confirmed entries first.
   */
  peerEntries(reporter: string, isLive: (sandboxId: string) => boolean, reportVersion: string | null): Record<string, unknown>[] {
    const confirmed: Record<string, unknown>[] = [];
    const rest: Record<string, unknown>[] = [];
    for (const [sandboxId, entries] of this.byVm) {
      if (sandboxId === reporter || !isLive(sandboxId)) continue;
      if (compareT3Versions(this.reportVersions.get(sandboxId) ?? null, reportVersion) < 0) continue;
      for (const entry of entries.values()) (isConfirmedProvider(entry) ? confirmed : rest).push(entry);
    }
    return [...confirmed, ...rest];
  }

  /**
   * How many provider CLIs each of `sandboxIds` last reported older than the newest version known for
   * that instance, among these VMs and `known` (the Hub's list); only `instanceId` when given. An
   * unreported or unparseable version is never stale, so a VM that has not reported yet is not behind.
   */
  staleProviderCounts(sandboxIds: string[], known: unknown[], instanceId?: string): Map<string, number> {
    const newest = new Map<string, unknown>();
    const consider = (raw: unknown) => {
      const entry = entryOf(raw);
      if (!entry || (instanceId !== undefined && entry.instanceId !== instanceId)) return;
      if (providerCliVersion(entry.version) === null) return;
      if (!newest.has(entry.instanceId) || compareProviderVersions(entry.version, newest.get(entry.instanceId)) > 0) {
        newest.set(entry.instanceId, entry.version);
      }
    };
    for (const raw of known) consider(raw);
    for (const sandboxId of sandboxIds) for (const entry of this.byVm.get(sandboxId)?.values() ?? []) consider(entry);
    const counts = new Map<string, number>();
    for (const sandboxId of sandboxIds) {
      const entries = this.byVm.get(sandboxId);
      let stale = 0;
      for (const [id, version] of newest) if (compareProviderVersions(entries?.get(id)?.version, version) < 0) stale++;
      counts.set(sandboxId, stale);
    }
    return counts;
  }

  /** Newest T3 version that any currently live reporting VM has already reported, if known. */
  newestReportedVersion(isLive: (sandboxId: string) => boolean): string | null {
    let newest: string | null = null;
    for (const [sandboxId, version] of this.reportVersions) {
      if (!isLive(sandboxId)) continue;
      if (compareT3Versions(version, newest) > 0) newest = version;
    }
    return newest;
  }

  private voucherFor(
    instanceId: string,
    reporter: string,
    isLive: (sandboxId: string) => boolean,
  ): { sandboxId: string; entry: Record<string, unknown> } | null {
    for (const [sandboxId, entries] of this.byVm) {
      if (sandboxId === reporter || !isLive(sandboxId)) continue;
      const entry = entries.get(instanceId);
      if (entry && isConfirmedProvider(entry)) return { sandboxId, entry };
    }
    return null;
  }

  /** A sign-out: no VM vouches for the instance until it reports it again. */
  forgetInstance(instanceId: string): void {
    for (const entries of this.byVm.values()) entries.delete(instanceId);
    for (const key of this.elicitations.keys()) {
      if (key.startsWith(`${instanceId}\0`)) this.elicitations.delete(key);
    }
  }

  forgetSandbox(sandboxId: string): void {
    this.byVm.delete(sandboxId);
    this.reportVersions.delete(sandboxId);
    for (const [key, owner] of this.elicitations) {
      if (owner === sandboxId) this.elicitations.delete(key);
    }
  }
}

/** Whether a VM's chats hold a running turn: on one provider instance, or on any. */
export interface VmRunLoad {
  onInstance: boolean;
  any: boolean;
}

export type ProviderSetupRoute =
  | { kind: "vm"; sandboxId: string }
  /** Every running VM has a chat running a turn on this instance: the command must not run. */
  | { kind: "busy" }
  /** No running VM. */
  | { kind: "none" };

/**
 * Picks the VM that runs a client's provider setup for one instance, and keeps it: the auth flow
 * (`subscribe`, `start`, `respond`, `complete`, `cancel`) lives on one VM, so every call of the
 * flow must reach it. Sticky per paired client (`clientId` survives a reconnect) and instance.
 *
 * - A command that can restart the provider (`start`, `logout`, `install.*`...) never goes to a VM
 *   with a chat running a turn on that instance; it moves to another VM, or gets `busy`.
 * - A flow continuation (`respond`, `complete`, `cancel`) follows the sticky VM even when that VM is
 *   unhealthy or busy: its `flowId` / `operationId` exists only there.
 * - A setup stream (`*.subscribe`) only reads state. While its sticky VM is live it stays there too
 *   (re-subscribing must never detach an active flow); otherwise it picks the best VM, then any
 *   running VM, and never gets `busy`.
 * - Health only chooses a VM with no live sticky binding, or a new non-continuation command.
 * - Among safe VMs, one with no running turn at all wins, then the oldest.
 */
export class ProviderSetupRouter {
  private readonly sticky = new Map<string, string>();

  private key(clientId: string, instanceId: string): string {
    return `${clientId}\0${instanceId}`;
  }

  stickyVm(clientId: string, instanceId: string): string | undefined {
    return this.sticky.get(this.key(clientId, instanceId));
  }

  bind(clientId: string, instanceId: string, sandboxId: string): void {
    this.sticky.set(this.key(clientId, instanceId), sandboxId);
  }

  /**
   * `running` lists the running VMs, oldest first; `load` says what runs on each. The choice is
   * recorded as the client's sticky VM before it returns.
   */
  route(
    clientId: string,
    instanceId: string,
    tag: string,
    running: string[],
    load: (sandboxId: string) => VmRunLoad,
    isStream: boolean,
    healthy: (sandboxId: string) => boolean = () => true,
  ): ProviderSetupRoute {
    if (running.length === 0) return { kind: "none" };
    const current = this.stickyVm(clientId, instanceId);
    const stickyLive = current !== undefined && running.includes(current);
    const anyHealthyIdle = running.some((id) => healthy(id) && !load(id).any);
    if (stickyLive && FLOW_CONTINUATION_COMMANDS.has(tag)) {
      return { kind: "vm", sandboxId: current };
    }
    if (stickyLive && isStream) {
      return { kind: "vm", sandboxId: current };
    }
    if (
      stickyLive &&
      !isStream &&
      healthy(current) &&
      !load(current).onInstance &&
      (!load(current).any || !anyHealthyIdle)
    ) {
      return { kind: "vm", sandboxId: current };
    }
    const safe = running.filter((id) => !load(id).onInstance);
    const best =
      safe.find((id) => healthy(id) && !load(id).any) ??
      safe.find((id) => healthy(id)) ??
      safe.find((id) => !load(id).any) ??
      safe[0];
    const chosen = best ?? (isStream ? (running.find((id) => healthy(id)) ?? running[0]) : undefined);
    if (!chosen) return { kind: "busy" };
    this.bind(clientId, instanceId, chosen);
    return { kind: "vm", sandboxId: chosen };
  }

  forgetSandbox(sandboxId: string): void {
    for (const [k, id] of this.sticky) if (id === sandboxId) this.sticky.delete(k);
  }
}

/** `detail` of the `ProviderSetupError` a setup command gets when every VM runs a turn on that provider. */
export function providerSetupBusyDetail(tag: string): string {
  const action = tag.startsWith("provider.install.")
    ? "Changing this provider's installation now"
    : tag === "provider.auth.logout"
      ? "Signing out now"
      : tag === "provider.auth.removeMethod"
        ? "Removing a sign-in method now"
        : "Signing in now";
  return `${action} would interrupt a running chat: every Boat VM has a chat running a turn on this provider. Try again when one finishes, or from a new chat.`;
}

/** Instance and flow of a `ProviderAuthState` that reports a finished sign-in, else null. */
export function succeededSignIn(value: unknown): { instanceId: string; flowId: string | null } | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { instanceId?: unknown; phase?: unknown; flowId?: unknown };
  if (v.phase !== "succeeded" || typeof v.instanceId !== "string") return null;
  return { instanceId: v.instanceId, flowId: typeof v.flowId === "string" ? v.flowId : null };
}

/**
 * Run load of one shell thread row on a provider instance. A run is active while `status` (or
 * `activityRunStatus`) says so; it uses the instance when the row's `providerInstanceId` or its
 * `modelSelection.instanceId` names it.
 */
export function threadRunLoad(row: Record<string, unknown>, instanceId: string): VmRunLoad {
  const active =
    (typeof row.status === "string" && ACTIVE_RUN_STATUSES.has(row.status)) ||
    (typeof row.activityRunStatus === "string" && row.activityRunStatus.length > 0);
  if (!active) return { onInstance: false, any: false };
  const selection = row.modelSelection as { instanceId?: unknown } | null | undefined;
  return { onInstance: row.providerInstanceId === instanceId || selection?.instanceId === instanceId, any: true };
}

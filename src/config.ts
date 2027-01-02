import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { parseDockerProviderConfig, type DockerProviderConfig } from "./providers/docker-config.ts";
import { PROVIDER_INSTANCE_ID_RE } from "./provider-sessions.ts";
import { POOL_BACKEND_ID_RE, POOL_ROLES, POOL_STRATEGIES, type PoolRole, type PoolStrategy } from "./providers/pool.ts";
import type { SyncDirConfig } from "./sync-dirs.ts";
import { normalizeAutoKillRunawayConfig, type AutoKillRunawayConfig, type ResolvedAutoKillRunawayConfig } from "./watchdog-runaway.ts";

export type { AutoKillRunawayConfig, ResolvedAutoKillRunawayConfig } from "./watchdog-runaway.ts";

export type SecretsMode = "standalone" | "klav";

/** Default hours to keep a parked (settled) VM stopped in Boat before retiring it to read-only (2 days). */
export const DEFAULT_PARKED_TTL_HOURS = 48;
/** Default cap on parked (settled) VMs kept stopped in Boat (0 disables the cap). */
export const DEFAULT_MAX_PARKED_SANDBOXES = 8;

export interface SlotConfig {
  name: string;
  label?: string;
  size?: string;
}

export interface AutoUpsizeConfig {
  /** Target machine size to scale up to (e.g. "xlarge"). */
  to: string;
  /** Trigger when MemAvailable falls below this % of MemTotal (default 15). */
  minAvailableMemPct?: number;
  /** Trigger when 1-min loadavg >= minLoadPerCpu * vCPUs while memory is low (default 2.0). */
  minLoadPerCpu?: number;
  /** Trigger when 1-min loadavg >= highLoadPerCpu * vCPUs regardless of available RAM (default max(3.0, minLoadPerCpu); 0 disables). */
  highLoadPerCpu?: number;
  /** Seconds of sustained pressure before triggering (default 180). */
  sustainSecs?: number;
  /** Immediately trigger when `/proc/vmstat` `oom_kill` increases (default true). */
  onOomKill?: boolean;
  /**
   * Trigger when `/proc/pressure/memory` `full avg60` stays at or above this % for `sustainSecs`, even
   * while MemAvailable looks healthy (swap full, or the agent slice throttled at MemoryHigh). Default 50; 0 disables.
   */
  minMemPressureFullPct?: number;
  /** Automatically send a continuation message to interrupted active top-level threads after resume (default true). */
  autoContinue?: boolean;
}

export interface ResolvedAutoUpsizeConfig {
  to: string;
  minAvailableMemPct: number;
  minLoadPerCpu: number;
  highLoadPerCpu: number;
  sustainSecs: number;
  onOomKill: boolean;
  minMemPressureFullPct: number;
  autoContinue: boolean;
}

/**
 * The effective auto-upsize config of one project. A project object replaces the global object;
 * `autoUpsize: false` on the project disables the feature even when `boat.autoUpsize` is configured.
 * Returns null when disabled.
 */
export function resolveAutoUpsizeConfig(config: SentinelConfig, project?: ProjectConfig): ResolvedAutoUpsizeConfig | null {
  const global = config.boat.autoUpsize;
  const local = project?.autoUpsize;
  if (local === false) return null;
  const globalObject = typeof global === "object" ? global : undefined;
  const raw = local ?? globalObject;
  if (!raw) return null;
  const minLoadPerCpu = raw.minLoadPerCpu ?? 2.0;
  return {
    to: raw.to.trim(),
    minAvailableMemPct: raw.minAvailableMemPct ?? 15,
    minLoadPerCpu,
    highLoadPerCpu: raw.highLoadPerCpu ?? Math.max(3.0, minLoadPerCpu),
    sustainSecs: raw.sustainSecs ?? 180,
    onOomKill: raw.onOomKill ?? true,
    minMemPressureFullPct: raw.minMemPressureFullPct ?? 50,
    autoContinue: raw.autoContinue ?? true,
  };
}

/**
 * The effective runaway-command auto-kill config of one project. Unlike auto-upsize this safety net is
 * enabled with defaults when omitted; `false` disables it globally or for the project, and a project
 * object replaces the global object (mirroring `resolveAutoUpsizeConfig`). Returns null when disabled.
 */
export function resolveAutoKillRunawayConfig(config: SentinelConfig, project?: ProjectConfig): ResolvedAutoKillRunawayConfig | null {
  const global = config.boat.autoKillRunaway;
  const local = project?.autoKillRunaway;
  if (local === false) return null;
  if (typeof local === "object" && local !== null) return normalizeAutoKillRunawayConfig(local);
  if (global === false) return null;
  const globalObject = typeof global === "object" && global !== null ? global : undefined;
  return normalizeAutoKillRunawayConfig(globalObject);
}

/**
 * Automatic online growth of a Hub chat VM's persistent disk (`/data`). The in-VM watchdog reports
 * a nearly-full disk (`disk-pressure`); the Hub grows it by `stepGiB` (up to `maxGiB`) through the
 * provider's `resizeDisk`, online where the provider can, and tells running chats it did.
 */
export interface AutoGrowDiskConfig {
  /** Default true on providers that can grow disks (`resize-disk`, InstaBox); false disables it. */
  enabled?: boolean;
  /** Mount point the watchdog watches (default `/data`). */
  path?: string;
  /** Grow once the disk's used % (as `df` shows it to non-root users) reaches this (default 85, 50-99). */
  thresholdPct?: number;
  /** Or once free space falls to this many GiB (default 2; 0 disables this trigger). */
  minFreeGiB?: number;
  /** GiB added per growth (default 20, whole number 5-256). */
  stepGiB?: number;
  /** Never grow past this many GiB (default 100, whole number 20-1024). */
  maxGiB?: number;
  /** Seconds the pressure must last before growing (default 15); >= 95 % used or <= 1 GiB free grows at once. */
  sustainSecs?: number;
  /** Seconds between two reports of one VM (default 120, minimum 10), unless the disk grew and filled again. */
  cooldownSecs?: number;
  /** Tell the chats running on the VM that its disk grew (default true). */
  notifyChat?: boolean;
  /** When the provider can only grow a stopped disk: stop, grow, start and continue the chats (default true). */
  allowStopFallback?: boolean;
}

export interface ResolvedAutoGrowDiskConfig {
  path: string;
  thresholdPct: number;
  minFreeGiB: number;
  stepGiB: number;
  maxGiB: number;
  sustainSecs: number;
  cooldownSecs: number;
  notifyChat: boolean;
  allowStopFallback: boolean;
}

export const DEFAULT_AUTO_GROW_DISK: ResolvedAutoGrowDiskConfig = {
  path: "/data",
  thresholdPct: 85,
  minFreeGiB: 2,
  stepGiB: 20,
  maxGiB: 100,
  sustainSecs: 15,
  cooldownSecs: 120,
  notifyChat: true,
  allowStopFallback: true,
};

/**
 * The effective disk auto-grow config of one project, or null when disabled. Enabled with defaults
 * on providers with the `resize-disk` capability (InstaBox) even when omitted, and never on others
 * (Boat, Celesto). `false` (or `enabled: false`) disables it globally or for the project. A project
 * object overrides the global fields it sets; a project object also re-enables a global `false`.
 */
export function resolveAutoGrowDiskConfig(
  config: SentinelConfig,
  project?: ProjectConfig,
  provider?: { capabilities: ReadonlySet<string> } | null,
): ResolvedAutoGrowDiskConfig | null {
  if (!provider?.capabilities.has("resize-disk")) return null;
  const global = config.boat.autoGrowDisk;
  const local = project?.autoGrowDisk;
  if (local === false) return null;
  const localObject = typeof local === "object" && local !== null ? local : undefined;
  if (global === false && !localObject) return null;
  const globalObject = typeof global === "object" && global !== null ? global : undefined;
  const raw: AutoGrowDiskConfig = { ...(globalObject ?? {}), ...(localObject ?? {}) };
  if (raw.enabled === false) return null;
  const d = DEFAULT_AUTO_GROW_DISK;
  return {
    path: raw.path?.trim() || d.path,
    thresholdPct: raw.thresholdPct ?? d.thresholdPct,
    minFreeGiB: raw.minFreeGiB ?? d.minFreeGiB,
    stepGiB: raw.stepGiB ?? d.stepGiB,
    maxGiB: raw.maxGiB ?? d.maxGiB,
    sustainSecs: raw.sustainSecs ?? d.sustainSecs,
    cooldownSecs: raw.cooldownSecs ?? d.cooldownSecs,
    notifyChat: raw.notifyChat ?? d.notifyChat,
    allowStopFallback: raw.allowStopFallback ?? d.allowStopFallback,
  };
}

/**
 * Thresholds of the Hub's VM health log (`hub.vmHealth`). Observational only: they pick the class
 * logged for each live chat and VM (src/hub-vm-health.ts) and never park, sleep or stop anything.
 */
export interface VmHealthThresholds {
  /** Minutes without a change to the chat's row (`updatedAt` on the VM) before it stops counting as advancing (default 30). */
  progressStaleMins: number;
  /** Minutes without progress before commands that use no CPU are logged as `quiet-command` (default 120). */
  quietCommandMins: number;
  /** Minutes without progress, with no commands and nothing waited on, before a chat is logged as `ghost` (default 180). */
  ghostMins: number;
  /** Commands below this % of one core over the heartbeat window count as using no CPU (default 1). */
  quietCpuPct: number;
  /** The VM counts as saturated at or above this IO pressure, `/proc/pressure/io` `some avg300` (default 80). */
  saturatedIoSomeAvg300: number;
  /** The VM counts as saturated at or below this % of memory available (default 10). */
  saturatedMemAvailPct: number;
  /** The VM counts as saturated at or above this memory stall pressure, `/proc/pressure/memory` `full avg300` (default 50). */
  saturatedMemFullAvg300: number;
  /** Minutes without a heartbeat before a running VM is logged as `silent` (default 5). */
  silentMins: number;
  /** Minutes a background task's child chat has been terminal before it is logged as an orphan child task (default 15). */
  orphanChildMins: number;
  /** Minutes between reminder lines for a chat or VM that stays non-OK (default 60). */
  reminderMins: number;
  /** Heartbeats in a row a new class must hold before it replaces the logged one, so a value at a threshold does not flap (default 2). */
  confirmHeartbeats: number;
}

export const DEFAULT_VM_HEALTH_THRESHOLDS: VmHealthThresholds = {
  progressStaleMins: 30,
  quietCommandMins: 120,
  ghostMins: 180,
  quietCpuPct: 1,
  saturatedIoSomeAvg300: 80,
  saturatedMemAvailPct: 10,
  saturatedMemFullAvg300: 50,
  silentMins: 5,
  orphanChildMins: 15,
  reminderMins: 60,
  confirmHeartbeats: 2,
};

/** Visibility callers pass to provider.exposePort. An explicit InstaBox provider.portAccess wins over boat.hostVisibility. */
export function resolveProviderPortVisibility(config: SentinelConfig): "public" | "private" {
  const provider = config.provider;
  if (provider?.type === "instabox" && provider.portAccess) return provider.portAccess;
  return config.boat.hostVisibility ?? "private";
}

/** The VM health thresholds in effect: `hub.vmHealth` over the defaults. */
export function resolveVmHealthThresholds(config: SentinelConfig): VmHealthThresholds {
  return { ...DEFAULT_VM_HEALTH_THRESHOLDS, ...(config.hub?.vmHealth ?? {}) };
}

/**
 * Git author identity set in every chat VM (`git config --global user.name/user.email`), at boot
 * before T3 starts and in bakes so snapshots carry it. Either field may be set alone.
 */
export interface GitIdentityConfig {
  userName?: string;
  userEmail?: string;
}

/** The identity a project's VMs get: each field of `projects.<name>.git` wins over the top-level `git`. */
export function resolveGitIdentity(config: SentinelConfig, project?: ProjectConfig): GitIdentityConfig | null {
  const userName = project?.git?.userName ?? config.git?.userName;
  const userEmail = project?.git?.userEmail ?? config.git?.userEmail;
  if (!userName && !userEmail) return null;
  return { ...(userName ? { userName } : {}), ...(userEmail ? { userEmail } : {}) };
}

const GIT_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/**
 * Validates a `git:` block (top-level, per project, or from the projects API). Values are trimmed;
 * control characters (newlines included) are refused, `userEmail` must look like an email. A missing
 * or empty block is `undefined`.
 */
export function parseGitIdentityConfig(raw: unknown, name: string): GitIdentityConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Config "${name}" must be an object with userName and/or userEmail`);
  }
  const cfg = raw as Record<string, unknown>;
  const field = (key: "userName" | "userEmail"): string | undefined => {
    const val = cfg[key];
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "string") throw new Error(`Config "${name}.${key}" must be a string`);
    const s = val.trim();
    if (!s) return undefined;
    if (/[\x00-\x1f\x7f]/.test(s)) throw new Error(`Config "${name}.${key}" must not contain newlines or control characters`);
    return s;
  };
  const userName = field("userName");
  const userEmail = field("userEmail");
  if (userEmail !== undefined && !GIT_EMAIL_RE.test(userEmail)) {
    throw new Error(`Config "${name}.userEmail" must be an email address, got ${JSON.stringify(userEmail)}`);
  }
  if (!userName && !userEmail) return undefined;
  return { ...(userName ? { userName } : {}), ...(userEmail ? { userEmail } : {}) };
}

/** Klav proxy profile names are the first URL segment of `http://127.0.0.1:8790/<profile>`. */
export const KLAV_PROFILE_NAME_RE = /^[a-z0-9-]+$/;

export function validateKlavProfileName(value: unknown, name: string): string {
  const profile = requireString(value, name);
  if (!KLAV_PROFILE_NAME_RE.test(profile)) {
    throw new Error(`Config "${name}" must be a valid Klav profile name (lowercase letters, digits and hyphens only)`);
  }
  return profile;
}

/** Git HTTPS hosts routed through a Klav profile when `gitProfile` is set. */
export const KLAV_DEFAULT_GIT_HOSTS: readonly string[] = ["github.com"];

export function isKlavGitRemoteAllowed(
  klav: Pick<KlavGlobalConfig, "gitHosts"> | undefined,
  repo: string | undefined,
): boolean {
  return (klav?.gitHosts ?? KLAV_DEFAULT_GIT_HOSTS).some((host) => repo?.startsWith(`https://${host}/`));
}

/** Shared validation for new repositories and environment overrides. */
export function validateKlavGitRemote(
  klav: Pick<KlavGlobalConfig, "mode" | "gitHosts"> | undefined,
  repo: string | undefined,
): void {
  if (klav?.mode !== "proxy") throw new Error("A Git profile requires Klav proxy mode in this environment.");
  if (!isKlavGitRemoteAllowed(klav, repo)) {
    throw new Error("Use an HTTPS URL on a host listed in klav.gitHosts (default github.com).");
  }
}

/** Bare DNS hostnames only: no scheme, credentials, port, path, whitespace or quotes. */
export function validateKlavGitHost(value: unknown, name: string): string {
  const host = requireString(value, name).toLowerCase();
  const valid =
    host.length <= 253 &&
    !/^\d+(?:\.\d+)+$/.test(host) &&
    host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  if (!valid) {
    throw new Error(`Config "${name}" must be a valid bare hostname like github.com (no scheme, port, path, whitespace or quotes)`);
  }
  return host;
}

function parseKlavGitHosts(raw: unknown, name: string): string[] {
  if (!Array.isArray(raw)) throw new Error(`Config "${name}" must be an array`);
  if (raw.length === 0) throw new Error(`Config "${name}" must not be empty`);
  return [...new Set(raw.map((host, i) => validateKlavGitHost(host, `${name}[${i}]`)))];
}

/** Non-secret token CLIs send to `klav-forward`, which swaps in the real credential outside the VM. */
export const KLAV_PLACEHOLDER_TOKEN = "klav-placeholder";

/** Wires one CLI installed in the VM to its local `http://127.0.0.1:8790/<profile>` URL (proxy mode only). */
export interface KlavCliBinding {
  /** Built-in defaults for a known CLI; every other field here overrides them. */
  preset?: KlavCliPreset;
  /** `false` turns the binding off, e.g. a project opting out of a global one (default true). */
  enabled?: boolean;
  /** Klav profile the CLI uses (default: the binding's own name). Granted to the sandbox automatically. */
  profile?: string;
  /** Non-secret variables for shells and agents; `{{url}}` and `{{placeholder}}` are filled in. */
  env?: Record<string, string>;
  /** Shell command run on each boot and wake with `KLAV_PROFILE_URL`, `KLAV_PLACEHOLDER` and `env` exported. */
  initCmd?: string;
  /** Binary the CLI needs; when it is not installed `initCmd` is not run. */
  whenBin?: string;
  /** `true` (default) warns when the binary is missing or `initCmd` fails; `false` fails the boot. */
  optional?: boolean;
}

/** Bindings by name. A project's entry overrides the global one of the same name field by field. */
export type KlavCliBindings = Record<string, KlavCliBinding>;

export interface ResolvedKlavCliBinding {
  name: string;
  profile: string;
  env: Record<string, string>;
  initCmd?: string;
  whenBin?: string;
  optional: boolean;
}

const KLAV_CLI_PRESETS = {
  northflank: {
    whenBin: "northflank",
    env: { KLAV_NORTHFLANK_URL: "{{url}}" },
    // `northflank login` exits 0 even when the login is refused, so its output decides.
    initCmd: [
      'out="$(northflank login --name klav --host "$KLAV_PROFILE_URL" --token "$KLAV_PLACEHOLDER" --override 2>&1)"; code=$?',
      `printf '%s\\n' "$out"`,
      'case "$out" in *Failed:*) exit 1 ;; esac',
      'exit "$code"',
    ].join("\n"),
  },
  infisical: {
    env: { INFISICAL_API_URL: "{{url}}", INFISICAL_TOKEN: "{{placeholder}}" },
  },
} satisfies Record<string, Pick<KlavCliBinding, "env" | "initCmd" | "whenBin">>;
export type KlavCliPreset = keyof typeof KLAV_CLI_PRESETS;

const KLAV_CLI_BINDING_KEYS = ["preset", "enabled", "profile", "env", "initCmd", "whenBin", "optional"];
const KLAV_CLI_BIN_RE = /^[A-Za-z0-9._-]+$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseKlavCliBinding(rawValue: unknown, name: string): KlavCliBinding {
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    throw new Error(`Config "${name}" must be an object (e.g. { preset: northflank } or { enabled: false })`);
  }
  const raw = rawValue as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!KLAV_CLI_BINDING_KEYS.includes(key)) {
      throw new Error(`Config "${name}.${key}" is not a known setting (expected ${KLAV_CLI_BINDING_KEYS.join(", ")})`);
    }
  }
  const binding: KlavCliBinding = {};
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !Object.hasOwn(KLAV_CLI_PRESETS, raw.preset)) {
      throw new Error(`Config "${name}.preset" must be one of: ${Object.keys(KLAV_CLI_PRESETS).join(", ")}`);
    }
    binding.preset = raw.preset as KlavCliPreset;
  }
  for (const key of ["enabled", "optional"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new Error(`Config "${name}.${key}" must be true or false`);
    binding[key] = value;
  }
  if (raw.profile !== undefined) binding.profile = validateKlavProfileName(raw.profile, `${name}.profile`);
  if (raw.whenBin !== undefined) {
    if (typeof raw.whenBin !== "string" || !KLAV_CLI_BIN_RE.test(raw.whenBin)) {
      throw new Error(`Config "${name}.whenBin" must be a bare binary name (letters, digits, ".", "_" and "-" only)`);
    }
    binding.whenBin = raw.whenBin;
  }
  if (raw.initCmd !== undefined) {
    binding.initCmd = requireString(raw.initCmd, `${name}.initCmd`);
    if (binding.initCmd.includes("\0")) throw new Error(`Config "${name}.initCmd" must not contain NUL characters`);
  }
  if (raw.env !== undefined) {
    if (!raw.env || typeof raw.env !== "object" || Array.isArray(raw.env)) {
      throw new Error(`Config "${name}.env" must be a map of variable names to strings`);
    }
    for (const [key, value] of Object.entries(raw.env)) {
      if (!ENV_VAR_NAME_RE.test(key)) {
        throw new Error(`Config "${name}.env" has an invalid variable name ${JSON.stringify(key)} (letters, digits and "_", not starting with a digit)`);
      }
      // Values are literal, so "/opt/bin:$PATH" would leave every agent without its tools.
      if (key === "PATH") throw new Error(`Config "${name}.env.PATH" is not allowed: values are literal and would replace the VM's PATH`);
      if (typeof value !== "string") throw new Error(`Config "${name}.env.${key}" must be a string`);
      if (/[\x00-\x1f\x7f]/.test(value)) {
        throw new Error(`Config "${name}.env.${key}" must not contain newlines or control characters`);
      }
    }
    binding.env = { ...(raw.env as Record<string, string>) };
  }
  return binding;
}

/** Validates a `cliBindings` map (top-level `klav`, per project, or from the projects API); empty is `undefined`. */
export function parseKlavCliBindings(
  raw: unknown,
  name: string,
  mode: KlavGlobalConfig["mode"] | undefined,
): KlavCliBindings | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Config "${name}" must be a map keyed by binding name`);
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;
  if (mode !== "proxy") throw new Error(`Config "${name}" requires klav.mode: "proxy"`);
  return Object.fromEntries(
    entries.map(([key, value]) => [validateKlavProfileName(key, `${name}.${key}`), parseKlavCliBinding(value, `${name}.${key}`)]),
  );
}

/** Enabled bindings with the project's fields over the global ones and both over the preset's. */
function resolveKlavCliBindings(global: KlavCliBindings | undefined, project: KlavCliBindings | undefined): ResolvedKlavCliBinding[] {
  const merged = new Map<string, KlavCliBinding>(Object.entries(global ?? {}));
  for (const [name, own] of Object.entries(project ?? {})) {
    const base = merged.get(name);
    merged.set(name, { ...base, ...own, env: { ...base?.env, ...own.env } });
  }
  return [...merged].flatMap(([name, binding]) => {
    if (binding.enabled === false) return [];
    const preset: Pick<KlavCliBinding, "env" | "initCmd" | "whenBin"> = binding.preset ? KLAV_CLI_PRESETS[binding.preset] : {};
    const initCmd = binding.initCmd ?? preset.initCmd;
    const whenBin = binding.whenBin ?? preset.whenBin;
    return [{
      name,
      profile: binding.profile ?? name,
      env: { ...preset.env, ...binding.env },
      ...(initCmd ? { initCmd } : {}),
      ...(whenBin ? { whenBin } : {}),
      optional: binding.optional ?? true,
    }];
  });
}

export interface ProjectKlavConfig {
  /** For `klav.mode: "proxy"` (ADR 0036 §4): proxy profiles granted to the sandbox (e.g. ["northflank", "github"]). */
  profiles?: string[];
  /** TTL duration for proxy sandboxes (e.g. "8h"). */
  ttl?: string;
  /** Proxy mode: profile Anthropic-compatible clients use through the VM's local klav-forward. */
  anthropicProfile?: string;
  /** Proxy mode: profile OpenAI-compatible clients use through the VM's local klav-forward. */
  openaiProfile?: string;
  /** Proxy mode: profile whose credential Git HTTPS uses through the VM's local klav-forward. */
  gitProfile?: string;
  /** Proxy mode: CLI bindings merged over the global ones by name; `enabled: false` drops one. */
  cliBindings?: KlavCliBindings;
  /** For `klav.mode: "agent"`: Klav project path (e.g. "Work/my-app"). */
  project?: string;
  allow?: string[];
  deny?: string[];
  expires?: string;
  policyFile?: string;
}

export interface KlavGlobalConfig {
  /**
   * - "proxy" (recommended, ADR 0036 §4): sentinel acts as an issuer agent talking to local `klav-proxy serve`.
   *   Zero master password on sentinel; API keys never leave `klav-proxy`!
   * - "agent": provisions ephemeral Klav agents via `klav agent register/approve/revoke`.
   */
  mode: "proxy" | "agent";
  bin?: string;
  /** Proxy mode: KLAV_HOME of the Touch-ID-approved issuer agent on the proxy host. */
  issuerHome?: string;
  /** Proxy mode: issuer agent name (optional if only one agent exists in issuerHome). */
  issuerAgent?: string;
  /**
   * Proxy mode: loopback port of a self-hosted `klav-proxy serve` on the same host.
   * Optional: when omitted, the klav CLI uses its own default and, for an issuer whose
   * grant names Klav Cloud, routes directly to the hosted proxy (`proxy.klav.dev`).
   */
  proxyPort?: number;
  /** Proxy mode: default sandbox TTL (e.g. "8h"). */
  defaultTtl: string;
  /** Proxy mode: path on sentinel host to Linux x86_64 `klav-forward` binary installed into `baseSnapshot` during bake. */
  forwardBinaryPath?: string;
  /** Proxy mode: HTTPS URL of a Linux x86_64 `klav-forward` binary downloaded during `bake base`. */
  forwarderUrl?: string;
  /** Proxy mode: expected lowercase/uppercase SHA-256 hex digest (64 chars) of `forwarderUrl`. */
  forwarderSha256?: string;
  /** Proxy mode: profiles granted to every project sandbox before project-specific `profiles` are merged in. */
  profiles?: string[];
  /** Proxy mode: default profile Anthropic-compatible clients use when a project does not override it. */
  anthropicProfile?: string;
  /** Proxy mode: default profile OpenAI-compatible clients use when a project does not override it. */
  openaiProfile?: string;
  /** Proxy mode: default profile Git HTTPS uses when a project does not override it. */
  gitProfile?: string;
  /** Proxy mode: Git HTTPS hosts rewritten to the VM's local klav-forward (default `["github.com"]`). */
  gitHosts?: string[];
  /** Proxy mode: installed CLIs wired to their local klav-forward profile in every project sandbox. */
  cliBindings?: KlavCliBindings;
  /** Proxy mode: path on sentinel host to `klav-tailnet-up` script installed to `/usr/local/sbin/klav-tailnet-up` during bake. */
  tailnetUpScriptPath?: string;
  /**
   * Proxy mode (ADR 0042 §4): optional 0600 file containing `client_id=...` and `client_secret=...`
   * for a Tailscale OAuth client scoped strictly to `auth_keys` + `tag:klav-sandbox`.
   * Sentinel mints a single-use, ephemeral, preauthorized auth key per sandbox and runs `klav-tailnet-up`.
   */
  tailscaleOauthFile?: string;
  /** Tailscale tailnet name for key creation (default "-" = the OAuth client's own tailnet). */
  tailnetName?: string;
  /** Agent mode only: central Klav server HTTPS URL. */
  server?: string;
  email?: string;
  accountHome?: string;
  masterPassword?: string;
  linuxBinaryPath?: string;
  skillPath?: string;
  defaultAllow: string[];
  defaultDeny: string[];
  defaultExpires: string;
}

/** Default hook installed by OmarAlex24/ci-cache's sandbox installer and Boat environment connector. */
export const DEFAULT_CI_CACHE_HOOK_PATH = "/home/user/.ci-cache/ci-cache-hook.sh";
/** Default pinned OmarAlex24/ci-cache git tag for scripts/install-sandbox.sh. */
export const DEFAULT_CI_CACHE_REF = "v1.4.0";

export interface CiCacheGlobalConfig {
  /** Base ci-cache Worker URL (`https://...`), inherited by projects that enable `ciCache`. */
  url?: string;
  /** Local 0600 `keys.env` file holding `CI_CACHE_SANDBOX_KEY_<REPO>=sk_...` entries (never put `sk_` keys in sentinel.yaml). */
  keysFile?: string;
  /** Pinned `OmarAlex24/ci-cache` git tag or commit SHA for `scripts/install-sandbox.sh` (default `"v1.4.0"`). */
  ref?: string;
  /** Optional default sandbox key label (e.g. "instabox" on a multi-env entry -> `CI_CACHE_SANDBOX_KEY_<REPO>__INSTABOX`). */
  label?: string;
}

export interface CiCacheConfig {
  /** Must be true to enable the integration; false (or an object without it) leaves bashEnv untouched. */
  enabled?: boolean;
  /** Absolute hook path inside the VM (same safety rules as `bashEnv`). */
  hookPath?: string;
  /** Optional per-project ci-cache Worker URL override (`https://...`). */
  url?: string;
  /** Optional sandbox key label matching `mint-sandbox-key.sh` (e.g. "instabox" -> `CI_CACHE_SANDBOX_KEY_<REPO>__INSTABOX`). */
  label?: string;
  /** Optional explicit variable name in `ciCache.keysFile` or `process.env` (e.g. `CI_CACHE_SANDBOX_KEY_MY_APP`). */
  keyEnv?: string;
  /** Optional per-project pinned `OmarAlex24/ci-cache` tag or commit SHA override. */
  ref?: string;
}

export interface ResolvedProjectCiCache {
  hookPath: string;
  ref: string;
  keyEnv: string;
  url?: string;
  key?: string;
}

const CI_CACHE_GLOBAL_KEYS = ["url", "keysFile", "ref", "label"] as const;
const CI_CACHE_PROJECT_KEYS = ["enabled", "hookPath", "url", "label", "keyEnv", "ref"] as const;
const CI_CACHE_SECRET_KEYS = new Set(["key", "sandboxKey", "token", "secret", "apiKey"]);
const CI_CACHE_SECRET_VALUE_RE = /(?:^|[^A-Za-z0-9])sk_/;
const CI_CACHE_REF_RE = /^[A-Za-z0-9._/-]+$/;
const CI_CACHE_LABEL_RE = /^[A-Za-z0-9._-]+$/;
const CI_CACHE_KEY_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CI_CACHE_ENV_UNSAFE_RE = /[\s\x00-\x1f\x7f-\x9f"'\\$`;&|<>()#?*[\]{}]/;

function rejectCiCacheSecretValue(value: string, label: string): void {
  if (CI_CACHE_SECRET_VALUE_RE.test(value)) {
    throw new Error(
      `${label} must not contain an sk_ sandbox key; store ci-cache keys in ciCache.keysFile (0600) or environment variables instead of sentinel.yaml`,
    );
  }
}

function isValidCiCacheKey(value: string | undefined): value is string {
  return typeof value === "string" && value.startsWith("sk_") && value.length > 3 && !CI_CACHE_ENV_UNSAFE_RE.test(value);
}

function isValidCiCacheRuntimeUrl(value: string | undefined): value is string {
  if (typeof value !== "string" || value.length === 0 || CI_CACHE_ENV_UNSAFE_RE.test(value)) return false;
  if (!value.startsWith("https://")) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

function validateCiCacheUrl(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be an https:// URL without whitespace or control characters`);
  }
  rejectCiCacheSecretValue(value, label);
  if (!isValidCiCacheRuntimeUrl(value)) {
    throw new Error(`${label} must be an https:// URL without whitespace, control characters, credentials, or shell metacharacters`);
  }
  return value.replace(/\/+$/, "");
}

function validateCiCacheRef(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a non-empty OmarAlex24/ci-cache git tag or commit SHA`);
  }
  rejectCiCacheSecretValue(value, label);
  if (!CI_CACHE_REF_RE.test(value) || value.includes("..") || value.startsWith("/") || value.endsWith("/")) {
    throw new Error(`${label} must match [A-Za-z0-9._/-]+ without ".." or leading/trailing "/"`);
  }
  return value;
}

function validateCiCacheLabel(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a non-empty string`);
  }
  rejectCiCacheSecretValue(value, label);
  if (!CI_CACHE_LABEL_RE.test(value)) {
    throw new Error(`${label} must contain only letters, digits, ".", "_" and "-"`);
  }
  return value;
}

function validateCiCacheKeyEnv(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be an environment variable name`);
  }
  rejectCiCacheSecretValue(value, label);
  if (!CI_CACHE_KEY_ENV_RE.test(value)) {
    throw new Error(`${label} must be a valid environment variable name (e.g. CI_CACHE_SANDBOX_KEY_MY_APP)`);
  }
  return value;
}

function validateCiCacheKeysFile(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label} must be a non-empty file path without control characters`);
  }
  rejectCiCacheSecretValue(value, label);
  return resolve(expandLocalHome(value.trim()));
}

function parseCiCacheGlobalConfig(rawValue: unknown, pathPrefix: string): CiCacheGlobalConfig | undefined {
  if (rawValue === undefined || rawValue === null) return undefined;
  if (typeof rawValue !== "object" || Array.isArray(rawValue)) {
    throw new Error(`Config "${pathPrefix}" must be an object with url, keysFile and/or ref`);
  }
  const raw = rawValue as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (CI_CACHE_SECRET_KEYS.has(key)) {
      throw new Error(
        `Config "${pathPrefix}.${key}" is not allowed: never store ci-cache sandbox keys in sentinel.yaml; use ${pathPrefix}.keysFile (0600) or environment variables`,
      );
    }
    if (!(CI_CACHE_GLOBAL_KEYS as readonly string[]).includes(key)) {
      throw new Error(`Config "${pathPrefix}.${key}" is not a known ciCache setting`);
    }
  }
  const url = raw.url !== undefined ? validateCiCacheUrl(raw.url, `Config "${pathPrefix}.url"`) : undefined;
  const keysFile = raw.keysFile !== undefined ? validateCiCacheKeysFile(raw.keysFile, `Config "${pathPrefix}.keysFile"`) : undefined;
  const ref = raw.ref !== undefined ? validateCiCacheRef(raw.ref, `Config "${pathPrefix}.ref"`) : undefined;
  const label = raw.label !== undefined ? validateCiCacheLabel(raw.label, `Config "${pathPrefix}.label"`) : undefined;
  if (url === undefined && keysFile === undefined && ref === undefined && label === undefined) return undefined;
  return {
    ...(url !== undefined ? { url } : {}),
    ...(keysFile !== undefined ? { keysFile } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}

function parseProjectCiCacheConfig(rawValue: unknown, projectKey: string): boolean | CiCacheConfig {
  if (typeof rawValue === "boolean") return rawValue;
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    throw new Error(`Project "${projectKey}": \`ciCache\` must be true, false, or an object with enabled and/or hookPath`);
  }
  const raw = rawValue as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (CI_CACHE_SECRET_KEYS.has(key)) {
      throw new Error(
        `Project "${projectKey}": \`ciCache.${key}\` is not allowed: never store ci-cache sandbox keys in sentinel.yaml; use ciCache.keysFile (0600) or environment variables`,
      );
    }
    if (!(CI_CACHE_PROJECT_KEYS as readonly string[]).includes(key)) {
      throw new Error(`Project "${projectKey}": \`ciCache.${key}\` is not a known ciCache setting`);
    }
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new Error(`Project "${projectKey}": \`ciCache.enabled\` must be true or false`);
  }
  if (raw.hookPath !== undefined) {
    if (typeof raw.hookPath === "string") rejectCiCacheSecretValue(raw.hookPath, `Project "${projectKey}": \`ciCache.hookPath\``);
    validateBashEnvPath(raw.hookPath, `Project "${projectKey}": \`ciCache.hookPath\``);
  }
  const url = raw.url !== undefined ? validateCiCacheUrl(raw.url, `Project "${projectKey}": \`ciCache.url\``) : undefined;
  const label = raw.label !== undefined ? validateCiCacheLabel(raw.label, `Project "${projectKey}": \`ciCache.label\``) : undefined;
  const keyEnv = raw.keyEnv !== undefined ? validateCiCacheKeyEnv(raw.keyEnv, `Project "${projectKey}": \`ciCache.keyEnv\``) : undefined;
  const ref = raw.ref !== undefined ? validateCiCacheRef(raw.ref, `Project "${projectKey}": \`ciCache.ref\``) : undefined;
  return {
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    ...(raw.hookPath !== undefined ? { hookPath: raw.hookPath } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(keyEnv !== undefined ? { keyEnv } : {}),
    ...(ref !== undefined ? { ref } : {}),
  };
}

/** Default pinned OmarAlex24/kontext release tag. */
export const DEFAULT_KONTEXT_VERSION = "v0.8.0";

/** Project memory (OmarAlex24/kontext) in the chat VMs of the repositories listed in `tokensFile`. */
export interface KontextConfig {
  /** The kontext sync server (`https://...`). */
  server: string;
  /** Local 0600 file with one `owner/repo=kxt1....` line per repository: owner tokens, never in sentinel.yaml. */
  tokensFile: string;
  /** Pinned release tag (default `DEFAULT_KONTEXT_VERSION`). */
  version: string;
}

function parseKontextConfig(rawValue: unknown): KontextConfig | undefined {
  if (rawValue === undefined || rawValue === null) return undefined;
  if (typeof rawValue !== "object" || Array.isArray(rawValue)) {
    throw new Error('Config "kontext" must be an object with server and tokensFile');
  }
  const { server, tokensFile, version = DEFAULT_KONTEXT_VERSION, ...unknown } = rawValue as Record<string, unknown>;
  if (JSON.stringify(rawValue).includes("kxt1.")) {
    throw new Error('Config "kontext" must not contain a kontext token; store them in kontext.tokensFile (0600)');
  }
  const extra = Object.keys(unknown)[0];
  if (extra !== undefined) throw new Error(`Config "kontext.${extra}" is not a known kontext setting`);
  if (typeof server !== "string" || !isValidCiCacheRuntimeUrl(server)) {
    throw new Error('Config "kontext.server" must be an https:// URL without credentials');
  }
  if (typeof tokensFile !== "string" || tokensFile.trim().length === 0 || /[\x00-\x1f\x7f]/.test(tokensFile)) {
    throw new Error('Config "kontext.tokensFile" must be a non-empty file path without control characters');
  }
  if (typeof version !== "string" || !/^v\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('Config "kontext.version" must be a release tag such as v0.6.0');
  }
  return { server: server.replace(/\/+$/, ""), tokensFile: resolve(expandLocalHome(tokensFile.trim())), version };
}

function ciCacheUpperIdent(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

function deriveCiCacheRepoName(repo: string | undefined, projectKey: string): string {
  const raw = repo?.trim();
  if (raw) {
    const trimmed = raw.replace(/\/+$/, "");
    const lastSegment = trimmed.split(/[/:]/).pop() ?? "";
    const withoutGit = lastSegment.replace(/\.git$/i, "");
    if (withoutGit) return withoutGit;
  }
  return projectKey;
}

/** Matches OmarAlex24/ci-cache's `mint-sandbox-key.sh` / `connect-sandbox.sh` variable naming. */
export function deriveCiCacheKeyEnv(repo: string | undefined, projectKey: string, label?: string): string {
  const base = `CI_CACHE_SANDBOX_KEY_${ciCacheUpperIdent(deriveCiCacheRepoName(repo, projectKey))}`;
  const normalizedLabel = label?.trim();
  if (normalizedLabel && normalizedLabel !== "sandbox") {
    return `${base}__${ciCacheUpperIdent(normalizedLabel)}`;
  }
  return base;
}

function readCiCacheKeyFromFile(keysFile: string, keyEnv: string): string | undefined {
  if (!existsSync(keysFile)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(keysFile, "utf8");
  } catch {
    return undefined;
  }
  let found: string | undefined;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice("export ".length).trimStart() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const name = body.slice(0, eq).trim();
    if (name !== keyEnv) continue;
    let value = body.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))) {
      value = value.slice(1, -1);
    }
    found = value;
  }
  return isValidCiCacheKey(found) ? found : undefined;
}

export function isProjectCiCacheEnabled(project: Pick<ProjectConfig, "ciCache"> | undefined): boolean {
  if (!project?.ciCache) return false;
  if (project.ciCache === true) return true;
  return typeof project.ciCache === "object" && !Array.isArray(project.ciCache) && project.ciCache.enabled === true;
}

/** Returns the pinned ci-cache ref to install during `bake base`, or undefined when unused. */
export function resolveBaseBakeCiCacheRef(
  config: Pick<SentinelConfig, "ciCache" | "projects">,
  projects: Record<string, Pick<ProjectConfig, "ciCache">> = config.projects,
): string | undefined {
  if (config.ciCache?.ref) return config.ciCache.ref;
  if (Object.values(projects).some((proj) => isProjectCiCacheEnabled(proj))) {
    return DEFAULT_CI_CACHE_REF;
  }
  return undefined;
}

/**
 * Resolves effective ci-cache settings for a project chat VM, or null when ciCache is disabled.
 * Reads `sk_...` sandbox keys from `config.ciCache.keysFile` (0600) with fallback to `env[keyEnv]`,
 * and never logs or echoes key values.
 */
export function resolveProjectCiCache(
  config: Pick<SentinelConfig, "ciCache">,
  project: Pick<ProjectConfig, "ciCache" | "repo"> | undefined,
  projectKey: string,
  env: Record<string, string | undefined> = process.env,
): ResolvedProjectCiCache | null {
  if (!isProjectCiCacheEnabled(project)) return null;
  const projCfg = project!.ciCache && typeof project!.ciCache === "object" ? project!.ciCache : undefined;
  const hookPath = projCfg?.hookPath ?? DEFAULT_CI_CACHE_HOOK_PATH;
  const rawRef = projCfg?.ref ?? config.ciCache?.ref ?? DEFAULT_CI_CACHE_REF;
  const ref =
    typeof rawRef === "string" && CI_CACHE_REF_RE.test(rawRef) && !rawRef.includes("..") && !rawRef.startsWith("/") && !rawRef.endsWith("/")
      ? rawRef
      : DEFAULT_CI_CACHE_REF;
  const keyEnv = projCfg?.keyEnv ?? deriveCiCacheKeyEnv(project?.repo, projectKey, projCfg?.label ?? config.ciCache?.label);
  const rawUrl = (projCfg?.url ?? config.ciCache?.url ?? env.CI_CACHE_URL)?.trim();
  const url = isValidCiCacheRuntimeUrl(rawUrl) ? rawUrl.replace(/\/+$/, "") : undefined;
  const fileKey = config.ciCache?.keysFile ? readCiCacheKeyFromFile(config.ciCache.keysFile, keyEnv) : undefined;
  const envKeyRaw = env[keyEnv]?.trim();
  const key = fileKey ?? (isValidCiCacheKey(envKeyRaw) ? envKeyRaw : undefined);
  return {
    hookPath,
    ref,
    keyEnv,
    ...(url ? { url } : {}),
    ...(key ? { key } : {}),
  };
}

/** Formats the 0600 tmpfs boot env file consumed by systemd EnvironmentFile= and POSIX shell sourcing. */
export function formatCiCacheBootEnv(url: string, key: string): string {
  if (!isValidCiCacheRuntimeUrl(url)) {
    throw new Error("Invalid ci-cache URL for boot staging");
  }
  if (!isValidCiCacheKey(key)) {
    throw new Error("Invalid ci-cache sandbox key for boot staging");
  }
  return `CI_CACHE_URL=${url.replace(/\/+$/, "")}\nCI_CACHE_SANDBOX_KEY=${key}\n`;
}

/** Effective BASH_ENV path of a project: explicit `bashEnv` wins; otherwise enabled ciCache supplies its hook. */
export function resolveProjectBashEnv(project: Pick<ProjectConfig, "bashEnv" | "ciCache"> | undefined): string | undefined {
  if (!project) return undefined;
  if (project.bashEnv !== undefined) return project.bashEnv;
  if (project.ciCache === true) return DEFAULT_CI_CACHE_HOOK_PATH;
  if (project.ciCache && typeof project.ciCache === "object" && !Array.isArray(project.ciCache) && project.ciCache.enabled === true) {
    return project.ciCache.hookPath ?? DEFAULT_CI_CACHE_HOOK_PATH;
  }
  return undefined;
}

export interface ProjectConfig {
  snapshot: string;
  size?: string;
  /** Hub-owned project kind: `scratch` is T3's "No project", `local` a Hub-created folder without a remote. */
  kind?: "scratch" | "local";
  /** Display title for Hub-created local/scratch projects (config-file projects use their key). */
  title?: string;
  /** Named Boat environment used only when creating brand-new chat VMs (not bakes or resumed VMs); it must already exist in Boat. */
  boatEnvironment?: string;
  /** Absolute path inside the VM sourced by every non-interactive bash through `BASH_ENV`; the file may be supplied later by the Boat environment. */
  bashEnv?: string;
  /** Opt-in OmarAlex24/ci-cache shell integration; resolves `bashEnv` when enabled and no explicit `bashEnv` is set. */
  ciCache?: boolean | CiCacheConfig;
  repo?: string;
  workdir: string;
  registerProject?: boolean;
  /** Default provider & model used when `sentinel_spawn` is called with `prompt` alone. */
  defaultProvider?: string;
  defaultModel?: string;
  bakeCmd?: string;
  bootCmd?: string;
  envFile?: string;
  envTarget?: string;
  klav?: ProjectKlavConfig;
  /** Per-repo automatic VM upsizing override; `false` disables it even when `boat.autoUpsize` is set. */
  autoUpsize?: AutoUpsizeConfig | false;
  /** Per-repo runaway-command auto-kill override; `false` disables the default-enabled safety net. */
  autoKillRunaway?: AutoKillRunawayConfig | false;
  /** Per-repo disk auto-grow override (fields override `boat.autoGrowDisk`); `false` disables it for this repo. */
  autoGrowDisk?: AutoGrowDiskConfig | false;
  bakeHourUtc?: number;
  /**
   * Hub chats (default true): a new chat VM moves `workdir` to the remote's default branch before
   * T3 starts, discarding what the snapshot's bake left. Resumed VMs are never touched.
   */
  syncToRemoteOnStart?: boolean;
  /** Overrides the top-level `git` identity for this project's VMs (field by field). */
  git?: GitIdentityConfig;
}

export interface InjectFileConfig {
  /** Local file on sentinel host (never baked into snapshots). */
  from: string;
  /** Remote path inside each spawned Boat VM (e.g. "~/.claude/settings.json"). */
  to: string;
  /** Optional chmod octal mode (default "600"). */
  mode?: string;
}

export interface LlmProxyConfig {
  /** Hostname exposed via Cloudflare Tunnel wildcard (e.g. "boat-llm.example.com"). */
  host: string;
  /** Private LAN / Tailscale upstream LLM API URL reachable from sentinel (e.g. "http://192.168.1.248:8317"). */
  upstreamUrl: string;
  /** Real upstream API key/token — stays strictly on sentinel; VMs receive a per-sandbox ephemeral token! */
  upstreamApiKey: string;
}

export interface UpstreamMcpServerConfig {
  /** Streamable HTTP MCP server URL (e.g. "https://connect.composio.dev/mcp"). */
  url: string;
  /** Secret headers injected by Sentinel on every forwarded request (never sent to VMs). */
  headers?: Record<string, string>;
}

export interface McpProxyConfig {
  /** Hostname exposed via Cloudflare Tunnel wildcard (e.g. "boat-mcp.example.com"). */
  host: string;
  /** Named upstream MCP servers (e.g. `composio`, `linear`, `klav`), routed at `https://<host>/<name>`. */
  servers: Record<string, UpstreamMcpServerConfig>;
}

export interface HubPreviewConfig {
  /** "desktop-proxy": native Electron <webview> via lazy port gateway. "server": VM JPEG stream (default when omitted for backwards compatibility). */
  mode: "desktop-proxy" | "server";
  /** Optional Cloudflare Edge Worker base host (single-level zone such as "example.com" or "preview-example.net", never a nested subdomain) */
  edgeWorkerHost?: string;
  /** Shared secret with workers/preview-edge (NEVER a Cloudflare API key). */
  edgeWorkerSecret?: string;
  /** Cap upstream server-browser screencast maxWidth (0 or omitted = no cap). */
  streamMaxWidth?: number;
  /** Cap upstream server-browser screencast maxHeight (0 or omitted = no cap). */
  streamMaxHeight?: number;
  /** Cap/inject upstream server-browser JPEG quality 1..100 (0 or omitted = T3 default). */
  streamQuality?: number;
  /** Enable hover mouse-move and wheel coalescing on server-browser streams. */
  coalesceInput?: boolean;
  /**
   * In `desktop-proxy` mode, project agent-opened `runtime: "server"` preview tabs to native
   * `runtime: "desktop"` Electron webview tabs pointing at the gateway URL (default `true`).
   * Inside the VM the tab remains `runtime: "server"` so agent automation keeps working.
   */
  projectAgentTabs?: boolean;
}

export interface HubIngressConfig {
  origins: readonly string[];
  pairingOrigin: string;
  forwardWatchdog?: boolean;
}

export interface HubConfig {
  /** Public hostname for the single unified T3 Environment multiplexer (e.g. "boat.example.com"). */
  host: string;
  /** Display label shown in T3 Code's Environments list (default "Boat"). */
  label: string;
  /** Maximum concurrent live Boat VMs managed by the Hub (default 10). */
  maxSandboxes: number;
  /** Maximum parked (settled) VMs kept stopped in Boat (default 8; 0 disables the count cap). Oldest parked VMs retire to read-only when exceeded. */
  maxParkedSandboxes?: number;
  /**
   * Automatically archive (destroy Boat VM + remove from sidebar) unpinned Hub sandboxes that have
   * been idle-sleeping for at least this many hours (`0` disables, default `0`).
   */
  autoArchiveAfterHours?: number;
  /**
   * When `true` and launching a new chat (or waking a parked chat) hits `hub.maxSandboxes`,
   * automatically archive the oldest unpinned sleeping sandbox(es) to free a slot instead of failing.
   */
  autoArchiveOnLimit?: boolean;
  /**
   * Before a chat VM stops, copy the Git work it has not pushed to `<stateDir>/rescues/` (default `true`),
   * so deleting that VM later loses none of it. See `work-rescue.ts`.
   */
  rescueUnsavedWork?: boolean;
  /** Optional preview routing and server-browser stream tuning. */
  preview?: HubPreviewConfig;
  /** Thresholds of the VM health log (observational only); each one falls back to its default. */
  vmHealth?: Partial<VmHealthThresholds>;
  ingress?: HubIngressConfig;
  /** Lets chats reach the Hub's other projects and chats (off when omitted). Read it with `resolveHubSelfLink`. */
  selfLink?: HubSelfLinkConfig;
  /** Shares environments linked to the Hub with its chats (off when omitted). Read it with `resolveHubSharedPeerLinks`. */
  sharedPeerLinks?: HubSharedPeerLinksConfig;
}

/** Access a self-link may be given: reading chats, or also launching and messaging them. */
export const HUB_SELF_LINK_ACCESS_LEVELS = ["read-only", "full-access"] as const;
export type HubSelfLinkAccess = (typeof HUB_SELF_LINK_ACCESS_LEVELS)[number];

/** `hub.selfLink` as written; `true` and `false` are `{ enabled }`. */
export interface HubSelfLinkConfig {
  enabled?: boolean;
  access?: HubSelfLinkAccess;
  label?: string;
}

export interface ResolvedHubSelfLink {
  access: HubSelfLinkAccess;
  /** Name agents see for the link (`t3_environment_links`). */
  label: string;
}

/** The self-link in effect, or null while it is off (the default). A block without `enabled` turns it on. */
export function resolveHubSelfLink(config: Pick<SentinelConfig, "hub">): ResolvedHubSelfLink | null {
  const raw = config.hub?.selfLink;
  if (!raw || raw.enabled === false) return null;
  return { access: raw.access ?? "full-access", label: raw.label ?? `${config.hub!.label} (all projects)` };
}

/** `hub.sharedPeerLinks` as written; `true` and `false` are `{ enabled }`. */
export interface HubSharedPeerLinksConfig {
  enabled?: boolean;
  /** Lets the Hub link a T3 that runs on Sentinel's own host; its loopback addresses are refused otherwise. */
  allowLoopback?: boolean;
}

export interface ResolvedHubSharedPeerLinks {
  allowLoopback: boolean;
}

/** The sharing in effect, or null while it is off (the default). A block without `enabled` turns it on. */
export function resolveHubSharedPeerLinks(config: Pick<SentinelConfig, "hub">): ResolvedHubSharedPeerLinks | null {
  const raw = config.hub?.sharedPeerLinks;
  if (!raw || raw.enabled === false) return null;
  return { allowLoopback: raw.allowLoopback === true };
}

export type SandboxProviderConfig =
  | { type: "boat" }
  | {
      /** Zero-CLI Boat REST API provider (`https://boat.dev/api/v1`) with Sign in with Boat OAuth 2 + PKCE or API key. */
      type: "boat-api";
      /** Boat OAuth App client ID (`boatapp_...`) for "Sign in with Boat" (falls back to `BOAT_OAUTH_CLIENT_ID`). */
      clientId?: string;
      /** Boat OAuth App client secret (optional for PKCE-only apps; falls back to `BOAT_OAUTH_CLIENT_SECRET`). */
      clientSecret?: string;
      /** OAuth callback URL (default `https://<controlHost>/auth/boat/callback`). */
      redirectUri?: string;
      /** Optional custom OAuth scopes (defaults to Sentinel's minimum-privilege scope set). */
      scopes?: string[];
      /** Optional static scoped Boat API key (`boat_...`, falls back to `BOAT_API_KEY`). */
      apiKey?: string;
      /** Optional default Boat organization id/slug (`X-Boat-Org`). */
      org?: string;
      baseUrl?: string;
      oauthBaseUrl?: string;
    }
  | {
      type: "sandbox-sdk";
      /** Adapter name in `@opencoredev/sandbox-sdk/<adapter>` (e.g. daytona, e2b, docker, vercel, upstash, railway, freestyle, boxd). */
      adapter: string;
      options?: Record<string, unknown>;
      sizeMap?: Record<string, unknown>;
      sentinelLabel?: string;
    }
  | {
      /** Celesto (celesto.ai) cloud computers over the REST API. No snapshots: T3 installs at boot. */
      type: "celesto";
      /** Resolved API key (`provider.apiKey`, else env `CELESTO_API_KEY`); empty when neither is set. */
      apiKey: string;
      baseUrl?: string;
      /** Computer template (default "coding-agent"). */
      templateId?: string;
      /** User T3 and every exec run as (default "ohm"; never root, Claude Code refuses root). */
      user?: string;
      /** Extra Sentinel size name -> Celesto `size_id` mappings (defaults: default->standard, medium/large->large). */
      sizeMap?: Record<string, string>;
    }
  | {
      /** InstaBox (instabox.sh) machines over the REST API, with suspend/resume and snapshots. */
      type: "instabox";
      /** Resolved API key (`provider.apiKey`, else env `INSTABOX_API_KEY`); empty when neither is set. */
      apiKey: string;
      /** API host (default `https://api.instabox.sh`; a trailing `/v1` is accepted). */
      baseUrl?: string;
      /** Machine template (default "agent-browser"). */
      templateId?: string;
      /** Default access for exposed preview ports (default "private"). */
      portAccess?: "private" | "public";
      /** Extra Sentinel size mappings, either aliases or explicit InstaBox `{ vcpus, memMiB }` specs. */
      sizeMap?: Record<string, string | { vcpus: number; memMiB: number }>;
      /** Idle auto-suspend in whole minutes: 5-30, or 0 where the InstaBox plan allows always-on. */
      idleSuspendMinutes?: number;
    }
  | DockerProviderConfig
  | PoolProviderConfig;

/** Several ordered backends behind one environment, with spillover and failover between them. */
export interface PoolProviderConfig {
  type: "pool";
  strategy: PoolStrategy;
  /** Seconds a backend that failed to create a sandbox is skipped (0: never skipped). */
  cooldownSecs: number;
  backends: PoolBackendConfig[];
}

export interface PoolBackendConfig {
  /** Prefix of its sandbox IDs (`<id>__<backend sandbox id>`): renaming it orphans its sandboxes. */
  id: string;
  /** Live sandboxes it may hold before new ones go to the next backend (no cap when omitted). */
  maxActive?: number;
  /** False: no new sandboxes; the ones it already has keep working. */
  enabled: boolean;
  /** Roles it accepts; all when omitted. */
  roles?: PoolRole[];
  /** Idle seconds before its sandboxes sleep (0: never); `boat.sleepAfterSecs` when omitted. */
  sleepAfterSecs?: number;
  provider: Exclude<SandboxProviderConfig, PoolProviderConfig>;
}

export interface CloudflareAccessConfig {
  /** Your Cloudflare Zero Trust team domain (e.g. "your-team.cloudflareaccess.com"). */
  teamDomain: string;
  /** Application Audience (AUD) tag from Cloudflare Zero Trust -> Access -> Applications. */
  aud: string;
  /** Optional email allow-list checked in addition to Cloudflare Access policy. */
  allowedEmails?: string[];
}

export interface DashboardAuthConfig {
  /** Enable built-in Better Auth + SQLite login for the Sentinel dashboard (default true). */
  enabled?: boolean;
  /** Optional explicit Better Auth signing secret (defaults to a key derived from `controlSecret`). */
  secret?: string;
  /** Optional email allow-list for dashboard accounts (otherwise first registered user becomes the sole owner). */
  allowedEmails?: string[];
  /** Allow multiple users to sign up on the dashboard (default false: single-owner lock). */
  allowSignUp?: boolean;
  /** Optional public base URL for Better Auth callbacks (default `https://<controlHost>`). */
  baseUrl?: string;
}

export interface SecurityConfig {
  /** Optional cryptographic Cloudflare Access JWT verification on `controlHost` (except `/internal/watchdog` and `/health`). */
  cloudflareAccess?: CloudflareAccessConfig;
  /** Built-in Better Auth + SQLite session auth for the Control Plane dashboard (Sign in with Boat + Email/Password). */
  dashboardAuth?: DashboardAuthConfig;
  /** Disable built-in auth failure rate limiting (default false). */
  disableRateLimit?: boolean;
}

export interface SelfUpdateConfig {
  /** Periodically check git remote for new Sentinel versions (default `true`). */
  enabled?: boolean;
  /** Automatically fast-forward pull + restart when clean on `branch` and no bakes/spawns are active (default `true`). */
  autoApply?: boolean;
  /** Git remote name (default `"origin"`). */
  remote?: string;
  /** Git branch to track (default `"main"`). */
  branch?: string;
  /** How often to check for updates, in minutes (default `60`, minimum `5`). */
  checkIntervalMinutes?: number;
}

/** Optional host-side sync of the canonical agent-config repository whose `dist/boat/home` feeds `boat.syncDirs`. */
export interface AgentConfigSyncConfig {
  /** Opt-in background sync (default false; never on a VM boot path). */
  enabled?: boolean;
  /** Local clean checkout of the canonical agent-config repository. Required when `enabled` is true. */
  repoDir?: string;
  /** Git remote name (default `"origin"`). */
  remote?: string;
  /** Git branch to track (default `"main"`). */
  branch?: string;
  /** Command that atomically rebuilds `dist/boat/home` (default `"bun run build"`). */
  buildCmd?: string;
  /** How often to check for updates, in minutes (default `5`, minimum `5`). */
  checkIntervalMinutes?: number;
}

export interface T3Config {
  /** Exact T3 semver to pin (recommended, e.g. "0.0.48") or "latest". */
  version: string;
  channel: "stable" | "nightly";
  /** Default false: update cleanly during bake rather than mutating a live chat VM mid-session. */
  autoUpdateOnWake: boolean;
  /** Optional JSON file on sentinel merged into `~/.t3/userdata/settings.json` on every VM boot (inherits providers & preferences). */
  settingsFile?: string;
  /** Optional ACP Registry agent IDs to pre-prepare into `baseSnapshot` during `bake base` (e.g. ["devin"]); every bake verifies them. */
  prepareAcpAgents?: string[];
  /** Optional managed provider instance IDs to pre-install into `baseSnapshot` during `bake base` (e.g. ["antigravity"]); every bake verifies them. */
  installProviders?: string[];
  /** Pre-install T3's pinned server browser into `baseSnapshot` during `bake base` (default false). */
  preinstallBrowser?: boolean;
  /**
   * Optional provider instance IDs whose sign-in is kept across chat VMs (e.g. ["antigravity", "acpRegistry_devin", "codex"]).
   * The credential file is captured from a signed-in VM into `<stateDir>/credentials/<instanceId>/`
   * (0600) and copied into every new VM; never into snapshots. Supported: driver antigravity, driver
   * codex, and driver acpRegistry with agentId devin (see `DRIVER_CREDENTIALS`).
   */
  persistProviderSessions?: string[];
}

export interface BoatConfig {
  bin?: string;
  /** Exposure mode for Boat's hosted port 3773: "public" (default, protected by T3 Bearer token) or "private" (Boat token/cookie-gated). */
  hostVisibility?: "public" | "private";
  defaultSize: string;
  baseSnapshot: string;
  /** Optional starting Boat snapshot when baking `baseSnapshot` (e.g. a Klav template like `klav-sandbox-4ff6ca3a`). */
  baseFrom?: string;
  /** Optional shell command run during `bake base` (e.g. install dormant `tailscale`, `northflank` CLI, etc.). */
  baseBakeCmd?: string;
  baseBakeHourUtc?: number;
  /** Idle seconds before a sandbox sleeps; 0 never sleeps on idle (archive and settle cleanup still applies). */
  sleepAfterSecs: number;
  archiveGraceSecs: number;
  /** Trigger cleanup when chats are `archived` or `archived-or-settled`. */
  deleteWhen: "archived" | "archived-or-settled";
  /** Action on archive: `delete` immediately (after grace) or `stop` (keeps disk up to 14d). */
  archiveAction: "delete" | "stop";
  /**
   * Hub only, with `deleteWhen: archived-or-settled`: what happens to a chat VM whose chats are all
   * settled but not all archived or deleted. `park` (default) stops it like an idle sleep and keeps
   * the chat in the sidebar; it does not count toward `hub.maxSandboxes` and wakes only when the chat
   * is continued (kept up to `parkedTtlHours` and `hub.maxParkedSandboxes`, then deleted in Boat and
   * kept read only). `delete` deletes it.
   */
  settleAction: "park" | "delete";
  /**
   * Hub only: hours to keep a parked (settled) VM stopped before deleting it in Boat and marking its
   * chat read only (default 48 = 2 days; Boat itself drops stopped VM disks after 14 days / 336h).
   */
  parkedTtlHours?: number;
  reaperIntervalSecs: number;
  /** Safety cap in hours for sleeping sandboxes (0 = disabled, default 0 to prevent surprise data loss). */
  maxSleepingHours: number;
  sandboxPrefix: string;
  /** Optional files on sentinel uploaded into every spawned VM (never frozen into golden snapshots). */
  injectFiles: InjectFileConfig[];
  /**
   * Content-hashed directories synced from sentinel host (e.g. `~/.claude/skills` -> `~/.claude/skills`).
   * Baked into `baseSnapshot` with a SHA-256 manifest; new VMs upload ONLY changed/added files (0 bytes when unchanged).
   */
  syncDirs?: SyncDirConfig[];
  /** Global default automatic VM upsizing; undefined/false disables it unless a project overrides it. */
  autoUpsize?: AutoUpsizeConfig | false;
  /** Global runaway-command auto-kill settings; enabled with defaults when omitted, false disables it unless a project overrides it. */
  autoKillRunaway?: AutoKillRunawayConfig | false;
  /**
   * Global disk auto-grow settings; enabled with defaults when omitted on providers that can grow disks
   * (InstaBox), false disables it unless a project overrides it. Ignored on providers that cannot.
   */
  autoGrowDisk?: AutoGrowDiskConfig | false;
}

export type VmHealthConfig = Partial<VmHealthThresholds>;

export interface EnvironmentEntryConfig {
  /** Klav Git profile by GitHub owner, for repositories registered in this environment. */
  githubGitProfiles?: Record<string, string>;
  /** Override Git for named YAML projects in this environment only. */
  projectGitProfiles?: Record<string, string>;
  /** Default control target. The initial default inherits the legacy state and snapshot namespace. */
  default?: boolean;
  /** Public hostname for this environment's T3 Hub (e.g. "instabox.example.com"). */
  host: string;
  /** Display label shown in T3 Code & Dashboard (defaults to key). */
  label?: string;
  /** Optional explicit state directory. Other environments use environments/<id> under the root. */
  stateDir?: string;
  /** Sandbox provider backend for this environment (boat, boat-api, instabox, celesto, sandbox-sdk, docker, or a pool of them). */
  provider: SandboxProviderConfig;
  /** Optional overrides for Hub settings (inherits top-level `hub` defaults when omitted). */
  maxSandboxes?: number;
  maxParkedSandboxes?: number;
  autoArchiveAfterHours?: number;
  autoArchiveOnLimit?: boolean;
  rescueUnsavedWork?: boolean;
  ingress?: HubIngressConfig;
  preview?: HubPreviewConfig;
  vmHealth?: VmHealthConfig;
  /** Overrides `hub.selfLink` field by field. */
  selfLink?: HubSelfLinkConfig;
  /** Overrides `hub.sharedPeerLinks` field by field. */
  sharedPeerLinks?: HubSharedPeerLinksConfig;
  /** Optional per-environment overrides for `boat` (e.g. baseSnapshot, defaultSize, hostVisibility) or `t3`. */
  boat?: Partial<BoatConfig>;
  t3?: Partial<T3Config>;
  /** Optional per-environment overrides for `ciCache` (inherits top-level `ciCache` field by field). */
  ciCache?: CiCacheGlobalConfig;
}

export interface ResolvedEnvironmentConfig {
  id: string;
  label: string;
  host: string | null;
  isDefault: boolean;
  usesRootNamespace: boolean;
  config: SentinelConfig;
}

export interface SentinelConfig {
  domain: string;
  controlHost: string;
  listenHost: string;
  listenPort: number;
  stateDir: string;
  controlSecret: string;
  /**
   * Secret ownership mode. Omitted means "standalone" for backwards compatibility: sentinel's own
   * llmProxy/mcpProxy/project envFile mechanisms remain available. "klav" delegates LLM, MCP and
   * project environment secrets to Klav and rejects those competing standalone mechanisms.
   */
  secretsMode?: SecretsMode;
  notifyUrl?: string;
  t3: T3Config;
  boat: BoatConfig;
  klav?: KlavGlobalConfig;
  llmProxy?: LlmProxyConfig;
  /** Additional zero-trust LLM proxy hostnames sharing each sandbox's ephemeral `llmToken` without changing Claude's primary `ANTHROPIC_BASE_URL`. */
  extraLlmProxies?: LlmProxyConfig[];
  /** Optional zero-trust per-sandbox upstream MCP proxy (Composio / Klav / any Streamable HTTP MCP). */
  mcpProxy?: McpProxyConfig;
  /** Optional unified single-environment Hub multiplexer (1 T3 Environment -> N parallel Boat VMs, 1 chat = 1 VM). */
  hub?: HubConfig;
  /** Environment-local owner spellings for dynamic registration and case-sensitive Git rewrites. */
  githubGitProfiles?: EnvironmentEntryConfig["githubGitProfiles"];
  /** Optional isolated Hub environments hosted by this one Sentinel process. */
  environments?: Record<string, EnvironmentEntryConfig>;
  /** Optional modular sandbox provider backend (defaults to native Boat CLI when omitted). */
  provider?: SandboxProviderConfig;
  /** Optional link security hardening (Cloudflare Access JWT verification + rate limiting). */
  /** Optional automatic Sentinel self-update from git remote (defaults to enabled on clean `main` checkouts). */
  selfUpdate?: SelfUpdateConfig;
  /** Optional host-side canonical agent-config checkout sync (disabled unless explicitly enabled). */
  agentConfig?: AgentConfigSyncConfig;
  security?: SecurityConfig;
  /**
   * Wake behavior for sleeping slots:
   * - "manual" (default): returns 503 while asleep (zero phantom wakes, zero dropped frames); wake via dashboard/MCP/CLI
   * - "on-connect": transparently wakes the VM on incoming WS/HTTP connection and proxies once ready
   */
  wakePolicy: "manual" | "on-connect";
  /** Optional git author identity for every chat VM; `projects.<name>.git` overrides it. */
  git?: GitIdentityConfig;
  /** Optional global OmarAlex24/ci-cache defaults (Worker URL, 0600 keys.env path, pinned installer ref). */
  ciCache?: CiCacheGlobalConfig;
  /** Optional project memory in chat VMs (OmarAlex24/kontext). */
  kontext?: KontextConfig;
  slots: SlotConfig[];
  projects: Record<string, ProjectConfig>;
}

const SLOT_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const ENVIRONMENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const BOAT_ENVIRONMENT_NAME_RE = /^[A-Za-z0-9._-]+$/;
const BASH_ENV_UNSAFE_RE = /[\s\x00-\x1f\x7f-\x9f"'\\$%=]/;
const ENV_PLACEHOLDER_RE = /\$\{([A-Z0-9_]+)\}/g;

function validateBashEnvPath(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.startsWith("/") || BASH_ENV_UNSAFE_RE.test(value)) {
    throw new Error(
      `${label} must be an absolute path safe for a systemd Environment= line (no whitespace or control characters, quotes, backslashes, "=", "$" or "%")`,
    );
  }
}

export function expandEnvPlaceholders(raw: string, env: Record<string, string | undefined> = process.env): string {
  return raw.replace(ENV_PLACEHOLDER_RE, (full, name: string) => {
    const val = env[name];
    return val !== undefined ? val : full;
  });
}

export function effectiveSecretsMode(config: Pick<SentinelConfig, "secretsMode">): SecretsMode {
  return config.secretsMode ?? "standalone";
}

/** True when either the primary LLM proxy or at least one additional LLM proxy needs per-sandbox ephemeral tokens. */
export function hasAnyLlmProxy(config: Pick<SentinelConfig, "llmProxy" | "extraLlmProxies">): boolean {
  return !!config.llmProxy || (config.extraLlmProxies?.length ?? 0) > 0;
}

/** Public, non-secret summary of where secrets are delegated and which CLI sessions stay local. */
export function secretsModeStatus(config: Pick<SentinelConfig, "secretsMode" | "t3">): {
  mode: SecretsMode;
  localCliSessionPersistence: {
    active: boolean;
    providerInstances: string[];
  };
} {
  const providerInstances = [...(config.t3.persistProviderSessions ?? [])];
  return {
    mode: effectiveSecretsMode(config),
    localCliSessionPersistence: {
      active: providerInstances.length > 0,
      providerInstances,
    },
  };
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function validateKlavSecretsModeBoundaries(parsed: Record<string, unknown>, secretsMode: SecretsMode): void {
  if (secretsMode !== "klav") return;

  const rawKlav = parsed.klav;
  if (!rawKlav || typeof rawKlav !== "object" || Array.isArray(rawKlav)) {
    throw new Error(
      'Config secretsMode: "klav" requires top-level klav with mode: "proxy". Klav mode uses klav-proxy / Klav Sentinel, so no Klav master password is stored on sentinel; configure klav.mode: "proxy" or use secretsMode: "standalone".',
    );
  }
  const klav = rawKlav as Record<string, unknown>;
  if (klav.mode !== "proxy") {
    const got = typeof klav.mode === "string" ? ` (got "${klav.mode}")` : "";
    const agentDetail =
      klav.mode === "agent"
        ? ' klav.mode: "agent" stores the Klav master password in sentinel.yaml; migrate to klav-proxy / Klav Sentinel instead.'
        : "";
    throw new Error(
      `Config secretsMode: "klav" requires klav.mode: "proxy"${got}. Klav mode uses klav-proxy / Klav Sentinel, so no Klav master password is stored on sentinel.${agentDetail} Configure klav.mode: "proxy" or use secretsMode: "standalone".`,
    );
  }
  if (hasOwn(klav, "masterPassword")) {
    throw new Error(
      'Config conflict: secretsMode: "klav" does not allow klav.masterPassword. Remove it from sentinel.yaml; klav-proxy / Klav Sentinel owns the master secret and sentinel only needs an approved issuer agent.',
    );
  }
  if (hasOwn(parsed, "llmProxy")) {
    throw new Error(
      'Config conflict: secretsMode: "klav" cannot be combined with llmProxy. Remove llmProxy and configure klav.anthropicProfile / klav.openaiProfile (or projects.<name>.klav.anthropicProfile/openaiProfile) instead.',
    );
  }
  if (hasOwn(parsed, "extraLlmProxies")) {
    throw new Error(
      'Config conflict: secretsMode: "klav" cannot be combined with extraLlmProxies. Remove extraLlmProxies and configure klav.anthropicProfile / klav.openaiProfile (or projects.<name>.klav.anthropicProfile/openaiProfile) instead.',
    );
  }
  if (hasOwn(parsed, "mcpProxy")) {
    throw new Error(
      'Config conflict: secretsMode: "klav" cannot be combined with mcpProxy. Remove mcpProxy and configure remote MCP servers in Klav; sentinel already merges Klav\'s MCP gateway into T3 inside each VM.',
    );
  }

  const projects = parsed.projects;
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) return;
  for (const [name, rawProject] of Object.entries(projects as Record<string, unknown>)) {
    if (rawProject && typeof rawProject === "object" && !Array.isArray(rawProject) && hasOwn(rawProject, "envFile")) {
      throw new Error(
        `Config conflict: secretsMode: "klav" cannot be combined with projects.${name}.envFile. Remove envFile and manage project environment variables in Klav (klav.toml, environments, or sandbox profiles) instead of plaintext .env files.`,
      );
    }
  }
}

function parseLlmProxyEntry(raw: unknown, pathPrefix: string): LlmProxyConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Config "${pathPrefix}" must be an object with host, upstreamUrl and upstreamApiKey`);
  }
  const entry = raw as Partial<LlmProxyConfig>;
  return {
    host: requireString(entry.host, `${pathPrefix}.host`).replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase(),
    upstreamUrl: requireString(entry.upstreamUrl, `${pathPrefix}.upstreamUrl`).replace(/\/+$/, ""),
    upstreamApiKey: requireSecret(entry.upstreamApiKey, `${pathPrefix}.upstreamApiKey`),
  };
}

function parseHubPreviewConfig(rawValue: unknown, pathPrefix: string): HubPreviewConfig | undefined {
  if (rawValue === undefined) return undefined;
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    throw new Error(`Config "${pathPrefix}" must be an object`);
  }
  const raw = rawValue as Partial<HubPreviewConfig>;
  if (raw.mode !== undefined && raw.mode !== "server" && raw.mode !== "desktop-proxy") {
    throw new Error(`Invalid ${pathPrefix}.mode ${JSON.stringify(raw.mode)}: expected "server" or "desktop-proxy"`);
  }

  const hostSet = raw.edgeWorkerHost !== undefined && raw.edgeWorkerHost !== null && String(raw.edgeWorkerHost).trim() !== "";
  const secretSet = raw.edgeWorkerSecret !== undefined && raw.edgeWorkerSecret !== null && String(raw.edgeWorkerSecret).trim() !== "";
  if (hostSet !== secretSet) {
    throw new Error(`Config ${pathPrefix}.edgeWorkerHost and ${pathPrefix}.edgeWorkerSecret must be set together`);
  }
  const edgeWorkerHost = hostSet
    ? requireString(raw.edgeWorkerHost, `${pathPrefix}.edgeWorkerHost`).replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase()
    : undefined;
  const edgeWorkerSecret = secretSet ? requireSecret(raw.edgeWorkerSecret, `${pathPrefix}.edgeWorkerSecret`) : undefined;
  const streamMaxWidth = optionalPositiveInteger(raw.streamMaxWidth, `${pathPrefix}.streamMaxWidth`);
  const streamMaxHeight = optionalPositiveInteger(raw.streamMaxHeight, `${pathPrefix}.streamMaxHeight`);
  const streamQuality = optionalStreamQuality(raw.streamQuality);

  if (raw.projectAgentTabs !== undefined && typeof raw.projectAgentTabs !== "boolean") {
    throw new Error(`Config "${pathPrefix}.projectAgentTabs" must be true or false`);
  }

  return {
    mode: raw.mode === "desktop-proxy" ? "desktop-proxy" : "server",
    ...(edgeWorkerHost ? { edgeWorkerHost } : {}),
    ...(edgeWorkerSecret ? { edgeWorkerSecret } : {}),
    ...(streamMaxWidth !== undefined ? { streamMaxWidth } : {}),
    ...(streamMaxHeight !== undefined ? { streamMaxHeight } : {}),
    ...(streamQuality !== undefined ? { streamQuality } : {}),
    ...(raw.coalesceInput === true ? { coalesceInput: true } : {}),
    ...(raw.projectAgentTabs !== undefined ? { projectAgentTabs: raw.projectAgentTabs } : {}),
  };
}

function parseAutoArchiveHours(rawAutoArchiveHours: unknown, pathPrefix: string): number {
  let autoArchiveAfterHours = 0;
  if (rawAutoArchiveHours !== undefined && rawAutoArchiveHours !== null && rawAutoArchiveHours !== "") {
    const n = Number(rawAutoArchiveHours);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`Invalid ${pathPrefix}: expected a non-negative number, got ${JSON.stringify(rawAutoArchiveHours)}`);
    }
    autoArchiveAfterHours = n;
  }
  return autoArchiveAfterHours;
}

/** Parses and validates one modular sandbox provider block (shared by the root provider and every environment). */
export function parseProviderConfig(rawProvider: unknown, pathPrefix = "provider"): SandboxProviderConfig | undefined {
  if (rawProvider === undefined || rawProvider === null) return undefined;
  if (!rawProvider || typeof rawProvider !== "object" || Array.isArray(rawProvider)) {
    throw new Error(`Config "${pathPrefix}" must be an object`);
  }
  const raw = rawProvider as Record<string, unknown>;
  const validTypes = ["boat", "boat-api", "instabox", "celesto", "sandbox-sdk", "docker", "pool"] as const;
  if (raw.type !== undefined && !validTypes.includes(raw.type as (typeof validTypes)[number])) {
    throw new Error(
      `Config invalid: ${pathPrefix}.type ${JSON.stringify(raw.type)} is not a supported sandbox provider. Valid provider types: ${validTypes.join(", ")}`,
    );
  }
  if (raw.type === "docker") return parseDockerProviderConfig(raw, pathPrefix);
  if (raw.type === "pool") return parsePoolProviderConfig(raw, pathPrefix);
  if (raw.type === "sandbox-sdk") {
    return {
      type: "sandbox-sdk",
      adapter: requireString(raw.adapter, `${pathPrefix}.adapter`),
      options: raw.options as Record<string, unknown> | undefined,
      sizeMap: raw.sizeMap as Record<string, unknown> | undefined,
      sentinelLabel: typeof raw.sentinelLabel === "string" ? raw.sentinelLabel : undefined,
    };
  }
  if (raw.type === "celesto") {
    const configured = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
    // An unset `${VAR}` placeholder stays literal after expansion: treat it as missing
    // May stay empty: CLI commands that only call the daemon need no key. `serve` and the first
    // Celesto API call fail clearly without one.
    const apiKey = configured && !/^\$\{[A-Z0-9_]+\}$/.test(configured) ? configured : (process.env.CELESTO_API_KEY ?? "").trim();
    const sizeMap =
      raw.sizeMap && typeof raw.sizeMap === "object"
        ? Object.fromEntries(Object.entries(raw.sizeMap as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : undefined;
    return {
      type: "celesto",
      apiKey,
      ...(typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? { baseUrl: raw.baseUrl.trim() } : {}),
      ...(typeof raw.templateId === "string" && raw.templateId.trim() ? { templateId: raw.templateId.trim() } : {}),
      ...(typeof raw.user === "string" && raw.user.trim() ? { user: raw.user.trim() } : {}),
      ...(sizeMap ? { sizeMap } : {}),
    };
  }
  if (raw.type === "instabox") {
    const configured = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
    // An unset `${VAR}` placeholder stays literal after expansion: treat it as missing.
    // May stay empty: CLI commands that only call the daemon need no key. `serve` and the first
    // InstaBox API call fail clearly without one.
    const apiKey = configured && !/^\$\{[A-Z0-9_]+\}$/.test(configured) ? configured : (process.env.INSTABOX_API_KEY ?? "").trim();
    const sizeMap: Record<string, string | { vcpus: number; memMiB: number }> = {};
    if (raw.sizeMap !== undefined) {
      if (!raw.sizeMap || typeof raw.sizeMap !== "object" || Array.isArray(raw.sizeMap)) {
        throw new Error(`Config invalid: ${pathPrefix}.sizeMap must be an object for the instabox provider`);
      }
      for (const [size, entry] of Object.entries(raw.sizeMap as Record<string, unknown>)) {
        if (typeof entry === "string" && entry.trim()) {
          sizeMap[size] = entry.trim();
        } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const spec = entry as Record<string, unknown>;
          const vcpus = spec.vcpus;
          const memMiB = spec.memMiB;
          if (
            typeof vcpus !== "number" ||
            !Number.isFinite(vcpus) ||
            !Number.isInteger(vcpus) ||
            vcpus < 1 ||
            typeof memMiB !== "number" ||
            !Number.isFinite(memMiB) ||
            !Number.isInteger(memMiB) ||
            memMiB < 1
          ) {
            throw new Error(`Config invalid: ${pathPrefix}.sizeMap.${size} must contain positive integer vcpus and memMiB`);
          }
          sizeMap[size] = { vcpus, memMiB };
        } else {
          throw new Error(`Config invalid: ${pathPrefix}.sizeMap.${size} must be a size alias or { vcpus, memMiB }`);
        }
      }
    }
    const portAccess = raw.portAccess === undefined ? undefined : raw.portAccess;
    if (portAccess !== undefined && portAccess !== "private" && portAccess !== "public") {
      throw new Error(`Config invalid: ${pathPrefix}.portAccess must be "private" or "public" for the instabox provider`);
    }
    let idleSuspendMinutes: number | undefined;
    if (raw.idleSuspendMinutes !== undefined) {
      const rawIdle = raw.idleSuspendMinutes;
      const n =
        typeof rawIdle === "number"
          ? rawIdle
          : typeof rawIdle === "string" && rawIdle.trim() !== ""
            ? Number(rawIdle)
            : Number.NaN;
      if (!Number.isInteger(n) || (n !== 0 && (n < 5 || n > 30))) {
        throw new Error(`Config invalid: ${pathPrefix}.idleSuspendMinutes must be 0 or a whole number from 5 through 30`);
      }
      idleSuspendMinutes = n;
    }
    let baseUrl: string | undefined;
    if (typeof raw.baseUrl === "string" && raw.baseUrl.trim()) {
      baseUrl = raw.baseUrl.trim();
      let parsedBaseUrl: URL;
      try {
        parsedBaseUrl = new URL(baseUrl);
      } catch {
        throw new Error(`Config invalid: ${pathPrefix}.baseUrl must be a valid URL for the instabox provider`);
      }
      const localDev = parsedBaseUrl.protocol === "http:" && (parsedBaseUrl.hostname === "localhost" || parsedBaseUrl.hostname === "127.0.0.1");
      if (parsedBaseUrl.protocol !== "https:" && !localDev) {
        throw new Error(`Config invalid: ${pathPrefix}.baseUrl must use https:// (http:// is allowed only for localhost/127.0.0.1)`);
      }
    }
    return {
      type: "instabox",
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      ...(typeof raw.templateId === "string" && raw.templateId.trim() ? { templateId: raw.templateId.trim() } : {}),
      ...(portAccess ? { portAccess } : {}),
      ...(Object.keys(sizeMap).length > 0 ? { sizeMap } : {}),
      ...(idleSuspendMinutes !== undefined ? { idleSuspendMinutes } : {}),
    };
  }
  if (raw.type === "boat-api") {
    const optEnv = (field: unknown, envKey: string): string | undefined => {
      const s = typeof field === "string" ? field.trim() : "";
      const val = s && !/^\$\{[A-Z0-9_]+\}$/.test(s) ? s : (process.env[envKey] ?? "").trim();
      return val || undefined;
    };
    const clientId = optEnv(raw.clientId, "BOAT_OAUTH_CLIENT_ID");
    const clientSecret = optEnv(raw.clientSecret, "BOAT_OAUTH_CLIENT_SECRET");
    const apiKey = optEnv(raw.apiKey, "BOAT_API_KEY");
    return {
      type: "boat-api",
      ...(clientId ? { clientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
      ...(typeof raw.redirectUri === "string" && raw.redirectUri.trim() ? { redirectUri: raw.redirectUri.trim() } : {}),
      ...(Array.isArray(raw.scopes) ? { scopes: raw.scopes.map(String) } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(typeof raw.org === "string" && raw.org.trim() ? { org: raw.org.trim() } : {}),
      ...(typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? { baseUrl: raw.baseUrl.trim() } : {}),
      ...(typeof raw.oauthBaseUrl === "string" && raw.oauthBaseUrl.trim() ? { oauthBaseUrl: raw.oauthBaseUrl.trim() } : {}),
    };
  }
  return { type: "boat" };
}

function parsePoolProviderConfig(raw: Record<string, unknown>, pathPrefix: string): PoolProviderConfig {
  const invalid = (path: string, problem: string) => new Error(`Config invalid: ${pathPrefix}${path} ${problem}`);
  const strategy = raw.strategy ?? "priority-fill";
  if (!POOL_STRATEGIES.includes(strategy as PoolStrategy)) {
    throw invalid(".strategy", `must be one of: ${POOL_STRATEGIES.join(", ")} (got ${JSON.stringify(strategy)})`);
  }
  const cooldownSecs = raw.cooldownSecs ?? 60;
  if (typeof cooldownSecs !== "number" || !Number.isFinite(cooldownSecs) || cooldownSecs < 0) {
    throw invalid(".cooldownSecs", `must be a number >= 0 (got ${JSON.stringify(cooldownSecs)})`);
  }
  if (!Array.isArray(raw.backends) || raw.backends.length === 0) {
    throw invalid(".backends", "must list at least one backend");
  }

  const ids = new Set<string>();
  const accounts = new Map<string, string>();
  const backends = raw.backends.map((entry: unknown, i): PoolBackendConfig => {
    const at = `.backends[${i}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw invalid(at, "must be an object");
    const { id, maxActive, enabled = true, roles, sleepAfterSecs, provider: rawProvider } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !POOL_BACKEND_ID_RE.test(id)) {
      throw invalid(`${at}.id`, `must match ${POOL_BACKEND_ID_RE.source} (got ${JSON.stringify(id)})`);
    }
    if (ids.has(id)) throw invalid(`${at}.id`, `"${id}" is used by another backend; ids must be unique`);
    ids.add(id);
    if (maxActive !== undefined && (!Number.isInteger(maxActive) || (maxActive as number) < 1)) {
      throw invalid(`${at}.maxActive`, `must be a positive integer (got ${JSON.stringify(maxActive)})`);
    }
    if (typeof enabled !== "boolean") throw invalid(`${at}.enabled`, `must be true or false (got ${JSON.stringify(enabled)})`);
    if (roles !== undefined && (!Array.isArray(roles) || roles.length === 0 || !roles.every((r) => POOL_ROLES.includes(r)))) {
      throw invalid(`${at}.roles`, `must be a non-empty list of: ${POOL_ROLES.join(", ")} (got ${JSON.stringify(roles)})`);
    }
    if (sleepAfterSecs !== undefined && (typeof sleepAfterSecs !== "number" || !Number.isFinite(sleepAfterSecs) || sleepAfterSecs < 0)) {
      throw invalid(`${at}.sleepAfterSecs`, `must be a number >= 0 (got ${JSON.stringify(sleepAfterSecs)})`);
    }
    if ((rawProvider as { type?: unknown } | null | undefined)?.type === "pool") {
      throw invalid(`${at}.provider.type`, 'cannot be "pool": pools do not nest');
    }
    const provider = parseProviderConfig(rawProvider, `${pathPrefix}${at}.provider`);
    if (!provider || provider.type === "pool") throw invalid(`${at}.provider`, "is required");
    const account = poolAccountKey(provider);
    const sameAccount = account === null ? undefined : accounts.get(account);
    if (sameAccount !== undefined) {
      throw invalid(
        `${at}.provider`,
        provider.type === "docker"
          ? sharedContainersProblem(sameAccount)
          : `uses the same ${provider.type} account as backend "${sameAccount}" (an unset key falls back to the provider's environment variable). Each backend needs its own account or host: two views of one account would list every sandbox twice.`,
      );
    }
    if (account !== null) accounts.set(account, id);
    return {
      id,
      ...(maxActive !== undefined ? { maxActive: maxActive as number } : {}),
      enabled,
      ...(roles !== undefined ? { roles: roles as PoolRole[] } : {}),
      ...(sleepAfterSecs !== undefined ? { sleepAfterSecs } : {}),
      provider,
    };
  });
  if (!backends.some((b) => b.enabled)) throw invalid(".backends", "must have at least one enabled backend");
  // An environment holds one Sign in with Boat connection
  if (backends.filter((b) => b.provider.type === "boat-api" && b.provider.clientId && !b.provider.apiKey).length > 1) {
    throw invalid(".backends", "can have only one boat-api backend using Sign in with Boat; give the others an apiKey");
  }
  return { type: "pool", strategy: strategy as PoolStrategy, cooldownSecs, backends };
}

/**
 * Equal for two backends that would manage the same account; null when the credentials are not known yet.
 * `sandboxPrefix` is what a docker backend without `containerPrefix` uses, once the environment's is known.
 */
function poolAccountKey(provider: PoolBackendConfig["provider"], sandboxPrefix?: string): string | null {
  if (provider.type === "docker") {
    // The SSH user is left out: whoever logs in reaches the same daemon
    const daemon = provider.ssh ? [provider.ssh.host.toLowerCase(), provider.ssh.port ?? 22] : "local";
    return JSON.stringify([provider.type, daemon, provider.containerPrefix ?? sandboxPrefix]);
  }
  if (provider.type === "boat-api") {
    const credential = provider.apiKey ?? provider.clientId;
    return credential ? JSON.stringify([provider.type, credential, provider.org, provider.baseUrl]) : null;
  }
  if (provider.type === "instabox" || provider.type === "celesto") {
    return provider.apiKey ? JSON.stringify([provider.type, provider.apiKey, provider.baseUrl]) : null;
  }
  if (provider.type === "sandbox-sdk") {
    return JSON.stringify([provider.type, provider.adapter, provider.options, provider.sentinelLabel]);
  }
  return JSON.stringify(provider);
}

function sharedContainersProblem(otherBackend: string): string {
  return `manages the same containers as docker backend "${otherBackend}". Use another Docker host, or give each backend its own containerPrefix.`;
}

/** Catches a docker backend whose explicit `containerPrefix` is the one another backend gets by default. */
function validatePoolContainerPrefixes(provider: SandboxProviderConfig | undefined, sandboxPrefix: string, pathPrefix: string): void {
  if (provider?.type !== "pool") return;
  const seen = new Map<string, string>();
  provider.backends.forEach((backend, i) => {
    if (backend.provider.type !== "docker") return;
    const key = poolAccountKey(backend.provider, sandboxPrefix)!;
    const other = seen.get(key);
    if (other !== undefined) {
      throw new Error(`Config invalid: ${pathPrefix}.backends[${i}].provider ${sharedContainersProblem(other)}`);
    }
    seen.set(key, backend.id);
  });
}

/** The boat-api block that Sign in with Boat serves: the provider itself, or the one pool backend that uses it. */
export function boatApiProviderConfig(
  provider: SandboxProviderConfig | undefined,
): Extract<SandboxProviderConfig, { type: "boat-api" }> | undefined {
  if (provider?.type === "boat-api") return provider;
  if (provider?.type !== "pool") return undefined;
  const candidates = provider.backends.flatMap((b) => (b.provider.type === "boat-api" ? [b.provider] : []));
  return candidates.find((p) => p.clientId && !p.apiKey) ?? candidates.find((p) => p.clientId) ?? candidates[0];
}

function normalizeHostName(raw: unknown, pathPrefix: string): string {
  const host = requireString(raw, pathPrefix).replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  if (host.includes(":")) {
    throw new Error(`Config "${pathPrefix}" must be a hostname without a :port suffix`);
  }
  return host;
}

const T3_CONFIG_KEYS = [
  "version",
  "channel",
  "autoUpdateOnWake",
  "settingsFile",
  "prepareAcpAgents",
  "installProviders",
  "preinstallBrowser",
  "persistProviderSessions",
] as const;

const BOAT_CONFIG_KEYS = [
  "bin",
  "hostVisibility",
  "defaultSize",
  "baseSnapshot",
  "baseFrom",
  "baseBakeCmd",
  "baseBakeHourUtc",
  "sleepAfterSecs",
  "archiveGraceSecs",
  "deleteWhen",
  "archiveAction",
  "settleAction",
  "parkedTtlHours",
  "reaperIntervalSecs",
  "maxSleepingHours",
  "sandboxPrefix",
  "injectFiles",
  "syncDirs",
  "autoUpsize",
  "autoKillRunaway",
  "autoGrowDisk",
] as const;

function configObject(rawValue: unknown, pathPrefix: string): Record<string, unknown> {
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    throw new Error(`Config "${pathPrefix}" must be an object`);
  }
  return rawValue as Record<string, unknown>;
}

function rejectUnknownConfigKeys(raw: Record<string, unknown>, keys: readonly string[], pathPrefix: string): void {
  for (const key of Object.keys(raw)) {
    if (!keys.includes(key)) {
      throw new Error(`Config "${pathPrefix}.${key}" is not a known setting`);
    }
  }
}

function stringish(val: unknown, name: string): string {
  if (typeof val === "string" && val.trim()) return val.trim();
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  throw new Error(`Config "${name}" must be a non-empty string`);
}

function optionalString(val: unknown, name: string): string | undefined {
  if (val === undefined) return undefined;
  return stringish(val, name);
}

function booleanField(val: unknown, name: string, fallback: boolean): boolean {
  if (val === undefined) return fallback;
  if (typeof val !== "boolean") throw new Error(`Config "${name}" must be true or false`);
  return val;
}

function numericField(
  val: unknown,
  name: string,
  fallback: number,
  opts: { min?: number; integer?: boolean } = {},
): number {
  if (val === undefined) return fallback;
  const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN;
  if (!Number.isFinite(n) || (opts.integer === true && !Number.isInteger(n)) || (opts.min !== undefined && n < opts.min)) {
    const qualifiers = [opts.integer ? "an integer" : "a finite number", opts.min !== undefined ? `at least ${opts.min}` : null]
      .filter(Boolean)
      .join(" ");
    throw new Error(`Config "${name}" must be ${qualifiers}`);
  }
  return n;
}

function optionalIntegerInRange(val: unknown, name: string, min: number, max: number): number | undefined {
  if (val === undefined) return undefined;
  const n = numericField(val, name, NaN, { integer: true });
  if (n < min || n > max) throw new Error(`Config "${name}" must be an integer from ${min} to ${max}`);
  return n;
}

function enumField<T extends string>(val: unknown, name: string, valid: readonly T[], fallback: T): T {
  if (val === undefined) return fallback;
  if (typeof val !== "string" || !valid.includes(val as T)) {
    throw new Error(`Config "${name}" must be one of: ${valid.join(", ")}`);
  }
  return val as T;
}

function stringArrayField(
  val: unknown,
  name: string,
  validate?: (entry: string, path: string) => string,
): string[] | undefined {
  if (val === undefined) return undefined;
  if (!Array.isArray(val)) throw new Error(`Config "${name}" must be an array of strings`);
  return val.map((entry, i) => {
    const s = stringish(entry, `${name}[${i}]`);
    return validate ? validate(s, `${name}[${i}]`) : s;
  });
}

function validateProviderInstanceId(id: string, path: string): string {
  if (!PROVIDER_INSTANCE_ID_RE.test(id)) {
    throw new Error(`Invalid provider instance ID "${id}" in ${path}`);
  }
  return id;
}

function parseT3Config(rawValue: unknown, pathPrefix: string, base?: T3Config): T3Config {
  if (rawValue === undefined && base) return { ...base };
  const raw = configObject(rawValue ?? {}, pathPrefix);
  rejectUnknownConfigKeys(raw, T3_CONFIG_KEYS, pathPrefix);
  const channel = enumField(raw.channel, `${pathPrefix}.channel`, ["stable", "nightly"] as const, base?.channel ?? "stable");
  return {
    version: raw.version !== undefined ? stringish(raw.version, `${pathPrefix}.version`) : (base?.version ?? "latest"),
    channel,
    autoUpdateOnWake: booleanField(raw.autoUpdateOnWake, `${pathPrefix}.autoUpdateOnWake`, base?.autoUpdateOnWake ?? false),
    settingsFile:
      raw.settingsFile !== undefined
        ? resolve(optionalString(raw.settingsFile, `${pathPrefix}.settingsFile`)!)
        : base?.settingsFile,
    prepareAcpAgents:
      raw.prepareAcpAgents !== undefined
        ? stringArrayField(raw.prepareAcpAgents, `${pathPrefix}.prepareAcpAgents`)
        : base?.prepareAcpAgents,
    installProviders:
      raw.installProviders !== undefined
        ? stringArrayField(raw.installProviders, `${pathPrefix}.installProviders`)
        : base?.installProviders,
    preinstallBrowser: booleanField(raw.preinstallBrowser, `${pathPrefix}.preinstallBrowser`, base?.preinstallBrowser ?? false),
    persistProviderSessions:
      raw.persistProviderSessions !== undefined
        ? stringArrayField(raw.persistProviderSessions, `${pathPrefix}.persistProviderSessions`, validateProviderInstanceId)
        : base?.persistProviderSessions,
  };
}

function isSshPrivateKeyPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /(?:^|\/)\.ssh\/(?:id_ed25519|id_rsa|id_ecdsa|id_dsa)(?:\.pem)?$/i.test(normalized);
}

function parseInjectFiles(val: unknown, pathPrefix: string): InjectFileConfig[] {
  if (val === undefined) return [];
  if (!Array.isArray(val)) throw new Error(`Config "${pathPrefix}" must be an array`);
  return val.map((entry, i) => {
    const raw = configObject(entry, `${pathPrefix}[${i}]`);
    rejectUnknownConfigKeys(raw, ["from", "to", "mode"], `${pathPrefix}[${i}]`);
    const fromInput = requireString(raw.from, `${pathPrefix}[${i}].from`);
    const to = requireString(raw.to, `${pathPrefix}[${i}].to`);
    const from = resolve(expandLocalHome(fromInput));
    if (isSshPrivateKeyPath(from) || isSshPrivateKeyPath(to)) {
      throw new Error(
        `Config "${pathPrefix}[${i}]" must not copy SSH private keys (for example ~/.ssh/id_ed25519). Use a deploy key or another scoped credential instead.`,
      );
    }
    const rawMode = raw.mode ?? "600";
    const mode = typeof rawMode === "number" ? String(rawMode) : rawMode;
    if (typeof mode !== "string" || !/^[0-7]{3,4}$/.test(mode)) {
      throw new Error(`Config "${pathPrefix}[${i}].mode" must be an octal permission string such as "600"`);
    }
    return { from, to, mode };
  });
}

function parseSyncDirs(val: unknown, pathPrefix: string): SyncDirConfig[] {
  if (val === undefined) return [];
  if (!Array.isArray(val)) throw new Error(`Config "${pathPrefix}" must be an array`);
  return val.map((entry, i) => {
    const raw = configObject(entry, `${pathPrefix}[${i}]`);
    rejectUnknownConfigKeys(raw, ["from", "to"], `${pathPrefix}[${i}]`);
    return {
      from: resolve(expandLocalHome(requireString(raw.from, `${pathPrefix}[${i}].from`))),
      to: requireString(raw.to, `${pathPrefix}[${i}].to`),
    };
  });
}

function parseBoatConfig(rawValue: unknown, pathPrefix: string, base?: BoatConfig): BoatConfig {
  if (rawValue === undefined && base) {
    return {
      ...base,
      injectFiles: [...base.injectFiles],
      ...(base.syncDirs ? { syncDirs: [...base.syncDirs] } : {}),
    };
  }
  const raw = configObject(rawValue ?? {}, pathPrefix);
  rejectUnknownConfigKeys(raw, BOAT_CONFIG_KEYS, pathPrefix);

  if (raw.autoUpsize !== undefined) validateAutoUpsizeConfig(raw.autoUpsize, `${pathPrefix}.autoUpsize`);
  if (raw.autoKillRunaway !== undefined) validateAutoKillRunawayConfig(raw.autoKillRunaway, `${pathPrefix}.autoKillRunaway`);
  if (raw.autoGrowDisk !== undefined) validateAutoGrowDiskConfig(raw.autoGrowDisk, `${pathPrefix}.autoGrowDisk`);
  const autoUpsize =
    raw.autoUpsize !== undefined
      ? raw.autoUpsize === false
        ? false
        : ({ ...(raw.autoUpsize as Record<string, unknown>) } as unknown as AutoUpsizeConfig)
      : base?.autoUpsize;
  const autoKillRunaway =
    raw.autoKillRunaway !== undefined
      ? raw.autoKillRunaway === false
        ? false
        : ({ ...(raw.autoKillRunaway as Record<string, unknown>) } as AutoKillRunawayConfig)
      : base?.autoKillRunaway;
  const autoGrowDisk =
    raw.autoGrowDisk !== undefined
      ? raw.autoGrowDisk === false
        ? false
        : ({ ...(raw.autoGrowDisk as Record<string, unknown>) } as AutoGrowDiskConfig)
      : base?.autoGrowDisk;

  const sleepAfterSecs = numericField(raw.sleepAfterSecs, `${pathPrefix}.sleepAfterSecs`, base?.sleepAfterSecs ?? 600, { min: 0 });
  const archiveGraceSecs = numericField(raw.archiveGraceSecs, `${pathPrefix}.archiveGraceSecs`, base?.archiveGraceSecs ?? 20, { min: 0 });
  const reaperIntervalSecs = numericField(raw.reaperIntervalSecs, `${pathPrefix}.reaperIntervalSecs`, base?.reaperIntervalSecs ?? 300, { min: 1 });
  const maxSleepingHours = numericField(raw.maxSleepingHours, `${pathPrefix}.maxSleepingHours`, base?.maxSleepingHours ?? 0, { min: 0 });
  const parkedTtlHours = parsePositiveHours(raw.parkedTtlHours, `${pathPrefix}.parkedTtlHours`, base?.parkedTtlHours ?? DEFAULT_PARKED_TTL_HOURS);
  const baseBakeHourUtc =
    raw.baseBakeHourUtc !== undefined
      ? optionalIntegerInRange(raw.baseBakeHourUtc, `${pathPrefix}.baseBakeHourUtc`, 0, 23)
      : base?.baseBakeHourUtc;
  const sandboxPrefix = raw.sandboxPrefix !== undefined ? stringish(raw.sandboxPrefix, `${pathPrefix}.sandboxPrefix`) : (base?.sandboxPrefix ?? "t3s-");
  const baseSnapshot = raw.baseSnapshot !== undefined ? stringish(raw.baseSnapshot, `${pathPrefix}.baseSnapshot`) : (base?.baseSnapshot ?? "base-t3");

  return {
    bin: raw.bin !== undefined ? optionalString(raw.bin, `${pathPrefix}.bin`) : base?.bin,
    hostVisibility: enumField(raw.hostVisibility, `${pathPrefix}.hostVisibility`, ["public", "private"] as const, base?.hostVisibility ?? "private"),
    defaultSize: raw.defaultSize !== undefined ? stringish(raw.defaultSize, `${pathPrefix}.defaultSize`) : (base?.defaultSize ?? "default"),
    baseSnapshot,
    baseFrom: raw.baseFrom !== undefined ? optionalString(raw.baseFrom, `${pathPrefix}.baseFrom`) : base?.baseFrom,
    baseBakeCmd: raw.baseBakeCmd !== undefined ? optionalString(raw.baseBakeCmd, `${pathPrefix}.baseBakeCmd`) : base?.baseBakeCmd,
    baseBakeHourUtc,
    sleepAfterSecs,
    archiveGraceSecs,
    deleteWhen: enumField(raw.deleteWhen, `${pathPrefix}.deleteWhen`, ["archived", "archived-or-settled"] as const, base?.deleteWhen ?? "archived"),
    archiveAction: enumField(raw.archiveAction, `${pathPrefix}.archiveAction`, ["delete", "stop"] as const, base?.archiveAction ?? "delete"),
    settleAction: enumField(raw.settleAction, `${pathPrefix}.settleAction`, ["park", "delete"] as const, base?.settleAction ?? "park"),
    parkedTtlHours,
    reaperIntervalSecs,
    maxSleepingHours,
    sandboxPrefix,
    injectFiles:
      raw.injectFiles !== undefined ? parseInjectFiles(raw.injectFiles, `${pathPrefix}.injectFiles`) : [...(base?.injectFiles ?? [])],
    syncDirs: raw.syncDirs !== undefined ? parseSyncDirs(raw.syncDirs, `${pathPrefix}.syncDirs`) : [...(base?.syncDirs ?? [])],
    ...(autoUpsize !== undefined ? { autoUpsize } : {}),
    ...(autoKillRunaway !== undefined ? { autoKillRunaway } : {}),
    ...(autoGrowDisk !== undefined ? { autoGrowDisk } : {}),
  };
}

function pickExplicitConfig<T extends object>(full: T, rawValue: unknown, keys: readonly string[]): Partial<T> {
  const raw = rawValue as Record<string, unknown>;
  const out: Partial<T> = {};
  for (const key of keys) {
    if (raw[key] !== undefined && key in full) {
      (out as Record<string, unknown>)[key] = (full as Record<string, unknown>)[key];
    }
  }
  return out;
}

function parseT3Override(raw: unknown, pathPrefix: string, base: T3Config): Partial<T3Config> | undefined {
  if (raw === undefined) return undefined;
  return pickExplicitConfig(parseT3Config(raw, pathPrefix, base), raw, T3_CONFIG_KEYS);
}

function parseBoatOverride(raw: unknown, pathPrefix: string, base: BoatConfig): Partial<BoatConfig> | undefined {
  if (raw === undefined) return undefined;
  return pickExplicitConfig(parseBoatConfig(raw, pathPrefix, base), raw, BOAT_CONFIG_KEYS);
}

function parseHubIngressConfig(rawValue: unknown, pathPrefix: string): HubIngressConfig {
  const raw = configObject(rawValue, pathPrefix);
  rejectUnknownConfigKeys(raw, ["origins", "pairingOrigin", "forwardWatchdog"], pathPrefix);
  if (!Array.isArray(raw.origins)) throw new Error(`Config "${pathPrefix}.origins" must be an array of strings`);
  const origins = raw.origins.map((origin: unknown, i) => {
    if (typeof origin !== "string" || !origin.trim()) {
      throw new Error(`Config "${pathPrefix}.origins[${i}]" must be a non-empty string`);
    }
    return origin;
  });
  const pairingOrigin = raw.pairingOrigin;
  if (typeof pairingOrigin !== "string" || !pairingOrigin.trim()) {
    throw new Error(`Config "${pathPrefix}.pairingOrigin" must be a non-empty string`);
  }
  return {
    origins,
    pairingOrigin,
    ...(raw.forwardWatchdog !== undefined
      ? { forwardWatchdog: booleanField(raw.forwardWatchdog, `${pathPrefix}.forwardWatchdog`, false) }
      : {}),
  };
}

function parseEnvironmentsConfig(
  rawValue: unknown,
  ctx: {
    controlHost: string;
    llmProxy?: LlmProxyConfig;
    extraLlmProxies?: LlmProxyConfig[];
    mcpProxy?: McpProxyConfig;
    rootT3: T3Config;
    rootBoat: BoatConfig;
  },
): Record<string, EnvironmentEntryConfig> | undefined {
  if (rawValue === undefined) return undefined;
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    throw new Error('Config "environments" must be an object keyed by environment id');
  }
  const entries = Object.entries(rawValue as Record<string, unknown>);
  if (entries.length === 0) {
    throw new Error('Config "environments" must contain at least one environment');
  }

  for (const [id] of entries) {
    if (!ENVIRONMENT_ID_RE.test(id)) {
      throw new Error(
        `Invalid environment id "${id}": use lowercase alphanumeric characters and hyphens, starting with alphanumeric (1-32 chars)`,
      );
    }
  }
  const explicitDefaults = entries.filter(([, raw]) =>
    Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && (raw as Record<string, unknown>).default === true),
  );
  if (explicitDefaults.length > 1) {
    throw new Error('Config invalid: at most one environment may set default: true');
  }

  const reservedHosts = new Map<string, string>();
  reservedHosts.set(ctx.controlHost.replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase(), "controlHost");
  if (ctx.mcpProxy) reservedHosts.set(ctx.mcpProxy.host, "mcpProxy.host");
  if (ctx.llmProxy) reservedHosts.set(ctx.llmProxy.host, "llmProxy.host");
  ctx.extraLlmProxies?.forEach((proxy, i) => reservedHosts.set(proxy.host, `extraLlmProxies[${i}].host`));

  const hosts = new Map<string, string>();
  const out: Record<string, EnvironmentEntryConfig> = {};
  for (const [id, rawEntry] of entries) {
    const path = `environments.${id}`;
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw new Error(`Config "${path}" must be an object`);
    }
    const raw = rawEntry as Record<string, unknown>;
    if (raw.default !== undefined && typeof raw.default !== "boolean") {
      throw new Error(`Config "${path}.default" must be true or false`);
    }
    const host = normalizeHostName(raw.host, `${path}.host`);
    const hostOwner = hosts.get(host);
    if (hostOwner) {
      throw new Error(`Config invalid: ${path}.host "${host}" duplicates ${hostOwner}. Environment hostnames must be unique.`);
    }
    const reservedOwner = reservedHosts.get(host);
    if (reservedOwner) {
      throw new Error(`Config invalid: ${path}.host "${host}" collides with ${reservedOwner}. Choose a unique hostname.`);
    }
    hosts.set(host, `${path}.host`);

    const provider = parseProviderConfig(raw.provider, `${path}.provider`);
    if (!provider) {
      throw new Error(`Config is missing required object "${path}.provider"`);
    }

    let label: string | undefined;
    if (raw.label !== undefined) {
      label = requireString(raw.label, `${path}.label`);
    }
    let stateDir: string | undefined;
    if (raw.stateDir !== undefined) {
      stateDir = resolve(expandLocalHome(requireString(raw.stateDir, `${path}.stateDir`)));
    }

    let maxSandboxes: number | undefined;
    if (raw.maxSandboxes !== undefined) {
      const n = Number(raw.maxSandboxes);
      if (!Number.isFinite(n) || n < 1) {
        throw new Error(`Invalid ${path}.maxSandboxes: expected a number >= 1, got ${JSON.stringify(raw.maxSandboxes)}`);
      }
      maxSandboxes = Math.max(1, n);
    }
    const maxParkedSandboxes =
      raw.maxParkedSandboxes !== undefined
        ? parseNonNegativeInteger(raw.maxParkedSandboxes, `${path}.maxParkedSandboxes`, DEFAULT_MAX_PARKED_SANDBOXES)
        : undefined;
    const autoArchiveAfterHours =
      raw.autoArchiveAfterHours !== undefined ? parseAutoArchiveHours(raw.autoArchiveAfterHours, `${path}.autoArchiveAfterHours`) : undefined;
    if (raw.autoArchiveOnLimit !== undefined && typeof raw.autoArchiveOnLimit !== "boolean") {
      throw new Error(`Config "${path}.autoArchiveOnLimit" must be true or false`);
    }
    if (raw.rescueUnsavedWork !== undefined && typeof raw.rescueUnsavedWork !== "boolean") {
      throw new Error(`Config "${path}.rescueUnsavedWork" must be true or false`);
    }

    const projectGitProfiles = raw.projectGitProfiles === undefined ? undefined : Object.fromEntries(
      Object.entries(configObject(raw.projectGitProfiles, `${path}.projectGitProfiles`)).map(([name, profile]) =>
        [name, validateKlavProfileName(profile, `${path}.projectGitProfiles.${name}`)]),
    );
    const githubGitProfiles: Record<string, string> = {};
    if (raw.githubGitProfiles !== undefined) {
      const field = `${path}.githubGitProfiles`;
      const logins = new Set<string>();
      for (const [owner, profile] of Object.entries(configObject(raw.githubGitProfiles, field))) {
        const login = owner.toLowerCase();
        if (!/^[a-z0-9](?:-?[a-z0-9])*$/i.test(owner) || login.length > 39 || logins.has(login)) {
          throw new Error(`Invalid or duplicate GitHub owner in ${field}: ${owner}`);
        }
        logins.add(login);
        githubGitProfiles[owner] = validateKlavProfileName(profile, `${field}.${owner}`);
      }
    }
    const entryCiCache = parseCiCacheGlobalConfig(raw.ciCache, `${path}.ciCache`);
    const nestedSelfLink = (raw.hub as { selfLink?: unknown } | null | undefined)?.selfLink;
    if (raw.selfLink !== undefined && nestedSelfLink !== undefined) {
      throw new Error(`Config invalid: set "${path}.selfLink" or "${path}.hub.selfLink", not both`);
    }
    const entrySelfLink =
      nestedSelfLink !== undefined
        ? parseHubSelfLinkConfig(nestedSelfLink, `${path}.hub.selfLink`)
        : parseHubSelfLinkConfig(raw.selfLink, `${path}.selfLink`);
    const nestedSharedPeerLinks = (raw.hub as { sharedPeerLinks?: unknown } | null | undefined)?.sharedPeerLinks;
    if (raw.sharedPeerLinks !== undefined && nestedSharedPeerLinks !== undefined) {
      throw new Error(`Config invalid: set "${path}.sharedPeerLinks" or "${path}.hub.sharedPeerLinks", not both`);
    }
    const entrySharedPeerLinks =
      nestedSharedPeerLinks !== undefined
        ? parseHubSharedPeerLinksConfig(nestedSharedPeerLinks, `${path}.hub.sharedPeerLinks`)
        : parseHubSharedPeerLinksConfig(raw.sharedPeerLinks, `${path}.sharedPeerLinks`);
    const entry: EnvironmentEntryConfig = {
      ...(Object.keys(githubGitProfiles).length ? { githubGitProfiles } : {}),
      ...(projectGitProfiles ? { projectGitProfiles } : {}),
      ...(raw.default === true ? { default: true } : {}),
      host,
      ...(label ? { label } : {}),
      ...(stateDir ? { stateDir } : {}),
      provider,
      ...(maxSandboxes !== undefined ? { maxSandboxes } : {}),
      ...(maxParkedSandboxes !== undefined ? { maxParkedSandboxes } : {}),
      ...(autoArchiveAfterHours !== undefined ? { autoArchiveAfterHours } : {}),
      ...(raw.autoArchiveOnLimit !== undefined ? { autoArchiveOnLimit: raw.autoArchiveOnLimit === true } : {}),
      ...(typeof raw.rescueUnsavedWork === "boolean" ? { rescueUnsavedWork: raw.rescueUnsavedWork } : {}),
      ...(raw.ingress !== undefined ? { ingress: parseHubIngressConfig(raw.ingress, `${path}.ingress`) } : {}),
      ...(raw.preview !== undefined ? { preview: parseHubPreviewConfig(raw.preview, `${path}.preview`)! } : {}),
      ...(raw.vmHealth !== undefined ? { vmHealth: parseVmHealthThresholds(raw.vmHealth) } : {}),
      ...(entrySelfLink ? { selfLink: entrySelfLink } : {}),
      ...(entrySharedPeerLinks ? { sharedPeerLinks: entrySharedPeerLinks } : {}),
      ...(raw.boat !== undefined ? { boat: parseBoatOverride(raw.boat, `${path}.boat`, ctx.rootBoat)! } : {}),
      ...(raw.t3 !== undefined ? { t3: parseT3Override(raw.t3, `${path}.t3`, ctx.rootT3)! } : {}),
      ...(entryCiCache ? { ciCache: entryCiCache } : {}),
    };

    out[id] = entry;
  }
  return out;
}

function mergeDefined<T extends object>(base: T, override: Partial<T> | undefined): T {
  if (!override) return { ...base };
  const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged as T;
}

function providerFamily(provider: SandboxProviderConfig | undefined): string {
  if (!provider) return "boat";
  if (provider.type === "boat" || provider.type === "boat-api") return "boat";
  if (provider.type === "sandbox-sdk") return `sandbox-sdk:${provider.adapter}`;
  return provider.type;
}

/** Every provider account family an environment can hold sandboxes in. */
function providerFamilies(provider: SandboxProviderConfig | undefined): Set<string> {
  return new Set(provider?.type === "pool" ? provider.backends.map((b) => providerFamily(b.provider)) : [providerFamily(provider)]);
}

function shortHexHash(input: string, length: number): string {
  return createHash("sha256").update(input).digest("hex").slice(0, length);
}

/**
 * Longest logical snapshot name accepted by every snapshot-capable provider currently implemented.
 * InstaBox appends an atomic `--<version>` suffix inside its 128-character API limit, leaving 113.
 */
export const PROJECT_SNAPSHOT_MAX_LENGTH = 113;
const PROJECT_SNAPSHOT_ENV_HASH_LENGTH = 4;
const PROJECT_SNAPSHOT_CONTENT_HASH_LENGTH = 8;

function snapshotSlug(input: string, fallback: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "") || fallback
  );
}

/**
 * Environment-owning prefix for a non-default environment's project snapshots.
 * The fixed-width decimal length makes the environment portion unambiguous even when one
 * environment id is a hyphenated prefix of another (`staging` vs `staging-eu`). The prefix
 * deliberately starts with `senv-`, never `env-`, so it cannot collide with legacy default-env names.
 */
export function projectSnapshotNamespacePrefix(envId: string): string {
  const length = String(envId.length).padStart(2, "0");
  return `senv-${length}-${envId}-${shortHexHash(`env:${envId}`, PROJECT_SNAPSHOT_ENV_HASH_LENGTH)}-`;
}

/**
 * Resolve a project snapshot owned by a non-default environment. The content hash preserves
 * uniqueness when a long configured snapshot slug has to be truncated to provider limits.
 */
export function namespacedProjectSnapshotName(envId: string, projectName: string, configuredSnapshot: string): string {
  const prefix = projectSnapshotNamespacePrefix(envId);
  if (configuredSnapshot.startsWith(prefix)) return configuredSnapshot;
  const base = configuredSnapshot === `env-${projectName}` ? projectName : configuredSnapshot;
  const contentHash = shortHexHash(`project-snapshot:${configuredSnapshot}`, PROJECT_SNAPSHOT_CONTENT_HASH_LENGTH);
  const slug = snapshotSlug(base, "project");
  const budget = Math.max(8, PROJECT_SNAPSHOT_MAX_LENGTH - prefix.length - contentHash.length - 1);
  const trimmed = slug.slice(0, budget).replace(/-+$/g, "") || "project";
  return `${prefix}${contentHash}-${trimmed}`;
}

function namespaceProjectsForEnvironment(
  projects: Record<string, ProjectConfig>,
  envId: string,
  usesRootNamespace: boolean,
  rootBaseSnapshot: string,
  envBaseSnapshot: string,
): Record<string, ProjectConfig> {
  if (usesRootNamespace) return { ...projects };
  return Object.fromEntries(
    Object.entries(projects).map(([name, project]) => [
      name,
      {
        ...project,
        snapshot:
          project.snapshot === rootBaseSnapshot || project.snapshot === envBaseSnapshot
            ? envBaseSnapshot
            : namespacedProjectSnapshotName(envId, name, project.snapshot),
      },
    ]),
  );
}

function projectSnapshotNames(env: ResolvedEnvironmentConfig): Map<string, string> {
  return new Map(Object.entries(env.config.projects).map(([name, project]) => [project.snapshot, name]));
}

function validateEnvironmentAccountIsolation(resolved: ResolvedEnvironmentConfig[]): void {
  const byFamily = new Map<string, ResolvedEnvironmentConfig[]>();
  for (const env of resolved) {
    for (const family of providerFamilies(env.config.provider)) {
      const list = byFamily.get(family) ?? [];
      list.push(env);
      byFamily.set(family, list);
    }
  }
  for (const [family, envs] of byFamily) {
    if (envs.length < 2) continue;
    for (let i = 0; i < envs.length; i++) {
      for (let j = i + 1; j < envs.length; j++) {
        const a = envs[i];
        const b = envs[j];
        const ap = a.config.boat.sandboxPrefix;
        const bp = b.config.boat.sandboxPrefix;
        if (!ap || !bp) {
          throw new Error(`Config invalid: boat.sandboxPrefix must be non-empty for environments "${a.id}" and "${b.id}"`);
        }
        if (ap.startsWith(bp) || bp.startsWith(ap)) {
          throw new Error(
            `Config invalid: environments "${a.id}" (sandboxPrefix "${ap}") and "${b.id}" (sandboxPrefix "${bp}") share the ${family} provider account family with overlapping sandbox prefixes. Choose non-overlapping prefixes (for example "t3a-" and "t3b-") so one environment's orphan reaper can never delete the other's sandboxes.`,
          );
        }
        if (a.config.boat.baseSnapshot === b.config.boat.baseSnapshot) {
          throw new Error(
            `Config invalid: environments "${a.id}" and "${b.id}" share the ${family} provider account family but both use baseSnapshot "${a.config.boat.baseSnapshot}". Give each environment a distinct baseSnapshot (for example "base-t3-${a.id}" and "base-t3-${b.id}").`,
          );
        }

        const aProjects = projectSnapshotNames(a);
        const bProjects = projectSnapshotNames(b);
        for (const [snapshot, projectName] of aProjects) {
          if (snapshot === b.config.boat.baseSnapshot) {
            throw new Error(
              `Config invalid: project "${projectName}" in environment "${a.id}" resolves to snapshot "${snapshot}", which is environment "${b.id}"'s baseSnapshot on the shared ${family} provider account family.`,
            );
          }
          if (bProjects.has(snapshot)) {
            throw new Error(
              `Config invalid: environments "${a.id}" and "${b.id}" share the ${family} provider account family but projects "${projectName}" and "${bProjects.get(snapshot)}" both resolve to snapshot "${snapshot}".`,
            );
          }
        }
        for (const [snapshot, projectName] of bProjects) {
          if (snapshot === a.config.boat.baseSnapshot) {
            throw new Error(
              `Config invalid: project "${projectName}" in environment "${b.id}" resolves to snapshot "${snapshot}", which is environment "${a.id}"'s baseSnapshot on the shared ${family} provider account family.`,
            );
          }
        }
      }
    }
  }
}

function disambiguateAutoSandboxPrefixes(
  resolved: ResolvedEnvironmentConfig[],
  entries: Array<readonly [string, EnvironmentEntryConfig]>,
): void {
  const rootId = resolved.find(env => env.usesRootNamespace)?.id;
  const autoPrefix = new Map(
    entries
      .filter(([id, entry]) => id !== rootId && entry.boat?.sandboxPrefix === undefined)
      .map(([id]) => [id, resolved.find((env) => env.id === id)!]),
  );
  if (autoPrefix.size === 0) return;

  const byFamily = new Map<string, ResolvedEnvironmentConfig[]>();
  for (const env of resolved) {
    for (const family of providerFamilies(env.config.provider)) {
      const list = byFamily.get(family) ?? [];
      list.push(env);
      byFamily.set(family, list);
    }
  }
  const needsHash = new Set<string>();
  for (const envs of byFamily.values()) {
    for (let i = 0; i < envs.length; i++) {
      for (let j = i + 1; j < envs.length; j++) {
        const a = envs[i];
        const b = envs[j];
        const ap = a.config.boat.sandboxPrefix;
        const bp = b.config.boat.sandboxPrefix;
        if (!ap || !bp || !(ap.startsWith(bp) || bp.startsWith(ap))) continue;
        const aAuto = autoPrefix.has(a.id);
        const bAuto = autoPrefix.has(b.id);
        if (aAuto) needsHash.add(a.id);
        if (bAuto) needsHash.add(b.id);
      }
    }
  }
  for (const id of needsHash) {
    const env = autoPrefix.get(id);
    if (!env) continue;
    env.config.boat.sandboxPrefix = `t3-${id}-${shortHexHash(`sandbox-prefix:${id}`, 4)}-`;
  }
}

// The routing default can change. The legacy state, VM prefixes and snapshot
// namespace must stay with their original environment across restarts.
const ownerFile = (dir: string) => join(dir, "environment-owner");

function stateOwner(dir: string): string | undefined {
  const file = ownerFile(dir);
  if (!existsSync(file)) return undefined;
  const owner = readFileSync(file, "utf8").trim();
  if (!ENVIRONMENT_ID_RE.test(owner)) throw new Error(`Invalid environment owner in ${file}`);
  return owner;
}

/**
 * Resolves the isolated environment configs hosted by one Sentinel process.
 * Without `environments`, the single returned environment is exactly the legacy root config.
 */
export function resolveEnvironmentConfigs(config: SentinelConfig, opts: { initializeState?: boolean } = {}): ResolvedEnvironmentConfig[] {
  if (!config.environments) {
    return [
      {
        id: "default",
        label: config.hub?.label ?? "Boat",
        host: config.hub?.host ?? null,
        isDefault: true,
        usesRootNamespace: true,
        config,
      },
    ];
  }

  if (config.hub?.ingress !== undefined) {
    throw new Error('Config invalid: root "hub.ingress" is not allowed when "environments" is configured; set ingress under each environment that needs it.');
  }

  const entries = Object.entries(config.environments);
  const defaultId = entries.find(([, entry]) => entry.default === true)?.[0] ?? entries[0]?.[0] ?? "default";
  const root = resolve(config.stateDir);
  const secondaryDir = (id: string) => join(root, "environments", id);
  const owner = stateOwner(root);
  const explicitRoot = entries.find(([, e]) => e.stateDir && resolve(e.stateDir) === root)?.[0];
  // A pre-upgrade secondary already has its own history. Never take over
  // the legacy root when the operator switches defaults during that upgrade.
  if (!owner && !explicitRoot && !config.environments[defaultId]?.stateDir &&
      ["state.json", "hub-usage"].some(name => existsSync(join(secondaryDir(defaultId), name)))) {
    throw new Error("Existing secondary state for the default environment. Start once with the original default or set its original owner's stateDir explicitly.");
  }
  const rootId = owner ?? explicitRoot ?? defaultId;
  if (rootId !== defaultId && config.slots.length) {
    throw new Error("Changing the default while classic slots are configured would move slot ownership. Keep the original default for those slots.");
  }
  const owners = new Map([[root, rootId]]);
  const resolved = entries.map(([id, entry]) => {
    const isDefault = id === defaultId;
    const usesRootNamespace = id === rootId;
    const stateDir = entry.stateDir ? resolve(entry.stateDir) : usesRootNamespace ? root : secondaryDir(id);
    const assigned = owners.get(stateDir) ?? stateOwner(stateDir);
    if (assigned && assigned !== id) {
      throw new Error(`Config invalid: environments.${id}.stateDir "${stateDir}" already belongs to ${assigned}`);
    }
    owners.set(stateDir, id);
    const rootHub = config.hub;
    const autoArchiveAfterHours = entry.autoArchiveAfterHours ?? rootHub?.autoArchiveAfterHours ?? 0;
    const vmHealth = {
      ...(rootHub?.vmHealth ?? {}),
      ...(entry.vmHealth ?? {}),
    };
    const selfLink = { ...(rootHub?.selfLink ?? {}), ...(entry.selfLink ?? {}) };
    const sharedPeerLinks = { ...(rootHub?.sharedPeerLinks ?? {}), ...(entry.sharedPeerLinks ?? {}) };
    const hub: HubConfig = {
      host: entry.host,
      label: entry.label ?? id,
      maxSandboxes: entry.maxSandboxes ?? rootHub?.maxSandboxes ?? 10,
      maxParkedSandboxes: entry.maxParkedSandboxes ?? rootHub?.maxParkedSandboxes ?? DEFAULT_MAX_PARKED_SANDBOXES,
      ...(autoArchiveAfterHours > 0 ? { autoArchiveAfterHours } : {}),
      ...(entry.autoArchiveOnLimit ?? rootHub?.autoArchiveOnLimit ? { autoArchiveOnLimit: true } : {}),
      ...((entry.rescueUnsavedWork ?? rootHub?.rescueUnsavedWork) === false ? { rescueUnsavedWork: false } : {}),
      ...(entry.ingress !== undefined ? { ingress: entry.ingress } : {}),
      ...(entry.preview ?? rootHub?.preview ? { preview: entry.preview ?? rootHub!.preview! } : {}),
      ...(Object.keys(vmHealth).length > 0 ? { vmHealth } : {}),
      ...(Object.keys(selfLink).length > 0 ? { selfLink } : {}),
      ...(Object.keys(sharedPeerLinks).length > 0 ? { sharedPeerLinks } : {}),
    };
    const {
      environments: _environments,
      hub: _rootHubConfig,
      provider: _rootProvider,
      stateDir: _rootStateDir,
      boat: rootBoat,
      t3: rootT3,
      projects: rootProjects,
      slots: rootSlots,
      ...inherited
    } = config;
    const boat = mergeDefined(rootBoat, entry.boat);
    if (!usesRootNamespace) {
      // Shared provider accounts make prefix inheritance actively dangerous: even "t3s-<env>-" still
      // starts with the legacy default "t3s-". Secondary environments therefore get independent
      // namespaces unless the operator explicitly overrides them (validated for overlap below).
      if (entry.boat?.sandboxPrefix === undefined) boat.sandboxPrefix = `t3-${id}-`;
      if (entry.boat?.baseSnapshot === undefined) boat.baseSnapshot = `base-t3-${id}`;
    }
    const projects = namespaceProjectsForEnvironment(rootProjects, id, usesRootNamespace, rootBoat.baseSnapshot, boat.baseSnapshot);
    for (const [name, gitProfile] of Object.entries(entry.projectGitProfiles ?? {})) {
      if (!Object.hasOwn(projects, name)) {
        throw new Error(`Config "environments.${id}.projectGitProfiles.${name}" requires a project in projects.`);
      }
      const project = projects[name];
      validateKlavGitRemote(config.klav, project.repo);
      projects[name] = { ...project, klav: { ...project.klav, gitProfile } };
    }
    if (entry.githubGitProfiles) validateKlavGitRemote(config.klav, "https://github.com/");
    const ciCache = entry.ciCache
      ? { ...(config.ciCache ?? {}), ...entry.ciCache }
      : config.ciCache
        ? { ...config.ciCache }
        : undefined;
    const envConfig: SentinelConfig = {
      ...inherited,
      ...(entry.githubGitProfiles ? { githubGitProfiles: entry.githubGitProfiles } : {}),
      ...(ciCache ? { ciCache } : {}),
      stateDir,
      t3: mergeDefined(rootT3, entry.t3),
      boat,
      hub,
      provider: entry.provider,
      slots: isDefault ? rootSlots : [],
      projects,
    };
    return {
      id,
      label: hub.label,
      host: hub.host,
      isDefault,
      usesRootNamespace,
      config: envConfig,
    } satisfies ResolvedEnvironmentConfig;
  });
  disambiguateAutoSandboxPrefixes(resolved, entries);
  validateEnvironmentAccountIsolation(resolved);
  for (const { id, config: env } of resolved) {
    validatePoolContainerPrefixes(env.provider, env.boat.sandboxPrefix, `environments.${id}.provider`);
  }
  // Config validation and CLI reads stay read-only. Bind only after every
  // environment is validated, before any StateStore can open another Hub.
  if (opts.initializeState) {
    for (const [dir, id] of owners) {
      if (stateOwner(dir) === id) continue;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(ownerFile(dir), id + "\n", { mode: 0o600, flag: "wx" });
    }
  }
  return resolved;
}

export function loadConfig(configPath = process.env.SENTINEL_CONFIG ?? "./sentinel.yaml"): SentinelConfig {
  const abs = resolve(configPath);
  const raw = expandEnvPlaceholders(readFileSync(abs, "utf8"));
  const parsed = YAML.parse(raw) as Partial<SentinelConfig> | null;
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Invalid YAML config at ${abs}`);
  }

  const rawSecretsMode: unknown = (parsed as Record<string, unknown>).secretsMode;
  if (rawSecretsMode !== undefined && rawSecretsMode !== "standalone" && rawSecretsMode !== "klav") {
    throw new Error(`Invalid secretsMode ${JSON.stringify(rawSecretsMode)}: expected "standalone" or "klav"`);
  }
  const secretsMode = (rawSecretsMode ?? "standalone") as SecretsMode;
  validateKlavSecretsModeBoundaries(parsed as Record<string, unknown>, secretsMode);

  const domain = requireString(parsed.domain, "domain").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const controlHost = (parsed.controlHost ?? `ctrl.${domain}`).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const listenHost = parsed.listenHost ?? "127.0.0.1";
  const listenPort = Number(parsed.listenPort ?? 8080);
  const stateDir = resolve(parsed.stateDir ?? "./data");
  const controlSecret = requireSecret(parsed.controlSecret, "controlSecret");
  const hasEnvironments = (parsed as Record<string, unknown>).environments !== undefined;
  if (hasEnvironments && (parsed as Record<string, unknown>).provider !== undefined) {
    throw new Error('Config invalid: root "provider" is not allowed when "environments" is configured; move provider under each environments.<id> entry.');
  }
  if (
    hasEnvironments &&
    parsed.hub &&
    typeof parsed.hub === "object" &&
    !Array.isArray(parsed.hub) &&
    ((parsed.hub as unknown) as Record<string, unknown>).host !== undefined
  ) {
    throw new Error('Config invalid: root "hub.host" is not allowed when "environments" is configured; each environment owns its host. Keep root "hub" only for shared defaults such as maxSandboxes or preview.');
  }

  const t3 = parseT3Config(parsed.t3, "t3");
  const boat = parseBoatConfig(parsed.boat, "boat");

  let klav: KlavGlobalConfig | undefined;
  if (parsed.klav) {
    const mode = parsed.klav.mode === "agent" ? "agent" : "proxy";
    const cliBindings = parseKlavCliBindings(parsed.klav.cliBindings, "klav.cliBindings", mode);
    if (mode === "proxy") {
      let profiles: string[] | undefined;
      if (parsed.klav.profiles !== undefined) {
        if (!Array.isArray(parsed.klav.profiles)) throw new Error('Config "klav.profiles" must be an array');
        profiles = parsed.klav.profiles.map((profile, i) => validateKlavProfileName(profile, `klav.profiles[${i}]`));
      }
      klav = {
        mode: "proxy",
        bin: parsed.klav.bin,
        issuerHome: parsed.klav.issuerHome ? resolve(parsed.klav.issuerHome) : undefined,
        issuerAgent: parsed.klav.issuerAgent,
        ...(parsed.klav.proxyPort !== undefined && parsed.klav.proxyPort !== null && String(parsed.klav.proxyPort).trim() !== ""
          ? { proxyPort: parseTcpPort(parsed.klav.proxyPort, "klav.proxyPort") }
          : {}),
        defaultTtl: parsed.klav.defaultTtl ?? "8h",
        forwardBinaryPath: parsed.klav.forwardBinaryPath ? resolve(parsed.klav.forwardBinaryPath) : undefined,
        ...(parsed.klav.forwarderUrl !== undefined || parsed.klav.forwarderSha256 !== undefined
          ? parseForwarderDownload(parsed.klav.forwarderUrl, parsed.klav.forwarderSha256)
          : {}),
        ...(profiles !== undefined ? { profiles } : {}),
        ...(parsed.klav.anthropicProfile !== undefined
          ? { anthropicProfile: validateKlavProfileName(parsed.klav.anthropicProfile, "klav.anthropicProfile") }
          : {}),
        ...(parsed.klav.openaiProfile !== undefined
          ? { openaiProfile: validateKlavProfileName(parsed.klav.openaiProfile, "klav.openaiProfile") }
          : {}),
        ...(parsed.klav.gitProfile !== undefined
          ? { gitProfile: validateKlavProfileName(parsed.klav.gitProfile, "klav.gitProfile") }
          : {}),
        gitHosts: parsed.klav.gitHosts !== undefined ? parseKlavGitHosts(parsed.klav.gitHosts, "klav.gitHosts") : [...KLAV_DEFAULT_GIT_HOSTS],
        ...(cliBindings ? { cliBindings } : {}),
        tailnetUpScriptPath: parsed.klav.tailnetUpScriptPath ? resolve(parsed.klav.tailnetUpScriptPath) : undefined,
        tailscaleOauthFile: parsed.klav.tailscaleOauthFile ? resolve(parsed.klav.tailscaleOauthFile) : undefined,
        tailnetName: parsed.klav.tailnetName ? String(parsed.klav.tailnetName).trim() : "-",
        linuxBinaryPath: parsed.klav.linuxBinaryPath ? resolve(parsed.klav.linuxBinaryPath) : undefined,
        skillPath: parsed.klav.skillPath ? resolve(parsed.klav.skillPath) : undefined,
        defaultAllow: parsed.klav.defaultAllow ?? ["list", "inject"],
        defaultDeny: parsed.klav.defaultDeny ?? ["reveal", "delete", "fill", "create", "update", "totp"],
        defaultExpires: parsed.klav.defaultExpires ?? "24h",
      };
    } else {
      klav = {
        mode: "agent",
        bin: parsed.klav.bin,
        defaultTtl: "8h",
        server: requireString(parsed.klav.server, "klav.server").replace(/\/+$/, ""),
        email: requireString(parsed.klav.email, "klav.email"),
        accountHome: resolve(requireString(parsed.klav.accountHome, "klav.accountHome")),
        masterPassword: requireSecret(parsed.klav.masterPassword, "klav.masterPassword"),
        linuxBinaryPath: parsed.klav.linuxBinaryPath ? resolve(parsed.klav.linuxBinaryPath) : undefined,
        skillPath: parsed.klav.skillPath ? resolve(parsed.klav.skillPath) : undefined,
        defaultAllow: parsed.klav.defaultAllow ?? ["list", "inject"],
        defaultDeny: parsed.klav.defaultDeny ?? ["reveal", "delete", "fill", "create", "update", "totp"],
        defaultExpires: parsed.klav.defaultExpires ?? "24h",
      };
    }
  }

  let llmProxy: LlmProxyConfig | undefined;
  if (parsed.llmProxy) {
    llmProxy = parseLlmProxyEntry(parsed.llmProxy, "llmProxy");
  }

  const rawExtraLlmProxies = (parsed as Record<string, unknown>).extraLlmProxies;
  let extraLlmProxies: LlmProxyConfig[] | undefined;
  if (rawExtraLlmProxies !== undefined) {
    if (!Array.isArray(rawExtraLlmProxies)) {
      throw new Error('Config "extraLlmProxies" must be an array of objects with host, upstreamUrl and upstreamApiKey');
    }
    extraLlmProxies = rawExtraLlmProxies.map((entry, i) => parseLlmProxyEntry(entry, `extraLlmProxies[${i}]`));
  }

  let mcpProxy: McpProxyConfig | undefined;
  if (parsed.mcpProxy) {
    const rawServers = parsed.mcpProxy.servers ?? {};
    const servers: Record<string, UpstreamMcpServerConfig> = {};
    for (const [name, srv] of Object.entries(rawServers)) {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name)) {
        throw new Error(`Invalid mcpProxy server name "${name}"`);
      }
      const url = requireString(srv?.url, `mcpProxy.servers.${name}.url`);
      const headers: Record<string, string> = {};
      if (srv?.headers && typeof srv.headers === "object") {
        for (const [hk, hv] of Object.entries(srv.headers)) {
          headers[hk] = requireSecret(hv, `mcpProxy.servers.${name}.headers.${hk}`);
        }
      }
      servers[name] = { url, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
    }
    mcpProxy = {
      host: requireString(parsed.mcpProxy.host, "mcpProxy.host").replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase(),
      servers,
    };
  }

  let hub: HubConfig | undefined;
  if (parsed.hub) {
    if (typeof parsed.hub !== "object" || Array.isArray(parsed.hub)) throw new Error('Config "hub" must be an object');
    const preview = parseHubPreviewConfig(parsed.hub.preview, "hub.preview");
    const autoArchiveAfterHours = parseAutoArchiveHours(parsed.hub.autoArchiveAfterHours, "hub.autoArchiveAfterHours");
    const host = parsed.hub.host !== undefined ? normalizeHostName(parsed.hub.host, "hub.host") : undefined;
    if (!hasEnvironments && !host) requireString(parsed.hub.host, "hub.host");
    const selfLink = parseHubSelfLinkConfig(parsed.hub.selfLink, "hub.selfLink");
    const sharedPeerLinks = parseHubSharedPeerLinksConfig(parsed.hub.sharedPeerLinks, "hub.sharedPeerLinks");
    hub = {
      ...(host ? { host } : {}),
      label: parsed.hub.label ? String(parsed.hub.label).trim() : "Boat",
      maxSandboxes: Math.max(1, Number(parsed.hub.maxSandboxes ?? 10)),
      maxParkedSandboxes: parseNonNegativeInteger(
        parsed.hub.maxParkedSandboxes,
        "hub.maxParkedSandboxes",
        DEFAULT_MAX_PARKED_SANDBOXES,
      ),
      ...(autoArchiveAfterHours > 0 ? { autoArchiveAfterHours } : {}),
      ...(parsed.hub.autoArchiveOnLimit === true ? { autoArchiveOnLimit: true } : {}),
      ...(parsed.hub.rescueUnsavedWork === false ? { rescueUnsavedWork: false } : {}),
      ...(parsed.hub.ingress !== undefined ? { ingress: parseHubIngressConfig(parsed.hub.ingress, "hub.ingress") } : {}),
      ...(preview ? { preview } : {}),
      ...(parsed.hub.vmHealth !== undefined ? { vmHealth: parseVmHealthThresholds(parsed.hub.vmHealth) } : {}),
      ...(selfLink ? { selfLink } : {}),
      ...(sharedPeerLinks ? { sharedPeerLinks } : {}),
    } as HubConfig;
  }

  const llmProxyHostOwners = new Map<string, string>();
  const registerLlmProxyHost = (host: string, path: string) => {
    const existing = llmProxyHostOwners.get(host);
    if (existing) {
      throw new Error(`Config invalid: ${path}.host "${host}" duplicates ${existing}. Each LLM proxy hostname must be unique.`);
    }
    llmProxyHostOwners.set(host, path);
  };
  if (llmProxy) registerLlmProxyHost(llmProxy.host, "llmProxy");
  extraLlmProxies?.forEach((proxy, i) => registerLlmProxyHost(proxy.host, `extraLlmProxies[${i}]`));
  const reservedHosts: Array<[string, string | undefined]> = [
    ["controlHost", controlHost.toLowerCase()],
    ["hub.host", hub?.host],
    ["mcpProxy.host", mcpProxy?.host],
  ];
  for (const [owner, rawHost] of reservedHosts) {
    const host = rawHost?.replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
    const llmOwner = host ? llmProxyHostOwners.get(host) : undefined;
    if (host && llmOwner) {
      throw new Error(`Config invalid: ${llmOwner}.host "${host}" collides with ${owner}. Choose a unique hostname for each LLM proxy.`);
    }
  }

  const provider = parseProviderConfig(parsed.provider, "provider");
  const environments = parseEnvironmentsConfig((parsed as Record<string, unknown>).environments, {
    controlHost,
    llmProxy,
    extraLlmProxies,
    mcpProxy,
    rootT3: t3,
    rootBoat: boat,
  });

  let selfUpdate: SelfUpdateConfig | undefined;
  if (parsed.selfUpdate && typeof parsed.selfUpdate === "object") {
    const raw = parsed.selfUpdate as Record<string, unknown>;
    const rawMins = raw.checkIntervalMinutes;
    const checkIntervalMinutes =
      rawMins !== undefined && rawMins !== null && rawMins !== "" ? Math.max(5, Number(rawMins)) : undefined;
    selfUpdate = {
      ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
      ...(typeof raw.autoApply === "boolean" ? { autoApply: raw.autoApply } : {}),
      ...(typeof raw.remote === "string" && raw.remote.trim() ? { remote: raw.remote.trim() } : {}),
      ...(typeof raw.branch === "string" && raw.branch.trim() ? { branch: raw.branch.trim() } : {}),
      ...(checkIntervalMinutes !== undefined && Number.isFinite(checkIntervalMinutes) ? { checkIntervalMinutes } : {}),
    };
  }

  let agentConfig: AgentConfigSyncConfig | undefined;
  if (parsed.agentConfig !== undefined) {
    if (!parsed.agentConfig || typeof parsed.agentConfig !== "object" || Array.isArray(parsed.agentConfig)) {
      throw new Error(`Config "agentConfig" must be an object`);
    }
    const raw = parsed.agentConfig as Record<string, unknown>;
    const enabled = raw.enabled === true;
    const repoDir = raw.repoDir !== undefined && raw.repoDir !== null && String(raw.repoDir).trim() !== ""
      ? resolve(expandLocalHome(requireString(raw.repoDir, "agentConfig.repoDir")))
      : undefined;
    if (enabled && !repoDir) {
      throw new Error(`Config "agentConfig.repoDir" is required when agentConfig.enabled is true`);
    }
    const rawMins = raw.checkIntervalMinutes;
    const checkIntervalMinutes =
      rawMins !== undefined && rawMins !== null && rawMins !== "" ? Math.max(5, Number(rawMins)) : undefined;
    agentConfig = {
      ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
      ...(repoDir ? { repoDir } : {}),
      ...(typeof raw.remote === "string" && raw.remote.trim() ? { remote: raw.remote.trim() } : {}),
      ...(typeof raw.branch === "string" && raw.branch.trim() ? { branch: raw.branch.trim() } : {}),
      ...(typeof raw.buildCmd === "string" && raw.buildCmd.trim() ? { buildCmd: raw.buildCmd.trim() } : {}),
      ...(checkIntervalMinutes !== undefined && Number.isFinite(checkIntervalMinutes) ? { checkIntervalMinutes } : {}),
    };
  }

  let security: SecurityConfig | undefined;
  if (parsed.security) {
    const cfa = parsed.security.cloudflareAccess;
    const da = parsed.security.dashboardAuth;
    security = {
      disableRateLimit: parsed.security.disableRateLimit === true,
      ...(cfa
        ? {
            cloudflareAccess: {
              teamDomain: requireString(cfa.teamDomain, "security.cloudflareAccess.teamDomain")
                .replace(/^https?:\/\//, "")
                .replace(/\/+$/, ""),
              aud: requireString(cfa.aud, "security.cloudflareAccess.aud"),
              ...(Array.isArray(cfa.allowedEmails) ? { allowedEmails: cfa.allowedEmails.map(String) } : {}),
            },
          }
        : {}),
      ...(da
        ? {
            dashboardAuth: {
              ...(typeof da.enabled === "boolean" ? { enabled: da.enabled } : {}),
              ...(typeof da.secret === "string" && da.secret.trim() ? { secret: requireSecret(da.secret, "security.dashboardAuth.secret") } : {}),
              ...(Array.isArray(da.allowedEmails) ? { allowedEmails: da.allowedEmails.map(String) } : {}),
              ...(typeof da.allowSignUp === "boolean" ? { allowSignUp: da.allowSignUp } : {}),
              ...(typeof da.baseUrl === "string" && da.baseUrl.trim() ? { baseUrl: da.baseUrl.trim().replace(/\/+$/, "") } : {}),
            },
          }
        : {}),
    };
  }

  const wakePolicy = parsed.wakePolicy === "on-connect" ? "on-connect" : "manual";
  const git = parseGitIdentityConfig(parsed.git, "git");
  const ciCache = parseCiCacheGlobalConfig((parsed as Record<string, unknown>).ciCache, "ciCache");
  const kontext = parseKontextConfig((parsed as Record<string, unknown>).kontext);

  const slots = Array.isArray(parsed.slots) ? parsed.slots : [];
  if (slots.length === 0 && !hub && !environments) {
    throw new Error("Config must define at least one slot in `slots` or configure `hub`/`environments`");
  }
  const seen = new Set<string>();
  const desktopProxyEnabled =
    hub?.preview?.mode === "desktop-proxy" ||
    Object.values(environments ?? {}).some((env) => env.preview?.mode === "desktop-proxy");
  for (const s of slots) {
    if (!s?.name || !SLOT_NAME_RE.test(s.name)) {
      throw new Error(`Invalid slot name "${s?.name}". Use lowercase alphanumeric + hyphens.`);
    }
    if (desktopProxyEnabled && /^p\d+-/.test(s.name)) {
      throw new Error(`Slot name "${s.name}" conflicts with hub.preview desktop-proxy hostnames (p<port>-<slug>).`);
    }
    if (seen.has(s.name)) {
      throw new Error(`Duplicate slot name "${s.name}"`);
    }
    seen.add(s.name);
  }

  const projects = parsed.projects ?? {};
  for (const [key, proj] of Object.entries(projects)) {
    if (!proj?.snapshot) {
      throw new Error(`Project "${key}" is missing required field "snapshot"`);
    }
    if (!proj?.workdir) {
      throw new Error(`Project "${key}" is missing required field "workdir"`);
    }
    if (proj.syncToRemoteOnStart !== undefined && typeof proj.syncToRemoteOnStart !== "boolean") {
      throw new Error(`Project "${key}": \`syncToRemoteOnStart\` must be true or false`);
    }
    if (proj.boatEnvironment !== undefined) {
      if (typeof proj.boatEnvironment !== "string" || !BOAT_ENVIRONMENT_NAME_RE.test(proj.boatEnvironment)) {
        throw new Error(
          `Project "${key}": \`boatEnvironment\` must be a non-empty Boat environment name (letters, digits, ".", "_" and "-" only)`,
        );
      }
    }
    if (proj.bashEnv !== undefined) {
      validateBashEnvPath(proj.bashEnv, `Project "${key}": \`bashEnv\``);
    }
    if (proj.ciCache !== undefined) {
      proj.ciCache = parseProjectCiCacheConfig(proj.ciCache, key);
    }
    const resolvedBashEnv = resolveProjectBashEnv(proj);
    if (proj.bashEnv === undefined && resolvedBashEnv !== undefined) {
      proj.bashEnv = resolvedBashEnv;
    }
    validateAutoUpsizeConfig(proj.autoUpsize, `projects.${key}.autoUpsize`);
    validateAutoKillRunawayConfig(proj.autoKillRunaway, `projects.${key}.autoKillRunaway`);
    validateAutoGrowDiskConfig(proj.autoGrowDisk, `projects.${key}.autoGrowDisk`);
    const projectGit = parseGitIdentityConfig(proj.git, `projects.${key}.git`);
    if (projectGit) proj.git = projectGit;
    else delete proj.git;
    if (proj.klav) {
      if (proj.klav.profiles !== undefined) {
        if (!Array.isArray(proj.klav.profiles)) throw new Error(`Project "${key}": klav.profiles must be an array`);
        proj.klav.profiles = proj.klav.profiles.map((profile, i) => validateKlavProfileName(profile, `projects.${key}.klav.profiles[${i}]`));
      }
      if (proj.klav.anthropicProfile !== undefined) {
        proj.klav.anthropicProfile = validateKlavProfileName(proj.klav.anthropicProfile, `projects.${key}.klav.anthropicProfile`);
      }
      if (proj.klav.openaiProfile !== undefined) {
        proj.klav.openaiProfile = validateKlavProfileName(proj.klav.openaiProfile, `projects.${key}.klav.openaiProfile`);
      }
      if (proj.klav.gitProfile !== undefined) {
        proj.klav.gitProfile = validateKlavProfileName(proj.klav.gitProfile, `projects.${key}.klav.gitProfile`);
      }
    }
    if (proj.klav && !klav) {
      throw new Error(`Project "${key}" configures \`klav\`, but top-level \`klav\` config is missing`);
    }
    if (proj.klav && proj.klav.cliBindings !== undefined) {
      const cliBindings = parseKlavCliBindings(proj.klav.cliBindings, `projects.${key}.klav.cliBindings`, klav?.mode);
      if (cliBindings) proj.klav.cliBindings = cliBindings;
      else delete proj.klav.cliBindings;
    }
  }

  if (
    klav?.mode === "proxy" &&
    parsed.klav?.gitHosts !== undefined &&
    !klav.gitProfile &&
    !Object.values(projects).some((proj) => proj.klav?.gitProfile) &&
    !Object.values(environments ?? {}).some((env) => Object.keys(env.projectGitProfiles ?? {}).length || env.githubGitProfiles)
  ) {
    throw new Error('Config "klav.gitHosts" requires klav.gitProfile, projects.<name>.klav.gitProfile, environments.<id>.projectGitProfiles, or environments.<id>.githubGitProfiles');
  }

  const resolvedConfig: SentinelConfig = {
    domain,
    controlHost,
    listenHost,
    listenPort,
    stateDir,
    controlSecret,
    secretsMode,
    notifyUrl: parsed.notifyUrl,
    t3,
    boat,
    klav,
    llmProxy,
    extraLlmProxies,
    mcpProxy,
    hub,
    ...(environments ? { environments } : {}),
    provider,
    selfUpdate,
    agentConfig,
    security,
    wakePolicy,
    ...(git ? { git } : {}),
    ...(ciCache ? { ciCache } : {}),
    ...(kontext ? { kontext } : {}),
    slots,
    projects,
  };
  // Resolving applies per-environment isolation defaults and rejects shared-account prefix/snapshot collisions.
  if (environments) resolveEnvironmentConfigs(resolvedConfig);
  else validatePoolContainerPrefixes(provider, resolvedConfig.boat.sandboxPrefix, "provider");
  return resolvedConfig;
}

function parseTcpPort(val: unknown, name: string): number {
  const n = typeof val === "number" ? val : typeof val === "string" ? Number(val) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Config "${name}" must be a TCP port from 1 to 65535`);
  }
  return n;
}

function parseForwarderDownload(urlRaw: unknown, shaRaw: unknown): { forwarderUrl: string; forwarderSha256: string } {
  if (urlRaw === undefined || shaRaw === undefined) {
    throw new Error(`Config klav.forwarderUrl and klav.forwarderSha256 must be set together`);
  }
  const forwarderUrl = requireString(urlRaw, "klav.forwarderUrl");
  if (!forwarderUrl.startsWith("https://")) {
    throw new Error(`Config "klav.forwarderUrl" must be an https:// URL`);
  }
  try {
    new URL(forwarderUrl);
  } catch {
    throw new Error(`Config "klav.forwarderUrl" is not a valid URL`);
  }
  const forwarderSha256 = requireString(shaRaw, "klav.forwarderSha256").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(forwarderSha256)) {
    throw new Error(`Config "klav.forwarderSha256" must be a 64-character hexadecimal SHA-256 digest`);
  }
  return { forwarderUrl, forwarderSha256 };
}

export function validateAutoKillRunawayConfig(raw: unknown, name: string): void {
  if (raw === undefined || raw === false) return;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Config "${name}" must be an object or false`);
  }
  const cfg = raw as Record<string, unknown>;
  const allowed = new Set<keyof AutoKillRunawayConfig>([
    "saturatedIoSomeAvg300",
    "saturatedMemAvailPct",
    "saturatedMemFullAvg300",
    "saturatedLoadPerCpu",
    "confirmScans",
    "noProgressSecs",
    "termGraceMs",
    "cooldownSecs",
  ]);
  for (const key of Object.keys(cfg)) {
    if (!allowed.has(key as keyof AutoKillRunawayConfig)) throw new Error(`Config "${name}.${key}" is not a known autoKillRunaway setting`);
  }
  const numberField = (key: keyof AutoKillRunawayConfig): number | undefined => {
    const val = cfg[key];
    if (val === undefined) return undefined;
    if (val === null) throw new Error(`Config "${name}.${key}" must be a finite number, not null`);
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(`Config "${name}.${key}" must be a finite number`);
    }
    return val;
  };

  const saturatedIoSomeAvg300 = numberField("saturatedIoSomeAvg300");
  if (saturatedIoSomeAvg300 !== undefined && (saturatedIoSomeAvg300 < 0 || saturatedIoSomeAvg300 > 100)) {
    throw new Error(`Config "${name}.saturatedIoSomeAvg300" must be from 0 to 100 (0 disables)`);
  }
  const saturatedMemAvailPct = numberField("saturatedMemAvailPct");
  if (saturatedMemAvailPct !== undefined && (saturatedMemAvailPct < 0 || saturatedMemAvailPct > 95)) {
    throw new Error(`Config "${name}.saturatedMemAvailPct" must be from 0 to 95 (0 disables)`);
  }
  const saturatedMemFullAvg300 = numberField("saturatedMemFullAvg300");
  if (saturatedMemFullAvg300 !== undefined && (saturatedMemFullAvg300 < 0 || saturatedMemFullAvg300 > 100)) {
    throw new Error(`Config "${name}.saturatedMemFullAvg300" must be from 0 to 100 (0 disables)`);
  }
  const saturatedLoadPerCpu = numberField("saturatedLoadPerCpu");
  if (saturatedLoadPerCpu !== undefined && saturatedLoadPerCpu < 0) {
    throw new Error(`Config "${name}.saturatedLoadPerCpu" must be 0 or greater`);
  }
  const confirmScans = numberField("confirmScans");
  if (confirmScans !== undefined && (!Number.isInteger(confirmScans) || confirmScans < 1)) {
    throw new Error(`Config "${name}.confirmScans" must be an integer of at least 1`);
  }
  const noProgressSecs = numberField("noProgressSecs");
  if (noProgressSecs !== undefined && noProgressSecs < 60) {
    throw new Error(`Config "${name}.noProgressSecs" must be at least 60`);
  }
  const termGraceMs = numberField("termGraceMs");
  if (termGraceMs !== undefined && (termGraceMs < 500 || termGraceMs > 60_000)) {
    throw new Error(`Config "${name}.termGraceMs" must be from 500 to 60000`);
  }
  const cooldownSecs = numberField("cooldownSecs");
  if (cooldownSecs !== undefined && cooldownSecs < 30) {
    throw new Error(`Config "${name}.cooldownSecs" must be at least 30`);
  }
}

export function validateAutoGrowDiskConfig(raw: unknown, name: string): void {
  if (raw === undefined || raw === false) return;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Config "${name}" must be an object or false`);
  }
  const cfg = raw as Record<string, unknown>;
  const allowed = new Set<keyof AutoGrowDiskConfig>([
    "enabled",
    "path",
    "thresholdPct",
    "minFreeGiB",
    "stepGiB",
    "maxGiB",
    "sustainSecs",
    "cooldownSecs",
    "notifyChat",
    "allowStopFallback",
  ]);
  for (const key of Object.keys(cfg)) {
    if (!allowed.has(key as keyof AutoGrowDiskConfig)) throw new Error(`Config "${name}.${key}" is not a known autoGrowDisk setting`);
  }
  for (const key of ["enabled", "notifyChat", "allowStopFallback"] as const) {
    if (cfg[key] !== undefined && typeof cfg[key] !== "boolean") throw new Error(`Config "${name}.${key}" must be true or false`);
  }
  if (cfg.path !== undefined) {
    if (typeof cfg.path !== "string" || !/^\/[^\s]*$/.test(cfg.path.trim()) || cfg.path.trim() !== cfg.path) {
      throw new Error(`Config "${name}.path" must be an absolute path without spaces (e.g. /data)`);
    }
  }
  const numberField = (key: keyof AutoGrowDiskConfig): number | undefined => {
    const val = cfg[key];
    if (val === undefined) return undefined;
    if (typeof val !== "number" || !Number.isFinite(val)) throw new Error(`Config "${name}.${key}" must be a finite number`);
    return val;
  };
  const thresholdPct = numberField("thresholdPct");
  if (thresholdPct !== undefined && (thresholdPct < 50 || thresholdPct > 99)) {
    throw new Error(`Config "${name}.thresholdPct" must be from 50 to 99`);
  }
  const minFreeGiB = numberField("minFreeGiB");
  if (minFreeGiB !== undefined && minFreeGiB < 0) throw new Error(`Config "${name}.minFreeGiB" must be 0 or greater (0 disables)`);
  const stepGiB = numberField("stepGiB");
  if (stepGiB !== undefined && (!Number.isInteger(stepGiB) || stepGiB < 5 || stepGiB > 256)) {
    throw new Error(`Config "${name}.stepGiB" must be a whole number from 5 to 256`);
  }
  const maxGiB = numberField("maxGiB");
  if (maxGiB !== undefined && (!Number.isInteger(maxGiB) || maxGiB < 20 || maxGiB > 1024)) {
    throw new Error(`Config "${name}.maxGiB" must be a whole number from 20 to 1024`);
  }
  const sustainSecs = numberField("sustainSecs");
  if (sustainSecs !== undefined && sustainSecs < 0) throw new Error(`Config "${name}.sustainSecs" must be 0 or greater`);
  const cooldownSecs = numberField("cooldownSecs");
  if (cooldownSecs !== undefined && cooldownSecs < 10) throw new Error(`Config "${name}.cooldownSecs" must be at least 10`);
}

function validateAutoUpsizeConfig(raw: unknown, name: string): void {
  if (raw === undefined || raw === null || raw === false) return;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Config "${name}" must be an object or false`);
  }
  const cfg = raw as Record<string, unknown>;
  const allowed = new Set([
    "to",
    "minAvailableMemPct",
    "minLoadPerCpu",
    "highLoadPerCpu",
    "sustainSecs",
    "onOomKill",
    "minMemPressureFullPct",
    "autoContinue",
  ]);
  for (const key of Object.keys(cfg)) {
    if (!allowed.has(key)) throw new Error(`Config "${name}.${key}" is not a known autoUpsize setting`);
  }
  requireString(cfg.to, `${name}.to`);

  const numberField = (
    key: "minAvailableMemPct" | "minLoadPerCpu" | "highLoadPerCpu" | "sustainSecs" | "minMemPressureFullPct",
  ): number | undefined => {
    const val = cfg[key];
    if (val === undefined || val === null) return undefined;
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(`Config "${name}.${key}" must be a finite number`);
    }
    return val;
  };
  const minAvailableMemPct = numberField("minAvailableMemPct");
  if (minAvailableMemPct !== undefined && (minAvailableMemPct <= 0 || minAvailableMemPct >= 100)) {
    throw new Error(`Config "${name}.minAvailableMemPct" must be greater than 0 and less than 100`);
  }
  const minLoadPerCpu = numberField("minLoadPerCpu");
  if (minLoadPerCpu !== undefined && minLoadPerCpu <= 0) {
    throw new Error(`Config "${name}.minLoadPerCpu" must be greater than 0`);
  }
  const highLoadPerCpu = numberField("highLoadPerCpu");
  if (highLoadPerCpu !== undefined && highLoadPerCpu < 0) {
    throw new Error(`Config "${name}.highLoadPerCpu" must be 0 or greater`);
  }
  const sustainSecs = numberField("sustainSecs");
  if (sustainSecs !== undefined && sustainSecs < 5) {
    throw new Error(`Config "${name}.sustainSecs" must be at least 5`);
  }
  const minMemPressureFullPct = numberField("minMemPressureFullPct");
  if (minMemPressureFullPct !== undefined && (minMemPressureFullPct < 0 || minMemPressureFullPct > 100)) {
    throw new Error(`Config "${name}.minMemPressureFullPct" must be from 0 to 100 (0 disables)`);
  }
  for (const key of ["onOomKill", "autoContinue"] as const) {
    if (cfg[key] !== undefined && typeof cfg[key] !== "boolean") {
      throw new Error(`Config "${name}.${key}" must be true or false`);
    }
  }
}

function optionalPositiveInteger(val: unknown, name: string): number | undefined {
  if (val === undefined || val === null) return undefined;
  const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN;
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Config "${name}" must be a positive integer (0 disables the cap)`);
  }
  return n === 0 ? undefined : n;
}

function parseNonNegativeInteger(val: unknown, name: string, fallback: number): number {
  if (val === undefined || val === null) return fallback;
  const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN;
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Config "${name}" must be a non-negative integer (0 disables the cap)`);
  }
  return n;
}

function parseVmHealthThresholds(raw: unknown): Partial<VmHealthThresholds> {
  if (raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Config \"hub.vmHealth\" must be an object");
  const out: Partial<VmHealthThresholds> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!(key in DEFAULT_VM_HEALTH_THRESHOLDS)) throw new Error(`Unknown config "hub.vmHealth.${key}"`);
    const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN;
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Config "hub.vmHealth.${key}" must be a positive number`);
    out[key as keyof VmHealthThresholds] = n;
  }
  return out;
}

const HUB_SELF_LINK_KEYS = new Set(["enabled", "access", "label"]);
const HUB_SELF_LINK_LABEL_MAX = 80;

/** Strict on purpose: a typo here must never open more than what was written. */
function parseHubSelfLinkConfig(raw: unknown, name: string): HubSelfLinkConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean") return { enabled: raw };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Config "${name}" must be true, false or an object with enabled, access and label`);
  }
  const value = raw as Record<string, unknown>;
  const unknown = Object.keys(value).find((key) => !HUB_SELF_LINK_KEYS.has(key));
  if (unknown) throw new Error(`Unknown config "${name}.${unknown}"`);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw new Error(`Config "${name}.enabled" must be true or false`);
  }
  if (value.access !== undefined && !(HUB_SELF_LINK_ACCESS_LEVELS as readonly unknown[]).includes(value.access)) {
    throw new Error(`Config "${name}.access" must be "read-only" or "full-access"`);
  }
  const label = value.label === undefined ? undefined : requireString(value.label, `${name}.label`).trim();
  if (label !== undefined && (!label || label.length > HUB_SELF_LINK_LABEL_MAX)) {
    throw new Error(`Config "${name}.label" must be 1 to ${HUB_SELF_LINK_LABEL_MAX} characters`);
  }
  return {
    ...(value.enabled !== undefined ? { enabled: value.enabled as boolean } : {}),
    ...(value.access !== undefined ? { access: value.access as HubSelfLinkAccess } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}

/** Strict like `parseHubSelfLinkConfig`: a typo never opens more than what was written. */
function parseHubSharedPeerLinksConfig(raw: unknown, name: string): HubSharedPeerLinksConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean") return { enabled: raw };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Config "${name}" must be true, false or an object with enabled and allowLoopback`);
  }
  const out: HubSharedPeerLinksConfig = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key !== "enabled" && key !== "allowLoopback") throw new Error(`Unknown config "${name}.${key}"`);
    if (typeof value !== "boolean") throw new Error(`Config "${name}.${key}" must be true or false`);
    out[key] = value;
  }
  return out;
}

function parsePositiveHours(val: unknown, name: string, fallback: number): number {
  if (val === undefined || val === null) return fallback;
  const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN;
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Config "${name}" must be a positive number of hours`);
  }
  return n;
}

function optionalStreamQuality(val: unknown): number | undefined {
  if (val === undefined || val === null) return undefined;
  const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 100) {
    throw new Error(`Config "hub.preview.streamQuality" must be an integer from 1 to 100 (0 uses the T3 default)`);
  }
  return n === 0 ? undefined : n;
}

export interface ResolvedKlavRouting {
  anthropicProfile?: string;
  openaiProfile?: string;
  gitProfile?: string;
  /** Proxy profiles for `klav sandbox start`; effective LLM, Git and CLI binding profiles are auto-included. */
  profiles: string[];
  /** Enabled CLI bindings; omitted when there are none. */
  cliBindings?: ResolvedKlavCliBinding[];
}

/**
 * Klav settings a project's VMs are provisioned with, or `null` for no Klav. A project without its own
 * `klav` block (including dynamic Hub projects and projects no longer configured) still gets a proxy
 * sandbox in proxy mode when top-level `klav.profiles`, `klav.anthropicProfile`/`openaiProfile` or an enabled
 * `klav.cliBindings` entry give it routing.
 */
export function effectiveProjectKlav(
  globalKlav: Pick<KlavGlobalConfig, "mode" | "profiles" | "anthropicProfile" | "openaiProfile" | "gitProfile" | "cliBindings"> | undefined,
  project: Pick<ProjectConfig, "klav"> | undefined,
): ProjectKlavConfig | null {
  if (project?.klav) return project.klav;
  if (
    globalKlav?.mode === "proxy" &&
    (globalKlav.anthropicProfile || globalKlav.openaiProfile || globalKlav.gitProfile || (globalKlav.profiles?.length ?? 0) > 0 ||
      resolveKlavCliBindings(globalKlav.cliBindings, undefined).length > 0)
  ) {
    return {};
  }
  return null;
}

/** Project Klav routing with top-level proxy, LLM, Git and CLI binding defaults applied. */
export function resolveKlavRouting(
  globalKlav: Pick<KlavGlobalConfig, "profiles" | "anthropicProfile" | "openaiProfile" | "gitProfile" | "cliBindings"> | undefined,
  projectKlav: Pick<ProjectKlavConfig, "profiles" | "anthropicProfile" | "openaiProfile" | "gitProfile" | "cliBindings"> | undefined,
): ResolvedKlavRouting {
  const anthropicProfile = projectKlav?.anthropicProfile ?? globalKlav?.anthropicProfile;
  const openaiProfile = projectKlav?.openaiProfile ?? globalKlav?.openaiProfile;
  const gitProfile = projectKlav?.gitProfile ?? globalKlav?.gitProfile;
  const cliBindings = resolveKlavCliBindings(globalKlav?.cliBindings, projectKlav?.cliBindings);
  const profiles = [...new Set([
    ...(globalKlav?.profiles ?? []),
    ...(projectKlav?.profiles ?? []),
    ...(anthropicProfile ? [anthropicProfile] : []),
    ...(openaiProfile ? [openaiProfile] : []),
    ...(gitProfile ? [gitProfile] : []),
    ...cliBindings.map((binding) => binding.profile),
  ])];
  return {
    ...(anthropicProfile ? { anthropicProfile } : {}),
    ...(openaiProfile ? { openaiProfile } : {}),
    ...(gitProfile ? { gitProfile } : {}),
    profiles,
    ...(cliBindings.length > 0 ? { cliBindings } : {}),
  };
}

function expandLocalHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return `${homedir()}${p.slice(1)}`;
  return p;
}

function requireString(val: unknown, name: string): string {
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Config is missing required string "${name}"`);
  }
  return val.trim();
}

function requireSecret(val: unknown, name: string): string {
  const s = requireString(val, name);
  if (s.startsWith("${") && s.endsWith("}")) {
    throw new Error(`Config "${name}" references unset environment variable ${s}`);
  }
  return s;
}

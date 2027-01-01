import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxProvider } from "./providers/types.ts";
import {
  KLAV_DEFAULT_GIT_HOSTS, KLAV_PLACEHOLDER_TOKEN, resolveKlavRouting, validateKlavGitHost, validateKlavProfileName,
  type KlavGlobalConfig, type ProjectConfig, type ProjectKlavConfig, type ResolvedKlavCliBinding, type SentinelConfig,
} from "./config.ts";
import { repositoryPathFromRemoteUrl } from "./repository-identity.ts";

export type KlavSandboxTransport = Pick<SandboxProvider, "upload" | "execOk">;

export interface KlavProvisionResult {
  /**
   * Revocation handle for the provisioned Klav identity. In proxy mode this is the Klav
   * `sandbox_id`; in agent mode it is only the ephemeral agent name (`boat-<sandboxId>`),
   * never a proxy sandbox identifier.
   */
  agentName: string;
  /**
   * Proxy mode only: the exact Klav sandbox identifier after the VM's forwarder has proven
   * that it is live for the same identifier. Omitted in agent mode and when proof is missing.
   */
  klavSandboxId?: string;
  project: string;
}

// Match klav_core::ids::SandboxId on the wire. An agent name is never a sandbox ID.
const KLAV_SANDBOX_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validates the opaque Klav proxy sandbox identifier before Sentinel persists or compares it. */
export function isKlavSandboxId(value: unknown): value is string {
  return typeof value === "string" && KLAV_SANDBOX_ID_RE.test(value);
}

/** Klav's credential proxy accepts sandbox labels of 1 to 64 characters. */
const KLAV_NAME_MAX_CHARS = 64;
const KLAV_NAME_DIGEST_CHARS = 8;

/**
 * `<prefix><sandboxId>` within Klav's limits: no control or invisible characters, no spaces around it, at most 64
 * characters. Names that already fit are unchanged. Longer ones (Docker container IDs, pooled `<backend>__<id>`) keep
 * their start and end in a digest of the full ID, so two IDs that share that start stay distinct.
 */
function boundedKlavName(prefix: string, sandboxId: string): string {
  const cleaned = sandboxId.replace(/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, "").trim();
  const name = `${prefix}${cleaned || "sandbox"}`;
  const chars = Array.from(name);
  if (chars.length <= KLAV_NAME_MAX_CHARS) return name;
  const digest = createHash("sha256").update(sandboxId).digest("hex").slice(0, KLAV_NAME_DIGEST_CHARS);
  return `${chars.slice(0, KLAV_NAME_MAX_CHARS - KLAV_NAME_DIGEST_CHARS - 1).join("")}-${digest}`;
}

/** The `--label` of a VM's Klav proxy sandbox: `t3-<sandboxId>`, shortened when Klav would refuse it. */
export function formatKlavSandboxLabel(sandboxId: string): string {
  return boundedKlavName("t3-", sandboxId);
}

interface KlavGitScope {
  repo?: string;
  githubGitProfiles?: SentinelConfig["githubGitProfiles"];
}

/** The provider is shared across environments. Pass routing context per VM, including on wake. */
export function klavGitScope(config: SentinelConfig, project: ProjectConfig | undefined): KlavGitScope {
  return { repo: project?.repo, githubGitProfiles: config.githubGitProfiles };
}

export interface KlavProvisionOptions extends KlavGitScope {
  /** Starts the proxy sandbox with exactly these profiles instead of merging the configured global/project set. */
  exclusiveProfiles?: string[];
  /**
   * Proxy mode: this VM did not boot from a baked snapshot, so install `klav-forward` (and `klav-tailnet-up`
   * when Tailscale is used) if it lacks them. Unset, nothing extra is uploaded or run.
   */
  ensureForwarder?: boolean;
}

export interface KlavClient {
  provisionForSandbox(
    boat: KlavSandboxTransport,
    sandboxId: string,
    projectKlav: ProjectKlavConfig,
    remoteHome?: string,
    opts?: KlavProvisionOptions,
  ): Promise<KlavProvisionResult>;
  revokeForSandbox(handle: string): Promise<void>;
}

export type KlavT3McpServerEntry =
  | { command: string; args?: string[]; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string> };

const T3_MCP_SERVER_NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const KLAV_SAFE_ENDPOINT = /^\/[A-Za-z0-9/._~-]*$/;

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function klavLoopbackMcpUrl(profile: string, rawUrl: string): string | null {
  if (!T3_MCP_SERVER_NAME.test(profile)) return null;
  const variable = `$KLAV_FORWARD_${profile.toUpperCase().replaceAll("-", "_")}_URL`;
  const concretePrefix = `http://127.0.0.1:${KLAV_FORWARD_PORT}/${profile}`;
  let endpoint: string | null = null;
  if (rawUrl.startsWith(variable)) {
    endpoint = rawUrl.slice(variable.length);
  } else if (rawUrl.startsWith(concretePrefix)) {
    endpoint = rawUrl.slice(concretePrefix.length);
  }
  if (!endpoint || !KLAV_SAFE_ENDPOINT.test(endpoint)) return null;
  return `${concretePrefix}${endpoint}`;
}

export function klavT3McpServersFromSetup(setupLines: readonly string[]): Record<string, KlavT3McpServerEntry> {
  const servers: Record<string, KlavT3McpServerEntry> = {
    "klav-sandbox": { command: "klav-forward", args: ["mcp"] },
  };
  for (const line of setupLines) {
    const match =
      line.match(/claude mcp add --transport http --scope user ([a-z][a-z0-9-]*) "([^"]+)"/) ??
      line.match(/codex mcp add ([a-z][a-z0-9-]*) --url "([^"]+)"/);
    if (!match) continue;
    const [, profile, rawUrl] = match;
    const url = klavLoopbackMcpUrl(profile!, rawUrl!);
    if (!url) continue;
    servers[profile!] = { url, headers: { Authorization: "Bearer klav-placeholder" } };
  }
  return servers;
}

/**
 * Writes `klav-forward env` output as t3code.service's `EnvironmentFile=`. systemd expands nothing, so its
 * `PATH=<shims>:"$PATH"` line left T3 with that literal PATH: no `tar` or `sh`, so provider updates failed and
 * Antigravity's shell tool found no `bash`. `$PATH` becomes the user manager's PATH (what the unit has without this file), else this
 * shell's. The supervisor loop in provision-base.sh sources the same file with bash and gets the same value.
 */
export function buildKlavSystemdEnvCommand(envShPath: string, envSystemdPath: string): string {
  const awkScript = [
    'BEGIN { base = ENVIRON["KLAV_BASE_PATH"] }',
    '/^PATH=/ { out = ""; s = $0; while (match(s, /["]?[$][{]?PATH[}]?["]?/)) { out = out substr(s, 1, RSTART - 1) base; s = substr(s, RSTART + RLENGTH) } $0 = out s }',
    "{ print }",
  ].join(" ");
  return [
    `klav_base_path="$(systemctl --user show-environment 2>/dev/null | sed -n 's/^PATH=//p' || true)"`,
    `sed -E "s/^export //; s/'//g" ${envShPath} | KLAV_BASE_PATH="\${klav_base_path:-$PATH}" awk ${shellQuote(awkScript)} > ${envSystemdPath}`,
  ].join("\n");
}

const KLAV_CLI_WARNING_MARKER = "t3-klav-cli-binding-warning";
/** Limit for one binding's `initCmd`, so a CLI that waits for input cannot use up the boot. */
const KLAV_CLI_INIT_TIMEOUT_SECS = 20;
const KLAV_CLI_KILL_GRACE_SECS = 5;

function klavCliBindingUrl(binding: ResolvedKlavCliBinding): string {
  return `http://127.0.0.1:${KLAV_FORWARD_PORT}/${binding.profile}`;
}

function klavCliBindingEnv(binding: ResolvedKlavCliBinding): [string, string][] {
  return Object.entries(binding.env).map(([key, value]) => [
    key,
    value.replaceAll("{{url}}", klavCliBindingUrl(binding)).replaceAll("{{placeholder}}", KLAV_PLACEHOLDER_TOKEN),
  ]);
}

/**
 * Appends the bindings' variables to env.sh (bash) and env.systemd. The second file is read by systemd and
 * sourced by bash, and only double quotes with backslash escapes mean the same to both, so these lines are
 * written directly instead of going through {@link buildKlavSystemdEnvCommand}, which drops quotes.
 */
export function buildKlavCliEnvCommands(bindings: readonly ResolvedKlavCliBinding[], envShPath: string, envSystemdPath: string): string[] {
  const vars = bindings.flatMap(klavCliBindingEnv);
  if (vars.length === 0) return [];
  const append = (lines: string[], path: string) => `printf '%s\\n' ${lines.map(shellQuote).join(" ")} >> ${path}`;
  return [
    append(vars.map(([key, value]) => `export ${key}=${shellQuote(value)}`), envShPath),
    append(vars.map(([key, value]) => `${key}="${value.replace(/[\\"$`]/g, "\\$&")}"`), envSystemdPath),
  ];
}

/**
 * Runs each binding's `initCmd` in its own shell, without stdin and under a time limit. An optional binding
 * that cannot run prints a marker line ({@link klavCliBindingWarnings}); a required one ends the script.
 */
export function buildKlavCliInitCommands(bindings: readonly ResolvedKlavCliBinding[]): string[] {
  const active = bindings.filter((binding) => binding.initCmd || binding.whenBin);
  if (active.length === 0) return [];
  return [
    `klav_cli_timeout=""; if command -v timeout >/dev/null 2>&1; then klav_cli_timeout="timeout -k ${KLAV_CLI_KILL_GRACE_SECS} ${KLAV_CLI_INIT_TIMEOUT_SECS}"; fi`,
    ...active.map((binding) => {
      const fail = (reason: string, detail: string) =>
        binding.optional
          ? `printf '%s\\n' "${KLAV_CLI_WARNING_MARKER} ${binding.name} ${reason}"`
          : `echo "klav.cliBindings.${binding.name}: ${detail}" >&2; exit 1`;
      const exports = [
        ...klavCliBindingEnv(binding),
        ["KLAV_PROFILE_URL", klavCliBindingUrl(binding)],
        ["KLAV_PLACEHOLDER", KLAV_PLACEHOLDER_TOKEN],
      ].map(([key, value]) => `${key}=${shellQuote(value!)}`);
      // ~/.local/bin: on the agents' PATH, not always on this script's.
      const path = `export PATH="$PATH:$HOME/.local/bin"`;
      const run = binding.initCmd
        ? [
            `klav_cli_status=0`,
            `( ${path}; export ${exports.join(" ")}; exec $klav_cli_timeout bash -c ${shellQuote(binding.initCmd)} ) </dev/null ${binding.optional ? ">/dev/null 2>&1" : ">&2"} || klav_cli_status=$?`,
            `if [ "$klav_cli_status" -ne 0 ]; then ${fail("exit-$klav_cli_status", "initCmd failed (exit $klav_cli_status)")}; fi`,
          ]
        : [":"];
      if (!binding.whenBin) return run.join("\n");
      return [
        `if ( ${path}; command -v -- ${shellQuote(binding.whenBin)} ) >/dev/null 2>&1; then`,
        ...run,
        `else`,
        fail("missing", `${binding.whenBin} is not installed`),
        `fi`,
      ].join("\n");
    }),
  ];
}

/** Readable warnings from the marker lines {@link buildKlavCliInitCommands} printed. */
export function klavCliBindingWarnings(bindings: readonly ResolvedKlavCliBinding[], output: string): string[] {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  return bindings.flatMap((binding) => {
    const prefix = `${KLAV_CLI_WARNING_MARKER} ${binding.name} `;
    const reason = lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
    if (!reason) return [];
    if (reason === "missing") return [`${binding.name}: ${binding.whenBin} is not installed (add it to boat.baseBakeCmd and re-bake)`];
    const code = reason.replace(/^exit-/, "");
    return [`${binding.name}: initCmd ${code === "124" || code === "137" ? "timed out" : `failed (exit ${code})`}`];
  });
}

/** Restrict each host to known owners, retaining host-wide authentication when none are known. */
export function buildKlavGitInsteadOfCommands(
  gitProfile: string,
  gitHosts: readonly string[] = KLAV_DEFAULT_GIT_HOSTS,
  scope: KlavGitScope = {},
): string[] {
  const profile = validateKlavProfileName(gitProfile, "klav.gitProfile");
  const hosts = new Set(gitHosts.map(host => validateKlavGitHost(host, "klav.gitHosts")));
  return [...hosts].flatMap(host => {
    const prefixes = new Set<string>();
    const addOwner = (owner?: string) => {
      if (!owner || owner === "." || owner === ".." || !/^[A-Za-z0-9._-]+$/.test(owner)) return;
      // Git matches insteadOf case-sensitively and removes the entire prefix from the URL.
      prefixes.add(`${owner}/`);
      prefixes.add(`${owner.toLowerCase()}/`);
    };
    if (scope.repo?.startsWith(`https://${host}/`)) addOwner(repositoryPathFromRemoteUrl(scope.repo)?.split("/")[0]);
    if (host === "github.com") {
      for (const [owner, route] of Object.entries(scope.githubGitProfiles ?? {})) {
        if (route === profile) addOwner(owner);
      }
    }
    if (!prefixes.size) prefixes.add("");
    return [...prefixes].map(prefix =>
      `git config --global --add url."http://127.0.0.1:${KLAV_FORWARD_PORT}/${profile}/${prefix}".insteadOf "https://${host}/${prefix}"`,
    );
  });
}

/** Removes every Git rewrite pointed at this VM's loopback Klav forwarder, regardless of profile. */
export function buildKlavGitInsteadOfCleanupScript(): string {
  return `klav_git_keys="$(git config --global --get-regexp '^url[.]http://127[.]0[.]0[.]1:${KLAV_FORWARD_PORT}/.*[.]insteadof$' 2>/dev/null || true)"; if [ -n "$klav_git_keys" ]; then printf '%s\n' "$klav_git_keys" | while read -r key _value; do git config --global --unset-all "$key" >/dev/null 2>&1 || true; done; fi`;
}

/** Best-effort removal of the temporary Git proxy inside a bake VM before its snapshot is taken. */
export function buildKlavGitProxyCleanupScript(): string {
  return [
    "if command -v klav-forward >/dev/null 2>&1; then if command -v timeout >/dev/null 2>&1; then timeout 20 klav-forward down >/dev/null 2>&1 || true; else klav-forward down >/dev/null 2>&1 || true; fi; fi",
    buildKlavGitInsteadOfCleanupScript(),
  ].join("\n");
}

function setupLinesWithGitProxy(setupLines: readonly string[], gitCommands: readonly string[]): string[] {
  const gitLines = [buildKlavGitInsteadOfCleanupScript(), ...gitCommands];
  const upIndex = setupLines.findIndex((line) => line.trim().startsWith("klav-forward up --daemon"));
  if (upIndex < 0) return [...setupLines, ...gitLines];
  return [...setupLines.slice(0, upIndex + 1), ...gitLines, ...setupLines.slice(upIndex + 1)];
}

const KLAV_FORWARD_EXACT_MATCH_MARKER = "t3-klav-forward-exact-match";

/**
 * Constant-output exact proof that the forwarder live in this VM belongs to the sandbox just
 * issued on the host. The expected identifier never appears in stdout; a mismatch or an older
 * forwarder simply produces no marker, so callers can withhold attribution without changing boot.
 */
function klavForwardExactMatchCommand(expectedSandboxId: string): string {
  // The raw sandbox id never enters the provider-visible command. The VM proves possession of
  // exactly that id by answering a per-provisioning salted digest challenge; stdout stays constant.
  const proofSalt = randomUUID();
  const proofHash = createHash("sha256").update(`${proofSalt}\0${expectedSandboxId}`).digest("hex");
  const nodeScript = `
const { createHash } = require("crypto");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  let parsed;
  try { parsed = JSON.parse(input); } catch {}
  const actual = parsed?.sandbox?.sandbox_id;
  const digest = typeof actual === "string" ? createHash("sha256").update(process.env.KLAV_FORWARD_PROOF_SALT + "\\0" + actual).digest("hex") : "";
  process.exit(parsed?.status === "live" && digest === process.env.KLAV_FORWARD_PROOF_HASH ? 0 : 1);
});
`;
  return [
    `for proof_attempt in 1 2 3 4 5; do`,
    `  if klav-forward status --json 2>/dev/null | KLAV_FORWARD_PROOF_SALT=${shellQuote(proofSalt)} KLAV_FORWARD_PROOF_HASH=${shellQuote(proofHash)} node -e ${shellQuote(nodeScript)}; then`,
    `    printf '%s\n' ${shellQuote(KLAV_FORWARD_EXACT_MATCH_MARKER)}`,
    `    break`,
    `  fi`,
    `  if [ "$proof_attempt" -lt 5 ]; then sleep 0.2; fi`,
    `done`,
  ].join("\n");
}

export function buildKlavT3McpMergeCommand(input: {
  settingsPath: string;
  statePath: string;
  servers: Record<string, KlavT3McpServerEntry>;
}): string {
  const nodeScript = `
const fs = require("fs");
const path = require("path");
const settingsPath = process.argv[1];
const statePath = process.argv[2];
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const keyPattern = /^[a-z][a-z0-9_-]{0,47}$/;
const rawServers = JSON.parse(process.env.KLAV_T3_MCP_SERVERS || "{}");
const servers = Object.fromEntries(
  Object.entries(isObject(rawServers) ? rawServers : {}).filter(([key, value]) => keyPattern.test(key) && isObject(value)),
);
const serverKeys = Object.keys(servers);
function writeAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, "." + path.basename(file) + ".tmp-" + process.pid + "-" + Math.random().toString(16).slice(2));
  let fd;
  try {
    fd = fs.openSync(tmp, "w", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + "\\n");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}
let current = {};
if (fs.existsSync(settingsPath)) {
  const raw = fs.readFileSync(settingsPath, "utf8");
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (!isObject(parsed)) throw new Error("top-level value is not an object");
      current = parsed;
    } catch {
      const backup = settingsPath + ".invalid-" + Date.now() + "-" + process.pid;
      try {
        fs.copyFileSync(settingsPath, backup, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(backup, 0o600);
      } catch {
        try { fs.unlinkSync(backup); } catch {}
        throw new Error("existing T3 settings.json is not valid JSON and could not be backed up");
      }
      console.warn("[klav] existing T3 settings.json was not valid JSON; backed it up before merging Klav MCP servers");
    }
  }
}
let previousKeys = [];
try {
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (isObject(state) && Array.isArray(state.keys)) {
    previousKeys = state.keys.filter((key) => typeof key === "string" && keyPattern.test(key));
  }
} catch {}
const mergedServers = { ...(isObject(current.mcpServers) ? current.mcpServers : {}) };
const looksKlavManaged = (server) => {
  if (!isObject(server)) return false;
  const transport = isObject(server.transport) ? server.transport : server;
  if (transport.command === "klav-forward") return true;
  return typeof transport.url === "string" && transport.url.startsWith("http://127.0.0.1:${KLAV_FORWARD_PORT}/");
};
for (const key of previousKeys) {
  if (!serverKeys.includes(key) && looksKlavManaged(mergedServers[key])) delete mergedServers[key];
}
for (const [key, server] of Object.entries(servers)) {
  mergedServers[key] = server;
}
writeAtomic(settingsPath, { ...current, mcpServers: mergedServers });
writeAtomic(statePath, { version: 1, keys: serverKeys });
`;
  return `KLAV_T3_MCP_SERVERS=${shellQuote(JSON.stringify(input.servers))} node -e ${shellQuote(nodeScript)} ${shellQuote(input.settingsPath)} ${shellQuote(input.statePath)}`;
}

/** Extra time for {@link KlavCliProvider}'s provisioning script when it downloads `klav-forward` itself. */
const KLAV_FORWARDER_DOWNLOAD_TIMEOUT_SECS = 240;

const KLAV_INSTALL_FUNCTION = `klav_install() {
  if [ "$(id -u)" = "0" ]; then install -D -m 0755 -o root -g root "$1" "$2"; return; fi
  sudo -n install -D -m 0755 -o root -g root "$1" "$2" 2>/dev/null || sudo install -D -m 0755 -o root -g root "$1" "$2" </dev/null
}`;

/** Downloads `klav-forward` to `tmpPath` and checks its SHA-256, like `bake base` does in provision-base.sh. */
function klavForwarderDownloadLines(url: string, sha256: string, tmpPath: string): string[] {
  return [
    `for klav_tool in curl sha256sum; do command -v "$klav_tool" >/dev/null 2>&1 || { echo "$klav_tool is required to install klav-forward" >&2; exit 1; }; done`,
    `curl -fsSL --retry 3 --connect-timeout 15 --max-time 110 --retry-max-time 110 -o ${tmpPath} ${shellQuote(url)}`,
    `klav_actual_sha="$(sha256sum ${tmpPath} | awk '{print $1}')"`,
    `if [ "$klav_actual_sha" != ${shellQuote(sha256.toLowerCase())} ]; then echo "klav-forward SHA-256 mismatch: expected ${sha256.toLowerCase()}, got $klav_actual_sha; refusing to install" >&2; exit 1; fi`,
  ];
}

export function redactKlavSecrets(text: string): string {
  return text.replace(/ksb1_[A-Za-z0-9._~-]+/g, "ksb1_[redacted]");
}

export interface KlavJsonError {
  error?: string;
  message: string;
  next?: string;
}

/** Parses the structured error line printed by `klav ... --json` (stdout), if one is there. */
export function parseKlavJsonError(stdout: string): KlavJsonError | null {
  for (const line of stdout.trim().split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const obj = JSON.parse(trimmed) as { error?: unknown; message?: unknown; next?: unknown };
      if (typeof obj.message !== "string" || !obj.message.trim()) continue;
      return {
        ...(typeof obj.error === "string" && obj.error.trim() ? { error: obj.error.trim() } : {}),
        message: redactKlavSecrets(obj.message.trim()),
        ...(typeof obj.next === "string" && obj.next.trim() ? { next: redactKlavSecrets(obj.next.trim()) } : {}),
      };
    } catch {
      // Not the JSON error line; keep looking.
    }
  }
  return null;
}

export class KlavCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly klavError?: string,
    readonly next?: string,
  ) {
    super(message);
    this.name = "KlavCommandError";
  }
}

/** Formats a failed klav CLI call from its structured JSON error when present, never leaking a sandbox package. */
export function formatKlavCommandFailure(command: string, exitCode: number, stdout: string, stderr: string): KlavCommandError {
  const structured = parseKlavJsonError(stdout);
  let detail: string;
  let klavError: string | undefined;
  let next: string | undefined;
  if (structured) {
    klavError = structured.error;
    next = structured.next;
    detail = `${structured.error ? `[${structured.error}] ` : ""}${structured.message}`;
    if (structured.next) detail += `\nNext: ${structured.next}`;
    if (
      structured.error === "klav_proxy_unreachable" &&
      /hosted|klav cloud|proxy\.klav\.dev|channel|grant/i.test(`${structured.message} ${structured.next ?? ""}`)
    ) {
      detail +=
        "\nHint: if the Klav Cloud hosted proxy was reset, re-link/approve the issuer agent and install a current klav-forward in base-t3 before retrying.";
    }
  } else {
    detail = redactKlavSecrets((stderr.trim() || stdout.trim()).slice(0, 500));
  }
  return new KlavCommandError(redactKlavSecrets(`klav ${command} failed (exit ${exitCode}): ${detail}`), exitCode, klavError, next);
}

/**
 * Integrates Klav (https://klav.dev) zero-knowledge secrets into disposable Boat VMs.
 *
 * Supports two modes:
 * 1. `mode: "proxy"` (RECOMMENDED — ADR 0036 §4, zero master password on sentinel!):
 *    - Runs on the same host as `klav-proxy serve` (default 127.0.0.1:8790).
 *    - Calls `klav sandbox start --label ... --profile ... --package-file <tmp> --json`.
 *    - Uploads the one-time `ksb1_...` package into `/run/klav-sandbox.pkg` (tmpfs) inside Boat,
 *      runs `klav-forward down --if-other-package && klav-forward up --daemon`, deletes `/run/klav-sandbox.pkg`,
 *      and writes forwarder URLs to `~/.klav-forward/env.sh`. Real API keys NEVER leave `klav-proxy`!
 *    - On archive/reset: calls `klav sandbox stop <sandbox_id> --json`.
 *
 * 2. `mode: "agent"` (fallback when not running `klav-proxy`):
 *    - Registers an ephemeral Ed25519+X25519 agent (`boat-<sandboxId>`), approves it scoped to one Klav
 *      project via `--password-stdin`, uploads `.json`+`.key` (`0600`), configures `klav mcp`, and
 *      revokes it via `klav agent revoke --yes --json` on destroy.
 */
export class KlavCliProvider implements KlavClient {
  private readonly bin: string;

  constructor(private readonly cfg: KlavGlobalConfig) {
    this.bin = cfg.bin ?? Bun.which("klav") ?? "/usr/local/bin/klav";
  }

  private async runKlav(
    args: string[],
    opts: { klavHome?: string; stdin?: string; timeoutMs?: number } = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const env: Record<string, string | undefined> = {
      ...process.env,
      KLAV_NO_DAEMON: "1",
    };
    if (opts.klavHome) env.KLAV_HOME = opts.klavHome;

    const proc = Bun.spawn([this.bin, ...args], {
      stdin: opts.stdin !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });

    if (opts.stdin !== undefined && proc.stdin) {
      proc.stdin.write(opts.stdin);
      proc.stdin.end();
    }

    const timeoutMs = opts.timeoutMs ?? 60_000;
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);

    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) {
        throw formatKlavCommandFailure(args.slice(0, 2).join(" ") || args[0] || "cli", code, stdout, stderr);
      }
      return { stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }

  async provisionForSandbox(
    boat: KlavSandboxTransport,
    sandboxId: string,
    projectKlav: ProjectKlavConfig,
    remoteHome = "/home/user",
    opts: KlavProvisionOptions = {},
  ): Promise<KlavProvisionResult> {
    if (this.cfg.mode === "proxy") {
      return this.provisionProxySandbox(boat, sandboxId, projectKlav, remoteHome, opts);
    }
    return this.provisionEphemeralAgent(boat, sandboxId, projectKlav, remoteHome);
  }

  async revokeForSandbox(handle: string): Promise<void> {
    if (this.cfg.mode === "proxy") {
      const args = ["sandbox", "stop", handle, "--json"];
      if (this.cfg.proxyPort !== undefined) args.push("--proxy-port", String(this.cfg.proxyPort));
      if (this.cfg.issuerAgent) args.push("--agent", this.cfg.issuerAgent);
      try {
        await this.runKlav(args, { klavHome: this.cfg.issuerHome });
        console.log(`[klav-proxy] stopped sandbox "${handle}"`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/No live sandbox/i.test(msg)) {
          console.log(`[klav-proxy] sandbox "${handle}" already stopped/expired`);
          return;
        }
        throw err;
      }
      return;
    }

    await this.runKlav(
      ["--no-daemon", "--password-stdin", "agent", "revoke", handle, "--yes", "--json"],
      {
        klavHome: this.cfg.accountHome,
        stdin: `${this.cfg.masterPassword}\n`,
      },
    );
    console.log(`[klav] revoked ephemeral agent "${handle}"`);
  }

  private async mintTailscaleSandboxKey(): Promise<string> {
    const file = this.cfg.tailscaleOauthFile!;
    const raw = readFileSync(file, "utf8");
    let clientId = "";
    let clientSecret = "";
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (k === "client_id") clientId = v;
      if (k === "client_secret") clientSecret = v;
    }
    if (!clientId || !clientSecret) {
      throw new Error(`Invalid Tailscale OAuth file at ${file}: expected client_id=... and client_secret=...`);
    }

    const tokenRes = await fetch("https://api.tailscale.com/api/v2/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    if (!tokenRes.ok) {
      throw new Error(`Tailscale OAuth token exchange failed (HTTP ${tokenRes.status})`);
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      throw new Error("Tailscale OAuth token response missing access_token");
    }

    const tailnet = encodeURIComponent(this.cfg.tailnetName || "-");
    const keyRes = await fetch(`https://api.tailscale.com/api/v2/tailnet/${tailnet}/keys`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenJson.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        keyType: "auth",
        description: "t3-sentinel klav sandbox",
        expirySeconds: 3600,
        capabilities: {
          devices: {
            create: {
              reusable: false,
              ephemeral: true,
              preauthorized: true,
              tags: ["tag:klav-sandbox"],
            },
          },
        },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!keyRes.ok) {
      throw new Error(`Tailscale auth key creation failed (HTTP ${keyRes.status})`);
    }
    const keyJson = (await keyRes.json()) as { key?: string };
    if (!keyJson.key || keyJson.key.startsWith("tskey-client-")) {
      throw new Error("Tailscale returned invalid auth key");
    }
    return keyJson.key;
  }

  /**
   * Puts the configured binaries in the VM's /tmp and returns the shell lines that install the missing ones.
   * The caller removes `tmpPaths` when its script exits.
   */
  private async stageForwarder(
    boat: KlavSandboxTransport,
    sandboxId: string,
  ): Promise<{ lines: string[]; tmpPaths: string[]; extraTimeoutSecs: number }> {
    const { forwardBinaryPath, forwarderUrl, forwarderSha256, tailnetUpScriptPath, tailscaleOauthFile } = this.cfg;
    const id = randomUUID();
    const forwarderTmp = `/tmp/klav-forward-${id}`;
    const tailnetTmp = `/tmp/klav-tailnet-up-${id}`;
    const lines = [KLAV_INSTALL_FUNCTION];
    const tmpPaths: string[] = [];
    const uploads: Promise<void>[] = [];
    let extraTimeoutSecs = 0;

    const hasBinary = !!forwardBinaryPath && existsSync(forwardBinaryPath);
    if (hasBinary || (forwarderUrl && forwarderSha256)) {
      tmpPaths.push(forwarderTmp);
      if (hasBinary) uploads.push(boat.upload(sandboxId, forwardBinaryPath, forwarderTmp));
      else extraTimeoutSecs = KLAV_FORWARDER_DOWNLOAD_TIMEOUT_SECS;
      lines.push(
        `if ! command -v klav-forward >/dev/null 2>&1; then`,
        ...(hasBinary ? [] : klavForwarderDownloadLines(forwarderUrl!, forwarderSha256!, forwarderTmp)),
        `klav_install ${forwarderTmp} /usr/local/bin/klav-forward`,
        `fi`,
      );
    }
    lines.push(
      `command -v klav-forward >/dev/null 2>&1 || { echo "klav.mode=proxy requires klav-forward, but this VM did not boot from a baked snapshot and has none in PATH; configure klav.forwardBinaryPath or klav.forwarderUrl + klav.forwarderSha256" >&2; exit 1; }`,
    );
    if (tailscaleOauthFile && tailnetUpScriptPath && existsSync(tailnetUpScriptPath)) {
      tmpPaths.push(tailnetTmp);
      uploads.push(boat.upload(sandboxId, tailnetUpScriptPath, tailnetTmp));
      lines.push(`[ -e /usr/local/sbin/klav-tailnet-up ] || klav_install ${tailnetTmp} /usr/local/sbin/klav-tailnet-up`);
    }
    await Promise.all(uploads);
    return { lines, tmpPaths, extraTimeoutSecs };
  }

  private async provisionProxySandbox(
    boat: KlavSandboxTransport,
    sandboxId: string,
    projectKlav: ProjectKlavConfig,
    remoteHome: string,
    opts: KlavProvisionOptions,
  ): Promise<KlavProvisionResult> {
    const routing = opts.exclusiveProfiles
      ? resolveKlavRouting(undefined, { gitProfile: projectKlav.gitProfile ?? this.cfg.gitProfile })
      : resolveKlavRouting(this.cfg, projectKlav);
    const profiles = opts.exclusiveProfiles ? [...new Set(opts.exclusiveProfiles)] : routing.profiles;
    if (profiles.length === 0) {
      throw new Error(
        "Klav proxy mode requires at least one profile in `klav.profiles`/`project.klav.profiles` or an effective `anthropicProfile`/`openaiProfile`/`gitProfile`/`cliBindings`",
      );
    }
    const ttl = projectKlav.ttl ?? this.cfg.defaultTtl;
    const tempDir = mkdtempSync(join(tmpdir(), "t3-sentinel-klav-pkg-"));
    const pkgPath = join(tempDir, "sandbox.pkg"); // must NOT exist before `klav sandbox start --package-file`
    let klavSandboxId: string | null = null;

    try {
      // Before the sandbox starts: a failed upload leaves nothing to revoke, and a slow one no package waiting
      const forwarder = opts.ensureForwarder ? await this.stageForwarder(boat, sandboxId) : null;
      const args = [
        "sandbox",
        "start",
        "--label",
        formatKlavSandboxLabel(sandboxId),
        "--ttl",
        ttl,
        "--package-file",
        pkgPath,
        "--json",
      ];
      if (this.cfg.proxyPort !== undefined) args.push("--proxy-port", String(this.cfg.proxyPort));
      if (this.cfg.issuerAgent) args.push("--agent", this.cfg.issuerAgent);
      for (const p of profiles) {
        args.push("--profile", p);
      }

      const res = await this.runKlav(args, { klavHome: this.cfg.issuerHome });
      const parsed = JSON.parse(res.stdout.trim()) as { sandbox_id?: string; setup?: string[] };
      klavSandboxId = parsed.sandbox_id ?? null;
      if (!klavSandboxId) {
        throw new Error(`klav sandbox start returned no sandbox_id: ${redactKlavSecrets(res.stdout.slice(0, 300))}`);
      }

      const shortId = klavSandboxId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase() || "sandbox";
      const tailnetSteps: string[] = [];
      if (this.cfg.tailscaleOauthFile) {
        const tsKey = await this.mintTailscaleSandboxKey();
        const tsKeyPath = join(tempDir, "tailnet.key");
        writeFileSync(tsKeyPath, tsKey, { mode: 0o600 });
        await boat.upload(sandboxId, tsKeyPath, "/dev/shm/klav-tailnet.key");
        tailnetSteps.push(
          `chmod 600 /dev/shm/klav-tailnet.key`,
          `sudo -n /usr/local/sbin/klav-tailnet-up "klav-${shortId}" < /dev/shm/klav-tailnet.key`,
          `rm -f /dev/shm/klav-tailnet.key`,
        );
      }

      // Upload one-time package into tmpfs (/dev/shm), claim with klav-forward, and delete immediately!
      await boat.upload(sandboxId, pkgPath, "/dev/shm/klav-sandbox.pkg");
      const setupLines = setupLinesWithGitProxy(
        parsed.setup ?? [
          "klav-forward down --if-other-package",
          "klav-forward up --daemon",
          'eval "$(klav-forward env)"',
        ],
        routing.gitProfile ? buildKlavGitInsteadOfCommands(routing.gitProfile, this.cfg.gitHosts, opts) : [],
      );
      const t3McpMerge = buildKlavT3McpMergeCommand({
        settingsPath: `${remoteHome}/.t3/userdata/settings.json`,
        statePath: `${remoteHome}/.klav-forward/t3-mcp-servers.json`,
        servers: klavT3McpServersFromSetup(setupLines),
      });
      const exactMatchProof = isKlavSandboxId(klavSandboxId);
      const cliBindings = routing.cliBindings ?? [];
      const envShPath = `${remoteHome}/.klav-forward/env.sh`;
      const envSystemdPath = `${remoteHome}/.klav-forward/env.systemd`;
      const provisionOutput = await boat.execOk(
        sandboxId,
        [
          `set -euo pipefail`,
          `trap 'rm -f ${["/dev/shm/klav-sandbox.pkg", "/dev/shm/klav-tailnet.key", ...(forwarder?.tmpPaths ?? [])].join(" ")}' EXIT`,
          ...(forwarder?.lines ?? []),
          ...tailnetSteps,
          `chmod 600 /dev/shm/klav-sandbox.pkg`,
          `KLAV_SANDBOX="$(cat /dev/shm/klav-sandbox.pkg)"`,
          `rm -f /dev/shm/klav-sandbox.pkg`,
          `export KLAV_SANDBOX`,
          ...setupLines,
          ...(exactMatchProof ? [klavForwardExactMatchCommand(klavSandboxId)] : []),
          `unset KLAV_SANDBOX`,
          `mkdir -p ${remoteHome}/.klav-forward`,
          t3McpMerge,
          `klav-forward env > ${remoteHome}/.klav-forward/env.sh`,
          ...(routing.openaiProfile
            ? [
                `printf '%s\\n' "export OPENAI_BASE_URL='http://127.0.0.1:${KLAV_FORWARD_PORT}/${routing.openaiProfile}'" "export OPENAI_API_KEY='klav-placeholder'" >> ${remoteHome}/.klav-forward/env.sh`,
              ]
            : []),
          `chmod 600 ${remoteHome}/.klav-forward/env.sh`,
          buildKlavSystemdEnvCommand(envShPath, envSystemdPath),
          ...buildKlavCliEnvCommands(cliBindings, envShPath, envSystemdPath),
          `chmod 600 ${remoteHome}/.klav-forward/env.systemd`,
          `grep -q 'klav-forward/env.sh' ${remoteHome}/.bashrc 2>/dev/null || echo '[ -f "$HOME/.klav-forward/env.sh" ] && source "$HOME/.klav-forward/env.sh"' >> ${remoteHome}/.bashrc`,
          ...buildKlavCliInitCommands(cliBindings),
        ].join("\n"),
        90 + (forwarder?.extraTimeoutSecs ?? 0) + cliBindings.filter((binding) => binding.initCmd).length * (KLAV_CLI_INIT_TIMEOUT_SECS + KLAV_CLI_KILL_GRACE_SECS),
      );
      for (const warning of klavCliBindingWarnings(cliBindings, typeof provisionOutput === "string" ? provisionOutput : "")) {
        console.warn(`[klav-proxy] CLI binding for Boat ${sandboxId}: ${warning}`);
      }

      console.log(`[klav-proxy] started sandbox (profiles=${profiles.join(",")}) for Boat ${sandboxId}`);
      const forwarderExactMatch =
        exactMatchProof &&
        typeof provisionOutput === "string" &&
        provisionOutput.split(/\r?\n/).some((line) => line.trim() === KLAV_FORWARD_EXACT_MATCH_MARKER);
      return {
        agentName: klavSandboxId,
        ...(forwarderExactMatch ? { klavSandboxId } : {}),
        project: profiles.join(","),
      };
    } catch (err) {
      if (klavSandboxId) {
        await this.revokeForSandbox(klavSandboxId).catch(() => {});
      }
      throw err;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  private async provisionEphemeralAgent(
    boat: KlavSandboxTransport,
    sandboxId: string,
    projectKlav: ProjectKlavConfig,
    remoteHome: string,
  ): Promise<KlavProvisionResult> {
    if (!projectKlav.project) {
      throw new Error("Klav agent mode requires `project.klav.project`");
    }
    const agentName = boundedKlavName("boat-", sandboxId);
    const tempHome = mkdtempSync(join(tmpdir(), "t3-sentinel-klav-"));

    try {
      const reg = await this.runKlav(
        [
          "agent",
          "register",
          "--name",
          agentName,
          "--server",
          this.cfg.server!,
          "--email",
          this.cfg.email!,
          "--note",
          `t3-sentinel sandbox ${sandboxId} (${projectKlav.project})`,
          "--key-store",
          "file",
        ],
        { klavHome: tempHome },
      );
      const words = reg.stdout.trim().replace(/\s+/g, " ");
      if (!words) throw new Error("klav agent register returned no pairing words");

      const allow = (projectKlav.allow ?? this.cfg.defaultAllow).join(",");
      const deny = (projectKlav.deny ?? this.cfg.defaultDeny).join(",");
      const expires = projectKlav.expires ?? this.cfg.defaultExpires;

      const approveArgs = [
        "--no-daemon",
        "--password-stdin",
        "agent",
        "approve",
        agentName,
        "--project",
        projectKlav.project,
        "--allow",
        allow,
        "--deny",
        deny,
        "--expires",
        expires,
        "--words",
        words,
      ];
      if (projectKlav.policyFile) {
        approveArgs.push("--policy-file", projectKlav.policyFile);
      }

      await this.runKlav(approveArgs, {
        klavHome: this.cfg.accountHome,
        stdin: `${this.cfg.masterPassword}\n`,
      });

      await this.runKlav(["agent", "status", "--json"], { klavHome: tempHome }).catch((err) => {
        console.warn(`[klav] non-fatal TOFU status pin failed for ${agentName}:`, err);
      });

      const localJsonPath = join(tempHome, "agents", `${agentName}.json`);
      const localKeyPath = join(tempHome, "agents", `${agentName}.key`);
      if (!existsSync(localJsonPath) || !existsSync(localKeyPath)) {
        throw new Error(`Expected Klav agent files missing in ${tempHome}/agents`);
      }

      const remoteAgentsDir = `${remoteHome}/.config/klav/agents`;
      const remoteJsonPath = `${remoteAgentsDir}/${agentName}.json`;
      const remoteKeyPath = `${remoteAgentsDir}/${agentName}.key`;

      const agentMeta = JSON.parse(readFileSync(localJsonPath, "utf8")) as Record<string, unknown>;
      if (agentMeta.key_store && typeof agentMeta.key_store === "object") {
        (agentMeta.key_store as Record<string, unknown>).path = remoteKeyPath;
      }
      writeFileSync(localJsonPath, JSON.stringify(agentMeta, null, 2), { mode: 0o600 });

      await boat.execOk(sandboxId, `mkdir -p ${remoteAgentsDir} && chmod 700 ${remoteHome}/.config/klav ${remoteAgentsDir}`, 30);
      await boat.upload(sandboxId, localJsonPath, remoteJsonPath);
      await boat.upload(sandboxId, localKeyPath, remoteKeyPath);
      await boat.execOk(
        sandboxId,
        [
          `chmod 600 ${remoteJsonPath} ${remoteKeyPath}`,
          `KLAV_AGENT=${agentName} node -e '`,
          `const fs = require("fs"), os = require("os"), path = require("path");`,
          `const agent = process.env.KLAV_AGENT;`,
          `const claudeFile = path.join(os.homedir(), ".claude.json");`,
          `const claude = fs.existsSync(claudeFile) ? JSON.parse(fs.readFileSync(claudeFile, "utf8")) : {};`,
          `claude.mcpServers = { ...(claude.mcpServers || {}), klav: { command: "klav", args: ["mcp"], env: { KLAV_AGENT: agent } } };`,
          `fs.writeFileSync(claudeFile, JSON.stringify(claude, null, 2), { mode: 0o600 });`,
          `'`,
        ].join("\n"),
        30,
      );

      console.log(`[klav] provisioned ephemeral agent "${agentName}" for project "${projectKlav.project}"`);
      return { agentName, project: projectKlav.project };
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  }
}

/**
 * Port `klav-forward` answers on inside the VM. Not `KlavGlobalConfig.proxyPort`: that is the port of
 * `klav-proxy serve` on the issuer host.
 */
export const KLAV_FORWARD_PORT = 8790;

/** What one probe of the VM found; collected by a script, judged here so the decision is testable. */
export interface ForwarderFacts {
  /** Exit code of `klav-forward down`; `null` when it was not run or `klav-forward` is missing. */
  downExit: number | null;
  /** Something listens on 127.0.0.1:{@link KLAV_FORWARD_PORT}. */
  listening: boolean;
  /** PID recorded in `~/.klav-forward/state.json`, when one is there. */
  statePid: number | null;
  /** `/proc/<statePid>/comm`, when that process exists. */
  comm: string | null;
  /** `statePid` holds the listening socket on 127.0.0.1:{@link KLAV_FORWARD_PORT}. */
  pidOwnsListener: boolean;
}

export type ForwarderVerdict =
  | { action: "none" }
  | { action: "stop"; pid: number }
  | { action: "refuse"; reason: string };

const FORWARD_PORT_HEX = KLAV_FORWARD_PORT.toString(16).toUpperCase().padStart(4, "0");

/** Shell lines that set `inodes` to the socket inodes listening on 127.0.0.1:8790 (no `ss` needed). */
const LISTENER_INODES = [
  `inodes="$(awk 'NR>1 && toupper($2)=="0100007F:${FORWARD_PORT_HEX}" && $4=="0A" {print $10}' /proc/net/tcp 2>/dev/null)"`,
];

/** Shell lines that set `owns=1` when `$pid` holds one of `$inodes`. */
const PID_OWNS_LISTENER = [
  `owns=0`,
  `for ino in $inodes; do`,
  `  if ls -l "/proc/$pid/fd" 2>/dev/null | grep -qF "socket:[$ino]"; then owns=1; fi`,
  `done`,
];

/**
 * Runs `klav-forward down` (bounded, output discarded: it never carries the package or the env), then
 * prints only facts as `key=value` lines. Never prints the state file, the package or `klav-forward env`.
 */
export function forwarderProbeScript(downTimeoutSecs = 20): string {
  return [
    `# t3s:klav-forward-probe`,
    `set +e`,
    `if command -v klav-forward >/dev/null 2>&1; then`,
    `  if command -v timeout >/dev/null 2>&1; then timeout ${downTimeoutSecs} klav-forward down >/dev/null 2>&1; else klav-forward down >/dev/null 2>&1; fi`,
    `  echo "down_exit=$?"`,
    `fi`,
    ...LISTENER_INODES,
    `if [ -n "$inodes" ]; then echo "listening=1"; else echo "listening=0"; fi`,
    // The forwarder's own PID is the top-level "pid" key (seen on production VMs)
    `pid="$(grep -oE '"pid"[[:space:]]*:[[:space:]]*[0-9]+' "$HOME/.klav-forward/state.json" 2>/dev/null | head -n1 | grep -oE '[0-9]+$')"`,
    `echo "state_pid=$pid"`,
    `if [ -n "$pid" ] && [ -d "/proc/$pid" ]; then`,
    `  echo "comm=$(cat "/proc/$pid/comm" 2>/dev/null)"`,
    ...PID_OWNS_LISTENER.map((l) => `  ${l}`),
    `  echo "owns_listener=$owns"`,
    `fi`,
    `exit 0`,
  ].join("\n");
}

export function parseForwarderProbe(stdout: string): ForwarderFacts {
  const kv = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^([a-z_]+)=(.*)$/);
    if (m) kv.set(m[1]!, m[2]!.trim());
  }
  const int = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : null);
  return {
    downExit: int(kv.get("down_exit")),
    listening: kv.get("listening") === "1",
    statePid: int(kv.get("state_pid")),
    comm: kv.get("comm") || null,
    pidOwnsListener: kv.get("owns_listener") === "1",
  };
}

/**
 * Stops a forwarder only when it is provably the one the Hub started: the PID from its state file is a
 * `klav-forward` process that itself listens on 127.0.0.1:8790. Anything else on the port is left alone.
 */
export function judgeForwarder(f: ForwarderFacts): ForwarderVerdict {
  if (!f.listening) return { action: "none" };
  if (f.statePid === null || f.statePid <= 1) {
    return { action: "refuse", reason: `port ${KLAV_FORWARD_PORT} is in use and ~/.klav-forward/state.json names no process` };
  }
  if (f.comm !== "klav-forward") {
    return { action: "refuse", reason: `port ${KLAV_FORWARD_PORT} is in use and the recorded PID is not a klav-forward process` };
  }
  if (!f.pidOwnsListener) {
    return { action: "refuse", reason: `port ${KLAV_FORWARD_PORT} is held by another process than the recorded klav-forward` };
  }
  return { action: "stop", pid: f.statePid };
}

/** Re-checks the PID right before signalling it (it may have exited or been reused), then TERM, then KILL. */
export function forwarderStopScript(pid: number, termTimeoutSecs = 10): string {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`refusing to stop PID ${pid}`);
  const polls = Math.max(1, Math.round(termTimeoutSecs * 5));
  return [
    `# t3s:klav-forward-stop`,
    `set +e`,
    `pid=${pid}`,
    `if [ "$(cat "/proc/$pid/comm" 2>/dev/null)" != "klav-forward" ]; then echo "stop=mismatch"; exit 0; fi`,
    ...LISTENER_INODES,
    ...PID_OWNS_LISTENER,
    `if [ "$owns" != "1" ]; then echo "stop=mismatch"; exit 0; fi`,
    `kill -TERM "$pid" 2>/dev/null`,
    `for _ in $(seq 1 ${polls}); do [ -d "/proc/$pid" ] || { echo "stop=term"; exit 0; }; sleep 0.2; done`,
    `kill -KILL "$pid" 2>/dev/null`,
    `for _ in $(seq 1 25); do [ -d "/proc/$pid" ] || { echo "stop=kill"; exit 0; }; sleep 0.2; done`,
    `echo "stop=alive"`,
    `exit 0`,
  ].join("\n");
}

export type ForwarderReleaseOutcome = "clear" | "stopped";

/**
 * Leaves 127.0.0.1:8790 free in a VM: `klav-forward down`, and when a leftover forwarder still answers
 * because `down` cannot reach it (another version's control socket), stops it itself, but only after
 * {@link judgeForwarder} verified it. Throws, with a message free of secrets, when the port stays taken.
 */
export async function releaseVmForwarder(
  boat: Pick<SandboxProvider, "exec">,
  sandboxId: string,
  opts: { termTimeoutSecs?: number } = {},
): Promise<ForwarderReleaseOutcome> {
  const probe = await boat.exec(sandboxId, forwarderProbeScript(), 60);
  const facts = parseForwarderProbe(probe.stdout);
  const verdict = judgeForwarder(facts);
  if (verdict.action === "none") return "clear";
  if (verdict.action === "refuse") throw new Error(`klav-forward cleanup: ${verdict.reason}; nothing was stopped`);

  const termTimeoutSecs = opts.termTimeoutSecs ?? 10;
  const res = await boat.exec(sandboxId, forwarderStopScript(verdict.pid, termTimeoutSecs), termTimeoutSecs + 30);
  const outcome = res.stdout.match(/stop=(term|kill|mismatch|alive)/)?.[1] ?? "unknown";
  if (outcome === "term" || outcome === "kill") {
    console.log(
      `[klav-forward] stopped leftover forwarder (pid ${verdict.pid}, ${outcome === "term" ? "TERM" : "KILL"}) in ${sandboxId}; \`klav-forward down\` exited ${facts.downExit ?? "n/a"}`,
    );
    return "stopped";
  }
  throw new Error(`klav-forward cleanup: leftover forwarder pid ${verdict.pid} was not stopped (${outcome})`);
}

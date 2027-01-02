import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentConfigSync } from "./agent-config-sync.ts";
import {
  asSandboxProvider,
  assertRequiredProviderApiKey,
  createSandboxProvider,
  type LegacyBoatClient,
  type SandboxProvider,
} from "./providers/index.ts";
import { createBoatOAuthManagerFromConfig, type BoatOAuthManager } from "./boat-oauth.ts";
import { boatApiProviderConfig, effectiveSecretsMode, loadConfig, resolveEnvironmentConfigs, type HubIngressConfig, type SentinelConfig } from "./config.ts";
import { ControlPlane } from "./control.ts";
import { DashboardAuth } from "./dashboard-auth.ts";
import type { EnvironmentRuntime } from "./environment.ts";
import { HubServer, type HubSocketData } from "./hub.ts";
import {
  WrappedHarvestStore,
  extractParentDelegationsBackfill,
  isValidWrappedBackfillId,
  sanitizeWrappedBackfillId,
  validateWrappedHistory,
} from "./hub-wrapped.ts";
import type { PortGatewayWsData } from "./hub-port-gateway.ts";
import { JobManager } from "./jobs.ts";
import { KlavCliProvider, type KlavClient } from "./klav.ts";
import { LifecycleManager } from "./lifecycle.ts";
import { LlmProxy, type SandboxTokenState } from "./llm-proxy.ts";
import { createProviderSessionSharedState } from "./provider-sessions.ts";
import { runStdioMcp } from "./mcp.ts";
import { normalizeGitRemoteUrl } from "./repository-identity.ts";
import { UpstreamMcpProxy } from "./mcp-proxy.ts";
import { SlotProxy, type WsData } from "./proxy.ts";
import { AuthRateLimiter, applySecurityHeaders } from "./security.ts";
import { SelfUpdater, type CmdRunner } from "./self-update.ts";
import type { WebSocketUpgradeServer } from "./ws-upgrade.ts";
import { isVcsRefsResult, type SharedProjectTemplateLookup } from "./vcs-refs.ts";
import { StateStore } from "./state.ts";

export type ServerWsData = WsData | HubSocketData | PortGatewayWsData;

export type { EnvironmentRuntime } from "./environment.ts";

export interface SentinelServerHandle {
  server: Bun.Server<ServerWsData>;
  state: StateStore;
  lifecycle: LifecycleManager;
  proxy: SlotProxy;
  hub?: HubServer;
  environments: Map<string, EnvironmentRuntime>;
  defaultEnvironmentId: string;
  control: ControlPlane;
  jobs: JobManager;
  boatOAuth?: BoatOAuthManager;
  boatOAuthByEnv?: Map<string, BoatOAuthManager>;
  dashboardAuth?: DashboardAuth;
  selfUpdater?: SelfUpdater;
  agentConfigSync?: AgentConfigSync;
  stop: () => void;
}

export function hubT3VersionWarning(config: SentinelConfig): string | null {
  const offenders = resolveEnvironmentConfigs(config).filter((env) => env.config.hub && env.config.t3.version === "latest");
  if (offenders.length === 0) return null;
  const envNote = config.environments ? ` in environment(s) ${offenders.map((env) => env.id).join(", ")}` : "";
  return (
    `[sentinel] warning: t3.version is "latest"${envNote}. Pin an exact T3 version in sentinel.yaml ` +
    'matching your Desktop/Mobile clients; "latest" can change under existing Hub chats and makes bakes harder to reproduce.'
  );
}

export function klavAgentModeDeprecationWarning(config: SentinelConfig): string | null {
  if (config.klav?.mode !== "agent") return null;
  return (
    '[klav] warning: klav.mode "agent" is deprecated because it stores the Klav master password in sentinel.yaml. ' +
    'Migrate to klav.mode "proxy" with secretsMode "klav" so klav-proxy / Klav Sentinel owns secrets without a master password on sentinel.'
  );
}

export function secretsModeStartupLog(config: SentinelConfig): string {
  const mode = effectiveSecretsMode(config);
  const detail = mode === "klav" ? "LLM/MCP/project env secrets delegated to Klav" : "standalone secret ownership";
  const sessions = config.t3.persistProviderSessions ?? [];
  const sessionNote = sessions.length > 0 ? `; local CLI session persistence active for ${sessions.join(", ")}` : "";
  return `[sentinel] secrets mode: ${mode} (${detail}${sessionNote})`;
}

export function createSentinelServer(
  config: SentinelConfig,
  providerOrLegacy?: SandboxProvider | LegacyBoatClient,
  opts: {
    startBackgroundLoops?: boolean;
    hubIngress?: HubIngressConfig;
    serveControl?: boolean;
    klav?: KlavClient;
    boatOAuth?: BoatOAuthManager;
    dashboardAuth?: DashboardAuth;
    selfUpdater?: SelfUpdater;
    selfUpdateRunCmd?: CmdRunner;
    selfUpdateRepoDir?: string;
    agentConfigSync?: AgentConfigSync;
    providers?: Record<string, SandboxProvider | LegacyBoatClient>;
  } = {},
): SentinelServerHandle {
  const resolved = resolveEnvironmentConfigs(config, { initializeState: true });
  if (opts.hubIngress && config.environments) {
    throw new Error("Set ingress on each named environment instead of using hubIngress");
  }
  const serveControl = opts.serveControl !== false && !opts.hubIngress;
  const legacyHosts = new Set([
    ...(serveControl ? [config.controlHost, "localhost", "127.0.0.1"] : []),
    config.llmProxy?.host,
    config.mcpProxy?.host,
    ...(config.extraLlmProxies ?? []).map((proxy) => proxy.host),
    ...resolved.filter(({ config }) => !config.hub?.ingress && !opts.hubIngress).map(({ host }) => host),
  ].flatMap((host) => host ? [host.toLowerCase().split(":")[0]] : []));
  const ingressById = new Map<string, HubIngressConfig>();
  const ingressByAuthority = new Map<string, { envId: string; origin: string; forwardWatchdog: boolean }>();
  for (const entry of resolved) {
    const ingress = entry.config.hub?.ingress ?? opts.hubIngress;
    if (!ingress) continue;
    if (!entry.config.hub || entry.config.hub.preview?.mode === "desktop-proxy") {
      throw new Error("Hub ingress requires a Hub without the desktop port gateway");
    }
    if (!ingress.origins.includes(ingress.pairingOrigin)) {
      throw new Error("Hub ingress pairingOrigin must be one of its origins");
    }
    for (const origin of ingress.origins) {
      const url = new URL(origin);
      if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin ||
          ingressByAuthority.has(url.host) || legacyHosts.has(url.hostname)) {
        throw new Error("Hub ingress requires canonical HTTP(S) origins with unique, unreserved authorities");
      }
      ingressByAuthority.set(url.host, { envId: entry.id, origin, forwardWatchdog: ingress.forwardWatchdog === true });
    }
    ingressById.set(entry.id, ingress);
  }
  const boatApiEnvs = resolved.filter((env) => boatApiProviderConfig(env.config.provider));
  const primaryBoatApiEnv = boatApiEnvs.find((env) => env.isDefault) ?? boatApiEnvs[0];
  const boatOAuthByEnv = new Map<string, BoatOAuthManager>();
  if (opts.boatOAuth && primaryBoatApiEnv) {
    boatOAuthByEnv.set(primaryBoatApiEnv.id, opts.boatOAuth);
  } else if (!opts.boatOAuth) {
    for (const env of boatApiEnvs) {
      const manager = createBoatOAuthManagerFromConfig(env.config);
      if (manager) boatOAuthByEnv.set(env.id, manager);
    }
  }
  const boatOAuth = primaryBoatApiEnv ? boatOAuthByEnv.get(primaryBoatApiEnv.id) : undefined;
  // Dashboard auth storage stays at the root stateDir; only the boat-api provider descriptor is
  // borrowed from the preferred resolved environment so multi-environment layouts enable Boat OAuth.
  const dashboardAuthConfig = primaryBoatApiEnv ? { ...config, provider: boatApiProviderConfig(primaryBoatApiEnv.config.provider) } : config;
  const dashboardAuth =
    opts.dashboardAuth ??
    (config.security?.dashboardAuth?.enabled !== false ? new DashboardAuth(dashboardAuthConfig, { boatOAuth }) : undefined);
  if (boatOAuth && dashboardAuth) boatOAuth.setDisconnectHook(() => dashboardAuth.clearBoatAccountTokens());
  const klav = opts.klav ?? (config.klav ? new KlavCliProvider(config.klav) : undefined);
  const rateLimiter = config.security?.disableRateLimit ? undefined : new AuthRateLimiter();
  const multiEnvironment = resolved.length > 1;

  const environments = new Map<string, EnvironmentRuntime>();
  const sharedState = createProviderSessionSharedState();
  const normalizedRepoKey = (repo: string): string | null => {
    try {
      const normalized = normalizeGitRemoteUrl(repo).trim();
      return normalized || null;
    } catch {
      return null;
    }
  };
  const findSharedProjectTemplate = (repo: string, selfId: string): ReturnType<SharedProjectTemplateLookup> => {
    const wanted = normalizedRepoKey(repo);
    if (!wanted) return undefined;
    let defaultBranchOnly: ReturnType<SharedProjectTemplateLookup>;
    for (const other of environments.values()) {
      if (other.id === selfId) continue;
      for (const [projectKey, project] of Object.entries(other.state.getAllProjects(other.config))) {
        if (!project.repo || normalizedRepoKey(project.repo) !== wanted) continue;
        const template = other.state.getHub()?.projectTemplates[projectKey];
        if (!template) continue;
        const vcsRefs = isVcsRefsResult(template.vcsRefs) ? (template.vcsRefs as Record<string, unknown>) : undefined;
        const defaultBranch = typeof template.defaultBranch === "string" && template.defaultBranch.trim() ? template.defaultBranch : undefined;
        if (vcsRefs) {
          return {
            ...(defaultBranch ? { defaultBranch } : {}),
            vcsRefs,
          };
        }
        if (defaultBranch && !defaultBranchOnly) defaultBranchOnly = { defaultBranch };
      }
    }
    return defaultBranchOnly;
  };
  const externalSandboxOwner = (selfId: string, sandbox: { id: string; name?: string }): boolean => {
    for (const other of environments.values()) {
      if (other.id === selfId) continue;
      if (other.state.getHubSandbox(sandbox.id)) return true;
      if (other.state.listSlots().some((slot) => slot.sandboxId === sandbox.id)) return true;
      if (other.state.listPendingDeletes().some((pending) => pending.sandboxId === sandbox.id)) return true;
      if (other.lifecycle.ownsInFlightSandbox(sandbox.id)) return true;
      if (sandbox.name && sandbox.name.startsWith(other.config.boat.sandboxPrefix)) return true;
    }
    return false;
  };
  for (const entry of resolved) {
    const override = opts.providers?.[entry.id] ?? (entry.isDefault ? providerOrLegacy : undefined);
    const envOAuth = boatOAuthByEnv.get(entry.id);
    const ingress = ingressById.get(entry.id);
    const provider = override ? asSandboxProvider(override) : createSandboxProvider(entry.config, { boatOAuth: envOAuth });
    const state = new StateStore(entry.config.stateDir, entry.config, {
      projectSnapshotNamespace: entry.usesRootNamespace ? undefined : entry.id,
      rootBaseSnapshot: entry.usesRootNamespace ? undefined : config.boat.baseSnapshot,
    });
    const lifecycle = new LifecycleManager(entry.config, state, provider, klav, {
      isExternalSandboxOwner: (sandbox) => externalSandboxOwner(entry.id, sandbox),
      credentialsDir: join(config.stateDir, "credentials"),
      sharedState,
      watchdogCallbackOrigin: ingress?.forwardWatchdog ? ingress.pairingOrigin : undefined,
    });
    const proxy = new SlotProxy(entry.config, state, lifecycle, rateLimiter);
    const hub = entry.config.hub
      ? new HubServer(entry.config, state, provider, lifecycle, klav, rateLimiter, {
          previewSlugSalt: multiEnvironment ? entry.id : undefined,
          envId: multiEnvironment ? entry.id : undefined,
          findSharedProjectTemplate: (repo) => findSharedProjectTemplate(repo, entry.id),
          pairingOrigin: ingress?.pairingOrigin,
        })
      : undefined;
    environments.set(entry.id, {
      id: entry.id,
      label: entry.label,
      host: entry.host,
      isDefault: entry.isDefault,
      config: entry.config,
      provider,
      state,
      lifecycle,
      proxy,
      hub,
    });
  }
  const defaultEnvironmentId = resolved.find((env) => env.isDefault)?.id ?? resolved[0].id;
  const defaultEnv = environments.get(defaultEnvironmentId)!;
  const jobs = new JobManager();
  let stopFn: () => void = () => {};
  const busyAcrossEnvironments = (): string | null => {
    for (const env of environments.values()) {
      const busy = env.lifecycle.hasActiveWork() ?? env.hub?.hasInFlightActivity() ?? null;
      if (busy) return `[${env.id}] ${busy}`;
    }
    return null;
  };
  const selfUpdater =
    opts.selfUpdater ??
    new SelfUpdater(config.selfUpdate, {
      ...(opts.selfUpdateRepoDir ? { repoDir: opts.selfUpdateRepoDir } : {}),
      ...(opts.selfUpdateRunCmd ? { runCmd: opts.selfUpdateRunCmd } : {}),
      isBusy: busyAcrossEnvironments,
      onRestart: () => {
        stopFn();
        process.exit(0);
      },
    });
  const allSyncDirs = Array.from(
    new Map(
      resolved.flatMap((env) => env.config.boat.syncDirs ?? []).map((dir) => [`${dir.from}\0${dir.to}`, dir]),
    ).values(),
  );
  const agentConfigSync =
    opts.agentConfigSync ??
    new AgentConfigSync(config.agentConfig, { syncDirs: allSyncDirs });
  const control = new ControlPlane({
    config,
    state: defaultEnv.state,
    lifecycle: defaultEnv.lifecycle,
    proxy: defaultEnv.proxy,
    jobs,
    hub: defaultEnv.hub,
    rateLimiter,
    boatOAuth,
    dashboardAuth,
    selfUpdater,
    agentConfigSync,
    environments,
    boatOAuthByEnv,
  });

  // Token-bearing proxy hostnames are shared by the process, while their ephemeral token lookup
  // spans every isolated environment (single-environment behavior is unchanged).
  const tokenState: SandboxTokenState = {
    listSlots: () => Array.from(environments.values()).flatMap((env) => env.state.listSlots()),
    listHubSandboxes: () => Array.from(environments.values()).flatMap((env) => env.state.listHubSandboxes()),
  };
  const llmProxies = new Map<string, LlmProxy>();
  if (config.llmProxy) {
    llmProxies.set(config.llmProxy.host.toLowerCase(), new LlmProxy(config.llmProxy, tokenState, rateLimiter));
  }
  for (const extraProxy of config.extraLlmProxies ?? []) {
    llmProxies.set(extraProxy.host.toLowerCase(), new LlmProxy(extraProxy, tokenState, rateLimiter));
  }
  const mcpProxy = config.mcpProxy ? new UpstreamMcpProxy(config.mcpProxy, tokenState, rateLimiter) : null;

  if (opts.startBackgroundLoops !== false) {
    for (const env of environments.values()) {
      env.lifecycle.startBackgroundLoops();
      env.hub?.startBackgroundLoops();
    }
    selfUpdater.start();
    agentConfigSync.start();
  }

  let server!: Bun.Server<ServerWsData>;
  const upgradeServerFor = <T extends object>(envId: string): WebSocketUpgradeServer<T> => ({
    upgrade: (req, options) =>
      server.upgrade(req, {
        ...(options.headers ? { headers: options.headers } : {}),
        data: { ...options.data, envId } as unknown as ServerWsData,
      }),
  });
  const wsHandlersByEnv = new Map(Array.from(environments.values(), ({ id, proxy, hub }) => [id, {
    proxy: proxy.wsHandlers(),
    "port-gateway": hub?.portGateway?.wsHandlers(),
    hub: hub && {
      open: hub.onWsOpen.bind(hub),
      message: hub.onWsMessage.bind(hub),
      close: hub.onWsClose.bind(hub),
    },
    "hub-media": hub && {
      open: hub.onMediaOpen.bind(hub),
      message: hub.onMediaMessage.bind(hub),
      close: hub.onMediaClose.bind(hub),
    },
    "hub-tunnel": hub && {
      open: hub.onTunnelOpen.bind(hub),
      message: hub.onTunnelMessage.bind(hub),
      close: hub.onTunnelClose.bind(hub),
    },
  }] as const));
  const wsHandlersFor = (data: ServerWsData) => {
    const handlers = wsHandlersByEnv.get(data.envId ?? defaultEnv.id) ?? wsHandlersByEnv.get(defaultEnv.id)!;
    // The upgrade attaches the socket's environment and kind together.
    return (handlers["kind" in data ? data.kind : "proxy"] ?? handlers.proxy) as Bun.WebSocketHandler<ServerWsData>;
  };

  const hubByHost = new Map<string, EnvironmentRuntime>();
  for (const env of environments.values()) {
    if (env.config.hub?.host && !ingressById.has(env.id)) hubByHost.set(env.config.hub.host.toLowerCase(), env);
  }

  server = Bun.serve<ServerWsData>({
    hostname: config.listenHost,
    port: config.listenPort,
    // Bun defaults idleTimeout to 10s, which resets long proxy/control requests. Max is 255s.
    idleTimeout: 255,
    fetch(req) {
      const authority = (req.headers.get("host") ?? "").toLowerCase();
      const ingress = ingressByAuthority.get(authority);
      if (ingress) {
        const path = new URL(req.url).pathname;
        if (path === "/internal/watchdog") {
          return ingress.forwardWatchdog && req.method === "POST"
            ? control.handle(req, ingress.envId)
            : applySecurityHeaders(new Response("Not found", { status: 404 }));
        }
        if (path === "/api/pair" || path === "/api/token" || path === "/api/projects" || path.startsWith("/api/projects/")) {
          return applySecurityHeaders(new Response("Not found", { status: 404 }));
        }
        return environments.get(ingress.envId)!.hub!.handleHttp(req, upgradeServerFor<HubSocketData>(ingress.envId), ingress.origin);
      }
      if (opts.hubIngress) return applySecurityHeaders(new Response("Not found", { status: 404 }));
      const host = authority.split(":")[0];
      const matchedLlmProxy = llmProxies.get(host);
      if (matchedLlmProxy) {
        return matchedLlmProxy.handle(req);
      }
      if (mcpProxy && config.mcpProxy && host === config.mcpProxy.host) {
        return mcpProxy.handle(req);
      }
      const hubEnv = hubByHost.get(host);
      if (hubEnv?.hub) {
        return hubEnv.hub.handleHttp(req, upgradeServerFor<HubSocketData>(hubEnv.id));
      }
      for (const env of environments.values()) {
        const gateway = env.hub?.portGateway;
        if (gateway?.resolveOwnedHost(req.headers.get("host"))) {
          return gateway.handleHttp(req, upgradeServerFor<PortGatewayWsData>(env.id));
        }
      }
      if (serveControl && (host === config.controlHost.toLowerCase() || host === "localhost" || host === "127.0.0.1")) {
        return control.handle(req);
      }
      const slotName = defaultEnv.proxy.resolveSlotFromHost(req.headers.get("host"));
      if (slotName) {
        return defaultEnv.proxy.handleHttp(slotName, req, upgradeServerFor<WsData>(defaultEnv.id));
      }
      return applySecurityHeaders(new Response("Not found", { status: 404 }));
    },
    websocket: {
      // Compress large Hub RPC JSON frames when clients negotiate permessage-deflate.
      // Bun only compresses frames where `sendText(..., true)` is passed, so binary media
      // frames (JPEG/H.264) are never re-compressed.
      perMessageDeflate: true,
      sendPings: true,
      idleTimeout: 120,
      open(ws) {
        wsHandlersFor(ws.data).open?.(ws);
      },
      message(ws, msg) {
        wsHandlersFor(ws.data).message?.(ws, msg);
      },
      close(ws, code, reason) {
        wsHandlersFor(ws.data).close?.(ws, code, reason);
      },
    },
  });

  stopFn = () => {
    agentConfigSync.stop();
    selfUpdater.stop();
    for (const env of environments.values()) {
      env.hub?.stop();
      env.lifecycle.stopBackgroundLoops();
      void env.provider.dispose?.();
    }
    dashboardAuth?.close();
    server.stop(true);
  };

  return {
    server,
    state: defaultEnv.state,
    lifecycle: defaultEnv.lifecycle,
    proxy: defaultEnv.proxy,
    hub: defaultEnv.hub,
    environments,
    defaultEnvironmentId,
    control,
    jobs,
    boatOAuth,
    boatOAuthByEnv,
    dashboardAuth,
    selfUpdater,
    agentConfigSync,
    stop: stopFn,
  };
}

function initConfigFile(targetPath = "./sentinel.yaml"): void {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    throw new Error(`${abs} already exists. Remove it first or edit it directly.`);
  }
  const examplePath = join(dirname(fileURLToPath(import.meta.url)), "..", "sentinel.example.yaml");
  const controlSecret = randomBytes(32).toString("hex");
  const content = readFileSync(examplePath, "utf8").replace("${CONTROL_SECRET}", controlSecret);
  writeFileSync(abs, content, { mode: 0o600 });
  console.log(`Created ${abs} with generated controlSecret.`);
  console.log("Edit `domain`, `controlHost`, and `projects`, then run `bun run start`.");
}

export function parseControlCliArgs(
  command: string,
  argv: string[],
): { args: string[]; env?: string; backend?: string; force: boolean } {
  const args: string[] = [];
  let env: string | undefined;
  let backend: string | undefined;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--env") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`Missing value after --env for command "${command}"`);
      env = value;
      i++;
      continue;
    }
    if (arg.startsWith("--env=")) {
      const value = arg.slice("--env=".length).trim();
      if (!value) throw new Error(`Missing value after --env= for command "${command}"`);
      env = value;
      continue;
    }
    if (command === "bake" && (arg === "--backend" || arg.startsWith("--backend="))) {
      const value = arg === "--backend" ? argv[++i] : arg.slice("--backend=".length);
      if (!value?.trim() || value.startsWith("--")) throw new Error(`Missing value after --backend for command "${command}"`);
      backend = value.trim();
      continue;
    }
    if (arg === "--force" && command === "self-update") {
      force = true;
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`Unknown flag "${arg}" for command "${command}"`);
    args.push(arg);
  }
  if (env && (command === "serve" || command === "self-update")) {
    throw new Error(`--env is not supported for command "${command}" because it operates on the whole Sentinel process`);
  }
  return { args, ...(env ? { env } : {}), ...(backend ? { backend } : {}), force };
}

export function controlPathWithEnv(path: string, env?: string): string {
  if (!env) return path;
  return `${path}${path.includes("?") ? "&" : "?"}env=${encodeURIComponent(env)}`;
}

export function parseWrappedExportParentArgs(argv: string[]): {
  dbPath: string;
  environmentId: string;
  outPath?: string;
} {
  let dbPath = "";
  let environmentId = "";
  let outPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--db") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value after --db");
      dbPath = value;
      i++;
      continue;
    }
    if (arg.startsWith("--db=")) {
      dbPath = arg.slice("--db=".length).trim();
      if (!dbPath) throw new Error("Missing value after --db=");
      continue;
    }
    if (arg === "--environment-id") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value after --environment-id");
      environmentId = value;
      i++;
      continue;
    }
    if (arg.startsWith("--environment-id=")) {
      environmentId = arg.slice("--environment-id=".length).trim();
      if (!environmentId) throw new Error("Missing value after --environment-id=");
      continue;
    }
    if (arg === "--out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value after --out");
      outPath = value;
      i++;
      continue;
    }
    if (arg.startsWith("--out=")) {
      outPath = arg.slice("--out=".length).trim();
      if (!outPath) throw new Error("Missing value after --out=");
      continue;
    }
    throw new Error(
      `Unknown argument "${arg}" for wrapped-export-parent. Usage: sentinel wrapped-export-parent --db <path> --environment-id <envId> [--out <file.json>]`,
    );
  }
  if (!dbPath || !environmentId) {
    throw new Error(
      "Usage: sentinel wrapped-export-parent --db <path> --environment-id <envId> [--out <file.json>]",
    );
  }
  return { dbPath, environmentId, ...(outPath ? { outPath } : {}) };
}

export function parseWrappedImportArgs(argv: string[]): {
  filePath: string;
  id: string;
  hub?: string;
  stateDir?: string;
} {
  let filePath = "";
  let id: string | undefined;
  let hub: string | undefined;
  let stateDir: string | undefined;
  const setHub = (value: string) => {
    if (hub && hub !== value) {
      throw new Error(`Conflicting hub environment values "${hub}" and "${value}"`);
    }
    hub = value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--id") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value after --id");
      id = value.trim();
      i++;
      continue;
    }
    if (arg.startsWith("--id=")) {
      id = arg.slice("--id=".length).trim();
      if (!id) throw new Error("Missing value after --id=");
      continue;
    }
    if (arg === "--hub" || arg === "--env") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`Missing value after ${arg}`);
      setHub(value.trim());
      i++;
      continue;
    }
    if (arg.startsWith("--hub=")) {
      const value = arg.slice("--hub=".length).trim();
      if (!value) throw new Error("Missing value after --hub=");
      setHub(value);
      continue;
    }
    if (arg.startsWith("--env=")) {
      const value = arg.slice("--env=".length).trim();
      if (!value) throw new Error("Missing value after --env=");
      setHub(value);
      continue;
    }
    if (arg === "--state-dir") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value after --state-dir");
      stateDir = value;
      i++;
      continue;
    }
    if (arg.startsWith("--state-dir=")) {
      stateDir = arg.slice("--state-dir=".length).trim();
      if (!stateDir) throw new Error("Missing value after --state-dir=");
      continue;
    }
    if (arg.startsWith("--")) {
      throw new Error(`Unknown flag "${arg}" for command "wrapped-import"`);
    }
    if (filePath) {
      throw new Error(`Unexpected extra argument "${arg}" for command "wrapped-import"`);
    }
    filePath = arg;
  }
  if (!filePath) {
    throw new Error("Usage: sentinel wrapped-import <file.json> [--id <name>] [--hub <env>] [--state-dir <dir>]");
  }
  if (stateDir && hub) {
    throw new Error("--state-dir writes directly to disk and cannot be combined with --hub/--env");
  }
  const resolvedId = id ?? sanitizeWrappedBackfillId(filePath);
  if (!isValidWrappedBackfillId(resolvedId)) {
    throw new Error(`Invalid backfill id "${resolvedId}" (must be a safe non-empty slug)`);
  }
  return {
    filePath,
    id: resolvedId,
    ...(hub ? { hub } : {}),
    ...(stateDir ? { stateDir } : {}),
  };
}

async function callControlApi(
  baseUrl: string,
  secret: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${secret}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.error ?? `HTTP ${res.status}`));
  }
  return data;
}

async function pollControlJob(baseUrl: string, secret: string, jobId: string): Promise<unknown> {
  while (true) {
    const job = (await callControlApi(baseUrl, secret, `/api/jobs/${encodeURIComponent(jobId)}`)) as {
      status: string;
      result?: unknown;
      error?: string;
    };
    if (job.status === "completed") return job.result;
    if (job.status === "failed") throw new Error(job.error ?? "Job failed");
    await Bun.sleep(1500);
  }
}

async function main(): Promise<void> {
  const [cmd = "serve", ...rest] = process.argv.slice(2);

  if (cmd === "init") {
    initConfigFile(rest[0]);
    return;
  }

  if (cmd === "wrapped-export-parent") {
    const parsed = parseWrappedExportParentArgs(rest);
    const history = extractParentDelegationsBackfill(resolve(parsed.dbPath), parsed.environmentId);
    const json = `${JSON.stringify(history, null, 2)}\n`;
    if (parsed.outPath) {
      const outAbs = resolve(parsed.outPath);
      mkdirSync(dirname(outAbs), { recursive: true, mode: 0o700 });
      writeFileSync(outAbs, json, { mode: 0o600 });
      console.error(
        `Exported parent Wrapped backfill for environment "${parsed.environmentId}": ${history.threads.length} thread(s), ${history.turns.length} turn(s), ${history.models.length} model(s) -> ${outAbs}`,
      );
    } else {
      process.stdout.write(json);
      console.error(
        `Exported parent Wrapped backfill for environment "${parsed.environmentId}": ${history.threads.length} thread(s), ${history.turns.length} turn(s), ${history.models.length} model(s)`,
      );
    }
    return;
  }

  if (cmd === "wrapped-import") {
    const parsed = parseWrappedImportArgs(rest);
    const absFile = resolve(parsed.filePath);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(absFile, "utf8"));
    } catch (err) {
      throw new Error(`Could not parse JSON from ${absFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const history = validateWrappedHistory(raw);
    if (!history) {
      throw new Error(`${absFile} does not contain a valid WrappedHistory payload`);
    }
    if (parsed.stateDir) {
      const stateDirAbs = resolve(parsed.stateDir);
      const store = new WrappedHarvestStore(stateDirAbs);
      const saved = store.saveBackfill(parsed.id, history);
      console.log(
        JSON.stringify(
          {
            ok: true,
            id: saved.id,
            stateDir: stateDirAbs,
            counts: {
              threads: saved.history.threads.length,
              prompts: saved.history.prompts.length,
              turns: saved.history.turns.length,
              tasks: saved.history.tasks.length,
              spendItems: saved.history.spend?.items.length ?? 0,
            },
          },
          null,
          2,
        ),
      );
      return;
    }
    let baseUrl = process.env.SENTINEL_URL;
    let secret = process.env.CONTROL_SECRET;
    if (!baseUrl || !secret) {
      const cfg = loadConfig();
      baseUrl ??= `http://${cfg.listenHost}:${cfg.listenPort}`;
      secret ??= cfg.controlSecret;
    }
    const res = await callControlApi(baseUrl, secret, controlPathWithEnv("/api/wrapped/backfill", parsed.hub), {
      id: parsed.id,
      history,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "mcp") {
    let baseUrl = process.env.SENTINEL_URL;
    let secret = process.env.CONTROL_SECRET;
    if (!baseUrl || !secret) {
      const cfg = loadConfig();
      baseUrl ??= `http://${cfg.listenHost}:${cfg.listenPort}`;
      secret ??= cfg.controlSecret;
    }
    await runStdioMcp({
      call: (path, body) => callControlApi(baseUrl!, secret!, path, body),
    });
    return;
  }

  const config = loadConfig();
  const localBase = process.env.SENTINEL_URL ?? `http://${config.listenHost}:${config.listenPort}`;
  const parsedCli = parseControlCliArgs(cmd, rest);
  const cliArgs = parsedCli.args;
  const cliEnv = parsedCli.env;
  const apiPath = (path: string) => controlPathWithEnv(path, cliEnv);

  switch (cmd) {
    case "serve": {
      if (cliArgs.length > 0) throw new Error(`Unknown arguments for serve: ${cliArgs.join(" ")}`);
      // The daemon reaches every configured provider on its own (reaper, chats), so keys are required from the start.
      for (const env of resolveEnvironmentConfigs(config)) {
        assertRequiredProviderApiKey(env.config.provider);
      }
      const versionWarning = hubT3VersionWarning(config);
      if (versionWarning) console.warn(versionWarning);
      const klavDeprecationWarning = klavAgentModeDeprecationWarning(config);
      if (klavDeprecationWarning) console.warn(klavDeprecationWarning);
      const handle = createSentinelServer(config);
      console.log(`[sentinel] listening on http://${handle.server.hostname}:${handle.server.port}`);
      console.log(secretsModeStartupLog(config));
      console.log(`[sentinel] control panel: https://${config.controlHost}`);
      const llmProxyHosts = [
        ...(config.llmProxy ? [config.llmProxy.host] : []),
        ...(config.extraLlmProxies ?? []).map((proxy) => proxy.host),
      ];
      if (llmProxyHosts.length > 0) {
        console.log(`[sentinel] llm proxies: ${llmProxyHosts.map((host) => `https://${host}`).join(", ")}`);
      }
      for (const env of resolveEnvironmentConfigs(config)) {
        if (env.config.hub) {
          console.log(
            `[sentinel] hub${env.isDefault ? "" : ` (${env.id})`}: ${env.config.hub.ingress?.pairingOrigin ?? `https://${env.config.hub.host}`} (max ${env.config.hub.maxSandboxes} sandboxes, provider ${env.config.provider?.type ?? "boat"})`,
          );
        }
      }
      if (config.slots.length > 0) {
        console.log(
          `[sentinel] slots: ${config.slots.map((s) => `https://${s.name}.${config.domain}`).join(", ")}`,
        );
      }

      const shutdown = (sig: string) => {
        console.log(`[sentinel] received ${sig}, shutting down cleanly...`);
        handle.stop();
        process.exit(0);
      };
      process.on("SIGINT", () => shutdown("SIGINT"));
      process.on("SIGTERM", () => shutdown("SIGTERM"));
      break;
    }

    // All CLI commands talk to the running daemon (single writer of state.json!)
    case "bake": {
      const target = cliArgs[0] ?? "base";
      const started = await callControlApi(localBase, config.controlSecret, apiPath("/api/bake"), {
        target,
        async: true,
        ...(parsedCli.backend ? { backend: parsedCli.backend } : {}),
      });
      console.log(`Baking "${target}"${parsedCli.backend ? ` on backend "${parsedCli.backend}"` : ""} (job ${started.jobId})...`);
      const res = await pollControlJob(localBase, config.controlSecret, String(started.jobId));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "pair": {
      const slotName = cliArgs[0];
      if (!slotName) throw new Error("Usage: sentinel pair <slot-name>");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/pair"), { slot: slotName });
      console.log(`\nPair T3 Mobile / Desktop to slot "${slotName}" (valid 15 min):\n`);
      console.log(`  ${res.url}\n`);
      break;
    }

    case "token": {
      const [slotName = "hub", ...labelParts] = cliArgs;
      const label = labelParts.join(" ").trim() || "machine";
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/token"), {
        slot: slotName,
        label,
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "revoke": {
      const [slotName, clientId] = cliArgs;
      if (!slotName) throw new Error("Usage: sentinel revoke <slot-name> [client-id]");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/revoke"), {
        slot: slotName,
        ...(clientId ? { clientId } : {}),
      });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "forget-session": {
      const instanceId = cliArgs[0];
      if (!instanceId) throw new Error("Usage: sentinel forget-session <instanceId>");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/forget-session"), { instanceId });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "spawn": {
      const [project, slot] = cliArgs;
      if (!project) throw new Error("Usage: sentinel spawn <project> [slot]");
      const started = await callControlApi(localBase, config.controlSecret, apiPath("/api/spawn"), {
        project,
        ...(slot ? { slot } : {}),
        async: true,
      });
      const res = await pollControlJob(localBase, config.controlSecret, String(started.jobId));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "rescues": {
      if (cliArgs.length > 0) throw new Error(`Unknown arguments for rescues: ${cliArgs.join(" ")}`);
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/rescues"));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "usage-backfill": {
      if (cliArgs.length > 0) throw new Error(`Unknown arguments for usage-backfill: ${cliArgs.join(" ")}`);
      const started = await callControlApi(localBase, config.controlSecret, apiPath("/api/usage/backfill"), { async: true });
      console.log(`Backfilling missing or incomplete usage from sleeping VMs (job ${started.jobId})...`);
      const res = await pollControlJob(localBase, config.controlSecret, String(started.jobId));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "wake": {
      const slot = cliArgs[0];
      if (!slot) throw new Error("Usage: sentinel wake <slot>");
      const started = await callControlApi(localBase, config.controlSecret, apiPath("/api/wake"), { slot, async: true });
      const res = await pollControlJob(localBase, config.controlSecret, String(started.jobId));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "sleep": {
      const slot = cliArgs[0];
      if (!slot) throw new Error("Usage: sentinel sleep <slot>");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/sleep"), { slot });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "reset": {
      const slot = cliArgs[0];
      if (!slot) throw new Error("Usage: sentinel reset <slot>");
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/reset"), { slot });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "status": {
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/status"));
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    case "boat-login": {
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/boat/oauth/start"), {});
      console.log(`\nOpen this URL in your browser to Sign in with Boat:\n`);
      console.log(`  ${res.url}\n`);
      break;
    }

    case "self-update": {
      const res = await callControlApi(localBase, config.controlSecret, apiPath("/api/self-update/apply"), { force: parsedCli.force });
      console.log(JSON.stringify(res, null, 2));
      break;
    }

    default:
      console.error(
        `Unknown command "${cmd}". Commands: init | serve | mcp | bake <target> [--backend <id>] | pair <slot> | boat-login | self-update | token <hub> [label] | revoke <slot> [clientId] | forget-session <instanceId> | spawn <project> [slot] | rescues | usage-backfill | wrapped-export-parent --db <path> --environment-id <envId> [--out <file.json>] | wrapped-import <file.json> [--id <name>] [--hub <env>] [--state-dir <dir>] | wake <slot> | sleep <slot> | reset <slot> | status`,
      );
      process.exit(1);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[sentinel] fatal:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

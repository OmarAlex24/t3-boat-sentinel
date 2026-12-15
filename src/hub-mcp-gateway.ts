import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import type { SettingsUpdateInput } from "./hub-settings.ts";
import type { TerminalRpcExit } from "./hub-terminals.ts";
import type { HubSandboxRecord } from "./state.ts";

type Obj = Record<string, unknown>;

type RpcFrameTarget = {
  data?: { frameParts?: boolean; clientId?: string };
  sendText(data: string, compress?: boolean): unknown;
};

export interface McpGatewayBridge {
  readonly sandbox: HubSandboxRecord;
  isOpen(): boolean;
  callUnary(tag: string, payload: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<TerminalRpcExit>;
}

export interface HubMcpGatewayDeps {
  listSandboxes(): HubSandboxRecord[];
  getSandbox(sandboxId: string): HubSandboxRecord | undefined;
  threadToSandbox(threadId: string): string | undefined;
  expiredThread(threadId: string): boolean;
  expiredThreadDetail(threadId: string): string | undefined;
  isDestroying(sandboxId: string): boolean;
  inFlightWake(sandboxId: string): Promise<HubSandboxRecord> | undefined;
  inFlightSleep(sandboxId: string): Promise<unknown> | undefined;
  wakeSandbox(sandboxId: string): Promise<HubSandboxRecord>;
  ensureBridgeOpen(sandbox: HubSandboxRecord, timeoutMs?: number): Promise<McpGatewayBridge>;
  bridgeForSandbox(sandboxId: string): McpGatewayBridge | undefined;
  sandboxesForProjectId(hubProjectId: string): HubSandboxRecord[];
  settings(): Record<string, unknown>;
  settingsPatch?(): Record<string, unknown>;
  parkedRpcDetail: string;
  sleepingRpcDetail: string;
  threadGoneRpcDetail: string;
  threadGoneError(tag: string, payload: unknown, detail?: string): Record<string, unknown> | null;
  hubDefectCause(message: string): unknown;
  isHubTransportFailure(cause: unknown): boolean;
  rewriteProjectIds(value: unknown, fromId: string, toId: string): unknown;
  sendExit(ws: RpcFrameTarget, requestId: string | number, exit: TerminalRpcExit): void;
  sendExitSuccess(ws: RpcFrameTarget, requestId: string | number, value: unknown): void;
  sendExitFail(ws: RpcFrameTarget, requestId: string | number, error: Record<string, unknown>): void;
  sendExitFailure(ws: RpcFrameTarget, requestId: string | number, message: string): void;
}

const MCP_APP_METHODS = new Set([
  "mcpApps.toolInfo",
  "mcpApps.readResource",
  "mcpApps.callTool",
  "mcpApps.updateModelContext",
]);
const SIGN_IN_METHODS = new Set([
  "mcpGateway.signIn.start",
  "mcpGateway.signIn.complete",
  "mcpGateway.signOut",
  "provider.mcpSignIn.start",
  "provider.mcpSignIn.complete",
]);
const GATEWAY_METHODS = new Set([
  ...MCP_APP_METHODS,
  "tools.list",
  "tools.agentMcpServers",
  "mcpGateway.servers",
  "mcpGateway.serverIcons",
  ...SIGN_IN_METHODS,
]);

const DISCOVERY_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 60_000;
const SIGN_IN_ATTEMPT_TTL_MS = 10 * 60_000;

class GatewayAbortError extends Error {
  constructor() {
    super("interrupted");
    this.name = "GatewayAbortError";
  }
}

class GatewaySessionStoppedError extends Error {
  constructor() {
    super("session-stopped");
    this.name = "GatewaySessionStoppedError";
  }
}

function isObject(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function failureDetail(cause: unknown, fallback: string): string {
  const first = Array.isArray(cause) ? cause[0] : undefined;
  if (!isObject(first)) return fallback;
  if (first._tag === "Fail" && isObject(first.error)) {
    const error = first.error;
    if (typeof error.detail === "string" && error.detail) return error.detail;
    if (typeof error.message === "string" && error.message) return error.message;
  }
  if (first._tag === "Die" && typeof first.defect === "string" && first.defect) return first.defect;
  return fallback;
}


function failureHasTag(exit: TerminalRpcExit, tag: string | readonly string[]): boolean {
  if (exit._tag !== "Failure" || !Array.isArray(exit.cause)) return false;
  const tags = Array.isArray(tag) ? tag : [tag];
  return exit.cause.some(
    (reason) => isObject(reason) && reason._tag === "Fail" && isObject(reason.error) && tags.includes(String(reason.error._tag)),
  );
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const obj = value as Obj;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(",")}}`;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function jsonClone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function transportSummary(transport: unknown): string {
  if (!isObject(transport)) return "";
  if (transport.type === "stdio") {
    const command = typeof transport.command === "string" ? transport.command : "";
    const args = Array.isArray(transport.args) ? transport.args.filter((part): part is string => typeof part === "string") : [];
    return [command, ...args].join(" ");
  }
  return typeof transport.url === "string" ? transport.url : "";
}

function secureCredentialDestination(rawUrl: unknown): boolean {
  if (typeof rawUrl !== "string") return false;
  try {
    const url = new URL(rawUrl);
    if (url.username !== "" || url.password !== "") return false;
    if (url.protocol === "https:") return true;
    if (url.protocol !== "http:") return false;
    const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
    return isIPv4(host) && host.startsWith("127.");
  } catch {
    return false;
  }
}

interface KnownMcpConfig {
  name: string;
  enabled: boolean;
  transport: Obj | undefined;
  fingerprint: string;
  summary: string;
}

function knownConfig(name: string, raw: unknown): KnownMcpConfig | undefined {
  if (!isObject(raw)) return undefined;
  const transport = isObject(raw.transport) ? raw.transport : undefined;
  const enabled = raw.enabled !== false;
  return {
    name,
    enabled,
    transport,
    fingerprint: stableStringify({ enabled, transport }),
    summary: transportSummary(transport),
  };
}

interface McpServerConfigSnapshot {
  settings: Record<string, unknown>;
  overlayPatch: Record<string, unknown>;
  configs: Map<string, KnownMcpConfig>;
}

/**
 * The gateway's discovery universe is exactly the environment-level `settings.mcpServers` map.
 * Project overrides are intentionally absent here: T3 lists only environment-level servers in the
 * gateway, and project-scoped rows belong to project removal forwarding rather than discovery.
 *
 * The redacted Hub settings are the source of the rows. The overlay is not a source of extra rows;
 * it only salts fingerprints with the user's raw overlay entry so a cache is invalidated when a
 * redacted secret-bearing configuration changes underneath an otherwise identical public shape.
 */
function environmentMcpServers(
  settings: Record<string, unknown>,
  overlayPatch: Record<string, unknown>,
): Map<string, KnownMcpConfig> {
  const entries = isObject(settings.mcpServers) ? settings.mcpServers : {};
  const overlayEntries = isObject(overlayPatch.mcpServers) ? overlayPatch.mcpServers : {};
  const out = new Map<string, KnownMcpConfig>();
  for (const [name, raw] of Object.entries(entries)) {
    const config = knownConfig(name, raw);
    if (!config) continue;
    if (Object.hasOwn(overlayEntries, name)) {
      config.fingerprint = sha256Hex(`${config.fingerprint}\0${stableStringify(overlayEntries[name])}`);
    }
    out.set(name, config);
  }
  return out;
}

function validMcpNameCharacters(name: string): boolean {
  return /^[a-z][a-z0-9_-]*$/.test(name);
}

/** The user-visible qualified alias of one same-named MCP server on one sandbox. */
export function qualifiedMcpServerAlias(nativeName: string, sandboxId: string, collision = 0): string {
  const raw = `${nativeName}--${sandboxId}`;
  if (collision === 0 && raw.length <= 48 && validMcpNameCharacters(raw)) return raw;
  const hashInput = collision === 0 ? `${nativeName}\0${sandboxId}` : `${nativeName}\0${sandboxId}\0${collision}`;
  const hash = sha256Hex(hashInput).slice(0, 12);
  const baseLength = Math.max(1, 48 - 2 - hash.length);
  const alias = `${nativeName.slice(0, baseLength)}--${hash}`;
  return alias.length <= 48 ? alias : alias.slice(0, 48);
}

interface CachedServerEntry {
  entry: Obj;
  configFingerprint: string | null;
}

interface CachedIconEntry {
  icon: string;
  configFingerprint: string | null;
}

interface SandboxMcpCache {
  gatewayEnabled?: boolean;
  servers: Map<string, CachedServerEntry>;
  icons: Map<string, CachedIconEntry>;
  agentServers?: Obj;
}

interface RouteCandidate {
  nativeName: string;
  sandbox: HubSandboxRecord;
  config: KnownMcpConfig | undefined;
  liveEntry?: Obj;
  cachedEntry?: Obj;
  liveIcon?: string;
  cachedIcon?: string;
}

interface ResolvedMcpRoute {
  exposedName: string;
  nativeName: string;
  sandboxId: string;
  hubProjectId: string;
  vmProjectId: string;
  configFingerprint: string | null;
  transport: Obj | undefined;
  summary: string;
  entry: Obj;
  icon?: string;
  live: boolean;
  duplicateIdentity: string;
  statusRank: number;
}

interface RouteSnapshot {
  routes: Map<string, ResolvedMcpRoute | null>;
  exposed: ResolvedMcpRoute[];
  members: Map<string, ResolvedMcpRoute[]>;
}

interface PendingSignInAttempt {
  kind: "provider" | "gateway";
  ws: RpcFrameTarget;
  clientId: string;
  bridge: McpGatewayBridge;
  sandboxId: string;
  nativeServer: string;
  requestedServer: string;
  threadId?: string;
  providerThreadId?: string;
  stateHash: string | null;
  createdAt: number;
  expiresAt: number;
}

function oauthStateHash(rawUrl: string): string | null {
  try {
    const state = new URL(rawUrl).searchParams.get("state");
    return state === null || state === "" ? null : sha256Hex(state);
  } catch {
    return null;
  }
}

function stateParam(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).searchParams.get("state");
  } catch {
    return null;
  }
}

function emptySandboxCache(): SandboxMcpCache {
  return { servers: new Map(), icons: new Map() };
}

/**
 * Multi-VM owner of T3's MCP gateway and agent-tool discovery RPCs.
 *
 * T3 assumes one server environment. Boat has one T3 server per VM, each with its own OAuth token
 * store and MCP app sessions. This class routes writes to the owning VM only, merges read-only
 * discovery without waking stopped VMs, and binds OAuth callbacks to the exact socket/client/bridge
 * that started them.
 */
export class HubMcpGateway {
  private readonly controllers = new WeakMap<RpcFrameTarget, Map<string, AbortController>>();
  private readonly caches = new Map<string, SandboxMcpCache>();
  private readonly bridgeCloseEpochs = new Map<string, number>();
  private readonly pendingSignIns = new Map<string, PendingSignInAttempt>();
  private readonly rememberedQualifiedAliases = new Map<string, { nativeName: string; sandboxId: string }>();
  private pendingSequence = 0;

  constructor(private readonly deps: HubMcpGatewayDeps) {}

  handlesTag(tag: string): boolean {
    return GATEWAY_METHODS.has(tag);
  }

  async handleRequest(ws: RpcFrameTarget, reqId: string | number, tag: string, payload: unknown): Promise<void> {
    if (!this.handlesTag(tag)) return;
    const controller = new AbortController();
    let byRequest = this.controllers.get(ws);
    if (!byRequest) {
      byRequest = new Map();
      this.controllers.set(ws, byRequest);
    }
    byRequest.set(String(reqId), controller);
    try {
      await this.dispatch(ws, reqId, tag, payload ?? {}, controller.signal);
    } catch (err) {
      if (err instanceof GatewayAbortError || controller.signal.aborted) return;
      throw err;
    } finally {
      const current = this.controllers.get(ws);
      current?.delete(String(reqId));
      if (current?.size === 0) this.controllers.delete(ws);
    }
  }

  handleInterrupt(ws: RpcFrameTarget, reqId: string | number): boolean {
    const controller = this.controllers.get(ws)?.get(String(reqId));
    if (!controller) return false;
    controller.abort();
    return true;
  }

  handleClientClose(ws: RpcFrameTarget): void {
    for (const controller of this.controllers.get(ws)?.values() ?? []) controller.abort();
    this.controllers.delete(ws);
    for (const [key, attempt] of this.pendingSignIns) {
      if (attempt.ws === ws) this.pendingSignIns.delete(key);
    }
  }

  onBridgeClose(sandboxId: string): void {
    this.bridgeCloseEpochs.set(sandboxId, (this.bridgeCloseEpochs.get(sandboxId) ?? 0) + 1);
    // A reconnect is a different OAuth flow transport even if the sandbox id is unchanged.
    for (const [key, attempt] of this.pendingSignIns) {
      if (attempt.sandboxId === sandboxId) this.pendingSignIns.delete(key);
    }
  }

  onSandboxDestroyed(sandboxId: string): void {
    this.caches.delete(sandboxId);
    this.bridgeCloseEpochs.delete(sandboxId);
    for (const [key, attempt] of this.pendingSignIns) {
      if (attempt.sandboxId === sandboxId) this.pendingSignIns.delete(key);
    }
    for (const [alias, remembered] of this.rememberedQualifiedAliases) {
      if (remembered.sandboxId === sandboxId) this.rememberedQualifiedAliases.delete(alias);
    }
  }

  /** Test/debug view of the currently resolved unqualified and qualified server routes. */
  routeSnapshot(): RouteSnapshot {
    return this.buildRouteSnapshot();
  }

  private async dispatch(
    ws: RpcFrameTarget,
    reqId: string | number,
    tag: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    if (MCP_APP_METHODS.has(tag)) return this.handleMcpApp(ws, reqId, tag, payload, signal);
    if (tag === "tools.list") return this.handleToolsList(ws, reqId, payload, signal);
    if (tag === "tools.agentMcpServers") return this.handleAgentMcpServers(ws, reqId, signal);
    if (tag === "mcpGateway.servers") return this.handleGatewayServers(ws, reqId, signal);
    if (tag === "mcpGateway.serverIcons") return this.handleGatewayServerIcons(ws, reqId, signal);
    if (SIGN_IN_METHODS.has(tag)) return this.handleSignInMethod(ws, reqId, tag, payload, signal);
  }

  private nonDestroyedSandboxes(): HubSandboxRecord[] {
    return this.deps
      .listSandboxes()
      .filter((sb) => sb.phase !== "destroying" && !this.deps.isDestroying(sb.sandboxId))
      .sort((a, b) => a.sandboxId.localeCompare(b.sandboxId));
  }

  private usableRunningSandbox(sb: HubSandboxRecord | undefined): sb is HubSandboxRecord {
    return (
      !!sb &&
      sb.phase === "running" &&
      !sb.parkedAt &&
      !this.deps.isDestroying(sb.sandboxId) &&
      !this.deps.inFlightSleep(sb.sandboxId)
    );
  }

  private ownerForThread(threadId: string): HubSandboxRecord | undefined {
    if (this.deps.expiredThread(threadId)) return undefined;
    const sandboxId = this.deps.threadToSandbox(threadId);
    if (!sandboxId || this.deps.isDestroying(sandboxId)) return undefined;
    return this.deps.getSandbox(sandboxId);
  }

  private async waitAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw new GatewayAbortError();
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new GatewayAbortError());
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) reject(new GatewayAbortError());
          else resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private async bridgeAfterWait(sandbox: HubSandboxRecord, signal: AbortSignal): Promise<McpGatewayBridge> {
    const bridge = await this.waitAbortable(this.deps.ensureBridgeOpen(sandbox), signal);
    if (signal.aborted || !bridge.isOpen()) throw new GatewaySessionStoppedError();
    return bridge;
  }

  /** Waits only for a wake already started by the user/agent; never starts one itself. */
  private async prepareLiveSandbox(sandbox: HubSandboxRecord, signal: AbortSignal): Promise<McpGatewayBridge> {
    const waking = this.deps.inFlightWake(sandbox.sandboxId);
    let current = sandbox;
    if (waking) {
      current = await this.waitAbortable(waking, signal).catch((err) => {
        if (err instanceof GatewayAbortError) throw err;
        throw new GatewaySessionStoppedError();
      });
    }
    current = this.deps.getSandbox(current.sandboxId) ?? current;
    if (!this.usableRunningSandbox(current)) throw new GatewaySessionStoppedError();
    return this.bridgeAfterWait(current, signal).catch((err) => {
      if (err instanceof GatewayAbortError) throw err;
      throw new GatewaySessionStoppedError();
    });
  }

  /** For the few write-like RPCs that may wake an idle-sleeping VM, never a parked one. */
  private async prepareWakeableSandbox(sandbox: HubSandboxRecord, signal: AbortSignal): Promise<McpGatewayBridge> {
    const sleepingNow = this.deps.inFlightSleep(sandbox.sandboxId);
    if (sleepingNow) await this.waitAbortable(sleepingNow.then(() => undefined, () => undefined), signal);
    let current = this.deps.getSandbox(sandbox.sandboxId);
    if (!current || current.parkedAt || this.deps.isDestroying(sandbox.sandboxId)) throw new GatewaySessionStoppedError();
    const waking = this.deps.inFlightWake(sandbox.sandboxId);
    try {
      if (waking) current = await this.waitAbortable(waking, signal);
      else if (current.phase === "sleeping") current = await this.waitAbortable(this.deps.wakeSandbox(sandbox.sandboxId), signal);
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
      throw new GatewaySessionStoppedError();
    }
    current = this.deps.getSandbox(sandbox.sandboxId) ?? current;
    if (!this.usableRunningSandbox(current)) throw new GatewaySessionStoppedError();
    return this.bridgeAfterWait(current, signal).catch((err) => {
      if (err instanceof GatewayAbortError) throw err;
      throw new GatewaySessionStoppedError();
    });
  }

  private mcpAppError(threadId: string, reason: "not-an-app" | "session-stopped"): Record<string, unknown> {
    return { _tag: "McpAppRequestError", threadId, reason };
  }

  private async handleMcpApp(
    ws: RpcFrameTarget,
    reqId: string | number,
    tag: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    const obj = isObject(payload) ? payload : {};
    const threadId = typeof obj.threadId === "string" ? obj.threadId : null;
    if (!threadId) {
      this.deps.sendExitFailure(ws, reqId, `Missing key\n  at ["threadId"]`);
      return;
    }
    const fail = (reason: "not-an-app" | "session-stopped") => this.deps.sendExitFail(ws, reqId, this.mcpAppError(threadId, reason));
    if (this.deps.expiredThread(threadId)) {
      fail("session-stopped");
      return;
    }
    const owner = this.ownerForThread(threadId);
    if (!owner) {
      fail("not-an-app");
      return;
    }
    if (tag === "mcpApps.updateModelContext" && typeof obj.conversationThreadId === "string") {
      const otherOwner = this.deps.threadToSandbox(obj.conversationThreadId);
      if ((otherOwner && otherOwner !== owner.sandboxId) || this.deps.expiredThread(obj.conversationThreadId)) {
        fail("not-an-app");
        return;
      }
    }

    let bridge: McpGatewayBridge;
    try {
      bridge =
        tag === "mcpApps.updateModelContext"
          ? await this.prepareWakeableSandbox(owner, signal)
          : await this.prepareLiveSandbox(owner, signal);
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
      fail("session-stopped");
      return;
    }
    if (signal.aborted) throw new GatewayAbortError();
    if (this.ownerForThread(threadId)?.sandboxId !== owner.sandboxId) {
      fail("session-stopped");
      return;
    }
    if (tag === "mcpApps.updateModelContext" && typeof obj.conversationThreadId === "string") {
      const otherOwner = this.deps.threadToSandbox(obj.conversationThreadId);
      if ((otherOwner && otherOwner !== owner.sandboxId) || this.deps.expiredThread(obj.conversationThreadId)) {
        fail("not-an-app");
        return;
      }
    }

    const exit = await bridge.callUnary(tag, payload, CALL_TIMEOUT_MS, signal);
    if (signal.aborted) return;
    if (exit._tag === "Failure" && !failureHasTag(exit, ["McpAppRequestError", "EnvironmentAuthorizationError"]) && this.deps.isHubTransportFailure(exit.cause)) {
      fail("session-stopped");
      return;
    }
    this.deps.sendExit(ws, reqId, exit);
  }

  private agentToolsError(message: string): Record<string, unknown> {
    return { _tag: "AgentToolsListError", message };
  }

  private async selectToolsListSandbox(obj: Obj, signal: AbortSignal): Promise<HubSandboxRecord | undefined> {
    const threadId = typeof obj.threadId === "string" ? obj.threadId : null;
    const projectId = typeof obj.projectId === "string" ? obj.projectId : null;
    let candidates: HubSandboxRecord[];
    if (threadId) {
      const owner = this.ownerForThread(threadId);
      candidates = owner ? [owner] : projectId ? this.deps.sandboxesForProjectId(projectId) : [];
    } else if (projectId) {
      candidates = this.deps.sandboxesForProjectId(projectId);
    } else {
      candidates = this.nonDestroyedSandboxes();
    }

    const usable = candidates.find((sb) => this.usableRunningSandbox(sb));
    if (usable) return usable;
    const waking = candidates
      .map((sb) => ({ sb, wake: this.deps.inFlightWake(sb.sandboxId) }))
      .find((entry) => entry.wake !== undefined);
    if (waking?.wake) {
      try {
        const woke = await this.waitAbortable(waking.wake, signal);
        const current = this.deps.getSandbox(woke.sandboxId) ?? woke;
        if (this.usableRunningSandbox(current)) return current;
      } catch (err) {
        if (err instanceof GatewayAbortError) throw err;
      }
    }
    return undefined;
  }

  private async handleToolsList(ws: RpcFrameTarget, reqId: string | number, payload: unknown, signal: AbortSignal): Promise<void> {
    const obj = isObject(payload) ? payload : {};
    let sandbox: HubSandboxRecord | undefined;
    try {
      sandbox = await this.selectToolsListSandbox(obj, signal);
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
    }
    if (!sandbox) {
      this.deps.sendExitFail(ws, reqId, this.agentToolsError("No running Boat VM can list agent tools for this target."));
      return;
    }
    let bridge: McpGatewayBridge;
    try {
      bridge = await this.bridgeAfterWait(sandbox, signal);
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
      this.deps.sendExitFail(ws, reqId, this.agentToolsError("No running Boat VM can list agent tools for this target."));
      return;
    }
    const rewritten = this.deps.rewriteProjectIds(payload, sandbox.hubProjectId, sandbox.vmProjectId);
    const exit = await bridge.callUnary("tools.list", rewritten, CALL_TIMEOUT_MS, signal);
    if (signal.aborted) return;
    if (exit._tag === "Failure" && !failureHasTag(exit, ["AgentToolsListError", "ServerSettingsError", "EnvironmentAuthorizationError"]) && this.deps.isHubTransportFailure(exit.cause)) {
      this.deps.sendExitFail(ws, reqId, this.agentToolsError(failureDetail(exit.cause, "The Boat VM could not list agent tools.")));
      return;
    }
    this.deps.sendExit(ws, reqId, exit);
  }

  private openBridges(): McpGatewayBridge[] {
    return this.nonDestroyedSandboxes()
      .filter((sb) => this.usableRunningSandbox(sb))
      .map((sb) => this.deps.bridgeForSandbox(sb.sandboxId))
      .filter((bridge): bridge is McpGatewayBridge => !!bridge?.isOpen());
  }

  private async fanoutUnary(
    tag: string,
    payload: unknown,
    signal: AbortSignal,
    timeoutMs = DISCOVERY_TIMEOUT_MS,
  ): Promise<Array<{ sandboxId: string; bridge: McpGatewayBridge; exit: TerminalRpcExit }>> {
    const bridges = this.openBridges();
    return Promise.all(
      bridges.map(async (bridge) => ({
        sandboxId: bridge.sandbox.sandboxId,
        bridge,
        exit: await bridge.callUnary(tag, payload, timeoutMs, signal).catch(
          (err): TerminalRpcExit => ({ _tag: "Failure", cause: this.deps.hubDefectCause(err instanceof Error ? err.message : String(err)) }),
        ),
      })),
    );
  }

  private cacheFor(sandboxId: string): SandboxMcpCache {
    let cache = this.caches.get(sandboxId);
    if (!cache) {
      cache = emptySandboxCache();
      this.caches.set(sandboxId, cache);
    }
    return cache;
  }

  private settingsPatch(): Record<string, unknown> {
    return this.deps.settingsPatch?.() ?? {};
  }

  /** Reads the environment-level server configuration once, so one discovery pass is consistent. */
  private serverConfigSnapshot(): McpServerConfigSnapshot {
    const settings = this.deps.settings();
    const overlayPatch = this.settingsPatch();
    return { settings, overlayPatch, configs: environmentMcpServers(settings, overlayPatch) };
  }

  private configFingerprint(configs: Map<string, KnownMcpConfig>, nativeName: string): string | null {
    return configs.get(nativeName)?.fingerprint ?? null;
  }

  private cacheGatewayServers(sandbox: HubSandboxRecord, value: unknown, context: McpServerConfigSnapshot): void {
    if (!isObject(value) || !Array.isArray(value.servers)) return;
    const cache = this.cacheFor(sandbox.sandboxId);
    if (typeof value.enabled === "boolean") cache.gatewayEnabled = value.enabled;
    cache.servers.clear();
    cache.icons.clear();
    for (const raw of value.servers) {
      if (!isObject(raw) || typeof raw.name !== "string") continue;
      const entry = jsonClone(raw);
      const configFingerprint = this.configFingerprint(context.configs, raw.name);
      cache.servers.set(raw.name, { entry, configFingerprint });
      if (typeof raw.icon === "string" && raw.icon) {
        cache.icons.set(raw.name, { icon: raw.icon, configFingerprint });
      }
    }
  }

  private cacheGatewayIcons(sandbox: HubSandboxRecord, value: unknown, context: McpServerConfigSnapshot): void {
    if (!isObject(value) || !isObject(value.icons)) return;
    const cache = this.cacheFor(sandbox.sandboxId);
    cache.icons.clear();
    for (const [name, icon] of Object.entries(value.icons)) {
      if (typeof icon !== "string" || !icon) continue;
      cache.icons.set(name, { icon, configFingerprint: this.configFingerprint(context.configs, name) });
    }
  }

  private cacheAgentServers(sandboxId: string, value: unknown): void {
    if (!isObject(value) || !Array.isArray(value.servers)) return;
    this.cacheFor(sandboxId).agentServers = jsonClone(value);
  }

  private cachedServerEntry(sandbox: HubSandboxRecord, nativeName: string, context: McpServerConfigSnapshot): Obj | undefined {
    const cached = this.caches.get(sandbox.sandboxId)?.servers.get(nativeName);
    if (!cached) return undefined;
    return cached.configFingerprint === this.configFingerprint(context.configs, nativeName) ? jsonClone(cached.entry) : undefined;
  }

  private cachedIcon(sandbox: HubSandboxRecord, nativeName: string, context: McpServerConfigSnapshot): string | undefined {
    const cached = this.caches.get(sandbox.sandboxId)?.icons.get(nativeName);
    if (!cached) return undefined;
    return cached.configFingerprint === this.configFingerprint(context.configs, nativeName) ? cached.icon : undefined;
  }

  private async handleAgentMcpServers(ws: RpcFrameTarget, reqId: string | number, signal: AbortSignal): Promise<void> {
    const rows = await this.fanoutUnary("tools.agentMcpServers", {}, signal);
    for (const row of rows) {
      if (row.exit._tag === "Success") this.cacheAgentServers(row.sandboxId, row.exit.value);
    }
    if (signal.aborted) return;
    const liveBySandbox = new Map(rows.map((row) => [row.sandboxId, row.exit]));
    const merged = new Map<string, Obj>();
    for (const sandbox of this.nonDestroyedSandboxes()) {
      const live = liveBySandbox.get(sandbox.sandboxId);
      const value = live?._tag === "Success" ? live.value : this.caches.get(sandbox.sandboxId)?.agentServers;
      if (!isObject(value) || !Array.isArray(value.servers)) continue;
      for (const raw of value.servers) {
        if (!isObject(raw)) continue;
        const key = stableStringify(raw);
        if (!merged.has(key)) merged.set(key, jsonClone(raw));
      }
    }
    const servers = [...merged.values()].sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")) || stableStringify(a).localeCompare(stableStringify(b)));
    this.deps.sendExitSuccess(ws, reqId, { servers });
  }

  private offlineServerEntry(config: KnownMcpConfig, gatewayEnabled: boolean): Obj {
    const transport = config.transport;
    const isHttp = transport?.type === "http";
    let unavailable: string | undefined;
    if (!isHttp) unavailable = "runs-locally";
    else if (!config.enabled) unavailable = "turned-off";
    else if (!secureCredentialDestination(transport?.url)) unavailable = "insecure-address";
    else if (!gatewayEnabled) unavailable = "labs-off";
    return {
      name: config.name,
      summary: config.summary,
      ...(unavailable ? { unavailable } : {}),
      signIn: !isHttp || unavailable === "insecure-address" ? "no-sign-in" : "unreachable",
    };
  }

  private candidateStatus(candidate: RouteCandidate, gatewayEnabled: boolean): Obj {
    if (candidate.liveEntry) return jsonClone(candidate.liveEntry);
    if (candidate.cachedEntry) {
      const entry = jsonClone(candidate.cachedEntry);
      if (candidate.config) {
        const offline = this.offlineServerEntry(candidate.config, gatewayEnabled);
        if (typeof offline.unavailable === "string") entry.unavailable = offline.unavailable;
        else delete entry.unavailable;
      }
      return entry;
    }
    if (candidate.config) return this.offlineServerEntry(candidate.config, gatewayEnabled);
    return { name: candidate.nativeName, summary: "", signIn: "unreachable" };
  }

  /**
   * Statuses are chosen across VMs, never used to split identity: an authenticated live row beats
   * any other live row, a usable live row beats a cached row, and cached state beats the offline
   * fallback. A live `unreachable` is weaker than a cached answer because it carries no useful
   * sign-in state beyond the current failed reachability probe.
   */
  private candidateStatusRank(candidate: RouteCandidate, entry: Obj): number {
    if (candidate.liveEntry) {
      if (entry.signIn === "signed-in") return 5;
      if (entry.signIn !== "unreachable") return 4;
      return 1;
    }
    if (candidate.cachedEntry) {
      if (entry.signIn === "signed-in") return 3;
      if (entry.signIn !== "unreachable") return 2;
      return 1;
    }
    return 0;
  }

  private buildRouteSnapshot(liveServerRows?: Map<string, Obj>, context: McpServerConfigSnapshot = this.serverConfigSnapshot()): RouteSnapshot {
    const configuredGatewayEnabled = typeof context.settings.mcpGatewayEnabled === "boolean" ? context.settings.mcpGatewayEnabled : undefined;
    const liveEnabled = liveServerRows
      ? [...liveServerRows.values()].map((value) => value.enabled).find((value): value is boolean => typeof value === "boolean")
      : undefined;
    const gatewayEnabled = configuredGatewayEnabled ?? liveEnabled ?? [...this.caches.values()].map((cache) => cache.gatewayEnabled).find((v) => v === true) ?? false;
    const candidatesByName = new Map<string, RouteCandidate[]>();

    const addCandidate = (candidate: RouteCandidate) => {
      const list = candidatesByName.get(candidate.nativeName) ?? [];
      list.push(candidate);
      candidatesByName.set(candidate.nativeName, list);
    };

    for (const sandbox of this.nonDestroyedSandboxes()) {
      const byName = new Map<string, RouteCandidate>();
      for (const config of context.configs.values()) {
        byName.set(config.name, { nativeName: config.name, sandbox, config });
      }
      const live = liveServerRows?.get(sandbox.sandboxId);
      if (live && Array.isArray(live.servers)) {
        for (const raw of live.servers) {
          if (!isObject(raw) || typeof raw.name !== "string" || !context.configs.has(raw.name)) continue;
          const existing = byName.get(raw.name);
          if (!existing) continue;
          existing.liveEntry = jsonClone(raw);
          if (typeof raw.icon === "string") existing.liveIcon = raw.icon;
        }
      }
      const cache = this.caches.get(sandbox.sandboxId);
      if (cache) {
        for (const name of cache.servers.keys()) {
          const existing = byName.get(name);
          if (!existing) continue;
          const cached = this.cachedServerEntry(sandbox, name, context);
          if (cached) existing.cachedEntry = cached;
          const icon = this.cachedIcon(sandbox, name, context);
          if (icon) existing.cachedIcon = icon;
        }
        for (const [name, iconCache] of cache.icons) {
          const existing = byName.get(name);
          if (!existing) continue;
          if (iconCache.configFingerprint === this.configFingerprint(context.configs, name)) existing.cachedIcon = iconCache.icon;
        }
      }
      for (const candidate of byName.values()) addCandidate(candidate);
    }

    const routes = new Map<string, ResolvedMcpRoute | null>();
    const exposed: ResolvedMcpRoute[] = [];
    const members = new Map<string, ResolvedMcpRoute[]>();
    const preferCandidate = (a: ResolvedMcpRoute, b: ResolvedMcpRoute): ResolvedMcpRoute => {
      if (a.statusRank !== b.statusRank) return a.statusRank > b.statusRank ? a : b;
      const aRunning = this.usableRunningSandbox(this.deps.getSandbox(a.sandboxId)) ? 1 : 0;
      const bRunning = this.usableRunningSandbox(this.deps.getSandbox(b.sandboxId)) ? 1 : 0;
      if (aRunning !== bRunning) return aRunning > bRunning ? a : b;
      return a.sandboxId.localeCompare(b.sandboxId) <= 0 ? a : b;
    };

    const resolvedGroups: Array<{ nativeName: string; resolved: ResolvedMcpRoute[] }> = [];
    for (const [nativeName, candidates] of [...candidatesByName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const resolved = candidates.map((candidate) => {
        const entry = this.candidateStatus(candidate, gatewayEnabled);
        const summary = typeof entry.summary === "string" && entry.summary ? entry.summary : candidate.config?.summary ?? "";
        const transportType = candidate.config?.transport?.type;
        // Identity is configuration only. Runtime sign-in state deliberately plays no part here:
        // otherwise one signed-in VM and one signed-out or sleeping VM would split one logical
        // environment-level server into sandbox-qualified duplicates.
        const duplicateIdentity = stableStringify({
          config: candidate.config?.fingerprint ?? null,
          summary,
          transportType,
          enabled: candidate.config?.enabled ?? null,
        });
        return {
          exposedName: nativeName,
          nativeName,
          sandboxId: candidate.sandbox.sandboxId,
          hubProjectId: candidate.sandbox.hubProjectId,
          vmProjectId: candidate.sandbox.vmProjectId,
          configFingerprint: candidate.config?.fingerprint ?? null,
          transport: candidate.config?.transport,
          summary,
          entry,
          icon: candidate.liveIcon ?? candidate.cachedIcon ?? (typeof entry.icon === "string" ? entry.icon : undefined),
          live: candidate.liveEntry !== undefined,
          duplicateIdentity,
          statusRank: this.candidateStatusRank(candidate, entry),
        } as ResolvedMcpRoute;
      });
      resolvedGroups.push({ nativeName, resolved });
    }

    // Environment-level rows exist even when no VM is currently present; T3 builds the gateway
    // list from settings, not from the set of running machines. A sandboxless route can be shown
    // offline but can never receive a sign-in or call.
    for (const config of context.configs.values()) {
      if (candidatesByName.has(config.name)) continue;
      const entry = this.offlineServerEntry(config, gatewayEnabled);
      routes.set(config.name, {
        exposedName: config.name,
        nativeName: config.name,
        sandboxId: "",
        hubProjectId: "",
        vmProjectId: "",
        configFingerprint: config.fingerprint,
        transport: config.transport,
        summary: config.summary,
        entry,
        live: false,
        duplicateIdentity: stableStringify({
          config: config.fingerprint,
          summary: config.summary,
          transportType: config.transport?.type,
          enabled: config.enabled,
        }),
        statusRank: 0,
      });
      const route = routes.get(config.name);
      if (route) {
        members.set(config.name, [route]);
        exposed.push(route);
      }
    }

    const usedAliases = new Set(candidatesByName.keys());
    for (const { nativeName, resolved } of resolvedGroups) {
      const identities = new Set(resolved.map((route) => route.duplicateIdentity));
      const ambiguous = resolved.length > 1 && identities.size > 1;
      if (!ambiguous) {
        const chosen = resolved.reduce((best, route) => preferCandidate(best, route));
        routes.set(nativeName, chosen);
        members.set(nativeName, resolved);
        exposed.push(chosen);
        continue;
      }
      routes.set(nativeName, null);
      for (const route of resolved.sort((a, b) => a.sandboxId.localeCompare(b.sandboxId))) {
        let collision = 0;
        let alias = qualifiedMcpServerAlias(nativeName, route.sandboxId, collision);
        while (usedAliases.has(alias)) {
          collision += 1;
          alias = qualifiedMcpServerAlias(nativeName, route.sandboxId, collision);
        }
        usedAliases.add(alias);
        const qualified = { ...route, exposedName: alias };
        routes.set(alias, qualified);
        members.set(alias, [qualified]);
        exposed.push(qualified);
        if (!this.rememberedQualifiedAliases.has(alias) && this.rememberedQualifiedAliases.size >= 1024) {
          const oldest = this.rememberedQualifiedAliases.keys().next().value;
          if (oldest !== undefined) this.rememberedQualifiedAliases.delete(oldest);
        }
        this.rememberedQualifiedAliases.set(alias, { nativeName, sandboxId: route.sandboxId });
      }
    }
    exposed.sort((a, b) => a.exposedName.localeCompare(b.exposedName));
    return { routes, exposed, members };
  }

  private async handleGatewayServers(ws: RpcFrameTarget, reqId: string | number, signal: AbortSignal): Promise<void> {
    const context = this.serverConfigSnapshot();
    const rows = await this.fanoutUnary("mcpGateway.servers", {}, signal);
    const live = new Map<string, Obj>();
    for (const row of rows) {
      if (row.exit._tag !== "Success" || !isObject(row.exit.value)) continue;
      this.cacheGatewayServers(row.bridge.sandbox, row.exit.value, context);
      live.set(row.sandboxId, row.exit.value);
    }
    if (signal.aborted) return;
    const snapshot = this.buildRouteSnapshot(live, context);
    const servers = snapshot.exposed.map((route) => {
      const entry = jsonClone(route.entry);
      entry.name = route.exposedName;
      if (route.icon) entry.icon = route.icon;
      return entry;
    });
    const enabledSetting = context.settings.mcpGatewayEnabled;
    const enabled =
      typeof enabledSetting === "boolean"
        ? enabledSetting
        : ([...live.values()].map((value) => value.enabled).find((value): value is boolean => typeof value === "boolean") ??
          [...this.caches.values()].some((cache) => cache.gatewayEnabled === true));
    this.deps.sendExitSuccess(ws, reqId, { enabled, servers });
  }

  private async handleGatewayServerIcons(ws: RpcFrameTarget, reqId: string | number, signal: AbortSignal): Promise<void> {
    const context = this.serverConfigSnapshot();
    const rows = await this.fanoutUnary("mcpGateway.serverIcons", {}, signal);
    const liveIcons = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      if (row.exit._tag !== "Success" || !isObject(row.exit.value)) continue;
      this.cacheGatewayIcons(row.bridge.sandbox, row.exit.value, context);
      if (isObject(row.exit.value.icons)) liveIcons.set(row.sandboxId, row.exit.value.icons);
    }
    if (signal.aborted) return;
    const snapshot = this.buildRouteSnapshot(undefined, context);
    const icons: Record<string, string> = {};
    for (const route of snapshot.exposed) {
      const liveValue = liveIcons.get(route.sandboxId)?.[route.nativeName];
      if (typeof liveValue === "string" && liveValue) {
        icons[route.exposedName] = liveValue;
        continue;
      }
      const sandbox = this.deps.getSandbox(route.sandboxId);
      const cached = sandbox ? this.cachedIcon(sandbox, route.nativeName, context) : undefined;
      if (cached) icons[route.exposedName] = cached;
      else if (route.icon) icons[route.exposedName] = route.icon;
    }
    this.deps.sendExitSuccess(ws, reqId, { icons });
  }

  private signInError(server: string, detail: string): Record<string, unknown> {
    return { _tag: "ProviderMcpSignInError", server, detail };
  }

  private async handleSignInMethod(
    ws: RpcFrameTarget,
    reqId: string | number,
    tag: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    const obj = isObject(payload) ? payload : {};
    const server = typeof obj.server === "string" ? obj.server : null;
    if (!server) {
      this.deps.sendExitFailure(ws, reqId, `Missing key\n  at ["server"]`);
      return;
    }
    if (tag.endsWith(".start")) this.sweepExpiredPendingSignIns();
    if (tag === "provider.mcpSignIn.start" || tag === "provider.mcpSignIn.complete") {
      return this.handleProviderMcpSignIn(ws, reqId, tag, obj, server, signal);
    }
    return this.handleGatewaySignIn(
      ws,
      reqId,
      tag as "mcpGateway.signIn.start" | "mcpGateway.signIn.complete" | "mcpGateway.signOut",
      obj,
      server,
      signal,
    );
  }

  private sendSignInFailure(ws: RpcFrameTarget, reqId: string | number, server: string, detail: string): void {
    this.deps.sendExitFail(ws, reqId, this.signInError(server, detail));
  }

  private passOrSignInError(
    ws: RpcFrameTarget,
    reqId: string | number,
    exit: TerminalRpcExit,
    server: string,
    fallback: string,
  ): void {
    if (exit._tag === "Success" || failureHasTag(exit, ["ProviderMcpSignInError", "EnvironmentAuthorizationError"]) || !this.deps.isHubTransportFailure(exit.cause)) {
      this.deps.sendExit(ws, reqId, exit);
      return;
    }
    this.sendSignInFailure(ws, reqId, server, failureDetail(exit.cause, fallback));
  }

  private providerUnavailableDetail(threadId: string, owner: HubSandboxRecord | undefined): string {
    const expired = this.deps.expiredThreadDetail(threadId);
    if (expired) return expired;
    if (!owner) return this.deps.threadGoneRpcDetail;
    if (owner.parkedAt) return this.deps.parkedRpcDetail;
    if (owner.phase === "sleeping" || this.deps.inFlightSleep(owner.sandboxId)) return this.deps.sleepingRpcDetail;
    return this.deps.threadGoneRpcDetail;
  }

  private sendProviderUnavailable(
    ws: RpcFrameTarget,
    reqId: string | number,
    tag: "provider.mcpSignIn.start" | "provider.mcpSignIn.complete",
    obj: Obj,
    server: string,
    detail: string,
  ): void {
    const typed = this.deps.threadGoneError(tag, obj, detail);
    if (typed) this.deps.sendExitFail(ws, reqId, typed);
    else this.sendSignInFailure(ws, reqId, server, detail);
  }

  private async handleProviderMcpSignIn(
    ws: RpcFrameTarget,
    reqId: string | number,
    tag: "provider.mcpSignIn.start" | "provider.mcpSignIn.complete",
    obj: Obj,
    server: string,
    signal: AbortSignal,
  ): Promise<void> {
    const threadId = typeof obj.threadId === "string" ? obj.threadId : null;
    if (!threadId) {
      this.deps.sendExitFailure(ws, reqId, `Missing key\n  at ["threadId"]`);
      return;
    }
    if (typeof obj.providerThreadId !== "string") {
      this.deps.sendExitFailure(ws, reqId, `Missing key\n  at ["providerThreadId"]`);
      return;
    }
    if (tag === "provider.mcpSignIn.complete" && typeof obj.callbackUrl !== "string") {
      this.deps.sendExitFailure(ws, reqId, `Missing key\n  at ["callbackUrl"]`);
      return;
    }
    const owner = this.ownerForThread(threadId);
    if (!owner || owner.parkedAt || (owner.phase === "sleeping" && !this.deps.inFlightWake(owner.sandboxId))) {
      this.sendProviderUnavailable(ws, reqId, tag, obj, server, this.providerUnavailableDetail(threadId, owner));
      return;
    }
    let bridge: McpGatewayBridge;
    try {
      bridge = await this.prepareLiveSandbox(owner, signal);
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
      this.sendProviderUnavailable(ws, reqId, tag, obj, server, this.providerUnavailableDetail(threadId, this.deps.getSandbox(owner.sandboxId) ?? owner));
      return;
    }
    if (tag === "provider.mcpSignIn.complete") {
      const callbackUrl = typeof obj.callbackUrl === "string" ? obj.callbackUrl : "";
      if (!this.validatePendingSignIn(ws, bridge, server, callbackUrl, "provider", { threadId, providerThreadId: obj.providerThreadId as string })) {
        this.sendSignInFailure(ws, reqId, server, `Start the sign-in to ${server} again.`);
        return;
      }
      const exit = await bridge.callUnary(tag, obj, CALL_TIMEOUT_MS, signal);
      if (!signal.aborted) this.passOrSignInError(ws, reqId, exit, server, `Couldn't finish the sign-in to ${server}.`);
      return;
    }

    const closeEpoch = this.bridgeCloseEpochs.get(owner.sandboxId) ?? 0;
    const exit = await bridge.callUnary(tag, obj, CALL_TIMEOUT_MS, signal);
    if (signal.aborted) return;
    if (
      exit._tag === "Success" &&
      isObject(exit.value) &&
      typeof exit.value.authorizationUrl === "string" &&
      (this.bridgeCloseEpochs.get(owner.sandboxId) ?? 0) === closeEpoch
    ) {
      this.recordPendingSignIn(ws, bridge, server, exit.value.authorizationUrl, "provider", { threadId, providerThreadId: obj.providerThreadId as string });
    }
    this.passOrSignInError(ws, reqId, exit, server, `Couldn't start the sign-in to ${server}.`);
  }

  private resolveRoute(server: string): ResolvedMcpRoute | null | undefined {
    return this.buildRouteSnapshot().routes.get(server);
  }

  private async resolveWakeableRoute(
    server: string,
    signal: AbortSignal,
    forSignInStart = false,
  ): Promise<{ route: ResolvedMcpRoute; bridge: McpGatewayBridge } | { error: string }> {
    const resolution = this.resolveRoute(server);
    if (resolution === undefined) return { error: `${server} isn't one of this environment's servers.` };
    if (resolution === null) return { error: `${server} is ambiguous across Boat VMs; use its qualified server name.` };
    if (forSignInStart) {
      const unavailable = typeof resolution.entry.unavailable === "string" ? resolution.entry.unavailable : null;
      if (unavailable === "labs-off") return { error: "Turn on Labs → MCP gateway to sign servers in here." };
      if (unavailable !== null) return { error: `T3 Code can't sign ${server} in for the gateway.` };
    }
    const sandbox = this.deps.getSandbox(resolution.sandboxId);
    if (!sandbox || sandbox.parkedAt) return { error: `The Boat VM for ${server} is not available.` };
    try {
      const bridge = await this.prepareWakeableSandbox(sandbox, signal);
      // The wake or a concurrent settings update may have changed ownership. Never follow it silently.
      const again = this.resolveRoute(server);
      if (again !== resolution && (again === null || again === undefined || again.sandboxId !== resolution.sandboxId || again.nativeName !== resolution.nativeName)) {
        return { error: `${server} changed Boat VMs; start the sign-in again.` };
      }
      return { route: resolution, bridge };
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
      return { error: `The Boat VM for ${server} is not available.` };
    }
  }

  private async handleGatewaySignIn(
    ws: RpcFrameTarget,
    reqId: string | number,
    tag: "mcpGateway.signIn.start" | "mcpGateway.signIn.complete" | "mcpGateway.signOut",
    obj: Obj,
    server: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (tag === "mcpGateway.signIn.complete") {
      if (typeof obj.callbackUrl !== "string") {
        this.deps.sendExitFailure(ws, reqId, `Missing key\n  at ["callbackUrl"]`);
        return;
      }
      const clientId = typeof ws.data?.clientId === "string" ? ws.data.clientId : "";
      const pending = [...this.pendingSignIns.values()].filter(
        (attempt) =>
          attempt.kind === "gateway" &&
          attempt.ws === ws &&
          attempt.clientId === clientId &&
          (attempt.requestedServer === server || attempt.nativeServer === server),
      );
      const exact = pending.filter((attempt) => attempt.requestedServer === server);
      const candidates = exact.length > 0 ? exact : pending;
      if (candidates.length !== 1) {
        this.sendSignInFailure(ws, reqId, server, `Start the sign-in to ${server} again.`);
        return;
      }
      const attempt = candidates[0];
      const bridge = attempt.bridge;
      const callbackUrl = obj.callbackUrl as string;
      if (!this.validatePendingSignIn(ws, bridge, attempt.nativeServer, callbackUrl, "gateway", { requestedServer: server })) {
        this.sendSignInFailure(ws, reqId, server, `Start the sign-in to ${server} again.`);
        return;
      }
      const forward = { ...obj, server: attempt.nativeServer };
      const exit = await bridge.callUnary(tag, forward, CALL_TIMEOUT_MS, signal);
      if (!signal.aborted) this.passOrSignInError(ws, reqId, exit, server, `Couldn't finish the sign-in to ${server}.`);
      return;
    }

    if (tag === "mcpGateway.signOut") {
      if (typeof obj.removingFrom === "string") return this.handleGatewaySignOutRemoval(ws, reqId, obj, server, signal);
      return this.handleGatewaySignOutEnvironment(ws, reqId, obj, server, signal);
    }

    const resolved = await this.resolveWakeableRoute(server, signal, tag === "mcpGateway.signIn.start");
    if ("error" in resolved) {
      this.sendSignInFailure(ws, reqId, server, resolved.error);
      return;
    }
    const forward = { ...obj, server: resolved.route.nativeName };
    const closeEpoch = this.bridgeCloseEpochs.get(resolved.route.sandboxId) ?? 0;
    const exit = await resolved.bridge.callUnary(tag, forward, CALL_TIMEOUT_MS, signal);
    if (signal.aborted) return;
    if (
      tag === "mcpGateway.signIn.start" &&
      exit._tag === "Success" &&
      isObject(exit.value) &&
      typeof exit.value.authorizationUrl === "string" &&
      (this.bridgeCloseEpochs.get(resolved.route.sandboxId) ?? 0) === closeEpoch
    ) {
      this.recordPendingSignIn(ws, resolved.bridge, resolved.route.nativeName, exit.value.authorizationUrl, "gateway", { requestedServer: server });
    }
    this.passOrSignInError(ws, reqId, exit, server, `Couldn't start the sign-in to ${server}.`);
  }

  private async forwardSignOutRequests(
    ws: RpcFrameTarget,
    reqId: string | number,
    server: string,
    requests: Array<{ bridge: McpGatewayBridge; payload: unknown }>,
    signal: AbortSignal,
  ): Promise<void> {
    const results = await Promise.all(
      requests.map(async ({ bridge, payload }) => ({
        exit: await bridge.callUnary("mcpGateway.signOut", payload, CALL_TIMEOUT_MS, signal).catch(
          (err): TerminalRpcExit => ({ _tag: "Failure", cause: this.deps.hubDefectCause(err instanceof Error ? err.message : String(err)) }),
        ),
      })),
    );
    if (signal.aborted) return;
    const successes = results.map((result) => result.exit).filter((exit) => exit._tag === "Success");
    const failures = results.map((result) => result.exit).filter((exit) => exit._tag === "Failure");
    const firstNonTransportFailure = failures.find((exit) => !this.deps.isHubTransportFailure(exit.cause));
    if (firstNonTransportFailure) {
      this.passOrSignInError(ws, reqId, firstNonTransportFailure, server, `Couldn't sign ${server} out.`);
      return;
    }
    if (successes.length > 0) {
      this.deps.sendExit(ws, reqId, successes[0]);
      return;
    }
    if (failures.length > 0) {
      this.passOrSignInError(ws, reqId, failures[0], server, `Couldn't sign ${server} out.`);
      return;
    }
    this.deps.sendExitSuccess(ws, reqId, null);
  }

  /**
   * Environment-level sign-out. A unified environment server is signed out on every connected
   * running VM that holds it; with no running owner it may wake one idle-sleeping owner. Parked
   * VMs are never woken, and with no usable owner sign-out is idempotently successful so server
   * removal is not blocked by absent compute.
   */
  private async handleGatewaySignOutEnvironment(
    ws: RpcFrameTarget,
    reqId: string | number,
    obj: Obj,
    server: string,
    signal: AbortSignal,
  ): Promise<void> {
    const context = this.serverConfigSnapshot();
    const snapshot = this.buildRouteSnapshot(undefined, context);
    const resolution = snapshot.routes.get(server);
    if (resolution === undefined) {
      if (context.configs.has(server) && this.nonDestroyedSandboxes().length === 0) {
        this.deps.sendExitSuccess(ws, reqId, null);
        return;
      }
      this.sendSignInFailure(ws, reqId, server, `${server} isn't one of this environment's servers.`);
      return;
    }
    if (resolution === null) {
      this.sendSignInFailure(ws, reqId, server, `${server} is ambiguous across Boat VMs; use its qualified server name.`);
      return;
    }

    const members = snapshot.members.get(resolution.exposedName) ?? [resolution];
    const bySandbox = new Map<string, ResolvedMcpRoute>();
    for (const route of members) {
      if (!bySandbox.has(route.sandboxId)) bySandbox.set(route.sandboxId, route);
    }
    const connected: Array<{ bridge: McpGatewayBridge; payload: unknown }> = [];
    for (const route of bySandbox.values()) {
      const sandbox = this.deps.getSandbox(route.sandboxId);
      if (!this.usableRunningSandbox(sandbox)) continue;
      const bridge = this.deps.bridgeForSandbox(route.sandboxId);
      if (!bridge?.isOpen()) continue;
      connected.push({ bridge, payload: { ...obj, server: route.nativeName } });
    }
    if (connected.length > 0) {
      await this.forwardSignOutRequests(ws, reqId, server, connected, signal);
      return;
    }

    const wakeable = [...bySandbox.values()]
      .map((route) => ({ route, sandbox: this.deps.getSandbox(route.sandboxId) }))
      .filter((entry): entry is { route: ResolvedMcpRoute; sandbox: HubSandboxRecord } =>
        !!entry.sandbox && !entry.sandbox.parkedAt && !this.deps.isDestroying(entry.sandbox.sandboxId),
      )
      .sort((a, b) => a.sandbox.sandboxId.localeCompare(b.sandbox.sandboxId));
    if (wakeable.length === 0) {
      // Zero running VMs, destroyed VMs, and parked-only owners are all a clean no-op for removal.
      this.deps.sendExitSuccess(ws, reqId, null);
      return;
    }

    const target = wakeable[0];
    let bridge: McpGatewayBridge;
    try {
      bridge = await this.prepareWakeableSandbox(target.sandbox, signal);
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
      if ("removingFrom" in obj) {
        this.deps.sendExitSuccess(ws, reqId, null);
        return;
      }
      this.sendSignInFailure(ws, reqId, server, `The Boat VM for ${server} is not available.`);
      return;
    }
    await this.forwardSignOutRequests(ws, reqId, server, [{ bridge, payload: { ...obj, server: target.route.nativeName } }], signal);
  }

  /**
   * Project-scoped removal forwarding. `removingFrom` arrives as a Hub project id and is rewritten
   * per VM. This path never wakes a VM: when the project has no connected running VM, the removal
   * itself is enough and sign-out is a successful no-op.
   */
  private async handleGatewaySignOutRemoval(
    ws: RpcFrameTarget,
    reqId: string | number,
    obj: Obj,
    server: string,
    signal: AbortSignal,
  ): Promise<void> {
    const projectId = obj.removingFrom as string;
    const candidates = this.deps.sandboxesForProjectId(projectId).filter((sb) => !this.deps.isDestroying(sb.sandboxId));
    const resolution = this.resolveRoute(server);
    let nativeServer = server;
    if (resolution && resolution.exposedName !== resolution.nativeName) {
      if (resolution.hubProjectId !== projectId) {
        this.sendSignInFailure(ws, reqId, server, `${server} does not belong to that project's Boat VM.`);
        return;
      }
      nativeServer = resolution.nativeName;
    }

    const requests = candidates.flatMap((sandbox) => {
      if (!this.usableRunningSandbox(sandbox)) return [];
      const bridge = this.deps.bridgeForSandbox(sandbox.sandboxId);
      if (!bridge?.isOpen()) return [];
      return [{ bridge, payload: { ...obj, server: nativeServer, removingFrom: sandbox.vmProjectId } }];
    });
    if (requests.length === 0) {
      this.deps.sendExitSuccess(ws, reqId, null);
      return;
    }
    await this.forwardSignOutRequests(ws, reqId, server, requests, signal);
  }

  private sweepExpiredPendingSignIns(now = Date.now()): void {
    for (const [key, attempt] of this.pendingSignIns) {
      if (attempt.expiresAt <= now) this.pendingSignIns.delete(key);
    }
  }

  private recordPendingSignIn(
    ws: RpcFrameTarget,
    bridge: McpGatewayBridge,
    nativeServer: string,
    authorizationUrl: string,
    kind: "provider" | "gateway",
    options: { threadId?: string; providerThreadId?: string; requestedServer?: string } = {},
  ): void {
    const requestedServer = options.requestedServer ?? nativeServer;
    const clientId = typeof ws.data?.clientId === "string" ? ws.data.clientId : "";
    for (const [key, attempt] of this.pendingSignIns) {
      if (
        attempt.ws === ws &&
        attempt.sandboxId === bridge.sandbox.sandboxId &&
        attempt.nativeServer === nativeServer &&
        attempt.kind === kind &&
        (kind === "gateway" || (attempt.threadId === options.threadId && attempt.providerThreadId === options.providerThreadId))
      ) {
        this.pendingSignIns.delete(key);
      }
    }
    const now = Date.now();
    this.pendingSignIns.set(`mcp-signin-${++this.pendingSequence}`, {
      kind,
      ws,
      clientId,
      bridge,
      sandboxId: bridge.sandbox.sandboxId,
      nativeServer,
      requestedServer,
      threadId: options.threadId,
      providerThreadId: options.providerThreadId,
      stateHash: oauthStateHash(authorizationUrl),
      createdAt: now,
      expiresAt: now + SIGN_IN_ATTEMPT_TTL_MS,
    });
  }

  private validatePendingSignIn(
    ws: RpcFrameTarget,
    bridge: McpGatewayBridge,
    nativeServer: string,
    callbackUrl: string,
    kind: "provider" | "gateway",
    options: { threadId?: string; providerThreadId?: string; requestedServer?: string } = {},
  ): boolean {
    const requestedServer = options.requestedServer ?? nativeServer;
    const clientId = typeof ws.data?.clientId === "string" ? ws.data.clientId : "";
    const candidates = [...this.pendingSignIns.entries()].filter(
      ([, attempt]) =>
        attempt.kind === kind &&
        attempt.ws === ws &&
        attempt.clientId === clientId &&
        attempt.sandboxId === bridge.sandbox.sandboxId &&
        attempt.nativeServer === nativeServer &&
        (attempt.requestedServer === requestedServer || requestedServer === attempt.nativeServer) &&
        (kind === "gateway" || (attempt.threadId === options.threadId && attempt.providerThreadId === options.providerThreadId)),
    );
    if (candidates.length !== 1) return false;
    candidates.sort((a, b) => b[1].createdAt - a[1].createdAt);
    const [key, attempt] = candidates[0];
    const consume = () => this.pendingSignIns.delete(key);
    if (attempt.expiresAt <= Date.now()) {
      consume();
      return false;
    }
    if (attempt.bridge !== bridge || this.deps.bridgeForSandbox(attempt.sandboxId) !== bridge || !bridge.isOpen()) {
      consume();
      return false;
    }
    if (attempt.stateHash !== null) {
      const callbackState = stateParam(callbackUrl);
      if (callbackState === null || sha256Hex(callbackState) !== attempt.stateHash) {
        consume();
        return false;
      }
    } else if (stateParam(callbackUrl) !== null) {
      consume();
      return false;
    }
    consume();
    return true;
  }

  /**
   * Resolves only aliases the Hub actually exposed (now or earlier in this process). A user-created
   * server whose legitimate name contains `--...` is never reinterpreted as an alias merely because
   * its suffix looks like a sandbox id. Remembered aliases die with their sandbox.
   */
  private resolveQualifiedAlias(name: string, snapshot: RouteSnapshot): { nativeName: string; sandboxId: string } | undefined {
    const route = snapshot.routes.get(name);
    if (route && route.exposedName !== route.nativeName) return { nativeName: route.nativeName, sandboxId: route.sandboxId };
    if (route) return undefined;
    const remembered = this.rememberedQualifiedAliases.get(name);
    if (!remembered) return undefined;
    const sandbox = this.deps.getSandbox(remembered.sandboxId);
    if (!sandbox || sandbox.phase === "destroying" || this.deps.isDestroying(remembered.sandboxId)) {
      this.rememberedQualifiedAliases.delete(name);
      return undefined;
    }
    return remembered;
  }

  translateSettingsUpdateAliases(input: SettingsUpdateInput): SettingsUpdateInput {
    const snapshot = this.buildRouteSnapshot();
    let changed = false;
    const patch: Obj = { ...input.patch };

    const rewriteStoredAsInServer = (server: unknown, ownerSandboxId?: string): unknown => {
      if (!isObject(server) || !isObject(server.transport)) return server;
      let serverChanged = false;
      const rewriteVariable = (variable: unknown): unknown => {
        if (!isObject(variable) || !isObject(variable.storedAs) || typeof variable.storedAs.server !== "string") return variable;
        const ref = variable.storedAs.server;
        const target = this.resolveQualifiedAlias(ref, snapshot);
        if (!target) return variable;
        serverChanged = true;
        if (ownerSandboxId !== undefined && target.sandboxId !== ownerSandboxId) {
          const { storedAs: _storedAs, ...rest } = variable;
          return rest;
        }
        return { ...variable, storedAs: { ...variable.storedAs, server: target.nativeName } };
      };
      const transport: Obj = { ...server.transport };
      if (Array.isArray(transport.env)) transport.env = transport.env.map(rewriteVariable);
      if (Array.isArray(transport.headers)) transport.headers = transport.headers.map(rewriteVariable);
      if (isObject(transport.oauth) && isObject(transport.oauth.clientSecret)) {
        transport.oauth = { ...transport.oauth, clientSecret: rewriteVariable(transport.oauth.clientSecret) };
      }
      return serverChanged ? { ...server, transport } : server;
    };

    const rewriteMap = (rawMap: unknown): unknown => {
      if (!isObject(rawMap)) return rawMap;
      let mapChanged = false;
      const rewrittenEntries = Object.entries(rawMap).map(([name, server]) => {
        const qualified = this.resolveQualifiedAlias(name, snapshot);
        const targetName = qualified?.nativeName ?? name;
        // Qualified keys are owned by one VM, so cross-VM storedAs references are removed. Native
        // keys are environment-level: translating a known alias there is safe because every VM
        // interprets the resulting native secret slot locally.
        const rewritten = rewriteStoredAsInServer(server, qualified?.sandboxId);
        if (qualified || rewritten !== server) mapChanged = true;
        return { name, server: rewritten, targetName, qualified: qualified !== undefined };
      });
      const targetCounts = new Map<string, number>();
      for (const entry of rewrittenEntries) targetCounts.set(entry.targetName, (targetCounts.get(entry.targetName) ?? 0) + 1);

      const out: Obj = {};
      for (const entry of rewrittenEntries) {
        // Never lose a patch key because two inputs normalize to the same native name. In that
        // collision the alias form is left untouched; the next settings snapshot can reconcile it
        // without data loss instead of one entry silently overwriting the other.
        const outputName = (targetCounts.get(entry.targetName) ?? 0) > 1 ? entry.name : entry.targetName;
        if (outputName !== entry.name) mapChanged = true;
        out[outputName] = entry.server;
      }
      if (mapChanged) changed = true;
      return mapChanged ? out : rawMap;
    };

    if (isObject(patch.mcpServers)) patch.mcpServers = rewriteMap(patch.mcpServers);
    if (isObject(patch.projectSettingsOverrides)) {
      let overridesChanged = false;
      const overrides: Obj = { ...patch.projectSettingsOverrides };
      for (const [projectId, entry] of Object.entries(overrides)) {
        if (!isObject(entry) || !isObject(entry.mcpServers)) continue;
        const rewritten = rewriteMap(entry.mcpServers);
        if (rewritten !== entry.mcpServers) {
          overrides[projectId] = { ...entry, mcpServers: rewritten };
          overridesChanged = true;
        }
      }
      if (overridesChanged) patch.projectSettingsOverrides = overrides;
    }
    return changed ? { ...input, patch } : input;
  }
}

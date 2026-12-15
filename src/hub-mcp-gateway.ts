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
  isDestroying(sandboxId: string): boolean;
  inFlightWake(sandboxId: string): Promise<HubSandboxRecord> | undefined;
  inFlightSleep(sandboxId: string): Promise<unknown> | undefined;
  wakeSandbox(sandboxId: string): Promise<HubSandboxRecord>;
  ensureBridgeOpen(sandbox: HubSandboxRecord, timeoutMs?: number): Promise<McpGatewayBridge>;
  bridgeForSandbox(sandboxId: string): McpGatewayBridge | undefined;
  sandboxesForProjectId(hubProjectId: string): HubSandboxRecord[];
  sandboxesForCwd(cwd: string): HubSandboxRecord[];
  settings(): Record<string, unknown>;
  settingsPatch?(): Record<string, unknown>;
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

function defectCause(message: string): Array<{ _tag: "Die"; defect: string }> {
  return [{ _tag: "Die", defect: message }];
}

function sendRpcFrame(ws: RpcFrameTarget, frame: Record<string, unknown>): void {
  try {
    ws.sendText(JSON.stringify(frame));
  } catch {
    // client already closed
  }
}

function sendExit(ws: RpcFrameTarget, requestId: string | number, exit: TerminalRpcExit): void {
  if (exit._tag === "Success" && exit.value === undefined) {
    sendRpcFrame(ws, { _tag: "Exit", requestId, exit: { _tag: "Success", value: null } });
    return;
  }
  sendRpcFrame(ws, { _tag: "Exit", requestId, exit });
}

function sendSuccess(ws: RpcFrameTarget, requestId: string | number, value: unknown): void {
  sendRpcFrame(ws, { _tag: "Exit", requestId, exit: { _tag: "Success", value: value === undefined ? null : value } });
}

function sendFailure(ws: RpcFrameTarget, requestId: string | number, message: string): void {
  sendRpcFrame(ws, { _tag: "Exit", requestId, exit: { _tag: "Failure", cause: defectCause(message) } });
}

function sendFail(ws: RpcFrameTarget, requestId: string | number, error: Record<string, unknown>): void {
  sendRpcFrame(ws, { _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] } });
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


function isTransportFailure(cause: unknown): boolean {
  if (!Array.isArray(cause)) return false;
  return cause.some(
    (reason) =>
      isObject(reason) &&
      reason._tag === "Die" &&
      typeof reason.defect === "string" &&
      (["VM not connected", "Upstream VM disconnected", "Sandbox stopped"].includes(reason.defect) || reason.defect.endsWith(" timed out")),
  );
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
    return [typeof transport.command === "string" ? transport.command : "", ...(Array.isArray(transport.args) ? transport.args : [])]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join(" ");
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

function overlayMcpServerEntries(patch: Record<string, unknown>, sandbox: HubSandboxRecord): Map<string, unknown> {
  const globalEntries = isObject(patch.mcpServers) ? patch.mcpServers : {};
  const overrides = isObject(patch.projectSettingsOverrides) ? patch.projectSettingsOverrides : {};
  const projectOverride = isObject(overrides[sandbox.hubProjectId]) ? (overrides[sandbox.hubProjectId] as Obj) : undefined;
  const projectEntries = projectOverride && isObject(projectOverride.mcpServers) ? projectOverride.mcpServers : {};
  const entries = new Map<string, unknown>();
  for (const name of new Set([...Object.keys(globalEntries), ...Object.keys(projectEntries)])) {
    if (!Object.hasOwn(projectEntries, name)) {
      if (Object.hasOwn(globalEntries, name)) entries.set(name, globalEntries[name]);
      continue;
    }
    const projectEntry = projectEntries[name];
    if (projectEntry === null || !isObject(projectEntry)) {
      entries.set(name, projectEntry);
      continue;
    }
    if (isObject(projectEntry.transport)) {
      entries.set(name, { enabled: projectEntry.enabled !== false, transport: projectEntry.transport });
      continue;
    }
    const globalEntry = globalEntries[name];
    if (isObject(globalEntry)) entries.set(name, { ...globalEntry, enabled: projectEntry.enabled !== false });
    else entries.set(name, projectEntry);
  }
  return entries;
}

function effectiveMcpServers(
  settings: Record<string, unknown>,
  sandbox: HubSandboxRecord,
  overlayPatch?: Record<string, unknown>,
): Map<string, KnownMcpConfig> {
  const merged: Obj = { ...(isObject(settings.mcpServers) ? settings.mcpServers : {}) };
  const overrides = isObject(settings.projectSettingsOverrides) ? settings.projectSettingsOverrides : {};
  const projectOverride = isObject(overrides[sandbox.hubProjectId]) ? (overrides[sandbox.hubProjectId] as Obj) : undefined;
  const patch = projectOverride && isObject(projectOverride.mcpServers) ? projectOverride.mcpServers : undefined;
  if (patch) {
    for (const [name, entry] of Object.entries(patch)) {
      if (entry === null) {
        delete merged[name];
        continue;
      }
      const base = merged[name];
      if (!isObject(entry)) {
        delete merged[name];
        continue;
      }
      if (isObject(entry.transport)) merged[name] = { enabled: entry.enabled !== false, transport: entry.transport };
      else if (isObject(base)) merged[name] = { ...base, enabled: entry.enabled !== false };
      else delete merged[name];
    }
  }
  const rawOverlayEntries = overlayPatch ? overlayMcpServerEntries(overlayPatch, sandbox) : undefined;
  const out = new Map<string, KnownMcpConfig>();
  for (const [name, raw] of Object.entries(merged)) {
    const config = knownConfig(name, raw);
    if (!config) continue;
    if (rawOverlayEntries?.has(name)) {
      config.fingerprint = sha256Hex(`${config.fingerprint}\0${stableStringify(rawOverlayEntries.get(name))}`);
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
}

interface RouteSnapshot {
  routes: Map<string, ResolvedMcpRoute | null>;
  exposed: ResolvedMcpRoute[];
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
    this.onBridgeClose(sandboxId);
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
      sendFailure(ws, reqId, `Missing key\n  at ["threadId"]`);
      return;
    }
    const fail = (reason: "not-an-app" | "session-stopped") => sendFail(ws, reqId, this.mcpAppError(threadId, reason));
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
    if (exit._tag === "Failure" && !failureHasTag(exit, ["McpAppRequestError", "EnvironmentAuthorizationError"]) && isTransportFailure(exit.cause)) {
      fail("session-stopped");
      return;
    }
    sendExit(ws, reqId, exit);
  }

  private agentToolsError(message: string): Record<string, unknown> {
    return { _tag: "AgentToolsListError", message };
  }

  private async selectToolsListSandbox(obj: Obj, signal: AbortSignal): Promise<HubSandboxRecord | undefined> {
    const threadId = typeof obj.threadId === "string" ? obj.threadId : null;
    const projectId = typeof obj.projectId === "string" ? obj.projectId : null;
    const cwd = typeof obj.cwd === "string" ? obj.cwd : typeof obj.workspaceRoot === "string" ? obj.workspaceRoot : null;
    let candidates: HubSandboxRecord[];
    if (threadId) {
      const owner = this.ownerForThread(threadId);
      candidates = owner ? [owner] : [];
    } else if (projectId) {
      candidates = this.deps.sandboxesForProjectId(projectId);
    } else if (cwd) {
      candidates = this.deps.sandboxesForCwd(cwd);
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
      sendFail(ws, reqId, this.agentToolsError("No running Boat VM can list agent tools for this target."));
      return;
    }
    let bridge: McpGatewayBridge;
    try {
      bridge = await this.bridgeAfterWait(sandbox, signal);
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
      sendFail(ws, reqId, this.agentToolsError("No running Boat VM can list agent tools for this target."));
      return;
    }
    const rewritten = rewriteProjectIdValue(payload, sandbox.hubProjectId, sandbox.vmProjectId);
    const exit = await bridge.callUnary("tools.list", rewritten, CALL_TIMEOUT_MS, signal);
    if (signal.aborted) return;
    if (exit._tag === "Failure" && !failureHasTag(exit, ["AgentToolsListError", "ServerSettingsError", "EnvironmentAuthorizationError"]) && isTransportFailure(exit.cause)) {
      sendFail(ws, reqId, this.agentToolsError(failureDetail(exit.cause, "The Boat VM could not list agent tools.")));
      return;
    }
    sendExit(ws, reqId, exit);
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
          (err): TerminalRpcExit => ({ _tag: "Failure", cause: defectCause(err instanceof Error ? err.message : String(err)) }),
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

  private effectiveConfigs(sandbox: HubSandboxRecord): Map<string, KnownMcpConfig> {
    return effectiveMcpServers(this.deps.settings(), sandbox, this.settingsPatch());
  }

  private configFingerprint(sandbox: HubSandboxRecord, nativeName: string): string | null {
    return this.effectiveConfigs(sandbox).get(nativeName)?.fingerprint ?? null;
  }

  private cacheGatewayServers(sandbox: HubSandboxRecord, value: unknown): void {
    if (!isObject(value) || !Array.isArray(value.servers)) return;
    const cache = this.cacheFor(sandbox.sandboxId);
    if (typeof value.enabled === "boolean") cache.gatewayEnabled = value.enabled;
    cache.servers.clear();
    cache.icons.clear();
    for (const raw of value.servers) {
      if (!isObject(raw) || typeof raw.name !== "string") continue;
      const entry = jsonClone(raw);
      const configFingerprint = this.configFingerprint(sandbox, raw.name);
      cache.servers.set(raw.name, { entry, configFingerprint });
      if (typeof raw.icon === "string" && raw.icon) {
        cache.icons.set(raw.name, { icon: raw.icon, configFingerprint });
      }
    }
  }

  private cacheGatewayIcons(sandbox: HubSandboxRecord, value: unknown): void {
    if (!isObject(value) || !isObject(value.icons)) return;
    const cache = this.cacheFor(sandbox.sandboxId);
    cache.icons.clear();
    for (const [name, icon] of Object.entries(value.icons)) {
      if (typeof icon !== "string" || !icon) continue;
      cache.icons.set(name, { icon, configFingerprint: this.configFingerprint(sandbox, name) });
    }
  }

  private cacheAgentServers(sandboxId: string, value: unknown): void {
    if (!isObject(value) || !Array.isArray(value.servers)) return;
    this.cacheFor(sandboxId).agentServers = jsonClone(value);
  }

  private cachedServerEntry(sandbox: HubSandboxRecord, nativeName: string): Obj | undefined {
    const cached = this.caches.get(sandbox.sandboxId)?.servers.get(nativeName);
    if (!cached) return undefined;
    return cached.configFingerprint === this.configFingerprint(sandbox, nativeName) ? jsonClone(cached.entry) : undefined;
  }

  private cachedIcon(sandbox: HubSandboxRecord, nativeName: string): string | undefined {
    const cached = this.caches.get(sandbox.sandboxId)?.icons.get(nativeName);
    if (!cached) return undefined;
    return cached.configFingerprint === this.configFingerprint(sandbox, nativeName) ? cached.icon : undefined;
  }

  private async handleAgentMcpServers(ws: RpcFrameTarget, reqId: string | number, signal: AbortSignal): Promise<void> {
    const rows = await this.fanoutUnary("tools.agentMcpServers", {}, signal);
    const rewrittenRows = rows.map((row) => {
      if (row.exit._tag !== "Success") return row;
      const value = rewriteProjectIdValue(row.exit.value, row.bridge.sandbox.hubProjectId, row.bridge.sandbox.vmProjectId);
      return { ...row, exit: { ...row.exit, value } };
    });
    for (const row of rewrittenRows) {
      if (row.exit._tag === "Success") this.cacheAgentServers(row.sandboxId, row.exit.value);
    }
    if (signal.aborted) return;
    const liveBySandbox = new Map(rewrittenRows.map((row) => [row.sandboxId, row.exit]));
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
    sendSuccess(ws, reqId, { servers });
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
      signIn: isHttp ? "unreachable" : "no-sign-in",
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

  private buildRouteSnapshot(liveServerRows?: Map<string, Obj>): RouteSnapshot {
    const settings = this.deps.settings();
    const configuredGatewayEnabled = typeof settings.mcpGatewayEnabled === "boolean" ? settings.mcpGatewayEnabled : undefined;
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
      const configs = effectiveMcpServers(settings, sandbox, this.settingsPatch());
      const byName = new Map<string, RouteCandidate>();
      for (const config of configs.values()) {
        byName.set(config.name, { nativeName: config.name, sandbox, config });
      }
      const live = liveServerRows?.get(sandbox.sandboxId);
      if (live && Array.isArray(live.servers)) {
        for (const raw of live.servers) {
          if (!isObject(raw) || typeof raw.name !== "string") continue;
          const existing = byName.get(raw.name) ?? { nativeName: raw.name, sandbox, config: configs.get(raw.name) };
          existing.liveEntry = jsonClone(raw);
          if (typeof raw.icon === "string") existing.liveIcon = raw.icon;
          byName.set(raw.name, existing);
        }
      }
      const cache = this.caches.get(sandbox.sandboxId);
      if (cache) {
        for (const name of cache.servers.keys()) {
          const existing = byName.get(name) ?? { nativeName: name, sandbox, config: configs.get(name) };
          const cached = this.cachedServerEntry(sandbox, name);
          if (cached) existing.cachedEntry = cached;
          const icon = this.cachedIcon(sandbox, name);
          if (icon) existing.cachedIcon = icon;
          byName.set(name, existing);
        }
        for (const [name, iconCache] of cache.icons) {
          const existing = byName.get(name) ?? { nativeName: name, sandbox, config: configs.get(name) };
          if (iconCache.configFingerprint === this.configFingerprint(sandbox, name)) existing.cachedIcon = iconCache.icon;
          byName.set(name, existing);
        }
      }
      for (const candidate of byName.values()) {
        // A configless candidate exists only because a live/cached VM report proved that VM exposes it.
        if (!candidate.config && !candidate.liveEntry && !candidate.cachedEntry) continue;
        addCandidate(candidate);
      }
    }

    const routes = new Map<string, ResolvedMcpRoute | null>();
    const exposed: ResolvedMcpRoute[] = [];
    const preferCandidate = (a: ResolvedMcpRoute, b: ResolvedMcpRoute): ResolvedMcpRoute => {
      if (a.live !== b.live) return a.live ? a : b;
      const aRunning = this.usableRunningSandbox(this.deps.getSandbox(a.sandboxId)) ? 1 : 0;
      const bRunning = this.usableRunningSandbox(this.deps.getSandbox(b.sandboxId)) ? 1 : 0;
      if (aRunning !== bRunning) return aRunning > bRunning ? a : b;
      return a.sandboxId.localeCompare(b.sandboxId) <= 0 ? a : b;
    };

    const resolvedGroups: Array<{ nativeName: string; resolved: ResolvedMcpRoute[] }> = [];
    for (const [nativeName, candidates] of [...candidatesByName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const resolved = candidates.map((candidate) => {
        const entry = this.candidateStatus(candidate, gatewayEnabled);
        const summary = typeof entry.summary === "string" ? entry.summary : candidate.config?.summary ?? "";
        const transportType = candidate.config?.transport?.type;
        const signInIdentity = entry.signIn === "signed-in" ? "signed-in" : null;
        const duplicateIdentity = stableStringify({
          config: candidate.config?.fingerprint ?? null,
          summary,
          transportType,
          enabled: candidate.config?.enabled ?? null,
          signIn: signInIdentity,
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
        } as ResolvedMcpRoute;
      });
      resolvedGroups.push({ nativeName, resolved });
    }

    const usedAliases = new Set(candidatesByName.keys());
    for (const { nativeName, resolved } of resolvedGroups) {
      const identities = new Set(resolved.map((route) => route.duplicateIdentity));
      const ambiguous = resolved.length > 1 && identities.size > 1;
      if (!ambiguous) {
        const chosen = resolved.reduce((best, route) => preferCandidate(best, route));
        routes.set(nativeName, chosen);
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
        exposed.push(qualified);
        if (!this.rememberedQualifiedAliases.has(alias) && this.rememberedQualifiedAliases.size >= 1024) {
          const oldest = this.rememberedQualifiedAliases.keys().next().value;
          if (oldest !== undefined) this.rememberedQualifiedAliases.delete(oldest);
        }
        this.rememberedQualifiedAliases.set(alias, { nativeName, sandboxId: route.sandboxId });
      }
    }
    exposed.sort((a, b) => a.exposedName.localeCompare(b.exposedName));
    return { routes, exposed };
  }

  private async handleGatewayServers(ws: RpcFrameTarget, reqId: string | number, signal: AbortSignal): Promise<void> {
    const rows = await this.fanoutUnary("mcpGateway.servers", {}, signal);
    const live = new Map<string, Obj>();
    for (const row of rows) {
      if (row.exit._tag !== "Success" || !isObject(row.exit.value)) continue;
      this.cacheGatewayServers(row.bridge.sandbox, row.exit.value);
      live.set(row.sandboxId, row.exit.value);
    }
    if (signal.aborted) return;
    const snapshot = this.buildRouteSnapshot(live);
    const servers = snapshot.exposed.map((route) => {
      const entry = jsonClone(route.entry);
      entry.name = route.exposedName;
      if (route.icon) entry.icon = route.icon;
      return entry;
    });
    const enabledSetting = this.deps.settings().mcpGatewayEnabled;
    const enabled =
      typeof enabledSetting === "boolean"
        ? enabledSetting
        : ([...live.values()].map((value) => value.enabled).find((value): value is boolean => typeof value === "boolean") ??
          [...this.caches.values()].some((cache) => cache.gatewayEnabled === true));
    sendSuccess(ws, reqId, { enabled, servers });
  }

  private async handleGatewayServerIcons(ws: RpcFrameTarget, reqId: string | number, signal: AbortSignal): Promise<void> {
    const rows = await this.fanoutUnary("mcpGateway.serverIcons", {}, signal);
    const liveIcons = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      if (row.exit._tag !== "Success" || !isObject(row.exit.value)) continue;
      this.cacheGatewayIcons(row.bridge.sandbox, row.exit.value);
      if (isObject(row.exit.value.icons)) liveIcons.set(row.sandboxId, row.exit.value.icons);
    }
    if (signal.aborted) return;
    const snapshot = this.buildRouteSnapshot();
    const icons: Record<string, string> = {};
    for (const route of snapshot.exposed) {
      const liveValue = liveIcons.get(route.sandboxId)?.[route.nativeName];
      if (typeof liveValue === "string" && liveValue) {
        icons[route.exposedName] = liveValue;
        continue;
      }
      const cached = this.cachedIcon(this.deps.getSandbox(route.sandboxId)!, route.nativeName);
      if (cached) icons[route.exposedName] = cached;
      else if (route.icon) icons[route.exposedName] = route.icon;
    }
    sendSuccess(ws, reqId, { icons });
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
      sendFailure(ws, reqId, `Missing key\n  at ["server"]`);
      return;
    }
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
    sendFail(ws, reqId, this.signInError(server, detail));
  }

  private passOrSignInError(
    ws: RpcFrameTarget,
    reqId: string | number,
    exit: TerminalRpcExit,
    server: string,
    fallback: string,
  ): void {
    if (exit._tag === "Success" || failureHasTag(exit, ["ProviderMcpSignInError", "EnvironmentAuthorizationError"]) || !isTransportFailure(exit.cause)) {
      sendExit(ws, reqId, exit);
      return;
    }
    this.sendSignInFailure(ws, reqId, server, failureDetail(exit.cause, fallback));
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
      sendFailure(ws, reqId, `Missing key\n  at ["threadId"]`);
      return;
    }
    if (typeof obj.providerThreadId !== "string") {
      sendFailure(ws, reqId, `Missing key\n  at ["providerThreadId"]`);
      return;
    }
    if (tag === "provider.mcpSignIn.complete" && typeof obj.callbackUrl !== "string") {
      sendFailure(ws, reqId, `Missing key\n  at ["callbackUrl"]`);
      return;
    }
    const owner = this.ownerForThread(threadId);
    if (!owner || owner.parkedAt) {
      this.sendSignInFailure(ws, reqId, server, `The Boat VM for this thread is not available for ${server}.`);
      return;
    }
    let bridge: McpGatewayBridge;
    try {
      bridge = await this.prepareLiveSandbox(owner, signal);
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
      this.sendSignInFailure(ws, reqId, server, `The Boat VM for this thread is not running.`);
      return;
    }
    if (tag === "provider.mcpSignIn.complete") {
      const callbackUrl = typeof obj.callbackUrl === "string" ? obj.callbackUrl : "";
      if (!this.validatePendingSignIn(ws, bridge, server, callbackUrl, "provider", threadId)) {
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
      this.recordPendingSignIn(ws, bridge, server, exit.value.authorizationUrl, "provider", threadId);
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
        sendFailure(ws, reqId, `Missing key\n  at ["callbackUrl"]`);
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
      if (!this.validatePendingSignIn(ws, bridge, attempt.nativeServer, callbackUrl, "gateway", undefined, server)) {
        this.sendSignInFailure(ws, reqId, server, `Start the sign-in to ${server} again.`);
        return;
      }
      const forward = { ...obj, server: attempt.nativeServer };
      const exit = await bridge.callUnary(tag, forward, CALL_TIMEOUT_MS, signal);
      if (!signal.aborted) this.passOrSignInError(ws, reqId, exit, server, `Couldn't finish the sign-in to ${server}.`);
      return;
    }

    if (tag === "mcpGateway.signOut" && typeof obj.removingFrom === "string") {
      return this.handleGatewaySignOutRemoval(ws, reqId, obj, server, signal);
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
      this.recordPendingSignIn(ws, resolved.bridge, resolved.route.nativeName, exit.value.authorizationUrl, "gateway", undefined, server);
    }
    this.passOrSignInError(ws, reqId, exit, server, tag === "mcpGateway.signOut" ? `Couldn't sign ${server} out.` : `Couldn't start the sign-in to ${server}.`);
  }

  private async handleGatewaySignOutRemoval(
    ws: RpcFrameTarget,
    reqId: string | number,
    obj: Obj,
    server: string,
    signal: AbortSignal,
  ): Promise<void> {
    const projectId = obj.removingFrom as string;
    let candidates = this.deps.sandboxesForProjectId(projectId).filter((sb) => !this.deps.isDestroying(sb.sandboxId));
    const explicit = this.resolveRoute(server);
    if (explicit === null) {
      this.sendSignInFailure(ws, reqId, server, `${server} is ambiguous across Boat VMs; use its qualified server name.`);
      return;
    }
    let route: ResolvedMcpRoute | undefined;
    if (explicit && explicit.exposedName !== explicit.nativeName) {
      if (explicit.hubProjectId !== projectId) {
        this.sendSignInFailure(ws, reqId, server, `${server} does not belong to that project's Boat VM.`);
        return;
      }
      route = explicit;
      candidates = candidates.filter((sb) => sb.sandboxId === explicit.sandboxId);
    } else {
      const withServer = candidates.filter((sb) => {
        const configs = this.effectiveConfigs(sb);
        return configs.has(server);
      });
      if (withServer.length > 0) candidates = withServer;
      if (candidates.length !== 1) {
        this.sendSignInFailure(ws, reqId, server, `${server} is ambiguous across Boat VMs for that project.`);
        return;
      }
      const sb = candidates[0];
      route = {
        exposedName: server,
        nativeName: server,
        sandboxId: sb.sandboxId,
        hubProjectId: sb.hubProjectId,
        vmProjectId: sb.vmProjectId,
        configFingerprint: this.configFingerprint(sb, server),
        transport: this.effectiveConfigs(sb).get(server)?.transport,
        summary: this.effectiveConfigs(sb).get(server)?.summary ?? "",
        entry: {},
        duplicateIdentity: "",
        live: false,
      };
    }
    const sandbox = this.deps.getSandbox(route.sandboxId);
    if (!sandbox || sandbox.parkedAt) {
      this.sendSignInFailure(ws, reqId, server, `The Boat VM for ${server} is not available.`);
      return;
    }
    let bridge: McpGatewayBridge;
    try {
      bridge = await this.prepareWakeableSandbox(sandbox, signal);
    } catch (err) {
      if (err instanceof GatewayAbortError) throw err;
      this.sendSignInFailure(ws, reqId, server, `The Boat VM for ${server} is not available.`);
      return;
    }
    const forward = {
      ...obj,
      server: route.nativeName,
      removingFrom: route.vmProjectId,
    };
    const exit = await bridge.callUnary("mcpGateway.signOut", forward, CALL_TIMEOUT_MS, signal);
    if (!signal.aborted) this.passOrSignInError(ws, reqId, exit, server, `Couldn't sign ${server} out.`);
  }

  private recordPendingSignIn(
    ws: RpcFrameTarget,
    bridge: McpGatewayBridge,
    nativeServer: string,
    authorizationUrl: string,
    kind: "provider" | "gateway",
    threadId?: string,
    requestedServer = nativeServer,
  ): void {
    const clientId = typeof ws.data?.clientId === "string" ? ws.data.clientId : "";
    for (const [key, attempt] of this.pendingSignIns) {
      if (
        attempt.ws === ws &&
        attempt.sandboxId === bridge.sandbox.sandboxId &&
        attempt.nativeServer === nativeServer &&
        attempt.kind === kind &&
        (kind === "gateway" || attempt.threadId === threadId)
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
      threadId,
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
    threadId?: string,
    requestedServer = nativeServer,
  ): boolean {
    const clientId = typeof ws.data?.clientId === "string" ? ws.data.clientId : "";
    const candidates = [...this.pendingSignIns.entries()].filter(
      ([, attempt]) =>
        attempt.kind === kind &&
        attempt.ws === ws &&
        attempt.clientId === clientId &&
        attempt.sandboxId === bridge.sandbox.sandboxId &&
        attempt.nativeServer === nativeServer &&
        (attempt.requestedServer === requestedServer || requestedServer === attempt.nativeServer) &&
        (kind === "gateway" || attempt.threadId === threadId),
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
   * Rewrites qualified MCP aliases in a settings patch back to the native server name of their
   * owning VM. A `storedAs.server` reference is translated only when it points at the same VM;
   * a cross-VM reference is removed rather than making one VM copy another VM's secret slot.
   */
  private resolveQualifiedAlias(name: string, snapshot: RouteSnapshot): { nativeName: string; sandboxId: string } | undefined {
    const route = snapshot.routes.get(name);
    if (route && route.exposedName !== route.nativeName) return { nativeName: route.nativeName, sandboxId: route.sandboxId };
    if (route) return undefined;
    const remembered = this.rememberedQualifiedAliases.get(name);
    if (remembered) return remembered;

    // Raw aliases embed their sandbox id. Resolve those even after a collision disappeared, without
    // treating every legitimate server name containing `--` as an alias.
    for (const sandbox of [...this.nonDestroyedSandboxes()].sort((a, b) => b.sandboxId.length - a.sandboxId.length)) {
      const suffix = `--${sandbox.sandboxId}`;
      if (!name.endsWith(suffix) || name.length <= suffix.length) continue;
      const nativeName = name.slice(0, -suffix.length);
      if (qualifiedMcpServerAlias(nativeName, sandbox.sandboxId) === name) return { nativeName, sandboxId: sandbox.sandboxId };
    }
    // Invalid or overflowing raw aliases are hashes; recompute collision-zero aliases for configured servers.
    for (const sandbox of this.nonDestroyedSandboxes()) {
      for (const config of this.effectiveConfigs(sandbox).values()) {
        if (qualifiedMcpServerAlias(config.name, sandbox.sandboxId) === name) return { nativeName: config.name, sandboxId: sandbox.sandboxId };
      }
    }
    return undefined;
  }

  translateSettingsUpdateAliases(input: SettingsUpdateInput): SettingsUpdateInput {
    const snapshot = this.buildRouteSnapshot();
    let changed = false;
    const patch: Obj = { ...input.patch };

    const rewriteStoredAsInServer = (server: unknown, ownerSandboxId: string): unknown => {
      if (!isObject(server) || !isObject(server.transport)) return server;
      let serverChanged = false;
      const rewriteVariable = (variable: unknown): unknown => {
        if (!isObject(variable) || !isObject(variable.storedAs) || typeof variable.storedAs.server !== "string") return variable;
        const ref = variable.storedAs.server;
        const target = this.resolveQualifiedAlias(ref, snapshot);
        if (!target) return variable;
        serverChanged = true;
        if (target.sandboxId !== ownerSandboxId) {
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
      const out: Obj = {};
      for (const [name, server] of Object.entries(rawMap)) {
        const qualified = this.resolveQualifiedAlias(name, snapshot);
        const nativeName = qualified?.nativeName ?? name;
        const rewritten = qualified ? rewriteStoredAsInServer(server, qualified.sandboxId) : server;
        if (qualified || rewritten !== server) mapChanged = true;
        out[nativeName] = rewritten;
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

function rewriteProjectIdValue(value: unknown, fromId: string, toId: string): unknown {
  if (!fromId || !toId || fromId === toId) return value;
  if (typeof value === "string") return value === fromId ? toId : value;
  if (Array.isArray(value)) return value.map((item) => rewriteProjectIdValue(item, fromId, toId));
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteProjectIdValue(item, fromId, toId)]));
  }
  return value;
}

export const DEVIN_AUTH_PENDING_BOUND_MS = 15 * 60_000;

export interface DevinAuthUrlParts {
  url: string;
  redirectUri: string;
  state: string;
}

export interface PendingDevinAuth extends DevinAuthUrlParts {
  sandboxId: string;
  reportedAtMs: number;
  instanceId: string;
  flowId: string;
  callbackDelivered?: boolean;
  callbackDeliveryInFlight?: boolean;
}

interface ObservedAuthFlow {
  sandboxId: string;
  instanceId: string;
  flowId: string;
  state: Record<string, unknown>;
  seenAtMs: number;
}

function single(values: string[]): string | null {
  return values.length === 1 && values[0] ? values[0] : null;
}

function parseLoopbackRedirect(raw: string): URL | null {
  let redirect: URL;
  try {
    redirect = new URL(raw);
  } catch {
    return null;
  }
  if (
    redirect.protocol !== "http:" ||
    (redirect.hostname !== "127.0.0.1" && redirect.hostname !== "localhost") ||
    redirect.username !== "" ||
    redirect.password !== "" ||
    redirect.hash !== "" ||
    !redirect.pathname.startsWith("/")
  ) {
    return null;
  }
  return redirect;
}

export function parseDevinAuthorizationUrl(raw: unknown): DevinAuthUrlParts | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 16_384) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "app.devin.ai" ||
    url.port !== "" ||
    url.pathname !== "/auth/cli/continue" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  const redirectUri = single(url.searchParams.getAll("redirect_uri"));
  const state = single(url.searchParams.getAll("state"));
  const challenge = single(url.searchParams.getAll("code_challenge"));
  const marker = single(url.searchParams.getAll("cli_pkce_marker"));
  if (!redirectUri || !state || !challenge || !marker || url.searchParams.get("code_challenge_method") !== "S256") return null;
  if (!parseLoopbackRedirect(redirectUri)) return null;
  return { url: url.href, redirectUri, state };
}

export function validateDevinCallbackUrl(
  pending: DevinAuthUrlParts,
  callbackUrl: unknown,
): { ok: true; url: URL } | { ok: false; detail: string } {
  const invalid = (detail: string) => ({ ok: false as const, detail });
  if (typeof callbackUrl !== "string" || callbackUrl.length === 0) {
    return invalid("Paste the complete redirect URL from the Devin sign-in page.");
  }
  if (callbackUrl.length > 16_384) return invalid("The sign-in response URL is too long.");
  let callback: URL;
  try {
    callback = new URL(callbackUrl);
  } catch {
    return invalid("Paste the complete redirect URL from the Devin sign-in page.");
  }
  const expected = parseLoopbackRedirect(pending.redirectUri);
  if (!expected) return invalid("The current Devin sign-in cannot accept a redirect URL.");
  if (
    callback.protocol !== "http:" ||
    (callback.hostname !== "127.0.0.1" && callback.hostname !== "localhost") ||
    callback.port !== expected.port ||
    callback.pathname !== expected.pathname ||
    callback.username !== "" ||
    callback.password !== "" ||
    callback.hash !== ""
  ) {
    return invalid("This redirect URL does not belong to the current sign-in.");
  }
  const states = callback.searchParams.getAll("state");
  if (states.length !== 1 || states[0] !== pending.state) {
    return invalid("This redirect URL does not belong to the current sign-in.");
  }
  const codes = callback.searchParams.getAll("code");
  const errors = callback.searchParams.getAll("error");
  // Devin's listener answers an error callback and keeps waiting, so delivering one would use up
  // the flow's single delivery and block the real sign-in that follows
  if (errors.length > 0) {
    return invalid("The Devin sign-in page returned an error. Sign in again in the browser, then paste the new URL.");
  }
  if (codes.length !== 1 || !codes[0]) {
    return invalid("The redirect URL must contain one Devin sign-in response.");
  }
  return { ok: true, url: callback };
}

export function devinAuthHoldActive(reportedAtMs: number, nowMs: number, boundMs = DEVIN_AUTH_PENDING_BOUND_MS): boolean {
  const age = nowMs - reportedAtMs;
  return age >= 0 && age <= boundMs;
}

/** Node fragment run inside the VM: any HTTP answer means the loopback listener received the callback. */
export function devinCallbackDeliveryNodeScript(): string {
  return (
    'const fs=require("fs"),http=require("http");' +
    'let u;try{u=new URL(fs.readFileSync(process.env.CALLBACK_FILE,"utf8").trim())}catch{process.exit(2)}' +
    'if(u.protocol!=="http:"||(u.hostname!=="127.0.0.1"&&u.hostname!=="localhost"))process.exit(2);' +
    'const req=http.request({hostname:u.hostname==="localhost"?"127.0.0.1":u.hostname,port:Number(u.port||80),path:u.pathname+u.search,method:"GET",agent:false,timeout:8000},(res)=>{res.destroy();process.exit(0)});' +
    'req.on("timeout",()=>{req.destroy();process.exit(4)});req.on("error",()=>process.exit(4));req.end();'
  );
}

const ACTIVE_PHASES = new Set(["starting", "waiting"]);
const TERMINAL_PHASES = new Set(["succeeded", "failed", "cancelled"]);

function authFlowParts(value: unknown): { instanceId: string; flowId: string; phase: string } | null {
  if (!value || typeof value !== "object") return null;
  const state = value as Record<string, unknown>;
  const { instanceId, flowId, phase } = state;
  return typeof instanceId === "string" && typeof flowId === "string" && flowId && typeof phase === "string"
    ? { instanceId, flowId, phase }
    : null;
}

function bareActiveState(state: Record<string, unknown>): boolean {
  const phase = typeof state.phase === "string" ? state.phase : "";
  return (
    ACTIVE_PHASES.has(phase) &&
    (state.authorizationUrl === null || state.authorizationUrl === undefined) &&
    (state.interaction === null || state.interaction === undefined)
  );
}

/** Default T3 instance id for Devin's ACP Registry agent; production passes the settings-aware test. */
const defaultIsDevinInstance = (instanceId: string) => instanceId === "acpRegistry_devin";

export class DevinAuthCallbackBook {
  private readonly bySandbox = new Map<string, PendingDevinAuth>();
  /** Latest active auth flow of each `${sandboxId}\0${instanceId}`; the original state, before rewriting. */
  private readonly activeFlows = new Map<string, ObservedAuthFlow>();

  constructor(private readonly isDevinInstance: (instanceId: string) => boolean = defaultIsDevinInstance) {}

  private flowKey(sandboxId: string, instanceId: string): string {
    return `${sandboxId}\0${instanceId}`;
  }

  /** Feeds one `provider.auth.subscribe` value. Returns the pending report a terminal state just closed. */
  observeAuthState(sandboxId: string, value: unknown, nowMs: number): void {
    const parts = authFlowParts(value);
    if (!parts) return;
    const key = this.flowKey(sandboxId, parts.instanceId);
    if (TERMINAL_PHASES.has(parts.phase)) {
      this.activeFlows.delete(key);
      const pending = this.bySandbox.get(sandboxId);
      if (pending?.instanceId === parts.instanceId && pending.flowId === parts.flowId) this.bySandbox.delete(sandboxId);
      return;
    }
    if (!ACTIVE_PHASES.has(parts.phase)) return;
    this.activeFlows.set(key, {
      sandboxId,
      instanceId: parts.instanceId,
      flowId: parts.flowId,
      state: { ...(value as Record<string, unknown>) },
      seenAtMs: nowMs,
    });
  }

  private activeDevinFlow(sandboxId: string): ObservedAuthFlow | undefined {
    let best: ObservedAuthFlow | undefined;
    for (const flow of this.activeFlows.values()) {
      if (flow.sandboxId !== sandboxId || !this.isDevinInstance(flow.instanceId) || !bareActiveState(flow.state)) continue;
      if (!best || flow.seenAtMs >= best.seenAtMs) best = flow;
    }
    return best;
  }

  /** A report is accepted only bound to the bare Devin flow active on that VM when it arrived. */
  report(sandboxId: string, parts: DevinAuthUrlParts, nowMs: number): PendingDevinAuth | undefined {
    const flow = this.activeDevinFlow(sandboxId);
    if (!flow) return undefined;
    const pending: PendingDevinAuth = { ...parts, sandboxId, reportedAtMs: nowMs, instanceId: flow.instanceId, flowId: flow.flowId };
    this.bySandbox.set(sandboxId, pending);
    return pending;
  }

  private live(pending: PendingDevinAuth, nowMs: number): boolean {
    if (devinAuthHoldActive(pending.reportedAtMs, nowMs)) return true;
    this.bySandbox.delete(pending.sandboxId);
    return false;
  }

  rewriteAuthState(sandboxId: string, value: unknown, nowMs: number): unknown {
    this.observeAuthState(sandboxId, value, nowMs);
    const pending = this.bySandbox.get(sandboxId);
    if (!pending || !this.live(pending, nowMs) || !value || typeof value !== "object") return value;
    const state = value as Record<string, unknown>;
    const parts = authFlowParts(value);
    if (!parts || pending.instanceId !== parts.instanceId || pending.flowId !== parts.flowId) return value;
    if (!bareActiveState(state)) return value;
    return { ...state, authorizationUrl: pending.url };
  }

  /** The last bare state of a bound flow, with its captured link, for pushing to an already-open panel. */
  rewrittenBoundState(pending: PendingDevinAuth, nowMs: number): Record<string, unknown> | undefined {
    if (!this.live(pending, nowMs)) return undefined;
    const flow = this.activeFlows.get(this.flowKey(pending.sandboxId, pending.instanceId));
    if (!flow || flow.flowId !== pending.flowId || !bareActiveState(flow.state)) return undefined;
    return { ...flow.state, authorizationUrl: pending.url };
  }

  pendingFor(instanceId: string, flowId: string, nowMs: number): PendingDevinAuth | undefined {
    for (const pending of this.bySandbox.values()) {
      if (pending.instanceId === instanceId && pending.flowId === flowId && this.live(pending, nowMs)) return pending;
    }
    return undefined;
  }

  /** Synchronously claims the one in-flight delivery; false means one was delivered or is already running. */
  beginCallbackDelivery(pending: PendingDevinAuth): boolean {
    if (pending.callbackDelivered || pending.callbackDeliveryInFlight) return false;
    pending.callbackDeliveryInFlight = true;
    return true;
  }

  finishCallbackDelivery(pending: PendingDevinAuth, delivered: boolean): void {
    pending.callbackDeliveryInFlight = false;
    if (delivered) pending.callbackDelivered = true;
  }

  holdUntilMs(sandboxId: string, nowMs: number): number | undefined {
    const pending = this.bySandbox.get(sandboxId);
    if (!pending || !this.live(pending, nowMs)) return undefined;
    return pending.reportedAtMs + DEVIN_AUTH_PENDING_BOUND_MS;
  }

  holdsSandbox(sandboxId: string, nowMs: number): boolean {
    return this.holdUntilMs(sandboxId, nowMs) !== undefined;
  }

  clearFlow(instanceId: string, flowId: string): void {
    for (const [sandboxId, pending] of this.bySandbox) {
      if (pending.instanceId === instanceId && pending.flowId === flowId) this.bySandbox.delete(sandboxId);
    }
  }

  clearSandbox(sandboxId: string): void {
    this.bySandbox.delete(sandboxId);
    for (const key of [...this.activeFlows.keys()]) {
      if (key.startsWith(`${sandboxId}\0`)) this.activeFlows.delete(key);
    }
  }
}

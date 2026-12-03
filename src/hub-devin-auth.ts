export const DEVIN_AUTH_PENDING_BOUND_MS = 15 * 60_000;

export interface DevinAuthUrlParts {
  url: string;
  redirectUri: string;
  state: string;
}

export interface PendingDevinAuth extends DevinAuthUrlParts {
  sandboxId: string;
  reportedAtMs: number;
  instanceId?: string;
  flowId?: string;
  callbackDelivered?: boolean;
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
  return { url: raw, redirectUri, state };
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
  if (!((codes.length === 1 && Boolean(codes[0]) && errors.length === 0) || (errors.length === 1 && Boolean(errors[0]) && codes.length === 0))) {
    return invalid("The redirect URL must contain one Devin sign-in response.");
  }
  return { ok: true, url: callback };
}

export function devinAuthHoldActive(reportedAtMs: number, nowMs: number, boundMs = DEVIN_AUTH_PENDING_BOUND_MS): boolean {
  const age = nowMs - reportedAtMs;
  return age >= 0 && age <= boundMs;
}

const ACTIVE_PHASES = new Set(["starting", "waiting"]);
const TERMINAL_PHASES = new Set(["succeeded", "failed", "cancelled"]);

export class DevinAuthCallbackBook {
  private readonly bySandbox = new Map<string, PendingDevinAuth>();

  report(sandboxId: string, parts: DevinAuthUrlParts, nowMs: number): PendingDevinAuth {
    const pending: PendingDevinAuth = { ...parts, sandboxId, reportedAtMs: nowMs };
    this.bySandbox.set(sandboxId, pending);
    return pending;
  }

  private live(pending: PendingDevinAuth, nowMs: number): boolean {
    if (devinAuthHoldActive(pending.reportedAtMs, nowMs)) return true;
    this.bySandbox.delete(pending.sandboxId);
    return false;
  }

  rewriteAuthState(sandboxId: string, value: unknown, nowMs: number): unknown {
    const pending = this.bySandbox.get(sandboxId);
    if (!pending || !this.live(pending, nowMs) || !value || typeof value !== "object") return value;
    const state = value as Record<string, unknown>;
    const phase = state.phase;
    const instanceId = typeof state.instanceId === "string" ? state.instanceId : null;
    const flowId = typeof state.flowId === "string" ? state.flowId : null;
    if (
      typeof phase === "string" &&
      TERMINAL_PHASES.has(phase) &&
      pending.instanceId !== undefined &&
      pending.flowId !== undefined &&
      pending.instanceId === instanceId &&
      pending.flowId === flowId
    ) {
      this.bySandbox.delete(sandboxId);
      return value;
    }
    if (typeof phase !== "string" || !ACTIVE_PHASES.has(phase) || !instanceId || !flowId) return value;
    if (state.authorizationUrl !== null && state.authorizationUrl !== undefined) return value;
    if (state.interaction !== null && state.interaction !== undefined) return value;
    if ((pending.instanceId && pending.instanceId !== instanceId) || (pending.flowId && pending.flowId !== flowId)) return value;
    pending.instanceId = instanceId;
    pending.flowId = flowId;
    return { ...state, authorizationUrl: pending.url };
  }

  pendingFor(instanceId: string, flowId: string, nowMs: number): PendingDevinAuth | undefined {
    for (const pending of this.bySandbox.values()) {
      if (pending.instanceId === instanceId && pending.flowId === flowId && this.live(pending, nowMs)) return pending;
    }
    return undefined;
  }

  markCallbackDelivered(pending: PendingDevinAuth): void {
    pending.callbackDelivered = true;
  }

  holdsSandbox(sandboxId: string, nowMs: number): boolean {
    const pending = this.bySandbox.get(sandboxId);
    return pending !== undefined && this.live(pending, nowMs);
  }

  clearFlow(instanceId: string, flowId: string): void {
    for (const [sandboxId, pending] of this.bySandbox) {
      if (pending.instanceId === instanceId && pending.flowId === flowId) this.bySandbox.delete(sandboxId);
    }
  }

  clearSandbox(sandboxId: string): void {
    this.bySandbox.delete(sandboxId);
  }
}

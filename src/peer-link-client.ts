import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { randomToken, type AuthMcpClientAccess } from "./auth.ts";
import { MCP_PEER_LINK_SOFTWARE_ID } from "./hub-mcp-oauth.ts";

/**
 * The linking side of a T3 peer link, as T3 Code's own `PeerLinks` does it: which addresses it may go
 * to, asking one who it is, and signing in with a pairing code. Nothing here stores anything.
 */

/** T3's `PeerLinkError` reasons this side gives. */
export type PeerLinkFailureReason =
  | "unreachable"
  | "not_a_t3_environment"
  | "incompatible"
  | "self"
  | "pairing_rejected"
  | "expired"
  | "unknown_link"
  | "storage"
  | "disabled";

/** Its message is shown to the person linking: it never quotes a code, a token or a response body. */
export class PeerLinkFailure extends Error {
  constructor(
    readonly reason: PeerLinkFailureReason,
    message: string,
    /** The environment that answered where another was expected. */
    readonly answeredAs?: string,
  ) {
    super(message);
    this.name = "PeerLinkFailure";
  }
}

/** `/.well-known/t3/environment`, with the fields this side relies on checked. */
export interface PeerDescriptor extends Record<string, unknown> {
  environmentId: string;
  label: string;
  capabilities: Record<string, unknown>;
}

export interface PeerAddressPolicy {
  /** `hub.sharedPeerLinks.allowLoopback`. */
  allowLoopback: boolean;
}

export type HostLookup = (hostname: string) => Promise<string[]>;

const REDIRECT_URI = "http://127.0.0.1/t3code-peer-link";
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_RETRY_MS = 1_000;
const SIGN_IN_TIMEOUT_MS = 20_000;
const ANSWER_MAX_BYTES = 512 * 1024;
const LABEL_MAX = 200;
/** An id from another machine ends up in records, keys and logs. T3's own are UUIDs. */
const ENVIRONMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// ── Addresses ───────────────────────────────────────────────────────────────────────────────────

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/** Never a T3: this host, link-local (cloud metadata services), multicast and reserved ranges. */
const FORBIDDEN = new BlockList();
FORBIDDEN.addSubnet("0.0.0.0", 8, "ipv4");
FORBIDDEN.addSubnet("169.254.0.0", 16, "ipv4");
FORBIDDEN.addSubnet("224.0.0.0", 3, "ipv4");
FORBIDDEN.addAddress("::", "ipv6");
FORBIDDEN.addSubnet("fe80::", 10, "ipv6");
FORBIDDEN.addSubnet("ff00::", 8, "ipv6");
FORBIDDEN.addAddress("fd00:ec2::254", "ipv6");

const LAN = new BlockList();
LAN.addSubnet("10.0.0.0", 8, "ipv4");
LAN.addSubnet("172.16.0.0", 12, "ipv4");
LAN.addSubnet("192.168.0.0", 16, "ipv4");

const TAILNET = new BlockList();
TAILNET.addSubnet("100.64.0.0", 10, "ipv4");
TAILNET.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

/** An IPv6 address that only wraps an IPv4 one (mapped, NAT64) is judged as that IPv4 one. */
function unwrapIp(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const match = /^(?:::ffff:|64:ff9b::)(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i.exec(ip);
  if (!match) return ip;
  if (match[3]) return match[3];
  const high = Number.parseInt(match[1]!, 16);
  const low = Number.parseInt(match[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function inList(list: BlockList, ip: string): boolean {
  return list.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

const isLoopbackName = (host: string) => host === "localhost" || host.endsWith(".localhost");
const isLoopbackHost = (host: string) => isLoopbackName(host) || (isIP(host) !== 0 && inList(LOOPBACK, unwrapIp(host)));
const isTailnetHost = (host: string) => host.endsWith(".ts.net") || (isIP(host) !== 0 && inList(TAILNET, unwrapIp(host)));

/** Plain http to a place where others could read it on the way (T3's `sendsInClear`; LAN addresses count). */
export function sendsInClear(origin: string): boolean {
  const url = new URL(origin);
  const host = hostOf(url);
  return url.protocol === "http:" && !isLoopbackHost(host) && !isTailnetHost(host);
}

/**
 * The origin of an address someone typed, or a refusal. T3's rules (https anywhere; plain http only to a
 * tailnet, a LAN address or loopback) plus Sentinel's own: this host's loopback holds its control API, so
 * it takes `allowLoopback`, and link-local addresses are never a T3.
 */
export function peerOrigin(raw: string, policy: PeerAddressPolicy): string {
  const url = URL.parse(raw.trim());
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new PeerLinkFailure("unreachable", "That address is not an http or https address.");
  }
  const host = hostOf(url);
  if (isIP(host) !== 0) assertAllowedIp(unwrapIp(host), url.origin, policy);
  if (isLoopbackHost(host) && !policy.allowLoopback) throw loopbackRefusal(url.origin);
  if (sendsInClear(url.origin) && !(isIP(host) !== 0 && inList(LAN, unwrapIp(host)))) {
    throw new PeerLinkFailure(
      "unreachable",
      `${url.origin} is plain http to an address outside the private LAN ranges (10.x, 172.16-31.x, 192.168.x), so the link's credentials could travel unencrypted across networks you don't control. Use its https address, its Tailscale name (.ts.net), or its address on your LAN.`,
    );
  }
  return url.origin;
}

function loopbackRefusal(origin: string): PeerLinkFailure {
  return new PeerLinkFailure(
    "unreachable",
    `${origin} is the machine Sentinel runs on. Use the other environment's own address, or set hub.sharedPeerLinks.allowLoopback to link a T3 that runs there.`,
  );
}

function assertAllowedIp(ip: string, origin: string, policy: PeerAddressPolicy): void {
  if (inList(LOOPBACK, ip) && !policy.allowLoopback) throw loopbackRefusal(origin);
  if (inList(FORBIDDEN, ip)) throw new PeerLinkFailure("unreachable", `${origin} is not an address a T3 Code environment can be at.`);
}

const systemLookup: HostLookup = async (hostname) => (await dnsLookup(hostname, { all: true })).map((a) => a.address);

// ── Requests ────────────────────────────────────────────────────────────────────────────────────

export interface PeerLinkClientOptions {
  policy(): PeerAddressPolicy;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  lookup?: HostLookup;
}

export class PeerLinkClient {
  /** Waits between two probes of one address. */
  probeRetryMs = PROBE_RETRY_MS;

  constructor(private readonly opts: PeerLinkClientOptions) {}

  /**
   * One request to a peer. The name is resolved first, and refused when it points at this host or a
   * link-local address. (A name re-pointed between that and the connection still has to present a valid
   * certificate for itself: plain http is only for addresses and tailnet names.) Never follows a redirect.
   */
  async send(origin: string, path: string, init: RequestInit): Promise<Response> {
    const policy = this.opts.policy();
    const host = hostOf(new URL(peerOrigin(origin, policy)));
    if (isIP(host) === 0 && !isLoopbackName(host)) {
      const addresses = await (this.opts.lookup ?? systemLookup)(host);
      for (const address of addresses) assertAllowedIp(unwrapIp(address), origin, policy);
      if (origin.startsWith("http:") && !addresses.every((a) => inList(TAILNET, unwrapIp(a)))) {
        throw new PeerLinkFailure("unreachable", `${origin} does not resolve to a tailnet address.`);
      }
    }
    const res = await (this.opts.fetch ?? fetch)(`${origin}${path}`, { ...init, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new PeerLinkFailure("not_a_t3_environment", `${origin} answered with a redirect instead of T3 Code. Use the address it leads to.`);
    }
    return res;
  }

  /** Who answers at an origin. */
  async describe(origin: string, signal?: AbortSignal): Promise<PeerDescriptor> {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.send(origin, "/.well-known/t3/environment", {
          headers: { accept: "application/json" },
          signal: withTimeout(signal, PROBE_TIMEOUT_MS - (Date.now() - started)),
        });
        return parseDescriptor(origin, res.status, await readJson(res));
      } catch (err) {
        if (err instanceof PeerLinkFailure) throw err;
        const code = connectionCode(err);
        const certificate = code !== undefined && /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|HOSTNAME_MISMATCH/.test(code);
        if (attempt === 0 && !certificate && !signal?.aborted && !isTimeout(err)) {
          await new Promise((resolve) => setTimeout(resolve, this.probeRetryMs));
          continue;
        }
        if (certificate) throw new PeerLinkFailure("unreachable", `${origin} presented a certificate this machine rejected (${code}).`);
        if (isTimeout(err)) throw new PeerLinkFailure("unreachable", `${origin} did not answer within ${PROBE_TIMEOUT_MS / 1000} seconds.`);
        throw new PeerLinkFailure("unreachable", code ? `${origin} did not answer (${code}).` : `${origin} did not answer.`);
      }
    }
  }

  /** T3's `PeerLinks.signIn`: register, redeem the pairing code with PKCE, exchange it for the link's token. */
  async signIn(
    origin: string,
    opts: { pairingCode: string; access: AuthMcpClientAccess; clientName: string },
  ): Promise<{ token: string; expiresAt: string }> {
    const signal = AbortSignal.timeout(SIGN_IN_TIMEOUT_MS);
    const call = async (path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
      const form = body instanceof URLSearchParams;
      try {
        const res = await this.send(origin, path, {
          method: "POST",
          headers: { accept: "application/json", "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
          body: form ? body.toString() : JSON.stringify(body),
          signal,
        });
        const answer = await readJson(res);
        return { status: res.status, body: isRecord(answer) ? answer : {} };
      } catch (err) {
        if (err instanceof PeerLinkFailure) throw err;
        throw new PeerLinkFailure("unreachable", `${origin} stopped answering while linking.`);
      }
    };
    const incompatible = () =>
      new PeerLinkFailure("incompatible", `${origin} answered in a shape this version does not understand. Update both environments.`);

    const registered = await call("/oauth/mcp/register", {
      client_name: opts.clientName,
      redirect_uris: [REDIRECT_URI],
      software_id: MCP_PEER_LINK_SOFTWARE_ID,
    });
    if (registered.status === 400) {
      throw new PeerLinkFailure("pairing_rejected", `The peer refused to register this environment: ${reasonIn(registered.body)}`);
    }
    const clientId = registered.body.client_id;
    if (registered.status >= 300 || typeof clientId !== "string") throw incompatible();

    const verifier = randomToken(32);
    const state = randomToken(16);
    const resource = `${origin}/mcp`;
    const decided = await call("/oauth/mcp/decision", {
      authorization: {
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        state,
        resource,
      },
      decision: { _tag: "pairing-code", access: opts.access, code: opts.pairingCode },
    });
    if (decided.status === 400) throw new PeerLinkFailure("pairing_rejected", reasonIn(decided.body));
    if (decided.status === 429) throw new PeerLinkFailure("pairing_rejected", "The peer refused more attempts for now. Wait a few minutes, then try a new code.");
    const back = typeof decided.body.redirectTo === "string" ? URL.parse(decided.body.redirectTo) : null;
    if (decided.status >= 300 || !back) throw incompatible();
    const code = back.searchParams.get("code");
    if (!code || back.searchParams.get("state") !== state) {
      throw new PeerLinkFailure("pairing_rejected", "The peer did not approve the link. Check the pairing code and try again.");
    }

    const granted = await call(
      "/oauth/mcp/token",
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource,
      }),
    );
    if (granted.status === 400) throw new PeerLinkFailure("pairing_rejected", `The peer refused the sign-in: ${reasonIn(granted.body)}`);
    const { access_token: token, expires_in: expiresIn } = granted.body;
    // It goes into a header on every later request: anything but a plain token would be refused there
    if (granted.status >= 300 || typeof token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw incompatible();
    if (typeof expiresIn !== "number" || !(expiresIn > 0)) throw incompatible();
    return { token, expiresAt: new Date(Date.now() + Math.min(expiresIn, 10 * 365 * 86_400) * 1000).toISOString() };
  }

  /** Ends a link's session at the peer; false when it could not be told. */
  async revoke(origin: string, token: string): Promise<boolean> {
    try {
      const res = await this.send(origin, "/oauth/mcp/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
      return res.ok;
    } catch {
      return false;
    }
  }
}

/** Whether a peer holds agents that reach it over a link to their limits (T3 links to no other). */
export function keepsLinkLimits(descriptor: PeerDescriptor): boolean {
  return descriptor.capabilities.mcpModeLimitHeader === true && descriptor.capabilities.linkFence === true;
}

// ── Answers ─────────────────────────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseDescriptor(origin: string, status: number, body: unknown): PeerDescriptor {
  if (status !== 200 || !isRecord(body) || typeof body.environmentId !== "string" || !ENVIRONMENT_ID.test(body.environmentId)) {
    throw new PeerLinkFailure("not_a_t3_environment", `${origin} answered, but not as a T3 Code environment this version understands.`);
  }
  const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, LABEL_MAX) : body.environmentId;
  return { ...body, environmentId: body.environmentId, label, capabilities: isRecord(body.capabilities) ? body.capabilities : {} };
}

/** A JSON body of a bounded size; undefined when it is neither. */
export async function readJson(res: Response): Promise<unknown> {
  if (!res.body) return undefined;
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > ANSWER_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    parts.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return undefined;
  }
}

function reasonIn(body: Record<string, unknown>): string {
  const text = [body.message, body.error_description, body.error].find((v) => typeof v === "string" && v.trim());
  return typeof text === "string" ? text.trim().slice(0, 300) : "it gave no reason.";
}

export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, ms));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function isTimeout(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === "TimeoutError";
}

function connectionCode(err: unknown): string | undefined {
  for (let at = err as { code?: unknown; cause?: unknown } | null | undefined, depth = 0; at && depth < 6; depth++) {
    if (typeof at.code === "string") return at.code;
    at = at.cause as typeof at;
  }
  return undefined;
}

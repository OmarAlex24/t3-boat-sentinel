import { afterEach, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashToken } from "./auth.ts";
import { loadConfig, resolveEnvironmentConfigs, resolveHubSharedPeerLinks, type HubSharedPeerLinksConfig, type SentinelConfig } from "./config.ts";
import { HubSharedPeers, PeerTokenStore, SHARED_PEER_HEADER, SHARED_PEER_PORT_BASE, SHARED_PEER_SLOTS, sharedPeerVmKey } from "./hub-shared-peers.ts";
import { threadEvents } from "./hub-shared-peer-rpc.ts";
import type { TerminalRpcExit } from "./hub-terminals.ts";
import { HubServer } from "./hub.ts";
import { LifecycleManager } from "./lifecycle.ts";
import { PeerLinkClient, peerOrigin } from "./peer-link-client.ts";
import type { ExecResult, ExposedEndpoint, ResumeResult, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { AuthRateLimiter } from "./security.ts";
import { StateStore, type HubSandboxRecord } from "./state.ts";
import { loadWatchdogDeclarations } from "./testing/watchdog-script.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-hub-shared-peers-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const HUB_HOST = "hub.example.com";
const DAY_MS = 86_400_000;

function makeConfig(dir: string, sharedPeerLinks?: HubSharedPeerLinksConfig): SentinelConfig {
  return {
    domain: "example.com",
    controlHost: "ctrl.example.com",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir: dir,
    controlSecret: "ctrl-secret",
    t3: { version: "0.1.0", channel: "stable", autoUpdateOnWake: false },
    boat: { defaultSize: "default", baseSnapshot: "base-t3", sleepAfterSecs: 600, archiveGraceSecs: 20, deleteWhen: "archived", archiveAction: "delete", settleAction: "park", reaperIntervalSecs: 300, maxSleepingHours: 0, sandboxPrefix: "t3s-", injectFiles: [] },
    wakePolicy: "manual",
    slots: [],
    hub: { host: HUB_HOST, label: "Cloud", maxSandboxes: 5, ...(sharedPeerLinks ? { sharedPeerLinks } : {}) },
    projects: { app: { snapshot: "env-app", workdir: "/home/user/app", repo: "https://github.com/acme/app.git" } },
  };
}

class FakeProvider implements SandboxProvider {
  readonly name = "fake";
  readonly capabilities = new Set(["pause", "snapshots"] as const);
  readonly bootSecrets: Array<Record<string, unknown>> = [];
  async create(): Promise<string> {
    return "sb-new";
  }
  async info(id: string): Promise<SandboxInfo> {
    return { id, name: id, state: "running", stoppedAt: null };
  }
  async list(): Promise<SandboxInfo[]> {
    return [];
  }
  async delete(): Promise<void> {}
  async exposePort(): Promise<ExposedEndpoint> {
    return { url: "http://127.0.0.1:1" };
  }
  async exec(): Promise<ExecResult> {
    return { exitCode: 0, stdout: "", stderr: "" };
  }
  async execOk(_id: string, cmd: string): Promise<string> {
    return cmd.includes("provision-base.sh") ? JSON.stringify({ t3Version: "t3 v0.1.0" }) : "";
  }
  async upload(_id: string, from: string, to: string): Promise<void> {
    if (to.endsWith("boot-secrets.json")) this.bootSecrets.push(JSON.parse(readFileSync(from, "utf8")) as Record<string, unknown>);
  }
  async pause(): Promise<void> {}
  async resume(): Promise<ResumeResult> {
    return "resumed";
  }
  async saveSnapshot(): Promise<void> {}
  async listSnapshots(): Promise<string[]> {
    return ["base-t3", "env-app"];
  }
}

/** Someone's own computer: T3's link routes over real HTTP, with what each request carried. */
class FakePeer {
  environmentId = "0f1e2d3c-1111-4222-8333-444455556666";
  label = "Studio";
  capabilities: Record<string, unknown> = {
    mcpModeLimitHeader: true,
    linkFence: true,
    linkThreadStream: true,
    linkClientPairing: true,
    linkPairingForLink: true,
    peerLinkPairingCodes: true,
    threadImport: true,
    delegationClaims: true,
    captainClaims: true,
    repositoryIdentity: true,
  };
  codes = new Set(["CODE-1", "CODE-2", "CODE-3"]);
  tokens = new Set<string>();
  revoked: string[] = [];
  clientNames: string[] = [];
  seen: Array<{ path: string; method: string; headers: Record<string, string>; body: string }> = [];
  answerHeaders: () => Record<string, string> = () => ({});
  streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  aborted = 0;
  private server: ReturnType<typeof Bun.serve>;
  private issued = 0;

  constructor() {
    this.server = this.listen(0);
    cleanups.push(() => void this.server.stop(true));
  }

  private listen(port: number) {
    return Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 0, fetch: (req) => this.answer(req) });
  }
  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }
  async turnOff(): Promise<() => void> {
    const { port } = this.server;
    await this.server.stop(true);
    return () => void (this.server = this.listen(port!));
  }

  private async answer(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/.well-known/t3/environment") return Response.json({ environmentId: this.environmentId, label: this.label, serverVersion: "1", capabilities: this.capabilities });
    const body = await req.text();
    if (path === "/oauth/mcp/register") {
      this.clientNames.push(JSON.parse(body).client_name);
      return Response.json({ client_id: "client" }, { status: 201 });
    }
    if (path === "/oauth/mcp/decision") {
      const { authorization, decision } = JSON.parse(body);
      if (!this.codes.delete(decision.code)) return Response.json({ _tag: "AuthMcpApprovalError", message: "That pairing code is unknown, expired, or already used." }, { status: 400 });
      return Response.json({ redirectTo: `${authorization.redirect_uri}?code=${authorization.code_challenge}&state=${authorization.state}` });
    }
    const form = new URLSearchParams(body);
    if (path === "/oauth/mcp/token") {
      const verified = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === form.get("code");
      if (!verified) return Response.json({ error: "invalid_grant", error_description: "no" }, { status: 400 });
      const token = `peer-token-${++this.issued}`;
      this.tokens.add(token);
      return Response.json({ access_token: token, token_type: "Bearer", expires_in: 30 * 86_400, scope: "orchestration:read" });
    }
    if (path === "/oauth/mcp/revoke") {
      this.revoked.push(form.get("token") ?? "");
      this.tokens.delete(form.get("token") ?? "");
      return new Response(null, { status: 200 });
    }
    this.seen.push({ path: path + url.search, method: req.method, headers: Object.fromEntries(req.headers), body });
    if (!this.tokens.has((req.headers.get("authorization") ?? "").slice(7))) return Response.json({ error: "unauthorized" }, { status: 401 });
    const headers = { "mcp-session-id": "s1", "x-internal": "no", ...this.answerHeaders() };
    if (path === "/api/links/thread/stream") {
      let mine: ReadableStreamDefaultController<Uint8Array>;
      req.signal.addEventListener("abort", () => (this.aborted++, void this.streams.delete(mine)));
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          this.streams.add((mine = controller));
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ kind: "snapshot", projection: { id: url.searchParams.get("thread") } })}\n\n`));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", ...headers } });
    }
    if (path === "/api/peer-link/client-pairing") return Response.json({ credential: "DEVICE-CODE", expiresAt: "2030-01-01T00:00:00.000Z" });
    return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }], isError: false } }, { headers });
  }
}

/** A chat VM whose T3 links as the real one does: to an origin, under the id that answers there, once. */
class FakeVm {
  readonly calls: Array<{ tag: string; payload: Record<string, any> }> = [];
  /** The links its T3 holds, by environment id. */
  readonly links = new Map<string, { origin: string; token: string; label: string; access: string }>();
  forwarded: Array<{ tag: string; payload: any }> = [];
  open = true;
  failLinks = 0;

  constructor(
    public sandbox: HubSandboxRecord,
    private readonly reach: (req: Request) => Promise<Response>,
  ) {}

  isOpen(): boolean {
    return this.open;
  }
  async waitUntilOpen(): Promise<void> {}
  forwardToClient(_ws: unknown, _id: unknown, tag: string, payload: unknown): string {
    this.forwarded.push({ tag, payload });
    return "fwd";
  }
  openStream(): string {
    return "stream";
  }
  sendInterrupt(): void {}
  sendAck(): void {}
  stop(): void {
    this.open = false;
  }

  /** A request as this VM's forwarder passes it on. */
  request(slot: number, path: string, opts: { token?: string; body?: unknown; form?: Record<string, string>; method?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}): Request {
    const body = opts.form ? new URLSearchParams(opts.form) : opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    return new Request(`http://hub.test${path}`, {
      method: opts.method ?? (body === undefined ? "GET" : "POST"),
      headers: {
        host: HUB_HOST,
        [SHARED_PEER_HEADER]: `${slot}.${sharedPeerVmKey(this.sandbox.watchdogSecret)}.${this.sandbox.sandboxId}`,
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...opts.headers,
      },
      ...(body !== undefined ? { body } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  async callUnary(tag: string, payload: unknown): Promise<TerminalRpcExit> {
    const p = (payload ?? {}) as Record<string, any>;
    this.calls.push({ tag, payload: p });
    const refuse = (reason: string, message: string): TerminalRpcExit => ({ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "PeerLinkError", reason, message } }] });
    if (tag === "peerLinks.link") {
      if (this.failLinks-- > 0) return refuse("unreachable", "127.0.0.1 did not answer.");
      const origin = new URL(p.url).origin;
      const slot = Number(new URL(origin).port) - SHARED_PEER_PORT_BASE;
      const probe = await this.reach(this.request(slot, "/.well-known/t3/environment"));
      if (probe.status !== 200) return refuse("unreachable", "nobody there");
      const { environmentId, label } = (await probe.json()) as { environmentId: string; label: string };
      const held = this.links.get(environmentId);
      if (held && held.origin !== origin) return refuse("pairing_rejected", "already linked at another address");
      const token = await this.signIn(slot, origin, p.pairingCode, p.access);
      if (!token) return refuse("pairing_rejected", "refused");
      this.links.set(environmentId, { origin, token, label, access: p.access });
      return { _tag: "Success", value: { environmentId, label } };
    }
    if (tag === "peerLinks.unlink") return { _tag: "Success", value: { removed: this.links.delete(p.environmentId), endedThere: false } };
    if (tag === "peerLinks.list" || tag === "peerLinks.names") {
      return { _tag: "Success", value: { links: [...this.links].map(([environmentId, l]) => ({ environmentId, label: l.label, access: l.access, status: "reachable" })) } };
    }
    return { _tag: "Success", value: {} };
  }

  async signIn(slot: number, origin: string, code: string, access: string): Promise<string | null> {
    const redirect = "http://127.0.0.1/t3code-peer-link";
    const verifier = "v".repeat(64);
    const resource = `${origin}/mcp`;
    const register = await this.reach(this.request(slot, "/oauth/mcp/register", { body: { client_name: "T3 Code · Cloud", redirect_uris: [redirect], software_id: "t3code-peer-link" } }));
    if (!register.ok) return null;
    const { client_id } = (await register.json()) as { client_id: string };
    const authorization = { response_type: "code", client_id, redirect_uri: redirect, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s", resource };
    const decided = (await (await this.reach(this.request(slot, "/oauth/mcp/decision", { body: { authorization, decision: { _tag: "pairing-code", access, code } } }))).json()) as { redirectTo?: string };
    const granted = decided.redirectTo ? new URL(decided.redirectTo).searchParams.get("code") : null;
    if (!granted) return null;
    const res = await this.reach(this.request(slot, "/oauth/mcp/token", { form: { grant_type: "authorization_code", code: granted, redirect_uri: redirect, client_id, code_verifier: verifier, resource } }));
    return ((await res.json()) as { access_token?: string }).access_token ?? null;
  }
}

type Rpc = { handleRequest(ws: unknown, reqId: string, tag: string, payload: unknown, headers: unknown): Promise<void>; handleInterrupt(ws: object, key: string): boolean };
interface HubInternals {
  bridges: Map<string, FakeVm>;
  threadToSandbox: Map<string, string>;
  threadShells: Map<string, Record<string, unknown>>;
  sharedPeers: HubSharedPeers;
  attachBridge(sb: HubSandboxRecord): void;
  settingsReplayDone(sandboxId: string): Promise<void>;
  projectsWorkspace: { replayProjectMutation(): Promise<void> };
  handoffs: Rpc;
  peerLinks: Rpc;
  destroyingSandboxes: Set<string>;
  discoveredServersBySandbox: Map<string, { servers: unknown[] }>;
  handleDiscoveredServersChunk(sandboxId: string, values: unknown[]): void;
}

const ON: HubSharedPeerLinksConfig = { enabled: true, allowLoopback: true };

function makeHub(sharing: HubSharedPeerLinksConfig | undefined = ON, opts: { rateLimiter?: AuthRateLimiter; dir?: string; pairingOrigin?: string } = {}) {
  const cfg = makeConfig(opts.dir ?? tempDir(), sharing);
  const state = new StateStore(cfg.stateDir, cfg);
  const provider = new FakeProvider();
  const hub = new HubServer(cfg, state, provider, new LifecycleManager(cfg, state, provider), undefined, opts.rateLimiter, { pairingOrigin: opts.pairingOrigin });
  cleanups.push(() => hub.stop());
  const hubId = state.ensureHub("Cloud", ["app"]).environmentId;
  const internals = hub as unknown as HubInternals;
  const shared = internals.sharedPeers;
  shared.retryDelaysMs = [1, 1];
  const call = async (req: Request) => (await hub.handleHttp(req, { upgrade: () => false } as never))!;
  const vms = new Map<string, FakeVm>();
  internals.attachBridge = (sb) => {
    const before = vms.get(sb.sandboxId);
    const vm = new FakeVm(sb, call);
    for (const [id, link] of before?.links ?? []) vm.links.set(id, link);
    vms.set(sb.sandboxId, vm);
    internals.bridges.set(sb.sandboxId, vm);
  };
  internals.settingsReplayDone = async () => {};
  internals.projectsWorkspace.replayProjectMutation = async () => {};
  return { cfg, state, hub, provider, internals, shared, call, hubId, vms };
}
type Hub = ReturnType<typeof makeHub>;

function addVm(h: Hub, sandboxId: string, overrides: Partial<HubSandboxRecord> = {}): FakeVm {
  const now = new Date().toISOString();
  const threadIds = overrides.threadIds ?? [`thread-${sandboxId}`];
  h.state.setHubSandbox({
    sandboxId,
    project: "app",
    hubProjectId: h.state.getHub()!.projectIds.app!,
    vmProjectId: `vm-app-${sandboxId}`,
    snapshot: "env-app",
    size: "default",
    upstreamUrl: "http://vm.invalid",
    upstreamHeaders: null,
    upstreamToken: "vm-token",
    watchdogSecret: `watchdog-${sandboxId}`,
    llmToken: null,
    mcpToken: null,
    klavAgentName: null,
    threadIds,
    worktreePaths: [],
    phase: "running",
    createdAt: now,
    lastActiveAt: now,
    lastHeartbeatAt: now,
    sleepingSince: null,
    sleepReason: null,
    sharedPeers: h.shared.newRecord(),
    ...overrides,
  });
  for (const id of threadIds) {
    h.internals.threadToSandbox.set(id, sandboxId);
    h.internals.threadShells.set(id, { id, projectId: h.state.getHub()!.projectIds.app, title: `Chat ${id}`, status: "idle", runtimeMode: "full-access", interactionMode: "default" });
  }
  h.internals.attachBridge(h.state.getHubSandbox(sandboxId)!);
  return h.vms.get(sandboxId)!;
}

const settled = (h: Hub) => Promise.all([...h.vms.keys()].map((id) => h.shared.connect(id)));

/** A Hub linked to `peer`, with VMs `sb-1` and `sb-2` linked through it. */
async function linked(opts: { access?: string; rateLimiter?: AuthRateLimiter; dir?: string; pairingOrigin?: string } = {}) {
  const peer = new FakePeer();
  const h = makeHub(ON, opts);
  const one = addVm(h, "sb-1");
  const two = addVm(h, "sb-2");
  await h.shared.link({ url: peer.url, pairingCode: "CODE-1", access: (opts.access ?? "full-access") as "full-access" });
  await settled(h);
  return { ...h, peer, one, two, tokenOf: (vm: FakeVm) => vm.links.get(peer.environmentId)?.token ?? "" };
}

const toolCall = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
async function mcpStatus(h: Pick<Hub, "call">, vm: FakeVm, token: string): Promise<number> {
  const res = await h.call(vm.request(0, "/mcp", { token, body: toolCall("t3_project_list") }));
  await res.text();
  return res.status;
}

/** One RPC from the app; resolves with its exit, or right away with what to follow for a stream. */
function rpc(handler: Rpc, tag: string, payload: unknown, clientId = "device") {
  const chunks: any[] = [];
  let done!: (exit: any) => void;
  const exit = new Promise<any>((resolve) => (done = resolve));
  const take = (raw: string) => {
    for (const frame of [JSON.parse(raw)].flat()) {
      if (frame._tag === "Chunk") chunks.push(...frame.values);
      if (frame._tag === "Exit") done(frame.exit);
    }
  };
  const ws = { data: { clientId, localStreams: new Map(), upstreamRequests: new Map() }, readyState: 1, send: take, sendText: take };
  const handled = handler.handleRequest(ws, "1", tag, payload, []);
  return { ws, chunks, exit, handled };
}
const ok = async (handler: Rpc, tag: string, payload: unknown) => (await rpc(handler, tag, payload).exit).value;
const errorOf = async (handler: Rpc, tag: string, payload: unknown) => (await rpc(handler, tag, payload).exit).cause?.[0]?.error;
const until = async (what: () => unknown) => {
  for (let i = 0; i < 400 && !what(); i++) await Bun.sleep(5);
  expect(what()).toBeTruthy();
};

describe("hub.sharedPeerLinks config", () => {
  const load = (yaml: string) => {
    const path = join(tempDir(), "sentinel.yaml");
    writeFileSync(path, `domain: example.com\ncontrolSecret: control-secret-for-tests-only\nslots: []\nprojects:\n  app:\n    snapshot: env-app\n    workdir: /home/user/app\n${yaml}`);
    return loadConfig(path);
  };
  const single = (line: string) => load(`hub:\n  host: ${HUB_HOST}\n  label: Cloud\n${line}`);

  test("is off unless asked for; true or a block turn it on, never loopback by itself", () => {
    for (const cfg of [single(""), single("  sharedPeerLinks: false\n"), single("  sharedPeerLinks: { enabled: false, allowLoopback: true }\n")]) expect(resolveHubSharedPeerLinks(cfg)).toBeNull();
    for (const cfg of [single("  sharedPeerLinks: true\n"), single("  sharedPeerLinks: { enabled: true }\n"), single("  sharedPeerLinks: {}\n")]) expect(resolveHubSharedPeerLinks(cfg)).toEqual({ allowLoopback: false });
    expect(resolveHubSharedPeerLinks(single("  sharedPeerLinks: { allowLoopback: true }\n"))).toEqual({ allowLoopback: true });
  });

  test("refuses what it does not know instead of guessing", () => {
    for (const bad of ["yes please", "[1]", "{ enable: true }", "{ enabled: 'no' }", "{ allowLoopback: 1 }"]) expect(() => single(`  sharedPeerLinks: ${bad}\n`)).toThrow(/hub\.sharedPeerLinks/);
  });

  test("environments inherit it field by field, flat or under hub:, never both", () => {
    const envs = (one: string) =>
      load(`hub:\n  sharedPeerLinks: { enabled: true, allowLoopback: true }\nenvironments:\n  one:\n    default: true\n    host: one.example.com\n    provider: { type: boat }\n${one}  two:\n    host: two.example.com\n    provider: { type: boat }\n`);
    const resolved = (cfg: SentinelConfig) => [...resolveEnvironmentConfigs(cfg).values()].map((e) => resolveHubSharedPeerLinks(e.config));
    expect(resolved(envs("    sharedPeerLinks: false\n"))).toEqual([null, { allowLoopback: true }]);
    expect(resolved(envs("    hub: { sharedPeerLinks: { allowLoopback: false } }\n"))).toEqual([{ allowLoopback: false }, { allowLoopback: true }]);
    expect(() => envs("    sharedPeerLinks: true\n    hub: { sharedPeerLinks: true }\n")).toThrow(/not both/);
  });
});

describe("addresses the Hub may go to", () => {
  const strict = { allowLoopback: false };

  test("T3's rules, and never Sentinel's own host or a link-local address", () => {
    for (const [typed, origin] of [
      ["https://studio.example.com/any/path?x=1", "https://studio.example.com"],
      ["http://192.168.1.20:3773", "http://192.168.1.20:3773"],
      ["http://100.64.1.2:3773", "http://100.64.1.2:3773"],
      ["http://studio.tailnet.ts.net:3773", "http://studio.tailnet.ts.net:3773"],
    ] as const) expect(peerOrigin(typed, strict)).toBe(origin);
    for (const refused of [
      "file:///etc/passwd", "ftp://studio.example.com", "not an address", "http://studio.example.com", "http://203.0.113.5",
      "http://127.0.0.1:8787", "http://2130706433", "https://localhost", "https://localhost.", "https://api.localhost", "https://[::1]", "https://[::ffff:127.0.0.1]",
      "http://169.254.169.254", "https://169.254.169.254", "https://[fe80::1]", "https://[64:ff9b::a9fe:a9fe]", "http://0.0.0.0", "https://[::]",
    ]) expect(() => peerOrigin(refused, strict)).toThrow();
    expect(peerOrigin("http://127.0.0.1:3773", { allowLoopback: true })).toBe("http://127.0.0.1:3773");
    expect(() => peerOrigin("http://169.254.169.254", { allowLoopback: true })).toThrow();
  });

  test("a name that leads to one of them is refused before anything is sent, and no redirect is followed", async () => {
    const sent: string[] = [];
    const resolves: Record<string, string[]> = { "a.example.com": ["127.0.0.1"], "b.example.com": ["203.0.113.5", "169.254.169.254"], "c.ts.net": ["203.0.113.5"], "d.example.com": ["203.0.113.5"] };
    const client = new PeerLinkClient({
      policy: () => strict,
      lookup: async (host) => resolves[host]!,
      fetch: async (url) => (sent.push(url), new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } })),
    });
    for (const origin of ["https://a.example.com", "https://b.example.com", "http://c.ts.net"]) await expect(client.describe(origin)).rejects.toMatchObject({ reason: "unreachable" });
    expect(sent).toEqual([]);
    await expect(client.describe("https://d.example.com")).rejects.toMatchObject({ reason: "not_a_t3_environment" });
    expect(sent).toEqual(["https://d.example.com/.well-known/t3/environment"]);
  });
});

describe("linking an environment to the Hub", () => {
  test("signs in once under the Hub's name; the token is only in a file of its own", async () => {
    const h = await linked();
    expect(h.peer.clientNames).toEqual(["T3 Code · Cloud"]);
    const dir = join(h.cfg.stateDir, "peer-tokens");
    const [file, ...rest] = readdirSync(dir);
    expect(rest).toEqual([]);
    expect([statSync(dir).mode & 0o777, statSync(join(dir, file!)).mode & 0o777]).toEqual([0o700, 0o600]);
    expect(readFileSync(join(dir, file!), "utf8")).toBe("peer-token-1");
    expect(readFileSync(join(h.cfg.stateDir, "state.json"), "utf8")).not.toContain("peer-token-1");
    // Nor in anything a VM was ever sent
    expect(JSON.stringify([h.one.calls, h.two.calls, [...h.one.links], h.provider.bootSecrets])).not.toContain("peer-token");
  });

  test("the app's calls: made, listed once with its state, named, unlinked; only by who may manage links", async () => {
    const peer = new FakePeer();
    const h = makeHub();
    addVm(h, "sb-1");
    addVm(h, "sb-2");
    h.state.updateHub((hub) => hub.clients.push({ id: "reader", tokenHash: "x", label: "Reader", pairedAt: "", lastSyncedSandboxId: null, scopes: ["orchestration:read"] }));
    const payload = { url: `${peer.url}/pair`, pairingCode: "CODE-1", access: "full-access" };
    expect((await rpc(h.internals.peerLinks, "peerLinks.link", payload, "reader").exit).cause[0].error).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
    expect(await ok(h.internals.peerLinks, "peerLinks.link", payload)).toEqual({
      environmentId: peer.environmentId, label: "Studio", urls: [peer.url], access: "full-access", linkedAt: expect.any(String), expiresAt: expect.any(String), lastReachedAt: expect.any(String), lastError: null,
    });
    await settled(h);
    expect((await ok(h.internals.peerLinks, "peerLinks.list", {})).links).toMatchObject([{ environmentId: peer.environmentId, status: "reachable" }]);
    expect(await ok(h.internals.peerLinks, "peerLinks.names", {})).toEqual({ links: [{ environmentId: peer.environmentId, label: "Studio" }] });
    expect(h.state.getHub()!.peerOwners).toBeUndefined();
    expect(await ok(h.internals.peerLinks, "peerLinks.unlink", { environmentId: peer.environmentId })).toEqual({ removed: true, endedThere: true });
    expect(await ok(h.internals.peerLinks, "peerLinks.list", {})).toEqual({ links: [] });
  });

  test("says why a link could not be made, as T3 does, and keeps nothing of it", async () => {
    const peer = new FakePeer();
    const h = makeHub();
    const link = (payload: Record<string, unknown>) => errorOf(h.internals.peerLinks, "peerLinks.link", { url: peer.url, pairingCode: "CODE-1", access: "full-access", ...payload });
    expect(await link({ pairingCode: "WRONG" })).toMatchObject({ _tag: "PeerLinkError", reason: "pairing_rejected", message: expect.stringContaining("already used") });
    expect(await link({ url: "file:///etc/passwd" })).toMatchObject({ reason: "unreachable" });
    expect(await link({ access: "everything" })).toMatchObject({ reason: "pairing_rejected" });
    expect(await link({ expectedEnvironmentId: "another", expectedLabel: "Laptop" })).toMatchObject({ reason: "unreachable", answeredAs: "Studio" });
    peer.capabilities = { mcpModeLimitHeader: true };
    expect(await link({})).toMatchObject({ reason: "incompatible" });
    peer.capabilities = { mcpModeLimitHeader: true, linkFence: true };
    peer.environmentId = h.hubId;
    expect(await link({})).toMatchObject({ reason: "self" });
    peer.environmentId = "../../state";
    expect(await link({})).toMatchObject({ reason: "not_a_t3_environment" });
    expect(h.state.getHub()!.sharedPeers).toBeUndefined();
    expect(peer.tokens.size).toBe(0);
    expect(peer.codes.has("CODE-1")).toBe(true);
  });

  test("linking again replaces the session: the old one is ended there, lower access counts for every VM", async () => {
    const h = await linked();
    const before = h.tokenOf(h.one);
    await h.shared.link({ url: h.peer.url, pairingCode: "CODE-2", access: "read-only" });
    await settled(h);
    expect(h.peer.revoked).toEqual(["peer-token-1"]);
    expect([...h.peer.tokens]).toEqual(["peer-token-2"]);
    expect(h.state.getHub()!.sharedPeers).toHaveLength(1);
    expect(h.one.links.get(h.peer.environmentId)).toMatchObject({ access: "read-only" });
    expect(h.tokenOf(h.one)).not.toBe(before);
    expect(await mcpStatus(h, h.one, h.tokenOf(h.one))).toBe(200);
  });

  test("each takes a port; over the limit is refused, and a freed one is used again", async () => {
    const h = makeHub();
    const peers = Array.from({ length: SHARED_PEER_SLOTS + 1 }, (_, i) => Object.assign(new FakePeer(), { environmentId: `peer-${i}` }));
    for (const peer of peers.slice(0, -1)) await h.shared.link({ url: peer.url, pairingCode: "CODE-1", access: "full-access" });
    const last = { url: peers.at(-1)!.url, pairingCode: "CODE-1", access: "full-access" as const };
    await expect(h.shared.link(last)).rejects.toMatchObject({ reason: "disabled" });
    await h.shared.unlink("peer-3");
    await h.shared.link(last);
    expect(h.state.getHub()!.sharedPeers!.find((p) => p.environmentId === `peer-${SHARED_PEER_SLOTS}`)!.slot).toBe(3);
  });
});

describe("a chat VM's link to it", () => {
  test("is its own: another token per VM, kept only as a hash, under the environment's real id", async () => {
    const h = await linked();
    expect(h.tokenOf(h.one)).not.toBe(h.tokenOf(h.two));
    const saved = readFileSync(join(h.cfg.stateDir, "state.json"), "utf8");
    for (const vm of [h.one, h.two]) {
      expect(saved).not.toContain(h.tokenOf(vm));
      expect(saved).toContain(hashToken(h.tokenOf(vm)));
      const seen = (await (await h.call(vm.request(0, "/.well-known/t3/environment"))).json()) as { environmentId: string; label: string; capabilities: object };
      expect(seen).toMatchObject({ environmentId: h.peer.environmentId, label: "Studio" });
      expect(Object.keys(seen.capabilities).sort()).toEqual(["linkFence", "linkThreadStream", "mcpModeLimitHeader", "repositoryIdentity"]);
    }
  });

  test("the Hub's token takes the place of the VM's, and only T3's own headers pass either way", async () => {
    const h = await linked();
    h.peer.seen.length = 0;
    const token = h.tokenOf(h.one);
    const own = `${h.hubId}/thread-sb-1/Title`;
    const res = await h.call(
      h.one.request(0, "/mcp", { token, body: toolCall("t3_project_list"), headers: { "mcp-session-id": "s1", "t3-mode-limit": "auto/default", "t3-sender-thread": own, "t3-link-label": "Spoofed", "t3-captain-claim": "c", cookie: "a=b", "x-forwarded-for": "192.0.2.1" } }),
    );
    expect([res.status, res.headers.get("mcp-session-id"), res.headers.get("x-internal")]).toEqual([200, "s1", null]);
    const { headers, body } = h.peer.seen[0]!;
    expect(headers).toMatchObject({ authorization: "Bearer peer-token-1", "mcp-session-id": "s1", "t3-mode-limit": "auto/default", "t3-sender-thread": own });
    for (const name of [SHARED_PEER_HEADER, "t3-link-label", "t3-captain-claim", "cookie", "x-forwarded-for"]) expect(headers).not.toHaveProperty(name);
    expect(JSON.stringify(headers)).not.toContain(token);
    expect(JSON.parse(body)).toEqual(toolCall("t3_project_list"));
    await h.call(h.one.request(0, "/api/links/thread/history?thread=t&cursor=c", { token }));
    expect(h.peer.seen[1]).toMatchObject({ method: "GET", path: "/api/links/thread/history?thread=t&cursor=c" });
  });

  test("its token is worth nothing without the VM's key, on another VM, at another port or on the Hub's own routes", async () => {
    const h = await linked();
    const token = h.tokenOf(h.one);
    h.peer.seen.length = 0;
    const bearer = { authorization: `Bearer ${token}`, host: HUB_HOST, "content-type": "application/json" };
    const at = (path: string, headers: Record<string, string>, init: RequestInit = { method: "POST", body: JSON.stringify(toolCall("t3_project_list")) }) => h.call(new Request(`http://hub.test${path}`, { ...init, headers: { ...bearer, ...headers } }));
    const key = sharedPeerVmKey("watchdog-sb-1");
    for (const mark of ["1", "0..sb-1", `0.${"0".repeat(64)}.sb-1`, `0.${key}.sb-2`, `0.${key}.gone`, `0.${key}`]) expect([mark, (await at("/mcp", { [SHARED_PEER_HEADER]: mark })).status]).toEqual([mark, 401]);
    expect((await at("/mcp", {})).status).toBe(401);
    expect((await at("/mcp", { "t3-sentinel-self-link": "1" })).status).toBe(404);
    for (const path of ["/api/auth/session", "/api/orchestration/shell", "/api/links/thread/stream?thread=t", "/api/links/thread/item?thread=t&item=i"]) expect([path, (await at(path, {}, { method: "GET" })).status >= 401]).toEqual([path, true]);
    expect((await at("/api/peer-link/client-pairing", {})).status).toBe(401);
    expect(await mcpStatus(h, h.two, token)).toBe(401);
    expect((await h.call(h.one.request(1, "/mcp", { token, body: toolCall("t3_project_list") }))).status).toBe(404);
    // Through the VM's own forwarder, only T3's link routes, never a browser's request
    for (const [method, path] of [["POST", "/api/peer-link/client-pairing"], ["GET", "/mcp"], ["GET", "/api/auth/session"], ["POST", "/oauth/mcp/register"], ["GET", "/constructor"]] as const) {
      expect([path, (await h.call(h.one.request(0, path, { token, method, ...(method === "POST" ? { body: {} } : {}) }))).status]).toEqual([path, 404]);
    }
    expect((await h.call(h.one.request(0, "/mcp", { token, body: {}, headers: { origin: "http://localhost:3000" } }))).status).toBe(403);
    expect(h.peer.seen).toEqual([]);
  });

  test("calls that reach past the environment, or into other chats' work, never leave the Hub", async () => {
    const h = await linked();
    h.peer.seen.length = 0;
    const token = h.tokenOf(h.one);
    const send = (body: unknown) => h.call(h.one.request(0, "/mcp", { token, body }));
    const own = { environmentId: h.hubId, threadId: "thread-sb-1", title: "mine" };
    for (const [name, args] of [
      ["t3_thread_import", {}], ["t3_thread_captain_claim", {}], ["t3_thread_delegation_claims", { parentEnvironmentId: h.hubId }], ["t3_thread_handoff", {}],
      ["t3_environment_link", {}], ["t3_environment_unlink", {}], ["t3_environment_links", {}],
      ["t3_thread_list", { environmentId: "a-third-one" }],
      ["delegate_task", { target: { environmentId: "a-third-one" } }],
      ["t3_thread_launch", { delegatedFrom: { ...own, threadId: "thread-sb-2" } }],
      ["t3_thread_launch", { delegatedFrom: { ...own, environmentId: "a-third-one" } }],
    ] as const) {
      const answer = (await (await send(toolCall(name, args))).json()) as { id: number; result: { isError: boolean; content: Array<{ text: string }> } };
      expect(answer).toMatchObject({ id: 7, result: { isError: true } });
      expect(JSON.parse(answer.result.content[0]!.text)).toMatchObject({ code: "capability_denied", message: expect.any(String) });
    }
    expect((await send([toolCall("t3_thread_import")])).status).toBe(400);
    expect((await h.call(h.one.request(0, "/mcp", { token, method: "POST", form: { a: "b" } }))).status).toBe(400);
    expect(h.peer.seen).toEqual([]);
    // What T3 does send passes: the environment's own id, a chat of this VM or one the Hub does not know yet
    for (const args of [{ environmentId: h.peer.environmentId }, { delegatedFrom: own }, { delegatedFrom: { ...own, threadId: "child-of-it" } }]) expect((await send(toolCall("t3_thread_launch", args))).status).toBe(200);
    expect(h.peer.seen).toHaveLength(3);
    await h.call(h.one.request(0, "/mcp", { token, body: toolCall("t3_thread_send"), headers: { "t3-sender-thread": `${h.hubId}/thread-sb-2/Other` } }));
    expect(h.peer.seen[3]!.headers).not.toHaveProperty("t3-sender-thread");
  });

  test("a VM that guesses is slowed down alone; the others, at the same address, are not", async () => {
    const h = await linked({ rateLimiter: new AuthRateLimiter() });
    for (let i = 0; i < 15; i++) expect(await mcpStatus(h, h.one, `guess-${i}`)).toBe(401);
    expect(await mcpStatus(h, h.one, "guess")).toBe(429);
    expect(await mcpStatus(h, h.two, h.tokenOf(h.two))).toBe(200);
    const anyone = () => h.call(new Request("http://hub.test/mcp", { method: "POST", headers: { host: HUB_HOST, [SHARED_PEER_HEADER]: "0.x.sb-2" } }));
    for (let i = 0; i < 15; i++) expect((await anyone()).status).toBe(401);
    expect((await anyone()).status).toBe(429);
    expect(await mcpStatus(h, h.two, h.tokenOf(h.two))).toBe(200);
  });

  test("the environment may be off: a chat is linked all the same, sees it unreachable, and reaches it once it is back", async () => {
    const h = await linked();
    const turnOn = await h.peer.turnOff();
    (h.shared as unknown as { reached: Map<string, unknown> }).reached.clear();
    (h.shared as unknown as { client: PeerLinkClient }).client.probeRetryMs = 1;
    const late = addVm(h, "sb-3");
    await h.shared.connect("sb-3");
    expect(h.tokenOf(late)).not.toBe("");
    expect((await h.call(late.request(0, "/.well-known/t3/environment"))).status).toBe(502);
    expect(await mcpStatus(h, late, h.tokenOf(late))).toBe(502);
    expect((await ok(h.internals.peerLinks, "peerLinks.list", {})).links).toMatchObject([{ status: "unreachable" }]);
    turnOn();
    expect(await mcpStatus(h, late, h.tokenOf(late))).toBe(200);
  });

  test("takes the place of a link the chat had made itself; a try that fails is made again", async () => {
    const peer = new FakePeer();
    const h = makeHub();
    const vm = addVm(h, "sb-1");
    vm.links.set(peer.environmentId, { origin: peer.url, token: "a-real-token", label: "Studio", access: "full-access" });
    vm.failLinks = 2;
    await h.shared.link({ url: peer.url, pairingCode: "CODE-1", access: "full-access" });
    await settled(h);
    expect(vm.calls.map((c) => c.tag)).toEqual(["peerLinks.link", "peerLinks.link", "peerLinks.link", "peerLinks.unlink", "peerLinks.link"]);
    expect(vm.links.get(peer.environmentId)!.origin).toBe(`http://127.0.0.1:${SHARED_PEER_PORT_BASE}`);
  });
});

describe("what ends it", () => {
  const openStream = async (h: Awaited<ReturnType<typeof linked>>, vm: FakeVm) => {
    const res = await h.call(vm.request(0, "/api/links/thread/stream?thread=t", { token: h.tokenOf(vm) }));
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"snapshot"');
    return reader;
  };

  test.each([undefined, "https://relay.example.test:8443"])("sleep ends only that VM's token and stream, its next wake renews via %s", async (pairingOrigin) => {
    const h = await linked({ pairingOrigin });
    const old = h.tokenOf(h.one);
    const [mine, other] = [await openStream(h, h.one), await openStream(h, h.two)];
    await h.hub.sleepHubSandbox("sb-1");
    expect((await mine.read()).done).toBe(true);
    await until(() => h.peer.aborted === 1);
    expect(h.state.getHubSandbox("sb-1")!.sharedPeers!.links[0]).toMatchObject({ tokenHash: null });
    // Not a 401, which T3 takes as final and would fail the tasks the chat delegated before it slept
    expect(await mcpStatus(h, h.one, old)).toBe(503);
    expect(await mcpStatus(h, h.two, h.tokenOf(h.two))).toBe(200);
    expect(h.shared.relayCount("sb-2")).toBe(1);

    await h.hub.wakeHubSandbox("sb-1");
    await h.shared.connect("sb-1");
    const woken = h.vms.get("sb-1")!;
    expect(h.tokenOf(woken)).not.toBe(old);
    expect([await mcpStatus(h, woken, h.tokenOf(woken)), await mcpStatus(h, woken, old)]).toEqual([200, 503]);
    expect(h.provider.bootSecrets.at(-1)!.sharedPeers).toEqual({ basePort: SHARED_PEER_PORT_BASE, count: SHARED_PEER_SLOTS, origin: pairingOrigin ?? `https://${HUB_HOST}` });
    await other.cancel();
  });

  test("deletion, already while the VM is being deleted", async () => {
    const h = await linked();
    const stream = await openStream(h, h.one);
    h.internals.destroyingSandboxes.add("sb-1");
    expect(await mcpStatus(h, h.one, h.tokenOf(h.one))).toBe(401);
    h.internals.destroyingSandboxes.delete("sb-1");
    // The other one is still there when the deletion's sweep looks for VMs that are gone
    h.provider.list = async () => [await h.provider.info("sb-2")];
    await h.hub.destroyHubSandbox("sb-1", "test");
    expect((await stream.read()).done).toBe(true);
    expect(await mcpStatus(h, h.one, h.tokenOf(h.one))).toBe(401);
    expect(await mcpStatus(h, h.two, h.tokenOf(h.two))).toBe(200);
  });

  test("whatever stopped a VM, its record keeps no live token, also across a restart", async () => {
    const h = await linked();
    h.state.updateHubSandbox("sb-1", (sb) => void (sb.phase = "sleeping"));
    expect(h.state.getHubSandbox("sb-1")!.sharedPeers!.links[0]).toMatchObject({ tokenHash: null, previousTokenHash: hashToken(h.tokenOf(h.one)) });
    h.shared.recheckMs = 5;
    const stream = await openStream(h, h.two);
    h.state.updateHubSandbox("sb-2", (sb) => void (sb.phase = "sleeping"));
    expect((await stream.read()).done).toBe(true);
    const again = new StateStore(h.cfg.stateDir, h.cfg);
    expect(again.getHub()!.sharedPeers).toHaveLength(1);
    expect(again.listHubSandboxes().flatMap((sb) => sb.sharedPeers!.links.map((l) => l.tokenHash))).toEqual([null, null]);
  });

  test("a restart of Sentinel keeps the link and what running VMs hold", async () => {
    const dir = tempDir();
    const before = await linked({ dir });
    before.hub.stop();
    const h = makeHub(ON, { dir });
    const vm = new FakeVm(h.state.getHubSandbox("sb-1")!, h.call);
    h.internals.bridges.set("sb-1", vm);
    expect(await mcpStatus(h, vm, before.tokenOf(before.one))).toBe(200);
    expect(before.peer.seen.at(-1)!.headers.authorization).toBe("Bearer peer-token-1");
    await h.shared.connect("sb-1");
    expect(vm.calls).toEqual([]);
  });

  test("unlinking: every VM and stream before the environment is even told, then its session and the VMs' own copies", async () => {
    const h = await linked();
    const streams = [await openStream(h, h.one), await openStream(h, h.two)];
    const tokens = [h.tokenOf(h.one), h.tokenOf(h.two)];
    const turnOn = await h.peer.turnOff();
    (h.shared as unknown as { client: PeerLinkClient }).client.probeRetryMs = 1;
    const unlinking = h.shared.unlink(h.peer.environmentId);
    for (const stream of streams) expect((await stream.read()).done).toBe(true);
    expect(await Promise.all([mcpStatus(h, h.one, tokens[0]!), mcpStatus(h, h.two, tokens[1]!)])).toEqual([404, 404]);
    // It could not be told: the answer says so, and the Hub holds nothing any more all the same
    expect(await unlinking).toEqual({ removed: true, endedThere: false });
    expect(readdirSync(join(h.cfg.stateDir, "peer-tokens"))).toEqual([]);
    turnOn();
    await settled(h);
    expect([h.one.links.size, h.two.links.size]).toEqual([0, 0]);
    expect(h.state.listHubSandboxes().flatMap((sb) => sb.sharedPeers!.links)).toEqual([]);
    expect(await h.shared.unlink(h.peer.environmentId)).toEqual({ removed: false, endedThere: false });
  });

  test("unlinking does not wait for another environment that is slow to link", async () => {
    const h = await linked();
    const slow = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
    cleanups.push(() => void slow.stop(true));
    const linking = h.shared.link({ url: `http://127.0.0.1:${slow.port}`, pairingCode: "CODE-2", access: "full-access" }).catch(() => "refused");
    await Bun.sleep(5);
    expect(await h.shared.unlink(h.peer.environmentId)).toEqual({ removed: true, endedThere: true });
    void slow.stop(true);
    expect(await linking).toBe("refused");
  });

  test("a VM asleep while it was unlinked forgets its copy when it wakes", async () => {
    const h = await linked();
    await h.hub.sleepHubSandbox("sb-1");
    await h.shared.unlink(h.peer.environmentId);
    expect(h.peer.revoked).toEqual(["peer-token-1"]);
    expect(h.one.links.size).toBe(1);
    await h.hub.wakeHubSandbox("sb-1");
    await h.shared.connect("sb-1");
    expect(h.vms.get("sb-1")!.links.size).toBe(0);
    expect(h.state.getHubSandbox("sb-1")!.sharedPeers!.links).toEqual([]);
  });

  test("an agent that unlinks it in its own chat ends that chat's access only", async () => {
    const h = await linked();
    const token = h.tokenOf(h.one);
    await h.call(h.one.request(0, "/oauth/mcp/revoke", { form: { token: h.tokenOf(h.two) } }));
    expect(await mcpStatus(h, h.two, h.tokenOf(h.two))).toBe(200);
    await h.call(h.one.request(0, "/oauth/mcp/revoke", { form: { token } }));
    expect(await mcpStatus(h, h.one, token)).toBe(401);
    expect(await mcpStatus(h, h.two, h.tokenOf(h.two))).toBe(200);
    expect(h.peer.revoked).toEqual([]);
  });

  test("its expiry: use moves it forward for the Hub and its VMs, answers out of order never back", async () => {
    const h = await linked();
    const peerRecord = () => h.state.getHub()!.sharedPeers![0]!;
    const later = [5, 9, 7].map((days) => new Date(Date.parse(peerRecord().expiresAt) + days * DAY_MS).toISOString());
    const queue = [...later];
    h.peer.answerHeaders = () => ({ "t3-link-expires-at": queue.shift() ?? "not a date" });
    const answers = await Promise.all([1, 2, 3, 4].map((i) => h.call((i % 2 ? h.one : h.two).request(0, "/mcp", { token: h.tokenOf(i % 2 ? h.one : h.two), body: toolCall("t3_project_list") }))));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200]);
    expect(peerRecord().expiresAt).toBe(later[1]!);
    const last = await h.call(h.one.request(0, "/mcp", { token: h.tokenOf(h.one), body: toolCall("t3_project_list") }));
    expect(last.headers.get("t3-link-expires-at")).toBe(later[1]!);
    expect(readdirSync(join(h.cfg.stateDir, "peer-tokens"))).toHaveLength(1);

    h.state.updateHub((hub) => void (hub.sharedPeers![0]!.expiresAt = new Date(Date.now() - 1).toISOString()));
    h.peer.seen.length = 0;
    expect(await mcpStatus(h, h.one, h.tokenOf(h.one))).toBe(401);
    expect((await ok(h.internals.peerLinks, "peerLinks.list", {})).links).toMatchObject([{ status: "expired" }]);
    expect(h.peer.seen).toEqual([]);
  });

  test("a session ended at the environment itself is told to the chat and shown to the person", async () => {
    const h = await linked();
    h.peer.tokens.clear();
    expect(await mcpStatus(h, h.one, h.tokenOf(h.one))).toBe(401);
    expect((await ok(h.internals.peerLinks, "peerLinks.list", {})).links[0].lastError).toContain("revoked there");
  });
});

describe("which chats get it", () => {
  test("only chats a person started: no forwarder and no link for one an agent delegated", async () => {
    const h = await linked();
    const origin = (threadId: string, sessionId: string, delegated: boolean) =>
      h.state.updateHub((hub) => {
        hub.threadLinkOrigins = { ...hub.threadLinkOrigins, [threadId]: { sessionId, label: "x", access: "full-access", ...(delegated ? { delegatedFrom: { environmentId: "e", threadId: "t", title: "p" } } : {}) } as never };
      });
    origin("delegated", "some-peer", true);
    origin("launched", "self-link:sb-1", false);
    origin("from-a-device", "some-peer", false);
    expect([["delegated"], ["launched"], ["from-a-device"], ["thread-sb-1"]].map((ids) => h.shared.wantedFor(ids))).toEqual([false, false, true, true]);
    const child = addVm(h, "sb-child", { threadIds: ["delegated"] });
    await h.shared.connect("sb-child");
    expect(child.links.size).toBe(0);
    expect((await h.call(child.request(0, "/.well-known/t3/environment"))).status).toBe(403);
    await h.hub.sleepHubSandbox("sb-child");
    await h.hub.wakeHubSandbox("sb-child");
    expect(h.provider.bootSecrets.at(-1)).not.toHaveProperty("sharedPeers");
  });

  test("with the setting off nothing is given to a VM or linked for the Hub", async () => {
    const h = makeHub({ enabled: false });
    const vm = addVm(h, "sb-1", { sharedPeers: undefined });
    await rpc(h.internals.peerLinks, "peerLinks.link", { url: "https://studio.example.com", pairingCode: "CODE-1", access: "full-access" }).exit;
    expect(vm.calls[0]).toMatchObject({ tag: "peerLinks.link", payload: { url: "https://studio.example.com" } });
    await h.hub.sleepHubSandbox("sb-1");
    await h.hub.wakeHubSandbox("sb-1");
    for (const boot of h.provider.bootSecrets) expect(boot).not.toHaveProperty("sharedPeers");
    expect(h.state.getHubSandbox("sb-1")!.sharedPeers).toBeUndefined();
    expect((await h.call(vm.request(0, "/.well-known/t3/environment"))).status).toBe(404);
  });

  test("turned off later, chats lose it at once and a person can still see and unlink it", async () => {
    const dir = tempDir();
    const before = await linked({ dir });
    const token = before.tokenOf(before.one);
    before.hub.stop();
    const h = makeHub({ enabled: false, allowLoopback: true }, { dir });
    const vm = new FakeVm(h.state.getHubSandbox("sb-1")!, h.call);
    vm.links.set(before.peer.environmentId, before.one.links.get(before.peer.environmentId)!);
    h.internals.bridges.set("sb-1", vm);
    expect(await mcpStatus(h, vm, token)).toBe(404);
    await h.shared.connect("sb-1");
    expect(vm.links.size).toBe(0);
    expect((await ok(h.internals.peerLinks, "peerLinks.list", {})).links).toHaveLength(1);
    await ok(h.internals.peerLinks, "peerLinks.unlink", { environmentId: before.peer.environmentId });
    expect(h.state.getHub()!.sharedPeers).toBeUndefined();
  });
});

describe("what people see and do from the app", () => {
  test("reads its chats with no VM awake: live, with the snapshot's hash, until interrupted or unlinked", async () => {
    const peer = new FakePeer();
    const h = makeHub();
    await h.shared.link({ url: peer.url, pairingCode: "CODE-1", access: "full-access" });
    const at = { environmentId: peer.environmentId, threadId: "t-9" };
    const follow = (extra = {}) => rpc(h.internals.peerLinks, "peerLinks.subscribeThread", { ...at, acceptTextDeltas: true, ...extra });
    const first = follow({ ifSnapshotMatches: "0".repeat(64) });
    await until(() => first.chunks.length === 1);
    const { snapshotHash } = first.chunks[0];
    expect(peer.seen[0]!.path).toBe(`/api/links/thread/stream?thread=t-9&ifSnapshotMatches=${"0".repeat(64)}&textDeltas=1`);
    expect(first.chunks[0]).toMatchObject({ kind: "snapshot", projection: { id: "t-9" }, snapshotHash });
    expect(snapshotHash).toMatch(/^[0-9a-f]{64}$/);
    for (const controller of peer.streams) controller.enqueue(new TextEncoder().encode('data: {"kind":"event","n":1}\r\n\r\n: ping\n\n'));
    await until(() => first.chunks.length === 2);
    const again = follow({ ifSnapshotMatches: snapshotHash });
    await until(() => again.chunks.length === 1);
    expect(again.chunks).toEqual([{ kind: "synchronized" }]);
    h.internals.peerLinks.handleInterrupt(again.ws, "1");
    await again.handled;
    await until(() => peer.aborted === 1);
    await h.shared.unlink(peer.environmentId);
    expect((await first.exit).cause[0].error).toMatchObject({ _tag: "PeerLinkThreadReadError", reason: "unknown_link", label: "Studio" });
  });

  test("pairs a device or another link with it, as far as the link's access goes; a VM cannot", async () => {
    const h = await linked();
    h.state.updateHub((hub) => hub.clients.push({ id: "device", tokenHash: "x", label: "Phone", pairedAt: "", lastSyncedSandboxId: null }));
    const id = { environmentId: h.peer.environmentId };
    h.peer.seen.length = 0;
    expect(await ok(h.internals.peerLinks, "peerLinks.pairClient", id)).toEqual({ type: "credential", ...id, label: "Studio", urls: [h.peer.url], credential: "DEVICE-CODE", expiresAt: "2030-01-01T00:00:00.000Z" });
    expect(JSON.parse(h.peer.seen[0]!.body)).toMatchObject({ clientLabel: "Phone", scopes: expect.arrayContaining(["orchestration:read"]) });
    await ok(h.internals.peerLinks, "peerLinks.pairLink", { ...id, access: "read-only" });
    expect(JSON.parse(h.peer.seen[1]!.body)).toEqual({ scopes: [], clientLabel: "Phone", link: { access: "read-only" } });
    await h.shared.link({ url: h.peer.url, pairingCode: "CODE-2", access: "read-only" });
    expect(await ok(h.internals.peerLinks, "peerLinks.pairClient", id)).toMatchObject({ type: "unsupported", reason: "link_access" });
  });

  test("approving an agent's request links it for every chat; the VM is only told to use it", async () => {
    const peer = new FakePeer();
    const h = makeHub();
    const vm = addVm(h, "sb-1");
    const other = addVm(h, "sb-2");
    const answer = (pairingCode: string) => ({ threadId: "thread-sb-1", turnItemId: "card", answer: { type: "link", urls: [peer.url], access: "full-access", pairingCode } });
    // Refused: the reason is shown and the card stays open for another code
    expect(await errorOf(h.internals.peerLinks, "peerLinks.answerRequest", answer("WRONG"))).toMatchObject({ _tag: "EnvironmentAuthorizationError", message: expect.stringContaining("already used") });
    expect(vm.forwarded).toEqual([]);
    await rpc(h.internals.peerLinks, "peerLinks.answerRequest", answer("CODE-1")).handled;
    expect(vm.forwarded).toEqual([{ tag: "peerLinks.answerRequest", payload: { threadId: "thread-sb-1", turnItemId: "card", answer: { type: "use-existing", environmentId: peer.environmentId } } }]);
    expect(vm.links.size).toBe(1);
    await settled(h);
    expect(other.links.size).toBe(1);
    expect(JSON.stringify([vm.calls, vm.forwarded])).not.toContain("CODE-1");
    await rpc(h.internals.peerLinks, "peerLinks.answerRequest", { threadId: "thread-sb-1", turnItemId: "card", answer: { type: "decline" } }).handled;
    expect(vm.forwarded.at(-1)!.payload.answer).toEqual({ type: "decline" });
  });

  test("a chat that may not use it is told so before the code is spent", async () => {
    const peer = new FakePeer();
    const h = makeHub();
    addVm(h, "sb-old", { sharedPeers: undefined });
    addVm(h, "sb-child", { threadIds: ["delegated"] });
    h.state.updateHub((hub) => void (hub.threadLinkOrigins = { delegated: { sessionId: "p", label: "x", access: "full-access", delegatedFrom: { environmentId: "e", threadId: "t", title: "p" } } as never }));
    for (const threadId of ["thread-sb-old", "delegated"]) {
      const error = await errorOf(h.internals.peerLinks, "peerLinks.answerRequest", { threadId, turnItemId: "card", answer: { type: "link", urls: [peer.url], access: "full-access", pairingCode: "CODE-1" } });
      expect(error).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
    }
    expect(peer.codes.has("CODE-1")).toBe(true);
  });

  test("its ports are no local servers, and no chat is offered to move there", async () => {
    const h = await linked();
    h.internals.handleDiscoveredServersChunk("sb-1", [{ servers: [{ port: 3000 }, { port: SHARED_PEER_PORT_BASE }, { port: SHARED_PEER_PORT_BASE + SHARED_PEER_SLOTS - 1 }, { port: SHARED_PEER_PORT_BASE + SHARED_PEER_SLOTS }] }]);
    expect(h.internals.discoveredServersBySandbox.get("sb-1")!.servers).toEqual([{ port: 3000 }, { port: SHARED_PEER_PORT_BASE + SHARED_PEER_SLOTS }]);
    const call = h.one.callUnary.bind(h.one);
    h.one.callUnary = async (tag, payload) => (tag === "threadHandoff.options" ? { _tag: "Success", value: { options: [{ environmentId: h.peer.environmentId }, { environmentId: "elsewhere" }] } } : call(tag, payload));
    expect(await ok(h.internals.handoffs, "threadHandoff.options", { threadId: "thread-sb-1" })).toEqual({ options: [{ environmentId: "elsewhere" }] });
    expect(await errorOf(h.internals.handoffs, "threadHandoff.start", { threadId: "thread-sb-1", environmentId: h.peer.environmentId })).toMatchObject({ _tag: "ThreadHandoffError", reason: "refused" });
  });
});

describe("parts", () => {
  test("a peer's events split anywhere are read whole", async () => {
    const text = 'data: {"kind":"snapshot","t":"añ"}\n\n: ping\n\ndata: {"kind":"event"}\r\n\r\ndata: broken\n\ndata: {"no":1}\n\ndata: {"kind":"late"';
    for (const size of [1, 2, 7, 1_000]) {
      const bytes = new TextEncoder().encode(text);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
          controller.close();
        },
      });
      const items: unknown[] = [];
      for await (const values of threadEvents(body, () => {})) items.push(...values);
      expect(items).toEqual([{ kind: "snapshot", t: "añ" }, { kind: "event" }]);
    }
  });

  test("tokens no link refers to are dropped on start", () => {
    const dir = join(tempDir(), "peer-tokens");
    const store = new PeerTokenStore(dir);
    store.write("kept", "a");
    store.write("orphan", "b");
    store.keepOnly(["kept"]);
    expect([store.read("kept"), store.read("orphan"), readdirSync(dir)]).toEqual(["a", undefined, ["kept"]]);
  });

  test("the watchdog stamps each port with its slot and the VM's key, whatever the request claims", async () => {
    const script = loadWatchdogDeclarations<{
      SHARED_PEER_HEADER: string;
      createLinkForwarder(cfg: { origin: string; mark: Record<string, string> }): Server;
      sharedPeerForwarders(cfg: { basePort: number; count: number; origin: string }, sandboxId: string, secret: string): Array<{ port: number; origin: string; mark: Record<string, string> }>;
    }>(["SELF_LINK_HEADER", "SHARED_PEER_HEADER", "LINK_ROUTES", "LINK_DROPPED_HEADERS", "createLinkForwarder", "sharedPeerForwarders"], { createServer, httpRequest, httpsRequest, createHmac });
    expect(script.SHARED_PEER_HEADER).toBe(SHARED_PEER_HEADER);
    const seen: Array<Record<string, unknown>> = [];
    const listen = async (server: Server) => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      cleanups.push(() => (server.closeAllConnections(), void server.close()));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const hub = await listen(createServer((req, res) => (seen.push(req.headers), void res.end("{}"))));
    const forwarders = script.sharedPeerForwarders({ basePort: 100, count: 3, origin: hub }, "sb-1", "secret");
    expect(forwarders.map((f) => f.port)).toEqual([100, 101, 102]);
    const base = await listen(script.createLinkForwarder(forwarders[2]!));
    await fetch(`${base}/mcp`, { method: "POST", body: "{}", headers: { [SHARED_PEER_HEADER]: "0.spoofed.sb-2", "t3-sentinel-self-link": "1", authorization: "Bearer t" } });
    expect(seen[0]).toMatchObject({ [SHARED_PEER_HEADER]: `2.${sharedPeerVmKey("secret")}.sb-1`, authorization: "Bearer t" });
    expect(seen[0]).not.toHaveProperty("t3-sentinel-self-link");
    expect(JSON.stringify(seen)).not.toContain('"secret"');
  });
});

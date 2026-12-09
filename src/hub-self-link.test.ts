import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashToken, PEER_LINK_TOKEN_TTL_SECS } from "./auth.ts";
import { loadConfig, resolveEnvironmentConfigs, resolveHubSelfLink, type HubSelfLinkConfig, type SentinelConfig } from "./config.ts";
import { MCP_PEER_LINK_SOFTWARE_ID } from "./hub-mcp-oauth.ts";
import { HubSelfLink, rewriteSelfLinkId, SELF_LINK_HEADER, SELF_LINK_ORIGIN, SELF_LINK_PORT, selfLinkEnvironmentId } from "./hub-self-link.ts";
import type { TerminalRpcExit } from "./hub-terminals.ts";
import { HubServer } from "./hub.ts";
import { LifecycleManager } from "./lifecycle.ts";
import { POOL_ROLE_LABEL } from "./providers/pool.ts";
import type { ExecResult, ExposedEndpoint, ResumeResult, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { AuthRateLimiter } from "./security.ts";
import { StateStore, type HubSandboxRecord } from "./state.ts";
import { loadWatchdogDeclarations } from "./testing/watchdog-script.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-hub-self-link-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const HUB_HOST = "hub.example.com";

function makeConfig(dir: string, selfLink?: HubSelfLinkConfig): SentinelConfig {
  return {
    domain: "example.com",
    controlHost: "ctrl.example.com",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir: dir,
    controlSecret: "ctrl-secret",
    t3: { version: "0.1.0", channel: "stable", autoUpdateOnWake: false },
    boat: {
      defaultSize: "default",
      baseSnapshot: "base-t3",
      sleepAfterSecs: 600,
      archiveGraceSecs: 20,
      deleteWhen: "archived",
      archiveAction: "delete",
      settleAction: "park",
      reaperIntervalSecs: 300,
      maxSleepingHours: 0,
      sandboxPrefix: "t3s-",
      injectFiles: [],
    },
    wakePolicy: "manual",
    slots: [],
    hub: { host: HUB_HOST, label: "Cloud", maxSandboxes: 5, ...(selfLink ? { selfLink } : {}) },
    projects: {
      app: { snapshot: "env-app", workdir: "/home/user/app", repo: "https://github.com/acme/app.git" },
      api: { snapshot: "env-api", workdir: "/home/user/api", repo: "https://github.com/acme/api.git" },
    },
  };
}

class FakeProvider implements SandboxProvider {
  readonly name = "fake";
  readonly capabilities = new Set(["pause", "snapshots"] as const);
  readonly created: Array<Record<string, unknown>> = [];
  readonly bootSecrets: Array<Record<string, unknown>> = [];
  pool?: SandboxProvider["pool"];
  async create(opts: { name: string }): Promise<string> {
    this.created.push(opts as Record<string, unknown>);
    return `sb-new-${this.created.length}`;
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
    return ["base-t3", "env-app", "env-api"];
  }
}

/** A chat VM whose T3 answers link calls as the real one does: it signs in to the address it is given. */
class FakeVm {
  readonly calls: Array<{ tag: string; payload: Record<string, unknown> }> = [];
  /** The links this VM's T3 holds, by destination. */
  readonly links = new Map<string, { token: string; label: string; access: string }>();
  /** Another environment someone linked from this VM. */
  otherLinks: Array<Record<string, unknown>> = [];
  answers: Record<string, TerminalRpcExit> = {};
  failLinks = 0;
  open = true;

  constructor(
    public sandbox: HubSandboxRecord,
    private readonly reach: (req: Request) => Promise<Response>,
  ) {}

  isOpen(): boolean {
    return this.open;
  }
  async waitUntilOpen(): Promise<void> {}
  forwardToClient(): string {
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
  async callUnary(tag: string, payload: unknown): Promise<TerminalRpcExit> {
    const p = (payload ?? {}) as Record<string, unknown>;
    this.calls.push({ tag, payload: p });
    if (tag === "peerLinks.link") {
      if (this.failLinks > 0) {
        this.failLinks--;
        return { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "PeerLinkError", reason: "unreachable", message: "127.0.0.1 did not answer." } }] };
      }
      const { environmentId, label } = (await (await this.reach(forwarded("/.well-known/t3/environment"))).json()) as { environmentId: string; label: string };
      const token = await signIn(this.reach, String(p.pairingCode), String(p.access));
      if (typeof token !== "string") return { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "PeerLinkError", reason: "pairing_rejected", message: token.error } }] };
      this.links.set(environmentId, { token, label, access: String(p.access) });
      return { _tag: "Success", value: { environmentId, label } };
    }
    if (tag === "peerLinks.unlink") return { _tag: "Success", value: { removed: this.links.delete(String(p.environmentId)) } };
    if (tag === "peerLinks.list" || tag === "peerLinks.names") {
      const own = [...this.links].map(([environmentId, l]) => ({ environmentId, label: l.label, access: l.access, status: "reachable" }));
      return { _tag: "Success", value: { links: [...own, ...this.otherLinks] } };
    }
    return this.answers[tag] ?? { _tag: "Success", value: {} };
  }
  /** The token of this VM's link to its Hub. */
  get token(): string {
    return [...this.links.values()][0]?.token ?? "";
  }
}

/** A request as the VM's forwarder passes it on. */
function forwarded(path: string, opts: { token?: string; body?: unknown; form?: Record<string, string>; method?: string; headers?: Record<string, string> } = {}): Request {
  const body = opts.form ? new URLSearchParams(opts.form) : opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  return new Request(`http://hub.test${path}`, {
    method: opts.method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      host: HUB_HOST,
      [SELF_LINK_HEADER]: "1",
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    },
    ...(body !== undefined ? { body } : {}),
  });
}

/** T3's `PeerLinks.signIn`: register, redeem the code with PKCE, exchange it for a token. */
async function signIn(reach: (req: Request) => Promise<Response>, code: string, access: string): Promise<string | { error: string }> {
  const redirect = "http://127.0.0.1/t3code-peer-link";
  const verifier = "v".repeat(64);
  const resource = `${SELF_LINK_ORIGIN}/mcp`;
  const registered = (await (
    await reach(forwarded("/oauth/mcp/register", { body: { client_name: "T3 Code · Cloud", redirect_uris: [redirect], software_id: MCP_PEER_LINK_SOFTWARE_ID } }))
  ).json()) as { client_id: string };
  const decision = await reach(
    forwarded("/oauth/mcp/decision", {
      body: {
        authorization: {
          response_type: "code",
          client_id: registered.client_id,
          redirect_uri: redirect,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          state: "s",
          resource,
        },
        decision: { _tag: "pairing-code", access, code },
      },
    }),
  );
  const decided = (await decision.json()) as { redirectTo?: string; message?: string };
  const granted = decided.redirectTo ? new URL(decided.redirectTo).searchParams.get("code") : null;
  if (!granted) return { error: decided.message ?? decided.redirectTo ?? "refused" };
  const res = await reach(
    forwarded("/oauth/mcp/token", {
      form: { grant_type: "authorization_code", code: granted, redirect_uri: redirect, client_id: registered.client_id, code_verifier: verifier, resource },
    }),
  );
  const answer = (await res.json()) as { access_token?: string; error_description?: string };
  return answer.access_token ?? { error: answer.error_description ?? "refused" };
}

interface HubInternals {
  bridges: Map<string, FakeVm>;
  threadToSandbox: Map<string, string>;
  threadShells: Map<string, Record<string, unknown>>;
  selfLink: HubSelfLink;
  attachBridge(sb: HubSandboxRecord): void;
  settingsReplayDone(sandboxId: string): Promise<void>;
  projectsWorkspace: { replayProjectMutation(): Promise<void> };
  peerLinkHttp: { streamCount(): number };
  handoffs: { handleRequest(ws: unknown, reqId: string, tag: string, payload: unknown, headers: unknown): Promise<void> };
  peerLinks: { handleRequest(ws: unknown, reqId: string, tag: string, payload: unknown, headers: unknown): Promise<void> };
  discoveredServersBySandbox: Map<string, { servers: unknown[] }>;
  handleDiscoveredServersChunk(sandboxId: string, values: unknown[]): void;
  buildAuthAccessSnapshot(clientId: string): { payload: { clientSessions: unknown[]; pairingLinks: unknown[] } };
}

function makeHub(selfLink?: HubSelfLinkConfig, opts: { rateLimiter?: AuthRateLimiter; dir?: string; pairingOrigin?: string } = {}) {
  const cfg = makeConfig(opts.dir ?? tempDir(), selfLink);
  const state = new StateStore(cfg.stateDir, cfg);
  const provider = new FakeProvider();
  const hub = new HubServer(cfg, state, provider, new LifecycleManager(cfg, state, provider), undefined, opts.rateLimiter, { pairingOrigin: opts.pairingOrigin });
  cleanups.push(() => hub.stop());
  const hubId = state.ensureHub("Cloud", Object.keys(cfg.projects)).environmentId;
  const internals = hub as unknown as HubInternals;
  internals.selfLink.retryDelaysMs = [1, 1];
  const call = async (req: Request) => (await hub.handleHttp(req, { upgrade: () => false } as never))!;
  const h = { cfg, state, hub, provider, internals, call, hubId, aliasId: selfLinkEnvironmentId(hubId), projectIds: state.getHub()!.projectIds };
  // A woken VM gets a stand-in bridge; its T3 keeps the links it had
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
  return { ...h, vms };
}
type Hub = ReturnType<typeof makeHub>;

/** A running VM that was given the forwarder at boot. */
function addVm(h: Hub, sandboxId: string, overrides: Partial<HubSandboxRecord> = {}): FakeVm {
  const now = new Date().toISOString();
  const threadIds = overrides.threadIds ?? [`thread-${sandboxId}`];
  h.state.setHubSandbox({
    sandboxId,
    project: "app",
    hubProjectId: h.projectIds.app!,
    vmProjectId: `vm-app-${sandboxId}`,
    snapshot: "env-app",
    size: "default",
    upstreamUrl: "http://vm.invalid",
    upstreamHeaders: null,
    upstreamToken: "vm-token",
    watchdogSecret: "watchdog",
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
    selfLink: h.internals.selfLink.newRecord(),
    ...overrides,
  });
  for (const id of threadIds) {
    h.internals.threadToSandbox.set(id, sandboxId);
    h.internals.threadShells.set(id, { id, projectId: h.projectIds.app, title: `Chat ${id}`, status: "idle", runtimeMode: "full-access", interactionMode: "default" });
  }
  h.internals.attachBridge(h.state.getHubSandbox(sandboxId)!);
  return h.vms.get(sandboxId)!;
}

async function linkedVm(h: Hub, sandboxId = "sb-1"): Promise<FakeVm> {
  const vm = addVm(h, sandboxId);
  expect(await h.internals.selfLink.connect(sandboxId)).toBe(true);
  return vm;
}

function toolCall(name: string, args: Record<string, unknown> = {}) {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
}

async function tool(h: Hub, token: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await h.call(forwarded("/mcp", { token, body: toolCall(name, args), headers }));
  if (res.status !== 200) return { status: res.status, value: (await res.json()) as Record<string, unknown> };
  const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { status: 200, isError: body.result.isError === true, value: JSON.parse(body.result.content[0]!.text) as Record<string, unknown> };
}

const listStatus = async (h: Hub, token: string) => (await tool(h, token, "t3_project_list")).status;

/** One RPC through a handler, answered on a stand-in client socket. */
async function rpc(handler: { handleRequest(ws: unknown, reqId: string, tag: string, payload: unknown, headers: unknown): Promise<void> }, tag: string, payload: unknown) {
  const frames: Array<{ exit?: { value?: Record<string, unknown> } }> = [];
  const ws = { data: { clientId: "desktop", localStreams: new Map(), upstreamRequests: new Map() }, readyState: 1, send: (raw: string) => frames.push([JSON.parse(raw)].flat()[0]), sendText: (raw: string) => frames.push([JSON.parse(raw)].flat()[0]) };
  await handler.handleRequest(ws, "1", tag, payload, []);
  return frames.at(-1)?.exit?.value;
}

describe("hub.selfLink config", () => {
  const load = (yaml: string) => {
    const path = join(tempDir(), "sentinel.yaml");
    writeFileSync(path, `domain: example.com\ncontrolSecret: control-secret-for-tests-only\nslots: []\nprojects:\n  app:\n    snapshot: env-app\n    workdir: /home/user/app\n${yaml}`);
    return loadConfig(path);
  };
  const single = (selfLink: string) => load(`hub:\n  host: ${HUB_HOST}\n  label: Cloud\n${selfLink}`);

  test("is off unless asked for, and off when it says false", () => {
    for (const cfg of [single(""), single("  selfLink: false\n"), single("  selfLink: { enabled: false, access: full-access }\n")]) {
      expect(resolveHubSelfLink(cfg)).toBeNull();
    }
    expect(single("").hub).not.toHaveProperty("selfLink");
  });

  test("true and a block turn it on, with full access and a label that tells it from the chat's own machine", () => {
    expect(resolveHubSelfLink(single("  selfLink: true\n"))).toEqual({ access: "full-access", label: "Cloud (all projects)" });
    expect(resolveHubSelfLink(single("  selfLink: { access: read-only, label: Everything }\n"))).toEqual({ access: "read-only", label: "Everything" });
  });

  test("refuses what it does not know instead of guessing", () => {
    for (const bad of ["yes-please", "1", "[]", "{ acess: read-only }", "{ access: auto }", "{ enabled: 'false' }", "{ label: '' }", `{ label: ${"x".repeat(81)} }`]) {
      expect(() => single(`  selfLink: ${bad}\n`)).toThrow(/selfLink/);
    }
  });

  test("environments inherit it field by field, flat like their other Hub settings or under hub:", () => {
    const cfg = load(
      [
        "hub:\n  selfLink: { access: read-only }",
        "environments:",
        "  one: { host: one.example.com, label: One, provider: { type: boat } }",
        "  two: { host: two.example.com, selfLink: false, provider: { type: instabox, apiKey: k } }",
        "  three: { host: three.example.com, hub: { selfLink: { access: full-access, label: Mine } }, provider: { type: celesto, apiKey: k } }",
        "",
      ].join("\n"),
    );
    const byId = Object.fromEntries(resolveEnvironmentConfigs(cfg).map((e) => [e.id, resolveHubSelfLink(e.config)]));
    expect(byId).toEqual({
      one: { access: "read-only", label: "One (all projects)" },
      two: null,
      three: { access: "full-access", label: "Mine" },
    });
    const both = "environments:\n  one: { host: one.example.com, selfLink: true, hub: { selfLink: false }, provider: { type: boat } }\n";
    expect(() => load(both)).toThrow(/not both/);
  });
});

describe("the Hub's id on a self-link", () => {
  test("is a stable UUID of its own, turned back into the Hub's id in fields and in links inside text", () => {
    const hubEnvironmentId = "595769aa-3faf-45d4-b986-2d86bb7a541b";
    const environmentId = selfLinkEnvironmentId(hubEnvironmentId);
    expect(environmentId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(selfLinkEnvironmentId(hubEnvironmentId)).toBe(environmentId);
    expect(environmentId).not.toBe(hubEnvironmentId);
    const value = { remoteChild: { environmentId, n: 1 }, items: [`see t3-thread://v2/${environmentId}/t1 and ${environmentId}`, null, true] };
    expect(rewriteSelfLinkId(value, { environmentId, hubEnvironmentId })).toEqual({
      remoteChild: { environmentId: hubEnvironmentId, n: 1 },
      items: [`see t3-thread://v2/${hubEnvironmentId}/t1 and ${hubEnvironmentId}`, null, true],
    });
  });
});

describe("a linked chat VM", () => {
  test("signs in through T3's own flow and lists the Hub's projects and chats from /mcp", async () => {
    const h = makeHub({ enabled: true });
    addVm(h, "sb-other");
    const vm = await linkedVm(h);
    const descriptor = (await (await h.call(forwarded("/.well-known/t3/environment"))).json()) as { environmentId: string; label: string; capabilities: Record<string, unknown> };
    expect(descriptor).toMatchObject({ environmentId: h.aliasId, label: "Cloud (all projects)" });
    // What T3 needs to accept the link, and nothing that invites pairing through it
    expect(descriptor.capabilities).toMatchObject({ mcpModeLimitHeader: true, linkFence: true });
    for (const cap of ["linkClientPairing", "linkPairingForLink", "peerLinkPairingCodes", "delegationClaims"]) expect(descriptor.capabilities).not.toHaveProperty(cap);

    const projects = await tool(h, vm.token, "t3_project_list");
    expect((projects.value.projects as Array<{ title: string }>).map((p) => p.title).sort()).toEqual(["api", "app"]);
    const threads = await tool(h, vm.token, "t3_thread_list");
    expect((threads.value.threads as Array<{ threadId: string }>).map((t) => t.threadId).sort()).toEqual(["thread-sb-1", "thread-sb-other"]);
  });

  test("keeps its token out of the state file, the paired devices and the pairing codes", async () => {
    const h = makeHub({ enabled: true });
    const vm = await linkedVm(h);
    const saved = readFileSync(join(h.cfg.stateDir, "state.json"), "utf8");
    expect(saved).toContain(hashToken(vm.token));
    expect(saved).not.toContain(vm.token);
    expect(h.state.getHub()!.clients).toEqual([]);
    const { clientSessions, pairingLinks } = h.internals.buildAuthAccessSnapshot("x").payload;
    expect([clientSessions, pairingLinks]).toEqual([[], []]);
  });

  test("its token works only through the self-link, and never pairs, opens a client session or moves chats in", async () => {
    const h = makeHub({ enabled: true });
    const { token } = await linkedVm(h);
    const plain = (path: string, body: unknown) => h.call(new Request(`http://hub.test${path}`, { method: "POST", headers: { host: HUB_HOST, authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
    const pairing = { scopes: ["access:write"], clientLabel: "x" };
    for (const [path, body] of [
      ["/mcp", toolCall("t3_project_list")],
      ["/api/peer-link/client-pairing", pairing],
      ["/api/auth/pairing-token", {}],
      ["/api/auth/websocket-ticket/rpc", {}],
    ] as const) {
      expect([path, (await plain(path, body)).status]).toEqual([path, 401]);
    }
    for (const path of ["/api/peer-link/client-pairing", "/api/auth/pairing-token", "/api/auth/pairing-links/revoke", "/api/auth/websocket-ticket/rpc", "/api/attachments/upload/abc", "/oauth/token", "/ws", "/"]) {
      expect([path, (await h.call(forwarded(path, { token, body: pairing }))).status]).toEqual([path, 404]);
    }
    expect(h.state.getHub()!.clients).toEqual([]);
    // Nor does a device's or a peer's token pass for a self-link's
    h.state.updateHub((hub) => hub.clients.push({ id: "d", tokenHash: hashToken("device"), label: "d", pairedAt: "", lastSyncedSandboxId: null }));
    expect(await listStatus(h, "device")).toBe(401);
    // A page in the VM's browser is not T3
    expect((await h.call(forwarded("/mcp", { token, body: toolCall("t3_project_list"), headers: { origin: "http://localhost:3000" } }))).status).toBe(403);
  });

  test("full access does not let a chat pick which credentials a project gets", async () => {
    const h = makeHub({ enabled: true });
    const { token } = await linkedVm(h);
    const res = await tool(h, token, "sentinel_add_project", { repo: "acme/new", klavProfiles: ["production"], bake: false });
    expect([res.isError, res.value.code]).toEqual([true, "capability_denied"]);
    expect(Object.keys(h.state.getAllProjects(h.cfg)).sort()).toEqual(["api", "app"]);
  });

  test("read-only lists and reads but cannot launch, write or ask for more than the setting gives", async () => {
    const h = makeHub({ enabled: true, access: "read-only" });
    const vm = await linkedVm(h);
    expect((await tool(h, vm.token, "t3_project_list")).isError).toBe(false);
    for (const [name, args] of [
      ["t3_thread_launch", { projectId: h.projectIds.api, message: "hi" }],
      ["t3_thread_send", { threadId: "thread-sb-1", message: "hi" }],
      ["t3_project_create", { title: "x", workspaceRoot: "/home/user/x" }],
      ["sentinel_add_project", { repo: "acme/new" }],
      ["t3_environment_preferences_update", {}],
    ] as const) {
      const res = await tool(h, vm.token, name, args);
      expect([name, res.isError, res.value.code]).toEqual([name, true, "capability_denied"]);
    }
    expect(h.provider.created).toEqual([]);
    // The VM asks for more than its code allows
    vm.calls.length = 0;
    h.state.updateHubSandbox("sb-1", (s) => (s.selfLink = h.internals.selfLink.newRecord()));
    const original = vm.callUnary.bind(vm);
    vm.callUnary = (tag, payload) => original(tag, tag === "peerLinks.link" ? { ...(payload as object), access: "full-access" } : payload);
    expect(await h.internals.selfLink.connect("sb-1")).toBe(false);
    expect(h.state.getHubSandbox("sb-1")!.selfLink!.tokenHash).toBeNull();
  });

  test("a setting lowered or turned off counts at once for a token already given", async () => {
    const h = makeHub({ enabled: true });
    const vm = await linkedVm(h);
    h.cfg.hub!.selfLink = { access: "read-only" };
    expect((await tool(h, vm.token, "t3_thread_launch", { projectId: h.projectIds.api, message: "hi" })).value.code).toBe("capability_denied");
    h.cfg.hub!.selfLink = { enabled: false };
    expect(await listStatus(h, vm.token)).toBe(404);
    expect(await h.internals.selfLink.connect("sb-1")).toBe(false);
    expect(vm.links.size).toBe(0);
    expect(h.state.getHubSandbox("sb-1")!.selfLink).toMatchObject({ tokenHash: null, previousTokenHash: null });
  });

  test("a try that fails is made again; a VM that cannot link leaves the chat as it was", async () => {
    const h = makeHub({ enabled: true });
    const vm = addVm(h, "sb-1");
    vm.failLinks = 2;
    expect(await h.internals.selfLink.connect("sb-1")).toBe(true);
    const codes = vm.calls.filter((c) => c.tag === "peerLinks.link").map((c) => c.payload.pairingCode);
    expect(new Set(codes).size).toBe(3);
    const other = addVm(h, "sb-2");
    other.failLinks = 99;
    expect(await h.internals.selfLink.connect("sb-2")).toBe(false);
    expect(h.state.getHubSandbox("sb-2")!.phase).toBe("running");
  });

  test("the rolling expiry moves on with use, like any peer link's", async () => {
    const h = makeHub({ enabled: true });
    const { token } = await linkedVm(h);
    h.state.updateHubSandbox("sb-1", (s) => (s.selfLink = { ...s.selfLink!, expiresAt: new Date(Date.now() + 86_400_000).toISOString() }));
    const res = await h.call(forwarded("/mcp", { token, body: toolCall("t3_project_list") }));
    expect(Date.parse(res.headers.get("t3-link-expires-at")!)).toBeGreaterThan(Date.now() + (PEER_LINK_TOKEN_TTL_SECS - 60) * 1000);
    h.state.updateHubSandbox("sb-1", (s) => (s.selfLink = { ...s.selfLink!, expiresAt: new Date(Date.now() - 1).toISOString() }));
    expect(await listStatus(h, token)).toBe(401);
  });
});

describe("a self-link token's life", () => {
  test.each([undefined, "https://relay.example.test:8443"])("renews the self-link on wake and forwards to the Hub with pairing origin %s", async (pairingOrigin) => {
    const h = makeHub({ enabled: true }, { pairingOrigin });
    const first = (await linkedVm(h)).token;
    await h.hub.sleepHubSandbox("sb-1", { reason: "test" });
    expect(h.state.getHubSandbox("sb-1")).toMatchObject({ phase: "sleeping", selfLink: { tokenHash: null } });
    // T3 takes a 401 as final and would fail the tasks the chat had delegated
    const asleep = await tool(h, first, "t3_project_list");
    expect([asleep.status, asleep.value]).toEqual([503, { error: "link_renewing" }]);

    await h.hub.wakeHubSandbox("sb-1");
    expect(await h.internals.selfLink.connect("sb-1")).toBe(true);
    const second = h.vms.get("sb-1")!.token;
    expect(second).not.toBe(first);
    expect([await listStatus(h, first), await listStatus(h, second)]).toEqual([503, 200]);
    expect(h.provider.bootSecrets.at(-1)!.selfLink).toEqual({ port: SELF_LINK_PORT, origin: pairingOrigin ?? `https://${HUB_HOST}` });
  });

  test("ends with the VM's deletion, already while it is being deleted", async () => {
    const h = makeHub({ enabled: true });
    const { token } = await linkedVm(h);
    const during: number[] = [];
    h.provider.delete = async () => void during.push(await listStatus(h, token));
    await h.hub.destroyHubSandbox("sb-1", "test");
    expect(during[0]).toBe(401);
    expect(await listStatus(h, token)).toBe(401);
  });

  test("whatever stops a VM, its record never keeps a live token, also across a restart of Sentinel", async () => {
    const dir = tempDir();
    const h = makeHub({ enabled: true }, { dir });
    const running = await linkedVm(h, "sb-run");
    const stopped = await linkedVm(h, "sb-stop");
    h.state.updateHubSandbox("sb-stop", (s) => (s.phase = "sleeping"));
    expect(h.state.getHubSandbox("sb-stop")!.selfLink).toMatchObject({ tokenHash: null, previousTokenHash: hashToken(stopped.token), expiresAt: null });
    const again = makeHub({ enabled: true }, { dir });
    expect([await listStatus(again, running.token), await listStatus(again, stopped.token)]).toEqual([200, 503]);
  });

  test("an open chat stream ends with the VM's sleep", async () => {
    const h = makeHub({ enabled: true });
    const { token } = await linkedVm(h);
    (h.hub as unknown as { peerThreadRead: unknown }).peerThreadRead = () => ({ kind: "local", projection: { thread: { id: "t" } } });
    const res = await h.call(forwarded("/api/links/thread/stream?thread=thread-sb-1", { token }));
    expect([res.status, h.internals.peerLinkHttp.streamCount()]).toEqual([200, 1]);
    await h.hub.sleepHubSandbox("sb-1", { reason: "test" });
    expect(h.internals.peerLinkHttp.streamCount()).toBe(0);
  });

  test("a code is good once, for its own VM, and only where self-links sign in", async () => {
    const h = makeHub({ enabled: true });
    const vm = await linkedVm(h);
    const used = String(vm.calls.find((c) => c.tag === "peerLinks.link")!.payload.pairingCode);
    expect(await signIn(h.call, used, "full-access")).toMatchObject({ error: expect.stringContaining("already used") });
    const people = h.hub.getAuth().newPairingCode({ purpose: "peer-link", access: "full-access" }).code;
    expect(await signIn(h.call, people, "full-access")).toMatchObject({ error: expect.stringContaining("unknown") });
    // A VM that stops between redeeming its code and asking for the token gets none
    const late = addVm(h, "sb-late");
    const reach = async (req: Request) => {
      if (new URL(req.url).pathname === "/oauth/mcp/token") h.state.updateHubSandbox("sb-late", (s) => (s.phase = "sleeping"));
      return h.call(req);
    };
    (late as unknown as { reach: typeof reach }).reach = reach;
    expect(await h.internals.selfLink.connect("sb-late")).toBe(false);
    expect(h.state.getHubSandbox("sb-late")!.selfLink!.tokenHash).toBeNull();
  });

  test("made-up tokens are rate-limited apart from devices; a waking VM's old token never counts", async () => {
    const h = makeHub({ enabled: true }, { rateLimiter: new AuthRateLimiter() });
    const old = (await linkedVm(h)).token;
    await h.hub.sleepHubSandbox("sb-1", { reason: "test" });
    for (let i = 0; i < 20; i++) expect(await listStatus(h, old)).toBe(503);
    for (let i = 0; i < 15; i++) expect(await listStatus(h, `guess-${i}`)).toBe(401);
    expect(await listStatus(h, "guess")).toBe(429);
    h.state.updateHub((hub) => hub.clients.push({ id: "d", tokenHash: hashToken("device"), label: "d", pairedAt: "", lastSyncedSandboxId: null }));
    const device = await h.call(new Request("http://hub.test/mcp", { method: "POST", headers: { host: HUB_HOST, authorization: "Bearer device" }, body: JSON.stringify(toolCall("t3_project_list")) }));
    expect(device.status).toBe(200);
  });
});

describe("delegating over a self-link", () => {
  test("the child names its parent on this Hub, boots as a pool subagent, and gets no self-link of its own", async () => {
    const h = makeHub({ enabled: true });
    const { token } = await linkedVm(h);
    h.provider.pool = { bootedWithoutSnapshot: () => false, traitsOf: () => undefined, rawIdOf: () => undefined, listWithCoverage: async () => ({ sandboxes: [], covers: () => false }) } as unknown as SandboxProvider["pool"];
    const delegatedFrom = { environmentId: h.hubId, threadId: "thread-sb-1", title: "Coordinator" };
    const launched = await tool(h, token, "t3_thread_launch", { projectId: h.projectIds.api, message: "Do it", delegatedFrom });
    expect(launched.isError).toBe(false);
    const child = String(launched.value.threadId);
    expect(h.state.getHub()!.threadLinkOrigins![child]).toMatchObject({ sessionId: "self-link:sb-1", delegatedFrom });
    for (let i = 0; i < 200 && h.provider.bootSecrets.length === 0; i++) await Bun.sleep(5);
    expect(h.provider.created[0]).toMatchObject({ labels: { [POOL_ROLE_LABEL]: "subagent" } });
    expect(h.provider.bootSecrets[0]).not.toHaveProperty("selfLink");
    expect(h.internals.selfLink.wantedFor([child])).toBe(false);
  });

  test("only primary chats get one: not a child of any link, nor a chat an agent launched over a self-link", () => {
    const h = makeHub({ enabled: true });
    const origin = (sessionId: string, delegated = false) => ({ sessionId, label: "x", access: "full-access" as const, ...(delegated ? { delegatedFrom: { environmentId: "e", threadId: "t", title: "p" } } : {}) });
    h.state.updateHub((hub) => {
      hub.threadLinkOrigins = { child: origin("laptop", true), fromLaptop: origin("laptop"), fromChat: origin("self-link:sb-1") };
    });
    expect(["mine", "fromLaptop", "child", "fromChat"].map((id) => h.internals.selfLink.wantedFor([id]))).toEqual([true, true, false, false]);
  });
});

describe("what people see of it", () => {
  test("linked environments list the links someone made, never the self-link, and remember none of it", async () => {
    const h = makeHub({ enabled: true });
    const vms = [await linkedVm(h, "sb-1"), await linkedVm(h, "sb-2")];
    vms[0]!.otherLinks = [{ environmentId: "laptop", label: "Laptop", access: "full-access", status: "reachable" }];
    const list = (await rpc(h.internals.peerLinks, "peerLinks.list", {})) as { links: unknown[] };
    expect(list.links).toEqual(vms[0]!.otherLinks);
    expect(await rpc(h.internals.peerLinks, "peerLinks.names", {})).toEqual({ links: [{ environmentId: "laptop", label: "Laptop" }] });
    expect(h.state.getHub()!.peerOwners).toEqual([{ source: "sb-1", environmentId: "laptop", label: "Laptop" }]);
  });

  test("a chat is not offered to move to the Hub it is on, and the forwarder is no local server", async () => {
    const h = makeHub({ enabled: true });
    const vm = await linkedVm(h);
    vm.answers["threadHandoff.options"] = { _tag: "Success", value: { options: [{ environmentId: h.aliasId, label: "Cloud" }, { environmentId: "laptop", label: "Laptop" }] } };
    expect(await rpc(h.internals.handoffs, "threadHandoff.options", { threadId: "thread-sb-1" })).toEqual({ options: [{ environmentId: "laptop", label: "Laptop" }] });
    h.internals.handleDiscoveredServersChunk("sb-1", [{ servers: [{ port: SELF_LINK_PORT }, { port: 5173 }] }]);
    expect(h.internals.discoveredServersBySandbox.get("sb-1")!.servers).toEqual([{ port: 5173 }]);
  });
});

describe("with the setting off", () => {
  test("nothing changes: no forwarder, no record, no route", async () => {
    const h = makeHub();
    addVm(h, "sb-1", { selfLink: undefined });
    expect(h.internals.selfLink.wantedFor(["thread-sb-1"])).toBe(false);
    expect(await h.internals.selfLink.connect("sb-1")).toBe(false);
    expect((await h.call(forwarded("/.well-known/t3/environment"))).status).toBe(404);
    await h.hub.sleepHubSandbox("sb-1", { reason: "test" });
    await h.hub.wakeHubSandbox("sb-1");
    expect(h.state.getHubSandbox("sb-1")!.selfLink).toBeUndefined();
    for (const boot of h.provider.bootSecrets) expect(boot).not.toHaveProperty("selfLink");
    expect(h.vms.get("sb-1")!.calls.filter((c) => c.tag.startsWith("peerLinks."))).toEqual([]);
  });
});

describe("the VM's forwarder (scripts/watchdog.mjs)", () => {
  const script = loadWatchdogDeclarations<{ SELF_LINK_HEADER: string; createLinkForwarder(cfg: { origin: string; mark: Record<string, string> }): Server }>(
    ["SELF_LINK_HEADER", "SHARED_PEER_HEADER", "LINK_ROUTES", "LINK_DROPPED_HEADERS", "createLinkForwarder"],
    { createServer, httpRequest, httpsRequest },
  );
  const listen = async (server: Server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => (server.closeAllConnections(), void server.close()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  test("passes T3's link routes to the Hub with the mark on them, answers streaming, and nothing else through", async () => {
    expect(script.SELF_LINK_HEADER).toBe(SELF_LINK_HEADER);
    const seen: Array<{ url: string; headers: Record<string, unknown>; body: string }> = [];
    const hub = await listen(
      createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        seen.push({ url: `${req.method} ${req.url}`, headers: req.headers, body });
        res.writeHead(req.url === "/mcp" ? 200 : 503, { "mcp-session-id": "s1" });
        res.write("first ");
        setTimeout(() => res.end("second"), 5);
      }),
    );
    const base = await listen(script.createLinkForwarder({ origin: hub, mark: { [SELF_LINK_HEADER]: "1" } }));
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}", headers: { authorization: "Bearer t", "x-forwarded-for": "spoofed", cookie: "a=b", [SELF_LINK_HEADER]: "spoofed" } });
    expect([res.status, res.headers.get("mcp-session-id"), await res.text()]).toEqual([200, "s1", "first second"]);
    expect(seen[0]).toMatchObject({ url: "POST /mcp", body: "{}", headers: { authorization: "Bearer t", [SELF_LINK_HEADER]: "1", host: new URL(hub).host } });
    for (const gone of ["x-forwarded-for", "cookie"]) expect(seen[0]!.headers).not.toHaveProperty(gone);
    // The Hub's own status reaches T3 as it is
    expect((await fetch(`${base}/api/links/thread/item?thread=t&item=i`)).status).toBe(503);
    expect(seen[1]!.url).toBe("GET /api/links/thread/item?thread=t&item=i");

    seen.length = 0;
    for (const [method, path] of [["POST", "/api/peer-link/client-pairing"], ["GET", "/mcp"], ["GET", "/"], ["POST", "/oauth/token"], ["GET", "/mcp/../api/auth/session"], ["GET", "/constructor"]] as const) {
      expect([path, (await fetch(base + path, { method })).status]).toEqual([path, 404]);
    }
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { origin: "http://localhost:3000" } })).status).toBe(403);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { host: "rebound.example.com" } })).status).toBe(403);
    expect(seen).toEqual([]);
  });

  test("answers 502 while the Hub cannot be reached, which T3 tries again", async () => {
    const base = await listen(script.createLinkForwarder({ origin: "http://127.0.0.1:1", mark: {} }));
    const res = await fetch(`${base}/.well-known/t3/environment`);
    expect([res.status, await res.json()]).toEqual([502, { error: "hub_unreachable" }]);
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHmac } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashToken } from "./auth.ts";
import type { SentinelConfig } from "./config.ts";
import { HubServer } from "./hub.ts";
import { SHARED_PEER_HEADER, SHARED_PEER_SLOTS, type HubSharedPeers } from "./hub-shared-peers.ts";
import { LifecycleManager } from "./lifecycle.ts";
import type { ExecResult, ExposedEndpoint, ResumeResult, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { AuthRateLimiter } from "./security.ts";
import { StateStore } from "./state.ts";
import { eventually, LiveT3, LIVE_MODEL, LIVE_T3_BIN, RpcClient } from "./testing/live-t3.ts";
import { loadWatchdogDeclarations } from "./testing/watchdog-script.ts";

/**
 * `hub.sharedPeerLinks` end to end: a Hub, its chat VMs and someone's own computer, where every T3 is a
 * real one and the forwarder is the watchdog's. Only the sandbox provider stands in: a "VM" is a `t3`
 * process that is frozen while it sleeps. `T3_LIVE_TESTS=1 bun test src/hub-shared-peers.live.test.ts`.
 */

const DEVICE_TOKEN = "device-token-of-a-person";

const watchdog = loadWatchdogDeclarations<{
  createLinkForwarder(cfg: { origin: string; mark: Record<string, string> }): Server;
  sharedPeerForwarders(cfg: { basePort: number; count: number; origin: string }, sandboxId: string, secret: string): Array<{ port: number; origin: string; mark: Record<string, string> }>;
}>(["SELF_LINK_HEADER", "SHARED_PEER_HEADER", "LINK_ROUTES", "LINK_DROPPED_HEADERS", "createLinkForwarder", "sharedPeerForwarders"], {
  createServer,
  httpRequest,
  httpsRequest,
  createHmac,
});

interface Vm {
  t3: LiveT3;
  forwarders: Server[];
  boots: Array<Record<string, any>>;
}

/** VMs that are local `t3` processes, started beforehand and handed out in order. */
class ProcessProvider implements SandboxProvider {
  readonly name = "processes";
  readonly capabilities = new Set(["pause", "snapshots"] as const);
  readonly vms = new Map<string, Vm>();
  ready: LiveT3[] = [];

  async create(): Promise<string> {
    const t3 = this.ready.shift();
    if (!t3) throw new Error("no VM left");
    const id = `vm-${this.vms.size + 1}`;
    this.vms.set(id, { t3, forwarders: [], boots: [] });
    return id;
  }
  async info(id: string): Promise<SandboxInfo> {
    return { id, name: id, state: "running", stoppedAt: null };
  }
  async list(): Promise<SandboxInfo[]> {
    return Promise.all([...this.vms.keys()].map((id) => this.info(id)));
  }
  async delete(id: string): Promise<void> {
    const vm = this.vms.get(id)!;
    for (const server of vm.forwarders) (server.closeAllConnections(), server.close());
    await vm.t3.shutDown();
  }
  async exposePort(id: string): Promise<ExposedEndpoint> {
    return { url: this.vms.get(id)!.t3.url };
  }
  async exec(id: string, cmd: string): Promise<ExecResult> {
    return { exitCode: 0, stdout: await this.execOk(id, cmd), stderr: "" };
  }
  async execOk(id: string, cmd: string): Promise<string> {
    if (!cmd.includes("provision-base.sh")) return cmd.includes("not-a-repository") ? JSON.stringify({ status: "skipped", reason: "not-a-repository" }) : "";
    const { t3 } = this.vms.get(id)!;
    return JSON.stringify({ t3Version: "t3 v0.1.0", environmentId: t3.environmentId, upstreamToken: t3.token });
  }
  /** What the watchdog does on its start with the configuration it was given. */
  async upload(id: string, from: string, to: string): Promise<void> {
    if (!to.endsWith("boot-secrets.json")) return;
    const boot = JSON.parse(readFileSync(from, "utf8"));
    const vm = this.vms.get(id)!;
    vm.boots.push(boot);
    for (const server of vm.forwarders.splice(0)) (server.closeAllConnections(), server.close());
    if (!boot.sharedPeers) return;
    for (const cfg of watchdog.sharedPeerForwarders(boot.sharedPeers, boot.sandboxId, boot.watchdogSecret)) {
      const server = watchdog.createLinkForwarder(cfg);
      await new Promise<void>((resolve) => server.listen(cfg.port, "127.0.0.1", resolve));
      vm.forwarders.push(server);
    }
  }
  async pause(id: string): Promise<void> {
    this.vms.get(id)!.t3.pause();
  }
  async resume(id: string): Promise<ResumeResult> {
    this.vms.get(id)!.t3.resume();
    return "resumed";
  }
  async saveSnapshot(): Promise<void> {}
  async listSnapshots(): Promise<string[]> {
    return ["base-t3", "env-app"];
  }
}

describe.skipIf(!LIVE_T3_BIN)("a computer shared with every chat of a Hub (live t3)", () => {
  const dir = mkdtempSync(join(tmpdir(), "t3-hub-live-"));
  const stateDir = join(dir, "state");
  const workdir = join(dir, "app");
  const provider = new ProcessProvider();
  let state: StateStore;
  let hub: HubServer;
  let shared: HubSharedPeers;
  let server: ReturnType<typeof Bun.serve>;
  let app: RpcClient;
  let mac: LiveT3;
  let macProject: string;
  let macThread: string;
  let hubId: string;
  let one: { sandboxId: string; threadId: string; t3: LiveT3 };
  let two: { sandboxId: string; threadId: string; t3: LiveT3 };
  /** Everything a T3 listed in `dir` or a VM could find the Hub's own token in is searched for it. */
  let hubToken: string;
  let origin: string;

  const linkHash = (sandboxId: string) => state.getHubSandbox(sandboxId)?.sharedPeers?.links.find((l) => l.environmentId === mac.environmentId)?.tokenHash;
  const vmLinks = async (vm: { t3: LiveT3 }) => (await vm.t3.rpc.ok("peerLinks.names")).links.map((l: { environmentId: string }) => l.environmentId);

  /** A chat a person starts in the app, on a VM of its own. */
  async function startChat(title: string): Promise<{ sandboxId: string; threadId: string; t3: LiveT3 }> {
    const threadId = crypto.randomUUID();
    await app.ok("orchestration.launchThread", {
      commandId: crypto.randomUUID(),
      threadId,
      projectId: state.getHub()!.projectIds.app,
      title,
      modelSelection: LIVE_MODEL,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { text: `hello from ${title}`, attachments: [] },
    });
    const sb = await eventually(`the VM of ${title}`, () => state.listHubSandboxes().find((s) => s.threadIds.includes(threadId) && s.phase === "running"));
    const { t3 } = provider.vms.get(sb.sandboxId)!;
    await eventually(`the first answer in ${title}`, async () => (await t3.messages(threadId)).some((m) => m.role === "assistant" && m.text.includes(`hello from ${title}`)));
    return { sandboxId: sb.sandboxId, threadId, t3 };
  }

  beforeAll(async () => {
    mkdirSync(workdir, { recursive: true });
    const config: SentinelConfig = {
      domain: "example.com",
      controlHost: "ctrl.example.com",
      listenHost: "127.0.0.1",
      listenPort: 0,
      stateDir,
      controlSecret: "ctrl-secret",
      t3: { version: "0.1.0", channel: "stable", autoUpdateOnWake: false },
      boat: { defaultSize: "default", baseSnapshot: "base-t3", sleepAfterSecs: 600, archiveGraceSecs: 20, deleteWhen: "archived", archiveAction: "delete", settleAction: "park", reaperIntervalSecs: 300, maxSleepingHours: 0, sandboxPrefix: "t3s-", injectFiles: [] },
      wakePolicy: "manual",
      slots: [],
      hub: { host: "hub.example.com", label: "Cloud", maxSandboxes: 5, sharedPeerLinks: { enabled: true, allowLoopback: true } },
      projects: { app: { kind: "local", snapshot: "env-app", workdir } },
    };
    state = new StateStore(stateDir, config);
    hubId = state.ensureHub("Cloud", ["app"]).environmentId;
    state.updateHub((h) => h.clients.push({ id: "device", tokenHash: hashToken(DEVICE_TOKEN), label: "Phone", pairedAt: new Date().toISOString(), lastSyncedSandboxId: null }));
    const [computer, ...vms] = await Promise.all([LiveT3.start("Studio"), ...[1, 2, 3].map(() => LiveT3.start("Cloud", hubId))]);
    mac = computer;
    provider.ready = vms;
    hub = new HubServer(config, state, provider, new LifecycleManager(config, state, provider), undefined, new AuthRateLimiter());
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 255,
      fetch: (req, srv) => hub.handleHttp(req, srv as never),
      websocket: { open: hub.onWsOpen.bind(hub), message: hub.onWsMessage.bind(hub), close: hub.onWsClose.bind(hub) } as never,
    });
    shared = (hub as unknown as { sharedPeers: HubSharedPeers }).sharedPeers;
    // All "VMs" share this machine's loopback, so each gets ports of its own
    let basePort = 0;
    origin = `http://127.0.0.1:${server.port}`;
    shared.forwarderConfig = () => ({ basePort: (basePort = basePort ? basePort + SHARED_PEER_SLOTS : 20_000 + Math.floor(Math.random() * 1_000) * 8), count: SHARED_PEER_SLOTS, origin });
    shared.newRecord = () => ({ basePort, links: [] });
    shared.retryDelaysMs = [200, 500, 1_000, 2_000];
    macProject = await mac.createProject("ios-app");
    macThread = await mac.launch(macProject, "Build on the Mac", "first words");
    app = await RpcClient.open(`${origin}/ws?orchestrationProtocol=2`, { authorization: `Bearer ${DEVICE_TOKEN}` });
  }, 90_000);

  afterAll(async () => {
    app?.close();
    hub?.stop();
    server?.stop(true);
    await Promise.all([mac, ...[...provider.vms.values()].map((vm) => vm.t3), ...provider.ready].map((t3) => t3?.dispose()));
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  test("the app's own link call pairs once, and only the Hub keeps the token", async () => {
    one = await startChat("Chat one");
    // A link this chat made itself before: the VM holds the computer's real token
    await one.t3.rpc.ok("peerLinks.link", { url: mac.url, pairingCode: await mac.linkCode(), access: "full-access" });
    expect(await mac.linkedSessions()).toHaveLength(1);
    const refused = await app.call("peerLinks.link", { url: mac.url, pairingCode: "ABCDEFGHJKLM", access: "full-access" });
    expect(refused.cause?.[0]?.error).toMatchObject({ _tag: "PeerLinkError", reason: "pairing_rejected" });

    const linked = await app.ok("peerLinks.link", { url: mac.url, pairingCode: await mac.linkCode(), access: "full-access" });
    expect(linked).toMatchObject({ environmentId: mac.environmentId, label: "Studio", urls: [mac.url], access: "full-access", lastError: null });
    // The Hub's takes its place, and T3 ends the old one's session
    await eventually("the running VM's link", () => linkHash(one.sandboxId));
    await eventually("only the Hub's session", async () => (await mac.linkedSessions()).length === 1);
    const { links } = await one.t3.rpc.ok("peerLinks.list");
    expect(links).toMatchObject([{ environmentId: mac.environmentId, urls: [`http://127.0.0.1:${state.getHubSandbox(one.sandboxId)!.sharedPeers!.basePort}`] }]);

    const files = readdirSync(join(stateDir, "peer-tokens"));
    expect(files).toHaveLength(1);
    expect(statSync(join(stateDir, "peer-tokens", files[0]!)).mode & 0o777).toBe(0o600);
    hubToken = readFileSync(join(stateDir, "peer-tokens", files[0]!), "utf8");
    expect(readFileSync(join(stateDir, "state.json"), "utf8")).not.toContain(hubToken);
  }, 60_000);

  test("a VM already running and one started later are both linked, each with a token of its own", async () => {
    two = await startChat("Chat two");
    await eventually("the new VM's link", () => linkHash(two.sandboxId));
    expect(linkHash(one.sandboxId)).not.toBe(linkHash(two.sandboxId));
    for (const vm of [one, two]) {
      expect(await vmLinks(vm)).toEqual([mac.environmentId]);
      const secrets = Bun.spawnSync(["grep", "-rlaF", hubToken, vm.t3.dir]).stdout.toString();
      expect(secrets).toBe("");
      expect(JSON.stringify(provider.vms.get(vm.sandboxId)!.boots)).not.toContain(hubToken);
    }
    // One session there, whatever the number of VMs
    expect(await mac.linkedSessions()).toHaveLength(1);
  }, 60_000);

  test("the app lists the computer once, under its own id", async () => {
    const { links } = await app.ok("peerLinks.list");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ environmentId: mac.environmentId, label: "Studio", status: "reachable" });
    expect(await app.ok("peerLinks.names")).toEqual({ links: [{ environmentId: mac.environmentId, label: "Studio" }] });
    expect(mac.environmentId).not.toBe(hubId);
  });

  test("an agent lists, reads and writes to the computer's chats", async () => {
    const at = { environmentId: mac.environmentId };
    const [links, projects, threads, read, sent] = await one.t3.agentCalls(one.threadId, [
      ["t3_environment_links", {}],
      ["t3_project_list", at],
      ["t3_thread_list", { ...at, allProjects: true }],
      ["t3_thread_read", { ...at, threadId: macThread }],
      ["t3_thread_send", { ...at, threadId: macThread, message: "greetings from the cloud" }],
    ]);
    expect(links.links).toMatchObject([{ environmentId: mac.environmentId, label: "Studio", status: "reachable", access: "full-access" }]);
    expect(projects.projects).toMatchObject([{ id: macProject, title: "ios-app" }]);
    expect(JSON.stringify(threads)).toContain(macThread);
    expect(JSON.stringify(read)).toContain("ECHO first words");
    expect(sent).toMatchObject({ threadId: macThread });
    await eventually("the message on the computer", async () => (await mac.messages(macThread)).some((m) => m.text.includes("greetings from the cloud")));
  }, 40_000);

  test("delegate_task runs on the computer and its result comes back to the chat", async () => {
    const [task] = await one.t3.agentCalls(one.threadId, [
      ["delegate_task", { task: "build the app", mode: "async", target: { environmentId: mac.environmentId, projectId: macProject, providerInstanceId: LIVE_MODEL.instanceId, model: LIVE_MODEL.model } }],
    ]);
    expect(task).not.toHaveProperty("error");
    const child = await eventually("the child's answer on the computer", async () => {
      const shell = (await (await mac.request("/api/orchestration/shell")).json()) as { threads: Array<{ id: string; delegatedFrom?: unknown }> };
      return shell.threads.find((t) => t.delegatedFrom);
    });
    // The computer names the chat on this Hub, where a person can open it
    expect(child.delegatedFrom).toMatchObject({ environmentId: hubId, threadId: one.threadId });
    await eventually("the task's result in the chat", async () => {
      const exit = await one.t3.rpc.call("orchestration.getThreadProjection", { threadId: one.threadId });
      return exit.value?.subagents?.some((s: any) => s.status === "completed" && /^ECHO [\s\S]*build the app$/.test(s.result));
    });
  }, 60_000);

  test("the app reads the computer's chat from the Hub, as from any T3", async () => {
    const items: any[] = [];
    void app.call("peerLinks.subscribeThread", { environmentId: mac.environmentId, threadId: macThread }, (values) => items.push(...values));
    const snapshot = await eventually("the snapshot", () => items.find((i) => i.kind === "snapshot"));
    expect(JSON.stringify(snapshot)).toContain("greetings from the cloud");
    if (snapshot.hasMoreHistory) {
      const older = await app.ok("peerLinks.threadHistoryPage", { environmentId: mac.environmentId, threadId: macThread, cursor: snapshot.historyCursor });
      expect(JSON.stringify(older)).toContain("ECHO first words");
    }
    const { id: itemId } = snapshot.projection.turnItems.at(-1);
    expect(await app.ok("peerLinks.threadItem", { environmentId: mac.environmentId, threadId: macThread, itemId })).toMatchObject({ item: { id: itemId } });
    await mac.say(macThread, "typed at the computer");
    await eventually("the live event", () => items.some((i) => i.kind === "event" && JSON.stringify(i).includes("typed at the computer")));
    const missing = await app.call("peerLinks.subscribeThread", { environmentId: mac.environmentId, threadId: "gone" });
    expect(missing.cause?.[0]?.error).toMatchObject({ _tag: "PeerLinkThreadReadError", reason: "thread_not_found" });
    const paired = await app.ok("peerLinks.pairClient", { environmentId: mac.environmentId });
    expect(paired).toMatchObject({ type: "credential", environmentId: mac.environmentId, urls: [mac.url] });
  }, 40_000);

  test("a VM's token, taken from its disk, opens nothing anywhere else", async () => {
    const files = Bun.spawnSync(["find", one.t3.dir, "-type", "f", "-size", "-4k"]).stdout.toString().trim().split("\n");
    const token = files.map((file) => readFileSync(file, "utf8")).find((text) => hashToken(text) === linkHash(one.sandboxId))!;
    expect(token).toBeTruthy();
    const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t3_project_list", arguments: {} } });
    const attempt = (url: string, headers: Record<string, string> = {}, init: RequestInit = { method: "POST", body: call }) =>
      fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers } }).then((r) => r.status);
    expect(await attempt(`${origin}/mcp`)).toBe(401);
    expect(await attempt(`${origin}/mcp`, { [SHARED_PEER_HEADER]: `0.${"0".repeat(64)}.${one.sandboxId}` })).toBe(401);
    expect(await attempt(`${origin}/api/orchestration/shell`, {}, {})).toBe(401);
    expect(await attempt(`${origin}/api/links/thread/stream?thread=${one.threadId}`, {}, {})).toBe(401);
    expect(await attempt(`${mac.url}/mcp`)).toBe(401);
    // On the other VM's own port it is not that VM's token
    const { basePort } = state.getHubSandbox(two.sandboxId)!.sharedPeers!;
    expect(await attempt(`http://127.0.0.1:${basePort}/mcp`)).toBe(401);
    expect(await attempt(`http://127.0.0.1:${state.getHubSandbox(one.sandboxId)!.sharedPeers!.basePort}/mcp`)).not.toBe(401);
  });

  test("one chat asleep loses its access at once while the other keeps its own; waking brings a new token", async () => {
    const before = linkHash(one.sandboxId)!;
    await hub.sleepHubSandbox(one.sandboxId);
    expect(linkHash(one.sandboxId)).toBeNull();
    const [threads] = await two.t3.agentCalls(two.threadId, [["t3_thread_list", { environmentId: mac.environmentId, allProjects: true }]]);
    expect(JSON.stringify(threads)).toContain(macThread);

    await hub.wakeHubSandbox(one.sandboxId);
    const after = await eventually("the woken VM's new link", () => linkHash(one.sandboxId));
    expect(after).not.toBe(before);
    const [again] = await one.t3.agentCalls(one.threadId, [["t3_thread_list", { environmentId: mac.environmentId, allProjects: true }]]);
    expect(JSON.stringify(again)).toContain(macThread);
  }, 60_000);

  test("unlinking once ends the session there and cuts every chat off", async () => {
    expect(await app.ok("peerLinks.unlink", { environmentId: mac.environmentId })).toEqual({ removed: true, endedThere: true });
    expect([linkHash(one.sandboxId), linkHash(two.sandboxId)].filter(Boolean)).toEqual([]);
    expect(await mac.linkedSessions()).toHaveLength(0);
    expect(readdirSync(join(stateDir, "peer-tokens"))).toEqual([]);
    expect(await mac.request("/mcp", { method: "POST", body: "{}", headers: { authorization: `Bearer ${hubToken}` } }).then((r) => r.status)).toBe(401);
    expect(await app.ok("peerLinks.list")).toEqual({ links: [] });
    for (const vm of [one, two]) {
      await eventually("the VM to forget its link", async () => (await vmLinks(vm)).length === 0);
      const [answer] = await vm.t3.agentCalls(vm.threadId, [["t3_thread_list", { environmentId: mac.environmentId, allProjects: true }]]);
      expect(answer.error).toMatchObject({ code: "invalid_request" });
    }
  }, 60_000);

  test("approving an agent's own request links it for every chat, and the agent hears of it", async () => {
    const [asked] = await two.t3.agentCalls(two.threadId, [["t3_environment_link", { hint: "studio", reason: "to build there" }]]);
    expect(asked).toMatchObject({ status: "pending" });
    const answer = (pairingCode: string) =>
      app.call("peerLinks.answerRequest", { threadId: two.threadId, turnItemId: asked.turnItemId, answer: { type: "link", urls: [mac.url], access: "full-access", pairingCode } });
    expect((await answer("ABCDEFGHJKLM")).cause?.[0]?.error?.message).toContain("already used");
    expect((await answer(await mac.linkCode()))._tag).toBe("Success");
    await eventually("the agent to be told", async () => (await two.t3.messages(two.threadId)).some((m) => m.text.includes("The user linked Studio")));
    await eventually("the other chat's link", () => linkHash(one.sandboxId));
    expect(await mac.linkedSessions()).toHaveLength(1);
    const files = readdirSync(join(stateDir, "peer-tokens"));
    hubToken = readFileSync(join(stateDir, "peer-tokens", files[0]!), "utf8");
    expect(Bun.spawnSync(["grep", "-rlaF", hubToken, one.t3.dir, two.t3.dir]).stdout.toString()).toBe("");
  }, 60_000);

  test("a chat the computer delegates to the Hub gets no way back to it", async () => {
    const res = await fetch(`${origin}/api/auth/pairing-token`, { method: "POST", headers: { authorization: `Bearer ${DEVICE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ purpose: "peer-link", access: "full-access" }) });
    const { credential } = (await res.json()) as { credential: string };
    await mac.rpc.ok("peerLinks.link", { url: origin, pairingCode: credential, access: "full-access" });
    const [task] = await mac.agentCalls(macThread, [
      ["delegate_task", { task: "work in the cloud", mode: "async", target: { environmentId: hubId, projectId: state.getHub()!.projectIds.app, providerInstanceId: LIVE_MODEL.instanceId, model: LIVE_MODEL.model } }],
    ]);
    expect(task).not.toHaveProperty("error");
    const child = await eventually("the delegated chat's VM", () => state.listHubSandboxes().find((sb) => ![one.sandboxId, two.sandboxId].includes(sb.sandboxId) && sb.phase === "running"));
    const vm = provider.vms.get(child.sandboxId)!;
    await eventually("the delegated chat's answer", async () => (await vm.t3.messages(child.threadIds[0]!)).some((m) => m.role === "assistant" && m.text.includes("work in the cloud")));
    expect(child.sharedPeers).toBeUndefined();
    expect(vm.boots.some((boot) => boot.sharedPeers)).toBe(false);
    expect(await vmLinks(vm)).toEqual([]);
  }, 60_000);

  test("deleting one chat's VM ends its access and leaves the other's", async () => {
    await hub.destroyHubSandbox(one.sandboxId, "test");
    expect(state.getHubSandbox(one.sandboxId)).toBeUndefined();
    const [threads] = await two.t3.agentCalls(two.threadId, [["t3_thread_list", { environmentId: mac.environmentId, allProjects: true }]]);
    expect(JSON.stringify(threads)).toContain(macThread);
  }, 40_000);
});

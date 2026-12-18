import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashToken } from "./auth.ts";
import type { SentinelConfig } from "./config.ts";
import { HubServer, rewriteSandboxProjectIds } from "./hub.ts";
import { buildMovePreflightScript } from "./hub-handoff.ts";
import {
  PEER_HANDOFF_UPLOAD_MAX_BYTES,
  PEER_HELPER_MAX_BYTES,
  assignPeerLinkIds,
  privatePeerRoute,
  readBoundedBody,
} from "./hub-peer-links.ts";
import type { TerminalClientSocket, TerminalRpcExit } from "./hub-terminals.ts";
import { LifecycleManager } from "./lifecycle.ts";
import type { ExposedEndpoint, ExecResult, ResumeResult, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { StateStore, type HubSandboxRecord } from "./state.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string): SentinelConfig {
  return {
    domain: "boat.example.com",
    controlHost: "ctrl.boat.example.com",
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
    slots: [{ name: "boat-1", label: "Boat 1" }],
    hub: { host: "hub.boat.example.com", label: "Boat", maxSandboxes: 5 },
    projects: {
      app: { snapshot: "env-app", workdir: "/home/user/app", repo: "https://github.com/acme/app.git" },
      api: { snapshot: "env-api", workdir: "/home/user/api", repo: "https://github.com/acme/api.git" },
      notes: { snapshot: "base-t3", workdir: "/home/user/notes", kind: "local", title: "Notes" },
    },
  };
}

class FakeProvider implements SandboxProvider {
  readonly name = "fake";
  readonly capabilities = new Set(["pause", "snapshots"] as const);
  readonly appliesSizeOnResume = true;
  readonly sandboxes = new Map<string, SandboxInfo>();
  readonly created: string[] = [];
  readonly resumed: string[] = [];
  readonly execCalls: Array<{ id: string; script: string }> = [];
  execResponder: ((id: string, script: string) => ExecResult | null) | null = null;
  createGate: Promise<void> | null = null;
  upstreamUrl = "http://127.0.0.1:1";
  private seq = 1;

  async create(opts: { name: string }): Promise<string> {
    if (this.createGate) await this.createGate;
    const id = `sb-${this.seq++}`;
    this.created.push(id);
    this.sandboxes.set(id, { id, name: opts.name, state: "running", stoppedAt: null });
    return id;
  }
  async info(id: string): Promise<SandboxInfo> {
    const sandbox = this.sandboxes.get(id);
    if (!sandbox) throw new Error(`unknown sandbox ${id}`);
    return sandbox;
  }
  async list(): Promise<SandboxInfo[]> {
    return [...this.sandboxes.values()];
  }
  async delete(id: string): Promise<void> {
    this.sandboxes.delete(id);
  }
  async exposePort(): Promise<ExposedEndpoint> {
    return { url: this.upstreamUrl };
  }
  async exec(id: string, script: string): Promise<ExecResult> {
    this.execCalls.push({ id, script });
    const answered = this.execResponder?.(id, script);
    if (answered) return answered;
    if (script.includes("bash ~/.t3-sentinel/provision-base.sh")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          descriptor: {
            environmentId: "env-test",
            label: "Boat",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.0",
            orchestrationProtocolVersion: 2,
            capabilities: { repositoryIdentity: true },
          },
          authSession: { authenticated: true, scopes: ["orchestration:read"], permissions: ["orchestration:read"] },
          upstreamToken: "vm-token",
          t3Version: "t3 v0.1.0",
        }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }
  async execOk(id: string, script: string): Promise<string> {
    return (await this.exec(id, script)).stdout;
  }
  async upload(): Promise<void> {}
  async pause(id: string): Promise<void> {
    const sandbox = this.sandboxes.get(id);
    if (sandbox) sandbox.state = "stopped";
  }
  async resume(id: string): Promise<ResumeResult> {
    this.resumed.push(id);
    const sandbox = this.sandboxes.get(id);
    if (!sandbox) return "data_expired";
    sandbox.state = "running";
    return "resumed";
  }
  async saveSnapshot(): Promise<void> {}
  async listSnapshots(): Promise<string[]> {
    return ["base-t3", "env-app", "env-api"];
  }
}

type Responder = (tag: string, payload: unknown, signal?: AbortSignal) => TerminalRpcExit | Promise<TerminalRpcExit>;

class FakeBridge {
  readonly forwarded: Array<{ tag: string; payload: unknown }> = [];
  readonly calls: Array<{ tag: string; payload: unknown; signal?: AbortSignal }> = [];
  responder: Responder = () => ({ _tag: "Success", value: {} });
  forwardResponder: (tag: string, payload: unknown) => TerminalRpcExit = () => ({ _tag: "Success", value: {} });
  open = true;
  private seq = 0;

  constructor(public sandbox: HubSandboxRecord) {}

  isOpen(): boolean {
    return this.open;
  }
  async waitUntilOpen(): Promise<void> {}
  forwardToClient(clientWs: TerminalClientSocket, clientReqId: string | number, tag: string, payload: unknown): string {
    const vmPayload = rewriteSandboxProjectIds(payload, this.sandbox, "to-vm");
    this.forwarded.push({ tag, payload: vmPayload });
    const exit = this.forwardResponder(tag, vmPayload);
    const out = exit._tag === "Success" ? { _tag: "Success", value: rewriteSandboxProjectIds(exit.value, this.sandbox, "to-hub") } : exit;
    clientWs.sendText(JSON.stringify({ _tag: "Exit", requestId: clientReqId, exit: out }));
    return `fake-up-${++this.seq}`;
  }
  async callUnary(tag: string, payload: unknown, _timeoutMs?: number, signal?: AbortSignal): Promise<TerminalRpcExit> {
    this.calls.push({ tag, payload, signal });
    return this.responder(tag, payload, signal);
  }
  openStream(): string {
    return `fake-stream-${++this.seq}`;
  }
  sendInterrupt(): void {}
  stop(): void {
    this.open = false;
  }
  callsOf(tag: string) {
    return this.calls.filter((c) => c.tag === tag);
  }
}

function makeHub(provider = new FakeProvider()) {
  const cfg = makeConfig(tempDir("t3-hub-peer-handoff-"));
  const state = new StateStore(cfg.stateDir, cfg);
  const lifecycle = new LifecycleManager(cfg, state, provider);
  const hub = new HubServer(cfg, state, provider, lifecycle);
  cleanups.push(() => hub.stop());
  state.ensureHub("Boat", Object.keys(cfg.projects));
  return { cfg, state, hub, provider };
}

function internals(hub: HubServer) {
  return hub as unknown as {
    bridges: Map<string, FakeBridge>;
    threadToSandbox: Map<string, string>;
    threadShells: Map<string, Record<string, unknown>>;
    pendingThreads: Map<string, { record: { phase: string }; cancelled: boolean }>;
    projectCloneRuns: Map<string, { controller: AbortController }>;
    worktreeSetupSnapshots: Map<string, { phase: string }>;
    wakeHubSandbox: (sandboxId: string) => Promise<HubSandboxRecord>;
  };
}

function makeClient(hub: HubServer, clientId = "client-test") {
  const frames: Array<Record<string, unknown>> = [];
  const ws = {
    data: {
      kind: "hub" as const,
      clientId,
      frameParts: false,
      localStreams: new Map<string, { rawId: string | number; tag: string; payload?: unknown }>(),
      upstreamRequests: new Map<string, { sandboxId: string; upReqId: string }>(),
    },
    sendText(text: string) {
      const parsed = JSON.parse(text) as unknown;
      for (const frame of Array.isArray(parsed) ? parsed : [parsed]) {
        if (frame && typeof frame === "object") frames.push(frame as Record<string, unknown>);
      }
    },
    send(text: string) {
      this.sendText(text);
    },
    close() {},
  };
  const clientWs = ws as unknown as Parameters<HubServer["onWsMessage"]>[0];
  hub.onWsOpen(clientWs);
  const request = (id: string, tag: string, payload: unknown = {}) =>
    hub.onWsMessage(clientWs, JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  const interrupt = (id: string) => hub.onWsMessage(clientWs, JSON.stringify({ _tag: "Interrupt", requestId: id }));
  const waitExit = async (id: string, timeoutMs = 2_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const index = frames.findIndex((f) => f._tag === "Exit" && f.requestId === id);
      if (index >= 0) return frames.splice(index, 1)[0].exit as { _tag: string; value?: unknown; cause?: unknown };
      await Bun.sleep(5);
    }
    throw new Error(`timed out waiting for ${id}; frames=${JSON.stringify(frames)}`);
  };
  return { ws: clientWs, frames, request, interrupt, waitExit, close: () => hub.onWsClose(clientWs) };
}

function failError(exit: { cause?: unknown }): Record<string, unknown> {
  const cause = Array.isArray(exit.cause) ? exit.cause[0] : undefined;
  return ((cause as { error?: unknown } | undefined)?.error ?? {}) as Record<string, unknown>;
}

function seedSandbox(
  hub: HubServer,
  state: StateStore,
  sandboxId: string,
  overrides: Partial<HubSandboxRecord> = {},
  opts: { bridge?: boolean; title?: string } = {},
) {
  const now = new Date().toISOString();
  const project = overrides.project ?? "app";
  const record: HubSandboxRecord = {
    sandboxId,
    project,
    hubProjectId: state.getHub()!.projectIds[project],
    vmProjectId: `vm-${project}-${sandboxId}`,
    snapshot: "env-app",
    size: "default",
    upstreamUrl: "http://vm.invalid",
    upstreamHeaders: null,
    upstreamToken: "vm-token",
    watchdogSecret: "watchdog",
    llmToken: null,
    mcpToken: null,
    klavAgentName: null,
    threadIds: [`thread-${sandboxId}`],
    worktreePaths: [],
    phase: "running",
    createdAt: now,
    lastActiveAt: now,
    lastHeartbeatAt: now,
    sleepingSince: null,
    sleepReason: null,
    ...overrides,
  };
  state.setHubSandbox(record);
  const bridge = new FakeBridge(record);
  if (opts.bridge !== false) internals(hub).bridges.set(sandboxId, bridge);
  for (const threadId of record.threadIds) {
    internals(hub).threadToSandbox.set(threadId, sandboxId);
    internals(hub).threadShells.set(threadId, {
      id: threadId,
      projectId: record.hubProjectId,
      title: opts.title ?? `Chat on ${sandboxId}`,
      archivedAt: null,
      deletedAt: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    });
  }
  return { record, bridge };
}

function link(environmentId: string, label: string): Record<string, unknown> {
  return {
    environmentId,
    label,
    urls: [`https://${environmentId}.example`],
    access: "full-access",
    linkedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2027-01-01T00:00:00.000Z",
    lastReachedAt: null,
    lastError: null,
    status: "reachable",
  };
}

function listing(links: Array<Record<string, unknown>>): Responder {
  return (tag) =>
    tag === "peerLinks.list"
      ? { _tag: "Success", value: { links } }
      : tag === "peerLinks.names"
        ? { _tag: "Success", value: { links: links.map((l) => ({ environmentId: l.environmentId, label: l.label })) } }
        : { _tag: "Success", value: {} };
}

function addClient(state: StateStore, id: string, access?: "read-only" | "approval-required" | "full-access") {
  state.updateHub((h) => {
    h.clients.push({
      id,
      tokenHash: hashToken(`${id}-token`),
      label: id,
      pairedAt: new Date().toISOString(),
      lastSyncedSandboxId: null,
      ...(access ? { access } : {}),
    });
  });
}

// ── Pure helpers ────────────────────────────────────────────────────────────────────────────────

describe("peer link ids and the private peer route allowlist", () => {
  test("two VMs linking one destination both get a persistent link id; a lone link keeps the real id", () => {
    const owners = assignPeerLinkIds([
      { source: "sb-a", environmentId: "env-x", label: "Mac" },
      { source: "sb-b", environmentId: "env-x", label: "Mac" },
      { source: "sb-b", environmentId: "env-y", label: "Linux" },
    ]);
    expect(owners.map((o) => o.linkId)).toEqual(["env-x@sb-a", "env-x@sb-b", undefined]);
    // Ids already given stay (a stale unlink can never land on the VM that keeps the link)
    expect(assignPeerLinkIds([{ source: "sb-b", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-b" }])[0].linkId).toBe("env-x@sb-b");
  });

  test("allows only peer routes, with 50 MiB for signed handoff uploads and 16 MiB elsewhere", () => {
    expect(privatePeerRoute("POST", "/api/attachments/upload/tok_123")).toEqual({ ok: true, maxBodyBytes: 50 * 1024 * 1024 });
    expect(PEER_HANDOFF_UPLOAD_MAX_BYTES).toBe(52_428_800);
    expect(privatePeerRoute("GET", "/api/attachments/upload/tok_123")).toEqual({ ok: false, status: 404 });
    expect(privatePeerRoute("POST", "/api/attachments/upload/../x")).toEqual({ ok: false, status: 404 });
    for (const [method, path] of [
      ["GET", "/.well-known/t3/environment"],
      ["POST", "/oauth/mcp/token"],
      ["POST", "/mcp"],
      ["POST", "/api/peer-link/client-pairing"],
      ["GET", "/api/links/thread/stream"],
      ["GET", "/api/links/thread/history"],
      ["GET", "/api/links/thread/item"],
    ]) {
      expect(privatePeerRoute(method, path)).toEqual({ ok: true, maxBodyBytes: PEER_HELPER_MAX_BYTES });
    }
    expect(PEER_HELPER_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(privatePeerRoute("POST", "/api/links/thread/stream")).toEqual({ ok: false, status: 404 });
    expect(privatePeerRoute("GET", "/api/links/other")).toEqual({ ok: false, status: 404 });
    expect(privatePeerRoute("GET", "/api/orchestration/shell")).toEqual({ ok: false, status: 403 });
    expect(privatePeerRoute("POST", "/api/projects/mutate")).toEqual({ ok: false, status: 403 });
  });

  test("a bounded body read stops past its cap, also without a content-length", async () => {
    const chunked = (bytes: number) =>
      new Request("http://hub.test/x", {
        method: "POST",
        body: new ReadableStream({
          start(controller) {
            for (let sent = 0; sent < bytes; sent += 1024) controller.enqueue(new Uint8Array(Math.min(1024, bytes - sent)));
            controller.close();
          },
        }),
      });
    expect((await readBoundedBody(chunked(4096), 4096))?.byteLength).toBe(4096);
    expect(await readBoundedBody(chunked(4097), 4096)).toBeNull();
    const declared = new Request("http://hub.test/x", { method: "POST", body: "x", headers: { "content-length": "5000" } });
    expect(await readBoundedBody(declared, 4096)).toBeNull();
  });
});

// ── peerLinks.list / names ──────────────────────────────────────────────────────────────────────

describe("peerLinks.list and peerLinks.names across VMs", () => {
  test("fans out to open VMs, gives shared destinations distinct link ids, names sleeping VMs' links, and wakes nothing", async () => {
    const { hub, state, provider } = makeHub();
    const a = seedSandbox(hub, state, "sb-a", {}, { title: "Fix login" });
    const b = seedSandbox(hub, state, "sb-b", {}, { title: "API work" });
    seedSandbox(hub, state, "sb-c", { phase: "sleeping", sleepingSince: new Date().toISOString() }, { bridge: false });
    state.updateHub((h) => {
      h.peerOwners = [{ source: "sb-c", environmentId: "env-z", label: "Old laptop" }];
    });
    a.bridge.responder = listing([link("env-x", "Mac")]);
    b.bridge.responder = listing([link("env-x", "Mac"), link("env-y", "Linux box")]);
    const client = makeClient(hub);

    client.request("list", "peerLinks.list");
    const listed = await client.waitExit("list");
    expect(listed._tag).toBe("Success");
    const links = (listed.value as { links: Array<Record<string, unknown>> }).links;
    expect(links.map((l) => [l.environmentId, l.label])).toEqual([
      ["env-x@sb-a", "Mac via Fix login"],
      ["env-x@sb-b", "Mac via API work"],
      ["env-y", "Linux box"],
    ]);
    expect(links[0]).toMatchObject({ urls: ["https://env-x.example"], status: "reachable" });
    expect(state.getHub()?.peerOwners).toEqual([
      { source: "sb-a", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-a" },
      { source: "sb-b", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-b" },
      { source: "sb-b", environmentId: "env-y", label: "Linux box" },
      { source: "sb-c", environmentId: "env-z", label: "Old laptop" },
    ]);

    client.request("names", "peerLinks.names");
    const names = await client.waitExit("names");
    expect((names.value as { links: unknown[] }).links).toEqual([
      { environmentId: "env-x", label: "Mac" },
      { environmentId: "env-y", label: "Linux box" },
      { environmentId: "env-z", label: "Old laptop" },
    ]);
    expect(provider.resumed).toEqual([]);
    expect(state.getHubSandbox("sb-c")?.phase).toBe("sleeping");
  });

  test("an Interrupt (or a disconnect) aborts the fan-out and no late answer follows", async () => {
    const { hub, state } = makeHub();
    const a = seedSandbox(hub, state, "sb-a");
    const seen: AbortSignal[] = [];
    a.bridge.responder = (_tag, _payload, signal) =>
      new Promise((resolve) => {
        seen.push(signal!);
        signal!.addEventListener("abort", () => resolve({ _tag: "Failure", cause: [{ _tag: "Die", defect: "interrupted" }] }));
      });
    const client = makeClient(hub);

    client.request("slow", "peerLinks.list");
    await Bun.sleep(20);
    client.interrupt("slow");
    const exit = await client.waitExit("slow");
    expect(exit).toEqual({ _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] });
    expect(seen[0].aborted).toBe(true);
    await Bun.sleep(20);
    expect(client.frames.filter((f) => f.requestId === "slow")).toEqual([]);

    client.request("slow-2", "peerLinks.names");
    await Bun.sleep(20);
    client.close();
    expect(seen[1].aborted).toBe(true);
  });

  test("with no VM running, list is empty and names still come from remembered links", async () => {
    const { hub, state } = makeHub();
    seedSandbox(hub, state, "sb-p", { phase: "sleeping", parkedAt: new Date().toISOString() }, { bridge: false });
    state.updateHub((h) => {
      h.peerOwners = [{ source: "sb-p", environmentId: "env-x", label: "Mac" }];
    });
    const client = makeClient(hub);
    client.request("list", "peerLinks.list");
    expect((await client.waitExit("list")).value).toEqual({ links: [] });
    client.request("names", "peerLinks.names");
    expect((await client.waitExit("names")).value).toEqual({ links: [{ environmentId: "env-x", label: "Mac" }] });
  });

  test("a destroyed VM's links are forgotten", async () => {
    const { hub, state } = makeHub();
    seedSandbox(hub, state, "sb-a");
    state.updateHub((h) => {
      h.peerOwners = [{ source: "sb-a", environmentId: "env-x", label: "Mac" }];
    });
    await hub.destroyHubSandbox("sb-a", "test");
    expect(state.getHub()?.peerOwners).toEqual([]);
  });
});

// ── Linked thread reads ─────────────────────────────────────────────────────────────────────────

describe("linked thread reads", () => {
  function twoSources() {
    const env = makeHub();
    const a = seedSandbox(env.hub, env.state, "sb-a");
    const b = seedSandbox(env.hub, env.state, "sb-b");
    env.state.updateHub((h) => {
      h.peerOwners = [
        { source: "sb-a", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-a" },
        { source: "sb-b", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-b" },
      ];
    });
    return { ...env, a, b };
  }

  test("a link id reaches its own VM with the destination's real id", async () => {
    const { hub, a, b } = twoSources();
    const client = makeClient(hub);
    client.request("sub", "peerLinks.subscribeThread", { environmentId: "env-x@sb-b", threadId: "remote-1", acceptTextDeltas: true });
    await client.waitExit("sub");
    expect(b.bridge.forwarded).toEqual([
      { tag: "peerLinks.subscribeThread", payload: { environmentId: "env-x", threadId: "remote-1", acceptTextDeltas: true } },
    ]);
    expect(a.bridge.forwarded).toEqual([]);
  });

  test("a thread URL naming only the destination prefers a connected VM, else the first by sandbox id", async () => {
    const { hub, a, b } = twoSources();
    const client = makeClient(hub);
    a.bridge.open = false;
    client.request("page", "peerLinks.threadHistoryPage", { environmentId: "env-x", threadId: "remote-1", cursor: "c1" });
    await client.waitExit("page");
    expect(b.bridge.forwarded.map((f) => f.tag)).toEqual(["peerLinks.threadHistoryPage"]);

    a.bridge.open = true;
    client.request("item", "peerLinks.threadItem", { environmentId: "env-x", threadId: "remote-1", itemId: "i1" });
    await client.waitExit("item");
    expect(a.bridge.forwarded.map((f) => f.tag)).toEqual(["peerLinks.threadItem"]);
  });

  test("a VM that refuses the read is never retried under another VM's link", async () => {
    const { hub, a, b } = twoSources();
    const denied = { _tag: "PeerLinkThreadReadError", reason: "rejected", label: "Mac", message: "This link was revoked." };
    a.bridge.forwardResponder = () => ({ _tag: "Failure", cause: [{ _tag: "Fail", error: denied }] });
    const client = makeClient(hub);
    client.request("item", "peerLinks.threadItem", { environmentId: "env-x", threadId: "remote-1", itemId: "i1" });
    const exit = await client.waitExit("item");
    expect(failError(exit)).toEqual(denied);
    expect(a.bridge.forwarded).toHaveLength(1);
    expect(b.bridge.forwarded).toHaveLength(0);
  });

  test("a sleeping source is not woken for a read; an unknown destination is a typed error", async () => {
    const { hub, state, provider } = makeHub();
    seedSandbox(hub, state, "sb-s", { phase: "sleeping", sleepingSince: new Date().toISOString() }, { bridge: false });
    state.updateHub((h) => {
      h.peerOwners = [{ source: "sb-s", environmentId: "env-x", label: "Mac" }];
    });
    const client = makeClient(hub);
    client.request("asleep", "peerLinks.threadItem", { environmentId: "env-x", threadId: "remote-1", itemId: "i1" });
    expect(failError(await client.waitExit("asleep"))).toMatchObject({ _tag: "PeerLinkThreadReadError", reason: "unreachable", label: "Mac" });
    client.request("unknown", "peerLinks.threadItem", { environmentId: "env-q", threadId: "remote-1", itemId: "i1" });
    expect(failError(await client.waitExit("unknown"))).toMatchObject({ _tag: "PeerLinkThreadReadError", reason: "unknown_link", label: null });
    expect(provider.resumed).toEqual([]);
  });
});

// ── Link management ─────────────────────────────────────────────────────────────────────────────

describe("link management", () => {
  test("a device without access:write cannot manage links", async () => {
    const { hub, state } = makeHub();
    const a = seedSandbox(hub, state, "sb-a");
    addClient(state, "limited", "approval-required");
    const client = makeClient(hub, "limited");
    for (const [id, tag, payload] of [
      ["unlink", "peerLinks.unlink", { environmentId: "env-x" }],
      ["link", "peerLinks.link", { url: "https://x", pairingCode: "123", access: "read-only" }],
      ["pair-client", "peerLinks.pairClient", { environmentId: "env-x" }],
      ["pair-link", "peerLinks.pairLink", { environmentId: "env-x", access: "read-only" }],
      ["answer", "peerLinks.answerRequest", { threadId: "thread-sb-a", turnItemId: "ti", answer: { type: "decline" } }],
    ] as const) {
      client.request(id, tag, payload);
      expect(failError(await client.waitExit(id))).toEqual({
        _tag: "EnvironmentAuthorizationError",
        message: "This device cannot manage linked environments.",
        requiredScope: "access:write",
        requiredPermission: "access:write",
      });
    }
    expect(a.bridge.calls).toEqual([]);
    expect(a.bridge.forwarded).toEqual([]);
  });

  test("unlink revokes only the selected VM's link and refreshes what it holds", async () => {
    const { hub, state } = makeHub();
    const a = seedSandbox(hub, state, "sb-a");
    const b = seedSandbox(hub, state, "sb-b");
    state.updateHub((h) => {
      h.peerOwners = [
        { source: "sb-a", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-a" },
        { source: "sb-b", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-b" },
      ];
    });
    a.bridge.responder = (tag) =>
      tag === "peerLinks.unlink" ? { _tag: "Success", value: { removed: true } } : { _tag: "Success", value: { links: [] } };
    const client = makeClient(hub);

    client.request("unlink", "peerLinks.unlink", { environmentId: "env-x@sb-a" });
    expect((await client.waitExit("unlink")).value).toEqual({ removed: true });
    expect(a.bridge.callsOf("peerLinks.unlink").map((c) => c.payload)).toEqual([{ environmentId: "env-x" }]);
    expect(b.bridge.calls).toEqual([]);
    expect(state.getHub()?.peerOwners).toEqual([{ source: "sb-b", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-b" }]);

    // The stale id names a link that is gone: never the surviving VM's
    client.request("again", "peerLinks.unlink", { environmentId: "env-x@sb-a" });
    expect(failError(await client.waitExit("again"))).toMatchObject({ _tag: "PeerLinkError", reason: "unknown_link" });
    expect(b.bridge.calls).toEqual([]);
  });

  test("an id two VMs share is refused rather than guessed; a parked owner is not woken", async () => {
    const { hub, state, provider } = makeHub();
    seedSandbox(hub, state, "sb-a");
    seedSandbox(hub, state, "sb-p", { phase: "sleeping", parkedAt: new Date().toISOString() }, { bridge: false });
    state.updateHub((h) => {
      h.peerOwners = [
        { source: "sb-a", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-a" },
        { source: "sb-p", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-p" },
        { source: "sb-p", environmentId: "env-y", label: "Linux" },
      ];
    });
    const client = makeClient(hub);
    client.request("ambiguous", "peerLinks.unlink", { environmentId: "env-x" });
    expect(failError(await client.waitExit("ambiguous"))).toMatchObject({ _tag: "PeerLinkError", reason: "unknown_link" });
    client.request("parked", "peerLinks.pairClient", { environmentId: "env-y" });
    expect(failError(await client.waitExit("parked"))).toMatchObject({ _tag: "PeerLinkError", reason: "unreachable" });
    expect(provider.resumed).toEqual([]);
  });

  test("pairClient and pairLink go to the owning VM; link goes to the client's VM; answers translate link ids", async () => {
    const { hub, state } = makeHub();
    const a = seedSandbox(hub, state, "sb-a");
    const b = seedSandbox(hub, state, "sb-b");
    state.updateHub((h) => {
      h.peerOwners = [
        { source: "sb-a", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-a" },
        { source: "sb-b", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-b" },
      ];
    });
    const credential = { type: "credential", environmentId: "env-x", label: "Mac", urls: [], credential: "c", expiresAt: "2027-01-01T00:00:00.000Z" };
    b.bridge.responder = (tag) =>
      tag.startsWith("peerLinks.pair") ? { _tag: "Success", value: credential } : { _tag: "Success", value: { links: [link("env-x", "Mac")] } };
    a.bridge.responder = listing([link("env-x", "Mac")]);
    const client = makeClient(hub);

    client.request("pc", "peerLinks.pairClient", { environmentId: "env-x@sb-b" });
    expect((await client.waitExit("pc")).value).toEqual(credential);
    client.request("pl", "peerLinks.pairLink", { environmentId: "env-x@sb-b", access: "full-access" });
    expect((await client.waitExit("pl")).value).toEqual(credential);
    expect(b.bridge.calls.filter((c) => c.tag.startsWith("peerLinks.pair")).map((c) => c.payload)).toEqual([
      { environmentId: "env-x" },
      { environmentId: "env-x", access: "full-access" },
    ]);
    expect(a.bridge.calls.filter((c) => c.tag.startsWith("peerLinks.pair"))).toEqual([]);

    (hub as unknown as { lastActiveSandboxByClient: Map<string, string> }).lastActiveSandboxByClient.set("client-test", "sb-b");
    client.request("link", "peerLinks.link", { url: "https://y", pairingCode: "123", access: "read-only" });
    await client.waitExit("link");
    expect(b.bridge.callsOf("peerLinks.link")).toHaveLength(1);
    expect(a.bridge.callsOf("peerLinks.link")).toHaveLength(0);

    client.request("answer", "peerLinks.answerRequest", {
      threadId: "thread-sb-a",
      turnItemId: "ti",
      answer: { type: "use-existing", environmentId: "env-x@sb-a" },
    });
    await client.waitExit("answer");
    expect(a.bridge.forwarded).toEqual([
      { tag: "peerLinks.answerRequest", payload: { threadId: "thread-sb-a", turnItemId: "ti", answer: { type: "use-existing", environmentId: "env-x" } } },
    ]);
    expect(b.bridge.forwarded).toEqual([]);
  });

  test("answerRequest for a parked chat is a typed not_found, never a wake", async () => {
    const { hub, state, provider } = makeHub();
    seedSandbox(hub, state, "sb-p", { phase: "sleeping", parkedAt: new Date().toISOString() }, { bridge: false });
    const client = makeClient(hub);
    client.request("answer", "peerLinks.answerRequest", { threadId: "thread-sb-p", turnItemId: "ti", answer: { type: "decline" } });
    expect(failError(await client.waitExit("answer"))).toEqual({ _tag: "PeerLinkRequestError", reason: "not_found" });
    expect(provider.resumed).toEqual([]);
  });
});

// ── HTTP relay ──────────────────────────────────────────────────────────────────────────────────

describe("peer HTTP routes", () => {
  test("a 50 MiB handoff upload is accepted, a larger one refused, and peer-only paths never reach a VM", async () => {
    const { hub, state } = makeHub();
    seedSandbox(hub, state, "sb-a");
    addClient(state, "client-1");
    const client = makeClient(hub, "client-1");
    client.request("url", "attachments.createUploadUrl", {
      type: "file",
      name: "handoff.bundle",
      mimeType: "application/octet-stream",
      sizeBytes: PEER_HANDOFF_UPLOAD_MAX_BYTES,
    });
    const created = (await client.waitExit("url")).value as { relativeUrl: string };
    const server = { upgrade: () => false } as never;
    const upload = await hub.handleHttp(
      new Request(`http://hub.test${created.relativeUrl}`, { method: "POST", body: new Uint8Array(PEER_HANDOFF_UPLOAD_MAX_BYTES) }),
      server,
    );
    expect(upload?.status).toBe(204);

    const tooLarge = await hub.handleHttp(
      new Request("http://hub.test/api/attachments/upload/whatever", {
        method: "POST",
        headers: { "content-length": String(PEER_HANDOFF_UPLOAD_MAX_BYTES + 1) },
        body: "x",
      }),
      server,
    );
    expect(tooLarge?.status).toBe(413);

    const proxied: string[] = [];
    (hub as unknown as { proxyHttpToSandbox: (sb: HubSandboxRecord, req: Request) => Promise<Response> }).proxyHttpToSandbox = async (
      _sb,
      req,
    ) => {
      proxied.push(new URL(req.url).pathname);
      return new Response("vm");
    };
    // A link destination route the Hub serves itself: an interactive client's session is refused, never proxied
    const peerOnly = await hub.handleHttp(
      new Request("http://hub.test/api/links/thread/history?thread=t1&cursor=c1", { headers: { authorization: "Bearer client-1-token" } }),
      server,
    );
    expect(peerOnly?.status).toBe(401);
    expect(await peerOnly?.json()).toEqual({ error: "unauthorized" });
    const unknownPeer = await hub.handleHttp(
      new Request("http://hub.test/api/peer-link/other", { method: "POST", headers: { authorization: "Bearer client-1-token" } }),
      server,
    );
    expect(unknownPeer?.status).toBe(404);
    expect(proxied).toEqual([]);
  });
});

// ── Thread handoff ──────────────────────────────────────────────────────────────────────────────

describe("threadHandoff", () => {
  const departing = (environmentId: string) => ({
    state: "departing",
    handoffId: "handoff-1",
    environmentId,
    label: "Mac",
    confirmingImport: true,
  });

  test("start goes to the chat's VM with VM project ids, translating a link id to the real destination", async () => {
    const { hub, state } = makeHub();
    const a = seedSandbox(hub, state, "sb-a");
    seedSandbox(hub, state, "sb-b");
    state.updateHub((h) => {
      h.peerOwners = [
        { source: "sb-a", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-a" },
        { source: "sb-b", environmentId: "env-x", label: "Mac", linkId: "env-x@sb-b" },
      ];
    });
    const hubProjectId = a.record.hubProjectId;
    a.bridge.responder = (tag, payload) =>
      tag === "threadHandoff.start"
        ? { _tag: "Success", value: { state: "pending", handoffId: "handoff-1", environmentId: "env-x", label: "Mac", projectId: (payload as { projectId: string }).projectId } }
        : { _tag: "Success", value: {} };
    const client = makeClient(hub);

    client.request("start", "threadHandoff.start", { threadId: "thread-sb-a", environmentId: "env-x@sb-a", projectId: hubProjectId });
    const exit = await client.waitExit("start");
    expect(exit.value).toMatchObject({ state: "pending", handoffId: "handoff-1", projectId: hubProjectId });
    expect(a.bridge.callsOf("threadHandoff.start")[0].payload).toEqual({
      threadId: "thread-sb-a",
      environmentId: "env-x",
      projectId: a.record.vmProjectId,
    });
    expect(state.getHub()?.threadHandoffs?.["thread-sb-a"]).toMatchObject({
      sourceSandboxId: "sb-a",
      destinationEnvironmentId: "env-x",
      handoffId: "handoff-1",
    });

    a.bridge.responder = (tag) =>
      tag === "threadHandoff.options"
        ? { _tag: "Success", value: { options: [{ environmentId: "env-x", label: "Mac", projectId: a.record.vmProjectId }] } }
        : { _tag: "Success", value: {} };
    client.request("options", "threadHandoff.options", { threadId: "thread-sb-a" });
    expect((await client.waitExit("options")).value).toEqual({ options: [{ environmentId: "env-x", label: "Mac", projectId: hubProjectId }] });

    client.request("cancel", "threadHandoff.cancel", { threadId: "thread-sb-a", handoffId: "handoff-1" });
    expect((await client.waitExit("cancel"))._tag).toBe("Success");
    expect(state.getHub()?.threadHandoffs?.["thread-sb-a"]).toBeUndefined();
  });

  test("a retried start after a lost answer reports the handoff under way instead of starting another", async () => {
    const { hub, state } = makeHub();
    const a = seedSandbox(hub, state, "sb-a");
    let row: Record<string, unknown> = { id: "thread-sb-a", projectId: a.record.vmProjectId, status: "idle" };
    a.bridge.responder = (tag) => {
      if (tag === "threadHandoff.start") return { _tag: "Failure", cause: [{ _tag: "Die", defect: "Upstream VM disconnected" }] };
      if (tag === "orchestration.getThreadFamily") return { _tag: "Success", value: { snapshotSequence: 3, threads: [row] } };
      return { _tag: "Success", value: {} };
    };
    const client = makeClient(hub);

    client.request("start-1", "threadHandoff.start", { threadId: "thread-sb-a", environmentId: "env-x" });
    expect((await client.waitExit("start-1"))._tag).toBe("Failure");
    expect(state.getHub()?.threadHandoffs?.["thread-sb-a"]).toMatchObject({ destinationEnvironmentId: "env-x", handoffId: null });

    // The VM did start it: the retry reads its thread and answers with that handoff
    row = { ...row, handoff: departing("env-x") };
    client.request("start-2", "threadHandoff.start", { threadId: "thread-sb-a", environmentId: "env-x" });
    expect((await client.waitExit("start-2")).value).toEqual(departing("env-x"));
    expect(a.bridge.callsOf("threadHandoff.start")).toHaveLength(1);
    expect(state.getHub()?.threadHandoffs?.["thread-sb-a"]?.handoffId).toBe("handoff-1");

    // The VM never took it: the retry starts it
    row = { id: "thread-sb-a", projectId: a.record.vmProjectId, status: "idle" };
    a.bridge.responder = (tag) =>
      tag === "orchestration.getThreadFamily"
        ? { _tag: "Success", value: { snapshotSequence: 4, threads: [row] } }
        : { _tag: "Success", value: { state: "pending", handoffId: "handoff-2", environmentId: "env-x", label: "Mac" } };
    client.request("start-3", "threadHandoff.start", { threadId: "thread-sb-a", environmentId: "env-x" });
    expect((await client.waitExit("start-3")).value).toMatchObject({ handoffId: "handoff-2" });
    expect(a.bridge.callsOf("threadHandoff.start")).toHaveLength(2);
  });

  test("parked and expired chats are refused without a wake; options never wakes a sleeping VM, start does", async () => {
    const { hub, state, provider } = makeHub();
    seedSandbox(hub, state, "sb-p", { phase: "sleeping", parkedAt: new Date().toISOString() }, { bridge: false });
    const sleeping = seedSandbox(hub, state, "sb-s", { phase: "sleeping", sleepingSince: new Date().toISOString() }, { bridge: false });
    state.updateHub((h) => {
      h.expiredThreads = {
        "thread-gone": {
          threadId: "thread-gone",
          project: "app",
          hubProjectId: h.projectIds.app,
          sandboxId: "sb-old",
          parkedAt: null,
          expiredAt: new Date().toISOString(),
          reason: "ttl",
        },
      } as never;
    });
    const wakes: string[] = [];
    internals(hub).wakeHubSandbox = async (sandboxId) => {
      wakes.push(sandboxId);
      const woke = state.updateHubSandbox(sandboxId, (sb) => {
        sb.phase = "running";
        sb.sleepingSince = null;
      })!;
      internals(hub).bridges.set(sandboxId, sleeping.bridge);
      return woke;
    };
    sleeping.bridge.responder = () => ({ _tag: "Success", value: { state: "pending", handoffId: "h", environmentId: "env-x", label: "Mac" } });
    const client = makeClient(hub);

    client.request("parked", "threadHandoff.start", { threadId: "thread-sb-p", environmentId: "env-x" });
    expect(failError(await client.waitExit("parked"))).toMatchObject({ _tag: "ThreadHandoffError", reason: "refused" });
    client.request("expired", "threadHandoff.adopt", { threadId: "thread-gone" });
    expect(failError(await client.waitExit("expired"))).toMatchObject({ _tag: "ThreadHandoffError", reason: "refused" });
    client.request("options", "threadHandoff.options", { threadId: "thread-sb-s" });
    expect(failError(await client.waitExit("options"))).toMatchObject({ _tag: "ThreadHandoffError", reason: "refused" });
    expect(wakes).toEqual([]);

    client.request("start", "threadHandoff.start", { threadId: "thread-sb-s", environmentId: "env-x" });
    expect((await client.waitExit("start"))._tag).toBe("Success");
    expect(wakes).toEqual(["sb-s"]);
    expect(provider.resumed).toEqual([]);
  });

  test("an Interrupt during the wake ends the request without forwarding", async () => {
    const { hub, state } = makeHub();
    const sleeping = seedSandbox(hub, state, "sb-s", { phase: "sleeping", sleepingSince: new Date().toISOString() }, { bridge: false });
    let release!: () => void;
    internals(hub).wakeHubSandbox = async () => {
      await new Promise<void>((resolve) => (release = resolve));
      internals(hub).bridges.set("sb-s", sleeping.bridge);
      return state.updateHubSandbox("sb-s", (sb) => {
        sb.phase = "running";
      })!;
    };
    const client = makeClient(hub);
    client.request("adopt", "threadHandoff.adopt", { threadId: "thread-sb-s" });
    await Bun.sleep(20);
    client.interrupt("adopt");
    expect(await client.waitExit("adopt")).toEqual({ _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] });
    release();
    await Bun.sleep(20);
    expect(sleeping.bridge.calls).toEqual([]);
    expect(client.frames.filter((f) => f.requestId === "adopt")).toEqual([]);
  });

  test("a device without orchestration:operate cannot start, cancel, adopt or move", async () => {
    const { hub, state } = makeHub();
    const a = seedSandbox(hub, state, "sb-a");
    addClient(state, "viewer", "read-only");
    const client = makeClient(hub, "viewer");
    client.request("start", "threadHandoff.start", { threadId: "thread-sb-a", environmentId: "env-x" });
    expect(failError(await client.waitExit("start"))).toMatchObject({ _tag: "EnvironmentAuthorizationError", requiredScope: "orchestration:operate" });
    client.request("move", "threads.moveWorkspace", { threadId: "thread-sb-a", target: { type: "scratch" } });
    expect(failError(await client.waitExit("move"))).toMatchObject({ _tag: "EnvironmentAuthorizationError", requiredScope: "orchestration:operate" });
    expect(a.bridge.calls).toEqual([]);
    expect(a.bridge.forwarded).toEqual([]);
  });
});

// ── threads.moveWorkspace ───────────────────────────────────────────────────────────────────────

describe("threads.moveWorkspace", () => {
  test("a move within the chat's VM is the VM's, with project ids rewritten both ways", async () => {
    const { hub, state } = makeHub();
    const a = seedSandbox(hub, state, "sb-a");
    a.bridge.forwardResponder = () => ({ _tag: "Success", value: { projectId: a.record.vmProjectId, cwd: "/home/user/app" } });
    const client = makeClient(hub);
    client.request("move", "threads.moveWorkspace", { threadId: "thread-sb-a", target: { type: "project", projectId: a.record.hubProjectId } });
    expect((await client.waitExit("move")).value).toEqual({ projectId: a.record.hubProjectId, cwd: "/home/user/app" });
    expect(a.bridge.forwarded[0].payload).toEqual({ threadId: "thread-sb-a", target: { type: "project", projectId: a.record.vmProjectId } });
  });

  function crossVm(row: Record<string, unknown>) {
    const env = makeHub();
    const a = seedSandbox(env.hub, env.state, "sb-a");
    seedSandbox(env.hub, env.state, "sb-b", { project: "api" });
    const apiId = env.state.getHub()!.projectIds.api;
    const notesId = env.state.getHub()!.projectIds.notes;
    a.bridge.responder = (tag, payload) => {
      if (tag === "orchestration.getThreadFamily") {
        return { _tag: "Success", value: { snapshotSequence: 1, threads: [{ id: "thread-sb-a", projectId: a.record.vmProjectId, worktreePath: null, ...row }] } };
      }
      if (tag === "threads.moveWorkspace") {
        return { _tag: "Success", value: { projectId: (payload as { target: { projectId: string } }).target.projectId, cwd: "/home/user/api" } };
      }
      return { _tag: "Success", value: { id: apiId } };
    };
    return { ...env, a, apiId, notesId };
  }

  test("an idle chat moves to a Git project on another VM: checked, cloned and registered on its own VM", async () => {
    const { hub, provider, a, apiId, state } = crossVm({ status: "idle", activeRunId: null, archivedAt: null });
    provider.execResponder = (_id, script) => (script.includes("t3-sentinel-move:") ? { exitCode: 0, stdout: "t3-sentinel-move:ok\n", stderr: "" } : null);
    const client = makeClient(hub);
    client.request("move", "threads.moveWorkspace", { threadId: "thread-sb-a", target: { type: "project", projectId: apiId } });
    expect((await client.waitExit("move")).value).toEqual({ projectId: apiId, cwd: "/home/user/api" });
    const script = provider.execCalls.find((c) => c.script.includes("t3-sentinel-move:"))!;
    expect(script.id).toBe("sb-a");
    expect(script.script).toContain("git clone --single-branch -q 'https://github.com/acme/api.git' '/home/user/api'");
    expect(script.script).toContain("rev-parse --show-toplevel");
    expect(a.bridge.callsOf("projects.mutate")[0].payload).toMatchObject({ type: "project.create", projectId: apiId, workspaceRoot: "/home/user/api" });
    expect(a.bridge.callsOf("threads.moveWorkspace")[0].payload).toEqual({ threadId: "thread-sb-a", target: { type: "project", projectId: apiId } });
    expect(state.getHubSandbox("sb-a")?.projectIdAliases).toEqual({ [apiId]: apiId });
  });

  test("a retried cross-VM move that already happened reports it instead of moving again", async () => {
    const { hub, a, apiId } = crossVm({ status: "idle" });
    a.bridge.responder = (tag) =>
      tag === "orchestration.getThreadFamily"
        ? { _tag: "Success", value: { snapshotSequence: 2, threads: [{ id: "thread-sb-a", projectId: apiId, worktreePath: null, status: "idle" }] } }
        : { _tag: "Success", value: {} };
    const client = makeClient(hub);
    client.request("move", "threads.moveWorkspace", { threadId: "thread-sb-a", target: { type: "project", projectId: apiId } });
    expect((await client.waitExit("move")).value).toEqual({ projectId: apiId, cwd: "/home/user/api" });
    expect(a.bridge.callsOf("threads.moveWorkspace")).toEqual([]);
  });

  test("busy, subagent and plain-folder moves across VMs are refused cleanly", async () => {
    for (const [row, target, message] of [
      [{ status: "running", activeRunId: "run-1" }, "api", "busy"],
      [{ status: "idle", lineage: { relationshipToParent: "subagent" } }, "api", "subagent"],
      [{ status: "idle", handoff: { state: "departing", handoffId: "h", environmentId: "env-x", label: "Mac" } }, "api", "busy"],
      [{ status: "idle" }, "notes", "plain folder"],
    ] as const) {
      const { hub, provider, apiId, notesId, a } = crossVm(row);
      const client = makeClient(hub);
      client.request("move", "threads.moveWorkspace", { threadId: "thread-sb-a", target: { type: "project", projectId: target === "api" ? apiId : notesId } });
      const error = failError(await client.waitExit("move"));
      expect(error._tag).toBe("OrchestrationDispatchCommandError");
      expect(String(error.message)).toContain(message);
      expect(provider.execCalls.filter((c) => c.script.includes("t3-sentinel-move:"))).toEqual([]);
      expect(a.bridge.callsOf("threads.moveWorkspace")).toEqual([]);
    }
  });

  test("a source that is not a Git root is refused after the check on its VM", async () => {
    const { hub, provider, apiId, a } = crossVm({ status: "idle" });
    provider.execResponder = (_id, script) =>
      script.includes("t3-sentinel-move:") ? { exitCode: 0, stdout: "t3-sentinel-move:source-not-git\n", stderr: "" } : null;
    const client = makeClient(hub);
    client.request("move", "threads.moveWorkspace", { threadId: "thread-sb-a", target: { type: "project", projectId: apiId } });
    const error = failError(await client.waitExit("move"));
    expect(error).toMatchObject({ _tag: "OrchestrationDispatchCommandError" });
    expect(String(error.message)).toContain("not a Git repository");
    expect(a.bridge.callsOf("projects.mutate")).toEqual([]);
  });

  test("a parked chat's move never wakes its VM", async () => {
    const { hub, state, provider } = makeHub();
    seedSandbox(hub, state, "sb-p", { phase: "sleeping", parkedAt: new Date().toISOString() }, { bridge: false });
    const client = makeClient(hub);
    client.request("move", "threads.moveWorkspace", { threadId: "thread-sb-p", target: { type: "scratch" } });
    expect(failError(await client.waitExit("move"))._tag).toBe("OrchestrationDispatchCommandError");
    expect(provider.resumed).toEqual([]);
  });
});

describe("move preflight script", () => {
  async function run(script: string): Promise<string> {
    const proc = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out.trim().split("\n").pop() ?? "";
  }
  async function git(cwd: string, ...args: string[]) {
    const proc = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    expect(await proc.exited).toBe(0);
  }

  test("checks both sides are Git roots and clones a missing target", async () => {
    const root = tempDir("t3-move-preflight-");
    const source = join(root, "source");
    const origin = join(root, "origin");
    mkdirSync(source);
    mkdirSync(origin);
    await git(source, "init", "-q");
    await git(origin, "init", "-q");
    writeFileSync(join(origin, "README"), "x");
    await git(origin, "add", ".");
    await git(origin, "commit", "-qm", "init");
    mkdirSync(join(source, "sub"));
    mkdirSync(join(root, "plain"));

    expect(await run(buildMovePreflightScript(source, join(root, "clones", "api"), origin))).toBe("t3-sentinel-move:ok");
    expect(await run(buildMovePreflightScript(join(source, "sub"), join(root, "clones", "api"), origin))).toBe("t3-sentinel-move:source-not-root");
    expect(await run(buildMovePreflightScript(join(root, "plain"), join(root, "clones", "api"), origin))).toBe("t3-sentinel-move:source-not-git");
    expect(await run(buildMovePreflightScript(source, join(root, "plain"), undefined))).toBe("t3-sentinel-move:target-not-git");
    expect(await run(buildMovePreflightScript(source, join(root, "missing"), undefined))).toBe("t3-sentinel-move:target-missing");
    expect(await run(buildMovePreflightScript(source, join(root, "other"), join(root, "nope")))).toBe("t3-sentinel-move:clone-failed");
  });
});

// ── worktreeSetup.cancel ────────────────────────────────────────────────────────────────────────

describe("worktreeSetup.cancel", () => {
  function startFakeVm() {
    const rpc: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === "/ws" && srv.upgrade(req)) return undefined;
        if (url.pathname === "/api/orchestration/shell") return Response.json({ projects: [], threads: [] });
        if (url.pathname === "/api/projects/mutate") {
          return req.json().then((body) => {
            const command = body as Record<string, unknown>;
            return Response.json({ id: command.projectId, title: command.title, workspaceRoot: command.workspaceRoot });
          });
        }
        return Response.json({});
      },
      websocket: {
        message(ws, message) {
          const frame = JSON.parse(String(message)) as Record<string, unknown>;
          if (frame._tag !== "Request") return;
          rpc.push(String(frame.tag));
          if (frame.tag === "orchestration.subscribeShell") {
            ws.send(JSON.stringify({ _tag: "Chunk", requestId: frame.id, values: [{ kind: "snapshot", sequence: 1, snapshot: { projects: [], threads: [] } }] }));
            return;
          }
          if (frame.tag === "subscribeServerConfig" || frame.tag === "subscribeServerLifecycle") return;
          ws.send(JSON.stringify({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: {} } }));
        },
      },
    });
    cleanups.push(() => server.stop(true));
    return { url: `http://127.0.0.1:${server.port}`, rpc };
  }

  test("cancels a chat whose VM is still being placed, keeps it failed, and aborts no shared bake", async () => {
    const vm = startFakeVm();
    const provider = new FakeProvider();
    provider.upstreamUrl = vm.url;
    let releaseCreate!: () => void;
    provider.createGate = new Promise<void>((resolve) => (releaseCreate = resolve));
    const { hub, state } = makeHub(provider);
    const sharedBake = new AbortController();
    internals(hub).projectCloneRuns.set("shared-project", { controller: sharedBake } as never);
    const client = makeClient(hub);
    const threadId = "22222222-2222-4222-8222-222222222222";

    client.request("launch", "orchestration.launchThread", {
      commandId: "cmd-launch",
      threadId,
      projectId: state.getHub()!.projectIds.app,
      title: "Booting chat",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { messageId: "m1", text: "hello", attachments: [] },
    });
    expect((await client.waitExit("launch"))._tag).toBe("Success");
    expect(internals(hub).pendingThreads.has(threadId)).toBe(true);

    client.request("cancel", "worktreeSetup.cancel", { threadId });
    expect((await client.waitExit("cancel")).value).toEqual({ cancelled: true });
    expect(internals(hub).pendingThreads.get(threadId)?.record.phase).toBe("failed");
    expect(sharedBake.signal.aborted).toBe(false);

    client.request("again", "worktreeSetup.cancel", { threadId });
    expect((await client.waitExit("again")).value).toEqual({ cancelled: false });

    // The VM it was getting is destroyed once it exists; the chat stays, failed
    releaseCreate();
    const start = Date.now();
    while (provider.created.length === 0 || provider.sandboxes.size > 0) {
      if (Date.now() - start > 5_000) throw new Error(`VM never destroyed: ${JSON.stringify([...provider.sandboxes.keys()])}`);
      await Bun.sleep(20);
    }
    expect(vm.rpc).toContain("orchestration.subscribeShell");
    expect(vm.rpc).not.toContain("orchestration.launchThread");
    expect(internals(hub).threadShells.has(threadId)).toBe(true);
    expect(internals(hub).threadToSandbox.has(threadId)).toBe(false);
    expect(state.getHub()?.pendingLaunches?.[threadId]?.phase).toBe("failed");
    expect(String(state.getHub()?.pendingLaunches?.[threadId]?.error)).toBe("Worktree setup cancelled.");
  });

  test("forwards to the chat's live VM, and answers false with nothing to cancel", async () => {
    const { hub, state } = makeHub();
    const a = seedSandbox(hub, state, "sb-a");
    a.bridge.forwardResponder = () => ({ _tag: "Success", value: { cancelled: true } });
    const client = makeClient(hub);
    client.request("live", "worktreeSetup.cancel", { threadId: "thread-sb-a" });
    expect((await client.waitExit("live")).value).toEqual({ cancelled: true });
    expect(a.bridge.forwarded).toEqual([{ tag: "worktreeSetup.cancel", payload: { threadId: "thread-sb-a" } }]);

    client.request("none", "worktreeSetup.cancel", { threadId: "thread-unknown" });
    expect((await client.waitExit("none")).value).toEqual({ cancelled: false });
    seedSandbox(hub, state, "sb-s", { phase: "sleeping", sleepingSince: new Date().toISOString() }, { bridge: false });
    client.request("asleep", "worktreeSetup.cancel", { threadId: "thread-sb-s" });
    expect((await client.waitExit("asleep")).value).toEqual({ cancelled: false });
  });
});

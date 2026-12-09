import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveEnvironmentConfigs, type SentinelConfig } from "./config.ts";
import { createSentinelServer, type SentinelServerHandle } from "./index.ts";
import { INSTABOX_MISSING_KEY_MESSAGE } from "./providers/instabox.ts";
import type { CreateSandboxOptions, ExecResult, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { REPO_SYNC_MARKER } from "./repo-sync.ts";

const RUN_PROVISION = "bash ~/.t3-sentinel/provision-base.sh";
const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix = "t3-multi-env-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeYaml(text: string): string {
  const path = join(tempDir("t3-multi-env-yaml-"), "sentinel.yaml");
  writeFileSync(path, text);
  return path;
}

function baseYaml(environments: string): string {
  return `domain: example.com
controlHost: ctrl.example.com
listenPort: 0
stateDir: ${join(tempDir(), "state")}
controlSecret: secret
t3: { version: 0.1.0, channel: stable }
boat:
  defaultSize: default
  baseSnapshot: base-t3
  sleepAfterSecs: 600
  archiveGraceSecs: 20
  deleteWhen: archived
  archiveAction: delete
  settleAction: park
  reaperIntervalSecs: 300
  maxSleepingHours: 0
  sandboxPrefix: t3s-
slots: []
projects: {}
hub: { host: hub-defaults.example.com, label: Defaults, maxSandboxes: 7 }
${environments}`;
}


async function until(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

function authSession() {
  return {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
    scopes: ["orchestration:read", "orchestration:operate"],
    permissions: ["orchestration:read", "orchestration:operate"],
  };
}

class MiniProvider implements SandboxProvider {
  readonly capabilities = new Set(["pause", "snapshots"] as const);
  readonly creates: CreateSandboxOptions[] = [];
  readonly deleted: string[] = [];
  readonly savedSnapshots: Array<{ id: string; name: string }> = [];
  private next = 0;
  private sandboxes = new Map<string, SandboxInfo>();
  saveGate: Promise<void> | null = null;

  constructor(
    readonly name: string,
    private readonly upstreamUrl: string,
  ) {}

  async create(opts: CreateSandboxOptions): Promise<string> {
    this.creates.push({ ...opts });
    const id = `${this.name}-sb-${++this.next}`;
    this.sandboxes.set(id, { id, name: opts.name, state: "running" });
    return id;
  }
  async info(id: string): Promise<SandboxInfo> {
    return this.sandboxes.get(id) ?? { id, state: "deleted" };
  }
  async list(): Promise<SandboxInfo[]> {
    return Array.from(this.sandboxes.values());
  }
  async delete(id: string): Promise<void> {
    this.deleted.push(id);
    this.sandboxes.delete(id);
  }
  async exposePort(): Promise<{ url: string }> {
    return { url: this.upstreamUrl };
  }
  async exec(_id: string, script: string): Promise<ExecResult> {
    if (script.includes(REPO_SYNC_MARKER)) {
      return { exitCode: 0, stdout: JSON.stringify({ status: "skipped", reason: "not-a-repository" }), stderr: "" };
    }
    if (script.includes(RUN_PROVISION)) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          environmentId: `${this.name}-written-env`,
          descriptor: {
            environmentId: `${this.name}-written-env`,
            label: this.name,
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.0",
            orchestrationProtocolVersion: 2,
            capabilities: { repositoryIdentity: true },
          },
          authSession: authSession(),
          upstreamToken: `${this.name}-upstream-token`,
          t3Version: "t3 v0.1.0",
        }),
        stderr: "",
      };
    }
    if (script.includes("BAKE_CLEAN=1")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          t3Version: "t3 v0.1.0",
          descriptor: {
            environmentId: `${this.name}-template-env`,
            label: this.name,
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.0",
            orchestrationProtocolVersion: 2,
            capabilities: { repositoryIdentity: true },
          },
          authSession: authSession(),
          cleaned: true,
        }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }
  async execOk(id: string, script: string): Promise<string> {
    const result = await this.exec(id, script);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout;
  }
  async upload(): Promise<void> {}
  async pause(id: string): Promise<void> {
    const sb = this.sandboxes.get(id);
    if (sb) sb.state = "stopped";
  }
  async resume(id: string): Promise<"resumed"> {
    const sb = this.sandboxes.get(id);
    if (sb) sb.state = "running";
    return "resumed";
  }
  async saveSnapshot(id: string, name: string): Promise<void> {
    if (this.saveGate) await this.saveGate;
    this.savedSnapshots.push({ id, name });
  }
  async listSnapshots(): Promise<string[]> {
    return ["base-t3", "env-my-app"];
  }
}

function startFakeVm(tag: string) {
  const seenMethods: Array<{ tag: string; payload: unknown }> = [];
  const projectId = `vm-project-${tag}`;
  const projectRow = {
    id: projectId,
    title: "my-app",
    workspaceRoot: "/home/user/my-app",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        srv.upgrade(req);
        return undefined;
      }
      if (url.pathname === "/api/orchestration/shell") {
        return Response.json({ projects: [projectRow], threads: [] });
      }
      if (url.pathname === "/api/projects/mutate" && req.method === "POST") return Response.json({ ok: true });
      return Response.json({ ok: true, tag });
    },
    websocket: {
      message(ws, raw) {
        const frame = JSON.parse(String(raw)) as { _tag?: string; id?: string; tag?: string; payload?: Record<string, unknown> };
        if (frame._tag === "Ping") return void ws.send(JSON.stringify({ _tag: "Pong" }));
        if (frame._tag !== "Request" || !frame.id || !frame.tag) return;
        seenMethods.push({ tag: frame.tag, payload: frame.payload });
        if (frame.tag === "orchestration.subscribeShell") {
          ws.send(JSON.stringify({
            _tag: "Chunk",
            requestId: frame.id,
            values: [{ kind: "snapshot", snapshot: { schemaVersion: 2, snapshotSequence: 1, projects: [projectRow], threads: [], archivedThreads: [] } }],
          }));
          return;
        }
        if (frame.tag === "subscribeServerConfig") {
          ws.send(JSON.stringify({
            _tag: "Chunk",
            requestId: frame.id,
            values: [{ version: 1, type: "snapshot", config: { providers: [], settings: {} } }],
          }));
          return;
        }
        if (frame.tag === "subscribeServerLifecycle") {
          ws.send(JSON.stringify({ _tag: "Chunk", requestId: frame.id, values: [{ version: 1, sequence: 1, type: "ready", payload: {} }] }));
          return;
        }
        if (frame.tag === "server.getConfig") {
          ws.send(JSON.stringify({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: { providers: [], settings: {} } } }));
          return;
        }
        if (frame.tag === "orchestration.launchThread") {
          const threadId = String(frame.payload?.threadId);
          const thread = { id: threadId, projectId, title: String(frame.payload?.title ?? "Chat"), status: "running", worktreePath: `/tmp/${tag}-${threadId}` };
          ws.send(JSON.stringify({
            _tag: "Exit",
            requestId: frame.id,
            exit: { _tag: "Success", value: { threadId, projection: { thread }, resumed: false, sequence: 2 } },
          }));
          ws.send(JSON.stringify({ _tag: "Chunk", requestId: "hub-shell", values: [{ kind: "thread.updated", sequence: 2, location: "active", thread }] }));
          return;
        }
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seenMethods, projectId, stop: () => server.stop(true) };
}

function multiConfig(stateDir: string): SentinelConfig {
  return {
    domain: "example.com",
    controlHost: "ctrl.example.com",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir,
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
    projects: {
      "my-app": {
        snapshot: "env-my-app",
        workdir: "/home/user/my-app",
        bakeCmd: "true",
      },
    },
    environments: {
      boat: {
        default: true,
        host: "boat.test.local",
        label: "Boat Env",
        provider: { type: "boat" },
        maxSandboxes: 3,
      },
      instabox: {
        host: "instabox.test.local",
        label: "InstaBox Env",
        provider: { type: "instabox", apiKey: "test-key" },
        maxSandboxes: 2,
      },
    },
  } as SentinelConfig;
}

async function pairAndConnect(handle: SentinelServerHandle, controlHost: string, host: string, env?: string) {
  const base = `http://127.0.0.1:${handle.server.port}`;
  const pair = await fetch(`${base}/api/pair${env ? `?env=${env}` : ""}`, {
    method: "POST",
    headers: { host: controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" },
    body: JSON.stringify({ slot: "hub" }),
  });
  expect(pair.status).toBe(200);
  const { code } = (await pair.json()) as { code: string };
  const token = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { host, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ subject_token: code, client_label: `client-${host}` }),
  });
  expect(token.status).toBe(200);
  const { access_token: bearer } = (await token.json()) as { access_token: string };
  const ticketRes = await fetch(`${base}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: { host, authorization: `Bearer ${bearer}` },
  });
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const ws = new WebSocket(`ws://127.0.0.1:${handle.server.port}/ws?wsTicket=${ticket}&orchestrationProtocol=2`, {
    headers: { host },
  } as unknown as string[]);
  cleanups.push(() => ws.close());
  const inbox: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error(`ws ${host} failed`)));
    ws.addEventListener("message", (event) => {
      inbox.push(JSON.parse(String(event.data)) as Record<string, unknown>);
      for (const wake of waiters.splice(0)) wake();
    });
  });
  const waitForFrame = async (pred: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
    const started = Date.now();
    while (Date.now() - started < 5_000) {
      const index = inbox.findIndex(pred);
      if (index >= 0) return inbox.splice(index, 1)[0];
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 30);
      });
    }
    throw new Error(`timed out waiting for frame on ${host}`);
  };
  const request = (id: string, tag: string, payload: unknown = {}) =>
    ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  return { ws, bearer, waitForFrame, request };
}

async function shellProjectId(client: Awaited<ReturnType<typeof pairAndConnect>>): Promise<string> {
  client.request("shell", "orchestration.subscribeShell");
  const frame = await client.waitForFrame((f) => f._tag === "Chunk" && f.requestId === "shell");
  const values = frame.values as Array<Record<string, unknown>>;
  const snapshot = values[0].snapshot as Record<string, unknown>;
  return String((snapshot.projects as Array<Record<string, unknown>>)[0].id);
}

function launchPayload(threadId: string, projectId: string) {
  return {
    commandId: `cmd-${threadId}`,
    threadId,
    projectId,
    title: `Chat ${threadId}`,
    generateTitle: true,
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: { messageId: `msg-${threadId}`, text: "hello", attachments: [] },
  };
}

describe("multi-environment config", () => {
  const validEnvironments = `environments:
  boat:
    default: true
    host: BOAT.example.com
    label: Boat
    provider: { type: boat }
  instabox:
    host: instabox.example.com
    provider: { type: instabox, apiKey: test-key }
`;

  test("parses Boat + InstaBox environments, resolves isolated state dirs, and inherits hub defaults", () => {
    const config = loadConfig(writeYaml(baseYaml(validEnvironments)));
    expect(config.environments?.boat.host).toBe("boat.example.com");
    const resolved = resolveEnvironmentConfigs(config);
    expect(resolved).toHaveLength(2);
    expect(resolved[0]).toMatchObject({ id: "boat", label: "Boat", host: "boat.example.com", isDefault: true });
    expect(resolved[0].config.stateDir).toBe(config.stateDir);
    expect(resolved[0].config.provider).toEqual({ type: "boat" });
    expect(resolved[1]).toMatchObject({ id: "instabox", host: "instabox.example.com", isDefault: false });
    expect(resolved[1].config.stateDir).toBe(join(config.stateDir, "environments", "instabox"));
    expect(resolved[1].config.provider?.type).toBe("instabox");
    expect(resolved[1].config.hub?.maxSandboxes).toBe(7);
  });

  test("a singleton config resolves as exactly the legacy root environment", () => {
    const config = loadConfig(writeYaml(baseYaml("provider: { type: boat }\n")));
    const resolved = resolveEnvironmentConfigs(config);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].config).toBe(config);
    expect(resolved[0]).toMatchObject({ id: "default", isDefault: true, host: "hub-defaults.example.com" });
  });

  test("rejects duplicate hosts, invalid ids, multiple defaults, duplicate stateDirs, and host collisions", () => {
    expect(() => loadConfig(writeYaml(baseYaml(validEnvironments.replace("instabox.example.com", "boat.example.com"))))).toThrow(/duplicates/);
    expect(() => loadConfig(writeYaml(baseYaml(validEnvironments.replace("environments:\n  boat:", "environments:\n  Bad_Id:"))))).toThrow(/Invalid environment id/);
    expect(() => loadConfig(writeYaml(baseYaml(validEnvironments.replace("host: instabox.example.com", "default: true\n    host: instabox.example.com"))))).toThrow(/at most one environment/);
    expect(() => loadConfig(writeYaml(baseYaml(validEnvironments.replace("host: instabox.example.com", "host: instabox.example.com\n    stateDir: /same\n").replace("host: BOAT.example.com", "host: BOAT.example.com\n    stateDir: /same"))))).toThrow(/stateDir/);
    expect(() => loadConfig(writeYaml(baseYaml(validEnvironments.replace("instabox.example.com", "ctrl.example.com"))))).toThrow(/collides/);
  });

  test("serve startup rejects a missing InstaBox key on a secondary environment before listening", async () => {
    const cfgPath = writeYaml(baseYaml(validEnvironments.replace("apiKey: test-key", "apiKey: \"\"")));
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), "serve"], {
      cwd: tmpdir(),
      env: { ...process.env, SENTINEL_CONFIG: cfgPath, INSTABOX_API_KEY: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    await Promise.race([proc.exited, Bun.sleep(1_500)]);
    if (proc.exitCode === null) proc.kill();
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(proc.exitCode).not.toBe(0);
    expect(stderr).toContain(INSTABOX_MISSING_KEY_MESSAGE);
    expect(stdout).not.toContain("listening on");
  });
});

describe("multi-environment Sentinel runtime", () => {
  test("routes HTTP, WebSocket RPC, watchdog, control API, and busy detection by owning environment", async () => {
    const boatVm = startFakeVm("boatvm");
    const instaVm = startFakeVm("instavm");
    const boatProvider = new MiniProvider("boat-mock", boatVm.url);
    const instaProvider = new MiniProvider("instabox-mock", instaVm.url);
    const cfg = multiConfig(tempDir());
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: boatProvider, instabox: instaProvider },
    });
    cleanups.push(() => handle.stop());
    expect(handle.defaultEnvironmentId).toBe("boat");
    expect(handle.environments.size).toBe(2);
    expect(handle.state).toBe(handle.environments.get("boat")!.state);

    const base = `http://127.0.0.1:${handle.server.port}`;
    const boatDesc = (await (await fetch(`${base}/.well-known/t3/environment`, { headers: { host: "boat.test.local" } })).json()) as Record<string, unknown>;
    const instaDesc = (await (await fetch(`${base}/.well-known/t3/environment`, { headers: { host: "instabox.test.local" } })).json()) as Record<string, unknown>;
    expect(boatDesc.label).toBe("Boat Env");
    expect(instaDesc.label).toBe("InstaBox Env");
    expect(boatDesc.environmentId).not.toBe(instaDesc.environmentId);

    const boat = await pairAndConnect(handle, cfg.controlHost, "boat.test.local");
    const insta = await pairAndConnect(handle, cfg.controlHost, "instabox.test.local", "instabox");

    boat.request("cfg-boat", "server.getConfig");
    insta.request("cfg-insta", "server.getConfig");
    expect(((await boat.waitForFrame((f) => f._tag === "Exit" && f.requestId === "cfg-boat")).exit as Record<string, unknown>)._tag).toBe("Success");
    expect(((await insta.waitForFrame((f) => f._tag === "Exit" && f.requestId === "cfg-insta")).exit as Record<string, unknown>)._tag).toBe("Success");

    const boatProject = await shellProjectId(boat);
    boat.request("launch-boat", "orchestration.launchThread", launchPayload("thread-boat", boatProject));
    expect(((await boat.waitForFrame((f) => f._tag === "Exit" && f.requestId === "launch-boat")).exit as Record<string, unknown>)._tag).toBe("Success");
    await until(() => boatProvider.creates.length === 1 && boatVm.seenMethods.some((m) => m.tag === "orchestration.launchThread"));
    expect(instaProvider.creates).toHaveLength(0);
    expect(instaVm.seenMethods.some((m) => m.tag === "orchestration.launchThread")).toBe(false);

    const instaProject = await shellProjectId(insta);
    insta.request("launch-insta", "orchestration.launchThread", launchPayload("thread-insta", instaProject));
    expect(((await insta.waitForFrame((f) => f._tag === "Exit" && f.requestId === "launch-insta")).exit as Record<string, unknown>)._tag).toBe("Success");
    await until(() => instaProvider.creates.length === 1 && instaVm.seenMethods.some((m) => m.tag === "orchestration.launchThread"));
    expect(boatProvider.creates).toHaveLength(1);
    expect(boatVm.seenMethods.filter((m) => m.tag === "orchestration.launchThread")).toHaveLength(1);
    expect(instaVm.seenMethods.filter((m) => m.tag === "orchestration.launchThread")).toHaveLength(1);

    const shellBoat = await fetch(`${base}/api/orchestration/shell`, { headers: { host: "boat.test.local", authorization: `Bearer ${boat.bearer}` } });
    const shellInsta = await fetch(`${base}/api/orchestration/shell`, { headers: { host: "instabox.test.local", authorization: `Bearer ${insta.bearer}` } });
    expect(shellBoat.status).toBe(200);
    expect(shellInsta.status).toBe(200);
    expect(JSON.stringify(await shellBoat.json())).toContain("thread-boat");
    expect(JSON.stringify(await shellInsta.json())).toContain("thread-insta");

    const authHeaders = { host: cfg.controlHost, authorization: "Bearer ctrl-secret" };
    const statusDefault = (await (await fetch(`${base}/api/status`, { headers: authHeaders })).json()) as Record<string, unknown>;
    expect(statusDefault.activeEnvironmentId).toBe("boat");
    expect((statusDefault.environments as unknown[]).length).toBe(2);
    const statusInsta = (await (await fetch(`${base}/api/status?env=instabox`, { headers: authHeaders })).json()) as Record<string, unknown>;
    expect(statusInsta.activeEnvironmentId).toBe("instabox");
    expect((statusInsta.hub as Record<string, unknown>).label).toBe("InstaBox Env");
    const unknown = await fetch(`${base}/api/status?env=nope`, { headers: authHeaders });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: string }).error).toContain("Unknown environment: nope");
    const health = (await (await fetch(`${base}/health`, { headers: { host: cfg.controlHost } })).json()) as Record<string, unknown>;
    expect(health.ok).toBe(true);
    expect((health.environments as Array<Record<string, unknown>>).map((e) => e.id).sort()).toEqual(["boat", "instabox"]);

    const boatSb = handle.environments.get("boat")!.state.listHubSandboxes()[0];
    const instaSb = handle.environments.get("instabox")!.state.listHubSandboxes()[0];
    const wrongWatchdog = await fetch(`${base}/internal/watchdog`, {
      method: "POST",
      headers: { host: cfg.controlHost, authorization: `Bearer ${instaSb.watchdogSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ slot: `hub:${boatSb.sandboxId}`, sandboxId: boatSb.sandboxId, event: "heartbeat" }),
    });
    expect(wrongWatchdog.status).toBe(401);
    const rightWatchdog = await fetch(`${base}/internal/watchdog`, {
      method: "POST",
      headers: { host: cfg.controlHost, authorization: `Bearer ${boatSb.watchdogSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ slot: `hub:${boatSb.sandboxId}`, sandboxId: boatSb.sandboxId, event: "heartbeat" }),
    });
    expect(rightWatchdog.status).toBe(200);
    expect(((await rightWatchdog.json()) as { accepted?: boolean }).accepted).toBe(true);

    let releaseSave!: () => void;
    instaProvider.saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const bake = handle.environments.get("instabox")!.lifecycle.bake("base");
    const started = Date.now();
    while (!instaProvider.creates.some((c) => c.name.includes("t3s-bake-base")) && Date.now() - started < 3_000) await Bun.sleep(10);
    expect(instaProvider.creates.some((c) => c.name.includes("t3s-bake-base"))).toBe(true);
    while (!instaProvider.savedSnapshots.length && Date.now() - started < 3_000) await Bun.sleep(10);
    expect(handle.selfUpdater!.busyReason()).toContain("[instabox]");
    releaseSave();
    await bake;
  }, 20_000);
});

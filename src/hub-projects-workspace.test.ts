import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashToken } from "./auth.ts";
import type { SentinelConfig } from "./config.ts";
import { HubServer, rewriteSandboxProjectIds } from "./hub.ts";
import type { TerminalBridge, TerminalClientSocket, TerminalRpcExit } from "./hub-terminals.ts";
import { LifecycleManager } from "./lifecycle.ts";
import type { ExposedEndpoint, ExecResult, ResumeResult, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { StateStore, normalizeProjectWorkdir, portableHomePath, type HubSandboxRecord } from "./state.ts";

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
      app: {
        snapshot: "env-app",
        workdir: "/home/user/app",
        repo: "https://github.com/acme/app.git",
      },
    },
  };
}

class FakeProvider implements SandboxProvider {
  readonly name = "fake";
  readonly capabilities = new Set(["pause", "snapshots"] as const);
  readonly appliesSizeOnResume = true;
  readonly sandboxes = new Map<string, SandboxInfo>();
  readonly created: Array<{ name: string; size: string; fromSnapshot?: string }> = [];
  readonly execCalls: Array<{ id: string; script: string }> = [];
  readonly uploads: Array<{ id: string; remotePath: string }> = [];
  readonly snapshots = new Set(["base-t3", "env-app"]);
  upstreamUrl = "http://127.0.0.1:1";
  private seq = 1;

  async create(opts: { name: string; size: string; fromSnapshot?: string }): Promise<string> {
    const id = `sb-${this.seq++}`;
    this.created.push({ name: opts.name, size: opts.size, fromSnapshot: opts.fromSnapshot });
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

  async exposePort(id: string): Promise<ExposedEndpoint> {
    return { url: this.upstreamUrl.replace(/\/$/, "") };
  }

  async exec(id: string, script: string): Promise<ExecResult> {
    this.execCalls.push({ id, script });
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
            capabilities: { repositoryIdentity: true, accessTokenRenewal: true },
          },
          authSession: {
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: ["one-time-token"],
              sessionMethods: ["bearer-access-token"],
              sessionCookieName: "t3_session",
            },
            scopes: ["orchestration:read", "orchestration:operate"],
            permissions: ["orchestration:read", "orchestration:operate"],
          },
          upstreamToken: "vm-token",
          t3Version: "t3 v0.1.0",
        }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  async execOk(id: string, script: string): Promise<string> {
    const result = await this.exec(id, script);
    if (result.exitCode !== 0) throw new Error(result.stderr || "exec failed");
    return result.stdout;
  }

  async upload(id: string, _localPath: string, remotePath: string): Promise<void> {
    this.uploads.push({ id, remotePath });
  }

  async pause(id: string): Promise<void> {
    const sandbox = this.sandboxes.get(id);
    if (sandbox) sandbox.state = "stopped";
  }

  async resume(id: string): Promise<ResumeResult> {
    const sandbox = this.sandboxes.get(id);
    if (!sandbox) return "data_expired";
    sandbox.state = "running";
    return "resumed";
  }

  async saveSnapshot(): Promise<void> {}
  async listSnapshots(): Promise<string[]> {
    return [...this.snapshots];
  }
}

function makeHub(config?: SentinelConfig, provider = new FakeProvider()) {
  const cfg = config ?? makeConfig(tempDir("t3-hub-projects-state-"));
  const state = new StateStore(cfg.stateDir, cfg);
  const lifecycle = new LifecycleManager(cfg, state, provider);
  const hub = new HubServer(cfg, state, provider, lifecycle);
  cleanups.push(() => hub.stop());
  return { cfg, state, lifecycle, hub, provider };
}

function makeClient(hub: HubServer) {
  const frames: Array<Record<string, unknown>> = [];
  const ws = {
    data: {
      kind: "hub" as const,
      clientId: "client-test",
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
  const request = (id: string | number, tag: string, payload: unknown = {}) => {
    hub.onWsMessage(clientWs, JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  };
  const waitFrame = async (pred: (frame: Record<string, unknown>) => boolean, timeoutMs = 2_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const index = frames.findIndex(pred);
      if (index >= 0) return frames.splice(index, 1)[0];
      await Bun.sleep(5);
    }
    throw new Error(`timed out waiting for frame; frames=${JSON.stringify(frames)}`);
  };
  const waitExit = async (id: string | number) => {
    const frame = await waitFrame((f) => f._tag === "Exit" && f.requestId === id);
    return frame.exit as { _tag: string; value?: unknown; cause?: unknown };
  };
  return { ws: clientWs, frames, request, waitFrame, waitExit };
}

function failError(exit: { cause?: unknown }): Record<string, unknown> {
  const cause = Array.isArray(exit.cause) ? exit.cause[0] : undefined;
  return ((cause as { error?: unknown } | undefined)?.error ?? {}) as Record<string, unknown>;
}

class FakeBridge implements TerminalBridge {
  readonly forwarded: Array<{ tag: string; payload: unknown }> = [];
  readonly unary: Array<{ tag: string; payload: unknown }> = [];
  unaryResponder: ((tag: string, payload: unknown) => TerminalRpcExit) | null = null;
  forwardResult: unknown = {};
  private open = true;
  private seq = 0;

  constructor(public sandbox: HubSandboxRecord) {}

  isOpen(): boolean {
    return this.open;
  }

  async waitUntilOpen(): Promise<void> {}

  forwardToClient(
    clientWs: TerminalClientSocket,
    clientReqId: string | number,
    tag: string,
    payload: unknown,
  ): string {
    this.forwarded.push({ tag, payload: rewriteSandboxProjectIds(payload, this.sandbox, "to-vm") });
    clientWs.sendText(
      JSON.stringify({ _tag: "Exit", requestId: clientReqId, exit: { _tag: "Success", value: this.forwardResult } }),
    );
    return `fake-up-${++this.seq}`;
  }

  async callUnary(tag: string, payload: unknown): Promise<TerminalRpcExit> {
    this.unary.push({ tag, payload });
    return this.unaryResponder?.(tag, payload) ?? { _tag: "Success", value: {} };
  }

  openStream(): string {
    return `fake-stream-${++this.seq}`;
  }

  sendInterrupt(): void {}
  stop(): void {
    this.open = false;
  }
}

function sandboxRecord(state: StateStore, overrides: Partial<HubSandboxRecord> = {}): HubSandboxRecord {
  const now = new Date().toISOString();
  const hub = state.ensureHub("Boat", ["app"]);
  const hubProjectId = hub.projectIds.app;
  return {
    sandboxId: "sb-live",
    project: "app",
    hubProjectId,
    vmProjectId: "vm-app-project",
    snapshot: "env-app",
    size: "default",
    upstreamUrl: "http://vm.invalid",
    upstreamHeaders: null,
    upstreamToken: "vm-token",
    watchdogSecret: "watchdog",
    llmToken: null,
    mcpToken: null,
    klavAgentName: null,
    threadIds: ["thread-1"],
    worktreePaths: ["/home/user/app"],
    phase: "running",
    createdAt: now,
    lastActiveAt: now,
    lastHeartbeatAt: now,
    sleepingSince: null,
    sleepReason: null,
    ...overrides,
  };
}

function seedRunningSandbox(hub: HubServer, state: StateStore, overrides: Partial<HubSandboxRecord> = {}) {
  const record = sandboxRecord(state, overrides);
  state.setHubSandbox(record);
  const bridge = new FakeBridge(record);
  (hub as unknown as { bridges: Map<string, FakeBridge> }).bridges.set(record.sandboxId, bridge);
  for (const threadId of record.threadIds) {
    (hub as unknown as { threadToSandbox: Map<string, string> }).threadToSandbox.set(threadId, record.sandboxId);
  }
  return { record, bridge };
}

async function subscribeShell(client: ReturnType<typeof makeClient>) {
  client.request("shell", "orchestration.subscribeShell");
  await client.waitFrame((f) => f._tag === "Chunk" && f.requestId === "shell");
}

describe("scratch and local projects", () => {
  test("projects.ensureScratch is idempotent, persists across restarts, broadcasts project.updated, and needs no VM", async () => {
    const { hub, state, cfg, provider } = makeHub();
    const client = makeClient(hub);
    await subscribeShell(client);

    client.request("scratch-1", "projects.ensureScratch", {});
    const first = await client.waitExit("scratch-1");
    expect(first._tag).toBe("Success");
    const projectId = String((first.value as { projectId: string }).projectId);

    client.request("scratch-2", "projects.ensureScratch", {});
    const second = await client.waitExit("scratch-2");
    expect((second.value as { projectId: string }).projectId).toBe(projectId);

    const dynamic = state.getAllProjects(cfg).scratch;
    expect(dynamic).toMatchObject({ kind: "scratch", title: "No project", workdir: "/home/user/.t3/scratch" });
    expect(provider.created).toHaveLength(0);
    expect(state.getHub()?.projectIds.scratch).toBe(projectId);

    const update = await client.waitFrame(
      (f) =>
        f._tag === "Chunk" &&
        f.requestId === "shell" &&
        (f.values as Array<Record<string, unknown>>).some(
          (item) => item.kind === "project.updated" && (item.project as { id?: string }).id === projectId,
        ),
    );
    const shellProject = (update.values as Array<Record<string, unknown>>).find((item) => item.kind === "project.updated")!
      .project as Record<string, unknown>;
    expect(shellProject.title).toBe("No project");
    expect(shellProject.projectIcon).toEqual({ kind: "lucide", name: "message-square-dashed", color: "gray" });

    client.request("server-config", "server.getConfig", {});
    const configExit = await client.waitExit("server-config");
    expect((configExit.value as Record<string, unknown>).scratchWorkspaceRoot).toBe("/home/user/.t3/scratch");
    expect((configExit.value as Record<string, unknown>).newProjectsRoot).toBe("/home/user/.t3/projects");

    const reloaded = new StateStore(cfg.stateDir, cfg);
    expect(reloaded.getAllProjects(cfg).scratch).toMatchObject({ kind: "scratch", workdir: "/home/user/.t3/scratch" });
    expect(reloaded.getHub()?.projectIds.scratch).toBe(projectId);
  });

  test("scratch and new-project roots come from a harvested server config", async () => {
    const { hub, state } = makeHub();
    state.updateHub((hubState) => {
      hubState.serverConfig = {
        scratchWorkspaceRoot: "/mnt/t3-scratch/",
        newProjectsRoot: "/mnt/t3-projects/",
      };
    });
    const client = makeClient(hub);

    client.request("scratch-custom", "projects.ensureScratch", {});
    const scratch = await client.waitExit("scratch-custom");
    expect(scratch._tag).toBe("Success");
    expect(state.getAllProjects((hub as unknown as { config: SentinelConfig }).config).scratch?.workdir).toBe("/mnt/t3-scratch");

    client.request("new-custom", "projects.createNew", { name: "Custom Root" });
    const created = await client.waitExit("new-custom");
    expect((created.value as { workspaceRoot: string }).workspaceRoot).toBe("/mnt/t3-projects/custom-root");

    client.request("config-custom", "server.getConfig", {});
    const configExit = await client.waitExit("config-custom");
    expect((configExit.value as Record<string, unknown>).scratchWorkspaceRoot).toBe("/mnt/t3-scratch/");
    expect((configExit.value as Record<string, unknown>).newProjectsRoot).toBe("/mnt/t3-projects/");
  });

  test("projects.createNew validates and slugifies names, persists, broadcasts, and creates no VM", async () => {
    const { hub, state, cfg, provider } = makeHub();
    const client = makeClient(hub);
    await subscribeShell(client);

    client.request("new-1", "projects.createNew", { name: "My Local Project!" });
    const first = await client.waitExit("new-1");
    expect(first._tag).toBe("Success");
    const created = first.value as { projectId: string; workspaceRoot: string };
    expect(created.workspaceRoot).toBe("/home/user/.t3/projects/my-local-project");
    expect(created.workspaceRoot.startsWith("/home/user/.t3/projects/")).toBe(true);

    client.request("new-2", "projects.createNew", { name: "My Local Project!" });
    const second = await client.waitExit("new-2");
    expect((second.value as { workspaceRoot: string }).workspaceRoot).toBe("/home/user/.t3/projects/my-local-project-2");

    client.request("new-empty", "projects.createNew", { name: "   " });
    const empty = await client.waitExit("new-empty");
    expect(empty._tag).toBe("Failure");
    expect(failError(empty)._tag).toBe("OrchestrationDispatchCommandError");

    expect(state.getAllProjects(cfg)["my-local-project"]).toMatchObject({
      kind: "local",
      title: "My Local Project!",
      workdir: created.workspaceRoot,
    });
    expect(provider.created).toHaveLength(0);
    await client.waitFrame(
      (f) =>
        f._tag === "Chunk" &&
        f.requestId === "shell" &&
        (f.values as Array<Record<string, unknown>>).some(
          (item) => item.kind === "project.updated" && (item.project as { id?: string }).id === created.projectId,
        ),
    );

    const reloaded = new StateStore(cfg.stateDir, cfg);
    expect(reloaded.getAllProjects(cfg)["my-local-project"]?.title).toBe("My Local Project!");
    expect(reloaded.getHub()?.projectIds["my-local-project"]).toBe(created.projectId);
  });
});

/** What an InstaBox VM reports: its login home is /data/home, which no other backend has. */
function dataHomeServerConfig(): Record<string, unknown> {
  return {
    cwd: "/data/home",
    keybindingsConfigPath: "/data/home/.t3/userdata/keybindings.json",
    observability: { logsDirectoryPath: "/data/home/.t3/userdata/logs", localTracingEnabled: false },
    scratchWorkspaceRoot: "/data/home/.t3/scratch",
    newProjectsRoot: "/data/home/.t3/projects",
  };
}

const PORTABLE_SERVER_CONFIG = {
  cwd: "/home/user",
  keybindingsConfigPath: "/home/user/.t3/userdata/keybindings.json",
  observability: { logsDirectoryPath: "/home/user/.t3/userdata/logs", localTracingEnabled: false },
  scratchWorkspaceRoot: "/home/user/.t3/scratch",
  newProjectsRoot: "/home/user/.t3/projects",
};

describe("portable home paths across pooled backends", () => {
  test("portableHomePath only rewrites the /data/home prefix", () => {
    expect(portableHomePath("/data/home")).toBe("/home/user");
    expect(portableHomePath("/data/home/.t3/scratch")).toBe("/home/user/.t3/scratch");
    for (const path of ["/data/homes/x", "/data", "/data/tmp", "/home/user/app", "/srv/data/home/x"]) {
      expect(portableHomePath(path)).toBe(path);
    }
    expect(normalizeProjectWorkdir("/data/home//app/")).toBe("/home/user/app");
  });

  test("a harvested /data/home server config is stored, served and used as /home/user", async () => {
    const { hub, state, cfg } = makeHub();
    const { record } = seedRunningSandbox(hub, state);
    (
      hub as unknown as { handleTemplatesHarvested(sb: HubSandboxRecord, t: { serverConfig: Record<string, unknown> }): void }
    ).handleTemplatesHarvested(record, { serverConfig: dataHomeServerConfig() });
    expect(state.getHub()?.serverConfig).toMatchObject(PORTABLE_SERVER_CONFIG);

    const client = makeClient(hub);
    client.request("config", "server.getConfig", {});
    expect((await client.waitExit("config")).value).toMatchObject(PORTABLE_SERVER_CONFIG);

    client.request("scratch", "projects.ensureScratch", {});
    expect((await client.waitExit("scratch"))._tag).toBe("Success");
    expect(state.getAllProjects(cfg).scratch?.workdir).toBe("/home/user/.t3/scratch");

    client.request("new", "projects.createNew", { name: "Notes" });
    expect(((await client.waitExit("new")).value as { workspaceRoot: string }).workspaceRoot).toBe("/home/user/.t3/projects/notes");
    expect(state.getAllProjects(cfg).notes?.workdir).toBe("/home/user/.t3/projects/notes");
  });

  test("a base bake's /data/home server config seeds the Hub as /home/user", () => {
    const { lifecycle, state } = makeHub();
    const seed = (serverConfig: Record<string, unknown>) =>
      (lifecycle as unknown as { seedBakedServerConfig(c: Record<string, unknown>): boolean }).seedBakedServerConfig(serverConfig);
    expect(seed(dataHomeServerConfig())).toBe(true);
    expect(state.getHub()?.serverConfig).toMatchObject(PORTABLE_SERVER_CONFIG);
  });

  test("a cached /data/home server config is served as /home/user without a restart", async () => {
    const { hub, state, cfg } = makeHub();
    state.updateHub((h) => {
      h.serverConfig = dataHomeServerConfig();
    });
    const client = makeClient(hub);
    client.request("config", "server.getConfig", {});
    expect((await client.waitExit("config")).value).toMatchObject(PORTABLE_SERVER_CONFIG);
    client.request("scratch", "projects.ensureScratch", {});
    await client.waitExit("scratch");
    expect(state.getAllProjects(cfg).scratch?.workdir).toBe("/home/user/.t3/scratch");
  });

  test("a restart heals persisted /data/home state, keeps project ids, and leaves repo projects alone", async () => {
    const cfg = makeConfig(tempDir("t3-hub-projects-state-"));
    const before = new StateStore(cfg.stateDir, cfg);
    before.addDynamicProject("scratch-local", { snapshot: "base-t3", kind: "scratch", title: "No project", workdir: "/home/user/.t3/scratch" });
    before.addDynamicProject("notes", { snapshot: "base-t3", kind: "local", title: "Notes", workdir: "/home/user/.t3/projects/notes" });
    const repoProject = { snapshot: "env-tool", repo: "https://github.com/acme/tool.git", workdir: "/data/home/tool", bakeCmd: "cd '/data/home/tool'" };
    before.addDynamicProject("tool", repoProject);
    const scratchId = before.getHub()!.projectIds["scratch-local"]!;
    const file = join(cfg.stateDir, "state.json");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.hub.serverConfig = dataHomeServerConfig();
    raw.dynamicProjects["scratch-local"].workdir = "/data/home/.t3/scratch";
    raw.dynamicProjects.notes.workdir = "/data/home/.t3/projects/notes";
    raw.hub.projectOverrides = { notes: { title: "Notes", workspaceRoot: "/data/home/.t3/projects/notes" } };
    writeFileSync(file, JSON.stringify(raw));

    const { hub, state } = makeHub(cfg);
    const client = makeClient(hub);
    client.request("scratch", "projects.ensureScratch", {});
    expect(((await client.waitExit("scratch")).value as { projectId: string }).projectId).toBe(scratchId);
    expect(state.getAllProjects(cfg)["scratch-local"]?.workdir).toBe("/home/user/.t3/scratch");

    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.hub.serverConfig).toMatchObject(PORTABLE_SERVER_CONFIG);
    expect(saved.dynamicProjects["scratch-local"].workdir).toBe("/home/user/.t3/scratch");
    expect(saved.dynamicProjects.notes.workdir).toBe("/home/user/.t3/projects/notes");
    expect(saved.hub.projectOverrides.notes.workspaceRoot).toBe("/home/user/.t3/projects/notes");
    // Its generated commands name the same folder, so the workdir must not change on its own
    expect(saved.dynamicProjects.tool).toMatchObject(repoProject);
  });

  test("VM-reported /data/home folders are adopted as /home/user and still resolve by either path", async () => {
    const { hub, state, cfg } = makeHub();
    const { record } = seedRunningSandbox(hub, state);
    const internals = hub as unknown as {
      projectsWorkspace: { handleVmProjectShell(sb: HubSandboxRecord, project: unknown): void };
      projectKeyFromWorkdir(cwd: string): string | null;
    };
    const report = (id: string, title: string, workspaceRoot: string) =>
      internals.projectsWorkspace.handleVmProjectShell(record, { id, title, workspaceRoot });

    report("vm-promoted", "Promoted", "/data/home/.t3/projects/promoted");
    expect(state.getAllProjects(cfg).promoted?.workdir).toBe("/home/user/.t3/projects/promoted");
    report("vm-promoted", "Promoted", "/data/home/.t3/projects/renamed");
    expect(state.getAllProjects(cfg).promoted?.workdir).toBe("/home/user/.t3/projects/renamed");

    // The same folder under its other name is the project the Hub already has, not a second one
    const count = Object.keys(state.getAllProjects(cfg)).length;
    report("vm-app-again", "App", "/data/home/app");
    expect(Object.keys(state.getAllProjects(cfg))).toHaveLength(count);
    expect(state.getHubSandbox(record.sandboxId)?.projectIdAliases?.["vm-app-again"]).toBe(state.getHub()!.projectIds.app);

    for (const home of ["/data/home", "/home/user"]) {
      expect(internals.projectKeyFromWorkdir(`${home}/.t3/projects/renamed/src`)).toBe("promoted");
    }
  });
});

describe("project mutations over RPC and HTTP", () => {
  test("project.update persists, broadcasts, fans out with the VM project id, and rejects managed folder moves", async () => {
    const { hub, state, cfg } = makeHub();
    const { record, bridge } = seedRunningSandbox(hub, state);
    const client = makeClient(hub);
    await subscribeShell(client);
    const hubProjectId = record.hubProjectId;

    client.request("rename", "projects.mutate", {
      type: "project.update",
      commandId: "cmd-rename",
      projectId: hubProjectId,
      title: "Renamed App",
    });
    const renamed = await client.waitExit("rename");
    expect(renamed._tag).toBe("Success");
    expect((renamed.value as Record<string, unknown>).title).toBe("Renamed App");
    expect(state.getHub()?.projectOverrides?.app?.title).toBe("Renamed App");

    const mutation = bridge.unary.find((call) => call.tag === "projects.mutate");
    expect(mutation).toBeDefined();
    expect((mutation!.payload as Record<string, unknown>).projectId).toBe(record.vmProjectId);
    expect((mutation!.payload as Record<string, unknown>).title).toBe("Renamed App");

    await client.waitFrame(
      (f) =>
        f._tag === "Chunk" &&
        f.requestId === "shell" &&
        (f.values as Array<Record<string, unknown>>).some(
          (item) =>
            item.kind === "project.updated" &&
            (item.project as { id?: string; title?: string }).id === hubProjectId &&
            (item.project as { title?: string }).title === "Renamed App",
        ),
    );

    client.request("move", "projects.mutate", {
      type: "project.update",
      commandId: "cmd-move",
      projectId: hubProjectId,
      workspaceRoot: "/home/user/elsewhere",
    });
    const moved = await client.waitExit("move");
    expect(moved._tag).toBe("Failure");
    expect(failError(moved)._tag).toBe("ProjectMutationError");
    expect(String(failError(moved).message)).toContain("folder cannot be changed");

    const unauthenticated = await hub.handleHttp(
      new Request("http://hub.test/api/projects/mutate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "project.update", commandId: "cmd-http", projectId: hubProjectId, title: "HTTP rename" }),
      }),
      { upgrade: () => false } as never,
    );
    expect(unauthenticated?.status).toBe(401);
    const unauthenticatedBody = (await unauthenticated!.json()) as Record<string, unknown>;
    expect(unauthenticatedBody._tag).toBe("EnvironmentAuthInvalidError");
    expect(unauthenticatedBody.reason).toBe("missing_credential");

    state.updateHub((hubState) => {
      hubState.clients.push({
        id: "client-1",
        tokenHash: hashToken("client-token"),
        label: "Test client",
        pairedAt: new Date().toISOString(),
        lastSyncedSandboxId: null,
      });
    });
    const authenticated = await hub.handleHttp(
      new Request("http://hub.test/api/projects/mutate", {
        method: "POST",
        headers: { authorization: "Bearer client-token", "content-type": "application/json" },
        body: JSON.stringify({ type: "project.update", commandId: "cmd-http", projectId: hubProjectId, title: "HTTP rename" }),
      }),
      { upgrade: () => false } as never,
    );
    expect(authenticated?.status).toBe(200);
    expect(((await authenticated!.json()) as Record<string, unknown>).title).toBe("HTTP rename");

    const reloaded = new StateStore(cfg.stateDir, cfg);
    expect(reloaded.getHub()?.projectOverrides?.app?.title).toBe("HTTP rename");
  });

  test("project.create over HTTP registers a local project idempotently and rejects workspace conflicts", async () => {
    const { hub, state, cfg } = makeHub();
    state.updateHub((hubState) => {
      hubState.clients.push({
        id: "client-1",
        tokenHash: hashToken("client-token"),
        label: "Test client",
        pairedAt: new Date().toISOString(),
        lastSyncedSandboxId: null,
      });
    });
    const projectId = "22222222-2222-4222-8222-222222222222";
    const command = {
      type: "project.create",
      commandId: "cmd-http-create",
      projectId,
      title: "HTTP Local",
      workspaceRoot: "/home/user/http-local",
      createWorkspaceRootIfMissing: true,
      scripts: [],
    };
    const post = (body: Record<string, unknown>) =>
      hub.handleHttp(
        new Request("http://hub.test/api/projects/mutate", {
          method: "POST",
          headers: { authorization: "Bearer client-token", "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        { upgrade: () => false } as never,
      );

    const created = await post(command);
    expect(created?.status).toBe(200);
    expect(((await created!.json()) as Record<string, unknown>).id).toBe(projectId);
    expect(state.getAllProjects(cfg)["http-local"]).toMatchObject({
      kind: "local",
      title: "HTTP Local",
      workdir: "/home/user/http-local",
    });
    expect(state.getHub()?.projectIds["http-local"]).toBe(projectId);

    const idempotent = await post(command);
    expect(idempotent?.status).toBe(200);
    const conflict = await post({ ...command, commandId: "cmd-http-conflict", projectId: "33333333-3333-4333-8333-333333333333" });
    expect(conflict?.status).toBe(400);
    const conflictBody = (await conflict!.json()) as Record<string, unknown>;
    expect(conflictBody._tag).toBe("EnvironmentRequestInvalidError");
    expect(conflictBody.code).toBe("invalid_request");
    expect(conflictBody.reason).toBe("invalid_command");
    expect(typeof conflictBody.traceId).toBe("string");
  });

  test("project.update track and untrack merge with the cached project folder list", async () => {
    const { hub, state } = makeHub();
    const client = makeClient(hub);
    const projectId = state.ensureHub("Boat", ["app"]).projectIds.app;
    state.updateHub((hubState) => {
      hubState.projectTemplates.app = {
        shell: {
          id: projectId,
          title: "app",
          workspaceRoot: "/home/user/app",
          trackedFolders: [{ path: "/home/user/shared", name: "shared" }],
          scripts: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          deletedAt: null,
        },
      };
    });

    client.request("track", "projects.mutate", {
      type: "project.update",
      commandId: "cmd-track",
      projectId,
      trackFolders: [{ path: "/home/user/docs", name: "docs" }],
    });
    expect((await client.waitExit("track"))._tag).toBe("Success");
    expect(state.getHub()?.projectOverrides?.app?.trackedFolders).toEqual([
      { path: "/home/user/shared", name: "shared" },
      { path: "/home/user/docs", name: "docs" },
    ]);

    client.request("untrack", "projects.mutate", {
      type: "project.update",
      commandId: "cmd-untrack",
      projectId,
      untrackFolders: ["/home/user/shared"],
    });
    expect((await client.waitExit("untrack"))._tag).toBe("Success");
    expect(state.getHub()?.projectOverrides?.app?.trackedFolders).toEqual([{ path: "/home/user/docs", name: "docs" }]);
  });

  test("project.delete hides a static config project persistently when it has no threads", async () => {
    const { hub, state, cfg } = makeHub();
    const client = makeClient(hub);
    await subscribeShell(client);
    const projectId = state.getHub()?.projectIds.app ?? state.ensureHub("Boat", ["app"]).projectIds.app;

    client.request("delete-static", "projects.mutate", {
      type: "project.delete",
      commandId: "cmd-delete-static",
      projectId,
    });
    const deleted = await client.waitExit("delete-static");
    expect(deleted._tag).toBe("Success");
    expect(state.getHub()?.removedProjects?.app).toBe(true);
    expect((hub as unknown as { buildMergedShellSnapshot: () => { projects: Array<Record<string, unknown>> } }).buildMergedShellSnapshot().projects.some((p) => p.id === projectId)).toBe(false);

    const reloaded = new StateStore(cfg.stateDir, cfg);
    expect(reloaded.getHub()?.removedProjects?.app).toBe(true);
  });

  test("project.delete is blocked while threads remain and emits project.removed when empty", async () => {
    const { hub, state } = makeHub();
    const client = makeClient(hub);
    await subscribeShell(client);

    client.request("create-local", "projects.createNew", { name: "Disposable" });
    const createdExit = await client.waitExit("create-local");
    const projectId = (createdExit.value as { projectId: string }).projectId;

    (hub as unknown as { threadShells: Map<string, Record<string, unknown>> }).threadShells.set("thread-local", {
      id: "thread-local",
      projectId,
      deletedAt: null,
    });
    client.request("delete-blocked", "projects.mutate", {
      type: "project.delete",
      commandId: "cmd-delete-blocked",
      projectId,
    });
    const blocked = await client.waitExit("delete-blocked");
    expect(blocked._tag).toBe("Failure");
    expect(failError(blocked)._tag).toBe("ProjectMutationError");
    expect(String(failError(blocked).message)).toContain("not empty");
    expect(state.getAllProjects((hub as unknown as { config: SentinelConfig }).config)["disposable"]).toBeDefined();

    (hub as unknown as { threadShells: Map<string, Record<string, unknown>> }).threadShells.clear();
    client.request("delete-empty", "projects.mutate", {
      type: "project.delete",
      commandId: "cmd-delete-empty",
      projectId,
    });
    const deleted = await client.waitExit("delete-empty");
    expect(deleted._tag).toBe("Success");
    expect((deleted.value as Record<string, unknown>).deletedAt).toEqual(expect.any(String));
    expect(state.getAllProjects((hub as unknown as { config: SentinelConfig }).config)["disposable"]).toBeUndefined();

    await client.waitFrame(
      (f) =>
        f._tag === "Chunk" &&
        f.requestId === "shell" &&
        (f.values as Array<Record<string, unknown>>).some((item) => item.kind === "project.removed" && item.projectId === projectId),
    );
  });
});

describe("workspace and project VM routing", () => {
  test("read-only workspace RPCs forward on running VMs and never wake sleeping or parked VMs", async () => {
    const { hub, state } = makeHub();
    const { record, bridge } = seedRunningSandbox(hub, state);
    bridge.forwardResult = { folders: [] };
    const client = makeClient(hub);

    client.request("list-running", "workspace.listFolders", { projectId: record.hubProjectId });
    const running = await client.waitExit("list-running");
    expect(running._tag).toBe("Success");
    expect(bridge.forwarded.at(-1)).toMatchObject({ tag: "workspace.listFolders" });

    client.request("scan-running", "workspace.scanFolders", { workspaceRoot: "/home/user/app" });
    expect((await client.waitExit("scan-running"))._tag).toBe("Success");
    expect(bridge.forwarded.at(-1)).toMatchObject({ tag: "workspace.scanFolders" });
    client.request("task-running", "workspace.taskFolder", { worktreePath: "/home/user/app" });
    expect((await client.waitExit("task-running"))._tag).toBe("Success");
    expect(bridge.forwarded.at(-1)).toMatchObject({ tag: "workspace.taskFolder" });
    client.request("layout-running", "workspace.layoutCommands", { projectId: record.hubProjectId });
    expect((await client.waitExit("layout-running"))._tag).toBe("Success");
    expect(bridge.forwarded.at(-1)).toMatchObject({ tag: "workspace.layoutCommands" });

    let wakeCalls = 0;
    (hub as unknown as { wakeHubSandbox: (id: string) => Promise<HubSandboxRecord> }).wakeHubSandbox = async (id) => {
      wakeCalls++;
      return state.updateHubSandbox(id, (sb) => {
        sb.phase = "running";
      })!;
    };
    state.updateHubSandbox(record.sandboxId, (sb) => {
      sb.phase = "sleeping";
    });
    client.request("layout-sleeping", "workspace.layoutCommands", { projectId: record.hubProjectId });
    const sleeping = await client.waitExit("layout-sleeping");
    expect(sleeping._tag).toBe("Failure");
    expect(failError(sleeping)._tag).toBe("TaskFolderError");
    expect(wakeCalls).toBe(0);

    state.updateHubSandbox(record.sandboxId, (sb) => {
      sb.parkedAt = new Date().toISOString();
    });
    client.request("scan-parked", "workspace.scanFolders", { workspaceRoot: "/home/user/app" });
    const parked = await client.waitExit("scan-parked");
    expect(parked._tag).toBe("Failure");
    expect(failError(parked)._tag).toBe("WorkspaceFoldersError");
    expect(wakeCalls).toBe(0);
  });

  test("mutating workspace RPCs and projects.writeFile wake idle-sleeping VMs but never parked or expired VMs", async () => {
    const { hub, state } = makeHub();
    const { record, bridge } = seedRunningSandbox(hub, state, { phase: "sleeping" });
    const client = makeClient(hub);
    let wakeCalls = 0;
    (hub as unknown as { wakeHubSandbox: (id: string) => Promise<HubSandboxRecord> }).wakeHubSandbox = async (id) => {
      wakeCalls++;
      return state.updateHubSandbox(id, (sb) => {
        sb.phase = "running";
      })!;
    };

    client.request("approve", "workspace.approveLayoutCommands", {
      projectId: record.hubProjectId,
      approvals: [{ kind: "create", command: "npm install" }],
    });
    const approve = await client.waitExit("approve");
    expect(approve._tag).toBe("Success");
    expect(wakeCalls).toBe(1);
    expect(bridge.forwarded.at(-1)).toMatchObject({ tag: "workspace.approveLayoutCommands" });

    state.updateHubSandbox(record.sandboxId, (sb) => {
      sb.phase = "sleeping";
    });
    client.request("write", "projects.writeFile", { cwd: "/home/user/app", relativePath: "note.txt", contents: "hello" });
    const write = await client.waitExit("write");
    expect(write._tag).toBe("Success");
    expect(wakeCalls).toBe(2);
    expect(bridge.forwarded.at(-1)).toMatchObject({ tag: "projects.writeFile" });

    state.updateHubSandbox(record.sandboxId, (sb) => {
      sb.phase = "sleeping";
    });
    client.request("add-repo", "workspace.addTaskFolderRepository", { threadId: "thread-1", repositoryPath: "/home/user/app/packages/lib" });
    const addRepo = await client.waitExit("add-repo");
    expect(addRepo._tag).toBe("Success");
    expect(wakeCalls).toBe(3);
    expect(bridge.forwarded.at(-1)).toMatchObject({ tag: "workspace.addTaskFolderRepository" });

    state.updateHubSandbox(record.sandboxId, (sb) => {
      sb.phase = "sleeping";
    });
    bridge.unaryResponder = (tag) =>
      tag === "projects.createFromThread" ? { _tag: "Success", value: { projectId: "vm-promoted-sleeping" } } : { _tag: "Success", value: {} };
    client.request("promote-sleeping", "projects.createFromThread", { threadId: "thread-1" });
    const promoted = await client.waitExit("promote-sleeping");
    expect(promoted._tag).toBe("Success");
    expect(wakeCalls).toBe(4);
    expect(bridge.unary.at(-1)).toMatchObject({ tag: "projects.createFromThread" });

    state.updateHubSandbox(record.sandboxId, (sb) => {
      sb.phase = "sleeping";
      sb.parkedAt = new Date().toISOString();
    });
    client.request("write-parked", "projects.writeFile", { cwd: "/home/user/app", relativePath: "note.txt", contents: "hello" });
    const parked = await client.waitExit("write-parked");
    expect(parked._tag).toBe("Failure");
    expect(failError(parked)._tag).toBe("ProjectWriteFileError");
    expect(wakeCalls).toBe(4);

    client.request("promote-parked", "projects.createFromThread", { threadId: "thread-1" });
    const parkedPromote = await client.waitExit("promote-parked");
    expect(parkedPromote._tag).toBe("Failure");
    expect(failError(parkedPromote)._tag).toBe("OrchestrationDispatchCommandError");
    expect(wakeCalls).toBe(4);

    state.updateHub((hubState) => {
      hubState.expiredThreads ??= {};
      hubState.expiredThreads["expired-thread"] = {
        threadId: "expired-thread",
        project: "app",
        hubProjectId: record.hubProjectId,
        sandboxId: record.sandboxId,
        parkedAt: record.parkedAt ?? null,
        expiredAt: new Date().toISOString(),
        reason: "parked-ttl",
      };
    });
    client.request("promote-expired", "projects.createFromThread", { threadId: "expired-thread" });
    const expired = await client.waitExit("promote-expired");
    expect(expired._tag).toBe("Failure");
    expect(failError(expired)._tag).toBe("OrchestrationDispatchCommandError");
    expect(wakeCalls).toBe(4);

    (hub as unknown as { threadShells: Map<string, Record<string, unknown>> }).threadShells.set("expired-thread", {
      id: "expired-thread",
      projectId: record.hubProjectId,
      worktreePath: "/home/user/app/expired-worktree",
      deletedAt: null,
    });
    state.updateHubSandbox(record.sandboxId, (sb) => {
      sb.phase = "sleeping";
      sb.parkedAt = null;
    });
    client.request("write-expired", "projects.writeFile", {
      cwd: "/home/user/app/expired-worktree",
      relativePath: "note.txt",
      contents: "hello",
    });
    const expiredWrite = await client.waitExit("write-expired");
    expect(expiredWrite._tag).toBe("Failure");
    expect(failError(expiredWrite)._tag).toBe("ProjectWriteFileError");
    expect(wakeCalls).toBe(4);
  });

  test("projects.createFromThread adopts and rewrites the VM-created project id", async () => {
    const { hub, state } = makeHub();
    const { record, bridge } = seedRunningSandbox(hub, state);
    const client = makeClient(hub);
    (hub as unknown as { threadShells: Map<string, Record<string, unknown>> }).threadShells.set("thread-1", {
      id: "thread-1",
      title: "Useful investigation",
      projectId: record.hubProjectId,
      worktreePath: "/home/user/.t3/projects/useful-investigation",
      deletedAt: null,
    });
    bridge.unaryResponder = (tag) =>
      tag === "projects.createFromThread" ? { _tag: "Success", value: { projectId: "vm-promoted-project" } } : { _tag: "Success", value: {} };

    client.request("promote", "projects.createFromThread", { threadId: "thread-1" });
    const promoted = await client.waitExit("promote");
    expect(promoted._tag).toBe("Success");
    const hubProjectId = (promoted.value as { projectId: string }).projectId;
    expect(hubProjectId).not.toBe("vm-promoted-project");
    expect(state.getHubSandbox(record.sandboxId)?.projectIdAliases?.["vm-promoted-project"]).toBe(hubProjectId);
    expect(Object.values(state.getAllProjects((hub as unknown as { config: SentinelConfig }).config)).some((p) => p.kind === "local")).toBe(true);

    client.request("rename-promoted", "projects.mutate", {
      type: "project.update",
      commandId: "cmd-rename-promoted",
      projectId: hubProjectId,
      title: "Promoted project",
    });
    expect((await client.waitExit("rename-promoted"))._tag).toBe("Success");
    expect(
      bridge.unary.some(
        (call) =>
          call.tag === "projects.mutate" &&
          (call.payload as Record<string, unknown>).projectId === "vm-promoted-project" &&
          (call.payload as Record<string, unknown>).title === "Promoted project",
      ),
    ).toBe(true);

    client.request("folders-promoted", "workspace.listFolders", { projectId: hubProjectId });
    expect((await client.waitExit("folders-promoted"))._tag).toBe("Success");
    expect(bridge.forwarded.at(-1)).toMatchObject({
      tag: "workspace.listFolders",
      payload: { projectId: "vm-promoted-project" },
    });
  });
});

function startFakeVmServer() {
  const projects = new Map<string, Record<string, unknown>>();
  const mutations: Array<Record<string, unknown>> = [];
  const rpcRequests: Array<{ tag: string; payload: unknown }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/ws" && server.upgrade(req)) return undefined;
      if (url.pathname === "/api/orchestration/shell") {
        return Response.json({ projects: [...projects.values()], threads: [] });
      }
      if (url.pathname === "/api/projects/mutate" && req.method === "POST") {
        return req.json().then((body) => {
          const command = body as Record<string, unknown>;
          mutations.push(command);
          const id = String(command.projectId);
          const project = {
            id,
            title: command.title,
            workspaceRoot: command.workspaceRoot,
            repositoryIdentity: null,
            faviconPath: null,
            projectIcon: null,
            defaultModelSelection: null,
            scripts: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            deletedAt: null,
          };
          projects.set(id, project);
          return Response.json(project);
        });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        ws.send(
          JSON.stringify({
            _tag: "Chunk",
            requestId: "hub-config",
            values: [
              {
                version: 1,
                type: "snapshot",
                config: {
                  scratchWorkspaceRoot: "/home/user/.t3/scratch",
                  newProjectsRoot: "/home/user/.t3/projects",
                  providers: [],
                  settings: { providerInstances: {} },
                },
              },
            ],
          }),
        );
      },
      message(ws, message) {
        const parsed = JSON.parse(String(message)) as Record<string, unknown>;
        if (parsed._tag !== "Request") return;
        rpcRequests.push({ tag: String(parsed.tag), payload: parsed.payload });
        const id = parsed.id;
        if (parsed.tag === "orchestration.subscribeShell") {
          ws.send(
            JSON.stringify({
              _tag: "Chunk",
              requestId: id,
              values: [{ kind: "snapshot", sequence: 1, snapshot: { projects: [...projects.values()], threads: [] } }],
            }),
          );
          return;
        }
        if (parsed.tag === "subscribeServerLifecycle") {
          ws.send(JSON.stringify({ _tag: "Chunk", requestId: id, values: [{ version: 1, type: "event", sequence: 1 }] }));
          return;
        }
        if (parsed.tag === "subscribeServerConfig") return;
        ws.send(JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: {} } }));
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { server, url: `http://127.0.0.1:${server.port}`, projects, mutations, rpcRequests };
}

describe("scratch thread spawn integration", () => {
  test("spawning a scratch chat uses base-t3, creates the scratch folder, and never clones a repository", async () => {
    const vm = startFakeVmServer();
    const provider = new FakeProvider();
    provider.upstreamUrl = vm.url;
    const { hub, state, cfg } = makeHub(undefined, provider);
    const client = makeClient(hub);

    client.request("scratch", "projects.ensureScratch", {});
    const scratchExit = await client.waitExit("scratch");
    expect(scratchExit._tag).toBe("Success");
    const scratchKey = Object.entries(state.getAllProjects(cfg)).find(([, p]) => p.kind === "scratch")?.[0];
    expect(scratchKey).toBe("scratch");

    const scratchProjectId = state.getHub()?.projectIds.scratch!;
    const threadId = "11111111-1111-4111-8111-111111111111";
    client.request("launch-scratch", "orchestration.launchThread", {
      commandId: "cmd-launch-scratch",
      creationSource: "web",
      threadId,
      projectId: scratchProjectId,
      title: "Scratch chat",
      generateTitle: true,
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { messageId: "msg-scratch", text: "hello scratch", attachments: [] },
    });
    expect((await client.waitExit("launch-scratch"))._tag).toBe("Success");
    const start = Date.now();
    while (!vm.rpcRequests.some((r) => r.tag === "orchestration.launchThread") && Date.now() - start < 3_000) {
      await Bun.sleep(10);
    }
    const vmLaunch = vm.rpcRequests.find((r) => r.tag === "orchestration.launchThread");
    expect(vmLaunch).toBeDefined();
    expect(provider.created).toHaveLength(1);
    expect(provider.created[0].fromSnapshot).toBe("base-t3");
    expect(vm.mutations.some((m) => m.type === "project.create" && m.workspaceRoot === "/home/user/.t3/scratch" && m.title === "No project")).toBe(true);
    const vmProjectId = vm.mutations.find((m) => m.type === "project.create")?.projectId;
    expect((vmLaunch!.payload as Record<string, unknown>).projectId).toBe(vmProjectId);

    const scripts = provider.execCalls.map((call) => call.script).join("\n");
    expect(scripts).toContain("mkdir -p '/home/user/.t3/scratch'");
    expect(scripts).not.toContain("git clone");
  });
});

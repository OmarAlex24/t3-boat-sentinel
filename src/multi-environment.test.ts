import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, namespacedProjectSnapshotName, resolveEnvironmentConfigs, type SentinelConfig } from "./config.ts";
import { createSentinelServer, controlPathWithEnv, hubT3VersionWarning, parseControlCliArgs, type SentinelServerHandle } from "./index.ts";
import { INSTABOX_MISSING_KEY_MESSAGE } from "./providers/instabox.ts";
import { PoolProvider, type PoolBackend } from "./providers/pool.ts";
import type { CreateSandboxOptions, ExecResult, ProviderCapability, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import type { KlavClient, KlavProvisionOptions } from "./klav.ts";
import { REPO_SYNC_MARKER } from "./repo-sync.ts";
import { multiConfig } from "./testing/multi-env-config.ts";
import { HubPortGateway } from "./hub-port-gateway.ts";
import { handleMcpRequest } from "./mcp.ts";
import { JobManager } from "./jobs.ts";
import { StateStore } from "./state.ts";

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
  const hasEnvironments = environments.trimStart().startsWith("environments:");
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
hub: ${hasEnvironments ? "{ label: Defaults, maxSandboxes: 7 }" : "{ host: hub-defaults.example.com, label: Defaults, maxSandboxes: 7 }"}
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
  readonly capabilities = new Set<ProviderCapability>(["pause", "snapshots"]);
  readonly creates: CreateSandboxOptions[] = [];
  readonly deleted: string[] = [];
  readonly savedSnapshots: Array<{ id: string; name: string }> = [];
  private next = 0;
  private sandboxes = new Map<string, SandboxInfo>();
  saveGate: Promise<void> | null = null;
  bakeServerConfig: Record<string, unknown> | null = null;
  credentialContent: string | null = null;
  downloadGate: Promise<void> | null = null;
  readonly downloads: string[] = [];
  readonly uploads: Array<{ id: string; localPath: string; remotePath: string }> = [];
  readonly execScripts: string[] = [];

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
    this.execScripts.push(script);
    if (script.includes("antigravity-oauth-token") && script.includes("wc -c")) {
      const content = this.credentialContent;
      return { exitCode: 0, stdout: content ? `antigravity-oauth-token ${Buffer.byteLength(content)}\n` : "", stderr: "" };
    }
    if (script.includes(".codex") && script.includes("auth.json") && script.includes("wc -c")) {
      const content = this.credentialContent;
      return { exitCode: 0, stdout: content ? `auth.json ${Buffer.byteLength(content)}\n` : "", stderr: "" };
    }
    if (script.includes(REPO_SYNC_MARKER)) {
      return { exitCode: 0, stdout: JSON.stringify({ status: "skipped", reason: "not-a-repository" }), stderr: "" };
    }
    if (script.includes(RUN_PROVISION) && !script.includes("BAKE_CLEAN=1")) {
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
          upstreamTokenFile: "/dev/shm/.t3s-upstream-token.json",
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
          ...(this.bakeServerConfig ? { serverConfig: this.bakeServerConfig } : {}),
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
  async upload(id: string, localPath: string, remotePath: string): Promise<void> {
    this.uploads.push({ id, localPath, remotePath });
  }
  async download(_id: string, remotePath: string, localPath: string): Promise<void> {
    this.downloads.push(remotePath);
    if (this.downloadGate) await this.downloadGate;
    if (remotePath === "/dev/shm/.t3s-upstream-token.json" || remotePath === "/tmp/.t3s-upstream-token.json") {
      writeFileSync(localPath, JSON.stringify({ upstreamToken: `${this.name}-upstream-token` }), { mode: 0o600 });
      return;
    }
    if (this.credentialContent === null) throw new Error("no credential file");
    writeFileSync(localPath, this.credentialContent, { mode: 0o600 });
  }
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
    return this.name.includes("instabox") ? ["base-t3-instabox", namespacedProjectSnapshotName("instabox", "my-app", "env-my-app")] : ["base-t3", "env-my-app"];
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

  test("changing the default preserves custom state directories and all snapshot and VM namespaces", () => {
    const cfg = multiConfig(tempDir());
    const rootMarker = join(cfg.stateDir, "environment-owner");
    const custom = join(cfg.stateDir, "custom");
    cfg.environments!.instabox.stateDir = custom;
    const layout = () => resolveEnvironmentConfigs(cfg).map(({ id, config }) =>
      [id, config.stateDir, config.boat.sandboxPrefix, config.boat.baseSnapshot, config.projects["my-app"].snapshot]);
    const before = layout();
    expect(existsSync(rootMarker)).toBe(false);
    resolveEnvironmentConfigs(cfg, { initializeState: true });
    cfg.environments!.boat.default = false;
    cfg.environments!.instabox.default = true;
    expect(layout()).toEqual(before);
    expect(readFileSync(rootMarker, "utf8").trim()).toBe("boat");

    delete cfg.environments!.instabox;
    cfg.environments!.boat.stateDir = custom;
    expect(() => layout()).toThrow(/already belongs to instabox/);
    writeFileSync(rootMarker, "{");
    expect(() => layout()).toThrow(/Invalid environment owner/);
  });

  test("a pre-upgrade secondary cannot silently take over the root on first launch", () => {
    const cfg = multiConfig(tempDir());
    const first = resolveEnvironmentConfigs(cfg);
    for (const env of first) new StateStore(env.config.stateDir, env.config);
    cfg.environments!.boat.default = false;
    cfg.environments!.instabox.default = true;
    expect(() => resolveEnvironmentConfigs(cfg, { initializeState: true })).toThrow(/original default/);
    expect(existsSync(join(cfg.stateDir, "environment-owner"))).toBe(false);
    cfg.environments!.boat.stateDir = cfg.stateDir;
    const restored = resolveEnvironmentConfigs(cfg, { initializeState: true });
    expect(restored.map(e => e.config.stateDir)).toEqual(first.map(e => e.config.stateDir));
    cfg.slots = [{ name: "boat-1", label: "Boat One" }];
    expect(() => resolveEnvironmentConfigs(cfg)).toThrow(/classic slots/);
  });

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

  function projectRoutes(routes: string) {
    return baseYaml(validEnvironments.replace("    host: instabox.example.com", `    host: instabox.example.com
    projectGitProfiles: ${routes}`)).replace("projects: {}", `klav: { mode: proxy, issuerAgent: issuer }
projects:
  app: { repo: https://github.com/org/app, snapshot: app, workdir: /home/user/app, klav: { profiles: [build], ttl: 1h } }
  other: { repo: https://github.com/org/other, snapshot: other, workdir: /home/user/other }`);
  }

  function ownerRoutes(routes: string) {
    return projectRoutes("{}").replace("projectGitProfiles: {}", `githubGitProfiles: ${routes}`);
  }

  test("GitHub owner defaults only apply to matching dynamic HTTPS projects in the selected environment", () => {
    const cfg = loadConfig(writeYaml(ownerRoutes("{ Acme: github-git, org: org-git }")));
    const [boat, insta] = resolveEnvironmentConfigs(cfg);
    expect(insta.config.githubGitProfiles).toEqual({ Acme: "github-git", org: "org-git" });
    expect(boat.config.githubGitProfiles).toBeUndefined();
    const store = new StateStore(insta.config.stateDir, insta.config);
    const other = new StateStore(boat.config.stateDir, boat.config);
    const project = { ...insta.config.projects.app, repo: "https://github.com/AcMe/new-app.git" };
    const stored = store.addDynamicProject("new-app", project);
    expect(stored.klav).toEqual({ profiles: ["build"], ttl: "1h", gitProfile: "github-git" });
    expect(other.addDynamicProject("new-app", project).klav?.gitProfile).toBeUndefined();
    expect(store.getAllProjects(insta.config).app.klav?.gitProfile).toBeUndefined();
    expect(new StateStore(insta.config.stateDir, insta.config).getAllProjects(insta.config)["new-app"].klav).toEqual(stored.klav);
    const explicit = { ...project, klav: { gitProfile: "custom" } };
    expect(store.addDynamicProject("explicit", explicit).klav?.gitProfile).toBe("custom");
    expect(store.addDynamicProject("explicit", project).klav?.gitProfile).toBe("custom");
    expect(store.addDynamicProject("explicit", { ...project, repo: "https://github.com/org/other" }).klav?.gitProfile).toBe("org-git");
    for (const repo of [
      undefined, "git@github.com:acme/app", "http://github.com/acme/app", "https://api.github.com/acme/app",
      "https://github.com:443/acme/app", "https://user@github.com/acme/app", "https://github.com/acme-oss/app",
      "https://github.com/acme/../other", "https://github.com/acme/%2e%2e", "https://github.com/acme/app?ref=main",
      "https://github.com/acme/.", "https://github.com/acme/..", "https://github.com/acme/app/extra",
      "https://github.com/constructor/app", "https://github.com.evil.example/acme/app",
    ]) {
      expect(store.addDynamicProject("new-app", { ...project, repo }).klav?.gitProfile).toBeUndefined();
    }
  });

  test("GitHub owner defaults reject ambiguous owners, invalid profiles and unavailable Git routing", () => {
    const load = (yaml: string) => () => loadConfig(writeYaml(yaml));
    for (const invalid of ["[]", "{ '*': git }", "{ 'org/repo': git }", "{ Acme: a, acme: b }", "{ Acme: 'bad/profile' }"]) {
      expect(load(ownerRoutes(invalid))).toThrow(/githubGitProfiles/);
    }
    const base = ownerRoutes("{ Acme: github-git }");
    expect(load(base.replace("klav: { mode: proxy, issuerAgent: issuer }", "").replace(", klav: { profiles: [build], ttl: 1h }", ""))).toThrow(/proxy mode/);
    expect(load(base.replace("issuerAgent: issuer", "issuerAgent: issuer, gitHosts: [git.example.org]"))).toThrow(/HTTPS URL/);
    expect(load(base.replace("issuerAgent: issuer", "issuerAgent: issuer, gitHosts: [github.com]"))).not.toThrow();
  });

  test("project Git routing only changes the selected environment and keeps snapshot and Klav settings", () => {
    const config = loadConfig(writeYaml(projectRoutes("{ app: github-git }")));
    const [boat, instabox] = resolveEnvironmentConfigs(config);
    expect(instabox.config.projects.app.klav).toEqual({ profiles: ["build"], ttl: "1h", gitProfile: "github-git" });
    expect(instabox.config.projects.app.snapshot).toBe(namespacedProjectSnapshotName("instabox", "app", "app"));
    expect(instabox.config.projects.other.klav).toBeUndefined();
    expect(boat.config.projects.app.klav).toEqual({ profiles: ["build"], ttl: "1h" });
    expect(config.projects.app.klav).toEqual(boat.config.projects.app.klav);
    const defaultOverride = loadConfig(writeYaml(
      projectRoutes("{ app: github-git }").replace("    default: true\n", "").replace("    host: instabox", "    default: true\n    host: instabox"),
    ));
    const [secondary, primary] = resolveEnvironmentConfigs(defaultOverride);
    expect(secondary.config.projects.app.klav?.gitProfile).toBeUndefined();
    expect(primary.config.projects.app.klav?.gitProfile).toBe("github-git");
    expect(defaultOverride.projects.app.klav?.gitProfile).toBeUndefined();
  });

  test("project Git routing honors custom hosts and takes precedence over inherited routes", () => {
    const yaml = projectRoutes("{ app: team-git }")
      .replace("issuerAgent: issuer", "gitHosts: [git.example.org]")
      .replace("github.com/org/app", "git.example.org/org/app");
    expect(loadConfig(writeYaml(yaml)).klav?.gitHosts).toEqual(["git.example.org"]);
    const [boat, instabox] = resolveEnvironmentConfigs(loadConfig(writeYaml(yaml.replace("profiles: [build]", "gitProfile: default-git"))));
    expect(boat.config.projects.app.klav?.gitProfile).toBe("default-git");
    expect(instabox.config.projects.app.klav?.gitProfile).toBe("team-git");
  });

  test("project Git routing never grants an inherited profile to a different repository with the same name", () => {
    const [, { config }] = resolveEnvironmentConfigs(loadConfig(writeYaml(projectRoutes("{ app: github-git }"))));
    const store = new StateStore(tempDir(), config, { projectSnapshotNamespace: "instabox" });
    store.addDynamicProject("app", config.projects.other);
    expect(store.getAllProjects(config).app.klav).toBeUndefined();
    store.removeDynamicProject("app");
    expect(store.getAllProjects(config).app.klav?.gitProfile).toBe("github-git");
  });

  test("project Git routing rejects invalid profiles, projects, modes and remotes at config load", () => {
    const load = (yaml: string) => () => loadConfig(writeYaml(yaml));
    const yaml = projectRoutes("{ app: github-git }");
    expect(load(projectRoutes("[]"))).toThrow(/projectGitProfiles/);
    expect(load(projectRoutes("{ absent: github-git }"))).toThrow(/absent/);
    expect(load(projectRoutes("{ app: bad/profile }"))).toThrow(/profile name/);
    expect(load(yaml.replace("klav: { mode: proxy, issuerAgent: issuer }", "").replace(", klav: { profiles: [build], ttl: 1h }", ""))).toThrow(/proxy mode/);
    expect(load(yaml.replace("github.com/org/app", "other.example.com/org/app"))).toThrow(/HTTPS URL/);
    expect(load(yaml.replace("https://github.com/org/app", "git@github.com:org/app"))).toThrow(/HTTPS URL/);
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
  test("a base bake's serverConfig seeds a cold Hub, updates settings before any chat VM, and a rebake preserves user settings", async () => {
    const vm = startFakeVm("bake-config");
    const boatProvider = new MiniProvider("boat-bake-config", vm.url);
    const instaProvider = new MiniProvider("instabox-bake-config", vm.url);
    const cfg = multiConfig(tempDir());
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: boatProvider, instabox: instaProvider },
    });
    cleanups.push(() => handle.stop());
    const boatEnv = handle.environments.get("boat")!;
    const client = await pairAndConnect(handle, cfg.controlHost, "boat.test.local");
    client.request("config-stream", "subscribeServerConfig", {});
    const initial = await client.waitForFrame((f) => f._tag === "Chunk" && f.requestId === "config-stream");
    expect(JSON.stringify(initial)).toContain("claudeAgent");
    client.request("update-before-bake", "server.updateSettings", { patch: { workflowsEnabled: true } });
    const beforeBakeExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "update-before-bake");
    expect((beforeBakeExit.exit as { _tag?: string })._tag).toBe("Success");
    expect(boatEnv.state.listHubSandboxes()).toEqual([]);
    client.request("get-before-bake", "server.getConfig", {});
    const beforeBakeConfigExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "get-before-bake");
    const beforeBakeConfig = (beforeBakeConfigExit.exit as { value?: Record<string, unknown> }).value ?? {};
    expect((beforeBakeConfig.settings as Record<string, unknown>).workflowsEnabled).toBe(true);

    const bakedProviders = [
      { instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, installed: true },
      { instanceId: "antigravity", driver: "antigravity", enabled: true, installed: true },
    ];
    boatProvider.bakeServerConfig = {
      cwd: "/home/user/baked",
      keybindings: [],
      providers: bakedProviders,
      settings: {
        providerInstances: {
          claudeAgent: { driver: "claudeAgent", enabled: true },
          antigravity: { driver: "antigravity", enabled: true },
        },
      },
    };
    await boatEnv.lifecycle.bake("base");
    expect(handle.environments.get("instabox")!.state.getHub()?.serverConfig).toBeNull();
    expect(boatEnv.state.listHubSandboxes()).toEqual([]);
    expect(boatEnv.state.getHub()?.serverConfig?.cwd).toBe("/home/user/baked");
    expect(boatEnv.state.getHub()?.serverConfig?.providers).toEqual(bakedProviders);
    expect((boatEnv.state.getHub()?.serverConfig?.settings as Record<string, unknown>).workflowsEnabled).toBe(true);

    const seededSnapshot = await client.waitForFrame((f) =>
      f._tag === "Chunk" &&
      f.requestId === "config-stream" &&
      (f.values as Array<{ type?: string; config?: { cwd?: string } }>).some((v) => v.type === "snapshot" && v.config?.cwd === "/home/user/baked"),
    );
    expect(seededSnapshot).toBeTruthy();

    client.request("get-config", "server.getConfig", {});
    const configExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "get-config");
    const configValue = (configExit.exit as { value?: Record<string, unknown> }).value ?? {};
    expect(configValue.providers).toEqual(bakedProviders);
    expect((configValue.settings as { providerInstances?: Record<string, unknown> }).providerInstances?.antigravity).toBeTruthy();

    client.request("update-settings", "server.updateSettings", { patch: { threadGroupsEnabled: true } });
    const updateExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "update-settings");
    expect((updateExit.exit as { _tag?: string })._tag).toBe("Success");
    expect((boatEnv.state.getHub()?.serverConfig?.settings as Record<string, unknown>).threadGroupsEnabled).toBe(true);
    expect(boatEnv.state.listHubSandboxes()).toEqual([]);

    boatProvider.bakeServerConfig = {
      ...boatProvider.bakeServerConfig,
      cwd: "/home/user/rebaked",
      settings: {
        providerInstances: {
          claudeAgent: { driver: "claudeAgent", enabled: true },
          antigravity: { driver: "antigravity", enabled: true },
        },
        threadGroupsEnabled: false,
        newBakeDefault: true,
      },
    };
    await boatEnv.lifecycle.bake("base");
    const settings = boatEnv.state.getHub()?.serverConfig?.settings as Record<string, unknown>;
    expect(boatEnv.state.getHub()?.serverConfig?.cwd).toBe("/home/user/baked");
    expect(settings.threadGroupsEnabled).toBe(true);
    expect(settings.workflowsEnabled).toBe(true);
    expect(settings.newBakeDefault).toBeUndefined();
  }, 20_000);

  test("provider sessions use the root credentials directory across environments and forget-session clears both", async () => {
    const vm = startFakeVm("shared-sessions");
    const boatProvider = new MiniProvider("boat-sessions", vm.url);
    const instaProvider = new MiniProvider("instabox-sessions", vm.url);
    const cfg = multiConfig(tempDir());
    cfg.t3.persistProviderSessions = ["antigravity"];
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: boatProvider, instabox: instaProvider },
    });
    cleanups.push(() => handle.stop());
    const token = JSON.stringify({
      token: { access_token: "ya29.SHARED-SECRET", expiry: "2027-01-01T00:00:00Z" },
      id_token_email: "person@example.com",
    });
    boatProvider.credentialContent = token;
    const boatSessions = handle.environments.get("boat")!.lifecycle.providerSessions;
    const instaSessions = handle.environments.get("instabox")!.lifecycle.providerSessions;

    await boatSessions.capture("boat-vm", "antigravity");
    const rootFile = join(cfg.stateDir, "credentials", "antigravity", "antigravity-oauth-token");
    expect(readFileSync(rootFile, "utf8")).toBe(token);
    expect(existsSync(join(cfg.stateDir, "environments", "instabox", "credentials", "antigravity", "antigravity-oauth-token"))).toBe(false);
    expect(boatSessions.storedAccountEmail("antigravity")).toBe("person@example.com");
    expect(instaSessions.storedAccountEmail("antigravity")).toBe("person@example.com");
    const stagedOnInsta = instaSessions.stagedCredentials();
    expect(stagedOnInsta.map((cred) => cred.localPath)).toEqual([rootFile]);
    expect(stagedOnInsta[0].remotePath).toContain("antigravity-oauth-token");

    const forget = await fetch(`http://127.0.0.1:${handle.server.port}/api/forget-session?env=instabox`, {
      method: "POST",
      headers: { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "antigravity" }),
    });
    expect(forget.status).toBe(200);
    expect((await forget.json()) as { removed?: boolean }).toMatchObject({ removed: true });
    expect(boatSessions.stagedCredentials()).toEqual([]);
    expect(instaSessions.stagedCredentials()).toEqual([]);
  });

  test("Codex sessions share runtime homes, live-propagate to the sibling environment, and cross-environment forget purges it", async () => {
    const vm = startFakeVm("shared-codex-sessions");
    const boatProvider = new MiniProvider("boat-codex-sessions", vm.url);
    const instaProvider = new MiniProvider("instabox-codex-sessions", vm.url);
    const cfg = multiConfig(tempDir());
    cfg.t3.persistProviderSessions = ["codex"];
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: boatProvider, instabox: instaProvider },
    });
    cleanups.push(() => handle.stop());
    const boatEnv = handle.environments.get("boat")!;
    const instaEnv = handle.environments.get("instabox")!;
    const boatSessions = boatEnv.lifecycle.providerSessions;
    const instaSessions = instaEnv.lifecycle.providerSessions;
    const codexEntry = {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      auth: { status: "unauthenticated" },
      runtimePaths: { homePath: "/home/user/.codex-t3/personal", shadowHomePath: null },
    };
    boatSessions.observe("boat-vm", [codexEntry]);

    const now = new Date().toISOString();
    instaEnv.state.setHubSandbox({
      sandboxId: "instabox-target",
      project: "my-app",
      hubProjectId: "hub-project",
      vmProjectId: "vm-project",
      snapshot: "env-my-app",
      size: "default",
      upstreamUrl: vm.url,
      upstreamToken: "token",
      watchdogSecret: "watchdog",
      llmToken: null,
      klavAgentName: null,
      threadIds: [],
      worktreePaths: [],
      phase: "running",
      createdAt: now,
      lastActiveAt: now,
      lastHeartbeatAt: null,
      sleepingSince: null,
    });

    const content = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-MULTI-SECRET", tokens: null, last_refresh: null });
    boatProvider.credentialContent = content;
    await boatSessions.capture("boat-vm", "codex");
    const rootFile = join(cfg.stateDir, "credentials", "codex", "auth.json");
    expect(readFileSync(rootFile, "utf8")).toBe(content);
    expect(instaSessions.stagedCredentialsFor("codex").map((cred) => cred.remotePath)).toEqual([
      "~/.t3-sentinel/provider-sessions/.codex-t3/personal/auth.json",
    ]);

    await until(() => instaProvider.uploads.some((u) => u.id === "instabox-target"));
    const upload = instaProvider.uploads.find((u) => u.id === "instabox-target")!;
    expect(upload.localPath).toBe(rootFile);
    expect(upload.remotePath).toBe("~/.t3-sentinel/provider-sessions/.codex-t3/personal/auth.json");
    await until(() => instaSessions.lastStatusOf("instabox-target", "codex") === "authenticated");
    const install = instaProvider.execScripts.find((script) => script.includes("t3s_install_one"));
    expect(install).toBeTruthy();
    expect(install!).toContain('"$HOME/.codex-t3/personal/auth.json"');
    for (const script of instaProvider.execScripts) expect(script).not.toContain("sk-MULTI-SECRET");

    const forget = await fetch(`http://127.0.0.1:${handle.server.port}/api/forget-session?env=boat`, {
      method: "POST",
      headers: { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "codex" }),
    });
    expect(forget.status).toBe(200);
    expect((await forget.json()) as { removed?: boolean }).toMatchObject({ removed: true });
    expect(existsSync(rootFile)).toBe(false);
    await until(() => instaProvider.execScripts.some((script) => script.includes('rm -f "$HOME/.codex-t3/personal/auth.json"')));
    const purge = instaProvider.execScripts.find((script) => script.includes('rm -f "$HOME/.codex-t3/personal/auth.json"'))!;
    expect(purge).not.toContain("sk-MULTI-SECRET");
  });

  test("a forget in one environment wins an in-flight capture from another", async () => {
    const vm = startFakeVm("shared-session-forget-race");
    const boatProvider = new MiniProvider("boat-session-forget", vm.url);
    const instaProvider = new MiniProvider("instabox-session-forget", vm.url);
    const cfg = multiConfig(tempDir());
    cfg.t3.persistProviderSessions = ["antigravity"];
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: boatProvider, instabox: instaProvider },
    });
    cleanups.push(() => handle.stop());
    const token = JSON.stringify({ token: { access_token: "ya29.STALE-SECRET", expiry: "2027-01-01T00:00:00Z" } });
    instaProvider.credentialContent = token;
    let releaseDownload!: () => void;
    instaProvider.downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const boatSessions = handle.environments.get("boat")!.lifecycle.providerSessions;
    const instaSessions = handle.environments.get("instabox")!.lifecycle.providerSessions;

    const capture = instaSessions.capture("instabox-vm", "antigravity");
    await until(() => instaProvider.downloads.length > 0);
    boatSessions.forget("antigravity");
    releaseDownload();
    await capture;
    expect(existsSync(join(cfg.stateDir, "credentials", "antigravity", "antigravity-oauth-token"))).toBe(false);
  });

  test("last Git checkout status stays local to each environment", async () => {
    const boatVm = startFakeVm("boat-checkout-env");
    const instaVm = startFakeVm("insta-checkout-env");
    const boatProvider = new MiniProvider("boat-checkout", boatVm.url);
    const instaProvider = new MiniProvider("instabox-checkout", instaVm.url);
    const boatExec = boatProvider.exec.bind(boatProvider);
    boatProvider.exec = async (id, script) => {
      if (script.includes(REPO_SYNC_MARKER)) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ status: "synced", reason: "", from: "a".repeat(40), to: "e".repeat(40), branch: "main", discarded: 0 }),
          stderr: "",
        };
      }
      return boatExec(id, script);
    };
    const cfg = multiConfig(tempDir());
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: boatProvider, instabox: instaProvider },
    });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;
    const authHeaders = { host: cfg.controlHost, authorization: "Bearer ctrl-secret" };
    const checkoutOf = async (env?: string) => {
      const res = await fetch(`${base}/api/status${env ? `?env=${env}` : ""}`, { headers: authHeaders });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { projects: Array<{ name: string; lastGitCheckout?: unknown }> };
      return body.projects.find((p) => p.name === "my-app")?.lastGitCheckout ?? null;
    };

    const boat = await pairAndConnect(handle, cfg.controlHost, "boat.test.local");
    const boatProject = await shellProjectId(boat);
    boat.request("launch-boat-checkout", "orchestration.launchThread", launchPayload("thread-boat-checkout", boatProject));
    expect(((await boat.waitForFrame((f) => f._tag === "Exit" && f.requestId === "launch-boat-checkout")).exit as Record<string, unknown>)._tag).toBe("Success");
    await until(() => boatProvider.creates.length === 1 && boatVm.seenMethods.some((m) => m.tag === "orchestration.launchThread"));
    expect(await checkoutOf()).toMatchObject({ status: "synced", sha: "eeeeeee" });
    expect(await checkoutOf("instabox")).toBeNull();

    const insta = await pairAndConnect(handle, cfg.controlHost, "instabox.test.local", "instabox");
    const instaProject = await shellProjectId(insta);
    insta.request("launch-insta-checkout", "orchestration.launchThread", launchPayload("thread-insta-checkout", instaProject));
    expect(((await insta.waitForFrame((f) => f._tag === "Exit" && f.requestId === "launch-insta-checkout")).exit as Record<string, unknown>)._tag).toBe("Success");
    await until(() => instaProvider.creates.length === 1 && instaVm.seenMethods.some((m) => m.tag === "orchestration.launchThread"));

    expect(await checkoutOf()).toMatchObject({ status: "synced", sha: "eeeeeee" });
    expect(await checkoutOf("instabox")).toMatchObject({ status: "skipped", reason: "not-a-repository" });
    expect(handle.environments.get("boat")!.state.getHub()!.projectIds["my-app"]).not.toBe(
      handle.environments.get("instabox")!.state.getHub()!.projectIds["my-app"],
    );
  });

  test("routes HTTP, WebSocket RPC, watchdog, control API, and busy detection by owning environment", async () => {
    const boatVm = startFakeVm("boatvm");
    const instaVm = startFakeVm("instavm");
    const boatProvider = new MiniProvider("boat-mock", boatVm.url);
    const instaProvider = new MiniProvider("instabox-mock", instaVm.url);
    const cfg = multiConfig(tempDir());
    const hosted = "https://relay.example.test:8443";
    const direct = "http://relay.example.test:8444";
    const ingressHost = new URL(direct).host;
    Object.assign(cfg.environments!.instabox, {
      ingress: { origins: [hosted, direct], pairingOrigin: direct, forwardWatchdog: true },
    });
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
    const instaDesc = (await (await fetch(`${base}/.well-known/t3/environment`, { headers: { host: ingressHost } })).json()) as Record<string, unknown>;
    expect(boatDesc.label).toBe("Boat Env");
    expect(instaDesc.label).toBe("InstaBox Env");
    expect(boatDesc.environmentId).not.toBe(instaDesc.environmentId);
    expect((await fetch(`${base}/.well-known/t3/environment`, { headers: { host: "relay.example.test:8445" } })).status).toBe(404);
    const metadata = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, {
      headers: { host: new URL(hosted).host, "x-forwarded-host": "untrusted.example.test" },
    });
    expect(await metadata.json()).toMatchObject({ resource: hosted + "/mcp" });

    const boat = await pairAndConnect(handle, cfg.controlHost, "boat.test.local");
    const insta = await pairAndConnect(handle, cfg.controlHost, ingressHost, "instabox");
    const ticketResponse = await fetch(`${base}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: { host: ingressHost, authorization: `Bearer ${insta.bearer}` },
    });
    const isolatedTicket = (await ticketResponse.json()).ticket;
    const foreign = new WebSocket(`ws://127.0.0.1:${handle.server.port}/ws?wsTicket=${isolatedTicket}&orchestrationProtocol=2`, {
      headers: { host: "boat.test.local" },
    } as unknown as string[]);
    cleanups.push(() => foreign.close());
    expect(await new Promise((resolve) => {
      foreign.addEventListener("open", () => resolve("open"), { once: true });
      foreign.addEventListener("error", () => resolve("refused"), { once: true });
    })).toBe("refused");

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
    const shellInsta = await fetch(`${base}/api/orchestration/shell`, { headers: { host: ingressHost, authorization: `Bearer ${insta.bearer}` } });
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
    expect(statusInsta.hub).toMatchObject({ label: "InstaBox Env", url: direct });
    const mint = await fetch(`${base}/api/token?env=instabox`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ slot: "hub" }),
    });
    expect(await mint.json()).toMatchObject({ mcpUrl: direct + "/mcp" });
    const unknown = await fetch(`${base}/api/status?env=nope`, { headers: authHeaders });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: string }).error).toContain("Unknown environment: nope");
    const health = (await (await fetch(`${base}/health`, { headers: { host: cfg.controlHost } })).json()) as Record<string, unknown>;
    expect(health).toEqual({ ok: true, secretsMode: "standalone" });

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
    const ingressWatchdog = (sandbox: typeof boatSb, envId?: string) => fetch(`${base}/internal/watchdog`, {
      method: "POST",
      headers: { host: ingressHost, authorization: `Bearer ${sandbox.watchdogSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ slot: `hub:${sandbox.sandboxId}`, sandboxId: sandbox.sandboxId, event: "heartbeat", envId }),
    });
    expect((await ingressWatchdog(boatSb)).status).toBe(401);
    expect((await ingressWatchdog(instaSb, "boat")).status).toBe(401);
    expect((await ingressWatchdog(instaSb)).status).toBe(200);
    const postWatchdog = (body: string) => fetch(`${base}/internal/watchdog`, {
      method: "POST",
      headers: { host: ingressHost, authorization: `Bearer ${instaSb.watchdogSecret}`, "content-type": "application/json" },
      body,
    });
    const chats = Array.from({ length: 20 }, (_, i) => ({
      threadId: `thread-${i}`, subagent: false, status: "running", activityRunStatus: "running",
      updatedAgeSecs: 1, itemCount: 20, blockedOnThreadWait: false,
      tasks: Array.from({ length: 10 }, (_, j) => ({
        id: `command-${i}-${j}`, kind: "command", awaited: true, childThreadId: null, child: null,
      })),
      commands: {
        agentPid: 100 + i, agentComm: "codex", count: 10, dCount: 0, cpuSecs: 6,
        top: Array.from({ length: 3 }, (_, j) => ({
          pid: 1000 + i * 10 + j, comm: "bun", cmd: "bun test", ageSecs: 15, cpuSecs: 2, state: "R", rssMb: 128,
        })),
      },
    }));
    const heartbeat = {
      slot: `hub:${instaSb.sandboxId}`, sandboxId: instaSb.sandboxId, event: "heartbeat", at: new Date().toISOString(),
      detail: { activeThreads: 20, liveAgents: 20, cpuLoad: 0.5,
        health: { v: 1, windowSecs: 30, vm: { cpus: 8, load1PerCpu: 0.5, memAvailPct: 60, io: null, memPsi: null }, chats } },
    };
    expect((await postWatchdog(JSON.stringify(heartbeat))).status).toBe(200);
    expect((await postWatchdog("null")).status).toBe(400);
    expect((await postWatchdog(JSON.stringify({ ...heartbeat, detail: { data: "x".repeat(128 * 1024) } }))).status).toBe(413);

    let releaseSave!: () => void;
    instaProvider.saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const bake = handle.environments.get("instabox")!.lifecycle.bake("base");
    const started = Date.now();
    while (!instaProvider.creates.some((c) => c.name.includes("t3-instabox-bake-base")) && Date.now() - started < 3_000) await Bun.sleep(10);
    expect(instaProvider.creates.some((c) => c.name.includes("t3-instabox-bake-base"))).toBe(true);
    while (!instaProvider.savedSnapshots.length && Date.now() - started < 3_000) await Bun.sleep(10);
    releaseSave();
    await bake;
    expect(instaProvider.savedSnapshots.some((snap) => snap.name === "base-t3-instabox")).toBe(true);
  }, 20_000);
});


describe("multi-environment unbaked project refs", () => {
  test("instabox reuses boat's cached refs for the same normalized repo, then falls back to main when no cache exists", async () => {
    const cfg = multiConfig(tempDir());
    cfg.projects["my-app"]!.repo = "https://github.com/Acme/Widget";
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: new MiniProvider("boat-mock", "http://127.0.0.1:1"), instabox: new MiniProvider("instabox-mock", "http://127.0.0.1:1") },
    });
    cleanups.push(() => handle.stop());

    // The same repository written in two common spellings must still share its read-only template cache.
    handle.environments.get("boat")!.config.projects["my-app"]!.repo = "git@github.com:Acme/Widget.git";
    handle.environments.get("instabox")!.config.projects["my-app"]!.repo = "https://github.com/acme/widget";
    const cachedRefs = {
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 2,
      refs: [
        { name: "master", current: true, isDefault: true, isRemote: false, worktreePath: null },
        { name: "origin/master", current: false, isDefault: true, isRemote: true, remoteName: "origin", worktreePath: null },
      ],
    };
    handle.environments.get("boat")!.state.updateHub((hub) => {
      hub.projectTemplates["my-app"] = { vcsRefs: cachedRefs };
    });

    const insta = await pairAndConnect(handle, cfg.controlHost, "instabox.test.local", "instabox");
    insta.request("refs-shared", "vcs.listRefs", { cwd: "/home/user/my-app" });
    const shared = await insta.waitForFrame((f) => f._tag === "Exit" && f.requestId === "refs-shared");
    expect((shared.exit as { value: unknown }).value).toEqual(cachedRefs);

    handle.environments.get("boat")!.state.updateHub((hub) => {
      delete hub.projectTemplates["my-app"];
    });
    insta.request("refs-fallback", "vcs.listRefs", { cwd: "/home/user/my-app" });
    const fallback = await insta.waitForFrame((f) => f._tag === "Exit" && f.requestId === "refs-fallback");
    const value = (fallback.exit as { value: { refs: Array<{ name: string; isDefault: boolean }>; hasPrimaryRemote: boolean; totalCount: number } }).value;
    expect(value.hasPrimaryRemote).toBe(true);
    expect(value.totalCount).toBe(2);
    expect(value.refs.map((r) => [r.name, r.isDefault])).toEqual([
      ["main", true],
      ["origin/main", true],
    ]);
  });

  test("shared lookup prefers a later environment's full refs over an earlier default-branch-only match", async () => {
    const cfg = multiConfig(tempDir());
    cfg.projects["my-app"]!.repo = "https://github.com/Acme/Widget";
    cfg.environments!.third = {
      host: "third.test.local",
      label: "Third Env",
      provider: { type: "instabox", apiKey: "test-key" },
      maxSandboxes: 2,
    };
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: {
        boat: new MiniProvider("boat-mock", "http://127.0.0.1:1"),
        instabox: new MiniProvider("instabox-mock", "http://127.0.0.1:1"),
        third: new MiniProvider("third-mock", "http://127.0.0.1:1"),
      },
    });
    cleanups.push(() => handle.stop());

    const fullRefs = {
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 2,
      refs: [
        { name: "trunk", current: true, isDefault: true, isRemote: false, worktreePath: null },
        { name: "origin/trunk", current: false, isDefault: true, isRemote: true, remoteName: "origin", worktreePath: null },
      ],
    };
    handle.environments.get("instabox")!.state.updateHub((hub) => {
      hub.projectTemplates["my-app"] = { defaultBranch: "master" };
    });
    handle.environments.get("third")!.state.updateHub((hub) => {
      hub.projectTemplates["my-app"] = { vcsRefs: fullRefs, defaultBranch: "trunk" };
    });

    const boat = await pairAndConnect(handle, cfg.controlHost, "boat.test.local", "boat");
    boat.request("refs-prefer-full", "vcs.listRefs", { cwd: "/home/user/my-app" });
    const preferred = await boat.waitForFrame((f) => f._tag === "Exit" && f.requestId === "refs-prefer-full");
    expect((preferred.exit as { value: unknown }).value).toEqual(fullRefs);

    handle.environments.get("third")!.state.updateHub((hub) => {
      delete hub.projectTemplates["my-app"];
    });
    boat.request("refs-default-only", "vcs.listRefs", { cwd: "/home/user/my-app" });
    const fallback = await boat.waitForFrame((f) => f._tag === "Exit" && f.requestId === "refs-default-only");
    const value = (fallback.exit as { value: { refs: Array<{ name: string; isDefault: boolean }> } }).value;
    expect(value.refs.map((r) => [r.name, r.isDefault])).toEqual([
      ["master", true],
      ["origin/master", true],
    ]);
  });
});

describe("adversarial review regression coverage", () => {
  const envs = `environments:
  boat:
    default: true
    host: boat.example.com
    provider: { type: boat }
  instabox:
    host: instabox.example.com
    provider: { type: instabox, apiKey: test-key }
`;
  const envsBothBoat = envs.replace("type: instabox, apiKey: test-key", "type: boat");

  test("L1 rejects root provider/hub.host with environments while hostless root hub supplies shared defaults", () => {
    expect(() => loadConfig(writeYaml(baseYaml(envs) + "\nprovider: { type: boat }\n"))).toThrow(/root "provider"/);
    const rootedHub = baseYaml(envs).replace("hub: { label: Defaults, maxSandboxes: 7 }", "hub: { host: dummy.example.com, maxSandboxes: 7 }");
    expect(() => loadConfig(writeYaml(rootedHub))).toThrow(/root "hub.host"/);
    const cfg = loadConfig(writeYaml(baseYaml(envs)));
    expect(cfg.hub?.host).toBeUndefined();
    const resolved = resolveEnvironmentConfigs(cfg);
    expect(resolved.map((env) => env.config.hub?.maxSandboxes)).toEqual([7, 7]);
  });

  test("L4 rejects host ports and unknown provider types; hubT3VersionWarning inspects every environment", () => {
    expect(() => loadConfig(writeYaml(baseYaml(envs.replace("host: instabox.example.com", "host: instabox.example.com:443"))))).toThrow(/without a :port/);
    expect(() => loadConfig(writeYaml(baseYaml(envs.replace("type: instabox", "type: mystery"))))).toThrow(/Valid provider types/);
    expect(() => loadConfig(writeYaml(baseYaml("provider: { type: mystery }\n")))).toThrow(/Valid provider types/);
    const warned = loadConfig(writeYaml(baseYaml(envs.replace("provider: { type: instabox, apiKey: test-key }", "provider: { type: instabox, apiKey: test-key }\n    t3: { version: latest }"))));
    expect(hubT3VersionWarning(warned)).toContain("instabox");
  });

  test("M4 runs per-environment boat and t3 overrides through full validation", () => {
    const withOverride = (override: string) => baseYaml(envs.replace("provider: { type: instabox, apiKey: test-key }", `provider: { type: instabox, apiKey: test-key }\n    ${override}`));
    expect(() => loadConfig(writeYaml(withOverride("t3: { persistProviderSessions: ['../../escape'] }")))).toThrow(/Invalid provider instance ID/);
    expect(() => loadConfig(writeYaml(withOverride("boat: { sandboxPrefix: '' }")))).toThrow(/sandboxPrefix/);
    expect(() => loadConfig(writeYaml(withOverride("boat: { injectFiles: [{ from: '~/.ssh/id_ed25519', to: '/tmp/key' }] }")))).toThrow(/SSH private keys/);
    expect(() => loadConfig(writeYaml(withOverride("t3: { channel: bogus }")))).toThrow(/channel/);
    expect(() => loadConfig(writeYaml(withOverride("boat: { sleepAfterSecs: nope }")))).toThrow(/sleepAfterSecs/);
    expect(() => loadConfig(writeYaml(withOverride("boat: { hostVisibility: sideways }")))).toThrow(/hostVisibility/);
    expect(() => loadConfig(writeYaml(withOverride("boat: { autoUpsize: { to: large, wat: 1 } }")))).toThrow(/autoUpsize\.wat/);
  });

  test("H1 derives isolated non-default namespaces and rejects empty, overlapping prefixes and duplicate snapshots", () => {
    const cfg = loadConfig(writeYaml(baseYaml(envsBothBoat)));
    const resolved = resolveEnvironmentConfigs(cfg);
    expect(resolved[0].config.boat.sandboxPrefix).toBe("t3s-");
    expect(resolved[0].config.boat.baseSnapshot).toBe("base-t3");
    expect(resolved[1].config.boat.sandboxPrefix).toBe("t3-instabox-");
    expect(resolved[1].config.boat.baseSnapshot).toBe("base-t3-instabox");

    const explicit = (text: string) => envsBothBoat.replace("host: instabox.example.com\n    provider: { type: boat }", `host: instabox.example.com\n    provider: { type: boat }\n    boat: { ${text} }`);
    expect(() => loadConfig(writeYaml(baseYaml(explicit("sandboxPrefix: t3s-"))))).toThrow(/overlapping sandbox prefixes/);
    expect(() => loadConfig(writeYaml(baseYaml(explicit("sandboxPrefix: ''"))))).toThrow(/sandboxPrefix/);
    expect(() => loadConfig(writeYaml(baseYaml(explicit("baseSnapshot: base-t3"))))).toThrow(/baseSnapshot/);

    const withProject = baseYaml(envsBothBoat).replace(
      "projects: {}",
      "projects:\n  my-app:\n    snapshot: env-my-app\n    workdir: /home/user/my-app\n  custom:\n    snapshot: custom-golden\n    workdir: /home/user/custom\n  scratch:\n    snapshot: base-t3\n    workdir: /home/user\n",
    );
    const projectResolved = resolveEnvironmentConfigs(loadConfig(writeYaml(withProject)));
    expect(projectResolved[0].config.projects["my-app"].snapshot).toBe("env-my-app");
    expect(projectResolved[0].config.projects.custom.snapshot).toBe("custom-golden");
    expect(projectResolved[0].config.projects.scratch.snapshot).toBe("base-t3");
    for (const projectName of ["my-app", "custom"] as const) {
      const snapshot = projectResolved[1].config.projects[projectName].snapshot;
      expect(snapshot).toMatch(/^senv-\d{2}-instabox-[0-9a-f]{4}-[0-9a-f]{8}-[a-z0-9-]+$/);
      expect(snapshot.length).toBeLessThanOrEqual(113);
      expect(snapshot.startsWith("env-")).toBe(false);
      expect(projectResolved[0].config.projects[projectName].snapshot).not.toBe(snapshot);
    }
    expect(projectResolved[1].config.projects["my-app"].snapshot).toContain("-my-app");
    expect(projectResolved[1].config.projects.custom.snapshot).toContain("-custom-golden");
    expect(projectResolved[1].config.projects.scratch.snapshot).toBe("base-t3-instabox");

    const dynamicState = new StateStore(tempDir(), projectResolved[1].config, { projectSnapshotNamespace: "instabox" });
    const stored = dynamicState.addDynamicProject("dynamic-app", { snapshot: "env-dynamic-app", workdir: "/home/user/dynamic-app" });
    expect(stored.snapshot).toBe(namespacedProjectSnapshotName("instabox", "dynamic-app", "env-dynamic-app"));
    expect(dynamicState.getAllProjects(projectResolved[1].config)["dynamic-app"].snapshot).toBe(stored.snapshot);
    expect(stored.snapshot).not.toBe("env-instabox-dynamic-app");
  });

  test("N1 rejects cross-environment project snapshots colliding with each other or another environment's base snapshot", () => {
    const collisions = `environments:
  boat:
    default: true
    host: boat.example.com
    provider: { type: boat }
  dev:
    host: dev.example.com
    provider: { type: boat }
`;
    const projects = `projects:
  app:
    snapshot: env-app
    workdir: /home/user/app
  dev-app:
    snapshot: env-dev-app
    workdir: /home/user/dev-app
`;
    const resolved = resolveEnvironmentConfigs(loadConfig(writeYaml(baseYaml(collisions).replace("projects: {}", projects))));
    expect(resolved[0].config.projects["dev-app"].snapshot).toBe("env-dev-app");
    expect(resolved[1].config.projects.app.snapshot).not.toBe("env-dev-app");
    expect(resolved[1].config.projects.app.snapshot).toMatch(/^senv-/);

    const baseCollision = baseYaml(collisions).replace("projects: {}", "projects:\n  bad:\n    snapshot: base-t3-dev\n    workdir: /home/user/bad\n");
    expect(() => loadConfig(writeYaml(baseCollision))).toThrow(/baseSnapshot/);

    const crafted = namespacedProjectSnapshotName("dev", "app", "env-app");
    const projectCollision = baseYaml(collisions).replace("projects: {}", `projects:\n  bad:\n    snapshot: ${crafted}\n    workdir: /home/user/bad\n`);
    expect(() => loadConfig(writeYaml(projectCollision))).toThrow(/both resolve to snapshot/);
  });

  test("N4 auto-derives non-overlapping hashed sandbox prefixes for staging and staging-eu", () => {
    const stagingEnvs = `environments:
  boat:
    default: true
    host: boat.example.com
    provider: { type: boat }
  staging:
    host: staging.example.com
    provider: { type: boat }
  staging-eu:
    host: staging-eu.example.com
    provider: { type: boat }
`;
    const resolved = resolveEnvironmentConfigs(loadConfig(writeYaml(baseYaml(stagingEnvs))));
    const staging = resolved.find((env) => env.id === "staging")!.config.boat.sandboxPrefix;
    const stagingEu = resolved.find((env) => env.id === "staging-eu")!.config.boat.sandboxPrefix;
    expect(staging).toMatch(/^t3-staging-[0-9a-f]{4}-$/);
    expect(stagingEu).toMatch(/^t3-staging-eu-[0-9a-f]{4}-$/);
    expect(staging.startsWith(stagingEu) || stagingEu.startsWith(staging)).toBe(false);

    const explicitOverlap = stagingEnvs.replace(
      "host: staging.example.com\n    provider: { type: boat }",
      "host: staging.example.com\n    provider: { type: boat }\n    boat: { sandboxPrefix: t3-staging- }",
    ).replace(
      "host: staging-eu.example.com\n    provider: { type: boat }",
      "host: staging-eu.example.com\n    provider: { type: boat }\n    boat: { sandboxPrefix: t3-staging-eu-x- }",
    );
    expect(() => loadConfig(writeYaml(baseYaml(explicitOverlap)))).toThrow(/t3a-.*t3b-/);
  });

  test("H2 keeps slots only on the explicit default environment even when it is not first", () => {
    const reordered = `environments:
  instabox:
    host: instabox.example.com
    provider: { type: instabox, apiKey: test-key }
  boat:
    default: true
    host: boat.example.com
    provider: { type: boat }
`;
    const yaml = baseYaml(reordered).replace("slots: []", "slots:\n  - name: boat-1\n    label: Boat One\n");
    const resolved = resolveEnvironmentConfigs(loadConfig(writeYaml(yaml)));
    const boat = resolved.find((env) => env.id === "boat")!;
    const instabox = resolved.find((env) => env.id === "instabox")!;
    expect(boat.isDefault).toBe(true);
    expect(boat.config.slots).toHaveLength(1);
    expect(instabox.config.slots).toEqual([]);
  });

  test("M5 parses CLI --env forms, rejects missing values and unknown flags, and MCP forwards env", async () => {
    expect(parseControlCliArgs("token", ["hub", "--env", "instabox"])).toMatchObject({ args: ["hub"], env: "instabox" });
    expect(parseControlCliArgs("token", ["hub", "--env=instabox"])).toMatchObject({ args: ["hub"], env: "instabox" });
    expect(() => parseControlCliArgs("token", ["--env"])).toThrow(/Missing value/);
    expect(parseControlCliArgs("bake", ["my-app"])).toEqual({ args: ["my-app"], force: false });
    expect(parseControlCliArgs("bake", ["base", "--backend", "vps", "--env", "boat"])).toEqual({ args: ["base"], env: "boat", backend: "vps", force: false });
    expect(parseControlCliArgs("bake", ["--backend=vps", "base"])).toMatchObject({ args: ["base"], backend: "vps" });
    for (const argv of [["base", "--backend"], ["base", "--backend", "--env"], ["--backend="]]) {
      expect(() => parseControlCliArgs("bake", argv)).toThrow(/Missing value after --backend/);
    }
    expect(() => parseControlCliArgs("status", ["--backend", "vps"])).toThrow(/Unknown flag/);
    expect(() => parseControlCliArgs("token", ["--bogus"])).toThrow(/Unknown flag/);
    expect(() => parseControlCliArgs("serve", ["--env", "instabox"])).toThrow(/--env is not supported/);
    expect(() => parseControlCliArgs("self-update", ["--env=instabox"])).toThrow(/--env is not supported/);
    expect(controlPathWithEnv("/api/status", "instabox")).toBe("/api/status?env=instabox");

    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    const api = {
      async call(path: string, body?: Record<string, unknown>) {
        calls.push({ path, ...(body ? { body } : {}) });
        return { ok: true };
      },
    };
    await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sentinel_status", arguments: { env: "instabox" } } }, api);
    await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sentinel_spawn", arguments: { project: "my-app", env: "instabox" } } }, api);
    expect(calls[0].path).toBe("/api/status?env=instabox");
    expect(calls[1].path).toBe("/api/spawn?env=instabox");
    expect(calls[1].body?.env).toBe("instabox");
  });

  test("M2 scopes idempotency keys and job records by environment", async () => {
    const jobs = new JobManager();
    const a = jobs.start("bake", async () => "a", "same-key", "boat");
    const b = jobs.start("bake", async () => "b", "same-key", "instabox");
    const again = jobs.start("bake", async () => "again", "same-key", "boat");
    expect(a.id).not.toBe(b.id);
    expect(again.id).toBe(a.id);
    await Bun.sleep(5);
    const listed = jobs.list();
    expect(listed.find((job) => job.id === a.id)?.envId).toBe("boat");
    expect(listed.find((job) => job.id === b.id)?.envId).toBe("instabox");
  });

  test("L2 isolates preview bootstrap/session tokens and WebSocket upgrades across colliding sandbox ids", async () => {
    const exposePort = async () => ({ url: "http://127.0.0.1:3000/" });
    const upgradeCalls: unknown[] = [];
    const upgradeServer = {
      upgrade: (_req: Request, options: { data: unknown }) => {
        upgradeCalls.push(options.data);
        return true;
      },
    };
    const opts = {
      domain: "example.com",
      signingSecret: "secret",
      exposePort,
      isSandboxRunning: () => true,
      secureCookies: false,
    };
    const a = new HubPortGateway({ ...opts, envId: "boat" });
    const b = new HubPortGateway({ ...opts, envId: "instabox" });
    const aUrl = new URL(a.buildPreviewUrl("same-sandbox", 3000, "/app"));
    b.buildPreviewUrl("same-sandbox", 3000, "/app"); // same sandbox slug mapping without slug salts: the HMAC key must be the isolation boundary

    const cross = await b.handleHttp(new Request(aUrl, { headers: { host: aUrl.host } }), upgradeServer);
    expect(cross?.status).toBe(401);

    const valid = await a.handleHttp(new Request(aUrl, { headers: { host: aUrl.host } }), upgradeServer);
    expect(valid?.status).toBe(302);
    const cookie = valid?.headers.get("set-cookie")?.split(";")[0];
    expect(cookie).toBeTruthy();
    const wsReq = new Request(`${aUrl.origin}/socket`, {
      headers: { host: aUrl.host, cookie: cookie!, upgrade: "websocket", connection: "Upgrade" },
    });
    const wsResponse = await a.handleHttp(wsReq, upgradeServer);
    expect(wsResponse).toBeUndefined();
    expect(upgradeCalls).toHaveLength(1);

    const crossWs = await b.handleHttp(wsReq, upgradeServer);
    expect(crossWs?.status).toBe(401);
    expect(upgradeCalls).toHaveLength(1);
  });
});

describe("multi-environment runtime adversarial regressions", () => {
  test("H1 reaper never deletes another environment's sandbox on a shared provider account", async () => {
    const vm = startFakeVm("shared-reaper");
    const sharedProvider = new MiniProvider("shared", vm.url);
    const cfg = multiConfig(tempDir());
    cfg.environments!.instabox.provider = { type: "boat" };
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: sharedProvider, instabox: sharedProvider },
    });
    cleanups.push(() => handle.stop());

    const victimId = await sharedProvider.create({ name: "t3s-victim", size: "default", fromSnapshot: "base-t3" });
    const orphanId = await sharedProvider.create({ name: "t3s-orphan", size: "default", fromSnapshot: "base-t3" });
    handle.environments.get("instabox")!.state.setHubSandbox({
      sandboxId: victimId,
      project: "my-app",
      hubProjectId: "hub-project",
      vmProjectId: "vm-project",
      snapshot: "env-instabox-my-app",
      size: "default",
      upstreamUrl: vm.url,
      upstreamToken: "token",
      watchdogSecret: "watchdog",
      llmToken: null,
      klavAgentName: null,
      threadIds: [],
      worktreePaths: [],
      phase: "running",
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      lastHeartbeatAt: null,
      sleepingSince: null,
    });

    await handle.environments.get("boat")!.lifecycle.reaperTick();
    expect(sharedProvider.deleted).toContain(orphanId);
    expect(sharedProvider.deleted).not.toContain(victimId);
  });

  test("H2 pairs slots through the explicit default environment while the non-default environment owns none", async () => {
    const cfg = multiConfig(tempDir());
    cfg.slots = [{ name: "boat-1", label: "Boat One" }];
    cfg.environments = {
      instabox: cfg.environments!.instabox,
      boat: { ...cfg.environments!.boat, default: true },
    };
    const vm = startFakeVm("slots-default");
    const provider = new MiniProvider("slots-provider", vm.url);
    const handle = createSentinelServer(cfg, provider, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;
    const headers = { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" };
    const pairDefault = await fetch(`${base}/api/pair`, { method: "POST", headers, body: JSON.stringify({ slot: "boat-1" }) });
    expect(pairDefault.status).toBe(200);
    const pairSecondary = await fetch(`${base}/api/pair?env=instabox`, { method: "POST", headers, body: JSON.stringify({ slot: "boat-1" }) });
    expect(pairSecondary.status).toBe(400);
    expect(handle.environments.get("instabox")!.state.listSlots()).toEqual([]);
  });

  test("M1 and L3 enable dashboard Boat OAuth and use isolated per-environment OAuth managers", async () => {
    const cfg = multiConfig(tempDir());
    cfg.environments!.boat.provider = { type: "boat-api", clientId: "boatapp_default" };
    cfg.environments!.instabox.provider = { type: "boat-api", clientId: "boatapp_secondary" };
    const handle = createSentinelServer(cfg, undefined, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const managers = handle.boatOAuthByEnv!;
    expect(managers.get("boat")?.clientId).toBe("boatapp_default");
    expect(managers.get("instabox")?.clientId).toBe("boatapp_secondary");
    expect(managers.get("boat")).not.toBe(managers.get("instabox"));
    expect(managers.get("boat")?.storageStateDir).not.toBe(managers.get("instabox")?.storageStateDir);

    const res = await fetch(`http://127.0.0.1:${handle.server.port}/api/dashboard-auth`, { headers: { host: cfg.controlHost } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { boatOAuthEnabled: boolean }).boatOAuthEnabled).toBe(true);
  });

  test("M2 control-plane jobs carry envId and same idempotency keys do not collide across environments", async () => {
    const vm = startFakeVm("jobs-env");
    const provider = new MiniProvider("jobs-provider", vm.url);
    const cfg = multiConfig(tempDir());
    const handle = createSentinelServer(cfg, provider, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    for (const env of handle.environments.values()) {
      (env.lifecycle as unknown as { bake: (target: string) => Promise<unknown> }).bake = async (target) => ({ target, snapshot: "fake" });
    }
    const base = `http://127.0.0.1:${handle.server.port}`;
    const headers = { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" };
    const post = (env: string) => fetch(`${base}/api/bake?env=${env}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target: "base", async: true, idempotencyKey: "same" }),
    });
    const [ra, rb] = await Promise.all([post("boat"), post("instabox")]);
    expect(ra.status).toBe(202);
    expect(rb.status).toBe(202);
    const [ja, jb] = [((await ra.json()) as { jobId: string }).jobId, ((await rb.json()) as { jobId: string }).jobId];
    expect(ja).not.toBe(jb);
    const list = (await (await fetch(`${base}/api/jobs`, { headers })).json()) as { jobs: Array<{ id: string; envId?: string }> };
    expect(list.jobs.find((job) => job.id === ja)?.envId).toBe("boat");
    expect(list.jobs.find((job) => job.id === jb)?.envId).toBe("instabox");
  });

  test("N1 runtime project registration returns and stores collision-proof resolved snapshots per environment", async () => {
    const vm = startFakeVm("runtime-projects");
    const provider = new MiniProvider("runtime-provider", vm.url);
    const cfg = multiConfig(tempDir());
    cfg.klav = { mode: "proxy", defaultTtl: "1h", defaultAllow: [], defaultDeny: [], defaultExpires: "1h" };
    cfg.environments!.instabox.githubGitProfiles = { owner: "github-git" };
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: provider, instabox: provider },
    });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;
    const headers = { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" };
    const post = (body: Record<string, unknown>) => fetch(`${base}/api/projects`, { method: "POST", headers, body: JSON.stringify(body) });

    const secondaryRes = await post({ repo: "owner/runtime-app", name: "runtime-app", bake: false, env: "instabox" });
    expect(secondaryRes.status).toBe(200);
    const secondary = (await secondaryRes.json()) as { project: { snapshot: string } };
    expect(secondary.project).toMatchObject({ klav: { gitProfile: "github-git" } });
    const status = await fetch(`${base}/api/status?env=instabox`, { headers });
    const body = await status.json() as { projects: Array<{ name: string; gitProfile: string | null }> };
    expect(body.projects.find(p => p.name === "runtime-app")?.gitProfile).toBe("github-git");
    expect(secondary.project.snapshot).toMatch(/^senv-08-instabox-[0-9a-f]{4}-[0-9a-f]{8}-runtime-app$/);
    expect(secondary.project.snapshot).toBe(handle.environments.get("instabox")!.state.getAllProjects(handle.environments.get("instabox")!.config)["runtime-app"].snapshot);

    const defaultRes = await post({ repo: "owner/default-app", name: "default-app", bake: false });
    expect(defaultRes.status).toBe(200);
    const def = (await defaultRes.json()) as { project: { snapshot: string } };
    expect(def.project.snapshot).toBe("env-default-app");
    expect(def.project).not.toHaveProperty("klav");
    expect(def.project.snapshot).not.toBe(secondary.project.snapshot);
  });

  test("N2 honors body.env on project deletion and resize, and rejects env on process-wide routes", async () => {
    const vm = startFakeVm("body-env");
    const provider = new MiniProvider("body-env-provider", vm.url);
    const cfg = multiConfig(tempDir());
    const handle = createSentinelServer(cfg, provider, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;
    const headers = { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" };
    const project = { snapshot: "env-dynamic-x", workdir: "/home/user/dynamic-x" };
    handle.environments.get("boat")!.state.addDynamicProject("dynamic-x", project);
    handle.environments.get("instabox")!.state.addDynamicProject("dynamic-x", project);

    const unknown = await fetch(`${base}/api/projects/dynamic-x`, { method: "DELETE", headers, body: JSON.stringify({ env: "missing" }) });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: string }).error).toContain("Unknown environment: missing");
    const del = await fetch(`${base}/api/projects/dynamic-x`, { method: "DELETE", headers, body: JSON.stringify({ env: "instabox" }) });
    expect(del.status).toBe(200);
    expect(handle.environments.get("instabox")!.state.getAllProjects(handle.environments.get("instabox")!.config)["dynamic-x"]).toBeUndefined();
    expect(handle.environments.get("boat")!.state.getAllProjects(handle.environments.get("boat")!.config)["dynamic-x"]).toBeDefined();

    const now = new Date().toISOString();
    handle.environments.get("instabox")!.state.setHubSandbox({
      sandboxId: "secondary-sb",
      project: "my-app",
      hubProjectId: "hub-project",
      vmProjectId: "vm-project",
      snapshot: "snapshot",
      size: "default",
      upstreamUrl: vm.url,
      upstreamToken: "token",
      watchdogSecret: "watchdog",
      llmToken: null,
      klavAgentName: null,
      threadIds: [],
      worktreePaths: [],
      phase: "sleeping",
      createdAt: now,
      lastActiveAt: now,
      lastHeartbeatAt: null,
      sleepingSince: now,
    });
    const calls: string[] = [];
    for (const [id, env] of handle.environments) {
      env.hub!.upsizeHubSandbox = async (sandboxId, targetSize) => {
        calls.push(`${id}:${sandboxId}:${targetSize}`);
        return { ok: true, sandboxId, previousSize: "default", targetSize, upsizedAt: now, continuedThreadIds: [], continueErrors: {} };
      };
    }
    const resize = await fetch(`${base}/api/hub/sandboxes/secondary-sb/resize`, {
      method: "POST",
      headers,
      body: JSON.stringify({ size: "large", env: "instabox" }),
    });
    expect(resize.status).toBe(200);
    expect(calls).toEqual(["instabox:secondary-sb:large"]);

    const rejected = await fetch(`${base}/api/self-update/apply`, { method: "POST", headers, body: JSON.stringify({ env: "instabox" }) });
    expect(rejected.status).toBe(400);
    expect(((await rejected.json()) as { error: string }).error).toContain("does not accept an environment target");

    const rejectedQuery = await fetch(`${base}/api/self-update/apply?env=instabox`, {
      method: "POST",
      headers,
      body: JSON.stringify({ force: false }),
    });
    expect(rejectedQuery.status).toBe(400);
    expect(((await rejectedQuery.json()) as { error: string }).error).toContain("does not accept an environment target");
  });

  test("N3 Boat OAuth control routes never borrow another environment's manager", async () => {
    const cfg = multiConfig(tempDir());
    cfg.environments!.instabox.provider = { type: "boat-api", clientId: "boatapp_secondary" };
    const handle = createSentinelServer(cfg, undefined, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const secondary = handle.boatOAuthByEnv!.get("instabox")!;
    let disconnects = 0;
    secondary.disconnect = async () => {
      disconnects += 1;
    };
    const base = `http://127.0.0.1:${handle.server.port}`;
    const headers = { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" };

    const status = (await (await fetch(`${base}/api/status`, { headers })).json()) as { boatOAuth: { configured: boolean } };
    expect(status.boatOAuth.configured).toBe(false);
    const wrong = await fetch(`${base}/api/boat/oauth/disconnect`, { method: "POST", headers, body: "{}" });
    expect(wrong.status).toBe(400);
    expect(disconnects).toBe(0);
    const right = await fetch(`${base}/api/boat/oauth/disconnect`, { method: "POST", headers, body: JSON.stringify({ env: "instabox" }) });
    expect(right.status).toBe(200);
    expect(disconnects).toBe(1);
  });

  test("N5 self-update defers for a secondary environment's real active bake through the HTTP update path", async () => {
    const vm = startFakeVm("self-update-busy");
    const boatProvider = new MiniProvider("boat-self-update", vm.url);
    const instaProvider = new MiniProvider("instabox-self-update", vm.url);
    let releaseSave!: () => void;
    instaProvider.saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const runCmd = async (cmd: string[]) => {
      const line = cmd.join(" ");
      if (line === "git rev-parse --is-inside-work-tree") return { exitCode: 0, stdout: "true\n", stderr: "" };
      if (line === "git rev-parse --abbrev-ref HEAD") return { exitCode: 0, stdout: "main\n", stderr: "" };
      if (line === "git rev-parse --short HEAD") return { exitCode: 0, stdout: "abc1234\n", stderr: "" };
      if (line === "git status --porcelain --untracked-files=no") return { exitCode: 0, stdout: "", stderr: "" };
      if (line === "git fetch --quiet origin main") return { exitCode: 0, stdout: "", stderr: "" };
      if (line === "git rev-parse --short origin/main") return { exitCode: 0, stdout: "def5678\n", stderr: "" };
      if (line === "git rev-list --count HEAD..origin/main") return { exitCode: 0, stdout: "2\n", stderr: "" };
      if (line === "git merge-base --is-ancestor HEAD origin/main") return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 1, stdout: "", stderr: `unexpected cmd: ${line}` };
    };
    const cfg = multiConfig(tempDir());
    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: boatProvider, instabox: instaProvider },
      selfUpdateRunCmd: runCmd,
      selfUpdateRepoDir: "/tmp/fake-repo",
    });
    cleanups.push(() => handle.stop());

    const bake = handle.environments.get("instabox")!.lifecycle.bake("base");
    await until(() => instaProvider.creates.some((c) => c.name.includes("bake-base")));
    const res = await fetch(`http://127.0.0.1:${handle.server.port}/api/self-update/apply`, {
      method: "POST",
      headers: { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" },
      body: JSON.stringify({ force: false }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deferred?: boolean; reason?: string };
    expect(body.deferred).toBe(true);
    expect(body.reason).toContain("[instabox] 1 active bake(s)");
    releaseSave();
    await bake;
  }, 20_000);

  test("N5 slot host routing redeems a pairing code when the default environment is not first", async () => {
    const cfg = multiConfig(tempDir());
    cfg.slots = [{ name: "boat-1", label: "Boat One" }];
    cfg.environments = {
      instabox: cfg.environments!.instabox,
      boat: { ...cfg.environments!.boat, default: true },
    };
    const vm = startFakeVm("slot-route");
    const provider = new MiniProvider("slot-route-provider", vm.url);
    const handle = createSentinelServer(cfg, provider, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const headers = { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" };
    const pair = await fetch(`http://127.0.0.1:${handle.server.port}/api/pair`, { method: "POST", headers, body: JSON.stringify({ slot: "boat-1" }) });
    expect(pair.status).toBe(200);
    const { code } = (await pair.json()) as { code: string };
    const token = await fetch(`http://127.0.0.1:${handle.server.port}/oauth/token`, {
      method: "POST",
      headers: { host: "boat-1.example.com", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ subject_token: code, client_label: "slot-route" }),
    });
    expect(token.status).toBe(200);
    expect(((await token.json()) as { access_token?: string }).access_token).toBeTruthy();
  });

  test("N1 preserves baseSnapshot for inherited scratch projects and hub MCP t3_project_create in non-default environments", async () => {
    const vm = startFakeVm("base-snap-preserve");
    const boatProvider = new MiniProvider("boat-base-preserve", vm.url);
    const instaProvider = new MiniProvider("instabox-base-preserve", vm.url);
    const cfg = multiConfig(tempDir());
    cfg.projects = {
      scratch: { snapshot: cfg.boat.baseSnapshot, workdir: "/home/user/scratch" },
    };

    const resolved = resolveEnvironmentConfigs(cfg);
    const boatEnvCfg = resolved.find((e) => e.id === "boat")!;
    const instaEnvCfg = resolved.find((e) => e.id === "instabox")!;
    expect(boatEnvCfg.config.projects.scratch.snapshot).toBe("base-t3");
    expect(instaEnvCfg.config.projects.scratch.snapshot).toBe("base-t3-instabox");

    const handle = createSentinelServer(cfg, undefined, {
      startBackgroundLoops: false,
      providers: { boat: boatProvider, instabox: instaProvider },
    });
    cleanups.push(() => handle.stop());

    const instaEnv = handle.environments.get("instabox")!;
    // selfUpdateProjectTargets skips projects pointing at the env's baseSnapshot.
    const projectTargets = (instaEnv.hub as unknown as { selfUpdateProjectTargets: () => string[] }).selfUpdateProjectTargets();
    expect(projectTargets).toEqual([]);

    // Dynamic project created via t3_project_create (stores env baseSnapshot) or root base-t3 stays on base-t3-instabox.
    const baseUrl = `http://127.0.0.1:${handle.server.port}`;
    const ctrlHeaders = { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" };
    const tokRes = await fetch(`${baseUrl}/api/token`, {
      method: "POST",
      headers: ctrlHeaders,
      body: JSON.stringify({ slot: "hub", label: "mcp-test", env: "instabox" }),
    });
    expect(tokRes.status).toBe(200);
    const { token: accessToken } = (await tokRes.json()) as { token: string };

    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        host: cfg.environments!.instabox.host,
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "t3_project_create",
          arguments: { title: "scratch-pad", workspaceRoot: "/home/user/scratch-pad" },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const createdProject = instaEnv.state.getAllProjects(instaEnv.config)["scratch-pad"];
    expect(createdProject?.snapshot).toBe("base-t3-instabox");

    // Root base snapshot passed directly to addDynamicProject also maps to the env's baseSnapshot.
    const rootMapped = instaEnv.state.addDynamicProject("root-base-scratch", {
      snapshot: "base-t3",
      workdir: "/home/user/root-base-scratch",
    });
    expect(rootMapped.snapshot).toBe("base-t3-instabox");

    // Spawning against both the t3_project_create project and inherited scratch project gets past
    // the golden snapshot check and boots directly from base-t3-instabox.
    const spawnHub = (instaEnv.hub as unknown as {
      doSpawnSandboxForThread: (projectKey: string, threadId: string) => Promise<{ snapshot: string }>;
    }).doSpawnSandboxForThread.bind(instaEnv.hub);
    const createdSpawn = await spawnHub("scratch-pad", "thread-scratch-pad");
    expect(createdSpawn.snapshot).toBe("base-t3-instabox");
    expect(instaProvider.creates.at(-1)?.fromSnapshot).toBe("base-t3-instabox");

    const inheritedSpawn = await spawnHub("scratch", "thread-inherited-scratch");
    expect(inheritedSpawn.snapshot).toBe("base-t3-instabox");
    expect(instaProvider.creates.at(-1)?.fromSnapshot).toBe("base-t3-instabox");
  });

});

describe("one environment over a pool of backends", () => {
  function poolSetup(klav?: KlavClient, backends: { vps?: Partial<PoolBackend>; cloud?: Partial<PoolBackend> } = {}) {
    const vm = startFakeVm("pool");
    const primary = new MiniProvider("primary-mock", vm.url);
    const burst = new MiniProvider("burst-mock", vm.url);
    // The burst backend never got a bake
    burst.listSnapshots = async () => [];
    const pool = new PoolProvider({
      backends: [
        { id: "vps", provider: primary, ...backends.vps },
        { id: "cloud", provider: burst, ...backends.cloud },
      ],
    });
    const cfg = multiConfig(tempDir());
    delete cfg.environments;
    cfg.hub = { host: "hub.test.local", label: "Pool", maxSandboxes: 5 } as SentinelConfig["hub"];
    cfg.t3.installProviders = ["antigravity"];
    cfg.projects["my-app"]!.bakeCmd = "echo cold-setup";
    if (klav) {
      cfg.klav = { mode: "proxy", defaultTtl: "1h", defaultAllow: [], defaultDeny: [], defaultExpires: "1h", profiles: ["github"] };
      cfg.slots = [{ name: "slot-1", label: "Slot 1" }] as SentinelConfig["slots"];
    }
    const handle = createSentinelServer(cfg, pool, { startBackgroundLoops: false, ...(klav ? { klav } : {}) });
    cleanups.push(() => handle.stop());
    return { primary, burst, pool, cfg, handle, hub: handle.hub!, lifecycle: handle.lifecycle, state: handle.state };
  }
  const down = async (): Promise<never> => {
    throw new Error("ECONNREFUSED");
  };

  test("with the primary down, a chat starts on the next backend without its snapshot, and the primary's chats survive the reaper", async () => {
    const { primary, burst, hub, lifecycle, state } = poolSetup();
    const first = await hub.spawnSandboxForThread("my-app", "thread-one");
    expect(first.sandboxId).toBe("vps__primary-mock-sb-1");
    expect(first.snapshot).toBe("env-my-app");
    expect(primary.execScripts.join("\n")).not.toContain("cold-setup");
    expect(primary.execScripts.join("\n")).not.toContain("T3_INSTALL_PROVIDERS");

    Object.assign(primary, { create: down, list: down, listSnapshots: down });
    const second = await hub.spawnSandboxForThread("my-app", "thread-two");
    expect(second.sandboxId).toBe("cloud__burst-mock-sb-1");
    expect(second.snapshot).toBe("base-image");
    expect(burst.creates[0].fromSnapshot).toBeUndefined();
    expect(burst.execScripts.join("\n")).toContain("cold-setup");
    expect(burst.execScripts.join("\n")).toContain("T3_INSTALL_PROVIDERS='antigravity'");

    state.queueDelete("vps__pending", "test");
    await lifecycle.reaperTick();
    expect(state.listHubSandboxes().map((s) => s.sandboxId).sort()).toEqual([second.sandboxId, first.sandboxId]);
    expect(state.listPendingDeletes().map((d) => d.sandboxId)).toEqual(["vps__pending"]);

    // A reachable backend that no longer lists a VM still means it is gone
    await burst.delete("burst-mock-sb-1");
    await lifecycle.reaperTick();
    expect(state.listHubSandboxes().map((s) => s.sandboxId)).toEqual([first.sandboxId]);
  });

  test("the reaper deletes orphans on any backend, but not the VM of a chat from before the pool", async () => {
    const { primary, burst, hub, lifecycle, state } = poolSetup();
    const record = await hub.spawnSandboxForThread("my-app", "thread-old");
    state.removeHubSandbox(record.sandboxId);
    state.setHubSandbox({ ...record, sandboxId: "primary-mock-sb-1" });
    const orphan = await burst.create({ name: "t3s-orphan", size: "default" });
    await lifecycle.reaperTick();
    expect(burst.deleted).toEqual([orphan]);
    expect(primary.deleted).toEqual([]);
    expect(state.getHubSandbox("primary-mock-sb-1")).toBeDefined();
  });

  test("chats and slots bring klav-forward only to a VM that did not boot from a snapshot", async () => {
    const calls: Array<{ sandboxId: string; opts?: KlavProvisionOptions }> = [];
    const { primary, burst, hub, lifecycle } = poolSetup({
      async provisionForSandbox(_boat, sandboxId, _project, _home, opts) {
        calls.push({ sandboxId, opts });
        return { agentName: `klav-${sandboxId}`, project: "" };
      },
      async revokeForSandbox() {},
    });
    const ensured = () => calls.splice(0).map((c) => [c.sandboxId, c.opts?.ensureForwarder]);

    const warm = await hub.spawnSandboxForThread("my-app", "thread-warm");
    await lifecycle.spawn("my-app", { slot: "slot-1" });
    expect(ensured()).toEqual([["vps__primary-mock-sb-1", undefined], ["vps__primary-mock-sb-2", undefined]]);

    primary.create = down;
    await hub.spawnSandboxForThread("my-app", "thread-cold");
    await lifecycle.spawn("my-app", { slot: "slot-1", replace: true });
    expect(ensured()).toEqual([["cloud__burst-mock-sb-1", true], ["cloud__burst-mock-sb-2", true]]);

    // Without snapshots anywhere every boot is a cold one
    primary.capabilities.delete("snapshots");
    burst.capabilities.delete("snapshots");
    await hub.spawnSandboxForThread("my-app", "thread-plain");
    await lifecycle.spawn("my-app", { slot: "slot-1", replace: true });
    expect(ensured().map(([, ensure]) => ensure)).toEqual([true, true]);
    expect(warm.klavAgentName).toBe("klav-vps__primary-mock-sb-1");
  });

  test("POST /api/bake takes an optional pool backend and refuses a wrong one before starting a job", async () => {
    const { primary, burst, cfg, handle } = poolSetup();
    const post = async (body: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${handle.server.port}/api/bake`, {
        method: "POST",
        headers: { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    for (const backend of ["", "  ", 7, null, ["cloud"]]) {
      expect(await post({ target: "base", backend, async: true })).toEqual({
        status: 400,
        body: { ok: false, error: '"backend" must be a non-empty string' },
      });
    }
    const unknown = await post({ target: "base", backend: "nope", async: true });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toContain("available: vps, cloud");
    expect([...primary.creates, ...burst.creates]).toEqual([]);

    const one = await post({ target: "base", backend: " cloud " });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ ok: true, target: "base", snapshot: "base-t3", backends: [{ id: "cloud", ok: true }] });
    expect(primary.creates).toEqual([]);
    const all = await post({ target: "base" });
    expect((all.body.backends as Array<{ id: string }>).map((b) => b.id)).toEqual(["vps", "cloud"]);
  });

  test("POST /api/bake refuses a backend when the provider is not a pool", async () => {
    const vm = startFakeVm("no-pool");
    const provider = new MiniProvider("single", vm.url);
    const cfg = multiConfig(tempDir());
    delete cfg.environments;
    const handle = createSentinelServer(cfg, provider, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const res = await fetch(`http://127.0.0.1:${handle.server.port}/api/bake`, {
      method: "POST",
      headers: { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" },
      body: JSON.stringify({ target: "base", backend: "vps", async: true }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('provider "single" is not a pool');
    expect(provider.creates).toEqual([]);
  });

  /** `sleepAfterSecs` of each watchdog config put in a VM, in order (the files travel in an uncompressed tar). */
  function watchdogSleeps(...providers: MiniProvider[]): number[] {
    const written: number[] = [];
    for (const provider of providers) {
      provider.upload = async (_id, localPath) => {
        const match = readFileSync(localPath, "latin1").match(/"watchdogSecret": "[^"]+",\s+"sleepAfterSecs": ([^,\s]+),/);
        if (match) written.push(Number(match[1]));
      };
    }
    return written;
  }
  const setBackendSleep = (pool: PoolProvider, id: string, secs: number | undefined) => {
    (pool as unknown as { backends: PoolBackend[] }).backends.find((b) => b.id === id)!.sleepAfterSecs = secs;
  };

  test("each chat VM's watchdog gets its own backend's sleepAfterSecs, and a wake rewrites it only when it changed", async () => {
    const { primary, burst, pool, cfg, hub, state } = poolSetup(undefined, { vps: { sleepAfterSecs: 0, maxActive: 1 }, cloud: { sleepAfterSecs: 180 } });
    const written = watchdogSleeps(primary, burst);
    const own = (await hub.spawnSandboxForThread("my-app", "thread-own")).sandboxId;
    const rented = (await hub.spawnSandboxForThread("my-app", "thread-rented")).sandboxId;
    expect([own, rented].map((id) => id.split("__")[0])).toEqual(["vps", "cloud"]);
    expect(written.splice(0)).toEqual([0, 180]);

    const rewake = async (id: string) => {
      state.updateHubSandbox(id, (s) => void (s.phase = "sleeping"));
      await hub.wakeHubSandbox(id);
      return written.splice(0);
    };
    expect(await rewake(own)).toEqual([]);
    setBackendSleep(pool, "cloud", 0);
    expect(await rewake(rented)).toEqual([0]);
    expect(await rewake(rented)).toEqual([]);

    // VMs from before the written value was kept: rewritten unless they can only have the environment's
    const forget = (id: string) => state.updateHubSandbox(id, (s) => void delete s.sleepAfterSecs);
    forget(own);
    expect(await rewake(own)).toEqual([0]);
    setBackendSleep(pool, "vps", cfg.boat.sleepAfterSecs);
    forget(own);
    expect(await rewake(own)).toEqual([]);
    setBackendSleep(pool, "vps", undefined);
    cfg.boat.sleepAfterSecs = 900;
    expect(await rewake(own)).toEqual([900]);
    cfg.boat.sleepAfterSecs = 0;
    setBackendSleep(pool, "vps", 0);
    forget(own);
    expect(await rewake(own)).toEqual([0]);
  });

  test("a slot VM's watchdog follows its backend's sleepAfterSecs on spawn and on wake", async () => {
    const klav: KlavClient = {
      async provisionForSandbox(_boat, sandboxId) {
        return { agentName: `klav-${sandboxId}`, project: "" };
      },
      async revokeForSandbox() {},
    };
    const { primary, pool, lifecycle } = poolSetup(klav, { vps: { sleepAfterSecs: 180 } });
    const written = watchdogSleeps(primary);
    await lifecycle.spawn("my-app", { slot: "slot-1" });
    expect(written.splice(0)).toEqual([180]);
    for (const expected of [[0], []]) {
      setBackendSleep(pool, "vps", 0);
      await lifecycle.sleep("slot-1");
      await lifecycle.wake("slot-1");
      expect(written.splice(0)).toEqual(expected);
    }
  });

  test("bakes skip a backend without the base snapshot while another has it", async () => {
    const { primary, burst, lifecycle } = poolSetup();
    await lifecycle.bake("my-app");
    expect(primary.savedSnapshots).toEqual([{ id: "primary-mock-sb-1", name: "env-my-app" }]);
    expect(burst.creates).toEqual([]);
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Real `t3` servers for live tests, each with its own home, data and port, and a stand-in agent
 * (`fake-acp-agent.mjs`) instead of a signed-in one. Runs only with `T3_LIVE_TESTS=1` and a `t3` (on the
 * PATH, or `T3_LIVE_BIN`); CI has none.
 */
export const LIVE_T3_BIN = process.env.T3_LIVE_TESTS === "1" ? (process.env.T3_LIVE_BIN ?? Bun.which("t3")) : null;

const START_TIMEOUT_MS = 60_000;
export const LIVE_MODEL = { instanceId: "fx", model: "default" };

export type ToolCalls = Array<[tool: string, args: Record<string, unknown>]>;

export interface RpcExit {
  _tag: string;
  value?: any;
  cause?: Array<{ _tag: string; error?: any; defect?: unknown }>;
}

/** Tries until it gives something, failing with `what` after a while. */
export async function eventually<T>(what: string, probe: () => T | Promise<T>, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

/** T3's WebSocket RPC, as a client speaks it. Works on a Hub too. */
export class RpcClient {
  private next = 0;
  private readonly calls = new Map<string, { onValues?: (values: any[]) => void; done: (exit: RpcExit) => void }>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      for (const frame of [JSON.parse(String(ev.data))].flat()) {
        const call = this.calls.get(String(frame.requestId));
        if (!call) continue;
        if (frame._tag === "Chunk") {
          ws.send(JSON.stringify({ _tag: "Ack", requestId: frame.requestId }));
          call.onValues?.(frame.values);
        } else if (frame._tag === "Exit") {
          this.calls.delete(String(frame.requestId));
          call.done(frame.exit);
        }
      }
    });
  }

  static async open(url: string, headers: Record<string, string> = {}): Promise<RpcClient> {
    const ws = new WebSocket(url.replace(/^http/, "ws"), { headers } as never);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error(`no WebSocket at ${url}`)));
    });
    return new RpcClient(ws);
  }

  call(tag: string, payload: unknown = {}, onValues?: (values: any[]) => void): Promise<RpcExit> {
    const id = String(++this.next);
    return new Promise((done) => {
      this.calls.set(id, { onValues, done });
      this.ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }

  /** The value of a call that must succeed. */
  async ok(tag: string, payload: unknown = {}): Promise<any> {
    const exit = await this.call(tag, payload);
    if (exit._tag !== "Success") throw new Error(`${tag} failed: ${JSON.stringify(exit.cause)}`);
    return exit.value;
  }

  close(): void {
    this.ws.close();
  }
}

export function sayCommand(threadId: string, text: string): Record<string, unknown> {
  return {
    type: "message.dispatch",
    commandId: crypto.randomUUID(),
    threadId,
    messageId: crypto.randomUUID(),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  };
}

export const callLines = (calls: ToolCalls) => calls.map(([tool, args]) => `CALL ${tool} ${JSON.stringify(args)}`).join("\n");

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** Linux ends a server with the test run: one cut short (`--bail`, Ctrl-C) skips the tests' own cleanup. */
const DIES_WITH_US = process.platform === "linux" && Bun.which("setpriv") ? ["setpriv", "--pdeathsig", "KILL", "--"] : [];

export class LiveT3 {
  rpc!: RpcClient;
  token!: string;

  private constructor(
    readonly dir: string,
    readonly url: string,
    readonly environmentId: string,
    private process: Bun.Subprocess | null,
  ) {}

  /** Starts a server called `label`; with `environmentId`, as the one that id names (a Hub's VMs share the Hub's). */
  static async start(label: string, environmentId: string = crypto.randomUUID()): Promise<LiveT3> {
    const dir = mkdtempSync(join(tmpdir(), "t3-live-"));
    for (const sub of ["home", "work", "data/userdata"]) mkdirSync(join(dir, sub), { recursive: true });
    const agent = join(dir, "agent");
    writeFileSync(agent, `#!/bin/sh\nexec '${Bun.which("node") ?? process.execPath}' '${join(import.meta.dir, "fake-acp-agent.mjs")}' "$@"\n`, { mode: 0o755 });
    writeFileSync(join(dir, "data/userdata/environment-id"), environmentId);
    const off = Object.fromEntries(["codex", "claudeAgent", "opencode", "antigravity"].map((driver) => [driver, { driver, enabled: false }]));
    writeFileSync(
      join(dir, "data/userdata/settings.json"),
      JSON.stringify({
        environmentName: label,
        defaultModelSelection: LIVE_MODEL,
        providerInstances: { ...off, fx: { driver: "fx", enabled: true, config: { binaryPath: agent } } },
      }),
    );
    const live = new LiveT3(dir, `http://127.0.0.1:${await freePort()}`, environmentId, null);
    await live.boot();
    return live;
  }

  private cli(args: string[]) {
    return {
      cmd: [LIVE_T3_BIN!, ...args],
      cwd: join(this.dir, "work"),
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: join(this.dir, "home"), T3CODE_HOME: join(this.dir, "data"), T3CODE_TELEMETRY_ENABLED: "false" },
    };
  }

  /** Starts (again) on the same data and port, as a VM that wakes or a computer that is turned on. */
  async boot(): Promise<void> {
    const args = ["serve", "--host", "127.0.0.1", "--port", new URL(this.url).port, "--no-browser", "--base-dir", join(this.dir, "data"), join(this.dir, "work")];
    const { cmd, ...where } = this.cli(args);
    this.process = Bun.spawn({ ...where, cmd: [...DIES_WITH_US, ...cmd], stdout: "ignore", stderr: "ignore" });
    await eventually(`t3 at ${this.url}`, () => fetch(`${this.url}/.well-known/t3/environment`).then((r) => r.ok, () => false), START_TIMEOUT_MS);
    const issued = Bun.spawnSync({ ...this.cli(["auth", "session", "issue", "--base-dir", join(this.dir, "data"), "--token-only"]) });
    this.token = issued.stdout.toString().trim();
    if (!this.token) throw new Error(`no session token: ${issued.stderr.toString().slice(0, 300)}`);
    this.rpc = await RpcClient.open(`${this.url}/ws?orchestrationProtocol=2`, { authorization: `Bearer ${this.token}` });
  }

  /** Freezes it with everything it has open, as pausing its VM does. */
  pause(): void {
    this.process?.kill("SIGSTOP");
  }

  resume(): void {
    this.process?.kill("SIGCONT");
  }

  async shutDown(): Promise<void> {
    this.resume();
    this.rpc?.close();
    this.process?.kill();
    await this.process?.exited;
    this.process = null;
  }

  async dispose(): Promise<void> {
    await this.shutDown();
    rmSync(this.dir, { recursive: true, force: true });
  }

  request(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.url}${path}`, { ...init, headers: { authorization: `Bearer ${this.token}`, "x-t3-orchestration-protocol": "2", "content-type": "application/json", ...(init.headers as Record<string, string>) } });
  }

  /** A code another environment can link with. */
  async linkCode(access = "full-access"): Promise<string> {
    const res = await this.request("/api/auth/pairing-token", { method: "POST", body: JSON.stringify({ purpose: "peer-link", access }) });
    return ((await res.json()) as { credential: string }).credential;
  }

  /** The sessions of environments linked to this one. */
  async linkedSessions(): Promise<Array<{ sessionId: string; client: { label?: string } }>> {
    const out = Bun.spawnSync({ ...this.cli(["auth", "session", "list", "--base-dir", join(this.dir, "data"), "--json"]) });
    const sessions = JSON.parse(out.stdout.toString()) as Array<{ sessionId: string; client: { label?: string } }>;
    return sessions.filter((s) => s.client?.label?.startsWith("T3 Code ·"));
  }

  async createProject(title: string): Promise<string> {
    const projectId = crypto.randomUUID();
    const workspaceRoot = join(this.dir, "work", title);
    mkdirSync(workspaceRoot, { recursive: true });
    const res = await this.request("/api/projects/mutate", { method: "POST", body: JSON.stringify({ type: "project.create", commandId: crypto.randomUUID(), projectId, title, workspaceRoot }) });
    if (!res.ok) throw new Error(`project.create: ${res.status} ${await res.text()}`);
    return projectId;
  }

  async launch(projectId: string, title: string, text: string): Promise<string> {
    const threadId = crypto.randomUUID();
    await this.rpc.ok("orchestration.launchThread", {
      commandId: crypto.randomUUID(),
      threadId,
      projectId,
      title,
      modelSelection: LIVE_MODEL,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { text, attachments: [] },
    });
    return threadId;
  }

  /** Says something in a thread, as a person in the app does. */
  async say(threadId: string, text: string): Promise<void> {
    await this.rpc.ok("orchestration.dispatchCommand", sayCommand(threadId, text));
  }

  /** What was said in a thread, oldest first; throws once a turn there failed. */
  async messages(threadId: string): Promise<Array<{ role: string; text: string; streaming?: boolean }>> {
    const exit = await this.rpc.call("orchestration.getThreadProjection", { threadId });
    if (exit._tag !== "Success") return [];
    const failed = exit.value.turnItems.find((item: any) => item.type === "error");
    if (failed) throw new Error(`a turn failed: ${JSON.stringify(failed.failure)}`);
    return exit.value.messages;
  }

  /** Runs tools as the agent of a thread here would, in one turn, and gives their answers. */
  async agentCalls(threadId: string, calls: ToolCalls, timeoutMs = 20_000): Promise<any[]> {
    const before = (await this.messages(threadId)).filter((m) => m.role === "assistant").length;
    await this.say(threadId, callLines(calls));
    const answered = async () => (await this.messages(threadId)).filter((m) => m.role === "assistant")[before];
    const reply = await eventually("the agent's answer", async () => answered().then((m) => (m && !m.streaming && m.text ? m : null)), timeoutMs);
    if (!reply.text.startsWith("[")) throw new Error(`the agent answered: ${reply.text.slice(0, 500)}`);
    return JSON.parse(reply.text);
  }
}

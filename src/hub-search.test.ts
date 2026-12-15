import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SentinelConfig } from "./config.ts";
import { HubServer, HubVmBridge } from "./hub.ts";
import type { HubMcpCaller, HubMcpHandler } from "./hub-mcp.ts";
import {
  SavedThreadFind,
  SavedThreadSearch,
  SearchAbortError,
  extractSearchableMessages,
  markdownToReadableSegments,
  scoreSearchText,
  searchSnippet,
  type SavedProjectionSource,
} from "./hub-search.ts";
import { LifecycleManager } from "./lifecycle.ts";
import type { ExecResult, ExposedEndpoint, SandboxInfo, SandboxProvider } from "./providers/types.ts";
import { StateStore, type HubSandboxRecord } from "./state.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-hub-search-"));
  tempDirs.push(dir);
  return dir;
}

async function flush(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) await Bun.sleep(0);
}

function makeConfig(stateDir: string): SentinelConfig {
  return {
    domain: "boat.example.com",
    controlHost: "sentinel.boat.example.com",
    controlSecret: "test-secret-0123456789abcdef",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir,
    hub: { host: "boat.boat.example.com", label: "Boat", maxSandboxes: 6 },
    boat: {
      baseSnapshot: "base-t3",
      defaultSize: "large",
      sleepAfterSecs: 1800,
      archiveGraceSecs: 60,
      deleteWhen: "archived-or-settled",
      archiveAction: "delete",
      settleAction: "park",
      reaperIntervalSecs: 600,
      maxSleepingHours: 0,
      sandboxPrefix: "t3-",
      hostVisibility: "public",
      injectFiles: [],
    },
    t3: { version: "0.1.14", channel: "stable", autoUpdateOnWake: false },
    projects: {
      "my-app": {
        repo: "https://github.com/example/my-app.git",
        snapshot: "env-my-app",
        workdir: "/home/user/my-app",
      },
    },
    wakePolicy: "manual",
    slots: [],
  };
}

class FakeProvider implements SandboxProvider {
  readonly name = "fake";
  readonly capabilities = new Set<"pause" | "snapshots">(["pause", "snapshots"]);
  readonly appliesSizeOnResume = true;
  readonly resumeCalls: string[] = [];
  async create(): Promise<string> { return "created"; }
  async info(id: string): Promise<SandboxInfo> { return { id, state: "running" }; }
  async list(): Promise<SandboxInfo[]> { return []; }
  async delete(): Promise<void> {}
  async exposePort(_id: string, port: number): Promise<ExposedEndpoint> { return { url: `http://127.0.0.1:${port}` }; }
  async exec(): Promise<ExecResult> { return { exitCode: 0, stdout: "", stderr: "" }; }
  async execOk(): Promise<string> { return ""; }
  async upload(): Promise<void> {}
  async pause(): Promise<void> {}
  async resume(id: string): Promise<"resumed"> {
    this.resumeCalls.push(id);
    return "resumed";
  }
  async saveSnapshot(): Promise<void> {}
  async listSnapshots(): Promise<string[]> { return []; }
}

function sandboxRecord(
  sandboxId: string,
  phase: HubSandboxRecord["phase"],
  hubProjectId = "hub-project-1",
  vmProjectId = "vm-project-1",
  parked = false,
): HubSandboxRecord {
  const now = new Date().toISOString();
  return {
    sandboxId,
    project: "my-app",
    hubProjectId,
    vmProjectId,
    snapshot: "env-my-app",
    size: "large",
    upstreamUrl: "ws://127.0.0.1:1/ws",
    upstreamToken: "upstream-token",
    watchdogSecret: "watchdog-secret",
    llmToken: null,
    klavAgentName: null,
    threadIds: [],
    worktreePaths: [],
    phase,
    createdAt: now,
    lastActiveAt: now,
    lastHeartbeatAt: null,
    sleepingSince: phase === "sleeping" ? now : null,
    ...(parked ? { parkedAt: now } : {}),
  };
}

class FakeSocket {
  readonly data: {
    clientId: string;
    frameParts: false;
    localStreams: Map<string, unknown>;
    upstreamRequests: Map<string, { sandboxId: string; upReqId: string }>;
  };
  readonly frames: Array<Record<string, unknown>> = [];

  constructor(readonly clientId = "client-1") {
    this.data = { clientId, frameParts: false, localStreams: new Map(), upstreamRequests: new Map() };
  }

  sendText(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }

  values(requestId: string): unknown[] {
    return this.frames
      .filter((frame) => frame._tag === "Chunk" && String(frame.requestId) === requestId)
      .flatMap((frame) => (Array.isArray(frame.values) ? frame.values : []));
  }

  exits(requestId: string): Array<Record<string, unknown>> {
    return this.frames
      .filter((frame) => frame._tag === "Exit" && String(frame.requestId) === requestId)
      .map((frame) => frame.exit as Record<string, unknown>);
  }

  framesFor(requestId: string): Array<Record<string, unknown>> {
    return this.frames.filter((frame) => String(frame.requestId) === requestId);
  }
}

type RpcExit = { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown };

class FakeBridge {
  open = true;
  readonly unaryCalls: Array<{ tag: string; payload: unknown }> = [];
  readonly unarySignals: Array<AbortSignal | undefined> = [];
  readonly forwarded: Array<{ tag: string; payload: unknown; requestId: string | number }> = [];
  unaryResponder: ((tag: string, payload: unknown) => RpcExit | Promise<RpcExit>) | null = null;

  constructor(readonly sandbox: HubSandboxRecord) {}

  isOpen(): boolean {
    return this.open;
  }

  waitUntilOpenCalls = 0;
  waitUntilOpenError: Error | null = null;

  async waitUntilOpen(): Promise<void> {
    this.waitUntilOpenCalls += 1;
    if (this.waitUntilOpenError) throw this.waitUntilOpenError;
    this.open = true;
  }

  async callUnary(tag: string, payload: unknown, _timeoutMs?: number, signal?: AbortSignal): Promise<RpcExit> {
    this.unaryCalls.push({ tag, payload });
    this.unarySignals.push(signal);
    const response = Promise.resolve(this.unaryResponder ? this.unaryResponder(tag, payload) : { _tag: "Success" as const, value: null });
    if (!signal) return response;
    return new Promise((resolve) => {
      const interrupted: RpcExit = { _tag: "Failure", cause: [{ _tag: "Die", defect: `${tag} interrupted` }] };
      const finish = () => resolve(interrupted);
      if (signal.aborted) return finish();
      signal.addEventListener("abort", finish, { once: true });
      void response.then((exit) => {
        signal.removeEventListener("abort", finish);
        resolve(exit);
      });
    });
  }

  forwardToClient(ws: FakeSocket, requestId: string | number, tag: string, payload: unknown): string {
    this.forwarded.push({ tag, payload, requestId });
    ws.sendText(JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value: null } }));
    return `forwarded-${this.forwarded.length}`;
  }

  stop(): void {
    this.open = false;
  }
}

interface HubInternals {
  threadShells: Map<string, Record<string, unknown>>;
  threadToSandbox: Map<string, string>;
  bridges: Map<string, FakeBridge>;
  projectionCache: Map<string, Record<string, unknown>>;
  storeProjectionCache(threadId: string, projection: Record<string, unknown>): void;
  mcp: HubMcpHandler;
}

function makeHubHarness() {
  const stateDir = tempDir();
  const config = makeConfig(stateDir);
  const state = new StateStore(stateDir, config);
  state.ensureHub("Boat", Object.keys(config.projects));
  const provider = new FakeProvider();
  const lifecycle = new LifecycleManager(config, state, provider);
  const hub = new HubServer(config, state, provider, lifecycle);
  cleanups.push(() => hub.stop());
  const internals = hub as unknown as HubInternals;

  const addSandbox = (
    sandboxId: string,
    phase: HubSandboxRecord["phase"] = "running",
    hubProjectId = "hub-project-1",
    vmProjectId = `vm-${sandboxId}`,
    parked = false,
  ) => {
    const record = sandboxRecord(sandboxId, phase, hubProjectId, vmProjectId, parked);
    state.setHubSandbox(record);
    return record;
  };

  const addShell = (
    threadId: string,
    opts: { projectId?: string; title?: string; updatedAt?: string; createdAt?: string; settled?: boolean } = {},
  ) => {
    const createdAt = opts.createdAt ?? "2024-01-01T00:00:00.000Z";
    const updatedAt = opts.updatedAt ?? createdAt;
    internals.threadShells.set(threadId, {
      threadId,
      projectId: opts.projectId ?? "hub-project-1",
      title: opts.title ?? `Thread ${threadId}`,
      status: "idle",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: "claude",
      model: "opus",
      runtimeMode: "full-access",
      interactionMode: "default",
      pullRequests: [],
      createdAt,
      updatedAt,
      itemCount: 1,
      visibleItemCount: 1,
      ...(opts.settled ? { settled: true, settledOverride: "settled", settledAt: updatedAt } : {}),
    });
  };

  const assignThread = (threadId: string, sandbox: HubSandboxRecord) => {
    internals.threadToSandbox.set(threadId, sandbox.sandboxId);
    if (!sandbox.threadIds.includes(threadId)) sandbox.threadIds.push(threadId);
  };

  const expireThread = (threadId: string, hubProjectId = "hub-project-1") => {
    state.updateHub((hubState) => {
      hubState.expiredThreads = {
        ...(hubState.expiredThreads ?? {}),
        [threadId]: {
          threadId,
          project: "my-app",
          hubProjectId,
          sandboxId: "gone-sandbox",
          parkedAt: "2024-01-01T00:00:00.000Z",
          expiredAt: "2024-01-02T00:00:00.000Z",
          reason: "parked-ttl",
        },
      };
    });
  };

  const seedProjection = (threadId: string, projection: Record<string, unknown>) => {
    internals.storeProjectionCache(threadId, projection);
  };

  const seedProjectionFile = (threadId: string, projection: Record<string, unknown>) => {
    const dir = join(stateDir, "hub-thread-cache");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${encodeURIComponent(threadId)}.json`), JSON.stringify(projection));
  };

  return { stateDir, config, state, provider, lifecycle, hub, internals, addSandbox, addShell, assignThread, expireThread, seedProjection, seedProjectionFile };
}

function rpcRequest(id: string, tag: string, payload: unknown): string {
  return JSON.stringify({ _tag: "Request", id, tag, payload });
}

function successValue(ws: FakeSocket, requestId: string): unknown {
  const exit = ws.exits(requestId).at(-1);
  expect(exit?._tag).toBe("Success");
  return exit?.value;
}

type ProjectionItem =
  | {
      kind: "user" | "assistant";
      id: string;
      text: string;
      createdAt?: string;
      runId?: string;
      attachments?: unknown[];
      streaming?: boolean;
    }
  | { kind: "plan"; id: string; markdown: string; title?: string; runId?: string }
  | { kind: "question"; id: string; requestId: string; runId?: string };

function makeProjection(threadId: string, projectId: string, specs: ProjectionItem[]): Record<string, unknown> {
  const turnItems: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const visibleTurnItems: Array<Record<string, unknown>> = [];
  specs.forEach((spec, position) => {
    let item: Record<string, unknown>;
    if (spec.kind === "user" || spec.kind === "assistant") {
      const createdAt = spec.createdAt ?? `2024-01-01T00:00:${String(position + 1).padStart(2, "0")}.000Z`;
      item = {
        type: `${spec.kind}_message`,
        id: `item-${spec.id}`,
        messageId: spec.id,
        text: spec.text,
        runId: spec.runId ?? `run-${position + 1}`,
        streaming: spec.streaming === true,
        ...(spec.attachments ? { attachments: spec.attachments } : {}),
      };
      messages.push({
        id: spec.id,
        role: spec.kind,
        text: spec.text,
        createdAt,
        runId: spec.runId ?? `run-${position + 1}`,
        ...(spec.attachments ? { attachments: spec.attachments } : {}),
      });
    } else if (spec.kind === "plan") {
      item = {
        type: "proposed_plan",
        id: `item-${spec.id}`,
        planId: spec.id,
        markdown: spec.markdown,
        ...(spec.title ? { title: spec.title } : {}),
        runId: spec.runId ?? `run-${position + 1}`,
      };
    } else {
      item = {
        type: "user_input_request",
        id: spec.id,
        runId: spec.runId ?? `run-${position + 1}`,
        questionAnswer: { requestId: (spec as Extract<ProjectionItem, { kind: "question" }>).requestId, status: "answered" },
      };
    }
    turnItems.push(item);
    visibleTurnItems.push({ position, visibility: "visible", sourceThreadId: threadId, sourceItemId: item.id, item });
  });
  return {
    thread: {
      id: threadId,
      threadId,
      projectId,
      title: `Projection ${threadId}`,
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:10:00.000Z",
    },
    updatedAt: "2024-01-01T00:10:00.000Z",
    messages,
    turnItems,
    visibleTurnItems,
    runs: specs.map((_spec, index) => ({ id: `run-${index + 1}`, status: "completed" })),
  };
}

function projectionSource(
  projection: Record<string, unknown> | null,
  version = "test-v1",
  onLoad?: (threadId: string, version: string) => void,
): SavedProjectionSource {
  return {
    version: () => version,
    load: (threadId, loadVersion) => {
      onLoad?.(threadId, loadVersion);
      return projection;
    },
  };
}

function messageHit(threadId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    threadId,
    projectId: "vm-project-live",
    source: "user",
    snippet: `live hit for ${threadId}`,
    messageCreatedAt: "2024-01-04T00:00:00.000Z",
    quality: 1.25,
    hits: 1,
    ...overrides,
  };
}

const MCP_CALLER: HubMcpCaller = {
  clientId: "mcp-test-client",
  label: "Search test",
  peerLink: false,
  access: "full-access",
  readOnly: false,
  runtimeMode: "full-access",
  interactionMode: "default",
};

describe("hub-search pure engine", () => {
  test("scores exact phrases above word-start and substring matches and bounds snippets", () => {
    const exact = scoreSearchText("alpha hello world omega", "hello world")!;
    const wholeWord = scoreSearchText("alpha hello omega", "hello")!;
    const wordStart = scoreSearchText("alpha helloworld omega", "hello")!;
    const substring = scoreSearchText("alpha xxhelloxx omega", "hello")!;
    expect(exact.quality).toBe(1.25);
    expect(wholeWord.quality).toBe(1.0);
    expect(wordStart.quality).toBe(0.8);
    expect(substring.quality).toBe(0.3);
    expect(exact.quality).toBeGreaterThan(wordStart.quality);
    expect(wordStart.quality).toBeGreaterThan(substring.quality);
    expect(scoreSearchText("needle alpha beta phrase", "needle phrase")?.quality).toBe(1.1);
    expect(scoreSearchText(`needle ${"far apart ".repeat(12)}phrase`, "needle phrase")?.quality).toBe(1.0);

    const long = `${"prefix words ".repeat(30)}needle${" suffix words".repeat(40)}`;
    const hit = scoreSearchText(long, "needle")!;
    const snippet = searchSnippet(long, hit.offset);
    expect(snippet).toContain("needle");
    expect(snippet.length).toBeLessThanOrEqual(240);

    const whitespace = `${"prefix words ".repeat(25)}${" \n".repeat(500)}needle${" suffix words".repeat(40)}`;
    const whitespaceHit = scoreSearchText(whitespace, "needle")!;
    expect(searchSnippet(whitespace, whitespaceHit.offset)).toContain("needle");
  });

  test("markdown conversion keeps code text, link labels, and strips formatting", () => {
    expect(markdownToReadableSegments("# Heading\n**bold** [label](https://example.com)\n```ts\nconst x = `y`;\n```\n- item")).toEqual([
      "Heading",
      "bold label",
      "const x = `y`;",
      "item",
    ]);
    expect(markdownToReadableSegments("soft line\nbreaks join")).toEqual(["soft line breaks join"]);
    expect(markdownToReadableSegments("keep ``double  spacing `tick` `` end")).toEqual(["keep double  spacing `tick`  end"]);
    expect(markdownToReadableSegments("a * b * c src/*.ts x* y *z")).toEqual(["a * b * c src/*.ts x* y *z"]);
    expect(markdownToReadableSegments("**/* foo **bar**")).toEqual(["**/* foo bar"]);
  });

  test("markdown preservation keeps identifiers and code searchable in cross-thread and find-in-thread search", async () => {
    const text = [
      "Use `MAX_PARKED_SANDBOXES` and DEFAULT_PARKED_TTL_HOURS plus foo_bar.",
      "Types: `Promise<void>` and `Map<string, number>`.",
      "JSX `<div className=\"card\">`; compare a < b and c > d; glob src/*.ts.",
    ].join("\n");
    const projection = makeProjection("thread-markdown", "hub-project-1", [
      { kind: "assistant", id: "markdown-hit", text },
    ]);
    const search = new SavedThreadSearch(projectionSource(projection));
    const finder = new SavedThreadFind(projectionSource(projection));
    const queries = [
      "MAX_PARKED_SANDBOXES",
      "DEFAULT_PARKED_TTL_HOURS",
      "foo_bar",
      "Promise<void>",
      "Map<string, number>",
      "<div className=\"card\">",
      "a < b and c > d",
      "src/*.ts",
    ];
    for (const query of queries) {
      const matches = await search.search({
        query,
        candidates: [{ threadId: "thread-markdown", projectId: "hub-project-1" }],
      });
      expect(matches).toHaveLength(1);
      expect(matches[0]?.snippet).toContain(query);
      expect(finder.find("thread-markdown", { query }, 1)?.totalMatches).toBeGreaterThan(0);
    }
  });

  test("strips emphasis around code spans and slash terms without exposing glob link URLs", async () => {
    expect(markdownToReadableSegments("Run **`bun test`** again")).toEqual(["Run bun test again"]);
    expect(markdownToReadableSegments("this is **CI/CD** work and *and/or* **read/write**")).toEqual([
      "this is CI/CD work and and/or read/write",
    ]);
    expect(markdownToReadableSegments("see [docs/*.md](https://example.com/hidden-url) now")).toEqual(["see docs/*.md now"]);

    const projection = makeProjection("thread-emphasis", "hub-project-1", [
      { kind: "assistant", id: "em-1", text: "Run **`bun test`** again\n\nthis is **CI/CD** work" },
    ]);
    const finder = new SavedThreadFind(projectionSource(projection));
    expect(finder.find("thread-emphasis", { query: "bun test again" }, 1)?.totalMatches).toBe(1);
    expect(finder.find("thread-emphasis", { query: "CI/CD work" }, 1)?.totalMatches).toBe(1);

    const search = new SavedThreadSearch(projectionSource(projection));
    const hits = await search.search({
      query: "bun test again",
      candidates: [{ threadId: "thread-emphasis", projectId: "hub-project-1" }],
    });
    expect(hits[0]?.quality).toBe(1.25);
  });

  test("matches T3 quality tiers for camelCase, quotes, backticks, accents, short tokens, and paragraph breaks", async () => {
    expect(scoreSearchText("see savedThreadSearch for details", "search")?.quality).toBe(1.0);
    expect(scoreSearchText("release v2Beta today", "v2")?.quality).toBe(1.0);
    expect(scoreSearchText("the offline needle is searchable", '"offline needle"')?.quality).toBe(1.25);
    expect(scoreSearchText("offline something needle", '"offline needle"')).toBeNull();
    expect(scoreSearchText("the offline needle is searchable", "`needle`")?.quality).toBe(1.0);
    expect(scoreSearchText("revisar la migración de datos", "migracion")?.quality).toBe(1.0);
    expect(scoreSearchText("revisar la migracion de datos", "migración")?.quality).toBe(1.0);
    expect(scoreSearchText("we should build and require a guide", "ui")).toBeNull();
    expect(scoreSearchText("we should build UI screens", "ui")?.quality).toBe(1.0);

    const projection = makeProjection("thread-para", "hub-project-1", [
      { kind: "assistant", id: "para-1", text: "the hub\n\nsearch works" },
    ]);
    const search = new SavedThreadSearch(projectionSource(projection));
    const hits = await search.search({
      query: "hub search",
      candidates: [{ threadId: "thread-para", projectId: "hub-project-1" }],
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.quality).toBe(1.1);
  });

  test("a warm saved-search cache checks its version without loading the projection again", async () => {
    const projection = makeProjection("thread-warm", "hub-project-1", [
      { kind: "user", id: "warm-hit", text: "needle in a warm cache" },
    ]);
    let loads = 0;
    const search = new SavedThreadSearch(projectionSource(projection, "warm-v1", () => {
      loads += 1;
    }));
    const options = {
      query: "needle",
      candidates: [{ threadId: "thread-warm", projectId: "hub-project-1" }],
    };
    await search.search(options);
    expect(loads).toBe(1);
    await search.search(options);
    expect(loads).toBe(1);
  });

  test("HubVmBridge.callUnary aborts its upstream request", async () => {
    const bridge = new HubVmBridge(sandboxRecord("sb-bridge", "running"), () => {}, () => {}, () => {});
    const sent: Array<Record<string, unknown>> = [];
    (bridge as unknown as { ws: unknown }).ws = {
      readyState: WebSocket.OPEN,
      send: (data: string) => {
        sent.push(JSON.parse(data) as Record<string, unknown>);
      },
    };
    const controller = new AbortController();
    const promise = bridge.callUnary("orchestration.searchThreads", { query: "needle" }, 60_000, controller.signal);
    controller.abort();
    const exit = await promise;
    expect(exit._tag).toBe("Failure");
    expect(sent[0]).toMatchObject({ _tag: "Request", tag: "orchestration.searchThreads" });
    expect(sent[1]).toEqual({ _tag: "Interrupt", requestId: sent[0]?.id });
  });

  test("extracts user and assistant messages but excludes attachment-only prompts and folded answers", async () => {
    const projection = makeProjection("thread-pure", "hub-project-1", [
      { kind: "user", id: "attach-only", text: "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]", attachments: [{ name: "image.png" }], createdAt: "2024-01-01T00:00:01.000Z" },
      { kind: "question", id: "question-card", requestId: "req-1" },
      { kind: "user", id: "async-answer:req-1", text: "needle folded answer", createdAt: "2024-01-01T00:00:02.000Z" },
      { kind: "user", id: "user-1", text: "needle in a normal prompt", createdAt: "2024-01-01T00:00:03.000Z" },
      { kind: "assistant", id: "assistant-1", text: "needle in an answer", createdAt: "2024-01-01T00:00:04.000Z" },
    ]);
    const extracted = extractSearchableMessages(projection, "thread-pure", "hub-project-1");
    expect(extracted.map((message) => message.messageId)).toEqual(["user-1", "assistant-1"]);

    const search = new SavedThreadSearch({
      version: () => "test-v1",
      load: (threadId) => (threadId === "thread-pure" ? projection : null),
    });
    const matches = await search.search({
      query: "needle",
      candidates: [{ threadId: "thread-pure", projectId: "hub-project-1" }],
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ threadId: "thread-pure", projectId: "hub-project-1", source: "user" });
    expect(matches[0]?.snippet).toContain("needle");

    const withWebhook = makeProjection("thread-secret", "hub-project-1", [
      { kind: "user", id: "secret-user", text: "hook /api/hooks/example/secret-token123 needle" },
    ]);
    const extractedSecret = extractSearchableMessages(withWebhook, "thread-secret", "hub-project-1");
    expect(extractedSecret[0]?.text).not.toContain("secret-token123");
    expect(extractedSecret[0]?.text).toContain("[withheld]");
  });

  test("cross-thread search yields so an AbortSignal interrupts a cold scan", async () => {
    const projection = makeProjection("thread-x", "hub-project-1", [
      { kind: "user", id: "u", text: "needle text" },
    ]);
    const search = new SavedThreadSearch(projectionSource(projection));
    const candidates = Array.from({ length: 20 }, (_, index) => ({
      threadId: `thread-${index}`,
      projectId: "hub-project-1",
    }));
    const controller = new AbortController();
    const promise = search.search({ query: "needle", candidates, signal: controller.signal });
    setTimeout(() => controller.abort(), 0);
    await expect(promise).rejects.toBeInstanceOf(SearchAbortError);
  });

  test("find-in-thread counts markdown documents, plans, offsets, explicit indexes, and near context", () => {
    const projection = makeProjection("thread-find", "hub-project-1", [
      { kind: "user", id: "user-1", text: "nothing to see" },
      { kind: "assistant", id: "assistant-1", text: "target alpha\nmiddle\ntarget beta", runId: "run-assistant" },
      { kind: "plan", id: "plan-1", title: "Release checklist", markdown: "# Release checklist\ntarget in plan" },
    ]);
    const finder = new SavedThreadFind(projectionSource(projection));

    const first = finder.find("thread-find", { threadId: "thread-find", query: "target" }, 42)!;
    expect(first).toMatchObject({
      snapshotSequence: 42,
      totalMatches: 3,
      activeIndex: 0,
      match: { entryId: "assistant-1", runId: "run-assistant", occurrence: 0 },
    });
    expect(first.navigation).toEqual([
      { entryId: "assistant-1", runId: "run-assistant", startIndex: 0, count: 2 },
      { entryId: "item-plan-1", runId: "run-3", startIndex: 2, count: 1 },
    ]);

    expect(finder.find("thread-find", { query: "target", offset: 1 }, 42)!.match).toMatchObject({ entryId: "assistant-1", occurrence: 1 });
    expect(finder.find("thread-find", { query: "target", offset: -1 }, 42)!.match).toMatchObject({ entryId: "item-plan-1", occurrence: 0 });
    expect(finder.find("thread-find", { query: "target", index: 2 }, 42)!.match).toMatchObject({ entryId: "item-plan-1", occurrence: 0 });

    const near = finder.find(
      "thread-find",
      {
        query: "target",
        start: { entryId: "assistant-1", occurrence: 0, near: { before: "middle", after: " beta" } },
      },
      42,
    )!;
    expect(near.match).toMatchObject({ entryId: "assistant-1", occurrence: 1 });
  });

  test("find-in-thread ignores folded answers and attachment-only text but can find an empty assistant response", () => {
    const projection = makeProjection("thread-folded", "hub-project-1", [
      { kind: "user", id: "attachment", text: "", attachments: [{ name: "needle.pdf" }] },
      { kind: "question", id: "question", requestId: "req-9", runId: "run-question" },
      { kind: "user", id: "async-answer:req-9", text: "needle in folded answer", runId: "run-question" },
      { kind: "assistant", id: "empty", text: "" },
    ]);
    const finder = new SavedThreadFind(projectionSource(projection));
    expect(finder.find("thread-folded", { query: "needle" }, 7)!.totalMatches).toBe(0);
    expect(finder.find("thread-folded", { query: "(empty response)" }, 7)!.match).toMatchObject({ entryId: "empty", occurrence: 0 });
  });
});

describe("Hub orchestration.searchThreads", () => {
  function setupMergedSearch() {
    const h = makeHubHarness();
    const liveSandbox = h.addSandbox("sb-live", "running", "hub-project-1", "vm-project-live");
    const liveSandboxTwo = h.addSandbox("sb-live-two", "running", "hub-project-1", "vm-project-live-two");
    const sleepingSandbox = h.addSandbox("sb-sleeping", "sleeping");
    const parkedSandbox = h.addSandbox("sb-parked", "sleeping", "hub-project-1", "vm-parked", true);
    const otherSandbox = h.addSandbox("sb-other", "sleeping", "hub-project-2", "vm-other");

    h.addShell("thread-live", { updatedAt: "2024-01-05T00:00:00.000Z" });
    h.assignThread("thread-live", liveSandbox);
    h.addShell("thread-live-two", { updatedAt: "2024-01-05T00:00:00.000Z" });
    h.assignThread("thread-live-two", liveSandboxTwo);
    h.addShell("thread-sleeping", { updatedAt: "2024-01-04T00:00:00.000Z" });
    h.assignThread("thread-sleeping", sleepingSandbox);
    h.seedProjection(
      "thread-sleeping",
      makeProjection("thread-sleeping", "hub-project-1", [
        { kind: "user", id: "sleep-user", text: "needle from sleeping", createdAt: "2024-01-04T00:00:00.000Z" },
        { kind: "assistant", id: "sleep-assistant", text: "needle duplicated in the same thread", createdAt: "2024-01-04T00:01:00.000Z" },
      ]),
    );

    h.addShell("thread-parked", { updatedAt: "2024-01-03T00:00:00.000Z", settled: true });
    h.assignThread("thread-parked", parkedSandbox);
    h.seedProjection(
      "thread-parked",
      makeProjection("thread-parked", "hub-project-1", [
        { kind: "assistant", id: "parked-assistant", text: "needle from parked", createdAt: "2024-01-03T00:00:00.000Z" },
      ]),
    );

    h.addShell("thread-expired", { updatedAt: "2024-01-02T00:00:00.000Z", settled: true });
    h.expireThread("thread-expired");
    h.seedProjection(
      "thread-expired",
      makeProjection("thread-expired", "hub-project-1", [
        { kind: "user", id: "expired-user", text: "needle from expired", createdAt: "2024-01-02T00:00:00.000Z" },
      ]),
    );

    h.addShell("thread-other", { projectId: "hub-project-2", updatedAt: "2024-01-01T00:00:00.000Z" });
    h.assignThread("thread-other", otherSandbox);
    h.seedProjection(
      "thread-other",
      makeProjection("thread-other", "hub-project-2", [
        { kind: "user", id: "other-user", text: "needle from another project", createdAt: "2024-01-01T00:00:00.000Z" },
      ]),
    );

    const bridge = new FakeBridge(liveSandbox);
    bridge.unaryResponder = () => ({
      _tag: "Success",
      value: {
        matches: [
          messageHit("thread-live"),
          // Foreign VM hits and duplicate thread hits must not survive the merge.
          messageHit("thread-foreign", { quality: 1.0 }),
          messageHit("thread-live", { snippet: "duplicate live hit", quality: 0.3 }),
        ],
      },
    });
    const bridgeTwo = new FakeBridge(liveSandboxTwo);
    bridgeTwo.unaryResponder = () => ({
      _tag: "Success",
      value: {
        matches: [messageHit("thread-live-two", { projectId: "vm-project-live-two", quality: 1.0 })],
      },
    });
    h.internals.bridges.set("sb-live", bridge);
    h.internals.bridges.set("sb-live-two", bridgeTwo);
    return { ...h, bridge, bridgeTwo };
  }

  test("merges one live-VM hit with sleeping, parked, and expired cache hits without waking VMs", async () => {
    const h = setupMergedSearch();
    const ws = new FakeSocket();
    h.hub.onWsMessage(ws as unknown as Parameters<HubServer["onWsMessage"]>[0], rpcRequest("global", "orchestration.searchThreads", { query: "needle", limit: 10 }));
    await flush(20);

    const value = successValue(ws, "global") as { matches: Array<Record<string, unknown>> };
    const ids = value.matches.map((match) => match.threadId);
    expect(ids).toEqual(expect.arrayContaining(["thread-live", "thread-live-two", "thread-sleeping", "thread-parked", "thread-expired"]));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id === "thread-live")).toHaveLength(1);
    expect(value.matches.find((match) => match.threadId === "thread-sleeping")?.hits).toBe(2);
    expect(ids).not.toContain("thread-foreign");
    expect(ids).toContain("thread-other");
    expect(value.matches.find((match) => match.threadId === "thread-live")?.projectId).toBe("hub-project-1");
    expect(value.matches.find((match) => match.threadId === "thread-live-two")?.projectId).toBe("hub-project-1");
    expect(h.bridge.unaryCalls).toEqual([{ tag: "orchestration.searchThreads", payload: { query: "needle", limit: 10 } }]);
    expect(h.bridgeTwo.unaryCalls).toEqual([{ tag: "orchestration.searchThreads", payload: { query: "needle", limit: 10 } }]);
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("a live exact phrase outranks a sleeping substring match and survives limit one", async () => {
    const h = makeHubHarness();
    const liveSandbox = h.addSandbox("sb-live-phrase", "running", "hub-project-1", "vm-live-phrase");
    const sleepingSandbox = h.addSandbox("sb-sleeping-phrase", "sleeping");
    h.addShell("thread-live-phrase");
    h.assignThread("thread-live-phrase", liveSandbox);
    h.addShell("thread-sleeping-phrase");
    h.assignThread("thread-sleeping-phrase", sleepingSandbox);
    const sleepingText = `xxphrasexx ${"far apart words ".repeat(12)}xxneedlexx`;
    expect(scoreSearchText(sleepingText, "needle phrase")?.quality).toBe(0.3);
    h.seedProjection(
      "thread-sleeping-phrase",
      makeProjection("thread-sleeping-phrase", "hub-project-1", [
        { kind: "user", id: "sleeping-substring", text: sleepingText, createdAt: "2024-01-04T00:00:00.000Z" },
      ]),
    );
    const bridge = new FakeBridge(liveSandbox);
    bridge.unaryResponder = () => ({
      _tag: "Success",
      value: { matches: [messageHit("thread-live-phrase", { quality: 1.25 })] },
    });
    h.internals.bridges.set("sb-live-phrase", bridge);

    const ws = new FakeSocket();
    const socket = ws as unknown as Parameters<HubServer["onWsMessage"]>[0];
    h.hub.onWsMessage(socket, rpcRequest("ranked", "orchestration.searchThreads", { query: "needle phrase", limit: 10 }));
    await flush(20);
    let value = successValue(ws, "ranked") as { matches: Array<Record<string, unknown>> };
    expect(value.matches.map((match) => match.threadId)).toEqual(["thread-live-phrase", "thread-sleeping-phrase"]);
    expect(value.matches[1]?.quality).toBe(0.3);

    h.hub.onWsMessage(socket, rpcRequest("ranked-one", "orchestration.searchThreads", { query: "needle phrase", limit: 1 }));
    await flush(20);
    value = successValue(ws, "ranked-one") as { matches: Array<Record<string, unknown>> };
    expect(value.matches.map((match) => match.threadId)).toEqual(["thread-live-phrase"]);
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("searching sleeping threads does not pin their projections in memory", async () => {
    const h = makeHubHarness();
    const sleepingSandbox = h.addSandbox("sb-sleeping-cold", "sleeping");
    for (let index = 0; index < 4; index++) {
      const threadId = `thread-cold-${index}`;
      h.addShell(threadId);
      h.assignThread(threadId, sleepingSandbox);
      h.seedProjectionFile(
        threadId,
        makeProjection(threadId, "hub-project-1", [
          { kind: "user", id: `cold-${index}`, text: `needle cold ${index}` },
        ]),
      );
    }
    expect(h.internals.projectionCache.size).toBe(0);

    const ws = new FakeSocket();
    h.hub.onWsMessage(ws as unknown as Parameters<HubServer["onWsMessage"]>[0], rpcRequest("cold-scan", "orchestration.searchThreads", { query: "needle", limit: 10 }));
    await flush(20);
    const value = successValue(ws, "cold-scan") as { matches: Array<Record<string, unknown>> };
    expect(value.matches).toHaveLength(4);
    expect(h.internals.projectionCache.size).toBe(0);
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("respects projectIds, limit, and titlesOnly without scanning cached messages", async () => {
    const h = setupMergedSearch();
    const ws = new FakeSocket();
    h.hub.onWsMessage(
      ws as unknown as Parameters<HubServer["onWsMessage"]>[0],
      rpcRequest("projected", "orchestration.searchThreads", { query: "needle", projectIds: ["hub-project-2"], limit: 10 }),
    );
    await flush(20);
    let value = successValue(ws, "projected") as { matches: Array<Record<string, unknown>> };
    expect(value.matches.map((match) => match.threadId)).toEqual(["thread-other"]);
    expect(value.matches[0]?.projectId).toBe("hub-project-2");
    expect(h.bridge.unaryCalls).toHaveLength(0);

    h.hub.onWsMessage(
      ws as unknown as Parameters<HubServer["onWsMessage"]>[0],
      rpcRequest("no-projects", "orchestration.searchThreads", { query: "needle", projectIds: [], limit: 10 }),
    );
    await flush(20);
    expect((successValue(ws, "no-projects") as { matches: unknown[] }).matches).toEqual([]);

    h.hub.onWsMessage(ws as unknown as Parameters<HubServer["onWsMessage"]>[0], rpcRequest("limited", "orchestration.searchThreads", { query: "needle", limit: 2 }));
    await flush(20);
    value = successValue(ws, "limited") as { matches: Array<Record<string, unknown>> };
    expect(value.matches).toHaveLength(2);

    h.bridge.unaryCalls.length = 0;
    h.bridgeTwo.unaryCalls.length = 0;
    h.hub.onWsMessage(ws as unknown as Parameters<HubServer["onWsMessage"]>[0], rpcRequest("titles", "orchestration.searchThreads", { query: "needle", titlesOnly: true }));
    await flush(20);
    value = successValue(ws, "titles") as { matches: Array<Record<string, unknown>> };
    expect(value.matches).toEqual([]);
    expect(h.bridge.unaryCalls).toHaveLength(0);
    expect(h.bridgeTwo.unaryCalls).toHaveLength(0);
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("client Interrupt aborts a cold cache scan and sends no reply for the search request", async () => {
    const h = makeHubHarness();
    const projection = makeProjection("thread-template", "hub-project-1", [{ kind: "user", id: "u", text: "needle" }]);
    for (let index = 0; index < 12; index++) {
      const threadId = `thread-cancel-${index}`;
      h.addShell(threadId, { updatedAt: `2024-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z` });
      h.seedProjection(threadId, { ...projection, thread: { ...(projection.thread as Record<string, unknown>), id: threadId, threadId } });
    }
    const ws = new FakeSocket();
    const socket = ws as unknown as Parameters<HubServer["onWsMessage"]>[0];
    h.hub.onWsMessage(socket, rpcRequest("cancel-me", "orchestration.searchThreads", { query: "needle" }));
    h.hub.onWsMessage(socket, JSON.stringify({ _tag: "Interrupt", requestId: "cancel-me" }));
    await flush(30);
    expect(ws.framesFor("cancel-me")).toEqual([]);
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("client Interrupt cancels the fanout to live VMs as well as the cache scan", async () => {
    const h = makeHubHarness();
    const liveSandbox = h.addSandbox("sb-live-cancel", "running", "hub-project-1", "vm-live-cancel");
    h.addShell("thread-live-cancel");
    h.assignThread("thread-live-cancel", liveSandbox);
    const bridge = new FakeBridge(liveSandbox);
    bridge.unaryResponder = () => new Promise<RpcExit>(() => {});
    h.internals.bridges.set("sb-live-cancel", bridge);

    const ws = new FakeSocket();
    const socket = ws as unknown as Parameters<HubServer["onWsMessage"]>[0];
    h.hub.onWsMessage(socket, rpcRequest("cancel-live", "orchestration.searchThreads", { query: "needle" }));
    h.hub.onWsMessage(socket, JSON.stringify({ _tag: "Interrupt", requestId: "cancel-live" }));
    await flush(30);
    expect(ws.framesFor("cancel-live")).toEqual([]);
    expect(bridge.unarySignals[0]?.aborted).toBe(true);
  });

  test("client disconnect aborts a cold cache scan without a reply", async () => {
    const h = makeHubHarness();
    const projection = makeProjection("thread-template", "hub-project-1", [{ kind: "user", id: "u", text: "needle" }]);
    for (let index = 0; index < 12; index++) {
      const threadId = `thread-close-${index}`;
      h.addShell(threadId);
      h.seedProjection(threadId, { ...projection, thread: { ...(projection.thread as Record<string, unknown>), id: threadId, threadId } });
    }
    const ws = new FakeSocket();
    const socket = ws as unknown as Parameters<HubServer["onWsMessage"]>[0];
    h.hub.onWsMessage(socket, rpcRequest("close-me", "orchestration.searchThreads", { query: "needle" }));
    h.hub.onWsClose(socket);
    await flush(30);
    expect(ws.framesFor("close-me")).toEqual([]);
  });

  test("returns the typed search error when every live VM fails and no saved candidates exist", async () => {
    const h = makeHubHarness();
    const liveSandbox = h.addSandbox("sb-live", "running", "hub-project-1", "vm-live");
    h.addShell("thread-live");
    h.assignThread("thread-live", liveSandbox);
    const bridge = new FakeBridge(liveSandbox);
    bridge.unaryResponder = () => ({ _tag: "Failure", cause: [{ _tag: "Die", defect: "boom" }] });
    h.internals.bridges.set("sb-live", bridge);
    const ws = new FakeSocket();
    h.hub.onWsMessage(ws as unknown as Parameters<HubServer["onWsMessage"]>[0], rpcRequest("failed", "orchestration.searchThreads", { query: "needle" }));
    await flush(20);
    const exit = ws.exits("failed").at(-1);
    expect(exit?._tag).toBe("Failure");
    expect(exit?.cause).toEqual([{ _tag: "Fail", error: { _tag: "OrchestrationSearchThreadsError", message: "Failed to search threads" } }]);
  });
});

describe("Hub offline in-thread search", () => {
  test("searchThread answers sleeping, parked, and expired threads from saved projections without waking", async () => {
    const h = makeHubHarness();
    const sleepingSandbox = h.addSandbox("sb-sleeping", "sleeping");
    const parkedSandbox = h.addSandbox("sb-parked", "sleeping", "hub-project-1", "vm-parked", true);
    const cases = [
      { threadId: "thread-sleeping", sandbox: sleepingSandbox, text: "sleeping needle" },
      { threadId: "thread-parked", sandbox: parkedSandbox, text: "parked needle" },
      { threadId: "thread-expired", sandbox: null, text: "expired needle" },
    ];
    for (const entry of cases) {
      h.addShell(entry.threadId, { settled: entry.threadId !== "thread-sleeping" });
      if (entry.sandbox) h.assignThread(entry.threadId, entry.sandbox);
      else h.expireThread(entry.threadId);
      h.seedProjection(
        entry.threadId,
        makeProjection(entry.threadId, "hub-project-1", [
          { kind: "user", id: `${entry.threadId}-user`, text: entry.text },
          { kind: "assistant", id: `${entry.threadId}-assistant`, text: `${entry.text} again` },
        ]),
      );
    }

    const ws = new FakeSocket();
    for (const [index, entry] of cases.entries()) {
      const requestId = `find-${index}`;
      h.hub.onWsMessage(
        ws as unknown as Parameters<HubServer["onWsMessage"]>[0],
        rpcRequest(requestId, "orchestration.searchThread", { threadId: entry.threadId, query: "needle", offset: 1 }),
      );
      await flush(10);
      const result = successValue(ws, requestId) as Record<string, unknown>;
      expect(result.totalMatches).toBe(2);
      expect(result.activeIndex).toBe(1);
      expect(result.match).toMatchObject({ entryId: `${entry.threadId}-assistant`, occurrence: 0 });
    }
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("updating a saved projection invalidates warm search and find caches despite identical metadata", async () => {
    const h = makeHubHarness();
    const sleepingSandbox = h.addSandbox("sb-revision", "sleeping");
    h.addShell("thread-revision");
    h.assignThread("thread-revision", sleepingSandbox);
    const projectionFor = (word: string) =>
      makeProjection("thread-revision", "hub-project-1", [
        { kind: "user", id: "revision-user", text: `offline ${word}` },
      ]);
    h.seedProjection("thread-revision", projectionFor("alpha"));
    h.internals.projectionCache.clear();

    const ws = new FakeSocket();
    const socket = ws as unknown as Parameters<HubServer["onWsMessage"]>[0];
    h.hub.onWsMessage(socket, rpcRequest("warm-global", "orchestration.searchThreads", { query: "alpha", limit: 10 }));
    h.hub.onWsMessage(socket, rpcRequest("warm-find", "orchestration.searchThread", { threadId: "thread-revision", query: "alpha" }));
    await flush(20);
    expect((successValue(ws, "warm-global") as { matches: unknown[] }).matches).toHaveLength(1);
    expect((successValue(ws, "warm-find") as { totalMatches: number }).totalMatches).toBe(1);

    h.seedProjection("thread-revision", projectionFor("omega"));
    h.internals.projectionCache.clear();
    h.hub.onWsMessage(socket, rpcRequest("new-global", "orchestration.searchThreads", { query: "omega", limit: 10 }));
    h.hub.onWsMessage(socket, rpcRequest("new-find", "orchestration.searchThread", { threadId: "thread-revision", query: "omega" }));
    h.hub.onWsMessage(socket, rpcRequest("old-find", "orchestration.searchThread", { threadId: "thread-revision", query: "alpha" }));
    await flush(20);

    const globalValue = successValue(ws, "new-global") as { matches: Array<Record<string, unknown>> };
    expect(globalValue.matches.map((match) => match.threadId)).toEqual(["thread-revision"]);
    expect(globalValue.matches[0]?.snippet).toContain("omega");
    expect((successValue(ws, "new-find") as { totalMatches: number }).totalMatches).toBe(1);
    expect((successValue(ws, "old-find") as { totalMatches: number }).totalMatches).toBe(0);
    expect(h.internals.projectionCache.size).toBe(0);
  });

  test("searchThreadStream emits one chunk then a null success exit from cache", async () => {
    const h = makeHubHarness();
    const sleepingSandbox = h.addSandbox("sb-sleeping", "sleeping");
    h.addShell("thread-sleeping");
    h.assignThread("thread-sleeping", sleepingSandbox);
    h.seedProjection(
      "thread-sleeping",
      makeProjection("thread-sleeping", "hub-project-1", [
        { kind: "user", id: "user-1", text: "stream needle" },
        { kind: "plan", id: "plan-1", title: "Plan", markdown: "stream needle in plan" },
      ]),
    );
    const ws = new FakeSocket();
    h.hub.onWsMessage(
      ws as unknown as Parameters<HubServer["onWsMessage"]>[0],
      rpcRequest("stream-find", "orchestration.searchThreadStream", { threadId: "thread-sleeping", query: "needle", offset: 1 }),
    );
    await flush(10);
    const values = ws.values("stream-find") as Array<Record<string, unknown>>;
    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({ totalMatches: 2, activeIndex: 1, match: { entryId: "item-plan-1", occurrence: 0 } });
    const exit = ws.exits("stream-find").at(-1);
    expect(exit).toEqual({ _tag: "Success", value: null });
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("returns the exact typed error when a sleeping thread has no saved projection", async () => {
    const h = makeHubHarness();
    const sleepingSandbox = h.addSandbox("sb-sleeping", "sleeping");
    h.addShell("thread-missing");
    h.assignThread("thread-missing", sleepingSandbox);
    const ws = new FakeSocket();
    h.hub.onWsMessage(
      ws as unknown as Parameters<HubServer["onWsMessage"]>[0],
      rpcRequest("missing-copy", "orchestration.searchThread", { threadId: "thread-missing", query: "needle" }),
    );
    await flush(10);
    const exit = ws.exits("missing-copy").at(-1);
    expect(exit).toEqual({
      _tag: "Failure",
      cause: [
        {
          _tag: "Fail",
          error: {
            _tag: "OrchestrationV2SearchThreadError",
            cause: "This thread has no saved copy to search while its VM sleeps.",
          },
        },
      ],
    });
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("forwards searchThread and searchThreadStream to a live connected VM", async () => {
    const h = makeHubHarness();
    const liveSandbox = h.addSandbox("sb-live", "running", "hub-project-1", "vm-live");
    h.addShell("thread-live");
    h.assignThread("thread-live", liveSandbox);
    const bridge = new FakeBridge(liveSandbox);
    h.internals.bridges.set("sb-live", bridge);
    const ws = new FakeSocket();
    const socket = ws as unknown as Parameters<HubServer["onWsMessage"]>[0];
    h.hub.onWsMessage(socket, rpcRequest("live-find", "orchestration.searchThread", { threadId: "thread-live", query: "needle" }));
    h.hub.onWsMessage(socket, rpcRequest("live-stream", "orchestration.searchThreadStream", { threadId: "thread-live", query: "needle", offset: 2 }));
    await flush(10);
    expect(bridge.forwarded.map((call) => [call.requestId, call.tag])).toEqual([
      ["live-find", "orchestration.searchThread"],
      ["live-stream", "orchestration.searchThreadStream"],
    ]);
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("opens a closed bridge for an already running VM and forwards the search", async () => {
    const h = makeHubHarness();
    const liveSandbox = h.addSandbox("sb-live-closed", "running", "hub-project-1", "vm-live-closed");
    h.addShell("thread-live-closed");
    h.assignThread("thread-live-closed", liveSandbox);
    h.seedProjection(
      "thread-live-closed",
      makeProjection("thread-live-closed", "hub-project-1", [
        { kind: "user", id: "cached-copy", text: "cached needle" },
      ]),
    );
    const bridge = new FakeBridge(liveSandbox);
    bridge.open = false;
    h.internals.bridges.set("sb-live-closed", bridge);

    const ws = new FakeSocket();
    h.hub.onWsMessage(
      ws as unknown as Parameters<HubServer["onWsMessage"]>[0],
      rpcRequest("reopen-find", "orchestration.searchThread", { threadId: "thread-live-closed", query: "needle" }),
    );
    await flush(20);
    expect(bridge.waitUntilOpenCalls).toBe(1);
    expect(bridge.forwarded.map((call) => [call.requestId, call.tag])).toEqual([["reopen-find", "orchestration.searchThread"]]);
    expect(h.provider.resumeCalls).toEqual([]);
  });

  test("uses the saved projection when a running VM's bridge cannot reopen", async () => {
    const h = makeHubHarness();
    const liveSandbox = h.addSandbox("sb-live-unreachable", "running", "hub-project-1", "vm-live-unreachable");
    h.addShell("thread-live-unreachable");
    h.assignThread("thread-live-unreachable", liveSandbox);
    h.seedProjection(
      "thread-live-unreachable",
      makeProjection("thread-live-unreachable", "hub-project-1", [
        { kind: "user", id: "cached-copy", text: "cached needle" },
      ]),
    );
    const bridge = new FakeBridge(liveSandbox);
    bridge.open = false;
    bridge.waitUntilOpenError = new Error("connect failed");
    h.internals.bridges.set("sb-live-unreachable", bridge);

    const ws = new FakeSocket();
    h.hub.onWsMessage(
      ws as unknown as Parameters<HubServer["onWsMessage"]>[0],
      rpcRequest("fallback-find", "orchestration.searchThread", { threadId: "thread-live-unreachable", query: "needle" }),
    );
    await flush(20);
    expect(bridge.waitUntilOpenCalls).toBe(1);
    expect(bridge.forwarded).toHaveLength(0);
    expect((successValue(ws, "fallback-find") as { totalMatches: number }).totalMatches).toBe(1);
    expect(h.provider.resumeCalls).toEqual([]);
  });
});

describe("Hub MCP t3_thread_search", () => {
  test("finds cached message content in a sleeping thread through the shared engine without waking", async () => {
    const h = makeHubHarness();
    const sleepingSandbox = h.addSandbox("sb-sleeping", "sleeping");
    h.addShell("thread-sleeping", { title: "Unrelated title", updatedAt: "2024-01-04T00:00:00.000Z" });
    h.assignThread("thread-sleeping", sleepingSandbox);
    h.seedProjection(
      "thread-sleeping",
      makeProjection("thread-sleeping", "hub-project-1", [
        { kind: "assistant", id: "assistant-hit", text: "the offline needle is searchable", createdAt: "2024-01-04T00:00:00.000Z" },
      ]),
    );
    h.addShell("thread-title", { title: "needle title", updatedAt: "2024-01-03T00:00:00.000Z" });

    const mcp = h.internals.mcp as unknown as {
      executeTool(name: string, args: Record<string, unknown>, caller: HubMcpCaller): Promise<Record<string, unknown>>;
    };
    const result = await mcp.executeTool("t3_thread_search", { query: "needle", limit: 10 }, MCP_CALLER);
    expect(result.isError).not.toBe(true);
    const data = result.structuredContent as { matches: Array<Record<string, unknown>> };
    const byThread = new Map(data.matches.map((match) => [String(match.threadId), match]));
    expect(byThread.get("thread-title")?.source).toBe("title");
    expect(byThread.get("thread-sleeping")?.source).toBe("assistant");
    expect(String(byThread.get("thread-sleeping")?.snippet)).toContain("offline needle");
    expect(new Set(data.matches.map((match) => match.threadId)).size).toBe(data.matches.length);
    expect(h.provider.resumeCalls).toEqual([]);
  });
});

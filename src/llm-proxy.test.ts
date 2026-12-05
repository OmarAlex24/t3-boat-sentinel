import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { createSentinelServer } from "./index.ts";
import { LlmProxy } from "./llm-proxy.ts";
import { StateStore } from "./state.ts";
import type { SentinelConfig } from "./config.ts";

const cleanups: Array<() => void> = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function testConfig(stateDir: string): SentinelConfig {
  return {
    domain: "boat.example.com",
    controlHost: "ctrl.boat.example.com",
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
    projects: {},
  };
}

function addRunningHubSandbox(state: StateStore, llmToken: string, sandboxId = "sb-test"): void {
  const now = new Date().toISOString();
  state.setHubSandbox({
    sandboxId,
    project: "repro",
    hubProjectId: "hub-project",
    vmProjectId: "vm-project",
    snapshot: "env-repro",
    size: "default",
    upstreamUrl: "http://127.0.0.1",
    upstreamHeaders: null,
    upstreamToken: "upstream-token",
    watchdogSecret: "watchdog-secret",
    llmToken,
    mcpToken: null,
    klavAgentName: null,
    threadIds: [],
    worktreePaths: [],
    phase: "running",
    createdAt: now,
    lastActiveAt: now,
    lastHeartbeatAt: null,
    sleepingSince: null,
  });
}

function startLlmProxy(upstreamUrl: string): { port: number; stop: () => void } {
  const stateDir = mkdtempSync(join(tmpdir(), "llm-proxy-test-state-"));
  tempDirs.push(stateDir);
  const state = new StateStore(stateDir, testConfig(stateDir));
  addRunningHubSandbox(state, "repro-token");
  const proxy = new LlmProxy({ host: "boat-llm.boat.example.com", upstreamUrl, upstreamApiKey: "real-upstream-key" }, state);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    fetch: (req) => proxy.handle(req),
  });
  const stop = () => server.stop(true);
  cleanups.push(stop);
  return { port: server.port!, stop };
}

async function waitFor(condition: () => boolean, timeoutMs = 2500): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await Bun.sleep(25);
  }
}

async function captureConsoleErrors<T>(fn: () => Promise<T>, lines: string[]): Promise<T> {
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

function sendPartialBodyThenClose(port: number, contentLength: number, bytesToWrite: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(
        [
          "POST /v1/messages HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "x-api-key: repro-token",
          "content-type: application/json",
          `content-length: ${contentLength}`,
          "connection: close",
          "",
          "",
        ].join("\r\n"),
      );
      let written = 0;
      const writeMore = () => {
        while (written < bytesToWrite) {
          const size = Math.min(64 * 1024, bytesToWrite - written);
          const chunk = Buffer.alloc(size, 97);
          const flushed = socket.write(chunk);
          written += size;
          if (!flushed && written < bytesToWrite) {
            socket.once("drain", writeMore);
            return;
          }
        }
        socket.end();
        resolve();
      };
      writeMore();
    });
  });
}

describe("LlmProxy large request-body instrumentation", () => {
  test("logs one client-first line with byte counts when the client body stops before content-length", async () => {
    let upstreamBytes = 0;
    let upstreamError: string | null = null;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        try {
          if (req.body) {
            const reader = req.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              upstreamBytes += value?.byteLength ?? 0;
            }
          }
        } catch (err) {
          upstreamError = err instanceof Error ? err.message : String(err);
        }
        return new Response("upstream done");
      },
    });
    cleanups.push(() => upstream.stop(true));
    const proxy = startLlmProxy(`http://127.0.0.1:${upstream.port}`);

    const lines: string[] = [];
    await captureConsoleErrors(async () => {
      await sendPartialBodyThenClose(proxy.port, 4 * 1024 * 1024, 1024 * 1024);
      await waitFor(() => lines.some((line) => line.includes("[llm-proxy] body-transfer failure")));
    }, lines);

    expect(upstreamError).not.toBeNull();
    expect(upstreamBytes).toBeGreaterThan(0);
    expect(upstreamBytes).toBeLessThan(4 * 1024 * 1024);
    const failureLines = lines.filter((line) => line.includes("[llm-proxy] body-transfer failure"));
    expect(failureLines).toHaveLength(1);
    const line = failureLines[0];
    expect(line).not.toContain("\n");
    expect(line).toContain('owner="hub sandbox sb-test"');
    expect(line).toContain("content-length=4194304");
    expect(line).toContain("first-abort=client");
    expect(line).toMatch(/client-abort-ms=\d+/);
    expect(line).toMatch(/upstream-abort-ms=\d+/);
    expect(line).toContain("AbortError");
    expect(line).not.toContain("repro-token");
    expect(line).not.toContain("real-upstream-key");
    const clientBytes = Number(line.match(/client-bytes=(\d+)/)?.[1]);
    const upstreamBytesLogged = Number(line.match(/upstream-bytes=(\d+)/)?.[1]);
    expect(clientBytes).toBeGreaterThan(0);
    expect(clientBytes).toBeLessThan(4 * 1024 * 1024);
    expect(upstreamBytesLogged).toBe(clientBytes);
  });

  test("logs upstream-first when the upstream connection fails before a response", async () => {
    const proxy = startLlmProxy("http://127.0.0.1:1");
    const lines: string[] = [];
    const res = await captureConsoleErrors(
      () =>
        fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "repro-token", "content-type": "application/json" },
          body: "{}",
        }),
      lines,
    );
    expect(res.status).toBe(502);
    await waitFor(() => lines.some((line) => line.includes("[llm-proxy] body-transfer failure")));
    const failureLines = lines.filter((line) => line.includes("[llm-proxy] body-transfer failure"));
    expect(failureLines).toHaveLength(1);
    expect(failureLines[0]).toContain('owner="hub sandbox sb-test"');
    expect(failureLines[0]).toContain("first-abort=upstream");
    expect(failureLines[0]).toContain("content-length=2");
    expect(failureLines[0]).not.toContain("repro-token");
    expect(failureLines[0]).not.toContain("real-upstream-key");
  });

  test("keeps SSE response streaming unbuffered and does not log transfer instrumentation on success", async () => {
    let upstreamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const encoder = new TextEncoder();
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.arrayBuffer();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            upstreamController = controller;
            controller.enqueue(encoder.encode("data: first\n\n"));
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    cleanups.push(() => upstream.stop(true));
    const proxy = startLlmProxy(`http://127.0.0.1:${upstream.port}`);
    const lines: string[] = [];

    const res = await captureConsoleErrors(
      () =>
        fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "repro-token", "content-type": "application/json" },
          body: JSON.stringify({ ok: true }),
        }),
      lines,
    );
    expect(res.status).toBe(200);
    expect(upstreamController).not.toBeNull();
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
    upstreamController!.enqueue(encoder.encode("data: second\n\n"));
    upstreamController!.close();
    let rest = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      rest += new TextDecoder().decode(next.value);
    }
    expect(rest).toBe("data: second\n\n");
    expect(lines.filter((line) => line.includes("[llm-proxy] body-transfer failure"))).toHaveLength(0);
  });
});

describe("Sentinel extra LLM proxy routing", () => {
  test("routes primary and extra hosts by Host header using the same sandbox token and distinct upstream keys", async () => {
    type UpstreamKind = "primary" | "extra";
    const upstreamRequests: Record<UpstreamKind, Array<{ authorization: string | null; xApiKey: string | null; path: string }>> = {
      primary: [],
      extra: [],
    };
    const startUpstream = (kind: UpstreamKind) => {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          await req.arrayBuffer();
          const url = new URL(req.url);
          upstreamRequests[kind].push({
            authorization: req.headers.get("authorization"),
            xApiKey: req.headers.get("x-api-key"),
            path: `${url.pathname}${url.search}`,
          });
          return Response.json({ upstream: kind });
        },
      });
      cleanups.push(() => server.stop(true));
      return server;
    };
    const primaryUpstream = startUpstream("primary");
    const extraUpstream = startUpstream("extra");

    const stateDir = mkdtempSync(join(tmpdir(), "llm-extra-proxy-test-state-"));
    tempDirs.push(stateDir);
    const cfg = testConfig(stateDir);
    cfg.llmProxy = {
      host: "boat-llm.boat.example.com",
      upstreamUrl: `http://127.0.0.1:${primaryUpstream.port}`,
      upstreamApiKey: "primary-real-upstream-key",
    };
    cfg.extraLlmProxies = [
      {
        host: "boat-qwen.boat.example.com",
        upstreamUrl: `http://127.0.0.1:${extraUpstream.port}`,
        upstreamApiKey: "qwen-real-upstream-key",
      },
    ];
    const handle = createSentinelServer(cfg, undefined, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());

    const sharedToken = "t3llm_shared_test_token";
    addRunningHubSandbox(handle.state, sharedToken, "sb-shared");
    const hosts = [cfg.llmProxy.host, cfg.extraLlmProxies[0]!.host] as const;
    const request = (host: string) =>
      fetch(`http://127.0.0.1:${handle.server.port}/v1/messages?model=qwen4`, {
        method: "POST",
        headers: { host, "x-api-key": sharedToken, "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });

    const primaryResponse = await request(hosts[0]);
    expect(primaryResponse.status).toBe(200);
    expect(await primaryResponse.json()).toEqual({ upstream: "primary" });
    const extraResponse = await request(hosts[1]);
    expect(extraResponse.status).toBe(200);
    expect(await extraResponse.json()).toEqual({ upstream: "extra" });

    expect(upstreamRequests.primary).toEqual([
      {
        authorization: "Bearer primary-real-upstream-key",
        xApiKey: "primary-real-upstream-key",
        path: "/v1/messages?model=qwen4",
      },
    ]);
    expect(upstreamRequests.extra).toEqual([
      {
        authorization: "Bearer qwen-real-upstream-key",
        xApiKey: "qwen-real-upstream-key",
        path: "/v1/messages?model=qwen4",
      },
    ]);

    handle.state.updateHubSandbox("sb-shared", (sb) => {
      sb.llmToken = null;
    });
    for (const host of hosts) {
      expect((await request(host)).status).toBe(401);
    }

    handle.state.updateHubSandbox("sb-shared", (sb) => {
      sb.llmToken = sharedToken;
      sb.phase = "sleeping";
    });
    for (const host of hosts) {
      expect((await request(host)).status).toBe(401);
    }
    expect(upstreamRequests.primary).toHaveLength(1);
    expect(upstreamRequests.extra).toHaveLength(1);
  });
});

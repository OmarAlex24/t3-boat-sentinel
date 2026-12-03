import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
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

function startLlmProxy(upstreamUrl: string): { port: number; stop: () => void } {
  const stateDir = mkdtempSync(join(tmpdir(), "llm-proxy-test-state-"));
  tempDirs.push(stateDir);
  const state = new StateStore(stateDir, testConfig(stateDir));
  state.setHubSandbox({
    sandboxId: "sb-test",
    project: "repro",
    hubProjectId: "hub-project",
    vmProjectId: "vm-project",
    snapshot: "env-repro",
    size: "default",
    upstreamUrl: "http://127.0.0.1",
    upstreamHeaders: null,
    upstreamToken: "upstream-token",
    watchdogSecret: "watchdog-secret",
    llmToken: "repro-token",
    mcpToken: null,
    klavAgentName: null,
    threadIds: [],
    worktreePaths: [],
    phase: "running",
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    lastHeartbeatAt: null,
    sleepingSince: null,
  });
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

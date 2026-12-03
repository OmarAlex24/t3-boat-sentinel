import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVIN_AUTH_PENDING_BOUND_MS,
  DevinAuthCallbackBook,
  devinAuthHoldActive,
  parseDevinAuthorizationUrl,
  validateDevinCallbackUrl,
} from "./hub-devin-auth.ts";

const OPENER = join(import.meta.dir, "..", "scripts", "devin-auth-xdg-open.mjs");
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "t3-devin-auth-test-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function authUrl(opts: { port?: number; state?: string; path?: string; host?: string } = {}): string {
  const port = opts.port ?? 43210;
  const state = opts.state ?? "state-1";
  const path = opts.path ?? "/callback";
  const host = opts.host ?? "127.0.0.1";
  const redirect = encodeURIComponent(`http://${host}:${port}${path}`);
  return `https://app.devin.ai/auth/cli/continue?redirect_uri=${redirect}&state=${state}&prompt=select_account&code_challenge=challenge&code_challenge_method=S256&cli_pkce_marker=marker`;
}

describe("Devin auth URL interception", () => {
  test("a matching Devin login URL is reported to the watchdog and never reaches the real xdg-open", async () => {
    const home = tempHome();
    mkdirSync(join(home, ".t3-sentinel"), { recursive: true, mode: 0o700 });
    const realLog = join(home, "real-xdg.log");
    const real = join(home, "real-xdg-open");
    writeFileSync(real, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(realLog)}\n`);
    chmodSync(real, 0o755);

    const posts: Array<{ authorization: string | null; body: any }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        posts.push({ authorization: req.headers.get("authorization"), body: await req.json() });
        return Response.json({ accepted: true });
      },
    });
    cleanups.push(() => server.stop(true));
    writeFileSync(
      join(home, ".t3-sentinel", "watchdog.json"),
      JSON.stringify({
        slot: "hub:sb-1",
        sandboxId: "sb-1",
        callbackUrl: `http://127.0.0.1:${server.port}/internal/watchdog`,
        watchdogSecret: "secret-1",
      }),
      { mode: 0o600 },
    );

    const url = authUrl();
    const proc = Bun.spawn(["node", OPENER, url], {
      env: { ...process.env, HOME: home, T3_SENTINEL_REAL_XDG_OPEN: real },
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(await proc.exited).toBe(0);
    expect(existsSync(realLog)).toBe(false);
    expect(posts).toHaveLength(1);
    expect(posts[0].authorization).toBe("Bearer secret-1");
    expect(posts[0].body).toMatchObject({
      slot: "hub:sb-1",
      sandboxId: "sb-1",
      event: "provider-auth-url",
      detail: { kind: "devin-cli-auth", url },
    });
    const fallback = join(home, ".t3-sentinel", "devin-auth-url.json");
    expect(JSON.parse(readFileSync(fallback, "utf8"))).toMatchObject({ kind: "devin-cli-auth", url });
    expect(statSync(fallback).mode & 0o777).toBe(0o600);
  });

  test("a non-matching URL is passed to the real xdg-open unchanged", () => {
    const home = tempHome();
    const realLog = join(home, "real-xdg.log");
    const real = join(home, "real-xdg-open");
    writeFileSync(real, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(realLog)}\n`);
    chmodSync(real, 0o755);
    const url = "https://example.com/some/page?x=1";
    const proc = Bun.spawnSync(["node", OPENER, url], {
      env: { ...process.env, HOME: home, T3_SENTINEL_REAL_XDG_OPEN: real },
    });
    expect(proc.exitCode).toBe(0);
    expect(readFileSync(realLog, "utf8").trim()).toBe(url);
    expect(existsSync(join(home, ".t3-sentinel", "devin-auth-url.json"))).toBe(false);
  });

  test("the parser accepts the production shape and rejects other app.devin.ai URLs", () => {
    expect(parseDevinAuthorizationUrl(authUrl())).toMatchObject({ state: "state-1" });
    expect(parseDevinAuthorizationUrl("https://app.devin.ai/auth/cli/continue?state=state-1")).toBeNull();
    expect(parseDevinAuthorizationUrl("https://app.devin.ai/other")).toBeNull();
  });
});

describe("Devin auth subscribe rewrite", () => {
  test("adds the reported URL to an active Devin flow and clears it at the terminal state", () => {
    const book = new DevinAuthCallbackBook();
    const parts = parseDevinAuthorizationUrl(authUrl())!;
    book.report("sb-1", parts, 1_000);
    const starting = {
      instanceId: "acpRegistry_devin",
      phase: "starting",
      flowId: "flow-1",
      authorizationUrl: null,
      interaction: null,
    };
    const rewritten = book.rewriteAuthState("sb-1", starting, 1_100) as Record<string, unknown>;
    expect(rewritten).not.toBe(starting);
    expect(rewritten.authorizationUrl).toBe(parts.url);
    expect(rewritten.flowId).toBe("flow-1");
    expect(book.pendingFor("acpRegistry_devin", "flow-1", 1_200)).toMatchObject({ sandboxId: "sb-1" });

    const succeeded = { ...starting, phase: "succeeded" };
    expect(book.rewriteAuthState("sb-1", succeeded, 1_300)).toBe(succeeded);
    expect(book.pendingFor("acpRegistry_devin", "flow-1", 1_301)).toBeUndefined();
    expect(book.rewriteAuthState("sb-1", starting, 1_400)).toBe(starting);
  });

  test("states that already carry their own URL or interaction stay untouched", () => {
    const book = new DevinAuthCallbackBook();
    book.report("sb-1", parseDevinAuthorizationUrl(authUrl())!, 1_000);
    const antigravity = {
      instanceId: "antigravity",
      phase: "waiting",
      flowId: "flow-a",
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth?x=1",
      interaction: { type: "browser", id: "browser", url: "https://accounts.google.com/o/oauth2/auth?x=1", requiresConsent: false, acceptsCallback: true },
    };
    expect(book.rewriteAuthState("sb-1", antigravity, 1_100)).toBe(antigravity);
    const interactionOnly = { ...antigravity, authorizationUrl: null };
    expect(book.rewriteAuthState("sb-1", interactionOnly, 1_100)).toBe(interactionOnly);
  });
});

describe("Devin callback validation", () => {
  const pending = parseDevinAuthorizationUrl(authUrl({ port: 43210, state: "state-1" }))!;
  const good = "http://127.0.0.1:43210/callback?state=state-1&code=code-1";

  test("accepts a good callback URL, including localhost as the loopback host", () => {
    expect(validateDevinCallbackUrl(pending, good)).toMatchObject({ ok: true });
    expect(validateDevinCallbackUrl(pending, "http://localhost:43210/callback?state=state-1&code=code-1")).toMatchObject({ ok: true });
  });

  test.each([
    ["wrong host", "http://192.168.1.10:43210/callback?state=state-1&code=code-1"],
    ["wrong port", "http://127.0.0.1:43211/callback?state=state-1&code=code-1"],
    ["wrong path", "http://127.0.0.1:43210/other?state=state-1&code=code-1"],
    ["wrong state", "http://127.0.0.1:43210/callback?state=state-2&code=code-1"],
  ])("rejects a %s", (_name, url) => {
    const result = validateDevinCallbackUrl(pending, url);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail).not.toContain("state-2");
  });
});

describe("Devin sign-in keep-awake bound", () => {
  test("holds only through the fifteen-minute bound", () => {
    const reported = 10_000;
    expect(devinAuthHoldActive(reported, reported)).toBe(true);
    expect(devinAuthHoldActive(reported, reported + DEVIN_AUTH_PENDING_BOUND_MS)).toBe(true);
    expect(devinAuthHoldActive(reported, reported + DEVIN_AUTH_PENDING_BOUND_MS + 1)).toBe(false);
    expect(devinAuthHoldActive(reported, reported - 1)).toBe(false);
  });
});

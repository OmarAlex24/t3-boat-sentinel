import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type SentinelConfig } from "./config.ts";
import { KontextMemory } from "./kontext.ts";
import { asSandboxProvider } from "./providers/types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-kontext-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const tokenOf = (project: string, secret: string) =>
  `kxt1.${Buffer.from(JSON.stringify({ p: project, w: "w", n: "ana", r: "owner" })).toString("base64url")}.${secret}`;
const OWNER = tokenOf("app-memory", "owner-secret");
const VM_TOKEN = tokenOf("app-memory", "vm-secret");
const app = { repo: "https://github.com/Example/App.git" };

/**
 * Stands in for the kontext binary: logs its arguments, and sets the project up from the environment as the
 * real one does. With `slow-server`, `install` gives up on the project and still exits 0; `clone` waits, and
 * fails once for each line of `clone-errors`.
 */
const FAKE_KONTEXT = `#!/bin/sh
[ "$1" = --version ] && { echo "kontext 0.6.0"; exit 0; }
echo "$*" >> "$HOME/calls.log"
[ -f "$HOME/fail-$1" ] && exit 1
[ "$1" = install ] && [ -f "$HOME/slow-server" ] && exit 0
if [ "$1" = clone ] && [ -s "$HOME/clone-errors" ]; then
  head -n 1 "$HOME/clone-errors" >&2
  sed 1d "$HOME/clone-errors" > "$HOME/rest" && mv "$HOME/rest" "$HOME/clone-errors"
  exit 1
fi
if [ -n "\${KONTEXT_TOKEN:-}" ]; then
  mkdir -p "$HOME/.config/kontext"
  printf '[projects.%s]\\n' "$KONTEXT_PROJECT" > "$HOME/.config/kontext/projects.toml"
  echo "$KONTEXT_SERVER $KONTEXT_TOKEN" > "$HOME/.config/kontext/saved"
fi
exit 0
`;

/** Stands in for `sudo -n sh -c '… cat > /etc/codex/hooks.json'`, so that no test writes in the real /etc. */
const FAKE_SUDO = `#!/bin/sh
[ -f "$HOME/fail-sudo" ] && exit 1
case "$*" in "-n sh -c "*"cat > /etc/codex/hooks.json") cat > "$HOME/codex-hooks.json" ;; *) exit 1 ;; esac
`;

type TokenRow = { id: string; writer: string; created: string; expires?: number | null; revoked?: string | null };

function setup(opts: { status?: number; tokens?: TokenRow[]; lines?: string; binary?: boolean } = {}) {
  const dir = tempDir();
  const home = join(dir, "home");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  mkdirSync(join(home, ".t3-sentinel"));
  if (opts.binary !== false) {
    writeFileSync(join(home, ".local/bin/kontext"), FAKE_KONTEXT);
    chmodSync(join(home, ".local/bin/kontext"), 0o755);
  }
  writeFileSync(join(home, ".local/bin/sudo"), FAKE_SUDO);
  chmodSync(join(home, ".local/bin/sudo"), 0o755);
  const requests: Array<{ method: string; path: string; auth: string | null; body: Record<string, unknown> | null }> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const text = await req.text();
      const path = new URL(req.url).pathname;
      requests.push({ method: req.method, path, auth: req.headers.get("authorization"), body: text ? JSON.parse(text) : null });
      if (opts.status) return new Response("no", { status: opts.status });
      if (req.method === "GET") return Response.json({ tokens: opts.tokens ?? [] });
      return Response.json(path.endsWith("/revoke") ? {} : { id: "tok_1", token: VM_TOKEN });
    },
  });
  cleanups.push(() => void server.stop(true));
  const tokensFile = join(dir, "kontext-tokens.env");
  writeFileSync(tokensFile, opts.lines ?? `# owner tokens\nexample/app=${OWNER}\n`, { mode: 0o600 });
  const scripts: string[] = [];
  const provider = asSandboxProvider({
    name: "fake",
    capabilities: new Set(),
    create: async () => "m_1",
    list: async () => [],
    info: async (id) => ({ id, state: "running" }),
    delete: async () => {},
    exposePort: async () => ({ url: "https://example.invalid" }),
    exec: async (_id, script) => {
      scripts.push(script);
      const proc = Bun.spawnSync(["sh", "-c", script], { env: { PATH: process.env.PATH ?? "", HOME: home } });
      return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
    },
    execOk: async () => "",
    upload: async (_id, local, remote) => copyFileSync(local, remote.replace("~", home)),
  });
  const config = {
    kontext: { server: `http://127.0.0.1:${server.port}`, tokensFile, version: "v0.6.0" },
    boat: { sandboxPrefix: "t3s-" },
  } as unknown as SentinelConfig;
  const calls = () => (existsSync(join(home, "calls.log")) ? readFileSync(join(home, "calls.log"), "utf8").trim().split("\n") : []);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  const warnings = () => warn.mock.calls.map((c) => c.join(" ")).join("\n");
  return { memory: new KontextMemory(config, provider, 0), home, requests, scripts, calls, warnings, tokensFile };
}

describe("project memory in a chat VM", () => {
  test("a fresh VM gets its own token, limited and temporary; a woken one keeps it and only refreshes the hooks", async () => {
    const vm = setup();
    await vm.memory.setUp("m_1", app);
    expect(vm.requests).toHaveLength(1);
    expect(vm.requests[0]).toMatchObject({
      method: "POST",
      path: "/v1/p/app-memory/tokens",
      auth: `Bearer ${OWNER}`,
      body: { person: "ana", role: "implementer", ttl_ms: 30 * 24 * 3_600_000 },
    });
    expect(vm.requests[0]!.body!.writer).toMatch(/^t3s-\.m_1\.[0-9a-f]{6}@sentinel$/);
    expect(readFileSync(join(vm.home, ".config/kontext/saved"), "utf8")).toContain(VM_TOKEN);
    expect(existsSync(join(vm.home, ".t3-sentinel/kontext.env"))).toBe(false);

    await vm.memory.setUp("m_1", app);
    expect(vm.requests).toHaveLength(1);
    expect(vm.calls().filter((c) => c.startsWith("install --global"))).toHaveLength(2);
    for (const script of vm.scripts) expect(script).not.toContain("kxt1.");
    expect(vm.warnings()).toBe("");
  });

  test("Codex gets the start hook in the machine's own file, and a VM that refuses it still has the memory", async () => {
    const vm = setup();
    await vm.memory.setUp("m_1", app);
    const { hooks } = JSON.parse(readFileSync(join(vm.home, "codex-hooks.json"), "utf8"));
    expect(Object.keys(hooks)).toEqual(["SessionStart", "PreCompact"]);
    expect(hooks.PreCompact[0].hooks[0].command).toBe(`${vm.home}/.local/bin/kontext hook pre-compact`);
    expect(hooks.SessionStart[0].hooks[0]).toMatchObject({
      type: "command",
      command: `${vm.home}/.local/bin/kontext hook session-start`,
      additionalContextLimit: 4000,
    });
    expect(vm.warnings()).toBe("");

    const refused = setup();
    writeFileSync(join(refused.home, "fail-sudo"), "");
    await refused.memory.setUp("m_1", app);
    expect(refused.calls().filter((c) => c.startsWith("install --global"))).toHaveLength(1);
    expect(refused.warnings()).toContain("Codex chats start without the memory of app-memory");
  });

  test("a server too slow for the first command is waited for, with the same token", async () => {
    const vm = setup();
    writeFileSync(join(vm.home, "slow-server"), "");
    await vm.memory.setUp("m_1", app);
    const clone = vm.calls().filter((c) => c.startsWith("clone"));
    expect(clone).toEqual([expect.stringMatching(/^clone --server http:\/\/127\.0\.0\.1:\d+ app-memory$/)]);
    expect(vm.calls().at(-1)).toBe("install --global");
    expect(vm.requests).toHaveLength(1);
    expect(vm.warnings()).toBe("");
  });

  test("a setup that fails is tried once more, and the log says why it failed", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    cleanups.push(() => log.mockRestore());
    const once = setup();
    writeFileSync(join(once.home, "slow-server"), "");
    writeFileSync(join(once.home, "clone-errors"), "kontext: connection refused\n");
    await once.memory.setUp("m_1", app);
    expect(existsSync(join(once.home, ".config/kontext/saved"))).toBe(true);
    expect(once.warnings()).toBe("");
    expect(log.mock.calls.join("\n")).toContain("needed a second try (no-project: kontext: connection refused)");

    const twice = setup();
    writeFileSync(join(twice.home, "slow-server"), "");
    writeFileSync(join(twice.home, "clone-errors"), `kontext: connection refused\nkontext: not taken: ${VM_TOKEN}\nnever read\n`);
    await twice.memory.setUp("m_1", app);
    expect(twice.warnings()).toBe(
      "[kontext] m_1 starts without the memory of app-memory " +
        "(no-project: kontext: connection refused; second try: no-project: kontext: not taken: [redacted])",
    );
  });

  test("a setup that took long to fail is not repeated: the chat is waiting", async () => {
    const vm = setup({ status: 503 });
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => (now += 41_000));
    cleanups.push(() => clock.mockRestore());
    await vm.memory.setUp("m_1", app);
    expect(vm.requests).toHaveLength(1);
    expect(vm.warnings()).toContain("503");
  });

  test("a repository without a line in the file is left alone", async () => {
    const vm = setup();
    await vm.memory.setUp("m_1", { repo: "https://github.com/example/other.git" });
    await vm.memory.setUp("m_1", undefined);
    await vm.memory.save("m_1", { repo: "https://github.com/example/other.git" });
    expect(vm.scripts).toEqual([]);
    expect(vm.requests).toEqual([]);
  });

  test("a server that refuses, a missing file or a bad line never fail the boot, and no token reaches the log", async () => {
    const refused = setup({ status: 403 });
    await refused.memory.setUp("m_1", app);
    expect(refused.warnings()).toContain("starts without the memory of app-memory");
    expect(refused.warnings()).toContain("403");

    const bad = setup({ lines: `example/app=${OWNER.slice(5)}\n` });
    await bad.memory.setUp("m_1", app);
    expect(bad.scripts).toEqual([]);
    expect(bad.warnings()).toContain("line 1 of kontext.tokensFile");

    const missing = setup();
    rmSync(missing.tokensFile);
    await missing.memory.setUp("m_1", app);
    expect(missing.warnings()).toContain("cannot be read");
    for (const vm of [refused, bad, missing]) expect(vm.warnings()).not.toContain("secret");
  });

  test("before a stop, every transcript of Claude Code and Codex is distilled", async () => {
    const vm = setup();
    await vm.memory.save("m_1", app);
    expect(vm.calls()).toEqual([]);

    await vm.memory.setUp("m_1", app);
    const chats = join(vm.home, ".claude/projects/-home-user-app");
    mkdirSync(chats, { recursive: true });
    writeFileSync(join(chats, "a.jsonl"), "{}\n");
    writeFileSync(join(chats, "b.jsonl"), "{}\n");
    writeFileSync(join(chats, "empty.jsonl"), "");
    const codex = [".codex", ".codex-work"].map((dir) => join(vm.home, dir, "sessions/2026/01/02"));
    for (const dir of codex) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "rollout-c.jsonl"), "{}\n");
    }
    const before = vm.calls().length;
    await vm.memory.save("m_1", app);
    expect(vm.calls().slice(before)).toEqual([
      `distill --transcript ${join(chats, "a.jsonl")}`,
      `distill --transcript ${join(chats, "b.jsonl")}`,
      ...codex.map((dir) => `distill --transcript ${join(dir, "rollout-c.jsonl")}`),
      "sync",
    ]);
    expect(vm.warnings()).toBe("");

    writeFileSync(join(vm.home, "fail-distill"), "");
    await vm.memory.save("m_1", app);
    expect(vm.warnings()).toContain("(not-distilled)");
  });
});

describe("tokens of VMs that are gone", () => {
  test("only this environment's old tokens whose VM no longer exists are revoked, at most every ten minutes", async () => {
    const now = Date.now();
    const old = new Date(now - 3_600_000).toISOString();
    const row = (id: string, writer: string, rest: Partial<TokenRow> = {}): TokenRow => ({ id, writer, created: old, ...rest });
    const { memory, requests } = setup({
      tokens: [
        row("gone", "t3s-.m_gone.aaaaaa@sentinel"),
        row("live", "t3s-.m_live.aaaaaa@sentinel"),
        row("new", "t3s-.m_new.aaaaaa@sentinel", { created: new Date(now - 60_000).toISOString() }),
        row("done", "t3s-.m_done.aaaaaa@sentinel", { revoked: old }),
        row("expired", "t3s-.m_expired.aaaaaa@sentinel", { expires: now - 1 }),
        row("other-env", "t3-instabox-.m_x.aaaaaa@sentinel"),
        row("laptop", "ana@laptop"),
      ],
    });
    const revoked = () => requests.filter((r) => r.path.endsWith("/revoke")).map((r) => r.path);
    await memory.revokeGone((id) => id === "m_live", now);
    expect(revoked()).toEqual(["/v1/p/app-memory/tokens/gone/revoke"]);
    const count = requests.length;
    await memory.revokeGone(() => false, now + 60_000);
    expect(requests).toHaveLength(count);
  });
});

describe("kontext config", () => {
  const load = (kontext: string) => {
    const dir = tempDir();
    const path = join(dir, "sentinel.yaml");
    writeFileSync(
      path,
      `domain: example.com\ncontrolSecret: test-secret-123456\nstateDir: ${dir}\nhub:\n  host: boat.example.com\nprojects: {}\n${kontext}`,
    );
    return loadConfig(path).kontext;
  };

  test("needs a server and a tokens file, and never takes a token", () => {
    expect(load("")).toBeUndefined();
    expect(load("kontext:\n  server: https://k.example.com/\n  tokensFile: /etc/kontext.env\n")).toEqual({
      server: "https://k.example.com",
      tokensFile: "/etc/kontext.env",
      version: "v0.8.0",
    });
    expect(() => load("kontext:\n  server: http://k.example.com\n  tokensFile: /x\n")).toThrow("kontext.server");
    expect(() => load("kontext:\n  server: https://k.example.com\n")).toThrow("kontext.tokensFile");
    expect(() => load("kontext:\n  server: https://k.example.com\n  tokensFile: /x\n  version: main\n")).toThrow("kontext.version");
    expect(() => load("kontext:\n  server: https://k.example.com\n  tokensFile: /x\n  ttl: 1\n")).toThrow("kontext.ttl");
    expect(() => load(`kontext:\n  server: https://k.example.com\n  token: ${OWNER}\n`)).toThrow("must not contain a kontext token");
  });
});

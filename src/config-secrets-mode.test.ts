import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasAnyLlmProxy, loadConfig } from "./config.ts";
import { createSentinelServer, klavAgentModeDeprecationWarning, secretsModeStartupLog } from "./index.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function writeConfig(extra = "", projectExtra = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-secrets-mode-"));
  tempDirs.push(dir);
  const path = join(dir, "sentinel.yaml");
  writeFileSync(
    path,
    `domain: example.com
controlSecret: test-secret
stateDir: ${join(dir, "state")}
listenPort: 0
slots:
  - name: boat-1
projects:
  app:
    snapshot: env-app
    workdir: /home/user/app
${projectExtra}${extra}`,
  );
  return path;
}

const proxyKlav = `klav:
  mode: proxy
  issuerHome: ./issuer
  issuerAgent: sandbox-issuer
`;

const agentKlav = `klav:
  mode: agent
  server: https://klav.example.com
  email: user@example.com
  accountHome: ./klav-account
  masterPassword: test-master-password
`;

describe("secretsMode config", () => {
  test("defaults to standalone and preserves existing standalone secret mechanisms", () => {
    const cfg = loadConfig(
      writeConfig(
        `${agentKlav}llmProxy:
  host: boat-llm.example.com
  upstreamUrl: http://192.0.2.10:8317
  upstreamApiKey: upstream-secret
mcpProxy:
  host: boat-mcp.example.com
  servers:
    composio:
      url: https://connect.composio.dev/mcp
      headers:
        x-consumer-api-key: composio-secret
`,
        "    envFile: /opt/secrets/app.env\n",
      ),
    );

    expect(cfg.secretsMode).toBe("standalone");
    expect(cfg.klav?.mode).toBe("agent");
    expect(cfg.llmProxy?.host).toBe("boat-llm.example.com");
    expect(cfg.mcpProxy?.host).toBe("boat-mcp.example.com");
    expect(cfg.projects.app?.envFile).toBe("/opt/secrets/app.env");
  });

  test("rejects unknown values strictly", () => {
    for (const value of ["managed", "1", "true", "null"]) {
      expect(() => loadConfig(writeConfig(`secretsMode: ${value}\n`))).toThrow(/Invalid secretsMode.*standalone.*klav/);
    }
    expect(() => loadConfig(writeConfig("secretsMode:\n"))).toThrow(/Invalid secretsMode/);
  });

  test("accepts klav mode with klav proxy and local CLI session persistence", () => {
    const cfg = loadConfig(
      writeConfig(`secretsMode: klav
t3:
  persistProviderSessions: [antigravity, acpRegistry_devin, codex]
${proxyKlav}`),
    );

    expect(cfg.secretsMode).toBe("klav");
    expect(cfg.klav?.mode).toBe("proxy");
    expect(cfg.t3.persistProviderSessions).toEqual(["antigravity", "acpRegistry_devin", "codex"]);
  });

  test("rejects klav mode without top-level klav", () => {
    expect(() => loadConfig(writeConfig("secretsMode: klav\n"))).toThrow(
      /requires top-level klav with mode: "proxy".*klav-proxy \/ Klav Sentinel/,
    );
  });

  test("rejects legacy klav agent mode in klav secrets mode with a migration error", () => {
    expect(() => loadConfig(writeConfig(`secretsMode: klav\n${agentKlav}`))).toThrow(
      /requires klav\.mode: "proxy" \(got "agent"\).*master password.*klav-proxy \/ Klav Sentinel/,
    );
  });

  test("rejects a master password left in a proxy klav block", () => {
    expect(() => loadConfig(writeConfig(`secretsMode: klav\n${proxyKlav.replace("  issuerAgent: sandbox-issuer\n", "  issuerAgent: sandbox-issuer\n  masterPassword: leftover\n")}`))).toThrow(
      /does not allow klav\.masterPassword.*Remove it/,
    );
  });

  test("rejects llmProxy with instructions to use Klav LLM profiles", () => {
    expect(() =>
      loadConfig(
        writeConfig(`secretsMode: klav
${proxyKlav}llmProxy:
  host: boat-llm.example.com
  upstreamUrl: http://192.0.2.10:8317
  upstreamApiKey: upstream-secret
`),
      ),
    ).toThrow(/cannot be combined with llmProxy.*klav\.anthropicProfile \/ klav\.openaiProfile/);
  });

  test("rejects mcpProxy with instructions to use Klav remote MCP servers", () => {
    expect(() =>
      loadConfig(
        writeConfig(`secretsMode: klav
${proxyKlav}mcpProxy:
  host: boat-mcp.example.com
  servers: {}
`),
      ),
    ).toThrow(/cannot be combined with mcpProxy.*remote MCP servers in Klav/);
  });

  test("parses and normalizes extraLlmProxies without exposing or altering secrets", () => {
    const cfg = loadConfig(
      writeConfig(`llmProxy:
  host: https://BOAT-LLM.EXAMPLE.COM/
  upstreamUrl: http://192.0.2.10:8317/
  upstreamApiKey: primary-upstream-secret
extraLlmProxies:
  - host: https://BOAT-QWEN.EXAMPLE.COM/
    upstreamUrl: http://100.100.0.10:8318/
    upstreamApiKey: qwen-upstream-secret
  - host: boat-deepseek.example.com
    upstreamUrl: http://100.100.0.11:8319
    upstreamApiKey: deepseek-upstream-secret
`),
    );

    expect(cfg.llmProxy).toEqual({
      host: "boat-llm.example.com",
      upstreamUrl: "http://192.0.2.10:8317",
      upstreamApiKey: "primary-upstream-secret",
    });
    expect(cfg.extraLlmProxies).toEqual([
      {
        host: "boat-qwen.example.com",
        upstreamUrl: "http://100.100.0.10:8318",
        upstreamApiKey: "qwen-upstream-secret",
      },
      {
        host: "boat-deepseek.example.com",
        upstreamUrl: "http://100.100.0.11:8319",
        upstreamApiKey: "deepseek-upstream-secret",
      },
    ]);
    expect(hasAnyLlmProxy(cfg)).toBe(true);
    expect(hasAnyLlmProxy({})).toBe(false);
    expect(hasAnyLlmProxy({ extraLlmProxies: [] })).toBe(false);
  });

  test("rejects non-array extraLlmProxies", () => {
    expect(() =>
      loadConfig(
        writeConfig(`extraLlmProxies:
  host: boat-qwen.example.com
  upstreamUrl: http://100.100.0.10:8318
  upstreamApiKey: qwen-upstream-secret
`),
      ),
    ).toThrow(/Config "extraLlmProxies" must be an array/);
  });

  test("rejects duplicate extraLlmProxies hosts and collisions with reserved hostnames", () => {
    expect(() =>
      loadConfig(
        writeConfig(`llmProxy:
  host: boat-llm.example.com
  upstreamUrl: http://192.0.2.10:8317
  upstreamApiKey: primary-upstream-secret
extraLlmProxies:
  - host: https://BOAT-LLM.EXAMPLE.COM/
    upstreamUrl: http://100.100.0.10:8318
    upstreamApiKey: qwen-upstream-secret
`),
      ),
    ).toThrow(/extraLlmProxies\[0\]\.host "boat-llm\.example\.com" duplicates llmProxy/);

    for (const [name, extra] of [
      [
        "controlHost",
        `extraLlmProxies:
  - host: ctrl.example.com
    upstreamUrl: http://100.100.0.10:8318
    upstreamApiKey: qwen-upstream-secret
`,
      ],
      [
        "hub.host",
        `hub:
  host: boat.example.com
extraLlmProxies:
  - host: boat.example.com
    upstreamUrl: http://100.100.0.10:8318
    upstreamApiKey: qwen-upstream-secret
`,
      ],
      [
        "mcpProxy.host",
        `mcpProxy:
  host: boat-mcp.example.com
  servers: {}
extraLlmProxies:
  - host: boat-mcp.example.com
    upstreamUrl: http://100.100.0.10:8318
    upstreamApiKey: qwen-upstream-secret
`,
      ],
    ] as const) {
      expect(() => loadConfig(writeConfig(extra))).toThrow(`collides with ${name}`);
    }
  });

  test("rejects extraLlmProxies with instructions to use Klav LLM profiles", () => {
    expect(() =>
      loadConfig(
        writeConfig(`secretsMode: klav
${proxyKlav}extraLlmProxies:
  - host: boat-qwen.example.com
    upstreamUrl: http://100.100.0.10:8318
    upstreamApiKey: qwen-upstream-secret
`),
      ),
    ).toThrow(/cannot be combined with extraLlmProxies.*klav\.anthropicProfile \/ klav\.openaiProfile/);
  });

  test("rejects project envFile with instructions to manage env vars in Klav", () => {
    expect(() => loadConfig(writeConfig(`secretsMode: klav\n${proxyKlav}`, "    envFile: /opt/secrets/app.env\n"))).toThrow(
      /cannot be combined with projects\.app\.envFile.*klav\.toml, environments, or sandbox profiles/,
    );
  });
});

describe("secretsMode startup and status reporting", () => {
  test("startup helpers describe klav mode, local CLI session persistence, and agent deprecation", () => {
    const cfg = loadConfig(
      writeConfig(`secretsMode: klav
t3:
  persistProviderSessions: [antigravity, acpRegistry_devin, codex]
${proxyKlav}`),
    );
    expect(secretsModeStartupLog(cfg)).toContain("secrets mode: klav");
    expect(secretsModeStartupLog(cfg)).toContain("local CLI session persistence active for antigravity, acpRegistry_devin, codex");

    const standaloneAgent = loadConfig(writeConfig(agentKlav));
    const warning = klavAgentModeDeprecationWarning(standaloneAgent);
    expect(warning).toContain("deprecated");
    expect(warning).toContain("master password");
    expect(warning).toContain('secretsMode "klav"');
    expect(klavAgentModeDeprecationWarning(cfg)).toBeNull();
  });

  test("health and /api/status report klav mode and local CLI session persistence", async () => {
    const cfg = loadConfig(
      writeConfig(`secretsMode: klav
t3:
  persistProviderSessions: [antigravity]
${proxyKlav}hub:
  host: boat.example.com
  label: Boat
  maxSandboxes: 2
`),
    );
    const handle = createSentinelServer(cfg, undefined, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;

    const controlHealth = await fetch(`${base}/health`, { headers: { host: cfg.controlHost } });
    expect(await controlHealth.json()).toMatchObject({ ok: true, secretsMode: "klav" });

    const hubHealth = await fetch(`${base}/health`, { headers: { host: "boat.example.com" } });
    expect(await hubHealth.json()).toMatchObject({ ok: true, secretsMode: "klav" });

    const status = await fetch(`${base}/api/status`, {
      headers: { host: cfg.controlHost, authorization: `Bearer ${cfg.controlSecret}` },
    });
    expect(status.status).toBe(200);
    const body = (await status.json()) as {
      secretsMode: string;
      secrets: { mode: string; localCliSessionPersistence: { active: boolean; providerInstances: string[] } };
    };
    expect(body.secretsMode).toBe("klav");
    expect(body.secrets).toEqual({
      mode: "klav",
      localCliSessionPersistence: { active: true, providerInstances: ["antigravity"] },
    });
  });

  test("serve startup emits the secrets mode line and one legacy agent deprecation warning", async () => {
    const cfgPath = writeConfig(agentKlav);
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), "serve"], {
      cwd: tmpdir(),
      env: { ...process.env, SENTINEL_CONFIG: cfgPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      await Bun.sleep(1000);
    } finally {
      if (proc.exitCode === null) proc.kill();
    }
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

    expect(stdout).toContain("secrets mode: standalone (standalone secret ownership)");
    expect(stderr).toContain('[klav] warning: klav.mode "agent" is deprecated');
    expect(stderr.match(/klav\.mode "agent" is deprecated/g)).toHaveLength(1);
  });
});

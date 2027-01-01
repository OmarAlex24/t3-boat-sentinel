import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import {
  effectiveProjectKlav, loadConfig, parseKlavCliBindings, resolveKlavRouting, validateKlavGitHost,
  type KlavGlobalConfig, type ProjectKlavConfig,
} from "./config.ts";
import {
  buildKlavGitInsteadOfCleanupScript,
  buildKlavGitInsteadOfCommands,
  buildKlavGitProxyCleanupScript,
  buildKlavSystemdEnvCommand,
  buildKlavT3McpMergeCommand,
  formatKlavCommandFailure,
  formatKlavSandboxLabel,
  KlavCliProvider,
  klavCliBindingWarnings,
  klavT3McpServersFromSetup,
  redactKlavSecrets,
  type KlavSandboxTransport,
  type KlavT3McpServerEntry,
} from "./klav.ts";
import { buildClaudeSettingsJson, gitSetupError } from "./lifecycle.ts";
import { buildAutoProjectConfig } from "./state.ts";
import { hubT3VersionWarning } from "./index.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeConfig(dir: string, klavYaml: string, extraProjectKlav = ""): string {
  const path = join(dir, "sentinel.yaml");
  writeFileSync(
    path,
    `domain: example.com
controlSecret: test-secret
hub:
  host: boat.example.com
slots: []
${klavYaml}
projects:
  app:
    snapshot: env-app
    workdir: /home/user/app
${extraProjectKlav}
`,
  );
  return path;
}

const baseKlav = `klav:
  mode: proxy
  issuerHome: ./issuer
  issuerAgent: sandbox-issuer
`;

describe("Klav Cloud proxy configuration", () => {
  test("proxy mode is valid without proxyPort or any Tailscale configuration", () => {
    const dir = tempDir("t3-klav-config-");
    try {
      const cfg = loadConfig(writeConfig(dir, baseKlav));
      expect(cfg.klav?.mode).toBe("proxy");
      expect(cfg.klav?.proxyPort).toBeUndefined();
      expect(cfg.klav?.tailscaleOauthFile).toBeUndefined();
      expect(cfg.klav?.tailnetUpScriptPath).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("forwarderUrl and forwarderSha256 are required together and validated", () => {
    const dir = tempDir("t3-klav-config-");
    try {
      const sha = "a".repeat(64);
      const good = `${baseKlav}  forwarderUrl: https://downloads.klav.dev/klav-forward\n  forwarderSha256: ${sha}\n`;
      const cfg = loadConfig(writeConfig(dir, good));
      expect(cfg.klav?.forwarderUrl).toBe("https://downloads.klav.dev/klav-forward");
      expect(cfg.klav?.forwarderSha256).toBe(sha);

      for (const yaml of [
        `${baseKlav}  forwarderUrl: https://downloads.klav.dev/klav-forward\n`,
        `${baseKlav}  forwarderUrl: http://downloads.klav.dev/klav-forward\n  forwarderSha256: ${sha}\n`,
        `${baseKlav}  forwarderUrl: https://downloads.klav.dev/klav-forward\n  forwarderSha256: abc\n`,
      ]) {
        expect(() => loadConfig(writeConfig(dir, yaml))).toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("LLM profile names use Klav's safe profile alphabet", () => {
    const dir = tempDir("t3-klav-config-");
    try {
      const yaml = `${baseKlav}  anthropicProfile: Cliproxy\n`;
      expect(() => loadConfig(writeConfig(dir, yaml))).toThrow(/valid Klav profile name/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("top-level proxy profiles parse and validate like project profiles", () => {
    const dir = tempDir("t3-klav-config-");
    try {
      const cfg = loadConfig(writeConfig(dir, `${baseKlav}  profiles: [affectui, linear-dev]\n`));
      expect(cfg.klav?.profiles).toEqual(["affectui", "linear-dev"]);

      expect(() => loadConfig(writeConfig(dir, `${baseKlav}  profiles: [Affectui]\n`))).toThrow(/valid Klav profile name/);
      expect(() => loadConfig(writeConfig(dir, `${baseKlav}  profiles: affectui\n`))).toThrow(/"klav\.profiles" must be an array/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("project LLM profiles override top-level defaults and are auto-included in sandbox profiles", () => {
    const routing = resolveKlavRouting(
      { anthropicProfile: "cliproxy", openaiProfile: "openai" },
      { profiles: ["github"], anthropicProfile: "anthropic" },
    );
    expect(routing.anthropicProfile).toBe("anthropic");
    expect(routing.openaiProfile).toBe("openai");
    expect(routing.profiles).toEqual(["github", "anthropic", "openai"]);
  });

  test("gitProfile and gitHosts parse, validate, and join sandbox profiles automatically", () => {
    const dir = tempDir("t3-klav-git-config-");
    try {
      const cfg = loadConfig(writeConfig(dir, `${baseKlav}  gitProfile: github-git\n  gitHosts: [GitHub.COM, gitee.com]\n`));
      expect(cfg.klav?.gitProfile).toBe("github-git");
      expect(cfg.klav?.gitHosts).toEqual(["github.com", "gitee.com"]);
      expect(loadConfig(writeConfig(dir, baseKlav)).klav?.gitHosts).toEqual(["github.com"]);
      const deduped = loadConfig(writeConfig(dir, `${baseKlav}  gitProfile: github-git\n  gitHosts: [GitHub.COM, github.com, gitee.com]\n`));
      expect(deduped.klav?.gitHosts).toEqual(["github.com", "gitee.com"]);

      const projectCfg = loadConfig(writeConfig(dir, `${baseKlav}  gitProfile: global-git\n`, "    klav:\n      gitProfile: project-git\n"));
      expect(projectCfg.projects.app?.klav?.gitProfile).toBe("project-git");
      expect(resolveKlavRouting(projectCfg.klav, projectCfg.projects.app?.klav)).toEqual({
        gitProfile: "project-git",
        profiles: ["project-git"],
      });
      expect(resolveKlavRouting({ profiles: ["ops", "github-git"], gitProfile: "github-git" }, {})).toEqual({
        gitProfile: "github-git",
        profiles: ["ops", "github-git"],
      });

      expect(() => loadConfig(writeConfig(dir, `${baseKlav}  gitProfile: GitHubGit\n`))).toThrow(/valid Klav profile name/);
      expect(() => loadConfig(writeConfig(dir, baseKlav, "    klav:\n      gitProfile: Bad_Profile\n"))).toThrow(/projects\.app\.klav\.gitProfile/);
      expect(() => loadConfig(writeConfig(dir, `${baseKlav}  gitHosts: github.com\n`))).toThrow(/"klav\.gitHosts" must be an array/);
      expect(() => loadConfig(writeConfig(dir, `${baseKlav}  gitProfile: github-git\n  gitHosts: []\n`))).toThrow(/"klav\.gitHosts" must not be empty/);
      expect(() => loadConfig(writeConfig(dir, `${baseKlav}  gitHosts: [github.com]\n`))).toThrow(/klav\.gitHosts" requires/);
      const projectOnly = loadConfig(writeConfig(dir, `${baseKlav}  gitHosts: [github.com]\n`, "    klav:\n      gitProfile: project-git\n"));
      expect(projectOnly.projects.app?.klav?.gitProfile).toBe("project-git");
      for (const bad of ["https://github.com", "github.com:443", "github.com/path", "bad host", "127.0.0.1", "-github.com"]) {
        expect(() => loadConfig(writeConfig(dir, `${baseKlav}  gitProfile: github-git\n  gitHosts: ['${bad}']\n`))).toThrow(/valid bare hostname/);
      }
      expect(() => validateKlavGitHost('"github.com"', "test")).toThrow(/valid bare hostname/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("projects without a klav block inherit top-level LLM profiles in proxy mode", () => {
    const global = { mode: "proxy" as const, anthropicProfile: "cliproxy", openaiProfile: "openai" };
    for (const project of [{}, undefined]) {
      const klavProject = effectiveProjectKlav(global, project);
      expect(klavProject).toEqual({});
      expect(resolveKlavRouting(global, klavProject!)).toEqual({
        anthropicProfile: "cliproxy",
        openaiProfile: "openai",
        profiles: ["cliproxy", "openai"],
      });
    }
    expect(effectiveProjectKlav({ mode: "proxy", openaiProfile: "openai" }, {})).toEqual({});
  });

  test("dynamic projects without a klav block inherit top-level proxy profiles", () => {
    const global = { mode: "proxy" as const, profiles: ["affectui"] };
    const { project } = buildAutoProjectConfig({ repo: "o/r" });
    expect(project.klav).toBeUndefined();
    for (const candidate of [project, undefined]) {
      const klavProject = effectiveProjectKlav(global, candidate);
      expect(klavProject).toEqual({});
      expect(resolveKlavRouting(global, klavProject!)).toEqual({ profiles: ["affectui"] });
    }
  });

  test("configured projects merge and deduplicate top-level and project proxy profiles in order", () => {
    const global = {
      mode: "proxy" as const,
      profiles: ["affectui", "github"],
      anthropicProfile: "cliproxy",
      openaiProfile: "openai",
    };
    const own = { profiles: ["github", "maple"], anthropicProfile: "anthropic", ttl: "2h" };
    const klavProject = effectiveProjectKlav(global, { klav: own });
    expect(klavProject).toBe(own);
    expect(resolveKlavRouting(global, klavProject!)).toEqual({
      anthropicProfile: "anthropic",
      openaiProfile: "openai",
      profiles: ["affectui", "github", "maple", "anthropic", "openai"],
    });
  });

  test("secretsMode klav boots with a project that has no klav block and routes it through top-level profiles", () => {
    const dir = tempDir("t3-klav-config-");
    try {
      const yaml = `secretsMode: klav\n${baseKlav}  anthropicProfile: cliproxy\n  openaiProfile: openai\n`;
      const cfg = loadConfig(writeConfig(dir, yaml));
      expect(cfg.secretsMode).toBe("klav");
      expect(cfg.projects.app?.klav).toBeUndefined();
      const klavProject = effectiveProjectKlav(cfg.klav, cfg.projects.app);
      expect(resolveKlavRouting(cfg.klav, klavProject!).profiles).toEqual(["cliproxy", "openai"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("projects without a klav block get no Klav when no top-level LLM profile is set or mode is agent", () => {
    expect(effectiveProjectKlav({ mode: "proxy" }, {})).toBeNull();
    expect(effectiveProjectKlav({ mode: "proxy", profiles: [] }, {})).toBeNull();
    expect(effectiveProjectKlav({ mode: "proxy" }, undefined)).toBeNull();
    expect(effectiveProjectKlav(undefined, {})).toBeNull();
    expect(effectiveProjectKlav({ mode: "agent", anthropicProfile: "cliproxy" }, {})).toBeNull();
  });

  test("a project klav block is kept as-is and still overrides and merges with top-level profiles", () => {
    const global = { mode: "proxy" as const, anthropicProfile: "cliproxy", openaiProfile: "openai" };
    const own = { profiles: ["github"], anthropicProfile: "anthropic", ttl: "2h" };
    const klavProject = effectiveProjectKlav(global, { klav: own });
    expect(klavProject).toBe(own);
    expect(resolveKlavRouting(global, klavProject!)).toEqual({
      anthropicProfile: "anthropic",
      openaiProfile: "openai",
      profiles: ["github", "anthropic", "openai"],
    });
    const agentOwn = { project: "Work/app" };
    expect(effectiveProjectKlav({ mode: "agent" }, { klav: agentOwn })).toBe(agentOwn);
  });

  test("dynamic private repos route Git only through an explicit HTTPS proxy profile", () => {
    const proxy = { mode: "proxy" as const, gitProfile: "org" };
    const input = { repo: "acme/app", klavGitProfile: "github-git" };
    const { project } = buildAutoProjectConfig(input, proxy);
    expect(project.klav).toEqual({ gitProfile: "github-git" });
    expect(resolveKlavRouting(proxy, project.klav).profiles).toEqual(["github-git"]);
    expect(() => buildAutoProjectConfig(input)).toThrow(/proxy/);
    expect(() => buildAutoProjectConfig({ ...input, repo: "git@github.com:acme/app" }, proxy)).toThrow(/HTTPS/);
    expect(() => buildAutoProjectConfig(input, { ...proxy, gitHosts: ["example.org"] })).toThrow(/gitHosts/);
    expect(() => buildAutoProjectConfig({ ...input, klavGitProfile: "Bad_Profile" }, proxy)).toThrow(/profile name/);
  });

  test("dynamic projects accept and validate LLM profile names", () => {
    const { project } = buildAutoProjectConfig({
      repo: "o/r",
      klavProfiles: ["github"],
      klavAnthropicProfile: "cliproxy",
      klavOpenaiProfile: "openai",
    });
    expect(project.klav).toMatchObject({ profiles: ["github"], anthropicProfile: "cliproxy", openaiProfile: "openai" });
    const llmOnly = buildAutoProjectConfig({ repo: "o/r", klavAnthropicProfile: "cliproxy" });
    expect(llmOnly.project.klav).toEqual({ anthropicProfile: "cliproxy" });
    expect(() =>
      buildAutoProjectConfig({ repo: "o/r", klavProfiles: ["github"], klavAnthropicProfile: "Bad_Profile" }),
    ).toThrow(/valid Klav profile name/);
    expect(() => buildAutoProjectConfig({ repo: "o/r", klavProfiles: ["Bad_Profile"] })).toThrow(/valid Klav profile name/);
  });
});

describe("Klav structured errors", () => {
  test("distinguishes Git auth failures from a truncated pack without echoing the remote", () => {
    const auth = new Error("fatal: could not read Username for 'https://github.com'");
    expect(String(gitSetupError(auth))).toContain("klav.gitProfile");
    expect(String(gitSetupError(auth, "github-git"))).toContain("github-git");
    const cut = new Error("error: RPC failed; curl 18 transfer closed\nfatal: early EOF");
    expect(String(gitSetupError(cut, "github-git"))).toContain("transfer interrupted");
    const other = new Error("bun install failed");
    expect(gitSetupError(other)).toBe(other);
  });

  test("parses error/message/next, redacts sandbox packages, and adds hosted-proxy guidance", () => {
    const secret = "ksb1_secret-package-material";
    const err = formatKlavCommandFailure(
      "sandbox start",
      1,
      `${JSON.stringify({ error: "klav_proxy_unreachable", message: `Klav Cloud channel at proxy.klav.dev is unreachable ${secret}`, next: `relink the issuer ${secret}` })}\n`,
      "",
    );
    expect(err.klavError).toBe("klav_proxy_unreachable");
    expect(err.next).not.toContain(secret);
    expect(err.message).toContain("klav_proxy_unreachable");
    expect(err.message).toContain("Next: relink the issuer ksb1_[redacted]");
    expect(err.message).toContain("hosted proxy was reset");
    expect(err.message).not.toContain(secret);
  });

  test("plain stderr fallback is redacted too", () => {
    const err = formatKlavCommandFailure("sandbox stop", 5, "", "failed with ksb1_fallback-material");
    expect(err.message).toContain("ksb1_[redacted]");
    expect(err.message).not.toContain("ksb1_fallback-material");
    expect(redactKlavSecrets("x ksb1_a-b.c_d~e y")).toBe("x ksb1_[redacted] y");
  });
});

describe("Claude and OpenAI profile wiring", () => {
  test("llmProxy wins over klav.anthropicProfile deterministically", () => {
    const json = buildClaudeSettingsJson({ llmProxyHost: "boat-llm.example.com", llmToken: "t3llm_test", klavAnthropicProfile: "cliproxy" });
    const parsed = JSON.parse(json!);
    expect(parsed.env.ANTHROPIC_BASE_URL).toBe("https://boat-llm.example.com");
    expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe("t3llm_test");
  });

  test("klav anthropicProfile writes the local forwarder URL and placeholder token", () => {
    const json = buildClaudeSettingsJson({ klavAnthropicProfile: "cliproxy" });
    const parsed = JSON.parse(json!);
    expect(parsed.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8790/cliproxy");
    expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe("klav-placeholder");
    expect(parsed.skipDangerousModePermissionPrompt).toBe(true);
  });

  test("hub startup warning is only for t3.version latest", () => {
    const base = { hub: { host: "boat.example.com" }, t3: { version: "latest" } } as never;
    expect(hubT3VersionWarning(base)).toContain("Pin an exact T3 version");
    expect(hubT3VersionWarning({ hub: { host: "boat.example.com" }, t3: { version: "0.1.15" } } as never)).toBeNull();
    expect(hubT3VersionWarning({ t3: { version: "latest" } } as never)).toBeNull();
  });
});

const KLAV_BASE_SETUP = [
  "klav-forward down --if-other-package",
  "klav-forward up --daemon",
  'eval "$(klav-forward env)"',
];
const MAPLE_CLAUDE_SETUP =
  'if command -v claude >/dev/null 2>&1; then claude mcp remove --scope user maple >/dev/null 2>&1 || true; claude mcp add --transport http --scope user maple "$KLAV_FORWARD_MAPLE_URL/mcp" --header "Authorization: Bearer klav-placeholder"; fi';
const MAPLE_CODEX_SETUP = 'if command -v codex >/dev/null 2>&1; then codex mcp add maple --url "$KLAV_FORWARD_MAPLE_URL/mcp"; fi';
const SANDBOX_CLAUDE_SETUP =
  'if command -v claude >/dev/null 2>&1; then claude mcp remove --scope user klav-sandbox >/dev/null 2>&1 || true; claude mcp add --scope user klav-sandbox -- klav-forward mcp; fi';
const SANDBOX_CODEX_SETUP = 'if command -v codex >/dev/null 2>&1; then codex mcp add klav-sandbox -- klav-forward mcp; fi';
const KLAV_SANDBOX_ENTRY = { command: "klav-forward", args: ["mcp"] };
const MAPLE_T3_ENTRY = {
  url: "http://127.0.0.1:8790/maple/mcp",
  headers: { Authorization: "Bearer klav-placeholder" },
};

describe("Klav T3 MCP server entries", () => {
  test("builds klav-sandbox and loopback MCP profile entries from klav sandbox start setup lines", () => {
    const linearClaudeSetup =
      'if command -v claude >/dev/null 2>&1; then claude mcp remove --scope user linear-dev >/dev/null 2>&1 || true; claude mcp add --transport http --scope user linear-dev "$KLAV_FORWARD_LINEAR_DEV_URL/mcp" --header "Authorization: Bearer klav-placeholder"; fi';
    const servers = klavT3McpServersFromSetup([
      ...KLAV_BASE_SETUP,
      MAPLE_CLAUDE_SETUP,
      MAPLE_CODEX_SETUP,
      linearClaudeSetup,
      SANDBOX_CLAUDE_SETUP,
      SANDBOX_CODEX_SETUP,
    ]);
    expect(servers).toEqual({
      "klav-sandbox": KLAV_SANDBOX_ENTRY,
      maple: MAPLE_T3_ENTRY,
      "linear-dev": {
        url: "http://127.0.0.1:8790/linear-dev/mcp",
        headers: { Authorization: "Bearer klav-placeholder" },
      },
    });
    expect(Object.values(servers).some((entry) => "command" in entry && entry.command === "klav")).toBe(false);
  });

  test("preserves nested MCP endpoint paths in loopback profile URLs", () => {
    const servers = klavT3McpServersFromSetup([
      'if command -v claude >/dev/null 2>&1; then claude mcp add --transport http --scope user affectui "$KLAV_FORWARD_AFFECTUI_URL/api/mcp" --header "Authorization: Bearer klav-placeholder"; fi',
    ]);
    expect(servers.affectui).toEqual({
      url: "http://127.0.0.1:8790/affectui/api/mcp",
      headers: { Authorization: "Bearer klav-placeholder" },
    });
  });

  test("ignores non-loopback and unsafe MCP setup lines", () => {
    const servers = klavT3McpServersFromSetup([
      'if command -v codex >/dev/null 2>&1; then codex mcp add remote --url "https://mcp.example.com/mcp"; fi',
      'if command -v claude >/dev/null 2>&1; then claude mcp add --transport http --scope user wrong "$KLAV_FORWARD_MAPLE_URL/mcp" --header "Authorization: Bearer klav-placeholder"; fi',
      'if command -v claude >/dev/null 2>&1; then claude mcp add --transport http --scope user maple "$KLAV_FORWARD_MAPLE_URL/mcp;rm -rf /" --header "Authorization: Bearer klav-placeholder"; fi',
    ]);
    expect(servers).toEqual({ "klav-sandbox": KLAV_SANDBOX_ENTRY });
  });
});

function klavT3Paths(home: string) {
  return {
    settingsPath: join(home, ".t3", "userdata", "settings.json"),
    statePath: join(home, ".klav-forward", "t3-mcp-servers.json"),
  };
}

function runKlavT3Merge(home: string, servers: Record<string, KlavT3McpServerEntry>) {
  const { settingsPath, statePath } = klavT3Paths(home);
  const command = buildKlavT3McpMergeCommand({ settingsPath, statePath, servers });
  const proc = Bun.spawnSync(["bash", "-c", command], { env: { ...process.env } });
  return {
    settingsPath,
    statePath,
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("Klav systemd env file", () => {
  // What `klav-forward env` writes (klav-forward 0.13.1), as seen in a chat VM
  const ENV_SH = [
    "# Written by klav-forward up (ADR 0036): local URLs only, no secrets.",
    "export KLAV_FORWARD_URL='http://127.0.0.1:8790'",
    "# Mode (b) (ADR 0052): shims that run these commands through klav-forwards HTTPS_PROXY.",
    `export PATH='/home/user/.klav-forward/bin':"$PATH"`,
  ].join("\n");

  function convert(systemctl: string): { exitCode: number | null; out: string; sourced: string } {
    const dir = tempDir("t3-klav-env-");
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "systemctl"), `#!/bin/sh\n${systemctl}\n`);
      chmodSync(join(bin, "systemctl"), 0o755);
      writeFileSync(join(dir, "env.sh"), `${ENV_SH}\n`);
      const command = buildKlavSystemdEnvCommand(join(dir, "env.sh"), join(dir, "env.systemd"));
      const shellPath = `${bin}:/usr/bin:/bin`;
      // Bun looks the executable up in the child's PATH, which these runs replace
      const bash = Bun.which("bash")!;
      const proc = Bun.spawnSync([bash, "-c", `set -euo pipefail\n${command}`], { env: { PATH: shellPath } });
      const out = existsSync(join(dir, "env.systemd")) ? readFileSync(join(dir, "env.systemd"), "utf8") : "";
      // The supervisor loop's reader: bash sources the file with `set -a`
      const sourced = Bun.spawnSync([bash, "-c",`set -a; . ${join(dir, "env.systemd")}; printf %s "$PATH"`], {
        env: { PATH: "/should/not/appear" },
      }).stdout.toString();
      return { exitCode: proc.exitCode, out, sourced };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("resolves $PATH to the user manager's PATH, since systemd expands nothing", () => {
    const r = convert(`printf 'HOME=/home/user\\nPATH=/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin\\n'`);
    expect(r.exitCode).toBe(0);
    expect(r.out).toContain("KLAV_FORWARD_URL=http://127.0.0.1:8790\n");
    expect(r.out).toContain("PATH=/home/user/.klav-forward/bin:/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin\n");
    expect(r.out).not.toContain("$PATH");
    expect(r.sourced).toBe("/home/user/.klav-forward/bin:/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin");
  });

  test("falls back to the shell's PATH when there is no user manager", () => {
    const r = convert("exit 1");
    expect(r.exitCode).toBe(0);
    expect(r.out).toMatch(/^PATH=\/home\/user\/\.klav-forward\/bin:.+\/bin:\/usr\/bin:\/bin$/m);
    expect(r.out).not.toContain("$PATH");
  });
});

describe("Klav T3 settings merge", () => {
  test("atomically merges Klav entries by key, preserves user entries, and does not print secrets", () => {
    const home = tempDir("t3-klav-t3-mcp-");
    try {
      const { settingsPath } = klavT3Paths(home);
      const settingsDir = dirname(settingsPath);
      mkdirSync(settingsDir, { recursive: true });
      const userSecret = "sk-user-mcp-secret";
      writeFileSync(
        settingsPath,
        JSON.stringify({
          mcpServers: {
            "user-server": { url: "https://mcp.example.com/mcp", headers: { Authorization: `Bearer ${userSecret}` } },
            maple: { url: "http://127.0.0.1:8790/maple/old", headers: { Authorization: "Bearer klav-placeholder" } },
          },
          otherSetting: { token: userSecret },
        }),
      );

      const result = runKlavT3Merge(home, { "klav-sandbox": KLAV_SANDBOX_ENTRY, maple: MAPLE_T3_ENTRY });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain(userSecret);

      const settings = JSON.parse(readFileSync(result.settingsPath, "utf8"));
      expect(settings.mcpServers["user-server"]).toEqual({
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: `Bearer ${userSecret}` },
      });
      expect(settings.mcpServers.maple).toEqual(MAPLE_T3_ENTRY);
      expect(settings.mcpServers["klav-sandbox"]).toEqual(KLAV_SANDBOX_ENTRY);
      expect(settings.otherSetting).toEqual({ token: userSecret });
      expect(statSync(result.settingsPath).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(result.statePath, "utf8"))).toEqual({ version: 1, keys: ["klav-sandbox", "maple"] });
      expect(readdirSync(settingsDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("replaces and removes prior Klav-managed keys on reprovision while preserving user keys", () => {
    const home = tempDir("t3-klav-t3-mcp-");
    try {
      const first = runKlavT3Merge(home, {
        "klav-sandbox": KLAV_SANDBOX_ENTRY,
        maple: MAPLE_T3_ENTRY,
        linear: { url: "http://127.0.0.1:8790/linear/mcp", headers: { Authorization: "Bearer klav-placeholder" } },
        docs: { url: "http://127.0.0.1:8790/docs/mcp", headers: { Authorization: "Bearer klav-placeholder" } },
      });
      expect(first.exitCode).toBe(0);
      const firstSettings = JSON.parse(readFileSync(first.settingsPath, "utf8"));
      firstSettings.mcpServers["user-server"] = { command: "user-mcp" };
      firstSettings.mcpServers.linear = { url: "https://user-linear.example.com/mcp" };
      writeFileSync(first.settingsPath, JSON.stringify(firstSettings));

      const updatedMaple = { url: "http://127.0.0.1:8790/maple/v2/mcp", headers: { Authorization: "Bearer klav-placeholder" } };
      const second = runKlavT3Merge(home, { "klav-sandbox": KLAV_SANDBOX_ENTRY, maple: updatedMaple });
      expect(second.exitCode).toBe(0);
      const settings = JSON.parse(readFileSync(second.settingsPath, "utf8"));
      expect(settings.mcpServers.maple).toEqual(updatedMaple);
      expect(settings.mcpServers.docs).toBeUndefined();
      expect(settings.mcpServers.linear).toEqual({ url: "https://user-linear.example.com/mcp" });
      expect(settings.mcpServers["user-server"]).toEqual({ command: "user-mcp" });
      expect(JSON.parse(readFileSync(second.statePath, "utf8"))).toEqual({ version: 1, keys: ["klav-sandbox", "maple"] });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("backs up invalid settings JSON without printing its secrets and writes a valid merged file", () => {
    const home = tempDir("t3-klav-t3-mcp-");
    try {
      const { settingsPath } = klavT3Paths(home);
      const settingsDir = dirname(settingsPath);
      mkdirSync(settingsDir, { recursive: true });
      const secret = "sk-invalid-settings-secret";
      writeFileSync(settingsPath, `{ broken json ${secret}`);

      const result = runKlavT3Merge(home, { "klav-sandbox": KLAV_SANDBOX_ENTRY, maple: MAPLE_T3_ENTRY });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("not valid JSON");
      expect(result.stderr).not.toContain(secret);

      const settings = JSON.parse(readFileSync(result.settingsPath, "utf8"));
      expect(settings.mcpServers.maple).toEqual(MAPLE_T3_ENTRY);
      expect(settings.mcpServers["klav-sandbox"]).toEqual(KLAV_SANDBOX_ENTRY);
      const backups = readdirSync(settingsDir).filter((name) => name.startsWith("settings.json.invalid-"));
      expect(backups).toHaveLength(1);
      expect(readFileSync(join(settingsDir, backups[0]!), "utf8")).toContain(secret);
      expect(statSync(join(settingsDir, backups[0]!)).mode & 0o777).toBe(0o600);
      expect(statSync(result.settingsPath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

class RecordingTransport {
  uploads: Array<{ local: string; remote: string; content: string }> = [];
  scripts: string[] = [];
  async upload(_sandboxId: string, localPath: string, remotePath: string) {
    this.uploads.push({ local: localPath, remote: remotePath, content: readFileSync(localPath, "utf8") });
  }
  async execOk(_sandboxId: string, script: string) {
    this.scripts.push(script);
  }
}

class LocalExecutingTransport {
  scripts: string[] = [];
  private readonly shmDir: string;
  constructor(
    private readonly home: string,
    private readonly binDir: string,
  ) {
    this.shmDir = join(home, ".shm");
    mkdirSync(this.shmDir, { recursive: true });
  }
  async upload(_sandboxId: string, localPath: string, remotePath: string) {
    const dest = remotePath.startsWith("/dev/shm/") ? join(this.shmDir, remotePath.slice("/dev/shm/".length)) : remotePath;
    copyFileSync(localPath, dest);
  }
  async execOk(_sandboxId: string, script: string) {
    this.scripts.push(script);
    const localScript = script.replaceAll("/dev/shm/", `${this.shmDir}/`);
    const proc = Bun.spawnSync(["bash", "-c", localScript], {
      env: {
        ...process.env,
        HOME: this.home,
        PATH: `${this.binDir}:${process.env.PATH ?? ""}`,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    if (proc.exitCode !== 0) {
      throw new Error(`local provision script failed (${proc.exitCode}): ${proc.stderr.toString()}`);
    }
    return proc.stdout.toString();
  }
}

function writeFakeKlavForward(dir: string, sandboxId = "sb-test"): string {
  const binDir = join(dir, "forward-bin");
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, "klav-forward");
  writeFileSync(
    bin,
    `#!/bin/sh
case "$1" in
  env) printf '%s\\n' "export KLAV_FORWARD_URL='http://127.0.0.1:8790'" ;;
  status) [ "$2" = "--json" ] && printf '%s\\n' '{"sandbox":{"sandbox_id":"${sandboxId}","hosts":[],"profiles":[],"expires_at":0},"status":"live","url":"http://127.0.0.1:8790"}' ;;
  *) exit 0 ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  return binDir;
}

function gitOutput(home: string, args: string[]): string {
  return Bun.spawnSync(["git", ...args], {
    env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  }).stdout.toString().trim();
}

function writeFakeKlav(
  dir: string,
  failureJson?: string,
  startedOutput: Record<string, unknown> = { sandbox_id: "sb-test", setup: KLAV_BASE_SETUP },
): { bin: string; argsFile: string } {
  const bin = join(dir, "klav");
  const argsFile = join(dir, "args");
  const failure = failureJson
    ? `printf '%s\\n' '${failureJson.replace(/'/g, `'\''`)}'\nexit 1`
    : `printf '%s' '${Buffer.from(JSON.stringify(startedOutput), "utf8").toString("base64")}' | base64 -d\nprintf '\\n'`;
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\n' "$@" > ${JSON.stringify(argsFile)}
pkg=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--package-file" ]; then pkg="$2"; fi
  shift
done
[ -n "$pkg" ] && printf '%s' 'ksb1_FAKE_PACKAGE_MATERIAL' > "$pkg"
${failure}
`,
  );
  chmodSync(bin, 0o755);
  return { bin, argsFile };
}

const globalKlav = {
  mode: "proxy" as const,
  defaultTtl: "8h",
  defaultAllow: [],
  defaultDeny: [],
  defaultExpires: "24h",
};

describe("Klav sandbox label", () => {
  const containerId = "0123456789abcdef".repeat(4);

  test("keeps IDs that fit unchanged, up to exactly 64 characters", () => {
    for (const id of ["vm1", "sbx_0a1b2c3d4e5f", "aaaaaaaa-0000-4000-8000-000000000001", "x".repeat(61)]) {
      expect(formatKlavSandboxLabel(id)).toBe(`t3-${id}`);
    }
    expect(formatKlavSandboxLabel("x".repeat(62))).not.toBe(`t3-${"x".repeat(62)}`);
  });

  test("shortens a 64-character Docker container ID deterministically and keeps shared prefixes distinct", () => {
    const sibling = `${containerId.slice(0, 63)}0`;
    const label = formatKlavSandboxLabel(containerId);
    const digest = createHash("sha256").update(containerId).digest("hex").slice(0, 8);
    expect(label).toBe(`t3-${containerId.slice(0, 52)}-${digest}`);
    expect(label).toHaveLength(64);
    expect(formatKlavSandboxLabel(containerId)).toBe(label);
    expect(formatKlavSandboxLabel(sibling).slice(0, 55)).toBe(label.slice(0, 55));
    expect(formatKlavSandboxLabel(sibling)).not.toBe(label);
  });

  test("shortens a pooled Docker ID and keeps its backend readable", () => {
    const label = formatKlavSandboxLabel(`remote-vps__${containerId}`);
    expect(label).toHaveLength(64);
    expect(label).toMatch(/^t3-remote-vps__[0-9a-f]+-[0-9a-f]{8}$/);
    expect(formatKlavSandboxLabel(`other-vps__${containerId}`)).not.toBe(label);
  });

  test("strips control and invisible characters and surrounding whitespace", () => {
    expect(formatKlavSandboxLabel(" \t\u200bvm\u0000-\u202e1\u2028\ufeff\n ")).toBe("t3-vm-1");
    for (const empty of ["", "  ", "\u0007\u200b\n"]) expect(formatKlavSandboxLabel(empty)).toBe("t3-sandbox");
  });
});

describe("KlavCliProvider proxy sandbox delivery", () => {
  test("passes klav sandbox start a label within 64 characters for a pooled Docker ID", async () => {
    const dir = tempDir("t3-klav-label-");
    try {
      const { bin, argsFile } = writeFakeKlav(dir);
      const provider = new KlavCliProvider({ ...globalKlav, bin });
      const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
      const sandboxId = `remote-vps__${"0123456789abcdef".repeat(4)}`;
      await provider.provisionForSandbox(boat, sandboxId, { profiles: ["github"] });

      const args = readFileSync(argsFile, "utf8").trim().split("\n");
      const label = args[args.indexOf("--label") + 1]!;
      expect(label).toBe(formatKlavSandboxLabel(sandboxId));
      expect(label.length).toBeLessThanOrEqual(64);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("omits --proxy-port by default, auto-includes LLM profiles, writes OpenAI placeholder env, and never puts the package in shell", async () => {
    const dir = tempDir("t3-klav-cli-");
    try {
      const { bin, argsFile } = writeFakeKlav(dir);
      const provider = new KlavCliProvider({ ...globalKlav, bin, anthropicProfile: "cliproxy" });
      const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
      const result = await provider.provisionForSandbox(boat, "vm1", { profiles: ["github"], openaiProfile: "openai" });
      expect(result.agentName).toBe("sb-test");

      const args = readFileSync(argsFile, "utf8").trim().split("\n");
      expect(args).not.toContain("--proxy-port");
      expect(args.filter((x) => x === "cliproxy")).toHaveLength(1);
      expect(args.filter((x) => x === "openai")).toHaveLength(1);
      expect(args).toContain("github");

      const packageUpload = boat.uploads.find((u) => u.remote === "/dev/shm/klav-sandbox.pkg")!;
      expect(packageUpload.content).toBe("ksb1_FAKE_PACKAGE_MATERIAL");
      expect(existsSync(packageUpload.local)).toBe(false);
      const script = boat.scripts.join("\n");
      expect(script).toContain('KLAV_SANDBOX="$(cat /dev/shm/klav-sandbox.pkg)"');
      expect(script).not.toContain("ksb1_FAKE_PACKAGE_MATERIAL");
      expect(script).toContain("export OPENAI_BASE_URL='http://127.0.0.1:8790/openai'");
      expect(script).toContain("export OPENAI_API_KEY='klav-placeholder'");
      expect(script).not.toContain("klav-tailnet-up");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a project without its own klav block starts klav-forward with top-level proxy profiles", async () => {
    const dir = tempDir("t3-klav-cli-");
    try {
      const { bin, argsFile } = writeFakeKlav(dir);
      const cfg = { ...globalKlav, bin, profiles: ["affectui"] };
      const provider = new KlavCliProvider(cfg);
      const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
      const result = await provider.provisionForSandbox(boat, "vm1", effectiveProjectKlav(cfg, undefined)!);
      expect(result).toEqual({ agentName: "sb-test", project: "affectui" });

      const args = readFileSync(argsFile, "utf8").trim().split("\n");
      expect(args.filter((x, i) => args[i - 1] === "--profile")).toEqual(["affectui"]);
      expect(boat.scripts.join("\n")).toContain("klav-forward up --daemon");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a project without its own klav block starts klav sandbox and klav-forward with the top-level LLM profiles", async () => {
    const dir = tempDir("t3-klav-cli-");
    try {
      const { bin, argsFile } = writeFakeKlav(dir);
      const cfg = { ...globalKlav, bin, anthropicProfile: "cliproxy", openaiProfile: "openai" };
      const provider = new KlavCliProvider(cfg);
      const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
      const result = await provider.provisionForSandbox(boat, "vm1", effectiveProjectKlav(cfg, undefined)!);
      expect(result).toEqual({ agentName: "sb-test", project: "cliproxy,openai" });

      const args = readFileSync(argsFile, "utf8").trim().split("\n");
      expect(args.slice(0, 2)).toEqual(["sandbox", "start"]);
      expect(args[args.indexOf("--ttl") + 1]).toBe("8h");
      expect(args.filter((x, i) => args[i - 1] === "--profile")).toEqual(["cliproxy", "openai"]);
      const script = boat.scripts.join("\n");
      expect(script).toContain("klav-forward up --daemon");
      expect(script).toContain("export OPENAI_BASE_URL='http://127.0.0.1:8790/openai'");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stages klav-sandbox and loopback MCP profiles for T3 settings without ever writing klav mcp", async () => {
    const dir = tempDir("t3-klav-cli-");
    try {
      const { bin } = writeFakeKlav(dir, undefined, {
        sandbox_id: "sb-test",
        setup: [...KLAV_BASE_SETUP, MAPLE_CLAUDE_SETUP, MAPLE_CODEX_SETUP, SANDBOX_CLAUDE_SETUP, SANDBOX_CODEX_SETUP],
      });
      const provider = new KlavCliProvider({ ...globalKlav, bin });
      const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
      await provider.provisionForSandbox(boat, "vm1", { profiles: ["maple"] });

      const script = boat.scripts.join("\n");
      expect(script).toContain("KLAV_T3_MCP_SERVERS=");
      expect(script).toContain(".t3/userdata/settings.json");
      expect(script).toContain('"klav-sandbox":{"command":"klav-forward","args":["mcp"]}');
      expect(script).toContain('"maple":{"url":"http://127.0.0.1:8790/maple/mcp","headers":{"Authorization":"Bearer klav-placeholder"}}');
      expect(script).not.toContain('"command":"klav"');
      expect(script).not.toContain("klav mcp");
      expect(script).not.toContain("ksb1_FAKE_PACKAGE_MATERIAL");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("configures Git HTTPS insteadOf rewrites immediately after klav-forward starts", async () => {
    const dir = tempDir("t3-klav-cli-");
    try {
      const { bin, argsFile } = writeFakeKlav(dir);
      const cfg = { ...globalKlav, bin, gitProfile: "github-git", gitHosts: ["github.com", "gitee.com"] };
      const provider = new KlavCliProvider(cfg);
      const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
      await provider.provisionForSandbox(boat, "vm1", effectiveProjectKlav(cfg, undefined)!);

      const args = readFileSync(argsFile, "utf8").trim().split("\n");
      expect(args.filter((x, i) => args[i - 1] === "--profile")).toEqual(["github-git"]);
      const script = boat.scripts.join("\n");
      const cleanup = buildKlavGitInsteadOfCleanupScript();
      const first = 'git config --global --add url."http://127.0.0.1:8790/github-git/".insteadOf "https://github.com/"';
      const second = 'git config --global --add url."http://127.0.0.1:8790/github-git/".insteadOf "https://gitee.com/"';
      expect(script).toContain(cleanup);
      expect(script).toContain(first);
      expect(script).toContain(second);
      expect(script.indexOf("klav-forward up --daemon")).toBeLessThan(script.indexOf(cleanup));
      expect(script.indexOf(cleanup)).toBeLessThan(script.indexOf(first));
      expect(script.indexOf(first)).toBeLessThan(script.indexOf(second));
      expect(script.indexOf(second)).toBeLessThan(script.indexOf('eval "$(klav-forward env)"'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("re-provisioning the same VM with multiple gitHosts cleans stale rewrites and succeeds", async () => {
    const dir = tempDir("t3-klav-git-reprovision-");
    try {
      const { bin } = writeFakeKlav(dir);
      const forwardBin = writeFakeKlavForward(dir);
      const home = join(dir, "home");
      mkdirSync(home);
      const cfg = { ...globalKlav, bin, gitProfile: "github-git", gitHosts: ["github.com", "gitee.com"] };
      const provider = new KlavCliProvider(cfg);
      const boat = new LocalExecutingTransport(home, forwardBin) as LocalExecutingTransport & KlavSandboxTransport;

      await provider.provisionForSandbox(boat, "vm1", effectiveProjectKlav(cfg, undefined)!, home);
      await provider.provisionForSandbox(boat, "vm1", effectiveProjectKlav(cfg, undefined)!, home);

      expect(boat.scripts).toHaveLength(2);
      const key = "url.http://127.0.0.1:8790/github-git/.insteadOf";
      expect(gitOutput(home, ["config", "--global", "--get-all", key]).split("\n")).toEqual(["https://github.com/", "https://gitee.com/"]);
      expect(gitOutput(home, ["ls-remote", "--get-url", "https://github.com/o/r"])).toBe("http://127.0.0.1:8790/github-git/o/r");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("re-provisioning scopes a legacy host rewrite to project and same-profile owners in real Git", async () => {
    const dir = tempDir("t3-klav-git-owner-");
    try {
      const { bin } = writeFakeKlav(dir);
      const home = join(dir, "home");
      const boat = new LocalExecutingTransport(home, writeFakeKlavForward(dir)) as LocalExecutingTransport & KlavSandboxTransport;
      const provider = new KlavCliProvider({ ...globalKlav, bin, gitProfile: "other-git", gitHosts: ["github.com", "gitee.com"] });
      const url = (repo: string) => gitOutput(home, ["ls-remote", "--get-url", `https://github.com/${repo}`]);
      await provider.provisionForSandbox(boat, "vm1", {}, home);
      expect(url("pingdotgg/t3code.git")).toBe("http://127.0.0.1:8790/other-git/pingdotgg/t3code.git");

      await provider.provisionForSandbox(boat, "vm1", { gitProfile: "github-git" }, home, {
        repo: "https://github.com/OmarAlex24/zumith.git",
        githubGitProfiles: { omaralex24: "github-git", PrivateOrg: "github-git", Other: "other-git" },
      });
      for (const repo of ["OmarAlex24/zumith.git", "omaralex24/zumith.git", "PrivateOrg/shared", "privateorg/shared"]) {
        expect(url(repo)).toBe(`http://127.0.0.1:8790/github-git/${repo}`);
      }
      for (const repo of ["pingdotgg/t3code.git", "Other/repo", "OmarAlex24-fork/repo"]) {
        expect(url(repo)).toBe(`https://github.com/${repo}`);
      }
      expect(gitOutput(home, ["ls-remote", "--get-url", "https://gitee.com/o/r"])).toBe("http://127.0.0.1:8790/github-git/o/r");
      const entries = gitOutput(home, ["config", "--global", "--get-regexp", "insteadof"]);
      expect(entries.split("\n")).toHaveLength(5);
      await boat.execOk("vm1", buildKlavGitInsteadOfCleanupScript());
      expect(url("OmarAlex24/zumith.git")).toBe("https://github.com/OmarAlex24/zumith.git");
      expect(gitOutput(home, ["config", "--global", "--get-regexp", "insteadof"])).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Git owner prefixes are host-specific, strictly validated and never contain URL credentials", () => {
    const hosts = ["GitHub.com", "github.com", "git.example.org"];
    const commands = buildKlavGitInsteadOfCommands("team", hosts, {
      repo: "https://git.example.org/My_Org.dev/subgroup/repo.git?token=secret",
      githubGitProfiles: { Acme: "team", other: "other" },
    });
    expect(commands).toEqual([
      'git config --global --add url."http://127.0.0.1:8790/team/Acme/".insteadOf "https://github.com/Acme/"',
      'git config --global --add url."http://127.0.0.1:8790/team/acme/".insteadOf "https://github.com/acme/"',
      'git config --global --add url."http://127.0.0.1:8790/team/My_Org.dev/".insteadOf "https://git.example.org/My_Org.dev/"',
      'git config --global --add url."http://127.0.0.1:8790/team/my_org.dev/".insteadOf "https://git.example.org/my_org.dev/"',
    ]);
    const fallback = buildKlavGitInsteadOfCommands("team");
    for (const owner of [".", "..", "bad owner", "bad%2Fname", "bad'quote", 'bad"quote', "$(id)", "bad;cmd", "bad\ncmd"]) {
      expect(buildKlavGitInsteadOfCommands("team", undefined, {
        repo: `https://github.com/${owner}/app.git`,
        githubGitProfiles: { [owner]: "team", "bad/path": "team" },
      })).toEqual(fallback);
    }
    for (const repo of ["https://user:secret@github.com/org/r", "https://github.com.evil/org/r", "git@github.com:org/r"]) {
      expect(buildKlavGitInsteadOfCommands("team", undefined, { repo })).toEqual(fallback);
    }
  });

  const proxyId = "aaaaaaaa-0000-4000-8000-000000000001";

  test("returns the proxy sandbox id for checkout binding only when the VM forwarder exactly matches it", async () => {
    const dir = tempDir("t3-klav-exact-match-");
    try {
      const { bin } = writeFakeKlav(dir, undefined, { sandbox_id: proxyId, setup: KLAV_BASE_SETUP });
      const forwardBin = writeFakeKlavForward(dir, proxyId);
      const home = join(dir, "home");
      mkdirSync(home);
      const provider = new KlavCliProvider({ ...globalKlav, bin, gitProfile: "github-git" });
      const boat = new LocalExecutingTransport(home, forwardBin) as LocalExecutingTransport & KlavSandboxTransport;

      const result = await provider.provisionForSandbox(boat, "vm1", { profiles: ["github-git"], gitProfile: "github-git" }, home);

      expect(result.agentName).toBe(proxyId);
      expect(result.klavSandboxId).toBe(proxyId);
      const script = boat.scripts.join("\n");
      expect(script).toContain("klav-forward status --json");
      expect(script).not.toContain(proxyId);
      expect(script.indexOf("klav-forward up --daemon")).toBeLessThan(script.indexOf("klav-forward status --json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a forwarder status mismatch is missing proof: provisioning continues without a binding id", async () => {
    const dir = tempDir("t3-klav-exact-mismatch-");
    try {
      const { bin } = writeFakeKlav(dir, undefined, { sandbox_id: proxyId, setup: KLAV_BASE_SETUP });
      const forwardBin = writeFakeKlavForward(dir, "aaaaaaaa-0000-4000-8000-000000000002");
      const home = join(dir, "home");
      mkdirSync(home);
      const provider = new KlavCliProvider({ ...globalKlav, bin });
      const boat = new LocalExecutingTransport(home, forwardBin) as LocalExecutingTransport & KlavSandboxTransport;

      const result = await provider.provisionForSandbox(boat, "vm1", { profiles: ["github"] }, home);

      expect(result.agentName).toBe(proxyId);
      expect(result.klavSandboxId).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("switching or removing gitProfile replaces and removes stale loopback rewrites", async () => {
    const dir = tempDir("t3-klav-git-switch-");
    try {
      const { bin } = writeFakeKlav(dir);
      const forwardBin = writeFakeKlavForward(dir);
      const home = join(dir, "home");
      mkdirSync(home);
      const boat = new LocalExecutingTransport(home, forwardBin) as LocalExecutingTransport & KlavSandboxTransport;
      const provision = async (gitProfile?: string) => {
        const cfg = {
          ...globalKlav,
          bin,
          profiles: ["affectui"],
          gitHosts: ["github.com", "gitee.com"],
          ...(gitProfile ? { gitProfile } : {}),
        };
        const provider = new KlavCliProvider(cfg);
        await provider.provisionForSandbox(boat, "vm1", effectiveProjectKlav(cfg, undefined)!, home);
      };
      const rewrittenUrl = () => gitOutput(home, ["ls-remote", "--get-url", "https://github.com/o/r"]);
      const loopbackEntries = () => gitOutput(home, ["config", "--global", "--get-regexp", "^url[.]http://127[.]0[.]0[.]1:8790/"]);

      await provision("github-git");
      expect(rewrittenUrl()).toBe("http://127.0.0.1:8790/github-git/o/r");

      await provision("github-git2");
      expect(rewrittenUrl()).toBe("http://127.0.0.1:8790/github-git2/o/r");
      expect(loopbackEntries()).not.toContain("github-git/");
      expect(loopbackEntries()).toContain("github-git2/");

      await provision(undefined);
      expect(rewrittenUrl()).toBe("https://github.com/o/r");
      expect(loopbackEntries()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exclusiveProfiles starts a least-privilege sandbox without global LLM or MCP profiles", async () => {
    const dir = tempDir("t3-klav-cli-");
    try {
      const { bin, argsFile } = writeFakeKlav(dir);
      const cfg = {
        ...globalKlav,
        bin,
        profiles: ["northflank", "affectui"],
        anthropicProfile: "cliproxy",
        openaiProfile: "openai",
        gitProfile: "github-git",
      };
      const provider = new KlavCliProvider(cfg);
      const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
      await provider.provisionForSandbox(
        boat,
        "bake-vm",
        { profiles: ["github-git"], gitProfile: "github-git" },
        undefined,
        { exclusiveProfiles: ["github-git"], repo: "https://github.com/Org/app.git" },
      );

      const args = readFileSync(argsFile, "utf8").trim().split("\n");
      expect(args.filter((x, i) => args[i - 1] === "--profile")).toEqual(["github-git"]);
      const script = boat.scripts.join("\n");
      expect(script).toContain('url."http://127.0.0.1:8790/github-git/Org/".insteadOf "https://github.com/Org/"');
      expect(script).not.toContain('insteadOf "https://github.com/"');
      expect(script).not.toContain("OPENAI_BASE_URL");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the bake cleanup removes every 127.0.0.1:8790 Git insteadOf entry from a real gitconfig", () => {
    const home = tempDir("t3-klav-git-cleanup-");
    try {
      const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", PATH: `${writeFakeKlavForward(home)}:${process.env.PATH}` };
      for (const command of buildKlavGitInsteadOfCommands("github-git", ["github.com", "gitee.com"], { repo: "https://github.com/Org/app.git" })) {
        const seeded = Bun.spawnSync(["bash", "-c", command], { env });
        expect(seeded.exitCode).toBe(0);
      }
      const other = Bun.spawnSync(["git", "config", "--global", 'url."http://127.0.0.1:9999/other/".insteadOf', "https://example.com/"], { env });
      expect(other.exitCode).toBe(0);
      const cleanup = Bun.spawnSync(["bash", "-c", buildKlavGitProxyCleanupScript()], { env });
      expect(cleanup.exitCode).toBe(0);

      const entries = Bun.spawnSync(["git", "config", "--global", "--get-regexp", "insteadof"], { env }).stdout.toString();
      expect(entries).not.toContain("127.0.0.1:8790");
      expect(entries).toContain("127.0.0.1:9999");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("passes an explicitly configured self-hosted --proxy-port for backwards compatibility", async () => {
    const dir = tempDir("t3-klav-cli-");
    try {
      const { bin, argsFile } = writeFakeKlav(dir);
      const provider = new KlavCliProvider({ ...globalKlav, bin, proxyPort: 18790 });
      const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
      await provider.provisionForSandbox(boat, "vm1", { profiles: ["github"] });
      const args = readFileSync(argsFile, "utf8").trim().split("\n");
      const idx = args.indexOf("--proxy-port");
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(args[idx + 1]).toBe("18790");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("structured CLI failures reject without leaking package material", async () => {
    const dir = tempDir("t3-klav-cli-");
    try {
      const failure = JSON.stringify({ error: "klav_agents_paused", message: "agents are paused; package ksb1_FAKE_PACKAGE_MATERIAL", next: "resume agents in Klav" });
      const { bin } = writeFakeKlav(dir, failure);
      const provider = new KlavCliProvider({ ...globalKlav, bin });
      const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
      await expect(provider.provisionForSandbox(boat, "vm1", { profiles: ["github"] })).rejects.toThrow(/klav_agents_paused/);
      try {
        await provider.provisionForSandbox(boat, "vm1", { profiles: ["github"] });
      } catch (err) {
        expect((err as Error).message).toContain("resume agents in Klav");
        expect((err as Error).message).not.toContain("ksb1_FAKE_PACKAGE_MATERIAL");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("klav-forward on VMs without a baked snapshot", () => {
  const FORWARDER = "#!/bin/sh\n[ \"$1\" = env ] && echo \"export KLAV_FORWARD_URL='http://127.0.0.1:8790'\"\nexit 0\n";
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  /**
   * Runs the provisioning script for real, with the VM's `/usr/local` under `dir` and `id`, `sudo`, `install` and
   * `curl` replaced: each logs its call, and `install` copies without changing the owner.
   */
  function fakeVm(dir: string, opts: { uid?: number; sudoNeedsTty?: boolean; served?: string; preinstalled?: boolean } = {}) {
    const vm = join(dir, "vm");
    const shims = join(dir, "shims");
    const log = join(dir, "log");
    for (const path of [join(vm, "shm"), join(vm, "local/bin"), join(vm, "home"), shims]) mkdirSync(path, { recursive: true });
    writeFileSync(log, "");
    writeFileSync(join(dir, "served"), opts.served ?? "");
    const shim = (name: string, body: string) => writeFileSync(join(shims, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    shim("id", `echo ${opts.uid ?? 1000}`);
    shim("sudo", `echo "sudo $1" >> ${log}\nif [ "$1" = -n ]; then ${opts.sudoNeedsTty ? "exit 1" : "shift"}; fi\nexec "$@"`);
    shim("install", `echo "install $*" >> ${log}\nsrc="\${@: -2:1}"; dest="\${@: -1}"\nmkdir -p "$(dirname "$dest")" && cp "$src" "$dest" && chmod 755 "$dest"`);
    shim("curl", `echo "curl $*" >> ${log}\nwhile [ "$1" != -o ]; do shift; done\ncp ${join(dir, "served")} "$2"`);
    // This machine may have its own klav-forward next to these
    for (const tool of ["node", "git", "sha256sum"]) writeFileSync(join(shims, tool), `#!/bin/sh\nexec ${Bun.which(tool)} "$@"\n`, { mode: 0o755 });
    if (opts.preinstalled) writeFileSync(join(vm, "local/bin/klav-forward"), FORWARDER, { mode: 0o755 });

    const uploads: string[] = [];
    const scripts: string[] = [];
    const timeouts: Array<number | undefined> = [];
    const boat = {
      async upload(_id: string, localPath: string, remotePath: string) {
        uploads.push(remotePath);
        copyFileSync(localPath, remotePath.replace("/dev/shm/", `${vm}/shm/`));
      },
      async execOk(_id: string, script: string, timeoutSecs?: number) {
        scripts.push(script);
        timeouts.push(timeoutSecs);
        const local = script.replaceAll("/dev/shm/", `${vm}/shm/`).replaceAll("/usr/local/", `${vm}/local/`);
        const proc = Bun.spawnSync(["bash", "-c", local], {
          env: { HOME: join(vm, "home"), PATH: `${shims}:${vm}/local/bin:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: "1" },
        });
        if (proc.exitCode !== 0) throw new Error(`exit ${proc.exitCode}: ${proc.stderr}`);
        return proc.stdout.toString();
      },
    };
    const installed = (path: string) => (existsSync(join(vm, "local", path)) ? readFileSync(join(vm, "local", path), "utf8") : null);
    const leftovers = () => uploads.concat(scripts.join("\n").match(/\/tmp\/klav-[a-z-]+[0-9a-f-]{36}/g) ?? []).filter((path) => path.startsWith("/tmp/") && existsSync(path));
    return { boat: boat as KlavSandboxTransport, home: join(vm, "home"), uploads, scripts, timeouts, installed, leftovers, log: () => readFileSync(log, "utf8") };
  }

  async function withDir(run: (dir: string, bin: string, binary: string) => Promise<void>) {
    const dir = tempDir("t3-klav-cold-");
    try {
      const binary = join(dir, "klav-forward-linux");
      writeFileSync(binary, FORWARDER);
      await run(dir, writeFakeKlav(dir).bin, binary);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const project: ProjectKlavConfig = { profiles: ["github"] };

  test("uploads and installs the missing binary before using it, then removes the upload", () =>
    withDir(async (dir, bin, forwardBinaryPath) => {
      const vm = fakeVm(dir);
      const provider = new KlavCliProvider({ ...globalKlav, bin, forwardBinaryPath, tailnetUpScriptPath: forwardBinaryPath });
      const result = await provider.provisionForSandbox(vm.boat, "vm1", project, vm.home, { ensureForwarder: true });

      expect(result.agentName).toBe("sb-test");
      expect(vm.installed("bin/klav-forward")).toBe(FORWARDER);
      expect(vm.log()).toMatch(/^sudo -n\ninstall -D -m 0755 -o root -g root \/tmp\/klav-forward-[0-9a-f-]{36} \S+\/local\/bin\/klav-forward\n$/);
      // Without tailscaleOauthFile nothing runs klav-tailnet-up, so it stays home
      expect(vm.uploads).toEqual([expect.stringMatching(/^\/tmp\/klav-forward-[0-9a-f-]{36}$/), "/dev/shm/klav-sandbox.pkg"]);
      expect(vm.scripts[0].indexOf("klav_install /tmp/")).toBeLessThan(vm.scripts[0].indexOf("klav-forward down"));
      expect(vm.leftovers()).toEqual([]);
      expect(vm.timeouts).toEqual([90]);
    }));

  test("root installs directly, and sudo -n falls back to plain sudo", () =>
    withDir(async (dir, bin, forwardBinaryPath) => {
      const provider = new KlavCliProvider({ ...globalKlav, bin, forwardBinaryPath });
      const root = fakeVm(join(dir, "root"), { uid: 0 });
      await provider.provisionForSandbox(root.boat, "vm1", project, root.home, { ensureForwarder: true });
      expect(root.log()).not.toContain("sudo");
      expect(root.installed("bin/klav-forward")).toBe(FORWARDER);

      const user = fakeVm(join(dir, "user"), { sudoNeedsTty: true });
      await provider.provisionForSandbox(user.boat, "vm1", project, user.home, { ensureForwarder: true });
      expect(user.log()).toMatch(/^sudo -n\nsudo install\ninstall /);
      expect(user.installed("bin/klav-forward")).toBe(FORWARDER);
    }));

  test("a VM that already has klav-forward keeps it, and the upload is still removed", () =>
    withDir(async (dir, bin, forwardBinaryPath) => {
      writeFileSync(forwardBinaryPath, "#!/bin/sh\necho newer\n");
      const vm = fakeVm(dir, { preinstalled: true });
      await new KlavCliProvider({ ...globalKlav, bin, forwardBinaryPath }).provisionForSandbox(vm.boat, "vm1", project, vm.home, { ensureForwarder: true });
      expect(vm.log()).toBe("");
      expect(vm.installed("bin/klav-forward")).toBe(FORWARDER);
      expect(vm.leftovers()).toEqual([]);
    }));

  test("without a local binary, downloads the configured one, and installs it only if its SHA-256 matches", () =>
    withDir(async (dir, bin) => {
      const forwarderUrl = "https://example.com/klav-forward";
      const provider = new KlavCliProvider({
        ...globalKlav,
        bin,
        forwardBinaryPath: join(dir, "gone"),
        forwarderUrl,
        forwarderSha256: sha(FORWARDER).toUpperCase(),
      });
      const good = fakeVm(join(dir, "good"), { served: FORWARDER });
      await provider.provisionForSandbox(good.boat, "vm1", project, good.home, { ensureForwarder: true });
      expect(good.log()).toContain(`${forwarderUrl}\n`);
      expect(good.installed("bin/klav-forward")).toBe(FORWARDER);
      expect(good.uploads).toEqual(["/dev/shm/klav-sandbox.pkg"]);
      expect(good.leftovers()).toEqual([]);
      expect(good.timeouts).toEqual([330]);

      const tampered = fakeVm(join(dir, "tampered"), { served: `${FORWARDER}# tampered` });
      await expect(provider.provisionForSandbox(tampered.boat, "vm1", project, tampered.home, { ensureForwarder: true })).rejects.toThrow(
        /SHA-256 mismatch/,
      );
      expect(tampered.installed("bin/klav-forward")).toBeNull();
      expect(tampered.leftovers()).toEqual([]);

      const present = fakeVm(join(dir, "present"), { preinstalled: true });
      await provider.provisionForSandbox(present.boat, "vm1", project, present.home, { ensureForwarder: true });
      expect(present.log()).toBe("");
    }));

  test("with nothing to install it from, the error names the settings", () =>
    withDir(async (dir, bin) => {
      const vm = fakeVm(dir);
      await expect(
        new KlavCliProvider({ ...globalKlav, bin }).provisionForSandbox(vm.boat, "vm1", project, vm.home, { ensureForwarder: true }),
      ).rejects.toThrow(/configure klav\.forwardBinaryPath or klav\.forwarderUrl \+ klav\.forwarderSha256/);
    }));

  test("with Tailscale, klav-tailnet-up is installed before it runs", () =>
    withDir(async (dir, bin, forwardBinaryPath) => {
      const tailnetUpScriptPath = join(dir, "tailnet-up");
      writeFileSync(tailnetUpScriptPath, "#!/bin/sh\ncat >/dev/null\n");
      const vm = fakeVm(dir);
      const provider = new KlavCliProvider({ ...globalKlav, bin, forwardBinaryPath, tailnetUpScriptPath, tailscaleOauthFile: join(dir, "oauth") });
      Object.assign(provider, { mintTailscaleSandboxKey: async () => "test-key" });
      await provider.provisionForSandbox(vm.boat, "vm1", project, vm.home, { ensureForwarder: true });
      expect(vm.installed("sbin/klav-tailnet-up")).toBe(readFileSync(tailnetUpScriptPath, "utf8"));
      expect(vm.leftovers()).toEqual([]);

      const installs = () => vm.log().split("\n").filter((line) => line.startsWith("install ")).length;
      expect(installs()).toBe(2);
      await provider.provisionForSandbox(vm.boat, "vm1", project, vm.home, { ensureForwarder: true });
      expect(installs()).toBe(2);
    }));

  test("a snapshot boot uploads and runs nothing extra", () =>
    withDir(async (dir, bin, forwardBinaryPath) => {
      const configured = { ...globalKlav, bin, forwardBinaryPath, forwarderUrl: "https://example.com/klav-forward", forwarderSha256: sha("x") };
      for (const opts of [undefined, { ensureForwarder: false }]) {
        const boat = new RecordingTransport() as RecordingTransport & KlavSandboxTransport;
        await new KlavCliProvider(configured).provisionForSandbox(boat, "vm1", project, undefined, opts);
        expect(boat.uploads.map((u) => u.remote)).toEqual(["/dev/shm/klav-sandbox.pkg"]);
        expect(boat.scripts[0]).toStartWith(
          "set -euo pipefail\ntrap 'rm -f /dev/shm/klav-sandbox.pkg /dev/shm/klav-tailnet.key' EXIT\nchmod 600 /dev/shm/klav-sandbox.pkg\n",
        );
        expect(boat.scripts[0]).not.toMatch(/klav_install|\/tmp\//);
      }
    }));
});

describe("klav.cliBindings", () => {
  const url = (profile: string) => `http://127.0.0.1:8790/${profile}`;

  function load(globalYaml: string, projectYaml = "") {
    const dir = tempDir("t3-klav-bindings-");
    try {
      return loadConfig(writeConfig(dir, `${baseKlav}${globalYaml}`, projectYaml));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const binding = (fields: string) => `  cliBindings:\n    my-cli: ${fields}\n`;

  /** Provisions for real: fake klav on the host, the generated script run by bash, `clis` installed in the VM. */
  async function provision(
    cfg: Partial<KlavGlobalConfig>,
    opts: { clis?: Record<string, string>; project?: ProjectKlavConfig; exclusiveProfiles?: string[] } = {},
  ) {
    const dir = tempDir("t3-klav-bindings-");
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
    try {
      const { bin, argsFile } = writeFakeKlav(dir);
      const forwardBin = writeFakeKlavForward(dir);
      const home = join(dir, "home");
      mkdirSync(home);
      for (const [name, body] of Object.entries(opts.clis ?? {})) {
        writeFileSync(join(forwardBin, name), `#!/bin/bash\n${body}\n`);
        chmodSync(join(forwardBin, name), 0o755);
      }
      const full = { ...globalKlav, bin, ...cfg };
      const boat = new LocalExecutingTransport(home, forwardBin) as LocalExecutingTransport & KlavSandboxTransport;
      const error = await new KlavCliProvider(full)
        .provisionForSandbox(boat, "vm1", opts.project ?? effectiveProjectKlav(full, undefined)!, home, { exclusiveProfiles: opts.exclusiveProfiles })
        .then(() => null, (err: Error) => err);
      const args = readFileSync(argsFile, "utf8").trim().split("\n");
      const read = (path: string) => (existsSync(join(home, path)) ? readFileSync(join(home, path), "utf8") : "");
      // Both readers of the variables: a login shell and the supervisor loop sourcing the systemd file.
      const sourced = (file: string, name: string) =>
        Bun.spawnSync(["bash", "-c", `set -a; . "$1"; printenv "$2"`, "_", join(home, ".klav-forward", file), name]).stdout.toString().replace(/\n$/, "");
      const vars = (name: string) => [sourced("env.sh", name), sourced("env.systemd", name)];
      return {
        error, warnings,
        files: Object.fromEntries(["login", "seen", "last", "limit", ".klav-forward/env.sh"].map((path) => [path, read(path)])),
        stopped: args[1] === "stop",
        profiles: args.filter((_, i) => args[i - 1] === "--profile"),
        script: boat.scripts.join("\n"),
        envSystemd: read(".klav-forward/env.systemd"),
        values: Object.fromEntries(
          ["KLAV_NORTHFLANK_URL", "INFISICAL_API_URL", "INFISICAL_TOKEN", "MY_URL", "MY_TOKEN", "MY_TEXT"].map((name) => [name, vars(name)]),
        ),
      };
    } finally {
      console.warn = warn;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("parses presets and custom bindings; the binding name is the default profile", () => {
    const cfg = load(`  cliBindings:
    northflank:
      preset: northflank
    infisical:
      preset: infisical
      profile: infisical-eu
    my-cli:
      profile: my-service
      whenBin: my-cli
      env:
        MY_URL: "{{url}}"
      initCmd: 'my-cli config set-url "$KLAV_PROFILE_URL"'
      optional: false
`);
    const routing = resolveKlavRouting(cfg.klav, undefined);
    expect(routing.profiles).toEqual(["northflank", "infisical-eu", "my-service"]);
    expect(routing.cliBindings).toMatchObject([
      { name: "northflank", profile: "northflank", whenBin: "northflank", env: { KLAV_NORTHFLANK_URL: "{{url}}" }, optional: true },
      { name: "infisical", profile: "infisical-eu", env: { INFISICAL_API_URL: "{{url}}", INFISICAL_TOKEN: "{{placeholder}}" }, optional: true },
      { name: "my-cli", profile: "my-service", whenBin: "my-cli", initCmd: 'my-cli config set-url "$KLAV_PROFILE_URL"', optional: false },
    ]);
  });

  test("rejects invalid bindings, globally and per project", () => {
    for (const [fields, message] of [
      ["{ env: { 1BAD: x } }", /invalid variable name/],
      ['{ env: { "A;id": x } }', /invalid variable name/],
      ["{ env: { PATH: /opt/bin } }", /env\.PATH" is not allowed/],
      ["{ env: { PORT: 8080 } }", /env\.PORT" must be a string/],
      ['{ env: { A: "x\\ny" } }', /newlines or control characters/],
      ["{ env: [A] }", /env" must be a map/],
      ['{ whenBin: "my-cli; id" }', /whenBin" must be a bare binary name/],
      ["{ whenBin: /usr/bin/my-cli }", /whenBin" must be a bare binary name/],
      ["{ profile: My_Service }", /profile" must be a valid Klav profile name/],
      ["{ preset: unknown }", /preset" must be one of: northflank, infisical/],
      ["{ preset: constructor }", /preset" must be one of/],
      ['{ enabled: "no" }', /enabled" must be true or false/],
      ["{ initCmd: '' }", /initCmd/],
      ["{ token: abc }", /token" is not a known setting/],
      ["true", /must be an object/],
    ] as [string, RegExp][]) {
      expect(() => load(binding(fields))).toThrow(message);
      expect(() => load("", `    klav:\n      cliBindings:\n        my-cli: ${fields}\n`)).toThrow(/projects\.app\.klav\.cliBindings\.my-cli/);
    }
    expect(() => load("  cliBindings:\n    My_Cli: { preset: northflank }\n")).toThrow(/valid Klav profile name/);
    expect(() => load("  cliBindings: [northflank]\n")).toThrow(/must be a map keyed by binding name/);
  });

  test("requires proxy mode", () => {
    expect(() => parseKlavCliBindings({ northflank: { preset: "northflank" } }, "klav.cliBindings", "agent")).toThrow(/requires klav\.mode: "proxy"/);
  });

  test("a project overrides a global binding field by field, adds its own and disables others", () => {
    const cfg = load(
      `  profiles: [my-service]
  cliBindings:
    northflank: { preset: northflank }
    infisical: { preset: infisical }
    my-cli: { profile: my-service, env: { A: global, B: global } }
`,
      `    klav:
      cliBindings:
        northflank: { enabled: false }
        my-cli: { env: { B: project } }
        extra: { enabled: true, profile: infisical }
`,
    );
    const routing = resolveKlavRouting(cfg.klav, cfg.projects.app?.klav);
    expect(routing.cliBindings).toEqual([
      { name: "infisical", profile: "infisical", env: { INFISICAL_API_URL: "{{url}}", INFISICAL_TOKEN: "{{placeholder}}" }, optional: true },
      { name: "my-cli", profile: "my-service", env: { A: "global", B: "project" }, optional: true },
      { name: "extra", profile: "infisical", env: {}, optional: true },
    ]);
    expect(routing.profiles).toEqual(["my-service", "infisical"]);
    // The global binding is untouched, and a project can turn a disabled one on
    expect(cfg.klav?.cliBindings?.["my-cli"]?.env).toEqual({ A: "global", B: "global" });
    const offByDefault = { cliBindings: { northflank: { preset: "northflank" as const, enabled: false } } };
    expect(resolveKlavRouting(offByDefault, {})).toEqual({ profiles: [] });
    expect(resolveKlavRouting(offByDefault, { cliBindings: { northflank: { enabled: true } } }).profiles).toEqual(["northflank"]);
  });

  test("an enabled global binding alone gives projects without a klav block a sandbox", () => {
    expect(effectiveProjectKlav({ mode: "proxy", cliBindings: { infisical: { preset: "infisical" } } }, {})).toEqual({});
    expect(effectiveProjectKlav({ mode: "proxy", cliBindings: { infisical: { preset: "infisical", enabled: false } } }, {})).toBeNull();
  });

  test("the projects API accepts and validates bindings", () => {
    const proxy = { mode: "proxy" as const };
    const input = { repo: "o/r", klavCliBindings: { northflank: { enabled: false } } };
    expect(buildAutoProjectConfig(input, proxy).project.klav).toEqual({ cliBindings: { northflank: { enabled: false } } });
    expect(() => buildAutoProjectConfig(input)).toThrow(/requires klav\.mode: "proxy"/);
    expect(() => buildAutoProjectConfig({ repo: "o/r", klavCliBindings: { a: { env: { "B-C": "x" } } } }, proxy)).toThrow(/invalid variable name/);
    expect(buildAutoProjectConfig({ repo: "o/r", klavCliBindings: {} }, proxy).project.klav).toBeUndefined();
  });

  test("omitting cliBindings changes neither the config, the routing nor the provisioning script", async () => {
    for (const yaml of ["", "  cliBindings:\n", "  cliBindings: {}\n"]) {
      const cfg = load(yaml, `    klav:\n      profiles: [github]\n${yaml.replace(/^ {2}/, "      ")}`);
      expect(cfg.klav).not.toHaveProperty("cliBindings");
      expect(cfg.projects.app?.klav).toEqual({ profiles: ["github"] });
      expect(resolveKlavRouting(cfg.klav, cfg.projects.app?.klav)).toEqual({ profiles: ["github"] });
    }
    const r = await provision({ profiles: ["github"], openaiProfile: "openai" });
    expect(r.error).toBeNull();
    expect(r.script).not.toContain("klav_cli");
    expect(r.script.trimEnd().split("\n").at(-1)).toContain("/.bashrc");
    expect(r.files[".klav-forward/env.sh"]).toBe(
      "export KLAV_FORWARD_URL='http://127.0.0.1:8790'\nexport OPENAI_BASE_URL='http://127.0.0.1:8790/openai'\nexport OPENAI_API_KEY='klav-placeholder'\n",
    );
  });

  test("presets log the CLI in, export the variables for shells and systemd, and add each profile once", async () => {
    const r = await provision(
      { profiles: ["northflank"], cliBindings: { northflank: { preset: "northflank" }, infisical: { preset: "infisical" } } },
      { clis: { northflank: `printf '%s\\n' "$@" > "$HOME/login"` } },
    );
    expect(r.error).toBeNull();
    expect(r.warnings).toEqual([]);
    expect(r.profiles).toEqual(["northflank", "infisical"]);
    expect(r.files["login"]!.trim().split("\n")).toEqual(
      ["login", "--name", "klav", "--host", url("northflank"), "--token", "klav-placeholder", "--override"],
    );
    expect(r.values.KLAV_NORTHFLANK_URL).toEqual([url("northflank"), url("northflank")]);
    expect(r.values.INFISICAL_API_URL).toEqual([url("infisical"), url("infisical")]);
    expect(r.values.INFISICAL_TOKEN).toEqual(["klav-placeholder", "klav-placeholder"]);
  });

  test("custom values survive quoting in both files and reach initCmd, which never sees the sandbox package", async () => {
    const text = `it's "$HOME" \`id\` \\ {{url}}/x #1`;
    const expected = text.replace("{{url}}", url("my-service"));
    const r = await provision({
      cliBindings: {
        "my-cli": {
          profile: "my-service",
          env: { MY_TEXT: text, MY_TOKEN: "{{placeholder}}" },
          initCmd: `printf '%s|' "$KLAV_PROFILE_URL" "$KLAV_PLACEHOLDER" "$MY_TEXT" "\${KLAV_SANDBOX-unset}" > "$HOME/seen"`,
        },
      },
    });
    expect(r.error).toBeNull();
    expect(r.values.MY_TEXT).toEqual([expected, expected]);
    expect(r.values.MY_TOKEN).toEqual(["klav-placeholder", "klav-placeholder"]);
    expect(r.envSystemd).toContain(`MY_TEXT="it's \\"\\$HOME\\" \\\`id\\\` \\\\ ${url("my-service")}/x #1"\n`);
    expect(r.files["seen"]).toBe(`${url("my-service")}|klav-placeholder|${expected}|unset|`);
  });

  test("an optional binding that cannot run warns, and the boot and the next binding continue", async () => {
    const r = await provision(
      {
        cliBindings: {
          missing: { whenBin: "t3-no-such-cli", initCmd: 'touch "$HOME/ran"', env: { MY_URL: "{{url}}" } },
          northflank: { preset: "northflank" },
          broken: { initCmd: "echo noise; exit 7" },
          last: { initCmd: 'touch "$HOME/last"; echo ok > "$HOME/last"' },
        },
      },
      // The real CLI reports a refused login with exit 0
      { clis: { northflank: "echo 'Failed: Failed to login with the provided token'" } },
    );
    expect(r.error).toBeNull();
    expect(r.files["last"]).toBe("ok\n");
    expect(r.values.MY_URL).toEqual([url("missing"), url("missing")]);
    expect(r.warnings).toEqual([
      "[klav-proxy] CLI binding for Boat vm1: missing: t3-no-such-cli is not installed (add it to boat.baseBakeCmd and re-bake)",
      "[klav-proxy] CLI binding for Boat vm1: northflank: initCmd failed (exit 1)",
      "[klav-proxy] CLI binding for Boat vm1: broken: initCmd failed (exit 7)",
    ]);
  });

  test("a required binding that cannot run fails the boot with its reason and stops the Klav sandbox", async () => {
    const missing = await provision({ cliBindings: { a: { whenBin: "t3-no-such-cli", optional: false } } });
    expect(missing.error?.message).toContain("klav.cliBindings.a: t3-no-such-cli is not installed");
    expect(missing.stopped).toBe(true);
    const failed = await provision({ cliBindings: { b: { initCmd: "echo bad host; exit 7", optional: false } } });
    expect(failed.error?.message).toContain("bad host");
    expect(failed.error?.message).toContain("klav.cliBindings.b: initCmd failed (exit 7)");
    expect(failed.stopped).toBe(true);
  });

  test("initCmd gets no stdin and a time limit", async () => {
    const r = await provision(
      { cliBindings: { prompts: { initCmd: "read -r answer" } } },
      { clis: { timeout: `echo "$*" > "$HOME/limit"; shift 3; exec "$@"` } },
    );
    expect(r.error).toBeNull();
    expect(r.files["limit"]).toStartWith("-k 5 20 bash -c");
    expect(r.warnings).toEqual(["[klav-proxy] CLI binding for Boat vm1: prompts: initCmd failed (exit 1)"]);
    const [hung] = resolveKlavRouting({ cliBindings: { slow: { initCmd: "x" } } }, {}).cliBindings!;
    expect(klavCliBindingWarnings([hung!], "t3-klav-cli-binding-warning slow exit-124\n")).toEqual(["slow: initCmd timed out"]);
  });

  test("a bake's Git-only sandbox ignores bindings", async () => {
    const r = await provision(
      { gitProfile: "github-git", cliBindings: { northflank: { preset: "northflank" } } },
      { project: { gitProfile: "github-git" }, exclusiveProfiles: ["github-git"] },
    );
    expect(r.error).toBeNull();
    expect(r.profiles).toEqual(["github-git"]);
    expect(r.script).not.toContain("northflank");
  });
});

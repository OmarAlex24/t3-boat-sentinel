import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_CI_CACHE_HOOK_PATH,
  DEFAULT_CI_CACHE_REF,
  deriveCiCacheKeyEnv,
  formatCiCacheBootEnv,
  loadConfig,
  resolveBaseBakeCiCacheRef,
  resolveEnvironmentConfigs,
  resolveProjectCiCache,
  type CiCacheConfig,
  type CiCacheGlobalConfig,
  type SentinelConfig,
} from "./config.ts";
import { LifecycleManager } from "./lifecycle.ts";
import type { ExecResult, LegacyBoatClient, SandboxInfo } from "./providers/types.ts";
import { PREPARE_TMPFS_STAGE_SCRIPT } from "./provision-bundle.ts";
import { StateStore } from "./state.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeConfig(projectExtra = "", topExtra = ""): string {
  const dir = tempDir("t3-bash-env-config-");
  const path = join(dir, "sentinel.yaml");
  writeFileSync(
    path,
    `domain: example.com\ncontrolSecret: s\nstateDir: ${dir}\n${topExtra}slots: [{ name: boat-1 }]\nprojects:\n  app:\n    snapshot: env-app\n    workdir: /home/user/app\n${projectExtra}`,
  );
  return path;
}

describe("project bashEnv config", () => {
  test("accepts an absolute systemd-safe path and leaves an absent value undefined", () => {
    const hook = "/home/user/.ci-cache/ci-cache-hook.sh";
    const configured = loadConfig(writeConfig(`    bashEnv: ${JSON.stringify(hook)}\n`));
    expect(configured.projects.app!.bashEnv).toBe(hook);

    const punctuation = loadConfig(writeConfig(`    bashEnv: ${JSON.stringify("/opt/ci-cache/hook@v1:beta,+x.sh")}\n`));
    expect(punctuation.projects.app!.bashEnv).toBe("/opt/ci-cache/hook@v1:beta,+x.sh");

    const absent = loadConfig(writeConfig());
    expect(absent.projects.app!.bashEnv).toBeUndefined();
  });

  test("rejects relative, empty, whitespace, control, systemd-unsafe, expansion, and non-string values", () => {
    const invalidStrings = [
      "relative/hook.sh",
      "",
      "/has space/hook.sh",
      "/leading space",
      "/trailing ",
      "/line\nbreak",
      "/with\ttab",
      "/with$dollar",
      "/with%specifier",
      "/with'quote",
      '/with"quote',
      "/with\\backslash",
      "/with=equals",
    ];
    for (const value of invalidStrings) {
      expect(() => loadConfig(writeConfig(`    bashEnv: ${JSON.stringify(value)}\n`))).toThrow(
        'Project "app": `bashEnv` must be an absolute path safe for a systemd Environment= line',
      );
    }
    for (const yaml of ["42", "true", "null"]) {
      expect(() => loadConfig(writeConfig(`    bashEnv: ${yaml}\n`))).toThrow(
        'Project "app": `bashEnv` must be an absolute path safe for a systemd Environment= line',
      );
    }
  });
});

describe("project ciCache config", () => {
  test("resolves the default hook for ciCache: true", () => {
    const configured = loadConfig(writeConfig("    ciCache: true\n"));
    expect(configured.projects.app!.ciCache).toBe(true);
    expect(configured.projects.app!.bashEnv).toBe(DEFAULT_CI_CACHE_HOOK_PATH);
  });

  test("resolves a custom hookPath only when the object enables ciCache", () => {
    const hook = "/opt/ci-cache/hook.sh";
    const enabled = loadConfig(writeConfig(`    ciCache:\n      enabled: true\n      hookPath: ${JSON.stringify(hook)}\n`));
    expect(enabled.projects.app!.bashEnv).toBe(hook);

    const missingEnabled = loadConfig(writeConfig(`    ciCache:\n      hookPath: ${JSON.stringify(hook)}\n`));
    expect(missingEnabled.projects.app!.bashEnv).toBeUndefined();
    const disabled = loadConfig(writeConfig(`    ciCache:\n      enabled: false\n      hookPath: ${JSON.stringify(hook)}\n`));
    expect(disabled.projects.app!.bashEnv).toBeUndefined();
    expect(loadConfig(writeConfig("    ciCache: false\n")).projects.app!.bashEnv).toBeUndefined();
  });

  test("an explicit bashEnv takes precedence over ciCache", () => {
    const explicit = "/opt/custom/bash-env.sh";
    const configured = loadConfig(
      writeConfig(`    ciCache:\n      enabled: true\n      hookPath: /opt/ci-cache/hook.sh\n    bashEnv: ${JSON.stringify(explicit)}\n`),
    );
    expect(configured.projects.app!.bashEnv).toBe(explicit);
  });

  test("validates hookPath with the bashEnv safety rules", () => {
    for (const value of ["relative/hook.sh", "", "/has space/hook.sh", "/with$dollar", "/with%specifier", "/with'quote", '/with"quote', "/with\\backslash", "/with=equals"]) {
      expect(() => loadConfig(writeConfig(`    ciCache:\n      enabled: true\n      hookPath: ${JSON.stringify(value)}\n`))).toThrow(
        'Project "app": `ciCache.hookPath` must be an absolute path safe for a systemd Environment= line',
      );
    }
  });

  test("rejects non-boolean ciCache values and non-boolean enabled", () => {
    for (const yaml of ["42", '"yes"', "null", "[true]"]) {
      expect(() => loadConfig(writeConfig(`    ciCache: ${yaml}\n`))).toThrow(
        'Project "app": `ciCache` must be true, false, or an object',
      );
    }
    expect(() => loadConfig(writeConfig("    ciCache:\n      enabled: yes\n"))).toThrow(
      'Project "app": `ciCache.enabled` must be true or false',
    );
  });

  test("parses top-level and per-project ciCache settings and allows both standalone and klav secretsMode", () => {
    const dir = tempDir("t3-ci-cache-keys-");
    const keysPath = join(dir, "keys.env");
    const standalone = loadConfig(
      writeConfig(
        `    repo: https://github.com/OmarAlex24/horizon-stack.git\n    ciCache:\n      enabled: true\n      url: https://proj.example.workers.dev/\n      label: instabox\n      keyEnv: CI_CACHE_SANDBOX_KEY_CUSTOM\n      ref: abc1234def\n`,
        `secretsMode: standalone\nciCache:\n  url: https://global.example.workers.dev/\n  keysFile: ${keysPath}\n  ref: v1.4.0\n  label: sandbox\n`,
      ),
    );
    expect(standalone.ciCache).toEqual({
      url: "https://global.example.workers.dev",
      keysFile: resolve(keysPath),
      ref: "v1.4.0",
      label: "sandbox",
    });
    expect(standalone.projects.app!.ciCache).toEqual({
      enabled: true,
      url: "https://proj.example.workers.dev",
      label: "instabox",
      keyEnv: "CI_CACHE_SANDBOX_KEY_CUSTOM",
      ref: "abc1234def",
    });
    expect(standalone.projects.app!.bashEnv).toBe(DEFAULT_CI_CACHE_HOOK_PATH);

    const klavMode = loadConfig(
      writeConfig(
        `    ciCache: true\n`,
        `secretsMode: klav\nklav:\n  mode: proxy\nciCache:\n  url: https://global.example.workers.dev\n  keysFile: ${keysPath}\n  ref: v1.4.0\n`,
      ),
    );
    expect(klavMode.secretsMode).toBe("klav");
    expect(klavMode.ciCache?.url).toBe("https://global.example.workers.dev");
    expect(klavMode.projects.app!.ciCache).toBe(true);
  });

  test("rejects secret keys, unknown keys, and sk_ values anywhere in ciCache YAML fields without echoing secrets", () => {
    const fakeSecret = "sk_never_echo_this_secret_987654321";
    for (const secretKey of ["key", "sandboxKey", "token", "secret", "apiKey"]) {
      expect(() =>
        loadConfig(writeConfig("", `ciCache:\n  ${secretKey}: ${fakeSecret}\n`)),
      ).toThrow(/never store ci-cache sandbox keys in sentinel\.yaml/);
      expect(() =>
        loadConfig(writeConfig(`    ciCache:\n      enabled: true\n      ${secretKey}: ${fakeSecret}\n`)),
      ).toThrow(/never store ci-cache sandbox keys in sentinel\.yaml/);
    }

    expect(() => loadConfig(writeConfig("", "ciCache:\n  unknownField: foo\n"))).toThrow("not a known ciCache setting");
    expect(() => loadConfig(writeConfig("    ciCache:\n      enabled: true\n      unknownField: foo\n"))).toThrow(
      "not a known ciCache setting",
    );

    const skFields: Array<{ top?: string; proj?: string }> = [
      { top: `ciCache:\n  url: https://${fakeSecret}.example.com\n` },
      { top: `ciCache:\n  keysFile: /tmp/${fakeSecret}\n` },
      { top: `ciCache:\n  ref: ${fakeSecret}\n` },
      { top: `ciCache:\n  label: ${fakeSecret}\n` },
      { proj: `    ciCache:\n      enabled: true\n      url: https://${fakeSecret}.example.com\n` },
      { proj: `    ciCache:\n      enabled: true\n      label: ${fakeSecret}\n` },
      { proj: `    ciCache:\n      enabled: true\n      keyEnv: ${fakeSecret}\n` },
      { proj: `    ciCache:\n      enabled: true\n      ref: ${fakeSecret}\n` },
      { proj: `    ciCache:\n      enabled: true\n      hookPath: /tmp/${fakeSecret}\n` },
    ];
    for (const entry of skFields) {
      let caught: unknown;
      try {
        loadConfig(writeConfig(entry.proj ?? "", entry.top ?? ""));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("must not contain an sk_ sandbox key");
      expect(message).not.toContain(fakeSecret);
    }
  });

  test("validates ciCache url and ref safety rules", () => {
    for (const badUrl of [
      "http://ci-cache.example.com",
      "https://ci-cache.example.com/has space",
      "https://user:pass@ci-cache.example.com",
      "https://ci-cache.example.com?foo=bar",
      "https://ci-cache.example.com/a'b",
      "https://ci-cache.example.com/a$b",
    ]) {
      expect(() => loadConfig(writeConfig("", `ciCache:\n  url: ${JSON.stringify(badUrl)}\n`))).toThrow(/https:\/\//);
    }

    for (const badRef of ["../evil", "v1..4", "/leading", "trailing/", "has space", "v1.4.0;id"]) {
      expect(() => loadConfig(writeConfig("", `ciCache:\n  ref: ${JSON.stringify(badRef)}\n`))).toThrow(/\[A-Za-z0-9._\/-\]/);
    }
  });

  test("inherits top-level ciCache in multi-environment configs and applies per-environment overrides", () => {
    const dir = tempDir("t3-ci-cache-multienv-");
    const path = join(dir, "sentinel.yaml");
    const rootKeys = join(dir, "root-keys.env");
    const ibKeys = join(dir, "instabox-keys.env");
    writeFileSync(
      path,
      `domain: example.com
controlSecret: s
stateDir: ${dir}
ciCache:
  url: https://cache.example.workers.dev
  keysFile: ${rootKeys}
  ref: v1.4.0
environments:
  boat:
    default: true
    host: boat.example.com
    provider:
      type: boat
  instabox:
    host: instabox.example.com
    provider:
      type: instabox
      apiKey: ib-test
    ciCache:
      keysFile: ${ibKeys}
      label: instabox
projects:
  app:
    snapshot: env-app
    workdir: /home/user/app
    ciCache: true
`,
    );
    const loaded = loadConfig(path);
    const envs = resolveEnvironmentConfigs(loaded);
    const boatEnv = envs.find((e) => e.id === "boat")!;
    const instaboxEnv = envs.find((e) => e.id === "instabox")!;

    expect(boatEnv.config.ciCache).toEqual({
      url: "https://cache.example.workers.dev",
      keysFile: resolve(rootKeys),
      ref: "v1.4.0",
    });
    expect(instaboxEnv.config.ciCache).toEqual({
      url: "https://cache.example.workers.dev",
      keysFile: resolve(ibKeys),
      ref: "v1.4.0",
      label: "instabox",
    });
  });

  test("deriveCiCacheKeyEnv matches mint-sandbox-key.sh naming with and without label", () => {
    expect(deriveCiCacheKeyEnv("https://github.com/OmarAlex24/horizon-stack.git", "hs")).toBe("CI_CACHE_SANDBOX_KEY_HORIZON_STACK");
    expect(deriveCiCacheKeyEnv("git@github.com:OmarAlex24/app.web.git", "app")).toBe("CI_CACHE_SANDBOX_KEY_APP_WEB");
    expect(deriveCiCacheKeyEnv(undefined, "my-app")).toBe("CI_CACHE_SANDBOX_KEY_MY_APP");
    expect(deriveCiCacheKeyEnv("https://github.com/OmarAlex24/horizon-stack.git", "hs", "sandbox")).toBe(
      "CI_CACHE_SANDBOX_KEY_HORIZON_STACK",
    );
    expect(deriveCiCacheKeyEnv("https://github.com/OmarAlex24/horizon-stack.git", "hs", "instabox")).toBe(
      "CI_CACHE_SANDBOX_KEY_HORIZON_STACK__INSTABOX",
    );
    expect(deriveCiCacheKeyEnv("https://github.com/OmarAlex24/horizon-stack.git", "hs", "my-provider")).toBe(
      "CI_CACHE_SANDBOX_KEY_HORIZON_STACK__MY_PROVIDER",
    );
  });

  test("resolveProjectCiCache reads keysFile with quote stripping, falls back to env, and ignores invalid values", () => {
    const dir = tempDir("t3-ci-cache-resolve-");
    const keysFile = join(dir, "keys.env");
    writeFileSync(
      keysFile,
      [
        "# minted keys",
        "CI_CACHE_SANDBOX_KEY_HORIZON_STACK='sk_file_single_quoted'",
        'export CI_CACHE_SANDBOX_KEY_HORIZON_STACK__INSTABOX="sk_file_instabox"',
        "CI_CACHE_SANDBOX_KEY_BAD=not_a_valid_key",
        "CI_CACHE_SANDBOX_KEY_WHITESPACE='sk_bad space'",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    expect(resolveProjectCiCache({ ciCache: { url: "https://cache.example.workers.dev", keysFile } }, { ciCache: false }, "app", {})).toBeNull();
    expect(
      resolveProjectCiCache({ ciCache: { url: "https://cache.example.workers.dev", keysFile } }, { ciCache: { hookPath: "/opt/h.sh" } }, "app", {}),
    ).toBeNull();

    const fromFile = resolveProjectCiCache(
      { ciCache: { url: "https://cache.example.workers.dev", keysFile } },
      { repo: "https://github.com/OmarAlex24/horizon-stack.git", ciCache: true },
      "horizon-stack",
      { CI_CACHE_SANDBOX_KEY_HORIZON_STACK: "sk_env_ignored" },
    );
    expect(fromFile).toEqual({
      hookPath: DEFAULT_CI_CACHE_HOOK_PATH,
      ref: DEFAULT_CI_CACHE_REF,
      keyEnv: "CI_CACHE_SANDBOX_KEY_HORIZON_STACK",
      url: "https://cache.example.workers.dev",
      key: "sk_file_single_quoted",
    });

    const labeled = resolveProjectCiCache(
      { ciCache: { url: "https://cache.example.workers.dev", keysFile, ref: "v1.4.0" } },
      { repo: "https://github.com/OmarAlex24/horizon-stack.git", ciCache: { enabled: true, label: "instabox", ref: "v1.4.1" } },
      "horizon-stack",
      {},
    );
    expect(labeled).toEqual({
      hookPath: DEFAULT_CI_CACHE_HOOK_PATH,
      ref: "v1.4.1",
      keyEnv: "CI_CACHE_SANDBOX_KEY_HORIZON_STACK__INSTABOX",
      url: "https://cache.example.workers.dev",
      key: "sk_file_instabox",
    });

    const fromEnvFallback = resolveProjectCiCache(
      { ciCache: { keysFile } },
      { ciCache: true },
      "other-app",
      {
        CI_CACHE_URL: "https://env.example.workers.dev/",
        CI_CACHE_SANDBOX_KEY_OTHER_APP: "sk_from_process_env",
      },
    );
    expect(fromEnvFallback).toEqual({
      hookPath: DEFAULT_CI_CACHE_HOOK_PATH,
      ref: DEFAULT_CI_CACHE_REF,
      keyEnv: "CI_CACHE_SANDBOX_KEY_OTHER_APP",
      url: "https://env.example.workers.dev",
      key: "sk_from_process_env",
    });

    const invalidKeys = resolveProjectCiCache(
      { ciCache: { url: "https://cache.example.workers.dev", keysFile } },
      { ciCache: { enabled: true, keyEnv: "CI_CACHE_SANDBOX_KEY_BAD" } },
      "bad",
      { CI_CACHE_SANDBOX_KEY_BAD: "also_not_sk" },
    );
    expect(invalidKeys?.key).toBeUndefined();

    const whitespaceKey = resolveProjectCiCache(
      { ciCache: { url: "https://cache.example.workers.dev", keysFile } },
      { ciCache: { enabled: true, keyEnv: "CI_CACHE_SANDBOX_KEY_WHITESPACE" } },
      "ws",
      {},
    );
    expect(whitespaceKey?.key).toBeUndefined();

    expect(formatCiCacheBootEnv("https://cache.example.workers.dev/", "sk_clean_123")).toBe(
      "CI_CACHE_URL=https://cache.example.workers.dev\nCI_CACHE_SANDBOX_KEY=sk_clean_123\n",
    );
    expect(() => formatCiCacheBootEnv("https://cache.example.workers.dev", "sk_bad\ninjected=1")).toThrow(
      "Invalid ci-cache sandbox key for boot staging",
    );
  });

  test("resolveBaseBakeCiCacheRef returns ref only when global ciCache.ref is set or a project enables ciCache", () => {
    expect(resolveBaseBakeCiCacheRef({ projects: { app: { snapshot: "env-app", workdir: "/home/user/app" } } })).toBeUndefined();
    expect(
      resolveBaseBakeCiCacheRef({ projects: { app: { snapshot: "env-app", workdir: "/home/user/app", ciCache: false } } }),
    ).toBeUndefined();
    expect(
      resolveBaseBakeCiCacheRef({ projects: { app: { snapshot: "env-app", workdir: "/home/user/app", ciCache: true } } }),
    ).toBe(DEFAULT_CI_CACHE_REF);
    expect(
      resolveBaseBakeCiCacheRef({ ciCache: { ref: "v1.5.0" }, projects: {} }),
    ).toBe("v1.5.0");
  });
});

class RecordingBoat implements LegacyBoatClient {
  execScripts: string[] = [];
  uploads: Array<{ remote: string; content: string }> = [];
  /** Whether the VM has a writable `/dev/shm`. */
  tmpfs = false;
  /** When set, uploads whose remote path contains it fail. */
  failUploadsTo: string | null = null;

  async create(): Promise<string> {
    return "sb-1";
  }

  async info(id: string): Promise<SandboxInfo> {
    return { id, state: "running" };
  }

  async list(): Promise<SandboxInfo[]> {
    return [];
  }

  async resume(): Promise<"resumed"> {
    return "resumed";
  }

  async stop(): Promise<void> {}

  async delete(): Promise<void> {}

  async saveSnapshot(): Promise<void> {}

  async namedSnapshots(): Promise<string[]> {
    return [];
  }

  async hostPublic(id: string): Promise<string> {
    return `https://${id}.boat.test`;
  }

  async exec(_id: string, script: string): Promise<ExecResult> {
    this.execScripts.push(script);
    if (this.tmpfs && script === PREPARE_TMPFS_STAGE_SCRIPT) {
      return { exitCode: 0, stdout: "T3S_TMPFS_STAGE /dev/shm/.t3-sentinel-stage\n", stderr: "" };
    }
    if (script.includes("bash ~/.t3-sentinel/provision-base.sh")) {
      return { exitCode: 0, stdout: "{}", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  async execOk(id: string, script: string): Promise<string> {
    const result = await this.exec(id, script);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout;
  }

  async upload(_id: string, localPath: string, remotePath: string): Promise<void> {
    this.uploads.push({ remote: remotePath, content: readFileSync(localPath, "utf8") });
    if (this.failUploadsTo && remotePath.includes(this.failUploadsTo)) throw new Error("upload refused");
  }
}

function makeLifecycle(dir: string, ciCache?: CiCacheGlobalConfig): { lifecycle: LifecycleManager; boat: RecordingBoat } {
  const config: SentinelConfig = {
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
    ...(ciCache ? { ciCache } : {}),
    wakePolicy: "manual",
    slots: [],
    projects: {},
  };
  const boat = new RecordingBoat();
  return { lifecycle: new LifecycleManager(config, new StateStore(dir, config), boat), boat };
}

async function provisionCommand(
  bashEnv?: string,
  ciCache?: boolean | CiCacheConfig,
  globalCiCache?: CiCacheGlobalConfig,
  vm: Partial<Pick<RecordingBoat, "tmpfs" | "failUploadsTo">> = {},
): Promise<{ command: string; boat: RecordingBoat }> {
  const dir = tempDir("t3-bash-env-provision-");
  const { lifecycle, boat } = makeLifecycle(dir, globalCiCache);
  Object.assign(boat, vm);
  await lifecycle.provisionStandaloneVm({
    sandboxId: "sb-1",
    watchdogSlotKey: "hub:sb-1",
    environmentId: "env",
    label: "Boat",
    projectName: "my-app",
    project: {
      snapshot: "env-my-app",
      workdir: "/home/user/my-app",
      ...(bashEnv ? { bashEnv } : {}),
      ...(ciCache !== undefined ? { ciCache } : {}),
    },
    watchdogSecret: "watchdog-secret",
    llmToken: null,
    mintToken: false,
  });
  return {
    command: boat.execScripts.find((script) => script.includes("bash ~/.t3-sentinel/provision-base.sh"))!,
    boat,
  };
}

describe("project bashEnv provisioning command", () => {
  test("is exactly the historic command without bashEnv", async () => {
    await expect(provisionCommand().then((r) => r.command)).resolves.toBe(
      "T3_VERSION='0.1.0' T3_CHANNEL='stable' SLOT_ENV_ID='env' SLOT_LABEL='Boat' MINT_UPSTREAM_TOKEN=0 UPSTREAM_TOKEN_STDOUT_FALLBACK=0 PROJECT_WORKDIR='/home/user/my-app' PROJECT_TITLE='my-app' bash ~/.t3-sentinel/provision-base.sh",
    );
  });

  test("adds only T3_BASH_ENV when bashEnv is configured", async () => {
    await expect(provisionCommand("/home/user/.ci-cache/ci-cache-hook.sh").then((r) => r.command)).resolves.toBe(
      "T3_VERSION='0.1.0' T3_CHANNEL='stable' SLOT_ENV_ID='env' SLOT_LABEL='Boat' MINT_UPSTREAM_TOKEN=0 UPSTREAM_TOKEN_STDOUT_FALLBACK=0 PROJECT_WORKDIR='/home/user/my-app' PROJECT_TITLE='my-app' T3_BASH_ENV='/home/user/.ci-cache/ci-cache-hook.sh' bash ~/.t3-sentinel/provision-base.sh",
    );
  });

  test("resolves T3_BASH_ENV and T3_CI_CACHE_REF from ciCache even when the object was not loaded from YAML", async () => {
    await expect(provisionCommand(undefined, true).then((r) => r.command)).resolves.toBe(
      "T3_VERSION='0.1.0' T3_CHANNEL='stable' SLOT_ENV_ID='env' SLOT_LABEL='Boat' MINT_UPSTREAM_TOKEN=0 UPSTREAM_TOKEN_STDOUT_FALLBACK=0 PROJECT_WORKDIR='/home/user/my-app' PROJECT_TITLE='my-app' T3_BASH_ENV='/home/user/.ci-cache/ci-cache-hook.sh' T3_CI_CACHE_REF='v1.4.0' bash ~/.t3-sentinel/provision-base.sh",
    );
  });

  test("stages .ci-cache-boot.env via upload and never puts CI_CACHE_SANDBOX_KEY in exec commands", async () => {
    const keysDir = tempDir("t3-ci-cache-stage-");
    const keysFile = join(keysDir, "keys.env");
    const secretKey = "sk_stage_secret_token_98765";
    writeFileSync(keysFile, `CI_CACHE_SANDBOX_KEY_MY_APP=${secretKey}\n`, { mode: 0o600 });

    const { command, boat } = await provisionCommand(undefined, true, {
      url: "https://cache.example.workers.dev",
      keysFile,
      ref: "v1.4.0",
    });
    expect(command).toContain("T3_CI_CACHE_REF='v1.4.0'");
    for (const script of boat.execScripts) {
      expect(script).not.toContain(secretKey);
      expect(script).not.toContain("CI_CACHE_SANDBOX_KEY=");
    }
    const stagedUpload = boat.uploads.find((u) => u.remote === "~/.t3-sentinel/provider-sessions/.ci-cache-boot.env");
    expect(stagedUpload?.content).toBe(`CI_CACHE_URL=https://cache.example.workers.dev\nCI_CACHE_SANDBOX_KEY=${secretKey}\n`);
  });

  test("a provider without file download also stages .ci-cache-boot.env in tmpfs, and on disk only when that fails", async () => {
    const keysFile = join(tempDir("t3-ci-cache-tmpfs-"), "keys.env");
    const secretKey = "sk_tmpfs_secret_token_13579";
    writeFileSync(keysFile, `CI_CACHE_SANDBOX_KEY_MY_APP=${secretKey}\n`, { mode: 0o600 });
    const ciCache = { url: "https://cache.example.workers.dev", keysFile, ref: "v1.4.0" };
    const carriers = (boat: RecordingBoat) => boat.uploads.filter((u) => u.content.includes(secretKey)).map((u) => u.remote);

    const ok = await provisionCommand(undefined, true, ciCache, { tmpfs: true });
    expect(carriers(ok.boat)).toEqual([expect.stringMatching(/^\/dev\/shm\/\.t3-sentinel-stage\/bundle-[0-9a-f]{12}\.tar$/)]);
    const place = ok.boat.execScripts.find((s) => s.includes("t3s_place()"))!;
    expect(place).toContain("'/dev/shm/.t3-sentinel-stage/provider-sessions/.ci-cache-boot.env' 600 600");

    const refused = await provisionCommand(undefined, true, ciCache, { tmpfs: true, failUploadsTo: "/dev/shm/" });
    expect(carriers(refused.boat).at(-1)).toBe("~/.t3-sentinel/provider-sessions/.ci-cache-boot.env");
    expect(refused.boat.execScripts).toContain("rm -rf /dev/shm/.t3-sentinel-stage");
    for (const script of [...ok.boat.execScripts, ...refused.boat.execScripts]) expect(script).not.toContain(secretKey);
  });
});

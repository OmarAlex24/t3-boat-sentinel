import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CI_CACHE_HOOK_PATH, loadConfig, type SentinelConfig } from "./config.ts";
import { LifecycleManager } from "./lifecycle.ts";
import type { ExecResult, LegacyBoatClient, SandboxInfo } from "./providers/types.ts";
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

function writeConfig(projectExtra = ""): string {
  const dir = tempDir("t3-bash-env-config-");
  const path = join(dir, "sentinel.yaml");
  writeFileSync(
    path,
    `domain: example.com\ncontrolSecret: s\nstateDir: ${dir}\nslots: [{ name: boat-1 }]\nprojects:\n  app:\n    snapshot: env-app\n    workdir: /home/user/app\n${projectExtra}`,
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
});

class RecordingBoat implements LegacyBoatClient {
  execScripts: string[] = [];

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

  async upload(): Promise<void> {}
}

function makeLifecycle(dir: string): { lifecycle: LifecycleManager; boat: RecordingBoat } {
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
    wakePolicy: "manual",
    slots: [],
    projects: {},
  };
  const boat = new RecordingBoat();
  return { lifecycle: new LifecycleManager(config, new StateStore(dir, config), boat), boat };
}

async function provisionCommand(bashEnv?: string, ciCache?: boolean | { enabled?: boolean; hookPath?: string }): Promise<string> {
  const dir = tempDir("t3-bash-env-provision-");
  const { lifecycle, boat } = makeLifecycle(dir);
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
  return boat.execScripts.find((script) => script.includes("bash ~/.t3-sentinel/provision-base.sh"))!;
}

describe("project bashEnv provisioning command", () => {
  test("is exactly the historic command without bashEnv", async () => {
    await expect(provisionCommand()).resolves.toBe(
      "T3_VERSION='0.1.0' T3_CHANNEL='stable' SLOT_ENV_ID='env' SLOT_LABEL='Boat' MINT_UPSTREAM_TOKEN=0 UPSTREAM_TOKEN_STDOUT_FALLBACK=0 PROJECT_WORKDIR='/home/user/my-app' PROJECT_TITLE='my-app' bash ~/.t3-sentinel/provision-base.sh",
    );
  });

  test("adds only T3_BASH_ENV when bashEnv is configured", async () => {
    await expect(provisionCommand("/home/user/.ci-cache/ci-cache-hook.sh")).resolves.toBe(
      "T3_VERSION='0.1.0' T3_CHANNEL='stable' SLOT_ENV_ID='env' SLOT_LABEL='Boat' MINT_UPSTREAM_TOKEN=0 UPSTREAM_TOKEN_STDOUT_FALLBACK=0 PROJECT_WORKDIR='/home/user/my-app' PROJECT_TITLE='my-app' T3_BASH_ENV='/home/user/.ci-cache/ci-cache-hook.sh' bash ~/.t3-sentinel/provision-base.sh",
    );
  });

  test("resolves T3_BASH_ENV from ciCache even when the object was not loaded from YAML", async () => {
    await expect(provisionCommand(undefined, true)).resolves.toBe(
      "T3_VERSION='0.1.0' T3_CHANNEL='stable' SLOT_ENV_ID='env' SLOT_LABEL='Boat' MINT_UPSTREAM_TOKEN=0 UPSTREAM_TOKEN_STDOUT_FALLBACK=0 PROJECT_WORKDIR='/home/user/my-app' PROJECT_TITLE='my-app' T3_BASH_ENV='/home/user/.ci-cache/ci-cache-hook.sh' bash ~/.t3-sentinel/provision-base.sh",
    );
  });
});

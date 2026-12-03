import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { createProjectSandbox, createSandboxOptionsForProject } from "./lifecycle.ts";
import type { SandboxProvider } from "./providers/types.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeConfig(projectExtra = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-boat-env-config-"));
  dirs.push(dir);
  const path = join(dir, "sentinel.yaml");
  writeFileSync(
    path,
    `domain: example.com\ncontrolSecret: s\nstateDir: ${dir}\nslots: [{ name: boat-1 }]\nprojects:\n  app:\n    snapshot: env-app\n    workdir: /home/user/app\n${projectExtra}`,
  );
  return path;
}

describe("project boatEnvironment config", () => {
  test("accepts a valid name and leaves an absent value undefined", () => {
    const configured = loadConfig(writeConfig("    boatEnvironment: Team_1.x-y\n"));
    expect(configured.projects.app!.boatEnvironment).toBe("Team_1.x-y");

    const absent = loadConfig(writeConfig());
    expect(absent.projects.app!.boatEnvironment).toBeUndefined();
  });

  test("rejects empty, whitespace-containing, and non-string values with a project-scoped error", () => {
    for (const yaml of ['""', '"my env"', '" leading"', '"trailing "', "42", "true"]) {
      expect(() => loadConfig(writeConfig(`    boatEnvironment: ${yaml}\n`))).toThrow(
        'Project "app": `boatEnvironment` must be a non-empty Boat environment name',
      );
    }
  });
});

describe("project sandbox create options", () => {
  test("are exactly the historic shape without boatEnvironment", () => {
    const withoutSnapshot = createSandboxOptionsForProject("vm", "large", undefined, {});
    expect(withoutSnapshot).toEqual({ name: "vm", size: "large", fromSnapshot: undefined });
    expect(Object.keys(withoutSnapshot)).toEqual(["name", "size", "fromSnapshot"]);

    const withSnapshot = createSandboxOptionsForProject("vm", "large", "env-app", {});
    expect(withSnapshot).toEqual({ name: "vm", size: "large", fromSnapshot: "env-app" });
    expect(Object.keys(withSnapshot)).toEqual(["name", "size", "fromSnapshot"]);
  });

  test("adds environment only when boatEnvironment is configured", () => {
    const opts = createSandboxOptionsForProject("vm", "large", "env-app", { boatEnvironment: "team-env" });
    expect(opts).toEqual({ name: "vm", size: "large", fromSnapshot: "env-app", environment: "team-env" });
    expect(Object.keys(opts)).toEqual(["name", "size", "fromSnapshot", "environment"]);
  });

  test("unknown_environment errors name the environment and project; other errors pass through unchanged", async () => {
    const opts = createSandboxOptionsForProject("vm", "large", "env-app", { boatEnvironment: "team-env" });
    const rejecting = {
      create: async () => {
        throw new Error("boat new failed: unknown_environment");
      },
    } as unknown as SandboxProvider;
    await expect(createProjectSandbox(rejecting, "my-app", opts)).rejects.toThrow(
      'Boat rejected environment "team-env" configured for project "my-app"',
    );
    await expect(createProjectSandbox(rejecting, "my-app", opts)).rejects.toThrow("unknown_environment");

    const original = new Error("capacity exhausted");
    const failing = {
      create: async () => {
        throw original;
      },
    } as unknown as SandboxProvider;
    const thrown = await createProjectSandbox(failing, "my-app", opts).then(
      () => null,
      (err: unknown) => err,
    );
    expect(thrown).toBe(original);

    const noEnvOpts = createSandboxOptionsForProject("vm", "large", "env-app", {});
    const originalUnknown = new Error("boat new failed: unknown_environment");
    const failingUnknown = {
      create: async () => {
        throw originalUnknown;
      },
    } as unknown as SandboxProvider;
    const unwrapped = await createProjectSandbox(failingUnknown, "my-app", noEnvOpts).then(
      () => null,
      (err: unknown) => err,
    );
    expect(unwrapped).toBe(originalUnknown);
  });
});

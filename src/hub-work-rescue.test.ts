import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { createSentinelServer } from "./index.ts";
import { asSandboxProvider } from "./providers/types.ts";
import type { UnsavedWorkState } from "./work-rescue.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const HOUR_MS = 3_600_000;

function setup(opts: { hub?: string; rescueOutput?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hub-work-rescue-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const yamlPath = join(dir, "sentinel.yaml");
  writeFileSync(
    yamlPath,
    `
domain: example.com
controlSecret: test-secret-123456
stateDir: ${dir}
listenPort: 0
hub:
  host: boat.example.com
  maxSandboxes: 2
  autoArchiveAfterHours: 24
  autoArchiveOnLimit: true
${opts.hub ?? ""}
projects:
  app:
    snapshot: env-app
    repo: https://github.com/example/app.git
    workdir: /home/user/app
`,
  );
  const cfg = loadConfig(yamlPath);
  const deleted: string[] = [];
  const events: string[] = [];
  const live = new Map<string, "running" | "stopped">();
  const provider = asSandboxProvider({
    name: "boat-fake",
    capabilities: new Set(["pause"] as const),
    create: async () => "sb_new",
    list: async () => [...live].map(([id, state]) => ({ id, name: `t3s-hub-${id}`, state })),
    info: async (id) => ({ id, name: `t3s-hub-${id}`, state: live.get(id) ?? "stopped" }),
    exec: async (_id, script) => {
      if (!script.includes("refs/t3-rescue")) return { exitCode: 0, stdout: "", stderr: "" };
      events.push("check");
      return { exitCode: 0, stdout: opts.rescueOutput ?? 'T3_RESCUE {"state":"clean"}\n', stderr: "" };
    },
    execOk: async () => "",
    upload: async () => {},
    download: async (_id, _remote, local) => writeFileSync(local, "12345"),
    exposePort: async () => ({ url: "https://example.invalid" }),
    pause: async (id) => {
      events.push("pause");
      live.set(id, "stopped");
    },
    resume: async () => "resumed",
    delete: async (id) => {
      deleted.push(id);
      live.delete(id);
    },
  });
  const handle = createSentinelServer(cfg, provider, { startBackgroundLoops: false });
  cleanups.push(() => handle.stop());
  const hub = handle.hub!;
  const add = (id: string, phase: "running" | "sleeping", hoursAgo: number, state?: UnsavedWorkState) => {
    const at = new Date(Date.now() - hoursAgo * HOUR_MS).toISOString();
    live.set(id, phase === "running" ? "running" : "stopped");
    handle.state.setHubSandbox({
      sandboxId: id,
      project: "app",
      hubProjectId: "proj-1",
      vmProjectId: "vm-proj-1",
      snapshot: "env-app",
      size: "large",
      upstreamUrl: "https://example.invalid",
      upstreamToken: "tok",
      watchdogSecret: "wd",
      llmToken: null,
      klavAgentName: null,
      phase,
      threadIds: [`t_${id}`],
      worktreePaths: [],
      createdAt: at,
      lastActiveAt: at,
      lastHeartbeatAt: null,
      sleepingSince: phase === "sleeping" ? at : null,
      ...(state ? { unsavedWork: { state, checkedAt: at } } : {}),
    });
    (hub as unknown as { threadShells: Map<string, Record<string, unknown>> }).threadShells.set(`t_${id}`, {
      id: `t_${id}`,
      projectId: "proj-1",
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
    });
  };
  return { cfg, hub, lifecycle: handle.lifecycle, state: handle.state, deleted, events, add };
}

describe("Hub keeps unpushed work when it frees a slot", () => {
  test("a VM whose work is pushed or copied goes before an older one that was not checked", async () => {
    const { hub, deleted, add } = setup();
    add("unchecked", "sleeping", 9);
    add("saved", "sleeping", 2, "saved");
    expect(await hub.ensureHubCapacityForLaunch()).toBeNull();
    expect(deleted).toEqual(["saved"]);
  });

  test("VMs from before this check can still be deleted, oldest first", async () => {
    const { hub, deleted, add } = setup();
    add("newer", "sleeping", 2);
    add("older", "sleeping", 9);
    expect(await hub.ensureHubCapacityForLaunch()).toBeNull();
    expect(deleted).toEqual(["older"]);
  });

  test("a VM whose work could not be copied is never deleted to make room", async () => {
    const { hub, deleted, add } = setup();
    add("risky", "sleeping", 9, "at-risk");
    add("busy", "running", 0);
    const err = await hub.ensureHubCapacityForLaunch();
    expect(err).toContain("Hub sandbox limit reached (2/2)");
    expect(err).toContain("1 sleeping chat(s) were kept");
    expect(deleted).toEqual([]);
  });

  test("the idle sweep keeps it for a week, then deletes it", async () => {
    const { hub, deleted, add } = setup();
    add("risky", "sleeping", 30, "at-risk");
    add("copied", "sleeping", 30, "saved");
    expect(await hub.autoArchiveSleepingSandboxes()).toBe(1);
    expect(deleted).toEqual(["copied"]);
    expect(await hub.autoArchiveSleepingSandboxes(Date.now() + 7 * 24 * HOUR_MS)).toBe(1);
    expect(deleted).toEqual(["copied", "risky"]);
  });

  test("the work is copied before the VM stops, and the result is kept on its record", async () => {
    const { hub, state, events, add } = setup({
      rescueOutput: 'T3_RESCUE {"state":"saved","commits":2,"dirtyWorktrees":1,"untrackedOmitted":false,"bytes":5}\n',
    });
    add("chat", "running", 0);
    await hub.sleepHubSandbox("chat");
    expect(events).toEqual(["check", "pause"]);
    expect(state.getHubSandbox("chat")?.phase).toBe("sleeping");
    expect(state.getHubSandbox("chat")?.unsavedWork?.state).toBe("saved");
    expect(hub.workRescue.list()).toMatchObject([{ sandboxId: "chat", threadIds: ["t_chat"], commits: 2 }]);
  });

  test("a repo added from T3 is checked too, and its chat is saved in the project memory before the VM stops", async () => {
    const { cfg, hub, lifecycle, state, events, add } = setup();
    state.addDynamicProject("app", cfg.projects.app!);
    delete cfg.projects.app;
    lifecycle.kontext.save = async (sandboxId, project) => void events.push(`memory ${sandboxId} ${project?.repo}`);
    add("chat", "running", 0);
    await hub.sleepHubSandbox("chat");
    expect(events.slice(0, 2).sort()).toEqual(["check", "memory chat https://github.com/example/app.git"]);
    expect(events[2]).toBe("pause");
  });

  test("what the VM's watchdog found in nested repositories keeps its VM from being deleted to make room", async () => {
    const { hub, state, deleted, add } = setup();
    add("scratch", "running", 0);
    await hub.handleWatchdogEvent({ slot: "hub:scratch", sandboxId: "scratch", event: "idle", detail: { unpushed: true, nested: true } });
    expect(state.getHubSandbox("scratch")).toMatchObject({ phase: "sleeping", unsavedWork: { state: "at-risk" } });
    // Its usage could not be read here (no bridge), which would keep it on its own
    state.updateHubSandbox("scratch", (s) => void delete s.usageCaptureFailed);
    add("busy", "running", 0);
    expect(await hub.ensureHubCapacityForLaunch()).toContain("1 sleeping chat(s) were kept");
    expect(deleted).toEqual([]);
  });

  test("a later report without unsaved work replaces the earlier one", async () => {
    const { hub, state, add } = setup();
    add("chat", "running", 0);
    const idle = (detail?: Record<string, unknown>) => hub.handleWatchdogEvent({ slot: "hub:chat", sandboxId: "chat", event: "idle", detail });
    await idle({ unknown: true });
    expect(state.getHubSandbox("chat")?.unsavedWork?.state).toBe("unknown");
    add("chat", "running", 0);
    await idle({ idleSecs: 180 }); // as an older watchdog reports it
    expect(state.getHubSandbox("chat")?.unsavedWork?.state).toBe("clean");
  });

  test("deleting a closed chat's VM warns when its unsaved work has no copy", async () => {
    const warned: string[] = [];
    for (const [id, rescueOutput, detail] of [
      ["lost", "", { dirty: true, stashed: true }],
      ["copied", 'T3_RESCUE {"state":"saved","commits":1,"dirtyWorktrees":1,"untrackedOmitted":false,"bytes":5}\n', { dirty: true }],
      ["pushed", 'T3_RESCUE {"state":"clean"}\n', { unpushed: true }],
    ] as const) {
      const { hub, lifecycle, deleted, add } = setup({ rescueOutput });
      lifecycle.sendNotify = async (_title, message) => void warned.push(`${id}: ${message}`);
      add(id, "running", 0);
      // No VM to read usage from
      Object.assign(hub, { harvestHubSandboxUsage: async () => false, harvestHubSandboxWrapped: async () => false });
      await hub.handleWatchdogEvent({ slot: `hub:${id}`, sandboxId: id, event: "all-archived", detail });
      expect(deleted).toEqual([id]);
    }
    expect(warned).toEqual(["lost: Chat closed — sandbox deleted (Warning: uncommitted changes & stashed changes, not copied)."]);
  });

  test("hub.rescueUnsavedWork: false turns the check off", async () => {
    const { cfg, hub, state, events, add } = setup({ hub: "  rescueUnsavedWork: false" });
    expect(cfg.hub?.rescueUnsavedWork).toBe(false);
    add("chat", "running", 0);
    await hub.sleepHubSandbox("chat");
    expect(events).toEqual(["pause"]);
    expect(state.getHubSandbox("chat")?.unsavedWork).toBeNull();
  });
});

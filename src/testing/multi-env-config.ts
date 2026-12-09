import type { SentinelConfig } from "../config.ts";

/** Two-environment (Boat default + InstaBox) Sentinel config shared by multi-environment tests. */
export function multiConfig(stateDir: string): SentinelConfig {
  return {
    domain: "example.com",
    controlHost: "ctrl.example.com",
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
    projects: {
      "my-app": {
        snapshot: "env-my-app",
        workdir: "/home/user/my-app",
        bakeCmd: "true",
      },
    },
    environments: {
      boat: {
        default: true,
        host: "boat.test.local",
        label: "Boat Env",
        provider: { type: "boat" },
        maxSandboxes: 3,
      },
      instabox: {
        host: "instabox.test.local",
        label: "InstaBox Env",
        provider: { type: "instabox", apiKey: "test-key" },
        maxSandboxes: 2,
      },
    },
  } as SentinelConfig;
}

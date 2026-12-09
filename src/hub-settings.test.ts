import { describe, expect, test } from "bun:test";
import {
  applyProviderInstanceMutation,
  applyServerSettingsPatch,
  applySettingsOverlay,
  emptySettingsOverlay,
  overlayReplayCalls,
  recordSettingsUpdate,
  type SettingsUpdateInput,
} from "./hub-settings.ts";

const input = (patch: Record<string, unknown>): SettingsUpdateInput => ({ patch });

const baseSettings = () => ({
  favorites: null,
  providerModelPreferences: null,
  providerInstances: {},
  previousWorktreesDirectories: [],
  worktreesDirectory: "",
  mcpServers: {},
  projectSettingsOverrides: {},
  observability: {},
});

describe("hub settings T3 0.1.16 patch semantics", () => {
  test("mcpServers entries add, replace, delete, and secrets are redacted in the Hub copy", () => {
    const secretServer = {
      enabled: true,
      transport: {
        type: "stdio",
        command: "secret-server",
        args: [],
        env: [
          { name: "API_KEY", value: "sk-mcp-secret", sensitive: true },
          { name: "PLAIN", value: "visible", sensitive: false },
        ],
      },
    };
    let settings = applyServerSettingsPatch(baseSettings(), { mcpServers: { secretbox: secretServer } });
    const stored = (settings.mcpServers as Record<string, any>).secretbox;
    expect(stored.transport.command).toBe("secret-server");
    expect(stored.transport.env).toEqual([
      { name: "API_KEY", value: "", sensitive: true, valueRedacted: true },
      { name: "PLAIN", value: "visible", sensitive: false },
    ]);
    expect(JSON.stringify(settings)).not.toContain("sk-mcp-secret");

    settings = applyServerSettingsPatch(settings, { mcpServers: { other: { enabled: false, transport: { type: "http", url: "https://mcp.test", headers: [] } } } });
    expect(Object.keys(settings.mcpServers as object).sort()).toEqual(["other", "secretbox"]);
    settings = applyServerSettingsPatch(settings, { mcpServers: { secretbox: null } });
    expect(Object.keys(settings.mcpServers as object)).toEqual(["other"]);
  });

  test("mcpServers redacted echoes in the overlay carry the stored raw secret forward", () => {
    const raw = {
      enabled: true,
      transport: { type: "http", url: "https://mcp.test", headers: [{ name: "Authorization", value: "Bearer raw-secret", sensitive: true }] },
    };
    let overlay = recordSettingsUpdate(null, input({ mcpServers: { api: raw } }), baseSettings());
    const echo = {
      enabled: true,
      transport: { type: "http", url: "https://mcp.test", headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }] },
    };
    overlay = recordSettingsUpdate(overlay, input({ mcpServers: { api: echo } }), baseSettings());
    expect(JSON.stringify(overlay.patch.mcpServers)).toContain("Bearer raw-secret");
    expect(JSON.stringify(overlayReplayCalls(overlay))).toContain("Bearer raw-secret");
  });

  test("mcpServers storedAs echoes follow renames, while unknown echoes stay redacted for each VM's own store", () => {
    const serverWith = (name: string, extra: Record<string, unknown> = {}) => ({
      enabled: true,
      transport: {
        type: "stdio",
        command: "secret-server",
        args: [],
        env: [{ name, value: "raw-secret", sensitive: true, ...extra }],
      },
    });
    let overlay = recordSettingsUpdate(null, input({ mcpServers: { api: serverWith("OLD") } }), baseSettings());
    const renamedEcho = serverWith("NEW", { value: "", valueRedacted: true, storedAs: { server: "api", variable: "OLD" } });
    overlay = recordSettingsUpdate(overlay, input({ mcpServers: { api: renamedEcho } }), baseSettings());
    const variable = ((overlay.patch.mcpServers as any).api.transport.env as any[])[0];
    expect(variable).toEqual({ name: "NEW", value: "raw-secret", sensitive: true });

    const unknownEcho = serverWith("GONE", { value: "", valueRedacted: true, storedAs: { server: "api", variable: "MISSING" } });
    overlay = recordSettingsUpdate(overlay, input({ mcpServers: { api: unknownEcho } }), baseSettings());
    // No raw secret exists in the overlay: keep T3's plain redacted echo without `storedAs`, so
    // later replays keep the renamed secret instead of clearing it when `storedAs` no longer exists.
    expect(((overlay.patch.mcpServers as any).api.transport.env as any[])[0]).toEqual({
      name: "GONE",
      value: "",
      sensitive: true,
      valueRedacted: true,
    });
  });

  test("projectSettingsOverrides delete-then-set clears stale providerInstances on replay", () => {
    let overlay = recordSettingsUpdate(null, input({ projectSettingsOverrides: { p1: null } }), baseSettings());
    overlay = recordSettingsUpdate(overlay, input({ projectSettingsOverrides: { p1: { defaultAutoPull: false } } }), baseSettings());
    expect((overlay.patch.projectSettingsOverrides as any).p1).toEqual({
      defaultAutoPull: false,
      providerInstances: {},
    });
  });

  test("mcpServers secret echoes are carried inside projectSettingsOverrides too", () => {
    const server = (value: string, extra: Record<string, unknown> = {}) => ({
      enabled: true,
      transport: { type: "http", url: "https://mcp.test", headers: [{ name: "Authorization", value, sensitive: true, ...extra }] },
    });
    let overlay = recordSettingsUpdate(
      null,
      input({ projectSettingsOverrides: { p1: { mcpServers: { api: server("Bearer project-secret") } } } }),
      baseSettings(),
    );
    overlay = recordSettingsUpdate(
      overlay,
      input({ projectSettingsOverrides: { p1: { mcpServers: { api: server("", { valueRedacted: true }) } } } }),
      baseSettings(),
    );
    const carried = ((overlay.patch.projectSettingsOverrides as any).p1.mcpServers.api.transport.headers as any[])[0];
    expect(carried.value).toBe("Bearer project-secret");
    expect(carried.valueRedacted).toBeUndefined();
  });

  test("projectSettingsOverrides replace known keys, preserve omitted providerInstances, and null deletes", () => {
    const current = {
      ...baseSettings(),
      projectSettingsOverrides: {
        p1: {
          defaultAutoPull: true,
          branchNamePrefix: "reset-me",
          providerInstances: { codex: { enabled: true } },
          keptFromNewerServer: 3,
        },
      },
    };
    const merged = applyServerSettingsPatch(current, {
      projectSettingsOverrides: { p1: { defaultAutoPull: false, addedByNewerClient: "dropped" } },
    });
    // T3 replaces the entry's known keys: omitting branchNamePrefix resets it. Provider instances
    // are the one compatibility exception, and unknown stored keys survive a downgrade.
    expect(merged.projectSettingsOverrides).toEqual({
      p1: {
        defaultAutoPull: false,
        providerInstances: { codex: { enabled: true } },
        keptFromNewerServer: 3,
      },
    });

    const replaced = applyServerSettingsPatch(current, {
      projectSettingsOverrides: { p1: { providerInstances: { codex: { enabled: false } } } },
    });
    expect((replaced.projectSettingsOverrides as any).p1).toEqual({
      providerInstances: { codex: { enabled: false } },
      keptFromNewerServer: 3,
    });

    const emptied = applyServerSettingsPatch(current, { projectSettingsOverrides: { p1: {} } });
    expect((emptied.projectSettingsOverrides as any).p1).toEqual({
      providerInstances: { codex: { enabled: true } },
      keptFromNewerServer: 3,
    });
    const deleted = applyServerSettingsPatch(current, { projectSettingsOverrides: { p1: null } });
    expect(deleted.projectSettingsOverrides).toEqual({});

    let overlay = recordSettingsUpdate(null, input({ projectSettingsOverrides: { p1: { defaultAutoPull: true, threadTitleInstructions: "x" } } }), current);
    overlay = recordSettingsUpdate(overlay, input({ projectSettingsOverrides: { p1: { defaultAutoPull: false } } }), current);
    // The second whole-entry write resets threadTitleInstructions by omitting it.
    expect(overlay.patch.projectSettingsOverrides).toEqual({ p1: { defaultAutoPull: false } });
    overlay = recordSettingsUpdate(overlay, input({ projectSettingsOverrides: { p1: null } }), current);
    expect(overlay.patch.projectSettingsOverrides).toEqual({ p1: null });
    expect((applySettingsOverlay(current, overlay).projectSettingsOverrides as Record<string, unknown>).p1).toBeUndefined();
  });

  test("projectSettingsOverrides overlay replays providerInstances across entries that omit the key", () => {
    let overlay = recordSettingsUpdate(
      null,
      input({ projectSettingsOverrides: { p1: { defaultAutoPull: true, providerInstances: { codex: { enabled: false } } } } }),
      baseSettings(),
    );
    overlay = recordSettingsUpdate(overlay, input({ projectSettingsOverrides: { p1: { defaultAutoPull: false } } }), baseSettings());
    expect(overlay.patch.projectSettingsOverrides).toEqual({
      p1: { defaultAutoPull: false, providerInstances: { codex: { enabled: false } } },
    });
  });

  test("removing a provider instance also detaches it from projectSettingsOverrides", () => {
    const next = applyProviderInstanceMutation(
      {
        ...baseSettings(),
        providerInstances: { custom: { driver: "acpRegistry" } },
        projectSettingsOverrides: {
          p1: { providerInstances: { custom: { enabled: false }, other: { enabled: true } } },
          p2: { providerInstances: { other: { enabled: true } } },
        },
      },
      { operation: "remove", instanceId: "custom" },
    );
    expect(next.providerInstances).toEqual({});
    expect((next.projectSettingsOverrides as any).p1.providerInstances).toEqual({ other: { enabled: true } });
    expect((next.projectSettingsOverrides as any).p2.providerInstances).toEqual({ other: { enabled: true } });
  });

  test("removing a default or absent provider instance does not detach project overrides", () => {
    const current = {
      ...baseSettings(),
      providerInstances: { codex: { driver: "codex" } },
      projectSettingsOverrides: { p1: { providerInstances: { codex: { enabled: false }, missing: { enabled: false } } } },
    };
    const resetDefault = applyProviderInstanceMutation(current, { operation: "remove", instanceId: "codex" });
    expect((resetDefault.projectSettingsOverrides as any).p1.providerInstances).toEqual({
      codex: { enabled: false },
      missing: { enabled: false },
    });
    const absent = applyProviderInstanceMutation(current, { operation: "remove", instanceId: "missing" });
    expect((absent.projectSettingsOverrides as any).p1.providerInstances).toEqual({
      codex: { enabled: false },
      missing: { enabled: false },
    });
  });

  test("the overlay records the project detach so remove-then-recreate cannot resurrect it", () => {
    const current = {
      ...baseSettings(),
      providerInstances: { codex_work: { driver: "codex" } },
      projectSettingsOverrides: {
        p1: { branchNamePrefix: "keep", providerInstances: { codex_work: { enabled: false }, codex: { enabled: true } } },
      },
    };
    let overlay = recordSettingsUpdate(
      null,
      { patch: {}, providerInstanceMutation: { operation: "remove", instanceId: "codex_work" } },
      current,
    );
    expect((overlay.patch.projectSettingsOverrides as any).p1).toEqual({
      branchNamePrefix: "keep",
      providerInstances: { codex: { enabled: true } },
    });
    overlay = recordSettingsUpdate(
      overlay,
      { patch: {}, providerInstanceMutation: { operation: "create", instanceId: "codex_work", instance: { driver: "codex" } } },
      current,
    );
    expect((overlay.patch.projectSettingsOverrides as any).p1.providerInstances).toEqual({ codex: { enabled: true } });
    const replayed = applySettingsOverlay(current, overlay);
    expect((replayed.projectSettingsOverrides as any).p1.providerInstances).toEqual({ codex: { enabled: true } });
  });

  test("legacy per-project patch maps translate into projectSettingsOverrides without overriding explicit entries", () => {
    const current = {
      ...baseSettings(),
      projectSettingsOverrides: { p1: { branchNamePrefix: "keep" }, p2: { defaultAutoPull: true } },
    };
    const patch = {
      projectAutoPullOverrides: { p1: false, p2: null },
      projectSettingsOverrides: { p1: { defaultAutoPull: true } },
    };
    const next = applyServerSettingsPatch(current, patch);
    expect(next.projectSettingsOverrides).toEqual({
      // An explicit projectSettingsOverrides entry is a whole-entry replacement: it resets omitted keys.
      p1: { defaultAutoPull: true },
    });
    // T3 filters empty project entries after the merge.
    expect((next.projectSettingsOverrides as Record<string, unknown>).p2).toBeUndefined();
    expect("projectAutoPullOverrides" in next).toBe(false);

    const overlay = recordSettingsUpdate(null, input({ projectAutoPullOverrides: { p1: false } }), current);
    expect(overlay.patch.projectSettingsOverrides).toEqual({ p1: { branchNamePrefix: "keep", defaultAutoPull: false } });
    expect(overlay.patch.projectAutoPullOverrides).toBeUndefined();
  });

  test("model-selection objects and disabledSkills replace while new scalar/object keys deep-merge as appropriate", () => {
    const current = {
      ...baseSettings(),
      sourceControlWriterModelSelection: { instanceId: "a", model: "old", options: [{ id: "x", value: 1 }] },
      reviewGuideModelSelection: { instanceId: "a", model: "old" },
      disabledSkills: ["old"],
    };
    const patch = {
      sourceControlWriterModelSelection: { instanceId: "b", model: "new" },
      reviewGuideModelSelection: { instanceId: "c", model: "guide" },
      disabledSkills: ["new-a", "new-b"],
      threadGroupsEnabled: true,
      workflowsEnabled: true,
      mcpGatewayEnabled: false,
    };
    const next = applyServerSettingsPatch(current, patch);
    expect(next.sourceControlWriterModelSelection).toEqual(patch.sourceControlWriterModelSelection);
    expect(next.reviewGuideModelSelection).toEqual(patch.reviewGuideModelSelection);
    expect(next.disabledSkills).toEqual(["new-a", "new-b"]);
    expect(next.threadGroupsEnabled).toBe(true);
    expect(next.workflowsEnabled).toBe(true);
    expect(next.mcpGatewayEnabled).toBe(false);

    const overlay = recordSettingsUpdate(null, input(patch), current);
    expect(overlay.patch.sourceControlWriterModelSelection).toEqual(patch.sourceControlWriterModelSelection);
    expect(overlay.patch.reviewGuideModelSelection).toEqual(patch.reviewGuideModelSelection);
    expect(overlay.patch.disabledSkills).toEqual(["new-a", "new-b"]);
    expect(overlay.patch.threadGroupsEnabled).toBe(true);
  });

  test("observability URLs are redacted in the Hub copy and redacted echoes carry raw overlay values", () => {
    const rawUrl = "https://user:pass@otel.example.com/v1/traces?token=secret&plain=1";
    const redactedUrl = "https://REDACTED:REDACTED@otel.example.com/v1/traces?token=REDACTED&plain=REDACTED";
    const applied = applyServerSettingsPatch(baseSettings(), { observability: { otlpTracesUrl: rawUrl, otlpLogsUrl: "https://logs.example.com" } });
    expect((applied.observability as any).otlpTracesUrl).toBe(redactedUrl);
    expect((applied.observability as any).otlpLogsUrl).toBe("https://logs.example.com");

    let overlay = recordSettingsUpdate(null, input({ observability: { otlpTracesUrl: rawUrl } }), baseSettings());
    overlay = recordSettingsUpdate(overlay, input({ observability: { otlpTracesUrl: redactedUrl, otlpMetricsUrl: "https://metrics.example.com" } }), baseSettings());
    expect((overlay.patch.observability as any).otlpTracesUrl).toBe(rawUrl);
    expect((overlay.patch.observability as any).otlpMetricsUrl).toBe("https://metrics.example.com");
  });

  test("empty overlay replay is empty and composed patch remains the first replay call", () => {
    const overlay = recordSettingsUpdate(emptySettingsOverlay(), input({ threadGroupsEnabled: true, workflowsEnabled: true }), baseSettings());
    const calls = overlayReplayCalls(overlay);
    expect(calls).toHaveLength(1);
    expect(calls[0].patch).toEqual({ threadGroupsEnabled: true, workflowsEnabled: true });
  });
});

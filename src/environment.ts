import type { SentinelConfig } from "./config.ts";
import type { HubServer } from "./hub.ts";
import type { LifecycleManager } from "./lifecycle.ts";
import type { SandboxProvider } from "./providers/types.ts";
import type { SlotProxy } from "./proxy.ts";
import type { StateStore } from "./state.ts";

/** Runtime objects belonging to one resolved Sentinel environment. */
export interface EnvironmentRuntime {
  id: string;
  label: string;
  host: string | null;
  isDefault: boolean;
  config: SentinelConfig;
  provider: SandboxProvider;
  state: StateStore;
  lifecycle: LifecycleManager;
  proxy: SlotProxy;
  hub?: HubServer;
}

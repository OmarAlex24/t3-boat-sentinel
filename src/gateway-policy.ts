import type { ProjectConfig } from "./config.ts";

export interface GatewayAllocationPolicy {
  admit(name: string, validate?: (project: ProjectConfig) => void, signal?: AbortSignal): Promise<ProjectConfig>;
  projectForSandbox(id: string): ProjectConfig;
  checkWorkspace(project: ProjectConfig, payload: Record<string, unknown>): void;
}

export interface GatewayCatalogPolicy {
  configuredOnly?: boolean;
  requireExistingCheckout?: boolean;
  allocation?: GatewayAllocationPolicy;
  workspaceAllowed?(paths: readonly unknown[], roots: readonly string[] | null, resolvesPath: (path: string) => boolean): boolean;
}

export interface GatewayAccessPolicy {
  rpcDenied?(tag: string, payload: unknown): string | undefined;
  mcpDenied?(tool: string, args: Readonly<Record<string, unknown>>): {
    code: "capability_denied" | "invalid_request";
    message: string;
  } | undefined;
  httpAllowed?(method: string, path: string): boolean;
  allowFallback?(surface: "rpc" | "http" | "asset", operation: string): boolean;
  requireThreadOwnership?: boolean;
}

export interface GatewayGuestReads {
  activeShell(): Promise<unknown>;
  archivedShell(): Promise<unknown>;
  projection(threadId: string, fields?: readonly string[]): Promise<unknown>;
  schedules(): Promise<unknown>;
  terminals(): Promise<unknown>;
  settings(): Promise<unknown>;
}

export interface GatewayThreadSandbox {
  readonly sandboxId: string;
  readonly project: string;
  readonly hubProjectId: string;
  readonly vmProjectId: string;
  readonly phase: "provisioning" | "running" | "sleeping" | "destroying";
  readonly threadIds: readonly string[];
  readonly hasQueuedCommands: boolean;
  readonly pendingThreadDeletes: readonly string[];
}

export interface GatewayGuestConnection {
  readonly sandboxId: string;
  idleStamp(): number | null;
  shellStamp(sequence?: number): string | null;
}

export interface GatewayThreadMaintenance {
  listSandboxes(): GatewayThreadSandbox[];
  sandbox(id: string): GatewayThreadSandbox | undefined;
  ownsProject(sandbox: GatewayThreadSandbox): boolean;
  ownsThread(id: string, threadId: string): boolean;
  changingPhase(id: string): boolean;
  hasActiveWrites(id: string): boolean;
  threadShell(threadId: string): Record<string, unknown> | undefined;
  cachedProjection(threadId: string): Record<string, unknown> | null;
  wakeRefused(sandbox: GatewayThreadSandbox): boolean;
  wake(id: string): Promise<GatewayThreadSandbox>;
  sleep(id: string, confirmIdle: () => Promise<boolean>): Promise<void>;
  connection(id: string): GatewayGuestConnection | undefined;
  idleBlocked(sandbox: GatewayThreadSandbox): boolean;
  guestReads(connection: GatewayGuestConnection): GatewayGuestReads;
  deletionStamp(connection: GatewayGuestConnection, sequence?: number): string | null;
  reconcileAbsentThreads(connection: GatewayGuestConnection, sequence: number, stamp: string, observedIds: readonly string[]): void;
  deleteIdleThread(
    connection: GatewayGuestConnection, threadId: string, stamp: string,
    confirm: (signal: AbortSignal) => Promise<number | null>,
  ): Promise<boolean>;
}

export interface GatewayRuntimePolicy {
  reconcileProviderState?: boolean;
  externalCleanup?: boolean;
  watchdog?: false;
  restoreServerUpdate?: false;
  isMutation?(tag: string, payload: unknown): boolean;
  destroyAction?(reason: string): "delete" | "pause" | "retain";
  idle?: {
    sampleIntervalMs: number;
    readSequence(
      sandbox: GatewayThreadSandbox,
      guest: GatewayGuestReads,
      accepts?: (threadId: string, projection: Record<string, unknown>) => boolean,
    ): Promise<number | null>;
  };
  threadMaintenance?: boolean;
  deletionInProgressMessage?: string;
}

export interface GatewayExternalThread {
  id: string;
  shell: Record<string, unknown>;
  projection: Record<string, unknown>;
}

export interface GatewayExternalThreadsPolicy {
  reserves(id: unknown): boolean;
  targets(payload: unknown): boolean;
  targetsQuery?(key: string, value: string): boolean;
  readOnlyMessage?: string;
  readOnlyCode?: string;
  unavailableMessage?: string;
  snapshotViaSocketCode?: string;
}

export interface GatewayPresentationPolicy {
  serverConfig?(): {
    settings: Record<string, unknown>;
    providers: Array<Record<string, unknown> & { instanceId: string }>;
  };
  showProjectModelDefaults?: boolean;
  hideCapabilities?: readonly string[];
}

export interface GatewayPolicy {
  catalog?: GatewayCatalogPolicy;
  access?: GatewayAccessPolicy;
  runtime?: GatewayRuntimePolicy;
  externalThreads?: GatewayExternalThreadsPolicy;
  presentation?: GatewayPresentationPolicy;
}

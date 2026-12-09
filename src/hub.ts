import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import type { ServerWebSocket } from "bun";
import type { WebSocketUpgradeServer } from "./ws-upgrade.ts";
import {
  AUTH_STANDARD_CLIENT_SCOPES,
  CLIENT_TOKEN_TTL_SECS,
  DEFAULT_T3_PERMISSIONS,
  DEFAULT_T3_SCOPES,
  SlotAuth,
  authenticateClient,
  hashToken,
  isAuthMcpClientAccess,
  mcpClientScopes,
  randomToken,
  type AuthMcpClientAccess,
  type TicketUse,
} from "./auth.ts";
import {
  asSandboxProvider,
  hasCapability,
  isLiveSandboxState,
  ResumeRejectedError,
  sandboxTraits,
  type LegacyBoatClient,
  type ResizeDiskResult,
  type ResumeResult,
  type SandboxProvider,
} from "./providers/types.ts";
import { POOL_ROLE_LABEL } from "./providers/pool.ts";
import {
  ROBOTS_TXT,
  applySecurityHeaders,
  clientIpFromRequest,
  rateLimitedResponse,
  type AuthRateLimiter,
} from "./security.ts";
import {
  DEFAULT_AUTO_GROW_DISK,
  DEFAULT_MAX_PARKED_SANDBOXES,
  DEFAULT_PARKED_TTL_HOURS,
  effectiveProjectKlav,
  effectiveSecretsMode,
  hasAnyLlmProxy,
  resolveAutoGrowDiskConfig,
  resolveAutoKillRunawayConfig,
  resolveAutoUpsizeConfig,
  resolveKlavRouting,
  resolveProjectCiCache,
  resolveProviderPortVisibility,
  resolveVmHealthThresholds,
  type ProjectConfig,
  type ProjectKlavConfig,
  type ResolvedAutoGrowDiskConfig,
  type SentinelConfig,
} from "./config.ts";
import {
  DEFAULT_DISPATCH_TIMEOUT_MS,
  DEFAULT_SEND_ANSWER_MS,
  HubMcpHandler,
  formatRpcFailure,
  type HubAsleepRecordResult,
  type HubDelegatedFrom,
  type HubExternalPendingLaunchCompletion,
  type HubExternalPendingLaunchInput,
  type HubExternalPendingLaunchUpdate,
  type HubParkRequest,
  type HubSandboxPhase,
  type HubSleepingClosePolicy,
} from "./hub-mcp.ts";
import { HubMcpOAuthHandler } from "./hub-mcp-oauth.ts";
import { HubMcpGateway } from "./hub-mcp-gateway.ts";
import { HubProjectsWorkspace, applyProjectOverrideToShell, effectiveProjectConfig } from "./hub-projects.ts";
import { HubHandoffManager } from "./hub-handoff.ts";
import {
  HubPeerLinks,
  PEER_HANDOFF_UPLOAD_MAX_BYTES,
  declaredBodyTooLarge,
  isPeerScopedPath,
  privatePeerRoute,
  readBoundedBody,
} from "./hub-peer-links.ts";
import { HubPeerLinkHttpHandler, findProjectionTurnItem, type PeerThreadRead } from "./hub-peer-link-http.ts";
import { isChildThreadRow, isLiveThreadRow, parkBlocker, vmCloseBlocker, waitsOnPerson } from "./hub-park-guard.ts";
import { VmHealthMonitor, parseRunawayKilledDetail, type VmHealthSandbox } from "./hub-vm-health.ts";
import { DEFAULT_AUTO_KILL_RUNAWAY } from "./watchdog-runaway.ts";
import {
  ASLEEP_RECORDED_COMMANDS,
  applyThreadCommandToRow,
  asleepRecordRefusal,
  overlayQueuedCommands,
  type HubQueuedCommand,
} from "./hub-asleep-commands.ts";
import { HubStagedAttachmentStore } from "./hub-staged-store.ts";
import { HubTerminalManager, type TerminalBridge, type TerminalClientSocket, type TerminalRpcExit } from "./hub-terminals.ts";
import {
  CACHED_READ_STREAMS,
  CACHED_READ_TAGS,
  DEFAULT_MAX_CACHED_ASSET_BYTES,
  DEFAULT_MAX_CACHED_READ_BYTES,
  MAX_RECORDED_READS_PER_TAG,
  ThreadReadStore,
  attachmentsIn,
  fetchCapped,
  isStandaloneStreamValue,
  readKey,
  recordedPayload,
  remainingMs,
  replayPayload,
  type CachedAsset,
  type ThreadReads,
} from "./hub-read-cache.ts";
import { HubShellStore } from "./hub-shell-store.ts";
import {
  FLOW_CONTINUATION_COMMANDS,
  ProviderSetupRouter,
  ProviderStatusBook,
  keepNewestProviderVersions,
  mergeProviderCatalogMetadata,
  providerSetupBusyDetail,
  serverConfigT3Version,
  succeededSignIn,
  threadRunLoad,
  type VmRunLoad,
} from "./hub-providers.ts";
import { repositoryIdentityFor } from "./repository-identity.ts";
import { gitCheckoutFingerprint, type GitCheckoutOutcome } from "./repo-sync.ts";
import { remotePath as provisionRemotePath } from "./provision-bundle.ts";
import { defaultBranchOfRefs, fallbackVcsRefs, isVcsRefsResult, templateVcsRefs, type SharedProjectTemplateLookup } from "./vcs-refs.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  ATTACHMENT_UPLOAD_URL_TTL_MS,
  STAGED_ATTACHMENT_MAX_AGE_MS,
  StagedAttachmentLostError,
  isHubStagedAttachmentId,
  parseUploadRequest,
  replayUploadRequest,
  stagedAssetHeaders,
  stagedAttachmentId,
  type StagedAttachment,
} from "./hub-attachments.ts";
import {
  DEVICE_HUB_PREFIX,
  HubMediaProxy,
  MEDIA_GONE_CLOSE,
  MEDIA_RETRY_CLOSE,
  PREVIEW_STREAM_PREFIX,
  isMediaPath,
  mediaThreadId,
  newMediaWsData,
  withoutHubTicket,
  type HubMediaWsData,
  type MediaTarget,
  type PreviewStreamTuneOptions,
} from "./hub-media.ts";
import { HubPortGateway, PREVIEW_BOOTSTRAP_PATH, parseLoopbackPreviewUrl } from "./hub-port-gateway.ts";
import { HubTunnelProxy, PREVIEW_TUNNEL_PATH, type HubTunnelWsData } from "./hub-tunnel.ts";
import {
  USAGE_HOST_ID_PATH,
  UsageHarvestStore,
  VM_USAGE_ANTIGRAVITY_CACHE_PATH,
  VM_USAGE_CURSOR_CACHE_PATH,
  VM_USAGE_MODEL_RATES_PATH,
  VM_USAGE_OPENCODE_CACHE_PATH,
  VM_USAGE_SCAN_CACHE_PATHS,
  buildMergedUsageSummary,
  canonicalUsageSummaryInput,
  chooseUsagePricing,
  createOverrideRateTable,
  decodeAntigravityUsageCache,
  decodeCursorUsageCache,
  decodeOpenCodeUsageCache,
  decodeUsageScanCacheWithChanges,
  dedupeSharedAccountUsageParts,
  mergeUsageScanData,
  parseUsageRateTable,
  resolveModelAliases,
  type UsageScanData,
  namespaceUsagePartForSandbox,
  usagePartFromHarvest,
  withSavedUsage,
  usageFromProjections,
  validateUsageSummaryInput,
  type UsageHarvest,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
} from "./hub-usage.ts";
import {
  WRAPPED_USAGE_WINDOW,
  WrappedHarvestStore,
  buildWrappedModelCatalog,
  extractSpendFromUsageBuckets,
  extractWrappedFromProjection,
  hasWrappedData,
  hasWrappedSpend,
  isValidWrappedBackfillId,
  mergeWrappedHistories,
  validateWrappedHistory,
  type WrappedHistory,
  type WrappedHistoryPart,
} from "./hub-wrapped.ts";
import {
  SavedThreadFind,
  SavedThreadSearch,
  SearchAbortError,
  compareSearchMatches,
  dedupeSearchMatches,
  normalizeSearchQuery,
  type SearchMatch,
} from "./hub-search.ts";
import { HubSelfLink, rewriteSelfLinkId, SELF_LINK_HEADER, withoutSelfLinkForwarder } from "./hub-self-link.ts";
import { HubSharedPeerRpc } from "./hub-shared-peer-rpc.ts";
import { HubSharedPeers, SHARED_PEER_HEADER, withoutSharedPeerPorts } from "./hub-shared-peers.ts";
import {
  buildPlaceholderThread,
  failPlaceholderThread,
  isQueueableMessage,
  placeholderInputFrom,
  projectionFromShell,
  restoredShellRow,
  stripStoppedVmTasksFromProjection,
  stripStoppedVmTasksFromShell,
  wasStoppedMidRun,
  withHeldTurns,
  withStatusNotice,
  withPreparingRunProjection,
  withPreparingShell,
  withStoppedRunProjection,
  withStoppedRunShell,
  type HeldTurn,
  type PlaceholderInput,
  type StatusNotice,
} from "./hub-placeholder.ts";
import {
  applySettingsOverlay,
  applySettingsUpdate,
  describeSettingsUpdate,
  forwardableSettingsUpdate,
  hasStaleUsagePrompt,
  isEmptySettingsOverlay,
  isFullServerSettings,
  overlayReplayCalls,
  parseSettingsUpdate,
  providersWithCurrentUsageAccess,
  providersWithInstanceEnabled,
  recordSettingsUpdate,
  rewriteProjectIdsAndKeys,
  VM_SETTINGS_PATH,
  type SettingsUpdateInput,
} from "./hub-settings.ts";
import { isKlavSandboxId, klavGitScope, releaseVmForwarder, type KlavClient } from "./klav.ts";
import {
  HubWakeCooldownError,
  redactForLog,
  wakeBackoffMs,
  type HubWakeEvent,
  type HubWakeListener,
} from "./hub-wake.ts";
import {
  BakeCancelledError,
  createProjectSandbox,
  createSandboxOptionsForProject,
  shellQuote,
  type LifecycleManager,
  type WatchdogEventPayload,
} from "./lifecycle.ts";
import {
  DevinAuthCallbackBook,
  devinCallbackDeliveryNodeScript,
  parseDevinAuthorizationUrl,
  validateDevinCallbackUrl,
  type PendingDevinAuth,
} from "./hub-devin-auth.ts";
import { PROJECT_CLONE_DETAIL_MAX, bakeProgress, type BakeStep } from "./bake-progress.ts";
import {
  buildAutoProjectConfig,
  portableHomePath,
  portableServerConfig,
  projectBakeCommand,
  countsTowardHubLimit,
  type HubExpiredThreadRecord,
  type HubHeldTurnsRecord,
  type HubPendingLaunchRecord,
  type HubSandboxRecord,
  type HubWakeFailure,
  type StateStore,
} from "./state.ts";

type SelfUpdateStage = "downloading" | "installing";
type SelfUpdateResult = { targetVersion: string; method: "boot-service" };
type SelfUpdateRunResult = { result: SelfUpdateResult; versionChanged: boolean };
type SelfUpdateOutcome = ({ ok: true } & SelfUpdateRunResult) | { ok: false; reason: string };

/** Result of one in-place sandbox resize (stop, update size, resume the same sandbox). */
export type UpsizeResult =
  | {
      ok: true;
      sandboxId: string;
      previousSize: string;
      targetSize: string;
      upsizedAt: string;
      continuedThreadIds: string[];
      continueErrors: Record<string, string>;
    }
  | {
      ok: false;
      skipped: "not-found" | "already-target-size" | "already-upsized" | "invalid-phase" | "unsupported-provider" | "unsupported-resize";
      error?: string;
    };

/** Result of one persistent-disk growth (`growHubSandboxDisk`). */
export type DiskGrowResult =
  | {
      ok: true;
      sandboxId: string;
      previousDiskGiB: number;
      diskGiB: number;
      /** False when the provider reported the disk already at least the target size (nothing grew). */
      grew: boolean;
      diskGrownAt: string | null;
      /** `online`: grown without a restart. `stop-start`: the provider needed the VM stopped (`grow_needs_stop`). */
      mode: "online" | "stop-start";
      /** Running chats told about it (online), or chats continued after the restart (stop-start). */
      notifiedThreadIds: string[];
      notifyErrors: Record<string, string>;
    }
  | {
      ok: false;
      skipped?:
        | "not-found"
        | "disabled"
        | "unsupported-provider"
        | "invalid-phase"
        | "at-max-disk"
        | "held-back"
        | "busy"
        | "needs-stop-disabled";
      /** Set on a refusal: true when the provider refused it for good (plan or quota), so it is not retried. */
      permanent?: boolean;
      error?: string;
    };

/** One self-update round, shared by every request for its version while it is queued or running. */
interface SelfUpdateRun {
  stage: SelfUpdateStage | null;
  readonly listeners: Set<(stage: SelfUpdateStage) => void>;
  done: Promise<SelfUpdateOutcome>;
}
import { ensureT3Project } from "./t3rpc.ts";
import { compareT3Versions, normalizeT3Version, sameT3Version } from "./t3-release.ts";
import {
  AT_RISK_KEEP_MS,
  WorkRescue,
  describeUnsavedWorkReport,
  parseUnsavedWorkReport,
  reconcileUnsavedWork,
  type UnsavedWork,
  type UnsavedWorkReport,
} from "./work-rescue.ts";

export interface HubWsData {
  /** Owning environment id in a multi-environment Sentinel process. */
  envId?: string;
  kind: "hub";
  clientId: string;
  /** Client opted into T3's `frameParts=1` chunking protocol for large RPC frames. */
  frameParts?: boolean;
  /** Streams this downstream client is subscribed to locally on the Hub: String(id) -> { rawId, tag, payload? }. */
  localStreams: Map<string, { rawId: string | number; tag: string; payload?: unknown }>;
  /** Active upstream-forwarded RPC requests owned by this client: String(clientReqId) -> { sandboxId, upReqId }. */
  upstreamRequests: Map<string, { sandboxId: string; upReqId: string }>;
}

/** Data of any socket the Hub upgrades: its RPC socket, media socket, or native preview tunnel socket. */
export type HubSocketData = HubWsData | HubMediaWsData | HubTunnelWsData;
export type { HubMediaWsData } from "./hub-media.ts";
export type { HubTunnelWsData } from "./hub-tunnel.ts";

/** An event stream the Hub opens on every open VM bridge for one client request. */
interface FanoutStream {
  rawId: string | number;
  tag: string;
  payload: unknown;
  /** sandboxId -> upstream request id on that VM. */
  upstream: Map<string, string>;
}

/** A client's merged `subscribeDiscoveredLocalServers` stream, fanned out to every running VM. */
interface DiscoveredServersStream {
  rawId: string | number;
  payload: unknown;
  /** sandboxId -> upstream request id on that VM. */
  upstream: Map<string, string>;
}

interface RpcClientFrame {
  _tag: "Request" | "Ack" | "Interrupt" | "Ping" | "Pong" | string;
  id?: string | number;
  requestId?: string | number;
  tag?: string;
  payload?: unknown;
  headers?: unknown;
}

interface RpcServerFrame {
  _tag: "Chunk" | "Exit" | "Pong" | "Ping" | "Defect" | string;
  requestId?: string | number;
  values?: unknown[];
  exit?: { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown };
  defect?: unknown;
}

interface PendingUpstreamCall {
  resolve?: (exit: TerminalRpcExit) => void;
  onChunk?: (values: unknown[]) => void;
  clientWs?: TerminalClientSocket;
  clientReqId?: string | number;
  vmProjectId?: string;
  hubProjectId?: string;
  /** Rewrites every VM project id this sandbox may use (its primary project plus promoted-project aliases). */
  rewriteToHub?: (value: unknown) => unknown;
  tag?: string;
  /** Called with the upstream Exit before it is relayed to the client; it may replace a Success `value`. */
  onExit?: (exit: TerminalRpcExit) => void;
  /** Called instead of failing the client's request when the VM connection is lost before the call ends. */
  onLost?: (detail: "Sandbox stopped" | "Upstream VM disconnected") => void;
  /** Sees each chunk's values before they are relayed to the client; it may replace entries of `values`. */
  onValues?: (values: unknown[]) => void;
}

/**
 * A chat the Hub answered at once while its VM boots. The Hub serves the thread's placeholder until
 * the thread exists on the VM, then hands its streams over; commands for it wait on `ready`.
 */
interface PendingThreadLaunch {
  record: HubPendingLaunchRecord;
  /** The VM's shell already lists the thread (a launch resumed after a Hub restart): don't send it again. */
  seenOnVm: boolean;
  /** Set when the chat is archived or deleted while booting: the VM is destroyed once it exists. */
  cancelled: boolean;
  /** Settles when the thread exists on its VM; rejects when the launch fails or is cancelled. */
  ready: Promise<HubSandboxRecord>;
  resolveReady: (sb: HubSandboxRecord) => void;
  rejectReady: (err: Error) => void;
}

/** A thread stream the Hub serves itself while the thread's VM is booting, asleep or waking. */
interface LocalThreadSub {
  ws: ServerWebSocket<HubWsData>;
  reqId: string | number;
  payload: unknown;
  headers: unknown;
  /** False when the Hub sent only `synchronized` (the client keeps its own cached copy). */
  servedSnapshot: boolean;
}

/** Commands that close a chat; for a chat still booting (or whose VM failed to start) they cancel the launch. */
const CLOSING_COMMANDS = new Set(["thread.archive", "thread.delete", "thread.settle", "thread.auto-settle"]);

/** Boat refuses a resume while its stop is still snapshotting the VM. */
const isSandboxStoppingError = (err: unknown): boolean =>
  (err instanceof Error ? err.message : String(err)).includes("sandbox_stopping");

/** Commands that only record what the user did; answered at once and sent once the VM is up. */
const BOOKKEEPING_COMMANDS = new Set([
  "thread.visit",
  "thread.mark-unread",
  "thread.pin",
  "thread.unpin",
  "thread.pin.reorder",
  "thread.active.reorder",
  "thread.tag.set",
  "thread.snooze",
  "thread.unsnooze",
]);

/**
 * Commands on T3's queued runs (edit, remove, "Send now", reorder, resume, promote to steer). For a
 * chat whose messages the Hub holds while its VM wakes, the Hub applies them to the held messages.
 */
const QUEUED_RUN_COMMANDS = new Set([
  "queued-run.edit",
  "queued-run.cancel",
  "queued-run.start",
  "queued-run.reorder",
  "queue.resume",
  "queued-message.promote-to-steer",
]);

/** How sending one held message to its up VM ended. */
type HeldSendOutcome = { ok: true; bridge: HubVmBridge } | { ok: false; closed: boolean; reason: string };

/** Commands that send the user's message (a new turn, or a follow-up queued behind one). */
const TURN_COMMANDS = new Set(["message.dispatch", "thread.turn.start"]);

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);
const STRIP_RESPONSE_HEADERS = new Set([...HOP_BY_HOP, "content-encoding", "content-length"]);

const THREAD_ROUTED_METHODS = new Set([
  "orchestration.subscribeThread",
  "orchestration.getThreadProjection",
  "orchestration.getTurnDiff",
  "orchestration.getFullThreadDiff",
  "orchestration.getTurnItem",
  "orchestration.stopWorkflow",
  "orchestration.forceStopThread",
  "orchestration.subscribeCommandOutput",
  "orchestration.getThreadFamily",
  "orchestration.getWorktreeThreadIds",
  "orchestration.getWorkflowScript",
  "orchestration.getNativeChildWork",
]);

const WORKSPACE_ROUTED_PREFIXES = ["vcs.", "git.", "projects.", "review.", "workspace."];

/**
 * Event streams every chat VM publishes for its own chats only: the Hub merges them from every open
 * VM. Preview events carry their `threadId` and that VM's `serverEpoch`, and the app keeps both per chat.
 */
const FANOUT_SUBSCRIPTIONS = new Set(["subscribePreviewEvents"]);

/** Sign-out RPCs (`{ instanceId }` payload); a successful one forgets the stored provider session. */
const PROVIDER_LOGOUT_METHODS = new Set(["provider.auth.logout", "server.logoutAcpRegistry"]);

/**
 * Provider setup streams the Settings → Providers panel opens on every visit. With no VM running
 * the Hub answers them with an idle snapshot; a VM bridge that opens later takes them over.
 */
const PROVIDER_SETUP_STREAMS = new Set(["provider.install.subscribe", "provider.auth.subscribe", "provider.chatgpt.handoff.subscribe"]);
/** Provider setup commands routed onto a VM chosen for that provider flow. */
const PROVIDER_SETUP_COMMANDS = new Set([
  "provider.auth.start",
  "provider.auth.respond",
  "provider.auth.complete",
  "provider.auth.cancel",
  "provider.auth.removeMethod",
  "provider.auth.logout",
  "provider.install.start",
  "provider.install.cancel",
  "provider.install.remove",
]);
const NO_VM_PROVIDER_SETUP_DETAIL =
  "Provider setup runs inside a Boat chat VM, and none is running. Start a thread on Boat, then try again.";

const KEEP_OPEN_SUBSCRIPTIONS = new Set([
  "scheduledTasks.subscribe",
  "subscribeDeviceState",
  "subscribeDiscoveredLocalServers",
  "subscribeResourceTelemetry",
  "pullRequests.subscribeRefreshes",
  "workflows.subscribe",
  "workflows.counts",
  "pullRequests.subscribeLinkedThreadRefreshes",
]);

interface WorktreeSetupStageState {
  id: "fetch" | "checkout" | "submodules" | "setup-script" | "agent";
  status: "pending" | "running" | "done" | "skipped" | "warning" | "failed";
  startedAt: string | null;
  endedAt: string | null;
  percent: number | null;
  detail: string | null;
  tail: string[];
}

interface WorktreeSetupSnapshotState {
  threadId: string;
  phase: "running" | "done" | "failed" | "cancelled";
  startedAt: string;
  endedAt: string | null;
  branch: string | null;
  baseRef: string | null;
  worktreePath: string | null;
  setupScript: null;
  stages: WorktreeSetupStageState[];
  error: string | null;
  sequence: number;
}

interface ProjectCloneSnapshotState {
  projectId: string;
  remoteUrl: string;
  destinationPath: string;
  repository: null;
  phase: "running" | "done" | "failed" | "cancelled";
  stage: "connecting" | "counting" | "receiving" | "resolving" | "checkout";
  percent: number | null;
  detail: string | null;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
  sequence: number;
}

/** One background bake behind a clone snapshot; only the run in `projectCloneRuns` may write its snapshot. */
interface ProjectCloneRun {
  projectKey: string;
  /** Aborting it cancels the bake (see `LifecycleManager.bake`'s `signal`). */
  controller: AbortController;
  ticker: ReturnType<typeof setInterval> | null;
  step: BakeStep | null;
  stepStartedAt: number;
  stage: ProjectCloneSnapshotState["stage"];
  percent: number;
}

/**
 * Persistent WebSocket bridge from the Hub to a single live Boat VM's `t3 serve`.
 * - Subscribes to `orchestration.subscribeShell` and pushes merged deltas to the Hub.
 * - Multiplexes arbitrary unary and streaming RPC requests from any connected T3 client.
 * - Rewrites `vmProjectId <-> hubProjectId` transparently on every frame.
 */
export class HubVmBridge implements TerminalBridge {
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reqCounter = 0;
  private readonly pending = new Map<string, PendingUpstreamCall>();
  private readonly openWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private readonly shellReqId = "hub-shell";
  /** Persistent `subscribeServerConfig` stream: the VM publishes corrected provider status after boot on it. */
  private readonly configReqId = "hub-config";
  /** Latest `providerStatuses` list seen on the current connection; overrides the (possibly stale) boot snapshot. */
  private latestProviders: unknown[] | null = null;

  constructor(
    public sandbox: HubSandboxRecord,
    private readonly onShellItems: (sandboxId: string, items: unknown[]) => void,
    private readonly onUrlTokenIssued: (sandboxId: string, token: string) => void,
    private readonly onTemplatesHarvested: (
      sandbox: HubSandboxRecord,
      templates: { serverConfig?: Record<string, unknown>; lifecycleEvents?: unknown[]; vcsRefs?: unknown },
    ) => void,
    private readonly onProviderStatuses: (sandboxId: string, providers: unknown[]) => void = () => {},
    private readonly onOpen: (sandboxId: string) => void = () => {},
    private readonly opts: {
      /** Delay before each reconnect. */
      reconnectMs?: () => number;
      /** A connection attempt closed before it opened; `failures` counts them since the last open. */
      onConnectFailure?: (sandboxId: string, failures: number) => void;
      /** The upstream connection closed (including a deliberate stop); OAuth callbacks bound to it end here. */
      onClose?: (sandboxId: string, bridge: HubVmBridge) => void;
    } = {},
  ) {}

  /** Connection attempts that closed before opening, since the last open. */
  private connectFailures = 0;

  /**
   * Points the bridge at a new endpoint for the same VM (its port was exposed again) and, unless it is
   * open, connects to it now. Callers waiting for it to open keep waiting.
   */
  retarget(sandbox: HubSandboxRecord): void {
    this.sandbox = sandbox;
    if (this.closed || this.isOpen()) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const stale = this.ws;
    this.ws = null;
    try {
      stale?.close();
    } catch {
      // ignore
    }
    this.connect();
  }

  start(): void {
    this.closed = false;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const waiter of this.openWaiters.splice(0)) {
      waiter.reject(new Error("VM bridge stopped"));
    }
    if (this.pending.has(this.configReqId)) {
      this.sendRaw({ _tag: "Interrupt", requestId: this.configReqId });
    }
    for (const [upId, call] of this.pending) {
      this.pending.delete(upId);
      if (call.resolve) {
        call.resolve({ _tag: "Failure", cause: hubDefectCause("Sandbox stopped") });
      } else if (call.onLost && call.clientWs && call.clientReqId !== undefined) {
        call.clientWs.data.upstreamRequests.delete(String(call.clientReqId));
        call.onLost("Sandbox stopped");
      } else if (call.clientWs && call.clientReqId !== undefined) {
        sendRpcExitFailure(call.clientWs, call.clientReqId, "Sandbox stopped");
      }
    }
    this.opts.onClose?.(this.sandbox.sandboxId, this);
    if (this.ws) {
      try {
        this.ws.close(1000, "hub bridge closed");
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  waitUntilOpen(timeoutMs = 20_000): Promise<void> {
    if (this.isOpen()) return Promise.resolve();
    if (this.closed) return Promise.reject(new Error("VM bridge closed"));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.openWaiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this.openWaiters.splice(idx, 1);
        reject(new Error(`Timed out connecting to Boat VM ${this.sandbox.sandboxId}`));
      }, timeoutMs);
      const wrappedResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.openWaiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  private connect(): void {
    if (this.closed || this.sandbox.phase !== "running") return;
    const wsBase = this.sandbox.upstreamUrl.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
    const targetUrl = `${wsBase}/ws?orchestrationProtocol=2`;

    const ws = new WebSocket(targetUrl, {
      headers: { ...(this.sandbox.upstreamHeaders ?? {}), authorization: `Bearer ${this.sandbox.upstreamToken}` },
    } as unknown as string[]);
    this.ws = ws;

    let opened = false;
    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      opened = true;
      this.connectFailures = 0;
      for (const waiter of this.openWaiters.splice(0)) {
        waiter.resolve();
      }

      // Subscribe to this VM's orchestration shell stream
      this.pending.set(this.shellReqId, {
        onChunk: (values) => {
          this.sendRaw({ _tag: "Ack", requestId: this.shellReqId });
          this.onShellItems(this.sandbox.sandboxId, values);
        },
      });
      this.sendRaw({
        _tag: "Request",
        id: this.shellReqId,
        tag: "orchestration.subscribeShell",
        payload: {},
        headers: [],
      });

      // Keep upstream connection warm
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.isOpen()) this.sendRaw({ _tag: "Ping" });
      }, 25_000);

      // Follow this VM's ServerConfig stream for the life of the connection, and harvest
      // real ServerConfig / lifecycle / vcsRefs in background from its first snapshot.
      const firstConfig = this.subscribeServerConfig();
      void this.harvestTemplates(ws, firstConfig);

      this.onOpen(this.sandbox.sandboxId);
    });

    ws.addEventListener("message", (ev) => {
      if (this.ws !== ws || typeof ev.data !== "string") return;
      for (const frame of decodeRpcFrames<RpcServerFrame>(ev.data)) {
        this.handleServerFrame(frame);
      }
    });

    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.opts.onClose?.(this.sandbox.sandboxId, this);
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      // Fail any in-flight calls on disconnect
      for (const [upId, call] of this.pending) {
        this.pending.delete(upId);
        if (upId === this.shellReqId) continue;
        if (upId === this.configReqId) {
          // Settle a still-waiting first-snapshot promise; reconnect re-subscribes
          call.resolve?.({ _tag: "Failure", cause: hubDefectCause("Upstream VM disconnected") });
          continue;
        }
        if (call.resolve) {
          call.resolve({ _tag: "Failure", cause: hubDefectCause("Upstream VM disconnected") });
        } else if (call.onLost && call.clientWs && call.clientReqId !== undefined) {
          call.clientWs.data.upstreamRequests.delete(String(call.clientReqId));
          call.onLost("Upstream VM disconnected");
        } else if (call.clientWs && call.clientReqId !== undefined) {
          sendRpcExitFailure(call.clientWs, call.clientReqId, "Upstream VM disconnected");
        }
      }
      if (!this.closed && this.sandbox.phase === "running") {
        this.reconnectTimer = setTimeout(() => this.connect(), this.opts.reconnectMs?.() ?? 2_000);
        if (!opened) this.opts.onConnectFailure?.(this.sandbox.sandboxId, ++this.connectFailures);
      }
    });

    ws.addEventListener("error", () => {
      // close handler follows
    });
  }

  /**
   * Opens the persistent `subscribeServerConfig` stream on the current connection. Every chunk is
   * Acked. Resolves with the first `snapshot` config, or null if none arrives within 10s or the
   * stream ends first. Later `providerStatuses` items (T3 publishes the real check result after
   * booting from its on-disk cache) go to `onProviderStatuses`.
   */
  private subscribeServerConfig(): Promise<Record<string, unknown> | null> {
    this.latestProviders = null;
    return new Promise((resolve) => {
      let settled = false;
      const settle = (cfg: Record<string, unknown> | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(cfg);
      };
      const timer = setTimeout(() => settle(null), 10_000);
      this.pending.set(this.configReqId, {
        onChunk: (values) => {
          this.sendRaw({ _tag: "Ack", requestId: this.configReqId });
          for (const raw of values) {
            if (!raw || typeof raw !== "object") continue;
            const item = raw as { type?: unknown; config?: unknown; payload?: unknown };
            if (item.type === "snapshot" && item.config && typeof item.config === "object") {
              const config = item.config as Record<string, unknown>;
              if (!settled) {
                settle(config);
              } else if (Array.isArray(config.providers)) {
                this.handleProviderStatuses(config.providers);
              }
            } else if (item.type === "providerStatuses") {
              const providers = (item.payload as { providers?: unknown } | undefined)?.providers;
              if (Array.isArray(providers)) this.handleProviderStatuses(providers);
            }
          }
        },
        // Stream ended (Exit) or bridge stopped before a snapshot arrived
        resolve: () => settle(null),
      });
      this.sendRaw({
        _tag: "Request",
        id: this.configReqId,
        tag: "subscribeServerConfig",
        payload: { workspaceSnapshotsOnDemand: true },
        headers: [],
      });
    });
  }

  private handleProviderStatuses(providers: unknown[]): void {
    this.latestProviders = providers;
    this.onProviderStatuses(this.sandbox.sandboxId, providers);
  }

  private async harvestTemplates(
    ws: WebSocket,
    firstConfig: Promise<Record<string, unknown> | null>,
  ): Promise<void> {
    try {
      const templates: { serverConfig?: Record<string, unknown>; lifecycleEvents?: unknown[]; vcsRefs?: unknown } = {};
      const snapshot = await firstConfig;
      if (this.ws !== ws) return; // reconnected meanwhile; the new connection harvests again
      if (snapshot) {
        templates.serverConfig = snapshot;
      } else {
        const cfg = await this.callUnary("server.getConfig", {});
        if (cfg._tag === "Success" && cfg.value && typeof cfg.value === "object") {
          templates.serverConfig = cfg.value as Record<string, unknown>;
        }
      }
      // Capture first lifecycle event chunk
      const lifecycle = await this.captureFirstChunk("subscribeServerLifecycle", {});
      if (lifecycle && lifecycle.length > 0) {
        templates.lifecycleEvents = lifecycle;
      }
      if (this.ws !== ws) return;
      // A live status published while harvesting is newer than the boot snapshot
      if (templates.serverConfig && this.latestProviders) {
        templates.serverConfig = { ...templates.serverConfig, providers: this.latestProviders };
      }
      this.onTemplatesHarvested(this.sandbox, templates);
    } catch {
      // non-fatal background harvest
    }
  }

  private captureFirstChunk(tag: string, payload: unknown): Promise<unknown[] | null> {
    return new Promise((resolve) => {
      if (!this.isOpen()) return resolve(null);
      const upReqId = `hub-cap-${++this.reqCounter}`;
      const timer = setTimeout(() => {
        this.pending.delete(upReqId);
        this.sendRaw({ _tag: "Interrupt", requestId: upReqId });
        resolve(null);
      }, 10_000);
      this.pending.set(upReqId, {
        onChunk: (values) => {
          clearTimeout(timer);
          this.pending.delete(upReqId);
          this.sendRaw({ _tag: "Interrupt", requestId: upReqId });
          resolve(values);
        },
        resolve: () => {
          clearTimeout(timer);
          resolve(null);
        },
      });
      this.sendRaw({ _tag: "Request", id: upReqId, tag, payload, headers: [] });
    });
  }

  /**
   * The VM's thread rows as it lists them now (delegated children included), from a one-off
   * `orchestration.subscribeShell`; null when no complete snapshot arrives in time. Only a full
   * snapshot counts: neither the one that only resolves repository identity nor a trimmed one.
   */
  readShellThreads(timeoutMs: number): Promise<Array<Record<string, unknown>> | null> {
    return new Promise((resolve) => {
      if (!this.isOpen()) return resolve(null);
      const upReqId = `hub-shell-read-${++this.reqCounter}`;
      const finish = (rows: Array<Record<string, unknown>> | null) => {
        clearTimeout(timer);
        if (this.pending.delete(upReqId)) this.sendRaw({ _tag: "Interrupt", requestId: upReqId });
        resolve(rows);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      this.pending.set(upReqId, {
        onChunk: (values) => {
          for (const raw of values) {
            const item = raw as { kind?: unknown; snapshot?: { threads?: unknown } } | null;
            if (!item || item.kind !== "snapshot" || !item.snapshot || typeof item.snapshot !== "object") continue;
            if ("resolvedRepositoryIdentityRoots" in item || "olderSettled" in item.snapshot) continue;
            const threads = item.snapshot.threads;
            return finish(Array.isArray(threads) ? (threads.filter((t) => t && typeof t === "object") as Array<Record<string, unknown>>) : null);
          }
        },
        resolve: () => finish(null),
      });
      this.sendRaw({ _tag: "Request", id: upReqId, tag: "orchestration.subscribeShell", payload: {}, headers: [] });
    });
  }

  callUnary(tag: string, payload: unknown, timeoutMs = 60_000, signal?: AbortSignal): Promise<TerminalRpcExit> {
    return new Promise((resolve) => {
      if (!this.isOpen()) {
        return resolve({ _tag: "Failure", cause: hubDefectCause("VM not connected") });
      }
      if (signal?.aborted) {
        return resolve({ _tag: "Failure", cause: hubDefectCause(`${tag} interrupted`) });
      }
      const upReqId = `hub-u-${++this.reqCounter}`;
      let settled = false;
      const finish = (exit: TerminalRpcExit) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(exit);
      };
      const onAbort = () => {
        if (this.pending.delete(upReqId)) this.sendRaw({ _tag: "Interrupt", requestId: upReqId });
        finish({ _tag: "Failure", cause: hubDefectCause(`${tag} interrupted`) });
      };
      const timer = setTimeout(() => {
        this.pending.delete(upReqId);
        this.sendRaw({ _tag: "Interrupt", requestId: upReqId });
        finish({ _tag: "Failure", cause: hubDefectCause(`${tag} timed out`) });
      }, timeoutMs);
      this.pending.set(upReqId, {
        tag,
        resolve: (exit) => {
          this.pending.delete(upReqId);
          finish(exit);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.sendRaw({ _tag: "Request", id: upReqId, tag, payload, headers: [] });
    });
  }

  forwardToClient(
    clientWs: TerminalClientSocket,
    clientReqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown = [],
    onExit?: PendingUpstreamCall["onExit"],
    onLost?: PendingUpstreamCall["onLost"],
    onValues?: PendingUpstreamCall["onValues"],
  ): string {
    const upReqId = `hub-f-${++this.reqCounter}`;
    const rewrittenPayload = rewriteSandboxProjectIds(payload, this.sandbox, "to-vm");
    this.pending.set(upReqId, {
      clientWs,
      clientReqId,
      vmProjectId: this.sandbox.vmProjectId,
      hubProjectId: this.sandbox.hubProjectId,
      rewriteToHub: (value) => rewriteSandboxProjectIds(value, this.sandbox, "to-hub"),
      tag,
      onExit,
      onLost,
      onValues,
    });
    clientWs.data.upstreamRequests.set(String(clientReqId), { sandboxId: this.sandbox.sandboxId, upReqId });
    this.sendRaw({ _tag: "Request", id: upReqId, tag, payload: rewrittenPayload, headers });
    return upReqId;
  }

  sendAck(upReqId: string): void {
    this.sendRaw({ _tag: "Ack", requestId: upReqId });
  }

  sendInterrupt(upReqId: string): void {
    this.pending.delete(upReqId);
    this.sendRaw({ _tag: "Interrupt", requestId: upReqId });
  }

  /**
   * Opens a stream the Hub consumes itself: each chunk is acked here, then handed to `onValues`.
   * `onEnd` runs once when the VM ends it or the connection goes away (not after `sendInterrupt`).
   */
  openStream(
    tag: string,
    payload: unknown,
    onValues: (values: unknown[]) => void,
    onEnd: (exit?: TerminalRpcExit, transportFailure?: boolean) => void,
  ): string {
    const upReqId = `hub-s-${++this.reqCounter}`;
    this.pending.set(upReqId, {
      tag,
      onChunk: (values) => {
        this.sendRaw({ _tag: "Ack", requestId: upReqId });
        onValues(values);
      },
      resolve: (exit) => onEnd(exit, exit._tag === "Failure" && isHubTransportFailure(exit.cause)),
    });
    this.sendRaw({ _tag: "Request", id: upReqId, tag, payload, headers: [] });
    return upReqId;
  }

  private sendRaw(frame: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(frame));
      } catch {
        // ignore send errors on closing socket
      }
    }
  }

  private handleServerFrame(frame: RpcServerFrame): void {
    if (frame._tag === "Ping") {
      this.sendRaw({ _tag: "Pong" });
      return;
    }
    if (frame._tag === "Pong") return;

    const reqId = frame.requestId !== undefined ? String(frame.requestId) : undefined;
    if (!reqId) return;
    const call = this.pending.get(reqId);
    if (!call) return;

    if (frame._tag === "Chunk" && Array.isArray(frame.values)) {
      if (call.onChunk) {
        call.onChunk(frame.values);
        return;
      }
      if (call.onValues) {
        try {
          call.onValues(frame.values);
        } catch (err) {
          console.warn("[hub] upstream chunk hook failed:", err instanceof Error ? err.message : err);
        }
      }
      if (call.clientWs && call.clientReqId !== undefined) {
        const rewritten = call.rewriteToHub ? call.rewriteToHub(frame.values) : frame.values;
        sendRpcFrame(call.clientWs, { _tag: "Chunk", requestId: call.clientReqId, values: rewritten });
      }
      return;
    }

    if (frame._tag === "Exit" && frame.exit) {
      this.pending.delete(reqId);
      if (call.resolve) {
        call.resolve(frame.exit);
        return;
      }
      if (call.onExit) {
        try {
          call.onExit(frame.exit);
        } catch (err) {
          console.warn("[hub] upstream exit hook failed:", err instanceof Error ? err.message : err);
        }
      }
      if (call.clientWs && call.clientReqId !== undefined) {
        call.clientWs.data.upstreamRequests.delete(String(call.clientReqId));
        let exit: { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown } = frame.exit;
        if (exit._tag === "Success") {
          // Track asset/upload URL tokens issued by this VM so HTTP GET /api/assets & POST /api/attachments route back to it
          this.inspectIssuedTokens(call.tag, exit.value);
          if (call.rewriteToHub) {
            exit = {
              _tag: "Success",
              value: call.rewriteToHub(exit.value),
            };
          }
        }
        sendRpcFrame(call.clientWs, { _tag: "Exit", requestId: call.clientReqId, exit });
      }
    }
  }

  private inspectIssuedTokens(tag: string | undefined, value: unknown): void {
    for (const token of issuedUrlTokens(tag, value)) this.onUrlTokenIssued(this.sandbox.sandboxId, token);
  }
}

/** URL tokens in an upload or asset URL a VM issued, so `/api/assets/<token>` and uploads route back to it. */
export function issuedUrlTokens(tag: string | undefined, value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  const obj = value as Record<string, unknown>;
  const tokens: string[] = [];
  const urlStr =
    (typeof obj.relativeUrl === "string" && obj.relativeUrl) ||
    (typeof obj.uploadUrl === "string" && obj.uploadUrl) ||
    (typeof obj.url === "string" && obj.url) ||
    null;
  const m = urlStr ? /\/api\/(?:attachments\/upload|assets)\/([^/?#]+)/.exec(urlStr) : null;
  if (m?.[1]) tokens.push(m[1]);
  if (tag === "assets.createUrl" && typeof obj.token === "string") tokens.push(obj.token);
  return tokens;
}

/**
 * Single-Environment Hub Multiplexer (`https://boat.<domain>`):
 * Presents ONE T3 Code Environment containing all configured projects and dynamically spawns
 * 1 fresh, isolated Boat VM per chat thread (unlimited parallel sandboxes behind 1 Environment!).
 * Destroys each VM when its chat is archived or deleted; parks it (stopped, kept in the sidebar) when settled.
 */
/** What a sleeping chat shows about its VM's wake; `error` is the redacted failure reason. */
type WakeStatus = { phase: "waking" } | { phase: "failed"; error: string; retryAfter: string | null };

/** A wake that failed; its message is already redacted and safe to send to a client. */
class HubWakeFailedError extends Error {
  override name = "HubWakeFailedError";
}

/** A parked VM that cannot wake because the Hub is at `maxSandboxes`; no wake was started. */
class HubParkedCapacityError extends Error {
  override name = "HubParkedCapacityError";
}

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
/** Default time a parked VM is kept before retiring its Boat sandbox and marking its chat read only. */
const DEFAULT_PARKED_TTL_MS = DEFAULT_PARKED_TTL_HOURS * HOUR_MS;

function formatParkedDuration(ms: number): string {
  if (ms >= DAY_MS && ms % DAY_MS === 0) {
    const days = ms / DAY_MS;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (ms >= HOUR_MS) {
    const hours = ms / HOUR_MS;
    const rounded = Math.round(hours * 10) / 10;
    return `${rounded} ${rounded === 1 ? "hour" : "hours"}`;
  }
  const mins = Math.max(1, Math.round(ms / 60_000));
  return `${mins} ${mins === 1 ? "minute" : "minutes"}`;
}

function expiredNoticeFor(
  record: Pick<HubExpiredThreadRecord, "reason" | "ttlHours"> | undefined,
  fallbackTtlMs: number,
): string {
  const tail = "so the chat is read only. Its history stays here; start a new chat to continue the work.";
  switch (record?.reason) {
    case "parked-limit":
      return `This chat's parked VM was retired to stay within the parked VM limit, ${tail}`;
    case "data-expired":
      return `This chat's VM disk expired in Boat, ${tail}`;
    case "gone-remotely":
      return `This chat's parked VM is no longer available, ${tail}`;
    case "parked-14-days":
      return `This chat's VM expired after 14 days settled, ${tail}`;
    default: {
      const ttlMs = typeof record?.ttlHours === "number" && record.ttlHours > 0 ? record.ttlHours * HOUR_MS : fallbackTtlMs;
      return `This chat's VM expired after ${formatParkedDuration(ttlMs)} settled, ${tail}`;
    }
  }
}

const PARKED_NOTICE =
  "This chat is settled and its VM is parked. Unsettle it or send a message to wake the VM and continue.";
const SLEEPING_RPC_DETAIL =
  "This chat's VM is asleep, so it cannot answer this. Send a message to wake it.";
const SLEEPING_NOTICE = "This chat's VM is asleep. Sending a message wakes it.";
const WAKING_NOTICE = "Waking this chat's VM. Queued messages are sent once it is up.";
const DELIVERY_FAILED_NOTICE =
  "This chat's VM did not take a queued message, so it and the ones after it were not sent. Send a message to continue.";
/** Bookkeeping commands kept per sleeping chat for its next wake; the oldest go past this many. */
const MAX_HELD_BOOKKEEPING = 50;
const PARKED_RPC_DETAIL =
  "This chat is settled and its VM is parked, so it cannot answer this. Unsettle the chat or send a message to wake it.";
/** How long a watchdog's report of unsaved work describes its VM; copying a large bundle takes minutes. */
const UNSAVED_REPORT_FRESH_MS = 5 * 60_000;
const IDLE_SLEEP_REASON = "Paused after inactivity (idle timeout)";
const SETTLED_PARK_SLEEP_REASON = "Settled (all chats settled; VM parked)";
const MCP_SETTLED_PARK_SLEEP_REASON = "Settled via MCP (VM parked)";

function parkSleepReason(request: HubParkRequest): string {
  if (request.stoppedThreadId !== undefined) return "Stopped (delegated task stopped; VM parked)";
  return request.trigger.startsWith("MCP t3_thread_organize") ? MCP_SETTLED_PARK_SLEEP_REASON : SETTLED_PARK_SLEEP_REASON;
}

interface HubSleepState {
  parkedAt: string | null;
  sleepingSince: string | null;
  sleepReason: string | null;
}

/**
 * The provider refused the resume request itself (typed, or an HTTP 4xx such as Boat rejecting a size),
 * so resuming again at another size is safe. Failures after an accepted resume are not refusals.
 */
function isResumeRefusal(err: unknown): boolean {
  if (err instanceof ResumeRejectedError) return true;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
}

export interface HubUsageBackfillResult {
  ok: boolean;
  total: number;
  harvested: number;
  reparked: number;
  failed: number;
  results: Array<{
    sandboxId: string;
    harvested: boolean;
    reparked: boolean;
    error: string | null;
  }>;
}

export class HubServer {
  private readonly auth = new SlotAuth();
  private readonly bridges = new Map<string, HubVmBridge>();
  private readonly clients = new Set<ServerWebSocket<HubWsData>>();
  private readonly threadToSandbox = new Map<string, string>();
  private readonly worktreeToSandbox = new Map<string, string>();
  /** Each active chat's sidebar row; stored on disk (`shellStore`) while the chat has a sandbox. */
  private readonly threadShells = new Map<string, Record<string, unknown>>();
  /** Each VM's latest provider report; keeps a less informed VM from erasing another's confirmed status. */
  private readonly providerBook = new ProviderStatusBook();
  /** The VM each client's provider setup flow runs on, per instance. */
  private readonly providerSetupRouter = new ProviderSetupRouter();
  private readonly devinAuthCallbacks: DevinAuthCallbackBook;
  /** Provider setup streams forwarded per client socket, so a flow that moves VM takes them along. */
  private readonly providerStreams = new WeakMap<
    ServerWebSocket<HubWsData>,
    Map<string, { rawId: string | number; tag: string; payload: unknown; headers: unknown; instanceId: string }>
  >();
  /** `${sandboxId}\0${instanceId}\0${flowId}` of sign-ins already captured. */
  private readonly capturedSignIns = new Set<string>();
  private readonly shellStore: HubShellStore;
  private readonly inFlightSpawns = new Map<string, Promise<HubSandboxRecord>>();
  private readonly inFlightWakes = new Map<string, Promise<HubSandboxRecord>>();
  private readonly inFlightSleeps = new Map<string, Promise<void>>();
  private readonly inFlightUpsizes = new Map<string, Promise<UpsizeResult>>();
  /** Single in-flight MCP provider catalog refresh; concurrent capabilities calls share it. */
  private mcpProviderRefresh: Promise<void> | null = null;
  /**
   * Upsizes the provider refused (for good) or that failed (until `retryAtMs`), by sandbox: automatic
   * upsizes to that size are not tried meanwhile, as each try pauses the VM. A forced (Control API) one still is.
   */
  private readonly failedUpsizes = new Map<string, { targetSize: string; reason: string; retryAtMs: number }>();
  /**
   * Upsizes under way, by sandbox. `continueThreadIds`: the chats the Hub will continue once the VM is
   * up (served `preparing` meanwhile); one leaves when its continue was sent, refused or stopped.
   */
  private readonly upsizeProgress = new Map<
    string,
    {
      fromSize: string;
      toSize: string;
      trigger: string;
      continueThreadIds: Set<string>;
      /** `disk`: a disk growth the provider can only apply stopped (stop, grow, start), shown as such. */
      kind?: "size" | "disk";
    }
  >();
  /** Disk growths under way, by sandbox: simultaneous `disk-pressure` reports join the same one. */
  private readonly inFlightDiskGrows = new Map<string, Promise<DiskGrowResult>>();
  /**
   * Disk growths the provider refused for good (`retryAtMs` Infinity: plan or quota limit) or that
   * failed (until `retryAtMs`), by sandbox: automatic growths wait meanwhile. A Control API one still runs.
   */
  private readonly failedDiskGrows = new Map<string, { reason: string; retryAtMs: number; permanent: boolean }>();
  /** Chats whose upsize continue is being sent: a Stop then goes to the VM (the continue may already run). */
  private readonly upsizeContinuesInFlight = new Set<string>();
  private readonly wakeListeners = new Set<HubWakeListener>();
  /** Pause retries for VMs a failed wake left running. */
  private readonly pauseRetries = new Map<string, ReturnType<typeof setTimeout>>();
  /** First cooldown after a failed wake; doubles per consecutive failure up to `wakeBackoffMaxMs`. */
  wakeBackoffBaseMs = 30_000;
  wakeBackoffMaxMs = 15 * 60_000;
  pauseRetryMs = 60_000;
  /** How long a leftover `klav-forward` gets after TERM before KILL. */
  forwarderTermTimeoutSecs = 10;
  /** How long a woken VM's bridge may take to open. */
  wakeBridgeTimeoutMs = 20_000;
  /** Poll interval while a stopped VM is still `stopping` (Boat's `stop` returns before its snapshot ends). */
  stopSettlePollMs = 1_000;
  /** After an upsize fails, how long automatic upsizes of that VM to the same size wait. */
  failedUpsizeRetryMs = 30 * 60_000;
  /** After a disk growth fails (not refused for good), how long automatic growths of that VM wait. */
  failedDiskGrowRetryMs = 15 * 60_000;
  /** How long a resize or wake waits for a `stopping`/`archiving` VM to reach `stopped` before giving up (the REST API's archive took up to 2m38s). */
  stopSettleTimeoutMs = 600_000;
  /** How long archive or delete waits for a VM's bridge before treating the VM as unreachable. */
  closeBridgeTimeoutMs = 8_000;
  /** Delay between a VM bridge's reconnect attempts. */
  bridgeReconnectMs = 2_000;
  /**
   * Resends of a held message the VM could not be reached for (bridge down, timeout), with the same
   * `commandId`: T3 keeps a receipt per `commandId`, so a command it already took is never run twice.
   */
  heldTurnSendRetries = 2;
  /** Wait before the first resend of a held message; the next waits twice as long. */
  heldTurnRetryMs = 1_000;
  /** Failed connects in a row (since the last open) after which the Hub re-exposes the VM's T3 port. */
  relayRepairAfterFailures = 3;
  /** At most one automatic relay repair per VM in this window. */
  relayRepairBackoffMs = 60_000;
  /** How long one relay repair (Boat state check + re-expose) may take. */
  relayRepairTimeoutMs = 20_000;
  /** Relay repairs under way, by sandbox id. */
  private readonly relayRepairs = new Map<string, Promise<boolean>>();
  /** When each VM's last relay repair started, by sandbox id. */
  private readonly lastRelayRepairAt = new Map<string, number>();
  /** How long a parked VM is kept before its chat becomes read only (configured via `boat.parkedTtlHours`). */
  parkedTtlMs = DEFAULT_PARKED_TTL_MS;
  /** Max parked VMs kept stopped in Boat (0 = no count cap; configured via `hub.maxParkedSandboxes`). */
  maxParkedSandboxes = DEFAULT_MAX_PARKED_SANDBOXES;
  /** Auto-archive unpinned idle-sleeping sandboxes after this many ms (0 = disabled; `hub.autoArchiveAfterHours`). */
  autoArchiveAfterMs = 0;
  /** When true, auto-archive oldest unpinned sleeping sandbox(es) when hitting `hub.maxSandboxes` (`hub.autoArchiveOnLimit`). */
  autoArchiveOnLimit = false;
  /** Copies of the unpushed Git work of chat VMs, taken before each stop (`hub.rescueUnsavedWork`). */
  readonly workRescue: WorkRescue;
  /** The unsaved work each running VM's watchdog reported with its last request to stop, by sandbox ID. */
  private readonly unsavedWorkReports = new Map<string, { at: number; report: UnsavedWorkReport }>();
  /** After a parked VM wakes, `all-archived` does not park it again for this long (its watchdog's stale grace). */
  unparkHoldMs = 120_000;
  /** Parks that found a chat with no cached history; the park is retried this many times before going ahead. */
  parkCacheRetries = 5;
  /** How long a park waits for the VM to list its chats (the check before the stop). */
  parkCheckTimeoutMs = 5_000;
  /** Sleeping VMs whose chats were all closed without a wake: deleted after `boat.archiveGraceSecs` (by sandbox id). */
  private readonly asleepDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Deliveries of a VM's queued commands (`deliverQueuedCommands`), by sandbox id. */
  private readonly queuedDeliveries = new Map<string, Promise<void>>();
  /** How long MCP `t3_thread_send` waits for a VM's `orchestration.dispatchCommand` before checking/retrying. */
  mcpDispatchTimeoutMs = DEFAULT_DISPATCH_TIMEOUT_MS;
  /** How long an MCP send to a chat whose VM sleeps takes before it goes on in the background. */
  mcpSendAnswerMs = DEFAULT_SEND_ANSWER_MS;
  private readonly parkCacheMisses = new Map<string, number>();
  /** When each parked VM last woke, by sandbox id (see `unparkHoldMs`). */
  private readonly unparkedAt = new Map<string, number>();
  private parkedSweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Observational VM health log (`[vm-health]`): classifies heartbeat facts, never acts on them. Memory only. */
  private readonly vmHealth: VmHealthMonitor;
  private vmHealthTimer: ReturnType<typeof setInterval> | null = null;
  /** Chats answered before their VM was ready (booting or failed), by thread id. */
  private readonly pendingThreads = new Map<string, PendingThreadLaunch>();
  /** Bookkeeping commands (visit, pin, tag...) for chats whose VM is asleep, sent when it next wakes; by thread id. */
  private readonly heldBookkeeping = new Map<string, Record<string, unknown>[]>();
  /** Messages sent to a chat whose VM is asleep or waking, shown as queued and sent once it is up; by thread id. */
  private readonly heldTurns = new Map<string, HubHeldTurnsRecord>();
  /** Chats whose held messages are being delivered (the VM's wake, then each message in order). */
  private readonly heldTurnRunners = new Set<string>();
  /** The held message each chat is sending to its VM right now (its run id), by thread id. */
  private readonly heldTurnInFlight = new Map<string, string>();
  /** Thread streams the Hub serves while the thread's VM is not up, by thread id. */
  private readonly localThreadSubs = new Map<string, LocalThreadSub[]>();
  /** A sleeping VM being woken, or whose last wake failed (with the reason), by sandbox id. */
  private readonly wakeStatus = new Map<string, WakeStatus>();
  /** Each thread's projection, read from its VM before the VM went to sleep (also on disk). */
  private readonly projectionCache = new Map<string, Record<string, unknown>>();
  private readonly projectionRevisions = new Map<string, string>();
  private readonly projectionRevisionCounters = new Map<string, number>();
  private readonly savedProjectionSource = {
    version: (threadId: string) => this.projectionRevision(threadId),
    load: (threadId: string) => this.readProjectionCache(threadId, false),
  };
  /** Offline cross-thread message search over those saved projections. */
  private readonly savedThreadSearch = new SavedThreadSearch(this.savedProjectionSource);
  /** Offline in-thread find over one saved projection. */
  private readonly savedThreadFind = new SavedThreadFind(this.savedProjectionSource);
  /** In-flight offline cross-thread scans per client request, aborted by Interrupt or disconnect. */
  private readonly searchScanControllers = new WeakMap<ServerWebSocket<HubWsData>, Map<string, AbortController>>();
  /** What each sleeping chat's panels showed when its VM went to sleep: git status, diff, refs, attachments. */
  private readonly readStore: ThreadReadStore;
  /** The read-only requests each chat's app made while its VM was up, re-asked at every sleep; by thread id, then key. */
  private readonly recordedReads = new Map<string, Map<string, { tag: string; payload: Record<string, unknown> }>>();
  /** Asset URL tokens the Hub signed for a sleeping chat's cached attachment. */
  private readonly cachedAssetTokens = new Map<string, { threadId: string; attachmentId: string; expiresAt: number }>();
  /** Cache entries already logged as skipped (over a cap), so each is logged once. */
  private readonly loggedCacheSkips = new Set<string>();
  /** How long caching a VM's chats before it sleeps may take, all chats and reads together. */
  sleepCacheTimeoutMs = 10_000;
  /** Largest cached answer of one read (bytes of JSON); a bigger one is not cached. */
  maxCachedReadBytes = DEFAULT_MAX_CACHED_READ_BYTES;
  /** Attachment bytes cached per chat; attachments past this are not cached. */
  maxCachedAssetBytes = DEFAULT_MAX_CACHED_ASSET_BYTES;
  private readonly urlTokenToSandbox = new Map<string, string>();
  /** Preview streams and device-hub sockets, piped to the VM that runs the chat. */
  private readonly media = new HubMediaProxy((data) => this.resolveMediaTarget(data));
  /** Native T3 Desktop preview tunnel (`/api/preview/tunnel?port=<port>`), routed to the owning VM. */
  private readonly tunnel = new HubTunnelProxy(
    (clientId, port) => this.resolveTunnelCandidates(clientId, port),
    { onConnected: (clientId, port, sandboxId) => this.rememberTunnelSandbox(clientId, port, sandboxId) },
  );
  /** Most recently active running sandbox per client, used to prioritize `/api/preview/tunnel` routing. */
  private readonly lastActiveSandboxByClient = new Map<string, string>();
  /** Last VM that accepted `/api/preview/tunnel` per `${clientId}:${port}` so subsequent sockets hit it first. */
  private readonly lastTunnelSandboxByClientPort = new Map<string, string>();
  /** Agent-opened `runtime: "server"` tabs projected to T3 Desktop as native `runtime: "desktop"` webview tabs. */
  private readonly projectedDesktopTabs = new Map<string, { sandboxId: string; lastSourceUrl: string | null }>();
  /** Lazy public port gateway for desktop-proxy previews; present only in that mode. */
  readonly portGateway?: HubPortGateway;
  /** How long a media socket waits for its chat's VM to finish booting or waking. */
  mediaJoinTimeoutMs = 60_000;
  /** Client event streams merged from every open VM, per client: request key -> stream. */
  private readonly fanoutStreams = new Map<ServerWebSocket<HubWsData>, Map<string, FanoutStream>>();
  /** Merged local-server discovery streams (desktop-proxy mode only), per client: request key -> stream. */
  private readonly discoveredServersSubs = new Map<ServerWebSocket<HubWsData>, Map<string, DiscoveredServersStream>>();
  /** Single shared upstream `subscribeDiscoveredLocalServers` subscription per open sandbox. */
  private readonly discoveredServersUpstream = new Map<string, string>();
  /** Latest local-server list reported by each VM, keyed by sandbox id. */
  private readonly discoveredServersBySandbox = new Map<
    string,
    { servers: Record<string, unknown>[]; configuredUrlProbing?: true }
  >();
  /** The app's last browser-profile report, replayed to each VM whose bridge opens. */
  private lastPreviewProfiles: unknown = undefined;
  private readonly stagedAttachments = new Map<string, StagedAttachment>();
  private readonly stagedUploadTokens = new Map<string, string>(); // uploadToken -> attachmentId
  /** Asset URL tokens the Hub signed for a staged upload (the client checks an upload before sending) -> attachment id. */
  private readonly stagedAssetTokens = new Map<string, string>();
  /**
   * Staged uploads a chat answered before its VM is up still has to send. The app deletes its uploads
   * right after a send succeeds, which for such a chat is before the Hub replays them into the VM.
   */
  private readonly pinnedStagedAttachments = new Set<string>();
  /** The bytes of pinned staged uploads, kept on disk while a waiting message refers to them (see `pruneStagedCopies`). */
  private readonly stagedStore: HubStagedAttachmentStore;
  /** Durable per-sandbox timestamped usage records, retained after the VM is deleted. */
  private readonly usageStore: UsageHarvestStore;
  private readonly usageHarvests = new Map<string, Promise<boolean>>();
  private readonly usageForcedHarvests = new WeakSet<Promise<boolean>>();
  private usageBackfillPromise: Promise<HubUsageBackfillResult> | null = null;
  /** Durable per-sandbox Wrapped histories and imported historical backfills. */
  private readonly wrappedStore: WrappedHarvestStore;
  private readonly wrappedHarvests = new Map<string, Promise<boolean>>();
  /** Bounds one slow VM without letting it hold the Usage or Wrapped views hostage. */
  usageLiveQueryTimeoutMs = 25_000;
  usageRefreshTimeoutMs = 15_000;
  usageHarvestScanTimeoutMs = 45_000;
  usageHarvestTransferTimeoutSecs = 30;
  /** T3 persists scan-cache updates about two seconds after a scan; tests can shorten this. */
  usageHarvestPersistWaitMs = 2_500;
  wrappedLiveQueryTimeoutMs = 25_000;
  wrappedHarvestTimeoutMs = 15_000;
  /** Attachment ids a VM issued when the Hub replayed a staged upload into it -> that VM. */
  private readonly attachmentToSandbox = new Map<string, string>();
  private readonly worktreeSetupSnapshots = new Map<string, WorktreeSetupSnapshotState>();
  private readonly worktreeSetupSubs = new Map<
    string,
    Set<{ ws: ServerWebSocket<HubWsData>; reqKey: string; reqId: string | number }>
  >();
  private readonly activeProjectClones = new Map<string, ProjectCloneSnapshotState>();
  /** The live bake run of each clone, by projectId. A replaced or finished run can no longer write. */
  private readonly projectCloneRuns = new Map<string, ProjectCloneRun>();
  /** Clones (by projectId) whose `projectClone.start` registered a new dynamic project that has no bake yet. */
  private readonly projectsRegisteredByClone = new Set<string>();
  /** Hub-wide, like T3's own clone tracker: a clone's `sequence` never goes back, across retries too. */
  private projectCloneSequence = 0;
  /** How often a running clone's elapsed time is refreshed in T3 (tests shorten it). */
  projectCloneTickMs = 5_000;
  private readonly destroyingSandboxes = new Set<string>();
  /** Self-update rounds queued or running, by target version: a request for one of them joins it. */
  private readonly selfUpdateRuns = new Map<string, SelfUpdateRun>();
  /** Tail of the self-update queue: rounds for different versions run one after another. */
  private selfUpdateQueue: Promise<unknown> = Promise.resolve();
  /** Bounded concurrency for background project snapshot rebakes after a self-update. */
  selfUpdateBakeConcurrency = 3;
  /** Delay before client sockets reconnect after a real server update (0 disables; tests override it). */
  selfUpdateClientCycleDelayMs = 200;
  private selfUpdateClientCycleTimer: ReturnType<typeof setTimeout> | null = null;
  /** A real update changed the advertised version; clients cycle once the last queued update finishes. */
  private pendingSelfUpdateClientCycle = false;
  /** Active background project rebake wave for the latest self-update (aborted by a newer version or stop). */
  private selfUpdateBg: {
    version: string;
    controller: AbortController;
    inFlight: Set<string>;
    done: Promise<void>;
  } | null = null;
  /** Provider update RPCs inside this window coalesce into one background golden-snapshot round. */
  providerUpdateBakeDebounceMs = 5_000;
  private readonly pendingProviderUpdateBake = new Set<string>();
  private providerUpdateBakeTimer: ReturnType<typeof setTimeout> | null = null;
  private providerUpdateBakeActive: Promise<void> | null = null;
  private providerUpdateBakeController: AbortController | null = null;
  /** `server.updateProvider` RPCs still waiting on their VM; the bake debounce only arms once they all settle. */
  private inFlightProviderUpdates = 0;
  private stopped = false;
  /** `config.t3.version` at startup, before any self-update overrides it in memory. */
  private readonly initialConfigT3Version: string;
  /** Settings updates and overlay replays run one at a time, in arrival order. */
  private settingsQueue: Promise<unknown> = Promise.resolve();
  /** Overlay replay of each VM's latest connection, awaited before a spawned or woken VM is used. */
  private readonly settingsReplays = new Map<string, Promise<void>>();
  /** A VM's settings after its replay on the current connection; newer than its boot snapshot. */
  private readonly replayedSettings = new Map<string, Record<string, unknown>>();
  /** VMs whose overlay resync after a failed secondary update is already queued. */
  private readonly settingsResyncs = new Set<string>();

  private readonly boat: SandboxProvider;
  private readonly findSharedProjectTemplate?: SharedProjectTemplateLookup;
  private readonly projectsWorkspace: HubProjectsWorkspace;
  private readonly peerLinks: HubPeerLinks;
  private readonly handoffs: HubHandoffManager;
  private readonly terminals: HubTerminalManager;
  private readonly mcpGateway: HubMcpGateway;
  private readonly mcp: HubMcpHandler;
  private readonly mcpOAuth: HubMcpOAuthHandler;
  /** The Hub as a peer link's destination: linked-thread reads and client/link pairing over HTTP. */
  private readonly peerLinkHttp: HubPeerLinkHttpHandler;
  /** Chat VMs' links to this same Hub (`hub.selfLink`). */
  private readonly selfLink: HubSelfLink;
  /** Environments linked once for the whole Hub (`hub.sharedPeerLinks`). */
  private readonly sharedPeers: HubSharedPeers;
  private authAccessRevision = 0;

  constructor(
    private readonly config: SentinelConfig,
    private readonly state: StateStore,
    provider: SandboxProvider | LegacyBoatClient,
    private readonly lifecycle: LifecycleManager,
    private readonly klav?: KlavClient,
    private readonly rateLimiter?: AuthRateLimiter,
    private readonly options: {
      previewSlugSalt?: string;
      envId?: string;
      pairingOrigin?: string;
      findSharedProjectTemplate?: SharedProjectTemplateLookup;
    } = {},
  ) {
    this.boat = asSandboxProvider(provider);
    this.findSharedProjectTemplate = options.findSharedProjectTemplate;
    this.devinAuthCallbacks = new DevinAuthCallbackBook((instanceId) => this.lifecycle.providerSessions.isDevinAcpInstance(instanceId));
    this.lifecycle.providerSessions.addForgetHook((instanceId) => this.purgeProviderSessionFromRunningVms(instanceId));
    this.lifecycle.providerSessions.addCaptureHook((instanceId, sourceSandboxId, opts) =>
      this.propagateProviderSessionToRunningVms(instanceId, sourceSandboxId, opts),
    );
    this.vmHealth = new VmHealthMonitor({ thresholds: resolveVmHealthThresholds(config) });
    this.initialConfigT3Version = config.t3.version;
    const persistedUpdate = this.state.getHub()?.selfUpdate;
    if (
      persistedUpdate &&
      (this.config.t3.version === "latest" || persistedUpdate.fromConfigVersion === this.config.t3.version)
    ) {
      this.config.t3.version = persistedUpdate.version;
      this.config.t3.channel = persistedUpdate.channel;
    }
    this.parkedTtlMs = (config.boat.parkedTtlHours ?? DEFAULT_PARKED_TTL_HOURS) * HOUR_MS;
    this.maxParkedSandboxes = config.hub?.maxParkedSandboxes ?? DEFAULT_MAX_PARKED_SANDBOXES;
    this.autoArchiveAfterMs = (config.hub?.autoArchiveAfterHours ?? 0) * HOUR_MS;
    this.autoArchiveOnLimit = config.hub?.autoArchiveOnLimit === true;
    this.workRescue = new WorkRescue(config.stateDir, this.boat, { enabled: config.hub?.rescueUnsavedWork !== false });
    const previewCfg = config.hub?.preview;
    if (previewCfg?.mode === "desktop-proxy") {
      this.portGateway = new HubPortGateway({
        domain: this.config.domain,
        signingSecret: this.config.controlSecret,
        exposePort: (sandboxId, port) => this.boat.exposePort(sandboxId, port, { visibility: resolveProviderPortVisibility(this.config) }),
        isSandboxRunning: (sandboxId) => {
          const sb = this.state.getHubSandbox(sandboxId);
          return sb?.phase === "running" && !this.destroyingSandboxes.has(sandboxId) && !this.inFlightSleeps.has(sandboxId);
        },
        bootstrapHost: this.config.hub?.host,
        edgeWorkerHost: previewCfg.edgeWorkerHost,
        edgeWorkerSecret: previewCfg.edgeWorkerSecret,
        slugSalt: options.previewSlugSalt,
        envId: options.envId,
      });
    }
    this.shellStore = new HubShellStore(config.stateDir, (threadId) => this.keepsStoredShell(threadId));
    this.readStore = new ThreadReadStore(config.stateDir);
    this.stagedStore = new HubStagedAttachmentStore(config.stateDir);
    this.usageStore = new UsageHarvestStore(config.stateDir);
    this.wrappedStore = new WrappedHarvestStore(config.stateDir);
    const wakeSandboxForRpc = async (sandboxId: string): Promise<HubSandboxRecord> => {
      await this.inFlightSleeps.get(sandboxId)?.catch(() => {});
      const current = this.state.getHubSandbox(sandboxId);
      if (!current) throw new Error(THREAD_VM_GONE_DETAIL);
      if (current.parkedAt) throw new Error(PARKED_RPC_DETAIL);
      return this.wakeHubSandbox(sandboxId);
    };
    this.projectsWorkspace = new HubProjectsWorkspace({
      config,
      state,
      threadToSandbox: (threadId) => this.threadToSandbox.get(threadId),
      getThreadShell: (threadId) => {
        const row = this.threadShells.get(threadId);
        return row ? this.servedShellRow(threadId, row) : undefined;
      },
      expiredThread: (threadId) => this.expiredThread(threadId) !== undefined,
      expiredThreadDetail: (threadId) => expiredNoticeFor(this.expiredThread(threadId), this.parkedTtlMs),
      expiredThreadForWorktree: (cwd) => {
        const inside = (wt: unknown) => typeof wt === "string" && wt !== "" && (cwd === wt || cwd.startsWith(`${wt}/`));
        for (const threadId of Object.keys(this.state.getHub()?.expiredThreads ?? {})) {
          if (inside(this.threadShells.get(threadId)?.worktreePath)) return threadId;
        }
        return undefined;
      },
      parkedRpcDetail: PARKED_RPC_DETAIL,
      sleepingRpcDetail: SLEEPING_RPC_DETAIL,
      threadGoneRpcDetail: THREAD_VM_GONE_DETAIL,
      listSandboxes: () => this.state.listHubSandboxes(),
      projectKeyFromHubId: (hubProjectId) => this.projectKeyFromHubId(hubProjectId),
      projectKeyFromWorkdir: (cwd) => this.projectKeyFromWorkdir(cwd),
      ensureHubProjectId: (projectKey) => {
        const hub = this.state.ensureHub(
          this.config.hub?.label ?? "Boat",
          Object.keys(this.state.getAllProjects(this.config)),
        );
        if (hub.projectIds[projectKey]) return hub.projectIds[projectKey];
        const id = randomUUID();
        this.state.updateHub((h) => {
          h.projectIds[projectKey] = id;
        });
        return id;
      },
      buildProjectShell: (projectKey, project) => this.buildProjectShell(projectKey, project),
      notifyProjectAdded: (projectKey) => this.notifyProjectAdded(projectKey),
      notifyProjectRemoved: (hubProjectId) => this.notifyProjectRemoved(hubProjectId),
      activeThreadIdsForProject: (projectKey, hubProjectId) => this.activeThreadIdsForProject(projectKey, hubProjectId),
      isDestroying: (sandboxId) => this.destroyingSandboxes.has(sandboxId),
      inFlightSleep: (sandboxId) => this.inFlightSleeps.has(sandboxId),
      wakeSandbox: wakeSandboxForRpc,
      resolveSandboxForThread: (threadId) => this.resolveSandboxForThread(threadId),
      ensureBridgeOpen: (sandbox) => this.ensureBridgeOpen(sandbox),
      bridgeForSandbox: (sandboxId) => this.bridges.get(sandboxId),
      sendExit: (socket, requestId, exit) => sendRpcFrame(socket, { _tag: "Exit", requestId, exit }),
      sendExitSuccess: (socket, requestId, value) => sendRpcExitSuccess(socket, requestId, value),
      sendExitFail: (socket, requestId, error) => sendRpcExitFail(socket, requestId, error),
    });
    // A link of a VM's T3 to this Hub, made or taken away over the connection the Hub has to that VM
    const callVm = async (sandboxId: string, tag: string, payload: unknown, timeoutMs: number) => {
      const bridge = this.bridges.get(sandboxId);
      if (!bridge) throw new Error("the VM is not connected");
      await bridge.waitUntilOpen(20_000);
      return bridge.callUnary(tag, payload, timeoutMs);
    };
    this.sharedPeers = new HubSharedPeers({
      config,
      state,
      isDestroying: (sandboxId) => this.destroyingSandboxes.has(sandboxId),
      sandboxOfThread: (threadId) => this.threadToSandbox.get(threadId),
      callVm,
      rateLimiter,
    });
    this.peerLinks = new HubPeerLinks({
      state,
      shared: {
        peers: this.sharedPeers,
        rpc: new HubSharedPeerRpc(this.sharedPeers, {
          beginOperation: (ws, reqKey) => this.peerLinks.beginOperation(ws, reqKey),
          clientPermissions: (clientId) => this.clientPermissions(clientId),
          clientLabel: (clientId) => this.state.getHub()?.clients.find((c) => c.id === clientId)?.label ?? "",
          sendChunk: (socket, requestId, values) => sendRpcFrame(socket, { _tag: "Chunk", requestId, values }),
          sendExitSuccess: (socket, requestId, value) => sendRpcExitSuccess(socket, requestId, value),
          sendExitFail: (socket, requestId, error) => sendRpcExitFail(socket, requestId, error),
        }),
      },
      getSandbox: (sandboxId) => this.state.getHubSandbox(sandboxId),
      threadToSandbox: (threadId) => this.threadToSandbox.get(threadId),
      openBridges: () => this.openPeerBridges(),
      isSelfLink: (environmentId) => this.selfLink.owns(environmentId),
      wakeSandbox: wakeSandboxForRpc,
      ensureBridgeOpen: (sandbox) => this.ensureBridgeOpen(sandbox),
      isDestroying: (sandboxId) => this.destroyingSandboxes.has(sandboxId),
      sandboxLabel: (sandboxId) => {
        const sb = this.state.getHubSandbox(sandboxId);
        const title = sb?.threadIds.map((tid) => this.threadShells.get(tid)?.title).find((t) => typeof t === "string" && t);
        return typeof title === "string" ? title : (sb?.project ?? sandboxId);
      },
      lastActiveSandbox: (clientId) => this.lastActiveSandboxByClient.get(clientId),
      clientPermissions: (clientId) => this.clientPermissions(clientId),
      forwardToThreadVm: (socket, requestId, tag, payload, headers, threadId) =>
        this.forwardToThreadVm(socket as ServerWebSocket<HubWsData>, requestId, tag, payload, headers, threadId),
      sendExit: (socket, requestId, exit) => sendRpcFrame(socket, { _tag: "Exit", requestId, exit }),
      sendExitSuccess: (socket, requestId, value) => sendRpcExitSuccess(socket, requestId, value),
      sendExitFail: (socket, requestId, error) => sendRpcExitFail(socket, requestId, error),
    });
    this.handoffs = new HubHandoffManager({
      state,
      peerLinks: this.peerLinks,
      isSharedPeer: (environmentId) => this.sharedPeers.owns(environmentId),
      threadToSandbox: (threadId) => this.threadToSandbox.get(threadId),
      getThreadShell: (threadId) => this.threadShells.get(threadId),
      getSandbox: (sandboxId) => this.state.getHubSandbox(sandboxId),
      isPendingThread: (threadId) => this.pendingThreads.has(threadId),
      expiredThreadDetail: (threadId) => {
        const expired = this.expiredThread(threadId);
        return expired ? expiredNoticeFor(expired, this.parkedTtlMs) : undefined;
      },
      isDestroying: (sandboxId) => this.destroyingSandboxes.has(sandboxId),
      inFlightSleep: (sandboxId) => this.inFlightSleeps.has(sandboxId),
      openBridge: (sandboxId) => this.openPeerBridges().find((b) => b.sandbox.sandboxId === sandboxId)?.bridge,
      wakeSandbox: wakeSandboxForRpc,
      ensureBridgeOpen: (sandbox) => this.ensureBridgeOpen(sandbox),
      clientPermissions: (clientId) => this.clientPermissions(clientId),
      project: (hubProjectId) => {
        const key = this.projectKeyFromHubId(hubProjectId);
        const project = key ? this.state.getAllProjects(this.config)[key] : undefined;
        if (!key || !project || this.state.getHub()?.removedProjects?.[key]) return null;
        const effective = effectiveProjectConfig(project, this.state.getHub()?.projectOverrides?.[key]);
        return { title: effective.title ?? key, workdir: effective.workdir, ...(effective.repo ? { repo: effective.repo } : {}) };
      },
      execOnSandbox: (sandboxId, script, timeoutSecs) => this.boat.exec(sandboxId, script, timeoutSecs),
      setProjectAlias: (sandboxId, vmProjectId, hubProjectId) => {
        const alias = (sb: HubSandboxRecord) => {
          sb.projectIdAliases = { ...(sb.projectIdAliases ?? {}), [vmProjectId]: hubProjectId };
        };
        this.state.updateHubSandbox(sandboxId, alias);
        const bridged = this.bridges.get(sandboxId)?.sandbox;
        if (bridged && bridged !== this.state.getHubSandbox(sandboxId)) alias(bridged);
      },
      rewriteToVm: (value, sandbox) => rewriteSandboxProjectIds(value, sandbox, "to-vm"),
      rewriteToHub: (value, sandbox) => rewriteSandboxProjectIds(value, sandbox, "to-hub"),
      parkedRpcDetail: PARKED_RPC_DETAIL,
      sleepingRpcDetail: SLEEPING_RPC_DETAIL,
      threadGoneRpcDetail: THREAD_VM_GONE_DETAIL,
      sendExit: (socket, requestId, exit) => sendRpcFrame(socket, { _tag: "Exit", requestId, exit }),
      sendExitSuccess: (socket, requestId, value) => sendRpcExitSuccess(socket, requestId, value),
      sendExitFail: (socket, requestId, error) => sendRpcExitFail(socket, requestId, error),
    });
    this.terminals = new HubTerminalManager({
      state,
      getSandbox: (sandboxId) => this.state.getHubSandbox(sandboxId),
      threadToSandbox: (threadId) => this.threadToSandbox.get(threadId),
      expiredThread: (threadId) => !!this.expiredThread(threadId),
      parkedSandboxForThread: (threadId) => this.parkedSandboxForThread(threadId),
      parkedRpcDetail: PARKED_RPC_DETAIL,
      resolveSandboxForThread: async (threadId) => {
        const sbId = this.threadToSandbox.get(threadId);
        if (sbId) {
          await this.inFlightSleeps.get(sbId)?.catch(() => {});
          if (this.parkedSandboxForThread(threadId)) throw new Error(PARKED_RPC_DETAIL);
        }
        return this.resolveSandboxForThread(threadId);
      },
      wakeSandbox: wakeSandboxForRpc,
      selectDraftSandbox: (threadId, payload) => this.selectTerminalDraftSandbox(threadId, payload),
      ensureBridgeOpen: (sandbox) => this.ensureBridgeOpen(sandbox),
      bridgeForSandbox: (sandboxId) => this.bridges.get(sandboxId),
      isSandboxSleeping: (sandboxId) => this.inFlightSleeps.has(sandboxId),
      sendChunk: (socket, requestId, values) => sendRpcFrame(socket, { _tag: "Chunk", requestId, values }),
      sendExit: (socket, requestId, exit) => sendRpcFrame(socket, { _tag: "Exit", requestId, exit }),
      sendExitSuccess: (socket, requestId, value) => sendRpcExitSuccess(socket, requestId, value),
      sendExitFailure: (socket, requestId, message) => sendRpcExitFailure(socket, requestId, message),
    });
    this.mcpGateway = new HubMcpGateway({
      listSandboxes: () => this.state.listHubSandboxes(),
      getSandbox: (sandboxId) => this.state.getHubSandbox(sandboxId),
      threadToSandbox: (threadId) => this.threadToSandbox.get(threadId),
      expiredThread: (threadId) => this.expiredThread(threadId) !== undefined,
      isDestroying: (sandboxId) => this.destroyingSandboxes.has(sandboxId),
      inFlightWake: (sandboxId) => this.inFlightWakes.get(sandboxId),
      inFlightSleep: (sandboxId) => this.inFlightSleeps.get(sandboxId),
      wakeSandbox: wakeSandboxForRpc,
      ensureBridgeOpen: (sandbox, timeoutMs) => this.ensureBridgeOpen(sandbox, timeoutMs),
      bridgeForSandbox: (sandboxId) => this.bridges.get(sandboxId),
      sandboxesForProjectId: (hubProjectId) =>
        this.state.listHubSandboxes().filter((sandbox) => sandbox.hubProjectId === hubProjectId),
      settings: () => this.buildHubServerConfig().settings as Record<string, unknown>,
      settingsPatch: () => this.state.getHub()?.settingsOverlay?.patch ?? {},
      expiredThreadDetail: (threadId) => {
        const expired = this.expiredThread(threadId);
        return expired ? expiredNoticeFor(expired, this.parkedTtlMs) : undefined;
      },
      parkedRpcDetail: PARKED_RPC_DETAIL,
      sleepingRpcDetail: SLEEPING_RPC_DETAIL,
      threadGoneRpcDetail: THREAD_VM_GONE_DETAIL,
      threadGoneError,
      hubDefectCause,
      isHubTransportFailure,
      rewriteProjectIds,
      sendExit: (socket, requestId, exit) => sendRpcFrame(socket, { _tag: "Exit", requestId, exit }),
      sendExitSuccess: (socket, requestId, value) => sendRpcExitSuccess(socket, requestId, value),
      sendExitFail: (socket, requestId, error) => sendRpcExitFail(socket, requestId, error),
      sendExitFailure: (socket, requestId, message) => sendRpcExitFailure(socket, requestId, message),
    });
    this.mcp = new HubMcpHandler(
      config,
      state,
      {
        callVmUnary: async (sandboxId, tag, payload, timeoutMs) => {
          const sb = this.state.getHubSandbox(sandboxId);
          if (!sb || sb.phase !== "running") {
            return { _tag: "Failure", cause: hubDefectCause(`Sandbox ${sandboxId} is not running`) };
          }
          const bridge = await this.ensureBridgeOpen(sb);
          return bridge.callUnary(tag, payload, timeoutMs);
        },
        getThreadShell: (threadId) => {
          const row = this.threadShells.get(threadId);
          return row ? this.servedShellRow(threadId, row) : undefined;
        },
        listThreadShells: () =>
          Array.from(this.threadShells.entries()).map(([threadId, shell]) => ({
            threadId,
            shell: this.servedShellRow(threadId, shell),
            sandboxId: this.threadToSandbox.get(threadId) ?? null,
          })),
        getSandboxForThread: (threadId) => {
          const sbId = this.threadToSandbox.get(threadId);
          return sbId ? this.state.getHubSandbox(sbId) : undefined;
        },
        wakeSandbox: (sandboxId) => this.wakeHubSandbox(sandboxId),
        destroySandbox: (sandboxId, reason, opts) => this.destroyHubSandbox(sandboxId, reason, opts),
        sleepSandbox: (sandboxId, reason) => this.sleepHubSandbox(sandboxId, reason ? { reason } : {}),
        parkSandbox: (sandboxId, request) => this.parkHubSandbox(sandboxId, request),
        recordSleepingThreadCommand: (threadId, command) =>
          this.recordThreadCommandWhileAsleep(String(command.type ?? ""), command, threadId),
        sleepingClosePolicy: (sandboxId) => this.sleepingClosePolicy(sandboxId),
        getUpsizeProgress: (sandboxId) => this.upsizeProgress.get(sandboxId),
        getExpiredUsage: () => this.expiredUsage(),
        getUsageStatus: (sb) => this.usageStatus(sb),
        getVmHealth: (sandboxId) => this.vmHealthStatus(sandboxId),
        readVmThreads: async (sandboxId) => {
          const sb = this.state.getHubSandbox(sandboxId);
          if (!sb || sb.phase !== "running") return null;
          const bridge = await this.ensureBridgeOpen(sb, this.parkCheckTimeoutMs).catch(() => null);
          return bridge ? bridge.readShellThreads(this.parkCheckTimeoutMs) : null;
        },
        projectKeyFromHubId: (hubProjectId) => this.projectKeyFromHubId(hubProjectId),
        ensureHubProjectId: (projectKey) => {
          const hub = this.state.ensureHub(
            this.config.hub?.label ?? "Boat",
            Object.keys(this.state.getAllProjects(this.config)),
          );
          if (hub.projectIds[projectKey]) return hub.projectIds[projectKey];
          const id = randomUUID();
          this.state.updateHub((h) => {
            h.projectIds[projectKey] = id;
          });
          return id;
        },
        spawnSandboxForThread: (projectKey, threadId, onProgress) =>
          this.spawnSandboxForThread(projectKey, threadId, onProgress),
        registerPendingLaunch: (input) => this.registerExternalPendingLaunch(input),
        updatePendingLaunch: (threadId, update) => this.updateExternalPendingLaunch(threadId, update),
        completePendingLaunch: (threadId, sb, completion) => this.completeExternalPendingLaunch(threadId, sb, completion),
        failPendingLaunch: (threadId, message, sb) => this.failExternalPendingLaunch(threadId, message, sb),
        cancelPendingLaunch: (threadId, command) => this.cancelExternalPendingLaunch(threadId, command),
        ensureCapacity: () => this.ensureHubCapacityForLaunch(),
        notifyProjectAdded: (projectKey) => this.notifyProjectAdded(projectKey),
        startProjectBake: (projectKey) => {
          void this.lifecycle.bake(projectKey).catch((err) => {
            console.error(`[hub-mcp] background bake failed for "${projectKey}":`, err);
          });
        },
        dispatchTimeoutMs: () => this.mcpDispatchTimeoutMs,
        sendAnswerMs: () => this.mcpSendAnswerMs,
        stopping: () => this.stopped,
        providerName: () => this.boat.name,
        anyRunningSandbox: () => this.anyRunningSandbox(),
        getCachedProjection: (threadId) => this.readProjectionCache(threadId) ?? undefined,
        savedThreadSearch: this.savedThreadSearch,
        getServerConfig: () => this.buildHubServerConfig(),
        refreshProviders: () => this.refreshProvidersForMcp(),
        updateSettings: (patch) => this.runSettingsUpdateForMcp(patch),
        dispatchThreadCommand: (command) => this.dispatchManagedThreadCommand(command),
        buildProjectShell: (key, proj) => this.buildProjectShell(key, proj),
        nextSequence: () => this.state.nextHubSequence(),
      },
      rateLimiter,
    );
    this.mcpOAuth = new HubMcpOAuthHandler(config, state, this.auth, rateLimiter, () =>
      this.broadcastAuthAccessSnapshot(),
    );
    this.peerLinkHttp = new HubPeerLinkHttpHandler({
      state,
      auth: this.auth,
      rateLimiter,
      readThread: (threadId) => this.peerThreadRead(threadId),
      localTurnItem: (threadId, itemId) =>
        findProjectionTurnItem(this.pendingThreads.get(threadId)?.record.projection ?? this.readProjectionCache(threadId), itemId),
      ensureBridgeOpen: (sandbox) => this.ensureBridgeOpen(sandbox),
      bridgeFor: (sandboxId) => this.bridges.get(sandboxId),
      rewriteToHub: (value, sandbox) => rewriteSandboxProjectIds(value, sandbox, "to-hub"),
      decorateStreamItem: (threadId, item) => {
        const delegatedFrom = this.delegatedFromOf(threadId);
        return delegatedFrom ? threadStreamItemWithDelegatedFrom(item, threadId, delegatedFrom) : item;
      },
      broadcastAuthAccess: () => this.broadcastAuthAccessSnapshot(),
      selfLinkLive: (clientId) => this.selfLink.isLive(clientId),
    });
    this.selfLink = new HubSelfLink({
      config,
      state,
      mcp: this.mcp,
      threadReads: this.peerLinkHttp,
      descriptor: () => this.buildDescriptor(),
      isDestroying: (sandboxId) => this.destroyingSandboxes.has(sandboxId),
      callVm,
      rateLimiter,
    });
    // What sleeping chats show follows the wake transitions: waking, then handed to the VM or why it failed
    this.onWakeTransition((e) => {
      if (e.type === "wake-start") this.onWakeStatus(e.sandboxId, { phase: "waking" });
      else if (e.type === "wake-success") this.onWakeStatus(e.sandboxId, null);
      else this.onWakeStatus(e.sandboxId, { phase: "failed", error: e.reason, retryAfter: e.retryAfter });
    });
    if (config.hub) {
      this.state.ensureHub(config.hub.label, Object.keys(this.state.getAllProjects(config)));
      this.restoreLiveSandboxes();
      const missing = new Map<string, string[]>();
      for (const { sandboxId, threadId } of Object.values(this.state.getHub()?.expiredThreads ?? {})) {
        const ids = missing.get(sandboxId) ?? [];
        ids.push(threadId);
        missing.set(sandboxId, ids);
      }
      for (const sb of this.state.listHubSandboxes()) {
        if (sb.phase === "sleeping") missing.set(sb.sandboxId, sb.threadIds);
      }
      for (const [id, ids] of missing) this.recoverCachedUsage(id, ids);
      // Before the launches and deliveries they resume: their messages' uploads come back first
      this.restoreStagedAttachments();
      this.restorePendingLaunches();
      this.restoreHeldTurns();
      this.mcp.resumeAgentSends();
      this.restoreQueuedCommands();
      this.lifecycle.onParkedHubSandboxGone = (sandboxId) => this.expireParkedSandbox(sandboxId, "gone-remotely");
      this.lifecycle.onHubSandboxGone = (sandboxId) => this.forgetVanishedSandbox(sandboxId);
      this.lifecycle.onHubSandboxStopped = (sandboxId) => this.announceStoppedRuns(sandboxId);
      this.lifecycle.onServerConfigSeeded = () => this.broadcastServerConfigSnapshot();
    }
  }

  /** Non-null reason when the Hub is mid-spawn or mid-wake (used to defer automatic Sentinel self-updates). */
  hasInFlightActivity(): string | null {
    if (this.usageBackfillPromise) return "Hub usage backfill in progress";
    if (this.inFlightSpawns.size > 0) return `${this.inFlightSpawns.size} Hub VM spawn(s) in flight`;
    if (this.inFlightWakes.size > 0) return `${this.inFlightWakes.size} Hub VM wake(s) in flight`;
    if (this.destroyingSandboxes.size > 0) return `${this.destroyingSandboxes.size} Hub VM teardown(s) in flight`;
    return null;
  }

  /** Turns parked VMs past `parkedTtlMs` into read-only chats and auto-archives old idle sandboxes; runs with the reaper's period. */
  startBackgroundLoops(): void {
    if (this.parkedSweepTimer || !this.config.hub) return;
    const tick = () => {
      void this.expireParkedSandboxes().catch((e) => console.error("[hub] parked sweep failed:", e));
      void this.autoArchiveSleepingSandboxes().catch((e) => console.error("[hub] idle auto-archive sweep failed:", e));
      try {
        this.workRescue.prune();
      } catch (e) {
        console.error("[rescue] sweep failed:", e);
      }
    };
    this.parkedSweepTimer = setInterval(tick, Math.max(60, this.config.boat.reaperIntervalSecs) * 1000);
    (this.parkedSweepTimer as { unref?: () => void }).unref?.();
    setTimeout(tick, 15_000).unref?.();
    // No heartbeat arrives to report a VM whose heartbeat stopped: a sweep does
    this.vmHealthTimer = setInterval(() => this.sweepVmHealth(), 60_000);
    (this.vmHealthTimer as { unref?: () => void }).unref?.();
  }

  /** Runs the VM health sweep: `silent` VMs, reminders, forgetting VMs that left running. Never throws. */
  sweepVmHealth(nowMs = Date.now()): void {
    try {
      this.vmHealth.sweep(
        this.state.listHubSandboxes().map((sb) => this.vmHealthSandbox(sb)),
        nowMs,
        (sandboxId) => this.vmHealthBusy(sandboxId),
      );
    } catch (err) {
      console.warn(`[vm-health] sweep failed: ${redactForLog(err)}`);
    }
  }

  private vmHealthSandbox(sb: HubSandboxRecord): VmHealthSandbox {
    const upsize = resolveAutoUpsizeConfig(this.config, this.state.getAllProjects(this.config)[sb.project]);
    return {
      sandboxId: sb.sandboxId,
      project: sb.project,
      phase: sb.phase,
      size: sb.size,
      canUpsize: !!upsize && sb.size !== upsize.to && !sb.upsizedAt,
      lastHeartbeatAt: sb.lastHeartbeatAt,
      diskGiB: sb.diskGiB ?? null,
      diskGrownFromGiB: sb.diskGrownFromGiB ?? null,
      diskGrownAt: sb.diskGrownAt ?? null,
    };
  }

  /** A sleep, wake, teardown or resize is under way: its heartbeat gap is expected, not `silent`. */
  private vmHealthBusy(sandboxId: string): boolean {
    return (
      this.inFlightSleeps.has(sandboxId) ||
      this.inFlightWakes.has(sandboxId) ||
      this.destroyingSandboxes.has(sandboxId) ||
      this.upsizeProgress.has(sandboxId)
    );
  }

  /** The `health` section of `sentinel_status` for a running VM (redacted commands only), or null. */
  private vmHealthStatus(sandboxId: string): Record<string, unknown> | null {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || sb.phase !== "running") return null;
    return this.vmHealth.status(this.vmHealthSandbox(sb), Date.now(), this.vmHealthBusy(sandboxId), (threadId) => {
      const title = this.threadShells.get(threadId)?.title;
      return typeof title === "string" ? title : null;
    });
  }

  /** No VM wake, projection edits or additional cache of full conversations. A native scan replaces the fallback. */
  private recoverCachedUsage(sandboxId: string, threadIds: string[]): void {
    const source = this.usageStore.source(sandboxId);
    if (source === "scan" || source === "daily") return;
    try {
      const recovered = usageFromProjections(sandboxId, threadIds.map(id => this.readProjectionCache(id, false)));
      if (!recovered) return;
      const previous = this.usageStore.load(sandboxId);
      if (previous?.fromTurns) {
        const seen = new Set(previous.scan?.files.flatMap(f => f.records.map(r => r.dedupeKey)));
        if (recovered.scan?.files.every(f => f.records.every(r => seen.has(r.dedupeKey)))) return;
      }
      this.usageStore.save(recovered);
    } catch (err) {
      console.warn(`[hub] usage recovery of ${sandboxId} failed: ${redactForLog(err)}`);
    }
  }

  expiredUsage() {
    const chats = Object.values(this.state.getHub()?.expiredThreads ?? {});
    const ids = new Set(chats.map(chat => chat.sandboxId));
    let missing = 0;
    let partial = 0;
    for (const id of ids) {
      const source = this.usageStore.source(id);
      if (source === "empty" || source === "missing") missing++;
      else if (source !== "scan") partial++;
    }
    return { total: ids.size, missing, partial };
  }

  usageStatus(sb: HubSandboxRecord) {
    const saved = this.usageStore.load(sb.sandboxId);
    const devin = sb.threadIds.some(id => {
      const instance = this.threadShells.get(id)?.providerInstanceId;
      return typeof instance === "string" && this.lifecycle.providerSessions.isDevinAcpInstance(instance);
    });
    return {
      source: this.usageStore.source(sb.sandboxId),
      captureFailed: !!sb.usageCaptureFailed,
      savedAt: saved?.harvestedAt ?? null,
      devin,
      needsAccess: Boolean(saved?.summary?.accessRequests?.length),
    };
  }

  private restoreLiveSandboxes(): void {
    for (const sb of this.state.listHubSandboxes()) {
      for (const tid of sb.threadIds) this.threadToSandbox.set(tid, sb.sandboxId);
      for (const wt of sb.worktreePaths) this.worktreeToSandbox.set(wt, sb.sandboxId);
    }
    this.restoreThreadShells();
    for (const sb of this.state.listHubSandboxes()) {
      if (sb.phase === "running") {
        this.attachBridge(sb);
        // A link made before the restart still holds; one the settings changed since is made or taken away
        if (sb.selfLink) void this.selfLink.connect(sb.sandboxId);
        if (sb.sharedPeers) void this.sharedPeers.connect(sb.sandboxId);
      }
    }
  }

  /**
   * After a restart: every chat whose VM still exists (asleep, booting or running) keeps its sidebar
   * row until its VM reports its own. A chat with no stored row (its VM slept before the Hub kept
   * rows) gets one built from its cached projection, else from the project's defaults. Rows of
   * chats whose sandbox is gone are deleted.
   */
  private restoreThreadShells(): void {
    let restored = 0;
    let rebuilt = 0;
    for (const sb of this.state.listHubSandboxes()) {
      if (sb.phase === "destroying") continue;
      const project = this.state.getAllProjects(this.config)[sb.project];
      for (const threadId of sb.threadIds) {
        // Archived while its VM slept (the VM has not applied it yet): it stays off the active list
        if (archivedWhileAsleep(sb, threadId)) continue;
        let row = this.shellStore.load(threadId);
        if (row) {
          restored++;
        } else {
          const cached = this.readProjectionCache(threadId);
          row = restoredShellRow({
            threadId,
            hubProjectId: sb.hubProjectId,
            providerInstanceId: project?.defaultProvider ?? "claudeAgent",
            model: project?.defaultModel ?? "claude-opus-5-5",
            at: sb.sleepingSince ?? sb.lastActiveAt ?? sb.createdAt,
            projectionThread: (cached?.thread as Record<string, unknown> | undefined) ?? null,
          });
          this.shellStore.save(threadId, row);
          rebuilt++;
        }
        this.threadShells.set(threadId, row);
      }
    }
    // Read-only settled chats whose parked VM expired keep their row without a sandbox
    for (const record of Object.values(this.state.getHub()?.expiredThreads ?? {})) {
      const project = this.state.getAllProjects(this.config)[record.project];
      let row = this.shellStore.load(record.threadId);
      if (row) {
        restored++;
      } else {
        const cached = this.readProjectionCache(record.threadId);
        row = restoredShellRow({
          threadId: record.threadId,
          hubProjectId: record.hubProjectId,
          providerInstanceId: project?.defaultProvider ?? "claudeAgent",
          model: project?.defaultModel ?? "claude-opus-5-5",
          at: record.expiredAt,
          projectionThread: (cached?.thread as Record<string, unknown> | undefined) ?? null,
        });
        rebuilt++;
      }
      this.threadShells.set(record.threadId, row);
      this.shellStore.save(record.threadId, row);
    }
    for (const threadId of this.shellStore.storedThreadIds()) {
      if (!this.keepsStoredShell(threadId)) this.shellStore.remove(threadId);
    }
    if (restored + rebuilt > 0) console.log(`[hub] restored ${restored} chat row(s) from disk, rebuilt ${rebuilt} without one`);
  }

  /** A row is kept on disk only while its chat is bound to a sandbox that still exists, or is read only. */
  private keepsStoredShell(threadId: string): boolean {
    if (!this.threadShells.has(threadId)) return false;
    if (this.expiredThread(threadId)) return true;
    const sandboxId = this.threadToSandbox.get(threadId);
    const sb = sandboxId ? this.state.getHubSandbox(sandboxId) : undefined;
    return !!sb && sb.phase !== "destroying" && sb.threadIds.includes(threadId);
  }

  private setThreadShell(threadId: string, row: Record<string, unknown>): void {
    const previous = this.threadShells.get(threadId);
    const sandboxId = this.threadToSandbox.get(threadId);
    if (
      sandboxId && previous && isLiveThreadRow(previous) && !isLiveThreadRow(row) &&
      !this.vmHealthBusy(sandboxId) && this.state.getHubSandbox(sandboxId)?.phase === "running"
    ) {
      this.scheduleUsageHarvest(sandboxId, "turn");
    }
    this.threadShells.set(threadId, row);
    this.shellStore.save(threadId, row);
    this.mcp.notifyThreadChanged(threadId);
  }

  private deleteThreadShell(threadId: string): void {
    this.threadShells.delete(threadId);
    this.shellStore.remove(threadId);
    this.mcp.notifyThreadChanged(threadId);
  }

  stop(): void {
    this.stopped = true;
    this.cancelBackgroundProjectBakes();
    if (this.providerUpdateBakeTimer) clearTimeout(this.providerUpdateBakeTimer);
    this.providerUpdateBakeTimer = null;
    this.pendingProviderUpdateBake.clear();
    this.providerUpdateBakeController?.abort();
    if (this.selfUpdateClientCycleTimer) clearTimeout(this.selfUpdateClientCycleTimer);
    this.selfUpdateClientCycleTimer = null;
    if (this.parkedSweepTimer) clearInterval(this.parkedSweepTimer);
    this.parkedSweepTimer = null;
    if (this.vmHealthTimer) clearInterval(this.vmHealthTimer);
    this.vmHealthTimer = null;
    this.shellStore.flush();
    for (const timer of this.pauseRetries.values()) clearTimeout(timer);
    this.pauseRetries.clear();
    for (const timer of this.asleepDeleteTimers.values()) clearTimeout(timer);
    this.asleepDeleteTimers.clear();
    for (const run of this.projectCloneRuns.values()) this.stopProjectCloneTicker(run);
    this.peerLinkHttp.stop();
    this.selfLink.stop();
    this.sharedPeers.stop();
    for (const bridge of this.bridges.values()) {
      bridge.stop();
    }
    this.bridges.clear();
    this.media.closeAll(MEDIA_RETRY_CLOSE, "The Hub is restarting");
    this.tunnel.closeAll(1001, "The Hub is restarting");
    this.portGateway?.closeAll();
    this.lifecycle.providerSessions.stop();
  }

  /**
   * For a sign-out of a synced provider instance, returns a hook that forgets the stored session
   * once the VM confirms it. A mere `unauthenticated` status never deletes it (it can be transient).
   */
  /**
   * Answers a provider setup stream with an idle snapshot and keeps it open, so the panel shows a
   * settled state (not "Checking…" or an error) while no VM runs. A bridge that opens later takes
   * the stream over (`adoptLocalProviderStreams`).
   */
  private serveProviderStreamLocally(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
  ): void {
    if (!this.clients.has(ws)) return;
    const instanceId = providerInstanceIdOf(payload);
    if (!instanceId) {
      sendRpcExitFailure(ws, reqId, `Invalid instanceId for ${tag}`);
      return;
    }
    if (tag === "provider.chatgpt.handoff.subscribe") {
      // A handoff attempt is an action stream, not provider state: there is no idle snapshot to invent.
      sendRpcExitFailure(ws, reqId, NO_VM_PROVIDER_SETUP_DETAIL);
      return;
    }
    ws.data.upstreamRequests.delete(String(reqId));
    ws.data.localStreams.set(String(reqId), { rawId: reqId, tag, payload });
    const providers = this.buildHubServerConfig().providers;
    sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values: [idleProviderSetupState(tag, instanceId, providers)] });
  }

  /**
   * Forwards a provider setup stream to a VM, which becomes the client's VM for that instance's
   * setup. If that VM goes away, the stream moves to another open VM (chosen like a new flow), or
   * falls back to the idle snapshot when none is open.
   */
  private forwardProviderStream(
    bridge: HubVmBridge,
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
  ): void {
    const lostSandboxId = bridge.sandbox.sandboxId;
    const instanceId = providerInstanceIdOf(payload);
    if (instanceId) {
      this.providerSetupRouter.bind(ws.data.clientId, instanceId, lostSandboxId);
      let streams = this.providerStreams.get(ws);
      if (!streams) this.providerStreams.set(ws, (streams = new Map()));
      streams.set(String(reqId), { rawId: reqId, tag, payload, headers, instanceId });
    }
    // The stream's first chunk is the VM's current state, which can be a sign-in that finished long
    // ago (even one signed out since): only a `succeeded` that follows another phase is a new sign-in
    let sawUnfinished = false;
    const onValues =
      tag === "provider.auth.subscribe"
        ? (values: unknown[]) => {
            for (let i = 0; i < values.length; i++) {
              const value = this.devinAuthCallbacks.rewriteAuthState(lostSandboxId, values[i], Date.now());
              values[i] = value;
              if (!succeededSignIn(value)) sawUnfinished = true;
              else if (sawUnfinished) this.noteSignIns(lostSandboxId, [value]);
            }
          }
        : undefined;
    let upReqId = "";
    upReqId = bridge.forwardToClient(
      ws,
      reqId,
      tag,
      payload,
      headers,
      undefined,
      () => {
        if (!this.clients.has(ws)) return;
        const reqKey = String(reqId);
        if (tag === "provider.chatgpt.handoff.subscribe") {
          // Reopening the subscribe would start a new handoff attempt; the attempted one ended with its VM.
          ws.data.upstreamRequests.delete(reqKey);
          this.providerStreams.get(ws)?.delete(reqKey);
          sendRpcExitFailure(ws, reqId, "Upstream VM disconnected");
          return;
        }
        const reroute = () => {
          if (!this.clients.has(ws)) return;
          if (instanceId && !this.providerStreams.get(ws)?.has(reqKey)) return;
          // A stopping bridge still reports open while it fails its calls, so skip it by id
          const open = (id: string) => id !== lostSandboxId && this.bridges.get(id)?.isOpen() === true;
          const route = instanceId
            ? this.providerSetupRouter.route(
                ws.data.clientId,
                instanceId,
                tag,
                this.providerSetupSandboxIds().filter(open),
                (id) => this.vmRunLoad(id, instanceId),
                true,
                (id) => this.providerSetupVmHealthy(id),
              )
            : null;
          const nextId =
            route?.kind === "vm"
              ? route.sandboxId
              : Array.from(this.bridges.values()).find((b) => b.sandbox.phase === "running" && open(b.sandbox.sandboxId))
                  ?.sandbox.sandboxId;
          const next = nextId ? this.bridges.get(nextId) : undefined;
          if (next) {
            this.forwardProviderStream(next, ws, reqId, tag, payload, headers);
          } else {
            this.serveProviderStreamLocally(ws, reqId, tag, payload);
          }
        };

        const waitingOnLiveVm =
          this.isLiveSandbox(lostSandboxId) && !this.inFlightSleeps.has(lostSandboxId) && !this.upsizeProgress.has(lostSandboxId);
        const sb = waitingOnLiveVm ? this.state.getHubSandbox(lostSandboxId) : undefined;
        if (!sb) {
          reroute();
          return;
        }

        void (async () => {
          let reopened: HubVmBridge | null = null;
          try {
            reopened = await this.ensureBridgeOpen(sb, 10_000);
          } catch {
            reopened = null;
          }
          if (!this.clients.has(ws)) return;
          if (instanceId && !this.providerStreams.get(ws)?.has(reqKey)) return;
          const ref = ws.data.upstreamRequests.get(reqKey);
          if (ref && (ref.sandboxId !== lostSandboxId || ref.upReqId !== upReqId)) return;
          if (
            reopened?.isOpen() &&
            this.isLiveSandbox(lostSandboxId) &&
            !this.inFlightSleeps.has(lostSandboxId) &&
            !this.upsizeProgress.has(lostSandboxId)
          ) {
            this.forwardProviderStream(reopened, ws, reqId, tag, payload, headers);
            return;
          }
          reroute();
        })().catch((err) => {
          console.warn("[hub] provider setup stream reconnect failed:", err instanceof Error ? err.message : err);
          reroute();
        });
      },
      onValues,
    );
  }

  /**
   * Moves the client's setup streams for an instance to the VM its setup command just went to, so
   * the panel follows the flow it started there.
   */
  private rehomeProviderStreams(ws: ServerWebSocket<HubWsData>, instanceId: string, bridge: HubVmBridge): void {
    const streams = this.providerStreams.get(ws);
    for (const [key, s] of streams ?? []) {
      const ref = ws.data.upstreamRequests.get(key);
      if (!ref) {
        streams?.delete(key); // ended, interrupted, or served locally
        continue;
      }
      if (s.instanceId !== instanceId || ref.sandboxId === bridge.sandbox.sandboxId) continue;
      ws.data.upstreamRequests.delete(key);
      this.bridges.get(ref.sandboxId)?.sendInterrupt(ref.upReqId);
      this.forwardProviderStream(bridge, ws, s.rawId, s.tag, s.payload, s.headers);
    }
    // A subscribe that opened before any usable VM was answered locally and therefore never entered
    // providerStreams. Adopt it now or the panel never sees the flow starting on this VM.
    for (const [key, sub] of ws.data.localStreams) {
      if (!PROVIDER_SETUP_STREAMS.has(sub.tag) || ws.data.upstreamRequests.has(key)) continue;
      if (providerInstanceIdOf(sub.payload) !== instanceId) continue;
      ws.data.localStreams.delete(key);
      this.forwardProviderStream(bridge, ws, sub.rawId, sub.tag, sub.payload, []);
    }
  }

  /** Pushes a captured Devin link into panels whose auth stream is already open on the reporting VM. */
  private pushDevinAuthReport(sandboxId: string, pending: PendingDevinAuth): void {
    const state = this.devinAuthCallbacks.rewrittenBoundState(pending, Date.now());
    if (!state) return;
    for (const client of this.clients) {
      const streams = this.providerStreams.get(client);
      for (const [key, stream] of streams ?? []) {
        if (stream.tag !== "provider.auth.subscribe" || stream.instanceId !== pending.instanceId) continue;
        if (client.data.upstreamRequests.get(key)?.sandboxId !== sandboxId) continue;
        sendRpcFrame(client, { _tag: "Chunk", requestId: stream.rawId, values: [state] });
      }
    }
  }

  /** Running VMs that are not being destroyed, oldest first. */
  private liveSandboxIds(): string[] {
    return this.state
      .listHubSandboxes()
      .filter((s) => s.phase === "running" && !this.destroyingSandboxes.has(s.sandboxId))
      .map((s) => s.sandboxId);
  }

  private isLiveSandbox(sandboxId: string): boolean {
    return this.state.getHubSandbox(sandboxId)?.phase === "running" && !this.destroyingSandboxes.has(sandboxId);
  }

  /** Running VMs eligible for provider setup: not sleeping or resizing, with open bridges preferred. */
  private providerSetupSandboxIds(extraEligible: Array<string | undefined> = []): string[] {
    const running = this.liveSandboxIds().filter((id) => !this.inFlightSleeps.has(id) && !this.upsizeProgress.has(id));
    const open = running.filter((id) => this.bridges.get(id)?.isOpen() === true);
    const preferred = open.length > 0 ? [...open] : [...running];
    // A continuation's flowId exists only on its sticky VM: keep that VM eligible even while its
    // bridge is reconnecting, so `ensureBridgeOpen` gets the chance to wait for it.
    for (const id of extraEligible) {
      if (id && running.includes(id) && !preferred.includes(id)) preferred.push(id);
    }
    return preferred;
  }

  /** VM health classes that should not receive a provider sign-in flow when a healthier VM exists. */
  private providerSetupVmHealthy(sandboxId: string): boolean {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || sb.phase !== "running") return false;
    const cls = this.vmHealth.confirmedVmClass(this.vmHealthSandbox(sb), Date.now(), this.vmHealthBusy(sandboxId));
    return cls === "ok" || cls === "unknown";
  }

  /** Whether chats on this VM are running a turn: on this provider instance, or on any. */
  private vmRunLoad(sandboxId: string, instanceId: string): VmRunLoad {
    const load: VmRunLoad = { onInstance: false, any: false };
    for (const [threadId, row] of this.threadShells) {
      if (this.threadToSandbox.get(threadId) !== sandboxId) continue;
      const t = threadRunLoad(row, instanceId);
      load.onInstance ||= t.onInstance;
      load.any ||= t.any;
    }
    return load;
  }

  private sendDevinCompleteError(ws: ServerWebSocket<HubWsData>, reqId: string | number, instanceId: string, detail: string): void {
    sendRpcExitFail(ws, reqId, { _tag: "ProviderSetupError", instanceId, operation: "complete", detail });
  }

  /**
   * Devin's ACP `authenticate` owns no T3 browser interaction, so the VM cannot accept
   * `provider.auth.complete`. For a Hub-captured Devin flow the Hub validates the paste strictly and
   * loops the callback back inside the same VM instead.
   */
  private async handleDevinAuthComplete(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    payload: unknown,
  ): Promise<boolean> {
    const instanceId = providerInstanceIdOf(payload);
    const flowId = (payload as { flowId?: unknown } | null)?.flowId;
    if (!instanceId || typeof flowId !== "string" || !flowId) return false;
    const pending = this.devinAuthCallbacks.pendingFor(instanceId, flowId, Date.now());
    if (!pending) return false;

    if (!this.devinAuthCallbacks.beginCallbackDelivery(pending)) {
      this.sendDevinCompleteError(ws, reqId, instanceId, "The sign-in response was already sent. Wait for Devin to finish.");
      return true;
    }
    const callback = validateDevinCallbackUrl(pending, (payload as { callbackUrl?: unknown } | null)?.callbackUrl);
    if (!callback.ok) {
      this.devinAuthCallbacks.finishCallbackDelivery(pending, false);
      this.sendDevinCompleteError(ws, reqId, instanceId, callback.detail);
      return true;
    }
    const sb = this.state.getHubSandbox(pending.sandboxId);
    if (!sb || sb.phase !== "running") {
      this.devinAuthCallbacks.finishCallbackDelivery(pending, false);
      this.sendDevinCompleteError(ws, reqId, instanceId, "This sign-in is no longer active because its Boat VM is not running.");
      return true;
    }

    const remoteFile = `~/.t3-sentinel/devin-auth-callback-${randomUUID()}`;
    const localDir = mkdtempSync(join(tmpdir(), "t3-devin-callback-"));
    const localFile = join(localDir, "callback-url");
    try {
      writeFileSync(localFile, callback.url.toString(), { mode: 0o600 });
      await this.boat.execOk(pending.sandboxId, "mkdir -p ~/.t3-sentinel && chmod 700 ~/.t3-sentinel", 15);
      await this.boat.upload(pending.sandboxId, localFile, remoteFile);
      const nodeScript = devinCallbackDeliveryNodeScript();
      const script = [
        "set -eu",
        `f="$HOME/${remoteFile.slice(2)}"`,
        'trap \'rm -f "$f"\' EXIT',
        'test -f "$f"',
        `CALLBACK_FILE="$f" node -e '${nodeScript}'`,
      ].join("\n");
      await this.boat.execOk(pending.sandboxId, script, 15);
    } catch {
      this.devinAuthCallbacks.finishCallbackDelivery(pending, false);
      await this.boat.exec(pending.sandboxId, `rm -f "$HOME/${remoteFile.slice(2)}"`, 10).catch(() => {});
      this.sendDevinCompleteError(ws, reqId, instanceId, "Could not deliver the sign-in response. Start sign-in again.");
      return true;
    } finally {
      rmSync(localDir, { recursive: true, force: true });
    }

    this.devinAuthCallbacks.finishCallbackDelivery(pending, true);
    sendRpcExitSuccess(ws, reqId, {
      instanceId,
      phase: "verifying",
      flowId,
      authorizationUrl: null,
      expiresAt: null,
      message: "Waiting for Devin to finish sign-in.",
      interaction: null,
    });
    return true;
  }

  /**
   * Provider setup for one instance: the client's VM for that instance, never a VM where a chat
   * runs a turn on it (T3 restarts the provider on sign-in, which interrupts that turn). See
   * `ProviderSetupRouter`. Returns false when no VM runs, for the no-VM answers.
   */
  private async routeProviderSetup(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
  ): Promise<boolean> {
    const instanceId = providerInstanceIdOf(payload);
    if (!instanceId) return false;
    if (tag === "provider.auth.complete" && (await this.handleDevinAuthComplete(ws, reqId, payload))) return true;
    const isStream = PROVIDER_SETUP_STREAMS.has(tag);
    const sticky = isStream || FLOW_CONTINUATION_COMMANDS.has(tag) ? this.providerSetupRouter.stickyVm(ws.data.clientId, instanceId) : undefined;
    // Decided synchronously: frames are handled concurrently, and `subscribe` + `start` must agree
    const route = this.providerSetupRouter.route(
      ws.data.clientId,
      instanceId,
      tag,
      this.providerSetupSandboxIds([sticky]),
      (id) => this.vmRunLoad(id, instanceId),
      isStream,
      (id) => this.providerSetupVmHealthy(id),
    );
    if (route.kind === "none") return false;
    const operation = tag.replace(/^provider\./, "");
    if (route.kind === "busy") {
      console.log(`[hub] ${tag} for ${instanceId} refused: every running VM has a chat running a turn on it`);
      sendRpcExitFail(ws, reqId, { _tag: "ProviderSetupError", instanceId, operation, detail: providerSetupBusyDetail(tag) });
      return true;
    }
    const sb = this.state.getHubSandbox(route.sandboxId);
    let bridge: HubVmBridge | null = null;
    try {
      if (sb) bridge = await this.ensureBridgeOpen(sb);
    } catch {
      bridge = null;
    }
    if (!bridge) {
      if (isStream) {
        this.serveProviderStreamLocally(ws, reqId, tag, payload);
      } else {
        sendRpcExitFail(ws, reqId, {
          _tag: "ProviderSetupError",
          instanceId,
          operation,
          detail: "The Boat VM for provider setup did not answer. Try again.",
        });
      }
      return true;
    }
    if (isStream) {
      this.forwardProviderStream(bridge, ws, reqId, tag, payload, headers);
      return true;
    }
    this.rehomeProviderStreams(ws, instanceId, bridge);
    const signOut = this.signOutHook(tag, payload);
    const sandboxId = bridge.sandbox.sandboxId;
    bridge.forwardToClient(ws, reqId, tag, payload, headers, (exit) => {
      signOut?.(exit);
      if (exit._tag === "Success") {
        if (tag === "provider.auth.cancel") {
          const flowId = (payload as { flowId?: unknown } | null)?.flowId;
          if (typeof flowId === "string" && flowId) this.devinAuthCallbacks.clearFlow(instanceId, flowId);
        }
        this.noteSignIns(sandboxId, [exit.value]);
      }
    });
    return true;
  }

  /**
   * `server.acceptAcpRegistryUrlAuth` answers the elicitation on the VM that raised it. That VM may
   * be running a turn on the provider: accepting the registry URL auth is part of that flow, never
   * a provider restart, so the normal provider-setup busy rule does not apply.
   */
  private async routeAcpRegistryUrlAuth(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    payload: unknown,
    headers: unknown,
  ): Promise<void> {
    const instanceId = providerInstanceIdOf(payload);
    const elicitationId = (payload as { elicitationId?: unknown } | null)?.elicitationId;
    if (!instanceId || typeof elicitationId !== "string" || !elicitationId) {
      sendRpcExitFailure(ws, reqId, "Invalid server.acceptAcpRegistryUrlAuth payload");
      return;
    }
    const eligible = this.liveSandboxIds().filter((id) => !this.inFlightSleeps.has(id) && !this.upsizeProgress.has(id));
    const live = (id: string | undefined) => id !== undefined && eligible.includes(id);

    let sandboxId = this.providerBook.sandboxForElicitation(instanceId, elicitationId);
    if (!live(sandboxId)) sandboxId = undefined;
    if (!sandboxId) {
      const sticky = this.providerSetupRouter.stickyVm(ws.data.clientId, instanceId);
      if (live(sticky)) sandboxId = sticky;
    }
    if (!sandboxId) {
      const open = eligible.filter((id) => this.bridges.get(id)?.isOpen() === true);
      sandboxId = (open.length > 0 ? open : eligible)[0];
    }

    const sb = sandboxId ? this.state.getHubSandbox(sandboxId) : undefined;
    if (!sb) {
      sendRpcExitFailure(ws, reqId, "No live Boat VM is available to authorize this registry sign-in. Start a thread on Boat, then try again.");
      return;
    }
    try {
      const bridge = await this.ensureBridgeOpen(sb);
      bridge.forwardToClient(ws, reqId, "server.acceptAcpRegistryUrlAuth", payload, headers);
    } catch {
      sendRpcExitFailure(ws, reqId, "The Boat VM that raised this registry sign-in did not answer. Try again.");
    }
  }

  /**
   * A `ProviderAuthState` reporting a finished sign-in on a VM: capture that VM's credentials now,
   * even if it was already signed in, so new VMs get the new copy. Once per flow.
   */
  private noteSignIns(sandboxId: string, values: unknown[]): void {
    for (const value of values) {
      const signIn = succeededSignIn(value);
      if (!signIn || !this.lifecycle.providerSessions.isEnabled(signIn.instanceId)) continue;
      if (signIn.flowId !== null) {
        const key = `${sandboxId}\0${signIn.instanceId}\0${signIn.flowId}`;
        if (this.capturedSignIns.has(key)) continue;
        this.capturedSignIns.add(key);
      }
      console.log(`[sessions] ${signIn.instanceId} sign-in succeeded on ${sandboxId}; capturing its session`);
      this.lifecycle.providerSessions.captureAfterSignIn(sandboxId, signIn.instanceId);
    }
  }

  /**
   * Forwards an environment stream the Hub keeps open (automations, previews...). When its VM goes
   * away (sleep, destroy) the stream moves to another open VM, or waits quietly for the next one,
   * instead of failing with "The environment request failed."
   */
  private forwardKeepOpenStream(
    bridge: HubVmBridge,
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
  ): void {
    const lostSandboxId = bridge.sandbox.sandboxId;
    const onLost = () => {
      if (!this.clients.has(ws) || !ws.data.localStreams.has(String(reqId))) return;
      const next = Array.from(this.bridges.values()).find(
        (b) => b.sandbox.sandboxId !== lostSandboxId && b.sandbox.phase === "running" && b.isOpen(),
      );
      if (next) this.forwardKeepOpenStream(next, ws, reqId, tag, payload, headers);
    };
    const onValues =
      tag === "subscribeDiscoveredLocalServers" && (bridge.sandbox.selfLink || bridge.sandbox.sharedPeers)
        ? (values: unknown[]) => {
            for (const value of values as Array<{ servers?: unknown } | null>) {
              if (Array.isArray(value?.servers)) value.servers = withoutLinkForwarders(value.servers, bridge.sandbox);
            }
          }
        : undefined;
    bridge.forwardToClient(ws, reqId, tag, payload, headers, undefined, onLost, onValues);
  }

  /** Gives streams that were waiting for a VM to one whose bridge just opened. */
  private adoptKeepOpenStreams(sandboxId: string): void {
    const bridge = this.bridges.get(sandboxId);
    if (!bridge?.isOpen()) return;
    for (const client of this.clients) {
      for (const [key, sub] of client.data.localStreams) {
        if (!KEEP_OPEN_SUBSCRIPTIONS.has(sub.tag) || client.data.upstreamRequests.has(key)) continue;
        if (sub.tag === "subscribeDiscoveredLocalServers" && this.portGateway) continue;
        this.forwardKeepOpenStream(bridge, client, sub.rawId, sub.tag, sub.payload ?? {}, []);
      }
    }
  }

  /** Hands provider setup streams the Hub answered locally to a VM whose bridge just opened. */
  private adoptLocalProviderStreams(sandboxId: string): void {
    const bridge = this.bridges.get(sandboxId);
    if (!bridge?.isOpen()) return;
    for (const client of this.clients) {
      for (const [key, sub] of client.data.localStreams) {
        if (!PROVIDER_SETUP_STREAMS.has(sub.tag)) continue;
        client.data.localStreams.delete(key);
        this.forwardProviderStream(bridge, client, sub.rawId, sub.tag, sub.payload, []);
      }
    }
  }

  private signOutHook(tag: string, payload: unknown): PendingUpstreamCall["onExit"] {
    if (!PROVIDER_LOGOUT_METHODS.has(tag)) return undefined;
    const instanceId = (payload as { instanceId?: unknown } | null)?.instanceId;
    if (typeof instanceId !== "string") return undefined;
    const persisted = this.lifecycle.providerSessions.isEnabled(instanceId);
    return (exit) => {
      if (exit._tag !== "Success") return;
      // No other VM's earlier sign-in vouches for the instance anymore
      this.providerBook.forgetInstance(instanceId);
      if (persisted) this.lifecycle.providerSessions.forget(instanceId);
    };
  }

  createPairingLink(): { url: string; code: string; expiresAt: string } {
    if (!this.config.hub) throw new Error("Hub is not configured in sentinel.yaml");
    const { code, expiresAt } = this.auth.newPairingCode();
    const url = `${this.publicOrigin}/pair#token=${encodeURIComponent(code)}`;
    return { url, code, expiresAt };
  }

  /** Mint a long-lived machine Bearer token for headless MCP clients (e.g. Zumith). Stored hashed only. */
  mintClientToken(label = "machine"): { clientId: string; token: string; label: string; pairedAt: string } {
    if (!this.config.hub) throw new Error("Hub is not configured in sentinel.yaml");
    const token = randomToken(32);
    const clientId = randomUUID();
    const pairedAt = new Date().toISOString();
    const cleanLabel = label.trim() || "machine";
    this.state.updateHub((h) => {
      h.clients.push({
        id: clientId,
        tokenHash: hashToken(token),
        label: cleanLabel,
        pairedAt,
        lastSyncedSandboxId: null,
      });
    });
    console.log(`[hub] minted machine Bearer token for "${cleanLabel}" (clientId=${clientId})`);
    return { clientId, token, label: cleanLabel, pairedAt };
  }

  get publicOrigin(): string {
    return this.options.pairingOrigin ?? `https://${this.config.hub!.host}`;
  }

  getAuth(): SlotAuth {
    return this.auth;
  }

  private buildDescriptor(): Record<string, unknown> {
    const hub = this.state.ensureHub(this.config.hub?.label ?? "Boat", Object.keys(this.state.getAllProjects(this.config)));
    const base = this.state.getTemplates().descriptor ?? {
      environmentId: hub.environmentId,
      label: hub.label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: this.config.t3.version === "latest" ? "0.0.0" : this.config.t3.version,
      orchestrationProtocolVersion: 2,
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        attachmentUploads: true,
        projectCloneTracking: true,
      },
    };
    const caps: Record<string, unknown> = {
      ...((base.capabilities as Record<string, unknown> | undefined) ?? {}),
      projectCloneTracking: true,
      mcpModeLimitHeader: true,
      linkFence: true,
      peerLinkPairingCodes: true,
      // The Hub as a link's destination (`HubPeerLinkHttpHandler`): another environment reads its
      // threads over `/api/links/thread/*` and pairs a client or link over `/api/peer-link/client-pairing`
      linkThreadStream: true,
      linkClientPairing: true,
      linkPairingForLink: true,
      wrappedHistory: true,
    };
    delete caps.accessTokenRenewal;
    // Strip capabilities harvested from VM templates that the Hub HTTP layer does not serve directly.
    delete caps.mcpHostedApproval;
    delete caps.mcpApprovalCodes;
    // Sentinel Hub has no offline staging slot: base-t3 is the live snapshot. Never invite the
    // desktop's two-phase staging flow, which would overwrite it and hide the real update progress.
    delete caps.serverUpdateStaging;
    if (this.config.hub?.preview?.mode === "desktop-proxy") delete caps.serverBrowser;
    return {
      ...base,
      ...(this.config.t3.version !== "latest" ? { serverVersion: this.config.t3.version } : {}),
      environmentId: hub.environmentId,
      label: hub.label,
      capabilities: caps,
    };
  }

  /** `subscribeAuthAccess` snapshot: paired clients (including peer links) and active pairing codes. */
  private buildAuthAccessSnapshot(currentClientId: string): Record<string, unknown> {
    const hub = this.state.getHub();
    const connectedIds = new Set(Array.from(this.clients, (c) => c.data.clientId));
    const session = this.buildAuthSession();
    const legacySet = new Set<string>(DEFAULT_T3_SCOPES);
    const filterLegacy = (perms: readonly string[]): string[] => perms.filter((s) => legacySet.has(s));
    const pairingLinks = this.auth.listPairingLinks().map((entry) => {
      const perms = entry.scopes ?? [...DEFAULT_T3_PERMISSIONS];
      return {
        id: entry.id,
        scopes: filterLegacy(perms),
        permissions: perms,
        subject: entry.purpose === "peer-link" ? "peer-link" : "pairing",
        ...(entry.label ? { label: entry.label } : {}),
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      };
    });
    return {
      version: 1,
      revision: Math.max(this.authAccessRevision, (hub?.clients.length ?? 0) + pairingLinks.length),
      type: "snapshot",
      payload: {
        pairingLinks,
        clientSessions: (hub?.clients ?? []).map((c) => {
          const perms = c.scopes ?? (c.access ? mcpClientScopes(c.access) : (session.permissions as string[]));
          const scopes = c.scopes || c.access ? filterLegacy(perms) : (session.scopes as string[]);
          return {
            sessionId: c.id,
            subject: c.label,
            scopes,
            permissions: perms,
            method: "bearer-access-token",
            client: { label: c.label, deviceType: c.peerLink ? "bot" : "unknown" },
            issuedAt: c.pairedAt,
            expiresAt: c.expiresAt ?? session.expiresAt,
            lastConnectedAt: null,
            connected: connectedIds.has(c.id),
            current: c.id === currentClientId,
          };
        }),
      },
    };
  }

  private broadcastAuthAccessSnapshot(): void {
    this.authAccessRevision += 1;
    // A revoked (or expired) link's open thread streams end at once
    this.peerLinkHttp.pruneRevokedClients();
    for (const client of this.clients) {
      for (const [, sub] of client.data.localStreams) {
        if (sub.tag === "subscribeAuthAccess") {
          sendRpcFrame(client, {
            _tag: "Chunk",
            requestId: sub.rawId,
            values: [this.buildAuthAccessSnapshot(client.data.clientId)],
          });
        }
      }
    }
  }

  private buildAuthSession(): Record<string, unknown> {
    const expiresAt = new Date(Date.now() + CLIENT_TOKEN_TTL_SECS * 1000).toISOString();
    const base = this.state.getTemplates().authSession ?? {
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
      scopes: [...DEFAULT_T3_SCOPES],
      permissions: [...DEFAULT_T3_PERMISSIONS],
      sessionMethod: "bearer-access-token",
    };
    const authDesc =
      base.auth && typeof base.auth === "object"
        ? { ...(base.auth as Record<string, unknown>), sessionMethods: ["bearer-access-token"] }
        : {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["bearer-access-token"],
            sessionCookieName: "t3_session",
          };
    return {
      ...base,
      authenticated: true,
      auth: authDesc,
      scopes: Array.isArray(base.scopes) && base.scopes.length > 0 ? base.scopes : [...DEFAULT_T3_SCOPES],
      permissions:
        Array.isArray(base.permissions) && base.permissions.length > 0
          ? base.permissions
          : [...DEFAULT_T3_PERMISSIONS],
      sessionMethod: "bearer-access-token",
      expiresAt,
    };
  }

  private buildHubServerConfig(): Record<string, unknown> {
    const hub = this.state.ensureHub(this.config.hub?.label ?? "Boat", Object.keys(this.state.getAllProjects(this.config)));
    const desc = this.buildDescriptor();
    // Fallback before first VM/bake harvests the real ServerConfig
    const fallbackSettings = {
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", enabled: true },
      },
    };
    const effectiveFallbackSettings = isEmptySettingsOverlay(hub.settingsOverlay)
      ? fallbackSettings
      : applySettingsOverlay(fallbackSettings, hub.settingsOverlay);
    const cached = hub.serverConfig && typeof hub.serverConfig === "object" ? portableServerConfig(hub.serverConfig) : null;
    if (cached) {
      // A bake can seed providers before its settings capture is usable.
      const settings = isFullServerSettings(cached.settings) ? cached.settings : effectiveFallbackSettings;
      const cachedAuth =
        cached.auth && typeof cached.auth === "object"
          ? {
              ...(cached.auth as Record<string, unknown>),
              policy: "remote-reachable",
              sessionMethods: ["bearer-access-token"],
            }
          : {
              policy: "remote-reachable",
              bootstrapMethods: ["one-time-token"],
              sessionMethods: ["bearer-access-token"],
              sessionCookieName: "t3_session",
            };
      return {
        ...cached,
        ...(Array.isArray(cached.providers)
          ? { providers: providersWithCurrentUsageAccess(this.withProviderAccountEmails(cached.providers), settings) }
          : {}),
        environment: desc,
        auth: cachedAuth,
        settings,
        scratchWorkspaceRoot:
          typeof cached.scratchWorkspaceRoot === "string" && cached.scratchWorkspaceRoot
            ? cached.scratchWorkspaceRoot
            : "/home/user/.t3/scratch",
        newProjectsRoot:
          typeof cached.newProjectsRoot === "string" && cached.newProjectsRoot ? cached.newProjectsRoot : "/home/user/.t3/projects",
      };
    }
    return {
      environment: desc,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
      cwd: "/home/user/workspace",
      keybindingsConfigPath: "/home/user/.t3/userdata/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          enabled: true,
          installed: true,
          version: "2.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: new Date().toISOString(),
          models: [
            { slug: "claude-opus-5-5", name: "Opus 5.5", isCustom: false },
            { slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false },
          ],
          slashCommands: [],
          skills: [],
        },
      ],
      availableEditors: [],
      // Required by the client's ServerConfig; the Hub exports no telemetry
      observability: {
        logsDirectoryPath: "/home/user/.t3/userdata/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      scratchWorkspaceRoot: "/home/user/.t3/scratch",
      newProjectsRoot: "/home/user/.t3/projects",
      // Every ServerSettings key has a decoding default; a VM's real settings replace these
      settings: effectiveFallbackSettings,
    };
  }

  private buildProjectShell(key: string, proj: ProjectConfig): Record<string, unknown> {
    const hub = this.state.ensureHub(this.config.hub?.label ?? "Boat", Object.keys(this.state.getAllProjects(this.config)));
    const now = new Date().toISOString();
    const projectId = hub.projectIds[key] ?? randomUUID();
    if (!hub.projectIds[key]) {
      this.state.updateHub((h) => {
        h.projectIds[key] = projectId;
      });
    }
    const override = hub.projectOverrides?.[key];
    const effective = effectiveProjectConfig(proj, override);
    const title = typeof override?.title === "string" && override.title ? override.title : effective.title ?? key;
    // The app offers "Run on Boat" for a local project whose repository identity matches; a VM's
    // captured identity wins, else it is derived from the project's repo like a T3 server does
    const derivedIdentity = proj.repo ? repositoryIdentityFor(proj.repo, effective.workdir) : null;
    const cached = hub.projectTemplates[key]?.shell;
    let shell: Record<string, unknown>;
    if (cached && typeof cached === "object") {
      const captured = (cached as { repositoryIdentity?: unknown }).repositoryIdentity;
      shell = {
        ...cached,
        id: projectId,
        title,
        workspaceRoot: effective.workdir,
        ...(!captured && derivedIdentity ? { repositoryIdentity: derivedIdentity } : {}),
        ...(proj.kind === "scratch" && !(cached as { projectIcon?: unknown }).projectIcon
          ? { projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" } }
          : {}),
      };
    } else {
      shell = {
        id: projectId,
        title,
        workspaceRoot: effective.workdir,
        ...(derivedIdentity ? { repositoryIdentity: derivedIdentity } : {}),
        ...(proj.kind === "scratch" ? { projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" } } : {}),
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
    }
    return applyProjectOverrideToShell(shell, override);
  }

  private buildHubProjects(): Record<string, unknown>[] {
    const allProjects = this.state.getAllProjects(this.config);
    const out: Record<string, unknown>[] = [];
    const removed = this.state.getHub()?.removedProjects ?? {};
    for (const [key, proj] of Object.entries(allProjects)) {
      if (proj.registerProject === false || removed[key]) continue;
      out.push(this.buildProjectShell(key, proj));
    }
    return out;
  }

  /** Push a newly registered project live into all connected T3 Desktop & Mobile clients. */
  notifyProjectAdded(projectKey: string): void {
    const proj = this.state.getAllProjects(this.config)[projectKey];
    if (!proj || proj.registerProject === false) return;
    const shell = this.buildProjectShell(projectKey, proj);
    this.broadcastShellItem({
      kind: "project.updated",
      sequence: this.state.nextHubSequence(),
      project: shell,
    });
  }

  /** Notify all connected T3 Desktop & Mobile clients that a dynamic project was removed. */
  notifyProjectRemoved(projectId: string): void {
    this.broadcastShellItem({
      kind: "project.removed",
      sequence: this.state.nextHubSequence(),
      projectId,
    });
  }

  private buildMergedShellSnapshot(): Record<string, unknown> {
    const hub = this.state.ensureHub(this.config.hub?.label ?? "Boat", Object.keys(this.state.getAllProjects(this.config)));
    return {
      schemaVersion: 2,
      snapshotSequence: hub.sequence,
      projects: this.buildHubProjects(),
      threads: Array.from(this.threadShells, ([threadId, row]) => this.servedShellRow(threadId, row)),
      archivedThreads: [],
    };
  }

  async handleHttp(req: Request, server: WebSocketUpgradeServer<HubSocketData>, origin?: string): Promise<Response | undefined> {
    if (req.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }

    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "GET" && path === "/robots.txt") {
      return applySecurityHeaders(new Response(ROBOTS_TXT, { headers: { "content-type": "text/plain; charset=utf-8" } }));
    }
    if (req.method === "GET" && path === "/health") {
      const activeSandboxes = this.state.listHubSandboxes().filter((s) => s.phase !== "destroying").length;
      return withCors(
        Response.json({
          ok: true,
          secretsMode: effectiveSecretsMode(this.config),
          provider: this.boat.name,
          activeSandboxes,
          maxSandboxes: this.config.hub?.maxSandboxes ?? 10,
        }),
      );
    }
    if (req.headers.has(SELF_LINK_HEADER)) return this.selfLink.handleHttp(req, url);
    if (req.headers.has(SHARED_PEER_HEADER)) return this.sharedPeers.handleHttp(req, url);
    if (path === "/mcp" || path === "/mcp/") {
      return this.mcp.handleHttp(req, origin);
    }
    const mcpOAuthResponse = await this.mcpOAuth.handleHttp(req, url, origin);
    if (mcpOAuthResponse) {
      return withCors(mcpOAuthResponse);
    }
    // A linked environment's reads and pairings: never a browser's, so no CORS
    const peerLinkResponse = await this.peerLinkHttp.handleHttp(req, url);
    if (peerLinkResponse) return peerLinkResponse;
    const ip = clientIpFromRequest(req);
    const hub = this.state.ensureHub(this.config.hub?.label ?? "Boat", Object.keys(this.state.getAllProjects(this.config)));

    // 1. Discovery descriptor
    if (req.method === "GET" && path === "/.well-known/t3/environment") {
      return withCors(Response.json(this.buildDescriptor()));
    }

    // 2. Pairing token exchange (rate-limited against brute-force guessing)
    if (req.method === "POST" && path === "/oauth/token") {
      if (this.rateLimiter) {
        const limit = this.rateLimiter.check("hub-pair", ip, 5, 15 * 60_000);
        if (!limit.allowed) return withCors(rateLimitedResponse(limit.retryAfterSecs));
      }
      const form = new URLSearchParams(await req.text());
      const code = form.get("subject_token") ?? "";
      const entry = this.auth.redeemClientPairingCode(code);
      if (!entry) {
        this.rateLimiter?.recordFailure("hub-pair", ip, 15 * 60_000);
        return withCors(Response.json({ error: "invalid_grant" }, { status: 400 }));
      }
      this.rateLimiter?.recordSuccess("hub-pair", ip);
      // A scoped pairing (e.g. minted by a linked environment) grants only its scopes, narrowed by `scope`
      let grantedScopes: string[] | undefined;
      if (entry.scopes) {
        const requested = form.get("scope");
        if (requested !== null && requested.trim() !== "") {
          const asked = new Set(requested.trim().split(/\s+/));
          grantedScopes = entry.scopes.filter((s) => asked.has(s));
          if (grantedScopes.length === 0) {
            return withCors(Response.json({ error: "invalid_scope" }, { status: 400 }));
          }
        } else {
          grantedScopes = [...entry.scopes];
        }
      }
      const token = randomToken(32);
      const label = form.get("client_label")?.trim() || form.get("client_device_type")?.trim() || entry.label || "T3 client";
      this.state.updateHub((h) => {
        h.clients.push({
          id: randomUUID(),
          tokenHash: hashToken(token),
          label,
          pairedAt: new Date().toISOString(),
          lastSyncedSandboxId: null,
          ...(grantedScopes ? { scopes: grantedScopes } : {}),
        });
      });
      this.broadcastAuthAccessSnapshot();
      const session = this.buildAuthSession();
      const scopes = (grantedScopes ?? (session.scopes as string[])).join(" ");
      console.log(`[hub] paired new T3 client (${label})`);
      return withCors(
        Response.json({
          access_token: token,
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: CLIENT_TOKEN_TTL_SECS,
          scope: scopes,
        }),
      );
    }

    // 3. Session probe
    if (req.method === "GET" && path === "/api/auth/session") {
      const client = authenticateClient(hub.clients, req.headers);
      if (!client) {
        return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      }
      const session = this.buildAuthSession();
      if (client.scopes) {
        // A scoped client (paired through a linked environment) holds only what it was granted
        const legacySet = new Set<string>(DEFAULT_T3_SCOPES);
        session.permissions = [...client.scopes];
        session.scopes = client.scopes.filter((s) => legacySet.has(s));
      }
      return withCors(Response.json({ ...session, sessionId: client.id }));
    }

    // 3b. Mint a pairing code (interactive or peer-link) for T3 Desktop Settings / LinkRequestCard
    if (req.method === "POST" && path === "/api/auth/pairing-token") {
      const client = authenticateClient(hub.clients, req.headers);
      if (!client) return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      const callerPerms = this.clientPermissions(client.id);
      if (!callerPerms.includes("access:write")) {
        return withCors(Response.json(environmentScopeRequiredBody("access:write"), { status: 403 }));
      }
      let body: Record<string, unknown> = {};
      try {
        const text = await req.text();
        if (text.trim()) {
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return withCors(Response.json({ error: "invalid_request", message: "Expected a JSON object" }, { status: 400 }));
          }
          body = parsed as Record<string, unknown>;
        }
      } catch {
        return withCors(Response.json({ error: "invalid_request", message: "Invalid JSON body" }, { status: 400 }));
      }
      const rawLabel = body.label;
      let label: string | undefined;
      if (rawLabel !== undefined) {
        if (typeof rawLabel !== "string" || !rawLabel.trim()) {
          return withCors(Response.json({ error: "invalid_request", message: "label must be a non-empty string" }, { status: 400 }));
        }
        label = rawLabel.trim();
      }
      const rawPurpose = body.purpose;
      if (rawPurpose !== undefined && rawPurpose !== "peer-link") {
        return withCors(Response.json({ error: "invalid_request", message: "Unsupported pairing purpose" }, { status: 400 }));
      }
      const rawAccess = body.access;
      if (rawAccess !== undefined && !isAuthMcpClientAccess(rawAccess)) {
        return withCors(Response.json({ error: "invalid_request", message: "Invalid access level" }, { status: 400 }));
      }
      if (rawPurpose === "peer-link" && !rawAccess) {
        return withCors(Response.json({ error: "invalid_request", message: "peer-link pairing codes require an access level" }, { status: 400 }));
      }
      const rawScopes = body.scopes;
      let scopes: string[] | undefined;
      if (rawScopes !== undefined) {
        if (!Array.isArray(rawScopes) || !rawScopes.every((s) => typeof s === "string")) {
          return withCors(Response.json({ error: "invalid_request", message: "scopes must be an array of strings" }, { status: 400 }));
        }
        scopes = rawScopes as string[];
      }
      // A scoped client cannot mint a pairing granting permissions it does not itself hold
      const delegatedScopes = rawAccess
        ? mcpClientScopes(rawAccess as AuthMcpClientAccess)
        : (scopes ?? AUTH_STANDARD_CLIENT_SCOPES);
      if (delegatedScopes.length === 0) {
        return withCors(Response.json({ error: "invalid_request", message: "scopes must not be empty" }, { status: 400 }));
      }
      const missingPerm = delegatedScopes.find((perm) => !callerPerms.includes(perm));
      if (missingPerm) {
        return withCors(Response.json(environmentScopeRequiredBody(missingPerm), { status: 403 }));
      }
      const issued = this.auth.newPairingCode({
        label,
        access: rawAccess as AuthMcpClientAccess | undefined,
        purpose: rawPurpose === "peer-link" ? "peer-link" : undefined,
        scopes,
      });
      this.broadcastAuthAccessSnapshot();
      const result: Record<string, unknown> = {
        id: issued.id,
        credential: issued.code,
        ...(issued.label ? { label: issued.label } : {}),
        expiresAt: issued.expiresAt,
        ...(issued.purpose ? { purpose: issued.purpose } : {}),
        ...(issued.access ? { access: issued.access } : {}),
      };
      return withCors(
        Response.json(result, {
          headers: { "cache-control": "no-store", pragma: "no-cache" },
        }),
      );
    }

    // 3c. Revoke an active pairing link
    if (req.method === "POST" && path === "/api/auth/pairing-links/revoke") {
      const client = authenticateClient(hub.clients, req.headers);
      if (!client) return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      if (!this.clientPermissions(client.id).includes("access:write")) {
        return withCors(Response.json(environmentScopeRequiredBody("access:write"), { status: 403 }));
      }
      let body: { id?: unknown };
      try {
        body = (await req.json()) as { id?: unknown };
      } catch {
        return withCors(Response.json({ error: "invalid_request" }, { status: 400 }));
      }
      if (typeof body?.id !== "string" || !body.id.trim()) {
        return withCors(Response.json({ error: "invalid_request", message: "id is required" }, { status: 400 }));
      }
      const revoked = this.auth.revokePairingLink(body.id.trim());
      if (revoked) this.broadcastAuthAccessSnapshot();
      return withCors(Response.json({ revoked }));
    }

    // 3d. Revoke a paired client or peer-link session
    if (req.method === "POST" && path === "/api/auth/clients/revoke") {
      const client = authenticateClient(hub.clients, req.headers);
      if (!client) return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      if (!this.clientPermissions(client.id).includes("access:write")) {
        return withCors(Response.json(environmentScopeRequiredBody("access:write"), { status: 403 }));
      }
      let body: { sessionId?: unknown };
      try {
        body = (await req.json()) as { sessionId?: unknown };
      } catch {
        return withCors(Response.json({ error: "invalid_request" }, { status: 400 }));
      }
      if (typeof body?.sessionId !== "string" || !body.sessionId.trim()) {
        return withCors(Response.json({ error: "invalid_request", message: "sessionId is required" }, { status: 400 }));
      }
      const targetId = body.sessionId.trim();
      if (targetId === client.id) {
        return withCors(
          Response.json(
            {
              _tag: "EnvironmentOperationForbiddenError",
              reason: "current_session_revoke_not_allowed",
              message: "Cannot revoke the current session.",
            },
            { status: 403 },
          ),
        );
      }
      let revoked = false;
      this.state.updateHub((h) => {
        const before = h.clients.length;
        h.clients = h.clients.filter((c) => c.id !== targetId);
        revoked = h.clients.length < before;
      });
      if (revoked) {
        for (const ws of this.clients) {
          if (ws.data.clientId === targetId) ws.close(4001, "Session revoked");
        }
        this.broadcastAuthAccessSnapshot();
      }
      return withCors(Response.json({ revoked }));
    }

    // 3e. Revoke all other client sessions
    if (req.method === "POST" && path === "/api/auth/clients/revoke-others") {
      const client = authenticateClient(hub.clients, req.headers);
      if (!client) return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      if (!this.clientPermissions(client.id).includes("access:write")) {
        return withCors(Response.json(environmentScopeRequiredBody("access:write"), { status: 403 }));
      }
      let revokedCount = 0;
      this.state.updateHub((h) => {
        const before = h.clients.length;
        h.clients = h.clients.filter((c) => c.id === client.id);
        revokedCount = before - h.clients.length;
      });
      if (revokedCount > 0) {
        for (const ws of this.clients) {
          if (ws.data.clientId !== client.id) ws.close(4001, "Session revoked");
        }
        this.broadcastAuthAccessSnapshot();
      }
      return withCors(Response.json({ revokedCount }));
    }

    // 4. WebSocket tickets
    const ticketMatch = /^\/api\/auth\/websocket-ticket(?:\/(rpc|media))?$/.exec(path);
    if (req.method === "POST" && ticketMatch) {
      const client = authenticateClient(hub.clients, req.headers);
      if (!client) return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      const use = (ticketMatch[1] ?? "rpc") as TicketUse;
      return withCors(Response.json(this.auth.issueTicket(use, client.id)));
    }

    // 5. Traces no-op
    if (req.method === "POST" && path === "/api/observability/v1/traces") {
      return withCors(new Response(null, { status: 200 }));
    }

    // 6. Merged HTTP shell snapshot
    if (req.method === "GET" && path === "/api/orchestration/shell") {
      if (!authenticateClient(hub.clients, req.headers)) {
        return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      }
      return withCors(Response.json(this.buildMergedShellSnapshot()));
    }

    // 6b. T3's project service HTTP surface, backed by the same mutation handler as the `projects.mutate` RPC.
    if (req.method === "GET" && path === "/api/projects") {
      if (!authenticateClient(hub.clients, req.headers)) {
        return withCors(Response.json(environmentAuthInvalidBody(), { status: 401 }));
      }
      return withCors(Response.json(this.projectsWorkspace.projectSnapshot()));
    }
    if (req.method === "POST" && path === "/api/projects/mutate") {
      if (!authenticateClient(hub.clients, req.headers)) {
        return withCors(Response.json(environmentAuthInvalidBody(), { status: 401 }));
      }
      const body = await req.json().catch(() => null);
      let result;
      try {
        result = await this.projectsWorkspace.mutateProject(body);
      } catch (err) {
        return withCors(Response.json(environmentInternalErrorBody("project_mutation_failed", err), { status: 500 }));
      }
      if (!result.ok) {
        return withCors(
          Response.json(environmentRequestInvalidBody(result.httpReason ?? "invalid_command"), { status: 400 }),
        );
      }
      return withCors(Response.json(result.project));
    }

    // 7. Attachment upload route (staged locally if pre-spawn, else proxied to owning VM)
    if (req.method === "POST" && path.startsWith(ATTACHMENT_UPLOAD_ROUTE_PREFIX)) {
      // A handoff's signed Git bundle is the largest upload (50 MiB); nothing larger is buffered or relayed
      const route = privatePeerRoute(req.method, path);
      if (!route.ok) return withCors(new Response("Not Found", { status: route.status }));
      if (declaredBodyTooLarge(req, route.maxBodyBytes)) return withCors(new Response("Payload Too Large", { status: 413 }));
      const uploadToken = path.slice(ATTACHMENT_UPLOAD_ROUTE_PREFIX.length);
      const stagedId = this.stagedUploadTokens.get(uploadToken);
      if (stagedId) return withCors(await this.receiveStagedUpload(req, uploadToken, stagedId));
      const sandboxId = this.urlTokenToSandbox.get(uploadToken);
      const sb = sandboxId ? this.state.getHubSandbox(sandboxId) : undefined;
      if (sb && sb.phase === "running") {
        return this.proxyHttpToSandbox(sb, req, url, true);
      }
      return withCors(new Response("Not Found", { status: 404 }));
    }

    // 8. Asset GET route (proxied to owning VM)
    if ((req.method === "GET" || req.method === "HEAD") && path.startsWith("/api/assets/")) {
      const suffix = path.slice("/api/assets/".length);
      const token = suffix.split("/")[0] ?? "";
      const stagedAssetId = this.stagedAssetTokens.get(token);
      if (stagedAssetId) {
        const staged = this.stagedAttachments.get(stagedAssetId);
        if (!staged?.bytes) return withCors(new Response("Not Found", { status: 404 }));
        return withCors(new Response(req.method === "HEAD" ? null : Buffer.from(staged.bytes), { headers: stagedAssetHeaders(staged) }));
      }
      const cached = this.cachedAssetForToken(token);
      if (cached) {
        return withCors(new Response(req.method === "HEAD" ? null : Bun.file(cached.path), { headers: stagedAssetHeaders(cached.asset) }));
      }
      const sandboxId = this.urlTokenToSandbox.get(token);
      const sb = sandboxId ? this.state.getHubSandbox(sandboxId) : this.anyRunningSandbox();
      if (sb && sb.phase === "running") {
        return this.proxyHttpToSandbox(sb, req, url, true);
      }
      return withCors(new Response("Not Found", { status: 404 }));
    }

    // 8b. Single-domain Edge Worker preview bootstrap (verifies __t3p on hub.host, lazily exposes port, redirects to Worker with __t3e)
    if ((req.method === "GET" || req.method === "HEAD") && path === PREVIEW_BOOTSTRAP_PATH && this.portGateway) {
      return this.portGateway.handleHubBootstrap(req);
    }

    // 9. Media routes (preview stream, device hub): piped to the chat's VM, sockets and HTTP alike
    const isUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (isMediaPath(path)) {
      // `<img>`, downloads and WebSockets can't set headers: the app sends a `media` wsTicket instead
      const wsTicket = url.searchParams.get("wsTicket");
      const clientId =
        (wsTicket ? this.auth.checkTicket(wsTicket, "media") : null) ?? authenticateClient(hub.clients, req.headers)?.id ?? null;
      if (!clientId) {
        return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      }
      if (path.startsWith(PREVIEW_STREAM_PREFIX) && !mediaThreadId(url)) {
        return withCors(new Response("Not Found", { status: 404 }));
      }
      if (!isUpgrade) return this.proxyMediaHttp(req, url);
      // Upgrade first: past auth, every failure is a close code the preview client knows how to read
      const upgraded = server.upgrade(req, { data: newMediaWsData(clientId, url, this.previewStreamTuneOptions()) });
      if (!upgraded) return withCors(new Response("WebSocket upgrade failed", { status: 400 }));
      return undefined;
    }

    // 9b. Native T3 Desktop loopback preview tunnel (`/api/preview/tunnel?port=<port>`)
    if (path === PREVIEW_TUNNEL_PATH) {
      const wsTicket = url.searchParams.get("wsTicket");
      const clientId =
        (wsTicket ? (this.auth.checkTicket(wsTicket, "media") ?? this.auth.checkTicket(wsTicket, "rpc")) : null) ??
        authenticateClient(hub.clients, req.headers)?.id ??
        null;
      if (!clientId) {
        return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      }
      const res = await this.tunnel.handleUpgrade(req, url, server, clientId);
      return res ? withCors(res) : undefined;
    }

    // 10. WebSocket upgrade
    if (isUpgrade) {
      const wsTicket = url.searchParams.get("wsTicket");
      const ticketClientId = wsTicket ? this.auth.checkTicket(wsTicket, "rpc") : null;
      const bearerClient = ticketClientId ? null : authenticateClient(hub.clients, req.headers);
      const clientId = ticketClientId ?? bearerClient?.id ?? null;
      if (!clientId) {
        return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
      }
      const upgraded = server.upgrade(req, {
        data: {
          kind: "hub",
          clientId,
          frameParts: url.searchParams.get("frameParts") === "1",
          localStreams: new Map(),
          upstreamRequests: new Map(),
        },
      });
      if (!upgraded) return withCors(new Response("WebSocket upgrade failed", { status: 400 }));
      return undefined;
    }

    // 11. Other authenticated HTTP requests -> forward to any running sandbox if available
    if (!authenticateClient(hub.clients, req.headers)) {
      return withCors(Response.json({ error: "unauthorized" }, { status: 401 }));
    }
    // Thread snapshots go to the thread's own VM. Another VM answers 404, and the client then treats
    // the thread as deleted; a 503 makes it fall back to the socket, which the Hub serves while booting.
    const threadRoute = /^\/api\/orchestration\/threads\/([^/]+)/.exec(path);
    if (threadRoute) {
      const tid = decodeURIComponent(threadRoute[1]);
      const ownerId = this.pendingThreads.has(tid) ? undefined : this.threadToSandbox.get(tid);
      const owner = ownerId ? this.state.getHubSandbox(ownerId) : undefined;
      if (owner?.phase === "running") return this.proxyHttpToSandbox(owner, req, url, false);
      if (this.pendingThreads.has(tid) || owner) {
        return withCors(Response.json({ error: "thread_starting" }, { status: 503 }));
      }
    }
    if (isPeerScopedPath(path)) {
      // The peer routes the Hub serves are answered above; any other one never goes to an arbitrary chat VM
      const route = privatePeerRoute(req.method, path);
      return withCors(Response.json({ error: "not_found" }, { status: route.ok ? 404 : route.status }));
    }
    const fallback = this.anyRunningSandbox();
    if (fallback) {
      return this.proxyHttpToSandbox(fallback, req, url, false);
    }
    return withCors(Response.json({ error: "not_found" }, { status: 404 }));
  }

  onWsOpen(ws: ServerWebSocket<HubWsData>): void {
    this.clients.add(ws);
    console.log(`[hub-ws] client connected (clientId=${ws.data.clientId}, total=${this.clients.size})`);
  }

  onWsClose(ws: ServerWebSocket<HubWsData>, code?: number, reason?: string): void {
    this.clients.delete(ws);
    console.log(`[hub-ws] client disconnected (clientId=${ws.data.clientId}, code=${code ?? 0}, reason=${reason ?? ""})`);
    for (const [, ref] of ws.data.upstreamRequests) {
      this.bridges.get(ref.sandboxId)?.sendInterrupt(ref.upReqId);
    }
    this.removeWorktreeSetupSubsForWs(ws);
    for (const key of Array.from(this.fanoutStreams.get(ws)?.keys() ?? [])) this.closeFanoutStream(ws, key);
    this.fanoutStreams.delete(ws);
    for (const key of Array.from(this.discoveredServersSubs.get(ws)?.keys() ?? [])) this.closeDiscoveredServersStream(ws, key);
    this.discoveredServersSubs.delete(ws);
    this.mcpGateway.handleClientClose(ws);
    this.terminals.handleClientClose(ws);
    this.abortAllSearchScans(ws);
    this.peerLinks.handleClientClose(ws);
    ws.data.upstreamRequests.clear();
    ws.data.localStreams.clear();
  }

  onMediaOpen(ws: ServerWebSocket<HubMediaWsData>): void {
    this.media.open(ws);
  }

  onMediaMessage(ws: ServerWebSocket<HubMediaWsData>, msg: string | Buffer): void {
    this.media.message(ws, msg);
  }

  onMediaClose(ws: ServerWebSocket<HubMediaWsData>, code?: number, reason?: string): void {
    this.media.close(ws, code, reason);
  }

  /** Open media sockets piped to a VM (every VM when omitted). */
  mediaSocketCount(sandboxId?: string): number {
    return this.media.count(sandboxId);
  }

  onTunnelOpen(ws: ServerWebSocket<HubTunnelWsData>): void {
    this.tunnel.open(ws);
  }

  onTunnelMessage(ws: ServerWebSocket<HubTunnelWsData>, msg: string | Buffer): void {
    this.tunnel.message(ws, msg);
  }

  onTunnelClose(ws: ServerWebSocket<HubTunnelWsData>, code?: number, reason?: string): void {
    this.tunnel.close(ws, code, reason);
  }

  /** Open native preview tunnel sockets piped to a VM (every VM when omitted). */
  tunnelSocketCount(sandboxId?: string): number {
    return this.tunnel.count(sandboxId);
  }

  private previewStreamTuneOptions(): PreviewStreamTuneOptions | undefined {
    const preview = this.config.hub?.preview;
    if (!preview) return undefined;
    const tune: PreviewStreamTuneOptions = {};
    if (preview.streamMaxWidth) tune.maxWidth = preview.streamMaxWidth;
    if (preview.streamMaxHeight) tune.maxHeight = preview.streamMaxHeight;
    if (preview.streamQuality) tune.quality = preview.streamQuality;
    if (preview.coalesceInput === true) tune.coalesceInput = true;
    return Object.keys(tune).length > 0 ? tune : undefined;
  }

  onWsMessage(ws: ServerWebSocket<HubWsData>, msg: string | Buffer): void {
    const raw = typeof msg === "string" ? msg : new TextDecoder().decode(msg);
    const frames = decodeRpcFrames<RpcClientFrame>(raw);
    if (frames.length === 0) {
      console.warn(`[hub-ws] unparsed frame (${raw.length}B): ${raw.slice(0, 120)}`);
      return;
    }
    for (const frame of frames) {
      if (frame._tag === "Request") {
        console.log(`[hub-ws] req id=${JSON.stringify(frame.id)} (${typeof frame.id}) tag=${frame.tag}`);
      }
      void this.handleClientFrame(ws, frame).catch((err) => {
        console.error("[hub] client frame error:", err);
      });
    }
  }

  private async handleClientFrame(ws: ServerWebSocket<HubWsData>, frame: RpcClientFrame): Promise<void> {
    if (frame._tag === "Ping") {
      sendRpcFrame(ws, { _tag: "Pong" });
      return;
    }
    if (frame._tag === "Pong") return;

    if (frame._tag === "Ack") {
      const reqKey = frame.requestId !== undefined ? String(frame.requestId) : "";
      const ref = ws.data.upstreamRequests.get(reqKey);
      if (ref) {
        this.bridges.get(ref.sandboxId)?.sendAck(ref.upReqId);
      }
      return;
    }

    if (frame._tag === "Interrupt") {
      const rawReqId = frame.requestId ?? "";
      const reqKey = String(rawReqId);
      this.mcpGateway.handleInterrupt(ws, rawReqId);
      this.terminals.handleInterrupt(ws, rawReqId);
      ws.data.localStreams.delete(reqKey);
      this.providerStreams.get(ws)?.delete(reqKey);
      this.removeWorktreeSetupSub(ws, reqKey);
      this.closeFanoutStream(ws, reqKey);
      this.closeDiscoveredServersStream(ws, reqKey);
      this.peerLinks.handleInterrupt(ws, reqKey);
      const searchScanAborted = this.abortSearchScan(ws, reqKey);
      const ref = ws.data.upstreamRequests.get(reqKey);
      if (ref) {
        ws.data.upstreamRequests.delete(reqKey);
        this.bridges.get(ref.sandboxId)?.sendInterrupt(ref.upReqId);
      }
      // A real T3 server ends an interrupted request with an Interrupt cause. Hub-local cold
      // searches are the exception: their scan already observed cancellation and intentionally
      // stays silent instead of racing a late result with this control frame.
      if (!searchScanAborted) {
        sendRpcFrame(ws, {
          _tag: "Exit",
          requestId: rawReqId,
          exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: null }] },
        });
      }
      return;
    }

    if (frame._tag !== "Request" || frame.id === undefined || !frame.tag) return;
    const reqId = frame.id;
    const reqKey = String(frame.id);
    const tag = frame.tag;
    const payload = frame.payload;
    const headers = frame.headers ?? [];

    if (this.terminals.handleRequest(ws, reqId, tag, payload)) return;
    if (this.mcpGateway.handlesTag(tag)) {
      await this.mcpGateway.handleRequest(ws, reqId, tag, payload);
      return;
    }
    if (this.peerLinks.handlesTag(tag)) {
      await this.peerLinks.handleRequest(ws, reqId, tag, payload, headers);
      return;
    }
    if (this.handoffs.handlesTag(tag)) {
      await this.handoffs.handleRequest(ws, reqId, tag, payload, headers);
      return;
    }

    // 1. Environment-level Hub RPCs
    if (tag === "server.getConfig") {
      sendRpcExitSuccess(ws, reqId, this.buildHubServerConfig());
      return;
    }
    if (tag === "subscribeServerConfig") {
      ws.data.localStreams.set(reqKey, { rawId: reqId, tag });
      sendRpcFrame(ws, {
        _tag: "Chunk",
        requestId: reqId,
        values: [{ version: 1, type: "snapshot", config: this.buildHubServerConfig() }],
      });
      return;
    }
    if (tag === "subscribeServerLifecycle") {
      ws.data.localStreams.set(reqKey, { rawId: reqId, tag });
      const hub = this.state.getHub();
      const desc = this.buildDescriptor();
      const events =
        hub?.lifecycleEvents && hub.lifecycleEvents.length > 0
          ? hub.lifecycleEvents.map((ev) => {
              if (ev && typeof ev === "object") {
                const obj = ev as Record<string, unknown>;
                const p = obj.payload && typeof obj.payload === "object" ? (obj.payload as Record<string, unknown>) : null;
                if (p && "environment" in p) {
                  return { ...obj, payload: { ...p, environment: desc } };
                }
              }
              return ev;
            })
          : [
              {
                version: 1,
                sequence: 1,
                type: "ready",
                payload: { at: new Date().toISOString(), environment: desc },
              },
            ];
      sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values: events });
      return;
    }
    if (tag === "subscribeAuthAccess") {
      ws.data.localStreams.set(reqKey, { rawId: reqId, tag });
      sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values: [this.buildAuthAccessSnapshot(ws.data.clientId)] });
      return;
    }
    if (tag === "orchestration.subscribeShell") {
      ws.data.localStreams.set(reqKey, { rawId: reqId, tag });
      const snapshot = this.buildMergedShellSnapshot();
      const items: unknown[] = [{ kind: "snapshot", snapshot }];
      if ((payload as Record<string, unknown> | undefined)?.requestCompletionMarker) {
        items.push({ kind: "synchronized" });
      }
      sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values: items });
      return;
    }
    if (tag === "orchestration.getArchivedShellSnapshot") {
      const hub = this.state.ensureHub();
      sendRpcExitSuccess(ws, reqId, {
        schemaVersion: 2,
        snapshotSequence: hub.sequence,
        projects: this.buildHubProjects(),
        threads: [],
      });
      return;
    }
    if (tag === "orchestration.getOlderSettledThreads") {
      // The merged snapshot already lists every thread (VM shells are read without `omitOlderSettled`)
      sendRpcExitSuccess(ws, reqId, { snapshotSequence: this.state.ensureHub().sequence, threads: [], counts: [] });
      return;
    }
    if (tag === "orchestration.searchThreads") {
      await this.handleSearchThreads(ws, reqId, payload);
      return;
    }
    if (tag === "subscribeWorktreeSetup") {
      const tid = extractThreadId(payload);
      ws.data.localStreams.set(reqKey, { rawId: reqId, tag });
      if (tid) {
        let subs = this.worktreeSetupSubs.get(tid);
        if (!subs) {
          subs = new Set();
          this.worktreeSetupSubs.set(tid, subs);
        }
        subs.add({ ws, reqKey, reqId });
        sendRpcFrame(ws, {
          _tag: "Chunk",
          requestId: reqId,
          values: [this.worktreeSetupSnapshots.get(tid) ?? null],
        });
      }
      return;
    }
    if (tag === "worktreeSetup.cancel") {
      this.cancelWorktreeSetup(ws, reqId, payload, headers);
      return;
    }
    if (tag === "subscribeProjectClones") {
      ws.data.localStreams.set(reqKey, { rawId: reqId, tag });
      sendRpcFrame(ws, {
        _tag: "Chunk",
        requestId: reqId,
        values: [Array.from(this.activeProjectClones.values())],
      });
      return;
    }
    if (tag === "projectClone.start") {
      await this.handleProjectCloneStart(ws, reqId, (payload ?? {}) as Record<string, unknown>);
      return;
    }
    if (tag === "projectClone.cancel") {
      const pid = String((payload as Record<string, unknown> | undefined)?.projectId ?? "");
      sendRpcExitSuccess(ws, reqId, { applied: this.cancelProjectClone(pid) });
      return;
    }
    if (tag === "projectClone.retry") {
      const pid = String((payload as Record<string, unknown> | undefined)?.projectId ?? "");
      const projKey = this.projectKeyFromHubId(pid);
      const existing = this.activeProjectClones.get(pid);
      // Like T3's own tracker: only a failed or cancelled clone is retried, never one still baking
      if (projKey && existing && (existing.phase === "failed" || existing.phase === "cancelled")) {
        this.startBackgroundProjectBake(pid, projKey, existing.remoteUrl, existing.destinationPath);
        sendRpcExitSuccess(ws, reqId, { applied: true });
      } else {
        sendRpcExitSuccess(ws, reqId, { applied: false });
      }
      return;
    }
    if (tag === "subscribeVcsStatus" || tag === "subscribeVcsBranch") {
      await this.handleWorkspaceRpc(ws, reqId, tag, payload, headers);
      return;
    }
    if (FANOUT_SUBSCRIPTIONS.has(tag)) {
      this.openFanoutStream(ws, reqId, tag, payload);
      return;
    }
    if (tag === "subscribeDiscoveredLocalServers" && this.portGateway) {
      this.openDiscoveredServersStream(ws, reqId, payload);
      return;
    }
    if (KEEP_OPEN_SUBSCRIPTIONS.has(tag)) {
      ws.data.localStreams.set(reqKey, { rawId: reqId, tag, payload });
      const live = this.anyRunningSandbox();
      const bridge = live ? this.bridges.get(live.sandboxId) : undefined;
      if (bridge?.isOpen()) {
        this.forwardKeepOpenStream(bridge, ws, reqId, tag, payload, headers);
      }
      return;
    }
    if (tag === "preview.reportStatus") {
      // A desktop-run tab's navigation, for the chat's VM; never wakes a VM just for this
      const tabId = typeof (payload as { tabId?: unknown } | null)?.tabId === "string" ? (payload as { tabId: string }).tabId : "";
      const projected = tabId ? this.projectedDesktopTabs.get(tabId) : undefined;
      if (projected) {
        this.lastActiveSandboxByClient.set(ws.data.clientId, projected.sandboxId);
        sendRpcExitSuccess(ws, reqId, undefined);
        return;
      }
      const sandboxId = this.threadToSandbox.get(extractThreadId(payload) ?? "");
      const bridge = sandboxId ? this.bridges.get(sandboxId) : undefined;
      if (bridge?.isOpen() && this.state.getHubSandbox(sandboxId!)?.phase === "running") {
        this.lastActiveSandboxByClient.set(ws.data.clientId, sandboxId!);
        bridge.forwardToClient(ws, reqId, tag, payload, headers);
      } else {
        sendRpcExitSuccess(ws, reqId, undefined);
      }
      return;
    }
    if (tag === "preview.reportProfiles") {
      // Browser profiles the app knows: every VM's server browser opens tabs with them
      this.lastPreviewProfiles = payload;
      for (const bridge of this.bridges.values()) {
        if (bridge.isOpen()) void bridge.callUnary(tag, payload, 10_000);
      }
      sendRpcExitSuccess(ws, reqId, undefined);
      return;
    }
    if (tag === "server.reportClientActivity") {
      sendRpcExitSuccess(ws, reqId, undefined);
      return;
    }
    if (tag === "server.refreshProviders") {
      const forwarded = await this.forwardRefreshProviders(payload, ws.data.clientId);
      if (forwarded) {
        sendRpcExitSuccess(ws, reqId, forwarded);
        return;
      }
      const cfg = this.buildHubServerConfig();
      sendRpcExitSuccess(ws, reqId, { providers: cfg.providers ?? [] });
      return;
    }
    if (tag === "server.updateProvider") {
      await this.handleUpdateProvider(ws, reqId, payload);
      return;
    }
    if (tag === "server.updateSettings") {
      await this.handleUpdateSettings(ws, reqId, payload);
      return;
    }
    if (tag === "server.getSettings") {
      const settings = this.buildHubServerConfig().settings;
      if (isFullServerSettings(settings)) {
        sendRpcExitSuccess(ws, reqId, settings);
        return;
      }
      // No harvested settings yet: fall through and ask a VM
    }
    if (tag === "server.updateServer" || tag === "server.updateServerWithProgress") {
      await this.handleServerSelfUpdate(ws, reqId, tag, (payload ?? {}) as Record<string, unknown>);
      return;
    }
    if (tag === "server.probe") {
      // Answer Hub liveness probes directly instead of forwarding to a Boat VM: a slow or busy
      // VM must never stall the Hub's probe and force T3 Desktop to drop the whole connection.
      sendRpcExitSuccess(ws, reqId, { serverTime: new Date().toISOString() });
      return;
    }

    // 2. Attachment upload URL creation (stage locally if no VM is targeted yet)
    if (tag === "attachments.createUploadUrl") {
      const upload = parseUploadRequest(payload);
      if (!upload) {
        // A T3 server rejects a payload its schema does not accept with a defect
        sendRpcExitFailure(ws, reqId, "Invalid attachments.createUploadUrl payload");
        return;
      }
      this.sweepStagedAttachments();
      const now = Date.now();
      const id = stagedAttachmentId(upload.type, upload.name);
      const uploadToken = randomToken(24);
      const expiresAt = now + ATTACHMENT_UPLOAD_URL_TTL_MS;
      this.stagedAttachments.set(id, { id, ...upload, bytes: null, createdAt: now, expiresAt });
      this.stagedUploadTokens.set(uploadToken, id);
      sendRpcExitSuccess(ws, reqId, { attachmentId: id, relativeUrl: `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}${uploadToken}`, expiresAt });
      return;
    }
    if (tag === "attachments.delete") {
      // A staged upload is the Hub's own: drop it here (the client discards drafts this way)
      const attachmentId = String((payload as { attachmentId?: unknown } | null)?.attachmentId ?? "");
      if (this.stagedAttachments.has(attachmentId)) {
        // One a booting chat still has to send is kept until it reaches the VM (or the chat closes)
        if (!this.pinnedStagedAttachments.has(attachmentId)) this.dropStagedAttachment(attachmentId);
        sendRpcExitSuccess(ws, reqId, null);
        return;
      }
    }

    // 3. Thread launch -> SPAWN A FRESH BOAT VM PER CHAT!
    if (tag === "orchestration.launchThread") {
      await this.handleLaunchThread(ws, reqId, payload as Record<string, unknown>, headers);
      return;
    }

    // 4. Orchestration command dispatch (spawn on `thread.create`, else route to thread's VM)
    if (tag === "orchestration.dispatchCommand") {
      await this.handleDispatchCommand(ws, reqId, payload as Record<string, unknown>, headers);
      return;
    }

    if (tag === "orchestration.subscribePromptSuggestion") {
      const tid = extractThreadId(payload);
      if (!tid) {
        sendRpcExitFailure(ws, reqId, `Missing threadId for ${tag}`);
        return;
      }
      await this.routeThreadBoundQuietStream(ws, reqId, tag, payload, headers, tid);
      return;
    }

    if (tag === "subscribeHtmlPreviewTheme") {
      const tid = extractThreadId(payload);
      if (!tid) {
        sendRpcExitFailure(ws, reqId, `Missing threadId for ${tag}`);
        return;
      }
      await this.routeThreadBoundQuietStream(ws, reqId, tag, payload, headers, tid);
      return;
    }

    if (tag === "orchestration.getThreadTitles" && payload && typeof payload === "object" && Array.isArray((payload as { threadIds?: unknown }).threadIds)) {
      const titles: Record<string, unknown> = {};
      for (const rawId of (payload as { threadIds: unknown[] }).threadIds) {
        if (typeof rawId !== "string" || !rawId) continue;
        const shell = this.threadShells.get(rawId);
        const pendingThread = this.pendingThreads.get(rawId)?.record.projection?.thread as { title?: unknown } | undefined;
        const title = shell?.title ?? pendingThread?.title;
        if (typeof title === "string") titles[rawId] = title;
      }
      sendRpcExitSuccess(ws, reqId, titles);
      return;
    }

    if (tag === "orchestration.getThreadLinkMetadata" && payload && typeof payload === "object" && Array.isArray((payload as { threadIds?: unknown }).threadIds)) {
      const metadata: Record<string, { title: string; projectId: string | null }> = {};
      for (const rawId of (payload as { threadIds: unknown[] }).threadIds) {
        if (typeof rawId !== "string" || !rawId) continue;
        const shell = this.threadShells.get(rawId) ?? (this.pendingThreads.get(rawId)?.record.projection?.thread as Record<string, unknown> | undefined);
        if (!shell || typeof shell.title !== "string") continue;
        metadata[rawId] = {
          title: shell.title,
          projectId: typeof shell.projectId === "string" ? shell.projectId : null,
        };
      }
      sendRpcExitSuccess(ws, reqId, metadata);
      return;
    }

    // 5. Thread-scoped RPCs (`orchestration.subscribeThread`, projections, searches, etc.)
    if (tag === "orchestration.searchThread" || tag === "orchestration.searchThreadStream") {
      await this.serveThreadSearch(ws, reqId, tag, payload, headers);
      return;
    }
    if (THREAD_ROUTED_METHODS.has(tag)) {
      const tid = extractThreadId(payload);
      if (!tid) {
        sendRpcExitFailure(ws, reqId, `Missing threadId for ${tag}`);
        return;
      }
      const servable = tag === "orchestration.subscribeThread" || tag === "orchestration.getThreadProjection";
      // Until its held messages reach the VM, the chat shows them queued (the VM may already be up);
      // after a failed delivery, the Hub's view with them failed, until the user's next message
      if (servable && this.showsHeldView(tid) && this.serveSleepingThread(ws, reqId, tag, payload, tid)) return;
      if (this.parkedSandboxForThread(tid) || this.expiredThread(tid)) {
        // Reading a parked (or read-only) chat never wakes its VM
        this.serveParkedThreadRpc(ws, reqId, tag, payload, tid);
        return;
      }
      if (this.idleSleepingSandboxForThread(tid)) {
        // Nor does reading a chat whose VM sleeps: only sending it a message wakes it
        this.serveParkedThreadRpc(ws, reqId, tag, payload, tid, SLEEPING_RPC_DETAIL);
        return;
      }
      const pending = this.pendingThreads.get(tid);
      if (pending && servable) {
        this.serveLocalThread(ws, reqId, tag, payload, pending.record.projection);
        return;
      }
      if (!pending && servable && this.serveSleepingThread(ws, reqId, tag, payload, tid)) return;
      if (tag === "orchestration.getThreadFamily" && (pending || this.sleepingSandboxForThread(tid))) {
        // Opening the chat asks for its family; answer from the sidebar row instead of waiting for the VM
        const shell = this.threadShells.get(tid);
        if (shell) {
          sendRpcExitSuccess(ws, reqId, { snapshotSequence: this.state.ensureHub().sequence, threads: [this.servedShellRow(tid, shell)] });
          return;
        }
      }
      try {
        const sb = await this.resolveSandboxForThread(tid);
        const bridge = await this.ensureBridgeOpen(sb);
        // The Hub's placeholder snapshot is sequence 0: a VM must answer such a client with a full snapshot
        const forwarded = tag === "orchestration.subscribeThread" ? withoutZeroCursor(payload) : payload;
        const { onExit, onValues } = this.delegatedFromHooks(tag, tid);
        bridge.forwardToClient(ws, reqId, tag, forwarded, headers, onExit, undefined, onValues);
      } catch (err) {
        this.sendTypedFailure(ws, reqId, tag, payload, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 6. Workspace/CWD-scoped RPCs (`vcs.*`, `git.*`, `projects.*`, `review.*`)
    if (WORKSPACE_ROUTED_PREFIXES.some((p) => tag.startsWith(p))) {
      await this.handleWorkspaceRpc(ws, reqId, tag, payload, headers);
      return;
    }

    // 7. Any other RPC that names a chat (`secrets.answerRequest`, `assets.createUrl` with
    //    `resource.threadId`, ...) goes to that chat's VM only, never to another chat's VM
    const chatThreadId = chatThreadIdOf(tag, payload);
    if (chatThreadId) {
      await this.forwardToThreadVm(ws, reqId, tag, payload, headers, chatThreadId);
      return;
    }

    // 8. Asset URLs that name no chat: an uploaded attachment, or a path under a workspace (`cwd`)
    if (tag === "assets.createUrl" && (await this.handleAssetUrlWithoutThread(ws, reqId, payload, headers))) {
      return;
    }

    // Registry URL auth belongs to the VM that raised its elicitation, even if that VM is busy.
    if (tag === "server.acceptAcpRegistryUrlAuth") {
      await this.routeAcpRegistryUrlAuth(ws, reqId, payload, headers);
      return;
    }

    // 9. Provider setup names no chat: the client's VM for that instance, never one running a turn on it
    const providerSetupRpc = PROVIDER_SETUP_STREAMS.has(tag) || PROVIDER_SETUP_COMMANDS.has(tag);
    if (providerSetupRpc && (await this.routeProviderSetup(ws, reqId, tag, payload, headers))) {
      return;
    }

    // Usage is environment-wide, not thread-wide: combine every live VM with the durable harvests
    // of parked, sleeping and already-deleted VMs instead of forwarding to one arbitrary VM.
    if (tag === "server.getUsageSummary") {
      await this.handleGetUsageSummary(ws, reqId, payload);
      return;
    }
    if (tag === "server.refreshUsageRates") {
      await this.handleRefreshUsageRates(ws, reqId, payload);
      return;
    }
    if (tag === "server.getWrappedHistory") {
      await this.handleGetWrappedHistory(ws, reqId);
      return;
    }

    // 10. Generic fallback -> forward to any running VM if available, else return clean empty/error.
    // Provider setup never uses this fallback: its no-VM answer must not bypass sleep/resize filtering.
    const live = providerSetupRpc ? undefined : this.anyRunningSandbox();
    if (live) {
      try {
        const bridge = await this.ensureBridgeOpen(live);
        bridge.forwardToClient(ws, reqId, tag, payload, headers, this.signOutHook(tag, payload));
        return;
      } catch {
        // fall through
      }
    }
    if (PROVIDER_SETUP_STREAMS.has(tag)) {
      this.serveProviderStreamLocally(ws, reqId, tag, payload);
      return;
    }
    if (PROVIDER_SETUP_COMMANDS.has(tag)) {
      const instanceId = providerInstanceIdOf(payload);
      if (instanceId) {
        // Typed, so the panel shows this text instead of a generic "Provider setup failed."
        sendRpcExitFail(ws, reqId, {
          _tag: "ProviderSetupError",
          instanceId,
          operation: tag.replace(/^provider\./, ""),
          detail: NO_VM_PROVIDER_SETUP_DETAIL,
        });
        return;
      }
    }
    sendRpcExitFailure(ws, reqId, `No active Boat sandbox to handle ${tag}; start a thread first.`);
  }

  // ── Offline and multi-VM thread search ───────────────────────────────────────────────────────

  private beginSearchScan(ws: ServerWebSocket<HubWsData>, reqKey: string): AbortController {
    let scans = this.searchScanControllers.get(ws);
    if (!scans) {
      scans = new Map();
      this.searchScanControllers.set(ws, scans);
    }
    scans.get(reqKey)?.abort();
    const controller = new AbortController();
    scans.set(reqKey, controller);
    return controller;
  }

  private endSearchScan(ws: ServerWebSocket<HubWsData>, reqKey: string, controller: AbortController): void {
    const scans = this.searchScanControllers.get(ws);
    if (scans?.get(reqKey) !== controller) return;
    scans.delete(reqKey);
    if (scans.size === 0) this.searchScanControllers.delete(ws);
  }

  private abortSearchScan(ws: ServerWebSocket<HubWsData>, reqKey: string): boolean {
    const scans = this.searchScanControllers.get(ws);
    const controller = scans?.get(reqKey);
    if (!controller) return false;
    controller.abort();
    scans?.delete(reqKey);
    if (scans?.size === 0) this.searchScanControllers.delete(ws);
    return true;
  }

  private abortAllSearchScans(ws: ServerWebSocket<HubWsData>): void {
    const scans = this.searchScanControllers.get(ws);
    if (!scans) return;
    for (const controller of scans.values()) controller.abort();
    this.searchScanControllers.delete(ws);
  }

  private searchThreadsInput(payload: unknown): { query: string; limit: number; projectIds?: string[]; titlesOnly: boolean } {
    const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const query = typeof obj.query === "string" ? normalizeSearchQuery(obj.query) : "";
    const rawLimit = typeof obj.limit === "number" && Number.isFinite(obj.limit) ? Math.floor(obj.limit) : 50;
    const limit = Math.max(1, Math.min(50, rawLimit));
    const projectIds = Array.isArray(obj.projectIds)
      ? [...new Set(obj.projectIds.filter((id): id is string => typeof id === "string" && id.length > 0))]
      : undefined;
    return { query, limit, ...(projectIds ? { projectIds } : {}), titlesOnly: obj.titlesOnly === true };
  }

  /** Sidebar threads eligible for a search, with the metadata needed to order cold cache scans. */
  private searchThreadCandidates(projectIds?: readonly string[]): Array<{
    threadId: string;
    projectId: string;
    updatedAt: string | null;
    createdAt: string | null;
  }> {
    const filter = projectIds !== undefined ? new Set(projectIds) : null;
    const out: Array<{ threadId: string; projectId: string; updatedAt: string | null; createdAt: string | null }> = [];
    for (const [threadId, shell] of this.threadShells) {
      const expired = this.expiredThread(threadId);
      const projectId = typeof shell.projectId === "string" ? shell.projectId : expired?.hubProjectId;
      if (!projectId || (filter && !filter.has(projectId))) continue;
      out.push({
        threadId,
        projectId,
        updatedAt: typeof shell.updatedAt === "string" ? shell.updatedAt : expired?.expiredAt ?? null,
        createdAt: typeof shell.createdAt === "string" ? shell.createdAt : expired?.parkedAt ?? null,
      });
    }
    return out;
  }

  /**
   * Answers `orchestration.searchThreads` from every VM already connected plus the Hub's saved
   * projections of disconnected chats. The live/disconnected split is fixed before the first await,
   * so no thread is searched twice and no VM is woken for a global search.
   */
  private async handleSearchThreads(ws: ServerWebSocket<HubWsData>, reqId: string | number, payload: unknown): Promise<void> {
    const input = this.searchThreadsInput(payload);
    if (!input.query || input.titlesOnly) {
      sendRpcExitSuccess(ws, reqId, { matches: [] });
      return;
    }
    const candidates = this.searchThreadCandidates(input.projectIds);
    const liveGroups = new Map<
      string,
      { sandbox: HubSandboxRecord; bridge: HubVmBridge; candidates: Array<{ threadId: string; projectId: string }> }
    >();
    const savedCandidates: Array<{ threadId: string; projectId: string; updatedAt: string | null; createdAt: string | null }> = [];

    // This split deliberately happens synchronously: even if a bridge opens or closes while the
    // scan awaits, the thread stays in its originally selected lane, never both live and saved.
    for (const candidate of candidates) {
      const sandboxId = this.threadToSandbox.get(candidate.threadId);
      const sandbox = sandboxId ? this.state.getHubSandbox(sandboxId) : undefined;
      const bridge = sandboxId ? this.bridges.get(sandboxId) : undefined;
      if (sandbox?.phase === "running" && !this.destroyingSandboxes.has(sandbox.sandboxId) && bridge?.isOpen()) {
        let group = liveGroups.get(sandbox.sandboxId);
        if (!group) {
          group = { sandbox, bridge, candidates: [] };
          liveGroups.set(sandbox.sandboxId, group);
        }
        group.candidates.push(candidate);
      } else {
        savedCandidates.push(candidate);
      }
    }
    savedCandidates.sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));

    const reqKey = String(reqId);
    const controller = this.beginSearchScan(ws, reqKey);
    try {
      const livePromise = Promise.all(
        Array.from(liveGroups.values()).map(async (group) => {
          try {
            const forwarded: Record<string, unknown> = { query: input.query, limit: input.limit };
            const exit = await group.bridge.callUnary("orchestration.searchThreads", forwarded, 15_000, controller.signal);
            if (exit._tag !== "Success" || !exit.value || typeof exit.value !== "object") return { ok: false as const, matches: [] as SearchMatch[] };
            const rawMatches = (exit.value as { matches?: unknown }).matches;
            if (!Array.isArray(rawMatches)) return { ok: false as const, matches: [] as SearchMatch[] };
            const owned = new Set(group.candidates.map((candidate) => candidate.threadId));
            const matches: SearchMatch[] = [];
            for (const raw of rawMatches) {
              if (!raw || typeof raw !== "object") continue;
              const row = raw as Record<string, unknown>;
              const threadId = typeof row.threadId === "string" ? row.threadId : "";
              if (!owned.has(threadId)) continue;
              const source = row.source === "user" || row.source === "assistant" ? row.source : null;
              const snippet = typeof row.snippet === "string" ? row.snippet : null;
              if (!source || snippet === null) continue;
              matches.push({
                threadId,
                // Every VM knows only its own project id; clients always receive the Hub project id.
                projectId: group.sandbox.hubProjectId,
                source,
                snippet,
                messageCreatedAt: typeof row.messageCreatedAt === "string" ? row.messageCreatedAt : null,
                ...(typeof row.quality === "number" && Number.isFinite(row.quality) ? { quality: row.quality } : {}),
                ...(typeof row.hits === "number" && Number.isFinite(row.hits) ? { hits: row.hits } : {}),
                ...(typeof row.messageId === "string" ? { messageId: row.messageId } : {}),
              });
            }
            return { ok: true as const, matches };
          } catch {
            return { ok: false as const, matches: [] as SearchMatch[] };
          }
        }),
      );
      const savedPromise = this.savedThreadSearch.search({
        query: input.query,
        candidates: savedCandidates,
        signal: controller.signal,
      });
      const [liveResults, savedMatches] = await Promise.all([livePromise, savedPromise]);
      if (controller.signal.aborted) return;

      const allMatches = [...liveResults.flatMap((result) => result.matches), ...savedMatches].sort(compareSearchMatches);
      const matches = dedupeSearchMatches(allMatches, input.limit);

      const everyLiveFailed = liveGroups.size > 0 && liveResults.every((result) => !result.ok);
      if (everyLiveFailed && savedCandidates.length === 0 && savedMatches.length === 0) {
        sendRpcExitFail(ws, reqId, { _tag: "OrchestrationSearchThreadsError", message: "Failed to search threads" });
        return;
      }
      sendRpcExitSuccess(ws, reqId, { matches });
    } catch (err) {
      if (err instanceof SearchAbortError || controller.signal.aborted) return;
      throw err;
    } finally {
      this.endSearchScan(ws, reqKey, controller);
    }
  }

  /**
   * Answers in-thread find from the live VM when it is running, otherwise from the saved projection.
   * Unlike the generic thread route this never resolves (and therefore never wakes) a VM.
   */
  private async serveThreadSearch(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: "orchestration.searchThread" | "orchestration.searchThreadStream",
    payload: unknown,
    headers: unknown,
  ): Promise<void> {
    const threadId = extractThreadId(payload);
    if (!threadId) {
      sendRpcExitFailure(ws, reqId, `Missing threadId for ${tag}`);
      return;
    }
    const sandboxId = this.threadToSandbox.get(threadId);
    const sandbox = sandboxId ? this.state.getHubSandbox(sandboxId) : undefined;
    const bridge = sandboxId ? this.bridges.get(sandboxId) : undefined;
    if (sandbox && this.canUseRunningSandboxForSearch(threadId, sandbox) && bridge?.isOpen()) {
      bridge.forwardToClient(ws, reqId, tag, payload, headers);
      return;
    }

    if (sandbox && this.canUseRunningSandboxForSearch(threadId, sandbox)) {
      const openBridge = await this.ensureBridgeOpen(sandbox).catch(() => null);
      const current = this.state.getHubSandbox(sandbox.sandboxId);
      if (openBridge && current && this.canUseRunningSandboxForSearch(threadId, current) && openBridge.isOpen()) {
        openBridge.forwardToClient(ws, reqId, tag, payload, headers);
        return;
      }
    }

    try {
      const result = this.savedThreadFind.find(threadId, payload, this.state.ensureHub().sequence);
      if (!result) {
        sendRpcExitFail(ws, reqId, {
          _tag: "OrchestrationV2SearchThreadError",
          cause: "This thread has no saved copy to search while its VM sleeps.",
        });
        return;
      }
      if (tag === "orchestration.searchThread") {
        sendRpcExitSuccess(ws, reqId, result);
      } else {
        sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values: [result] });
        sendRpcExitSuccess(ws, reqId, null);
      }
    } catch (err) {
      sendRpcExitFail(ws, reqId, {
        _tag: "OrchestrationV2SearchThreadError",
        cause: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private canUseRunningSandboxForSearch(threadId: string, sandbox: HubSandboxRecord): boolean {
    return (
      sandbox.phase === "running" &&
      this.threadToSandbox.get(threadId) === sandbox.sandboxId &&
      !this.destroyingSandboxes.has(sandbox.sandboxId) &&
      !this.inFlightSleeps.has(sandbox.sandboxId) &&
      !sandbox.parkedAt &&
      !this.expiredThread(threadId)
    );
  }

  /** Applies one settings patch through the Hub's typed settings path for MCP tools. */
  private async runSettingsUpdateForMcp(patch: Record<string, unknown>): Promise<{ _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown }> {
    const frames: Array<Record<string, unknown>> = [];
    const responder: RpcFrameTarget = {
      data: { frameParts: false },
      sendText: (text) => {
        frames.push(JSON.parse(String(text)) as Record<string, unknown>);
      },
    };
    await this.runUpdateSettings(responder, "mcp-settings", { patch });
    const exit = frames.find((f) => f._tag === "Exit")?.exit as { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown } | undefined;
    return exit ?? { _tag: "Failure", cause: hubDefectCause("Settings update produced no result") };
  }

  /**
   * The narrow command path MCP management tools use. It is intentionally limited to non-turn
   * organization/configuration commands; user-message dispatch stays on the websocket router.
   */
  private async dispatchManagedThreadCommand(command: Record<string, unknown>): Promise<{ _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown }> {
    const supported = new Set(["thread.group.set", "thread.metadata.update", "thread.model-selection.set"]);
    const type = typeof command.type === "string" ? command.type : "";
    const threadId = typeof command.threadId === "string" ? command.threadId : "";
    if (!supported.has(type)) return { _tag: "Failure", cause: hubDefectCause(`Unsupported managed thread command "${type}"`) };
    if (!threadId) return { _tag: "Failure", cause: hubDefectCause("Missing threadId") };
    const expired = this.expiredThread(threadId);
    if (expired) return { _tag: "Failure", cause: hubDefectCause(expiredNoticeFor(expired, this.parkedTtlMs)) };

    if (type === "thread.group.set") {
      const frames: Array<Record<string, unknown>> = [];
      const responder: RpcFrameTarget = {
        data: { frameParts: false },
        sendText: (text) => {
          frames.push(JSON.parse(String(text)) as Record<string, unknown>);
        },
      };
      if (await this.recordCommandWhileAsleep(responder, "mcp-thread-command", type, command, threadId)) {
        const exit = frames.find((f) => f._tag === "Exit")?.exit as
          | { _tag: "Success"; value: unknown }
          | { _tag: "Failure"; cause: unknown }
          | undefined;
        return exit ?? { _tag: "Failure", cause: hubDefectCause("Recorded thread command produced no result") };
      }
    }

    try {
      const sb = await this.resolveSandboxForThread(threadId);
      const bridge = sb ? this.bridges.get(sb.sandboxId) : undefined;
      if (!sb || !bridge?.isOpen()) return { _tag: "Failure", cause: hubDefectCause("The chat's VM is not connected") };
      const payload = rewriteSandboxProjectIds(command, sb, "to-vm");
      return await bridge.callUnary("orchestration.dispatchCommand", payload, 20_000);
    } catch (err) {
      return { _tag: "Failure", cause: hubDefectCause(err instanceof Error ? err.message : String(err)) };
    }
  }

  private async handleLaunchThread(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    payload: Record<string, unknown>,
    headers: unknown,
  ): Promise<void> {
    try {
      const hubProjectId = String(payload.projectId ?? "");
      const threadId = typeof payload.threadId === "string" && payload.threadId ? payload.threadId : randomUUID();
      const reuse = payload.reuseExistingThread === true;

      const expired = this.expiredThread(threadId);
      if (expired) {
        this.sendTypedFailure(ws, reqId, "orchestration.launchThread", payload, expiredNoticeFor(expired, this.parkedTtlMs));
        return;
      }
      const pending = this.pendingThreads.get(threadId);
      if (pending && !reuse) {
        // The client re-sends a launch after a socket loss: answer with the thread the Hub shows
        sendRpcExitSuccess(ws, reqId, { threadId, projection: pending.record.projection, resumed: false });
        return;
      }
      if (!pending && !this.threadToSandbox.has(threadId)) {
        const projectKey = this.projectKeyFromHubId(hubProjectId);
        if (!projectKey) {
          this.sendTypedFailure(ws, reqId, "orchestration.launchThread", payload, `Unknown projectId "${hubProjectId}"`);
          return;
        }
        const input = placeholderInputFrom("launch", payload, threadId, hubProjectId);
        // Without the fields a placeholder needs, keep the awaited launch below
        if (input) {
          const limit = await this.ensureHubCapacityForLaunch();
          if (limit) {
            this.sendTypedFailure(ws, reqId, "orchestration.launchThread", payload, limit);
            return;
          }
          const started = this.startPendingLaunch("launch", projectKey, { ...payload, threadId }, input);
          // No `sequence`: the client then waits for the first message by id, which the placeholder holds
          sendRpcExitSuccess(ws, reqId, { threadId, projection: started.pending.record.projection, resumed: false });
          return;
        }
      }

      let sb: HubSandboxRecord;
      if (reuse && (this.threadToSandbox.has(threadId) || this.pendingThreads.has(threadId))) {
        sb = await this.resolveSandboxForThread(threadId);
      } else {
        const projectKey = this.projectKeyFromHubId(hubProjectId);
        if (!projectKey) {
          sendRpcExitFailure(ws, reqId, `Unknown projectId "${hubProjectId}"`);
          return;
        }
        sb = await this.spawnSandboxForThread(projectKey, threadId);
      }

      const bridge = await this.ensureBridgeOpen(sb);
      const nextPayload = await this.replayStagedAttachmentsInPayload(sb, bridge, {
        ...payload,
        threadId,
        projectId: sb.vmProjectId,
      });

      const exit = await bridge.callUnary("orchestration.launchThread", nextPayload, 120_000);
      if (exit._tag === "Success") {
        const val = rewriteSandboxProjectIds(exit.value, sb, "to-hub") as Record<string, unknown>;
        const actualTid = typeof val.threadId === "string" ? val.threadId : threadId;
        this.bindThreadToSandbox(actualTid, sb.sandboxId);
        // Extract worktreePath if created
        const proj = val.projection as { thread?: { worktreePath?: string | null } } | undefined;
        if (proj?.thread?.worktreePath) {
          this.bindWorktreeToSandbox(proj.thread.worktreePath, sb.sandboxId);
        }
        sendRpcExitSuccess(ws, reqId, { ...val, sequence: this.state.nextHubSequence() });
      } else {
        sendRpcFrame(ws, { _tag: "Exit", requestId: reqId, exit });
      }
    } catch (err) {
      this.sendTypedFailure(ws, reqId, "orchestration.launchThread", payload, err instanceof Error ? err.message : String(err));
    }
  }

  private async handleDispatchCommand(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    payload: Record<string, unknown>,
    headers: unknown,
  ): Promise<void> {
    /** A chat whose failed held messages this command cleared: its views move to the VM after it. */
    let handOffAfter: string | null = null;
    try {
      const cmdType = String(payload.type ?? "");
      if (cmdType === "thread.create") {
        const hubProjectId = String(payload.projectId ?? "");
        const threadId = String(payload.threadId ?? randomUUID());
        const projectKey = this.projectKeyFromHubId(hubProjectId);
        if (!projectKey) {
          sendRpcExitFailure(ws, reqId, `Unknown projectId "${hubProjectId}"`);
          return;
        }
        if (this.pendingThreads.has(threadId)) {
          sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
          return;
        }
        const input = this.threadToSandbox.has(threadId)
          ? null
          : placeholderInputFrom("create", payload, threadId, hubProjectId);
        if (input) {
          const limit = await this.ensureHubCapacityForLaunch();
          if (limit) {
            this.sendTypedFailure(ws, reqId, "orchestration.dispatchCommand", payload, limit);
            return;
          }
          const started = this.startPendingLaunch("create", projectKey, { ...payload, threadId }, input);
          sendRpcExitSuccess(ws, reqId, { sequence: started.sequence });
          return;
        }
        const sb = await this.spawnSandboxForThread(projectKey, threadId);
        const bridge = await this.ensureBridgeOpen(sb);
        const forwarded = await this.replayStagedAttachmentsInPayload(
          sb,
          bridge,
          rewriteSandboxProjectIds(payload, sb, "to-vm") as Record<string, unknown>,
        );
        const exit = await bridge.callUnary("orchestration.dispatchCommand", forwarded, 60_000);
        if (exit._tag === "Success") {
          sendRpcExitSuccess(ws, reqId, { sequence: this.state.nextHubSequence() });
        } else {
          sendRpcFrame(ws, { _tag: "Exit", requestId: reqId, exit });
        }
        return;
      }

      const tid = extractThreadId(payload);
      if (!tid) {
        sendRpcExitFailure(ws, reqId, `Missing threadId for command "${cmdType}"`);
        return;
      }
      const pending = this.pendingThreads.get(tid);
      if (pending && CLOSING_COMMANDS.has(cmdType)) {
        sendRpcExitSuccess(ws, reqId, { sequence: this.cancelPendingLaunch(pending, cmdType) });
        return;
      }
      const closes = cmdType === "thread.archive" || cmdType === "thread.delete";
      // Closing a chat drops the messages it holds while its VM wakes; the close itself goes on as before
      if (closes && this.heldTurns.has(tid)) {
        // After a failed delivery its views are the Hub's: they follow the VM again once the close is sent
        if (this.heldTurns.get(tid)?.failedDelivery) handOffAfter = tid;
        this.dropHeldTurns(tid, cmdType);
      }
      if (!pending && QUEUED_RUN_COMMANDS.has(cmdType) && this.appliesToHeldTurns(cmdType, payload, tid)) {
        this.applyHeldQueueCommand(ws, reqId, cmdType, payload, tid);
        return;
      }
      if (!pending && cmdType === "run.interrupt" && this.cancelUpsizeContinue(tid)) {
        sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
        return;
      }
      if (!pending && this.holdTurnWhileWaking(ws, reqId, payload, tid)) return;
      if (!pending && TURN_COMMANDS.has(cmdType) && this.heldTurns.get(tid)?.failedDelivery) {
        // The user's next message after a failed delivery: the failed rows go, the message goes to the
        // VM as usual, then the chat's open views follow the VM's own projection again
        this.forgetHeldTurns(tid);
        handOffAfter = tid;
        console.log(`[hub] chat ${tid}: new message after a failed delivery; its view moves to the VM once it is sent`);
      }
      if (!pending && (await this.handleParkedThreadCommand(ws, reqId, cmdType, payload, tid))) return;
      if (!pending && ASLEEP_RECORDED_COMMANDS.has(cmdType) && (await this.recordCommandWhileAsleep(ws, reqId, cmdType, payload, tid))) return;
      if (closes && !pending && this.threadSandboxIsGone(tid)) {
        // Its VM record is gone (or it never had one): nothing can apply the close, so the Hub drops the chat
        sendRpcExitSuccess(ws, reqId, { sequence: this.forgetOrphanThread(tid, cmdType) });
        return;
      }
      if (BOOKKEEPING_COMMANDS.has(cmdType) && !pending && this.idleSleepingSandboxForThread(tid)) {
        // Opening a sleeping chat records a visit: answered now, kept for the VM's next wake (never starts one)
        sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
        this.holdBookkeeping(tid, payload);
        return;
      }
      if (BOOKKEEPING_COMMANDS.has(cmdType) && !this.threadVmIsUp(tid)) {
        // Answered now so opening a booting or waking chat raises no slow-request warning; the VM gets it once up
        sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
        void this.forwardWhenUp(tid, payload);
        return;
      }
      // Other commands for a booting chat wait for its VM (resolveSandboxForThread)
      const sb = await this.resolveSandboxForThread(tid);
      let bridge = closes ? await this.bridgeForClose(sb) : await this.ensureBridgeOpen(sb);
      // An agent may still work behind a lost relay: once repaired, the VM applies the close itself
      if (!bridge && (await this.repairLocalhostRelay(sb.sandboxId, "close"))) bridge = await this.bridgeForClose(sb);
      if (!bridge) {
        await this.closeUnreachableThread(ws, reqId, cmdType, payload, tid, sb);
        return;
      }
      const nextPayload = await this.replayStagedAttachmentsInPayload(
        sb,
        bridge,
        rewriteSandboxProjectIds(payload, sb, "to-vm") as Record<string, unknown>,
      );
      const exit = await bridge.callUnary("orchestration.dispatchCommand", nextPayload, 60_000);
      if (exit._tag === "Success") {
        sendRpcExitSuccess(ws, reqId, { sequence: this.state.nextHubSequence() });
      } else {
        sendRpcFrame(ws, { _tag: "Exit", requestId: reqId, exit });
      }
    } catch (err) {
      this.sendTypedFailure(ws, reqId, "orchestration.dispatchCommand", payload, err instanceof Error ? err.message : String(err));
    } finally {
      if (handOffAfter) this.leaveHeldView(handOffAfter);
    }
  }

  // ── Chats answered before their VM is ready ───────────────────────────────────────────────────

  /**
   * Shows a new chat at once (shell item before the client's reply) and boots its VM in the
   * background. The spawn starts synchronously, so it counts toward the sandbox limit right away.
   */
  private startPendingLaunch(
    kind: HubPendingLaunchRecord["kind"],
    projectKey: string,
    payload: Record<string, unknown>,
    input: PlaceholderInput,
  ): { pending: PendingThreadLaunch; sequence: number } {
    const placeholder = buildPlaceholderThread(input);
    const pending = this.trackPendingLaunch({
      threadId: input.threadId,
      projectKey,
      hubProjectId: input.hubProjectId,
      kind,
      payload,
      shell: placeholder.shell,
      projection: placeholder.projection,
      phase: "booting",
      error: null,
      createdAt: input.now,
    });
    this.persistPendingLaunch(pending.record);
    this.pinStagedAttachments(payload);
    const sequence = this.state.nextHubSequence();
    this.broadcastShellItem({
      kind: "thread.updated",
      sequence,
      location: "active",
      thread: this.servedShellRow(input.threadId, placeholder.shell),
    });
    console.log(`[hub] chat ${input.threadId} answered at once; booting its VM in the background (project=${projectKey})`);
    void this.runPendingLaunch(pending);
    return { pending, sequence };
  }

  private trackPendingLaunch(record: HubPendingLaunchRecord): PendingThreadLaunch {
    let resolveReady!: (sb: HubSandboxRecord) => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<HubSandboxRecord>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    ready.catch(() => {});
    const pending: PendingThreadLaunch = { record, seenOnVm: false, cancelled: false, ready, resolveReady, rejectReady };
    if (record.phase === "failed") rejectReady(new Error(record.error ?? "This chat's VM failed to start"));
    this.pendingThreads.set(record.threadId, pending);
    this.setThreadShell(record.threadId, record.shell);
    return pending;
  }

  private persistPendingLaunch(record: HubPendingLaunchRecord): void {
    this.state.updateHub((h) => {
      h.pendingLaunches = { ...(h.pendingLaunches ?? {}), [record.threadId]: record };
    });
    this.pruneStagedCopies();
  }

  private forgetPendingLaunch(threadId: string): void {
    this.pendingThreads.delete(threadId);
    if (!this.state.getHub()?.pendingLaunches?.[threadId]) return;
    this.state.updateHub((h) => {
      const { [threadId]: _gone, ...rest } = h.pendingLaunches ?? {};
      if (Object.keys(rest).length > 0) h.pendingLaunches = rest;
      else delete h.pendingLaunches;
    });
    this.pruneStagedCopies();
  }

  /** After a Hub restart: failed chats stay in the sidebar, Hub-driven booting ones start again. */
  private restorePendingLaunches(): void {
    for (const record of Object.values(this.state.getHub()?.pendingLaunches ?? {})) {
      const pending = this.trackPendingLaunch(record);
      if (record.phase !== "booting") continue;
      if (record.driver === "mcp") {
        const sandboxId = this.threadToSandbox.get(record.threadId);
        const sb = sandboxId ? this.state.getHubSandbox(sandboxId) : undefined;
        this.failPendingLaunch(
          pending,
          "Sentinel Hub restarted while this chat's VM was starting. Ask its sender to retry the task.",
          sb ?? null,
        );
        continue;
      }
      console.log(`[hub] resuming the launch of chat ${record.threadId}, interrupted by a Hub restart`);
      void this.runPendingLaunch(pending);
    }
  }

  /** Sandboxes that exist or are being created; an MCP or chat spawn counts from its first step. */
  private activeSandboxCount(): number {
    // A parked VM counts again from the moment its wake starts
    const live = this.state
      .listHubSandboxes()
      .filter((s) => countsTowardHubLimit(s) || (s.phase === "sleeping" && this.inFlightWakes.has(s.sandboxId))).length;
    let booting = 0;
    for (const tid of this.inFlightSpawns.keys()) {
      if (!this.threadToSandbox.has(tid)) booting++;
    }
    return live + booting;
  }

  private capacityError(): string | null {
    const max = this.config.hub?.maxSandboxes ?? 10;
    const active = this.activeSandboxCount();
    return active >= max ? `Hub sandbox limit reached (${active}/${max}). Settle or archive an existing chat first.` : null;
  }

  /** True when any open top-level thread on this sandbox is pinned in T3. */
  private isPinnedSandbox(sb: HubSandboxRecord): boolean {
    for (const tid of this.openTopLevelThreads(sb)) {
      if (this.threadShells.get(tid)?.pinnedAt != null) return true;
    }
    return false;
  }

  /** Idle-sleeping (not parked, not pinned, not waking/destroying) sandboxes ordered oldest first. */
  private archivableSleepingSandboxes(excludeSandboxId?: string): HubSandboxRecord[] {
    const ageKey = (sb: HubSandboxRecord): number => {
      const t = Date.parse(sb.sleepingSince ?? sb.lastActiveAt ?? sb.createdAt);
      return Number.isFinite(t) ? t : 0;
    };
    return this.state
      .listHubSandboxes()
      .filter(
        (sb) =>
          sb.sandboxId !== excludeSandboxId &&
          sb.phase === "sleeping" &&
          !sb.parkedAt &&
          !sb.usageCaptureFailed &&
          !this.inFlightWakes.has(sb.sandboxId) &&
          !this.inFlightSleeps.has(sb.sandboxId) &&
          !this.destroyingSandboxes.has(sb.sandboxId) &&
          !this.isPinnedSandbox(sb),
      )
      .sort((a, b) => {
        const diff = ageKey(a) - ageKey(b);
        return diff !== 0 ? diff : a.sandboxId.localeCompare(b.sandboxId);
      });
  }

  /**
   * Auto-archives unpinned idle-sleeping sandboxes that have been asleep for `autoArchiveAfterMs`
   * (configured via `hub.autoArchiveAfterHours`). Returns how many sandboxes were archived.
   */
  async autoArchiveSleepingSandboxes(now = Date.now()): Promise<number> {
    if (!Number.isFinite(this.autoArchiveAfterMs) || this.autoArchiveAfterMs <= 0) return 0;
    let archived = 0;
    for (const sb of this.archivableSleepingSandboxes()) {
      const stoppedAt = Date.parse(sb.sleepingSince ?? sb.lastActiveAt ?? sb.createdAt);
      if (!Number.isFinite(stoppedAt) || now - stoppedAt < this.autoArchiveAfterMs) continue;
      if (sb.unsavedWork?.state === "at-risk") {
        if (now - stoppedAt < Math.max(this.autoArchiveAfterMs, AT_RISK_KEEP_MS)) continue;
        console.warn(`[hub] ${sb.sandboxId} (${sb.project}) still holds unpushed work that could not be copied; deleting it now`);
      }
      const ageHrs = Math.round(((now - stoppedAt) / HOUR_MS) * 10) / 10;
      console.log(`[hub] auto-archiving idle sandbox ${sb.sandboxId} (${sb.project}) after ${ageHrs}h asleep`);
      await this.destroyHubSandbox(sb.sandboxId, "auto-archived-idle", { pull: false });
      archived++;
    }
    return archived;
  }

  /**
   * Checks Hub sandbox capacity; when `hub.autoArchiveOnLimit` is enabled and the Hub is full,
   * automatically archives the oldest unpinned sleeping sandbox(es) to make room instead of failing.
   * VMs whose Git work is pushed or copied go first. One whose work could not be copied is never
   * deleted to make room: the launch fails instead.
   */
  async ensureHubCapacityForLaunch(excludeSandboxId?: string): Promise<string | null> {
    const initialErr = this.capacityError();
    if (!initialErr || !this.autoArchiveOnLimit) return initialErr;
    const max = this.config.hub?.maxSandboxes ?? 10;
    while (this.capacityError() !== null) {
      const candidates = this.archivableSleepingSandboxes(excludeSandboxId).filter((sb) => sb.unsavedWork?.state !== "at-risk");
      const oldest = candidates.find((sb) => sb.unsavedWork?.state === "clean" || sb.unsavedWork?.state === "saved") ?? candidates[0];
      if (!oldest) break;
      const active = this.activeSandboxCount();
      console.log(
        `[hub] hub at capacity (${active}/${max}); auto-archiving oldest sleeping sandbox ${oldest.sandboxId} (${oldest.project}) to make room`,
      );
      await this.destroyHubSandbox(oldest.sandboxId, "auto-archived-for-capacity", { pull: false });
    }
    const err = this.capacityError();
    if (!err) return null;
    const atRisk = this.archivableSleepingSandboxes(excludeSandboxId).filter((sb) => sb.unsavedWork?.state === "at-risk").length;
    return atRisk > 0 ? `${err} ${atRisk} sleeping chat(s) were kept: they hold unpushed work that could not be copied.` : err;
  }

  /** Before a VM stops: copies its unpushed Git work to the Hub and saves what its chat said in the project memory. Never throws. */
  private async captureUnsavedWork(sb: HubSandboxRecord): Promise<UnsavedWork | null> {
    const project = this.state.getAllProjects(this.config)[sb.project];
    if (!project) return null;
    const effective = effectiveProjectConfig(project, this.state.getHub()?.projectOverrides?.[sb.project]);
    const [unsavedWork] = await Promise.all([
      this.workRescue.capture(sb, effective.workdir),
      this.lifecycle.kontext.save(sb.sandboxId, effective),
    ]);
    return reconcileUnsavedWork(unsavedWork, this.recentUnsavedWorkReport(sb.sandboxId));
  }

  /** An older report says nothing: the chat went on since (the watchdog repeats its request until the VM stops). */
  private recentUnsavedWorkReport(sandboxId: string): UnsavedWorkReport | null {
    const entry = this.unsavedWorkReports.get(sandboxId);
    return entry && Date.now() - entry.at < UNSAVED_REPORT_FRESH_MS ? entry.report : null;
  }

  /** A VM is about to be deleted with Git work nobody has a copy of: say so in the log and to `notifyUrl`. */
  private async warnUnsavedWorkLost(sb: HubSandboxRecord, work: UnsavedWork | null): Promise<void> {
    if (work?.state === "saved" || work?.state === "clean") return;
    const report = this.recentUnsavedWorkReport(sb.sandboxId);
    if (!report && work?.state !== "at-risk") return;
    const what = report ? describeUnsavedWorkReport(report) : "unpushed work";
    console.warn(`[hub] deleting ${sb.sandboxId} (${sb.project}) without a copy of its ${what}`);
    await this.lifecycle.sendNotify(`T3 Boat: ${sb.project}`, `Chat closed — sandbox deleted (Warning: ${what}, not copied).`);
  }

  /** Boots the chat's VM, creates the thread there, then hands the client's streams over to it. */
  private async runPendingLaunch(pending: PendingThreadLaunch): Promise<void> {
    const { threadId, projectKey, kind } = pending.record;
    const startedAt = Date.now();
    let sb: HubSandboxRecord | null = null;
    try {
      sb = await this.spawnSandboxForThread(projectKey, threadId);
      if (pending.cancelled) return await this.discardCancelledLaunch(sb, threadId);
      const forwardStartedAt = Date.now();
      const bridge = await this.ensureBridgeOpen(sb);
      // A VM reused after a Hub restart replays the settings overlay on this connection first
      await this.settingsReplayDone(sb.sandboxId);
      let exit: { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown };
      if (pending.seenOnVm) {
        exit = { _tag: "Success", value: null };
      } else if (kind === "launch") {
        const payload = await this.replayStagedAttachmentsInPayload(
          sb,
          bridge,
          { ...pending.record.payload, threadId, projectId: sb.vmProjectId },
          { failLost: true },
        );
        exit = await bridge.callUnary("orchestration.launchThread", payload, 120_000);
      } else {
        const payload = await this.replayStagedAttachmentsInPayload(
          sb,
          bridge,
          rewriteSandboxProjectIds({ ...pending.record.payload, threadId }, sb, "to-vm") as Record<string, unknown>,
          { failLost: true },
        );
        exit = await bridge.callUnary("orchestration.dispatchCommand", payload, 60_000);
      }
      if (exit._tag !== "Success") throw new Error(`The chat's VM could not start it: ${formatRpcFailure(exit.cause)}`);
      if (pending.cancelled) return await this.discardCancelledLaunch(sb, threadId);

      const value = rewriteSandboxProjectIds(exit.value, sb, "to-hub") as {
        projection?: { thread?: { worktreePath?: string | null } };
      } | null;
      this.completePendingLaunch(pending, sb, {
        actualThreadId: threadId,
        worktreePath: value?.projection?.thread?.worktreePath,
      });
      console.log(
        `[hub] chat ${threadId} started on ${sb.sandboxId}: forward=${Date.now() - forwardStartedAt}ms, ${Date.now() - startedAt}ms after the client's request`,
      );
    } catch (err) {
      if (pending.cancelled) {
        if (sb) await this.discardCancelledLaunch(sb, threadId);
        return;
      }
      this.failPendingLaunch(pending, err instanceof Error ? err.message : String(err), sb);
    }
  }

  /** The launch exists on the VM: bind it, release waiters, then move open local streams to the VM. */
  private completePendingLaunch(
    pending: PendingThreadLaunch,
    sb: HubSandboxRecord,
    completion: HubExternalPendingLaunchCompletion,
  ): void {
    const threadId = pending.record.threadId;
    const actualThreadId = completion.actualThreadId?.trim() || threadId;
    if (actualThreadId !== threadId) {
      const movingSubs = this.localThreadSubs.get(threadId);
      if (movingSubs) {
        this.localThreadSubs.delete(threadId);
        for (const sub of movingSubs) {
          if (!sub.payload || typeof sub.payload !== "object") continue;
          const payload = sub.payload as Record<string, unknown>;
          if (payload.threadId !== threadId) continue;
          sub.payload = { ...payload, threadId: actualThreadId };
          const local = sub.ws.data.localStreams.get(String(sub.reqId));
          if (local) local.payload = sub.payload;
        }
        this.localThreadSubs.set(actualThreadId, [...(this.localThreadSubs.get(actualThreadId) ?? []), ...movingSubs]);
      }
      this.peerLinkHttp.moveThread(threadId, actualThreadId);

      this.deleteThreadShell(threadId);
      this.threadToSandbox.delete(threadId);
      this.state.updateHubSandbox(sb.sandboxId, (s) => {
        s.threadIds = s.threadIds.filter((tid) => tid !== threadId);
      });
      this.worktreeSetupSnapshots.delete(threadId);
      const setupSubs = this.worktreeSetupSubs.get(threadId);
      if (setupSubs) {
        for (const sub of setupSubs) sendRpcFrame(sub.ws, { _tag: "Chunk", requestId: sub.reqId, values: [null] });
        this.worktreeSetupSubs.delete(threadId);
      }
      this.state.updateHub((h) => {
        const origins = h.threadLinkOrigins;
        const origin = origins?.[threadId];
        if (!origins || !origin) return;
        delete origins[threadId];
        origins[actualThreadId] = origin;
      });
      this.broadcastShellItem({
        kind: "thread.removed",
        sequence: this.state.nextHubSequence(),
        location: "active",
        threadId,
      });
    }
    this.bindThreadToSandbox(actualThreadId, sb.sandboxId);
    if (completion.worktreePath) this.bindWorktreeToSandbox(completion.worktreePath, sb.sandboxId);
    this.forgetPendingLaunch(threadId);
    pending.resolveReady(sb);
    this.handOffLocalThreadSubs(actualThreadId, sb);
    this.adoptThreadBoundQuietStreams(sb.sandboxId);
  }

  /**
   * Registers an MCP-driven launch in the same placeholder path a UI launch uses. The Hub only owns
   * serving and lifecycle bookkeeping here: `HubMcpHandler.runAsyncLaunch` remains the launch driver.
   */
  private registerExternalPendingLaunch(input: HubExternalPendingLaunchInput): void {
    if (this.pendingThreads.has(input.threadId) || this.threadToSandbox.has(input.threadId)) return;
    const placeholderInput = placeholderInputFrom("launch", input.payload, input.threadId, input.hubProjectId);
    if (!placeholderInput) throw new Error(`MCP launch ${input.threadId} does not have enough thread data for its placeholder`);
    const placeholder = buildPlaceholderThread(placeholderInput);
    const pending = this.trackPendingLaunch({
      threadId: input.threadId,
      projectKey: input.projectKey,
      hubProjectId: input.hubProjectId,
      kind: "launch",
      driver: "mcp",
      payload: input.payload,
      shell: placeholder.shell,
      projection: placeholder.projection,
      phase: "booting",
      error: null,
      createdAt: placeholderInput.now,
    });
    this.persistPendingLaunch(pending.record);
    this.pinStagedAttachments(input.payload);
    this.broadcastShellItem({
      kind: "thread.updated",
      sequence: this.state.nextHubSequence(),
      location: "active",
      thread: this.servedShellRow(input.threadId, placeholder.shell),
    });
    console.log(`[hub] MCP chat ${input.threadId} registered at once; its VM boot is driven by /mcp (project=${input.projectKey})`);
  }

  /** Mirrors an MCP launch's boot step into the placeholder open viewers already follow. */
  private updateExternalPendingLaunch(threadId: string, update: HubExternalPendingLaunchUpdate): void {
    const pending = this.pendingThreads.get(threadId);
    const step = update.step.trim();
    if (!pending || pending.cancelled || pending.record.phase !== "booting" || !step) return;
    pending.record = {
      ...pending.record,
      projection: withStatusNotice(pending.record.projection, threadId, { outcome: "updated", summary: step }),
    };
    this.persistPendingLaunch(pending.record);
    this.pushLocalThreadSnapshot(threadId, pending.record.projection);
  }

  /** MCP's launch driver created the thread on the VM; only now may waiters and streams move to it. */
  private completeExternalPendingLaunch(
    threadId: string,
    sb: HubSandboxRecord,
    completion: HubExternalPendingLaunchCompletion = {},
  ): void {
    const pending = this.pendingThreads.get(threadId);
    if (!pending || pending.cancelled) return;
    this.completePendingLaunch(pending, sb, completion);
    console.log(`[hub] MCP chat ${threadId} started on ${sb.sandboxId}; handing its open views to the VM`);
  }

  private failExternalPendingLaunch(threadId: string, message: string, sb: HubSandboxRecord | null): void {
    const pending = this.pendingThreads.get(threadId);
    if (!pending || pending.cancelled) return;
    this.failPendingLaunch(pending, message, sb);
  }

  private cancelExternalPendingLaunch(threadId: string, command: string): void {
    const pending = this.pendingThreads.get(threadId);
    if (!pending) return;
    this.cancelPendingLaunch(pending, command);
  }

  /** Archive or delete while booting: drop the chat now; its VM is destroyed as soon as it exists. */
  private cancelPendingLaunch(pending: PendingThreadLaunch, command: string): number {
    const { threadId } = pending.record;
    pending.cancelled = true;
    for (const id of this.stagedIdsIn(pending.record.payload)) this.dropStagedAttachment(id);
    this.forgetPendingLaunch(threadId);
    this.deleteThreadShell(threadId);
    this.dropLocalThreadSubs(threadId);
    this.worktreeSetupSnapshots.delete(threadId);
    const setupSubs = this.worktreeSetupSubs.get(threadId);
    if (setupSubs) {
      for (const sub of setupSubs) sendRpcFrame(sub.ws, { _tag: "Chunk", requestId: sub.reqId, values: [null] });
      this.worktreeSetupSubs.delete(threadId);
    }
    pending.rejectReady(new Error("This chat was closed before its VM finished starting"));
    if (pending.record.driver === "mcp") this.mcp.cancelPendingLaunchFromHub(threadId, command);
    const sequence = this.state.nextHubSequence();
    this.broadcastShellItem({ kind: "thread.removed", sequence, location: "active", threadId });
    console.log(`[hub] chat ${threadId} closed (${command}) while ${pending.record.phase === "failed" ? "failed" : "booting"}`);
    return sequence;
  }

  /**
   * `worktreeSetup.cancel`: a chat whose VM is still being placed or booted stops here, kept as a
   * failed chat ("Worktree setup cancelled.", as T3 shows it); a VM it gets is destroyed once it exists,
   * and nothing shared (a wake, a project bake) is aborted. Once the chat is on its VM, that VM decides.
   */
  private cancelWorktreeSetup(ws: ServerWebSocket<HubWsData>, reqId: string | number, payload: unknown, headers: unknown): void {
    const threadId = extractThreadId(payload);
    const pending = threadId ? this.pendingThreads.get(threadId) : undefined;
    if (threadId && pending) {
      if (pending.record.phase !== "booting" || pending.cancelled) {
        sendRpcExitSuccess(ws, reqId, { cancelled: false });
        return;
      }
      const message = "Worktree setup cancelled.";
      pending.cancelled = true;
      if (pending.record.driver === "mcp") this.mcp.cancelPendingLaunchFromHub(threadId, "worktreeSetup.cancel");
      this.markWorktreeSetupFailed(threadId, message, "cancelled");
      // A VM still being created is left to the launch, which destroys it once it exists
      const sandboxId = this.inFlightSpawns.has(threadId) ? undefined : this.threadToSandbox.get(threadId);
      this.failPendingLaunch(pending, message, sandboxId ? (this.state.getHubSandbox(sandboxId) ?? null) : null);
      sendRpcExitSuccess(ws, reqId, { cancelled: true });
      return;
    }
    const sandboxId = threadId ? this.threadToSandbox.get(threadId) : undefined;
    const bridge = sandboxId ? this.openPeerBridges().find((b) => b.sandbox.sandboxId === sandboxId)?.bridge : undefined;
    if (bridge) {
      bridge.forwardToClient(ws, reqId, "worktreeSetup.cancel", payload, headers);
      return;
    }
    sendRpcExitSuccess(ws, reqId, { cancelled: false });
  }

  private async discardCancelledLaunch(sb: HubSandboxRecord, threadId: string): Promise<void> {
    console.log(`[hub] destroying ${sb.sandboxId}: chat ${threadId} was closed while its VM booted`);
    await this.destroyHubSandbox(sb.sandboxId, "chat-closed-while-booting").catch((err) => {
      console.warn(`[hub] could not destroy ${sb.sandboxId}:`, err);
    });
  }

  /** Shows the error in the chat (setup card, run, sidebar) and destroys a VM the launch left behind. */
  private failPendingLaunch(pending: PendingThreadLaunch, message: string, sb: HubSandboxRecord | null): void {
    const { threadId } = pending.record;
    console.error(`[hub] chat ${threadId} failed to start: ${message}`);
    for (const id of this.stagedIdsIn(pending.record.payload)) this.dropStagedAttachment(id);
    const failed = failPlaceholderThread({ shell: pending.record.shell, projection: pending.record.projection }, message);
    pending.record = { ...pending.record, ...failed, phase: "failed", error: message };
    this.persistPendingLaunch(pending.record);
    // Setup card first, while the client still follows it (it stops once the run is no longer preparing)
    this.markWorktreeSetupFailed(threadId, message);
    this.setThreadShell(threadId, failed.shell);
    this.broadcastShellItem({
      kind: "thread.updated",
      sequence: this.state.nextHubSequence(),
      location: "active",
      thread: this.servedShellRow(threadId, failed.shell),
    });
    this.pushLocalThreadSnapshot(threadId, failed.projection);
    pending.rejectReady(new Error(message));

    // Unbind first: destroying a VM removes the threads bound to it, and this chat must stay
    this.threadToSandbox.delete(threadId);
    const sandboxId = sb?.sandboxId ?? null;
    if (sandboxId && this.state.getHubSandbox(sandboxId)) {
      this.state.updateHubSandbox(sandboxId, (s) => {
        s.threadIds = s.threadIds.filter((t) => t !== threadId);
      });
      void this.destroyHubSandbox(sandboxId, "chat-launch-failed").catch(() => {});
    }
  }

  private markWorktreeSetupFailed(threadId: string, message: string, phase: "failed" | "cancelled" = "failed"): void {
    const snap = this.worktreeSetupSnapshots.get(threadId);
    if (!snap || snap.phase === "failed" || snap.phase === "cancelled") return;
    const now = new Date().toISOString();
    this.publishWorktreeSetup(threadId, {
      ...snap,
      phase,
      endedAt: now,
      error: message.slice(0, 1000),
      stages: snap.stages.map((stage) =>
        stage.id === "agent" || stage.status === "running"
          ? { ...stage, status: "failed", endedAt: now, detail: message.slice(0, 200), tail: [message.slice(0, 400)] }
          : stage,
      ),
      sequence: snap.sequence + 1,
    });
  }

  /** Serves a thread stream or projection read from a Hub-built projection. */
  private serveLocalThread(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    hubProjection: Record<string, unknown> | null,
  ): void {
    const tid = extractThreadId(payload)!;
    const projection = this.servedProjection(tid, hubProjection);
    if (tag === "orchestration.getThreadProjection") {
      if (projection) sendRpcExitSuccess(ws, reqId, projection);
      else this.sendTypedFailure(ws, reqId, tag, payload, "This chat's VM is asleep and the Hub has no copy of it yet.");
      return;
    }
    ws.data.localStreams.set(String(reqId), { rawId: reqId, tag, payload });
    const subs = this.localThreadSubs.get(tid) ?? [];
    subs.push({ ws, reqId, payload, headers: [], servedSnapshot: projection !== null });
    this.localThreadSubs.set(tid, subs);
    // Sequence 0 marks the Hub's copy: the hand-off asks the VM for a full snapshot
    const values: unknown[] = projection ? [{ kind: "snapshot", snapshotSequence: 0, projection }] : [];
    if (projection || (payload as { requestCompletionMarker?: unknown } | null)?.requestCompletionMarker) {
      values.push({ kind: "synchronized" });
    }
    if (values.length > 0) sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values });
  }

  private liveLocalThreadSubs(threadId: string): LocalThreadSub[] {
    const subs = (this.localThreadSubs.get(threadId) ?? []).filter(
      (sub) =>
        this.clients.has(sub.ws) && sub.ws.data.localStreams.get(String(sub.reqId))?.tag === "orchestration.subscribeThread",
    );
    if (subs.length > 0) this.localThreadSubs.set(threadId, subs);
    else this.localThreadSubs.delete(threadId);
    return subs;
  }

  /** True while the Hub serves the chat's view itself: to a client's socket, or to a linked environment's stream. */
  private hasLocalThreadViewers(threadId: string): boolean {
    return this.liveLocalThreadSubs(threadId).length > 0 || this.peerLinkHttp.hasLocalStreams(threadId);
  }

  /** The chat is gone: the Hub's streams of it end (sockets' and linked environments'). */
  private dropLocalThreadSubs(threadId: string): void {
    this.localThreadSubs.delete(threadId);
    this.peerLinkHttp.closeThread(threadId);
  }

  /**
   * Sends a newer Hub-built projection to the thread's local streams. With `onlyServed`, a stream
   * that kept the client's own copy (got only `synchronized`) is left alone, so a projection without
   * history never replaces it.
   */
  private pushLocalThreadSnapshot(threadId: string, hubProjection: Record<string, unknown>, onlyServed = false): void {
    const projection = this.servedProjection(threadId, hubProjection);
    // A linked environment's stream was always served a snapshot (never only `synchronized`)
    this.peerLinkHttp.pushLocalSnapshot(threadId, projection);
    for (const sub of this.liveLocalThreadSubs(threadId)) {
      if (onlyServed && !sub.servedSnapshot) continue;
      sub.servedSnapshot = true;
      sendRpcFrame(sub.ws, {
        _tag: "Chunk",
        requestId: sub.reqId,
        values: [{ kind: "snapshot", snapshotSequence: 0, projection }],
      });
    }
  }

  /** Moves a thread's local streams to its VM. A stream that got the Hub's copy asks for a full snapshot. */
  private handOffLocalThreadSubs(threadId: string, sb: HubSandboxRecord): void {
    this.peerLinkHttp.handOff(threadId, sb);
    const subs = this.liveLocalThreadSubs(threadId);
    this.localThreadSubs.delete(threadId);
    if (subs.length === 0) return;
    const bridge = this.bridges.get(sb.sandboxId);
    const { onValues } = this.delegatedFromHooks("orchestration.subscribeThread", threadId);
    for (const sub of subs) {
      sub.ws.data.localStreams.delete(String(sub.reqId));
      if (!bridge?.isOpen()) {
        sendRpcExitFailure(sub.ws, sub.reqId, "The chat's VM disconnected; reconnecting");
        continue;
      }
      let payload = sub.payload;
      if (sub.servedSnapshot) {
        const { afterSequence: _hubCopyCursor, ...rest } = (sub.payload ?? {}) as Record<string, unknown>;
        payload = rest;
      }
      bridge.forwardToClient(sub.ws, sub.reqId, "orchestration.subscribeThread", payload, sub.headers, undefined, undefined, onValues);
    }
  }

  /**
   * Where a linked environment reads a chat now (`/api/links/thread/*`), in the order a client's
   * `subscribeThread` is answered: the Hub's own view while it holds the chat's messages, of a parked,
   * read-only, sleeping, waking or booting chat (never waking its VM), else the chat's running VM.
   */
  private peerThreadRead(threadId: string): PeerThreadRead {
    const pending = this.pendingThreads.get(threadId);
    const shell = this.threadShells.get(threadId) ?? (pending?.record.shell as Record<string, unknown> | undefined);
    const sb = this.sandboxOfThread(threadId);
    const expired = this.expiredThread(threadId);
    if (!shell && !pending && !expired && !sb) return { kind: "missing" };
    if (shell && shell.deletedAt != null) return { kind: "missing" };
    const local = (projection: Record<string, unknown> | null): PeerThreadRead => ({
      kind: "local",
      projection: this.servedProjection(threadId, projection),
    });
    if (this.showsHeldView(threadId)) return local(sb ? this.sleepingThreadView(threadId, sb.sandboxId) : null);
    if (expired || this.parkedSandboxForThread(threadId) || this.idleSleepingSandboxForThread(threadId)) {
      return local(this.parkedThreadView(threadId));
    }
    if (pending) return local(pending.record.projection);
    const waking = this.sleepingSandboxForThread(threadId);
    if (waking) return local(this.sleepingThreadView(threadId, waking.sandboxId));
    if (sb && sb.phase === "running" && !this.inFlightSleeps.has(sb.sandboxId) && !this.destroyingSandboxes.has(sb.sandboxId)) {
      return { kind: "running", sandbox: sb };
    }
    // Still provisioning, tearing down, or its VM is gone: whatever copy the Hub has
    return local(this.readProjectionCache(threadId) ?? (shell ? projectionFromShell(shell) : null));
  }

  /** The remote parent a chat launched over a peer link named (`delegatedFrom`), if any. */
  private delegatedFromOf(threadId: string): HubDelegatedFrom | undefined {
    return this.state.getHub()?.threadLinkOrigins?.[threadId]?.delegatedFrom;
  }

  /** A Hub-built thread projection as served: a chat delegated over a peer link names its parent, as from its VM. */
  private servedProjection(threadId: string, projection: Record<string, unknown> | null): Record<string, unknown> | null {
    const delegatedFrom = projection ? this.delegatedFromOf(threadId) : undefined;
    return delegatedFrom ? projectionWithDelegatedFrom(projection, delegatedFrom) : projection;
  }

  private familyWithDelegatedFrom(value: unknown): unknown {
    const family = value as { threads?: unknown } | null;
    if (!family || typeof family !== "object" || !Array.isArray(family.threads)) return value;
    let changed = false;
    const threads = family.threads.map((row) => {
      if (!row || typeof row !== "object") return row;
      const id = (row as { id?: unknown }).id;
      const delegatedFrom = typeof id === "string" ? this.delegatedFromOf(id) : undefined;
      if (!delegatedFrom) return row;
      const next = threadWithDelegatedFrom(row, delegatedFrom);
      if (next !== row) changed = true;
      return next;
    });
    return changed ? { ...(family as Record<string, unknown>), threads } : value;
  }

  /**
   * Hooks for a chat's thread stream or projection read answered by its VM: a chat delegated over a peer
   * link gets its `delegatedFrom` on the thread record the app opens (its lineage, timeline line and
   * breadcrumb read it there, not from the sidebar row). None for any other chat or RPC, so their
   * frames pass through untouched.
   */
  private delegatedFromHooks(
    tag: string,
    threadId: string,
  ): { onExit?: PendingUpstreamCall["onExit"]; onValues?: PendingUpstreamCall["onValues"] } {
    if (tag === "orchestration.getThreadFamily") {
      return {
        onExit: (exit) => {
          if (exit._tag === "Success") exit.value = this.familyWithDelegatedFrom(exit.value);
        },
      };
    }
    if (tag !== "orchestration.subscribeThread" && tag !== "orchestration.getThreadProjection") return {};
    const delegatedFrom = this.delegatedFromOf(threadId);
    if (!delegatedFrom) return {};
    if (tag === "orchestration.getThreadProjection") {
      return {
        onExit: (exit) => {
          if (exit._tag === "Success") exit.value = projectionWithDelegatedFrom(exit.value, delegatedFrom);
        },
      };
    }
    return {
      onValues: (values) => {
        for (let i = 0; i < values.length; i++) values[i] = threadStreamItemWithDelegatedFrom(values[i], threadId, delegatedFrom);
      },
    };
  }

  /** True when the thread's VM is running (commands for it go straight through). */
  private threadVmIsUp(threadId: string): boolean {
    if (this.pendingThreads.has(threadId)) return false;
    const sbId = this.threadToSandbox.get(threadId);
    const sb = sbId ? this.state.getHubSandbox(sbId) : undefined;
    return !sb || sb.phase === "running";
  }

  /** Sends a command the Hub already answered once the thread's VM is up; dropped if it never comes up. */
  private async forwardWhenUp(threadId: string, payload: Record<string, unknown>): Promise<void> {
    try {
      const sb = await this.resolveSandboxForThread(threadId);
      const bridge = await this.ensureBridgeOpen(sb);
      const exit = await bridge.callUnary(
        "orchestration.dispatchCommand",
        rewriteSandboxProjectIds(payload, sb, "to-vm"),
        60_000,
      );
      if (exit._tag !== "Success") console.warn(`[hub] deferred ${String(payload.type)} for ${threadId} failed: ${formatRpcFailure(exit.cause)}`);
    } catch {
      // The chat failed, was closed, or its VM could not wake; the user sees that in the chat
    }
  }

  /**
   * Ends a request with the RPC's typed error when it has one with a message, so the app shows the
   * reason (a `Die` reads "The environment request failed.").
   */
  private sendTypedFailure(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    message: string,
  ): void {
    const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
    const threadId = extractThreadId(p);
    const commandId = typeof p.commandId === "string" && p.commandId ? p.commandId : null;
    if ((tag === "orchestration.subscribeThread" || tag === "orchestration.getThreadProjection") && threadId) {
      sendRpcExitFail(ws, reqId, { _tag: "OrchestrationV2GetThreadProjectionError", threadId, message });
    } else if (tag === "orchestration.dispatchCommand" && commandId && typeof p.type === "string") {
      sendRpcExitFail(ws, reqId, { _tag: "OrchestrationV2DispatchCommandError", commandId, commandType: p.type, message });
    } else if (tag === "orchestration.launchThread" && commandId && typeof p.projectId === "string" && p.projectId) {
      sendRpcExitFail(ws, reqId, { _tag: "OrchestrationV2ThreadLaunchError", commandId, projectId: p.projectId, message });
    } else {
      sendRpcExitFailure(ws, reqId, message);
    }
  }

  // ── Chats whose VM is asleep ─────────────────────────────────────────────────────────────────

  /** The sleeping (or waking) sandbox a thread belongs to, if any. */
  private sleepingSandboxForThread(threadId: string): HubSandboxRecord | undefined {
    const sbId = this.threadToSandbox.get(threadId);
    const sb = sbId ? this.state.getHubSandbox(sbId) : undefined;
    if (!sb) return undefined;
    return sb.phase === "sleeping" || this.inFlightWakes.has(sb.sandboxId) ? sb : undefined;
  }

  /**
   * The VM of a chat that sleeps (or is going to sleep) and is not parked or waking. Reading such a
   * chat is answered by the Hub; only an action that needs the VM (a message, an answer) wakes it.
   */
  private idleSleepingSandboxForThread(threadId: string): HubSandboxRecord | undefined {
    const sbId = this.threadToSandbox.get(threadId);
    const sb = sbId ? this.state.getHubSandbox(sbId) : undefined;
    if (!sb || sb.parkedAt || this.inFlightWakes.has(sb.sandboxId) || this.destroyingSandboxes.has(sb.sandboxId)) return undefined;
    return sb.phase === "sleeping" || this.inFlightSleeps.has(sb.sandboxId) ? sb : undefined;
  }

  /** Keeps a bookkeeping command for a sleeping chat; a newer visit replaces an older one. */
  private holdBookkeeping(threadId: string, payload: Record<string, unknown>): void {
    let held = this.heldBookkeeping.get(threadId) ?? [];
    if (payload.type === "thread.visit") held = held.filter((p) => p.type !== "thread.visit");
    held.push(payload);
    if (held.length > MAX_HELD_BOOKKEEPING) held = held.slice(held.length - MAX_HELD_BOOKKEEPING);
    this.heldBookkeeping.set(threadId, held);
  }

  /** Sends a woken chat's held bookkeeping commands to its VM, in order. */
  private async deliverHeldBookkeeping(threadId: string, sb: HubSandboxRecord): Promise<void> {
    const held = this.heldBookkeeping.get(threadId);
    this.heldBookkeeping.delete(threadId);
    if (!held?.length) return;
    const bridge = this.bridges.get(sb.sandboxId);
    for (const payload of held) {
      if (!bridge?.isOpen()) {
        void this.forwardWhenUp(threadId, payload);
        continue;
      }
      const exit = await bridge.callUnary(
        "orchestration.dispatchCommand",
        rewriteSandboxProjectIds(payload, sb, "to-vm"),
        60_000,
      );
      if (exit._tag !== "Success") console.warn(`[hub] held ${String(payload.type)} for ${threadId} failed: ${formatRpcFailure(exit.cause)}`);
    }
  }

  // ── Messages sent while a chat's VM wakes ──────────────────────────────────────────────────────

  private sandboxOfThread(threadId: string): HubSandboxRecord | undefined {
    const sbId = this.threadToSandbox.get(threadId);
    return sbId ? this.state.getHubSandbox(sbId) : undefined;
  }

  /**
   * A message for a chat whose VM is asleep (idle or parked) or waking: answered at once and held,
   * shown as a queued run, while the VM wakes in the background; sent to the VM, in order with any
   * other held message, once it is up. False when the Hub does not hold it (the VM is up, the chat
   * is booting or read only, the payload is not a plain message, or a wake would be refused now:
   * then the command takes the path it always took, and fails at once with the reason).
   */
  private holdTurnWhileWaking(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    payload: Record<string, unknown>,
    threadId: string,
  ): boolean {
    if (!isQueueableMessage(payload) || this.pendingThreads.has(threadId) || this.expiredThread(threadId)) return false;
    const delivering = this.heldTurnRunners.has(threadId);
    const sb = this.sandboxOfThread(threadId);
    if (!sb || this.destroyingSandboxes.has(sb.sandboxId)) return false;
    if (!delivering) {
      const asleep = sb.phase === "sleeping" || this.inFlightSleeps.has(sb.sandboxId) || this.inFlightWakes.has(sb.sandboxId);
      if (!asleep) return false;
      if (!this.inFlightWakes.has(sb.sandboxId) && this.wakeRefusal(sb)) return false;
    }

    let record = this.heldTurns.get(threadId);
    if (record?.failedDelivery) {
      // The user's next message after a failed delivery (its VM slept since): the failed rows go
      this.forgetHeldTurns(threadId);
      record = undefined;
    }
    // The app sends a command again after a socket loss: the same message is held once
    const commandId = typeof payload.commandId === "string" ? payload.commandId : null;
    if (commandId && record?.turns.some((t) => t.status !== "failed" && t.payload.commandId === commandId)) {
      sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
      return true;
    }
    const now = new Date().toISOString();
    const turn: HeldTurn = { runId: `run_hub_${randomUUID().replace(/-/g, "")}`, payload, requestedAt: now, status: "queued" };
    record = record
      ? { ...record, sandboxId: sb.sandboxId, turns: [...record.turns, turn] }
      : { threadId, sandboxId: sb.sandboxId, turns: [turn], error: null, createdAt: now };
    this.heldTurns.set(threadId, record);
    this.persistHeldTurns(record);
    this.pinStagedAttachments(payload);
    sendRpcExitSuccess(ws, reqId, { sequence: this.state.nextHubSequence() });
    const queued = record.turns.filter((t) => t.status === "queued").length;
    console.log(`[hub] chat ${threadId}: message held as queued (${queued} queued) while ${sb.sandboxId} wakes`);
    if (!delivering) void this.deliverHeldTurns(threadId);
    this.pushHeldTurnsView(threadId);
    // Working until the VM takes it (see `servedShellRow`), not wherever its old run left it
    this.broadcastServedRow(threadId);
    return true;
  }

  /** Sends the chat's view (held messages included) to its open streams. */
  private pushHeldTurnsView(threadId: string): void {
    const sbId = this.threadToSandbox.get(threadId);
    const view = sbId ? this.sleepingThreadView(threadId, sbId) : null;
    // With no cached history, a stream that kept the client's own copy is left alone
    if (view) this.pushLocalThreadSnapshot(threadId, view, !this.readProjectionCache(threadId));
  }

  /**
   * Wakes the chat's VM, sends it the held messages in order (as the client sent them, with VM
   * project ids and staged uploads replayed), then hands the chat's streams over to it. A message
   * held meanwhile joins the queue; a failed wake marks the held messages failed.
   */
  private async deliverHeldTurns(threadId: string): Promise<void> {
    const record = this.heldTurns.get(threadId);
    if (!record || this.heldTurnRunners.has(threadId)) return;
    this.heldTurnRunners.add(threadId);
    let sb: HubSandboxRecord;
    let bridge: HubVmBridge;
    try {
      // The record may still say running while a sleep finishes
      await this.inFlightSleeps.get(record.sandboxId)?.catch(() => {});
      sb = await this.wakeHubSandbox(record.sandboxId);
      bridge = await this.ensureBridgeOpen(sb);
      await this.settingsReplayDone(sb.sandboxId);
    } catch (err) {
      this.heldTurnRunners.delete(threadId);
      // A stopped Hub closed the bridge itself: the messages stay queued for the next start
      if (!this.stopped) this.failHeldTurns(threadId, err);
      return;
    }
    for (;;) {
      if (this.stopped) break;
      const current = this.heldTurns.get(threadId);
      // Closed meanwhile (archive, delete, VM gone): nothing more to send
      if (!current) break;
      const next = current.turns.find((t) => t.status === "queued");
      if (!next) {
        // No await from here to the hand-off, so a message held now is never left behind
        this.forgetHeldTurns(threadId);
        break;
      }
      this.heldTurnInFlight.set(threadId, next.runId);
      let outcome: HeldSendOutcome;
      try {
        outcome = await this.sendHeldTurn(threadId, sb, bridge, next);
      } finally {
        this.heldTurnInFlight.delete(threadId);
      }
      if (outcome.ok) {
        bridge = outcome.bridge;
        // Sent: never sent again (also after a Hub restart); shown until the view moves to the VM
        this.markHeldTurnSent(threadId, next.runId);
        continue;
      }
      if (outcome.closed) break;
      // The VM did not take it: it and every message after it (held until this ends) fail, visibly;
      // the view stays the Hub's
      try {
        await this.failHeldDelivery(threadId, sb, next.runId, outcome.reason);
      } finally {
        this.heldTurnRunners.delete(threadId);
      }
      return;
    }
    this.heldTurnRunners.delete(threadId);
    // What was not sent stays queued on disk; `restoreHeldTurns` resumes it on the next start
    if (this.stopped) return;
    console.log(`[hub] chat ${threadId}: held messages sent to ${sb.sandboxId}; its streams move to the VM`);
    this.handOffLocalThreadSubs(threadId, sb);
  }

  /**
   * Sends one held message to the up VM. A transport failure (bridge down, dropped, timed out) is
   * retried with the same payload and `commandId` (T3 answers a `commandId` it already took from its
   * receipt, without running it again); a failure the VM sent is not. `closed`: the chat was closed
   * (archive, delete, VM gone) while it waited to retry, or the Hub stopped.
   */
  private async sendHeldTurn(threadId: string, sb: HubSandboxRecord, bridge: HubVmBridge, turn: HeldTurn): Promise<HeldSendOutcome> {
    // Replayed once: a staged upload is gone from the Hub after it reached the VM
    let payload: Record<string, unknown> | null = null;
    let lastError = "unknown error";
    for (let attempt = 0; ; attempt++) {
      try {
        if (!bridge.isOpen()) bridge = await this.ensureBridgeOpen(sb, this.wakeBridgeTimeoutMs);
        payload ??= await this.replayStagedAttachmentsInPayload(
          sb,
          bridge,
          rewriteSandboxProjectIds(turn.payload, sb, "to-vm") as Record<string, unknown>,
          { failLost: true },
        );
        const exit = await bridge.callUnary("orchestration.dispatchCommand", payload, 60_000);
        if (exit._tag === "Success") return { ok: true, bridge };
        if (!isHubTransportFailure(exit.cause)) {
          const reason = formatRpcFailure(exit.cause);
          console.warn(`[hub] held message for ${threadId} was refused by ${sb.sandboxId}: ${reason}`);
          return { ok: false, closed: false, reason: `The chat's VM refused it: ${reason}` };
        }
        lastError = formatRpcFailure(exit.cause);
      } catch (err) {
        // Not a transport failure: sending it again cannot bring the upload back
        if (err instanceof StagedAttachmentLostError) {
          console.warn(`[hub] held message for ${threadId} cannot be sent to ${sb.sandboxId}: ${err.message}`);
          return { ok: false, closed: false, reason: err.message };
        }
        lastError = redactForLog(err);
      }
      // `stop()` closed the bridge: a retry would open a new one, and giving up would fail the message
      if (this.stopped) return { ok: false, closed: true, reason: "" };
      if (attempt >= this.heldTurnSendRetries) {
        console.warn(`[hub] held message for ${threadId} could not be sent to ${sb.sandboxId} after ${attempt + 1} tries: ${lastError}`);
        return { ok: false, closed: false, reason: `The chat's VM could not be reached: ${lastError}` };
      }
      console.warn(`[hub] held message for ${threadId} could not be sent to ${sb.sandboxId} (${lastError}); retrying`);
      await Bun.sleep(this.heldTurnRetryMs * 2 ** attempt);
      if (this.stopped || !this.heldTurns.get(threadId)?.turns.some((t) => t.runId === turn.runId)) {
        return { ok: false, closed: true, reason: "" };
      }
    }
  }

  /**
   * The VM did not take a held message: it and the messages after it show as failed runs with the
   * reason (never sent later). The view stays the Hub's (the VM's latest copy, so what it took shows)
   * until the user's next message, which hands it over to the VM.
   */
  private async failHeldDelivery(threadId: string, sb: HubSandboxRecord, runId: string, reason: string): Promise<void> {
    await this.refreshProjectionCache(threadId, sb);
    const record = this.heldTurns.get(threadId);
    // Closed meanwhile: nothing to show
    if (!record) return;
    let after = false;
    const turns = record.turns.map((t) => {
      if (t.runId === runId) after = true;
      if (!after || t.status === "sent") return t;
      for (const id of this.stagedIdsIn(t.payload)) this.dropStagedAttachment(id);
      return { ...t, status: "failed" as const };
    });
    const failed: HubHeldTurnsRecord = { ...record, turns, error: reason, failedDelivery: true };
    this.heldTurns.set(threadId, failed);
    this.persistHeldTurns(failed);
    const count = turns.filter((t) => t.status === "failed").length;
    console.warn(`[hub] chat ${threadId}: ${count} held message(s) failed, ${sb.sandboxId} did not take them: ${reason}`);
    this.pushHeldTurnsView(threadId);
    this.broadcastServedRow(threadId);
  }

  /** Replaces a chat's cached projection with its up VM's current one; kept as it was if the VM cannot answer. */
  private async refreshProjectionCache(threadId: string, sb: HubSandboxRecord): Promise<void> {
    const bridge = this.bridges.get(sb.sandboxId);
    if (!bridge?.isOpen()) return;
    const exit = await bridge.callUnary("orchestration.getThreadProjection", { threadId }, 5_000);
    if (exit._tag !== "Success" || !exit.value || typeof exit.value !== "object") return;
    this.storeProjectionCache(threadId, rewriteSandboxProjectIds(exit.value, sb, "to-hub") as Record<string, unknown>);
  }

  /** The wake failed: the held messages show as failed runs (never sent later), with the reason. */
  private failHeldTurns(threadId: string, err: unknown): void {
    const record = this.heldTurns.get(threadId);
    if (!record) return;
    const reason = err instanceof HubWakeFailedError || err instanceof HubWakeCooldownError ? err.message : redactForLog(err);
    for (const turn of record.turns) {
      if (turn.status === "queued") for (const id of this.stagedIdsIn(turn.payload)) this.dropStagedAttachment(id);
    }
    const failed: HubHeldTurnsRecord = {
      ...record,
      error: reason,
      turns: record.turns.map((t) => (t.status === "queued" ? { ...t, status: "failed" as const } : t)),
    };
    this.heldTurns.set(threadId, failed);
    this.persistHeldTurns(failed);
    console.warn(`[hub] chat ${threadId}: held messages failed, its VM could not wake: ${reason}`);
    this.pushHeldTurnsView(threadId);
    this.broadcastServedRow(threadId);
  }

  /**
   * A queued-run command (edit, remove, "Send now", reorder, resume, promote) on a chat whose
   * messages the Hub holds: applied to the held messages, answered at once.
   */
  private applyHeldQueueCommand(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    cmdType: string,
    payload: Record<string, unknown>,
    threadId: string,
  ): void {
    const record = this.heldTurns.get(threadId)!;
    const fail = (message: string) => this.sendTypedFailure(ws, reqId, "orchestration.dispatchCommand", payload, message);
    if (cmdType === "queue.resume") {
      // Held messages are sent as soon as the VM is up; nothing holds the queue
      sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
      return;
    }
    if (cmdType === "queued-message.promote-to-steer") {
      fail("This chat's VM is still waking, so no turn is running to steer. Queued messages are sent in order once it is up.");
      return;
    }
    const runId = typeof payload.runId === "string" ? payload.runId : "";
    const turn = record.turns.find((t) => t.runId === runId);
    if (!turn || turn.status !== "queued") {
      fail(
        !turn || turn.status === "sent"
          ? "This queued message is no longer queued."
          : record.failedDelivery
            ? "This message was not sent: its chat's VM did not take it. Send it again."
            : "This message was not sent: its chat's VM could not wake. Send it again.",
      );
      return;
    }
    if (this.heldTurnInFlight.get(threadId) === runId) {
      fail("This queued message is already being sent to the chat's VM.");
      return;
    }
    const others = record.turns.filter((t) => t.runId !== runId);
    let turns = record.turns;
    if (cmdType === "queued-run.cancel") {
      for (const id of this.stagedIdsIn(turn.payload)) this.dropStagedAttachment(id);
      turns = others;
    } else if (cmdType === "queued-run.edit") {
      if (typeof payload.text !== "string") {
        fail("A queued message edit needs its text.");
        return;
      }
      const edited: Record<string, unknown> = { ...turn.payload, text: payload.text };
      if (Array.isArray(payload.attachments)) edited.attachments = payload.attachments;
      if (payload.context !== undefined) edited.context = payload.context;
      if (payload.modelSelection && typeof payload.modelSelection === "object") edited.modelSelection = payload.modelSelection;
      const kept = new Set(this.stagedIdsIn(edited));
      for (const id of this.stagedIdsIn(turn.payload)) if (!kept.has(id)) this.dropStagedAttachment(id);
      this.pinStagedAttachments(edited);
      turns = record.turns.map((t) => (t.runId === runId ? { ...t, payload: edited } : t));
    } else if (cmdType === "queued-run.start") {
      // "Send now": the first queued message is already next; another moves to the front
      const first = others.findIndex((t) => t.status === "queued" && t.runId !== this.heldTurnInFlight.get(threadId));
      turns = first < 0 ? [...others, turn] : [...others.slice(0, first), turn, ...others.slice(first)];
    } else if (cmdType === "queued-run.reorder") {
      const before = payload.beforeRunId;
      if (before === null || before === undefined) {
        turns = [...others, turn];
      } else {
        const at = others.findIndex((t) => t.runId === before && t.status === "queued" && t.runId !== this.heldTurnInFlight.get(threadId));
        if (at < 0) {
          fail("The queued message to move this one before is no longer queued.");
          return;
        }
        turns = [...others.slice(0, at), turn, ...others.slice(at)];
      }
    } else {
      fail(`${cmdType} cannot be applied while this chat's VM wakes.`);
      return;
    }
    const next = { ...record, turns };
    this.heldTurns.set(threadId, next);
    this.persistHeldTurns(next);
    sendRpcExitSuccess(ws, reqId, { sequence: this.state.nextHubSequence() });
    this.pushHeldTurnsView(threadId);
  }

  /**
   * A held message reached the VM: never sent again, and shown as sent until the chat's view moves to
   * the VM (its upload, if still staged, stays until the sweep).
   */
  private markHeldTurnSent(threadId: string, runId: string): void {
    const record = this.heldTurns.get(threadId);
    if (!record) return;
    const turn = record.turns.find((t) => t.runId === runId);
    for (const id of turn ? this.stagedIdsIn(turn.payload) : []) this.pinnedStagedAttachments.delete(id);
    const next = { ...record, turns: record.turns.map((t) => (t.runId === runId ? { ...t, status: "sent" as const } : t)) };
    this.heldTurns.set(threadId, next);
    this.persistHeldTurns(next);
  }

  /** True while the Hub answers the chat's view: its held messages are on their way, or failed to reach its up VM. */
  private showsHeldView(threadId: string): boolean {
    return this.heldTurnRunners.has(threadId) || this.heldTurns.get(threadId)?.failedDelivery === true;
  }

  /**
   * A queued-run command the Hub applies to the chat's held messages: any while they are being sent;
   * after a failed delivery (the VM is up), only one about a held message (others are the VM's).
   */
  private appliesToHeldTurns(cmdType: string, payload: Record<string, unknown>, threadId: string): boolean {
    const record = this.heldTurns.get(threadId);
    if (!record) return false;
    if (!record.failedDelivery) return true;
    if (cmdType === "queue.resume") return false;
    const runIds = [payload.runId, payload.queuedRunId, payload.beforeRunId];
    return record.turns.some((t) => runIds.includes(t.runId));
  }

  /** After the user's message cleared a failed delivery: the chat's open views follow its VM again. */
  private leaveHeldView(threadId: string): void {
    if (this.showsHeldView(threadId)) return;
    const sb = this.sandboxOfThread(threadId);
    if (!sb) return;
    if (sb.phase === "running" && !this.inFlightSleeps.has(sb.sandboxId)) this.handOffLocalThreadSubs(threadId, sb);
    else this.pushHeldTurnsView(threadId);
  }

  /** Archive or delete while the VM wakes: the held messages are dropped, never sent. */
  private dropHeldTurns(threadId: string, command: string): void {
    const record = this.heldTurns.get(threadId);
    if (!record) return;
    for (const turn of record.turns) for (const id of this.stagedIdsIn(turn.payload)) this.dropStagedAttachment(id);
    this.forgetHeldTurns(threadId);
    console.log(`[hub] chat ${threadId} closed (${command}); dropped ${record.turns.length} held message(s)`);
  }

  private forgetHeldTurns(threadId: string): void {
    this.heldTurns.delete(threadId);
    if (!this.state.getHub()?.heldTurns?.[threadId]) return;
    this.state.updateHub((h) => {
      const { [threadId]: _gone, ...rest } = h.heldTurns ?? {};
      if (Object.keys(rest).length > 0) h.heldTurns = rest;
      else delete h.heldTurns;
    });
    this.pruneStagedCopies();
  }

  private persistHeldTurns(record: HubHeldTurnsRecord): void {
    this.state.updateHub((h) => {
      h.heldTurns = { ...(h.heldTurns ?? {}), [record.threadId]: record };
    });
    this.pruneStagedCopies();
  }

  /** After a Hub restart: failed messages stay shown, queued ones resume their VM's wake and delivery (sent ones are not sent again). */
  private restoreHeldTurns(): void {
    for (const record of Object.values(this.state.getHub()?.heldTurns ?? {})) {
      if (this.threadToSandbox.get(record.threadId) !== record.sandboxId || !this.state.getHubSandbox(record.sandboxId)) {
        this.forgetHeldTurns(record.threadId);
        continue;
      }
      if (record.turns.every((t) => t.status === "sent")) {
        // Every message reached the VM before the restart: the VM's view has them
        this.forgetHeldTurns(record.threadId);
        continue;
      }
      this.heldTurns.set(record.threadId, record);
      // A failed delivery stays shown failed (never sent again) until the user's next message
      const queued = record.failedDelivery ? 0 : record.turns.filter((t) => t.status === "queued").length;
      if (queued > 0) {
        console.log(`[hub] resuming the delivery of ${queued} queued message(s) to chat ${record.threadId}, interrupted by a Hub restart`);
        void this.deliverHeldTurns(record.threadId);
      }
    }
  }

  // ── Settled chats whose VM is parked ───────────────────────────────────────────────────────────

  /** Whether the Hub's current T3 settings enable thread groups. */
  private threadGroupsEnabled(): boolean {
    const settings = this.buildHubServerConfig().settings;
    return Boolean(settings && typeof settings === "object" && (settings as Record<string, unknown>).threadGroupsEnabled === true);
  }

  /** True when a VM whose chats are all settled is parked instead of deleted. */
  private parksSettledChats(): boolean {
    return this.config.boat.settleAction === "park" && this.config.boat.deleteWhen === "archived-or-settled";
  }

  /** The parked sandbox a thread belongs to, unless it is waking (then it is treated as a sleeping chat). */
  private parkedSandboxForThread(threadId: string): HubSandboxRecord | undefined {
    const sbId = this.threadToSandbox.get(threadId);
    const sb = sbId ? this.state.getHubSandbox(sbId) : undefined;
    if (!sb || sb.phase !== "sleeping" || !sb.parkedAt || this.inFlightWakes.has(sb.sandboxId)) return undefined;
    return sb;
  }

  /** A read-only settled chat whose parked VM expired. */
  private expiredThread(threadId: string): HubExpiredThreadRecord | undefined {
    return this.state.getHub()?.expiredThreads?.[threadId];
  }

  /** The VM's chats still in the active list (not archived, deleted or a subagent), besides `except`. */
  private openTopLevelThreads(sb: HubSandboxRecord, except?: string): string[] {
    return sb.threadIds.filter((tid) => tid !== except && isOpenTopLevelRow(this.threadShells.get(tid)));
  }

  /** Every non-deleted thread the Hub knows for a project, including launch placeholders still booting. */
  private activeThreadIdsForProject(projectKey: string, hubProjectId: string): string[] {
    const ids = new Set<string>();
    for (const [threadId, shell] of this.threadShells) {
      if (shell.projectId === hubProjectId && shell.deletedAt == null) ids.add(threadId);
    }
    for (const pending of this.pendingThreads.values()) {
      if (pending.record.projectKey === projectKey) ids.add(pending.record.threadId);
    }
    return Array.from(ids);
  }

  /** True when `cwd` is the worktree of a chat whose VM is parked or asleep (not waking), or a read-only chat. */
  private isAsleepWorkspace(cwd: string): boolean {
    const inside = (wt: unknown) => typeof wt === "string" && wt !== "" && (cwd === wt || cwd.startsWith(`${wt}/`));
    for (const [wt, sbId] of this.worktreeToSandbox) {
      const sb = this.state.getHubSandbox(sbId);
      if (!inside(wt) || !sb || this.inFlightWakes.has(sbId)) continue;
      if (sb.phase === "sleeping" || this.inFlightSleeps.has(sbId)) return true;
    }
    for (const threadId of Object.keys(this.state.getHub()?.expiredThreads ?? {})) {
      if (inside(this.threadShells.get(threadId)?.worktreePath)) return true;
    }
    return false;
  }

  /** The Hub's view of a parked or read-only chat: its cached history (or row) with a status row. */
  private parkedThreadView(threadId: string): Record<string, unknown> | null {
    const expired = this.expiredThread(threadId);
    if (!expired) {
      const sbId = this.threadToSandbox.get(threadId);
      return sbId ? this.sleepingThreadView(threadId, sbId) : null;
    }
    const cached = this.readProjectionCache(threadId);
    const shell = this.threadShells.get(threadId);
    let base = cached ?? (shell ? projectionFromShell(shell) : null);
    if (base && wasStoppedMidRun(shell)) base = withStoppedRunProjection(base);
    else if (base) base = stripStoppedVmTasksFromProjection(base);
    return base ? withStatusNotice(base, threadId, { outcome: "updated", summary: expiredNoticeFor(expired, this.parkedTtlMs) }) : null;
  }

  /**
   * A thread-scoped read of a parked or read-only chat, answered by the Hub without waking its VM:
   * the thread from its cache (or row), the family from its row, anything else as a VM that cannot
   * serve right now (the RPC's typed error when it has one, else a defect).
   */
  private serveParkedThreadRpc(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    threadId: string,
    vmDetail: string = PARKED_RPC_DETAIL,
  ): void {
    const expired = this.expiredThread(threadId);
    const detail = expired ? expiredNoticeFor(expired, this.parkedTtlMs) : vmDetail;
    if (tag === "orchestration.subscribeThread" || tag === "orchestration.getThreadProjection") {
      // No copy of the history: a client holding its own keeps it (only `synchronized`)
      const afterSequence = (payload as { afterSequence?: unknown } | null)?.afterSequence;
      const clientHasCopy = typeof afterSequence === "number" && afterSequence > 0;
      const view =
        this.readProjectionCache(threadId) || !clientHasCopy || tag === "orchestration.getThreadProjection"
          ? this.parkedThreadView(threadId)
          : null;
      this.serveLocalThread(ws, reqId, tag, payload, view);
      return;
    }
    if (tag === "orchestration.getThreadFamily") {
      const shell = this.threadShells.get(threadId);
      if (shell) {
        sendRpcExitSuccess(ws, reqId, { snapshotSequence: this.state.ensureHub().sequence, threads: [this.servedShellRow(threadId, shell)] });
        return;
      }
    }
    this.sendTypedFailure(ws, reqId, tag, payload, detail);
  }

  /**
   * Commands for a parked or read-only chat that the Hub answers without waking its VM. Returns false
   * for the rest, which wake the VM (`resolveSandboxForThread`) and go to it.
   */
  private async handleParkedThreadCommand(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    cmdType: string,
    payload: Record<string, unknown>,
    threadId: string,
  ): Promise<boolean> {
    const closes = cmdType === "thread.archive" || cmdType === "thread.delete";
    // Already settled; a visit, pin or tag is not worth waking a parked VM for, so it is dropped
    const noop = cmdType === "thread.settle" || cmdType === "thread.auto-settle" || BOOKKEEPING_COMMANDS.has(cmdType);
    const expired = this.expiredThread(threadId);
    if (expired) {
      if (closes) sendRpcExitSuccess(ws, reqId, { sequence: this.forgetExpiredThread(threadId, cmdType) });
      else if (noop) sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
      else this.sendTypedFailure(ws, reqId, "orchestration.dispatchCommand", payload, expiredNoticeFor(expired, this.parkedTtlMs));
      return true;
    }
    const sb = this.parkedSandboxForThread(threadId);
    if (!sb) return false;
    if (closes) {
      // Another chat on this VM stays in the list: the VM must apply the command itself
      if (this.openTopLevelThreads(sb, threadId).length > 0) return false;
      console.log(`[hub] chat ${threadId} closed (${cmdType}) while parked; deleting ${sb.sandboxId} without waking it`);
      await this.destroyHubSandbox(sb.sandboxId, cmdType === "thread.archive" ? "chat-archived-while-parked" : "chat-deleted-while-parked");
      sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
      return true;
    }
    if (noop) {
      sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
      return true;
    }
    return false;
  }

  // ── Archive and settle while a chat's VM sleeps ──────────────────────────────────────────────

  /**
   * Archive or settle of a chat whose VM is asleep (idle or parked): applied to the Hub's row and
   * answered at once, queued on the sandbox record for the VM's next wake (`deliverQueuedCommands`),
   * then the close policy runs as the watchdog's `all-archived` would, without waking the VM.
   * False (the command wakes the VM as before) when the VM is not asleep or T3 might refuse it.
   */
  private async recordCommandWhileAsleep(
    ws: RpcFrameTarget,
    reqId: string | number,
    cmdType: string,
    payload: Record<string, unknown>,
    threadId: string,
  ): Promise<boolean> {
    const recorded = await this.recordThreadCommandWhileAsleep(cmdType, payload, threadId, (sequence) =>
      sendRpcExitSuccess(ws, reqId, { sequence }),
    );
    if (recorded.status !== "recorded") return false;
    if (recorded.repeated) return true;
    // Answered already: a failing park or delete is logged, never sent as the command's failure
    await this.closeSleepingSandboxIfDone(recorded.sandboxId, `${cmdType} of ${threadId} while asleep`).catch((err) => {
      console.warn(`[hub] could not apply the close policy to ${recorded.sandboxId}: ${redactForLog(err)}`);
    });
    return true;
  }

  /**
   * The part of `recordCommandWhileAsleep` the T3 app and MCP `t3_thread_organize` share: records the
   * command for a chat whose VM is asleep, or says why not (not asleep, or T3 might refuse it; nothing
   * changed). `answer` gets the command's sequence once the Hub's row changed, before the chat's open
   * views are pushed. The close policy is left to the caller.
   */
  private async recordThreadCommandWhileAsleep(
    cmdType: string,
    payload: Record<string, unknown>,
    threadId: string,
    answer: (sequence: number) => void = () => {},
  ): Promise<HubAsleepRecordResult> {
    const asleep = () => this.parkedSandboxForThread(threadId) ?? this.idleSleepingSandboxForThread(threadId);
    let sb = asleep();
    if (!sb) return { status: "not-asleep" };
    const inFlightSleep = this.inFlightSleeps.get(sb.sandboxId);
    if (inFlightSleep) {
      // Still going to sleep: its last rows and cached history land first
      await inFlightSleep.catch(() => {});
      sb = asleep();
      if (!sb || this.inFlightSleeps.has(sb.sandboxId)) return { status: "not-asleep" };
    }
    if (cmdType === "thread.archive" && archivedWhileAsleep(sb, threadId)) {
      // The same archive sent again (a resent request): already recorded, never worth a wake
      const sequence = this.state.ensureHub().sequence;
      answer(sequence);
      return { status: "recorded", sandboxId: sb.sandboxId, sequence, repeated: true };
    }
    if (this.heldTurns.has(threadId)) return { status: "refused", sandboxId: sb.sandboxId, reason: "a message to the chat waits for its VM" };
    const row = this.threadShells.get(threadId);
    const refusal = asleepRecordRefusal(row, payload, { threadGroupsEnabled: this.threadGroupsEnabled() });
    if (refusal !== null) return { status: "refused", sandboxId: sb.sandboxId, reason: refusal };

    const now = new Date().toISOString();
    // A settle carries the time the user settled, not the time its VM wakes
    const queuedPayload = cmdType === "thread.settle" && typeof payload.settledAt !== "string" ? { ...payload, settledAt: now } : payload;
    const applied = applyThreadCommandToRow(row!, queuedPayload, now);
    // Visits and pins it kept for the wake go first, so the VM gets every command in the order sent
    const kept = this.heldBookkeeping.get(threadId) ?? [];
    this.heldBookkeeping.delete(threadId);
    const entries: HubQueuedCommand[] = [...kept, queuedPayload].map((p) => ({ threadId, payload: p, queuedAt: now }));
    const updated = this.state.updateHubSandbox(sb.sandboxId, (s) => {
      s.queuedCommands = [...(s.queuedCommands ?? []), ...entries];
    });
    if (applied.location === "archive") {
      this.deleteThreadShell(threadId);
      this.discardReadCache(threadId);
    } else {
      this.setThreadShell(threadId, applied.row);
    }
    this.patchCachedProjectionThread(threadId, queuedPayload, now);
    if (applied.location === "archive") {
      // What T3 sends for an archived chat (it leaves the active list), then the archive-list row older servers sent
      this.broadcastShellItem({ kind: "thread.removed", sequence: this.state.nextHubSequence(), location: "active", threadId });
    }
    const sequence = this.state.nextHubSequence();
    this.broadcastShellItem({ kind: "thread.updated", sequence, location: applied.location, thread: this.servedShellRow(threadId, applied.row) });
    answer(sequence);
    const count = updated?.queuedCommands?.length ?? entries.length;
    const verb = cmdType === "thread.archive" ? "archived" : cmdType === "thread.group.set" ? ((payload.group ?? null) === null ? "ungrouped" : "grouped") : "settled";
    console.log(`[hub] chat ${threadId} ${verb} while ${sb.sandboxId} sleeps: recorded without waking (${count} command${count === 1 ? "" : "s"} queued)`);
    if (applied.location === "active" && this.hasLocalThreadViewers(threadId)) {
      const view = this.sleepingThreadView(threadId, sb.sandboxId);
      if (view) this.pushLocalThreadSnapshot(threadId, view, !this.readProjectionCache(threadId));
    }
    return { status: "recorded", sandboxId: sb.sandboxId, sequence, repeated: false };
  }

  /** The chat's cached history (served while its VM sleeps) shows the recorded command too. */
  private patchCachedProjectionThread(threadId: string, payload: Record<string, unknown>, now: string): void {
    const cached = this.readProjectionCache(threadId);
    const thread = cached?.thread;
    if (!cached || !thread || typeof thread !== "object") return;
    const applied = applyThreadCommandToRow(thread as Record<string, unknown>, payload, now);
    this.storeProjectionCache(threadId, { ...cached, thread: applied.row });
  }

  /** The row the VM reports, with the commands still queued for its chat applied (null: archived). */
  private withQueuedCommands(sandboxId: string, threadId: string, row: Record<string, unknown>): Record<string, unknown> | null {
    const queued = (this.state.getHubSandbox(sandboxId)?.queuedCommands ?? []).filter((c) => c.threadId === threadId);
    return queued.length > 0 ? overlayQueuedCommands(row, queued) : row;
  }

  /**
   * After a command recorded while the VM sleeps: when every chat on it is done, what the watchdog's
   * `all-archived` would do, without a wake. Settled-but-kept chats park it (`settleAction: park`);
   * `archiveAction: stop` leaves it asleep; otherwise it is deleted after `boat.archiveGraceSecs`
   * (an unarchive in between wakes it and keeps it), and its queued commands go with it.
   */
  private async closeSleepingSandboxIfDone(sandboxId: string, trigger: string): Promise<void> {
    const policy = this.sleepingClosePolicy(sandboxId);
    if (policy.action === "unavailable" || policy.action === "keep") return;
    if (policy.action === "park") {
      if (!this.state.getHubSandbox(sandboxId)?.parkedAt) await this.parkHubSandbox(sandboxId, { trigger });
      return;
    }
    if (policy.action === "stop") {
      console.log(`[hub] every chat on ${sandboxId} is closed while it sleeps; it stays stopped (archiveAction: stop)`);
      return;
    }
    if (this.asleepDeleteTimers.has(sandboxId)) return;
    const graceSecs = Math.max(0, this.config.boat.archiveGraceSecs);
    console.log(`[hub] every chat on ${sandboxId} is closed while it sleeps; deleting it in ${graceSecs}s without waking it`);
    const timer = setTimeout(() => {
      this.asleepDeleteTimers.delete(sandboxId);
      void this.deleteClosedSleepingSandbox(sandboxId).catch((err) => {
        console.warn(`[hub] could not delete closed sleeping sandbox ${sandboxId}: ${redactForLog(err)}`);
      });
    }, graceSecs * 1000);
    (timer as { unref?: () => void }).unref?.();
    this.asleepDeleteTimers.set(sandboxId, timer);
  }

  /** The grace is over: deleted only if it still sleeps and every chat on it is still done. */
  private async deleteClosedSleepingSandbox(sandboxId: string): Promise<void> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || this.sleepingClosePolicy(sandboxId).action !== "delete") return;
    const dropped = sb.queuedCommands?.length ?? 0;
    console.log(`[hub] deleting closed sleeping sandbox ${sandboxId} (${sb.project}) without waking it; ${dropped} queued command(s) dropped`);
    await this.destroyHubSandbox(sandboxId, "chat-closed-while-asleep");
  }

  /**
   * What the close policy does now with a sleeping VM whose chat was closed, as the watchdog's
   * `all-archived` would: nothing while it is not asleep (waking, being deleted) or a chat on it is
   * still open or running; else park it when its open chats are settled and kept (`settleAction:
   * park`), keep it stopped (`archiveAction: stop`), or delete it.
   */
  private sleepingClosePolicy(sandboxId: string): HubSleepingClosePolicy {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || sb.phase !== "sleeping" || this.inFlightWakes.has(sandboxId) || this.destroyingSandboxes.has(sandboxId)) return { action: "unavailable" };
    const rows = sb.threadIds.map((tid) => this.threadShells.get(tid)).filter((row): row is Record<string, unknown> => !!row);
    const blocker = vmCloseBlocker(rows, { settledIsClosed: this.config.boat.deleteWhen === "archived-or-settled" });
    if (blocker) return { action: "keep", blocker };
    if (this.parksSettledChats() && this.openTopLevelThreads(sb).length > 0) return { action: "park" };
    return { action: this.config.boat.archiveAction === "stop" ? "stop" : "delete" };
  }

  private clearAsleepDelete(sandboxId: string): void {
    const timer = this.asleepDeleteTimers.get(sandboxId);
    if (timer) clearTimeout(timer);
    this.asleepDeleteTimers.delete(sandboxId);
  }

  /**
   * Sends the commands recorded while the VM slept, oldest first, each removed once sent. A transport
   * failure (bridge down, timed out) is retried with the same `commandId` (T3 answers a command it
   * already took from its receipt); the rest stay queued if it never gets through. A command the VM
   * refuses is dropped and logged, and the VM's own rows then replace what the Hub recorded.
   */
  private deliverQueuedCommands(sandboxId: string): Promise<void> {
    const running = this.queuedDeliveries.get(sandboxId);
    if (running) return running;
    if (!this.state.getHubSandbox(sandboxId)?.queuedCommands?.length) return Promise.resolve();
    const promise = this.doDeliverQueuedCommands(sandboxId).finally(() => this.queuedDeliveries.delete(sandboxId));
    this.queuedDeliveries.set(sandboxId, promise);
    return promise;
  }

  private async doDeliverQueuedCommands(sandboxId: string): Promise<void> {
    let delivered = 0;
    let refused = 0;
    for (;;) {
      const sb = this.state.getHubSandbox(sandboxId);
      const next = sb?.queuedCommands?.[0];
      if (!sb || !next) break;
      let outcome: "sent" | "refused" | "unreachable" = "unreachable";
      let lastError = "unknown error";
      for (let attempt = 0; attempt <= this.heldTurnSendRetries; attempt++) {
        if (attempt > 0) await Bun.sleep(this.heldTurnRetryMs * 2 ** (attempt - 1));
        try {
          const bridge = await this.ensureBridgeOpen(sb, this.wakeBridgeTimeoutMs);
          const exit = await bridge.callUnary(
            "orchestration.dispatchCommand",
            rewriteSandboxProjectIds(next.payload, sb, "to-vm"),
            60_000,
          );
          if (exit._tag === "Success") {
            outcome = "sent";
            break;
          }
          lastError = formatRpcFailure(exit.cause);
          if (!isHubTransportFailure(exit.cause)) {
            outcome = "refused";
            break;
          }
        } catch (err) {
          lastError = redactForLog(err);
        }
      }
      if (outcome === "unreachable") {
        console.warn(
          `[hub] could not send ${sb.queuedCommands!.length} queued command(s) to ${sandboxId} (${lastError}); they stay queued for its next wake`,
        );
        break;
      }
      if (outcome === "refused") {
        refused++;
        console.warn(`[hub] queued ${String(next.payload.type)} for ${next.threadId} was refused by ${sandboxId}: ${lastError}`);
      } else {
        delivered++;
      }
      this.state.updateHubSandbox(sandboxId, (s) => {
        const rest = (s.queuedCommands ?? []).slice(1);
        if (rest.length > 0) s.queuedCommands = rest;
        else delete s.queuedCommands;
      });
    }
    if (delivered + refused > 0) {
      console.log(`[hub] delivered ${delivered} queued command(s) to ${sandboxId}${refused > 0 ? `, ${refused} refused` : ""}`);
    }
    if (refused > 0) {
      // The VM did not apply what the Hub recorded: its own rows win again
      const bridge = this.bridges.get(sandboxId);
      const rows = bridge?.isOpen() ? await bridge.readShellThreads(this.parkCheckTimeoutMs) : null;
      if (rows) this.handleVmShellItems(sandboxId, [{ kind: "snapshot", snapshot: { threads: rows } }]);
    }
  }

  /**
   * After a restart: a running VM gets what is still queued for it; a sleeping one runs the close
   * policy again (its grace timer did not survive).
   */
  private restoreQueuedCommands(): void {
    for (const sb of this.state.listHubSandboxes()) {
      const count = sb.queuedCommands?.length ?? 0;
      if (count === 0) continue;
      if (sb.phase === "running") {
        console.log(`[hub] resuming the delivery of ${count} queued command(s) to ${sb.sandboxId}, interrupted by a Hub restart`);
        void this.deliverQueuedCommands(sb.sandboxId);
      } else if (sb.phase === "sleeping") {
        void this.closeSleepingSandboxIfDone(sb.sandboxId, "Hub restart with commands queued while asleep").catch((err) => {
          console.warn(`[hub] could not apply the close policy to ${sb.sandboxId}: ${redactForLog(err)}`);
        });
      }
    }
  }

  /**
   * True when a chat (not booting) has no VM record to apply a command: bound to a record that no
   * longer exists, or not bound at all. A VM being destroyed still counts as there (it removes the chat).
   */
  private threadSandboxIsGone(threadId: string): boolean {
    if (this.inFlightSpawns.has(threadId) || this.pendingThreads.has(threadId) || this.expiredThread(threadId)) return false;
    const sandboxId = this.threadToSandbox.get(threadId);
    if (!sandboxId) return true;
    return !this.destroyingSandboxes.has(sandboxId) && !this.state.getHubSandbox(sandboxId);
  }

  /** Archive or delete of a chat whose VM record is gone: its row, streams and cached copy go. */
  private forgetOrphanThread(threadId: string, command: string): number {
    this.threadToSandbox.delete(threadId);
    this.heldBookkeeping.delete(threadId);
    this.forgetHeldTurns(threadId);
    this.recordedReads.delete(threadId);
    this.deleteThreadShell(threadId);
    this.dropLocalThreadSubs(threadId);
    this.dropProjectionCache(threadId);
    const sequence = this.state.nextHubSequence();
    this.broadcastShellItem({ kind: "thread.removed", sequence, location: "active", threadId });
    console.log(`[hub] chat ${threadId} closed (${command}) with no VM left to apply it`);
    return sequence;
  }

  /**
   * The bridge a close goes through, waited on for `closeBridgeTimeoutMs` only; null when the VM
   * cannot be reached (its bridge does not open), never for a VM that answers, even with a failure.
   */
  private async bridgeForClose(sb: HubSandboxRecord): Promise<HubVmBridge | null> {
    try {
      return await this.ensureBridgeOpen(sb, this.closeBridgeTimeoutMs);
    } catch (err) {
      console.warn(`[hub] could not reach ${sb.sandboxId} to close a chat: ${redactForLog(err)}`);
      return null;
    }
  }

  /**
   * Archive or delete of a chat whose VM cannot be reached. With no other open chat on it, the Hub
   * deletes the VM (like a parked chat's close) and the chat goes with it; otherwise the close fails.
   */
  private async closeUnreachableThread(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    cmdType: string,
    payload: Record<string, unknown>,
    threadId: string,
    sb: HubSandboxRecord,
  ): Promise<void> {
    const others = this.openTopLevelThreads(this.state.getHubSandbox(sb.sandboxId) ?? sb, threadId);
    if (others.length > 0) {
      this.sendTypedFailure(
        ws,
        reqId,
        "orchestration.dispatchCommand",
        payload,
        `This chat's VM cannot be reached, and other chats still run on it. Try again in a moment.`,
      );
      return;
    }
    console.log(`[hub] chat ${threadId} closed (${cmdType}) while ${sb.sandboxId} cannot be reached; deleting the VM`);
    await this.destroyHubSandbox(
      sb.sandboxId,
      cmdType === "thread.archive" ? "chat-archived-while-unreachable" : "chat-deleted-while-unreachable",
      { pull: false },
    );
    sendRpcExitSuccess(ws, reqId, { sequence: this.state.ensureHub().sequence });
  }

  /** Archive or delete of a read-only chat: it leaves the sidebar and the Hub forgets its copy. */
  private forgetExpiredThread(threadId: string, command: string): number {
    this.state.updateHub((h) => {
      const { [threadId]: _gone, ...rest } = h.expiredThreads ?? {};
      if (Object.keys(rest).length > 0) h.expiredThreads = rest;
      else delete h.expiredThreads;
    });
    this.deleteThreadShell(threadId);
    this.dropLocalThreadSubs(threadId);
    this.recordedReads.delete(threadId);
    this.dropProjectionCache(threadId);
    const sequence = this.state.nextHubSequence();
    this.broadcastShellItem({ kind: "thread.removed", sequence, location: "active", threadId });
    console.log(`[hub] read-only chat ${threadId} closed (${command})`);
    return sequence;
  }

  /**
   * Parks a VM whose chats are all settled: stopped like an idle sleep (history cached, Klav and LLM
   * credentials released), recorded with `parkedAt`, and no longer counted toward the limit. A VM
   * already asleep is only marked. Refused (the VM is left as it is) while any chat on it is live or
   * an open top-level chat is not settled (see `parkRefusal`). True when the VM ends parked.
   */
  async parkHubSandbox(sandboxId: string, request: HubParkRequest): Promise<boolean> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || this.destroyingSandboxes.has(sandboxId) || this.inFlightWakes.has(sandboxId)) return false;
    const inFlightSleep = this.inFlightSleeps.get(sandboxId);
    if (inFlightSleep) {
      await inFlightSleep.catch(() => {});
      return this.parkHubSandbox(sandboxId, request);
    }
    if (sb.phase === "sleeping") {
      if (!sb.parkedAt) {
        // Asleep: only the rows the Hub kept can tell whether its chats are settled
        const refusal = this.parkRefusal(sb, request, null);
        if (refusal) {
          console.log(`[hub] not parking ${sandboxId}: ${refusal} — trigger: ${request.trigger}`);
          return false;
        }
        this.state.updateHubSandbox(sandboxId, (s) => {
          s.parkedAt = new Date().toISOString();
          s.sleepReason = parkSleepReason(request);
        });
        console.log(`[hub] parked sleeping sandbox ${sandboxId} (${sb.project}): its chats are settled — trigger: ${request.trigger}`);
        this.pushSleepingSandboxViews(sandboxId);
        await this.evictExcessParkedSandboxes(sandboxId);
      }
      return true;
    }
    if (sb.phase !== "running") return false;
    await this.sleepHubSandbox(sandboxId, { park: request });
    const after = this.state.getHubSandbox(sandboxId);
    if (after?.phase === "sleeping" && !!after.parkedAt) {
      await this.evictExcessParkedSandboxes(sandboxId);
      return true;
    }
    return false;
  }

  /**
   * Why the VM must not be parked now, or null when it may. `fresh` is what the VM lists now
   * (delegated children included); without it the Hub's rows are used, except for an MCP settle of
   * a running VM, which is refused (unknown is never all clear). The settled chat of an MCP settle
   * must be one of the VM's top-level chats: settling a delegated chat never parks its parent's VM.
   */
  private parkRefusal(sb: HubSandboxRecord, request: HubParkRequest, fresh: Array<Record<string, unknown>> | null): string | null {
    if ((request.settledThreadId !== undefined || request.stoppedThreadId !== undefined) && !fresh && sb.phase === "running") {
      return "could not read its chats";
    }
    const rows =
      fresh ?? sb.threadIds.map((tid) => this.threadShells.get(tid)).filter((row): row is Record<string, unknown> => !!row);
    const blocker = parkBlocker(rows, { stoppedThreadId: request.stoppedThreadId });
    if (blocker) return `chat ${blocker.threadId} is ${blocker.reason}`;
    if (request.settledThreadId !== undefined) {
      const target = rows.find((row) => row.id === request.settledThreadId);
      if (!target) return `chat ${request.settledThreadId} is not one of its listed chats`;
      if (isChildThreadRow(target)) return `chat ${request.settledThreadId} is a delegated chat`;
    }
    if (request.stoppedThreadId !== undefined) {
      const target = rows.find((row) => row.id === request.stoppedThreadId);
      if (!target) return `chat ${request.stoppedThreadId} is not one of its listed chats`;
      if (isChildThreadRow(target)) return `chat ${request.stoppedThreadId} is a delegated chat`;
    }
    return null;
  }

  /** The VM's thread rows as it lists them now, or null when its bridge is not open or does not answer in time. */
  private async readVmThreadRows(sandboxId: string): Promise<Array<Record<string, unknown>> | null> {
    const bridge = this.bridges.get(sandboxId);
    if (!bridge?.isOpen()) return null;
    return bridge.readShellThreads(this.parkCheckTimeoutMs);
  }

  private async restoreSleepAfterBackfill(sandboxId: string, sleepState: HubSleepState): Promise<boolean> {
    const current = this.state.getHubSandbox(sandboxId);
    if (!current || this.destroyingSandboxes.has(sandboxId)) return false;
    if (current.phase === "running" && current.threadIds.some(id => {
      const row = this.threadShells.get(id);
      return row && isLiveThreadRow(row);
    })) return false;
    if (current.phase === "running" || (current.phase === "sleeping" && current.wakeFailure?.vmPaused === false)) {
      await this.inFlightWakes.get(sandboxId)?.catch(() => {});
      try {
        await this.sleepHubSandbox(sandboxId, { restoreSleepState: sleepState });
      } catch (err) {
        console.warn(`[hub] could not restore sleeping sandbox ${sandboxId} after usage backfill: ${redactForLog(err)}`);
        return false;
      }
    }
    const after = this.state.getHubSandbox(sandboxId);
    if (after?.phase !== "sleeping") return false;
    this.state.updateHubSandbox(sandboxId, (s) => {
      s.parkedAt = sleepState.parkedAt;
      s.sleepingSince = sleepState.sleepingSince;
      s.sleepReason = sleepState.sleepReason;
    });
    const restored = this.state.getHubSandbox(sandboxId);
    const ok =
      restored?.phase === "sleeping" &&
      restored.wakeFailure?.vmPaused !== false &&
      restored.parkedAt === sleepState.parkedAt &&
      restored.sleepingSince === sleepState.sleepingSince &&
      (restored.sleepReason ?? null) === sleepState.sleepReason;
    if (ok) {
      this.unparkedAt.delete(sandboxId);
      this.pushSleepingSandboxViews(sandboxId);
    }
    return ok;
  }

  /**
   * Only wake sleepers with missing or partial usage. Restore the prior sleep state.
   * Each temporary wake consumes a Hub capacity slot, so process them sequentially.
   */
  async backfillSleepingUsage(): Promise<HubUsageBackfillResult> {
    if (this.usageBackfillPromise) return this.usageBackfillPromise;
    const task = (async (): Promise<HubUsageBackfillResult> => {
      const targets = this.state.listHubSandboxes().filter(sb =>
        sb.phase === "sleeping" && (sb.usageCaptureFailed || this.usageStore.source(sb.sandboxId) !== "scan"),
      );
      const results: HubUsageBackfillResult["results"] = [];
      for (const target of targets) {
        const sandboxId = target.sandboxId;
        let harvested = false;
        let reparked = false;
        let error: string | null = null;
        let sleepState: HubSleepState | null = null;
        try {
          const current = this.state.getHubSandbox(sandboxId);
          if (!current || current.phase !== "sleeping" || this.vmHealthBusy(sandboxId)) {
            results.push({ sandboxId, harvested, reparked: true, error: null });
            continue;
          }
          sleepState = {
            parkedAt: current.parkedAt ?? null,
            sleepingSince: current.sleepingSince,
            sleepReason: current.sleepReason ?? null,
          };
          await this.wakeHubSandbox(sandboxId);
          const [usageOk] = await Promise.all([
            this.harvestHubSandboxUsage(sandboxId),
            this.harvestHubSandboxWrapped(sandboxId).catch(() => false),
          ]);
          harvested = usageOk;
          if (harvested) this.state.updateHubSandbox(sandboxId, s => { delete s.usageCaptureFailed; });
          const afterHarvest = this.state.getHubSandbox(sandboxId);
          if (afterHarvest && (afterHarvest.phase === "running" || afterHarvest.phase === "sleeping")) {
            reparked = await this.restoreSleepAfterBackfill(sandboxId, sleepState);
          }
          if (!harvested) error = "usage harvest did not complete";
          if (!reparked) error = error ? `${error}; VM was not returned to sleep` : "VM was not returned to sleep";
        } catch (err) {
          error = redactForLog(err);
          if (sleepState) {
            // Best effort: never leave a VM running only because the harvest or park step failed.
            reparked = await this.restoreSleepAfterBackfill(sandboxId, sleepState).catch(() => false);
            if (!reparked) error = `${error}; VM was not returned to sleep`;
          }
        }
        results.push({ sandboxId, harvested, reparked, error });
      }
      const harvestedCount = results.filter((row) => row.harvested).length;
      const reparkedCount = results.filter((row) => row.reparked).length;
      const failed = results.filter((row) => row.error !== null).length;
      return { ok: failed === 0, total: results.length, harvested: harvestedCount, reparked: reparkedCount, failed, results };
    })();
    this.usageBackfillPromise = task;
    try {
      return await task;
    } finally {
      if (this.usageBackfillPromise === task) this.usageBackfillPromise = null;
    }
  }

  /** Parked sandboxes that are neither waking nor being destroyed. */
  private liveParkedSandboxes(): HubSandboxRecord[] {
    return this.state
      .listHubSandboxes()
      .filter(
        (sb) =>
          sb.phase === "sleeping" &&
          !!sb.parkedAt &&
          !this.inFlightWakes.has(sb.sandboxId) &&
          !this.destroyingSandboxes.has(sb.sandboxId),
      );
  }

  /**
   * Turns every parked VM stopped for `parkedTtlMs` into read-only chats, then enforces
   * `maxParkedSandboxes` (retiring oldest parked VMs first). Returns how many were retired.
   */
  async expireParkedSandboxes(now = Date.now()): Promise<number> {
    let expired = 0;
    const ttlHours = this.parkedTtlMs / HOUR_MS;
    for (const sb of this.liveParkedSandboxes()) {
      // Measure from the stop, which may be an idle sleep before the park
      const stoppedAt = Date.parse(sb.sleepingSince ?? sb.parkedAt!);
      if (!Number.isFinite(stoppedAt) || now - stoppedAt < this.parkedTtlMs) continue;
      await this.expireParkedSandbox(sb.sandboxId, "parked-ttl", { ttlHours });
      expired++;
    }
    expired += await this.evictExcessParkedSandboxes();
    return expired;
  }

  /**
   * Enforces `maxParkedSandboxes` by retiring the oldest parked VMs to read-only (deleting their
   * Boat sandboxes) until the count is within the cap. Returns how many were retired.
   */
  async evictExcessParkedSandboxes(keepSandboxId?: string): Promise<number> {
    const max = this.maxParkedSandboxes;
    if (!Number.isFinite(max) || max <= 0) return 0;
    const parked = this.liveParkedSandboxes();
    if (parked.length <= max) return 0;
    const ageKey = (sb: HubSandboxRecord): number => {
      const t = Date.parse(sb.sleepingSince ?? sb.parkedAt ?? sb.createdAt);
      return Number.isFinite(t) ? t : 0;
    };
    parked.sort((a, b) => {
      if (keepSandboxId) {
        if (a.sandboxId === keepSandboxId && b.sandboxId !== keepSandboxId) return 1;
        if (b.sandboxId === keepSandboxId && a.sandboxId !== keepSandboxId) return -1;
      }
      const diff = ageKey(a) - ageKey(b);
      return diff !== 0 ? diff : a.sandboxId.localeCompare(b.sandboxId);
    });
    const excess = parked.slice(0, parked.length - max);
    let evicted = 0;
    for (const sb of excess) {
      if (this.liveParkedSandboxes().length <= max) break;
      await this.expireParkedSandbox(sb.sandboxId, "parked-limit");
      evicted++;
    }
    return evicted;
  }

  /**
   * A parked VM whose retention ended (TTL, parked-VM cap, or Boat disk expiry): its open chats stay
   * in the sidebar with their cached history, read only and without a sandbox; the Boat sandbox is deleted.
   */
  async expireParkedSandbox(sandboxId: string, reason: string, opts: { ttlHours?: number } = {}): Promise<void> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || this.destroyingSandboxes.has(sandboxId)) return;
    this.destroyingSandboxes.add(sandboxId);
    try {
      this.recoverCachedUsage(sandboxId, sb.threadIds);
      const kept = new Set(this.openTopLevelThreads(sb));
      const expiredAt = new Date().toISOString();
      console.log(
        `[hub] parked sandbox ${sandboxId} expired (${reason}); ${kept.size} chat(s) stay read only, deleting the sandbox`,
      );
      this.lifecycle.providerSessions.forgetSandbox(sandboxId);
      this.terminals.onSandboxDestroyed(sandboxId);
      this.bridges.get(sandboxId)?.stop();
      this.bridges.delete(sandboxId);
      this.mcpGateway.onSandboxDestroyed(sandboxId);
      this.media.closeSandbox(sandboxId, MEDIA_GONE_CLOSE, "This chat's Boat VM no longer exists");
      this.invalidateSandboxNetworking(sandboxId);
      this.settingsReplays.delete(sandboxId);
      this.replayedSettings.delete(sandboxId);
      this.wakeStatus.delete(sandboxId);
      this.clearPauseRetry(sandboxId);
      this.parkCacheMisses.delete(sandboxId);
      this.unparkedAt.delete(sandboxId);

      // Recorded before the sandbox goes, so the rows are never dropped as orphans
      this.state.updateHub((h) => {
        const records = { ...(h.expiredThreads ?? {}) };
        for (const threadId of kept) {
          records[threadId] = {
            threadId,
            project: sb.project,
            hubProjectId: sb.hubProjectId,
            sandboxId,
            parkedAt: sb.parkedAt ?? null,
            expiredAt,
            reason,
            ...(opts.ttlHours !== undefined ? { ttlHours: opts.ttlHours } : {}),
          };
        }
        if (Object.keys(records).length > 0) h.expiredThreads = records;
      });
      this.state.removeHubSandbox(sandboxId);
      this.mcp.recordThreadsDestroyed([...sb.threadIds], `parked-expired-${reason}`);
      for (const threadId of sb.threadIds) {
        this.threadToSandbox.delete(threadId);
        this.heldBookkeeping.delete(threadId);
        this.forgetHeldTurns(threadId);
        this.recordedReads.delete(threadId);
        if (kept.has(threadId)) continue;
        this.deleteThreadShell(threadId);
        this.dropLocalThreadSubs(threadId);
        this.dropProjectionCache(threadId);
        this.broadcastShellItem({ kind: "thread.removed", sequence: this.state.nextHubSequence(), location: "active", threadId });
      }
      for (const wt of sb.worktreePaths) this.worktreeToSandbox.delete(wt);
      for (const [attachmentId, owner] of this.attachmentToSandbox) {
        if (owner === sandboxId) this.attachmentToSandbox.delete(attachmentId);
      }
      for (const threadId of kept) {
        const view = this.parkedThreadView(threadId);
        if (view) this.pushLocalThreadSnapshot(threadId, view, !this.readProjectionCache(threadId));
      }

      const klavAgent = sb.klavAgentName;
      if (klavAgent && this.klav) {
        await this.klav.revokeForSandbox(klavAgent).catch((err) => {
          console.warn(`[hub] Klav revoke failed for ${klavAgent}: ${redactForLog(err)}`);
        });
      }
      // No named snapshot: the chat's history is the Hub's cached copy
      this.state.queueDelete(sandboxId, `hub:parked-expired:${reason}`, klavAgent);
      await this.boat.delete(sandboxId).catch((err) => {
        console.warn(`[hub] delete of expired parked sandbox ${sandboxId} failed (queued for reaper): ${redactForLog(err)}`);
      });
    } finally {
      this.destroyingSandboxes.delete(sandboxId);
    }
  }

  /** Pushes this sandbox's current sleeping/scaling view to open local thread streams and wakes MCP waiters. */
  private pushSleepingSandboxViews(sandboxId: string): void {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb) return;
    for (const threadId of sb.threadIds) {
      this.mcp.notifyThreadChanged(threadId);
      if (!this.hasLocalThreadViewers(threadId)) continue;
      const view = this.sleepingThreadView(threadId, sandboxId);
      if (view) this.pushLocalThreadSnapshot(threadId, view, !this.readProjectionCache(threadId));
    }
  }

  /** `delivering`: the chat's held messages are on their way (its VM is waking, or up and taking them). */
  private sleepNotice(sandboxId: string, delivering = false): StatusNotice {
    const upsize = this.upsizeProgress.get(sandboxId);
    if (upsize?.kind === "disk") {
      return {
        outcome: "updated",
        summary: `Expanding this chat's sandbox disk (/data) from ${upsize.fromSize} to ${upsize.toSize}…`,
        detail: `Trigger: ${upsize.trigger}. The VM restarts once; the same disk, worktree, and chat history resume automatically.`,
      };
    }
    if (upsize) {
      return {
        outcome: "updated",
        summary: `Scaling this chat's VM from ${upsize.fromSize} to ${upsize.toSize}…`,
        detail: `Trigger: ${upsize.trigger}. The same disk, worktree, and chat history will resume automatically.`,
      };
    }
    // After a Hub restart only the stored failure is left
    const stored = this.state.getHubSandbox(sandboxId)?.wakeFailure;
    const status: WakeStatus | undefined =
      this.wakeStatus.get(sandboxId) ??
      (stored ? { phase: "failed", error: stored.reason, retryAfter: stored.retryAfter } : undefined);
    if (status?.phase === "waking" || (delivering && status?.phase !== "failed")) {
      return { outcome: "updated", summary: WAKING_NOTICE };
    }
    if (status?.phase === "failed") {
      const coolingDown = status.retryAfter !== null && Date.parse(status.retryAfter) > Date.now();
      const parked = !!this.state.getHubSandbox(sandboxId)?.parkedAt;
      return {
        outcome: "failed",
        summary: coolingDown
          ? `This chat's VM could not wake. The next try is allowed after ${status.retryAfter}; send a message then.`
          : parked
            ? "This chat's VM could not wake. Send a message or unsettle it to retry."
            : "This chat's VM could not wake. Send a message to retry.",
        detail: status.error,
      };
    }
    const sb = this.state.getHubSandbox(sandboxId);
    if (sb?.parkedAt) {
      return { outcome: "updated", summary: PARKED_NOTICE, ...(sb.sleepReason ? { detail: sb.sleepReason } : {}) };
    }
    return { outcome: "updated", summary: SLEEPING_NOTICE, ...(sb?.sleepReason ? { detail: sb.sleepReason } : {}) };
  }

  /**
   * The Hub's view of a sleeping chat: its cached projection (or its sidebar row), the messages it
   * holds for the VM as queued (or failed) runs, and a status row.
   */
  /** True while a chat's VM is stopped (asleep, parked or waking) or gone (a read-only chat). */
  private vmIsStopped(threadId: string): boolean {
    if (this.expiredThread(threadId)) return true;
    const sbId = this.threadToSandbox.get(threadId);
    return (sbId ? this.state.getHubSandbox(sbId) : undefined)?.phase === "sleeping";
  }

  /**
   * A chat's sidebar row as the Hub serves it. A run its stopped VM was in the middle of is shown
   * ended, as the VM itself shows it once it wakes (T3 restarts and the run is dead), so the app sends
   * a new message instead of waiting on a turn that will never finish. A chat launched over a peer
   * link with `delegatedFrom` carries that provenance so T3 nests it under its parent in the sidebar.
   * The stored row is unchanged so parking and close guards keep treating the VM's top-level chat as
   * its own (not a sub-thread of another chat on the same VM).
   */
  private servedShellRow(threadId: string, row: Record<string, unknown>): Record<string, unknown> {
    let base = row;
    if (this.vmIsStopped(threadId)) {
      // Dead VM process tasks are never served while the VM is down. Only a genuinely mid-run row
      // also has its status rewritten to interrupted; a failed/not-mid-run row keeps its own status.
      base = wasStoppedMidRun(row) ? withStoppedRunShell(row) : stripStoppedVmTasksFromShell(row);
    }
    // A turn starts as soon as the VM is up (also in the window after it is, before the VM takes it):
    // shown preparing, so T3 keeps the chat in Working instead of moving it to the top as an ended run
    if (!isLiveThreadRow(base)) {
      const resumes = this.resumesOnWake(threadId);
      if (resumes) base = withPreparingShell(base, resumes.runId);
    }
    const delegatedFrom = this.delegatedFromOf(threadId);
    return delegatedFrom ? threadWithDelegatedFrom(base, delegatedFrom) : base;
  }

  /**
   * Whether the Hub starts a turn on the chat as soon as its VM is up: an upsize continues it, or the
   * Hub holds a message for it that is on its way (not one a failed wake or delivery left failed).
   * `runId`: the held message's run, for a chat that never ran.
   */
  private resumesOnWake(threadId: string): { runId: string | null } | null {
    const sbId = this.threadToSandbox.get(threadId);
    if (sbId && this.upsizeProgress.get(sbId)?.continueThreadIds.has(threadId)) return { runId: null };
    const held = this.heldTurns.get(threadId);
    if (!held || held.failedDelivery) return null;
    const turn = held.turns.find((t) => t.status === "queued" || t.status === "sent");
    return turn ? { runId: turn.runId } : null;
  }

  /** The chat's sidebar row as served now, to every client and MCP waiter (after what `servedShellRow` shows changed). */
  private broadcastServedRow(threadId: string): void {
    this.mcp.notifyThreadChanged(threadId);
    const row = this.threadShells.get(threadId);
    if (!row || row.archivedAt != null || row.deletedAt != null) return;
    this.broadcastShellItem({
      kind: "thread.updated",
      sequence: this.state.nextHubSequence(),
      location: "active",
      thread: this.servedShellRow(threadId, row),
    });
  }

  /** After a VM stopped: chats it stopped mid-run are shown ended, in the sidebar and in open views. */
  announceStoppedRuns(sandboxId: string): void {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || sb.phase !== "sleeping") return;
    this.recoverCachedUsage(sandboxId, sb.threadIds);
    for (const threadId of sb.threadIds) {
      const row = this.threadShells.get(threadId);
      if (!row || !wasStoppedMidRun(row)) continue;
      const shown = this.servedShellRow(threadId, row);
      console.log(`[hub] chat ${threadId} was mid-run when ${sandboxId} stopped; shown ${shown.status} until its VM wakes`);
      this.broadcastShellItem({ kind: "thread.updated", sequence: this.state.nextHubSequence(), location: "active", thread: shown });
      this.pushHeldTurnsView(threadId);
      this.mcp.notifyThreadChanged(threadId);
    }
  }

  private sleepingThreadView(threadId: string, sandboxId: string): Record<string, unknown> | null {
    const cached = this.readProjectionCache(threadId);
    const shell = this.threadShells.get(threadId);
    let base = cached ?? (shell ? projectionFromShell(shell) : null);
    if (!base) return null;
    // Beneath the held messages: their queued runs are the Hub's own. A run an upsize continues shows
    // preparing, as its sidebar row (`servedShellRow`)
    if (this.vmIsStopped(threadId)) {
      if (wasStoppedMidRun(shell)) {
        const continues = this.upsizeProgress.get(sandboxId)?.continueThreadIds.has(threadId);
        base = continues ? withPreparingRunProjection(base) : withStoppedRunProjection(base);
      } else {
        base = stripStoppedVmTasksFromProjection(base);
      }
    }
    const held = this.heldTurns.get(threadId);
    if (held) base = withHeldTurns(base, threadId, held.turns);
    const notice: StatusNotice =
      held?.failedDelivery && this.wakeStatus.get(sandboxId)?.phase !== "waking"
        ? { outcome: "failed", summary: DELIVERY_FAILED_NOTICE, ...(held.error ? { detail: held.error } : {}) }
        : this.sleepNotice(sandboxId, this.heldTurnRunners.has(threadId));
    return withStatusNotice(base, threadId, notice);
  }

  /**
   * Serves a waking chat's thread view at once; the stream moves to the VM once it is up. Never starts
   * a wake. False when the Hub knows nothing of the thread (then the request waits for the wake).
   */
  private serveSleepingThread(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    threadId: string,
  ): boolean {
    const sb = this.sleepingSandboxForThread(threadId) ?? (this.showsHeldView(threadId) ? this.sandboxOfThread(threadId) : undefined);
    if (!sb) return false;
    let view: Record<string, unknown> | null = null;
    if (this.readProjectionCache(threadId)) {
      view = this.sleepingThreadView(threadId, sb.sandboxId);
    } else {
      // No copy of the history: a client holding its own keeps it (only `synchronized`); one with
      // nothing gets the sidebar row with the status, so it never stays on "Syncing messages..."
      const afterSequence = (payload as { afterSequence?: unknown } | null)?.afterSequence;
      const clientHasCopy = typeof afterSequence === "number" && afterSequence > 0;
      if (!clientHasCopy || tag === "orchestration.getThreadProjection") view = this.sleepingThreadView(threadId, sb.sandboxId);
      if (!view && !clientHasCopy) return false;
    }
    this.serveLocalThread(ws, reqId, tag, payload, view);
    return true;
  }

  /** Wake start, success and failure: update what sleeping chats show, and hand them over on success. */
  private onWakeStatus(sandboxId: string, status: WakeStatus | null): void {
    const sb = this.state.getHubSandbox(sandboxId);
    if (status && sb) this.wakeStatus.set(sandboxId, status);
    else this.wakeStatus.delete(sandboxId);
    if (!sb) return;
    if (!status) this.handOffLocalVcsStreams(sandboxId);
    for (const threadId of sb.threadIds) {
      if (!status) {
        // The VM answers from now on: its panels' copy goes, and their streams move to it
        this.discardReadCache(threadId);
        void this.deliverHeldBookkeeping(threadId, sb);
        // A chat with held messages moves once they reach the VM (`deliverHeldTurns`)
        if (this.heldTurnRunners.has(threadId)) continue;
        // Messages a failed wake left failed: the VM's own view replaces them
        this.forgetHeldTurns(threadId);
        this.handOffLocalThreadSubs(threadId, sb);
        continue;
      }
      if (!this.hasLocalThreadViewers(threadId)) continue;
      const view = this.sleepingThreadView(threadId, sandboxId);
      if (view) this.pushLocalThreadSnapshot(threadId, view, !this.readProjectionCache(threadId));
    }
  }

  private projectionCacheFile(threadId: string): string {
    return join(this.config.stateDir, "hub-thread-cache", `${encodeURIComponent(threadId)}.json`);
  }

  private projectionRevision(threadId: string): string {
    const existing = this.projectionRevisions.get(threadId);
    if (existing) return existing;
    let initial = "missing:0";
    try {
      const stat = statSync(this.projectionCacheFile(threadId));
      if (stat.isFile()) initial = `disk:${stat.mtimeMs}:${stat.size}`;
    } catch {
      initial = "missing:0";
    }
    this.projectionRevisions.set(threadId, initial);
    return initial;
  }

  private bumpProjectionRevision(threadId: string): void {
    const next = (this.projectionRevisionCounters.get(threadId) ?? 0) + 1;
    this.projectionRevisionCounters.set(threadId, next);
    this.projectionRevisions.set(threadId, `hub:${next}`);
  }

  private readProjectionCache(threadId: string, cache = true): Record<string, unknown> | null {
    const hit = this.projectionCache.get(threadId);
    if (hit) return hit;
    const file = this.projectionCacheFile(threadId);
    if (!existsSync(file)) return null;
    try {
      const projection = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (cache) this.projectionCache.set(threadId, projection);
      return projection;
    } catch {
      return null;
    }
  }

  /**
   * Before a VM sleeps: keep a copy of each of its threads, so the Hub can show them while it sleeps,
   * with what their panels showed (git status, diff, refs, attachments). Bounded by `sleepCacheTimeoutMs`.
   */
  private async cacheThreadProjections(sb: HubSandboxRecord): Promise<void> {
    const bridge = this.bridges.get(sb.sandboxId);
    if (!bridge?.isOpen()) return;
    const deadline = Date.now() + this.sleepCacheTimeoutMs;
    await Promise.all(
      sb.threadIds.map(async (threadId) => {
        // Replaced at every sleep: whatever the last one kept is older than what the VM answers now
        this.readStore.discard(threadId);
        const exit = await bridge.callUnary("orchestration.getThreadProjection", { threadId }, remainingMs(deadline));
        if (exit._tag !== "Success" || !exit.value || typeof exit.value !== "object") {
          // An older copy must never replace the newer one the client holds
          this.dropProjectionCache(threadId);
          return;
        }
        const projection = rewriteSandboxProjectIds(exit.value, sb, "to-hub") as Record<string, unknown>;
        this.storeProjectionCache(threadId, projection);
        await this.cacheThreadReads(sb, bridge, threadId, projection, deadline).catch((err) => {
          console.warn(`[hub] could not cache the panels of thread ${threadId}:`, err instanceof Error ? err.message : err);
          this.readStore.discard(threadId);
        });
      }),
    );
  }

  /** Keeps a copy of a chat's projection (Hub project ids) for when the Hub answers its view. */
  private storeProjectionCache(threadId: string, projection: Record<string, unknown>): void {
    this.bumpProjectionRevision(threadId);
    this.projectionCache.set(threadId, projection);
    try {
      const file = this.projectionCacheFile(threadId);
      mkdirSync(join(this.config.stateDir, "hub-thread-cache"), { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(projection), { mode: 0o600 });
    } catch (err) {
      console.warn(`[hub] could not save thread ${threadId} for its sleeping VM:`, err instanceof Error ? err.message : err);
    }
  }

  private dropProjectionCache(threadId: string): void {
    this.bumpProjectionRevision(threadId);
    this.projectionCache.delete(threadId);
    rmSync(this.projectionCacheFile(threadId), { force: true });
    this.discardReadCache(threadId);
  }

  // ── What a sleeping chat's panels showed ───────────────────────────────────────────────────────

  /** A chat's cached reads and attachments go (its VM answers again, or the chat is gone). */
  private discardReadCache(threadId: string): void {
    this.readStore.discard(threadId);
    for (const [token, entry] of this.cachedAssetTokens) if (entry.threadId === threadId) this.cachedAssetTokens.delete(token);
  }

  /** The chat whose worktree holds `cwd` (the deepest one), among chats the Hub knows. */
  private threadForWorktree(cwd: string): string | null {
    let best: { threadId: string; length: number } | null = null;
    for (const [threadId, row] of this.threadShells) {
      const wt = row.worktreePath;
      if (typeof wt !== "string" || wt === "" || (cwd !== wt && !cwd.startsWith(`${wt}/`))) continue;
      if (!this.threadToSandbox.has(threadId) && !this.expiredThread(threadId)) continue;
      if (!best || wt.length > best.length) best = { threadId, length: wt.length };
    }
    return best?.threadId ?? null;
  }

  /** The chat a workspace request is for: the one it names, else the one whose worktree it reads. */
  private threadForWorkspaceRpc(tid: string | null, cwd: string | null): string | null {
    if (tid && (this.threadToSandbox.has(tid) || this.expiredThread(tid))) return tid;
    return cwd ? this.threadForWorktree(cwd) : null;
  }

  /** Remembers a read the app made of a chat on its running VM, to ask again when the VM sleeps. */
  private recordRead(threadId: string, tag: string, payload: unknown): void {
    if (!CACHED_READ_TAGS.has(tag)) return;
    let reads = this.recordedReads.get(threadId);
    if (!reads) {
      reads = new Map();
      this.recordedReads.set(threadId, reads);
    }
    const key = readKey(tag, payload);
    reads.delete(key);
    reads.set(key, { tag, payload: recordedPayload(tag, payload) });
    const sameTag = [...reads].filter(([, r]) => r.tag === tag).map(([k]) => k);
    for (const old of sameTag.slice(0, Math.max(0, sameTag.length - MAX_RECORDED_READS_PER_TAG))) reads.delete(old);
  }

  /** True while a chat is answered from its cache: its VM sleeps or is parked (not waking), or the chat is read only. */
  private servesCachedReads(threadId: string): boolean {
    if (this.expiredThread(threadId)) return true;
    const sbId = this.threadToSandbox.get(threadId);
    const sb = sbId ? this.state.getHubSandbox(sbId) : undefined;
    return !!sb && sb.phase === "sleeping" && !this.inFlightWakes.has(sb.sandboxId) && !this.destroyingSandboxes.has(sb.sandboxId);
  }

  private logCacheSkipOnce(threadId: string, what: string, detail: string): void {
    const key = `${threadId} ${what}`;
    if (this.loggedCacheSkips.has(key)) return;
    this.loggedCacheSkips.add(key);
    console.warn(`[hub] not caching ${what} of thread ${threadId} for its sleeping VM: ${detail}`);
  }

  /** Asks the VM again for each read the chat's app made, and copies the attachments its history shows. */
  private async cacheThreadReads(
    sb: HubSandboxRecord,
    bridge: HubVmBridge,
    threadId: string,
    projection: Record<string, unknown>,
    deadline: number,
  ): Promise<void> {
    const recorded = [...(this.recordedReads.get(threadId)?.entries() ?? [])];
    const reads: ThreadReads = { savedAt: Date.now(), entries: {}, attachments: {} };
    await Promise.all([
      ...recorded.map(async ([key, read]) => {
        const value = await this.askVmForRead(sb, bridge, read.tag, read.payload, deadline);
        if (value === undefined) return;
        const bytes = Buffer.byteLength(JSON.stringify(value));
        if (bytes > this.maxCachedReadBytes) {
          this.logCacheSkipOnce(threadId, key, `${bytes} bytes is over the ${this.maxCachedReadBytes}-byte cap`);
          return;
        }
        reads.entries[key] = { tag: read.tag, value };
      }),
      this.cacheThreadAttachments(sb, bridge, threadId, projection, deadline, reads),
    ]);
    // A chat closed or woken meanwhile keeps nothing
    if (!this.threadToSandbox.has(threadId) || this.inFlightWakes.has(sb.sandboxId)) {
      this.readStore.discard(threadId);
      return;
    }
    if (Object.keys(reads.entries).length === 0 && Object.keys(reads.attachments).length === 0) {
      this.readStore.discard(threadId);
      return;
    }
    this.readStore.save(threadId, reads);
  }

  /** One read, answered by the VM now (a stream's first standalone value); undefined if it fails or times out. */
  private askVmForRead(
    sb: HubSandboxRecord,
    bridge: HubVmBridge,
    tag: string,
    payload: Record<string, unknown>,
    deadline: number,
  ): Promise<unknown> {
    const vmPayload = rewriteSandboxProjectIds(replayPayload(tag, payload), sb, "to-vm");
    const toHub = (value: unknown) => rewriteSandboxProjectIds(value, sb, "to-hub");
    if (!CACHED_READ_STREAMS.has(tag)) {
      return bridge
        .callUnary(tag, vmPayload, remainingMs(deadline))
        .then((exit) => (exit._tag === "Success" && exit.value !== undefined ? toHub(exit.value) : undefined));
    }
    return new Promise((resolve) => {
      let done = false;
      let upReqId = "";
      const finish = (value: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        bridge.sendInterrupt(upReqId);
        finish(undefined);
      }, remainingMs(deadline));
      upReqId = bridge.openStream(
        tag,
        vmPayload,
        (values) => {
          if (done) return;
          const value = [...values].reverse().find((v) => isStandaloneStreamValue(tag, v));
          if (value === undefined) return;
          bridge.sendInterrupt(upReqId);
          finish(toHub(value));
        },
        () => finish(undefined),
      );
    });
  }

  /** Copies the attachments a chat's history shows, up to `maxCachedAssetBytes` for the chat. */
  private async cacheThreadAttachments(
    sb: HubSandboxRecord,
    bridge: HubVmBridge,
    threadId: string,
    projection: Record<string, unknown>,
    deadline: number,
    reads: ThreadReads,
  ): Promise<void> {
    let budget = this.maxCachedAssetBytes;
    for (const att of attachmentsIn(projection)) {
      if (remainingMs(deadline) <= 1) return;
      if (att.sizeBytes > budget) {
        this.logCacheSkipOnce(threadId, `attachment ${att.id}`, `${att.sizeBytes} bytes is over what is left of the ${this.maxCachedAssetBytes}-byte cap`);
        continue;
      }
      const resource = { _tag: "attachment", attachmentId: att.id };
      const exit = await bridge.callUnary("assets.createUrl", { resource }, remainingMs(deadline));
      const relativeUrl = exit._tag === "Success" ? (exit.value as { relativeUrl?: unknown } | null)?.relativeUrl : undefined;
      if (typeof relativeUrl !== "string" || !relativeUrl.startsWith("/")) continue;
      const live = this.state.getHubSandbox(sb.sandboxId) ?? sb;
      const bytes = await fetchCapped(`${live.upstreamUrl}${relativeUrl}`, live.upstreamHeaders ?? {}, budget, remainingMs(deadline)).catch(
        () => null,
      );
      if (bytes === "over") {
        this.logCacheSkipOnce(threadId, `attachment ${att.id}`, `it is over what is left of the ${this.maxCachedAssetBytes}-byte cap`);
        continue;
      }
      if (!bytes) continue;
      budget -= bytes.byteLength;
      const file = this.readStore.writeAsset(threadId, att.id, bytes);
      reads.attachments[att.id] = { name: att.name, mimeType: att.mimeType, file };
    }
  }

  /**
   * Answers a workspace read for a sleeping chat from its cache: a stream gets the cached value and
   * stays open. False when nothing is cached for this request.
   */
  private serveCachedRead(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    threadId: string,
  ): boolean {
    if (!CACHED_READ_TAGS.has(tag) || !this.servesCachedReads(threadId)) return false;
    const hit = this.readStore.get(threadId)?.entries[readKey(tag, payload)];
    if (!hit || hit.tag !== tag) return false;
    if (CACHED_READ_STREAMS.has(tag)) {
      ws.data.localStreams.set(String(reqId), { rawId: reqId, tag, payload });
      sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values: [hit.value] });
      return true;
    }
    sendRpcExitSuccess(ws, reqId, hit.value);
    return true;
  }

  /** A signed URL for an attachment a sleeping chat's cache holds, served like a staged upload; false if none. */
  private serveCachedAttachmentUrl(ws: ServerWebSocket<HubWsData>, reqId: string | number, attachmentId: string): boolean {
    const threadId = this.readStore.attachmentOwner(attachmentId);
    if (!threadId || !this.servesCachedReads(threadId)) return false;
    const asset = this.readStore.get(threadId)?.attachments[attachmentId];
    if (!asset || !existsSync(this.readStore.assetPath(threadId, asset))) return false;
    const now = Date.now();
    for (const [token, entry] of this.cachedAssetTokens) if (entry.expiresAt <= now) this.cachedAssetTokens.delete(token);
    const token = randomToken(24);
    const expiresAt = now + ATTACHMENT_UPLOAD_URL_TTL_MS;
    this.cachedAssetTokens.set(token, { threadId, attachmentId, expiresAt });
    sendRpcExitSuccess(ws, reqId, { relativeUrl: `/api/assets/${token}/${encodeURIComponent(asset.name)}`, expiresAt });
    return true;
  }

  /** The cached attachment an asset URL token names, while its chat still sleeps. */
  private cachedAssetForToken(token: string): { asset: CachedAsset; path: string } | null {
    const entry = this.cachedAssetTokens.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.cachedAssetTokens.delete(token);
      return null;
    }
    const asset = this.readStore.get(entry.threadId)?.attachments[entry.attachmentId];
    if (!asset) return null;
    const path = this.readStore.assetPath(entry.threadId, asset);
    return existsSync(path) ? { asset, path } : null;
  }

  /**
   * Moves the VCS streams the Hub kept open for a VM's worktrees (it slept, or was not up) to that VM,
   * so a panel fed from the cache follows the live VM again.
   */
  private handOffLocalVcsStreams(sandboxId: string): void {
    const sb = this.state.getHubSandbox(sandboxId);
    const bridge = this.bridges.get(sandboxId);
    if (!sb || sb.phase !== "running" || !bridge?.isOpen()) return;
    const ownsCwd = (cwd: string) => {
      for (const [wt, sbId] of this.worktreeToSandbox) {
        if (sbId === sandboxId && wt !== "" && (cwd === wt || cwd.startsWith(`${wt}/`))) return true;
      }
      return false;
    };
    for (const client of this.clients) {
      for (const [key, sub] of client.data.localStreams) {
        if (sub.tag !== "subscribeVcsStatus" && sub.tag !== "subscribeVcsBranch") continue;
        const cwd = (sub.payload as { cwd?: unknown } | undefined)?.cwd;
        if (typeof cwd !== "string" || !ownsCwd(cwd)) continue;
        client.data.localStreams.delete(key);
        bridge.forwardToClient(client, sub.rawId, sub.tag, sub.payload, []);
        const chat = this.threadForWorktree(cwd);
        if (chat && this.threadToSandbox.get(chat) === sandboxId) this.recordRead(chat, sub.tag, sub.payload);
      }
    }
  }

  private async handleWorkspaceRpc(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
  ): Promise<void> {
    if (this.projectsWorkspace.handlesTag(tag)) {
      await this.projectsWorkspace.handleRequest(ws, reqId, tag, payload, headers);
      return;
    }
    const obj = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
    const tid = extractThreadId(obj);
    const cwd = typeof obj.cwd === "string" ? obj.cwd : typeof obj.workspaceRoot === "string" ? obj.workspaceRoot : null;
    const hubProjId = typeof obj.projectId === "string" ? obj.projectId : null;

    let sb: HubSandboxRecord | undefined;
    // A parked, sleeping or read-only chat gets the Hub's own answer: no wake, and never another chat's VM
    const parked =
      (tid !== null &&
        (this.parkedSandboxForThread(tid) !== undefined ||
          this.idleSleepingSandboxForThread(tid) !== undefined ||
          this.expiredThread(tid) !== undefined)) ||
      (cwd !== null && this.isAsleepWorkspace(cwd));
    if (!parked && tid && this.threadToSandbox.has(tid) && !this.pendingThreads.has(tid)) {
      try {
        sb = await this.resolveSandboxForThread(tid);
      } catch {
        sb = undefined;
      }
    }
    if (!parked && !sb && cwd) {
      sb = this.findSandboxByCwd(cwd);
    }
    if (!parked && !sb && hubProjId) {
      const key = this.projectKeyFromHubId(hubProjId);
      if (key) sb = this.anyRunningSandboxForProject(key);
    }

    if (sb) {
      try {
        const bridge = await this.ensureBridgeOpen(sb);
        bridge.forwardToClient(ws, reqId, tag, payload, headers);
        // Asked again when this chat's VM next sleeps, so its panels can be shown while it sleeps
        const chat = this.threadForWorkspaceRpc(tid, cwd);
        if (chat && this.threadToSandbox.get(chat) === sb.sandboxId) this.recordRead(chat, tag, payload);
        return;
      } catch {
        // fall through to cached fallback
      }
    }

    // A sleeping or read-only chat: what its panel showed when the VM went to sleep
    if (parked) {
      const chat = this.threadForWorkspaceRpc(tid, cwd);
      if (chat && this.serveCachedRead(ws, reqId, tag, payload, chat)) return;
    }

    // Zero running VMs for this project -> return clean cached fallback for composer calls
    const projKey =
      (hubProjId ? this.projectKeyFromHubId(hubProjId) : null) ??
      (cwd ? this.projectKeyFromWorkdir(cwd) : null);

    if (tag === "vcs.listRefs") {
      const template = projKey ? this.state.getHub()?.projectTemplates[projKey] : undefined;
      // A template stored by an older Hub may no longer have the shape the app decodes
      if (isVcsRefsResult(template?.vcsRefs)) {
        sendRpcExitSuccess(ws, reqId, template.vcsRefs);
        return;
      }
      const project = projKey ? this.state.getAllProjects(this.config)[projKey] : undefined;
      const shared = project?.repo ? this.findSharedProjectTemplate?.(project.repo) : undefined;
      if (isVcsRefsResult(shared?.vcsRefs)) {
        sendRpcExitSuccess(ws, reqId, shared.vcsRefs);
        return;
      }
      const fallbackBranch = template?.defaultBranch ?? shared?.defaultBranch ?? (project?.repo ? "main" : null);
      sendRpcExitSuccess(ws, reqId, fallbackVcsRefs(fallbackBranch, !!project?.repo));
      return;
    }

    if (tag === "projects.listEntries" || tag === "projects.searchEntries") {
      sendRpcExitSuccess(ws, reqId, { entries: [], truncated: false });
      return;
    }
    if (tag === "projects.listIgnoredFiles") {
      sendRpcExitSuccess(ws, reqId, { files: [], truncated: false });
      return;
    }
    if (tag === "subscribeVcsStatus" || tag === "subscribeVcsBranch") {
      // Keep VCS status/branch subscriptions open quietly when zero VMs are running for this project;
      // the payload lets the chat's VM take the stream over once it is up (`handOffLocalVcsStreams`)
      ws.data.localStreams.set(String(reqId), { rawId: reqId, tag, payload });
      return;
    }

    sendRpcExitFailure(ws, reqId, `No running sandbox for ${tag}`);
  }

  /** True while a chat has a VM: bound to a live record, or still spawning. */
  private threadHasVm(threadId: string): boolean {
    // A chat answered before its VM is up (booting, or resumed after a Hub restart) is not gone:
    // its requests wait for the VM through resolveSandboxForThread. A failed start has no VM.
    if (this.pendingThreads.get(threadId)?.record.phase === "booting") return true;
    if (this.inFlightSpawns.has(threadId)) return true;
    const sandboxId = this.threadToSandbox.get(threadId);
    if (!sandboxId || this.destroyingSandboxes.has(sandboxId)) return false;
    const sb = this.state.getHubSandbox(sandboxId);
    return !!sb && sb.phase !== "destroying";
  }

  /** True while a chat-bound stream should stay open locally and quiet because its VM cannot serve it now. */
  private threadStreamWaitsForVm(threadId: string): boolean {
    if (this.pendingThreads.has(threadId) || this.inFlightSpawns.has(threadId)) return true;
    if (this.expiredThread(threadId) || this.parkedSandboxForThread(threadId) || this.idleSleepingSandboxForThread(threadId)) return true;
    const sb = this.sandboxOfThread(threadId);
    if (!sb) return true;
    return sb.phase !== "running" || this.inFlightWakes.has(sb.sandboxId) || this.inFlightSleeps.has(sb.sandboxId);
  }

  /** Routes a stream scoped to one chat to that chat's VM when awake; otherwise keeps it open and quiet. */
  private async routeThreadBoundQuietStream(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
    threadId: string,
  ): Promise<void> {
    if (this.threadStreamWaitsForVm(threadId)) {
      ws.data.localStreams.set(String(reqId), { rawId: reqId, tag, payload });
      return;
    }
    const sb = await this.resolveSandboxForThread(threadId).catch(() => null);
    const bridge = sb?.phase === "running" ? await this.ensureBridgeOpen(sb).catch(() => null) : null;
    if (!sb || !bridge) {
      ws.data.localStreams.set(String(reqId), { rawId: reqId, tag, payload });
      return;
    }
    this.forwardThreadBoundQuietStream(bridge, ws, reqId, tag, payload, headers);
  }

  /** Forwards one quiet chat-bound stream; a sleep parks it locally again instead of ending it. */
  private forwardThreadBoundQuietStream(
    bridge: HubVmBridge,
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
  ): void {
    const sandboxId = bridge.sandbox.sandboxId;
    bridge.forwardToClient(ws, reqId, tag, payload, headers, undefined, (detail) => {
      if (!this.clients.has(ws)) return;
      const sb = this.state.getHubSandbox(sandboxId);
      const sleeping =
        !this.destroyingSandboxes.has(sandboxId) && (this.inFlightSleeps.has(sandboxId) || sb?.phase === "sleeping");
      if (!sleeping) {
        sendRpcExitFailure(ws, reqId, detail);
        return;
      }
      ws.data.localStreams.set(String(reqId), { rawId: reqId, tag, payload });
    });
  }

  /** Gives quiet chat-bound streams to the VM of their own chat once that VM opens. */
  private adoptThreadBoundQuietStreams(sandboxId: string): void {
    const bridge = this.bridges.get(sandboxId);
    if (!bridge?.isOpen()) return;
    for (const client of this.clients) {
      for (const [key, sub] of client.data.localStreams) {
        if (sub.tag !== "orchestration.subscribePromptSuggestion" && sub.tag !== "subscribeHtmlPreviewTheme") continue;
        if (client.data.upstreamRequests.has(key)) continue;
        const threadId = extractThreadId(sub.payload);
        if (!threadId || this.threadToSandbox.get(threadId) !== sandboxId || this.threadStreamWaitsForVm(threadId)) continue;
        client.data.localStreams.delete(key);
        this.forwardThreadBoundQuietStream(bridge, client, sub.rawId, sub.tag, sub.payload ?? {}, []);
      }
    }
  }

  /**
   * Forwards a chat-scoped RPC to that chat's VM. Chats are disposable: once a chat's VM is gone,
   * so are its files and pending requests, and the request fails here instead of reaching another
   * chat's VM (which must never see, say, a secret the user typed for this chat).
   */
  private async forwardToThreadVm(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: string,
    payload: unknown,
    headers: unknown,
    threadId: string,
  ): Promise<void> {
    const parked = this.parkedSandboxForThread(threadId) !== undefined || this.expiredThread(threadId) !== undefined;
    // Answering a request the agent made (a secret, feedback) needs the VM; anything else waits for a message
    const asleep = !parked && !tag.endsWith(".answerRequest") && this.idleSleepingSandboxForThread(threadId) !== undefined;
    if (parked || asleep || !this.threadHasVm(threadId)) {
      if (tag === "preview.list") {
        // Asked for every open chat, drafts included: a chat with no VM has no previews
        sendRpcExitSuccess(ws, reqId, { sessions: [], serverEpoch: "boat-hub", revision: 0 });
        return;
      }
      // A parked chat's VM is stopped, not gone; the answer is the same shape, with its own text
      const expired = this.expiredThread(threadId);
      const detail = asleep
        ? SLEEPING_RPC_DETAIL
        : !parked
          ? THREAD_VM_GONE_DETAIL
          : expired
            ? expiredNoticeFor(expired, this.parkedTtlMs)
            : PARKED_RPC_DETAIL;
      const typed = threadGoneError(tag, payload, detail);
      if (typed) sendRpcExitFail(ws, reqId, typed);
      else sendRpcExitFailure(ws, reqId, detail);
      return;
    }
    try {
      const sb = await this.resolveSandboxForThread(threadId);
      this.lastActiveSandboxByClient.set(ws.data.clientId, sb.sandboxId);
      const bridge = await this.ensureBridgeOpen(sb);
      if (tag === "preview.list" && this.shouldProjectAgentTabs()) {
        const exit = await bridge.callUnary("preview.list", payload, 15_000);
        if (exit._tag === "Success") {
          sendRpcExitSuccess(ws, reqId, this.projectPreviewListResult(sb.sandboxId, exit.value));
        } else {
          sendRpcFrame(ws, { _tag: "Exit", requestId: reqId, exit });
        }
        return;
      }
      if (tag === "preview.close" && payload && typeof payload === "object") {
        const tabId = (payload as { tabId?: unknown }).tabId;
        if (typeof tabId === "string") this.projectedDesktopTabs.delete(tabId);
      }
      let forwardedPayload = payload;
      if (tag === "preview.open" && this.portGateway && payload && typeof payload === "object") {
        const url = (payload as { url?: unknown }).url;
        if (typeof url === "string") {
          const refreshed = this.portGateway.refreshPreviewUrl(url, sb.sandboxId);
          if (refreshed) {
            forwardedPayload = {
              ...(payload as Record<string, unknown>),
              url: refreshed,
            };
          }
        }
      }
      bridge.forwardToClient(ws, reqId, tag, forwardedPayload, headers);
    } catch (err) {
      // Waking or reaching the VM failed: transient, so untyped, and still never another VM
      if (tag === "peerLinks.answerRequest") sendRpcExitFail(ws, reqId, { _tag: "PeerLinkRequestError", reason: "load_failed" });
      else sendRpcExitFailure(ws, reqId, err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * `assets.createUrl` for a resource that names no chat. An `attachment` goes to the VM the Hub
   * uploaded it to, else each running VM is asked in turn; a `cwd` goes to the VM holding that
   * workspace. Returns false to leave the request to the generic fallback.
   */
  private async handleAssetUrlWithoutThread(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    payload: unknown,
    headers: unknown,
  ): Promise<boolean> {
    const resource = (payload as { resource?: unknown } | null)?.resource;
    if (!resource || typeof resource !== "object") return false;
    const res = resource as Record<string, unknown>;

    if (res._tag === "attachment" && typeof res.attachmentId === "string") {
      await this.createAttachmentAssetUrl(ws, reqId, payload, headers, res, res.attachmentId);
      return true;
    }
    if (typeof res.cwd === "string") {
      const sb = this.findSandboxByCwd(res.cwd);
      if (!sb) return false;
      try {
        const bridge = await this.ensureBridgeOpen(sb);
        bridge.forwardToClient(ws, reqId, "assets.createUrl", payload, headers);
      } catch (err) {
        sendRpcExitFailure(ws, reqId, err instanceof Error ? err.message : String(err));
      }
      return true;
    }
    return false;
  }

  private async createAttachmentAssetUrl(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    payload: unknown,
    headers: unknown,
    resource: Record<string, unknown>,
    attachmentId: string,
  ): Promise<void> {
    const notFound = { _tag: "AssetAttachmentNotFoundError", resource };
    const staged = this.stagedAttachments.get(attachmentId);
    if (staged) {
      // The client checks a finished upload before sending it; one still staged lives on the Hub
      if (!staged.bytes) {
        sendRpcExitFail(ws, reqId, notFound);
        return;
      }
      const token = randomToken(24);
      this.stagedAssetTokens.set(token, attachmentId);
      sendRpcExitSuccess(ws, reqId, {
        relativeUrl: `/api/assets/${token}/${encodeURIComponent(staged.name)}`,
        expiresAt: Date.now() + ATTACHMENT_UPLOAD_URL_TTL_MS,
      });
      return;
    }
    // An image in a sleeping chat's history: the copy the Hub kept when its VM went to sleep
    if (this.serveCachedAttachmentUrl(ws, reqId, attachmentId)) return;
    const ownerId = this.attachmentToSandbox.get(attachmentId);
    const owner = ownerId ? this.state.getHubSandbox(ownerId) : undefined;
    if (owner?.phase === "sleeping") {
      // A sleeping or parked VM is never woken to read; one already waking is waited for
      const waking = this.inFlightWakes.get(owner.sandboxId);
      if (!waking) {
        sendRpcExitFail(ws, reqId, notFound);
        return;
      }
      try {
        const bridge = await this.ensureBridgeOpen(await waking);
        bridge.forwardToClient(ws, reqId, "assets.createUrl", payload, headers);
      } catch (err) {
        sendRpcExitFailure(ws, reqId, err instanceof Error ? err.message : String(err));
      }
      return;
    }
    const running = this.state
      .listHubSandboxes()
      .filter((s) => s.phase === "running" && !this.destroyingSandboxes.has(s.sandboxId));
    const candidates = ownerId ? running.filter((s) => s.sandboxId === ownerId) : running;
    if (candidates.length === 0) {
      sendRpcExitFail(ws, reqId, notFound);
      return;
    }
    if (candidates.length === 1) {
      try {
        const bridge = await this.ensureBridgeOpen(candidates[0]);
        bridge.forwardToClient(ws, reqId, "assets.createUrl", payload, headers);
      } catch (err) {
        sendRpcExitFailure(ws, reqId, err instanceof Error ? err.message : String(err));
      }
      return;
    }
    // The Hub lost track of it (restart): ask each VM; only the one holding the file signs a URL
    for (const sb of candidates) {
      const bridge = this.bridges.get(sb.sandboxId);
      if (!bridge?.isOpen()) continue;
      const exit = await bridge.callUnary("assets.createUrl", payload, 15_000);
      if (exit._tag !== "Success") continue;
      for (const token of issuedUrlTokens("assets.createUrl", exit.value)) this.urlTokenToSandbox.set(token, sb.sandboxId);
      this.attachmentToSandbox.set(attachmentId, sb.sandboxId);
      sendRpcExitSuccess(ws, reqId, rewriteSandboxProjectIds(exit.value, sb, "to-hub"));
      return;
    }
    sendRpcExitFail(ws, reqId, notFound);
  }

  /** The client's `POST` of a staged upload's bytes; answered like T3's upload route. */
  private async receiveStagedUpload(req: Request, uploadToken: string, stagedId: string): Promise<Response> {
    const entry = this.stagedAttachments.get(stagedId);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.stagedUploadTokens.delete(uploadToken);
      return new Response("Not Found", { status: 404 });
    }
    const contentLength = req.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) !== entry.sizeBytes) {
      return new Response("Content-Length must match the upload size.", { status: 400 });
    }
    const bytes = await readBoundedBody(req, Math.min(entry.sizeBytes, PEER_HANDOFF_UPLOAD_MAX_BYTES));
    if (!bytes) return new Response("Payload Too Large", { status: 413 });
    if (bytes.byteLength !== entry.sizeBytes) {
      return new Response(`Body was ${bytes.byteLength} bytes, expected ${entry.sizeBytes}.`, { status: 400 });
    }
    entry.bytes = bytes;
    this.stagedUploadTokens.delete(uploadToken);
    return new Response(null, { status: 204 });
  }

  /** Staged uploads a send payload (launch, `thread.create`, `message.dispatch`) refers to. */
  private stagedIdsIn(payload: Record<string, unknown>): string[] {
    const message = payload.initialMessage as { attachments?: unknown } | undefined;
    const lists = [message?.attachments, payload.attachments].filter(Array.isArray) as unknown[][];
    return lists
      .flat()
      .map((att) => (att && typeof att === "object" ? (att as { id?: unknown }).id : undefined))
      .filter((id): id is string => typeof id === "string" && this.stagedAttachments.has(id));
  }

  /** Keeps a waiting message's staged uploads until it reaches the VM: in memory, and on disk for a Hub restart. */
  private pinStagedAttachments(payload: Record<string, unknown>): void {
    for (const id of this.stagedIdsIn(payload)) {
      this.pinnedStagedAttachments.add(id);
      const staged = this.stagedAttachments.get(id);
      if (staged) this.stagedStore.save(staged);
    }
  }

  /**
   * Staged uploads a waiting message still has to send, read from the persisted messages (a held
   * message still queued, a booting chat's first message), whether or not the Hub holds them in memory.
   */
  private stagedIdsAwaitingDelivery(): Set<string> {
    const hub = this.state.getHub();
    const payloads: Record<string, unknown>[] = [];
    for (const record of Object.values(hub?.heldTurns ?? {})) {
      if (record.failedDelivery) continue;
      for (const turn of record.turns) if (turn.status === "queued") payloads.push(turn.payload);
    }
    for (const record of Object.values(hub?.pendingLaunches ?? {})) if (record.phase === "booting") payloads.push(record.payload);
    const ids = new Set<string>();
    for (const payload of payloads) {
      const message = payload.initialMessage as { attachments?: unknown } | undefined;
      for (const list of [message?.attachments, payload.attachments]) {
        if (!Array.isArray(list)) continue;
        for (const att of list) {
          const id = att && typeof att === "object" ? (att as { id?: unknown }).id : undefined;
          if (isHubStagedAttachmentId(id)) ids.add(id);
        }
      }
    }
    return ids;
  }

  /**
   * Removes the disk copies no waiting message refers to any more (it was sent, dropped or failed),
   * and those older than T3's sweep of pending uploads. Keeps the store as small as the waiting messages.
   */
  private pruneStagedCopies(): void {
    const stored = this.stagedStore.storedIds();
    if (stored.length === 0) return;
    const awaiting = this.stagedIdsAwaitingDelivery();
    const now = Date.now();
    for (const id of stored) {
      const createdAt = this.stagedStore.createdAt(id);
      if (awaiting.has(id) && createdAt !== null && now - createdAt <= STAGED_ATTACHMENT_MAX_AGE_MS) continue;
      this.stagedStore.remove(id);
    }
  }

  /** After a Hub restart: the uploads of the messages still waiting come back from disk, pinned. */
  private restoreStagedAttachments(): void {
    this.pruneStagedCopies();
    let restored = 0;
    for (const id of this.stagedIdsAwaitingDelivery()) {
      if (this.stagedAttachments.has(id)) continue;
      const staged = this.stagedStore.load(id);
      if (!staged) continue;
      this.stagedAttachments.set(id, staged);
      this.pinnedStagedAttachments.add(id);
      restored++;
    }
    if (restored > 0) console.log(`[hub] restored ${restored} staged attachment(s) of queued messages from disk`);
  }

  private dropStagedAttachment(attachmentId: string): void {
    this.pinnedStagedAttachments.delete(attachmentId);
    this.stagedAttachments.delete(attachmentId);
    for (const map of [this.stagedUploadTokens, this.stagedAssetTokens]) {
      for (const [token, id] of map) if (id === attachmentId) map.delete(token);
    }
  }

  /** Forgets staged uploads never sent, after a day as T3 does (and unfinished ones once their URL expired). */
  private sweepStagedAttachments(): void {
    const now = Date.now();
    for (const staged of this.stagedAttachments.values()) {
      if (this.pinnedStagedAttachments.has(staged.id)) continue;
      const stale = staged.bytes ? now - staged.createdAt > STAGED_ATTACHMENT_MAX_AGE_MS : staged.expiresAt <= now;
      if (stale) this.dropStagedAttachment(staged.id);
    }
  }

  /**
   * `failLost`: a staged id the Hub no longer holds fails the replay (`StagedAttachmentLostError`)
   * instead of passing an id the VM does not know: for messages the Hub kept across a restart (held
   * messages, a booting chat's first message). A direct send passes it on, as before.
   */
  private async replayStagedAttachmentsInPayload(
    sb: HubSandboxRecord,
    bridge: HubVmBridge,
    payload: Record<string, unknown>,
    opts: { failLost?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const msg =
      (payload.initialMessage as Record<string, unknown> | undefined) ??
      (Array.isArray(payload.attachments) ? payload : undefined);
    if (!msg || !Array.isArray(msg.attachments) || msg.attachments.length === 0) return payload;

    const remapped = new Map<string, string>();
    const nextAttachments: unknown[] = [];

    for (const rawAtt of msg.attachments) {
      if (!rawAtt || typeof rawAtt !== "object") {
        nextAttachments.push(rawAtt);
        continue;
      }
      const att = rawAtt as Record<string, unknown>;
      const id = typeof att.id === "string" ? att.id : "";
      const staged = this.stagedAttachments.get(id);
      if (!staged || !staged.bytes) {
        // An id only the Hub knows would reach the VM as an unknown attachment: fail it here, clearly
        if (opts.failLost && isHubStagedAttachmentId(id)) throw new StagedAttachmentLostError(typeof att.name === "string" ? att.name : id);
        nextAttachments.push(att);
        continue;
      }
      // Same request the client made (type included, so a file is stored as a file), then the bytes
      const created = await bridge.callUnary("attachments.createUploadUrl", replayUploadRequest(staged));
      const res = (created._tag === "Success" ? created.value : null) as { attachmentId?: string; relativeUrl?: string } | null;
      if (!res?.attachmentId || !res.relativeUrl) {
        const reason = created._tag === "Success" ? "no upload URL" : formatRpcFailure(created.cause);
        throw new Error(`Attachment '${staged.name}' could not be sent to the chat's VM: ${reason}`);
      }
      const upload = await fetch(`${sb.upstreamUrl}${res.relativeUrl}`, {
        method: "POST",
        headers: {
          ...(sb.upstreamHeaders ?? {}),
          "content-type": staged.mimeType,
          "content-length": String(staged.bytes.byteLength),
        },
        body: Buffer.from(staged.bytes),
      });
      await upload.body?.cancel();
      if (!upload.ok) {
        throw new Error(`Attachment '${staged.name}' could not be sent to the chat's VM: upload rejected (${upload.status})`);
      }
      remapped.set(id, res.attachmentId);
      this.attachmentToSandbox.set(res.attachmentId, sb.sandboxId);
      this.dropStagedAttachment(id);
      nextAttachments.push({ ...att, id: res.attachmentId });
    }

    if (remapped.size === 0) return payload;
    let serialized = JSON.stringify({ ...payload, ...(payload.initialMessage ? { initialMessage: { ...msg, attachments: nextAttachments } } : { attachments: nextAttachments }) });
    for (const [oldId, newId] of remapped) {
      serialized = serialized.replaceAll(oldId, newId);
    }
    return JSON.parse(serialized) as Record<string, unknown>;
  }

  /** Spawn a brand-new Boat VM dedicated to a single chat thread. */
  async spawnSandboxForThread(
    projectKey: string,
    threadId: string,
    onProgress?: (update: { sandboxId?: string | null; phase?: HubSandboxPhase; step: string }) => void,
  ): Promise<HubSandboxRecord> {
    const existingPromise = this.inFlightSpawns.get(threadId);
    if (existingPromise) return existingPromise;

    const existingSbId = this.threadToSandbox.get(threadId);
    if (existingSbId) {
      const sb = this.state.getHubSandbox(existingSbId);
      if (sb && sb.phase === "running") return sb;
    }

    const promise = this.doSpawnSandboxForThread(projectKey, threadId, onProgress).finally(() => {
      this.inFlightSpawns.delete(threadId);
    });
    this.inFlightSpawns.set(threadId, promise);
    return promise;
  }

  private async doSpawnSandboxForThread(
    projectKey: string,
    threadId: string,
    onProgress?: (update: { sandboxId?: string | null; phase?: HubSandboxPhase; step: string }) => void,
  ): Promise<HubSandboxRecord> {
    const allProjects = this.state.getAllProjects(this.config);
    const project = allProjects[projectKey];
    if (!project) throw new Error(`Unknown project "${projectKey}"`);
    const hub = this.state.ensureHub(this.config.hub?.label ?? "Boat", Object.keys(allProjects));
    const hubProjectId = hub.projectIds[projectKey] ?? randomUUID();
    if (!hub.projectIds[projectKey]) {
      this.state.updateHub((h) => {
        h.projectIds[projectKey] = hubProjectId;
      });
    }
    // Reserve in launch order. Capacity checks, snapshot lookups and VM creation can finish out of order.
    const checkoutAttempt = this.state.reserveHubGitCheckoutAttempt();
    const limitErr = await this.ensureHubCapacityForLaunch();
    if (limitErr) {
      throw new Error(limitErr);
    }

    this.state.beginHubGitCheckoutAttempt(hubProjectId, checkoutAttempt);

    // Per-phase boot times, logged when the VM is ready or fails
    const phaseMs: Record<string, number> = {};
    const spawnStartedAt = Date.now();
    let phaseStartedAt = spawnStartedAt;
    const lap = (phase: string) => {
      const now = Date.now();
      phaseMs[phase] = now - phaseStartedAt;
      phaseStartedAt = now;
    };
    /** Phases that overlap the sequential ones above (Klav runs during upload and sync). */
    const parallelMs: Record<string, number> = {};
    const timings = () =>
      `${[
        ...Object.entries(phaseMs).map(([k, v]) => `${k}=${v}ms`),
        ...Object.entries(parallelMs).map(([k, v]) => `${k}=${v}ms(parallel)`),
      ].join(" ")} total=${Date.now() - spawnStartedAt}ms`;

    const supportsSnapshots = hasCapability(this.boat, "snapshots") && typeof this.boat.listSnapshots === "function";
    let snapshotToUse: string | undefined = supportsSnapshots ? project.snapshot : undefined;
    let effectiveProject: ProjectConfig = effectiveProjectConfig(project, hub.projectOverrides?.[projectKey]);
    let fallbackCloning = false;
    if (supportsSnapshots) {
      let snapshots = await this.boat.listSnapshots!();
      if (
        !snapshots.includes(project.snapshot) &&
        "invalidateSnapshotCache" in this.boat &&
        typeof (this.boat as { invalidateSnapshotCache?: () => void }).invalidateSnapshotCache === "function"
      ) {
        (this.boat as { invalidateSnapshotCache: () => void }).invalidateSnapshotCache();
        snapshots = await this.boat.listSnapshots!();
      }
      if (!snapshots.includes(project.snapshot)) {
        if (snapshots.includes(this.config.boat.baseSnapshot) && project.bakeCmd) {
          snapshotToUse = this.config.boat.baseSnapshot;
          fallbackCloning = true;
          effectiveProject = {
            ...effectiveProject,
            bootCmd: projectBakeCommand(project, project.bakeCmd, true),
          };
        } else if (!this.boat.pool) {
          // A pool boots without the snapshot where it is missing (its backend may just be down)
          throw new Error(`Golden snapshot "${project.snapshot}" does not exist yet. Run \`sentinel bake ${projectKey}\` first.`);
        }
      }
    } else if (project.bakeCmd) {
      fallbackCloning = true;
      effectiveProject = {
        ...effectiveProject,
        bootCmd: projectBakeCommand(project, project.bakeCmd, true),
      };
    }

    const size = project.size ?? this.config.boat.defaultSize;
    const shortThread = threadId.replace(/[^a-z0-9]/gi, "").slice(0, 6).toLowerCase() || "chat";
    const sandboxName = `${this.config.boat.sandboxPrefix}hub-${shortThread}-${Date.now().toString(36)}`;
    const watchdogSecret = randomToken(32);
    const llmToken = hasAnyLlmProxy(this.config) ? `t3llm_${randomToken(24)}` : null;
    const mcpToken = this.config.mcpProxy ? `t3mcp_${randomToken(24)}` : null;
    const checkoutKlavProject = effectiveProjectKlav(this.config.klav, effectiveProject);
    const checkoutGitProfile =
      this.config.klav?.mode === "proxy"
        ? resolveKlavRouting(this.config.klav, checkoutKlavProject ?? undefined).gitProfile ?? null
        : null;
    const requiresKlavCheckoutProof = this.config.klav?.mode === "proxy" && checkoutKlavProject !== null;
    const checkoutFingerprint = gitCheckoutFingerprint({
      projectKey,
      projectId: hubProjectId,
      repo: effectiveProject.repo,
      workdir: effectiveProject.workdir,
      gitProfile: checkoutGitProfile,
      syncEnabled: project.syncToRemoteOnStart !== false,
    });
    // Git evidence and its Klav attribution decision are committed in one state write. The two
    // operations finish asynchronously, but neither half is persisted by itself; when exact proof
    // is unavailable the outcome is still recorded with no attribution rather than guessed.
    let checkoutOutcome: GitCheckoutOutcome | null = null;
    // undefined waits for this boot's proxy, null is a final decision without attribution.
    let checkoutKlavSandboxId: string | null | undefined = requiresKlavCheckoutProof ? undefined : null;
    const flushGitCheckout = () => {
      if (!checkoutOutcome || checkoutKlavSandboxId === undefined) return;
      this.state.recordHubGitCheckout(projectKey, hubProjectId, checkoutFingerprint, checkoutAttempt, checkoutOutcome, checkoutKlavSandboxId);
    };
    const recordGitCheckout = (outcome: GitCheckoutOutcome) => {
      checkoutOutcome = outcome;
      flushGitCheckout();
    };
    const settleCheckoutBinding = (value?: string) => {
      if (checkoutKlavSandboxId !== undefined) return;
      checkoutKlavSandboxId = isKlavSandboxId(value) ? value : null;
      flushGitCheckout();
    };

    let sandboxId: string | null = null;
    let klavAgentName: string | null = null;
    let klavTask: Promise<unknown> | null = null;
    const setupStartedAt = new Date().toISOString();
    let setupSeq = 0;
    const emitStage = (
      activeStage: "fetch" | "checkout" | "setup-script" | "agent" | "done" | "failed",
      detail: string,
      percent: number,
      errorMsg: string | null = null,
    ) => {
      const now = new Date().toISOString();
      const order: Array<"fetch" | "checkout" | "submodules" | "setup-script" | "agent"> = [
        "fetch",
        "checkout",
        "submodules",
        "setup-script",
        "agent",
      ];
      const activeIdx =
        activeStage === "done"
          ? order.length
          : activeStage === "failed"
            ? Math.max(0, order.indexOf("setup-script"))
            : order.indexOf(activeStage);
      const stages: WorktreeSetupStageState[] = order.map((id, idx) => {
        if (id === "submodules") {
          return {
            id,
            status: activeIdx > idx ? "skipped" : "pending",
            startedAt: null,
            endedAt: activeIdx > idx ? now : null,
            percent: null,
            detail: null,
            tail: [],
          };
        }
        if (activeStage === "done" || idx < activeIdx) {
          return {
            id,
            status: "done",
            startedAt: setupStartedAt,
            endedAt: now,
            percent: 100,
            detail: idx === activeIdx - 1 ? detail.slice(0, 200) : null,
            tail: [],
          };
        }
        if (activeStage === "failed" && idx === activeIdx) {
          return {
            id,
            status: "failed",
            startedAt: setupStartedAt,
            endedAt: now,
            percent,
            detail: detail.slice(0, 200),
            tail: errorMsg ? [errorMsg.slice(0, 400)] : [],
          };
        }
        if (idx === activeIdx) {
          return {
            id,
            status: "running",
            startedAt: now,
            endedAt: null,
            percent,
            detail: detail.slice(0, 200),
            tail: [detail.slice(0, 400)],
          };
        }
        return {
          id,
          status: "pending",
          startedAt: null,
          endedAt: null,
          percent: null,
          detail: null,
          tail: [],
        };
      });
      this.publishWorktreeSetup(threadId, {
        threadId,
        phase: activeStage === "done" ? "done" : activeStage === "failed" ? "failed" : "running",
        startedAt: setupStartedAt,
        endedAt: activeStage === "done" || activeStage === "failed" ? now : null,
        branch: null,
        baseRef: snapshotToUse ?? null,
        worktreePath: effectiveProject.workdir,
        setupScript: null,
        stages,
        error: errorMsg ? errorMsg.slice(0, 1000) : null,
        sequence: ++setupSeq,
      });
    };

    try {
      const notifyProgress = (phase: HubSandboxPhase, step: string) => {
        onProgress?.({ sandboxId, phase, step });
      };
      emitStage("fetch", `Creating ${this.boat.name} VM (${size}) from ${snapshotToUse ?? "base image"}...`, 15);
      notifyProgress("booting", `Creating ${this.boat.name} VM (${size}) from ${snapshotToUse ?? "base image"}...`);
      console.log(
        `[hub] spawning fresh VM ${sandboxName} via ${this.boat.name} for project="${projectKey}" thread=${threadId} (snapshot=${snapshotToUse ?? "base-image"})`,
      );
      lap("prepare");
      // The reaper deletes prefixed VMs it doesn't know; hold it off until create() returns the ID
      const pendingCreate = `pending-create:${sandboxName}`;
      this.lifecycle.trackInFlightSandbox(pendingCreate);
      try {
        sandboxId = await createProjectSandbox(
          this.boat,
          projectKey,
          {
            ...createSandboxOptionsForProject(sandboxName, size, snapshotToUse, effectiveProject),
            // Chats another environment delegated here over a peer link
            ...(this.boat.pool && this.delegatedFromOf(threadId) ? { labels: { [POOL_ROLE_LABEL]: "subagent" } } : {}),
          },
        );
      } finally {
        this.lifecycle.untrackInFlightSandbox(pendingCreate);
      }
      this.lifecycle.trackInFlightSandbox(sandboxId);
      const traits = sandboxTraits(this.boat, sandboxId);
      const coldPoolBoot = this.boat.pool?.bootedWithoutSnapshot(sandboxId) === true;
      if (coldPoolBoot) {
        snapshotToUse = undefined;
        if (project.bakeCmd) {
          fallbackCloning = true;
          effectiveProject = { ...effectiveProject, bootCmd: projectBakeCommand(project, project.bakeCmd, true) };
        }
      }
      lap("create");
      await this.lifecycle.materializeSyncCacheInSandbox(sandboxId);

      const klavProject = checkoutKlavProject;
      if (klavProject && this.klav) {
        emitStage("checkout", `VM ${sandboxId} created — attaching zero-trust Klav proxy...`, 40);
        notifyProgress("booting", `VM ${sandboxId} created — attaching zero-trust Klav proxy...`);
        // Runs alongside the file upload and repo sync; provisioning waits for it before T3 starts
        const klavStartedAt = Date.now();
        const scope = {
          ...klavGitScope(this.config, effectiveProject),
          ...(!supportsSnapshots || coldPoolBoot ? { ensureForwarder: true } : {}),
        };
        klavTask = this.klav.provisionForSandbox(this.boat, sandboxId, klavProject, undefined, scope).then(
          (prov) => {
            klavAgentName = prov.agentName;
            settleCheckoutBinding(prov.klavSandboxId);
            parallelMs.klav = Date.now() - klavStartedAt;
            return prov;
          },
          (err) => {
            settleCheckoutBinding();
            throw err;
          },
        );
        // Its rejection surfaces through provisioning (or the failure path below), never unhandled
        klavTask.catch(() => {});
      } else {
        emitStage("checkout", `VM ${sandboxId} created — preparing workspace...`, 40);
        notifyProgress("booting", `VM ${sandboxId} created — preparing workspace...`);
      }
      if (!klavTask) settleCheckoutBinding();

      emitStage(
        "setup-script",
        fallbackCloning
          ? `Cloning ${projectKey} & starting T3 Code inside ${sandboxId}...`
          : `Starting T3 Code server & watchdog inside ${sandboxId}...`,
        68,
      );
      notifyProgress(
        fallbackCloning ? "cloning" : "starting_t3",
        fallbackCloning
          ? `Cloning ${projectKey} & starting T3 Code inside ${sandboxId}...`
          : `Starting T3 Code server & watchdog inside ${sandboxId}...`,
      );
      const autoKillRunaway = resolveAutoKillRunawayConfig(this.config, effectiveProject) ?? false;
      const autoGrowDisk = resolveAutoGrowDiskConfig(this.config, effectiveProject, traits);
      const selfLinked = this.selfLink.wantedFor([threadId]);
      const sharesPeers = this.sharedPeers.wantedFor([threadId]);
      const provisioned = await this.lifecycle.provisionStandaloneVm({
        sandboxId,
        watchdogSlotKey: `hub:${sandboxId}`,
        environmentId: hub.environmentId,
        label: hub.label,
        projectName: projectKey,
        project: effectiveProject,
        watchdogSecret,
        llmToken,
        mcpToken,
        mintToken: true,
        injectProviderSessions: true,
        installProviderRuntimes: !supportsSnapshots || coldPoolBoot,
        // A fallback clone is already fresh; a project snapshot is as old as its bake
        syncRepoToRemote:
          !fallbackCloning &&
          project.kind !== "scratch" &&
          project.kind !== "local" &&
          project.syncToRemoteOnStart !== false,
        onGitCheckout: recordGitCheckout,
        ...(fallbackCloning ? { coldBakeBoot: true } : {}),
        autoUpsize: this.autoUpsizeConfigForSize(projectKey, size),
        autoKillRunaway,
        autoGrowDisk,
        ...(selfLinked ? { selfLink: this.selfLink.forwarderConfig(this.publicOrigin) } : {}),
        ...(sharesPeers ? { sharedPeers: this.sharedPeers.forwarderConfig(this.publicOrigin) } : {}),
        installDevinAuthOpener: true,
        ...(klavTask ? { beforeBoot: klavTask } : {}),
      });

      if (provisioned.gitCheckout) {
        recordGitCheckout(provisioned.gitCheckout);
      } else if (fallbackCloning) {
        // A cold bake/boot command may clone successfully, but its success carries no validated Git ref.
        recordGitCheckout({ status: "unverified", reason: "fallback-clone-unverified" });
      } else if (project.kind === "scratch" || project.kind === "local") {
        recordGitCheckout({ status: "skipped", reason: "not-a-repository" });
      } else if (project.syncToRemoteOnStart === false) {
        recordGitCheckout({ status: "skipped", reason: "sync-disabled" });
      } else {
        recordGitCheckout({ status: "failed", reason: "no-result" });
      }

      lap("provision");
      // Upload, sync and the Klav wait run inside provisioning: report each as its own phase, in boot order,
      // and keep `provision` for the rest (.env, bootCmd, provision-base.sh). `klav` overlaps upload and
      // sync, so it is logged apart as a parallel phase
      let provisionRestMs = phaseMs.provision ?? 0;
      delete phaseMs.provision;
      const inner: Array<[string, number | undefined]> = [
        ["upload", provisioned.uploadMs],
        ["sync", provisioned.repoSyncMs],
        ["klav-wait", provisioned.klavWaitMs || undefined],
      ];
      for (const [phase, ms] of inner) {
        if (ms === undefined) continue;
        phaseMs[phase] = ms;
        provisionRestMs -= ms;
      }
      phaseMs.provision = provisionRestMs;
      if (!provisioned.upstreamToken) {
        throw new Error(`T3 server inside ${sandboxId} returned no upstreamToken`);
      }

      emitStage("agent", `Connecting live stream to VM ${sandboxId}...`, 90);
      const endpoint = await this.boat.exposePort(sandboxId, 3773, {
        visibility: resolveProviderPortVisibility(this.config),
      });
      const vmProjectId = await ensureT3Project(
        endpoint.url,
        provisioned.upstreamToken,
        effectiveProject.title ?? projectKey,
        effectiveProject.workdir,
        endpoint.headers,
      );
      lap("expose");
      const now = new Date().toISOString();

      const record: HubSandboxRecord = {
        sandboxId,
        project: projectKey,
        hubProjectId,
        vmProjectId,
        snapshot: snapshotToUse ?? "base-image",
        size,
        upstreamUrl: endpoint.url,
        upstreamHeaders: endpoint.headers ?? null,
        upstreamToken: provisioned.upstreamToken,
        watchdogSecret,
        llmToken,
        mcpToken,
        klavAgentName,
        autoKillRunaway,
        sleepAfterSecs: this.lifecycle.sleepAfterSecsFor(sandboxId),
        t3Version: provisioned.t3Version ?? null,
        ...(provisioned.syncManifest ? { syncManifest: provisioned.syncManifest } : {}),
        ...(selfLinked ? { selfLink: this.selfLink.newRecord() } : {}),
        ...(sharesPeers ? { sharedPeers: this.sharedPeers.newRecord() } : {}),
        threadIds: [threadId],
        worktreePaths: [],
        phase: "running",
        createdAt: now,
        lastActiveAt: now,
        lastHeartbeatAt: now,
        sleepingSince: null,
        sleepReason: null,
      };

      const injected = provisioned.injectedProviderSessions ?? [];
      // The VM already holds the stored copy: its first `authenticated` report needs no re-read
      this.lifecycle.providerSessions.markInjected(sandboxId, injected);
      this.state.setHubSandbox(record);
      this.threadToSandbox.set(threadId, sandboxId);
      this.attachBridge(record);
      const spawnBridge = this.bridges.get(sandboxId)!;
      await spawnBridge.waitUntilOpen(20_000);
      lap("bridge");
      await this.projectsWorkspace.replayProjectMutation(record, spawnBridge);
      await this.settingsReplayDone(sandboxId);
      lap("settings");
      // Alongside the chat's first turn: never adds to its boot
      if (selfLinked) void this.selfLink.connect(sandboxId);
      if (sharesPeers) void this.sharedPeers.connect(sandboxId);
      // T3 may still report the status it probed before the sign-in was placed; re-check in the background
      for (const instanceId of injected) this.refreshInjectedProvider(sandboxId, instanceId);

      const sync = provisioned.repoSync;
      emitStage(
        "done",
        sync?.status === "synced"
          ? `Boat VM ${sandboxId} (${size}) ready on origin/${sync.branch} (${sync.to.slice(0, 7)})`
          : sync?.status === "failed"
            ? `Boat VM ${sandboxId} (${size}) ready, but the repo could not be updated from origin (${sync.reason}): this chat starts on the snapshot's code`
            : `Boat VM ${sandboxId} (${size}) ready`,
        100,
      );
      console.log(`[hub] sandbox ${sandboxId} ready for thread=${threadId} (project=${projectKey}): ${timings()}`);
      return record;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[hub] VM boot for thread=${threadId} failed after ${timings()}`);
      emitStage("failed", `Boat VM boot failed`, 100, msg);
      // Klav may still be running (the upload failed first): let it settle so the agent it made is revoked.
      // If boot failed before provisioning could even start, that absent proof is also a terminal decision.
      if (klavTask) await klavTask.catch(() => {});
      else settleCheckoutBinding();
      if (!checkoutOutcome) {
        // The fresh boot produced no Git evidence at all (for example upload or Klav failed before the sync).
        // Do not leave an older success standing as if it described this attempt. When Klav proof is
        // required but missing, this local failure is recorded without attribution.
        recordGitCheckout({ status: "failed", reason: "no-result" });
      }
      if (sandboxId) {
        this.state.removeHubSandbox(sandboxId);
        this.state.queueDelete(sandboxId, "hub-failed-spawn", klavAgentName);
        void this.lifecycle.reaperTick();
      } else if (klavAgentName && this.klav) {
        await this.klav.revokeForSandbox(klavAgentName).catch(() => {});
      }
      throw err;
    } finally {
      if (sandboxId) {
        this.lifecycle.untrackInFlightSandbox(sandboxId);
      }
    }
  }

  private async resolveSandboxForThread(threadId: string): Promise<HubSandboxRecord> {
    // A chat answered before its VM was ready: wait until the thread exists there (or fail with its error)
    const pending = this.pendingThreads.get(threadId);
    if (pending) await pending.ready;

    const inFlight = this.inFlightSpawns.get(threadId);
    if (inFlight) return inFlight;

    const sandboxId = this.threadToSandbox.get(threadId);
    if (!sandboxId) {
      throw new Error(`No Boat sandbox found for thread "${threadId}"`);
    }
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb) {
      this.threadToSandbox.delete(threadId);
      throw new Error(`Sandbox "${sandboxId}" no longer exists`);
    }
    // Mid-sleep the record still says running, but its bridge and Klav sandbox are gone: wake it again
    if (sb.phase === "sleeping" || this.inFlightSleeps.has(sandboxId)) {
      return this.wakeHubSandbox(sandboxId);
    }
    if (sb.phase !== "running") {
      throw new Error(`Sandbox "${sandboxId}" is ${sb.phase}`);
    }
    return sb;
  }

  /** Listens to wake transitions (start, success, failure) of sleeping chat VMs; returns an unsubscribe. */
  onWakeTransition(listener: HubWakeListener): () => void {
    this.wakeListeners.add(listener);
    return () => this.wakeListeners.delete(listener);
  }

  private emitWake(event: HubWakeEvent): void {
    for (const listener of this.wakeListeners) {
      try {
        listener(event);
      } catch (err) {
        console.warn(`[hub] wake listener failed: ${redactForLog(err)}`);
      }
    }
  }

  /** Resolved watchdog auto-upsize thresholds for a VM, unless disabled or already at the target size. */
  private autoUpsizeConfigForSize(projectName: string, currentSize: string) {
    const project = this.state.getAllProjects(this.config)[projectName];
    const resolved = resolveAutoUpsizeConfig(this.config, project);
    return resolved && resolved.to !== currentSize ? resolved : null;
  }

  /** Klav settings of a project whose VMs get a fresh proxy sandbox on every wake; `null` otherwise. */
  private klavProxyProject(projectName: string): ProjectKlavConfig | null {
    if (this.config.klav?.mode !== "proxy" || !this.klav) return null;
    return effectiveProjectKlav(this.config.klav, this.state.getAllProjects(this.config)[projectName]);
  }

  async wakeHubSandbox(sandboxId: string): Promise<HubSandboxRecord> {
    const existing = this.inFlightWakes.get(sandboxId);
    if (existing) return existing;

    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb) throw new Error(`Unknown hub sandbox "${sandboxId}"`);
    if (sb.phase === "running") return sb;
    if (sb.parkedAt && this.autoArchiveOnLimit) {
      await this.ensureHubCapacityForLaunch(sandboxId);
    }
    const refusal = this.wakeRefusal(sb);
    if (refusal) throw refusal;

    const promise = this.doWakeHubSandbox(sandboxId).finally(() => {
      this.inFlightWakes.delete(sandboxId);
      const after = this.state.getHubSandbox(sandboxId);
      if (after?.phase === "running" && !after.parkedAt) this.adoptThreadBoundQuietStreams(sandboxId);
    });
    this.inFlightWakes.set(sandboxId, promise);
    return promise;
  }

  /** Why a wake of this sleeping VM would be refused before it starts (no resume, no backoff); null if it can start. */
  private wakeRefusal(sb: HubSandboxRecord): Error | null {
    // During the cooldown after a failed wake: no resume, no Klav sandbox, no log line
    const failure = sb.wakeFailure;
    if (failure && Date.parse(failure.retryAfter) > Date.now()) {
      return new HubWakeCooldownError(sb.sandboxId, failure.step, failure.reason, failure.retryAfter);
    }
    // A parked VM takes a place under the limit again; with none free, no wake starts (and no backoff)
    if (sb.parkedAt) {
      const max = this.config.hub?.maxSandboxes ?? 10;
      const active = this.activeSandboxCount();
      if (active >= max) {
        return new HubParkedCapacityError(
          `Hub sandbox limit reached (${active}/${max}): this settled chat's VM can wake once another chat is settled or archived.`,
        );
      }
    }
    return null;
  }

  /**
   * Waits until the provider no longer reports the VM `stopping` (CLI) or `archiving` (REST API). Boat's `stop`
   * returns while the VM is still being snapshotted (7–15 s via the CLI, minutes via the API for a big disk), and a
   * `resume` in that window fails with `sandbox_stopping`.
   * Returns at once when the VM is past that or `info` fails; throws once `stopSettleTimeoutMs` passes.
   */
  private async waitForSandboxStopped(sandboxId: string): Promise<void> {
    const deadline = Date.now() + this.stopSettleTimeoutMs;
    for (;;) {
      const info = await this.boat.info(sandboxId).catch(() => null);
      if (info?.state !== "stopping" && info?.state !== "archiving") return;
      if (Date.now() >= deadline) {
        throw new Error(`Sandbox ${sandboxId} is still stopping after ${Math.round(this.stopSettleTimeoutMs / 1000)}s`);
      }
      await Bun.sleep(this.stopSettlePollMs);
    }
  }

  /** The original size to restore on wake, when this record is an automatic upsize and the provider sizes on resume. */
  private autoUpsizeRevertSize(sb: HubSandboxRecord, project: ProjectConfig | undefined): string | null {
    if (!sandboxTraits(this.boat, sb.sandboxId).appliesSizeOnResume || this.upsizeProgress.has(sb.sandboxId) || !sb.upsizedFrom) return null;
    if (sb.upsizedBy) return sb.upsizedBy === "auto" ? sb.upsizedFrom : null;
    const upsize = resolveAutoUpsizeConfig(this.config, project);
    return upsize?.to === sb.size ? sb.upsizedFrom : null;
  }

  /** `resume`, retried once after the VM finishes stopping when Boat refused it with `sandbox_stopping`. */
  private async resumeAfterStop(sandboxId: string, size: string): Promise<ResumeResult> {
    const resume = this.boat.resume!.bind(this.boat);
    try {
      return await resume(sandboxId, size);
    } catch (err) {
      if (!isSandboxStoppingError(err)) throw err;
      console.log(`[hub] sandbox ${sandboxId} is still stopping; resuming once it has stopped`);
      await this.waitForSandboxStopped(sandboxId);
      return resume(sandboxId, size);
    }
  }

  private async doWakeHubSandbox(sandboxId: string): Promise<HubSandboxRecord> {
    // A sleep still releasing Klav or pausing must finish before the resume
    await this.inFlightSleeps.get(sandboxId)?.catch(() => {});
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb) throw new Error(`Unknown hub sandbox "${sandboxId}"`);
    if (sb.phase === "running") return sb;

    const traits = sandboxTraits(this.boat, sandboxId);
    if (!hasCapability(traits, "pause") || !this.boat.resume) {
      throw new Error(`Provider "${traits.name}" does not support pause/resume`);
    }

    this.clearPauseRetry(sandboxId);
    this.clearAsleepDelete(sandboxId);
    this.emitWake({ type: "wake-start", sandboxId, threadIds: [...sb.threadIds] });
    console.log(`[hub] waking sleeping sandbox ${sandboxId} (${sb.project})`);
    const project = this.state.getAllProjects(this.config)[sb.project];
    const effectiveProject = project ? effectiveProjectConfig(project, this.state.getHub()?.projectOverrides?.[sb.project]) : undefined;
    let step = "resume";
    let resumed = false;
    let newKlavSandbox: string | null = null;
    try {
      const revertToSize = this.autoUpsizeRevertSize(sb, project);
      let resumeSize = sb.size;
      let res: ResumeResult;
      if (revertToSize) {
        try {
          res = await this.resumeAfterStop(sandboxId, revertToSize);
          resumeSize = revertToSize;
        } catch (err) {
          if (!isResumeRefusal(err)) throw err;
          console.warn(
            `[hub] sandbox ${sandboxId} could not resume at its original size ${revertToSize}; keeping auto-upsize ${sb.size}: ${redactForLog(err)}`,
          );
          res = await this.resumeAfterStop(sandboxId, sb.size);
        }
      } else {
        res = await this.resumeAfterStop(sandboxId, sb.size);
      }
      if (res === "data_expired" && sb.parkedAt) {
        // Boat dropped the parked VM early: the chat stays, read only
        const threadIds = [...sb.threadIds];
        const notice = expiredNoticeFor({ reason: "data-expired" }, this.parkedTtlMs);
        await this.expireParkedSandbox(sandboxId, "data-expired");
        console.warn(`[hub] wake of parked sandbox ${sandboxId} failed at step resume: its disk expired; its chat is read only`);
        this.emitWake({ type: "wake-failure", sandboxId, threadIds, step, reason: notice, retryAfter: null, attempts: 1 });
        throw new HubWakeFailedError(notice);
      }
      if (res === "data_expired") {
        const threadIds = [...sb.threadIds];
        await this.destroyHubSandbox(sandboxId, "data-expired");
        const reason = "Sandbox disk expired after 14 days stopped";
        console.warn(`[hub] wake of sandbox ${sandboxId} failed at step resume: ${reason}; sandbox destroyed`);
        this.emitWake({ type: "wake-failure", sandboxId, threadIds, step, reason, retryAfter: null, attempts: 1 });
        throw new HubWakeFailedError(reason);
      }
      if (resumeSize !== sb.size) {
        this.state.updateHubSandbox(sandboxId, (s) => {
          s.size = resumeSize;
          s.upsizedFrom = null;
          s.upsizedAt = null;
          s.upsizedBy = null;
        });
      }
      resumed = true;

      step = "provider-session-cleanup";
      await this.lifecycle.providerSessions.cleanupDanglingSessionsOnWake(sandboxId);
      step = "resume";

      await this.lifecycle.materializeSyncCacheInSandbox(sandboxId);
      await this.lifecycle.syncAgentFilesToSandbox(sandboxId, sb.syncManifest).catch((err) => {
        console.warn(
          `[sync-dirs] wake sync failed for ${sandboxId}; continuing wake with the sandbox's existing files: ${redactForLog(err)}`,
        );
      });
      let nextSyncManifest = this.state.getHubSandbox(sandboxId)?.syncManifest ?? sb.syncManifest;

      const klavProject = this.klavProxyProject(sb.project);
      let nextKlavAgent = sb.klavAgentName;
      if (klavProject && this.klav) {
        // Overlap revoking any stale local Klav proxy sandbox with releasing the remote VM forwarder
        step = "klav-forward-cleanup";
        const previous = sb.klavAgentName;
        const revokeTask = previous
          ? this.klav
              .revokeForSandbox(previous)
              .catch((err) => {
                console.warn(`[hub] Klav revoke of previous sandbox failed for ${sandboxId}: ${redactForLog(err)}`);
              })
              .then(() => {
                this.state.updateHubSandbox(sandboxId, (s) => {
                  if (s.klavAgentName === previous) s.klavAgentName = null;
                });
              })
          : Promise.resolve();
        await Promise.all([
          revokeTask,
          releaseVmForwarder(this.boat, sandboxId, { termTimeoutSecs: this.forwarderTermTimeoutSecs }),
        ]);
        step = "klav-provision";
        const scope = klavGitScope(this.config, effectiveProject);
        const prov = await this.klav.provisionForSandbox(this.boat, sandboxId, klavProject, undefined, scope);
        newKlavSandbox = prov.agentName;
        nextKlavAgent = prov.agentName;
      }

      const llmToken = hasAnyLlmProxy(this.config) ? `t3llm_${randomToken(24)}` : null;
      const mcpToken = this.config.mcpProxy ? `t3mcp_${randomToken(24)}` : null;
      const resolvedAutoUpsize = resolveAutoUpsizeConfig(this.config, project);
      const resolvedAutoKillRunaway = resolveAutoKillRunawayConfig(this.config, project) ?? false;
      const resolvedAutoGrowDisk = resolveAutoGrowDiskConfig(this.config, project, traits);
      const previousAutoKillRunaway = sb.autoKillRunaway ?? DEFAULT_AUTO_KILL_RUNAWAY;
      const autoKillRunawayChanged = JSON.stringify(previousAutoKillRunaway) !== JSON.stringify(resolvedAutoKillRunaway);
      // Sleep wipes the VM's tmpfs credential targets. Whenever the host has stored sessions or
      // Sentinel-hydrated ci-cache credentials, wake needs a provisioning pass even if no token or
      // watchdog setting changed, so tmpfs files exist before T3 serves provider status or runs shells.
      const needsProviderSessionRestore = this.lifecycle.providerSessions.listStored().length > 0;
      const resolvedWakeCiCache = resolveProjectCiCache(this.config, project, sb.project);
      const needsCiCacheRestore = !!(resolvedWakeCiCache?.url && resolvedWakeCiCache?.key);
      const selfLinked = this.selfLink.wantedFor(sb.threadIds);
      const sharesPeers = this.sharedPeers.wantedFor(sb.threadIds);
      const needsVmProvision = !!(
        // Brings the forwarders, or takes them away where the setting went off
        selfLinked ||
        sb.selfLink ||
        sharesPeers ||
        sb.sharedPeers ||
        llmToken ||
        mcpToken ||
        resolvedAutoUpsize ||
        resolvedAutoGrowDisk ||
        autoKillRunawayChanged ||
        this.lifecycle.sleepAfterSecsChanged(sandboxId, sb.sleepAfterSecs) ||
        needsProviderSessionRestore ||
        needsCiCacheRestore
      );
      const current = this.state.getHubSandbox(sandboxId) ?? sb;
      if (needsVmProvision) {
        step = "provision-vm";
        // syncDirs were refreshed before Klav/runtime settings; this pass only re-injects ephemeral boot state.
        const wakeProvisioned = await this.lifecycle.provisionStandaloneVm({
          sandboxId,
          watchdogSlotKey: `hub:${sandboxId}`,
          environmentId: this.state.ensureHub().environmentId,
          label: this.state.ensureHub().label,
          projectName: sb.project,
          project,
          watchdogSecret: sb.watchdogSecret,
          llmToken,
          mcpToken,
          mintToken: false,
          autoUpsize: !current.upsizedAt && resolvedAutoUpsize && resolvedAutoUpsize.to !== current.size ? resolvedAutoUpsize : null,
          autoKillRunaway: resolvedAutoKillRunaway,
          autoGrowDisk: resolvedAutoGrowDisk,
          ...(selfLinked ? { selfLink: this.selfLink.forwarderConfig(this.publicOrigin) } : {}),
          ...(sharesPeers ? { sharedPeers: this.sharedPeers.forwarderConfig(this.publicOrigin) } : {}),
          installDevinAuthOpener: true,
          skipSyncDirs: true,
          injectProviderSessions: true,
        });
        this.lifecycle.providerSessions.markInjected(sandboxId, wakeProvisioned.injectedProviderSessions ?? []);
        if (wakeProvisioned.t3Version) {
          this.state.updateHubSandbox(sandboxId, (current) => {
            current.t3Version = wakeProvisioned.t3Version;
          });
        }
      }

      step = "expose-port";
      const endpoint = await this.boat.exposePort(sandboxId, 3773, {
        visibility: resolveProviderPortVisibility(this.config),
      });
      const now = new Date().toISOString();
      const updated = this.state.updateHubSandbox(sandboxId, (s) => {
        s.upstreamUrl = endpoint.url;
        s.upstreamHeaders = endpoint.headers ?? null;
        s.llmToken = llmToken;
        s.mcpToken = mcpToken;
        s.klavAgentName = nextKlavAgent;
        s.autoKillRunaway = resolvedAutoKillRunaway;
        s.sleepAfterSecs = this.lifecycle.sleepAfterSecsFor(sandboxId);
        if (nextSyncManifest) s.syncManifest = nextSyncManifest;
        if (selfLinked && !s.selfLink) s.selfLink = this.selfLink.newRecord();
        if (sharesPeers) s.sharedPeers = { ...this.sharedPeers.newRecord(), links: s.sharedPeers?.links ?? [] };
        s.phase = "running";
        s.lastActiveAt = now;
        s.lastHeartbeatAt = now;
        s.sleepingSince = null;
        s.wakeFailure = null;
        s.unsavedWork = null; // the chat may change it from here on
      })!;
      // A woken VM has fresh processes: no CPU window or class from before it slept
      this.vmHealth.forget(sandboxId);
      this.unsavedWorkReports.delete(sandboxId);

      step = "bridge";
      this.attachBridge(updated);
      const wakeBridge = this.bridges.get(sandboxId)!;
      await wakeBridge.waitUntilOpen(this.wakeBridgeTimeoutMs);
      if (effectiveProject && !effectiveProject.repo) {
        // A scratch/local folder can have been renamed while the VM slept; T3 validates the target on replay.
        await this.boat.execOk(sandboxId, `mkdir -p ${shellQuote(effectiveProject.workdir)}`, 15).catch((err) => {
          console.warn(`[hub] could not create the scratch/local project folder on ${sandboxId}: ${redactForLog(err)}`);
        });
      }
      await this.projectsWorkspace.replayProjectMutation(updated, wakeBridge);
      step = "settings-replay";
      await this.settingsReplayDone(sandboxId);
      if (updated.selfLink) void this.selfLink.connect(sandboxId);
      if (updated.sharedPeers) void this.sharedPeers.connect(sandboxId);
      // Before anything else reaches the VM (held visits, held messages): what was recorded while it slept
      step = "queued-commands";
      await this.deliverQueuedCommands(sandboxId);
      if (this.state.getHubSandbox(sandboxId)?.parkedAt) {
        // Only a whole wake unparks: a failed one rolls the VM back to parked
        this.state.updateHubSandbox(sandboxId, (s) => {
          s.parkedAt = null;
        });
        this.unparkedAt.set(sandboxId, Date.now());
        console.log(`[hub] unparked sandbox ${sandboxId}; it counts toward the limit again`);
      }
      // Only a wake that reached a healthy bridge clears the pause reason; a bridge/settings failure
      // rolls the record back to sleeping with the reason that paused it still intact.
      this.state.updateHubSandbox(sandboxId, (s) => {
        s.sleepReason = null;
      });
      this.scheduleUsageHarvest(sandboxId, "wake");
      this.emitWake({ type: "wake-success", sandboxId, threadIds: [...updated.threadIds] });
      return this.state.getHubSandbox(sandboxId) ?? updated;
    } catch (err) {
      if (err instanceof HubWakeFailedError) throw err;
      const failure = await this.rollBackFailedWake(sandboxId, { step, resumed, newKlavSandbox, err });
      // Its chats may all be closed by commands recorded while it slept: the grace timer the wake cleared runs again
      if (this.state.getHubSandbox(sandboxId)?.queuedCommands?.length) {
        void this.closeSleepingSandboxIfDone(sandboxId, "failed wake with commands queued while asleep").catch(() => {});
      }
      throw new HubWakeFailedError(
        `Waking chat VM ${sandboxId} failed at ${failure.step} (${failure.reason}); next try after ${failure.retryAfter}`,
      );
    }
  }

  /**
   * Undoes a wake that failed after it started: no bridge, no Klav sandbox, no LLM token, the VM paused
   * again (or a pause retry scheduled), and a failure record that holds off the next wake.
   */
  private async rollBackFailedWake(
    sandboxId: string,
    ctx: { step: string; resumed: boolean; newKlavSandbox: string | null; err: unknown },
  ): Promise<HubWakeFailure> {
    const reason = redactForLog(ctx.err);
    this.bridges.get(sandboxId)?.stop();
    this.bridges.delete(sandboxId);
    this.media.closeSandbox(sandboxId, MEDIA_RETRY_CLOSE, "The chat's VM could not wake");
    this.invalidateSandboxNetworking(sandboxId);

    if (ctx.newKlavSandbox && this.klav) {
      await releaseVmForwarder(this.boat, sandboxId, { termTimeoutSecs: this.forwarderTermTimeoutSecs }).catch(() => {});
      await this.klav.revokeForSandbox(ctx.newKlavSandbox).catch((err) => {
        console.warn(`[hub] Klav revoke after failed wake failed for ${sandboxId}: ${redactForLog(err)}`);
      });
    }

    // A resume that threw may still have started the VM (or a previous failure left it running)
    const previous = this.state.getHubSandbox(sandboxId)?.wakeFailure;
    let needsPause = ctx.resumed || previous?.vmPaused === false;
    if (!needsPause) {
      const info = await this.boat.info(sandboxId).catch(() => null);
      needsPause = isLiveSandboxState(info?.state);
    }
    let vmPaused = !needsPause;
    if (needsPause && this.boat.pause) {
      try {
        await this.boat.pause(sandboxId);
        vmPaused = true;
      } catch {
        vmPaused = false;
      }
    }

    const nowMs = Date.now();
    const before = this.state.getHubSandbox(sandboxId);
    const attempts = (before?.wakeFailure?.attempts ?? 0) + 1;
    const failure: HubWakeFailure = {
      step: ctx.step,
      reason,
      at: new Date(nowMs).toISOString(),
      attempts,
      retryAfter: new Date(nowMs + wakeBackoffMs(attempts, this.wakeBackoffBaseMs, this.wakeBackoffMaxMs)).toISOString(),
      vmPaused,
    };
    const klavProxy = before ? this.klavProxyProject(before.project) !== null : false;
    const updated = this.state.updateHubSandbox(sandboxId, (s) => {
      s.phase = "sleeping";
      s.llmToken = null;
      s.mcpToken = null;
      if (klavProxy || s.klavAgentName === ctx.newKlavSandbox) s.klavAgentName = null;
      s.sleepingSince = s.sleepingSince ?? failure.at;
      s.wakeFailure = failure;
    });

    console.warn(
      `[hub] wake of sandbox ${sandboxId} failed at step ${failure.step} (attempt ${attempts}, VM ${vmPaused ? "paused" : "still running, pause retry scheduled"}, next try after ${failure.retryAfter}): ${reason}`,
    );
    if (!vmPaused) this.schedulePauseRetry(sandboxId);
    this.emitWake({
      type: "wake-failure",
      sandboxId,
      threadIds: [...(updated?.threadIds ?? [])],
      step: failure.step,
      reason,
      retryAfter: failure.retryAfter,
      attempts,
    });
    return failure;
  }

  /** Pauses a VM a failed wake left running; retries on its own until it is paused or woken. */
  private schedulePauseRetry(sandboxId: string, delayMs = this.pauseRetryMs): void {
    this.clearPauseRetry(sandboxId);
    const timer = setTimeout(() => {
      this.pauseRetries.delete(sandboxId);
      void this.retryPauseAfterFailedWake(sandboxId);
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.pauseRetries.set(sandboxId, timer);
  }

  private clearPauseRetry(sandboxId: string): void {
    const timer = this.pauseRetries.get(sandboxId);
    if (timer) clearTimeout(timer);
    this.pauseRetries.delete(sandboxId);
  }

  private async retryPauseAfterFailedWake(sandboxId: string): Promise<void> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || sb.phase !== "sleeping" || sb.wakeFailure?.vmPaused !== false || !this.boat.pause) return;
    if (this.inFlightWakes.has(sandboxId)) return;
    try {
      await this.boat.pause(sandboxId);
      this.state.updateHubSandbox(sandboxId, (s) => {
        if (s.wakeFailure) s.wakeFailure.vmPaused = true;
      });
      console.log(`[hub] paused sandbox ${sandboxId} left running by a failed wake`);
    } catch (err) {
      console.warn(`[hub] pause retry failed for ${sandboxId}: ${redactForLog(err)}`);
      this.schedulePauseRetry(sandboxId);
    }
  }

  /**
   * Removes a forgotten provider session's credential copies from currently running chat VMs. The
   * shell is constant-output and paths come only from validated static specs; every VM is bounded
   * independently and failures only warn because the local store has already been forgotten.
   */
  private async purgeProviderSessionFromRunningVms(instanceId: string): Promise<void> {
    const script = this.lifecycle.providerSessions.remoteForgetScript(instanceId);
    if (!script) return;
    const targets = this.state
      .listHubSandboxes()
      .filter((sb) => sb.phase === "running" && !this.destroyingSandboxes.has(sb.sandboxId))
      .map((sb) => sb.sandboxId);
    if (targets.length === 0) return;
    const results = await Promise.allSettled(targets.map((sandboxId) => this.boat.exec(sandboxId, script, 8)));
    const failed = results.filter((r) => r.status === "rejected" || (r.status === "fulfilled" && r.value.exitCode !== 0)).length;
    if (failed > 0) console.warn(`[sessions] remote credential purge for ${instanceId} failed on ${failed}/${targets.length} running VM(s)`);
  }

  /**
   * Best-effort live injection of a newly captured provider session into the Hub's other running VMs.
   * Bytes move only through file upload; the install script carries paths alone, places secrets in
   * tmpfs behind their expected symlink, shreds staging, and never restarts T3.
   */
  private async propagateProviderSessionToRunningVms(
    instanceId: string,
    sourceSandboxId: string,
    opts: { explicitSignIn: boolean },
  ): Promise<void> {
    // Providers use download support as the file-transfer capability marker: without it their upload
    // path may be exec-backed and must never carry credential bytes.
    if (typeof this.boat.download !== "function") return;
    const staged = this.lifecycle.providerSessions.stagedCredentialsFor(instanceId);
    const installScript = this.lifecycle.providerSessions.remoteInstallStagedScript(instanceId);
    if (staged.length === 0 || !installScript) return;

    const targets = this.state
      .listHubSandboxes()
      .filter((sb) => {
        if (sb.sandboxId === sourceSandboxId) return false;
        if (!sandboxTraits(this.boat, sb.sandboxId).canDownload) return false;
        if (sb.phase !== "running" || this.destroyingSandboxes.has(sb.sandboxId) || this.inFlightSleeps.has(sb.sandboxId)) {
          return false;
        }
        const authenticated = this.lifecycle.providerSessions.lastStatusOf(sb.sandboxId, instanceId) === "authenticated";
        if (!opts.explicitSignIn && authenticated) return false;
        if (opts.explicitSignIn && this.vmRunLoad(sb.sandboxId, instanceId).onInstance) return false;
        return !authenticated || opts.explicitSignIn;
      })
      .map((sb) => sb.sandboxId);
    if (targets.length === 0) return;

    const dirs = [...new Set(staged.map((cred) => cred.remoteDir))];
    const mkdirScript = [
      `mkdir -p ${dirs.map(provisionRemotePath).join(" ")}`,
      `chmod 700 ${provisionRemotePath("~/.t3-sentinel")} ${provisionRemotePath("~/.t3-sentinel/provider-sessions")} ${dirs.map(provisionRemotePath).join(" ")}`,
    ].join(" && ");

    const results = await Promise.allSettled(
      targets.map(async (sandboxId) => {
        await this.boat.execOk(sandboxId, mkdirScript, 10);
        for (const cred of staged) {
          await this.boat.upload(sandboxId, cred.localPath, cred.remotePath);
        }
        await this.boat.execOk(sandboxId, installScript, 20);
        // Before the refresh can report `authenticated`: this VM holds the stored copy, so observe()
        // must not capture it back and start a propagation loop.
        this.lifecycle.providerSessions.markInjected(sandboxId, [instanceId]);
        if (!this.vmRunLoad(sandboxId, instanceId).onInstance) this.refreshInjectedProvider(sandboxId, instanceId);
      }),
    );
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed > 0) {
      console.warn(`[sessions] live credential propagation for ${instanceId} failed on ${failed}/${targets.length} running VM(s)`);
    }
  }

  async sleepHubSandbox(
    sandboxId: string,
    opts: { park?: HubParkRequest; reason?: string; restoreSleepState?: HubSleepState; discardMemory?: boolean } = {},
  ): Promise<void> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb) return;
    if (sb.phase === "sleeping" && sb.wakeFailure?.vmPaused === false) {
      return this.retryPauseAfterFailedWake(sandboxId);
    }
    if (sb.phase !== "running") return;
    const traits = sandboxTraits(this.boat, sandboxId);
    if (!hasCapability(traits, "pause") || !this.boat.pause) {
      console.warn(`[hub] provider "${traits.name}" does not support pause; skipping idle sleep for ${sandboxId}`);
      return;
    }
    if (this.inFlightWakes.has(sandboxId)) return;
    const existing = this.inFlightSleeps.get(sandboxId);
    if (existing) return existing;
    const promise = this.doSleepHubSandbox(
      sandboxId,
      opts.park ?? null,
      opts.reason,
      opts.restoreSleepState ?? null,
      opts.discardMemory ?? false,
    ).finally(() => {
      this.inFlightSleeps.delete(sandboxId);
      const after = this.state.getHubSandbox(sandboxId);
      if (after?.phase === "running") {
        // It did not go to sleep (a park put off, a pause that failed): the VM still answers
        for (const threadId of after.threadIds) this.discardReadCache(threadId);
        this.handOffLocalVcsStreams(sandboxId);
      }
    });
    this.inFlightSleeps.set(sandboxId, promise);
    return promise;
  }

  private async doSleepHubSandbox(
    sandboxId: string,
    park: HubParkRequest | null,
    reason?: string,
    restoreSleepState: HubSleepState | null = null,
    discardMemory = false,
  ): Promise<void> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || sb.phase !== "running" || !this.boat.pause) return;
    const resolvedReason = restoreSleepState
      ? restoreSleepState.sleepReason
      : (reason ?? (park ? parkSleepReason(park) : IDLE_SLEEP_REASON));
    if (!park && !restoreSleepState) console.log(`[hub] pausing idle sandbox ${sandboxId} (${sb.project})`);
    if (park) {
      // Checked before caching every chat's history (a refused park should cost little)...
      const early = this.parkRefusal(sb, park, await this.readVmThreadRows(sandboxId));
      if (early) {
        console.log(`[hub] not parking ${sandboxId}: ${early} — trigger: ${park.trigger}`);
        return;
      }
    }
    // Opening a new bridge during pause would replay the shell and replace live chat
    // rows. With no active connection, salvage the VM's existing cache directly.
    const canScan = this.bridges.get(sandboxId)?.isOpen() || this.usageHarvests.has(sandboxId);
    const harvest = restoreSleepState ? null
      : canScan
        ? this.harvestHubSandboxUsage(sandboxId, { force: true })
        : this.persistUsageCaches(sandboxId, null).catch(err => {
            console.warn(`[hub] usage cache read of ${sandboxId} failed: ${redactForLog(err)}`);
            return false;
          });
    const wrappedHarvest = !restoreSleepState && this.bridges.get(sandboxId)?.isOpen()
      ? this.harvestHubSandboxWrapped(sandboxId, { existingBridgeOnly: true })
      : null;
    await this.cacheThreadProjections(sb).catch(() => {});
    if (park) {
      // ...and again last before the stop: a chat may have started meanwhile
      const refusal = this.parkRefusal(sb, park, await this.readVmThreadRows(sandboxId));
      if (refusal) {
        console.log(`[hub] not parking ${sandboxId}: ${refusal} — trigger: ${park.trigger}`);
        return;
      }
      // A parked chat is read from this copy only: without one, wait for the watchdog's next report
      const missing = this.openTopLevelThreads(sb).filter((tid) => !this.readProjectionCache(tid));
      const misses = (this.parkCacheMisses.get(sandboxId) ?? 0) + 1;
      if (missing.length > 0 && misses <= this.parkCacheRetries) {
        this.parkCacheMisses.set(sandboxId, misses);
        console.warn(`[hub] not parking ${sandboxId} yet: no copy of chat(s) ${missing.join(", ")} (try ${misses})`);
        return;
      }
      if (missing.length > 0) console.warn(`[hub] parking ${sandboxId} without a copy of chat(s) ${missing.join(", ")}`);
      this.parkCacheMisses.delete(sandboxId);
      console.log(`[hub] parking settled sandbox ${sandboxId} (${sb.project}) — trigger: ${park.trigger}`);
    }
    // Pausing freezes the VM but its `/dev/shm` is gone on the next boot: refresh the host copy now
    // so wake can stage the same sign-ins back into tmpfs. Bounded inside the session store.
    await this.lifecycle.providerSessions.captureBeforeSleep(sandboxId).catch((err) => {
      console.warn(`[sessions] pre-sleep credential capture failed for ${sandboxId}: ${redactForLog(err)}`);
    });
    // Last chance to read its Git work: a sleeping VM may be deleted to free a slot without waking it.
    // An upsize wakes the VM again at once, so it needs no copy.
    const unsavedWork = discardMemory ? null : await this.captureUnsavedWork(sb);

    // The scan and transfers already have their own deadlines. Cutting the scan
    // off at a shorter sleep timeout used to destroy the last chance to save it.
    const unused = !canScan && !sb.threadIds.length && !sb.usageCaptureFailed && !this.usageStore.load(sandboxId);
    const captured = harvest ? (await harvest || unused) : !sb.usageCaptureFailed;
    if (!captured) console.warn(`[hub] final usage read failed for ${sandboxId}; retry with usage-backfill before idle auto-archive`);
    if (wrappedHarvest) await wrappedHarvest.catch(() => false);

    this.terminals.handleBridgeLost(sandboxId);
    this.bridges.get(sandboxId)?.stop();
    this.bridges.delete(sandboxId);
    // A paused VM sends no close: end its media sockets here; the preview reconnects once it wakes
    this.media.closeSandbox(sandboxId, MEDIA_RETRY_CLOSE, "The chat's VM is asleep");
    this.invalidateSandboxNetworking(sandboxId);

    // No live credentials in a sleeping VM: stop the forwarder while its control socket still answers,
    // then end the Klav sandbox on the issuer side. The wake provisions a fresh one.
    if (this.klavProxyProject(sb.project) && this.klav) {
      await releaseVmForwarder(this.boat, sandboxId, { termTimeoutSecs: this.forwarderTermTimeoutSecs }).catch((err) => {
        console.warn(`[hub] klav-forward release before sleep failed for ${sandboxId}: ${redactForLog(err)}`);
      });
      const klavSandbox = sb.klavAgentName;
      if (klavSandbox) {
        // On failure the name stays, so the wake's revoke of a previous sandbox retries it
        const revoked = await this.klav.revokeForSandbox(klavSandbox).then(
          () => true,
          (err) => {
            console.warn(`[hub] Klav revoke before sleep failed for ${sandboxId}: ${redactForLog(err)}`);
            return false;
          },
        );
        if (revoked) {
          this.state.updateHubSandbox(sandboxId, (s) => {
            if (s.klavAgentName === klavSandbox) s.klavAgentName = null;
          });
        }
      }
    }

    // `discardMemory`: an upsize discards the VM's memory anyway, so the provider may skip saving it
    await (discardMemory ? this.boat.pause(sandboxId, { discardMemory: true }) : this.boat.pause(sandboxId));
    this.devinAuthCallbacks.clearSandbox(sandboxId);
    const now = new Date().toISOString();
    this.state.updateHubSandbox(sandboxId, (s) => {
      s.phase = "sleeping";
      s.llmToken = null;
      s.mcpToken = null; // immediately revoke LLM token while sleeping
      if (captured) delete s.usageCaptureFailed;
      else s.usageCaptureFailed = true;
      s.unsavedWork = unsavedWork;
      s.sleepingSince = restoreSleepState ? restoreSleepState.sleepingSince : now;
      s.sleepReason = resolvedReason;
      s.parkedAt = restoreSleepState ? restoreSleepState.parkedAt : park ? now : null;
    });
    // The record no longer holds its link tokens: streams it opened with them end now
    this.peerLinkHttp.pruneRevokedClients();
    this.sharedPeers.prune();
    this.announceStoppedRuns(sandboxId);
    for (const tid of sb.threadIds) this.mcp.notifyThreadChanged(tid);
  }

  /**
   * `pull: false` skips the teardown read of provider sign-ins (a VM that cannot be reached).
   * `saveWork`: a chat was closed on it, so a running VM's work is saved first (`captureUnsavedWork`).
   */
  async destroyHubSandbox(sandboxId: string, reason: string, opts: { pull?: boolean; saveWork?: boolean } = {}): Promise<void> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || this.destroyingSandboxes.has(sandboxId)) return;
    this.destroyingSandboxes.add(sandboxId);
    try {
      await this.doDestroyHubSandbox(sb, reason, opts.pull !== false, opts.saveWork === true);
    } finally {
      this.destroyingSandboxes.delete(sandboxId);
    }
  }

  private async doDestroyHubSandbox(sb: HubSandboxRecord, reason: string, pull: boolean, saveWork: boolean): Promise<void> {
    const sandboxId = sb.sandboxId;
    console.log(`[hub] destroying sandbox ${sandboxId} (project=${sb.project}, reason=${reason})`);

    // Best effort and bounded: usage and Wrapped history disappear with the VM, while the CLI may have
    // refreshed a provider token since it was captured. Run teardown reads in parallel.
    const usageHarvested = pull && sb.phase === "running" ? this.harvestHubSandboxUsage(sandboxId, { force: true }) : Promise.resolve(false);
    const wrappedHarvested = pull && sb.phase === "running" ? this.harvestHubSandboxWrapped(sandboxId) : Promise.resolve(false);
    if (pull && sb.phase === "running") {
      await this.lifecycle.providerSessions.pullBeforeDestroy(sandboxId).catch(() => {});
    }
    if (saveWork && sb.phase === "running") await this.warnUnsavedWorkLost(sb, await this.captureUnsavedWork(sb));
    await Promise.all([usageHarvested, wrappedHarvested]);
    const { klavAgent } = this.forgetHubSandboxLocally(sb, reason);

    if (klavAgent && this.klav) {
      await this.klav.revokeForSandbox(klavAgent).catch((err) => {
        console.warn(`[hub] Klav revoke failed for ${klavAgent}:`, err);
      });
    }

    this.state.queueDelete(sandboxId, `hub:${reason}`, klavAgent);
    await this.boat.delete(sandboxId).catch((err) => {
      console.warn(`[hub] delete failed for ${sandboxId} (queued for reaper):`, err);
    });
    void this.lifecycle.reaperTick();
  }

  /**
   * The Hub's half of a destroy: forgets the sandbox (bridge, media sockets, routes, wake and settings
   * state) and removes its chats from the sidebar (`thread.removed`). Klav and Boat are left to the caller.
   */
  private forgetHubSandboxLocally(sb: HubSandboxRecord, reason: string): { klavAgent: string | null } {
    const sandboxId = sb.sandboxId;
    this.lifecycle.providerSessions.forgetSandbox(sandboxId);
    this.providerBook.forgetSandbox(sandboxId);
    this.providerSetupRouter.forgetSandbox(sandboxId);
    this.devinAuthCallbacks.clearSandbox(sandboxId);
    this.terminals.onSandboxDestroyed(sandboxId);

    this.bridges.get(sandboxId)?.stop();
    this.bridges.delete(sandboxId);
    this.mcpGateway.onSandboxDestroyed(sandboxId);
    this.media.closeSandbox(sandboxId, MEDIA_GONE_CLOSE, "This chat's Boat VM no longer exists");
    this.invalidateSandboxNetworking(sandboxId);
    this.settingsReplays.delete(sandboxId);
    this.replayedSettings.delete(sandboxId);
    this.wakeStatus.delete(sandboxId);
    this.clearPauseRetry(sandboxId);
    this.clearAsleepDelete(sandboxId);
    this.parkCacheMisses.delete(sandboxId);
    this.unsavedWorkReports.delete(sandboxId);
    this.unparkedAt.delete(sandboxId);
    this.lastRelayRepairAt.delete(sandboxId);
    this.failedUpsizes.delete(sandboxId);
    this.failedDiskGrows.delete(sandboxId);

    // Threads may have been bound while a teardown pull ran
    const current = this.state.getHubSandbox(sandboxId) ?? sb;
    // A chat kept as a failed placeholder (its setup cancelled while this VM booted) stays in the sidebar
    const keptFailed = (tid: string) => this.pendingThreads.get(tid)?.record.phase === "failed";
    for (const tid of current.threadIds) {
      if (keptFailed(tid) && this.threadToSandbox.get(tid) === sandboxId) this.threadToSandbox.delete(tid);
    }
    const threadIds = current.threadIds.filter((tid) => !keptFailed(tid));
    const worktreePaths = [...current.worktreePaths];
    const klavAgent = current.klavAgentName ?? null;

    this.recoverCachedUsage(sandboxId, threadIds);
    this.recoverCachedWrapped(sandboxId, threadIds);
    this.state.removeHubSandbox(sandboxId);
    this.peerLinkHttp.pruneRevokedClients();
    this.sharedPeers.prune();
    this.mcp.recordThreadsDestroyed(threadIds, reason);
    for (const tid of threadIds) {
      this.threadToSandbox.delete(tid);
      this.heldBookkeeping.delete(tid);
      this.forgetHeldTurns(tid);
      this.recordedReads.delete(tid);
      this.deleteThreadShell(tid);
      this.dropLocalThreadSubs(tid);
      this.dropProjectionCache(tid);
      this.broadcastShellItem({
        kind: "thread.removed",
        sequence: this.state.nextHubSequence(),
        location: "active",
        threadId: tid,
      });
    }
    for (const wt of worktreePaths) {
      this.worktreeToSandbox.delete(wt);
    }
    for (const [attachmentId, owner] of this.attachmentToSandbox) {
      if (owner === sandboxId) this.attachmentToSandbox.delete(attachmentId);
    }
    return { klavAgent };
  }

  /**
   * The reaper found a (not parked) VM Boat no longer lists, e.g. deleted in Boat's UI: its chats
   * leave the sidebar and the Hub forgets it, as after a destroy. Nothing is left to delete in Boat.
   */
  async forgetVanishedSandbox(sandboxId: string): Promise<void> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || this.destroyingSandboxes.has(sandboxId)) return;
    // A wake or sleep in flight settles it itself (a resume of a missing VM reports its disk gone)
    if (this.inFlightWakes.has(sandboxId) || this.inFlightSleeps.has(sandboxId)) return;
    this.destroyingSandboxes.add(sandboxId);
    try {
      console.warn(`[hub] sandbox ${sandboxId} (${sb.project}) no longer exists in ${this.boat.name}; removing its chat(s)`);
      const { klavAgent } = this.forgetHubSandboxLocally(sb, "vanished-remotely");
      if (klavAgent && this.klav) {
        await this.klav.revokeForSandbox(klavAgent).catch((err) => {
          console.warn(`[hub] Klav revoke failed for ${klavAgent}: ${redactForLog(err)}`);
        });
      }
    } finally {
      this.destroyingSandboxes.delete(sandboxId);
    }
  }

  /** Top-level chats on this sandbox whose run was live when the upsize stopped their VM. */
  private interruptedTopLevelThreadIds(sb: HubSandboxRecord): string[] {
    const threadIds = new Set(sb.threadIds);
    for (const [threadId] of this.threadShells) {
      if (this.threadToSandbox.get(threadId) === sb.sandboxId) threadIds.add(threadId);
    }
    return [...threadIds].filter((threadId) => {
      const row = this.threadShells.get(threadId);
      return (
        !!row &&
        !isChildThreadRow(row) &&
        row.archivedAt == null &&
        row.deletedAt == null &&
        (wasStoppedMidRun(row) || isLiveThreadRow(row))
      );
    });
  }

  /**
   * Stop (`run.interrupt`) on a chat an upsize in progress will continue: it is not continued, and
   * shows the run the upsize ended. False when no upsize continues it (the command goes on as before).
   */
  private cancelUpsizeContinue(threadId: string): boolean {
    const sbId = this.threadToSandbox.get(threadId);
    const continues = sbId ? this.upsizeProgress.get(sbId)?.continueThreadIds : undefined;
    if (!sbId || this.upsizeContinuesInFlight.has(threadId) || !continues?.delete(threadId)) return false;
    console.log(`[hub] chat ${threadId} stopped while ${sbId} scales: it will not be continued`);
    this.broadcastServedRow(threadId);
    if (this.hasLocalThreadViewers(threadId)) {
      const view = this.sleepingThreadView(threadId, sbId);
      if (view) this.pushLocalThreadSnapshot(threadId, view, !this.readProjectionCache(threadId));
    }
    return true;
  }

  /**
   * Resize one Hub sandbox in place: pause it with its whole disk, adopt the target size in Hub state,
   * resume the same sandbox, then (optionally) restart chats whose run the pause interrupted.
   * Single-flight per sandbox: simultaneous watchdog reports or API requests join the same resize.
   */
  async upsizeHubSandbox(
    sandboxId: string,
    targetSize: string,
    opts: { trigger: string; autoContinue?: boolean; force?: boolean },
  ): Promise<UpsizeResult> {
    const existing = this.inFlightUpsizes.get(sandboxId);
    if (existing) return existing;
    const promise = this.doUpsizeHubSandbox(sandboxId, targetSize, opts).finally(() => {
      if (this.inFlightUpsizes.get(sandboxId) === promise) this.inFlightUpsizes.delete(sandboxId);
    });
    this.inFlightUpsizes.set(sandboxId, promise);
    return promise;
  }

  private async doUpsizeHubSandbox(
    sandboxId: string,
    targetSize: string,
    opts: { trigger: string; autoContinue?: boolean; force?: boolean },
  ): Promise<UpsizeResult> {
    const initial = this.state.getHubSandbox(sandboxId);
    if (!initial) return { ok: false, skipped: "not-found" };
    if (initial.phase === "destroying") {
      return { ok: false, skipped: "invalid-phase", error: `Sandbox ${sandboxId} is destroying` };
    }
    const traits = sandboxTraits(this.boat, sandboxId);
    if (!hasCapability(traits, "pause") || !this.boat.pause || !this.boat.resume) {
      return { ok: false, skipped: "unsupported-provider", error: `Provider "${traits.name}" does not support pause/resume` };
    }
    if (initial.size === targetSize) return { ok: false, skipped: "already-target-size" };
    if (!opts.force && initial.upsizedAt) return { ok: false, skipped: "already-upsized" };
    // A disk growth is stopping and restarting this VM right now: it owns the VM until it is up again
    if (this.upsizeProgress.get(sandboxId)?.kind === "disk") {
      return { ok: false, skipped: "invalid-phase", error: `Sandbox ${sandboxId} is restarting to grow its disk` };
    }
    const failed = this.upsizeHeldBack(sandboxId, targetSize);
    if (!opts.force && failed) return { ok: false, skipped: "unsupported-resize", error: failed.reason };
    // Asked before the pause: a resize the provider refuses must leave the VM running untouched
    const resizable = await this.boat.canResize?.(sandboxId, targetSize);
    if (resizable && !resizable.ok) {
      const error = `Provider "${this.boat.name}" cannot resize sandbox ${sandboxId} to ${targetSize}: ${resizable.reason}`;
      console.warn(`[hub] not upsizing ${sandboxId} (${initial.project}); it keeps running at ${initial.size}: ${error}`);
      this.failedUpsizes.set(sandboxId, { targetSize, reason: error, retryAtMs: Number.POSITIVE_INFINITY });
      return { ok: false, skipped: "unsupported-resize", error };
    }

    // Capture before the stop rewrites live rows to their interrupted projection.
    const interruptedTopLevelThreadIds = this.interruptedTopLevelThreadIds(initial);
    const continueThreadIds = new Set(opts.autoContinue !== false ? interruptedTopLevelThreadIds : []);
    this.upsizeProgress.set(sandboxId, { fromSize: initial.size, toSize: targetSize, trigger: opts.trigger, continueThreadIds });
    this.pushSleepingSandboxViews(sandboxId);
    // A VM already asleep showed them interrupted: they move back to Working now (a running VM's
    // stop announces them, `announceStoppedRuns`)
    if (initial.phase === "sleeping") for (const threadId of continueThreadIds) this.broadcastServedRow(threadId);

    try {
      const initialScaleReason = `Scaling VM from ${initial.size} to ${targetSize} (${opts.trigger})`;
      // `initial` is the live record: its phase changes once the pause lands
      const pausedHere = initial.phase === "running";
      if (pausedHere) {
        // The resize discards the VM's memory anyway: no need to save it first
        await this.sleepHubSandbox(sandboxId, { reason: initialScaleReason, discardMemory: true });
      }
      const slept = this.state.getHubSandbox(sandboxId);
      if (!slept) return { ok: false, skipped: "not-found" };
      if (slept.phase !== "sleeping") {
        return { ok: false, skipped: "invalid-phase", error: `Sandbox ${sandboxId} is ${slept.phase}, not sleeping` };
      }
      if (slept.size === targetSize) return { ok: false, skipped: "already-target-size" };
      if (!opts.force && slept.upsizedAt) return { ok: false, skipped: "already-upsized" };

      const previousSize = slept.size;
      const previousUpsizedFrom = slept.upsizedFrom ?? null;
      const previousUpsizedAt = slept.upsizedAt ?? null;
      const previousUpsizedBy = slept.upsizedBy ?? null;
      const scaleReason = `Scaling VM from ${previousSize} to ${targetSize} (${opts.trigger})`;
      const progress = this.upsizeProgress.get(sandboxId);
      if (progress && progress.fromSize !== previousSize) {
        this.upsizeProgress.set(sandboxId, { ...progress, fromSize: previousSize });
      }
      this.state.updateHubSandbox(sandboxId, (s) => {
        if (s.phase === "sleeping") s.sleepReason = scaleReason;
      });
      this.pushSleepingSandboxViews(sandboxId);

      const upsizedAt = new Date().toISOString();
      console.log(`[hub] upsizing sandbox ${sandboxId} (${slept.project}) from ${previousSize} to ${targetSize} — trigger: ${opts.trigger}`);
      this.state.updateHubSandbox(sandboxId, (s) => {
        s.size = targetSize;
        s.upsizedFrom = previousSize;
        s.upsizedAt = upsizedAt;
        s.upsizedBy = opts.trigger === "control-api" ? "manual" : "auto";
      });

      let woken: HubSandboxRecord;
      let stopped = false;
      try {
        // Boat's `stop` returns while the VM is still stopping; resuming then fails with `sandbox_stopping`.
        // Waited for after the new size is recorded, so a wake arriving meanwhile resumes at the target size.
        await this.waitForSandboxStopped(sandboxId);
        stopped = true;
        woken = await this.wakeHubSandbox(sandboxId);
      } catch (err) {
        // If Boat refuses the target size (e.g. shrink rejected or plan cap) or resume fails,
        // restore the prior size/upsize metadata so later wakes do not get stuck on the failed size.
        this.state.updateHubSandbox(sandboxId, (s) => {
          if (s.size === targetSize && s.upsizedAt === upsizedAt) {
            s.size = previousSize;
            s.upsizedFrom = previousUpsizedFrom;
            s.upsizedAt = previousUpsizedAt;
            s.upsizedBy = previousUpsizedBy;
          }
        });
        this.failedUpsizes.set(sandboxId, {
          targetSize,
          reason: redactForLog(err),
          retryAtMs: Date.now() + this.failedUpsizeRetryMs,
        });
        // This upsize paused a running VM: never leave it paused. Resume it at its previous size and
        // continue its chats; the upsize itself still fails. A VM still stopping cannot resume yet.
        if (pausedHere && stopped) {
          await this.recoverFailedUpsize(sandboxId, err, {
            previousSize,
            targetSize,
            trigger: opts.trigger,
            upsizedAt,
            threadIds: opts.autoContinue !== false ? interruptedTopLevelThreadIds : [],
            continueThreadIds,
          });
        }
        throw err;
      }
      this.failedUpsizes.delete(sandboxId);
      const { continuedThreadIds, continueErrors } =
        opts.autoContinue !== false && interruptedTopLevelThreadIds.length > 0
          ? await this.continueChatsAfterUpsize(
              woken,
              interruptedTopLevelThreadIds,
              continueThreadIds,
              upsizedAt,
              `This chat's Boat VM was automatically scaled from ${previousSize} to ${targetSize} (${opts.trigger}). `,
            )
          : { continuedThreadIds: [], continueErrors: {} };

      return {
        ok: true,
        sandboxId,
        previousSize,
        targetSize,
        upsizedAt,
        continuedThreadIds,
        continueErrors,
      };
    } finally {
      // Kept through the wake and every auto-continue dispatch: MCP waiters must never see the
      // stopped mid-run projection in between and report a premature `interrupted`.
      this.upsizeProgress.delete(sandboxId);
      this.pushSleepingSandboxViews(sandboxId);
      // Not continued (the upsize failed or stopped early): the chats it showed preparing show their ended run again
      for (const threadId of continueThreadIds) this.broadcastServedRow(threadId);
    }
  }

  /** The refused or failed upsize of this VM to `targetSize` automatic upsizes still wait on; null if none. */
  private upsizeHeldBack(sandboxId: string, targetSize: string): { reason: string } | null {
    const failed = this.failedUpsizes.get(sandboxId);
    return failed?.targetSize === targetSize && Date.now() < failed.retryAtMs ? failed : null;
  }

  /**
   * A failed upsize's wake recorded a wake failure (and its cooldown) for a VM the Hub itself paused:
   * drop it and wake the VM at the size it ran at, then continue the chats the pause interrupted.
   */
  private async recoverFailedUpsize(
    sandboxId: string,
    upsizeError: unknown,
    ctx: {
      previousSize: string;
      targetSize: string;
      trigger: string;
      upsizedAt: string;
      threadIds: string[];
      continueThreadIds: Set<string>;
    },
  ): Promise<void> {
    console.warn(
      `[hub] upsize of ${sandboxId} to ${ctx.targetSize} failed; resuming it at ${ctx.previousSize}: ${redactForLog(upsizeError)}`,
    );
    this.state.updateHubSandbox(sandboxId, (s) => {
      if (s.phase === "sleeping") s.wakeFailure = null;
    });
    let woken: HubSandboxRecord;
    try {
      woken = await this.wakeHubSandbox(sandboxId);
    } catch (err) {
      console.warn(`[hub] resuming ${sandboxId} at ${ctx.previousSize} after the failed upsize failed too: ${redactForLog(err)}`);
      return;
    }
    if (ctx.threadIds.length === 0) return;
    await this.continueChatsAfterUpsize(
      woken,
      ctx.threadIds,
      ctx.continueThreadIds,
      ctx.upsizedAt,
      `This chat's Boat VM could not be scaled from ${ctx.previousSize} to ${ctx.targetSize} (${ctx.trigger}); ` +
        `it was resumed at ${ctx.previousSize}. `,
    ).catch((err) => {
      console.warn(`[hub] auto-continue after the failed upsize of ${sandboxId} failed: ${redactForLog(err)}`);
    });
  }

  /** Sends each chat the upsize interrupted (and still in `continueThreadIds`) a message to continue. */
  private async continueChatsAfterUpsize(
    woken: HubSandboxRecord,
    threadIds: string[],
    continueThreadIds: Set<string>,
    upsizedAt: string,
    lead: string,
  ): Promise<{ continuedThreadIds: string[]; continueErrors: Record<string, string> }> {
    const sandboxId = woken.sandboxId;
    const continuedThreadIds: string[] = [];
    const continueErrors: Record<string, string> = {};
    const bridge = await this.ensureBridgeOpen(woken, this.wakeBridgeTimeoutMs);
    for (const threadId of threadIds) {
      // Stopped by the person while the VM scaled (`cancelUpsizeContinue`)
      if (!continueThreadIds.has(threadId)) continue;
      const commandId = `cmd_upsize_continue_${sandboxId}_${threadId}_${upsizedAt}`;
      const messageId = `msg_upsize_continue_${sandboxId}_${threadId}_${upsizedAt}`;
      let sent = false;
      const command = {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        text:
          "[t3-sentinel] " +
          lead +
          "The same sandbox disk, worktree, files, and chat history are intact. " +
          "Please run `git status`, inspect what was in progress, and continue exactly where you left off.",
        attachments: [],
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      };
      this.upsizeContinuesInFlight.add(threadId);
      try {
        const exit = await bridge.callUnary("orchestration.dispatchCommand", command, 60_000);
        if (exit._tag === "Success") {
          continuedThreadIds.push(threadId);
          sent = true;
        } else {
          const reason = formatRpcFailure(exit.cause);
          continueErrors[threadId] = reason;
          console.warn(`[hub] auto-continue dispatch failed for thread ${threadId} on ${sandboxId}: ${reason}`);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        continueErrors[threadId] = reason;
        console.warn(`[hub] auto-continue dispatch failed for thread ${threadId} on ${sandboxId}: ${reason}`);
      } finally {
        this.upsizeContinuesInFlight.delete(threadId);
      }
      continueThreadIds.delete(threadId);
      // Refused: shown as the VM shows it (its run ended) right away. Sent: the VM's own row (its new
      // run) follows, so the Hub sends none (it would briefly show the ended run)
      if (!sent) this.broadcastServedRow(threadId);
    }
    return { continuedThreadIds, continueErrors };
  }

  /** The effective disk auto-grow config of a VM, or null (disabled, or a provider that cannot grow disks). */
  private autoGrowDiskConfigFor(sb: HubSandboxRecord): ResolvedAutoGrowDiskConfig | null {
    return resolveAutoGrowDiskConfig(
      this.config,
      this.state.getAllProjects(this.config)[sb.project],
      sandboxTraits(this.boat, sb.sandboxId),
    );
  }

  /** The failed or refused disk growth automatic growths of this VM still wait on; null if none. */
  private diskGrowHeldBack(sandboxId: string): { reason: string; permanent: boolean } | null {
    const failed = this.failedDiskGrows.get(sandboxId);
    return failed && Date.now() < failed.retryAtMs ? failed : null;
  }

  /** The disk size the Hub knows: the larger of the stored size and a reported filesystem size (whole GiB). */
  private knownDiskGiB(sb: HubSandboxRecord, reportedTotalGiB: number | null | undefined): number | null {
    const reported =
      typeof reportedTotalGiB === "number" && Number.isFinite(reportedTotalGiB) && reportedTotalGiB > 0 ? Math.round(reportedTotalGiB) : 0;
    const known = Math.max(sb.diskGiB ?? 0, reported);
    return known > 0 ? known : null;
  }

  /**
   * Grows a Hub sandbox's persistent disk (`/data`) by `autoGrowDisk.stepGiB`, up to `maxGiB` (or to
   * `targetDiskGiB` from the Control API): online when the provider can (the running chats are told,
   * nothing restarts), else (`grow_needs_stop`) by stopping, growing and starting the VM, continuing
   * the chats it interrupted. Single-flight per sandbox. Refusals are results; it never throws.
   */
  async growHubSandboxDisk(
    sandboxId: string,
    opts: { trigger: string; reportedTotalGiB?: number | null; targetDiskGiB?: number; force?: boolean },
  ): Promise<DiskGrowResult> {
    const existing = this.inFlightDiskGrows.get(sandboxId);
    if (existing) return existing;
    const promise = this.doGrowHubSandboxDisk(sandboxId, opts)
      .catch((err): DiskGrowResult => {
        const error = redactForLog(err);
        console.warn(`[hub] growing the disk of ${sandboxId} failed: ${error}`);
        this.failedDiskGrows.set(sandboxId, { reason: error, retryAtMs: Date.now() + this.failedDiskGrowRetryMs, permanent: false });
        return { ok: false, permanent: false, error };
      })
      .finally(() => {
        if (this.inFlightDiskGrows.get(sandboxId) === promise) this.inFlightDiskGrows.delete(sandboxId);
      });
    this.inFlightDiskGrows.set(sandboxId, promise);
    return promise;
  }

  private async doGrowHubSandboxDisk(
    sandboxId: string,
    opts: { trigger: string; reportedTotalGiB?: number | null; targetDiskGiB?: number; force?: boolean },
  ): Promise<DiskGrowResult> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb) return { ok: false, skipped: "not-found" };
    const traits = sandboxTraits(this.boat, sandboxId);
    if (!hasCapability(traits, "resize-disk") || typeof this.boat.resizeDisk !== "function") {
      return { ok: false, skipped: "unsupported-provider", error: `Provider "${traits.name}" cannot grow sandbox disks` };
    }
    const resolved = this.autoGrowDiskConfigFor(sb);
    if (!resolved && !opts.force) return { ok: false, skipped: "disabled" };
    // A Control API growth of a VM whose project disabled auto-grow still has defaults for its step and cap
    const cfg = resolved ?? DEFAULT_AUTO_GROW_DISK;
    if (sb.phase !== "running" && sb.phase !== "sleeping") {
      return { ok: false, skipped: "invalid-phase", error: `Sandbox ${sandboxId} is ${sb.phase}` };
    }
    if (this.inFlightUpsizes.has(sandboxId) || this.upsizeProgress.has(sandboxId) || this.inFlightSleeps.has(sandboxId) || this.inFlightWakes.has(sandboxId)) {
      return { ok: false, skipped: "busy", error: `Sandbox ${sandboxId} is resizing, sleeping or waking` };
    }
    const held = this.diskGrowHeldBack(sandboxId);
    if (held && !opts.force) return { ok: false, skipped: "held-back", permanent: held.permanent, error: held.reason };

    const reported = opts.reportedTotalGiB ?? this.vmHealth.latestDisk(sandboxId)?.totalGiB ?? null;
    const currentGiB = this.knownDiskGiB(sb, reported);
    let targetDiskGiB: number;
    if (opts.targetDiskGiB !== undefined) {
      targetDiskGiB = opts.targetDiskGiB;
    } else {
      if (currentGiB !== null && currentGiB >= cfg.maxGiB) {
        return { ok: false, skipped: "at-max-disk", error: `Disk of ${sandboxId} is already ${currentGiB} GiB (maxGiB ${cfg.maxGiB})` };
      }
      targetDiskGiB = Math.min(cfg.maxGiB, Math.max((currentGiB ?? 0) + cfg.stepGiB, cfg.stepGiB));
    }
    if (currentGiB !== null && targetDiskGiB <= currentGiB && opts.targetDiskGiB === undefined) {
      return { ok: false, skipped: "at-max-disk", error: `Disk of ${sandboxId} is already ${currentGiB} GiB` };
    }

    const res = await this.boat.resizeDisk(sandboxId, targetDiskGiB);
    if (res.ok) {
      const fromGiB = res.previousDiskGiB ?? currentGiB ?? res.diskGiB;
      return this.recordDiskGrown(sandboxId, cfg, { fromGiB, diskGiB: res.diskGiB, trigger: opts.trigger, mode: "online" });
    }
    if (res.needsStop) {
      if (sb.phase === "running") {
        if (!cfg.allowStopFallback) {
          console.warn(
            `[hub] disk of ${sandboxId} (${sb.project}) can only grow while stopped and autoGrowDisk.allowStopFallback is false; ` +
              `leaving it at ${currentGiB ?? "?"} GiB: ${res.reason}`,
          );
          this.failedDiskGrows.set(sandboxId, { reason: res.reason, retryAtMs: Date.now() + this.failedDiskGrowRetryMs, permanent: false });
          return { ok: false, skipped: "needs-stop-disabled", error: res.reason };
        }
        return this.growHubSandboxDiskStopped(sandboxId, cfg, {
          fromGiB: currentGiB ?? 0,
          targetDiskGiB,
          trigger: opts.trigger,
        });
      }
      // Asleep and still refused stopped: nothing more to try now
      this.failedDiskGrows.set(sandboxId, { reason: res.reason, retryAtMs: Date.now() + this.failedDiskGrowRetryMs, permanent: false });
      return { ok: false, permanent: false, error: res.reason };
    }
    this.recordDiskGrowFailure(sandboxId, sb.project, targetDiskGiB, res.permanent, res.reason);
    return { ok: false, permanent: res.permanent, error: res.reason };
  }

  private recordDiskGrowFailure(sandboxId: string, project: string, targetDiskGiB: number, permanent: boolean, reason: string): void {
    if (permanent) {
      console.warn(
        `[hub] ${this.boat.name} refused to grow the disk of ${sandboxId} (${project}) to ${targetDiskGiB} GiB; ` +
          `not trying again (plan or quota limit): ${reason}`,
      );
      this.failedDiskGrows.set(sandboxId, { reason, retryAtMs: Number.POSITIVE_INFINITY, permanent: true });
    } else {
      console.warn(
        `[hub] growing the disk of ${sandboxId} (${project}) to ${targetDiskGiB} GiB failed; ` +
          `retrying after ${Math.round(this.failedDiskGrowRetryMs / 60_000)}m: ${reason}`,
      );
      this.failedDiskGrows.set(sandboxId, { reason, retryAtMs: Date.now() + this.failedDiskGrowRetryMs, permanent: false });
    }
  }

  /** Stores a grown (or already-large) disk and, for an online growth, tells the chats running on it. */
  private async recordDiskGrown(
    sandboxId: string,
    cfg: ResolvedAutoGrowDiskConfig,
    grown: { fromGiB: number; diskGiB: number; trigger: string; mode: "online" | "stop-start" },
  ): Promise<DiskGrowResult> {
    const grew = grown.diskGiB > grown.fromGiB;
    const diskGrownAt = grew ? new Date().toISOString() : null;
    const updated = this.state.updateHubSandbox(sandboxId, (s) => {
      s.diskGiB = grown.diskGiB;
      if (grew) {
        s.diskGrownFromGiB = grown.fromGiB;
        s.diskGrownAt = diskGrownAt;
        s.diskGrowCount = (s.diskGrowCount ?? 0) + 1;
      }
    });
    this.failedDiskGrows.delete(sandboxId);
    const base = {
      ok: true as const,
      sandboxId,
      previousDiskGiB: grown.fromGiB,
      diskGiB: grown.diskGiB,
      grew,
      diskGrownAt,
      mode: grown.mode,
    };
    if (!grew || !updated) {
      console.log(`[hub] sandbox ${sandboxId} disk is already ${grown.diskGiB} GiB; nothing to grow (${grown.trigger})`);
      return { ...base, notifiedThreadIds: [], notifyErrors: {} };
    }
    const how = grown.mode === "online" ? "online" : "with a restart";
    console.log(`[hub] sandbox ${sandboxId} (${updated.project}) disk expanded ${how} ${grown.fromGiB} -> ${grown.diskGiB} GiB (${grown.trigger})`);
    if (grown.mode !== "online" || !cfg.notifyChat) return { ...base, notifiedThreadIds: [], notifyErrors: {} };
    const { notifiedThreadIds, notifyErrors } = await this.notifyChatsOfDiskGrowth(updated, grown.fromGiB, grown.diskGiB, grown.trigger, diskGrownAt!);
    return { ...base, notifiedThreadIds, notifyErrors };
  }

  /**
   * Top-level chats on this sandbox with a run in progress right now (`running`, its `activeRunId`
   * set): the only ones a disk notice may be steered into. Never delegated or subagent chats, archived
   * ones, or chats idle, finished, interrupted or waiting on the person (a steer could start a turn there).
   */
  private runningTopLevelThreadRuns(sb: HubSandboxRecord): Array<{ threadId: string; runId: string }> {
    const threadIds = new Set(sb.threadIds);
    for (const [threadId] of this.threadShells) {
      if (this.threadToSandbox.get(threadId) === sb.sandboxId) threadIds.add(threadId);
    }
    const out: Array<{ threadId: string; runId: string }> = [];
    for (const threadId of threadIds) {
      const row = this.threadShells.get(threadId);
      if (!row || this.threadToSandbox.get(threadId) !== sb.sandboxId) continue;
      if (isChildThreadRow(row) || row.archivedAt != null || row.deletedAt != null) continue;
      if (row.status !== "running" || typeof row.activeRunId !== "string" || !row.activeRunId || waitsOnPerson(row)) continue;
      out.push({ threadId, runId: row.activeRunId });
    }
    return out;
  }

  /**
   * True when the VM's own projection of the chat confirms `runId` can take a steer now: the run is
   * `running` and (when the projection lists them) one of its provider turns is running, as T3 itself
   * requires. Anything else (finished, waiting, unreadable) is not confirmed.
   */
  private async confirmSteerableRun(bridge: HubVmBridge, threadId: string, runId: string): Promise<boolean> {
    const exit = await bridge.callUnary("orchestration.getThreadProjection", { threadId }, 8_000).catch(() => null);
    if (!exit || exit._tag !== "Success" || !exit.value || typeof exit.value !== "object") return false;
    const projection = exit.value as Record<string, unknown>;
    const runs = Array.isArray(projection.runs) ? (projection.runs as Array<Record<string, unknown>>) : [];
    const run = runs.find((r) => r.id === runId);
    if (!run || run.status !== "running") return false;
    if (!Array.isArray(projection.providerTurns) || typeof run.activeAttemptId !== "string") return true;
    return (projection.providerTurns as Array<Record<string, unknown>>).some(
      (t) => t.runAttemptId === run.activeAttemptId && t.status === "running",
    );
  }

  /**
   * Steers a short `[t3-sentinel]` notice into each running top-level chat on the VM (its confirmed
   * live run). No `deliveryIntent` (T3 would pick a run itself, and start a new turn when none is
   * active) and no `notification` (T3 accepts those only on its own queued messages, which start a
   * turn): a run that ended meanwhile refuses the steer instead of waking the chat.
   */
  private async notifyChatsOfDiskGrowth(
    sb: HubSandboxRecord,
    fromGiB: number,
    toGiB: number,
    trigger: string,
    diskGrownAt: string,
  ): Promise<{ notifiedThreadIds: string[]; notifyErrors: Record<string, string> }> {
    const notifiedThreadIds: string[] = [];
    const notifyErrors: Record<string, string> = {};
    const candidates = this.runningTopLevelThreadRuns(sb);
    if (candidates.length === 0) return { notifiedThreadIds, notifyErrors };
    // Only a VM still up: a bridge to one going to sleep would only keep reconnecting
    const live = this.state.getHubSandbox(sb.sandboxId);
    const up = live?.phase === "running" && !this.inFlightSleeps.has(sb.sandboxId) && !this.destroyingSandboxes.has(sb.sandboxId);
    const bridge = up ? await this.ensureBridgeOpen(live, 5_000).catch(() => null) : null;
    if (!bridge) {
      for (const { threadId } of candidates) notifyErrors[threadId] = "the VM bridge is not connected";
      return { notifiedThreadIds, notifyErrors };
    }
    for (const { threadId, runId } of candidates) {
      if (!(await this.confirmSteerableRun(bridge, threadId, runId))) {
        notifyErrors[threadId] = `run ${runId} is no longer running`;
        continue;
      }
      const command = {
        type: "message.dispatch",
        commandId: `cmd_disk_grow_${sb.sandboxId}_${threadId}_${diskGrownAt}`,
        messageId: `msg_disk_grow_${sb.sandboxId}_${threadId}_${diskGrownAt}`,
        threadId,
        text:
          `[t3-sentinel] This chat's sandbox disk (/data) was automatically expanded online from ${fromGiB} GiB to ${toGiB} GiB ` +
          `(${trigger}; no restart). Your running processes, worktree, and files were not interrupted — continue normally.`,
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: runId },
        createdBy: "agent",
        creationSource: "mcp",
      };
      try {
        const exit = await bridge.callUnary("orchestration.dispatchCommand", command, 15_000);
        if (exit._tag === "Success") notifiedThreadIds.push(threadId);
        else notifyErrors[threadId] = formatRpcFailure(exit.cause);
      } catch (err) {
        notifyErrors[threadId] = err instanceof Error ? err.message : String(err);
      }
      if (notifyErrors[threadId]) {
        console.warn(`[hub] disk growth notice to chat ${threadId} on ${sb.sandboxId} not sent: ${notifyErrors[threadId]}`);
      }
    }
    return { notifiedThreadIds, notifyErrors };
  }

  /**
   * `grow_needs_stop`: the provider applies the growth only to a stopped VM. Stops it (memory is
   * discarded, as for an upsize), grows the disk, starts it again and continues the chats the stop
   * interrupted. Shown meanwhile like an upsize (`upsizeProgress` with `kind: "disk"`), so the chats
   * read as preparing, never as interrupted. The VM is never left stopped: a growth that fails while
   * stopped still restarts it at its current size.
   */
  private async growHubSandboxDiskStopped(
    sandboxId: string,
    cfg: ResolvedAutoGrowDiskConfig,
    ctx: { fromGiB: number; targetDiskGiB: number; trigger: string },
  ): Promise<DiskGrowResult> {
    const traits = sandboxTraits(this.boat, sandboxId);
    if (!hasCapability(traits, "pause") || !this.boat.pause || !this.boat.resume) {
      return { ok: false, skipped: "unsupported-provider", error: `Provider "${traits.name}" cannot stop and start VMs` };
    }
    const initial = this.state.getHubSandbox(sandboxId);
    if (!initial || initial.phase !== "running") {
      return { ok: false, skipped: "invalid-phase", error: `Sandbox ${sandboxId} is ${initial?.phase ?? "gone"}` };
    }
    const fromLabel = `${ctx.fromGiB || "?"} GiB`;
    const interrupted = this.interruptedTopLevelThreadIds(initial);
    const continueThreadIds = new Set(interrupted);
    this.upsizeProgress.set(sandboxId, {
      fromSize: fromLabel,
      toSize: `${ctx.targetDiskGiB} GiB`,
      trigger: ctx.trigger,
      continueThreadIds,
      kind: "disk",
    });
    this.pushSleepingSandboxViews(sandboxId);
    const startedAt = new Date().toISOString();
    try {
      const reason = `Expanding disk /data from ${fromLabel} to ${ctx.targetDiskGiB} GiB (${ctx.trigger})`;
      console.log(`[hub] disk of ${sandboxId} (${initial.project}) needs a stop to grow; ${reason}`);
      await this.sleepHubSandbox(sandboxId, { reason, discardMemory: true });
      const slept = this.state.getHubSandbox(sandboxId);
      if (!slept || slept.phase !== "sleeping") {
        return { ok: false, skipped: "invalid-phase", error: `Sandbox ${sandboxId} is ${slept?.phase ?? "gone"}, not stopped` };
      }
      await this.waitForSandboxStopped(sandboxId);
      const res = await this.boat.resizeDisk!(sandboxId, ctx.targetDiskGiB).catch(
        (err): ResizeDiskResult => ({ ok: false, permanent: false, reason: redactForLog(err) }),
      );
      // Stored before the start, so a start that fails still keeps the size the disk now has
      let result: DiskGrowResult;
      let lead: string;
      if (res.ok) {
        const fromGiB = res.previousDiskGiB ?? ctx.fromGiB;
        result = await this.recordDiskGrown(sandboxId, cfg, { fromGiB, diskGiB: res.diskGiB, trigger: ctx.trigger, mode: "stop-start" });
        lead = `This chat's sandbox disk (/data) was automatically expanded from ${fromGiB} GiB to ${res.diskGiB} GiB (${ctx.trigger}). `;
      } else {
        const permanent = !res.needsStop && res.permanent;
        this.recordDiskGrowFailure(sandboxId, initial.project, ctx.targetDiskGiB, permanent, res.reason);
        result = { ok: false, permanent, error: res.reason };
        lead =
          `This chat's sandbox VM was restarted to expand its disk (/data) to ${ctx.targetDiskGiB} GiB (${ctx.trigger}), ` +
          "but the disk could not grow; it keeps its current size. ";
      }

      // Never leave the VM stopped: start it whether or not the disk grew (one retry, as a failed upsize)
      let woken: HubSandboxRecord;
      try {
        woken = await this.wakeHubSandbox(sandboxId);
      } catch (err) {
        console.warn(`[hub] starting ${sandboxId} after its disk growth failed; retrying once: ${redactForLog(err)}`);
        this.state.updateHubSandbox(sandboxId, (s) => {
          if (s.phase === "sleeping") s.wakeFailure = null;
        });
        woken = await this.wakeHubSandbox(sandboxId);
      }

      // Up again: make sure the guest's filesystem took the new size (an idempotent call checks it)
      if (res.ok) await this.boat.resizeDisk!(sandboxId, res.diskGiB).catch(() => undefined);
      const continued =
        interrupted.length > 0
          ? await this.continueChatsAfterUpsize(woken, interrupted, continueThreadIds, (result.ok && result.diskGrownAt) || startedAt, lead).catch(
              (err) => {
                console.warn(`[hub] auto-continue after the disk growth of ${sandboxId} failed: ${redactForLog(err)}`);
                return { continuedThreadIds: [] as string[], continueErrors: {} as Record<string, string> };
              },
            )
          : { continuedThreadIds: [], continueErrors: {} };
      return result.ok
        ? { ...result, notifiedThreadIds: continued.continuedThreadIds, notifyErrors: continued.continueErrors }
        : result;
    } finally {
      this.upsizeProgress.delete(sandboxId);
      this.pushSleepingSandboxViews(sandboxId);
      for (const threadId of continueThreadIds) this.broadcastServedRow(threadId);
    }
  }

  /** Synchronous answer metadata for `/internal/watchdog`; the event itself is then handled async. */
  watchdogEventAck(payload: WatchdogEventPayload): { hold?: boolean; holdUntilMs?: number; stopDiskGrow?: boolean } {
    if (payload.event === "disk-pressure") return this.diskPressureAck(payload);
    if (payload.event !== "idle") return {};
    const now = Date.now();
    const terminalHold =
      payload.detail?.reason === "t3-unreachable" ? undefined : this.terminals.holdUntilMs(payload.sandboxId, now);
    const holds = [this.devinAuthCallbacks.holdUntilMs(payload.sandboxId, now), terminalHold].filter(
      (value): value is number => value !== undefined,
    );
    return holds.length === 0 ? {} : { hold: true, holdUntilMs: Math.max(...holds) };
  }

  /**
   * `stopDiskGrow`: the watchdog stops reporting disk pressure (until it restarts): disk auto-grow is
   * off for the VM, its disk is at `maxGiB`, or the provider refused to grow it for good.
   */
  private diskPressureAck(payload: WatchdogEventPayload): { stopDiskGrow?: boolean } {
    const sb = this.state.getHubSandbox(payload.sandboxId);
    if (!sb) return {};
    const cfg = this.autoGrowDiskConfigFor(sb);
    if (!cfg) return { stopDiskGrow: true };
    if (this.failedDiskGrows.get(sb.sandboxId)?.permanent) return { stopDiskGrow: true };
    const reported = typeof payload.detail?.totalGiB === "number" ? payload.detail.totalGiB : null;
    const known = this.knownDiskGiB(sb, reported);
    return known !== null && known >= cfg.maxGiB ? { stopDiskGrow: true } : {};
  }

  async handleWatchdogEvent(payload: WatchdogEventPayload): Promise<void> {
    const sb = this.state.getHubSandbox(payload.sandboxId);
    if (!sb) return;
    if (payload.event === "all-archived" || payload.event === "idle") {
      const report = parseUnsavedWorkReport(payload.detail);
      if (report) this.unsavedWorkReports.set(sb.sandboxId, { at: Date.now(), report });
      else this.unsavedWorkReports.delete(sb.sandboxId);
    }

    switch (payload.event) {
      case "provider-auth-url": {
        if (payload.detail?.kind !== "devin-cli-auth") break;
        const parsed = parseDevinAuthorizationUrl(payload.detail.url);
        if (!parsed) {
          console.warn(`[hub] sandbox ${sb.sandboxId} reported an invalid Devin sign-in link; ignoring it`);
          break;
        }
        const pending = this.devinAuthCallbacks.report(sb.sandboxId, parsed, Date.now());
        if (!pending) {
          console.warn(`[hub] sandbox ${sb.sandboxId} reported a Devin sign-in link with no active Devin flow; ignoring it`);
          break;
        }
        this.pushDevinAuthReport(sb.sandboxId, pending);
        console.log(`[hub] sandbox ${sb.sandboxId} reported a Devin sign-in link`);
        break;
      }

      case "heartbeat": {
        const updated = this.state.updateHubSandbox(sb.sandboxId, (s) => {
          s.lastHeartbeatAt = new Date().toISOString();
        });
        // Observational only, and kept in memory: the facts hold command lines, never state.json
        try {
          if (updated) this.vmHealth.ingest(this.vmHealthSandbox(updated), payload.detail, Date.now());
        } catch (err) {
          console.warn(`[vm-health] heartbeat of ${sb.sandboxId} not classified: ${redactForLog(err)}`);
        }
        break;
      }

      case "all-archived":
        if (this.parksSettledChats() && this.openTopLevelThreads(sb).length > 0) {
          // Settled, not archived or deleted: keep the chat, stop its VM. Right after an unpark the
          // VM's watchdog may still report its pre-park state; the user's unsettle has not landed yet
          const unparked = this.unparkedAt.get(sb.sandboxId);
          if (unparked !== undefined && Date.now() - unparked < this.unparkHoldMs) break;
          await this.parkHubSandbox(sb.sandboxId, { trigger: "watchdog all-archived" });
        } else if (this.config.boat.archiveAction === "stop") {
          await this.sleepHubSandbox(sb.sandboxId, { reason: "Paused after all chats were archived" });
        } else {
          await this.destroyHubSandbox(sb.sandboxId, "chat-settled-or-archived", { saveWork: true });
        }
        break;

      case "idle": {
        const now = Date.now();
        if (this.devinAuthCallbacks.holdsSandbox(sb.sandboxId, now)) {
          console.log(`[hub] not pausing idle sandbox ${sb.sandboxId}: a Devin sign-in is still pending`);
          break;
        }
        if (payload.detail?.reason !== "t3-unreachable" && this.terminals.holdUntilMs(sb.sandboxId, now) !== undefined) {
          console.log(`[hub] not pausing idle sandbox ${sb.sandboxId}: terminal activity is still active`);
          break;
        }
        await this.sleepHubSandbox(sb.sandboxId, {
          reason:
            payload.detail?.reason === "t3-unreachable"
              ? "T3 server inside the VM became unreachable (watchdog backstop)"
              : IDLE_SLEEP_REASON,
        });
        break;
      }

      case "overloaded": {
        const project = this.state.getAllProjects(this.config)[sb.project];
        const upsize = resolveAutoUpsizeConfig(this.config, project);
        if (!upsize) break;
        if (sb.size === upsize.to || sb.upsizedAt) break;
        // Refused or failed before: each try would pause the VM again
        if (this.upsizeHeldBack(sb.sandboxId, upsize.to)) break;
        const reason = typeof payload.detail?.reason === "string" ? payload.detail.reason : "unknown";
        const trigger = `watchdog overloaded:${reason}`;
        console.log(
          `[hub] sandbox ${sb.sandboxId} (${sb.project}) overloaded (${reason}); resizing ${sb.size} -> ${upsize.to}`,
          payload.detail ?? {},
        );
        await this.upsizeHubSandbox(sb.sandboxId, upsize.to, { trigger, autoContinue: upsize.autoContinue });
        break;
      }

      case "disk-pressure": {
        if (!this.autoGrowDiskConfigFor(sb)) break;
        // Refused or failed before: the watchdog keeps reporting until then, quietly ignored
        if (this.diskGrowHeldBack(sb.sandboxId) || this.inFlightDiskGrows.has(sb.sandboxId)) break;
        const d = payload.detail ?? {};
        const numOf = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
        const usedPct = numOf(d.usedPct);
        const availGiB = numOf(d.availGiB);
        const totalGiB = numOf(d.totalGiB);
        const reason = typeof d.reason === "string" ? d.reason.slice(0, 40) : "unknown";
        const path = typeof d.path === "string" ? d.path.slice(0, 128) : "/data";
        const trigger =
          `${path} ${usedPct === null ? "?" : `${Math.round(usedPct)}%`} full, ` +
          `${availGiB === null ? "?" : Math.round(availGiB * 10) / 10} GiB free`;
        console.log(
          `[hub] sandbox ${sb.sandboxId} (${sb.project}) disk pressure (${reason}): ${trigger} of ` +
            `${totalGiB === null ? "?" : Math.round(totalGiB * 10) / 10} GiB; growing it`,
        );
        await this.growHubSandboxDisk(sb.sandboxId, { trigger, reportedTotalGiB: totalGiB });
        break;
      }

      case "runaway-killed": {
        const parsed = parseRunawayKilledDetail(payload.detail);
        const kill = { at: new Date().toISOString(), ...parsed };
        this.vmHealth.recordRunawayKill(sb.sandboxId, kill);
        console.log(
          `[hub] sandbox ${sb.sandboxId} (${sb.project}) killed ${kill.killedCount} runaway process(es) ` +
            `(sigkill=${kill.sigkillCount}) for chat ${kill.threadId} (${kill.reason}) top=${JSON.stringify(kill.topCommands)}`,
        );
        break;
      }
    }
  }

  /**
   * Re-exposes a running VM's T3 port when its bridge cannot connect. Inside the VM T3 listens on
   * 127.0.0.1 only and Boat's localhost relay carries it; an in-VM `host <port>` without `--localhost`
   * drops that relay, and Boat's edge then answers 502 forever. The same `exposePort` the spawn uses
   * brings it back; the record adopts whatever endpoint it returns and the bridge reconnects to it.
   * Skipped for a VM that is sleeping, waking or being destroyed, or that Boat does not report running.
   * `bridge` repairs run at most once per `relayRepairBackoffMs`; a `close` asks once regardless.
   */
  private repairLocalhostRelay(sandboxId: string, trigger: "bridge" | "close"): Promise<boolean> {
    const existing = this.relayRepairs.get(sandboxId);
    if (existing) return existing;
    if (!this.relayRepairAllowed(sandboxId)) return Promise.resolve(false);
    const last = this.lastRelayRepairAt.get(sandboxId);
    if (trigger === "bridge" && last !== undefined && Date.now() - last < this.relayRepairBackoffMs) {
      return Promise.resolve(false);
    }
    this.lastRelayRepairAt.set(sandboxId, Date.now());
    const promise = this.doRepairLocalhostRelay(sandboxId, trigger)
      .catch((err) => {
        console.warn(`[hub] relay repair of ${sandboxId} failed: ${redactForLog(err)}`);
        return false;
      })
      .finally(() => this.relayRepairs.delete(sandboxId));
    this.relayRepairs.set(sandboxId, promise);
    return promise;
  }

  private relayRepairAllowed(sandboxId: string): boolean {
    const sb = this.state.getHubSandbox(sandboxId);
    return (
      !!sb &&
      sb.phase === "running" &&
      typeof this.boat.exposePort === "function" &&
      !this.inFlightSleeps.has(sandboxId) &&
      !this.inFlightWakes.has(sandboxId) &&
      !this.destroyingSandboxes.has(sandboxId)
    );
  }

  private async doRepairLocalhostRelay(sandboxId: string, trigger: "bridge" | "close"): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${this.relayRepairTimeoutMs}ms`)), this.relayRepairTimeoutMs);
    });
    try {
      // The VM's watchdog may have stopped it while the record still says running (until the reaper's next tick)
      const info = await Promise.race([this.boat.info(sandboxId), timeout]).catch(() => null);
      if (!isLiveSandboxState(info?.state)) {
        console.warn(`[hub] not repairing the relay of ${sandboxId}: ${this.boat.name} reports it ${info?.state ?? "missing"}`);
        return false;
      }
      if (!this.relayRepairAllowed(sandboxId)) return false;
      const endpoint = await Promise.race([
        this.boat.exposePort(sandboxId, 3773, { visibility: resolveProviderPortVisibility(this.config) }),
        timeout,
      ]);
      // A sleep or destroy may have started meanwhile; it owns the bridge now
      if (!this.relayRepairAllowed(sandboxId)) return false;
      const updated = this.state.updateHubSandbox(sandboxId, (s) => {
        s.upstreamUrl = endpoint.url;
        s.upstreamHeaders = endpoint.headers ?? null;
      });
      if (!updated) return false;
      const bridge = this.bridges.get(sandboxId);
      if (bridge) bridge.retarget(updated);
      else this.attachBridge(updated);
      let host = endpoint.url;
      try {
        host = new URL(endpoint.url).host;
      } catch {
        // keep the raw value
      }
      console.log(`[hub] repaired the localhost relay of ${sandboxId} (${trigger}): port 3773 exposed again at ${host}; reconnecting`);
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  private attachBridge(sb: HubSandboxRecord): void {
    this.bridges.get(sb.sandboxId)?.stop();
    const bridge = new HubVmBridge(
      sb,
      (sandboxId, items) => this.handleVmShellItems(sandboxId, items),
      (sandboxId, token) => this.urlTokenToSandbox.set(token, sandboxId),
      (sandbox, templates) => this.handleTemplatesHarvested(sandbox, templates),
      (sandboxId, providers) => this.handleVmProviderStatuses(sandboxId, providers),
      (sandboxId) => {
        this.adoptLocalProviderStreams(sandboxId);
        this.adoptKeepOpenStreams(sandboxId);
        this.adoptFanoutStreams(sandboxId);
        this.adoptDiscoveredServersStreams(sandboxId);
        this.handOffLocalVcsStreams(sandboxId);
        this.adoptThreadBoundQuietStreams(sandboxId);
        this.terminals.adoptBridge(bridge);
        if (this.lastPreviewProfiles !== undefined) {
          void this.bridges.get(sandboxId)?.callUnary("preview.reportProfiles", this.lastPreviewProfiles, 10_000);
        }
        this.replaySettingsOverlay(sandboxId);
      },
      {
        reconnectMs: () => this.bridgeReconnectMs,
        onConnectFailure: (sandboxId, failures) => {
          if (failures >= this.relayRepairAfterFailures) void this.repairLocalhostRelay(sandboxId, "bridge");
        },
        onClose: (sandboxId, bridge) => {
          if (this.bridges.get(sandboxId) === bridge) this.mcpGateway.onBridgeClose(sandboxId);
        },
      },
    );
    this.bridges.set(sb.sandboxId, bridge);
    bridge.start();
  }

  private async ensureBridgeOpen(sb: HubSandboxRecord, timeoutMs = 20_000): Promise<HubVmBridge> {
    let bridge = this.bridges.get(sb.sandboxId);
    if (!bridge) {
      this.attachBridge(sb);
      bridge = this.bridges.get(sb.sandboxId)!;
    }
    await bridge.waitUntilOpen(timeoutMs);
    return bridge;
  }

  private handleVmShellItems(sandboxId: string, items: unknown[]): void {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb) return;

    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;

      if (item.kind === "snapshot" && item.snapshot && typeof item.snapshot === "object") {
        const snap = item.snapshot as {
          projects?: Array<Record<string, unknown>>;
          threads?: Array<Record<string, unknown>>;
        };
        const vmProj = snap.projects?.find((p) => p.id === sb.vmProjectId);
        if (vmProj) {
          this.state.updateHub((h) => {
            h.projectTemplates[sb.project] = {
              ...(h.projectTemplates[sb.project] ?? {}),
              shell: { ...vmProj, id: sb.hubProjectId },
            };
          });
        }
        for (const project of snap.projects ?? []) {
          if (typeof project.id === "string" && project.id !== sb.vmProjectId) this.projectsWorkspace.adoptVmProject(sb, project.id, project);
        }
        // T3 0.1.13 follows the snapshot with one that only resolves the projects' repository identity:
        // its `threads` is empty and the app keeps the threads it has, so it neither lists nor removes chats
        if ("resolvedRepositoryIdentityRoots" in item) continue;
        const listed = new Set<string>();
        for (const t of snap.threads ?? []) {
          let rewritten = rewriteSandboxProjectIds(t, sb, "to-hub") as Record<string, unknown>;
          const tid = String(rewritten.id ?? "");
          if (!tid) continue;
          listed.add(tid);
          if (this.skipVmShellItem(tid)) continue;
          // Commands recorded while the VM slept and not delivered yet: the Hub's recorded state wins
          const overlaid = this.withQueuedCommands(sandboxId, tid, rewritten);
          if (!overlaid) continue;
          rewritten = overlaid;
          const previous = this.threadShells.get(tid);
          this.bindThreadToSandbox(tid, sandboxId);
          this.setThreadShell(tid, rewritten);
          if (typeof rewritten.worktreePath === "string" && rewritten.worktreePath) {
            this.bindWorktreeToSandbox(rewritten.worktreePath, sandboxId);
          }
          // New, or a row the Hub restored while the VM was down: the VM's live row wins (also over
          // the ended run the Hub showed while it was stopped, even when the stored row is the same)
          if (!previous || JSON.stringify(previous) !== JSON.stringify(rewritten) || wasStoppedMidRun(previous)) {
            this.broadcastShellItem({
              kind: "thread.updated",
              sequence: this.state.nextHubSequence(),
              location: "active",
              thread: this.servedShellRow(tid, rewritten),
            });
          }
        }
        // The snapshot lists every active thread of this VM (the bridge asks without `omitOlderSettled`
        // or `omitIdleSubagents`): a chat it no longer lists was archived or deleted while the Hub
        // was not listening. A trimmed snapshot (`olderSettled` set) proves nothing, so it removes none.
        const complete = !("olderSettled" in (item.snapshot as Record<string, unknown>));
        for (const tid of complete ? (this.state.getHubSandbox(sandboxId)?.threadIds ?? []) : []) {
          if (listed.has(tid) || this.pendingThreads.has(tid) || !this.threadShells.has(tid)) continue;
          this.deleteThreadShell(tid);
          this.broadcastShellItem({ kind: "thread.removed", sequence: this.state.nextHubSequence(), location: "active", threadId: tid });
        }
      } else if (item.kind === "project.updated" && item.project && typeof item.project === "object") {
        this.projectsWorkspace.handleVmProjectShell(sb, item.project);
      } else if (item.kind === "thread.updated" && item.thread && typeof item.thread === "object") {
        let rewritten = rewriteSandboxProjectIds(item.thread, sb, "to-hub") as Record<string, unknown>;
        const tid = String(rewritten.id ?? "");
        if (!tid || this.skipVmShellItem(tid)) continue;
        if (item.location !== "archive") {
          const overlaid = this.withQueuedCommands(sandboxId, tid, rewritten);
          if (!overlaid) continue;
          rewritten = overlaid;
        }
        this.bindThreadToSandbox(tid, sandboxId);
        // An archived thread leaves the active list (the merged snapshot's `threads`)
        if (item.location === "archive") this.deleteThreadShell(tid);
        else this.setThreadShell(tid, rewritten);
        if (typeof rewritten.worktreePath === "string" && rewritten.worktreePath) {
          this.bindWorktreeToSandbox(rewritten.worktreePath, sandboxId);
        }
        this.broadcastShellItem({
          kind: "thread.updated",
          sequence: this.state.nextHubSequence(),
          location: item.location ?? "active",
          thread: this.servedShellRow(tid, rewritten),
        });
      } else if (item.kind === "thread.removed" && typeof item.threadId === "string") {
        if (item.location !== "archive") this.deleteThreadShell(item.threadId);
        this.broadcastShellItem({
          kind: "thread.removed",
          sequence: this.state.nextHubSequence(),
          location: item.location ?? "active",
          threadId: item.threadId,
        });
      }
    }
  }

  /**
   * A failed chat keeps the Hub's row even if its VM (being destroyed) still reports the thread.
   * A booting chat the VM already lists is not launched again.
   */
  private skipVmShellItem(threadId: string): boolean {
    const pending = this.pendingThreads.get(threadId);
    if (!pending) return false;
    if (pending.record.phase === "failed") return true;
    pending.seenOnVm = true;
    return false;
  }

  /** Sends the Hub's current provider list to every client subscribed to `subscribeServerConfig`. */
  private broadcastProviderStatuses(): void {
    const cfg = this.buildHubServerConfig();
    for (const client of this.clients) {
      for (const [, sub] of client.data.localStreams) {
        if (sub.tag === "subscribeServerConfig") {
          sendRpcFrame(client, {
            _tag: "Chunk",
            requestId: sub.rawId,
            values: [{ version: 1, type: "providerStatuses", payload: { providers: cfg.providers } }],
          });
        }
      }
    }
  }

  /**
   * Replaces only `serverConfig.providers` in Hub state and broadcasts it. No-op when unchanged or
   * when no config was harvested yet (the bridge folds live statuses into its first harvest).
   * A VM's list goes through `ProviderStatusBook.merge` first, so a less informed VM does not erase
   * a status another live VM confirmed.
   */
  private applyProviderStatuses(providers: unknown[]): boolean {
    const current = this.state.getHub()?.serverConfig;
    if (!current || typeof current !== "object") return false;
    if (JSON.stringify(current.providers) === JSON.stringify(providers)) return false;
    this.state.updateHub((h) => {
      if (h.serverConfig && typeof h.serverConfig === "object") {
        h.serverConfig = { ...h.serverConfig, providers };
      }
    });
    this.broadcastProviderStatuses();
    return true;
  }

  private catalogVersionForSandbox(sandboxId: string): string | null {
    const sb = this.state.getHubSandbox(sandboxId);
    return sb ? this.sandboxT3Version(sb) : null;
  }

  private handleVmProviderStatuses(sandboxId: string, providers: unknown[]): void {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb) return;
    this.applyProviderStatuses(this.mergeVmProviders(sandboxId, providers));
    this.observeProviderSessions(sb, providers);
  }

  private withProviderAccountEmails(providers: unknown[]): unknown[] {
    let changed = false;
    const next = providers.map((raw) => {
      if (!raw || typeof raw !== "object") return raw;
      const provider = raw as {
        instanceId?: unknown;
        driver?: unknown;
        auth?: unknown;
        usageLimits?: unknown;
      };
      if (provider.driver !== "antigravity" || typeof provider.instanceId !== "string") return raw;
      if (!provider.auth || typeof provider.auth !== "object") return raw;
      const auth = provider.auth as Record<string, unknown>;
      if (auth.status !== "authenticated" || (typeof auth.email === "string" && auth.email.trim())) return raw;
      if (!provider.usageLimits || typeof provider.usageLimits !== "object") return raw;
      if ((provider.usageLimits as { needsUsageAccess?: unknown }).needsUsageAccess === true) return raw;
      const email = this.lifecycle.providerSessions.storedAccountEmail(provider.instanceId);
      if (!email) return raw;
      changed = true;
      return { ...(raw as Record<string, unknown>), auth: { ...auth, email } };
    });
    return changed ? next : providers;
  }

  /**
   * Records a VM's provider list and returns it merged with what other live VMs confirmed. A VM on an
   * older T3 keeps the newer model catalog; a VM with an older provider CLI (same T3 included) keeps
   * that provider's newer version, advisory and catalog, from the Hub's list or another live VM.
   */
  private mergeVmProviders(sandboxId: string, providers: unknown[], reportVersion?: string | null): unknown[] {
    const version = reportVersion ?? this.catalogVersionForSandbox(sandboxId);
    const isLive = (id: string) => this.isLiveSandbox(id);
    let merged = this.providerBook.merge(sandboxId, this.withProviderAccountEmails(providers), isLive, version);
    const cached = this.state.getHub()?.serverConfig;
    const cachedProviders = cached && typeof cached === "object" && Array.isArray(cached.providers) ? cached.providers : null;
    const cachedVersion = serverConfigT3Version(cached);
    if (cachedProviders) {
      const newerLiveReport = this.providerBook.newestReportedVersion(isLive);
      if (compareT3Versions(version, cachedVersion) < 0 || compareT3Versions(version, newerLiveReport) < 0) {
        merged = mergeProviderCatalogMetadata(merged, cachedProviders);
      }
    }
    const references = [
      ...(cachedProviders && compareT3Versions(cachedVersion, version) >= 0 ? cachedProviders : []),
      ...this.providerBook.peerEntries(sandboxId, isLive, version),
    ];
    return keepNewestProviderVersions(merged, references);
  }

  /** Feeds a booted VM's provider list to the session store (capture on `authenticated`). */
  private observeProviderSessions(sb: HubSandboxRecord, providers: unknown[]): void {
    // Records only exist once provisioning finished; skip VMs that are not live
    if (sb.phase !== "running" || this.destroyingSandboxes.has(sb.sandboxId)) return;
    this.lifecycle.providerSessions.observe(sb.sandboxId, providers, sb.createdAt);
  }

  /**
   * Re-checks one provider on the VM it was injected into and caches the answer. Never throws.
   * `refreshModels` makes T3 open a short session, which is what checks the sign-in: Antigravity's
   * plain health check never does, so without it the VM keeps reporting "not checked yet" (auth
   * `unknown`, no models) until a chat starts a session there.
   */
  private refreshInjectedProvider(sandboxId: string, instanceId: string): void {
    const bridge = this.bridges.get(sandboxId);
    if (!bridge) return;
    const input = { instanceId, refreshModels: true };
    void bridge
      .callUnary("server.refreshProviders", input, 150_000)
      .then((exit) => {
        if (exit._tag !== "Success" || !exit.value || typeof exit.value !== "object") {
          console.warn(`[sessions] refresh of ${instanceId} on ${sandboxId} after injection did not succeed`);
          return;
        }
        if (!this.state.getHubSandbox(sandboxId)) return;
        const value = exit.value as Record<string, unknown>;
        this.cacheRefreshedProviders(sandboxId, input, value);
        if (Array.isArray(value.providers)) {
          const sb = this.state.getHubSandbox(sandboxId);
          if (sb) this.observeProviderSessions(sb, value.providers);
        }
      })
      .catch(() => {});
  }

  /** Resolves once the current provider-update golden-snapshot round (if any) has settled. */
  waitForProviderUpdateBakes(): Promise<void> {
    return this.providerUpdateBakeActive ?? Promise.resolve();
  }

  private scheduleProviderUpdateBake(providerName?: string): void {
    if (this.stopped || !hasCapability(this.boat, "snapshots")) return;
    if (providerName) this.pendingProviderUpdateBake.add(providerName);
    if (this.pendingProviderUpdateBake.size === 0) return;
    if (this.providerUpdateBakeTimer) clearTimeout(this.providerUpdateBakeTimer);
    this.providerUpdateBakeTimer = null;
    // Still-running updates re-arm the debounce when they settle, so overlapping updates share one round
    if (this.inFlightProviderUpdates > 0) return;
    this.providerUpdateBakeTimer = setTimeout(() => {
      this.providerUpdateBakeTimer = null;
      if (this.inFlightProviderUpdates === 0) this.startProviderUpdateBakeWorker();
    }, this.providerUpdateBakeDebounceMs);
    (this.providerUpdateBakeTimer as { unref?: () => void }).unref?.();
  }

  private startProviderUpdateBakeWorker(): void {
    if (this.providerUpdateBakeActive || this.stopped) return;
    this.providerUpdateBakeActive = (async () => {
      try {
        while (this.pendingProviderUpdateBake.size > 0 && !this.stopped) {
          const providers = [...this.pendingProviderUpdateBake];
          this.pendingProviderUpdateBake.clear();
          try {
            await this.runProviderUpdateBakeRound(providers);
          } catch (err) {
            console.warn(`[hub] provider update snapshot round failed: ${redactForLog(err)}`);
          }
        }
      } finally {
        this.providerUpdateBakeActive = null;
        if (this.pendingProviderUpdateBake.size > 0) this.scheduleProviderUpdateBake();
      }
    })();
  }

  /**
   * Rebakes base-t3 with every outdated provider CLI updated, then rebakes the baked project snapshots
   * on that base. Project rebakes share the self-update background wave, so whichever base+projects
   * wave starts last cancels the older one and an older base's project bake never lands after a newer one.
   */
  private async runProviderUpdateBakeRound(providers: string[]): Promise<void> {
    console.log(`[hub] provider update(s) applied on running VMs; refreshing base-t3 for ${providers.join(", ")}`);
    // Projects an older wave still owed a rebake stay owed after it is cancelled
    const carried = new Set<string>();
    const takeOverProjectWave = () => {
      for (const name of this.selfUpdateBg?.inFlight ?? []) carried.add(name);
      this.cancelBackgroundProjectBakes();
    };
    takeOverProjectWave();
    const controller = new AbortController();
    this.providerUpdateBakeController = controller;
    try {
      // "all": with `boat.baseFrom` the base rebuilds from the template, so name-only updates would drop earlier ones
      await this.lifecycle.bake("base", { updateProviders: "all", signal: controller.signal });
    } catch (err) {
      if (!(err instanceof BakeCancelledError || controller.signal.aborted)) {
        console.warn(`[hub] base snapshot provider-update bake failed: ${redactForLog(err)}`);
      }
      return;
    } finally {
      if (this.providerUpdateBakeController === controller) this.providerUpdateBakeController = null;
    }
    if (this.stopped) return;

    takeOverProjectWave();
    const targets = this.selfUpdateProjectTargets().filter((name) => {
      if (carried.has(name) || this.state.getBake(name)) return true;
      console.log(`[hub] skipping provider-update rebake for "${name}": project has no snapshot yet`);
      return false;
    });
    if (targets.length === 0) {
      console.log(`[hub] provider update snapshot round finished (${providers.join(", ")}; no project snapshots to rebake)`);
      return;
    }
    console.log(`[hub] base-t3 refreshed after provider update(s); rebaking ${targets.length} project snapshot(s) in background`);
    this.startSelfUpdateProjectBakes(this.config.t3.version, this.config.t3.channel, targets);
    await this.waitForSelfUpdateProjectBakes();
  }

  /**
   * `server.updateProvider` is environment-wide in the Hub: the newest running VM answers the client,
   * while every other open VM receives the same provider update for its own runtime.
   */
  private async handleUpdateProvider(ws: ServerWebSocket<HubWsData>, reqId: string | number, payload: unknown): Promise<void> {
    this.inFlightProviderUpdates += 1;
    try {
      await this.updateProviderOnVms(ws, reqId, payload);
    } finally {
      this.inFlightProviderUpdates -= 1;
      if (this.inFlightProviderUpdates === 0) this.scheduleProviderUpdateBake();
    }
  }

  private async updateProviderOnVms(ws: ServerWebSocket<HubWsData>, reqId: string | number, payload: unknown): Promise<void> {
    const input = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const bridges = this.openRunningBridges();
    if (bridges.length === 0) {
      sendRpcExitFail(ws, reqId, {
        _tag: "ServerProviderUpdateError",
        provider: typeof input.provider === "string" ? input.provider : "unknown",
        reason: "No active Boat sandbox is running; start a thread first.",
      });
      return;
    }
    const calls = bridges.map((bridge) => ({ bridge, exit: bridge.callUnary("server.updateProvider", payload, 150_000) }));
    for (const { bridge, exit } of calls.slice(1)) {
      void exit.then((res) => {
        if (res._tag !== "Success") console.warn(`[hub] provider update not applied on ${bridge.sandbox.sandboxId}`);
      });
    }
    const primary = calls[0];
    const res = await primary.exit;
    if (res._tag !== "Success") {
      sendRpcFrame(ws, { _tag: "Exit", requestId: reqId, exit: { _tag: "Failure", cause: res.cause } });
      return;
    }
    let value = res.value;
    const rows = value && typeof value === "object" ? (value as { providers?: unknown }).providers : undefined;
    if (Array.isArray(rows)) {
      const merged = this.mergeVmProviders(primary.bridge.sandbox.sandboxId, rows);
      value = { ...(value as object), providers: providersWithCurrentUsageAccess(merged, this.state.getHub()?.serverConfig?.settings) };
      this.applyProviderStatuses(merged);
    }
    sendRpcExitSuccess(ws, reqId, value);
    // T3 also answers Success for failed or no-op updates; only a real CLI change is worth a golden snapshot
    const instanceId = typeof input.instanceId === "string" ? input.instanceId.trim() : "";
    const provider = typeof input.provider === "string" ? input.provider.trim() : "";
    const row = (Array.isArray(rows) ? rows : []).find((r): r is { instanceId?: unknown; driver?: unknown; updateState?: { status?: unknown } } =>
      Boolean(r) && typeof r === "object" && (instanceId ? r.instanceId === instanceId : r.instanceId === provider || r.driver === provider),
    );
    if (row?.updateState?.status === "succeeded") this.scheduleProviderUpdateBake(instanceId || provider);
  }

  /** MCP catalog refreshes are best-effort, bounded, and single-flight. */
  private refreshProvidersForMcp(): Promise<void> {
    if (!this.mcpProviderRefresh) {
      this.mcpProviderRefresh = (async () => {
        try {
          await this.forwardRefreshProviders({ refreshModels: true }, "hub-mcp", 25_000);
        } catch {
          // No running VM, an unhealthy VM or a refused refresh still leaves the cache usable.
        } finally {
          this.mcpProviderRefresh = null;
        }
      })();
    }
    return this.mcpProviderRefresh;
  }

  /**
   * Forwards `server.refreshProviders` to a live VM and caches its answer. Returns null with no
   * open VM bridge or when the forward fails, so the caller replies from the Hub cache.
   */
  private async forwardRefreshProviders(payload: unknown, clientId: string, timeoutMs = 150_000): Promise<Record<string, unknown> | null> {
    const input = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const instanceId = providerInstanceIdOf(input);
    const candidates = this.liveSandboxIds()
      .filter((id) => !this.inFlightSleeps.has(id) && !this.upsizeProgress.has(id))
      .map((id) => this.bridges.get(id))
      .filter((b): b is HubVmBridge => b?.isOpen() === true)
      .sort((a, b) => compareT3Versions(this.sandboxT3Version(b.sandbox), this.sandboxT3Version(a.sandbox)));
    if (candidates.length === 0) return null;

    const healthy = (b: HubVmBridge) => this.providerSetupVmHealthy(b.sandbox.sandboxId);
    const load = (b: HubVmBridge) => this.vmRunLoad(b.sandbox.sandboxId, instanceId ?? "");
    let bridge: HubVmBridge | undefined;
    if (instanceId) {
      const stickyId = this.providerSetupRouter.stickyVm(clientId, instanceId);
      const sticky = candidates.find((b) => b.sandbox.sandboxId === stickyId);
      if (sticky) {
        const otherHealthy = candidates.some((b) => b !== sticky && healthy(b) && !load(b).onInstance);
        if ((healthy(sticky) && !load(sticky).onInstance) || !otherHealthy) bridge = sticky;
      }
    }
    if (!bridge) {
      // Catalog freshness beats idle/busy tie-breaking: pick within the newest healthy T3 version
      // tier, never dropping to an older idle VM merely because the newest VM is running a turn.
      const healthyCandidates = candidates.filter(healthy);
      const tierPool = healthyCandidates.length > 0 ? healthyCandidates : candidates;
      let newestVersion: string | null = null;
      for (const candidate of tierPool) {
        const version = this.sandboxT3Version(candidate.sandbox);
        if (compareT3Versions(version, newestVersion) > 0) newestVersion = version;
      }
      const newestTier = tierPool.filter((b) => compareT3Versions(this.sandboxT3Version(b.sandbox), newestVersion) === 0);
      // Within that tier the newest provider CLIs win too (the instance asked for, else all of them):
      // a VM restored from a fresh base bake over a long-lived one. Then idle VMs, then the newest VM.
      const cachedProviders = this.state.getHub()?.serverConfig?.providers;
      const stale = this.providerBook.staleProviderCounts(
        newestTier.map((b) => b.sandbox.sandboxId),
        Array.isArray(cachedProviders) ? cachedProviders : [],
        instanceId ?? undefined,
      );
      const fewestStale = Math.min(...stale.values());
      const createdAtMs = (b: HubVmBridge) => Date.parse(this.state.getHubSandbox(b.sandbox.sandboxId)?.createdAt ?? "") || 0;
      const freshest = newestTier
        .filter((b) => stale.get(b.sandbox.sandboxId) === fewestStale)
        .sort((a, b) => createdAtMs(b) - createdAtMs(a));
      bridge = instanceId
        ? (freshest.find((b) => !load(b).any) ?? freshest.find((b) => !load(b).onInstance) ?? freshest[0])
        : (freshest.find((b) => !load(b).any) ?? freshest[0]);
    }
    if (!bridge) return null;
    // Antigravity validation alone can take ~90s on a VM; MCP callers use a shorter bounded timeout.
    const exit = await bridge.callUnary("server.refreshProviders", input, timeoutMs);
    if (exit._tag !== "Success" || !exit.value || typeof exit.value !== "object") return null;
    const value = exit.value as Record<string, unknown>;
    return this.cacheRefreshedProviders(bridge.sandbox.sandboxId, input, value);
  }

  /**
   * Merges a `server.refreshProviders` reply from a VM into the Hub's cached provider list. Returns
   * the reply with that VM's list merged like a status report (`mergeVmProviders`).
   */
  private cacheRefreshedProviders(
    sandboxId: string,
    input: Record<string, unknown>,
    value: Record<string, unknown>,
  ): Record<string, unknown> {
    const raw = value.providers;
    // An empty reply (omitProviders / modelCatalogOnly) and per-cwd snapshots are not the machine list
    if (Array.isArray(raw) && raw.length > 0 && input.cwd === undefined) {
      const replied = this.mergeVmProviders(sandboxId, raw);
      value = { ...value, providers: providersWithCurrentUsageAccess(replied, this.state.getHub()?.serverConfig?.settings) };
      const cached = this.state.getHub()?.serverConfig?.providers;
      let next: unknown[] = replied;
      if (typeof input.instanceId === "string" && Array.isArray(cached)) {
        const byId = new Map<unknown, unknown>();
        for (const p of replied) byId.set((p as { instanceId?: unknown } | null)?.instanceId, p);
        next = cached.map((p) => {
          const id = (p as { instanceId?: unknown } | null)?.instanceId;
          if (!byId.has(id)) return p;
          const replacement = byId.get(id);
          byId.delete(id);
          return replacement;
        });
        next.push(...byId.values());
      }
      this.applyProviderStatuses(next);
    }
    return value;
  }

  private handleTemplatesHarvested(
    sandbox: HubSandboxRecord,
    templates: { serverConfig?: Record<string, unknown>; lifecycleEvents?: unknown[]; vcsRefs?: unknown },
  ): void {
    let changed = false;
    const reportedVersion = serverConfigT3Version(templates.serverConfig);
    if (reportedVersion && reportedVersion !== normalizeT3Version(sandbox.t3Version)) {
      this.state.updateHubSandbox(sandbox.sandboxId, (sb) => {
        sb.t3Version = reportedVersion;
      });
      sandbox = { ...sandbox, t3Version: reportedVersion };
    }
    // The harvested list is this VM's report: merged like any other, so it does not erase another VM's
    let serverConfig = templates.serverConfig && portableServerConfig(templates.serverConfig);
    const reportedCatalogVersion = reportedVersion ?? normalizeT3Version(sandbox.t3Version);
    if (serverConfig && Array.isArray(serverConfig.providers)) {
      const merged = this.mergeVmProviders(sandbox.sandboxId, serverConfig.providers, reportedCatalogVersion);
      if (merged !== serverConfig.providers) serverConfig = { ...serverConfig, providers: merged };
    }
    const cachedBeforeHarvest = this.state.getHub()?.serverConfig ?? null;
    const cachedVersion = serverConfigT3Version(cachedBeforeHarvest);
    const olderReportedConfig = Boolean(
      serverConfig && cachedBeforeHarvest && compareT3Versions(reportedCatalogVersion, cachedVersion) < 0,
    );
    this.state.updateHub((h) => {
      if (serverConfig) {
        const replayed = this.replayedSettings.get(sandbox.sandboxId);
        let next = replayed
          ? { ...serverConfig, settings: replayed }
          : this.withSettingsOverlay(serverConfig, h.settingsOverlay);
        if (olderReportedConfig && h.serverConfig && typeof h.serverConfig === "object") {
          // A stale VM still owns live non-catalog state (including settings), but its T3 must not
          // roll the environment back to its older server version or model catalog. `serverConfig`'s
          // providers were already catalog-merged in `mergeVmProviders`, so only fill a missing list.
          if (!Array.isArray(next.providers) && Array.isArray(h.serverConfig.providers)) {
            next = { ...next, providers: h.serverConfig.providers };
          }
          if (cachedVersion) {
            const environment =
              next.environment && typeof next.environment === "object" && !Array.isArray(next.environment)
                ? (next.environment as Record<string, unknown>)
                : {};
            next = { ...next, environment: { ...environment, serverVersion: cachedVersion } };
          }
        }
        h.serverConfig = next;
        changed = true;
      }
      if (templates.lifecycleEvents && templates.lifecycleEvents.length > 0) {
        h.lifecycleEvents = templates.lifecycleEvents;
        changed = true;
      }
    });
    if (changed && templates.serverConfig) {
      // Push updated real ServerConfig to any already-connected clients
      this.broadcastProviderStatuses();
      const settings = this.state.getHub()?.serverConfig?.settings;
      if (isFullServerSettings(settings)) this.broadcastSettings(settings);
    }
    // The first snapshot is not sent to onProviderStatuses; a VM may already be signed in (e.g. after a Hub restart)
    const providers = templates.serverConfig?.providers;
    const live = this.state.getHubSandbox(sandbox.sandboxId);
    if (live && Array.isArray(providers)) this.observeProviderSessions(live, providers);
    // Refresh this project's refs from the VM's own T3 (newer than a bake's), keeping what every chat shares
    const project = this.state.getAllProjects(this.config)[sandbox.project];
    const bridge = this.bridges.get(sandbox.sandboxId);
    if (project && bridge?.isOpen()) {
      void bridge.callUnary("vcs.listRefs", { cwd: project.workdir }).then((res) => {
        const vcsRefs = res._tag === "Success" ? templateVcsRefs(res.value) : null;
        if (vcsRefs) {
          const defaultBranch = defaultBranchOfRefs(vcsRefs);
          this.state.updateHub((h) => {
            h.projectTemplates[sandbox.project] = {
              ...(h.projectTemplates[sandbox.project] ?? {}),
              vcsRefs,
              ...(defaultBranch ? { defaultBranch } : {}),
            };
          });
        }
      });
    }
  }

  /**
   * A VM's settings snapshot with the user's overlay applied. The snapshot can predate the overlay
   * replay (boot cache, or a VM resumed from an old disk), so it never overwrites newer changes.
   */
  private withSettingsOverlay(
    serverConfig: Record<string, unknown>,
    overlay: Parameters<typeof applySettingsOverlay>[1],
  ): Record<string, unknown> {
    if (isEmptySettingsOverlay(overlay) || !isFullServerSettings(serverConfig.settings)) return serverConfig;
    return { ...serverConfig, settings: applySettingsOverlay(serverConfig.settings, overlay) };
  }

  private handleUpdateSettings(ws: ServerWebSocket<HubWsData>, reqId: string | number, payload: unknown): Promise<void> {
    const run = this.settingsQueue.then(() => this.runUpdateSettings(ws, reqId, payload));
    this.settingsQueue = run.catch(() => {});
    return run.catch((err) => {
      console.error(`[hub] settings update failed: ${err instanceof Error ? err.name : "error"}`);
      sendRpcExitFailure(ws, reqId, "Settings update failed");
    });
  }

  /**
   * `server.updateSettings`: forwards the update to every running VM and answers with the first
   * VM's result (T3 applied it there). With no VM, applies it to the Hub's copy. Either way it is
   * recorded in the overlay that new VMs replay, and pushed to `subscribeServerConfig` clients.
   */
  private async runUpdateSettings(ws: RpcFrameTarget, reqId: string | number, payload: unknown): Promise<void> {
    const parsed = parseSettingsUpdate(payload);
    if (!parsed.ok) {
      // A T3 server answers a payload its schema rejects with a defect, not a typed error
      sendRpcExitFailure(ws, reqId, parsed.message);
      return;
    }
    const input = this.mcpGateway.translateSettingsUpdateAliases(parsed.value);
    const current = this.buildHubServerConfig().settings;
    const mutation = input.providerInstanceMutation;
    if (
      mutation?.operation === "create" &&
      isFullServerSettings(current) &&
      Object.hasOwn(current.providerInstances as Record<string, unknown>, mutation.instanceId)
    ) {
      sendRpcExitFail(ws, reqId, {
        _tag: "ServerSettingsError",
        settingsPath: VM_SETTINGS_PATH,
        operation: "create-provider-instance",
        providerInstanceId: mutation.instanceId,
      });
      return;
    }

    const summary = describeSettingsUpdate(input);
    const forwarded = forwardableSettingsUpdate(input);
    const bridges = this.openRunningBridges();
    const sendTo = (b: (typeof bridges)[number]) => ({
      bridge: b,
      exit: b.callUnary(
        "server.updateSettings",
        rewriteProjectIdsAndKeys(forwarded, b.sandbox.hubProjectId, b.sandbox.vmProjectId),
        15_000,
      ),
    });
    const primary = bridges[0] ? sendTo(bridges[0]) : undefined;
    // Await the primary before fanout: if its T3 rejects the update, secondaries must never apply it.
    const primaryResult = primary ? await primary.exit : undefined;
    const primaryRejected = primaryResult !== undefined && primaryResult._tag === "Failure" && !isHubTransportFailure(primaryResult.cause);
    const calls = [
      ...(primary ? [primary] : []),
      ...(primaryRejected ? [] : bridges.slice(1).map(sendTo)),
    ];
    for (const { bridge, exit } of calls.slice(1)) {
      void exit.then((res) => {
        if (res._tag === "Success") return;
        console.warn(`[hub] settings update ${summary} not applied on ${bridge.sandbox.sandboxId}; resyncing its overlay`);
        this.resyncSettingsOnSandbox(bridge.sandbox.sandboxId);
      });
    }

    let settings: Record<string, unknown> | null = null;
    if (primary) {
      const res = primaryResult!;
      if (res._tag === "Success" && isFullServerSettings(res.value)) {
        settings = rewriteProjectIdsAndKeys(res.value, primary.bridge.sandbox.vmProjectId, primary.bridge.sandbox.hubProjectId) as Record<
          string,
          unknown
        >;
      } else if (primaryRejected) {
        // The VM's T3 rejected it: pass its error through unchanged and record nothing
        console.warn(`[hub] settings update ${summary} rejected by ${primary.bridge.sandbox.sandboxId}`);
        sendRpcFrame(ws, { _tag: "Exit", requestId: reqId, exit: { _tag: "Failure", cause: (res as { cause: unknown }).cause } });
        return;
      }
    }
    const applyLocally = settings === null;
    if (applyLocally) {
      if (!isFullServerSettings(current)) {
        // Nothing to apply the patch to before any VM has booted once
        sendRpcExitFail(ws, reqId, { _tag: "ServerSettingsError", settingsPath: VM_SETTINGS_PATH, operation: "read-file" });
        return;
      }
      settings = applySettingsUpdate(current, input);
    }

    const before = isFullServerSettings(current) ? current : {};
    const nextOverlay = recordSettingsUpdate(this.state.getHub()?.settingsOverlay, input, before);
    if (!applyLocally && isFullServerSettings(settings)) {
      // Never re-apply unrelated accumulated overlay entries over a primary VM's authoritative reply:
      // that would resurrect stale values after a newer VM normalized this update. Re-apply only this
      // update, and only when the primary is older than the Hub target or demonstrably dropped a key.
      const targetVersion = normalizeT3Version(this.config.t3.version);
      const primaryVersion = primary ? this.sandboxT3Version(primary.bridge.sandbox) : null;
      const primaryIsAuthoritative =
        primaryVersion !== null &&
        (targetVersion === null || targetVersion === "latest" || compareT3Versions(primaryVersion, targetVersion) >= 0);
      if (!primaryIsAuthoritative) {
        settings = applySettingsUpdate(settings, input);
      } else {
        const missingPatch = Object.fromEntries(
          Object.entries(input.patch).filter(([key, value]) => value !== undefined && !Object.hasOwn(settings as Record<string, unknown>, key)),
        );
        const instances = isFullServerSettings(settings) && typeof settings.providerInstances === "object" && settings.providerInstances !== null
          ? (settings.providerInstances as Record<string, unknown>)
          : {};
        const mutationMissing =
          mutation !== undefined &&
          (mutation.operation === "remove" ? Object.hasOwn(instances, mutation.instanceId) : !Object.hasOwn(instances, mutation.instanceId));
        if (Object.keys(missingPatch).length > 0 || mutationMissing) {
          settings = applySettingsUpdate(settings, {
            patch: missingPatch,
            ...(mutationMissing ? { providerInstanceMutation: mutation } : {}),
          });
        }
      }
    }
    this.state.updateHub((h) => {
      h.settingsOverlay = nextOverlay;
      if (h.serverConfig && typeof h.serverConfig === "object") {
        h.serverConfig = { ...h.serverConfig, settings };
      }
    });
    console.log(`[hub] settings update ${summary} applied (${applyLocally ? "Hub copy only, no VM" : `${calls.length} VM(s)`})`);
    const cached = this.state.getHub()?.serverConfig?.providers;
    const providers = applyLocally ? providersWithInstanceEnabled(cached, mutation) : null;
    if (providers) this.applyProviderStatuses(providers);
    this.broadcastSettings(settings!, providers ? undefined : before);
    sendRpcExitSuccess(ws, reqId, settings);
  }

  /** Sends `settingsUpdated` to every client subscribed to `subscribeServerConfig`, as T3 does. */
  private broadcastSettings(settings: Record<string, unknown>, previous?: unknown): void {
    // A harvest or an enabled switch already pushed the providers. Otherwise a change
    // in consent alone can change what clients should see, even without a VM report.
    const cached = this.state.getHub()?.serverConfig?.providers;
    if (previous && Array.isArray(cached) && cached.some((p) => hasStaleUsagePrompt(p, previous) !== hasStaleUsagePrompt(p, settings))) {
      this.broadcastProviderStatuses();
    }
    for (const client of this.clients) {
      for (const [, sub] of client.data.localStreams) {
        if (sub.tag === "subscribeServerConfig") {
          sendRpcFrame(client, {
            _tag: "Chunk",
            requestId: sub.rawId,
            values: [{ version: 1, type: "settingsUpdated", payload: { settings } }],
          });
        }
      }
    }
  }

  private sandboxT3Version(sb: HubSandboxRecord): string | null {
    if (typeof sb.t3Version === "string" && sb.t3Version) return sb.t3Version;
    // Records written before versions were tracked can use the bake only when the VM was created from it.
    const bake = this.state.getBake(sb.project) ?? (sb.snapshot === this.config.boat.baseSnapshot ? this.state.getBake("base") : undefined);
    if (bake && bake.snapshot === sb.snapshot && bake.bakedAt <= sb.createdAt) return bake.t3Version;
    return null;
  }

  /** Open running bridges, with the newest/target T3 first: it is the authoritative settings writer. */
  /** Running VMs whose bridge is open now, by sandbox id; never one sleeping, going to sleep or being destroyed. */
  private openPeerBridges(): Array<{ sandbox: HubSandboxRecord; bridge: HubVmBridge }> {
    const open: Array<{ sandbox: HubSandboxRecord; bridge: HubVmBridge }> = [];
    for (const sandbox of this.state.listHubSandboxes()) {
      if (sandbox.phase !== "running" || this.destroyingSandboxes.has(sandbox.sandboxId) || this.inFlightSleeps.has(sandbox.sandboxId)) continue;
      const bridge = this.bridges.get(sandbox.sandboxId);
      if (bridge?.isOpen()) open.push({ sandbox, bridge });
    }
    return open.sort((a, b) => a.sandbox.sandboxId.localeCompare(b.sandbox.sandboxId));
  }

  /** What this device may do: the access a scoped (MCP/peer) credential was granted, else full access. */
  private clientPermissions(clientId: string): readonly string[] {
    const record = this.state.getHub()?.clients.find((c) => c.id === clientId);
    return record?.scopes ?? (record?.access ? mcpClientScopes(record.access) : DEFAULT_T3_PERMISSIONS);
  }

  private openRunningBridges(): HubVmBridge[] {
    const target = normalizeT3Version(this.config.t3.version);
    return this.state
      .listHubSandboxes()
      .filter((s) => s.phase === "running" && !this.destroyingSandboxes.has(s.sandboxId))
      .map((s) => this.bridges.get(s.sandboxId))
      .filter((b): b is HubVmBridge => !!b?.isOpen())
      .sort((a, b) => {
        const av = this.sandboxT3Version(a.sandbox);
        const bv = this.sandboxT3Version(b.sandbox);
        const aTarget = target !== null && target !== "latest" && sameT3Version(av, target);
        const bTarget = target !== null && target !== "latest" && sameT3Version(bv, target);
        if (aTarget !== bTarget) return aTarget ? -1 : 1;
        return compareT3Versions(bv, av);
      });
  }

  /** Answers Usage panel reads from every live VM plus the durable harvests of absent VMs. */
  private async handleGetUsageSummary(ws: ServerWebSocket<HubWsData>, reqId: string | number, payload: unknown): Promise<void> {
    const input = (payload ?? {}) as UsageSummaryInput;
    try {
      validateUsageSummaryInput(input);
    } catch (err) {
      sendRpcExitFail(ws, reqId, {
        _tag: "UsageReadError",
        reason: "invalidWindow",
        detail: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const canonicalInput = canonicalUsageSummaryInput(input);
    const started = Date.now();
    const livePromise = this.readLiveUsageSummaries(canonicalInput);
    const settings = this.buildHubServerConfig().settings;
    const parts: Array<{
      buckets: UsageSummary["buckets"];
      sources: UsageSummary["sources"];
      pricing: UsagePricing;
      accessRequests?: UsageSummary["accessRequests"];
      sharedAccountPriority?: number;
    }> = [];
    const liveRows = await livePromise;
    const live = new Map(liveRows.map(row => [row.sandboxId, row.summary]));
    for (const harvest of this.usageStore.list()) {
      try {
        const saved = usagePartFromHarvest(harvest, canonicalInput, settings, this.usageStore.loadRates());
        const current = live.get(harvest.sandboxId);
        if (current) {
          live.set(harvest.sandboxId, withSavedUsage(current, saved));
        } else {
          parts.push(namespaceUsagePartForSandbox(harvest.sandboxId, {
            ...saved, sharedAccountPriority: 0, harvestedAt: harvest.harvestedAt,
          }));
        }
      } catch (err) {
        console.warn(`[hub] usage harvest for ${harvest.sandboxId} could not be aggregated: ${redactForLog(err)}`);
        if (harvest.summary) {
          parts.push(
            namespaceUsagePartForSandbox(harvest.sandboxId, {
              buckets: [],
              sources: harvest.summary.sources,
              pricing: harvest.summary.pricing,
            }),
          );
        }
      }
    }
    for (const [sandboxId, summary] of live) {
      parts.push(
        namespaceUsagePartForSandbox(sandboxId, {
          buckets: summary.buckets,
          sources: summary.sources,
          pricing: summary.pricing,
          ...(summary.accessRequests ? { accessRequests: summary.accessRequests } : {}),
          sharedAccountPriority: 1,
        }),
      );
    }
    const summary = buildMergedUsageSummary(canonicalInput, dedupeSharedAccountUsageParts(parts), Date.now() - started);
    sendRpcExitSuccess(ws, reqId, summary);
  }

  /** Reads one exact usage window from every running VM; failures are isolated per VM. */
  private async readLiveUsageSummaries(input: UsageSummaryInput): Promise<Array<{ sandboxId: string; summary: UsageSummary }>> {
    const sandboxes = this.state
      .listHubSandboxes()
      .filter((sandbox) => sandbox.phase === "running" && !this.destroyingSandboxes.has(sandbox.sandboxId))
      .sort((a, b) => a.sandboxId.localeCompare(b.sandboxId));
    if (sandboxes.length === 0) return [];
    const rows = await Promise.all(
      sandboxes.map(async (sandbox) => {
        const deadlineAt = Date.now() + this.usageLiveQueryTimeoutMs;
        const remaining = () => Math.max(1, deadlineAt - Date.now());
        try {
          const open = this.bridges.get(sandbox.sandboxId);
          const bridge = open?.isOpen() === true ? open : await this.ensureBridgeOpen(sandbox, remaining());
          // The hub's revision digests the aggregate of all VMs, so it is not a valid conditional
          // revision for any one VM. Always ask VMs for their full bucket payload; the hub still
          // honors the client's ifRevision after merging.
          const { ifRevision: _hubRevision, ...vmInput } = input;
          const exit = await bridge.callUnary("server.getUsageSummary", vmInput, remaining());
          if (exit._tag !== "Success") {
            console.warn(`[hub] usage read from ${bridge.sandbox.sandboxId} failed: ${formatRpcFailure(exit.cause)}`);
            return null;
          }
          const summary = exit.value as UsageSummary | null;
          if (!summary || !Array.isArray(summary.buckets) || !Array.isArray(summary.sources) || !summary.pricing) {
            console.warn(`[hub] usage read from ${bridge.sandbox.sandboxId} returned an unrecognized summary`);
            return null;
          }
          return { sandboxId: bridge.sandbox.sandboxId, summary };
        } catch (err) {
          console.warn(`[hub] usage read from ${sandbox.sandboxId} failed: ${redactForLog(err)}`);
          return null;
        }
      }),
    );
    return rows.filter((row): row is { sandboxId: string; summary: UsageSummary } => row !== null);
  }

  /** Refreshes rates on all running VMs, then answers with the freshest/cached rate metadata available. */
  private async handleRefreshUsageRates(ws: ServerWebSocket<HubWsData>, reqId: string | number, payload: unknown): Promise<void> {
    const bridges = this.openRunningBridges();
    const values: Array<UsagePricing | null> = [];
    if (bridges.length > 0) {
      const exits = await Promise.all(
        bridges.map(async (bridge) => {
          try {
            return await bridge.callUnary("server.refreshUsageRates", payload ?? {}, this.usageRefreshTimeoutMs);
          } catch {
            return null;
          }
        }),
      );
      for (const [index, exit] of exits.entries()) {
        if (exit?._tag === "Success" && exit.value && typeof exit.value === "object") {
          values.push(exit.value as UsagePricing);
        } else if (exit?._tag === "Failure") {
          console.warn(`[hub] usage-rate refresh on ${bridges[index]!.sandbox.sandboxId} failed: ${formatRpcFailure(exit.cause)}`);
        }
      }
    }
    for (const harvest of this.usageStore.list()) values.push(harvest.pricing ?? harvest.summary?.pricing ?? null);
    sendRpcExitSuccess(ws, reqId, chooseUsagePricing(values));
  }

  /** Starts a harvest without blocking the lifecycle path that triggered it. Lifecycle scans are always forced: a merely recent harvest can predate the last turns before sleep. */
  private scheduleUsageHarvest(sandboxId: string, reason: string): void {
    void this.harvestHubSandboxUsage(sandboxId, { force: true }).then(async (ok) => {
      if (!ok && reason === "turn" && !this.vmHealthBusy(sandboxId) && this.state.getHubSandbox(sandboxId)?.phase === "running") {
        ok = await this.harvestHubSandboxUsage(sandboxId);
      }
      if (!ok) console.warn(`[hub] opportunistic usage harvest of ${sandboxId} did not complete (${reason})`);
    }).catch(err => console.warn(`[hub] usage harvest of ${sandboxId} failed (${reason}): ${redactForLog(err)}`));
    if (this.bridges.get(sandboxId)?.isOpen()) {
      void this.harvestHubSandboxWrapped(sandboxId, { existingBridgeOnly: true }).catch(() => {});
    }
  }

  /** At most one scan and one queued final read per VM. */
  harvestHubSandboxUsage(sandboxId: string, opts: { force?: boolean } = {}): Promise<boolean> {
    const running = this.usageHarvests.get(sandboxId);
    if (running !== undefined) {
      if (!opts.force || this.usageForcedHarvests.has(running)) return running;
      // A scan already in flight may have read the transcript before the user's latest turn.
      // Chain one final scan after it instead of treating that early snapshot as the sleep harvest.
      const chained = (async () => {
        await running.catch(() => false);
        return this.performUsageHarvest(sandboxId);
      })();
      this.usageForcedHarvests.add(chained);
      this.usageHarvests.set(sandboxId, chained);
      void chained.finally(() => {
        if (this.usageHarvests.get(sandboxId) === chained) this.usageHarvests.delete(sandboxId);
      });
      return chained;
    }
    const task = this.performUsageHarvest(sandboxId);
    this.usageHarvests.set(sandboxId, task);
    void task.finally(() => {
      if (this.usageHarvests.get(sandboxId) === task) this.usageHarvests.delete(sandboxId);
    });
    return task;
  }

  private async performUsageHarvest(sandboxId: string): Promise<boolean> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || sb.phase !== "running") return false;
    try {
      const summary = await this.scanVmUsage(sb).catch(err => {
        console.warn(`[hub] usage scan of ${sandboxId} failed: ${redactForLog(err)}`);
        return null;
      });
      // A failed RPC can still leave a usable file. Salvage it without calling
      // that stale copy a successful final scan or releasing the idle disk.
      const saved = await this.persistUsageCaches(sandboxId, summary);
      return saved && !!summary;
    } catch (err) {
      console.warn(`[hub] usage harvest of ${sandboxId} failed: ${redactForLog(err)}`);
      return false;
    }
  }

  /** Force a broad scan. Its timestamped cache supports exact client windows later. */
  private async scanVmUsage(sb: HubSandboxRecord): Promise<UsageSummary | null> {
    const { sandboxId } = sb;
    const bridge = await this.ensureBridgeOpen(sb, Math.min(10_000, this.usageHarvestScanTimeoutMs));
    const scanInput: UsageSummaryInput = {
      sinceDay: "1970-01-01",
      untilDay: "2100-12-31",
      timeZone: "UTC",
      resolution: "day",
      awaitRefresh: true,
      provisional: false,
    };
    // getUsageSummary already reports the VM's pricing revision. Only an explicit
    // refresh from the client should force a network refresh on every running VM.
    const scanExit = await bridge.callUnary("server.getUsageSummary", scanInput, this.usageHarvestScanTimeoutMs);
    if (scanExit._tag !== "Success" || !scanExit.value || typeof scanExit.value !== "object") {
      if (scanExit._tag === "Failure") console.warn(`[hub] usage harvest scan of ${sandboxId} failed: ${formatRpcFailure(scanExit.cause)}`);
      return null;
    }
    const summary = scanExit.value as UsageSummary;
    if (!Array.isArray(summary.buckets) || !Array.isArray(summary.sources) || !summary.pricing) return null;
    return summary;
  }

  private async persistUsageCaches(sandboxId: string, summary: UsageSummary | null): Promise<boolean> {
    const canDownload = sandboxTraits(this.boat, sandboxId).canDownload;
    if (!summary && !canDownload) return false;
    const sharedRatesBefore = this.usageStore.loadRates();
    const scanRatesAtMs = Date.parse(summary?.pricing.fetchedAt ?? "");
    // The rate document is several MB and prices history identically across VMs. Download it only
    // when this VM reports a newer fetch than the shared copy (or when there is no shared copy yet).
    const shouldDownloadRates =
      sharedRatesBefore === null || (Number.isFinite(scanRatesAtMs) && scanRatesAtMs > sharedRatesBefore.fetchedAtMs);

    // One budget across every cache version, even if the provider ignores its
    // timeout. A best-effort salvage during deletion shares the teardown bound.
    const budget = !summary && this.destroyingSandboxes.has(sandboxId)
      ? this.lifecycle.providerSessions.teardownTimeoutMs
      : this.usageHarvestTransferTimeoutSecs * 1000;
    const tmp = mkdtempSync(join(tmpdir(), "t3-usage-harvest-"));
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), budget); });
    const deadline = Date.now() + budget;
    const download = async (remote: string): Promise<string | null> => {
      const remaining = deadline - Date.now();
      if (!canDownload || !this.boat.download || remaining <= 0) return null;
      const local = join(tmp, basename(remote));
      try {
        const copy = this.boat.download(sandboxId, remote, local, Math.ceil(remaining / 1000));
        if (await Promise.race([copy, timeout]) === null) return null;
        return readFileSync(local, "utf8");
      } catch {
        return null;
      }
    };
    try {
      const hostPromise = this.boat
        .exec(sandboxId, `cat ${USAGE_HOST_ID_PATH} 2>/dev/null || true`, 5)
        .then((res) => (res.exitCode === 0 ? res.stdout.trim() || null : null))
        .catch(() => null);
      // T3 writes scan-cache updates on a short debounce after the scan completes.
      if (summary && canDownload) await Bun.sleep(this.usageHarvestPersistWaitMs);
      const readJson = async (remotePath: string): Promise<unknown> => {
        const data = await download(remotePath);
        if (!data) return null;
        try {
          return JSON.parse(data);
        } catch {
          return null;
        }
      };
      const readCache = async (remotePath: string, decode: (document: unknown) => UsageScanData | null) =>
        decode(await readJson(remotePath));
      const scanPromise = (async () => {
        for (const { base, changes } of VM_USAGE_SCAN_CACHE_PATHS) {
          // Changes first: a base rewritten between both reads already contains them.
          const patch = changes === null ? null : await readJson(changes);
          const decoded = decodeUsageScanCacheWithChanges(await readJson(base), patch);
          if (decoded) return decoded;
        }
        return null;
      })();
      const ratesPromise = shouldDownloadRates
        ? download(VM_USAGE_MODEL_RATES_PATH)
        : Promise.resolve(null);
      const [hostId, ratesText, ...caches] = await Promise.all([
        Promise.race([hostPromise, timeout]),
        ratesPromise,
        scanPromise,
        readCache(VM_USAGE_OPENCODE_CACHE_PATH, decodeOpenCodeUsageCache),
        readCache(VM_USAGE_CURSOR_CACHE_PATH, decodeCursorUsageCache),
        readCache(VM_USAGE_ANTIGRAVITY_CACHE_PATH, decodeAntigravityUsageCache),
      ]);
      const scan = mergeUsageScanData(caches);
      if (!summary && !scan?.files.some(f => f.records.length)) return false;
      // An empty cache from another provider must not hide that the main one could not be read.
      if (summary?.buckets.length ? !scan?.files.some(f => f.records.length) : !scan) {
        console.warn(`[hub] usage harvest of ${sandboxId} has no decodable usage cache; keeping only its broad summary fallback`);
      }
      let rates: UsageHarvest["rates"] = null;
      if (ratesText) {
        try {
          const parsed: unknown = JSON.parse(ratesText);
          const envelope =
            typeof parsed === "object" && parsed !== null
              ? (parsed as { fetchedAtMs?: unknown; document?: unknown })
              : null;
          rates =
            envelope !== null && typeof envelope.fetchedAtMs === "number" && "document" in envelope
              ? { fetchedAtMs: envelope.fetchedAtMs, document: envelope.document }
              : { fetchedAtMs: Date.now(), document: parsed };
        } catch {
          rates = null;
        }
      }
      let sharedRates = false;
      if (rates !== null) {
        try {
          this.usageStore.saveRates(rates);
          sharedRates = this.usageStore.loadRates() !== null;
        } catch (err) {
          console.warn(`[hub] shared usage-rate cache could not be saved for ${sandboxId}: ${redactForLog(err)}`);
        }
      }
      const saved = this.usageStore.save({
        version: 1,
        sandboxId,
        harvestedAt: new Date().toISOString(),
        hostId,
        scan,
        rates: sharedRates ? null : rates,
        summary,
        pricing: summary?.pricing ?? null,
      });
      // A malformed line may leave a source permanently partial. If this
      // capture saved its events, another wake cannot fix that line.
      return saved && !summary?.sources.some(s =>
        s.status === "failed" || s.refreshing ||
        (s.status === "partial" && !scan?.files.some(f => f.provider === s.fingerprint.provider && f.records.length)),
      );
    } finally {
      clearTimeout(timer!);
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── Environment-wide Wrapped history aggregation & harvesting ──────────────────────────────────

  /** Imports a validated Wrapped backfill JSON payload (used by Control API `POST /api/wrapped/backfill`). */
  importWrappedBackfill(
    id: string,
    rawHistory: unknown,
  ): {
    ok: true;
    id: string;
    counts: {
      threads: number;
      prompts: number;
      turns: number;
      tasks: number;
      spendItems: number;
    };
  } {
    const cleanId = id.trim();
    if (!isValidWrappedBackfillId(cleanId)) {
      throw new Error(`Invalid backfill id "${id}"`);
    }
    const validated = validateWrappedHistory(rawHistory);
    if (!validated) {
      throw new Error("Invalid WrappedHistory payload");
    }
    const saved = this.wrappedStore.saveBackfill(cleanId, validated);
    return {
      ok: true,
      id: saved.id,
      counts: {
        threads: saved.history.threads.length,
        prompts: saved.history.prompts.length,
        turns: saved.history.turns.length,
        tasks: saved.history.tasks.length,
        spendItems: saved.history.spend?.items.length ?? 0,
      },
    };
  }

  private resolveEffectiveSharedRates(): UsageHarvest["rates"] {
    let rates = this.usageStore.loadRates();
    if (!rates) {
      for (const harvest of this.usageStore.list()) {
        if (harvest.rates && (!rates || harvest.rates.fetchedAtMs > rates.fetchedAtMs)) {
          rates = harvest.rates;
        }
      }
    }
    return rates;
  }

  private listCachedProjectionThreadIds(): string[] {
    const ids = new Set<string>(this.projectionCache.keys());
    const cacheDir = join(this.config.stateDir, "hub-thread-cache");
    if (existsSync(cacheDir)) {
      try {
        for (const name of readdirSync(cacheDir)) {
          if (!name.endsWith(".json")) continue;
          try {
            ids.add(decodeURIComponent(name.slice(0, -".json".length)));
          } catch {
            // ignore malformed filenames
          }
        }
      } catch {
        // ignore directory read failures
      }
    }
    return [...ids].sort();
  }

  /** Salvages Wrapped history from cached thread projections before they are dropped on sandbox deletion. */
  private recoverCachedWrapped(sandboxId: string, threadIds: string[]): void {
    if (threadIds.length === 0) return;
    try {
      const existing = this.wrappedStore.loadVmHarvest(sandboxId);
      const coveredThreads = new Set(existing?.history.threads ?? []);
      const missingIds = threadIds.filter((tid) => !coveredThreads.has(tid));
      if (missingIds.length === 0) return;

      const serverConfig = this.buildHubServerConfig();
      const settingsObj =
        serverConfig.settings && typeof serverConfig.settings === "object"
          ? (serverConfig.settings as Record<string, unknown>)
          : {};
      const sharedRates = this.resolveEffectiveSharedRates();
      const rateTable = parseUsageRateTable(sharedRates?.document);
      const priceOverrides = createOverrideRateTable(settingsObj.usagePriceOverrides);
      const modelAliases = resolveModelAliases(settingsObj.usageModelAliases);
      const modelCatalog = buildWrappedModelCatalog(serverConfig.providers);

      const parts: WrappedHistoryPart[] = [];
      for (const tid of missingIds) {
        const projection = this.readProjectionCache(tid, false);
        if (!projection) continue;
        const extracted = extractWrappedFromProjection(projection, {
          threadId: tid,
          delegatedFrom: this.delegatedFromOf(tid),
          rates: rateTable,
          priceOverrides,
          modelAliases,
          modelCatalog,
        });
        if (extracted && hasWrappedData(extracted)) {
          parts.push({ source: "projection", history: extracted });
        }
      }
      if (parts.length === 0) return;
      const merged = mergeWrappedHistories(parts);
      if (hasWrappedData(merged)) this.wrappedStore.saveVmHarvest(sandboxId, merged);
    } catch (err) {
      console.warn(`[hub] wrapped projection recovery of ${sandboxId} failed: ${redactForLog(err)}`);
    }
  }

  /** Best-effort, bounded, in-flight-deduped Wrapped harvest for one running sandbox. Never throws. */
  harvestHubSandboxWrapped(sandboxId: string, opts: { existingBridgeOnly?: boolean } = {}): Promise<boolean> {
    const running = this.wrappedHarvests.get(sandboxId);
    if (running !== undefined) return running;
    const task = this.performWrappedHarvest(sandboxId, opts);
    this.wrappedHarvests.set(sandboxId, task);
    void task.finally(() => {
      if (this.wrappedHarvests.get(sandboxId) === task) this.wrappedHarvests.delete(sandboxId);
    });
    return task;
  }

  private async performWrappedHarvest(sandboxId: string, opts: { existingBridgeOnly?: boolean } = {}): Promise<boolean> {
    const sb = this.state.getHubSandbox(sandboxId);
    if (!sb || sb.phase !== "running") return false;
    const deadlineAt = Date.now() + this.wrappedHarvestTimeoutMs;
    const remaining = () => Math.max(1, deadlineAt - Date.now());
    try {
      const open = this.bridges.get(sandboxId);
      let bridge = open?.isOpen() === true ? open : undefined;
      if (!bridge) {
        if (opts.existingBridgeOnly) return false;
        bridge = await this.ensureBridgeOpen(sb, Math.min(5_000, remaining()));
      }
      const exit = await bridge.callUnary("server.getWrappedHistory", {}, remaining());
      if (exit._tag !== "Success") return false;
      const history = validateWrappedHistory(exit.value);
      if (!history) return false;
      if (hasWrappedData(history)) {
        this.wrappedStore.saveVmHarvest(sandboxId, history);
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Queries `server.getWrappedHistory` on every running VM in parallel with per-VM isolation. */
  private async readLiveWrappedHistories(): Promise<Array<{ sandboxId: string; history: WrappedHistory }>> {
    const sandboxes = this.state
      .listHubSandboxes()
      .filter((sandbox) => sandbox.phase === "running" && !this.destroyingSandboxes.has(sandbox.sandboxId))
      .sort((a, b) => a.sandboxId.localeCompare(b.sandboxId));
    if (sandboxes.length === 0) return [];
    const rows = await Promise.all(
      sandboxes.map(async (sandbox) => {
        const deadlineAt = Date.now() + this.wrappedLiveQueryTimeoutMs;
        const remaining = () => Math.max(1, deadlineAt - Date.now());
        try {
          const open = this.bridges.get(sandbox.sandboxId);
          const bridge = open?.isOpen() === true ? open : await this.ensureBridgeOpen(sandbox, remaining());
          const exit = await bridge.callUnary("server.getWrappedHistory", {}, remaining());
          if (exit._tag !== "Success") {
            console.warn(`[hub] wrapped history read from ${bridge.sandbox.sandboxId} failed: ${formatRpcFailure(exit.cause)}`);
            return null;
          }
          const history = validateWrappedHistory(exit.value);
          if (!history) {
            console.warn(`[hub] wrapped history read from ${bridge.sandbox.sandboxId} returned an unrecognized payload`);
            return null;
          }
          if (hasWrappedData(history)) {
            try {
              this.wrappedStore.saveVmHarvest(bridge.sandbox.sandboxId, history);
            } catch (err) {
              console.warn(`[hub] could not persist wrapped harvest for ${bridge.sandbox.sandboxId}: ${redactForLog(err)}`);
            }
          }
          return { sandboxId: bridge.sandbox.sandboxId, history };
        } catch (err) {
          console.warn(`[hub] wrapped history read from ${sandbox.sandboxId} failed: ${redactForLog(err)}`);
          return null;
        }
      }),
    );
    return rows.filter((row): row is { sandboxId: string; history: WrappedHistory } => row !== null);
  }

  /** Answers `server.getWrappedHistory` across all live VMs, durable harvests, cached projections, backfills, and usage spend. */
  private async handleGetWrappedHistory(ws: ServerWebSocket<HubWsData>, reqId: string | number): Promise<void> {
    const liveRows = await this.readLiveWrappedHistories();
    const parts: WrappedHistoryPart[] = [];
    const spendCoveredSandboxIds = new Set<string>();
    const vmCoveredThreadIds = new Set<string>();

    // 1. Live VM histories
    for (const row of liveRows) {
      parts.push({ source: "live", history: row.history });
      for (const threadId of row.history.threads) vmCoveredThreadIds.add(threadId);
      if (hasWrappedSpend(row.history)) spendCoveredSandboxIds.add(row.sandboxId);
    }

    // 2. Saved durable VM harvests
    for (const harvest of this.wrappedStore.listVmHarvests()) {
      parts.push({ source: "vm", history: harvest.history });
      for (const threadId of harvest.history.threads) vmCoveredThreadIds.add(threadId);
      if (hasWrappedSpend(harvest.history)) spendCoveredSandboxIds.add(harvest.sandboxId);
    }

    const serverConfig = this.buildHubServerConfig();
    const settings = serverConfig.settings;
    const settingsObj = settings && typeof settings === "object" ? (settings as Record<string, unknown>) : {};
    const sharedRates = this.resolveEffectiveSharedRates();
    const rateTable = parseUsageRateTable(sharedRates?.document);
    const priceOverrides = createOverrideRateTable(settingsObj.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settingsObj.usageModelAliases);
    const modelCatalog = buildWrappedModelCatalog(serverConfig.providers);
    const expiredThreads = this.state.getHub()?.expiredThreads ?? {};

    // 3. Cached thread projections for threads not already covered by live/"vm" harvests
    for (const threadId of this.listCachedProjectionThreadIds()) {
      if (vmCoveredThreadIds.has(threadId)) continue;
      const projection = this.readProjectionCache(threadId, false);
      if (!projection) continue;
      try {
        const extracted = extractWrappedFromProjection(projection, {
          threadId,
          delegatedFrom: this.delegatedFromOf(threadId),
          rates: rateTable,
          priceOverrides,
          modelAliases,
          modelCatalog,
        });
        if (!extracted || !hasWrappedData(extracted)) continue;
        parts.push({ source: "projection", history: extracted });
        if (hasWrappedSpend(extracted)) {
          const ownerSandboxId = this.threadToSandbox.get(threadId) ?? expiredThreads[threadId]?.sandboxId;
          if (ownerSandboxId) spendCoveredSandboxIds.add(ownerSandboxId);
        }
      } catch (err) {
        console.warn(`[hub] wrapped projection recovery for ${threadId} failed: ${redactForLog(err)}`);
      }
    }

    // 4. Imported historical backfills
    for (const backfill of this.wrappedStore.listBackfills()) {
      parts.push({ source: "backfill", history: backfill.history });
    }

    // 5. Usage-store spend fallback for sandboxes not already covered with spend
    const uncoveredUsage: Array<{
      sandboxId: string;
      part: ReturnType<typeof usagePartFromHarvest> & { sharedAccountPriority: number; harvestedAt: string };
    }> = [];
    for (const harvest of this.usageStore.list()) {
      if (spendCoveredSandboxIds.has(harvest.sandboxId)) continue;
      try {
        const effectiveHarvest =
          sharedRates !== null &&
          (harvest.rates === null || sharedRates.fetchedAtMs >= harvest.rates.fetchedAtMs)
            ? { ...harvest, rates: sharedRates }
            : harvest;
        const part = usagePartFromHarvest(effectiveHarvest, WRAPPED_USAGE_WINDOW, settings, sharedRates);
        uncoveredUsage.push({
          sandboxId: harvest.sandboxId,
          part: { ...part, sharedAccountPriority: 0, harvestedAt: harvest.harvestedAt },
        });
      } catch (err) {
        console.warn(`[hub] wrapped usage spend recovery for ${harvest.sandboxId} failed: ${redactForLog(err)}`);
      }
    }
    if (uncoveredUsage.length > 0) {
      const dedupedParts = dedupeSharedAccountUsageParts(uncoveredUsage.map((entry) => entry.part));
      for (let i = 0; i < uncoveredUsage.length; i++) {
        const spendHistory = extractSpendFromUsageBuckets(
          uncoveredUsage[i]!.sandboxId,
          dedupedParts[i]!.buckets,
          { modelCatalog },
        );
        if (spendHistory) parts.push({ source: "usage", history: spendHistory });
      }
    }

    const merged = mergeWrappedHistories(parts);
    sendRpcExitSuccess(ws, reqId, merged);
  }

  /** Retrying a failed secondary once through the normal overlay replay resynchronizes what it missed. */
  private resyncSettingsOnSandbox(sandboxId: string): void {
    if (this.settingsResyncs.has(sandboxId)) return;
    this.settingsResyncs.add(sandboxId);
    this.replaySettingsOverlay(sandboxId);
    void (this.settingsReplays.get(sandboxId) ?? Promise.resolve()).finally(() => this.settingsResyncs.delete(sandboxId));
  }

  /**
   * Replays the settings overlay on a VM whose bridge just opened (spawn, resume, reconnect or Hub
   * restart). Queued with settings updates so a replay never lands after a newer change.
   */
  private replaySettingsOverlay(sandboxId: string): void {
    this.replayedSettings.delete(sandboxId);
    // Do not decide from the overlay before queueing: a secondary VM can report its failure while
    // the primary's accepted update is still being recorded. Reading it inside the queue retries that update.
    const run = this.settingsQueue.then(async () => {
      const bridge = this.bridges.get(sandboxId);
      if (!bridge?.isOpen()) return;
      // Re-read under the queue: an update may have landed since the bridge opened
      const overlay = this.state.getHub()?.settingsOverlay;
      const latest = overlayReplayCalls(overlay);
      if (latest.length === 0) return;
      const results: Array<{ _tag: string; value?: unknown }> = [];
      const send = (call: SettingsUpdateInput) =>
        bridge.callUnary(
          "server.updateSettings",
          rewriteProjectIdsAndKeys(call, bridge.sandbox.hubProjectId, bridge.sandbox.vmProjectId),
          15_000,
        );
      for (const call of latest) {
        const first = await send(call);
        results.push(first);
        const keys = Object.keys(call.patch).filter((key) => call.patch[key] !== undefined);
        // A disconnected or timing-out VM cannot answer per-key retries either. Stop here instead of
        // serially burning `(1 + keys) * timeout` on the global settings queue.
        if (first._tag === "Failure" && isHubTransportFailure(first.cause)) break;
        // One schema-invalid key must not veto every sibling in the composed overlay patch.
        if (first._tag === "Success" || keys.length <= 1 || call.providerInstanceMutation) continue;
        console.warn(`[hub] settings replay on ${sandboxId}: combined patch failed; retrying ${keys.length} key(s) individually`);
        for (const key of keys) {
          const keyed = await send({ patch: { [key]: call.patch[key] } });
          results.push(keyed);
          if (keyed._tag === "Failure" && isHubTransportFailure(keyed.cause)) break;
        }
        if (results.at(-1)?._tag === "Failure" && isHubTransportFailure((results.at(-1) as { cause?: unknown }).cause)) break;
      }
      const failed = results.filter((r) => r._tag !== "Success").length;
      if (failed > 0) console.warn(`[hub] settings replay on ${sandboxId}: ${failed} of ${results.length} call(s) failed`);
      else console.log(`[hub] settings replay on ${sandboxId}: ${results.length} call(s) applied`);
      // The last reply holds every replayed change as the VM's T3 applied it (redacted by T3)
      const last = results.filter((r) => r._tag === "Success").at(-1);
      if (last?._tag !== "Success" || !isFullServerSettings(last.value) || this.bridges.get(sandboxId) !== bridge) return;
      const vmSettings = rewriteProjectIdsAndKeys(last.value, bridge.sandbox.vmProjectId, bridge.sandbox.hubProjectId) as Record<string, unknown>;
      const targetVersion = normalizeT3Version(this.config.t3.version);
      const vmVersion = this.sandboxT3Version(bridge.sandbox);
      const vmIsAuthoritative =
        vmVersion !== null &&
        (targetVersion === null || targetVersion === "latest" || compareT3Versions(vmVersion, targetVersion) >= 0);
      let settings = vmSettings;
      if (!vmIsAuthoritative) {
        settings = applySettingsOverlay(vmSettings, overlay);
      } else if (overlay) {
        const missingPatch = Object.fromEntries(
          Object.entries(overlay.patch).filter(([key, value]) => value !== undefined && !Object.hasOwn(vmSettings, key)),
        );
        if (Object.keys(missingPatch).length > 0) {
          settings = applySettingsUpdate(vmSettings, { patch: missingPatch });
        }
      }
      this.replayedSettings.set(sandboxId, settings);
      // A harvest that lands later uses this too, instead of the VM's pre-replay snapshot
      const previous = this.state.getHub()?.serverConfig?.settings;
      this.state.updateHub((h) => {
        if (h.serverConfig && typeof h.serverConfig === "object") h.serverConfig = { ...h.serverConfig, settings };
      });
      this.broadcastSettings(settings, previous);
    });
    this.settingsQueue = run.catch(() => {});
    this.settingsReplays.set(
      sandboxId,
      run.catch(() => {}),
    );
  }

  /** Waits (bounded) for a VM's overlay replay so the user never sees it with stale settings. */
  private async settingsReplayDone(sandboxId: string): Promise<void> {
    const replay = this.settingsReplays.get(sandboxId);
    if (!replay) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([replay, new Promise<void>((r) => (timer = setTimeout(r, 30_000)))]);
    clearTimeout(timer);
  }

  private broadcastShellItem(item: Record<string, unknown>): void {
    for (const client of this.clients) {
      for (const [, sub] of client.data.localStreams) {
        if (sub.tag === "orchestration.subscribeShell") {
          sendRpcFrame(client, { _tag: "Chunk", requestId: sub.rawId, values: [item] });
        }
      }
    }
  }

  private bindThreadToSandbox(threadId: string, sandboxId: string): void {
    this.threadToSandbox.set(threadId, sandboxId);
    this.state.updateHubSandbox(sandboxId, (s) => {
      if (!s.threadIds.includes(threadId)) s.threadIds.push(threadId);
    });
    // A row the Hub showed before the binding (a booting chat) is stored once the chat has its VM
    const row = this.threadShells.get(threadId);
    if (row) this.shellStore.save(threadId, row);
  }

  private bindWorktreeToSandbox(worktreePath: string, sandboxId: string): void {
    this.worktreeToSandbox.set(worktreePath, sandboxId);
    this.state.updateHubSandbox(sandboxId, (s) => {
      if (!s.worktreePaths.includes(worktreePath)) s.worktreePaths.push(worktreePath);
    });
  }

  private projectKeyFromHubId(hubProjectId: string): string | null {
    const hub = this.state.getHub();
    if (!hub) return null;
    for (const [k, v] of Object.entries(hub.projectIds)) {
      if (v === hubProjectId) return k;
    }
    return null;
  }

  private projectKeyFromWorkdir(cwd: string): string | null {
    const hub = this.state.getHub();
    // An InstaBox VM reports its folders under /data/home, and the Hub keeps them under /home/user
    const folder = portableHomePath(cwd);
    for (const [k, p] of Object.entries(this.state.getAllProjects(this.config))) {
      if (hub?.removedProjects?.[k]) continue;
      const workdir = portableHomePath(effectiveProjectConfig(p, hub?.projectOverrides?.[k]).workdir);
      if (folder === workdir || folder.startsWith(`${workdir}/`)) return k;
    }
    return null;
  }

  private publishWorktreeSetup(threadId: string, snapshot: WorktreeSetupSnapshotState): void {
    this.worktreeSetupSnapshots.set(threadId, snapshot);
    const subs = this.worktreeSetupSubs.get(threadId);
    if (subs) {
      for (const sub of subs) {
        sendRpcFrame(sub.ws, { _tag: "Chunk", requestId: sub.reqId, values: [snapshot] });
      }
    }
    if (snapshot.phase === "done" || snapshot.phase === "failed") {
      setTimeout(() => {
        if (this.worktreeSetupSnapshots.get(threadId)?.sequence === snapshot.sequence) {
          this.worktreeSetupSnapshots.delete(threadId);
        }
      }, 30_000);
    }
  }

  private removeWorktreeSetupSub(ws: ServerWebSocket<HubWsData>, reqKey: string): void {
    for (const [tid, subs] of this.worktreeSetupSubs) {
      for (const sub of subs) {
        if (sub.ws === ws && sub.reqKey === reqKey) {
          subs.delete(sub);
        }
      }
      if (subs.size === 0) this.worktreeSetupSubs.delete(tid);
    }
  }

  private removeWorktreeSetupSubsForWs(ws: ServerWebSocket<HubWsData>): void {
    for (const [tid, subs] of this.worktreeSetupSubs) {
      for (const sub of subs) {
        if (sub.ws === ws) subs.delete(sub);
      }
      if (subs.size === 0) this.worktreeSetupSubs.delete(tid);
    }
  }

  private broadcastProjectClones(): void {
    const list = Array.from(this.activeProjectClones.values());
    for (const client of this.clients) {
      for (const [, sub] of client.data.localStreams) {
        if (sub.tag === "subscribeProjectClones") {
          sendRpcFrame(client, { _tag: "Chunk", requestId: sub.rawId, values: [list] });
        }
      }
    }
  }

  private async handleServerSelfUpdate(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    tag: "server.updateServer" | "server.updateServerWithProgress",
    payload: Record<string, unknown>,
  ): Promise<void> {
    const targetVersion =
      typeof payload.targetVersion === "string" && payload.targetVersion.trim()
        ? payload.targetVersion.trim()
        : this.config.t3.version;
    const channel =
      payload.channel === "nightly" || payload.channel === "stable"
        ? payload.channel
        : targetVersion.includes("nightly")
          ? "nightly"
          : this.config.t3.channel;
    const stageOnly = payload.stageOnly === true;
    const isStream = tag === "server.updateServerWithProgress";
    const sendProgress = (stage: SelfUpdateStage) => {
      if (isStream) {
        sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values: [{ type: "progress", stage }] });
      }
    };

    // Sentinel Hub has no offline staging slot: answer the legacy two-phase staging request at once
    // without touching the live snapshot, project rebakes, advertised version, client sockets, or the
    // queue a real update is using.
    if (stageOnly) {
      const result = { targetVersion, method: "boot-service" as const };
      console.log(`[hub] T3 UI staged server update -> ${targetVersion}; ignored (staging is unsupported on Sentinel Hub)`);
      if (isStream) {
        sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values: [{ type: "complete", result }] });
        sendRpcExitSuccess(ws, reqId, undefined);
      } else {
        sendRpcExitSuccess(ws, reqId, result);
      }
      return;
    }

    // Real update rounds serialize: one that arrives while another runs queues behind it and then
    // still applies its own version.
    const runKey = `update\0${targetVersion}`;
    const joined = this.selfUpdateRuns.get(runKey);
    if (joined) console.log(`[hub] T3 UI requested server update -> ${targetVersion}; joining the round in progress`);
    const run = joined ?? this.startSelfUpdateRun(runKey, targetVersion, channel);
    if (run.stage) sendProgress(run.stage);
    run.listeners.add(sendProgress);
    const outcome = await run.done;
    run.listeners.delete(sendProgress);

    if (!outcome.ok) {
      sendRpcExitFail(ws, reqId, { _tag: "ServerSelfUpdateError", reason: outcome.reason });
    } else if (isStream) {
      sendRpcFrame(ws, { _tag: "Chunk", requestId: reqId, values: [{ type: "complete", result: outcome.result }] });
      sendRpcExitSuccess(ws, reqId, undefined);
    } else {
      sendRpcExitSuccess(ws, reqId, outcome.result);
    }
    if (!stageOnly && outcome.ok && outcome.versionChanged) {
      this.pendingSelfUpdateClientCycle = true;
      this.scheduleSelfUpdateClientCycle();
    }
  }

  /** Queues a self-update round behind any other version's round; registered before the first await so duplicates join it. */
  private startSelfUpdateRun(runKey: string, targetVersion: string, channel: "stable" | "nightly"): SelfUpdateRun {
    const run: SelfUpdateRun = { stage: null, listeners: new Set(), done: Promise.resolve({ ok: false, reason: "not started" }) };
    const setStage = (stage: SelfUpdateStage) => {
      run.stage = stage;
      for (const listener of run.listeners) listener(stage);
    };
    run.done = this.selfUpdateQueue
      .then(() => this.runSelfUpdate(targetVersion, channel, setStage))
      .then(
        (update): SelfUpdateOutcome => ({ ok: true, ...update }),
        (err): SelfUpdateOutcome => {
          // ServerSelfUpdateError.reason must be non-empty
          const reason = (err instanceof Error ? err.message : String(err)).trim() || "Golden snapshot rebake failed";
          console.warn(`[hub] server update to T3 ${targetVersion} failed: ${reason}`);
          return { ok: false, reason };
        },
      )
      .finally(() => {
        this.selfUpdateRuns.delete(runKey);
        if (this.selfUpdateRuns.size === 0 && this.pendingSelfUpdateClientCycle) this.scheduleSelfUpdateClientCycle();
      });
    this.selfUpdateRuns.set(runKey, run);
    this.selfUpdateQueue = run.done;
    return run;
  }

  /** Resolves once any in-flight background project rebakes from a self-update have settled. */
  waitForSelfUpdateProjectBakes(): Promise<void> {
    return this.selfUpdateBg?.done ?? Promise.resolve();
  }

  private async runSelfUpdate(
    targetVersion: string,
    channel: "stable" | "nightly",
    setStage: (stage: SelfUpdateStage) => void,
  ): Promise<SelfUpdateRunResult> {
    const result = { targetVersion, method: "boot-service" as const };
    const finish = (versionChanged = false): SelfUpdateRunResult => ({ result, versionChanged });
    const projectTargets = this.selfUpdateProjectTargets();
    const baseReady = this.isTargetBakedForSelfUpdate("base", targetVersion);

    if (baseReady) {
      // Even when base already carries the target, T3 Desktop requires a real progress event before complete.
      setStage("installing");
      const versionChanged = this.applyServerVersion(targetVersion, channel);
      const staleProjects = projectTargets.filter((name) => !this.isTargetBakedForSelfUpdate(name, targetVersion));
      const prevMarker = this.state.getHub()?.selfUpdate;
      const bakes: Record<string, string> = prevMarker?.version === targetVersion ? { ...prevMarker.bakes } : {};
      const baseBakedAt = this.state.getBake("base")?.bakedAt;
      if (baseBakedAt) bakes.base = baseBakedAt;
      for (const name of projectTargets) {
        if (this.isTargetBakedForSelfUpdate(name, targetVersion)) {
          const bakedAt = this.state.getBake(name)?.bakedAt;
          if (bakedAt) bakes[name] = bakedAt;
        }
      }
      const prevBakes = prevMarker?.version === targetVersion ? prevMarker.bakes : undefined;
      const bakeKeys = Object.keys(bakes);
      const bakesDiffer =
        !prevBakes ||
        bakeKeys.length !== Object.keys(prevBakes).length ||
        bakeKeys.some((name) => prevBakes[name] !== bakes[name]);
      if (prevMarker?.version !== targetVersion || bakesDiffer) {
        this.state.updateHub((h) => {
          h.selfUpdate = {
            version: targetVersion,
            channel,
            completedAt: prevMarker?.version === targetVersion ? prevMarker.completedAt : new Date().toISOString(),
            fromConfigVersion: this.initialConfigT3Version,
            bakes,
          };
        });
      }
      if (staleProjects.length === 0) {
        console.log(`[hub] T3 UI requested server update -> ${targetVersion}; every golden snapshot already has it`);
        return finish(versionChanged);
      }
      const toSchedule =
        this.selfUpdateBg?.version === targetVersion
          ? staleProjects.filter((name) => !this.selfUpdateBg!.inFlight.has(name))
          : staleProjects;
      if (toSchedule.length > 0) {
        console.log(
          `[hub] T3 UI requested server update -> ${targetVersion}; base already ready, rebaking ${toSchedule.length} project snapshot(s) in background`,
        );
        this.startSelfUpdateProjectBakes(targetVersion, channel, toSchedule);
      } else {
        console.log(`[hub] T3 UI requested server update -> ${targetVersion}; base ready, project rebakes already in progress`);
      }
      return finish(versionChanged);
    }

    // Abort any older version's background project rebakes before spinning up the new base VM
    this.cancelBackgroundProjectBakes();

    console.log(`[hub] T3 UI requested server update -> ${targetVersion} (${channel}); baking base snapshot`);
    setStage("downloading");
    await this.lifecycle.bake("base", { t3Version: targetVersion, t3Channel: channel });
    const bakes: Record<string, string> = {};
    const baseBakedAt = this.state.getBake("base")?.bakedAt;
    if (baseBakedAt) bakes.base = baseBakedAt;

    // Apply version and finish the RPC as soon as base is ready: fresh VMs booted from a not-yet-rebaked
    // project snapshot auto-install this exact T3 binary on boot, while project snapshots rebake in parallel.
    const versionChanged = this.applyServerVersion(targetVersion, channel);
    setStage("installing");
    this.state.updateHub((h) => {
      h.selfUpdate = {
        version: targetVersion,
        channel,
        completedAt: new Date().toISOString(),
        fromConfigVersion: this.initialConfigT3Version,
        bakes,
      };
    });

    if (projectTargets.length > 0) {
      console.log(
        `[hub] base snapshot updated to T3 ${targetVersion}; rebaking ${projectTargets.length} project snapshot(s) in background (concurrency=${this.selfUpdateBakeConcurrency})`,
      );
      this.startSelfUpdateProjectBakes(targetVersion, channel, projectTargets);
    } else {
      console.log(`[hub] golden snapshot updated to T3 ${targetVersion}`);
    }
    return finish(versionChanged);
  }

  /** Cancels any in-flight background project rebakes (e.g. a newer self-update arrived or Hub is stopping). */
  private cancelBackgroundProjectBakes(): void {
    if (!this.selfUpdateBg) return;
    this.selfUpdateBg.controller.abort();
    this.selfUpdateBg = null;
  }

  /** Rebakes project snapshots in the background with bounded parallelism using the fast project bake path. */
  private startSelfUpdateProjectBakes(
    version: string,
    channel: "stable" | "nightly",
    targets: string[],
  ): void {
    if (targets.length === 0) return;
    if (this.selfUpdateBg && this.selfUpdateBg.version !== version) {
      this.cancelBackgroundProjectBakes();
    }
    const bg =
      this.selfUpdateBg ??
      (this.selfUpdateBg = {
        version,
        controller: new AbortController(),
        inFlight: new Set<string>(),
        done: Promise.resolve(),
      });

    const queue = targets.filter((name) => !bg.inFlight.has(name));
    if (queue.length === 0) return;
    for (const name of queue) bg.inFlight.add(name);

    const total = queue.length;
    let completed = 0;
    let failed = 0;
    const concurrency = Math.max(1, Math.min(Math.floor(this.selfUpdateBakeConcurrency) || 1, queue.length));

    const worker = async () => {
      while (queue.length > 0 && !bg.controller.signal.aborted) {
        const name = queue.shift()!;
        try {
          await this.lifecycle.bake(name, {
            t3Version: version,
            t3Channel: channel,
            fastProjectBake: true,
            signal: bg.controller.signal,
          });
          if (!bg.controller.signal.aborted) {
            completed += 1;
            const bakedAt = this.state.getBake(name)?.bakedAt;
            if (bakedAt) {
              this.state.updateHub((h) => {
                if (h.selfUpdate?.version === version) {
                  h.selfUpdate.bakes[name] = bakedAt;
                }
              });
            }
            console.log(`[hub] background project rebake (${completed}/${total}): "${name}" updated to T3 ${version}`);
          }
        } catch (err) {
          if (err instanceof BakeCancelledError || bg.controller.signal.aborted) {
            console.log(`[hub] background project rebake cancelled for "${name}"`);
          } else {
            failed += 1;
            const reason = err instanceof Error ? err.message : String(err);
            console.warn(`[hub] background project rebake failed for "${name}" (${version}): ${reason}`);
          }
        } finally {
          bg.inFlight.delete(name);
        }
      }
      // Drop any targets that never started because the wave was aborted
      for (const remaining of queue.splice(0)) bg.inFlight.delete(remaining);
    };

    const wave = Promise.all(Array.from({ length: concurrency }, () => worker())).then(() => {
      if (!bg.controller.signal.aborted) {
        console.log(
          `[hub] background project rebake wave for T3 ${version} finished (${completed}/${total} succeeded${failed > 0 ? `, ${failed} failed` : ""})`,
        );
      }
      if (this.selfUpdateBg === bg && bg.inFlight.size === 0) {
        this.selfUpdateBg = null;
      }
    });
    bg.done = bg.done.then(() => wave);
  }

  /** Projects whose own snapshot a self-update rebakes (the rest boot from base-t3). */
  private selfUpdateProjectTargets(): string[] {
    return Object.entries(this.state.getAllProjects(this.config))
      .filter(([, proj]) => proj.snapshot !== this.config.boat.baseSnapshot)
      .map(([name]) => name);
  }

  /**
   * True when `target`'s current snapshot already carries `targetVersion`, either via our persisted
   * self-update marker or via its recorded `t3Version` (so restarts mid-update don't re-bake finished snapshots).
   */
  private isTargetBakedForSelfUpdate(target: string, targetVersion: string): boolean {
    const bake = this.state.getBake(target);
    if (!bake) return false;
    const marker = this.state.getHub()?.selfUpdate;
    if (marker && marker.version === targetVersion && marker.bakes[target] === bake.bakedAt) {
      return true;
    }
    const matchesVersion = bake.t3Version === targetVersion || bake.t3Version === `t3 v${targetVersion}`;
    if (!matchesVersion) return false;
    if (target === "base") return true;
    const baseBake = this.state.getBake("base");
    return !baseBake || bake.bakedAt >= baseBake.bakedAt;
  }

  /** Makes the descriptor (and so the `subscribeServerLifecycle` replay) report this version. */
  private applyServerVersion(targetVersion: string, channel: "stable" | "nightly"): boolean {
    const prevTpl = this.state.getTemplates().descriptor;
    const changed =
      this.config.t3.version !== targetVersion ||
      this.config.t3.channel !== channel ||
      (prevTpl !== null && prevTpl.serverVersion !== targetVersion);
    this.config.t3.version = targetVersion;
    this.config.t3.channel = channel;
    if (prevTpl && prevTpl.serverVersion !== targetVersion) {
      this.state.setTemplates({ ...prevTpl, serverVersion: targetVersion }, null);
    }
    if (changed) this.broadcastServerUpdateSnapshots();
    return changed;
  }

  private broadcastServerConfigSnapshot(config = this.buildHubServerConfig()): void {
    for (const client of this.clients) {
      for (const [, sub] of client.data.localStreams) {
        if (sub.tag === "subscribeServerConfig") {
          sendRpcFrame(client, { _tag: "Chunk", requestId: sub.rawId, values: [{ version: 1, type: "snapshot", config }] });
        }
      }
    }
  }

  /** Pushes the updated environment to live config/lifecycle subscribers and records a fresh ready event. */
  private broadcastServerUpdateSnapshots(): void {
    const config = this.buildHubServerConfig();
    const desc = this.buildDescriptor();
    const existing = this.state.getHub()?.lifecycleEvents ?? [];
    let sequence = 1;
    for (const ev of existing) {
      const n = ev && typeof ev === "object" ? (ev as { sequence?: unknown }).sequence : undefined;
      if (typeof n === "number" && Number.isFinite(n)) sequence = Math.max(sequence, n + 1);
    }
    const ready = { version: 1, sequence, type: "ready", payload: { at: new Date().toISOString(), environment: desc } };
    this.state.updateHub((h) => {
      h.lifecycleEvents = [...(h.lifecycleEvents ?? []).filter((ev) => !(ev && typeof ev === "object" && (ev as { type?: unknown }).type === "ready")), ready];
    });
    this.broadcastServerConfigSnapshot(config);
    for (const client of this.clients) {
      for (const [, sub] of client.data.localStreams) {
        if (sub.tag === "subscribeServerLifecycle") {
          sendRpcFrame(client, { _tag: "Chunk", requestId: sub.rawId, values: [ready] });
        }
      }
    }
  }

  /** Reconnects T3 Desktop clients (never their VMs) so their next transport fetches the updated initial config. */
  private scheduleSelfUpdateClientCycle(): void {
    const delay = this.selfUpdateClientCycleDelayMs;
    if (delay <= 0 || this.selfUpdateClientCycleTimer || this.selfUpdateRuns.size > 0) return;
    this.selfUpdateClientCycleTimer = setTimeout(() => {
      this.selfUpdateClientCycleTimer = null;
      // A newer update may have queued while the timer waited: its complete/Exit goes first.
      if (this.selfUpdateRuns.size > 0) return;
      this.pendingSelfUpdateClientCycle = false;
      for (const client of this.clients) {
        try {
          client.close(1012, "Server updated");
        } catch {
          // already closing
        }
      }
    }, delay);
    (this.selfUpdateClientCycleTimer as { unref?: () => void }).unref?.();
  }

  private async handleProjectCloneStart(
    ws: ServerWebSocket<HubWsData>,
    reqId: string | number,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      const projectId = typeof payload.projectId === "string" && payload.projectId ? payload.projectId : randomUUID();
      const title = typeof payload.title === "string" ? payload.title.trim() : "";
      const remoteUrlInput = typeof payload.remoteUrl === "string" ? payload.remoteUrl.trim() : "";
      const repositoryInput = typeof payload.repository === "string" ? payload.repository.trim() : "";
      const destinationPath = typeof payload.destinationPath === "string" ? payload.destinationPath.trim() : "";
      const repoInput = remoteUrlInput || repositoryInput;
      if (!repoInput) {
        sendRpcExitFailure(ws, reqId, "projectClone.start requires remoteUrl or repository");
        return;
      }

      const { name, project } = buildAutoProjectConfig({
        repo: repoInput,
        name: title || undefined,
        workdir: destinationPath || undefined,
      });

      // The same clone sent again while it still bakes (a resent request): answer, don't bake twice
      const running = this.activeProjectClones.get(projectId);
      if (running?.phase === "running" && this.projectCloneRuns.get(projectId)?.projectKey === name) {
        sendRpcExitSuccess(ws, reqId, { projectId, cwd: running.destinationPath, remoteUrl: running.remoteUrl, repository: null });
        return;
      }

      const isNew = !this.state.getAllProjects(this.config)[name];
      const storedProject = this.state.addDynamicProject(name, project, projectId);
      if (isNew && !this.state.getBake(name)) this.projectsRegisteredByClone.add(projectId);
      this.notifyProjectAdded(name);
      this.startBackgroundProjectBake(projectId, name, storedProject.repo ?? repoInput, storedProject.workdir);

      console.log(`[hub] auto-registered repo "${name}" (${storedProject.repo}) via T3 projectClone.start -> baking ${storedProject.snapshot}`);
      sendRpcExitSuccess(ws, reqId, {
        projectId,
        cwd: project.workdir,
        remoteUrl: project.repo ?? repoInput,
        repository: null,
      });
    } catch (err) {
      sendRpcExitFailure(ws, reqId, err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * `projectClone.cancel`: stops a clone's bake before its snapshot is saved (the temp VM is deleted right
   * away). Once saving has started the bake is left to finish and nothing is applied. A project this clone
   * registered, with no snapshot and nothing using it, is unregistered and its clone dropped from the list
   * (T3 then stops waiting on it); otherwise the clone stays as `cancelled`, ready for Retry.
   */
  private cancelProjectClone(projectId: string): boolean {
    const run = this.projectCloneRuns.get(projectId);
    const snapshot = this.activeProjectClones.get(projectId);
    if (!run || snapshot?.phase !== "running" || run.step === "save") return false;

    this.projectCloneRuns.delete(projectId);
    this.stopProjectCloneTicker(run);
    run.controller.abort();
    const key = run.projectKey;
    console.log(`[hub] clone of "${key}" cancelled at ${run.step ?? "start"}; stopping its bake`);

    const inUse =
      this.state.listHubSandboxes().some((sb) => sb.project === key) ||
      Array.from(this.pendingThreads.values()).some((p) => p.record.projectKey === key) ||
      Array.from(this.threadShells.values()).some((t) => t.projectId === projectId);
    const removedHubId =
      this.projectsRegisteredByClone.has(projectId) && !this.state.getBake(key) && !inUse
        ? this.state.removeDynamicProject(key)
        : null;
    if (removedHubId) {
      this.projectsRegisteredByClone.delete(projectId);
      this.activeProjectClones.delete(projectId);
      this.notifyProjectRemoved(removedHubId);
    } else {
      this.activeProjectClones.set(projectId, {
        ...snapshot,
        phase: "cancelled",
        error: null,
        endedAt: new Date().toISOString(),
        sequence: ++this.projectCloneSequence,
      });
    }
    this.broadcastProjectClones();
    return true;
  }

  private stopProjectCloneTicker(run: ProjectCloneRun): void {
    if (run.ticker) clearInterval(run.ticker);
    run.ticker = null;
  }

  private startBackgroundProjectBake(
    projectId: string,
    projectKey: string,
    remoteUrl: string,
    destinationPath: string,
  ): void {
    const previous = this.projectCloneRuns.get(projectId);
    if (previous) this.stopProjectCloneTicker(previous);
    const run: ProjectCloneRun = {
      projectKey,
      controller: new AbortController(),
      ticker: null,
      step: null,
      stepStartedAt: 0,
      stage: "connecting",
      percent: 0,
    };
    this.projectCloneRuns.set(projectId, run);
    const startedAt = new Date().toISOString();
    const write = (
      next: Pick<ProjectCloneSnapshotState, "phase" | "stage" | "percent" | "detail" | "error" | "endedAt">,
    ): boolean => {
      if (this.projectCloneRuns.get(projectId) !== run) return false;
      this.activeProjectClones.set(projectId, {
        projectId,
        remoteUrl,
        destinationPath,
        repository: null,
        ...next,
        startedAt,
        sequence: ++this.projectCloneSequence,
      });
      this.broadcastProjectClones();
      return true;
    };
    const showStep = () => {
      if (!run.step) return;
      const p = bakeProgress(run.step, Date.now() - run.stepStartedAt);
      run.stage = p.stage;
      run.percent = Math.max(run.percent, p.percent);
      write({ phase: "running", stage: p.stage, percent: run.percent, detail: p.detail, error: null, endedAt: null });
    };

    write({
      phase: "running",
      stage: "connecting",
      percent: 0,
      detail: `Preparing Boat snapshot ${this.state.getAllProjects(this.config)[projectKey]?.snapshot ?? projectKey}`.slice(0, PROJECT_CLONE_DETAIL_MAX),
      error: null,
      endedAt: null,
    });
    run.ticker = setInterval(showStep, this.projectCloneTickMs);

    void this.lifecycle
      .bake(projectKey, {
        signal: run.controller.signal,
        onProgress: (step) => {
          run.step = step;
          run.stepStartedAt = Date.now();
          showStep();
        },
      })
      .then(
        (res) => {
          this.stopProjectCloneTicker(run);
          // Baked: the project now has a snapshot, so a later cancel never unregisters it
          if (this.projectCloneRuns.get(projectId) === run) this.projectsRegisteredByClone.delete(projectId);
          write({
            phase: "done",
            stage: "checkout",
            percent: 100,
            detail: `Snapshot ${res.snapshot} ready`.slice(0, PROJECT_CLONE_DETAIL_MAX),
            error: null,
            endedAt: new Date().toISOString(),
          });
          setTimeout(() => {
            if (this.projectCloneRuns.get(projectId) !== run) return;
            this.projectCloneRuns.delete(projectId);
            if (this.activeProjectClones.get(projectId)?.phase === "done") {
              this.activeProjectClones.delete(projectId);
              this.broadcastProjectClones();
            }
          }, 5_000);
        },
        (err) => {
          this.stopProjectCloneTicker(run);
          // A cancelled run was already replaced in `projectCloneRuns`: it must not bring the bar back as failed
          if (this.projectCloneRuns.get(projectId) !== run) return;
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[hub] background bake failed for "${projectKey}":`, msg);
          write({
            phase: "failed",
            stage: run.stage,
            percent: null,
            detail: null,
            error: msg.slice(0, 1000),
            endedAt: new Date().toISOString(),
          });
        },
      );
  }

  /** Best running VM for a terminal opened before its draft chat is bound to a thread's VM. */
  private selectTerminalDraftSandbox(threadId: string, payload: Record<string, unknown>): HubSandboxRecord | undefined {
    const cwd = [payload.cwd, payload.worktreePath].find((value): value is string => typeof value === "string" && value.trim().length > 0);
    if (cwd) return this.findSandboxByCwd(cwd);
    const payloadProjectId = typeof payload.projectId === "string" && payload.projectId.trim().length > 0 ? payload.projectId : null;
    if (payloadProjectId) {
      const payloadProjectKey = this.projectKeyFromHubId(payloadProjectId);
      return payloadProjectKey ? this.anyRunningSandboxForProject(payloadProjectKey) : undefined;
    }
    const shellProjectId = this.threadShells.get(threadId)?.projectId;
    const projectKey = typeof shellProjectId === "string" ? this.projectKeyFromHubId(shellProjectId) : null;
    if (projectKey) return this.anyRunningSandboxForProject(projectKey);
    return this.anyRunningSandbox();
  }

  private findSandboxByCwd(cwd: string): HubSandboxRecord | undefined {
    // 1. Exact or prefix match on a thread's worktreePath (100% deterministic for parallel chats!)
    for (const [wt, sbId] of this.worktreeToSandbox) {
      if (cwd === wt || cwd.startsWith(`${wt}/`)) {
        const sb = this.state.getHubSandbox(sbId);
        if (sb && sb.phase === "running") return sb;
      }
    }
    // 2. Fallback to any running sandbox of the project matching this workdir
    const key = this.projectKeyFromWorkdir(cwd);
    return key ? this.anyRunningSandboxForProject(key) : undefined;
  }

  private anyRunningSandboxForProject(projectKey: string): HubSandboxRecord | undefined {
    return this.state.listHubSandboxes().find((s) => s.project === projectKey && s.phase === "running");
  }

  private anyRunningSandbox(): HubSandboxRecord | undefined {
    return this.state
      .listHubSandboxes()
      .find(
        (s) =>
          s.phase === "running" &&
          !this.destroyingSandboxes.has(s.sandboxId) &&
          !this.inFlightSleeps.has(s.sandboxId) &&
          !this.upsizeProgress.has(s.sandboxId),
      );
  }

  /**
   * The VM a media socket or request goes to. A preview stream goes to its chat's VM only, never
   * another chat's; it joins a boot or wake under way (bounded) but never starts a wake itself: the
   * client reconnects every few seconds, and the preview RPCs (`preview.list`, `preview.open`)
   * already wake the chat. The device hub names no chat and goes to any running VM.
   */
  private async resolveMediaTarget(data: HubMediaWsData): Promise<MediaTarget> {
    if (data.threadId === null) {
      const sb = this.anyRunningSandbox();
      return sb ? { ok: true, sandbox: sb } : { ok: false, code: MEDIA_RETRY_CLOSE, reason: "No Boat VM is running" };
    }
    return this.mediaTargetForThread(data.threadId);
  }

  private async mediaTargetForThread(threadId: string): Promise<MediaTarget> {
    const gone: MediaTarget = { ok: false, code: MEDIA_GONE_CLOSE, reason: "This chat's Boat VM no longer exists" };
    if (!this.threadHasVm(threadId)) return gone;
    const boundId = this.threadToSandbox.get(threadId);
    const starting =
      this.pendingThreads.get(threadId)?.ready ??
      this.inFlightSpawns.get(threadId) ??
      (boundId ? this.inFlightWakes.get(boundId) : undefined);
    if (starting) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        starting.catch(() => undefined),
        new Promise((resolve) => (timer = setTimeout(resolve, this.mediaJoinTimeoutMs))),
      ]);
      clearTimeout(timer);
    }
    if (!this.threadHasVm(threadId)) return gone;
    const sandboxId = this.threadToSandbox.get(threadId);
    const sb = sandboxId ? this.state.getHubSandbox(sandboxId) : undefined;
    if (sb?.phase === "running" && !this.inFlightSleeps.has(sb.sandboxId)) return { ok: true, sandbox: sb };
    return {
      ok: false,
      code: MEDIA_RETRY_CLOSE,
      reason: sb?.phase === "sleeping" ? "The chat's VM is asleep" : "The chat's VM is still starting",
    };
  }

  /** Preview downloads and file-chooser uploads, and device-hub HTTP: to the same VM as the socket. */
  private async proxyMediaHttp(req: Request, url: URL): Promise<Response> {
    const threadId = mediaThreadId(url);
    const target = threadId
      ? await this.mediaTargetForThread(threadId)
      : await this.resolveMediaTarget({ threadId: null } as HubMediaWsData);
    if (!target.ok) {
      const status = target.code === MEDIA_GONE_CLOSE ? 404 : 503;
      return withCors(new Response(target.reason, { status }));
    }
    const sb = this.state.getHubSandbox(target.sandbox.sandboxId);
    if (!sb) return withCors(new Response("Not Found", { status: 404 }));
    return this.proxyHttpToSandbox(sb, req, withoutHubTicket(url), false);
  }

  /** Opens a merged local-server discovery stream (desktop-proxy mode) backed by one upstream subscription per VM. */
  private openDiscoveredServersStream(ws: ServerWebSocket<HubWsData>, reqId: string | number, payload: unknown): void {
    const key = String(reqId);
    this.closeDiscoveredServersStream(ws, key);
    let streams = this.discoveredServersSubs.get(ws);
    if (!streams) this.discoveredServersSubs.set(ws, (streams = new Map()));
    const stream: DiscoveredServersStream = { rawId: reqId, payload: payload ?? {}, upstream: new Map() };
    streams.set(key, stream);
    ws.data.localStreams.set(key, { rawId: reqId, tag: "subscribeDiscoveredLocalServers", payload });
    for (const [sandboxId, bridge] of this.bridges) {
      if (bridge.isOpen()) this.ensureDiscoveredServersUpstream(sandboxId, bridge);
    }
    this.pushDiscoveredServersSnapshot(ws, stream);
  }

  private ensureDiscoveredServersUpstream(sandboxId: string, bridge: HubVmBridge): void {
    if (!this.portGateway || this.discoveredServersSubs.size === 0) return;
    if (this.discoveredServersUpstream.has(sandboxId) || !bridge.isOpen()) return;
    let upReqId = "";
    upReqId = bridge.openStream(
      "subscribeDiscoveredLocalServers",
      {},
      (values) => this.handleDiscoveredServersChunk(sandboxId, values),
      () => {
        if (this.discoveredServersUpstream.get(sandboxId) === upReqId) {
          this.discoveredServersUpstream.delete(sandboxId);
          if (this.discoveredServersBySandbox.delete(sandboxId)) this.broadcastDiscoveredServersSnapshot();
        }
      },
    );
    this.discoveredServersUpstream.set(sandboxId, upReqId);
  }

  private adoptDiscoveredServersStreams(sandboxId: string): void {
    if (!this.portGateway || this.discoveredServersSubs.size === 0) return;
    const bridge = this.bridges.get(sandboxId);
    if (!bridge?.isOpen()) return;
    this.ensureDiscoveredServersUpstream(sandboxId, bridge);
  }

  private closeDiscoveredServersStream(ws: ServerWebSocket<HubWsData>, key: string): void {
    const streams = this.discoveredServersSubs.get(ws);
    const stream = streams?.get(key);
    if (!streams || !stream) return;
    streams.delete(key);
    if (streams.size === 0) this.discoveredServersSubs.delete(ws);
    if (this.discoveredServersSubs.size === 0) {
      for (const [sandboxId, upReqId] of Array.from(this.discoveredServersUpstream)) {
        this.discoveredServersUpstream.delete(sandboxId);
        this.bridges.get(sandboxId)?.sendInterrupt(upReqId);
      }
      this.discoveredServersBySandbox.clear();
    }
  }

  private handleDiscoveredServersChunk(sandboxId: string, values: unknown[]): void {
    let latest: { servers: Record<string, unknown>[]; configuredUrlProbing?: true } | null = null;
    for (const raw of values) {
      if (!raw || typeof raw !== "object") continue;
      const obj = raw as { servers?: unknown; configuredUrlProbing?: unknown };
      if (Array.isArray(obj.servers)) {
        latest = {
          servers: obj.servers.filter((server): server is Record<string, unknown> => !!server && typeof server === "object"),
          ...(obj.configuredUrlProbing === true ? { configuredUrlProbing: true as const } : {}),
        };
      }
    }
    if (!latest) return;
    latest.servers = withoutLinkForwarders(latest.servers, this.state.getHubSandbox(sandboxId));
    this.discoveredServersBySandbox.set(sandboxId, latest);
    this.broadcastDiscoveredServersSnapshot();
  }

  private rewriteDiscoveredServer(sandboxId: string, server: Record<string, unknown>): Record<string, unknown> {
    if (!this.portGateway || typeof server.url !== "string") return server;
    const parsed = parseLoopbackPreviewUrl(server.url);
    if (!parsed) return server;
    return { ...server, url: this.portGateway.buildPreviewUrl(sandboxId, parsed.port, parsed.pathAndQuery) };
  }

  private mergedDiscoveredServersSnapshot(): Record<string, unknown> {
    const servers: Record<string, unknown>[] = [];
    let configuredUrlProbing = false;
    for (const [sandboxId, discovered] of this.discoveredServersBySandbox) {
      if (discovered.configuredUrlProbing) configuredUrlProbing = true;
      for (const server of discovered.servers) servers.push(this.rewriteDiscoveredServer(sandboxId, server));
    }
    return {
      servers,
      scannedAt: new Date().toISOString(),
      ...(configuredUrlProbing ? { configuredUrlProbing: true } : {}),
    };
  }

  private pushDiscoveredServersSnapshot(ws: ServerWebSocket<HubWsData>, stream: DiscoveredServersStream): void {
    if (!this.clients.has(ws)) return;
    sendRpcFrame(ws, { _tag: "Chunk", requestId: stream.rawId, values: [this.mergedDiscoveredServersSnapshot()] });
  }

  private broadcastDiscoveredServersSnapshot(): void {
    for (const [ws, streams] of this.discoveredServersSubs) {
      for (const stream of streams.values()) this.pushDiscoveredServersSnapshot(ws, stream);
    }
  }

  private rememberTunnelSandbox(clientId: string, port: number, sandboxId: string): void {
    const key = `${clientId}:${port}`;
    const prev = this.lastTunnelSandboxByClientPort.get(key);
    this.lastTunnelSandboxByClientPort.set(key, sandboxId);
    if (prev !== sandboxId) {
      console.log(`[hub-tunnel] port=${port} routed to ${sandboxId}`);
    }
  }

  /** Ordered running VMs that could own `port` for `/api/preview/tunnel`. */
  private resolveTunnelCandidates(clientId: string, port: number): HubSandboxRecord[] {
    const running = this.state
      .listHubSandboxes()
      .filter(
        (sb) =>
          sb.phase === "running" &&
          Boolean(sb.upstreamUrl) &&
          !this.destroyingSandboxes.has(sb.sandboxId) &&
          !this.inFlightSleeps.has(sb.sandboxId),
      )
      .sort((a, b) => (b.lastActiveAt ?? "").localeCompare(a.lastActiveAt ?? ""));
    if (running.length <= 1) return running;

    const byId = new Map(running.map((sb) => [sb.sandboxId, sb]));
    const cachedId = this.lastTunnelSandboxByClientPort.get(`${clientId}:${port}`);
    const activeId = this.lastActiveSandboxByClient.get(clientId);
    const ordered: HubSandboxRecord[] = [];
    const seen = new Set<string>();
    const add = (sb: HubSandboxRecord | undefined) => {
      if (!sb || seen.has(sb.sandboxId)) return;
      seen.add(sb.sandboxId);
      ordered.push(sb);
    };

    const hasPort = (sandboxId: string) =>
      this.discoveredServersBySandbox.get(sandboxId)?.servers.some((s) => s.port === port) ?? false;
    const knownWithoutPort = (sandboxId: string) =>
      this.discoveredServersBySandbox.has(sandboxId) && !hasPort(sandboxId);

    if (activeId && !knownWithoutPort(activeId)) add(byId.get(activeId));
    if (cachedId) add(byId.get(cachedId));
    for (const sb of running) {
      if (hasPort(sb.sandboxId)) add(sb);
    }
    if (activeId) add(byId.get(activeId));
    for (const sb of running) add(sb);
    return ordered;
  }

  private shouldProjectAgentTabs(): boolean {
    return Boolean(this.portGateway) && this.config.hub?.preview?.projectAgentTabs !== false;
  }

  private projectPreviewSnapshot(sandboxId: string, raw: unknown): Record<string, unknown> | null {
    if (!this.shouldProjectAgentTabs() || !raw || typeof raw !== "object") return null;
    const snap = raw as Record<string, unknown>;
    if (snap.runtime !== "server") return null;
    const tabId = typeof snap.tabId === "string" ? snap.tabId : null;
    const navStatus =
      snap.navStatus && typeof snap.navStatus === "object" ? (snap.navStatus as Record<string, unknown>) : null;
    const sourceUrl = navStatus && typeof navStatus.url === "string" ? navStatus.url : null;
    let nextNavStatus = navStatus;
    if (navStatus && sourceUrl && this.portGateway) {
      const parsed = parseLoopbackPreviewUrl(sourceUrl);
      if (parsed) {
        nextNavStatus = {
          ...navStatus,
          url: this.portGateway.buildPreviewUrl(sandboxId, parsed.port, parsed.pathAndQuery),
        };
      }
    }
    if (tabId) {
      this.projectedDesktopTabs.set(tabId, { sandboxId, lastSourceUrl: sourceUrl });
    }
    const { headless: _headless, automationOwner: _owner, ...rest } = snap;
    return {
      ...rest,
      runtime: "desktop",
      ...(nextNavStatus ? { navStatus: nextNavStatus } : {}),
    };
  }

  private projectPreviewListResult(sandboxId: string, raw: unknown): unknown {
    if (!this.shouldProjectAgentTabs() || !raw || typeof raw !== "object") return raw;
    const obj = raw as Record<string, unknown>;
    if (!Array.isArray(obj.sessions)) return raw;
    const sessions = obj.sessions.map((session) => this.projectPreviewSnapshot(sandboxId, session) ?? session);
    return { ...obj, sessions };
  }

  private projectPreviewEvents(sandboxId: string, values: unknown[]): unknown[] {
    if (!this.shouldProjectAgentTabs()) return values;
    const out: unknown[] = [];
    for (const raw of values) {
      if (!raw || typeof raw !== "object") {
        out.push(raw);
        continue;
      }
      const ev = raw as Record<string, unknown>;
      const type = ev.type;
      const tabId = typeof ev.tabId === "string" ? ev.tabId : "";

      if (type === "closed") {
        if (tabId) this.projectedDesktopTabs.delete(tabId);
        out.push(ev);
        continue;
      }

      const snap = ev.snapshot && typeof ev.snapshot === "object" ? (ev.snapshot as Record<string, unknown>) : null;
      if (snap && snap.runtime === "server") {
        if (type === "opened") {
          const projected = this.projectPreviewSnapshot(sandboxId, snap);
          out.push(projected ? { ...ev, snapshot: projected } : ev);
          continue;
        }
        if (type === "navigated") {
          const prev = tabId ? this.projectedDesktopTabs.get(tabId) : undefined;
          const navStatus =
            snap.navStatus && typeof snap.navStatus === "object" ? (snap.navStatus as Record<string, unknown>) : null;
          const sourceUrl = navStatus && typeof navStatus.url === "string" ? navStatus.url : null;
          if (prev && sourceUrl === prev.lastSourceUrl) {
            // Suppress Loading -> Loaded echo for the same URL so Electron does not reload the user's tab
            continue;
          }
          const projected = this.projectPreviewSnapshot(sandboxId, snap);
          out.push(projected ? { ...ev, snapshot: projected } : ev);
          continue;
        }
        if (type === "resized") {
          if (tabId && this.projectedDesktopTabs.has(tabId)) continue;
        }
      }

      if (type === "failed" && tabId && this.projectedDesktopTabs.has(tabId)) {
        continue;
      }

      out.push(ev);
    }
    return out;
  }

  /** Drops every lazy preview endpoint, native preview tunnel, and discovered server of a VM that is asleep, gone, or being destroyed. */
  private invalidateSandboxNetworking(sandboxId: string): void {
    this.tunnel.closeSandbox(sandboxId, 1001, "Sandbox stopped");
    this.portGateway?.invalidateSandbox(sandboxId);
    for (const [cid, mapped] of Array.from(this.lastActiveSandboxByClient)) {
      if (mapped === sandboxId) this.lastActiveSandboxByClient.delete(cid);
    }
    for (const [key, mapped] of Array.from(this.lastTunnelSandboxByClientPort)) {
      if (mapped === sandboxId) this.lastTunnelSandboxByClientPort.delete(key);
    }
    for (const [tabId, entry] of Array.from(this.projectedDesktopTabs)) {
      if (entry.sandboxId === sandboxId) this.projectedDesktopTabs.delete(tabId);
    }
    const upReqId = this.discoveredServersUpstream.get(sandboxId);
    if (upReqId) {
      this.discoveredServersUpstream.delete(sandboxId);
      this.bridges.get(sandboxId)?.sendInterrupt(upReqId);
    }
    if (this.discoveredServersBySandbox.delete(sandboxId)) this.broadcastDiscoveredServersSnapshot();
  }

  /** Opens a merged event stream for a client on every open VM bridge (more join as they open). */
  private openFanoutStream(ws: ServerWebSocket<HubWsData>, reqId: string | number, tag: string, payload: unknown): void {
    const key = String(reqId);
    this.closeFanoutStream(ws, key);
    let streams = this.fanoutStreams.get(ws);
    if (!streams) this.fanoutStreams.set(ws, (streams = new Map()));
    streams.set(key, { rawId: reqId, tag, payload: payload ?? {}, upstream: new Map() });
    for (const [sandboxId, bridge] of this.bridges) {
      if (bridge.isOpen()) this.attachFanoutStream(ws, key, sandboxId, bridge);
    }
  }

  private attachFanoutStream(ws: ServerWebSocket<HubWsData>, key: string, sandboxId: string, bridge: HubVmBridge): void {
    const stream = this.fanoutStreams.get(ws)?.get(key);
    if (!stream || stream.upstream.has(sandboxId) || !this.clients.has(ws)) return;
    let upReqId = "";
    upReqId = bridge.openStream(
      stream.tag,
      stream.payload,
      (values) => {
        const out = stream.tag === "subscribePreviewEvents" ? this.projectPreviewEvents(sandboxId, values) : values;
        if (out.length > 0) sendRpcFrame(ws, { _tag: "Chunk", requestId: stream.rawId, values: out });
      },
      // The VM ended it or went away: forget it quietly; the bridge's next open subscribes again
      () => {
        if (stream.upstream.get(sandboxId) === upReqId) stream.upstream.delete(sandboxId);
      },
    );
    stream.upstream.set(sandboxId, upReqId);
  }

  private adoptFanoutStreams(sandboxId: string): void {
    const bridge = this.bridges.get(sandboxId);
    if (!bridge?.isOpen()) return;
    for (const [ws, streams] of this.fanoutStreams) {
      for (const key of streams.keys()) this.attachFanoutStream(ws, key, sandboxId, bridge);
    }
  }

  private closeFanoutStream(ws: ServerWebSocket<HubWsData>, key: string): void {
    const streams = this.fanoutStreams.get(ws);
    const stream = streams?.get(key);
    if (!streams || !stream) return;
    streams.delete(key);
    for (const [sandboxId, upReqId] of stream.upstream) this.bridges.get(sandboxId)?.sendInterrupt(upReqId);
  }

  private async proxyHttpToSandbox(
    sb: HubSandboxRecord,
    req: Request,
    url: URL,
    isUrlTokenRoute: boolean,
  ): Promise<Response> {
    const upstreamUrl = `${sb.upstreamUrl}${url.pathname}${url.search}`;
    const headers = new Headers();
    for (const [k, v] of req.headers) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === "authorization") continue;
      headers.set(k, v);
    }
    if (sb.upstreamHeaders) {
      for (const [hk, hv] of Object.entries(sb.upstreamHeaders)) {
        headers.set(hk, hv);
      }
    }
    if (!isUrlTokenRoute) {
      headers.set("authorization", `Bearer ${sb.upstreamToken}`);
    }
    try {
      const res = await fetch(upstreamUrl, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
      const outHeaders = new Headers();
      for (const [k, v] of res.headers) {
        if (!STRIP_RESPONSE_HEADERS.has(k.toLowerCase())) outHeaders.set(k, v);
      }
      return withCors(new Response(res.body, { status: res.status, headers: outHeaders }));
    } catch (err) {
      console.error(`[hub] HTTP proxy error to ${sb.sandboxId}:`, err);
      return withCors(Response.json({ error: "bad_gateway" }, { status: 502 }));
    }
  }
}

export function decodeRpcFrames<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return (Array.isArray(parsed) ? parsed : [parsed]) as T[];
  } catch {
    return [];
  }
}

/**
 * Target UTF-8 byte budget per chunk when a T3 client connects with `?frameParts=1`.
 * Smaller than T3's 48 KiB default so each chunk arrives well within the client's 15 s
 * liveness window even on degraded/high-latency links (each `\u001e`-prefixed part emits a
 * client-side Pong tick in T3's `joinSocketFrameParts`).
 */
export const SOCKET_FRAME_PART_BYTES = 16_384;
// Matches T3 Code's `packages/shared/src/socketFrameParts.ts`: ASCII Record Separator (0x1E),
// which RFC 8259 forbids unescaped in JSON.
export const SOCKET_FRAME_PART_PREFIX = "\u001e";
/** Minimum JSON frame size (chars) before enabling permessage-deflate on a WebSocket frame. */
const RPC_COMPRESS_MIN_CHARS = 1024;

/**
 * Splits a large outgoing RPC JSON frame into T3 `frameParts=1` chunks on UTF-8 byte
 * boundaries without ever splitting a UTF-16 surrogate pair. If a non-JSON final segment
 * itself begins with `\u001e`, it is emitted as a continuation part followed by an empty
 * terminator frame so `joinSocketFrameParts` never mistakes it for another continuation part.
 */
export function splitSocketFrame(frame: string, partBytes = SOCKET_FRAME_PART_BYTES): string[] {
  if (partBytes < 5 || frame.length * 3 <= partBytes) return [frame];
  const parts: string[] = [];
  let start = 0;
  let bytes = 1; // reserve 1 byte for the leading `.` prefix
  for (let i = 0; i < frame.length; ) {
    const code = frame.charCodeAt(i);
    const pair = code >= 0xd800 && code <= 0xdbff && i + 1 < frame.length;
    const size = pair ? 4 : code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (bytes + size > partBytes && i > start) {
      parts.push(SOCKET_FRAME_PART_PREFIX + frame.slice(start, i));
      start = i;
      bytes = 1;
    }
    bytes += size;
    i += pair ? 2 : 1;
  }
  const tail = frame.slice(start);
  if (parts.length > 0 && tail.startsWith(SOCKET_FRAME_PART_PREFIX)) {
    parts.push(SOCKET_FRAME_PART_PREFIX + tail, "");
  } else {
    parts.push(tail);
  }
  return parts;
}

/** The narrow frame sink both real Hub sockets and internal in-process callers implement. */
type RpcFrameTarget = {
  data?: { frameParts?: boolean };
  sendText(data: string, compress?: boolean): unknown;
};

function sendRpcFrame(ws: RpcFrameTarget, frame: Record<string, unknown>): void {
  try {
    const encoded = JSON.stringify(frame);
    if (ws.data?.frameParts) {
      for (const part of splitSocketFrame(encoded)) {
        ws.sendText(part, part.length >= RPC_COMPRESS_MIN_CHARS);
      }
      return;
    }
    ws.sendText(encoded, encoded.length >= RPC_COMPRESS_MIN_CHARS);
  } catch {
    // client already closed
  }
}

function sendRpcExitSuccess(ws: RpcFrameTarget, requestId: string | number, value: unknown): void {
  sendRpcFrame(ws, {
    _tag: "Exit",
    requestId,
    // JSON drops an undefined key, and the client's Exit codec requires `value` (null for void and stream exits)
    exit: { _tag: "Success", value: value === undefined ? null : value },
  });
}

/**
 * One reason of an Effect 4 `Cause` as `RpcServer` encodes it: T3 Code 0.1.12+ sends a failure's
 * cause as an array of these. A `Fail` error is decoded with the RPC's own error schema, so a
 * Hub-only error type is rejected; a `Die` defect accepts any string.
 */
export type RpcCauseReason =
  | { _tag: "Fail"; error: Record<string, unknown> }
  | { _tag: "Die"; defect: unknown }
  | { _tag: "Interrupt"; fiberId: number | null };

/** Cause for a failure whose error is in no RPC's error union, as a real T3 server sends for an unknown tag. */
export function hubDefectCause(message: string): RpcCauseReason[] {
  return [{ _tag: "Die", defect: message }];
}

/** True for the Hub's own "could not reach the VM" failures, as opposed to an error the VM sent. */
function isHubTransportFailure(cause: unknown): boolean {
  const reasons = Array.isArray(cause) ? (cause as RpcCauseReason[]) : [];
  return reasons.some(
    (r) =>
      r._tag === "Die" &&
      typeof r.defect === "string" &&
      (["VM not connected", "Upstream VM disconnected", "Sandbox stopped"].includes(r.defect) || r.defect.endsWith(" timed out")),
  );
}

/** Ends a request with an untyped failure (`Die`): the client decodes it for every RPC. */
function sendRpcExitFailure(ws: RpcFrameTarget, requestId: string | number, message: string): void {
  sendRpcFrame(ws, {
    _tag: "Exit",
    requestId,
    exit: { _tag: "Failure", cause: hubDefectCause(message) },
  });
}

/** Ends a request with a typed failure; `error._tag` must be in that RPC's error union. */
function sendRpcExitFail(ws: RpcFrameTarget, requestId: string | number, error: Record<string, unknown>): void {
  sendRpcFrame(ws, {
    _tag: "Exit",
    requestId,
    exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] satisfies RpcCauseReason[] },
  });
}

const PROVIDER_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/** The `instanceId` of a provider setup payload, if it is a valid provider slug. */
function providerInstanceIdOf(payload: unknown): string | null {
  const id = (payload as { instanceId?: unknown } | null)?.instanceId;
  return typeof id === "string" && PROVIDER_SLUG_PATTERN.test(id) ? id : null;
}

/**
 * The state a T3 server reports for a provider with no setup in progress: `ProviderAuthState` for
 * `provider.auth.subscribe`, `ProviderInstallState` for `provider.install.subscribe`. Fields
 * only a VM knows (runtime version, sign-in methods) are left unknown.
 */
export function idleProviderSetupState(tag: string, instanceId: string, providers: unknown): Record<string, unknown> {
  if (tag === "provider.auth.subscribe") {
    return {
      instanceId,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      interaction: null,
    };
  }
  const cached = Array.isArray(providers)
    ? (providers as Array<{ instanceId?: unknown; driver?: unknown } | null>).find((p) => p?.instanceId === instanceId)
    : undefined;
  const driver = typeof cached?.driver === "string" && PROVIDER_SLUG_PATTERN.test(cached.driver) ? cached.driver : instanceId;
  return {
    driver,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
  };
}

function extractThreadId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  for (const key of ["threadId", "targetThreadId", "sourceThreadId", "parentThreadId"]) {
    if (typeof obj[key] === "string" && obj[key]) return obj[key] as string;
  }
  // `assets.createUrl` nests it: `{ resource: { _tag: "media-file", threadId, path } }`
  const resource = obj.resource as Record<string, unknown> | null | undefined;
  if (resource && typeof resource === "object" && typeof resource.threadId === "string" && resource.threadId) {
    return resource.threadId;
  }
  return null;
}

/** RPCs whose `threadId` is not a chat: a pull request review thread, or a thread in a linked environment. */
const NON_CHAT_THREAD_ID_PREFIXES = ["pullRequests."];
const NON_CHAT_THREAD_ID_METHODS = new Set(["peerLinks.subscribeThread", "peerLinks.threadItem", "peerLinks.threadHistoryPage"]);

/** The chat a request belongs to, for RPCs without an explicit route; null for one that names no chat. */
export function chatThreadIdOf(tag: string, payload: unknown): string | null {
  if (NON_CHAT_THREAD_ID_METHODS.has(tag) || NON_CHAT_THREAD_ID_PREFIXES.some((p) => tag.startsWith(p))) return null;
  return extractThreadId(payload);
}

/** True when a command the Hub recorded while the VM slept archived this chat (not yet delivered). */
function archivedWhileAsleep(sb: HubSandboxRecord, threadId: string): boolean {
  return (sb.queuedCommands ?? []).some((c) => c.threadId === threadId && c.payload.type === "thread.archive");
}

/** A sidebar row still in the active list: not archived, not deleted, not a subagent. */
function isOpenTopLevelRow(row: Record<string, unknown> | undefined): boolean {
  if (!row) return false;
  if ((row.lineage as { relationshipToParent?: unknown } | undefined)?.relationshipToParent === "subagent") return false;
  return row.archivedAt == null && row.deletedAt == null;
}

const THREAD_VM_GONE_DETAIL =
  "This chat's Boat VM no longer exists. Chats on Boat are disposable: their files and pending requests went with the VM.";

/**
 * The typed error (in that RPC's own error union, per T3 Code 0.1.13 contracts) for a chat-scoped
 * request whose VM is gone, or null when the union has no fitting member (the caller sends `Die`).
 */
export function threadGoneError(
  tag: string,
  payload: unknown,
  detail: string = THREAD_VM_GONE_DETAIL,
): Record<string, unknown> | null {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  switch (tag) {
    case "assets.createUrl":
      // Echoes the client's own resource, so it decodes as `AssetResource`
      return p.resource && typeof p.resource === "object"
        ? { _tag: "AssetWorkspaceContextNotFoundError", resource: p.resource }
        : null;
    case "secrets.answerRequest":
      return { _tag: "SecretRequestError", reason: "not_found" };
    case "agentFeedback.answerRequest":
      return { _tag: "AgentFeedbackRequestError", reason: "not_found" };
    case "peerLinks.answerRequest":
      return { _tag: "PeerLinkRequestError", reason: "not_found" };
    case "guestShare.create":
      return { _tag: "GuestShareCreateError", reason: "thread_unavailable" };
    case "provider.mcpSignIn.start":
    case "provider.mcpSignIn.complete":
      return typeof p.server === "string" ? { _tag: "ProviderMcpSignInError", server: p.server, detail } : null;
    case "provider.uploadFeedback":
      return typeof p.threadId === "string" ? { _tag: "ProviderUploadFeedbackError", threadId: p.threadId } : null;
    case "workspace.addTaskFolderRepository":
      return { _tag: "TaskFolderError", operation: "add-repository", detail };
    case "scheduledTasks.upsert":
      return { _tag: "ScheduledTaskError", message: detail };
    case "assets.persistChatAttachments":
      return { _tag: "PersistChatAttachmentsError", message: detail };
  }
  if (tag.startsWith("mcpApps.") && typeof p.threadId === "string") {
    return { _tag: "McpAppRequestError", threadId: p.threadId, reason: "session-stopped" };
  }
  return null;
}

/** Drops `afterSequence: 0`, the Hub placeholder's cursor, so a VM answers with a full snapshot. */
function withoutZeroCursor(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const { afterSequence, ...rest } = payload as Record<string, unknown>;
  return afterSequence === 0 ? rest : payload;
}

/**
 * A chat's thread record (sidebar row, projection thread or thread event payload) naming the remote
 * parent its peer link gave. T3 takes `delegatedFrom` only from link-stamped work, so a VM never has it
 * for a chat the Hub launched there; a parent the VM names itself is kept.
 */
function threadWithDelegatedFrom<T>(thread: T, delegatedFrom: HubDelegatedFrom): T {
  if (!thread || typeof thread !== "object" || (thread as { delegatedFrom?: unknown }).delegatedFrom !== undefined) return thread;
  return { ...thread, delegatedFrom };
}

/** A thread projection with `delegatedFrom` on its thread record (`threadWithDelegatedFrom`). */
function projectionWithDelegatedFrom<T>(projection: T, delegatedFrom: HubDelegatedFrom): T {
  const thread = (projection as { thread?: unknown } | null)?.thread;
  const served = threadWithDelegatedFrom(thread, delegatedFrom);
  return served === thread ? projection : { ...projection, thread: served };
}

/**
 * A `subscribeThread` item with `delegatedFrom` on the chat's thread record: in its snapshot, and in
 * each `thread.*` event that carries the record (the app replaces its copy with the event's).
 */
function threadStreamItemWithDelegatedFrom(item: unknown, threadId: string, delegatedFrom: HubDelegatedFrom): unknown {
  const it = item as { kind?: unknown; projection?: unknown; event?: { type?: unknown; payload?: { id?: unknown } } } | null;
  if (it?.kind === "snapshot") {
    const projection = projectionWithDelegatedFrom(it.projection, delegatedFrom);
    return projection === it.projection ? item : { ...it, projection };
  }
  const event = it?.kind === "event" ? it.event : undefined;
  if (typeof event?.type !== "string" || !event.type.startsWith("thread.") || event.payload?.id !== threadId) return item;
  return { ...it, event: { ...event, payload: threadWithDelegatedFrom(event.payload, delegatedFrom) } };
}

export function rewriteProjectIds(val: unknown, fromId: string, toId: string): unknown {
  if (!fromId || !toId || fromId === toId || val === null || val === undefined) return val;
  if (typeof val === "string") return val === fromId ? toId : val;
  if (Array.isArray(val)) return val.map((item) => rewriteProjectIds(item, fromId, toId));
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = rewriteProjectIds(v, fromId, toId);
    }
    return out;
  }
  return val;
}

/** A VM's local servers without the ports its watchdog forwards to this Hub. */
function withoutLinkForwarders<T>(servers: T[], sandbox: Pick<HubSandboxRecord, "selfLink" | "sharedPeers"> | undefined): T[] {
  return withoutSharedPeerPorts(sandbox?.selfLink ? withoutSelfLinkForwarder(servers) : servers, sandbox?.sharedPeers);
}

/** Rewrites the sandbox's primary project id plus any projects created inside it after boot. */
export function rewriteSandboxProjectIds(
  val: unknown,
  sandbox: Pick<HubSandboxRecord, "hubProjectId" | "vmProjectId" | "projectIdAliases" | "selfLink">,
  direction: "to-hub" | "to-vm",
): unknown {
  let out = val;
  if (direction === "to-hub") {
    // A child this chat delegated over its self-link is a chat of this same Hub: clients open it as one
    if (sandbox.selfLink) out = rewriteSelfLinkId(out, sandbox.selfLink);
    for (const [vmId, hubId] of Object.entries(sandbox.projectIdAliases ?? {})) {
      out = rewriteProjectIds(out, vmId, hubId);
    }
    return rewriteProjectIds(out, sandbox.vmProjectId, sandbox.hubProjectId);
  }
  out = rewriteProjectIds(out, sandbox.hubProjectId, sandbox.vmProjectId);
  for (const [vmId, hubId] of Object.entries(sandbox.projectIdAliases ?? {})) {
    out = rewriteProjectIds(out, hubId, vmId);
  }
  return out;
}

function environmentAuthInvalidBody(): Record<string, unknown> {
  return {
    _tag: "EnvironmentAuthInvalidError",
    code: "auth_invalid",
    reason: "missing_credential",
    traceId: randomUUID(),
  };
}

function environmentScopeRequiredBody(requiredPermission: string): Record<string, unknown> {
  return {
    _tag: "EnvironmentScopeRequiredError",
    code: "insufficient_scope",
    requiredScope: requiredPermission,
    requiredPermission,
    traceId: randomUUID(),
  };
}

function environmentRequestInvalidBody(reason: "invalid_command" | "project_not_empty"): Record<string, unknown> {
  return {
    _tag: "EnvironmentRequestInvalidError",
    code: "invalid_request",
    reason,
    traceId: randomUUID(),
  };
}

function environmentInternalErrorBody(reason: "project_mutation_failed", err: unknown): Record<string, unknown> {
  const detail = err instanceof Error ? err.message : String(err);
  return {
    _tag: "EnvironmentInternalError",
    code: "internal_error",
    reason,
    ...(detail ? { detail } : {}),
    traceId: randomUUID(),
  };
}

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  headers.set(
    "access-control-allow-headers",
    "authorization, b3, traceparent, content-type, dpop, x-t3-orchestration-protocol, t3-mode-limit, t3-sender-thread",
  );
  if (!headers.has("access-control-expose-headers")) {
    headers.set("access-control-expose-headers", "t3-link-expires-at");
  }
  headers.set("access-control-max-age", "600");
  return applySecurityHeaders(new Response(res.body, { status: res.status, statusText: res.statusText, headers }));
}

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AuthMcpClientAccess, ClientCredentialRecord } from "./auth.ts";
import { namespacedProjectSnapshotName, parseGitIdentityConfig, parseKlavCliBindings, validateKlavGitRemote, validateKlavProfileName, type ProjectConfig, type ResolvedAutoKillRunawayConfig, type SentinelConfig } from "./config.ts";
import type { HubQueuedCommand } from "./hub-asleep-commands.ts";
import { normalizeSettingsOverlay, type HubSettingsOverlay } from "./hub-settings.ts";
import { isKlavSandboxId } from "./klav.ts";
import { buildDefaultBranchFetchScript, sanitizeGitCheckoutOutcome, type GitCheckoutOutcome } from "./repo-sync.ts";
import type { SyncedFilesManifest } from "./sync-dirs.ts";
import type { UnsavedWork } from "./work-rescue.ts";

export type SlotPhase = "empty" | "provisioning" | "running" | "waking" | "sleeping" | "destroying";

export interface SlotRecord {
  name: string;
  label: string;
  /** Stable UUID environmentId written into Boat's ~/.t3/userdata/environment-id on every spawn. */
  environmentId: string;
  /** Incremented on every fresh VM spawn so clients never reuse stale orchestration cursors. */
  generation: number;
  /** Hashed per-device bearer credentials (never plaintext tokens on disk). */
  clients: ClientCredentialRecord[];
  /** Current Boat VM state for this slot (null when empty). */
  sandboxId: string | null;
  /** Per-sandbox secret for watchdog -> sentinel callbacks (unique per VM, never shared). */
  watchdogSecret: string | null;
  /** Per-sandbox ephemeral token for sentinel's LLM proxy (active ONLY while phase === "running"). */
  llmToken: string | null;
  /** Per-sandbox ephemeral token for sentinel's upstream MCP proxy (active ONLY while phase === "running"). */
  mcpToken?: string | null;
  project: string | null;
  snapshot: string | null;
  size: string;
  upstreamUrl: string | null;
  upstreamHeaders?: Record<string, string> | null;
  upstreamToken: string | null;
  klavAgentName: string | null;
  t3ProjectId: string | null;
  /** Content-hash manifest of `boat.syncDirs` already present in this exact sandbox. */
  syncManifest?: SyncedFilesManifest;
  /** `sleepAfterSecs` last written to this VM's watchdog. Missing on records from before it was kept. */
  sleepAfterSecs?: number;
  phase: SlotPhase;
  lastError: string | null;
  createdAt: string | null;
  lastActiveAt: string | null;
  lastHeartbeatAt: string | null;
  sleepingSince: string | null;
  descriptor: Record<string, unknown> | null;
  authSession: Record<string, unknown> | null;
}

export interface PendingDelete {
  sandboxId: string;
  klavAgentName?: string | null;
  reason: string;
  queuedAt: string;
}

export interface BakeRecord {
  snapshot: string;
  t3Version: string;
  bakedAt: string;
  /** Content-hash manifest of `boat.syncDirs` baked into this snapshot (enables delta-only boot uploads). */
  syncManifest?: SyncedFilesManifest;
  /** Base bakes on a provider pool: the manifest in each backend's own snapshot, which may be older than `syncManifest`. */
  backendSyncManifests?: Record<string, SyncedFilesManifest>;
}

export interface HubSandboxRecord {
  sandboxId: string;
  project: string;
  hubProjectId: string;
  vmProjectId: string;
  snapshot: string;
  size: string;
  upstreamUrl: string;
  upstreamHeaders?: Record<string, string> | null;
  upstreamToken: string;
  watchdogSecret: string;
  llmToken: string | null;
  mcpToken?: string | null;
  klavAgentName: string | null;
  /** Content-hash manifest of `boat.syncDirs` already present in this exact sandbox. */
  syncManifest?: SyncedFilesManifest;
  /** T3 version provisioning last reported for this exact VM (`t3 v...` as printed by `t3 --version`). */
  t3Version?: string | null;
  threadIds: string[];
  worktreePaths: string[];
  phase: "provisioning" | "running" | "sleeping" | "destroying";
  createdAt: string;
  lastActiveAt: string;
  lastHeartbeatAt: string | null;
  sleepingSince: string | null;
  /** Retry a failed final usage read before automatic idle deletion. */
  usageCaptureFailed?: boolean;
  /** What the check for unpushed Git work found right before this sleep (see `work-rescue.ts`); null while awake. */
  unsavedWork?: UnsavedWork | null;
  /** Human-readable reason this VM entered `sleeping` (idle, parked, scaling, external stop...); cleared by the next successful wake. */
  sleepReason?: string | null;
  /** Last failed wake of this sleeping VM; cleared by the next successful wake. Holds no secrets. */
  wakeFailure?: HubWakeFailure | null;
  /**
   * Set while the VM is parked: stopped because every chat on it is settled (none open). A parked VM
   * does not count toward `hub.maxSandboxes`, and reading its chats never wakes it. Cleared by the
   * next successful wake and by an idle sleep.
   */
  parkedAt?: string | null;
  /** Original machine size before the first upsize of this sandbox. */
  upsizedFrom?: string | null;
  /** When this sandbox was upsized; also the guard allowing at most one automatic upsize. */
  upsizedAt?: string | null;
  /** Whether the recorded resize came from the watchdog (`auto`) or the Control API (`manual`). Missing on pre-upgrade records. */
  upsizedBy?: "auto" | "manual" | null;
  /** Runaway auto-kill config last injected into this VM (`false` when explicitly disabled). */
  autoKillRunaway?: ResolvedAutoKillRunawayConfig | false;
  /** `sleepAfterSecs` last written to this VM's watchdog. Missing on records from before it was kept. */
  sleepAfterSecs?: number;
  /** Persistent disk (`/data`) size in GiB as last grown or reported; null/absent when unknown. */
  diskGiB?: number | null;
  /** Disk size before the latest automatic (or manual) growth of this sandbox. */
  diskGrownFromGiB?: number | null;
  /** When the disk last grew. */
  diskGrownAt?: string | null;
  /** How many times the disk grew on this sandbox. */
  diskGrowCount?: number;
  /**
   * Extra VM project ids created inside this sandbox after boot (for example a scratch thread promoted
   * to a project), mapped to their Hub project ids. The primary mapping remains `vmProjectId`/`hubProjectId`.
   */
  projectIdAliases?: Record<string, string>;
  /**
   * Archive and settle commands the Hub recorded for this VM's chats while it slept, without waking
   * it (see `hub-asleep-commands.ts`); delivered to it in order on its next wake. Dropped with the VM.
   */
  queuedCommands?: HubQueuedCommand[];
  /** The VM's link to its own Hub (`hub.selfLink`). Present once the VM was given the forwarder for it. */
  selfLink?: HubSelfLinkRecord;
  /** The VM's links to the Hub's shared peers (`hub.sharedPeerLinks`). Present once it was given their forwarder. */
  sharedPeers?: HubVmSharedPeersRecord;
}

/** A chat VM's side of the Hub's shared peers (see `hub-shared-peers.ts`). */
export interface HubVmSharedPeersRecord {
  /** First loopback port of the VM's forwarder; each peer is at this plus its slot. */
  basePort: number;
  /** One per peer this VM's T3 may list, also one the Hub unlinked meanwhile (until the VM forgets it). */
  links: HubVmSharedPeerLinkRecord[];
}

/** A chat VM's token for one shared peer. It lives and dies with the running VM, like `HubSelfLinkRecord`'s. */
export interface HubVmSharedPeerLinkRecord {
  /** The peer's own id. */
  environmentId: string;
  /** SHA-256 of the live token; null while the VM has none. */
  tokenHash: string | null;
  /** The token the VM held before this one or its last stop: no access, only told to try again. */
  previousTokenHash: string | null;
  access: AuthMcpClientAccess;
}

/**
 * An environment linked once for the whole Hub (`hub.sharedPeerLinks`). Its token is not here: it is in
 * a file of its own on this host (`PeerTokenStore`), named by `secretId`.
 */
export interface HubSharedPeerRecord {
  environmentId: string;
  label: string;
  /** Origins it answers at; the token only goes to one that answered as `environmentId`. */
  urls: string[];
  access: AuthMcpClientAccess;
  linkedAt: string;
  expiresAt: string;
  lastReachedAt: string | null;
  lastError: string | null;
  /** Which of the VMs' loopback ports stands for it. */
  slot: number;
  secretId: string;
  /** What it last said of itself, so a chat VM can be linked while it is offline. */
  descriptor: Record<string, unknown>;
}

/**
 * A chat VM's self-link (see `hub-self-link.ts`). Its token lives and dies with the running VM: the
 * store clears `tokenHash` whenever the VM stops running, whatever stopped it.
 */
export interface HubSelfLinkRecord {
  /** The id the Hub goes by on this link; the VM's own id is the Hub's, and T3 refuses a link to itself. */
  environmentId: string;
  hubEnvironmentId: string;
  /** SHA-256 of the live token; null while the VM has none. */
  tokenHash: string | null;
  /** The token the VM held before this one or its last stop: no access, only told apart from a made-up one. */
  previousTokenHash?: string | null;
  access: AuthMcpClientAccess;
  expiresAt: string | null;
}

/** No VM that is not running holds a live token, of its self-link or of a shared peer. */
function endVmLinksUnlessRunning(sb: HubSandboxRecord): void {
  if (sb.phase === "running") return;
  if (sb.selfLink?.tokenHash) {
    sb.selfLink = { ...sb.selfLink, tokenHash: null, previousTokenHash: sb.selfLink.tokenHash, expiresAt: null };
  }
  if (sb.sharedPeers?.links.some((link) => link.tokenHash)) {
    const links = sb.sharedPeers.links.map((link) => (link.tokenHash ? { ...link, tokenHash: null, previousTokenHash: link.tokenHash } : link));
    sb.sharedPeers = { ...sb.sharedPeers, links };
  }
}

/** Only fields shared by the dashboard and MCP. Never expose the whole stored record. */
export function hubSandboxStatus(sb: HubSandboxRecord) {
  const { sandboxId, project, phase, threadIds, parkedAt, createdAt, lastHeartbeatAt } = sb;
  return {
    sandboxId,
    project,
    phase,
    threadIds,
    parkedAt: parkedAt ?? null,
    createdAt,
    lastHeartbeatAt,
    ...(sb.unsavedWork ? { unsavedWork: sb.unsavedWork.state } : {}),
    // Only once known: the persistent disk the Hub grew (or learned the size of)
    ...(typeof sb.diskGiB === "number"
      ? {
          diskGiB: sb.diskGiB,
          diskGrownFromGiB: sb.diskGrownFromGiB ?? null,
          diskGrownAt: sb.diskGrownAt ?? null,
          diskGrowCount: sb.diskGrowCount ?? 0,
        }
      : {}),
  };
}

/** A stored disk size: a positive finite GiB value, else null. */
function positiveGiB(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** True when the sandbox takes a place under `hub.maxSandboxes`: it exists and is not parked. */
export function countsTowardHubLimit(sb: HubSandboxRecord): boolean {
  if (sb.phase === "destroying") return false;
  return !(sb.phase === "sleeping" && sb.parkedAt);
}

/**
 * A settled chat whose parked VM is gone (expired after `boat.parkedTtlHours`, retired by
 * `hub.maxParkedSandboxes`, or dropped by Boat). Its sidebar row and cached history stay on the
 * Hub, read only; it has no sandbox and counts toward nothing.
 */
export interface HubExpiredThreadRecord {
  threadId: string;
  project: string;
  hubProjectId: string;
  /** The sandbox the chat ran on (deleted). */
  sandboxId: string;
  parkedAt: string | null;
  expiredAt: string;
  /** `parked-ttl`, `parked-limit`, `data-expired` (Boat dropped it early), `gone-remotely`, or legacy `parked-14-days`. */
  reason: string;
  /** Configured parked TTL (in hours) when retired for `parked-ttl`, kept so the notice stays accurate after config changes. */
  ttlHours?: number;
}

export interface HubWakeFailure {
  /** Wake step that failed (`resume`, `klav-forward-cleanup`, `klav-provision`, `provision-vm`, `bridge`...). */
  step: string;
  /** Redacted reason: never a token, the Klav package, `klav-forward env` output or a URL with secrets. */
  reason: string;
  at: string;
  /** Consecutive failed wakes; sets the backoff. */
  attempts: number;
  /** No new wake (no resume, no Klav sandbox) starts before this time. */
  retryAfter: string;
  /** False when the VM was resumed and could not be paused again; the Hub retries the pause. */
  vmPaused: boolean;
}

export interface HubProjectTemplate {
  shell?: Record<string, unknown>;
  /** `vcs.listRefs` for the project's workdir, from a VM's own T3 (a chat VM, or the project's bake). */
  vcsRefs?: unknown;
  /** The repo's default branch (`origin/HEAD`), recorded at bake time or read from `vcsRefs`. */
  defaultBranch?: string;
}

/** The last `server.updateServer` round: base snapshot baked plus each project snapshot baked for it. */
export interface HubSelfUpdateRecord {
  version: string;
  channel: "stable" | "nightly";
  completedAt: string;
  /** `config.t3.version` when the update ran, so restarts restore `version` unless sentinel.yaml changed. */
  fromConfigVersion?: string;
  /** `bakedAt` of each bake target's snapshot when baked for this version; a later rebake invalidates that target. */
  bakes: Record<string, string>;
}

/**
 * A chat the Hub already answered while its VM is still booting (or failed to boot). Kept so the
 * chat survives a Hub restart: a Hub-driven booting launch is started again, an MCP-driven one is
 * failed rather than duplicated, and a failed one stays in the sidebar until it is closed.
 */
export interface HubPendingLaunchRecord {
  threadId: string;
  projectKey: string;
  hubProjectId: string;
  /** `launch`: `orchestration.launchThread`; `create`: an `orchestration.dispatchCommand` `thread.create`. */
  kind: "launch" | "create";
  /**
   * Who creates the thread on the VM. `mcp` launches belong to `HubMcpHandler.runAsyncLaunch`, so a
   * Hub restart must not re-run them through the Hub's own pending-launch path.
   * Absent in records written before MCP launches used this path: those are Hub-driven launches.
   */
  driver?: "hub" | "mcp";
  /** The client's request payload, with Hub project ids. May hold the user's first message. */
  payload: Record<string, unknown>;
  shell: Record<string, unknown>;
  projection: Record<string, unknown>;
  phase: "booting" | "failed";
  error: string | null;
  createdAt: string;
}

/**
 * Messages a chat got while its VM was asleep or waking, held by the Hub (shown as queued runs) and
 * sent to the VM in order once it is up. Kept so a Hub restart resumes the wake and the delivery.
 */
export interface HubHeldTurnsRecord {
  threadId: string;
  sandboxId: string;
  /** Oldest first: the client's `message.dispatch` payloads (Hub project ids) and the runs the Hub shows. */
  turns: Array<{
    runId: string;
    payload: Record<string, unknown>;
    requestedAt: string;
    status: "queued" | "sent" | "failed";
  }>;
  /** The redacted reason of the wake (or the delivery) that failed them, if any. */
  error: string | null;
  /**
   * The VM was up but did not take a held message (it refused it, or it could not be reached after
   * retries): that message and the ones after it are failed, and the chat keeps the Hub's view (with
   * them) until the user's next message. Never delivered again, also after a Hub restart.
   */
  failedDelivery?: boolean;
  createdAt: string;
}

/**
 * An agent's message to a chat whose VM slept, sent in the background (see `AgentSends`). Kept until it
 * ends, so a Hub restart goes on with it, and a day more, so its sender can learn how it ended.
 */
export interface HubAgentSend {
  /** What the sender follows it by until the VM gives it a run (`sent.runId`). */
  runId: string;
  threadId: string;
  clientId: string;
  /** The chat or agent that sent it: those of a linked T3 all share its `clientId`. */
  sender: string;
  /** Names its message and command ids: sent again, the VM takes it once. */
  clientRequestId: string;
  /** What to send, gone once it ended. */
  message?: {
    text: string;
    mode: string;
    freshContext?: boolean;
    outputSchema?: Record<string, unknown>;
    linkedSender?: { environmentId: string; threadId: string; title: string };
  };
  status: "pending" | "sent" | "failed" | "cancelled";
  /** It was handed to the VM, which may have it even if the Hub never heard: too late to cancel. */
  given?: boolean;
  requestedAt: string;
  endedAt?: string;
  sent?: { messageId: string; runId: string; status: string; delivery: "started" | "queued" | "steered" | "restarted" };
  error?: { code: string; message: string };
  /** Its sender knows that it failed or was cancelled. */
  told?: boolean;
  /** A newer message of its sender reached the chat. */
  superseded?: boolean;
}

/** Peer-link provenance for a thread launched through a linked environment. Persisted across Hub restarts. */
export interface HubThreadLinkOriginRecord {
  sessionId: string;
  label: string;
  access?: AuthMcpClientAccess;
  delegatedFrom?: {
    environmentId: string;
    threadId: string;
    title: string;
  };
}

/**
 * One peer link a chat VM holds (that VM's own T3 link to another environment), remembered so links
 * of sleeping VMs still name their destination and a management call reaches the VM that owns it.
 * `linkId` is set once two VMs link the same destination and stays with this entry.
 */
export interface HubPeerOwnerRecord {
  /** Sandbox id of the VM holding the link. */
  source: string;
  /** The destination's real environment id. */
  environmentId: string;
  label: string;
  linkId?: string;
}

/** A thread handoff the Hub forwarded, kept so a retried start (reply lost) checks it instead of starting another. */
export interface HubThreadHandoffRecord {
  threadId: string;
  sourceSandboxId: string;
  destinationEnvironmentId: string;
  /** Unknown until the source VM answers the start. */
  handoffId: string | null;
  destinationThreadId: string | null;
  requestedAt: string;
}

/** A safe fresh-Hub-VM checkout outcome plus the local attempt/config identity it belongs to. */
export interface HubGitCheckoutRecord extends GitCheckoutOutcome {
  /** ISO time when the checkout outcome was observed. */
  at: string;
  /** Hash of the project incarnation and Git inputs this outcome belongs to; never the raw values. */
  fingerprint: string;
  /** Monotonic per-environment attempt number used to ignore completions from older concurrent boots. */
  attempt: number;
  /**
   * Exact Klav proxy sandbox proven for this checkout attempt, written in the same state mutation
   * as the outcome. `null` means there is no exact Klav proxy attribution (not required,
   * unavailable, or legacy). Agent-mode Klav names are never stored here. Pre-binding records
   * without this field reload as unbound (`null`).
   */
  klavSandboxId: string | null;
}

/** Durable owner of a terminal opened/attached before its chat is bound to a sandbox thread. */
export interface HubDraftTerminalRecord {
  threadId: string;
  terminalId: string;
  sandboxId: string;
  /** Last upstream terminal-manager generation that confirmed this terminal, when known. */
  managerId?: string;
}

/** Stable persistence key for one terminal belonging to one chat. */
export function hubDraftTerminalKey(threadId: string, terminalId: string): string {
  return JSON.stringify([threadId, terminalId]);
}

/**
 * Project metadata edited through the Hub (`projects.mutate`). Kept separate from `sentinel.yaml`
 * projects and dynamic project registration so edits survive restarts without rewriting user config.
 * Values are already JSON-shaped T3 project fields; `undefined` means untouched, `null` means cleared.
 */
export interface HubProjectOverride {
  title?: string;
  workspaceRoot?: string;
  defaultModelSelection?: unknown;
  defaultThreadEnvMode?: unknown;
  autoPull?: boolean;
  projectIcon?: unknown;
  faviconPath?: string | null;
  scripts?: unknown[];
  trackedFolders?: unknown[];
  pinnedAt?: string | null;
  archivedAt?: string | null;
  updatedAt?: string;
}

export interface HubStateRecord {
  environmentId: string;
  label: string;
  sequence: number;
  clients: ClientCredentialRecord[];
  /** Persistent secret used to HMAC-sign stateless MCP OAuth `client_id`s across Hub restarts. */
  mcpOAuthSecret?: string;
  /** Peer-link provenance by thread id, for link fencing (`linkFence`) and `delegatedFrom`. */
  threadLinkOrigins?: Record<string, HubThreadLinkOriginRecord>;
  /** Permanent UUID per configured project key (e.g. "horizon-stack" -> "<uuid>"). */
  projectIds: Record<string, string>;
  /** Hub-side project metadata mutations, keyed by project key. */
  projectOverrides?: Record<string, HubProjectOverride>;
  /** Configured projects hidden through `project.delete`, keyed by project key. */
  removedProjects?: Record<string, true>;
  /** Monotonic counter for fresh-VM Git checkout attempts in this environment. */
  gitCheckoutSequence?: number;
  /** Newest checkout attempt started for each Hub project id (including attempts that have not finished). */
  projectGitCheckoutAttempts?: Record<string, number>;
  /** Last safe checkout outcome for each Hub project id. */
  projectGitCheckouts?: Record<string, HubGitCheckoutRecord>;
  /** Active Boat sandboxes managed by the Hub, keyed by sandboxId. */
  sandboxes: Record<string, HubSandboxRecord>;
  /** Cached real T3 templates captured from live `t3 serve` (bake or first VM boot). */
  serverConfig: Record<string, unknown> | null;
  lifecycleEvents: unknown[] | null;
  projectTemplates: Record<string, HubProjectTemplate>;
  /** Written only after a whole self-update round succeeds, so a partial failure is retried. */
  selfUpdate: HubSelfUpdateRecord | null;
  /**
   * The user's settings changes made through the Hub (`server.updateSettings`), replayed on every
   * VM after spawn, resume and reconnect. May hold credentials the user typed; never logged.
   */
  settingsOverlay: HubSettingsOverlay | null;
  /** Chats answered before their VM was ready, by thread id (see `HubPendingLaunchRecord`). */
  pendingLaunches?: Record<string, HubPendingLaunchRecord>;
  /** Read-only settled chats whose parked VM expired, by thread id (see `HubExpiredThreadRecord`). */
  expiredThreads?: Record<string, HubExpiredThreadRecord>;
  /** Messages held for chats whose VM is waking, by thread id (see `HubHeldTurnsRecord`). */
  heldTurns?: Record<string, HubHeldTurnsRecord>;
  /** Agents' messages sent in the background, by the run id they are followed by. */
  agentSends?: Record<string, HubAgentSend>;
  /** Terminals opened for draft/unbound chats, keyed by `hubDraftTerminalKey(threadId, terminalId)`. */
  draftTerminals?: Record<string, HubDraftTerminalRecord>;
  /** Peer links held by chat VMs (see `HubPeerOwnerRecord`); dropped with their VM. */
  peerOwners?: HubPeerOwnerRecord[];
  /** Environments linked once for the whole Hub (see `HubSharedPeerRecord`). */
  sharedPeers?: HubSharedPeerRecord[];
  /** Handoffs started through the Hub, by source thread id (see `HubThreadHandoffRecord`); dropped with their VM. */
  threadHandoffs?: Record<string, HubThreadHandoffRecord>;
}

export interface PersistedState {
  version: 2;
  /** Captured real T3 descriptor & session templates from last bake so never-spawned slots serve valid schemas. */
  templateDescriptor: Record<string, unknown> | null;
  templateAuthSession: Record<string, unknown> | null;
  slots: Record<string, SlotRecord>;
  hub?: HubStateRecord;
  /** Projects added dynamically via Dashboard / API / T3 Code `projectClone.start` (merged with sentinel.yaml). */
  dynamicProjects?: Record<string, ProjectConfig>;
  pendingDeletes: PendingDelete[];
  bakes: Record<string, BakeRecord>;
}

export class StateStore {
  private readonly filePath: string;
  private readonly envBaseSnapshot: string;
  private readonly githubGitProfiles: SentinelConfig["githubGitProfiles"];
  private data: PersistedState;

  constructor(
    stateDir: string,
    config: SentinelConfig,
    private readonly opts: { projectSnapshotNamespace?: string; rootBaseSnapshot?: string } = {},
  ) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(stateDir, 0o700);
    } catch {
      // ignore on filesystems that do not support POSIX mode changes
    }
    this.filePath = join(stateDir, "state.json");
    this.envBaseSnapshot = config.boat.baseSnapshot;
    // Registration is case-insensitive. Keep the original config spelling for Git's insteadOf.
    this.githubGitProfiles = config.githubGitProfiles && Object.fromEntries(
      Object.entries(config.githubGitProfiles).map(([owner, profile]) => [owner.toLowerCase(), profile]),
    );
    this.data = this.load(config);
    this.save();
  }

  private load(config: SentinelConfig): PersistedState {
    let existing: Partial<PersistedState> = {};
    if (existsSync(this.filePath)) {
      try {
        existing = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedState>;
      } catch (err) {
        console.warn(`[state] failed to parse ${this.filePath}, starting fresh:`, err);
      }
    }

    const slots: Record<string, SlotRecord> = {};
    for (const s of config.slots) {
      const prev = existing.slots?.[s.name];
      const phase: SlotPhase =
        prev?.sandboxId && prev.phase !== "empty" && prev.phase !== "destroying"
          ? prev.phase === "provisioning" || prev.phase === "waking"
            ? "sleeping"
            : prev.phase
          : "empty";
      slots[s.name] = {
        name: s.name,
        label: s.label ?? s.name,
        environmentId: prev?.environmentId ?? randomUUID(),
        generation: typeof prev?.generation === "number" ? prev.generation : 0,
        clients: Array.isArray(prev?.clients) ? prev.clients : [],
        sandboxId: prev?.sandboxId ?? null,
        watchdogSecret: prev?.watchdogSecret ?? null,
        llmToken: prev?.llmToken ?? null,
        mcpToken: prev?.mcpToken ?? null,
        project: prev?.project ?? null,
        snapshot: prev?.snapshot ?? null,
        size: s.size ?? prev?.size ?? config.boat.defaultSize,
        upstreamUrl: prev?.upstreamUrl ?? null,
        upstreamToken: prev?.upstreamToken ?? null,
        klavAgentName: prev?.klavAgentName ?? null,
        t3ProjectId: prev?.t3ProjectId ?? null,
        ...(prev?.sandboxId && prev.syncManifest ? { syncManifest: prev.syncManifest } : {}),
        phase,
        lastError: prev?.lastError ?? null,
        createdAt: prev?.createdAt ?? null,
        lastActiveAt: prev?.lastActiveAt ?? null,
        lastHeartbeatAt: prev?.lastHeartbeatAt ?? null,
        sleepingSince: prev?.sleepingSince ?? null,
        descriptor: prev?.descriptor ?? null,
        authSession: prev?.authSession ?? null,
      };
    }

    let hub: HubStateRecord | undefined = existing.hub;
    if (config.hub || hub) {
      const prevHub = existing.hub;
      const projectIds: Record<string, string> = { ...(prevHub?.projectIds ?? {}) };
      for (const key of [
        ...Object.keys(existing.dynamicProjects ?? {}),
        ...Object.keys(config.projects),
      ]) {
        if (!projectIds[key]) projectIds[key] = randomUUID();
      }
      const sandboxes: Record<string, HubSandboxRecord> = {};
      for (const [id, sb] of Object.entries(prevHub?.sandboxes ?? {})) {
        if (!sb || sb.phase === "destroying") continue;
        sandboxes[id] = {
          ...sb,
          phase: sb.phase === "provisioning" ? "sleeping" : sb.phase,
          threadIds: Array.isArray(sb.threadIds) ? sb.threadIds : [],
          worktreePaths: Array.isArray(sb.worktreePaths) ? sb.worktreePaths : [],
          sleepReason: typeof sb.sleepReason === "string" ? sb.sleepReason : null,
          upsizedFrom: typeof sb.upsizedFrom === "string" ? sb.upsizedFrom : null,
          upsizedAt: typeof sb.upsizedAt === "string" ? sb.upsizedAt : null,
          upsizedBy: sb.upsizedBy === "auto" || sb.upsizedBy === "manual" ? sb.upsizedBy : null,
          diskGiB: positiveGiB(sb.diskGiB),
          diskGrownFromGiB: positiveGiB(sb.diskGrownFromGiB),
          diskGrownAt: typeof sb.diskGrownAt === "string" && !Number.isNaN(Date.parse(sb.diskGrownAt)) ? sb.diskGrownAt : null,
          diskGrowCount: Number.isSafeInteger(sb.diskGrowCount) && sb.diskGrowCount! > 0 ? sb.diskGrowCount : 0,
        };
        endVmLinksUnlessRunning(sandboxes[id]!);
      }
      const projectGitCheckoutAttempts: Record<string, number> = {};
      for (const [projectId, attempt] of Object.entries(prevHub?.projectGitCheckoutAttempts ?? {})) {
        if (projectId && projectId.length <= 256 && Number.isSafeInteger(attempt) && attempt > 0) {
          projectGitCheckoutAttempts[projectId] = attempt;
        }
      }
      const projectGitCheckouts: Record<string, HubGitCheckoutRecord> = {};
      for (const [projectId, value] of Object.entries(prevHub?.projectGitCheckouts ?? {})) {
        const outcome = sanitizeGitCheckoutOutcome(value);
        const raw = value as Partial<HubGitCheckoutRecord> | undefined;
        if (
          outcome &&
          projectId &&
          projectId.length <= 256 &&
          typeof raw?.at === "string" &&
          !Number.isNaN(Date.parse(raw.at)) &&
          typeof raw.fingerprint === "string" &&
          /^[0-9a-f]{64}$/.test(raw.fingerprint) &&
          raw.attempt !== undefined &&
          raw.attempt === projectGitCheckoutAttempts[projectId]
        ) {
          projectGitCheckouts[projectId] = {
            ...outcome,
            at: raw.at,
            fingerprint: raw.fingerprint,
            attempt: raw.attempt,
            klavSandboxId: isKlavSandboxId(raw.klavSandboxId) ? raw.klavSandboxId : null,
          };
        }
      }
      const gitCheckoutSequence = Math.max(
        0,
        Number.isSafeInteger(prevHub?.gitCheckoutSequence) ? prevHub!.gitCheckoutSequence! : 0,
        ...Object.values(projectGitCheckoutAttempts),
      );
      const draftTerminals: Record<string, HubDraftTerminalRecord> = {};
      for (const [key, value] of Object.entries(prevHub?.draftTerminals ?? {})) {
        const raw = value as Partial<HubDraftTerminalRecord> | undefined;
        if (
          typeof raw?.threadId === "string" &&
          raw.threadId.length > 0 &&
          raw.threadId.length <= 256 &&
          typeof raw.terminalId === "string" &&
          raw.terminalId.length > 0 &&
          raw.terminalId.length <= 256 &&
          typeof raw.sandboxId === "string" &&
          raw.sandboxId.length > 0 &&
          raw.sandboxId.length <= 256 &&
          key.length <= 1024 &&
          key === hubDraftTerminalKey(raw.threadId, raw.terminalId) &&
          sandboxes[raw.sandboxId] &&
          (raw.managerId === undefined || (typeof raw.managerId === "string" && raw.managerId.length <= 256))
        ) {
          draftTerminals[key] = {
            threadId: raw.threadId,
            terminalId: raw.terminalId,
            sandboxId: raw.sandboxId,
            ...(raw.managerId ? { managerId: raw.managerId } : {}),
          };
        }
      }
      hub = {
        environmentId: prevHub?.environmentId ?? randomUUID(),
        label: config.hub?.label ?? prevHub?.label ?? "Boat",
        sequence: typeof prevHub?.sequence === "number" ? prevHub.sequence : 1,
        clients: Array.isArray(prevHub?.clients) ? prevHub.clients : [],
        projectIds,
        ...(prevHub?.projectOverrides && typeof prevHub.projectOverrides === "object"
          ? {
              projectOverrides: Object.fromEntries(
                Object.entries(prevHub.projectOverrides).map(([key, override]) => [key, portableProjectOverride(override)]),
              ),
            }
          : {}),
        ...(prevHub?.removedProjects && typeof prevHub.removedProjects === "object"
          ? { removedProjects: prevHub.removedProjects }
          : {}),
        ...(gitCheckoutSequence > 0 ? { gitCheckoutSequence } : {}),
        ...(Object.keys(projectGitCheckoutAttempts).length > 0 ? { projectGitCheckoutAttempts } : {}),
        ...(Object.keys(projectGitCheckouts).length > 0 ? { projectGitCheckouts } : {}),
        sandboxes,
        serverConfig: prevHub?.serverConfig ? portableServerConfig(prevHub.serverConfig) : null,
        lifecycleEvents: Array.isArray(prevHub?.lifecycleEvents) ? prevHub.lifecycleEvents : null,
        projectTemplates: prevHub?.projectTemplates ?? {},
        selfUpdate: prevHub?.selfUpdate ?? null,
        settingsOverlay: normalizeSettingsOverlay(prevHub?.settingsOverlay),
        ...(prevHub?.mcpOAuthSecret ? { mcpOAuthSecret: prevHub.mcpOAuthSecret } : {}),
        ...(prevHub?.threadLinkOrigins && Object.keys(prevHub.threadLinkOrigins).length > 0
          ? { threadLinkOrigins: prevHub.threadLinkOrigins }
          : {}),
        ...(prevHub?.pendingLaunches && Object.keys(prevHub.pendingLaunches).length > 0
          ? { pendingLaunches: prevHub.pendingLaunches }
          : {}),
        ...(prevHub?.expiredThreads && Object.keys(prevHub.expiredThreads).length > 0
          ? { expiredThreads: prevHub.expiredThreads }
          : {}),
        ...(prevHub?.heldTurns && Object.keys(prevHub.heldTurns).length > 0 ? { heldTurns: prevHub.heldTurns } : {}),
        ...(prevHub?.agentSends && Object.keys(prevHub.agentSends).length > 0 ? { agentSends: prevHub.agentSends } : {}),
        ...(Object.keys(draftTerminals).length > 0 ? { draftTerminals } : {}),
        ...(Array.isArray(prevHub?.peerOwners) && prevHub.peerOwners.length > 0
          ? { peerOwners: prevHub.peerOwners.filter((o) => sandboxes[o.source]) }
          : {}),
        ...(Array.isArray(prevHub?.sharedPeers) && prevHub.sharedPeers.length > 0 ? { sharedPeers: prevHub.sharedPeers } : {}),
        ...(prevHub?.threadHandoffs && Object.keys(prevHub.threadHandoffs).length > 0
          ? {
              threadHandoffs: Object.fromEntries(
                Object.entries(prevHub.threadHandoffs).filter(([, r]) => sandboxes[r.sourceSandboxId]),
              ),
            }
          : {}),
      };
    }

    const dynamicProjects = Object.fromEntries(
      Object.entries(existing.dynamicProjects ?? {}).map(([name, project]) => {
        const resolved = this.resolveDynamicProjectSnapshot(name, project);
        // A repo project keeps its folder: its stored bake and boot commands name it too
        return [name, project.repo ? resolved : { ...resolved, workdir: portableHomePath(resolved.workdir) }];
      }),
    );
    return {
      version: 2,
      templateDescriptor: existing.templateDescriptor ?? null,
      templateAuthSession: existing.templateAuthSession ?? null,
      slots,
      ...(hub ? { hub } : {}),
      dynamicProjects,
      pendingDeletes: Array.isArray(existing.pendingDeletes) ? existing.pendingDeletes : [],
      bakes: existing.bakes ?? {},
    };
  }

  save(): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  getSlot(name: string): SlotRecord | undefined {
    return this.data.slots[name];
  }

  listSlots(): SlotRecord[] {
    return Object.values(this.data.slots);
  }

  updateSlot(name: string, fn: (slot: SlotRecord) => void): SlotRecord {
    const slot = this.data.slots[name];
    if (!slot) throw new Error(`Unknown slot "${name}"`);
    fn(slot);
    this.save();
    return slot;
  }

  setTemplates(descriptor: Record<string, unknown> | null, authSession: Record<string, unknown> | null): void {
    if (descriptor) this.data.templateDescriptor = descriptor;
    if (authSession) this.data.templateAuthSession = authSession;
    this.save();
  }

  getTemplates(): { descriptor: Record<string, unknown> | null; authSession: Record<string, unknown> | null } {
    return {
      descriptor: this.data.templateDescriptor,
      authSession: this.data.templateAuthSession,
    };
  }

  queueDelete(sandboxId: string, reason: string, klavAgentName?: string | null): void {
    if (this.data.pendingDeletes.some((d) => d.sandboxId === sandboxId)) return;
    this.data.pendingDeletes.push({
      sandboxId,
      klavAgentName: klavAgentName ?? null,
      reason,
      queuedAt: new Date().toISOString(),
    });
    this.save();
  }

  listPendingDeletes(): PendingDelete[] {
    return [...this.data.pendingDeletes];
  }

  removePendingDelete(sandboxId: string): void {
    const before = this.data.pendingDeletes.length;
    this.data.pendingDeletes = this.data.pendingDeletes.filter((d) => d.sandboxId !== sandboxId);
    if (this.data.pendingDeletes.length !== before) this.save();
  }

  setBake(target: string, record: BakeRecord): void {
    this.data.bakes[target] = record;
    this.save();
  }

  getBake(target: string): BakeRecord | null {
    return this.data.bakes[target] ?? null;
  }

  getHub(): HubStateRecord | undefined {
    return this.data.hub;
  }

  ensureHub(label = "Boat", projectKeys: string[] = []): HubStateRecord {
    if (!this.data.hub) {
      const projectIds: Record<string, string> = {};
      for (const k of projectKeys) projectIds[k] = randomUUID();
      this.data.hub = {
        environmentId: randomUUID(),
        label,
        sequence: 1,
        clients: [],
        projectIds,
        sandboxes: {},
        serverConfig: null,
        lifecycleEvents: null,
        projectTemplates: {},
        selfUpdate: null,
        settingsOverlay: null,
      };
      this.save();
    }
    return this.data.hub;
  }

  updateHub(fn: (hub: HubStateRecord) => void): HubStateRecord {
    const hub = this.ensureHub();
    fn(hub);
    this.save();
    return hub;
  }

  /** Reserve launch order without replacing a checkout if capacity rejects this request. */
  reserveHubGitCheckoutAttempt(): number {
    const hub = this.ensureHub();
    hub.gitCheckoutSequence = (hub.gitCheckoutSequence ?? 0) + 1;
    return hub.gitCheckoutSequence;
  }

  beginHubGitCheckoutAttempt(projectId: string, attempt = this.reserveHubGitCheckoutAttempt()): number {
    const hub = this.ensureHub();
    hub.projectGitCheckoutAttempts ??= {};
    if ((hub.projectGitCheckoutAttempts[projectId] ?? 0) >= attempt) return attempt;
    hub.projectGitCheckoutAttempts[projectId] = attempt;
    if (hub.projectGitCheckouts?.[projectId]) delete hub.projectGitCheckouts[projectId];
    this.save();
    return attempt;
  }

  /**
   * Records the outcome of the newest attempt only. A completion from an older concurrent boot, a
   * project id that no longer belongs to the key, or an unsafe/malformed outcome is ignored.
   */
  recordHubGitCheckout(
    projectKey: string,
    projectId: string,
    fingerprint: string,
    attempt: number,
    outcome: GitCheckoutOutcome,
    klavSandboxId: string | null = null,
  ): boolean {
    const hub = this.data.hub;
    const clean = sanitizeGitCheckoutOutcome(outcome);
    if (
      !hub ||
      !clean ||
      hub.projectIds[projectKey] !== projectId ||
      !/^[0-9a-f]{64}$/.test(fingerprint) ||
      !Number.isSafeInteger(attempt) ||
      attempt <= 0 ||
      hub.projectGitCheckoutAttempts?.[projectId] !== attempt ||
      (klavSandboxId !== null && !isKlavSandboxId(klavSandboxId))
    ) {
      return false;
    }
    hub.projectGitCheckouts ??= {};
    const existing = hub.projectGitCheckouts[projectId];
    if (
      existing?.attempt === attempt &&
      existing.fingerprint === fingerprint &&
      existing.status === clean.status &&
      existing.reason === clean.reason &&
      existing.sha === clean.sha &&
      existing.klavSandboxId === klavSandboxId
    ) {
      return true;
    }
    if (existing?.attempt === attempt && existing.klavSandboxId !== klavSandboxId) {
      // A second proof for the same attempt must match exactly; a conflict is uncertainty, not an update.
      return false;
    }
    hub.projectGitCheckouts[projectId] = {
      ...clean,
      at: new Date().toISOString(),
      fingerprint,
      attempt,
      klavSandboxId,
    };
    this.save();
    return true;
  }

  nextHubSequence(): number {
    const hub = this.ensureHub();
    hub.sequence += 1;
    this.save();
    return hub.sequence;
  }

  getHubSandbox(sandboxId: string): HubSandboxRecord | undefined {
    return this.data.hub?.sandboxes[sandboxId];
  }

  listHubSandboxes(): HubSandboxRecord[] {
    return Object.values(this.data.hub?.sandboxes ?? {});
  }

  setHubSandbox(record: HubSandboxRecord): void {
    const hub = this.ensureHub();
    hub.sandboxes[record.sandboxId] = record;
    endVmLinksUnlessRunning(record);
    this.save();
  }

  updateHubSandbox(sandboxId: string, fn: (sb: HubSandboxRecord) => void): HubSandboxRecord | undefined {
    const sb = this.data.hub?.sandboxes[sandboxId];
    if (!sb) return undefined;
    fn(sb);
    endVmLinksUnlessRunning(sb);
    this.save();
    return sb;
  }

  removeHubSandbox(sandboxId: string): void {
    const hub = this.data.hub;
    if (hub?.sandboxes[sandboxId]) {
      delete hub.sandboxes[sandboxId];
      // Its peer links and handoffs went with it
      if (hub.peerOwners) hub.peerOwners = hub.peerOwners.filter((o) => o.source !== sandboxId);
      for (const [threadId, record] of Object.entries(hub.threadHandoffs ?? {})) {
        if (record.sourceSandboxId === sandboxId) delete hub.threadHandoffs![threadId];
      }
      this.save();
    }
  }

  getHubDraftTerminal(threadId: string, terminalId: string): HubDraftTerminalRecord | undefined {
    return this.data.hub?.draftTerminals?.[hubDraftTerminalKey(threadId, terminalId)];
  }

  listHubDraftTerminals(threadId?: string): HubDraftTerminalRecord[] {
    const records = Object.values(this.data.hub?.draftTerminals ?? {});
    return threadId === undefined ? records : records.filter((record) => record.threadId === threadId);
  }

  setHubDraftTerminal(record: HubDraftTerminalRecord): void {
    const hub = this.ensureHub();
    hub.draftTerminals ??= {};
    hub.draftTerminals[hubDraftTerminalKey(record.threadId, record.terminalId)] = { ...record };
    this.save();
  }

  removeHubDraftTerminal(threadId: string, terminalId: string): void {
    const drafts = this.data.hub?.draftTerminals;
    const key = hubDraftTerminalKey(threadId, terminalId);
    if (!drafts?.[key]) return;
    delete drafts[key];
    if (Object.keys(drafts).length === 0) delete this.data.hub!.draftTerminals;
    this.save();
  }

  removeHubDraftTerminalsForSandbox(sandboxId: string): void {
    const drafts = this.data.hub?.draftTerminals;
    if (!drafts) return;
    let changed = false;
    for (const [key, record] of Object.entries(drafts)) {
      if (record.sandboxId !== sandboxId) continue;
      delete drafts[key];
      changed = true;
    }
    if (!changed) return;
    if (Object.keys(drafts).length === 0) delete this.data.hub!.draftTerminals;
    this.save();
  }

  getAllProjects(config: SentinelConfig): Record<string, ProjectConfig> {
    return { ...config.projects, ...(this.data.dynamicProjects ?? {}) };
  }

  private resolveDynamicProjectSnapshot(name: string, project: ProjectConfig): ProjectConfig {
    const envId = this.opts.projectSnapshotNamespace;
    if (!envId) return project;
    if (
      project.snapshot === this.envBaseSnapshot ||
      (this.opts.rootBaseSnapshot && project.snapshot === this.opts.rootBaseSnapshot)
    ) {
      return { ...project, snapshot: this.envBaseSnapshot };
    }
    return { ...project, snapshot: namespacedProjectSnapshotName(envId, name, project.snapshot) };
  }

  addDynamicProject(name: string, project: ProjectConfig, hubProjectId?: string): ProjectConfig {
    this.data.dynamicProjects ??= {};
    // All clone entry points register here. Match the normalized remote, never the project title.
    if (this.githubGitProfiles && project.repo && !project.klav?.gitProfile) {
      const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/?$/.exec(project.repo);
      const owner = match?.[1].toLowerCase();
      if (owner && match && match[2] !== "." && match[2] !== ".." && Object.hasOwn(this.githubGitProfiles, owner)) {
        const previous = this.data.dynamicProjects[name];
        const existing = previous?.repo === project.repo ? previous.klav?.gitProfile : undefined;
        project = { ...project, klav: { ...project.klav, gitProfile: existing ?? this.githubGitProfiles[owner] } };
      }
    }
    const stored = this.resolveDynamicProjectSnapshot(name, project);
    this.data.dynamicProjects[name] = stored;
    if (this.data.hub) {
      this.data.hub.projectIds[name] = hubProjectId ?? this.data.hub.projectIds[name] ?? randomUUID();
    }
    this.save();
    return stored;
  }

  updateDynamicProject(name: string, fn: (project: ProjectConfig) => void): ProjectConfig | null {
    const project = this.data.dynamicProjects?.[name];
    if (!project) return null;
    fn(project);
    this.save();
    return project;
  }

  /** Merge one Hub-owned project metadata patch (`undefined` leaves a field untouched; `null` clears nullable fields). */
  setHubProjectOverride(projectKey: string, patch: HubProjectOverride): HubProjectOverride {
    const hub = this.ensureHub();
    hub.projectOverrides ??= {};
    const current = hub.projectOverrides[projectKey] ?? {};
    const next: HubProjectOverride = { ...current };
    for (const [key, value] of Object.entries(patch) as Array<[keyof HubProjectOverride, unknown]>) {
      if (value === undefined) continue;
      (next as Record<string, unknown>)[key] = value;
    }
    hub.projectOverrides[projectKey] = next;
    this.save();
    return next;
  }

  removeHubProjectOverride(projectKey: string): void {
    const overrides = this.data.hub?.projectOverrides;
    if (!overrides?.[projectKey]) return;
    delete overrides[projectKey];
    if (Object.keys(overrides).length === 0) delete this.data.hub!.projectOverrides;
    this.save();
  }

  markHubProjectRemoved(projectKey: string): void {
    const hub = this.ensureHub();
    hub.removedProjects ??= {};
    if (hub.removedProjects[projectKey]) return;
    hub.removedProjects[projectKey] = true;
    this.save();
  }

  clearHubProjectRemoved(projectKey: string): void {
    const removed = this.data.hub?.removedProjects;
    if (!removed?.[projectKey]) return;
    delete removed[projectKey];
    if (Object.keys(removed).length === 0) delete this.data.hub!.removedProjects;
    this.save();
  }

  removeDynamicProject(name: string): string | null {
    if (!this.data.dynamicProjects?.[name]) return null;
    delete this.data.dynamicProjects[name];
    const removedHubId = this.data.hub?.projectIds[name] ?? null;
    if (this.data.hub?.projectIds[name]) {
      delete this.data.hub.projectIds[name];
    }
    if (this.data.hub) {
      delete this.data.hub.projectOverrides?.[name];
      delete this.data.hub.removedProjects?.[name];
      delete this.data.hub.projectTemplates[name];
    }
    if (removedHubId && this.data.hub) {
      delete this.data.hub.projectGitCheckoutAttempts?.[removedHubId];
      delete this.data.hub.projectGitCheckouts?.[removedHubId];
    }
    this.save();
    return removedHubId;
  }
}

export interface AutoProjectInput {
  repo: string;
  name?: string;
  workdir?: string;
  size?: string;
  klavProfiles?: string[];
  klavTtl?: string;
  klavAnthropicProfile?: string;
  klavOpenaiProfile?: string;
  klavGitProfile?: unknown;
  /** Per-project CLI bindings (`projects.<name>.klav.cliBindings`); validated like the config file's. */
  klavCliBindings?: unknown;
  /** Per-project git identity (`projects.<name>.git`); validated like the config file's. */
  git?: unknown;
  defaultProvider?: string;
  defaultModel?: string;
}

export function normalizeGitRepo(input: string): { remoteUrl: string; derivedName: string } {
  const raw = input.trim();
  if (!raw) throw new Error("Repository URL or owner/repo is required");
  let remoteUrl = raw;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    remoteUrl = `https://github.com/${raw}.git`;
  }
  const lastSeg = remoteUrl.replace(/\/+$/, "").split(/[/:]/).pop() ?? "repo";
  const derivedName =
    lastSeg
      .replace(/\.git$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "repo";
  return { remoteUrl, derivedName };
}

/** Home of the `user` account every Boat VM runs T3 as. */
export const BOAT_VM_HOME = "/home/user";

/** InstaBox's login home. Only InstaBox is sure to have it, and there `/home/user` is a symlink to it. */
const INSTABOX_VM_HOME = "/data/home";

/** Rewrites a path under InstaBox's own home to `/home/user`, the one home path every provider has. */
export function portableHomePath(path: string): string {
  return path === INSTABOX_VM_HOME || path.startsWith(`${INSTABOX_VM_HOME}/`)
    ? `${BOAT_VM_HOME}${path.slice(INSTABOX_VM_HOME.length)}`
    : path;
}

/** A VM's ServerConfig with its own paths made portable: in a pool, another backend's VMs use them too. */
export function portableServerConfig(serverConfig: Record<string, unknown>): Record<string, unknown> {
  const next = { ...serverConfig };
  for (const key of ["cwd", "keybindingsConfigPath", "scratchWorkspaceRoot", "newProjectsRoot"]) {
    const value = next[key];
    if (typeof value === "string") next[key] = portableHomePath(value);
  }
  const observability = next.observability as Record<string, unknown> | null | undefined;
  if (typeof observability?.logsDirectoryPath === "string") {
    next.observability = { ...observability, logsDirectoryPath: portableHomePath(observability.logsDirectoryPath) };
  }
  return next;
}

/** A stored folder edit with a portable path. */
function portableProjectOverride(override: HubProjectOverride): HubProjectOverride {
  return typeof override?.workspaceRoot === "string"
    ? { ...override, workspaceRoot: portableHomePath(override.workspaceRoot) }
    : override;
}

/**
 * The absolute path a project lives at inside its Boat VMs. Clients such as T3's "Add to another machine"
 * send `~/repo`; the workdir is single-quoted into shell commands, where `~` would not expand, so it is
 * expanded here against the VM user's home. Relative paths and other users' homes (`~bob/...`) are refused.
 */
export function normalizeProjectWorkdir(input: string): string {
  const raw = input.trim();
  let path: string;
  if (raw === "~" || raw.startsWith("~/")) {
    path = `${BOAT_VM_HOME}${raw.slice(1)}`;
  } else if (raw.startsWith("~")) {
    throw new Error(`Invalid project folder "${raw}": only ~ (the Boat VM user's home) can be expanded`);
  } else if (raw.startsWith("/")) {
    path = raw;
  } else {
    throw new Error(`Invalid project folder "${raw}": use an absolute path or one under ~/`);
  }
  path = portableHomePath(path.replace(/\/{2,}/g, "/").replace(/\/+$/, ""));
  if (!path) throw new Error(`Invalid project folder "${raw}": the filesystem root cannot be a project folder`);
  if (path.split("/").some((seg) => seg === "." || seg === "..")) {
    throw new Error(`Invalid project folder "${raw}": "." and ".." are not allowed`);
  }
  return path;
}

function autoGitBootCommands(workdir: string) {
  const qDir = `'${workdir.replace(/'/g, `'\\''`)}'`;
  const previous = `if [ -d ${qDir}/.git ]; then cd ${qDir} && git fetch origin --prune || true; fi`;
  const current = `if [ -d ${qDir}/.git ]; then (
cd ${qDir} || exit 1
${buildDefaultBranchFetchScript("setup")}
) || true; fi`;
  return { previous, current };
}

/** Upgrade persisted auto hooks, or omit them when sync or a cold checkout already handled Git. */
export function projectBootCommand(project: Pick<ProjectConfig, "workdir" | "bootCmd">, skipAutoFetch: boolean): string | undefined {
  if (!project.bootCmd) return;
  const { previous, current } = autoGitBootCommands(project.workdir);
  const cmd = project.bootCmd.trim();
  if (cmd !== previous && cmd !== current) return project.bootCmd;
  return skipAutoFetch ? undefined : current;
}

function autoGitCommands(remoteUrl: string, workdir: string) {
  const qUrl = `'${remoteUrl.replace(/'/g, `'\\''`)}'`;
  const qDir = `'${workdir.replace(/'/g, `'\\''`)}'`;
  const install = [
    "if [ -f pnpm-lock.yaml ] && command -v pnpm >/dev/null 2>&1; then pnpm install --frozen-lockfile || pnpm install;",
    "elif ( [ -f bun.lock ] || [ -f bun.lockb ] ) && command -v bun >/dev/null 2>&1; then bun install --frozen-lockfile || bun install;",
    "elif [ -f package-lock.json ] && command -v npm >/dev/null 2>&1; then npm ci || npm install;",
    "elif [ -f Cargo.toml ] && command -v cargo >/dev/null 2>&1; then cargo fetch || true;",
    "fi",
  ];
  // Only a reused checkout needs a fetch. A clone already checked out the default branch.
  const bakeCmd = [
    "set -e",
    `if [ ! -d ${qDir}/.git ]; then`,
    `git clone --single-branch ${qUrl} ${qDir}`,
    `cd ${qDir}`,
    "else",
    `cd ${qDir}`,
    buildDefaultBranchFetchScript("setup"),
    'git checkout -q -f -B "$branch" "$def"',
    "fi",
    ...install,
  ].join("\n");
  // Match both persisted formats verbatim. These strings are never executed.
  const previousBakeCmds = [
    [`if [ ! -d ${qDir}/.git ]; then git clone ${qUrl} ${qDir}; fi`, `cd ${qDir}`, "git fetch --all --prune"],
    [`if [ ! -d ${qDir}/.git ]; then git clone ${qUrl} ${qDir}; else git -C ${qDir} fetch --all --prune; fi`, `cd ${qDir}`],
  ].map(checkout => [
    "set -e", ...checkout,
    'DEFAULT_BRANCH=$(git symbolic-ref --short HEAD 2>/dev/null || echo main)',
    'git reset --hard "origin/$DEFAULT_BRANCH" || true',
    ...install,
  ].join("\n"));
  return { bakeCmd, previousBakeCmds, bootCmd: autoGitBootCommands(workdir).current };
}

// Recognize persisted auto projects by the entire generated command. Never
// rewrite a custom script, even if it happens to include a clone or fetch.
export function projectBakeCommand(project: ProjectConfig, bakeCmd: string, coldBoot = false): string {
  const auto = project.repo && autoGitCommands(project.repo, project.workdir);
  const generated = auto && (auto.previousBakeCmds.includes(bakeCmd) || bakeCmd === auto.bakeCmd);
  const bake = auto && generated ? auto.bakeCmd : bakeCmd;
  const boot = coldBoot && projectBootCommand(project, !!generated);
  return boot ? `${bake}\n${boot}` : bake;
}

export function buildAutoProjectConfig(
  input: AutoProjectInput,
  klav?: Pick<NonNullable<SentinelConfig["klav"]>, "mode" | "gitHosts">,
): { name: string; project: ProjectConfig } {
  const { remoteUrl, derivedName } = normalizeGitRepo(input.repo);
  const name = (input.name?.trim() || derivedName)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!name || name === "base") {
    throw new Error(`Invalid project name "${name || input.name}"`);
  }
  const workdir = input.workdir?.trim() ? normalizeProjectWorkdir(input.workdir) : `${BOAT_VM_HOME}/${name}`;
  const { bakeCmd, bootCmd } = autoGitCommands(remoteUrl, workdir);
  const git = parseGitIdentityConfig(input.git, "git");
  const klavProfiles = (input.klavProfiles ?? []).map((profile, i) => validateKlavProfileName(profile, `klavProfiles[${i}]`));
  const klavAnthropicProfile = input.klavAnthropicProfile
    ? validateKlavProfileName(input.klavAnthropicProfile, "klavAnthropicProfile")
    : undefined;
  const klavOpenaiProfile = input.klavOpenaiProfile ? validateKlavProfileName(input.klavOpenaiProfile, "klavOpenaiProfile") : undefined;
  const gitProfile = input.klavGitProfile === undefined ? undefined : validateKlavProfileName(input.klavGitProfile, "klavGitProfile");
  if (gitProfile) validateKlavGitRemote(klav, remoteUrl);
  const cliBindings = parseKlavCliBindings(input.klavCliBindings, "klavCliBindings", klav?.mode);
  const hasKlavConfig = !!gitProfile || !!cliBindings || klavProfiles.length > 0 || !!input.klavTtl || !!klavAnthropicProfile || !!klavOpenaiProfile;
  const project: ProjectConfig = {
    snapshot: `env-${name}`,
    repo: remoteUrl,
    workdir,
    bakeCmd,
    bootCmd,
    ...(input.size ? { size: input.size } : {}),
    ...(input.defaultProvider ? { defaultProvider: input.defaultProvider } : {}),
    ...(input.defaultModel ? { defaultModel: input.defaultModel } : {}),
    ...(hasKlavConfig
      ? {
          klav: {
            ...(gitProfile ? { gitProfile } : {}),
            ...(klavProfiles.length > 0 ? { profiles: klavProfiles } : {}),
            ...(input.klavTtl ? { ttl: input.klavTtl } : {}),
            ...(klavAnthropicProfile ? { anthropicProfile: klavAnthropicProfile } : {}),
            ...(klavOpenaiProfile ? { openaiProfile: klavOpenaiProfile } : {}),
            ...(cliBindings ? { cliBindings } : {}),
          },
        }
      : {}),
    ...(git ? { git } : {}),
  };
  return { name, project };
}

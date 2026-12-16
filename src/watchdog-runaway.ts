/**
 * Pure VM-watchdog reliability evaluators mirrored by `scripts/watchdog.mjs` (which runs inside VMs
 * and cannot import this file). They hold no process, timer or network handles: the script feeds them
 * one scan and applies the returned state/action.
 */
import { isLiveThreadRow, pendingBackgroundTasks, waitsOnPerson } from "./hub-park-guard.ts";

export interface AutoKillRunawayConfig {
  /** `/proc/pressure/io` `some avg300` at or above which the VM is saturated (default 80; 0 disables). */
  saturatedIoSomeAvg300?: number;
  /** MemAvailable percentage at or below which the VM is saturated (default 10; 0 disables). */
  saturatedMemAvailPct?: number;
  /** `/proc/pressure/memory` `full avg300` at or above which the VM is saturated (default 50; 0 disables). */
  saturatedMemFullAvg300?: number;
  /** load1 per CPU at or above which the VM is saturated (default 3.0; 0 disables). */
  saturatedLoadPerCpu?: number;
  /** Consecutive saturated health scans before a kill may be selected (default 3). */
  confirmScans?: number;
  /** Seconds without row progress before a live chat is eligible (default 900). */
  noProgressSecs?: number;
  /** Grace between SIGTERM and SIGKILL (default 5000). */
  termGraceMs?: number;
  /** Per-chat cooldown after a kill (default 300). */
  cooldownSecs?: number;
}

export interface ResolvedAutoKillRunawayConfig {
  saturatedIoSomeAvg300: number;
  saturatedMemAvailPct: number;
  saturatedMemFullAvg300: number;
  saturatedLoadPerCpu: number;
  confirmScans: number;
  noProgressSecs: number;
  termGraceMs: number;
  cooldownSecs: number;
}

export const DEFAULT_AUTO_KILL_RUNAWAY: ResolvedAutoKillRunawayConfig = {
  saturatedIoSomeAvg300: 80,
  saturatedMemAvailPct: 10,
  saturatedMemFullAvg300: 50,
  saturatedLoadPerCpu: 3.0,
  confirmScans: 3,
  noProgressSecs: 900,
  termGraceMs: 5000,
  cooldownSecs: 300,
};

export const PROTECTED_RUNAWAY_COMMS = new Set(["t3", "klav-forward", "Xorg", "tailscaled", "systemd", "sshd", "dbus-daemon"]);
export const PROVIDER_AGENT_CLIS = new Set([
  "claude",
  "claude-code",
  "devin",
  "codex",
  "cursor",
  "cursor-agent",
  "grok",
  "opencode",
  "antigravity",
  "gemini",
  "kiro",
  "pi",
  "fx",
  "muse",
]);
export const DEFAULT_RETIRED_HOME_PREFIX = "/var/lib/ascii-lazy/retired/home";

const AUTO_KILL_RUNAWAY_KEYS = [
  "saturatedIoSomeAvg300",
  "saturatedMemAvailPct",
  "saturatedMemFullAvg300",
  "saturatedLoadPerCpu",
  "confirmScans",
  "noProgressSecs",
  "termGraceMs",
  "cooldownSecs",
] as const;

function validAutoKillRunawayValue(key: keyof ResolvedAutoKillRunawayConfig, value: number): boolean {
  switch (key) {
    case "saturatedIoSomeAvg300":
      return value >= 0 && value <= 100;
    case "saturatedMemAvailPct":
      return value >= 0 && value <= 95;
    case "saturatedMemFullAvg300":
      return value >= 0 && value <= 100;
    case "saturatedLoadPerCpu":
      return value >= 0;
    case "confirmScans":
      return Number.isInteger(value) && value >= 1;
    case "noProgressSecs":
      return value >= 60;
    case "termGraceMs":
      return value >= 500 && value <= 60_000;
    case "cooldownSecs":
      return value >= 30;
  }
}

/** Numeric auto-kill settings with defaults; non-finite, null, out-of-range and unknown input never disables a safeguard. */
export function normalizeAutoKillRunawayConfig(raw: unknown): ResolvedAutoKillRunawayConfig {
  const out: ResolvedAutoKillRunawayConfig = { ...DEFAULT_AUTO_KILL_RUNAWAY };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const record = raw as Record<string, unknown>;
  for (const key of AUTO_KILL_RUNAWAY_KEYS) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && validAutoKillRunawayValue(key, value)) out[key] = value;
  }
  return out;
}

/** Map a cwd on a retired lazy-home mount back onto the live home tree. */
export function normalizeRetiredHomePath(path: string, homeDir: string, extraRetiredPrefixes: Iterable<string> = []): string {
  const home = homeDir.replace(/\/+$/, "") || "/";
  const prefixes = [...new Set([DEFAULT_RETIRED_HOME_PREFIX, ...extraRetiredPrefixes])]
    .filter((prefix) => typeof prefix === "string" && prefix.startsWith("/"))
    .map((prefix) => prefix.replace(/\/+$/, "") || "/")
    .sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (path === prefix) return home;
    if (path.startsWith(`${prefix}/`)) {
      const suffix = path.slice(prefix.length);
      return home === "/" ? suffix : `${home}${suffix}`;
    }
  }
  return path;
}

const NON_PROVIDER_AGENT_COMMS = new Set([
  "t3",
  "t3-server",
  "t3-code",
  "bash",
  "zsh",
  "sh",
  "systemd",
  "sshd",
  "dbus-daemon",
  "klav-forward",
  "supervisord",
]);
const AGENT_RUNTIME_TOKENS = new Set(["node", "node-mainthread", "mainthread", "bun", "bun-mainthread", "deno", "python", "python3"]);
const RUNTIME_FLAGS_WITH_VALUE = new Set([
  "--require",
  "-r",
  "--import",
  "--loader",
  "--experimental-loader",
  "--inspect-port",
  "--cpu-prof-name",
  "--diagnostic-dir",
]);

function commandTokenBasename(token: string): string {
  const clean = token.trim().replace(/^["']+|["']+$/g, "");
  return (clean.split("/").pop() ?? clean).toLowerCase();
}

function commandLineTokens(cmdline: string): string[] {
  return cmdline.replaceAll("\0", " ").split(/\s+/).filter((token) => token.length > 0);
}

function isProviderAgentToken(token: string): boolean {
  const clean = token.trim().replace(/^["']+|["']+$/g, "").toLowerCase();
  const base = commandTokenBasename(token);
  if (PROVIDER_AGENT_CLIS.has(base)) return true;
  if (!["cli.js", "cli.mjs", "index.js", "index.mjs"].includes(base)) return false;
  const parts = clean.split("/");
  const nodeModulesIndex = parts.lastIndexOf("node_modules");
  return nodeModulesIndex >= 0 && parts.slice(nodeModulesIndex + 1).some((part) => PROVIDER_AGENT_CLIS.has(part));
}

/** True when a command line is the T3 server, whatever runtime name the kernel comm carries. */
export function isT3ServerCommandLine(cmdline: string | null | undefined): boolean {
  if (!cmdline) return false;
  const tokens = commandLineTokens(cmdline);
  for (let i = 0; i < tokens.length; i++) {
    const base = commandTokenBasename(tokens[i]!);
    if (base === "t3-server" || base === "t3-code") return true;
    if (
      base === "t3" &&
      tokens.slice(i + 1).some((token) => {
        const subcommand = commandTokenBasename(token);
        return subcommand === "serve" || subcommand === "__process-launcher";
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * True only for a known provider agent CLI. Runtime-hosted CLIs (`node-MainThread`, `bun`, ...) need
 * their executable or first script token in the allowlist; shells, supervisors and T3 server entrypoints never qualify.
 */
export function isProviderAgentCli(comm: string | null | undefined, cmdline?: string | null): boolean {
  if (!comm) return false;
  if (isT3ServerCommandLine(cmdline)) return false;
  const normalizedComm = comm.trim().toLowerCase();
  if (NON_PROVIDER_AGENT_COMMS.has(normalizedComm)) return false;
  if (PROVIDER_AGENT_CLIS.has(normalizedComm)) return true;
  if (!cmdline) return false;
  const tokens = commandLineTokens(cmdline);
  if (tokens.length === 0) return false;
  const first = commandTokenBasename(tokens[0]!);
  if (isProviderAgentToken(tokens[0]!)) return true;
  if (!AGENT_RUNTIME_TOKENS.has(normalizedComm) && !AGENT_RUNTIME_TOKENS.has(first)) return false;
  let skipFlagValue = false;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (skipFlagValue) {
      skipFlagValue = false;
      continue;
    }
    if (token.startsWith("-")) {
      const flag = token.split("=", 1)[0]!.toLowerCase();
      if (RUNTIME_FLAGS_WITH_VALUE.has(flag) && !token.includes("=")) skipFlagValue = true;
      continue;
    }
    return isProviderAgentToken(token);
  }
  return false;
}

const LIVE_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

export const ORPHAN_COMMAND_GRACE_SECS = 300;
export const ORPHAN_COMMAND_CONFIRM_SCANS = 2;

type Row = Record<string, unknown>;

export interface OrphanCommandChatFact {
  threadId: string;
  updatedAgeSecs: number | null;
  commands: { unknown: string } | { count: number; agentPid: number | null; agentComm?: string | null };
  /** Raw cmdline of the mapped agent, used only to recognize runtime-hosted provider CLIs (never logged). */
  agentCmdline?: string | null;
  /** Every descendant of the mapped agent, with no helper/age filter; null when no agent is mapped. */
  totalDescendants: number | null;
  /** Any non-system process whose cwd is the chat path or below it (raw or canonicalized). */
  anyProcUnderPath: boolean;
  /** Any non-system process at or below the chat path other than the mapped agent and its ancestors. */
  otherProcUnderPath: boolean;
  /** A non-system process still sits on a retired home mount this scan could not map back. */
  hasUnmappedRetiredMountProc: boolean;
}

export interface OrphanCommandScanState {
  scans: Map<string, { count: number; updatedAt: string | null }>;
  /** threadId -> the exact row `updatedAt` whose `/proc` facts were verified. */
  verified: Map<string, string>;
}

export function createOrphanCommandScanState(): OrphanCommandScanState {
  return { scans: new Map(), verified: new Map() };
}

const isWorkTask = (task: Row) => !(String(task.taskId ?? "").startsWith("pull-request-watch:") && task.awaited !== true);

/**
 * One health scan of `/proc`-verified orphan command rows. Verification needs the same fact on two
 * consecutive scans because a command can legitimately exit moments before T3 removes its task.
 * Verified ids stay ignored only while the exact same row keeps matching; counts reset whenever the row
 * changes or no longer matches, and a sleep gap/restart clears the scan state.
 */
export function updateOrphanCommandScan(
  state: OrphanCommandScanState,
  input: {
    liveRows: Row[];
    threads?: Row[];
    chats: OrphanCommandChatFact[];
    nowMs: number;
    sleepGap?: boolean;
    graceSecs?: number;
    confirmScans?: number;
  },
): OrphanCommandScanState {
  if (input.sleepGap) return createOrphanCommandScanState();
  const graceSecs = input.graceSecs ?? ORPHAN_COMMAND_GRACE_SECS;
  const confirmScans = input.confirmScans ?? ORPHAN_COMMAND_CONFIRM_SCANS;
  const rows = input.threads ?? input.liveRows;
  const threadById = new Map(rows.map((row) => [String(row.id ?? ""), row]));
  const chatById = new Map(input.chats.map((chat) => [chat.threadId, chat]));
  const scans = new Map<string, { count: number; updatedAt: string | null }>();
  const verified = new Map<string, string>();

  for (const row of input.liveRows) {
    const threadId = String(row.id ?? "");
    const chat = chatById.get(threadId);
    if (!chat) continue;
    if (isLiveThreadRow(row) || !TERMINAL_STATUSES.has(String(row.status))) continue;
    const tasks = pendingBackgroundTasks(row, { threadById, nowMs: input.nowMs, visited: new Set([threadId]) }).filter(isWorkTask);
    if (tasks.length === 0) continue;
    if (!tasks.every((task) => task.kind === "command" && typeof task.childThreadId !== "string")) continue;
    if (chat.updatedAgeSecs === null || chat.updatedAgeSecs < graceSecs) continue;
    if ("unknown" in chat.commands || chat.commands.count !== 0) continue;
    // Orphan proof is stronger than the heartbeat's command count: the count deliberately ignores
    // helper-age descendants, while verification must see zero descendants at all. With no agent,
    // any non-system process at or below the chat path (raw or canonical) is enough to reject it.
    if (chat.commands.agentPid !== null) {
      if (!isProviderAgentCli(chat.commands.agentComm, chat.agentCmdline ?? null)) continue;
      if (chat.totalDescendants !== 0) continue;
      if (chat.otherProcUnderPath !== false) continue;
    } else if (chat.anyProcUnderPath !== false || chat.hasUnmappedRetiredMountProc) {
      continue;
    }

    const updatedAt = typeof row.updatedAt === "string" ? row.updatedAt : null;
    const prior = state.scans.get(threadId);
    const count = prior && prior.updatedAt === updatedAt ? prior.count + 1 : 1;
    scans.set(threadId, { count, updatedAt });
    // Verification survives only while the exact same row keeps matching: a continuation, row update
    // or new process fact must earn its confirmation scans again rather than being hidden from idle detection.
    if (typeof updatedAt === "string" && ((state.verified.get(threadId) === updatedAt && prior?.updatedAt === updatedAt) || count >= confirmScans)) {
      verified.set(threadId, updatedAt);
    }
  }
  return { scans, verified };
}

export interface FilteredVerifiedOrphans {
  effectiveLiveRows: Row[];
  ignoredThreadIds: string[];
  revokedThreadIds: string[];
}

/**
 * The live rows after hiding only the exact terminal row version verified as an orphan. The caller
 * applies `revokedThreadIds` to its scan state; a row that started again (or changed in any way) is
 * never hidden behind a stale verification.
 */
export function filterVerifiedOrphans(liveRows: Row[], verifiedMap: Map<string, string>): FilteredVerifiedOrphans {
  const effectiveLiveRows: Row[] = [];
  const ignoredThreadIds: string[] = [];
  const revokedThreadIds: string[] = [];
  for (const row of liveRows) {
    const threadId = String(row.id ?? "");
    const verifiedUpdatedAt = verifiedMap.get(threadId);
    if (verifiedUpdatedAt === undefined) {
      effectiveLiveRows.push(row);
      continue;
    }
    const stillVerified =
      !isLiveThreadRow(row) &&
      TERMINAL_STATUSES.has(String(row.status)) &&
      typeof row.updatedAt === "string" &&
      row.updatedAt === verifiedUpdatedAt;
    if (stillVerified) {
      ignoredThreadIds.push(threadId);
    } else {
      revokedThreadIds.push(threadId);
      effectiveLiveRows.push(row);
    }
  }
  return { effectiveLiveRows, ignoredThreadIds, revokedThreadIds };
}

export type AgentWorkNotification = "agent-done" | "needs-input";

/**
 * Decide whether the effective live set just emptied because a chat genuinely left `shell.liveRows`.
 * A verified orphan can remain in `shell.liveRows` forever; moving into `ignoredThreadIds` alone is
 * not completion, but another real chat disappearing from the shell is.
 */
export function agentWorkTransition(
  prevEffectiveLiveIds: ReadonlySet<string>,
  liveRowIds: ReadonlySet<string>,
  effectiveLiveIds: ReadonlySet<string>,
  waitingOnPersonCount: number,
): { notification: AgentWorkNotification | null; nextEffectiveLiveIds: ReadonlySet<string> } {
  const finished =
    prevEffectiveLiveIds.size > 0 &&
    effectiveLiveIds.size === 0 &&
    [...prevEffectiveLiveIds].some((id) => !liveRowIds.has(id));
  return {
    notification: finished ? (waitingOnPersonCount > 0 ? "needs-input" : "agent-done") : null,
    nextEffectiveLiveIds: effectiveLiveIds,
  };
}

export interface RunawayProcess {
  pid: number;
  ppid: number;
  startTicks: number;
  comm: string;
  state: string;
  rssKb: number;
  cpuTicks?: number;
}

export type RunawayCommands =
  | { unknown: string }
  | { agentPid: number | null; agentComm: string | null; count: number; dCount: number; cpuSecs: number | null };

export interface RunawayTaskFact {
  id: string;
  awaited: boolean;
  childThreadId: string | null;
  child: { status: string | null; activeRun: boolean; activityRunStatus: string | null } | null;
}

export interface RunawayChatInput {
  threadId: string;
  row: Row;
  updatedAgeSecs: number | null;
  itemCount: number | null;
  blockedOnThreadWait: boolean;
  tasks: RunawayTaskFact[];
  commands: RunawayCommands;
  /** Raw cmdline of the mapped agent, used only to recognize runtime-hosted provider CLIs (never logged). */
  agentCmdline?: string | null;
  /** Another non-archived, non-deleted thread uses the same normalized worktree path. */
  sharedNonArchivedWorktree: boolean;
  /** Descendant command processes mapped to this chat (including parent/child nesting). */
  processes: RunawayProcess[];
}

export interface RunawayVmInput {
  ioSomeAvg300: number | null;
  memAvailPct: number | null;
  /** `/proc/pressure/memory` `full avg300`; null (or absent) without PSI. */
  memFullAvg300?: number | null;
  load1PerCpu: number | null;
}

export interface RunawayKillState {
  saturatedScans: number;
  chatProgress: Map<string, { lastItemCount: number | null; lastUpdatedAt: string | null }>;
  lastKilledByThread: Map<string, number>;
}

export function createRunawayKillState(): RunawayKillState {
  return { saturatedScans: 0, chatProgress: new Map(), lastKilledByThread: new Map() };
}

export interface RunawayKillAction {
  threadId: string;
  agentPid: number;
  agentComm: string | null;
  reason: string;
  pids: Array<{ pid: number; startTicks: number; comm: string; cmd?: string; rssMb: number; state: string }>;
  vm: RunawayVmInput;
}

export interface RunawayKillInput {
  nowMs: number;
  /** True while auto-upsize may still fire; killing then would race the resize. */
  canUpsize: boolean;
  selfPid: number;
  /** Ancestors of the watchdog and of mapped agent processes: never signal them, even on a bad mapping. */
  protectedPids: Iterable<number>;
  vm: RunawayVmInput;
  chats: RunawayChatInput[] | null;
}

const copyRunawayState = (state: RunawayKillState): RunawayKillState => ({
  saturatedScans: state.saturatedScans,
  chatProgress: new Map([...state.chatProgress].map(([id, progress]) => [id, { ...progress }])),
  lastKilledByThread: new Map(state.lastKilledByThread),
});

function waitingOnThreadOrWatch(chat: RunawayChatInput): boolean {
  if (chat.blockedOnThreadWait) return true;
  for (const task of chat.tasks) {
    if (task.childThreadId) {
      // Not in this VM's shell: it may run in another environment
      if (!task.child) return true;
      const child = task.child;
      if (child.activeRun || child.activityRunStatus !== null || LIVE_STATUSES.has(child.status ?? "")) return true;
    }
    if (task.id.startsWith("pull-request-watch:") && task.awaited) return true;
  }
  return false;
}

function deepestFirst(processes: RunawayProcess[]): RunawayProcess[] {
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const depth = (start: RunawayProcess): number => {
    let depth = 0;
    let current = start;
    const seen = new Set([start.pid]);
    for (;;) {
      const parent = byPid.get(current.ppid);
      if (!parent || seen.has(parent.pid)) return depth;
      seen.add(parent.pid);
      depth++;
      current = parent;
    }
  };
  return [...processes].sort(
    (a, b) => depth(b) - depth(a) || b.rssKb - a.rssKb || (b.cpuTicks ?? 0) - (a.cpuTicks ?? 0) || b.pid - a.pid,
  );
}

/**
 * Select at most one runaway agent command tree to kill. Every guard fails safe: a VM that can still
 * upsize, missing shell/chat facts, an advancing chat, a legitimate wait, an ambiguous process mapping,
 * or only protected/system PIDs all mean no action.
 */
export function evaluateRunawayKill(
  cfg: ResolvedAutoKillRunawayConfig | false | null,
  state: RunawayKillState,
  input: RunawayKillInput,
): { nextState: RunawayKillState; action: RunawayKillAction | null } {
  const nextState = copyRunawayState(state);
  if (!cfg) {
    nextState.saturatedScans = 0;
    return { nextState, action: null };
  }
  for (const [threadId, killedAt] of nextState.lastKilledByThread) {
    if (input.nowMs - killedAt >= cfg.cooldownSecs * 1000) nextState.lastKilledByThread.delete(threadId);
  }
  if (input.canUpsize) {
    nextState.saturatedScans = 0;
    return { nextState, action: null };
  }
  if (!input.chats) {
    // A shell-unavailable scan breaks the consecutive-saturation streak instead of letting it span the gap.
    nextState.saturatedScans = 0;
    return { nextState, action: null };
  }

  const liveIds = new Set(input.chats.map((chat) => chat.threadId));
  for (const threadId of nextState.chatProgress.keys()) {
    if (!liveIds.has(threadId)) nextState.chatProgress.delete(threadId);
  }
  const priorProgress = new Map(nextState.chatProgress);
  for (const chat of input.chats) {
    nextState.chatProgress.set(chat.threadId, {
      lastItemCount: chat.itemCount,
      lastUpdatedAt: typeof chat.row.updatedAt === "string" ? chat.row.updatedAt : null,
    });
  }

  const saturation: string[] = [];
  if (cfg.saturatedIoSomeAvg300 > 0 && input.vm.ioSomeAvg300 !== null && input.vm.ioSomeAvg300 >= cfg.saturatedIoSomeAvg300) {
    saturation.push(`io some avg300 ${input.vm.ioSomeAvg300} >= ${cfg.saturatedIoSomeAvg300}`);
  }
  if (cfg.saturatedMemAvailPct > 0 && input.vm.memAvailPct !== null && input.vm.memAvailPct <= cfg.saturatedMemAvailPct) {
    saturation.push(`memory available ${input.vm.memAvailPct}% <= ${cfg.saturatedMemAvailPct}%`);
  }
  const memFullAvg300 = input.vm.memFullAvg300 ?? null;
  if (cfg.saturatedMemFullAvg300 > 0 && memFullAvg300 !== null && memFullAvg300 >= cfg.saturatedMemFullAvg300) {
    saturation.push(`memory full avg300 ${memFullAvg300} >= ${cfg.saturatedMemFullAvg300}`);
  }
  if (cfg.saturatedLoadPerCpu > 0 && input.vm.load1PerCpu !== null && input.vm.load1PerCpu >= cfg.saturatedLoadPerCpu) {
    saturation.push(`load ${input.vm.load1PerCpu}/cpu >= ${cfg.saturatedLoadPerCpu}`);
  }
  if (saturation.length === 0) {
    nextState.saturatedScans = 0;
    return { nextState, action: null };
  }
  nextState.saturatedScans += 1;
  if (nextState.saturatedScans < cfg.confirmScans) return { nextState, action: null };

  const protectedPids = new Set(input.protectedPids);
  const eligible: Array<{ chat: RunawayChatInput; targets: RunawayProcess[]; rssKb: number }> = [];
  for (const chat of input.chats) {
    const row = chat.row;
    if (!isLiveThreadRow(row) || waitsOnPerson(row)) continue;
    if (chat.sharedNonArchivedWorktree) continue;
    if (waitingOnThreadOrWatch(chat)) continue;
    if (chat.updatedAgeSecs === null || chat.updatedAgeSecs < cfg.noProgressSecs) continue;

    const prior = priorProgress.get(chat.threadId);
    if (prior && prior.lastItemCount !== null && chat.itemCount !== null && chat.itemCount > prior.lastItemCount) continue;
    const lastKilledAt = nextState.lastKilledByThread.get(chat.threadId);
    if (lastKilledAt !== undefined && input.nowMs - lastKilledAt < cfg.cooldownSecs * 1000) continue;
    if ("unknown" in chat.commands || chat.commands.agentPid === null) continue;
    const agentPid = chat.commands.agentPid;
    // A kill is never derived from an unknown server, shell or runtime process: the mapped topmost
    // process must itself be a provider CLI (for runtime-hosted CLIs, its cmdline script token decides).
    if (!isProviderAgentCli(chat.commands.agentComm, chat.agentCmdline ?? null)) continue;

    const targets = chat.processes.filter(
      (p) => p.pid > 1 && p.pid !== input.selfPid && p.pid !== agentPid && !protectedPids.has(p.pid) && !PROTECTED_RUNAWAY_COMMS.has(p.comm),
    );
    if (targets.length === 0) continue;
    eligible.push({ chat, targets, rssKb: targets.reduce((sum, p) => sum + p.rssKb, 0) });
  }
  if (eligible.length === 0) return { nextState, action: null };

  eligible.sort((a, b) => {
    const ac = a.chat.commands as Exclude<RunawayCommands, { unknown: string }>;
    const bc = b.chat.commands as Exclude<RunawayCommands, { unknown: string }>;
    return (
      bc.dCount - ac.dCount ||
      b.rssKb - a.rssKb ||
      (bc.cpuSecs ?? 0) - (ac.cpuSecs ?? 0) ||
      (b.chat.updatedAgeSecs ?? 0) - (a.chat.updatedAgeSecs ?? 0)
    );
  });
  const selected = eligible[0]!;
  const commands = selected.chat.commands as Exclude<RunawayCommands, { unknown: string }>;
  const ageMins = Math.floor((selected.chat.updatedAgeSecs ?? 0) / 60);
  nextState.saturatedScans = 0;
  nextState.lastKilledByThread.set(selected.chat.threadId, input.nowMs);
  return {
    nextState,
    action: {
      threadId: selected.chat.threadId,
      agentPid: commands.agentPid!,
      agentComm: commands.agentComm,
      reason: `VM saturated (${saturation.join("; ")}); chat made no progress for ${ageMins}m`,
      pids: deepestFirst(selected.targets).map((p) => ({
        pid: p.pid,
        startTicks: p.startTicks,
        comm: p.comm,
        rssMb: Math.round(p.rssKb / 1024),
        state: p.state,
      })),
      vm: { ...input.vm },
    },
  };
}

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
  saturatedLoadPerCpu: number;
  confirmScans: number;
  noProgressSecs: number;
  termGraceMs: number;
  cooldownSecs: number;
}

export const DEFAULT_AUTO_KILL_RUNAWAY: ResolvedAutoKillRunawayConfig = {
  saturatedIoSomeAvg300: 80,
  saturatedMemAvailPct: 10,
  saturatedLoadPerCpu: 3.0,
  confirmScans: 3,
  noProgressSecs: 900,
  termGraceMs: 5000,
  cooldownSecs: 300,
};

export const PROTECTED_RUNAWAY_COMMS = new Set(["t3", "klav-forward", "Xorg", "tailscaled", "systemd", "sshd", "dbus-daemon"]);

const LIVE_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

export const ORPHAN_COMMAND_GRACE_SECS = 300;
export const ORPHAN_COMMAND_CONFIRM_SCANS = 2;

type Row = Record<string, unknown>;

export interface OrphanCommandChatFact {
  threadId: string;
  updatedAgeSecs: number | null;
  commands: { unknown: string } | { count: number };
}

export interface OrphanCommandScanState {
  scans: Map<string, { count: number; updatedAt: string | null }>;
  verified: Set<string>;
}

export function createOrphanCommandScanState(): OrphanCommandScanState {
  return { scans: new Map(), verified: new Set() };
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
  const verified = new Set<string>();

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

    const updatedAt = typeof row.updatedAt === "string" ? row.updatedAt : null;
    const prior = state.scans.get(threadId);
    const count = prior && prior.updatedAt === updatedAt ? prior.count + 1 : 1;
    scans.set(threadId, { count, updatedAt });
    // Verification survives only while the exact same row keeps matching: a continuation, row update
    // or new process fact must earn its confirmation scans again rather than being hidden from idle detection.
    if ((state.verified.has(threadId) && prior?.updatedAt === updatedAt) || count >= confirmScans) verified.add(threadId);
  }
  return { scans, verified };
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
  /** Descendant command processes mapped to this chat (including parent/child nesting). */
  processes: RunawayProcess[];
}

export interface RunawayVmInput {
  ioSomeAvg300: number | null;
  memAvailPct: number | null;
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
  if (!cfg || input.canUpsize) {
    nextState.saturatedScans = 0;
    return { nextState, action: null };
  }
  if (!input.chats) return { nextState, action: null };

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
    if (waitingOnThreadOrWatch(chat)) continue;
    if (chat.updatedAgeSecs === null || chat.updatedAgeSecs < cfg.noProgressSecs) continue;

    const prior = priorProgress.get(chat.threadId);
    if (prior && prior.lastItemCount !== null && chat.itemCount !== null && chat.itemCount > prior.lastItemCount) continue;
    const lastKilledAt = nextState.lastKilledByThread.get(chat.threadId);
    if (lastKilledAt !== undefined && input.nowMs - lastKilledAt < cfg.cooldownSecs * 1000) continue;
    if ("unknown" in chat.commands || chat.commands.agentPid === null) continue;
    const agentPid = chat.commands.agentPid;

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

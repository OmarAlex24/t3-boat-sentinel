/**
 * Whether a VM may be parked (stopped because its chats are settled), from its thread rows
 * (`OrchestrationV2ThreadShell`, as its shell snapshot lists them, delegated children included).
 *
 * The predicates are the VM watchdog's `inspectShell` (`scripts/watchdog.mjs`, which runs on the VM
 * and cannot import this file): a VM parks only when it would report `all-archived` itself.
 */

const LIVE_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);
/** A just-finished child may still be about to wake its parent; after this grace its task is an orphan. */
export const ORPHAN_CHILD_GRACE_SECS = 120;
/** Runtime requests T3 answers itself: they never wait on the person. */
const SELF_SETTLED = new Set(["auth_refresh", "dynamic_tool_call"]);

export interface PendingBackgroundContext {
  threadById?: Map<string, Record<string, unknown>>;
  nowMs?: number;
  visited?: Set<string>;
}

export type ParkBlocker = { threadId: string; reason: "running" | "not settled" | "open" };

/** A delegated or subagent chat: it lives inside its parent's chat, never on its own in the sidebar. */
export function isChildThreadRow(row: Record<string, unknown>): boolean {
  const lineage = row.lineage as { relationshipToParent?: unknown } | undefined;
  return lineage?.relationshipToParent === "subagent" || row.delegatedFrom != null;
}

/** Settled as T3 shows it: an explicit override wins over `settledAt`. */
export function isSettledThreadRow(row: Record<string, unknown>): boolean {
  if (row.settled === true) return true;
  if (row.settledOverride === "settled") return true;
  if (row.settledOverride === "unsettled") return false;
  return row.settledAt != null;
}

/** A run or turn is under way on it (the row's status, its active run, or the run's activity). */
export function isLiveThreadRow(row: Record<string, unknown>): boolean {
  return row.activeRunId != null || row.activityRunStatus != null || LIVE_STATUSES.has(String(row.status));
}

/** Blocked on a question only the person can answer (a VM like that idle-sleeps, as the watchdog does). */
export function waitsOnPerson(row: Record<string, unknown>): boolean {
  const req = row.pendingRuntimeRequest as { blocking?: unknown; kind?: unknown; userOnly?: unknown } | null | undefined;
  if (!req || req.blocking === false) return false;
  if (SELF_SETTLED.has(String(req.kind))) return false;
  if (req.userOnly) return false;
  const delegated = (row.lineage as { relationshipToParent?: unknown } | undefined)?.relationshipToParent === "subagent" || row.delegatedFrom != null;
  return !(delegated && req.kind === "user_input");
}

/**
 * The background tasks T3 lists on the chat that are work. Tasks left on a chat the person cancelled
 * (`status: "cancelled"`) with no live run (no `activeRunId`, no `activityRunStatus`) are orphans: T3
 * kept them on the row, but no process is behind them (seen 2026-11-30: two VMs kept up for days by
 * such rows). On a failed/interrupted chat with no live run, leaked `kind: "command"` tasks are orphans
 * too; subagent, child-thread, awaited watch and untyped tasks still count. A `childThreadId` task whose
 * local child is terminal, has no remaining work of its own and finished past the grace is also an orphan.
 * Neither "settled" alone nor a missing child row (possibly another environment) is enough. Mirrored by
 * `pendingBackgroundWork` in `scripts/watchdog.mjs`.
 */
export function pendingBackgroundTasks(row: Record<string, unknown>, ctx?: PendingBackgroundContext): Array<Record<string, unknown>> {
  if (!Array.isArray(row.pendingBackgroundTasks)) return [];
  if (row.status === "cancelled" && row.activeRunId == null && row.activityRunStatus == null) return [];
  const failedWithoutRun = (row.status === "failed" || row.status === "interrupted") && row.activeRunId == null && row.activityRunStatus == null;
  return (row.pendingBackgroundTasks as Array<Record<string, unknown>>).filter((task) => {
    if (failedWithoutRun && task.kind === "command") return false;
    return !isOrphanChildThreadTask(row, task, ctx);
  });
}

function isOrphanChildThreadTask(row: Record<string, unknown>, task: Record<string, unknown>, ctx?: PendingBackgroundContext): boolean {
  if (typeof task.childThreadId !== "string") return false;
  const threadById = ctx?.threadById;
  const nowMs = ctx?.nowMs;
  if (!threadById || typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
  const child = threadById.get(task.childThreadId);
  if (!child) return false;
  if (!TERMINAL_STATUSES.has(String(child.status)) || isLiveThreadRow(child)) return false;
  const updatedAt = typeof child.updatedAt === "string" ? Date.parse(child.updatedAt) : NaN;
  if (!Number.isFinite(updatedAt) || (nowMs - updatedAt) / 1000 < ORPHAN_CHILD_GRACE_SECS) return false;

  const visited = new Set(ctx?.visited ?? []);
  const rowId = String(row.id ?? "");
  visited.add(rowId);
  // A cycle is not proof of orphanhood: keep the task rather than dropping live mutual work forever.
  if (visited.has(task.childThreadId)) return false;
  visited.add(task.childThreadId);
  return !hasPendingBackgroundWork(child, { ...ctx, threadById, nowMs, visited });
}

export function hasPendingBackgroundWork(row: Record<string, unknown>, ctx?: PendingBackgroundContext): boolean {
  return pendingBackgroundTasks(row, ctx).some((task) => !(String(task.taskId ?? "").startsWith("pull-request-watch:") && task.awaited !== true));
}

/**
 * Why the VM holding these rows must not be closed (stopped or deleted because its chats are done),
 * or null when it may: a chat (any, delegated children included) has a live run or pending background
 * work and is not just waiting on the person, or an open top-level chat (not a subagent, archived or
 * deleted) remains. With `settledIsClosed`, a settled chat counts as done (`deleteWhen:
 * archived-or-settled`, and every park), as the watchdog counts it.
 */
export function vmCloseBlocker(
  rows: Array<Record<string, unknown>>,
  opts: { settledIsClosed: boolean; stoppedThreadId?: string },
  nowMs = Date.now(),
): ParkBlocker | null {
  const threadById = new Map(rows.map((row) => [String(row.id ?? ""), row]));
  for (const row of rows) {
    const ctx = { threadById, nowMs, visited: new Set([String(row.id ?? "")]) };
    const stoppedByTrigger = opts.stoppedThreadId !== undefined && row.id === opts.stoppedThreadId;
    if (hasPendingBackgroundWork(row, ctx) || (!stoppedByTrigger && isLiveThreadRow(row) && !waitsOnPerson(row))) {
      return { threadId: String(row.id ?? ""), reason: "running" };
    }
  }
  for (const row of rows) {
    if ((row.lineage as { relationshipToParent?: unknown } | undefined)?.relationshipToParent === "subagent") continue;
    if (opts.stoppedThreadId !== undefined && row.id === opts.stoppedThreadId) continue;
    if (row.archivedAt != null || row.deletedAt != null) continue;
    if (opts.settledIsClosed && isSettledThreadRow(row)) continue;
    return { threadId: String(row.id ?? ""), reason: opts.settledIsClosed ? "not settled" : "open" };
  }
  return null;
}

/** Why the VM holding these rows must not be parked (see `vmCloseBlocker`), or null when it may. */
export function parkBlocker(
  rows: Array<Record<string, unknown>>,
  opts: { stoppedThreadId?: string } | number = {},
  nowMs = Date.now(),
): ParkBlocker | null {
  const options = typeof opts === "number" ? {} : opts;
  const at = typeof opts === "number" ? opts : nowMs;
  return vmCloseBlocker(rows, { settledIsClosed: true, stoppedThreadId: options.stoppedThreadId }, at);
}

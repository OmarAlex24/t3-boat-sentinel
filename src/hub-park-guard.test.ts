import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { wasStoppedMidRun } from "./hub-placeholder.ts";
import { isChildThreadRow, parkBlocker, vmCloseBlocker } from "./hub-park-guard.ts";

const at = "2026-11-26T00:53:34.448Z";
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  status: "idle",
  activeRunId: null,
  activityRunStatus: null,
  settledAt: at,
  archivedAt: null,
  deletedAt: null,
  ...extra,
});
const child = (id: string, extra: Record<string, unknown> = {}) =>
  row(id, { lineage: { parentThreadId: "p", relationshipToParent: "subagent", rootThreadId: "p" }, ...extra });

describe("parkBlocker (when a VM may be parked)", () => {
  test("every open top-level chat settled and nothing live: parks", () => {
    expect(parkBlocker([row("p"), child("c", { settledAt: null }), row("gone", { settledAt: null, archivedAt: at })])).toBeNull();
  });

  test("stoppedThreadId exempts only the stopped chat, never unrelated work or open chats", () => {
    const stopped = row("stopped", { status: "interrupted", activeRunId: "run-stopping", settledAt: null });
    expect(parkBlocker([stopped], { stoppedThreadId: "stopped" })).toBeNull();
    expect(parkBlocker([stopped])).toEqual({ threadId: "stopped", reason: "running" });
    expect(parkBlocker([stopped, row("other", { status: "running", settledAt: null })], { stoppedThreadId: "stopped" })).toEqual({
      threadId: "other",
      reason: "running",
    });
    expect(parkBlocker([stopped, row("open", { settledAt: null })], { stoppedThreadId: "stopped" })).toEqual({
      threadId: "open",
      reason: "not settled",
    });
    expect(
      parkBlocker([row("stopped", { settledAt: null, pendingBackgroundTasks: [{ taskId: "bash:1" }] })], { stoppedThreadId: "stopped" }),
    ).toEqual({ threadId: "stopped", reason: "running" });
  });

  test("a running parent blocks, whatever its children are", () => {
    expect(parkBlocker([row("p", { status: "running", activeRunId: "run-22", settledAt: null }), child("c")])).toEqual({
      threadId: "p",
      reason: "running",
    });
    // An active run alone is enough, even with a settled-looking status
    expect(parkBlocker([row("p", { activeRunId: "run-22" })])?.reason).toBe("running");
    expect(parkBlocker([row("p", { activityRunStatus: "starting" })])?.reason).toBe("running");
  });

  test("a running delegated child blocks too", () => {
    expect(parkBlocker([row("p"), child("c", { status: "running" })])).toEqual({ threadId: "c", reason: "running" });
  });

  test("pending background work blocks, except a pull-request watch nobody waits on", () => {
    expect(parkBlocker([row("p", { pendingBackgroundTasks: [{ taskId: "bash:1" }] })])?.reason).toBe("running");
    expect(parkBlocker([row("p", { pendingBackgroundTasks: [{ taskId: "pull-request-watch:42" }] })])).toBeNull();
    expect(parkBlocker([row("p", { pendingBackgroundTasks: [{ taskId: "pull-request-watch:42", awaited: true }] })])?.reason).toBe("running");
  });

  test("background tasks left on a cancelled chat with no live run are orphans: they do not block (2026-11-30)", () => {
    // Seen in prod: a cancelled, settled chat still listing tasks no process was behind kept its VM up for days
    const orphanTop = row("p", { status: "cancelled", pendingBackgroundTasks: [{ taskId: "exec:0#32f2", kind: "command" }] });
    const orphanChild = child("c", { status: "cancelled", pendingBackgroundTasks: [{ taskId: "call_9f76#1", kind: "subagent", awaited: true }] });
    expect(parkBlocker([orphanTop])).toBeNull();
    expect(parkBlocker([row("p"), orphanChild])).toBeNull();
    expect(vmCloseBlocker([row("p", { archivedAt: at }), orphanChild], { settledIsClosed: false })).toBeNull();
  });

  test("background tasks still block on a chat that is only settled, failed, or cancelled with a live run", () => {
    const tasks = { pendingBackgroundTasks: [{ taskId: "bash:1", kind: "command" }] };
    // Settled alone: the guard that stops an MCP settle from parking a VM mid-run stays
    expect(parkBlocker([row("p", { status: "completed", ...tasks })])?.reason).toBe("running");
    // A failed parent can wait on running subagents
    expect(parkBlocker([row("p", { status: "failed", pendingBackgroundTasks: [{ taskId: "sub:1", kind: "subagent" }] })])?.reason).toBe("running");
    expect(parkBlocker([row("p", { status: "cancelled", activityRunStatus: "running", ...tasks })])?.reason).toBe("running");
    expect(parkBlocker([row("p", { status: "cancelled", activeRunId: "run-3", ...tasks })])?.reason).toBe("running");
  });

  test("failed/interrupted chats with no live run drop only leaked command tasks", () => {
    for (const status of ["failed", "interrupted"]) {
      expect(parkBlocker([row("p", { status, pendingBackgroundTasks: [{ taskId: "exec:0#1", kind: "command" }] })])).toBeNull();
      // A live run means the command may still be real, even on a failed-looking row
      expect(parkBlocker([row("p", { status, activeRunId: "run-1", pendingBackgroundTasks: [{ taskId: "exec:0#1", kind: "command" }] })])?.reason).toBe("running");
    }
    const kept = [
      { taskId: "sub:1", kind: "subagent" },
      { taskId: "turn:1", childThreadId: "elsewhere" },
      { taskId: "pull-request-watch:o/r#1", kind: "watch", awaited: true },
      { taskId: "bash:untyped" },
    ];
    for (const task of kept) {
      expect(parkBlocker([row("p", { status: "failed", pendingBackgroundTasks: [task] })])?.reason).toBe("running");
      expect(parkBlocker([row("p", { status: "interrupted", pendingBackgroundTasks: [task] })])?.reason).toBe("running");
    }
  });

  test("terminal local childThreadId tasks are orphans only after grace and with no child work", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    const ago = (secs: number) => new Date(now - secs * 1000).toISOString();
    const parentWith = (task: Record<string, unknown>) => row("p", { status: "completed", pendingBackgroundTasks: [task] });
    const terminalChild = (extra: Record<string, unknown> = {}) =>
      child("c", { status: "completed", activeRunId: null, activityRunStatus: null, updatedAt: ago(121), ...extra });
    const task = { taskId: "turn:1", kind: "subagent", childThreadId: "c" };

    expect(parkBlocker([parentWith(task), terminalChild()], now)).toBeNull();
    expect(vmCloseBlocker([row("p", { archivedAt: at, pendingBackgroundTasks: [task] }), terminalChild()], { settledIsClosed: false }, now)).toBeNull();
    // Inside the grace, a live child, and a child with remaining work all fail safe and keep the task
    expect(parkBlocker([parentWith(task), terminalChild({ updatedAt: ago(119) })], now)?.reason).toBe("running");
    expect(parkBlocker([parentWith(task), terminalChild({ status: "running" })], now)?.reason).toBe("running");
    expect(parkBlocker([parentWith(task), terminalChild({ pendingBackgroundTasks: [{ taskId: "bash:1", kind: "command" }] })], now)?.reason).toBe("running");
    expect(parkBlocker([parentWith(task), terminalChild({ updatedAt: "not-a-date" })], now)?.reason).toBe("running");
    // A child not present in this VM's shell may be cross-environment
    expect(parkBlocker([parentWith({ ...task, childThreadId: "elsewhere" })], now)?.reason).toBe("running");
  });

  test("orphan child recursion collapses terminal chains but never cycles", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    const ago = (secs: number) => new Date(now - secs * 1000).toISOString();
    const pTask = { taskId: "turn:p", childThreadId: "c" };
    const cTask = { taskId: "turn:c", childThreadId: "d" };
    const p = row("p", { status: "completed", updatedAt: ago(300), pendingBackgroundTasks: [pTask] });
    const c = child("c", { status: "completed", updatedAt: ago(240), pendingBackgroundTasks: [cTask] });
    const d = child("d", { status: "failed", updatedAt: ago(180) });
    expect(parkBlocker([p, c, d], now)).toBeNull();

    // p <-> c is a cycle: the child still lists work, so neither task is recursively discarded
    const cyclicC = child("c", { status: "completed", updatedAt: ago(240), pendingBackgroundTasks: [{ taskId: "turn:back", childThreadId: "p" }] });
    expect(parkBlocker([p, cyclicC], now)?.reason).toBe("running");
  });

  test("a chat waiting on the person does not count as running (as the watchdog)", () => {
    const waiting = row("p", { status: "waiting", activeRunId: "run-1", pendingRuntimeRequest: { kind: "user_input", blocking: true } });
    expect(parkBlocker([waiting])).toBeNull();
    // A delegated child's question is answered by its parent agent: it is still working
    const childAsks = child("c", { status: "waiting", activeRunId: "run-2", pendingRuntimeRequest: { kind: "user_input", blocking: true } });
    expect(parkBlocker([row("p"), childAsks])?.reason).toBe("running");
  });

  test("an open top-level chat not settled blocks; an unsettle override wins over settledAt", () => {
    expect(parkBlocker([row("p"), row("q", { settledAt: null })])).toEqual({ threadId: "q", reason: "not settled" });
    expect(parkBlocker([row("p", { settledOverride: "unsettled" })])).toEqual({ threadId: "p", reason: "not settled" });
    expect(parkBlocker([row("p", { settledAt: null, settledOverride: "settled" })])).toBeNull();
  });

  test("vmCloseBlocker: with deleteWhen archived a settled chat is still open; children never count as open", () => {
    expect(vmCloseBlocker([row("p")], { settledIsClosed: false })).toEqual({ threadId: "p", reason: "open" });
    expect(vmCloseBlocker([row("p", { archivedAt: at }), child("c", { settledAt: null })], { settledIsClosed: false })).toBeNull();
    expect(vmCloseBlocker([row("p", { archivedAt: at }), child("c", { status: "running" })], { settledIsClosed: false })).toEqual({
      threadId: "c",
      reason: "running",
    });
    expect(vmCloseBlocker([row("p")], { settledIsClosed: true })).toBeNull();
  });

  test("isChildThreadRow: subagent lineage or delegated", () => {
    expect(isChildThreadRow(child("c"))).toBe(true);
    expect(isChildThreadRow(row("d", { delegatedFrom: { threadId: "p" } }))).toBe(true);
    expect(isChildThreadRow(row("p"))).toBe(false);
  });
});

describe("wasStoppedMidRun (a chat shown interrupted while its VM sleeps, and continued after an upsize)", () => {
  test("orphaned tasks on a cancelled chat are not work the stop interrupted", () => {
    expect(wasStoppedMidRun(row("p", { pendingBackgroundTasks: [{ taskId: "bash:1" }] }))).toBe(true);
    expect(wasStoppedMidRun(row("p", { status: "cancelled", pendingBackgroundTasks: [{ taskId: "exec:0#32f2" }] }))).toBe(false);
    expect(wasStoppedMidRun(row("p", { status: "failed", pendingBackgroundTasks: [{ taskId: "bash:1" }] }))).toBe(true);
  });
});

/**
 * `scripts/watchdog.mjs` runs inside the VM and cannot import the Hub's predicates; its `inspectShell`
 * is run here on the same rows, so the copy and `vmCloseBlocker` agree.
 */
describe("watchdog inspectShell mirrors vmCloseBlocker", () => {
  const script = readFileSync(join(import.meta.dir, "..", "scripts", "watchdog.mjs"), "utf8");
  /** The source of a top-level `function` or `const` declaration in the script. */
  const declaration = (name: string): string => {
    const fn = script.search(new RegExp(`^(async )?function ${name}\\(`, "m"));
    if (fn >= 0) {
      let depth = 0;
      for (let i = script.indexOf("{", fn); i < script.length; i++) {
        if (script[i] === "{") depth++;
        else if (script[i] === "}" && --depth === 0) return script.slice(fn, i + 1);
      }
    }
    const line = script.match(new RegExp(`^const ${name} = .*;$`, "m"));
    if (!line) throw new Error(`watchdog.mjs declares no ${name}`);
    return line[0];
  };
  const inspect = async (threads: Array<Record<string, unknown>>, deleteWhen = "archived-or-settled", nowMs = Date.now()) => {
    const names = ["LIVE_STATUSES", "TERMINAL_STATUSES", "ORPHAN_CHILD_GRACE_SECS", "SELF_SETTLED", "waitsOnPerson", "isThreadSettled", "isLiveThreadRow", "pendingBackgroundWork", "isOrphanChildThreadTask", "hasPendingBackgroundWork", "inspectShell"];
    const source = `${names.map(declaration).join("\n")}\nreturn inspectShell;`;
    const fetch = async () => Response.json({ threads });
    const inspectShell = new Function("fetch", "config", "T3_ORIGIN", source)(fetch, { deleteWhen, t3Token: "t" }, "http://t3") as (nowMs?: number) => Promise<{
      liveAgentCount: number;
      activeTopLevelCount: number;
    }>;
    return inspectShell(nowMs);
  };

  test("orphaned tasks on cancelled chats are not live agents; the VM reports all-archived", async () => {
    const shell = await inspect([
      row("p", { status: "cancelled", pendingBackgroundTasks: [{ taskId: "exec:0#32f2", kind: "command" }] }),
      child("c", { status: "cancelled", pendingBackgroundTasks: [{ taskId: "call_9f76#1", kind: "subagent" }] }),
    ]);
    expect(shell).toMatchObject({ liveAgentCount: 0, activeTopLevelCount: 0 });
  });

  test("background work elsewhere still counts, as in vmCloseBlocker", async () => {
    const cases: Array<Record<string, unknown>> = [
      row("p", { status: "completed", pendingBackgroundTasks: [{ taskId: "bash:1" }] }),
      row("p", { status: "failed", pendingBackgroundTasks: [{ taskId: "sub:1", kind: "subagent" }] }),
      row("p", { status: "cancelled", activityRunStatus: "running", pendingBackgroundTasks: [{ taskId: "bash:1" }] }),
      row("p", { pendingBackgroundTasks: [{ taskId: "pull-request-watch:42", awaited: true }] }),
    ];
    for (const c of cases) {
      expect((await inspect([c])).liveAgentCount).toBe(1);
      expect(parkBlocker([c])?.reason).toBe("running");
    }
    expect((await inspect([row("p", { pendingBackgroundTasks: [{ taskId: "pull-request-watch:42" }] })])).liveAgentCount).toBe(0);
  });

  test("failed/interrupted command orphans and terminal child tasks mirror the Hub guard", async () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    const ago = (secs: number) => new Date(now - secs * 1000).toISOString();
    for (const status of ["failed", "interrupted"]) {
      const commandOnly = row("p", { status, pendingBackgroundTasks: [{ taskId: "exec:0#1", kind: "command" }] });
      expect((await inspect([commandOnly], "archived-or-settled", now)).liveAgentCount).toBe(0);
      expect(parkBlocker([commandOnly], now)).toBeNull();
      const subagent = row("p", { status, pendingBackgroundTasks: [{ taskId: "sub:1", kind: "subagent" }] });
      expect((await inspect([subagent], "archived-or-settled", now)).liveAgentCount).toBe(1);
      expect(parkBlocker([subagent], now)?.reason).toBe("running");
    }

    const task = { taskId: "turn:1", kind: "subagent", childThreadId: "c" };
    const parent = row("p", { status: "completed", pendingBackgroundTasks: [task] });
    const terminal = child("c", { status: "completed", activeRunId: null, activityRunStatus: null, updatedAt: ago(121) });
    expect((await inspect([parent, terminal], "archived-or-settled", now)).liveAgentCount).toBe(0);
    expect(parkBlocker([parent, terminal], now)).toBeNull();
    const recent = child("c", { status: "completed", activeRunId: null, activityRunStatus: null, updatedAt: ago(119) });
    expect((await inspect([parent, recent], "archived-or-settled", now)).liveAgentCount).toBe(1);
    expect(parkBlocker([parent, recent], now)?.reason).toBe("running");
  });
});

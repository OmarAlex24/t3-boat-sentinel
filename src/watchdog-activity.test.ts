import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WATCHDOG_SCRIPT, loadWatchdogDeclarations } from "./testing/watchdog-script.ts";

type Activity = { personActed: boolean; sawCreatedEvent: boolean };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** `node:sqlite` as the script uses it, over the database the test writes. */
class DatabaseSync {
  private readonly db: Database;
  constructor(path: string) {
    this.db = new Database(path, { readonly: true });
  }
  prepare(sql: string) {
    const query = this.db.query(sql);
    return { get: (...args: number[]) => query.get(...args) ?? undefined };
  }
  close() {
    this.db.close();
  }
}

const V1 = "orchestration_events";
const V2 = "orchestration_v2_events";
/** The columns of T3 0.1.19 that matter here. Its `actor_kind` is "server" for a person's commands too. */
const SCHEMA: Record<string, string> = {
  [V1]: `CREATE TABLE ${V1} (sequence INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT NOT NULL, event_type TEXT NOT NULL,
    command_id TEXT, actor_kind TEXT NOT NULL DEFAULT 'server', payload_json TEXT NOT NULL)`,
  [V2]: `CREATE TABLE ${V2} (sequence INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, event_type TEXT NOT NULL,
    command_id TEXT, payload_json TEXT NOT NULL)`,
};

function setup(tables: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "watchdog-activity-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "statev2.sqlite");
  const db = new Database(path, { create: true });
  cleanups.push(() => db.close());
  for (const table of tables) db.run(SCHEMA[table]!);
  const logged: unknown[][] = [];
  const list = (name: string) => {
    const body = WATCHDOG_SCRIPT.match(new RegExp(`^const ${name} = (\\[[^\\]]*\\]);$`, "m"))?.[1];
    if (!body) throw new Error(`watchdog.mjs declares no ${name}`);
    return new Function(`return ${body}`)() as string[];
  };
  const { readDbActivity } = loadWatchdogDeclarations<{ readDbActivity: () => Activity }>(["personEventsSql", "readDbActivity"], {
    DB_PATH: path,
    DatabaseSync,
    existsSync,
    EVENT_TABLES: list("EVENT_TABLES"),
    VISIT_EVENTS: list("VISIT_EVENTS"),
    LIFECYCLE_EVENTS: list("LIFECYCLE_EVENTS"),
    eventCursors: null,
    logThrottled: (...args: unknown[]) => logged.push(args),
  });
  const add = (table: string, type: string, payload: unknown = root(), commandId: string | null = crypto.randomUUID()) =>
    db.run(`INSERT INTO ${table} (${table === V1 ? "stream_id" : "thread_id"}, event_type, command_id, payload_json) VALUES ('t', ?, ?, ?)`, [
      type,
      commandId,
      typeof payload === "string" ? payload : JSON.stringify(payload),
    ]);
  return { db, add, readDbActivity, logged };
}

const root = (patch = {}) => ({ createdBy: "user", lineage: { parentThreadId: null, relationshipToParent: null }, ...patch });
const subagent = (patch = {}) => ({ createdBy: "agent", lineage: { parentThreadId: "p", relationshipToParent: "subagent" }, ...patch });

describe("watchdog reads what the person did from T3's events", () => {
  test("an empty orchestration_v2_events does not hide orchestration_events", () => {
    const { add, readDbActivity } = setup([V1, V2]);
    add(V1, "thread.created");
    expect(readDbActivity()).toEqual({ personActed: false, sawCreatedEvent: true });
    add(V1, "thread.visit-recorded", { lastVisitedAt: "2026-12-12T00:00:00.000Z" });
    expect(readDbActivity().personActed).toBe(true);
    expect(readDbActivity().personActed).toBe(false);
  });

  test("each table alone works, and a T3 that moves to the other one is followed", () => {
    for (const table of [V1, V2]) {
      const { add, readDbActivity, logged } = setup([table]);
      readDbActivity();
      add(table, "thread.pinned");
      expect(readDbActivity().personActed).toBe(true);
      expect(logged).toEqual([]);
    }
    const { add, readDbActivity } = setup([V1, V2]);
    for (let i = 0; i < 5; i++) add(V1, "thread.pinned");
    readDbActivity();
    add(V2, "thread.unpinned"); // its sequence starts over, below the other table's
    expect(readDbActivity().personActed).toBe(true);
  });

  test("history copied into a table created later is not activity", () => {
    const { db, add, readDbActivity } = setup([V1]);
    readDbActivity();
    db.run(SCHEMA[V2]!);
    add(V2, "thread.pinned");
    expect(readDbActivity().personActed).toBe(false);
    add(V2, "thread.pinned");
    expect(readDbActivity().personActed).toBe(true);
  });

  test("every event of a person on a top-level chat counts", () => {
    const { add, readDbActivity } = setup([V1, V2]);
    readDbActivity();
    for (const type of ["created", "archived", "unarchived", "deleted", "settled", "pinned", "unpinned", "snoozed", "unsnoozed", "visited", "marked-unread"]) {
      add(V1, `thread.${type}`);
      expect([type, readDbActivity().personActed]).toEqual([type, true]);
    }
  });

  test("delegated chats, agents, providers and T3 itself do not", () => {
    const { add, readDbActivity } = setup([V1, V2]);
    readDbActivity();
    add(V1, "thread.created", subagent());
    add(V1, "thread.settled", subagent({ createdBy: "user" }));
    add(V1, "thread.archived", root({ delegatedFrom: { threadId: "p" } }));
    add(V1, "thread.created", root({ createdBy: "agent" }));
    add(V1, "thread.settled", root(), "server:auto-settle:t:1");
    add(V1, "thread.unsnoozed", root(), "command:system:resume-queued-runs");
    add(V1, "thread.settled", root(), "provider:1");
    add(V1, "thread.settled", "not json");
    add(V1, "run.updated");
    add(V1, "thread.metadata-updated");
    expect(readDbActivity()).toEqual({ personActed: false, sawCreatedEvent: true });
    // Opening a delegated chat is the person's doing
    add(V1, "thread.visited", subagent());
    expect(readDbActivity().personActed).toBe(true);
  });
});

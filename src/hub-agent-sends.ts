import { randomUUID } from "node:crypto";
import type { HubAgentSend } from "./state.ts";

/** How long a chat keeps how an agent's background send ended. */
const ENDED_SEND_TTL_MS = 24 * 3600_000;

export interface AgentSendDeps {
  load: () => Record<string, HubAgentSend>;
  save: (sends: Record<string, HubAgentSend>) => void;
  /**
   * Sends it as any agent's message is sent: wakes the VM, then dispatches. Calls `dispatching` right
   * before the VM gets it, and stops there when that returns false (it was cancelled during the wake).
   */
  deliver: (send: HubAgentSend, dispatching: () => boolean) => Promise<NonNullable<HubAgentSend["sent"]> | null>;
  /** True once the Hub stops: what was not sent then is sent after its next start, not failed. */
  stopping: () => boolean;
  onEnded: (send: HubAgentSend) => void;
}

/**
 * Agents' messages to chats whose VM sleeps, sent in the background so the agent does not wait for the
 * wake. Each is on disk until it ends, and a chat's go one after the other. Only how long the sender
 * waits differs from any other send: the user's messages and the app's view of the chat are not involved.
 */
export class AgentSends {
  private readonly sends: Map<string, HubAgentSend>;
  /** The delivery of each pending send. */
  private readonly deliveries = new Map<string, Promise<void>>();
  /** Resolves when the pending send ends, which a cancel does before its delivery notices. */
  private readonly ends = new Map<string, { promise: Promise<void>; resolve: () => void }>();

  constructor(private readonly deps: AgentSendDeps) {
    this.sends = new Map(Object.entries(deps.load()));
  }

  /** After a Hub start: the sends its stop cut off go on. The VM takes a command id it already had once. */
  resume(): void {
    const pending = [...this.sends.values()].filter((s) => s.status === "pending");
    for (const send of pending.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))) this.run(send);
  }

  /** Starts a send; `clientRequestId` names it, so a failed one with the same id is replaced. */
  start(input: Pick<HubAgentSend, "threadId" | "clientId" | "sender"> & { clientRequestId?: string; message: NonNullable<HubAgentSend["message"]> }): HubAgentSend {
    const failed = input.clientRequestId ? this.byRequest(input.threadId, input.clientId, input.clientRequestId) : undefined;
    const send: HubAgentSend = {
      runId: failed?.runId ?? `run_hub_${randomUUID().replace(/-/g, "")}`,
      threadId: input.threadId,
      clientId: input.clientId,
      sender: input.sender,
      clientRequestId: input.clientRequestId ?? randomUUID(),
      message: input.message,
      status: "pending",
      requestedAt: new Date().toISOString(),
    };
    // Last in insertion order: `of` lists the oldest first
    this.sends.delete(send.runId);
    this.sends.set(send.runId, send);
    try {
      this.save();
    } catch (err) {
      // Not accepted, so never sent: its sender gets the error and may retry
      this.sends.delete(send.runId);
      if (failed) this.sends.set(failed.runId, failed);
      this.trySave();
      throw err;
    }
    this.run(send);
    return send;
  }

  find(threadId: string, runId: string): HubAgentSend | undefined {
    const send = this.sends.get(runId);
    return send?.threadId === threadId ? send : undefined;
  }

  byRequest(threadId: string, clientId: string, clientRequestId: string): HubAgentSend | undefined {
    return this.of(threadId).find((s) => s.clientId === clientId && s.clientRequestId === clientRequestId);
  }

  /** The sends to a chat, oldest first: one sender's, or everyone's. */
  of(threadId: string, sender?: string): HubAgentSend[] {
    return [...this.sends.values()].filter((s) => s.threadId === threadId && (sender === undefined || s.sender === sender));
  }

  /** A sender's last message to a chat, if it is pending or it does not know yet that it was not delivered. */
  open(threadId: string, sender: string): HubAgentSend | undefined {
    const last = this.of(threadId, sender).findLast((s) => !s.told && !s.superseded);
    return last?.status === "sent" ? undefined : last;
  }

  /** Waits until the send ends, or `ms` pass. */
  async settle(send: HubAgentSend, ms: number): Promise<void> {
    const end = this.ends.get(send.runId);
    if (!end || ms <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([end.promise, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  /** Cancels a send its VM has not been given. False once it is too late for that. */
  cancel(send: HubAgentSend): boolean {
    if (send.status !== "pending" || send.given) return false;
    this.end(send, { status: "cancelled" });
    return true;
  }

  /** The sender was told that it failed, or cancelled it itself: a wait that names no run moves on. */
  markTold(send: HubAgentSend): void {
    if (send.told) return;
    send.told = true;
    this.trySave();
  }

  /** The sender's newer message reached the chat: a wait that names no run is about that one. */
  supersede(threadId: string, sender: string): void {
    const older = this.of(threadId, sender).filter((s) => s.status !== "pending" && !s.superseded);
    if (older.length === 0) return;
    for (const send of older) send.superseded = true;
    this.trySave();
  }

  /** Its sender got the error as the answer of the send itself: nothing is left to follow. */
  drop(send: HubAgentSend): void {
    this.sends.delete(send.runId);
    this.trySave();
  }

  /** The chats are gone: so is how their messages ended. */
  forget(threadIds: string[]): void {
    const gone = [...this.sends.values()].filter((s) => s.status !== "pending" && threadIds.includes(s.threadId));
    if (gone.length === 0) return;
    for (const send of gone) this.sends.delete(send.runId);
    this.trySave();
  }

  private run(send: HubAgentSend): void {
    this.ends.set(send.runId, Promise.withResolvers<void>());
    const before = this.of(send.threadId).filter((s) => s !== send).map((s) => this.deliveries.get(s.runId));
    const delivery = Promise.all(before).then(() => this.deliver(send));
    this.deliveries.set(send.runId, delivery);
    void delivery.finally(() => {
      // A retry that already started has its own
      if (this.deliveries.get(send.runId) !== delivery) return;
      this.deliveries.delete(send.runId);
      this.ends.get(send.runId)?.resolve();
    });
  }

  private async deliver(send: HubAgentSend): Promise<void> {
    if (send.status !== "pending" || this.deps.stopping()) return;
    try {
      const sent = await this.deps.deliver(send, () => {
        if (send.status !== "pending" || this.deps.stopping()) return false;
        send.given = true;
        this.trySave();
        return true;
      });
      if (sent) this.end(send, { status: "sent", sent });
    } catch (err) {
      if (this.deps.stopping() || send.status !== "pending") return;
      const code = (err as { code?: unknown } | null)?.code;
      const error = { code: typeof code === "string" ? code : "orchestration_error", message: err instanceof Error ? err.message : String(err) };
      this.end(send, { status: "failed", error });
    }
  }

  private end(send: HubAgentSend, how: Pick<HubAgentSend, "status" | "sent" | "error">): void {
    Object.assign(send, how, { endedAt: new Date().toISOString() });
    delete send.message;
    this.trySave();
    this.ends.get(send.runId)?.resolve();
    this.ends.delete(send.runId);
    this.deps.onEnded(send);
  }

  /** Saves what already happened: a failed write (a full disk) must not undo it. The next one saves it too. */
  private trySave(): void {
    try {
      this.save();
    } catch (err) {
      console.warn("[hub-mcp] could not save the agents' background messages:", err);
    }
  }

  private save(): void {
    const oldest = Date.now() - ENDED_SEND_TTL_MS;
    for (const send of this.sends.values()) {
      if (send.endedAt && Date.parse(send.endedAt) < oldest) this.sends.delete(send.runId);
    }
    this.deps.save(Object.fromEntries(this.sends));
  }
}

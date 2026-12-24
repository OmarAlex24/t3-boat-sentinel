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
  private readonly dispatching = new Set<string>();

  constructor(private readonly deps: AgentSendDeps) {
    this.sends = new Map(Object.entries(deps.load()));
  }

  /** After a Hub start: the sends its stop cut off go on. The VM takes a command id it already had once. */
  resume(): void {
    const pending = [...this.sends.values()].filter((s) => s.status === "pending");
    for (const send of pending.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))) this.run(send);
  }

  /** Starts a send; `clientRequestId` names it, so a failed one with the same id is replaced. */
  start(input: Pick<HubAgentSend, "threadId" | "clientId"> & { clientRequestId?: string; message: NonNullable<HubAgentSend["message"]> }): HubAgentSend {
    const failed = input.clientRequestId ? this.byRequest(input.threadId, input.clientId, input.clientRequestId) : undefined;
    const send: HubAgentSend = {
      runId: failed?.runId ?? `run_hub_${randomUUID().replace(/-/g, "")}`,
      threadId: input.threadId,
      clientId: input.clientId,
      clientRequestId: input.clientRequestId ?? randomUUID(),
      message: input.message,
      status: "pending",
      requestedAt: new Date().toISOString(),
    };
    // Last in insertion order, as `latest` expects
    this.sends.delete(send.runId);
    this.sends.set(send.runId, send);
    this.save();
    this.run(send);
    return send;
  }

  find(threadId: string, runId: string): HubAgentSend | undefined {
    const send = this.sends.get(runId);
    return send?.threadId === threadId ? send : undefined;
  }

  byRequest(threadId: string, clientId: string, clientRequestId: string): HubAgentSend | undefined {
    return this.of(threadId, clientId).find((s) => s.clientRequestId === clientRequestId);
  }

  /** The sends of an agent to a chat, oldest first; without `clientId`, of every agent. */
  of(threadId: string, clientId?: string): HubAgentSend[] {
    return [...this.sends.values()].filter((s) => s.threadId === threadId && (clientId === undefined || s.clientId === clientId));
  }

  /** Waits until the send ends, or `ms` pass. */
  async settle(send: HubAgentSend, ms: number): Promise<void> {
    const delivery = this.deliveries.get(send.runId);
    if (!delivery || ms <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([delivery, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  /** Cancels a send its VM has not been given. False once it is too late for that. */
  cancel(send: HubAgentSend): boolean {
    if (send.status !== "pending" || this.dispatching.has(send.runId)) return false;
    this.end(send, { status: "cancelled" });
    return true;
  }

  /** The sender was told that it failed, or cancelled it itself: a wait that names no run moves on. */
  markTold(send: HubAgentSend): void {
    if (send.told) return;
    send.told = true;
    this.save();
  }

  /** The chats are gone: so is how their messages ended. */
  forget(threadIds: string[]): void {
    const gone = [...this.sends.values()].filter((s) => s.status !== "pending" && threadIds.includes(s.threadId));
    if (gone.length === 0) return;
    for (const send of gone) this.sends.delete(send.runId);
    this.save();
  }

  private run(send: HubAgentSend): void {
    const before = this.of(send.threadId).filter((s) => s !== send).map((s) => this.deliveries.get(s.runId));
    const delivery = Promise.all(before).then(() => this.deliver(send));
    this.deliveries.set(send.runId, delivery);
    void delivery.finally(() => {
      if (this.deliveries.get(send.runId) === delivery) this.deliveries.delete(send.runId);
    });
  }

  private async deliver(send: HubAgentSend): Promise<void> {
    if (send.status !== "pending" || this.deps.stopping()) return;
    try {
      const sent = await this.deps.deliver(send, () => {
        if (send.status !== "pending" || this.deps.stopping()) return false;
        this.dispatching.add(send.runId);
        return true;
      });
      if (sent) this.end(send, { status: "sent", sent });
    } catch (err) {
      if (this.deps.stopping() || send.status !== "pending") return;
      const code = (err as { code?: unknown } | null)?.code;
      const error = { code: typeof code === "string" ? code : "orchestration_error", message: err instanceof Error ? err.message : String(err) };
      this.end(send, { status: "failed", error });
    } finally {
      this.dispatching.delete(send.runId);
    }
  }

  private end(send: HubAgentSend, how: Pick<HubAgentSend, "status" | "sent" | "error">): void {
    Object.assign(send, how, { endedAt: new Date().toISOString() });
    delete send.message;
    this.save();
    this.deps.onEnded(send);
  }

  private save(): void {
    const oldest = Date.now() - ENDED_SEND_TTL_MS;
    for (const send of this.sends.values()) {
      if (send.endedAt && Date.parse(send.endedAt) < oldest) this.sends.delete(send.runId);
    }
    this.deps.save(Object.fromEntries(this.sends));
  }
}

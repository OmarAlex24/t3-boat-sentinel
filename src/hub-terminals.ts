import { randomBytes } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { formatRpcFailure } from "./hub-mcp.ts";
import {
  hubDraftTerminalKey,
  type HubDraftTerminalRecord,
  type HubSandboxRecord,
  type StateStore,
} from "./state.ts";

export type TerminalRpcExit = { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown };

/** The bridge surface terminal routing needs; implemented by `HubVmBridge` and by focused test doubles. */
export interface TerminalBridge {
  readonly sandbox: HubSandboxRecord;
  isOpen(): boolean;
  forwardToClient(
    clientWs: TerminalClientSocket,
    clientReqId: string | number,
    tag: string,
    payload: unknown,
    headers?: unknown,
    onExit?: (exit: TerminalRpcExit) => void,
    onLost?: (detail: "Sandbox stopped" | "Upstream VM disconnected") => void,
  ): string;
  callUnary(tag: string, payload: unknown, timeoutMs?: number): Promise<TerminalRpcExit>;
  openStream(
    tag: string,
    payload: unknown,
    onValues: (values: unknown[]) => void,
    onEnd: (exit?: TerminalRpcExit, transportFailure?: boolean) => void,
  ): string;
  sendInterrupt(upReqId: string): void;
}

export type TerminalClientSocket = Pick<
  ServerWebSocket<{
    clientId?: string;
    frameParts?: boolean;
    upstreamRequests: Map<string, { sandboxId: string; upReqId: string }>;
  }>,
  "sendText"
> & {
  data: {
    clientId?: string;
    frameParts?: boolean;
    upstreamRequests: Map<string, { sandboxId: string; upReqId: string }>;
  };
};

export interface HubTerminalManagerDeps {
  state: StateStore;
  getSandbox(sandboxId: string): HubSandboxRecord | undefined;
  threadToSandbox(threadId: string): string | undefined;
  expiredThread(threadId: string): boolean;
  parkedSandboxForThread(threadId: string): HubSandboxRecord | undefined;
  parkedRpcDetail: string;
  resolveSandboxForThread(threadId: string): Promise<HubSandboxRecord>;
  wakeSandbox(sandboxId: string): Promise<HubSandboxRecord>;
  selectDraftSandbox(threadId: string, payload: Record<string, unknown>): HubSandboxRecord | undefined;
  ensureBridgeOpen(sandbox: HubSandboxRecord): Promise<TerminalBridge>;
  bridgeForSandbox(sandboxId: string): TerminalBridge | undefined;
  isSandboxSleeping(sandboxId: string): boolean;
  sendChunk(ws: TerminalClientSocket, requestId: string | number, values: unknown[]): void;
  sendExit(ws: TerminalClientSocket, requestId: string | number, exit: TerminalRpcExit): void;
  sendExitSuccess(ws: TerminalClientSocket, requestId: string | number, value: unknown): void;
  sendExitFailure(ws: TerminalClientSocket, requestId: string | number, message: string): void;
}

interface VmTerminalMetadata {
  managerId: string | null;
  terminals: Map<string, Record<string, unknown>>;
  upstreamBridge?: TerminalBridge;
  upstreamReqId?: string;
}

interface MetadataSubscription {
  ws: TerminalClientSocket;
  requestId: string | number;
}

interface DraftTerminal {
  threadId: string;
  terminalId: string;
  sandboxId: string;
  managerId?: string;
  confirmed: boolean;
  pending: number;
}

interface TerminalOwner {
  sandboxId: string;
  threadBound: boolean;
  draft?: DraftTerminal;
}

interface DraftUse {
  draft: DraftTerminal;
  finished: boolean;
}

interface TerminalGrid {
  cols: number;
  rows: number;
  sandboxId: string;
}

interface ManagedTerminalStream {
  ws: TerminalClientSocket;
  requestId: string | number;
  tag: "terminal.attach" | "terminal.observe";
  payload: Record<string, unknown>;
  threadId: string;
  terminalId: string;
  owner: TerminalOwner;
  sandboxId: string;
  generation: string | null;
  lastSequence: number | null;
  replied: boolean;
  connecting: boolean;
  upstreamBridge?: TerminalBridge;
  upstreamReqId?: string;
  draftUse?: DraftUse;
  stopped: boolean;
}

const TERMINAL_KEEP_AWAKE_MS = 60_000;
const TERMINAL_STREAM_TAGS = new Set(["terminal.attach", "terminal.observe"]);
const TERMINAL_UNARY_TAGS = new Set(["terminal.open", "terminal.close", "terminal.write", "terminal.resize", "terminal.clear"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function terminalObjectKey(value: unknown): { threadId: string; terminalId: string; key: string } | null {
  if (!isRecord(value)) return null;
  const threadId = value.threadId;
  const terminalId = value.terminalId;
  if (typeof threadId !== "string" || !threadId || typeof terminalId !== "string" || !terminalId) return null;
  return { threadId, terminalId, key: hubDraftTerminalKey(threadId, terminalId) };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function gridFromPayload(payload: Record<string, unknown>): { cols: number; rows: number } | null | "invalid" {
  if (payload.cols === undefined && payload.rows === undefined) return null;
  const cols = payload.cols;
  const rows = payload.rows;
  if (
    typeof cols !== "number" ||
    !Number.isInteger(cols) ||
    cols < 1 ||
    cols > 1000 ||
    typeof rows !== "number" ||
    !Number.isInteger(rows) ||
    rows < 1 ||
    rows > 500
  ) {
    return "invalid";
  }
  return { cols, rows };
}

function firstString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Single owner of T3 terminal routing in the Hub.
 *
 * Terminal streams are deliberately not ordinary thread-routed RPCs: their client-side request
 * survives VM sleep, while the upstream request is reissued after reconnect with the terminal
 * manager generation, output cursor and latest viewer grid. Input RPCs are never queued offline.
 */
export class HubTerminalManager {
  private readonly vmMetadata = new Map<string, VmTerminalMetadata>();
  private readonly metadataSubscriptions = new Map<TerminalClientSocket, Map<string, MetadataSubscription>>();
  private readonly terminalStreams = new Map<TerminalClientSocket, Map<string, ManagedTerminalStream>>();
  private readonly grids = new Map<TerminalClientSocket, Map<string, TerminalGrid>>();
  private readonly drafts = new Map<string, DraftTerminal>();
  private readonly pendingUnaryDraftUses = new Map<TerminalClientSocket, Map<string, DraftUse>>();
  private readonly lastInputAt = new Map<string, number>();
  private readonly bootId = randomBytes(6).toString("hex");
  private mergedManagerSequence = 0;
  private mergedManagerId: string | null = null;

  constructor(private readonly deps: HubTerminalManagerDeps) {
    for (const record of deps.state.listHubDraftTerminals()) {
      this.drafts.set(hubDraftTerminalKey(record.threadId, record.terminalId), { ...record, confirmed: true, pending: 0 });
    }
  }

  private ownsTag(tag: string): boolean {
    return tag === "subscribeTerminalMetadata" || TERMINAL_STREAM_TAGS.has(tag) || TERMINAL_UNARY_TAGS.has(tag);
  }

  handleRequest(ws: TerminalClientSocket, requestId: string | number, tag: string, payload: unknown): boolean {
    if (!this.ownsTag(tag)) return false;
    if (tag === "subscribeTerminalMetadata") {
      this.subscribeMetadata(ws, requestId);
      return true;
    }
    if (TERMINAL_STREAM_TAGS.has(tag)) {
      void this.openTerminalStream(ws, requestId, tag as "terminal.attach" | "terminal.observe", payload);
      return true;
    }
    void this.handleUnary(ws, requestId, tag, payload);
    return true;
  }

  /** A client socket went away; upstream terminal work owned by that socket is interrupted. */
  handleClientClose(ws: TerminalClientSocket): void {
    this.metadataSubscriptions.delete(ws);
    this.grids.delete(ws);
    const pendingUnary = this.pendingUnaryDraftUses.get(ws);
    this.pendingUnaryDraftUses.delete(ws);
    for (const use of pendingUnary?.values() ?? []) this.finishDraftUse(use, false);
    const streams = this.terminalStreams.get(ws);
    if (!streams) return;
    this.terminalStreams.delete(ws);
    for (const stream of streams.values()) this.stopStream(stream);
  }

  /** Handles a client interrupt for Hub-owned terminal streams. Unary forwarding stays bridge-owned. */
  handleInterrupt(ws: TerminalClientSocket, requestId: string | number): void {
    const key = String(requestId);
    const unaryUse = this.pendingUnaryDraftUses.get(ws)?.get(key);
    if (unaryUse) {
      this.pendingUnaryDraftUses.get(ws)?.delete(key);
      this.finishDraftUse(unaryUse, false);
    }
    const metadata = this.metadataSubscriptions.get(ws);
    if (metadata?.delete(key)) return;
    const stream = this.terminalStreams.get(ws)?.get(key);
    if (!stream) return;
    this.terminalStreams.get(ws)?.delete(key);
    this.stopStream(stream);
  }

  /** Adopts a newly connected VM bridge for metadata and for terminal streams waiting on that VM. */
  adoptBridge(bridge: TerminalBridge): void {
    const sandboxId = bridge.sandbox.sandboxId;
    if (bridge.isOpen()) this.ensureMetadataStream(bridge);
    for (const stream of this.allTerminalStreams()) {
      if (stream.sandboxId !== sandboxId || stream.stopped || stream.upstreamReqId || stream.connecting) continue;
      void this.prepareTerminalStream(stream, false);
    }
  }

  /** The bridge is about to be torn down (sleep/destroy); client terminal streams stay open. */
  handleBridgeLost(sandboxId: string): void {
    this.markMetadataOffline(sandboxId);
    for (const stream of this.allTerminalStreams()) {
      if (stream.sandboxId !== sandboxId || stream.stopped) continue;
      if (stream.upstreamReqId && stream.upstreamBridge) stream.upstreamBridge.sendInterrupt(stream.upstreamReqId);
      stream.upstreamReqId = undefined;
      stream.upstreamBridge = undefined;
      void this.prepareTerminalStream(stream, false);
    }
  }

  /** Permanent destruction ends every client stream for terminals on that sandbox, cleanly. */
  onSandboxDestroyed(sandboxId: string): void {
    const vm = this.vmMetadata.get(sandboxId);
    if (vm?.upstreamReqId && vm.upstreamBridge) vm.upstreamBridge.sendInterrupt(vm.upstreamReqId);
    this.vmMetadata.delete(sandboxId);
    this.lastInputAt.delete(sandboxId);
    for (const record of Array.from(this.drafts.values())) {
      if (record.sandboxId === sandboxId) this.forgetDraft(record.threadId, record.terminalId);
    }
    this.deps.state.removeHubDraftTerminalsForSandbox(sandboxId);
    this.forgetGridsForSandbox(sandboxId);
    for (const stream of this.allTerminalStreams()) {
      if (stream.sandboxId !== sandboxId || stream.stopped) continue;
      this.removeStreamRegistration(stream);
      if (stream.upstreamReqId && stream.upstreamBridge) stream.upstreamBridge.sendInterrupt(stream.upstreamReqId);
      this.finishDraftUse(stream.draftUse, false);
      this.releaseGridForStream(stream);
      stream.stopped = true;
      this.deps.sendExitSuccess(stream.ws, stream.requestId, null);
    }
    this.bumpMergedManagerId();
    this.broadcastMetadataSnapshot();
  }

  /**
   * Watchdog hold deadline for terminal activity. Recent input expires at input+60s; a running
   * subprocess has no known end time, so each watchdog check extends it by another window.
   */
  holdUntilMs(sandboxId: string, now: number): number | undefined {
    let holdUntil: number | undefined;
    const vm = this.vmMetadata.get(sandboxId);
    const metadataLive = !!vm?.upstreamReqId && !!vm.upstreamBridge?.isOpen();
    if (metadataLive) {
      for (const terminal of vm.terminals.values()) {
        if (terminal.status === "running" && terminal.hasRunningSubprocess === true) {
          holdUntil = Math.max(holdUntil ?? 0, now + TERMINAL_KEEP_AWAKE_MS);
        }
      }
    }
    const inputAt = this.lastInputAt.get(sandboxId);
    if (inputAt !== undefined && now - inputAt < TERMINAL_KEEP_AWAKE_MS) {
      holdUntil = Math.max(holdUntil ?? 0, inputAt + TERMINAL_KEEP_AWAKE_MS);
    }
    return holdUntil;
  }

  private subscribeMetadata(ws: TerminalClientSocket, requestId: string | number): void {
    let byRequest = this.metadataSubscriptions.get(ws);
    if (!byRequest) {
      byRequest = new Map();
      this.metadataSubscriptions.set(ws, byRequest);
    }
    byRequest.set(String(requestId), { ws, requestId });
    this.deps.sendChunk(ws, requestId, [this.mergedMetadataSnapshot()]);
  }

  private ensureMetadataStream(bridge: TerminalBridge): void {
    const sandboxId = bridge.sandbox.sandboxId;
    let vm = this.vmMetadata.get(sandboxId);
    if (!vm) {
      vm = { managerId: null, terminals: new Map() };
      this.vmMetadata.set(sandboxId, vm);
    }
    if (vm.upstreamReqId && vm.upstreamBridge === bridge) return;
    if (vm.upstreamReqId && vm.upstreamBridge) vm.upstreamBridge.sendInterrupt(vm.upstreamReqId);
    const upstream = bridge.openStream(
      "subscribeTerminalMetadata",
      {},
      (values) => this.handleMetadataValues(sandboxId, values),
      () => {
        const current = this.vmMetadata.get(sandboxId);
        if (!current || current.upstreamReqId !== upstream) return;
        current.upstreamReqId = undefined;
        current.upstreamBridge = undefined;
        this.bumpMergedManagerId();
        this.broadcastMetadataSnapshot();
      },
    );
    vm.upstreamBridge = bridge;
    vm.upstreamReqId = upstream;
  }

  private markMetadataOffline(sandboxId: string): void {
    const vm = this.vmMetadata.get(sandboxId);
    if (!vm) return;
    if (vm.upstreamReqId && vm.upstreamBridge) vm.upstreamBridge.sendInterrupt(vm.upstreamReqId);
    vm.upstreamReqId = undefined;
    vm.upstreamBridge = undefined;
    this.bumpMergedManagerId();
    this.broadcastMetadataSnapshot();
  }

  private handleMetadataValues(sandboxId: string, values: unknown[]): void {
    const vm = this.vmMetadata.get(sandboxId);
    if (!vm) return;
    let broadcastSnapshot = false;
    for (const raw of values) {
      if (!isRecord(raw) || typeof raw.type !== "string") continue;
      if (raw.type === "snapshot") {
        const nextManagerId = typeof raw.managerId === "string" && raw.managerId ? raw.managerId : null;
        if (vm.managerId !== nextManagerId) this.bumpMergedManagerId();
        vm.managerId = nextManagerId;
        const terminals = new Map<string, Record<string, unknown>>();
        const listedKeys = new Set<string>();
        for (const terminal of Array.isArray(raw.terminals) ? raw.terminals : []) {
          const identity = terminalObjectKey(terminal);
          if (!identity || !this.isTerminalOwned(sandboxId, identity.threadId, identity.terminalId)) continue;
          terminals.set(identity.key, { ...(terminal as Record<string, unknown>) });
          listedKeys.add(identity.key);
        }
        vm.terminals = terminals;
        if (vm.managerId) {
          for (const record of this.draftsForSandbox(sandboxId)) {
            const key = hubDraftTerminalKey(record.threadId, record.terminalId);
            if (listedKeys.has(key)) {
              this.setDraftManagerId(record, vm.managerId);
            } else if (record.confirmed && record.managerId === vm.managerId) {
              this.forgetDraft(record.threadId, record.terminalId);
            }
          }
        }
        broadcastSnapshot = true;
        continue;
      }

      if (raw.type === "remove") {
        const threadId = firstString(raw.threadId);
        const terminalId = firstString(raw.terminalId);
        if (!threadId || !terminalId) continue;
        const key = hubDraftTerminalKey(threadId, terminalId);
        const known = vm.terminals.delete(key);
        const draft = this.draftRecord(threadId, terminalId);
        const ownedDraft = draft?.sandboxId === sandboxId ? draft : undefined;
        if (ownedDraft) this.forgetDraft(threadId, terminalId);
        if (known || ownedDraft) {
          this.forgetGridsForTerminal(threadId, terminalId);
          this.broadcastMetadataEvent({ type: "remove", threadId, terminalId });
        }
        continue;
      }

      if (raw.type !== "upsert") continue;
      const identity = terminalObjectKey(raw.terminal);
      if (!identity || !this.isTerminalOwned(sandboxId, identity.threadId, identity.terminalId) || !isRecord(raw.terminal)) continue;
      vm.terminals.set(identity.key, { ...raw.terminal });
      const draft = this.draftRecord(identity.threadId, identity.terminalId);
      if (draft?.sandboxId === sandboxId && vm.managerId) this.setDraftManagerId(draft, vm.managerId);
      this.broadcastMetadataEvent({ ...raw, terminal: raw.terminal });
    }
    if (broadcastSnapshot) this.broadcastMetadataSnapshot();
  }

  private mergedMetadataSnapshot(): Record<string, unknown> {
    const terminals: Record<string, unknown>[] = [];
    for (const sandboxId of Array.from(this.vmMetadata.keys()).sort()) {
      terminals.push(...(this.vmMetadata.get(sandboxId)?.terminals.values() ?? []));
    }
    return {
      type: "snapshot",
      ...(this.mergedManagerId ? { managerId: this.mergedManagerId } : {}),
      terminals,
    };
  }

  private bumpMergedManagerId(): void {
    this.mergedManagerSequence += 1;
    this.mergedManagerId = `hub-terminals-${this.bootId}-${this.mergedManagerSequence}`;
  }

  private broadcastMetadataSnapshot(): void {
    this.broadcastMetadataEvent(this.mergedMetadataSnapshot());
  }

  private broadcastMetadataEvent(event: Record<string, unknown>): void {
    for (const subscriptions of this.metadataSubscriptions.values()) {
      for (const subscription of subscriptions.values()) {
        this.deps.sendChunk(subscription.ws, subscription.requestId, [event]);
      }
    }
  }

  private unavailableThreadDetail(threadId: string): string | null {
    if (this.deps.expiredThread(threadId) || this.deps.parkedSandboxForThread(threadId)) return this.deps.parkedRpcDetail;
    return null;
  }

  private isParkedSandbox(sandbox: HubSandboxRecord): boolean {
    return sandbox.phase === "sleeping" && !!sandbox.parkedAt;
  }

  private async handleUnary(ws: TerminalClientSocket, requestId: string | number, tag: string, payload: unknown): Promise<void> {
    const obj = isRecord(payload) ? payload : {};
    const threadId = firstString(obj.threadId);
    if (!threadId) {
      this.deps.sendExitFailure(ws, requestId, `Invalid ${tag} payload: threadId is required`);
      return;
    }
    const unavailableDetail = this.unavailableThreadDetail(threadId);
    if (unavailableDetail) {
      this.deps.sendExitFailure(ws, requestId, unavailableDetail);
      return;
    }
    if (tag === "terminal.close" && obj.terminalId === undefined) {
      await this.closeAllTerminals(ws, requestId, threadId, obj);
      return;
    }
    // Older T3 clients let the VM allocate the terminal id on `terminal.open`. With no id there
    // can be no draft ownership key, but a thread already bound to a VM routes exactly as before.
    if (tag === "terminal.open" && !firstString(obj.terminalId) && this.deps.threadToSandbox(threadId)) {
      const owner: TerminalOwner = { sandboxId: this.deps.threadToSandbox(threadId)!, threadBound: true };
      try {
        const sandbox = await this.resolveOwnerSandbox(threadId, owner, true);
        if (!sandbox) throw new Error(`Sandbox for thread "${threadId}" is not running`);
        const bridge = await this.deps.ensureBridgeOpen(sandbox);
        bridge.forwardToClient(ws, requestId, tag, obj, []);
      } catch (err) {
        this.deps.sendExitFailure(ws, requestId, errorMessage(err));
      }
      return;
    }
    const terminalId = firstString(obj.terminalId);
    if (!terminalId) {
      this.deps.sendExitFailure(ws, requestId, `Invalid ${tag} payload: terminalId is required`);
      return;
    }

    if (tag === "terminal.write" || tag === "terminal.resize" || tag === "terminal.clear") {
      await this.forwardInputRpc(ws, requestId, tag, threadId, terminalId, obj);
      return;
    }

    let owner = this.ownerFor(threadId, terminalId);
    if (!owner && tag === "terminal.open") {
      const sandbox = this.deps.selectDraftSandbox(threadId, obj);
      if (sandbox) {
        const draft = this.createDraft(threadId, terminalId, sandbox.sandboxId);
        owner = { sandboxId: sandbox.sandboxId, threadBound: false, draft };
      }
    }
    if (!owner) {
      this.deps.sendExitFailure(ws, requestId, `No Boat sandbox found for terminal "${terminalId}"`);
      return;
    }

    const draftUse = owner.draft && !owner.draft.confirmed ? this.beginDraftUse(owner.draft) : undefined;
    if (draftUse) this.rememberUnaryDraftUse(ws, requestId, draftUse);
    let bridge: TerminalBridge;
    try {
      const sandbox = await this.resolveOwnerSandbox(threadId, owner, true);
      if (!sandbox) throw new Error(`Sandbox for terminal "${terminalId}" is not running`);
      bridge = await this.deps.ensureBridgeOpen(sandbox);
    } catch (err) {
      this.completeUnaryDraftUse(ws, requestId, draftUse, false);
      this.deps.sendExitFailure(ws, requestId, errorMessage(err));
      return;
    }

    bridge.forwardToClient(
      ws,
      requestId,
      tag,
      obj,
      [],
      (exit) => {
        if (exit._tag !== "Success") {
          this.completeUnaryDraftUse(ws, requestId, draftUse, false);
          return;
        }
        const vmManagerId = this.vmMetadata.get(owner.sandboxId)?.managerId;
        this.completeUnaryDraftUse(ws, requestId, draftUse, tag === "terminal.open", vmManagerId ?? undefined);
        if (tag === "terminal.close") {
          this.forgetDraft(threadId, terminalId);
          this.forgetGridsForTerminal(threadId, terminalId);
        }
      },
      (detail) => {
        this.completeUnaryDraftUse(ws, requestId, draftUse, false);
        this.deps.sendExitFailure(ws, requestId, detail);
      },
    );
  }

  private async closeAllTerminals(
    ws: TerminalClientSocket,
    requestId: string | number,
    threadId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const sandboxIds = new Set<string>();
    const mapped = this.deps.threadToSandbox(threadId);
    if (mapped) sandboxIds.add(mapped);
    for (const record of this.draftsForThread(threadId)) sandboxIds.add(record.sandboxId);
    if (sandboxIds.size === 0) {
      this.deps.sendExitSuccess(ws, requestId, null);
      return;
    }

    const failures: string[] = [];
    const succeededSandboxIds = new Set<string>();
    for (const sandboxId of sandboxIds) {
      const owner: TerminalOwner = { sandboxId, threadBound: mapped === sandboxId };
      try {
        const sandbox = await this.resolveOwnerSandbox(threadId, owner, true);
        if (!sandbox) throw new Error(`Sandbox "${sandboxId}" is not running`);
        const bridge = await this.deps.ensureBridgeOpen(sandbox);
        const exit = await bridge.callUnary("terminal.close", payload);
        if (exit._tag === "Failure") {
          failures.push(`${sandboxId}: ${formatRpcFailure(exit.cause)}`);
        } else {
          succeededSandboxIds.add(sandboxId);
        }
      } catch (err) {
        failures.push(`${sandboxId}: ${errorMessage(err)}`);
      }
    }
    for (const record of this.draftsForThread(threadId)) {
      if (succeededSandboxIds.has(record.sandboxId)) {
        this.forgetDraft(record.threadId, record.terminalId);
        this.forgetGridsForTerminal(record.threadId, record.terminalId);
      }
    }
    if (failures.length > 0) {
      this.deps.sendExitFailure(ws, requestId, failures.join("; "));
      return;
    }
    this.deps.sendExitSuccess(ws, requestId, null);
  }

  private async forwardInputRpc(
    ws: TerminalClientSocket,
    requestId: string | number,
    tag: string,
    threadId: string,
    terminalId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const grid = tag === "terminal.resize" ? gridFromPayload(payload) : null;
    if (grid === "invalid") {
      this.deps.sendExitFailure(ws, requestId, "Invalid terminal.resize payload: cols must be an integer 1..1000 and rows an integer 1..500");
      return;
    }
    const owner = this.ownerFor(threadId, terminalId);
    if (!owner) {
      this.deps.sendExitFailure(ws, requestId, `No Boat sandbox found for terminal "${terminalId}"`);
      return;
    }
    const sandbox = this.deps.getSandbox(owner.sandboxId);
    if (!owner.threadBound && sandbox && this.isParkedSandbox(sandbox)) {
      this.deps.sendExitFailure(ws, requestId, this.deps.parkedRpcDetail);
      return;
    }
    const bridge = sandbox ? this.deps.bridgeForSandbox(sandbox.sandboxId) : undefined;
    const online = !!sandbox && sandbox.phase === "running" && !this.deps.isSandboxSleeping(sandbox.sandboxId) && !!bridge?.isOpen();
    if (!online) {
      if (tag === "terminal.write" && sandbox) {
        void this.resolveOwnerSandbox(threadId, owner, true).catch(() => {});
      }
      this.deps.sendExitFailure(ws, requestId, "Terminal VM is not connected");
      return;
    }

    const draftUse = owner.draft && !owner.draft.confirmed ? this.beginDraftUse(owner.draft) : undefined;
    if (draftUse) this.rememberUnaryDraftUse(ws, requestId, draftUse);
    bridge!.forwardToClient(
      ws,
      requestId,
      tag,
      payload,
      [],
      (exit) => {
        this.completeUnaryDraftUse(ws, requestId, draftUse, false);
        if (exit._tag !== "Success") return;
        if (tag === "terminal.resize" && grid) this.rememberGrid(ws, threadId, terminalId, owner.sandboxId, grid);
        if (tag === "terminal.write") this.lastInputAt.set(owner.sandboxId, Date.now());
      },
      (detail) => {
        this.completeUnaryDraftUse(ws, requestId, draftUse, false);
        this.deps.sendExitFailure(ws, requestId, detail);
      },
    );
  }

  private async openTerminalStream(
    ws: TerminalClientSocket,
    requestId: string | number,
    tag: "terminal.attach" | "terminal.observe",
    payload: unknown,
  ): Promise<void> {
    const obj = isRecord(payload) ? { ...payload } : {};
    const threadId = firstString(obj.threadId);
    const terminalId = firstString(obj.terminalId);
    if (!threadId || !terminalId) {
      this.deps.sendExitFailure(ws, requestId, `Invalid ${tag} payload: threadId and terminalId are required`);
      return;
    }
    const unavailableDetail = this.unavailableThreadDetail(threadId);
    if (unavailableDetail) {
      this.deps.sendExitFailure(ws, requestId, unavailableDetail);
      return;
    }
    if (tag === "terminal.observe") {
      delete obj.cols;
      delete obj.rows;
    }
    const grid = tag === "terminal.attach" ? gridFromPayload(obj) : null;
    if (grid === "invalid") {
      this.deps.sendExitFailure(ws, requestId, `Invalid ${tag} payload: cols must be an integer 1..1000 and rows an integer 1..500`);
      return;
    }

    let owner = this.ownerFor(threadId, terminalId);
    if (!owner && tag === "terminal.attach") {
      const sandbox = this.deps.selectDraftSandbox(threadId, obj);
      if (sandbox) {
        const draft = this.createDraft(threadId, terminalId, sandbox.sandboxId);
        owner = { sandboxId: sandbox.sandboxId, threadBound: false, draft };
      }
    }
    if (!owner) {
      this.deps.sendExitFailure(ws, requestId, `No Boat sandbox found for terminal "${terminalId}"`);
      return;
    }
    const ownerSandbox = this.deps.getSandbox(owner.sandboxId);
    if (!owner.threadBound && ownerSandbox && this.isParkedSandbox(ownerSandbox)) {
      this.deps.sendExitFailure(ws, requestId, this.deps.parkedRpcDetail);
      return;
    }
    if (grid) this.rememberGrid(ws, threadId, terminalId, owner.sandboxId, grid);

    const stream: ManagedTerminalStream = {
      ws,
      requestId,
      tag,
      payload: obj,
      threadId,
      terminalId,
      owner,
      sandboxId: owner.sandboxId,
      generation: typeof obj.sessionGeneration === "string" && obj.sessionGeneration ? obj.sessionGeneration : null,
      lastSequence: typeof obj.afterSequence === "number" && Number.isFinite(obj.afterSequence) ? obj.afterSequence : null,
      replied: false,
      connecting: false,
      draftUse: owner.draft && !owner.draft.confirmed ? this.beginDraftUse(owner.draft) : undefined,
      stopped: false,
    };
    let byRequest = this.terminalStreams.get(ws);
    if (!byRequest) {
      byRequest = new Map();
      this.terminalStreams.set(ws, byRequest);
    }
    byRequest.set(String(requestId), stream);
    await this.prepareTerminalStream(stream, tag === "terminal.attach" && obj.resume !== true);
  }

  private async prepareTerminalStream(stream: ManagedTerminalStream, forceWake: boolean): Promise<void> {
    if (stream.stopped || stream.upstreamReqId || stream.connecting) return;
    stream.connecting = true;
    try {
      const sandbox = await this.resolveOwnerSandbox(stream.threadId, stream.owner, forceWake, { waitWhenSleeping: !forceWake });
      if (!sandbox || stream.stopped) return;
      const bridge = await this.deps.ensureBridgeOpen(sandbox);
      if (stream.stopped || stream.upstreamReqId || !bridge.isOpen()) return;
      this.openUpstreamTerminalStream(stream, bridge);
    } catch (err) {
      if (stream.stopped) return;
      if (forceWake && !stream.replied) {
        this.finishDraftUse(stream.draftUse, false);
        this.removeStreamRegistration(stream);
        this.releaseGridForStream(stream);
        stream.stopped = true;
        this.deps.sendExitFailure(stream.ws, stream.requestId, errorMessage(err));
      }
      // Resumed attaches and observes intentionally wait for a later bridge adoption/reconnect.
    } finally {
      stream.connecting = false;
    }
  }

  private openUpstreamTerminalStream(stream: ManagedTerminalStream, bridge: TerminalBridge): void {
    const payload = this.reconnectPayload(stream);
    const upstream = bridge.openStream(
      stream.tag,
      payload,
      (values) => this.handleTerminalValues(stream, values),
      (exit, transportFailure) => {
        if (stream.stopped || stream.upstreamReqId !== upstream) return;
        stream.upstreamReqId = undefined;
        stream.upstreamBridge = undefined;
        if (exit && !transportFailure) {
          this.finishDraftUse(stream.draftUse, false);
          this.removeStreamRegistration(stream);
          this.releaseGridForStream(stream);
          stream.stopped = true;
          this.deps.sendExit(stream.ws, stream.requestId, exit);
          return;
        }
        void this.prepareTerminalStream(stream, false);
      },
    );
    stream.upstreamBridge = bridge;
    stream.upstreamReqId = upstream;
  }

  private reconnectPayload(stream: ManagedTerminalStream): Record<string, unknown> {
    const payload: Record<string, unknown> = { ...stream.payload };
    if (stream.tag === "terminal.observe") {
      delete payload.cols;
      delete payload.rows;
    } else {
      const grid = this.gridFor(stream.ws, stream.threadId, stream.terminalId);
      if (grid) {
        payload.cols = grid.cols;
        payload.rows = grid.rows;
      }
    }
    if (stream.generation !== null && stream.lastSequence !== null) {
      payload.sessionGeneration = stream.generation;
      payload.afterSequence = stream.lastSequence;
    } else {
      delete payload.sessionGeneration;
      delete payload.afterSequence;
    }
    if (stream.tag === "terminal.attach" && stream.replied) payload.resume = true;
    return payload;
  }

  private handleTerminalValues(stream: ManagedTerminalStream, values: unknown[]): void {
    if (stream.stopped) return;
    let sawClosed = false;
    for (const raw of values) {
      if (!isRecord(raw) || typeof raw.type !== "string") continue;
      if ((raw.type === "snapshot" || raw.type === "restarted") && isRecord(raw.snapshot)) {
        const snapshot = raw.snapshot;
        const nextGeneration = typeof snapshot.sessionGeneration === "string" && snapshot.sessionGeneration ? snapshot.sessionGeneration : null;
        const incrementalSameGeneration = raw.type === "snapshot" && snapshot.incremental === true && nextGeneration === stream.generation;
        if (!incrementalSameGeneration) {
          stream.generation = nextGeneration;
          stream.lastSequence = null;
        }
        if (typeof snapshot.sequence === "number" && Number.isFinite(snapshot.sequence)) {
          stream.lastSequence = stream.lastSequence === null ? snapshot.sequence : Math.max(stream.lastSequence, snapshot.sequence);
        }
      } else if (raw.type === "cleared" || raw.type === "closed") {
        stream.generation = null;
        stream.lastSequence = null;
      } else if (typeof raw.sequence === "number" && Number.isFinite(raw.sequence)) {
        stream.lastSequence = stream.lastSequence === null ? raw.sequence : Math.max(stream.lastSequence, raw.sequence);
      }
      if (raw.type === "closed") sawClosed = true;
    }
    if (values.length > 0) {
      stream.replied = true;
      if (values.some((raw) => !isRecord(raw) || raw.type !== "closed")) {
        this.finishDraftUse(stream.draftUse, true, this.vmMetadata.get(stream.sandboxId)?.managerId ?? undefined);
      }
      this.deps.sendChunk(stream.ws, stream.requestId, values);
    }
    if (sawClosed) {
      this.finishDraftUse(stream.draftUse, false);
      this.forgetDraft(stream.threadId, stream.terminalId);
      this.forgetGridsForTerminal(stream.threadId, stream.terminalId);
      this.removeStreamRegistration(stream);
      stream.stopped = true;
      this.deps.sendExitSuccess(stream.ws, stream.requestId, null);
    }
  }

  private async resolveOwnerSandbox(
    threadId: string,
    owner: TerminalOwner,
    wake: boolean,
    opts: { waitWhenSleeping?: boolean } = {},
  ): Promise<HubSandboxRecord | null> {
    if (owner.threadBound) {
      if (!wake && opts.waitWhenSleeping) {
        const sandboxId = this.deps.threadToSandbox(threadId);
        const sandbox = sandboxId ? this.deps.getSandbox(sandboxId) : undefined;
        if (!sandbox || sandbox.phase !== "running" || this.deps.isSandboxSleeping(sandbox.sandboxId)) return null;
        return sandbox;
      }
      return this.deps.resolveSandboxForThread(threadId);
    }
    const sandbox = this.deps.getSandbox(owner.sandboxId);
    if (!sandbox) throw new Error(`Sandbox "${owner.sandboxId}" no longer exists`);
    if (this.isParkedSandbox(sandbox)) throw new Error(this.deps.parkedRpcDetail);
    const sleeping = sandbox.phase === "sleeping" || this.deps.isSandboxSleeping(owner.sandboxId);
    if (!wake) {
      return sandbox.phase === "running" && !sleeping ? sandbox : null;
    }
    if (sleeping) return this.deps.wakeSandbox(owner.sandboxId);
    if (sandbox.phase !== "running") throw new Error(`Sandbox "${owner.sandboxId}" is ${sandbox.phase}`);
    return sandbox;
  }

  private ownerFor(threadId: string, terminalId: string): TerminalOwner | null {
    const draft = this.draftRecord(threadId, terminalId);
    if (draft) return { sandboxId: draft.sandboxId, threadBound: false, draft };
    const sandboxId = this.deps.threadToSandbox(threadId);
    return sandboxId ? { sandboxId, threadBound: true } : null;
  }

  private draftRecord(threadId: string, terminalId: string): DraftTerminal | undefined {
    return this.drafts.get(hubDraftTerminalKey(threadId, terminalId));
  }

  private createDraft(threadId: string, terminalId: string, sandboxId: string): DraftTerminal {
    const draft: DraftTerminal = { threadId, terminalId, sandboxId, confirmed: false, pending: 0 };
    this.drafts.set(hubDraftTerminalKey(threadId, terminalId), draft);
    return draft;
  }

  private persistedDraft(draft: DraftTerminal): HubDraftTerminalRecord {
    return {
      threadId: draft.threadId,
      terminalId: draft.terminalId,
      sandboxId: draft.sandboxId,
      ...(draft.managerId ? { managerId: draft.managerId } : {}),
    };
  }

  private persistDraft(draft: DraftTerminal): void {
    this.deps.state.setHubDraftTerminal(this.persistedDraft(draft));
  }

  private setDraftManagerId(draft: DraftTerminal, managerId: string): void {
    if (draft.managerId === managerId) return;
    draft.managerId = managerId;
    if (draft.confirmed) this.persistDraft(draft);
  }

  private forgetDraft(threadId: string, terminalId: string): void {
    this.drafts.delete(hubDraftTerminalKey(threadId, terminalId));
    this.deps.state.removeHubDraftTerminal(threadId, terminalId);
  }

  private beginDraftUse(draft: DraftTerminal): DraftUse {
    draft.pending += 1;
    return { draft, finished: false };
  }

  private finishDraftUse(use: DraftUse | undefined, confirm: boolean, managerId?: string): void {
    if (!use || use.finished) return;
    use.finished = true;
    const draft = use.draft;
    const key = hubDraftTerminalKey(draft.threadId, draft.terminalId);
    if (this.drafts.get(key) !== draft) return;
    draft.pending = Math.max(0, draft.pending - 1);
    if (confirm) {
      draft.confirmed = true;
      if (managerId) draft.managerId = managerId;
      this.persistDraft(draft);
    }
    if (!draft.confirmed && draft.pending === 0) this.forgetDraft(draft.threadId, draft.terminalId);
  }

  private rememberUnaryDraftUse(ws: TerminalClientSocket, requestId: string | number, use: DraftUse): void {
    let byRequest = this.pendingUnaryDraftUses.get(ws);
    if (!byRequest) {
      byRequest = new Map();
      this.pendingUnaryDraftUses.set(ws, byRequest);
    }
    byRequest.set(String(requestId), use);
  }

  private completeUnaryDraftUse(
    ws: TerminalClientSocket,
    requestId: string | number,
    use: DraftUse | undefined,
    confirm: boolean,
    managerId?: string,
  ): void {
    if (!use) return;
    const byRequest = this.pendingUnaryDraftUses.get(ws);
    byRequest?.delete(String(requestId));
    if (byRequest?.size === 0) this.pendingUnaryDraftUses.delete(ws);
    this.finishDraftUse(use, confirm, managerId);
  }

  private draftsForThread(threadId: string): DraftTerminal[] {
    return Array.from(this.drafts.values()).filter((record) => record.threadId === threadId);
  }

  private draftsForSandbox(sandboxId: string): DraftTerminal[] {
    return Array.from(this.drafts.values()).filter((record) => record.sandboxId === sandboxId);
  }

  private isTerminalOwned(sandboxId: string, threadId: string, terminalId: string): boolean {
    if (this.deps.threadToSandbox(threadId) === sandboxId) return true;
    return this.draftRecord(threadId, terminalId)?.sandboxId === sandboxId;
  }

  private gridKey(threadId: string, terminalId: string): string {
    return `${threadId}\0${terminalId}`;
  }

  private gridFor(ws: TerminalClientSocket, threadId: string, terminalId: string): TerminalGrid | undefined {
    return this.grids.get(ws)?.get(this.gridKey(threadId, terminalId));
  }

  private rememberGrid(
    ws: TerminalClientSocket,
    threadId: string,
    terminalId: string,
    sandboxId: string,
    grid: { cols: number; rows: number },
  ): void {
    let byTerminal = this.grids.get(ws);
    if (!byTerminal) {
      byTerminal = new Map();
      this.grids.set(ws, byTerminal);
    }
    byTerminal.set(this.gridKey(threadId, terminalId), { ...grid, sandboxId });
  }

  private releaseGridForStream(stream: ManagedTerminalStream): void {
    if (stream.tag !== "terminal.attach") return;
    const key = this.gridKey(stream.threadId, stream.terminalId);
    for (const other of this.terminalStreams.get(stream.ws)?.values() ?? []) {
      if (
        other !== stream &&
        !other.stopped &&
        other.tag === "terminal.attach" &&
        this.gridKey(other.threadId, other.terminalId) === key
      ) {
        return;
      }
    }
    const byTerminal = this.grids.get(stream.ws);
    byTerminal?.delete(key);
    if (byTerminal?.size === 0) this.grids.delete(stream.ws);
  }

  private forgetGridsForTerminal(threadId: string, terminalId: string): void {
    const key = this.gridKey(threadId, terminalId);
    for (const [ws, byTerminal] of this.grids) {
      byTerminal.delete(key);
      if (byTerminal.size === 0) this.grids.delete(ws);
    }
  }

  private forgetGridsForSandbox(sandboxId: string): void {
    for (const [ws, byTerminal] of this.grids) {
      for (const [key, grid] of byTerminal) {
        if (grid.sandboxId === sandboxId) byTerminal.delete(key);
      }
      if (byTerminal.size === 0) this.grids.delete(ws);
    }
  }

  private removeStreamRegistration(stream: ManagedTerminalStream): void {
    const byRequest = this.terminalStreams.get(stream.ws);
    if (!byRequest) return;
    byRequest.delete(String(stream.requestId));
    if (byRequest.size === 0) this.terminalStreams.delete(stream.ws);
  }

  private stopStream(stream: ManagedTerminalStream): void {
    stream.stopped = true;
    this.finishDraftUse(stream.draftUse, false);
    this.releaseGridForStream(stream);
    if (stream.upstreamReqId && stream.upstreamBridge) stream.upstreamBridge.sendInterrupt(stream.upstreamReqId);
    stream.upstreamReqId = undefined;
    stream.upstreamBridge = undefined;
  }

  private *allTerminalStreams(): Iterable<ManagedTerminalStream> {
    for (const byRequest of this.terminalStreams.values()) yield* byRequest.values();
  }
}

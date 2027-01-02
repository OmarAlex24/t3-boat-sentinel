import { randomUUID } from "node:crypto";
import { isLiveThreadRow } from "./hub-park-guard.ts";
import {
  ORCHESTRATION_OPERATE_PERMISSION,
  abortable,
  authorizationError,
  type HubPeerLinks,
  type PeerBridge,
} from "./hub-peer-links.ts";
import type { TerminalClientSocket, TerminalRpcExit } from "./hub-terminals.ts";
import type { HubSandboxRecord, HubThreadHandoffRecord, StateStore } from "./state.ts";

/**
 * `threadHandoff.*` (moving a chat to a linked environment) and `threads.moveWorkspace` (moving it to
 * another project). Each goes to the VM the chat runs on. A handoff start whose answer was lost is
 * checked against that VM's thread before another start is sent, so a retry never starts a second one.
 */

const HANDOFF_TAGS = new Set(["threadHandoff.options", "threadHandoff.start", "threadHandoff.cancel", "threadHandoff.adopt"]);
const OPERATE_TAGS = new Set(["threadHandoff.start", "threadHandoff.cancel", "threadHandoff.adopt", "threads.moveWorkspace"]);
/** States in which the source thread is already handing off (`departing` includes `confirmingImport`). */
const ACTIVE_HANDOFF_STATES = new Set(["pending", "departing", "departed"]);

/** A start creates and sends the Git bundle (up to 50 MiB) before it answers. */
const HANDOFF_START_TIMEOUT_MS = 10 * 60_000;
const HANDOFF_CALL_TIMEOUT_MS = 60_000;
const THREAD_READ_TIMEOUT_MS = 15_000;
const MOVE_PREFLIGHT_TIMEOUT_SECS = 300;
const RECENT_HANDOFF_MS = 24 * 3600_000;
const MOVE_MARKER = "t3-sentinel-move:";

export interface HubHandoffProject {
  title: string;
  workdir: string;
  repo?: string;
}

export interface HubHandoffDeps {
  state: StateStore;
  peerLinks: Pick<HubPeerLinks, "destinationOf" | "beginOperation">;
  /** True for an environment shared by the whole Hub: chats work on it, but are not moved to it. */
  isSharedPeer?(environmentId: string): boolean;
  threadToSandbox(threadId: string): string | undefined;
  /** The chat's sidebar row as the Hub last saw it. */
  getThreadShell(threadId: string): Record<string, unknown> | undefined;
  getSandbox(sandboxId: string): HubSandboxRecord | undefined;
  /** True while the chat's VM is still booting (its placeholder is served by the Hub). */
  isPendingThread(threadId: string): boolean;
  expiredThreadDetail(threadId: string): string | undefined;
  isDestroying(sandboxId: string): boolean;
  inFlightSleep(sandboxId: string): boolean;
  /** Running VM with an open bridge. */
  openBridge(sandboxId: string): PeerBridge | undefined;
  /** Wakes an idle-sleeping VM; refuses a parked or gone one. */
  wakeSandbox(sandboxId: string): Promise<HubSandboxRecord>;
  ensureBridgeOpen(sandbox: HubSandboxRecord): Promise<PeerBridge>;
  clientPermissions(clientId: string): readonly string[];
  /** A Hub project (with its Hub-side edits applied), or null for an unknown id. */
  project(hubProjectId: string): HubHandoffProject | null;
  execOnSandbox(sandboxId: string, script: string, timeoutSecs: number): Promise<{ stdout: string }>;
  /** Records that a VM project id is this Hub project (`projectIdAliases`). */
  setProjectAlias(sandboxId: string, vmProjectId: string, hubProjectId: string): void;
  rewriteToVm(value: unknown, sandbox: HubSandboxRecord): unknown;
  rewriteToHub(value: unknown, sandbox: HubSandboxRecord): unknown;
  parkedRpcDetail: string;
  sleepingRpcDetail: string;
  threadGoneRpcDetail: string;
  sendExit(socket: TerminalClientSocket, requestId: string | number, exit: TerminalRpcExit): void;
  sendExitSuccess(socket: TerminalClientSocket, requestId: string | number, value: unknown): void;
  sendExitFail(socket: TerminalClientSocket, requestId: string | number, error: Record<string, unknown>): void;
}

type OwnerRoute =
  | { ok: true; sandbox: HubSandboxRecord; bridge: PeerBridge }
  | { ok: false; reason: "not_found" | "refused"; detail: string; aborted?: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasTypedError(exit: TerminalRpcExit): boolean {
  return exit._tag === "Failure" && Array.isArray(exit.cause) && exit.cause.some((c) => isRecord(c) && c._tag === "Fail");
}

function activeHandoffTo(handoff: unknown, destination: string): handoff is Record<string, unknown> {
  return isRecord(handoff) && ACTIVE_HANDOFF_STATES.has(String(handoff.state)) && handoff.environmentId === destination;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function moveError(message: string): Record<string, unknown> {
  return { _tag: "OrchestrationDispatchCommandError", message };
}

/** Checks both workspaces are Git repositories at their root on the chat's VM, cloning the target if it is missing. */
export function buildMovePreflightScript(sourceRoot: string, targetRoot: string, repo: string | undefined): string {
  const src = shellQuote(sourceRoot);
  const dst = shellQuote(targetRoot);
  return [
    "export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never",
    `top=$(git -C ${src} rev-parse --show-toplevel 2>/dev/null) || { echo ${MOVE_MARKER}source-not-git; exit 0; }`,
    `src_real=$(cd ${src} 2>/dev/null && pwd -P) || { echo ${MOVE_MARKER}source-not-root; exit 0; }`,
    `[ "$top" = "$src_real" ] || { echo ${MOVE_MARKER}source-not-root; exit 0; }`,
    repo
      ? `if [ ! -e ${dst} ]; then mkdir -p "$(dirname ${dst})" && git clone --single-branch -q ${shellQuote(repo)} ${dst} >/dev/null 2>&1 || { echo ${MOVE_MARKER}clone-failed; exit 0; }; fi`
      : `[ -e ${dst} ] || { echo ${MOVE_MARKER}target-missing; exit 0; }`,
    `top=$(git -C ${dst} rev-parse --show-toplevel 2>/dev/null) || { echo ${MOVE_MARKER}target-not-git; exit 0; }`,
    `dst_real=$(cd ${dst} 2>/dev/null && pwd -P) || { echo ${MOVE_MARKER}target-not-root; exit 0; }`,
    `[ "$top" = "$dst_real" ] || { echo ${MOVE_MARKER}target-not-root; exit 0; }`,
    `echo ${MOVE_MARKER}ok`,
  ].join("\n");
}

const PREFLIGHT_REFUSALS: Record<string, string> = {
  "source-not-git": "This chat's folder is not a Git repository, so it cannot move to a project on another Boat VM.",
  "source-not-root": "This chat does not work at the root of its Git repository, so it cannot move to a project on another Boat VM.",
  "clone-failed": "The destination project's repository could not be cloned on this chat's VM.",
  "target-missing": "The destination project is a plain folder on another Boat VM; only Git projects can be brought to this chat.",
  "target-not-git": "The destination project's folder is not a Git repository on this chat's VM.",
  "target-not-root": "The destination project's folder is not the root of a Git repository on this chat's VM.",
};

export class HubHandoffManager {
  constructor(private readonly deps: HubHandoffDeps) {}

  handlesTag(tag: string): boolean {
    return HANDOFF_TAGS.has(tag) || tag === "threads.moveWorkspace";
  }

  async handleRequest(ws: TerminalClientSocket, reqId: string | number, tag: string, payload: unknown, headers: unknown): Promise<void> {
    const p = isRecord(payload) ? payload : {};
    const threadId = typeof p.threadId === "string" ? p.threadId : "";
    const isMove = tag === "threads.moveWorkspace";
    if (OPERATE_TAGS.has(tag) && !this.deps.clientPermissions(ws.data.clientId ?? "").includes(ORCHESTRATION_OPERATE_PERMISSION)) {
      this.deps.sendExitFail(ws, reqId, authorizationError(ORCHESTRATION_OPERATE_PERMISSION, "This device cannot move threads."));
      return;
    }
    const fail = (reason: "not_found" | "refused" | "failed", detail: string) =>
      this.deps.sendExitFail(ws, reqId, isMove ? moveError(detail) : { _tag: "ThreadHandoffError", reason, message: detail });
    if (!threadId) {
      fail("not_found", "Missing thread.");
      return;
    }

    const op = this.deps.peerLinks.beginOperation(ws, String(reqId));
    try {
      // Reading the move options never wakes a VM; starting, cancelling, adopting or moving does
      const route = await this.ownerRoute(threadId, tag === "threadHandoff.options" ? "read" : "wake", op.signal);
      if (!route.ok) {
        if (!route.aborted) fail(route.reason, route.detail);
        return;
      }
      if (tag === "threadHandoff.start") {
        await this.start(ws, reqId, p, route.sandbox, route.bridge, op.signal);
        return;
      }
      if (isMove) {
        await this.moveWorkspace(ws, reqId, p, headers, route.sandbox, route.bridge, op.signal);
        return;
      }
      const exit = await this.call(route, tag, p, HANDOFF_CALL_TIMEOUT_MS, op.signal);
      if (op.signal.aborted) return;
      if (tag === "threadHandoff.cancel" && exit._tag === "Success") this.forgetHandoff(threadId);
      if (tag === "threadHandoff.options" && exit._tag === "Success" && isRecord(exit.value) && Array.isArray(exit.value.options)) {
        // A chat is already on this Hub: its VM's self-link is no place to move it to
        const hubId = this.deps.state.getHub()?.environmentId;
        const offered = (id: unknown) => id !== hubId && !(typeof id === "string" && this.deps.isSharedPeer?.(id));
        exit.value = { ...exit.value, options: exit.value.options.filter((o) => !isRecord(o) || offered(o.environmentId)) };
      }
      this.deps.sendExit(ws, reqId, exit);
    } finally {
      op.end();
    }
  }

  // ── Routing ───────────────────────────────────────────────────────────────────────────────────

  private async ownerRoute(threadId: string, mode: "read" | "wake", signal: AbortSignal): Promise<OwnerRoute> {
    const expired = this.deps.expiredThreadDetail(threadId);
    if (expired) return { ok: false, reason: "refused", detail: expired };
    if (this.deps.isPendingThread(threadId)) {
      return { ok: false, reason: "refused", detail: "This chat's VM is still starting. Try again once it is ready." };
    }
    const sandboxId = this.deps.threadToSandbox(threadId);
    const existing = sandboxId ? this.deps.getSandbox(sandboxId) : undefined;
    if (!sandboxId || !existing || this.deps.isDestroying(sandboxId)) {
      return { ok: false, reason: "not_found", detail: this.deps.threadGoneRpcDetail };
    }
    if (existing.parkedAt) return { ok: false, reason: "refused", detail: this.deps.parkedRpcDetail };
    const open = this.deps.openBridge(sandboxId);
    if (open) return { ok: true, sandbox: existing, bridge: open };
    const asleep = existing.phase === "sleeping" || this.deps.inFlightSleep(sandboxId);
    if (asleep && mode === "read") return { ok: false, reason: "refused", detail: this.deps.sleepingRpcDetail };
    try {
      const sandbox = await abortable(asleep ? this.deps.wakeSandbox(sandboxId) : Promise.resolve(existing), signal);
      if (sandbox.parkedAt) return { ok: false, reason: "refused", detail: this.deps.parkedRpcDetail };
      const bridge = await abortable(this.deps.ensureBridgeOpen(sandbox), signal);
      return { ok: true, sandbox, bridge };
    } catch (err) {
      return { ok: false, reason: "refused", detail: err instanceof Error ? err.message : String(err), aborted: signal.aborted };
    }
  }

  /** A unary call on the chat's VM, with Hub project ids rewritten both ways. */
  private async call(
    route: { sandbox: HubSandboxRecord; bridge: PeerBridge },
    tag: string,
    payload: unknown,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<TerminalRpcExit> {
    const exit = await route.bridge.callUnary(tag, this.deps.rewriteToVm(payload, route.sandbox), timeoutMs, signal);
    return exit._tag === "Success" ? { _tag: "Success", value: this.deps.rewriteToHub(exit.value, route.sandbox) } : exit;
  }

  /** The chat's row as its VM lists it now; null when not listed, undefined when the VM did not answer. */
  private async freshRow(bridge: PeerBridge, threadId: string, signal: AbortSignal): Promise<Record<string, unknown> | null | undefined> {
    const exit = await bridge.callUnary("orchestration.getThreadFamily", { threadId }, THREAD_READ_TIMEOUT_MS, signal);
    if (exit._tag !== "Success" || !isRecord(exit.value) || !Array.isArray(exit.value.threads)) return undefined;
    const row = exit.value.threads.find((t) => isRecord(t) && t.id === threadId);
    return isRecord(row) ? row : null;
  }

  // ── threadHandoff.start ───────────────────────────────────────────────────────────────────────

  private async start(
    ws: TerminalClientSocket,
    reqId: string | number,
    p: Record<string, unknown>,
    sandbox: HubSandboxRecord,
    bridge: PeerBridge,
    signal: AbortSignal,
  ): Promise<void> {
    const threadId = p.threadId as string;
    const destination = this.deps.peerLinks.destinationOf(typeof p.environmentId === "string" ? p.environmentId : "");
    if (this.deps.isSharedPeer?.(destination)) {
      this.deps.sendExitFail(ws, reqId, {
        _tag: "ThreadHandoffError",
        reason: "refused",
        message: "Chats cannot be moved to an environment shared by the whole Hub. Ask the chat to delegate the work there instead.",
      });
      return;
    }
    const recorded = this.deps.state.getHub()?.threadHandoffs?.[threadId];
    const suspect = recorded?.destinationEnvironmentId === destination && recorded.sourceSandboxId === sandbox.sandboxId;
    if (suspect || activeHandoffTo(this.deps.getThreadShell(threadId)?.handoff, destination)) {
      // A start for this move was sent before: its answer may have been lost. Ask the VM where it stands.
      const row = await this.freshRow(bridge, threadId, signal);
      if (signal.aborted) return;
      if (row === undefined) {
        this.deps.sendExitFail(ws, reqId, {
          _tag: "ThreadHandoffError",
          reason: "failed",
          message: "Could not confirm whether this thread is already moving. Try again in a moment.",
        });
        return;
      }
      if (activeHandoffTo(row?.handoff, destination)) {
        this.recordHandoff(threadId, sandbox.sandboxId, destination, row!.handoff as Record<string, unknown>);
        this.deps.sendExitSuccess(ws, reqId, this.deps.rewriteToHub(row!.handoff, sandbox));
        return;
      }
      // The VM has no handoff under way for it: the earlier start never took, so start it now
    }

    this.recordHandoff(threadId, sandbox.sandboxId, destination, null);
    const exit = await this.call({ sandbox, bridge }, "threadHandoff.start", { ...p, environmentId: destination }, HANDOFF_START_TIMEOUT_MS, signal);
    // Interrupted or lost: the outcome is unknown, so the record stays for a retry to check
    if (signal.aborted) return;
    if (exit._tag === "Success" && isRecord(exit.value) && exit.value.state !== "failed") {
      this.recordHandoff(threadId, sandbox.sandboxId, destination, exit.value);
    } else if (exit._tag === "Success" || hasTypedError(exit)) {
      this.forgetHandoff(threadId);
    }
    this.deps.sendExit(ws, reqId, exit);
  }

  private recordHandoff(threadId: string, sourceSandboxId: string, destination: string, handoff: Record<string, unknown> | null): void {
    const now = Date.now();
    this.deps.state.updateHub((h) => {
      const records: Record<string, HubThreadHandoffRecord> = {};
      for (const [id, r] of Object.entries(h.threadHandoffs ?? {})) {
        if (now - Date.parse(r.requestedAt) < RECENT_HANDOFF_MS) records[id] = r;
      }
      const prev = records[threadId];
      records[threadId] = {
        threadId,
        sourceSandboxId,
        destinationEnvironmentId: destination,
        handoffId: typeof handoff?.handoffId === "string" ? handoff.handoffId : (prev?.handoffId ?? null),
        destinationThreadId: typeof handoff?.threadId === "string" ? handoff.threadId : (prev?.destinationThreadId ?? null),
        requestedAt: prev && prev.destinationEnvironmentId === destination ? prev.requestedAt : new Date(now).toISOString(),
      };
      h.threadHandoffs = records;
    });
  }

  private forgetHandoff(threadId: string): void {
    if (!this.deps.state.getHub()?.threadHandoffs?.[threadId]) return;
    this.deps.state.updateHub((h) => {
      delete h.threadHandoffs![threadId];
      if (Object.keys(h.threadHandoffs!).length === 0) delete h.threadHandoffs;
    });
  }

  // ── threads.moveWorkspace ─────────────────────────────────────────────────────────────────────

  private async moveWorkspace(
    ws: TerminalClientSocket,
    reqId: string | number,
    p: Record<string, unknown>,
    headers: unknown,
    sandbox: HubSandboxRecord,
    bridge: PeerBridge,
    signal: AbortSignal,
  ): Promise<void> {
    const target = isRecord(p.target) ? p.target : {};
    const targetProjectId = target.type === "project" && typeof target.projectId === "string" ? target.projectId : null;
    const onThisVm =
      !targetProjectId ||
      targetProjectId === sandbox.hubProjectId ||
      Object.values(sandbox.projectIdAliases ?? {}).includes(targetProjectId) ||
      !this.deps.project(targetProjectId);
    if (onThisVm) {
      // The VM's own move (another folder, No project, or a project it already has)
      bridge.forwardToClient(ws, reqId, "threads.moveWorkspace", p, headers);
      return;
    }
    await this.moveAcrossVms(ws, reqId, p.threadId as string, targetProjectId, sandbox, bridge, signal);
  }

  /**
   * A project that lives on another Boat VM: its repository is brought to this chat's VM (cloned at
   * the project's folder), registered there under the same project id, and the VM moves the chat to it.
   * Only an idle top-level chat working at the root of a Git repository moves, and only to a Git project.
   */
  private async moveAcrossVms(
    ws: TerminalClientSocket,
    reqId: string | number,
    threadId: string,
    targetProjectId: string,
    sandbox: HubSandboxRecord,
    bridge: PeerBridge,
    signal: AbortSignal,
  ): Promise<void> {
    const refuse = (message: string) => this.deps.sendExitFail(ws, reqId, moveError(message));
    const targetProject = this.deps.project(targetProjectId)!;
    const row = await this.freshRow(bridge, threadId, signal);
    if (signal.aborted) return;
    if (row === undefined) return refuse("Could not read this thread on its Boat VM. Try again in a moment.");
    if (!row) return refuse("This thread no longer exists on its Boat VM.");
    const hubRow = this.deps.rewriteToHub(row, sandbox) as Record<string, unknown>;
    if (hubRow.projectId === targetProjectId) {
      // Already moved (an earlier answer was lost)
      this.deps.sendExitSuccess(ws, reqId, { projectId: targetProjectId, cwd: (row.worktreePath as string | null) ?? targetProject.workdir });
      return;
    }
    if ((row.lineage as { relationshipToParent?: unknown } | undefined)?.relationshipToParent === "subagent") {
      return refuse("A subagent thread moves with its parent.");
    }
    if (row.archivedAt != null || row.deletedAt != null) return refuse("Archived threads cannot move.");
    if (isLiveThreadRow(row) || (isRecord(row.handoff) && ACTIVE_HANDOFF_STATES.has(String(row.handoff.state)))) {
      return refuse("This thread is busy. Move it once its run finishes.");
    }
    if (!targetProject.repo) {
      return refuse(`${targetProject.title} is a plain folder on another Boat VM; only Git projects can be brought to this chat.`);
    }
    const sourceProject = typeof hubRow.projectId === "string" ? this.deps.project(hubRow.projectId) : null;
    const sourceRoot = typeof row.worktreePath === "string" && row.worktreePath ? row.worktreePath : sourceProject?.workdir;
    if (!sourceRoot) return refuse("This chat's folder is not a Git repository, so it cannot move to a project on another Boat VM.");

    let marker: string;
    try {
      const result = await abortable(
        this.deps.execOnSandbox(sandbox.sandboxId, buildMovePreflightScript(sourceRoot, targetProject.workdir, targetProject.repo), MOVE_PREFLIGHT_TIMEOUT_SECS),
        signal,
      );
      marker = result.stdout.split("\n").find((line) => line.startsWith(MOVE_MARKER))?.slice(MOVE_MARKER.length).trim() ?? "";
    } catch (err) {
      if (signal.aborted) return;
      return refuse(`Could not check the workspaces on this chat's VM: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (signal.aborted) return;
    if (marker !== "ok") return refuse(PREFLIGHT_REFUSALS[marker] ?? "Could not check the workspaces on this chat's VM.");

    // The VM gets the project under the Hub's own id, so no id needs translating afterwards
    const known = Object.entries(sandbox.projectIdAliases ?? {}).some(([vmId, hubId]) => vmId === targetProjectId && hubId === targetProjectId);
    if (!known) {
      const created = await bridge.callUnary(
        "projects.mutate",
        { type: "project.create", commandId: randomUUID(), projectId: targetProjectId, title: targetProject.title, workspaceRoot: targetProject.workdir },
        HANDOFF_CALL_TIMEOUT_MS,
        signal,
      );
      if (signal.aborted) return;
      const message = created._tag === "Failure" ? JSON.stringify(created.cause) : "";
      if (created._tag === "Failure" && !message.includes("already exists")) {
        return refuse(`Could not add ${targetProject.title} to this chat's VM.`);
      }
      this.deps.setProjectAlias(sandbox.sandboxId, targetProjectId, targetProjectId);
    }
    const exit = await bridge.callUnary(
      "threads.moveWorkspace",
      { threadId, target: { type: "project", projectId: targetProjectId } },
      HANDOFF_CALL_TIMEOUT_MS,
      signal,
    );
    if (signal.aborted) return;
    this.deps.sendExit(ws, reqId, exit._tag === "Success" ? { _tag: "Success", value: this.deps.rewriteToHub(exit.value, sandbox) } : exit);
  }
}

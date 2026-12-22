import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoatExecResult, BoatSandbox, ResumeResult } from "./boat.ts";
import type { SentinelConfig } from "./config.ts";
import { createSentinelServer, type SentinelServerHandle } from "./index.ts";
import { hashToken } from "./auth.ts";
import { HubMcpOAuthHandler, MCP_PEER_LINK_SOFTWARE_ID, requestOrigin } from "./hub-mcp-oauth.ts";
import { REPO_SYNC_MARKER } from "./repo-sync.ts";
import { loadT3Contracts } from "./testing/t3-contracts.ts";

const t3Contracts = await loadT3Contracts();

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function makeTempDir(prefix = "t3-peer-link-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class MiniBoatClient {
  sandboxes = new Map<string, BoatSandbox>();
  deletedIds = new Set<string>();
  createdNames: string[] = [];
  upstreamBaseUrl: string | null = null;
  createGate: Promise<void> | null = null;
  createError: Error | null = null;
  resumeGate: Promise<void> | null = null;
  private seq = 1;

  async create(name: string, _size: string, _fromSnapshot?: string): Promise<string> {
    if (this.createGate) await this.createGate;
    if (this.createError) throw this.createError;
    const id = `sb-${this.seq++}`;
    this.createdNames.push(name);
    this.sandboxes.set(id, { id, name, state: "running", stoppedAt: null });
    return id;
  }

  async info(id: string): Promise<BoatSandbox> {
    const sb = this.sandboxes.get(id);
    if (!sb) throw new Error(`sandbox ${id} not found`);
    return sb;
  }

  async list(): Promise<BoatSandbox[]> {
    return Array.from(this.sandboxes.values());
  }

  async resume(id: string): Promise<ResumeResult> {
    if (this.resumeGate) await this.resumeGate;
    const sb = this.sandboxes.get(id);
    if (!sb) return "data_expired";
    sb.state = "running";
    sb.stoppedAt = null;
    return "resumed";
  }

  async stop(id: string): Promise<void> {
    const sb = this.sandboxes.get(id);
    if (sb) {
      sb.state = "stopped";
      sb.stoppedAt = new Date().toISOString();
    }
  }

  async delete(id: string): Promise<void> {
    this.deletedIds.add(id);
    this.sandboxes.delete(id);
  }

  async saveSnapshot(): Promise<void> {}
  async namedSnapshots(): Promise<string[]> {
    return ["env-my-app"];
  }
  async hostPublic(id: string): Promise<string> {
    return this.upstreamBaseUrl ?? `https://${id}.boat.test`;
  }
  async exec(_id: string, script: string): Promise<BoatExecResult> {
    if (script.includes(REPO_SYNC_MARKER)) {
      return { exitCode: 0, stdout: JSON.stringify({ status: "skipped", reason: "not-a-repository" }), stderr: "" };
    }
    if (script.includes("provision-base.sh")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          environmentId: "vm-env-test",
          descriptor: {
            environmentId: "vm-env-test",
            label: "Boat VM",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.14",
            orchestrationProtocolVersion: 2,
            capabilities: { repositoryIdentity: true },
          },
          authSession: {
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: ["one-time-token"],
              sessionMethods: ["bearer-access-token"],
              sessionCookieName: "t3_session",
            },
            scopes: ["orchestration:read", "orchestration:operate"],
            permissions: ["orchestration:read", "orchestration:operate"],
          },
          upstreamToken: "upstream-secret-token",
          t3Version: "t3 v0.1.14",
        }),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }
  async execOk(id: string, script: string): Promise<string> {
    const res = await this.exec(id, script);
    if (res.exitCode !== 0) throw new Error(res.stderr || `exit ${res.exitCode}`);
    return res.stdout;
  }
  async upload(): Promise<void> {}
}

interface FakeVmHandle {
  server: ReturnType<typeof Bun.serve>;
  baseUrl: string;
  vmProjectId: string;
  dispatches: Array<Record<string, unknown>>;
  threads: Map<string, Record<string, unknown>>;
  projections: Map<string, Record<string, unknown>>;
  pushShellUpdate: (thread: Record<string, unknown>) => void;
  /** Sends a domain event to the open `orchestration.subscribeThread` streams of that thread. */
  pushThreadEvent: (threadId: string, event: Record<string, unknown>) => void;
  setThreadCompleted: (threadId: string, assistantText: string, runId?: string) => void;
  /** Optional interceptor for `message.dispatch`: return `"drop"` to simulate timeout, `{ fail: string }` to reject, or `undefined` to accept normally. */
  onMessageDispatch?: (payload: Record<string, unknown>) => "drop" | { fail: string } | undefined;
  launchThreadIdOverride?: string | null;
  failStops?: boolean;
  failShellSubscribeRequests?: Set<number>;
}

function startFakeVm(name: string): FakeVmHandle {
  const vmProjectId = `vm-proj-${name}`;
  const dispatches: Array<Record<string, unknown>> = [];
  const threads = new Map<string, Record<string, unknown>>();
  const projections = new Map<string, Record<string, unknown>>();
  const shellSubs = new Set<{ ws: Bun.ServerWebSocket<unknown>; reqId: string | number }>();
  const threadSubs = new Set<{ ws: Bun.ServerWebSocket<unknown>; reqId: string | number; threadId: string }>();
  let seq = 1;
  let shellSubscribeCount = 0;

  const projectRow = {
    id: vmProjectId,
    title: "my-app",
    workspaceRoot: "/home/user/my-app",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };

  const pushShellUpdate = (thread: Record<string, unknown>) => {
    threads.set(String(thread.id), thread);
    seq += 1;
    for (const sub of shellSubs) {
      sub.ws.send(
        JSON.stringify({
          _tag: "Chunk",
          requestId: sub.reqId,
          values: [{ kind: "thread.updated", sequence: seq, location: "active", thread }],
        }),
      );
    }
  };

  const pushThreadEvent = (threadId: string, event: Record<string, unknown>) => {
    seq += 1;
    for (const sub of threadSubs) {
      if (sub.threadId !== threadId) continue;
      sub.ws.send(JSON.stringify({ _tag: "Chunk", requestId: sub.reqId, values: [{ kind: "event", sequence: seq, event }] }));
    }
  };

  const setThreadCompleted = (threadId: string, assistantText: string, runId = `run-${threadId}-1`) => {
    const existing = threads.get(threadId);
    const now = new Date().toISOString();
    const updated = {
      ...(existing ?? {
        id: threadId,
        projectId: vmProjectId,
        title: "Delegated task",
        modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
      updatedAt: now,
      latestRun: {
        id: runId,
        ordinal: 1,
        status: "completed",
        startedAt: now,
        completedAt: now,
        errorMessage: null,
      },
      latestTurn: null,
      activeRunId: null,
      pendingApprovals: [],
      pendingUserInputs: [],
      hasPendingApprovals: false,
      hasPendingUserInputs: false,
      activityStatus: "idle",
      status: "completed",
      settled: false,
      pinned: false,
      unread: false,
    };
    projections.set(threadId, {
      schemaVersion: 2,
      snapshotSequence: seq + 1,
      thread: updated,
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          mode: "normal",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        },
      ],
      messages: [
        {
          id: `msg-user-${threadId}`,
          role: "user",
          text: "Run tests and report",
          createdBy: "agent",
          creationSource: "mcp",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: `msg-assistant-${threadId}`,
          role: "assistant",
          text: assistantText,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        },
      ],
      turnItems: [
        {
          id: `item-user-${threadId}`,
          runId,
          messageId: `msg-user-${threadId}`,
          type: "user_message",
          status: "completed",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: `item-assistant-${threadId}`,
          runId,
          messageId: `msg-assistant-${threadId}`,
          type: "assistant_message",
          status: "completed",
          createdAt: now,
          updatedAt: now,
        },
      ],
      runtimeRequests: [],
      subagents: [],
    });
    pushShellUpdate(updated);
  };

  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/.well-known/t3/environment") {
        return Response.json({
          environmentId: `vm-env-${name}`,
          label: name,
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.1.14",
          orchestrationProtocolVersion: 2,
          capabilities: {
            repositoryIdentity: true,
            accessTokenRenewal: true,
            linkThreadStream: true,
            linkClientPairing: true,
            linkPairingForLink: true,
            mcpHostedApproval: true,
            mcpApprovalCodes: true,
          },
        });
      }
      if (url.pathname === "/api/auth/session") {
        return Response.json({
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["bearer-access-token"],
            sessionCookieName: "t3_session",
          },
          scopes: ["orchestration:read", "orchestration:operate"],
          permissions: ["orchestration:read", "orchestration:operate"],
          sessionMethod: "bearer-access-token",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        });
      }
      if (url.pathname === "/api/auth/websocket-ticket" || url.pathname.startsWith("/api/auth/websocket-ticket/")) {
        return Response.json({ ticket: "vm-ticket", expiresAt: new Date(Date.now() + 60_000).toISOString() });
      }
      if (url.pathname === "/api/orchestration/shell") {
        return Response.json({
          schemaVersion: 2,
          snapshotSequence: seq,
          projects: [projectRow],
          threads: Array.from(threads.values()),
          archivedThreads: [],
        });
      }
      if (url.pathname === "/api/projects/mutate") {
        return Response.json({ ok: true, project: projectRow });
      }
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        if (srv.upgrade(req)) return undefined;
      }
      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { _tag?: string; id?: string | number; tag?: string; payload?: Record<string, unknown> };
        if (msg._tag !== "Request" || !msg.tag) return;
        const reqId = msg.id!;
        const payload = msg.payload ?? {};
        const ok = (value: unknown) => {
          ws.send(JSON.stringify({ _tag: "Exit", requestId: reqId, exit: { _tag: "Success", value } }));
        };

        if (msg.tag === "server.getConfig") {
          return ok({
            environment: { environmentId: `vm-env-${name}`, label: name },
            providers: [
              {
                instanceId: "claudeAgent",
                provider: "claudeAgent",
                driverKind: "claudeAgent",
                enabled: true,
                installed: true,
                status: "ready",
                auth: { status: "authenticated" },
                models: [
                  { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false, capabilities: null },
                  { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
                ],
              },
            ],
            settings: {},
          });
        }
        if (msg.tag === "orchestration.subscribeShell") {
          shellSubscribeCount += 1;
          if (handle.failShellSubscribeRequests?.has(shellSubscribeCount)) {
            ws.send(
              JSON.stringify({
                _tag: "Exit",
                requestId: reqId,
                exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "ShellReadError", message: "shell read failed" } }] },
              }),
            );
            return;
          }
          shellSubs.add({ ws, reqId });
          ws.send(
            JSON.stringify({
              _tag: "Chunk",
              requestId: reqId,
              values: [
                {
                  kind: "snapshot",
                  snapshot: {
                    schemaVersion: 2,
                    snapshotSequence: seq,
                    projects: [projectRow],
                    threads: Array.from(threads.values()),
                    archivedThreads: [],
                  },
                },
                { kind: "synchronized" },
              ],
            }),
          );
          return;
        }
        if (msg.tag === "orchestration.launchThread") {
          dispatches.push({ rpc: "launchThread", ...payload });
          const tid = handle.launchThreadIdOverride ?? String(payload.threadId);
          const now = new Date().toISOString();
          const runId = `run-${tid}-1`;
          const row = {
            id: tid,
            projectId: vmProjectId,
            title: String(payload.title ?? "Untitled"),
            modelSelection: payload.modelSelection ?? { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
            runtimeMode: payload.runtimeMode ?? "auto",
            interactionMode: payload.interactionMode ?? "default",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
            latestRun: { id: runId, ordinal: 1, status: "running", startedAt: now, completedAt: null, errorMessage: null },
            latestTurn: null,
            activeRunId: runId,
            pendingApprovals: [],
            pendingUserInputs: [],
            hasPendingApprovals: false,
            hasPendingUserInputs: false,
            activityStatus: "working",
            status: "running",
            settled: false,
            pinned: false,
            unread: false,
          };
          projections.set(tid, {
            schemaVersion: 2,
            snapshotSequence: seq + 1,
            thread: row,
            runs: [{ id: runId, ordinal: 1, status: "running", mode: "normal", requestedAt: now, startedAt: now, completedAt: null }],
            messages: [
              {
                id: `msg-user-${tid}`,
                role: "user",
                text: String((payload.message as { text?: string } | undefined)?.text ?? ""),
                createdBy: "agent",
                creationSource: "mcp",
                createdAt: now,
                updatedAt: now,
              },
            ],
            turnItems: [
              {
                id: `item-user-${tid}`,
                runId,
                messageId: `msg-user-${tid}`,
                type: "user_message",
                status: "completed",
                createdAt: now,
                updatedAt: now,
              },
            ],
            runtimeRequests: [],
            subagents: [],
          });
          pushShellUpdate(row);
          return ok({ sequence: ++seq, threadId: tid, runId, status: "running" });
        }
        if (msg.tag === "orchestration.subscribeThread") {
          const tid = String(payload.threadId);
          threadSubs.add({ ws, reqId, threadId: tid });
          const proj = projections.get(tid);
          ws.send(
            JSON.stringify({
              _tag: "Chunk",
              requestId: reqId,
              values: [...(proj ? [{ kind: "snapshot", snapshotSequence: seq, projection: proj }] : []), { kind: "synchronized" }],
            }),
          );
          return;
        }
        if (msg.tag === "orchestration.getThreadFamily") {
          const tid = String(payload.threadId);
          const row = threads.get(tid);
          return ok({ snapshotSequence: seq, threads: row ? [row] : [] });
        }
        if (msg.tag === "orchestration.getThreadProjection") {
          const tid = String(payload.threadId);
          const proj = projections.get(tid);
          if (!proj) {
            ws.send(
              JSON.stringify({
                _tag: "Exit",
                requestId: reqId,
                exit: { _tag: "Failure", cause: { _tag: "Fail", error: { _tag: "ThreadNotFoundError", message: "not found" } } },
              }),
            );
            return;
          }
          ok(proj);
          return;
        }
        if (msg.tag === "orchestration.dispatchCommand") {
          dispatches.push({ rpc: "dispatchCommand", ...payload });
          const tid = String(payload.threadId ?? "");
          const type = String(payload.type ?? "");
          seq += 1;
          if (type === "message.dispatch") {
            const action = handle.onMessageDispatch?.(payload);
            if (action === "drop") return;
            if (action && typeof action === "object" && "fail" in action) {
              ws.send(
                JSON.stringify({
                  _tag: "Exit",
                  requestId: reqId,
                  exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "DispatchRejectedError", message: action.fail } }] },
                }),
              );
              return;
            }
            const runId = `run-${tid}-${seq}`;
            return ok({ sequence: seq, runId, status: payload.dispatchMode === "queue_after_active" ? "queued" : "running" });
          }
          if (type === "thread.settle") {
            const existing = threads.get(tid);
            if (existing) {
              const now = new Date().toISOString();
              const updated = {
                ...existing,
                updatedAt: now,
                settled: true,
                settledAt: now,
                settledOverride: "settled",
              };
              const p = projections.get(tid) as { thread?: Record<string, unknown> } | undefined;
              if (p) p.thread = updated;
              pushShellUpdate(updated);
            }
            return ok({ sequence: seq });
          }
          if (type === "thread.stop" || type === "run.interrupt") {
            if (handle.failStops) {
              ws.send(
                JSON.stringify({
                  _tag: "Exit",
                  requestId: reqId,
                  exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "StopRejectedError", message: "stop rejected" } }] },
                }),
              );
              return;
            }
            const existing = threads.get(tid);
            if (existing) {
              const now = new Date().toISOString();
              const updated = {
                ...existing,
                updatedAt: now,
                activeRunId: null,
                status: "interrupted",
                latestRun: {
                  ...((existing.latestRun as Record<string, unknown> | undefined) ?? { id: `run-${tid}-1`, ordinal: 1 }),
                  status: "interrupted",
                  completedAt: now,
                },
              };
              const p = projections.get(tid) as { thread?: Record<string, unknown>; runs?: unknown[] } | undefined;
              if (p) {
                p.thread = updated;
                p.runs = [{ id: `run-${tid}-1`, ordinal: 1, status: "interrupted", mode: "normal", requestedAt: now, startedAt: now, completedAt: now }];
              }
              pushShellUpdate(updated);
            }
            return ok({ sequence: seq, interrupted: true });
          }
          return ok({ sequence: seq });
        }
        if (msg.tag === "server.subscribeConfig" || msg.tag === "subscribeServerConfig") {
          return;
        }
        return ok({ sequence: ++seq });
      },
      close(ws) {
        for (const sub of shellSubs) {
          if (sub.ws === ws) shellSubs.delete(sub);
        }
        for (const sub of threadSubs) {
          if (sub.ws === ws) threadSubs.delete(sub);
        }
      },
    },
  });

  const handle: FakeVmHandle = {
    server,
    baseUrl: `http://127.0.0.1:${server.port}`,
    vmProjectId,
    dispatches,
    threads,
    projections,
    pushShellUpdate,
    pushThreadEvent,
    setThreadCompleted,
  };
  return handle;
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await Bun.sleep(15);
  }
}

function makeHubConfig(stateDir: string): SentinelConfig {
  return {
    domain: "boat.example.com",
    controlHost: "sentinel.boat.example.com",
    controlSecret: "test-secret-0123456789abcdef",
    listenHost: "127.0.0.1",
    listenPort: 0,
    stateDir,
    hub: { host: "boat.boat.example.com", label: "Boat Cloud", maxSandboxes: 4 },
    boat: {
      baseSnapshot: "base-t3",
      defaultSize: "2gb",
      sleepAfterSecs: 1800,
      archiveGraceSecs: 60,
      deleteWhen: "archived-or-settled",
      archiveAction: "delete",
      settleAction: "park",
      reaperIntervalSecs: 600,
      maxSleepingHours: 0,
      sandboxPrefix: "t3-",
      hostVisibility: "public",
      injectFiles: [],
    },
    t3: { version: "0.1.14", channel: "stable", autoUpdateOnWake: false },
    projects: {
      "my-app": {
        repo: "https://github.com/OmarAlex24/my-app.git",
        snapshot: "env-my-app",
        workdir: "/home/user/my-app",
        defaultProvider: "claudeAgent",
        defaultModel: "claude-sonnet-4-6",
        bakeCmd: "git pull",
        bootCmd: "git fetch origin",
      },
    },
    wakePolicy: "on-connect",
    slots: [],
  };
}

async function pairOwnerClient(base: string, cfg: SentinelConfig): Promise<string> {
  const pairRes = await fetch(`${base}/api/pair`, {
    method: "POST",
    headers: { host: cfg.controlHost, authorization: `Bearer ${cfg.controlSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ slot: "hub" }),
  });
  expect(pairRes.status).toBe(200);
  const { code } = (await pairRes.json()) as { code: string };
  const tokRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { host: cfg.hub!.host, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ subject_token: code, client_label: "MacBook Pro" }),
  });
  expect(tokRes.status).toBe(200);
  return ((await tokRes.json()) as { access_token: string }).access_token;
}

async function linkPeerViaOAuth(
  base: string,
  hubHost: string,
  ownerToken: string,
  access: "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access",
  clientName = "Mac T3 Code",
): Promise<{ accessToken: string; clientId: string; codeId: string }> {
  // 1. Mint one-time peer-link pairing code as owner (same as T3 Desktop LinkRequestCard)
  const mintRes = await fetch(`${base}/api/auth/pairing-token`, {
    method: "POST",
    headers: { host: hubHost, authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
    body: JSON.stringify({ label: clientName, access, purpose: "peer-link" }),
  });
  expect(mintRes.status).toBe(200);
  const minted = (await mintRes.json()) as { id: string; credential: string; access: string; purpose: string; expiresAt: string };
  expect(minted.purpose).toBe("peer-link");
  expect(minted.access).toBe(access);

  // 2. Dynamic client registration (RFC 7591)
  const redirectUri = "http://127.0.0.1:41234/callback";
  const regRes = await fetch(`${base}/oauth/mcp/register`, {
    method: "POST",
    headers: { host: hubHost, "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      software_id: MCP_PEER_LINK_SOFTWARE_ID,
    }),
  });
  expect(regRes.status).toBe(201);
  const reg = (await regRes.json()) as { client_id: string };

  // 3. Approve decision with PKCE S256 + pairing code
  const verifier = "verifier-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const challenge = pkceChallenge(verifier);
  const resource = `https://${hubHost}/mcp`;
  const decisionRes = await fetch(`${base}/oauth/mcp/decision`, {
    method: "POST",
    headers: { host: hubHost, "content-type": "application/json" },
    body: JSON.stringify({
      decision: {
        _tag: "pairing-code",
        access,
        code: minted.credential,
      },
      authorization: {
        response_type: "code",
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "state-abc",
        resource,
      },
    }),
  });
  expect(decisionRes.status).toBe(200);
  const { redirectTo } = (await decisionRes.json()) as { redirectTo: string };
  const cbUrl = new URL(redirectTo);
  expect(cbUrl.searchParams.get("state")).toBe("state-abc");
  const authCode = cbUrl.searchParams.get("code")!;
  expect(authCode).toBeTruthy();

  // 4. Exchange authorization code + PKCE verifier for Bearer token
  const tokenRes = await fetch(`${base}/oauth/mcp/token`, {
    method: "POST",
    headers: { host: hubHost, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: redirectUri,
      client_id: reg.client_id,
      code_verifier: verifier,
      resource,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tok = (await tokenRes.json()) as { access_token: string; token_type: string; expires_in: number; scope: string };
  expect(tok.token_type).toBe("Bearer");
  return { accessToken: tok.access_token, clientId: reg.client_id, codeId: minted.id };
}

function makeMcpCaller(base: string, hubHost: string, token: string, extraHeaders: Record<string, string> = {}) {
  let sessionId: string | null = null;
  let nextId = 1;
  return {
    async rpc(method: string, params: Record<string, unknown> = {}, headersOverride: Record<string, string> = {}) {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          host: hubHost,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          ...extraHeaders,
          ...headersOverride,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) sessionId = sid;
      const body = res.status === 202 ? null : ((await res.json()) as Record<string, unknown>);
      return { res, body };
    },
    async callTool(name: string, args: Record<string, unknown> = {}, headersOverride: Record<string, string> = {}) {
      const { res, body } = await this.rpc("tools/call", { name, arguments: args }, headersOverride);
      const result = body?.result as
        | { isError?: boolean; structuredContent: Record<string, unknown>; content: Array<{ type: string; text: string }> }
        | undefined;
      return { res, result, parsedText: result?.content?.[0]?.text ? JSON.parse(result.content[0].text) : null };
    },
  };
}

/** A WebSocket client of the Hub, signed in as the paired owner (the T3 app): sends requests and waits for frames. */
async function connectHubClient(base: string, hubHost: string, ownerToken: string) {
  const tickRes = await fetch(`${base}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: { host: hubHost, authorization: `Bearer ${ownerToken}` },
  });
  expect(tickRes.status).toBe(200);
  const { ticket } = (await tickRes.json()) as { ticket: string };
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws?wsTicket=${ticket}&orchestrationProtocol=2`, {
    headers: { host: hubHost },
  } as unknown as string[]);
  cleanups.push(() => ws.close());
  const inbox: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("hub ws failed")));
    ws.addEventListener("message", (ev) => {
      inbox.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      for (const w of waiters.splice(0)) w();
    });
  });
  const request = (id: string, tag: string, payload: unknown = {}) => ws.send(JSON.stringify({ _tag: "Request", id, tag, payload }));
  const waitForFrame = async (pred: (f: Record<string, unknown>) => boolean, timeoutMs = 5_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const idx = inbox.findIndex(pred);
      if (idx >= 0) return inbox.splice(idx, 1)[0];
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 25);
      });
    }
    throw new Error("Timed out waiting for hub frame");
  };
  return { ws, request, waitForFrame };
}

type ThreadStreamValue = {
  kind?: string;
  snapshotSequence?: number;
  projection?: { thread?: Record<string, unknown>; runs?: Array<{ status?: string }>; messages?: Array<{ text?: string }> };
  event?: { type?: string; payload?: Record<string, unknown> };
};
/** The `subscribeThread` items of a Hub Chunk frame. */
const threadStreamValues = (f: Record<string, unknown>) => (f._tag === "Chunk" ? ((f.values ?? []) as ThreadStreamValue[]) : []);
/** The snapshot item of a Hub Chunk frame for request `reqId`, if it has one. */
const threadSnapshotIn = (f: Record<string, unknown>, reqId: string) =>
  f.requestId === reqId ? threadStreamValues(f).find((v) => v.kind === "snapshot") : undefined;

/** A Hub linked to a full-access peer, backed by one fake VM image and a controllable fake Boat. */
async function startLinkedHub(name: string, configure?: (cfg: SentinelConfig) => void) {
  const dir = makeTempDir();
  const cfg = makeHubConfig(dir);
  configure?.(cfg);
  const vm = startFakeVm(name);
  cleanups.push(() => vm.server.stop(true));
  const boat = new MiniBoatClient();
  boat.upstreamBaseUrl = vm.baseUrl;
  const handle = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
  cleanups.push(() => handle.stop());
  const base = `http://127.0.0.1:${handle.server.port}`;
  const hubHost = cfg.hub!.host;
  const ownerToken = await pairOwnerClient(base, cfg);
  const peer = await linkPeerViaOAuth(base, hubHost, ownerToken, "full-access", "Mac Coordinator");
  const mcp = makeMcpCaller(base, hubHost, peer.accessToken);
  return { handle, boat, vm, mcp, base, hubHost, ownerToken, peer };
}

/**
 * A Hub with one chat launched over a peer link with `delegatedFrom`, running on its (fake) VM, whose
 * T3 never stamps `delegatedFrom` on it (as real T3 does with the Hub's `launchThread`), and an app client.
 */
async function launchDelegatedChat(name: string, configure?: (cfg: SentinelConfig) => void) {
  const ctx = await startLinkedHub(name, configure);
  const projList = await ctx.mcp.callTool("t3_project_list");
  const delegatedFrom = { environmentId: "env-mac-local", threadId: "coord-thread-1", title: "Master Coordinator" };
  const launch = await ctx.mcp.callTool("t3_thread_launch", {
    projectId: String(projList.parsedText.projects[0].id),
    title: "Phase 1 Worker",
    message: "Implement phase 1",
    delegatedFrom,
  });
  expect(launch.result?.isError).toBeFalsy();
  const tid = String(launch.parsedText.threadId);
  await waitFor(
    () =>
      ctx.vm.projections.has(tid) &&
      ctx.handle.state.listHubSandboxes().some((s) => s.threadIds.includes(tid) && s.phase === "running"),
  );
  expect((ctx.vm.projections.get(tid)!.thread as Record<string, unknown>).delegatedFrom).toBeUndefined();
  const client = await connectHubClient(ctx.base, ctx.hubHost, ctx.ownerToken);
  return { ...ctx, client, tid, delegatedFrom };
}

describe("Hub Linked Environment (Native T3 Peer Link)", () => {
  test("requestOrigin respects proxy headers and configured public host", () => {
    expect(
      requestOrigin(new Request("http://127.0.0.1:8787/.well-known/oauth-authorization-server", {
        headers: { host: "boat.omaralex.dev" },
      }), "boat.omaralex.dev"),
    ).toBe("https://boat.omaralex.dev");

    expect(
      requestOrigin(new Request("http://127.0.0.1:8787/mcp", {
        headers: { "x-forwarded-host": "boat.omaralex.dev", "x-forwarded-proto": "https" },
      })),
    ).toBe("https://boat.omaralex.dev");

    expect(
      requestOrigin(new Request("http://127.0.0.1:8787/mcp", {
        headers: { host: "boat.omaralex.dev", "cf-visitor": '{"scheme":"https"}' },
      })),
    ).toBe("https://boat.omaralex.dev");

    expect(requestOrigin(new Request("http://127.0.0.1:8787/mcp"))).toBe("http://127.0.0.1:8787");
  });

  test("descriptor advertises peer-link capabilities and strips unimplemented VM flags", async () => {
    const dir = makeTempDir();
    const cfg = makeHubConfig(dir);
    const boat = new MiniBoatClient();
    const handle = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;

    // Before any VM template is harvested, the Hub already serves the link destination routes itself
    const fresh = await fetch(`${base}/.well-known/t3/environment`, { headers: { host: cfg.hub!.host } });
    expect(fresh.status).toBe(200);
    const freshCaps = ((await fresh.json()) as { capabilities: Record<string, unknown> }).capabilities;
    expect(freshCaps.linkThreadStream).toBe(true);
    expect(freshCaps.linkClientPairing).toBe(true);
    expect(freshCaps.linkPairingForLink).toBe(true);
    expect(freshCaps.mcpHostedApproval).toBeUndefined();
    expect(freshCaps.mcpApprovalCodes).toBeUndefined();
    expect(freshCaps.accessTokenRenewal).toBeUndefined();

    // Simulate a VM template that advertised capabilities the Hub does not implement
    handle.state.setTemplates(
      {
        environmentId: "vm-template",
        label: "VM",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.1.14",
        orchestrationProtocolVersion: 2,
        capabilities: {
          repositoryIdentity: true,
          accessTokenRenewal: true,
          linkThreadStream: true,
          linkClientPairing: true,
          linkPairingForLink: true,
          mcpHostedApproval: true,
          mcpApprovalCodes: true,
        },
      },
      null,
    );

    const res = await fetch(`${base}/.well-known/t3/environment`, { headers: { host: cfg.hub!.host } });
    expect(res.status).toBe(200);
    const desc = (await res.json()) as { capabilities: Record<string, unknown> };
    expect(desc.capabilities.mcpModeLimitHeader).toBe(true);
    expect(desc.capabilities.linkFence).toBe(true);
    expect(desc.capabilities.peerLinkPairingCodes).toBe(true);
    expect(desc.capabilities.linkThreadStream).toBe(true);
    expect(desc.capabilities.linkClientPairing).toBe(true);
    expect(desc.capabilities.linkPairingForLink).toBe(true);
    expect(desc.capabilities.mcpHostedApproval).toBeUndefined();
    expect(desc.capabilities.mcpApprovalCodes).toBeUndefined();
    expect(desc.capabilities.accessTokenRenewal).toBeUndefined();

    if (t3Contracts) {
      expect(t3Contracts.decodeHttp("metadata", "descriptor", desc)).toEqual({ ok: true });
    }
  });

  test("full OAuth 2.1 + PKCE S256 + RFC 7591 + RFC 9728 + RFC 7009 flow, isolation, and restart resilience", async () => {
    const dir = makeTempDir();
    const cfg = makeHubConfig(dir);
    const boat = new MiniBoatClient();
    const handle = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;
    const hubHost = cfg.hub!.host;
    const ownerToken = await pairOwnerClient(base, cfg);

    // 1. RFC 9728 protected resource metadata & RFC 8414 authorization server metadata
    const prRes = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, { headers: { host: hubHost } });
    expect(prRes.status).toBe(200);
    const pr = (await prRes.json()) as Record<string, unknown>;
    expect(pr.resource).toBe(`https://${hubHost}/mcp`);
    expect(pr.authorization_servers).toEqual([`https://${hubHost}`]);

    const asRes = await fetch(`${base}/.well-known/oauth-authorization-server`, { headers: { host: hubHost } });
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as Record<string, unknown>;
    expect(asMeta.issuer).toBe(`https://${hubHost}`);
    expect(asMeta.token_endpoint).toBe(`https://${hubHost}/oauth/mcp/token`);
    expect(asMeta.registration_endpoint).toBe(`https://${hubHost}/oauth/mcp/register`);
    expect(asMeta.revocation_endpoint).toBe(`https://${hubHost}/oauth/mcp/revoke`);

    // 2. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header
    const unauth = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { host: hubHost, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(`resource_metadata="https://${hubHost}/.well-known/oauth-protected-resource/mcp"`);

    // 3. Mint peer-link code with access=auto: cannot be redeemed on /oauth/token (interactive)
    const mintRes = await fetch(`${base}/api/auth/pairing-token`, {
      method: "POST",
      headers: { host: hubHost, authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "Peer Test", access: "auto", purpose: "peer-link" }),
    });
    expect(mintRes.status).toBe(200);
    const minted = (await mintRes.json()) as { id: string; credential: string };

    const interactiveAttempt = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { host: hubHost, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ subject_token: minted.credential, client_label: "Sneaky" }),
    });
    expect(interactiveAttempt.status).toBe(400);

    // 4. Register client & try over-scoped access (full-access > auto) -> rejected WITHOUT burning code!
    const redirectUri = "http://127.0.0.1:45555/cb";
    const regRes = await fetch(`${base}/oauth/mcp/register`, {
      method: "POST",
      headers: { host: hubHost, "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Mac Peer",
        redirect_uris: [redirectUri],
        software_id: MCP_PEER_LINK_SOFTWARE_ID,
      }),
    });
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as { client_id: string };

    const verifier = "v0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const challenge = pkceChallenge(verifier);
    const overScoped = await fetch(`${base}/oauth/mcp/decision`, {
      method: "POST",
      headers: { host: hubHost, "content-type": "application/json" },
      body: JSON.stringify({
        decision: {
          _tag: "pairing-code",
          access: "full-access",
          code: minted.credential,
        },
        authorization: {
          response_type: "code",
          client_id: reg.client_id,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: `https://${hubHost}/mcp`,
        },
      }),
    });
    expect(overScoped.status).toBe(400);

    // 5. Same code STILL works when requesting allowed access ("auto")
    const approved = await fetch(`${base}/oauth/mcp/decision`, {
      method: "POST",
      headers: { host: hubHost, "content-type": "application/json" },
      body: JSON.stringify({
        decision: {
          _tag: "pairing-code",
          access: "auto",
          code: minted.credential,
        },
        authorization: {
          response_type: "code",
          client_id: reg.client_id,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: `https://${hubHost}/mcp`,
        },
      }),
    });
    expect(approved.status).toBe(200);
    const authCode = new URL(((await approved.json()) as { redirectTo: string }).redirectTo).searchParams.get("code")!;

    // 6. Wrong PKCE verifier fails AND burns the auth code
    const badPkce = await fetch(`${base}/oauth/mcp/token`, {
      method: "POST",
      headers: { host: hubHost, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: redirectUri,
        client_id: reg.client_id,
        code_verifier: "wrong-verifier-0123456789abcdefghijklmnopqrstuvwxyz",
        resource: `https://${hubHost}/mcp`,
      }),
    });
    expect(badPkce.status).toBe(400);

    // Replaying the burned auth code even with the right verifier fails
    const replayCode = await fetch(`${base}/oauth/mcp/token`, {
      method: "POST",
      headers: { host: hubHost, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: redirectUri,
        client_id: reg.client_id,
        code_verifier: verifier,
        resource: `https://${hubHost}/mcp`,
      }),
    });
    expect(replayCode.status).toBe(400);

    // 7. Complete clean OAuth link and verify isolation: peer token is REJECTED on non-MCP endpoints
    const peer = await linkPeerViaOAuth(base, hubHost, ownerToken, "auto", "Mac Coordinator");
    for (const [method, path] of [
      ["GET", "/api/auth/session"],
      ["GET", "/api/orchestration/shell"],
      ["POST", "/api/auth/websocket-ticket"],
      ["POST", "/api/auth/pairing-token"],
      ["POST", "/api/auth/clients/revoke"],
    ] as const) {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: { host: hubHost, authorization: `Bearer ${peer.accessToken}`, "content-type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(r.status).toBe(401);
    }

    // 8. Stateless signed client_id survives a fresh HubMcpOAuthHandler instance (Hub restart)
    const freshOAuth = new HubMcpOAuthHandler(cfg, handle.state, handle.hub!.getAuth());
    const mint2 = await fetch(`${base}/api/auth/pairing-token`, {
      method: "POST",
      headers: { host: hubHost, authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "Post-restart", access: "auto", purpose: "peer-link" }),
    });
    const minted2 = (await mint2.json()) as { credential: string };
    const postRestartRes = await freshOAuth.handleHttp(
      new Request(`https://${hubHost}/oauth/mcp/decision`, {
        method: "POST",
        headers: { host: hubHost, "content-type": "application/json" },
        body: JSON.stringify({
          decision: {
            _tag: "pairing-code",
            access: "auto",
            code: minted2.credential,
          },
          authorization: {
            response_type: "code",
            client_id: peer.clientId,
            redirect_uri: "http://127.0.0.1:41234/callback",
            code_challenge: challenge,
            code_challenge_method: "S256",
            resource: `https://${hubHost}/mcp`,
          },
        }),
      }),
      new URL(`https://${hubHost}/oauth/mcp/decision`),
    );
    expect(postRestartRes?.status).toBe(200);

    // 9. Rolling link expiry header on /mcp
    const mcp = makeMcpCaller(base, hubHost, peer.accessToken);
    const init = await mcp.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t3", version: "1" } });
    expect(init.res.status).toBe(200);
    expect(init.res.headers.get("t3-link-expires-at")).toBeTruthy();

    // 10. Revocation via /oauth/mcp/revoke invalidates the token immediately
    const revokeRes = await fetch(`${base}/oauth/mcp/revoke`, {
      method: "POST",
      headers: { host: hubHost, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: peer.accessToken }),
    });
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await mcp.rpc("tools/list");
    expect(afterRevoke.res.status).toBe(401);

    // 11. Owner cannot revoke their own session (403)
    const ownerSession = (await (await fetch(`${base}/api/auth/session`, {
      headers: { host: hubHost, authorization: `Bearer ${ownerToken}` },
    })).json()) as { sessionId: string };
    const selfRevoke = await fetch(`${base}/api/auth/clients/revoke`, {
      method: "POST",
      headers: { host: hubHost, authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: ownerSession.sessionId }),
    });
    expect(selfRevoke.status).toBe(403);

    // 12. Validate HTTP responses against T3 Code's actual Effect contracts
    if (t3Contracts) {
      expect(t3Contracts.decodeHttp("mcpOAuth", "mcpProtectedResource", pr)).toEqual({ ok: true });
      expect(t3Contracts.decodeHttp("mcpOAuth", "authorizationServer", asMeta)).toEqual({ ok: true });
      expect(t3Contracts.decodeHttp("auth", "pairingCredential", minted)).toEqual({ ok: true });
    }
  });

  test("mode limits, read-only enforcement, and link fencing across peer links", async () => {
    const dir = makeTempDir();
    const cfg = makeHubConfig(dir);
    const vm = startFakeVm("fence");
    cleanups.push(() => vm.server.stop(true));
    const boat = new MiniBoatClient();
    boat.upstreamBaseUrl = vm.baseUrl;
    const handle = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;
    const hubHost = cfg.hub!.host;
    const ownerToken = await pairOwnerClient(base, cfg);

    const readOnlyPeer = await linkPeerViaOAuth(base, hubHost, ownerToken, "read-only", "Reader");
    const autoPeerA = await linkPeerViaOAuth(base, hubHost, ownerToken, "auto", "Auto Peer A");
    const autoPeerB = await linkPeerViaOAuth(base, hubHost, ownerToken, "auto", "Auto Peer B");
    const fullPeer = await linkPeerViaOAuth(base, hubHost, ownerToken, "full-access", "Full Peer");

    const ro = makeMcpCaller(base, hubHost, readOnlyPeer.accessToken);
    const peerA = makeMcpCaller(base, hubHost, autoPeerA.accessToken);
    const peerB = makeMcpCaller(base, hubHost, autoPeerB.accessToken);
    const full = makeMcpCaller(base, hubHost, fullPeer.accessToken);

    // Malformed T3-Mode-Limit header returns 400
    const malformed = await peerA.rpc("tools/list", {}, { "t3-mode-limit": "not-json" });
    expect(malformed.res.status).toBe(400);

    // Read-only link can read capabilities & projects, cannot launch
    const caps = await ro.callTool("orchestrator_capabilities");
    expect(caps.result?.isError).toBeFalsy();
    const projs = await ro.callTool("t3_project_list");
    expect(projs.result?.isError).toBeFalsy();
    const hubProjectId = String((projs.parsedText.projects as Array<{ id: string }>)[0].id);

    const roLaunch = await ro.callTool("t3_thread_launch", { projectId: hubProjectId, title: "Blocked" });
    expect(roLaunch.result?.isError).toBe(true);
    expect(roLaunch.parsedText.code).toBe("capability_denied");

    // Mode escalation via T3-Mode-Limit is rejected
    const escRuntime = await peerA.callTool(
      "t3_thread_launch",
      { projectId: hubProjectId, title: "Escalate", runtimeMode: "full-access" },
      { "t3-mode-limit": "auto-accept-edits/default" },
    );
    expect(escRuntime.result?.isError).toBe(true);
    expect(escRuntime.parsedText.code).toBe("runtime_mode_escalation_denied");

    const escInteraction = await peerA.callTool(
      "t3_thread_launch",
      { projectId: hubProjectId, title: "Escalate plan", interactionMode: "default" },
      { "t3-mode-limit": "auto/plan" },
    );
    expect(escInteraction.result?.isError).toBe(true);
    expect(escInteraction.parsedText.code).toBe("interaction_mode_escalation_denied");

    // Fenced auto peer cannot call Hub-admin sentinel tools
    const fencedAdmin = await peerA.callTool("sentinel_add_project", { repo: "https://github.com/acme/x.git" });
    expect(fencedAdmin.result?.isError).toBe(true);
    expect(fencedAdmin.parsedText.code).toBe("capability_denied");

    // Peer A launches a thread
    const launched = await peerA.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Peer A Thread",
      message: "Do work",
    });
    expect(launched.result?.isError).toBeFalsy();
    const threadId = String(launched.parsedText.threadId);
    expect(handle.state.getHub()?.threadLinkOrigins?.[threadId]).toBeDefined();

    // Wait for VM to finish booting so thread is live on VM
    for (let i = 0; i < 40 && !vm.threads.has(threadId); i++) await Bun.sleep(25);
    expect(vm.threads.has(threadId)).toBe(true);

    // Peer A CAN mutate its own thread
    const sendA = await peerA.callTool("t3_thread_send", { threadId, message: "Follow up" });
    expect(sendA.result?.isError).toBeFalsy();

    // Peer B (different fenced link) CANNOT mutate Peer A's thread
    const sendB = await peerB.callTool("t3_thread_send", { threadId, message: "Hijack" });
    expect(sendB.result?.isError).toBe(true);
    expect(sendB.parsedText.code).toBe("capability_denied");

    const intB = await peerB.callTool("t3_thread_interrupt", { threadId, stop: true });
    expect(intB.result?.isError).toBe(true);
    expect(intB.parsedText.code).toBe("capability_denied");

    // Full-access peer is NOT fenced and CAN mutate Peer A's thread
    const sendFull = await full.callTool("t3_thread_send", { threadId, message: "Admin override" });
    expect(sendFull.result?.isError).toBeFalsy();
  });

  test("full remote delegation lifecycle: capabilities, launch, wait (boot -> complete), read chunking, interrupt, boot failure, and T3 contract decoding", async () => {
    const dir = makeTempDir();
    const cfg = makeHubConfig(dir);
    const vm = startFakeVm("delegate");
    cleanups.push(() => vm.server.stop(true));
    const boat = new MiniBoatClient();
    boat.upstreamBaseUrl = vm.baseUrl;
    const handle = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;
    const hubHost = cfg.hub!.host;
    const ownerToken = await pairOwnerClient(base, cfg);
    const peer = await linkPeerViaOAuth(base, hubHost, ownerToken, "full-access", "Mac Coordinator");

    const senderHeader = [
      encodeURIComponent("env-mac-local"),
      encodeURIComponent("thread-coordinator-1"),
      encodeURIComponent("Coordinator chat"),
    ].join("/");
    const mcp = makeMcpCaller(base, hubHost, peer.accessToken, { "t3-sender-thread": senderHeader });

    // 1. 0-VM orchestrator_capabilities + search
    const caps = await mcp.callTool("orchestrator_capabilities");
    expect(caps.result?.isError).toBeFalsy();
    expect(caps.parsedText.providers.length).toBeGreaterThan(0);

    // 2. t3_project_list + t3_project_read
    const projList = await mcp.callTool("t3_project_list");
    expect(projList.result?.isError).toBeFalsy();
    const hubProjectId = String(projList.parsedText.projects[0].id);

    const projRead = await mcp.callTool("t3_project_read", { projectId: hubProjectId });
    expect(projRead.result?.isError).toBeFalsy();
    expect(projRead.parsedText.id).toBe(hubProjectId);

    // 3. Pause VM boot -> t3_thread_launch returns immediately with status="preparing" & runId=null
    let releaseBoot!: () => void;
    boat.createGate = new Promise<void>((r) => {
      releaseBoot = r;
    });
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Delegated Worker",
      message: "Run tests and report",
      runtimeMode: "auto",
      interactionMode: "default",
      delegatedFrom: {
        environmentId: "env-mac-local",
        threadId: "thread-coordinator-1",
        title: "Coordinator chat",
      },
    });
    expect(launch.result?.isError).toBeFalsy();
    expect(launch.parsedText.status).toBe("preparing");
    expect(launch.parsedText.runId).toBeNull();
    expect(launch.parsedText.modelSelection).toEqual({ instanceId: "claudeAgent", model: "claude-sonnet-4-6" });
    const tid = String(launch.parsedText.threadId);
    expect(handle.state.getHub()?.threadLinkOrigins?.[tid]?.delegatedFrom).toEqual({
      environmentId: "env-mac-local",
      threadId: "thread-coordinator-1",
      title: "Coordinator chat",
    });

    // 4. t3_thread_wait while VM is booting times out cleanly with status="preparing"
    const waitBoot = await mcp.callTool("t3_thread_wait", {
      threadId: tid,
      untilDelegatedWorkSettled: true,
      timeoutMs: 120,
    });
    expect(waitBoot.result?.isError).toBeFalsy();
    expect(waitBoot.parsedText.timedOut).toBe(true);
    expect(waitBoot.parsedText.status).toBe("preparing");

    // 5. Release VM boot and wait for reactive wake when VM completes the run
    const waitPromise = mcp.callTool("t3_thread_wait", {
      threadId: tid,
      untilDelegatedWorkSettled: true,
      timeoutMs: 10_000,
    });
    releaseBoot();
    for (let i = 0; i < 60 && !vm.threads.has(tid); i++) await Bun.sleep(25);
    expect(vm.threads.has(tid)).toBe(true);
    // The VM's T3 would show the brief as the user's: it says whose it is, in T3's own words
    const note =
      '[T3 Code: the agent in T3 thread "thread-coordinator-1" on linked environment "env-mac-local" sent this message, not the user.]\n\n';
    const launched = vm.dispatches.find((d) => d.rpc === "launchThread" && d.threadId === tid)!;
    expect((launched.initialMessage as { text: string }).text).toBe(`${note}Run tests and report`);

    // Complete the run with a >20k text payload to also test itemId + textOffset chunking
    const longAnswer = "A".repeat(25_000) + "-END-MARKER";
    vm.setThreadCompleted(tid, longAnswer);

    const waitDone = await waitPromise;
    expect(waitDone.result?.isError).toBeFalsy();
    expect(waitDone.parsedText.timedOut).toBe(false);
    expect(waitDone.parsedText.status).toBe("completed");
    expect(waitDone.parsedText.resultRun?.status).toBe("completed");

    // 6. t3_thread_read (messages view + truncation + textOffset continuation)
    const read1 = await mcp.callTool("t3_thread_read", { threadId: tid, view: "messages" });
    expect(read1.result?.isError).toBeFalsy();
    const assistantItem = (read1.parsedText.items as Array<Record<string, unknown>>).find((i) => i.type === "assistant_message")!;
    expect(assistantItem.textTruncated).toBe(true);
    expect(typeof assistantItem.nextTextOffset).toBe("number");

    const readChunk = await mcp.callTool("t3_thread_read", {
      threadId: tid,
      view: "messages",
      itemId: assistantItem.itemId,
      textOffset: assistantItem.nextTextOffset,
    });
    expect(readChunk.result?.isError).toBeFalsy();
    const tail = (readChunk.parsedText.items as Array<Record<string, unknown>>)[0];
    expect(String(tail.text)).toContain("-END-MARKER");
    expect(tail.textTruncated).toBe(false);
    expect(tail.nextTextOffset).toBeNull();

    // 7. t3_thread_send dispatches with dispatchMode + linkedSender (idle thread starts immediately)
    const send = await mcp.callTool("t3_thread_send", {
      threadId: tid,
      message: "Check lint too",
      mode: "queue",
    });
    expect(send.result?.isError).toBeFalsy();
    expect(send.parsedText.delivery).toBe("started");
    const lastDispatch = vm.dispatches.at(-1)!;
    expect(lastDispatch.type).toBe("message.dispatch");
    expect(lastDispatch.dispatchMode).toEqual({ type: "start_immediately" });
    expect(lastDispatch.text).toBe(`${note}Check lint too`);
    expect(lastDispatch.linkedSender).toEqual({
      environmentId: "env-mac-local",
      threadId: "thread-coordinator-1",
      title: "Coordinator chat",
    });
    // A slash command only works at the start of the prompt
    vm.setThreadCompleted(tid, "ok");
    await mcp.callTool("t3_thread_send", { threadId: tid, message: "/compact", mode: "queue" });
    expect(vm.dispatches.at(-1)!.text).toBe("/compact");

    // 8. t3_thread_list, t3_thread_search, t3_thread_organize, t3_pending_request, t3_thread_interrupt
    const list = await mcp.callTool("t3_thread_list", { allProjects: true, titleContains: "Delegated" });
    expect(list.result?.isError).toBeFalsy();
    expect(list.parsedText.threads).toHaveLength(1);

    const search = await mcp.callTool("t3_thread_search", { query: "Delegated" });
    expect(search.result?.isError).toBeFalsy();
    expect(search.parsedText.matches[0].source).toBe("title");

    const organize = await mcp.callTool("t3_thread_organize", { threadId: tid, action: "pin" });
    expect(organize.result?.isError).toBeFalsy();
    expect(typeof organize.parsedText.sequence).toBe("number");

    const pendingList = await mcp.callTool("t3_pending_request", { threadId: tid, action: "list" });
    expect(pendingList.result?.isError).toBeFalsy();

    const interrupt = await mcp.callTool("t3_thread_interrupt", { threadId: tid, stop: true, clientRequestId: "int-1" });
    expect(interrupt.result?.isError).toBeFalsy();
    expect(["interrupt_requested", "no_active_run"]).toContain(interrupt.parsedText.status);

    // 9. Boot failure surfaces cleanly to t3_thread_wait + t3_thread_read
    boat.createGate = null;
    boat.createError = new Error("Boat capacity exhausted");
    const failLaunch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Doomed Task",
      message: "Will fail to boot",
    });
    expect(failLaunch.result?.isError).toBeFalsy();
    const failTid = String(failLaunch.parsedText.threadId);

    const waitFail = await mcp.callTool("t3_thread_wait", {
      threadId: failTid,
      untilDelegatedWorkSettled: true,
      timeoutMs: 5_000,
    });
    expect(waitFail.result?.isError).toBeFalsy();
    expect(waitFail.parsedText.timedOut).toBe(false);
    expect(waitFail.parsedText.status).toBe("failed");

    const readFail = await mcp.callTool("t3_thread_read", { threadId: failTid, view: "activity" });
    expect(readFail.result?.isError).toBeFalsy();
    expect(readFail.parsedText.recentRuns[0].status).toBe("failed");
    expect((readFail.parsedText.items as Array<{ type: string; text: string }>).some((i) => i.type === "error" && i.text.includes("Boat capacity exhausted"))).toBe(true);
    boat.createError = null;

    // 10. Validate ALL MCP tool results against T3 Code's actual Effect schemas when installed
    if (t3Contracts) {
      const checks: Array<[string, unknown]> = [
        ["OrchestratorMcpCapabilitiesResult", caps.parsedText],
        ["Project", projRead.parsedText],
        ["OrchestratorMcpThreadWaitResult", waitBoot.parsedText],
        ["OrchestratorMcpThreadWaitResult", waitDone.parsedText],
        ["OrchestratorMcpThreadWaitResult", waitFail.parsedText],
        ["OrchestratorMcpThreadReadResult", read1.parsedText],
        ["OrchestratorMcpThreadReadResult", readChunk.parsedText],
        ["OrchestratorMcpThreadReadResult", readFail.parsedText],
        ["OrchestratorMcpThreadSendResult", send.parsedText],
        ["OrchestratorMcpThreadListResult", list.parsedText],
        ["OrchestratorMcpThreadInterruptResult", interrupt.parsedText],
      ];
      const failures: string[] = [];
      let checked = 0;
      for (const [schemaName, payload] of checks) {
        if (!t3Contracts.exported(schemaName)) continue;
        checked += 1;
        const r = t3Contracts.decodeWith(schemaName, payload);
        if (!r.ok) failures.push(`${schemaName}: ${r.error}`);
      }
      console.log(`[peer-link-test] decoded ${checked} MCP responses against T3 Code v${t3Contracts.version}`);
      if (checks.some(([schemaName]) => t3Contracts.exported(schemaName) !== undefined)) {
        expect(checked).toBeGreaterThan(0);
      }
      expect(failures).toEqual([]);
    }
  });

  test("MCP-launched thread serves its booting placeholder and hands an open view to the VM only after launchThread", async () => {
    const { boat, vm, mcp, base, hubHost, ownerToken } = await startLinkedHub("boot-placeholder");
    const client = await connectHubClient(base, hubHost, ownerToken);
    client.request("shell", "orchestration.subscribeShell");
    await client.waitForFrame(
      (f) => f._tag === "Chunk" && Array.isArray(f.values) && f.values.some((v) => (v as { kind?: string }).kind === "snapshot"),
    );

    const projList = await mcp.callTool("t3_project_list");
    const hubProjectId = String(projList.parsedText.projects[0].id);
    let releaseBoot!: () => void;
    boat.createGate = new Promise<void>((r) => {
      releaseBoot = r;
    });
    const delegatedFrom = { environmentId: "env-mac-local", threadId: "coord-thread-1", title: "Master Coordinator" };
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Booting Worker",
      message: "Open me while my VM boots",
      delegatedFrom,
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);

    const shellUpdate = await client.waitForFrame(
      (f) =>
        f._tag === "Chunk" &&
        Array.isArray(f.values) &&
        f.values.some(
          (v) =>
            (v as { kind?: string; thread?: { id?: string } }).kind === "thread.updated" &&
            (v as { thread?: { id?: string } }).thread?.id === tid,
        ),
    );
    const shellRow = (shellUpdate.values as Array<{ kind?: string; thread?: Record<string, unknown> }>).find(
      (v) => v.kind === "thread.updated" && v.thread?.id === tid,
    )?.thread;
    expect(shellRow?.status).toBe("preparing");
    expect(shellRow?.delegatedFrom).toEqual(delegatedFrom);

    client.request("sub", "orchestration.subscribeThread", { threadId: tid });
    const localSnap = threadSnapshotIn(await client.waitForFrame((f) => threadSnapshotIn(f, "sub") !== undefined), "sub")!;
    expect(localSnap.snapshotSequence).toBe(0);
    expect(localSnap.projection?.thread?.delegatedFrom).toEqual(delegatedFrom);
    expect(localSnap.projection?.runs?.[0]?.status).toBe("preparing");
    expect(localSnap.projection?.messages?.map((m) => m.text)).toContain("Open me while my VM boots");

    client.request("proj", "orchestration.getThreadProjection", { threadId: tid });
    const projExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "proj");
    const projValue = (projExit.exit as { _tag?: string; value?: { thread?: Record<string, unknown>; runs?: Array<{ status?: string }> } })
      .value;
    expect((projExit.exit as { _tag?: string })._tag).toBe("Success");
    expect(projValue?.thread?.delegatedFrom).toEqual(delegatedFrom);
    expect(projValue?.runs?.[0]?.status).toBe("preparing");

    client.request("family", "orchestration.getThreadFamily", { threadId: tid });
    const familyExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "family");
    const familyValue = (familyExit.exit as { _tag?: string; value?: { threads?: Array<Record<string, unknown>> } }).value;
    expect((familyExit.exit as { _tag?: string })._tag).toBe("Success");
    expect(familyValue?.threads?.some((row) => row.id === tid && row.delegatedFrom !== undefined)).toBe(true);

    client.request("setup", "subscribeWorktreeSetup", { threadId: tid });
    const setupFrame = await client.waitForFrame(
      (f) =>
        f.requestId === "setup" &&
        f._tag === "Chunk" &&
        ((f.values ?? []) as Array<Record<string, unknown> | null>).some((value) => value?.threadId === tid),
    );
    const setup = ((setupFrame.values ?? []) as Array<Record<string, unknown> | null>).find((value) => value?.threadId === tid);
    expect(setup?.phase).toBe("running");

    expect(vm.threads.has(tid)).toBe(false);
    releaseBoot();
    const vmSnap = threadSnapshotIn(
      await client.waitForFrame((f) => {
        const snap = threadSnapshotIn(f, "sub");
        return snap !== undefined && (snap.snapshotSequence ?? 0) > 0;
      }),
      "sub",
    )!;
    expect(vmSnap.projection?.thread?.delegatedFrom).toEqual(delegatedFrom);
    expect(vm.threads.has(tid)).toBe(true);
  });

  test("a failed MCP launch pushes the boot failure to an open placeholder view", async () => {
    const { boat, mcp, base, hubHost, ownerToken } = await startLinkedHub("boot-failure");
    const client = await connectHubClient(base, hubHost, ownerToken);
    const projList = await mcp.callTool("t3_project_list");
    const hubProjectId = String(projList.parsedText.projects[0].id);
    let releaseBoot!: () => void;
    boat.createGate = new Promise<void>((r) => {
      releaseBoot = r;
    });
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Doomed Worker",
      message: "Fail while booting",
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);

    client.request("sub", "orchestration.subscribeThread", { threadId: tid });
    const initial = threadSnapshotIn(await client.waitForFrame((f) => threadSnapshotIn(f, "sub") !== undefined), "sub")!;
    expect(initial.projection?.runs?.[0]?.status).toBe("preparing");

    boat.createError = new Error("Boat capacity exhausted");
    releaseBoot();
    const failedSnap = threadSnapshotIn(
      await client.waitForFrame((f) => {
        const snap = threadSnapshotIn(f, "sub");
        return snap !== undefined && snap.projection?.runs?.some((run) => run.status === "failed") === true;
      }),
      "sub",
    )!;
    const notice = (((failedSnap.projection as unknown as { turnItems?: Array<Record<string, unknown>> }).turnItems ?? []).find(
      (item) => item.type === "notification" && item.outcome === "failed",
    ) ?? {}) as Record<string, unknown>;
    expect(String(notice.detail ?? "")).toContain("Boat capacity exhausted");

    client.request("proj", "orchestration.getThreadProjection", { threadId: tid });
    const projExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "proj");
    const projValue = (projExit.exit as { _tag?: string; value?: { runs?: Array<{ status?: string }> } }).value;
    expect((projExit.exit as { _tag?: string })._tag).toBe("Success");
    expect(projValue?.runs?.[0]?.status).toBe("failed");
  });

  test("interrupting a booting MCP launch removes its placeholder and destroys the VM once it exists", async () => {
    const { handle, boat, mcp, base, hubHost, ownerToken } = await startLinkedHub("boot-cancel");
    const client = await connectHubClient(base, hubHost, ownerToken);
    client.request("shell", "orchestration.subscribeShell");
    await client.waitForFrame(
      (f) => f._tag === "Chunk" && Array.isArray(f.values) && f.values.some((v) => (v as { kind?: string }).kind === "snapshot"),
    );

    const projList = await mcp.callTool("t3_project_list");
    const hubProjectId = String(projList.parsedText.projects[0].id);
    let releaseBoot!: () => void;
    boat.createGate = new Promise<void>((r) => {
      releaseBoot = r;
    });
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Cancelled Worker",
      message: "Cancel while booting",
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);
    await client.waitForFrame(
      (f) =>
        f._tag === "Chunk" &&
        Array.isArray(f.values) &&
        f.values.some(
          (v) =>
            (v as { kind?: string; thread?: { id?: string } }).kind === "thread.updated" &&
            (v as { thread?: { id?: string } }).thread?.id === tid,
        ),
    );

    const interrupt = await mcp.callTool("t3_thread_interrupt", { threadId: tid, stop: true });
    expect(interrupt.result?.isError).toBeFalsy();
    expect(interrupt.parsedText.status).toBe("interrupt_requested");
    await client.waitForFrame(
      (f) =>
        f._tag === "Chunk" &&
        Array.isArray(f.values) &&
        f.values.some(
          (v) => v !== null && (v as { kind?: string; threadId?: string }).kind === "thread.removed" && (v as { threadId?: string }).threadId === tid,
        ),
    );
    expect(handle.state.getHub()?.pendingLaunches?.[tid]).toBeUndefined();

    client.request("shell-after-cancel", "orchestration.subscribeShell");
    const shellFrame = await client.waitForFrame(
      (f) => f.requestId === "shell-after-cancel" && f._tag === "Chunk" && Array.isArray(f.values),
    );
    const snapshot = (shellFrame.values as Array<{ kind?: string; snapshot?: { threads?: Array<Record<string, unknown>> } }>).find(
      (v) => v.kind === "snapshot",
    )?.snapshot;
    expect(snapshot?.threads?.some((row) => row.id === tid)).toBe(false);

    releaseBoot();
    await waitFor(() => boat.deletedIds.size > 0);
    expect(boat.sandboxes.size).toBe(0);
    expect(handle.state.listHubSandboxes()).toHaveLength(0);
  }, 10_000);

  test("UI archive of a booting MCP launch cancels the MCP driver before launchThread", async () => {
    const { handle, boat, vm, mcp, base, hubHost, ownerToken } = await startLinkedHub("boot-cancel-ui");
    const client = await connectHubClient(base, hubHost, ownerToken);
    const projList = await mcp.callTool("t3_project_list");
    const hubProjectId = String(projList.parsedText.projects[0].id);
    let releaseBoot!: () => void;
    boat.createGate = new Promise<void>((r) => {
      releaseBoot = r;
    });
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Closed From UI",
      message: "Close this placeholder from the app",
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);

    client.request("close", "orchestration.dispatchCommand", { type: "thread.archive", commandId: "close-boot", threadId: tid });
    const closeExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "close");
    expect((closeExit.exit as { _tag?: string })._tag).toBe("Success");

    releaseBoot();
    await waitFor(() => boat.deletedIds.size > 0);
    await waitFor(() => handle.state.listHubSandboxes().length === 0);
    expect(vm.dispatches.some((d) => d.rpc === "launchThread")).toBe(false);
    expect(handle.state.getHub()?.pendingLaunches?.[tid]).toBeUndefined();
  }, 10_000);

  test("a VM-remapped MCP thread id migrates placeholder state and open subscriptions", async () => {
    const { handle, boat, vm, mcp, base, hubHost, ownerToken } = await startLinkedHub("boot-remap");
    const client = await connectHubClient(base, hubHost, ownerToken);
    client.request("shell", "orchestration.subscribeShell");
    await client.waitForFrame(
      (f) => f._tag === "Chunk" && Array.isArray(f.values) && f.values.some((v) => (v as { kind?: string }).kind === "snapshot"),
    );
    const projList = await mcp.callTool("t3_project_list");
    const hubProjectId = String(projList.parsedText.projects[0].id);
    const actual = "vm-remapped-worker";
    vm.launchThreadIdOverride = actual;
    const delegatedFrom = { environmentId: "env-mac-local", threadId: "coord-thread-1", title: "Master Coordinator" };
    let releaseBoot!: () => void;
    boat.createGate = new Promise<void>((r) => {
      releaseBoot = r;
    });
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Remapped Worker",
      message: "Open the placeholder before the VM chooses another id",
      delegatedFrom,
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);
    expect(tid).not.toBe(actual);

    client.request("sub", "orchestration.subscribeThread", { threadId: tid });
    const localSnap = threadSnapshotIn(await client.waitForFrame((f) => threadSnapshotIn(f, "sub") !== undefined), "sub")!;
    expect(localSnap.snapshotSequence).toBe(0);
    client.request("setup", "subscribeWorktreeSetup", { threadId: tid });
    await client.waitForFrame(
      (f) =>
        f.requestId === "setup" &&
        f._tag === "Chunk" &&
        ((f.values ?? []) as Array<Record<string, unknown> | null>).some((value) => value?.threadId === tid),
    );

    releaseBoot();
    await client.waitForFrame(
      (f) =>
        f._tag === "Chunk" &&
        Array.isArray(f.values) &&
        f.values.some(
          (v) => v !== null && (v as { kind?: string; threadId?: string }).kind === "thread.removed" && (v as { threadId?: string }).threadId === tid,
        ),
    );
    await client.waitForFrame(
      (f) => f.requestId === "setup" && f._tag === "Chunk" && ((f.values ?? []) as unknown[]).some((value) => value === null),
    );
    const vmSnap = threadSnapshotIn(
      await client.waitForFrame((f) => {
        const snap = threadSnapshotIn(f, "sub");
        return snap !== undefined && (snap.snapshotSequence ?? 0) > 0;
      }),
      "sub",
    )!;
    expect(vmSnap.projection?.thread?.id).toBe(actual);
    expect(vmSnap.projection?.thread?.delegatedFrom).toEqual(delegatedFrom);

    const sb = handle.state.listHubSandboxes().find((s) => s.threadIds.includes(actual));
    expect(sb).toBeTruthy();
    expect(sb?.threadIds).not.toContain(tid);
    expect(handle.state.getHub()?.pendingLaunches?.[tid]).toBeUndefined();
    expect(handle.state.getHub()?.threadLinkOrigins?.[tid]).toBeUndefined();
    expect(handle.state.getHub()?.threadLinkOrigins?.[actual]).toMatchObject({
      label: "Mac Coordinator",
      access: "full-access",
      delegatedFrom,
    });
  }, 10_000);

  test("t3_thread_list prefers the live MCP launch status over the Hub placeholder shell", async () => {
    const { boat, vm, mcp } = await startLinkedHub("boot-list-status");
    const projList = await mcp.callTool("t3_project_list");
    const hubProjectId = String(projList.parsedText.projects[0].id);
    let releaseBoot!: () => void;
    boat.createGate = new Promise<void>((r) => {
      releaseBoot = r;
    });
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "No Message Boot",
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);

    const list = await mcp.callTool("t3_thread_list", { allProjects: true });
    const row = (list.parsedText.threads as Array<Record<string, unknown>>).find((t) => t.threadId === tid);
    expect(row).toBeTruthy();
    expect(row?.status).toBe("preparing");
    expect(row?.createdBy).toBe("agent");
    expect((row?.sandbox as Record<string, unknown> | null)?.phase).toBe("booting");
    expect((row?.sandbox as Record<string, unknown> | null)?.error).toBeNull();

    releaseBoot();
    await waitFor(() => vm.threads.has(tid));
  }, 10_000);

  test("getThreadFamily from a running VM serves delegatedFrom for a peer-delegated chat", async () => {
    const { client, tid, delegatedFrom } = await launchDelegatedChat("family-live");
    client.request("family-live", "orchestration.getThreadFamily", { threadId: tid });
    const familyExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "family-live");
    const value = (familyExit.exit as { _tag?: string; value?: { threads?: Array<Record<string, unknown>> } }).value;
    expect((familyExit.exit as { _tag?: string })._tag).toBe("Success");
    const row = value?.threads?.find((t) => t.id === tid);
    expect(row).toBeTruthy();
    expect(row?.delegatedFrom).toEqual(delegatedFrom);
  });

  test("interrupting a booting MCP launch without stop logs the non-stop command", async () => {
    const { boat, mcp } = await startLinkedHub("boot-interrupt-log");
    const projList = await mcp.callTool("t3_project_list");
    const hubProjectId = String(projList.parsedText.projects[0].id);
    let releaseBoot!: () => void;
    boat.createGate = new Promise<void>((r) => {
      releaseBoot = r;
    });
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Interrupt Log Worker",
      message: "Interrupt without stop",
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);

    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    try {
      const interrupt = await mcp.callTool("t3_thread_interrupt", { threadId: tid, stop: false });
      expect(interrupt.result?.isError).toBeFalsy();
    } finally {
      console.log = originalLog;
      releaseBoot();
    }
    expect(lines.some((line) => line.includes("closed (MCP t3_thread_interrupt) while booting"))).toBe(true);
    expect(lines.some((line) => line.includes("closed (MCP t3_thread_interrupt stop) while booting"))).toBe(false);
    await waitFor(() => boat.deletedIds.size > 0);
  }, 10_000);
  test("t3_thread_interrupt stop parks a running peer-delegated chat and keeps cached history readable", async () => {
    const { handle, boat, vm, mcp, client, tid } = await launchDelegatedChat("interrupt-park");
    const interrupt = await mcp.callTool("t3_thread_interrupt", { threadId: tid, stop: true });
    expect(interrupt.result?.isError).toBeFalsy();
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.parkedAt != null);
    const sb = handle.state.getHubSandbox("sb-1")!;
    expect(sb.phase).toBe("sleeping");
    expect(sb.sleepReason).toBe("Stopped (delegated task stopped; VM parked)");
    expect(boat.sandboxes.get("sb-1")?.state).toBe("stopped");
    expect(vm.dispatches.some((d) => d.type === "thread.stop" && d.threadId === tid)).toBe(true);

    client.request("parked-proj", "orchestration.getThreadProjection", { threadId: tid });
    const exit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "parked-proj");
    expect((exit.exit as { _tag?: string })._tag).toBe("Success");
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("sleeping");
  }, 10_000);

  test("t3_thread_interrupt does not park non-delegated chats, stop:false, or sandboxes with another open chat", async () => {
    const ctx = await startLinkedHub("interrupt-no-park");
    const projList = await ctx.mcp.callTool("t3_project_list");
    const launch = await ctx.mcp.callTool("t3_thread_launch", {
      projectId: String(projList.parsedText.projects[0].id),
      title: "Local Worker",
      message: "Do not park me",
    });
    const tid = String(launch.parsedText.threadId);
    await waitFor(() => ctx.handle.state.getHubSandbox("sb-1")?.phase === "running");
    const soft = await ctx.mcp.callTool("t3_thread_interrupt", { threadId: tid, stop: false });
    expect(soft.result?.isError).toBeFalsy();
    expect(ctx.handle.state.getHubSandbox("sb-1")?.phase).toBe("running");

    const stopped = await ctx.mcp.callTool("t3_thread_interrupt", { threadId: tid, stop: true });
    expect(stopped.result?.isError).toBeFalsy();
    await Bun.sleep(30);
    expect(ctx.handle.state.getHubSandbox("sb-1")?.phase).toBe("running");
    expect(ctx.handle.state.getHubSandbox("sb-1")?.parkedAt ?? null).toBeNull();

    const delegated = await launchDelegatedChat("interrupt-blocked");
    const other = {
      id: "other-open",
      projectId: delegated.vm.vmProjectId,
      title: "Other",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "idle",
      activeRunId: null,
      activityRunStatus: null,
      settled: false,
      settledAt: null,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "other-open" },
    };
    delegated.vm.pushShellUpdate(other);
    const interrupt = await delegated.mcp.callTool("t3_thread_interrupt", { threadId: delegated.tid, stop: true });
    expect(interrupt.result?.isError).toBeFalsy();
    await Bun.sleep(50);
    expect(delegated.handle.state.getHubSandbox("sb-1")?.phase).toBe("running");
    expect(delegated.handle.state.getHubSandbox("sb-1")?.parkedAt ?? null).toBeNull();
  }, 10_000);

  test("t3_thread_interrupt stop never parks when the VM rejects stop after its run already ended", async () => {
    const { handle, vm, mcp, tid } = await launchDelegatedChat("interrupt-stop-rejected");
    vm.setThreadCompleted(tid, "already done");
    vm.failStops = true;

    const interrupt = await mcp.callTool("t3_thread_interrupt", { threadId: tid, stop: true });
    expect(interrupt.result?.isError).toBe(true);
    expect(interrupt.parsedText.code).toBe("orchestration_error");
    await Bun.sleep(50);
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("running");
    expect(handle.state.getHubSandbox("sb-1")?.parkedAt ?? null).toBeNull();
  }, 10_000);

  test("park requests for stopped chats require fresh rows and a listed non-delegated target", async () => {
    const { handle, vm, tid } = await launchDelegatedChat("interrupt-park-freshness");
    const row = vm.threads.get(tid)!;
    const now = new Date().toISOString();
    vm.pushShellUpdate({ ...row, status: "completed", activeRunId: null, settled: true, settledAt: now, updatedAt: now });
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "running");

    vm.failShellSubscribeRequests = new Set([2, 3]);
    const withoutFreshRows = await handle.hub!.parkHubSandbox("sb-1", { trigger: "test stopped park", stoppedThreadId: tid });
    expect(withoutFreshRows).toBe(false);
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("running");

    vm.failShellSubscribeRequests = undefined;
    const missingTarget = await handle.hub!.parkHubSandbox("sb-1", { trigger: "test stopped park", stoppedThreadId: "missing-thread" });
    expect(missingTarget).toBe(false);
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("running");

    const current = vm.threads.get(tid)!;
    vm.pushShellUpdate({ ...current, delegatedFrom: { environmentId: "env-mac-local", threadId: "coord-thread-1" } });
    const delegatedTarget = await handle.hub!.parkHubSandbox("sb-1", { trigger: "test stopped park", stoppedThreadId: tid });
    expect(delegatedTarget).toBe(false);
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("running");
  }, 10_000);

  test("the non-park stop branch re-reads fresh VM rows before sleeping", async () => {
    const { handle, vm, mcp, tid } = await launchDelegatedChat("interrupt-sleep-fresh", (cfg) => {
      cfg.boat.deleteWhen = "archived";
    });
    vm.failShellSubscribeRequests = new Set([3]);

    const interrupt = await mcp.callTool("t3_thread_interrupt", { threadId: tid, stop: true });
    expect(interrupt.result?.isError).toBeFalsy();
    await Bun.sleep(50);
    expect(handle.state.getHubSandbox("sb-1")?.phase).toBe("running");

    vm.failShellSubscribeRequests = undefined;
    const retry = await mcp.callTool("t3_thread_interrupt", { threadId: tid, stop: true });
    expect(retry.result?.isError).toBeFalsy();
    await waitFor(() => handle.state.getHubSandbox("sb-1")?.phase === "sleeping");
    expect(handle.state.getHubSandbox("sb-1")?.parkedAt ?? null).toBeNull();
  }, 10_000);

  test("t3_project_clone and t3_project_create complete the clone-create-list flow idempotently", async () => {
    const { boat, mcp } = await startLinkedHub("project-tools");

    const clone = await mcp.callTool("t3_project_clone", {
      repository: "OmarAlex24/zumith",
      destinationPath: "/home/user/zumith",
    });
    expect(clone.result?.isError).toBeFalsy();
    expect(clone.parsedText).toEqual({
      cwd: "/home/user/zumith",
      remoteUrl: "https://github.com/OmarAlex24/zumith.git",
      repository: null,
    });
    await waitFor(() => boat.createdNames.some((name) => name.includes("bake-zumith")));

    const create = await mcp.callTool("t3_project_create", {
      title: "zumith",
      workspaceRoot: "/home/user/zumith",
      defaultModelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
    });
    expect(create.result?.isError).toBeFalsy();
    expect(create.parsedText.id).toBeTruthy();
    expect(create.parsedText.title).toBe("zumith");
    expect(create.parsedText.workspaceRoot).toBe("/home/user/zumith");
    expect(create.parsedText.repositoryIdentity?.canonicalKey).toBe("github.com/omaralex24/zumith");
    expect(create.parsedText.defaultModelSelection).toEqual({ instanceId: "claudeAgent", model: "claude-sonnet-4-6" });
    expect(create.parsedText.scripts).toEqual([]);
    expect(create.parsedText.deletedAt).toBeNull();

    const createAgain = await mcp.callTool("t3_project_create", {
      title: "zumith",
      workspaceRoot: "/home/user/zumith",
      defaultModelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
    });
    expect(createAgain.result?.isError).toBeFalsy();
    expect(createAgain.parsedText.id).toBe(create.parsedText.id);

    const listed = await mcp.callTool("t3_project_list");
    const rows = (listed.parsedText.projects as Array<Record<string, unknown>>).filter(
      (project) => (project.repositoryIdentity as { canonicalKey?: string } | undefined)?.canonicalKey === "github.com/omaralex24/zumith",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(create.parsedText.id);

    const bakeCreates = boat.createdNames.filter((name) => name.includes("bake-zumith")).length;
    const cloneAgain = await mcp.callTool("t3_project_clone", {
      remoteUrl: "git@github.com:OmarAlex24/zumith.git",
      destinationPath: "/home/user/zumith",
    });
    expect(cloneAgain.result?.isError).toBeFalsy();
    expect(cloneAgain.parsedText.cwd).toBe("/home/user/zumith");
    await Bun.sleep(50);
    expect(boat.createdNames.filter((name) => name.includes("bake-zumith"))).toHaveLength(bakeCreates);

    const plainCreate = await mcp.callTool("t3_project_create", {
      title: "plain notes",
      workspaceRoot: "/home/user/plain-notes",
    });
    expect(plainCreate.result?.isError).toBeFalsy();
    expect(plainCreate.parsedText.repositoryIdentity).toBeNull();
    if (t3Contracts) {
      if (t3Contracts.exported("SourceControlCloneRepositoryResult")) {
        for (const payload of [clone.parsedText, cloneAgain.parsedText]) {
          const decoded = t3Contracts.decodeWith("SourceControlCloneRepositoryResult", payload);
          expect(decoded.error ?? "").toBe("");
        }
      }
      if (t3Contracts.exported("Project")) {
        for (const payload of [create.parsedText, createAgain.parsedText, plainCreate.parsedText]) {
          const decoded = t3Contracts.decodeWith("Project", payload);
          expect(decoded.error ?? "").toBe("");
        }
      }
    }
  });

  test("t3_project_clone disambiguates basename collisions and respects provider, protocol, and validation failures", async () => {
    const { mcp } = await startLinkedHub("project-collisions");

    const collision = await mcp.callTool("t3_project_clone", { repository: "SomeoneElse/my-app" });
    expect(collision.result?.isError).toBeFalsy();
    expect(collision.parsedText).toEqual({
      cwd: "/home/user/my-app-2",
      remoteUrl: "https://github.com/SomeoneElse/my-app.git",
      repository: null,
    });
    const list = await mcp.callTool("t3_project_list");
    const titles = (list.parsedText.projects as Array<Record<string, unknown>>).map((project) => project.title);
    expect(titles).toContain("my-app");
    expect(titles).toContain("my-app-2");
    const remapped = (list.parsedText.projects as Array<Record<string, unknown>>).find((project) => project.title === "my-app-2");
    expect((remapped?.repositoryIdentity as { canonicalKey?: string } | undefined)?.canonicalKey).toBe("github.com/someoneelse/my-app");
    const original = (list.parsedText.projects as Array<Record<string, unknown>>).find((project) => project.title === "my-app");
    expect((original?.repositoryIdentity as { canonicalKey?: string } | undefined)?.canonicalKey).toBe("github.com/omaralex24/my-app");

    const occupiedDestination = await mcp.callTool("t3_project_clone", {
      repository: "SomeoneElse/other-repo",
      destinationPath: "/home/user/my-app",
    });
    expect(occupiedDestination.result?.isError).toBe(true);
    expect(occupiedDestination.parsedText.code).toBe("invalid_request");

    const gitlab = await mcp.callTool("t3_project_clone", { provider: "gitlab", repository: "group/gl-repo" });
    expect(gitlab.result?.isError).toBeFalsy();
    expect(gitlab.parsedText.remoteUrl).toBe("https://gitlab.com/group/gl-repo.git");
    const ssh = await mcp.callTool("t3_project_clone", { repository: "Owner/ssh-repo", protocol: "ssh" });
    expect(ssh.result?.isError).toBeFalsy();
    expect(ssh.parsedText.remoteUrl).toBe("git@github.com:Owner/ssh-repo.git");

    const unsupported = await mcp.callTool("t3_project_clone", { provider: "azure-devops", repository: "Org/repo" });
    expect(unsupported.result?.isError).toBe(true);
    expect(unsupported.parsedText.code).toBe("invalid_request");
    expect(String(unsupported.parsedText.message)).toContain("remoteUrl");
    const relative = await mcp.callTool("t3_project_clone", { repository: "Owner/relative-repo", destinationPath: "relative/path" });
    expect(relative.result?.isError).toBe(true);
    expect(relative.parsedText.code).toBe("invalid_request");
  });

  test("t3_project_create only adopts matching registered roots and persists model overrides over YAML and stale shells", async () => {
    const { handle, mcp } = await startLinkedHub("project-create-adoption", (cfg) => {
      cfg.projects["my-app"].workdir = "/home/user/configured-my-app";
      cfg.projects.hidden = {
        snapshot: "env-hidden",
        workdir: "/home/user/hidden",
        registerProject: false,
      };
    });

    const hiddenCreate = await mcp.callTool("t3_project_create", {
      title: "hidden",
      workspaceRoot: "/home/user/hidden",
    });
    expect(hiddenCreate.result?.isError).toBeFalsy();
    expect(hiddenCreate.parsedText.title).toBe("hidden-2");
    expect(hiddenCreate.parsedText.workspaceRoot).toBe("/home/user/hidden");

    handle.state.updateHub((hub) => {
      hub.projectTemplates["my-app"] = {
        shell: { defaultModelSelection: { instanceId: "claudeAgent", model: "stale-cached-model" } },
      };
    });
    const updated = await mcp.callTool("t3_project_create", {
      title: "my-app",
      workspaceRoot: "/home/user/configured-my-app",
      defaultModelSelection: { instanceId: "codex", model: "gpt-5.4" },
    });
    expect(updated.result?.isError).toBeFalsy();
    expect(updated.parsedText.title).toBe("my-app");
    expect(updated.parsedText.defaultModelSelection).toMatchObject({ instanceId: "codex", model: "gpt-5.4" });
    const readBack = await mcp.callTool("t3_project_read", { projectId: updated.parsedText.id });
    expect(readBack.parsedText.defaultModelSelection).toMatchObject({ instanceId: "codex", model: "gpt-5.4" });

    const distinctRoot = await mcp.callTool("t3_project_create", {
      title: "my-app",
      workspaceRoot: "/home/user/requested-my-app",
    });
    expect(distinctRoot.result?.isError).toBeFalsy();
    expect(distinctRoot.parsedText.title).toBe("my-app-2");
    expect(distinctRoot.parsedText.workspaceRoot).toBe("/home/user/requested-my-app");

    const invalidRoot = await mcp.callTool("t3_project_create", { title: "bad", workspaceRoot: "relative/path" });
    expect(invalidRoot.result?.isError).toBe(true);
    expect(invalidRoot.parsedText.code).toBe("invalid_request");
  });

  test("fenced peer links cannot clone or create projects", async () => {
    const { base, hubHost, ownerToken } = await startLinkedHub("project-tools-fenced");
    const restricted = await linkPeerViaOAuth(base, hubHost, ownerToken, "auto", "Restricted Mac");
    const mcp = makeMcpCaller(base, hubHost, restricted.accessToken);

    for (const [name, args] of [
      ["t3_project_clone", { repository: "OmarAlex24/klav", destinationPath: "/home/user/klav" }],
      ["t3_project_create", { title: "klav", workspaceRoot: "/home/user/klav" }],
    ] as const) {
      const result = await mcp.callTool(name, args);
      expect(result.result?.isError).toBe(true);
      expect(result.parsedText.code).toBe("capability_denied");
      expect(String(result.parsedText.message)).toContain("linked environment");
    }
  });

  test("sidebar shell serves delegatedFrom for peer-delegated chats without blocking VM park on settle", async () => {
    const dir = makeTempDir();
    const cfg = makeHubConfig(dir);
    const vm = startFakeVm("sidebar-delegated");
    cleanups.push(() => vm.server.stop(true));
    const boat = new MiniBoatClient();
    boat.upstreamBaseUrl = vm.baseUrl;
    const handle = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;
    const hubHost = cfg.hub!.host;
    const ownerToken = await pairOwnerClient(base, cfg);
    const peer = await linkPeerViaOAuth(base, hubHost, ownerToken, "full-access", "Mac Coordinator");

    const connectShellClient = async () => {
      const client = await connectHubClient(base, hubHost, ownerToken);
      client.request("shell-1", "orchestration.subscribeShell");
      return client;
    };

    const liveClient = await connectShellClient();
    await liveClient.waitForFrame(
      (f) => f._tag === "Chunk" && Array.isArray(f.values) && f.values.some((v) => (v as { kind?: string }).kind === "snapshot"),
    );

    const delegatedFrom = {
      environmentId: "env-mac-local",
      threadId: "coord-thread-1",
      title: "Master Coordinator",
    };
    const mcp = makeMcpCaller(base, hubHost, peer.accessToken);
    const projList = await mcp.callTool("t3_project_list");
    const hubProjectId = String(projList.parsedText.projects[0].id);

    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Phase 1 Worker",
      message: "Implement phase 1",
      delegatedFrom,
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);

    // 1. Live subscribed sidebar client sees delegatedFrom on the streamed thread.updated item
    const liveUpdate = await liveClient.waitForFrame(
      (f) =>
        f._tag === "Chunk" &&
        Array.isArray(f.values) &&
        f.values.some(
          (v) =>
            (v as { kind?: string; thread?: { id?: string } }).kind === "thread.updated" &&
            (v as { thread?: { id?: string } }).thread?.id === tid,
        ),
    );
    const liveItem = (liveUpdate.values as Array<{ kind?: string; thread?: Record<string, unknown> }>).find(
      (v) => v.kind === "thread.updated" && v.thread?.id === tid,
    );
    expect(liveItem?.thread?.delegatedFrom).toEqual(delegatedFrom);

    // 2. Fresh reconnect snapshot also serves delegatedFrom on the thread row
    const snapshotClient = await connectShellClient();
    const snapFrame = await snapshotClient.waitForFrame(
      (f) => f._tag === "Chunk" && Array.isArray(f.values) && f.values.some((v) => (v as { kind?: string }).kind === "snapshot"),
    );
    const snapItem = (snapFrame.values as Array<{ kind?: string; snapshot?: { threads?: Array<Record<string, unknown>> } }>).find(
      (v) => v.kind === "snapshot",
    );
    const snapRow = snapItem?.snapshot?.threads?.find((t) => t.id === tid);
    expect(snapRow?.delegatedFrom).toEqual(delegatedFrom);

    // 3. Complete and settle the delegated chat: its own VM must still park (stored row stays top-level)
    await waitFor(
      () =>
        vm.projections.has(tid) &&
        handle.state.listHubSandboxes().some((s) => s.threadIds.includes(tid) && s.phase === "running") &&
        !handle.state.getHub()?.pendingLaunches?.[tid],
    );
    vm.setThreadCompleted(tid, "Phase 1 complete");
    const settled = await mcp.callTool("t3_thread_organize", { threadId: tid, action: "settle" });
    expect(settled.result?.isError).toBeFalsy();
    expect(settled.parsedText.sandboxParked).toBe(true);
    const sb = handle.state.listHubSandboxes().find((s) => s.threadIds.includes(tid));
    expect(sb?.parkedAt).toBeTruthy();
    expect(sb?.sleepReason).toBe("Settled via MCP (VM parked)");

    // 4. Parked snapshot still carries delegatedFrom for the sidebar
    const parkedClient = await connectShellClient();
    const parkedFrame = await parkedClient.waitForFrame(
      (f) => f._tag === "Chunk" && Array.isArray(f.values) && f.values.some((v) => (v as { kind?: string }).kind === "snapshot"),
    );
    const parkedItem = (parkedFrame.values as Array<{ kind?: string; snapshot?: { threads?: Array<Record<string, unknown>> } }>).find(
      (v) => v.kind === "snapshot",
    );
    const parkedRow = parkedItem?.snapshot?.threads?.find((t) => t.id === tid);
    expect(parkedRow?.delegatedFrom).toEqual(delegatedFrom);
  });

  test("subscribeThread from a running VM serves delegatedFrom on its snapshot and on thread events that replace the record", async () => {
    const { vm, client, tid, delegatedFrom } = await launchDelegatedChat("detail-stream");

    // 1. The VM's subscribeThread snapshot (not the Hub's copy, sequence 0) names the remote parent
    client.request("sub", "orchestration.subscribeThread", { threadId: tid });
    const snapFrame = await client.waitForFrame((f) => threadSnapshotIn(f, "sub") !== undefined);
    const snap = threadSnapshotIn(snapFrame, "sub")!;
    expect(snap.snapshotSequence).toBeGreaterThan(0);
    expect(snap.projection?.thread?.delegatedFrom).toEqual(delegatedFrom);

    // 2. A thread event replaces the app's thread record: it keeps the parent too
    const renamed = { ...vm.threads.get(tid)!, title: "Phase 1 Worker (renamed)" };
    vm.pushThreadEvent(tid, { type: "thread.metadata-updated", payload: renamed });
    const eventFrame = await client.waitForFrame(
      (f) => f.requestId === "sub" && threadStreamValues(f).some((v) => v.kind === "event"),
    );
    const event = threadStreamValues(eventFrame).find((v) => v.kind === "event")!.event!;
    expect(event.type).toBe("thread.metadata-updated");
    expect(event.payload).toMatchObject({ id: tid, title: renamed.title, delegatedFrom });
  });

  test("the linked environment reads the running chat natively over /api/links/thread/stream through the VM bridge", async () => {
    const { handle, vm, base, hubHost, peer, tid, delegatedFrom } = await launchDelegatedChat("link-read");
    const hubProjectId = handle.state.listHubSandboxes().find((s) => s.threadIds.includes(tid))!.hubProjectId;
    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const res = await fetch(`${base}/api/links/thread/stream?${new URLSearchParams({ thread: tid, compactIds: "1" })}`, {
      headers: { host: hubHost, authorization: `Bearer ${peer.accessToken}` },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("t3-link-expires-at")).toBeTruthy();
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const nextItem = async (pred: (item: ThreadStreamValue) => boolean): Promise<ThreadStreamValue> => {
      for (;;) {
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const event = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!event.startsWith("data: ")) continue;
          const item = JSON.parse(event.slice(6)) as ThreadStreamValue;
          if (pred(item)) return item;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buf += decoder.decode(value, { stream: true });
      }
    };
    const snap = await nextItem((v) => v.kind === "snapshot");
    expect(snap.snapshotSequence).toBeGreaterThan(0);
    expect(snap.projection?.thread?.projectId).toBe(hubProjectId);
    expect(snap.projection?.thread?.delegatedFrom).toEqual(delegatedFrom);

    const renamed = { ...vm.threads.get(tid)!, title: "Renamed over the link" };
    vm.pushThreadEvent(tid, { type: "thread.metadata-updated", payload: renamed });
    const event = await nextItem((v) => v.kind === "event");
    expect(event.event?.payload).toMatchObject({ id: tid, title: "Renamed over the link", projectId: hubProjectId, delegatedFrom });
    controller.abort();
  });

  test("getThreadProjection from a running VM serves delegatedFrom; a parent the VM names and a chat with none are sent as the VM sends them", async () => {
    const { handle, vm, client, tid, delegatedFrom } = await launchDelegatedChat("detail-projection");

    // 1. getThreadProjection answered by the VM
    client.request("proj", "orchestration.getThreadProjection", { threadId: tid });
    const projExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "proj");
    expect(projExit.exit).toMatchObject({ _tag: "Success", value: { thread: { id: tid, delegatedFrom } } });

    // 2. A parent the VM names itself is never replaced
    const vmOwn = { environmentId: "env-other", threadId: "vm-named-parent", title: "Named by the VM" };
    const vmProjection = vm.projections.get(tid)!;
    vm.projections.set(tid, { ...vmProjection, thread: { ...(vmProjection.thread as Record<string, unknown>), delegatedFrom: vmOwn } });
    client.request("proj-own", "orchestration.getThreadProjection", { threadId: tid });
    const ownExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "proj-own");
    expect(ownExit.exit).toMatchObject({ _tag: "Success", value: { thread: { delegatedFrom: vmOwn } } });
    vm.projections.set(tid, vmProjection);

    // 3. A chat with no stored delegatedFrom (a link launch that named no parent) is served as its VM sends it
    handle.state.updateHub((h) => {
      delete h.threadLinkOrigins![tid].delegatedFrom;
    });
    client.request("sub-plain", "orchestration.subscribeThread", { threadId: tid });
    const plainSnap = threadSnapshotIn(await client.waitForFrame((f) => threadSnapshotIn(f, "sub-plain") !== undefined), "sub-plain")!;
    expect(plainSnap.projection?.thread).not.toHaveProperty("delegatedFrom");
    client.request("proj-plain", "orchestration.getThreadProjection", { threadId: tid });
    const plainExit = (await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "proj-plain")).exit as {
      _tag: string;
      value: { thread: Record<string, unknown> };
    };
    expect(plainExit._tag).toBe("Success");
    expect(plainExit.value.thread).not.toHaveProperty("delegatedFrom");
  });

  test("a parked peer-delegated chat's thread detail served by the Hub carries delegatedFrom, through a held message and the hand-off to its VM", async () => {
    const { handle, boat, vm, mcp, client, tid, delegatedFrom } = await launchDelegatedChat("detail-parked");
    vm.setThreadCompleted(tid, "Phase 1 complete");
    const settled = await mcp.callTool("t3_thread_organize", { threadId: tid, action: "settle" });
    expect(settled.parsedText.sandboxParked).toBe(true);
    const sandboxId = handle.state.listHubSandboxes().find((s) => s.threadIds.includes(tid))!.sandboxId;

    // 1. Opening the parked chat: the Hub's copy of it (sequence 0, from its projection cache) names the parent
    client.request("sub", "orchestration.subscribeThread", { threadId: tid });
    const parked = threadSnapshotIn(await client.waitForFrame((f) => threadSnapshotIn(f, "sub") !== undefined), "sub")!;
    expect(parked.snapshotSequence).toBe(0);
    expect(parked.projection?.messages?.map((m) => m.text)).toContain("Phase 1 complete");
    expect(parked.projection?.thread?.delegatedFrom).toEqual(delegatedFrom);
    client.request("proj", "orchestration.getThreadProjection", { threadId: tid });
    const projExit = await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "proj");
    expect(projExit.exit).toMatchObject({ _tag: "Success", value: { thread: { id: tid, delegatedFrom } } });

    // 2. A message to it is held while its VM wakes: the queued view the Hub pushes keeps the parent
    let release!: () => void;
    boat.resumeGate = new Promise<void>((r) => (release = r));
    cleanups.push(() => release());
    client.request("send", "orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId: "cmd-held-1",
      createdBy: "user",
      creationSource: "web",
      threadId: tid,
      messageId: "msg-held-1",
      text: "Pick this up again",
      attachments: [],
      deliveryIntent: "auto",
      dispatchMode: { type: "start_immediately" },
    });
    expect((await client.waitForFrame((f) => f._tag === "Exit" && f.requestId === "send")).exit).toMatchObject({ _tag: "Success" });
    const queued = threadSnapshotIn(
      await client.waitForFrame((f) => !!threadSnapshotIn(f, "sub")?.projection?.runs?.some((r) => r.status === "queued")),
      "sub",
    )!;
    expect(queued.snapshotSequence).toBe(0);
    expect(queued.projection?.thread?.delegatedFrom).toEqual(delegatedFrom);

    // 3. Once the VM takes the message, the open chat moves to the VM: its snapshot keeps the parent
    release();
    const handedOver = threadSnapshotIn(
      await client.waitForFrame((f) => (threadSnapshotIn(f, "sub")?.snapshotSequence ?? 0) > 0, 10_000),
      "sub",
    )!;
    expect(handle.state.getHubSandbox(sandboxId)?.phase).toBe("running");
    expect(handedOver.projection?.thread?.delegatedFrom).toEqual(delegatedFrom);
  });

  test("t3_thread_send checks projection on timeout, retries with same commandId, and never falls back to a new commandId on steer timeout", async () => {
    const dir = makeTempDir();
    const cfg = makeHubConfig(dir);
    const vm = startFakeVm("safe-send");
    cleanups.push(() => vm.server.stop(true));
    const boat = new MiniBoatClient();
    boat.upstreamBaseUrl = vm.baseUrl;
    const handle = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    handle.hub!.mcpDispatchTimeoutMs = 80;
    const base = `http://127.0.0.1:${handle.server.port}`;
    const hubHost = cfg.hub!.host;
    const ownerToken = await pairOwnerClient(base, cfg);
    const peer = await linkPeerViaOAuth(base, hubHost, ownerToken, "full-access", "Mac Coordinator");
    const mcp = makeMcpCaller(base, hubHost, peer.accessToken);

    const projList = await mcp.callTool("t3_project_list");
    const hubProjectId = String(projList.parsedText.projects[0].id);
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId: hubProjectId,
      title: "Overloaded VM Chat",
      message: "Initial prompt",
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);
    for (let i = 0; i < 60 && !vm.threads.has(tid); i++) await Bun.sleep(20);
    expect(vm.threads.has(tid)).toBe(true);

    // Put the thread in idle/completed state for scenarios 1 and 2
    vm.setThreadCompleted(tid, "Ready");

    // 1. Overloaded VM commits the message even though its dispatchCommand RPC reply times out:
    //    Hub checks projection, sees messageId landed, and returns success without retrying.
    const msgDispatches = () => vm.dispatches.filter((d) => d.type === "message.dispatch");
    const before1 = msgDispatches().length;
    vm.onMessageDispatch = (payload) => {
      const p = vm.projections.get(tid) as {
        messages: Array<Record<string, unknown>>;
        runs: Array<Record<string, unknown>>;
      };
      const now = new Date().toISOString();
      p.messages.push({ id: payload.messageId, role: "user", text: payload.text, createdAt: now, updatedAt: now });
      p.runs.push({
        id: "run-landed-late-1",
        ordinal: 2,
        status: "running",
        userMessageId: payload.messageId,
        mode: "normal",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
      });
      return "drop"; // simulate slow RPC response past Hub timeout
    };
    const send1 = await mcp.callTool("t3_thread_send", {
      threadId: tid,
      message: "Did this land?",
      mode: "queue",
      clientRequestId: "slow-commit-1",
    });
    expect(send1.result?.isError).toBeFalsy();
    expect(send1.parsedText.accepted).toBe(true);
    expect(send1.parsedText.runId).toBe("run-landed-late-1");
    expect(msgDispatches().length - before1).toBe(1);

    // 2. Transient timeout where message did NOT land on attempt 1:
    //    Hub checks projection (not found) and retries with the EXACT SAME commandId and messageId.
    const before2 = msgDispatches().length;
    let attempt2 = 0;
    vm.onMessageDispatch = () => {
      attempt2 += 1;
      return attempt2 === 1 ? "drop" : undefined;
    };
    const send2 = await mcp.callTool("t3_thread_send", {
      threadId: tid,
      message: "Retry safely",
      mode: "queue",
      clientRequestId: "transient-drop-2",
    });
    expect(send2.result?.isError).toBeFalsy();
    expect(send2.parsedText.accepted).toBe(true);
    const sent2 = msgDispatches().slice(before2);
    expect(sent2).toHaveLength(2);
    expect(sent2[0].commandId).toBe(sent2[1].commandId);
    expect(sent2[0].messageId).toBe(sent2[1].messageId);

    // 3. `mode: "auto"` with an active run: `steer_active` times out (transport failure).
    //    Hub retries with the SAME commandId and NEVER switches to `${baseCmdId}_q` (`queue_after_active`).
    const runningRow = { ...vm.threads.get(tid)!, activeRunId: "run-active-3", status: "running" };
    vm.pushShellUpdate(runningRow);
    const proj3 = vm.projections.get(tid) as { thread: Record<string, unknown>; runs: Array<Record<string, unknown>> };
    proj3.thread = runningRow;
    proj3.runs.push({ id: "run-active-3", ordinal: 3, status: "running", mode: "normal", requestedAt: new Date().toISOString() });
    await Bun.sleep(20);

    const before3 = msgDispatches().length;
    vm.onMessageDispatch = () => "drop";
    const send3 = await mcp.callTool("t3_thread_send", {
      threadId: tid,
      message: "Steer while overloaded",
      mode: "auto",
      clientRequestId: "steer-timeout-3",
    });
    expect(send3.result?.isError).toBe(true);
    const sent3 = msgDispatches().slice(before3);
    expect(sent3).toHaveLength(2);
    expect(sent3.every((d) => d.commandId === "cmd_steer-timeout-3")).toBe(true);
    expect(sent3.every((d) => (d.dispatchMode as { type?: string })?.type === "steer_active")).toBe(true);
    expect(sent3.some((d) => String(d.commandId).endsWith("_q"))).toBe(false);

    // 4. Caller retries `steer-timeout-3` after the message finally landed late on the VM:
    //    deterministic messageId + commandId detects it in projection and returns success without duplicating.
    const lateMsgId = String(sent3[0].messageId);
    const p3 = vm.projections.get(tid) as { messages: Array<Record<string, unknown>> };
    p3.messages.push({ id: lateMsgId, role: "user", text: "Steer while overloaded", createdAt: new Date().toISOString() });
    const before4 = msgDispatches().length;
    const send3Retry = await mcp.callTool("t3_thread_send", {
      threadId: tid,
      message: "Steer while overloaded",
      mode: "auto",
      clientRequestId: "steer-timeout-3",
    });
    expect(send3Retry.result?.isError).toBeFalsy();
    expect(send3Retry.parsedText.accepted).toBe(true);
    expect(send3Retry.parsedText.messageId).toBe(lateMsgId);
    expect(msgDispatches().length - before4).toBe(1);

    // 5. `mode: "auto"` when VM explicitly rejects `steer_active` (NOT a timeout):
    //    Hub falls back to `queue_after_active` with `${baseCmdId}_q` and succeeds.
    const before5 = msgDispatches().length;
    vm.onMessageDispatch = (payload) => {
      if ((payload.dispatchMode as { type?: string })?.type === "steer_active") {
        return { fail: "Active run cannot be steered" };
      }
      return undefined;
    };
    const send5 = await mcp.callTool("t3_thread_send", {
      threadId: tid,
      message: "Queue when steer refused",
      mode: "auto",
      clientRequestId: "steer-refused-5",
    });
    expect(send5.result?.isError).toBeFalsy();
    expect(send5.parsedText.accepted).toBe(true);
    expect(send5.parsedText.delivery).toBe("queued");
    const sent5 = msgDispatches().slice(before5);
    expect(sent5).toHaveLength(2);
    expect(sent5[0].commandId).toBe("cmd_steer-refused-5");
    expect((sent5[0].dispatchMode as { type?: string })?.type).toBe("steer_active");
    expect(sent5[1].commandId).toBe("cmd_steer-refused-5_q");
    expect((sent5[1].dispatchMode as { type?: string })?.type).toBe("queue_after_active");
    vm.onMessageDispatch = undefined;
  });

  test("upsize keeps t3_thread_wait preparing, and pause reasons are exposed with a synthetic mid-run reply", async () => {
    const dir = makeTempDir();
    const cfg = makeHubConfig(dir);
    const vm = startFakeVm("pause-reasons");
    cleanups.push(() => vm.server.stop(true));
    const boat = new MiniBoatClient();
    boat.upstreamBaseUrl = vm.baseUrl;
    const handle = createSentinelServer(cfg, boat, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const base = `http://127.0.0.1:${handle.server.port}`;
    const ownerToken = await pairOwnerClient(base, cfg);
    const peer = await linkPeerViaOAuth(base, cfg.hub!.host, ownerToken, "full-access", "Pause Reason Coordinator");
    const mcp = makeMcpCaller(base, cfg.hub!.host, peer.accessToken);

    const projectId = String((await mcp.callTool("t3_project_list")).parsedText.projects[0].id);
    const launch = await mcp.callTool("t3_thread_launch", {
      projectId,
      title: "Pause reason worker",
      message: "Work until interrupted",
      delegatedFrom: { environmentId: "env-mac", threadId: "coordinator", title: "Coordinator" },
    });
    expect(launch.result?.isError).toBeFalsy();
    const tid = String(launch.parsedText.threadId);
    await waitFor(() => vm.threads.has(tid));
    const sandboxId = handle.state.listHubSandboxes()[0].sandboxId;
    await waitFor(() =>
      (handle.hub as unknown as { threadShells: Map<string, Record<string, unknown>> }).threadShells.get(tid)?.status === "running",
    );

    // Keep the resize in its resume window. While it is there, waiters must see preparation, never
    // the transient sleeping/interrupted state of the old run.
    let releaseResume!: () => void;
    boat.resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    const continuationRunId = "run-upsize-continuation";
    vm.onMessageDispatch = (payload) => {
      if (String(payload.commandId ?? "").startsWith("cmd_upsize_continue_")) {
        const now = new Date().toISOString();
        const proj = vm.projections.get(tid);
        if (proj) {
          proj.thread = { ...(proj.thread as Record<string, unknown>), status: "running", activeRunId: continuationRunId, updatedAt: now };
          proj.runs = [
            { id: continuationRunId, ordinal: 2, status: "running", mode: "normal", requestedAt: now, startedAt: now, completedAt: null },
          ];
        }
      }
      return undefined;
    };
    const upsizePromise = handle.hub!.upsizeHubSandbox(sandboxId, "xlarge", { trigger: "test-upsize" });
    await waitFor(() => handle.state.getHubSandbox(sandboxId)?.phase === "sleeping");
    expect(handle.state.getHubSandbox(sandboxId)?.sleepReason).toBe("Scaling VM from 2gb to xlarge (test-upsize)");

    const waitDuringUpsize = await mcp.callTool("t3_thread_wait", { threadId: tid, timeoutMs: 350 });
    expect(waitDuringUpsize.result?.isError).toBeFalsy();
    expect(waitDuringUpsize.parsedText).toMatchObject({ timedOut: true, status: "preparing" });
    expect(waitDuringUpsize.parsedText.status).not.toBe("interrupted");

    const continuedWaitPromise = mcp.callTool("t3_thread_wait", {
      threadId: tid,
      timeoutMs: 5_000,
      untilDelegatedWorkSettled: true,
    });
    releaseResume();
    boat.resumeGate = null;
    const upsizeResult = await upsizePromise;
    expect(upsizeResult.ok).toBe(true);
    expect(vm.dispatches.some((d) => String(d.commandId ?? "").startsWith("cmd_upsize_continue_"))).toBe(true);
    vm.setThreadCompleted(tid, "Continued after resize", continuationRunId);
    const continuedWait = await continuedWaitPromise;
    expect(continuedWait.result?.isError).toBeFalsy();
    expect(continuedWait.parsedText).toMatchObject({ timedOut: false, status: "completed" });
    vm.onMessageDispatch = undefined;

    // Now pause a genuinely active turn. The cached projection still says `running`, but MCP must
    // normalize it to interrupted and add an assistant reply explaining the pause to the coordinator.
    const midRunId = "run-paused-mid-turn";
    const nowRunning = new Date().toISOString();
    const existing = vm.projections.get(tid)!;
    const runningRow = {
      ...(vm.threads.get(tid) as Record<string, unknown>),
      status: "running",
      activeRunId: midRunId,
      updatedAt: nowRunning,
    };
    existing.thread = runningRow;
    existing.runs = [
      { id: midRunId, ordinal: 3, status: "running", mode: "normal", requestedAt: nowRunning, startedAt: nowRunning, completedAt: null },
    ];
    vm.pushShellUpdate(runningRow);
    const unreachableReason = "T3 server inside the VM became unreachable (watchdog backstop)";
    await handle.hub!.handleWatchdogEvent({
      slot: `hub:${sandboxId}`,
      sandboxId,
      event: "idle",
      detail: { reason: "t3-unreachable" },
    });
    expect(handle.state.getHubSandbox(sandboxId)?.sleepReason).toBe(unreachableReason);

    const pausedRead = await mcp.callTool("t3_thread_read", { threadId: tid, view: "messages" });
    expect(pausedRead.result?.isError).toBeFalsy();
    expect(pausedRead.parsedText.thread.status).toBe("interrupted");
    expect(pausedRead.parsedText.thread.sandbox).toMatchObject({
      sandboxId,
      pauseReason: unreachableReason,
      step: `Sleeping (${unreachableReason})`,
    });
    const pauseNotice = (pausedRead.parsedText.items as Array<Record<string, unknown>>).find((item) =>
      String(item.itemId).startsWith("hub-pause-notice:"),
    );
    expect(pauseNotice).toBeTruthy();
    expect(pauseNotice).toMatchObject({
      type: "assistant_message",
      runId: midRunId,
      status: "completed",
      title: "Sandbox paused",
      visibility: "local",
    });
    expect(String(pauseNotice!.text)).toContain(unreachableReason);
    expect(String(pauseNotice!.text)).toContain("send a message to wake it and continue");

    const pausedList = await mcp.callTool("t3_thread_list", { allProjects: true, titleContains: "Pause reason" });
    const listed = (pausedList.parsedText.threads as Array<Record<string, unknown>>).find((t) => t.threadId === tid)!;
    expect(listed.sandbox).toMatchObject({ pauseReason: unreachableReason, step: `Sleeping (${unreachableReason})` });

    // A pause after a clean completion must never clobber the real final assistant answer.
    await handle.hub!.wakeHubSandbox(sandboxId);
    expect(handle.state.getHubSandbox(sandboxId)?.sleepReason ?? null).toBeNull();
    vm.setThreadCompleted(tid, "REAL FINAL ANSWER", "run-completed-cleanly");
    await handle.hub!.handleWatchdogEvent({ slot: `hub:${sandboxId}`, sandboxId, event: "idle" });
    const completedReason = "Paused after inactivity (idle timeout)";
    const completedRead = await mcp.callTool("t3_thread_read", { threadId: tid, view: "messages" });
    expect(completedRead.result?.isError).toBeFalsy();
    expect(completedRead.parsedText.thread.status).toBe("completed");
    expect(completedRead.parsedText.thread.sandbox).toMatchObject({
      pauseReason: completedReason,
      step: `Sleeping (${completedReason})`,
    });
    const completedItems = completedRead.parsedText.items as Array<Record<string, unknown>>;
    expect(completedItems.some((item) => String(item.itemId).startsWith("hub-pause-notice:"))).toBe(false);
    const assistantTexts = completedItems.filter((item) => item.type === "assistant_message").map((item) => String(item.text));
    expect(assistantTexts.at(-1)).toContain("REAL FINAL ANSWER");

    if (t3Contracts?.exported("OrchestratorMcpThreadReadResult")) {
      for (const payload of [pausedRead.parsedText, completedRead.parsedText]) {
        const decoded = t3Contracts.decodeWith("OrchestratorMcpThreadReadResult", payload);
        expect(decoded.error ?? "").toBe("");
      }
    }
  });
});

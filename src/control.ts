import type { AgentConfigSync } from "./agent-config-sync.ts";
import { extractBearer, safeEqual } from "./auth.ts";
import type { BoatOAuthManager } from "./boat-oauth.ts";
import { DEFAULT_MAX_PARKED_SANDBOXES, DEFAULT_PARKED_TTL_HOURS, isKlavGitRemoteAllowed, resolveKlavRouting, effectiveSecretsMode, secretsModeStatus, type SentinelConfig } from "./config.ts";
import type { DashboardAuth } from "./dashboard-auth.ts";
import type { EnvironmentRuntime } from "./environment.ts";
import type { HubServer } from "./hub.ts";
import { isValidWrappedBackfillId, validateWrappedHistory } from "./hub-wrapped.ts";
import type { JobManager } from "./jobs.ts";
import type { LifecycleManager, WatchdogEventPayload } from "./lifecycle.ts";
import { PROVIDER_INSTANCE_ID_RE } from "./provider-sessions.ts";
import type { SlotProxy } from "./proxy.ts";
import {
  CloudflareAccessVerifier,
  ROBOTS_TXT,
  applySecurityHeaders,
  clientIpFromRequest,
  rateLimitedResponse,
  type AuthRateLimiter,
} from "./security.ts";
import { gitCheckoutFingerprint, sanitizeGitCheckoutOutcome } from "./repo-sync.ts";
import { buildAutoProjectConfig, countsTowardHubLimit, hubSandboxStatus, type HubGitCheckoutRecord, type HubSandboxRecord, type StateStore } from "./state.ts";
import type { SelfUpdater } from "./self-update.ts";

export type ControlEnvironment = EnvironmentRuntime;

type WatchdogRequest = WatchdogEventPayload & { envId?: unknown };

async function readIngressWatchdog(req: Request): Promise<WatchdogRequest | Response> {
  const maxBytes = 128 * 1024;
  const tooLarge = () => Response.json({ error: "watchdog_body_too_large" }, { status: 413 });
  const invalid = () => Response.json({ error: "invalid_watchdog_body" }, { status: 400 });
  if (Number(req.headers.get("content-length")) > maxBytes) return tooLarge();
  if (!req.body) return invalid();
  const reader = req.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      if (length + part.value.byteLength > maxBytes) {
        await reader.cancel();
        return tooLarge();
      }
      bytes.set(part.value, length);
      length += part.value.byteLength;
    }
    const payload = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length))) as Partial<WatchdogRequest> | null;
    if (typeof payload?.slot !== "string" || typeof payload.sandboxId !== "string" || typeof payload.event !== "string") {
      return invalid();
    }
    return payload as WatchdogRequest;
  } catch {
    return invalid();
  } finally {
    reader.releaseLock();
  }
}

const ENV_BODY_EXACT_ENDPOINTS = new Set([
  "/api/spawn",
  "/api/bake",
  "/api/wake",
  "/api/sleep",
  "/api/reset",
  "/api/pair",
  "/api/token",
  "/api/projects",
  "/api/revoke",
  "/api/forget-session",
  "/api/usage/backfill",
  "/api/wrapped/backfill",
  "/api/boat/oauth/start",
  "/api/boat/oauth/org",
  "/api/boat/oauth/disconnect",
]);

function acceptsEnvironmentBody(method: string, path: string): boolean {
  if (method === "POST" && ENV_BODY_EXACT_ENDPOINTS.has(path)) return true;
  if (method === "POST" && /^\/api\/hub\/sandboxes\/[^/]+\/resize$/.test(path)) return true;
  if (method === "DELETE" && /^\/api\/projects\/[^/]+$/.test(path)) return true;
  return false;
}

const CHECKOUT_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The API projection of a stored checkout: no metadata, ids, paths, URLs, command output or project payload. */
function presentGitCheckout(record: HubGitCheckoutRecord | undefined, expectedFingerprint: string) {
  if (!record || record.fingerprint !== expectedFingerprint) return null;
  const outcome = sanitizeGitCheckoutOutcome(record);
  if (!outcome || !CHECKOUT_AT_RE.test(record.at)) return null;
  return {
    status: outcome.status,
    reason: outcome.reason,
    at: record.at,
    ...(outcome.sha ? { sha: outcome.sha } : {}),
  };
}

/**
 * Control plane served on `https://ctrl.<domain>`:
 * - `/internal/watchdog`: authenticated with per-sandbox `watchdogSecret` (never shared across VMs!)
 * - `/api/*`: authenticated strictly via `Authorization: Bearer <controlSecret>` header (no query tokens)
 * - `/api/jobs/:id`: poll async spawn/bake/wake/reset jobs without hitting HTTP timeouts
 * - `/`: mobile-first dashboard
 */
export interface ControlPlaneOptions {
  config: SentinelConfig;
  state: StateStore;
  lifecycle: LifecycleManager;
  proxy: SlotProxy;
  jobs: JobManager;
  hub?: HubServer;
  rateLimiter?: AuthRateLimiter;
  boatOAuth?: BoatOAuthManager;
  dashboardAuth?: DashboardAuth;
  selfUpdater?: SelfUpdater;
  agentConfigSync?: AgentConfigSync;
  environments?: Map<string, ControlEnvironment>;
  boatOAuthByEnv?: Map<string, BoatOAuthManager>;
}

export class ControlPlane {
  private readonly cfAccess?: CloudflareAccessVerifier;
  private readonly environments: Map<string, ControlEnvironment>;
  private readonly defaultEnvironmentId: string;
  private readonly config: SentinelConfig;
  private readonly state: StateStore;
  private readonly lifecycle: LifecycleManager;
  private readonly proxy: SlotProxy;
  private readonly jobs: JobManager;
  private readonly hub?: HubServer;
  private readonly rateLimiter?: AuthRateLimiter;
  private readonly boatOAuth?: BoatOAuthManager;
  private readonly dashboardAuth?: DashboardAuth;
  private readonly selfUpdater?: SelfUpdater;
  private readonly agentConfigSync?: AgentConfigSync;
  private readonly boatOAuthByEnv?: Map<string, BoatOAuthManager>;

  constructor(options: ControlPlaneOptions) {
    const {
      config,
      state,
      lifecycle,
      proxy,
      jobs,
      hub,
      rateLimiter,
      boatOAuth,
      dashboardAuth,
      selfUpdater,
      agentConfigSync,
      environments,
      boatOAuthByEnv,
    } = options;
    this.config = config;
    this.state = state;
    this.lifecycle = lifecycle;
    this.proxy = proxy;
    this.jobs = jobs;
    this.hub = hub;
    this.rateLimiter = rateLimiter;
    this.boatOAuth = boatOAuth;
    this.dashboardAuth = dashboardAuth;
    this.selfUpdater = selfUpdater;
    this.agentConfigSync = agentConfigSync;
    this.boatOAuthByEnv = boatOAuthByEnv;
    this.environments =
      environments ??
      new Map([
        [
          "default",
          {
            id: "default",
            label: config.hub?.label ?? "Boat",
            host: config.hub?.host ?? null,
            isDefault: true,
            config,
            state,
            lifecycle,
            proxy,
            provider: lifecycle.getProvider(),
            hub,
          },
        ],
      ]);
    this.defaultEnvironmentId = Array.from(this.environments.values()).find((env) => env.isDefault)?.id ?? Array.from(this.environments.keys())[0];
    if (config.security?.cloudflareAccess) {
      this.cfAccess = new CloudflareAccessVerifier(config.security.cloudflareAccess);
    }
  }

  async handle(req: Request, watchdogEnvironmentId?: string): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const ip = clientIpFromRequest(req);

    if (req.method === "GET" && path === "/robots.txt") {
      return applySecurityHeaders(new Response(ROBOTS_TXT, { headers: { "content-type": "text/plain; charset=utf-8" } }));
    }

    if (req.method === "GET" && path === "/health") {
      return applySecurityHeaders(Response.json({ ok: true, secretsMode: effectiveSecretsMode(this.config) }));
    }

    // Per-sandbox watchdog callback (validates against THAT slot or hub sandbox's unique secret!)
    if (req.method === "POST" && path === "/internal/watchdog") {
      const watchdogClient = watchdogEnvironmentId ? `${watchdogEnvironmentId}:${ip}` : ip;
      if (this.rateLimiter) {
        const limit = this.rateLimiter.check("watchdog", watchdogClient, 20, 5 * 60_000);
        if (!limit.allowed) return rateLimitedResponse(limit.retryAfterSecs);
      }
      const token = extractBearer(req.headers);
      if (!token) {
        this.rateLimiter?.recordFailure("watchdog", watchdogClient, 5 * 60_000);
        return applySecurityHeaders(Response.json({ error: "unauthorized" }, { status: 401 }));
      }

      const payload = watchdogEnvironmentId ? await readIngressWatchdog(req) : await req.json() as WatchdogRequest;
      if (payload instanceof Response) return applySecurityHeaders(payload);
      const explicitEnvId = typeof payload.envId === "string" && payload.envId.trim() ? payload.envId.trim() : null;
      if (explicitEnvId && !this.environments.has(explicitEnvId)) {
        return applySecurityHeaders(Response.json({ error: `Unknown environment: ${explicitEnvId}` }, { status: 400 }));
      }
      if (watchdogEnvironmentId && ((explicitEnvId && explicitEnvId !== watchdogEnvironmentId) || !payload.slot?.startsWith("hub:"))) {
        return applySecurityHeaders(Response.json({ error: "unauthorized" }, { status: 401 }));
      }
      const target = watchdogEnvironmentId ?? explicitEnvId;
      const candidates = target ? [this.environments.get(target)].filter((env) => env !== undefined) : Array.from(this.environments.values());

      if (payload.slot?.startsWith("hub:")) {
        for (const env of candidates) {
          const sb = env.state.getHubSandbox(payload.sandboxId);
          if (!env.hub || !sb || !sb.watchdogSecret || !safeEqual(token, sb.watchdogSecret)) continue;
          this.rateLimiter?.recordSuccess("watchdog", watchdogClient);
          const ack = env.hub.watchdogEventAck(payload);
          void env.hub.handleWatchdogEvent(payload).catch((err) => {
            console.error("[control] hub watchdog event failed:", err);
          });
          return applySecurityHeaders(Response.json({ accepted: true, ...ack }));
        }
        this.rateLimiter?.recordFailure("watchdog", watchdogClient, 5 * 60_000);
        return applySecurityHeaders(Response.json({ error: "unauthorized" }, { status: 401 }));
      }

      for (const env of candidates) {
        const slot = env.state.getSlot(payload.slot);
        if (!slot || !slot.watchdogSecret || slot.sandboxId !== payload.sandboxId || !safeEqual(token, slot.watchdogSecret)) continue;
        this.rateLimiter?.recordSuccess("watchdog", watchdogClient);
        void env.lifecycle.handleWatchdogEvent(payload).catch((err) => {
          console.error("[control] watchdog event failed:", err);
        });
        return applySecurityHeaders(Response.json({ accepted: true }));
      }
      this.rateLimiter?.recordFailure("watchdog", watchdogClient, 5 * 60_000);
      return applySecurityHeaders(Response.json({ error: "unauthorized" }, { status: 401 }));
    }

    // Optional origin-side Cloudflare Access JWT verification for Dashboard & Control API
    // (loopback CLI calls from 127.0.0.1 / ::1 stay exempt so local `sentinel status/bake/pair` always work!)
    if (this.cfAccess && !isLoopbackHost(req.headers.get("host"))) {
      const verified = await this.cfAccess.verifyRequest(req);
      if (!verified.ok) {
        return applySecurityHeaders(
          Response.json({ error: "cloudflare_access_required", detail: verified.reason }, { status: 403 }),
        );
      }
    }

    if (req.method === "GET" && path === "/auth/boat/callback") {
      const oauthState = url.searchParams.get("state");
      const callbackOAuth =
        (oauthState ? Array.from(this.boatOAuthByEnv?.values() ?? []).find((manager) => manager.hasPendingState(oauthState)) : undefined) ??
        this.boatOAuth;
      if (!callbackOAuth) {
        return applySecurityHeaders(new Response("Sign in with Boat is not configured on this Sentinel.", { status: 400 }));
      }
      try {
        await callbackOAuth.completeCallback({
          code: url.searchParams.get("code"),
          state: url.searchParams.get("state"),
          error: url.searchParams.get("error"),
          errorDescription: url.searchParams.get("error_description"),
        });
        return applySecurityHeaders(Response.redirect(`${url.origin}/?boat_oauth=connected`, 302));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return applySecurityHeaders(
          Response.redirect(`${url.origin}/?boat_oauth_error=${encodeURIComponent(msg.slice(0, 200))}`, 302),
        );
      }
    }

    if (req.method === "GET" && path === "/") {
      return applySecurityHeaders(
        new Response(renderDashboardHtml(this.config), {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
        { isHtml: true },
      );
    }

    // Better Auth + SQLite routes for dashboard login (Sign in with Boat + Email/Password + sessions)
    if (path === "/api/auth" || path.startsWith("/api/auth/")) {
      if (!this.dashboardAuth) {
        return applySecurityHeaders(Response.json({ error: "dashboard_auth_disabled" }, { status: 404 }));
      }
      return applySecurityHeaders(await this.dashboardAuth.handle(req));
    }

    // Public non-secret dashboard auth state (tells the UI whether to show login vs signed-in bar)
    if (req.method === "GET" && path === "/api/dashboard-auth") {
      if (!this.dashboardAuth) {
        return applySecurityHeaders(
          Response.json({ enabled: false, boatOAuthEnabled: Boolean(this.boatOAuth), hasOwner: false, allowSignUp: false, user: null }),
        );
      }
      return applySecurityHeaders(Response.json(await this.dashboardAuth.getStatus(req.headers)));
    }

    // Control API: accepts Bearer `<controlSecret>` (CLI/MCP) OR a valid Better Auth HttpOnly session cookie
    if (path.startsWith("/api/")) {
      if (this.rateLimiter) {
        const limit = this.rateLimiter.check("ctrl-api", ip, 10, 5 * 60_000);
        if (!limit.allowed) return rateLimitedResponse(limit.retryAfterSecs);
      }
      const token = extractBearer(req.headers);
      const bearerOk = Boolean(token && safeEqual(token, this.config.controlSecret));
      const sessionUser = !bearerOk && this.dashboardAuth ? await this.dashboardAuth.getSessionUser(req.headers) : null;
      if (!bearerOk && !sessionUser) {
        this.rateLimiter?.recordFailure("ctrl-api", ip, 5 * 60_000);
        return applySecurityHeaders(Response.json({ error: "unauthorized" }, { status: 401 }));
      }
      this.rateLimiter?.recordSuccess("ctrl-api", ip);
      return applySecurityHeaders(await this.handleApi(req, url, path));
    }

    return applySecurityHeaders(new Response("Not found", { status: 404 }));
  }

  private async handleApi(req: Request, url: URL, path: string): Promise<Response> {
    try {
      const selected = await this.selectEnvironment(req, url);
      if ("response" in selected) return selected.response;
      const env = selected.env;
      const config = env.config;
      const state = env.state;
      const lifecycle = env.lifecycle;
      const proxy = env.proxy;
      const hub = env.hub;
      const envBoatOAuth = this.boatOAuthFor(env);
      if (req.method === "GET" && path === "/api/status") {
        const slots = state.listSlots().map((s) => ({
          name: s.name,
          label: s.label,
          url: `https://${s.name}.${config.domain}`,
          phase: s.phase,
          generation: s.generation,
          project: s.project,
          snapshot: s.snapshot,
          sandboxId: s.sandboxId,
          klavAgent: s.klavAgentName,
          pairedClients: s.clients.map((c) => ({ id: c.id, label: c.label, pairedAt: c.pairedAt })),
          createdAt: s.createdAt,
          lastHeartbeatAt: s.lastHeartbeatAt,
          sleepingSince: s.sleepingSince,
          lastError: s.lastError,
        }));
        const allProjects = state.getAllProjects(config);
        const hubState = state.getHub();
        const projects = Object.entries(allProjects).map(([name, p]) => {
          const bake = state.getBake(name);
          const gitProfile = config.klav?.mode === "proxy" ? resolveKlavRouting(config.klav, p.klav).gitProfile : null;
          const hubProjectId = hubState?.projectIds[name];
          const checkoutFingerprint = hubProjectId
            ? gitCheckoutFingerprint({
                projectKey: name,
                projectId: hubProjectId,
                repo: p.repo,
                workdir: p.workdir,
                gitProfile: gitProfile ?? null,
                syncEnabled: p.syncToRemoteOnStart !== false,
              })
            : null;
          const checkout = hubProjectId && checkoutFingerprint
            ? presentGitCheckout(hubState?.projectGitCheckouts?.[hubProjectId], checkoutFingerprint)
            : null;
          return {
            name,
            repo: p.repo ?? null,
            workdir: p.workdir,
            size: p.size ?? config.boat.defaultSize,
            snapshot: p.snapshot,
            gitProfile: gitProfile && isKlavGitRemoteAllowed(config.klav, p.repo)
              ? gitProfile : null,
            lastGitCheckout: checkout,
            klavProject: p.klav?.project ?? (p.klav?.profiles ? p.klav.profiles.join(",") : null),
            dynamic: !Object.prototype.hasOwnProperty.call(config.projects, name),
            lastBakeAt: bake?.bakedAt ?? null,
            t3Version: bake?.t3Version ?? null,
          };
        });
        const baseBake = state.getBake("base");
        const hubSandboxes = state.listHubSandboxes();
        const hubInfo =
          config.hub && hub && hubState
            ? {
                url: hub.publicOrigin,
                label: hubState.label,
                environmentId: hubState.environmentId,
                maxSandboxes: config.hub.maxSandboxes,
                maxParkedSandboxes: config.hub.maxParkedSandboxes ?? DEFAULT_MAX_PARKED_SANDBOXES,
                parkedTtlHours: config.boat.parkedTtlHours ?? DEFAULT_PARKED_TTL_HOURS,
                pairedClients: hubState.clients.map((c) => ({ id: c.id, label: c.label, pairedAt: c.pairedAt })),
                activeCount: hubSandboxes.filter((sb) => countsTowardHubLimit(sb)).length,
                parkedCount: hubSandboxes.filter(isParkedHubSandbox).length,
                expiredUsage: hub?.expiredUsage(),
                sandboxes: hubSandboxes.map((sb) => ({
                  ...hubSandboxStatus(sb),
                  usage: hub?.usageStatus(sb),
                  klavAgent: sb.klavAgentName,
                  sleepingSince: sb.sleepingSince,
                  sleepReason: sb.sleepReason ?? null,
                })),
              }
            : null;
        const provider = lifecycle.getProvider();
        const secretsMode = effectiveSecretsMode(config);
        return Response.json({
          activeEnvironmentId: env.id,
          gitProxy: config.klav?.mode === "proxy" ? { defaultProfile: config.klav.gitProfile ?? null } : null,
          environments: this.environmentSummary(),
          secretsMode,
          secrets: secretsModeStatus(config),
          provider: {
            name: provider.name,
            capabilities: Array.from(provider.capabilities),
          },
          t3: config.t3,
          defaultSize: config.boat.defaultSize,
          wakePolicy: config.wakePolicy,
          baseSnapshot: {
            name: config.boat.baseSnapshot,
            lastBakeAt: baseBake?.bakedAt ?? null,
            t3Version: baseBake?.t3Version ?? null,
            syncHash: baseBake?.syncManifest?.rootHash ? baseBake.syncManifest.rootHash.slice(0, 12) : null,
            syncedFileCount: baseBake?.syncManifest ? Object.keys(baseBake.syncManifest.files).length : 0,
          },
          boatOAuth: this.boatOAuthFor(env)?.getStatus() ?? { configured: false, connected: false },
          mcpProxy: config.mcpProxy
            ? { host: config.mcpProxy.host, servers: Object.keys(config.mcpProxy.servers).sort() }
            : null,
          selfUpdate: this.selfUpdater ? this.selfUpdater.getStatus() : null,
          agentConfigSync: this.agentConfigSync ? this.agentConfigSync.getStatus() : null,
          ...(hubInfo ? { hub: hubInfo } : {}),
          slots,
          projects,
          pendingDeletes: state.listPendingDeletes().length,
        });
      }

      if (req.method === "GET" && path === "/api/rescues") {
        const rescue = hub?.workRescue;
        return Response.json({ rescues: rescue ? rescue.list().map((r) => ({ ...r, bundle: rescue.bundlePath(r.sandboxId) })) : [] });
      }

      if (req.method === "GET" && path === "/api/self-update") {
        return Response.json(this.selfUpdater ? this.selfUpdater.getStatus() : { enabled: false });
      }

      if (req.method === "POST" && path === "/api/self-update/check") {
        if (!this.selfUpdater) return Response.json({ ok: false, error: "self_update_unavailable" }, { status: 400 });
        return Response.json({ ok: true, ...(await this.selfUpdater.check()) });
      }

      if (req.method === "POST" && path === "/api/self-update/apply") {
        if (!this.selfUpdater) return Response.json({ ok: false, error: "self_update_unavailable" }, { status: 400 });
        const body = (await req.json().catch(() => ({}))) as { force?: boolean };
        const result = await this.selfUpdater.apply({ force: body.force === true });
        return Response.json(result, { status: result.ok ? 200 : 400 });
      }

      if (req.method === "GET" && path === "/api/jobs") {
        return Response.json({ jobs: this.jobs.list() });
      }

      const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(path);
      if (req.method === "GET" && jobMatch) {
        const job = this.jobs.get(jobMatch[1]);
        if (!job) return Response.json({ error: "job_not_found" }, { status: 404 });
        return Response.json(job);
      }

      if (req.method === "POST" && path === "/api/spawn") {
        const body = (await req.json()) as {
          project: string;
          slot?: string;
          replace?: boolean;
          prompt?: string;
          title?: string;
          provider?: string;
          model?: string;
          runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
          idempotencyKey?: string;
          async?: boolean;
        };
        const runSpawn = async () => {
          const res = await lifecycle.spawn(body.project, {
            slot: body.slot,
            replace: body.replace,
            prompt: body.prompt,
            title: body.title,
            provider: body.provider,
            model: body.model,
            runtimeMode: body.runtimeMode,
          });
          return {
            ok: true,
            slot: res.slot.name,
            label: res.slot.label,
            url: `https://${res.slot.name}.${config.domain}`,
            sandboxId: res.slot.sandboxId,
            project: res.slot.project,
            klavAgent: res.slot.klavAgentName,
            projectId: res.projectId,
            threadId: res.threadId,
            launchError: res.launchError,
          };
        };

        const isAsync = body.async === true || url.searchParams.get("async") === "1";
        if (isAsync) {
          const job = this.jobs.start("spawn", runSpawn, body.idempotencyKey, env.id);
          return Response.json({ ok: true, jobId: job.id, status: job.status }, { status: 202 });
        }
        return Response.json(await runSpawn());
      }

      if (req.method === "POST" && path === "/api/bake") {
        const body = (await req.json()) as { target: string; backend?: unknown; async?: boolean; idempotencyKey?: string };
        let bakeOptions: { backend: string } | undefined;
        if (body.backend !== undefined) {
          if (typeof body.backend !== "string" || !body.backend.trim()) {
            return Response.json({ ok: false, error: '"backend" must be a non-empty string' }, { status: 400 });
          }
          bakeOptions = { backend: body.backend.trim() };
          // Refused here rather than in a job that fails later
          lifecycle.assertBakeBackend(bakeOptions.backend);
        }
        const isAsync = body.async === true || url.searchParams.get("async") === "1";
        if (isAsync) {
          const job = this.jobs.start("bake", () => lifecycle.bake(body.target, bakeOptions), body.idempotencyKey, env.id);
          return Response.json({ ok: true, jobId: job.id, status: job.status }, { status: 202 });
        }
        const result = await lifecycle.bake(body.target, bakeOptions);
        return Response.json({ ok: true, target: body.target, ...result });
      }

      if (req.method === "POST" && path === "/api/wake") {
        const body = (await req.json()) as { slot: string; async?: boolean };
        if (body.async === true || url.searchParams.get("async") === "1") {
          const job = this.jobs.start("wake", async () => {
            const slot = await lifecycle.wake(body.slot);
            return { ok: true, slot: slot.name, phase: slot.phase };
          }, undefined, env.id);
          return Response.json({ ok: true, jobId: job.id, status: job.status }, { status: 202 });
        }
        const slot = await lifecycle.wake(body.slot);
        return Response.json({ ok: true, slot: slot.name, phase: slot.phase });
      }

      if (req.method === "POST" && path === "/api/sleep") {
        const body = (await req.json()) as { slot: string };
        const slot = await lifecycle.sleep(body.slot);
        return Response.json({ ok: true, slot: slot.name, phase: slot.phase });
      }

      if (req.method === "POST" && path === "/api/reset") {
        const body = (await req.json()) as { slot: string };
        if (hub && body.slot === "hub") {
          for (const sb of state.listHubSandboxes()) {
            await hub.destroyHubSandbox(sb.sandboxId, "api-reset-all");
          }
          return Response.json({ ok: true, slot: "hub", phase: "empty" });
        }
        if (hub && body.slot.startsWith("hub:")) {
          const sbId = body.slot.slice(4);
          await hub.destroyHubSandbox(sbId, "api-reset");
          return Response.json({ ok: true, slot: body.slot, phase: "empty" });
        }
        const slot = await lifecycle.destroy(body.slot, "api-reset");
        return Response.json({ ok: true, slot: slot.name, phase: slot.phase });
      }

      if (req.method === "POST" && path === "/api/usage/backfill") {
        if (!hub) return Response.json({ ok: false, error: "Hub is not enabled in sentinel.yaml" }, { status: 400 });
        let body: { async?: boolean; idempotencyKey?: string } = {};
        try {
          body = (await req.json()) as { async?: boolean; idempotencyKey?: string };
        } catch {
          body = {};
        }
        const run = () => hub.backfillSleepingUsage();
        if (body.async !== false) {
          const job = this.jobs.start("usage-backfill", run, body.idempotencyKey, env.id);
          return Response.json({ ok: true, jobId: job.id, status: job.status }, { status: 202 });
        }
        return Response.json(await run());
      }

      if (req.method === "POST" && path === "/api/wrapped/backfill") {
        if (!hub) return Response.json({ ok: false, error: "Hub is not enabled in sentinel.yaml" }, { status: 400 });
        let body: { id?: unknown; history?: unknown };
        try {
          body = (await req.json()) as { id?: unknown; history?: unknown };
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
        }
        const id = typeof body?.id === "string" ? body.id.trim() : "";
        if (!isValidWrappedBackfillId(id)) {
          return Response.json(
            { ok: false, error: 'Missing or invalid "id" (must be a safe non-empty slug)' },
            { status: 400 },
          );
        }
        const history = validateWrappedHistory(body?.history);
        if (!history) {
          return Response.json({ ok: false, error: 'Missing or invalid "history" WrappedHistory payload' }, { status: 400 });
        }
        return Response.json(hub.importWrappedBackfill(id, history));
      }

      if (req.method === "POST" && path === "/api/pair") {
        const body = (await req.json()) as { slot: string };
        if (body.slot === "hub") {
          if (!hub) return Response.json({ ok: false, error: "Hub is not enabled in sentinel.yaml" }, { status: 400 });
          const pair = hub.createPairingLink();
          return Response.json({ ok: true, slot: "hub", ...pair });
        }
        const pair = proxy.createPairingLink(body.slot);
        return Response.json({ ok: true, slot: body.slot, ...pair });
      }

      if (req.method === "POST" && path === "/api/token") {
        const body = (await req.json()) as { slot?: string; label?: string };
        const slot = body.slot ?? "hub";
        if (slot !== "hub") {
          return Response.json({ ok: false, error: "Machine tokens are currently supported for slot \"hub\" only." }, { status: 400 });
        }
        if (!hub || !config.hub) {
          return Response.json({ ok: false, error: "Hub is not enabled in sentinel.yaml" }, { status: 400 });
        }
        const minted = hub.mintClientToken(body.label ?? "machine");
        return Response.json({
          ok: true,
          slot: "hub",
          mcpUrl: `${hub.publicOrigin}/mcp`,
          ...minted,
        });
      }

      const resizeMatch = /^\/api\/hub\/sandboxes\/([^/]+)\/resize$/.exec(path);
      if (req.method === "POST" && resizeMatch) {
        if (!hub) return Response.json({ ok: false, error: "Hub is not enabled in sentinel.yaml" }, { status: 400 });
        const sandboxId = decodeURIComponent(resizeMatch[1]);
        let body: { size?: unknown; autoContinue?: unknown };
        try {
          body = (await req.json()) as { size?: unknown; autoContinue?: unknown };
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
        }
        const size = typeof body.size === "string" ? body.size.trim() : "";
        if (!size) {
          return Response.json({ ok: false, error: 'Missing or invalid required string "size"' }, { status: 400 });
        }
        if (body.autoContinue !== undefined && typeof body.autoContinue !== "boolean") {
          return Response.json({ ok: false, error: '"autoContinue" must be true or false' }, { status: 400 });
        }
        if (!state.getHubSandbox(sandboxId)) {
          return Response.json({ ok: false, error: `Hub sandbox "${sandboxId}" not found` }, { status: 404 });
        }
        const result = await hub.upsizeHubSandbox(sandboxId, size, {
          trigger: "control-api",
          autoContinue: body.autoContinue as boolean | undefined,
          force: true,
        });
        if (!result.ok && result.skipped === "not-found") {
          return Response.json({ ...result, error: result.error ?? `Hub sandbox "${sandboxId}" not found` }, { status: 404 });
        }
        return Response.json(result);
      }

      const growDiskMatch = /^\/api\/hub\/sandboxes\/([^/]+)\/grow-disk$/.exec(path);
      if (req.method === "POST" && growDiskMatch) {
        if (!hub) return Response.json({ ok: false, error: "Hub is not enabled in sentinel.yaml" }, { status: 400 });
        const sandboxId = decodeURIComponent(growDiskMatch[1]);
        let body: { diskGiB?: unknown } = {};
        const text = await req.text();
        if (text.trim()) {
          try {
            body = JSON.parse(text) as { diskGiB?: unknown };
          } catch {
            return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
          }
        }
        if (
          body.diskGiB !== undefined &&
          (typeof body.diskGiB !== "number" || !Number.isInteger(body.diskGiB) || body.diskGiB < 1 || body.diskGiB > 1024)
        ) {
          return Response.json({ ok: false, error: '"diskGiB" must be a whole number from 1 to 1024' }, { status: 400 });
        }
        if (!state.getHubSandbox(sandboxId)) {
          return Response.json({ ok: false, error: `Hub sandbox "${sandboxId}" not found` }, { status: 404 });
        }
        const result = await hub.growHubSandboxDisk(sandboxId, {
          trigger: "control-api",
          force: true,
          ...(body.diskGiB !== undefined ? { targetDiskGiB: body.diskGiB as number } : {}),
        });
        if (!result.ok && result.skipped === "not-found") {
          return Response.json({ ...result, error: result.error ?? `Hub sandbox "${sandboxId}" not found` }, { status: 404 });
        }
        return Response.json(result, { status: !result.ok && result.skipped === "unsupported-provider" ? 400 : 200 });
      }

      if (req.method === "POST" && path === "/api/projects") {
        const body = (await req.json()) as {
          repo: string;
          name?: string;
          workdir?: string;
          size?: string;
          klavProfiles?: string[];
          klavTtl?: string;
          klavAnthropicProfile?: string;
          klavOpenaiProfile?: string;
          klavGitProfile?: string;
          klavCliBindings?: unknown;
          git?: { userName?: string; userEmail?: string };
          defaultProvider?: string;
          defaultModel?: string;
          bake?: boolean;
        };
        const { name, project } = buildAutoProjectConfig(body, config.klav);
        const storedProject = state.addDynamicProject(name, project);
        hub?.notifyProjectAdded(name);
        if (body.bake !== false) {
          const job = this.jobs.start("bake", () => lifecycle.bake(name), undefined, env.id);
          return Response.json(
            { ok: true, name, project: storedProject, jobId: job.id, status: job.status },
            { status: 202 },
          );
        }
        return Response.json({ ok: true, name, project: storedProject });
      }

      const deleteProjMatch = /^\/api\/projects\/([^/]+)$/.exec(path);
      if (req.method === "DELETE" && deleteProjMatch) {
        const projName = decodeURIComponent(deleteProjMatch[1]);
        if (Object.prototype.hasOwnProperty.call(config.projects, projName)) {
          return Response.json(
            { ok: false, error: `Project "${projName}" is defined in sentinel.yaml and cannot be deleted dynamically.` },
            { status: 400 },
          );
        }
        const removedHubId = state.removeDynamicProject(projName);
        if (!removedHubId && !state.getAllProjects(config)[projName]) {
          return Response.json({ ok: false, error: `Dynamic project "${projName}" not found` }, { status: 404 });
        }
        if (removedHubId) {
          hub?.notifyProjectRemoved(removedHubId);
        }
        return Response.json({ ok: true, removed: projName });
      }

      if (req.method === "GET" && path === "/api/boat/oauth/status") {
        return Response.json(envBoatOAuth ? envBoatOAuth.getStatus() : { configured: false, connected: false });
      }

      if (req.method === "POST" && path === "/api/boat/oauth/start") {
        if (!envBoatOAuth) {
          return Response.json(
            { ok: false, error: "Sign in with Boat is not configured (set provider.type: boat-api and clientId)" },
            { status: 400 },
          );
        }
        const { url: authorizeUrl, state } = envBoatOAuth.createAuthorizeUrl();
        return Response.json({ ok: true, url: authorizeUrl, state });
      }

      if (req.method === "POST" && path === "/api/boat/oauth/org") {
        if (!envBoatOAuth) return Response.json({ ok: false, error: "Sign in with Boat is not configured" }, { status: 400 });
        const body = (await req.json()) as { org?: string | null };
        const status = envBoatOAuth.setActiveOrg(typeof body.org === "string" ? body.org : null);
        return Response.json({ ok: true, boatOAuth: status });
      }

      if (req.method === "POST" && path === "/api/boat/oauth/disconnect") {
        if (!envBoatOAuth) return Response.json({ ok: false, error: "Sign in with Boat is not configured" }, { status: 400 });
        await envBoatOAuth.disconnect();
        return Response.json({ ok: true, boatOAuth: envBoatOAuth.getStatus() });
      }

      if (req.method === "POST" && path === "/api/forget-session") {
        const body = (await req.json()) as { instanceId?: unknown };
        const instanceId = typeof body.instanceId === "string" ? body.instanceId.trim() : "";
        if (!PROVIDER_INSTANCE_ID_RE.test(instanceId)) {
          return Response.json({ ok: false, error: "Invalid provider instance ID" }, { status: 400 });
        }
        const { removed } = lifecycle.providerSessions.forget(instanceId);
        return Response.json({ ok: true, instanceId, removed });
      }

      if (req.method === "POST" && path === "/api/revoke") {
        const body = (await req.json()) as { slot: string; clientId?: string };
        if (body.slot === "hub") {
          const hub = state.updateHub((h) => {
            h.clients = body.clientId ? h.clients.filter((c) => c.id !== body.clientId) : [];
          });
          return Response.json({ ok: true, slot: "hub", pairedClients: hub.clients.length });
        }
        const slot = state.updateSlot(body.slot, (s) => {
          s.clients = body.clientId ? s.clients.filter((c) => c.id !== body.clientId) : [];
        });
        return Response.json({ ok: true, slot: slot.name, pairedClients: slot.clients.length });
      }

      return Response.json({ error: "not_found" }, { status: 404 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Response.json({ ok: false, error: msg }, { status: 400 });
    }
  }

  private async selectEnvironment(req: Request, url: URL): Promise<{ env: ControlEnvironment } | { response: Response }> {
    const isWholeProcessRoute = url.pathname === "/api/self-update" || url.pathname.startsWith("/api/self-update/");
    if (isWholeProcessRoute && url.searchParams.has("env")) {
      return {
        response: Response.json(
          { error: `Endpoint ${url.pathname} does not accept an environment target; remove the "env" query parameter` },
          { status: 400 },
        ),
      };
    }
    let requested = url.searchParams.get("env")?.trim() || null;
    let bodyEnv: string | null = null;
    let hasBodyEnv = false;
    let invalidBodyEnv = false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      try {
        const body = (await req.clone().json()) as { env?: unknown } | null;
        if (body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "env")) {
          hasBodyEnv = true;
          if (typeof body.env === "string" && body.env.trim()) bodyEnv = body.env.trim();
          else invalidBodyEnv = true;
        }
      } catch {
        // Endpoint-specific JSON parsing reports malformed bodies as before.
      }
    }
    if (hasBodyEnv) {
      if (!acceptsEnvironmentBody(req.method, url.pathname)) {
        return {
          response: Response.json(
            { error: `Endpoint ${url.pathname} does not accept an environment target; remove "env" from the request body` },
            { status: 400 },
          ),
        };
      }
      if (invalidBodyEnv || !bodyEnv) {
        return { response: Response.json({ error: 'Body field "env" must be a non-empty environment id string' }, { status: 400 }) };
      }
      if (!this.environments.has(bodyEnv)) {
        return { response: Response.json({ error: `Unknown environment: ${bodyEnv}` }, { status: 400 }) };
      }
      if (requested && requested !== bodyEnv) {
        return {
          response: Response.json(
            { error: `Conflicting environment targets: query "${requested}" vs body "${bodyEnv}"` },
            { status: 400 },
          ),
        };
      }
      requested ??= bodyEnv;
    }
    const id = requested || this.defaultEnvironmentId;
    const env = this.environments.get(id);
    if (!env) {
      return { response: Response.json({ error: `Unknown environment: ${id}` }, { status: 400 }) };
    }
    return { env };
  }

  private boatOAuthFor(env: ControlEnvironment): BoatOAuthManager | undefined {
    return this.boatOAuthByEnv?.get(env.id);
  }

  private environmentSummary(): Array<{
    id: string;
    label: string;
    host: string | null;
    provider: string;
    isDefault: boolean;
    running: number;
    active: number;
    parked: number;
    maxSandboxes: number;
    t3Version: string;
  }> {
    return Array.from(this.environments.values()).map((env) => {
      const sandboxes = env.state.listHubSandboxes();
      return {
        id: env.id,
        label: env.label,
        host: env.host,
        provider: env.config.provider?.type ?? env.provider?.name ?? env.lifecycle.getProvider().name,
        isDefault: env.isDefault,
        running: sandboxes.filter((sb) => sb.phase === "running").length,
        active: sandboxes.filter((sb) => countsTowardHubLimit(sb)).length,
        parked: sandboxes.filter(isParkedHubSandbox).length,
        maxSandboxes: env.config.hub?.maxSandboxes ?? 0,
        t3Version: env.config.t3.version,
      };
    });
  }
}

function isParkedHubSandbox(sb: HubSandboxRecord): boolean {
  return sb.phase === "sleeping" && Boolean(sb.parkedAt);
}

function isLoopbackHost(hostHeader: string | null): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.split(":")[0].toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function renderDashboardHtml(config: SentinelConfig): string {
  const defaultSize = config.boat.defaultSize;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>t3-sentinel</title>
  <style>
    :root { color-scheme: dark; --bg: #0c0d10; --card: #15171d; --border: #262a34; --fg: #eceff4; --muted: #8b93a6; --accent: #f59e0b; --green: #22c55e; --red: #ef4444; --blue: #38bdf8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); padding: 16px; max-width: 780px; margin-inline: auto; }
    h1 { font-size: 1.3rem; margin: 0 0 4px; }
    h2 { font-size: 0.95rem; margin: 0 0 10px; font-weight: 600; }
    .sub { color: var(--muted); font-size: 0.875rem; margin-bottom: 16px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px; margin-bottom: 12px; }
    .subcard { background: #101218; border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; margin-top: 8px; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; justify-content: space-between; }
    .row-left { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    button, select, input { font: inherit; border-radius: 8px; border: 1px solid var(--border); background: #1d2028; color: var(--fg); padding: 7px 12px; font-size: 0.88rem; }
    button { cursor: pointer; font-weight: 500; }
    button.primary { background: var(--accent); color: #111; border-color: var(--accent); }
    button.danger { border-color: #7f1d1d; color: #fca5a5; }
    button.sm { padding: 5px 10px; font-size: 0.8rem; }
    .badge { font-size: 0.72rem; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); }
    .badge.running { border-color: var(--green); color: var(--green); }
    .badge.sleeping { border-color: var(--accent); color: var(--accent); }
    .badge.provisioning { border-color: var(--blue); color: var(--blue); }
    .badge.empty { color: var(--muted); }
    .meta { color: var(--muted); font-size: 0.8rem; margin-top: 4px; overflow-wrap: anywhere; }
    .toast { margin: 10px 0; padding: 10px 12px; border-radius: 8px; background: #1e293b; font-size: 0.85rem; white-space: pre-wrap; overflow-wrap: anywhere; display: none; }
    .toast.show { display: block; }
    label.chk { display: inline-flex; align-items: center; gap: 6px; font-size: 0.82rem; color: var(--muted); cursor: pointer; }
    .env-bar { padding: 10px; }
    .env-bar-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 0 4px 8px; }
    .env-bar-head h2 { margin: 0; font-size: 0.8rem; color: var(--muted); font-weight: 600; letter-spacing: 0.02em; }
    .env-tabs { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
    .env-tab { display: flex; flex-direction: column; align-items: stretch; gap: 6px; text-align: left; min-width: 0; padding: 10px 12px; border-radius: 10px; background: #101218; border: 1px solid var(--border); color: var(--fg); transition: border-color .15s, background .15s; }
    .env-tab:hover { border-color: #3a4050; }
    .env-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .env-tab[aria-selected="true"] { border-color: var(--accent); background: rgba(245, 158, 11, 0.08); box-shadow: inset 3px 0 0 var(--accent); }
    .env-tab-label { font-weight: 600; font-size: 0.92rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .env-tab .badge { flex-shrink: 0; color: var(--muted); }
    .env-tab-stats { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; font-size: 0.78rem; color: var(--muted); }
    .env-dot { width: 7px; height: 7px; border-radius: 50%; background: #3a4050; display: inline-block; margin-right: 5px; vertical-align: middle; }
    .env-dot.live { background: var(--green); }
    .env-parked { color: var(--accent); }
    #envScoped { transition: opacity .15s; }
    #envScoped.switching { opacity: 0.45; pointer-events: none; }
    .pair-banner .row-left { flex: 1; min-width: 0; }
    .pair-banner input { flex: 1; min-width: 0; width: 100%; }
  </style>
</head>
<body>
  <div class="row" style="margin-bottom:4px">
    <div>
      <h1>t3-sentinel</h1>
      <div class="sub" style="margin-bottom:0">1 chat = 1 disposable sandbox VM · immutable golden snapshots · zero-trust proxies</div>
    </div>
    <div id="userBar" class="row-left" style="display:none"></div>
  </div>
  <div style="height:12px"></div>

  <div id="toast" class="toast"></div>

  <div id="authCard" class="card" style="display:none">
    <h2 id="authTitle">Sign in to Sentinel</h2>
    <div id="boatSignInWrap" style="margin-bottom:12px;display:none">
      <button class="primary" style="width:100%" onclick="signInWithBoat()">Sign in with Boat</button>
      <div class="meta" style="text-align:center;margin-top:6px">Logs you in &amp; connects your Boat account via OAuth 2 + PKCE</div>
    </div>
    <div id="emailAuthWrap" style="display:none">
      <div class="row" style="margin-bottom:8px">
        <input id="authName" type="text" placeholder="Your name" style="flex:1;min-width:140px;display:none" />
        <input id="authEmail" type="email" placeholder="Email" style="flex:1;min-width:180px" />
        <input id="authPassword" type="password" placeholder="Password (min 8 chars)" style="flex:1;min-width:160px" />
        <button id="authSubmitBtn" class="primary" onclick="submitEmailAuth()">Sign in</button>
      </div>
      <div id="authModeHint" class="meta"></div>
    </div>
    <details style="margin-top:10px">
      <summary class="meta" style="cursor:pointer">Or authenticate with Control Secret (API token)</summary>
      <div class="row" style="margin-top:8px">
        <input id="token" type="password" placeholder="Control secret (stored locally in browser)" style="flex:1;min-width:180px" />
        <button onclick="saveToken()">Use Secret</button>
      </div>
    </details>
  </div>

  <div id="dashboardContent" style="display:none">
    <div id="selfUpdate"></div>
    <div id="envSwitcher" class="card env-bar" style="display:none"></div>
    <div id="pairBanner"></div>
    <div id="envScoped">
    <div id="boatOAuth"></div>
    <div id="hub"></div>

    <div class="card">
      <div class="row" style="margin-bottom:10px;justify-content:flex-start">
        <h2 style="margin:0">+ Add GitHub Repo (no YAML edits)</h2>
        <span id="repoEnvBadge" class="badge provisioning" style="display:none"></span>
      </div>
      <div class="row" style="margin-bottom:8px">
        <input id="repoInput" type="text" placeholder="owner/repo or https://github.com/owner/repo.git" style="flex:2;min-width:220px" />
        <select id="repoSize">
          <option value="">Size: ${defaultSize} (default)</option>
          <option value="default">default</option>
          <option value="medium">medium</option>
          <option value="large">large</option>
        </select>
        <button class="primary" id="addRepoButton" onclick="addRepo()">Add &amp; Bake</button>
      </div>
      <label class="row-left" id="repoGit" hidden style="margin-bottom:10px;display:none">
        <span>Git via Klav</span>
        <input type="text" id="repoGitProfile" placeholder="Optional profile name" autocomplete="off" spellcheck="false" />
        <span class="meta" style="margin:0">For private HTTPS repos. Use a profile name only.</span>
      </label>
      <label class="chk"><input id="repoBake" type="checkbox" checked onchange="document.getElementById('addRepoButton').textContent = this.checked ? 'Add &amp; Bake' : 'Add Repo'" /> <span id="repoBakeText">Immediately bake immutable <code>env-&lt;repo&gt;</code> snapshot</span></label>
    </div>

    <div id="projects"></div>
    <div id="slots"></div>
    </div>
  </div>

  <script>
    const tokenEl = document.getElementById('token');
    tokenEl.value = localStorage.getItem('t3_sentinel_token') || '';
    let authState = { enabled: false, boatOAuthEnabled: false, hasOwner: false, allowSignUp: false, user: null };
    let isSignUpMode = false;
    function saveToken() { localStorage.setItem('t3_sentinel_token', tokenEl.value.trim()); boot(); }
    function toast(msg) { const el = document.getElementById('toast'); el.textContent = msg; el.classList.add('show'); }
    function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
    async function api(path, body, method) {
      const t = tokenEl.value.trim();
      const headers = { ...(body ? {'content-type':'application/json'} : {}) };
      if (!authState.user && t) headers['authorization'] = 'Bearer ' + t;
      const res = await fetch(path, {
        method: method || (body ? 'POST' : 'GET'),
        credentials: 'same-origin',
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json();
      if (!res.ok) {
        const err = new Error(data.error || ('HTTP ' + res.status));
        err.status = res.status;
        throw err;
      }
      return data;
    }
    // Multi-environment selection. Environment-scoped calls carry selectedEnvId; whole-process
    // routes (/api/self-update/*, /api/jobs/:id) never do (the backend rejects env there).
    let selectedEnvId = new URLSearchParams(window.location.search).get('env') || null;
    // True once the user (URL ?env=, OAuth return, tab click) picked an environment: such a selection is
    // forwarded even before /api/status says how many environments exist. Single-env pages never send env.
    let explicitEnvSelection = Boolean(selectedEnvId);
    let environments = [];
    let loadSeq = 0;
    let inFlightLoad = null; // { seq, envId } of the newest /api/status request still pending
    let envSwitchCount = 0;
    let fallbackAttemptedForEnv = null;
    function isMultiEnv() { return environments.length > 1; }
    function activeEnv() { return environments.find(e => e.id === selectedEnvId) || null; }
    function shouldSendEnv() { return Boolean(selectedEnvId && (isMultiEnv() || explicitEnvSelection)); }
    function withEnv(body) { return shouldSendEnv() ? { ...(body || {}), env: selectedEnvId } : body; }
    function envQuery() { return shouldSendEnv() ? '?env=' + encodeURIComponent(selectedEnvId) : ''; }
    // sessionStorage is best-effort: it can throw (private mode, quota, disabled storage).
    function sessionGet(key) { try { return sessionStorage.getItem(key); } catch { return null; } }
    function sessionSet(key, value) { try { sessionStorage.setItem(key, value); } catch {} }
    function sessionRemove(key) { try { sessionStorage.removeItem(key); } catch {} }
    function setEnvParam(id) {
      const u = new URL(window.location.href);
      if (id) u.searchParams.set('env', id); else u.searchParams.delete('env');
      history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    }
    async function pollJob(jobId) {
      while (true) {
        await new Promise(r => setTimeout(r, 1500));
        const job = await api('/api/jobs/' + jobId);
        if (job.status === 'completed') return job.result;
        if (job.status === 'failed') throw new Error(job.error || 'Job failed');
      }
    }
    async function signInWithBoat() {
      try {
        const res = await fetch('/api/auth/sign-in/social', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'boat', callbackURL: '/?boat_oauth=connected' }),
        });
        const data = await res.json();
        if (!res.ok || !data.url) throw new Error(data.message || data.error || ('HTTP ' + res.status));
        window.location.href = data.url;
      } catch (e) { toast('Sign in with Boat failed: ' + e.message); }
    }
    async function submitEmailAuth() {
      const email = document.getElementById('authEmail').value.trim();
      const password = document.getElementById('authPassword').value;
      const name = document.getElementById('authName').value.trim() || email.split('@')[0] || 'Owner';
      if (!email || !password) return toast('Enter email and password.');
      const endpoint = isSignUpMode ? '/api/auth/sign-up/email' : '/api/auth/sign-in/email';
      const payload = isSignUpMode ? { name, email, password } : { email, password };
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || data.error || ('HTTP ' + res.status));
        toast(isSignUpMode ? 'Owner account created & signed in.' : 'Signed in.');
        await boot();
      } catch (e) { toast('Auth error: ' + e.message); }
    }
    async function signOut() {
      try {
        await fetch('/api/auth/sign-out', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' });
      } catch {}
      localStorage.removeItem('t3_sentinel_token');
      tokenEl.value = '';
      toast('Signed out.');
      await boot();
    }
    function renderAuthUi() {
      const signedIn = Boolean(authState.user) || Boolean(tokenEl.value.trim());
      document.getElementById('authCard').style.display = signedIn ? 'none' : 'block';
      document.getElementById('dashboardContent').style.display = signedIn ? 'block' : 'none';
      const userBar = document.getElementById('userBar');
      if (signedIn) {
        const label = authState.user ? authState.user.email : 'Control Secret';
        userBar.style.display = 'flex';
        userBar.innerHTML = \`<span class="badge running">\${esc(label)}</span><button class="sm" onclick="signOut()">Sign out</button>\`;
      } else {
        userBar.style.display = 'none';
        document.getElementById('boatSignInWrap').style.display = authState.boatOAuthEnabled ? 'block' : 'none';
        document.getElementById('emailAuthWrap').style.display = authState.enabled ? 'block' : 'none';
        isSignUpMode = !authState.hasOwner;
        document.getElementById('authTitle').textContent = isSignUpMode ? 'Create Sentinel Owner Account' : 'Sign in to Sentinel';
        document.getElementById('authName').style.display = isSignUpMode ? 'block' : 'none';
        document.getElementById('authSubmitBtn').textContent = isSignUpMode ? 'Create Owner' : 'Sign in';
        document.getElementById('authModeHint').textContent = isSignUpMode
          ? 'First account becomes the sole Sentinel owner (stored in local SQLite via Better Auth).'
          : 'Backed by Better Auth + SQLite (HttpOnly session cookie).';
      }
    }
    async function boot() {
      try {
        const res = await fetch('/api/dashboard-auth', { credentials: 'same-origin' });
        if (res.ok) authState = await res.json();
      } catch {}
      renderAuthUi();
      if (authState.user || tokenEl.value.trim()) await load();
    }
    let renderedEnvIds = null;
    function renderEnvSwitcher() {
      const el = document.getElementById('envSwitcher');
      const panel = document.getElementById('envScoped');
      if (!isMultiEnv()) {
        el.style.display = 'none';
        el.innerHTML = '';
        renderedEnvIds = null;
        panel.removeAttribute('role');
        panel.removeAttribute('aria-labelledby');
        return;
      }
      el.style.display = 'block';
      const ids = JSON.stringify(environments.map(e => e.id));
      // Rebuild only when the set of environments changes; otherwise update in place so focus survives polls.
      if (ids !== renderedEnvIds) {
        renderedEnvIds = ids;
        el.innerHTML = \`
          <div class="env-bar-head">
            <h2 id="envSwitcherTitle">Environment</h2>
            <span class="meta" style="margin:0" data-role="env-count"></span>
          </div>
          <div class="env-tabs" role="tablist" aria-labelledby="envSwitcherTitle">
            \${environments.map((e, i) => \`<button type="button" class="env-tab" role="tab" id="envTab-\${i}" aria-controls="envScoped" data-env-id="\${esc(e.id)}">
              <span class="env-tab-label" data-role="label"></span>
              <span class="env-tab-stats">
                <span class="badge" data-role="provider"></span>
                <span><span class="env-dot" data-role="dot"></span><span data-role="count"></span></span>
                <span class="env-parked" data-role="parked"></span>
              </span>
            </button>\`).join('')}
          </div>
        \`;
      }
      el.querySelector('[data-role="env-count"]').textContent = environments.length + ' configured';
      const tabs = el.querySelectorAll('.env-tab');
      environments.forEach((e, i) => {
        const tab = tabs[i];
        const active = e.id === selectedEnvId;
        const parked = Number(e.parked) || 0;
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
        tab.tabIndex = active ? 0 : -1;
        tab.title = e.host || e.id;
        tab.querySelector('[data-role="label"]').textContent = e.label || e.id;
        tab.querySelector('[data-role="provider"]').textContent = e.provider || 'provider';
        tab.querySelector('[data-role="dot"]').classList.toggle('live', Number(e.active) > 0);
        tab.querySelector('[data-role="count"]').textContent = (Number(e.active) || 0) + ' / ' + (Number(e.maxSandboxes) || 0) + ' VMs';
        const parkedEl = tab.querySelector('[data-role="parked"]');
        parkedEl.textContent = parked > 0 ? parked + ' parked' : '';
        parkedEl.style.display = parked > 0 ? '' : 'none';
        if (active) {
          panel.setAttribute('role', 'tabpanel');
          panel.setAttribute('aria-labelledby', tab.id);
        }
      });
    }
    function renderRepoEnvHint() {
      const badge = document.getElementById('repoEnvBadge');
      const text = document.getElementById('repoBakeText');
      const env = isMultiEnv() ? activeEnv() : null;
      if (env) {
        badge.style.display = 'inline-block';
        badge.textContent = 'into ' + (env.label || env.id);
      } else {
        badge.style.display = 'none';
        badge.textContent = '';
      }
      text.innerHTML = env && !env.isDefault
        ? 'Immediately bake immutable golden snapshot'
        : 'Immediately bake immutable <code>env-&lt;repo&gt;</code> snapshot';
    }
    function selectEnv(id) {
      if (!id || id === selectedEnvId) return;
      document.getElementById('repoGitProfile').value = '';
      selectedEnvId = id;
      explicitEnvSelection = true;
      envSwitchCount++;
      setEnvParam(id);
      renderEnvSwitcher();
      renderRepoEnvHint();
      document.getElementById('pairBanner').innerHTML = '';
      document.getElementById('envScoped').classList.add('switching');
      load();
    }
    function usageLabel(sb) {
      if (!sb.usage) return '';
      const labels = { scan: 'Scan saved', turns: 'Saved turns · partial', mixed: 'Some usage lacks hourly detail', daily: 'Daily totals only · no hourly detail', empty: 'No tokens reported', missing: sb.phase === 'running' ? 'Awaiting first scan' : 'No saved scan' };
      const label = labels[sb.usage.source];
      if (!label) return '';
      const notes = [label];
      if (sb.usage.captureFailed) notes.push('Last scan failed · check usage-backfill');
      if (sb.usage.needsAccess) notes.push('Review agent access in T3 Usage');
      if (sb.usage.devin) notes.push('Devin does not report token totals');
      return '<div class="meta">Usage · ' + notes.join(' · ') + '</div>';
    }
    function expiredUsageLabel(h) {
      const count = (v) => Math.max(0, Math.floor(Number(v) || 0));
      const total = count(h.expiredUsage?.total);
      if (!total) return '';
      const missing = count(h.expiredUsage.missing);
      const partial = count(h.expiredUsage.partial);
      const gaps = [missing ? missing + ' missing usage' : '', partial ? partial + ' partial only' : ''].filter(Boolean);
      return '<div class="meta">Expired VMs with retained chats: ' + total + ' · ' + (gaps.length ? gaps.join(' · ') : 'all have saved scans') + '</div>';
    }
    async function load(opts) {
      if (!authState.user && !tokenEl.value.trim()) return;
      const requestedEnv = selectedEnvId;
      // Background ticks never supersede a pending load for the same environment (slow /api/status would
      // otherwise be discarded every 8s and never paint). User-initiated loads always supersede.
      if (opts && opts.isPoll && inFlightLoad && inFlightLoad.envId === requestedEnv) return;
      const seq = ++loadSeq;
      const query = envQuery();
      inFlightLoad = { seq, envId: requestedEnv };
      let retryDefault = false;
      try {
        const data = await api('/api/status' + query);
        // A newer load() (env switch or poll) superseded this one: never let a stale response repaint.
        if (seq !== loadSeq) return;
        fallbackAttemptedForEnv = null;
        environments = Array.isArray(data.environments) ? data.environments : [];
        selectedEnvId = data.activeEnvironmentId || requestedEnv;
        const gitInput = document.getElementById('repoGitProfile');
        if (gitInput.dataset.env !== selectedEnvId) gitInput.value = '';
        gitInput.dataset.env = selectedEnvId;
        gitInput.placeholder = data.gitProxy?.defaultProfile ? 'Default · ' + data.gitProxy.defaultProfile : 'Optional profile name';
        document.getElementById('repoGit').hidden = !data.gitProxy;
        document.getElementById('repoGit').style.display = data.gitProxy ? 'flex' : 'none';
        document.getElementById('repoSize').options[0].textContent = 'Size: ' + (data.defaultSize || 'default') + ' (default)';
        document.getElementById('envScoped').classList.remove('switching');
        renderEnvSwitcher();
        renderRepoEnvHint();
        const envInfo = activeEnv();
        const providerName = (envInfo && envInfo.provider) || (data.provider && data.provider.name) || '';
        // -1. Sentinel Self-Update banner (shows when update available)
        const su = data.selfUpdate;
        if (su && su.updateAvailable) {
          document.getElementById('selfUpdate').innerHTML = \`
            <div class="card">
              <div class="row">
                <div class="row-left">
                  <strong>Sentinel Update Available</strong>
                  <span class="badge running">\${esc(su.currentCommit || '?')} → \${esc(su.latestCommit || '?')} (\${Number(su.commitsBehind) || 0} commit\${su.commitsBehind === 1 ? '' : 's'})</span>
                </div>
                <div class="row-left">
                  <button class="primary sm" data-action="self-update">Update &amp; Restart</button>
                </div>
              </div>
              <div class="meta">\${su.autoApply ? 'Auto-update is enabled (will apply automatically when idle).' : 'Click Update & Restart to apply now.'}\${isMultiEnv() ? ' Applies to the whole Sentinel process (all environments).' : ''}</div>
            </div>
          \`;
        } else {
          document.getElementById('selfUpdate').innerHTML = '';
        }

        // 0. Sign in with Boat (OAuth 2 + PKCE) card
        const oa = data.boatOAuth;
        if (oa && oa.configured) {
          const who = oa.account ? (oa.account.email || oa.account.name || oa.account.id || 'Connected') : 'Connected';
          const orgOptions = (oa.orgs || []).map(o => \`<option value="\${esc(o.id)}" \${oa.activeOrg === o.id ? 'selected' : ''}>\${esc(o.name)}</option>\`).join('');
          document.getElementById('boatOAuth').innerHTML = \`
            <div class="card">
              <div class="row">
                <div class="row-left">
                  <strong>Sign in with Boat</strong>
                  <span class="badge \${oa.connected ? 'running' : 'empty'}">\${oa.connected ? 'connected · ' + esc(who) : 'not connected'}</span>
                </div>
                <div class="row-left">
                  \${oa.connected
                    ? \`<button class="sm" data-action="oauth-start">Reconnect</button><button class="danger sm" data-action="oauth-disconnect">Disconnect</button>\`
                    : \`<button class="primary sm" data-action="oauth-start">Sign in with Boat</button>\`}
                </div>
              </div>
              \${oa.connected && (oa.orgs || []).length > 0 ? \`
                <div class="row" style="margin-top:8px">
                  <span class="meta" style="margin:0">Active Boat org:</span>
                  <select data-action="set-org">
                    <option value="">Personal / Default</option>
                    \${orgOptions}
                  </select>
                </div>\` : ''}
              \${oa.connected && (oa.scopes || []).length > 0 ? \`<div class="meta">Scopes: \${esc(oa.scopes.join(', '))}</div>\` : ''}
            </div>
          \`;
        } else {
          document.getElementById('boatOAuth').innerHTML = '';
        }
        // 1. Hub card
        if (data.hub) {
          const h = data.hub;
          const sbs = h.sandboxes || [];
          const paired = (h.pairedClients || []).length;
          // Server-computed with countsTowardHubLimit (running + provisioning + unparked sleeping).
          const active = Number(h.activeCount) || 0;
          const parked = Number(h.parkedCount) || 0;
          document.getElementById('hub').innerHTML = \`
            <div class="card">
              <div class="row">
                <div class="row-left">
                  <strong>Hub: \${esc(h.label)}</strong>
                  \${providerName ? \`<span class="badge provisioning">\${esc(providerName)}</span>\` : ''}
                  <span class="badge running">\${active} / \${Number(h.maxSandboxes) || 0} VMs</span>
                  \${parked > 0 ? \`<span class="badge sleeping">\${parked} parked</span>\` : ''}
                  <span class="badge">\${paired} paired device\${paired === 1 ? '' : 's'}</span>
                </div>
                <div class="row-left">
                  <button class="primary sm" data-action="pair" data-slot="hub">Pair Device</button>
                  \${sbs.length > 0 ? '<button class="danger sm" data-action="reset" data-slot="hub">Destroy All</button>' : ''}
                </div>
              </div>
              <div class="meta">\${esc(h.url)} · default size: \${esc(data.defaultSize || '')} · channel: \${esc(data.t3?.channel || '')} · pending deletes: \${Number(data.pendingDeletes) || 0}</div>
              \${expiredUsageLabel(h)}
              \${sbs.length === 0
                ? '<div class="meta" style="margin-top:10px">No active sandboxes ($0/hr). Start a chat in T3 Code Desktop or Mobile to auto-spawn a fresh sandbox VM.</div>'
                : sbs.map(sb => \`
                  <div class="subcard">
                    <div class="row">
                      <div class="row-left">
                        <strong>\${esc(sb.project)}</strong>
                        <span class="badge \${esc(sb.phase)}">\${esc(sb.phase)}</span>
                        <span class="meta" style="margin:0">\${esc(sb.sandboxId)}</span>
                      </div>
                      <button class="danger sm" data-action="reset" data-slot="hub:\${esc(sb.sandboxId)}">Destroy</button>
                    </div>
                    \${usageLabel(sb)}
                    <div class="meta">threads: \${(sb.threadIds || []).length}\${sb.klavAgent ? ' · klav: ' + esc(sb.klavAgent) : ''} · created: \${sb.createdAt ? new Date(sb.createdAt).toLocaleTimeString() : '-'}</div>
                  </div>
                \`).join('')}
            </div>
          \`;
        } else {
          document.getElementById('hub').innerHTML = '';
        }

        // 2. Projects & Golden Snapshots
        const base = data.baseSnapshot || {};
        document.getElementById('projects').innerHTML = \`
          <div class="card">
            <div class="row" style="margin-bottom:8px">
              <h2 style="margin:0">Projects &amp; Immutable Golden Snapshots</h2>
              <button class="sm" data-action="bake" data-target="base">Bake \${esc(base.name || 'base-t3')}</button>
            </div>
            <div class="meta">Base: \${esc(base.name || 'base-t3')} · \${esc(base.t3Version || 'not baked')} · \${base.lastBakeAt ? new Date(base.lastBakeAt).toLocaleString() : 'never'}</div>
            \${(data.projects || []).map(p => \`
              <div class="subcard">
                <div class="row">
                  <div class="row-left">
                    <strong>\${esc(p.name)}</strong>
                    <span class="badge">\${esc(p.snapshot)}</span>
                    <span class="badge">\${esc(p.size)}</span>
                    \${p.dynamic ? '<span class="badge">dynamic</span>' : ''}
                  </div>
                  <div class="row-left">
                    <button class="sm" data-action="bake" data-target="\${esc(p.name)}">Bake</button>
                    \${p.dynamic ? \`<button class="danger sm" data-action="remove-project" data-name="\${esc(p.name)}">Remove</button>\` : ''}
                  </div>
                </div>
                \${p.repo ? '<div class="meta">' + (p.gitProfile ? 'Git via Klav · ' + esc(p.gitProfile) : 'Provider Git access · private repos need a credential source') + '</div>' : ''}
                <div class="meta">\${p.repo ? esc(p.repo) + ' · ' : ''}last bake: \${p.lastBakeAt ? new Date(p.lastBakeAt).toLocaleString() : 'not baked yet'}\${p.klavProject ? ' · klav: ' + esc(p.klavProject) : ''}</div>
              </div>
            \`).join('')}
          </div>
        \`;

        // 3. Legacy slots (only if configured)
        if ((data.slots || []).length > 0) {
          document.getElementById('slots').innerHTML = \`
            <div class="card">
              <h2>Legacy Fixed Slots</h2>
              \${data.slots.map(s => \`
                <div class="subcard">
                  <div class="row">
                    <strong>\${esc(s.label)} <span class="badge \${esc(s.phase)}">\${esc(s.phase)}</span></strong>
                    <div class="row-left">
                      \${s.phase === 'sleeping' ? \`<button class="sm" data-action="wake" data-slot="\${esc(s.name)}">Wake</button>\` : ''}
                      \${s.phase === 'running' ? \`<button class="sm" data-action="sleep" data-slot="\${esc(s.name)}">Sleep</button>\` : ''}
                      \${s.sandboxId ? \`<button class="danger sm" data-action="reset" data-slot="\${esc(s.name)}">Reset</button>\` : ''}
                      <button class="sm" data-action="pair" data-slot="\${esc(s.name)}">Pair</button>
                    </div>
                  </div>
                  <div class="meta">\${esc(s.url)} · project: \${esc(s.project || 'free')} · paired: \${(s.pairedClients || []).length}</div>
                  \${s.lastError ? \`<div class="meta" style="color:#fca5a5">Error: \${esc(s.lastError)}</div>\` : ''}
                </div>
              \`).join('')}
            </div>
          \`;
        } else {
          document.getElementById('slots').innerHTML = '';
        }
      } catch (e) {
        if (seq !== loadSeq) return;
        document.getElementById('envScoped').classList.remove('switching');
        if (query && e.status === 400 && /^Unknown environment/.test(e.message) && fallbackAttemptedForEnv !== requestedEnv) {
          // Bad/stale ?env= (or an environment removed since): drop it and retry against the default environment.
          fallbackAttemptedForEnv = requestedEnv;
          selectedEnvId = null;
          explicitEnvSelection = false;
          setEnvParam(null);
          toast('Environment "' + requestedEnv + '" is not configured; showing the default environment.');
          retryDefault = true;
        } else {
          toast('Error: ' + e.message);
        }
      } finally {
        if (inFlightLoad && inFlightLoad.seq === seq) inFlightLoad = null;
      }
      if (retryDefault) return load();
    }
    async function addRepo() {
      const repo = document.getElementById('repoInput').value.trim();
      const size = document.getElementById('repoSize').value || undefined;
      const bakeNow = document.getElementById('repoBake').checked;
      const gitInput = document.getElementById('repoGitProfile');
      const klavGitProfile = gitInput.value.trim() || undefined;
      if (klavGitProfile && !/^[a-z0-9-]+$/.test(klavGitProfile)) return toast('Enter a Klav profile name using lowercase letters, digits and hyphens.');
      if (!repo) return toast('Enter owner/repo or git URL first.');
      const env = isMultiEnv() ? activeEnv() : null;
      const where = env ? ' to ' + (env.label || env.id) : '';
      toast('Adding ' + repo + where + (bakeNow ? ' and baking immutable snapshot (1-3 min)...' : '...'));
      try {
        const res = await api('/api/projects', withEnv({ repo, size, klavGitProfile, bake: bakeNow }));
        gitInput.value = '';
        document.getElementById('repoInput').value = '';
        load();
        if (res.jobId) {
          const r = await pollJob(res.jobId);
          toast('Project "' + res.name + '" added' + where + ' & snapshot ' + r.snapshot + ' ready!');
          load();
        } else {
          toast('Project "' + res.name + '" added' + where + ' (pushed live to T3 Code).');
        }
      } catch (e) { toast('Error: ' + e.message); }
    }
    async function removeProject(name) {
      if (!confirm('Remove dynamic project "' + name + '"?')) return;
      try {
        await api('/api/projects/' + encodeURIComponent(name) + envQuery(), null, 'DELETE');
        toast('Removed project "' + name + '".');
        load();
      } catch (e) { toast('Error: ' + e.message); }
    }
    async function act(ep, body, isJob) {
      toast('Running ' + ep + '...');
      try {
        const r = await api(ep, withEnv(body));
        if (isJob && r.jobId) await pollJob(r.jobId);
        toast('Done.');
        load();
      } catch (e) { toast('Error: ' + e.message); }
    }
    async function pair(slot) {
      const targetEnvId = selectedEnvId;
      const switchAt = envSwitchCount;
      // The user switched environments while /api/pair was pending: drop the old environment's link.
      const stale = () => envSwitchCount !== switchAt || (targetEnvId !== null && selectedEnvId !== targetEnvId);
      try {
        const env = isMultiEnv() ? activeEnv() : null;
        const r = await api('/api/pair', withEnv({ slot }));
        if (stale()) return;
        const copied = await (navigator.clipboard ? navigator.clipboard.writeText(r.url).then(() => true, () => false) : Promise.resolve(false));
        if (stale()) return;
        let host = '';
        try { host = new URL(r.url).host; } catch {}
        const target = (env ? (env.label || env.id) + ' · ' : '') + (host || slot);
        const expires = r.expiresAt ? new Date(r.expiresAt).toLocaleTimeString() : '15 min';
        document.getElementById('pairBanner').innerHTML = \`
          <div class="card pair-banner">
            <div class="row" style="margin-bottom:8px">
              <div class="row-left">
                <strong>Pair a device</strong>
                <span class="badge provisioning">\${esc(target)}</span>
              </div>
              <button class="sm" data-action="dismiss-pair" aria-label="Dismiss pairing link">Dismiss</button>
            </div>
            <div class="row">
              <div class="row-left"><input id="pairUrl" type="text" readonly value="\${esc(r.url)}" aria-label="Pairing link" /></div>
              <button class="primary sm" data-action="copy-pair">Copy</button>
            </div>
            <div class="meta">Single-use link · valid until \${esc(expires)}\${copied ? ' · copied to clipboard' : ''}</div>
          </div>
        \`;
        toast('Pairing link for ' + target + (copied ? ' copied to clipboard (valid 15 min).' : ' ready below (valid 15 min).'));
      } catch (e) { if (!stale()) toast('Error: ' + e.message); }
    }
    async function copyPairUrl() {
      const input = document.getElementById('pairUrl');
      if (!input) return;
      input.select();
      const ok = navigator.clipboard ? await navigator.clipboard.writeText(input.value).then(() => true, () => false) : false;
      toast(ok ? 'Pairing link copied.' : 'Select the link and copy it manually.');
    }
    async function bake(target) {
      toast('Baking immutable snapshot for ' + target + ' (1-4 min)...');
      try {
        const started = await api('/api/bake', withEnv({ target, async: true }));
        const r = await pollJob(started.jobId);
        toast('Snapshot ' + r.snapshot + ' updated (' + r.t3Version + ').');
        load();
      } catch (e) { toast('Error: ' + e.message); }
    }
    async function applySelfUpdate() {
      try {
        toast('Updating Sentinel and restarting...');
        // Whole-process route: never carries env.
        const r = await api('/api/self-update/apply', { force: false });
        if (r.deferred) return toast('Update deferred: ' + (r.reason || 'busy'));
        if (r.updated) toast('Updated ' + (r.fromCommit || '') + ' → ' + (r.toCommit || '') + '. Restarting...');
        else toast('Sentinel is already up to date.');
      } catch (e) { toast('Update failed: ' + e.message); }
    }
    async function startBoatOAuth() {
      try {
        const r = await api('/api/boat/oauth/start', withEnv({}));
        if (shouldSendEnv()) sessionSet('t3_sentinel_oauth_env', selectedEnvId);
        window.location.href = r.url;
      } catch (e) { toast('Error: ' + e.message); }
    }
    async function setBoatOrg(org) {
      try {
        await api('/api/boat/oauth/org', withEnv({ org: org || null }));
        toast('Updated active Boat organization.');
        load();
      } catch (e) { toast('Error: ' + e.message); }
    }
    async function disconnectBoatOAuth() {
      if (!confirm('Disconnect Sign in with Boat and revoke tokens?')) return;
      try {
        await api('/api/boat/oauth/disconnect', withEnv({}));
        toast('Disconnected from Boat.');
        load();
      } catch (e) { toast('Error: ' + e.message); }
    }
    // Dynamic controls use data-* attributes + delegated listeners (no user values in inline handlers).
    document.getElementById('dashboardContent').addEventListener('click', (ev) => {
      const tab = ev.target.closest('[data-env-id]');
      if (tab) return selectEnv(tab.dataset.envId);
      const btn = ev.target.closest('button[data-action]');
      if (!btn) return;
      const d = btn.dataset;
      switch (d.action) {
        case 'pair': return pair(d.slot);
        case 'reset': return act('/api/reset', { slot: d.slot });
        case 'wake': return act('/api/wake', { slot: d.slot, async: true }, true);
        case 'sleep': return act('/api/sleep', { slot: d.slot });
        case 'bake': return bake(d.target);
        case 'remove-project': return removeProject(d.name);
        case 'self-update': return applySelfUpdate();
        case 'oauth-start': return startBoatOAuth();
        case 'oauth-disconnect': return disconnectBoatOAuth();
        case 'copy-pair': return copyPairUrl();
        case 'dismiss-pair': document.getElementById('pairBanner').innerHTML = ''; return;
      }
    });
    document.getElementById('envSwitcher').addEventListener('keydown', (ev) => {
      const tab = ev.target.closest('[role="tab"]');
      if (!tab) return;
      const tabs = Array.from(document.querySelectorAll('#envSwitcher [role="tab"]'));
      const i = tabs.indexOf(tab);
      const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[ev.key];
      if (next === undefined) return;
      ev.preventDefault();
      const target = tabs[(next + tabs.length) % tabs.length];
      selectEnv(target.dataset.envId);
      target.focus();
    });
    document.getElementById('dashboardContent').addEventListener('change', (ev) => {
      if (ev.target.matches('select[data-action="set-org"]')) setBoatOrg(ev.target.value);
    });
    (function showOAuthNotice() {
      const p = new URLSearchParams(window.location.search);
      const oauthEnv = sessionGet('t3_sentinel_oauth_env');
      if (oauthEnv) {
        sessionRemove('t3_sentinel_oauth_env');
        if (!selectedEnvId && (p.get('boat_oauth') || p.get('boat_oauth_error'))) {
          selectedEnvId = oauthEnv;
          explicitEnvSelection = true;
          setEnvParam(oauthEnv);
        }
      }
      if (p.get('boat_oauth') === 'connected') toast('Connected to Boat via Sign in with Boat (OAuth 2 + PKCE).');
      else if (p.get('boat_oauth_error')) toast('Boat OAuth error: ' + p.get('boat_oauth_error'));
    })();
    boot();
    setInterval(() => load({ isPoll: true }), 8000);
  </script>
</body>
</html>`;
}

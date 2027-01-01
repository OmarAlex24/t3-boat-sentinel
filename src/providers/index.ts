import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import type { BoatOAuthManager } from "../boat-oauth.ts";
import { boatApiProviderConfig, type SentinelConfig } from "../config.ts";
import { BoatApiProvider } from "./boat-api.ts";
import { BoatProvider } from "./boat.ts";
import { CELESTO_MISSING_KEY_MESSAGE, CelestoProvider } from "./celesto.ts";
import { DockerProvider } from "./docker.ts";
import { INSTABOX_MISSING_KEY_MESSAGE, InstaBoxProvider } from "./instabox.ts";
import { parsePooledId, PoolProvider } from "./pool.ts";
import { SandboxSdkProvider } from "./sandbox-sdk.ts";
import type { SandboxProvider } from "./types.ts";

export { BoatApiProvider, type BoatApiProviderOptions } from "./boat-api.ts";
export { BoatProvider } from "./boat.ts";
export { CELESTO_MISSING_KEY_MESSAGE, CelestoProvider, type CelestoProviderOptions } from "./celesto.ts";
export { DockerProvider, type DockerProviderOptions } from "./docker.ts";
export {
  INSTABOX_MISSING_KEY_MESSAGE,
  InstaBoxProvider,
  type InstaBoxProviderOptions,
  type InstaBoxSizeMapEntry,
  type InstaBoxSizeSpec,
} from "./instabox.ts";
export { PoolProvider, type PoolBackend, type PoolProviderOptions } from "./pool.ts";
export { SandboxSdkProvider, type ExternalSdkProviderLike, type SandboxSdkProviderConfig } from "./sandbox-sdk.ts";
export {
  asSandboxProvider,
  hasCapability,
  isLiveSandboxState,
  isSandboxProvider,
  listSandboxes,
  LIVE_SANDBOX_STATES,
  type CreateSandboxOptions,
  type ExecResult,
  type ExposedEndpoint,
  type LegacyBoatClient,
  type ProviderCapability,
  type ResizeDiskResult,
  ResumeRejectedError,
  type ResumeResult,
  type SandboxInfo,
  type SandboxListing,
  type SandboxPool,
  type SandboxProvider,
  sandboxTraits,
  type SandboxTraits,
} from "./types.ts";

/** True when `path` is an existing regular file the current user can execute. */
function isExecutableFile(path: string | undefined): path is string {
  if (!path) return false;
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The preview domain dev servers in `sandboxId` must accept; a pooled sandbox gets its own backend's. */
export function defaultPreviewAllowedHosts(config: SentinelConfig, sandboxId?: string): string | null {
  if (config.hub?.preview?.mode !== "desktop-proxy") return null;
  const provider = config.provider;
  if (provider?.type === "pool") {
    const backendId = sandboxId === undefined ? undefined : parsePooledId(sandboxId)?.backendId;
    const backend = provider.backends.find((b) => b.id === backendId);
    return backend ? defaultPreviewAllowedHosts({ ...config, provider: backend.provider }) : null;
  }
  if (!provider || provider.type === "boat" || provider.type === "boat-api") return ".on.boat.dev";
  if (provider.type === "celesto") return ".celesto.ai";
  if (provider.type === "instabox") return ".instabox.tech";
  // Endpoints are plain IP addresses; only the preview hostnames under `domain` can need allowing
  if (provider.type === "docker") return `.${config.domain}`;
  if (provider.type === "sandbox-sdk") {
    const known: Record<string, string> = {
      e2b: ".e2b.app",
      daytona: ".daytona.works",
      modal: ".modal.run",
      railway: ".up.railway.app",
      vercel: ".vercel.run",
      freestyle: ".freestyle.sh",
    };
    return known[provider.adapter.toLowerCase()] ?? `.${config.domain}`;
  }
  return null;
}

/** Providers whose API keys are mandatory for `serve`; provider instances still fail lazily outside it. */
export function assertRequiredProviderApiKey(provider: SentinelConfig["provider"]): void {
  if (provider?.type === "celesto" && !provider.apiKey) throw new Error(CELESTO_MISSING_KEY_MESSAGE);
  if (provider?.type === "instabox" && !provider.apiKey) throw new Error(INSTABOX_MISSING_KEY_MESSAGE);
  if (provider?.type === "pool") {
    for (const backend of provider.backends) {
      if (!backend.enabled) continue;
      try {
        assertRequiredProviderApiKey(backend.provider);
      } catch (err) {
        throw new Error(`Pool backend "${backend.id}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/**
 * Instantiate the configured sandbox backend from `sentinel.yaml`.
 * Defaults to native `BoatProvider` when `provider` is omitted (100% backwards-compatible).
 */
export function createSandboxProvider(
  config: SentinelConfig,
  opts: { boatOAuth?: BoatOAuthManager } = {},
): SandboxProvider {
  const prov = config.provider;
  if (!prov || prov.type === "boat") {
    return new BoatProvider({
      bin: config.boat.bin,
      hostVisibility: config.boat.hostVisibility,
    });
  }
  if (prov.type === "boat-api") {
    return new BoatApiProvider({
      apiKey: prov.apiKey,
      oauth: opts.boatOAuth,
      baseUrl: prov.baseUrl,
      org: prov.org,
      hostVisibility: config.boat.hostVisibility,
      // Deletes VMs created earlier by the Boat CLI, which the OAuth token is not allowed to delete
      cliFallback: isExecutableFile(config.boat.bin) ? new BoatProvider({ bin: config.boat.bin }) : undefined,
    });
  }
  if (prov.type === "sandbox-sdk") {
    return new SandboxSdkProvider({
      adapter: prov.adapter,
      options: prov.options,
      sizeMap: prov.sizeMap,
      sentinelLabel: prov.sentinelLabel,
    });
  }
  if (prov.type === "celesto") {
    return new CelestoProvider({
      apiKey: prov.apiKey,
      stateDir: config.stateDir,
      baseUrl: prov.baseUrl,
      templateId: prov.templateId,
      user: prov.user,
      sizeMap: prov.sizeMap,
    });
  }
  if (prov.type === "instabox") {
    return new InstaBoxProvider({
      apiKey: prov.apiKey,
      baseUrl: prov.baseUrl,
      templateId: prov.templateId,
      portAccess: prov.portAccess ?? config.boat.hostVisibility,
      sizeMap: prov.sizeMap,
      idleSuspendMinutes: prov.idleSuspendMinutes,
    });
  }
  if (prov.type === "docker") {
    return new DockerProvider({ ...prov, stateDir: config.stateDir, sandboxPrefix: config.boat.sandboxPrefix });
  }
  if (prov.type === "pool") {
    const oauthBackend = boatApiProviderConfig(prov);
    return new PoolProvider({
      strategy: prov.strategy,
      cooldownSecs: prov.cooldownSecs,
      backends: prov.backends.map(({ provider, ...backend }) => ({
        ...backend,
        provider: createSandboxProvider(
          // Celesto's registry of owned computers and Docker's of SSH tunnels live in stateDir: one per backend
          { ...config, provider, stateDir: join(config.stateDir, "pool", backend.id) },
          provider === oauthBackend ? opts : {},
        ),
        ...(provider.type === "instabox" && provider.portAccess ? { portVisibility: provider.portAccess } : {}),
      })),
    });
  }
  throw new Error(`Unsupported sandbox provider type: "${String((prov as { type?: unknown }).type)}"`);
}

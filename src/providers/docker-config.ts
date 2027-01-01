import { isIPv4 } from "node:net";

export const DOCKER_DEFAULT_BASE_IMAGE = "ubuntu:24.04";
export const DOCKER_DEFAULT_SNAPSHOT_PREFIX = "t3-sentinel-snap";
export const DOCKER_DEFAULT_USER = "user";
export const DOCKER_DEFAULT_PIDS_LIMIT = 512;
export const DOCKER_DEFAULT_SHM_SIZE = "1g";

export interface DockerSizeSpec {
  /** CPU limit (`docker run --cpus`), e.g. 2 or 1.5. */
  cpus: number;
  /** Memory limit (`docker run --memory`), e.g. "4g" or "6144m". */
  memory: string;
}

export const DOCKER_DEFAULT_SIZE_MAP: Readonly<Record<string, DockerSizeSpec>> = {
  default: { cpus: 2, memory: "4g" },
  medium: { cpus: 4, memory: "8g" },
  large: { cpus: 6, memory: "16g" },
  xlarge: { cpus: 8, memory: "24g" },
};

export interface DockerSshConfig {
  /** Hostname or IP of the Linux host that runs Docker. */
  host: string;
  /** SSH port (default 22). */
  port?: number;
  /** SSH user (default "root"); it must be allowed to run `docker`. */
  user?: string;
  /** Private key path; omitted: ssh's own defaults and agent. */
  identityFile?: string;
  knownHostsFile?: string;
  /** Default "accept-new": pins the host key on first contact and refuses a changed one. */
  strictHostKeyChecking?: "yes" | "accept-new" | "no";
  /**
   * How Sentinel reaches container ports: "ssh-tunnel" (default) forwards a loopback port over SSH;
   * "direct" connects to `publishHost`, for hosts reachable on a private network.
   */
  portForwardMode?: "ssh-tunnel" | "direct";
  /** IPv4 address on the Docker host where T3's port is published (default 127.0.0.1, never 0.0.0.0). */
  publishHost?: string;
}

export interface DockerProviderConfig {
  /** Self-hosted Docker containers, on the local daemon or on a remote Linux host over SSH. */
  type: "docker";
  /** Image for sandboxes without a golden snapshot (default "ubuntu:24.04"). */
  baseImage?: string;
  /** Local image repository that holds the golden snapshots (default "t3-sentinel-snap"). */
  snapshotPrefix?: string;
  /** Container name prefix and ownership scope (defaults to `boat.sandboxPrefix`). */
  containerPrefix?: string;
  /** Non-root user T3 and every exec run as (default "user"; created when the image lacks it). */
  user?: string;
  /** Existing Docker network to attach containers to. */
  network?: string;
  pidsLimit?: number;
  shmSize?: string;
  /** Sentinel size names -> Docker limits, merged over the defaults. */
  sizeMap?: Record<string, DockerSizeSpec>;
  /** Run Docker on this host over SSH; omitted: the local Docker daemon. */
  ssh?: DockerSshConfig;
}

const REPOSITORY = String.raw`(?:[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]{1,5})?/)?[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*`;
const IMAGE_RE = new RegExp(`^${REPOSITORY}(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`);
const REPOSITORY_RE = new RegExp(`^${REPOSITORY}$`);
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** Docker names and ids: never starts with "-", so a value can never be read as a CLI flag. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const SSH_USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const SSH_HOST_RE = /^[A-Za-z0-9:][A-Za-z0-9.:_-]{0,252}$/;
/** Plain absolute or `~/` paths: ssh splits `-o` file options on spaces and expands `%` tokens. */
const SSH_PATH_RE = /^(?:~\/|\/)[A-Za-z0-9._/@+=,-]+$/;
const BYTES_RE = /^[1-9][0-9]{0,15}[bkmg]?$/i;

export function isValidDockerImage(value: string): boolean {
  return value.length <= 512 && IMAGE_RE.test(value);
}

export function isValidSnapshotTag(value: string): boolean {
  return TAG_RE.test(value);
}

export function isValidContainerRef(value: string): boolean {
  return NAME_RE.test(value);
}

/** Bytes of a Docker size string ("4g", "512m"). */
export function dockerBytes(value: string): number {
  const unit = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[value.slice(-1).toLowerCase()];
  return unit ? Number(value.slice(0, -1)) * unit : Number(value);
}

/**
 * Validates one `provider: { type: docker }` block. Every value that reaches a `docker` or `ssh`
 * command line is checked here, for the YAML config and for `new DockerProvider()` alike.
 */
export function parseDockerProviderConfig(raw: Record<string, unknown>, path: string): DockerProviderConfig {
  const fail = (field: string, expected: string): never => {
    throw new Error(`Config invalid: ${path}.${field} must be ${expected}`);
  };
  const text = (obj: Record<string, unknown>, key: string, field: string, ok: (v: string) => boolean, expected: string) => {
    const value = obj[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || !ok(value.trim())) return fail(field, expected);
    return value.trim();
  };
  const integer = (obj: Record<string, unknown>, key: string, field: string, min: number, max: number) => {
    const value = obj[key];
    if (value === undefined || value === null) return undefined;
    // `${VAR}` placeholders expand to strings
    const n = typeof value === "string" && /^[0-9]+$/.test(value.trim()) ? Number(value) : value;
    if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) {
      return fail(field, `a whole number from ${min} through ${max}`);
    }
    return n;
  };
  const choice = <T extends string>(obj: Record<string, unknown>, key: string, field: string, values: readonly T[]) => {
    const value = obj[key];
    if (value === undefined || value === null) return undefined;
    if (!values.includes(value as T)) return fail(field, values.map((v) => `"${v}"`).join(", "));
    return value as T;
  };
  const mapping = (value: unknown, field: string): Record<string, unknown> | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) return fail(field, "an object");
    return value as Record<string, unknown>;
  };

  const baseImage = text(raw, "baseImage", "baseImage", isValidDockerImage, "a Docker image reference such as ubuntu:24.04");
  const snapshotPrefix = text(
    raw, "snapshotPrefix", "snapshotPrefix",
    (v) => v.length <= 200 && REPOSITORY_RE.test(v),
    "a lowercase Docker repository name without a tag",
  );
  const containerPrefix = text(
    raw, "containerPrefix", "containerPrefix",
    (v) => v.length <= 48 && NAME_RE.test(v),
    "up to 48 letters, digits, '_', '.' or '-', starting with a letter or digit",
  );
  const user = text(raw, "user", "user", (v) => USER_RE.test(v) && v !== "root", "a non-root Linux user name");
  const network = text(
    raw, "network", "network",
    (v) => NAME_RE.test(v) && v !== "host" && v !== "none",
    'the name of a Docker network ("host" and "none" are not supported)',
  );
  const pidsLimit = integer(raw, "pidsLimit", "pidsLimit", 1, 4_194_304);
  const shmSize = text(raw, "shmSize", "shmSize", (v) => BYTES_RE.test(v), 'a Docker size such as "1g" or "512m"');

  const rawSizes = mapping(raw.sizeMap, "sizeMap");
  const sizeMap: Record<string, DockerSizeSpec> = {};
  for (const [size, entry] of Object.entries(rawSizes ?? {})) {
    if (!NAME_RE.test(size)) fail("sizeMap", "keyed by simple size names");
    const spec = mapping(entry, `sizeMap.${size}`) ?? fail(`sizeMap.${size}`, "an object with cpus and memory");
    const cpusText = String(spec.cpus ?? "").trim();
    const cpus = /^[0-9]{1,4}(?:\.[0-9]{1,3})?$/.test(cpusText) ? Number(cpusText) : 0;
    if (cpus <= 0) fail(`sizeMap.${size}.cpus`, "a positive number such as 2 or 1.5");
    const memory = text(spec, "memory", `sizeMap.${size}.memory`, (v) => BYTES_RE.test(v), 'a Docker size such as "4g"');
    if (!memory) return fail(`sizeMap.${size}.memory`, 'a Docker size such as "4g"');
    sizeMap[size] = { cpus, memory };
  }

  const rawSsh = mapping(raw.ssh, "ssh");
  let ssh: DockerSshConfig | undefined;
  if (rawSsh) {
    const host = text(rawSsh, "host", "ssh.host", (v) => SSH_HOST_RE.test(v), "a hostname or IP address");
    if (!host) return fail("ssh.host", "a hostname or IP address");
    const port = integer(rawSsh, "port", "ssh.port", 1, 65_535);
    const sshUser = text(rawSsh, "user", "ssh.user", (v) => SSH_USER_RE.test(v), "a user name");
    const pathHint = "an absolute or ~/ path without spaces";
    const identityFile = text(rawSsh, "identityFile", "ssh.identityFile", (v) => SSH_PATH_RE.test(v), pathHint);
    const knownHostsFile = text(rawSsh, "knownHostsFile", "ssh.knownHostsFile", (v) => SSH_PATH_RE.test(v), pathHint);
    const strictHostKeyChecking = choice(rawSsh, "strictHostKeyChecking", "ssh.strictHostKeyChecking", ["yes", "accept-new", "no"] as const);
    const portForwardMode = choice(rawSsh, "portForwardMode", "ssh.portForwardMode", ["ssh-tunnel", "direct"] as const);
    const publishHost = text(
      rawSsh, "publishHost", "ssh.publishHost",
      (v) => isIPv4(v) && !v.startsWith("0."),
      "one specific IPv4 address of the Docker host (never 0.0.0.0)",
    );
    if (portForwardMode === "direct" && (!publishHost || publishHost.startsWith("127."))) {
      fail("ssh.publishHost", 'an address Sentinel can reach (not loopback) when portForwardMode is "direct"');
    }
    ssh = {
      host,
      ...(port !== undefined ? { port } : {}),
      ...(sshUser ? { user: sshUser } : {}),
      ...(identityFile ? { identityFile } : {}),
      ...(knownHostsFile ? { knownHostsFile } : {}),
      ...(strictHostKeyChecking ? { strictHostKeyChecking } : {}),
      ...(portForwardMode ? { portForwardMode } : {}),
      ...(publishHost ? { publishHost } : {}),
    };
  }

  return {
    type: "docker",
    ...(baseImage ? { baseImage } : {}),
    ...(snapshotPrefix ? { snapshotPrefix } : {}),
    ...(containerPrefix ? { containerPrefix } : {}),
    ...(user ? { user } : {}),
    ...(network ? { network } : {}),
    ...(pidsLimit !== undefined ? { pidsLimit } : {}),
    ...(shmSize ? { shmSize } : {}),
    ...(Object.keys(sizeMap).length > 0 ? { sizeMap } : {}),
    ...(ssh ? { ssh } : {}),
  };
}

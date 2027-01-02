import { randomBytes } from "node:crypto";
import { closeSync, mkdtempSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDockerCommand, type DockerCommandResult, type DockerCommandRunner } from "./docker-command.ts";
import {
  DOCKER_DEFAULT_BASE_IMAGE,
  DOCKER_DEFAULT_PIDS_LIMIT,
  DOCKER_DEFAULT_SHM_SIZE,
  DOCKER_DEFAULT_SIZE_MAP,
  DOCKER_DEFAULT_SNAPSHOT_PREFIX,
  DOCKER_DEFAULT_USER,
  dockerBytes,
  isValidContainerRef,
  isValidSnapshotTag,
  parseDockerProviderConfig,
  type DockerProviderConfig,
  type DockerSizeSpec,
  type DockerSshConfig,
} from "./docker-config.ts";
import { SshTunnelManager, type SshTunnelManagerOptions } from "./docker-tunnels.ts";
import {
  ResumeRejectedError,
  type CommandOptions,
  type CreateSandboxOptions,
  type ExecResult,
  type ExposedEndpoint,
  type ProviderCapability,
  type ResumeResult,
  type SandboxInfo,
  type SandboxProvider,
} from "./types.ts";

const T3_PORT = 3773;
/** Docker refuses images past 127 layers and every bake adds one: squash well before that. */
const MAX_SNAPSHOT_LAYERS = 60;
const LABEL = "t3.sentinel";

/** Sets `$HOME` and friends from passwd: an image may carry an `ENV HOME` meant for root. */
const USER_ENV = `u=$(id -un); HOME=$(getent passwd "$u" | cut -d: -f6); export HOME USER="$u" LOGNAME="$u" SHELL=/bin/bash`;

const RESOLVE_PATH = `case "$1" in "~") d=$HOME ;; "~/"*) d="$HOME/\${1#??}" ;; /*) d=$1 ;; *) d="$HOME/$1" ;; esac`;

/**
 * Container main process (under docker's `--init`): idles, and on `docker stop` asks every process to
 * finish, so T3 closes its database instead of being killed with the container.
 */
const INIT_SCRIPT = `trap 'trap "" TERM; kill -TERM -1 2>/dev/null; i=0
while [ $i -lt 32 ]; do
  left=0
  for p in /proc/[0-9]*; do case "\${p#/proc/}" in 1|$$) ;; *) read -r c <"$p/stat" 2>/dev/null && case "$c" in *") Z "*) ;; *) left=1 ;; esac ;; esac; done
  [ $left = 1 ] || break
  i=$((i+1)); sleep 0.25
done; exit 0' TERM INT
while :; do sleep 86400 & wait $!; done`;

/** Root, once per container: the tools `provision-base.sh` expects and the run user with passwordless sudo. */
const BOOTSTRAP_SCRIPT = `set -eu
u=$1
missing() {
  for c in awk bash curl flock git pkill setsid shred socat sudo tar timeout unzip xz; do
    command -v "$c" >/dev/null 2>&1 || printf ' %s' "$c"
  done
  [ -e /etc/ssl/certs/ca-certificates.crt ] || printf ' ca-certificates'
}
m=$(missing)
if [ -n "$m" ]; then
  if ! command -v apt-get >/dev/null 2>&1; then
    echo "image lacks:$m; use a Debian or Ubuntu based baseImage, or one that has them" >&2
    exit 1
  fi
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null
  apt-get install -y -qq --no-install-recommends bash ca-certificates coreutils curl gawk git openssh-client procps socat sudo tar unzip util-linux xz-utils >/dev/null
  rm -rf /var/lib/apt/lists/*
  m=$(missing)
  [ -z "$m" ] || { echo "image still lacks:$m" >&2; exit 1; }
fi
id -u "$u" >/dev/null 2>&1 || useradd -m -s /bin/bash "$u"
[ "$(id -u "$u")" != 0 ] || { echo "user $u is root in this image" >&2; exit 1; }
# Sentinel's default workdirs live under /home/user, whatever the run user is called
if [ ! -d /home/user ]; then mkdir -p /home/user; chown "$u:" /home/user; fi
# Mirror InstaBox's /home/user -> /data/home alignment so pooled environments mixing Docker and
# InstaBox share portable home paths. Never create /data/tmp: provision-base.sh reads it as InstaBox's data disk.
if [ ! -e /data/home ] && [ ! -L /data/home ]; then
  mkdir -p /data
  ln -s /home/user /data/home
fi
printf '%s ALL=(ALL) NOPASSWD:ALL\\n' "$u" >/etc/sudoers.d/90-t3-sentinel
chmod 440 /etc/sudoers.d/90-t3-sentinel`;

/**
 * Runs a script received on stdin, as `bash -lc` would. Args: nonce, script bytes, timeout seconds.
 * The byte count refuses a script cut short by a dropped connection, and the exit line on stderr
 * tells the script's own status from a docker or ssh failure.
 */
const EXEC_SCRIPT = `${USER_ENV}
m=$(umask); umask 077
d=/dev/shm; [ -w "$d" ] || d=/tmp
f="$d/.t3s-exec-$1"
cat >"$f" || exit 125
if [ "$(wc -c <"$f")" -ne "$2" ]; then rm -f "$f"; echo "script arrived incomplete" >&2; exit 125; fi
umask "$m"; cd "$HOME" 2>/dev/null || cd /
timeout -k 5 "$3" sh -c 'echo "$PPID" >"$1.pid"; exec bash -lc "$2" bash "$1"' sh "$f" 'eval "set --
$(cat "$1"; rm -f "$1")"' </dev/null
rc=$?
rm -f "$f" "$f.pid"
printf '\\nt3s-exit-%s:%s\\n' "$1" "$rc" >&2`;

/** Ends an exec whose caller gave up: killing the local client leaves the command running inside. */
const KILL_EXEC_SCRIPT = `for d in /dev/shm /tmp; do f="$d/.t3s-exec-$1"; [ -r "$f.pid" ] && kill -TERM "$(cat "$f.pid")"; rm -f "$f"; done 2>/dev/null; :`;

const UPLOAD_SCRIPT = `set -eu
${USER_ENV}
${RESOLVE_PATH}
if [ -L "$d" ]; then d=$(readlink -f "$d"); fi
mkdir -p "$(dirname "$d")"
t="$d.t3s-up.$3"
trap 'rm -f "$t"' EXIT
umask 077
cat >"$t"
[ "$(wc -c <"$t")" -eq "$2" ] || { echo "file arrived incomplete" >&2; exit 1; }
mv -f "$t" "$d"`;

const DOWNLOAD_SCRIPT = `${USER_ENV}
${RESOLVE_PATH}
exec cat "$d"`;

/**
 * T3 and most dev servers listen on the container's loopback, which Docker cannot publish. Root runs a
 * relay from the container's own address to that loopback. T3's relay uses the published port; the
 * others take a port of their own, so a dev server that later binds every address finds its port free.
 * Args: container IP, target port, fixed relay port (0: pick one).
 */
const RELAY_SCRIPT = `ip=$1; p=$2; fixed=$3
st=/run/t3s-relay-$p
listening() { cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -Eq ": $1:$(printf %04X "$2") [0-9A-F]+:0000 0A "; }
if [ -r "$st" ] && read -r pid rp <"$st" && tr '\\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -qF "TCP4-LISTEN:$rp,bind=$ip,"; then
  echo "t3s-relay:$rp"; exit 0
fi
cat >/run/t3s-relay.sh <<'SH'
if (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; then exec socat -t 10 STDIO "TCP4:127.0.0.1:$1,nodelay"; fi
exec socat -t 10 STDIO "TCP6:[::1]:$1,nodelay"
SH
if [ "$fixed" != 0 ]; then to="TCP4:127.0.0.1:$p,nodelay"; else to="EXEC:bash /run/t3s-relay.sh $p"; fi
i=0
while [ $i -lt 20 ]; do
  rp=$fixed
  [ "$rp" != 0 ] || rp=$((20000 + (p + i * 997) % 12000))
  setsid nohup socat -t 10 "TCP4-LISTEN:$rp,bind=$ip,reuseaddr,fork,nodelay" "$to" </dev/null >/dev/null 2>&1 &
  pid=$!
  n=0
  while [ $n -lt 50 ] && kill -0 $pid 2>/dev/null; do
    if listening "0*[1-9A-F][0-9A-F]*" $rp; then echo "$pid $rp" >"$st"; echo "t3s-relay:$rp"; exit 0; fi
    n=$((n+1)); sleep 0.05
  done
  kill $pid 2>/dev/null
  # T3 itself listens on every address: the published port reaches it without a relay
  if [ "$fixed" != 0 ] && listening '0+' "$fixed"; then echo "t3s-relay:$fixed"; exit 0; fi
  [ "$fixed" = 0 ] || break
  i=$((i+1))
done
echo "no relay port available for $p" >&2; exit 1`;

/** After `docker start`: drops pid files of the previous run and restarts what systemd would have restarted. */
const START_SERVICES_SCRIPT = `cd ~/.t3-sentinel 2>/dev/null || exit 0
rm -f ./*-supervisor.pid ./*-child.pid
[ -f provisioned ] || exit 0
for s in ./*-supervisor.sh; do
  [ -f "$s" ] || continue
  nohup setsid bash "$PWD/\${s#./}" </dev/null >/dev/null 2>&1 &
done`;

interface InspectedContainer {
  Id: string;
  Image: string;
  State: { Status: string; Running?: boolean; Paused?: boolean; FinishedAt?: string };
  Config: { Labels?: Record<string, string> | null; Env?: string[] | null };
  HostConfig?: { NanoCpus?: number; Memory?: number };
  NetworkSettings?: {
    Ports?: Record<string, Array<{ HostIp: string; HostPort: string }> | null> | null;
    Networks?: Record<string, { IPAddress?: string }> | null;
  };
}

export interface DockerProviderOptions extends Omit<DockerProviderConfig, "type"> {
  /** Directory for `docker-tunnels.json` (local ports of SSH tunnels). */
  stateDir: string;
  /** `boat.sandboxPrefix`, used when `containerPrefix` is omitted. */
  sandboxPrefix?: string;
  /** Injected for tests. */
  run?: DockerCommandRunner;
  /** Injected for tests. */
  tunnels?: Omit<SshTunnelManagerOptions, "argv" | "registryPath">;
  /** Injected for tests. */
  maxSnapshotLayers?: number;
}

/** docker or ssh ran and answered with a failure. */
class DockerCliError extends Error {
  constructor(message: string, readonly transport: boolean) {
    super(message);
    this.name = "DockerCliError";
  }
}

/**
 * Disposable containers on a self-hosted Docker daemon: the local one, or a remote Linux host's over SSH.
 *
 * - Containers are unprivileged, capped (CPU, memory, pids) and publish T3's port on one address only.
 * - Everything a chat writes stays in the container's writable layer: `docker commit` needs it there, and
 *   deleting the container deletes it.
 * - No systemd: T3 and the watchdog run under `provision-base.sh` supervisor mode, like on Celesto.
 * - Only containers labelled by this Sentinel (and this prefix) are ever listed, stopped or removed.
 */
export class DockerProvider implements SandboxProvider {
  readonly name = "docker";
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set<ProviderCapability>(["pause", "snapshots"]);
  readonly appliesSizeOnResume = true;

  private readonly baseImage: string;
  private readonly snapshotPrefix: string;
  private readonly prefix: string;
  private readonly user: string;
  private readonly network?: string;
  private readonly pidsLimit: number;
  private readonly shmSize: string;
  private readonly sizeMap: Record<string, DockerSizeSpec>;
  private readonly ssh?: DockerSshConfig;
  private readonly runCommand: DockerCommandRunner;
  private readonly maxSnapshotLayers: number;
  private readonly tunnels?: SshTunnelManager;
  private controlDir: string | null = null;
  private restoring = false;
  /** Sentinel names whose `create()` has not returned: `list()` hides them from the orphan reaper. */
  private readonly creating = new Set<string>();

  constructor(opts: DockerProviderOptions) {
    const cfg = parseDockerProviderConfig(opts as unknown as Record<string, unknown>, "provider");
    this.baseImage = cfg.baseImage ?? DOCKER_DEFAULT_BASE_IMAGE;
    this.snapshotPrefix = cfg.snapshotPrefix ?? DOCKER_DEFAULT_SNAPSHOT_PREFIX;
    this.prefix = cfg.containerPrefix ?? opts.sandboxPrefix ?? "t3s-";
    if (!isValidContainerRef(this.prefix)) {
      throw new Error(`boat.sandboxPrefix "${this.prefix}" is not usable in a container name; set provider.containerPrefix`);
    }
    this.user = cfg.user ?? DOCKER_DEFAULT_USER;
    this.network = cfg.network;
    this.pidsLimit = cfg.pidsLimit ?? DOCKER_DEFAULT_PIDS_LIMIT;
    this.shmSize = cfg.shmSize ?? DOCKER_DEFAULT_SHM_SIZE;
    this.sizeMap = { ...DOCKER_DEFAULT_SIZE_MAP, ...cfg.sizeMap };
    this.ssh = cfg.ssh;
    this.runCommand = opts.run ?? runDockerCommand;
    this.maxSnapshotLayers = opts.maxSnapshotLayers ?? MAX_SNAPSHOT_LAYERS;
    if (this.ssh) {
      this.tunnels = new SshTunnelManager({
        ...opts.tunnels,
        registryPath: join(opts.stateDir, "docker-tunnels.json"),
        // Its own connection: closing the shared one must not drop the forwards
        argv: (forward) => [
          ...this.sshArgs(),
          "-o", "ControlPath=none",
          "-o", "ExitOnForwardFailure=yes",
          "-N", "-L", forward,
          "--", this.ssh!.host,
        ],
      });
    }
  }

  // ------------------------------------------------------------ Commands

  private sshArgs(): string[] {
    const ssh = this.ssh!;
    return [
      "ssh", "-T", "-x", "-a",
      "-p", String(ssh.port ?? 22),
      "-l", ssh.user ?? "root",
      ...(ssh.identityFile ? ["-i", ssh.identityFile, "-o", "IdentitiesOnly=yes"] : []),
      ...(ssh.knownHostsFile ? ["-o", `UserKnownHostsFile=${ssh.knownHostsFile}`] : []),
      "-o", `StrictHostKeyChecking=${ssh.strictHostKeyChecking ?? "accept-new"}`,
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=15",
      "-o", "ServerAliveInterval=15",
      "-o", "ServerAliveCountMax=4",
      "-o", "LogLevel=ERROR",
    ];
  }

  /** Command line on the Docker host. Over SSH a shell parses it there, so every argument is quoted. */
  private argv(command: string[]): string[] {
    if (!this.ssh) return command;
    // One shared connection: a new SSH handshake per docker command would dominate every call
    this.controlDir ??= mkdtempSync(join(tmpdir(), "t3s-ssh-"));
    return [
      ...this.sshArgs(),
      "-o", "ClearAllForwardings=yes",
      "-o", "ControlMaster=auto",
      "-o", `ControlPath=${join(this.controlDir, "m")}`,
      "-o", "ControlPersist=60",
      "--", this.ssh.host,
      command.map(shellQuote).join(" "),
    ];
  }

  private async raw(
    command: string[],
    opts: { timeoutMs?: number; signal?: AbortSignal; stdin?: string | { file: string }; stdoutFd?: number } = {},
  ): Promise<DockerCommandResult> {
    const what = command.slice(0, 2).join(" ");
    if (opts.signal?.aborted) throw new Error(`${what} aborted`);
    const res = await this.runCommand({
      argv: this.argv(command),
      timeoutMs: opts.timeoutMs ?? 60_000,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(opts.stdoutFd !== undefined ? { stdoutFd: opts.stdoutFd } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (opts.signal?.aborted) throw new Error(`${what} aborted`);
    return res;
  }

  /** Error text never includes the command line: only docker's or ssh's own message. */
  private failure(command: string[], res: DockerCommandResult): DockerCliError {
    const what = command.slice(0, 2).join(" ");
    if (res.timedOut) return new DockerCliError(`${what} timed out`, true);
    const detail = (res.stderr.trim() || res.stdout.trim()).slice(-600);
    if (this.ssh && res.exitCode === 255) return new DockerCliError(`ssh to Docker host ${this.ssh.host} failed: ${detail}`, true);
    return new DockerCliError(`${what} failed: ${detail || `exit ${res.exitCode}`}`, res.exitCode === null);
  }

  private async run(command: string[], opts: Parameters<DockerProvider["raw"]>[1] = {}): Promise<string> {
    const res = await this.raw(command, opts);
    if (res.exitCode !== 0) throw this.failure(command, res);
    return res.stdout;
  }

  /** One of the fixed scripts above, inside the container. */
  private script(id: string, as: "root" | "user", script: string, args: string[]): string[] {
    return ["docker", "exec", "-i", "-u", as === "root" ? "0:0" : this.user, checkId(id), "sh", "-c", script, "t3s", ...args];
  }

  // ---------------------------------------------------------- Inspection

  private async inspect(id: string): Promise<InspectedContainer | null> {
    const command = ["docker", "inspect", "--type", "container", checkId(id)];
    const res = await this.raw(command);
    if (res.exitCode !== 0) {
      if (isMissing(res.stderr)) return null;
      throw this.failure(command, res);
    }
    const container = (JSON.parse(res.stdout) as InspectedContainer[])[0];
    if (!container) return null;
    // An id this Sentinel did not create: refuse before any command could touch someone else's container
    if (container.Config.Labels?.[LABEL] !== "true") throw new Error(`container ${id} was not created by t3-sentinel; refusing to use it`);
    return container;
  }

  private async mustInspect(id: string): Promise<InspectedContainer> {
    const container = await this.inspect(id);
    if (!container) throw new Error(`docker container ${id} not found`);
    return container;
  }

  async info(id: string): Promise<SandboxInfo> {
    const c = await this.mustInspect(id);
    const state = normalizeState(c.State.Status);
    const finished = c.State.FinishedAt;
    return {
      id: c.Id,
      name: c.Config.Labels?.[`${LABEL}.name`],
      state,
      stoppedAt: state === "stopped" && finished && !finished.startsWith("0001-") ? finished : null,
    };
  }

  async list(): Promise<SandboxInfo[]> {
    const out = await this.run([
      "docker", "ps", "--all", "--no-trunc",
      "--filter", `label=${LABEL}=true`,
      "--filter", `label=${LABEL}.prefix=${this.prefix}`,
      "--format", `{{.ID}}|{{.State}}|{{.Label "${LABEL}.name"}}`,
    ]);
    const all = out.split("\n").filter(Boolean).map((line): SandboxInfo => {
      const [id = "", state = "", ...name] = line.split("|");
      return { id, name: name.join("|"), state: normalizeState(state), stoppedAt: null };
    });
    this.reconcileTunnels(all);
    return all.filter((s) => !this.creating.has(s.name ?? ""));
  }

  /** Closes tunnels of containers that stopped on their own and reopens those a Sentinel restart lost. */
  private reconcileTunnels(all: SandboxInfo[]): void {
    const tunnels = this.tunnels;
    if (!tunnels || this.restoring) return;
    const running = new Set(all.filter((s) => s.state === "running").map((s) => s.id));
    const gone = tunnels.containers().filter((id) => !running.has(id));
    const lost = tunnels.missing().filter((t) => running.has(t.containerId));
    if (gone.length === 0 && lost.length === 0) return;
    this.restoring = true;
    void (async () => {
      for (const id of gone) await tunnels.close(id);
      for (const { containerId, port } of lost) {
        await this.exposePort(containerId, port).catch((err) => {
          console.warn(`[docker] could not reopen the tunnel to ${containerId.slice(0, 12)}:${port}:`, err instanceof Error ? err.message : err);
        });
      }
    })().finally(() => {
      this.restoring = false;
    });
  }

  // ----------------------------------------------------------- Lifecycle

  private limits(spec: DockerSizeSpec): string[] {
    // Swap capped with memory: a chat over its limit must not push the host's other services into swap
    return ["--cpus", String(spec.cpus), "--memory", spec.memory, "--memory-swap", spec.memory];
  }

  async create(opts: CreateSandboxOptions): Promise<string> {
    const spec = Object.hasOwn(this.sizeMap, opts.size) ? this.sizeMap[opts.size] : undefined;
    if (!spec) throw new Error(`Unknown sandbox size "${opts.size}" for the docker provider; add it to provider.sizeMap`);
    if (!opts.name || /[\u0000-\u001f]/.test(opts.name)) throw new Error("Invalid sandbox name");
    const scoped = opts.name.startsWith(this.prefix) ? opts.name : `${this.prefix}${opts.name}`;
    const containerName = scoped.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 128);

    this.creating.add(opts.name);
    try {
      const snapshot = opts.fromSnapshot ? await this.findSnapshot(opts.fromSnapshot) : null;
      if (opts.fromSnapshot && !snapshot) {
        console.warn(`[docker] snapshot "${opts.fromSnapshot}" is not on the Docker host; starting ${opts.name} from ${this.baseImage}`);
      }
      // `create` then `start`: a failed `run` would leave a container behind without telling its id
      const out = await this.run(
        [
          "docker", "create",
          "--name", containerName,
          "--hostname", containerName.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 63).replace(/-+$/, ""),
          "--label", `${LABEL}=true`,
          "--label", `${LABEL}.name=${opts.name}`,
          "--label", `${LABEL}.size=${opts.size}`,
          "--label", `${LABEL}.prefix=${this.prefix}`,
          ...this.limits(spec),
          "--pids-limit", String(this.pidsLimit),
          "--shm-size", this.shmSize,
          ...(this.network ? ["--network", this.network] : []),
          "--publish", `${this.ssh?.publishHost ?? "127.0.0.1"}::${T3_PORT}`,
          "--env", "LANG=C.UTF-8",
          "--env", "T3_SENTINEL_SUPERVISOR=1",
          "--env", "T3_SENTINEL_INSTALL_NODE=1",
          "--init", "--no-healthcheck", "--stop-signal", "SIGTERM",
          "--user", "0:0", "--workdir", "/",
          // A missing snapshot must fail, never be looked up in a public registry
          ...(snapshot ? ["--pull", "never"] : []),
          "--entrypoint", "/bin/sh",
          snapshot ?? this.baseImage,
          "-c", INIT_SCRIPT,
        ],
        { timeoutMs: 15 * 60_000 },
      );
      const id = out.trim().split("\n").pop()?.trim() ?? "";
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("docker create returned no container id");
      try {
        await this.run(["docker", "start", id], { timeoutMs: 120_000 });
        await this.run(this.script(id, "root", BOOTSTRAP_SCRIPT, [this.user]), { timeoutMs: 15 * 60_000 });
      } catch (err) {
        // The caller never learns this id, so nothing else would remove the container promptly
        await this.delete(id).catch(() => {});
        throw err;
      }
      return id;
    } finally {
      this.creating.delete(opts.name);
    }
  }

  async pause(id: string, opts?: { signal?: AbortSignal }): Promise<void> {
    const container = await this.mustInspect(id);
    await this.tunnels?.close(container.Id);
    await this.run(["docker", "stop", "-t", "10", container.Id], { timeoutMs: 90_000, signal: opts?.signal });
  }

  async resume(id: string, size: string): Promise<ResumeResult> {
    const c = await this.inspect(id);
    if (!c || c.State.Status === "removing" || c.State.Status === "dead") return "data_expired";
    try {
      if (c.State.Paused) {
        await this.run(["docker", "unpause", c.Id]);
      } else if (!c.State.Running) {
        const spec = Object.hasOwn(this.sizeMap, size) ? this.sizeMap[size] : undefined;
        const current = c.HostConfig;
        if (spec && (current?.NanoCpus !== Math.round(spec.cpus * 1e9) || current?.Memory !== dockerBytes(spec.memory))) {
          await this.run(["docker", "update", ...this.limits(spec), c.Id]);
        }
        await this.run(["docker", "start", c.Id], { timeoutMs: 120_000 });
        await this.execOk(c.Id, START_SERVICES_SCRIPT, 30);
      }
    } catch (err) {
      if (!(err instanceof DockerCliError)) throw err;
      if (isMissing(err.message)) return "data_expired";
      throw err.transport ? err : new ResumeRejectedError(err.message);
    }
    return "resumed";
  }

  async canResize(_id: string, targetSize: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const spec = Object.hasOwn(this.sizeMap, targetSize) ? this.sizeMap[targetSize] : undefined;
    if (!spec) return { ok: false, reason: `size "${targetSize}" is not in provider.sizeMap` };
    const out = await this.run(["docker", "info", "--format", "{{.NCPU}} {{.MemTotal}}"]);
    const [cpus = 0, memory = 0] = out.trim().split(" ").map(Number);
    if (spec.cpus > cpus) return { ok: false, reason: `it needs ${spec.cpus} CPUs and the Docker host has ${cpus}` };
    if (dockerBytes(spec.memory) > memory) return { ok: false, reason: `it needs ${spec.memory} of memory, more than the Docker host has` };
    return { ok: true };
  }

  async delete(id: string): Promise<void> {
    const container = await this.inspect(id);
    await this.tunnels?.close(container?.Id ?? id);
    if (!container) return;
    const command = ["docker", "rm", "-f", "-v", container.Id];
    const res = await this.raw(command, { timeoutMs: 120_000 });
    if (res.exitCode !== 0 && !isMissing(res.stderr) && !/removal of container .* is already in progress/i.test(res.stderr)) {
      throw this.failure(command, res);
    }
  }

  // ----------------------------------------------------------- Snapshots

  private snapshotRef(name: string): string {
    if (!isValidSnapshotTag(name)) throw new Error(`Invalid snapshot name ${JSON.stringify(name)} for the docker provider`);
    return `${this.snapshotPrefix}:${name}`;
  }

  private async findSnapshot(name: string): Promise<string | null> {
    const ref = this.snapshotRef(name);
    const command = ["docker", "image", "inspect", "--format", "{{.Id}}", ref];
    const res = await this.raw(command);
    if (res.exitCode === 0) return ref;
    if (isMissing(res.stderr)) return null;
    throw this.failure(command, res);
  }

  async saveSnapshot(id: string, name: string, opts?: { signal?: AbortSignal; diskOnly?: boolean }): Promise<void> {
    const ref = this.snapshotRef(name);
    const c = await this.mustInspect(id);
    if (opts?.diskOnly && c.State.Running) await this.pause(c.Id, { signal: opts.signal });
    const long = { timeoutMs: 30 * 60_000, signal: opts?.signal };
    // Overrides the container's ownership label: whatever runs from this image is not Sentinel's by itself
    const labels = `LABEL ${LABEL}=snapshot ${LABEL}.snapshot=${this.snapshotPrefix}`;
    const layers = Number((await this.raw(["docker", "image", "inspect", "--format", "{{len .RootFS.Layers}}", c.Image])).stdout.trim());
    if (layers >= this.maxSnapshotLayers) {
      const env = (c.Config.Env ?? []).filter((e) => /^[A-Za-z_][A-Za-z0-9_]*=[^\r\n]*$/.test(e)).map((e) => {
        const at = e.indexOf("=");
        return ["--change", `ENV ${e.slice(0, at)}="${e.slice(at + 1).replace(/[\\"$]/g, "\\$&")}"`];
      });
      const flatten = 'set -o pipefail; id=$1; shift; docker export "$id" | docker import "$@" -';
      const out = await this.run(["bash", "-c", flatten, "t3s", c.Id, "--change", labels, ...env.flat()], long);
      const image = out.trim();
      if (!/^(?:sha256:)?[a-f0-9]{64}$/.test(image)) throw new Error("docker import returned no image id");
      await this.run(["docker", "tag", image, ref]);
    } else {
      await this.run(["docker", "commit", "--change", labels, c.Id, ref], long);
    }
    // The image this one replaced lost its tag. Docker keeps it while a container still uses it.
    await this.run(
      ["docker", "image", "prune", "--force", "--filter", `label=${LABEL}.snapshot=${this.snapshotPrefix}`],
      { timeoutMs: 10 * 60_000 },
    ).catch((err) => console.warn("[docker] could not prune replaced snapshots:", err instanceof Error ? err.message : err));
  }

  async listSnapshots(): Promise<string[]> {
    const out = await this.run(["docker", "image", "ls", "--format", "{{.Tag}}", this.snapshotPrefix]);
    return [...new Set(out.split("\n").map((t) => t.trim()).filter((t) => t && t !== "<none>"))];
  }

  // --------------------------------------------------------------- Ports

  /** `visibility` does not apply: an endpoint is only reachable from Sentinel (or on `publishHost`). */
  async exposePort(id: string, port: number, _opts?: { visibility?: "private" | "public" }): Promise<ExposedEndpoint> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`Invalid port ${port}`);
    const c = await this.mustInspect(id);
    if (!c.State.Running || c.State.Paused) throw new Error(`docker container ${id} is not running`);
    const networks = c.NetworkSettings?.Networks ?? {};
    const ip = (this.network ? networks[this.network] : undefined)?.IPAddress || Object.values(networks).find((n) => n.IPAddress)?.IPAddress;
    if (!ip) throw new Error(`docker container ${id} has no IP address`);

    const isT3 = port === T3_PORT;
    const relay = await this.run(this.script(c.Id, "root", RELAY_SCRIPT, [ip, String(port), String(isT3 ? T3_PORT : 0)]));
    const relayPort = relay.match(/^t3s-relay:(\d+)$/m)?.[1];
    if (!relayPort) throw new Error(`no relay for port ${port} in container ${id}`);

    let target = `${ip}:${relayPort}`;
    if (isT3) {
      const published = c.NetworkSettings?.Ports?.[`${T3_PORT}/tcp`]?.[0];
      if (!published) throw new Error(`docker container ${id} does not publish port ${T3_PORT}`);
      target = `${published.HostIp}:${published.HostPort}`;
    }
    // Ports other than T3's cannot be published on a running container, so "direct" tunnels those too
    if (this.tunnels && !(isT3 && this.ssh?.portForwardMode === "direct")) {
      return { url: `http://127.0.0.1:${await this.tunnels.open(c.Id, port, target)}` };
    }
    return { url: `http://${target}` };
  }

  // ------------------------------------------------------ Exec and files

  async exec(id: string, script: string, timeoutSecs = 120, opts?: CommandOptions): Promise<ExecResult> {
    const nonce = randomBytes(8).toString("hex");
    const secs = Math.max(1, Math.ceil(timeoutSecs));
    const command = this.script(id, "user", EXEC_SCRIPT, [nonce, String(Buffer.byteLength(script)), String(secs)]);
    const killRemote = () => void this.raw(this.script(id, "user", KILL_EXEC_SCRIPT, [nonce]), { timeoutMs: 30_000 }).catch(() => {});
    const startedAt = Date.now();
    let res: DockerCommandResult;
    try {
      // `timeout` ends the command inside; the local limit only covers a docker or ssh that hangs
      res = await this.raw(command, { stdin: script, timeoutMs: (secs + 60) * 1000, signal: opts?.signal });
    } catch (err) {
      if (opts?.signal?.aborted) killRemote();
      throw err;
    }
    if (res.timedOut) {
      killRemote();
      return { exitCode: null, stdout: res.stdout, stderr: `${res.stderr}\n[docker] command timed out after ${secs}s`, timedOut: true };
    }
    const marker = `\nt3s-exit-${nonce}:`;
    const at = res.stderr.lastIndexOf(marker);
    // No exit line: the script never finished (or never ran), which is not a result of the script
    if (at < 0) throw this.failure(command, res);
    const rest = res.stderr.slice(at + marker.length);
    const exitCode = Number.parseInt(rest, 10);
    let stderr = res.stderr.slice(0, at) + rest.replace(/^\d+\n?/, "");
    const timedOut = (exitCode === 124 || exitCode === 137) && Date.now() - startedAt >= secs * 1000;
    if (timedOut) stderr += `\n[docker] command timed out after ${secs}s`;
    return { exitCode, stdout: res.stdout, stderr, ...(timedOut ? { timedOut } : {}) };
  }

  async execOk(id: string, script: string, timeoutSecs = 120, opts?: CommandOptions): Promise<string> {
    const r = await this.exec(id, script, timeoutSecs, opts);
    if (r.exitCode !== 0) {
      const detail = (r.stderr.trim() || r.stdout.trim()).slice(-600);
      throw new Error(`remote command failed (exit ${r.exitCode}): ${detail}`);
    }
    return r.stdout;
  }

  async upload(id: string, localPath: string, remotePath: string, opts?: CommandOptions): Promise<void> {
    const args = [checkPath(remotePath), String(statSync(localPath).size), randomBytes(4).toString("hex")];
    await this.run(this.script(id, "user", UPLOAD_SCRIPT, args), {
      stdin: { file: localPath },
      timeoutMs: 30 * 60_000,
      signal: opts?.signal,
    });
  }

  async download(id: string, remotePath: string, localPath: string, timeoutSecs = 60): Promise<void> {
    const command = this.script(id, "user", DOWNLOAD_SCRIPT, [checkPath(remotePath)]);
    const tmp = `${localPath}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(tmp, "wx", 0o600);
    try {
      await this.run(command, { stdoutFd: fd, timeoutMs: timeoutSecs * 1000 });
      renameSync(tmp, localPath);
    } finally {
      closeSync(fd);
      rmSync(tmp, { force: true });
    }
  }

  /** Ends the SSH tunnels of this process; containers keep running. */
  dispose(): void {
    this.tunnels?.dispose();
    if (this.controlDir) rmSync(this.controlDir, { recursive: true, force: true });
    this.controlDir = null;
  }
}

function checkId(id: string): string {
  if (!isValidContainerRef(id)) throw new Error(`Invalid docker container id ${JSON.stringify(id)}`);
  return id;
}

function checkPath(path: string): string {
  if (!path || path.includes("\0")) throw new Error("Invalid remote path");
  return path;
}

function isMissing(message: string): boolean {
  return /no such (?:container|object|image)/i.test(message);
}

/** The reaper acts on "running" and "stopped" only. */
function normalizeState(status: string): string {
  if (status === "running") return "running";
  if (status === "removing") return "deleting";
  if (status === "restarting") return "starting";
  return "stopped";
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

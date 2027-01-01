import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname } from "node:path";

export interface TunnelProcess {
  readonly pid: number;
  readonly exited: Promise<unknown>;
  /** Last error output, for failure messages. */
  stderr(): string;
  kill(): void;
}

export interface SshTunnelManagerOptions {
  /** Full ssh argv for one forward, e.g. `127.0.0.1:40001:172.17.0.2:20001`. */
  argv: (forward: string) => string[];
  /** Remembers each tunnel's local port (0600), so URLs saved before a restart stay valid. */
  registryPath: string;
  /** Injected for tests. */
  spawn?: (argv: string[]) => TunnelProcess;
  /** Injected for tests. */
  isListening?: (port: number) => Promise<boolean>;
  /** Injected for tests. */
  freePort?: () => Promise<number>;
  readyTimeoutMs?: number;
  pollMs?: number;
}

interface RegistryEntry {
  containerId: string;
  port: number;
  localPort: number;
  pid?: number;
}

interface Tunnel {
  containerId: string;
  port: number;
  localPort: number;
  target: string;
  process: TunnelProcess | null;
  closed: boolean;
  failures: number;
  retry?: ReturnType<typeof setTimeout>;
}

const MAX_RETRY_MS = 30_000;

/** Every tunnel of this Sentinel process; killed when it exits, so no ssh outlives it. */
const liveProcesses = new Set<TunnelProcess>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const child of liveProcesses) child.kill();
  });
}

/**
 * Managed `ssh -N -L` forwards from Sentinel's loopback to ports on a remote Docker host. A tunnel
 * that drops is reopened on the same local port until its container is paused or deleted.
 */
export class SshTunnelManager {
  private readonly tunnels = new Map<string, Tunnel>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly spawn: (argv: string[]) => TunnelProcess;
  private readonly isListening: (port: number) => Promise<boolean>;
  private readonly freePort: () => Promise<number>;
  private disposed = false;

  constructor(private readonly opts: SshTunnelManagerOptions) {
    this.spawn = opts.spawn ?? spawnTunnel;
    this.isListening = opts.isListening ?? isLoopbackListening;
    this.freePort = opts.freePort ?? freeLoopbackPort;
  }

  /** Forwards a loopback port to `target` (`host:port` on the Docker host) and returns that local port. */
  open(containerId: string, port: number, target: string): Promise<number> {
    const key = `${containerId}:${port}`;
    const previous = this.pending.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.openNow(key, containerId, port, target));
    this.pending.set(key, run);
    return run.finally(() => {
      if (this.pending.get(key) === run) this.pending.delete(key);
    });
  }

  private async openNow(key: string, containerId: string, port: number, target: string): Promise<number> {
    if (this.disposed) throw new Error("docker provider is shut down");
    const current = this.tunnels.get(key);
    if (current?.process && current.target === target) return current.localPort;
    const saved = this.readRegistry().find((e) => e.containerId === containerId && e.port === port);
    if (current) await this.stop(key, current);
    else if (saved?.pid) await killOrphan(saved);

    let lastError = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      // The port a saved URL already points at comes first; a fresh one only when it is taken
      const localPort = attempt === 0 && saved ? saved.localPort : await this.freePort();
      // Something else answers there: a ready check could not tell it from our own tunnel
      if (await this.isListening(localPort)) {
        lastError = `local port ${localPort} is in use`;
        continue;
      }
      const tunnel: Tunnel = { containerId, port, localPort, target, process: null, closed: false, failures: 0 };
      this.tunnels.set(key, tunnel);
      const child = this.start(key, tunnel);
      const ready = await this.waitUntilReady(child, localPort);
      if (ready === true && !tunnel.closed) {
        this.remember({ containerId, port, localPort, pid: child.pid });
        return localPort;
      }
      const wasClosed = tunnel.closed;
      await this.stop(key, tunnel);
      if (wasClosed) throw new Error(`SSH tunnel to container ${containerId.slice(0, 12)} was closed while it was opening`);
      lastError = ready === true ? "closed" : ready;
      // Only a taken local port is worth another attempt; anything else fails the same way again
      if (!/address already in use|cannot listen to port/i.test(lastError)) break;
    }
    throw new Error(`SSH tunnel to container port ${port} failed: ${lastError}`);
  }

  private start(key: string, tunnel: Tunnel): TunnelProcess {
    installExitHook();
    const child = this.spawn(this.opts.argv(`127.0.0.1:${tunnel.localPort}:${tunnel.target}`));
    tunnel.process = child;
    liveProcesses.add(child);
    const startedAt = Date.now();
    void child.exited.catch(() => {}).then(() => {
      liveProcesses.delete(child);
      if (tunnel.process !== child) return;
      tunnel.process = null;
      if (tunnel.closed || this.tunnels.get(key) !== tunnel) return;
      tunnel.failures = Date.now() - startedAt > 60_000 ? 1 : tunnel.failures + 1;
      const delay = Math.min(1_000 * 2 ** (tunnel.failures - 1), MAX_RETRY_MS);
      tunnel.retry = setTimeout(() => {
        if (tunnel.closed || tunnel.process) return;
        try {
          const next = this.start(key, tunnel);
          this.remember({ containerId: tunnel.containerId, port: tunnel.port, localPort: tunnel.localPort, pid: next.pid });
        } catch (err) {
          // A timer has no caller to tell; the next `exposePort` opens it again
          console.warn("[docker] could not reopen an SSH tunnel:", err instanceof Error ? err.message : err);
        }
      }, delay);
      tunnel.retry.unref?.();
    });
    return child;
  }

  private async waitUntilReady(child: TunnelProcess, localPort: number): Promise<true | string> {
    let exited = false;
    void child.exited.catch(() => {}).then(() => {
      exited = true;
    });
    const deadline = Date.now() + (this.opts.readyTimeoutMs ?? 15_000);
    while (Date.now() < deadline) {
      await Bun.sleep(this.opts.pollMs ?? 50);
      if (exited) return child.stderr().trim().slice(-400) || "ssh exited";
      // ssh starts listening only after it has authenticated
      if (await this.isListening(localPort)) return true;
    }
    return child.stderr().trim().slice(-400) || "timed out";
  }

  private async stop(key: string, tunnel: Tunnel): Promise<void> {
    tunnel.closed = true;
    if (tunnel.retry) clearTimeout(tunnel.retry);
    if (this.tunnels.get(key) === tunnel) this.tunnels.delete(key);
    const child = tunnel.process;
    if (!child) return;
    child.kill();
    await Promise.race([child.exited.catch(() => {}), Bun.sleep(2_000)]);
  }

  /** Closes every tunnel of a container and forgets their ports. */
  async close(containerId: string): Promise<void> {
    const open = [...this.tunnels].filter(([, t]) => t.containerId === containerId);
    await Promise.all(open.map(([key, tunnel]) => this.stop(key, tunnel)));
    const entries = this.readRegistry();
    const mine = entries.filter((e) => e.containerId === containerId);
    if (mine.length === 0) return;
    for (const entry of mine) await killOrphan(entry);
    this.writeRegistry(this.readRegistry().filter((e) => e.containerId !== containerId));
  }

  /** Tunnels recorded before a restart that this process has not reopened yet. */
  missing(): Array<{ containerId: string; port: number }> {
    return this.readRegistry().filter((e) => !this.tunnels.has(`${e.containerId}:${e.port}`) && !this.pending.has(`${e.containerId}:${e.port}`));
  }

  /** Containers with a live or recorded tunnel. */
  containers(): string[] {
    return [...new Set([...this.readRegistry(), ...this.tunnels.values()].map((t) => t.containerId))];
  }

  /** Kills every ssh child. The recorded ports stay, so the next start reopens them. */
  dispose(): void {
    this.disposed = true;
    for (const tunnel of this.tunnels.values()) {
      tunnel.closed = true;
      if (tunnel.retry) clearTimeout(tunnel.retry);
      tunnel.process?.kill();
    }
    this.tunnels.clear();
  }

  private remember(entry: RegistryEntry): void {
    const others = this.readRegistry().filter((e) => e.containerId !== entry.containerId || e.port !== entry.port);
    this.writeRegistry([...others, entry]);
  }

  private readRegistry(): RegistryEntry[] {
    if (!existsSync(this.opts.registryPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.opts.registryPath, "utf8")) as { tunnels?: RegistryEntry[] };
      return (Array.isArray(parsed?.tunnels) ? parsed.tunnels : []).filter(
        (e) => typeof e?.containerId === "string" && Number.isInteger(e.port) && Number.isInteger(e.localPort),
      );
    } catch {
      // Only a cache of local ports: without it, `exposePort` picks new ones
      return [];
    }
  }

  private writeRegistry(tunnels: RegistryEntry[]): void {
    mkdirSync(dirname(this.opts.registryPath), { recursive: true });
    const tmp = `${this.opts.registryPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify({ tunnels }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.opts.registryPath);
  }
}

/** Ends an ssh left behind by a Sentinel that was killed, only when it still is that very forward. */
async function killOrphan(entry: RegistryEntry): Promise<void> {
  if (!entry.pid) return;
  const isOurs = () => {
    try {
      return readFileSync(`/proc/${entry.pid}/cmdline`, "utf8").split("\0").some((arg) => arg.startsWith(`127.0.0.1:${entry.localPort}:`));
    } catch {
      return false;
    }
  };
  if (!isOurs()) return;
  try {
    process.kill(entry.pid, "SIGTERM");
  } catch {
    return;
  }
  for (let i = 0; i < 40 && isOurs(); i++) await Bun.sleep(50);
}

function spawnTunnel(argv: string[]): TunnelProcess {
  let proc: Bun.Subprocess<"ignore", "ignore", "pipe">;
  try {
    proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: process.env });
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") throw new Error(`"${argv[0]}" is not installed on the Sentinel host`);
    throw err;
  }
  let tail = "";
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) tail = (tail + decoder.decode(chunk, { stream: true })).slice(-2_000);
  })().catch(() => {});
  return {
    pid: proc.pid,
    exited: proc.exited,
    stderr: () => tail,
    kill: () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // already gone
      }
    },
  };
}

function isLoopbackListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1_000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("no free local port"))));
    });
  });
}

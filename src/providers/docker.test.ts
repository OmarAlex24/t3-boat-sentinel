import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, parseProviderConfig, type SentinelConfig } from "../config.ts";
import { runDockerCommand, type DockerCommand, type DockerCommandResult } from "./docker-command.ts";
import type { TunnelProcess } from "./docker-tunnels.ts";
import { DockerProvider, type DockerProviderOptions } from "./docker.ts";
import { assertRequiredProviderApiKey, createSandboxProvider, defaultPreviewAllowedHosts } from "./index.ts";
import { ResumeRejectedError } from "./types.ts";

const ID = "a".repeat(64);
const OTHER = "b".repeat(64);
const dirs: string[] = [];
const providers: DockerProvider[] = [];

afterEach(() => {
  for (const p of providers.splice(0)) p.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3s-docker-test-"));
  dirs.push(dir);
  return dir;
}

interface FakeContainer {
  id: string;
  name: string;
  labels: Record<string, string>;
  status: string;
  nanoCpus: number;
  memory: number;
}

/** Undoes the provider's shell quoting, as the remote shell would. */
function unquote(command: string): string[] {
  const out: string[] = [];
  let word = "";
  let quoted = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'") quoted = !quoted;
    else if (c === "\\" && !quoted) word += command[++i];
    else if (c === " " && !quoted) {
      out.push(word);
      word = "";
    } else word += c;
  }
  return [...out, word];
}

/** In-memory Docker daemon answering the CLI commands the provider runs. */
class FakeDocker {
  /** Commands as they came in, `ssh …` included. */
  raw: DockerCommand[] = [];
  /** The same commands as the Docker host sees them. */
  calls: string[][] = [];
  containers = new Map<string, FakeContainer>();
  images = new Set<string>();
  layers = 5;
  onScript: (cmd: string[], command: DockerCommand) => Partial<DockerCommandResult> | undefined = () => undefined;
  fail: (cmd: string[]) => Partial<DockerCommandResult> | undefined = () => undefined;

  add(id = ID, status = "running", labels: Record<string, string> = { "t3.sentinel": "true", "t3.sentinel.name": "t3s-a", "t3.sentinel.prefix": "t3s-" }) {
    this.containers.set(id, { id, name: "c", labels, status, nanoCpus: 2e9, memory: 4 * 1024 ** 3 });
  }

  find(...prefix: string[]): string[][] {
    return this.calls.filter((c) => prefix.every((p, i) => c[i] === p));
  }

  run = async (command: DockerCommand): Promise<DockerCommandResult> => {
    this.raw.push(command);
    const cmd = command.argv[0] === "ssh" ? unquote(command.argv.at(-1)!) : command.argv;
    this.calls.push(cmd);
    return { exitCode: 0, stdout: "", stderr: "", ...(this.fail(cmd) ?? this.answer(cmd, command)) };
  };

  private answer(cmd: string[], command: DockerCommand): Partial<DockerCommandResult> {
    const missing = { exitCode: 1, stderr: "Error response from daemon: No such container: x" };
    const sub = cmd[1];
    const last = this.containers.get(cmd.at(-1)!);
    if (cmd[0] === "bash") return { stdout: `sha256:${"c".repeat(64)}\n` };
    if (sub === "create") {
      const labels = Object.fromEntries(cmd.flatMap((a, i) => (cmd[i - 1] === "--label" ? [a.split("=") as [string, string]] : [])));
      this.add(ID, "created", labels);
      return { stdout: `${ID}\n` };
    }
    if (sub === "image" && cmd[2] === "inspect") {
      if (cmd[4]!.includes("Layers")) return { stdout: `${this.layers}\n` };
      return this.images.has(cmd.at(-1)!) ? { stdout: "sha256:x\n" } : { exitCode: 1, stderr: "Error response from daemon: No such image: x" };
    }
    if (sub === "image" && cmd[2] === "ls") {
      const repo = `${cmd.at(-1)}:`;
      return { stdout: [...this.images].filter((i) => i.startsWith(repo)).map((i) => i.slice(repo.length)).concat("<none>").join("\n") };
    }
    if (sub === "commit") {
      this.images.add(cmd.at(-1)!);
      return {};
    }
    if (sub === "info") return { stdout: "4 17179869184\n" };
    if (sub === "ps") {
      const wanted = cmd.filter((_, i) => cmd[i - 1] === "--filter").map((f) => f.replace("label=", "").split("="));
      const hits = [...this.containers.values()].filter((c) => wanted.every(([k, v]) => c.labels[k!] === v));
      return { stdout: hits.map((c) => `${c.id}|${c.status}|${c.labels["t3.sentinel.name"]}\n`).join("") };
    }
    if (sub === "exec") {
      const script = this.onScript(cmd, command);
      if (script) return script;
      if (cmd.includes("t3s") && cmd[8]!.includes("t3s-relay")) return { stdout: `t3s-relay:${cmd.at(-1) === "0" ? 25173 : cmd.at(-1)}\n` };
      if (typeof command.stdin === "string") return { stderr: `\nt3s-exit-${cmd[10]}:0\n` };
      return {};
    }
    if (!["inspect", "start", "stop", "unpause", "update", "rm"].includes(sub!)) return {};
    if (!last) return missing;
    if (sub === "start" || sub === "unpause") last.status = "running";
    if (sub === "stop") last.status = "exited";
    if (sub === "rm") this.containers.delete(last.id);
    if (sub !== "inspect") return {};
    return {
      stdout: JSON.stringify([
        {
          Id: last.id,
          Image: "sha256:img",
          State: { Status: last.status, Running: ["running", "paused"].includes(last.status), Paused: last.status === "paused", FinishedAt: "2026-01-02T03:04:05Z" },
          Config: { Labels: last.labels, Env: ["PATH=/usr/bin", 'ODD=a"$b'] },
          HostConfig: { NanoCpus: last.nanoCpus, Memory: last.memory },
          NetworkSettings: { Ports: { "3773/tcp": [{ HostIp: "127.0.0.1", HostPort: "49153" }] }, Networks: { bridge: { IPAddress: "172.17.0.2" } } },
        },
      ]),
    };
  }
}

class FakeTunnels {
  spawned: string[][] = [];
  listening = new Set<number>();
  alive: Array<{ port: number; die: (stderr?: string) => void }> = [];
  refuse = "";
  private next = 40001;

  options: DockerProviderOptions["tunnels"] = {
    pollMs: 1,
    readyTimeoutMs: 200,
    freePort: async () => this.next++,
    isListening: async (port) => this.listening.has(port),
    spawn: (argv): TunnelProcess => {
      this.spawned.push(argv);
      const port = Number(argv[argv.indexOf("-L") + 1]!.split(":")[1]);
      let stderr = "";
      let exit!: () => void;
      const exited = new Promise<void>((r) => (exit = r));
      const entry = {
        port,
        die: (message = "") => {
          stderr = message;
          this.listening.delete(port);
          this.alive = this.alive.filter((a) => a !== entry);
          exit();
        },
      };
      this.alive.push(entry);
      if (this.refuse) entry.die(this.refuse);
      else this.listening.add(port);
      return { pid: 2 ** 30, exited, stderr: () => stderr, kill: () => entry.die() };
    },
  };
}

const SSH = { host: "198.51.100.10", port: 22022, user: "ops", identityFile: "/keys/id", knownHostsFile: "/keys/known" };

function setup(opts: Partial<DockerProviderOptions> = {}) {
  const docker = new FakeDocker();
  const tunnels = new FakeTunnels();
  const provider = new DockerProvider({ stateDir: tempDir(), sandboxPrefix: "t3s-", run: docker.run, tunnels: tunnels.options, ...opts });
  providers.push(provider);
  return { docker, tunnels, provider };
}

const flag = (cmd: string[], name: string) => cmd.filter((_, i) => cmd[i - 1] === name);

describe("DockerProvider containers", () => {
  test("create runs an unprivileged, capped, labelled container published on loopback only", async () => {
    const { docker, provider } = setup();
    expect(await provider.create({ name: "t3s-one", size: "medium" })).toBe(ID);
    const create = docker.find("docker", "create")[0]!;
    expect(flag(create, "--cpus")).toEqual(["4"]);
    expect(flag(create, "--memory")).toEqual(["8g"]);
    expect(flag(create, "--memory-swap")).toEqual(["8g"]);
    expect(flag(create, "--pids-limit")).toEqual(["512"]);
    expect(flag(create, "--shm-size")).toEqual(["1g"]);
    expect(flag(create, "--publish")).toEqual(["127.0.0.1::3773"]);
    expect(flag(create, "--label")).toEqual(["t3.sentinel=true", "t3.sentinel.name=t3s-one", "t3.sentinel.size=medium", "t3.sentinel.prefix=t3s-"]);
    expect(create).toContain("ubuntu:24.04");
    expect(create).not.toContain("--network");
    expect(docker.find("docker", "start")).toEqual([["docker", "start", ID]]);
    for (const cmd of docker.calls) {
      expect(cmd).not.toContain("--privileged");
      expect(cmd.join(" ")).not.toContain("/var/run/docker.sock");
    }
  });

  test("create applies the configured image, network, prefix and limits", async () => {
    const { docker, provider } = setup({
      baseImage: "registry.example.com:5000/team/dev:1", network: "chats", containerPrefix: "lab-", pidsLimit: 900, shmSize: "2g", user: "dev",
      sizeMap: { default: { cpus: 1.5, memory: "3g" } },
    });
    await provider.create({ name: "t3s-x/y", size: "default" });
    const create = docker.find("docker", "create")[0]!;
    expect(flag(create, "--name")).toEqual(["lab-t3s-x-y"]);
    expect(flag(create, "--label")).toContain("t3.sentinel.name=t3s-x/y");
    expect(flag(create, "--network")).toEqual(["chats"]);
    expect(flag(create, "--cpus")).toEqual(["1.5"]);
    expect(flag(create, "--pids-limit")).toEqual(["900"]);
    expect(create).toContain("registry.example.com:5000/team/dev:1");
    expect(docker.find("docker", "exec")[0]!.at(-1)).toBe("dev");
  });

  test("create starts from a local snapshot and never pulls one; a missing snapshot uses the base image", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { docker, provider } = setup();
      docker.images.add("t3-sentinel-snap:base-t3");
      await provider.create({ name: "t3s-a", size: "default", fromSnapshot: "base-t3" });
      await provider.create({ name: "t3s-b", size: "default", fromSnapshot: "gone" });
      const [first, second] = docker.find("docker", "create");
      expect(first).toContain("t3-sentinel-snap:base-t3");
      expect(flag(first!, "--pull")).toEqual(["never"]);
      expect(second).toContain("ubuntu:24.04");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("every new container, from a snapshot too, gets /data/home as an alias of /home/user and no /data/tmp", async () => {
    const { docker, provider } = setup();
    docker.images.add("t3-sentinel-snap:base-t3");
    await provider.create({ name: "t3s-a", size: "default", fromSnapshot: "base-t3" });
    const bootstrap = docker.find("docker", "exec")[0]!.find((arg) => arg.includes("/etc/sudoers.d/90-t3-sentinel"))!;
    // provision-base.sh takes a writable /data/tmp for InstaBox's data disk
    expect(bootstrap).not.toMatch(/^[^#\n]*\/data\/tmp/m);

    // Run the real block against a throwaway root
    const block = /^if \[ ! -e \/data\/home \][\s\S]*?^fi$/m.exec(bootstrap)?.[0];
    expect(block).toBeDefined();
    const root = tempDir();
    const script = `set -eu\nmkdir -p ${root}/home/user\n${block!.replaceAll("/data", `${root}/data`).replaceAll("/home/user", `${root}/home/user`)}`;
    for (let run = 0; run < 2; run++) expect(Bun.spawnSync(["sh", "-c", script]).exitCode).toBe(0);
    expect(readlinkSync(join(root, "data/home"))).toBe(join(root, "home/user"));
    expect(readdirSync(join(root, "data"))).toEqual(["home"]);
    expect(Bun.spawnSync(["mkdir", "-p", join(root, "data/home/.t3/scratch")]).exitCode).toBe(0);
    expect(existsSync(join(root, "home/user/.t3/scratch"))).toBe(true);
  });

  test("a failed setup removes the container, and an unknown size never creates one", async () => {
    const { docker, provider } = setup();
    docker.onScript = () => ({ exitCode: 1, stderr: "image lacks: socat" });
    expect(provider.create({ name: "t3s-a", size: "default" })).rejects.toThrow("image lacks: socat");
    await Bun.sleep(5);
    expect(docker.find("docker", "rm")).toEqual([["docker", "rm", "-f", "-v", ID]]);
    expect(provider.create({ name: "t3s-a", size: "toString" })).rejects.toThrow("Unknown sandbox size");
    expect(docker.find("docker", "create")).toHaveLength(1);
  });

  test("list returns only this Sentinel's containers and hides one still being created", async () => {
    const { docker, provider } = setup();
    docker.add(ID, "exited");
    docker.add(OTHER, "running", { app: "postgres" });
    docker.add("c".repeat(64), "running", { "t3.sentinel": "true", "t3.sentinel.name": "x-1", "t3.sentinel.prefix": "x-" });
    expect(await provider.list()).toEqual([{ id: ID, name: "t3s-a", state: "stopped", stoppedAt: null }]);
    expect(flag(docker.calls[0]!, "--filter")).toEqual(["label=t3.sentinel=true", "label=t3.sentinel.prefix=t3s-"]);

    let during: unknown;
    docker.onScript = () => {
      during = provider.list();
      return undefined;
    };
    await provider.create({ name: "t3s-new", size: "default" });
    expect(await during).toEqual([]);
    expect((await provider.list()).map((s) => s.name)).toEqual(["t3s-new"]);
  });

  test("info maps Docker states", async () => {
    const { docker, provider } = setup();
    for (const [status, state] of [["running", "running"], ["paused", "stopped"], ["exited", "stopped"], ["created", "stopped"]] as const) {
      docker.add(ID, status);
      expect(await provider.info(ID)).toMatchObject({ id: ID, name: "t3s-a", state });
    }
    expect(provider.info(OTHER)).rejects.toThrow("not found");
  });

  test("never touches a container without its label", async () => {
    const { docker, provider } = setup();
    docker.add(OTHER, "running", { app: "postgres" });
    const ops: Array<() => Promise<unknown>> = [
      () => provider.delete(OTHER),
      () => provider.pause(OTHER),
      () => provider.resume(OTHER, "default"),
      () => provider.saveSnapshot(OTHER, "s"),
      () => provider.exposePort(OTHER, 80),
    ];
    for (const op of ops) await expect(op()).rejects.toThrow("not created by t3-sentinel");
    expect(docker.calls.every((c) => c[1] === "inspect")).toBe(true);
  });

  test("delete removes the container with its anonymous volumes and accepts one already gone", async () => {
    const { docker, provider } = setup();
    docker.add();
    await provider.delete(ID);
    await provider.delete(ID);
    expect(docker.find("docker", "rm")).toEqual([["docker", "rm", "-f", "-v", ID]]);
  });

  test("pause stops; resume applies a new size, starts, and reports a lost container", async () => {
    const { docker, provider } = setup();
    docker.add();
    await provider.pause(ID);
    expect(docker.find("docker", "stop")).toEqual([["docker", "stop", "-t", "10", ID]]);
    expect(await provider.resume(ID, "default")).toBe("resumed");
    expect(docker.find("docker", "update")).toEqual([]);
    await provider.pause(ID);
    expect(await provider.resume(ID, "large")).toBe("resumed");
    expect(docker.find("docker", "update")).toEqual([["docker", "update", "--cpus", "6", "--memory", "16g", "--memory-swap", "16g", ID]]);
    docker.add(ID, "paused");
    await provider.resume(ID, "default");
    expect(docker.find("docker", "unpause")).toHaveLength(1);
    expect(await provider.resume(OTHER, "default")).toBe("data_expired");
  });

  test("a refused resume is told apart from a broken connection", async () => {
    const { docker, provider } = setup({ ssh: SSH });
    docker.add(ID, "exited");
    docker.fail = (c) => (c[1] === "start" ? { exitCode: 1, stderr: "Error response from daemon: no space left" } : undefined);
    await expect(provider.resume(ID, "default")).rejects.toBeInstanceOf(ResumeRejectedError);
    docker.fail = (c) => (c[1] === "start" ? { exitCode: 255, stderr: "Connection reset" } : undefined);
    const err = await provider.resume(ID, "default").catch((e) => e);
    expect(err).not.toBeInstanceOf(ResumeRejectedError);
    expect(err.message).toContain("ssh to Docker host 198.51.100.10 failed: Connection reset");
  });

  test("canResize checks the size map and the host", async () => {
    const { provider } = setup();
    expect(await provider.canResize(ID, "medium")).toEqual({ ok: true });
    expect(await provider.canResize(ID, "xlarge")).toMatchObject({ ok: false });
    expect(await provider.canResize(ID, "huge")).toMatchObject({ ok: false });
  });
});

describe("DockerProvider exec and files", () => {
  const exit = (cmd: string[], code: number, stderr = "") => `${stderr}\nt3s-exit-${cmd[10]}:${code}\n`;

  test("streams the script on stdin and returns its own status", async () => {
    const { docker, provider } = setup();
    docker.onScript = (cmd) => ({ stdout: "out\n", stderr: exit(cmd, 3, "warn\n"), exitCode: 3 });
    const script = "echo 'sécret' \"$X\"";
    expect(await provider.exec(ID, script, 7)).toEqual({ exitCode: 3, stdout: "out\n", stderr: "warn\n" });
    const { argv, stdin, timeoutMs } = docker.raw[0]!;
    expect(argv.slice(0, 7)).toEqual(["docker", "exec", "-i", "-u", "user", ID, "sh"]);
    expect(argv.slice(-2)).toEqual([String(Buffer.byteLength(script)), "7"]);
    expect(stdin).toBe(script);
    expect(argv.join(" ")).not.toContain("sécret");
    expect(timeoutMs).toBe(67_000);
    await expect(provider.execOk(ID, script)).rejects.toThrow("remote command failed (exit 3): warn");
  });

  test("a docker failure is an error, not a result of the script", async () => {
    const { docker, provider } = setup();
    docker.onScript = () => ({ exitCode: 1, stderr: "Error response from daemon: container is not running" });
    await expect(provider.exec(ID, "true")).rejects.toThrow("docker exec failed: Error response from daemon: container is not running");
  });

  test("reports a timeout inside the container and one of the docker client", async () => {
    const { docker, provider } = setup();
    docker.onScript = (cmd) => ({ stderr: exit(cmd, 124) });
    expect((await provider.exec(ID, "exit 124", 30)).timedOut).toBeUndefined();
    docker.onScript = (_cmd, command) => (command.stdin ? { exitCode: null, timedOut: true } : {});
    expect(await provider.exec(ID, "sleep 99", 1)).toMatchObject({ exitCode: null, timedOut: true });
  });

  test("an abort rejects and kills the command inside the container", async () => {
    const { docker, provider } = setup();
    const abort = new AbortController();
    docker.onScript = (_cmd, command) => {
      if (command.stdin) abort.abort();
      return { exitCode: null };
    };
    await expect(provider.exec(ID, "sleep 99", 60, { signal: abort.signal })).rejects.toThrow("aborted");
    expect(docker.calls).toHaveLength(2);
    expect(docker.calls[1]!.at(-1)).toBe(docker.calls[0]![10]!);
    await expect(provider.exec(ID, "true", 60, { signal: abort.signal })).rejects.toThrow("aborted");
    expect(docker.calls.filter((c) => c.length === docker.calls[0]!.length)).toHaveLength(1);
  });

  test("upload and download stream bytes, never through arguments", async () => {
    const { docker, provider } = setup();
    const dir = tempDir();
    const local = join(dir, "secret.env");
    writeFileSync(local, "TOKEN=hunter2");
    await provider.upload(ID, local, "~/it's/.env");
    expect(docker.raw[0]!.stdin).toEqual({ file: local });
    expect(docker.raw[0]!.argv.slice(-3, -1)).toEqual(["~/it's/.env", "13"]);

    docker.onScript = (_cmd, command) => {
      writeSync(command.stdoutFd!, "TOKEN=hunter2");
      return {};
    };
    const target = join(dir, "copy");
    await provider.download(ID, "/tmp/x", target);
    expect(readFileSync(target, "utf8")).toBe("TOKEN=hunter2");
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(docker.calls)).not.toContain("hunter2");

    docker.onScript = () => ({ exitCode: 1, stderr: "cat: No such file" });
    await expect(provider.download(ID, "/nope", join(dir, "none"))).rejects.toThrow("No such file");
    expect(existsSync(join(dir, "none"))).toBe(false);
  });

  test("rejects ids that could be read as flags or shell", async () => {
    const { docker, provider } = setup();
    for (const id of ["--privileged", "a b", "a;b", "$(x)", ""]) await expect(provider.exec(id, "true")).rejects.toThrow("Invalid docker container id");
    expect(docker.calls).toEqual([]);
  });
});

describe("DockerProvider snapshots", () => {
  test("stops first when diskOnly, commits under the prefix, and prunes only its own replaced images", async () => {
    const { docker, provider } = setup();
    docker.add();
    await provider.saveSnapshot(ID, "env-app", { diskOnly: true });
    const order = docker.calls.map((c) => c[1]);
    expect(order.indexOf("stop")).toBeGreaterThan(-1);
    expect(order.indexOf("stop")).toBeLessThan(order.indexOf("commit"));
    expect(docker.find("docker", "commit")[0]).toEqual([
      "docker", "commit", "--change", "LABEL t3.sentinel=snapshot t3.sentinel.snapshot=t3-sentinel-snap", ID, "t3-sentinel-snap:env-app",
    ]);
    expect(docker.find("docker", "image", "prune")[0]!.at(-1)).toBe("label=t3.sentinel.snapshot=t3-sentinel-snap");
    docker.images.add("other:tag");
    expect(await provider.listSnapshots()).toEqual(["env-app"]);
  });

  test("squashes before Docker's layer limit, keeping the environment", async () => {
    const { docker, provider } = setup();
    docker.add(ID, "exited");
    docker.layers = 60;
    await provider.saveSnapshot(ID, "base-t3", { diskOnly: true });
    expect(docker.find("docker", "commit")).toEqual([]);
    const flatten = docker.find("bash")[0]!;
    expect(flatten[4]).toBe(ID);
    expect(flatten).toContain('ENV ODD="a\\"\\$b"');
    expect(docker.find("docker", "tag")[0]!.at(-1)).toBe("t3-sentinel-snap:base-t3");
  });

  test("rejects snapshot names that are not image tags", async () => {
    const { docker, provider } = setup();
    docker.add();
    for (const name of ["a b", "-x", "a:b", "a/b", "x".repeat(129)]) await expect(provider.saveSnapshot(ID, name)).rejects.toThrow("Invalid snapshot name");
    expect(docker.calls).toEqual([]);
  });
});

describe("DockerProvider ports", () => {
  test("local: T3 through the published port, other ports through the container address", async () => {
    const { docker, tunnels, provider } = setup();
    docker.add();
    expect(await provider.exposePort(ID, 3773)).toEqual({ url: "http://127.0.0.1:49153" });
    expect(await provider.exposePort(ID, 5173)).toEqual({ url: "http://172.17.0.2:25173" });
    expect(docker.find("docker", "exec").map((c) => c.slice(-3))).toEqual([["172.17.0.2", "3773", "3773"], ["172.17.0.2", "5173", "0"]]);
    expect(tunnels.spawned).toEqual([]);
    for (const port of [0, 70_000, 1.5]) await expect(provider.exposePort(ID, port)).rejects.toThrow("Invalid port");
    docker.add(ID, "exited");
    await expect(provider.exposePort(ID, 3773)).rejects.toThrow("not running");
  });

  test("ssh-tunnel: one managed forward per port, reused, and closed on pause", async () => {
    const { docker, tunnels, provider } = setup({ ssh: SSH });
    docker.add();
    const t3 = await provider.exposePort(ID, 3773);
    expect(t3.url).toBe("http://127.0.0.1:40001");
    expect(await provider.exposePort(ID, 3773)).toEqual(t3);
    await provider.exposePort(ID, 5173);
    expect(tunnels.spawned.map((a) => a[a.indexOf("-L") + 1])).toEqual(["127.0.0.1:40001:127.0.0.1:49153", "127.0.0.1:40002:172.17.0.2:25173"]);
    const argv = tunnels.spawned[0]!;
    expect(argv.slice(0, 10)).toEqual(["ssh", "-T", "-x", "-a", "-p", "22022", "-l", "ops", "-i", "/keys/id"]);
    expect(argv).toContain("UserKnownHostsFile=/keys/known");
    expect(argv).toContain("StrictHostKeyChecking=accept-new");
    expect(argv).toContain("ExitOnForwardFailure=yes");
    expect(argv.slice(-2)).toEqual(["--", "198.51.100.10"]);
    await provider.pause(ID);
    expect(tunnels.alive).toEqual([]);
  });

  test("ssh-tunnel: a dropped tunnel comes back on its port; delete ends it", async () => {
    const { docker, tunnels, provider } = setup({ ssh: SSH });
    docker.add();
    await provider.exposePort(ID, 3773);
    tunnels.alive[0]!.die("Connection reset");
    for (let i = 0; i < 300 && tunnels.alive.length === 0; i++) await Bun.sleep(10);
    expect(tunnels.alive.map((a) => a.port)).toEqual([40001]);
    await provider.delete(ID);
    expect(tunnels.alive).toEqual([]);
  });

  test("ssh-tunnel: dispose ends tunnels, and the next start reopens the saved URL", async () => {
    const stateDir = tempDir();
    const first = setup({ ssh: SSH, stateDir });
    first.docker.add();
    await first.provider.exposePort(ID, 3773);
    first.provider.dispose();
    expect(first.tunnels.alive).toEqual([]);
    expect(statSync(join(stateDir, "docker-tunnels.json")).mode & 0o777).toBe(0o600);

    const second = setup({ ssh: SSH, stateDir });
    second.docker.add();
    await second.provider.list();
    await Bun.sleep(30);
    expect(second.tunnels.alive.map((a) => a.port)).toEqual([40001]);
    // Stopped behind Sentinel's back: its tunnel goes too
    second.docker.add(ID, "exited");
    await second.provider.list();
    await Bun.sleep(30);
    expect(second.tunnels.alive).toEqual([]);
  });

  test("ssh-tunnel: reports why ssh could not connect, without retrying", async () => {
    const { docker, tunnels, provider } = setup({ ssh: SSH });
    docker.add();
    tunnels.refuse = "Permission denied (publickey).";
    await expect(provider.exposePort(ID, 3773)).rejects.toThrow("Permission denied (publickey).");
    expect(tunnels.spawned).toHaveLength(1);
  });

  test("direct: publishes on publishHost and tunnels only the unpublished ports", async () => {
    const { docker, tunnels, provider } = setup({ ssh: { ...SSH, portForwardMode: "direct", publishHost: "100.64.0.5" } });
    await provider.create({ name: "t3s-a", size: "default" });
    expect(flag(docker.find("docker", "create")[0]!, "--publish")).toEqual(["100.64.0.5::3773"]);
    expect((await provider.exposePort(ID, 3773)).url).toMatch(/:49153$/);
    expect(tunnels.spawned).toEqual([]);
    expect((await provider.exposePort(ID, 5173)).url).toBe("http://127.0.0.1:40001");
  });
});

describe("Docker over SSH", () => {
  test("sends one quoted command over a shared connection", async () => {
    const { docker, provider } = setup({ ssh: { host: "vps.example.com", strictHostKeyChecking: "yes" } });
    docker.add();
    await provider.upload(ID, import.meta.path, "~/a b/$(touch x)'; rm -rf /");
    const { argv } = docker.raw[0]!;
    expect(argv.slice(0, 8)).toEqual(["ssh", "-T", "-x", "-a", "-p", "22", "-l", "root"]);
    expect(argv).toContain("StrictHostKeyChecking=yes");
    expect(argv).toContain("BatchMode=yes");
    expect(argv).toContain("ControlMaster=auto");
    expect(argv.slice(-3, -1)).toEqual(["--", "vps.example.com"]);
    expect(docker.calls[0]!.at(-3)).toBe("~/a b/$(touch x)'; rm -rf /");
    // A real shell reads the same words back
    const words = await runDockerCommand({ argv: ["sh", "-c", `printf '%s\\0' ${argv.at(-1)}`], timeoutMs: 5_000 });
    expect(words.stdout.split("\0").slice(0, -1)).toEqual(docker.calls[0]!);
  });
});

describe("runDockerCommand", () => {
  test("pipes stdin, times out, aborts, and names a missing binary", async () => {
    expect(await runDockerCommand({ argv: ["cat"], stdin: "hola", timeoutMs: 5_000 })).toEqual({ exitCode: 0, stdout: "hola", stderr: "" });
    expect(await runDockerCommand({ argv: ["cat"], stdin: { file: import.meta.path }, timeoutMs: 5_000 })).toMatchObject({ stdout: readFileSync(import.meta.path, "utf8") });
    expect(await runDockerCommand({ argv: ["sleep", "20"], timeoutMs: 50 })).toMatchObject({ exitCode: null, timedOut: true });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 20);
    expect(await runDockerCommand({ argv: ["sleep", "20"], timeoutMs: 5_000, signal: abort.signal })).toMatchObject({ exitCode: null });
    await expect(runDockerCommand({ argv: ["no-such-docker-binary"], timeoutMs: 1_000 })).rejects.toThrow("is not installed on the Sentinel host");
  });
});

describe("docker provider config", () => {
  const parse = (extra: Record<string, unknown>) => parseProviderConfig({ type: "docker", ...extra });
  const ssh = (extra: Record<string, unknown>) => parse({ ssh: { host: "h", ...extra } });

  test("needs nothing but the type, and keeps every valid option", () => {
    expect(parse({})).toEqual({ type: "docker" });
    const full = {
      baseImage: "ubuntu:24.04", snapshotPrefix: "team/snap", containerPrefix: "t3x-", user: "dev", network: "chats", pidsLimit: 1024, shmSize: "512m",
      sizeMap: { default: { cpus: 1.5, memory: "3g" } },
      ssh: { ...SSH, strictHostKeyChecking: "no", portForwardMode: "direct", publishHost: "100.64.0.5" },
    };
    expect(parse(full)).toEqual({ type: "docker", ...full } as never);
    expect(ssh({ port: "22022" })).toMatchObject({ ssh: { port: 22022 } });
  });

  test.each([
    ["baseImage", { baseImage: "--privileged" }],
    ["baseImage", { baseImage: "ubuntu; rm -rf /" }],
    ["snapshotPrefix", { snapshotPrefix: "Snap:tag" }],
    ["containerPrefix", { containerPrefix: "-x" }],
    ["user", { user: "root" }],
    ["network", { network: "host" }],
    ["network", { network: "container:db x" }],
    ["pidsLimit", { pidsLimit: -1 }],
    ["shmSize", { shmSize: "lots" }],
    ["sizeMap", { sizeMap: ["x"] }],
    ["sizeMap.default.cpus", { sizeMap: { default: { cpus: "2 --privileged", memory: "4g" } } }],
    ["sizeMap.default.cpus", { sizeMap: { default: { cpus: 0, memory: "4g" } } }],
    ["sizeMap.default.memory", { sizeMap: { default: { cpus: 2, memory: "4 g" } } }],
    ["sizeMap.default.memory", { sizeMap: { default: { cpus: 2 } } }],
    ["ssh", { ssh: "root@host" }],
    ["ssh.host", { ssh: {} }],
    ["ssh.host", { ssh: { host: "-oProxyCommand=x" } }],
    ["ssh.host", { ssh: { host: "${DOCKER_HOST_IP}" } }],
    ["ssh.port", { ssh: { host: "h", port: 70_000 } }],
    ["ssh.user", { ssh: { host: "h", user: "a b" } }],
    ["ssh.identityFile", { ssh: { host: "h", identityFile: "relative/key" } }],
    ["ssh.knownHostsFile", { ssh: { host: "h", knownHostsFile: "/a /b" } }],
    ["ssh.strictHostKeyChecking", { ssh: { host: "h", strictHostKeyChecking: "maybe" } }],
    ["ssh.portForwardMode", { ssh: { host: "h", portForwardMode: "public" } }],
    ["ssh.publishHost", { ssh: { host: "h", publishHost: "0.0.0.0" } }],
    ["ssh.publishHost", { ssh: { host: "h", publishHost: "::" } }],
    ["ssh.publishHost", { ssh: { host: "h", portForwardMode: "direct" } }],
  ])("rejects a bad %s: %j", (field, extra) => {
    expect(() => parse(extra)).toThrow(`Config invalid: provider.${field} must be`);
  });

  test("works at the root and per environment, beside untouched providers", () => {
    const dir = tempDir();
    const write = (body: string) => {
      const path = join(dir, "sentinel.yaml");
      writeFileSync(path, `domain: example.com\ncontrolHost: ctrl.example.com\ncontrolSecret: ${"s".repeat(32)}\nstateDir: ${dir}/state\nprojects: {}\n${body}`);
      return loadConfig(path);
    };
    const root = write("slots: [{ name: one }]\nprovider: { type: docker, ssh: { host: vps.example.com, port: 22022 } }\n");
    expect(root.provider).toEqual({ type: "docker", ssh: { host: "vps.example.com", port: 22022 } });
    const multi = write(
      "environments:\n  boat: { default: true, host: boat.example.com, provider: { type: boat } }\n  vps: { host: vps.example.com, provider: { type: docker, baseImage: 'debian:13' } }\n",
    );
    expect(multi.environments!.vps!.provider).toEqual({ type: "docker", baseImage: "debian:13" });
    expect(multi.environments!.boat!.provider).toEqual({ type: "boat" });
    expect(() => write("environments:\n  vps: { default: true, host: vps.example.com, provider: { type: docker, user: root } }\n")).toThrow("environments.vps.provider.user");
  });

  test("is created by the factory and needs no API key", () => {
    const config = { domain: "example.com", stateDir: tempDir(), boat: { sandboxPrefix: "t3s-" }, provider: { type: "docker" }, hub: { preview: { mode: "desktop-proxy" } } } as unknown as SentinelConfig;
    const provider = createSandboxProvider(config);
    expect(provider.name).toBe("docker");
    expect([...provider.capabilities]).toEqual(["pause", "snapshots"]);
    expect(provider.appliesSizeOnResume).toBe(true);
    expect(defaultPreviewAllowedHosts(config)).toBe(".example.com");
    expect(() => assertRequiredProviderApiKey(config.provider)).not.toThrow();
  });
});

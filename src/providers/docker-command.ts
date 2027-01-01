/** One `docker` (or `ssh … docker`) process. Nothing secret ever goes in `argv`: scripts and files travel on stdin. */
export interface DockerCommand {
  argv: string[];
  /** Text to send on stdin, or a local file to stream. Omitted: stdin is closed. */
  stdin?: string | { file: string };
  /** Open file descriptor that receives stdout instead of memory. */
  stdoutFd?: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface DockerCommandResult {
  /** Null when the process was killed (timeout or abort). */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type DockerCommandRunner = (command: DockerCommand) => Promise<DockerCommandResult>;

/** How long output may keep flowing after the process exits (a backgrounded ssh master can hold the pipe open). */
const OUTPUT_DRAIN_MS = 2_000;

function collect(stream: ReadableStream<Uint8Array>): { text: () => string; done: Promise<void>; cancel: () => void } {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) return;
      if (value) chunks.push(value);
    }
  })().catch(() => {});
  return {
    text: () => Buffer.concat(chunks).toString("utf8"),
    done,
    cancel: () => void reader.cancel().catch(() => {}),
  };
}

export const runDockerCommand: DockerCommandRunner = async ({ argv, stdin, stdoutFd, timeoutMs, signal }) => {
  if (signal?.aborted) return { exitCode: null, stdout: "", stderr: "" };
  let proc: Bun.Subprocess<"ignore" | Blob, "pipe" | number, "pipe">;
  try {
    proc = Bun.spawn(argv, {
      stdin: stdin === undefined ? "ignore" : typeof stdin === "string" ? new Blob([stdin]) : Bun.file(stdin.file),
      stdout: stdoutFd ?? "pipe",
      stderr: "pipe",
      env: process.env,
    }) as typeof proc;
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") throw new Error(`"${argv[0]}" is not installed on the Sentinel host`);
    throw err;
  }
  let timedOut = false;
  const kill = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  signal?.addEventListener("abort", kill, { once: true });
  try {
    const out = typeof proc.stdout === "object" && proc.stdout ? collect(proc.stdout as ReadableStream<Uint8Array>) : null;
    const err = collect(proc.stderr as ReadableStream<Uint8Array>);
    const code = await proc.exited;
    await Promise.race([Promise.all([out?.done, err.done]), Bun.sleep(OUTPUT_DRAIN_MS)]);
    out?.cancel();
    err.cancel();
    return {
      exitCode: proc.signalCode ? null : code,
      stdout: out?.text() ?? "",
      stderr: err.text(),
      ...(timedOut ? { timedOut } : {}),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", kill);
  }
};

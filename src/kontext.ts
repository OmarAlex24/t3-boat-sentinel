import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectConfig, SentinelConfig } from "./config.ts";
import { redactForLog } from "./hub-wake.ts";
import { shellQuote } from "./providers/boat-api.ts";
import type { SandboxProvider } from "./providers/types.ts";
import { normalizeGitRemoteUrl } from "./repository-identity.ts";

/**
 * Project memory (OmarAlex24/kontext) in chat VMs.
 *
 * The owner tokens stay on this host (`kontext.tokensFile`, one `owner/repo=kxt1....` line per repository).
 * Each VM of a listed repository gets its own token: only for that project, with an agent's role, and with
 * an expiry. `kontext` keeps it in the VM, so nothing is added to T3's environment or to the shells.
 *
 * Nothing here can fail or hold up a chat for long: every step is bounded, and a failure is one log line.
 */

const TOKEN_TTL_MS = 30 * 24 * 3_600_000;
const SWEEP_EVERY_MS = 10 * 60_000;
/** A VM this new may still be missing from the provider's list. */
const SWEEP_GRACE_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 8_000;
const SETUP_TIMEOUT_SECS = 40;
const SAVE_TIMEOUT_SECS = 60;
const RETRY_DELAY_MS = 5_000;
/** A setup that took longer than this to fail is not repeated: the chat is waiting for it. */
const RETRY_WITHIN_MS = 40_000;
const RESULT_PREFIX = "T3_KONTEXT ";
const WRITER_SUFFIX = "@sentinel";
const STAGED_ENV = "~/.t3-sentinel/kontext.env";

type Step = "install" | "setup" | "save";

interface Owner {
  project: string;
  person: string;
  token: string;
}

/**
 * The commands a VM runs. The last line of output is `T3_KONTEXT <result>`:
 * `ready`, `needs-token` (this VM has no project yet), `no-codex-hook` (ready, except for Codex chats),
 * `off` (nothing to save here), or what failed, with the reason after a colon.
 */
export function buildKontextScript(step: Step, version: string): string {
  return `set -u
umask 077
say() { printf '${RESULT_PREFIX}%s\\n' "$(printf %s "$1" | tr '\\n' ' ')"; exit 0; }
WANT=${shellQuote(version)}
export PATH="$HOME/.local/bin:$PATH" KONTEXT_NO_PROMPT=1
STAGED="$HOME/${STAGED_ENV.slice(2)}"
has_project() { grep -q '^\\[projects\\.' "\${KONTEXT_CONFIG_DIR:-$HOME/.config/kontext}/projects.toml" 2>/dev/null; }
has_binary() { [ "$(kontext --version 2>/dev/null)" = "kontext \${WANT#v}" ]; }
${SCRIPTS[step]}`;
}

/** Downloads the pinned release; its own installer checks the SHA-256. */
const INSTALL = `if ! has_binary; then
  why=$({ curl -fsSL --max-time 25 "https://raw.githubusercontent.com/OmarAlex24/kontext/$WANT/install.sh" |
    KONTEXT_VERSION="$WANT" KONTEXT_INSTALL_DIR="$HOME/.local/bin" sh; } 2>&1 >/dev/null)
  has_binary || say "no-binary: $why"
fi`;

/**
 * Codex runs a hook from the user's folder only after a person approves it, and nobody does in a VM. The
 * machine's own file is the one its administrator sets. `save` keeps what was said since the last
 * compaction. A file that somebody else put there is left alone.
 */
const CODEX_HOOK = `codex_hook() {
  file=/etc/codex/hooks.json
  [ ! -e "$file" ] || grep -q 'kontext hook session-start' "$file" || return 1
  hook="$HOME/.local/bin/kontext hook"
  want='{"hooks":{"SessionStart":[{"matcher":"startup|resume|clear|compact","hooks":[{"type":"command","command":"'"$hook"' session-start","timeout":15,"additionalContextLimit":4000}]}],"PreCompact":[{"hooks":[{"type":"command","command":"'"$hook"' pre-compact","timeout":15}]}]}}'
  [ "$(cat "$file" 2>/dev/null)" = "$want" ] ||
    printf '%s\\n' "$want" | sudo -n sh -c 'umask 022; mkdir -p /etc/codex && cat > /etc/codex/hooks.json' 2>/dev/null
}`;

const SCRIPTS: Record<Step, string> = {
  install: `${INSTALL}
say ready`,
  // `install --global` runs on every boot: Sentinel may have just rewritten ~/.claude/settings.json.
  // With the staged variables, that first command also sets the project up and saves its token.
  // It gives the server 2.5 s, then does nothing for 30 s and still exits 0. `clone` waits longer and says
  // why it failed; the hooks are then installed again, now for that project.
  // The machine's Codex hook goes first: kontext then adds none to the user's folder.
  setup: `${INSTALL}
${CODEX_HOOK}
if [ -f "$STAGED" ]; then set -a; . "$STAGED"; set +a; rm -f "$STAGED"; fi
has_project || [ -n "\${KONTEXT_TOKEN:-}" ] || say needs-token
codex=ready
codex_hook || codex=no-codex-hook
hooks() { why=$(kontext install --global 2>&1 >/dev/null) || say "no-hooks: $why"; }
hooks
if ! has_project; then
  why=$(timeout 15 kontext clone --server "\${KONTEXT_SERVER:-}" "\${KONTEXT_PROJECT:-}" 2>&1 >/dev/null)
  has_project || say "no-project: \${why:-no answer in 15 s}"
  hooks
fi
say "$codex"`,
  // Only what is new since the last time is read. A VM from before an update gets the new binary first.
  save: `has_project || say off
${INSTALL}
command -v claude >/dev/null || PATH="$PATH:$(bash -lc 'printf %s "$PATH"' 2>/dev/null)"
CLAUDE_DIR="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
failed=
for t in "$CLAUDE_DIR"/projects/*/*.jsonl "$HOME"/.codex/sessions/*/*/*/*.jsonl "$HOME"/.codex-*/sessions/*/*/*/*.jsonl; do
  [ -s "$t" ] || continue
  kontext distill --transcript "$t" >/dev/null 2>&1 || failed=1
done
kontext sync >/dev/null 2>&1 || say not-synced
[ -z "$failed" ] || say not-distilled
say ready`,
};

function lastResult(stdout: string): string | null {
  const line = stdout.split(/\r?\n/).filter((l) => l.startsWith(RESULT_PREFIX)).at(-1);
  return line ? line.slice(RESULT_PREFIX.length).trim() : null;
}

/** `owner/repo` for GitHub, `host/path` for any other remote, in lower case. */
function repoKey(remote: string): string {
  return normalizeGitRemoteUrl(remote).replace(/^github\.com\//, "");
}

/** Reads who a token is for from its own claims; null for anything that is not a kontext token. */
function parseOwner(token: string): Owner | null {
  const [prefix, claims, secret] = token.split(".");
  if (prefix !== "kxt1" || !claims || !secret || !/^[A-Za-z0-9._-]+$/.test(token)) return null;
  try {
    const { p, n } = JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as { p?: unknown; n?: unknown };
    if (typeof p !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(p) || typeof n !== "string" || !n) return null;
    return { project: p, person: n, token };
  } catch {
    return null;
  }
}

export class KontextMemory {
  private lastSweepAt = 0;
  private warnedTokensFile = false;

  constructor(
    private readonly config: Pick<SentinelConfig, "kontext" | "boat">,
    private readonly provider: SandboxProvider,
    private readonly retryDelayMs = RETRY_DELAY_MS,
  ) {}

  /** The owner tokens by repository. Read each time, so adding a project needs no restart. */
  private owners(): Map<string, Owner> {
    const out = new Map<string, Owner>();
    const file = this.config.kontext?.tokensFile;
    if (!file) return out;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
      this.warnedTokensFile = false;
    } catch {
      if (!this.warnedTokensFile) console.warn("[kontext] kontext.tokensFile cannot be read; chats start without project memory");
      this.warnedTokensFile = true;
      return out;
    }
    raw.split(/\r?\n/).forEach((text, i) => {
      const line = text.trim();
      if (!line || line.startsWith("#")) return;
      const eq = line.indexOf("=");
      const owner = eq > 0 ? parseOwner(line.slice(eq + 1).trim()) : null;
      if (owner) out.set(repoKey(line.slice(0, eq)), owner);
      else console.warn(`[kontext] line ${i + 1} of kontext.tokensFile is not \`owner/repo=<token>\`; ignored`);
    });
    return out;
  }

  private ownerOf(project: Pick<ProjectConfig, "repo"> | undefined): Owner | null {
    return this.config.kontext && project?.repo ? (this.owners().get(repoKey(project.repo)) ?? null) : null;
  }

  private async request(owner: Owner, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.config.kontext!.server}/v1/p/${encodeURIComponent(owner.project)}/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`the kontext server answered ${res.status} for project ${owner.project}`);
    return (await res.json()) as Record<string, unknown>;
  }

  private async run(sandboxId: string, step: Step, timeoutSecs: number): Promise<string> {
    const res = await this.provider.exec(sandboxId, buildKontextScript(step, this.config.kontext!.version), timeoutSecs);
    return redactForLog(lastResult(res.stdout) ?? `${res.timedOut ? "timed-out" : `exit ${res.exitCode}`} ${res.stderr}`);
  }

  /** Base bakes: the binary goes in the snapshot, so chats do not download it. Never throws. */
  async bakeBinary(sandboxId: string): Promise<void> {
    if (!this.config.kontext) return;
    const result = await this.run(sandboxId, "install", SETUP_TIMEOUT_SECS).catch(redactForLog);
    if (result !== "ready") console.warn(`[kontext] not in this base snapshot (${result}); each chat VM will download it`);
  }

  /**
   * Every boot of a chat VM, fresh or woken: hooks in place, and the project with its own token. A failure
   * is tried once more, because most are a network that is slow for a moment. Never throws.
   */
  async setUp(sandboxId: string, project: Pick<ProjectConfig, "repo"> | undefined): Promise<void> {
    const owner = this.ownerOf(project);
    if (!owner) return;
    const failed = (result: string) => result !== "ready" && result !== "no-codex-hook";
    const startedAt = Date.now();
    const first = await this.trySetUp(sandboxId, owner);
    let result = first;
    let reasons = first;
    if (failed(first) && Date.now() - startedAt < RETRY_WITHIN_MS) {
      await Bun.sleep(this.retryDelayMs);
      result = await this.trySetUp(sandboxId, owner);
      reasons = `${first}; second try: ${result}`;
      if (!failed(result)) console.log(`[kontext] ${sandboxId}: the memory of ${owner.project} needed a second try (${first})`);
    }
    if (failed(result)) console.warn(`[kontext] ${sandboxId} starts without the memory of ${owner.project} (${reasons})`);
    else if (result === "no-codex-hook") console.warn(`[kontext] ${sandboxId}: Codex chats start without the memory of ${owner.project}`);
  }

  private async trySetUp(sandboxId: string, owner: Owner): Promise<string> {
    try {
      const result = await this.run(sandboxId, "setup", SETUP_TIMEOUT_SECS);
      if (result !== "needs-token") return result;
      await this.stageToken(sandboxId, owner);
      return await this.run(sandboxId, "setup", SETUP_TIMEOUT_SECS);
    } catch (err) {
      return redactForLog(err);
    }
  }

  /** Makes a token for this VM and leaves it there in a 0600 file, never in a command. */
  private async stageToken(sandboxId: string, owner: Owner): Promise<void> {
    const made = await this.request(owner, "tokens", {
      person: owner.person,
      role: "implementer",
      writer: `${this.writerPrefix()}${sandboxId}.${randomBytes(3).toString("hex")}${WRITER_SUFFIX}`,
      ttl_ms: TOKEN_TTL_MS,
    });
    if (typeof made.token !== "string" || !parseOwner(made.token)) throw new Error("the kontext server sent no usable token");
    const dir = mkdtempSync(join(tmpdir(), "t3-sentinel-kontext-"));
    try {
      const local = join(dir, "kontext.env");
      const lines = [`KONTEXT_SERVER=${this.config.kontext!.server}`, `KONTEXT_PROJECT=${owner.project}`, `KONTEXT_TOKEN=${made.token}`];
      writeFileSync(local, `${lines.join("\n")}\n`, { mode: 0o600 });
      await this.provider.upload(sandboxId, local, STAGED_ENV);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Before a VM stops: a paused VM may be deleted without ever waking, and Claude Code's session (whose
   * close is what normally saves it) is still open. Saves what the chat said and sends it. Never throws.
   */
  async save(sandboxId: string, project: Pick<ProjectConfig, "repo"> | undefined): Promise<void> {
    const owner = this.ownerOf(project);
    if (!owner) return;
    const result = await this.run(sandboxId, "save", SAVE_TIMEOUT_SECS).catch(redactForLog);
    if (result !== "ready" && result !== "off") {
      console.warn(`[kontext] the last messages of ${sandboxId} may be missing from the memory of ${owner.project} (${result})`);
    }
  }

  /** Environments never share a sandbox prefix, so each one only sees its own tokens. */
  private writerPrefix(): string {
    return `${this.config.boat.sandboxPrefix.replace(/[^A-Za-z0-9_-]/g, "-")}.`;
  }

  private sandboxOf(writer: unknown): string | null {
    const prefix = this.writerPrefix();
    if (typeof writer !== "string" || !writer.startsWith(prefix) || !writer.endsWith(WRITER_SUFFIX)) return null;
    return /^(.+)\.[0-9a-f]{6}$/.exec(writer.slice(prefix.length, -WRITER_SUFFIX.length))?.[1] ?? null;
  }

  /**
   * Revokes the tokens of VMs that no longer exist, whatever removed them (an archive, a failed start, the
   * provider). It compares the server's list with the live VMs, so there is no state to keep. Never throws.
   */
  async revokeGone(exists: (sandboxId: string) => boolean, now = Date.now()): Promise<void> {
    if (!this.config.kontext || now - this.lastSweepAt < SWEEP_EVERY_MS) return;
    this.lastSweepAt = now;
    const byProject = new Map([...this.owners().values()].map((owner) => [owner.project, owner]));
    for (const owner of byProject.values()) {
      try {
        const { tokens } = await this.request(owner, "tokens");
        for (const t of Array.isArray(tokens) ? (tokens as Array<Record<string, unknown>>) : []) {
          const sandboxId = this.sandboxOf(t.writer);
          if (!sandboxId || t.revoked || (typeof t.expires === "number" && t.expires <= now) || exists(sandboxId)) continue;
          if (!(Date.parse(String(t.created)) < now - SWEEP_GRACE_MS)) continue;
          await this.request(owner, `tokens/${encodeURIComponent(String(t.id))}/revoke`, {});
          console.log(`[kontext] revoked the token of ${sandboxId} (${owner.project}): its VM is gone`);
        }
      } catch (err) {
        console.warn(`[kontext] could not check the tokens of ${owner.project}: ${redactForLog(err)}`);
      }
    }
  }
}

# t3-sentinel

![t3-sentinel — 1 T3 Code chat = 1 disposable sandbox VM](docs/banner-boat.png)

**1 chat = 1 disposable cloud sandbox behind one or more [T3 Code](https://t3.codes) Environments (Desktop & Mobile) — zero T3 forks, zero T3 Connect tunnels consumed, immutable golden snapshots, and zero-trust proxies. Boat is the native default; InstaBox, Celesto, your own [Docker host](#docker), E2B, Daytona, and other sandbox providers can run side by side.**

`t3-sentinel` runs as a tiny always-on sentinel daemon (Proxmox LXC, Raspberry Pi, or any $4 VPS — **none of your project code runs on the sentinel**) behind a single wildcard Cloudflare Tunnel.

### Watch the 60s Launch Film

[![Watch the t3-sentinel launch film (60s, with voiceover)](docs/launch-video-poster.png)](https://github.com/OmarAlex24/t3-boat-sentinel/releases/download/launch-film-v2/t3-boat-sentinel-launch-v2-en.mp4)

> **Just point your coding agent to this repo** — it ships with [`skills/t3-sentinel/SKILL.md`](skills/t3-sentinel/SKILL.md) and [`docs/AGENT-DEPLOY.md`](docs/AGENT-DEPLOY.md) with everything your agent needs to deploy Sentinel, configure **Sign in with Boat** (OAuth 2 + PKCE) + Better Auth dashboard login, and wire up your proxies and snapshots end-to-end.

---

## Why this exists

| | Traditional single-VM setups | `t3-sentinel` |
|---|---|---|
| **Environment UX** | Pair 1 environment per VM/slot | **Pair once per backend environment** — each environment spawns up to `N` (e.g. 20) parallel sandbox VMs on demand |
| **Sandbox isolation** | 1 persistent VM shared across chats | **1 chat = 1 fresh disposable VM** from an immutable golden snapshot (`env-<project>`) |
| **Golden snapshots** | Overwritten on sleep (accumulates worktrees & bloat) | **Strictly immutable** — chats never mutate snapshots; only clean `bake` updates them |
| **Settle / Archive a chat** | Keeps VM & disk around | **Archive destroys only that chat's Boat VM ($0)**; **settle parks it** (stopped, chat kept, not counted toward the limit) + revokes its ephemeral tokens & Klav sandbox |
| **Adding new repos** | Hand-edit YAML & restart | **Automatic** via T3 Code's native Clone UI, the web Dashboard (`+ Add GitHub Repo`), API, or MCP |
| **Live boot feedback** | Blind spinner or extra Mac CLI | **Native progress inside T3 Code UI** via `subscribeWorktreeSetup` (zero extra client install) |
| **Secrets & LLM keys** | Plaintext API keys inside VMs | **Zero-trust**: per-sandbox ephemeral `LlmProxy` tokens + optional [Klav](https://klav.dev) (Klav Cloud or self-hosted `klav-proxy`) |
| **T3 Connect tunnels** | Consumes 1 tunnel per VM | **0 T3 Connect tunnels** (all traffic rides your own wildcard Cloudflare Tunnel) |

---

## Architecture (Hub Mode — Recommended)

![t3-sentinel architecture](docs/architecture.svg)

```text
T3 Code Desktop (Mac/Linux/Win) + T3 Mobile
   │  wss://boat.example.com       (paired ONCE forever — 1 Environment for all repos & chats!)
   │  https://boat-ctrl.example.com (web dashboard / MCP / API — optional Cloudflare Access)
   ▼
Sentinel host (Proxmox LXC / Docker — ~40MB RAM, zero project code runs here)
   ├── cloudflared (1 wildcard tunnel: *.example.com -> http://127.0.0.1:8080)
   ├── Hub RPC Multiplexer (`boat.example.com`)
   │     ├── Presents all configured & dynamically-added repos in ONE T3 Environment
   │     ├── Streams live VM boot progress directly into T3 UI (`subscribeWorktreeSetup`)
   │     ├── Spawns 1 fresh isolated Boat VM per new chat (`orchestration.launchThread`)
   │     ├── Rewrites projectIds & routes every thread/terminal/VCS/attachment RPC to its owning VM
   │     └── Deletes each VM independently when its chat is archived; parks (stops) it when settled
   ├── Zero-Trust LLM Proxy (`boat-llm.example.com`)
   │     └── Per-VM ephemeral `t3llm_...` token valid ONLY while `phase === "running"` (401 on sleep/delete)
   └── Reaper (reconciles `boat list --all` every 5m so zero orphan VMs bill)
   ▼
Disposable Boat VMs (`boat new --type large --from env-<project>`)
   ├── t3code.service (official `t3 serve`, auto-pinned to your Desktop/Mobile version)
   ├── Optional Klav ephemeral sandbox (`klav-forward` to Klav Cloud or a self-hosted proxy — real API keys never enter VM)
   └── watchdog.mjs (0 npm deps)
         ├── Chat archived -> notifies sentinel -> destroys ONLY that VM ($0) + revokes tokens; settled -> parks it
         └── Idle (no agents, no CPU builds) -> pauses VM (never mutates golden snapshots)
```

*(Classic fixed-slot mode `boat-1..N` is also still supported if you want dedicated named environments per slot.)*

---

## Features

- **Sign in with Boat (OAuth 2 + PKCE) + Zero-CLI `BoatApiProvider` (`provider.type: boat-api`):** Connect your Boat account or organization in 1 click from the Sentinel dashboard (powered by **Better Auth + SQLite** in `<stateDir>/auth.sqlite`, with a single-owner lock and `HttpOnly` session cookies — zero `controlSecret` pasted into `localStorage`). Uses short-lived 1h access tokens, rotating refresh tokens with replay detection, minimum-privilege scopes (including `sandbox.delete-own`), dynamic capability detection, and pure-HTTP calls to `https://boat.dev/api/v1` (no local `boat` CLI binary or SSH `boat onboard` needed).
  - Live check before switching to `boat-api`: `SENTINEL_CONFIG=/path/to/sentinel.yaml bun run scripts/boat-api-smoke.ts [--snapshot base-t3] [--size default]` creates one throwaway VM (`smoke-boat-api-…`, outside `boat.sandboxPrefix`), runs create → exec → pause → resume → exec → delete with the same auth as `serve`, prints each step's state and time, and always deletes the VM (exit 1 on the first failing step).
- **Zero-Trust Upstream MCP Proxy (`mcpProxy:` for Composio / Klav / Streamable HTTP MCPs):** Connect Composio (`https://connect.composio.dev/mcp`) or any remote Streamable HTTP MCP once on Sentinel. Every running chat VM gets an ephemeral `t3mcp_...` token (immediately revoked on sleep/destroy) and auto-registers the proxied MCPs into Claude Code (`~/.claude.json`), Codex (`~/.codex/config.toml`), and OpenCode (`~/.config/opencode/opencode.json`) — real Composio/SaaS keys never enter a Boat VM.
- **Content-Hashed Skills Sync (`boat.syncDirs:`):** Bake your local agent skills (`~/.claude/skills`, etc.) into `base-t3` with a SHA-256 manifest. New chat VMs upload **0 bytes** when unchanged, and stream only the changed/added/deleted delta in the boot bundle when you edit a skill — no rebake required.
- **Auto-Upsize on Memory / CPU Overload (`boat.autoUpsize:`):** Automatically scales an overloaded chat VM in place (e.g. `large` → `xlarge`) on sustained RAM+CPU pressure, sustained memory stalls (`/proc/pressure/memory` `full`, which catches swap-full thrashing while RAM still looks available), high CPU/IO load, or OOM kill (in a container with cgroup v2 limits, all measured against the container's own limits and usage, not the host's) while preserving its disk, worktree, files, and chat history. At most one automatic upsize applies per wake; after a normal sleep, the next wake tries the original size again and re-arms the watchdog, while manual Control API resizes persist.
- **Disk Auto-Grow on InstaBox (`boat.autoGrowDisk:`, enabled by default where the provider can grow disks):** Chat VMs start with InstaBox's default `/data` disk (billed per allocated GiB even while stopped) and grow only when they need to: the in-VM watchdog reads `/data` with `statfs` (no subprocess, works on a full disk) and reports when it passes `thresholdPct` (85%) or `minFreeGiB` (2 GiB) for `sustainSecs` (at once from 95% or 1 GiB free). Sentinel grows it by `stepGiB` (20 GiB) up to `maxGiB` (100 GiB) online through `PATCH /v1/machines/{id}` with no restart, makes sure the guest's ext4 took the new size, and steers a short notice into the chats running on that VM. Hosts that can only grow a stopped disk (`grow_needs_stop`) get a stop, grow and start, with interrupted chats continued; plan or quota refusals are never retried. `[vm-health]` and `sentinel_status` show `disk=…%` and the grown size; `POST /api/hub/sandboxes/:id/grow-disk` (optional `{ "diskGiB": N }`) grows one by hand.
- **Runaway Command Auto-Kill (`boat.autoKillRunaway:`, enabled by default):** On a saturated VM that cannot upsize, the in-VM watchdog confirms sustained IO/memory/load pressure, selects the heaviest non-progressing chat command tree only when it is not waiting on input/another thread and its `/proc` mapping is unambiguous, then SIGTERMs it deepest-first and SIGKILLs survivors after a grace period. Agent/watchdog ancestors, system processes and PID-reused targets are never signaled; the Hub logs redacted command lines and exposes the latest kill in `sentinel_status`.
- **Whole-Hub view from any chat (`hub.selfLink:`, off by default):** A chat's agent normally sees only its own project. With this on, it can list, read and delegate to every project of the same Hub with T3's own tools, using a token that belongs to that one VM and stops working when the VM sleeps or is deleted. See [Reach the whole Hub from a chat](#reach-the-whole-hub-from-a-chat).
- **Your own computer, linked once for every chat (`hub.sharedPeerLinks:`, off by default):** Link another T3 Code environment, such as your Mac, to the Hub once and every chat you start can list, read, message and delegate to it. Only Sentinel's host holds its token; each VM gets one of its own that stops with the VM. See [Share a linked computer with every chat](#share-a-linked-computer-with-every-chat).
- **VM Health Log (`hub.vmHealth:`, observational only):** Each chat VM's watchdog heartbeat carries VM pressure (IO and memory PSI, available memory, load) and, per live chat, its row's progress, background tasks and the commands its agent runs with their CPU over the last minute (read from `/proc`, redacted). The Hub classes each chat (`advancing`, `waiting`, `long-command`, `quiet-command`, `saturated`, `ghost`, `stale`, `unknown`) and each VM (`ok`, `saturated`, `shell-unavailable`, `silent`, `unknown`), logs one `[vm-health]` line per change plus an hourly reminder for those that stay non-OK, and shows it in the Hub MCP tool `sentinel_status`. It never parks, stops or notifies; facts stay in memory, never in `state.json`.
- **1-Environment Hub Multiplexer (`hub:`):** Pair `https://boat.example.com` **once** on T3 Desktop and **once** on T3 Mobile. Every new chat automatically spawns its own isolated Boat VM (`defaultSize: large` / `default` / `medium`, configurable globally or per-project), runs completely in parallel (up to `hub.maxSandboxes`), and is destroyed independently when you **Archive** the thread. A **Settled** thread's VM is parked instead: stopped, the chat stays in the sidebar, and it wakes as it was when you unsettle it or send a message. Opening a sleeping or parked chat never wakes its VM: the Hub shows its history, git panel, review diff, refs and images as they were when the VM went to sleep. A turn the VM was in the middle of when it stopped is shown ended (`interrupted`), as the VM shows it once it wakes (the stop restarts T3), so you can just send the next message; a turn waiting on your answer is shown as it was. A message sent to a sleeping or parked chat is shown queued while its VM wakes and sent once it is up; it survives a Hub restart, its uploaded images and files included (kept under `<stateDir>/hub-staged-attachments/` until it is sent). If an upload is lost anyway, the message is shown failed with the reason instead of reaching the VM without it.
- **Zero-YAML Repo Onboarding:** Add new repositories without touching `sentinel.yaml`:
  1. Directly in **T3 Code UI** (Clone repository → Hub intercepts `projectClone.start`, registers the repo, and bakes `env-<repo>` in the background with live clone progress!).
  2. From the **Dashboard** (`https://boat-ctrl.example.com` → `+ Add GitHub Repo` → enter `owner/repo`).
  3. Via **REST API** (`POST /api/projects`) or **MCP** (`sentinel_add_project`).
  If you start a chat before `env-<repo>` finishes baking, Sentinel automatically boots from `base-t3` and clones on first boot.
- **Native Live Boot Progress in T3 Code:** Streams real-time VM creation, Klav setup, T3 server startup, and connection stages straight into T3 Code's native setup progress panel (`subscribeWorktreeSetup`) — no separate Mac CLI required.
- **Fast Native Desktop Previews (`hub.preview.mode: desktop-proxy`):** T3 Desktop renders sandbox dev servers in a native Electron `<webview>` (60-120 FPS local interaction, full HMR WebSockets, zero preview disk on Sentinel, lazy per-port exposure) instead of stop-and-wait JPEG streaming, with optional one-Worker Cloudflare edge offload. See [`docs/PREVIEW.md`](docs/PREVIEW.md) and [`workers/preview-edge/`](workers/preview-edge/README.md).
- **Immutable 2-Tier Golden Snapshots:** `base-t3` (Ubuntu + `t3` + watchdog + cached provider/ACP tool binaries + optional `klav-forward` + Bun 1.4.5, downloaded and SHA-256 checked by `bake base` because the Bun 1.3 in Boat's image cannot read the `bun.lock` files Bun 1.4 writes) → `env-<project>` (always built cleanly from `base-t3`, smoke-tested, and wiped of per-VM DB/tokens while preserving pre-cached provider binaries). A bake from a snapshot first waits (up to 5 minutes, then logs a warning and goes on) until Boat has finished restoring the temp VM's home (`/var/lib/ascii-lazy/hydration-done`, `/home/user` off FUSE), runs `sync` before the VM stops, and refuses to save a project with a `repo` whose `workdir` is not a git repository. Supports daily UTC auto-bake (`baseBakeHourUtc` / `bakeHourUtc`).
- **New Chats Start on the Latest Code (`syncToRemoteOnStart`, per project, default `true`):** A project snapshot is as old as its last bake. Before T3 starts in a new chat VM, sentinel fetches only the default branch from `origin` and moves the project's `workdir` to that branch (`git checkout -f -B <default> origin/<default>`, `reset --hard`, `clean -fd`). What the bake left behind (a rewritten lockfile, stray files, a branch behind or diverged from the remote) is discarded; ignored files such as `node_modules` and build caches are kept, and so are `injectFiles` whose `to` is an absolute path inside the workdir. It runs after `injectFiles` (which may carry git credentials) and before the project's `envFile`, `bootCmd` and T3, with a 40-second limit: if the fetch fails or times out, the chat starts on the snapshot's code, sentinel logs one line (`[sync] ...`, SHAs and a reason only, never a remote URL), and the chat's setup panel says so. A woken (resumed) VM may hold your work and is never touched. Skipped for projects with no snapshot yet (they clone fresh at boot) and for workdirs that are not a repo root with an `origin` remote. If the snapshot has no `workdir`, or a `workdir` with no `.git`, and the project has a `repo`, the VM deletes that folder and its Bun cache (`~/.bun/install/cache`) and clones `repo` again before `bootCmd` and T3. Cold first-boot/recovery clones use the same 15-minute budget as a project bake, while ordinary warm-boot `bootCmd`s stay capped at 3 minutes; a recovery timeout fails with fixed network/proxy guidance that does not echo the command, remote URL, or credentials. Set `syncToRemoteOnStart: false` to start chats exactly as baked. Generated cold starts, recovery clones and workspace moves use `git clone --single-branch` with full history. A reused checkout fetches only the default branch, even on older snapshots that track every branch. If that fetch fails, Sentinel retries once only when the remote advertises a different default branch. It skips the generated follow-up fetch after a successful clone or sync, including checkout recovery. Custom setup commands still run.
- **Git Identity in Every Chat VM (`git`, optional per-project override):** Set `git: { userName, userEmail }` in `sentinel.yaml` and sentinel runs `git config --global user.name/user.email` as the VM user before T3 starts on every new chat VM (and on wakes that re-provision), and in base and project bakes so snapshots carry it; `projects.<name>.git` (also accepted by `POST /api/projects` and `sentinel_add_project`) wins field by field. Unset, git is left as it is.
- **Provider Sign-ins That Follow You (`t3.persistProviderSessions`):** Sign in to Antigravity, Devin, or Codex once in any Hub chat and every later chat VM starts signed in. Sentinel captures the credential file from the signed-in VM into `<stateDir>/credentials/<instanceId>/` (dir 0700, file 0600, atomic, newer `expiry` wins), copies it into each new VM before T3 starts, pulls the CLI's refreshed copy before a VM is paused or destroyed, restages it when a paused Hub VM wakes, and never bakes it into a snapshot. Inside the VM the secret files live in `/dev/shm/.t3-sentinel-auth/` (tmpfs) with symlinks at the paths the CLIs expect, so pausing a VM does not snapshot their bytes. Signing out in T3 (or `sentinel forget-session <instanceId>`) deletes the stored copy and best-effort purges currently running Hub VMs. Setup steps: [Devin, Antigravity, and Codex](#devin-antigravity-and-codex).
- **Zero-Trust LLM Proxy (`llmProxy:`):** Forward Claude/OpenAI requests to a private LAN/Tailscale gateway (e.g., `cliproxy`) without ever letting Boat VMs join your LAN or see your real API key. Each running VM receives a unique `t3llm_...` token that immediately returns `401` the moment the VM sleeps or is destroyed.
- **Zero-Knowledge Secrets with [Klav](https://klav.dev) (`klav:`):** Supports Klav ADR 0036/0042 self-hosted proxies and the Klav Cloud hosted proxy (ADR 0051). With Klav Cloud, each Boat VM only runs `klav-forward` against `proxy.klav.dev`; no Tailscale, no plaintext API keys and no LLM keys enter the sandbox, and access is revoked automatically when the chat ends.
- **Auto-Delete on Settle or Archive:** Configure `deleteWhen: archived-or-settled` (or `archived`) and `archiveAction: delete` (or `stop`). After `archiveGraceSecs` (default 20s), the VM is permanently deleted ($0/hr idle, no standby pool required). In the Hub, `settleAction: park` (default) keeps a VM whose chats are all settled (none archived or deleted) stopped instead. Before stopping it the Hub reads what the VM lists now and refuses the park (logged as `not parking <id>: chat <tid> is running` / `is not settled`) while any chat on it, delegated children included, still runs, or an open top-level chat is not settled; settling a delegated chat (e.g. through the MCP `t3_thread_organize` tool) never parks its parent's VM. Each park is logged with who asked (`— trigger: watchdog all-archived` or `— trigger: MCP t3_thread_organize settle of <thread> by "<client>"`). The same holds when the MCP `t3_thread_organize` tool archives (or, with `settleAction: delete`, settles) a chat: it deletes or stops the chat's VM only when the chat is one of the VM's top-level chats, the VM took the command, and afterwards the VM lists no open top-level chat and nothing running (otherwise only that chat is archived, logged as `not destroying <id>: …`, and the watchdog's `all-archived` closes the VM once its chats are done). If the VM's chats cannot be read, nothing is deleted. For a chat whose VM is asleep (idle or parked, or still going to sleep) the tool settles or archives it without a wake, as the app does (see below), and applies the policy at once: a settle parks the VM when `settleAction: park` (refused, logged as `not parking <id>: …`, while another open chat on it is not settled), and once no open or running chat is left an archive deletes the sleeping VM immediately (`archiveAction: stop` keeps it stopped; settled chats still on it are parked instead). A chat T3 could refuse to close while asleep (a live run, a pending request, background work, a delegated chat, or a message waiting for its VM) fails with `sandbox_not_running` and leaves the chat and its VM as they are; so do the other organize actions (pin, unsettle, unarchive…) on a VM that is not running. A parked VM: reading the chat never wakes it, it does not count toward `hub.maxSandboxes`, and once `boat.parkedTtlHours` (default `48` hours / 2 days) or `hub.maxParkedSandboxes` (default `8`, oldest first; `0` disables the cap) is exceeded, its Boat sandbox is deleted to free its snapshot and the chat stays listed read only. Hub MCP clients can read that retained history with `t3_thread_read` only by passing `includeExpired: true`; the result is marked `readOnly` with `sandbox: null`. Omitting the option or passing any value other than `true` keeps the existing `thread_not_found`/`sandbox_destroyed` error; `true` also falls back to that error when the expired record or its matching non-empty cache is missing. `settleAction: delete` deletes it as before.
- **Unpushed Work Survives a Deleted VM (`hub.rescueUnsavedWork`, default `true`):** Right before a chat VM stops, or is deleted because its chat was closed, sentinel copies the Git work it has not pushed to `<stateDir>/rescues/` as one Git bundle: commits on any local branch, detached worktrees, stashes, and uncommitted or new files (ignored files such as `.env` are never copied). The checkout is left as it was. When the Hub needs a slot, VMs whose work is pushed or copied go first, and one whose work could not be copied is never deleted to make room. The in-VM watchdog also reports unsaved work when it asks for a stop, including repositories up to two folders below a project folder that is not one itself; those are not copied, so such a VM counts as one whose work could not be copied, and deleting it because its chat was closed sends a warning to `notifyUrl`. See [Recover unpushed work](#recover-unpushed-work).
- **Idle Sleep (`boat.sleepAfterSecs`, default 600):** A VM sleeps after this many idle seconds. `0` never sleeps on idle, for machines you pay a flat rate for. Archiving or settling chats still deletes, stops or parks the VM as configured, and a VM whose T3 stops answering for 20 minutes is still stopped. In a [provider pool](#provider-pool-several-backends-in-one-environment) each backend can set its own value. Existing VMs get a changed value the next time they wake. With `klav.mode: proxy`, each wake starts a new Klav lease that lasts `klav.defaultTtl` (for example `8h`), or the project's `klav.ttl`. Staying awake does not renew it, so a VM awake for longer loses its Klav access until it sleeps and wakes again. Raise the TTL if you turn idle sleep off. Providers may also suspend idle machines on their own, such as InstaBox with `idleSuspendMinutes`.
- **Archiving or Settling a Sleeping Chat Never Wakes Its VM:** When the app archives or settles a chat whose VM is asleep (idle or parked) and the chat has no live run, pending request or background work, the Hub updates the chat in every client at once, answers the app, and queues the command on the sandbox record (kept across Sentinel restarts). The VM gets the queued commands in order, before anything else, on its next wake; if every chat on it is then done, the same `deleteWhen` / `archiveAction` / `settleAction` policy applies without a wake (a delete waits `archiveGraceSecs`, and the queue goes with the VM). Logged as `[hub] chat <id> archived while <sandbox> sleeps: recorded without waking (N commands queued)`. The MCP `t3_thread_organize` settle and archive go through the same recording. Unarchive, unsettle and messages wake the VM as before.
- **Multi-Environment, Modular Sandbox Providers (`src/providers/`):** Built around a capability-gated `SandboxProvider` contract inspired by [`@opencoredev/sandbox-sdk`](https://sandbox-sdk.app/docs) (`pause`, `snapshots`, `private-preview` with `{ url, headers }`). Ships with native Boat and InstaBox providers, Celesto support, [self-hosted Docker](#docker) (local or over SSH), and a drop-in `SandboxSdkProvider` adapter so E2B, Daytona, Vercel Sandbox, Upstash Box, Railway, Freestyle, or `boxd` can plug in via `provider:` in `sentinel.yaml`. With `provider.type: pool`, one environment can [spread its chats over several backends](#provider-pool-several-backends-in-one-environment) with spillover and failover. With `environments:`, one Sentinel can host isolated Boat, InstaBox, and other provider-backed T3 environments side by side behind one control plane.
- **Link Security Hardening (`src/security.ts`):** Built-in sliding-window auth rate limiting (`429` on `/oauth/token` and API brute force), optional zero-dependency origin-side **Cloudflare Access RS256 JWT verification** (`security.cloudflareAccess`), `robots.txt` + `X-Robots-Tag: noindex`, strict CSP & `X-Frame-Options: DENY` on the Dashboard, and `boat.hostVisibility: private` support for cookie/token-gated upstream VM URLs.
- **Built-in stdio MCP Server + Agent Skill:** Run `bun run sentinel mcp` and install [`skills/t3-sentinel/SKILL.md`](skills/t3-sentinel/SKILL.md) so personal assistants and coding agents can check status, add repos, bake snapshots, and manage sandboxes.

---

## Quickstart

### Fastest Path: Let Your Coding Agent Deploy It (Recommended)

Don't wire tunnels, DNS, snapshots, and Cloudflare Access by hand — paste this into **Claude Code / T3 Code / Codex / Antigravity**:

```text
Read https://github.com/OmarAlex24/t3-boat-sentinel/blob/main/docs/AGENT-DEPLOY.md and deploy t3-sentinel for me.
Ask me first whether I want self-hosted (Proxmox LXC / VPS / Docker) or serverless on Cloudflare Workers (no VPS required), then configure everything and verify end-to-end.
```

See [**`docs/AGENT-DEPLOY.md`**](docs/AGENT-DEPLOY.md) for the full agent runbook (both self-hosted and **No-VPS Cloudflare Workers + Durable Objects**).

### Option A: Proxmox LXC / Linux host (recommended, ~512MB RAM, $0 extra)

```bash
git clone https://github.com/OmarAlex24/t3-boat-sentinel /opt/t3-sentinel
cd /opt/t3-sentinel
bash scripts/install-lxc.sh

# 1. Authenticate Boat CLI once
boat onboard

# 2. Generate sentinel.yaml with a cryptographic controlSecret
bun run sentinel init
$EDITOR sentinel.yaml

# 3. Point a single Cloudflare Tunnel wildcard to http://127.0.0.1:8080:
#      *.example.com -> http://127.0.0.1:8080
#
#    Security note:
#    - Do NOT put Cloudflare Access on `boat.example.com` or `boat-llm.example.com`
#      (they use T3's OAuth/Bearer auth and per-VM ephemeral tokens).
#    - DO protect `boat-ctrl.example.com` with Cloudflare Access (Email OTP / GitHub),
#      and add ONE Bypass application for `boat-ctrl.example.com/internal/watchdog`
#      so Boat VMs can deliver per-sandbox signed watchdog events.

# 4. Start the daemon
sudo systemctl start t3-sentinel
```

### Option B: Docker Compose

```bash
cp sentinel.example.yaml sentinel.yaml
# Set CONTROL_SECRET (and optional LLM_UPSTREAM_API_KEY / CLOUDFLARE_TUNNEL_TOKEN) in .env
docker compose run --rm sentinel boat onboard
docker compose up -d
# Or with bundled cloudflared sidecar:
docker compose --profile tunnel up -d
```

### Option C: No VPS? Deploy on Cloudflare Workers + Durable Objects ($5/mo Workers Paid)

If you don't have a homelab or VPS, Sentinel's core (`HubServer`, `ControlPlane`, `src/security.ts`, and `SandboxSdkProvider`) is built on Web Standard APIs (`fetch`, `WebSocket`, `crypto.subtle`) and can run serverless on **Cloudflare Workers + Durable Objects** using an HTTP sandbox provider (`@opencoredev/sandbox-sdk` with Daytona, E2B, Freestyle, Upstash Box, Railway, boxd, or Boat's HTTP API).

Follow the agent-ready blueprint in [**`docs/AGENT-DEPLOY.md`**](docs/AGENT-DEPLOY.md#path-b-agent-blueprint--serverless-on-cloudflare-workers-no-vps-required) (your coding agent can scaffold & deploy it for you).

---

## First-Time Setup

1. **Bake your immutable base snapshot (`base-t3`):**
   ```bash
   bun run sentinel bake base
   ```

2. **Add & bake your first project (either in `sentinel.yaml` or directly from the Dashboard / API):**
   ```bash
   bun run sentinel bake my-app
   ```
   Or dynamically without touching YAML:
   ```bash
   curl -X POST https://boat-ctrl.example.com/api/projects \
     -H "Authorization: Bearer $CONTROL_SECRET" \
     -H "Content-Type: application/json" \
     -d '{"repo": "owner/my-app", "bake": true}'
   ```

3. **Pair your Hub ONCE in T3 Desktop and ONCE in T3 Mobile:**
   ```bash
   bun run sentinel pair hub
   ```
   Paste the link in **T3 Code → Settings → Environments → Add environment**.
   *(Generate a fresh pairing link for each device — each code is single-use and multiple concurrent pairing codes are supported.)*

4. **Code away:** Open your `Boat` environment in T3 Desktop or T3 Mobile, pick any repo, and send a message. Sentinel spawns a fresh Boat VM for that thread, streams live boot progress right inside T3, destroys the VM automatically when you **Archive** the chat, and parks it when you **Settle** it.

---

## Per-project Boat environments

By default every new chat VM starts in Boat's `base` environment. Set `boatEnvironment` on a project to start only that project's brand-new chat VMs in a named Boat environment instead:

```yaml
projects:
  my-app:
    boatEnvironment: my-app
```

A named Boat environment carries repos, variables, and secret files. It is used only when a new chat VM is created: bakes never use it (so environment secrets are not frozen into snapshots), and resumed or woken VMs never re-read it. The environment must already exist in Boat (`boat env list`). If Boat rejects the name, the spawn fails with the project and environment names; Sentinel does not fall back to `base` silently. Remove the line to return new chats to the default behavior.

Set `bashEnv` on a project when every non-interactive bash that coding agents start inside that project's VMs should source one shell file:

```yaml
projects:
  my-app:
    boatEnvironment: my-app
    bashEnv: /home/user/.ci-cache/ci-cache-hook.sh
```

Sentinel writes a systemd user drop-in for `t3code.service` with `Environment=BASH_ENV=<path>` on systemd images; on supervisor-only images it exports the same variable from the generated `t3` supervisor before `t3 serve` starts. Either way, the `t3 serve` process and every `bash -c` child inherit it. It also maintains a small managed block at the top of `~/.bashrc`: bash treats a first-level non-interactive shell whose stdin is a socket as if rshd/sshd had launched it, reads `~/.bashrc`, and does not read `BASH_ENV` (Claude Code launches bash this way), so the block sources `$BASH_ENV` only when the shell is non-interactive. The path must be absolute and safe for a systemd `Environment=` line: no whitespace or control characters, quotes, backslashes, `=`, `$`, or `%`. The target file does not have to exist when the VM is provisioned — bash treats a missing `BASH_ENV` file as empty — so a Boat environment may hydrate it independently. Bakes remove the drop-in, the `.bashrc` block, and any supervisor `BASH_ENV` before saving a snapshot, and omitting `bashEnv` removes all three the next time that VM is provisioned.

The `bashEnv` file must be idempotent: in a shell where bash already loaded `BASH_ENV`, an agent that runs `source ~/.bashrc` by hand makes the managed block source it a second time. The ci-cache hook is idempotent through its `CI_CACHE_HOOK_LOADED` marker.

### Shared CI build caches with ci-cache

[OmarAlex24/ci-cache](https://github.com/OmarAlex24/ci-cache) (Apache-2.0) is a Cloudflare Worker on R2 whose branch-tier sessions can feed four kinds of build reuse: the **Turbo** remote cache, Rust compile objects through **sccache**, the Go build/test cache through **`GOCACHEPROG`**, and **Portable Archives** for portable build outputs. A sandbox key always writes only the branch tier: it cannot write CI's protected `main/` tier.

For **Boat** VMs, you can put the ci-cache client scripts and the two secret variables (`CI_CACHE_URL` and `CI_CACHE_SANDBOX_KEY`) in a named Boat environment (`connect-sandbox.sh` wires that environment without printing the key), then opt the project in with `ciCache: true`:

```yaml
projects:
  my-app:
    boatEnvironment: my-app
    ciCache: true
```

For **InstaBox** (and any other provider without Boat environments), configure top-level `ciCache:` (compatible with both `secretsMode: klav` and `secretsMode: standalone`; multi-env entries under `environments:` inherit it and can override fields such as `label` or `keysFile`):

```yaml
ciCache:
  url: https://ci-cache.example.workers.dev
  keysFile: /opt/t3-sentinel/secrets/ci-cache-keys.env   # mode 0600 from mint-sandbox-key.sh
  ref: v1.4.0                                            # pinned OmarAlex24/ci-cache tag or SHA

projects:
  my-app:
    repo: https://github.com/your-org/my-app.git
    ciCache: true
```

When top-level `ciCache:` (or any project with `ciCache` enabled) is configured:

- **`bake base`** pins Node `24.24.0` alongside Bun `1.4.5` (matching CI byte-for-byte without touching `/usr/local/bin/pnpm`) and installs the SHA-256-verified ci-cache client scripts at `ref` into `~/.ci-cache/` with a `~/.ci-cache/.sentinel-ref` marker (zero secrets touch any bake).
- **Chat VM boot** looks up the project's `sk_...` key from `ciCache.keysFile` (falling back to Sentinel's process environment) using `CI_CACHE_SANDBOX_KEY_<REPO>` (plus `__<LABEL>` when `label` is set and not `sandbox`, or explicit `keyEnv`), and transfers a 0600 `.ci-cache-boot.env` to the VM's tmpfs, in `/dev/shm/.t3-sentinel-stage/`, apart from the provisioning file bundle that goes to disk. `provision-base.sh` installs it to `/dev/shm/.t3-sentinel-auth/ci-cache.env` (0600 tmpfs inside a 0700 directory), removes the staging directory, wires `t3code.service.d/ci-cache-env.conf` (or supervisor sourcing) plus a managed `~/.bashrc` block for interactive shells, and never passes `CI_CACHE_SANDBOX_KEY` in exec arguments or command history. If an older snapshot lacks `~/.ci-cache/` for `ref`, boot installs the client scripts fail-open.

`ciCache: true` resolves `bashEnv` to `/home/user/.ci-cache/ci-cache-hook.sh` when `bashEnv` is not set. The object form only enables the integration with `enabled: true`; an explicit `bashEnv` always wins:

```yaml
projects:
  my-app:
    ciCache:
      enabled: true
      hookPath: /home/user/.ci-cache/ci-cache-hook.sh
      # url: https://ci-cache.example.workers.dev
      # label: instabox
      # keyEnv: CI_CACHE_SANDBOX_KEY_MY_APP
      # ref: v1.4.0
```

On a brand-new disposable chat VM, the current `ci-cache-hook.sh` initializes the branch session itself on the first non-interactive build shell when the client and secrets are present. The agent does **not** need to run `bash ~/.ci-cache/ci-cache-env.sh && source ~/.ci-cache.env` manually before that first build. Later shells reuse the serialized renewal path: `CI_CACHE_HOOK_LOADED` prevents recursive work, `~/.ci-cache.env.lock` (and per-worktree state under `~/.ci-cache/envs/` / `~/.ci-cache/state/`) serializes renewal, a failure backs off through `~/.ci-cache.env.hook-backoff`, and redacted diagnostics stay in the 0600 `~/.ci-cache/hook.log` instead of polluting the command output. The hook remains a silent no-op when the ci-cache client or secrets are absent.

For Go, `GOCACHEPROG` requires Go 1.24 or newer. Prefer installing such a toolchain in the image or project bake; if the repository relies on toolchain switching, do not set `GOTOOLCHAIN=local` or otherwise disable the default `GOTOOLCHAIN=auto` behavior. Sentinel does not need to rewrite `GOTOOLCHAIN`.

Secret and snapshot hygiene matters as much as the hook:

- Never paste or print an `sk_...` sandbox key in a chat, terminal log, PR, snapshot, or `sentinel.yaml`. Sentinel actively rejects secret-shaped keys (`key`, `sandboxKey`, `token`, etc.) and `sk_` values anywhere in `ciCache:` YAML fields; store keys only in a 0600 `keysFile`, Sentinel's process environment, or a Boat environment (if one is ever printed, rotate it).
- `boatEnvironment` and `.ci-cache-boot.env` are used only for chat VMs. Bakes never receive sandbox keys, so keys are never frozen into golden snapshots.
- `~/.ci-cache.env` and per-worktree state under `~/.ci-cache/envs/` and `~/.ci-cache/state/` contain short-lived session tokens (never the sandbox key). Before saving a bake, Sentinel wipes `~/.ci-cache.env*`, `~/.ci-cache/hook.log`, `~/.ci-cache/state`, `~/.ci-cache/envs`, `~/.ci-cache/parity.status`, `~/.ci-cache/s-*.sock`, `t3code.service.d/ci-cache-env.conf`, `/dev/shm/.t3-sentinel-auth`, `/dev/shm/.t3-sentinel-stage`, and any supervisor/bashrc ci-cache env entries, and refuses the snapshot if any session artifact or credential survives. The zero-secret client scripts under `~/.ci-cache/` (and `.sentinel-ref`) remain; stale sessions and tokens never do.

### Project memory with kontext

[OmarAlex24/kontext](https://github.com/OmarAlex24/kontext) keeps what was said and decided in a project. With `kontext:` set, chats of the listed repositories start with that memory, and what they say goes back to it. It works the same on every provider and with both `secretsMode` values:

```yaml
kontext:
  server: https://kontext.example.workers.dev
  tokensFile: /opt/t3-sentinel/secrets/kontext-tokens.env   # mode 0600
  # version: v0.8.0                                         # pinned release tag
```

`tokensFile` has one line per repository, `owner/repo=<owner token>`. Make each token with `kontext token create --role owner --writer sentinel@<host>` on a machine that has the project. The file is read each time, so adding a repository needs no restart.

- **`bake base`** installs the pinned binary (its installer checks the SHA-256). It never receives a token. An older snapshot downloads the binary at boot.
- **Every boot** runs `kontext install --global`. A fresh VM also gets its own token: only for that project, with an agent's role, valid for 30 days. It travels as a file in a private folder that is deleted once read, never in a command. The owner token never leaves this host.
- **Claude Code and Codex** chats both start with the memory. Codex runs a hook of the user's folder only after a person approves it, so here kontext's hooks go in the VM's `/etc/codex/hooks.json`. Codex needs kontext v0.8.0 or later. Other agents can run `kontext` themselves.
- **Before a Hub chat's VM stops** (sleep, park, or an archive from the app or from an agent), Sentinel saves the new messages of its Claude Code and Codex chats, with the VM's own Claude routing. It waits up to 60 seconds.
- **After a VM is gone**, the reaper revokes its token. It compares the server's tokens with the live VMs, so a token left by a failed start is revoked too.

A failure in any of these is one `[kontext]` log line with the reason; the chat starts or stops as usual. A failed setup is tried once more before the chat starts without the memory. A VM keeps its token on its disk while it sleeps, so treat a snapshot you make of a chat VM by hand as holding that token.

---

## Multi-environment Hub (Boat + InstaBox + more)

A single-environment `sentinel.yaml` remains fully backwards compatible. To host several isolated T3 environments in one Sentinel process, move the provider and public Hub host into `environments:` entries:

```yaml
environments:
  boat:
    default: true               # initial default keeps the legacy Boat state
    host: boat.example.com
    label: Boat
    provider:
      type: boat-api
      clientId: ${BOAT_OAUTH_CLIENT_ID}
      clientSecret: ${BOAT_OAUTH_CLIENT_SECRET}
    maxSandboxes: 20
  instabox:
    host: instabox.example.com
    label: InstaBox
    provider:
      type: instabox
      apiKey: ${INSTABOX_API_KEY}
    maxSandboxes: 10
    boat:                       # per-environment VM/snapshot overrides (the key keeps its historical name)
      defaultSize: medium
    preview:
      mode: desktop-proxy
```

Each key is an environment id. The initial default keeps the existing root `stateDir`. Secondary environments automatically use `<stateDir>/environments/<id>` plus isolated sandbox/snapshot namespaces (`t3-<env>-`, `base-t3-<env>`) so one environment's reaper cannot touch another environment's VMs. When `environments:` is enabled, root `provider:` and root `hub.host` are rejected; root `hub:` may still carry shared defaults such as `maxSandboxes`, `preview`, `selfLink` and `sharedPeerLinks`.

**Changing the default.** On upgrade, start once with the original default and state directories. Multi-environment startup records the original environment ID in a small `environment-owner` file in the root and each environment directory. Keep these files with your server backup. Changing `default: true` later changes the control target while each Hub keeps its pairings, usage, VM prefix and snapshot names. Keep custom paths explicit. If the original default must change during the upgrade, explicitly set the old owner's `stateDir` to its original root before starting. A conflicting directory assignment stops startup before any Hub opens. Classic slots belong to the default environment, so installations with classic slots must retain their original default to preserve their pairings.

Target a non-default environment explicitly with the CLI's `--env` flag or the MCP tools' optional `env` parameter:

```bash
bun run sentinel status --env instabox
bun run sentinel bake my-app --env boat
```

Omitting `env` / `--env` selects the default environment. See the annotated multi-provider example in [`sentinel.example.yaml`](sentinel.example.yaml).

---

## Reach the whole Hub from a chat

Each chat runs in its own VM, whose T3 knows only that chat and its project. Turn on `hub.selfLink` and every chat you start is also linked to its own Hub. You can then ask in any chat "list all my projects" or "have someone fix this in the api repo", and the agent uses T3's usual tools (`t3_environment_links`, `t3_project_list`, `t3_thread_read`, `delegate_task`) with the linked environment's id.

```yaml
hub:
  selfLink: true              # off by default
  # selfLink:
  #   access: read-only       # list and read only; default full-access
  #   label: Cloud (all projects)
```

Under `environments:`, set `selfLink` in an environment's entry to override the shared one field by field.

| `access` | What a chat's agent may do on this Hub |
|---|---|
| `full-access` (default once on) | What a linked environment with full access may: list and read every chat, start and message chats in any project, and change projects and environment settings. It cannot choose which Klav credentials a project gets. |
| `read-only` | List projects and chats and read them. It cannot start, message or change anything. |

**Before you turn it on.** It removes the wall between your projects for agents: with either access, any chat you start can read every other chat on the Hub, and with `full-access` it can have work done in any project, with that project's credentials. If some of your chats handle content you do not trust, use `read-only` or leave it off.

**Good to know**

- **A delegated task is a normal chat of this Hub.** It runs in its own VM, counts toward `hub.maxSandboxes`, shows its parent, and in a [provider pool](#provider-pool-several-backends-in-one-environment) goes to the `subagent` backends first. The parent's VM stays awake until its tasks finish.
- **Only chats you start get the link.** A chat an agent started, by delegating or by launching it over the link, does not get one, so agents cannot start VMs in an endless chain.
- **The token belongs to one VM.** It is made on each boot and wake, never saved in a snapshot, and Sentinel stores only its hash. It stops working the moment the VM sleeps, parks or is deleted. It cannot pair devices, make links or open a client session, and it works nowhere else on the Hub.
- **You will not see it in Linked environments.** It is not listed there, among your paired devices, or as a place to move a chat to.
- **Chats that already exist** get it on their next wake. Turning it off stops every token as soon as Sentinel restarts.
- **Links to your other machines are separate.** Each one belongs to the chat VM where it was made, unless you [share them with every chat](#share-a-linked-computer-with-every-chat).

How it works: a chat VM has the same environment id as its Hub, and T3 does not link an environment to itself. The VM's watchdog therefore listens on `127.0.0.1:3779` and passes only T3's link routes on to `hub.host`, where the Hub answers under a second, fixed id.

---

## Share a linked computer with every chat

Normally a link to another T3 Code environment, such as the one on your Mac, belongs to the one chat VM where it was made: other chats cannot use it, and the VM keeps a 30-day token for your computer on its disk. Turn on `hub.sharedPeerLinks` and the Hub holds the link instead. You link once, and any chat you start can read and message the chats on your computer or delegate work to it (an iOS build, say) with T3's usual tools.

```yaml
hub:
  sharedPeerLinks: true       # off by default
  # sharedPeerLinks:
  #   allowLoopback: true     # only to link a T3 that runs on Sentinel's own machine
```

Under `environments:`, set `sharedPeerLinks` in an environment's entry to override the shared one field by field. Each environment's Hub has its own links.

**Link it.** On the computer, create a pairing code for a linked environment. Then, in T3 Code connected to your Hub, add it under linked environments with the computer's address, the code and the access you want. The address must be reachable from the machine Sentinel runs on. Approving an agent's request to link an environment does the same. In both cases running chats get it within seconds, no VM has to be awake, and it appears once in the list.

**Before you turn it on.** Every chat you start gets the access you choose when you link, so with full access any of them can run work on your computer. Choose `read-only`, or a supervised level, if some of your chats handle content you do not trust. The computer sees the whole Hub as one linked environment: a limit such as "only threads this link started" applies to the Hub, not to each chat.

**Good to know**

- **The computer's token never leaves Sentinel's host.** It is in a file only Sentinel's user can read (`<stateDir>/peer-tokens/`), not in `state.json`, a snapshot or a VM. Include that folder in backups only if you would include a password.
- **Each VM has a token of its own.** It is made on each boot and wake and ends the moment the VM sleeps, parks or is deleted, without touching other chats. Away from its VM it opens nothing, on the Hub or on the computer.
- **Unlinking once ends it everywhere.** Every chat loses access first, then the computer is told to end the session. If it is off, T3 Code says so: revoke the session on the computer under its linked clients.
- **Only chats you start get it.** A chat an agent delegated, from this Hub or from your computer, does not, so work cannot bounce back and forth in an endless chain.
- **What a chat cannot do through it:** pair devices or make links on the computer, use the computer's own links, move itself there, or take over work other chats delegated. With full access it can still start an agent on the computer, and that agent can do whatever any chat there can.
- **The computer may be off.** The chat shows it as unreachable and can use it again once it is back. T3 extends the link's 30 days whenever it is used.
- **A link a chat already had** to the same computer is replaced by the shared one. Other links made before you turned this on stay with their VM.
- **Chats that already exist** get it on their next wake. A Hub shares up to 8 environments. Turning it off cuts every chat off when Sentinel restarts; the links stay in the list so you can unlink them.
- **Addresses** follow T3 Code's own rules: `https`, or plain `http` only to a Tailscale or private LAN address. Link-local addresses and redirects are refused, and so is Sentinel's own machine unless you set `allowLoopback`.

How it works: each VM's watchdog listens on `127.0.0.1:13780` to `13787`, one port per shared environment, and passes only T3's link routes on to `hub.host`. The Hub checks the VM and its token, puts the computer's own token in its place and relays the request. The computer never calls back: T3 asks it how delegated work is going.

---

## Secrets modes: standalone vs Klav

`secretsMode` is optional and defaults to `"standalone"`, so existing `sentinel.yaml` files keep working unchanged. Standalone mode keeps sentinel's built-in secret paths: `llmProxy`, `mcpProxy`, and per-project `envFile` may all be configured as before.

Set `secretsMode: klav` when Klav owns application secrets. This mode requires `klav.mode: proxy` (Klav Cloud or self-hosted `klav-proxy`; never the legacy master-password-in-YAML agent mode) and fails config loading if `llmProxy`, `mcpProxy`, or any project `envFile` is also present, preventing two competing credential proxies or plaintext `.env` files in Klav-managed VMs.

| Stays on the sentinel host in both modes | Moves to Klav in `secretsMode: klav` |
|---|---|
| Sentinel infrastructure credentials: Boat/Celesto API or OAuth credentials, `controlSecret`, dashboard auth secret, and `edgeWorkerSecret` | LLM credentials and routing (`klav.anthropicProfile` / `klav.openaiProfile` or per-project overrides) |
| Optional local CLI OAuth session files from `t3.persistProviderSessions` (Antigravity/Devin/Codex need these inside each VM) | Remote MCP server credentials, configured in Klav and merged into T3 through Klav's MCP gateway |
| Non-secret runtime config and snapshots | Project API keys, database URLs, and other `.env` values (`klav.toml`, Klav environments, or sandbox profiles) |

Legacy `klav.mode: agent` still loads in standalone mode for backwards compatibility, but startup logs a deprecation warning because it stores the Klav master password in `sentinel.yaml`. Migrate to `klav.mode: proxy` plus `secretsMode: klav`.

---

## Klav Cloud hosted proxy

Klav can issue each chat VM a short-lived sandbox package whose outbound API calls go through the hosted proxy at `proxy.klav.dev` (ADR 0051). This is the simplest zero-trust setup: **no Tailscale, no `llmProxy`, and no real Anthropic/OpenAI/API key ever enters a Boat VM**. The VM sees only local `127.0.0.1:8790` URLs and the placeholder token `klav-placeholder`; `klav-forward` authenticates the sandbox to Klav Cloud.

Copy-ready shape after replacing the issuer and artifact coordinates (Boat OAuth + persistent provider sign-ins + Claude/Codex through a `cliproxy` or provider profile):

```yaml
secretsMode: klav

provider:
  type: boat-api
  clientId: ${BOAT_OAUTH_CLIENT_ID}

t3:
  version: 0.1.15                    # pin the exact version your clients run; avoid "latest"
  channel: stable
  settingsFile: /opt/t3-sentinel/t3-settings.json
  prepareAcpAgents: [devin]
  installProviders: [antigravity]
  persistProviderSessions: [antigravity, acpRegistry_devin, codex]

klav:
  mode: proxy
  issuerHome: /var/lib/klav-issuer    # KLAV_HOME of the approved issuer agent
  issuerAgent: sandbox-issuer
  defaultTtl: 8h
  # No proxyPort for Klav Cloud: the issuer grant routes to proxy.klav.dev automatically.
  forwarderUrl: https://example.com/klav-forward-linux-x86_64  # replace with the HTTPS artifact URL you pin
  forwarderSha256: <64-hex-sha256-of-that-exact-binary>
  anthropicProfile: cliproxy           # Claude Code -> http://127.0.0.1:8790/cliproxy
  openaiProfile: cliproxy              # Codex/OpenAI-compatible clients -> same local forwarder profile

projects:
  my-app:
    snapshot: env-my-app
    repo: https://github.com/your-org/my-app.git
    workdir: /home/user/my-app
    klav:
      profiles: [github]               # other non-LLM profiles, optional
      # anthropicProfile/openaiProfile here override the top-level defaults field by field
```

Operational notes:

- `klav.anthropicProfile` writes `~/.claude/settings.json` with `ANTHROPIC_BASE_URL=http://127.0.0.1:8790/<profile>` and `ANTHROPIC_AUTH_TOKEN=klav-placeholder`. `klav.openaiProfile` appends `OPENAI_BASE_URL` and `OPENAI_API_KEY=klav-placeholder` to `~/.klav-forward/env.sh` and `env.systemd`.
- Effective LLM profile names are automatically included in the `--profile` list of `klav sandbox start`; they do not also need to be listed in `profiles`. Names must use Klav's safe alphabet: lowercase letters, digits and hyphens.
- **Boundary:** `secretsMode: klav` rejects `llmProxy`, `mcpProxy`, and project `envFile` at config load. In standalone mode the legacy precedence is unchanged: an active `llmProxy` still wins for Anthropic routing and sentinel logs one warning if `klav.anthropicProfile` is also set. `t3.persistProviderSessions` remains allowed in both modes because those CLI OAuth session files are local runtime state, not application secrets.
- During `bake base`, `klav.forwarderUrl` + `klav.forwarderSha256` download `klav-forward`, verify it with `sha256sum`, and install it as `/usr/local/bin/klav-forward` mode `0755`. Both fields must be set together. `klav.forwardBinaryPath` remains supported for a locally built binary. With `klav.mode: proxy`, the bake fails clearly if no `klav-forward` is available.
- A VM that does not boot from a baked snapshot (a provider without snapshots, or a pool backend that lacks the project's) gets `klav-forward` from the same settings at boot when it has none, and `klav-tailnet-up` if you use Tailscale. Snapshot boots upload nothing extra. Without either setting, the boot fails and names them.
- `klav.cliBindings` signs CLIs such as Northflank or Infisical in to their Klav profile on every boot. See [CLI bindings](#cli-bindings).
- `klav.proxyPort` is now optional. Keep it for a self-hosted `klav-proxy serve` when you need a non-default port; omit it for Klav Cloud so the `klav` CLI follows the issuer grant's hosted route. Self-hosted Tailscale settings (`tailscaleOauthFile`, `tailnetUpScriptPath`) remain backwards compatible but are unnecessary for Klav Cloud.
- `klav sandbox start/stop --json` errors are surfaced with their structured `error`, `message` and `next` fields. Sandbox package material (`ksb1_...`) is redacted before errors are logged or stored. A hosted-proxy reset generally means re-linking/re-approving the issuer and re-baking `base-t3` with a current `klav-forward`.
- **Checkout evidence boundary:** in proxy mode, sentinel binds each fresh Hub checkout result internally to the exact Klav sandbox created for that same boot, not to a project name or whichever VM is newest. After `klav-forward` starts, the VM must answer a live `klav-forward status` exact-match challenge using a per-attempt salted digest; the challenge prints only a fixed marker and never the sandbox id. The checkout outcome and its attribution decision are then written to `state.json` in one record. Agent-mode `boat-<sandbox>` names are not Klav sandbox ids and are never accepted as proof. Missing, mismatched, invalid or conflicting proof is discarded as no attribution (`klavSandboxId: null` internally); it does not hide or rewrite the checkout outcome, and pre-binding records reload unbound. The binding is not a public API or log field: authenticated status still exposes only `status`, `reason`, `at` and optional `sha`.

---

### CLI bindings

Optional, `klav.mode: proxy` only. `klav.cliBindings` points CLIs installed in the VM at their local Klav profile URL (`http://127.0.0.1:8790/<profile>`) with the placeholder token `klav-placeholder`, so nobody has to log in inside a chat and no real token enters the VM. Without it nothing changes.

```yaml
boat:
  baseBakeHourUtc: 3                   # re-bake base-t3 daily, which also updates the CLIs
  baseBakeCmd: |
    set -e
    npm install -g @northflank/cli @infisical/cli

klav:
  mode: proxy
  # ...issuer settings as above
  cliBindings:
    northflank:
      preset: northflank               # uses the Klav profile "northflank"
    infisical:
      preset: infisical
      profile: infisical-dev           # only when the profile is not named like the entry
    my-cli:
      profile: my-service
      whenBin: my-cli
      env:
        MY_CLI_API_URL: "{{url}}"
        MY_CLI_TOKEN: "{{placeholder}}"
      initCmd: 'my-cli config set-url "$KLAV_PROFILE_URL"'

projects:
  my-app:
    # ...
    klav:
      cliBindings:
        northflank: { enabled: false } # this project does not get it
        infisical: { profile: infisical-my-app }
```

Sentinel does not install the CLIs. Do that in `boat.baseBakeCmd`, and set `boat.baseBakeHourUtc` to keep them up to date.

| Field | Meaning |
|---|---|
| `preset` | `northflank` runs `northflank login` and exports `KLAV_NORTHFLANK_URL`. `infisical` exports `INFISICAL_API_URL` and `INFISICAL_TOKEN`. Other fields override the preset. |
| `profile` | Klav profile to use. Defaults to the entry's name. It is added to `klav sandbox start` automatically, and the issuer must be allowed to grant it. |
| `env` | Variables for shells and agents. `{{url}}` and `{{placeholder}}` are filled in and everything else is literal. Never put real secrets here. `PATH` is not allowed. |
| `initCmd` | Shell command run on every boot and wake, once `klav-forward` is up. It gets `KLAV_PROFILE_URL`, `KLAV_PLACEHOLDER` and the entry's `env`, no stdin, and 20 seconds. |
| `whenBin` | Binary the CLI needs. When it is not installed, `initCmd` is skipped. |
| `optional` | `true` (default) logs a warning on the Sentinel host when the binary is missing or `initCmd` fails. `false` fails the boot. |
| `enabled` | `false` turns the entry off. |

Entry names use the same alphabet as profiles: lowercase letters, digits and hyphens. A project's entry overrides the global one of the same name field by field. `POST /api/projects` takes the same map as `klavCliBindings`.

## Devin, Antigravity, and Codex

Chat VMs are disposable, so providers that need a runtime install or a sign-in must be set up in the snapshots and in sentinel. These steps turn on Devin (an ACP Registry agent), Antigravity, and Codex sign-in persistence in Hub chats.

1. **Create a T3 settings file** with a `providerInstances` entry for each provider, and point `t3.settingsFile` at it. Start from [`t3-settings.example.json`](t3-settings.example.json):
   ```bash
   cp t3-settings.example.json /opt/t3-sentinel/t3-settings.json
   ```
   ```yaml
   t3:
     settingsFile: /opt/t3-sentinel/t3-settings.json
   ```
   Use an absolute path. If the file does not exist, sentinel skips it without an error. With Docker Compose, mount the file into the container and use the container path.

   How the file is applied:
   - On every VM boot, it is merged into `~/.t3/userdata/settings.json`. The merge is shallow: each top-level key in your file replaces the VM's value. `providerInstances` is merged by instance ID, and an entry in your file replaces the whole entry with that ID. `linkedEnvironmentsEnabled` is always set to `true`.
   - During a bake, the file is copied over `settings.json` as is, so it must list every provider you want, not only the new ones.

2. **Tell the bake what to install and check:**
   ```yaml
   t3:
     settingsFile: /opt/t3-sentinel/t3-settings.json
     prepareAcpAgents: [devin]          # ACP Registry agent IDs
     installProviders: [antigravity]    # provider instance IDs
     persistProviderSessions: [antigravity, acpRegistry_devin, codex]  # optional, see step 4
   ```
   `prepareAcpAgents` takes ACP agent IDs. The bake checks the `providerInstances` entry with `driver: acpRegistry` and that `config.agentId`. If no entry references the agent, the bake logs `no provider instance references ACP agent devin; nothing to verify for it` and does not check it. `installProviders` takes instance IDs (the keys under `providerInstances`).

3. **Restart sentinel and re-bake every snapshot:**
   ```bash
   sudo systemctl restart t3-sentinel   # or t3-boat-sentinel on legacy installs
   bun run sentinel bake base
   bun run sentinel bake <project>   # repeat for every project
   ```
   `bake base` installs the runtimes into `base-t3`. Project snapshots are built from `base-t3`, so they only get the runtimes after a re-bake. A project bake does not install anything; it checks that the runtimes are there. Both kinds of bake wait until T3 reports every listed provider as installed. If it does not within 180s, the bake fails with `provider status caches still not installed after 180s: <ids>; refusing to snapshot` and keeps the old snapshot.

4. **Sign in.** Open a Boat chat and send a message, so a VM is running. Then go to **T3 Settings → Providers → Antigravity** and sign in with Google, to **T3 Settings → Providers → Devin** and sign in with your Devin account, and to **T3 Settings → Providers → Codex** and sign in with ChatGPT or an API key. Sign-in requests go to a running chat VM; with none running, they fail (see Troubleshooting).

   For Devin, sentinel intercepts the VM-side browser open and pushes the Devin sign-in link into the open T3 sign-in panel (including one already waiting). Open that link on your Mac or phone and finish sign-in. If the final loopback page does not load, copy its full URL into T3's paste field; sentinel checks that it is the exact loopback callback for the pending Devin flow and delivers it inside the VM that started that flow. Other providers and later retries are never shown or given that link. The VM is kept awake for at most 15 minutes while this is pending, and the in-VM idle backstop honors that bound. Never paste a URL for a different sign-in or edit its host, port, path, or state.

   With `persistProviderSessions: [antigravity, acpRegistry_devin, codex]` (the keys under `providerInstances`), sentinel copies each sign-in from that VM to `<stateDir>/credentials/<instanceId>/` on the sentinel host. Every chat VM created after that starts signed in. Details:
   - The copy is taken a few seconds after the VM reports the provider as signed in, and again before the VM is paused or destroyed (the CLI may have refreshed its token). Teardown and pre-sleep pulls never rewrite links in the VM.
   - It is placed before T3 starts on new Hub chat VMs and again when a paused Hub VM wakes, because the VM's tmpfs is empty after that pause. Secret files are written 0600 under `/dev/shm/.t3-sentinel-auth/` and symlinked at their expected paths; non-secret companion markers stay regular files. Temporary staged copies used for injection or download fallback are overwritten/shredded before removal. The sign-in is never baked into a snapshot. Capture accepts either the symlink or a real file if a CLI atomically replaces it. Providers that cannot read a symlink leaving the home (or `/dev/shm` directly) use a short-lived 0600 in-home staging copy instead of printing bytes through command output; after capture, sentinel best-effort moves a real file back into tmpfs and atomically restores the symlink. `BAKE_CLEAN=1` removes both forms plus the tmpfs directories and refuses to snapshot if either survives.
   - On a boot or wake, sign-ins (and the ci-cache key) travel in an upload of their own to `/dev/shm/.t3-sentinel-stage/` (0700, files 0600), and `provision-base.sh` removes that directory once it has installed them. They stay out of the bundle written to `~/.t3-sentinel/`, because on thin-provisioned, copy-on-write or SSD-backed volumes `shred` cannot promise to erase the blocks it freed. Three cases still write a short-lived 0600 copy to the VM's disk: a VM without a writable `/dev/shm`, or where that upload fails, stages under `~/.t3-sentinel/` and the log says so; the `boat-api` provider (Boat's file API only accepts paths under `/home/user` and `/tmp`) and `celesto` (ci-cache key only) relay the upload through a file in `/tmp`; and a new sign-in copied live into chat VMs that are already running is staged under `~/.t3-sentinel/`.
   - What is copied:
     - **Antigravity** (`driver: antigravity`): the OAuth token file in the instance's T3 profile directory. When the VM holds an older token than the stored one (by `expiry`), the stored one is kept.
     - **Devin** (`driver: acpRegistry`, `config.agentId: devin`): the Devin CLI's `~/.local/share/devin/credentials.toml`, which `devin acp` falls back to when T3 passes no credentials, plus T3's non-secret "sign-in confirmed" marker `~/.t3/caches/acp-auth-<hash>.json`, so new VMs show Devin as signed in. The marker is never copied without `credentials.toml`. Devin tokens do not expire by default, so the latest copy wins.
     - **Codex** (`driver: codex`): `auth.json` in Codex's configured home (`shadowHomePath` first, then `homePath`, defaulting to `~/.codex`). ChatGPT OAuth captures compare `last_refresh`, falling back to the access token's JWT `iat`; API-key captures have no freshness timestamp, so the latest copy wins. Empty, corrupted, or signed-out `auth.json` files never replace a stored valid copy. A configured home outside the VM user's `$HOME` is rejected rather than silently falling back to `~/.codex`.
     - Other ACP Registry agents, and `source: local` agents, are not supported. Sentinel logs a warning and skips them.
   - It needs a provider that can copy files out of a VM. The Boat provider can. The `sandbox-sdk` provider cannot, so on it this option does nothing.
   - Devin's credential path follows `XDG_DATA_HOME`. Don't set `XDG_DATA_HOME` for T3 on the VMs; sentinel looks only in the default location.

   **Signing out.** Signing out of a provider in T3 deletes its stored copy, so new chat VMs start signed out. You can also delete it from the sentinel host:
   ```bash
   bun run sentinel forget-session antigravity
   bun run sentinel forget-session acpRegistry_devin
   bun run sentinel forget-session codex
   ```
   For currently running Hub VMs, sentinel also runs a bounded, best-effort purge of the provider's credential files (both the expected home paths and their tmpfs backing directories). A VM that is asleep, offline, or whose purge fails keeps those copies until it wakes; the wake removes dangling provider-session symlinks and their companion T3 sign-in markers for instances with no stored session. Sentinel does not copy a forgotten sign-in back unless that VM signs in again.

### Settings changed in the app

Changes you make in T3 Settings while connected to the Hub (model favorites, hidden models, provider on/off switches, provider instances, and other server settings) apply to every chat VM, including ones created later:

- Sentinel sends each change to every running chat VM, where T3 applies it and updates the provider list. The reply and the `settingsUpdated` event to your other devices come from that result. With no VM running, sentinel applies the change to its own copy with T3's rules, except for values that can hold credentials (a provider instance's `config` and `environment`, speech keys, secret providers, source control hosts, usage limit sources, text generators, device hosts). Those are stored and sent to the next VM, but Settings shows them only once a VM is running.
- Sentinel stores the changes in `<stateDir>/state.json` (`hub.settingsOverlay`). It re-applies them to every VM after it boots or resumes, before the chat opens, and whenever sentinel reconnects to a VM. They survive sentinel restarts and re-bakes, because they are never written into a snapshot.

**Precedence, from lowest to highest:** T3's defaults, then `t3-settings.json` (copied at bake, merged at boot), then your changes from the app. Only what you changed in the app overrides the file:
- A setting, model favorite or hidden model is tracked on its own.
- A provider instance is tracked as a whole. After you change one in the app (for example, switch OpenCode off), sentinel re-applies your version of it, and later edits to that instance in `t3-settings.json` have no effect. Instances you never changed in the app keep following the file.
- **Reset to defaults** in the app removes the instance on every VM, including an entry that comes from `t3-settings.json`.

To go back to `t3-settings.json` alone, stop sentinel, set `hub.settingsOverlay` to `null` in `state.json`, and start it again. VMs that are already running keep their current settings.

The stored changes can include credentials you typed in T3 Settings (for example, speech API keys). `state.json` is mode 0600, and sentinel never logs setting values, only key names. The copy of the settings sentinel serves to clients never contains them: credentials are only shown as T3 redacts them.

### Troubleshooting

| Message | Cause | Fix |
|---|---|---|
| `Not found · Antigravity ACP runtime is not installed` | The snapshot was baked before `installProviders` was set. | Re-bake: `bun run sentinel bake base`, then `bun run sentinel bake <project>` for every project. |
| `Not found · ACP Registry agent 'devin' has not been prepared` | The snapshot was baked before `prepareAcpAgents` was set. | Re-bake base, then every project. |
| `Google account access is not checked yet` | Normal on a fresh chat. T3 has not checked the account yet. | Nothing. It goes away after the first message. |
| `No active Boat sandbox to handle …; start a thread first.` when signing in | No chat VM is running. Sentinel needs one to handle the request. | Open a chat, send a message, wait for the VM to boot, then sign in. |
| Bake fails with `refusing to snapshot` | T3 did not report a listed provider as installed in time. | Check that each ID in `installProviders` is a key in `providerInstances` and that the settings file path is correct, then re-bake. |

---

## Celesto

Hub chats can run on [Celesto](https://celesto.ai) cloud computers instead of Boat VMs. Sentinel calls the Celesto REST API directly; no extra package is needed.

```yaml
provider:
  type: celesto
  apiKey: ${CELESTO_API_KEY}   # or leave apiKey out and set CELESTO_API_KEY in sentinel's environment
  # templateId: coding-agent   # default
  # user: ohm                  # default; T3 and its agents run as this user, never root
  # sizeMap: { medium: standard }
boat:
  defaultSize: default         # default -> standard (2 vCPU / 4 GB); medium and large -> large (4 vCPU / 16 GB)
```

Sentinel size names map to Celesto sizes as shown above. You can also use a Celesto size directly (`nano`, `small`, `standard`, `large`).

How it differs from Boat:
- **No snapshots.** `sentinel bake` is unavailable. Every chat installs T3 when its computer boots, so chats take longer to start than on Boat. Each project's `bakeCmd` runs at boot too, before its `bootCmd`. Runtimes in `t3.prepareAcpAgents` and `t3.installProviders` (Devin, Antigravity) are also installed at boot. If that install fails, the chat still starts, without that provider. With `t3.version: latest`, sentinel looks up the exact latest release of `t3.channel` itself (cached 15 minutes) and the computer downloads that release directly, because Celesto's shared IPs often exhaust GitHub's anonymous API quota. Set `GITHUB_TOKEN` in sentinel's environment to make that lookup authenticated; if it fails, the computer falls back to the installer's own lookup.
- **No systemd.** Celesto computers have no systemd, so T3 and the watchdog run under small restart loops (`~/.t3-sentinel/*-supervisor.sh`).
- **Uploads go through command requests.** Celesto has no file-transfer API, so every upload, including the boot secrets (watchdog secret, LLM proxy token, `injectFiles`, project `envFile`), travels base64-encoded inside Celesto exec request bodies.
- **No sign-in persistence.** `t3.persistProviderSessions` does nothing on Celesto: stored sign-ins are neither captured from nor copied into its computers. Sign in to each provider in each chat.
- **Published URLs are public.** Celesto has no private preview, so `boat.hostVisibility` is ignored. T3's bearer auth is the only gate on each computer's URL.
- **No idle backstop while sentinel is down.** On Boat, a VM that cannot reach sentinel stops itself with `boat stop self`. Celesto computers have no such command, and sentinel never puts its Celesto API key inside them. If sentinel is down or unreachable, idle Celesto computers keep running, and billing, until sentinel is back and its idle checks and reaper stop them.
- **Pause keeps everything.** An idle chat's computer is stopped and started again on the next message. Disk, running processes and the URL survive.
- **Sentinel only touches its own computers.** Celesto ignores computer names, so sentinel records the computers it creates in `<stateDir>/celesto-computers.json` (0600). The reaper never sees or deletes your other Celesto computers. Do not delete that file while chats are running: sentinel would lose track of their computers.
- **Home directory.** T3 and its agents run as `ohm` (home `/home/ohm`). When a computer starts, sentinel creates `/home/user` owned by `ohm`, so project workdirs under `/home/user` work as on Boat, including repos added from T3 (`/home/user/<name>`). Klav provisioning has not been tested on Celesto.
- **Plan.** The Free plan only offers `nano` computers, which are too small for T3. Use a paid plan with `standard` or larger.

---

## InstaBox

Hub chats can run on [InstaBox](https://instabox.sh) machines instead of Boat VMs. Sentinel talks directly to InstaBox's REST API; no extra package is needed. InstaBox supports immutable snapshots, memory-preserving suspend/resume, and private token-gated preview ports proxied by Sentinel.

```yaml
provider:
  type: instabox
  apiKey: ${INSTABOX_API_KEY}  # or leave apiKey out and set INSTABOX_API_KEY in sentinel's environment
  # baseUrl: https://api.instabox.sh
  # templateId: agent-browser
  # portAccess: private          # default; use public only when the network should be unauthenticated
  # idleSuspendMinutes: 30       # 5-30, or 0 for always-on where the plan permits
boat:
  defaultSize: default         # default/medium -> 4 vCPU / 8 GiB, large -> 8 / 16, xlarge -> 16 / 32 (Boat's sizes)
```

InstaBox sizes are explicit `{ vcpus, memMiB }` machine specs; `provider.sizeMap` can add aliases or override the built-in mappings. Boat's size names keep Boat's specs (`default` 4 vCPU / 8 GiB, `large` 8 / 16, `xlarge` 16 / 32). InstaBox creates a size-locked snapshot restore at its source machine's spec; when that differs from the requested size, Sentinel stops the new machine once and starts it at the requested spec before first use (a spec the plan refuses keeps the snapshot's spec). Project bakes run at the project's size, so their snapshots, and the chats restored from them, already have it. Set `INSTABOX_API_KEY` in Sentinel's environment (or `provider.apiKey`) before starting the daemon.

---

## Docker

Hub chats can run as containers on a Linux host you already have: the machine Sentinel runs on, or another one (a spare VPS, for example) over SSH. The host needs Docker and nothing else, not even `/dev/kvm`. Snapshots, pause/resume and resizing work.

```yaml
provider:
  type: docker
  baseImage: ubuntu:24.04      # Debian or Ubuntu based; used until the base snapshot exists
  sizeMap:                     # optional; these are the defaults (with large 6 / 16g and xlarge 8 / 24g)
    default: { cpus: 2, memory: 4g }
    medium: { cpus: 4, memory: 8g }
  ssh:                         # omit this block to use the local Docker daemon
    host: 198.51.100.10
    port: 22022                # default 22
    user: root                 # default root
    identityFile: /root/.ssh/id_ed25519
```

Then run `bun run sentinel bake base` and bake each project. A chat without a snapshot still works, but it installs its packages and T3 at boot. Every option is in [`sentinel.example.yaml`](sentinel.example.yaml).

**Remote host over SSH**
- Sentinel needs the `ssh` client and a key that logs in without a passphrase prompt. It does not need Docker installed locally. The remote user must be able to run `docker`, which amounts to root on that host.
- The host key is pinned on first contact (`strictHostKeyChecking: accept-new`). To pin it beforehand, add it to `knownHostsFile` and use `"yes"`.
- No port is opened on the remote host. Sentinel reaches each chat through an SSH tunnel from its own loopback, reopens it if it drops, and closes it when the chat pauses. The SSH server must allow TCP forwarding (the OpenSSH default).
- On a private network such as Tailscale, `portForwardMode: direct` with `publishHost: <private IPv4 of the host>` skips the tunnel for T3 itself. Preview ports still use a tunnel. Docker publishes ports past most host firewalls, so never use a public address there.

**Protecting other apps on the same host**
- Each chat has hard limits: CPU, memory (without extra swap), processes (`pidsLimit`) and `/dev/shm`. The limits are per chat, so the host needs room for `hub.maxSandboxes` times the chat size. Docker refuses a size with more CPUs than the host has.
- **Disk is not limited.** Chats share the host's disk, so watch free space or put Docker's data directory on its own volume.
- Sentinel only lists, stops and deletes containers with its own labels. It refuses any other container. Two Sentinels on one Docker host need different `boat.sandboxPrefix` (or `containerPrefix`) and `snapshotPrefix` values.
- Containers never run with `--privileged` and never get the Docker socket, but they share the host's kernel, and agents have `sudo` inside them. That isolates less than a VM: do not run code you distrust next to sensitive services.
- Containers on one Docker network can reach each other. To separate chats from other containers and from each other, create a network and set `network: t3-chats`:
  `docker network create -o com.docker.network.bridge.enable_icc=false t3-chats`

**Disk hygiene**
- Deleting a chat deletes its container and everything it wrote. Re-baking a snapshot removes the image it replaced, except while a chat still uses it (the next bake removes it then). Snapshots are squashed from time to time so daily bakes do not pile up layers.
- Schedule bakes with `boat.baseBakeHourUtc` and each project's `bakeHourUtc`.
- **Do not put `docker system prune` or `docker container prune` in a cron job without a filter:** a paused chat is a stopped container, and they would delete it. Use `docker container prune --filter 'label!=t3.sentinel=true'`. `docker image prune -a` would delete snapshots no chat is using; plain `docker image prune` is safe.

**Differences from Boat**
- T3 and the watchdog run under small restart loops instead of systemd (`~/.t3-sentinel/*-supervisor.sh`). Pausing stops the container: files stay, processes end, and T3 starts again on resume.
- Inside a container, `/proc` shows the whole host's memory and load, so `boat.autoUpsize` and VM health react to the host, not to the chat's own limits.
- If Sentinel is down, idle containers keep running until it is back.
- The image must be Debian or Ubuntu based, or already include the tools Sentinel needs. On ARM hosts, use a `baseImage` with Node 22 or newer.
- The preview [edge Worker](docs/PREVIEW.md) cannot reach these chats. Leave `edgeWorkerHost` unset; Sentinel's own preview gateway works.
- Sentinel in Docker Compose: use the `ssh` block, also for the same host. The Sentinel image has the SSH client but no Docker CLI.

---

## Provider pool (several backends in one environment)

With `provider.type: pool`, one T3 Environment runs its chats on several backends. New chats fill your own VPS or homelab first and go to a cloud provider when it is full or down. You pair T3 once and see every chat in the same sidebar. It is opt-in: any other `provider:` works as before. It also works inside `environments.<id>.provider`.

```yaml
provider:
  type: pool
  strategy: priority-fill          # default; or round-robin
  cooldownSecs: 60                 # skip a backend this long after it fails to create a VM
  backends:
    - id: vps                      # lowercase letters, digits and hyphens, up to 24
      maxActive: 6                 # running VMs before new chats go to the next backend
      sleepAfterSecs: 0            # flat-rate machine: never sleep on idle
      provider:
        type: docker               # see Docker above
        ssh: { host: 198.51.100.10, identityFile: /root/.ssh/id_ed25519 }
    - id: instabox
      roles: [burst]
      sleepAfterSecs: 180          # pay per minute: sleep soon
      provider:
        type: instabox
        apiKey: ${INSTABOX_API_KEY}
    - id: boat
      roles: [fallback]
      provider:
        type: boat-api
        apiKey: ${BOAT_API_KEY}
```

To add a compute node, add one `backends:` entry and restart Sentinel. Each backend accepts any provider block except another pool, and needs its own account or host. Two `docker` backends may share a Docker host only with different `containerPrefix` values.

| Setting | What it does |
|---|---|
| `strategy` | `priority-fill` tries backends in order. `round-robin` takes turns. Both move on to the next backend when one is full, unreachable or fails to create the VM. |
| `maxActive` | Cap on running VMs. Sleeping ones do not count. Waking a chat and bakes may go over it, because neither can move to another backend. `hub.maxSandboxes` still caps the whole environment. |
| `sleepAfterSecs` | Idle seconds before this backend's VMs sleep; `boat.sleepAfterSecs` when omitted. `0` never sleeps on idle, and archive and settle cleanup still works. VMs that never sleep keep counting toward `maxActive` until their chats are archived or settled. With Klav proxy mode, see the lease note under `boat.sleepAfterSecs` in [Features](#features). |
| `enabled: false` | Sends no new chats to that backend. Its existing chats keep working, but Sentinel stops checking for VMs that disappeared there. |
| `roles` | Which chats the backend takes; all when omitted. Chats are `primary`, except those delegated over a T3 peer link, from another environment or from a chat of this Hub with [`hub.selfLink`](#reach-the-whole-hub-from-a-chat), which are `subagent`. Backends with the chat's role go first, then `burst` ones, then `fallback` ones. |

**Good to know**

- **A VM stays on its backend.** Its ID is `<backend id>__<provider's ID>`. Sleep, wake, resize and delete go to that backend, with that backend's features.
- **If a backend goes down**, its chats stay in the sidebar and cannot be used until it is back. Sentinel never takes an unreachable backend's VMs for deleted ones.
- **Snapshots are not copied between backends, so bakes run on each one.** `sentinel bake <target>` bakes on every enabled backend that supports snapshots, one after the other, so it takes about that many times longer. If one fails, the others still bake, the job succeeds and `backends` in its result says what went wrong. It fails only when none could be baked. Projects build from each backend's own `base-t3`, and a backend without one is skipped while another has it.
- **Bake one backend** with `bun run sentinel bake base --backend vps`, for example after adding a compute node or after one failed. Bake `base` there first, then each project.
- **A backend without the project's snapshot still takes chats.** They start from its base image: the chat clones the repo, runs `bakeCmd` and installs T3, so it takes longer.
- **Keep IDs stable.** To remove a backend, set `enabled: false`, archive its chats, and then delete the entry. Renaming or removing it earlier leaves its VMs running with nothing managing them.
- **Switching an existing environment to a pool, or back:** archive its chats first. Chats created before the pool cannot be opened while it is configured. Going back to a single provider while pooled chats exist deletes their VMs. To keep current chats, add the pool as a new entry under `environments:` instead, on other accounts or with its own `boat.sandboxPrefix`.

---

## Usage history and private repositories

Open **Usage** in T3 Code and select the environments to include. In Hub mode, Sentinel saves each VM's usage after a run ends and during lifecycle transitions. Classic slots do not have a Hub usage archive. It reconciles live and saved usage per VM, source, model and period. An empty scan cannot erase a previous nonempty history. Each environment keeps its own records under `<stateDir>/hub-usage`. T3 Code and its SQLite database need no changes.

If a final usage read fails, the VM can still sleep. Automatic idle archiving skips that disk until a successful retry. The normal parked retention limits and manual deletes still apply. Use the optional, billable `usage-backfill` command below to retry incomplete captures. The dashboard and MCP status flag missing or partial history for expired VMs with retained chats. Daily totals can fill gaps in the UTC report but cannot reconstruct exact hours.

When a sleeping or expired VM has no saved scan, Sentinel looks for complete main-agent counters in its cached chats at startup. This recovery never starts a VM. It attributes the whole turn to its completion time and omits partial counts, local commands and context size. A later native scan replaces that recovery. The dashboard marks this history as partial. A missing chat cache or a provider that supplies no counters (including Devin ACP) leaves a gap. If the dashboard reports pending access, review the selected environment in T3 Usage.

### Back up and restore usage

Usage belongs to the Hub environment. Keep its entire `hub-usage/` directory, including `rates/`, in your normal off-host backups. No extra T3 environment or agent is needed. Use each environment's effective `stateDir`, including any custom paths. Keep the environment ID with the backup. A usage-only backup does not contain the Hub's pairing credentials or restore chats. Keep your regular server backup as well.

For example, on the Sentinel host, use a consistent filesystem snapshot or stop Sentinel during the copy. Replace the paths and ID below. Use a private backup location outside the state directory.

```sh
set -eu
umask 077
state=/path/to/boat-state
backup=$(mktemp -d /path/to/backups/boat.XXXXXX)
tar -czf "$backup/usage.tar.gz" -C "$state" hub-usage
mkdir "$backup/check"
tar -xzf "$backup/usage.tar.gz" -C "$backup/check"
diff -qr "$state/hub-usage" "$backup/check/hub-usage"
```

To restore, unpack the trusted archive into an empty staging directory. With Sentinel stopped, copy the verified `hub-usage/` into the matching environment's state directory **only if that directory has no existing hub-usage**. Preserve ownership and private permissions. Never overlay a newer history with an older snapshot. If both contain usage, keep both copies and compare per-sandbox timestamps and coverage before reconciling. Start Sentinel and check the same dates, models, totals and hourly detail in T3 Usage before retiring the original. A backup can only recover records it contains.

**Migrating from Sentinel History on macOS.** Existing installations and files are left alone. The old `~/Library/Application Support/T3 Sentinel History/sources/<environment-id>/hub-usage` directories are directly usable as backups. Keep them until the restored history is verified. Check the last sync time in `last-sync.json`. Once verified, select the normal environments in T3 Usage and remove the local Sentinel History connection in T3. To retire the old background service without deleting the backup, run `launchctl bootout "gui/$(id -u)/dev.t3-sentinel.history"` and move `~/Library/LaunchAgents/dev.t3-sentinel.history.plist` out of LaunchAgents. Without that viewer, reading history while the original host is offline requires a restored Hub.

### Private repositories

For private repos, configure the Git profile on the Klav issuer and use **Git via Klav** when adding a repository in proxy mode. API and MCP clients can pass `klavGitProfile` to override the environment default. For a project defined in YAML use `projects.<name>.klav.gitProfile`. Use an HTTPS remote covered by `klav.gitHosts` (defaults to GitHub). The profile name is safe to configure here. Keep the credential in Klav. Confirm the bake succeeds before relying on that environment. Listing remote branches can succeed even if the proxy cuts off a large clone.

If a shared YAML project uses provider Git access on Boat and needs Klav on InstaBox, set `environments.instabox.projectGitProfiles.my-app: github-git` for that project. This takes precedence over the project's Git profile and the global default in InstaBox alone. Omit the entry to restore inheritance. Projects added through the dashboard keep their own settings.

To select a Klav Git profile automatically when registering repositories, set `environments.instabox.githubGitProfiles.example-org: github-git`. This applies only in that environment to `example-org/repo` and direct `https://github.com/example-org/repo` remotes, including the optional `.git` suffix. Owner names are case-insensitive. SSH, other hosts and other owners do not match. An explicit profile wins, including one saved for the same project and remote.

Sentinel stores the profile when the project is registered. Changing or removing the rule leaves existing registrations and YAML projects alone. To change an existing selection, update the project's Git profile. The rule selects a profile, so scope the credential's repository permissions separately in GitHub.

During provisioning, Sentinel routes Git HTTPS requests through Klav for the project's owner on its configured host. On GitHub it also includes owners mapped to the same profile in this environment's `githubGitProfiles`. Git matches URL prefixes case-sensitively, so Sentinel installs both the original and lowercase spellings. Other owners on that host connect directly. A configured host with no known owner keeps its host-wide rewrite for compatibility.

See the dashboard on [desktop](docs/sentinel-usage-git-800.png) or [mobile](docs/sentinel-usage-git-390.png).

## CLI & MCP Usage

### CLI (talks to the running daemon)
```bash
bun run sentinel status
bun run sentinel status --env instabox  # target a non-default environment
# Optional, billable: wakes sleeping VMs with missing, incomplete or failed usage reads one at a time.
bun run sentinel usage-backfill --env boat
bun run sentinel rescues                # unpushed Git work saved from chat VMs
bun run sentinel pair hub               # pairing link for T3 Desktop / Mobile
bun run sentinel bake base              # refresh base-t3 golden snapshot
bun run sentinel bake my-app            # refresh env-my-app from base-t3
bun run sentinel bake base --backend vps  # provider pool: only on that backend (default: all with snapshots)
bun run sentinel reset hub:<sandboxId>  # destroy one Hub VM immediately
bun run sentinel reset hub              # destroy all live Hub VMs
bun run sentinel revoke hub             # revoke paired device tokens
bun run sentinel forget-session antigravity  # delete a stored provider sign-in, by instance ID (t3.persistProviderSessions)
```

### Recover unpushed work

`bun run sentinel rescues` lists the saved copies, newest first, with the project, the chat IDs and the path of each bundle on the sentinel host. In a clone of that project, with the bundle copied next to it:

```bash
git fetch ./<sandboxId>.bundle 'refs/heads/*:refs/rescue/heads/*' 'refs/t3-rescue/*:refs/rescue/*'
git for-each-ref refs/rescue                 # heads/<branch>, head-N, uncommitted-N, stash-N
git switch -c recovered refs/rescue/uncommitted-1
```

- `uncommitted-N` is one commit on top of worktree N's `HEAD` with its uncommitted and new files.
- Only what `origin` lacks is copied: the VM asks it which commits it already has, because a clone that only tracks `main` cannot tell that another branch was pushed. What `origin` does not answer for within 10 seconds is copied.
- If the fetch reports missing prerequisite commits (their branch was deleted since), get them first with `git fetch origin <commit>`.
- A copy is deleted when its VM is found with nothing left to push, after 14 days, or when all copies together pass 512 MiB (oldest first).
- New files over 25 MiB in total: only those under 1 MiB are copied, and the record says `untrackedOmitted`. A bundle over 50 MiB is not copied; that VM is kept up to 7 days instead of being deleted to free a slot.
- Only the project's repository and its worktrees are checked, not other folders of the VM. Bundles hold source code: they are stored with mode 0600.

### As an MCP server (Claude Code / Codex / T3 Code / Personal Assistants)
```json
{
  "mcpServers": {
    "t3-sentinel": {
      "command": "bun",
      "args": ["run", "/path/to/t3-sentinel/src/index.ts", "mcp"],
      "env": {
        "SENTINEL_URL": "https://boat-ctrl.example.com",
        "CONTROL_SECRET": "<your-controlSecret>"
      }
    }
  }
}
```

Every MCP tool also accepts an optional `env` argument (for example `{ "env": "instabox" }`) to target a non-default environment in a multi-environment Sentinel.

---

### Hub relay origins

Set `environments.<id>.ingress` to list the canonical `origins` and select a `pairingOrigin`. The relay preserves Host including any non-default port and replaces its client IP forwarding headers. Discovery and MCP OAuth use the matched origin. An embedder can use `serveControl: false` and serve the control handler privately. `forwardWatchdog` enables that environment's authenticated guest callback at the pairing origin. The dedicated single-Hub `hubIngress` option also keeps control off that listener. Exact Hub ingress and the desktop port gateway are mutually exclusive.

## Development

```bash
bun install
bun run typecheck
bun test
```

## License

[MIT](LICENSE). Not affiliated with or endorsed by T3 Code or Boat.

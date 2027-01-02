---
name: t3-sentinel
description: Manage disposable T3 Code sandbox VMs via t3-sentinel across Boat, InstaBox, E2B/sandbox-sdk, Celesto, self-hosted Docker, and other providers. Use when asked to inspect sandboxes or multi-environment Hubs, add a repo, bake snapshots, spawn/wake/reset a sandbox, or target one environment with the MCP `env` parameter or CLI `--env` flag.
---

# t3-sentinel Skill

Use this skill to orchestrate isolated, disposable sandbox VMs managed by `t3-sentinel`. Sentinel is provider-agnostic: Boat (`boat.dev`) is the default/native provider, and InstaBox, Celesto, self-hosted Docker (`provider.type: docker`, local or over SSH), E2B, Daytona, and other `@opencoredev/sandbox-sdk` adapters can be configured per environment.

## Core Model
- **Hub Mode:** T3 Desktop & Mobile pair to a Sentinel-hosted T3 environment. Every new chat automatically spawns one fresh isolated sandbox VM from that project's immutable golden snapshot (`env-<project>`) when the provider supports snapshots.
- **Multi-environment:** one Sentinel process can host several isolated environments (for example `boat` and `instabox`), each with its own provider, host, label, capacity, state namespace, and projects. The default environment preserves existing single-environment Boat deployments.
- **Provider pool (`provider.type: pool`):** one environment can spread chats over ordered backends, for example a VPS first and a cloud provider when it is full or down. Pooled sandbox IDs look like `<backendId>__<id>`; pass them whole to every tool. Snapshots are not shared between backends: a bake runs on every backend with snapshots in turn, succeeds if at least one worked, and lists each one under `backends` in the job result. Chats on a backend without the project's snapshot start from its base image and take longer. `sleepAfterSecs` on a backend overrides `boat.sleepAfterSecs` for its VMs, for example `0` on a flat-rate server and `180` on pay-per-minute VMs.
- **Idle sleep (`boat.sleepAfterSecs`):** idle seconds before a VM sleeps; `0` never sleeps on idle, while archive and settle cleanup still works. A changed value reaches existing VMs on their next wake. With Klav proxy mode, a VM kept awake longer than its lease (`klav.defaultTtl`, e.g. `8h`) loses Klav access until it sleeps and wakes, so raise the TTL too.
- **Self-link (`hub.selfLink`, off by default):** chats the user starts are also linked to their own Hub, so an agent inside one can work across its projects (see "Work across the Hub from inside a chat").
- **Shared linked environments (`hub.sharedPeerLinks`, off by default):** another T3 environment, such as the user's own computer, is linked once to the Hub and every chat the user starts can reach it (see "Use the user's computer from inside a chat"). The Hub alone holds its token, in `<stateDir>/peer-tokens/`: never read, print or copy those files.
- **Strictly immutable golden snapshots (`base-t3`, `env-<project>`):** chats never mutate snapshots. Only `sentinel_bake` (or `sentinel_add_project` with `bake: true`) updates them inside a throwaway VM. Providers without snapshots (notably Celesto) install at boot instead.
- **Auto-cleanup ($0 idle):** settling or archiving a chat destroys or parks only that chat's sandbox according to policy, invalidates its per-VM tokens, and revokes its ephemeral Klav sandbox after `archiveGraceSecs` (default 20s).

## Choosing an Environment

- MCP tools accept an optional top-level `env` string with the environment id, for example `sentinel_status({ env: "instabox" })`.
- CLI commands accept `--env <id>` after the command, for example `bun run sentinel status --env instabox` or `bun run sentinel bake my-app --env boat`.
- Omit `env` / `--env` to use the default environment. Do not guess an environment id: call `sentinel_status` or read `environments:` in `sentinel.yaml` first.

## MCP Tools (preferred when the `t3-sentinel` MCP is attached)

Long operations (`sentinel_add_project` with `bake: true`, `sentinel_bake`, `sentinel_spawn`, `sentinel_wake`) return `{ jobId, status: "running" }` immediately so MCP clients never time out. Poll `sentinel_job` until `status` is `"completed"` or `"failed"`.

| Tool | Behavior |
|---|---|
| `sentinel_status` | Read-only. Lists the selected Hub environment (live per-chat sandboxes, thread counts, Klav agents, limits), any legacy slots, configured & dynamic projects, and golden snapshot freshness. Call first. Pass `env` for a non-default environment. |
| `sentinel_add_project` | Registers a GitHub repo (`owner/repo` or git URL) dynamically without editing `sentinel.yaml`, pushes it live into T3 Code Desktop & Mobile, and optionally bakes its immutable `env-<name>` snapshot in an async job. |
| `sentinel_bake` | Async job. Rebuilds an immutable golden snapshot (`"base"` or a project name) inside a throwaway VM when the selected provider supports snapshots. |
| `sentinel_job` | Read-only. Returns `{ status, result, error }` for a `jobId`. Pass the same `env` that created the job in a multi-environment deployment. |
| `sentinel_reset` | **Destructive.** Permanently deletes a sandbox VM and revokes its tokens/Klav sandbox. Pass `slot: "hub:<sandboxId>"` for one Hub VM, `slot: "hub"` for all Hub VMs in the selected environment, or a legacy slot name (`boat-1`). Confirm before deleting a VM with unpushed work. |
| `sentinel_spawn` | Async job (legacy fixed-slot mode). Spawns a fresh VM into a free fixed slot and optionally launches an initial `prompt`. |
| `sentinel_wake` / `sentinel_sleep` | Wake or pause a legacy fixed slot. |

## Standard Workflows

### 1. Inspect active sandboxes & projects
1. Call `sentinel_status` (or `sentinel_status({ env: "<id>" })` for a non-default environment).
2. Summarize active Hub sandboxes (`hub.sandboxes`: `sandboxId`, `project`, `phase`, `threadIds.length`, `klavAgent`), active/max capacity, provider, and project snapshot freshness.

### 2. Add a new GitHub repo automatically
1. Call `sentinel_add_project({ repo: "owner/repo", bake: true })` (optionally pass `env`, `size`, `klavProfiles`, or `klavGitProfile` for private HTTPS Git).
2. Poll `sentinel_job({ jobId, env: "<id>" })` until `status === "completed"`.
3. Confirm the target environment finished its bake. A registered project or a successful branch listing alone does not prove the clone succeeded. For a missing Git username check the project Git profile and issuer access. For early EOF check the full transfer through the proxy. Keep credentials out of the sandbox.
4. Confirm the repo is live in T3 Code Desktop & Mobile and its immutable `env-<name>` snapshot is ready when the provider supports snapshots.

### 3. Refresh an immutable golden snapshot
1. Call `sentinel_bake({ target: "<project>" })` (or `target: "base"` first when updating `t3` / base tooling), passing `env` when needed.
2. Poll `sentinel_job({ jobId, env: "<id>" })` until `status === "completed"` and report `{ snapshot, t3Version }`.
3. Existing active chats are unaffected; future chats spawn from the refreshed snapshot.

### 4. Sign a CLI in to Klav in every sandbox
Use this when a CLI (Northflank, Infisical or any other) asks for a login inside chats and `klav.mode` is `proxy`. Never paste a real token into a VM.
1. Install the CLI in `boat.baseBakeCmd` (set `boat.baseBakeHourUtc` to keep it updated).
2. Add it to `klav.cliBindings` in `sentinel.yaml`, e.g. `northflank: { preset: northflank }`, or a custom entry with `profile`, `env`, `initCmd` and `whenBin`. The Klav issuer must be allowed to grant that profile. Override or disable it per project in `projects.<name>.klav.cliBindings`.
3. Restart Sentinel, then bake `base` and each project. New chats, and existing ones on their next wake, get the binding. An existing chat's VM keeps the CLIs it was created with.
4. If the CLI still asks for a login, look for `CLI binding for Boat` warnings in the Sentinel log.

### Work across the Hub from inside a chat
Needs `hub.selfLink` in `sentinel.yaml`; it is off by default and changes what every chat can reach, so ask the user before turning it on.
1. Call `t3_environment_links`. The Hub is the entry labelled `<hub label> (all projects)` unless the config names it otherwise. Use its `environmentId`, not the top-level one: that is this VM, which knows only this chat.
2. Pass that `environmentId` to `t3_project_list`, `t3_thread_list` or `t3_thread_read`, or as `target.environmentId` with a `target.projectId` to `delegate_task`.
3. `capability_denied` on a launch means the link is `read-only`. No such entry means the setting is off, this chat was itself started by an agent, or the VM has not slept and woken since it was turned on.

### Use the user's computer from inside a chat
Needs `hub.sharedPeerLinks` in `sentinel.yaml`; it is off by default and gives every chat access to whatever is linked, so ask the user before turning it on.
1. Call `t3_environment_links`. Shared environments appear under their own name and `environmentId`.
2. Pass that `environmentId` to `t3_project_list`, `t3_thread_list` (with `allProjects: true` or a `projectId`), `t3_thread_read` or `t3_thread_send`, or as `target.environmentId` with a `target.projectId` to `delegate_task`, for example for a build that needs macOS.
3. `unreachable` means the computer is off or asleep: go on with other work and try later. `capability_denied` means the link's access does not allow it, or it is something no chat may do through a shared link (making links, moving a chat there).
4. Not listed: the user has not linked it, the setting is off, this chat was itself started by an agent, or the VM has not slept and woken since the setting was turned on. To link it, call `t3_environment_link`; the user's approval links it for every chat.
5. Unlinking is the user's to do, in T3 Code under linked environments. It ends the access of every chat. `t3_environment_unlink` in a chat only ends that chat's own access until its next wake.

### 5. CLI fallback (on the sentinel host — all commands talk to the running daemon)
```bash
bun run sentinel status
bun run sentinel pair hub
bun run sentinel boat-login     # prints Sign in with Boat OAuth 2 + PKCE link (when provider.type: boat-api)
bun run sentinel bake base
bun run sentinel bake <project>
bun run sentinel bake <target> --backend <backendId>   # provider pool: one backend, e.g. a new one or one that failed
bun run sentinel reset hub:<sandboxId>
bun run sentinel revoke hub

# Add `--env <environment-id>` after the command to target a non-default environment:
bun run sentinel status --env instabox
```

### 6. Sign in with Boat, Skills Sync & MCP Proxy
- **Sign in with Boat (`provider.type: boat-api`):** Dashboard login (`https://<controlHost>/`) uses **Better Auth + SQLite** (`<stateDir>/auth.sqlite`) with a single-owner lock. Clicking **Sign in with Boat** authenticates the dashboard session AND connects `BoatApiProvider` (OAuth 2 + PKCE, rotating refresh tokens, `sandbox.delete-own`) in 1 click. This is Boat-specific; InstaBox, Celesto, and sandbox-sdk providers use their own API keys.
- **Content-hashed skills (`boat.syncDirs`):** Skills baked into `base-t3` upload 0 bytes at chat boot when unchanged; local edits upload only the delta automatically.
- **Zero-trust MCP proxy (`mcpProxy`):** Remote Streamable HTTP MCPs (e.g. Composio Connect `https://connect.composio.dev/mcp`) are proxied through Sentinel with per-VM ephemeral tokens and auto-registered into Claude Code, Codex, and OpenCode.

### 7. Turn on Devin and Antigravity
Follow "Devin and Antigravity" in the repo's `README.md` and start the settings file from `t3-settings.example.json`. After changing `t3.settingsFile`, `t3.prepareAcpAgents` or `t3.installProviders`, bake `base` first and then every project (`sentinel_bake`) on snapshot-capable providers, or chats show the providers as "Not found". Provider sign-in needs a running chat VM. `bun run sentinel forget-session antigravity` deletes the stored Antigravity sign-in.

### 8. Deploy or reconfigure a user's Sentinel
Follow `docs/AGENT-DEPLOY.md` in this repo. Steps agents tend to miss:
- **Provider and environment choice:** confirm whether the user wants Boat, InstaBox, Celesto, their own Docker host, or an `@opencoredev/sandbox-sdk` adapter such as E2B. For multiple backends, use `environments:` and give each environment a distinct host and non-overlapping sandbox/snapshot namespace. To share the load of one environment between backends, use `provider.type: pool`; a new compute node is one more `backends:` entry. Never rename or remove a backend that still has chats, and never switch an environment with chats to or from a pool: read "Provider pool" in `README.md` first.
- **Docker (`provider.type: docker`):** chats are containers labelled `t3.sentinel=true` on the user's host. Never run `docker system prune` or `docker container prune` there without `--filter 'label!=t3.sentinel=true'`: a paused chat is a stopped container. Delete chats through Sentinel, not with `docker rm`. Size `sizeMap` and `maxSandboxes` so the host's other apps keep enough CPU and memory; disk is not limited per chat.
- **Git identity:** ask the user for the name and email to commit with (suggest their GitHub noreply address) and set `git: { userName, userEmail }` in `sentinel.yaml`. Without it, agents in every chat VM ask the user who they are. New chat VMs pick it up at boot; no re-bake is needed.
- **Switching from the Boat CLI to Sign in with Boat (`provider.type: boat-api`):** follow step 6 of the runbook. Wait for no boot, wake or bake in flight before each restart, run `scripts/boat-api-smoke.ts` right after signing in, and count the switch as done only after one real chat boot and one real wake. Keep the Boat CLI signed in until the VMs it created are gone, since the OAuth app cannot delete them.
- **Updates:** self-update is on by default and deploys `origin/main` within the hour, so merging to `main` is the deploy. Don't `git pull` on the host.

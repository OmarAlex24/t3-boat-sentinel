# Contributing to t3-sentinel

Contributions are welcome!

## Design principles
1. **Zero T3 Code forks & minimal protocol coupling:** Keep the proxy transparent for HTTP/WS traffic and avoid caching or re-implementing T3's internal RPC schema.
2. **Immutable golden snapshots:** Active chats, sleep cycles, and watchdogs must never overwrite named snapshots. Only explicit `bake` runs create or update snapshots.
3. **Fail-safe billing protection:** Always queue sandbox IDs for deletion before destructive operations so the reaper guarantees zero leaked VMs.
4. **Provider-agnostic core with environment isolation:** Keep Hub, lifecycle, proxy, and control-plane logic provider-neutral; put Boat, InstaBox, Celesto, and SDK behavior behind `SandboxProvider` (ask `sandboxTraits(provider, sandboxId)` what an existing sandbox supports, since a pool mixes backends), and never let one configured environment's state, snapshots, or reaper affect another.

## Running checks locally

```bash
bun install
bun run typecheck
bash -n scripts/provision-base.sh
bash -n scripts/install-lxc.sh
node --check scripts/watchdog.mjs
node --check scripts/devin-auth-xdg-open.mjs
bun test
```

Linked environments also have a test against real `t3` servers, which CI skips. With a `t3` on your PATH (or its path in `T3_LIVE_BIN`) it takes about 15 seconds, starts its own servers in temporary folders and needs no account:

```bash
T3_LIVE_TESTS=1 bun test src/hub-shared-peers.live.test.ts
```

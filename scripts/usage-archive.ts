import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createSentinelServer } from "../src/index.ts";
import { archiveConfig, archiveStores, syncArchive, type ArchiveSource } from "../src/usage-archive.ts";

const dir = join(homedir(), "Library/Application Support/T3 Sentinel History");
const sourcePath = join(dir, "source.json");
const [action, host, stateDir, ...environments] = process.argv.slice(2);
const cfg = archiveConfig(dir, 47361, process.env.T3_VERSION || "0.1.16");

if (action === "setup") {
  if (!host || !stateDir || !environments.length) throw new Error("Expected SSH host, state directory and environments (default first)");
  const source: ArchiveSource = { host, stateDir, environments };
  if (process.env.SENTINEL_CT) source.container = Number(process.env.SENTINEL_CT);
  const updated = await syncArchive(source, archiveStores(dir, environments));
  writeFileSync(sourcePath, JSON.stringify(source), { mode: 0o600 });
  console.log(`Saved ${updated} new or updated usage snapshots`);
} else if (action === "serve") {
  const source: ArchiveSource = JSON.parse(readFileSync(sourcePath, "utf8"));
  const stores = archiveStores(dir, source.environments);
  createSentinelServer(cfg, undefined, { usageArchive: stores });
  const sync = async () => {
    try {
      const updated = await syncArchive(source, stores);
      writeFileSync(join(dir, "last-sync.json"), JSON.stringify({
        at: new Date().toISOString(), updated,
        snapshots: Object.fromEntries(source.environments.map((id, i) => [id, stores[i].list().length])),
      }), { mode: 0o600 });
    } catch (err) {
      console.error(new Date().toISOString(), "Keeping existing usage archive.", err instanceof Error ? err.message : "Sync failed");
    } finally {
      setTimeout(sync, 5 * 60_000);
    }
  };
  await sync();
} else if (action === "pair") {
  const response = await fetch(`http://127.0.0.1:${cfg.listenPort}/api/pair`, {
    method: "POST",
    headers: { host: cfg.controlHost, authorization: `Bearer ${cfg.controlSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ slot: "hub" }),
  });
  if (!response.ok) throw new Error(`Local pairing failed (${response.status})`);
  const { url } = await response.json() as { url: string };
  const appLink = "t3code://pair?" + new URLSearchParams({ pairingUrl: url });
  const result = Bun.spawnSync(["/usr/bin/open", appLink], { stderr: "ignore" });
  if (result.exitCode !== 0) throw new Error("Unable to open the T3 Code pairing link. Check the desktop installation.");
  console.log(`Confirm the local Sentinel History connection to http://127.0.0.1:${cfg.listenPort} in T3 Code.`);
} else {
  throw new Error("Expected setup, serve or pair");
}

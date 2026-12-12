import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomToken } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { hasUsageRecords, UsageHarvestStore, type UsageHarvest } from "./hub-usage.ts";

export interface ArchiveSource {
  host: string;
  container?: number;
  stateDir: string;
  environments: string[]; // default environment first, as in Sentinel's state layout
}

export function archiveConfig(dir: string, port: number, version: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "archive.json");
  if (!existsSync(path)) {
    writeFileSync(path, JSON.stringify({
      domain: "localhost", controlHost: "localhost", controlSecret: randomToken(),
      listenHost: "127.0.0.1", listenPort: port, stateDir: join(dir, "server"),
      security: { dashboardAuth: { enabled: false } }, t3: { version },
      hub: { host: "127.0.0.1", label: "Sentinel History" },
    }), { mode: 0o600, flag: "wx" });
  }
  return loadConfig(path);
}

export function archiveStores(dir: string, environments: string[]) {
  if (!environments.length || new Set(environments).size !== environments.length ||
      environments.some(id => !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id))) {
    throw new Error("Expected distinct Sentinel environment names, default first");
  }
  return environments.map(id => new UsageHarvestStore(join(dir, "sources", id)));
}

// Keep a complete last-known copy even if an environment disappears or an older backup is restored.
export function importHarvest(store: UsageHarvestStore, item: UsageHarvest): boolean {
  if (item?.version !== 1 || typeof item.sandboxId !== "string" || !item.sandboxId || !Number.isFinite(Date.parse(item.harvestedAt))) {
    throw new Error("Invalid usage snapshot");
  }
  const previous = store.load(item.sandboxId);
  if (previous && Date.parse(previous.harvestedAt) >= Date.parse(item.harvestedAt)) return false;
  if (!hasUsageRecords(item)) return false;
  store.save(item);
  return true;
}

// Only read Sentinel's usage files. No remote state.json, provider credentials or thread cache.
// Pass data via stdin, never through the remote shell's command line.
export function exportScript(source: ArchiveSource, stores: UsageHarvestStore[]): string {
  const request = source.environments.map((id, index) => ({
    dir: join(source.stateDir, index === 0 ? "" : join("environments", id), "hub-usage"),
    rates: stores[index].loadRates()?.fetchedAtMs ?? 0,
    saved: Object.fromEntries(stores[index].list().map(h => [h.sandboxId, h.harvestedAt])),
  }));
  return `import json, pathlib
sources = json.loads(${JSON.stringify(JSON.stringify(request))})
for index, source in enumerate(sources):
    root = pathlib.Path(source["dir"])
    if not root.is_dir():
        continue
    rates = root / "rates" / "usage-model-rates.json"
    if rates.is_file() and not rates.is_symlink():
        data = json.loads(rates.read_bytes())
        if data["fetchedAtMs"] > source["rates"]:
            print(json.dumps([index, "rates", data]))
    for path in root.glob("*.json"):
        if path.is_symlink() or not path.is_file():
            continue
        item = json.loads(path.read_bytes())
        if source["saved"].get(item["sandboxId"]) == item["harvestedAt"]:
            continue
        if not (item.get("summary") or {}).get("buckets") and not any(f["records"] for f in (item.get("scan") or {}).get("files", [])):
            continue
        print(json.dumps([index, "usage", item], separators=(",", ":")))
`;
}

export async function syncArchive(source: ArchiveSource, stores: UsageHarvestStore[]) {
  if (!source.stateDir.startsWith("/")) throw new Error("Expected an absolute remote state directory");
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(source.host) ||
      (source.container !== undefined && (!Number.isSafeInteger(source.container) || source.container < 1))) {
    throw new Error("Invalid SSH destination");
  }
  const child = Bun.spawn([
    "ssh", "-T", "-C", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
    source.host, ...(source.container ? ["pct", "exec", String(source.container), "--"] : []), "python3", "-",
  ], { stdin: new Blob([exportScript(source, stores)]), stdout: "pipe", stderr: "inherit", timeout: 120_000 });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`Usage sync failed (SSH exit ${code})`);
  let updated = 0;
  for (const line of output.trim().split("\n")) {
    if (!line) continue;
    const [index, kind, data] = JSON.parse(line);
    if (kind === "rates") stores[index].saveRates(data);
    else if (kind === "usage" && importHarvest(stores[index], data)) updated++;
  }
  return updated;
}

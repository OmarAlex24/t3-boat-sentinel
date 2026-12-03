#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const realXdgOpen = process.env.T3_SENTINEL_REAL_XDG_OPEN || "/usr/bin/xdg-open";

function passthrough() {
  const result = spawnSync(realXdgOpen, process.argv.slice(2), { stdio: "inherit" });
  if (result.error) process.exit(1);
  process.exit(result.status ?? 1);
}

function single(values) {
  return values.length === 1 && values[0] ? values[0] : null;
}

function parseDevinAuthUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 16384) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "app.devin.ai" ||
    url.pathname !== "/auth/cli/continue" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  const redirectUri = single(url.searchParams.getAll("redirect_uri"));
  const state = single(url.searchParams.getAll("state"));
  const challenge = single(url.searchParams.getAll("code_challenge"));
  const marker = single(url.searchParams.getAll("cli_pkce_marker"));
  if (!redirectUri || !state || !challenge || !marker || url.searchParams.get("code_challenge_method") !== "S256") {
    return null;
  }
  let redirect;
  try {
    redirect = new URL(redirectUri);
  } catch {
    return null;
  }
  if (
    redirect.protocol !== "http:" ||
    (redirect.hostname !== "127.0.0.1" && redirect.hostname !== "localhost") ||
    redirect.username !== "" ||
    redirect.password !== "" ||
    redirect.hash !== "" ||
    !redirect.pathname.startsWith("/")
  ) {
    return null;
  }
  return { url: raw, redirectUri, state };
}

function writeFallback(report) {
  const dir = path.join(os.homedir(), ".t3-sentinel");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, "devin-auth-url.json");
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
}

function postWatchdog(callbackUrl, token, body) {
  return new Promise((resolve) => {
    let endpoint;
    try {
      endpoint = new URL(callbackUrl);
    } catch {
      resolve(false);
      return;
    }
    if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
      resolve(false);
      return;
    }
    const transport = endpoint.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        protocol: endpoint.protocol,
        hostname: endpoint.hostname,
        port: endpoint.port,
        path: `${endpoint.pathname}${endpoint.search}`,
        method: "POST",
        timeout: 2500,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
    req.end(body);
  });
}

const args = process.argv.slice(2);
const parsed = args.length === 1 ? parseDevinAuthUrl(args[0]) : null;
if (!parsed) passthrough();

const sentinelDir = path.join(os.homedir(), ".t3-sentinel");
let watchdog = null;
try {
  watchdog = JSON.parse(fs.readFileSync(path.join(sentinelDir, "watchdog.json"), "utf8"));
} catch {}

const report = {
  kind: "devin-cli-auth",
  url: parsed.url,
  redirectUri: parsed.redirectUri,
  reportedAt: new Date().toISOString(),
};
try {
  writeFallback(report);
} catch {}

if (watchdog && typeof watchdog.callbackUrl === "string" && typeof watchdog.watchdogSecret === "string") {
  const body = JSON.stringify({
    slot: watchdog.slot,
    sandboxId: watchdog.sandboxId,
    event: "provider-auth-url",
    detail: { kind: "devin-cli-auth", url: parsed.url },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await postWatchdog(watchdog.callbackUrl, watchdog.watchdogSecret, body)) break;
  }
}

process.exit(0);

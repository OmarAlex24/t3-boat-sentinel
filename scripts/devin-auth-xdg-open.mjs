#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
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
    url.port !== "" ||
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
  return { url: url.href, redirectUri, state };
}

async function postWatchdog(callbackUrl, token, body) {
  try {
    const res = await fetch(callbackUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(2500),
    });
    await res.arrayBuffer().catch(() => {});
    return res.ok;
  } catch {
    return false;
  }
}

const args = process.argv.slice(2);
const parsed = args.length === 1 ? parseDevinAuthUrl(args[0]) : null;
if (!parsed) passthrough();

let watchdog = null;
try {
  watchdog = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".t3-sentinel", "watchdog.json"), "utf8"));
} catch {}

let reported = false;
if (watchdog && typeof watchdog.callbackUrl === "string" && typeof watchdog.watchdogSecret === "string") {
  const body = JSON.stringify({
    slot: watchdog.slot,
    sandboxId: watchdog.sandboxId,
    event: "provider-auth-url",
    detail: { kind: "devin-cli-auth", url: parsed.url },
  });
  for (let attempt = 0; attempt < 2 && !reported; attempt++) {
    reported = await postWatchdog(watchdog.callbackUrl, watchdog.watchdogSecret, body);
  }
}

// A URL sentinel could not record must still behave like an ordinary xdg-open invocation.
if (!reported) passthrough();
process.exit(0);

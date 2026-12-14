import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { createSentinelServer } from "./index.ts";
import { multiConfig } from "./testing/multi-env-config.ts";
import type { HubSandboxRecord } from "./state.ts";

/**
 * Drives the real dashboard HTML + inline script in a DOM (happy-dom) with `fetch` routed either to a
 * scripted backend (exact request assertions, races) or to a real multi-environment Sentinel server.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-dashboard-ui-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

interface Call {
  method: string;
  path: string;
  search: string;
  body: Record<string, unknown> | null;
}
type Reply = { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;
type Handler = (call: Call) => Reply;

async function renderedHtml(cfg = multiConfig(tempDir())): Promise<string> {
  const handle = createSentinelServer(cfg, undefined, { startBackgroundLoops: false });
  cleanups.push(() => handle.stop());
  const res = await fetch(`http://127.0.0.1:${handle.server.port}/`, { headers: { host: cfg.controlHost } });
  expect(res.status).toBe(200);
  return res.text();
}

async function mountDashboard(html: string, pageUrl: string, handler: Handler, beforeScript?: (window: Window) => void) {
  const window = new Window({
    url: pageUrl,
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      navigation: { disableMainFrameNavigation: true },
    },
  } as ConstructorParameters<typeof Window>[0]);
  cleanups.push(() => window.happyDOM.close());
  const calls: Call[] = [];
  const w = window as unknown as Record<string, unknown>;
  w.fetch = async (input: string, init?: { method?: string; body?: string }) => {
    const url = new URL(input, pageUrl);
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      search: url.search,
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    };
    calls.push(call);
    if (url.pathname === "/api/dashboard-auth") {
      return new Response(JSON.stringify({ enabled: false, boatOAuthEnabled: false, hasOwner: false, user: null }));
    }
    const reply = await handler(call);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  w.confirm = () => true;
  window.localStorage.setItem("t3_sentinel_token", "ctrl-secret");
  beforeScript?.(window);
  const lastScriptEnd = html.lastIndexOf("</script>");
  window.document.write(`${html.slice(0, lastScriptEnd)}window.__dashboard = { load, addRepo };\n${html.slice(lastScriptEnd)}`);
  const doc = window.document;
  const $ = (sel: string) => doc.querySelector(sel) as unknown as HTMLElement | null;
  const tab = (id: string) => $(`[data-env-id="${id}"]`);
  const activeTab = () => $('.env-tab[aria-selected="true"]')?.getAttribute("data-env-id") ?? null;
  const statusCalls = () => calls.filter((c) => c.path === "/api/status");
  // happy-dom scopes each classic script, so page functions aren't window globals as in a browser:
  // the harness appends a test-only hook to the dashboard script to reach load()/addRepo().
  const page = () =>
    (window as unknown as { __dashboard: { load: (opts?: { isPoll?: boolean }) => Promise<void>; addRepo: () => Promise<void> } }).__dashboard;
  return { window, doc, calls, $, tab, activeTab, statusCalls, page };
}

const ENVS = [
  { id: "boat", label: "Boat", host: "boat.example.com", provider: "boat-api", isDefault: true, running: 2, active: 2, parked: 0, maxSandboxes: 6, t3Version: "0.1.16" },
  { id: "instabox", label: "InstaBox", host: "ibx.example.com", provider: "instabox", isDefault: false, running: 1, active: 1, parked: 3, maxSandboxes: 4, t3Version: "0.1.16" },
];

function statusFor(envId: string, environments = ENVS) {
  const env = environments.find((e) => e.id === envId)!;
  return {
    activeEnvironmentId: env.id,
    environments,
    provider: { name: env.provider, capabilities: [] },
    t3: { version: "0.1.16", channel: "stable" },
    defaultSize: "default",
    selfUpdate: { updateAvailable: true, currentCommit: "aaa", latestCommit: "bbb", commitsBehind: 1, autoApply: false },
    boatOAuth: { configured: true, connected: true, account: { email: "me@x.dev" }, orgs: [{ id: "org-1", name: "Org One" }], scopes: [] },
    baseSnapshot: { name: `base-${env.id}`, lastBakeAt: null, t3Version: null },
    hub: {
      url: `https://${env.host}`,
      label: `${env.label} Hub`,
      maxSandboxes: env.maxSandboxes,
      activeCount: env.active,
      parkedCount: env.parked,
      pairedClients: [],
      sandboxes: [{ sandboxId: `${env.id}-sb-1`, project: `${env.id}-proj`, phase: "running", threadIds: [], createdAt: null }],
    },
    projects: [
      { name: `${env.id}-app`, repo: `acme/${env.id}-app`, snapshot: `env-${env.id}-app`, size: "default", dynamic: true, lastBakeAt: null },
      { name: `x"><img src=x onerror="window.__xss=1">`, repo: null, snapshot: "s", size: "default", dynamic: true, lastBakeAt: null },
    ],
    slots: [],
    pendingDeletes: 0,
  };
}

function envOf(call: Call): string | null {
  return new URLSearchParams(call.search).get("env");
}

/** Scripted backend: status per env (400 for unknown env, like the real control plane) + canned action replies. */
function scriptedBackend(environments = ENVS, overrides: Partial<Record<string, Handler>> = {}): Handler {
  return (call) => {
    const override = overrides[call.path];
    if (override) return override(call);
    if (call.path === "/api/status") {
      const id = envOf(call) ?? environments.find((e) => e.isDefault)!.id;
      if (!environments.some((e) => e.id === id)) return { status: 400, body: { error: `Unknown environment: ${id}` } };
      return { body: statusFor(id, environments) };
    }
    if (call.path === "/api/pair") {
      const env = environments.find((e) => e.id === ((call.body?.env as string) ?? "boat"))!;
      return { body: { ok: true, slot: "hub", url: `https://${env.host}/pair#token=code-${env.id}`, code: "c", expiresAt: new Date().toISOString() } };
    }
    if (call.path === "/api/bake") return { body: { ok: true, jobId: "job-1" } };
    if (call.path === "/api/jobs/job-1") return { body: { status: "completed", result: { snapshot: "snap", t3Version: "t3" } } };
    if (call.path === "/api/projects") return { body: { ok: true, name: "new-app" } };
    if (call.path === "/api/boat/oauth/start") return { status: 400, body: { error: "oauth start stubbed" } };
    if (call.path === "/api/self-update/apply") return { body: { ok: true, updated: false } };
    return { body: { ok: true } };
  };
}

describe("dashboard environment switcher (DOM)", () => {
  test("GET / serves the switcher markup and environment-aware script", async () => {
    const html = await renderedHtml();
    expect(html).toContain('id="envSwitcher"');
    expect(html).toContain('id="envScoped"');
    expect(html).toContain("function selectEnv(");
    expect(html).toContain("history.replaceState");
    // Self-update banner sits above the switcher; env-scoped cards follow it.
    expect(html.indexOf('id="selfUpdate"')).toBeLessThan(html.indexOf('id="envSwitcher"'));
    expect(html.indexOf('id="envSwitcher"')).toBeLessThan(html.indexOf('id="boatOAuth"'));
    expect(html.indexOf('id="boatOAuth"')).toBeLessThan(html.indexOf('id="projects"'));
    // No user-controlled values are concatenated into inline handlers anymore.
    expect(html).not.toMatch(/onclick="(bake|removeProject|act|pair)\(/);
  });

  test("displays partial usage and scopes the Git profile to the selected environment", async () => {
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/", scriptedBackend(ENVS, {
      "/api/status": call => {
        const status = statusFor(envOf(call) ?? "boat");
        Object.assign(status.hub.sandboxes[0], { usage: { source: "turns", devin: true } });
        return { body: { ...status, gitProxy: { defaultProfile: "org" } } };
      },
    }));
    await until(() => ui.activeTab() === "boat");
    expect(ui.$("#hub")!.textContent).toContain("Saved turns");
    expect(ui.$("#hub")!.textContent).toContain("Devin");
    const input = ui.$("#repoGitProfile") as unknown as HTMLInputElement;
    input.value = "first";
    ui.tab("instabox")!.click();
    await until(() => ui.$("#hub")!.textContent!.includes("InstaBox Hub"));
    expect(input.value).toBe("");
    input.value = "github-git";
    (ui.$("#repoInput") as unknown as HTMLInputElement).value = "acme/app";
    await ui.page().addRepo();
    expect(ui.calls.find(c => c.path === "/api/projects")?.body).toMatchObject({ env: "instabox", klavGitProfile: "github-git" });
  });

  test("labels daily-only usage and shows expired VM coverage only when present", async () => {
    const expired: Record<string, unknown> = {
      boat: { total: 5, missing: 1, partial: 2 },
      instabox: { total: 0, missing: 0, partial: 0 },
    };
    let offline = false;
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/", scriptedBackend(ENVS, {
      "/api/status": call => {
        if (offline) return { status: 503, body: { error: "offline" } };
        const env = envOf(call) ?? "boat";
        const status = statusFor(env);
        Object.assign(status.hub.sandboxes[0], { usage: { source: env === "boat" ? "daily" : "mixed", captureFailed: true } });
        return { body: { ...status, hub: { ...status.hub, expiredUsage: expired[env] } } };
      },
    }));
    await until(() => ui.$("#hub")!.textContent!.includes("Boat Hub"));
    const hubText = () => ui.$("#hub")!.textContent!.replace(/\s+/g, " ");
    expect(hubText()).toContain("Usage · Daily totals only · no hourly detail · Last scan failed · check usage-backfill");
    expect(hubText()).toContain("Expired VMs with retained chats: 5 · 1 missing usage · 2 partial only");

    ui.tab("instabox")!.click();
    await until(() => hubText().includes("InstaBox Hub"));
    expect(hubText()).not.toContain("Expired VMs");
    expect(hubText()).toContain("Some usage lacks hourly detail");

    delete expired.instabox;
    await ui.page().load();
    expect(hubText()).toContain("InstaBox Hub");
    expect(hubText()).not.toContain("Expired VMs");

    expired.boat = { total: 3, missing: 0, partial: 0 };
    ui.tab("boat")!.click();
    await until(() => hubText().includes("Boat Hub"));
    expect(hubText()).toContain("Expired VMs with retained chats: 3 · all have saved scans");

    // Offline: the last good render stays; recovery repaints with fresh counts.
    offline = true;
    await ui.page().load();
    expect(hubText()).toContain("Expired VMs with retained chats: 3");
    offline = false;
    expired.boat = { total: 4, missing: "<b>2</b>", partial: 1 };
    await ui.page().load();
    expect(hubText()).toContain("Expired VMs with retained chats: 4 · 1 partial only");
    expect(ui.$("#hub b")).toBeNull();
  });

  test("single environment keeps the switcher hidden and sends no env on actions", async () => {
    const single = [{ ...ENVS[0], id: "default", label: "Default" }];
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/", scriptedBackend(single));
    await until(() => ui.$("#projects .subcard") !== null);
    const switcher = ui.$("#envSwitcher")!;
    expect(switcher.style.display).toBe("none");
    expect(switcher.innerHTML).toBe("");
    expect(ui.$("#repoEnvBadge")!.style.display).toBe("none");
    expect(ui.$("#repoBakeText")!.innerHTML).toContain("env-&lt;repo&gt;");

    ui.$('[data-action="bake"][data-target="base"]')!.click();
    await until(() => ui.calls.some((c) => c.path === "/api/jobs/job-1"));
    expect(ui.calls.find((c) => c.path === "/api/bake")!.body).toEqual({ target: "base", async: true });
    expect(ui.window.location.search).toBe("");

    // B1: later polls and post-action refreshes never append ?env=default either.
    await ui.page().load({ isPoll: true });
    await ui.page().load();
    await until(() => ui.statusCalls().length >= 4);
    expect(ui.statusCalls().map((c) => c.search)).toEqual(ui.statusCalls().map(() => ""));
    ui.$('[data-action="reset"][data-slot="hub"]')!.click();
    await until(() => ui.calls.some((c) => c.path === "/api/reset"));
    expect(ui.calls.find((c) => c.path === "/api/reset")!.body).toEqual({ slot: "hub" });
    const removeBtn = ui.$('[data-action="remove-project"]')!;
    removeBtn.click();
    await until(() => ui.calls.some((c) => c.method === "DELETE"));
    expect(ui.calls.find((c) => c.method === "DELETE")!.search).toBe("");
  });

  test("clicking InstaBox syncs ?env=, loads its status, and every scoped action forwards env=instabox", async () => {
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/", scriptedBackend());
    await until(() => ui.activeTab() === "boat");
    expect(ui.$("#envSwitcher")!.style.display).toBe("block");
    expect(ui.statusCalls()[0].search).toBe("");
    const ibxTab = ui.tab("instabox")!;
    expect(ibxTab.textContent).toContain("InstaBox");
    expect(ibxTab.textContent).toContain("instabox");
    expect(ibxTab.textContent).toContain("1 / 4 VMs");
    expect(ibxTab.textContent).toContain("3 parked");
    expect(ui.tab("boat")!.textContent).not.toContain("parked");

    ibxTab.click();
    expect(ui.activeTab()).toBe("instabox"); // highlighted before the fetch resolves
    expect(ui.window.location.search).toBe("?env=instabox");
    await until(() => (ui.$("#hub")!.textContent ?? "").includes("InstaBox Hub"));
    expect(envOf(ui.statusCalls().at(-1)!)).toBe("instabox");
    expect(ui.$("#projects")!.textContent).toContain("instabox-app");
    expect(ui.$("#hub")!.textContent).toContain("instabox-sb-1");
    expect(ui.$("#hub .badge.provisioning")!.textContent).toBe("instabox");
    expect(ui.$("#hub .badge.running")!.textContent).toBe("1 / 4 VMs");
    expect(ui.$("#repoEnvBadge")!.textContent).toBe("into InstaBox");
    expect(ui.$("#repoBakeText")!.textContent).toBe("Immediately bake immutable golden snapshot");
    // XSS: hostile project names render as text and round-trip through data-* only.
    expect(ui.doc.querySelector("#projects img")).toBeNull();
    expect((ui.window as unknown as { __xss?: number }).__xss).toBeUndefined();

    const click = (sel: string) => ui.$(sel)!.click();
    const last = (path: string, method = "POST") => ui.calls.filter((c) => c.path === path && c.method === method).at(-1);

    click('[data-action="pair"][data-slot="hub"]');
    await until(() => ui.$("#pairUrl") !== null);
    expect(last("/api/pair")!.body).toEqual({ slot: "hub", env: "instabox" });
    expect((ui.$("#pairUrl") as unknown as HTMLInputElement).value).toBe("https://ibx.example.com/pair#token=code-instabox");
    expect(ui.$("#pairBanner .badge")!.textContent).toBe("InstaBox · ibx.example.com");

    click('[data-action="bake"][data-target="base"]');
    await until(() => ui.calls.some((c) => c.path === "/api/jobs/job-1"));
    expect(last("/api/bake")!.body).toEqual({ target: "base", async: true, env: "instabox" });
    expect(last("/api/jobs/job-1", "GET")!.search).toBe("");

    click('[data-action="reset"][data-slot="hub:instabox-sb-1"]');
    await until(() => last("/api/reset") !== undefined);
    expect(last("/api/reset")!.body).toEqual({ slot: "hub:instabox-sb-1", env: "instabox" });

    const hostile = `x"><img src=x onerror="window.__xss=1">`;
    const removeBtn = Array.from(ui.doc.querySelectorAll('[data-action="remove-project"]')).find((b) => b.getAttribute("data-name") === hostile);
    (removeBtn as unknown as HTMLElement).click();
    await until(() => ui.calls.some((c) => c.method === "DELETE"));
    const del = ui.calls.find((c) => c.method === "DELETE")!;
    expect(decodeURIComponent(del.path)).toBe(`/api/projects/${hostile}`);
    expect(envOf(del)).toBe("instabox");

    (ui.$("#repoInput") as unknown as HTMLInputElement).value = "acme/widgets";
    void ui.page().addRepo();
    await until(() => last("/api/projects") !== undefined);
    expect(last("/api/projects")!.body).toEqual({ repo: "acme/widgets", bake: true, env: "instabox" });

    const org = ui.$('select[data-action="set-org"]') as unknown as HTMLSelectElement;
    org.value = "org-1";
    org.dispatchEvent(new ui.window.Event("change", { bubbles: true }) as unknown as Event);
    await until(() => last("/api/boat/oauth/org") !== undefined);
    expect(last("/api/boat/oauth/org")!.body).toEqual({ org: "org-1", env: "instabox" });

    click('[data-action="oauth-disconnect"]');
    await until(() => last("/api/boat/oauth/disconnect") !== undefined);
    expect(last("/api/boat/oauth/disconnect")!.body).toEqual({ env: "instabox" });

    click('[data-action="oauth-start"]');
    await until(() => last("/api/boat/oauth/start") !== undefined);
    expect(last("/api/boat/oauth/start")!.body).toEqual({ env: "instabox" });

    click('[data-action="self-update"]');
    await until(() => last("/api/self-update/apply") !== undefined);
    expect(last("/api/self-update/apply")!.body).toEqual({ force: false });
    expect(last("/api/self-update/apply")!.search).toBe("");
  });

  test("honors an initial ?env= and a stale slow load never clobbers the freshly selected environment", async () => {
    let releaseBoat!: () => void;
    let gateBoat = false;
    const backend = scriptedBackend(ENVS, {
      "/api/status": (call) => {
        const id = envOf(call) ?? "boat";
        if (id === "boat" && gateBoat) {
          return new Promise((resolve) => {
            releaseBoat = () => resolve({ body: statusFor("boat") });
          });
        }
        return { body: statusFor(id) };
      },
    });
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/?env=boat", backend);
    await until(() => ui.activeTab() === "boat");
    expect(envOf(ui.statusCalls()[0])).toBe("boat");

    gateBoat = true;
    void ui.page().load(); // e.g. the 8s poll, still targeting boat
    await until(() => typeof releaseBoat === "function");
    ui.tab("instabox")!.click();
    await until(() => (ui.$("#hub")!.textContent ?? "").includes("InstaBox Hub"));
    releaseBoat();
    await Bun.sleep(50);
    expect(ui.activeTab()).toBe("instabox");
    expect(ui.$("#hub")!.textContent).toContain("InstaBox Hub");
    expect(ui.$("#projects")!.textContent).not.toContain("boat-app");
    expect(ui.window.location.search).toBe("?env=instabox");
  });

  test("an unknown ?env= falls back to the default environment once and clears the bad param", async () => {
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/?env=bogus&x=1", scriptedBackend());
    await until(() => ui.activeTab() === "boat");
    expect(ui.statusCalls().map((c) => envOf(c))).toEqual(["bogus", null]);
    expect(ui.window.location.search).toBe("?x=1");
    expect(ui.$("#toast")!.textContent).toContain('"bogus" is not configured');
    expect(ui.$("#hub")!.textContent).toContain("Boat Hub");
  });
});

describe("dashboard multi-environment review regressions (DOM)", () => {
  test("B5: a pre-load ?env=instabox action forwards env before /api/status returns", async () => {
    let releaseStatus!: () => void;
    const backend = scriptedBackend(ENVS, {
      "/api/status": (call) =>
        new Promise((resolve) => {
          releaseStatus = () => resolve({ body: statusFor(envOf(call) ?? "boat") });
        }),
    });
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/?env=instabox", backend);
    await until(() => ui.statusCalls().length === 1);
    expect(envOf(ui.statusCalls()[0])).toBe("instabox");
    (ui.$("#repoInput") as unknown as HTMLInputElement).value = "acme/early";
    void ui.page().addRepo();
    await until(() => ui.calls.some((c) => c.path === "/api/projects"));
    expect(ui.calls.find((c) => c.path === "/api/projects")!.body).toEqual({ repo: "acme/early", bake: true, env: "instabox" });
    releaseStatus();
  });

  test("B2: an in-flight pair() is dropped when the user switches environment", async () => {
    let releasePair!: () => void;
    const clipboardWrites: string[] = [];
    const backend = scriptedBackend(ENVS, {
      "/api/pair": () =>
        new Promise((resolve) => {
          releasePair = () =>
            resolve({ body: { ok: true, slot: "hub", url: "https://ibx.example.com/pair#token=old", code: "c", expiresAt: new Date().toISOString() } });
        }),
    });
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/?env=instabox", backend, (w) => {
      Object.defineProperty(w.navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text: string) => void clipboardWrites.push(text) },
      });
    });
    await until(() => (ui.$("#hub")!.textContent ?? "").includes("InstaBox Hub"));
    ui.$('[data-action="pair"][data-slot="hub"]')!.click();
    await until(() => typeof releasePair === "function");
    ui.tab("boat")!.click();
    await until(() => (ui.$("#hub")!.textContent ?? "").includes("Boat Hub"));
    const toastBefore = ui.$("#toast")!.textContent;
    releasePair();
    await Bun.sleep(50);
    expect(ui.$("#pairBanner")!.innerHTML).toBe("");
    expect(ui.$("#pairUrl")).toBeNull();
    expect(clipboardWrites).toEqual([]);
    expect(ui.$("#toast")!.textContent).toBe(toastBefore);
    expect(ui.$("#toast")!.textContent).not.toContain("Pairing link");
  });

  test("S1: a throwing sessionStorage never blocks the Boat OAuth redirect", async () => {
    const backend = scriptedBackend(ENVS, {
      "/api/boat/oauth/start": () => ({ body: { url: "https://boat.example.com/oauth/authorize?x=1" } }),
    });
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/?env=instabox&boat_oauth=connected", backend, (w) => {
      Object.defineProperty(w, "sessionStorage", {
        configurable: true,
        get() {
          throw new Error("SecurityError: storage disabled");
        },
      });
    });
    await until(() => ui.activeTab() === "instabox");
    const assigned: string[] = [];
    const location = ui.window.location as unknown as { href: string };
    Object.defineProperty(location, "href", {
      configurable: true,
      get: () => "http://ctrl.example.com/?env=instabox",
      set: (v: string) => void assigned.push(v),
    });
    ui.$('[data-action="oauth-start"]')!.click();
    await until(() => assigned.length > 0);
    expect(assigned).toEqual(["https://boat.example.com/oauth/authorize?x=1"]);
    expect(ui.calls.find((c) => c.path === "/api/boat/oauth/start")!.body).toEqual({ env: "instabox" });
    expect(ui.$("#toast")!.textContent).not.toContain("Error");
  });

  test("S2: switcher keeps focus across polls and clicks, with roving tabindex and arrow keys", async () => {
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/", scriptedBackend());
    await until(() => ui.activeTab() === "boat");
    const boatTab = ui.tab("boat")!;
    const ibxTab = ui.tab("instabox")!;
    const tablist = ui.$('#envSwitcher [role="tablist"]')!;
    expect(boatTab.getAttribute("aria-controls")).toBe("envScoped");
    expect(ui.$("#envScoped")!.getAttribute("role")).toBe("tabpanel");
    expect(ui.$("#envScoped")!.getAttribute("aria-labelledby")).toBe(boatTab.id);
    expect([boatTab.tabIndex, ibxTab.tabIndex]).toEqual([0, -1]);

    boatTab.focus();
    const polls = ui.statusCalls().length;
    await ui.page().load({ isPoll: true });
    expect(ui.statusCalls().length).toBe(polls + 1);
    expect(ui.tab("boat")).toBe(boatTab);
    expect(ui.$('#envSwitcher [role="tablist"]')).toBe(tablist);
    expect(ui.doc.activeElement as unknown).toBe(boatTab);

    ibxTab.focus();
    ibxTab.click();
    await until(() => (ui.$("#hub")!.textContent ?? "").includes("InstaBox Hub"));
    expect(ui.tab("instabox")).toBe(ibxTab);
    expect(ui.doc.activeElement as unknown).toBe(ibxTab);
    expect([boatTab.tabIndex, ibxTab.tabIndex]).toEqual([-1, 0]);
    expect(ui.$("#envScoped")!.getAttribute("aria-labelledby")).toBe(ibxTab.id);

    const key = (k: string) =>
      (ui.doc.activeElement as unknown as HTMLElement).dispatchEvent(
        new ui.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }) as unknown as Event,
      );
    key("ArrowLeft");
    expect(ui.activeTab()).toBe("boat");
    expect(ui.doc.activeElement as unknown).toBe(boatTab);
    key("ArrowLeft"); // wraps
    expect(ui.activeTab()).toBe("instabox");
    expect(ui.doc.activeElement as unknown).toBe(ibxTab);
    key("Home");
    expect(ui.activeTab()).toBe("boat");
    key("End");
    expect(ui.activeTab()).toBe("instabox");
    key("ArrowRight"); // wraps
    expect(ui.activeTab()).toBe("boat");
    expect(ui.doc.activeElement as unknown).toBe(boatTab);
    await until(() => (ui.$("#hub")!.textContent ?? "").includes("Boat Hub"));
    expect(ui.tab("boat")).toBe(boatTab);
  });

  test("S3: background polls skip while a slow status load is in flight instead of discarding it", async () => {
    const pending: Array<() => void> = [];
    let slow = false;
    const backend = scriptedBackend(ENVS, {
      "/api/status": (call) => {
        const body = statusFor(envOf(call) ?? "boat");
        if (!slow) return { body };
        body.hub.label = "Boat Hub (slow)";
        return new Promise((resolve) => pending.push(() => resolve({ body })));
      },
    });
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/", backend);
    await until(() => ui.activeTab() === "boat");
    slow = true;
    const before = ui.statusCalls().length;
    void ui.page().load({ isPoll: true });
    await until(() => pending.length === 1);
    for (let i = 0; i < 3; i++) void ui.page().load({ isPoll: true }); // 8s ticks while the slow response is pending
    await Bun.sleep(30);
    expect(ui.statusCalls().length).toBe(before + 1);
    pending[0]();
    await until(() => (ui.$("#hub")!.textContent ?? "").includes("Boat Hub (slow)"));

    // A user-initiated switch still supersedes a pending poll immediately.
    void ui.page().load({ isPoll: true });
    await until(() => pending.length === 2);
    slow = false;
    ui.tab("instabox")!.click();
    await until(() => (ui.$("#hub")!.textContent ?? "").includes("InstaBox Hub"));
    pending[1]();
    await Bun.sleep(30);
    expect(ui.$("#hub")!.textContent).toContain("InstaBox Hub");
    expect(ui.activeTab()).toBe("instabox");
  });

  test("S4: an environment that disappears later still falls back to the default, every time", async () => {
    const THREE = [...ENVS, { ...ENVS[1], id: "spare", label: "Spare", isDefault: false }];
    let live = THREE;
    const backend: Handler = (call) => scriptedBackend(live)(call);
    const ui = await mountDashboard(await renderedHtml(), "http://ctrl.example.com/", backend);
    await until(() => ui.activeTab() === "boat");

    for (let round = 0; round < 2; round++) {
      live = THREE;
      await ui.page().load();
      ui.tab("instabox")!.click();
      await until(() => (ui.$("#hub")!.textContent ?? "").includes("InstaBox Hub"));
      live = THREE.filter((e) => e.id !== "instabox");
      const before = ui.statusCalls().length;
      await ui.page().load({ isPoll: true });
      await until(() => ui.activeTab() === "boat");
      expect(ui.statusCalls().slice(before).map(envOf)).toEqual(["instabox", null]);
      expect(ui.$("#toast")!.textContent).toContain('"instabox" is not configured');
      expect(ui.window.location.search).toBe("");
      expect(ui.tab("instabox")).toBeNull();
    }
  });
});

function hubSandbox(sandboxId: string, phase: HubSandboxRecord["phase"], parkedAt: string | null = null): HubSandboxRecord {
  const now = new Date().toISOString();
  return {
    sandboxId,
    project: "ibx-app",
    hubProjectId: "p",
    vmProjectId: "p",
    snapshot: "s",
    size: "default",
    upstreamUrl: "http://127.0.0.1:1",
    upstreamToken: "t",
    watchdogSecret: "w",
    llmToken: null,
    klavAgentName: null,
    threadIds: [],
    worktreePaths: [],
    phase,
    createdAt: now,
    lastActiveAt: now,
    lastHeartbeatAt: null,
    sleepingSince: phase === "sleeping" ? now : null,
    parkedAt,
  } as HubSandboxRecord;
}

describe("dashboard environment switcher against a real multi-environment Sentinel", () => {
  test("switching to InstaBox loads its own projects and pairs against the InstaBox hub host", async () => {
    const cfg = multiConfig(tempDir());
    const handle = createSentinelServer(cfg, undefined, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    handle.environments.get("boat")!.state.addDynamicProject("boat-only", { snapshot: "env-boat-only", workdir: "/home/user/boat-only" });
    handle.environments.get("instabox")!.state.addDynamicProject("ibx-only", { snapshot: "env-ibx-only", workdir: "/home/user/ibx-only" });
    const base = `http://127.0.0.1:${handle.server.port}`;
    const html = await (await fetch(`${base}/`, { headers: { host: cfg.controlHost } })).text();

    const ui = await mountDashboard(html, `http://${cfg.controlHost}/`, async (call) => {
      const res = await fetch(`${base}${call.path}${call.search}`, {
        method: call.method,
        headers: { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" },
        body: call.body ? JSON.stringify(call.body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    });
    await until(() => ui.activeTab() === "boat");
    expect(ui.$("#projects")!.textContent).toContain("boat-only");
    expect(ui.tab("instabox")!.textContent).toContain("InstaBox Env");
    expect(ui.tab("instabox")!.textContent).toContain("0 / 2 VMs");

    ui.tab("instabox")!.click();
    await until(() => (ui.$("#projects")!.textContent ?? "").includes("ibx-only"));
    expect(ui.$("#projects")!.textContent).not.toContain("boat-only");
    expect(ui.$("#hub")!.textContent).toContain("https://instabox.test.local");
    expect(ui.$("#hub")!.textContent).toContain("fresh sandbox VM");

    ui.$('[data-action="pair"][data-slot="hub"]')!.click();
    await until(() => ui.$("#pairUrl") !== null);
    expect((ui.$("#pairUrl") as unknown as HTMLInputElement).value).toStartWith("https://instabox.test.local/pair#token=");
  });

  test("B3/B4: capacity uses countsTowardHubLimit and Add Repo shows the environment's default size", async () => {
    const cfg = multiConfig(tempDir());
    const ibx = (cfg as unknown as { environments: Record<string, Record<string, unknown>> }).environments.instabox;
    ibx.maxSandboxes = 3;
    ibx.boat = { defaultSize: "8cpu-16gb" };
    const handle = createSentinelServer(cfg, undefined, { startBackgroundLoops: false });
    cleanups.push(() => handle.stop());
    const state = handle.environments.get("instabox")!.state;
    state.setHubSandbox(hubSandbox("sb-run", "running"));
    state.setHubSandbox(hubSandbox("sb-prov", "provisioning"));
    state.setHubSandbox(hubSandbox("sb-sleep", "sleeping"));
    state.setHubSandbox(hubSandbox("sb-park", "sleeping", new Date().toISOString()));
    const base = `http://127.0.0.1:${handle.server.port}`;
    const html = await (await fetch(`${base}/`, { headers: { host: cfg.controlHost } })).text();
    const ui = await mountDashboard(html, `http://${cfg.controlHost}/`, async (call) => {
      const res = await fetch(`${base}${call.path}${call.search}`, {
        method: call.method,
        headers: { host: cfg.controlHost, authorization: "Bearer ctrl-secret", "content-type": "application/json" },
        body: call.body ? JSON.stringify(call.body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    });
    await until(() => ui.activeTab() === "boat");
    const repoDefault = () => (ui.$("#repoSize") as unknown as HTMLSelectElement).options[0].textContent;
    expect(repoDefault()).toBe("Size: default (default)");
    expect(ui.$("#hub .meta")!.textContent).toContain("default size: default · channel: stable");
    expect(ui.tab("instabox")!.textContent).toContain("3 / 3 VMs");
    expect(ui.tab("instabox")!.textContent).toContain("1 parked");

    ui.tab("instabox")!.click();
    await until(() => (ui.$("#hub")!.textContent ?? "").includes("sb-prov"));
    expect(ui.$("#hub .badge.running")!.textContent).toBe("3 / 3 VMs");
    expect(ui.$("#hub .badge.sleeping")!.textContent).toBe("1 parked");
    expect(ui.tab("instabox")!.textContent).toContain("3 / 3 VMs");
    expect(repoDefault()).toBe("Size: 8cpu-16gb (default)");
    expect(ui.$("#hub .meta")!.textContent).toContain("default size: 8cpu-16gb · channel: stable");
    expect(ui.$("#repoSize")!.textContent).not.toContain("vCPU");
  });
});

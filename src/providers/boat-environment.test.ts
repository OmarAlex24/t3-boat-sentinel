import { describe, expect, test } from "bun:test";
import type { CreateSandboxOptions } from "./types.ts";
import { BoatApiProvider } from "./boat-api.ts";
import { BoatProvider } from "./boat.ts";

async function captureApiCreateBody(opts: CreateSandboxOptions): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  const provider = new BoatApiProvider({
    apiKey: "boat_secret",
    pollIntervalMs: 1,
    fetch: async (input, init) => {
      expect(String(input)).toBe("https://boat.dev/api/v1/sandboxes");
      expect(init?.method).toBe("POST");
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ sandbox: { id: "bx_env_test", state: "running" } });
    },
  });
  expect(await provider.create(opts)).toBe("bx_env_test");
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

function captureCliCreate(): { provider: BoatProvider; calls: string[][] } {
  const provider = new BoatProvider("boat");
  const calls: string[][] = [];
  (provider as unknown as { run: (args: string[], timeoutMs: number) => Promise<string> }).run = async (args) => {
    calls.push([...args]);
    return JSON.stringify({ id: "bx_cli_test" });
  };
  return { provider, calls };
}

describe("Boat environment passthrough", () => {
  test("boat-api create bodies are unchanged when environment is absent", async () => {
    expect(await captureApiCreateBody({ name: "smoke", size: "large" })).toEqual({
      name: "smoke",
      type: "large",
      ttlSeconds: null,
    });
    expect(await captureApiCreateBody({ name: "smoke", size: "large", fromSnapshot: "env-app" })).toEqual({
      name: "smoke",
      type: "large",
      ttlSeconds: null,
      from: "env-app",
    });
  });

  test("boat-api create sends environment alone and together with fromSnapshot", async () => {
    expect(await captureApiCreateBody({ name: "smoke", size: "large", environment: "team-env" })).toEqual({
      name: "smoke",
      type: "large",
      ttlSeconds: null,
      environment: "team-env",
    });
    expect(
      await captureApiCreateBody({ name: "smoke", size: "large", fromSnapshot: "env-app", environment: "team-env" }),
    ).toEqual({
      name: "smoke",
      type: "large",
      ttlSeconds: null,
      from: "env-app",
      environment: "team-env",
    });
  });

  test("boat CLI create args are unchanged when environment is absent", async () => {
    const { provider, calls } = captureCliCreate();
    await provider.create({ name: "smoke", size: "large" });
    await provider.create({ name: "smoke", size: "large", fromSnapshot: "env-app" });
    expect(calls).toEqual([
      ["new", "--name", "smoke", "--type", "large", "--no-auto-stop"],
      ["new", "--name", "smoke", "--type", "large", "--no-auto-stop", "--from", "env-app"],
    ]);
  });

  test("boat CLI create appends --environment only when configured", async () => {
    const { provider, calls } = captureCliCreate();
    await provider.create({ name: "smoke", size: "large", environment: "team-env" });
    await provider.create({ name: "smoke", size: "large", fromSnapshot: "env-app", environment: "team-env" });
    expect(calls).toEqual([
      ["new", "--name", "smoke", "--type", "large", "--no-auto-stop", "--environment", "team-env"],
      ["new", "--name", "smoke", "--type", "large", "--no-auto-stop", "--from", "env-app", "--environment", "team-env"],
    ]);
  });
});

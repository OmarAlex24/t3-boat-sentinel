// A stand-in coding agent for live tests against a real `t3` (run by its `fx` provider over ACP, no
// account needed). A prompt line `CALL <tool> <json>` is made on the MCP server T3 gives every agent, in
// order, and the reply is the list of answers as JSON. Any other prompt is answered with `ECHO <prompt>`.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [command] = process.argv.slice(2);
if (command === "--version") {
  console.log("1.0.0");
  process.exit(0);
}
if (command === "status") {
  console.log(JSON.stringify({ model: "default", model_source: "local", auth: "ok", modes: [{ id: "full-access" }] }));
  process.exit(0);
}
if (command !== "acp") process.exit(1);

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const configOptions = [{ id: "model", name: "Model", type: "select", currentValue: "default", options: [{ value: "default", name: "Echo" }] }];
const modes = { currentModeId: "ask", availableModes: ["ask", "auto", "full-access"].map((id) => ({ id, name: id })) };
const sessions = new Map();
let sessionCount = 0;

/** Calls tools on T3's MCP server (a command T3 names, speaking over stdio) as an agent's MCP client would. */
function mcpClient(server) {
  const env = { ...process.env, ...Object.fromEntries((server.env ?? []).map((e) => [e.name, e.value])) };
  const child = spawn(server.command, server.args ?? [], { env, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  let next = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method, params) =>
    new Promise((resolve) => {
      waiting.set(++next, resolve);
      write({ id: next, method, params });
    });
  const ready = request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agent", version: "1" } }).then(() => write({ method: "notifications/initialized" }));
  return {
    async call(name, args) {
      await ready;
      const answer = await request("tools/call", { name, arguments: args });
      if (answer.error) return { error: answer.error.message };
      const text = (answer.result?.content ?? []).map((c) => c.text ?? "").join("");
      let value = text;
      try {
        value = JSON.parse(text);
      } catch {
        // a plain message
      }
      return answer.result?.isError ? { error: value } : value;
    },
  };
}

async function reply(sessionId, prompt) {
  const calls = prompt.split("\n").flatMap((line) => /^CALL (\S+) (.*)$/.exec(line.trim()) ?? []);
  if (calls.length === 0) return `ECHO ${prompt}`;
  const answers = [];
  for (let i = 0; i < calls.length; i += 3) answers.push(await sessions.get(sessionId).call(calls[i + 1], JSON.parse(calls[i + 2])));
  return JSON.stringify(answers);
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, mcpCapabilities: { http: true }, promptCapabilities: {} }, authMethods: [] } });
  } else if (method === "session/new") {
    const sessionId = `session-${++sessionCount}`;
    const server = (params.mcpServers ?? []).find((s) => s.name === "t3-code");
    if (server) sessions.set(sessionId, mcpClient(server));
    send({ id, result: { sessionId, modes, configOptions } });
  } else if (method === "session/prompt") {
    const text = params.prompt.filter((p) => p.type === "text").map((p) => p.text).join("\n");
    // T3 puts its own instructions around what was said
    const prompt = /<user_request>\n([\s\S]*?)\n<\/user_request>/.exec(text)?.[1] ?? text;
    void reply(params.sessionId, prompt)
      .catch((err) => `FAILED ${err?.message ?? err}`)
      .then((text) => {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
        send({ id, result: { stopReason: "end_turn" } });
      });
  } else if (id !== undefined && method) {
    send({ id, result: method === "session/set_config_option" ? { configOptions } : {} });
  }
}

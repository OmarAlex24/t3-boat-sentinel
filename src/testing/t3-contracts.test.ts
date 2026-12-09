import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportMap, importBySourceName } from "./t3-contracts.ts";

describe("T3 contract bundle parsing", () => {
  test("exportMap parses minified export{...} and unminified export { ... } aliases", () => {
    expect([...exportMap('const a=1;export{a as WsRpcGroup,b as toCodecJson};')]).toEqual([
      ["a", "WsRpcGroup"],
      ["b", "toCodecJson"],
    ]);
    expect(exportMap("const a=1;export { a as WsRpcGroup };").get("a")).toBe("WsRpcGroup");
    expect(exportMap("const a=1;export\n{\n  a as WsRpcGroup\n};").get("a")).toBe("WsRpcGroup");
  });

  test("finds WsRpcGroup structurally when its exported identifier is minified", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3-contract-minified-"));
    try {
      writeFileSync(
        join(dir, "contracts.mjs"),
        'const zz={requests:new Map([["server.getConfig",{tag:"server.getConfig"}]])};export{zz as aa};',
      );
      const get = await importBySourceName(dir, ["WsRpcGroup"]);
      expect((get("WsRpcGroup") as { requests: Map<string, unknown> }).requests.has("server.getConfig")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("finds schema helpers through Rolldown display-name wrapping and $1 suffixes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3-contract-schema-"));
    try {
      writeFileSync(
        join(dir, "schema.mjs"),
        [
          "function t(fn,name){Object.defineProperty(fn,'name',{value:name});return fn}",
          "function aa(){return 'codec'}",
          "const bb=t(aa,'toCodecJson');",
          "function decodeUnknownExit$1(){return 'exit'}",
          "const cc=t(decodeUnknownExit$1,'decodeUnknownExit');",
          "export{bb as x,cc as y};",
        ].join("\n"),
      );
      const get = await importBySourceName(dir, ["toCodecJson", "decodeUnknownExit"]);
      expect((get("toCodecJson") as () => string)()).toBe("codec");
      expect((get("decodeUnknownExit") as () => string)()).toBe("exit");

      writeFileSync(
        join(dir, "schema-aliased.mjs"),
        'function toCodecJson$1(){return "aliased"};function decodeUnknownExit(){return "exit-direct"};const AE=toCodecJson$1;export{AE as Xn,decodeUnknownExit as jt};',
      );
      const getAliased = await importBySourceName(dir, ["toCodecJson", "decodeUnknownExit"]);
      expect((getAliased("toCodecJson") as () => string)()).toBe("aliased");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

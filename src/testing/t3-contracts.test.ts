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

    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // A second fixture gets its own directory: scan order must never decide which schema wins.
    const aliasedDir = mkdtempSync(join(tmpdir(), "t3-contract-schema-aliased-"));
    try {
      writeFileSync(
        join(aliasedDir, "schema-aliased.mjs"),
        'function toCodecJson$1(){return "aliased"};function decodeUnknownExit(){return "exit-direct"};const AE=toCodecJson$1;export{AE as Xn,decodeUnknownExit as jt};',
      );
      const getAliased = await importBySourceName(aliasedDir, ["toCodecJson", "decodeUnknownExit"]);
      expect((getAliased("toCodecJson") as () => string)()).toBe("aliased");
    } finally {
      rmSync(aliasedDir, { recursive: true, force: true });
    }
  });

  test("skips chunks that throw on import and matches Schema.Void as a function", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3-contract-throwing-"));
    try {
      // Mentions `toCodecJson` so it passes the prefilter and genuinely exercises the import try/catch.
      writeFileSync(join(dir, "aaa-throws.mjs"), 'const marker="toCodecJson";throw new Error("side effect "+marker);export{};');
      // Uses minified identifier `ht` (not `Void$1`) so it genuinely exercises the `typeof === "function"` structural match.
      writeFileSync(
        join(dir, "schema.mjs"),
        'function ht(){};ht.ast={_tag:"Void"};function decodeUnknownExit(){return "exit"};function toCodecJson(){return "codec"};export{ht as vv,decodeUnknownExit as de,toCodecJson as tc};',
      );
      const get = await importBySourceName(dir, ["Void", "decodeUnknownExit", "toCodecJson"]);
      expect(typeof get("Void")).toBe("function");
      expect((get("decodeUnknownExit") as () => string)()).toBe("exit");
      const sea = (await import("node:sea")) as { isSea(): boolean };
      expect(sea.isSea()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

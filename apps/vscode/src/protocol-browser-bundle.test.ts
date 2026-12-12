/**
 * `@multicode/protocol/room-reducer` must bundle for a browser: no node:
 * builtins, and none of the protocol modules that carry zod schemas or
 * node:crypto (index, session, session-status), nor zod or @noble themselves.
 * The check bundles the subpath through its package name, as a client would,
 * so it also proves the exports-map entry resolves; it reads the metafile, so a
 * re-export or dynamic import cannot slip past it.
 *
 * Resolves to packages/protocol/dist, so the protocol package must be built.
 */
import path from "node:path";
import { build, type Metafile } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

const vscodeRoot = path.resolve(__dirname, "..");
let inputs: string[] = [];

beforeAll(async () => {
  const result = await build({
    stdin: { contents: 'export * from "@multicode/protocol/room-reducer";', resolveDir: vscodeRoot, loader: "ts" },
    absWorkingDir: vscodeRoot,
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  inputs = Object.keys((result.metafile as Metafile).inputs).map((input) => input.replaceAll("\\", "/"));
});

describe("protocol room-reducer browser bundle", () => {
  it("resolves the subpath to the protocol package's built room-reducer", () => {
    expect(inputs.some((input) => /packages\/protocol\/dist\/room-reducer\/index\.js$/.test(input))).toBe(true);
  });

  it("pulls in no node builtins, zod, @noble, or the zod-backed protocol modules", () => {
    const forbidden = inputs.filter((input) =>
      input.startsWith("node:")
      || /packages\/protocol\/dist\/(index|session|session-status)\.js$/.test(input)
      || /node_modules\/(zod|@noble)\//.test(input));
    expect(forbidden).toEqual([]);
  });
});

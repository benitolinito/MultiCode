import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import { handledNotifications, normalizeCodexMessage } from "./codex.js";
import type { ServerNotification, ServerRequest, TurnStartParams } from "./generated/codex/index.js";

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
const generatedDirectory = path.join(sourceDirectory, "generated/codex");

function vendoredFiles(directory = generatedDirectory, prefix = ""): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? vendoredFiles(path.join(directory, entry.name), relative) : [relative];
  });
}

// Negative type tests. If the vendored types ever degrade to `any` (a broken
// import rewrite, say), these directives become unused and typecheck fails.
// @ts-expect-error: not a Codex notification method.
const notAMethod: ServerNotification["method"] = "not/a/method";
const misspelled: TurnStartParams = {
  threadId: "thr_1",
  input: [],
  // @ts-expect-error: misspelled key.
  efort: "high",
};
void notAMethod;
void misspelled;

describe("vendored Codex types", () => {
  it("are real types, not any", () => {
    expectTypeOf<ServerNotification>().not.toBeAny();
    expectTypeOf<ServerRequest["method"]>().not.toBeAny();
    expectTypeOf<TurnStartParams>().not.toBeAny();
    expectTypeOf<"turn/started">().toExtend<ServerNotification["method"]>();
  });

  it("all come from the codex-cli version in VERSION", () => {
    const version = readFileSync(path.join(generatedDirectory, "VERSION"), "utf8").trim();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    const stamp = `// codex-cli ${version}; regenerate with npm run codex:types -w @multicode/agent-adapters`;
    const files = vendoredFiles().filter((file) => file.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(readFileSync(path.join(generatedDirectory, file), "utf8").split("\n")[1], file).toBe(stamp);
  });

  it("are a closed set whose imports all use NodeNext .js specifiers", () => {
    for (const file of vendoredFiles().filter((name) => name.endsWith(".ts"))) {
      const text = readFileSync(path.join(generatedDirectory, file), "utf8");
      for (const match of text.matchAll(/from\s+"([^"]+)"/g)) {
        const specifier = match[1] ?? "";
        expect(specifier, `${file} imports ${specifier}`).toMatch(/^\.{1,2}\/.*\.js$/);
        const target = path.join(generatedDirectory, path.dirname(file), specifier.replace(/\.js$/, ".ts"));
        expect(existsSync(target), `${file} imports missing ${specifier}`).toBe(true);
      }
      // Imports are type-only, so nothing here can reach a runtime bundle.
      expect(text, file).not.toMatch(/^import (?!type )/m);
    }
  });
});

describe("handledNotifications", () => {
  it("lists every notification the adapter compares against", () => {
    const source = readFileSync(path.join(sourceDirectory, "codex.ts"), "utf8");
    const compared = new Set([...source.matchAll(/message\.method === "([^"]+)"/g)].map((match) => match[1]));
    const listed: readonly string[] = handledNotifications;
    expect(compared.size).toBeGreaterThan(0);
    for (const method of compared) expect(listed, `${method} is compared in codex.ts`).toContain(method);
  });

  it.each(handledNotifications)("normalizes %s from minimal params without throwing", (method) => {
    expect(() => normalizeCodexMessage({ method, params: {} })).not.toThrow();
    expect(() => normalizeCodexMessage({ method, params: { threadId: "thr_1", turnId: "turn_1", item: {}, turn: {}, plan: [{}] } })).not.toThrow();
  });
});

/**
 * The webview bundle's boundary: everything esbuild pulls into
 * dist/webview/chat.js must come from apps/vscode/src/webview/. The webview
 * gets derived values (canCompact, contextSummary, usage text) from ChatModel's
 * snapshot instead of importing protocol code, which would drag node:crypto and
 * zod into the browser. Type-only imports are erased, so webview-protocol.ts and
 * chat-snapshot.ts do not show up here.
 *
 * It also holds the webview's layering, read from esbuild's metafile (runtime
 * imports only): follow.ts, format.ts and icons.ts import nothing, the shared layer (vscode-api, state,
 * dom, prompt, popovers, attachments) never imports a feature module, nothing imports main.ts,
 * and the graph has no cycles. Features may import other features (composer uses
 * the menus, conversation renders changes and decisions) as long as no cycle forms;
 * popovers close each other by name through popovers.ts.
 *
 * Node environment, and outside src/webview, so the webview's own type program
 * never sees vitest or @types/node.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { build, type Metafile } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

/** The webview's entry point, relative to apps/vscode. Kept in step with bundle.mjs and the DOM harness below. */
const WEBVIEW_ENTRY = "src/webview/main.ts";

/** Layer 0: pure, no runtime imports. */
const PURE = ["follow.ts", "format.ts", "icons.ts"];
/** Layer 1: shared by the features; imports only layers 0 and 1. */
const SHARED = ["vscode-api.ts", "state.ts", "dom.ts", "prompt.ts", "popovers.ts", "attachments.ts"];
/** Layer 2: one module per feature. */
const FEATURES = ["conversation.ts", "changes.ts", "decisions.ts", "queue.ts", "people.ts", "usage.ts", "mentions.ts", "command-menu.ts", "composer.ts", "find.ts"];

const vscodeRoot = path.resolve(__dirname, "..");
const name = (input: string) => input.slice("src/webview/".length);
let inputs: Metafile["inputs"] = {};
/** Each module's runtime imports, by file name. */
const importsOf = (file: string) => (inputs[`src/webview/${file}`]?.imports ?? []).map((entry) => name(entry.path));

beforeAll(async () => {
  // Resolved from apps/vscode, so this is the esbuild `build:webview` uses.
  const result = await build({ entryPoints: [WEBVIEW_ENTRY], absWorkingDir: vscodeRoot, bundle: true, format: "iife", target: "es2022", write: false, metafile: true, logLevel: "silent" });
  inputs = result.metafile.inputs;
});

describe("webview bundle", () => {
  it("builds the entry that bundle.mjs ships and the DOM harness tests", () => {
    expect(readFileSync(path.join(vscodeRoot, "scripts/bundle.mjs"), "utf8")).toContain(`"${WEBVIEW_ENTRY}"`);
    expect(readFileSync(path.join(vscodeRoot, "src/chat-webview.dom.test.ts"), "utf8")).toContain(`export const WEBVIEW_ENTRY = "${WEBVIEW_ENTRY}";`);
  });

  it("only bundles modules from src/webview", () => {
    expect(Object.keys(inputs)).toContain(WEBVIEW_ENTRY);
    expect(Object.keys(inputs).filter((input) => !input.startsWith("src/webview/"))).toEqual([]);
  });

  it("places every module in a layer", () => {
    expect(Object.keys(inputs).map(name).sort()).toEqual([...PURE, ...SHARED, ...FEATURES, "main.ts"].sort());
  });

  it("keeps the pure layer free of runtime imports", () => {
    for (const file of PURE) expect(importsOf(file), file).toEqual([]);
  });

  it("lets the shared layer import only the pure and shared layers", () => {
    for (const file of SHARED) expect(importsOf(file).filter((target) => !PURE.includes(target) && !SHARED.includes(target)), file).toEqual([]);
  });

  it("lets nothing import main.ts", () => {
    expect(Object.keys(inputs).map(name).filter((file) => importsOf(file).includes("main.ts"))).toEqual([]);
  });

  it("has no import cycles", () => {
    const cycles: string[] = [];
    const done = new Set<string>();
    const visit = (file: string, trail: string[]) => {
      if (trail.includes(file)) { cycles.push([...trail.slice(trail.indexOf(file)), file].join(" -> ")); return; }
      if (done.has(file)) return;
      for (const target of importsOf(file)) visit(target, [...trail, file]);
      done.add(file);
    };
    visit("main.ts", []);
    expect(cycles).toEqual([]);
  });

  it("registers no listener or timer, posts nothing and renders nothing when a module other than main.ts loads", async () => {
    // Every module but main.ts, run against stub globals that record what they are asked to do. A render
    // would touch more of an element than the stub has, and throw.
    const contents = [...PURE, ...SHARED, ...FEATURES].map((file) => `import "./${file}";`).join("\n");
    const result = await build({ stdin: { contents, resolveDir: path.join(vscodeRoot, "src/webview"), loader: "ts" }, bundle: true, format: "iife", target: "es2022", write: false, logLevel: "silent" });
    const calls: string[] = [];
    const record = (call: string) => () => { calls.push(call); };
    const target = () => ({ addEventListener: record("addEventListener") });
    runInNewContext(result.outputFiles[0]!.text, {
      document: { ...target(), getElementById: target },
      window: { ...target(), matchMedia: () => ({ matches: false }) },
      acquireVsCodeApi: () => ({ postMessage: record("postMessage"), getState: () => undefined, setState: record("setState") }),
      setInterval: record("setInterval"), setTimeout: record("setTimeout"), requestAnimationFrame: record("requestAnimationFrame"),
    });
    expect(calls).toEqual([]);
  });
});

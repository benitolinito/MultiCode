/**
 * The webview bundle's boundary: everything esbuild pulls into
 * dist/webview/chat.js must come from apps/vscode/src/webview/. The webview
 * gets derived values (canCompact, contextSummary, usage text) from ChatModel's
 * snapshot instead of importing protocol code, which would drag node:crypto and
 * zod into the browser. Type-only imports are erased, so webview-protocol.ts and
 * chat-snapshot.ts do not show up here.
 *
 * Node environment, and outside src/webview, so the webview's own type program
 * never sees vitest or @types/node.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

/** The webview's entry point, relative to apps/vscode. Kept in step with bundle.mjs and the DOM harness below. */
const WEBVIEW_ENTRY = "src/webview/chat.ts";

const vscodeRoot = path.resolve(__dirname, "..");

describe("webview bundle", () => {
  it("builds the entry that bundle.mjs ships and the DOM harness tests", () => {
    expect(readFileSync(path.join(vscodeRoot, "scripts/bundle.mjs"), "utf8")).toContain(`"${WEBVIEW_ENTRY}"`);
    expect(readFileSync(path.join(vscodeRoot, "src/chat-webview.dom.test.ts"), "utf8")).toContain(`export const WEBVIEW_ENTRY = "${WEBVIEW_ENTRY}";`);
  });

  it("only bundles modules from src/webview", async () => {
    // Resolved from apps/vscode, so this is the esbuild `build:webview` uses.
    const result = await build({ entryPoints: [WEBVIEW_ENTRY], absWorkingDir: vscodeRoot, bundle: true, format: "iife", target: "es2022", write: false, metafile: true, logLevel: "silent" });
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs).toContain(WEBVIEW_ENTRY);
    expect(inputs.filter((input) => !input.startsWith("src/webview/"))).toEqual([]);
  });
});

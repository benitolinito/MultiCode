import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkPackagedReadme, checkShippedFiles, globToRegExp, shippedFiles } from "../smoke-vsix.mjs";

const script = fileURLToPath(new URL("../smoke-vsix.mjs", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "smoke-vsix-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const allowlist = ["dist/extension.js", "dist/multicode-cli.mjs", "dist/webview/chat.js", "dist/webview/chat.css", "media/**", "LICENSE", "SUPPORT.md", "CHANGELOG.md"];
const manifest = { name: "multicode", version: "1.2.3", main: "./dist/extension.js", icon: "media/multicode-square.png", files: allowlist };
const packed = [
  "CHANGELOG.md", "LICENSE", "README.md", "SUPPORT.md", "package.json",
  "dist/extension.js", "dist/multicode-cli.mjs", "dist/webview/chat.js", "dist/webview/chat.css",
  "media/multicode-square.png", "media/multicode-square.svg", "media/multicode.svg",
];

// Stands in for the bundled CLI: answers every command the smoke test runs.
const fakeCli = String.raw`
import { createServer } from "node:http";
const args = process.argv.slice(2).join(" ");
if (args === "--version") console.log(process.env.FAKE_VERSION ?? "1.2.3");
else if (args === "--help" || args === "doctor --help") console.log("Usage: multicode");
else if (args === "room create --dry-run") console.log("Repository is ready for a shared agent room");
else if (args === "relay serve --host 127.0.0.1 --port 0") {
  const server = createServer((request, response) => response.end(JSON.stringify({ ok: true })));
  server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ event: "relay.listening", port: server.address().port })));
  process.once("SIGTERM", () => process.exit(0));
} else { console.error("unexpected: " + args); process.exit(3); }
`;

// Stands in for the extension bundle: requires vscode and uses it at load time.
const fakeExtension = (exportsLine) => `
const vscode = require("vscode");
class Item extends vscode.TreeItem {}
new Item("label");
const left = vscode.StatusBarAlignment.Left;
vscode.commands.registerCommand("x", () => left);
${exportsLine}
`;

let counter = 0;
function writeFiles(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** An unzipped VSIX: extension.vsixmanifest next to extension/. */
function fakeVsix({ extension = fakeExtension("exports.activate = () => {}; exports.deactivate = () => {};"), webview = "(() => { const x = 1; })();", extra = {} } = {}) {
  const vsix = join(scratch, `vsix-${counter++}`);
  writeFiles(vsix, { "extension.vsixmanifest": "<PackageManifest/>" });
  const root = join(vsix, "extension");
  writeFiles(root, {
    ...Object.fromEntries(packed.map((path) => [path, ""])),
    "package.json": JSON.stringify(manifest),
    "dist/extension.js": extension,
    "dist/multicode-cli.mjs": fakeCli,
    "dist/webview/chat.js": webview,
    ...extra,
  });
  return root;
}

function runSmoke(root, env = {}, scriptPath = script) {
  return new Promise((resolve) => {
    execFile(process.execPath, [scriptPath, root], { env: { ...process.env, ...env }, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

describe("globToRegExp", () => {
  it("matches files entries the way vsce does for the allowlist we use", () => {
    expect(globToRegExp("media/**").test("media/a/b.svg")).toBe(true);
    expect(globToRegExp("media/**").test("mediax/b.svg")).toBe(false);
    expect(globToRegExp("dist/*.js").test("dist/extension.js")).toBe(true);
    expect(globToRegExp("dist/*.js").test("dist/webview/chat.js")).toBe(false);
    expect(globToRegExp("dist/extension.js").test("dist/extension.js.map")).toBe(false);
    expect(globToRegExp("dist").test("dist/extension.js.map")).toBe(true);
    expect(globToRegExp("./LICENSE").test("LICENSE")).toBe(true);
  });
});

describe("checkShippedFiles", () => {
  it("accepts today's VSIX file list", () => {
    expect(checkShippedFiles(manifest, packed)).toEqual([]);
  });

  it("reports missing required files", () => {
    const problems = checkShippedFiles(manifest, packed.filter((path) => path !== "dist/webview/chat.js" && path !== "dist/webview/chat.css" && path !== "media/multicode-square.svg"));
    expect(problems).toEqual(["missing dist/webview/chat.js", "missing dist/webview/chat.css", "missing media/multicode-square.svg"]);
  });

  it("reports files that must never ship", () => {
    const denied = ["dist/extension.js.map", "src/extension.ts", "out/.tsbuildinfo", ".env", "media/.env.local", "scripts/bundle.mjs", "e2e/run.mjs", "release-notes.md"];
    const problems = checkShippedFiles(manifest, [...packed, ...denied]);
    expect(problems).toHaveLength(denied.length);
    for (const path of denied) expect(problems.some((problem) => problem.startsWith(`${path} must not ship`))).toBe(true);
  });
});

const repo = "https://github.com/benitolinito/MultiCode";

describe("checkPackagedReadme", () => {
  it("accepts links rewritten against apps/vscode", () => {
    const readme = [
      `<img src="${repo}/raw/HEAD/apps/vscode/media/multicode-square.png" width="128">`,
      `[Documentation](${repo}) · [Issues](${repo}/issues) · [Root README](${repo}/blob/HEAD/README.md)`,
      `See [SUPPORT.md](${repo}/blob/HEAD/apps/vscode/SUPPORT.md) and [CHANGELOG.md](${repo}/blob/HEAD/apps/vscode/CHANGELOG.md#050). [Top](#multicode)`,
    ].join("\n");
    expect(checkPackagedReadme(readme, packed)).toEqual([]);
  });

  it("reports links that vsce resolved against the repository root", () => {
    const readme = [
      `<img src="${repo}/raw/HEAD/media/multicode-square.png" width="128">`,
      `See [SUPPORT.md](${repo}/blob/HEAD/SUPPORT.md) and [CHANGELOG.md](${repo}/blob/HEAD/CHANGELOG.md).`,
    ].join("\n");
    expect(checkPackagedReadme(readme, ["changelog.md", ...packed.filter((path) => path !== "CHANGELOG.md")])).toEqual([
      `${repo}/raw/HEAD/media/multicode-square.png points at the repository root, not apps/vscode`,
      `${repo}/blob/HEAD/SUPPORT.md points at the repository root, not apps/vscode`,
      `${repo}/blob/HEAD/CHANGELOG.md points at the repository root, not apps/vscode`,
    ]);
  });

  it("reports relative links vsce left alone", () => {
    expect(checkPackagedReadme(`<img src="media/x.png"> [Support](SUPPORT.md)`, packed)).toEqual([
      "relative link media/x.png was not rewritten",
      "relative link SUPPORT.md was not rewritten",
    ]);
  });
});

describe("shippedFiles in a source tree", () => {
  const root = join(scratch, "source");
  writeFiles(root, {
    ...Object.fromEntries(packed.map((path) => [path, ""])),
    "dist/extension.js.map": "",
    "src/extension.ts": "",
    "out/extension.js": "",
    "release-notes.md": "",
    "node_modules/x/index.ts": "",
  });

  it("checks only what the files allowlist ships", () => {
    const files = shippedFiles(root, manifest, false);
    expect(files).toEqual([...packed].sort());
    expect(checkShippedFiles(manifest, files)).toEqual([]);
  });

  it("catches a dev sourcemap when the allowlist widens to dist/**", () => {
    const files = shippedFiles(root, { ...manifest, files: ["dist/**", ...allowlist] }, false);
    expect(checkShippedFiles(manifest, files)).toEqual(["dist/extension.js.map must not ship (sourcemap)"]);
  });

  it("catches a bundle dropped from the allowlist", () => {
    const files = shippedFiles(root, { ...manifest, files: allowlist.filter((path) => path !== "dist/webview/chat.js") }, false);
    expect(checkShippedFiles(manifest, files)).toEqual(["missing dist/webview/chat.js"]);
  });

  it("refuses a manifest without an allowlist", () => {
    expect(() => shippedFiles(root, { ...manifest, files: undefined }, false)).toThrow(/no "files" allowlist/);
  });
});

describe("smoke-vsix.mjs", { timeout: 30_000 }, () => {
  it("passes on a well-formed unpacked VSIX", async () => {
    const result = await runSmoke(fakeVsix());
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Smoke-testing the unpacked VSIX");
    for (const step of ["a.", "b.", "c.", "d.", "e.", "f.", "g.", "h."]) expect(result.stdout).toContain(`ok ${step}`);
  });

  it("fails when the CLI version differs from package.json", async () => {
    const result = await runSmoke(fakeVsix(), { FAKE_VERSION: "0.2.0" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--version printed "0.2.0", expected the package.json version 1.2.3');
  });

  it("fails when the extension does not export deactivate", async () => {
    const result = await runSmoke(fakeVsix({ extension: fakeExtension("exports.activate = () => {};") }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("does not export deactivate()");
  });

  it("fails when a denied file is packed", async () => {
    const result = await runSmoke(fakeVsix({ extra: { "dist/extension.js.map": "{}" } }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("dist/extension.js.map must not ship (sourcemap)");
  });

  it("fails when the README links point at the repository root", async () => {
    const result = await runSmoke(fakeVsix({ extra: { "README.md": `[SUPPORT.md](${repo}/blob/HEAD/SUPPORT.md)` } }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`${repo}/blob/HEAD/SUPPORT.md points at the repository root`);
  });

  // Node resolves symlinks for the main module; the entry-point check must too,
  // or the script would skip every step and exit 0.
  it.skipIf(process.platform === "win32")("runs when invoked through a symlinked path", async () => {
    const linked = join(scratch, "linked-scripts");
    symlinkSync(dirname(script), linked, "dir");
    const result = await runSmoke(join(scratch, "missing-root"), {}, join(linked, "smoke-vsix.mjs"));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("package.json not found");
  });

  it("fails when the webview bundle does not compile", async () => {
    const result = await runSmoke(fakeVsix({ webview: "const = ;" }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("dist/webview/chat.js does not compile");
  });
});

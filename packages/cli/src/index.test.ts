import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { productVersion } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { productVersionLine } from "./doctor.js";

const execFileAsync = promisify(execFile);
const cli = path.resolve(import.meta.dirname, "../dist/index.js");

describe("public join command", () => {
  it("accepts the extension's bootstrap and viewer options", async () => {
    await expect(execFileAsync(process.execPath, [cli, "join", "invalid-token", "--bootstrap-only", "--viewer"]))
      .rejects.toMatchObject({
        stderr: expect.stringContaining("Invalid room code"),
      });
  });

  it("documents both extension options", async () => {
    const { stdout } = await execFileAsync(process.execPath, [cli, "join", "--help"]);
    expect(stdout).toContain("--bootstrap-only");
    expect(stdout).toContain("--viewer");
  });

  it("exposes host approval resolution for the VS Code extension", async () => {
    const { stdout } = await execFileAsync(process.execPath, [cli, "approve", "--help"]);
    expect(stdout).toContain("<request-id>");
    expect(stdout).toContain("<decision>");
  });
});

describe("relay serve", () => {
  it("documents and validates --trust-proxy before binding a port", async () => {
    const { stdout } = await execFileAsync(process.execPath, [cli, "relay", "serve", "--help"]);
    expect(stdout).toContain("--trust-proxy <mode>");
    await expect(execFileAsync(process.execPath, [cli, "relay", "serve", "--port", "0", "--trust-proxy", "bogus"]))
      .rejects.toMatchObject({ stderr: expect.stringContaining('Invalid MULTICODE_TRUST_PROXY "bogus"') });
  });
});

describe("product version", () => {
  const extensionVersion = async () => JSON.parse(await readFile(path.resolve(import.meta.dirname, "../../../apps/vscode/package.json"), "utf8")).version as string;

  it("prints the extension's version", async () => {
    const { stdout } = await execFileAsync(process.execPath, [cli, "--version"]);
    expect(stdout.trim()).toBe(await extensionVersion());
  });

  it("names the build in doctor's first line", async () => {
    expect(await productVersionLine("file:///opt/ext/dist/multicode-cli.mjs")).toBe(`MultiCode ${productVersion} (bundled with the VS Code extension)`);
    expect(await productVersionLine(pathToFileURL(path.join(tmpdir(), "no-such-checkout", "doctor.js")).href)).toBe(`MultiCode ${productVersion} (source checkout)`);
    const result = await execFileAsync(process.execPath, [cli, "doctor", "--agent-executable", path.join(tmpdir(), "no-such-agent")]).catch((error: { stdout: string }) => error);
    expect(result.stdout.split("\n")[0]).toMatch(new RegExp(`^MultiCode ${productVersion.replaceAll(".", "\\.")} \\(source checkout [0-9a-f]{4,}\\)$`));
  });
});

describe.skipIf(process.platform === "win32")("doctor agent version", () => {
  it("warns about a Codex older than the minimum without failing", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-doctor-version-"));
    const executable = path.join(directory, "codex");
    // `--version` is old; `login status` reports an API key; anything else (the sandbox check's app-server) exits.
    await writeFile(executable, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'codex-cli 0.1.0'; exit 0; fi\nif [ \"$1\" = login ]; then echo 'Logged in using an API key'; exit 0; fi\nexit 1\n");
    await chmod(executable, 0o755);
    const { stdout } = await execFileAsync(process.execPath, [cli, "doctor", "--agent-executable", executable], { cwd: directory, env: { ...process.env, NO_COLOR: "1", HOME: directory } });
    const agentLine = stdout.split("\n").findIndex((line) => line.includes("Codex CLI"));
    expect(stdout.split("\n")[agentLine]).toContain("codex-cli 0.1.0 · older than supported (min 0.157.0)");
    expect(stdout.split("\n")[agentLine + 1]).toContain("npm i -g @openai/codex@latest");
  }, 30_000);
});

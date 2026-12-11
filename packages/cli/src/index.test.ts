import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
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

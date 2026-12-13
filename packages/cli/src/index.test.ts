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
    // They are join options; `host` never read them.
    const host = await execFileAsync(process.execPath, [cli, "host", "--help"]);
    expect(host.stdout).not.toContain("--bootstrap-only");
    expect(host.stdout).not.toContain("--viewer");
  });

  it("exposes host approval resolution for the VS Code extension", async () => {
    const { stdout } = await execFileAsync(process.execPath, [cli, "approve", "--help"]);
    expect(stdout).toContain("<request-id>");
    expect(stdout).toContain("<decision>");
  });
});

describe("--agent-mode", () => {
  const commands = [["room", "create"], ["room", "host"], ["host"]];

  it("is offered by every hosting command, with --claude-mode as its Claude alias", async () => {
    for (const command of commands) {
      const { stdout } = await execFileAsync(process.execPath, [cli, ...command, "--help"]);
      expect(stdout).toContain("--agent-mode <mode>");
      expect(stdout).toContain("same as --agent-mode, for Claude rooms");
    }
  });

  it("rejects an unknown mode before anything starts", async () => {
    for (const command of commands) {
      for (const flag of ["--agent-mode", "--claude-mode"]) {
        await expect(execFileAsync(process.execPath, [cli, ...command, flag, "bypass"]))
          .rejects.toMatchObject({ stderr: expect.stringContaining("Mode must be ask, auto-edit, or plan") });
      }
    }
    await expect(execFileAsync(process.execPath, [cli, "mode", "bypass"]))
      .rejects.toMatchObject({ stderr: expect.stringContaining("Mode must be ask, auto-edit, or plan") });
  });

  it("refuses Codex's sandboxed mode for Claude and a conflicting pair before signing in, and takes Codex's modes", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "multicode-agent-mode-"));
    const run = (args: string[]) => execFileAsync(process.execPath, [cli, ...args], { cwd: home, env: { ...process.env, HOME: home } });
    for (const command of commands) {
      // Codex takes the mode, so the room gets as far as the missing checkout.
      await expect(run([...command, "--agent", "codex", "--agent-mode", "sandboxed", "--agent-executable", "/nonexistent/codex"]))
        .rejects.toMatchObject({ stderr: expect.stringContaining("is not inside a Git repository") });
      await expect(run([...command, "--agent", "claude", "--agent-mode", "sandboxed", "--agent-executable", "/nonexistent/claude"]))
        .rejects.toMatchObject({ stderr: expect.stringContaining("Only Codex rooms have a sandboxed mode") });
      await expect(run([...command, "--agent", "claude", "--agent-mode", "plan", "--claude-mode", "ask", "--agent-executable", "/nonexistent/claude"]))
        .rejects.toMatchObject({ stderr: expect.stringContaining("disagree") });
    }
  });
});

describe("--claude-sandbox", () => {
  const commands = [["room", "create"], ["room", "host"], ["host"]];

  it("is offered by every hosting command and refused for Codex before signing in", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "multicode-claude-sandbox-"));
    for (const command of commands) {
      const { stdout } = await execFileAsync(process.execPath, [cli, ...command, "--help"]);
      expect(stdout).toContain("--claude-sandbox");
      await expect(execFileAsync(process.execPath, [cli, ...command, "--agent", "codex", "--claude-sandbox", "--agent-executable", "/nonexistent/codex"], { cwd: home, env: { ...process.env, HOME: home } }))
        .rejects.toMatchObject({ stderr: expect.stringContaining("--claude-sandbox and --claude-sandbox-allow-domain require --agent claude") });
    }
  });

  it("checks --claude-sandbox-allow-domain while parsing, and wants --claude-sandbox with it", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "multicode-claude-sandbox-"));
    const env = { ...process.env, HOME: home };
    for (const command of commands) {
      const { stdout } = await execFileAsync(process.execPath, [cli, ...command, "--help"]);
      expect(stdout).toContain("--claude-sandbox-allow-domain <domain>");
      await expect(execFileAsync(process.execPath, [cli, ...command, "--agent", "claude", "--claude-sandbox", "--claude-sandbox-allow-domain", "example.com:8080"], { cwd: home, env }))
        .rejects.toMatchObject({ stderr: expect.stringContaining('Invalid sandbox domain "example.com:8080": ports and IPv6 addresses are not allowed') });
      await expect(execFileAsync(process.execPath, [cli, ...command, "--agent", "claude", "--claude-sandbox-allow-domain", "example.com", "--agent-executable", "/nonexistent/claude"], { cwd: home, env }))
        .rejects.toMatchObject({ stderr: expect.stringContaining("--claude-sandbox-allow-domain requires --claude-sandbox") });
    }
  });
});

describe("--no-claude-sandbox", () => {
  const commands = [["room", "host"], ["host"]];

  it("is offered by the hosting commands that resume, and refused with --claude-sandbox-allow-domain before signing in", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "multicode-no-claude-sandbox-"));
    for (const command of commands) {
      const { stdout } = await execFileAsync(process.execPath, [cli, ...command, "--help"]);
      expect(stdout).toContain("--no-claude-sandbox");
      await expect(execFileAsync(process.execPath, [cli, ...command, "--agent", "claude", "--no-claude-sandbox", "--claude-sandbox-allow-domain", "example.com", "--agent-executable", "/nonexistent/claude"], { cwd: home, env: { ...process.env, HOME: home } }))
        .rejects.toMatchObject({ stderr: expect.stringContaining("--no-claude-sandbox turns the sandbox off, so it can't take --claude-sandbox-allow-domain") });
    }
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
    expect(await productVersionLine("file:///opt/ext/dist/multicode-cli.mjs", "vscode")).toBe(`MultiCode ${productVersion} (bundled with the VS Code extension)`);
    expect(await productVersionLine("file:///usr/lib/node_modules/@benitolinito/multicode/bin/multicode.mjs", "npm")).toBe(`MultiCode ${productVersion} (npm @benitolinito/multicode)`);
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

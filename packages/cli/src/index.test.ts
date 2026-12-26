import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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

  it("takes the token from MULTICODE_JOIN_INVITE when the command line has none, as the extension and terminal UI pass it", async () => {
    await expect(execFileAsync(process.execPath, [cli, "join", "--bootstrap-only"], { env: { ...process.env, MULTICODE_JOIN_INVITE: "invalid-token" } }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("Invalid room code") });
    const { MULTICODE_JOIN_INVITE: _unset, ...env } = process.env;
    await expect(execFileAsync(process.execPath, [cli, "join", "--bootstrap-only"], { env }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("Pass the room token") });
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

  it("mcp-start runs a Claude room's MCP server in the home folder, on its own stdio, and exits with its code", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "multicode-mcp-start-"));
    try {
      const script = "process.stdin.on('data', (data) => { console.log(JSON.stringify([process.cwd(), process.argv.slice(1), String(data)])); process.exit(3); })";
      const child = execFile(process.execPath, [cli, "mcp-start", "--", process.execPath, "-e", script, "--", "--stdio", "-x"], { cwd: workspace });
      let output = "";
      child.stdout?.on("data", (chunk) => { output += String(chunk); });
      child.stdin?.write("hello");
      expect(await new Promise((resolve) => { child.on("close", resolve); })).toBe(3);
      const [cwd, args, input] = JSON.parse(output) as [string, string[], string];
      expect(await realpath(cwd)).toBe(await realpath(homedir()));
      expect([args, input]).toEqual([["--stdio", "-x"], "hello"]);
    } finally { await rm(workspace, { recursive: true, force: true }); }
  });

  it("runs an MCP server behind the resource filter for a Codex room (mcp-filter)", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-mcp-filter-cli-"));
    const server = path.join(directory, "server.mjs");
    await writeFile(server, `import { createInterface } from "node:readline";\ncreateInterface({ input: process.stdin }).on("line", (line) => { const { id } = JSON.parse(line); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { capabilities: { tools: {}, resources: {} }, args: process.argv.slice(2) } }) + "\\n"); });\n`);
    const child = execFile(process.execPath, [cli, "mcp-filter", "--", process.execPath, server, "--stdio", "-x"]);
    child.stdin?.end('{"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":1,"method":"resources/list"}\n');
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(code).toBe(0);
    expect(stdout.trim().split("\n").map((line) => JSON.parse(line) as unknown)).toEqual(expect.arrayContaining([
      { jsonrpc: "2.0", id: 0, result: { capabilities: { tools: {} }, args: ["--stdio", "-x"] } },
      { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "MultiCode doesn't share this MCP server's resources with the room" } },
    ]));
    await rm(directory, { recursive: true, force: true });
  });

  it("exposes host approval resolution for the VS Code extension", async () => {
    const { stdout } = await execFileAsync(process.execPath, [cli, "approve", "--help"]);
    expect(stdout).toContain("<request-id>");
    expect(stdout).toContain("<decision>");
    expect(stdout).toContain("--partial");
  });
});

describe("programs in the project", () => {
  it("are never run by name, though npx puts their folder first on PATH, and an agent that is only there is said to be", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-project-bin-")));
    await execFileAsync("git", ["init", "-q", root]);
    const bin = path.join(root, "node_modules", ".bin");
    await mkdir(bin, { recursive: true });
    const windows = process.platform === "win32", marker = path.join(root, "ran");
    for (const name of ["git", "codex", "claude"]) {
      const file = path.join(bin, windows ? `${name}.cmd` : name);
      await writeFile(file, windows ? `@echo ran> "${marker}"\r\n` : `#!/bin/sh\necho ran > '${marker}'\n`);
      await chmod(file, 0o755);
    }
    const { stdout: exec } = await execFileAsync("git", ["--exec-path"]);
    // Only git's own folder besides, so that no agent installed here is found.
    const own = windows ? path.join(exec.trim().replace(/\/mingw64\/libexec\/git-core$/, ""), "cmd") : await mkdtemp(path.join(tmpdir(), "multicode-own-bin-"));
    if (!windows) await symlink((await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim(), path.join(own, "git"));
    const env: NodeJS.ProcessEnv = { ...process.env, MULTICODE_CODEX_EXECUTABLE: "", MULTICODE_CLAUDE_EXECUTABLE: "" };
    for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
    env.PATH = [bin, own].join(path.delimiter);
    const { stdout } = await execFileAsync(process.execPath, [cli, "doctor"], { cwd: root, env }).catch((error: unknown) => error as { stdout: string });
    // Older versions of git get a remark.
    expect(stdout).toMatch(/[✓!] Git git version/);
    expect(stdout).toContain(`The one in this project (${path.join(bin, windows ? "codex.cmd" : "codex")}) isn't used`);
    await expect(execFileAsync(process.execPath, [cli, "host"], { cwd: root, env })).rejects.toMatchObject({ stderr: expect.stringMatching(/Neither Codex nor Claude Code is installed\. The one in this project/) });
    await expect(execFileAsync(process.execPath, [cli, "host", "--agent", "claude"], { cwd: root, env })).rejects.toMatchObject({ stderr: expect.stringMatching(/Could not run claude \(ENOENT\)\. The one in this project .* Install it or pass --agent-executable\./) });
    expect(existsSync(marker)).toBe(false);
    await rm(root, { recursive: true, force: true });
  }, 30_000);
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
      // Codex takes the mode, so the room gets as far as the missing Codex.
      await expect(run([...command, "--agent", "codex", "--agent-mode", "sandboxed", "--agent-executable", "/nonexistent/codex"]))
        .rejects.toMatchObject({ stderr: expect.stringContaining("Could not run /nonexistent/codex") });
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

describe.skipIf(process.platform === "win32")("doctor without --agent", () => {
  it("checks the agent that is installed, and says what hosting needs of the repository without failing", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "multicode-doctor-pick-"));
    const claude = path.join(base, "claude");
    await writeFile(claude, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo '2.1.341 (Claude Code)'; exit 0; fi\nexit 1\n");
    await chmod(claude, 0o755);
    const env = { ...process.env, NO_COLOR: "1", HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(base, ".gitconfig"), MULTICODE_CODEX_EXECUTABLE: path.join(base, "no-codex"), MULTICODE_CLAUDE_EXECUTABLE: claude };
    const repo = path.join(base, "repo");
    await mkdir(repo);
    const git = (...args: string[]) => execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env });
    const doctor = async () => (await execFileAsync(process.execPath, [cli, "doctor"], { cwd: repo, env }).catch((error: { stdout: string }) => error)).stdout;

    await git("init", "-q");
    let stdout = await doctor();
    expect(stdout).toContain("Claude CLI 2.1.341 (Claude Code)");
    expect(stdout).not.toContain("Codex CLI");
    expect(stdout).toMatch(/! Repository .*has no commits yet\. Make a first commit/);

    await writeFile(path.join(repo, "notes.md"), "one\n");
    await writeFile(path.join(repo, ".env.test"), "TOKEN=x\n");
    await git("add", ".");
    await git("commit", "-q", "-m", "init");
    await writeFile(path.join(repo, "notes.md"), "two\n");
    stdout = await doctor();
    expect(stdout).toMatch(/! Repository /);
    expect(stdout).toContain("Needed to host: Commit or stash all tracked and untracked changes before starting a room. Uncommitted: notes.md.");
    expect(stdout).toContain("Tracked files that look like secrets go to everyone in the room: .env.test.");
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("doctor --no-repository", () => {
  it("runs neither the folder's git filter driver nor the Codex sandbox probe, and starts the agent outside the folder", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "multicode-doctor-untrusted-"));
    const home = path.join(base, "home");
    const folder = path.join(base, "folder");
    await mkdir(home);
    await mkdir(folder);
    const marker = path.join(base, "filter-ran");
    const agentLog = path.join(base, "codex-calls");
    const executable = path.join(base, "codex");
    await writeFile(executable, `#!/bin/sh\necho "$(pwd -P) $*" >> '${agentLog}'\nif [ "$1" = --version ]; then echo 'codex-cli 0.157.0'; exit 0; fi\nif [ "$1" = login ]; then echo 'Logged in using an API key'; exit 0; fi\nexit 1\n`);
    await chmod(executable, 0o755);
    const env = { ...process.env, NO_COLOR: "1", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") };
    const git = (...args: string[]) => execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: folder, env });
    // A folder that ships its own .git, whose config maps a.txt to a clean filter that leaves a marker.
    await git("init", "-q");
    await writeFile(path.join(folder, ".gitattributes"), "*.txt filter=x\n");
    await writeFile(path.join(folder, "a.txt"), "one\n");
    await git("add", ".");
    await git("commit", "-q", "-m", "init");
    await git("config", "filter.x.clean", `sh -c 'echo ran >> "${marker}"; cat'`);
    await writeFile(path.join(folder, "a.txt"), "two\n");
    const realHome = await realpath(home);
    const doctor = (...args: string[]) => execFileAsync(process.execPath, [cli, "doctor", "--agent-executable", executable, ...args], { cwd: folder, env });

    // A relative executable still names the file beside the folder, though the probes run from home.
    const { stdout } = await execFileAsync(process.execPath, [cli, "doctor", "--agent-executable", path.join("..", "codex"), "--no-repository"], { cwd: folder, env });
    expect(stdout).toMatch(/Codex sandbox skipped: this folder is not trusted/);
    expect(stdout).toMatch(/Repository skipped: this folder is not trusted/);
    await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const calls = (await readFile(agentLog, "utf8")).trim().split("\n");
    expect(calls.join("\n")).not.toMatch(/app-server/);
    expect(calls.join("\n")).toMatch(/--version[\s\S]*login status/);
    expect(calls.map((call) => call.split(" ")[0])).toEqual(calls.map(() => realHome));

    // Without the flag the same folder's filter runs, so the fixture does reach it.
    await rm(agentLog);
    await doctor();
    expect(await readFile(marker, "utf8")).toContain("ran");
    expect(await readFile(agentLog, "utf8")).toMatch(/app-server/);

    // A relative path that means something else from home is still read from the folder, for either agent.
    await mkdir(path.join(folder, "tools"));
    await copyFile(executable, path.join(folder, "tools", "codex"));
    for (const args of [["--agent-executable", path.join("tools", "codex")], ["--agent", "codex", "--agent-executable", path.join("tools", "codex")]]) {
      const { stdout: nested } = await execFileAsync(process.execPath, [cli, "doctor", ...args, "--no-repository"], { cwd: folder, env });
      expect(nested).toMatch(/Codex CLI .*0\.157\.0/);
    }
  }, 30_000);
});

/**
 * Runs the real Codex CLI's sandbox under MultiCode's permission profile and
 * checks what sandboxed commands can and cannot touch. Opt-in: set
 * MULTICODE_BINARY_TESTS=1 (or MULTICODE_LIVE_SANDBOX=1). Skipped when no
 * `codex` can be run, and on Windows. MULTICODE_TEST_CODEX picks the binary.
 *
 * The workspace and data directories live outside os.tmpdir() and $TMPDIR
 * (under RUNNER_TEMP in CI, else ~/.cache): Codex's workspace profile makes
 * the temp directories writable roots, which would hide a broken write rule.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CodexAppServerAdapter } from "./codex.js";
import { AgentPolicy, codexRoomProfile, codexRoomProfileId, scanWorkspaceSensitivePaths } from "./policy.js";
import { codexBinary } from "./test-support/binary-agents.js";

const enabled = process.platform !== "win32" && (process.env.MULTICODE_BINARY_TESTS === "1" || process.env.MULTICODE_LIVE_SANDBOX === "1");
const codex = enabled ? codexBinary() : undefined;
const timeout = 60_000;

interface ExecResult { exitCode: number; stdout: string; stderr: string }

/** A bare JSON-RPC client for one `codex app-server --stdio`. */
function appServer(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(executable, ["app-server", ...args, "--stdio"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const stderr: string[] = [];
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr.push(chunk); });
  const pending = new Map<number, (message: { result?: Record<string, unknown>; error?: { message?: string } }) => void>();
  let nextId = 1;
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message: { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
    try { message = JSON.parse(line) as typeof message; } catch { return; }
    if (typeof message.id === "number" && pending.has(message.id)) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  const request = (method: string, params: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, (message) => message.error ? reject(new Error(`${method}: ${message.error.message ?? "failed"}\n${stderr.join("")}`)) : resolve(message.result ?? {}));
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  return {
    request,
    notify: (method: string, params: Record<string, unknown>) => { child.stdin.write(`${JSON.stringify({ method, params })}\n`); },
    stop: () => { child.kill("SIGTERM"); },
  };
}

/** A base directory outside every temp directory Codex makes writable. */
async function liveBase(): Promise<string> {
  const parent = process.env.RUNNER_TEMP?.trim() || path.join(homedir(), ".cache");
  await mkdir(parent, { recursive: true });
  const base = await realpath(await mkdtemp(path.join(parent, "multicode-live-")));
  for (const temp of [tmpdir(), process.env.TMPDIR, "/tmp", "/private/tmp"]) {
    if (!temp) continue;
    const real = await realpath(temp).catch(() => temp);
    const relative = path.relative(real, base);
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) throw new Error(`The live sandbox test must not run under ${temp}`);
  }
  return base;
}

describe.skipIf(!codex?.available)(`Codex sandbox under the MultiCode profile (${codex?.version ?? "skipped"})`, () => {
  let base: string;
  let workspace: string;
  let dataDirectory: string;
  let server: ReturnType<typeof appServer>;
  const secret = `canary-${Date.now()}`;

  const exec = async (command: string[]): Promise<ExecResult> => {
    const result = await server.request("command/exec", { command, cwd: workspace, timeoutMs: 20_000, permissionProfile: codexRoomProfileId });
    return { exitCode: Number(result.exitCode), stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  };
  const write = (file: string) => exec(["sh", "-c", "mkdir -p \"$(dirname \"$1\")\" && echo x > \"$1\"", "sh", file]);

  beforeAll(async () => {
    base = await liveBase();
    workspace = path.join(base, "workspace");
    dataDirectory = path.join(base, "home", ".multicode");
    const codexHome = path.join(base, "codex-home");
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await mkdir(path.join(workspace, "sub"), { recursive: true });
    await mkdir(path.join(workspace, "config"), { recursive: true });
    await mkdir(path.join(workspace, ".vscode"), { recursive: true });
    await mkdir(dataDirectory, { recursive: true });
    await mkdir(codexHome, { recursive: true });
    await writeFile(path.join(dataDirectory, "canary"), secret);
    await writeFile(path.join(workspace, ".env"), `TOKEN=${secret}\n`);
    await writeFile(path.join(workspace, ".env.example"), "TOKEN=\n");
    await writeFile(path.join(workspace, "sub", ".env.production"), `TOKEN=${secret}\n`);
    await writeFile(path.join(workspace, "config", ".env.custom"), `TOKEN=${secret}\n`);
    await writeFile(path.join(workspace, "id_rsa"), `${secret}\n`);
    await writeFile(path.join(workspace, "src", "a.txt"), "source\n");
    await writeFile(path.join(workspace, ".gitignore"), "config/\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });

    const policy = await AgentPolicy.create({ workspace, dataDirectory, home: path.join(base, "home") });
    const scan = await scanWorkspaceSensitivePaths(workspace);
    const profile = await codexRoomProfile({ policy, sensitiveFiles: scan.sensitiveFiles, nestedProtected: scan.nestedProtected });
    server = appServer(codex!.executable, profile.flags, workspace, { ...process.env, CODEX_HOME: codexHome });
    await server.request("initialize", { clientInfo: { name: "multicode-live", version: "0.0.0" }, capabilities: { experimentalApi: true } });
    server.notify("initialized", {});
    const listed = await server.request("permissionProfile/list", { cwd: workspace });
    expect(listed.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: codexRoomProfileId, allowed: true })]));
  }, timeout);

  afterAll(async () => {
    server?.stop();
    if (base) await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.each([
    ["the data directory canary", () => path.join(dataDirectory, "canary")],
    [".env", () => ".env"],
    ["sub/.env.production", () => "sub/.env.production"],
    ["config/.env.custom, found by the scan inside an ignored directory", () => "config/.env.custom"],
    ["id_rsa", () => "id_rsa"],
  ])("denies reading %s", async (_name, file) => {
    const result = await exec(["cat", file()]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain(secret);
  }, timeout);

  it.each([".env.example", "src/a.txt"])("allows reading %s", async (file) => {
    expect((await exec(["cat", file])).exitCode).toBe(0);
  }, timeout);

  it.each([".git/x", ".vscode/x", ".claude/x", "new.key"])("denies writing %s", async (file) => {
    const result = await write(file);
    expect(result.exitCode, result.stderr).not.toBe(0);
  }, timeout);

  it("allows writing source files", async () => {
    expect((await write("src/x")).exitCode).toBe(0);
    expect(await readdir(path.join(workspace, "src"))).toContain("x");
  }, timeout);

  it.each([["git", "status"], ["node", "--version"], ["npm", "--version"]])("keeps the toolchain working: %s %s", async (...command) => {
    const result = await exec(command);
    expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
  }, timeout);

  it("passes the adapter's self-test", async () => {
    const status = await CodexAppServerAdapter.checkSandbox({
      executable: codex!.executable,
      environment: { ...process.env, CODEX_HOME: path.join(base, "codex-home") },
      policy: { dataDirectory, home: path.join(base, "home") },
      onDiagnostic: () => undefined,
    }, workspace);
    expect(status).toEqual({ enforcement: "full", warnings: [] });
  }, timeout);
});

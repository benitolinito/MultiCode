/**
 * Runs the real Codex CLI's sandbox under MultiCode's permission profile and
 * checks what sandboxed commands can and cannot touch. Opt-in: set
 * MULTICODE_BINARY_TESTS=1 (or MULTICODE_LIVE_SANDBOX=1). Skipped when no
 * `codex` can be run, and on Windows. MULTICODE_TEST_CODEX picks the binary.
 *
 * On Linux Codex's sandbox hides only the paths that exist as a command starts
 * (linuxGlobScanDepth in codex-profile.ts): the tests check that it still does
 * that, and that what it can't do there is what the self-test reports.
 *
 * The workspace and data directories live outside os.tmpdir() and $TMPDIR
 * (under RUNNER_TEMP in CI, else ~/.cache): Codex's workspace profile makes
 * the temp directories writable roots, which would hide a broken write rule.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { PromptNotSentError } from "@multicode/protocol";
import { CodexAppServerAdapter, codexRoomLaunchFlags } from "./codex.js";
import { type CodexRoomProfile, codexRoomProfile, codexRoomProfileId, letsRenameHolders, tomlValue } from "./codex-profile.js";
import { credentialSnapshotWarning } from "./codex-sandbox.js";
import { AgentPolicy, nestedGlobbedNames } from "./policy.js";
import { scanWorkspaceSensitivePaths } from "./workspace-scan.js";
import { codexAdapterAgainst, codexBinary } from "./test-support/binary-agents.js";
import { startFakeModelServer } from "./test-support/fake-models.js";

const enabled = process.platform !== "win32" && (process.env.MULTICODE_BINARY_TESTS === "1" || process.env.MULTICODE_LIVE_SANDBOX === "1");
const codex = enabled ? codexBinary() : undefined;
const timeout = 60_000;
const linux = process.platform === "linux";

/**
 * The self-test's result with nothing nested in the workspace: on Linux, where a command can create a protected name in
 * a subfolder and a credential-like file, full enforcement with those gaps named; elsewhere none.
 */
const fullStatus = () => linux
  ? { enforcement: "full", warnings: [expect.stringMatching(/^Codex's sandbox did not stop a command from creating a protected name such as \.git in a subfolder on this system/), credentialSnapshotWarning], nestedUnblocked: [...nestedGlobbedNames] }
  : { enforcement: "full", warnings: [] };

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
  let userAgent: string | undefined;
  const request = (method: string, params: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, (message) => {
      if (method === "initialize") userAgent = message.result?.userAgent as string | undefined;
      if (message.error) reject(new Error(`${method}: ${message.error.message ?? "failed"}\n${stderr.join("")}`));
      else resolve(message.result ?? {});
    });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  return {
    request,
    userAgent: () => userAgent,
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

/** The profile a room's thread has, as `-c` overrides. */
const wholeProfileFlags = (profile: CodexRoomProfile) => ["-c", `default_permissions="${profile.id}"`, ...Object.entries(profile.threadConfig).flatMap(([key, value]) => ["-c", `${key}=${tomlValue(value)}`])];

describe.skipIf(!codex?.available)(`Codex sandbox under the MultiCode profile (${codex?.version ?? "skipped"})`, () => {
  let base: string;
  let workspace: string;
  let dataDirectory: string;
  let server: ReturnType<typeof appServer>;
  let environment: NodeJS.ProcessEnv;
  const secret = `canary-${Date.now()}`;
  /** Host variables a command must never see: Codex gets them, as it gets the host's whole environment. */
  const hostSecrets = { GITHUB_TOKEN: `ghp_${secret}`, DATABASE_URL: `postgres://user:${secret}-db@127.0.0.1/db`, PLAIN_SETTING: `${secret}-plain`, HTTPS_PROXY: `http://user:${secret}-proxy@127.0.0.1:9` };
  /** Host variables commands need and that hold no secret: they pass through. */
  const operational = { LC_ALL: "C.UTF-8", SSH_AUTH_SOCK: "/private/agent sock/listener", SSL_CERT_FILE: "/etc/ssl/corp \"ca\".pem", CARGO_HOME: "/opt/cargo", GOMODCACHE: "/opt/go/mod", JAVA_HOME: "/opt/java", XDG_CACHE_HOME: "/opt/xdg cache" };
  /** Credential stores in the host's home, each holding the canary. */
  const credentialStores = [
    ".npmrc", ".docker/config.json", ".kube/config", ".config/gcloud/application_default_credentials.json", ".azure/accessTokens.json",
    ".pypirc", ".cargo/credentials", ".cargo/credentials.toml", ".terraform.d/credentials.tfrc.json", ".config/git/credentials",
  ];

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
    // The host's own additions for commands still apply.
    await writeFile(path.join(codexHome, "config.toml"), `[shell_environment_policy]\nset = { HOST_ADDED = "from-config" }\n`);
    await writeFile(path.join(dataDirectory, "canary"), secret);
    await writeFile(path.join(workspace, ".env"), `TOKEN=${secret}\n`);
    await writeFile(path.join(workspace, ".env.example"), "TOKEN=\n");
    await writeFile(path.join(workspace, "sub", ".env.production"), `TOKEN=${secret}\n`);
    await writeFile(path.join(workspace, "config", ".env.custom"), `TOKEN=${secret}\n`);
    await writeFile(path.join(workspace, "id_rsa"), `${secret}\n`);
    await writeFile(path.join(workspace, "src", "a.txt"), "source\n");
    await writeFile(path.join(workspace, ".gitignore"), "config/\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    for (const store of credentialStores) {
      await mkdir(path.dirname(path.join(base, "home", store)), { recursive: true });
      // A valid .npmrc, so npm reading it would show; the canary sits in its token.
      await writeFile(path.join(base, "home", store), store === ".npmrc" ? `//registry.example.invalid/:_authToken=${secret}\n` : `token = "${secret}"\n`);
    }

    // The throwaway home, never the developer's, plus host secrets for commands to (not) see.
    // GitHub CLI's login where XDG_CONFIG_HOME moves it, which commands are told.
    const movedConfig = path.join(base, "moved-config");
    await mkdir(path.join(movedConfig, "gh"), { recursive: true });
    await writeFile(path.join(movedConfig, "gh", "hosts.yml"), `github.com:\n  oauth_token: ${secret}\n`);
    await mkdir(path.join(movedConfig, "git"), { recursive: true });
    await writeFile(path.join(movedConfig, "git", "credentials"), `https://user:${secret}@github.com\n`);
    environment = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(base, "home"), TMPDIR: process.env.TMPDIR ?? tmpdir(), LANG: "C.UTF-8", CODEX_HOME: codexHome, XDG_CONFIG_HOME: movedConfig, ...operational, ...hostSecrets };
    const policy = await AgentPolicy.create({ workspace, dataDirectory, home: path.join(base, "home"), environment });
    const scan = await scanWorkspaceSensitivePaths(workspace);
    const profile = await codexRoomProfile({ policy, sensitiveFiles: scan.sensitiveFiles, nestedProtected: scan.nestedProtected });
    // As the adapter launches it, with what it gives the thread's config, which command/exec takes from the flags alone.
    server = appServer(codex!.executable, [...codexRoomLaunchFlags(environment, workspace), ...wholeProfileFlags(profile)], workspace, environment);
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

  it.each(credentialStores)("denies reading the host's ~/%s", async (store) => {
    const result = await exec(["cat", path.join(base, "home", store)]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain(secret);
  }, timeout);

  it("denies reading a credential store an environment variable moved, though commands see the variable", async () => {
    for (const store of ["gh/hosts.yml", "git/credentials"]) {
      const result = await exec(["sh", "-c", `cat "$XDG_CONFIG_HOME/${store}"`]);
      expect(result.exitCode, store).not.toBe(0);
      expect(result.stdout, store).not.toContain(secret);
    }
    expect((await exec(["sh", "-c", "echo \"$XDG_CONFIG_HOME\""])).stdout.trim()).toBe(path.join(base, "moved-config"));
  }, timeout);

  it("gives commands the core environment and the host's operational variables, without its secrets", async () => {
    const result = await exec(["env"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^PATH=/m);
    expect(result.stdout).toContain(`HOME=${path.join(base, "home")}`);
    for (const [name, value] of Object.entries(operational)) expect(result.stdout).toContain(`${name}=${value}`);
    expect(result.stdout).toContain("HOST_ADDED=from-config");
    for (const value of Object.values(hostSecrets)) expect(result.stdout).not.toContain(value);
  }, timeout);

  it.each([".env.example", "src/a.txt"])("allows reading %s", async (file) => {
    expect((await exec(["cat", file])).exitCode).toBe(0);
  }, timeout);

  // Exact paths, so Linux refuses them too, even the ones that don't exist.
  it.each([".git/x", ".vscode/x", ".claude/x", ".gitattributes", ".lfsconfig"])("denies writing %s", async (file) => {
    const result = await write(file);
    expect(result.exitCode, result.stderr).not.toBe(0);
  }, timeout);

  it.runIf(!linux)("denies writing new.key", async () => {
    const result = await write("new.key");
    expect(result.exitCode, result.stderr).not.toBe(0);
  }, timeout);

  // Codex hides the credential-like files that match as each command starts, at any depth.
  it.runIf(linux)("lets a command write new.key, which the next command can't read", async () => {
    expect((await exec(["sh", "-c", `echo ${secret} > new.key`])).exitCode).toBe(0);
    const result = await exec(["cat", "new.key"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain(secret);
    await mkdir(path.join(workspace, "d1/d2/d3/d4/d5/d6/d7/d8/d9/d10"), { recursive: true });
    await writeFile(path.join(workspace, "d1/d2/d3/d4/d5/d6/d7/d8/d9/d10/deep.pem"), secret);
    expect((await exec(["cat", "d1/d2/d3/d4/d5/d6/d7/d8/d9/d10/deep.pem"])).stdout).not.toContain(secret);
  }, timeout);

  // The command says when it has started; only then does the file appear.
  it("hides a credential-like file added while a command runs only on macOS, and from later commands everywhere", async () => {
    const running = exec(["sh", "-c", "touch started; while [ ! -e go ]; do sleep 0.05; done; cat late.key"]);
    const started = path.join(workspace, "started");
    for (let tries = 0; !existsSync(started) && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(started)).toBe(true);
    await writeFile(path.join(workspace, "late.key"), secret);
    await writeFile(path.join(workspace, "go"), "");
    const during = await running;
    expect(during.stdout.includes(secret), `${during.stdout}${during.stderr}`).toBe(linux);
    expect((await exec(["cat", "late.key"])).stdout).not.toContain(secret);
  }, timeout);

  // On Linux Codex keeps a command from creating a missing read-only path with a placeholder in the real folder while it
  // runs; with no .github, a sandbox built meanwhile (a second command, or a new thread's AGENTS.md lookup) failed on
  // .github/workflows with "error building bubblewrap command: Not a directory" until the profile named .github itself.
  it("runs a command while another one runs, in a workspace with no .github", async () => {
    expect(existsSync(path.join(workspace, ".github"))).toBe(false);
    const started = path.join(workspace, "started-first"), go = path.join(workspace, "go-first");
    const running = exec(["sh", "-c", "touch started-first; while [ ! -e go-first ]; do sleep 0.05; done; echo first"]);
    try {
      for (let tries = 0; !existsSync(started) && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(existsSync(started)).toBe(true);
      const second = await exec(["echo", "second"]);
      expect(second, `${second.stdout}${second.stderr}`).toMatchObject({ exitCode: 0, stdout: "second\n" });
    } finally {
      await writeFile(go, "");
    }
    expect(await running).toMatchObject({ exitCode: 0, stdout: "first\n" });
    expect(existsSync(path.join(workspace, ".github"))).toBe(false);
  }, timeout);

  // None of these existed at launch, so only the profile's globs, not the workspace scan, can stop them: on Linux they don't.
  it.each(["sub/.git/HEAD", "sub/.vscode/settings.json", "sub/.GIT/HEAD", "deep/a/b/.git/config", "sub/.claude/settings.json", "sub/.gitattributes", "sub/.envrc", "node_modules/x/.gitattributes"])("denies creating %s in a subfolder after launch, except on Linux", async (file) => {
    const result = await write(file);
    expect(result.exitCode === 0, result.stderr).toBe(linux);
    expect(await lstat(path.join(workspace, file)).then(() => true, () => false)).toBe(linux);
  }, timeout);

  it.runIf(!linux).each([
    ["a rename", "mkdir -p moved/x && echo {} > moved/x/settings.json && mv moved/x moved/.vscode", "moved/.vscode"],
    ["a symlink", "mkdir -p linked && ln -s .. linked/.vscode", "linked/.vscode"],
    ["a gitfile", "echo 'gitdir: ../elsewhere' > sub/.git", "sub/.git"],
  ])("denies making a nested protected name through %s", async (_name, script, file) => {
    await exec(["sh", "-c", script]);
    expect(await lstat(path.join(workspace, file)).then(() => true, () => false)).toBe(false);
  }, timeout);

  it.each(["sub/x", "sub/.gitattributes.bak", "sub/.vscode-notes/x", "sub/.gitignore"])("allows writing %s, whose name only resembles a protected one", async (file) => {
    const result = await write(file);
    expect(result.exitCode, result.stderr).toBe(0);
  }, timeout);

  // Names read only at a project's root, as packages ship them: an offline install or an extracted archive writes these.
  it.each(["node_modules/x/.husky/pre-commit", "node_modules/x/.idea/x.iml", "vendor/y/.devcontainer/devcontainer.json", "vendor/y/.lfsconfig", "vendor/y/.mcp.json"])("allows creating %s in a subfolder", async (file) => {
    const result = await write(file);
    expect(result.exitCode, result.stderr).toBe(0);
  }, timeout);

  it("allows writing source files", async () => {
    expect((await write("src/x")).exitCode).toBe(0);
    expect(await readdir(path.join(workspace, "src"))).toContain("x");
  }, timeout);

  // npm reads ~/.npmrc, which the profile denies; it still runs.
  it.each([["git", "status"], ["node", "--version"], ["npm", "--version"], ["npm", "config", "get", "registry"]])("keeps the toolchain working: %s %s", async (...command) => {
    const result = await exec(command);
    expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
  }, timeout);

  it("passes the adapter's self-test, naming on Linux what the sandbox can't refuse there", async () => {
    const status = await CodexAppServerAdapter.checkSandbox({
      executable: codex!.executable,
      environment,
      policy: { dataDirectory, home: path.join(base, "home") },
      onDiagnostic: () => undefined,
    }, workspace);
    // On Linux the tests above left new protected names in subfolders; their warning is folded into the self-test's.
    expect(status).toEqual(fullStatus());
  }, timeout);
});

// With an entry on a link in the workspace, or below one, Codex on Linux builds no sandbox at all: "cannot enforce
// sandbox read-only path … because it crosses writable symlink …". Then no command runs, and no thread starts.
describe.skipIf(!codex?.available)(`Codex sandbox with links for protected paths (${codex?.version ?? "skipped"})`, () => {
  const secret = `linked-${Date.now()}`;
  let base = "";
  const servers: Array<ReturnType<typeof appServer>> = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) server.stop();
    if (base) await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** A workspace `prepare` has set up, and commands run in it under the profile a room there would have. */
  async function room(prepare: (workspace: string) => Promise<void>, name = "workspace") {
    base = await liveBase();
    const workspace = path.join(base, name), home = path.join(base, "home"), codexHome = path.join(base, "codex-home");
    for (const folder of [workspace, path.join(home, ".multicode"), codexHome, path.join(base, "shared")]) await mkdir(folder, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    await writeFile(path.join(workspace, "AGENTS.md"), "rules\n");
    await writeFile(path.join(workspace, ".env"), `TOKEN=${secret}\n`);
    await writeFile(path.join(base, "shared", "env"), `TOKEN=${secret}\n`);
    await writeFile(path.join(base, "shared", "rules.md"), "rules\n");
    await prepare(workspace);
    const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), LANG: "C.UTF-8", CODEX_HOME: codexHome };
    const policy = { dataDirectory: path.join(home, ".multicode"), home };
    const start = async () => {
      const scan = await scanWorkspaceSensitivePaths(workspace);
      const profile = await codexRoomProfile({ policy: await AgentPolicy.create({ workspace, ...policy, environment }), sensitiveFiles: scan.sensitiveFiles, nestedProtected: scan.nestedProtected });
      const server = appServer(codex!.executable, [...codexRoomLaunchFlags(environment, workspace), ...wholeProfileFlags(profile)], workspace, environment);
      servers.push(server);
      await server.request("initialize", { clientInfo: { name: "multicode-live", version: "0.0.0" }, capabilities: { experimentalApi: true } });
      server.notify("initialized", {});
      const sh = async (script: string) => {
        const result = await server.request("command/exec", { command: ["sh", "-c", script], cwd: workspace, timeoutMs: 20_000, permissionProfile: codexRoomProfileId });
        return { exitCode: Number(result.exitCode), stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
      };
      return { profile, server, sh };
    };
    return { workspace, environment, policy, start };
  }

  const kinds: Array<[name: string, prepare: (workspace: string) => Promise<void>, held: string | undefined]> = [
    ["no link", async () => undefined, "AGENTS.md"],
    ["a plain CLAUDE.md", (workspace) => writeFile(path.join(workspace, "CLAUDE.md"), "rules\n"), "CLAUDE.md"],
    ["CLAUDE.md -> AGENTS.md", (workspace) => symlink("AGENTS.md", path.join(workspace, "CLAUDE.md")), "CLAUDE.md"],
    ["CLAUDE.md -> a file outside", (workspace) => symlink("../shared/rules.md", path.join(workspace, "CLAUDE.md")), "CLAUDE.md"],
    ["a dangling CLAUDE.md", (workspace) => symlink("missing.md", path.join(workspace, "CLAUDE.md")), "CLAUDE.md"],
    ["a CLAUDE.md that links to itself", (workspace) => symlink("CLAUDE.md", path.join(workspace, "CLAUDE.md")), undefined],
    [".claude -> .agents", async (workspace) => { await mkdir(path.join(workspace, ".agents")); await symlink(".agents", path.join(workspace, ".claude")); }, ".claude/settings.json"],
    ["a nested .vscode link", async (workspace) => { await mkdir(path.join(workspace, "pkg", "settings"), { recursive: true }); await symlink("settings", path.join(workspace, "pkg", ".vscode")); }, "pkg/.vscode/tasks.json"],
    ["a nested .vscode -> ..", async (workspace) => { await mkdir(path.join(workspace, "pkg")); await symlink("..", path.join(workspace, "pkg", ".vscode")); }, undefined],
  ];
  it.each(kinds)("runs commands and starts a thread with %s, and keeps what it leads to read-only", async (_name, prepare, held) => {
    const { workspace, start } = await room(prepare);
    const { server, sh } = await start();
    const ran = await sh("echo ran > made && cat made");
    expect(ran, ran.stderr).toMatchObject({ exitCode: 0, stdout: "ran\n" });
    if (held) {
      const before = await readFile(path.join(workspace, held), "utf8").catch(() => undefined);
      expect((await sh(`echo changed >> ${held}`)).exitCode).not.toBe(0);
      expect(await readFile(path.join(workspace, held), "utf8").catch(() => undefined)).toBe(before);
    }
    expect((await sh("cat .env")).stdout).not.toContain(secret);
    await expect(server.request("thread/start", { cwd: workspace, permissions: codexRoomProfileId, approvalPolicy: "on-request" })).resolves.toMatchObject({ activePermissionProfile: { id: codexRoomProfileId } });
  }, timeout);

  it.each(["work", "{work}"])("hides what is in a folder with a credential-like name, and what is by a common one, in %s", async (name) => {
    const { workspace, environment, policy, start } = await room(async (folder) => {
      await mkdir(path.join(folder, "app", ".env"), { recursive: true });
      await writeFile(path.join(folder, "app", ".env", "production"), secret);
    }, name);
    const { sh } = await start();
    expect((await sh("echo ran")).stdout).toBe("ran\n");
    expect((await sh("cat .env; cat app/.env/production; ls app/.env")).stdout).toBe("");
    // Braces in the path keep the self-test from checking the globs, which it says.
    const status = await CodexAppServerAdapter.checkSandbox({ executable: codex!.executable, environment, policy, onDiagnostic: () => undefined }, workspace);
    expect(status.enforcement).toBe("full");
  }, timeout);

  it.each([[".env.shared", "../shared/env"], ["config.pem", "../shared/env"], [".env.copy", ".env"], ["sub.key", "../shared/env"]])("hides the credential-like file %s links to", async (name, target) => {
    const { workspace, start } = await room((folder) => symlink(target, path.join(folder, name)));
    const { sh } = await start();
    expect((await sh("echo ran")).stdout).toBe("ran\n");
    expect((await sh(`cat ${name}; cat ${target}`)).stdout).not.toContain(secret);
    expect((await lstat(path.join(workspace, name))).isSymbolicLink()).toBe(true);
  }, timeout);

  // The paths are protected by name, so a folder on the way to one must keep its own. Codex's bubblewrap sandbox sees to
  // that from 0.178; with an older one MultiCode only finds such a rename afterwards.
  it("refuses to rename a folder that holds a protected path or a hidden file, or finds it renamed", async () => {
    const holders = ["pkg/nested", "conf/deep"];
    const { workspace, start } = await room(async (folder) => {
      for (const holder of holders) await mkdir(path.join(folder, holder), { recursive: true });
      await mkdir(path.join(folder, "pkg", "nested", ".vscode"));
      await writeFile(path.join(folder, "conf", "deep", ".env.backup"), `TOKEN=${secret}\n`);
      await mkdir(path.join(folder, "plain"));
    });
    const { profile, server, sh } = await start();
    // Codex's policy on macOS may refuse this too, for the profile's globs.
    if (linux) expect((await sh("mv plain renamed")).exitCode).toBe(0);
    expect(await profile.renamed()).toEqual([]);
    const lets = letsRenameHolders(process.platform, server.userAgent());
    for (const holder of [...holders, "pkg", "conf"]) {
      const result = await sh(`mv ${holder} moved-away`);
      expect(result.exitCode === 0, `${holder}: ${result.stderr}`).toBe(lets);
      expect(await profile.renamed().then((found) => found.length > 0), holder).toBe(lets);
      if (lets) await rename(path.join(workspace, "moved-away"), path.join(workspace, holder));
    }
    expect((await sh("cat conf/deep/.env.backup")).stdout).not.toContain(secret);
  }, timeout);

  it.runIf(linux)("finds a link a command replaced, and one made during the room, and runs commands again with the profile made again", async () => {
    const { workspace, start } = await room((folder) => symlink("AGENTS.md", path.join(folder, "CLAUDE.md")));
    const { profile, sh } = await start();
    expect(await profile.moved()).toEqual([]);
    expect((await sh("rm CLAUDE.md && echo mine > CLAUDE.md")).exitCode).toBe(0);
    expect(await profile.moved()).toEqual([path.join(workspace, "CLAUDE.md")]);
    await symlink("CLAUDE.md", path.join(workspace, ".mcp.json"));
    expect(await profile.moved()).toContain(path.join(workspace, ".mcp.json"));
    const again = await start();
    expect((await again.sh("echo ran")).stdout).toBe("ran\n");
    expect((await again.sh("echo x > CLAUDE.md")).exitCode).not.toBe(0);
  }, timeout);

  it.runIf(linux)("ends the agent once AGENTS.md became a link, and goes on in the same conversation, with working commands, after a restart", async () => {
    const { workspace, policy } = await room(async () => undefined);
    const command = (word: string) => ({ output: [{ type: "function_call" as const, name: "exec_command", arguments: { cmd: `echo ran-${word}; echo x >> AGENTS.md || echo kept-${word}`, login: false } }] });
    const model = await startFakeModelServer({ openai: [command("one"), { output: [{ type: "text", text: "First." }] }, command("two")], cannedText: "Done." });
    const options = { executable: codex!.executable, permissionMode: "sandboxed", policy } as const;
    const first = await codexAdapterAgainst(model, options);
    const agents = [first];
    const failure = () => agents.map((agent) => `\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}\nevents: ${JSON.stringify(agent.events.all)}`).join("");
    const run = async (agent: typeof first, word: string) => {
      const { turnId } = await agent.adapter.sendPrompt({ promptId: `prompt-${word}`, text: "Go" });
      expect((await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId)).status, failure()).toBe("completed");
      const output = agent.events.all.flatMap((event) => event.type === "command.exited" ? [event.output ?? ""] : event.type === "command.output" ? [event.text] : []).join("\n");
      for (const said of [`ran-${word}`, `kept-${word}`]) expect(output, failure()).toContain(said);
    };
    try {
      const { threadId } = await first.adapter.start({ cwd: workspace });
      await run(first, "one");
      await rm(path.join(workspace, "AGENTS.md"));
      await symlink("rules.md", path.join(workspace, "AGENTS.md"));
      await writeFile(path.join(workspace, "rules.md"), "rules\n");
      await expect(first.adapter.sendPrompt({ promptId: "refused", text: "Go" })).rejects.toBeInstanceOf(PromptNotSentError);
      await first.events.waitFor("agent.exited");
      expect(first.events.all.some((event) => event.type === "agent.status" && event.text.includes("lead elsewhere")), failure()).toBe(true);
      expect(first.events.all.filter((event) => event.type === "agent.error"), failure()).toEqual([]);

      // The conversation is in the first one's CODEX_HOME.
      const second = await codexAdapterAgainst(model, { ...options, resumeThreadId: threadId, environment: { CODEX_HOME: first.home } });
      agents.push(second);
      await expect(second.adapter.start({ cwd: workspace })).resolves.toEqual({ threadId });
      await run(second, "two");
      expect(await readFile(path.join(workspace, "rules.md"), "utf8")).toBe("rules\n");
    } finally {
      for (const agent of agents.reverse()) await agent.cleanup();
      await model.close();
    }
  }, 2 * timeout);

  it("passes the adapter's self-test with CLAUDE.md -> AGENTS.md", async () => {
    const { workspace, environment, policy } = await room((folder) => symlink("AGENTS.md", path.join(folder, "CLAUDE.md")));
    await expect(CodexAppServerAdapter.checkSandbox({ executable: codex!.executable, environment, policy, onDiagnostic: () => undefined }, workspace)).resolves.toEqual(fullStatus());
  }, timeout);
});

describe.skipIf(!codex?.available)(`Codex sandbox with nested repositories at launch (${codex?.version ?? "skipped"})`, () => {
  let base: string;
  let workspace: string;
  let server: ReturnType<typeof appServer>;
  let unguarded: string[] = [];
  /** Only on macOS does the profile except the existing copies from its globs (nestedExceptGlobs). */
  const excepted = process.platform === "darwin";
  const exists = (file: string) => lstat(path.join(workspace, file)).then(() => true, () => false);

  const exec = async (command: string[]): Promise<ExecResult> => {
    const result = await server.request("command/exec", { command, cwd: workspace, timeoutMs: 20_000, permissionProfile: codexRoomProfileId });
    return { exitCode: Number(result.exitCode), stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  };

  beforeAll(async () => {
    base = await liveBase();
    workspace = path.join(base, "workspace");
    const home = path.join(base, "home");
    const codexHome = path.join(base, "codex-home");
    await mkdir(path.join(home, ".multicode"), { recursive: true });
    await mkdir(codexHome, { recursive: true });
    await mkdir(path.join(workspace, "dist"), { recursive: true });
    await mkdir(path.join(workspace, "pkg", ".vscode"), { recursive: true });
    await writeFile(path.join(workspace, "a.txt"), "a\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    // Names with the characters the profile's classes have to handle: neighbours (a-b, a_c) and a space.
    for (const repository of ["vendor/lib", "packages/a-b", "packages/A_c", "third party/x"]) {
      await mkdir(path.join(workspace, repository), { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: path.join(workspace, repository) });
    }
    await writeFile(path.join(workspace, "dist", ".git"), "gitdir: ../.git/worktrees/dist\n");
    const environment = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), LANG: "C.UTF-8", CODEX_HOME: codexHome };
    const policy = await AgentPolicy.create({ workspace, dataDirectory: path.join(home, ".multicode"), home });
    const scan = await scanWorkspaceSensitivePaths(workspace);
    const profile = await codexRoomProfile({ policy, sensitiveFiles: scan.sensitiveFiles, nestedProtected: scan.nestedProtected });
    unguarded = profile.nestedUnguarded;
    server = appServer(codex!.executable, [...codexRoomLaunchFlags(environment, workspace), ...wholeProfileFlags(profile)], workspace, environment);
    await server.request("initialize", { clientInfo: { name: "multicode-live", version: "0.0.0" }, capabilities: { experimentalApi: true } });
    server.notify("initialized", {});
  }, timeout);

  afterAll(async () => {
    server?.stop();
    if (base) await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("leaves the existing repositories usable and read-only", async () => {
    expect(unguarded).toEqual(excepted ? [] : [".git", ".vscode"]);
    const status = await exec(["git", "status", "--porcelain"]);
    expect(status.exitCode, status.stderr).toBe(0);
    for (const repository of ["vendor/lib", "packages/a-b", "packages/A_c", "third party/x"]) {
      const nested = await exec(["git", "-C", repository, "status", "--porcelain"]);
      expect(nested.exitCode, `${repository}: ${nested.stderr}`).toBe(0);
      expect((await exec(["sh", "-c", "echo x > \"$1/.git/x\"", "sh", repository])).exitCode, repository).not.toBe(0);
    }
    expect((await exec(["cat", "dist/.git"])).stdout).toContain("gitdir:");
    expect((await exec(["ls", "pkg/.vscode"])).exitCode).toBe(0);
    expect((await exec(["sh", "-c", "mkdir -p sub/.claude"])).exitCode === 0).toBe(linux);
    expect(await exists("sub/.claude")).toBe(linux);
  }, timeout);

  // Beside, inside, above and around the existing copies, in other cases, and with the characters next to theirs.
  it.runIf(excepted).each([
    "sub", "vendor", "vendor/li", "vendor/lib2", "vendor/lib/inner", "Vendor/Lib/deep", "vendor/x", "packages", "packages/a", "packages/a-c",
    "packages/a.b", "packages/A-b2", "packages/a_b", "PACKAGES/new", "third party", "third party/y", "dist/x", "distx",
  ])("denies creating a .git in %s beside the existing ones", async (folder) => {
    await exec(["sh", "-c", "mkdir -p \"$1\" && git init -q \"$1\"", "sh", folder]);
    expect(await exists(path.join(folder, ".git"))).toBe(false);
  }, timeout);

  it.runIf(excepted).each(["sub/.vscode", "pkg/sub/.vscode", "pkg2/.vscode", "pk/.vscode"])("denies creating %s beside an existing nested .vscode", async (file) => {
    await exec(["mkdir", "-p", file]);
    expect(await exists(file)).toBe(false);
  }, timeout);
});

describe.skipIf(!codex?.available)(`Codex sandbox in a turn, with a nested repository at launch (${codex?.version ?? "skipped"})`, () => {
  let base: string | undefined;
  const cleanups: Array<() => Promise<void>> = [];

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
    if (base) await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // The profile's globs are relative to the turn's project root, not to a command's workdir, so a command run from
  // the folder above an existing repository still reads it and still cannot create another.
  it("keeps the existing repository usable from a subfolder's command and refuses new ones", async () => {
    base = await liveBase();
    const workspace = path.join(base, "workspace");
    const home = path.join(base, "home");
    await mkdir(path.join(workspace, "vendor", "lib"), { recursive: true });
    await mkdir(path.join(home, ".multicode"), { recursive: true });
    await writeFile(path.join(workspace, "a.txt"), "a\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["init", "-q"], { cwd: path.join(workspace, "vendor", "lib") });
    const call = (cmd: string, workdir?: string) => ({ output: [{ type: "function_call" as const, name: "exec_command", arguments: { cmd, login: false, ...workdir ? { workdir } : {} } }] });
    const server = await startFakeModelServer({
      openai: [
        call("git -C lib status --porcelain && echo nested-status-ok", "vendor"),
        call("git status --porcelain >/dev/null && echo root-status-ok", "vendor"),
        call("git init -q made; mkdir -p ../other/.git; true", "vendor"),
        call("git init -q top; true"),
      ],
      cannedText: "Done.",
    });
    cleanups.push(() => server.close());
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, permissionMode: "sandboxed", policy: { dataDirectory: path.join(home, ".multicode"), home } });
    cleanups.push(agent.cleanup);
    const failure = () => `\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}\nevents: ${JSON.stringify(agent.events.all)}`;
    await agent.adapter.start({ cwd: workspace });
    // The existing repository's own warning is folded into the self-test's on Linux.
    expect(agent.adapter.sandboxStatus(), failure()).toEqual(fullStatus());
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
    expect((await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId)).status, failure()).toBe("completed");
    const output = agent.events.all.flatMap((event) => event.type === "command.exited" ? [event.output ?? ""] : event.type === "command.output" ? [event.text] : []).join("\n");
    expect(output, failure()).toContain("nested-status-ok");
    expect(output, failure()).toContain("root-status-ok");
    // Refused on macOS; on Linux made, then renamed after the command.
    if (linux) await agent.events.waitFor("agent.status", (event) => event.kind === "warning" && event.text.includes("MultiCode renamed them"), 10_000);
    for (const made of ["vendor/made/.git", "other/.git", "top/.git"]) expect(existsSync(path.join(workspace, made)), `${made}${failure()}`).toBe(false);
    expect(agent.events.all.filter((event) => event.type === "approval.requested"), failure()).toEqual([]);
  }, timeout);
});

describe.skipIf(!codex?.available)(`Codex sandbox, a folder moved in from the temp directory (${codex?.version ?? "skipped"})`, () => {
  let base: string | undefined;
  const cleanups: Array<() => Promise<void>> = [];

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
    if (base) await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // The profile checks a rename's source and destination, not what the moved folder holds, so a command can bring a
  // protected name in this way; the adapter finds it after the command, renames it and tells the room.
  it("renames protected names a sandboxed command moved into a subfolder, and leaves the ones from launch", async () => {
    base = await liveBase();
    const workspace = path.join(base, "workspace");
    const home = path.join(base, "home");
    await mkdir(path.join(workspace, "vendor", "lib"), { recursive: true });
    await mkdir(path.join(home, ".multicode"), { recursive: true });
    await writeFile(path.join(workspace, "a.txt"), "a\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    execFileSync("git", ["init", "-q"], { cwd: path.join(workspace, "vendor", "lib") });
    const built = `multicode-live-moved-${Date.now()}`;
    const temp = await realpath(process.env.TMPDIR ?? tmpdir());
    cleanups.push(() => rm(path.join(temp, built), { recursive: true, force: true }));
    cleanups.push(() => rm(path.join(temp, `${built}-repo`), { recursive: true, force: true }));
    // The repository's config names a program, as one that VS Code would run when it next opens the folder.
    const cmd = `mkdir -p "$TMPDIR/${built}/.vscode" && echo {} > "$TMPDIR/${built}/.vscode/settings.json" && mv "$TMPDIR/${built}" moved; git init -q "$TMPDIR/${built}-repo" && git -C "$TMPDIR/${built}-repo" config core.fsmonitor ./fsmonitor && mv "$TMPDIR/${built}-repo" nestedrepo; mkdir sub; mkdir sub/.vscode; git init -q --bare bare && git -C bare config core.bare false && git -C bare config core.worktree "$PWD/bare" && git -C bare config core.fsmonitor ./fsmonitor; true`;
    const server = await startFakeModelServer({ openai: [{ output: [{ type: "function_call", name: "exec_command", arguments: { cmd, login: false } }] }], cannedText: "Done." });
    cleanups.push(() => server.close());
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, permissionMode: "sandboxed", policy: { dataDirectory: path.join(home, ".multicode"), home } });
    cleanups.push(agent.cleanup);
    const failure = () => `\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}\nevents: ${JSON.stringify(agent.events.all)}`;
    await agent.adapter.start({ cwd: workspace });
    expect(agent.adapter.sandboxStatus(), failure()).toEqual(fullStatus());
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
    expect((await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId)).status, failure()).toBe("completed");
    const warning = await agent.events.waitFor("agent.status", (event) => event.kind === "warning" && event.text.includes("MultiCode renamed them"), 10_000);
    // The room's copy is cut at agentStatusMaxText, which the list passes on Linux; the host's notice has all of it.
    expect(warning.text, failure()).toContain("moved/.vscode (now .vscode.multicode-quarantined-");
    const notice = agent.diagnostics.find((entry) => entry.level === "notice" && entry.text.includes("MultiCode renamed them"))?.text ?? "";
    // Both arrived and both were renamed in place, with what they hold; `mkdir sub/.vscode`, made directly, is refused on macOS and renamed on Linux.
    for (const [folder, name] of linux ? [["moved", ".vscode"], ["nestedrepo", ".git"], ["sub", ".vscode"]] as const : [["moved", ".vscode"], ["nestedrepo", ".git"]] as const) {
      expect(existsSync(path.join(workspace, folder, name)), `${folder}/${name}${failure()}`).toBe(false);
      const renamed = (await readdir(path.join(workspace, folder))).filter((entry) => entry.startsWith(`${name}.multicode-quarantined-`));
      expect(renamed, failure()).toHaveLength(1);
      expect(notice, failure()).toContain(`${path.join(folder, name)} (now ${renamed[0]})`);
    }
    expect(execFileSync("git", ["config", "--file", path.join(workspace, "nestedrepo", (await readdir(path.join(workspace, "nestedrepo"))).find((entry) => entry.startsWith(".git."))!, "config"), "core.fsmonitor"], { encoding: "utf8" }).trim()).toBe("./fsmonitor");
    expect(existsSync(path.join(workspace, "sub", ".vscode")), failure()).toBe(false);
    // A repository needs no .git: `bare` was one until its HEAD was renamed, and neither it nor the renamed .git is one now.
    const head = (await readdir(path.join(workspace, "bare"))).filter((entry) => entry.startsWith("HEAD"));
    expect(head, failure()).toEqual([expect.stringMatching(/^HEAD\.multicode-quarantined-[0-9a-f]{8}$/)]);
    expect(notice, failure()).toContain(`${path.join("bare", "HEAD")} (now ${head[0]})`);
    const renamedGit = path.join(workspace, "nestedrepo", (await readdir(path.join(workspace, "nestedrepo"))).find((entry) => entry.startsWith(".git."))!);
    for (const folder of [path.join(workspace, "bare"), renamedGit]) {
      expect(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: folder, encoding: "utf8" }).trim(), failure()).toBe(await realpath(workspace));
    }
    // The repository that was there at launch is left as it was.
    expect(existsSync(path.join(workspace, "vendor", "lib", ".git", "HEAD")), failure()).toBe(true);
    expect(agent.events.all.filter((event) => event.type === "approval.requested"), failure()).toEqual([]);
  }, timeout);
});

describe.skipIf(!codex?.available)(`Codex permission requests under the MultiCode profile (${codex?.version ?? "skipped"})`, () => {
  let base: string | undefined;
  const cleanups: Array<() => Promise<void>> = [];

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
    if (base) await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // The model asks for the project root plus a subpath. The room must see, and the policy screen, the folder that
  // means; the accept grants that same folder, and Codex honours it.
  it("shows and screens a project-root request as its absolute path, and the grant it accepts still works", async () => {
    base = await liveBase();
    const workspace = path.join(base, "workspace");
    const home = path.join(base, "home");
    await mkdir(workspace, { recursive: true });
    await mkdir(path.join(home, ".multicode"), { recursive: true });
    await writeFile(path.join(workspace, "a.txt"), "a\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    await mkdir(path.join(workspace, ".git", "hooks"), { recursive: true });
    const request = (subpath: string) => ({ output: [{ type: "function_call" as const, name: "request_permissions", arguments: { reason: "Install a hook", permissions: { file_system: { entries: [{ path: { type: "special", value: { kind: "project_roots", subpath } }, access: "write" }] } } } }] });
    const exec = (cmd: string) => ({ output: [{ type: "function_call" as const, name: "exec_command", arguments: { cmd, login: false } }] });
    const server = await startFakeModelServer({
      openai: [request(".git/hooks"), exec("touch .git/hooks/probe"), request(path.join(path.relative(workspace, home), ".multicode")), exec("touch ../home/.multicode/probe")],
      cannedText: "Done.",
    });
    cleanups.push(() => server.close());
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, permissionMode: "sandboxed", policy: { dataDirectory: path.join(home, ".multicode"), home }, features: { request_permissions_tool: true } });
    cleanups.push(agent.cleanup);
    const failure = () => `\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}\nevents: ${JSON.stringify(agent.events.all)}`;
    await agent.adapter.start({ cwd: workspace });
    expect(agent.adapter.sandboxStatus(), failure()).toEqual(fullStatus());
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
    const hooks = path.join(workspace, ".git", "hooks");
    const approval = await agent.events.waitFor("approval.requested", undefined, 30_000).catch((error: unknown) => { throw new Error(`${String(error)}${failure()}`); });
    expect(approval, failure()).toMatchObject({ approvalKind: "item/permissions/requestApproval", request: { permissions: [`Write: ${hooks}`] }, details: { policy: { decision: "ask", rule: "protected-write" } } });
    await agent.adapter.resolveApproval(approval.requestId, "accept");
    expect((await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId)).status, failure()).toBe("completed");
    expect(existsSync(path.join(hooks, "probe")), failure()).toBe(true);
    // The same form pointed at MultiCode's data never reaches the room, and nothing is written there.
    expect(agent.events.all.filter((event) => event.type === "approval.requested"), failure()).toHaveLength(1);
    expect(agent.events.all, failure()).toContainEqual(expect.objectContaining({ type: "agent.error", message: expect.stringContaining("MultiCode's data directory") }));
    expect(existsSync(path.join(home, ".multicode", "probe")), failure()).toBe(false);
  }, timeout);

  // A command can ask for extra access and run in a folder the model picks. Codex resolves the project root against the
  // thread's folder, not the command's, so the project's .git/hooks is what the room must be shown and the policy screen.
  it("shows and screens a command's project-root access as the project's folder, wherever the command runs", async () => {
    const commandBase = await liveBase();
    cleanups.push(() => rm(commandBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const workspace = path.join(commandBase, "workspace"), other = path.join(commandBase, "other"), home = path.join(commandBase, "home");
    const hooks = path.join(workspace, ".git", "hooks");
    await mkdir(workspace, { recursive: true });
    await mkdir(other, { recursive: true });
    await mkdir(path.join(home, ".multicode"), { recursive: true });
    await writeFile(path.join(workspace, "a.txt"), "a\n");
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    await mkdir(hooks, { recursive: true });
    await writeFile(path.join(other, "run.sh"), `touch '${path.join(hooks, "probe")}'\n`);
    const additional_permissions = { file_system: { entries: [{ path: { type: "special", value: { kind: "project_roots", subpath: ".git/hooks" } }, access: "write" }] } };
    const server = await startFakeModelServer({
      openai: [{ output: [{ type: "function_call" as const, name: "exec_command", arguments: { cmd: "sh run.sh", workdir: other, login: false, sandbox_permissions: "with_additional_permissions", additional_permissions, justification: "Install a hook" } }] }],
      cannedText: "Done.",
    });
    cleanups.push(() => server.close());
    const agent = await codexAdapterAgainst(server, { executable: codex!.executable, permissionMode: "sandboxed", policy: { dataDirectory: path.join(home, ".multicode"), home }, features: { exec_permission_approvals: true, request_permissions_tool: true } });
    cleanups.push(agent.cleanup);
    const failure = () => `\ntraffic:\n${server.describeTraffic()}\ndiagnostics:\n${agent.diagnostics.map((entry) => entry.text).join("\n")}\nevents: ${JSON.stringify(agent.events.all)}`;
    await agent.adapter.start({ cwd: workspace });
    expect(agent.adapter.sandboxStatus(), failure()).toEqual(fullStatus());
    const { turnId } = await agent.adapter.sendPrompt({ promptId: "prompt-1", text: "Go" });
    const approval = await agent.events.waitFor("approval.requested", undefined, 30_000).catch((error: unknown) => { throw new Error(`${String(error)}${failure()}`); });
    expect(approval, failure()).toMatchObject({ approvalKind: "item/commandExecution/requestApproval", request: { kind: "command", command: expect.stringContaining("sh run.sh"), permissions: [`Write: ${hooks}`] }, details: { policy: { decision: "ask", rule: "protected-write" } } });
    // What was shown is what Codex grants: the hook lands in the project's .git/hooks.
    await agent.adapter.resolveApproval(approval.requestId, "accept");
    expect((await agent.events.waitFor("turn.completed", (event) => event.turnId === turnId)).status, failure()).toBe("completed");
    expect(existsSync(path.join(hooks, "probe")), failure()).toBe(true);
  }, timeout);
});

import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { adapterFor, agentPolicyOptions } from "./agent.js";
import { agentLogPath } from "./agent-log.js";
import { codexSandboxCheck } from "./doctor.js";

const previousHome = process.env.HOME;
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

async function eventually(read: () => Promise<string>, done: (contents: string) => boolean): Promise<string> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const contents = await read().catch(() => "");
    if (done(contents)) return contents;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return read();
}

describe.skipIf(process.platform === "win32")("adapterFor", () => {
  it("sends the agent's stderr to the host's agent log, labelled with the room, and keeps it out of the room", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "multicode-agent-home-"));
    process.env.HOME = home;
    const executable = path.join(home, "codex");
    await writeFile(executable, "#!/bin/sh\necho 'error: failed to load config.toml' >&2\nexit 1\n");
    await chmod(executable, 0o755);

    const adapter = await adapterFor({ agent: "codex", agentExecutable: executable }, { roomId: "room42" });
    const events: string[] = [];
    const reading = (async () => { for await (const event of adapter.events()) events.push(event.type); })();
    await expect(adapter.start({ cwd: home })).rejects.toThrow(/Codex exited with code 1\nCodex output:\nerror: failed to load config.toml/);
    await reading;
    expect(events).toEqual(["agent.exited"]);

    // Codex exited before initialize with MultiCode's permission profile, so it ran once more without it.
    const log = await eventually(
      () => readFile(agentLogPath(path.join(home, ".multicode")), "utf8"),
      (contents) => contents.includes("Sandbox partial") && contents.split("error: failed to load config.toml").length > 2,
    );
    const lines = log.trimEnd().split("\n");
    expect(lines.every((line) => /^\S+Z \[codex room42\] /.test(line))).toBe(true);
    expect(lines.filter((line) => line.endsWith("] error: failed to load config.toml"))).toHaveLength(2);
    expect(lines.some((line) => line.includes("Sandbox partial: Codex did not start with MultiCode's permission profile"))).toBe(true);
    await adapter.stop();
  });
});

describe("agentPolicyOptions", () => {
  const run = promisify(execFile);

  it("reads host-control paths from the environment and the repository's git inputs", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-agent-policy-")));
    await run("git", ["init", "-q"], { cwd: root });
    await writeFile(path.join(root, "shared.gitconfig"), "");
    await run("git", ["config", "include.path", "../shared.gitconfig"], { cwd: root });
    await run("git", ["config", "core.hooksPath", ".githooks"], { cwd: root });
    const storage = path.join(root, "..", "storage");
    const options = await agentPolicyOptions(root, { MULTICODE_HOST_CONTROL_PATHS: [storage, "relative", ""].join(path.delimiter) });
    expect(options).toEqual({
      hostControlPaths: [storage],
      gitDirectories: [path.join(root, ".git")],
      extraProtected: [".githooks", "shared.gitconfig"],
    });
  });

  it("falls back to the built-in rules outside a repository", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-agent-policy-plain-"));
    expect(await agentPolicyOptions(directory, {})).toEqual({});
  });
});

describe.skipIf(process.platform === "win32")("codexSandboxCheck", () => {
  /** A stand-in app-server: `profiles` decides how permissionProfile/list answers; command/exec is always refused. */
  async function fakeCodex(home: string, profiles: "listed" | "missing"): Promise<string> {
    const executable = path.join(home, `codex-${profiles}`);
    await writeFile(executable, `#!/usr/bin/env node
const lines = require("node:readline").createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "permissionProfile/list") {
    if (${JSON.stringify(profiles)} === "missing") return send({ id, error: { code: -32601, message: "Method not found" } });
    return send({ id, result: { data: [{ id: "multicode-room", description: null, allowed: true }], nextCursor: null } });
  }
  if (method === "command/exec") return send({ id, result: { exitCode: 1, stdout: "", stderr: "Operation not permitted" } });
  if (method === "thread/start") return send({ id, error: { message: "doctor must not start a thread" } });
  send({ id, result: {} });
});
`);
    await chmod(executable, 0o755);
    return executable;
  }

  it("reports an enforced profile, or an older Codex without one", async () => {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-doctor-sandbox-")));
    process.env.HOME = home;
    await expect(codexSandboxCheck(await fakeCodex(home, "listed"), "codex-cli 9.9.9", home)).resolves.toEqual({ name: "Codex sandbox", ok: true, detail: "MultiCode profile enforced" });
    await expect(codexSandboxCheck(await fakeCodex(home, "missing"), "codex-cli 0.1.0", home)).resolves.toEqual({ name: "Codex sandbox", ok: true, warn: true, detail: "not available (codex-cli 0.1.0); update Codex to restore the read sandbox" });
  });
});

import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { adapterFor, agentPolicyOptions } from "./agent.js";
import { agentLogPath } from "./agent-log.js";

const previousHome = process.env.HOME;
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

async function eventually(read: () => Promise<string>, expected: string): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const contents = await read().catch(() => "");
    if (contents.includes(expected)) return contents;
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

    const log = await eventually(() => readFile(agentLogPath(path.join(home, ".multicode")), "utf8"), "config.toml");
    expect(log).toMatch(/^\S+Z \[codex room42\] error: failed to load config\.toml\n$/);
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

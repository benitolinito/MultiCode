import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { adapterFor } from "./agent.js";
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

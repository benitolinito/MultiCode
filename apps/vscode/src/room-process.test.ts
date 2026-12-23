import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionStatusEvent } from "@multicode/protocol";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { RoomProcess, type RoomProcessExit, claudeCommandArguments, claudeSandboxArguments, codexModeArguments, mcpServerArguments } from "./room-process.js";

const directory = mkdtempSync(path.join(tmpdir(), "multicode-room-process-"));
const script = path.join(directory, "fake-cli.cjs");
writeFileSync(script, `
const fs = require("node:fs");
const status = (line) => fs.writeSync(Number(process.env.MULTICODE_STATUS_FD), line + "\\n");
const [behaviour, code] = process.argv.slice(2);
status("not json");
status(JSON.stringify({ kind: "joined", roomCode: "K7MNP-4XQ2R" }));
status(JSON.stringify({ kind: "from-a-newer-cli" }));
status(JSON.stringify({ kind: "resume-failed", reason: process.env.ROOM_TEST_ENV ?? "unset" }));
status(JSON.stringify({ kind: "resume-failed", reason: "host-ui:" + (process.env.MULTICODE_HOST_UI ?? "unset") }));
if (behaviour === "exit") process.exit(Number(code));
if (behaviour === "refuse") { process.stderr.write("error: unknown option '" + code + "'\\n"); process.exit(1); }
if (behaviour === "no-invite") { process.stderr.write("error: missing required argument 'full-token'\\n"); process.exit(1); }
if (behaviour === "invite") { status(JSON.stringify({ kind: "resume-failed", reason: "invite:" + (process.env.MULTICODE_JOIN_INVITE ?? "unset") + " argv:" + process.argv.slice(3).join(" ") })); process.exit(0); }
if (behaviour === "stdin") require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => { process.stdout.write("got " + line + "\\n"); if (code !== "ignore") process.exit(0); });
process.on("SIGINT", () => process.stdout.write("got SIGINT\\n"));
process.on("SIGTERM", () => { process.stdout.write("got SIGTERM\\n"); process.exit(0); });
setInterval(() => {}, 1000);
process.stdout.write("ready\\n");
`);
afterAll(() => rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

const running: RoomProcess[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const room of running.splice(0)) room.pause("SIGKILL");
});

function launch(args: string[], env?: NodeJS.ProcessEnv, mode: "host" = "host") {
  const statuses: SessionStatusEvent[] = [];
  const exits: RoomProcessExit[] = [];
  let output = "";
  const room = new RoomProcess(
    { command: () => ({ executable: process.execPath, prefixArgs: [script] }), environment: () => ({ ...process.env }) },
    { append: (text) => { output += text; } },
    { onStatus: (event) => statuses.push(event), onExit: (exit) => exits.push(exit), onError: (error) => { throw error; } },
  );
  running.push(room);
  // Not in `directory`: Windows can't delete a folder a process still runs in, and one just let go may take a while to end.
  room.start(mode, args, tmpdir(), env ? { env } : {});
  // Polls with setImmediate, which the stop() test leaves real while it fakes setTimeout.
  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!done()) {
      if (Date.now() > deadline) throw new Error(`timed out; output: ${output}`);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { room, statuses, exits, output: () => output, until };
}

describe.skipIf(process.platform === "win32")("RoomProcess", () => {
  it("parses status events from fd 3, ignores malformed lines, and passes the caller's env through", async () => {
    const child = launch(["exit", "3"], { ROOM_TEST_ENV: "passed" });
    await child.until(() => child.exits.length > 0);
    expect(child.statuses).toEqual([{ kind: "joined", roomCode: "K7MNP-4XQ2R" }, { kind: "resume-failed", reason: "passed" }, { kind: "resume-failed", reason: "host-ui:loopback" }]);
    expect(child.exits).toEqual([{ code: 3, signal: null, stopping: false }]);
    expect(child.room.running).toBe(false);
    expect(child.output()).toContain("MultiCode host session ended (code 3).");
  });

  it("tells the host to update a CLI that refuses a flag a setting added", async () => {
    const child = launch(["refuse", "--claude-sandbox"]);
    await child.until(() => child.exits.length > 0);
    expect(child.output()).toContain("error: unknown option '--claude-sandbox'");
    expect(child.output()).toContain("This MultiCode CLI does not support --claude-sandbox, which a MultiCode setting turned on. Update the CLI");
  });

  it("adds no update hint when the CLI exits for another reason", async () => {
    const child = launch(["exit", "3"]);
    await child.until(() => child.exits.length > 0);
    expect(child.output()).not.toContain("does not support");
    expect(child.output()).not.toContain("too old");
  });

  it("stop() sends SIGINT and escalates to SIGKILL after 10 seconds", async () => {
    const child = launch(["trap"]);
    await child.until(() => child.output().includes("ready"));
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    child.room.stop();
    await child.until(() => child.output().includes("got SIGINT"));
    expect(child.exits).toEqual([]);
    vi.advanceTimersByTime(10_000);
    await child.until(() => child.exits.length > 0);
    expect(child.exits).toEqual([{ code: null, signal: "SIGKILL", stopping: true }]);
  });

  it("pause() lets go of the child, then sends SIGTERM", async () => {
    const child = launch(["trap"]);
    await child.until(() => child.output().includes("ready"));
    child.room.pause();
    expect(child.room.running).toBe(false);
    await child.until(() => child.output().includes("got SIGTERM"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(child.exits).toEqual([]);
  });
});

// Node can only kill a process on Windows, so the host is told on its stdin to end the room.
describe.runIf(process.platform === "win32")("RoomProcess on Windows", () => {
  it("stop() asks the host to end the room, and lets it exit by itself", async () => {
    const child = launch(["stdin"]);
    await child.until(() => child.output().includes("ready"));
    child.room.stop();
    await child.until(() => child.exits.length > 0);
    expect(child.output()).toContain("got /end");
    expect(child.exits).toEqual([{ code: 0, signal: null, stopping: true }]);
  });

  it("stop() kills a host that hasn't ended the room after 5 seconds", async () => {
    const child = launch(["stdin", "ignore"]);
    await child.until(() => child.output().includes("ready"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    child.room.stop();
    await child.until(() => child.output().includes("got /end"));
    expect(child.exits).toEqual([]);
    vi.advanceTimersByTime(5_000);
    await child.until(() => child.exits.length > 0);
    expect(child.exits).toEqual([{ code: null, signal: "SIGINT", stopping: true }]);
  });

  it("pause(\"SIGINT\") lets go of the child, and still ends its room", async () => {
    const child = launch(["stdin"]);
    await child.until(() => child.output().includes("ready"));
    child.room.pause("SIGINT");
    expect(child.room.running).toBe(false);
    await child.until(() => child.output().includes("got /end"));
    expect(child.exits).toEqual([]);
  });
});

describe("RoomProcess.start", () => {
  it("reports a CLI command that cannot be prepared, such as Windows with no Node.js on PATH, as a failed spawn: an error, then an exit", async () => {
    const missing = Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT", errno: -4058 });
    const events: unknown[] = [];
    let output = "";
    const room = new RoomProcess(
      { command: () => { throw missing; }, environment: () => ({ ...process.env }) },
      { append: (text) => { output += text; } },
      { onStatus: () => undefined, onExit: (exit) => events.push(exit), onError: (error) => events.push(error) },
    );
    room.start("host", ["host"], tmpdir());
    // After start returns, as spawn reports it, so the caller has finished setting up the room its exit clears.
    expect(events).toEqual([]);
    expect(room.running).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([missing, { code: -4058, signal: null, stopping: false }]);
    expect(output).toContain("MultiCode host session ended (code -4058).");
    expect(room.running).toBe(false);
  });
});

describe("codexModeArguments", () => {
  const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { contributes: { configuration: { properties: Record<string, { default?: unknown; enum?: string[] }> } } };
  const setting = manifest.contributes.configuration.properties["multicode.codexMode"];

  it("passes --agent-mode only for a mode other than the setting's default", () => {
    const defaultMode = setting?.default as string;
    expect(defaultMode).toBe("sandboxed");
    expect(codexModeArguments(defaultMode, defaultMode)).toEqual([]);
    expect(codexModeArguments(undefined, defaultMode)).toEqual([]);
    for (const mode of (setting?.enum ?? []).filter((value) => value !== defaultMode)) expect(codexModeArguments(mode, defaultMode)).toEqual(["--agent-mode", mode]);
  });

  it("offers every Codex mode in the setting", () => {
    expect(setting?.enum).toEqual(["sandboxed", "ask", "auto-edit", "plan"]);
  });
});



describe("mcpServerArguments", () => {
  it("passes one --mcp-server per name, once each, and is a machine setting", () => {
    expect(mcpServerArguments(undefined)).toEqual([]);
    expect(mcpServerArguments("docs")).toEqual([]);
    expect(mcpServerArguments([" docs ", "docs", "", 7, "db"])).toEqual(["--mcp-server", "docs", "--mcp-server", "db"]);
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { contributes: { configuration: { properties: Record<string, { default?: unknown; scope?: string }> } } };
    expect(manifest.contributes.configuration.properties["multicode.claudeMcpServers"]).toMatchObject({ scope: "machine", default: [] });
    expect(manifest.contributes.configuration.properties["multicode.codexMcpServers"]).toMatchObject({ scope: "machine", default: [] });
  });
});

describe("claudeCommandArguments", () => {
  it("passes one --claude-command per name this workspace has, and is a machine setting", () => {
    const workspace = path.join(directory, "ws");
    const files = new Set([path.join(workspace, ".claude", "commands", "review.md"), path.join(workspace, ".claude", "skills", "release", "SKILL.md")]);
    const exists = (file: string) => files.has(file);
    expect(claudeCommandArguments(undefined, workspace, exists)).toEqual({ args: [], missing: [] });
    expect(claudeCommandArguments("review", workspace, exists)).toEqual({ args: [], missing: [] });
    expect(claudeCommandArguments([" review ", "/review", "release", "deploy", "", 7, "../x"], workspace, exists)).toEqual({
      // A name that isn't one goes on for the CLI to refuse, so the host hears of it.
      args: ["--claude-command", "review", "--claude-command", "release", "--claude-command", "../x"],
      missing: ["deploy"],
    });
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { contributes: { configuration: { properties: Record<string, { default?: unknown; scope?: string }> } } };
    expect(manifest.contributes.configuration.properties["multicode.claudeCommands"]).toMatchObject({ scope: "machine", default: [] });
  });
});

describe("claudeSandboxArguments", () => {
  const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { contributes: { configuration: { properties: Record<string, { default?: unknown; scope?: string; items?: { pattern?: string } }> } } };
  const setting = manifest.contributes.configuration.properties["multicode.claudeSandboxAllowedDomains"];

  it("passes nothing with the sandbox off, even with domains listed", () => {
    expect(claudeSandboxArguments(false, ["example.com"])).toEqual([]);
    expect(claudeSandboxArguments(undefined, ["example.com"])).toEqual([]);
  });

  it("passes the sandbox, then one flag per allowed domain for the CLI to check", () => {
    expect(claudeSandboxArguments(true, [])).toEqual(["--claude-sandbox"]);
    expect(claudeSandboxArguments(true, undefined)).toEqual(["--claude-sandbox"]);
    expect(claudeSandboxArguments(true, "example.com")).toEqual(["--claude-sandbox"]);
    expect(claudeSandboxArguments(true, [" registry.npmjs.org ", "", 7, "*.example.com", "https://bad.example"])).toEqual([
      "--claude-sandbox", "--claude-sandbox-allow-domain", "registry.npmjs.org", "--claude-sandbox-allow-domain", "*.example.com", "--claude-sandbox-allow-domain", "https://bad.example",
    ]);
  });

  it("is a machine setting, empty by default, whose pattern flags what the CLI refuses", () => {
    expect(setting).toMatchObject({ scope: "machine", default: [] });
    const pattern = new RegExp(setting?.items?.pattern ?? "^$");
    for (const domain of ["registry.npmjs.org", "*.example.com", "localhost"]) expect(pattern.test(domain)).toBe(true);
    for (const domain of ["https://example.com", "example.com:443", "example.com/path", "*", "", "a.*.example.com"]) expect(pattern.test(domain)).toBe(false);
  });
});

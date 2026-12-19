import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The SDK reads CLAUDE_CONFIG_DIR, so both "machines" here share one throwaway config directory, never the real one.
let config: string;
let transcript: typeof import("./claude-transcript.js");
const previous = process.env.CLAUDE_CONFIG_DIR;

beforeAll(async () => {
  config = await mkdtemp(path.join(tmpdir(), "multicode-claude-config-"));
  process.env.CLAUDE_CONFIG_DIR = config;
  transcript = await import("./claude-transcript.js");
});

afterAll(async () => {
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
  await rm(config, { recursive: true, force: true });
});

async function workspace(): Promise<string> { return realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-ws-"))); }

/** A two-entry conversation with one subagent, written as the SDK would write it for `cwd`. */
async function seed(cwd: string, sessionId = randomUUID()): Promise<string> {
  const directory = await transcript.claudeProjectDirectory(cwd);
  const user = randomUUID();
  const entries = [
    { type: "user", uuid: user, parentUuid: null, sessionId, cwd, timestamp: new Date().toISOString(), isSidechain: false, userType: "external", message: { role: "user", content: "hello there" } },
    { type: "assistant", uuid: randomUUID(), parentUuid: user, sessionId, cwd: path.join(cwd, "src"), timestamp: new Date().toISOString(), isSidechain: false, userType: "external", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
  ];
  await mkdir(path.join(directory, sessionId, "subagents"), { recursive: true });
  await writeFile(path.join(directory, `${sessionId}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  await writeFile(path.join(directory, sessionId, "subagents", "agent-a1.jsonl"), JSON.stringify({ ...entries[0], isSidechain: true }) + "\n");
  await writeFile(path.join(directory, sessionId, "subagents", "agent-a1.meta.json"), JSON.stringify({ agentType: "Explore" }));
  return sessionId;
}

describe("Claude transcript handoff", () => {
  it("computes the SDK's project key, cutting long paths with its hash", () => {
    expect(transcript.claudeProjectKey("/Users/ada/my project.v2")).toBe("-Users-ada-my-project-v2");
    const long = `/${"a".repeat(250)}`;
    const key = transcript.claudeProjectKey(long);
    expect(key.startsWith(`-${"a".repeat(199)}-`)).toBe(true);
    expect(key).toMatch(/^-a{199}-[0-9a-z]+$/);
    expect(transcript.claudeProjectKey(long)).toBe(key);
    // macOS paths are compared composed: a decomposed é gives the same key as a composed one.
    expect(transcript.claudeProjectKey("/tmp/cafe\u0301", "darwin")).toBe(transcript.claudeProjectKey("/tmp/caf\u00e9", "darwin"));
  });

  it("honours a named project directory only under a custom config directory", async () => {
    const cwd = await workspace();
    expect(await transcript.claudeProjectDirectory(cwd, { CLAUDE_CONFIG_DIR: "/cfg", CLAUDE_CODE_PROJECT_DIR_NAME: "fixed" })).toBe(path.join("/cfg", "projects", "fixed"));
    expect(await transcript.claudeProjectDirectory(cwd, { HOME: "/h", CLAUDE_CODE_PROJECT_DIR_NAME: "fixed" })).not.toContain("fixed");
    expect(await transcript.claudeProjectDirectory(cwd, { CLAUDE_CONFIG_DIR: "/cfg", CLAUDE_CODE_PROJECT_DIR_NAME: ".." })).toBe(path.join("/cfg", "projects", transcript.claudeProjectKey(cwd)));
  });

  it("moves working directories from a checkout on another system, with either separator", () => {
    const at = (cwd: string) => transcript.movedTranscriptEntry({ type: "user", cwd }, "C:\\x\\ws", "/home/b/ws").cwd;
    expect(at("C:\\x\\ws")).toBe("/home/b/ws");
    expect(at("C:\\x\\ws\\src\\lib")).toBe(path.join("/home/b/ws", "src", "lib"));
    expect(at("C:\\x\\ws-other\\src")).toBe("C:\\x\\ws-other\\src");
    expect(transcript.movedTranscriptEntry({ type: "user", cwd: "/a/ws/src" }, "/a/ws/", "D:\\b").cwd).toBe(path.join("D:\\b", "src"));
  });

  it("moves a conversation and its subagents to another checkout, where the SDK finds it", async () => {
    const from = await workspace();
    const to = await workspace();
    const sessionId = await seed(from);
    const exported = await transcript.exportClaudeTranscript(sessionId, from);
    expect(exported.files.map((file) => file.subpath ?? "").sort()).toEqual(["", "subagents/agent-a1"]);
    // Remove the original, as if it were on another machine.
    await rm(await transcript.claudeProjectDirectory(from), { recursive: true, force: true });

    expect(await transcript.installClaudeTranscript(exported, to)).toBe(true);
    const directory = await transcript.claudeProjectDirectory(to);
    const main = (await readFile(path.join(directory, `${sessionId}.jsonl`), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { cwd: string });
    expect(main.map((entry) => entry.cwd)).toEqual([to, path.join(to, "src")]);
    expect(JSON.parse(await readFile(path.join(directory, sessionId, "subagents", "agent-a1.meta.json"), "utf8"))).toEqual({ agentType: "Explore" });
    // Never over a conversation this machine already has.
    await expect(transcript.installClaudeTranscript(exported, to)).rejects.toThrow(/already has/);
  });

  it("takes the files back out when the SDK can't read them, so the caller falls back to a summary", async () => {
    const to = await workspace();
    const sessionId = randomUUID();
    const broken = { sessionId, root: "/elsewhere", files: [{ entries: [{ type: "summary", note: "no messages" }] }] };
    expect(await transcript.installClaudeTranscript(broken, to)).toBe(false);
    await expect(readdir(await transcript.claudeProjectDirectory(to))).resolves.toEqual([]);
  });

  it("refuses names that would leave the project directory", () => {
    const sessionId = randomUUID();
    expect(() => transcript.claudeTranscriptPaths({ sessionId, files: [{ subpath: "subagents/../../x", entries: [] }] })).toThrow(/outside/);
    expect(() => transcript.claudeTranscriptPaths({ sessionId, files: [{ subpath: "elsewhere/agent", entries: [] }] })).toThrow(/outside/);
    expect(() => transcript.claudeTranscriptPaths({ sessionId: "../x", files: [] })).toThrow(/session id/);
    expect(transcript.claudeTranscriptPaths({ sessionId, files: [{ subpath: "subagents/agent-a1", entries: [] }] })[0]).toMatchObject({ jsonl: path.join(sessionId, "subagents", "agent-a1.jsonl") });
  });
});

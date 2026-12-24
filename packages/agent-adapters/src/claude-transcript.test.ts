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

    expect(await transcript.installClaudeTranscript(exported, to)).toBe("installed");
    const directory = await transcript.claudeProjectDirectory(to);
    const main = (await readFile(path.join(directory, `${sessionId}.jsonl`), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { cwd: string });
    expect(main.map((entry) => entry.cwd)).toEqual([to, path.join(to, "src")]);
    expect(JSON.parse(await readFile(path.join(directory, sessionId, "subagents", "agent-a1.meta.json"), "utf8"))).toEqual({ agentType: "Explore" });
    // The same conversation again, with nothing new: the copy here is kept as it was.
    expect(await transcript.installClaudeTranscript(exported, to)).toBe("existing");
  });

  it("brings over the conversation only, not the state of the session it was", async () => {
    const from = await workspace();
    const to = await workspace();
    const sessionId = await seed(from);
    const exported = await transcript.exportClaudeTranscript(sessionId, from);
    await rm(await transcript.claudeProjectDirectory(from), { recursive: true, force: true });
    const elsewhere = { originalCwd: to, worktreePath: path.join(to, "..", "elsewhere"), worktreeName: "x", sessionId };
    const files = exported.files.map((file) => file.subpath ? file : { entries: [
      ...file.entries.map((entry) => ({ ...entry, slug: "calm-yawning-bonbon" })),
      { type: "worktree-state", sessionId, worktreeSession: elsewhere },
      { type: "worktree-state", uuid: randomUUID(), sessionId, worktreeSession: elsewhere },
      { type: "permission-mode", permissionMode: "bypassPermissions", sessionId },
    ] });
    expect(await transcript.installClaudeTranscript({ ...exported, files }, to)).toBe("installed");
    const lines = (await readFile(path.join(await transcript.claudeProjectDirectory(to), `${sessionId}.jsonl`), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((entry) => entry.type)).toEqual(["user", "assistant"]);
    expect(lines.every((entry) => !("slug" in entry))).toBe(true);
  });

  it("brings a conversation handed back to this machine up to date, and keeps one that arrived diverged", async () => {
    const cwd = await workspace();
    const sessionId = await seed(cwd);
    const directory = await transcript.claudeProjectDirectory(cwd);
    const exported = await transcript.exportClaudeTranscript(sessionId, cwd);
    const main = exported.files.find((file) => file.subpath === undefined)!;
    const last = main.entries.at(-1) as { uuid: string };
    const later = { type: "user", uuid: randomUUID(), parentUuid: last.uuid, sessionId, cwd, timestamp: new Date().toISOString(), isSidechain: false, userType: "external", message: { role: "user", content: "and then?" } };
    const continued = { ...exported, files: exported.files.map((file) => file === main ? { ...file, entries: [...file.entries, later] } : file) };

    expect(await transcript.installClaudeTranscript(continued, cwd)).toBe("updated");
    const lines = (await readFile(path.join(directory, `${sessionId}.jsonl`), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(3);

    // One missing a message this machine has is not a continuation of it: the copy here stays.
    const diverged = { ...exported, files: exported.files.map((file) => file === main ? { ...file, entries: [file.entries[0]!, { ...later, uuid: randomUUID() }] } : file) };
    expect(await transcript.installClaudeTranscript(diverged, cwd)).toBe("existing");
    expect((await readFile(path.join(directory, `${sessionId}.jsonl`), "utf8")).trim().split("\n")).toEqual(lines);
  });

  it("takes the files back out when the SDK can't read them, so the caller falls back to a summary", async () => {
    const to = await workspace();
    const sessionId = randomUUID();
    const directory = await transcript.claudeProjectDirectory(to);
    // A folder of the same name that was already here is not this call's to remove.
    await mkdir(path.join(directory, sessionId, "subagents"), { recursive: true });
    await writeFile(path.join(directory, sessionId, "subagents", "mine.jsonl"), "{}\n");
    const broken = { sessionId, root: "/elsewhere", files: [{ entries: [{ type: "summary", note: "no messages" }] }] };
    expect(await transcript.installClaudeTranscript(broken, to)).toBe("unreadable");
    await expect(readdir(directory)).resolves.toEqual([sessionId]);
    await expect(readFile(path.join(directory, sessionId, "subagents", "mine.jsonl"), "utf8")).resolves.toBe("{}\n");
  });

  it("refuses names that would leave the project directory", () => {
    const sessionId = randomUUID();
    expect(() => transcript.claudeTranscriptPaths({ sessionId, files: [{ subpath: "subagents/../../x", entries: [] }] })).toThrow(/outside/);
    expect(() => transcript.claudeTranscriptPaths({ sessionId, files: [{ subpath: "elsewhere/agent", entries: [] }] })).toThrow(/outside/);
    expect(() => transcript.claudeTranscriptPaths({ sessionId: "../x", files: [] })).toThrow(/session id/);
    expect(transcript.claudeTranscriptPaths({ sessionId, files: [{ subpath: "subagents/agent-a1", entries: [] }] })[0]).toMatchObject({ jsonl: path.join(sessionId, "subagents", "agent-a1.jsonl") });
  });
});

describe("claudeSessionPlanSlug", () => {
  it("reads the plan file name from the session's own transcript, the latest one", async () => {
    const config = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-plan-slug-")));
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-plan-slug-cwd-")));
    try {
      const environment = { CLAUDE_CONFIG_DIR: config };
      const sessionId = randomUUID();
      const directory = await transcript.claudeProjectDirectory(cwd, environment);
      await mkdir(directory, { recursive: true });
      expect(await transcript.claudeSessionPlanSlug(sessionId, cwd, environment)).toBeUndefined();
      const entry = (slug?: string) => JSON.stringify({ type: "user", sessionId, ...(slug ? { slug } : {}) });
      await writeFile(path.join(directory, `${sessionId}.jsonl`), `${entry()}\n`);
      expect(await transcript.claudeSessionPlanSlug(sessionId, cwd, environment)).toBeUndefined();
      await writeFile(path.join(directory, `${sessionId}.jsonl`), [entry("calm-yawning-bonbon"), entry("mighty-wiggling-lark"), entry()].join("\n"));
      expect(await transcript.claudeSessionPlanSlug(sessionId, cwd, environment)).toBe("mighty-wiggling-lark");
      // Text in a message is not the session's own field, nor is another session's.
      await writeFile(path.join(directory, `${sessionId}.jsonl`), [
        entry("calm-yawning-bonbon"),
        JSON.stringify({ type: "user", sessionId, message: { content: 'x"slug":"other-plan"' }, toolUseResult: { slug: "other-plan" } }),
        JSON.stringify({ type: "user", sessionId: randomUUID(), slug: "other-plan" }),
        '{"type":"user","slug":"half-writ',
      ].join("\n"));
      expect(await transcript.claudeSessionPlanSlug(sessionId, cwd, environment)).toBe("calm-yawning-bonbon");
      // Only a plain name: nothing that could step out of the plans folder.
      await writeFile(path.join(directory, `${sessionId}.jsonl`), `${JSON.stringify({ sessionId, slug: "../../settings" })}\n`);
      expect(await transcript.claudeSessionPlanSlug(sessionId, cwd, environment)).toBeUndefined();
      expect(await transcript.claudeSessionPlanSlug("../not-a-session", cwd, environment)).toBeUndefined();
    } finally {
      await rm(config, { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

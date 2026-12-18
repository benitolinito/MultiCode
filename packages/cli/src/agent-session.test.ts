import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { conversationTitle, listAgentConversations, readAgentConversation, readLastAgentConversation, recentConversationLimit, recordAgentSession } from "./agent-session.js";

const claudeId = "00000000-0000-4000-8000-000000000001";

const lastSessionId = async (...args: Parameters<typeof readLastAgentConversation>) => (await readLastAgentConversation(...args))?.sessionId;

/** The record file for `workspace`, as recordAgentSession names it. */
async function recordFile(data: string, provider: "claude" | "codex", workspace: string): Promise<string> {
  return path.join(data, `${provider}-sessions`, `${createHash("sha256").update(await realpath(workspace)).digest("hex")}.json`);
}

describe("agent session records", () => {
  it("remembers the last conversation per workspace and per agent", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-data-"));
    const first = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-a-"));
    const second = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-b-"));
    await expect(lastSessionId("claude", first, data)).resolves.toBeUndefined();
    await recordAgentSession("claude", first, claudeId, {}, data);
    await recordAgentSession("claude", first, "00000000-0000-4000-8000-000000000002", {}, data);
    await expect(lastSessionId("claude", first, data)).resolves.toBe("00000000-0000-4000-8000-000000000002");
    await expect(lastSessionId("claude", second, data)).resolves.toBeUndefined();
    await expect(recordAgentSession("claude", first, "not-a-uuid", {}, data)).rejects.toThrow(/UUID/);

    await recordAgentSession("codex", first, "019b2c4e-8f3a-7d21-9c4b-2a6e5f8d1c3b", {}, data);
    await expect(lastSessionId("codex", first, data)).resolves.toBe("019b2c4e-8f3a-7d21-9c4b-2a6e5f8d1c3b");
    // Each agent keeps its own record, so one never resumes the other's conversation.
    await expect(lastSessionId("claude", first, data)).resolves.toBe("00000000-0000-4000-8000-000000000002");
  });

  it("records a Claude conversation's sandbox and its checked domains, and none once a conversation runs without it", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-data-"));
    const workspace = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-w-"));
    await recordAgentSession("claude", workspace, claudeId, { claudeSandbox: { allowedDomains: ["Registry.npmjs.org", "*.example.com"] } }, data, 5);
    const written = JSON.parse(await readFile(await recordFile(data, "claude", workspace), "utf8")) as Record<string, unknown>;
    // An additive field: 0.4.18 reads sessionId alone, as before.
    expect(written).toEqual({ sessionId: claudeId, updatedAt: 5, claudeSandbox: { allowedDomains: ["registry.npmjs.org", "*.example.com"] }, recent: [{ sessionId: claudeId, updatedAt: 5, claudeSandbox: { allowedDomains: ["registry.npmjs.org", "*.example.com"] } }] });
    await expect(lastSessionId("claude", workspace, data)).resolves.toBe(claudeId);
    await expect(readLastAgentConversation("claude", workspace, data)).resolves.toEqual({ sessionId: claudeId, claudeSandbox: { allowedDomains: ["registry.npmjs.org", "*.example.com"] } });

    await recordAgentSession("claude", workspace, claudeId, { claudeSandbox: { allowedDomains: [] } }, data);
    await expect(readLastAgentConversation("claude", workspace, data)).resolves.toEqual({ sessionId: claudeId, claudeSandbox: { allowedDomains: [] } });

    // Turning the sandbox off sticks: the next record has none.
    await recordAgentSession("claude", workspace, claudeId, {}, data);
    await expect(readLastAgentConversation("claude", workspace, data)).resolves.toEqual({ sessionId: claudeId });
    expect(Object.keys(JSON.parse(await readFile(await recordFile(data, "claude", workspace), "utf8")) as object).sort()).toEqual(["recent", "sessionId", "updatedAt"]);
  });

  it("never records or reads a sandbox for Codex", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-data-"));
    const workspace = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-w-"));
    await recordAgentSession("codex", workspace, "thr_codex_thread", { claudeSandbox: { allowedDomains: ["example.com"] } }, data);
    const file = await recordFile(data, "codex", workspace);
    expect(JSON.parse(await readFile(file, "utf8"))).not.toHaveProperty("claudeSandbox");
    await writeFile(file, JSON.stringify({ sessionId: "thr_codex_thread", updatedAt: 1, claudeSandbox: { allowedDomains: ["example.com"] } }));
    await expect(readLastAgentConversation("codex", workspace, data)).resolves.toEqual({ sessionId: "thr_codex_thread" });
  });

  it("keeps a damaged recorded sandbox on with no domains", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-data-"));
    const workspace = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-w-"));
    await recordAgentSession("claude", workspace, claudeId, {}, data);
    const [name] = await readdir(path.join(data, "claude-sessions"));
    const file = path.join(data, "claude-sessions", name ?? "");
    const damaged = [
      null,
      true,
      "registry.npmjs.org",
      [],
      {},
      { allowedDomains: "registry.npmjs.org" },
      { allowedDomains: [3] },
      // Refused by parseSandboxDomains: a wildcard over a public suffix, and a URL.
      { allowedDomains: ["*.com"] },
      { allowedDomains: ["https://example.com"] },
      // Ones parseSandboxDomains would rewrite: never written like this.
      { allowedDomains: ["Example.com"] },
      { allowedDomains: ["example.com", "example.com"] },
    ];
    for (const claudeSandbox of damaged) {
      await writeFile(file, JSON.stringify({ sessionId: claudeId, updatedAt: 1, claudeSandbox }));
      await expect(readLastAgentConversation("claude", workspace, data), JSON.stringify(claudeSandbox)).resolves.toEqual({ sessionId: claudeId, claudeSandbox: { allowedDomains: [], damaged: true } });
    }
    // A record with no conversation to continue carries no sandbox either.
    await writeFile(file, JSON.stringify({ sessionId: "not-a-uuid", claudeSandbox: { allowedDomains: [] } }));
    await expect(readLastAgentConversation("claude", workspace, data)).resolves.toBeUndefined();
    await writeFile(file, "null");
    await expect(readLastAgentConversation("claude", workspace, data)).resolves.toBeUndefined();
  });
});

describe("recent agent conversations", () => {
  const ids = (count: number) => Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);

  it("lists the workspace's conversations newest first, named by their first prompt, and keeps each one's sandbox", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-data-"));
    const workspace = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-w-"));
    const [first = "", second = ""] = ids(2);
    await recordAgentSession("claude", workspace, first, { claudeSandbox: { allowedDomains: ["example.com"] } }, data, 1);
    await recordAgentSession("claude", workspace, first, { claudeSandbox: { allowedDomains: ["example.com"] }, title: "  \n Fix the \u001b[2Jparser\nand more" }, data, 2);
    // Only the first prompt names it.
    await recordAgentSession("claude", workspace, first, { claudeSandbox: { allowedDomains: ["example.com"] }, title: "Later prompt" }, data, 3);
    await recordAgentSession("claude", workspace, second, { title: "x".repeat(200) }, data, 4);
    const listed = await listAgentConversations("claude", workspace, data);
    expect(listed.map((conversation) => conversation.sessionId)).toEqual([second, first]);
    expect(listed[1]).toEqual({ sessionId: first, updatedAt: 3, title: "Fix the [2Jparser", claudeSandbox: { allowedDomains: ["example.com"] } });
    expect(conversationTitle("\u202eevil\u202c \u200bname\u2066")).toBe("evil name");
    expect(listed[0]?.title).toHaveLength(120);
    expect(listed[0]?.title?.endsWith("…")).toBe(true);
    // The last one is still what --resume continues; the earlier one, with its sandbox, what --resume-conversation does.
    await expect(readLastAgentConversation("claude", workspace, data)).resolves.toEqual({ sessionId: second });
    await expect(readAgentConversation("claude", workspace, first, data)).resolves.toEqual({ sessionId: first, claudeSandbox: { allowedDomains: ["example.com"] } });
    await expect(readAgentConversation("claude", workspace, ids(3)[2] ?? "", data)).resolves.toBeUndefined();
    // Using an earlier conversation again moves it back to the top.
    await recordAgentSession("claude", workspace, first, { claudeSandbox: { allowedDomains: ["example.com"] } }, data, 5);
    expect((await listAgentConversations("claude", workspace, data)).map((conversation) => conversation.sessionId)).toEqual([first, second]);
  });

  it("keeps the newest conversations, even when they are recorded at once", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-data-"));
    const workspace = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-w-"));
    const all = ids(recentConversationLimit + 3);
    await Promise.all(all.map((id, index) => recordAgentSession("claude", workspace, id, {}, data, index)));
    const listed = await listAgentConversations("claude", workspace, data);
    expect(listed.map((conversation) => conversation.sessionId)).toEqual(all.slice(3).reverse());
  });

  it("reads a record an older MultiCode wrote, and one whose list an older MultiCode dropped", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-data-"));
    const workspace = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-w-"));
    const [first = "", second = ""] = ids(2);
    await recordAgentSession("claude", workspace, first, { title: "First" }, data, 1);
    const file = await recordFile(data, "claude", workspace);
    // 0.5 and older write only the conversation they ran.
    await writeFile(file, JSON.stringify({ sessionId: second, updatedAt: 2 }));
    expect(await listAgentConversations("claude", workspace, data)).toEqual([{ sessionId: second, updatedAt: 2 }]);
    await recordAgentSession("claude", workspace, first, {}, data, 3);
    expect(await listAgentConversations("claude", workspace, data)).toEqual([{ sessionId: first, updatedAt: 3 }, { sessionId: second, updatedAt: 2 }]);
    // Damaged entries in the list are skipped; a damaged sandbox stays on.
    await writeFile(file, JSON.stringify({ sessionId: first, updatedAt: 3, recent: [null, { sessionId: "nope" }, { sessionId: second, updatedAt: "x", claudeSandbox: { allowedDomains: [3] } }] }));
    expect(await listAgentConversations("claude", workspace, data)).toEqual([{ sessionId: first, updatedAt: 3 }, { sessionId: second, updatedAt: 0, claudeSandbox: { allowedDomains: [], damaged: true } }]);
  });
});

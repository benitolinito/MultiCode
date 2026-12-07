import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readLastClaudeSession, recordClaudeSession } from "./claude-session.js";

describe("Claude session records", () => {
  it("remembers the last session per workspace", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "multicode-claude-session-data-"));
    const first = await mkdtemp(path.join(tmpdir(), "multicode-claude-session-a-"));
    const second = await mkdtemp(path.join(tmpdir(), "multicode-claude-session-b-"));
    await expect(readLastClaudeSession(first, data)).resolves.toBeUndefined();
    await recordClaudeSession(first, "00000000-0000-4000-8000-000000000001", data);
    await recordClaudeSession(first, "00000000-0000-4000-8000-000000000002", data);
    await expect(readLastClaudeSession(first, data)).resolves.toBe("00000000-0000-4000-8000-000000000002");
    await expect(readLastClaudeSession(second, data)).resolves.toBeUndefined();
    await expect(recordClaudeSession(first, "not-a-uuid", data)).rejects.toThrow(/UUID/);
  });
});

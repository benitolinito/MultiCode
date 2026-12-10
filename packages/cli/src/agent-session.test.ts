import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readLastAgentSession, recordAgentSession } from "./agent-session.js";

describe("agent session records", () => {
  it("remembers the last conversation per workspace and per agent", async () => {
    const data = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-data-"));
    const first = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-a-"));
    const second = await mkdtemp(path.join(tmpdir(), "multicode-agent-session-b-"));
    await expect(readLastAgentSession("claude", first, data)).resolves.toBeUndefined();
    await recordAgentSession("claude", first, "00000000-0000-4000-8000-000000000001", data);
    await recordAgentSession("claude", first, "00000000-0000-4000-8000-000000000002", data);
    await expect(readLastAgentSession("claude", first, data)).resolves.toBe("00000000-0000-4000-8000-000000000002");
    await expect(readLastAgentSession("claude", second, data)).resolves.toBeUndefined();
    await expect(recordAgentSession("claude", first, "not-a-uuid", data)).rejects.toThrow(/UUID/);

    await recordAgentSession("codex", first, "019b2c4e-8f3a-7d21-9c4b-2a6e5f8d1c3b", data);
    await expect(readLastAgentSession("codex", first, data)).resolves.toBe("019b2c4e-8f3a-7d21-9c4b-2a6e5f8d1c3b");
    // Each agent keeps its own record, so one never resumes the other's conversation.
    await expect(readLastAgentSession("claude", first, data)).resolves.toBe("00000000-0000-4000-8000-000000000002");
  });
});

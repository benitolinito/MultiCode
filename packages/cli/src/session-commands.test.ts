import { RelayServer } from "@multicode/relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import { conversationAge } from "./agent-session.js";
import { conversationLines, serveRelay } from "./session-commands.js";

const validLimits = { host: "127.0.0.1", port: "0", maxRooms: "100", roomsPerIp: "5", maxParticipantsPerRoom: "32" };

describe("serveRelay", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    [{ maxRooms: "0" }, "Invalid room limit: 0"],
    [{ roomsPerIp: "1.5" }, "Invalid per-IP room limit: 1.5"],
    [{ maxParticipantsPerRoom: "1" }, "Invalid participant limit: 1"],
  ] as const)("rejects %o before binding a port", async (limits, error) => {
    const listen = vi.spyOn(RelayServer.prototype, "listen").mockRejectedValue(new Error("listen reached"));
    await expect(serveRelay({ ...validLimits, ...limits, trustProxy: "1" })).rejects.toThrow(error);
    expect(listen).not.toHaveBeenCalled();
  });

  it("rejects an invalid --trust-proxy without binding a port", async () => {
    const listen = vi.spyOn(RelayServer.prototype, "listen");
    await expect(serveRelay({ ...validLimits, trustProxy: "bogus" })).rejects.toThrow('Invalid MULTICODE_TRUST_PROXY "bogus"');
    expect(listen).not.toHaveBeenCalled();
  });

  it("rejects an invalid MULTICODE_TRUST_PROXY without binding a port", async () => {
    vi.stubEnv("MULTICODE_TRUST_PROXY", "11");
    const listen = vi.spyOn(RelayServer.prototype, "listen");
    await expect(serveRelay(validLimits)).rejects.toThrow('Invalid MULTICODE_TRUST_PROXY "11"');
    expect(listen).not.toHaveBeenCalled();
  });

  it("prefers the flag over the environment", async () => {
    vi.stubEnv("MULTICODE_TRUST_PROXY", "bogus");
    const listen = vi.spyOn(RelayServer.prototype, "listen").mockRejectedValue(new Error("listen reached"));
    await expect(serveRelay({ ...validLimits, trustProxy: "cloudflare" })).rejects.toThrow("listen reached");
    expect(listen).toHaveBeenCalledOnce();
  });
});

describe("conversationLines", () => {
  const now = Date.UTC(2026, 11, 17, 12);
  const plain = (lines: string[]) => lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""));

  it("lists each conversation with its agent, age, title and ID, then how to continue one", () => {
    const lines = plain(conversationLines([
      { provider: "claude", sessionId: "00000000-0000-4000-8000-000000000001", updatedAt: now - 90 * 60_000, title: "Fix the parser", claudeSandbox: { allowedDomains: [] } },
      { provider: "codex", sessionId: "thr_codex_thread", updatedAt: 0 },
    ], now));
    expect(lines).toEqual([
      "Claude 2 h ago       Fix the parser · sandboxed\n       00000000-0000-4000-8000-000000000001",
      "Codex  some time ago (no prompt yet)\n       thr_codex_thread",
      "",
      "Continue one in a new room with `multicode host --agent <agent> --resume-conversation <id>`.",
    ]);
    expect(plain(conversationLines([], now))).toEqual(["This workspace hasn't hosted an agent conversation yet."]);
  });

  it("says how long ago", () => {
    expect(conversationAge(now - 20_000, now)).toBe("just now");
    expect(conversationAge(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(conversationAge(now - 3 * 86_400_000, now)).toBe("3 d ago");
    expect(conversationAge(now - 60 * 86_400_000, now)).toBe("2026-10-18");
  });
});

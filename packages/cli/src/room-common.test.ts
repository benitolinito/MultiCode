import { extractInvite } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { defaultRelayUrl, inviteUrl, joinInstructionLines, joinInstructions } from "./room-common.js";

describe("joinInstructions", () => {
  const token = `K7MNP-4XQ2R.${"a".repeat(43)}`;
  const secret = token.split(".")[1] as string;

  it("joins through npx, so a guest needs nothing installed, and leaves the name to its default", () => {
    expect(joinInstructions(token)).toEqual({ command: "npx @benitolinito/multicode join", invite: token });
    expect(joinInstructions(token, defaultRelayUrl).command).not.toContain("--name");
  });

  // On a command line the secret is in argv for the whole session, in npm's process title and in npm's debug log.
  it("keeps the room secret off the command, for a reviewer invite too", () => {
    const reviewer = `${token}.${"b".repeat(43)}`;
    for (const invite of [token, reviewer]) {
      expect(joinInstructions(invite).command).not.toContain(secret);
      expect(joinInstructions(invite, "wss://relay.example").command).not.toContain(secret);
    }
    const url = inviteUrl({ listenHost: "192.168.1.5", port: 7337, code: "K7MNP-4XQ2R", token });
    expect(joinInstructions(url).command).not.toContain(secret);
    expect(joinInstructions(url).invite).toBe(url);
  });

  it("names a relay other than the default", () => {
    expect(joinInstructions(token, "wss://relay.example").command).toBe("npx @benitolinito/multicode join --relay 'wss://relay.example'");
  });

  it("leaves the relay out for a direct invite URL, which says where the room is", () => {
    const url = inviteUrl({ listenHost: "192.168.1.5", port: 7337, code: "K7MNP-4XQ2R", token });
    expect(joinInstructions(url, "wss://relay.example").command).toBe("npx @benitolinito/multicode join");
  });

  it("puts the invite on its own line, and the lines together can be pasted into a join box", () => {
    const lines = joinInstructionLines(joinInstructions(token, "wss://relay.example"));
    expect(lines[1]).toMatch(/:$/);
    expect(lines[2]).toBe(token);
    expect(extractInvite(lines.join("\n"))).toBe(token);
    const url = inviteUrl({ listenHost: "192.168.1.5", port: 7337, code: "K7MNP-4XQ2R", token });
    expect(extractInvite(joinInstructionLines(joinInstructions(url)).join("\n"))).toBe(url);
  });
});

import { extractInvite } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { defaultRelayUrl, inviteUrl, joinCommandLine } from "./room-common.js";

describe("joinCommandLine", () => {
  const token = `K7MNP-4XQ2R.${"a".repeat(43)}`;

  it("joins through npx, so a guest needs nothing installed, and leaves the name to its default", () => {
    expect(joinCommandLine(token)).toBe(`npx @benitolinito/multicode join ${token}`);
    expect(joinCommandLine(token, defaultRelayUrl)).not.toContain("--name");
  });

  it("names a relay other than the default", () => {
    expect(joinCommandLine(token, "wss://relay.example")).toBe(`npx @benitolinito/multicode join ${token} --relay 'wss://relay.example'`);
  });

  it("quotes a direct invite URL for the shell", () => {
    const url = inviteUrl({ listenHost: "192.168.1.5", port: 7337, code: "K7MNP-4XQ2R", token });
    expect(joinCommandLine(url)).toBe(`npx @benitolinito/multicode join '${url}'`);
  });

  it("can itself be pasted into a join box", () => {
    expect(extractInvite(joinCommandLine(token, "wss://relay.example"))).toBe(token);
    const url = inviteUrl({ listenHost: "192.168.1.5", port: 7337, code: "K7MNP-4XQ2R", token });
    expect(extractInvite(joinCommandLine(url))).toBe(url);
  });
});

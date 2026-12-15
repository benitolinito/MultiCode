import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inviteShareText, marketplaceExtensionUrl, roomInvite } from "./invite.js";

describe("inviteShareText", () => {
  it("includes install instructions and the complete invitation token", () => {
    const token = "FXSGG-NC3GC.UDiVsUJ2RSD3AN8iAeAnIbIdLv_Z61NjLq0ST3FbVt4";
    const invitation = inviteShareText(token);

    expect(invitation).toContain(marketplaceExtensionUrl);
    expect(invitation).toContain("MultiCode: Join Room");
    expect(invitation.split("\n").at(-1)).toBe(token);
    expect(invitation.match(/https?:\/\/\S+/g)).toEqual([marketplaceExtensionUrl, "https://multicode.party/join/"]);
    expect(invitation.split(token)).toHaveLength(2);
    expect(invitation).not.toContain("FXSGG-NC3GC\n");
  });
});

describe("roomInvite", () => {
  const token = "FXSGG-NC3GC." + "k".repeat(43);
  const reviewer = token + "." + "r".repeat(43);
  it.each([token, reviewer, "wss://example.org/#token=" + token])("accepts a raw invite and a pasted VS Code invitation", (invite) => {
    const text = inviteShareText(invite);
    expect(roomInvite("  " + invite + "  ")).toBe(invite);
    expect(roomInvite(text)).toBe(invite);
    expect(roomInvite(text.replaceAll("\n", ""))).toBe(invite);
    expect(roomInvite(text.replaceAll("\n", " "))).toBe(invite);
    expect(roomInvite(text.replace("this invitation or the token", "the token"))).toBe(invite);
  });

  it("rejects unrelated prose, incomplete and ambiguous invitations", () => {
    expect(roomInvite("Message " + token)).toBeUndefined();
    expect(roomInvite(inviteShareText("FXSGG-NC3GC"))).toBeUndefined();
    expect(roomInvite(inviteShareText(token) + "\n" + inviteShareText(reviewer))).toBeUndefined();
    expect(roomInvite(inviteShareText(token) + " " + token)).toBeUndefined();
  });
});

describe("marketplaceExtensionUrl", () => {
  it("links to the extension ID the manifest publishes", () => {
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { publisher: string; name: string };
    expect(marketplaceExtensionUrl).toBe(`https://marketplace.visualstudio.com/items?itemName=${manifest.publisher}.${manifest.name}`);
  });
});

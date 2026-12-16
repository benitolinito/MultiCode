import { readFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { extractInvite, newReviewerInvite, parseInvite, publicRelayUrl } from "@multicode/protocol";
import { inviteShareText, joinPageUrl, marketplaceExtensionUrl } from "./invite.js";

describe("inviteShareText", () => {
  const token = "FXSGG-NC3GC.UDiVsUJ2RSD3AN8iAeAnIbIdLv_Z61NjLq0ST3FbVt4";

  it("says what MultiCode is, then how to join, then the token on its own line", () => {
    const invitation = inviteShareText(token);
    const lines = invitation.split("\n");

    expect(lines[0]).toContain("one shared Codex or Claude Code session");
    expect(lines[0]).toContain("end-to-end encrypted");
    expect(lines.findIndex((line) => line.includes(joinPageUrl))).toBeLessThan(lines.indexOf("npx @benitolinito/multicode join"));
    expect(invitation).toContain("paste this whole message into MultiCode");
    expect(lines.at(-1)).toBe(token);
    expect(lines.at(-2)).toMatch(/:$/);
  });

  it("never puts the token in a link, and includes it once", () => {
    const invitation = inviteShareText(` ${token}\n`);
    expect(invitation.match(/https?:\/\/\S+/g)).toEqual([joinPageUrl, marketplaceExtensionUrl]);
    expect(invitation.split(token)).toHaveLength(2);
    expect(invitation).not.toContain("FXSGG-NC3GC\n");
  });

  it("can be pasted whole into a join box, even one that drops line breaks", () => {
    const invitation = inviteShareText(token);
    expect(extractInvite(invitation)).toBe(token);
    expect(extractInvite(invitation.replace(/\n/g, ""))).toBe(token);
    expect(parseInvite(extractInvite(invitation), publicRelayUrl)).toMatchObject({ code: "FXSGG-NC3GC" });
  });

  it("carries a reviewer invite whole", () => {
    const reviewer = `FXSGG-NC3GC.${randomBytes(32).toString("base64url")}.${newReviewerInvite().segment}`;
    expect(extractInvite(inviteShareText(reviewer))).toBe(reviewer);
  });
});

describe("pasting the invite into a join box", () => {
  const token = "FXSGG-NC3GC." + "k".repeat(43);
  const reviewer = token + "." + "r".repeat(43);
  it.each([token, reviewer, "wss://example.org/v3/rooms/FXSGG-NC3GC#token=" + token])("finds %s in the whole message, with or without line breaks", (invite) => {
    const text = inviteShareText(invite);
    expect(extractInvite(text)).toBe(invite);
    expect(extractInvite(text.replaceAll("\n", ""))).toBe(invite);
    expect(extractInvite(text.replaceAll("\n", " "))).toBe(invite);
  });

  it("refuses two different invites and an incomplete one", () => {
    expect(() => extractInvite(inviteShareText(token) + "\n" + inviteShareText("GHJKM-NPQRS." + "m".repeat(43)))).toThrow(/more than one/);
    expect(() => parseInvite(extractInvite(inviteShareText("FXSGG-NC3GC")), publicRelayUrl)).toThrow();
  });
});

describe("marketplaceExtensionUrl", () => {
  it("links to the extension ID the manifest publishes", () => {
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { publisher: string; name: string };
    expect(marketplaceExtensionUrl).toBe(`https://marketplace.visualstudio.com/items?itemName=${manifest.publisher}.${manifest.name}`);
  });
});

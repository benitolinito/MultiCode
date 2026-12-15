import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inviteShareText, marketplaceExtensionUrl } from "./invite.js";

describe("inviteShareText", () => {
  it("includes install instructions and the complete invitation token", () => {
    const token = "FXSGG-NC3GC.UDiVsUJ2RSD3AN8iAeAnIbIdLv_Z61NjLq0ST3FbVt4";
    const invitation = inviteShareText(token);

    expect(invitation).toContain(marketplaceExtensionUrl);
    expect(invitation).toContain("MultiCode: Join Room");
    expect(invitation.split("\n").at(-1)).toBe(token);
    expect(invitation.match(/https?:\/\/\S+/g)).toEqual([marketplaceExtensionUrl, "https://benitolinito.github.io/MultiCode/join/"]);
    expect(invitation.split(token)).toHaveLength(2);
    expect(invitation).not.toContain("FXSGG-NC3GC\n");
  });
});

describe("marketplaceExtensionUrl", () => {
  it("links to the extension ID the manifest publishes", () => {
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { publisher: string; name: string };
    expect(marketplaceExtensionUrl).toBe(`https://marketplace.visualstudio.com/items?itemName=${manifest.publisher}.${manifest.name}`);
  });
});

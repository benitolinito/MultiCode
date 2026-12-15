export const marketplaceExtensionUrl = "https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode";

export const joinPageUrl = "https://multicode.party/join/";

/**
 * The invite people copy and send. Pasted whole into any join box, it still
 * works: `extractInvite` finds the token. The token stays on its own line,
 * after a line ending in a colon, so it is found even where line breaks are
 * dropped, and it never goes into a website URL.
 */
export function inviteShareText(token: string): string {
  return [
    "Join my MultiCode room: one shared Codex or Claude Code session you can prompt, steer and review with me, live. It's free, open source and end-to-end encrypted.",
    "",
    `To join, open ${joinPageUrl} and paste this whole message into MultiCode.`,
    "Or run this in a terminal and paste the message when it asks:",
    "npx @benitolinito/multicode join",
    "",
    "VS Code extension: " + marketplaceExtensionUrl,
    "",
    "Room token (keep it private):",
    token.trim(),
  ].join("\n");
}

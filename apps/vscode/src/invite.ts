export const marketplaceExtensionUrl = "https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode";

export function inviteShareText(token: string): string {
  return [
    "Join my MultiCode session",
    "",
    "In VS Code, run “MultiCode: Join Room” and paste the token below.",
    "Install for VS Code: " + marketplaceExtensionUrl,
    "Cursor, Windsurf or terminal: https://benitolinito.github.io/MultiCode/join/",
    "",
    "Keep this full token private:",
    token.trim(),
  ].join("\n");
}

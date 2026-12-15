import { parseInvite, publicRelayUrl } from "@multicode/protocol";

export const marketplaceExtensionUrl = "https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode";

const tokenLabel = "Keep this full token private:";

/** Native single-line inputs can strip all newlines from a pasted invitation.
 * Only unwrap our own invitation format. Never fish tokens out of arbitrary chat. */
export function roomInvite(value: string): string | undefined {
  const input = value.trim();
  const shared = input.startsWith("Join my MultiCode session");
  const parts = shared ? input.split(tokenLabel) : [input];
  if (shared && parts.length !== 2) return undefined;
  const invite = parts.at(-1)!.trim();
  if (/\s/.test(invite)) return undefined;
  try {
    parseInvite(invite, publicRelayUrl);
    return invite;
  } catch { return undefined; }
}

export function inviteShareText(token: string): string {
  return [
    "Join my MultiCode session",
    "",
    "In VS Code, run “MultiCode: Join Room” and paste this invitation or the token below.",
    "Install for VS Code: " + marketplaceExtensionUrl,
    "Cursor, Windsurf or terminal: https://multicode.party/join/",
    "",
    tokenLabel,
    token.trim(),
  ].join("\n");
}

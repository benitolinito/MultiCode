/**
 * Text that came from the room, the relay, an agent or the repository, without what could misstate it: control
 * characters, and the ones that reorder the text around them. Lines and tabs stay, and so does right-to-left text.
 */
export function plainText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, "");
}

/**
 * The same, made safe for a VS Code notification or an input box's message. Those turn `[label](command:...)` into a
 * link that runs the command when clicked, so the `](` that makes such a link is broken up, after anything between the
 * two is gone; the text otherwise reads the same.
 */
export function plainNotice(text: string): string {
  return plainText(text).replace(/\]\(/g, "] (");
}

/** A name or title someone else wrote, as an item of a VS Code picker, where `$(name)` in it would draw an icon. */
export function withoutIcons(text: string): string {
  return text.replaceAll("$(", "$\u200b(");
}

/** Said in the chat while a room is being started or joined and the relay (or a direct host) at `url` doesn't answer. */
export function unreachableMessage(url: string): string {
  let server = url;
  try { server = new URL(url).host; } catch { /* not a URL: shown as it was given */ }
  return `Can't reach ${server}, which connects people to the room. Still trying: check your internet connection, and any VPN or firewall that could block it.`;
}

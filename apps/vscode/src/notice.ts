/**
 * Text that came from the room (the host, the relay or another participant) made safe for a VS Code
 * notification. Notifications turn `[label](command:...)` into a link that runs the command when
 * clicked, so the `](` that makes such a link is broken up; the text otherwise reads the same.
 */
export function plainNotice(text: string): string {
  return text.replace(/\]\(/g, "] (");
}

/** Said in the chat while a room is being started or joined and the relay (or a direct host) at `url` doesn't answer. */
export function unreachableMessage(url: string): string {
  let server = url;
  try { server = new URL(url).host; } catch { /* not a URL: shown as it was given */ }
  return `Can't reach ${server}, which connects people to the room. Still trying: check your internet connection, and any VPN or firewall that could block it.`;
}

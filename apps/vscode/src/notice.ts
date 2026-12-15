/**
 * Text that came from the room (the host, the relay or another participant) made safe for a VS Code
 * notification. Notifications turn `[label](command:...)` into a link that runs the command when
 * clicked, so the `](` that makes such a link is broken up; the text otherwise reads the same.
 */
export function plainNotice(text: string): string {
  return text.replace(/\]\(/g, "] (");
}

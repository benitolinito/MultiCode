/** The most characters a client keeps of one item it is being sent in pieces. Hosts cut a finished message or output to
 * 60,000 (`fit.ts`), so whatever they later settle an item to is shorter than this. */
export const maxStreamedText = 200_000;
const keptText = maxStreamedText * 3 / 4;
const earlierTextMark = "… (earlier text isn't shown)\n\n";

/** `text` as it is, or when it is over `maxStreamedText` its newest part, below a line that says so. It is cut to less than
 * the limit, so that not every piece added after that copies the text again. */
export function newestText(text: string): string {
  if (text.length <= maxStreamedText) return text;
  const tail = text.slice(-keptText), code = tail.charCodeAt(0);
  // Not from the middle of a surrogate pair.
  return earlierTextMark + (code >= 0xdc00 && code <= 0xdfff ? tail.slice(1) : tail);
}

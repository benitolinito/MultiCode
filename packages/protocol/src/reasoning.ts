const maxHeadline = 60;

function plain(text: string): string {
  return text
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*|__|[*_~#>]/g, "")
    .replace(/\[([^[\]]*)\]\([^()]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function shorten(text: string): string {
  if (text.length <= maxHeadline) return text;
  const cut = text.slice(0, maxHeadline - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > maxHeadline / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/**
 * A short headline for an agent's thinking, such as "Planning the fix".
 * Codex reasoning summaries open each section with a bold title, which is used
 * as is (the newest one). For other thinking, the first sentence of the newest
 * paragraph is used. While the text is still streaming, a sentence that has not
 * finished yet is skipped in favour of the previous paragraph, so the headline
 * doesn't flicker through half-written words.
 */
export function reasoningHeadline(text: string, streaming = false): string | undefined {
  // The text can be long and comes from the host's agent, and this runs again on every redraw: each pattern here takes
  // time linear in it, so none may skip over a run of line breaks from each of them.
  const titles = [...text.matchAll(/^[ \t]*\*\*([^*\n]{2,120})\*\*[ \t]*$/gm)];
  const title = titles.at(-1)?.[1];
  if (title) return shorten(plain(title).replace(/[.:]$/, ""));

  const paragraphs = text.split(/\n[ \t\r]*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
  for (let index = paragraphs.length - 1; index >= 0; index -= 1) {
    const paragraph = plain(paragraphs[index]!);
    const end = /[.!?:](?:\s|$)/.exec(paragraph);
    const finished = !streaming || index < paragraphs.length - 1 || Boolean(end) || paragraph.length > maxHeadline + 10;
    if (!finished) continue;
    const sentence = (end ? paragraph.slice(0, end.index) : paragraph).trim();
    if (sentence.length >= 3) return shorten(sentence);
  }
  return undefined;
}

// Images attached to the prompt being written: pasted or dropped into the composer, shown as thumbnails above it, and
// sent with the prompt. A prompt must fit one encrypted frame, so each image is shrunk (scaled, then re-encoded) until
// all of them fit the budget together; small PNGs and GIFs go as they are.
import { elements, icon, node } from "./dom.js";
import { state } from "./state.js";

/** Mirrors `maxPromptImages`, `promptImageBudgetBytes` and `promptImageMediaTypes` in @multicode/protocol. */
const maxImages = 4;
const budgetChars = 180_000;
const keptAsIs = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** Agents scale anything larger down anyway. */
const maxSide = 1568;

export interface Attached { mediaType: string; data: string }
interface Source { file: Blob; type: string; bitmap?: ImageBitmap; encoded?: Attached }
let sources: Source[] = [];
let note = '';
let encoding: Promise<void> = Promise.resolve();

export const hasAttachments = () => sources.length > 0;
export const attachmentCount = () => sources.length;

/** The attachments as the prompt sends them, once any shrinking still under way is done. */
export async function attachedImages(): Promise<Attached[]> {
  await encoding;
  return sources.flatMap(source => source.encoded ? [source.encoded] : []);
}

export function clearAttachments() {
  sources = []; note = '';
  render();
}

const base64 = (bytes: ArrayBuffer) => {
  let binary = '';
  const view = new Uint8Array(bytes);
  for (let index = 0; index < view.length; index += 0x8000) binary += String.fromCharCode(...view.subarray(index, index + 0x8000));
  return btoa(binary);
};

/** One image re-encoded to fit `budget` base64 characters: WebP (or JPEG where WebP can't be written), smaller each try. */
function shrink(bitmap: ImageBitmap, budget: number): Attached | undefined {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) return undefined;
  let scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  let quality = 0.85;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    let url = canvas.toDataURL('image/webp', quality);
    if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/jpeg', quality);
    const [header = '', data = ''] = url.split(',');
    if (data.length <= budget) return { mediaType: header.slice(5, header.indexOf(';')), data };
    if (quality > 0.55) quality -= 0.15; else scale *= 0.75;
  }
  return undefined;
}

/** Encodes every attachment again with an equal share of the budget, as one more image takes some of it. */
async function encodeAll() {
  const share = Math.floor(budgetChars / Math.max(1, sources.length));
  for (const source of sources) {
    if (source.encoded && source.encoded.data.length <= share) continue;
    // A small PNG, JPEG or GIF goes byte for byte: a screenshot of code stays sharp.
    if (keptAsIs.includes(source.type) && source.file.size * 4 / 3 <= share) {
      source.encoded = { mediaType: source.type, data: base64(await source.file.arrayBuffer()) };
      continue;
    }
    source.bitmap ??= await createImageBitmap(source.file);
    const encoded = shrink(source.bitmap, share);
    if (encoded) source.encoded = encoded; else delete source.encoded;
  }
  const failed = sources.filter(source => !source.encoded);
  if (failed.length) { sources = sources.filter(source => source.encoded); note = 'An image was too large to send, even shrunk.'; }
}

/** Adds the image files among `files`; says why when the room can't take them. True when any file was an image. */
export function attachFiles(files: readonly File[]): boolean {
  const images = files.filter(file => file.type.startsWith('image/'));
  if (!images.length) return false;
  if (!state.canAttachImages) {
    note = state.canManageQueue ? 'The host runs an older MultiCode that can’t take images.' : 'The host decides who can prompt.';
    render();
    return true;
  }
  const room = maxImages - sources.length;
  note = images.length > room ? 'A prompt takes at most ' + maxImages + ' images.' : '';
  sources = [...sources, ...images.slice(0, Math.max(0, room)).map(file => ({ file, type: file.type }))];
  render();
  encoding = encoding.then(encodeAll).catch(() => { note = 'An image could not be read.'; sources = sources.filter(source => source.encoded); }).then(render);
  return true;
}

function remove(index: number) {
  sources = sources.filter((_, at) => at !== index);
  note = '';
  render();
  elements.prompt.focus();
}

export function render() {
  const tray = elements.attachments;
  tray.hidden = !sources.length && !note;
  const chips = sources.map((source, index) => {
    const chip = node('span', 'attachment' + (source.encoded ? '' : ' pending'));
    const label = 'Image ' + (index + 1);
    if (source.encoded) {
      const thumbnail = node('img');
      thumbnail.alt = label;
      thumbnail.src = 'data:' + source.encoded.mediaType + ';base64,' + source.encoded.data;
      chip.append(thumbnail);
    } else chip.append(node('span', 'attachment-placeholder', '…'));
    const close = node('button', 'icon attachment-remove');
    close.type = 'button';
    close.title = 'Remove ' + label.toLowerCase();
    close.setAttribute('aria-label', 'Remove ' + label.toLowerCase());
    close.append(icon('x'));
    close.addEventListener('click', () => remove(index));
    chip.append(close);
    return chip;
  });
  tray.replaceChildren(...chips, ...(note ? [node('span', 'attachment-note', note)] : []));
}

export function installAttachmentListeners(changed: () => void) {
  elements.prompt.addEventListener('paste', event => {
    const data = event.clipboardData;
    // Text copied from a page may come with a picture of it; the text is what was meant.
    if (!data || data.getData('text/plain')) return;
    if (attachFiles([...data.files])) { event.preventDefault(); changed(); }
  });
  elements.composer.addEventListener('dragover', event => {
    if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); elements.composer.classList.add('dropping'); }
  });
  elements.composer.addEventListener('dragleave', () => elements.composer.classList.remove('dropping'));
  elements.composer.addEventListener('drop', event => {
    elements.composer.classList.remove('dropping');
    const files = [...(event.dataTransfer?.files ?? [])];
    if (attachFiles(files)) { event.preventDefault(); changed(); }
  });
}

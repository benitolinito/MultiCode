// Fits any agent event into one sealed frame, by UTF-8 bytes. Pure: no Node imports, so clients can use it too.
// An event that already fits comes back as the same reference, so its bytes (and an approval's digest) never change.
import type { AgentEvent } from "./index.js";

/** UTF-8 bytes of an event's JSON, well under a sealed frame (256 KiB less framing) to leave room for wrappers. */
export const maxAgentEventBytes = 224 * 1024;
/** `preview` on tool events is a convenience copy of the tool's input; it gets a budget of its own. */
export const maxToolPreviewBytes = 16 * 1024;

/** The character cap agent text and output have always had. */
const maxEventText = 60_000;
/** Strings this short (IDs, types, short paths) are never cut. */
const keptStringBytes = 256;
const maxArrayItems = 200;
const stubStringBytes = 1024;
/** Room for `,"truncated":true,"omittedBytes":<n>` added after the cut. */
const flagBytes = 64;
const stubKeys = ["type", "threadId", "turnId", "itemId", "requestId", "approvalKind", "toolName", "displayName", "status", "exitCode", "summary"];

const encoder = new TextEncoder();
const jsonBytes = (value: unknown): number => encoder.encode(JSON.stringify(value) ?? "").length;

/** UTF-8 bytes of one UTF-16 unit at `index`: a surrogate pair counts 4 at its first unit; a lone surrogate encodes as U+FFFD. */
function unitBytes(text: string, index: number): { bytes: number; units: number } {
  const code = text.charCodeAt(index);
  if (code < 0x80) return { bytes: 1, units: 1 };
  if (code < 0x800) return { bytes: 2, units: 1 };
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return { bytes: 4, units: 2 };
  }
  return { bytes: 3, units: 1 };
}

/** The longest prefix of `text` within `max` UTF-8 bytes, cut on a code-point boundary. */
function utf8Prefix(text: string, max: number): { kept: string; bytes: number } {
  let index = 0, bytes = 0;
  while (index < text.length) {
    const unit = unitBytes(text, index);
    if (bytes + unit.bytes > max) break;
    bytes += unit.bytes;
    index += unit.units;
  }
  return { kept: text.slice(0, index), bytes };
}

/** `text` cut to at most `max` UTF-8 bytes on a code-point boundary (no marker); for byte caps outside events. */
export function truncateUtf8(text: string, max: number): string {
  return encoder.encode(text).length <= max ? text : utf8Prefix(text, max).kept;
}

interface Cut { value: unknown; omitted: number }

/** Every string over `keptStringBytes` cut to `cap` bytes with a visible marker; arrays capped when `capArrays`. */
function cutValue(value: unknown, cap: number, capArrays: boolean, sizes: Map<string, number>): Cut {
  if (typeof value === "string") {
    const bytes = sizes.get(value) ?? encoder.encode(value).length;
    sizes.set(value, bytes);
    if (bytes <= keptStringBytes || bytes <= cap) return { value, omitted: 0 };
    const { kept, bytes: keptBytes } = utf8Prefix(value, cap);
    const omitted = bytes - keptBytes;
    return { value: `${kept}\n…[${Math.ceil(omitted / 1024)} KB not shown]`, omitted };
  }
  if (Array.isArray(value)) {
    let omitted = 0;
    const items = capArrays && value.length > maxArrayItems ? value.slice(0, maxArrayItems) : value;
    if (items !== value) for (const dropped of value.slice(maxArrayItems)) omitted += jsonBytes(dropped);
    const next = items.map((item) => { const cut = cutValue(item, cap, capArrays, sizes); omitted += cut.omitted; return cut.value; });
    return { value: next, omitted };
  }
  if (value && typeof value === "object") {
    let omitted = 0;
    // fromEntries keeps a "__proto__" key as data, as JSON.parse made it.
    const next = Object.fromEntries(Object.entries(value).map(([key, item]) => { const cut = cutValue(item, cap, capArrays, sizes); omitted += cut.omitted; return [key, cut.value]; }));
    return { value: next, omitted };
  }
  return { value, omitted: 0 };
}

function longestString(value: unknown): number {
  if (typeof value === "string") return value.length * 3; // an upper bound on its UTF-8 bytes
  if (Array.isArray(value)) return value.reduce((max: number, item) => Math.max(max, longestString(item)), 0);
  if (value && typeof value === "object") return Object.values(value).reduce((max: number, item) => Math.max(max, longestString(item)), 0);
  return 0;
}

/**
 * Water-fill `value` into `budget` bytes: the largest cap C such that cutting every long string to C bytes fits.
 * Then, if needed, arrays are capped at 200 items and it is tried again. Undefined when neither fits.
 */
function waterFill(value: unknown, budget: number): Cut | undefined {
  const sizes = new Map<string, number>();
  for (const capArrays of [false, true]) {
    const at = (cap: number) => cutValue(value, cap, capArrays, sizes);
    const fits = (cut: Cut) => jsonBytes(cut.value) <= budget;
    const uncut = at(Infinity);
    if (fits(uncut)) return uncut; // only reached once arrays are capped
    let best = at(0);
    if (!fits(best)) continue;
    let low = 0, high = longestString(value);
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      const cut = at(middle);
      if (fits(cut)) { low = middle; best = cut; } else high = middle;
    }
    return best;
  }
  return undefined;
}

function stubString(value: unknown): unknown {
  return typeof value === "string" ? truncateUtf8(value, stubStringBytes) : value;
}

/** The last resort: the scalars that say what the event was, and for an approval what it asked. */
function stub(event: AgentEvent): Record<string, unknown> {
  const source = event as unknown as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of stubKeys) if (key in source && (source[key] === null || typeof source[key] !== "object")) result[key] = stubString(source[key]);
  if (event.type === "approval.requested") {
    const details = event.details && typeof event.details === "object" ? event.details : {};
    result.details = Object.fromEntries(["title", "summary", "toolName"].filter((key) => typeof details[key] === "string").map((key) => [key, stubString(details[key])]));
    const request = source.request && typeof source.request === "object" ? source.request as Record<string, unknown> : undefined;
    if (request) result.request = Object.fromEntries(["kind", "title"].filter((key) => typeof request[key] === "string").map((key) => [key, stubString(request[key])]));
  }
  return result;
}

/** Marks a cut event; `omittedBytes` adds to any count it already carried. */
function marked(event: Record<string, unknown>, omitted: number): AgentEvent {
  const before = typeof event.omittedBytes === "number" ? event.omittedBytes : 0;
  return { ...event, truncated: true, omittedBytes: before + Math.max(0, Math.round(omitted)) } as unknown as AgentEvent;
}

/**
 * Fit `event` into `maxAgentEventBytes` of UTF-8 JSON, deterministically: text and output keep their 60,000-character
 * cap; a tool preview is fitted to `maxToolPreviewBytes`; then the longest strings are cut evenly (each with a visible
 * "…[N KB not shown]" marker), then arrays capped, then a stub. Anything cut sets `truncated` and `omittedBytes`.
 */
export function fitAgentEvent(event: AgentEvent): AgentEvent {
  let current = event as unknown as Record<string, unknown>;
  const edit = () => { if (current === (event as unknown)) current = { ...current }; return current; };
  for (const field of ["text", "output"]) {
    const value = current[field];
    if (typeof value === "string" && value.length > maxEventText) { edit()[field] = value.slice(0, maxEventText); edit().truncated = true; }
  }
  if ((event.type === "tool.started" || event.type === "tool.completed") && current.preview !== undefined && jsonBytes(current.preview) > maxToolPreviewBytes) {
    const preview = waterFill(current.preview, maxToolPreviewBytes) ?? { value: undefined, omitted: jsonBytes(current.preview) };
    const { preview: _preview, ...rest } = current;
    current = marked(preview.value === undefined ? rest : { ...rest, preview: preview.value }, preview.omitted) as unknown as Record<string, unknown>;
  }
  const size = jsonBytes(current);
  if (size <= maxAgentEventBytes) return current as unknown as AgentEvent;
  const { truncated: _truncated, omittedBytes: _omittedBytes, ...body } = current;
  const fitted = waterFill(body, maxAgentEventBytes - flagBytes);
  if (fitted) return marked({ ...current, ...(fitted.value as Record<string, unknown>) }, fitted.omitted);
  const small = stub(current as unknown as AgentEvent);
  return { ...marked(small, 0), omittedBytes: Math.max(0, size - jsonBytes(small)) } as unknown as AgentEvent;
}

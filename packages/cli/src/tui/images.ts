// Images pasted into the terminal prompt with Ctrl+V, as Claude Code's CLI takes them. A terminal can't paste an image,
// so the clipboard is read with the platform's own tool: fixed programs with fixed arguments, never text from anyone.
// Those the system comes with are named by their full path; Linux's are found on PATH, which has no folder of the project.
// A prompt's images must fit one encrypted frame together; on macOS `sips` shrinks one that doesn't, elsewhere it is
// refused.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { imageMatchesType, promptImageBudgetBytes, type PromptImage } from "@multicode/protocol";
import { windowsEnvironmentValue } from "@multicode/protocol/windows-command";

/** A PNG read from the clipboard, as it was there. */
export type ReadClipboardImage = () => Promise<Buffer | undefined>;
/** `png` re-encoded to at most `budget` base64 characters, or undefined when it can't be made that small. */
export type ShrinkImage = (png: Buffer, budget: number) => Promise<PromptImage | undefined>;

/** An attached image: the clipboard's PNG, kept to encode again when another image takes some of the budget, and what is sent. */
export interface Attachment { original: Buffer; image: PromptImage }

/** Agents scale anything larger down anyway. */
const maxSide = 1568;
/** The clipboard tools' output is read whole; a screenshot of a large display is well under this. */
const maxOutputBytes = 128 * 1024 * 1024;

function run(file: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "buffer", maxBuffer: maxOutputBytes, timeout: 15_000, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

/** Windows' own PowerShell, which PATH, a folder in it or another PowerShell can't stand in for. */
const powershell = (): string => {
  const root = windowsEnvironmentValue(process.env, "SystemRoot");
  return root ? win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
};

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const isPng = (bytes: Buffer): boolean => imageMatchesType({ mediaType: "image/png", data: bytes.subarray(0, 16).toString("base64") });

/** The PNG in AppleScript's `«data PNGf…»` hex, as `osascript` prints the clipboard's picture. */
export function parseAppleScriptPng(output: string): Buffer | undefined {
  const hex = /^«data PNGf([0-9A-Fa-f]+)»\s*$/.exec(output)?.[1];
  return hex && hex.length % 2 === 0 ? Buffer.from(hex, "hex") : undefined;
}

/** Copies the clipboard's picture to stdout as base64 PNG, or prints nothing when there is none. */
const windowsScript = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type -AssemblyName System.Drawing",
  "$image = [System.Windows.Forms.Clipboard]::GetImage()",
  "if ($image -ne $null) { $stream = New-Object System.IO.MemoryStream; $image.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png); [Console]::Out.Write([Convert]::ToBase64String($stream.ToArray())) }",
].join("; ");

/**
 * The clipboard's picture as PNG, or undefined when it holds none. Throws, saying what to install, when Linux has no
 * clipboard tool.
 */
export const readClipboardImage: ReadClipboardImage = async () => {
  let bytes: Buffer | undefined;
  if (process.platform === "darwin") {
    // Fails when the clipboard holds no picture.
    bytes = await run("/usr/bin/osascript", ["-e", "the clipboard as «class PNGf»"]).then((output) => parseAppleScriptPng(output.toString("utf8")), () => undefined);
  } else if (process.platform === "win32") {
    bytes = await run(powershell(), ["-NoProfile", "-NonInteractive", "-STA", "-Command", windowsScript]).then((output) => {
      const text = output.toString("latin1").trim();
      return text ? Buffer.from(text, "base64") : undefined;
    }, () => undefined);
  } else {
    const tools: Array<[string, string[]]> = [
      ...(process.env.WAYLAND_DISPLAY ? [["wl-paste", ["--no-newline", "--type", "image/png"]] as [string, string[]]] : []),
      ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]],
    ];
    let found = false;
    for (const [tool, args] of tools) {
      try { bytes = await run(tool, args); found = true; break; } catch (error) { found ||= !missing(error); }
    }
    if (!found) throw new Error(`Pasting an image needs ${process.env.WAYLAND_DISPLAY ? "wl-paste (wl-clipboard) or xclip" : "xclip"}.`);
  }
  return bytes && isPng(bytes) ? bytes : undefined;
};

/** A PNG's width and height, from its header. */
function pngSize(png: Buffer): { width: number; height: number } | undefined {
  return png.length >= 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : undefined;
}

/** Sizes and JPEG qualities tried in turn, largest first. */
const shrinkSteps: Array<[side: number, quality: number]> = [[maxSide, 80], [maxSide, 60], [1280, 60], [1024, 60], [800, 55], [640, 50], [480, 50], [360, 45]];

/**
 * macOS: `png` as a JPEG scaled down until it fits, with `sips`. It works on files, in a private directory of its own
 * that is removed after.
 */
export const sipsShrink: ShrinkImage = async (png, budget) => {
  const directory = await mkdtemp(join(tmpdir(), "multicode-image-"));
  try {
    const source = join(directory, "clipboard.png"), target = join(directory, "shrunk.jpg");
    await writeFile(source, png, { mode: 0o600 });
    const size = pngSize(png), longest = size ? Math.max(size.width, size.height) : maxSide;
    for (const [side, quality] of shrinkSteps) {
      // -Z would enlarge a smaller picture. A picture sips can't read can't be shrunk.
      const converted = await run("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), "-Z", String(Math.min(side, longest)), source, "--out", target]).then(() => true, () => false);
      if (!converted) return undefined;
      const data = (await readFile(target)).toString("base64");
      if (data.length <= budget) return { mediaType: "image/jpeg", data };
    }
    return undefined;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

/** How images are shrunk here: with `sips` on macOS; elsewhere there is no tool to count on. */
export const defaultShrinkImage: ShrinkImage | undefined = process.platform === "darwin" ? sipsShrink : undefined;

/**
 * `originals` as they go with a prompt, each within an equal share of the budget: one already small enough stays as it
 * is, a PNG that fits goes byte for byte (a screenshot of code stays sharp), and the rest are shrunk. Says why when
 * one can't be made to fit.
 */
export async function fitImages(attached: ReadonlyArray<{ original: Buffer; image?: PromptImage }>, shrink: ShrinkImage | undefined): Promise<{ attachments: Attachment[] } | { error: string }> {
  const share = Math.floor(promptImageBudgetBytes / Math.max(1, attached.length));
  const attachments: Attachment[] = [];
  for (const { original, image } of attached) {
    if (image && image.data.length <= share) { attachments.push({ original, image }); continue; }
    const data = original.toString("base64");
    if (data.length <= share) { attachments.push({ original, image: { mediaType: "image/png", data } }); continue; }
    const shrunk = await shrink?.(original, share);
    if (shrunk) { attachments.push({ original, image: shrunk }); continue; }
    const each = attached.length > 1 ? ` each, with ${attached.length} images` : "";
    return { error: shrink ? "That image is too large to send, even shrunk." : `That image is too large to send (${kilobytes(original.length)}): a prompt's images can take about ${kilobytes(share * 3 / 4)}${each}. Paste a smaller or cropped one.` };
  }
  return { attachments };
}

const kilobytes = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1024))} KB`;

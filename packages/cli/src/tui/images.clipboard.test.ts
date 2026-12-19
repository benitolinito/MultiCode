// Reads a real clipboard with the platform's own tool, as Ctrl+V in the terminal UI does. It needs a desktop session
// (on Linux, an X display with xclip), so it runs only where MULTICODE_CLIPBOARD_TEST=1 says there is one: the CI
// clipboard job, or a developer's machine.
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readClipboardImage } from "./images.js";

const run = promisify(execFile);

/** A small PNG with a gradient, so a tool that re-encodes it still gives back the same size. */
function gradientPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4), crc = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width * 3 }, (_, x) => (x + y) % 256))])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const size = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

async function copyImage(file: string): Promise<void> {
  if (process.platform === "darwin") {
    await run("osascript", ["-e", `set the clipboard to (read (POSIX file ${JSON.stringify(file)}) as «class PNGf»)`]);
  } else if (process.platform === "win32") {
    const script = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; [System.Windows.Forms.Clipboard]::SetImage([System.Drawing.Image]::FromFile('${file.replaceAll("'", "''")}'))`;
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script]);
  } else {
    // xclip forks a child that stays to serve the selection and holds any pipes open, so wait for the parent to exit.
    await xclip(["-selection", "clipboard", "-t", "image/png", "-i", file]);
  }
}

async function copyText(text: string): Promise<void> {
  if (process.platform === "darwin") await run("osascript", ["-e", `set the clipboard to ${JSON.stringify(text)}`]);
  else if (process.platform === "win32") await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", `Set-Clipboard -Value '${text}'`]);
  else await xclip(["-selection", "clipboard", "-i"], text);
}

function xclip(args: string[], input?: string): Promise<void> {
  const child = spawn("xclip", args, { stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore"] });
  if (input !== undefined) child.stdin?.end(input);
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`xclip exited ${code}`)));
  });
}

describe.runIf(process.env.MULTICODE_CLIPBOARD_TEST === "1")(`clipboard image paste on ${process.platform}`, () => {
  let directory: string;
  beforeAll(async () => { directory = await mkdtemp(path.join(tmpdir(), "mc-clipboard-")); });
  afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

  it("reads the picture on the clipboard as a PNG of the same size", async () => {
    const png = gradientPng(64, 48);
    const file = path.join(directory, "copied.png");
    await writeFile(file, png);
    await copyImage(file);
    const read = await readClipboardImage();
    expect(read, "an image was read").toBeDefined();
    expect(size(read as Buffer)).toEqual({ width: 64, height: 48 });
  }, 30_000);

  it("reads nothing when the clipboard holds text", async () => {
    await copyText("not a picture");
    expect(await readClipboardImage()).toBeUndefined();
  }, 30_000);
});

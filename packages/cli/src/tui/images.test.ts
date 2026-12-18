import { randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { imageMatchesType, promptImageBudgetBytes } from "@multicode/protocol";
import { fitImages, parseAppleScriptPng, sipsShrink } from "./images.js";

/** A PNG of random pixels, which no encoder can make much smaller. */
function noisePng(width: number, height: number): Buffer {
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
  const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), randomBytes(width * 3)])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

describe("clipboard images", () => {
  it("reads the PNG out of what osascript prints for the clipboard", () => {
    expect(parseAppleScriptPng("«data PNGf89504E470D0A1A0A»\n")).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(parseAppleScriptPng("«data TIFF4D4D»")).toBeUndefined();
    expect(parseAppleScriptPng("«data PNGf89504»")).toBeUndefined();
    expect(parseAppleScriptPng("")).toBeUndefined();
  });

  it("sends a small PNG as it is, and shrinks only what is over its share as more images come", async () => {
    const small = noisePng(4, 4);
    const one = await fitImages([{ original: small }], undefined);
    expect(one).toEqual({ attachments: [{ original: small, image: { mediaType: "image/png", data: small.toString("base64") } }] });
    // Over half the budget: alone it fits, with a second image it is shrunk to half.
    const large = noisePng(160, 160);
    const shrink = vi.fn(async (_png: Buffer, budget: number) => ({ mediaType: "image/jpeg" as const, data: "A".repeat(budget - 10) }));
    expect(large.toString("base64").length).toBeGreaterThan(promptImageBudgetBytes / 2);
    const alone = await fitImages([{ original: large }], shrink);
    expect(shrink).not.toHaveBeenCalled();
    const two = await fitImages([...("attachments" in alone ? alone.attachments : []), { original: small }], shrink);
    expect(shrink).toHaveBeenCalledWith(large, promptImageBudgetBytes / 2);
    expect("attachments" in two && two.attachments.map((attachment) => attachment.image.mediaType)).toEqual(["image/jpeg", "image/png"]);
  });

  it("refuses an image too large to send where nothing can shrink it, saying how large is allowed", async () => {
    const large = noisePng(300, 300);
    expect(await fitImages([{ original: large }], undefined)).toEqual({ error: expect.stringMatching(/^That image is too large to send \(\d+ KB\): a prompt's images can take about 132 KB\. Paste a smaller or cropped one\.$/) });
    expect(await fitImages([{ original: large }], async () => undefined)).toEqual({ error: "That image is too large to send, even shrunk." });
  });

  it.runIf(process.platform === "darwin")("shrinks a large picture to a JPEG under the budget with sips", async () => {
    const large = noisePng(1200, 900);
    const shrunk = await sipsShrink(large, 60_000);
    expect(shrunk?.mediaType).toBe("image/jpeg");
    expect(shrunk!.data.length).toBeLessThanOrEqual(60_000);
    expect(imageMatchesType(shrunk!)).toBe(true);
    // A PNG sips can't read is not shrunk, and says nothing of sips.
    expect(await sipsShrink(Buffer.concat([large.subarray(0, 8), Buffer.alloc(64)]), 60_000)).toBeUndefined();
  }, 30_000);
});

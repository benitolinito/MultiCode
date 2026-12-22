import { describe, expect, it } from "vitest";
import { rawBytes } from "./node.js";

describe("rawBytes", () => {
  it("returns a Buffer as is", () => {
    const data = Buffer.from([1, 2, 3]);
    expect(rawBytes(data)).toBe(data);
  });

  it("views an ArrayBuffer without copying it", () => {
    const data = new Uint8Array([4, 5, 6]).buffer;
    const bytes = rawBytes(data);
    expect([...bytes]).toEqual([4, 5, 6]);
    expect(bytes.buffer).toBe(data);
  });

  it("joins a fragmented message", () => {
    expect([...rawBytes([Buffer.from([1]), Buffer.from([2, 3])])]).toEqual([1, 2, 3]);
    expect(rawBytes([]).byteLength).toBe(0);
  });
});

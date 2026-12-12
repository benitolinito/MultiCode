import path from "node:path";
import { describe, expect, it } from "vitest";
import { roomPath } from "./tools.js";

describe("roomPath", () => {
  it("sends a workspace file as a /-separated relative path from a Windows host", () => {
    const win = path.win32;
    expect(roomPath("C:\\work", "C:\\work\\src\\a.ts", win)).toBe("src/a.ts");
    expect(roomPath("C:\\work", "c:\\work\\shots\\a.png", win)).toBe("shots/a.png");
    expect(roomPath("C:\\work", "src\\a.ts", win)).toBe("src/a.ts");
    // Outside the workspace, or on another drive, the host's own path is all there is.
    expect(roomPath("C:\\work", "C:\\elsewhere\\a.ts", win)).toBe("C:\\elsewhere\\a.ts");
    expect(roomPath("C:\\work", "D:\\work\\a.ts", win)).toBe("D:\\work\\a.ts");
    expect(roomPath("C:\\work", "C:\\work", win)).toBe("C:\\work");
    expect(roomPath("C:\\work", "C:\\work\\..foo\\a.ts", win)).toBe("..foo/a.ts");
  });

  it("is unchanged on POSIX, where a backslash is part of a name", () => {
    const posix = path.posix;
    expect(roomPath("/work", "/work/src/a.ts", posix)).toBe("src/a.ts");
    expect(roomPath("/work", "/work/odd\\name.ts", posix)).toBe("odd\\name.ts");
    expect(roomPath("/work", "/elsewhere/a.ts", posix)).toBe("/elsewhere/a.ts");
    expect(roomPath(undefined, "/work/a.ts", posix)).toBe("/work/a.ts");
    expect(roomPath("/work", "a.ts", posix)).toBe("a.ts");
  });
});

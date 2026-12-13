import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findTarball, globalLayout } from "../smoke-npm.mjs";

const scratch = mkdtempSync(join(tmpdir(), "smoke-npm-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("findTarball", () => {
  it("takes a tarball, or the one .tgz in a folder", () => {
    const one = join(scratch, "one");
    mkdirSync(one);
    writeFileSync(join(one, "benitolinito-multicode-1.2.3.tgz"), "");
    writeFileSync(join(one, "notes.md"), "");
    expect(findTarball(join(one, "benitolinito-multicode-1.2.3.tgz"))).toBe(join(one, "benitolinito-multicode-1.2.3.tgz"));
    expect(findTarball(one)).toBe(join(one, "benitolinito-multicode-1.2.3.tgz"));
  });

  it("refuses a folder with no tarball or several", () => {
    const none = join(scratch, "none");
    mkdirSync(none);
    expect(() => findTarball(none)).toThrow(/expected one \.tgz .*found none/);
    writeFileSync(join(none, "a.tgz"), "");
    writeFileSync(join(none, "b.tgz"), "");
    expect(() => findTarball(none)).toThrow(/found a\.tgz, b\.tgz/);
    expect(() => findTarball(join(scratch, "missing.tgz"))).toThrow(/does not exist/);
  });
});

describe("globalLayout", () => {
  it("follows npm's global prefix layout", () => {
    expect(globalLayout("/p", "linux")).toEqual({ packageDir: join("/p", "lib", "node_modules", "@benitolinito", "multicode"), command: join("/p", "bin", "multicode") });
    expect(globalLayout("/p", "darwin")).toEqual(globalLayout("/p", "linux"));
    expect(globalLayout("C:\\p", "win32")).toEqual({ packageDir: join("C:\\p", "node_modules", "@benitolinito", "multicode"), command: join("C:\\p", "multicode.cmd") });
  });
});

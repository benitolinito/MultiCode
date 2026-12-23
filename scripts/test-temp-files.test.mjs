import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useRunFolder } from "./test-temp-files.mjs";

let parent = "";
afterEach(() => rmSync(parent, { recursive: true, force: true }));

it("gives a run its own temporary folder and removes it, with folders left by runs killed long ago", () => {
  parent = mkdtempSync(path.join(tmpdir(), "multicode-run-folder-"));
  const old = path.join(parent, "mc-tests-killed");
  for (const name of ["mc-tests-killed", "mc-tests-running", "someone-elses"]) mkdirSync(path.join(parent, name));
  writeFileSync(path.join(old, "large.bin"), "x");
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const name of ["mc-tests-killed", "someone-elses"]) utimesSync(path.join(parent, name), twoDaysAgo, twoDaysAgo);

  const env = { TEMP: parent };
  const finish = useRunFolder(env, parent);
  expect(path.dirname(env.TEMP)).toBe(parent);
  expect(env.TMP).toBe(env.TEMP);
  mkdirSync(path.join(env.TEMP, "left", "behind"), { recursive: true });
  const folder = env.TEMP;
  finish();
  expect(existsSync(folder)).toBe(false);
  expect(env).toEqual({ TEMP: parent });
  expect(readdirSync(parent).sort()).toEqual(["mc-tests-running", "someone-elses"]);
});

it.runIf(process.platform === "win32")("runs the tests in that folder", () => {
  expect(path.basename(tmpdir())).toMatch(/^mc-tests-/);
});

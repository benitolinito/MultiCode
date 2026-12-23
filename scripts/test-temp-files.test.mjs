import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runFolderVariable, useRunFolder } from "./test-temp-files.mjs";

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
  const folder = env[runFolderVariable];
  expect(path.dirname(folder)).toBe(parent);
  mkdirSync(path.join(folder, "left", "behind"), { recursive: true });
  finish();
  expect(existsSync(folder)).toBe(false);
  expect(env).toEqual({ TEMP: parent });
  expect(readdirSync(parent).sort()).toEqual(["mc-tests-running", "someone-elses"]);
});

it.runIf(process.platform === "win32")("gives the tests that folder, and the programs they start the usual one", () => {
  expect(path.basename(tmpdir())).toMatch(/^mc-tests-/);
  expect(execFileSync(process.execPath, ["-p", "os.tmpdir()"], { encoding: "utf8" }).trim()).toBe(path.dirname(tmpdir()));
});

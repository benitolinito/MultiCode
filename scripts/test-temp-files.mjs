// vitest's global setup: on Windows, one temporary folder per test run, removed when the run ends. Tests make thousands of
// folders in the temporary folder, some of them megabytes, and unlike macOS and Linux, Windows never empties it.
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const prefix = "mc-tests-";
const dayMs = 24 * 60 * 60 * 1000;

/** Best effort: a process a test started may still hold a file, and then the next day's run removes the folder. */
function remove(folder) {
  try { rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Still in use. */ }
}

/** Names the run's folder to the workers, for test-temp-setup.mjs. */
export const runFolderVariable = "MULTICODE_TEST_TEMP";

/**
 * Makes a new folder in `parent`, names it in `env`, and returns what removes it. Folders of runs that were killed go after a day.
 *
 * TEMP and TMP stay as they are. Git Bash takes its /tmp from whichever of its programs started first, for every one running, so a
 * shell a test started would give them all this folder, and removing it would leave shells outside the tests without a /tmp.
 */
export function useRunFolder(env, parent, now = Date.now()) {
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(prefix)) continue;
    const folder = path.join(parent, name);
    try { if (now - statSync(folder).mtimeMs > dayMs) remove(folder); } catch { /* Another run removed it. */ }
  }
  const folder = mkdtempSync(path.join(parent, prefix));
  env[runFolderVariable] = folder;
  return () => {
    delete env[runFolderVariable];
    remove(folder);
  };
}

export default function setup() {
  // vitest calls this for the whole run and again for a project that extends its config.
  if (process.platform !== "win32" || process.env[runFolderVariable]) return undefined;
  return useRunFolder(process.env, tmpdir());
}

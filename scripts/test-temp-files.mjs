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

/** Points `env` at a new folder in `parent`, and returns what removes it. Folders of runs that were killed go after a day. */
export function useRunFolder(env, parent, now = Date.now()) {
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(prefix)) continue;
    const folder = path.join(parent, name);
    try { if (now - statSync(folder).mtimeMs > dayMs) remove(folder); } catch { /* Another run removed it. */ }
  }
  const folder = mkdtempSync(path.join(parent, prefix));
  const previous = { TEMP: env.TEMP, TMP: env.TMP };
  // os.tmpdir() reads TEMP, then TMP; the workers and the processes tests start inherit both.
  env.TEMP = env.TMP = folder;
  return () => {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete env[key]; else env[key] = value;
    remove(folder);
  };
}

export default function setup() {
  // vitest calls this for the whole run and again for a project that extends its config.
  if (process.platform !== "win32" || path.basename(tmpdir()).startsWith(prefix)) return undefined;
  return useRunFolder(process.env, tmpdir());
}

// Before each test file: os.tmpdir() is the run's folder (see test-temp-files.mjs), here only, not in the programs tests start.
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { runFolderVariable } from "./test-temp-files.mjs";

const folder = process.env[runFolderVariable];
if (folder) {
  const { tmpdir } = os;
  const usual = tmpdir();
  // A test that sets TEMP itself still gets what it set.
  os.tmpdir = () => tmpdir() === usual ? folder : tmpdir();
  // For `import { tmpdir } from "node:os"` too.
  syncBuiltinESMExports();
}

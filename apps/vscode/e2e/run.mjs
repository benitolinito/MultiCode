#!/usr/bin/env node
// Installs a packaged VSIX into a real, downloaded VS Code and runs
// harness/suite.cjs inside its extension host: the installed extension must be
// the expected version, activate without throwing, and register every command
// it contributes. CI runs it on the engines floor (1.96.0) and on stable.
//
//   node apps/vscode/e2e/run.mjs <vscodeVersion|stable> <path/to/extension.vsix>
//
// EXPECTED_VERSION is the version the VSIX must report; CI passes the version
// the build job read. Linux needs a display: run it under `xvfb-run -a`.
// Downloads are cached in apps/vscode/.vscode-test (gitignored). This folder is
// not in the VSIX `files` allowlist and has no *.test.* files, so it never
// ships and vitest never picks it up.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from "@vscode/test-electron";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, "..");

const [version, vsixArg] = process.argv.slice(2);
if (!version || !vsixArg) {
  console.error("Usage: node apps/vscode/e2e/run.mjs <vscodeVersion|stable> <path/to/extension.vsix>");
  process.exit(2);
}
const vsix = resolve(vsixArg);
if (!existsSync(vsix)) {
  console.error(`VSIX not found: ${vsix}`);
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
// The harness looks the installed VSIX up by this ID, so it follows the manifest's publisher.
const extensionId = `${manifest.publisher}.${manifest.name}`;
let expectedVersion = process.env.EXPECTED_VERSION;
if (!expectedVersion) {
  expectedVersion = manifest.version;
  console.log(`EXPECTED_VERSION is not set; expecting ${expectedVersion} from apps/vscode/package.json.`);
}

const scratch = mkdtempSync(join(tmpdir(), "multicode-e2e-"));
const extensionsDir = join(scratch, "extensions");
const userDataDir = join(scratch, "user-data");
const workspaceDir = join(scratch, "workspace");
for (const dir of [extensionsDir, userDataDir, workspaceDir]) mkdirSync(dir);

let exitCode = 1;
try {
  const vscodeExecutablePath = await downloadAndUnzipVSCode({ version, cachePath: join(appDir, ".vscode-test") });

  // reuseMachineInstall stops the helper adding its own --extensions-dir and
  // --user-data-dir; the scratch ones below are used instead.
  const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath, { reuseMachineInstall: true });
  const install = spawnSync(
    cli,
    [...cliArgs, "--install-extension", vsix, "--force", "--extensions-dir", extensionsDir, "--user-data-dir", userDataDir],
    { stdio: "inherit", shell: process.platform === "win32" },
  );
  if (install.status !== 0) throw new Error(`Installing ${vsix} failed (exit ${install.status ?? install.signal}).`);

  exitCode = await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: join(here, "harness"),
    extensionTestsPath: join(here, "harness", "suite.cjs"),
    extensionTestsEnv: { EXPECTED_VERSION: expectedVersion, MULTICODE_E2E_EXTENSION_ID: extensionId, MULTICODE_E2E_EXTENSIONS_DIR: extensionsDir },
    launchArgs: [
      workspaceDir,
      "--extensions-dir", extensionsDir,
      "--user-data-dir", userDataDir,
      "--disable-workspace-trust",
      "--skip-welcome",
    ],
  });
} catch (error) {
  console.error(`VS Code ${version} e2e failed: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A VS Code process still holding a file must not mask the test result.
  }
}
process.exit(exitCode);

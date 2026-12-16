import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** The oldest Node.js the CLI runs on (its package.json `engines`: >=22.5). Imports nothing from vscode. */
export const minimumNodeVersion = "22.5";

export const nodeDownloadUrl = "https://nodejs.org/";

/** Whether `version` (`v22.4.1` or `22.4.1`) is older than `minimumNodeVersion`. A version it cannot read is not called old. */
export function nodeTooOld(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major < 22 || (major === 22 && minor < 5);
}

/** A launch that failed because there is no `node` on PATH: `runsNode` says the CLI runs on node rather than a configured program. */
export function nodeMissing(error: unknown, runsNode: boolean): boolean {
  return runsNode && (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** The version of the `node` that `env`'s PATH finds, or undefined when it does not run. */
export function nodeVersion(env: NodeJS.ProcessEnv, timeout = 5_000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("node", ["--version"], { env, timeout }, (error, stdout) => resolve(error ? undefined : stdout.trim()));
  });
}

/**
 * Whether the extension runs from a MultiCode repository checkout, where
 * `npm run setup:cli` builds the CLI: an Extension Development Host, or no
 * bundled CLI with the repository's packages/cli next to the extension.
 */
export function fromSourceCheckout(extensionPath: string, development: boolean): boolean {
  if (development) return true;
  return !existsSync(path.join(extensionPath, "dist/multicode-cli.mjs")) && existsSync(path.resolve(extensionPath, "../../packages/cli/package.json"));
}

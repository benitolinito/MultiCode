import type { AgentProvider } from "@multicode/protocol";

/**
 * Which agent CLI versions MultiCode works with. MultiCode runs the user's own
 * `claude` and `codex` from PATH on purpose, not the Agent SDK's per-platform
 * binary: the VSIX cannot ship that binary, so this keeps CLI and VSIX hosts on
 * the same Claude and on the user's own login and updates (docs/design/hardening/
 * adapter-tests.md, bundled-claude-binary). The binary that talks to MultiCode
 * can therefore be older or newer than the one it was built and tested against.
 * This contract is how it says so.
 *
 * - `builtAgainst` (Claude only) must equal the Agent SDK's `claudeCodeVersion`.
 *   It is a tripwire: versions.test.ts fails on an SDK bump until someone
 *   updates it deliberately (and re-records the fixtures).
 * - `minimum` is the oldest version with evidence that it works, a recorded
 *   fixture at that version. Older binaries get a warning, never a refusal.
 * - `testedThrough` is the newest version MultiCode has been checked against.
 *   Newer binaries are only mentioned by `multicode doctor`, for bug reports.
 *
 * The Codex minimum is the vendored app-server schema's version (see
 * src/generated/codex/VERSION). Lower it only after
 * `node scripts/codex-types.mjs --probe <version>` passes for that version.
 */
export const agentVersionContracts = {
  claude: { builtAgainst: "2.1.345", minimum: "2.1.327", testedThrough: "2.1.352", update: "claude update" },
  codex: { minimum: "0.157.0", testedThrough: "0.178.0", update: "npm i -g @openai/codex@latest" },
} as const;

export type AgentVersionStatus = "ok" | "older" | "newer" | "unknown";

export interface AgentVersionCheck {
  status: AgentVersionStatus;
  version?: string;
  message?: string;
}

/** The first version number in `--version` output, such as '2.1.341 (Claude Code)' or 'codex-cli 0.157.0'. */
export function parseAgentVersion(output: string): string | undefined {
  return /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/.exec(output)?.[0];
}

/** Negative when `a` is older than `b`. Numeric per part; a prerelease sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const split = (version: string) => {
    const [release = "", prerelease] = version.split(/-(.*)/s, 2);
    return { parts: release.split(".").map((part) => Number.parseInt(part, 10) || 0), prerelease };
  };
  const left = split(a);
  const right = split(b);
  for (let index = 0; index < Math.max(left.parts.length, right.parts.length); index += 1) {
    const difference = (left.parts[index] ?? 0) - (right.parts[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  if (left.prerelease === undefined || right.prerelease === undefined) return left.prerelease === right.prerelease ? 0 : left.prerelease === undefined ? 1 : -1;
  const leftIds = left.prerelease.split(".");
  const rightIds = right.prerelease.split(".");
  for (let index = 0; index < Math.max(leftIds.length, rightIds.length); index += 1) {
    const l = leftIds[index];
    const r = rightIds[index];
    if (l === undefined || r === undefined) return l === undefined ? -1 : 1;
    if (l === r) continue;
    const ln = /^\d+$/.test(l) ? Number(l) : undefined;
    const rn = /^\d+$/.test(r) ? Number(r) : undefined;
    if (ln !== undefined && rn !== undefined) return Math.sign(ln - rn);
    if (ln !== undefined || rn !== undefined) return ln !== undefined ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

/**
 * How `output` (the agent's `--version`) compares with the contract.
 * `executablePath` is the binary that actually runs, named in the message:
 * the VS Code extension puts the ChatGPT extension's Codex first on PATH, and
 * `npm i -g` does not update that one.
 */
export function checkAgentVersion(provider: AgentProvider, output: string, executablePath?: string): AgentVersionCheck {
  const name = provider === "claude" ? "Claude Code" : "Codex";
  const version = parseAgentVersion(output);
  if (!version) return { status: "unknown", message: `Could not read the ${name} version, so MultiCode cannot tell whether it is supported.` };
  const contract = agentVersionContracts[provider];
  const at = executablePath ? ` (${executablePath})` : "";
  if (compareVersions(version, contract.minimum) < 0) {
    const fix = provider === "codex" && executablePath?.includes("openai.chatgpt")
      ? "This Codex comes with the ChatGPT VS Code extension: update that extension."
      : `Update it with \`${contract.update}\`.`;
    return { status: "older", version, message: `${name} ${version}${at} is older than MultiCode supports (minimum ${contract.minimum}). ${fix}` };
  }
  if (compareVersions(version, contract.testedThrough) > 0) return { status: "newer", version, message: `${name} ${version} is newer than MultiCode has been tested with (through ${contract.testedThrough}).` };
  return { status: "ok", version };
}

#!/usr/bin/env node
// Extracts one version's section from a CHANGELOG.md whose versions are bare
// `## <version>` headings. Used by CI to turn the packaged version's section
// into the GitHub release notes.
//
//   node scripts/changelog.mjs section <version> [file]
//
// Prints the section to stdout, or exits 1 if the changelog has no non-empty
// section for that version. `file` defaults to apps/vscode/CHANGELOG.md.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Returns the trimmed body of the `## <version>` section, or null when the
 * heading is missing or the section is empty. The heading must match exactly
 * (after trimming), so 0.4.1 never matches 0.4.18.
 *
 * @param {string} markdown
 * @param {string} version
 * @returns {string | null}
 */
export function changelogSection(markdown, version) {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const heading = `## ${version.trim()}`;
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end).join("\n").trim();
  return body === "" ? null : body;
}

/**
 * @param {string[]} argv arguments after the script path
 * @returns {number} exit code
 */
export function main(argv, io = { out: process.stdout, err: process.stderr }) {
  const [command, version, file = "apps/vscode/CHANGELOG.md"] = argv;
  if (command !== "section" || !version) {
    io.err.write("Usage: node scripts/changelog.mjs section <version> [file]\n");
    return 2;
  }
  let markdown;
  try {
    markdown = readFileSync(file, "utf8");
  } catch (error) {
    io.err.write(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const section = changelogSection(markdown, version);
  if (section === null) {
    io.err.write(`CHANGELOG.md has no section for ${version}\n`);
    return 1;
  }
  io.out.write(`${section}\n`);
  return 0;
}

// Compare real paths: Node resolves symlinks for the ESM entry's
// import.meta.url but not for argv[1], so a plain comparison would make the
// CLI silently print nothing and exit 0 when run through a symlinked path.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = main(process.argv.slice(2));
}

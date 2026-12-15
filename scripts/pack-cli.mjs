#!/usr/bin/env node
// Builds the npm package of the MultiCode CLI, @benitolinito/multicode, and
// packs it. Nothing is published: see RELEASING.md for that.
//
//   npm run pack:cli [-- --no-tsc] [-- --no-pack]
//
// Writes packages/cli/npm/package/ (git-ignored) with:
//   package.json       generated here (npmManifest); the version is productVersion
//   bin/multicode.mjs  the CLI as one esbuild bundle, built with the same options
//                      as the VSIX's dist/multicode-cli.mjs (apps/vscode/scripts/bundle.mjs)
//   README.md          packages/cli/README.md, the npm page
//   LICENSE            packages/cli/LICENSE
// then runs `npm pack` there, which writes packages/cli/npm/benitolinito-multicode-<version>.tgz.
// The workspace packages stay private; the package has no runtime dependencies.
//
//   --no-tsc   skip `tsc -b` (the @multicode/* packages resolve through their dist/ exports)
//   --no-pack  write the package folder only
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const packageName = "@benitolinito/multicode";
export const binName = "multicode";
export const binPath = "bin/multicode.mjs";
/** npm Trusted Publishing checks that repository.url names the repository the workflow runs in. */
export const repositoryUrl = "git+https://github.com/benitolinito/MultiCode.git";
export const nodeEngines = ">=22.5";

const defaultRoot = fileURLToPath(new URL("..", import.meta.url));
const versionPattern = /export const productVersion = "([^"]*)";/;

/** The npm package folder and the folder its tarball is packed into. */
export function outputPaths(root = defaultRoot) {
  const out = join(root, "packages/cli/npm");
  return { out, dir: join(out, "package") };
}

/**
 * The product version: packages/protocol/src/version.ts's productVersion,
 * which must equal apps/vscode/package.json's version.
 */
export function productVersionOf(root = defaultRoot) {
  const match = versionPattern.exec(readFileSync(join(root, "packages/protocol/src/version.ts"), "utf8"));
  if (!match) throw new Error("packages/protocol/src/version.ts has no productVersion");
  const version = match[1];
  const extension = JSON.parse(readFileSync(join(root, "apps/vscode/package.json"), "utf8")).version;
  if (version !== extension) throw new Error(`productVersion ${version} does not match apps/vscode/package.json's version ${extension}; run npm run release:prepare`);
  return version;
}

/** package.json of the published CLI. */
export function npmManifest(version) {
  return {
    name: packageName,
    version,
    description: "Multiplayer Codex and Claude Code in your terminal. Share a session, queue prompts, steer the agent and review live diffs with teammates in VS Code or the CLI.",
    keywords: ["multicode", "cli", "terminal", "codex", "openai codex", "claude code", "claude", "coding agent", "ai coding", "ai agent", "pair programming", "ai pair programming", "code review", "vscode", "mob programming", "live share", "live share alternative", "collaboration", "multiplayer", "shared session", "end-to-end encryption"],
    homepage: "https://multicode.party/",
    bugs: { url: "https://github.com/benitolinito/MultiCode/issues" },
    repository: { type: "git", url: repositoryUrl, directory: "packages/cli" },
    license: "MIT",
    type: "module",
    bin: { [binName]: binPath },
    files: [binPath],
    engines: { node: nodeEngines },
    publishConfig: { access: "public", provenance: true },
  };
}

/**
 * What is wrong with a generated package folder, as a list of problems; empty
 * when it is ready to pack.
 */
export function checkPackage(dir, expectedVersion) {
  const problems = [];
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) return [`${manifestPath} is missing`];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.name !== packageName) problems.push(`name is ${JSON.stringify(manifest.name)}, not ${packageName}`);
  if (manifest.version !== expectedVersion) problems.push(`version is ${JSON.stringify(manifest.version)}, not the product version ${expectedVersion}`);
  if (manifest.private) problems.push("package.json is private");
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"]) {
    if (manifest[field] && Object.keys(manifest[field]).length) problems.push(`${field} must be empty: the bundle carries everything (${Object.keys(manifest[field]).join(", ")})`);
  }
  if (manifest.scripts && Object.keys(manifest.scripts).length) problems.push("package.json must have no scripts");
  if (manifest.bin?.[binName] !== binPath) problems.push(`bin.${binName} is ${JSON.stringify(manifest.bin?.[binName])}, not ${binPath}`);
  if (manifest.engines?.node !== nodeEngines) problems.push(`engines.node is ${JSON.stringify(manifest.engines?.node)}, not ${nodeEngines}`);
  if (manifest.repository?.url !== repositoryUrl) problems.push(`repository.url is ${JSON.stringify(manifest.repository?.url)}, not ${repositoryUrl}`);
  for (const file of [binPath, "README.md", "LICENSE"]) {
    if (!existsSync(join(dir, file))) problems.push(`${file} is missing`);
  }
  const bin = join(dir, binPath);
  if (existsSync(bin)) {
    const text = readFileSync(bin, "utf8");
    if (!text.startsWith("#!/usr/bin/env node\n")) problems.push(`${binPath} must start with a #!/usr/bin/env node line`);
    const workspaceImport = /\bfrom\s*["'](@multicode\/[^"']+)["']|\bimport\(\s*["'](@multicode\/[^"']+)["']\s*\)/.exec(text);
    if (workspaceImport) problems.push(`${binPath} imports the private workspace package ${workspaceImport[1] ?? workspaceImport[2]}`);
  }
  const readme = join(dir, "README.md");
  if (existsSync(readme)) {
    // npm shows the README on its own page, where a relative link leads nowhere.
    for (const match of readFileSync(readme, "utf8").matchAll(/(?:\]\(|\bsrc=["'])(?!https?:|#|mailto:)([^)"'\s]+)/g)) {
      problems.push(`README.md has a relative link ${match[1]}; npm cannot follow it`);
    }
  }
  return problems;
}

/** Writes the package folder; returns its path and version. */
export async function buildPackage({ root = defaultRoot, dir = outputPaths(root).dir, tsc = true, logLevel = "warning" } = {}) {
  const version = productVersionOf(root);
  const bundler = await import(pathToFileURL(join(root, "apps/vscode/scripts/bundle.mjs")).href);
  if (tsc) bundler.runTsc();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "bin"), { recursive: true });
  await bundler.buildCli({ outfile: join(dir, binPath), distribution: "npm", logLevel });
  chmodSync(join(dir, binPath), 0o755);
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(npmManifest(version), null, 2)}\n`);
  copyFileSync(join(root, "packages/cli/README.md"), join(dir, "README.md"));
  copyFileSync(join(root, "packages/cli/LICENSE"), join(dir, "LICENSE"));
  const problems = checkPackage(dir, version);
  if (problems.length) throw new Error(`the npm package is wrong:\n  ${problems.join("\n  ")}`);
  return { dir, version };
}

/** Runs npm without a shell when npm started us (through its own CLI script), else through PATH. */
export function runNpm(args, options = {}) {
  const npmCli = process.env.npm_execpath;
  return npmCli && /npm-cli\.[cm]?js$/.test(npmCli)
    ? spawnSync(process.execPath, [npmCli, ...args], { encoding: "utf8", ...options })
    : spawnSync("npm", args, { encoding: "utf8", shell: process.platform === "win32", ...options });
}

/**
 * `npm pack` of the package folder into `destination`; returns the tarball's
 * path and the packed file list. `dryRun` only lists.
 */
export function packPackage(dir, destination, { dryRun = false } = {}) {
  mkdirSync(destination, { recursive: true });
  const result = runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", destination, ...(dryRun ? ["--dry-run"] : [])], { cwd: dir });
  if (result.error) throw new Error(`could not run npm pack: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`npm pack failed (exit ${result.status}):\n${result.stderr}`);
  const [packed] = JSON.parse(result.stdout.slice(result.stdout.indexOf("[")));
  return { tarball: join(destination, packed.filename), files: packed.files.map((file) => file.path).sort(), size: packed.size };
}

/**
 * Deletes the tarballs an earlier `pack:cli` left in `out`, so after a version
 * bump the folder holds only the new one (scripts/smoke-npm.mjs wants exactly one).
 */
export function removeOldTarballs(out) {
  if (!existsSync(out)) return [];
  const old = readdirSync(out).filter((name) => /^benitolinito-multicode-.*\.tgz$/.test(name));
  for (const name of old) rmSync(join(out, name), { force: true });
  return old;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(argv) {
  const unknown = argv.filter((arg) => arg !== "--no-tsc" && arg !== "--no-pack");
  if (unknown.length) {
    console.error(`pack-cli: unknown option ${JSON.stringify(unknown[0])}. Usage: node scripts/pack-cli.mjs [--no-tsc] [--no-pack]`);
    return 2;
  }
  const { out } = outputPaths();
  const { dir, version } = await buildPackage({ tsc: !argv.includes("--no-tsc") });
  console.log(`pack-cli: wrote ${packageName}@${version} to ${dir}`);
  if (argv.includes("--no-pack")) return 0;
  removeOldTarballs(out);
  const { tarball, files, size } = packPackage(dir, out);
  console.log(`pack-cli: packed ${files.join(", ")} (${(size / 1024 / 1024).toFixed(1)} MB) into ${tarball}`);
  return 0;
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`pack-cli: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

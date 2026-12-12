#!/usr/bin/env node
// Bundles the VS Code extension with esbuild. esbuild owns apps/vscode/dist;
// tsc writes its (unshipped) output to apps/vscode/out.
//
// Usage: node scripts/bundle.mjs [--dev] [--watch] [--only webview|extension|cli] [--no-tsc]
//   --dev      linked sourcemaps (never shipped: package.json `files` lists the bundles by name)
//   --watch    rebuild on change with esbuild's watcher; dist is not cleaned
//   --only     build one bundle; dist is not cleaned
//   --no-tsc   skip `tsc -b` (the @multicode/* packages resolve through their dist/ exports)
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appDir, "../..");
const distDir = join(appDir, "dist");
const outDir = join(appDir, "out");

const bundleNames = ["webview", "extension", "cli"];

function parseArgs(argv) {
  const options = { dev: false, watch: false, only: undefined, tsc: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dev") options.dev = true;
    else if (arg === "--watch") options.watch = true;
    else if (arg === "--no-tsc") options.tsc = false;
    else if (arg === "--only" || arg.startsWith("--only=")) {
      const value = arg === "--only" ? argv[++index] : arg.slice("--only=".length);
      if (!bundleNames.includes(value)) {
        fail(`--only expects one of ${bundleNames.join(", ")}, got ${value === undefined ? "nothing" : JSON.stringify(value)}`);
      }
      options.only = value;
    } else {
      fail(`Unknown option ${JSON.stringify(arg)}. Usage: node scripts/bundle.mjs [--dev] [--watch] [--only webview|extension|cli] [--no-tsc]`);
    }
  }
  return options;
}

function fail(message) {
  console.error(`bundle: ${message}`);
  process.exit(1);
}

function buildOptions(name, dev) {
  const common = {
    absWorkingDir: appDir,
    bundle: true,
    metafile: true,
    sourcemap: dev ? "linked" : false,
    logLevel: "info",
  };
  switch (name) {
    case "webview":
      return {
        ...common,
        entryPoints: [join(appDir, "src/webview/main.ts")],
        outfile: join(distDir, "webview/chat.js"),
        format: "iife",
        target: "es2022",
      };
    case "extension":
      return {
        ...common,
        entryPoints: [join(appDir, "src/extension.ts")],
        outfile: join(distDir, "extension.js"),
        platform: "node",
        format: "cjs",
        // Node 20 is the runtime of the VS Code 1.96 extension host (engines.vscode floor).
        target: "node20",
        external: ["vscode"],
      };
    case "cli":
      return {
        ...common,
        entryPoints: [join(repoRoot, "packages/cli/src/index.ts")],
        outfile: join(distDir, "multicode-cli.mjs"),
        platform: "node",
        format: "esm",
        // Root package.json engines.node is >=22.5.
        target: "node22.5",
        alias: { "react-devtools-core": join(appDir, "src/ink-devtools-shim.ts") },
        banner: {
          js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
        },
      };
    default:
      throw new Error(`unknown bundle ${name}`);
  }
}

function runTsc() {
  // TypeScript's bin/tsc is a plain Node ESM shim. Spawning it with the current
  // Node avoids the .cmd shim in node_modules/.bin, which Node refuses to spawn
  // without a shell on Windows.
  const tsc = join(repoRoot, "node_modules/typescript/bin/tsc");
  const result = spawnSync(process.execPath, [tsc, "-b"], { cwd: repoRoot, stdio: "inherit" });
  if (result.error) fail(`could not run tsc -b: ${result.error.message}`);
  if (result.status !== 0) fail(`tsc -b failed (exit ${result.status ?? result.signal})`);
}

function readMetafiles(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const selected = options.only ? [options.only] : bundleNames;

  // The webview bundle does not import any @multicode/* package, so it never needs tsc.
  if (options.tsc && options.only !== "webview") runTsc();

  // A full one-shot bundle owns dist outright: clearing it also removes stale tsc
  // output left in dist by checkouts from before tsc moved to out/.
  if (!options.watch && !options.only) rmSync(distDir, { recursive: true, force: true });

  if (options.watch) {
    for (const name of selected) {
      const context = await esbuild.context(buildOptions(name, options.dev));
      await context.watch();
    }
    console.log(`bundle: watching ${selected.join(", ")}`);
    return;
  }

  // One metafile per bundle, keyed by name, for size analysis (out/ is never shipped).
  // A partial (--only) build keeps the other bundles' last entries.
  const metaPath = join(outDir, "bundle-meta.json");
  const metafiles = options.only ? readMetafiles(metaPath) : {};
  for (const name of selected) {
    const result = await esbuild.build(buildOptions(name, options.dev));
    metafiles[name] = result.metafile;
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(metaPath, `${JSON.stringify(metafiles)}\n`);
}

main().catch((error) => {
  // esbuild already logged build errors (logLevel info); keep the exit status non-zero.
  if (!error?.errors) console.error(error);
  process.exit(1);
});

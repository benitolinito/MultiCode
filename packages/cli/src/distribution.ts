/**
 * How this CLI was installed. The esbuild bundles define MULTICODE_DISTRIBUTION
 * (apps/vscode/scripts/bundle.mjs: "vscode" for the copy in the VSIX, "npm" for
 * @benitolinito/multicode); the tsc output in a source checkout leaves it
 * undefined.
 */
declare const MULTICODE_DISTRIBUTION: string | undefined;

export type Distribution = "npm" | "vscode" | "source";

/** The npm package the CLI is published as. The unscoped `multicode` package is unrelated. */
export const npmPackageName = "@benitolinito/multicode";

export function parseDistribution(value: string | undefined): Distribution {
  return value === "npm" || value === "vscode" ? value : "source";
}

export const distribution: Distribution = parseDistribution(typeof MULTICODE_DISTRIBUTION === "string" ? MULTICODE_DISTRIBUTION : undefined);

/** How to update this CLI, for a room that refuses it as too old. */
export function updateHint(from: Distribution = distribution): string {
  switch (from) {
    case "npm":
      return `Update with \`npm i -g ${npmPackageName}@latest\`, or update the VS Code extension.`;
    case "vscode":
      return "Update the MultiCode VS Code extension.";
    case "source":
      return "Update with `git pull && npm run setup:cli`, or update the VS Code extension.";
  }
}

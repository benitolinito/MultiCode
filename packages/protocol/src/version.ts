/**
 * The MultiCode product version, shared by the extension, the CLI and the
 * adapters. It must equal apps/vscode/package.json's version
 * (scripts/release-metadata.test.mjs checks this); `npm run release:prepare`
 * rewrites it. Kept import-free so zod-free consumers can load it.
 */
export const productVersion = "0.4.18";

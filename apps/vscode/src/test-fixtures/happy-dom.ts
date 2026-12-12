/**
 * Installs Vitest's own happy-dom environment on the Node globals, for a test
 * that runs in the default `node` environment. The chat webview harness needs
 * both a DOM (for the webview bundle) and Node module resolution (for the
 * extension-side MultiCodeChatView, which imports `node:crypto` and the mocked
 * `vscode` module). `// @vitest-environment happy-dom` would transform every
 * import for the browser, where neither resolves.
 *
 * Returns the teardown, which restores the globals.
 */
export async function installHappyDom(): Promise<() => Promise<void>> {
  const { builtinEnvironments } = await import("vitest/environments");
  const environment = await builtinEnvironments["happy-dom"].setup(globalThis, {});
  return () => Promise.resolve(environment.teardown(globalThis));
}

// Runs inside the VS Code extension host started by ../run.mjs. Any thrown
// error fails the run (VS Code exits non-zero). No room is hosted, so nothing
// here touches the network.
const assert = require("node:assert/strict");
const path = require("node:path");
const vscode = require("vscode");

// run.mjs passes publisher.name from apps/vscode/package.json.
const EXTENSION_ID = process.env.MULTICODE_E2E_EXTENSION_ID;

exports.run = async function run() {
  assert.ok(EXTENSION_ID, "MULTICODE_E2E_EXTENSION_ID is not set; run this through apps/vscode/e2e/run.mjs.");
  const extension = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(extension, `${EXTENSION_ID} is not installed in this VS Code (${vscode.version}).`);

  // Proves the run tests the VSIX that was just installed, not another copy.
  const extensionsDir = process.env.MULTICODE_E2E_EXTENSIONS_DIR;
  if (extensionsDir) {
    const relative = path.relative(path.resolve(extensionsDir), path.resolve(extension.extensionPath));
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), `${EXTENSION_ID} loaded from ${extension.extensionPath}, not from ${extensionsDir}.`);
  }
  assert.equal(extension.packageJSON.version, process.env.EXPECTED_VERSION, `Installed ${EXTENSION_ID} version does not match EXPECTED_VERSION.`);

  await extension.activate();
  assert.equal(extension.isActive, true, `${EXTENSION_ID} did not activate.`);

  const contributed = (extension.packageJSON.contributes?.commands ?? []).map((entry) => entry.command);
  assert.ok(contributed.length > 0, "The manifest contributes no commands.");
  const registered = new Set(await vscode.commands.getCommands(true));
  const missing = contributed.filter((id) => !registered.has(id));
  assert.deepEqual(missing, [], `Contributed commands not registered after activation: ${missing.join(", ")}`);

  // Resolves once the Shared Agent view is revealed and its provider resolved.
  await vscode.commands.executeCommand("multicode.chatView.focus");

  console.log(`VS Code ${vscode.version}: ${EXTENSION_ID}@${extension.packageJSON.version} activated with ${contributed.length} commands registered.`);
};

import * as vscode from "vscode";

/**
 * MultiCode moved from the Marketplace publisher "benitolinito1" to
 * "benitolinito", which VS Code treats as a different extension. Both copies
 * contribute the same commands, views and multicode.* settings, so when the old
 * one is still installed the new one registers nothing (registering the same
 * command twice fails) and asks for the old one to be uninstalled. The old one
 * keeps working until then.
 */
export const oldExtensionId = "benitolinito1.multicode-vscode";

export const oldPublisherMessage = "MultiCode moved to a new publisher. Uninstall the old version to finish the update; until then the old version keeps running.";
export const uninstallOldAction = "Uninstall Old Version";
export const reloadedMessage = "The old MultiCode is uninstalled. Reload the window to start the new version.";
export const reloadAction = "Reload Window";

/** True when the old extension is installed next to this one. */
export function oldPublisherInstalled(context: Pick<vscode.ExtensionContext, "extension">): boolean {
  // Checked first, so a context without `extension` (as in tests) is never read when the old one is absent.
  if (!vscode.extensions.getExtension(oldExtensionId)) return false;
  // Extension IDs are case-insensitive. A build still published as the old ID must not block itself.
  return context.extension.id.toLowerCase() !== oldExtensionId;
}

/** Shows the one warning; "Uninstall Old Version" removes the old extension and then offers a reload. */
export async function offerOldPublisherUninstall(): Promise<void> {
  if (await vscode.window.showWarningMessage(oldPublisherMessage, uninstallOldAction) !== uninstallOldAction) return;
  await vscode.commands.executeCommand("workbench.extensions.uninstallExtension", oldExtensionId);
  if (await vscode.window.showInformationMessage(reloadedMessage, reloadAction) === reloadAction) {
    await vscode.commands.executeCommand("workbench.action.reloadWindow");
  }
}

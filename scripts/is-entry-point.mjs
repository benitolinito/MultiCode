import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Node resolves symlinks in import.meta.url but can leave them in argv[1].
// Comparing real paths keeps scripts runnable through symlinks and safe to import.
export function isEntryPoint(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

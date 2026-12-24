import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const { shown } = vi.hoisted(() => ({ shown: vi.fn((..._args: unknown[]) => Promise.resolve<string | undefined>("OK")) }));
vi.mock("vscode", () => ({ window: { showInformationMessage: shown, showWarningMessage: shown, showErrorMessage: shown } }));

import { notify } from "./notify.js";

const link = "[Reconnect](command:workbench.action.quit)";

describe("notify", () => {
  it.each(["info", "warn", "error"] as const)("shows no link in an %s notification, and passes the buttons on", async (kind) => {
    shown.mockClear();
    expect(await notify[kind](`gh failed: ${link}`, "OK", "Other")).toBe("OK");
    expect(shown).toHaveBeenCalledWith("gh failed: [Reconnect] (command:workbench.action.quit)", "OK", "Other");
  });

  it("keeps a dialog's text and lines as they are, without the characters that could misstate it", async () => {
    shown.mockClear();
    await notify.warn("Publish?", { modal: true, detail: "See [docs](https://example.com)\nmain\u202eniam\u0007" }, "OK");
    expect(shown).toHaveBeenCalledWith("Publish?", { modal: true, detail: "See [docs](https://example.com)\nmainniam" }, "OK");
  });

  it("is how every message box is shown", () => {
    const direct = readdirSync(__dirname, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && /window\.show(?:Information|Warning|Error)Message/.test(readFileSync(path.join(__dirname, file), "utf8")));
    expect(direct).toEqual(["notify.ts"]);
  });
});

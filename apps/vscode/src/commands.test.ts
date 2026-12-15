import { pullRequestHiddenCharactersWarning, type HostCommandResult } from "@multicode/protocol";
import { describe, expect, it, vi } from "vitest";
import { openPullRequest } from "./commands.js";
import type { MultiCodeController } from "./extension.js";

const { showWarningMessage } = vi.hoisted(() => ({ showWarningMessage: vi.fn((_message: string, _options?: unknown, ..._items: string[]): Promise<string | undefined> => Promise.resolve(undefined)) }));

vi.mock("vscode", () => ({
  window: { showInputBox: () => Promise.resolve(""), showWarningMessage, showErrorMessage: () => Promise.resolve(undefined) },
}));

describe("openPullRequest", () => {
  it("spells out hidden characters a participant wrote in the preview the host confirms, under a warning", async () => {
    const preview: HostCommandResult<"pr-preview"> = { title: "Fix \u202eparser", body: "Prompts", commitMessage: "Fix\n\nCo-authored-by: Gr\u200bace <g@example.com>", base: "main", previewId: "p" };
    const pr = vi.fn();
    const controller = { actions: { host: () => ({ ok: true, value: {} }), previewPr: () => Promise.resolve({ ok: true, value: preview }), pr } } as unknown as MultiCodeController;
    await openPullRequest(controller);
    expect(showWarningMessage).toHaveBeenCalledWith("Push a new branch and open a draft against main?", {
      modal: true,
      detail: `${pullRequestHiddenCharactersWarning}\n\nFix <U+202E>parser\n\nPrompts\n\nCommit message\n\nFix\n\nCo-authored-by: Gr<U+200B>ace <g@example.com>`,
    }, "Push and Open Draft");
    // Dismissed: nothing is pushed.
    expect(pr).not.toHaveBeenCalled();
  });
});

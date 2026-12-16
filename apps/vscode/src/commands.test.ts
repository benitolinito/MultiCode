import { pullRequestHiddenCharactersWarning, type HostCommandResult } from "@multicode/protocol";
import { describe, expect, it, vi } from "vitest";
import { browserGuests, openPullRequest } from "./commands.js";
import type { MultiCodeController } from "./extension.js";

const { showWarningMessage } = vi.hoisted(() => ({ showWarningMessage: vi.fn((_message: string, _options?: unknown, ..._items: string[]): Promise<string | undefined> => Promise.resolve(undefined)) }));

const { showQuickPick, writeText } = vi.hoisted(() => ({ showQuickPick: vi.fn(), writeText: vi.fn() }));

vi.mock("vscode", () => ({
  env: { clipboard: { writeText } },
  window: { showQuickPick, showInformationMessage: vi.fn(), showInputBox: () => Promise.resolve(""), showWarningMessage, showErrorMessage: () => Promise.resolve(undefined) },
}));

describe("browserGuests", () => {
  it("copies only the explicitly chosen link and leaves the clipboard alone on stop or cancel", async () => {
    const url = "https://example.test/watch/#sample";
    const viewerInvite = vi.fn((action: string) => Promise.resolve({
      ok: true, value: action === "status" ? { active: true } : action === "stop" ? { active: false } : { url, active: true },
    }));
    const controller = { state: { hostControl: {} }, actions: { viewerInvite } } as unknown as MultiCodeController;
    showQuickPick.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ action: "share-patches" }).mockResolvedValueOnce({ action: "stop" });
    await browserGuests(controller);
    await browserGuests(controller);
    await browserGuests(controller);
    expect(viewerInvite.mock.calls.flat()).toEqual(["status", "status", "share-patches", "status", "stop"]);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
  });

  it("ignores a choice if a different room took over while the picker was open", async () => {
    const state = { hostControl: {} };
    const viewerInvite = vi.fn(() => Promise.resolve({ ok: true, value: { active: false } }));
    showQuickPick.mockImplementationOnce(() => { state.hostControl = {}; return { action: "share" }; });
    await browserGuests({ state, actions: { viewerInvite } } as unknown as MultiCodeController);
    expect(viewerInvite).toHaveBeenCalledExactlyOnceWith("status");
  });
});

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

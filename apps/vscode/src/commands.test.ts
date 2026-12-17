import { pullRequestHiddenCharactersWarning, type HostCommandResult } from "@multicode/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copyInvite, openPullRequest } from "./commands.js";
import type { MultiCodeController } from "./extension.js";

const { showWarningMessage } = vi.hoisted(() => ({ showWarningMessage: vi.fn((_message: string, _options?: unknown, ..._items: string[]): Promise<string | undefined> => Promise.resolve(undefined)) }));

const { showQuickPick, writeText, settings } = vi.hoisted(() => ({ showQuickPick: vi.fn(), writeText: vi.fn(), settings: new Map<string, unknown>() }));

vi.mock("vscode", () => ({
  env: { clipboard: { writeText } },
  workspace: { getConfiguration: () => ({ get: <T>(key: string, fallback: T) => (settings.has(key) ? settings.get(key) : fallback) as T }) },
  window: { showQuickPick, showInformationMessage: vi.fn(), showInputBox: () => Promise.resolve(""), showWarningMessage, showErrorMessage: () => Promise.resolve(undefined), withProgress: (_options: unknown, task: () => Promise<unknown>) => task() },
  ProgressLocation: { Notification: 15 },
}));

describe("copyInvite", () => {
  beforeEach(() => { showQuickPick.mockReset(); writeText.mockReset(); });

  it("shows the three access levels and copies a regular invite without starting a feed", async () => {
    const viewerInvite = vi.fn(async () => ({ ok: true, value: { active: false } }));
    const controller = { state: { mode: "host", roomCode: "sample", hostControl: {} }, actions: { viewerInvite } };
    showQuickPick.mockImplementationOnce(items => {
      expect(items.map((item: { action: string }) => item.action)).toEqual(["collaborate", "share", "share-patches"]);
      expect(writeText).not.toHaveBeenCalled();
      return items[0];
    });
    await copyInvite(controller as unknown as MultiCodeController);
    expect(viewerInvite).toHaveBeenCalledExactlyOnceWith("status");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("sample"));
  });

  it("offers the reviewer invite when the room has one", async () => {
    const viewerInvite = vi.fn(async () => ({ ok: true, value: { active: false } }));
    const reviewerInvite = vi.fn(async () => ({ ok: true, value: "reviewer-code" }));
    const controller = { state: { mode: "host", roomCode: "sample", reviewerToken: "reviewer-code", hostControl: {} }, actions: { viewerInvite, reviewerInvite } };
    showQuickPick.mockImplementationOnce(items => {
      expect(items.map((item: { action: string }) => item.action)).toEqual(["collaborate", "reviewer", "share", "share-patches", "replace-reviewer"]);
      return items[1];
    });
    await copyInvite(controller as unknown as MultiCodeController);
    expect(reviewerInvite).toHaveBeenCalledOnce();
    expect(viewerInvite).toHaveBeenCalledExactlyOnceWith("status");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("reviewer-code"));
  });

  it("keeps the regular invite available on hosts without viewer support", async () => {
    const viewerInvite = vi.fn(async () => ({ ok: false, reason: "error", message: "Older host" }));
    const controller = { state: { mode: "host", roomCode: "sample", hostControl: {} }, actions: { viewerInvite } };
    await copyInvite(controller as unknown as MultiCodeController);
    expect(showQuickPick.mock.calls[0]![0]).toHaveLength(1);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("does not copy the result of a late request from the previous room", async () => {
    const state = { mode: "host", roomCode: "sample", hostControl: {} };
    const viewerInvite = vi.fn(async (action: string) => {
      if (action === "share") state.hostControl = {};
      return { ok: true, value: { active: true, url: "https://example.test/" } };
    });
    showQuickPick.mockResolvedValueOnce({ action: "share" });
    await copyInvite({ state, actions: { viewerInvite } } as unknown as MultiCodeController);
    expect(viewerInvite.mock.calls.flat()).toEqual(["status", "share"]);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("copies only the explicitly chosen link and leaves the clipboard alone on stop or cancel", async () => {
    const url = "https://example.test/watch/#sample";
    const viewerInvite = vi.fn((action: string) => Promise.resolve({
      ok: true, value: action === "status" ? { active: true } : action === "stop" ? { active: false } : { url, active: true },
    }));
    const controller = { state: { mode: "host", roomCode: "sample", hostControl: {} }, actions: { viewerInvite } } as unknown as MultiCodeController;
    showQuickPick.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ action: "share-patches" }).mockResolvedValueOnce({ action: "stop" });
    await copyInvite(controller);
    await copyInvite(controller);
    await copyInvite(controller);
    expect(viewerInvite.mock.calls.flat()).toEqual(["status", "status", "share-patches", "status", "stop"]);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
  });

  it("ignores a choice if a different room took over while the picker was open", async () => {
    const state = { mode: "host", roomCode: "sample", hostControl: {} };
    const viewerInvite = vi.fn(() => Promise.resolve({ ok: true, value: { active: false } }));
    showQuickPick.mockImplementationOnce(() => { state.hostControl = {}; return { action: "share" }; });
    await copyInvite({ state, actions: { viewerInvite } } as unknown as MultiCodeController);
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

  it("previews and publishes with the same MultiCode credit setting", async () => {
    settings.set("mentionMultiCodeInPullRequests", false);
    const preview: HostCommandResult<"pr-preview"> = { title: "Fix", body: "Prompts", commitMessage: "Fix", base: "main", previewId: "p" };
    const previewPr = vi.fn(() => Promise.resolve({ ok: true, value: preview }));
    const pr = vi.fn(() => Promise.resolve({ ok: true, value: { url: "https://example.com/pr/1" } }));
    showWarningMessage.mockImplementationOnce(() => Promise.resolve("Push and Open Draft"));
    try {
      await openPullRequest({ actions: { host: () => ({ ok: true, value: {} }), previewPr, pr } } as unknown as MultiCodeController);
    } finally { settings.clear(); }
    expect(previewPr).toHaveBeenCalledExactlyOnceWith("", false);
    expect(pr).toHaveBeenCalledExactlyOnceWith("", "p", false);
  });
});

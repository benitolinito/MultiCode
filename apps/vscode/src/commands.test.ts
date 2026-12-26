import { pullRequestHiddenCharactersWarning, type HostCommandResult } from "@multicode/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelHandoff, conversationAge, copyInvite, handOffRoom, handoffConfirmation, handoffTargetItems, openPullRequest, parseConversations, pickConversation, pickHandoffCheckout, pickHandoffConversation, pickHostAgent, saveTranscript, showUsage } from "./commands.js";
import type { MultiCodeController } from "./extension.js";

const { showWarningMessage } = vi.hoisted(() => ({ showWarningMessage: vi.fn((_message: string, _options?: unknown, ..._items: string[]): Promise<string | undefined> => Promise.resolve(undefined)) }));

const { showQuickPick, writeText, settings } = vi.hoisted(() => ({ showQuickPick: vi.fn(), writeText: vi.fn(), settings: new Map<string, unknown>() }));
const { showSaveDialog, showInformationMessage, showOpenDialog } = vi.hoisted(() => ({ showSaveDialog: vi.fn(), showInformationMessage: vi.fn(), showOpenDialog: vi.fn() }));

vi.mock("vscode", () => ({
  env: { clipboard: { writeText }, openExternal: vi.fn() },
  commands: { executeCommand: vi.fn() },
  Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) },
  workspace: { getConfiguration: () => ({ inspect: (key: string) => ({ globalValue: settings.get(key) }) }) },
  window: { showQuickPick, showSaveDialog, showOpenDialog, showInformationMessage, showInputBox: () => Promise.resolve(""), showWarningMessage, showErrorMessage: () => Promise.resolve(undefined), withProgress: (_options: unknown, task: () => Promise<unknown>) => task() },
  ProgressLocation: { Notification: 15 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
}));

describe("pickHostAgent", () => {
  beforeEach(() => { showQuickPick.mockReset(); settings.clear(); });

  /** The picker's rows when only these agents are installed. */
  async function rows(...installed: string[]): Promise<string[]> {
    showQuickPick.mockResolvedValueOnce(undefined);
    await pickHostAgent((agent) => installed.includes(agent));
    return (showQuickPick.mock.lastCall?.[0] as Array<{ label: string; description: string }>).map(({ label, description }) => `${label}: ${description}`);
  }

  it("lists an installed agent first and says which isn't, then follows the default", async () => {
    expect(await rows("codex", "claude")).toEqual(["Codex: OpenAI Codex app-server", "Claude: Claude Code CLI"]);
    expect(await rows("claude")).toEqual(["Claude: Claude Code CLI", "Codex: Not installed"]);
    expect(await rows()).toEqual(["Codex: Not installed", "Claude: Not installed"]);
    settings.set("defaultAgent", "claude");
    expect(await rows("codex", "claude")).toEqual(["Claude: Claude Code CLI", "Codex: OpenAI Codex app-server"]);
    expect(await rows("codex")).toEqual(["Codex: OpenAI Codex app-server", "Claude: Not installed"]);
  });

  it("still takes one it couldn't find, which hosting then checks", async () => {
    showQuickPick.mockImplementationOnce((items: Array<{ label: string }>) => Promise.resolve(items.find(({ label }) => label === "Codex")));
    expect(await pickHostAgent(() => false)).toBe("codex");
  });
});

describe("pickConversation", () => {
  beforeEach(() => { showQuickPick.mockReset(); });
  const now = Date.UTC(2026, 11, 17, 12);

  it("reads the CLI's list for one agent and refuses anything else", () => {
    const json = JSON.stringify([
      { agent: "claude", id: "a", updatedAt: now - 5 * 60_000, title: "Fix the parser", sandboxed: true },
      { agent: "codex", id: "b", updatedAt: now },
      { agent: "claude", id: "", updatedAt: now },
      { agent: "claude", id: "c", updatedAt: now - 2 * 86_400_000, title: "" },
      null,
    ]);
    expect(parseConversations(json, "claude")).toEqual([
      { id: "a", updatedAt: now - 5 * 60_000, title: "Fix the parser", sandboxed: true },
      { id: "c", updatedAt: now - 2 * 86_400_000 },
    ]);
    // An older CLI prints usage or an error, not a list: the caller falls back to asking about the last conversation only.
    expect(parseConversations("error: unknown command 'conversations'", "claude")).toBeUndefined();
    expect(parseConversations("{}", "claude")).toBeUndefined();
  });

  it("offers a new conversation first, then the earlier ones newest first, and returns the choice", async () => {
    const conversations = [{ id: "a", updatedAt: now - 5 * 60_000, title: "Fix the parser", sandboxed: true as const }, { id: "c", updatedAt: now - 2 * 86_400_000 }];
    showQuickPick.mockImplementationOnce((items: Array<{ label: string; description?: string; id: string | null }>) => {
      expect(items.map((item) => [item.label, item.description])).toEqual([
        ["$(add) Start a new conversation", undefined],
        ["Earlier conversations", undefined],
        ["Fix the parser", "5 min ago · sandboxed"],
        ["Untitled conversation", "2 d ago"],
      ]);
      return Promise.resolve(items[3]);
    });
    await expect(pickConversation("claude", conversations, now)).resolves.toBe("c");
    showQuickPick.mockImplementationOnce((items: Array<{ id: string | null }>) => Promise.resolve(items[0]));
    await expect(pickConversation("claude", conversations, now)).resolves.toBeNull();
    showQuickPick.mockImplementationOnce(() => Promise.resolve(undefined));
    await expect(pickConversation("claude", conversations, now)).resolves.toBeUndefined();
    showQuickPick.mockImplementationOnce((items: Array<{ label: string }>) => { expect(items[2]?.label).toBe("Use $\u200b(alert) here"); return Promise.resolve(undefined); });
    await pickConversation("claude", [{ id: "a", updatedAt: now, title: "Use $(alert) here" }], now);
    expect(conversationAge(now - 3 * 3_600_000, now)).toBe("3 h ago");
  });
});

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

describe("saveTranscript", () => {
  beforeEach(() => { showQuickPick.mockReset(); showSaveDialog.mockReset(); showInformationMessage.mockReset(); showWarningMessage.mockClear(); });
  const saved = { path: "/home/ada/Downloads/room.html", bytes: 10, entries: 2, truncated: false };

  it("asks what to include, then where, and has the host write it there", async () => {
    const shareExport = vi.fn(async () => ({ ok: true, value: saved }));
    showQuickPick.mockImplementationOnce((items: Array<{ patches: boolean; anonymize: boolean }>) => {
      expect(items.map((item) => [item.patches, item.anonymize])).toEqual([[false, false], [true, false], [false, true]]);
      return items[1];
    });
    showSaveDialog.mockImplementationOnce((options: { defaultUri: { fsPath: string }; filters: unknown }) => {
      expect(options.defaultUri.fsPath).toMatch(/[/\\]Downloads[/\\]multicode-K7MNP-4XQ2R-\d{4}-\d{2}-\d{2}\.html$/);
      expect(options.filters).toEqual({ HTML: ["html"] });
      return { scheme: "file", fsPath: "/home/ada/Downloads/room" };
    });
    // The invite's secret is not in the file's name, which goes wherever the file does.
    await saveTranscript({ state: { mode: "host", roomCode: "K7MNP-4XQ2R.c2VjcmV0LXNlY3JldA" }, actions: { shareExport } } as unknown as MultiCodeController);
    expect(shareExport).toHaveBeenCalledExactlyOnceWith("/home/ada/Downloads/room.html", expect.objectContaining({ patches: true, anonymize: false }));
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Saved a read-only transcript."), "Open", "Reveal");
  });

  it("says when earlier activity is missing", async () => {
    const shareExport = vi.fn(async () => ({ ok: true, value: { ...saved, truncated: true } }));
    showQuickPick.mockImplementationOnce((items: unknown[]) => items[0]);
    showSaveDialog.mockResolvedValueOnce({ scheme: "file", fsPath: "/tmp/room.html" });
    await saveTranscript({ state: { mode: "host", roomCode: "K7MNP-4XQ2R" }, actions: { shareExport } } as unknown as MultiCodeController);
    expect(shareExport).toHaveBeenCalledExactlyOnceWith("/tmp/room.html", expect.objectContaining({ patches: false, anonymize: false }));
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Earlier activity is not included"), "Open", "Reveal");
  });

  it("writes nothing when cancelled, outside a hosted room, or for a file on another machine", async () => {
    const shareExport = vi.fn();
    await saveTranscript({ state: { mode: "join", roomCode: "K7MNP-4XQ2R" }, actions: { shareExport } } as unknown as MultiCodeController);
    expect(showQuickPick).not.toHaveBeenCalled();
    showQuickPick.mockResolvedValueOnce(undefined);
    await saveTranscript({ state: { mode: "host", roomCode: "K7MNP-4XQ2R" }, actions: { shareExport } } as unknown as MultiCodeController);
    expect(showSaveDialog).not.toHaveBeenCalled();
    showQuickPick.mockImplementationOnce((items: unknown[]) => items[0]);
    showSaveDialog.mockResolvedValueOnce(undefined);
    await saveTranscript({ state: { mode: "host", roomCode: "K7MNP-4XQ2R" }, actions: { shareExport } } as unknown as MultiCodeController);
    showQuickPick.mockImplementationOnce((items: unknown[]) => items[0]);
    showSaveDialog.mockResolvedValueOnce({ scheme: "vscode-remote", fsPath: "/remote/room.html" });
    await saveTranscript({ state: { mode: "host", roomCode: "K7MNP-4XQ2R" }, actions: { shareExport } } as unknown as MultiCodeController);
    expect(showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("on this computer"));
    expect(shareExport).not.toHaveBeenCalled();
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

describe("handing the room off", () => {
  beforeEach(() => { showQuickPick.mockReset(); showInformationMessage.mockReset(); showWarningMessage.mockClear(); showOpenDialog.mockReset(); });
  const candidates = [{ id: "p2", name: "Grace", version: "0.7.1" }, { id: "p3", name: "Linus" }, { id: "p4", name: "grace", version: "0.8.0" }];
  const host = (options: { provider?: "claude" | "codex"; handoffTo?: string } = {}) => {
    const transfer = vi.fn(async () => ({ ok: true, value: { offered: true, participant: "Grace" } }));
    const cancelTransfer = vi.fn(async () => ({ ok: true, value: { cancelled: false } }));
    const handoffOffered = vi.fn();
    const controller = {
      agentProvider: options.provider ?? "codex",
      state: { mode: "host", handoff: options.handoffTo ? { name: options.handoffTo, state: "offered" } : undefined },
      actions: { host: () => ({ ok: true, value: {} }), transfer, cancelTransfer },
      chat: { handoffCandidates: () => candidates },
      handoffOffered,
    } as unknown as MultiCodeController;
    return { controller, transfer, cancelTransfer, handoffOffered };
  };

  it("lists each connection, telling one person's windows apart", () => {
    expect(handoffTargetItems([...candidates, { id: "p5", name: "$(alert) Mallory" }, { id: "p6", name: "Lin\u200bus" }]).map((item) => [item.label, item.description, item.candidate.id])).toEqual([
      ["Grace", "MultiCode 0.7.1 · connection 1 of 2 · id p2", "p2"],
      ["Linus", "connection 1 of 2 · id p3", "p3"],
      ["grace", "MultiCode 0.8.0 · connection 2 of 2 · id p4", "p4"],
      ["$\u200b(alert) Mallory", "id p5", "p5"],
      ["Lin\u200bus", "connection 2 of 2 · id p6", "p6"],
    ]);
    // A name is anyone's to choose: when they joined and their id are not.
    expect(handoffTargetItems([{ id: "0123abcd-4567", name: "Grace", joinedAt: "2026-12-19T10:32:00.000Z" }])[0]?.description).toMatch(/^here since .*32.* · id 0123abcd$/);
  });

  it("asks Claude's host what the agent gets, and tells Codex's plainly that it is a summary", async () => {
    await expect(pickHandoffConversation("codex", "Grace")).resolves.toBe("summary");
    expect(showQuickPick).not.toHaveBeenCalled();
    showQuickPick.mockImplementationOnce((items: Array<{ conversation: string }>) => items[0]);
    await expect(pickHandoffConversation("claude", "Grace")).resolves.toBe("transcript");
    expect(handoffConfirmation("Grace", "codex", "summary").detail).toContain("Codex conversations can't move to another machine yet");
    const full = handoffConfirmation("Grace", "claude", "transcript");
    expect(full.message).toBe("Hand the room to Grace?");
    expect(full.detail).toContain("file contents and command output included");
    expect(full.detail).toContain("clean checkout of this repository");
    expect(handoffConfirmation("Grace", "claude", "transcript", "here since 10:32").detail).toContain("the Grace who is here since 10:32. Anyone with an invite can use any name");
    expect(full.detail).toContain("the room pauses here");
  });

  it("offers the room to the connection picked, after saying what happens", async () => {
    const { controller, transfer, handoffOffered } = host({ provider: "claude" });
    showQuickPick
      .mockImplementationOnce((items: Array<{ candidate: { id: string } }>) => items.find((item) => item.candidate.id === "p2"))
      .mockImplementationOnce((items: Array<{ conversation: string }>) => items[1]);
    showWarningMessage.mockImplementationOnce(() => Promise.resolve("Hand Off Room"));
    await handOffRoom(controller);
    expect(showWarningMessage).toHaveBeenCalledWith("Hand the room to Grace?", expect.objectContaining({ modal: true }), "Hand Off Room");
    expect(transfer).toHaveBeenCalledExactlyOnceWith("p2", "summary");
    expect(handoffOffered).toHaveBeenCalledExactlyOnceWith("Grace");
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Offered the room to Grace."), "Cancel Handoff");
  });

  it("asks nothing about whom from the People panel, and sends nothing when the confirmation is dismissed", async () => {
    const { controller, transfer } = host();
    await handOffRoom(controller, ["p3"]);
    expect(showQuickPick).not.toHaveBeenCalled();
    expect(showWarningMessage).toHaveBeenCalledWith("Hand the room to Linus?", expect.anything(), "Hand Off Room");
    expect(transfer).not.toHaveBeenCalled();
    await handOffRoom(controller, ["gone"]);
    expect(showInformationMessage).toHaveBeenCalledWith("They aren't in the room anymore.");
  });

  it("offers to cancel a handoff already under way instead of starting another", async () => {
    const { controller, transfer, cancelTransfer } = host({ handoffTo: "Grace" });
    showInformationMessage.mockResolvedValueOnce("Cancel Handoff");
    await handOffRoom(controller);
    expect(transfer).not.toHaveBeenCalled();
    expect(cancelTransfer).toHaveBeenCalledOnce();
    // Nothing was under way after all: say so.
    expect(showInformationMessage).toHaveBeenLastCalledWith(expect.stringContaining("no handoff to cancel"));
    await cancelHandoff(controller);
    expect(cancelTransfer).toHaveBeenCalledTimes(2);
  });

  it("takes the room over in a folder of this window or one chosen on disk, never one elsewhere", async () => {
    showQuickPick.mockImplementationOnce((items: Array<{ folder?: string }>) => items[0]);
    await expect(pickHandoffCheckout(["/work/app"], "Ada")).resolves.toBe("/work/app");
    showQuickPick.mockImplementationOnce((items: Array<{ folder?: string }>) => items.at(-1));
    showOpenDialog.mockResolvedValueOnce([{ scheme: "file", fsPath: "/work/other" }]);
    await expect(pickHandoffCheckout(["/work/app"], "Ada")).resolves.toBe("/work/other");
    // No folder open (or only the room's mirror): straight to the folder picker.
    showOpenDialog.mockResolvedValueOnce([{ scheme: "vscode-remote", fsPath: "/remote/app" }]);
    await expect(pickHandoffCheckout([], "Ada")).resolves.toBeUndefined();
    expect(showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("on this computer"));
  });
});

describe("showUsage", () => {
  it("draws no icon that a person put in their name", async () => {
    showQuickPick.mockReset();
    const chat = { usageReport: () => ({ usage: [{ name: "$(shield) Host", prompts: 2 }], promptLimit: null }) };
    await showUsage({ state: { mode: "join" }, chat } as unknown as MultiCodeController);
    expect((showQuickPick.mock.calls[0]?.[0] as Array<{ label: string }>).map((item) => item.label)).toEqual(["$\u200b(shield) Host", "Total"]);
  });
});

import { describe, expect, it } from "vitest";
import { handoffOfferText, plainLine, readTransferOffer } from "./transfer-offer.js";
import type { TransferOffer } from "./transfer.js";

const offer = (overrides: Partial<TransferOffer> = {}): TransferOffer => ({
  transferId: "t".repeat(22),
  from: { name: "Ada" },
  hostDh: "h".repeat(43),
  expiresAt: 1_000,
  agent: { provider: "claude", model: "claude-opus-4-1[1m]", permissionMode: "ask", sandboxed: true, sandboxDomains: ["registry.npmjs.org"] },
  conversation: "transcript",
  workspace: { baseCommit: "a".repeat(40), changedFiles: 3, withheld: [".env"], held: [".vscode/settings.json"] },
  limits: { prompts: 20, spendUsd: null },
  bytes: 2 * 1024 * 1024,
  ...overrides,
});
const read = (raw: unknown): TransferOffer => {
  const result = readTransferOffer(raw);
  if (!result.ok) throw new Error(result.reason);
  return result.offer;
};

describe("plainLine", () => {
  it("leaves one short line with nothing hidden or reordered in it", () => {
    expect(plainLine("  Ada\r\n\tLovelace\u2028x  ", 64)).toBe("Ada Lovelace x");
    expect(plainLine("a\u001b[2Jb\u202ec\u2066d\u200be\u{e0041}f", 64)).toBe("a[2Jbcdef");
    expect(plainLine("x".repeat(80), 64)).toBe(`${"x".repeat(63)}…`);
    // Joined emoji and names in any script stay as they are.
    expect(plainLine("Zoë 👩‍💻 日本", 64)).toBe("Zoë 👩‍💻 日本");
  });
});

describe("readTransferOffer", () => {
  it("keeps what it knows, and gives back the same offer when read again", () => {
    expect(read(offer())).toEqual(offer());
    expect(read(read(offer()))).toEqual(offer());
    expect(read({ ...offer(), extra: 1, agent: { ...offer().agent, threadId: "x" } })).toEqual(offer());
    const older = { ...offer({ agent: { provider: "codex", model: "gpt-5" } }) };
    delete older.limits;
    expect(read(older)).toEqual(older);
  });

  it("cuts the host's text to plain lines", () => {
    const shown = read(offer({ from: { name: "Ada\n\n\nRuns in ask mode" }, workspace: { ...offer().workspace, held: ["a\u202eb"], withheld: ["y\nz"] } }));
    expect(shown.from.name).toBe("Ada Runs in ask mode");
    expect(shown.workspace).toMatchObject({ held: ["ab"], withheld: ["y z"] });
    expect(read(offer({ from: { name: "\u200b\n" } })).from.name).toBe("The host");
  });

  it("refuses what it can't show for what it is", () => {
    const refused = (overrides: object) => { const result = readTransferOffer({ ...offer(), ...overrides }); return result.ok ? undefined : result.reason; };
    const agent = (overrides: object) => refused({ agent: { ...offer().agent, ...overrides } });
    expect(agent({ model: "opus, in ask mode.\n\n\n" })).toMatch(/model is not a name/);
    expect(agent({ model: "\u001b]0;x\u0007" })).toMatch(/model/);
    expect(agent({ model: "--dangerous" })).toMatch(/model/);
    expect(agent({ model: "m".repeat(201) })).toMatch(/model/);
    expect(agent({ effort: "high\u202e" })).toMatch(/effort/);
    expect(agent({ permissionMode: "yolo" })).toMatch(/Update MultiCode/);
    expect(agent({ provider: "other" })).toMatch(/Update MultiCode/);
    expect(agent({ sandboxed: "yes" })).toMatch(/malformed/);
    expect(agent({ sandboxDomains: ["a b"] })).toMatch(/domains/);
    expect(refused({ limits: { prompts: -1, spendUsd: null } })).toMatch(/limits/);
    // The room would take it for no cap.
    expect(refused({ limits: { prompts: null, spendUsd: 0.006 } })).toMatch(/limits/);
    expect(refused({ workspace: { ...offer().workspace, baseCommit: "--upload-pack=x" } })).toMatch(/malformed/);
    expect(refused({ expiresAt: Infinity })).toMatch(/malformed/);
    expect(readTransferOffer({ transferId: "bad id", from: { name: "Ada" } })).toEqual({ ok: false, from: "Ada", reason: "the offer is malformed" });
    expect(readTransferOffer(null)).toMatchObject({ ok: false });
  });
});

describe("handoffOfferText", () => {
  it("says how the agent runs before anything the host wrote but their name", () => {
    expect(handoffOfferText(offer(), "terminal")).toEqual([
      "Ada offers to hand you this room. You'd host it from this checkout, and its Claude agent would run on your account and bill to you, starting with any prompts already waiting.",
      "The agent runs in ask mode, inside Claude's sandbox, whose commands may reach the domain below. It gets the full conversation.",
      "Limits: 20 prompts a person, no spending cap.",
      "Nobody else keeps the reviewer role: you choose who may approve what the agent does on your machine.",
      "Allowed domains: registry.npmjs.org",
      "Model: claude-opus-4-1[1m]",
      "3 changed files arrive as uncommitted changes on a new branch from aaaaaaaaaaaa (2.0 MiB).",
      "Kept as they are here (settings, hooks and CI never come from another machine): .vscode/settings.json",
      "Staying on Ada's machine: .env",
      "/accept-handoff to take it, /decline-handoff to say no.",
    ]);
  });

  it("shows the limits before long lists, and cuts the lists", () => {
    const domains = Array.from({ length: 100 }, (_, index) => `${"d".repeat(200)}${index}.example`);
    const paths = Array.from({ length: 50 }, () => "p".repeat(200));
    const lines = handoffOfferText(offer({ agent: { provider: "claude", sandboxed: true, sandboxDomains: domains }, workspace: { ...offer().workspace, held: paths, withheld: paths } }), "terminal");
    const listed = lines.findIndex((line) => line.startsWith("Allowed domains:"));
    expect(lines.findIndex((line) => line.startsWith("Limits:"))).toBeLessThan(listed);
    expect(lines[1]).toContain("may reach the 100 domains below");
    expect(lines[listed]).toMatch(/… \(100\)$/);
    for (const line of lines) expect(line.length).toBeLessThan(500);
    const few = Array.from({ length: 10 }, (_, index) => `d${index}.example`);
    expect(handoffOfferText(offer({ agent: { provider: "claude", sandboxed: true, sandboxDomains: few } }), "window")).toContain(`Allowed domains: ${few.join(", ")}`);
  });

  it("says when nothing proves that the host made the offer", () => {
    const result = readTransferOffer(offer(), false);
    if (!result.ok) throw new Error(result.reason);
    expect(handoffOfferText(result.offer, "window")[1]).toMatch(/^This room is from an older MultiCode, so nothing proves that Ada made this offer/);
    // Only this client can say so, or not.
    expect(read({ ...offer(), unproven: true })).toEqual(offer());
  });

  it("says what an older host leaves out", () => {
    const older = offer({ agent: { provider: "claude", sandboxed: true } });
    delete older.limits;
    const lines = handoffOfferText(older, "window");
    expect(lines[0]).toContain("your own clean checkout");
    expect(lines[1]).toContain("no allowed domains (their MultiCode is too old to say which it has)");
    expect(lines[2]).toContain("too old to say what they are");
    expect(handoffOfferText(offer({ agent: { provider: "claude" } }), "window")[1]).toBe("The agent runs in its default mode, without Claude's sandbox. It gets the full conversation.");
    expect(handoffOfferText(offer({ agent: { provider: "codex", permissionMode: "auto-edit" }, conversation: "summary" }), "window")[1]).toBe("The agent runs in auto-edit mode. It gets a summary of the conversation.");
  });
});

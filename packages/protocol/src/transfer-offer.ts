/**
 * What an offer to hand a room over says. The offer comes from another person's client, and what the person reads
 * before they accept is made from it, so both the terminal and VS Code take it through `readTransferOffer` first, show
 * it with `handoffOfferText`, and install only what it said (see `installedAgent` in the CLI's transfer-package.ts).
 */
import { agentPermissionModes, type AgentPermissionMode } from "./agent-config.js";
import { transferIdPattern, transferKeyPattern, type TransferOffer } from "./transfer.js";

/** Control characters, line and paragraph separators, characters that reorder the text around them, and ones that show nothing. */
const unseenCharacters = /[\p{Cc}\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

/** Text from someone else as one short line, with nothing in it that can start a line, hide, or reorder what is around it. */
export function plainLine(text: string, maxLength: number): string {
  const line = text.replace(/[\r\n\t\u2028\u2029]+/g, " ").replace(unseenCharacters, "").replace(/\s+/g, " ").trim();
  const characters = [...line];
  return characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join("")}…` : line;
}

const maxNameLength = 64;
const maxPathLength = 200;
const maxListedPaths = 1_000;
const maxDomains = 100;
/** The most text a list of the host's shows, in characters: a few lines of a terminal. */
const maxListLength = 300;
const domainPattern = /^(?:\*\.)?[a-z0-9.-]{1,251}$/;
const commitPattern = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields => value && typeof value === "object" ? value as Fields : {};
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

class UnusableOffer extends Error {}

/** A model or effort name, which the agent here is started with as it is, so it is refused rather than cleaned up. */
function agentSetting(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value || value.startsWith("-") || value !== plainLine(value, 200)) throw new UnusableOffer(`its agent's ${label} is not a name this MultiCode can use`);
  return value;
}

function permissionMode(value: unknown): AgentPermissionMode | undefined {
  if (value === undefined) return undefined;
  const known = agentPermissionModes.find((mode) => mode === value);
  if (!known) throw new UnusableOffer("its agent runs in a mode this MultiCode doesn't know. Update MultiCode");
  return known;
}

function limits(value: unknown): TransferOffer["limits"] {
  if (value === undefined) return undefined;
  const { prompts, spendUsd } = fieldsOf(value);
  // Less than a cent is no cap to a room, so it can't be shown as one.
  if (!(prompts === null || (isCount(prompts) && prompts > 0)) || !(spendUsd === null || (typeof spendUsd === "number" && Number.isFinite(spendUsd) && spendUsd >= 0.01))) throw new UnusableOffer("its limits are malformed");
  return { prompts, spendUsd };
}

/**
 * An offer as this client may show it and act on it: only the fields it knows, each checked, and the host's text cut to
 * one plain line. `reason` says why one can't be taken, as the rest of a sentence about the room. `signed` false: the
 * room's invite names no host key, so the offer is marked `unproven`.
 */
export function readTransferOffer(raw: unknown, signed = true): { ok: true; offer: TransferOffer } | { ok: false; transferId?: string; from: string; reason: string } {
  const value = fieldsOf(raw);
  const { transferId, hostDh, expiresAt, bytes, conversation } = value;
  const from = plainLine(String(fieldsOf(value.from).name ?? ""), maxNameLength) || "The host";
  const id = typeof transferId === "string" && transferIdPattern.test(transferId) ? transferId : undefined;
  try {
    const agent = fieldsOf(value.agent), workspace = fieldsOf(value.workspace);
    const malformed = new UnusableOffer("the offer is malformed");
    if (!id || typeof hostDh !== "string" || !transferKeyPattern.test(hostDh) || typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || !isCount(bytes)) throw malformed;
    if (agent.provider !== "claude" && agent.provider !== "codex") throw new UnusableOffer("it runs an agent this MultiCode doesn't know. Update MultiCode");
    if (conversation !== "transcript" && conversation !== "summary") throw malformed;
    if (agent.sandboxed !== undefined && typeof agent.sandboxed !== "boolean") throw malformed;
    const { baseCommit, changedFiles } = workspace;
    if (typeof baseCommit !== "string" || !commitPattern.test(baseCommit) || !isCount(changedFiles)) throw malformed;
    const paths = (list: unknown): string[] => {
      if (!Array.isArray(list) || !list.every((path): path is string => typeof path === "string")) throw malformed;
      return list.slice(0, maxListedPaths).map((path) => plainLine(path, maxPathLength));
    };
    const sandboxed = agent.provider === "claude" && agent.sandboxed === true;
    const domains = agent.sandboxDomains;
    if (domains !== undefined && !(Array.isArray(domains) && domains.length <= maxDomains && domains.every((domain): domain is string => typeof domain === "string" && domainPattern.test(domain)))) throw new UnusableOffer("its sandbox's allowed domains are malformed");
    const model = agentSetting(agent.model, "model"), effort = agentSetting(agent.effort, "effort"), mode = permissionMode(agent.permissionMode), caps = limits(value.limits);
    return {
      ok: true,
      offer: {
        transferId: id,
        from: { name: from },
        hostDh,
        expiresAt,
        agent: {
          provider: agent.provider,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(mode ? { permissionMode: mode } : {}),
          ...(sandboxed ? { sandboxed: true, ...(domains ? { sandboxDomains: [...domains] } : {}) } : {}),
        },
        conversation,
        workspace: { baseCommit, changedFiles, withheld: paths(workspace.withheld), held: paths(workspace.held) },
        ...(caps ? { limits: caps } : {}),
        bytes,
        ...(signed ? {} : { unproven: true as const }),
      },
    };
  } catch (error) {
    if (!(error instanceof UnusableOffer)) throw error;
    return { ok: false, ...(id ? { transferId: id } : {}), from, reason: error.message };
  }
}

/**
 * What an offer says to the person it is made to, one plain sentence or list a line: who, what it costs them, how the
 * agent runs, what moves and what stays. Takes an offer from `readTransferOffer`. What the agent may do and spend comes
 * before anything the host wrote but their name, everything they wrote stands at the end of its line, and lists are cut
 * short, so that nothing pushes the rest out of sight.
 */
export function handoffOfferText(offer: TransferOffer, surface: "terminal" | "window"): string[] {
  const { agent, workspace, limits: caps } = offer;
  const agentName = agent.provider === "claude" ? "Claude" : "Codex";
  const size = offer.bytes >= 1024 * 1024 ? `${(offer.bytes / 1024 / 1024).toFixed(1)} MiB` : `${Math.max(1, Math.round(offer.bytes / 1024))} KiB`;
  const list = (items: readonly string[], most = 5) => {
    let length = 0;
    const shown = items.slice(0, most).filter((item, index) => (length += item.length) <= maxListLength || index === 0);
    return `${shown.join(", ")}${items.length > shown.length ? `, … (${items.length})` : ""}`;
  };
  const window = surface === "window";
  const domains = agent.sandboxed ? agent.sandboxDomains ?? [] : [];
  const sandbox = agent.provider !== "claude" ? "" : !agent.sandboxed ? ", without Claude's sandbox"
    : `, inside Claude's sandbox${!agent.sandboxDomains ? " with no allowed domains (their MultiCode is too old to say which it has)" : domains.length ? `, whose commands may reach ${domains.length === 1 ? "the domain" : `the ${domains.length} domains`} below` : ", whose commands may reach no domain"}`;
  return [
    `${offer.from.name} offers to hand you this room. You'd host it from ${window ? "your own clean checkout of the same repository" : "this checkout"}, and its ${agentName} agent would run on your account and bill to you, starting with any prompts already waiting.`,
    ...(offer.unproven ? [`This room is from an older MultiCode, so nothing proves that ${offer.from.name} made this offer: someone else in the room could have. Take it only if they told you some other way that it was coming.`] : []),
    `The agent runs in ${agent.permissionMode ?? "its default"} mode${sandbox}. It gets ${offer.conversation === "transcript" ? "the full conversation" : "a summary of the conversation"}.`,
    caps ? `Limits: ${caps.prompts === null ? "no prompt limit" : `${caps.prompts} prompt${caps.prompts === 1 ? "" : "s"} a person`}, ${caps.spendUsd === null ? "no spending cap" : `a spending cap of $${caps.spendUsd.toFixed(2)}`}.`
      : "The room's prompt limit and spending cap come along; their MultiCode is too old to say what they are.",
    "Nobody else keeps the reviewer role: you choose who may approve what the agent does on your machine.",
    ...(domains.length ? [`Allowed domains: ${list(domains, 10)}`] : []),
    ...(agent.model ? [`Model: ${agent.model}${agent.effort ? ` (${agent.effort})` : ""}`] : agent.effort ? [`Effort: ${agent.effort}`] : []),
    `${workspace.changedFiles === 1 ? "1 changed file arrives" : `${workspace.changedFiles} changed files arrive`} as uncommitted changes on a new branch from ${workspace.baseCommit.slice(0, 12)} (${size}).`,
    ...(workspace.held.length ? [`Kept as they are ${window ? "in your checkout" : "here"} (settings, hooks and CI never come from another machine): ${list(workspace.held)}`] : []),
    ...(workspace.withheld.length ? [`Staying on ${offer.from.name}'s machine: ${list(workspace.withheld)}`] : []),
    ...(window ? [] : ["/accept-handoff to take it, /decline-handoff to say no."]),
  ];
}

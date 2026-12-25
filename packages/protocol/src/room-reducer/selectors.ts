import { canCompactAgent, canRewindConversation as agentCanRewindConversation } from "../agent-config.js";
import type { AlertContext } from "../alerts.js";
import { currentHostFeatures } from "../features.js";
import { nameLook } from "../names.js";
import type { ParticipantUsage, RoomParticipant } from "../index.js";
import { usageTotals } from "../usage.js";
import type { RoomView } from "./types.js";

/** What both clients read off the room view, so the CLI and VS Code agree on who may do what. */
export const self = (view: RoomView): RoomParticipant | undefined => view.participants.find((participant) => participant.id === view.selfId);

/** The process that runs the room may do anything; anyone else needs the capability, or the host's. */
export function can(view: RoomView, capability: "prompter" | "reviewer" | "host"): boolean {
  if (view.localRole === "host") return true;
  const capabilities = self(view)?.capabilities ?? [];
  return capabilities.includes(capability) || capabilities.includes("host");
}

/** What the people with these participant IDs have used. A host that counts by display name (ignoring case) names no one: then it is the name's. */
function usageOf(view: RoomView, name: string, ids: readonly string[]): ParticipantUsage | undefined {
  if (!view.usage.some((entry) => entry.participants)) return view.usage.find((entry) => entry.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  const participants = view.usage.flatMap((entry) => entry.participants ?? []).filter((entry) => ids.includes(entry.id));
  return participants.length ? { name, ...usageTotals(participants), participants } : undefined;
}
export const selfUsage = (view: RoomView): ParticipantUsage | undefined => { const own = self(view); return own && usageOf(view, own.name, [own.id]); };

/** `connection`: which of several entries under one name this is, for a client to tell them apart. */
export interface ParticipantGroup { name: string; host: boolean; synced: boolean; ids: string[]; canPrompt: boolean; canReview: boolean; self?: true; connection?: { index: number; count: number }; usage?: ParticipantUsage }
/**
 * Who is here, the host first, then by name: one entry per connection, since anyone can join under anyone's name. Only
 * the window the host hosts from joins the host's entry, which the host's own view knows as its own and a guest's by
 * `hostWindow`.
 */
export function participantGroups(view: RoomView): ParticipantGroup[] {
  const groups = new Map<string, ParticipantGroup>(), hosting = view.localRole === "host";
  for (const participant of view.participants) {
    const own = participant.id === view.selfId, hosts = participant.host || participant.hostWindow === true || (hosting && own);
    const key = hosts ? "host" : `id:${participant.id}`, current = groups.get(key);
    const ids = [...(current?.ids ?? []), participant.id], usage = usageOf(view, participant.name, ids);
    groups.set(key, {
      name: current && !participant.host ? current.name : participant.name, host: hosts, synced: Boolean(current?.synced || participant.synced), ids,
      canPrompt: Boolean(current?.canPrompt || hosts || participant.capabilities.includes("prompter")),
      canReview: Boolean(current?.canReview || hosts || participant.capabilities.includes("reviewer")),
      ...(current?.self || own || (hosting && hosts) ? { self: true as const } : {}), ...(usage ? { usage } : {}),
    });
  }
  const sorted = [...groups.values()].sort((a, b) => Number(b.host) - Number(a.host) || a.name.localeCompare(b.name));
  const looks = sorted.map((group) => nameLook(group.name));
  return sorted.map((group, at) => {
    const count = looks.filter((look) => look === looks[at]).length;
    return count > 1 ? { ...group, connection: { index: looks.slice(0, at + 1).filter((look) => look === looks[at]).length, count } } : group;
  });
}

/** This person's prompts against the limit; `limited` only when a limit applies to them (the host and reviewers are exempt). `warn` when few are left. */
export function promptAllowance(view: RoomView): { limited: boolean; used: number; limit: number | null; left: number | null; warn: boolean } {
  const limit = view.promptLimit, used = selfUsage(view)?.prompts ?? 0, limited = Boolean(limit) && !can(view, "reviewer");
  const left = limit ? Math.max(0, limit - used) : null;
  return { limited, used, limit, left, warn: limited && left !== null && limit !== null && left <= Math.max(1, Math.floor(limit / 5)) };
}

/** What roomAlert needs, from the view as it was before the message is applied. */
export const alertContext = (view: RoomView): AlertContext => ({ selfId: view.selfId, selfName: self(view)?.name, people: { participants: view.participants, selfId: view.selfId }, canReview: can(view, "reviewer"), activePrompt: view.activePrompt, activeStartedAt: view.activePromptStartedAt });

/** Whether /compact is offered: the agent can compact and this person can prompt. */
export const canCompact = (view: RoomView): boolean => canCompactAgent(view.agentConfig) && can(view, "prompter");

/**
 * Whether you may rewind the agent's conversation, not only the files: a reviewer, with a host and agent that can. The
 * host's own view has no welcome to list features: it has this build's.
 */
export const canRewindConversation = (view: RoomView): boolean =>
  // The terminal host's own view has no welcome to read features from: its host is this build.
  can(view, "reviewer") && agentCanRewindConversation(view.agentConfig, new Set(view.hostFeatures ?? (view.localRole === "host" ? currentHostFeatures : [])));

/** The agent's context window, with how full it is as a whole percentage (0 to 100). */
export function contextView(view: RoomView): { usedTokens: number; windowTokens: number; percentUsed: number } | undefined {
  if (!view.context) return undefined;
  const { usedTokens, windowTokens } = view.context, ratio = windowTokens > 0 ? usedTokens / windowTokens : usedTokens > 0 ? 1 : 0;
  return { usedTokens, windowTokens, percentUsed: Math.min(100, Math.max(0, Math.round(ratio * 100))) };
}

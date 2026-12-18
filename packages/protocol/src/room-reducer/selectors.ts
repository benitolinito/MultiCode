import { canCompactAgent, canRewindConversation as agentCanRewindConversation } from "../agent-config.js";
import type { AlertContext } from "../alerts.js";
import { currentHostFeatures } from "../features.js";
import type { ParticipantUsage, RoomParticipant } from "../index.js";
import type { RoomView } from "./types.js";

/** What both clients read off the room view, so the CLI and VS Code agree on who may do what. */
export const self = (view: RoomView): RoomParticipant | undefined => view.participants.find((participant) => participant.id === view.selfId);

/** The process that runs the room may do anything; anyone else needs the capability, or the host's. */
export function can(view: RoomView, capability: "prompter" | "reviewer" | "host"): boolean {
  if (view.localRole === "host") return true;
  const capabilities = self(view)?.capabilities ?? [];
  return capabilities.includes(capability) || capabilities.includes("host");
}

/** Usage is keyed by display name, ignoring case: rejoin keys are per process, so a reload must not reset a quota. */
const usageOf = (view: RoomView, name: string | undefined): ParticipantUsage | undefined => name === undefined ? undefined : view.usage.find((entry) => entry.name.toLocaleLowerCase() === name.toLocaleLowerCase());
export const selfUsage = (view: RoomView): ParticipantUsage | undefined => usageOf(view, self(view)?.name);

export interface ParticipantGroup { name: string; host: boolean; synced: boolean; ids: string[]; canPrompt: boolean; canReview: boolean; self?: true; usage?: ParticipantUsage }
/** One entry per person (connections under the same name, ignoring case, merged), the host first, then by name. */
export function participantGroups(view: RoomView): ParticipantGroup[] {
  const groups = new Map<string, ParticipantGroup>(), selfName = self(view)?.name.toLocaleLowerCase();
  for (const participant of view.participants) {
    const key = participant.name.toLocaleLowerCase(), current = groups.get(key), host = Boolean(current?.host || participant.host), usage = usageOf(view, key);
    groups.set(key, {
      name: participant.name, host, synced: Boolean(current?.synced || participant.synced), ids: [...(current?.ids ?? []), participant.id],
      canPrompt: Boolean(current?.canPrompt || host || participant.capabilities.includes("prompter")),
      canReview: Boolean(current?.canReview || host || participant.capabilities.includes("reviewer")),
      ...(key === selfName ? { self: true as const } : {}), ...(usage ? { usage } : {}),
    });
  }
  return [...groups.values()].sort((a, b) => Number(b.host) - Number(a.host) || a.name.localeCompare(b.name));
}

/** This person's prompts against the limit; `limited` only when a limit applies to them (the host and reviewers are exempt). `warn` when few are left. */
export function promptAllowance(view: RoomView): { limited: boolean; used: number; limit: number | null; left: number | null; warn: boolean } {
  const limit = view.promptLimit, used = selfUsage(view)?.prompts ?? 0, limited = Boolean(limit) && !can(view, "reviewer");
  const left = limit ? Math.max(0, limit - used) : null;
  return { limited, used, limit, left, warn: limited && left !== null && limit !== null && left <= Math.max(1, Math.floor(limit / 5)) };
}

/** What roomAlert needs, from the view as it was before the message is applied. */
export const alertContext = (view: RoomView): AlertContext => ({ selfId: view.selfId, selfName: self(view)?.name, canReview: can(view, "reviewer"), activePrompt: view.activePrompt, activeStartedAt: view.activePromptStartedAt });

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

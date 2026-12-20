// The latest snapshot the extension posted, shared by live binding, and the selectors over it.
import type { AgentStatusView } from "../chat-snapshot.js";
import type { WebviewState, WebviewTimelineItem } from "../webview-protocol.js";
import { post } from "./vscode-api.js";
export type { AgentStatusView } from "../chat-snapshot.js";
export let state: WebviewState = {
  connection: 'idle', participants: [], queue: [], activeTurnIds: [], timeline: [], undoneTurnIds: [], forgottenTurnIds: [], acceptedFiles: [],
  canApprove: false, canManageQueue: false, canAttachImages: false, canRevertHunks: false, canRewind: false, canRequestPlanChanges: false, canRewindConversation: false, canCompact: false, canReturnToStart: false,
};
/**
 * Takes the next snapshot; true when it emptied the timeline, so the enter animations start over. An item marked
 * `sameHtml` takes its HTML from the current snapshot's item with the same id; when that item is missing, the
 * extension is asked for everything again.
 */
export function replaceState(next: WebviewState): boolean {
  const emptied = Boolean(state.timeline.length && !next.timeline.length);
  const previous = new Map(state.timeline.map(item => [item.id, item]));
  let missing = false;
  const timeline = next.timeline.map((item): WebviewTimelineItem => {
    if (!item.sameHtml) return item;
    const filled: WebviewTimelineItem = { ...item };
    delete filled.sameHtml;
    const held = previous.get(item.id);
    if (!held) missing = true;
    else for (const field of ['markdownHtml', 'diffHtml', 'planHtml'] as const) if (held[field] !== undefined) filled[field] = held[field];
    return filled;
  });
  state = { ...next, timeline };
  if (missing) post('ready');
  return emptied;
}

/** The working line's transient status, when it has text to show. */
export const agentStatus = (): AgentStatusView | undefined => {
  const status = state.agentStatus;
  return status && typeof status.text === 'string' && status.text ? status : undefined;
};
export const agentName = () => state.agentConfig?.displayName || 'the agent';
// While a turn runs, an empty composer turns Send into Stop for anyone allowed to prompt, as in other agent sidebars.
export const canInterrupt = () => state.connection === 'connected' && (state.mode === 'host' || state.canManageQueue) && Boolean(state.activeTurnIds?.length) && state.agentConfig?.capabilities?.interruption !== false;

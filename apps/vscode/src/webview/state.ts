// The latest snapshot the extension posted, shared by live binding, and the selectors over it.
import type { WebviewState } from "../webview-protocol.js";
export let state: WebviewState = {
  connection: 'idle', participants: [], queue: [], activeTurnIds: [], timeline: [], undoneTurnIds: [], acceptedFiles: [],
  canApprove: false, canManageQueue: false, canCompact: false, canReturnToStart: false,
};
/** Takes the next snapshot; true when it emptied the timeline, so the enter animations start over. */
export function replaceState(next: WebviewState): boolean {
  const emptied = Boolean(state.timeline.length && !next.timeline.length);
  state = next;
  return emptied;
}

export const agentName = () => state.agentConfig?.displayName || 'the agent';
// While a turn runs, an empty composer turns Send into Stop for anyone allowed to prompt, as in other agent sidebars.
export const canInterrupt = () => state.connection === 'connected' && (state.mode === 'host' || state.canManageQueue) && Boolean(state.activeTurnIds?.length) && state.agentConfig?.capabilities?.interruption !== false;

/**
 * `@multicode/protocol/room-reducer`: what a client knows about its room
 * (`RoomView`), derived purely from the host's messages, shared by the CLI's
 * session model and VS Code's chat model.
 *
 * It must stay browser-safe: values come only from this folder and the pure
 * protocol modules (agent-config, approval-view, reasoning, pipe); `../index.js` is imported as
 * types only, because the main entry pulls in zod and node:crypto.
 * apps/vscode/src/protocol-browser-bundle.test.ts bundles it for the browser
 * to prove that.
 *
 * Migration: `reduceRoom` emits `received` for every message, including each
 * replayed `room.history` entry with its own time, before that message's
 * semantic facts. Clients keep handling the types no family owns yet from
 * `received`, so moving a family is a switch-case move, not a data-flow change.
 *
 * Rejected alternatives (see docs/design/hardening/room-reducer.md):
 * - One transcript type for both clients. Ink's <Static> needs append-only
 *   items, while the webview upserts and reorders; facts serve both.
 * - Homing the reducer in room-client: it would drag ws in, and the webview
 *   could not import it.
 * - Keying usage by participant ID: rejoin keys are per process, so a reload
 *   would reset quotas. Usage stays keyed by display name.
 * - Posting RoomView straight to the webview: possible later (it is JSON-safe),
 *   but that belongs to the UI work.
 * - The reducer owning history recursion and emitting only semantic facts: it
 *   would hide replayed entries, and their times, from unmigrated handlers.
 * - Re-exporting the reducer from the main entry: clients import this subpath,
 *   so their bundles exercise its resolution.
 */
export { activeTurnIds, createRoomView, decisionExpiryNotice, diffTurnId, filesFromPatch, historyTruncatedNotice, hostingView, isTurnRunning, isWorking, livePlan, newPolicyWarnings, planView, promptLimitNotice, reduceRoom, roleName, undoAuthor, undoableTurnId, unwrapShellCommand, welcomeLimitNotice, workspaceActionSummary, workspaceActionText } from "./reduce.js";
export { alertContext, can, canCompact, canRewindConversation, contextView, participantGroups, promptAllowance, self, selfUsage, type ParticipantGroup } from "./selectors.js";
export { maxStreamedText, newestText } from "./streamed-text.js";
export type { DecisionExpiry, LocalRole, OpenStream, PendingApproval, PendingQuestion, RoomFact, RoomReduction, RoomView, RunningTool } from "./types.js";
export { approvalOutcome, approvalText, approvalView, decisionKey, planFeedbackText, decisionTransition, trackDecisions, type ApprovalKind, type ApprovalView, type DecisionKey } from "../approval-view.js";
export { joinedUnderSameName, nameLook, participantLabel, promptAuthor, promptAuthorText, promptByline, sameParticipantName, shortParticipantId } from "../names.js";
export { reasoningHeadline } from "../reasoning.js";

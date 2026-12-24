/**
 * Which role each room command needs, for every client's menus: the CLI's
 * TUI and plain join read it at runtime, and the VS Code webview (which may
 * not import protocol code) is typed against it.
 *
 * RoomHost is the source of truth; this table only describes what it
 * enforces. room-host.permissions.test.ts is generated from it: every entry
 * with a `message` is checked against RoomHost's refusal, so a role change on
 * either side fails there. Host-only commands go over the host's IPC and have
 * no room message.
 *
 * Noted, not changed: RoomHost lets any prompter edit or remove anyone's
 * queued prompt, so queue-edit and queue-remove say 'prompter'.
 */
import type { RoomClientMessage } from "./index.js";
import { can } from "./room-reducer/selectors.js";
import type { RoomView } from "./room-reducer/types.js";

export type RoomRole = "viewer" | "prompter" | "reviewer" | "host";
export interface RoomCommandEntry { role: RoomRole; message?: RoomClientMessage["type"] }

export const roomCommands = {
  usage: { role: "viewer" },
  participants: { role: "viewer" },
  prompt: { role: "prompter", message: "prompt.submit" },
  stop: { role: "prompter", message: "agent.interrupt.request" },
  compact: { role: "prompter", message: "prompt.submit" },
  "queue-edit": { role: "prompter", message: "prompt.update" },
  "queue-remove": { role: "prompter", message: "prompt.remove" },
  steer: { role: "prompter", message: "prompt.steer" },
  settings: { role: "prompter", message: "agent.settings.update" },
  approve: { role: "reviewer", message: "approval.resolve" },
  answer: { role: "reviewer", message: "input.resolve" },
  undo: { role: "reviewer", message: "workspace.action" },
  revert: { role: "reviewer", message: "workspace.action" },
  accept: { role: "reviewer", message: "workspace.action" },
  mode: { role: "host" },
  limit: { role: "host" },
  spend: { role: "host" },
  pr: { role: "host" },
  grant: { role: "host" },
  revoke: { role: "host" },
  "revoke-grants": { role: "host" },
  "resume-queue": { role: "host" },
  "allow-newcomers": { role: "host" },
  "viewer-invite": { role: "host" },
  "reviewer-invite": { role: "host" },
  share: { role: "host" },
  invite: { role: "host" },
  handoff: { role: "host" },
  end: { role: "host" },
} as const satisfies Record<string, RoomCommandEntry>;

export type RoomCommandId = keyof typeof roomCommands;
/** The role a command needs, as a type: the webview's menu declares it and fails to typecheck when the table changes. */
export type RoomCommandRole<Id extends RoomCommandId> = (typeof roomCommands)[Id]["role"];

/** Whether this person may run the command now: anyone may run a viewer command; the rest need the role, through the reducer's can(). */
export function canRun(view: RoomView, id: RoomCommandId): boolean {
  const { role } = roomCommands[id] as RoomCommandEntry;
  return role === "viewer" || can(view, role);
}

/** RoomHost's refusal for a participant who lacks the role, word for word. */
export const roleRefusal = (role: RoomRole): string => `You need the ${role} role in this room to do that`;

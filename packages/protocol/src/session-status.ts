import { z } from "zod";

/**
 * What a MultiCode CLI process tells the program that started it (the VS Code
 * extension) about its room, as one JSON object per line on the file
 * descriptor named by `MULTICODE_STATUS_FD`. Text on stdout and stderr is for
 * people and may change; this is the contract.
 */
export const sessionStatusFdEnv = "MULTICODE_STATUS_FD";

/**
 * Set to `loopback` by a parent that shows the host's own room view (the VS
 * Code extension): the host then also listens on 127.0.0.1 for that view and
 * announces the address with a `loopback` event. Only read with the status fd set.
 */
export const hostUiEnv = "MULTICODE_HOST_UI";

/**
 * Set to `1` by a parent that passes `--claude-command` for every name in a machine-wide list (the VS Code
 * extension): a command this workspace can't offer, such as one that is a link or too large, is then left out with a
 * warning instead of stopping the room. Typed by hand, `--claude-command` still refuses to start. Older CLIs ignore it.
 */
export const claudeCommandsOptionalEnv = "MULTICODE_CLAUDE_COMMANDS_OPTIONAL";

/**
 * The invite for `multicode join` when a program starts it (the VS Code
 * extension, the terminal UI), so the room secret stays out of the command
 * line, which other users of the machine may read. The CLI takes it out of its
 * environment at once. People typing `multicode join <invite>` don't need it.
 */
export const joinInviteEnv = "MULTICODE_JOIN_INVITE";

/** Directories agents must never touch beyond `~/.multicode`, set by the VS Code extension (path-delimited); the CLI reads it into its agent policy. */
export const hostControlPathsVariable = "MULTICODE_HOST_CONTROL_PATHS";

/** The longest `error` event message; a longer error is cut to this. */
export const sessionErrorMaxLength = 1_000;

export const sessionStatusEventSchema = z.discriminatedUnion("kind", [
  /** Host: the checkout the agent works in, and the session id `multicode` subcommands take. */
  z.object({ kind: z.literal("workspace"), path: z.string().min(1), sessionId: z.string().min(1) }),
  /**
   * Host: the room is open on the relay; `token` is the complete invite
   * (`CODE.secret`). `reviewerToken` is the reviewer invite, for the host's own
   * client. `resumed`: the room was already open before this process started
   * (the host restarted), so people already have the invite.
   */
  z.object({ kind: z.literal("invite"), token: z.string().min(1), relayUrl: z.string().min(1), reviewerToken: z.string().min(1).optional(), resumed: z.boolean().optional() }),
  /** Host started with `--resume-room-only`: there was no room it could carry on, so it started nothing. */
  z.object({ kind: z.literal("resume-failed"), reason: z.string() }),
  /** Participant: the host admitted this connection. */
  z.object({ kind: z.literal("joined"), roomCode: z.string().min(1) }),
  /**
   * Host: the agent CLI is older than MultiCode supports. A warning only; the
   * room still runs. `message` is the text to show, including how to update.
   */
  z.object({ kind: z.literal("agent-version"), provider: z.enum(["codex", "claude"]), version: z.string(), status: z.literal("older"), message: z.string() }),
  /**
   * Host started with `MULTICODE_HOST_UI=loopback`: the room is also served at
   * `url` (`ws://127.0.0.1:<port>/host-ui/<secret>`, per process, never saved),
   * for the host's own client. Sent before `invite`.
   */
  z.object({ kind: z.literal("loopback"), url: z.string().min(1) }),
  /**
   * Host: the relay connection changed; `lost` means the room is gone for remote participants. Before `workspace`,
   * `reconnecting` means the relay at `relayUrl` can't be reached to create the room, and the host keeps trying.
   * CLIs up to 0.7.3 say nothing then.
   */
  z.object({ kind: z.literal("relay"), state: z.enum(["connected", "reconnecting", "lost"]), relayUrl: z.string().min(1).optional() }),
  /** Host: the reviewer invite was rotated, so the host's own client reconnects with the new one. */
  z.object({ kind: z.literal("reviewer-invite"), reviewerToken: z.string().min(1) }),
  /**
   * Host or participant: the command failed, and this is why (its error, as the
   * terminal prints it), sent just before it exits non-zero so the parent can
   * say what went wrong. CLIs before it say nothing here.
   */
  z.object({ kind: z.literal("error"), message: z.string().min(1).max(sessionErrorMaxLength) }),
  /**
   * Host: whether people the room doesn't recognise start as viewers (`RoomHost.newcomersView`), when that changes and,
   * if they do, when a saved room is carried on. CLIs before it say nothing, and parents before it skip it.
   */
  z.object({ kind: z.literal("newcomers"), viewing: z.boolean() }),
  /**
   * Host: where a handoff of the room stands. `offered`: the offer went out to `participant`. `carried-on`: it ended
   * before the room's credentials went out, so the room carries on here; `reason` says why. `paused`: it didn't
   * finish after they went out, so this host pauses the room before it stops (the new host may hold it); `reason`,
   * when there is one, says why. `handed-off`: the new host took the room over, and this host stops. Sent before the
   * room says so, and `paused` before the process exits. CLIs before it say nothing here, and parents before it skip
   * it as a line they don't know.
   */
  z.object({
    kind: z.literal("handoff"),
    state: z.enum(["offered", "carried-on", "paused", "handed-off"]),
    participant: z.object({ id: z.string().min(1), name: z.string() }),
    transferId: z.string().min(1),
    reason: z.string().optional(),
  }),
]);

export type SessionStatusEvent = z.infer<typeof sessionStatusEventSchema>;

/** Undefined for a line that is not a status event, such as one from a newer CLI. */
export function parseSessionStatusEvent(line: string): SessionStatusEvent | undefined {
  try {
    const parsed = sessionStatusEventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

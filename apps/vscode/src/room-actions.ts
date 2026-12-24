import { unsupportedHostCommand, type AgentInputAnswers, type AgentPermissionMode, type ApprovalDecision, type ApprovalScope, type GrantableCapability, type HostCommand, type PromptImage, type HostCommandResult, type WorkspaceAction } from "@multicode/protocol";
import type { CollaborationBridge } from "./collaboration.js";
import type { HostControl } from "./host-control.js";

type Settings = { model?: string; effort?: string };
export type ActionFailure = { ok: false; reason: "reconnecting" | "not-host" | "error"; message: string };
/** `warning`: the action went through, with a caveat the person should hear. */
export type ActionResult<T = unknown> = { ok: true; value: T; warning?: string } | ActionFailure;
type BridgeSend = keyof Pick<CollaborationBridge, "sendPrompt" | "updateAgentSettings" | "updateQueuedPrompt" | "removeQueuedPrompt" | "steerQueuedPrompt" | "resolveApproval" | "resolveInput" | "requestInterrupt" | "sendWorkspaceAction">;
export type HostControlLike = Pick<HostControl, "request" | "setRole">;
export interface RoomSessionView { mode: "host" | "join" | undefined; hostControl: HostControlLike | undefined; bridge: Pick<CollaborationBridge, BridgeSend> }

const done = { ok: true, value: undefined } as const satisfies ActionResult<undefined>;
const fail = (reason: ActionFailure["reason"], message: string): ActionFailure => ({ ok: false, reason, message });
const reconnecting = (what: string) => fail("reconnecting", `MultiCode is reconnecting; ${what}.`);
const sent = (delivered: boolean, what: string): ActionResult => delivered ? done : reconnecting(what);
const onlyHost = "Only the host can do that, while their room is running.";
const olderHostHandoff = "This room's host runs a MultiCode CLI from before handoffs (0.7.0). Update the CLI that multicode.executable names, then start the room again to hand it off.";

/**
 * Where each room action goes, as one table:
 * - prompt, queue, steer and settings go over the bridge; the host falls back to its control socket for a prompt.
 * - approve, answer, interrupt and workspace actions go to the host's control socket in host mode, over the bridge otherwise.
 * - mode, limit, spend-limit, pr, role, usage, handoff and the reviewer invite are host only, over its control socket.
 * Failures come back typed; callers turn them into warnings or errors. Imports nothing from vscode.
 */
export class RoomActions {
  constructor(private readonly getSession: () => RoomSessionView) {}

  async prompt(text: string, settings: Settings = {}, images?: PromptImage[]): Promise<ActionResult> {
    const prompt = text.trim();
    if (!prompt) return done;
    const { mode, hostControl, bridge } = this.getSession();
    if (bridge.sendPrompt(prompt, settings, images)) return done;
    // The control socket takes text only: a prompt with images waits for the room connection instead.
    if (images?.length) return reconnecting("the prompt and its images were not sent");
    // Never write the prompt to the child's stdin, where it would be split into lines and read as host slash commands.
    if (mode !== "host" || !hostControl) return reconnecting("the prompt was not sent");
    const command = { type: "prompt", text: prompt, ...(settings.model ? { model: settings.model } : {}), ...(settings.effort ? { effort: settings.effort } : {}) } as const;
    return request(hostControl, command, "MultiCode could not send the prompt: ");
  }

  settings(model: string, effort: string): ActionResult { return sent(this.getSession().bridge.updateAgentSettings(model, effort), "the shared agent settings were not updated"); }
  updateQueued(promptId: string, text: string, settings: Settings = {}): ActionResult { return sent(!!text.trim() && this.getSession().bridge.updateQueuedPrompt(promptId, text.trim(), settings), "the queued prompt was not updated"); }
  removeQueued(promptId: string): ActionResult { return sent(this.getSession().bridge.removeQueuedPrompt(promptId), "the queued prompt was not removed"); }
  steerQueued(promptId: string): ActionResult { return sent(this.getSession().bridge.steerQueuedPrompt(promptId), "the steer was not sent"); }

  /**
   * `acknowledgeTruncated` goes to a remote host only: the host's own approval goes over its trusted control socket and needs none.
   * `scope: "session"` ("Allow for this session") goes either way; hosts before session grants do a plain accept.
   * `feedback` (a plan sent back with changes) goes either way, offered only when the room's host lists `hostFeature.planFeedback`.
   * `digest` (the request on the card, see `decisionDigest`) goes either way; the host refuses an answer to any other request.
   */
  approve(requestId: string | number, decision: ApprovalDecision, options: { acknowledgeTruncated?: true; scope?: ApprovalScope; feedback?: string; digest?: string } = {}): Promise<ActionResult> {
    return this.ownerRouted("approval", { type: "approval.resolve", requestId, decision, ...(options.scope ? { scope: options.scope } : {}), ...(options.feedback ? { feedback: options.feedback } : {}), ...(options.digest ? { digest: options.digest } : {}) }, (bridge) => bridge.resolveApproval(requestId, decision, options));
  }
  answer(requestId: string, answers: AgentInputAnswers | null, digest?: string): Promise<ActionResult> { return this.ownerRouted("answer", { type: "input.resolve", requestId, answers, ...(digest ? { digest } : {}) }, (bridge) => bridge.resolveInput(requestId, answers, digest)); }
  interrupt(): Promise<ActionResult> { return this.ownerRouted("stop request", { type: "interrupt" }, (bridge) => bridge.requestInterrupt()); }
  workspace(action: WorkspaceAction): Promise<ActionResult> { return this.ownerRouted("request", { type: "workspace.action", action }, (bridge) => bridge.sendWorkspaceAction(action)); }

  mode(mode: AgentPermissionMode): Promise<ActionResult> { return this.hostOnly({ type: "mode", mode }, "", "Only the host can change the agent's approval mode."); }
  limit(limit: string): Promise<ActionResult<HostCommandResult<"limit">>> { return this.hostOnly({ type: "limit", limit }, "Could not change the prompt limit: "); }
  spendLimit(limit: string): Promise<ActionResult<HostCommandResult<"spend-limit">>> { return this.hostOnly({ type: "spend-limit", limit }, "Could not change the spending cap: "); }
  /** `credit`: end the description with "Created with MultiCode" (the host's default); the preview and the pull request must agree. */
  previewPr(title: string, credit = true): Promise<ActionResult<HostCommandResult<"pr-preview">>> { return this.hostOnly({ type: "pr-preview", ...(title ? { title } : {}), ...(credit ? {} : { creditMultiCode: false }) }, "Could not preview the pull request: "); }
  pr(title: string, previewId: string, credit = true): Promise<ActionResult<HostCommandResult<"pr">>> { return this.hostOnly({ type: "pr", previewId, ...(title ? { title } : {}), ...(credit ? {} : { creditMultiCode: false }), draft: true }, "Could not open a pull request: "); }
  usage(): Promise<ActionResult<HostCommandResult<"usage">>> { return this.hostOnly({ type: "usage" }, "Could not read room usage: ", "Room usage is shown while a room is running."); }

  viewerInvite(action: Extract<HostCommand, { type: "viewer-invite" }>["action"]): Promise<ActionResult<HostCommandResult<"viewer-invite">>> {
    return this.hostOnly({ type: "viewer-invite", action }, "Could not update browser sharing: ");
  }

  async reviewerInvite(rotate = false): Promise<ActionResult<string>> {
    const result = await this.hostOnly({ type: "reviewer-invite", ...(rotate ? { rotate: true } : {}) }, rotate ? "Could not replace the reviewer invite: " : "", "Reviewer invites come from the room's host. Start a room to get one.");
    return result.ok ? { ok: true, value: result.value.token } : result;
  }

  /** Host only: the room's conversation as a redacted, read-only HTML file at `path` (absolute, .html). */
  shareExport(path: string, options: { patches?: boolean; anonymize?: boolean } = {}): Promise<ActionResult<HostCommandResult<"share.export">>> {
    return this.hostOnly({ type: "share.export", path, ...(options.patches ? { patches: true } : {}), ...(options.anonymize ? { anonymize: true } : {}) }, "Could not save the transcript: ", "Only the host can save the room's transcript, while their room is running.");
  }

  /**
   * Host only: offer the room to one participant connection (`participantId`), who hosts it from their own checkout
   * once they accept. Answers once the offer is out; the room says how it ends. Hosts before 0.7.0 can't hand a room off.
   */
  transfer(participantId: string, conversation: "transcript" | "summary"): Promise<ActionResult<HostCommandResult<"transfer">>> {
    return this.hostOnly({ type: "transfer", participant: participantId, conversation }, "Could not hand the room off: ", onlyHost, olderHostHandoff);
  }
  /** Host only: stop the handoff under way, unless the new host may already hold the room. */
  cancelTransfer(): Promise<ActionResult<HostCommandResult<"transfer-cancel">>> { return this.hostOnly({ type: "transfer-cancel" }, "Could not cancel the handoff: ", onlyHost, olderHostHandoff); }

  revokeGrants(): Promise<ActionResult<HostCommandResult<"revoke-grants">>> { return this.hostOnly({ type: "revoke-grants" }, "Could not revoke the session's allowed commands: "); }
  resumeQueue(): Promise<ActionResult<HostCommandResult<"resume-queue">>> { return this.hostOnly({ type: "resume-queue" }, "Could not resume the queue: "); }

  /** Host only: people the room doesn't recognise can prompt again, after the host stopped someone from prompting. */
  allowNewcomers(): Promise<ActionResult<HostCommandResult<"allow-newcomers">>> { return this.hostOnly({ type: "allow-newcomers" }, "Could not let newcomers prompt: "); }

  /** Host only: let someone prompt or review, or take that away, on every connection they have open. */
  async role(participantIds: readonly string[], capability: GrantableCapability, grant: boolean): Promise<ActionResult> {
    const host = this.host("Only the host can change what people in the room can do.");
    if (!host.ok) return host;
    const { failures, warnings } = await host.value.setRole(participantIds, capability, grant);
    if (failures.length) return fail("error", `MultiCode could not change that role: ${failures.join("; ")}`);
    return warnings.length ? { ...done, warning: warnings.join(" ") } : done;
  }

  /** The host's control of its running room; checked before asking the host anything for a host-only action. */
  host(warning = onlyHost): ActionResult<HostControlLike> {
    const { mode, hostControl } = this.getSession();
    if (mode !== "host") return fail("not-host", warning);
    return hostControl ? { ok: true, value: hostControl } : fail("reconnecting", warning);
  }

  /** `unsupported`: what to say instead when the host's CLI predates the command (`unsupportedHostCommand`). */
  private async hostOnly<C extends HostCommand>(command: C, errorPrefix: string, warning = onlyHost, unsupported?: string): Promise<ActionResult<HostCommandResult<C["type"]>>> {
    const host = this.host(warning);
    return host.ok ? request(host.value, command, errorPrefix, unsupported) : host;
  }

  private async ownerRouted(what: string, command: HostCommand, send: (bridge: RoomSessionView["bridge"]) => boolean): Promise<ActionResult> {
    const { mode, hostControl, bridge } = this.getSession();
    if (mode !== "host") return sent(send(bridge), `the ${what} was not sent`);
    // A decision without a known room id is refused, never sent to whichever room is running.
    return hostControl ? request(hostControl, command) : fail("reconnecting", `MultiCode has not identified the active room yet; the ${what} was not sent.`);
  }
}

async function request<C extends HostCommand>(hostControl: HostControlLike, command: C, errorPrefix = "", unsupported?: string): Promise<ActionResult<HostCommandResult<C["type"]>>> {
  try {
    return { ok: true, value: await hostControl.request(command) };
  } catch (error) {
    // HostControl rewords the host's refusal; the original is its cause.
    const cause: unknown = error instanceof Error ? error.cause : undefined;
    if (unsupported && [error, cause].some((value) => value instanceof Error && value.message === unsupportedHostCommand)) return fail("error", unsupported);
    return fail("error", `${errorPrefix}${error instanceof Error ? error.message : String(error)}`);
  }
}

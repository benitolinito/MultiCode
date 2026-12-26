import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, render, useApp, useInput, usePaste, useWindowSize, type Key } from "ink";
import { agentModesOf, canRun, decisionKey, extractInvite, hostFeature, joinInviteEnv, maxPlanFeedbackChars, maxPromptImages, usageByPerson, type AgentLogin, type AgentProvider, type RoomAlert } from "@multicode/protocol";
import { can, canRewindConversation, isWorking, livePlan, type PendingQuestion } from "@multicode/protocol/room-reducer";
import { append, approvalModeLabel, availableCommands, discardChoices, findInTranscript, hostOffers, initialSession, latestThinking, liveThinking, policyNotice, rewindChoices, rewindRefusal, trimTranscript, undoRequest, type SessionState, type SlashCommand, type TranscriptItem } from "../session-model.js";
import { Composer, QueueTray, StatusLine, Suggestions, editDraft, emptyDraft, insertText, verticalCursor, type Draft } from "./composer.js";
import { ApprovalPrompt, QuestionPrompt, approvalDisplay, approvalOptions, freshProgress, questionNavigation, questionSubmit, type QuestionProgress } from "./decisions.js";
import { CheckingLogin, ConversationPicker, JoinPrompt, Launcher, PlanConsent, defaultAcceptPlan, defaultCheckLogin, defaultFindAgents, defaultFindPausedRoom, defaultListConversations, initialChoice, launcherChoices, type AcceptPlan, type CheckLogin, type FindAgents, type FindPausedRoom, type ListConversations, type PausedRoom, type Screen, type SessionChoice } from "./launcher.js";
import type { RecentAgentConversation } from "../agent-session.js";
import { LiveTools, PlanList, WorkingLine } from "./live.js";
import { defaultSpawn, useRoomSession, type InteractiveCliOptions, type SpawnSession } from "./session-process.js";
import { defaultShrinkImage, fitImages, readClipboardImage as defaultReadClipboardImage, type Attachment, type ReadClipboardImage, type ShrinkImage } from "./images.js";
import { PickerPanel, confirming, pickerAt, pickerOptions, rewindActions, type Picker } from "./pickers.js";
import { terminalAlert } from "./text.js";
import { Result } from "./gutter.js";
import { AgentReply, TranscriptEntry } from "./transcript.js";

/**
 * How long an approval or question must be on screen, and the keyboard idle, before a key can decide it, so keys typed
 * for a prompt never answer a request that appeared under them.
 */
const decisionArmMs = 800;
/** After a deliberate key (an arrow, or a first press that asks for a second), the idle the next key still needs. */
const decisionSettleMs = 300;
const decisionNotice = "Keys don't decide while you're typing: pause for a moment, then choose.";
const allowNotice = "Allowing takes a pause before the key: the highlight is back on Deny.";
/** What a key that can't decide is told once the request is armed: `count` options of an approval, or a question's. */
const choiceHint = (count: number): string => `That key doesn't decide: press 1–${count}, or ↑↓ then enter · esc to deny.`;
/** A question's: a number answers a pick-one question, as on an approval; picking several takes space, then enter. */
const answerHint = (count: number, multiSelect: boolean): string => multiSelect ? "That key doesn't answer: ↑↓ and space to pick, then enter · esc to skip." : `That key doesn't answer: press 1–${count}, or ↑↓ then enter · esc to skip.`;
/** Pastes an image, as in Claude Code: Windows terminals keep Ctrl+V for pasting text. */
const pasteKey = process.platform === "win32" ? "Alt+V" : "Ctrl+V";
/** How long a first Ctrl+C, or a host's first /quit with others in the room, waits for the second. */
const confirmMs = 2_000;

/** Why the room process stopped, as it said last: what a failed host or join goes back to the menu with. */
function lastProblem({ transcript }: Pick<SessionState, "transcript">): string | undefined {
  for (let index = transcript.length - 1; index >= 0; index--) {
    const item = transcript[index];
    // The TUI's own "Session ended (exit 1)" says only that it stopped: the reason is the error before it.
    // The CLI labels its last words "Error", which the menu's red already says.
    if (item?.kind === "log" && item.level === "error" && !item.text.startsWith("Session ended")) return item.text.replace(/^Error\s+/, "");
    if (item?.kind === "event" && item.tone === "error") return item.text;
  }
  return undefined;
}

export function InteractiveCli({
  options,
  spawnSession = defaultSpawn(options),
  checkLogin = defaultCheckLogin,
  acceptPlan = defaultAcceptPlan,
  findPausedRoom = defaultFindPausedRoom,
  findAgents = defaultFindAgents,
  listConversations = defaultListConversations,
  onAlert = terminalAlert,
  onExit,
  now = Date.now,
  readClipboardImage = defaultReadClipboardImage,
  shrinkImage = defaultShrinkImage ?? null,
}: {
  options: InteractiveCliOptions;
  spawnSession?: SpawnSession;
  checkLogin?: CheckLogin;
  acceptPlan?: AcceptPlan;
  /** The paused room this checkout could resume, offered first on the launcher. */
  findPausedRoom?: FindPausedRoom;
  /** The agents installed here: the launcher says which can't host. */
  findAgents?: FindAgents;
  /** The conversations this checkout hosted before, offered to continue when hosting. */
  listConversations?: ListConversations;
  onAlert?: (alert: RoomAlert) => void;
  onExit?: (code: number) => void;
  /** The clock decision keys are armed by. */
  now?: () => number;
  /** How Ctrl+V reads a picture from the clipboard, and shrinks one too large to send (null: it is refused). */
  readClipboardImage?: ReadClipboardImage;
  shrinkImage?: ShrinkImage | null;
}): React.JSX.Element {
  const { exit } = useApp();
  const { columns: width, rows } = useWindowSize();
  /** The width the composer wraps its text at: a column of padding on each side, and "› ". */
  const composerColumns = width - 4;
  const [screen, setScreen] = useState<Screen>("launcher");
  /** The launcher's highlight once someone moved it; until then it is `initialChoice`. */
  const [picked, setSelected] = useState<number | undefined>(undefined);
  /** What was typed or pasted on the join screen: a token, or a whole invite message. */
  const [token, setToken] = useState("");
  const [joinError, setJoinError] = useState<string | undefined>(undefined);
  const [pendingHost, setPendingHost] = useState<{ provider: AgentProvider; login?: AgentLogin; resume?: PausedRoom } | undefined>(undefined);
  const [paused, setPaused] = useState<PausedRoom | undefined>(undefined);
  const [agents, setAgents] = useState<readonly AgentProvider[] | undefined>(undefined);
  const choices = useMemo(() => launcherChoices(paused, agents), [paused, agents]);
  const selected = Math.min(picked ?? initialChoice(choices), choices.length - 1);
  const [consentChoice, setConsentChoice] = useState(1);
  /** The earlier conversations offered before hosting, and which is picked (0: a new one). */
  const [conversations, setConversations] = useState<RecentAgentConversation[]>([]);
  const [conversationChoice, setConversationChoice] = useState(0);
  const [launcherNotice, setLauncherNotice] = useState<string | undefined>(undefined);
  const room = useRoomSession({ spawnSession, onAlert, onExit, exit });
  const { session, setSession, send } = room;
  /** The transcript with each item at the place it always had, by which Static knows what it printed. */
  const scrollback = useMemo(() => {
    const items: TranscriptItem[] = [];
    session.transcript.forEach((item, index) => { items[session.dropped + index] = item; });
    return items;
  }, [session.transcript, session.dropped]);
  // Static has printed all of this render's items by now.
  useEffect(() => {
    const printed = session.transcript.at(-1)?.id;
    if (printed !== undefined && trimTranscript(session, printed) !== session) setSession((current) => trimTranscript(current, printed));
  }, [session, setSession]);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | undefined>(undefined);
  /** What was being written when ↑ first recalled a prompt: ↓ past the newest one brings it back. */
  const unsent = useRef<Draft>(emptyDraft);
  const [suggestionIndex, setSuggestion] = useState(0);
  // Starts on Deny, so enter alone never allows.
  const [approvalChoice, setApprovalChoice] = useState(1);
  /** The approval whose "allow without seeing all" was pressed once and waits for a second press. */
  /** The approval, and the request it was for, whose cut lines were printed into the scrollback. */
  const [viewedApproval, setViewedApproval] = useState<string | undefined>(undefined);
  const [confirmingApproval, setConfirmingApproval] = useState<string | number | undefined>(undefined);
  /** The plan whose "Request changes" was chosen: the composer takes the changes, and the prompt draft waits in `stashedDraft`. */
  const [changesFor, setChangesFor] = useState<string | number | undefined>(undefined);
  const stashedDraft = useRef<Draft>(emptyDraft);
  // Progress is keyed by the question's request, so a new question starts fresh in the same render
  // that shows it. Resetting in an effect instead dropped keys pressed before the effect ran.
  const [questionState, setQuestionState] = useState<{ requestId?: string | undefined; progress: QuestionProgress }>({ progress: freshProgress });
  const [notice, setNotice] = useState<string | undefined>(undefined);
  /** Images pasted with Ctrl+V for the next prompt. */
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attached = useRef(attachments);
  attached.current = attachments;
  /** A clipboard read under way: a second Ctrl+V waits for it. */
  const pasting = useRef(false);
  /** /rewind's or /discard's list, or its confirmation, in place of the composer. */
  const [picker, setPicker] = useState<Picker | undefined>(undefined);
  const sentDecisions = useRef(new Set<string>());
  /** Changes to a plan sent and not yet taken, by decision: a refusal gives them back. */
  const sentChanges = useRef(new Map<string, string>());
  const handledRefusal = useRef<number | undefined>(undefined);
  /** A prompt /rewind took back, to put in the draft when the room reports the agent forgot its turn. */
  const pendingRefill = useRef<{ turnId: string; text: string; after: number } | undefined>(undefined);
  const leaveArmedAt = useRef(0), quitArmedAt = useRef(0);
  /** The room process got as far as a room: after that, its ending ends the TUI; before, it goes back to the menu. */
  const reachedRoom = useRef(false);
  const latest = useRef(session);
  latest.current = session;
  if (session.room.localRole) reachedRoom.current = true;
  /** When the approval or question on screen first showed, the last key or paste, and when the draft was last started. */
  const decisionShownAt = useRef(0), lastKeyAt = useRef(Number.NEGATIVE_INFINITY), draftStartedAt = useRef(Number.NEGATIVE_INFINITY);
  /** A deliberate key (an arrow, a pick, a first press that asks for a second) was taken: the next key needs a shorter idle. */
  const engaged = useRef(false);

  const approval = session.room.approvals[0]?.view;
  const pendingQuestion = approval ? undefined : session.room.questions[0];
  /** The digest of the request on screen: the answer carries it, so it can't reach another request that took over the ID. */
  const shownDigest = approval ? session.decisionDigests[decisionKey({ type: "approval.requested", requestId: approval.requestId })] : pendingQuestion ? session.decisionDigests[decisionKey(pendingQuestion.event)] : undefined;
  const shown = shownDigest ? ` --shown=${shownDigest}` : "";
  const viewKey = approval ? `${String(approval.requestId)}${shown}` : undefined, viewed = viewKey !== undefined && viewedApproval === viewKey;
  /** The rows an approval's box may take: those above the status line, which is a few itself, and more with a policy notice. */
  const approvalHeight = rows - 4 - Math.ceil((policyNotice(session)?.length ?? 0) / Math.max(1, width - 4));
  const questionId = pendingQuestion && `${pendingQuestion.requestId}${shown}`;
  const question = questionState.requestId === questionId ? questionState.progress : freshProgress;
  const setQuestion = (next: QuestionProgress | ((current: QuestionProgress) => QuestionProgress)): void => setQuestionState((state) => {
    const current = state.requestId === questionId ? state.progress : freshProgress;
    return { requestId: questionId, progress: typeof next === "function" ? next(current) : next };
  });
  const canApprove = can(session.room, "reviewer");
  const canPrompt = can(session.room, "prompter");
  const working = isWorking(session.room) || Boolean(session.room.tools.length || session.room.streams.length), thinking = liveThinking(session);
  const ended = session.connection === "ended", plan = livePlan(session.room);
  const currentQuestion = pendingQuestion?.questions[question.index];
  const freeformAnswer = Boolean(canPrompt && currentQuestion && !currentQuestion.options.length);
  const commands = useMemo(() => availableCommands(session), [session.room.localRole, session.room.agentConfig, session.room.participants, session.room.selfId, session.room.hostFeatures, working]);
  /** The draft is a recalled prompt, as it was sent; one edited since is a draft of its own. */
  const recalled = historyIndex !== undefined && draft.text === history[historyIndex];
  // A command typed in full comes first, so Enter on /review runs the project's /review, not /reviewer-invite.
  // A recalled one has no menu, which would take the ↑ that goes on to the prompt before it.
  const matches = !recalled && draft.text.startsWith("/") && !/\s/.test(draft.text) ? commands.filter((command) => command.name.startsWith(draft.text)).sort((a, b) => Number(b.name === draft.text) - Number(a.name === draft.text)) : [];
  const suggestion = suggestionIndex < matches.length ? suggestionIndex : 0;
  const decisionOpen = Boolean((approval && canApprove) || (pendingQuestion && canPrompt && !freeformAnswer));
  // A plan can be sent back with changes only to a host that takes them; an older one would drop them and only decline.
  // Feedback is instructions to the agent, so it takes the prompter role too (the host refuses it otherwise).
  const offerChanges = Boolean(approval?.isPlan && canApprove && can(session.room, "prompter") && hostOffers(session.room, hostFeature.planFeedback));
  const writingChanges = Boolean(offerChanges && approval && changesFor === approval.requestId);

  /** Adds texts to what ↑ recalls, the last one newest. */
  const remember = (...texts: string[]): void => {
    const kept = texts.filter(Boolean);
    setHistory((current) => [...current.filter((entry) => !kept.includes(entry)), ...kept].slice(-100));
    setHistoryIndex(undefined);
  };

  // The host refused an answer from here (a host from 0.7.3 says which): it can be given again, and changes to a plan
  // go to the history (↑) rather than being lost. Before the decision renders, so it no longer shows "Sending…".
  const refused = session.refusedDecision;
  if (refused && handledRefusal.current !== refused.at) {
    handledRefusal.current = refused.at;
    const id = `${refused.kind}:${String(refused.requestId)}`;
    sentDecisions.current.delete(id);
    const changes = sentChanges.current.get(id);
    sentChanges.current.delete(id);
    if (changes) { remember(changes); setNotice("The host didn't take your changes: ↑ brings them back."); }
  }

  // Each approval, and each question of a request, starts fresh and arms its keys in the render where this user can first
  // act on it (an effect ran too late and undid a press made before it). One shown while they couldn't, before they were
  // made a reviewer or prompter, only starts then.
  const shownDecision = approval && canApprove ? `approval:${String(approval.requestId)}${shown}` : pendingQuestion && canPrompt ? `input:${questionId}:${question.index}` : undefined;
  const [armedDecision, setArmedDecision] = useState<string | undefined>(undefined);
  // An approval starts on Deny with no first press, even one the user could act on before (a role taken and given back).
  if (armedDecision !== shownDecision) {
    setArmedDecision(shownDecision); setApprovalChoice(1); setConfirmingApproval(undefined); decisionShownAt.current = now(); engaged.current = false;
    // Another request under an ID answered before (IDs start over with the agent) hasn't been answered yet.
    if (approval) sentDecisions.current.delete(`approval:${String(approval.requestId)}`);
    else if (pendingQuestion && question.index === 0) sentDecisions.current.delete(`input:${pendingQuestion.requestId}`);
    // The plan was settled (or this user stopped reviewing) while they wrote changes: the prompt draft comes back, and
    // what they wrote goes to the history (↑), never into the next prompt by accident.
    if (changesFor !== undefined) {
      const written = draft.text.trim();
      setChangesFor(undefined);
      setDraft(stashedDraft.current);
      stashedDraft.current = emptyDraft;
      if (written) { remember(written); setNotice("The plan was settled before your changes were sent: ↑ brings them back."); }
    }
  }
  useEffect(() => { setSuggestion(0); }, [draft.text]);
  useEffect(() => {
    const pending = pendingRefill.current, rewind = session.conversationRewind;
    if (!pending || !rewind || rewind.at < pending.after) return;
    if (rewind.forgotten.includes(pending.turnId)) {
      pendingRefill.current = undefined;
      setDraft((current) => { const text = current.text.trimEnd() ? `${current.text.trimEnd()}\n\n${pending.text}` : pending.text; return { text, cursor: text.length }; });
    } else if (rewind.turnId === pending.turnId) pendingRefill.current = undefined;
  }, [session.conversationRewind]);
  useEffect(() => {
    // Resuming comes first in the menu, so it is what enter picks.
    findPausedRoom(options.cwd ?? process.cwd()).then((room) => { if (room) { setPaused(room); setSelected(0); } }, () => undefined);
  }, []);
  useEffect(() => {
    // Looked up each time the menu shows, so an agent installed meanwhile counts.
    if (screen === "launcher") findAgents().then(setAgents, () => undefined);
  }, [screen]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 2_500);
    return () => clearTimeout(timer);
  }, [notice]);

  const local = (item: Parameters<typeof append>[1]): void => setSession((current) => append(current, item));

  /** Checks how the agent is signed in, asks before sharing a plan, then hosts. */
  const prepareHost = (provider: AgentProvider, resume?: PausedRoom): void => {
    const name = provider === "claude" ? "Claude" : "Codex";
    const choice: SessionChoice = resume ? "resume" : provider === "claude" ? "host-claude" : "host-codex";
    setLauncherNotice(undefined);
    setPendingHost({ provider, ...(resume ? { resume } : {}) });
    setScreen("checking");
    checkLogin(provider).then(({ login, consented }) => {
      if (login.kind === "signed-out" && provider === "claude") {
        setLauncherNotice("Claude isn't signed in. Run `claude auth login`, or set ANTHROPIC_API_KEY, then try again.");
        setScreen("launcher");
      } else if (login.kind === "plan" && !consented) {
        setPendingHost({ provider, login, ...(resume ? { resume } : {}) });
        setConsentChoice(1);
        setScreen("consent");
      } else {
        offerConversations(choice, login, resume);
      }
    }, (error: unknown) => {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        setLauncherNotice(`${provider === "claude" ? "Claude Code" : "Codex"} isn't installed, or isn't on your PATH. Install it and sign in, then try again.`);
        setScreen("launcher");
        return;
      }
      // Codex can run on a custom model provider that its login status does not know about.
      if (provider === "codex") { offerConversations(choice, undefined, resume); return; }
      setLauncherNotice(`Could not check how ${name} is signed in: ${error instanceof Error ? error.message : String(error)}`);
      setScreen("launcher");
    });
  };

  const answerConsent = (accepted: boolean): void => {
    const pending = pendingHost;
    if (!pending?.login) return;
    if (!accepted) { setPendingHost(undefined); setScreen("launcher"); return; }
    const login = pending.login;
    acceptPlan(pending.provider).catch(() => undefined).finally(() => offerConversations(pending.resume ? "resume" : pending.provider === "claude" ? "host-claude" : "host-codex", login, pending.resume));
  };

  /** A new room asks which of the checkout's earlier conversations to continue, if it has any; a paused room carries on its own. */
  const offerConversations = (choice: SessionChoice, login?: AgentLogin, resume?: PausedRoom): void => {
    if (choice !== "host-claude" && choice !== "host-codex") { startSession(choice, undefined, login, undefined, resume); return; }
    const provider = choice === "host-claude" ? "claude" : "codex";
    listConversations(provider, options.cwd ?? process.cwd()).then((listed) => {
      if (!listed.length) { startSession(choice, undefined, login); return; }
      setPendingHost({ provider, ...(login ? { login } : {}) });
      setConversations(listed);
      setConversationChoice(0);
      setScreen("conversation");
    }, () => startSession(choice, undefined, login));
  };

  const pickConversation = (index: number): void => {
    const pending = pendingHost;
    if (!pending) return;
    const conversation = index > 0 ? conversations[index - 1] : undefined;
    startSession(pending.provider === "claude" ? "host-claude" : "host-codex", undefined, pending.login, conversation?.sessionId);
  };

  const startSession = (choice: SessionChoice, roomToken?: string, login?: AgentLogin, conversation?: string, resumeRoom?: PausedRoom): void => {
    let args: string[];
    let title: string;
    let env: Record<string, string> | undefined;
    if (choice === "join") {
      // The invite goes in the environment: a command line can be read by other users of the machine for as long as the session runs.
      args = ["join", ...(options.name ? ["--name", options.name] : [])];
      env = { [joinInviteEnv]: roomToken ?? token };
      title = "Joining a room";
    } else {
      const resume = choice === "resume" ? resumeRoom ?? pendingHost?.resume ?? paused : undefined;
      const provider = resume?.provider ?? (choice === "host-claude" ? "claude" : "codex");
      args = ["host", ...(resume ? ["--resume", ...(resume.local ? ["--local"] : [])] : []), ...(conversation ? ["--resume-conversation", conversation] : []), "--agent", provider, ...(login?.claudeAuth ? ["--claude-auth", login.claudeAuth] : []), ...(options.name ? ["--name", options.name] : [])];
      title = resume ? `Resuming room ${resume.code} with ${provider === "claude" ? "Claude" : "Codex"}` : `Hosting with ${provider === "claude" ? "Claude" : "Codex"}${conversation ? ", continuing a conversation" : ""}`;
    }
    setPendingHost(undefined);
    setDraft(emptyDraft);
    setScreen("session");
    reachedRoom.current = false;
    // A room that never opened (a dirty checkout, a join the relay refused) goes back to where it was asked for, saying
    // why, instead of closing the TUI: the person can fix it, or paste the invite again, and try again.
    const ended = (): boolean => {
      // A room handed to this participant is saved here as paused: host it from here on.
      if (choice === "join" && latest.current.handedOver) {
        findPausedRoom(options.cwd ?? process.cwd()).then((room) => {
          // Checked like any room this person hosts: their sign-in, and their say before a plan is shared.
          if (room) { setPaused(room); prepareHost(room.provider, room); }
          else { setLauncherNotice("The room was handed to you, but it couldn't be found here. Run multicode host --resume in its checkout."); setScreen("launcher"); }
        }, () => undefined);
        return true;
      }
      if (reachedRoom.current) return false;
      const problem = lastProblem(latest.current) ?? (choice === "join" ? "Could not join the room." : "Could not start the room.");
      if (choice === "join") { setJoinError(problem); setScreen("join"); } else { setPaused(undefined); setLauncherNotice(problem); setScreen("launcher"); findPausedRoom(options.cwd ?? process.cwd()).then((room) => setPaused(room), () => undefined); }
      return true;
    };
    room.start(args, { ...initialSession({ title, mode: choice === "join" ? "join" : "host", ...(options.cwd ? { cwd: options.cwd } : {}) }), ...(login && login.kind !== "signed-out" && login.kind !== "unknown" ? { billing: login.label, ...(login.kind !== "plan" ? { billingMetered: true } : {}) } : {}) }, env, ended);
  };

  const hosting = session.room.localRole === "host";
  /** Whether anyone else is in the room, who ending it would disconnect. */
  const othersHere = session.room.participants.some((person) => person.id !== session.room.selfId);

  const leave = (): void => {
    setNotice(hosting ? "Ending the room…" : "Leaving the room…");
    room.leave();
  };

  /** /quit, or /end: a host with others in the room confirms first, since it ends the room for all of them. */
  const quit = (): void => {
    if (hosting && othersHere && Date.now() - quitArmedAt.current >= confirmMs) {
      quitArmedAt.current = Date.now();
      setNotice("This ends the room for everyone in it. Run /quit again to confirm.");
      return;
    }
    leave();
  };

  /** Shift+Tab, as in Claude Code: the host moves the agent to its next approval mode. */
  const cycleMode = (): void => {
    const config = session.room.agentConfig, modes = agentModesOf(config);
    if (!config?.permissionMode || !modes.length || !canRun(session.room, "mode")) return;
    const next = modes[(modes.indexOf(config.permissionMode) + 1) % modes.length];
    if (!next || next === config.permissionMode) return;
    send(`/mode ${next}`);
    setNotice(`Switching the approval mode to ${approvalModeLabel(next)}…`);
  };

  const runCommand = (text: string): void => {
    const [name = "", ...rest] = text.split(/\s+/);
    const alias = { "/interrupt": "/stop", "/exit": "/quit", "/end": hosting ? "/quit" : undefined }[name];
    const command = commands.find((candidate) => candidate.name === name) ?? (alias ? commands.find((candidate) => candidate.name === alias) : undefined);
    // /rewind leaves the menu while a turn runs; typed anyway, it says why.
    if (!command && name === "/rewind" && canRun(session.room, "undo") && hostOffers(session.room, hostFeature.rewind)) { setNotice(rewindRefusal(session)); return; }
    if (!command) { local({ kind: "log", level: "warning", text: `Unknown command ${name}. /help lists what you can use.` }); return; }
    switch (command.name) {
      case "/help": local({ kind: "help", commands }); return;
      case "/participants": local({ kind: "participants", participants: session.room.participants, ...(session.room.selfId ? { selfId: session.room.selfId } : {}) }); return;
      case "/thinking": {
        const thought = latestThinking(session);
        if (thought) local({ ...thought, full: true }); else setNotice("The agent hasn't thought out loud yet.");
        return;
      }
      case "/find": {
        const query = text.slice(name.length).trim();
        if (!query) { setDraft({ text: "/find ", cursor: 6 }); return; }
        const found = findInTranscript(session.transcript, query, session.room.agentConfig?.displayName ?? "Agent", Math.max(30, width - 24));
        local({ kind: "found", query, ...found });
        return;
      }
      case "/usage": local({ kind: "usage", usage: usageByPerson(session.room.usage, session.room), promptLimit: session.room.promptLimit, spendLimitUsd: session.room.spendLimitUsd }); return;
      case "/invite": if (session.invite) local({ kind: "invite", ...session.invite, expanded: true }); return;
      case "/quit": quit(); return;
      case "/compact":
        if (!canPrompt) { setNotice("You're following this room without permission to prompt."); return; }
        send("/compact");
        return;
      case "/stop":
        if (!working) { setNotice("The agent isn't running."); return; }
        send("/stop");
        setNotice("Stopping the turn…");
        return;
      case "/undo": { const { line, notice: said } = undoRequest(session); if (line) send(line); setNotice(said); return; }
      case "/rewind": {
        const refused = rewindRefusal(session), turns = rewindChoices(session);
        if (refused) setNotice(refused);
        else if (!turns.length) setNotice(canRewindConversation(session.room) ? "No turn is left to rewind. Turns from before you joined aren't listed." : "No turn that changed files is left to rewind. Turns from before you joined aren't listed.");
        else setPicker(pickerAt({ kind: "rewind", turns, conversation: canRewindConversation(session.room) }));
        return;
      }
      case "/discard": {
        const path = text.slice(name.length).trim(), files = discardChoices(session);
        const file = path ? files.find((candidate) => candidate.path === path) : files.length === 1 ? files[0] : undefined;
        if (file) setPicker(pickerAt({ kind: "discard-hunk", path: file.path, hunks: file.hunks }));
        else if (path) setNotice(session.latestDiff?.stale.includes(path) ? `${path} changed since the host's latest diff. Its changes can be discarded one at a time again after the agent's next turn.` : `${path} has no changes to discard in the host's latest diff.`);
        else if (files.length) setPicker(pickerAt({ kind: "discard-file", files }));
        else setNotice(session.latestDiff?.stale.length ? "The changed files changed again since the host's latest diff. Their changes can be discarded one at a time again after the agent's next turn." : "The host's latest diff has no changes to discard.");
        return;
      }
      default:
        if (command.args && !command.args.startsWith("[") && !rest.length) { setDraft({ text: `${command.name} `, cursor: command.name.length + 1 }); return; }
        // A project command is a prompt, so it takes the attached images, as any prompt does.
        if (command.project) { send(text, attachments.map((attachment) => attachment.image)); setAttachments([]); return; }
        send(text);
    }
  };

  const submit = (): void => {
    const text = draft.text.trim();
    if (!text) return;
    setDraft(emptyDraft);
    // A recalled prompt sent in place of what was being written: that is kept too.
    remember(...(recalled ? [unsent.current.text.trim()] : []), text);
    if (freeformAnswer && pendingQuestion && currentQuestion) { answerQuestion(pendingQuestion, { ...question.answers, [currentQuestion.id]: text }); return; }
    if (text.startsWith("/")) { runCommand(text); return; }
    if (!canPrompt) { setNotice("You're following this room without permission to prompt."); return; }
    send(text, attachments.map((attachment) => attachment.image));
    setAttachments([]);
  };

  /** Enter with only images attached: every prompt has text, so it says what they are for. */
  const submitImages = (): void => {
    if (!canPrompt) { setNotice("You're following this room without permission to prompt."); return; }
    send(attachments.length > 1 ? "See the attached images." : "See the attached image.", attachments.map((attachment) => attachment.image));
    setAttachments([]);
  };

  /** Ctrl+V: attaches the clipboard's picture to the next prompt, shrunk with the others to fit one message. */
  const pasteImage = (): void => {
    if (!canPrompt) { setNotice("You're following this room without permission to prompt."); return; }
    if (freeformAnswer) { setNotice("Images go with a prompt, not an answer."); return; }
    if (!hostOffers(session.room, hostFeature.promptImages)) { setNotice("The host runs an older MultiCode that can't take images."); return; }
    if (attached.current.length >= maxPromptImages) { setNotice(`A prompt takes at most ${maxPromptImages} images.`); return; }
    if (pasting.current) return;
    pasting.current = true;
    setNotice("Reading the clipboard…");
    void (async () => {
      const original = await readClipboardImage();
      if (!original) { setNotice(`There's no image on the clipboard. Copy one, then press ${pasteKey}.`); return; }
      const before = attached.current;
      const fitted = await fitImages([...before, { original }], shrinkImage ?? undefined);
      if ("error" in fitted) { setNotice(fitted.error); return; }
      // A prompt sent, or an image taken off, while this one was being shrunk: the images fitted together are not these.
      if (attached.current !== before) { setNotice(`The images changed while that one was pasted. Press ${pasteKey} again.`); return; }
      setAttachments(fitted.attachments);
      setNotice(undefined);
    })().catch((error: unknown) => setNotice(`Could not paste an image: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`)).finally(() => { pasting.current = false; });
  };

  /** A pick in /rewind's or /discard's list goes to its confirmation; a confirmation sends, or cancels. */
  const choose = (current: Picker, index: number): void => {
    const { step } = current;
    if (step.kind === "rewind") { const turn = step.turns[index]; if (turn) setPicker(pickerAt({ kind: "rewind-confirm", turn, later: index, conversation: step.conversation })); return; }
    if (step.kind === "discard-file") { const file = step.files[index]; if (file) setPicker(pickerAt({ kind: "discard-hunk", path: file.path, hunks: file.hunks })); return; }
    if (step.kind === "discard-hunk") { const hunk = step.hunks[index]; if (hunk) setPicker(pickerAt({ kind: "discard-confirm", hunk })); return; }
    setPicker(undefined);
    // The room may have moved on while the confirmation was up: a turn started, a role was taken, a file changed.
    if (step.kind === "rewind-confirm") {
      const action = rewindActions(step)[index];
      if (!action) return;
      const refused = rewindRefusal(session);
      if (refused || !rewindChoices(session).some((turn) => turn.turnId === step.turn.turnId)) { setNotice(refused ?? "That turn was rewound since."); return; }
      if (action === "files") { send(`/rewind ${step.turn.turnId}`); setNotice("Rewinding the files…"); return; }
      // As Claude Code does: the rewound prompt comes back to edit, after any draft, once the agent has forgotten it.
      pendingRefill.current = step.turn.text ? { turnId: step.turn.turnId, text: step.turn.text, after: session.nextId } : undefined;
      send(`/rewind ${step.turn.turnId} --conversation`);
      setNotice("Rewinding the conversation and files…");
      return;
    }
    if (index !== 0) return;
    const { hunk } = step;
    if (!canRun(session.room, "revert")) { setNotice("Only the host and reviewers can discard changes."); return; }
    if (!discardChoices(session).some((file) => file.hunks.some((candidate) => candidate.id === hunk.id))) { setNotice(`${hunk.path} changed since; run /discard again.`); return; }
    send(`/discard ${hunk.id} ${hunk.path}`);
    setNotice("Discarding the change…");
  };

  const answerQuestion = (pending: PendingQuestion, answers: Record<string, string | string[]>): void => {
    if (Object.keys(answers).length < pending.questions.length) {
      setQuestion({ index: Object.keys(answers).length, selected: 0, picked: [], answers });
      return;
    }
    if (sentDecisions.current.has(`input:${pending.requestId}`)) return;
    sentDecisions.current.add(`input:${pending.requestId}`);
    send(`/answer ${pending.requestId}${shown} ${JSON.stringify(answers)}`);
  };

  /** ↑ (-1) to an earlier prompt, ↓ (1) back towards the text being written, which waits below the newest one. */
  const recall = (direction: -1 | 1): void => {
    if (!recalled) unsent.current = draft;
    const next = ((draft.text ? historyIndex : undefined) ?? history.length) + direction;
    if (next < 0 || next > history.length) return;
    const text = history[next];
    setHistoryIndex(text === undefined ? undefined : next);
    setDraft(text === undefined ? unsent.current : { text, cursor: text.length });
    // A recalled prompt was written before a free-form question showed, so answering with it takes a pause too.
    if (freeformAnswer) draftStartedAt.current = Number.NEGATIVE_INFINITY;
  };

  /** Esc or Ctrl+C empties the prompt box; ↑ brings back what was being written, unless it is a command only begun. */
  const clearDraft = (): void => {
    const written = (recalled ? unsent.current : draft).text.trim();
    if (written && !/^\/\S*$/.test(written)) { remember(written); setNotice("Cleared · ↑ brings it back"); }
    else setHistoryIndex(undefined);
    setDraft(emptyDraft);
    setAttachments([]);
  };

  /** Applies an editing key to the render-time draft; true when the key was an editing key. */
  const applyDraftKey = (input: string, key: Key): boolean => {
    const next = editDraft(draft, input, key);
    if (!next) return false;
    if (next !== draft) setDraft(next);
    return true;
  };

  usePaste((pasted) => {
    // Line breaks are kept: they separate a pasted invite message's token from the words around it.
    if (screen === "join") { setJoinError(undefined); setToken((current) => `${current}${pasted.replace(/\r\n?/g, "\n")}`); return; }
    if (screen !== "session" || ended) return;
    const at = now();
    lastKeyAt.current = at;
    engaged.current = false;
    if (!draft.text) draftStartedAt.current = at;
    // Pasting is typing for the composer: an approval's highlight goes back to Deny and a first press is dropped.
    if (approval) { setApprovalChoice(1); setConfirmingApproval(undefined); }
    // A paste replaces the selection, as typing does.
    setDraft((current) => insertText(current, pasted));
  });

  const handleLauncherKey = (input: string, key: Key): void => {
    const move = (by: number): void => setSelected((current) => ((current ?? selected) + by + choices.length) % choices.length);
    if (key.upArrow) move(-1);
    else if (key.downArrow) move(1);
    else if (input === "q" || key.escape || (key.ctrl && input === "c")) exit();
    else if ((/^[1-9]$/.test(input) && Number(input) <= choices.length) || key.return) {
      const index = key.return ? selected : Number(input) - 1;
      const choice = choices[index]?.value ?? "host-codex";
      setSelected(index);
      if (choice === "join") { setLauncherNotice(undefined); setScreen("join"); }
      else if (choice === "resume" && paused) prepareHost(paused.provider, paused);
      else prepareHost(choice === "host-claude" ? "claude" : "codex");
    }
  };

  const handleConsentKey = (input: string, key: Key): void => {
    if (key.ctrl && input === "c") { exit(); return; }
    if (key.escape || input === "n" || input === "2") { answerConsent(false); return; }
    if (input === "y" || input === "1") { answerConsent(true); return; }
    if (key.upArrow || key.downArrow) { setConsentChoice((current) => 1 - current); return; }
    if (key.return) answerConsent(consentChoice === 0);
  };

  const handleConversationKey = (input: string, key: Key): void => {
    if (key.ctrl && input === "c") { exit(); return; }
    if (key.escape) { setPendingHost(undefined); setScreen("launcher"); return; }
    const count = conversations.length + 1;
    if (key.upArrow) { setConversationChoice((current) => (current + count - 1) % count); return; }
    if (key.downArrow) { setConversationChoice((current) => (current + 1) % count); return; }
    if (key.return) pickConversation(conversationChoice);
  };

  const handleJoinKey = (input: string, key: Key): void => {
    if (key.escape) { setToken(""); setJoinError(undefined); setScreen("launcher"); return; }
    if (key.ctrl && input === "c") { exit(); return; }
    if (key.return) {
      if (!token.trim()) return;
      // The session gets only the token or link; the session itself says what is wrong with one that doesn't work.
      try { startSession("join", extractInvite(token)); } catch (error) { setJoinError(error instanceof Error ? error.message : String(error)); }
      return;
    }
    setJoinError(undefined);
    if (key.backspace || key.delete) setToken((current) => current.slice(0, -1));
    else if (input && !key.ctrl && !key.meta) setToken((current) => `${current}${input.replace(/\r\n?/g, "\n")}`);
  };

  const handleSessionKey = (input: string, key: Key): void => {
    if (ended) return;
    // A key decides only once the request has been on screen for a moment and the keyboard was idle before it (for less
    // long after a deliberate key, but never at once: ↑ then enter is a reflex). Every key restarts the idle clock, so
    // typing straight on never decides. Allowing always takes the full idle (`armed`): ↑ then enter, the reflex for
    // recalling the last prompt, would otherwise allow with a glance at the screen between the keys.
    const at = now();
    const armed = at - decisionShownAt.current >= decisionArmMs && at - lastKeyAt.current >= decisionArmMs;
    const ready = armed || (engaged.current && at - decisionShownAt.current >= decisionArmMs && at - lastKeyAt.current >= decisionSettleMs);
    lastKeyAt.current = at;
    if (!draft.text) draftStartedAt.current = at;
    const swallow = (notice = decisionNotice): void => { engaged.current = false; setNotice(notice); };

    // Writing the changes for a plan sent back: the composer edits them, enter sends them, esc goes back to the choices.
    if (writingChanges && approval) {
      const back = (): void => { setChangesFor(undefined); setDraft(stashedDraft.current); stashedDraft.current = emptyDraft; };
      if (key.escape || (key.ctrl && input === "c")) { back(); return; }
      if (key.return) {
        if (key.shift || key.meta) { setDraft(insertText(draft, "\n")); return; }
        if (draft.cursor > 0 && draft.text[draft.cursor - 1] === "\\") { setDraft({ text: `${draft.text.slice(0, draft.cursor - 1)}\n${draft.text.slice(draft.cursor)}`, cursor: draft.cursor }); return; }
        const text = draft.text.trim();
        if (!text) { setNotice("Write what to change, or press esc to go back to the choices."); return; }
        if (text.length > maxPlanFeedbackChars) { setNotice(`Changes can be at most ${maxPlanFeedbackChars} characters; these are ${text.length}.`); return; }
        const id = `approval:${String(approval.requestId)}`;
        if (sentDecisions.current.has(id)) return;
        sentDecisions.current.add(id);
        sentChanges.current.set(id, text);
        send(`/approve ${String(approval.requestId)}${shown} decline ${JSON.stringify(text)}`);
        back();
        return;
      }
      if (key.upArrow || key.downArrow) {
        const cursor = verticalCursor(draft, key.upArrow ? -1 : 1, composerColumns);
        if (cursor !== undefined) setDraft({ text: draft.text, cursor });
        return;
      }
      if (key.tab) return;
      applyDraftKey(input, key);
      return;
    }

    if (key.ctrl && input === "c") {
      if (picker && !decisionOpen) { setPicker(undefined); return; }
      if (draft.text || attachments.length) { clearDraft(); return; }
      if (Date.now() - leaveArmedAt.current < confirmMs) { leave(); return; }
      leaveArmedAt.current = Date.now();
      const again = `Press Ctrl+C again to ${hosting ? "end the room for everyone" : "leave the room"}.`;
      // As in Claude Code, the first Ctrl+C stops a running turn.
      if (working && canPrompt) { send("/stop"); setNotice(`Stopping the turn… ${again}`); return; }
      setNotice(again);
      return;
    }

    if (approval && canApprove) {
      const { partial, unseen, hiddenLines } = approvalDisplay(approval, width, viewed, approvalHeight);
      const options = approvalOptions(approval, partial, unseen, offerChanges);
      const confirming = confirmingApproval === approval.requestId;
      const decide = (index: number): void => {
        const option = options[index];
        const id = `approval:${String(approval.requestId)}`;
        if (!option || sentDecisions.current.has(id)) return;
        // "Request changes": the composer takes them, with the prompt draft put aside until they are sent or dropped.
        if (option.changes) { stashedDraft.current = draft; setDraft(emptyDraft); setChangesFor(approval.requestId); setApprovalChoice(1); setNotice(undefined); return; }
        // Allowing what the user hasn't fully seen, or for the whole session, takes a second press of the same choice.
        // A participant also tells the host, which won't take a truncated accept without it; the host's own stdin is
        // trusted and takes no flag.
        if (option.decision === "accept" && (partial || option.session) && !(confirming && approvalChoice === index)) { setApprovalChoice(index); setConfirmingApproval(approval.requestId); engaged.current = true; return; }
        sentDecisions.current.add(id);
        const acknowledge = option.decision === "accept" && approval.truncated && session.room.localRole === "participant" ? " --partial" : "";
        send(`/approve ${String(approval.requestId)}${shown} ${option.session ? "accept-session" : option.decision}${acknowledge}`);
      };
      // A key that doesn't decide puts the highlight back on Deny and drops a first press, so neither a highlight moved
      // nor a choice begun before typing went on is taken by the enter that submits what was typed.
      const forget = (notice?: string): void => { setApprovalChoice(1); setConfirmingApproval(undefined); swallow(notice); };
      // Esc denies at once. Arrows only move the highlight, and only once the request is armed or straight after an
      // arrow that was; any other key waits until it is armed.
      if (key.escape) { decide(1); return; }
      if (key.upArrow || key.downArrow) {
        if (!ready && !engaged.current) { forget(); return; }
        if (confirming) setConfirmingApproval(undefined);
        setApprovalChoice((current) => (current + (key.upArrow ? options.length - 1 : 1)) % options.length);
        // Arrows pressed in a row while armed stay deliberate; the key after them still waits out decisionSettleMs.
        engaged.current = true;
        return;
      }
      const index = /^[1-9]$/.test(input) && Number(input) <= options.length ? Number(input) - 1 : input === "n" ? 1 : key.return ? approvalChoice : undefined;
      if (!ready) { forget(); return; }
      if (input === "v" && hiddenLines && !viewed) { local({ kind: "request", approval }); setViewedApproval(viewKey); setConfirmingApproval(undefined); engaged.current = true; return; }
      if (index === undefined) { forget(choiceHint(options.length)); return; }
      if (options[index]?.decision === "accept" && !armed) { forget(allowNotice); return; }
      engaged.current = false;
      decide(index);
      return;
    }

    if (pendingQuestion && currentQuestion && canPrompt) {
      const submission = questionSubmit(question, currentQuestion, input, key);
      if (submission && "cancel" in submission) {
        if (!sentDecisions.current.has(`input:${pendingQuestion.requestId}`)) {
          sentDecisions.current.add(`input:${pendingQuestion.requestId}`);
          send(`/answer ${pendingQuestion.requestId}${shown} cancel`);
        }
        return;
      }
      if (currentQuestion.options.length) {
        // Arrows move the highlight once the question is armed or straight after an arrow that was, so typing can't
        // move it; a pick (space) or an answer waits until the question is armed.
        const arrow = key.upArrow || key.downArrow;
        if (!ready && !(arrow && engaged.current)) { swallow(); return; }
        // Navigation goes through a functional updater so keys that arrive before a re-render all apply.
        if (questionNavigation(question, currentQuestion, input, key)) {
          setQuestion((current) => questionNavigation(current, currentQuestion, input, key) ?? current);
          engaged.current ||= ready;
          return;
        }
        if (!submission) { swallow(answerHint(currentQuestion.options.length, Boolean(currentQuestion.multiSelect))); return; }
        engaged.current = false;
        answerQuestion(pendingQuestion, { ...question.answers, [currentQuestion.id]: submission.answer });
        return;
      }
    }

    if (picker) {
      const count = pickerOptions(picker.step, width).length;
      if (key.escape) { setPicker(undefined); return; }
      if (key.upArrow || key.downArrow) { setPicker({ ...picker, selected: (picker.selected + (key.upArrow ? count - 1 : 1)) % count }); return; }
      const index = /^[1-9]$/.test(input) && Number(input) <= count ? Number(input) - 1
        : confirming(picker.step) && input === "y" ? 0
        : confirming(picker.step) && input === "n" ? 1
        : key.return ? picker.selected : undefined;
      if (index === undefined) { setNotice("↑↓ then enter to choose · esc to cancel"); return; }
      choose(picker, index);
      return;
    }

    if (input === "v" && (key.ctrl || (key.meta && process.platform === "win32"))) { pasteImage(); return; }

    if (key.escape) {
      if (draft.text || attachments.length) { clearDraft(); return; }
      if (working && canPrompt) runCommand("/stop");
      return;
    }

    if (key.tab && key.shift) { cycleMode(); return; }

    if (matches.length) {
      if (key.upArrow) { setSuggestion((current) => (current + matches.length - 1) % matches.length); return; }
      if (key.downArrow) { setSuggestion((current) => (current + 1) % matches.length); return; }
      if (key.tab || (key.return && draft.text !== matches[suggestion]?.name)) {
        const command = matches[suggestion] as SlashCommand;
        if (key.return && !command.args) { setDraft(emptyDraft); runCommand(command.name); return; }
        const text = `${command.name}${command.args ? " " : ""}`;
        setDraft({ text, cursor: text.length });
        return;
      }
    }

    if (key.return) {
      if (key.shift || key.meta) { setDraft(insertText(draft, "\n")); return; }
      // A backslash before enter asks for a new line, for terminals where shift+enter is a plain enter.
      if (draft.cursor > 0 && draft.text[draft.cursor - 1] === "\\") {
        setDraft({ text: `${draft.text.slice(0, draft.cursor - 1)}\n${draft.text.slice(draft.cursor)}`, cursor: draft.cursor });
        return;
      }
      // A draft begun before a free-form question was armed was likely meant as a prompt: answering with it takes a pause.
      if (freeformAnswer && draft.text.trim() && !ready && draftStartedAt.current < decisionShownAt.current + decisionArmMs) { swallow("This draft was started before the question appeared: pause, then press enter to answer with it."); return; }
      if (!draft.text.trim() && attachments.length && !freeformAnswer) { submitImages(); return; }
      submit();
      return;
    }

    // ↑↓ move between the rows of the draft; past the first or last, they go through the prompts sent before.
    if (key.upArrow || key.downArrow) {
      const direction = key.upArrow ? -1 : 1, cursor = verticalCursor(draft, direction, composerColumns);
      if (cursor !== undefined) setDraft({ text: draft.text, cursor });
      else recall(direction);
      return;
    }

    // Backspace in an empty prompt takes off the last image.
    if (key.backspace && !draft.text && attachments.length) { setAttachments(attachments.slice(0, -1)); return; }

    applyDraftKey(input, key);
  };

  useInput((input, key) => {
    if (screen === "launcher") handleLauncherKey(input, key);
    else if (screen === "checking") { if (key.ctrl && input === "c") exit(); }
    else if (screen === "consent") handleConsentKey(input, key);
    else if (screen === "conversation") handleConversationKey(input, key);
    else if (screen === "join") handleJoinKey(input, key);
    else handleSessionKey(input, key);
  });

  if (screen === "launcher") return <Launcher choices={choices} selected={selected} cwd={options.cwd} notice={launcherNotice} />;
  if (screen === "checking") return <CheckingLogin provider={pendingHost?.provider ?? "codex"} cwd={options.cwd} />;
  if (screen === "consent" && pendingHost?.login) return <PlanConsent login={pendingHost.login} selected={consentChoice} cwd={options.cwd} />;
  if (screen === "conversation" && pendingHost) return <ConversationPicker provider={pendingHost.provider} conversations={conversations} selected={conversationChoice} cwd={options.cwd} now={now()} />;
  if (screen === "join") return <JoinPrompt token={token} error={joinError} cwd={options.cwd} />;

  const agent = session.room.agentConfig?.displayName ?? "Agent";
  const placeholder = writingChanges ? `Tell ${agent} what to change in the plan…`
    : freeformAnswer ? "Type your answer…"
    : !session.room.localRole ? "Starting the room…"
    // The queue is held until the host restarts the room; prompts would only wait. The status line says the agent stopped,
    // so this says what to do. From the terminal that is ending the room (/quit ends it for everyone) and hosting again:
    // `multicode` offers the checkout's earlier conversations when hosting.
    : session.agentStopped && session.connection === "connected" ? (hosting ? "/quit ends the room · run multicode again to continue" : "Waiting for the host")
    : !canPrompt ? "Following the room (view only)"
    : attachments.length ? `Say what the image${attachments.length > 1 ? "s are" : " is"} for, or press enter to send…`
    : working ? "Queue another prompt…"
    : `Ask ${agent}…`;
  const hint = !freeformAnswer && !writingChanges && session.room.localRole && width >= placeholder.length + 22 ? "/ for commands" : undefined;

  const showComposer = writingChanges || (!decisionOpen && !picker);
  return (
    <>
      <Static items={scrollback}>
        {(item, index) => (
          <Box key={item.id} paddingX={1} width={width} flexDirection="column">
            <TranscriptEntry item={item} width={width - 2} afterTool={scrollback[index - 1]?.kind === "tool"} />
          </Box>
        )}
      </Static>
      {!ended ? (
        <Box flexDirection="column" width={width}>
          <Box flexDirection="column" paddingX={1}>
            {session.room.streams.filter((stream) => stream.stream === "message").map((message) => (
              <AgentReply key={message.itemId} text={message.text} width={width - 2} />
            ))}
            <LiveTools tools={session.room.tools} outputs={session.outputs} />
            {approval ? <ApprovalPrompt approval={approval} viewed={viewed} selected={approvalChoice} actionable={canApprove} sending={sentDecisions.current.has(`approval:${String(approval.requestId)}`)} confirming={confirmingApproval === approval.requestId} width={width} height={approvalHeight} changes={offerChanges} writing={writingChanges} /> : null}
            {pendingQuestion ? <QuestionPrompt pending={pendingQuestion} progress={question} actionable={canPrompt} agentName={agent} /> : null}
            {working && !decisionOpen ? <WorkingLine state={session} canStop={canPrompt} width={width - 2} thinking={thinking} /> : null}
            {working && !decisionOpen && plan ? <Box paddingLeft={2}><Result><PlanList items={plan} width={width - 8} /></Result></Box> : null}
            {approval ? null : <QueueTray state={session} width={width - 2} />}
          </Box>
          {!decisionOpen && picker ? <Box flexDirection="column" paddingX={1}><PickerPanel picker={picker} agent={agent} width={width - 2} /></Box> : null}
          {showComposer ? (
            <Box flexDirection="column" marginTop={1} paddingX={1}>
              <Composer draft={draft} placeholder={placeholder} active={canPrompt || freeformAnswer || writingChanges} hint={hint} images={writingChanges ? 0 : attachments.length} />
              {matches.length && !writingChanges ? <Suggestions commands={matches} selected={suggestion} rows={rows} /> : null}
            </Box>
          ) : null}
          {/* Without the composer's rules above it, a blank line keeps the status line off the queue or decision box. */}
          <Box flexDirection="column" marginTop={showComposer || (!decisionOpen && picker) ? 0 : 1}><StatusLine state={session} notice={notice} width={width} /></Box>
        </Box>
      ) : null}
    </>
  );
}

export async function runInteractiveCli(options: InteractiveCliOptions): Promise<void> {
  const instance = render(<InteractiveCli options={options} onExit={(code) => { if (code !== 0) process.exitCode = code; }} />, {
    exitOnCtrlC: false,
    maxFps: 20,
    // Lets terminals that speak the kitty keyboard protocol tell shift+enter (a new line) from enter.
    kittyKeyboard: { mode: "auto" },
  });
  await instance.waitUntilExit();
}

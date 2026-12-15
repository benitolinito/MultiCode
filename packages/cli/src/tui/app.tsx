import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, render, useApp, useInput, usePaste, useWindowSize, type Key } from "ink";
import { extractInvite, type AgentProvider, type RoomAlert } from "@multicode/protocol";
import { can, isWorking, livePlan, type PendingQuestion } from "@multicode/protocol/room-reducer";
import type { AgentLogin } from "../agent-login.js";
import { renderTerminalMarkdown } from "../markdown.js";
import { append, availableCommands, initialSession, latestThinking, liveThinking, undoRequest, type SlashCommand } from "../session-model.js";
import { Composer, QueueTray, StatusLine, Suggestions, editDraft, emptyDraft, type Draft } from "./composer.js";
import { ApprovalPrompt, QuestionPrompt, approvalDisplay, approvalOptions, freshProgress, questionNavigation, questionSubmit, type QuestionProgress } from "./decisions.js";
import { CheckingLogin, JoinPrompt, Launcher, PlanConsent, choices, defaultAcceptPlan, defaultCheckLogin, type AcceptPlan, type CheckLogin, type Screen, type SessionChoice } from "./launcher.js";
import { LiveTools, PlanList, ThinkingLine, WorkingLine } from "./live.js";
import { defaultSpawn, useRoomSession, type InteractiveCliOptions, type SpawnSession } from "./session-process.js";
import { terminalAlert } from "./text.js";
import { Gutter, Result } from "./gutter.js";
import { TranscriptEntry } from "./transcript.js";

export function InteractiveCli({
  options,
  spawnSession = defaultSpawn(options),
  checkLogin = defaultCheckLogin,
  acceptPlan = defaultAcceptPlan,
  onAlert = terminalAlert,
  onExit,
}: {
  options: InteractiveCliOptions;
  spawnSession?: SpawnSession;
  checkLogin?: CheckLogin;
  acceptPlan?: AcceptPlan;
  onAlert?: (alert: RoomAlert) => void;
  onExit?: (code: number) => void;
}): React.JSX.Element {
  const { exit } = useApp();
  const { columns = 80 } = useWindowSize();
  const [screen, setScreen] = useState<Screen>("launcher");
  const [selected, setSelected] = useState(0);
  /** What was typed or pasted on the join screen: a token, or a whole invite message. */
  const [token, setToken] = useState("");
  const [joinError, setJoinError] = useState<string | undefined>(undefined);
  const [pendingHost, setPendingHost] = useState<{ provider: AgentProvider; login?: AgentLogin } | undefined>(undefined);
  const [consentChoice, setConsentChoice] = useState(1);
  const [launcherNotice, setLauncherNotice] = useState<string | undefined>(undefined);
  const room = useRoomSession({ spawnSession, onAlert, onExit, exit });
  const { session, setSession, send } = room;
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | undefined>(undefined);
  const [suggestion, setSuggestion] = useState(0);
  const [approvalChoice, setApprovalChoice] = useState(0);
  /** The approval whose "allow without seeing all" was pressed once and waits for a second press. */
  const [confirmingApproval, setConfirmingApproval] = useState<string | number | undefined>(undefined);
  // Progress is keyed by the question's request, so a new question starts fresh in the same render
  // that shows it. Resetting in an effect instead dropped keys pressed before the effect ran.
  const [questionState, setQuestionState] = useState<{ requestId?: string | undefined; progress: QuestionProgress }>({ progress: freshProgress });
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const sentDecisions = useRef(new Set<string>());
  const leaveArmedAt = useRef(0);

  const approval = session.room.approvals[0]?.view;
  const pendingQuestion = approval ? undefined : session.room.questions[0];
  const questionId = pendingQuestion?.requestId;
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
  const commands = useMemo(() => availableCommands(session), [session.room.localRole, session.room.agentConfig, session.room.participants, session.room.selfId]);
  const matches = draft.text.startsWith("/") && !/\s/.test(draft.text) ? commands.filter((command) => command.name.startsWith(draft.text)) : [];

  // A new approval starts fresh in the render that shows it: an effect ran too late and undid a press made before it.
  const [shownApproval, setShownApproval] = useState(approval?.requestId);
  if (shownApproval !== approval?.requestId) { setShownApproval(approval?.requestId); setApprovalChoice(0); setConfirmingApproval(undefined); }
  useEffect(() => { setSuggestion(0); }, [draft.text]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 2_500);
    return () => clearTimeout(timer);
  }, [notice]);

  const local = (item: Parameters<typeof append>[1]): void => setSession((current) => append(current, item));

  /** Checks how the agent is signed in, asks before sharing a plan, then hosts. */
  const prepareHost = (provider: AgentProvider): void => {
    const name = provider === "claude" ? "Claude" : "Codex";
    setLauncherNotice(undefined);
    setPendingHost({ provider });
    setScreen("checking");
    checkLogin(provider).then(({ login, consented }) => {
      if (login.kind === "signed-out" && provider === "claude") {
        setLauncherNotice("Claude isn't signed in. Run `claude auth login`, or set ANTHROPIC_API_KEY, then try again.");
        setScreen("launcher");
      } else if (login.kind === "plan" && !consented) {
        setPendingHost({ provider, login });
        setConsentChoice(1);
        setScreen("consent");
      } else {
        startSession(provider === "claude" ? "host-claude" : "host-codex", undefined, login);
      }
    }, (error: unknown) => {
      // Codex can run on a custom model provider that its login status does not know about.
      if (provider === "codex") { startSession("host-codex"); return; }
      setLauncherNotice(`Could not check how ${name} is signed in: ${error instanceof Error ? error.message : String(error)}`);
      setScreen("launcher");
    });
  };

  const answerConsent = (accepted: boolean): void => {
    const pending = pendingHost;
    if (!pending?.login) return;
    if (!accepted) { setPendingHost(undefined); setScreen("launcher"); return; }
    const login = pending.login;
    acceptPlan(pending.provider).catch(() => undefined).finally(() => startSession(pending.provider === "claude" ? "host-claude" : "host-codex", undefined, login));
  };

  const startSession = (choice: SessionChoice, roomToken?: string, login?: AgentLogin): void => {
    let args: string[];
    let title: string;
    if (choice === "join") {
      args = ["join", roomToken ?? token, ...(options.name ? ["--name", options.name] : [])];
      title = "Joining a room";
    } else {
      const provider = choice === "host-claude" ? "claude" : "codex";
      args = ["host", "--agent", provider, ...(login?.claudeAuth ? ["--claude-auth", login.claudeAuth] : []), ...(options.name ? ["--name", options.name] : [])];
      title = `Hosting with ${provider === "claude" ? "Claude" : "Codex"}`;
    }
    setPendingHost(undefined);
    setDraft(emptyDraft);
    setScreen("session");
    room.start(args, { ...initialSession({ title, ...(options.cwd ? { cwd: options.cwd } : {}) }), ...(login && login.kind !== "signed-out" && login.kind !== "unknown" ? { billing: login.label } : {}) });
  };

  const leave = (): void => {
    setNotice("Leaving the room…");
    room.leave();
  };

  const runCommand = (text: string): void => {
    const [name = "", ...rest] = text.split(/\s+/);
    const command = commands.find((candidate) => candidate.name === name) ?? (name === "/interrupt" ? commands.find((candidate) => candidate.name === "/stop") : undefined) ?? (name === "/exit" ? commands.find((candidate) => candidate.name === "/quit") : undefined);
    if (!command) { local({ kind: "log", level: "warning", text: `Unknown command ${name}. /help lists what you can use.` }); return; }
    switch (command.name) {
      case "/help": local({ kind: "help", commands }); return;
      case "/participants": local({ kind: "participants", participants: session.room.participants, ...(session.room.selfId ? { selfId: session.room.selfId } : {}) }); return;
      case "/thinking": {
        const thought = latestThinking(session);
        if (thought) local({ ...thought, full: true }); else setNotice("The agent hasn't thought out loud yet.");
        return;
      }
      case "/usage": local({ kind: "usage", usage: session.room.usage, promptLimit: session.room.promptLimit }); return;
      case "/invite": if (session.invite) local({ kind: "invite", ...session.invite }); return;
      case "/quit": leave(); return;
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
      default:
        if (command.args && !command.args.startsWith("[") && !rest.length) { setDraft({ text: `${command.name} `, cursor: command.name.length + 1 }); return; }
        send(text);
    }
  };

  const submit = (): void => {
    const text = draft.text.trim();
    if (!text) return;
    setDraft(emptyDraft);
    setHistoryIndex(undefined);
    setHistory((current) => [...current.filter((entry) => entry !== text), text].slice(-100));
    if (freeformAnswer && pendingQuestion && currentQuestion) { answerQuestion(pendingQuestion, { ...question.answers, [currentQuestion.id]: text }); return; }
    if (text.startsWith("/")) { runCommand(text); return; }
    if (!canPrompt) { setNotice("You're following this room without permission to prompt."); return; }
    send(text);
  };

  const answerQuestion = (pending: PendingQuestion, answers: Record<string, string | string[]>): void => {
    if (Object.keys(answers).length < pending.questions.length) {
      setQuestion({ index: Object.keys(answers).length, selected: 0, picked: [], answers });
      return;
    }
    if (sentDecisions.current.has(`input:${pending.requestId}`)) return;
    sentDecisions.current.add(`input:${pending.requestId}`);
    send(`/answer ${pending.requestId} ${JSON.stringify(answers)}`);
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
    const typed = pasted.replace(/\r\n?/g, "\n");
    setDraft(({ text, cursor }) => ({ text: text.slice(0, cursor) + typed + text.slice(cursor), cursor: cursor + typed.length }));
  });

  const handleLauncherKey = (input: string, key: Key): void => {
    if (key.upArrow) setSelected((current) => (current + choices.length - 1) % choices.length);
    else if (key.downArrow) setSelected((current) => (current + 1) % choices.length);
    else if (input === "q" || key.escape || (key.ctrl && input === "c")) exit();
    else if (/^[1-3]$/.test(input) || key.return) {
      const index = key.return ? selected : Number(input) - 1;
      const choice = choices[index]?.value ?? "host-codex";
      setSelected(index);
      if (choice === "join") { setLauncherNotice(undefined); setScreen("join"); } else prepareHost(choice === "host-claude" ? "claude" : "codex");
    }
  };

  const handleConsentKey = (input: string, key: Key): void => {
    if (key.ctrl && input === "c") { exit(); return; }
    if (key.escape || input === "n" || input === "2") { answerConsent(false); return; }
    if (input === "y" || input === "1") { answerConsent(true); return; }
    if (key.upArrow || key.downArrow) { setConsentChoice((current) => 1 - current); return; }
    if (key.return) answerConsent(consentChoice === 0);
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

    if (key.ctrl && input === "c") {
      if (draft.text) { setDraft(emptyDraft); return; }
      if (Date.now() - leaveArmedAt.current < 2_000) { leave(); return; }
      leaveArmedAt.current = Date.now();
      setNotice("Press Ctrl+C again to leave the room.");
      return;
    }

    if (approval && canApprove) {
      const { partial } = approvalDisplay(approval, Math.max(40, columns));
      const options = approvalOptions(approval, partial);
      const confirming = confirmingApproval === approval.requestId;
      const decide = (index: number): void => {
        const option = options[index];
        const id = `approval:${String(approval.requestId)}`;
        if (!option || sentDecisions.current.has(id)) return;
        // Allowing what the user hasn't fully seen takes a second press. A participant also tells the host, which
        // won't take a truncated accept without it; the host's own stdin is trusted and takes no flag.
        if (option.decision === "accept" && partial && !confirming) { setApprovalChoice(index); setConfirmingApproval(approval.requestId); return; }
        sentDecisions.current.add(id);
        const acknowledge = option.decision === "accept" && approval.truncated && session.room.localRole === "participant" ? " --partial" : "";
        send(`/approve ${String(approval.requestId)} ${option.session ? "accept-session" : option.decision}${acknowledge}`);
      };
      if (confirming && (key.upArrow || key.downArrow)) setConfirmingApproval(undefined);
      if (key.upArrow) setApprovalChoice((current) => (current + options.length - 1) % options.length);
      else if (key.downArrow) setApprovalChoice((current) => (current + 1) % options.length);
      else if (/^[1-9]$/.test(input) && Number(input) <= options.length) decide(Number(input) - 1);
      else if (input === "y") decide(0);
      else if (input === "n" || key.escape) decide(1);
      else if (key.return) decide(approvalChoice);
      return;
    }

    if (pendingQuestion && currentQuestion && canPrompt) {
      const submission = questionSubmit(question, currentQuestion, input, key);
      if (submission && "cancel" in submission) {
        if (!sentDecisions.current.has(`input:${pendingQuestion.requestId}`)) {
          sentDecisions.current.add(`input:${pendingQuestion.requestId}`);
          send(`/answer ${pendingQuestion.requestId} cancel`);
        }
        return;
      }
      if (currentQuestion.options.length) {
        // Navigation goes through a functional updater so keys that arrive before a re-render all apply.
        if (questionNavigation(question, currentQuestion, input, key)) {
          setQuestion((current) => questionNavigation(current, currentQuestion, input, key) ?? current);
          return;
        }
        if (submission) answerQuestion(pendingQuestion, { ...question.answers, [currentQuestion.id]: submission.answer });
        return;
      }
    }

    if (key.escape) {
      if (draft.text) { setDraft(emptyDraft); return; }
      if (working && canPrompt) runCommand("/stop");
      return;
    }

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
      if (key.shift || key.meta) { applyDraftKey("\n", { ...key, return: false }); return; }
      submit();
      return;
    }

    if ((key.upArrow || key.downArrow) && history.length && !draft.text.includes("\n")) {
      const index = key.upArrow
        ? Math.max(0, (historyIndex ?? history.length) - 1)
        : historyIndex === undefined ? undefined : historyIndex + 1 >= history.length ? undefined : historyIndex + 1;
      setHistoryIndex(index);
      const text = index === undefined ? "" : history[index] ?? "";
      setDraft({ text, cursor: text.length });
      return;
    }

    applyDraftKey(input, key);
  };

  useInput((input, key) => {
    if (screen === "launcher") handleLauncherKey(input, key);
    else if (screen === "checking") { if (key.ctrl && input === "c") exit(); }
    else if (screen === "consent") handleConsentKey(input, key);
    else if (screen === "join") handleJoinKey(input, key);
    else handleSessionKey(input, key);
  });

  if (screen === "launcher") return <Launcher selected={selected} cwd={options.cwd} notice={launcherNotice} />;
  if (screen === "checking") return <CheckingLogin provider={pendingHost?.provider ?? "codex"} cwd={options.cwd} />;
  if (screen === "consent" && pendingHost?.login) return <PlanConsent login={pendingHost.login} selected={consentChoice} cwd={options.cwd} />;
  if (screen === "join") return <JoinPrompt token={token} error={joinError} cwd={options.cwd} />;

  const width = Math.max(40, columns);
  const decisionOpen = Boolean((approval && canApprove) || (pendingQuestion && canPrompt && !freeformAnswer));
  const placeholder = freeformAnswer ? "Type your answer…"
    : !session.room.localRole ? "Starting the room…"
    : !canPrompt ? "Following the room (view only)"
    : working ? "Queue another prompt… (/ for commands)"
    : "Ask the shared agent… (/ for commands)";

  return (
    <>
      <Static items={session.transcript}>
        {(item) => <Box key={item.id} paddingX={1} width={width} flexDirection="column"><TranscriptEntry item={item} width={width - 2} /></Box>}
      </Static>
      {!ended ? (
        <Box flexDirection="column" width={width}>
          <Box flexDirection="column" paddingX={1}>
            {session.room.streams.filter((stream) => stream.stream === "message").map((message) => (
              <Box key={message.itemId} marginTop={1}>
                <Gutter symbol="⏺" />
                <Box flexGrow={1}><Text>{renderTerminalMarkdown(message.text)}</Text></Box>
              </Box>
            ))}
            {thinking ? <ThinkingLine thinking={thinking} /> : null}
            <LiveTools tools={session.room.tools} outputs={session.outputs} width={width} />
            {approval ? <ApprovalPrompt approval={approval} selected={approvalChoice} actionable={canApprove} sending={sentDecisions.current.has(`approval:${String(approval.requestId)}`)} confirming={confirmingApproval === approval.requestId} width={width} /> : null}
            {pendingQuestion ? <QuestionPrompt pending={pendingQuestion} progress={question} actionable={canPrompt} /> : null}
            {working && !decisionOpen ? <WorkingLine state={session} canStop={canPrompt} /> : null}
            {working && !decisionOpen && plan ? <Box paddingLeft={2}><Result><PlanList items={plan} width={width - 8} /></Result></Box> : null}
            <QueueTray state={session} width={width - 2} />
          </Box>
          {!decisionOpen ? (
            <Box flexDirection="column" marginTop={1} paddingX={1}>
              <Composer draft={draft} placeholder={placeholder} active={canPrompt || freeformAnswer} />
              {matches.length ? <Suggestions commands={matches} selected={suggestion} /> : null}
            </Box>
          ) : null}
          <StatusLine state={session} notice={notice} width={width} />
        </Box>
      ) : null}
    </>
  );
}

export async function runInteractiveCli(options: InteractiveCliOptions): Promise<void> {
  const instance = render(<InteractiveCli options={options} onExit={(code) => { if (code !== 0) process.exitCode = code; }} />, {
    exitOnCtrlC: false,
    maxFps: 20,
  });
  await instance.waitUntilExit();
}

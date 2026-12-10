import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, render, useAnimation, useApp, useInput, usePaste, useWindowSize, type Key } from "ink";
import stripAnsi from "strip-ansi";
import { canCompactAgent, describeUsage, formatCost, promptCount, formatTokens, reasoningHeadline, roomAlert, usageTotals, type AgentPlanItem, type AgentProvider, type AgentQuestion, type RoomAlert, type RoomParticipant } from "@multicode/protocol";
import { agentExecutable } from "./agent.js";
import { type AgentLogin, detectAgentLogin, hasPlanConsent, planConsentText, rememberPlanConsent } from "./agent-login.js";
import { renderTerminalMarkdown } from "./markdown.js";
import { sanitizeTerminalText } from "./terminal-text.js";
import {
  append,
  applyLogLine,
  applyUiEvent,
  availableCommands,
  can,
  initialSession,
  latestThinking,
  ownUsage,
  roleName,
  type PendingApproval,
  type PendingQuestion,
  type SessionState,
  type SlashCommand,
  type TranscriptItem,
} from "./session-model.js";
import { encodeUiInput, uiEventsFdEnv, type UiEvent } from "./ui-events.js";

type Screen = "launcher" | "join" | "checking" | "consent" | "session";

export type SessionChoice = "host-codex" | "host-claude" | "join";

export interface InteractiveCliOptions {
  entryPath: string;
  cwd?: string;
  name?: string;
}

export interface SessionProcess {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  /** Structured room events (see ui-events.ts); absent when the child cannot provide them. */
  events?: Readable | null;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

type SpawnSession = (args: string[]) => SessionProcess;

/** How the host's agent is signed in, and whether they already agreed to share a plan. */
export type CheckLogin = (provider: AgentProvider) => Promise<{ login: AgentLogin; consented: boolean }>;
export type AcceptPlan = (provider: AgentProvider) => Promise<void>;

const defaultCheckLogin: CheckLogin = async (provider) => ({
  login: await detectAgentLogin(provider, agentExecutable(provider)),
  consented: await hasPlanConsent(provider),
});
const defaultAcceptPlan: AcceptPlan = (provider) => rememberPlanConsent(provider);

/**
 * Rings the terminal bell, or posts a desktop notification in terminals that
 * support OSC 9 (iTerm2, WezTerm, Ghostty). MULTICODE_NOTIFY=off silences it.
 */
export function terminalAlert(alert: RoomAlert, output: NodeJS.WriteStream = process.stdout, environment: NodeJS.ProcessEnv = process.env): void {
  if (/^(0|off|false|no)$/i.test(environment.MULTICODE_NOTIFY?.trim() ?? "") || !output.isTTY) return;
  const osc9 = /^(iTerm\.app|WezTerm|ghostty)$/i.test(environment.TERM_PROGRAM ?? "");
  const text = `MultiCode: ${alert.text}`.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200);
  output.write(osc9 ? `\u001B]9;${text}\u0007` : "\u0007");
}

const choices: Array<{ value: SessionChoice; title: string; description: string }> = [
  { value: "host-codex", title: "Host with Codex", description: "Share a Codex session from this repository" },
  { value: "host-claude", title: "Host with Claude", description: "Share a Claude session from this repository" },
  { value: "join", title: "Join a room", description: "Connect with a teammate's room token" },
];

const personColors = ["cyan", "magenta", "yellow", "green", "blue", "redBright"] as const;
const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function sanitizeTerminalOutput(value: string): string {
  return sanitizeTerminalText(stripAnsi(value));
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** The cursor position one character to the left, keeping surrogate pairs (emoji) whole. */
export function previousCursor(text: string, cursor: number): number {
  if (cursor <= 0) return 0;
  return cursor >= 2 && isLowSurrogate(text.charCodeAt(cursor - 1)) && isHighSurrogate(text.charCodeAt(cursor - 2)) ? cursor - 2 : cursor - 1;
}

/** The cursor position one character to the right, keeping surrogate pairs (emoji) whole. */
export function nextCursor(text: string, cursor: number): number {
  if (cursor >= text.length) return text.length;
  return isHighSurrogate(text.charCodeAt(cursor)) && isLowSurrogate(text.charCodeAt(cursor + 1)) ? cursor + 2 : cursor + 1;
}

export function maskRoomToken(value: string): string {
  const [code, secret] = value.split(".", 2);
  if (!secret) return value ? "•".repeat(Math.min(value.length, 48)) : "";
  return `${code}.${"•".repeat(Math.min(secret.length, 24))}`;
}

export function colorFor(name: string): (typeof personColors)[number] {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return personColors[hash % personColors.length] as (typeof personColors)[number];
}

export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${(ms / 1_000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(1, max - 1))}…` : value;
}

/** The first or last few lines of tool output, with a count of what was left out. */
export function outputPreview(output: string, fromEnd: boolean, limit = 3): { lines: string[]; hidden: number } {
  const lines = sanitizeTerminalOutput(output).replace(/\s+$/, "").split("\n").filter((line, index, all) => line.trim() || (index > 0 && index < all.length - 1));
  if (!lines.length || (lines.length === 1 && !lines[0]?.trim())) return { lines: [], hidden: 0 };
  const shown = fromEnd ? lines.slice(-limit) : lines.slice(0, limit);
  return { lines: shown, hidden: lines.length - shown.length };
}

function defaultSpawn(options: InteractiveCliOptions): SpawnSession {
  return (args) => {
    const child = spawn(process.execPath, [options.entryPath, ...args], {
      cwd: options.cwd ?? process.cwd(),
      env: { ...childEnvironment(process.env), NO_COLOR: "1", MULTICODE_TUI_CHILD: "1", [uiEventsFdEnv]: "3" },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    return Object.assign(child, { events: child.stdio[3] as Readable | null }) as unknown as SessionProcess;
  };
}

/** The room process prints plain text; FORCE_COLOR would override NO_COLOR and make Node warn. */
function childEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { FORCE_COLOR: _force, ...rest } = source;
  return rest;
}

/** Splits one stream into lines; use one reader per stream so partial lines never mix. */
export function lineReader(onLines: (lines: string[]) => void): (chunk: unknown) => void {
  // A multi-byte character can be split across two reads; the decoder holds the first half.
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  return (chunk) => {
    buffered += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    if (lines.length) onLines(lines);
  };
}

/* ── Launcher ─────────────────────────────────────────────────────────── */

function Welcome({ cwd }: { cwd?: string | undefined }): React.JSX.Element {
  return (
    <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column" marginBottom={1}>
      <Text><Text color="cyan">✻</Text> <Text bold>MultiCode</Text></Text>
      <Text dimColor>  One coding agent, your whole team.</Text>
      {cwd ? <Text dimColor>  cwd: {cwd}</Text> : null}
    </Box>
  );
}

function Launcher({ selected, cwd, notice }: { selected: number; cwd?: string | undefined; notice?: string | undefined }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Welcome cwd={cwd} />
      <Text bold> What would you like to do?</Text>
      <Box flexDirection="column" marginTop={1}>
        {choices.map((choice, index) => {
          const active = selected === index;
          return (
            <Text key={choice.value}>
              <Text color="cyan">{active ? " ❯ " : "   "}</Text>
              <Text {...(active ? { color: "cyan" as const } : {})} bold={active}>{index + 1}. {choice.title}</Text>
              <Text dimColor>   {choice.description}</Text>
            </Text>
          );
        })}
      </Box>
      {notice ? <Box marginTop={1}><Text color="red"> {notice}</Text></Box> : null}
      <Box marginTop={1}><Text dimColor> ↑↓ to select · enter to confirm · esc to quit</Text></Box>
    </Box>
  );
}

function CheckingLogin({ provider, cwd }: { provider: AgentProvider; cwd?: string | undefined }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Welcome cwd={cwd} />
      <Text> <Spinner /> Checking how {provider === "claude" ? "Claude" : "Codex"} is signed in…</Text>
    </Box>
  );
}

const consentOptions = ["Yes, host with my plan", "No, go back"];

function PlanConsent({ login, selected, cwd }: { login: AgentLogin; selected: number; cwd?: string | undefined }): React.JSX.Element {
  const text = planConsentText(login);
  return (
    <Box flexDirection="column">
      <Welcome cwd={cwd} />
      <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column">
        <Text bold color="yellow">{text.title}</Text>
        <Text>{text.detail}</Text>
        <Box flexDirection="column" marginTop={1}>
          {consentOptions.map((label, index) => (
            <Text key={label} {...(index === selected ? { color: "cyan" as const } : {})} bold={index === selected}>{index === selected ? "❯ " : "  "}{index + 1}. {label}</Text>
          ))}
        </Box>
        <Text dimColor>MultiCode remembers your answer for {login.provider === "claude" ? "Claude" : "Codex"}. ↑↓ or 1–2 to choose · enter to confirm · esc to go back</Text>
      </Box>
    </Box>
  );
}

function JoinPrompt({ token, cwd }: { token: string; cwd?: string | undefined }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Welcome cwd={cwd} />
      <Text bold> Join a room</Text>
      <Text dimColor> Paste the room token your host shared. The secret stays on this machine.</Text>
      <Box borderStyle="round" borderColor="gray" paddingX={1} marginTop={1}>
        <Text color="cyan">› </Text>
        {token ? <Text>{maskRoomToken(token)}</Text> : <Text dimColor>Paste room token…</Text>}
      </Box>
      <Text dimColor> enter to join · esc to go back</Text>
    </Box>
  );
}

/* ── Transcript ───────────────────────────────────────────────────────── */

function Gutter({ symbol, color, dim }: { symbol: string; color?: string; dim?: boolean }): React.JSX.Element {
  return <Box width={2} flexShrink={0}><Text {...(color ? { color } : {})} dimColor={Boolean(dim)}>{symbol}</Text></Box>;
}

function Result({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <Box>
      <Box width={5} flexShrink={0}><Text dimColor>  ⎿  </Text></Box>
      <Box flexDirection="column" flexGrow={1}>{children}</Box>
    </Box>
  );
}

function ToolHeader({ name, detail, width, color, symbol }: { name: string; detail: string; width: number; color: string; symbol: string }): React.JSX.Element {
  return (
    <Box>
      <Gutter symbol={symbol} color={color} />
      <Text><Text bold>{name}</Text>{detail ? <Text>({truncate(detail, Math.max(20, width - name.length - 6))})</Text> : null}</Text>
    </Box>
  );
}

export function TranscriptEntry({ item, width }: { item: TranscriptItem; width: number }): React.JSX.Element {
  switch (item.kind) {
    case "banner":
      return (
        <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column">
          <Text><Text color="cyan">✻</Text> <Text bold>MultiCode</Text> <Text dimColor>· {item.title}</Text></Text>
          <Text dimColor>  /help for commands{item.cwd ? ` · cwd: ${item.cwd}` : ""}</Text>
        </Box>
      );
    case "log": {
      const color = item.level === "success" ? "green" : item.level === "warning" ? "yellow" : item.level === "error" ? "red" : undefined;
      const symbol = item.level === "success" ? "✓" : item.level === "warning" ? "!" : item.level === "error" ? "✗" : "·";
      return (
        <Box>
          <Gutter symbol={symbol} {...(color ? { color } : {})} dim={item.level === "info"} />
          <Text {...(item.level === "error" ? { color: "red" } : {})} dimColor={item.level === "info" || item.level === "success"}>{item.text}</Text>
        </Box>
      );
    }
    case "invite":
      return (
        <Box borderStyle="round" borderColor="green" paddingX={1} flexDirection="column" marginTop={1}>
          <Text bold>Invite teammates</Text>
          <Text color="cyan">{item.command}</Text>
          <Text dimColor>Or in VS Code, run "MultiCode: Join Room" and paste the token. Share it privately.</Text>
          {item.localOnly ? <Text color="yellow">Only this machine can reach this room. Host without --local to invite people elsewhere.</Text> : null}
        </Box>
      );
    case "prompt": {
      const color = colorFor(item.author);
      return (
        <Box marginTop={1}>
          <Gutter symbol="›" color={color} />
          <Box flexDirection="column" flexGrow={1}>
            <Text><Text color={color} bold>{item.self ? "You" : item.author}</Text>{item.steered ? <Text dimColor> · added to the running turn</Text> : null}</Text>
            <Text>{item.text}</Text>
          </Box>
        </Box>
      );
    }
    case "message":
      return (
        <Box marginTop={1}>
          <Gutter symbol="⏺" />
          <Box flexGrow={1}><Text>{renderTerminalMarkdown(item.text)}</Text></Box>
        </Box>
      );
    case "thinking": {
      // Folded to one line, as in Claude Code; /thinking prints the whole thought.
      const heading = `${item.full ? "Thinking" : "Thought"}${item.durationMs !== undefined ? ` for ${formatDuration(item.durationMs)}` : ""}${item.headline ? ` · ${item.headline}` : ""}`;
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol="✻" dim /><Text dimColor italic wrap="truncate-end">{heading}</Text></Box>
          {item.full ? <Box paddingLeft={2}><Text dimColor>{renderTerminalMarkdown(item.text)}</Text></Box> : null}
        </Box>
      );
    }
    case "tool": {
      const color = item.status === "completed" ? "green" : item.status === "failed" ? "red" : "yellow";
      const { lines, hidden } = outputPreview(item.output, item.status === "failed");
      const timing = item.durationMs !== undefined && item.durationMs >= 1_000 ? ` · ${formatDuration(item.durationMs)}` : "";
      return (
        <Box marginTop={1} flexDirection="column">
          <ToolHeader name={item.name} detail={item.detail} width={width} color={color} symbol="⏺" />
          <Result>
            {lines.length
              ? lines.map((line, index) => <Text key={index} dimColor={item.status !== "failed"} {...(item.status === "failed" ? { color: "red" } : {})}>{truncate(line, width - 6)}</Text>)
              : <Text dimColor>{item.status === "completed" ? "Done" : item.status === "failed" ? "Failed" : "Interrupted"}{timing}</Text>}
            {hidden ? <Text dimColor>… +{hidden} line{hidden === 1 ? "" : "s"}{timing}</Text> : null}
          </Result>
        </Box>
      );
    }
    case "decision": {
      const good = item.outcome === "approved" || item.outcome === "answered";
      const label = { approved: "Allowed", denied: "Denied", stopped: "Denied and stopped", answered: "Answered", skipped: "Skipped" }[item.outcome];
      return (
        <Box marginTop={1}>
          <Gutter symbol={good ? "✓" : "✗"} color={good ? "green" : "yellow"} />
          <Text><Text bold>{label}</Text> <Text dimColor>{truncate(item.text, width - label.length - 4)}</Text></Text>
        </Box>
      );
    }
    case "diff":
      return (
        <Box marginTop={1} flexDirection="column">
          <Box>
            <Gutter symbol="⏺" color="cyan" />
            <Text><Text bold>Changed {item.files.length} file{item.files.length === 1 ? "" : "s"}</Text> <Text color="green">+{item.additions}</Text> <Text color="red">−{item.deletions}</Text></Text>
          </Box>
          <Result>
            {item.files.slice(0, 8).map((file) => (
              <Text key={file.path}>{truncate(file.path, width - 20)} {file.binary ? <Text dimColor>binary</Text> : <><Text color="green">+{file.additions}</Text> <Text color="red">−{file.deletions}</Text></>}</Text>
            ))}
            {item.files.length > 8 ? <Text dimColor>… {item.files.length - 8} more</Text> : null}
          </Result>
        </Box>
      );
    case "plan":
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol="☰" color="cyan" /><Text bold>Tasks</Text><Text dimColor> · {item.items.filter((entry) => entry.status === "completed").length}/{item.items.length} done</Text></Box>
          <Result><PlanList items={item.items} width={width - 6} /></Result>
        </Box>
      );
    case "turn":
      return (
        <Box marginTop={1}>
          <Text dimColor>{item.status ? `✻ Turn ${item.status}` : "✻ Done"}{item.durationMs !== undefined ? ` in ${formatDuration(item.durationMs)}` : ""}</Text>
        </Box>
      );
    case "event":
      return (
        <Box>
          <Gutter symbol={item.tone === "warning" ? "■" : "·"} {...(item.tone === "warning" ? { color: "yellow" } : item.tone === "error" ? { color: "red" } : {})} dim={item.tone === "muted"} />
          <Text dimColor={item.tone === "muted"} {...(item.tone === "warning" ? { color: "yellow" } : {})}>{item.text}</Text>
        </Box>
      );
    case "participants":
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol="⏺" color="cyan" /><Text bold>{item.participants.length} in the room</Text></Box>
          <Result>{item.participants.map((participant) => <ParticipantLine key={participant.id} participant={participant} self={participant.id === item.selfId} />)}</Result>
        </Box>
      );
    case "usage": {
      if (!item.usage.length) return <Box marginTop={1}><Gutter symbol="⏺" color="cyan" /><Text>No prompts have run yet.</Text></Box>;
      const width = Math.max(...item.usage.map((entry) => entry.name.length));
      const totals = usageTotals(item.usage);
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol="⏺" color="cyan" /><Text bold>Usage in this room</Text></Box>
          <Result>
            {item.usage.map((entry) => <Text key={entry.name}><Text color={colorFor(entry.name)}>{entry.name.padEnd(width)}</Text>  <Text dimColor>{describeUsage(entry, item.promptLimit)}</Text></Text>)}
            <Text><Text bold>{"Total".padEnd(width)}</Text>  <Text dimColor>{describeUsage(totals)}</Text></Text>
            {item.promptLimit ? <Text dimColor>Limit: {promptCount(item.promptLimit)} per participant · the host and reviewers are exempt</Text> : null}
            {totals.costUsd !== undefined ? <Text dimColor>Cost is the agent's estimate; on a plan it is the API-equivalent price.</Text> : null}
          </Result>
        </Box>
      );
    }
    case "help":
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol="⏺" color="cyan" /><Text bold>Commands</Text></Box>
          <Result>
            {item.commands.map((command) => <Text key={command.name}><Text color="cyan">{command.name}</Text>{command.args ? <Text dimColor> {command.args}</Text> : null} <Text dimColor>— {command.description}</Text></Text>)}
            <Text dimColor>esc stops the agent · ctrl+c twice leaves · ↑ recalls earlier prompts</Text>
          </Result>
        </Box>
      );
  }
}

function ParticipantLine({ participant, self }: { participant: RoomParticipant; self: boolean }): React.JSX.Element {
  return <Text><Text color={colorFor(participant.name)} bold>{participant.name}</Text>{self ? <Text dimColor> (you)</Text> : null} <Text dimColor>{roleName(participant)}</Text></Text>;
}

/* ── Live area ────────────────────────────────────────────────────────── */

function Spinner({ color = "cyan" }: { color?: string }): React.JSX.Element {
  const { frame } = useAnimation({ interval: 90 });
  return <Text color={color}>{spinnerFrames[frame % spinnerFrames.length]}</Text>;
}

/** "✻ Planning the fix… (8s)": what the agent is thinking about, as Codex shows it. */
function ThinkingLine({ thinking }: { thinking: NonNullable<SessionState["thinking"]> }): React.JSX.Element {
  const { time } = useAnimation({ interval: 1_000 });
  void time;
  const headline = reasoningHeadline(thinking.text, true);
  const elapsed = Date.now() - thinking.startedAt;
  return (
    <Box marginTop={1}>
      <Gutter symbol="✻" dim />
      <Text dimColor italic wrap="truncate-end">{headline ? `${headline}…` : "Thinking…"} ({elapsed < 1_000 ? "0s" : formatDuration(elapsed)})</Text>
    </Box>
  );
}

/** Claude Code's todo list: ☒ done (struck through), ◼ in progress, ☐ to do. */
function PlanList({ items, width }: { items: AgentPlanItem[]; width: number }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      {items.map((item, index) => (
        <Text key={index} wrap="truncate-end">
          {item.status === "completed"
            ? <Text color="green">☒ <Text dimColor strikethrough>{truncate(item.text, width)}</Text></Text>
            : item.status === "in_progress"
              ? <Text color="cyan" bold>◼ {truncate(item.text, width)}</Text>
              : <Text>☐ {truncate(item.text, width)}</Text>}
        </Text>
      ))}
    </Box>
  );
}

function WorkingLine({ state, canStop }: { state: SessionState; canStop: boolean }): React.JSX.Element {
  const { time } = useAnimation({ interval: 1_000 });
  void time;
  const elapsed = state.turnStartedAt ? formatDuration(Date.now() - state.turnStartedAt) : undefined;
  const author = state.activePrompt ? (state.activePrompt.participantId === state.selfId ? "your" : `${state.activePrompt.participantName}'s`) : undefined;
  const agent = state.agent?.displayName ?? "Agent";
  return (
    <Box marginTop={1}>
      <Box width={2}><Spinner /></Box>
      <Text color="cyan">{agent} is working{author ? ` on ${author} prompt` : ""}…</Text>
      <Text dimColor> ({[elapsed, canStop ? "esc to stop" : undefined].filter(Boolean).join(" · ")})</Text>
    </Box>
  );
}

function approvalOptions(approval: PendingApproval): Array<{ label: string; decision: "accept" | "decline" | "cancel" }> {
  return [
    { label: approval.isPlan ? "Approve the plan" : "Allow", decision: "accept" },
    { label: approval.isPlan ? "Keep planning" : "Deny", decision: "decline" },
    { label: "Deny and stop the turn", decision: "cancel" },
  ];
}

function ApprovalPrompt({ approval, selected, actionable, sending, width }: { approval: PendingApproval; selected: number; actionable: boolean; sending: boolean; width: number }): React.JSX.Element {
  const plan = approval.plan ? outputPreview(approval.plan, false, 12) : undefined;
  return (
    <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" marginTop={1}>
      <Text bold color="yellow">{approval.title}</Text>
      {approval.command ? <Text color="cyan">  {truncate(approval.command, width * 3)}</Text> : null}
      {approval.summary ? <Text>  {approval.summary}</Text> : null}
      {approval.cwd ? <Text dimColor>  in {approval.cwd}</Text> : null}
      {approval.reason ? <Text dimColor>  {approval.reason}</Text> : null}
      {plan ? <Box flexDirection="column" marginTop={1}><Text>{renderTerminalMarkdown(plan.lines.join("\n"))}</Text>{plan.hidden ? <Text dimColor>… {plan.hidden} more lines</Text> : null}</Box> : null}
      <Box flexDirection="column" marginTop={1}>
        {actionable
          ? approvalOptions(approval).map((option, index) => (
            <Text key={option.decision} {...(index === selected ? { color: "cyan" as const } : {})} bold={index === selected}>{index === selected ? "❯ " : "  "}{index + 1}. {option.label}</Text>
          ))
          : <Text dimColor>Waiting for the host or a reviewer to decide.</Text>}
      </Box>
      {actionable ? <Text dimColor>{sending ? "Sending…" : "↑↓ or 1–3 to choose · enter to confirm · esc to deny"}</Text> : null}
    </Box>
  );
}

export interface QuestionProgress { index: number; selected: number; picked: number[]; answers: Record<string, string | string[]> }

function QuestionPrompt({ pending, progress, actionable }: { pending: PendingQuestion; progress: QuestionProgress; actionable: boolean }): React.JSX.Element {
  const question = pending.questions[progress.index] as AgentQuestion;
  const total = pending.questions.length;
  return (
    <Box borderStyle="round" borderColor="magenta" paddingX={1} flexDirection="column" marginTop={1}>
      <Text bold color="magenta">{question.header || "Question"}{total > 1 ? <Text dimColor> ({progress.index + 1} of {total})</Text> : null}</Text>
      <Text>{question.question}</Text>
      <Box flexDirection="column" marginTop={1}>
        {!actionable ? <Text dimColor>Waiting for a teammate who can prompt to answer.</Text>
          : question.options.length ? question.options.map((option, index) => {
            const active = index === progress.selected;
            const mark = question.multiSelect ? (progress.picked.includes(index) ? "◉ " : "○ ") : "";
            return (
              <Box key={option.label} flexDirection="column">
                <Text {...(active ? { color: "cyan" as const } : {})} bold={active}>{active ? "❯ " : "  "}{mark}{index + 1}. {option.label}</Text>
                {option.description ? <Text dimColor>      {option.description}</Text> : null}
              </Box>
            );
          }) : <Text dimColor>Type your answer below and press enter.</Text>}
      </Box>
      {actionable ? <Text dimColor>{question.options.length ? `↑↓ to choose${question.multiSelect ? " · space to pick" : ""} · enter to confirm · ` : ""}esc to skip</Text> : null}
    </Box>
  );
}

function QueueTray({ state, width }: { state: SessionState; width: number }): React.JSX.Element | null {
  if (!state.queue.length) return null;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text dimColor>Up next</Text>
      {state.queue.slice(0, 3).map((prompt, index) => (
        <Text key={prompt.promptId} wrap="truncate-end">
          <Text dimColor>  {index + 1}. </Text>
          <Text color={colorFor(prompt.participantName)}>{prompt.participantId === state.selfId ? "You" : prompt.participantName}</Text>
          <Text dimColor>  {truncate(prompt.text.replace(/\s+/g, " "), width - prompt.participantName.length - 10)}</Text>
        </Text>
      ))}
      {state.queue.length > 3 ? <Text dimColor>  … {state.queue.length - 3} more</Text> : null}
    </Box>
  );
}

interface Draft { text: string; cursor: number }

function Composer({ draft, placeholder, active }: { draft: Draft; placeholder: string; active: boolean }): React.JSX.Element {
  const before = draft.text.slice(0, draft.cursor);
  const end = nextCursor(draft.text, draft.cursor);
  const at = draft.text.slice(draft.cursor, end);
  const after = draft.text.slice(end);
  return (
    <Box borderStyle="round" borderColor={active ? "gray" : "blackBright"} paddingX={1}>
      <Text color="cyan">› </Text>
      {draft.text
        ? <Text>{before}<Text inverse>{at === "\n" || !at ? " " : at}</Text>{at === "\n" ? "\n" : ""}{after}</Text>
        : <Text>{active ? <Text inverse> </Text> : null}<Text dimColor>{placeholder}</Text></Text>}
    </Box>
  );
}

function Suggestions({ commands, selected }: { commands: SlashCommand[]; selected: number }): React.JSX.Element {
  const width = Math.max(...commands.map((command) => command.name.length)) + 2;
  return (
    <Box flexDirection="column" paddingX={2}>
      {commands.map((command, index) => (
        <Text key={command.name}>
          <Text {...(index === selected ? { color: "cyan" as const } : {})} bold={index === selected}>{command.name.padEnd(width)}</Text>
          <Text dimColor>{command.description}</Text>
        </Text>
      ))}
    </Box>
  );
}

function StatusLine({ state, notice, width }: { state: SessionState; notice?: string | undefined; width: number }): React.JSX.Element {
  const connection = { starting: ["yellow", "starting"], connected: ["green", "connected"], reconnecting: ["yellow", "reconnecting"], ended: ["gray", "ended"] }[state.connection] as [string, string];
  const agent = state.agent ? [state.agent.displayName, state.billing, state.agent.model, state.agent.effort ? `${state.agent.effort} effort` : undefined, state.agent.permissionMode ? `${state.agent.permissionMode} mode` : undefined].filter(Boolean).join(" · ") : "";
  const people = state.participants.length ? `${state.participants.length} in room` : "";
  const mine = ownUsage(state);
  const totals = usageTotals(state.usage);
  // The host sees what the room has cost; a limited participant sees how many prompts they have left.
  const spend = state.role === "host"
    ? (totals.costUsd !== undefined ? formatCost(totals.costUsd) : totals.tokens ? `${formatTokens(totals.tokens)} tokens` : "")
    : state.promptLimit ? `${mine?.prompts ?? 0}/${state.promptLimit} prompts` : "";
  const right = [spend, people, state.roomCode].filter(Boolean).join(" · ");
  // As in Claude Code: say nothing until the context is getting full.
  const contextLeft = state.context ? Math.max(0, 100 - Math.round((state.context.usedTokens / state.context.windowTokens) * 100)) : undefined;
  return (
    <Box flexDirection="column" paddingX={1}>
      <Box justifyContent="space-between" width={width - 2}>
        <Text wrap="truncate-end"><Text color={connection[0]}>●</Text> <Text dimColor>{connection[1]}{agent ? ` · ${agent}` : ""}</Text></Text>
        <Text dimColor>{right}</Text>
      </Box>
      {contextLeft !== undefined && contextLeft <= 40 ? <Text {...(contextLeft <= 15 ? { color: "yellow" } : { dimColor: true })}>Context left until auto-compact: {contextLeft}%{canCompactAgent(state.agent) ? " · /compact to free space" : ""}</Text> : null}
      {notice ? <Text color="yellow">{notice}</Text> : null}
    </Box>
  );
}

/* ── Session ──────────────────────────────────────────────────────────── */

const emptyDraft: Draft = { text: "", cursor: 0 };
const freshProgress: QuestionProgress = { index: 0, selected: 0, picked: [], answers: {} };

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
  const [token, setToken] = useState("");
  const [pendingHost, setPendingHost] = useState<{ provider: AgentProvider; login?: AgentLogin } | undefined>(undefined);
  const [consentChoice, setConsentChoice] = useState(1);
  const [launcherNotice, setLauncherNotice] = useState<string | undefined>(undefined);
  const [session, setSession] = useState<SessionState>(() => initialSession());
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | undefined>(undefined);
  const [suggestion, setSuggestion] = useState(0);
  const [approvalChoice, setApprovalChoice] = useState(0);
  const [question, setQuestion] = useState<QuestionProgress>(freshProgress);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const sentDecisions = useRef(new Set<string>());
  const leaveArmedAt = useRef(0);
  const child = useRef<SessionProcess | undefined>(undefined);

  const approval = session.approvals[0];
  const pendingQuestion = approval ? undefined : session.questions[0];
  const canApprove = can(session, "reviewer");
  const canPrompt = can(session, "prompter");
  const working = Boolean(session.activePrompt || session.tools.length || session.streaming.length || session.thinking);
  const ended = session.connection === "ended";
  const currentQuestion = pendingQuestion?.questions[question.index];
  const freeformAnswer = Boolean(canPrompt && currentQuestion && !currentQuestion.options.length);
  const commands = useMemo(() => availableCommands(session), [session.role, session.agent]);
  const matches = draft.text.startsWith("/") && !/\s/.test(draft.text) ? commands.filter((command) => command.name.startsWith(draft.text)) : [];

  useEffect(() => { setApprovalChoice(0); }, [approval?.requestId]);
  useEffect(() => { setQuestion(freshProgress); }, [pendingQuestion?.requestId]);
  useEffect(() => { setSuggestion(0); }, [draft.text]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 2_500);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => () => {
    if (child.current?.exitCode === null && child.current.signalCode === null) child.current.kill("SIGTERM");
  }, []);

  const send = (text: string): void => { child.current?.stdin.write(encodeUiInput(text)); };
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
    setSession({ ...initialSession({ title, ...(options.cwd ? { cwd: options.cwd } : {}) }), ...(login && login.kind !== "signed-out" && login.kind !== "unknown" ? { billing: login.label } : {}) });
    setDraft(emptyDraft);
    setScreen("session");
    const running = spawnSession(args);
    child.current = running;
    const logs = (lines: string[]): void => setSession((current) => lines.reduce((state, line) => applyLogLine(state, sanitizeTerminalOutput(line)), current));
    running.stdout.on("data", lineReader(logs));
    running.stderr.on("data", lineReader(logs));
    running.events?.on("data", lineReader((lines) => setSession((current) => lines.reduce((state, line) => {
      let event: UiEvent;
      try { event = JSON.parse(line) as UiEvent; } catch { return state; }
      if (event.kind === "room") {
        const alert = roomAlert(event.message, {
          selfId: state.selfId,
          selfName: state.participants.find((participant) => participant.id === state.selfId)?.name,
          canReview: can(state, "reviewer"),
          activePrompt: state.activePrompt,
          activeStartedAt: state.turnStartedAt,
        });
        if (alert) queueMicrotask(() => onAlert(alert));
      }
      return applyUiEvent(state, event);
    }, current))));
    const finish = (code: number, text: string): void => {
      setSession((current) => ({ ...append(current, { kind: "log", level: code === 0 ? "info" : "error", text }), connection: "ended", activePrompt: null, tools: [], streaming: [], approvals: [], questions: [] }));
      child.current = undefined;
      onExit?.(code);
      setTimeout(() => exit(), 50);
    };
    running.once("error", (error) => finish(1, error.message));
    running.once("exit", (code, signal) => finish(code ?? (signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1), `Session ended${code && code !== 0 ? ` (exit ${code})` : ""}`));
  };

  const leave = (): void => {
    setNotice("Leaving the room…");
    if (child.current) child.current.kill("SIGINT"); else exit();
  };

  const runCommand = (text: string): void => {
    const [name = "", ...rest] = text.split(/\s+/);
    const command = commands.find((candidate) => candidate.name === name) ?? (name === "/interrupt" ? commands.find((candidate) => candidate.name === "/stop") : undefined) ?? (name === "/exit" ? commands.find((candidate) => candidate.name === "/quit") : undefined);
    if (!command) { local({ kind: "log", level: "warning", text: `Unknown command ${name}. /help lists what you can use.` }); return; }
    switch (command.name) {
      case "/help": local({ kind: "help", commands }); return;
      case "/participants": local({ kind: "participants", participants: session.participants, ...(session.selfId ? { selfId: session.selfId } : {}) }); return;
      case "/thinking": {
        const thought = latestThinking(session);
        if (thought) local({ ...thought, full: true }); else setNotice("The agent hasn't thought out loud yet.");
        return;
      }
      case "/usage": local({ kind: "usage", usage: session.usage, promptLimit: session.promptLimit }); return;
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

  const editDraft = (input: string, key: Key): boolean => {
    const { text, cursor } = draft;
    if (key.leftArrow) { setDraft({ text, cursor: previousCursor(text, cursor) }); return true; }
    if (key.rightArrow) { setDraft({ text, cursor: nextCursor(text, cursor) }); return true; }
    if (key.home || (key.ctrl && input === "a")) { setDraft({ text, cursor: 0 }); return true; }
    if (key.end || (key.ctrl && input === "e")) { setDraft({ text, cursor: text.length }); return true; }
    if (key.ctrl && input === "u") { setDraft({ text: text.slice(cursor), cursor: 0 }); return true; }
    if (key.ctrl && input === "w") {
      const start = text.slice(0, cursor).replace(/\S+\s*$/, "").length;
      setDraft({ text: text.slice(0, start) + text.slice(cursor), cursor: start });
      return true;
    }
    if (key.backspace || key.delete) {
      const start = previousCursor(text, cursor);
      if (cursor > 0) setDraft({ text: text.slice(0, start) + text.slice(cursor), cursor: start });
      return true;
    }
    if (input && !key.ctrl && !key.meta) {
      const typed = input.replace(/\r\n?/g, "\n");
      setDraft({ text: text.slice(0, cursor) + typed + text.slice(cursor), cursor: cursor + typed.length });
      return true;
    }
    return false;
  };

  usePaste((pasted) => {
    if (screen === "join") { setToken((current) => `${current}${pasted.replace(/\s+/g, "")}`); return; }
    if (screen !== "session" || ended) return;
    const typed = pasted.replace(/\r\n?/g, "\n");
    setDraft(({ text, cursor }) => ({ text: text.slice(0, cursor) + typed + text.slice(cursor), cursor: cursor + typed.length }));
  });

  useInput((input, key) => {
    if (screen === "launcher") {
      if (key.upArrow) setSelected((current) => (current + choices.length - 1) % choices.length);
      else if (key.downArrow) setSelected((current) => (current + 1) % choices.length);
      else if (input === "q" || key.escape || (key.ctrl && input === "c")) exit();
      else if (/^[1-3]$/.test(input) || key.return) {
        const index = key.return ? selected : Number(input) - 1;
        const choice = choices[index]?.value ?? "host-codex";
        setSelected(index);
        if (choice === "join") { setLauncherNotice(undefined); setScreen("join"); } else prepareHost(choice === "host-claude" ? "claude" : "codex");
      }
      return;
    }

    if (screen === "checking") {
      if (key.ctrl && input === "c") exit();
      return;
    }

    if (screen === "consent") {
      if (key.ctrl && input === "c") { exit(); return; }
      if (key.escape || input === "n" || input === "2") { answerConsent(false); return; }
      if (input === "y" || input === "1") { answerConsent(true); return; }
      if (key.upArrow || key.downArrow) { setConsentChoice((current) => 1 - current); return; }
      if (key.return) answerConsent(consentChoice === 0);
      return;
    }

    if (screen === "join") {
      if (key.escape) { setToken(""); setScreen("launcher"); return; }
      if (key.ctrl && input === "c") { exit(); return; }
      if (key.return) { if (token.trim()) startSession("join", token.trim()); return; }
      if (key.backspace || key.delete) setToken((current) => current.slice(0, -1));
      else if (input && !key.ctrl && !key.meta) setToken((current) => `${current}${input}`.replace(/\s+/g, ""));
      return;
    }

    if (ended) return;

    if (key.ctrl && input === "c") {
      if (draft.text) { setDraft(emptyDraft); return; }
      if (Date.now() - leaveArmedAt.current < 2_000) { leave(); return; }
      leaveArmedAt.current = Date.now();
      setNotice("Press Ctrl+C again to leave the room.");
      return;
    }

    if (approval && canApprove) {
      const options = approvalOptions(approval);
      const decide = (index: number): void => {
        const option = options[index];
        const id = `approval:${String(approval.requestId)}`;
        if (!option || sentDecisions.current.has(id)) return;
        sentDecisions.current.add(id);
        send(`/approve ${String(approval.requestId)} ${option.decision}`);
      };
      if (key.upArrow) setApprovalChoice((current) => (current + options.length - 1) % options.length);
      else if (key.downArrow) setApprovalChoice((current) => (current + 1) % options.length);
      else if (/^[1-3]$/.test(input)) decide(Number(input) - 1);
      else if (input === "y") decide(0);
      else if (input === "n" || key.escape) decide(1);
      else if (key.return) decide(approvalChoice);
      return;
    }

    if (pendingQuestion && currentQuestion && canPrompt) {
      if (key.escape) {
        if (!sentDecisions.current.has(`input:${pendingQuestion.requestId}`)) {
          sentDecisions.current.add(`input:${pendingQuestion.requestId}`);
          send(`/answer ${pendingQuestion.requestId} cancel`);
        }
        return;
      }
      if (currentQuestion.options.length) {
        const count = currentQuestion.options.length;
        if (key.upArrow) { setQuestion((current) => ({ ...current, selected: (current.selected + count - 1) % count })); return; }
        if (key.downArrow) { setQuestion((current) => ({ ...current, selected: (current.selected + 1) % count })); return; }
        if (currentQuestion.multiSelect && input === " ") {
          setQuestion((current) => ({ ...current, picked: current.picked.includes(current.selected) ? current.picked.filter((index) => index !== current.selected) : [...current.picked, current.selected] }));
          return;
        }
        const numbered = /^[1-9]$/.test(input) ? Number(input) - 1 : undefined;
        if (key.return || (numbered !== undefined && numbered < count && !currentQuestion.multiSelect)) {
          const index = numbered ?? question.selected;
          const answer = currentQuestion.multiSelect
            ? (question.picked.length ? question.picked : [index]).map((picked) => currentQuestion.options[picked]?.label ?? "")
            : currentQuestion.options[index]?.label ?? "";
          answerQuestion(pendingQuestion, { ...question.answers, [currentQuestion.id]: answer });
          return;
        }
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
      if (key.shift || key.meta) { editDraft("\n", { ...key, return: false }); return; }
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

    editDraft(input, key);
  });

  if (screen === "launcher") return <Launcher selected={selected} cwd={options.cwd} notice={launcherNotice} />;
  if (screen === "checking") return <CheckingLogin provider={pendingHost?.provider ?? "codex"} cwd={options.cwd} />;
  if (screen === "consent" && pendingHost?.login) return <PlanConsent login={pendingHost.login} selected={consentChoice} cwd={options.cwd} />;
  if (screen === "join") return <JoinPrompt token={token} cwd={options.cwd} />;

  const width = Math.max(40, columns);
  const decisionOpen = Boolean((approval && canApprove) || (pendingQuestion && canPrompt && !freeformAnswer));
  const placeholder = freeformAnswer ? "Type your answer…"
    : !session.role ? "Starting the room…"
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
            {session.streaming.map((message) => (
              <Box key={message.itemId} marginTop={1}>
                <Gutter symbol="⏺" />
                <Box flexGrow={1}><Text>{renderTerminalMarkdown(message.text)}</Text></Box>
              </Box>
            ))}
            {session.thinking ? <ThinkingLine thinking={session.thinking} /> : null}
            {session.tools.map((tool) => {
              const last = outputPreview(tool.output, true, 1).lines[0];
              return (
                <Box key={tool.itemId} marginTop={1} flexDirection="column">
                  <Box><Box width={2}><Spinner color="yellow" /></Box><Text><Text bold>{tool.name}</Text>{tool.detail ? <Text>({truncate(tool.detail, width - tool.name.length - 8)})</Text> : null}</Text></Box>
                  {last ? <Result><Text dimColor wrap="truncate-end">{last}</Text></Result> : null}
                </Box>
              );
            })}
            {approval ? <ApprovalPrompt approval={approval} selected={approvalChoice} actionable={canApprove} sending={sentDecisions.current.has(`approval:${String(approval.requestId)}`)} width={width} /> : null}
            {pendingQuestion ? <QuestionPrompt pending={pendingQuestion} progress={question} actionable={canPrompt} /> : null}
            {working && !decisionOpen ? <WorkingLine state={session} canStop={canPrompt} /> : null}
            {working && !decisionOpen && session.plan?.length ? <Box paddingLeft={2}><Result><PlanList items={session.plan} width={width - 8} /></Result></Box> : null}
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

import React from "react";
import { Box, Text, type Key } from "ink";
import { fileLine, type AgentQuestion, type ApprovalFileView, type ApprovalView } from "@multicode/protocol";
import { renderTerminalMarkdown } from "../markdown.js";
import type { PendingQuestion } from "@multicode/protocol/room-reducer";
import { outputPreview } from "./text.js";

/** Lines of a pending command shown before the rest is summarized. */
const maxCommandLines = 20;

/** Lines of each file's content shown before the rest is counted. */
const maxFileLines = 12;

/** The session's padding, the box's border and padding, and the indent around the command. */
const approvalCommandInset = 8;

/** What a file change writes, as text lines: content, an edit's old and new text, a cell, or the patch. Unknown changes: none. */
function fileBody(file: ApprovalFileView): string {
  if (file.change === "create" || file.change === "overwrite") return file.content;
  if (file.change === "edit") return file.edits.map((edit) => [...edit.oldText.split("\n").map((line) => `- ${line}`), ...edit.newText.split("\n").map((line) => `+ ${line}`)].join("\n")).join("\n");
  if (file.change === "notebook-cell") return file.source ?? "";
  return file.change === "patch" ? file.diff : "";
}

/** `diff`: the lines are old/new or patch lines, so a leading "+" or "-" is colored (never a file's own content). */
export interface FileDisplay { heading: string; lines: string[]; hidden: number; diff: boolean }

/**
 * The command as it is shown in a box `width` columns wide, wrapped and cut at 20 lines, each file's first 12 lines, and what
 * isn't shown: lines past the cuts, and bytes the host left out. `partial` means the user can't see all of the request, so
 * allowing it takes two steps.
 */
export function approvalDisplay(approval: ApprovalView, width: number): { lines: string[]; files: FileDisplay[]; hiddenLines: number; partial: boolean; hidden?: string } {
  const columns = Math.max(10, width - approvalCommandInset);
  const all = (approval.command ?? "").split("\n").flatMap((line) => {
    const characters = Array.from(line);
    if (!characters.length) return [""];
    const chunks: string[] = [];
    for (let index = 0; index < characters.length; index += columns) chunks.push(characters.slice(index, index + columns).join(""));
    return chunks;
  });
  const lines = approval.command ? all.slice(0, maxCommandLines) : [];
  const files = (approval.files ?? []).map((file) => ({ heading: fileLine(file), ...outputPreview(fileBody(file), false, maxFileLines), diff: file.change === "edit" || file.change === "patch" }));
  const hiddenLines = (approval.command ? all.length - lines.length : 0) + files.reduce((total, file) => total + file.hidden, 0);
  const parts = [
    ...(hiddenLines ? [`${hiddenLines} more ${hiddenLines === 1 ? "line" : "lines"}`] : []),
    ...(approval.truncated ? [approval.omittedBytes ? `≈${Math.max(1, Math.round(approval.omittedBytes / 1024))} KB` : "part of the request"] : []),
  ];
  return { lines, files, hiddenLines, partial: Boolean(approval.truncated) || hiddenLines > 0, ...(parts.length ? { hidden: `… ${parts.join(" / ")} not shown` } : {}) };
}

/** `session`: "Allow for this session", offered by the host (approvalView's sessionOption); last, so n and esc still deny. */
export function approvalOptions(approval: ApprovalView, partial = false): Array<{ label: string; decision: "accept" | "decline" | "cancel"; session?: true }> {
  // The agent's own labels when its request names them; a partial accept always says what it skips.
  const label = (decision: "accept" | "decline" | "cancel", fallback: string) => approval.options?.find((option) => option.decision === decision)?.label ?? fallback;
  const session = approval.sessionOption ? [{ label: partial ? "Allow for this session without seeing all" : approval.sessionOption.label, decision: "accept" as const, session: true as const }] : [];
  return [
    { label: partial ? (approval.isPlan ? "Approve the plan without seeing all" : "Allow without seeing all") : label("accept", approval.isPlan ? "Approve the plan" : "Allow"), decision: "accept" },
    { label: label("decline", approval.isPlan ? "Keep planning" : "Deny"), decision: "decline" },
    { label: label("cancel", "Deny and stop the turn"), decision: "cancel" },
    ...session,
  ];
}

export function ApprovalPrompt({ approval, selected, actionable, sending, confirming, width }: { approval: ApprovalView; selected: number; actionable: boolean; sending: boolean; confirming: boolean; width: number }): React.JSX.Element {
  const plan = approval.plan ? outputPreview(approval.plan, false, 12) : undefined;
  const shown = approvalDisplay(approval, width);
  return (
    <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" marginTop={1}>
      <Text bold color="yellow">{approval.heading}</Text>
      {shown.lines.map((line, index) => <Text key={index} color="cyan">  {line}</Text>)}
      {approval.truncated ? <Text color="yellow">  Part of this request{approval.omittedBytes ? ` (≈${Math.max(1, Math.round(approval.omittedBytes / 1024))} KB)` : ""} was too large to show. You haven't seen all of it.</Text> : null}
      {shown.hidden ? <Text dimColor>  {shown.hidden}</Text> : null}
      {approval.summary ? <Text>  {approval.summary}</Text> : null}
      {approval.cwd ? <Text dimColor>  in {approval.cwd}</Text> : null}
      {approval.reason ? <Text dimColor>  {approval.reason}</Text> : null}
      {actionable && approval.sessionOption?.description ? <Text dimColor>  {approval.sessionOption.label}: {approval.sessionOption.description}. It trusts whatever the command does each time.</Text> : null}
      {shown.files.map((file, index) => (
        <Box key={index} flexDirection="column">
          <Text>  {file.heading}</Text>
          {file.lines.map((line, row) => <Text key={row} {...(!file.diff ? {} : line.startsWith("+") ? { color: "green" as const } : line.startsWith("-") ? { color: "red" as const } : {})}>    {line}</Text>)}
          {file.hidden ? <Text dimColor>    … {file.hidden} more {file.hidden === 1 ? "line" : "lines"}</Text> : null}
        </Box>
      ))}
      {plan ? <Box flexDirection="column" marginTop={1}><Text>{renderTerminalMarkdown(plan.lines.join("\n"))}</Text>{plan.hidden ? <Text dimColor>… {plan.hidden} more lines</Text> : null}</Box> : null}
      <Box flexDirection="column" marginTop={1}>
        {actionable
          ? approvalOptions(approval, shown.partial).map((option, index) => (
            <Text key={option.session ? "session" : option.decision} {...(index === selected ? { color: "cyan" as const } : {})} bold={index === selected}>{index === selected ? "❯ " : "  "}{index + 1}. {option.label}</Text>
          ))
          : <Text dimColor>Waiting for the host or a reviewer to decide.</Text>}
      </Box>
      {actionable ? <Text {...(confirming ? { color: "yellow" as const } : { dimColor: true })}>{sending ? "Sending…" : confirming ? "You haven't seen all of this request. Press enter again to allow it anyway · esc to deny" : `↑↓ or 1–${approval.sessionOption ? 4 : 3} to choose · enter to confirm · esc to deny`}</Text> : null}
    </Box>
  );
}

export interface QuestionProgress { index: number; selected: number; picked: number[]; answers: Record<string, string | string[]> }

export function QuestionPrompt({ pending, progress, actionable }: { pending: PendingQuestion; progress: QuestionProgress; actionable: boolean }): React.JSX.Element {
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

export const freshProgress: QuestionProgress = { index: 0, selected: 0, picked: [], answers: {} };

/** The keys a question prompt reads; ink's Key satisfies it. */
export type QuestionKey = Partial<Pick<Key, "upArrow" | "downArrow" | "return" | "escape">>;

/**
 * Moving the highlight (↑↓) and toggling a pick (space, multi-select only).
 * Pure, so the caller can apply it inside a functional setState updater and two
 * keys delivered before a re-render both take effect. Undefined when the key is
 * not a navigation key for this question.
 */
export function questionNavigation(progress: QuestionProgress, question: AgentQuestion, input: string, key: QuestionKey): QuestionProgress | undefined {
  const count = question.options.length;
  if (!count) return undefined;
  if (key.upArrow) return { ...progress, selected: (progress.selected + count - 1) % count };
  if (key.downArrow) return { ...progress, selected: (progress.selected + 1) % count };
  if (question.multiSelect && input === " ") {
    return { ...progress, picked: progress.picked.includes(progress.selected) ? progress.picked.filter((index) => index !== progress.selected) : [...progress.picked, progress.selected] };
  }
  return undefined;
}

export type QuestionSubmission = { answer: string | string[] } | { cancel: true };

/**
 * Answering (enter, or a number for single-choice questions) or skipping (esc).
 * Fed the render-time progress. Undefined when the key does neither; a question
 * without options is answered from the composer, so only esc applies to it.
 */
export function questionSubmit(progress: QuestionProgress, question: AgentQuestion, input: string, key: QuestionKey): QuestionSubmission | undefined {
  if (key.escape) return { cancel: true };
  const count = question.options.length;
  if (!count) return undefined;
  const numbered = /^[1-9]$/.test(input) ? Number(input) - 1 : undefined;
  if (!key.return && (numbered === undefined || numbered >= count || question.multiSelect)) return undefined;
  const index = numbered ?? progress.selected;
  const answer = question.multiSelect
    ? (progress.picked.length ? progress.picked : [index]).map((picked) => question.options[picked]?.label ?? "")
    : question.options[index]?.label ?? "";
  return { answer };
}

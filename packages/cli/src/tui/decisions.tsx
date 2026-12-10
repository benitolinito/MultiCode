import React from "react";
import { Box, Text, type Key } from "ink";
import type { AgentQuestion } from "@multicode/protocol";
import { renderTerminalMarkdown } from "../markdown.js";
import type { PendingApproval, PendingQuestion } from "../session-model.js";
import { outputPreview, truncate } from "./text.js";

export function approvalOptions(approval: PendingApproval): Array<{ label: string; decision: "accept" | "decline" | "cancel" }> {
  return [
    { label: approval.isPlan ? "Approve the plan" : "Allow", decision: "accept" },
    { label: approval.isPlan ? "Keep planning" : "Deny", decision: "decline" },
    { label: "Deny and stop the turn", decision: "cancel" },
  ];
}

export function ApprovalPrompt({ approval, selected, actionable, sending, width }: { approval: PendingApproval; selected: number; actionable: boolean; sending: boolean; width: number }): React.JSX.Element {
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

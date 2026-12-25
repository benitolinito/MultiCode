import React from "react";
import stringWidth from "string-width";
import { Box, Text, type Key } from "ink";
import { fileLine, fileText, outsideSandboxWarning, type AgentQuestion, type ApprovalFileView, type ApprovalView } from "@multicode/protocol";
import { renderPlanMarkdown } from "../markdown.js";
import type { PendingQuestion } from "@multicode/protocol/room-reducer";
import { outputPreview, sanitizeTerminalOutput, wrapText } from "./text.js";
import { accent } from "./theme.js";

/** Lines of a pending command, or of a tool's arguments, shown before the rest is summarized. */
const maxCommandLines = 20;

/** Lines of each file's content shown before the rest is counted. */
const maxFileLines = 16;

/** Lines of a plan shown before the rest is counted. */
const maxPlanLines = 20;

/** The session's padding, and the box's border and padding: what is around a plan. A command is indented by 2 more, a file's text by 4. */
const approvalInset = 6;

/** A row of a file change. `mark`: it is, or goes on from, an added or removed line, which is colored (never a file's own content). */
interface FileLine { text: string; mark?: "+" | "-" }
interface FileDisplay { heading: string; lines: FileLine[]; hidden: number }

/** Text as the rows it takes at `columns`, cut wherever they end, so that a row counts as one and nothing in it is moved. */
function rowsOf(text: string, columns: number): string[] {
  return text.replaceAll("\t", "    ").split("\n").flatMap((line) => {
    const rows: string[] = [];
    let row = "", taken = 0;
    for (const character of line) {
      const width = character >= " " && character <= "~" ? 1 : stringWidth(character);
      if (taken + width > columns) { rows.push(row); row = ""; taken = 0; }
      row += character;
      taken += width;
    }
    return [...rows, row];
  });
}

/** What a file change writes, as the rows it takes; only an edit's or a patch's lines are marked. */
function fileRows(file: ApprovalFileView, columns: number): FileLine[] {
  const diff = file.change === "edit" || file.change === "patch";
  return outputPreview(fileText(file), false, Infinity).lines.flatMap((line) => {
    const mark = diff && (line.startsWith("+") || line.startsWith("-")) ? { mark: line[0] as "+" | "-" } : {};
    return rowsOf(line, columns).map((text) => ({ text, ...mark }));
  });
}

/**
 * The command, a tool's arguments and the plan as they are shown in a box `width` columns wide, each wrapped and cut at 20
 * lines, each file's first 16, and what isn't shown: lines past the cuts, and what the request came without.
 * `partial` means the user can't see all of the request (`unseen`), or what they see holds hidden characters (shown
 * escaped), so allowing it takes two steps. `viewed`: the lines past the cuts are above, in the scrollback (`v`).
 */
export function approvalDisplay(approval: ApprovalView, width: number, viewed = false): { lines: string[]; arguments: string[]; files: FileDisplay[]; plan: string[]; hiddenLines: number; partial: boolean; unseen: boolean; hidden?: string } {
  const columns = Math.max(10, width - approvalInset);
  const wrapped = (text: string | undefined) => text ? rowsOf(text, columns - 2) : [];
  const all = wrapped(approval.command), allArguments = wrapped(approval.arguments);
  const lines = all.slice(0, maxCommandLines), shownArguments = allArguments.slice(0, maxCommandLines);
  const files = (approval.files ?? []).map((file): FileDisplay => {
    const rows = fileRows(file, columns - 4), shown = rows.slice(0, maxFileLines);
    return { heading: fileLine(file), lines: shown, hidden: rows.length - shown.length };
  });
  const allPlan = approval.plan ? wrapText(renderPlanMarkdown(approval.plan, columns), columns).split("\n") : [], plan = allPlan.slice(0, maxPlanLines);
  const hiddenLines = all.length - lines.length + allArguments.length - shownArguments.length + allPlan.length - plan.length + files.reduce((total, file) => total + file.hidden, 0);
  const parts = [
    ...(hiddenLines && !viewed ? [`${hiddenLines} more ${hiddenLines === 1 ? "line" : "lines"}`] : []),
    ...(approval.truncated ? [approval.omittedBytes ? `≈${Math.max(1, Math.round(approval.omittedBytes / 1024))} KB` : "part of the request"] : []),
  ];
  const unseen = Boolean(approval.incomplete) || (hiddenLines > 0 && !viewed);
  return { lines, arguments: shownArguments, files, plan, hiddenLines, partial: unseen || Boolean(approval.cautions), unseen, ...(parts.length ? { hidden: `… ${parts.join(" / ")} not shown` } : {}) };
}

/** One row of a file change under its heading. */
function FileRow({ line: { text, mark } }: { line: FileLine }): React.JSX.Element {
  return <Text {...(mark ? { color: mark === "+" ? "green" as const : "red" as const } : {})}>    {text}</Text>;
}

/** All of what an approval would run or write, for the scrollback: what its box cuts (`v`). */
export function ApprovalInFull({ approval, width }: { approval: ApprovalView; width: number }): React.JSX.Element {
  const block = (text: string | undefined) => (text ? sanitizeTerminalOutput(text).split("\n") : []).map((line, index) => <Text key={index} color={accent}>  {line}</Text>);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color="yellow">{approval.heading}</Text>
      {block(approval.command)}
      {block(approval.arguments)}
      {approval.plan ? <Box paddingLeft={2}><Text>{renderPlanMarkdown(approval.plan, width - 2)}</Text></Box> : null}
      {(approval.files ?? []).map((file, index) => (
        <Box key={`file-${index}`} flexDirection="column">
          <Text>  {fileLine(file)}</Text>
          {fileRows(file, Math.max(10, width - 4)).map((line, row) => <FileRow key={row} line={line} />)}
        </Box>
      ))}
    </Box>
  );
}

/** One choice an approval offers in the terminal UI. `changes`: "Request changes", a decline that sends the plan back with feedback the user writes. */
export interface ApprovalChoice { label: string; decision: "accept" | "decline" | "cancel"; session?: true; changes?: true }

/** Key hints that wrap between their parts ("enter to confirm · esc to deny"), never inside one. `warning`: in yellow. */
function Hints({ text, warning = false }: { text: string; warning?: boolean }): React.JSX.Element {
  const parts = text.split(" · ");
  return (
    <Box flexWrap="wrap">
      {parts.map((part, index) => <Text key={index} {...(warning ? { color: "yellow" as const } : { dimColor: true })}>{part}{index < parts.length - 1 ? " · " : ""}</Text>)}
    </Box>
  );
}

/**
 * `session`: "Allow for this session", offered by the host (approvalView's sessionOption); last, so n and esc still deny.
 * `unseen`: the request is partial because part of it isn't shown, not only because it holds hidden characters.
 * `changes`: the host takes feedback on a plan (hostFeature.planFeedback), so a plan offers "Request changes" third,
 * after Keep planning, leaving 2 (and n and esc) on the plain decline.
 */
export function approvalOptions(approval: ApprovalView, partial = false, unseen = partial, changes = false): ApprovalChoice[] {
  // The agent's own labels when its request names them; a partial accept always says why it takes a second press.
  const label = (decision: "accept" | "decline" | "cancel", fallback: string) => approval.options?.find((option) => option.decision === decision)?.label ?? fallback;
  const despite = unseen ? " without seeing all" : " despite hidden characters";
  const session = approval.sessionOption ? [{ label: partial ? `Allow for this session${despite}` : approval.sessionOption.label, decision: "accept" as const, session: true as const }] : [];
  return [
    { label: partial ? `${approval.isPlan ? "Approve the plan" : "Allow"}${despite}` : label("accept", approval.isPlan ? "Approve the plan" : "Allow"), decision: "accept" },
    { label: label("decline", approval.isPlan ? "Keep planning" : "Deny"), decision: "decline" },
    ...(changes && approval.isPlan ? [{ label: "Request changes…", decision: "decline" as const, changes: true as const }] : []),
    { label: label("cancel", "Deny and end this turn"), decision: "cancel" },
    ...session,
  ];
}

/**
 * `changes`: the host takes feedback on a plan (see approvalOptions). `writing`: the user chose "Request changes" and
 * is writing them in the composer below, so the box says how to send them instead of listing the choices.
 */
export function ApprovalPrompt({ approval, selected, actionable, sending, confirming, width, viewed = false, changes = false, writing = false }: { approval: ApprovalView; selected: number; actionable: boolean; sending: boolean; confirming: boolean; width: number; viewed?: boolean; changes?: boolean; writing?: boolean }): React.JSX.Element {
  const shown = approvalDisplay(approval, width, viewed);
  const options = approvalOptions(approval, shown.partial, shown.unseen, changes);
  // A second press is asked for when allowing something not plainly seen, or for the whole session.
  const confirmation = `${!shown.partial ? "" : shown.unseen ? "You haven't seen all of this request. " : "This request has hidden characters. "}Press enter again to allow ${options[selected]?.session ? "this command for the whole session" : "it"}${shown.partial ? " anyway" : ""} · esc to deny`;
  return (
    <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" marginTop={1}>
      <Text bold color="yellow">{approval.heading}</Text>
      {shown.lines.map((line, index) => <Text key={index} color={accent}>  {line}</Text>)}
      {approval.outsideSandbox ? <Text bold color="red">  ⚠ {outsideSandboxWarning}</Text> : null}
      {approval.runNotes?.map((note, index) => <Text key={`run-${index}`} color="yellow">  {note}</Text>)}
      {shown.arguments.length ? <Text dimColor>  Arguments:</Text> : null}
      {shown.arguments.map((line, index) => <Text key={`argument-${index}`} color={accent}>  {line}</Text>)}
      {approval.cautions?.map((caution, index) => <Text key={`caution-${index}`} color="yellow">  {caution}</Text>)}
      {shown.hidden ? <Text dimColor>  {shown.hidden}</Text> : null}
      {approval.permissions?.length
        ? approval.permissions.map((permission, index) => <Text key={`permission-${index}`}>  {permission}</Text>)
        : approval.summary ? <Text>  {approval.summary}</Text> : null}
      {approval.cwd ? <Text dimColor>  in {approval.cwd}</Text> : null}
      {approval.reason ? <Text dimColor>  {approval.reason}</Text> : null}
      {actionable && approval.sessionOption?.description ? <Text dimColor>  {approval.sessionOption.label}: {approval.sessionOption.description}. It trusts whatever the command does each time.</Text> : null}
      {shown.files.map((file, index) => (
        <Box key={index} flexDirection="column">
          <Text>  {file.heading}</Text>
          {file.lines.map((line, row) => <FileRow key={row} line={line} />)}
          {file.hidden ? <Text dimColor>    … {file.hidden} more {file.hidden === 1 ? "line" : "lines"}</Text> : null}
        </Box>
      ))}
      {shown.plan.length ? <Box flexDirection="column" marginTop={1}><Text>{shown.plan.join("\n")}</Text></Box> : null}
      <Box flexDirection="column" marginTop={1}>
        {actionable && writing ? <Text color={accent} bold>Request changes: write what to change below.</Text>
          : actionable
          ? options.map((option, index) => (
            <Text key={option.session ? "session" : option.changes ? "changes" : option.decision} {...(index === selected ? { color: accent } : {})} bold={index === selected}>{index === selected ? "❯ " : "  "}{index + 1}. {option.label}</Text>
          ))
          : <Text dimColor>Waiting for the host or a reviewer to decide.</Text>}
      </Box>
      {actionable ? <Hints warning={confirming} text={sending ? "Sending…" : writing ? "enter to send them, and the agent keeps planning · esc to go back to the choices" : confirming ? confirmation : `↑↓ or 1–${options.length} to choose · enter to confirm · ${shown.hiddenLines && !viewed ? "v to see all of it · " : ""}esc to deny`} /> : null}
    </Box>
  );
}

export interface QuestionProgress { index: number; selected: number; picked: number[]; answers: Record<string, string | string[]> }

/** Titled as the sidebar titles it ("Claude has a question"), with the agent's short header as a quiet tag; framed like an approval, since both wait on the room. */
export function QuestionPrompt({ pending, progress, actionable, agentName = "The agent" }: { pending: PendingQuestion; progress: QuestionProgress; actionable: boolean; agentName?: string }): React.JSX.Element {
  const question = pending.questions[progress.index] as AgentQuestion;
  const total = pending.questions.length;
  const tag = [question.header, total > 1 ? `${progress.index + 1} of ${total}` : undefined].filter(Boolean).join(" · ");
  return (
    <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" marginTop={1}>
      <Text><Text bold color="yellow">{agentName} has a question</Text>{tag ? <Text dimColor> · {tag}</Text> : null}</Text>
      <Text>{question.question}</Text>
      <Box flexDirection="column" marginTop={1}>
        {!actionable ? <Text dimColor>Waiting for a teammate who can prompt to answer.</Text>
          : question.options.length ? question.options.map((option, index) => {
            const active = index === progress.selected;
            const mark = question.multiSelect ? (progress.picked.includes(index) ? "◉ " : "○ ") : "";
            return (
              <Box key={option.label} flexDirection="column">
                <Text {...(active ? { color: accent } : {})} bold={active}>{active ? "❯ " : "  "}{mark}{index + 1}. {option.label}</Text>
                {option.description ? <Text dimColor>      {option.description}</Text> : null}
              </Box>
            );
          }) : <Text dimColor>Type your answer below and press enter.</Text>}
      </Box>
      {actionable ? <Hints text={`${question.options.length ? `${question.multiSelect ? "↑↓ to choose · space to pick" : `↑↓ or 1–${question.options.length} to choose`} · enter to confirm · ` : ""}esc to skip`} /> : null}
    </Box>
  );
}

export const freshProgress: QuestionProgress = { index: 0, selected: 0, picked: [], answers: {} };

/** The keys a question prompt reads; ink's Key satisfies it. */
type QuestionKey = Partial<Pick<Key, "upArrow" | "downArrow" | "return" | "escape">>;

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

type QuestionSubmission = { answer: string | string[] } | { cancel: true };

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

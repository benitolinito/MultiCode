import React from "react";
import { Box, Text } from "ink";
import { oneLine, promptBy, type ChangedTurn, type HunkChoice } from "../session-model.js";
import { truncate, truncateName, truncatePath } from "./text.js";
import { accent } from "./theme.js";

/**
 * What /rewind and /discard show in place of the composer: a list to pick from, then a confirmation, since neither
 * can be undone. A confirmation starts on Cancel, so enter pressed twice never sends.
 */
export type PickerStep =
  | { kind: "rewind"; turns: ChangedTurn[]; conversation: boolean }
  /** `later`: how many later turns the rewind undoes too. `conversation`: the agent's conversation can go back too. */
  | { kind: "rewind-confirm"; turn: ChangedTurn; later: number; conversation: boolean }
  | { kind: "discard-file"; files: Array<{ path: string; hunks: HunkChoice[] }> }
  | { kind: "discard-hunk"; path: string; hunks: HunkChoice[] }
  | { kind: "discard-confirm"; hunk: HunkChoice };

export interface Picker { step: PickerStep; selected: number }

/** A confirmation's choices: the action, then Cancel. */
export const confirming = (step: PickerStep): boolean => step.kind === "rewind-confirm" || step.kind === "discard-confirm";
/** A step as it opens: a confirmation on Cancel (its last choice), a list on its first entry. */
export const pickerAt = (step: PickerStep): Picker => ({ step, selected: confirming(step) ? pickerOptions(step, 80).length - 1 : 0 });

/** What a rewind confirmation's choices do, in order; Cancel is the last. */
export function rewindActions(step: Extract<PickerStep, { kind: "rewind-confirm" }>): Array<"conversation" | "files"> {
  if (!step.conversation) return ["files"];
  return step.turn.files > 0 || step.later > 0 ? ["conversation", "files"] : ["conversation"];
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
/** The new file's first line in a hunk's `@@ -a,b +c,d @@` header. */
const hunkLine = (header: string): string | undefined => /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(header)?.[1];

export function turnLabel(turn: ChangedTurn, latest: boolean, width: number): string {
  const who = truncateName(oneLine(promptBy(turn)), Math.max(14, Math.floor(width / 3)));
  const files = turn.files ? plural(turn.files, "file") : "no file changes";
  const prompt = oneLine(turn.text);
  const room = Math.max(12, width - who.length - files.length - 16);
  return `${who} · ${prompt ? `“${truncate(prompt, room)}”` : "a prompt"} · ${files}${latest ? " (latest)" : ""}`;
}

export function hunkLabel(hunk: HunkChoice, width: number): string {
  const line = hunkLine(hunk.header), counts = `+${hunk.additions} −${hunk.deletions}`;
  const first = hunk.lines.find((entry) => entry.startsWith("+") || entry.startsWith("-"))?.slice(1).trim() ?? "";
  const head = `${line ? `Line ${line}` : hunk.header} · ${counts}`;
  return first ? `${head} · ${truncate(first, Math.max(12, width - head.length - 10))}` : head;
}

/** The choices a step offers, as they are labeled. */
export function pickerOptions(step: PickerStep, width: number): string[] {
  switch (step.kind) {
    case "rewind": return step.turns.map((turn, index) => turnLabel(turn, index === 0, width));
    case "discard-file": return step.files.map((file) => `${truncatePath(file.path, Math.max(12, width - 24))} · ${plural(file.hunks.length, "change")}`);
    case "discard-hunk": return step.hunks.map((hunk) => hunkLabel(hunk, width));
    case "rewind-confirm": return [...rewindActions(step).map((action) => action === "conversation" ? (step.turn.files || step.later ? "Rewind the conversation and files" : "Rewind the conversation") : step.conversation ? "Rewind only the files" : "Rewind the files"), "Cancel"];
    case "discard-confirm": return ["Discard this change", "Cancel"];
  }
}

/** Lines of a hunk shown before the rest is counted. */
const maxHunkLines = 12;
/** Choices listed at once; the rest scroll into view. */
const maxRows = 9;

export function PickerPanel({ picker, agent, width }: { picker: Picker; agent: string; width: number }): React.JSX.Element {
  const { step, selected } = picker;
  const options = pickerOptions(step, width - 8);
  const destructive = confirming(step);
  const title = {
    rewind: step.kind === "rewind" && step.conversation ? "Rewind to before which turn?" : "Rewind the files to before which turn?",
    "discard-file": "Discard a change in which file?",
    "discard-hunk": `Discard which change in ${step.kind === "discard-hunk" ? step.path : ""}?`,
    "rewind-confirm": step.kind === "rewind-confirm" && step.conversation ? "Rewind to before this turn?" : "Rewind the files to before this turn?",
    "discard-confirm": `Discard this change to ${step.kind === "discard-confirm" ? step.hunk.path : ""}?`,
  }[step.kind];
  const detail = step.kind === "rewind-confirm"
    ? `${turnLabel(step.turn, step.later === 0, width - 8)}\nFiles ${agent} changed in this turn${step.later ? ` and the ${plural(step.later, "later turn")}` : ""} go back to how they were before it. Files someone edited since are left alone. ${step.conversation ? `With the conversation, ${agent} also forgets this prompt and everything after it, for everyone in the room, and the prompt comes back to your message box to edit.` : `The conversation stays as it is; ${agent} is told with the next prompt.`} This can't be undone.`
    : step.kind === "discard-confirm"
      ? `The host puts back what was there before this change, and refuses if the file changed since. This can't be undone.`
      : undefined;
  const hunk = step.kind === "discard-confirm" ? step.hunk.lines : [];
  // A long list scrolls with the highlight.
  const start = Math.max(0, Math.min(selected - Math.floor(maxRows / 2), options.length - maxRows));
  return (
    <Box borderStyle="round" borderColor={destructive ? "yellow" : "gray"} paddingX={1} flexDirection="column" marginTop={1}>
      <Text bold {...(destructive ? { color: "yellow" } : {})}>{title}</Text>
      {detail ? <Text>{detail}</Text> : null}
      {hunk.length ? (
        <Box flexDirection="column" marginTop={1}>
          {hunk.slice(0, maxHunkLines).map((line, index) => <Text key={index} wrap="truncate-end" {...(line.startsWith("+") ? { color: "green" } : line.startsWith("-") ? { color: "red" } : { dimColor: true })}>{line || " "}</Text>)}
          {hunk.length > maxHunkLines ? <Text dimColor>… {plural(hunk.length - maxHunkLines, "more line")}</Text> : null}
        </Box>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {start > 0 ? <Text dimColor>  … {start} more above</Text> : null}
        {options.slice(start, start + maxRows).map((label, offset) => {
          const index = start + offset;
          return <Text key={index} wrap="truncate-end" {...(index === selected ? { color: accent } : {})} bold={index === selected}>{index === selected ? "❯ " : "  "}{index + 1}. {label}</Text>;
        })}
        {options.length > start + maxRows ? <Text dimColor>  … {options.length - start - maxRows} more below</Text> : null}
      </Box>
      <Text dimColor>↑↓ select · enter {destructive ? "confirm" : "choose"} · esc cancel</Text>
    </Box>
  );
}

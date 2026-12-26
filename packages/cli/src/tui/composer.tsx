import React from "react";
import { Box, Text, type Key } from "ink";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import { describeSpend, formatCost, formatTokens, usageTotals } from "@multicode/protocol";
import { canCompact, contextView, promptAllowance, promptByline } from "@multicode/protocol/room-reducer";
import { approvalModeLabel, effortLabel, oneLine, policyNotice, type SessionState, type SlashCommand } from "../session-model.js";
import { sanitizeTerminalText } from "../terminal-text.js";
import { colorFor, nextCursor, previousCursor, truncateName } from "./text.js";
import { accent } from "./theme.js";

/** The composer's text and cursor. `anchor`, when set and not at the cursor, is the other end of a selection (shift+arrows). */
export interface Draft { text: string; cursor: number; anchor?: number }

export const emptyDraft: Draft = { text: "", cursor: 0 };

/** The keys the composer reads; ink's Key satisfies it. */
type DraftKey = Partial<Pick<Key, "leftArrow" | "rightArrow" | "home" | "end" | "ctrl" | "meta" | "shift" | "backspace" | "delete">>;

/** The selected range, start first, or undefined when nothing is selected. */
export function selection({ cursor, anchor }: Draft): [start: number, end: number] | undefined {
  if (anchor === undefined || anchor === cursor) return undefined;
  return cursor < anchor ? [cursor, anchor] : [anchor, cursor];
}

/** `typed` put in at the cursor, in place of the selection if there is one. Pasting goes through this too. */
export function insertText(draft: Draft, typed: string): Draft {
  const [start, end] = selection(draft) ?? [draft.cursor, draft.cursor];
  // Pasted text can hold escape sequences, which drawing it would send to the terminal.
  const text = sanitizeTerminalText(typed);
  return { text: draft.text.slice(0, start) + text + draft.text.slice(end), cursor: start + text.length };
}

/**
 * Applies one editing key to the draft. Returns the same `draft` reference when
 * the key is handled but changes nothing (backspace at the start), and undefined
 * when the key is not an editing key.
 */
export function editDraft(draft: Draft, input: string, key: DraftKey): Draft | undefined {
  const next = editedDraft(draft, input, key);
  if (!next) return undefined;
  return next.text === draft.text && next.cursor === draft.cursor && next.anchor === draft.anchor ? draft : next;
}

/** One row of the draft as the composer shows it. `wrapped`: the next row goes on with the same line. */
interface DraftRow { start: number; end: number; wrapped: boolean }

/** The rows the composer shows `text` on at `columns`: its lines, each wrapped as Ink wraps them. */
function draftRows(text: string, columns: number): DraftRow[] {
  let at = 0;
  return text.split("\n").flatMap((line) => {
    const wrapped = Number.isFinite(columns) && columns > 0 ? wrapAnsi(line, columns, { trim: false, hard: true }).split("\n") : [line];
    // Wrapping only adds line breaks; if it changed the text too (it composes accents), its rows don't give positions in the line.
    const parts = wrapped.join("") === line ? wrapped : [line];
    const rows = parts.map((part, index) => { const start = at; at += part.length; return { start, end: at, wrapped: index < parts.length - 1 }; });
    at += 1;
    return rows;
  });
}

/**
 * The cursor one row up (-1) or down (1) in a draft shown on several rows, at the same column or the row's end;
 * undefined on the first row going up or the last going down. `columns` is the width the composer wraps the text at.
 */
export function verticalCursor({ text, cursor }: Draft, direction: -1 | 1, columns = Number.POSITIVE_INFINITY): number | undefined {
  const rows = draftRows(text, columns);
  const current = rows.filter((row) => row.start <= cursor).length - 1;
  const from = rows[current], to = rows[current + direction];
  if (!from || !to) return undefined;
  const column = stringWidth(text.slice(from.start, cursor));
  // The position after a wrapped row's last character is the start of the next row.
  const last = to.wrapped ? previousCursor(text, to.end) : to.end;
  let target = to.start;
  while (target < last && stringWidth(text.slice(to.start, nextCursor(text, target))) <= column) target = nextCursor(text, target);
  return target;
}

const isWordCharacter = (character: string | undefined): boolean => character !== undefined && /[\p{L}\p{N}_]/u.test(character);

/** The start of the word before the cursor, as Option+← and Option+Backspace find it: past any spaces and punctuation, then the word. */
export function wordStart(text: string, cursor: number): number {
  let index = cursor;
  while (index > 0 && !isWordCharacter(text[index - 1])) index -= 1;
  while (index > 0 && isWordCharacter(text[index - 1])) index -= 1;
  return index;
}

/** The end of the word after the cursor, as Option+→ and Option+D find it. */
export function wordEnd(text: string, cursor: number): number {
  let index = cursor;
  while (index < text.length && !isWordCharacter(text[index])) index += 1;
  while (index < text.length && isWordCharacter(text[index])) index += 1;
  return index;
}

const lineStart = (text: string, cursor: number): number => text.lastIndexOf("\n", cursor - 1) + 1;
const lineEnd = (text: string, cursor: number): number => { const end = text.indexOf("\n", cursor); return end === -1 ? text.length : end; };

/** Where a movement key takes the cursor, or undefined for a key that doesn't move it. Option or Ctrl with an arrow moves by word. */
function movedCursor(text: string, cursor: number, input: string, key: DraftKey): number | undefined {
  const byWord = key.meta || key.ctrl;
  if (key.leftArrow) return byWord ? wordStart(text, cursor) : previousCursor(text, cursor);
  if (key.rightArrow) return byWord ? wordEnd(text, cursor) : nextCursor(text, cursor);
  // Terminals that send Option+← and Option+→ as Esc b and Esc f (macOS Terminal, with "Use Option as Meta").
  if (key.meta && !key.ctrl && input === "b") return wordStart(text, cursor);
  if (key.meta && !key.ctrl && input === "f") return wordEnd(text, cursor);
  if (key.home || (key.ctrl && input === "a")) return lineStart(text, cursor);
  if (key.end || (key.ctrl && input === "e")) return lineEnd(text, cursor);
  return undefined;
}

function editedDraft(draft: Draft, input: string, key: DraftKey): Draft | undefined {
  const { text, cursor } = draft;
  const selected = selection(draft);
  const remove = (start: number, end: number): Draft => ({ text: text.slice(0, start) + text.slice(end), cursor: start });
  const moved = movedCursor(text, cursor, input, key);
  if (moved !== undefined) {
    // Shift extends the selection; a plain ← or → first collapses one to its near end, as editors do.
    if (key.shift) return { text, cursor: moved, anchor: draft.anchor ?? cursor };
    if (selected && !key.meta && !key.ctrl && (key.leftArrow || key.rightArrow)) return { text, cursor: key.leftArrow ? selected[0] : selected[1] };
    return { text, cursor: moved };
  }
  // A deleting key takes the selection, whatever it would delete otherwise.
  const deleting = key.backspace || key.delete || (key.ctrl && (input === "w" || input === "u" || input === "k")) || (key.meta && input === "d");
  if (deleting && selected) return remove(...selected);
  // Ctrl+U and Ctrl+K: to the start or end of the line (Cmd+Backspace sends Ctrl+U in most macOS terminals).
  // At the very start or end of a line they take the line break instead, so repeating them keeps going.
  if (key.ctrl && input === "u") { const start = lineStart(text, cursor); return remove(start === cursor ? Math.max(0, cursor - 1) : start, cursor); }
  if (key.ctrl && input === "k") { const end = lineEnd(text, cursor); return remove(cursor, end === cursor ? Math.min(text.length, cursor + 1) : end); }
  if (key.ctrl && input === "w") return remove(text.slice(0, cursor).replace(/\S+\s*$/, "").length, cursor);
  // Option+Backspace and Option+D (Esc d): the word before or after the cursor.
  if (key.backspace && key.meta) return remove(wordStart(text, cursor), cursor);
  if (key.meta && !key.ctrl && input === "d") return remove(cursor, wordEnd(text, cursor));
  if (key.backspace) return cursor > 0 ? remove(previousCursor(text, cursor), cursor) : { text, cursor };
  // Delete (fn+Backspace on a Mac) removes the character after the cursor.
  if (key.delete) return cursor < text.length ? remove(cursor, nextCursor(text, cursor)) : { text, cursor };
  if (input && !key.ctrl && !key.meta) return insertText(draft, input);
  return undefined;
}

/** `images`: how many images are attached, shown as Claude Code's CLI shows them, `[Image #1]`, above the text. */
export function Composer({ draft, placeholder, active, hint, images = 0 }: { draft: Draft; placeholder: string; active: boolean; hint?: string | undefined; images?: number }): React.JSX.Element {
  const selected = selection(draft);
  const before = draft.text.slice(0, selected ? selected[0] : draft.cursor);
  const end = selected ? selected[1] : nextCursor(draft.text, draft.cursor);
  const at = draft.text.slice(selected ? selected[0] : draft.cursor, end);
  const after = draft.text.slice(end);
  // A selection shows inverted, with no separate cursor block; otherwise the character under the cursor is inverted.
  const highlighted = selected ? at : at === "\n" || !at ? " " : at;
  return (
    <Box flexDirection="column" borderStyle="single" borderLeft={false} borderRight={false} borderColor="gray">
      {images ? (
        <Text wrap="truncate-end">
          {Array.from({ length: images }, (_, index) => <Text key={index} color={accent}>{index ? " " : ""}[Image #{index + 1}]</Text>)}
          {!draft.text ? <Text dimColor> · backspace removes</Text> : null}
        </Text>
      ) : null}
      <Box>
        <Box flexShrink={0}><Text bold color={active ? accent : "gray"}>› </Text></Box>
        <Box flexGrow={1}>
          {draft.text
            ? <Text>{before}<Text inverse>{highlighted}</Text>{!selected && at === "\n" ? "\n" : ""}{after}</Text>
            : <Text>{active ? <Text inverse> </Text> : null}<Text dimColor>{placeholder}</Text></Text>}
        </Box>
        {!draft.text && hint ? <Text dimColor>{hint}</Text> : null}
      </Box>
    </Box>
  );
}

export function Suggestions({ commands, selected, rows }: { commands: SlashCommand[]; selected: number; rows: number }): React.JSX.Element {
  const count = Math.min(5, Math.max(1, Math.floor(rows / 4)));
  const start = Math.max(0, Math.min(selected - Math.floor(count / 2), commands.length - count));
  const width = Math.max(...commands.map((command) => command.name.length)) + 2;
  return (
    <Box flexDirection="column">
      {commands.slice(start, start + count).map((command, index) => {
        const active = start + index === selected;
        return (
          <Text key={command.name} wrap="truncate-end">
            <Text {...(active ? { color: accent } : {})} bold={active}>{active ? "❯ " : "  "}{command.name.padEnd(width)}</Text>
            <Text dimColor>{command.description}</Text>
          </Text>
        );
      })}
      {commands.length > count ? <Text dimColor wrap="truncate-end">  {selected + 1}/{commands.length} · ↑↓ select · tab complete</Text> : null}
    </Box>
  );
}

const joinFields = (...fields: (string | undefined)[]): string => fields.filter(Boolean).join(" · ");

export function StatusLine({ state, notice, width }: { state: SessionState; notice?: string | undefined; width: number }): React.JSX.Element {
  const { room } = state, config = room.agentConfig;
  const agent = config?.displayName;
  // The room can stay open after its agent exits (the queue waits): say that, not "connected".
  const stopped = state.agentStopped && state.connection === "connected";
  const connection = stopped ? ["yellow", `${agent ?? "Agent"} stopped`] as [string, string]
    : { starting: ["yellow", "starting"], connected: ["green", "connected"], reconnecting: ["yellow", "reconnecting"], lost: ["red", "disconnected"], ended: ["gray", "ended"] }[state.connection] as [string, string];
  // The names the sidebar's pickers show: "Opus", "High effort", "Ask first".
  const mode = config?.permissionMode && approvalModeLabel(config.permissionMode);
  const model = config?.model && (config.models?.find((option) => option.model === config.model)?.displayName || config.model);
  const effort = config?.effort && `${effortLabel(config.effort)} effort`;
  const totals = usageTotals(room.usage), allowance = promptAllowance(room);
  // A limited participant sees how many prompts they have used. The host sees what the room has cost when it costs them:
  // per-token billing, or billing MultiCode couldn't tell. A plan's estimate stays in /usage, as in the sidebar, until the
  // room nears its spending cap (80%, the sidebar's warning), when the spend shows against the cap, in colour.
  const cap = room.spendLimitUsd, spent = totals.costUsd ?? 0;
  const capNear = room.localRole === "host" && Boolean(cap && spent >= cap * 0.8);
  const plan = Boolean(state.billing && !state.billingMetered);
  const spend = room.localRole === "host"
    ? (capNear && cap ? describeSpend(spent, cap)
      : plan ? ""
      : totals.costUsd !== undefined ? formatCost(totals.costUsd) : totals.tokens ? `${formatTokens(totals.tokens)} tokens` : "")
    : allowance.limited ? `${allowance.used}/${allowance.limit} prompts` : "";
  const columns = width - 2;
  // Per-token billing (an API key, a cloud provider) costs the host money, so it shows, in colour, and is never dropped;
  // a plan costs nothing per prompt and stays in /usage.
  const base = joinFields(`● ${connection[1]}`, stopped ? undefined : agent);
  const full = state.billingMetered && state.billing ? state.billing : undefined;
  // "API key" when the whole name would crowd out the mode.
  // One unit: a narrow line moves the label down whole rather than splitting "API / key".
  const metered = (full && /api key/i.test(full) && stringWidth(joinFields(base, mode, full)) > columns ? "API key" : full)?.replace(/ /g, "\u00a0");
  const meteredWidth = metered ? stringWidth(` · ${metered}`) : 0;
  // The least the left side shows: the connection, the agent and the mode. Names show only when they fit beside it
  // on one line with the cost and room code; otherwise a count does.
  const leftMinimum = stringWidth(joinFields(base, mode)) + meteredWidth + 2;
  const names = room.participants.map((person) => oneLine(person.name));
  const summary = names.length ? `${names.length} in room` : "";
  const details = joinFields(spend, room.roomCode);
  // Beside the left side if they fit there; on a line of their own when even a count would not fit beside it.
  const fitsBeside = (people: string): boolean => leftMinimum + stringWidth(joinFields(people, details)) <= columns;
  const showNames = names.length > 0 && names.length <= 3 && (fitsBeside(joinFields(...names)) || (!fitsBeside(summary) && stringWidth(joinFields(...names, details)) <= columns));
  const people = showNames ? joinFields(...names) : summary;
  const right = joinFields(people, details);
  const remaining = columns - stringWidth(right) - (right ? 2 : 0);
  const stacked = remaining < stringWidth(joinFields(base, mode)) + meteredWidth;
  const budget = (stacked ? columns : remaining) - meteredWidth;
  const lead = stopped ? undefined : agent;
  const info = [
    joinFields(lead, model, effort, mode),
    joinFields(lead, model, mode),
  ].find((candidate) => stringWidth(joinFields(`● ${connection[1]}`, candidate)) <= budget) ?? joinFields(lead, mode);
  // As in Claude Code: say nothing until the context is getting full.
  const context = contextView(room), contextLeft = context && 100 - context.percentUsed;
  // A lasting notice while the agent's sandbox is weaker than usual (the statement itself is in the transcript).
  const policyWarning = policyNotice(state);
  return (
    <Box flexDirection="column" paddingX={1}>
      <Box flexDirection={stacked ? "column" : "row"} justifyContent="space-between">
        <Text><Text color={connection[0]}>●</Text> <Text dimColor>{joinFields(connection[1], info)}</Text>{metered ? <Text color="yellow"> · {metered}</Text> : null}</Text>
        {right ? (
          <Box justifyContent="space-between">
            <Text>
              {showNames ? names.map((name, index) => (
                <Text key={index}>{index ? <Text dimColor> · </Text> : null}<Text color={colorFor(name)} bold={room.participants[index]?.id === room.selfId}>{name}</Text></Text>
              )) : <Text dimColor>{summary}</Text>}
            </Text>
            {details ? (
              <Text>
                <Text dimColor>{people && !stacked ? " · " : ""}</Text>
                {spend ? <Text {...(capNear ? { color: "yellow" } : { dimColor: true })}>{spend}</Text> : null}
                <Text dimColor>{spend && room.roomCode ? " · " : ""}{room.roomCode ?? ""}</Text>
              </Text>
            ) : null}
          </Box>
        ) : null}
      </Box>
      {contextLeft !== undefined && contextLeft <= 40 ? <Text {...(contextLeft <= 15 ? { color: "yellow" } : { dimColor: true })}>Context left until auto-compact: {contextLeft}%{canCompact(room) ? " · /compact to free space" : ""}</Text> : null}
      {policyWarning ? <Text color="yellow">⚠ {policyWarning}</Text> : null}
      {notice ? <Text color="yellow">{notice}</Text> : null}
    </Box>
  );
}

export function QueueTray({ state, width }: { state: SessionState; width: number }): React.JSX.Element | null {
  const { queue } = state.room;
  if (!queue.length) return null;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text dimColor>Up next</Text>
      {queue.slice(0, 3).map((prompt, index) => { const { author, editors } = promptByline(state.room, prompt); return (
        <Box key={prompt.promptId} flexDirection="column">
          <Box>
            <Box flexShrink={0}><Text dimColor>  {index + 1}. </Text><Text color={colorFor(prompt.participantName)}>{truncateName(oneLine(author), Math.max(14, Math.floor(width / 3)))}</Text></Box>
            <Text dimColor wrap="truncate-end">  {oneLine(prompt.text)}</Text>
          </Box>
          {editors ? <Text dimColor wrap="truncate-end">     ↳ {oneLine(editors)}</Text> : null}
        </Box>
      ); })}
      {queue.length > 3 ? <Text dimColor>  … {queue.length - 3} more</Text> : null}
    </Box>
  );
}

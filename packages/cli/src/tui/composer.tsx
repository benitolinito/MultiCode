import React from "react";
import { Box, Text, type Key } from "ink";
import stringWidth from "string-width";
import { formatCost, formatTokens, usageTotals } from "@multicode/protocol";
import { canCompact, contextView, promptAllowance } from "@multicode/protocol/room-reducer";
import { oneLine, policyNotice, type SessionState, type SlashCommand } from "../session-model.js";
import { colorFor, nextCursor, previousCursor } from "./text.js";
import { accent } from "./theme.js";

export interface Draft { text: string; cursor: number }

export const emptyDraft: Draft = { text: "", cursor: 0 };

/** The keys the composer reads; ink's Key satisfies it. */
type DraftKey = Partial<Pick<Key, "leftArrow" | "rightArrow" | "home" | "end" | "ctrl" | "meta" | "backspace" | "delete">>;

/**
 * Applies one editing key to the draft. Returns the same `draft` reference when
 * the key is handled but changes nothing (backspace at the start), and undefined
 * when the key is not an editing key.
 */
export function editDraft(draft: Draft, input: string, key: DraftKey): Draft | undefined {
  const next = editedDraft(draft, input, key);
  if (!next) return undefined;
  return next.text === draft.text && next.cursor === draft.cursor ? draft : next;
}

/**
 * The cursor one line up (-1) or down (1) in a draft of several lines, at the same column or the line's end; undefined
 * on the first line going up or the last going down.
 */
export function verticalCursor({ text, cursor }: Draft, direction: -1 | 1): number | undefined {
  const start = text.lastIndexOf("\n", cursor - 1) + 1, column = cursor - start;
  if (direction < 0) {
    if (start === 0) return undefined;
    const previous = text.lastIndexOf("\n", start - 2) + 1;
    return Math.min(previous + column, start - 1);
  }
  const end = text.indexOf("\n", cursor);
  if (end === -1) return undefined;
  const after = text.indexOf("\n", end + 1);
  return Math.min(end + 1 + column, after === -1 ? text.length : after);
}

function editedDraft({ text, cursor }: Draft, input: string, key: DraftKey): Draft | undefined {
  if (key.leftArrow) return { text, cursor: previousCursor(text, cursor) };
  if (key.rightArrow) return { text, cursor: nextCursor(text, cursor) };
  if (key.home || (key.ctrl && input === "a")) return { text, cursor: 0 };
  if (key.end || (key.ctrl && input === "e")) return { text, cursor: text.length };
  if (key.ctrl && input === "u") return { text: text.slice(cursor), cursor: 0 };
  if (key.ctrl && input === "w") {
    const start = text.slice(0, cursor).replace(/\S+\s*$/, "").length;
    return { text: text.slice(0, start) + text.slice(cursor), cursor: start };
  }
  if (key.backspace || key.delete) {
    const start = previousCursor(text, cursor);
    return cursor > 0 ? { text: text.slice(0, start) + text.slice(cursor), cursor: start } : { text, cursor };
  }
  if (input && !key.ctrl && !key.meta) {
    const typed = input.replace(/\r\n?/g, "\n");
    return { text: text.slice(0, cursor) + typed + text.slice(cursor), cursor: cursor + typed.length };
  }
  return undefined;
}

export function Composer({ draft, placeholder, active, hint }: { draft: Draft; placeholder: string; active: boolean; hint?: string | undefined }): React.JSX.Element {
  const before = draft.text.slice(0, draft.cursor);
  const end = nextCursor(draft.text, draft.cursor);
  const at = draft.text.slice(draft.cursor, end);
  const after = draft.text.slice(end);
  return (
    <Box borderStyle="single" borderLeft={false} borderRight={false} borderColor="gray">
      <Box flexShrink={0}><Text bold color={active ? accent : "gray"}>› </Text></Box>
      <Box flexGrow={1}>
        {draft.text
          ? <Text>{before}<Text inverse>{at === "\n" || !at ? " " : at}</Text>{at === "\n" ? "\n" : ""}{after}</Text>
          : <Text>{active ? <Text inverse> </Text> : null}<Text dimColor>{placeholder}</Text></Text>}
      </Box>
      {!draft.text && hint ? <Text dimColor>{hint}</Text> : null}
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
  const connection = { starting: ["yellow", "starting"], connected: ["green", "connected"], reconnecting: ["yellow", "reconnecting"], lost: ["red", "disconnected"], ended: ["gray", "ended"] }[state.connection] as [string, string];
  const { room } = state, config = room.agentConfig;
  const agent = config?.displayName, mode = config?.permissionMode && `${config.permissionMode} mode`;
  const effort = config?.effort && `${config.effort} effort`;
  const totals = usageTotals(room.usage), allowance = promptAllowance(room);
  // The host sees what the room has cost; a limited participant sees how many prompts they have used.
  const spend = room.localRole === "host"
    ? (totals.costUsd !== undefined ? formatCost(totals.costUsd) : totals.tokens ? `${formatTokens(totals.tokens)} tokens` : "")
    : allowance.limited ? `${allowance.used}/${allowance.limit} prompts` : "";
  // Budget complete fields in terminal cells. Keep the mode and room visible even
  // when a long model name or a busy room would push the two sides together.
  const columns = width - 2;
  const names = room.participants.map((person) => oneLine(person.name));
  const summary = names.length ? `${names.length} in room` : "";
  const showNames = names.length > 0 && names.length <= 3 && stringWidth(joinFields(...names, spend, room.roomCode)) <= columns;
  const details = joinFields(spend, room.roomCode);
  const people = showNames ? joinFields(...names) : summary;
  const right = joinFields(people, details);
  const remaining = columns - stringWidth(right) - (right ? 2 : 0);
  const base = joinFields(`● ${connection[1]}`, agent);
  const stacked = remaining < stringWidth(joinFields(base, mode));
  const budget = stacked ? columns : remaining;
  const info = [
    joinFields(agent, state.billing, config?.model, effort, mode),
    joinFields(agent, config?.model, effort, mode),
    joinFields(agent, config?.model, mode),
  ].find((candidate) => stringWidth(joinFields(`● ${connection[1]}`, candidate)) <= budget) ?? joinFields(agent, mode);
  // As in Claude Code: say nothing until the context is getting full.
  const context = contextView(room), contextLeft = context && 100 - context.percentUsed;
  // A lasting notice while the agent's sandbox is weaker than usual (the statement itself is in the transcript).
  const policyWarning = policyNotice(state);
  return (
    <Box flexDirection="column" paddingX={1}>
      <Box flexDirection={stacked ? "column" : "row"} justifyContent="space-between">
        <Text><Text color={connection[0]}>●</Text> <Text dimColor>{joinFields(connection[1], info)}</Text></Text>
        {right ? (
          <Box justifyContent="space-between">
            <Text>
              {showNames ? names.map((name, index) => (
                <Text key={index}>{index ? <Text dimColor> · </Text> : null}<Text color={colorFor(name)} bold={room.participants[index]?.id === room.selfId}>{name}</Text></Text>
              )) : <Text dimColor>{summary}</Text>}
            </Text>
            {details ? <Text dimColor>{people && !stacked ? " · " : ""}{details}</Text> : null}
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
      {queue.slice(0, 3).map((prompt, index) => (
        <Box key={prompt.promptId}>
          <Text dimColor>  {index + 1}. </Text>
          <Box width={Math.min(Math.floor(width / 3), stringWidth(prompt.participantId === state.room.selfId ? "You" : prompt.participantName))} flexShrink={0}>
            <Text color={colorFor(prompt.participantName)} wrap="truncate-end">{prompt.participantId === state.room.selfId ? "You" : oneLine(prompt.participantName)}</Text>
          </Box>
          <Text dimColor wrap="truncate-end">  {oneLine(prompt.text)}</Text>
        </Box>
      ))}
      {queue.length > 3 ? <Text dimColor>  … {queue.length - 3} more</Text> : null}
    </Box>
  );
}

import React from "react";
import { Box, Text, type Key } from "ink";
import { formatCost, formatTokens, usageTotals } from "@multicode/protocol";
import { canCompact, contextView, promptAllowance } from "@multicode/protocol/room-reducer";
import { policyNotice, type SessionState, type SlashCommand } from "../session-model.js";
import { colorFor, nextCursor, previousCursor, truncate } from "./text.js";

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

export function Composer({ draft, placeholder, active }: { draft: Draft; placeholder: string; active: boolean }): React.JSX.Element {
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

export function Suggestions({ commands, selected }: { commands: SlashCommand[]; selected: number }): React.JSX.Element {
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

export function StatusLine({ state, notice, width }: { state: SessionState; notice?: string | undefined; width: number }): React.JSX.Element {
  const connection = { starting: ["yellow", "starting"], connected: ["green", "connected"], reconnecting: ["yellow", "reconnecting"], lost: ["red", "disconnected"], ended: ["gray", "ended"] }[state.connection] as [string, string];
  const { room } = state, config = room.agentConfig;
  const agent = config ? [config.displayName, state.billing, config.model, config.effort ? `${config.effort} effort` : undefined, config.permissionMode ? `${config.permissionMode} mode` : undefined].filter(Boolean).join(" · ") : "";
  const people = room.participants.length ? `${room.participants.length} in room` : "";
  const totals = usageTotals(room.usage), allowance = promptAllowance(room);
  // The host sees what the room has cost; a limited participant sees how many prompts they have used.
  const spend = room.localRole === "host"
    ? (totals.costUsd !== undefined ? formatCost(totals.costUsd) : totals.tokens ? `${formatTokens(totals.tokens)} tokens` : "")
    : allowance.limited ? `${allowance.used}/${allowance.limit} prompts` : "";
  const right = [spend, people, room.roomCode].filter(Boolean).join(" · ");
  // As in Claude Code: say nothing until the context is getting full.
  const context = contextView(room), contextLeft = context && 100 - context.percentUsed;
  // A lasting notice while the agent's sandbox is weaker than usual (the statement itself is in the transcript).
  const policyWarning = policyNotice(state);
  return (
    <Box flexDirection="column" paddingX={1}>
      <Box justifyContent="space-between" width={width - 2}>
        <Text wrap="truncate-end"><Text color={connection[0]}>●</Text> <Text dimColor>{connection[1]}{agent ? ` · ${agent}` : ""}</Text></Text>
        <Text dimColor>{right}</Text>
      </Box>
      {contextLeft !== undefined && contextLeft <= 40 ? <Text {...(contextLeft <= 15 ? { color: "yellow" } : { dimColor: true })}>Context left until auto-compact: {contextLeft}%{canCompact(room) ? " · /compact to free space" : ""}</Text> : null}
      {policyWarning ? <Text color="yellow" wrap="truncate-end">⚠ {policyWarning}</Text> : null}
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
        <Text key={prompt.promptId} wrap="truncate-end">
          <Text dimColor>  {index + 1}. </Text>
          <Text color={colorFor(prompt.participantName)}>{prompt.participantId === state.room.selfId ? "You" : prompt.participantName}</Text>
          <Text dimColor>  {truncate(prompt.text.replace(/\s+/g, " "), width - prompt.participantName.length - 10)}</Text>
        </Text>
      ))}
      {queue.length > 3 ? <Text dimColor>  … {queue.length - 3} more</Text> : null}
    </Box>
  );
}

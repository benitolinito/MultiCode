import React from "react";
import { Box, Text, useAnimation } from "ink";
import stringWidth from "string-width";
import { describeAgentStatus, reasoningHeadline, type AgentPlanItem } from "@multicode/protocol";
import { promptAuthor, type OpenStream, type RunningTool } from "@multicode/protocol/room-reducer";
import { oneLine, type SessionState } from "../session-model.js";
import { formatDuration, outputPreview, spinnerFrames, truncate } from "./text.js";
import { Blink, Result, ToolLabel } from "./gutter.js";
import { accent, shimmer, workingFrames } from "./theme.js";

export function Spinner({ color = accent }: { color?: string }): React.JSX.Element {
  const { frame } = useAnimation({ interval: 90 });
  return <Text color={color}>{spinnerFrames[frame % spinnerFrames.length]}</Text>;
}

/** Claude Code's working star: · ✢ ✳ ✶ ✻ ✽ and back. */
function WorkingStar({ color }: { color: string }): React.JSX.Element {
  const { frame } = useAnimation({ interval: 120 });
  return <Box width={2} flexShrink={0}><Text color={color}>{workingFrames[frame % workingFrames.length]}</Text></Box>;
}

/** A light that sweeps across the working text, as in Claude Code, so a long turn still looks alive. */
function Shimmer({ text, color }: { text: string; color: string }): React.JSX.Element {
  const { frame } = useAnimation({ interval: 80 });
  const characters = Array.from(text);
  // The light crosses, then rests off the end for a beat before the next pass.
  const at = frame % (characters.length + 12) - 3;
  return (
    <Text color={color} wrap="truncate-end">
      {characters.slice(0, Math.max(0, at))}
      <Text color={shimmer}>{characters.slice(Math.max(0, at), Math.max(0, at + 3))}</Text>
      {characters.slice(Math.max(0, at + 3))}
    </Text>
  );
}

/** Claude Code's todo list: ☒ done (struck through), ◼ in progress, ☐ to do. */
export function PlanList({ items, width }: { items: AgentPlanItem[]; width: number }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      {items.map((item, index) => (
        <Text key={index} wrap="truncate-end">
          {item.status === "completed"
            ? <Text color="green">☒ <Text dimColor strikethrough>{truncate(item.text, width)}</Text></Text>
            : item.status === "in_progress"
              ? <Text color={accent} bold>◼ {truncate(item.text, width)}</Text>
              : <Text>☐ {truncate(item.text, width)}</Text>}
        </Text>
      ))}
    </Box>
  );
}

/**
 * The line under a running turn: Claude Code's working star, then what the agent is thinking about, a retry or limit it
 * reported, or who it is working for, and how long it has been at it.
 */
export function WorkingLine({ state, canStop, width, thinking }: { state: SessionState; canStop: boolean; width: number; thinking?: OpenStream | undefined }): React.JSX.Element {
  const { time } = useAnimation({ interval: 1_000 });
  void time;
  const { activePrompt, activePromptStartedAt, selfId } = state.room;
  // Whole seconds, as in Claude Code: tenths flicker on a line that redraws every second.
  const startedAt = activePromptStartedAt ?? thinking?.startedAt, ms = startedAt ? Math.max(0, Date.now() - startedAt) : undefined;
  const elapsed = ms === undefined ? undefined : ms < 1_000 ? "0s" : formatDuration(ms);
  const author = activePrompt ? oneLine(promptAuthor(state.room, activePrompt)) : undefined;
  // "your prompt", "Ada's prompt", or "the prompt by Ada (edited by Grace)".
  const whose = activePrompt?.editedBy?.length ? `the prompt by ${author === undefined ? "" : author.replace(/^You /, "you ")}` : `${activePrompt?.participantId === selfId ? "your" : `${author}'s`} prompt`;
  const agent = state.room.agentConfig?.displayName ?? "Agent";
  const headline = thinking ? reasoningHeadline(thinking.text, true) : undefined;
  const label = headline ? `${headline}…` : `${agent} is working${author ? ` on ${whose}` : ""}…`;
  const compact = headline ? `${headline}…` : author ? `Working · ${author}` : "Working…";
  const detail = [elapsed, canStop ? "esc to stop" : undefined].filter(Boolean).join(" · ");
  const suffix = detail ? ` (${detail})` : "";
  const warning = state.status?.tone === "warning";
  return (
    <Box marginTop={1}>
      <WorkingStar color={warning ? "yellow" : accent} />
      {state.status
        ? <Text color={warning ? "yellow" : accent} wrap="truncate-end">{describeAgentStatus(state.status)}</Text>
        : <Shimmer text={stringWidth(label + suffix) <= width - 2 ? label : compact} color={accent} />}
      <Box flexShrink={0}><Text dimColor>{suffix}</Text></Box>
    </Box>
  );
}

/** The tools still running, each with a spinner and its latest line of output. */
export function LiveTools({ tools, outputs }: { tools: RunningTool[]; outputs: SessionState["outputs"] }): React.JSX.Element | null {
  if (!tools.length) return null;
  return (
    <Box flexDirection="column" marginTop={1}>
      {tools.map((tool) => {
        const last = outputPreview(outputs[tool.itemId] ?? "", true, 1).lines[0], detail = oneLine(tool.detail);
        return (
          <Box key={tool.itemId} flexDirection="column">
            <Box><Blink color="gray" /><ToolLabel name={tool.name} detail={detail} /></Box>
            <Result><Text dimColor wrap="truncate-end">{last || "Running…"}</Text></Result>
          </Box>
        );
      })}
    </Box>
  );
}

import React from "react";
import { Box, Text, useAnimation } from "ink";
import { describeAgentStatus, reasoningHeadline, type AgentPlanItem } from "@multicode/protocol";
import type { OpenStream, RunningTool } from "@multicode/protocol/room-reducer";
import { oneLine, type SessionState } from "../session-model.js";
import { formatDuration, outputPreview, spinnerFrames, truncate } from "./text.js";
import { Gutter, Result } from "./transcript.js";

export function Spinner({ color = "cyan" }: { color?: string }): React.JSX.Element {
  const { frame } = useAnimation({ interval: 90 });
  return <Text color={color}>{spinnerFrames[frame % spinnerFrames.length]}</Text>;
}

/** "✻ Planning the fix… (8s)": what the agent is thinking about, as Codex shows it. */
export function ThinkingLine({ thinking }: { thinking: OpenStream }): React.JSX.Element {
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
export function PlanList({ items, width }: { items: AgentPlanItem[]; width: number }): React.JSX.Element {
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

export function WorkingLine({ state, canStop }: { state: SessionState; canStop: boolean }): React.JSX.Element {
  const { time } = useAnimation({ interval: 1_000 });
  void time;
  const { activePrompt, activePromptStartedAt, selfId } = state.room;
  const elapsed = activePromptStartedAt ? formatDuration(Date.now() - activePromptStartedAt) : undefined;
  const author = activePrompt ? (activePrompt.participantId === selfId ? "your" : `${activePrompt.participantName}'s`) : undefined;
  const agent = state.room.agentConfig?.displayName ?? "Agent";
  return (
    <Box marginTop={1}>
      <Box width={2}><Spinner /></Box>
      {state.status
        ? <Text color={state.status.tone === "warning" ? "yellow" : "cyan"} wrap="truncate-end">{describeAgentStatus(state.status)}</Text>
        : <Text color="cyan">{agent} is working{author ? ` on ${author} prompt` : ""}…</Text>}
      <Text dimColor> ({[elapsed, canStop ? "esc to stop" : undefined].filter(Boolean).join(" · ")})</Text>
    </Box>
  );
}

/** The tools still running, each with a spinner and its latest line of output. */
export function LiveTools({ tools, outputs, width }: { tools: RunningTool[]; outputs: SessionState["outputs"]; width: number }): React.JSX.Element {
  return (
    <>
      {tools.map((tool) => {
        const last = outputPreview(outputs[tool.itemId] ?? "", true, 1).lines[0], detail = oneLine(tool.detail);
        return (
          <Box key={tool.itemId} marginTop={1} flexDirection="column">
            <Box><Box width={2}><Spinner color="yellow" /></Box><Text><Text bold>{tool.name}</Text>{detail ? <Text>({truncate(detail, width - tool.name.length - 8)})</Text> : null}</Text></Box>
            {last ? <Result><Text dimColor wrap="truncate-end">{last}</Text></Result> : null}
          </Box>
        );
      })}
    </>
  );
}

import React from "react";
import { Box, Text } from "ink";
import { describeUsage, promptCount, usageTotals, type RoomParticipant } from "@multicode/protocol";
import { renderTerminalMarkdown } from "../markdown.js";
import { roleName } from "@multicode/protocol/room-reducer";
import type { TranscriptItem } from "../session-model.js";
import { PlanList } from "./live.js";
import { colorFor, formatDuration, outputPreview, truncate } from "./text.js";

export function Gutter({ symbol, color, dim }: { symbol: string; color?: string; dim?: boolean }): React.JSX.Element {
  return <Box width={2} flexShrink={0}><Text {...(color ? { color } : {})} dimColor={Boolean(dim)}>{symbol}</Text></Box>;
}

export function Result({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <Box>
      <Box width={5} flexShrink={0}><Text dimColor>  ⎿  </Text></Box>
      <Box flexDirection="column" flexGrow={1}>{children}</Box>
    </Box>
  );
}

export function ToolHeader({ name, detail, width, color, symbol }: { name: string; detail: string; width: number; color: string; symbol: string }): React.JSX.Element {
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
      const good = item.outcome === "approved" || item.outcome === "answered", expired = item.outcome === "expired";
      const label = { approved: "Allowed", denied: "Denied", stopped: "Denied and stopped", answered: "Answered", skipped: "Skipped", expired: "Expired" }[item.outcome];
      return (
        <Box marginTop={1}>
          {expired ? <Gutter symbol="○" dim /> : <Gutter symbol={good ? "✓" : "✗"} color={good ? "green" : "yellow"} />}
          <Text><Text bold={!expired} dimColor={expired}>{label}</Text> <Text dimColor>{truncate(item.text, width - label.length - 4)}</Text></Text>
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

export function ParticipantLine({ participant, self }: { participant: RoomParticipant; self: boolean }): React.JSX.Element {
  return <Text><Text color={colorFor(participant.name)} bold>{participant.name}</Text>{self ? <Text dimColor> (you)</Text> : null} <Text dimColor>{roleName(participant)}</Text></Text>;
}

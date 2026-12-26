import React from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import { describeSpend, describeUsage, promptCount, shortParticipantId, usageTotals, type RoomParticipant } from "@multicode/protocol";
import { renderTerminalMarkdown } from "../markdown.js";
import { roleName } from "@multicode/protocol/room-reducer";
import { promptBy, type TranscriptItem } from "../session-model.js";
import { ApprovalInFull } from "./decisions.js";
import { Gutter, Result, ToolLabel } from "./gutter.js";
import { Header, type Tip } from "./header.js";
import { PlanList } from "./live.js";
import { colorFor, formatDuration, outputPreview, truncate, truncatePath, wrapText } from "./text.js";
import { accent, mark } from "./theme.js";

/** The agent's reply, after Claude Code's ⏺; the same while it streams and once it is in the scrollback. */
export function AgentReply({ text, width }: { text: string; width: number }): React.JSX.Element {
  return (
    <Box marginTop={1}>
      <Gutter symbol={mark} />
      <Box flexGrow={1}><Text>{wrapText(renderTerminalMarkdown(text, width - 2), width - 2)}</Text></Box>
    </Box>
  );
}

/** The welcome box's keys: what the host and a participant most need first, on one line. */
const tips: Record<"host" | "join", Tip[]> = {
  // The invite prints right under the box, so the host's line has no /invite: it fits 44 columns whole.
  host: [["/", "commands"], ["shift+tab", "mode"], ["esc", "stop"]],
  join: [["/", "commands"], ["esc", "stop"], ["ctrl+c twice", "leave"]],
};

export function TranscriptEntry({ item, width, afterTool }: { item: TranscriptItem; width: number; afterTool: boolean }): React.JSX.Element {
  switch (item.kind) {
    case "banner":
      return <Header cwd={item.cwd} title={item.title} width={width} tips={item.mode ? tips[item.mode] : []} />;
    case "log": {
      const color = item.level === "success" ? "green" : item.level === "warning" ? "yellow" : item.level === "error" ? "red" : undefined;
      const symbol = item.level === "success" ? "✓" : item.level === "warning" ? "!" : item.level === "error" ? "✗" : "·";
      // Notes sit together; an error stands apart, as a block of its own (after a plan, say: "Claude exited").
      return (
        <Box marginTop={item.level === "error" ? 1 : 0}>
          <Gutter symbol={symbol} {...(color ? { color } : {})} dim={item.level === "info"} />
          <Text {...(item.level === "error" ? { color: "red" } : {})} dimColor={item.level === "info" || item.level === "success"}>{item.text}</Text>
        </Box>
      );
    }
    case "invite":
      // A room notice, not the agent's: the · of the notes above it. The command and the invite keep lines of their own,
      // so either can be copied whole.
      return (
        <Box flexDirection="column" marginTop={1}>
          <Box><Gutter symbol="·" dim /><Box flexGrow={1}><Text>Invite teammates<Text dimColor>: run this, then paste the invite</Text></Text></Box></Box>
          <Box flexDirection="column" paddingLeft={2}>
          <Text color={accent}>{item.command}</Text>
          <Text><Text bold>{item.invite}</Text><Text dimColor>  (keep it private)</Text></Text>
          {item.expanded ? <>
            <Text dimColor>In VS Code, run "MultiCode: Join Room" and paste the invite.</Text>
            <Text dimColor>Joining guide: https://multicode.party/join/</Text>
          </> : null}
          {item.localOnly ? <Text color="yellow">Only this machine can reach this room. Host without --local to invite people elsewhere.</Text> : null}
          </Box>
        </Box>
      );
    case "prompt": {
      const color = colorFor(item.author);
      const name = promptBy(item), author = <Text color={color} bold>{name}</Text>;
      // Beside its author, or under a name that would leave the text too little room.
      return (
        <Box marginTop={1} flexDirection="column">
          {stringWidth(name) <= Math.max(16, width / 3)
            ? <Box>
              <Gutter symbol="›" color={color} />
              <Box flexShrink={0} marginRight={2}>{author}</Box>
              <Box flexGrow={1}><Text>{wrapText(item.text, width - 4 - stringWidth(name))}</Text></Box>
            </Box>
            : <>
              <Box><Gutter symbol="›" color={color} />{author}</Box>
              <Box paddingLeft={2}><Text>{wrapText(item.text, width - 2)}</Text></Box>
            </>}
          {item.edited ? <Box paddingLeft={2}><Text dimColor>↳ {item.edited}</Text></Box> : null}
          {item.images ? <Box paddingLeft={2}><Text dimColor>↳ {item.images === 1 ? "1 image attached" : `${item.images} images attached`}</Text></Box> : null}
          {item.steered ? <Box paddingLeft={2}><Text dimColor>↳ steered this turn</Text></Box> : null}
        </Box>
      );
    }
    case "message":
      return <AgentReply text={item.text} width={width} />;
    case "thinking": {
      // Folded to one line, as in Claude Code; /thinking prints the whole thought.
      const heading = `${item.full ? "Thinking" : "Thought"}${item.durationMs !== undefined ? ` for ${formatDuration(item.durationMs)}` : ""}${item.headline ? ` · ${item.headline}` : ""}`;
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol="✻" dim /><Text dimColor italic wrap="truncate-end">{heading}</Text></Box>
          {item.full ? <Box paddingLeft={2}><Text dimColor>{renderTerminalMarkdown(item.text, width - 2)}</Text></Box> : null}
        </Box>
      );
    }
    case "tool": {
      const color = item.status === "completed" ? "green" : item.status === "failed" ? "red" : "yellow";
      const { lines, hidden } = outputPreview(item.output, item.status === "failed");
      const timing = item.durationMs !== undefined && item.durationMs >= 1_000 ? ` · ${formatDuration(item.durationMs)}` : "";
      return (
        <Box marginTop={afterTool ? 0 : 1} flexDirection="column">
          <Box>
            <Gutter symbol={mark} color={color} />
            <ToolLabel name={item.name} detail={item.detail} />
          </Box>
          <Result>
            {lines.length
              ? lines.map((line, index) => <Text key={index} wrap="truncate-end" dimColor={item.status !== "failed"} {...(item.status === "failed" ? { color: "red" } : {})}>{line}</Text>)
              : <Text dimColor>{item.status === "completed" ? "Done" : item.status === "failed" ? "Failed" : "Interrupted"}{timing}</Text>}
            {hidden ? <Text dimColor>… +{hidden} line{hidden === 1 ? "" : "s"}{timing}</Text> : null}
          </Result>
        </Box>
      );
    }
    case "request":
      return <ApprovalInFull approval={item.approval} width={width} />;
    case "decision": {
      const good = item.outcome === "approved" || item.outcome === "answered", expired = item.outcome === "expired";
      // Skipping a question is a choice, not a failure: a quiet dash, not a ✗.
      const quiet = expired || item.outcome === "skipped";
      const label = { approved: "Allowed", denied: "Denied", stopped: "Denied and stopped", answered: "Answered", skipped: "Skipped", expired: "Expired" }[item.outcome];
      return (
        <Box marginTop={1}>
          {quiet ? <Gutter symbol={expired ? "○" : "–"} dim /> : <Gutter symbol={good ? "✓" : "✗"} color={good ? "green" : "yellow"} />}
          {/* "Skipped · Storage · Ada", beside "Answered Storage: Environment variable · Ada": the question, not a skipped storage. */}
          <Text><Text bold={!quiet} dimColor={quiet}>{label}</Text><Text dimColor>{item.outcome === "skipped" ? " · " : " "}{truncate(item.text, width - label.length - 6)}</Text></Text>
        </Box>
      );
    }
    case "diff":
      return (
        <Box marginTop={1} flexDirection="column">
          <Box>
            <Gutter symbol={mark} />
            <Text><Text bold>{item.files.length} file{item.files.length === 1 ? "" : "s"} changed</Text> <Text color="green">+{item.additions}</Text> <Text color="red">−{item.deletions}</Text></Text>
          </Box>
          <Result>
            {item.files.slice(0, 8).map((file) => (
              <Text key={file.path}>{truncatePath(file.path, width - 20)} {file.binary ? <Text dimColor>binary</Text> : <>{file.additions || !file.deletions ? <Text color="green">+{file.additions}</Text> : null}{file.additions && file.deletions ? " " : null}{file.deletions ? <Text color="red">−{file.deletions}</Text> : null}</>}</Text>
            ))}
            {item.files.length > 8 ? <Text dimColor>… {item.files.length - 8} more</Text> : null}
          </Result>
        </Box>
      );
    case "plan":
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol={mark} /><Text bold>Tasks</Text><Text dimColor> · {item.items.filter((entry) => entry.status === "completed").length}/{item.items.length} done</Text></Box>
          <Result><PlanList items={item.items} width={width - 6} /></Result>
        </Box>
      );
    case "turn":
      return (
        <Box marginTop={1}>
          <Text dimColor>{item.status ? `✻ Turn ${item.status}` : "✻ Done"}{item.durationMs !== undefined && item.durationMs >= 1_000 ? ` in ${formatDuration(item.durationMs)}` : ""}</Text>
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
          <Box><Gutter symbol={mark} color={accent} /><Text bold>{item.participants.length} in the room</Text></Box>
          <Result>{item.participants.map((participant) => <ParticipantLine key={participant.id} participant={participant} self={participant.id === item.selfId} />)}</Result>
        </Box>
      );
    case "found": {
      const more = item.total - item.hits.length;
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol={mark} color={accent} /><Text>{item.total ? <Text bold>{item.total === 1 ? "1 match" : `${item.total} matches`}</Text> : <Text bold>No matches</Text>}<Text dimColor> for “{item.query}”</Text></Text></Box>
          {item.hits.length ? (
            <Result>
              {item.hits.map((hit, index) => (
                <Text key={index} wrap="truncate-end"><Text color={colorFor(hit.source)}>{hit.source}</Text><Text dimColor>  {hit.before}</Text><Text bold color={accent}>{hit.match}</Text><Text dimColor>{hit.after}</Text></Text>
              ))}
              {more > 0 ? <Text dimColor>and {more} more · search your terminal's scrollback (often Cmd+F) for all of them</Text> : null}
            </Result>
          ) : null}
        </Box>
      );
    }
    case "usage": {
      if (!item.usage.length) return <Box marginTop={1}><Gutter symbol={mark} color={accent} /><Text>No prompts have run yet.</Text></Box>;
      const width = Math.max(...item.usage.map((entry) => entry.name.length));
      const totals = usageTotals(item.usage);
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol={mark} color={accent} /><Text bold>Usage in this room</Text></Box>
          <Result>
            {item.usage.map((entry, index) => <Text key={index}><Text color={colorFor(entry.name)}>{entry.name.padEnd(width)}</Text>  <Text dimColor>{describeUsage(entry, item.promptLimit)}</Text></Text>)}
            <Text><Text bold>{"Total".padEnd(width)}</Text>  <Text dimColor>{describeUsage(totals)}</Text></Text>
            {item.promptLimit ? <Text dimColor>Limit: {promptCount(item.promptLimit)} per participant · the host and reviewers are exempt</Text> : null}
            {item.spendLimitUsd ? <Text dimColor>Spending cap: {describeSpend(totals.costUsd ?? 0, item.spendLimitUsd)} · the queue pauses when the room reaches it</Text> : null}
            {totals.costUsd !== undefined ? <Text dimColor>Cost is the agent's estimate; on a plan it is the API-equivalent price.</Text> : null}
          </Result>
        </Box>
      );
    }
    case "help":
      return (
        <Box marginTop={1} flexDirection="column">
          <Box><Gutter symbol={mark} color={accent} /><Text bold>Commands</Text></Box>
          <Result>
            {item.commands.map((command) => <Text key={command.name}><Text color={accent}>{command.name}</Text>{command.args ? <Text dimColor> {command.args}</Text> : null} <Text dimColor>— {command.description}</Text></Text>)}
            <Text dimColor>esc or ctrl+c stops the agent · ctrl+c twice leaves · shift+tab switches mode (host) · \ then enter or ctrl+j adds a line · ↑ recalls earlier prompts · {process.platform === "win32" ? "alt+v" : "ctrl+v"} pastes an image</Text>
          </Result>
        </Box>
      );
  }
}

function ParticipantLine({ participant, self }: { participant: RoomParticipant; self: boolean }): React.JSX.Element {
  return <Text><Text color={colorFor(participant.name)} bold>{participant.name}</Text>{self ? <Text dimColor> (you)</Text> : null} <Text dimColor>{roleName(participant)}{self || participant.host ? "" : ` · ${shortParticipantId(participant.id)}`}</Text></Text>;
}

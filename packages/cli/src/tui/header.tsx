import { homedir } from "node:os";
import { sep } from "node:path";
import React from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import { productVersion } from "@multicode/protocol";
import { sanitizeTerminalText } from "../terminal-text.js";
import { accent } from "./theme.js";

function directory(cwd: string): string {
  const home = homedir();
  const path = cwd === home || cwd.startsWith(home + sep) ? "~" + cwd.slice(home.length) : cwd;
  return sanitizeTerminalText(path).replace(/[\n\t]/g, " ");
}

/** A key and what it does, for the welcome box's tips. */
export type Tip = readonly [key: string, action: string];

/** The welcome box is never wider than this, as in Claude Code: on a wide terminal it stays a box, not a band. */
const boxWidth = 72;
/** Below this many columns the box gives way to one line. */
const boxMinimum = 44;

/** MultiCode's two brackets, in terminal cells. */
function Logo(): React.JSX.Element {
  return (
    <Box aria-hidden flexShrink={0} marginRight={2}>
      <Text color={accent}>{" ▄█▀\n██  \n ▀█▄"}</Text>
      <Text bold>{" ▀█▄\n   ██\n ▄█▀"}</Text>
    </Box>
  );
}

/**
 * Claude Code's welcome box: the product and version set in the top border, the logo, what this screen is for, the
 * folder, and one line of keys worth knowing. `compact`, or a terminal too narrow for the box, gets one line instead.
 */
export function Header({ cwd, title, width, tips = [], compact }: { cwd?: string | undefined; title: string; width: number; tips?: readonly Tip[]; compact?: boolean }): React.JSX.Element {
  const folder = cwd ? directory(cwd) : undefined;
  if (compact || width < boxMinimum) {
    return (
      <Box marginY={1} flexDirection="column">
        <Text wrap="truncate-end"><Text bold color={accent}>❮</Text><Text bold>❯ MultiCode</Text><Text dimColor>  ·  {title}</Text></Text>
        {folder ? <Text dimColor wrap="truncate-start">{folder}</Text> : null}
      </Box>
    );
  }
  const inner = Math.min(width, boxWidth);
  const label = ` MultiCode v${productVersion} `;
  const rule = Math.max(0, inner - 5 - stringWidth(label));
  return (
    <Box marginY={1} flexDirection="column" width={inner}>
      <Text><Text color={accent}>╭───</Text><Text bold>{label}</Text><Text color={accent}>{"─".repeat(rule)}╮</Text></Text>
      <Box borderStyle="round" borderTop={false} borderColor={accent} paddingX={2} paddingTop={1} flexDirection="column">
        <Box>
          <Logo />
          <Box flexDirection="column" flexGrow={1} justifyContent="center">
            <Text bold wrap="truncate-end">{title}</Text>
            {folder ? <Text dimColor wrap="truncate-start">{folder}</Text> : null}
          </Box>
        </Box>
        {tips.length ? (
          // One line of keys, as in Claude Code; on a narrow terminal it wraps between tips, never inside one.
          <Box flexWrap="wrap" marginTop={1}>
            {tips.map(([key, action], index) => <Text key={key} wrap="truncate-end">{key}<Text dimColor> {action}{index < tips.length - 1 ? " · " : ""}</Text></Text>)}
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}

import React from "react";
import { Box, Text, useAnimation } from "ink";
import { mark } from "./theme.js";

// The transcript and the live lines both draw these. They live apart from both so that neither module
// imports the other back: in the bundled CLI the TUI is loaded with a dynamic import, which esbuild turns
// into async module initialisers (Ink's yoga has a top-level await), and an import cycle among those never
// settles, so `multicode` would exit without drawing anything.

export function Gutter({ symbol, color, dim }: { symbol: string; color?: string; dim?: boolean }): React.JSX.Element {
  return <Box width={2} flexShrink={0}><Text {...(color ? { color } : {})} dimColor={Boolean(dim)}>{symbol}</Text></Box>;
}

/** Claude Code's ⏺ while something runs: it blinks, so a running tool reads apart from a finished one. */
export function Blink({ color }: { color: string }): React.JSX.Element {
  const { frame } = useAnimation({ interval: 500 });
  return <Box width={2} flexShrink={0}><Text color={color}>{frame % 2 ? " " : mark}</Text></Box>;
}

export function ToolLabel({ name, detail }: { name: string; detail: string }): React.JSX.Element {
  return <Text wrap="truncate-end"><Text bold>{name}</Text>{detail ? <Text dimColor>({detail})</Text> : null}</Text>;
}

export function Result({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <Box>
      <Box width={5} flexShrink={0}><Text dimColor>  ⎿  </Text></Box>
      <Box flexDirection="column" flexGrow={1}>{children}</Box>
    </Box>
  );
}

import React from "react";
import { Box, Text } from "ink";

// The transcript and the live lines both draw these. They live apart from both so that neither module
// imports the other back: in the bundled CLI the TUI is loaded with a dynamic import, which esbuild turns
// into async module initialisers (Ink's yoga has a top-level await), and an import cycle among those never
// settles, so `multicode` would exit without drawing anything.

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

// The TUI's colors and marks, in one place, after Claude Code's: one accent (MultiCode's blue, from the logo) for what is
// MultiCode's own, and the ⏺ mark for whatever the agent says or does, colored by how it went.

/** MultiCode's blue. Terminals without true color get the nearest color they have. */
export const accent = "#4182ff";

/** The agent's mark: its replies, tools and room notices. */
export const mark = "⏺";

/** Claude Code's working glyphs, out and back, so the star seems to breathe. */
export const workingFrames = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

/** The light that sweeps across the working line: the accent, lifted. */
export const shimmer = "#a9c6ff";

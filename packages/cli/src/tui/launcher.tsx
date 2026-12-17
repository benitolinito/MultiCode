import React from "react";
import { Box, Text, useWindowSize } from "ink";
import type { AgentProvider } from "@multicode/protocol";
import { agentExecutable } from "../agent.js";
import { RoomStateStore } from "../room/room-state.js";
import { type AgentLogin, detectAgentLogin, hasPlanConsent, planConsentText, rememberPlanConsent } from "../agent-login.js";
import { Spinner } from "./live.js";
import { maskPastedInvite } from "./text.js";
import { Header } from "./header.js";
import { Composer } from "./composer.js";
import { accent } from "./theme.js";

export type Screen = "launcher" | "join" | "checking" | "consent" | "session";

export type SessionChoice = "resume" | "host-codex" | "host-claude" | "join";

/** A room this checkout's host left paused, which `host --resume` carries on with the same invite. */
export interface PausedRoom { code: string; provider: AgentProvider; local: boolean }
export type FindPausedRoom = (cwd: string) => Promise<PausedRoom | undefined>;

/** The paused room `host --resume` would take back here, if any. A room in a format this build can't read isn't offered. */
export const defaultFindPausedRoom: FindPausedRoom = async (cwd) => {
  const loaded = await new RoomStateStore().load(cwd);
  return loaded.status === "ok" ? { code: loaded.room.code, provider: loaded.room.agent.provider, local: loaded.room.transport.kind === "local" } : undefined;
};

/** How the host's agent is signed in, and whether they already agreed to share a plan. */
export type CheckLogin = (provider: AgentProvider) => Promise<{ login: AgentLogin; consented: boolean }>;
export type AcceptPlan = (provider: AgentProvider) => Promise<void>;

export const defaultCheckLogin: CheckLogin = async (provider) => ({
  login: await detectAgentLogin(provider, agentExecutable(provider)),
  consented: await hasPlanConsent(provider),
});
export const defaultAcceptPlan: AcceptPlan = (provider) => rememberPlanConsent(provider);

export interface Choice { value: SessionChoice; title: string; description: string }

/**
 * The launcher's choices. With a paused room here, resuming it comes first, and hosting says it ends that room: a new
 * room in this checkout replaces the paused one, whose participants are told it ended.
 */
export function launcherChoices(paused?: PausedRoom): Choice[] {
  const ends = paused ? `Ends paused room ${paused.code}` : undefined;
  return [
    ...(paused ? [{ value: "resume" as const, title: `Resume room ${paused.code}`, description: `Carry on with ${paused.provider === "claude" ? "Claude" : "Codex"} and the same invite` }] : []),
    { value: "host-codex", title: "Host with Codex", description: ends ?? "Share a session in this repo" },
    { value: "host-claude", title: "Host with Claude", description: ends ?? "Use Claude Code (experimental)" },
    { value: "join", title: "Join a room", description: "Paste a teammate’s invite" },
  ];
}

export function Launcher({ choices, selected, cwd, notice }: { choices: Choice[]; selected: number; cwd?: string | undefined; notice?: string | undefined }): React.JSX.Element {
  const { columns, rows } = useWindowSize();
  const titleWidth = Math.max(...choices.map((choice) => choice.title.length));
  const menuWidth = titleWidth + 10 + Math.max(...choices.map((choice) => choice.description.length));
  return (
    <Box flexDirection="column" paddingX={1}>
      <Header cwd={cwd} title="One coding agent, your whole team." width={columns - 2} compact={rows < 16} />
      <Text bold>What would you like to do?</Text>
      <Box flexDirection="column" marginTop={1}>
        {choices.map((choice, index) => {
          const active = selected === index;
          return (
            <Text key={choice.value}>
              <Text color={accent}>{active ? "❯ " : "  "}</Text>
              <Text {...(active ? { color: accent } : {})} bold={active}>{index + 1}. {choice.title.padEnd(titleWidth)}</Text>
              {columns >= menuWidth ? <Text dimColor>   {choice.description}</Text> : null}
            </Text>
          );
        })}
      </Box>
      {notice ? <Box marginTop={1}><Text color="red">{notice}</Text></Box> : null}
      <Box marginTop={1}><Text dimColor>↑↓ select · enter confirm · esc quit</Text></Box>
    </Box>
  );
}

export function CheckingLogin({ provider, cwd }: { provider: AgentProvider; cwd?: string | undefined }): React.JSX.Element {
  const name = provider === "claude" ? "Claude" : "Codex";
  return (
    <Box flexDirection="column" paddingX={1}>
      <Header cwd={cwd} title={`Hosting with ${name}`} width={0} compact />
      <Text><Spinner /> Checking how {name} is signed in…</Text>
    </Box>
  );
}

const consentOptions = ["Yes, host with my plan", "No, go back"];

export function PlanConsent({ login, selected, cwd }: { login: AgentLogin; selected: number; cwd?: string | undefined }): React.JSX.Element {
  const text = planConsentText(login);
  return (
    <Box flexDirection="column" paddingX={1}>
      <Header cwd={cwd} title={`Hosting with ${login.provider === "claude" ? "Claude" : "Codex"}`} width={0} compact />
      <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column">
        <Text bold color="yellow">{text.title}</Text>
        <Text>{text.detail}</Text>
        <Box flexDirection="column" marginTop={1}>
          {consentOptions.map((label, index) => (
            <Text key={label} {...(index === selected ? { color: accent } : {})} bold={index === selected}>{index === selected ? "❯ " : "  "}{index + 1}. {label}</Text>
          ))}
        </Box>
        <Text dimColor>MultiCode remembers your answer for {login.provider === "claude" ? "Claude" : "Codex"}.</Text>
      </Box>
      <Text dimColor>↑↓ select · enter confirm · esc back</Text>
    </Box>
  );
}

export function JoinPrompt({ token, error, cwd }: { token: string; error?: string | undefined; cwd?: string | undefined }): React.JSX.Element {
  const text = maskPastedInvite(token);
  return (
    <Box flexDirection="column" paddingX={1}>
      <Header cwd={cwd} title="Join a room" width={0} compact />
      <Text>Paste the invite message or room token.</Text>
      <Text dimColor>The secret stays on this machine.</Text>
      <Box flexDirection="column" marginTop={1}>
        <Composer draft={{ text, cursor: text.length }} active placeholder="Paste the invite message or token…" />
      </Box>
      {error ? <Text color="red">{error}</Text> : null}
      <Text dimColor>enter join · esc back</Text>
    </Box>
  );
}

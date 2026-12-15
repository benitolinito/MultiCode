import React from "react";
import { Box, Text } from "ink";
import type { AgentProvider } from "@multicode/protocol";
import { agentExecutable } from "../agent.js";
import { type AgentLogin, detectAgentLogin, hasPlanConsent, planConsentText, rememberPlanConsent } from "../agent-login.js";
import { Spinner } from "./live.js";
import { maskPastedInvite } from "./text.js";

export type Screen = "launcher" | "join" | "checking" | "consent" | "session";

export type SessionChoice = "host-codex" | "host-claude" | "join";

/** How the host's agent is signed in, and whether they already agreed to share a plan. */
export type CheckLogin = (provider: AgentProvider) => Promise<{ login: AgentLogin; consented: boolean }>;
export type AcceptPlan = (provider: AgentProvider) => Promise<void>;

export const defaultCheckLogin: CheckLogin = async (provider) => ({
  login: await detectAgentLogin(provider, agentExecutable(provider)),
  consented: await hasPlanConsent(provider),
});
export const defaultAcceptPlan: AcceptPlan = (provider) => rememberPlanConsent(provider);

export const choices: Array<{ value: SessionChoice; title: string; description: string }> = [
  { value: "host-codex", title: "Host with Codex", description: "Share a Codex session from this repository" },
  { value: "host-claude", title: "Host with Claude", description: "Share a Claude session from this repository" },
  { value: "join", title: "Join a room", description: "Connect with a teammate's room token" },
];

function Welcome({ cwd }: { cwd?: string | undefined }): React.JSX.Element {
  return (
    <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column" marginBottom={1}>
      <Text><Text color="cyan">✻</Text> <Text bold>MultiCode</Text></Text>
      <Text dimColor>  One coding agent, your whole team.</Text>
      {cwd ? <Text dimColor>  cwd: {cwd}</Text> : null}
    </Box>
  );
}

export function Launcher({ selected, cwd, notice }: { selected: number; cwd?: string | undefined; notice?: string | undefined }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Welcome cwd={cwd} />
      <Text bold> What would you like to do?</Text>
      <Box flexDirection="column" marginTop={1}>
        {choices.map((choice, index) => {
          const active = selected === index;
          return (
            <Text key={choice.value}>
              <Text color="cyan">{active ? " ❯ " : "   "}</Text>
              <Text {...(active ? { color: "cyan" as const } : {})} bold={active}>{index + 1}. {choice.title}</Text>
              <Text dimColor>   {choice.description}</Text>
            </Text>
          );
        })}
      </Box>
      {notice ? <Box marginTop={1}><Text color="red"> {notice}</Text></Box> : null}
      <Box marginTop={1}><Text dimColor> ↑↓ to select · enter to confirm · esc to quit</Text></Box>
    </Box>
  );
}

export function CheckingLogin({ provider, cwd }: { provider: AgentProvider; cwd?: string | undefined }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Welcome cwd={cwd} />
      <Text> <Spinner /> Checking how {provider === "claude" ? "Claude" : "Codex"} is signed in…</Text>
    </Box>
  );
}

const consentOptions = ["Yes, host with my plan", "No, go back"];

export function PlanConsent({ login, selected, cwd }: { login: AgentLogin; selected: number; cwd?: string | undefined }): React.JSX.Element {
  const text = planConsentText(login);
  return (
    <Box flexDirection="column">
      <Welcome cwd={cwd} />
      <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column">
        <Text bold color="yellow">{text.title}</Text>
        <Text>{text.detail}</Text>
        <Box flexDirection="column" marginTop={1}>
          {consentOptions.map((label, index) => (
            <Text key={label} {...(index === selected ? { color: "cyan" as const } : {})} bold={index === selected}>{index === selected ? "❯ " : "  "}{index + 1}. {label}</Text>
          ))}
        </Box>
        <Text dimColor>MultiCode remembers your answer for {login.provider === "claude" ? "Claude" : "Codex"}. ↑↓ or 1–2 to choose · enter to confirm · esc to go back</Text>
      </Box>
    </Box>
  );
}

export function JoinPrompt({ token, error, cwd }: { token: string; error?: string | undefined; cwd?: string | undefined }): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Welcome cwd={cwd} />
      <Text bold> Join a room</Text>
      <Text dimColor> Paste the invite message or room token. The secret stays on this machine.</Text>
      <Box borderStyle="round" borderColor="gray" paddingX={1} marginTop={1}>
        <Text color="cyan">› </Text>
        {token ? <Text>{maskPastedInvite(token)}</Text> : <Text dimColor>Paste the invite message or token…</Text>}
      </Box>
      {error ? <Text color="red"> {error}</Text> : null}
      <Text dimColor> enter to join · esc to go back</Text>
    </Box>
  );
}

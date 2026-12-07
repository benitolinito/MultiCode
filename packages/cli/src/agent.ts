import { ClaudeAgentAdapter, claudePermissionMode, createAgentAdapter } from "@multicode/agent-adapters";
import {
  type AgentAdapter,
  type AgentEvent,
  type AgentInputAnswers,
  type AgentProvider,
  type ApprovalDecision,
  type RoomParticipant,
} from "@multicode/protocol";
import {
  claudeAuthMode,
  claudeEnvironment,
  claudeSubscriptionNotice,
  preflightClaudeAuthentication,
  type ClaudeAuthMode,
} from "./claude-auth.js";
import { readLastClaudeSession, recordClaudeSession } from "./claude-session.js";
import { err, out } from "./output.js";

export function agentProvider(value: string): AgentProvider {
  if (value === "codex" || value === "claude") return value;
  throw new Error(`Unsupported agent provider: ${value}. Use codex or claude.`);
}

export function agentExecutable(provider: AgentProvider, configured?: string): string {
  return configured?.trim() || (provider === "claude" ? process.env.MULTICODE_CLAUDE_EXECUTABLE?.trim() : process.env.MULTICODE_CODEX_EXECUTABLE?.trim()) || provider;
}

export interface AgentLaunchOptions {
  agent: string;
  agentExecutable?: string;
  claudeAuth?: string;
  claudeMode?: string;
  claudeProjectSettings?: boolean;
  resumeClaude?: boolean;
}

export async function adapterFor(options: AgentLaunchOptions): Promise<AgentAdapter> {
  const provider = agentProvider(options.agent);
  const executable = agentExecutable(provider, options.agentExecutable);
  if (provider !== "claude") {
    if (options.claudeMode || options.claudeProjectSettings || options.resumeClaude) throw new Error("--claude-mode, --claude-project-settings, and --resume-claude require --agent claude");
    return createAgentAdapter({ provider, executablePath: executable, environment: { ...process.env } });
  }
  let resumeSessionId: string | undefined;
  if (options.resumeClaude) {
    resumeSessionId = await readLastClaudeSession(process.cwd());
    if (resumeSessionId) console.log(out.success(`${out.label("Resuming Claude conversation")} ${out.muted(resumeSessionId)}`));
    else console.log(out.muted("No previous Claude conversation for this workspace; starting a new one."));
  }
  return createAgentAdapter({
    provider,
    executablePath: executable,
    environment: claudeEnvironment(claudeAuthMode(options.claudeAuth), process.env),
    claude: {
      permissionMode: claudePermissionMode(options.claudeMode),
      ...(options.claudeProjectSettings ? { loadProjectSettings: true } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
    },
  });
}

/** Records a started Claude conversation so `--resume-claude` can continue it. */
export async function rememberAgentSession(adapter: AgentAdapter, threadId: string): Promise<void> {
  if (!(adapter instanceof ClaudeAgentAdapter)) return;
  await recordClaudeSession(process.cwd(), threadId).catch((error: unknown) => {
    console.error(err.warning(`Could not record the Claude conversation for --resume-claude: ${error instanceof Error ? error.message : String(error)}`));
  });
}

export const publishedAgentModes = new WeakMap<AgentAdapter, string | undefined>();

/** True once per change when the agent leaves a mode on its own, such as after an approved plan. */
export function agentModeChanged(adapter: AgentAdapter): boolean {
  const mode = adapter.configuration().permissionMode;
  if (publishedAgentModes.get(adapter) === mode) return false;
  publishedAgentModes.set(adapter, mode);
  return true;
}

/** Changes the host's agent approval policy and republishes the room configuration. */
export async function changeAgentMode(adapter: AgentAdapter, value: unknown, publish: () => void): Promise<{ mode: string }> {
  if (!(adapter instanceof ClaudeAgentAdapter)) throw new Error("This room's agent does not support approval modes");
  if (typeof value !== "string") throw new Error("Mode must be ask, auto-edit, or plan");
  const mode = claudePermissionMode(value);
  await adapter.setPermissionMode(mode);
  publishedAgentModes.set(adapter, mode);
  publish();
  console.error(err.info("◆", `Agent mode: ${mode}`));
  return { mode };
}

export function claudeAuthDetail(source: string, detail?: string): string {
  if (source === "subscription") return detail ? `Claude subscription (${detail})` : "Claude subscription";
  if (source === "api-key") return detail === "claude_cli_api_key" ? "Anthropic API key from the Claude CLI login" : "Anthropic API key";
  if (source === "oauth") return "OAuth credential (billing source unverified)";
  if (source === "signed-out") return "not signed in";
  return "credential source could not be verified";
}

export async function preflightAgentAuthentication(provider: AgentProvider, executablePath: string | undefined, authModeValue: string | undefined): Promise<ClaudeAuthMode | undefined> {
  if (provider !== "claude") return undefined;
  const mode = claudeAuthMode(authModeValue);
  const executable = agentExecutable(provider, executablePath);
  const status = await preflightClaudeAuthentication(executable, mode, process.env);
  if (status) console.log(out.success(`${out.label("Claude authentication")} ${out.muted(claudeAuthDetail(status.source, status.source === "api-key" ? status.authMethod : status.subscriptionType))}`));
  if (mode === "subscription") console.error(err.warning(claudeSubscriptionNotice));
  return mode;
}

export function isApprovalDecision(value: unknown): value is ApprovalDecision {
  return value === "accept" || value === "decline" || value === "cancel";
}

export function structuredAnswerCommand(value: string): { requestId: string; answers: AgentInputAnswers | null } | undefined {
  const match = /^\/answer\s+(\S+)\s+([\s\S]+)$/.exec(value);
  if (!match) return undefined;
  const requestId = match[1] as string;
  const raw = (match[2] as string).trim();
  if (raw === "cancel") return { requestId, answers: null };
  return { requestId, answers: parseAgentInputAnswers(JSON.parse(raw) as unknown) };
}

export function parseAgentInputAnswers(parsed: unknown): AgentInputAnswers | null {
  if (parsed === null) return null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Structured answers must be a JSON object or 'cancel'");
  for (const [questionId, answer] of Object.entries(parsed as Record<string, unknown>)) {
    if (!questionId || questionId.length > 512) throw new Error("Structured answer question IDs must be 1–512 characters");
    if (typeof answer === "string") { if (answer.length > 10_000) throw new Error("Structured answers must be at most 10,000 characters"); continue; }
    if (!Array.isArray(answer) || answer.length > 20 || !answer.every((item) => typeof item === "string" && item.length <= 1_000)) throw new Error("Each structured answer must be a string or string array");
  }
  return parsed as AgentInputAnswers;
}

export function denyUnsupportedStructuredInput(
  event: Extract<AgentEvent, { type: "input.requested" }>,
  participants: Map<string, RoomParticipant>,
  resolve: (requestId: string, answers: AgentInputAnswers | null) => Promise<void>,
): void {
  if (process.stdin.isTTY || process.env.MULTICODE_TUI_CHILD === "1" || [...participants.values()].some((participant) => participant.capabilities.includes("reviewer") && participant.protocolCapabilities?.includes("structured-input-v1"))) return;
  const timer = setTimeout(() => {
    if ([...participants.values()].some((participant) => participant.capabilities.includes("reviewer") && participant.protocolCapabilities?.includes("structured-input-v1"))) return;
    void resolve(event.requestId, null).catch(() => undefined);
    console.error(err.warning("Claude's question was cancelled because no connected reviewer supports structured input."));
  }, 1_500);
  timer.unref();
}

import type { AgentAdapter, AgentProvider } from "@multicode/protocol";
import { ClaudeAgentAdapter, type ClaudeAgentAdapterOptions } from "./claude.js";
import { CodexAppServerAdapter, type CodexAppServerAdapterOptions } from "./codex.js";
import type { AgentDiagnosticSink } from "./diagnostics.js";
import type { AgentPolicyOptions } from "./policy.js";

export interface CreateAgentAdapterOptions {
  provider: AgentProvider;
  cwd?: string;
  executablePath?: string;
  environment?: NodeJS.ProcessEnv;
  /** The host-local log for the agent's stderr and exit details; never sent to the room. */
  onDiagnostic?: AgentDiagnosticSink;
  /**
   * Host paths and repository facts for the agent policy, built once by the
   * CLI. Claude checks file tools against them; Codex runs under MultiCode's
   * permission profile built from them and screens approvals with them.
   */
  policy?: AgentPolicyOptions;
  claude?: Pick<ClaudeAgentAdapterOptions, "queryFactory" | "initializationTimeoutMs" | "permissionMode" | "loadProjectSettings" | "resumeSessionId">;
  codex?: Pick<CodexAppServerAdapterOptions, "resumeThreadId" | "spawnProcess" | "clientVersion" | "sensitiveFiles" | "nestedProtected" | "sandboxSelfTest">;
}

export function createAgentAdapter(options: CreateAgentAdapterOptions): AgentAdapter {
  const shared = {
    ...(options.environment ? { environment: options.environment } : {}),
    ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
  };
  if (options.provider === "codex") return new CodexAppServerAdapter({
    executable: options.executablePath ?? "codex",
    ...shared,
    ...(options.policy ? { policy: options.policy } : {}),
    ...options.codex,
  });
  if (options.provider === "claude") return new ClaudeAgentAdapter({
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
    ...shared,
    ...(options.policy ? { policy: options.policy } : {}),
    ...options.claude,
  });
  throw new Error(`Unsupported agent provider: ${String(options.provider)}`);
}

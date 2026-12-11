import type { AgentAdapter, AgentPermissionMode, AgentProvider } from "@multicode/protocol";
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
  /** The starting approval mode, for any provider. Wins over `claude.permissionMode`. */
  permissionMode?: AgentPermissionMode;
  claude?: Pick<ClaudeAgentAdapterOptions, "queryFactory" | "initializationTimeoutMs" | "permissionMode" | "loadProjectSettings" | "resumeSessionId" | "steering">;
  codex?: Pick<CodexAppServerAdapterOptions, "resumeThreadId" | "spawnProcess" | "clientVersion" | "sensitiveFiles" | "nestedProtected" | "sandboxSelfTest">;
}

export function createAgentAdapter(options: CreateAgentAdapterOptions): AgentAdapter {
  const shared = {
    ...(options.environment ? { environment: options.environment } : {}),
    ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
  };
  if (options.provider === "codex") {
    if (options.permissionMode) throw new Error("Codex approval modes are not available in this version");
    return new CodexAppServerAdapter({
      executable: options.executablePath ?? "codex",
      ...shared,
      ...(options.policy ? { policy: options.policy } : {}),
      ...options.codex,
    });
  }
  if (options.provider === "claude") return new ClaudeAgentAdapter({
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
    ...shared,
    ...(options.policy ? { policy: options.policy } : {}),
    ...options.claude,
    ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
  });
  throw new Error(`Unsupported agent provider: ${String(options.provider)}`);
}

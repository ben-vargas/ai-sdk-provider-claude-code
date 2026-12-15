// Import types from the SDK
import type {
  PermissionMode,
  HookCallbackMatcher,
  McpServerConfig,
  CanUseTool,
  SdkBeta,
  SandboxSettings,
  SdkPluginConfig,
  Options,
  SpawnedProcess,
  SpawnOptions,
  AgentDefinition,
  Query,
  ThinkingConfig,
  EffortLevel,
  Settings,
  ToolConfig,
  SessionStore,
  SessionStoreFlush,
  OnUserDialog,
  OnElicitation,
  SDKMessage,
  SDKUserMessage,
  SDKTaskStartedMessage,
  SDKTaskProgressMessage,
  SDKTaskUpdatedMessage,
  SDKTaskNotificationMessage,
  SDKHookStartedMessage,
  SDKHookProgressMessage,
  SDKHookResponseMessage,
  McpServerStatus,
  McpSetServersResult,
  RewindFilesResult,
  SDKControlGetContextUsageResponse,
} from '@anthropic-ai/claude-agent-sdk';

export type StreamingInputMode = 'auto' | 'always' | 'off';

/**
 * Normalized Task/subagent lifecycle events surfaced by the provider.
 * The original Agent SDK message is preserved on `raw`.
 */
export type ClaudeCodeTaskEvent =
  | {
      subtype: 'task_started';
      taskId: string;
      toolUseId?: string;
      description: string;
      subagentType?: string;
      taskType?: string;
      workflowName?: string;
      prompt?: string;
      skipTranscript?: boolean;
      uuid: string;
      sessionId: string;
      raw: SDKTaskStartedMessage;
    }
  | {
      subtype: 'task_progress';
      taskId: string;
      toolUseId?: string;
      description: string;
      subagentType?: string;
      usage: SDKTaskProgressMessage['usage'];
      lastToolName?: string;
      summary?: string;
      uuid: string;
      sessionId: string;
      raw: SDKTaskProgressMessage;
    }
  | {
      subtype: 'task_updated';
      taskId: string;
      patch: SDKTaskUpdatedMessage['patch'];
      uuid: string;
      sessionId: string;
      raw: SDKTaskUpdatedMessage;
    }
  | {
      subtype: 'task_notification';
      taskId: string;
      toolUseId?: string;
      status: SDKTaskNotificationMessage['status'];
      outputFile: string;
      summary: string;
      usage?: SDKTaskNotificationMessage['usage'];
      skipTranscript?: boolean;
      uuid: string;
      sessionId: string;
      raw: SDKTaskNotificationMessage;
    };

/**
 * Normalized hook lifecycle events surfaced by the provider.
 * The original Agent SDK message is preserved on `raw`.
 */
export type ClaudeCodeHookEvent =
  | {
      subtype: 'hook_started';
      hookId: string;
      hookName: string;
      hookEvent: string;
      uuid: string;
      sessionId: string;
      raw: SDKHookStartedMessage;
    }
  | {
      subtype: 'hook_progress';
      hookId: string;
      hookName: string;
      hookEvent: string;
      stdout: string;
      stderr: string;
      output: string;
      uuid: string;
      sessionId: string;
      raw: SDKHookProgressMessage;
    }
  | {
      subtype: 'hook_response';
      hookId: string;
      hookName: string;
      hookEvent: string;
      output: string;
      stdout: string;
      stderr: string;
      exitCode?: number;
      outcome: SDKHookResponseMessage['outcome'];
      uuid: string;
      sessionId: string;
      raw: SDKHookResponseMessage;
    };

/**
 * Snapshot of MCP server connection state reported by the provider.
 */
export interface ClaudeCodeMcpStatusEvent {
  subtype: 'init';
  sessionId?: string;
  uuid?: string;
  servers: McpServerStatus[];
  raw?: unknown;
}

/**
 * Safe runtime controller for common Agent SDK Query operations.
 * The underlying Query is intentionally exposed as `rawQuery`.
 */
export interface ClaudeCodeQueryController {
  readonly rawQuery: Query;
  interrupt(): Promise<void>;
  /**
   * Resolves with no value. Since SDK 0.3.332 the raw
   * `Query.setPermissionMode()` resolves with `{ mode }`, the permission mode
   * now in effect, which can differ from the one requested, or with
   * `undefined` when Claude Code's answer names no mode or one outside
   * `PermissionMode`; call `rawQuery.setPermissionMode()` when you need it.
   */
  setPermissionMode(mode: PermissionMode): Promise<void>;
  setMcpPermissionModeOverride(
    serverName: string,
    mode: 'default' | 'auto' | null
  ): Promise<{ warning?: string }>;
  setModel(model?: string): Promise<void>;
  setMaxThinkingTokens(...args: Parameters<Query['setMaxThinkingTokens']>): Promise<void>;
  applyFlagSettings(...args: Parameters<Query['applyFlagSettings']>): Promise<void>;
  mcpServerStatus(): Promise<McpServerStatus[]>;
  reconnectMcpServer(serverName: string): Promise<void>;
  toggleMcpServer(serverName: string, enabled: boolean): Promise<void>;
  setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>;
  getContextUsage(
    ...args: Parameters<Query['getContextUsage']>
  ): Promise<SDKControlGetContextUsageResponse>;
  rewindFiles(userMessageId: string, options?: { dryRun?: boolean }): Promise<RewindFilesResult>;
  stopTask(taskId: string): Promise<void>;
  backgroundTasks(toolUseId?: string): Promise<boolean>;
  streamInput?(stream: AsyncIterable<SDKUserMessage>): Promise<void>;
}

/**
 * Logger interface for custom logging.
 * Allows consumers to provide their own logging implementation
 * or disable logging entirely.
 *
 * @example
 * ```typescript
 * const customLogger: Logger = {
 *   debug: (message) => myLoggingService.debug(message),
 *   info: (message) => myLoggingService.info(message),
 *   warn: (message) => myLoggingService.warn(message),
 *   error: (message) => myLoggingService.error(message),
 * };
 * ```
 */
export interface Logger {
  /**
   * Log a debug message. Only logged when verbose mode is enabled.
   * Used for detailed execution tracing and troubleshooting.
   */
  debug: (message: string) => void;

  /**
   * Log an informational message. Only logged when verbose mode is enabled.
   * Used for general execution flow information.
   */
  info: (message: string) => void;

  /**
   * Log a warning message.
   */
  warn: (message: string) => void;

  /**
   * Log an error message.
   */
  error: (message: string) => void;
}

/**
 * Configuration settings for Claude Code SDK behavior.
 * These settings control how the CLI executes, what permissions it has,
 * and which tools are available during conversations.
 *
 * @example
 * ```typescript
 * const settings: ClaudeCodeSettings = {
 *   maxTurns: 10,
 *   permissionMode: 'auto',
 *   cwd: '/path/to/project',
 *   // Pre-approve these tools (no permission prompt); this does not restrict
 *   // which tools exist. Use `tools` to limit the built-in tool set.
 *   allowedTools: ['Read', 'LS', 'Bash'],
 *   // Matching deny rules take precedence over allowedTools, so Bash stays
 *   // pre-approved except for calls that match `Bash(rm:*)`.
 *   disallowedTools: ['Bash(rm:*)']
 * };
 * ```
 */
export interface ClaudeCodeSettings {
  /**
   * Custom path to Claude Code SDK executable
   * @default 'claude' (uses system PATH)
   */
  pathToClaudeCodeExecutable?: string;

  /**
   * Custom system prompt to use
   */
  customSystemPrompt?: string;

  /**
   * Append additional content to the system prompt
   */
  appendSystemPrompt?: string;

  /**
   * Agent SDK system prompt configuration. Preferred over legacy fields.
   * - string: custom system prompt
   * - string[]: custom system prompt blocks; include the
   *   `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` marker (re-exported by this package)
   *   as a standalone element to split the static (cross-session cacheable)
   *   prefix from the dynamic (session-specific) suffix
   * - custom object: `{ type: 'custom', prompt }` with a string or string array
   * - preset object: Claude Code preset, with optional `append` and
   *   `excludeDynamicSections` (strips per-user dynamic sections such as
   *   working directory and git status so the prompt caches across users)
   *
   * Both objects accept `snapshot`. Where recording is enabled, Claude Code
   * reuses the first prompt until compaction or a new session by default.
   * Set `snapshot: false` to render it on every request.
   */
  systemPrompt?: Options['systemPrompt'];

  /**
   * Maximum number of turns for the conversation
   */
  maxTurns?: number;

  /**
   * Maximum thinking tokens for the model
   *
   * @deprecated Use `thinking` instead.
   */
  maxThinkingTokens?: number;

  /**
   * Controls Claude's thinking/reasoning behavior.
   * Takes precedence over the deprecated `maxThinkingTokens`.
   *
   * - `{ type: 'adaptive' }` — Claude decides when and how much to think (Opus 4.6+, default)
   * - `{ type: 'enabled', budgetTokens?: number }` — Fixed thinking token budget
   * - `{ type: 'disabled' }` — No extended thinking
   *
   * @see https://docs.anthropic.com/en/docs/build-with-claude/adaptive-thinking
   */
  thinking?: ThinkingConfig;

  /**
   * Controls how much effort Claude puts into its response.
   *
   * - `'low'` — Minimal thinking, fastest responses
   * - `'medium'` — Moderate thinking
   * - `'high'` — Deep reasoning (default)
   * - `'xhigh'` — Extra-high effort
   * - `'max'` — Maximum effort (Opus 4.6 only)
   *
   * @see https://docs.anthropic.com/en/docs/build-with-claude/effort
   */
  effort?: EffortLevel;

  /**
   * Enable prompt suggestions. When true, the agent emits a predicted
   * next user prompt after each turn (arrives after the result message).
   * Disabled by default; set this explicitly to true to receive suggestions.
   */
  promptSuggestions?: boolean;

  /**
   * Working directory for CLI operations
   */
  cwd?: string;

  /**
   * JavaScript runtime to use
   * @default 'node' (or 'bun' if Bun is detected)
   */
  executable?: 'bun' | 'deno' | 'node';

  /**
   * Additional arguments for the JavaScript runtime
   */
  executableArgs?: string[];

  /**
   * Permission mode for tool usage.
   *
   * Note: `'delegate'` was removed in Agent SDK 0.3.x — the CLI rejects
   * `--permission-mode delegate` at argv parsing — so it is no longer
   * accepted here either.
   *
   * When omitted, the provider explicitly passes `'default'` to the Agent
   * SDK. Since SDK 0.3.286 an omitted mode is otherwise left to Claude Code,
   * which uses a `permissions.defaultMode` from settings, else `'auto'` where
   * that is its default. In `'auto'` mode a model classifier approves or
   * denies tool calls and consults `canUseTool` only when it cannot decide.
   * Set this option (or `sdkOptions.permissionMode`) to choose another mode.
   * @default 'default'
   */
  permissionMode?: PermissionMode;

  /**
   * Custom tool name for permission prompts
   */
  permissionPromptToolName?: string;

  /**
   * Who answers permission prompts. 'host' uses canUseTool or
   * permissionPromptToolName. 'none' denies requests that would need a prompt
   * and never calls canUseTool; permission mode, rules and hooks still apply.
   * @default 'host'
   */
  permissionPrompts?: Options['permissionPrompts'];

  /**
   * When auto mode's safety check is unavailable for the session, ask
   * `canUseTool` with `autoModeUnchecked: true` for a one-time decision.
   * Enable only if a person answers. An automatic allow would run the call
   * unchecked. Deny rules, check failures and timeouts still block the call.
   * @default false
   */
  askWhenAutoModeCannotCheck?: Options['askWhenAutoModeCannotCheck'];

  /**
   * Continue the most recent conversation
   */
  continue?: boolean;

  /**
   * Resume a specific session by ID
   */
  resume?: string;

  /**
   * Use a specific session ID for this query.
   * Allows deterministic session identifiers for tracking and correlation.
   *
   * Must be a valid UUID (the CLI rejects other formats). Cannot be combined
   * with `continue` or `resume` unless `forkSession` is also set (it then
   * names the forked session's ID); the provider rejects those combinations
   * at validation time. On multi-turn conversations the provider forwards
   * `sessionId` only on the first turn — subsequent turns resume the captured
   * session (which already carries the custom ID).
   */
  sessionId?: string;

  /**
   * Tools to pre-approve: matching calls run without a permission prompt.
   * Examples: ['Read', 'LS', 'Bash(git log:*)']
   *
   * This is not an allowlist. Tools not listed here stay available and go
   * through `permissionMode`, `canUseTool`, and hooks as usual. To restrict
   * which built-in tools exist, use `tools`; MCP tools are controlled
   * separately (via `mcpServers` and permission rules).
   *
   * Can be combined with `disallowedTools`; matching deny rules take precedence.
   */
  allowedTools?: string[];

  /**
   * Tools to deny. Tool names remove the tool entirely; rules with a
   * specifier, such as 'Bash(rm:*)', deny only matching calls.
   * Examples: ['Write', 'Edit', 'Bash(rm:*)']
   *
   * Can be combined with `allowedTools`; matching deny rules take precedence,
   * so a tool denied here cannot be used even if it is pre-approved there.
   */
  disallowedTools?: string[];

  /**
   * Enable Agent SDK beta features.
   */
  betas?: SdkBeta[];

  /**
   * Allow bypassing permissions when using permissionMode: 'bypassPermissions'.
   */
  allowDangerouslySkipPermissions?: boolean;

  /**
   * Enable file checkpointing for rewind support.
   */
  enableFileCheckpointing?: boolean;

  /**
   * Maximum budget in USD for the query.
   */
  maxBudgetUsd?: number;

  /**
   * Load custom plugins from local paths.
   */
  plugins?: SdkPluginConfig[];

  /**
   * How plugin paths reach Claude Code. 'argv' uses --plugin-dir flags;
   * 'initialize' sends them over stdin to avoid command-line length limits.
   * 'initialize' requires Claude Code 2.1.261+ (including the bundled binary).
   * @default 'argv'
   */
  pluginDelivery?: Options['pluginDelivery'];

  /**
   * Resume session at a specific message UUID. For a guarded rewind, use the
   * last chain entry of the kept turn together with `resumeDropsTurn`.
   */
  resumeSessionAt?: string;

  /**
   * Guard a rewind (`resume` + `resumeSessionAt`) with the UUID of the prompt
   * intended to be discarded. The SDK rejects the rewind if the discarded
   * range contains entries from another turn. Set `resumeSessionAt` to the
   * last chain entry of the turn being kept (not necessarily an assistant).
   * After a successful guarded rewind, this model instance consumes the rewind
   * pair and initial fork/session/continue controls, then resumes the resulting
   * session on subsequent calls. Create a new model to request another rewind.
   * On "Resume rejected by --resume-drops-turn:", clear both pending rewind
   * controls before plain resume; retrying the same refused guard cannot succeed.
   */
  resumeDropsTurn?: string;

  /**
   * Configure sandbox behavior programmatically.
   *
   * Cannot be combined with a `settings` FILE PATH (the SDK throws at query
   * time); pass `settings` as an inline object instead, or move the sandbox
   * configuration into the settings file. The provider rejects the
   * combination at validation time.
   */
  sandbox?: SandboxSettings;

  /**
   * Tool configuration (array of tool names or Claude Code preset).
   */
  tools?: Options['tools'];

  /**
   * Skills to enable for the main session. This is the single place to turn
   * skills on; you do not need to add `'Skill'` to `allowedTools` yourself
   * when using this option.
   *
   * - `'all'`: enable every discovered skill
   * - `string[]`: enable only the listed skills (SKILL.md `name`/directory
   *   name, or `plugin:skill` for plugin-qualified skills)
   * - omitted (default): no SDK auto-configuration
   *
   * Note: filesystem skills are discovered via `settingSources` — set it
   * (e.g. `['user', 'project']`) so skill definitions can be loaded.
   */
  skills?: string[] | 'all';

  /**
   * Inline settings object or path to a settings JSON file.
   * Applied as an additional settings layer for the session.
   *
   * A settings file path cannot be combined with the `sandbox` option (the
   * SDK throws at query time; inline objects are fine). The provider rejects
   * the combination at validation time.
   */
  settings?: string | Settings;

  /**
   * How the SDK sends inline `settings` and `sandbox` to Claude Code.
   * 'argv' exposes the values (including settings.env) on the command line.
   * 'initialize' sends them over stdin and requires Claude Code 2.1.327+.
   * File paths and launches with --sdk-url still use --settings.
   * @default 'argv' (leaving this unset is deprecated since SDK 0.3.345)
   */
  settingsDelivery?: Options['settingsDelivery'];

  /**
   * Policy-tier settings supplied by the spawning parent process.
   * Filtered restrictive-only by the SDK; intended for embedding
   * applications that need to enforce lockdown settings on the
   * subprocess without writing root-owned files.
   */
  managedSettings?: Settings;

  /**
   * Map built-in tool names to replacement tools (e.g. MCP tools).
   *
   * @example
   * ```typescript
   * toolAliases: { Bash: 'mcp__workspace__bash' }
   * ```
   */
  toolAliases?: Record<string, string>;

  /**
   * Per-tool configuration for built-in tools
   * (e.g. `{ askUserQuestion: { previewFormat: 'html' } }`).
   */
  toolConfig?: ToolConfig;

  /**
   * Custom workflow instructions for plan mode. When `permissionMode` is
   * `'plan'`, this string replaces the default code-implementation workflow
   * body in the plan-mode system reminder.
   */
  planModeInstructions?: string;

  /**
   * Custom title for a new session. When provided, the session uses this
   * title instead of auto-generating one from the first user message.
   * When resuming, the resumed session's persisted title takes precedence.
   */
  title?: string;

  /**
   * Forward subagent text and thinking blocks as messages with
   * `parent_tool_use_id` set so consumers can render a nested transcript.
   * By default only tool_use/tool_result blocks from subagents are emitted.
   */
  forwardSubagentText?: boolean;

  /**
   * Enable periodic AI-generated progress summaries for running subagents,
   * emitted on `task_progress` events via the `summary` field.
   */
  agentProgressSummaries?: boolean;

  /**
   * Include hook lifecycle events (`hook_started`, `hook_progress`,
   * `hook_response`) in the output stream for all hook event types.
   * @default false
   */
  includeHookEvents?: boolean;

  /**
   * Declare that the host application renders a per-task stop control wired
   * to `stopTask` (via the raw `Query` or `ClaudeCodeQueryController`), so an
   * interrupt on a live open-input query spares running background tasks and
   * only aborts the current turn.
   *
   * This is a capability assertion, not a feature toggle: set `true` only when
   * the host actually exposes per-task stop controls to the user. It does not
   * enable streaming input, and it is only meaningful while an open-input
   * query is live (`streamingInput: 'auto' | 'always'`); the provider closes
   * streaming input when the terminal result arrives, and one-shot
   * (closed-input) runs kill held-back background tasks on interrupt
   * regardless of this declaration. When unset, the SDK fails closed: an
   * interrupt kills background tasks.
   */
  perTaskStopAffordance?: boolean;

  /**
   * Let Claude Code dispatch a standalone slash command typed by the user
   * instead of prefixing it with `Human:`.
   *
   * Applies to any single-message call (including resumed sessions and reused
   * model instances) containing one user message with one text part beginning
   * with `/` and no non-empty AI SDK `system` message. Move system
   * instructions to `settings.systemPrompt` if you need both.
   *
   * Security and behavior notes:
   * - Commands are not filtered: any command the CLI supports in an SDK
   *   session is dispatched, including state-changing built-ins such as
   *   `/clear`, `/model`, and `/effort`.
   * - `/clear` returns an empty response and a new session ID. A model
   *   configured with an explicit `resume` keeps reopening the original
   *   session on later calls; create a model with `resume: <new id>` to
   *   continue the cleared conversation.
   * - Custom project/user commands (`.claude/commands`, skills) require
   *   `settingSources` (e.g., `['project']`) because the provider defaults to
   *   `settingSources: []`.
   * - Enable only for text the end user directly typed—prefer a dedicated
   *   model instance for user-typed turns rather than `defaultSettings` if
   *   your app also sends assembled prompts.
   * - `verbatimPrompts: true` disables CLI slash-command dispatch.
   *
   * @default false
   */
  allowSlashCommands?: boolean;

  /**
   * Send every user message with `client_composed: true`, so Claude Code
   * delivers the prompt text as written: no `@path` file-mention expansion and
   * no slash-command dispatch. Use when prompts are assembled from content the
   * end user did not type (retrieved documents, tool output, other users'
   * text). Covers both string prompts and streaming input.
   *
   * On current Claude Code versions such a turn also skips the turn-start
   * attachment pass as a whole: `@server:resource` MCP mentions are not
   * expanded, and nested `CLAUDE.md`/rules files, skill and tool listings and
   * other per-turn reminders are not attached to the prompt (most arrive after
   * the turn's first tool call instead). Requires Claude Code 2.1.248+ (the
   * bundled binary qualifies); older CLIs ignore it. Unset keeps the SDK
   * default (`false`).
   *
   * Provider notes: by default, ordinary AI SDK user prompt text is prefixed with
   * `Human:`, so a leading slash in that text does not reach the CLI as a
   * leading command. Messages sent through `MessageInjector` or
   * `Query.streamInput()` are not prefixed; this setting applies to those too.
   * In smoke tests against the bundled CLI, `@path` mentions were not expanded
   * under the isolation default (`settingSources: []`) even with this setting
   * off.
   */
  verbatimPrompts?: boolean;

  /**
   * Callback invoked for every raw Agent SDK message emitted by the query.
   * Use this as a forward-compatible escape hatch when the provider does not
   * yet expose a dedicated callback or metadata field for a new SDK subtype.
   */
  onSdkMessage?: (message: SDKMessage) => void | PromiseLike<void>;

  /**
   * Callback invoked for Task/subagent lifecycle messages after they are
   * normalized to camelCase provider events. The original SDK message is
   * available on `event.raw`.
   */
  onTaskEvent?: (event: ClaudeCodeTaskEvent) => void | PromiseLike<void>;

  /**
   * Callback invoked for hook lifecycle messages when hook events are emitted.
   * Set `includeHookEvents: true` to receive all hook event types; the SDK may
   * still emit startup/setup hook events independently.
   */
  onHookEvent?: (event: ClaudeCodeHookEvent) => void | PromiseLike<void>;

  /**
   * Callback invoked once with the initial MCP server status snapshot observed
   * from the SDK init message. For live status after runtime MCP changes, call
   * `controller.mcpServerStatus()` while the query is live and SDK streaming
   * input/output is active.
   */
  onMcpStatusChange?: (status: ClaudeCodeMcpStatusEvent) => void | PromiseLike<void>;

  /**
   * MCP server configuration
   */
  mcpServers?: Record<string, McpServerConfig>;

  /**
   * How the stdio, SSE and HTTP `mcpServers` reach Claude Code. In-process
   * servers (`createSdkMcpServer`) are not affected.
   * - 'initialize' (default since SDK 0.3.333) sends them over stdin in the
   *   initialize request, so `env` and `headers` stay off the command line.
   *   Requires Claude Code 2.1.326+ (the bundled binary qualifies); an older
   *   binary started through `pathToClaudeCodeExecutable` or
   *   `spawnClaudeCodeProcess` fails at startup unless `'argv'` is set.
   *   `initializationResult().mcp_servers_applied` reports whether Claude Code
   *   accepted the servers at launch (if `false`, the session may run without
   *   them with a process warning). Servers delivered this way are not
   *   inherited by child Claude Code processes (such as background sessions).
   * - 'argv' sends them in one `--mcp-config` flag: works with any Claude
   *   Code version, but puts each server's `env` and `headers` on the command
   *   line, where other users of the machine can read them.
   *
   * A launch given `--sdk-url` (through `extraArgs` or `executableArgs`)
   * always uses `--mcp-config`, whatever this is set to.
   * @default 'initialize'
   */
  mcpServersDelivery?: Options['mcpServersDelivery'];

  /**
   * Filesystem settings sources to load (CLAUDE.md, settings.json, etc.)
   * When omitted, the provider explicitly passes `[]` to the Agent SDK so that
   * no filesystem settings are loaded (isolation mode).
   *
   * Note: Agent SDK 0.3.x changed the SDK-level default — omitting
   * `settingSources` now loads ALL filesystem settings (matching CLI behavior).
   * The provider pins isolation mode unless you set this option (or override
   * `settingSources` via the `sdkOptions` escape hatch).
   *
   * Required for Skills support - skills are loaded from these sources.
   * @example ['user', 'project']
   */
  settingSources?: Array<'user' | 'project' | 'local'>;

  /**
   * Hook callbacks for lifecycle events (e.g., PreToolUse, PostToolUse).
   * Note: typed loosely to support multiple SDK versions.
   *
   * Two verified upstream CLI behaviors to be aware of (CLI 2.1.172):
   * - A `PreToolUse` hook returning `permissionDecision: 'defer'` combined
   *   with a {@link canUseTool} callback fails the tool call before
   *   `canUseTool` is ever consulted. Return no decision (or `'allow'`)
   *   instead of `'defer'` when `canUseTool` should handle the call.
   * - The `PermissionDenied` hook only fires for CLI-internal auto-mode
   *   classifier denials (e.g. `permissionMode: 'auto'`). Denials issued by
   *   `canUseTool` do NOT trigger it; they surface via the result message's
   *   `permission_denials`, exposed as
   *   `providerMetadata['claude-code'].permissionDenials`.
   *
   * Each matcher also takes the SDK's `timeout` (seconds, for all hooks in
   * the matcher) and `onFailure`. `onFailure: 'block'` (SDK 0.3.317+) makes a
   * hook that throws or returns invalid output block the action it guards,
   * instead of the default `'continue'`, which reports the failure and lets
   * the action go ahead. `'block'` is ignored on `Stop`, `SubagentStop`,
   * `TaskCompleted` and `TeammateIdle`, and with it the query fails at
   * startup on a Claude Code that does not support the option.
   */
  hooks?: Partial<
    Record<
      string,
      Array<
        {
          matcher?: string;
          hooks: Array<(...args: unknown[]) => Promise<unknown>>;
        } & Pick<HookCallbackMatcher, 'timeout' | 'onFailure'>
      >
    >
  >;

  /**
   * Dynamic permission callback invoked before a tool is executed.
   * Allows runtime approval/denial and optional input mutation.
   *
   * Upstream CLI caveats (verified on CLI 2.1.172):
   * - Do not combine with a `PreToolUse` hook that returns
   *   `permissionDecision: 'defer'` — the CLI fails the tool call before
   *   this callback is consulted.
   * - Denials returned here do not fire the `PermissionDenied` hook (it only
   *   fires for auto-mode classifier denials); they surface in
   *   `providerMetadata['claude-code'].permissionDenials` instead.
   */
  canUseTool?: CanUseTool;

  /**
   * Callback for handling `request_user_dialog` control requests — blocking
   * dialogs the CLI asks the host to render (e.g. the refusal-fallback
   * prompt). Each `dialogKind` defines its own payload and result shape;
   * answer unrecognized kinds with `{ behavior: 'cancelled' }` so the CLI
   * applies the dialog's default behavior.
   *
   * The SDK fails closed around dialogs: when the CLI requests a dialog and
   * no handler/declared kind exists, the dialog-gated flow degrades to its
   * no-dialog behavior (for `'refusal_fallback_prompt'`, the classic refusal
   * error ends the turn). Wire this callback together with
   * `supportedDialogKinds` to opt in — providing the callback alone does NOT
   * make the CLI emit dialogs.
   */
  onUserDialog?: OnUserDialog;

  /**
   * Callback for MCP elicitation requests that are not handled by hooks.
   * Return an Agent SDK elicitation result to accept, decline, or cancel the
   * request; when omitted, the SDK declines unhandled elicitations.
   */
  onElicitation?: OnElicitation;

  /**
   * Dialog kinds (`request_user_dialog` `dialog_kind` values, e.g.
   * `'refusal_fallback_prompt'`) that your `onUserDialog` callback can
   * actually render. The CLI only emits dialog kinds declared here and
   * fails closed on absence: an undeclared kind is never emitted and the
   * flow behind it degrades to its no-dialog behavior instead. Omitting the
   * option entirely means no dialogs are emitted, even with `onUserDialog`
   * wired.
   *
   * Requires `onUserDialog` — the SDK throws at option intake when a
   * non-empty list is passed without the callback (the provider also warns
   * at validation time).
   */
  supportedDialogKinds?: string[];

  /**
   * Controls whether to send streaming input to the SDK.
   * - 'auto' (default): stream when canUseTool is provided or the prompt contains
   *   image parts
   * - 'always': always stream
   * - 'off': disable streaming input, including streaming image input; emits a
   *   warning when the prompt contains image parts
   */
  streamingInput?: StreamingInputMode;

  /**
   * Enable verbose logging for debugging
   */
  verbose?: boolean;

  /**
   * Enable programmatic debug logging from the SDK.
   */
  debug?: boolean;

  /**
   * Path to a file for SDK debug log output.
   */
  debugFile?: string;

  /**
   * Custom logger for handling warnings and errors.
   * - Set to `false` to disable all logging
   * - Provide a Logger object to use custom logging
   * - Leave undefined to use console (default)
   *
   * @default console
   * @example
   * ```typescript
   * // Disable logging
   * const settings = { logger: false };
   *
   * // Custom logger
   * const settings = {
   *   logger: {
   *     warn: (msg) => myLogger.warn(msg),
   *     error: (msg) => myLogger.error(msg),
   *   }
   * };
   * ```
   */
  logger?: Logger | false;

  /**
   * Environment variables to set for the Claude Code subprocess.
   *
   * The provider always constructs the subprocess environment from a sanitizing
   * allowlist of `process.env` (HOME, PATH, proxy/TLS vars, `ANTHROPIC_*`,
   * `CLAUDE_*`, `AWS_*`, `GOOGLE_*`, etc.), then merges these values over it
   * (set a key to `undefined` to remove it). Agent SDK 0.3.x treats
   * `Options.env` as a full replacement for the subprocess environment, so
   * variables outside the allowlist are not inherited unless set here.
   */
  env?: Record<string, string | undefined>;

  /**
   * Additional directories Claude can access.
   */
  additionalDirectories?: string[];

  /**
   * Trusted checkout that `cwd` is a worktree of (absolute path). Project
   * settings (hooks, permissions), `.mcp.json`, the `.claude` config trees
   * (commands, agents, skills, workflows, routines, output-styles) and
   * `CLAUDE_PROJECT_DIR` are resolved from here instead of `cwd`, so whatever
   * the branch checked out in `cwd` carries is not what the session runs.
   * Relevant when the session loads project configuration (for example
   * `settingSources` includes `'project'`); unset keeps the SDK default of
   * resolving these from `cwd`. Requires Claude Code 2.1.275+ (the bundled
   * binary qualifies).
   */
  projectConfigRoot?: string;

  /**
   * Named agent persona for the main conversation. The agent must be defined
   * in `agents` or loaded from settings; its prompt/tools/model augment the
   * main thread similarly to the Claude Code `--agent` flag.
   */
  agent?: string;

  /**
   * Programmatically defined subagents.
   *
   * Uses the Agent SDK's `AgentDefinition` directly, which includes
   * `effort`, `permissionMode`, `background`, `memory`, `initialPrompt`,
   * `skills`, `maxTurns`, and full model ID strings in addition to the
   * core `description`/`prompt`/`tools` fields.
   */
  agents?: Record<string, AgentDefinition>;

  /**
   * Include partial message events from the SDK stream.
   *
   * With partial messages, `doStream` emits each `tool-call` at the tool block's
   * `content_block_stop` so UIs can show the tool as running. If the stop arrives
   * before the complete assistant tool block, the call carries the streamed input;
   * a complete input that arrives later cannot replace an emitted call.
   */
  includePartialMessages?: boolean;

  /**
   * Stream structured output (`responseFormat: { type: 'json' }` with a schema)
   * as the model types it, instead of waiting for the CLI-validated object.
   *
   * By default (`false`), `doStream` holds back the internal `StructuredOutput`
   * tool's partial JSON and emits the CLI's validated `structured_output` once
   * at the end, so `streamText({ output })` yields the full object in one piece.
   *
   * When `true`, each `input_json_delta` is forwarded as a `text-delta` so
   * `partialOutputStream` updates incrementally (requires partial messages,
   * which `doStream` enables by default). Already-streamed text cannot be
   * retracted, so if the model submits more than one `StructuredOutput` call
   * in a turn (e.g. the CLI rejects the first for a schema mismatch and the
   * model retries), the attempts are concatenated and the AI SDK fails to
   * parse the object (`NoObjectGeneratedError`).
   *
   * This mode is best-effort: if the CLI's stop event arrives before all JSON
   * fragments (a non-standard ordering), the already-streamed text can stay
   * truncated even though the final `structured_output` is valid. The default
   * buffered mode is unaffected.
   *
   * @default false
   */
  streamStructuredOutput?: boolean;

  /**
   * Model(s) to use if the primary model is overloaded or unavailable.
   * Accepts a comma-separated list to try each in order; the primary model
   * is re-tried at the start of each user turn.
   *
   * Must differ from the main model (the SDK throws when they are equal);
   * the provider rejects the combination before invoking the SDK.
   */
  fallbackModel?: string;

  /**
   * When resuming, fork to a new session ID instead of continuing the original.
   */
  forkSession?: boolean;

  /**
   * Callback for stderr output from the underlying process.
   */
  stderr?: (data: string) => void;

  /**
   * Enforce strict MCP validation.
   */
  strictMcpConfig?: boolean;

  /**
   * Additional CLI arguments.
   */
  extraArgs?: Record<string, string | null>;

  /**
   * When false, disables session persistence to disk.
   * Sessions will not be saved to ~/.claude/projects/ and cannot be resumed later.
   * Useful for ephemeral or automated workflows where session history is not needed.
   * @default true
   */
  persistSession?: boolean;

  /**
   * API-side task budget in tokens. When set, the model is made aware of
   * its remaining token budget so it can pace tool use and wrap up before
   * the limit.
   *
   * @alpha Subject to change in upstream Agent SDK releases.
   */
  taskBudget?: { total: number };

  /**
   * Mirror session transcripts to a custom storage adapter (e.g. Postgres,
   * S3, Redis) in addition to local JSONL files. Cannot be combined with
   * `persistSession: false` — local writes are required for the mirror to
   * function — or with `enableFileCheckpointing: true` — checkpoint backup
   * blobs are not mirrored, so `rewindFiles()` fails after a store-backed
   * resume. Combining it with `continue: true` (without a `resume` ID)
   * additionally requires the store to implement `listSessions()`, which the
   * SDK uses to discover the most recent session. The provider rejects all
   * three invalid combinations at validation time.
   *
   * @alpha Subject to change in upstream Agent SDK releases.
   */
  sessionStore?: SessionStore;

  /**
   * Flush strategy for `sessionStore` transcript mirroring:
   * `'batched'` (default) or `'eager'`. Ignored when `sessionStore` is unset.
   *
   * @alpha Subject to change in upstream Agent SDK releases.
   */
  sessionStoreFlush?: SessionStoreFlush;

  /**
   * Timeout in milliseconds for each `sessionStore.load()` /
   * `sessionStore.listSubkeys()` call during resume materialization.
   *
   * @default 60000
   * @alpha Subject to change in upstream Agent SDK releases.
   */
  loadTimeoutMs?: number;

  /**
   * Custom function to spawn the Claude Code process.
   * Use this to run Claude Code in VMs, containers, or remote environments.
   */
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;

  /**
   * Escape hatch for Agent SDK options. Overrides explicit settings.
   * Provider-managed fields (e.g. model, abortController, prompt, outputFormat)
   * are ignored if supplied here.
   */
  sdkOptions?: Partial<Options>;

  /**
   * Maximum size (in characters) for tool results sent to the client stream.
   * The interior Claude Code process retains full data; this only affects client stream.
   * Tool results exceeding this size will be truncated with a `...[truncated N chars]` suffix.
   * @default 10000
   */
  maxToolResultSize?: number;

  /**
   * Callback invoked when the Query object is created.
   * Use this to access the Query for advanced features like mid-stream
   * message injection via `query.streamInput()`.
   *
   * @example
   * ```typescript
   * const model = claudeCode('sonnet', {
   *   onQueryCreated: (query) => {
   *     // Store query for later injection
   *     myQueryStore.set(sessionId, query);
   *   }
   * });
   * ```
   */
  onQueryCreated?: (query: Query) => void;

  /**
   * Callback invoked when a safe Claude Code query controller is created.
   * Prefer this over `onQueryCreated` for common runtime controls; the raw
   * SDK Query remains available as `controller.rawQuery`.
   */
  onQueryControllerCreated?: (controller: ClaudeCodeQueryController) => void | PromiseLike<void>;

  /**
   * Callback invoked when streaming input mode starts.
   * Provides a MessageInjector that can be used to inject messages mid-session.
   *
   * This enables supervisor patterns where you can redirect or interrupt
   * the agent during execution.
   *
   * @example
   * ```typescript
   * const model = claudeCode("haiku", {
   *   streamingInput: "always",
   *   onStreamStart: (injector) => {
   *     // Store the injector for later use
   *     supervisorInjector = injector;
   *   }
   * });
   *
   * // Later, inject a message mid-session:
   * supervisorInjector.inject("STOP! Change of plans...");
   * ```
   */
  onStreamStart?: (injector: MessageInjector) => void;

  /**
   * Callback invoked when the agent emits a prompt suggestion (a predicted
   * next user prompt). Suggestions are emitted only when `promptSuggestions`
   * is `true` (set via settings or `sdkOptions`); when it is unset, the CLI
   * emits none and this callback never fires. When the callback is set and
   * `promptSuggestions !== false`, the provider drains post-result messages
   * to deliver the suggestion. Delivery is still subject to CLI heuristics —
   * suppressed on the first turn, after API errors, in plan mode, and by
   * `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false` — so it may not fire on every
   * enabled turn.
   *
   * The SDK emits at most one `prompt_suggestion` message per turn, and it
   * arrives AFTER the `result` message — i.e. after the AI SDK response has
   * already finished. That is why suggestions are delivered through this
   * callback instead of `providerMetadata` (which is finalized with the
   * finish event/result).
   *
   * @example
   * ```typescript
   * const model = claudeCode('sonnet', {
   *   promptSuggestions: true,
   *   onPromptSuggestion: (suggestion) => {
   *     console.log('Suggested next prompt:', suggestion);
   *   }
   * });
   * ```
   */
  onPromptSuggestion?: (suggestion: string) => void;
}

/**
 * Controller for injecting messages into an active Claude Code session.
 * Obtained via the onStreamStart callback.
 */
export interface MessageInjector {
  /**
   * Inject a user message into the current session.
   * The message will be queued and sent to the agent mid-turn.
   *
   * @param content - The message content to inject
   * @param onResult - Optional callback invoked when delivery status is known:
   *   - `delivered: true` if the message was sent to the agent
   *   - `delivered: false` if the session ended before the message could be delivered
   *
   * @example
   * ```typescript
   * // Fire-and-forget
   * injector.inject("STOP! Cancel the current task.");
   *
   * // With delivery tracking
   * injector.inject("Change of plans!", (delivered) => {
   *   if (!delivered) {
   *     console.log("Message not delivered - session ended first");
   *     // Handle retry via session resume, etc.
   *   }
   * });
   * ```
   */
  inject(content: string, onResult?: (delivered: boolean) => void): void;

  /**
   * Signal that no more messages will be injected.
   * Call this when the session should be allowed to complete normally.
   */
  close(): void;
}

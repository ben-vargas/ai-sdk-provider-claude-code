# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [4.7.0] - 2026-12-15

### Fixed

- **SDK option compatibility** ([#235](https://github.com/ben-vargas/ai-sdk-provider-claude-code/pull/235)) - The provider now accepts custom `systemPrompt` objects with a string or an array of strings and validates the optional boolean `snapshot` on custom and preset prompts. The query controller forwards `getContextUsage` detail and accepts `'highlights'` in `setMaxThinkingTokens` and `effortLevel: 'max'` in `applyFlagSettings`. These SDK options were already available in 0.3.337.
- **Permission denials outside auto mode** - When the SDK reports `nobody_to_ask`, the error explains that Claude Code could not request a required approval. Both generation paths preserve the denial reasons and report a non-retryable error.

### Added

- **`askWhenAutoModeCannotCheck` and `settingsDelivery`** ([#234](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/234)) - Both settings are optional. Defined `sdkOptions` values override them. Enable the first only when a person answers `canUseTool` for each unchecked call. The provider warns if prompts are disabled or the callback is missing. Set `settingsDelivery: 'initialize'` to send inline settings and sandbox configuration over stdin with Claude Code 2.1.327+. The SDK currently uses `'argv'` when omitted, which exposes inline values on the command line. Custom CLI launches with inline settings or sandbox can now emit a deprecation warning when this option is omitted.

### Changed

- **Claude Agent SDK pinned at `0.3.347`** ([#234](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/234)) - Updates the bundled CLI from 2.1.337 to 2.1.347. The canary now accounts for all 72 SDK options. TypeScript 5.8.3 and Zod 4.6.7 enable full dependency declaration checking in development. The runtime Zod peer range is unchanged.
- **Breaking change in upstream Bash permissions** - Claude Code now routes some previously automatic read-only and `acceptEdits` commands to `canUseTool`, including commands with variable expansion, brackets, comments, assignments, line breaks or non-ASCII letters. With `dontAsk` or no callback, these requests are denied. The `acceptEdits` mode also no longer pre-approves `mv`.
- **Other upstream changes** - The [SDK changelog](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md) details stricter merging of inline sandbox restrictions. Custom spawners must end every output message with a newline. For Windows hosts using the alpha `resolveSettings` API, `readRegistryPolicy` replaces `registryPolicyFingerprint` and the `registryPolicyDifferedFromFingerprint` diagnostic is gone.

## [4.6.1] - 2026-12-08

### Fixed

- **Throwing or rejecting message-injection `onResult` callbacks are isolated and logged** ([#230](https://github.com/ben-vargas/ai-sdk-provider-claude-code/pull/230)) - When a session ends with queued `MessageInjector.inject()` messages, the injector now drains the queue and marks itself closed before invoking each `onResult(false)` callback, and every `onResult` invocation (session-end `false`, post-yield delivery `true`, and late post-close `false`) catches both synchronous throws and returned promise rejections and logs them via `logger.warn` (with stack at `debug`) instead of skipping remaining queued callbacks, escaping as unhandled rejections, or aborting the active query.

## [4.6.0] - 2026-12-08

### Added

- **`Interrupt` hook type** - Re-exports `InterruptHookInput` (added in SDK `0.3.335`), so every member of the SDK `HookInput` union remains exported from the package entry point. `hooks` forwards the event unchanged and the re-exported `HOOK_EVENTS` lists `'Interrupt'`.
- **`allowSlashCommands` setting** ([#218](https://github.com/ben-vargas/ai-sdk-provider-claude-code/pull/218)) - Opt-in boolean setting (default `false`) that omits the `Human:` prefix for a standalone single-message user prompt with one text part starting with `/`, allowing Claude Code to dispatch user-typed slash commands in both string and streaming input modes (including resumed sessions). Whitespace-only AI SDK `system` messages are ignored; a non-empty AI SDK `system` message keeps ordinary formatting and emits a call warning pointing to `settings.systemPrompt`. Commands are not filtered: any the CLI supports in an SDK session run (including built-ins like `/clear`, `/model`, and `/effort`); custom project/user commands require `settingSources`. Validation warns if combined with `verbatimPrompts: true`.

### Fixed

- **Unchecked auto-mode permission denials are not misclassified as authentication or timeout errors** - Starting in SDK `0.3.337`, a turn with `permission_denials` carrying `auto_mode_unchecked` (`'no_check_in_session'` or `'no_verdict'`) sets `is_error: true` while `result` holds the assistant's final prose. Both `doGenerate` and `doStream` now detect `auto_mode_unchecked` denials and surface a non-retryable `APICallError` before auth/timeout substring heuristics run, so assistant prose mentioning words like `"authentication"` or `"timeout"` cannot be misclassified.

### Changed

- **Claude Agent SDK pinned at `0.3.337`** - Bumps the exact `@anthropic-ai/claude-agent-sdk` pin from `0.3.332` (bundled Claude Code CLI `2.1.332` → `2.1.337`). No `Options` keys changed (still 70 keys). Inherited upstream behavior change: since SDK `0.3.333`, `mcpServersDelivery` defaults to `'initialize'` instead of `'argv'` (removing `CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED`); apps running a custom CLI older than `2.1.326` via `pathToClaudeCodeExecutable` or `spawnClaudeCodeProcess` with stdio, SSE, or HTTP `mcpServers` now fail at startup unless they set `mcpServersDelivery: 'argv'`, `mcp_servers_applied: false` may run without those servers while emitting a process warning, and `'initialize'`-delivered servers are not inherited by child Claude Code processes (such as background sessions). Additive upstream types (`PermissionDecisionClassification` `'config'`, new `SDKStartupFailureReason` values, `unfinished_at_resume` / `task_type` / `duration_ms` on task notifications, `description` on `SDKToolProgressMessage`, `built_in`, `utilization_precise`, and cache-tier / `longPrompt` pricing fields) need no provider mapping.
- **Documented opt-in SSH agent forwarding for `git`/`ssh`** ([#220](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/220)) - `SSH_AUTH_SOCK` and `SSH_AGENT_PID` remain excluded from the default subprocess environment allowlist, so the host's agent socket is not forwarded unless explicitly passed. The README now documents how to opt in via `env: { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }` (only the socket is needed) and notes that a per-model `env` replaces provider-level `defaultSettings.env`, backed by regression tests covering default omission and explicit opt-in forwarding.

## [4.5.0] - 2026-12-08

### Added

- **`mcpServersDelivery` setting** ([#219](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/219)) - Maps the Agent SDK's new `mcpServersDelivery` option: how stdio, SSE and HTTP `mcpServers` reach Claude Code. `'argv'` (the SDK default) sends them in one `--mcp-config` flag, which puts each server's `env` and `headers` on the command line, where other users of the machine can read them. `'initialize'` sends them over stdin in the initialize request instead. In-process servers (`createSdkMcpServer`, `createAiSdkMcpServer`, `createCustomMcpServer`) are not affected. Forwarded only when set; `sdkOptions.mcpServersDelivery` overrides it. `'initialize'` requires Claude Code 2.1.326+ (the bundled binary qualifies), and a launch given `--sdk-url` always uses `--mcp-config`. The SDK has deprecated `'argv'` as the default and will switch it to `'initialize'` in a future release: an app that starts its own Claude Code (`pathToClaudeCodeExecutable` or `spawnClaudeCodeProcess`) with such servers and leaves the setting unset now gets a Node `DeprecationWarning` (code `CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED`) once per process (not on a `--sdk-url` launch); setting either value stops it.
- **`PreSkillShellCommand` hook types** - Re-exports `PreSkillShellCommandHookInput` and `PreSkillShellCommandHookSpecificOutput` (new in SDK 0.3.332), so every member of the SDK `HookInput` union is still exported from the package entry point. The event itself needs no mapping: `hooks` is keyed by event name and forwarded unchanged, and the re-exported `HOOK_EVENTS` lists it.
- **`onFailure` and `timeout` on hook matchers** - The `hooks` setting's matcher type now accepts the SDK's `onFailure` (`'continue'` or `'block'`, added in SDK 0.3.317) and `timeout` (seconds), and validation rejects other `onFailure` values and a `timeout` that is not a positive number. `onFailure: 'block'` makes a hook that throws or returns invalid output block the action it guards; the default `'continue'` reports the failure and lets the action go ahead. `'block'` is ignored on `Stop`, `SubagentStop`, `TaskCompleted` and `TeammateIdle`. Hook matchers were already forwarded unchanged, but the setting's type rejected both fields in an object literal.
- **`archiveSession()` and `unarchiveSession()` re-exports** - The SDK's new session helpers (0.3.325) join the other session lifecycle helpers exported from the package entry point. An archived session stays on disk and `listSessions()` still returns it, with `archived: true` on its `SDKSessionInfo`; a prompt sent in it later unarchives it. Both reject a `sessionStore`. The `SDKControlSetPermissionModeResponse` type is re-exported with the other `Query` result shapes.
- **`session_writes_lost` warning** - The SDK's new `session_writes_lost` system message (a full disk or disk quota kept Claude Code from saving the session transcript or `~/.claude.json`, so resuming may miss part of the conversation) is logged as a warning with the error code, what was lost, and the affected session ids. Claude Code sends it as it exits, after the last result, so the response is already complete: it is not recorded in `providerMetadata`, and the provider only reads it while it is still draining post-result messages (when `onSdkMessage` or `onPromptSuggestion` is set and `promptSuggestions` is not `false`). `onSdkMessage` receives the raw message there. The drain stops at the first `prompt_suggestion`, so a `session_writes_lost` that follows a suggestion is not read; Claude Code's stderr line is then the only report.

### Fixed

- **Tool result, tool-call input, and error prompt-excerpt truncation cuts on a code-point boundary** ([#223](https://github.com/ben-vargas/ai-sdk-provider-claude-code/pull/223)) - `truncateToolResultForStream`, `serializeToolCallInput`, and error `promptExcerpt` excerpts cut with `String.prototype.slice(0, max)` / `substring(0, 200)`, which count UTF-16 code units; when unit `max - 1` was a high surrogate (the first half of an emoji or any character outside the BMP), the cut left a lone surrogate at the end of the kept text. A lone surrogate is not well-formed UTF-16, and consumers that store the streamed `tool-result` part or error metadata as JSON hit this: PostgreSQL `jsonb` rejects the value with SQLSTATE 22P02 (`invalid input syntax for type json`). The new `sliceUnitsWellFormed` helper backs the cut off by one unit when it would split a surrogate pair, and all tool-result, tool-call input, and error `promptExcerpt` cut sites use it. The truncation marker keeps counting dropped UTF-16 code units, so it reads one higher when the cut backs off. `MAX_TOOL_RESULT_SIZE` and `MAX_TOOL_CALL_INPUT_LENGTH` are unchanged. An input that already contains a lone surrogate elsewhere is left as is; the fix only guarantees the cut itself does not create one.
- **No false warning when combining `allowedTools` and `disallowedTools`; tool permission docs corrected** ([#212](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/212)) - Validation warned "Both allowedTools and disallowedTools are specified. Only allowedTools will be used." That was never true: the provider forwards both lists unchanged and the CLI applies both, with matching deny rules taking precedence. The warning is removed (forwarding is unchanged). The README, `ClaudeCodeSettings` JSDoc, guides, and `tool-management.ts` example no longer say the lists can't be combined or that `allowedTools` is an allowlist. `allowedTools` only pre-approves tools (they run without prompting); use `tools` to restrict which built-in tools exist (`tools: []` disables them all), and control MCP tools separately.
- **Tool permission examples are accurate** ([#212](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/212)) - `examples/mcp-filesystem.ts` claimed `allowedTools` restricted it to read-only MCP tools while using `bypassPermissions`, which approves every tool, so `write_file` succeeded. It now uses `permissionMode: 'dontAsk'` with only the read tools pre-approved, and ends with a `write_file` attempt that is denied. The guides and `tool-management.ts` no longer list `Delete`, which was never a Claude Code tool, or `NotebookRead`, which current CLIs no longer have. The "read-only mode" pattern no longer denies only `Write`/`Edit` (Bash could still write); it now uses `tools: ['Read', 'Grep', 'Glob']` (in the 0.x guide, a deny list that includes `Bash`).

### Changed

- **An omitted `permissionMode` still means `'default'`** ([#219](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/219)) - Since SDK 0.3.286 the Agent SDK no longer sends `--permission-mode default` when `permissionMode` is omitted; Claude Code then picks the starting mode itself (a `permissions.defaultMode` from the settings the session loads, else `'auto'` where that is its default), and in `'auto'` mode a model classifier approves or denies tool calls and consults `canUseTool` only when it cannot decide. The provider now passes `permissionMode: 'default'` explicitly when the setting is unset, as it already pins `settingSources: []`, so the documented default and the `canUseTool` flow are unchanged by the SDK bump. Set `permissionMode` (or `sdkOptions.permissionMode`) to choose another mode. As before the bump, a `permissions.defaultMode` from settings does not choose the starting mode.
- **`ClaudeCodeQueryController.setPermissionMode()` still resolves with no value** - SDK 0.3.332 changed `Query.setPermissionMode()` to resolve with `{ mode }`, the permission mode now in effect (which can differ from the one requested), or `undefined`. The controller keeps its `Promise<void>` contract, as `interrupt()` does; call `controller.rawQuery.setPermissionMode()` to read the effective mode.
- **Claude Agent SDK pinned at `0.3.332`** - Bumps the exact `@anthropic-ai/claude-agent-sdk` pin from `0.3.283`, resolving the weekly canary's typecheck failure ([#219](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/219)). `mcpServersDelivery` was the only new `Options` key (69 → 70), and the `Query.setPermissionMode()` return type was the only other compile error; typecheck and the unit suite pass against the new pin. The bundled Claude Code CLI moves from 2.1.283 to 2.1.332, the latest CLI release.

### Inherited upstream behavior changes

- Because this bump replaces the bundled Agent SDK runtime (Claude Code 2.1.283 → 2.1.332), 0.3.283 → 0.3.332 changes are inherited. The ones most likely to affect apps:
  - **Option validation is stricter (0.3.327, breaking upstream).** `query()` refuses options that cannot be sent to Claude Code (for example an agent definition with a circular or `BigInt` field), and a hook event's value and each matcher's `hooks` must be arrays. The provider's settings validation already required arrays for `hooks`; values passed through `sdkOptions` are now refused by the SDK. With `sandbox` set, `query()` also fails when `settings` is a JSON string that does not parse (0.3.330); without `sandbox`, Claude Code reports settings that fail validation in a `system/informational` message tagged `settings_not_in_effect`.
  - **Sandboxed Bash is no longer auto-approved (0.3.325).** With the `sandbox` setting, sandboxed Bash commands go through the permission flow unless `autoAllowBashIfSandboxed: true` is set. `sandbox` now merges into an inline `settings.sandbox` block instead of replacing it (0.3.296).
  - **Custom spawners see `--flag=value` arguments (0.3.295).** The SDK now passes the values of its named options in the same argument as the flag, which matters if your `spawnClaudeCodeProcess` inspects `args`.
  - **Subagents and MCP.** Fork subagents are on by default (0.3.302; `CLAUDE_CODE_FORK_SUBAGENT=0` turns them off). A `createSdkMcpServer()` server in an agent's `mcpServers` is deprecated and ignored with a warning; put it in the top-level `mcpServers` (0.3.327). `agentProgressSummaries` can delay a summary by up to 5 minutes while a subagent waits on a cold prompt cache (0.3.318).
  - **Hook `updatedInput` is validated (0.3.300).** `updatedInput` returned by `PreToolUse` and `PermissionRequest` hook callbacks is validated like Claude's own tool input, and unknown keys are dropped; `canUseTool` is unchanged.
  - **Login-refresh failures are no longer `authentication_failed` (0.3.301, 0.3.329).** When a full disk or the macOS Keychain keeps a refreshed login from being saved, the SDK now reports `invalid_request` with a `null` status instead of `authentication_failed` with 401, so the provider no longer classifies the error as an authentication error by its kind (`errorKind` is `'invalid_request'`); its message-text heuristics still apply.
  - **Controller calls can reject in more cases.** `applyFlagSettings()` rejects, applying nothing, when a value would make Claude Code discard its settings layer (0.3.325), and `rewindFiles()` refuses under a managed `fileCheckpointingEnabled: false` (0.3.331).
  - **Thinking.** `thinking: { type: 'disabled' }` and `maxThinkingTokens: 0` run as adaptive thinking on models that cannot turn thinking off (0.3.300).
- Additive surface that needs no provider mapping: optional fields on existing messages (`agent_id` on subagent `assistant`/`user` messages, `run_id` and `parent_task_id` on task events, `credential_expires_at` on results, cache-lifetime token splits in `modelUsage`, a `tag` on `informational` system messages such as `settings_not_in_effect`), `tool_progress` heartbeats while a turn waits on long-running hooks (their `tool_use_id` begins `hook-`; the provider forwards them to `onSdkMessage` only), per-tool permission policies (`tools`) on sdk-type MCP server configs (`mcpServers` values are forwarded unchanged), and `addPlugins`/`refuseIfBusy` on `Query.reloadPlugins()` (reachable through the raw `Query`). These new standalone SDK exports are not re-exported here and can be imported from `@anthropic-ai/claude-agent-sdk`: `BUILTIN_TOOL_NAMES`, `LEGACY_TOOL_NAME_ALIASES`, and the alpha `matchDeniedModels()`.

## [4.4.1] - 2026-10-25

### Changed

- **Examples refreshed for current CLI behavior** ([#205](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/205)) - `structured-output-repro.ts` is now a regression check (current CLIs return `structured_output` for `format` and lookahead schemas), and `limitations.ts` no longer claims tool calling and image inputs are unsupported and reports output tokens separately from total tokens. `tool-streaming.ts` and `mid-stream-injection.ts` drop the `canUseTool` + `bypassPermissions` combination that the SDK never consults. `message-injection.ts` writes into a scratch directory and counts the files written, `custom-config.ts` uses a real deny list, and the `hooks-callbacks.ts` header no longer mentions a `canUseTool` callback it doesn't use. `thinking-traces.ts` uses a prompt that reliably produces summarized thinking, and `skills-option.ts` shows the allowlist rejection. The examples README gains a thinking-traces section and a note on running examples in isolation from auto memory and claude.ai connectors.

### Fixed

- **Subagent and root tool blocks at the same stream index no longer swap input** ([#183](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/183)) - `doStream` tracked content blocks by their bare stream `index`, but subagent stream events (`parent_tool_use_id` set) have their own index space. When a subagent block and a root block shared an index, one block's `input_json_delta` fragments were routed to the other's tool call, and a `content_block_stop` could close the wrong tool, text, or reasoning part. Tool, text, and reasoning block tracking is now scoped by `parent_tool_use_id`, like structured-output block tracking.
- **No tool input delta after the tool call when the assistant message arrives after `content_block_stop`** ([#186](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/186)) - `doStream` closes the tool input and emits the `tool-call` at `content_block_stop`. When the complete assistant `tool_use` message arrived after that stop, its input was still diffed against the streamed input and the remainder (e.g. `1}` after `{"x":`) was emitted as a `tool-input-delta` after the `tool-call`, out of lifecycle order. Snapshots that arrive after the input is closed no longer emit deltas; the already-emitted `tool-call` is unchanged.
- **Tool inputs that arrive only as streamed fragments are size-checked** ([#182](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/182)) - In `doStream`, the 1 MB "Tool input exceeds maximum size" limit ran only on the complete assistant `tool_use` input. A tool input streamed as `input_json_delta` fragments was forwarded as `tool-input-delta` parts and finalized as the `tool-call` input without a check, so with no complete assistant input an oversized input passed through. The streamed input now gets the same limit: `doStream` emits the same `error` part as soon as the running total crosses it, before forwarding the fragment that crosses it (fragments already streamed cannot be retracted). The internal `StructuredOutput` call in JSON mode is still exempt.
- **`text_delta` routes to its own text block** ([#193](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/193)) - `doStream` appended every `text_delta` to the most recently started text part, so with a root and a subagent text block open at once, root text could land in the subagent's part. Deltas now route through their block's tracked part. Untracked (legacy or index-less) deltas keep using the current text part.
- **Untracked `thinking_delta` stays in its scope** ([#194](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/194)) - A `thinking_delta` for an untracked block fell back to the latest reasoning part regardless of `parent_tool_use_id`, so a subagent's reasoning could land in the root reasoning part. The fallback now uses the latest reasoning part of the same scope.
- **Retracted StructuredOutput attempts stay retracted** ([#195](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/195)) - When a refusal-fallback retraction evicted a StructuredOutput attempt, a late `input_json_delta` on its block (or a replay of its assistant message) recreated it, and missing-`structured_output` recovery could return it. Retracted attempts are now tombstoned and their late fragments ignored.
- **Raw tool input fragments respect the tool lifecycle** ([#196](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/196)) - An `input_json_delta` that arrived after a tool's input closed, or after its `tool-call` or `tool-result`, was still forwarded as a `tool-input-delta`. These fragments are now dropped, and the accumulator no longer grows past what was emitted. This applies the same state checks as the assistant-snapshot guard from #186 to the raw fragment path.
- **Retracted tool calls are not re-opened by a replay** ([#197](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/197)) - A replayed assistant `tool_use` or `content_block_start` for a tool already retracted by supersede restarted its input lifecycle and emitted a `tool-call`. Both paths now skip tombstoned tool ids, as tool results and errors already did.
- **Subagent text no longer duplicates root text** ([#200](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/200)) - `doStream` tracked the text already streamed in one counter shared by all scopes. A subagent's complete assistant message overwrote it and a subagent's tool result reset it, so the root's complete assistant message re-emitted text that was already streamed (`ROOTxOOT`, `HELLOLLO`). Streamed-text tracking is now kept per `parent_tool_use_id` scope, and a tool result resets only its own scope.
- **A subagent block start no longer closes the root's text part** ([#201](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/201)) - A subagent `thinking` or `tool_use` `content_block_start` (or a subagent tool result) closed the open text part even when it belonged to the root, and unmapped its block, so later root deltas went to the wrong part. The current text part is now tracked per scope, and these events close only their own scope's part.
- **Missing-`structured_output` recovery uses only the root's text** ([#202](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/202)) - When the CLI returned a successful result without `structured_output`, `doStream` recovered JSON from prose shared by all scopes, so a subagent's JSON could be returned as the answer, or a subagent's tool result could erase the root's prose and cause a `MISSING_STRUCTURED_OUTPUT` error. Recovery now uses only root-scope text. The same applies to `doGenerate`: subagent text is never recovered as the answer, and a subagent's tool result does not end the root's turn. In `doStream`, each completed root text block also replaced the turn's earlier root blocks, so JSON split across two blocks could not be recovered. The blocks of the turn are now joined, with the last block alone as a fallback, and prose from before a root tool call is still discarded.
- **Schema-less JSON mode emits its text in `doStream`** ([#203](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/203)) - With `responseFormat: { type: 'json' }` and no schema, the documented warning and plain-text fallback emitted no text when text arrived as content blocks: the fallback checked whether a text block had started, not whether text had been emitted. The buffered text is now emitted once when the response completes, and JSON mode no longer opens empty text parts for buffered text blocks.
- **A custom `AbortSignal` reason is rethrown** ([#204](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/204)) - When a caller aborted with a reason (`controller.abort(reason)`), `doGenerate` and `doStream` surfaced "Claude Code process aborted by user" instead of the reason. The SDK's abort error does not set `name = 'AbortError'`, so it was not recognized as an abort. The SDK's `AbortError` is now matched by class, and the caller's reason is rethrown (or emitted as the stream `error`). A bare `abort()` without a reason, a reason whose `name` is `'AbortError'` (or whose `code` is `'ABORT_ERR'`), and SDK aborts the caller did not trigger still surface the SDK's abort error.

## [4.4.0] - 2026-10-24

### Fixed

- **Tool calls finalize from the complete assistant input when the streamed input is incomplete** ([#179](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/179)) - At `content_block_stop`, `doStream` built the `tool-call` from the streamed `input_json_delta` accumulator even when the complete assistant message had already arrived, so a dropped or out-of-order fragment could finalize truncated input (`{"file_path":`). The streamed input is still used when it encodes the same value as the assistant input (whitespace, escape, or key-order differences are kept byte-for-byte); otherwise the complete assistant input wins.
- **Ordinary tool input deltas are emitted only once** - When the SDK delivers a complete assistant tool block before its `content_block_stop`, the provider now accounts for input bytes already streamed instead of emitting the full input a second time. This keeps incremental tool-input previews valid while preserving the final tool-call payload.
- **`streamText({ output })` no longer fails when the model submits more than one structured answer** ([#175](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/175)) - `doStream` forwarded each `input_json_delta` of the CLI's internal `StructuredOutput` tool as response text the moment it arrived. When the CLI rejected a first attempt for a schema mismatch and the model retried, both attempts had already been streamed and the AI SDK parsed them as one string (`{"answer":"forty-two"}{"answer":42}`), throwing `NoObjectGeneratedError` even though the CLI's `result` carried the valid `structured_output`. Two schema-valid attempts hit the same failure. `doStream` now buffers each attempt and emits the CLI-validated `structured_output` once at the result, matching `doGenerate`.
- **Subagent `StructuredOutput` frames no longer leak into the answer** - Structured-output block tracking is now scoped by `parent_tool_use_id`, so a subagent's own `StructuredOutput` call, or an untracked subagent `input_json_delta`, can no longer be emitted as (or mixed into) the root object.
- **Internal `StructuredOutput` tool results are suppressed** - The CLI's acceptance/rejection `tool_result` for the internal tool was synthesized as an unknown dynamic tool call in both `doStream` and `doGenerate`, even though the matching `tool_use` was already hidden. Both are now suppressed consistently.
- **Missing-`structured_output` recovery skips rejected attempts** - When the CLI returns a successful result without `structured_output`, streaming recovery now prefers the latest `StructuredOutput` attempt the CLI did not reject before falling back to prose, and never recovers an attempt the CLI rejected or one from a message retracted by a refusal fallback. JSON fragments that arrive without a tool-call id (no `content_block_start`) cannot be matched to the CLI's verdict, so they are never used as the answer by default. A truncated stream no longer flushes a half-written attempt as output.
- **Oversized object tool inputs raise the size-limit error instead of becoming `"[object Object]"`** ([#178](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/178)) - The "Tool input exceeds maximum size" check ran inside the `try` meant for `JSON.stringify` failures, so for an object input over the 1 MB limit the error was swallowed and the `String(input)` fallback (`"[object Object]"`) was emitted as the tool input. The error now propagates: `doGenerate` rejects and `doStream` emits an `error` part. The `String(input)` fallback still applies to inputs `JSON.stringify` cannot serialize (cycles, `BigInt`), and its result is still size-checked. The internal `StructuredOutput` call in JSON mode is never emitted as a tool call, so the limit does not apply to it in `doStream` (as in `doGenerate`).

### Added

- **`streamStructuredOutput` setting** - Opt back in to speculative partial-object streaming (`partialOutputStream` updating field by field, as before this release). Already-streamed text cannot be retracted, so with this enabled a run in which the model submits more than one structured answer still fails with `NoObjectGeneratedError`. Defaults to `false`.

### Changed

- **Structured output streams in one piece by default** - With `streamText({ output })`, `partialOutputStream` now yields the complete object when the run finishes instead of incremental partials. Tool progress, reasoning, and raw events still stream live, and `includePartialMessages` is still enabled by default. Set `streamStructuredOutput: true` to restore incremental partials, or render previews from raw SDK events (`onSdkMessage` / `includeRawChunks`). The README no longer describes structured output as "constrained decoding"; the CLI validates the answer against the schema and asks the model to retry on a mismatch.

## [4.3.3] - 2026-09-28

### Added

- **`verbatimPrompts` setting** ([#172](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/172)) - Maps the Agent SDK's new `verbatimPrompts` option: every user message is sent with `client_composed: true`, so Claude Code delivers the prompt text as written, with no `@path` file-mention expansion and no slash-command dispatch. Use it when prompt text is assembled from content the end user did not type. On current CLIs such a turn also skips the turn-start attachment pass as a whole (`@server:resource` MCP mentions, nested `CLAUDE.md` and rules files, skill and tool listings, per-turn reminders); most of that context arrives after the turn's first tool call instead. Forwarded only when set (the SDK default is `false`); `sdkOptions.verbatimPrompts` overrides it. Requires Claude Code 2.1.248+ (the bundled binary qualifies). Provider notes: ordinary AI SDK user prompt text is prefixed with `Human:`, so a leading slash in that text does not reach the CLI as a leading command; messages sent through `MessageInjector` or `Query.streamInput()` are not prefixed, and the setting applies to those too. In smoke tests against the bundled CLI, `@path` mentions were not expanded under the isolation default (`settingSources: []`) even with the setting off.

### Fixed

- **`sdkOptions.projectConfigRoot` is validated** - Settings validation now applies the absolute-path check to the effective `projectConfigRoot`, so a relative (or non-string) value supplied through the `sdkOptions` override is rejected at model construction instead of reaching the SDK. Previously only the first-class setting was checked.

### Changed

- **Claude Agent SDK pinned at `0.3.283`** - Bumps the exact `@anthropic-ai/claude-agent-sdk` pin from `0.3.278`, resolving the weekly canary's Options drift guard failure ([#172](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/172)). `verbatimPrompts` was the only new `Options` key (68 → 69); typecheck and the unit suite pass against the new pin. The bundled Claude Code CLI moves from 2.1.278 to 2.1.283, the latest CLI release.

### Inherited upstream behavior changes

- Because this bump replaces the bundled Agent SDK runtime (Claude Code 2.1.278 → 2.1.283), 0.3.278 → 0.3.283 changes are inherited. All are additive for this provider: a new alpha `prewarm()`/`SpareProcess` API (a standalone SDK query path like `startup()`; not re-exported here), `Query.readMcpResource()` for MCP Apps `ui://` resources (reachable through the raw `Query`), optional `trigger`/`user_message_uuid`/`timestamp` fields on `conversation_reset` messages, and `client_composed`/`inline_pastes` fields on `SDKUserMessage`. `Query.setMaxThinkingTokens()` now rejects a `'highlights'` display the session cannot send instead of silently falling back; the provider's `ClaudeCodeQueryController` does not accept `'highlights'`, so this only affects callers of the raw `Query`.

## [4.3.2] - 2026-09-21

### Added

- **`projectConfigRoot` setting** ([#170](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/170)) - Maps the Agent SDK's new `projectConfigRoot` option: the absolute path of the trusted checkout that `cwd` is a worktree of. Project settings (hooks, permissions), `.mcp.json`, the `.claude` config trees (commands, agents, skills, workflows, routines, output-styles) and `CLAUDE_PROJECT_DIR` resolve from there instead of `cwd`, so the branch checked out in the worktree cannot change what the session runs. Forwarded only when set (the SDK default resolves from `cwd`); `sdkOptions.projectConfigRoot` overrides it. Validation rejects relative paths. Requires Claude Code 2.1.275+ (the bundled binary qualifies).
- **`McpServerProvenance` type re-export** - The SDK 0.3.278 `{ name, source }` shape now carried on `canUseTool` options (`mcpServer`) and tool hook inputs (`mcp_server`) for `mcp__*` tools, so hosts can key trust decisions on `source` instead of the tool-name prefix.

### Changed

- **Claude Agent SDK pinned at `0.3.278`** - Bumps the exact `@anthropic-ai/claude-agent-sdk` pin from `0.3.263`, resolving the weekly canary's Options drift guard failure ([#170](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/170)). `projectConfigRoot` was the only new `Options` key (67 → 68); typecheck and the unit suite pass against the new pin.

### Inherited upstream behavior changes

- Because this bump replaces the bundled Agent SDK runtime, 0.3.263 → 0.3.278 behavior changes are inherited. Notably, system-prompt recording is now on by default: a conversation's first request renders the system prompt (including a preset `append` or a custom prompt), records it, and every later request or resume of that session sends the record as-is until compaction or a new session — pass `snapshot: false` on the preset/custom prompt object to render fresh each request. `AgentDefinition` gains `omitClaudeMd` (passes through the `agents` setting unchanged), and `canUseTool` options / tool hook inputs carry MCP server provenance (see Added above).

## [4.3.1] - 2026-09-07

### Fixed

- **Guarded rewind model reuse** - After a successful guarded rewind, subsequent generation and streaming calls on the same model continue the resulting session instead of repeating the stale guard or forking again. Consumption applies after `sdkOptions` overrides, preserves failed attempts and shared caller settings, and clears the initial rewind/fork/session/continue controls.
- **Rewind guidance** - Corrects `resumeDropsTurn` to identify the discarded prompt UUID paired with `resumeSessionAt` at the kept turn's last chain entry; documents one-shot successful consumption and clearing refused guards before plain resume.

## [4.3.0] - 2026-09-07

### Added

- **`permissionPrompts` and `pluginDelivery` settings** ([#164](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/164)) - Exposes the SDK's permission prompt routing (`host` or `none`) and plugin delivery (`argv` or `initialize`) options, with validation and `sdkOptions` overrides. Unset options preserve SDK defaults. `permissionPrompts: 'none'` denies requests that would prompt; permission mode, rules and hooks still apply. Plugin delivery over stdin requires Claude Code 2.1.261+ (the bundled binary qualifies).

### Changed

- **Claude Agent SDK pinned at `0.3.263`** - Updates the exact pin from `0.3.251` and accounts for both new options in the compile-time drift guard for #164.

## [4.2.0] - 2026-08-31

### Added

- **`errorKind` on `ClaudeCodeErrorMetadata`** ([#155](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/155)) - The structured SDK assistant error kind (`SDKAssistantMessageError`, e.g. `'account_on_hold'`, `'billing_error'`, `'overloaded'`) is now preserved on every mapped error path: authentication `LoadAPIKeyError`s, timeouts, retryable overload/rate-limit errors, model-not-found, and the generic fallback. The field is set only when the SDK delivered the kind structurally — heuristic (message/stderr text) classifications never fabricate one. Typed as open `string` so future SDK kinds flow through without a type-level break.
- **`isAccountStateError()` helper** ([#155](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/155)) - Returns true exactly when the metadata carries the structured kind `'account_on_hold'` or `'billing_error'` on an `APICallError`. These are account-state problems resolved in the Anthropic Console, not credential problems — they are `APICallError`, never `LoadAPIKeyError`, and never satisfy `isAuthenticationError()`.
- **`SDKAssistantMessageError` type re-export** - The SDK's current known-value union of structured assistant error kinds, for consumers narrowing `errorKind`.
- **Actionable `account_on_hold` / `billing_error` mapping** ([#155](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/155)) - Structurally reported account-state kinds now map to non-retryable `APICallError`s with console guidance, classified before the auth-substring heuristics so account-state error text mentioning "unauthorized" cannot be misrouted to re-authentication.
- **`perTaskStopAffordance` setting** ([#153](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/153)) - Maps the Agent SDK's new `perTaskStopAffordance` option: a capability assertion that the host app renders per-task stop controls wired to `stopTask()`, so an interrupt on a live open-input query spares running background tasks and only aborts the current turn. Unset means the SDK's fail-closed default (interrupt kills background tasks); one-shot (closed-input) requests kill held-back tasks on interrupt regardless.
- **Completed hook type re-exports** - Re-exports `PreModelSwitchHookInput`, `PostModelSwitchHookInput`, `PreModelSwitchHookSpecificOutput`, and `PostModelSwitchHookSpecificOutput` (new in SDK 0.3.251) plus the previously missing `DirectoryAddedHookInput`, restoring the "every member of the SDK `HookInput` union" guarantee, with a compile-time entry-point check.

### Changed

- **Account-state error messages** - Structurally reported `account_on_hold` / `billing_error` failures now carry actionable Anthropic Console guidance appended to the original SDK message (previously generic fall-through text). Retryability and error classes for all previously mapped kinds are unchanged.
- **Claude Agent SDK pinned at `0.3.251`** - Bumps the exact `@anthropic-ai/claude-agent-sdk` pin from `0.3.232`, resolving the weekly canary's Options drift guard failure ([#153](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/153)). `perTaskStopAffordance` was the only new `Options` key (64 → 65); typecheck and the unit suite pass against the new pin.

### Inherited upstream behavior changes

- Because this bump replaces the bundled Agent SDK runtime, 0.3.232 → 0.3.251 behavior changes are inherited. Notably, an `AgentDefinition` that omits `model` now uses a configured default subagent model before falling back to the parent model. New hook events `PreModelSwitch`/`PostModelSwitch` and the `account_on_hold` assistant error kind (mapped to an actionable non-retryable error in this release, together with `billing_error` — see Added above) also arrive with this runtime.

## [4.1.1] - 2026-08-14

### Changed

- **Claude Agent SDK pinned at `0.3.232`** - Bumps the exact `@anthropic-ai/claude-agent-sdk` pin from `0.3.226` to current npm `latest`. `keyof Options` is unchanged (64 keys; last new key remains `resumeDropsTurn`). No video content block. Do not use `0.3.233` / dist-tag `next`.
- **AI SDK dependency pins refreshed** - `@ai-sdk/provider` `^4.0.2` → `^4.0.7`, `@ai-sdk/provider-utils` `^5.0.5` → `^5.0.27`, and `ai` (devDependency) `^7.0.16` → `^7.0.66`. Hygiene/CLI-parity only; no LanguageModelV4 or ProviderV4 contract change and no video input.

## [4.1.0] - 2026-08-10

### Added

- **`resumeDropsTurn` setting** ([#142](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/142)) - Maps the Agent SDK's new `resumeDropsTurn` option: when resuming a session, drop the turn containing the given chain-entry UUID from the restored context (companion to `resumeSessionAt` for forking at a specific point).

### Changed

- **Claude Agent SDK pinned at `0.3.226`** - Bumps the exact `@anthropic-ai/claude-agent-sdk` pin from `0.3.205`, resolving the weekly canary's Options drift guard failure ([#142](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/142)). `resumeDropsTurn` was the only new `Options` key; typecheck and the unit suite pass against the new pin.

## [4.0.1] - 2026-07-10

### Fixed

- **Visible and bounded subprocess diagnostics** ([#136](https://github.com/ben-vargas/ai-sdk-provider-claude-code/issues/136)) - Error messages now carry a trimmed stderr tail, authentication and timeout classification also inspect captured stderr using separate high-precision login/API-key and timeout phrases to avoid incidental matches, and retained stderr stored in mapped error metadata, including timeout errors, is capped at 4000 characters.

## [4.0.0] - 2026-07-10

### Added

- **Claude Agent SDK event callbacks** - Adds first-class `onSdkMessage`, `onTaskEvent`, `onHookEvent`, `onMcpStatusChange`, `onElicitation`, and `agent` settings so hosts can observe raw SDK messages, task/subagent lifecycle, hook lifecycle, the request's initial MCP server status snapshot, MCP elicitation, and named main-thread agents without reaching through `sdkOptions`.
- **Query controller API** - Exports `createClaudeCodeQueryController(query)` and the `ClaudeCodeQueryController` type, and adds `onQueryControllerCreated` for safe live-query controls (`interrupt`, `setPermissionMode`, `setMcpPermissionModeOverride`, `setModel`, `setMaxThinkingTokens`, `applyFlagSettings`, `mcpServerStatus`, `reconnectMcpServer`, `toggleMcpServer`, `setMcpServers`, `getContextUsage`, `rewindFiles`, `stopTask`, `backgroundTasks`, and optional `streamInput`) while keeping the raw SDK `Query` reachable via `controller.rawQuery`. Control-protocol calls require the SDK `Query` to still be live, and most require SDK streaming input/output.
- **Expanded provider metadata** - Adds `taskEvents`, `hookEvents`, initial MCP server-status snapshots in `mcpServers`, and enriched `permissionDenials` (`agentId`, `decisionReasonType`, and `raw` when available) under `providerMetadata['claude-code']`.
- **Additional SDK helper re-exports** - Re-exports `resolveSettings`, `filterEscalatingDefaultMode`, `SandboxCredentialsConfig`, and `SDKFilesPersistedEvent`.
- **Auto image streaming** - With `streamingInput: 'auto'`, supported image payloads now enable the Agent SDK streaming-input path automatically instead of requiring callers to set `streamingInput: 'always'` only for image prompts; `streamingInput: 'off'` disables that path and emits a generic `type: 'other'` image streaming-input warning.

### Changed

- **AI SDK v7 / LanguageModelV4 port** - Updates the provider implementation for the AI SDK v7 provider contract and documents the remaining v7 support boundaries.
- **Runtime and package baseline raised** - Requires Node.js >=22, ships ESM-only output (CommonJS `require()` is no longer available), and requires a Zod peer of `^4.1.8`.
- **Claude Agent SDK pinned at `0.3.205`** - Bumps the exact `@anthropic-ai/claude-agent-sdk` pin to `0.3.205`. Upstream fixed the `0.3.198`–`0.3.202` published `.d.ts` defect (undeclared `SDKControlRequestProgressMessage`/`SDKConversationResetMessage`) in `0.3.203`; `0.3.205` also changes `Query.interrupt()` to return the control-protocol response, which the query controller absorbs so `ClaudeCodeQueryController.interrupt()` keeps resolving `void`. The dependency stays an exact pin (not a caret) because upstream releases have repeatedly shipped broken type declarations; the weekly canary gates each pin move.
- **Tool-error stream extension removed** - Failed tool executions now use the AI SDK spec shape: `tool-result` with `isError: true`, replacing the provider-specific `tool-error` stream extension.
- **AI SDK v6 users** - Stay on the maintained 3.x line (`ai-sdk-v6` dist-tag, `ai-sdk-v6` maintenance branch) until adopting AI SDK v7 with the 4.x line.
- **Optional-provider feasibility documented** - `ProviderV4.files()` and `ProviderV4.skills()` remain absent because Claude Agent SDK `0.3.205` has no direct durable provider-reference upload API for files or skill bundles; the README distinguishes inline file data from reusable provider-reference uploads.
- **Workflow serialization deferred** - Documents that `@ai-sdk/provider-utils@5.0.5` exposes `WORKFLOW_SERIALIZE`, `WORKFLOW_DESERIALIZE`, and `serializeModelOptions()` for provider model classes, while this provider defers serialization for provider instances/settings; callback and function settings must be reconstructed by applications.
- **Custom/reasoning-file feasibility documented** - Documents current V4 behavior for `custom` and `reasoning-file` parts: assistant-history replay skips parts Claude Code cannot represent, and the provider does not emit custom output or durable reasoning-file artifacts yet.

### Fixed

- **SDK peer lockfile fidelity restored** - Restores the `@anthropic-ai/sdk` and `@modelcontextprotocol/sdk` peer dependency lockfile entries so clean installs get the Agent SDK's full derived type fidelity, and removes the CI `--legacy-peer-deps` flag now that standard peer resolution succeeds.
- **Structured output tool envelope suppressed** - JSON-mode structured output now streams and returns only the object text, without leaking the Agent SDK's internal `StructuredOutput` tool lifecycle as provider-executed tool parts.
- **JSON-mode tool argument streaming isolated** - Ordinary tool calls in JSON-mode requests no longer leak their argument deltas into response text, emit empty-input tool calls, or produce out-of-order tool-input deltas after the tool call; server/MCP tool blocks (`server_tool_use` / `mcp_tool_use`) also no longer leak their argument deltas into response text.
- **Assistant history tool-result replay** - Replayed assistant history now round-trips tool results correctly under the v7 message/content model instead of losing the result context.
- **Non-data image URL schemes rejected safely** - Image file parts whose URL uses a scheme other than `data:` (for example `file://` or `blob:`) now emit the image-URL warning instead of falling through to the base64 fallback, which previously encoded the URL string itself as image data.
- **Non-image file parts warn instead of vanishing** - Inline file parts with a non-image media type (for example `application/pdf`) now emit an `Unsupported file part` call warning instead of being silently dropped from the prompt.
- **Prompt-suggestion default documented correctly** - The CLI emits `prompt_suggestion` only when `promptSuggestions: true` (unset means disabled, verified against Agent SDK 0.3.205); README/JSDoc previously claimed unset meant enabled. `validateSettings` now warns when `onPromptSuggestion` is registered without `promptSuggestions` enabled.

## [3.5.1] - 2026-07-06

### Fixed

- **Weekly SDK canary triage for `SDKMessage` collapse** - The canary against `@anthropic-ai/claude-agent-sdk@0.3.201` failed with two misleading TS7006 errors because that release's published `sdk.d.ts` references `SDKControlRequestProgressMessage` and `SDKConversationResetMessage` in the `SDKMessage` union without declaring either type (upstream anthropics/claude-agent-sdk-typescript#363, unfixed as of 0.3.201). Under this repository's `skipLibCheck` setting, those missing names collapse the whole union to `any`, hiding the real upstream type breakage behind uncontextualized callbacks.
- **Result-error filters hardened without runtime changes** - The two result-error filter callbacks are now explicitly annotated as `(e: unknown): e is string`, so collapsed contextual typing cannot surface as TS7006. The filter predicate and runtime behavior are unchanged.
- **Self-documenting compile-time guard for broken SDK releases** - `src/options-coverage.test.ts` now fails typecheck with a single named error (`SDKMessage_collapsed_to_any__...`) whenever the `SDKMessage` union collapses, keeping the weekly canary red for the real reason and blocking a dependency bump onto a broken SDK release.
- **Canary failure guidance split by failure mode** - Canary workflow comments and the auto-filed issue text now give separate triage guidance for Options drift versus SDKMessage collapse. The pinned dependency is unchanged (`^0.3.170`, with lockfile `0.3.170`), and this release makes no runtime behavior changes.

## [3.5.0] - 2026-06-10

This release upgrades the provider to `@anthropic-ai/claude-agent-sdk` 0.3.x (from 0.2.63) and closes the resulting capability gap in one pass: every non-excluded SDK `Options` field is now reachable as a first-class setting (enforced by a new compile-time drift guard), stream handling understands the new 0.3.x message types (refusal fallbacks, superseded messages, timing metadata), AI SDK conformance is tightened (honest warnings, tool-call history round-trip, an MCP bridge helper for AI SDK tools, and `doGenerate` now surfaces provider-executed tool parts in `content`), and session lifecycle helpers, warm-start re-exports, and user-dialog support are exposed. A weekly canary CI job now tests against `@anthropic-ai/claude-agent-sdk@latest` to catch upstream drift early.

### Added

- **`CLAUDE_AGENT_SDK_CLIENT_APP` default** - The provider identifies itself to the Agent SDK (User-Agent) as `ai-sdk-provider-claude-code/<version>` unless the variable is already set via the process environment, the `env` setting, or `sdkOptions.env`.
- **New error mappings for SDK 0.3.x error kinds** - `overloaded` maps to a retryable `APICallError`, `model_not_found`/`no such model` map to a non-retryable `APICallError` with a clear message, and `oauth_org_not_allowed` maps to the authentication error path (`LoadAPIKeyError`).
- **New SDK 0.3.x option passthroughs in `ClaudeCodeSettings`** - `skills` (`string[] | 'all'` single-switch skills enablement; no need to add `'Skill'` to `allowedTools`), `settings` (inline `Settings` object or settings file path), `managedSettings` (restrictive policy-tier settings), `toolAliases` (map built-in tool names to replacement tools), `toolConfig` (per-tool configuration), `planModeInstructions`, `title`, `forwardSubagentText`, `agentProgressSummaries`, and `includeHookEvents`. A runnable `examples/skills-option.ts` (`npm run example:skills-option`) demonstrates the `skills` setting end-to-end with a self-contained temp-project skill — a positive run with no `allowedTools` wiring, and a `skills: []` contrast showing omitted skills are rejected at invocation (enablement allowlist, not a sandbox).
- **Alpha option passthroughs** (marked `@alpha`, subject to upstream change) - `taskBudget` (`{ total: number }`), `sessionStore`, `sessionStoreFlush` (`'batched' | 'eager'`), and `loadTimeoutMs`. Combining `sessionStore` with `persistSession: false` (transcript mirroring requires local session writes), with `enableFileCheckpointing: true` (checkpoint backup blobs are not mirrored, so `rewindFiles()` fails after a store-backed resume), or with `continue: true` when the store lacks `listSessions()` and no `resume` ID is given (the SDK needs `listSessions()` to discover the most recent session) is rejected at validation time per SDK constraints.
- **New SDK re-exports** - Types `EffortLevel`, `Settings`, `ToolConfig`, `AgentDefinition`, `SessionStore`, `SessionStoreFlush` and values `SYSTEM_PROMPT_DYNAMIC_BOUNDARY`, `InMemorySessionStore`.
- **Timing metadata in `providerMetadata['claude-code']`** - `ttftMs` (time to first token), `ttftStreamMs`, `timeToRequestMs`, and `terminalReason` are now exposed alongside the existing `costUsd`/`durationMs`/`modelUsage` when present on the SDK result message (both `doGenerate` and `doStream`).
- **`apiRetries` in `providerMetadata['claude-code']`** - API retry messages (`api_retry`) are debug-logged and counted; the total appears in providerMetadata when greater than zero.
- **`permissionDenials` in `providerMetadata['claude-code']`** - Auto-denied tool calls (`permission_denied` messages) are warn-logged and recorded as `{ toolName, toolUseId?, reason? }` entries, merged (deduped by `tool_use_id`) with the result message's `permission_denials` list — the only place PreToolUse-hook denials surface — so denials are visible without waiting for the model to mention them.
- **`onPromptSuggestion` callback in `ClaudeCodeSettings`** - Receives the predicted next user prompt when `promptSuggestions: true`. The suggestion arrives after the `result` message (post-finish), which is why it is delivered via callback instead of `providerMetadata`. The post-result drain is bounded: it stops after the first suggestion (the SDK emits at most one per turn) and times out after 10s so a lingering CLI cannot hold the subprocess open indefinitely. A runnable `examples/prompt-suggestions.ts` (`npm run example:prompt-suggestions`) bridges the post-finish callback with a promise + bounded race and feeds the suggestion back as the next turn.
- **`estimatedThinkingTokens` in `providerMetadata['claude-code']`** - Live `thinking_tokens` estimates from the redacted-thinking phase are accumulated (per-frame deltas summed across thinking blocks) and surfaced when greater than zero. The SDK documents the estimate as not being the authoritative billed output tokens, so it is deliberately surfaced as metadata instead of feeding `usage.outputTokens.reasoning`.
- **Explicit handling for SDK 0.3.x stream messages** - `model_refusal_fallback` and superseding assistant messages are debug-logged, and refusal-fallback retractions are honored in both modes: `doGenerate` drops retracted text and thinking segments so only kept content plus the canonical replacement is returned, and `doStream` retracts only the superseded segments from its accumulators and (when the replacement was not already delivered via stream events) closes the open text part and emits the replacement as a new text part - the already-streamed refused text cannot be un-streamed, but the model's actual answer is never dropped. The informational subtypes `notification`, `status` (including `'requesting'` and compaction results), `task_updated`, `session_state_changed`, `commands_changed`, `memory_recall`, and `plugin_install` are intentionally debug-logged and ignored via a single consolidated code path. `mirror_error` (a `sessionStore` transcript-mirror append failure — a DROPPED batch) is NOT informational: it is warn-logged and recorded in `providerMetadata['claude-code'].mirrorErrors`.
- **New hook/type re-exports** - Every member of the SDK `HookInput` union (30 hook event input types, including `PostToolUseFailureHookInput`, `NotificationHookInput`, `StopHookInput`, `SubagentStartHookInput`, `SubagentStopHookInput`, `PreCompactHookInput`, `PermissionRequestHookInput`, `SetupHookInput`, `ElicitationHookInput`, `ElicitationResultHookInput`, `ConfigChangeHookInput`, `WorktreeCreateHookInput`, and `WorktreeRemoveHookInput`), the `HookJSONOutput` union members `AsyncHookJSONOutput`/`SyncHookJSONOutput` and all 20 `*HookSpecificOutput` payload types, plus `HookPermissionDecision` (adds `'defer'`), `SDKMessageOrigin`, and `TerminalReason`. The `HOOK_EVENTS` runtime const (value-level companion to the `HookEvent` type) is also re-exported.
- **More SDK type re-exports used by the public surface** - `Options` (the SDK `query()`/`startup()` options shape referenced by `systemPrompt`/`tools`/`sdkOptions`), `SDKMessage`/`SDKUserMessage` (needed to type `Query` iteration, `Query.streamInput()`, and `WarmQuery.query()`), the `Query` method result shapes (`SlashCommand`, `ModelInfo`, `AgentInfo`, `AccountInfo`, `McpServerStatus`, `RewindFilesResult`, `McpSetServersResult`), `PermissionMode` and `PermissionUpdateDestination` (referenced by every `PermissionUpdate` variant), `SdkBeta`/`SdkPluginConfig`/`SandboxSettings` (plus `SandboxNetworkConfig`, `SandboxFilesystemConfig`, `SandboxIgnoreViolations`), the `McpServerConfig` union members (`McpStdioServerConfig`, `McpSSEServerConfig`, `McpHttpServerConfig`, `McpSdkServerConfig`) and `McpServerConfigForProcessTransport` (per-agent MCP server map values), and the SDK's `AbortError` error class (relevant on the standalone warm-start path where SDK errors propagate unwrapped).
- **Context usage documentation (3.x, superseded in 4.x)** - Initially documented how to call `query.getContextUsage()` via the raw `onQueryCreated` callback and a `Stop` hook while the CLI subprocess is live. In the 4.x line, the README and `examples/context-usage.ts` use `onQueryControllerCreated` / `ClaudeCodeQueryController.getContextUsage()` for the same timing requirement, with `controller.rawQuery` still available for raw SDK access.
- **Warnings for silently-dropped call options** - `tools`, `toolChoice` (other than `'auto'`), and `maxOutputTokens` now emit `unsupported` warnings instead of being silently ignored. The Claude Code CLI executes its own tools, so AI SDK tools cannot be auto-bridged at the provider layer; the `tools` warning points to the `createAiSdkMcpServer` helper and the `mcpServers`/`allowedTools` settings.
- **`createAiSdkMcpServer(name, tools)` helper** - Bridges AI SDK tool definitions (the `ai` package's `tool()` helper) into an in-process SDK MCP server for the `mcpServers` setting. Automatic bridging via the AI SDK `tools` option is impossible at the provider layer (providers only receive tool declarations; `execute` lives in the `ai` package layer), so this is the explicit alternative. String results pass through as MCP text content, other results are `JSON.stringify`'d, and thrown errors become `isError` tool results instead of crashing the CLI session. Requires a Zod object schema and an `execute` function on every tool — `jsonSchema()`-based or execute-less tools throw at creation time. The Agent SDK's `tool()` performs FIELD-LEVEL validation and transforms and strips unknown keys before `execute`; object-level constructs (`.refine()`/`.superRefine()`, `.strict()`/`.passthrough()`/`.catchall()`) are NOT enforced by the bridge (re-parsing would re-run transforms and reject valid transform schemas), so do cross-field/unknown-key checks inside `execute`. Also exports the structural `AiSdkLikeTool`/`AiSdkToolExecuteOptions` types (no dependency on the `ai` package), adds a "Using AI SDK Tools" README section, and ships a runnable `examples/ai-sdk-tools.ts` (`npm run example:ai-sdk-tools`).
- **Provider-executed tool parts in `doGenerate` content** - `doGenerate` now emits `tool-call`/`tool-result` content parts for CLI-executed tools, interleaved with text/reasoning parts in arrival order, so `generateText` steps content carries the tool information that previously existed only on the streaming path (matching field shapes: `providerExecuted`/`dynamic` flags, `rawInput`/`rawResult`/`rawError` plus `parentToolCallId` in `providerMetadata['claude-code']`, Task-subagent parent tracking, and `maxToolResultSize` truncation). CLI `tool_error` blocks surface as `tool-result` parts with `isError: true`: the V3 content union has no `tool-error` member and AI SDK core's `asContent()` drops unknown content part types, so an `isError` tool-result is the shape that round-trips into a proper `tool-error` part in `generateText` steps content (the streaming path keeps its provider-extension `tool-error` stream part, which AI SDK core handles natively). The block-to-part conversion is shared between `doGenerate` and `doStream` so the two paths cannot drift, and refusal-fallback `supersedes` retractions drop tool parts from superseded assistant messages alongside their text and thinking — including cleaning up parent-tracking state (a retracted `Task` no longer pollutes fallback parent inference) and dropping late tool results for retracted calls instead of emitting orphans.
- **Warm-start re-exports (`startup` / `WarmQuery`)** - The SDK's `startup()` helper pre-spawns the CLI subprocess and completes its initialize handshake, returning a `WarmQuery` handle whose `query()` writes the prompt to the ready process (no startup latency). Note the documented limitation: a `WarmQuery` is a standalone SDK query path (its `query()` returns the SDK `Query` directly, once per handle) and the SDK exposes no option for handing a pre-warmed process to a regular `query()` call, so warm start cannot accelerate `generateText`/`streamText` requests made through this provider. The README section "Reducing time-to-first-token (warm start)" documents the standalone usage pattern, and a runnable `examples/warm-start.ts` (`npm run example:warm-start`) compares a cold `generateText` baseline against the warm path side-by-side using the new timing metadata (`ttftMs`, `ttftStreamMs`, `timeToRequestMs`, `warmSpareClaimed`).
- **`warmSpareClaimed` in `providerMetadata['claude-code']`** - Surfaced (both `doGenerate` and `doStream`) when the SDK result message reports whether the query was served from a pre-warmed spare CLI process; `false` is surfaced too, so consumers can distinguish "reported as not claimed" from "not reported".
- **`onUserDialog` and `supportedDialogKinds` settings** - Passthroughs for the SDK's blocking user-dialog handling (`request_user_dialog` control requests, e.g. `'refusal_fallback_prompt'`). The SDK fails closed around dialogs: a dialog kind not declared in `supportedDialogKinds` is never emitted and the dialog-gated flow degrades to its no-dialog behavior, and providing the callback alone does not opt the consumer in. `supportedDialogKinds` requires `onUserDialog` (the SDK throws on a non-empty list without the callback); the provider rejects that combination at validation time. Cross-option SDK constraints are evaluated against the effective settings (the `sdkOptions` overlay participates on both sides). Types `OnUserDialog`, `UserDialogRequest`, and `UserDialogResult` are re-exported.
- **`permissionMode: 'auto'`** - The new SDK 0.3.x permission mode is accepted by settings validation and documented in the README permission-mode row. `'delegate'` was removed in SDK 0.3.x — the bundled CLI rejects `--permission-mode delegate` at argv parsing — so the provider now rejects it at validation time (in both the `ClaudeCodeSettings` type and the Zod enum) instead of letting every query fail at spawn time.
- **`PermissionDecisionClassification` re-export and permission docs** - `PermissionResult` (both branches) gained an optional `decisionClassification` (`'user_temporary' | 'user_permanent' | 'user_reject'`), and the `canUseTool` callback now receives optional `title`/`displayName`/`description` fields for rendering permission prompts — both are type-level SDK additions documented in the README (no provider code change needed).
- **Permission hooks example** - `examples/hooks-permission-denied.ts` (`npm run example:hooks-permissions`) demonstrates a `PreToolUse` hook that returns `permissionDecision: 'allow'` for known-safe tools and NO decision otherwise (deferring to the permission system / `canUseTool`), plus a `PermissionDenied` hook observing tools auto-denied without a prompt. It deliberately does NOT return `permissionDecision: 'defer'` alongside `canUseTool` — that combination currently fails the tool call before `canUseTool` is consulted (see the upstream caveats above).
- **Session lifecycle helper re-exports** - `listSessions`, `forkSession`, `getSessionInfo`, `getSessionMessages`, `deleteSession`, `renameSession`, `tagSession`, `listSubagents`, `getSubagentMessages`, and the alpha `SessionStore` utilities `foldSessionSummary` and `importSessionToStore`, plus their option/result types (`ListSessionsOptions`, `ForkSessionOptions`, `ForkSessionResult`, `GetSessionInfoOptions`, `GetSessionMessagesOptions`, `GetSubagentMessagesOptions`, `ListSubagentsOptions`, `SessionMutationOptions`, `ImportSessionToStoreOptions`) and related shapes (`SDKSessionInfo`, `SessionMessage`, `SessionKey`, `SessionStoreEntry`, `SessionSummaryEntry`, `SessionCronSummary`). A new [docs/sessions.md](docs/sessions.md) guide ties the session settings (`sessionId`, `resume`, `resumeSessionAt`, `forkSession`, `continue`, `persistSession`, `title`) together with the helpers — including which operate on `~/.claude/projects/` disk storage vs a custom `SessionStore`, and the `title` setting vs `renameSession()` relationship — and a runnable `examples/session-management.ts` (`npm run example:sessions`) walks the create → resume → fork → inspect → delete lifecycle.
- **Compile-time SDK Options drift guard** - `src/options-coverage.test.ts` partitions `keyof Options` into mapped, provider-managed, and consciously-excluded buckets and fails `typecheck` with the offending key's name whenever a new SDK release adds an `Options` field this provider neither maps nor excludes (and, in reverse, when a listed key is removed upstream).
- **Weekly SDK canary workflow** - `.github/workflows/canary.yml` installs `@anthropic-ai/claude-agent-sdk@latest` (`--no-save`) every Monday (plus `workflow_dispatch`) and runs typecheck and unit tests, so upstream SDK drift surfaces as a clearly-labeled canary failure instead of a surprise during the next upgrade.
- **3.x README SDK-boundary section** - Documented the then-unmapped `Options` fields (`agent`, `onElicitation`), the provider-managed fields, and why the SDK's alpha `/browser`, `/bridge`, and `/assistant` entry points were not re-exported. In the 4.x line, `agent` and `onElicitation` are first-class settings; only provider-managed fields and alternate SDK entry points remain boundaries.
- **Early validation for more SDK/CLI runtime constraints** - Combinations the SDK or CLI rejects at query/spawn time are now caught up front: `sandbox` with a `settings` file path (inline `Settings` objects remain fine), `sessionId` values that are not valid UUIDs, `sessionId` combined with `continue`/`resume` without `forkSession: true`, `fallbackModel` equal to the main model (rejected in the model class before the SDK is invoked), and `plugins[].type` values other than `'local'` (the only type the SDK supports).

### Changed

- **Upgraded `@anthropic-ai/claude-agent-sdk` to `^0.3.170`** (from `^0.2.63`). Notable upstream changes handled by this provider:
  - **New peer dependencies** - The Agent SDK now requires `@anthropic-ai/sdk` (`>=0.93.0`) and `@modelcontextprotocol/sdk` (`^1.29.0`) as peer dependencies (auto-installed by npm 7+).
  - **Per-platform native binaries** - The Agent SDK now ships the Claude Code runtime as per-platform native binaries via `optionalDependencies` instead of a single bundled `cli.js`. Keep `optionalDependencies` enabled in Docker/CI installs.
  - **`settingSources` isolation preserved** - SDK 0.3.x changed the SDK default so that omitting `settingSources` loads ALL filesystem settings. The provider now explicitly passes `settingSources: []` when unset to preserve its documented isolation behavior. Set `settingSources` (or `sdkOptions.settingSources`) to opt in.
  - **Subprocess env semantics** - SDK 0.3.x treats `Options.env` as a full replacement for the subprocess environment (no longer merged with `process.env`). The provider now always constructs the subprocess environment from an expanded sanitizing allowlist: the platform basics (with `COMSPEC` newly added to the Windows set) plus prefix-matched `ANTHROPIC_*`, `CLAUDE_*`, `AWS_*`, `GOOGLE_*` variables, proxy/TLS variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, lowercase variants, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`), and `GCLOUD_PROJECT`/`CLOUD_ML_REGION`. User-provided `env`/`sdkOptions.env` values still win, and explicit `undefined` removes a variable.
  - **Workarounds re-validated** - The mid-stream JSON truncation shim and the input-stream-held-open workaround (anthropics/claude-code#4775) were re-validated against SDK 0.3.170 on 2026-06-09 and remain in place as defensive measures.
- **`effort` now uses the SDK's exported `EffortLevel` type** - Replaces the hand-rolled union and adds the new `'xhigh'` level.
- **`systemPrompt` widened to the SDK's full shape** - Now also accepts `string[]` (include the re-exported `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` marker as a standalone element to split the static, cross-session-cacheable prefix from the dynamic suffix) and `excludeDynamicSections` on the `claude_code` preset form. The legacy `customSystemPrompt`/`appendSystemPrompt` mapping is unchanged.
- **`agents` now uses the SDK's `AgentDefinition` type directly** - Replaces the inline re-declaration, picking up `effort`, `permissionMode`, `background`, `memory`, `initialPrompt`, `skills`, `maxTurns`, and full model ID strings (validation now accepts any string `model`, not just `'sonnet' | 'opus' | 'haiku' | 'inherit'`; values that look like neither a known alias nor a full model ID still produce a validation warning to catch typos early).
- **`fallbackModel` docs** - Now documented as accepting a comma-separated list of fallback models tried in order.
- **`hooks`/`canUseTool` upstream caveats documented** - TSDoc and README now document two verified CLI 2.1.172 behaviors: a `PreToolUse` hook returning `permissionDecision: 'defer'` combined with `canUseTool` fails the tool call before `canUseTool` is consulted, and the `PermissionDenied` hook only fires for auto-mode classifier denials (`canUseTool` denies surface via `providerMetadata['claude-code'].permissionDenials` instead).
- **Tool-call history round-trip** - Assistant tool calls in replayed conversation history are now serialized faithfully, one line per call (`[Tool call: Read({"file_path":"/x"})]`, inputs truncated at 1000 characters with a `...[truncated]` suffix), pairing with the existing `Tool Result (name): ...` lines. Previously all tool calls collapsed to a literal `[Tool calls made]` placeholder, losing tool context on multi-turn replay.

### Fixed

- **JSON Schema `format` keywords no longer silently kill structured output** - Schemas containing `format` (`date-time`, `email`, `uri`, `uuid`, ... — produced by Zod's `.datetime()`, `.email()`, `.url()`, `.uuid()`) made the Claude Code CLI return a successful result WITHOUT `structured_output` (verified on SDK 0.2.63 and 0.3.170 — upstream CLI limitation), surfacing downstream as an opaque `AI_NoObjectGeneratedError`. The provider now deep-walks the `outputFormat` schema (`properties`, `items`/`prefixItems`, `anyOf`/`oneOf`/`allOf`, `not`, `$defs`/`definitions`, `additionalProperties`, `patternProperties`, ...) and strips every `format` keyword, folding the hint into the field's `description` (e.g. `(expected format: email)`); stripped paths are debug-logged. This is safe end-to-end because `generateObject`/`streamObject` validate against the original Zod schema client-side. `pattern` is deliberately untouched (the CLI genuinely enforces simple regex patterns; lookaheads/backreferences remain a documented limitation). `examples/zod4-compatibility-test.ts` uses the real format validators again.
- **Missing `structured_output` now fails loudly (with graceful recovery)** - When structured output was requested but the CLI result carries no `structured_output` (and none was streamed), both `doGenerate` and `doStream` first try to parse the prose response as JSON (the final assistant turn's trimmed text, then fenced ` ``` ` blocks last-to-first, then — in `doGenerate` — all turns' prose joined) and use it as the object text with a warning; only JSON objects/arrays count as recovered (scalar prose like `null` or `42` does not). If recovery fails, a descriptive non-retryable `APICallError` pointing at the README structured-output limitations is thrown instead of letting prose flow into an opaque `AI_NoObjectGeneratedError`. The existing `error_max_structured_output_retries` and truncation behaviors are preserved.
- **`thinking.display` accepted** - SDK 0.3.x added an optional `display?: 'summarized' | 'omitted'` field to `ThinkingAdaptive` and `ThinkingEnabled`; the strict Zod thinking schema now accepts it instead of rejecting a config the package's own re-exported types allow.
- **`sessionId` no longer forwarded on auto-resumed turns** - A model instance configured with a custom `sessionId` used to send the CLI-forbidden `--resume` + `--session-id` combination on the second turn of a multi-turn conversation (the provider auto-resumes via the captured session ID). `sessionId` is now only forwarded while no resume target exists, or when `forkSession: true` is set (it then names the fork's ID).
- **doStream supersedes retraction no longer requires replacement text** - Superseded segments are now evicted from the text accumulators on arrival of the superseding assistant message (matching `doGenerate`), even when the canonical replacement carries no text blocks (e.g. tool_use-only), so retracted text can no longer resurface through the JSON-mode or truncation fallback paths.
- **`'fable'` recognized as a known model alias** - The model-ID and `agents[].model` typo warnings no longer flag `'fable'`, which the SDK documents as a valid alias.

### Planned for next major (5.0.0)

(4.0.0 shipped with these settings still deprecated rather than removed; this cleanup remains pending for the next major.)

Deferred breaking cleanups, collected here for visibility:

- Remove the deprecated `customSystemPrompt` and `appendSystemPrompt` settings (superseded by the `systemPrompt` union).
- Remove the deprecated `maxThinkingTokens` setting (superseded by `thinking`).
- Possibly remove `executable`/`executableArgs` if the SDK's per-platform native binaries make them effective no-ops for the bundled runtime.

## [3.4.4] - 2026-03-10

### Fixed

- **Interrupted text blocks** - Prevent duplicate `text-end` events when a text block is closed early by a tool-use block, reasoning block, or assistant tool message before its later `content_block_stop` arrives.

## [3.4.3] - 2026-03-02

### Added

- **`thinking` setting** - First-class `ThinkingConfig` support (`adaptive`, `enabled` with optional `budgetTokens`, `disabled`). Takes precedence over the deprecated `maxThinkingTokens`.
- **`effort` setting** - Control how much effort Claude puts into its response (`low`, `medium`, `high`, `max`).
- **`promptSuggestions` setting** - Enable prompt suggestions from the agent after each turn.
- **Reasoning content parts** - `doGenerate` now extracts thinking blocks as AI SDK `reasoning` content parts, and exposes `thinkingTraces` in `providerMetadata` for convenience access.
- **Re-exported types** - `ThinkingConfig`, `ThinkingAdaptive`, `ThinkingEnabled`, `ThinkingDisabled` are now exported from the package entry point.
- **Thinking traces example** - Added `examples/thinking-traces.ts` demonstrating reasoning access in both streaming and non-streaming modes.

### Changed

- **Bumped `@anthropic-ai/claude-agent-sdk`** to `^0.2.63`.
- **DRY content-block extraction** - Shared `isContentBlock` guard and `filterContentBlocks` utility replace duplicated filter logic in `extractToolUses`, `extractToolResults`, and `extractToolErrors`.

### Fixed

- **Empty-string content blocks** - Fixed truthy bug where empty-string `text` or `thinking` content was silently dropped.
- **Strict thinking schema validation** - Thinking union variants now use `.strict()` to reject invalid extra keys (e.g. `{ type: 'adaptive', budgetTokens: 1000 }`).

## [3.4.2] - 2026-02-17

### Fixed

- **MCP server connection warnings** - When MCP servers report `failed` or `needs-auth` status during session init, a structured warning is now emitted via `logger.warn` (e.g. `[claude-code] MCP servers not connected: filesystem:failed (connection refused), exa:needs-auth`). Applies to both `doGenerate` and `doStream` paths.

## [3.4.1] - 2026-02-18

### Added

- **External MCP examples** - Added `examples/mcp-filesystem.ts` (official `@modelcontextprotocol/server-filesystem` over stdio) and `examples/mcp-exa.ts` (Exa hosted MCP over HTTP with optional API key support).
- **Example run scripts** - Added `example:mcp:filesystem` and `example:mcp:exa` npm scripts for quick validation of external MCP integration.

### Changed

- **Examples documentation** - Expanded `examples/README.md` with both new MCP examples and updated section numbering for consistency.

## [3.4.0] - 2026-02-05

### Added

- **Claude Agent SDK v0.2.33+ compatibility** - Bumped minimum dependency to `@anthropic-ai/claude-agent-sdk@^0.2.33`.
- **`sessionId` setting** - Pass a custom session ID to the SDK for deterministic session tracking.
- **`debug` / `debugFile` settings** - Enable programmatic debug logging and file output from the SDK (v0.2.30+).
- **`stop_reason` finish reason mapping** - When the SDK provides a `stop_reason` field (v0.2.31+), it is used for more precise AI SDK finish reason mapping (`end_turn`, `max_tokens`, `stop_sequence`, `tool_use`).
- **`ToolAnnotations` support** - `createCustomMcpServer` now accepts optional `annotations` per tool for MCP tool hints (`readOnlyHint`, `destructiveHint`, `openWorldHint`, `idempotentHint`).
- **Re-exported types** - `ToolAnnotations`, `MinimalCallToolResult`, `TeammateIdleHookInput`, and `TaskCompletedHookInput` are now exported from the package entry point.

### Fixed

- **`generateObject` examples** - Replaced `.email()`, `.url()`, `.uuid()`, and complex regex with `.describe()` hints to avoid CLI silent fallback to prose. Consolidated 4 example files into 2.

## [3.3.6] - 2026-02-02

### Fixed

- **Tool input race** - Preserve tool input when a content block stop arrives after the assistant tool_use message, ensuring the final tool-call emits the correct payload.

## [3.3.5] - 2026-01-31

### Fixed

- **Stream text lifecycle** - Prevents duplicate text-end events when a user message arrives mid text content block.

## [3.3.4] - 2026-01-28

### Added

- **Mid-session message injection** - Added `onStreamStart` and `MessageInjector` to enable injecting messages during active sessions, plus an example and tests covering delivery tracking and recovery.

### Changed

- **Updated Claude Agent SDK to ^0.2.23** - Bumped `@anthropic-ai/claude-agent-sdk` from `^0.2.9` to `^0.2.23` to pick up the latest bug fixes and improvements

## [3.3.3] - 2026-01-23

### Added

- **Model usage metadata** - Expose Claude Agent SDK per-model usage metrics (including context window and max output tokens) via `providerMetadata['claude-code'].modelUsage`

## [3.3.2] - 2026-01-18

### Added

- **Mid-stream query access** - Added `onQueryCreated` to expose the SDK `Query` for advanced controls like `streamInput()`, plus a new mid-stream injection example
- **Query type re-export** - Re-exported `Query` from the SDK for type-safe usage
- **Test coverage** - Added tests to validate `onQueryCreated` in both generate and stream paths

## [3.3.1] - 2026-01-15

### Added

- **Structured output repro example** - Added `examples/structured-output-repro.ts` to demonstrate CLI fallbacks for certain JSON Schema features (format constraints, complex regex)
- **Documentation updates** - Clarified structured output limitations and recommended client-side validation in README and examples

### Changed

- **Updated Claude Agent SDK to ^0.2.9** - Keeps provider aligned with latest CLI/SDK behavior

## [3.3.0] - 2026-01-15

### Added

- **MCP tool result normalization** - Handles MCP content format (`[{type: 'text', text: '...'}]`) in tool results, automatically extracting and parsing JSON content from text blocks while preserving non-text content blocks (images, resources, audio) unchanged
- **Tool result stream truncation** - Adds `maxToolResultSize` (default 10k) to cap tool results sent to the client stream and truncates oversized `rawResult` metadata to avoid stream bloat
- **Subagent hierarchy tracking** - Tool stream events now include `providerMetadata['claude-code'].parentToolCallId` to expose Task/subagent parent-child relationships; Task tools always emit null, and parallel Task parents remain null when ambiguous
- **Content block streaming** - Supports streaming `content_block_*` events for tool input, text, and reasoning. Tool inputs now stream via `input_json_delta` with tool-call emission at block completion, and extended thinking emits `reasoning-*` stream parts.

### Security

- **Environment variable isolation** - When custom environment variables are provided via `settings.env` or `sdkOptions.env`, only essential system variables are now inherited from the host environment. On POSIX: `PATH`, `HOME`, `SHELL`, `TERM`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TMPDIR`. On Windows: `PATH`, `APPDATA`, `LOCALAPPDATA`, `USERPROFILE`, `TEMP`, `TMP`, `SYSTEMROOT`, `HOMEDRIVE`, `HOMEPATH`, `PATHEXT`, `SYSTEMDRIVE`, `USERNAME`, `WINDIR`. The Claude-specific `CLAUDE_CONFIG_DIR` is also preserved. Previously, all of `process.env` was passed to the subprocess, potentially exposing sensitive credentials. Note: when no custom env is provided, the SDK still inherits the full `process.env` (default behavior). Users who provided custom env and relied on implicit passthrough of other variables will need to explicitly add them to `settings.env`.

### Fixed

- **Streaming finish now closes response** - Closes the stream controller immediately after emitting the `finish` event to prevent streams from hanging when the SDK has already completed the session.

## [3.2.1] - 2026-01-11

### Fixed

- **Streaming text parts now close before tool calls** - Ensures proper text-end events are emitted before tool-input-start, fixing streaming semantics when text and tools are interleaved

## [3.2.0] - 2026-01-07

### Breaking Changes

- **Zod 4 required** - Dropped Zod 3 support due to `@anthropic-ai/claude-agent-sdk@0.2.x` requiring Zod 4. If you need Zod 3 support, use `ai-sdk-provider-claude-code@3.1.x`.

### Added

- **Updated to Claude Agent SDK 0.2.1** - Aligns with Claude Code v2.1.x
- **New `persistSession` option** - When `false`, disables session persistence to disk. Useful for ephemeral or automated workflows where session history is not needed.
- **New `spawnClaudeCodeProcess` option** - Custom function to spawn the Claude Code process, enabling execution in VMs, containers, or remote environments.
- **New permission modes** - Added `'delegate'` and `'dontAsk'` to `permissionMode` validation.
- **Enhanced agent configuration** - Added support for `disallowedTools`, `mcpServers`, and `criticalSystemReminder_EXPERIMENTAL` in agent definitions.
- **Re-exported `SpawnedProcess` and `SpawnOptions` types** - For use with custom `spawnClaudeCodeProcess` implementations.

### Changed

- **Peer dependency updated** - `zod` peer dependency changed from `^3.24.1 || ^4.0.0` to `^4.0.0`.

## [3.1.0] - 2026-01-05

### Added

- **Agent SDK options passthrough (guarded)** - Added `sdkOptions` escape hatch for passing through Agent SDK `Options`, with blocked internal fields (`model`, `abortController`, `prompt`, `outputFormat`)
- **Expanded Agent SDK settings** - Exposed `betas`, `allowDangerouslySkipPermissions`, `enableFileCheckpointing`, `maxBudgetUsd`, `plugins`, `resumeSessionAt`, `sandbox`, and `tools` in `ClaudeCodeSettings`
- **sdkOptions tests** - Added coverage for env/stderr merge preservation and sdkOptions override behavior

### Changed

- **Session resume consistency** - `resume` now stays in sync between query options and streaming prompt session IDs

## [3.0.1] - 2025-12-27

### Added

- **Skills validation warning** - Validation now warns when `'Skill'` is in `allowedTools` but `settingSources` is not set, helping catch misconfiguration where skills would fail to load
- **Skills documentation** - Added Skills Support section to README with configuration examples
- **Skills example** - Added `examples/skills-management.ts` demonstrating correct skills configuration

## [3.0.0] - 2025-12-27

### Breaking Changes

This release upgrades to AI SDK v6 stable, introducing breaking changes to internal types. **User-facing API remains the same.**

#### LanguageModelV3FinishReason format change

The `finishReason` field now returns an object instead of a string:

```ts
// Before (beta)
finishReason: 'stop'

// After (stable)
finishReason: { unified: 'stop', raw: 'success' }
```

- Access the unified reason via `finishReason.unified`
- The original SDK subtype is preserved in `finishReason.raw`

#### LanguageModelV3Usage format change

The `usage` field now uses a nested structure with detailed token breakdown:

```ts
// Before (beta)
usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }

// After (stable)
usage: {
  inputTokens: { total: 10, noCache: 5, cacheRead: 3, cacheWrite: 2 },
  outputTokens: { total: 5, text: undefined, reasoning: undefined },
  raw: { /* original SDK usage object */ }
}
```

- `inputTokens.total` replaces `inputTokens`
- `outputTokens.total` replaces `outputTokens`
- `totalTokens` is removed (calculate as `inputTokens.total + outputTokens.total` if needed)
- Cache token details are now exposed in `inputTokens.cacheRead` and `inputTokens.cacheWrite`
- Original SDK usage is available via `usage.raw` (previously in `providerMetadata.rawUsage`)

### Changed

- **Upgraded to AI SDK v6 stable** (`ai@^6.0.3`, `@ai-sdk/provider@^3.0.0`, `@ai-sdk/provider-utils@^4.0.1`)
- Unknown finish reason subtypes now map to `{ unified: 'other', raw: subtype }` instead of defaulting to `'stop'`
- Truncation finish reason now includes `raw: 'truncation'` for better diagnostics
- Removed `rawUsage` from `providerMetadata` (now available in `usage.raw`)

### Added

- `convertClaudeCodeUsage()` helper function for consistent usage format conversion
- `createEmptyUsage()` helper for zero-initialized usage objects

## [2.2.4] - 2025-12-04

### Changed

- **Updated Claude Agent SDK to ^0.1.59** - Fixes Apple notarization failures for macOS Electron apps
  - The SDK removed the bundled JetBrains plugin which contained unsigned macOS native binaries (`jansi-2.4.1.jar`)
  - This eliminates notarization errors for macOS apps that include the SDK as a dependency
  - See [claude-agent-sdk-typescript#91](https://github.com/anthropics/claude-agent-sdk-typescript/issues/91) for details

## [2.2.3] - 2025-11-26

### Fixed

- **True object streaming** - `streamObject()` now streams partial objects incrementally instead of returning the complete object at the end
  - Added handling for `input_json_delta` events from the SDK's internal `StructuredOutput` tool
  - The AI SDK's `parsePartialJson()` now receives incremental JSON updates to build partial objects
  - **Before**: 1 partial object delivered only at completion
  - **After**: ~100+ partial objects streamed as JSON is generated, enabling real-time UI updates

## [2.2.2] - 2025-11-26

### Fixed

- **True text streaming** - `streamText()` now streams text token-by-token instead of returning all text in a single chunk
  - Enabled SDK's `includePartialMessages` option by default in `doStream()`
  - Added handling for `stream_event` messages to extract `text_delta` events
  - Implemented deduplication to avoid duplicate text when assistant messages arrive with cumulative content
  - **Before**: 1 chunk, ~23 second wait before any text appeared
  - **After**: ~192 chunks, ~3.5 seconds to first chunk, ~12 chars average per chunk

### Changed

- Improved type safety by using SDK's `SDKPartialAssistantMessage` type instead of inline type assertions

## [2.2.0] - 2025-11-22

### Added

- **Native structured outputs** - `generateObject()` and `streamObject()` now use SDK's `outputFormat` option with guaranteed schema compliance via constrained decoding
- `supportsStructuredOutputs = true` - Provider now advertises native structured outputs support to AI SDK
- Proper error handling for `error_max_structured_output_retries` SDK response
- Export `OutputFormat` type from the SDK

### Changed

- **Upgraded Claude Agent SDK to ^0.1.50** - Now uses SDK's native structured outputs feature
- Simplified internal JSON handling - removed prompt-based JSON instructions in favor of SDK's `outputFormat`
- Removed internal `extractJson` utility and `jsonc-parser` dependency (internal implementation detail, not part of public API)
- **Breaking behavior change**: Schema-less `responseFormat: { type: 'json' }` is now treated as unsupported (matching Anthropic's official provider behavior). An `unsupported-setting` warning is emitted and the call is treated as plain text. Use a schema with `generateObject()`/`streamObject()` for guaranteed JSON output.

## [2.1.0] - 2025-10-20

### Added

- **Comprehensive debug logging and verbose mode** - Enhanced logging capabilities for better debugging and troubleshooting
  - Added `debug` and `info` log levels to complement existing `warn` and `error` levels
  - New `verbose` setting to control debug/info logging visibility
  - Detailed execution tracing including request/response flow, tool calls, stream events, and token usage
  - `createVerboseLogger()` utility that filters debug/info logs based on verbose mode
  - When `verbose: false` (default), only `warn` and `error` messages are logged
  - When `verbose: true`, all log levels including `debug` and `info` are logged
  - Comprehensive test coverage for all logging scenarios and custom logger implementations

### Potentially Breaking Changes

**Who is affected:** Only users with custom `Logger` implementations (estimated <5% of users).

**What changed:** The `Logger` interface now requires 4 methods instead of 2:

- `debug(message: string): void` - NEW - for detailed execution tracing (verbose mode only)
- `info(message: string): void` - NEW - for general flow information (verbose mode only)
- `warn(message: string): void` - existing
- `error(message: string): void` - existing

**Migration for custom logger users:**

```typescript
// Before (v2.0.x) ❌
const logger = {
  warn: (msg) => myLogger.warn(msg),
  error: (msg) => myLogger.error(msg),
};

// After (v2.1.0+) ✅
const logger = {
  debug: (msg) => myLogger.debug(msg), // Add this
  info: (msg) => myLogger.info(msg), // Add this
  warn: (msg) => myLogger.warn(msg),
  error: (msg) => myLogger.error(msg),
};
```

**Most users are unaffected:**

- Users without a custom logger (using default `console`) - no changes needed
- Users with `logger: false` - no changes needed
- The default logger automatically handles all log levels

### Fixed

- Corrected debug log message that was logging string length instead of message count
  - Was: `messagesPrompt.length` (string character count)
  - Now: `options.prompt.length` (actual message count)
  - Also added `hasImageParts` flag to the log for better visibility

### Changed

- **Default logger now includes level tags** - All log messages are prefixed with `[DEBUG]`, `[INFO]`, `[WARN]`, or `[ERROR]` for clarity
- Updated documentation with comprehensive logging and verbose mode examples
- Added integration tests for logger functionality in real provider usage scenarios
- Improved JSDoc comments for logger interface and functions

## [2.0.5] - 2025-10-19

### Fixed

- **Critical**: Fixed truncation detection false negatives in `isClaudeCodeTruncationError`
  - Removed incorrect position proximity check that compared JSON parser position (full payload) against assistant text length
  - Position comparison was comparing apples to oranges: parser position measures full JSON payload (~200+ chars) vs extracted text (~11 chars), causing `Math.abs(position - bufferedText.length) <= 16` to almost always fail
  - This bug prevented the graceful truncation recovery path from ever running, causing all truncations to throw errors instead of returning buffered text
  - Now relies solely on truncation indicator patterns and minimum content length (512 chars) for accurate detection
  - Simplified logic removes unnecessary `hasUnclosedJsonStructure` helper and `POSITION_PATTERN` regex
  - Added comprehensive documentation explaining why position checks are not feasible with current SDK layer
  - Enhanced cross-runtime compatibility by checking error name for cross-realm SyntaxError instances
  - Added additional truncation indicator patterns: "unexpected eof", "end of file", "unterminated string constant"

### Changed

- Improved documentation in `isClaudeCodeTruncationError` function explaining truncation detection strategy
- Lowered minimum truncation length threshold from 1024 to 512 characters for better recovery on shorter responses
- Updated warning message to reference "SDK" instead of "CLI" for consistency with v2.x terminology
- Clarified that content length is measured in UTF-16 code units, not byte length

## [2.0.4] - 2025-10-19

### Added

- Full support for Zod 4.x while maintaining backward compatibility with Zod 3.x
- New comprehensive Zod 4 compatibility test suite (`examples/zod4-compatibility-test.ts`)
- Added `example:zod4` npm script to run Zod 4 compatibility tests

### Changed

- Updated function schema validation to use version-agnostic `refine()` approach for maximum compatibility
- Upgraded development dependency from Zod 3.25.76 to Zod 4.1.12
- Updated README.md with Zod compatibility documentation

### Fixed

- Fixed Zod 4 compatibility issue in `claudeCodeSettingsSchema` validation
- Fixed overly restrictive password regex in `generate-object-constraints.ts` example
- Package now works seamlessly with both Zod 3.x and Zod 4.x installations
- Tool calls for built-in tools (Bash, Read, Write, etc.) no longer marked as invalid (#63)
  - Added `dynamic: true` flag to all tool stream parts (tool-input-start, tool-call, tool-result, tool-error)
  - AI SDK now correctly treats Claude Code's built-in tools as dynamic provider-executed tools
  - Eliminates `NoSuchToolError` and `invalid: true` flags without requiring user action
  - Transparent fix - no code changes required from users

## [2.0.3] - 2025-10-16

### Added

- Support for Claude 4.5 Haiku model (`haiku`) - Available in Claude Code v2.0.17+ (#59)

### Fixed

- Improved truncation detection to avoid false positives on malformed JSON (#60)
  - Added multi-layered validation: position-based, structure validation, minimum size guard, and truncation indicators
  - Prevents genuine JSON syntax errors from being incorrectly treated as CLI truncation events
- Updated `MinimalCallToolResult` type to match MCP SDK specification (#60)
  - Added missing `resource_link` content type
  - Split resource type into text/blob variants with proper discriminated unions
  - Resolves TypeScript compilation errors in downstream projects using MCP SDK v1.13+

### Changed

- Updated `@anthropic-ai/claude-agent-sdk` from `^0.1.0` to `^0.1.20`
- Updated all example files to use `haiku` model for faster execution
- Updated Quick Start examples in README.md to use `haiku` model
- Updated model version references to Sonnet 4.5 and Opus 4.1 in documentation

## [2.0.2] - 2025-10-02

### Changed

- Updated README.md npm tag documentation from `v1` to `v1-claude-code-sdk` (#56)
- Added explicit installation examples for all versions (v2.x, v1.x, v0.x)

## [2.0.0] - 2025-10-02

### BREAKING CHANGES

#### Migrate to Claude Agent SDK

This release migrates from `@anthropic-ai/claude-code` to `@anthropic-ai/claude-agent-sdk`.

- System prompt is no longer applied by default.
  - Migration: set `systemPrompt: { type: 'preset', preset: 'claude_code' }` to restore the previous default.
- Filesystem settings (CLAUDE.md, settings.json) are not loaded by default.
  - Migration: set `settingSources: ['user','project','local']` to restore the previous default.
- All imports referring to the SDK should now use `@anthropic-ai/claude-agent-sdk`.

#### Legacy fields deprecated

- `customSystemPrompt` and `appendSystemPrompt` are deprecated in favor of `systemPrompt`.
  - For append-only behavior, use `{ type: 'preset', preset: 'claude_code', append: '<text>' }`.
  - In 2.x, these fields are mapped internally to `systemPrompt` for compatibility and may log a deprecation warning; they will be removed in 3.0.

### Changed

- Switched SDK dependency to `@anthropic-ai/claude-agent-sdk` and updated re-exports accordingly.
- Added support for Agent SDK `systemPrompt` (string or preset with optional `append`) and `settingSources`.
- Updated documentation and examples to reflect new defaults and migration steps.
- Streaming warning text updated to mention “Claude Agent SDK features …”.

### Notes

- Provider ID and `providerMetadata` keys remain `claude-code` for compatibility. This may change in a future major release.

## [1.1.3] - 2025-09-03

### Fixed

- Fixed `canUseTool` hanging issue when using streaming input by holding input stream open until Claude returns results (#43)

## [1.1.2] - 2025-08-28

### Added

- Provider-level streaming input support to enable `canUseTool` via the SDK's stream-json mode (`streamingInput: 'auto' | 'always' | 'off'`).
- Pass-through support for hooks and `canUseTool` to the Claude Code SDK (with guard against `permissionPromptToolName`).
- Re-exports for SDK MCP tool utilities: `createSdkMcpServer`, `tool`, and related hook/permission types.
- Helper `createCustomMcpServer` to simplify in-process MCP tool registration.
- Examples: hooks-callbacks and sdk-tools-callbacks.
- Documentation: new sections on Custom SDK Tools (callbacks) and Hooks/Runtime Permissions; clarified `canUseTool` streaming requirement and usage.

### Changed

- Updated README and GUIDE to reflect that `canUseTool` is supported when streaming input is enabled (no longer "blocked").

## [1.1.1] - 2025-08-25

### Fixed

- Added missing HTTP transport validation for MCP server configuration (#38)

## [1.1.0] - 2025-08-18

### Added

- Support for both Zod v3 and v4 (peer dependency now accepts `^3.0.0 || ^4.0.0`)
- Compatibility layer for Zod API differences between versions

### Fixed

- Function schema validation now works with both Zod v3 and v4
- Error handling supports both `error.errors` (v3) and `error.issues` (v4) formats
- Updated `z.record()` calls to specify both key and value types for v4 compatibility
- Improved URL validation hints in generate-object-constraints example
- Removed non-existent test-session.ts from run-all-examples.sh script

## [1.0.1] - 2025-08-15

### Changed

- Updated to stable AI SDK v5 (from v5-beta)
- Updated dependencies to stable versions:
  - `@ai-sdk/provider`: 2.0.0
  - `@ai-sdk/provider-utils`: 3.0.3
  - `@anthropic-ai/claude-code`: 1.0.81
  - `ai` (devDependency): 5.0.14
- Changed to fixed versioning for dependencies for better stability
- Removed beta references from documentation and package.json
- Updated package description to reflect stable v5 support

## [1.0.0-beta.1] - 2025-07-24

### Changed

- **BREAKING**: Complete rewrite for Vercel AI SDK v5-beta compatibility
- **BREAKING**: Now implements `LanguageModelV2` interface instead of `LanguageModelV1`
- **BREAKING**: Requires AI SDK v5-beta (`ai@^4.0.0` or later)
- **BREAKING**: New streaming API pattern - `streamText` returns result object with `textStream` async iterator
- **BREAKING**: Token usage properties renamed: `promptTokens` → `inputTokens`, `completionTokens` → `outputTokens`
- **BREAKING**: Message types changed to `ModelMessage` instead of `UIMessage`/`CoreMessage`
- **BREAKING**: No backwards compatibility with v0.x - use v0.x for AI SDK v4
- Updated all examples to use v5-beta patterns
- Added `stream-start` event emission in streaming responses
- Added proper `text-start` and `text-end` events for text parts
- Badge status changed from "alpha" to "beta"

### Added

- Version compatibility table in README
- Migration guide in `docs/ai-sdk-v5/` directory
- Support for v5's content-first message format
- Better TypeScript type safety with v5 types
- Schema passing for object generation via `responseFormat.schema`

### Fixed

- Stream response now includes all required v5 events
- Proper handling of message content as arrays of parts
- TypeScript strict mode compliance
- Object generation now properly uses schema information from responseFormat
- Fixed `result.text` hanging issue by implementing proper text-start/end events
- tool-management.ts example updated to use streaming pattern

### Note

Version 0.x releases continue on the [`ai-sdk-v4`](https://github.com/ben-vargas/ai-sdk-provider-claude-code/tree/ai-sdk-v4) branch for AI SDK v4 compatibility.

## [0.2.2] - 2025-06-20

### Changed

- Updated terminology from "Claude Code CLI" to "Claude Code SDK" throughout codebase
- Updated all documentation, comments, error messages, and examples to reflect SDK usage
- Clarified that the provider uses the SDK component from @anthropic-ai/claude-code

## [0.2.0] - 2025-06-19

### Added

- Configurable logger support with options to disable or customize warning/error output
- Integration tests for logger functionality
- Extended thinking support for Claude Opus 4 with examples

### Changed

- Improved JSON extraction algorithm for better performance and reliability
- JSON extraction now handles truncated JSON and missing closing braces
- Consolidated test structure - moved integration tests to `src/` directory
- Updated documentation to reflect accurate project structure
- Enhanced error messages for better debugging

### Fixed

- Resolved all ESLint errors and removed unused imports
- Fixed edge runtime compatibility issues with conditional fs imports
- Fixed error handling to properly use AI SDK error types
- Fixed validation to skip directory checks in non-Node environments

### Performance

- Optimized JSON extraction with early termination for invalid JSON
- Reduced JSON parsing overhead for large responses
- Improved streaming performance for object generation

## [0.1.0] - 2025-06-15

### Added

- Full ProviderV1 interface compliance with required methods (`textEmbeddingModel`, `chat`)
- `supportsImageUrls = false` flag to explicitly declare image limitations
- `supportsStructuredOutputs = false` for transparency about JSON-only support
- Response/request metadata with generateId() from provider-utils
- `response-metadata` stream part emitted when session is initialized
- Stream error handling - errors now emitted as stream parts
- Enhanced error handling using AI SDK error utilities
- Export of `ClaudeCodeLanguageModel` class for advanced use cases
- Verbose mode support in settings (for future CLI integration)
- Documentation of all unsupported AI SDK settings

### Changed

- Error handling now uses `createAPICallError` and `createAuthenticationError`
- Stream errors are emitted as error parts instead of thrown directly
- Updated README to document all limitations and unsupported settings

## [0.0.1] - 2025-06-15

### Changed

- **BREAKING**: Complete refactor to use official `@anthropic-ai/claude-code` SDK instead of spawn-based implementation (2025-06-14)
- **BREAKING**: Removed `timeoutMs` configuration in favor of standard AI SDK `AbortSignal` pattern
- Updated to meet all Vercel AI SDK community provider standards
- Implemented tsup build system for dual CJS/ESM distribution
- Enhanced object generation with JSON extraction for reliable structured output

### Added

- Dual format builds (CommonJS and ES Modules)
- Source maps for better debugging experience
- Separate vitest configurations for edge and node environments
- Provider metadata including sessionId, costUsd, durationMs, and rawUsage
- JSON extraction logic for reliable object generation
- Support for all Claude Code SDK options (MCP servers, tool management, etc.)
- Standard AI SDK error classes for better ecosystem compatibility
- Prevent misuse of provider factory with new keyword (2025-06-11)
- Validate maxConcurrentProcesses to prevent deadlock (2025-06-11)
- Abort-aware queue for efficient request cancellation (2025-06-10)

### Fixed

- Object generation now works reliably through prompt engineering and JSON extraction
- Session management properly uses message history pattern
- All examples updated to use SDK patterns correctly
- System message serialization in language model (2025-06-10)
- Tool permission behavior for empty arrays (2025-06-10)

### Removed

- Direct CLI spawn implementation
- `timeoutMs` configuration (use AbortSignal instead)
- References to old implementation patterns in examples
- Custom `ClaudeCodeError` class in favor of standard SDK errors

## [0.0.0] - 2025-06-08

### Initial Release

- Initial implementation of AI SDK provider for Claude Code SDK
- Support for Claude 4 Opus and Sonnet models
- Text generation (streaming and non-streaming)
- Basic object generation support
- Multi-turn conversations
- Error handling with custom ClaudeCodeError class
- TypeScript support
- Provider metadata including usage tracking
- Configurable timeout support
- Process pooling for concurrent requests

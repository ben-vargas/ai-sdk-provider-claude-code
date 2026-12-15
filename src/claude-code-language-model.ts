import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4ToolCall,
  LanguageModelV4ToolResult,
  LanguageModelV4Usage,
  SharedV4Warning,
  JSONValue,
  JSONObject,
} from '@ai-sdk/provider';
import { NoSuchModelError, APICallError, LoadAPIKeyError } from '@ai-sdk/provider';
import {
  generateId,
  isCustomReasoning,
  mapReasoningToProviderEffort,
} from '@ai-sdk/provider-utils';
import type {
  ClaudeCodeHookEvent,
  ClaudeCodeMcpStatusEvent,
  ClaudeCodeSettings,
  ClaudeCodeTaskEvent,
  Logger,
  MessageInjector,
} from './types.js';
import { convertToClaudeCodeMessages } from './convert-to-claude-code-messages.js';
import { sliceUnitsWellFormed } from './truncate-at-codepoint.js';
import {
  createAPICallError,
  createAuthenticationError,
  createTimeoutError,
  STDERR_TAIL_MARKER,
  stderrTail,
} from './errors.js';
import { mapClaudeCodeFinishReason } from './map-claude-code-finish-reason.js';
import { validateModelId, validatePrompt, validateSessionId, isBlankResume } from './validation.js';
import { sanitizeJsonSchemaForOutputFormat } from './sanitize-json-schema.js';
import { getLogger, createVerboseLogger } from './logger.js';
import { createClaudeCodeQueryController } from './query-controller.js';

import { AbortError as SdkAbortError, query, type Options } from '@anthropic-ai/claude-agent-sdk';
import type {
  Query,
  SDKMessage,
  SDKUserMessage,
  SDKPartialAssistantMessage,
} from '@anthropic-ai/claude-agent-sdk';

/**
 * Provider version reported to the Agent SDK via CLAUDE_AGENT_SDK_CLIENT_APP.
 * Keep in sync with package.json (kept as a constant to avoid a build step).
 */
const PROVIDER_VERSION = '4.6.1';
const DEFAULT_CLIENT_APP = `ai-sdk-provider-claude-code/${PROVIDER_VERSION}`;

const CLAUDE_CODE_TRUNCATION_WARNING =
  'Claude Code SDK output ended unexpectedly; returning truncated response from buffered text. Await upstream fix to avoid data loss.';

const MIN_TRUNCATION_LENGTH = 512;

function capStderr(raw: string): string {
  if (raw.length <= 4000) {
    return raw;
  }

  return Array.from(raw).slice(-4000).join('');
}

/**
 * Detects if an error represents a truncated SDK JSON stream.
 *
 * The Claude Code SDK can truncate JSON responses mid-stream, producing a SyntaxError.
 * This function distinguishes genuine truncation from normal JSON syntax errors by:
 * 1. Verifying the error is a SyntaxError with truncation-specific messages
 * 2. Ensuring we received meaningful content (>= MIN_TRUNCATION_LENGTH characters)
 * 3. Avoiding false positives from unrelated parse errors
 *
 * Note: We compare against `bufferedText` (assistant text content) rather than the raw
 * JSON buffer length, since the SDK layer doesn't expose buffer positions. The position
 * reported in SyntaxError messages measures the full JSON payload (metadata + content),
 * which is typically much larger than extracted text. Therefore, we cannot reliably use
 * position proximity checks and instead rely on message patterns and content length.
 *
 * @param error - The caught error (expected to be SyntaxError for truncation)
 * @param bufferedText - Accumulated assistant text content (measured in UTF-16 code units)
 * @returns true if error indicates SDK truncation; false otherwise
 */
// Re-validated against SDK 0.3.170 on 2026-06-09: kept as defensive detection.
function isClaudeCodeTruncationError(error: unknown, bufferedText: string): boolean {
  // Check for SyntaxError by instanceof or by name (for cross-realm errors)
  const isSyntaxError =
    error instanceof SyntaxError ||
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (typeof (error as any)?.name === 'string' &&
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (error as any).name.toLowerCase() === 'syntaxerror');

  if (!isSyntaxError) {
    return false;
  }

  if (!bufferedText) {
    return false;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rawMessage = typeof (error as any)?.message === 'string' ? (error as any).message : '';
  const message = rawMessage.toLowerCase();

  // Only match actual truncation patterns, not normal JSON parsing errors.
  // Real truncation: "Unexpected end of JSON input" or "Unterminated string in JSON..."
  // Normal errors: "Unexpected token X in JSON at position N" (should be surfaced as errors)
  const truncationIndicators = [
    'unexpected end of json input',
    'unexpected end of input',
    'unexpected end of string',
    'unexpected eof',
    'end of file',
    'unterminated string',
    'unterminated string constant',
  ];

  if (!truncationIndicators.some((indicator) => message.includes(indicator))) {
    return false;
  }

  // Require meaningful content before treating as truncation.
  // Short responses with "end of input" errors are likely genuine syntax errors.
  // Note: bufferedText.length measures UTF-16 code units, not byte length.
  if (bufferedText.length < MIN_TRUNCATION_LENGTH) {
    return false;
  }

  // If we have a truncation indicator AND meaningful content, treat as truncation.
  return true;
}

/**
 * Error message thrown when structured output was requested but the CLI
 * returned neither `structured_output` nor parseable JSON prose. The usual
 * cause is a schema construct the CLI's constrained decoder cannot enforce
 * (the CLI then silently falls back to prose instead of erroring).
 */
const MISSING_STRUCTURED_OUTPUT_ERROR_MESSAGE =
  'Structured output was requested (responseFormat with a JSON schema) but the Claude Code CLI returned no structured_output, and the prose response could not be parsed as JSON. ' +
  'This usually means the schema contains constructs the CLI cannot enforce (e.g. complex regex patterns with lookaheads/backreferences), causing it to silently fall back to prose. ' +
  "Simplify the generation schema and validate strictly client-side. See the 'Structured Outputs' section of the ai-sdk-provider-claude-code README for the list of known limitations.";

const INTERNAL_STRUCTURED_OUTPUT_TOOL_NAME = 'StructuredOutput';

function isInternalStructuredOutputTool(
  toolName: string,
  options: LanguageModelV4CallOptions
): boolean {
  return (
    options.responseFormat?.type === 'json' && toolName === INTERNAL_STRUCTURED_OUTPUT_TOOL_NAME
  );
}

function isNonTextToolUseContentBlockType(type: unknown): boolean {
  return type === 'server_tool_use' || type === 'mcp_tool_use';
}

/** Structural JSON equality: object key order is ignored, array order is not. */
function isSameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => isSameJsonValue(item, b[index]))
    );
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const keys = Object.keys(aRecord);
  return (
    keys.length === Object.keys(bRecord).length &&
    keys.every((key) => Object.hasOwn(bRecord, key) && isSameJsonValue(aRecord[key], bRecord[key]))
  );
}

/**
 * Attempts to recover a JSON object/array from prose text returned when the
 * CLI silently skipped structured output. Tries the trimmed text first, then
 * the contents of fenced code blocks (```json ... ``` or ``` ... ```),
 * last-to-first — when several blocks are present, the final one is most
 * likely the model's actual answer.
 *
 * Only candidates that parse to a JSON object or array count: this recovery
 * path only runs when `responseFormat.schema` is present (always an
 * object/array schema in practice), and accepting scalars (prose that trims
 * to `null`, `true`, or a bare number) would bypass the loud failure only to
 * fail downstream with the opaque AI_NoObjectGeneratedError this path exists
 * to eliminate.
 *
 * @param text - Accumulated assistant prose text
 * @returns The valid JSON text (as emitted by the model) or undefined
 */
function extractJsonObjectText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }

  const candidates: string[] = [trimmed];
  const fencedBlocks = Array.from(trimmed.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/gi))
    .map((match) => match[1]?.trim())
    .filter((block): block is string => block !== undefined && block.length > 0);
  candidates.push(...fencedBlocks.reverse());

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === 'object' && parsed !== null) {
        return candidate;
      }
      // Scalar JSON (null, booleans, numbers, bare strings) - not a valid
      // structured output; try the next candidate.
    } catch {
      // Try the next candidate
    }
  }

  return undefined;
}

/**
 * Extracts the structured error kind attached to errors thrown from result
 * handling. SDK 0.3.x delivers API failure kinds (SDKAssistantMessageError,
 * e.g. 'overloaded', 'model_not_found', 'oauth_org_not_allowed',
 * 'account_on_hold') as structured fields on assistant messages rather than
 * in thrown error text, so
 * classification must not rely on message substrings alone.
 */
function getStructuredErrorKind(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'errorKind' in error) {
    const kind = (error as { errorKind?: unknown }).errorKind;
    if (typeof kind === 'string') return kind;
  }
  return undefined;
}

function isAbortError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const e = err as { name?: unknown; code?: unknown };
    if (typeof e.name === 'string' && e.name === 'AbortError') return true;
    if (typeof e.code === 'string' && e.code.toUpperCase() === 'ABORT_ERR') return true;
  }
  return false;
}

/**
 * Whether `err` is the SDK's abort for a caller abort with a custom reason, so
 * the reason can be rethrown. The SDK's AbortError does not set
 * name = 'AbortError', so isAbortError misses it (#204). A reason-less abort()
 * leaves the platform's default AbortError as the reason; the SDK error is then
 * handled as before.
 */
function isSdkAbortWithCallerReason(err: unknown, signal: AbortSignal | undefined): boolean {
  return (
    signal?.aborted === true &&
    !isAbortError(signal.reason) &&
    typeof SdkAbortError === 'function' &&
    err instanceof SdkAbortError
  );
}

const DEFAULT_INHERITED_ENV_VARS =
  process.platform === 'win32'
    ? [
        'APPDATA',
        'COMSPEC',
        'HOMEDRIVE',
        'HOMEPATH',
        'LOCALAPPDATA',
        'PATH',
        'PATHEXT',
        'SYSTEMDRIVE',
        'SYSTEMROOT',
        'TEMP',
        'TMP',
        'USERNAME',
        'USERPROFILE',
        'WINDIR',
      ]
    : ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER', 'LANG', 'LC_ALL', 'TMPDIR'];

const CLAUDE_ENV_VARS = ['CLAUDE_CONFIG_DIR'];

// Proxy and TLS configuration needed for the subprocess to reach the API.
const NETWORK_ENV_VARS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

// Bedrock/Vertex configuration not covered by the AWS_/GOOGLE_ prefixes.
const CLOUD_ENV_VARS = ['GCLOUD_PROJECT', 'CLOUD_ML_REGION'];

// Prefix-matched inheritance for auth and cloud-provider configuration
// (e.g. ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, AWS_PROFILE, GOOGLE_APPLICATION_CREDENTIALS).
const INHERITED_ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_', 'AWS_', 'GOOGLE_'];

function getBaseProcessEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const allowedKeys = new Set([
    ...DEFAULT_INHERITED_ENV_VARS,
    ...CLAUDE_ENV_VARS,
    ...NETWORK_ENV_VARS,
    ...CLOUD_ENV_VARS,
  ]);

  const addIfSafe = (key: string): void => {
    const value = process.env[key];
    if (typeof value !== 'string') {
      return;
    }

    // Skip exported shell functions (Shellshock-style values).
    if (value.startsWith('()')) {
      return;
    }

    env[key] = value;
  };

  for (const key of allowedKeys) {
    addIfSafe(key);
  }

  for (const key of Object.keys(process.env)) {
    if (INHERITED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      addIfSafe(key);
    }
  }

  return env;
}

const STREAMING_FEATURE_WARNING =
  "Claude Agent SDK image input requires streaming input. Set `streamingInput: 'auto'` or `streamingInput: 'always'`; `streamingInput: 'off'` disables streaming image input.";

const SDK_OPTIONS_BLOCKLIST = new Set(['model', 'abortController', 'prompt', 'outputFormat']);

/**
 * Tool names the CLI uses to launch subagents. The CLI bundled with the
 * pinned SDK (2.1.170) names the tool 'Task' (verified via the init tool
 * list), while current Agent SDK docs name it 'Agent' with 'Task' as a
 * backwards-compatible alias — recognize both so parent-hierarchy tracking
 * survives the upstream rename.
 */
const SUBAGENT_TOOL_NAMES = new Set(['Task', 'Agent']);

function isSubagentToolName(name: string): boolean {
  return SUBAGENT_TOOL_NAMES.has(name);
}

/**
 * Resolve a tool's parentToolCallId. SDK 0.3 messages carry a REQUIRED
 * `parent_tool_use_id: string | null` (string = subagent parent, null =
 * top-level), so an explicit value — INCLUDING null — is authoritative and
 * wins over timing inference. The single-active-Task inference is only a
 * legacy fallback for older CLIs that omit the field (undefined). A `?? `
 * chain would wrongly treat an explicit null as "missing" and infer a parent,
 * nesting a top-level tool under an unrelated active Task.
 */
function resolveToolParentId(
  messageLevel: string | null | undefined,
  blockLevel: string | null | undefined,
  inferFallback: () => string | null
): string | null {
  if (messageLevel !== undefined) return messageLevel;
  if (typeof blockLevel === 'string') return blockLevel;
  return inferFallback();
}

/* ---------------------------------------------------------------------------
 * Refusal-fallback retraction policy (shared by doGenerate + doStream)
 *
 * SDK 0.3.x can RETRACT content the model already produced when a refusal
 * fallback swaps the answering model mid-turn. Two retraction signals feed the
 * SAME eviction routine, and the policy below is IDENTICAL in both loops:
 *
 *  (P1) Two signals compose idempotently:
 *         - an assistant message's `supersedes[]` (named on the replacement,
 *           applied on arrival), and
 *         - the end-of-turn `model_refusal_fallback` notice's
 *           `retracted_message_uuids` (the SDK's complete, resolution-time
 *           eviction record for the turn).
 *       Re-evicting an already-removed uuid is a no-op, so replaying both is safe.
 *  (P2) A retracted uuid evicts: text/reasoning segments tagged with it;
 *       tool-CALL segments tagged with it (and TRANSITIVELY their
 *       tool-result/tool-error); AND tool-result/tool-error frames tagged with
 *       THEIR OWN frame uuid even when the originating tool_use was not retracted.
 *  (P3) A retracted tool-call id becomes a TOMBSTONE so LATE tool_result/
 *       tool_error frames for that id are DROPPED (not re-synthesized into an
 *       orphan tool-call), preventing AI SDK asContent() 'Tool call not found.'
 *  (P4) Retracted Task/subagent tools are removed from activeTaskTools so
 *       fallback-parent inference is not polluted by a dangling parent.
 *  (P5) Retraction must NOT depend on the superseding message carrying text of
 *       its own.
 *
 * The MECHANISM differs and is intentionally NOT unified (see evictBuffered /
 * evictLive at the two call sites):
 *  - doGenerate buffers a uniform, ordered `contentSegments` array and can
 *    splice retracted entries out, restoring exact document order; its tool-id
 *    set is derived from tool-CALL own-uuid AND tool-result/error own-uuid
 *    membership (a result frame may be named directly).
 *  - doStream operates on already-emitted wire parts + live toolStates + index
 *    maps and can only DROP pending (not-yet-callEmitted) state; its tool-id set
 *    is derived from toolState.messageUuid (results are not buffered as segments).
 *
 * The shareable unit is the POLICY (which uuids retract which tool ids), not the
 * mechanism. {@link computeRetractedToolCallIds} expresses that policy over a
 * uniform `{ toolCallId, uuid }` descriptor stream so BOTH call sites derive the
 * tombstone set identically while applying removal in their own structure.
 * ------------------------------------------------------------------------- */

/** A retraction candidate: a tool id paired with the frame uuid that owns it. */
type RetractionToolDescriptor = { toolCallId: string; uuid: string | undefined };

/**
 * Policy (P2/P3): given the retracted uuid set and the tool descriptors a path
 * exposes, return the set of tool-call ids that must be tombstoned. A descriptor
 * retracts its tool id iff its own uuid is in the retracted set. doGenerate feeds
 * tool-call AND tool-result/error descriptors (so a directly-named result frame
 * tombstones its call); doStream feeds one descriptor per live toolState keyed on
 * messageUuid. Callers then perform structure-specific removal + activeTaskTools
 * cleanup (P4).
 */
function computeRetractedToolCallIds(
  retracted: Set<string>,
  descriptors: Iterable<RetractionToolDescriptor>
): Set<string> {
  const ids = new Set<string>();
  for (const { toolCallId, uuid } of descriptors) {
    if (uuid !== undefined && retracted.has(uuid)) {
      ids.add(toolCallId);
    }
  }
  return ids;
}

/**
 * Policy (P1/P5): the supersede-on-arrival trigger, shared by both loops. When a
 * superseding assistant message names prior messages in `supersedes[]`, debug-log
 * and replay them through the path's eviction routine. Returns whether a
 * supersede was applied (the stream path branches its text-emission on this).
 * Deliberately does NOT inspect the message's own text — retraction must not
 * depend on the replacement carrying text (P5).
 */
function applySupersede(
  message: { supersedes?: string[] },
  evict: (retracted: Set<string>) => void,
  logger: Logger,
  // The two loops historically guarded this branch differently for malformed
  // (out-of-contract) `supersedes` values, and that divergence is preserved
  // deliberately. doGenerate used a truthiness check
  // (`message.supersedes && message.supersedes.length > 0`); doStream used an
  // Array.isArray check. For well-formed `string[] | undefined` SDK values the
  // two modes are identical — they only diverge on non-array truthy inputs.
  guard: 'truthy' | 'array' = 'array'
): boolean {
  const supersedes = message.supersedes;
  const triggered =
    guard === 'truthy'
      ? Boolean(supersedes && supersedes.length > 0)
      : Array.isArray(supersedes) && supersedes.length > 0;
  if (!triggered || supersedes === undefined) {
    return false;
  }
  logger.debug(`[claude-code] Assistant message supersedes ${supersedes.length} prior message(s)`);
  evict(new Set<string>(supersedes));
  return true;
}

/**
 * Policy (P1): build the `onRetractedUuids` thunk handed to handleSystemMessage.
 * Both loops pass an identical `(uuids) => evict(new Set(uuids))`, replaying the
 * end-of-turn model_refusal_fallback notice's retracted_message_uuids through the
 * SAME eviction routine that supersedes uses. Defined once so the "compose the
 * two retraction signals" contract lives in one place.
 */
function buildRetractionEvictor(
  evict: (retracted: Set<string>) => void
): (uuids: string[]) => void {
  return (uuids) => evict(new Set(uuids));
}

/**
 * SDK 0.3.x system-message subtypes that are intentionally informational.
 * The provider debug-logs and ignores them: they carry host/UI telemetry
 * with no AI SDK stream-part equivalent.
 *
 * - 'notification'           REPL-style text notifications (key/priority/timeout)
 * - 'status'                 spinner status ('requesting'/'compacting' and compact_result/compact_error)
 * - 'session_state_changed'  idle/running/requires_action transitions
 * - 'commands_changed'       mid-session slash-command list refresh
 * - 'memory_recall'          surfaced memory files/synthesis
 * - 'plugin_install'         headless plugin installation progress
 * - 'informational'          generic host/UI text banners
 */
const INFORMATIONAL_SYSTEM_SUBTYPES = new Set<string>([
  'notification',
  'status',
  'session_state_changed',
  'commands_changed',
  'memory_recall',
  'plugin_install',
  'informational',
]);

/** Narrowed union of SDK system messages (init, api_retry, permission_denied, ...). */
type SDKSystemMessageVariant = Extract<SDKMessage, { type: 'system' }>;

/**
 * A tool denial recorded from a `permission_denied` system message or from
 * the result message's `permission_denials` list (the latter is the only
 * place PreToolUse-hook denials appear — they bypass canUseTool and emit no
 * `permission_denied` system event).
 */
type PermissionDenialRecord = {
  toolName: string;
  toolUseId?: string;
  reason?: string;
  agentId?: string;
  decisionReasonType?: string;
  raw?: JSONValue;
};

type ResultPermissionDenialRecord = {
  tool_name: string;
  tool_use_id: string;
  tool_input?: Record<string, unknown>;
  agent_id?: string;
  agentId?: string;
  decision_reason_type?: string;
  decisionReasonType?: string;
  decision_reason?: string;
  reason?: string;
  message?: string;
  [key: string]: unknown;
};

/** Mutable per-request counters surfaced in providerMetadata at finish. */
type RequestMetadataTracking = {
  apiRetries: number;
  permissionDenials: PermissionDenialRecord[];
  taskEvents: ClaudeCodeTaskEvent[];
  hookEvents: ClaudeCodeHookEvent[];
  mcpServers?: ClaudeCodeMcpStatusEvent['servers'];
  /**
   * SessionStore transcript-mirror append failures (`mirror_error`). Each is a
   * DROPPED transcript batch after retries — surfaced (warn-logged + here) so
   * `sessionStore` consumers aren't told the mirror is intact when it lost
   * entries. `{ error, sessionId }` per occurrence.
   */
  mirrorErrors: Array<{ error: string; sessionId: string }>;
  /**
   * Accumulated `thinking_tokens` estimate. The SDK's `estimated_tokens` is a
   * per-thinking-block running total (not authoritative billed output tokens),
   * so the per-frame deltas are summed across blocks instead.
   */
  estimatedThinkingTokens: number;
};

type ClaudeToolUse = {
  id: string;
  name: string;
  input: unknown;
  parentToolUseId?: string | null;
};

type ClaudeToolResult = {
  id: string;
  name?: string;
  result: unknown;
  isError: boolean;
};

type ClaudeEffortLevel = Extract<NonNullable<Options['effort']>, string>;
type ClaudeThinkingConfig = NonNullable<Options['thinking']>;
type PortableReasoningLevel = Exclude<
  LanguageModelV4CallOptions['reasoning'],
  'none' | 'provider-default' | undefined
>;

type ClaudeReasoningProviderOptions = {
  hasClaudeReasoningSettings: boolean;
  thinking?: ClaudeThinkingConfig;
  effort?: ClaudeEffortLevel;
  maxThinkingTokens?: NonNullable<Options['maxThinkingTokens']>;
};

const CLAUDE_REASONING_EFFORT_MAP: Partial<Record<PortableReasoningLevel, ClaudeEffortLevel>> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
};

const CLAUDE_EFFORT_LEVELS = new Set<ClaudeEffortLevel>(['low', 'medium', 'high', 'xhigh', 'max']);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toJsonSafeValue(value: unknown): JSONValue | undefined {
  if (value === undefined) {
    return undefined;
  }

  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : (JSON.parse(serialized) as JSONValue);
  } catch {
    return String(value) as JSONValue;
  }
}

function deepFreezeJsonValue<T extends JSONValue>(value: T): T {
  if (Array.isArray(value)) {
    for (const nested of value) {
      deepFreezeJsonValue(nested);
    }
    return Object.freeze(value) as unknown as T;
  }

  if (!isObjectRecord(value)) {
    return value;
  }

  const objectValue = value as JSONObject;
  for (const nested of Object.values(objectValue)) {
    if (nested !== undefined) {
      deepFreezeJsonValue(nested);
    }
  }
  return Object.freeze(objectValue) as unknown as T;
}

function toJsonSafeClone<T>(value: T): T {
  const clone = toJsonSafeValue(value);
  if (clone === undefined) {
    return undefined as T;
  }
  return clone as unknown as T;
}

function toImmutableJsonSafeClone<T>(value: T): T {
  const clone = toJsonSafeValue(value);
  if (clone === undefined) {
    return undefined as T;
  }
  return deepFreezeJsonValue(clone) as unknown as T;
}

function hasValidThinkingDisplay(value: unknown): boolean {
  return value === undefined || value === 'summarized' || value === 'omitted';
}

function isClaudeEffortLevel(value: unknown): value is ClaudeEffortLevel {
  return typeof value === 'string' && CLAUDE_EFFORT_LEVELS.has(value as ClaudeEffortLevel);
}

function isClaudeThinkingConfig(value: unknown): value is ClaudeThinkingConfig {
  if (!isObjectRecord(value)) {
    return false;
  }

  if (value.type === 'disabled') {
    return true;
  }

  if (value.type === 'adaptive') {
    return hasValidThinkingDisplay(value.display);
  }

  if (value.type === 'enabled') {
    const budgetTokens = value.budgetTokens;
    return (
      (budgetTokens === undefined || typeof budgetTokens === 'number') &&
      hasValidThinkingDisplay(value.display)
    );
  }

  return false;
}

function addInvalidClaudeReasoningProviderOptionWarning(
  warnings: SharedV4Warning[] | undefined,
  key: 'thinking' | 'effort' | 'maxThinkingTokens'
): void {
  warnings?.push({
    type: 'other',
    message: `Invalid providerOptions['claude-code'].${key} value was ignored.`,
  });
}

function extractClaudeReasoningProviderOptions(
  providerOptions: LanguageModelV4CallOptions['providerOptions'],
  warnings?: SharedV4Warning[]
): ClaudeReasoningProviderOptions {
  const options = providerOptions?.['claude-code'];
  if (options === undefined) {
    return { hasClaudeReasoningSettings: false };
  }

  const result: ClaudeReasoningProviderOptions = { hasClaudeReasoningSettings: false };

  if (options.thinking !== undefined) {
    if (isClaudeThinkingConfig(options.thinking)) {
      result.thinking = options.thinking;
      result.hasClaudeReasoningSettings = true;
    } else {
      addInvalidClaudeReasoningProviderOptionWarning(warnings, 'thinking');
    }
  }
  if (options.effort !== undefined) {
    if (isClaudeEffortLevel(options.effort)) {
      result.effort = options.effort;
      result.hasClaudeReasoningSettings = true;
    } else {
      addInvalidClaudeReasoningProviderOptionWarning(warnings, 'effort');
    }
  }
  if (options.maxThinkingTokens !== undefined) {
    if (typeof options.maxThinkingTokens === 'number') {
      result.maxThinkingTokens = options.maxThinkingTokens;
      result.hasClaudeReasoningSettings = true;
    } else {
      addInvalidClaudeReasoningProviderOptionWarning(warnings, 'maxThinkingTokens');
    }
  }

  return result;
}

/**
 * Ordered content collected by doGenerate, tagged with the originating
 * assistant message uuid so refusal-fallback `supersedes` retractions can
 * drop already-collected parts (text, thinking, AND tool calls) instead of
 * duplicating or orphaning them.
 */
// `subagent` marks text and tool results from a subagent (parent_tool_use_id
// set): missing-structured_output recovery uses root text and turns only (#202).
type GenerateContentSegment =
  | { kind: 'text'; uuid?: string; subagent?: true; text: string }
  | { kind: 'reasoning'; uuid?: string; text: string }
  | { kind: 'tool-call'; uuid?: string; toolCallId: string; part: LanguageModelV4ToolCall }
  | {
      kind: 'tool-result';
      uuid?: string;
      subagent?: true;
      toolCallId: string;
      part: LanguageModelV4ToolResult;
    }
  // V4 has no provider `tool-error` content/stream part. CLI tool_error blocks
  // are emitted as provider tool-results with isError: true so AI SDK core can
  // expose user-facing tool-error semantics while preserving provider metadata.
  | {
      kind: 'tool-error';
      uuid?: string;
      subagent?: true;
      toolCallId: string;
      part: LanguageModelV4ToolResult;
    };

type ContentBlock = { type: string; [key: string]: unknown };

function isContentBlock(item: unknown): item is ContentBlock {
  return typeof item === 'object' && item !== null && 'type' in item;
}

function filterContentBlocks(content: unknown, type: string): ContentBlock[] {
  if (!Array.isArray(content)) return [];
  const blocks = content.filter(
    (item): item is ContentBlock => isContentBlock(item) && item.type === type
  );
  const mismatch = blocks.find((b) => b.type !== type);
  if (mismatch) {
    throw new Error(
      `filterContentBlocks: block type '${mismatch.type}' passed filter for '${type}'`
    );
  }
  return blocks;
}

/**
 * Usage data from Claude Code SDK.
 */
type ClaudeCodeUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
};

/**
 * Creates a zero-initialized usage object for AI SDK v7.
 */
function createEmptyUsage(): LanguageModelV4Usage {
  return {
    inputTokens: {
      total: 0,
      noCache: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: {
      total: 0,
      text: undefined,
      reasoning: undefined,
    },
    raw: undefined,
  };
}

/**
 * Converts Claude Code SDK usage to AI SDK v7 provider usage format.
 *
 * Maps Claude's flat token counts to the nested structure required by AI SDK v7:
 * - `cache_creation_input_tokens` → `inputTokens.cacheWrite`
 * - `cache_read_input_tokens` → `inputTokens.cacheRead`
 * - `input_tokens` → `inputTokens.noCache`
 * - `inputTokens.total` = sum of all input tokens
 * - `output_tokens` → `outputTokens.total`
 *
 * @param usage - Raw usage data from Claude Code SDK
 * @returns Formatted usage object for AI SDK v7
 */
function convertClaudeCodeUsage(usage: ClaudeCodeUsage): LanguageModelV4Usage {
  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;

  return {
    inputTokens: {
      total: inputTokens + cacheWrite + cacheRead,
      noCache: inputTokens,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTokens,
      text: undefined,
      reasoning: undefined,
    },
    raw: usage as JSONObject,
  };
}

/**
 * Tracks the streaming lifecycle state for a single tool invocation.
 *
 * The tool streaming lifecycle follows this sequence:
 * 1. Tool use detected → state created with all flags false
 * 2. First input seen → `inputStarted` = true, emit `tool-input-start`
 * 3. Input deltas streamed → emit `tool-input-delta` (may be skipped for large/non-prefix updates)
 * 4. Input finalized → `inputClosed` = true, emit `tool-input-end`
 * 5. Tool call formed → `callEmitted` = true, emit `tool-call`
 * 6. Tool results/errors arrive → emit `tool-result` (errors set `isError: true`; may occur multiple times)
 * 7. Stream ends → state cleaned up by `finalizeToolCalls()`
 *
 * @property name - Tool name from SDK (e.g., "Bash", "Read")
 * @property lastSerializedInput - Most recent serialized input, used for delta calculation
 * @property lastInputIsString - True when the assistant snapshot behind `lastSerializedInput`
 *                              was a pass-through string rather than a serialized value
 * @property inputStarted - True after `tool-input-start` emitted; prevents duplicate start events
 * @property inputClosed - True after `tool-input-end` emitted; ensures proper event ordering
 * @property callEmitted - True after `tool-call` emitted; prevents duplicate call events when
 *                         multiple result/error chunks arrive for the same tool invocation
 */
type ToolStreamState = {
  name: string;
  lastSerializedInput?: string;
  lastInputIsString?: boolean;
  inputStarted: boolean;
  inputClosed: boolean;
  callEmitted: boolean;
  parentToolCallId?: string | null;
  /** Uuid of the assistant message this tool belongs to (for supersede retraction). */
  messageUuid?: string;
};

/**
 * Invokes a user-supplied callback safely without letting synchronous throws or
 * returned promise rejections escape into provider internals.
 */
function invokeUserCallback<T>(
  logger: Logger | undefined,
  callbackName: string,
  callback: ((value: T) => void | PromiseLike<void>) | undefined,
  value: T
): void {
  if (!callback) {
    return;
  }

  const logError = (error: unknown) => {
    try {
      let message: string;
      if (error instanceof Error) {
        message = error.message;
      } else {
        try {
          message = String(error);
        } catch {
          message = '[unstringifiable error]';
        }
      }
      logger?.warn(`[claude-code] ${callbackName} callback failed; ignoring error: ${message}`);
      if (error instanceof Error && error.stack) {
        logger?.debug(`[claude-code] ${callbackName} callback stack: ${error.stack}`);
      }
    } catch {
      // Never let a throwing logger interrupt remaining callbacks or reject a detached promise.
    }
  };

  try {
    const result = (callback as (value: T) => unknown)(value);
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(logError);
    }
  } catch (error: unknown) {
    logError(error);
  }
}

/**
 * Queued injection item with content and optional delivery callback.
 */
type QueuedInjection = {
  content: string;
  onResult?: (delivered: boolean) => void;
};

/**
 * Creates a MessageInjector implementation that can queue messages for mid-session injection.
 * The injector uses a queue and signals to coordinate between the producer (user code)
 * and consumer (async generator).
 *
 * Note: getNextItem returns the full QueuedInjection so the consumer can call onResult
 * AFTER successfully yielding, avoiding a race condition with outputStreamEnded.
 */
function createMessageInjector(logger?: Logger): {
  injector: MessageInjector;
  getNextItem: () => Promise<QueuedInjection | null>;
  notifySessionEnded: () => void;
} {
  const queue: QueuedInjection[] = [];
  let closed = false;
  let resolver: ((item: QueuedInjection | null) => void) | null = null;

  const injector: MessageInjector = {
    inject(content, onResult) {
      if (closed) {
        // Already closed - immediately notify not delivered
        invokeUserCallback(logger, 'onResult', onResult, false);
        return;
      }
      const item: QueuedInjection = { content, onResult };
      if (resolver) {
        // Consumer is waiting, resolve immediately
        const r = resolver;
        resolver = null;
        r(item);
      } else {
        // Queue for later consumption
        queue.push(item);
      }
    },
    close() {
      // Stop accepting new messages, but don't cancel pending ones
      // Pending messages can still be delivered until session ends
      closed = true;
      if (resolver && queue.length === 0) {
        // No pending messages and consumer is waiting - signal done
        resolver(null);
        resolver = null;
      }
    },
  };

  const getNextItem = (): Promise<QueuedInjection | null> => {
    if (queue.length > 0) {
      const item = queue.shift();
      if (!item) {
        return Promise.resolve(null);
      }
      // Return the full item - caller is responsible for calling onResult after yielding
      return Promise.resolve(item);
    }
    if (closed) {
      // Closed and queue is empty - no more messages
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      resolver = (item) => {
        // Return the full item (or null) - caller handles onResult
        resolve(item);
      };
    });
  };

  const notifySessionEnded = () => {
    // Session ended - any remaining queued messages won't be delivered.
    // Drain and mark closed before notifying so re-entrant inject() calls see
    // closed=true and a throwing onResult callback cannot skip later items or
    // reject the detached outputStreamEnded chain.
    const pending = queue.splice(0);
    closed = true;
    if (resolver) {
      const r = resolver;
      resolver = null;
      r(null);
    }
    for (const item of pending) {
      invokeUserCallback(logger, 'onResult', item.onResult, false);
    }
  };

  return { injector, getNextItem, notifySessionEnded };
}

function toAsyncIterablePrompt(
  messagesPrompt: string,
  outputStreamEnded: Promise<unknown>,
  sessionId?: string,
  contentParts?: SDKUserMessage['message']['content'],
  onStreamStart?: (injector: MessageInjector) => void,
  logger?: Logger
): AsyncIterable<SDKUserMessage> {
  const content = (
    contentParts && contentParts.length > 0
      ? contentParts
      : [{ type: 'text', text: messagesPrompt }]
  ) as SDKUserMessage['message']['content'];

  const initialMsg: SDKUserMessage = {
    type: 'user',
    message: {
      role: 'user',
      content,
    },
    parent_tool_use_id: null,
    session_id: sessionId ?? '',
  };

  // If no callback, use simple behavior (backwards compatible)
  if (!onStreamStart) {
    return {
      async *[Symbol.asyncIterator]() {
        yield initialMsg;
        await outputStreamEnded;
      },
    };
  }

  // With injection support: create injector and yield messages as they arrive
  const { injector, getNextItem, notifySessionEnded } = createMessageInjector(logger);

  return {
    async *[Symbol.asyncIterator]() {
      // Yield initial message
      yield initialMsg;

      // Notify consumer that streaming has started
      onStreamStart(injector);

      // Race between output ending and new messages arriving
      let streamEnded = false;
      void outputStreamEnded.then(() => {
        streamEnded = true;
        // Notify any pending injections that the session ended
        notifySessionEnded();
      });

      // Keep yielding injected messages until stream ends or injector closes
      while (!streamEnded) {
        // Race getNextItem against outputStreamEnded
        // We get the full item so we can call onResult AFTER yielding
        const item = await Promise.race([getNextItem(), outputStreamEnded.then(() => null)]);

        if (item === null) {
          // Ensure we don't close the input stream prematurely.
          // Wait for output to complete to avoid truncation issues.
          await outputStreamEnded;
          break;
        }

        const sdkMsg: SDKUserMessage = {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'text', text: item.content }],
          },
          parent_tool_use_id: null,
          session_id: sessionId ?? '',
        };
        yield sdkMsg;

        // Only report delivery AFTER successfully yielding
        invokeUserCallback(logger, 'onResult', item.onResult, true);
      }
    },
  };
}

/**
 * Options for creating a Claude Code language model instance.
 *
 * @example
 * ```typescript
 * const model = new ClaudeCodeLanguageModel({
 *   id: 'opus',
 *   settings: {
 *     maxTurns: 10,
 *     permissionMode: 'auto'
 *   }
 * });
 * ```
 */
export interface ClaudeCodeLanguageModelOptions {
  /**
   * The model identifier to use.
   * Can be 'fable', 'opus', 'sonnet', 'haiku', or a custom model string.
   */
  id: ClaudeCodeModelId;

  /**
   * Optional settings to configure the model behavior.
   */
  settings?: ClaudeCodeSettings;

  /**
   * Validation warnings from settings validation.
   * Used internally to pass warnings from provider.
   */
  settingsValidationWarnings?: string[];
}

/**
 * Supported Claude model identifiers.
 * - 'fable': Claude Fable (most capable)
 * - 'opus': Claude Opus (highly capable)
 * - 'sonnet': Claude Sonnet (balanced performance)
 * - 'haiku': Claude Haiku (fastest, most cost-effective)
 * - Custom string: Any full model identifier (e.g., 'claude-opus-4-5', 'claude-sonnet-4-5-20250514')
 *
 * @example
 * ```typescript
 * const fableModel = claudeCode('fable');
 * const opusModel = claudeCode('opus');
 * const sonnetModel = claudeCode('sonnet');
 * const haikuModel = claudeCode('haiku');
 * const customModel = claudeCode('claude-fable-5');
 * ```
 */
export type ClaudeCodeModelId = 'fable' | 'opus' | 'sonnet' | 'haiku' | (string & {});

const modelMap: Record<string, string> = {
  fable: 'fable',
  opus: 'opus',
  sonnet: 'sonnet',
  haiku: 'haiku',
};

/**
 * Maximum size for tool results sent to the client stream.
 * Interior Claude Code process has full data; this only affects client stream.
 */
const MAX_TOOL_RESULT_SIZE = 10000;

/**
 * Truncates large tool results to prevent stream bloat.
 * Only the largest string value in an object/array is truncated.
 * Preserves the original type (array stays array, object stays object).
 */
function truncateToolResultForStream(
  result: unknown,
  maxSize: number = MAX_TOOL_RESULT_SIZE
): unknown {
  if (typeof result === 'string') {
    if (result.length <= maxSize) return result;
    const kept = sliceUnitsWellFormed(result, maxSize);
    return kept + `\n...[truncated ${result.length - kept.length} chars]`;
  }

  if (typeof result !== 'object' || result === null) return result;

  // Handle arrays separately to preserve array type
  if (Array.isArray(result)) {
    let largestIndex = -1;
    let largestSize = 0;

    for (let i = 0; i < result.length; i++) {
      const value = result[i];
      if (typeof value === 'string' && value.length > largestSize) {
        largestIndex = i;
        largestSize = value.length;
      }
    }

    if (largestIndex >= 0 && largestSize > maxSize) {
      const kept = sliceUnitsWellFormed(result[largestIndex] as string, maxSize);
      const truncatedValue = kept + `\n...[truncated ${largestSize - kept.length} chars]`;
      const cloned = [...result];
      cloned[largestIndex] = truncatedValue;
      return cloned;
    }

    return result;
  }

  // For objects, find and truncate only the largest string value
  const obj = result as Record<string, unknown>;
  let largestKey: string | null = null;
  let largestSize = 0;

  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string' && value.length > largestSize) {
      largestKey = key;
      largestSize = value.length;
    }
  }

  if (largestKey && largestSize > maxSize) {
    const kept = sliceUnitsWellFormed(obj[largestKey] as string, maxSize);
    const truncatedValue = kept + `\n...[truncated ${largestSize - kept.length} chars]`;
    return { ...obj, [largestKey]: truncatedValue };
  }

  return result;
}

/**
 * Language model implementation for Claude Code SDK.
 * This class implements the AI SDK's LanguageModelV4 interface to provide
 * integration with Claude models through the Claude Agent SDK.
 *
 * Features:
 * - Supports streaming and non-streaming generation
 * - Native structured outputs via SDK's outputFormat (guaranteed schema compliance)
 * - Manages CLI sessions for conversation continuity
 * - Provides detailed error handling and retry logic
 *
 * Limitations:
 * - Image inputs require streaming mode
 * - Some parameters like temperature and max tokens are not supported by the CLI
 *
 * @example
 * ```typescript
 * const model = new ClaudeCodeLanguageModel({
 *   id: 'opus',
 *   settings: { maxTurns: 5 }
 * });
 *
 * const result = await model.doGenerate({
 *   prompt: [
 *     {
 *       role: 'user',
 *       content: [{ type: 'text', text: 'Hello!' }]
 *     }
 *   ]
 * });
 * ```
 */

export class ClaudeCodeLanguageModel implements LanguageModelV4 {
  readonly specificationVersion = 'v4' as const;
  readonly defaultObjectGenerationMode = 'json' as const;
  readonly supportsImageUrls = false;
  readonly supportedUrls = {};
  readonly supportsStructuredOutputs = true;

  // Fallback/magic string constants
  static readonly UNKNOWN_TOOL_NAME = 'unknown-tool';

  // Tool input safety limits. These are coarse caps on JavaScript string length
  // (UTF-16 code units), not UTF-8 byte counts.
  private static readonly MAX_TOOL_INPUT_SIZE = 1_048_576; // 1MB hard limit
  private static readonly MAX_TOOL_INPUT_WARN = 102_400; // 100KB warning threshold
  private static readonly MAX_DELTA_CALC_SIZE = 10_000; // 10KB delta computation threshold

  // Upper bound for draining post-result messages (prompt_suggestion) so a
  // lingering CLI subprocess cannot be held open indefinitely after finish.
  private static readonly PROMPT_SUGGESTION_DRAIN_TIMEOUT_MS = 10_000;

  readonly modelId: ClaudeCodeModelId;
  readonly settings: ClaudeCodeSettings;

  private sessionId?: string;
  private guardedRewindCompleted = false;
  private modelValidationWarning?: string;
  private settingsValidationWarnings: string[];
  private logger: Logger;

  constructor(options: ClaudeCodeLanguageModelOptions) {
    this.modelId = options.id;
    this.settings = options.settings ?? {};
    this.settingsValidationWarnings = options.settingsValidationWarnings ?? [];

    // Create logger that respects verbose setting
    const baseLogger = getLogger(this.settings.logger);
    this.logger = createVerboseLogger(baseLogger, this.settings.verbose ?? false);

    // Validate model ID format
    if (!this.modelId || typeof this.modelId !== 'string' || this.modelId.trim() === '') {
      throw new NoSuchModelError({
        modelId: this.modelId,
        modelType: 'languageModel',
      });
    }

    // Additional model ID validation
    this.modelValidationWarning = validateModelId(this.modelId);
    if (this.modelValidationWarning) {
      this.logger.warn(`Claude Code Model: ${this.modelValidationWarning}`);
    }
  }

  get provider(): string {
    return 'claude-code';
  }

  private getModel(): string {
    const mapped = modelMap[this.modelId];
    return mapped ?? this.modelId;
  }

  private getSanitizedSdkOptions(): Partial<Options> | undefined {
    if (!this.settings.sdkOptions || typeof this.settings.sdkOptions !== 'object') {
      return undefined;
    }

    const sanitized = { ...(this.settings.sdkOptions as Record<string, unknown>) };
    const blockedKeys = Array.from(SDK_OPTIONS_BLOCKLIST).filter((key) => key in sanitized);

    if (blockedKeys.length > 0) {
      this.logger.warn(
        `[claude-code] sdkOptions includes provider-managed fields (${blockedKeys.join(
          ', '
        )}); these will be ignored.`
      );
      blockedKeys.forEach((key) => delete sanitized[key]);
    }

    return sanitized as Partial<Options>;
  }

  private getEffectiveResume(sdkOptions?: Partial<Options>): string | undefined {
    // A successful guarded rewind starts this instance's continuing conversation,
    // including when the initial request forked into a different session.
    if (this.guardedRewindCompleted) return this.sessionId;
    // The SDK treats a blank/whitespace resume id as absent, so skip blanks
    // rather than letting one shadow a real later candidate or reach the CLI
    // as `--resume ''`.
    for (const candidate of [sdkOptions?.resume, this.settings.resume, this.sessionId]) {
      if (typeof candidate === 'string' && !isBlankResume(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  private invokeObservabilityCallback<T>(
    callbackName: string,
    callback: ((value: T) => void | PromiseLike<void>) | undefined,
    value: T
  ): void {
    invokeUserCallback(this.logger, callbackName, callback, value);
  }

  private invokeSdkMessageCallback(message: SDKMessage): void {
    const onSdkMessage = this.settings.onSdkMessage;
    if (onSdkMessage === undefined) {
      return;
    }

    this.invokeObservabilityCallback(
      'onSdkMessage',
      onSdkMessage,
      toImmutableJsonSafeClone(message)
    );
  }

  private notifyQueryCreated(response: Query): void {
    this.settings.onQueryCreated?.(response);
    const onQueryControllerCreated = this.settings.onQueryControllerCreated;
    if (onQueryControllerCreated !== undefined) {
      this.invokeObservabilityCallback(
        'onQueryControllerCreated',
        onQueryControllerCreated,
        createClaudeCodeQueryController(response)
      );
    }
  }

  private trackTaskEvent(event: ClaudeCodeTaskEvent, tracking: RequestMetadataTracking): void {
    tracking.taskEvents.push(toJsonSafeClone(event));
    const onTaskEvent = this.settings.onTaskEvent;
    if (onTaskEvent !== undefined) {
      this.invokeObservabilityCallback('onTaskEvent', onTaskEvent, toImmutableJsonSafeClone(event));
    }
  }

  private trackHookEvent(event: ClaudeCodeHookEvent, tracking: RequestMetadataTracking): void {
    tracking.hookEvents.push(toJsonSafeClone(event));
    const onHookEvent = this.settings.onHookEvent;
    if (onHookEvent !== undefined) {
      this.invokeObservabilityCallback('onHookEvent', onHookEvent, toImmutableJsonSafeClone(event));
    }
  }

  private trackMcpStatusFromInit(
    message: Extract<SDKSystemMessageVariant, { subtype: 'init' }>,
    tracking: RequestMetadataTracking
  ): void {
    const servers = message.mcp_servers as unknown as ClaudeCodeMcpStatusEvent['servers'];
    tracking.mcpServers = toJsonSafeClone(servers);

    const statusEvent: ClaudeCodeMcpStatusEvent = {
      subtype: 'init',
      sessionId: message.session_id,
      uuid: message.uuid,
      servers,
      raw: message,
    };
    const onMcpStatusChange = this.settings.onMcpStatusChange;
    if (onMcpStatusChange !== undefined) {
      this.invokeObservabilityCallback(
        'onMcpStatusChange',
        onMcpStatusChange,
        toImmutableJsonSafeClone(statusEvent)
      );
    }
  }

  /**
   * Single source of truth for the CLI's `--session-id` exclusivity rule.
   *
   * The CLI rejects `--session-id` together with `--resume`/`--continue`
   * unless `--fork-session` is also set (forkSession then names the forked
   * session's own ID). This predicate captures "there IS a resume/continue
   * target AND we are not forking", i.e. the case where a session id must NOT
   * coexist. It is referenced by both:
   *   - the pre-merge forwarding guard (via its inverse), which decides whether
   *     to forward `settings.sessionId` onto the base options, and
   *   - the post-merge exclusivity drop, which removes any session id that the
   *     generic sdkOptions overlay (or the auto-resume turn) re-introduced.
   *
   * Keeping one definition guarantees both sites agree on what "conflicts with
   * a session id" means. The mirror in validation.ts (construction-time)
   * intentionally stays separate: it reads settings+sdkOptions, not a built
   * opts object.
   */
  private static sessionIdConflictsWithResumeOrContinue(args: {
    resumePresent: boolean;
    continue: boolean;
    forkSession: boolean;
  }): boolean {
    return (args.resumePresent || args.continue) && !args.forkSession;
  }

  /**
   * Owns ALL session-id / resume cross-option resolution on the FINAL merged
   * options, in the single correct order. Called once, immediately after the
   * generic sdkOptions overlay in createQueryOptions.
   *
   * Two concerns, in this exact order (order matters: step 1 can change whether
   * step 2 sees a resume target):
   *
   *  1. Blank-resume restoration. The overlay copies the raw `sdkOptions.resume`
   *     verbatim, which can re-introduce a blank/whitespace value over the
   *     base `resume` that getEffectiveResume already normalized. The SDK treats
   *     a blank resume as absent, so a blank must NOT clobber the computed
   *     fallback — restore `effectiveResume` (already blank-stripped; may itself
   *     be undefined for a genuinely new session) rather than leaving '' or
   *     forcing undefined, which would erase a real settings.resume / captured
   *     session id.
   *
   *  2. Session-id exclusivity. Drop `opts.sessionId` whenever it conflicts with
   *     a resume/continue target (see sessionIdConflictsWithResumeOrContinue).
   *     This runs on the merged opts so it catches a sessionId re-added by the
   *     sdkOptions overlay AND the auto-resumed second turn (where resume was
   *     populated from the captured session id). It complements — does not
   *     replace — the pre-merge forwarding guard, which governs whether
   *     settings.sessionId was forwarded BEFORE the overlay could mutate
   *     forkSession/continue/resume.
   */
  private applySessionResolution(
    opts: Partial<Options> & Record<string, unknown>,
    effectiveResume?: string
  ): void {
    // Step 1: restore blank-stripped resume (see doc comment).
    if (isBlankResume(opts.resume)) {
      opts.resume = effectiveResume;
    }

    // Step 2: enforce --session-id exclusivity on the merged opts.
    if (
      opts.sessionId !== undefined &&
      ClaudeCodeLanguageModel.sessionIdConflictsWithResumeOrContinue({
        resumePresent: opts.resume !== undefined,
        continue: opts.continue === true,
        forkSession: opts.forkSession === true,
      })
    ) {
      opts.sessionId = undefined;
    }
  }

  private extractToolUses(content: unknown): ClaudeToolUse[] {
    return filterContentBlocks(content, 'tool_use').map((block) => {
      const { id, name, input, parent_tool_use_id } = block as {
        id?: unknown;
        name?: unknown;
        input?: unknown;
        parent_tool_use_id?: unknown;
      };
      return {
        id: typeof id === 'string' && id.length > 0 ? id : generateId(),
        name:
          typeof name === 'string' && name.length > 0
            ? name
            : ClaudeCodeLanguageModel.UNKNOWN_TOOL_NAME,
        input,
        parentToolUseId: typeof parent_tool_use_id === 'string' ? parent_tool_use_id : null,
      } satisfies ClaudeToolUse;
    });
  }

  private extractToolResults(content: unknown): ClaudeToolResult[] {
    return filterContentBlocks(content, 'tool_result').map((block) => {
      const { tool_use_id, content, is_error, name } = block as {
        tool_use_id?: unknown;
        content?: unknown;
        is_error?: unknown;
        name?: unknown;
      };
      return {
        id: typeof tool_use_id === 'string' && tool_use_id.length > 0 ? tool_use_id : generateId(),
        name: typeof name === 'string' && name.length > 0 ? name : undefined,
        result: content,
        isError: Boolean(is_error),
      } satisfies ClaudeToolResult;
    });
  }

  private extractToolErrors(content: unknown): Array<{
    id: string;
    name?: string;
    error: unknown;
  }> {
    return filterContentBlocks(content, 'tool_error').map((block) => {
      const { tool_use_id, error, name } = block as {
        tool_use_id?: unknown;
        error?: unknown;
        name?: unknown;
      };
      return {
        id: typeof tool_use_id === 'string' && tool_use_id.length > 0 ? tool_use_id : generateId(),
        name: typeof name === 'string' && name.length > 0 ? name : undefined,
        error,
      };
    });
  }

  private serializeToolInput(input: unknown): string {
    return this.checkInputSize(this.stringifyToolInput(input));
  }

  private stringifyToolInput(input: unknown): string {
    if (typeof input === 'string') {
      return input;
    }

    if (input === undefined) {
      return '';
    }

    // Only serialization failures (cycles, BigInt, throwing toJSON) and values
    // JSON cannot represent fall back to String(input). The size check stays
    // in serializeToolInput so its error is not swallowed here.
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(input);
    } catch {
      // Fall back to String(input) below.
    }
    return serialized ?? String(input);
  }

  private checkInputSize(str: string): string {
    const length = str.length;

    this.assertInputSizeLimit(length);

    if (length > ClaudeCodeLanguageModel.MAX_TOOL_INPUT_WARN) {
      this.logger.warn(
        `[claude-code] Large tool input detected: ${length} bytes. Performance may be impacted. Consider chunking or reducing input size.`
      );
    }

    return str;
  }

  private assertInputSizeLimit(length: number): void {
    if (length > ClaudeCodeLanguageModel.MAX_TOOL_INPUT_SIZE) {
      throw new Error(
        `Tool input exceeds maximum size of ${ClaudeCodeLanguageModel.MAX_TOOL_INPUT_SIZE} bytes (got ${length} bytes). This may indicate a malformed request or an attempt to process excessively large data.`
      );
    }
  }

  /**
   * Chooses the input finalized at content_block_stop. Streamed wire bytes are kept when they
   * encode the same value as the complete assistant snapshot (whitespace, escapes, and key
   * order may differ); an incomplete or divergent accumulator yields to the snapshot.
   */
  private resolveFinalToolInput(
    streamedInput: string,
    completeInput: string | undefined,
    completeInputIsString = false
  ): string {
    if (!streamedInput || !completeInput || streamedInput === completeInput) {
      return streamedInput || completeInput || '';
    }

    let streamedValue: unknown;
    try {
      streamedValue = JSON.parse(streamedInput);
    } catch {
      // Incomplete accumulator; the complete snapshot is authoritative.
      return completeInput;
    }

    // A pass-through string snapshot is the decoded value; wire JSON encoding that same
    // string is complete (wire '"null"' for string 'null' must not become null).
    if (completeInputIsString && streamedValue === completeInput) {
      return streamedInput;
    }

    let completeValue: unknown;
    try {
      completeValue = JSON.parse(completeInput);
    } catch {
      // Non-JSON snapshot (pass-through string input or serialization fallback);
      // keep the valid wire JSON.
      return streamedInput;
    }

    return isSameJsonValue(streamedValue, completeValue) ? streamedInput : completeInput;
  }

  private normalizeToolResult(result: unknown): unknown {
    if (typeof result === 'string') {
      try {
        return JSON.parse(result);
      } catch {
        return result;
      }
    }
    // Handle MCP content format: [{type: 'text', text: '...'}, ...]
    // MCP tools can return multiple content blocks; only normalize when all blocks are text.
    if (Array.isArray(result) && result.length > 0) {
      // Collect all text content from text blocks
      const textBlocks = result
        .filter(
          (block): block is { type: 'text'; text: string } =>
            block?.type === 'text' && typeof block.text === 'string'
        )
        .map((block) => block.text);

      if (textBlocks.length !== result.length) {
        return result;
      }

      // If single text block, try to parse as JSON
      if (textBlocks.length === 1) {
        try {
          return JSON.parse(textBlocks[0]);
        } catch {
          return textBlocks[0];
        }
      }

      // Multiple text blocks: join them and try to parse as JSON
      const combined = textBlocks.join('\n');
      try {
        return JSON.parse(combined);
      } catch {
        return combined;
      }
    }

    return result;
  }

  /**
   * Builds a provider-executed `tool-call` part from an assistant `tool_use`
   * block. Shared by doGenerate (content part) and doStream (stream part) so
   * the two paths cannot drift in field shape.
   */
  private buildToolCallPart(
    toolCallId: string,
    toolName: string,
    input: string,
    parentToolCallId: string | null | undefined
  ): LanguageModelV4ToolCall {
    return {
      type: 'tool-call',
      toolCallId,
      toolName,
      input,
      providerExecuted: true,
      dynamic: true, // V4 field: indicates tool is provider-defined (not in user's tools map)
      providerMetadata: {
        'claude-code': {
          // rawInput preserves the original serialized format before AI SDK normalization.
          // Use this if you need the exact string sent to the Claude CLI, which may differ
          // from the `input` field after AI SDK processing.
          rawInput: input,
          parentToolCallId: parentToolCallId ?? null,
        },
      },
    };
  }

  /**
   * Builds a provider-executed `tool-result` part from a user-message
   * `tool_result` block, applying normalization and `maxToolResultSize`
   * truncation. Shared by doGenerate and doStream.
   */
  private buildToolResultPart(
    toolCallId: string,
    toolName: string,
    result: unknown,
    isError: boolean,
    parentToolCallId: string | null | undefined
  ): LanguageModelV4ToolResult {
    const normalizedResult = this.normalizeToolResult(result);
    const rawResult =
      typeof result === 'string'
        ? result
        : result === undefined
          ? // tool_result blocks may omit `content` entirely; '' keeps both
            // `result` (NonNullable<JSONValue>) and rawResult (JSONValue) valid.
            ''
          : (() => {
              try {
                // JSON.stringify returns undefined (not a string) for
                // non-serializable values such as functions or symbols.
                return JSON.stringify(result) ?? String(result);
              } catch {
                return String(result);
              }
            })();
    const maxToolResultSize = this.settings.maxToolResultSize;
    const truncatedResult = truncateToolResultForStream(normalizedResult, maxToolResultSize);
    const truncatedRawResult = truncateToolResultForStream(rawResult, maxToolResultSize) as string;
    const rawResultTruncated = truncatedRawResult !== rawResult;

    return {
      type: 'tool-result',
      toolCallId,
      toolName,
      // `?? ''`: absent `content` (undefined) and string results that
      // normalize to JSON null (e.g. the string "null") must not violate the
      // NonNullable<JSONValue> contract of LanguageModelV4ToolResult.result.
      result: (truncatedResult ?? '') as NonNullable<JSONValue>,
      isError,
      dynamic: true, // V4 field: indicates tool is provider-defined
      providerMetadata: {
        'claude-code': {
          // rawResult preserves the original CLI output string before JSON parsing.
          // Use this when you need the exact string returned by the tool, especially
          // if the `result` field has been parsed/normalized and you need the original format.
          rawResult: truncatedRawResult,
          rawResultTruncated,
          parentToolCallId: parentToolCallId ?? null,
        },
      },
    };
  }

  private serializeToolError(error: unknown): string {
    return typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null
        ? (() => {
            try {
              return JSON.stringify(error) ?? String(error);
            } catch {
              return String(error);
            }
          })()
        : String(error);
  }

  /**
   * Builds a V4 provider `tool-result` part with `isError: true` from a
   * user-message `tool_error` block. V4 has no provider-level `tool-error`
   * content or stream part; AI SDK core derives user-facing tool-error
   * semantics from this result while preserving providerMetadata.
   */
  private buildErroredToolResultPart(
    toolCallId: string,
    toolName: string,
    error: unknown,
    parentToolCallId: string | null | undefined
  ): LanguageModelV4ToolResult {
    const rawError = this.serializeToolError(error);

    return {
      type: 'tool-result',
      toolCallId,
      toolName,
      result: rawError,
      isError: true,
      dynamic: true, // V4 field: indicates tool is provider-defined
      providerMetadata: {
        'claude-code': {
          rawError,
          parentToolCallId: parentToolCallId ?? null,
        },
      },
    };
  }

  /**
   * Policy (P3): late-frame drop guard, shared by all four tool_result/tool_error
   * sites (doGenerate result+error, doStream result+error) and doStream's two
   * tool_use sites (assistant message + content_block_start). When a frame's tool
   * id is tombstoned (its tool-call was retracted by a supersede/refusal-fallback
   * signal), the frame must be DROPPED rather than re-synthesized into an orphan
   * tool-call. Centralizing the predicate + debug message keeps the sites in
   * lockstep so a future tombstone change can't be applied to only some of them.
   */
  private isRetractedToolFrame(
    id: string,
    tombstone: Set<string>,
    frameKind: 'tool_use' | 'result' | 'error'
  ): boolean {
    if (!tombstone.has(id)) {
      return false;
    }
    this.logger.debug(
      `[claude-code] Dropping tool ${frameKind} for retracted (superseded) tool ID: ${id}`
    );
    return true;
  }

  private resolvePortableReasoningOptions(
    options: LanguageModelV4CallOptions,
    sdkOptions: Partial<Options> | undefined,
    claudeProviderOptions: ClaudeReasoningProviderOptions,
    warnings?: SharedV4Warning[]
  ): Partial<Pick<Options, 'thinking' | 'effort'>> {
    const hasClaudeSpecificReasoning =
      this.settings.thinking !== undefined ||
      this.settings.effort !== undefined ||
      this.settings.maxThinkingTokens !== undefined ||
      sdkOptions?.thinking !== undefined ||
      sdkOptions?.effort !== undefined ||
      sdkOptions?.maxThinkingTokens !== undefined ||
      claudeProviderOptions.hasClaudeReasoningSettings;

    // Claude-specific settings and providerOptions intentionally take
    // precedence over portable reasoning. Do not merge a top-level reasoning
    // value into an already-explicit Claude thinking/effort configuration.
    if (hasClaudeSpecificReasoning || !isCustomReasoning(options.reasoning)) {
      return {};
    }

    if (options.reasoning === 'none') {
      return { thinking: { type: 'disabled' } };
    }

    // Portable levels map only to Agent SDK effort. Thinking mode is
    // model-sensitive, so let the SDK/CLI choose what the selected model supports.
    const effort = mapReasoningToProviderEffort({
      reasoning: options.reasoning,
      effortMap: CLAUDE_REASONING_EFFORT_MAP,
      warnings: warnings ?? [],
    });

    return effort === undefined ? {} : { effort };
  }

  private applyClaudeReasoningProviderOptions(
    opts: Partial<Options> & Record<string, unknown>,
    claudeProviderOptions: ClaudeReasoningProviderOptions
  ): void {
    if (claudeProviderOptions.thinking !== undefined) {
      opts.thinking = claudeProviderOptions.thinking;
    }
    if (claudeProviderOptions.effort !== undefined) {
      opts.effort = claudeProviderOptions.effort;
    }
    if (claudeProviderOptions.maxThinkingTokens !== undefined) {
      opts.maxThinkingTokens = claudeProviderOptions.maxThinkingTokens;
    }
  }

  private generateAllWarnings(
    options: LanguageModelV4CallOptions,
    prompt: string,
    queryOptions: Options,
    sdkOptions?: Partial<Options>
  ): SharedV4Warning[] {
    const warnings: SharedV4Warning[] = [];
    const unsupportedParams: string[] = [];

    // Check for unsupported parameters
    if (options.temperature !== undefined) unsupportedParams.push('temperature');
    if (options.topP !== undefined) unsupportedParams.push('topP');
    if (options.topK !== undefined) unsupportedParams.push('topK');
    if (options.presencePenalty !== undefined) unsupportedParams.push('presencePenalty');
    if (options.frequencyPenalty !== undefined) unsupportedParams.push('frequencyPenalty');
    if (options.stopSequences !== undefined && options.stopSequences.length > 0)
      unsupportedParams.push('stopSequences');
    if (options.seed !== undefined) unsupportedParams.push('seed');

    if (unsupportedParams.length > 0) {
      // Add a warning for each unsupported parameter
      for (const param of unsupportedParams) {
        warnings.push({
          type: 'unsupported',
          feature: param,
          details: `Claude Code SDK does not support the ${param} parameter. It will be ignored.`,
        });
      }
    }

    // AI SDK tool definitions cannot be auto-bridged: the Claude Code CLI
    // executes its own tools, and at the provider layer `options.tools` only
    // carries declarations (the execute functions never reach the provider).
    if (options.tools !== undefined && options.tools.length > 0) {
      warnings.push({
        type: 'unsupported',
        feature: 'tools',
        details:
          'The Claude Code CLI executes its own tools; AI SDK tools cannot be auto-bridged at the provider layer and will be ignored. To expose custom tools to the CLI, build an in-process MCP server with the createAiSdkMcpServer helper (exported by this package) and pass it via the mcpServers setting (plus allowedTools).',
      });
    }

    if (options.toolChoice !== undefined && options.toolChoice.type !== 'auto') {
      warnings.push({
        type: 'unsupported',
        feature: 'toolChoice',
        details: `Claude Code CLI does not support toolChoice '${options.toolChoice.type}'. Only automatic tool selection is available; the toolChoice parameter will be ignored.`,
      });
    }

    if (options.maxOutputTokens !== undefined) {
      warnings.push({
        type: 'unsupported',
        feature: 'maxOutputTokens',
        details:
          'Claude Code CLI does not accept an output token cap. The maxOutputTokens parameter will be ignored.',
      });
    }

    // Add model validation warning if present
    if (this.modelValidationWarning) {
      warnings.push({
        type: 'other',
        message: this.modelValidationWarning,
      });
    }

    // Add settings validation warnings
    this.settingsValidationWarnings.forEach((warning) => {
      warnings.push({
        type: 'other',
        message: warning,
      });
    });

    // The model may supply a callback missing from provider defaults.
    // Only warn after both settings layers and SDK overrides are merged.
    if (
      queryOptions.askWhenAutoModeCannotCheck === true &&
      (typeof queryOptions.canUseTool !== 'function' || queryOptions.permissionPrompts === 'none')
    ) {
      warnings.push({
        type: 'other',
        message:
          'askWhenAutoModeCannotCheck needs a person to answer via canUseTool with permission prompts enabled. Leave it off for unattended sessions.',
      });
    }

    // Warn if JSON response format is requested without a schema
    // Claude Code only supports structured outputs with schemas (like Anthropic's API)
    if (options.responseFormat?.type === 'json' && !options.responseFormat.schema) {
      warnings.push({
        type: 'unsupported',
        feature: 'responseFormat',
        details:
          'JSON response format requires a schema for the Claude Code provider. The JSON responseFormat is ignored and the call is treated as plain text.',
      });
    }

    // Validate prompt
    const promptWarning = validatePrompt(prompt);
    if (promptWarning) {
      warnings.push({
        type: 'other',
        message: promptWarning,
      });
    }

    this.resolvePortableReasoningOptions(
      options,
      sdkOptions,
      extractClaudeReasoningProviderOptions(options.providerOptions, warnings),
      warnings
    );

    return warnings;
  }

  private createQueryOptions(
    abortController: AbortController,
    options: LanguageModelV4CallOptions,
    stderrCollector?: (data: string) => void,
    sdkOptions?: Partial<Options>,
    effectiveResume?: string
  ): Options {
    const claudeReasoningProviderOptions = extractClaudeReasoningProviderOptions(
      options.providerOptions
    );
    const opts: Partial<Options> & Record<string, unknown> = {
      model: this.getModel(),
      abortController,
      resume: effectiveResume,
      pathToClaudeCodeExecutable: this.settings.pathToClaudeCodeExecutable,
      maxTurns: this.settings.maxTurns,
      maxThinkingTokens: this.settings.maxThinkingTokens,
      thinking: this.settings.thinking,
      effort: this.settings.effort,
      promptSuggestions: this.settings.promptSuggestions,
      cwd: this.settings.cwd,
      executable: this.settings.executable,
      executableArgs: this.settings.executableArgs,
      // SDK 0.3.286 stopped sending `--permission-mode default` for an omitted
      // permissionMode: Claude Code now picks the starting mode itself (a
      // settings `permissions.defaultMode`, else 'auto' where that is the
      // default), so tool calls could be approved by the auto-mode classifier
      // instead of canUseTool. Pin 'default' to preserve the provider's
      // documented default. Users opt in via settings.permissionMode or
      // override through sdkOptions (applied after this block).
      permissionMode: this.settings.permissionMode ?? 'default',
      permissionPromptToolName: this.settings.permissionPromptToolName,
      continue: this.settings.continue,
      allowedTools: this.settings.allowedTools,
      disallowedTools: this.settings.disallowedTools,
      betas: this.settings.betas,
      allowDangerouslySkipPermissions: this.settings.allowDangerouslySkipPermissions,
      enableFileCheckpointing: this.settings.enableFileCheckpointing,
      maxBudgetUsd: this.settings.maxBudgetUsd,
      plugins: this.settings.plugins,
      resumeSessionAt: this.settings.resumeSessionAt,
      resumeDropsTurn: this.settings.resumeDropsTurn,
      sandbox: this.settings.sandbox,
      tools: this.settings.tools,
      mcpServers: this.settings.mcpServers,
      canUseTool: this.settings.canUseTool,
      onElicitation: this.settings.onElicitation,
      agent: this.settings.agent,
    };
    Object.assign(
      opts,
      this.resolvePortableReasoningOptions(options, sdkOptions, claudeReasoningProviderOptions)
    );
    if (this.settings.permissionPrompts !== undefined) {
      opts.permissionPrompts = this.settings.permissionPrompts;
    }
    if (this.settings.askWhenAutoModeCannotCheck !== undefined) {
      opts.askWhenAutoModeCannotCheck = this.settings.askWhenAutoModeCannotCheck;
    }
    if (this.settings.pluginDelivery !== undefined) {
      opts.pluginDelivery = this.settings.pluginDelivery;
    }
    if (this.settings.mcpServersDelivery !== undefined) {
      opts.mcpServersDelivery = this.settings.mcpServersDelivery;
    }
    // Blocking user-dialog handling (SDK fails closed without these: the CLI
    // never emits a dialog kind that is not declared in supportedDialogKinds,
    // and the dialog-gated flow degrades to its no-dialog behavior).
    if (this.settings.onUserDialog !== undefined) {
      opts.onUserDialog = this.settings.onUserDialog;
    }
    if (this.settings.supportedDialogKinds !== undefined) {
      opts.supportedDialogKinds = this.settings.supportedDialogKinds;
    }
    // NEW: Agent SDK options with legacy mapping
    if (this.settings.systemPrompt !== undefined) {
      opts.systemPrompt = this.settings.systemPrompt;
    } else if (this.settings.customSystemPrompt !== undefined) {
      // Deprecation warning for legacy field
      this.logger.warn(
        "[claude-code] 'customSystemPrompt' is deprecated and will be removed in a future major release. Please use 'systemPrompt' instead (string or { type: 'preset', preset: 'claude_code', append? })."
      );
      opts.systemPrompt = this.settings.customSystemPrompt;
    } else if (this.settings.appendSystemPrompt !== undefined) {
      // Deprecation warning for legacy field
      this.logger.warn(
        "[claude-code] 'appendSystemPrompt' is deprecated and will be removed in a future major release. Please use 'systemPrompt: { type: 'preset', preset: 'claude_code', append: <text> }' instead."
      );
      opts.systemPrompt = {
        type: 'preset',
        preset: 'claude_code',
        append: this.settings.appendSystemPrompt,
      } as const;
    }
    if (this.settings.settingSources !== undefined) {
      opts.settingSources = this.settings.settingSources;
    } else {
      // SDK 0.3.x flipped the default: omitting settingSources now loads ALL
      // filesystem settings (CLI behavior). Pin to [] to preserve the provider's
      // documented isolation default. Users can opt in via settings.settingSources
      // or override through sdkOptions (applied after this block).
      opts.settingSources = [];
    }
    if (this.settings.additionalDirectories !== undefined) {
      opts.additionalDirectories = this.settings.additionalDirectories;
    }
    if (this.settings.projectConfigRoot !== undefined) {
      opts.projectConfigRoot = this.settings.projectConfigRoot;
    }
    if (this.settings.agents !== undefined) {
      opts.agents = this.settings.agents;
    }
    if (this.settings.skills !== undefined) {
      opts.skills = this.settings.skills;
    }
    if (this.settings.settings !== undefined) {
      opts.settings = this.settings.settings;
    }
    if (this.settings.settingsDelivery !== undefined) {
      opts.settingsDelivery = this.settings.settingsDelivery;
    }
    if (this.settings.managedSettings !== undefined) {
      opts.managedSettings = this.settings.managedSettings;
    }
    if (this.settings.toolAliases !== undefined) {
      opts.toolAliases = this.settings.toolAliases;
    }
    if (this.settings.toolConfig !== undefined) {
      opts.toolConfig = this.settings.toolConfig;
    }
    if (this.settings.planModeInstructions !== undefined) {
      opts.planModeInstructions = this.settings.planModeInstructions;
    }
    if (this.settings.title !== undefined) {
      opts.title = this.settings.title;
    }
    if (this.settings.forwardSubagentText !== undefined) {
      opts.forwardSubagentText = this.settings.forwardSubagentText;
    }
    if (this.settings.agentProgressSummaries !== undefined) {
      opts.agentProgressSummaries = this.settings.agentProgressSummaries;
    }
    if (this.settings.includeHookEvents !== undefined) {
      opts.includeHookEvents = this.settings.includeHookEvents;
    }
    if (this.settings.perTaskStopAffordance !== undefined) {
      opts.perTaskStopAffordance = this.settings.perTaskStopAffordance;
    }
    if (this.settings.verbatimPrompts !== undefined) {
      opts.verbatimPrompts = this.settings.verbatimPrompts;
    }
    // Alpha Agent SDK options (subject to upstream change)
    if (this.settings.taskBudget !== undefined) {
      opts.taskBudget = this.settings.taskBudget;
    }
    if (this.settings.sessionStore !== undefined) {
      opts.sessionStore = this.settings.sessionStore;
    }
    if (this.settings.sessionStoreFlush !== undefined) {
      opts.sessionStoreFlush = this.settings.sessionStoreFlush;
    }
    if (this.settings.loadTimeoutMs !== undefined) {
      opts.loadTimeoutMs = this.settings.loadTimeoutMs;
    }
    if (this.settings.includePartialMessages !== undefined) {
      opts.includePartialMessages = this.settings.includePartialMessages;
    }
    if (this.settings.fallbackModel !== undefined) {
      opts.fallbackModel = this.settings.fallbackModel;
    }
    if (this.settings.forkSession !== undefined) {
      opts.forkSession = this.settings.forkSession;
    }
    if (this.settings.strictMcpConfig !== undefined) {
      opts.strictMcpConfig = this.settings.strictMcpConfig;
    }
    if (this.settings.extraArgs !== undefined) {
      opts.extraArgs = this.settings.extraArgs;
    }
    if (this.settings.persistSession !== undefined) {
      opts.persistSession = this.settings.persistSession;
    }
    if (this.settings.spawnClaudeCodeProcess !== undefined) {
      opts.spawnClaudeCodeProcess = this.settings.spawnClaudeCodeProcess;
    }
    // hooks is supported in newer SDKs; include it if provided
    if (this.settings.hooks) {
      opts.hooks = this.settings.hooks;
    }
    // The CLI rejects --session-id combined with --resume/--continue unless
    // --fork-session is also set. On multi-turn conversations the provider
    // auto-resumes via the captured session ID (which already IS the custom
    // ID), so only forward sessionId while no resume/continue target exists —
    // or when the user opted into forking (sessionId then names the fork's
    // ID). forkSession and continue may arrive via the sdkOptions escape
    // hatch (merged below, after this decision), so honor the effective
    // values here. (opts.resume already reflects sdkOptions.resume via
    // effectiveResume.)
    // Read the EFFECTIVE fork/continue values (sdkOptions override settings via
    // `??`, so an explicit `sdkOptions.forkSession: false` correctly overrides
    // `settings.forkSession: true`). opts.resume already reflects sdkOptions via
    // effectiveResume. Forward settings.sessionId only when it would NOT conflict
    // with a resume/continue target — i.e. the inverse of the same exclusivity
    // predicate the post-merge drop uses, so the rule has one textual home.
    const effectiveForkSession = sdkOptions?.forkSession ?? this.settings.forkSession;
    const effectiveContinue = sdkOptions?.continue ?? this.settings.continue;
    if (
      this.settings.sessionId !== undefined &&
      !ClaudeCodeLanguageModel.sessionIdConflictsWithResumeOrContinue({
        resumePresent: opts.resume !== undefined,
        continue: effectiveContinue === true,
        forkSession: effectiveForkSession === true,
      })
    ) {
      opts.sessionId = this.settings.sessionId;
    }
    if (this.settings.debug !== undefined) {
      opts.debug = this.settings.debug;
    }
    if (this.settings.debugFile !== undefined) {
      opts.debugFile = this.settings.debugFile;
    }

    const sdkOverrides = sdkOptions
      ? (sdkOptions as Partial<Options> & Record<string, unknown>)
      : undefined;
    const sdkEnv =
      sdkOverrides && typeof sdkOverrides.env === 'object' && sdkOverrides.env !== null
        ? (sdkOverrides.env as Record<string, string | undefined>)
        : undefined;
    const sdkStderr =
      sdkOverrides && typeof sdkOverrides.stderr === 'function'
        ? (sdkOverrides.stderr as (data: string) => void)
        : undefined;
    if (sdkOverrides) {
      const rest = { ...sdkOverrides };
      delete rest.env;
      delete rest.stderr;
      // Skip undefined-valued keys: conditionally-built sdkOptions (e.g.
      // `{ settingSources: maybeSources }` with maybeSources === undefined) must
      // not clobber pinned defaults. On SDK 0.3.x an undefined settingSources
      // loads ALL filesystem settings, silently defeating the isolation default.
      for (const [key, value] of Object.entries(rest)) {
        if (value !== undefined) {
          opts[key] = value;
        }
      }
    }

    this.applyClaudeReasoningProviderOptions(opts, claudeReasoningProviderOptions);

    // Rewind controls are one-shot for this model instance. Apply this AFTER
    // sdkOptions so overrides cannot reintroduce the consumed target or fork.
    if (this.guardedRewindCompleted) {
      opts.resume = effectiveResume;
      delete opts.resumeSessionAt;
      delete opts.resumeDropsTurn;
      delete opts.forkSession;
      delete opts.continue;
      delete opts.sessionId;
    }

    // Resolve all session-id / resume cross-option rules on the FINAL merged
    // options: blank-resume restoration then --session-id exclusivity, in that
    // order. See applySessionResolution for the full rationale.
    this.applySessionResolution(opts, effectiveResume);

    // SDK constraint: fallbackModel must differ from the main model (the SDK
    // throws while building CLI args at query time). Reject early with
    // guidance instead. Mirrors the SDK's naive string equality check.
    if (typeof opts.fallbackModel === 'string' && opts.fallbackModel === opts.model) {
      throw new Error(
        `fallbackModel cannot be the same as the model ('${String(opts.model)}'). Specify a different model for fallbackModel, or remove it.`
      );
    }

    // Wrap stderr callback to also collect data for error reporting
    const userStderrCallback = sdkStderr ?? this.settings.stderr;
    if (stderrCollector || userStderrCallback) {
      opts.stderr = (data: string) => {
        if (stderrCollector) stderrCollector(data);
        if (userStderrCallback) userStderrCallback(data);
      };
    }

    // SDK 0.3.x: Options.env REPLACES the subprocess environment entirely (0.2.x
    // effectively merged with process.env). The provider always constructs the full
    // environment from a sanitizing allowlist so behavior is deterministic.
    // Merge order: allowlisted process env, then settings.env, then sdkOptions.env
    // (user values win; explicit `undefined` removes a variable).
    const mergedEnv: Record<string, string | undefined> = {
      ...getBaseProcessEnv(),
      ...this.settings.env,
      ...sdkEnv,
    };
    // Identify this provider to the SDK (User-Agent) unless already set via
    // process env (inherited above), settings.env, or sdkOptions.env.
    if (!('CLAUDE_AGENT_SDK_CLIENT_APP' in mergedEnv)) {
      mergedEnv.CLAUDE_AGENT_SDK_CLIENT_APP = DEFAULT_CLIENT_APP;
    }
    opts.env = mergedEnv;

    // Native structured outputs (SDK 0.1.45+). The schema is sanitized first:
    // the CLI silently drops structured_output entirely when the schema
    // contains `format` keywords (date-time, email, uri, uuid, ...), so they
    // are stripped client-side with the hint folded into descriptions. This
    // loses nothing: generateObject/streamObject validate against the user's
    // original Zod schema client-side, so .email()/.datetime() enforcement is
    // preserved.
    if (options.responseFormat?.type === 'json' && options.responseFormat.schema) {
      const { schema: sanitizedSchema, strippedFormatPaths } = sanitizeJsonSchemaForOutputFormat(
        options.responseFormat.schema as Record<string, unknown>
      );
      if (strippedFormatPaths.length > 0) {
        this.logger.debug(
          `[claude-code] Stripped unsupported 'format' keywords from outputFormat schema (hints folded into descriptions; client-side Zod validation still enforces them) at: ${strippedFormatPaths.join(', ')}`
        );
      }
      opts.outputFormat = {
        type: 'json_schema',
        schema: sanitizedSchema,
      };
    }

    return opts as Options;
  }

  private handleClaudeCodeError(
    error: unknown,
    messagesPrompt: string,
    collectedStderr?: string
  ): APICallError | LoadAPIKeyError {
    // Already-classified provider errors (e.g. the missing-structured-output
    // failure thrown from result handling) pass through unchanged instead of
    // being re-wrapped with their metadata dropped.
    if (error instanceof APICallError || error instanceof LoadAPIKeyError) {
      return error;
    }

    const rawSdkStderr =
      typeof error === 'object' &&
      error !== null &&
      'stderr' in error &&
      typeof error.stderr === 'string'
        ? error.stderr
        : undefined;
    const cappedSdkStderr = rawSdkStderr !== undefined ? capStderr(rawSdkStderr) : undefined;
    const selectedStderr =
      cappedSdkStderr !== undefined && stderrTail(cappedSdkStderr)
        ? cappedSdkStderr
        : collectedStderr
          ? capStderr(collectedStderr)
          : undefined;
    const stderr = selectedStderr || undefined;
    const tail = stderr ? stderrTail(stderr) : '';
    const appendStderrTail = (message: string): string =>
      tail && !message.includes(STDERR_TAIL_MARKER)
        ? `${message}${STDERR_TAIL_MARKER} ${tail}`
        : message;

    // Handle AbortError from the SDK
    if (isAbortError(error)) {
      // Return the abort reason if available, otherwise the error itself
      throw error;
    }

    // Type guard for error with properties
    const isErrorWithMessage = (err: unknown): err is { message?: string } => {
      return typeof err === 'object' && err !== null && 'message' in err;
    };

    const isErrorWithCode = (
      err: unknown
    ): err is { code?: string; exitCode?: number; stderr?: string } => {
      return typeof err === 'object' && err !== null;
    };

    // Check for authentication errors with improved detection
    const authErrorPatterns = [
      'not logged in',
      'authentication',
      'unauthorized',
      'auth failed',
      'please login',
      'claude login',
      'claude auth login',
      '/login', // CLI returns "Please run /login"
      'invalid api key',
      'oauth_org_not_allowed', // SDK 0.3.x assistant error kind: OAuth org not permitted
    ];
    // Keep stderr matching high-precision so incidental third-party/tool noise
    // cannot misclassify an unrelated CLI process failure as an auth failure.
    const stderrAuthPatterns = [
      'not logged in',
      'not authenticated',
      'auth failed',
      'please login',
      'please run /login',
      'claude login',
      'claude auth login',
      'invalid api key',
      'oauth token revoked',
      'oauth_org_not_allowed',
    ];

    const errorMessage =
      isErrorWithMessage(error) && error.message ? error.message.toLowerCase() : '';
    const stderrMessage = stderr?.toLowerCase() ?? '';

    // Structured kind (SDKAssistantMessageError) propagated from result handling;
    // preferred over substring matching since SDK error text need not contain it.
    const errorKind = getStructuredErrorKind(error);

    const exitCode =
      isErrorWithCode(error) && typeof error.exitCode === 'number' ? error.exitCode : undefined;

    const errorCode = isErrorWithCode(error) && typeof error.code === 'string' ? error.code : '';

    // SDK 0.3.x assistant error kinds: account-state problems (billing hold /
    // billing failure). Non-retryable, and NOT an authentication error —
    // re-authenticating cannot fix these; the account must be fixed in the
    // Anthropic Console. Checked before the auth-substring heuristics so
    // account-state error text mentioning "unauthorized" etc. cannot be
    // misclassified as a credentials problem. Keys on the structured kind
    // only — message text never selects or flips this classification.
    if (errorKind === 'account_on_hold' || errorKind === 'billing_error') {
      const originalMessage =
        isErrorWithMessage(error) && error.message ? error.message : 'Account error';
      const guidance =
        errorKind === 'account_on_hold'
          ? 'Your Anthropic account is on hold, so requests are being rejected. Resolve the hold in the Anthropic Console (https://console.anthropic.com), then retry — signing in again will not fix this.'
          : 'A billing problem on your Anthropic account is blocking requests. Resolve the billing issue in the Anthropic Console (https://console.anthropic.com), then retry — signing in again will not fix this.';
      return createAPICallError({
        message: `${originalMessage}. ${guidance}`,
        code: errorCode || undefined,
        errorKind,
        exitCode,
        stderr,
        promptExcerpt: sliceUnitsWellFormed(messagesPrompt, 200),
        isRetryable: false,
      });
    }

    // SDK 0.3.337+: a turn with auto_mode_unchecked permission denials sets
    // `is_error: true` while `result` carries the assistant's final prose.
    // Short-circuit before auth/timeout substring heuristics so prose
    // mentioning "authentication" or "timeout" cannot misclassify the error.
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { autoModeUnchecked?: unknown }).autoModeUnchecked === true
    ) {
      return createAPICallError({
        message: appendStderrTail(
          isErrorWithMessage(error) && error.message
            ? error.message
            : 'Claude Code CLI ended the turn with unchecked permission denials.'
        ),
        code: errorCode || undefined,
        errorKind,
        exitCode,
        stderr,
        promptExcerpt: sliceUnitsWellFormed(messagesPrompt, 200),
        isRetryable: false,
      });
    }

    const isAuthError =
      errorKind === 'authentication_failed' ||
      errorKind === 'oauth_org_not_allowed' ||
      authErrorPatterns.some((pattern) => errorMessage.includes(pattern)) ||
      stderrAuthPatterns.some((pattern) => stderrMessage.includes(pattern)) ||
      exitCode === 401;

    if (isAuthError) {
      return createAuthenticationError({
        message: appendStderrTail(
          isErrorWithMessage(error) && error.message
            ? error.message
            : 'Authentication failed. Please ensure Claude Code SDK is properly authenticated.'
        ),
        stderr,
        errorKind,
      });
    }

    // Check for timeout errors
    if (
      errorCode === 'ETIMEDOUT' ||
      errorMessage.includes('timeout') ||
      /request timed out|etimedout/i.test(stderr ?? '')
    ) {
      return createTimeoutError({
        message: appendStderrTail(
          isErrorWithMessage(error) && error.message ? error.message : 'Request timed out'
        ),
        stderr,
        promptExcerpt: sliceUnitsWellFormed(messagesPrompt, 200),
        errorKind,
        // Don't specify timeoutMs since we don't know the actual timeout value
        // It's controlled by the consumer via AbortSignal
      });
    }

    // SDK 0.3.x assistant error kinds: API overload / rate limit — transient, safe to retry.
    if (
      errorKind === 'overloaded' ||
      errorKind === 'rate_limit' ||
      errorMessage.includes('overloaded')
    ) {
      return createAPICallError({
        message:
          isErrorWithMessage(error) && error.message
            ? error.message
            : 'Anthropic API is overloaded. Please retry.',
        code: errorCode || undefined,
        errorKind,
        exitCode,
        stderr,
        promptExcerpt: sliceUnitsWellFormed(messagesPrompt, 200),
        isRetryable: true,
      });
    }

    // SDK 0.3.x assistant error kind: requested model does not exist — not retryable.
    if (
      errorKind === 'model_not_found' ||
      errorMessage.includes('model_not_found') ||
      errorMessage.includes('no such model')
    ) {
      const originalMessage =
        isErrorWithMessage(error) && error.message ? error.message : 'Model not found';
      return createAPICallError({
        message: `${originalMessage}. The requested model was not found. Verify the model id passed to the provider (e.g. 'fable', 'opus', 'sonnet', 'haiku', or a full model name) and that your account has access to it.`,
        code: errorCode || undefined,
        errorKind,
        exitCode,
        stderr,
        promptExcerpt: sliceUnitsWellFormed(messagesPrompt, 200),
        isRetryable: false,
      });
    }

    // Create general API call error with appropriate retry flag
    const isRetryable =
      errorCode === 'ENOENT' ||
      errorCode === 'ECONNREFUSED' ||
      errorCode === 'ETIMEDOUT' ||
      errorCode === 'ECONNRESET';

    return createAPICallError({
      message: isErrorWithMessage(error) && error.message ? error.message : 'Claude Code SDK error',
      code: errorCode || undefined,
      errorKind,
      exitCode: exitCode,
      stderr,
      promptExcerpt: sliceUnitsWellFormed(messagesPrompt, 200),
      isRetryable,
    });
  }

  private completeGuardedRewind(
    options: Options,
    result: Extract<SDKMessage, { type: 'result' }>
  ): void {
    // Init messages and failed/rejected requests do not establish success.
    // Keep state on the instance instead of mutating shared caller settings.
    if (
      result.subtype === 'success' &&
      !result.is_error &&
      options.resumeSessionAt &&
      options.resumeDropsTurn
    ) {
      this.guardedRewindCompleted = true;
    }
  }

  private setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
    const warning = validateSessionId(sessionId);
    if (warning) {
      this.logger.warn(`Claude Code Session: ${warning}`);
    }
  }

  private logMcpConnectionIssues(
    mcpServers: Array<{ name?: string; status?: string; error?: string }> | undefined
  ): void {
    if (!Array.isArray(mcpServers) || mcpServers.length === 0) {
      return;
    }

    const serversNeedingAttention = mcpServers.filter((server) => {
      const status = typeof server.status === 'string' ? server.status.toLowerCase() : '';
      return status === 'failed' || status === 'needs-auth';
    });

    if (serversNeedingAttention.length === 0) {
      return;
    }

    const details = serversNeedingAttention
      .map((server) => {
        const name =
          typeof server.name === 'string' && server.name.trim().length > 0
            ? server.name
            : '<unknown>';
        const status =
          typeof server.status === 'string' && server.status.trim().length > 0
            ? server.status
            : 'unknown';
        const error =
          typeof server.error === 'string' && server.error.trim().length > 0
            ? ` (${server.error})`
            : '';
        return `${name}:${status}${error}`;
      })
      .join(', ');

    this.logger.warn(`[claude-code] MCP servers not connected: ${details}`);
  }

  /**
   * Handles SDK 0.3.x system messages other than 'init', shared by doGenerate
   * and doStream:
   * - 'api_retry' is counted into providerMetadata (`apiRetries`) and debug-logged.
   * - 'permission_denied' is warn-logged and recorded into providerMetadata
   *   (`permissionDenials`); without this a denial is invisible until the
   *   model talks about it.
   * - 'model_refusal_fallback' is debug-logged (the superseding assistant
   *   message is handled by the text-dedup guard in the message loops).
   * - 'thinking_tokens' deltas are accumulated into providerMetadata
   *   (`estimatedThinkingTokens`); the estimate is explicitly not the
   *   authoritative billed output tokens, so it is surfaced as metadata
   *   instead of feeding `usage.outputTokens.reasoning`.
   * - 'session_writes_lost' is warn-logged (see {@link warnSessionWritesLost}
   *   for why it is not in providerMetadata).
   * - The subtypes in {@link INFORMATIONAL_SYSTEM_SUBTYPES} are intentionally
   *   informational and only debug-logged.
   */
  private handleSystemMessage(
    message: SDKSystemMessageVariant,
    tracking: RequestMetadataTracking,
    onRetractedUuids?: (uuids: string[]) => void
  ): void {
    switch (message.subtype) {
      case 'api_retry':
        tracking.apiRetries += 1;
        this.logger.debug(
          `[claude-code] API retry ${message.attempt}/${message.max_retries} in ${message.retry_delay_ms}ms - Status: ${message.error_status ?? 'unknown'}, Error: ${message.error}`
        );
        break;
      case 'permission_denied': {
        const reason = message.decision_reason ?? message.message;
        const raw = toJsonSafeValue(message);
        tracking.permissionDenials.push({
          toolName: message.tool_name,
          toolUseId: message.tool_use_id,
          ...(message.agent_id !== undefined && { agentId: message.agent_id }),
          ...(message.decision_reason_type !== undefined && {
            decisionReasonType: message.decision_reason_type,
          }),
          ...(reason !== undefined && { reason }),
          ...(raw !== undefined && { raw }),
        });
        this.logger.warn(
          `[claude-code] Permission denied - Tool: ${message.tool_name}${reason ? `, Reason: ${reason}` : ''}`
        );
        break;
      }
      case 'task_started':
        this.trackTaskEvent(
          {
            subtype: 'task_started',
            taskId: message.task_id,
            ...(message.tool_use_id !== undefined && { toolUseId: message.tool_use_id }),
            description: message.description,
            ...(message.subagent_type !== undefined && { subagentType: message.subagent_type }),
            ...(message.task_type !== undefined && { taskType: message.task_type }),
            ...(message.workflow_name !== undefined && { workflowName: message.workflow_name }),
            ...(message.prompt !== undefined && { prompt: message.prompt }),
            ...(message.skip_transcript !== undefined && {
              skipTranscript: message.skip_transcript,
            }),
            uuid: message.uuid,
            sessionId: message.session_id,
            raw: message,
          },
          tracking
        );
        this.logger.debug(`[claude-code] Task started - ID: ${message.task_id}`);
        break;
      case 'task_progress':
        this.trackTaskEvent(
          {
            subtype: 'task_progress',
            taskId: message.task_id,
            ...(message.tool_use_id !== undefined && { toolUseId: message.tool_use_id }),
            description: message.description,
            ...(message.subagent_type !== undefined && { subagentType: message.subagent_type }),
            usage: message.usage,
            ...(message.last_tool_name !== undefined && { lastToolName: message.last_tool_name }),
            ...(message.summary !== undefined && { summary: message.summary }),
            uuid: message.uuid,
            sessionId: message.session_id,
            raw: message,
          },
          tracking
        );
        this.logger.debug(`[claude-code] Task progress - ID: ${message.task_id}`);
        break;
      case 'task_updated':
        this.trackTaskEvent(
          {
            subtype: 'task_updated',
            taskId: message.task_id,
            patch: message.patch,
            uuid: message.uuid,
            sessionId: message.session_id,
            raw: message,
          },
          tracking
        );
        this.logger.debug(`[claude-code] Task updated - ID: ${message.task_id}`);
        break;
      case 'task_notification':
        this.trackTaskEvent(
          {
            subtype: 'task_notification',
            taskId: message.task_id,
            ...(message.tool_use_id !== undefined && { toolUseId: message.tool_use_id }),
            status: message.status,
            outputFile: message.output_file,
            summary: message.summary,
            ...(message.usage !== undefined && { usage: message.usage }),
            ...(message.skip_transcript !== undefined && {
              skipTranscript: message.skip_transcript,
            }),
            uuid: message.uuid,
            sessionId: message.session_id,
            raw: message,
          },
          tracking
        );
        this.logger.debug(
          `[claude-code] Task notification - ID: ${message.task_id}, Status: ${message.status}`
        );
        break;
      case 'hook_started':
        this.trackHookEvent(
          {
            subtype: 'hook_started',
            hookId: message.hook_id,
            hookName: message.hook_name,
            hookEvent: message.hook_event,
            uuid: message.uuid,
            sessionId: message.session_id,
            raw: message,
          },
          tracking
        );
        this.logger.debug(
          `[claude-code] Hook started - ID: ${message.hook_id}, Event: ${message.hook_event}`
        );
        break;
      case 'hook_progress':
        this.trackHookEvent(
          {
            subtype: 'hook_progress',
            hookId: message.hook_id,
            hookName: message.hook_name,
            hookEvent: message.hook_event,
            stdout: message.stdout,
            stderr: message.stderr,
            output: message.output,
            uuid: message.uuid,
            sessionId: message.session_id,
            raw: message,
          },
          tracking
        );
        this.logger.debug(
          `[claude-code] Hook progress - ID: ${message.hook_id}, Event: ${message.hook_event}`
        );
        break;
      case 'hook_response':
        this.trackHookEvent(
          {
            subtype: 'hook_response',
            hookId: message.hook_id,
            hookName: message.hook_name,
            hookEvent: message.hook_event,
            output: message.output,
            stdout: message.stdout,
            stderr: message.stderr,
            ...(message.exit_code !== undefined && { exitCode: message.exit_code }),
            outcome: message.outcome,
            uuid: message.uuid,
            sessionId: message.session_id,
            raw: message,
          },
          tracking
        );
        this.logger.debug(
          `[claude-code] Hook response - ID: ${message.hook_id}, Outcome: ${message.outcome}`
        );
        break;
      case 'mirror_error': {
        // SessionStore.append() failed after retries and the transcript batch
        // was DROPPED. Not informational: the response still succeeds, so warn
        // and record it in providerMetadata so sessionStore consumers can
        // detect the gap instead of trusting a silently-incomplete mirror.
        const mirrorError = (message as { error?: string }).error ?? 'unknown error';
        const mirrorSessionId =
          (message as { key?: { sessionId?: string } }).key?.sessionId ??
          (message as { session_id?: string }).session_id ??
          'unknown';
        tracking.mirrorErrors.push({ error: mirrorError, sessionId: mirrorSessionId });
        this.logger.warn(
          `[claude-code] SessionStore mirror error (transcript batch dropped) - Session: ${mirrorSessionId}, Error: ${mirrorError}`
        );
        break;
      }
      case 'session_writes_lost':
        // Defensive: normally arrives after the result message (handled by the
        // post-result drain), but warn here if it arrives early.
        this.warnSessionWritesLost(message);
        break;
      case 'model_refusal_fallback': {
        this.logger.debug(
          `[claude-code] Model refusal fallback - ${message.original_model} -> ${message.fallback_model} (direction: ${message.direction})`
        );
        // The end-of-turn notice carries retracted_message_uuids - the
        // complete, resolution-time eviction record for the turn (including
        // tombstoned tool_result frames the per-message `supersedes` may not
        // have named). Replay it through the caller's eviction routine;
        // eviction is idempotent so already-retracted uuids are a no-op.
        const retractedUuids = (message as { retracted_message_uuids?: string[] })
          .retracted_message_uuids;
        if (onRetractedUuids && retractedUuids && retractedUuids.length > 0) {
          this.logger.debug(
            `[claude-code] Refusal fallback retracts ${retractedUuids.length} message uuid(s)`
          );
          onRetractedUuids(retractedUuids);
        }
        break;
      }
      case 'thinking_tokens':
        // `estimated_tokens` is a running total for the current thinking block
        // only, so accumulate the per-frame delta to cover multi-block requests.
        tracking.estimatedThinkingTokens += message.estimated_tokens_delta;
        this.logger.debug(
          `[claude-code] Thinking tokens estimate - block total: ${message.estimated_tokens}, delta: ${message.estimated_tokens_delta}, accumulated: ${tracking.estimatedThinkingTokens}`
        );
        break;
      default:
        if (INFORMATIONAL_SYSTEM_SUBTYPES.has(message.subtype)) {
          this.logger.debug(
            `[claude-code] Ignoring informational system message: ${message.subtype}`
          );
        } else {
          this.logger.debug(`[claude-code] Unhandled system message subtype: ${message.subtype}`);
        }
        break;
    }
  }

  /**
   * Warn-logs a `session_writes_lost` system message (SDK 0.3.317+): a full
   * disk or disk quota kept the CLI from saving the session transcript or
   * `~/.claude.json`, so resuming a listed session may miss part of its
   * conversation.
   *
   * The CLI sends it after the last result, as it exits. The response is
   * already finished by then, so it cannot be recorded in providerMetadata
   * (unlike `mirror_error`), and the provider only sees it while the
   * post-result drain is reading (see {@link drainPromptSuggestion}). The raw
   * message also reaches `onSdkMessage` there. The drain closes the SDK
   * iterator at the first `prompt_suggestion`, so a `session_writes_lost`
   * that follows a suggestion is not read; Claude Code's stderr line is then
   * the only report.
   */
  private warnSessionWritesLost(
    message: Extract<SDKSystemMessageVariant, { subtype: 'session_writes_lost' }>
  ): void {
    const lost =
      Array.isArray(message.lost) && message.lost.length > 0 ? message.lost.join(', ') : 'unknown';
    const sessions =
      Array.isArray(message.transcript_session_ids) && message.transcript_session_ids.length > 0
        ? `, Transcript sessions: ${message.transcript_session_ids.join(', ')}`
        : '';
    this.logger.warn(
      `[claude-code] Session writes lost (${message.error_code}) - Not saved: ${lost}${sessions}`
    );
  }

  private buildResultError(
    message: Extract<SDKMessage, { type: 'result' }>,
    lastAssistantErrorKind?: string
  ): Error {
    const uncheckedDenials =
      'permission_denials' in message && Array.isArray(message.permission_denials)
        ? message.permission_denials.filter(
            (denial): denial is typeof denial & { auto_mode_unchecked: string } =>
              typeof denial.auto_mode_unchecked === 'string'
          )
        : [];
    if (uncheckedDenials.length > 0) {
      const reasons = new Set(uncheckedDenials.map((d) => d.auto_mode_unchecked));
      const summary = [...reasons].join(', ');
      // 'nobody_to_ask' is reported outside auto mode. A turn can include
      // several reasons, so avoid attributing every denial to that mode.
      const denialMessage = reasons.has('nobody_to_ask')
        ? `Claude Code CLI ended the turn with ${uncheckedDenials.length} permission denial(s) (${summary}). Claude Code could not request a required approval.`
        : `Claude Code CLI ended the turn with ${uncheckedDenials.length} unchecked auto-mode permission denial(s) (${summary}).`;
      return Object.assign(new Error(denialMessage), {
        exitCode: 1,
        errorKind: lastAssistantErrorKind,
        autoModeUnchecked: true,
      });
    }

    const resultText =
      'result' in message && typeof message.result === 'string' ? message.result : undefined;
    const errorsText =
      'errors' in message && Array.isArray(message.errors)
        ? message.errors.filter((e: unknown): e is string => typeof e === 'string').join('; ')
        : '';
    const errorMessage = resultText ?? (errorsText || 'Claude Code CLI returned an error');
    return Object.assign(new Error(errorMessage), {
      exitCode: 1,
      errorKind: lastAssistantErrorKind,
    });
  }

  /**
   * Merges the result message's `permission_denials` list into the tracked
   * denials. PreToolUse-hook denies bypass canUseTool and emit no
   * `permission_denied` system event (per the SDK docs on
   * SDKPermissionDeniedMessage), so the result list is the only place they
   * surface. Entries already recorded from stream-time events are deduped by
   * `tool_use_id`.
   */
  private mergeResultPermissionDenials(
    message: { permission_denials?: ResultPermissionDenialRecord[] },
    tracking: RequestMetadataTracking
  ): void {
    for (const denial of message.permission_denials ?? []) {
      const alreadyTracked = tracking.permissionDenials.some(
        (d) => d.toolUseId !== undefined && d.toolUseId === denial.tool_use_id
      );
      if (alreadyTracked) {
        continue;
      }

      const agentId =
        typeof denial.agent_id === 'string'
          ? denial.agent_id
          : typeof denial.agentId === 'string'
            ? denial.agentId
            : undefined;
      const decisionReasonType =
        typeof denial.decision_reason_type === 'string'
          ? denial.decision_reason_type
          : typeof denial.decisionReasonType === 'string'
            ? denial.decisionReasonType
            : undefined;
      const reason =
        typeof denial.decision_reason === 'string'
          ? denial.decision_reason
          : typeof denial.reason === 'string'
            ? denial.reason
            : typeof denial.message === 'string'
              ? denial.message
              : undefined;
      const raw = toJsonSafeValue(denial);

      tracking.permissionDenials.push({
        toolName: denial.tool_name,
        toolUseId: denial.tool_use_id,
        ...(agentId !== undefined && { agentId }),
        ...(decisionReasonType !== undefined && { decisionReasonType }),
        ...(reason !== undefined && { reason }),
        ...(raw !== undefined && { raw }),
      });
    }
  }

  /**
   * Bounded post-result drain for the `prompt_suggestion` message
   * (promptSuggestions: true), shared by doGenerate and doStream. The
   * suggestion arrives AFTER the result message; the SDK emits at most one
   * per turn, so stop once it is delivered, and a timeout closes the
   * iterator (tearing down the subprocess) if the CLI lingers after the
   * result without emitting one. Drained messages still pass through the
   * generic raw SDK callback before prompt-specific handling.
   */
  private async drainPromptSuggestion(
    iterator: AsyncIterator<SDKMessage>,
    onPromptSuggestion?: (suggestion: string) => void
  ): Promise<void> {
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drainTimeout = new Promise<'timeout'>((resolve) => {
      drainTimer = setTimeout(
        () => resolve('timeout'),
        ClaudeCodeLanguageModel.PROMPT_SUGGESTION_DRAIN_TIMEOUT_MS
      );
      (drainTimer as { unref?: () => void }).unref?.();
    });
    try {
      while (true) {
        const winner = await Promise.race([iterator.next(), drainTimeout]);
        if (winner === 'timeout') {
          this.logger.debug('[claude-code] Post-result drain timed out; closing SDK iterator');
          // Fire-and-forget: return() may not settle while the subprocess is
          // wedged, and the response has already been produced.
          void iterator.return?.().catch(() => {});
          break;
        }
        if (winner.done) {
          break;
        }
        const trailingMessage = winner.value;
        this.logger.debug(`[claude-code] Post-result message type: ${trailingMessage.type}`);
        this.invokeSdkMessageCallback(trailingMessage);
        if (
          trailingMessage.type === 'system' &&
          trailingMessage.subtype === 'session_writes_lost'
        ) {
          this.warnSessionWritesLost(trailingMessage);
        }
        if (trailingMessage.type === 'prompt_suggestion') {
          onPromptSuggestion?.(trailingMessage.suggestion);
          // At most one prompt_suggestion per turn (SDK contract).
          void iterator.return?.().catch(() => {});
          break;
        }
      }
    } catch (drainError: unknown) {
      // Never fail the (already produced) response over post-result drain issues.
      this.logger.debug(
        `[claude-code] Error draining post-result messages: ${drainError instanceof Error ? drainError.message : String(drainError)}`
      );
    } finally {
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
      }
    }
  }

  async doGenerate(options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
    this.logger.debug(`[claude-code] Starting doGenerate request with model: ${this.modelId}`);
    this.logger.debug(`[claude-code] Response format: ${options.responseFormat?.type ?? 'none'}`);

    const {
      messagesPrompt,
      warnings: messageWarnings,
      streamingContentParts,
      hasImageParts,
    } = convertToClaudeCodeMessages(options.prompt, this.settings.allowSlashCommands);

    this.logger.debug(
      `[claude-code] Converted ${options.prompt.length} messages, hasImageParts: ${hasImageParts}`
    );

    const abortController = new AbortController();
    let abortListener: (() => void) | undefined;
    if (options.abortSignal?.aborted) {
      // Propagate already-aborted state immediately with original reason
      abortController.abort(options.abortSignal.reason);
    }

    // Collect stderr for error reporting (SDK may not include it in errors)
    let collectedStderr = '';
    const stderrCollector = (data: string) => {
      collectedStderr += data;
      collectedStderr = capStderr(collectedStderr);
    };

    const sdkOptions = this.getSanitizedSdkOptions();
    const effectiveResume = this.getEffectiveResume(sdkOptions);
    // createQueryOptions can throw (e.g. fallbackModel === model); attach the
    // abort listener only AFTER it succeeds so an early throw cannot leave a
    // listener on a long-lived caller AbortSignal.
    const queryOptions = this.createQueryOptions(
      abortController,
      options,
      stderrCollector,
      sdkOptions,
      effectiveResume
    );
    if (options.abortSignal && !options.abortSignal.aborted) {
      abortListener = () => abortController.abort(options.abortSignal?.reason);
      options.abortSignal.addEventListener('abort', abortListener, { once: true });
    }

    let text = '';
    // Ordered, uuid-tagged content segments (text, thinking, tool parts) in
    // arrival order, so refusal-fallback `supersedes` retractions can drop
    // already-collected content instead of duplicating it, and so tool parts
    // interleave with text/reasoning in the final content array.
    const contentSegments: GenerateContentSegment[] = [];
    const joinTextSegments = () =>
      contentSegments
        .filter((segment) => segment.kind === 'text')
        .map((segment) => segment.text)
        .join('');
    // Root-scope text for JSON recovery: a subagent's text is never the root
    // answer (#202).
    const joinRootTextSegments = (segments: GenerateContentSegment[]) =>
      segments
        .filter((segment) => segment.kind === 'text' && !segment.subagent)
        .map((segment) => (segment as { text: string }).text)
        .join('');
    // Root text of the final assistant turn only: segments after the last root
    // user-message-derived segment (tool-result/tool-error). Mirrors doStream's
    // per-scope accumulator reset on user messages, so JSON recovery in
    // multi-turn tool runs is not defeated by earlier-turn chatter, and a
    // subagent's tool result does not end the root turn.
    const joinFinalTurnTextSegments = () => {
      let start = 0;
      for (let i = 0; i < contentSegments.length; i++) {
        const segment = contentSegments[i];
        if (
          (segment?.kind === 'tool-result' || segment?.kind === 'tool-error') &&
          !segment.subagent
        ) {
          start = i + 1;
        }
      }
      return joinRootTextSegments(contentSegments.slice(start));
    };
    // Known tools by ID so tool_result/tool_error blocks can resolve the tool
    // name and parent context (mirrors doStream's toolStates).
    const knownTools = new Map<string, { name: string; parentToolCallId: string | null }>();
    // IDs of the CLI's internal StructuredOutput tool calls (JSON mode). Their
    // tool_use blocks are suppressed, so their tool_result/tool_error frames
    // (acceptance or schema rejection) must be suppressed too rather than
    // synthesized as unknown-tool calls.
    const internalStructuredOutputToolIds = new Set<string>();
    // Tool call IDs whose tool-call segment was retracted by a refusal-fallback
    // `supersedes` message. Late tool_result/tool_error frames for these IDs
    // are dropped: their call no longer exists in content, so emitting them
    // would create an orphan that makes AI SDK core's asContent() throw
    // ('Tool call ${id} not found.').
    const retractedToolIds = new Set<string>();
    // evictBuffered: the doGenerate half of the shared retraction policy (P1-P5,
    // see computeRetractedToolCallIds). MECHANISM = splice an ordered, uniform
    // contentSegments array, so retracted entries are removed entirely and the
    // surviving order is exact. Its parallel is doStream's evictLive, which can
    // only drop pending live state. Idempotent: re-evicting an already-removed
    // uuid is a no-op, so supersedes + model_refusal_fallback compose safely (P1).
    const evictBuffered = (retracted: Set<string>): void => {
      if (retracted.size === 0) return;
      // P2/P3 policy: derive tombstoned tool ids from tool-CALL own-uuid AND
      // tool-result/error OWN-uuid membership (a result frame may be named
      // directly even when its tool_use was not retracted).
      const retractedToolCallIds = computeRetractedToolCallIds(
        retracted,
        contentSegments
          .filter(
            (segment) =>
              segment.kind === 'tool-call' ||
              segment.kind === 'tool-result' ||
              segment.kind === 'tool-error'
          )
          .map((segment) => ({
            toolCallId: (segment as { toolCallId: string }).toolCallId,
            uuid: segment.uuid,
          }))
      );
      // P3/P4: a retracted Task must not remain "active" (it would pollute
      // getFallbackParentId with a dangling parent), and late results for
      // retracted IDs must be dropped (tombstone) rather than re-paired.
      for (const toolCallId of retractedToolCallIds) {
        retractedToolIds.add(toolCallId);
        knownTools.delete(toolCallId);
        activeTaskTools.delete(toolCallId);
      }
      for (let i = contentSegments.length - 1; i >= 0; i--) {
        const segment = contentSegments[i];
        if (segment === undefined) continue;
        const segmentUuid = 'uuid' in segment ? segment.uuid : undefined;
        const retractsSegment =
          (segmentUuid !== undefined && retracted.has(segmentUuid)) ||
          ((segment.kind === 'tool-result' || segment.kind === 'tool-error') &&
            retractedToolCallIds.has(segment.toolCallId));
        if (retractsSegment) {
          contentSegments.splice(i, 1);
        }
      }
    };
    // Track active Task tools for subagent hierarchy (mirrors doStream).
    // Using a Map instead of stack to correctly handle parallel agents
    const activeTaskTools = new Map<string, { startTime: number }>();

    // Helper to get fallback parent - only returns a parent when exactly ONE Task is active
    // This prevents incorrect grouping when parallel agents run simultaneously
    const getFallbackParentId = (): string | null => {
      if (activeTaskTools.size === 1) {
        return activeTaskTools.keys().next().value ?? null;
      }
      return null;
    };
    let structuredOutput: unknown | undefined;
    let receivedResultMessage = false;
    let usage: LanguageModelV4Usage = createEmptyUsage();
    let finishReason: LanguageModelV4FinishReason = { unified: 'stop', raw: undefined };
    let wasTruncated = false;
    let costUsd: number | undefined;
    let durationMs: number | undefined;
    let modelUsage: Record<string, unknown> | undefined;
    let ttftMs: number | undefined;
    let ttftStreamMs: number | undefined;
    let timeToRequestMs: number | undefined;
    let warmSpareClaimed: boolean | undefined;
    let terminalReason: string | undefined;
    // SDK 0.3.x informational counters surfaced in providerMetadata
    const metadataTracking: RequestMetadataTracking = {
      apiRetries: 0,
      permissionDenials: [],
      mirrorErrors: [],
      estimatedThinkingTokens: 0,
      taskEvents: [],
      hookEvents: [],
    };
    const warnings: SharedV4Warning[] = this.generateAllWarnings(
      options,
      messagesPrompt,
      queryOptions,
      sdkOptions
    );

    // Add warnings from message conversion
    if (messageWarnings) {
      messageWarnings.forEach((warning) => {
        warnings.push({
          type: 'other',
          message: warning,
        });
      });
    }

    const modeSetting = this.settings.streamingInput ?? 'auto';
    const effectiveCanUseTool = sdkOptions?.canUseTool ?? this.settings.canUseTool;
    const effectivePermissionPromptToolName =
      sdkOptions?.permissionPromptToolName ?? this.settings.permissionPromptToolName;
    const wantsStreamInput =
      modeSetting === 'always' ||
      (modeSetting === 'auto' && (!!effectiveCanUseTool || hasImageParts));

    if (!wantsStreamInput && hasImageParts) {
      warnings.push({
        type: 'other',
        message: STREAMING_FEATURE_WARNING,
      });
    }

    let done = () => {};
    const outputStreamEnded = new Promise((resolve) => {
      done = () => resolve(undefined);
    });
    try {
      if (effectiveCanUseTool && effectivePermissionPromptToolName) {
        throw new Error(
          "canUseTool requires streamingInput mode ('auto' or 'always') and cannot be used with permissionPromptToolName (SDK constraint). Set streamingInput: 'auto' (or 'always') and remove permissionPromptToolName, or remove canUseTool."
        );
      }
      // hold input stream open until results
      // see: https://github.com/anthropics/claude-code/issues/4775
      // Re-validated against SDK 0.3.170 on 2026-06-09: kept as defensive workaround.
      const sdkPrompt = wantsStreamInput
        ? toAsyncIterablePrompt(
            messagesPrompt,
            outputStreamEnded,
            effectiveResume,
            streamingContentParts,
            this.settings.onStreamStart,
            this.logger
          )
        : messagesPrompt;

      this.logger.debug(
        `[claude-code] Executing query with streamingInput: ${wantsStreamInput}, session: ${effectiveResume ?? 'new'}`
      );

      const response = query({
        prompt: sdkPrompt,
        options: queryOptions,
      });

      // Expose the raw SDK Query and the safe controller wrapper for runtime controls.
      this.notifyQueryCreated(response);

      let lastAssistantErrorKind: string | undefined;
      // for-await's implicit cleanup AWAITS iterator.return(), which never
      // settles when the CLI is wedged mid-await after the result (the exact
      // case the bounded prompt-suggestion drain exists for). Iterate via a
      // wrapper whose return() detaches fire-and-forget so `break` can never
      // block generateText on a lingering subprocess.
      const sdkIterator = response[Symbol.asyncIterator]();
      const detachableResponse: AsyncIterable<SDKMessage> = {
        [Symbol.asyncIterator]: () => ({
          next: () => sdkIterator.next(),
          return: () => {
            void sdkIterator.return?.().catch(() => {});
            return Promise.resolve({ done: true as const, value: undefined });
          },
        }),
      };
      for await (const message of detachableResponse) {
        this.logger.debug(`[claude-code] Received message type: ${message.type}`);
        this.invokeSdkMessageCallback(message);
        if (message.type === 'assistant') {
          // SDK 0.3.x delivers API error kinds (e.g. 'overloaded',
          // 'model_not_found') as a structured field on assistant messages.
          if (typeof message.error === 'string') {
            lastAssistantErrorKind = message.error;
          }
          // Refusal-fallback replacement (SDK 0.3.x): drop retracted segments
          // (text, thinking, AND tool calls) so superseded content is not
          // duplicated in the final output. Tool results/errors whose call was
          // retracted are dropped too so they don't survive as orphans. (P5: the
          // trigger ignores this message's own text — see applySupersede.)
          // doGenerate uses the 'truthy' guard to match af38c07's original
          // `message.supersedes && message.supersedes.length > 0` semantics.
          applySupersede(message, evictBuffered, this.logger, 'truthy');

          const messageUuid = typeof message.uuid === 'string' ? message.uuid : undefined;
          // Extract parent_tool_use_id from SDK message - this is the authoritative source
          // SDK provides this field when tool is executed within a subagent context
          const sdkParentToolUseId = (message as { parent_tool_use_id?: string | null })
            .parent_tool_use_id;
          const content = message.message.content;

          // Walk content blocks in document order so text, thinking, and
          // tool_use parts interleave in the final content array exactly as
          // the model produced them.
          if (Array.isArray(content)) {
            for (const block of content) {
              if (!isContentBlock(block)) continue;
              if (block.type === 'text' && typeof block.text === 'string') {
                if (block.text.length > 0) {
                  contentSegments.push({
                    kind: 'text',
                    ...(messageUuid !== undefined && { uuid: messageUuid }),
                    ...((sdkParentToolUseId ?? null) !== null && { subagent: true as const }),
                    text: block.text,
                  });
                }
              } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
                contentSegments.push({
                  kind: 'reasoning',
                  ...(messageUuid !== undefined && { uuid: messageUuid }),
                  text: block.thinking,
                });
              } else if (block.type === 'tool_use') {
                const [tool] = this.extractToolUses([block]);
                if (!tool) continue;
                if (isInternalStructuredOutputTool(tool.name, options)) {
                  internalStructuredOutputToolIds.add(tool.id);
                  continue;
                }
                // Prefer SDK message-level parent (works for parallel agents)
                // Fall back to content-level parent, then timing-based inference
                // Task tools never have a parent (they're top-level)
                const parentToolCallId = isSubagentToolName(tool.name)
                  ? null
                  : resolveToolParentId(
                      sdkParentToolUseId,
                      tool.parentToolUseId,
                      getFallbackParentId
                    );
                this.logger.debug(
                  `[claude-code] Tool use detected - Tool: ${tool.name}, ID: ${tool.id}, SDK parent: ${sdkParentToolUseId}, resolved parent: ${parentToolCallId}`
                );
                knownTools.set(tool.id, { name: tool.name, parentToolCallId });
                // Track Task tools as active so nested tools can reference them as parent
                if (isSubagentToolName(tool.name)) {
                  activeTaskTools.set(tool.id, { startTime: Date.now() });
                }
                contentSegments.push({
                  kind: 'tool-call',
                  ...(messageUuid !== undefined && { uuid: messageUuid }),
                  toolCallId: tool.id,
                  part: this.buildToolCallPart(
                    tool.id,
                    tool.name,
                    this.serializeToolInput(tool.input),
                    parentToolCallId
                  ),
                });
              }
            }
          }
          text = joinTextSegments();
        } else if (message.type === 'user') {
          if (!message.message?.content) {
            this.logger.warn(
              `[claude-code] Unexpected user message structure: missing content field. Message type: ${message.type}. This may indicate an SDK protocol violation.`
            );
            continue;
          }

          // Extract parent_tool_use_id from SDK message for late-arriving tool results
          const sdkParentToolUseIdForResults = (message as { parent_tool_use_id?: string | null })
            .parent_tool_use_id;
          // tool_result/tool_error frames are their own normalized SDK messages
          // with their own uuid; tag segments with it so a refusal-fallback
          // retraction that names the tool_result uuid DIRECTLY (per the SDK,
          // retracted_message_uuids can include tombstoned tool_results) evicts
          // them even when the originating tool_use was not itself retracted.
          const resultMessageUuid =
            typeof (message as { uuid?: unknown }).uuid === 'string'
              ? (message as { uuid: string }).uuid
              : undefined;

          const content = message.message.content;
          for (const result of this.extractToolResults(content)) {
            if (this.isRetractedToolFrame(result.id, retractedToolIds, 'result')) {
              continue;
            }
            if (internalStructuredOutputToolIds.has(result.id)) {
              continue;
            }
            const known = knownTools.get(result.id);
            const toolName =
              result.name ?? known?.name ?? ClaudeCodeLanguageModel.UNKNOWN_TOOL_NAME;

            this.logger.debug(
              `[claude-code] Tool result received - Tool: ${toolName}, ID: ${result.id}`
            );

            let parentToolCallId: string | null;
            if (known) {
              known.name = toolName;
              parentToolCallId = known.parentToolCallId;
            } else {
              this.logger.warn(
                `[claude-code] Received tool result for unknown tool ID: ${result.id}`
              );
              // Use SDK parent if available, otherwise fall back to timing-based inference
              parentToolCallId = isSubagentToolName(toolName)
                ? null
                : resolveToolParentId(sdkParentToolUseIdForResults, undefined, getFallbackParentId);
              knownTools.set(result.id, { name: toolName, parentToolCallId });
              // Synthesize the tool-call part to preserve call/result pairing
              // when no prior tool_use block was seen (mirrors doStream).
              contentSegments.push({
                kind: 'tool-call',
                toolCallId: result.id,
                part: this.buildToolCallPart(result.id, toolName, '', parentToolCallId),
              });
            }

            // Remove Task tools from active set when they complete
            if (isSubagentToolName(toolName)) {
              activeTaskTools.delete(result.id);
            }

            contentSegments.push({
              kind: 'tool-result',
              ...(resultMessageUuid !== undefined && { uuid: resultMessageUuid }),
              ...((sdkParentToolUseIdForResults ?? null) !== null && { subagent: true as const }),
              toolCallId: result.id,
              part: this.buildToolResultPart(
                result.id,
                toolName,
                result.result,
                result.isError,
                parentToolCallId
              ),
            });
          }
          // Handle tool errors
          for (const error of this.extractToolErrors(content)) {
            if (this.isRetractedToolFrame(error.id, retractedToolIds, 'error')) {
              continue;
            }
            if (internalStructuredOutputToolIds.has(error.id)) {
              continue;
            }
            const known = knownTools.get(error.id);
            const toolName = error.name ?? known?.name ?? ClaudeCodeLanguageModel.UNKNOWN_TOOL_NAME;

            this.logger.debug(
              `[claude-code] Tool error received - Tool: ${toolName}, ID: ${error.id}`
            );

            let parentToolCallId: string | null;
            if (known) {
              known.name = toolName;
              parentToolCallId = known.parentToolCallId;
            } else {
              this.logger.warn(
                `[claude-code] Received tool error for unknown tool ID: ${error.id}`
              );
              // Use SDK parent if available, otherwise fall back to timing-based inference
              parentToolCallId = isSubagentToolName(toolName)
                ? null
                : resolveToolParentId(sdkParentToolUseIdForResults, undefined, getFallbackParentId);
              knownTools.set(error.id, { name: toolName, parentToolCallId });
              // Ensure a tool-call part precedes the errored tool-result (mirrors doStream)
              contentSegments.push({
                kind: 'tool-call',
                toolCallId: error.id,
                part: this.buildToolCallPart(error.id, toolName, '', parentToolCallId),
              });
            }

            // Remove Task tools from active set when they error
            if (isSubagentToolName(toolName)) {
              activeTaskTools.delete(error.id);
            }

            contentSegments.push({
              kind: 'tool-error',
              ...(resultMessageUuid !== undefined && { uuid: resultMessageUuid }),
              ...((sdkParentToolUseIdForResults ?? null) !== null && { subagent: true as const }),
              toolCallId: error.id,
              part: this.buildErroredToolResultPart(
                error.id,
                toolName,
                error.error,
                parentToolCallId
              ),
            });
          }
        } else if (message.type === 'result') {
          done();
          receivedResultMessage = true;
          this.setSessionId(message.session_id);
          this.completeGuardedRewind(queryOptions, message);
          costUsd = message.total_cost_usd;
          durationMs = message.duration_ms;
          modelUsage = message.modelUsage;
          // SDK 0.3.x timing metadata (only present on SDKResultSuccess)
          if ('ttft_ms' in message) {
            ttftMs = message.ttft_ms;
          }
          if ('ttft_stream_ms' in message) {
            ttftStreamMs = message.ttft_stream_ms;
          }
          if ('time_to_request_ms' in message) {
            timeToRequestMs = message.time_to_request_ms;
          }
          if ('warm_spare_claimed' in message) {
            warmSpareClaimed = message.warm_spare_claimed;
          }
          terminalReason = message.terminal_reason;
          this.mergeResultPermissionDenials(message, metadataTracking);

          // Handle is_error flag in result message (e.g., auth failures or
          // unchecked auto-mode denials). SDKResultSuccess carries text in
          // `result`; SDKResultError carries details in `errors`.
          if ('is_error' in message && message.is_error === true) {
            throw this.buildResultError(message, lastAssistantErrorKind);
          }

          // Handle structured output errors (SDK 0.1.45+)
          // Use string comparison to support new SDK subtypes not yet in TypeScript definitions
          if ((message.subtype as string) === 'error_max_structured_output_retries') {
            throw new Error(
              'Failed to generate valid structured output after maximum retries. The model could not produce a response matching the required schema.'
            );
          }

          // Capture structured output if available (SDK 0.1.45+)
          if ('structured_output' in message && message.structured_output !== undefined) {
            structuredOutput = message.structured_output;
            this.logger.debug('[claude-code] Received structured output from SDK');
          }

          this.logger.info(
            `[claude-code] Request completed - Session: ${message.session_id}, Cost: $${costUsd?.toFixed(4) ?? 'N/A'}, Duration: ${durationMs ?? 'N/A'}ms`
          );

          if ('usage' in message) {
            usage = convertClaudeCodeUsage(message.usage);

            this.logger.debug(
              `[claude-code] Token usage - Input: ${usage.inputTokens.total}, Output: ${usage.outputTokens.total}`
            );
          }

          const stopReason =
            'stop_reason' in message
              ? ((message as Record<string, unknown>).stop_reason as string | null | undefined)
              : undefined;
          finishReason = mapClaudeCodeFinishReason(message.subtype, stopReason);
          if (structuredOutput !== undefined && finishReason.unified === 'tool-calls') {
            // Claude Code implements native structured output via an internal
            // StructuredOutput tool. AI SDK v7 only parses `Output.object()`
            // when the final step stops, so expose successful structured output
            // as a stopped generation while preserving the raw CLI stop reason.
            finishReason = { unified: 'stop', raw: finishReason.raw };
          }
          this.logger.debug(`[claude-code] Finish reason: ${finishReason.unified}`);

          // The result message is terminal. The CLI emits prompt_suggestion only when
          // promptSuggestions is true; when it is unset/disabled, the CLI ends the
          // stream promptly after result, so the shared bounded drain exits immediately.
          // Keep the drain for onSdkMessage observability of any post-result messages;
          // it costs nothing when suggestions are off. Otherwise stop iterating so a
          // lingering CLI cannot block generateText after result is already available.
          const effectivePromptSuggestions =
            sdkOptions?.promptSuggestions ?? this.settings.promptSuggestions;
          const shouldDrainPromptSuggestion =
            effectivePromptSuggestions !== false &&
            (this.settings.onPromptSuggestion !== undefined ||
              this.settings.onSdkMessage !== undefined);
          if (shouldDrainPromptSuggestion) {
            await this.drainPromptSuggestion(sdkIterator, this.settings.onPromptSuggestion);
          }
          break;
        } else if (message.type === 'system' && message.subtype === 'init') {
          this.logMcpConnectionIssues(message.mcp_servers);
          this.trackMcpStatusFromInit(message, metadataTracking);
          this.setSessionId(message.session_id);
          this.logger.info(`[claude-code] Session initialized: ${message.session_id}`);
        } else if (message.type === 'system') {
          this.handleSystemMessage(
            message,
            metadataTracking,
            buildRetractionEvictor(evictBuffered)
          );
        }
      }
    } catch (error: unknown) {
      done();
      this.logger.debug(
        `[claude-code] Error during doGenerate: ${error instanceof Error ? error.message : String(error)}`
      );

      // Special handling for AbortError to preserve abort signal reason
      if (isAbortError(error) || isSdkAbortWithCallerReason(error, options.abortSignal)) {
        this.logger.debug('[claude-code] Request aborted by user');
        throw options.abortSignal?.aborted ? options.abortSignal.reason : error;
      }

      if (isClaudeCodeTruncationError(error, text)) {
        this.logger.warn(
          `[claude-code] Detected truncated response, returning ${text.length} characters of buffered text`
        );
        wasTruncated = true;
        finishReason = { unified: 'length', raw: 'truncation' };
        warnings.push({
          type: 'other',
          message: CLAUDE_CODE_TRUNCATION_WARNING,
        });
      } else {
        // Use unified error handler
        throw this.handleClaudeCodeError(error, messagesPrompt, collectedStderr);
      }
    } finally {
      if (options.abortSignal && abortListener) {
        options.abortSignal.removeEventListener('abort', abortListener);
      }
    }

    // Loud failure / graceful recovery for native structured outputs: the CLI
    // can return a SUCCESSFUL result without structured_output when the schema
    // contains constructs it cannot enforce, silently falling back to prose.
    // Without this, the prose flows downstream and generateObject fails with an
    // opaque AI_NoObjectGeneratedError. Try to recover JSON from the prose
    // first; otherwise throw a descriptive, non-retryable error. Truncation
    // and error_max_structured_output_retries handling above are unaffected.
    if (
      options.responseFormat?.type === 'json' &&
      options.responseFormat.schema !== undefined &&
      receivedResultMessage &&
      structuredOutput === undefined &&
      !wasTruncated &&
      finishReason.unified === 'stop'
    ) {
      // Prefer the final root turn's prose (matches doStream, which resets
      // its root accumulator on root user messages), then fall back to all
      // root turns joined (doGenerate never resets text segments).
      const recoveredJsonText =
        extractJsonObjectText(joinFinalTurnTextSegments()) ??
        extractJsonObjectText(joinRootTextSegments(contentSegments));
      if (recoveredJsonText !== undefined) {
        this.logger.warn(
          '[claude-code] outputFormat was requested but the CLI returned no structured_output; recovered JSON by parsing the prose response. The schema likely contains constructs the CLI cannot enforce - see the README structured-output limitations.'
        );
        structuredOutput = JSON.parse(recoveredJsonText);
      } else {
        throw createAPICallError({
          message: MISSING_STRUCTURED_OUTPUT_ERROR_MESSAGE,
          promptExcerpt: sliceUnitsWellFormed(messagesPrompt, 200),
          isRetryable: false,
        });
      }
    }

    const thinkingTraces = contentSegments
      .filter((segment) => segment.kind === 'reasoning')
      .map((segment) => (segment as { text: string }).text);

    // Build the ordered content array. Adjacent text segments collapse into a
    // single text part (plain text responses keep their single-part shape),
    // while tool parts interleave with text/reasoning in arrival order.
    // When the SDK returned structured output (native JSON schema support),
    // it replaces the accumulated text as a single trailing text part.
    const contentParts: LanguageModelV4Content[] = [];
    for (const segment of contentSegments) {
      if (segment.kind === 'reasoning') {
        contentParts.push({ type: 'reasoning', text: segment.text });
      } else if (segment.kind === 'text') {
        if (structuredOutput !== undefined) continue;
        const last = contentParts[contentParts.length - 1];
        if (last !== undefined && last.type === 'text') {
          last.text += segment.text;
        } else {
          contentParts.push({ type: 'text', text: segment.text });
        }
      } else {
        // V4 provider tool errors are represented as tool-result parts with
        // isError: true (see buildErroredToolResultPart), not as separate tool-error
        // stream/content members.
        contentParts.push(segment.part);
      }
    }
    if (structuredOutput !== undefined) {
      contentParts.push({ type: 'text', text: JSON.stringify(structuredOutput) });
    } else if (!contentParts.some((part) => part.type === 'text')) {
      // Preserve the long-standing invariant that doGenerate always returns
      // a text part, even when the response produced no text.
      contentParts.push({ type: 'text', text: '' });
    }

    return {
      content: contentParts,
      usage,
      finishReason,
      warnings,
      response: {
        id: generateId(),
        timestamp: new Date(),
        modelId: this.modelId,
      },
      request: {
        body: messagesPrompt,
      },
      providerMetadata: {
        'claude-code': {
          ...(this.sessionId !== undefined && { sessionId: this.sessionId }),
          ...(costUsd !== undefined && { costUsd }),
          ...(durationMs !== undefined && { durationMs }),
          ...(modelUsage !== undefined && { modelUsage: modelUsage as unknown as JSONValue }),
          ...(ttftMs !== undefined && { ttftMs }),
          ...(ttftStreamMs !== undefined && { ttftStreamMs }),
          ...(timeToRequestMs !== undefined && { timeToRequestMs }),
          ...(warmSpareClaimed !== undefined && { warmSpareClaimed }),
          ...(terminalReason !== undefined && { terminalReason }),
          ...(metadataTracking.apiRetries > 0 && { apiRetries: metadataTracking.apiRetries }),
          ...(metadataTracking.permissionDenials.length > 0 && {
            permissionDenials: metadataTracking.permissionDenials as unknown as JSONValue,
          }),
          ...(metadataTracking.taskEvents.length > 0 && {
            taskEvents: metadataTracking.taskEvents as unknown as JSONValue,
          }),
          ...(metadataTracking.hookEvents.length > 0 && {
            hookEvents: metadataTracking.hookEvents as unknown as JSONValue,
          }),
          ...(metadataTracking.mcpServers !== undefined && {
            mcpServers: metadataTracking.mcpServers as unknown as JSONValue,
          }),
          ...(metadataTracking.mirrorErrors.length > 0 && {
            mirrorErrors: metadataTracking.mirrorErrors as unknown as JSONValue,
          }),
          ...(metadataTracking.estimatedThinkingTokens > 0 && {
            estimatedThinkingTokens: metadataTracking.estimatedThinkingTokens,
          }),
          ...(wasTruncated && { truncated: true }),
          ...(thinkingTraces.length > 0 && { thinkingTraces }),
        },
      },
    };
  }

  async doStream(options: LanguageModelV4CallOptions): Promise<LanguageModelV4StreamResult> {
    this.logger.debug(`[claude-code] Starting doStream request with model: ${this.modelId}`);
    this.logger.debug(`[claude-code] Response format: ${options.responseFormat?.type ?? 'none'}`);

    const {
      messagesPrompt,
      warnings: messageWarnings,
      streamingContentParts,
      hasImageParts,
    } = convertToClaudeCodeMessages(options.prompt, this.settings.allowSlashCommands);

    this.logger.debug(
      `[claude-code] Converted ${options.prompt.length} messages for streaming, hasImageParts: ${hasImageParts}`
    );

    const abortController = new AbortController();
    let abortListener: (() => void) | undefined;
    if (options.abortSignal?.aborted) {
      // Propagate already-aborted state immediately with original reason
      abortController.abort(options.abortSignal.reason);
    }

    // Collect stderr for error reporting (SDK may not include it in errors)
    let collectedStderr = '';
    const stderrCollector = (data: string) => {
      collectedStderr += data;
      collectedStderr = capStderr(collectedStderr);
    };

    const sdkOptions = this.getSanitizedSdkOptions();
    const effectiveResume = this.getEffectiveResume(sdkOptions);
    // createQueryOptions can throw (e.g. fallbackModel === model); attach the
    // abort listener only AFTER it succeeds so an early throw cannot leave a
    // listener on a long-lived caller AbortSignal.
    const queryOptions = this.createQueryOptions(
      abortController,
      options,
      stderrCollector,
      sdkOptions,
      effectiveResume
    );
    if (options.abortSignal && !options.abortSignal.aborted) {
      abortListener = () => abortController.abort(options.abortSignal?.reason);
      options.abortSignal.addEventListener('abort', abortListener, { once: true });
    }

    // Enable partial messages for true streaming (token-by-token delivery)
    // This can be overridden by user settings, but we default to true for doStream
    if (queryOptions.includePartialMessages === undefined) {
      queryOptions.includePartialMessages = true;
    }

    const warnings: SharedV4Warning[] = this.generateAllWarnings(
      options,
      messagesPrompt,
      queryOptions,
      sdkOptions
    );

    // Add warnings from message conversion
    if (messageWarnings) {
      messageWarnings.forEach((warning) => {
        warnings.push({
          type: 'other',
          message: warning,
        });
      });
    }

    const modeSetting = this.settings.streamingInput ?? 'auto';
    const effectiveCanUseTool = sdkOptions?.canUseTool ?? this.settings.canUseTool;
    const effectivePermissionPromptToolName =
      sdkOptions?.permissionPromptToolName ?? this.settings.permissionPromptToolName;
    const wantsStreamInput =
      modeSetting === 'always' ||
      (modeSetting === 'auto' && (!!effectiveCanUseTool || hasImageParts));

    if (!wantsStreamInput && hasImageParts) {
      warnings.push({
        type: 'other',
        message: STREAMING_FEATURE_WARNING,
      });
    }

    const stream = new ReadableStream<LanguageModelV4StreamPart>({
      start: async (controller) => {
        let done = () => {};
        const outputStreamEnded = new Promise((resolve) => {
          done = () => resolve(undefined);
        });
        const toolStates = new Map<string, ToolStreamState>();
        // Tombstones for pending tool calls dropped by supersede retraction:
        // late tool_result/tool_error blocks for these IDs must be discarded,
        // not synthesized back into a tool-call via the unknown-tool path
        // (mirrors doGenerate's retractedToolIds).
        const retractedStreamToolIds = new Set<string>();
        // Track active Task tools for subagent hierarchy
        // Using a Map instead of stack to correctly handle parallel agents
        const activeTaskTools = new Map<string, { startTime: number }>();

        // Helper to get fallback parent - only returns a parent when exactly ONE Task is active
        // This prevents incorrect grouping when parallel agents run simultaneously
        const getFallbackParentId = (): string | null => {
          if (activeTaskTools.size === 1) {
            return activeTaskTools.keys().next().value ?? null;
          }
          return null;
        };

        const streamWarnings: SharedV4Warning[] = [];

        const closeToolInput = (toolId: string, state: ToolStreamState) => {
          if (!state.inputClosed && state.inputStarted) {
            controller.enqueue({
              type: 'tool-input-end',
              id: toolId,
            });
            state.inputClosed = true;
          }
        };

        const emitToolCall = (toolId: string, state: ToolStreamState) => {
          if (state.callEmitted) {
            return;
          }

          closeToolInput(toolId, state);

          controller.enqueue(
            this.buildToolCallPart(
              toolId,
              state.name,
              state.lastSerializedInput ?? '',
              state.parentToolCallId
            )
          );
          state.callEmitted = true;
        };

        const finalizeToolCalls = () => {
          for (const [toolId, state] of toolStates) {
            emitToolCall(toolId, state);
          }
          toolStates.clear();
        };

        let usage: LanguageModelV4Usage = createEmptyUsage();
        // Text accounting is kept per parent_tool_use_id scope ('' = root), so a
        // subagent's messages and tool results never disturb the root's (#200).
        const textScope = (parentToolUseId: string | null | undefined) => parentToolUseId ?? '';
        // Root-scope prose of the current root turn, used for JSON recovery and
        // the plain-text fallbacks. Subagent text never enters it (#202).
        let accumulatedText = '';
        // Per-message text segments mirroring `accumulatedText` so refusal-fallback
        // `supersedes` retractions keep non-retracted text (matches doGenerate).
        const textSegments: Array<{ uuid?: string; text: string }> = [];
        // Root text deltas not yet claimed by their completed assistant message.
        // `accumulatedText` is always the turn's segments followed by this text.
        let pendingRootText = '';
        const syncAccumulatedText = () => {
          accumulatedText = textSegments.map((segment) => segment.text).join('') + pendingRootText;
        };
        // A completed root assistant message claims the deltas streamed for it.
        const claimPendingRootText = (text: string) => {
          pendingRootText = pendingRootText.startsWith(text)
            ? pendingRootText.slice(text.length)
            : '';
        };
        // Latest open text part per scope, for untracked deltas and complete-message
        // text. A block start, tool call, or tool result only closes its own
        // scope's part (#201).
        const currentTextPartIds = new Map<string, string>(); // scope -> text part id
        // Whether any model text reached the client as text-delta parts. The
        // result fallbacks emit `accumulatedText` only when nothing was (#203).
        let textEmitted = false;
        // Per scope: text already emitted via stream_events, to avoid duplication.
        const streamedTextLengths = new Map<string, number>();
        // Per scope: model text delivered to the client as text-delta parts
        // (non-JSON mode) SINCE THE LAST ASSISTANT MESSAGE was processed. Each
        // assistant message "claims" the stream-event deltas that preceded it, so
        // this window holds exactly the deltas attributable to the upcoming
        // assistant message. Used to decide whether a superseding message's
        // replacement text was already streamed or must be emitted as a new part —
        // scoping the check to this window prevents false positives when the
        // replacement happens to be a substring of earlier (e.g. refused) output.
        const emittedTextSinceLastAssistant = new Map<string, string>();
        let hasReceivedStreamEvents = false; // Track if we've received any stream_events
        let hasStreamedJson = false; // Track if JSON has been streamed via input_json_delta
        // SDK 0.3.x structured error kind from assistant messages (e.g. 'overloaded')
        let lastAssistantErrorKind: string | undefined;
        // SDK 0.3.x informational counters surfaced in providerMetadata at finish
        const metadataTracking: RequestMetadataTracking = {
          apiRetries: 0,
          permissionDenials: [],
          mirrorErrors: [],
          estimatedThinkingTokens: 0,
          taskEvents: [],
          hookEvents: [],
        };

        // Content block streaming: Map block keys to tool IDs and accumulated JSON.
        // Block keys are scoped by parent_tool_use_id: subagent frames have their
        // own block index space, so a bare index can collide with a root block.
        const streamBlockKey = (parentToolUseId: string | null, blockIndex: number) =>
          `${parentToolUseId ?? ''}:${blockIndex}`;
        const toolBlocksByIndex = new Map<string, string>(); // block key -> tool id
        const nonTextToolBlockIndexes = new Set<string>(); // block keys

        // JSON mode: the CLI's internal StructuredOutput tool carries the object.
        // Its input_json_delta fragments are provisional - the CLI validates each
        // completed call and may reject it (the model then retries), and emitted
        // text cannot be retracted - so by default they are buffered per call and
        // only the CLI-validated `structured_output` is emitted at the result.
        // `streamStructuredOutput: true` restores speculative delta streaming.
        const streamStructuredOutput = this.settings.streamStructuredOutput === true;
        // Scoped block keys (streamBlockKey) mean subagent frames never touch the
        // root answer.
        const structuredOutputBlocks = new Map<string, string>(); // block key -> call id
        // Root-level StructuredOutput attempts in call order, keyed by call id.
        // `uuids` holds the owning message UUIDs so refusal-fallback retraction
        // (evictLive) can drop attempts from superseded messages.
        const structuredOutputCandidates = new Map<
          string,
          { text: string; rejected: boolean; uuids: Set<string> }
        >();
        // Every internal StructuredOutput call id (any scope), so its
        // tool_result/tool_error frames are suppressed like its tool_use.
        const internalStructuredOutputToolIds = new Set<string>();
        // Candidates evicted by retraction: late fragments or a replayed call for
        // these ids must not recreate them (#195).
        const retractedStructuredOutputIds = new Set<string>();
        const getStructuredOutputCandidate = (callId: string, messageUuid: unknown) => {
          if (retractedStructuredOutputIds.has(callId)) return undefined;
          let candidate = structuredOutputCandidates.get(callId);
          if (!candidate) {
            candidate = { text: '', rejected: false, uuids: new Set() };
            structuredOutputCandidates.set(callId, candidate);
          }
          if (typeof messageUuid === 'string') {
            candidate.uuids.add(messageUuid);
          }
          return candidate;
        };
        const toolInputAccumulators = new Map<string, string>();

        // Track text content blocks by block key for correlating text_delta with text parts
        const textBlocksByIndex = new Map<string, string>(); // block key -> text part id

        const openTextPart = (scope: string): string => {
          const partId = generateId();
          currentTextPartIds.set(scope, partId);
          controller.enqueue({ type: 'text-start', id: partId });
          return partId;
        };
        const emitTextDelta = (partId: string, delta: string) => {
          controller.enqueue({ type: 'text-delta', id: partId, delta });
          textEmitted = true;
        };
        const closeCurrentTextPart = (scope: string) => {
          const closedTextId = currentTextPartIds.get(scope);
          if (!closedTextId) return;
          controller.enqueue({ type: 'text-end', id: closedTextId });
          currentTextPartIds.delete(scope);
          // Prevent a later content_block_stop from closing the same text part twice.
          for (const [blockKey, blockTextId] of textBlocksByIndex) {
            if (blockTextId === closedTextId) {
              textBlocksByIndex.delete(blockKey);
              break;
            }
          }
        };
        const closeAllCurrentTextParts = () => {
          for (const scope of [...currentTextPartIds.keys()]) {
            closeCurrentTextPart(scope);
          }
        };

        // Extended thinking: Map block keys to reasoning part IDs
        const reasoningBlocksByIndex = new Map<string, string>(); // block key -> reasoning id
        // Latest open reasoning part per parent_tool_use_id scope, for untracked deltas.
        const currentReasoningPartIds = new Map<string, string>(); // scope -> reasoning id

        // evictLive: the doStream half of the shared retraction policy (P1-P5,
        // see computeRetractedToolCallIds). MECHANISM = drop live state, since
        // already-emitted text/tool parts CANNOT be un-streamed. Its parallel is
        // doGenerate's evictBuffered, which splices ordered buffered segments.
        // Differences from evictBuffered (intentional, see policy block):
        //  - text: surviving textSegments are kept and accumulatedText is
        //    recomputed from them (P2 over text) so JSON-mode/final tracking
        //    excludes retracted text — but the wire deltas already sent stay sent.
        //  - tools: the tombstone set is derived from toolState.messageUuid (P2;
        //    results aren't buffered as segments here, unlike evictBuffered), and
        //    only PENDING (not-yet-callEmitted) calls can be dropped + tombstoned
        //    (P3); activeTaskTools is always cleaned (P4).
        // Idempotent, so supersedes + model_refusal_fallback compose safely (P1).
        const evictLive = (retracted: Set<string>): void => {
          if (retracted.size === 0) return;
          // Structured-output attempts from retracted messages must never be
          // recovered as the answer.
          for (const [callId, candidate] of structuredOutputCandidates) {
            if ([...candidate.uuids].some((uuid) => retracted.has(uuid))) {
              structuredOutputCandidates.delete(callId);
              retractedStructuredOutputIds.add(callId);
            }
          }
          for (let i = textSegments.length - 1; i >= 0; i--) {
            const segmentUuid = textSegments[i]?.uuid;
            if (segmentUuid !== undefined && retracted.has(segmentUuid)) {
              textSegments.splice(i, 1);
            }
          }
          // Recompute alongside every textSegments mutation so JSON-mode final
          // extraction never sees retracted text (kept in lockstep with the
          // other textSegments writers below).
          pendingRootText = '';
          syncAccumulatedText();

          // P2/P3 policy: derive tombstoned tool ids from each live toolState's
          // owning messageUuid (the doStream descriptor shape).
          const retractedToolCallIds = computeRetractedToolCallIds(
            retracted,
            [...toolStates].map(([toolId, state]) => ({
              toolCallId: toolId,
              uuid: state.messageUuid,
            }))
          );
          for (const toolId of retractedToolCallIds) {
            const state = toolStates.get(toolId);
            if (!state) continue;
            activeTaskTools.delete(toolId); // P4
            if (!state.callEmitted) {
              // P3: only pending calls can be dropped + tombstoned; an
              // already-emitted tool-call is on the wire and cannot be retracted.
              closeToolInput(toolId, state);
              toolStates.delete(toolId);
              retractedStreamToolIds.add(toolId);
              toolInputAccumulators.delete(toolId);
              for (const [blockKey, mappedId] of toolBlocksByIndex) {
                if (mappedId === toolId) {
                  toolBlocksByIndex.delete(blockKey);
                }
              }
              this.logger.debug(
                `[claude-code] Retracted pending tool call from superseded message - ID: ${toolId}`
              );
            }
          }
        };

        try {
          // Emit stream-start with warnings
          controller.enqueue({ type: 'stream-start', warnings });

          if (effectiveCanUseTool && effectivePermissionPromptToolName) {
            throw new Error(
              "canUseTool requires streamingInput mode ('auto' or 'always') and cannot be used with permissionPromptToolName (SDK constraint). Set streamingInput: 'auto' (or 'always') and remove permissionPromptToolName, or remove canUseTool."
            );
          }
          // hold input stream open until results
          // see: https://github.com/anthropics/claude-code/issues/4775
          // Re-validated against SDK 0.3.170 on 2026-06-09: kept as defensive workaround.
          const sdkPrompt = wantsStreamInput
            ? toAsyncIterablePrompt(
                messagesPrompt,
                outputStreamEnded,
                effectiveResume,
                streamingContentParts,
                this.settings.onStreamStart,
                this.logger
              )
            : messagesPrompt;

          this.logger.debug(
            `[claude-code] Starting stream query with streamingInput: ${wantsStreamInput}, session: ${effectiveResume ?? 'new'}`
          );

          const response = query({
            prompt: sdkPrompt,
            options: queryOptions,
          });

          // Expose the raw SDK Query and the safe controller wrapper for runtime controls.
          this.notifyQueryCreated(response);

          const sdkIterator = response[Symbol.asyncIterator]();
          const detachableResponse: AsyncIterable<SDKMessage> = {
            [Symbol.asyncIterator]: () => ({
              next: () => sdkIterator.next(),
              return: () => {
                void sdkIterator.return?.().catch(() => {});
                return Promise.resolve({ done: true as const, value: undefined });
              },
            }),
          };
          for await (const message of detachableResponse) {
            this.logger.debug(`[claude-code] Stream received message type: ${message.type}`);
            this.invokeSdkMessageCallback(message);
            if (options.includeRawChunks) {
              controller.enqueue({ type: 'raw', rawValue: message });
            }

            // Handle streaming events (token-by-token delivery via includePartialMessages)
            if (message.type === 'stream_event') {
              const streamEvent = message as SDKPartialAssistantMessage;
              const event = streamEvent.event;
              const streamParentToolUseId =
                (message as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? null;

              // Check for text_delta events within content_block_delta
              if (
                event.type === 'content_block_delta' &&
                event.delta.type === 'text_delta' &&
                'text' in event.delta &&
                event.delta.text
              ) {
                const deltaText = event.delta.text;
                hasReceivedStreamEvents = true;
                const scope = textScope(streamParentToolUseId);
                if (scope === '') {
                  pendingRootText += deltaText;
                  accumulatedText += deltaText;
                }
                streamedTextLengths.set(
                  scope,
                  (streamedTextLengths.get(scope) ?? 0) + deltaText.length
                );

                // Don't emit text deltas in JSON mode - accumulate instead
                if (options.responseFormat?.type === 'json') {
                  continue;
                }

                // Route to the delta's own block: a root and a subagent text block can be
                // open at once. Untracked (legacy or index-less) deltas use the current
                // part of their scope.
                const blockIndex = 'index' in event ? (event.index as number) : -1;
                const deltaTextId =
                  textBlocksByIndex.get(streamBlockKey(streamParentToolUseId, blockIndex)) ??
                  currentTextPartIds.get(scope) ??
                  openTextPart(scope);

                emitTextDelta(deltaTextId, deltaText);
                emittedTextSinceLastAssistant.set(
                  scope,
                  (emittedTextSinceLastAssistant.get(scope) ?? '') + deltaText
                );
              }
              // Handle input_json_delta events for structured output and tool input streaming.
              if (
                event.type === 'content_block_delta' &&
                event.delta.type === 'input_json_delta' &&
                'partial_json' in event.delta &&
                event.delta.partial_json
              ) {
                const jsonDelta = event.delta.partial_json;
                hasReceivedStreamEvents = true;
                const blockIndex = 'index' in event ? (event.index as number) : -1;
                const blockKey = streamBlockKey(streamParentToolUseId, blockIndex);
                const structuredOutputCallId = structuredOutputBlocks.get(blockKey);
                const isStructuredOutputDelta =
                  structuredOutputCallId !== undefined ||
                  (streamParentToolUseId === null &&
                    !toolBlocksByIndex.has(blockKey) &&
                    !nonTextToolBlockIndexes.has(blockKey));

                // In JSON mode, only the SDK's internal StructuredOutput tool carries object
                // JSON. Ordinary tool_use blocks still use input_json_delta for their
                // arguments and must keep the normal tool-input lifecycle.
                if (options.responseFormat?.type === 'json' && isStructuredOutputDelta) {
                  // A subagent's own StructuredOutput call is never the root answer.
                  if (streamParentToolUseId !== null) {
                    continue;
                  }

                  // Fragments without a content_block_start have no call id, so the
                  // CLI's verdict can never be matched to them; they are never used
                  // as an answer (the assistant message's complete input is).
                  if (structuredOutputCallId !== undefined) {
                    const candidate = getStructuredOutputCandidate(
                      structuredOutputCallId,
                      (message as { uuid?: unknown }).uuid
                    );
                    // Late fragments of a retracted call are ignored.
                    if (!candidate) continue;
                    candidate.text += jsonDelta;
                  }

                  if (!streamStructuredOutput) {
                    // Buffered: the CLI-validated structured_output is emitted at the result.
                    continue;
                  }

                  // Opt-in speculative streaming: forward each fragment as text.
                  emitTextDelta(currentTextPartIds.get('') ?? openTextPart(''), jsonDelta);
                  pendingRootText += jsonDelta;
                  accumulatedText += jsonDelta;
                  streamedTextLengths.set(
                    '',
                    (streamedTextLengths.get('') ?? 0) + jsonDelta.length
                  );
                  hasStreamedJson = true;
                  continue;
                }

                // Route to tool-input-delta if we have a tracked tool block.
                const toolId = toolBlocksByIndex.get(blockKey);
                if (toolId) {
                  const state = toolStates.get(toolId);
                  // Drop fragments for a retracted tool, or one whose input is closed or
                  // whose call was already emitted: they would extend a finished input.
                  if (!state || state.inputClosed || state.callEmitted) continue;
                  // Accumulate and emit tool-input-delta
                  const accumulated = (toolInputAccumulators.get(toolId) ?? '') + jsonDelta;
                  // The accumulator can become the finalized input, so it gets the same
                  // limit. Fail before forwarding the fragment that crosses it: deltas
                  // already emitted cannot be retracted.
                  this.assertInputSizeLimit(accumulated.length);
                  toolInputAccumulators.set(toolId, accumulated);

                  controller.enqueue({
                    type: 'tool-input-delta',
                    id: toolId,
                    delta: jsonDelta,
                  });
                  continue;
                }
                // input_json_delta without tool context is ignored. In JSON mode this includes
                // tracked non-text tool blocks such as server/MCP tool use.
              }

              // Handle non-text tool blocks that stream args via input_json_delta but should not
              // surface as AI SDK tool-call lifecycle parts in this provider.
              if (
                event.type === 'content_block_start' &&
                'content_block' in event &&
                isNonTextToolUseContentBlockType(event.content_block?.type)
              ) {
                const blockIndex = 'index' in event ? (event.index as number) : -1;
                const blockKey = streamBlockKey(streamParentToolUseId, blockIndex);
                hasReceivedStreamEvents = true;
                nonTextToolBlockIndexes.add(blockKey);
                structuredOutputBlocks.delete(blockKey);
                continue;
              }

              // Handle content_block_start for tool_use - emit tool-input-start immediately
              if (
                event.type === 'content_block_start' &&
                'content_block' in event &&
                event.content_block?.type === 'tool_use'
              ) {
                const blockIndex = 'index' in event ? (event.index as number) : -1;
                const blockKey = streamBlockKey(streamParentToolUseId, blockIndex);
                const toolBlock = event.content_block as {
                  type: string;
                  id?: string;
                  name?: string;
                };
                const toolId =
                  typeof toolBlock.id === 'string' && toolBlock.id.length > 0
                    ? toolBlock.id
                    : generateId();
                const toolName =
                  typeof toolBlock.name === 'string' && toolBlock.name.length > 0
                    ? toolBlock.name
                    : ClaudeCodeLanguageModel.UNKNOWN_TOOL_NAME;

                hasReceivedStreamEvents = true;
                // A reused index cannot still belong to a non-text tool block.
                nonTextToolBlockIndexes.delete(blockKey);

                if (isInternalStructuredOutputTool(toolName, options)) {
                  structuredOutputBlocks.set(blockKey, toolId);
                  internalStructuredOutputToolIds.add(toolId);
                  if (streamParentToolUseId === null) {
                    getStructuredOutputCandidate(toolId, (message as { uuid?: unknown }).uuid);
                  }
                  continue;
                }
                // A reused index cannot still belong to a structured-output block.
                structuredOutputBlocks.delete(blockKey);

                if (this.isRetractedToolFrame(toolId, retractedStreamToolIds, 'tool_use')) {
                  // Keep the block mapped (with no tool state) so its fragments and stop
                  // are absorbed rather than read as untracked StructuredOutput JSON.
                  toolBlocksByIndex.set(blockKey, toolId);
                  continue;
                }

                // Close any active text part of this scope before tool starts
                closeCurrentTextPart(textScope(streamParentToolUseId));

                // Track this block for later delta/stop events
                toolBlocksByIndex.set(blockKey, toolId);
                toolInputAccumulators.set(toolId, '');

                // Create tool state if not exists
                let state = toolStates.get(toolId);
                if (!state) {
                  // The partial-message envelope carries the authoritative
                  // subagent parent (SDKPartialAssistantMessage.parent_tool_use_id).
                  // These parts are emitted immediately - before the final
                  // assistant message could retro-update state - so relying on
                  // timing inference alone would permanently mis-parent (or
                  // null-parent) nested subagent tools.
                  const partialParentId = (message as { parent_tool_use_id?: string | null })
                    .parent_tool_use_id;
                  const currentParentId = isSubagentToolName(toolName)
                    ? null
                    : resolveToolParentId(partialParentId, undefined, getFallbackParentId);
                  const envelopeUuid = (message as { uuid?: unknown }).uuid;
                  state = {
                    name: toolName,
                    inputStarted: false,
                    inputClosed: false,
                    callEmitted: false,
                    parentToolCallId: currentParentId,
                    ...(typeof envelopeUuid === 'string' && { messageUuid: envelopeUuid }),
                  };
                  toolStates.set(toolId, state);
                }

                // Emit tool-input-start immediately with providerMetadata for parent context
                if (!state.inputStarted) {
                  this.logger.debug(
                    `[claude-code] Tool input started (content_block) - Tool: ${toolName}, ID: ${toolId}, parent: ${state.parentToolCallId}`
                  );
                  controller.enqueue({
                    type: 'tool-input-start',
                    id: toolId,
                    toolName,
                    providerExecuted: true,
                    dynamic: true,
                    providerMetadata: {
                      'claude-code': {
                        parentToolCallId: state.parentToolCallId ?? null,
                      },
                    },
                  });

                  // Track Task tools as active so nested tools can reference them as parent
                  if (isSubagentToolName(toolName)) {
                    activeTaskTools.set(toolId, { startTime: Date.now() });
                  }
                  state.inputStarted = true;
                }
                continue;
              }

              // Handle content_block_start for text - emit text-start early
              if (
                event.type === 'content_block_start' &&
                'content_block' in event &&
                event.content_block?.type === 'text'
              ) {
                const blockIndex = 'index' in event ? (event.index as number) : -1;
                const blockKey = streamBlockKey(streamParentToolUseId, blockIndex);
                hasReceivedStreamEvents = true;

                // JSON mode buffers text, so the block gets no (empty) text part.
                if (options.responseFormat?.type === 'json') {
                  continue;
                }

                // Generate text part ID early and map to block index
                const partId = openTextPart(textScope(streamParentToolUseId));
                textBlocksByIndex.set(blockKey, partId);

                this.logger.debug(
                  `[claude-code] Text content block started - Index: ${blockIndex}, ID: ${partId}`
                );
                continue;
              }

              // Handle content_block_start for thinking - emit reasoning-start immediately
              if (
                event.type === 'content_block_start' &&
                'content_block' in event &&
                event.content_block?.type === 'thinking'
              ) {
                const blockIndex = 'index' in event ? (event.index as number) : -1;
                const blockKey = streamBlockKey(streamParentToolUseId, blockIndex);
                hasReceivedStreamEvents = true;

                // Close any active text part of this scope before reasoning starts
                closeCurrentTextPart(textScope(streamParentToolUseId));

                const reasoningPartId = generateId();
                reasoningBlocksByIndex.set(blockKey, reasoningPartId);
                currentReasoningPartIds.set(streamParentToolUseId ?? '', reasoningPartId);

                this.logger.debug(
                  `[claude-code] Reasoning started (content_block) - ID: ${reasoningPartId}`
                );
                controller.enqueue({
                  type: 'reasoning-start',
                  id: reasoningPartId,
                });
                continue;
              }

              // Handle thinking_delta for extended thinking
              if (
                event.type === 'content_block_delta' &&
                event.delta.type === 'thinking_delta' &&
                'thinking' in event.delta &&
                event.delta.thinking
              ) {
                const blockIndex = 'index' in event ? (event.index as number) : -1;
                const blockKey = streamBlockKey(streamParentToolUseId, blockIndex);
                const reasoningPartId =
                  reasoningBlocksByIndex.get(blockKey) ??
                  currentReasoningPartIds.get(streamParentToolUseId ?? '');
                hasReceivedStreamEvents = true;

                if (reasoningPartId) {
                  controller.enqueue({
                    type: 'reasoning-delta',
                    id: reasoningPartId,
                    delta: event.delta.thinking,
                  });
                }
                continue;
              }

              // Handle content_block_stop - finalize tool input, text, or reasoning
              if (event.type === 'content_block_stop') {
                const blockIndex = 'index' in event ? (event.index as number) : -1;
                const blockKey = streamBlockKey(streamParentToolUseId, blockIndex);
                hasReceivedStreamEvents = true;

                // Check if this is a tool block
                const toolId = toolBlocksByIndex.get(blockKey);
                if (toolId) {
                  const state = toolStates.get(toolId);
                  if (state && !state.inputClosed) {
                    const accumulatedInput = toolInputAccumulators.get(toolId) ?? '';
                    this.logger.debug(
                      `[claude-code] Tool content block stopped - Index: ${blockIndex}, Tool: ${state.name}, ID: ${toolId}`
                    );
                    controller.enqueue({
                      type: 'tool-input-end',
                      id: toolId,
                    });
                    state.inputClosed = true;
                    const effectiveInput = this.resolveFinalToolInput(
                      accumulatedInput,
                      state.lastSerializedInput,
                      state.lastInputIsString
                    );
                    state.lastSerializedInput = effectiveInput;

                    // Emit tool-call immediately when input is complete (don't wait for result)
                    // This allows UI to show "running" state while tool executes. By design,
                    // if the complete assistant block has not arrived yet, this uses the
                    // streamed input, and a complete input that arrives later cannot replace it.
                    if (!state.callEmitted) {
                      controller.enqueue(
                        this.buildToolCallPart(
                          toolId,
                          state.name,
                          effectiveInput,
                          state.parentToolCallId
                        )
                      );
                      state.callEmitted = true;
                    }
                  }
                  toolBlocksByIndex.delete(blockKey);
                  toolInputAccumulators.delete(toolId);
                  continue;
                }

                if (structuredOutputBlocks.delete(blockKey)) {
                  continue;
                }

                if (nonTextToolBlockIndexes.delete(blockKey)) {
                  continue;
                }

                // Check if this is a text block
                const textId = textBlocksByIndex.get(blockKey);
                if (textId) {
                  this.logger.debug(
                    `[claude-code] Text content block stopped - Index: ${blockIndex}, ID: ${textId}`
                  );
                  controller.enqueue({
                    type: 'text-end',
                    id: textId,
                  });
                  textBlocksByIndex.delete(blockKey);
                  const scope = textScope(streamParentToolUseId);
                  if (currentTextPartIds.get(scope) === textId) {
                    currentTextPartIds.delete(scope);
                  }
                  continue;
                }

                // Check if this is a reasoning block
                const reasoningPartId = reasoningBlocksByIndex.get(blockKey);
                if (reasoningPartId) {
                  this.logger.debug(
                    `[claude-code] Reasoning ended (content_block) - ID: ${reasoningPartId}`
                  );
                  controller.enqueue({
                    type: 'reasoning-end',
                    id: reasoningPartId,
                  });
                  reasoningBlocksByIndex.delete(blockKey);
                  if (
                    currentReasoningPartIds.get(streamParentToolUseId ?? '') === reasoningPartId
                  ) {
                    currentReasoningPartIds.delete(streamParentToolUseId ?? '');
                  }
                  continue;
                }
              }

              // Other stream_event types are informational
              continue;
            }

            if (message.type === 'assistant') {
              // SDK 0.3.x delivers API error kinds (e.g. 'overloaded',
              // 'model_not_found') as a structured field on assistant messages.
              if (typeof message.error === 'string') {
                lastAssistantErrorKind = message.error;
              }

              // Refusal-fallback replacement (SDK 0.3.x): this message replaces
              // previously-delivered messages whose text was already emitted and
              // cannot be retracted from the stream. Evict retracted segments on
              // arrival (matches doGenerate); the trigger does not depend on this
              // message carrying text of its own (P5). The boolean drives the
              // replacement-text emission sub-cases below.
              const supersedesPriorMessages = applySupersede(message, evictLive, this.logger);

              if (!message.message?.content) {
                this.logger.warn(
                  `[claude-code] Unexpected assistant message structure: missing content field. Message type: ${message.type}. This may indicate an SDK protocol violation.`
                );
                continue;
              }

              // Extract parent_tool_use_id from SDK message - this is the authoritative source
              // SDK provides this field when tool is executed within a subagent context
              const sdkParentToolUseId = (message as { parent_tool_use_id?: string | null })
                .parent_tool_use_id;

              const content = message.message.content;
              const tools: ClaudeToolUse[] = [];
              for (const tool of this.extractToolUses(content)) {
                if (this.isRetractedToolFrame(tool.id, retractedStreamToolIds, 'tool_use')) {
                  continue;
                }
                if (!isInternalStructuredOutputTool(tool.name, options)) {
                  tools.push(tool);
                  continue;
                }
                internalStructuredOutputToolIds.add(tool.id);
                // A subagent's own StructuredOutput call is never the root answer.
                if ((sdkParentToolUseId ?? null) !== null) continue;
                const candidate = getStructuredOutputCandidate(tool.id, message.uuid);
                if (!candidate) continue;
                // The assistant message carries the call's complete input; prefer it
                // over the streamed fragments. The call is internal and never emitted
                // as a tool call, so the tool input size limit does not apply (as in
                // doGenerate, which skips it entirely).
                const completeInput = this.stringifyToolInput(tool.input);
                if (completeInput) {
                  candidate.text = completeInput;
                }
              }

              const scope = textScope(sdkParentToolUseId);

              // Close any active text part of this scope before tool calls start.
              // This ensures tool calls split text into separate parts.
              // We only do this if there are actual tools to avoid unnecessary text-end events.
              if (tools.length > 0) {
                closeCurrentTextPart(scope);
              }

              for (const tool of tools) {
                const toolId = tool.id;
                let state = toolStates.get(toolId);
                if (!state) {
                  // Prefer SDK message-level parent (works for parallel agents)
                  // Fall back to content-level parent, then timing-based inference
                  // Task tools never have a parent (they're top-level)
                  const currentParentId = isSubagentToolName(tool.name)
                    ? null
                    : resolveToolParentId(
                        sdkParentToolUseId,
                        tool.parentToolUseId,
                        getFallbackParentId
                      );
                  state = {
                    name: tool.name,
                    inputStarted: false,
                    inputClosed: false,
                    callEmitted: false,
                    parentToolCallId: currentParentId,
                    ...(typeof message.uuid === 'string' && { messageUuid: message.uuid }),
                  };
                  toolStates.set(toolId, state);
                  this.logger.debug(
                    `[claude-code] New tool use detected - Tool: ${tool.name}, ID: ${toolId}, SDK parent: ${sdkParentToolUseId}, resolved parent: ${currentParentId}`
                  );
                } else if (
                  !state.parentToolCallId &&
                  sdkParentToolUseId &&
                  !isSubagentToolName(tool.name)
                ) {
                  // RETROACTIVE PARENT CONTEXT: Tool state was created by streaming events
                  // but we now have authoritative parent from SDK message - update state
                  state.parentToolCallId = sdkParentToolUseId;
                  this.logger.debug(
                    `[claude-code] Retroactive parent context - Tool: ${tool.name}, ID: ${toolId}, parent: ${sdkParentToolUseId}`
                  );
                }

                state.name = tool.name;

                if (!state.inputStarted) {
                  this.logger.debug(
                    `[claude-code] Tool input started - Tool: ${tool.name}, ID: ${toolId}`
                  );
                  controller.enqueue({
                    type: 'tool-input-start',
                    id: toolId,
                    toolName: tool.name,
                    providerExecuted: true,
                    dynamic: true, // V4 field: indicates tool is provider-defined
                    providerMetadata: {
                      'claude-code': {
                        parentToolCallId: state.parentToolCallId ?? null,
                      },
                    },
                  });
                  // Track Task tools as active so nested tools can reference them as parent
                  if (isSubagentToolName(tool.name)) {
                    activeTaskTools.set(toolId, { startTime: Date.now() });
                  }
                  state.inputStarted = true;
                }

                const serializedInput = this.serializeToolInput(tool.input);
                if (serializedInput) {
                  let deltaPayload = '';
                  // The SDK delivers the completed assistant block before its
                  // content_block_stop. Account for input bytes already emitted
                  // through stream events when calculating this block's delta.
                  const previousInput =
                    state.lastSerializedInput ?? toolInputAccumulators.get(toolId);

                  // First input: emit full delta only if small enough
                  if (previousInput === undefined) {
                    if (serializedInput.length <= ClaudeCodeLanguageModel.MAX_DELTA_CALC_SIZE) {
                      deltaPayload = serializedInput;
                    }
                  } else if (
                    serializedInput.length <= ClaudeCodeLanguageModel.MAX_DELTA_CALC_SIZE &&
                    previousInput.length <= ClaudeCodeLanguageModel.MAX_DELTA_CALC_SIZE &&
                    serializedInput.startsWith(previousInput)
                  ) {
                    deltaPayload = serializedInput.slice(previousInput.length);
                  } else if (serializedInput !== previousInput) {
                    // Non-prefix updates or large inputs - defer to the final tool-call payload
                    deltaPayload = '';
                  }

                  // A snapshot that arrives after content_block_stop must not extend an
                  // input that is already closed; the tool-call was emitted at the stop.
                  if (deltaPayload && !state.inputClosed && !state.callEmitted) {
                    controller.enqueue({
                      type: 'tool-input-delta',
                      id: toolId,
                      delta: deltaPayload,
                    });
                  }
                  state.lastSerializedInput = serializedInput;
                  state.lastInputIsString = typeof tool.input === 'string';
                }
              }

              const text = content
                .map((c: { type: string; text?: string }) => (c.type === 'text' ? c.text : ''))
                .join('');

              if (text) {
                // When we've received stream_events, assistant messages contain cumulative text
                // that we've already emitted via stream_event deltas - skip duplicates
                // When no stream_events received, assistant messages contain incremental text
                const streamedTextLength = streamedTextLengths.get(scope) ?? 0;
                const emittedText = emittedTextSinceLastAssistant.get(scope) ?? '';
                if (supersedesPriorMessages) {
                  // Refusal-fallback replacement: the superseded segments were
                  // already retracted on arrival (above); record the
                  // replacement text so kept text from earlier assistant
                  // messages survives in the accumulators (matches doGenerate).
                  if (scope === '') {
                    claimPendingRootText(text);
                    textSegments.push({
                      ...(typeof message.uuid === 'string' && { uuid: message.uuid }),
                      text,
                    });
                    syncAccumulatedText();
                  }

                  if (emittedText === text) {
                    // The replacement text was fully streamed via stream_event
                    // deltas attributable to THIS message (the window resets when
                    // each assistant message is processed, so matches against
                    // earlier/refused output cannot false-positive here); the
                    // deltas were emitted and cannot be un-streamed, so
                    // re-emitting the replacement here would duplicate output.
                    streamedTextLengths.set(scope, Math.max(streamedTextLength, text.length));
                    this.logger.debug(
                      '[claude-code] Skipping text emission for superseding assistant message (replacement already streamed)'
                    );
                  } else if (emittedText.length > 0 && text.startsWith(emittedText)) {
                    // A PREFIX of the replacement already streamed (e.g. deltas
                    // emitted 'Replace' and the final message is 'Replacement
                    // answer'). Emit only the unstreamed suffix on the SAME open
                    // part - re-emitting the full text as a new part would
                    // duplicate the prefix ('ReplaceReplacement answer').
                    if (options.responseFormat?.type !== 'json') {
                      const suffix = text.slice(emittedText.length);
                      if (suffix) {
                        emitTextDelta(currentTextPartIds.get(scope) ?? openTextPart(scope), suffix);
                      }
                    }
                    streamedTextLengths.set(scope, Math.max(streamedTextLength, text.length));
                    this.logger.debug(
                      '[claude-code] Emitted unstreamed suffix of superseding assistant message'
                    );
                  } else if (options.responseFormat?.type !== 'json') {
                    // Without stream_events the canonical replacement was never
                    // emitted. The retracted text cannot be un-streamed, so close
                    // the open text part and deliver the replacement as a NEW
                    // text part instead of dropping the model's actual answer.
                    closeCurrentTextPart(scope);
                    emitTextDelta(openTextPart(scope), text);
                    streamedTextLengths.set(scope, Math.max(streamedTextLength, text.length));
                    this.logger.debug(
                      '[claude-code] Emitted superseding assistant message as a new text part (canonical replacement)'
                    );
                  }
                } else if (hasReceivedStreamEvents) {
                  // Calculate delta: only emit text that wasn't already streamed via stream_events
                  const deltaText =
                    text.length > streamedTextLength ? text.slice(streamedTextLength) : '';

                  // Always accumulate for final result tracking. Each completed
                  // block is its own assistant message, so it is appended to the
                  // turn's earlier blocks and claims its streamed deltas (#202).
                  // The real CLI sends one block per message, each with its own
                  // uuid. A re-sent or cumulative message would be appended too,
                  // and recovery would fall back to it as the last block: the same
                  // text the earlier replace-only accumulator recovered from.
                  if (scope === '') {
                    claimPendingRootText(text);
                    textSegments.push({
                      ...(typeof message.uuid === 'string' && { uuid: message.uuid }),
                      text,
                    });
                    syncAccumulatedText();
                  }

                  // In JSON mode, we accumulate the text and extract JSON at the end
                  // Otherwise, stream any new text
                  if (options.responseFormat?.type !== 'json' && deltaText) {
                    emitTextDelta(currentTextPartIds.get(scope) ?? openTextPart(scope), deltaText);
                  }

                  // Update the streamed length to match what we now know is the full text
                  streamedTextLengths.set(scope, text.length);
                } else {
                  // No stream_events - assistant messages contain incremental text chunks
                  if (scope === '') {
                    accumulatedText += text;
                    textSegments.push({
                      ...(typeof message.uuid === 'string' && { uuid: message.uuid }),
                      text,
                    });
                  }

                  // In JSON mode, we accumulate the text and extract JSON at the end
                  // Otherwise, stream the text as it comes
                  if (options.responseFormat?.type !== 'json') {
                    emitTextDelta(currentTextPartIds.get(scope) ?? openTextPart(scope), text);
                  }
                }
              }
              // This assistant message claims all stream-event deltas of its scope
              // that preceded it — reset the attribution window for the next one.
              emittedTextSinceLastAssistant.delete(scope);
            } else if (message.type === 'user') {
              if (!message.message?.content) {
                this.logger.warn(
                  `[claude-code] Unexpected user message structure: missing content field. Message type: ${message.type}. This may indicate an SDK protocol violation.`
                );
                continue;
              }

              // A user message signals the end of the current assistant message in its
              // scope. Reset that scope's text state so its next assistant message starts
              // with a new text part. This prevents text from different assistant
              // messages from being merged together. Other scopes are untouched (#200).
              const scope = textScope(
                (message as { parent_tool_use_id?: string | null }).parent_tool_use_id
              );
              if (currentTextPartIds.has(scope)) {
                closeCurrentTextPart(scope);
                this.logger.debug('[claude-code] Closed text part due to user message');
              }
              // Reset the accumulators unconditionally: in JSON mode no text
              // part is ever opened, but prose accumulated before a tool call
              // must still be discarded so the final-object extraction (and the
              // missing-structured_output recovery) parse only the last
              // assistant turn's text.
              if (scope === '') {
                accumulatedText = '';
                textSegments.length = 0;
                pendingRootText = '';
              }
              streamedTextLengths.delete(scope);
              emittedTextSinceLastAssistant.delete(scope);

              // Extract parent_tool_use_id from SDK message for late-arriving tool results
              const sdkParentToolUseIdForResults = (
                message as { parent_tool_use_id?: string | null }
              ).parent_tool_use_id;

              const content = message.message.content;
              for (const result of this.extractToolResults(content)) {
                if (this.isRetractedToolFrame(result.id, retractedStreamToolIds, 'result')) {
                  continue;
                }
                if (internalStructuredOutputToolIds.has(result.id)) {
                  // The CLI's verdict on a StructuredOutput attempt; a rejected
                  // attempt must never be used as the answer.
                  const candidate = structuredOutputCandidates.get(result.id);
                  if (candidate && result.isError) {
                    candidate.rejected = true;
                  }
                  continue;
                }
                let state = toolStates.get(result.id);
                const toolName =
                  result.name ?? state?.name ?? ClaudeCodeLanguageModel.UNKNOWN_TOOL_NAME;

                this.logger.debug(
                  `[claude-code] Tool result received - Tool: ${toolName}, ID: ${result.id}`
                );

                if (!state) {
                  this.logger.warn(
                    `[claude-code] Received tool result for unknown tool ID: ${result.id}`
                  );
                  // Use SDK parent if available, otherwise fall back to timing-based inference
                  const resolvedParentId = isSubagentToolName(toolName)
                    ? null
                    : resolveToolParentId(
                        sdkParentToolUseIdForResults,
                        undefined,
                        getFallbackParentId
                      );
                  state = {
                    name: toolName,
                    inputStarted: false,
                    inputClosed: false,
                    callEmitted: false,
                    parentToolCallId: resolvedParentId,
                  };
                  toolStates.set(result.id, state);
                  // Synthesize input lifecycle to preserve ordering when no prior tool_use was seen
                  if (!state.inputStarted) {
                    controller.enqueue({
                      type: 'tool-input-start',
                      id: result.id,
                      toolName,
                      providerExecuted: true,
                      dynamic: true, // V4 field: indicates tool is provider-defined
                      providerMetadata: {
                        'claude-code': {
                          parentToolCallId: state.parentToolCallId ?? null,
                        },
                      },
                    });
                    state.inputStarted = true;
                  }
                  if (!state.inputClosed) {
                    controller.enqueue({
                      type: 'tool-input-end',
                      id: result.id,
                    });
                    state.inputClosed = true;
                  }
                }
                state.name = toolName;

                emitToolCall(result.id, state);

                // Remove Task tools from active set when they complete
                if (isSubagentToolName(toolName)) {
                  activeTaskTools.delete(result.id);
                }

                controller.enqueue(
                  this.buildToolResultPart(
                    result.id,
                    toolName,
                    result.result,
                    result.isError,
                    state.parentToolCallId
                  )
                );
              }
              // Handle tool errors
              for (const error of this.extractToolErrors(content)) {
                if (this.isRetractedToolFrame(error.id, retractedStreamToolIds, 'error')) {
                  continue;
                }
                if (internalStructuredOutputToolIds.has(error.id)) {
                  const candidate = structuredOutputCandidates.get(error.id);
                  if (candidate) {
                    candidate.rejected = true;
                  }
                  continue;
                }
                let state = toolStates.get(error.id);
                const toolName =
                  error.name ?? state?.name ?? ClaudeCodeLanguageModel.UNKNOWN_TOOL_NAME;

                this.logger.debug(
                  `[claude-code] Tool error received - Tool: ${toolName}, ID: ${error.id}`
                );

                if (!state) {
                  this.logger.warn(
                    `[claude-code] Received tool error for unknown tool ID: ${error.id}`
                  );
                  // Use SDK parent if available, otherwise fall back to timing-based inference
                  const errorResolvedParentId = isSubagentToolName(toolName)
                    ? null
                    : resolveToolParentId(
                        sdkParentToolUseIdForResults,
                        undefined,
                        getFallbackParentId
                      );
                  state = {
                    name: toolName,
                    inputStarted: false,
                    inputClosed: false,
                    callEmitted: false,
                    parentToolCallId: errorResolvedParentId,
                  };
                  toolStates.set(error.id, state);
                  // Synthesize input lifecycle to preserve ordering when no prior tool_use was seen
                  if (!state.inputStarted) {
                    controller.enqueue({
                      type: 'tool-input-start',
                      id: error.id,
                      toolName,
                      providerExecuted: true,
                      dynamic: true, // V4 field: indicates tool is provider-defined
                      providerMetadata: {
                        'claude-code': {
                          parentToolCallId: state.parentToolCallId ?? null,
                        },
                      },
                    });
                    state.inputStarted = true;
                  }
                  if (!state.inputClosed) {
                    controller.enqueue({
                      type: 'tool-input-end',
                      id: error.id,
                    });
                    state.inputClosed = true;
                  }
                }

                // Ensure tool-call is emitted before the errored tool-result
                emitToolCall(error.id, state);

                // Remove Task tools from active set when they error
                if (isSubagentToolName(toolName)) {
                  activeTaskTools.delete(error.id);
                }

                controller.enqueue(
                  this.buildErroredToolResultPart(
                    error.id,
                    toolName,
                    error.error,
                    state.parentToolCallId
                  )
                );
              }
            } else if (message.type === 'result') {
              done();
              this.mergeResultPermissionDenials(message, metadataTracking);

              // Handle is_error flag in result message (e.g., auth failures or
              // unchecked auto-mode denials). SDKResultSuccess carries text in
              // `result`; SDKResultError carries details in `errors`.
              if ('is_error' in message && message.is_error === true) {
                throw this.buildResultError(message, lastAssistantErrorKind);
              }

              // Handle structured output errors (SDK 0.1.45+)
              // Use string comparison to support new SDK subtypes not yet in TypeScript definitions
              if ((message.subtype as string) === 'error_max_structured_output_retries') {
                throw new Error(
                  'Failed to generate valid structured output after maximum retries. The model could not produce a response matching the required schema.'
                );
              }

              this.logger.info(
                `[claude-code] Stream completed - Session: ${message.session_id}, Cost: $${message.total_cost_usd?.toFixed(4) ?? 'N/A'}, Duration: ${message.duration_ms ?? 'N/A'}ms`
              );

              if ('usage' in message) {
                usage = convertClaudeCodeUsage(message.usage);

                this.logger.debug(
                  `[claude-code] Stream token usage - Input: ${usage.inputTokens.total}, Output: ${usage.outputTokens.total}`
                );
              }

              const stopReason =
                'stop_reason' in message
                  ? ((message as Record<string, unknown>).stop_reason as string | null | undefined)
                  : undefined;
              let finishReason: LanguageModelV4FinishReason = mapClaudeCodeFinishReason(
                message.subtype,
                stopReason
              );

              // Store session ID in the model instance
              this.setSessionId(message.session_id);
              this.completeGuardedRewind(queryOptions, message);

              // Use structured output from SDK if available (native JSON schema support)
              const structuredOutput =
                'structured_output' in message ? message.structured_output : undefined;
              if (structuredOutput !== undefined && finishReason.unified === 'tool-calls') {
                // Claude Code implements native structured output via an internal
                // StructuredOutput tool. AI SDK v7 only treats completed object
                // generation as parseable when the final step stops, so normalize
                // successful structured output while preserving the raw CLI reason.
                finishReason = { unified: 'stop', raw: finishReason.raw };
              }

              this.logger.debug(`[claude-code] Stream finish reason: ${finishReason.unified}`);

              // Check if we've already streamed JSON via input_json_delta
              const alreadyStreamedJson =
                hasStreamedJson &&
                options.responseFormat?.type === 'json' &&
                hasReceivedStreamEvents;

              if (alreadyStreamedJson) {
                // We've already streamed JSON deltas; only close the text part if it's still open.
                closeAllCurrentTextParts();
              } else if (structuredOutput !== undefined) {
                // Emit structured output as text (fallback when streaming didn't occur)
                const jsonTextId = generateId();
                const jsonText = JSON.stringify(structuredOutput);
                controller.enqueue({
                  type: 'text-start',
                  id: jsonTextId,
                });
                controller.enqueue({
                  type: 'text-delta',
                  id: jsonTextId,
                  delta: jsonText,
                });
                controller.enqueue({
                  type: 'text-end',
                  id: jsonTextId,
                });
              } else if (
                options.responseFormat?.type === 'json' &&
                options.responseFormat.schema !== undefined &&
                finishReason.unified === 'stop'
              ) {
                // Loud failure / graceful recovery (mirrors doGenerate): the
                // CLI can return a SUCCESSFUL result without structured_output
                // when the schema contains constructs it cannot enforce,
                // silently falling back to prose. Try to recover JSON from the
                // accumulated prose; otherwise fail with a descriptive,
                // non-retryable error instead of streaming prose that ends in
                // an opaque AI_NoObjectGeneratedError downstream.
                // Prefer the latest StructuredOutput attempt the CLI did not
                // reject, then fall back to the last turn's prose: all of its
                // root blocks joined, then its last root block alone.
                let recoveredJsonText: string | undefined;
                for (const candidate of [...structuredOutputCandidates.values()].reverse()) {
                  if (candidate.rejected) continue;
                  recoveredJsonText = extractJsonObjectText(candidate.text);
                  if (recoveredJsonText !== undefined) break;
                }
                recoveredJsonText ??=
                  extractJsonObjectText(accumulatedText) ??
                  extractJsonObjectText(textSegments[textSegments.length - 1]?.text ?? '');
                if (recoveredJsonText === undefined) {
                  throw createAPICallError({
                    message: MISSING_STRUCTURED_OUTPUT_ERROR_MESSAGE,
                    promptExcerpt: sliceUnitsWellFormed(messagesPrompt, 200),
                    isRetryable: false,
                  });
                }
                this.logger.warn(
                  '[claude-code] outputFormat was requested but the CLI returned no structured_output; recovered JSON by parsing the prose response. The schema likely contains constructs the CLI cannot enforce - see the README structured-output limitations.'
                );
                closeAllCurrentTextParts();
                const recoveredTextId = generateId();
                controller.enqueue({
                  type: 'text-start',
                  id: recoveredTextId,
                });
                controller.enqueue({
                  type: 'text-delta',
                  id: recoveredTextId,
                  delta: recoveredJsonText,
                });
                controller.enqueue({
                  type: 'text-end',
                  id: recoveredTextId,
                });
              } else if (currentTextPartIds.size > 0) {
                // Close the text parts that are still open (non-JSON mode)
                closeAllCurrentTextParts();
              } else if (accumulatedText && !textEmitted) {
                // Fallback for JSON mode without schema: emit accumulated text
                // This handles the case where responseFormat.type === 'json' but no schema
                // was provided, so the SDK returns plain text instead of structured_output.
                // JSON mode buffers text without emitting it, so the check is whether
                // text was emitted, not whether a text block started (#203).
                const fallbackTextId = generateId();
                controller.enqueue({
                  type: 'text-start',
                  id: fallbackTextId,
                });
                controller.enqueue({
                  type: 'text-delta',
                  id: fallbackTextId,
                  delta: accumulatedText,
                });
                controller.enqueue({
                  type: 'text-end',
                  id: fallbackTextId,
                });
              }

              finalizeToolCalls();

              // Prepare JSON-safe warnings for provider metadata
              const warningsJson = this.serializeWarningsForMetadata(streamWarnings);

              controller.enqueue({
                type: 'finish',
                finishReason,
                usage,
                providerMetadata: {
                  'claude-code': {
                    sessionId: message.session_id,
                    ...(message.total_cost_usd !== undefined && {
                      costUsd: message.total_cost_usd,
                    }),
                    ...(message.duration_ms !== undefined && { durationMs: message.duration_ms }),
                    ...(message.modelUsage !== undefined && {
                      modelUsage: message.modelUsage as unknown as JSONValue,
                    }),
                    // SDK 0.3.x timing metadata (ttft_* only present on SDKResultSuccess)
                    ...('ttft_ms' in message &&
                      message.ttft_ms !== undefined && { ttftMs: message.ttft_ms }),
                    ...('ttft_stream_ms' in message &&
                      message.ttft_stream_ms !== undefined && {
                        ttftStreamMs: message.ttft_stream_ms,
                      }),
                    ...('time_to_request_ms' in message &&
                      message.time_to_request_ms !== undefined && {
                        timeToRequestMs: message.time_to_request_ms,
                      }),
                    ...('warm_spare_claimed' in message &&
                      message.warm_spare_claimed !== undefined && {
                        warmSpareClaimed: message.warm_spare_claimed,
                      }),
                    ...(message.terminal_reason !== undefined && {
                      terminalReason: message.terminal_reason,
                    }),
                    ...(metadataTracking.apiRetries > 0 && {
                      apiRetries: metadataTracking.apiRetries,
                    }),
                    ...(metadataTracking.permissionDenials.length > 0 && {
                      permissionDenials: metadataTracking.permissionDenials as unknown as JSONValue,
                    }),
                    ...(metadataTracking.taskEvents.length > 0 && {
                      taskEvents: metadataTracking.taskEvents as unknown as JSONValue,
                    }),
                    ...(metadataTracking.hookEvents.length > 0 && {
                      hookEvents: metadataTracking.hookEvents as unknown as JSONValue,
                    }),
                    ...(metadataTracking.mcpServers !== undefined && {
                      mcpServers: metadataTracking.mcpServers as unknown as JSONValue,
                    }),
                    ...(metadataTracking.mirrorErrors.length > 0 && {
                      mirrorErrors: metadataTracking.mirrorErrors as unknown as JSONValue,
                    }),
                    ...(metadataTracking.estimatedThinkingTokens > 0 && {
                      estimatedThinkingTokens: metadataTracking.estimatedThinkingTokens,
                    }),
                    // JSON validation warnings are collected during streaming and included
                    // in providerMetadata since the AI SDK's finish event doesn't support
                    // a top-level warnings field (unlike stream-start which was already emitted)
                    ...(streamWarnings.length > 0 && {
                      warnings: warningsJson as unknown as JSONValue,
                    }),
                  },
                },
              });
              controller.close();

              // The prompt_suggestion message (promptSuggestions: true) arrives
              // AFTER the result message, so the AI SDK stream has already
              // finished above. The CLI emits prompt_suggestion only when
              // promptSuggestions is true; when it is unset/disabled, the CLI ends
              // the stream promptly after result, so the bounded drain exits
              // immediately. Keep the drain for onSdkMessage observability of any
              // post-result messages; everyone else keeps the immediate
              // return-on-result behavior.
              const effectivePromptSuggestions =
                sdkOptions?.promptSuggestions ?? this.settings.promptSuggestions;
              const shouldDrainPromptSuggestion =
                effectivePromptSuggestions !== false &&
                (this.settings.onPromptSuggestion !== undefined ||
                  this.settings.onSdkMessage !== undefined);
              if (shouldDrainPromptSuggestion) {
                await this.drainPromptSuggestion(sdkIterator, this.settings.onPromptSuggestion);
              }
              return;
            } else if (message.type === 'system' && message.subtype === 'init') {
              this.logMcpConnectionIssues(message.mcp_servers);
              this.trackMcpStatusFromInit(message, metadataTracking);

              // Store session ID for future use
              this.setSessionId(message.session_id);

              this.logger.info(`[claude-code] Stream session initialized: ${message.session_id}`);

              // Emit response metadata when session is initialized
              controller.enqueue({
                type: 'response-metadata',
                id: message.session_id,
                timestamp: new Date(),
                modelId: this.modelId,
              });
            } else if (message.type === 'system') {
              this.handleSystemMessage(
                message,
                metadataTracking,
                buildRetractionEvictor(evictLive)
              );
            } else if (message.type === 'prompt_suggestion') {
              // Defensive: normally arrives after the result message (handled by
              // the post-finish drain above), but consume it here if it arrives early.
              this.logger.debug('[claude-code] Received prompt suggestion');
              this.settings.onPromptSuggestion?.(message.suggestion);
            }
          }

          finalizeToolCalls();
          this.logger.debug('[claude-code] Stream finalized, closing stream');
          controller.close();
        } catch (error: unknown) {
          done();

          this.logger.debug(
            `[claude-code] Error during doStream: ${error instanceof Error ? error.message : String(error)}`
          );

          if (isClaudeCodeTruncationError(error, accumulatedText)) {
            this.logger.warn(
              `[claude-code] Detected truncated stream response, returning ${accumulatedText.length} characters of buffered text`
            );
            const truncationWarning: SharedV4Warning = {
              type: 'other',
              message: CLAUDE_CODE_TRUNCATION_WARNING,
            };
            streamWarnings.push(truncationWarning);

            if (currentTextPartIds.size > 0) {
              closeAllCurrentTextParts();
            } else if (accumulatedText && !textEmitted) {
              const fallbackTextId = generateId();
              controller.enqueue({
                type: 'text-start',
                id: fallbackTextId,
              });
              controller.enqueue({
                type: 'text-delta',
                id: fallbackTextId,
                delta: accumulatedText,
              });
              controller.enqueue({
                type: 'text-end',
                id: fallbackTextId,
              });
            }

            finalizeToolCalls();

            const warningsJson = this.serializeWarningsForMetadata(streamWarnings);

            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'length', raw: 'truncation' },
              usage,
              providerMetadata: {
                'claude-code': {
                  ...(this.sessionId !== undefined && { sessionId: this.sessionId }),
                  truncated: true,
                  ...(metadataTracking.apiRetries > 0 && {
                    apiRetries: metadataTracking.apiRetries,
                  }),
                  ...(metadataTracking.permissionDenials.length > 0 && {
                    permissionDenials: metadataTracking.permissionDenials as unknown as JSONValue,
                  }),
                  ...(metadataTracking.taskEvents.length > 0 && {
                    taskEvents: metadataTracking.taskEvents as unknown as JSONValue,
                  }),
                  ...(metadataTracking.hookEvents.length > 0 && {
                    hookEvents: metadataTracking.hookEvents as unknown as JSONValue,
                  }),
                  ...(metadataTracking.mcpServers !== undefined && {
                    mcpServers: metadataTracking.mcpServers as unknown as JSONValue,
                  }),
                  ...(metadataTracking.mirrorErrors.length > 0 && {
                    mirrorErrors: metadataTracking.mirrorErrors as unknown as JSONValue,
                  }),
                  ...(metadataTracking.estimatedThinkingTokens > 0 && {
                    estimatedThinkingTokens: metadataTracking.estimatedThinkingTokens,
                  }),
                  ...(streamWarnings.length > 0 && {
                    warnings: warningsJson as unknown as JSONValue,
                  }),
                },
              },
            });

            controller.close();
            return;
          }

          finalizeToolCalls();
          let errorToEmit: unknown;

          // Special handling for AbortError to preserve abort signal reason
          if (isAbortError(error) || isSdkAbortWithCallerReason(error, options.abortSignal)) {
            errorToEmit = options.abortSignal?.aborted ? options.abortSignal.reason : error;
          } else {
            // Use unified error handler
            errorToEmit = this.handleClaudeCodeError(error, messagesPrompt, collectedStderr);
          }

          // Emit error as a stream part
          controller.enqueue({
            type: 'error',
            error: errorToEmit,
          });

          controller.close();
        } finally {
          if (options.abortSignal && abortListener) {
            options.abortSignal.removeEventListener('abort', abortListener);
          }
        }
      },
      cancel: () => {
        if (options.abortSignal && abortListener) {
          options.abortSignal.removeEventListener('abort', abortListener);
        }
      },
    });

    return {
      stream,
      request: {
        body: messagesPrompt,
      },
    };
  }

  private serializeWarningsForMetadata(warnings: SharedV4Warning[]): JSONValue {
    const result = warnings.map((warning) => {
      const base: Record<string, string> = { type: warning.type };

      switch (warning.type) {
        case 'unsupported':
        case 'compatibility':
          base.feature = warning.feature;
          if (warning.details !== undefined) {
            base.details = warning.details;
          }
          break;
        case 'deprecated':
          base.setting = warning.setting;
          base.message = warning.message;
          break;
        case 'other':
          base.message = warning.message;
          break;
      }

      return base;
    });
    return result as unknown as JSONValue;
  }
}

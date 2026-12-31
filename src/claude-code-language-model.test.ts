import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { ClaudeCodeLanguageModel } from './claude-code-language-model.js';
import { createClaudeCode } from './claude-code-provider.js';
import {
  getErrorMetadata,
  isAccountStateError,
  isAuthenticationError,
  isTimeoutError,
} from './errors.js';
import type {
  ClaudeCodeHookEvent,
  ClaudeCodeMcpStatusEvent,
  ClaudeCodeQueryController,
  ClaudeCodeSettings,
  ClaudeCodeTaskEvent,
  Logger,
} from './types.js';
import {
  APICallError,
  LoadAPIKeyError,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4StreamPart,
  type SharedV4Warning,
} from '@ai-sdk/provider';

type ExtendedStreamPart = LanguageModelV4StreamPart;

// Mock the SDK module with factory function
vi.mock('@anthropic-ai/claude-agent-sdk', () => {
  return {
    query: vi.fn(),
    // Note: real SDK may not export AbortError at runtime; test mock provides it
    AbortError: class AbortError extends Error {
      constructor(message?: string) {
        super(message);
        this.name = 'AbortError';
      }
    },
  };
});

// Import the mocked module to get typed references
import { query as mockQuery, AbortError as MockAbortError } from '@anthropic-ai/claude-agent-sdk';
import type {
  McpServerStatus,
  OnElicitation,
  Query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';

const IMAGE_STREAMING_WARNING_MESSAGE_FRAGMENT =
  'Claude Agent SDK image input requires streaming input';

function attemptObserverMutation(mutator: () => void): void {
  try {
    mutator();
  } catch {
    return;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function expectJsonRoundTrip(value: unknown): void {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error('Expected value to be JSON serializable');
  }
  expect(JSON.parse(serialized)).toEqual(value);
}

describe('ClaudeCodeLanguageModel', () => {
  let model: ClaudeCodeLanguageModel;

  beforeEach(() => {
    vi.clearAllMocks();

    model = new ClaudeCodeLanguageModel({
      id: 'sonnet',
      settings: {},
    });
  });

  describe('guarded rewind reuse', () => {
    const callOptions: LanguageModelV4CallOptions = {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'next turn' }] }],
    };
    type Method = 'doGenerate' | 'doStream';
    async function invoke(instance: ClaudeCodeLanguageModel, method: Method) {
      if (method === 'doGenerate') return instance.doGenerate(callOptions);
      const { stream } = await instance.doStream(callOptions);
      for await (const part of stream as unknown as AsyncIterable<LanguageModelV4StreamPart>) {
        if (part.type === 'error') throw part.error;
      }
    }
    function success(sessionId: string) {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'system', subtype: 'init', session_id: sessionId };
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: sessionId,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
    }

    describe.each([
      ['doGenerate', 'doGenerate'],
      ['doGenerate', 'doStream'],
      ['doStream', 'doGenerate'],
      ['doStream', 'doStream'],
    ] as const)('%s then %s', (firstMethod, nextMethod) => {
      it.each([
        { overrides: false, fork: false },
        { overrides: true, fork: false },
        { overrides: false, fork: true },
        { overrides: true, fork: true },
      ])(
        'continues the resulting session ($overrides overrides, $fork fork)',
        async ({ overrides, fork }) => {
          const target = Object.freeze({
            resume: 'source-session',
            continue: true,
            resumeSessionAt: 'kept-message',
            resumeDropsTurn: 'discarded-prompt',
            ...(fork ? { forkSession: true, sessionId: 'fork-session' } : {}),
          });
          const settings: ClaudeCodeSettings = Object.freeze(
            overrides
              ? {
                  resume: 'shadowed-source',
                  resumeSessionAt: 'shadowed-message',
                  resumeDropsTurn: 'shadowed-prompt',
                  sdkOptions: target,
                }
              : { ...target, sdkOptions: Object.freeze({ resumeDropsTurn: undefined }) }
          );
          const instance = new ClaudeCodeLanguageModel({ id: 'sonnet', settings });
          const resultingSession = fork ? 'fork-session' : 'source-session';
          vi.mocked(mockQuery).mockImplementation(() => success(resultingSession) as any);
          await invoke(instance, firstMethod);
          expect(vi.mocked(mockQuery).mock.calls[0]?.[0].options).toMatchObject(target);

          // Two subsequent calls must append to the result, not rewind/fork again.
          await invoke(instance, nextMethod);
          await invoke(instance, firstMethod);
          for (const call of vi.mocked(mockQuery).mock.calls.slice(1)) {
            expect(call[0].options?.resume).toBe(resultingSession);
            for (const key of [
              'resumeSessionAt',
              'resumeDropsTurn',
              'forkSession',
              'sessionId',
              'continue',
            ]) {
              expect(call[0].options).not.toHaveProperty(key);
            }
          }
          // Consumption belongs to the model, never the caller's shared settings.
          const separateInstance = new ClaudeCodeLanguageModel({ id: 'sonnet', settings });
          await invoke(separateInstance, nextMethod);
          expect(vi.mocked(mockQuery).mock.calls[3]?.[0].options).toMatchObject(target);
        }
      );
    });

    describe.each(['doGenerate', 'doStream'] as const)('%s failures', (method) => {
      it.each(['init-then-throw', 'init-then-abort', 'error-result', 'error-subtype'] as const)(
        'does not consume a pending rewind after %s',
        async (failure) => {
          const target = {
            resume: 'source-session',
            resumeSessionAt: 'kept-message',
            resumeDropsTurn: 'discarded-prompt',
          };
          const instance = new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: { sdkOptions: target },
          });
          vi.mocked(mockQuery)
            .mockReturnValueOnce({
              async *[Symbol.asyncIterator]() {
                yield { type: 'system', subtype: 'init', session_id: 'failed-session' };
                if (failure === 'init-then-abort') throw new MockAbortError('Request aborted');
                if (failure === 'init-then-throw')
                  throw new Error('Resume rejected by --resume-drops-turn: wrong turn');
                yield {
                  type: 'result',
                  subtype: failure === 'error-result' ? 'success' : 'error_during_execution',
                  is_error: true,
                  result: 'Resume rejected by --resume-drops-turn: wrong turn',
                  errors: ['Resume rejected by --resume-drops-turn: wrong turn'],
                  session_id: 'failed-session',
                  usage: { input_tokens: 0, output_tokens: 0 },
                };
              },
            } as any)
            .mockReturnValue(success('source-session') as any);
          await expect(invoke(instance, method)).rejects.toThrow(
            failure === 'init-then-abort' ? /abort/i : 'Resume rejected by --resume-drops-turn:'
          );
          await invoke(instance, method);
          expect(vi.mocked(mockQuery).mock.calls[1]?.[0].options).toMatchObject(target);
        }
      );

      it('does not consume a non-success result even when is_error is false', async () => {
        const target = {
          resume: 'source-session',
          resumeSessionAt: 'kept-message',
          resumeDropsTurn: 'discarded-prompt',
        };
        const instance = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: target });
        vi.mocked(mockQuery)
          .mockReturnValueOnce({
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'result',
                subtype: 'error_max_turns',
                is_error: false,
                session_id: 'incomplete-session',
                usage: { input_tokens: 0, output_tokens: 0 },
              };
            },
          } as any)
          .mockReturnValue(success('source-session') as any);
        await invoke(instance, method);
        await invoke(instance, method);
        expect(vi.mocked(mockQuery).mock.calls[1]?.[0].options).toMatchObject(target);
      });

      it('leaves unguarded resumeSessionAt behavior unchanged', async () => {
        const target = {
          resume: 'source-session',
          resumeSessionAt: 'kept-message',
          forkSession: true,
        };
        const instance = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: target });
        vi.mocked(mockQuery).mockImplementation(() => success('fork-session') as any);
        await invoke(instance, method);
        await invoke(instance, method);
        expect(vi.mocked(mockQuery).mock.calls[1]?.[0].options).toMatchObject(target);
      });
    });
  });

  describe('doGenerate', () => {
    it('invokes onQueryCreated with the query response', async () => {
      const onQueryCreated = vi.fn();
      const modelWithHook = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onQueryCreated } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-onquery',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithHook.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      expect(onQueryCreated).toHaveBeenCalledTimes(1);
      expect(onQueryCreated).toHaveBeenCalledWith(mockResponse);
    });

    it('invokes onQueryControllerCreated with a controller without replacing raw onQueryCreated', async () => {
      const interrupt = vi.fn(async () => {});
      const onQueryCreated = vi.fn();
      let capturedController: ClaudeCodeQueryController | undefined;
      const onQueryControllerCreated = vi.fn((controller: ClaudeCodeQueryController) => {
        capturedController = controller;
      });
      const modelWithHooks = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onQueryCreated, onQueryControllerCreated },
      });

      const mockResponse = {
        interrupt,
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-onquery-controller',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      // Query double implements only the AsyncIterable/control surface exercised here.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      await modelWithHooks.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      });

      expect(onQueryCreated).toHaveBeenCalledWith(mockResponse);
      expect(onQueryControllerCreated).toHaveBeenCalledWith(
        expect.objectContaining({ rawQuery: mockResponse })
      );
      if (capturedController === undefined) {
        throw new Error('Expected onQueryControllerCreated to receive a controller');
      }
      await capturedController.interrupt();
      expect(interrupt).toHaveBeenCalledTimes(1);
    });

    it('isolates onQueryControllerCreated throw/reject failures in doGenerate', async () => {
      const failures = [
        {
          label: 'sync throw',
          callback: () => {
            throw new Error('controller observer failed');
          },
        },
        {
          label: 'async reject',
          callback: async () => {
            throw new Error('controller observer rejected');
          },
        },
      ];

      for (const failure of failures) {
        const warn = vi.fn();
        const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
        const onQueryControllerCreated = vi.fn(failure.callback);
        const modelWithHook = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: { logger, onQueryControllerCreated },
        });
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              session_id: `gen-controller-isolation-${failure.label}`,
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
        } as unknown as Query; // Minimal Query double; this path only consumes AsyncIterable.
        vi.mocked(mockQuery).mockReturnValue(mockResponse);

        const result = await modelWithHook.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        });

        expect(result.finishReason.unified).toBe('stop');
        expect(onQueryControllerCreated).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => {
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('onQueryControllerCreated callback failed')
          );
        });
      }
    });

    it('uses AsyncIterable prompt when streamingInput auto and canUseTool provided', async () => {
      const hooks = {} as any;
      const canUseTool = async () => ({ behavior: 'allow', updatedInput: {} });
      const modelWithStream = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { hooks, canUseTool, streamingInput: 'auto' } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's2',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithStream.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call).toBeDefined();
      // AsyncIterable check
      expect(typeof call.prompt?.[Symbol.asyncIterator]).toBe('function');
    });

    it('auto-enables streaming input for image prompts when streamingInput is auto', async () => {
      const modelWithImages = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { streamingInput: 'auto' },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'img-session',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };

      let promptContentPromise:
        | Promise<SDKUserMessage['message']['content'] | undefined>
        | undefined;

      const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> => {
        return Boolean(
          value &&
          typeof value === 'object' &&
          Symbol.asyncIterator in value &&
          typeof (value as Record<PropertyKey, unknown>)[Symbol.asyncIterator] === 'function'
        );
      };

      vi.mocked(mockQuery).mockImplementation(({ prompt }) => {
        if (isAsyncIterable(prompt)) {
          const iterator = prompt[Symbol.asyncIterator]();
          promptContentPromise = iterator
            .next()
            .then(({ value }) => (value as SDKUserMessage | undefined)?.message?.content);
        }
        return mockResponse as unknown as Query;
      });

      // The tagged file prompt shape is the behavior under test.
      const result = await modelWithImages.doGenerate({
        prompt: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this image.' },
              {
                type: 'file',
                mediaType: 'image/png',
                data: { type: 'url', url: 'data:image/png;base64,aGVsbG8=' },
              },
            ],
          },
        ],
      } as unknown as LanguageModelV4CallOptions);

      expect(promptContentPromise).toBeDefined();
      const content = await promptContentPromise;
      expect(content).toEqual([
        { type: 'text', text: 'Human: Describe this image.' },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: 'aGVsbG8=',
          },
        },
      ]);
      expect(result.warnings).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining(IMAGE_STREAMING_WARNING_MESSAGE_FRAGMENT),
          }),
        ])
      );
    });

    it('keeps string prompt when streamingInput off even if canUseTool provided', async () => {
      const modelWithOff = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
          streamingInput: 'off',
        } as any,
      });
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's3',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithOff.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(typeof call.prompt).toBe('string');
    });

    it.each([undefined, 'host', 'none'] as const)(
      'rejects conflicting permission handlers with permissionPrompts=%s',
      async (permissionPrompts) => {
        const model = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: {
            canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
            permissionPromptToolName: 'stdio',
            permissionPrompts,
            streamingInput: 'auto',
          } as any,
        });

        const promise = model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);
        await expect(promise).rejects.toThrow(/cannot be used with permissionPromptToolName/);
      }
    );
    it('should pass through hooks and canUseTool to SDK query options', async () => {
      const preToolHook = async () => ({ continue: true });
      const hooks = { PreToolUse: [{ hooks: [preToolHook] }] } as any;
      const canUseTool = async () => ({ behavior: 'allow', updatedInput: {} });

      const modelWithCallbacks = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { hooks, canUseTool } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's1',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithCallbacks.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      expect(vi.mocked(mockQuery)).toHaveBeenCalled();
      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(call?.options?.hooks).toBe(hooks);
      expect(call?.options?.canUseTool).toBe(canUseTool);
    });

    it('should merge base env with settings.env and allow undefined values', async () => {
      const originalMerge = process.env.C2_TEST_MERGE;
      const originalOverride = process.env.C2_TEST_OVERRIDE;
      const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
      try {
        process.env.C2_TEST_MERGE = 'from-process';
        process.env.C2_TEST_OVERRIDE = 'original';
        process.env.CLAUDE_CONFIG_DIR = 'from-process';

        const modelWithEnv = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: {
            env: {
              CUSTOM_ENV: 'custom',
              C2_TEST_OVERRIDE: 'override',
              C2_TEST_UNDEF: undefined,
            },
          } as any,
        });

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 's-env',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
        };
        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        await modelWithEnv.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);

        const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect(call).toBeDefined();
        expect(call.options).toBeDefined();
        expect(call.options.env).toBeDefined();
        // Provided vars
        expect(call.options.env.CUSTOM_ENV).toBe('custom');
        expect(call.options.env.C2_TEST_OVERRIDE).toBe('override');
        // Whitelisted from process.env
        expect(call.options.env.CLAUDE_CONFIG_DIR).toBe('from-process');
        expect('C2_TEST_MERGE' in call.options.env).toBe(false);
        // Undefined values are preserved (key exists with undefined)
        expect('C2_TEST_UNDEF' in call.options.env).toBe(true);
        expect(call.options.env.C2_TEST_UNDEF).toBeUndefined();
      } finally {
        if (originalMerge === undefined) {
          delete process.env.C2_TEST_MERGE;
        } else {
          process.env.C2_TEST_MERGE = originalMerge;
        }
        if (originalOverride === undefined) {
          delete process.env.C2_TEST_OVERRIDE;
        } else {
          process.env.C2_TEST_OVERRIDE = originalOverride;
        }
        if (originalClaudeConfigDir === undefined) {
          delete process.env.CLAUDE_CONFIG_DIR;
        } else {
          process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
        }
      }
    });

    it('should always pass an allowlisted env to SDK options when settings.env is undefined', async () => {
      const modelNoEnv = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {},
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-noenv',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelNoEnv.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call).toBeDefined();
      expect(call.options).toBeDefined();
      // SDK 0.3.x replaces the subprocess env entirely, so the provider always
      // constructs the env from the sanitizing allowlist.
      expect(call.options.env).toBeDefined();
      if (process.env.PATH !== undefined) {
        expect(call.options.env.PATH).toBe(process.env.PATH);
      }
    });

    it('should inherit prefix-matched env vars (ANTHROPIC_/CLAUDE_/AWS_/GOOGLE_) and exact network vars', async () => {
      const testKeys = [
        'ANTHROPIC_TEST_X',
        'CLAUDE_TEST_X',
        'AWS_TEST_X',
        'GOOGLE_TEST_X',
        'HTTPS_PROXY',
        'NO_PROXY',
        'NODE_EXTRA_CA_CERTS',
        'GCLOUD_PROJECT',
        'CLOUD_ML_REGION',
        'NOT_ALLOWLISTED_TEST_X',
      ] as const;
      const original: Record<string, string | undefined> = {};
      for (const key of testKeys) original[key] = process.env[key];
      try {
        for (const key of testKeys) process.env[key] = `value-${key}`;

        const modelNoEnv = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: {},
        });

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 's-prefix-env',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
        };
        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        await modelNoEnv.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);

        const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        const env = call.options.env;
        expect(env).toBeDefined();
        // Prefix-matched inheritance
        expect(env.ANTHROPIC_TEST_X).toBe('value-ANTHROPIC_TEST_X');
        expect(env.CLAUDE_TEST_X).toBe('value-CLAUDE_TEST_X');
        expect(env.AWS_TEST_X).toBe('value-AWS_TEST_X');
        expect(env.GOOGLE_TEST_X).toBe('value-GOOGLE_TEST_X');
        // Exact-key network/cloud allowlist
        expect(env.HTTPS_PROXY).toBe('value-HTTPS_PROXY');
        expect(env.NO_PROXY).toBe('value-NO_PROXY');
        expect(env.NODE_EXTRA_CA_CERTS).toBe('value-NODE_EXTRA_CA_CERTS');
        expect(env.GCLOUD_PROJECT).toBe('value-GCLOUD_PROJECT');
        expect(env.CLOUD_ML_REGION).toBe('value-CLOUD_ML_REGION');
        // Non-allowlisted vars are not inherited
        expect('NOT_ALLOWLISTED_TEST_X' in env).toBe(false);
      } finally {
        for (const key of testKeys) {
          if (original[key] === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = original[key];
          }
        }
      }
    });

    it('should omit SSH agent env vars by default and forward SSH_AUTH_SOCK when explicitly supplied', async () => {
      const sshKeys = ['SSH_AUTH_SOCK', 'SSH_AGENT_PID'] as const;
      const original: Record<string, string | undefined> = {};
      for (const key of sshKeys) original[key] = process.env[key];

      const mockResponse = () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-ssh-env',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      });

      try {
        process.env.SSH_AUTH_SOCK = '/tmp/ssh-agent-test.sock';
        process.env.SSH_AGENT_PID = '42424';

        // Default: both SSH vars are omitted even when set on the host
        vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
        const modelDefault = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: {} });
        await modelDefault.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);
        let call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect('SSH_AUTH_SOCK' in call.options.env).toBe(false);
        expect('SSH_AGENT_PID' in call.options.env).toBe(false);

        // Unrelated per-model env still keeps both SSH vars omitted
        vi.mocked(mockQuery).mockClear();
        vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
        const modelOtherEnv = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: { env: { LANG: 'C' } },
        });
        await modelOtherEnv.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);
        call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect(call.options.env.LANG).toBe('C');
        expect('SSH_AUTH_SOCK' in call.options.env).toBe(false);
        expect('SSH_AGENT_PID' in call.options.env).toBe(false);

        // Explicit opt-in forwards SSH_AUTH_SOCK without requiring SSH_AGENT_PID
        vi.mocked(mockQuery).mockClear();
        vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
        const modelOptIn = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: { env: { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } },
        });
        await modelOptIn.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);
        call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect(call.options.env.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent-test.sock');
        expect('SSH_AGENT_PID' in call.options.env).toBe(false);
      } finally {
        for (const key of sshKeys) {
          if (original[key] === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = original[key];
          }
        }
      }
    });

    it('should default CLAUDE_AGENT_SDK_CLIENT_APP and allow overrides', async () => {
      const originalClientApp = process.env.CLAUDE_AGENT_SDK_CLIENT_APP;
      try {
        delete process.env.CLAUDE_AGENT_SDK_CLIENT_APP;

        const mockResponse = () => ({
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 's-client-app',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
        });

        // Default applied when not set anywhere
        const modelDefault = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: {} });
        vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
        await modelDefault.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);
        let call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        // Sync check: the hardcoded PROVIDER_VERSION constant must match
        // package.json so the telemetry identifier never reports a stale version.
        const pkgVersion = JSON.parse(
          readFileSync(new URL('../package.json', import.meta.url), 'utf8')
        ).version as string;
        expect(call.options.env.CLAUDE_AGENT_SDK_CLIENT_APP).toBe(
          `ai-sdk-provider-claude-code/${pkgVersion}`
        );

        // settings.env override wins
        vi.mocked(mockQuery).mockClear();
        const modelSettingsEnv = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: { env: { CLAUDE_AGENT_SDK_CLIENT_APP: 'my-app/1.0.0' } } as any,
        });
        vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
        await modelSettingsEnv.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);
        call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect(call.options.env.CLAUDE_AGENT_SDK_CLIENT_APP).toBe('my-app/1.0.0');

        // process.env value is inherited (CLAUDE_ prefix) and not overwritten
        vi.mocked(mockQuery).mockClear();
        process.env.CLAUDE_AGENT_SDK_CLIENT_APP = 'from-process/2.0.0';
        const modelProcessEnv = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: {} });
        vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
        await modelProcessEnv.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);
        call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect(call.options.env.CLAUDE_AGENT_SDK_CLIENT_APP).toBe('from-process/2.0.0');
      } finally {
        if (originalClientApp === undefined) {
          delete process.env.CLAUDE_AGENT_SDK_CLIENT_APP;
        } else {
          process.env.CLAUDE_AGENT_SDK_CLIENT_APP = originalClientApp;
        }
      }
    });

    it('should pass settingSources: [] to the SDK when unset (isolation mode)', async () => {
      const modelDefault = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: {} });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-sources-default',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelDefault.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call.options.settingSources).toEqual([]);
    });

    it('should pass user-provided settingSources through and allow sdkOptions override', async () => {
      const mockResponse = () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-sources-user',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      });

      const modelWithSources = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { settingSources: ['user', 'project'] },
      });
      vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
      await modelWithSources.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);
      let call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call.options.settingSources).toEqual(['user', 'project']);

      // sdkOptions escape hatch overrides the pinned default
      vi.mocked(mockQuery).mockClear();
      const modelWithSdkOverride = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { sdkOptions: { settingSources: ['local'] } } as any,
      });
      vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
      await modelWithSdkOverride.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);
      call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call.options.settingSources).toEqual(['local']);
    });

    it('should keep the pinned settingSources: [] when sdkOptions has an explicit undefined', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-sources-undefined',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };

      // Conditionally-built sdkOptions can carry undefined-valued own properties;
      // those must not clobber the isolation default (SDK 0.3.x treats an
      // undefined settingSources as "load ALL filesystem settings").
      const modelWithUndefinedOverride = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { sdkOptions: { settingSources: undefined } } as any,
      });
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);
      await modelWithUndefinedOverride.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call.options.settingSources).toEqual([]);
    });

    // SDK 0.3.286+ leaves an omitted permissionMode to Claude Code, which can
    // start the session in 'auto' mode. The provider keeps its documented
    // 'default' by passing it explicitly.
    it.each<{ name: string; settings: ClaudeCodeSettings; expected: string }>([
      { name: 'unset', settings: {}, expected: 'default' },
      { name: 'an explicit setting', settings: { permissionMode: 'auto' }, expected: 'auto' },
      {
        name: 'an sdkOptions override',
        settings: { permissionMode: 'auto', sdkOptions: { permissionMode: 'plan' } },
        expected: 'plan',
      },
      {
        name: 'an undefined sdkOptions override',
        settings: { sdkOptions: { permissionMode: undefined } },
        expected: 'default',
      },
    ])(
      'should pass permissionMode $expected to the SDK for $name',
      async ({ settings, expected }) => {
        const model = new ClaudeCodeLanguageModel({ id: 'sonnet', settings });
        vi.mocked(mockQuery).mockReturnValue({
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 's-permission-mode',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
        } as any);

        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);

        const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect(call.options.permissionMode).toBe(expected);
      }
    );

    it('should pass through Agent SDK options and allow sdkOptions overrides', async () => {
      const modelWithSdkOptions = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          maxTurns: 5,
          betas: ['context-1m-2025-08-07'],
          enableFileCheckpointing: true,
          maxBudgetUsd: 2,
          plugins: [{ type: 'local', path: './plugins/example' }],
          resumeSessionAt: 'message-uuid',
          resumeDropsTurn: 'dropped-turn-uuid',
          sandbox: { enabled: true },
          tools: ['Read'],
          sdkOptions: {
            maxTurns: 9,
            allowDangerouslySkipPermissions: true,
          },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-sdk',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithSdkOptions.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.maxTurns).toBe(9);
      expect(call?.options?.betas).toEqual(['context-1m-2025-08-07']);
      expect(call?.options?.enableFileCheckpointing).toBe(true);
      expect(call?.options?.maxBudgetUsd).toBe(2);
      expect(call?.options?.plugins).toEqual([{ type: 'local', path: './plugins/example' }]);
      expect(call?.options?.resumeSessionAt).toBe('message-uuid');
      expect(call?.options?.resumeDropsTurn).toBe('dropped-turn-uuid');
      expect(call?.options?.sandbox).toEqual({ enabled: true });
      expect(call?.options?.tools).toEqual(['Read']);
      expect(call?.options?.allowDangerouslySkipPermissions).toBe(true);
    });

    it('should pass through persistSession option', async () => {
      const modelWithPersist = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          persistSession: false,
        },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-persist',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithPersist.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.persistSession).toBe(false);
    });

    it('should pass through new SDK 0.3.x options', async () => {
      const modelWithNewOptions = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          skills: ['pdf', 'docx'],
          settings: { permissions: { allow: ['Bash(ls:*)'] } },
          managedSettings: { sandbox: { network: { allowManagedDomainsOnly: true } } },
          toolAliases: { Bash: 'mcp__workspace__bash' },
          toolConfig: { askUserQuestion: { previewFormat: 'html' } },
          planModeInstructions: 'Research only; produce a migration plan.',
          title: 'My custom session',
          forwardSubagentText: true,
          agentProgressSummaries: true,
          includeHookEvents: true,
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-new-options',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithNewOptions.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.skills).toEqual(['pdf', 'docx']);
      expect(call?.options?.settings).toEqual({ permissions: { allow: ['Bash(ls:*)'] } });
      expect(call?.options?.managedSettings).toEqual({
        sandbox: { network: { allowManagedDomainsOnly: true } },
      });
      expect(call?.options?.toolAliases).toEqual({ Bash: 'mcp__workspace__bash' });
      expect(call?.options?.toolConfig).toEqual({ askUserQuestion: { previewFormat: 'html' } });
      expect(call?.options?.planModeInstructions).toBe('Research only; produce a migration plan.');
      expect(call?.options?.title).toBe('My custom session');
      expect(call?.options?.forwardSubagentText).toBe(true);
      expect(call?.options?.agentProgressSummaries).toBe(true);
      expect(call?.options?.includeHookEvents).toBe(true);
    });

    describe.each(['doGenerate', 'doStream'] as const)('%s SDK delivery options', (method) => {
      const cases: Array<{
        name: string;
        settings: ClaudeCodeSettings;
        permissionPrompts?: 'host' | 'none';
        askWhenAutoModeCannotCheck?: boolean;
        omitModelCallback?: boolean;
        expectFallbackWarning?: boolean;
        settingsDelivery?: 'argv' | 'initialize';
        pluginDelivery?: 'argv' | 'initialize';
        mcpServersDelivery?: 'argv' | 'initialize';
      }> = [
        { name: 'unset defaults', settings: {} },
        {
          name: 'explicit defaults',
          settings: {
            permissionPrompts: 'host',
            askWhenAutoModeCannotCheck: false,
            settingsDelivery: 'argv',
            pluginDelivery: 'argv',
            mcpServersDelivery: 'argv',
          },
          permissionPrompts: 'host',
          askWhenAutoModeCannotCheck: false,
          settingsDelivery: 'argv',
          pluginDelivery: 'argv',
          mcpServersDelivery: 'argv',
        },
        {
          name: 'human approval and stdin settings',
          settings: { askWhenAutoModeCannotCheck: true, settingsDelivery: 'initialize' },
          askWhenAutoModeCannotCheck: true,
          settingsDelivery: 'initialize',
        },
        {
          name: 'fallback without a handler',
          settings: { askWhenAutoModeCannotCheck: true },
          askWhenAutoModeCannotCheck: true,
          omitModelCallback: true,
          expectFallbackWarning: true,
        },
        {
          name: 'fallback disabled by SDK override without a handler',
          settings: {
            askWhenAutoModeCannotCheck: true,
            sdkOptions: { askWhenAutoModeCannotCheck: false },
          },
          askWhenAutoModeCannotCheck: false,
          omitModelCallback: true,
        },
        {
          name: 'fallback with handler and host prompts supplied by SDK overrides',
          settings: {
            askWhenAutoModeCannotCheck: true,
            permissionPrompts: 'none',
            sdkOptions: {
              canUseTool: async () => ({ behavior: 'deny', message: 'Denied' }),
              permissionPrompts: 'host',
            },
          },
          askWhenAutoModeCannotCheck: true,
          permissionPrompts: 'host',
          omitModelCallback: true,
        },
        {
          name: 'fallback with disabled prompts preserved by an undefined override',
          settings: {
            askWhenAutoModeCannotCheck: true,
            permissionPrompts: 'none',
            sdkOptions: { permissionPrompts: undefined },
          },
          askWhenAutoModeCannotCheck: true,
          permissionPrompts: 'none',
          expectFallbackWarning: true,
        },
        {
          name: 'fallback with prompts disabled by SDK override',
          settings: {
            permissionPrompts: 'host',
            sdkOptions: { askWhenAutoModeCannotCheck: true, permissionPrompts: 'none' },
          },
          askWhenAutoModeCannotCheck: true,
          permissionPrompts: 'none',
          expectFallbackWarning: true,
        },
        {
          name: 'headless prompts and stdin plugins',
          settings: { permissionPrompts: 'none', pluginDelivery: 'initialize' },
          permissionPrompts: 'none',
          pluginDelivery: 'initialize',
        },
        {
          name: 'stdin MCP servers with argv plugins',
          settings: { pluginDelivery: 'argv', mcpServersDelivery: 'initialize' },
          pluginDelivery: 'argv',
          mcpServersDelivery: 'initialize',
        },
        {
          name: 'SDK overrides',
          settings: {
            permissionPrompts: 'host',
            askWhenAutoModeCannotCheck: true,
            settingsDelivery: 'initialize',
            pluginDelivery: 'argv',
            mcpServersDelivery: 'initialize',
            sdkOptions: {
              permissionPrompts: 'none',
              askWhenAutoModeCannotCheck: false,
              settingsDelivery: 'argv',
              pluginDelivery: 'initialize',
              mcpServersDelivery: 'argv',
            },
          },
          permissionPrompts: 'none',
          askWhenAutoModeCannotCheck: false,
          settingsDelivery: 'argv',
          pluginDelivery: 'initialize',
          mcpServersDelivery: 'argv',
        },
        {
          name: 'undefined SDK overrides preserve settings',
          settings: {
            permissionPrompts: 'none',
            askWhenAutoModeCannotCheck: false,
            settingsDelivery: 'initialize',
            pluginDelivery: 'initialize',
            mcpServersDelivery: 'initialize',
            sdkOptions: {
              permissionPrompts: undefined,
              askWhenAutoModeCannotCheck: undefined,
              settingsDelivery: undefined,
              pluginDelivery: undefined,
              mcpServersDelivery: undefined,
            },
          },
          permissionPrompts: 'none',
          askWhenAutoModeCannotCheck: false,
          settingsDelivery: 'initialize',
          pluginDelivery: 'initialize',
          mcpServersDelivery: 'initialize',
        },
      ];

      it.each(cases)('preserves $name at the SDK boundary', async (testCase) => {
        const canUseTool = testCase.omitModelCallback
          ? undefined
          : vi.fn(async () => ({ behavior: 'deny' as const, message: 'Denied' }));
        const plugins = [{ type: 'local' as const, path: '/tmp/test-plugin' }];
        const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const provider = createClaudeCode({
          defaultSettings: { ...testCase.settings, plugins, logger },
        });
        const model = provider('sonnet', { canUseTool });
        expect(logger.warn).not.toHaveBeenCalled();
        vi.mocked(mockQuery).mockReturnValue({
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 's-delivery-options',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
        } as any);
        const options: LanguageModelV4CallOptions = {
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        };
        let warnings: SharedV4Warning[] = [];
        if (method === 'doGenerate') {
          warnings = (await model.doGenerate(options)).warnings;
        } else {
          const { stream } = await model.doStream(options);
          const reader = stream.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            expect(value.type).not.toBe('error');
            if (value.type === 'stream-start') warnings = value.warnings;
          }
        }
        expect(
          warnings.filter(
            (w) => w.type === 'other' && w.message.includes('askWhenAutoModeCannotCheck')
          )
        ).toHaveLength(testCase.expectFallbackWarning ? 1 : 0);
        const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
        for (const key of [
          'permissionPrompts',
          'askWhenAutoModeCannotCheck',
          'settingsDelivery',
          'pluginDelivery',
          'mcpServersDelivery',
        ] as const) {
          if (testCase[key] === undefined) expect(call?.options).not.toHaveProperty(key);
          else expect(call?.options?.[key]).toBe(testCase[key]);
        }
        // The SDK owns prompt suppression; keep the callback and streaming
        // input contract intact even when permissionPrompts is 'none'.
        const expectedCallback = testCase.settings.sdkOptions?.canUseTool ?? canUseTool;
        expect(call?.options?.canUseTool).toBe(expectedCallback);
        expect(typeof call?.prompt === 'string').toBe(expectedCallback === undefined);
        expect(call?.options?.plugins).toEqual(plugins);
      });
    });

    it.each([true, false])(
      'should forward perTaskStopAffordance: %s (explicit false preserved)',
      async (value) => {
        const model = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: { perTaskStopAffordance: value },
        });

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 's-per-task-stop',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
        };
        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);

        const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect(call?.options?.perTaskStopAffordance).toBe(value);
      }
    );

    it('should omit perTaskStopAffordance when unset and let sdkOptions override it', async () => {
      const modelUnset = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: {} });
      const modelOverridden = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          perTaskStopAffordance: false,
          sdkOptions: { perTaskStopAffordance: true },
        } as any,
      });

      const mockResponse = () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-per-task-stop-2',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      });

      vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
      await modelUnset.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);
      const unsetCall = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect('perTaskStopAffordance' in (unsetCall?.options ?? {})).toBe(false);

      vi.mocked(mockQuery).mockClear();
      vi.mocked(mockQuery).mockReturnValue(mockResponse() as any);
      await modelOverridden.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);
      const overriddenCall = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(overriddenCall?.options?.perTaskStopAffordance).toBe(true);
    });

    // #212: both lists are forwarded unchanged; the CLI combines them and
    // matching deny rules take precedence. Neither list may be dropped.
    it.each([
      {
        name: 'top-level settings',
        settings: { allowedTools: ['Bash', 'Read'], disallowedTools: ['Read'] },
      },
      {
        name: 'sdkOptions overrides',
        settings: {
          allowedTools: ['Glob'],
          disallowedTools: ['Write'],
          sdkOptions: { allowedTools: ['Bash', 'Read'], disallowedTools: ['Read'] },
        },
      },
      {
        name: 'mixed settings and sdkOptions',
        settings: { allowedTools: ['Bash', 'Read'], sdkOptions: { disallowedTools: ['Read'] } },
      },
    ])(
      'should forward allowedTools and disallowedTools unchanged ($name)',
      async ({ settings }) => {
        const model = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: settings as any });
        vi.mocked(mockQuery).mockReturnValue({
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 's-tool-lists',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
        } as any);

        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);

        const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect(call?.options?.allowedTools).toEqual(['Bash', 'Read']);
        expect(call?.options?.disallowedTools).toEqual(['Read']);
      }
    );

    describe.each(['doGenerate', 'doStream'] as const)('%s SDK passthroughs', (method) => {
      const resultMessage = () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-project-config-root',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      });

      async function run(model: LanguageModelV4) {
        vi.mocked(mockQuery).mockClear();
        vi.mocked(mockQuery).mockReturnValue(resultMessage() as any);
        const options: LanguageModelV4CallOptions = {
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        };
        if (method === 'doGenerate') {
          await model.doGenerate(options);
        } else {
          const { stream } = await model.doStream(options);
          const reader = stream.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            expect(value.type).not.toBe('error');
          }
        }
        return vi.mocked(mockQuery).mock.calls[0]?.[0];
      }

      it('forwards custom and preset prompt snapshots through the public provider', async () => {
        const provider = createClaudeCode();
        const prompts: ClaudeCodeSettings['systemPrompt'][] = [
          { type: 'custom', prompt: 'Instructions', snapshot: true },
          { type: 'custom', prompt: ['First', 'Second'], snapshot: false },
          { type: 'preset', preset: 'claude_code', excludeDynamicSections: true, snapshot: false },
        ];
        for (const systemPrompt of prompts) {
          const call = await run(provider('sonnet', { systemPrompt }));
          expect(call?.options?.systemPrompt).toEqual(systemPrompt);
        }
      });

      it('forwards projectConfigRoot verbatim alongside cwd', async () => {
        const call = await run(
          new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: { projectConfigRoot: '/srv/checkouts/main' },
          })
        );
        expect(call?.options?.projectConfigRoot).toBe('/srv/checkouts/main');
      });

      it('omits projectConfigRoot when unset (SDK default resolves from cwd)', async () => {
        const call = await run(new ClaudeCodeLanguageModel({ id: 'sonnet', settings: {} }));
        expect('projectConfigRoot' in (call?.options ?? {})).toBe(false);
      });

      it('lets sdkOptions override projectConfigRoot', async () => {
        const call = await run(
          new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: {
              projectConfigRoot: '/srv/checkouts/main',
              sdkOptions: { projectConfigRoot: '/srv/checkouts/trusted' },
            } as any,
          })
        );
        expect(call?.options?.projectConfigRoot).toBe('/srv/checkouts/trusted');
      });

      it.each([true, false])(
        'forwards verbatimPrompts: %s (explicit false preserved)',
        async (value) => {
          const call = await run(
            new ClaudeCodeLanguageModel({ id: 'sonnet', settings: { verbatimPrompts: value } })
          );
          expect(call?.options?.verbatimPrompts).toBe(value);
        }
      );

      it('omits verbatimPrompts when unset (SDK default false)', async () => {
        const call = await run(new ClaudeCodeLanguageModel({ id: 'sonnet', settings: {} }));
        expect('verbatimPrompts' in (call?.options ?? {})).toBe(false);
      });

      it('lets sdkOptions override verbatimPrompts', async () => {
        const call = await run(
          new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: { verbatimPrompts: true, sdkOptions: { verbatimPrompts: false } } as any,
          })
        );
        expect(call?.options?.verbatimPrompts).toBe(false);
      });
    });

    describe.each(['doGenerate', 'doStream'] as const)('allowSlashCommands (%s)', (method) => {
      const resultMessage = () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-slash',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      });

      async function invoke(
        model: ClaudeCodeLanguageModel,
        prompt: LanguageModelV4CallOptions['prompt']
      ) {
        vi.mocked(mockQuery).mockClear();
        vi.mocked(mockQuery).mockReturnValue(resultMessage() as any);
        const options: LanguageModelV4CallOptions = { prompt };
        let warnings: unknown[] = [];
        const parts: any[] = [];
        if (method === 'doGenerate') {
          const res = await model.doGenerate(options);
          warnings = res.warnings;
        } else {
          const { stream } = await model.doStream(options);
          const reader = stream.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parts.push(value);
            if (value.type === 'stream-start') {
              warnings = value.warnings;
            }
          }
        }
        const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        return { call, warnings, parts };
      }

      async function readFirstStreamingPrompt(prompt: unknown) {
        expect(typeof prompt).not.toBe('string');
        const iter = (prompt as AsyncIterable<any>)[Symbol.asyncIterator]();
        const first = await iter.next();
        return first.value;
      }

      it('omits Human: prefix for standalone slash commands in string input only when enabled', async () => {
        const prompt: LanguageModelV4CallOptions['prompt'] = [
          { role: 'user', content: [{ type: 'text', text: '/project:review arg' }] },
        ];
        const disabled = await invoke(
          new ClaudeCodeLanguageModel({ id: 'sonnet', settings: { streamingInput: 'off' } }),
          prompt
        );
        expect(disabled.call.prompt).toBe('Human: /project:review arg');

        const enabled = await invoke(
          new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: { allowSlashCommands: true, streamingInput: 'off' },
          }),
          prompt
        );
        expect(enabled.call.prompt).toBe('/project:review arg');
      });

      it('omits Human: prefix for standalone slash commands in streaming input and resumed calls', async () => {
        const prompt: LanguageModelV4CallOptions['prompt'] = [
          { role: 'user', content: [{ type: 'text', text: '/clear' }] },
        ];
        const { call, parts } = await invoke(
          new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: {
              allowSlashCommands: true,
              streamingInput: 'always',
              resume: 'existing-session-123',
            },
          }),
          prompt
        );
        expect(call.options.resume).toBe('existing-session-123');
        const firstMsg = await readFirstStreamingPrompt(call.prompt);
        expect(firstMsg.message.content).toEqual([{ type: 'text', text: '/clear' }]);
        if (method === 'doStream') {
          expect(parts.some((p) => p.type === 'error')).toBe(false);
          expect(parts.some((p) => p.type === 'finish' && p.finishReason.unified === 'stop')).toBe(
            true
          );
        }
      });

      it('surfaces a warning when a non-empty AI SDK system message skips slash-command dispatch', async () => {
        const { call, warnings } = await invoke(
          new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: { allowSlashCommands: true, streamingInput: 'off' },
          }),
          [
            { role: 'system', content: 'Be brief.' },
            { role: 'user', content: [{ type: 'text', text: '/review' }] },
          ]
        );
        expect(call.prompt).toBe('Be brief.\n\nHuman: /review');
        expect(
          warnings.some(
            (w: any) => w.type === 'other' && String(w.message).includes('settings.systemPrompt')
          )
        ).toBe(true);
      });
    });

    describe.each(['doGenerate', 'doStream'] as const)(
      'auto_mode_unchecked error handling (%s)',
      (method) => {
        const cases = [
          { reasons: ['no_verdict'] },
          { reasons: ['no_check_in_session'] },
          { reasons: ['nobody_to_ask'] },
          { reasons: ['no_verdict', 'nobody_to_ask', 'no_verdict'] },
        ];
        it.each(cases)('keeps $reasons distinct from auth errors', async ({ reasons }) => {
          vi.mocked(mockQuery).mockClear();
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'result',
                subtype: 'success',
                is_error: true,
                result: 'I could not finish reviewing the authentication module.',
                session_id: 's-auto-unchecked',
                usage: { input_tokens: 10, output_tokens: 5 },
                permission_denials: reasons.map((reason, index) => ({
                  tool_name: 'Bash',
                  tool_use_id: `toolu_unchecked_${index}`,
                  tool_input: { command: 'git status' },
                  auto_mode_unchecked: reason,
                })),
              };
            },
          } as any);

          const model = new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: { permissionMode: reasons.includes('nobody_to_ask') ? 'default' : 'auto' },
          });
          const options: LanguageModelV4CallOptions = {
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'check repo' }] }],
          };

          let caught: unknown;
          if (method === 'doGenerate') {
            try {
              await model.doGenerate(options);
            } catch (err) {
              caught = err;
            }
          } else {
            const { stream } = await model.doStream(options);
            const reader = stream.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value.type === 'error') {
                caught = value.error;
              }
            }
          }

          if (!(caught instanceof APICallError)) throw new Error('Expected an APICallError');
          expect(isAuthenticationError(caught)).toBe(false);
          expect(isTimeoutError(caught)).toBe(false);
          expect(caught.isRetryable).toBe(false);
          const { message } = caught;
          for (const reason of reasons) expect(message).toContain(reason);
          if (reasons.length > 1) {
            expect(message).toContain('3 permission denial(s) (no_verdict, nobody_to_ask)');
          }
          if (reasons.includes('nobody_to_ask')) {
            expect(message).toContain('could not request a required approval');
            expect(message).not.toContain('auto-mode');
          } else {
            expect(message).toContain('unchecked auto-mode permission denial');
          }
        });
      }
    );

    it('should pass through onUserDialog and supportedDialogKinds', async () => {
      const onUserDialog = vi.fn(async () => ({ behavior: 'cancelled' as const }));
      const modelWithDialogs = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          onUserDialog,
          supportedDialogKinds: ['refusal_fallback_prompt'],
        },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-dialogs',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithDialogs.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.onUserDialog).toBe(onUserDialog);
      expect(call?.options?.supportedDialogKinds).toEqual(['refusal_fallback_prompt']);
    });

    it('should pass through onElicitation and agent to SDK query options', async () => {
      const onElicitation: OnElicitation = async () => ({ action: 'decline' });
      const modelWithAgentOptions = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          agent: 'reviewer',
          onElicitation,
        },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-agent-options',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      await modelWithAgentOptions.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      });

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(call?.options?.agent).toBe('reviewer');
      expect(call?.options?.onElicitation).toBe(onElicitation);
    });

    it('should omit onUserDialog and supportedDialogKinds when unset', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-no-dialogs',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect('onUserDialog' in call.options).toBe(false);
      expect('supportedDialogKinds' in call.options).toBe(false);
    });

    it("should pass through skills: 'all'", async () => {
      const modelWithSkills = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { skills: 'all' } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-skills-all',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithSkills.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.skills).toBe('all');
    });

    it("should accept effort 'xhigh' and pass it through", async () => {
      const modelWithEffort = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { effort: 'xhigh' },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-effort',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithEffort.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.effort).toBe('xhigh');
    });

    it("maps portable reasoning 'high' to Claude effort without forcing thinking", async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-reasoning-high',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      } as unknown as Query; // Minimal Query double; this path only consumes AsyncIterable.
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: 'high',
      });

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(call?.options?.thinking).toBeUndefined();
      expect(call?.options?.effort).toBe('high');
    });

    it("maps portable reasoning 'minimal' to effort and surfaces compatibility warning", async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-reasoning-minimal',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      } as unknown as Query; // Minimal Query double; this path only consumes AsyncIterable.
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: 'minimal',
      });

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(call?.options?.thinking).toBeUndefined();
      expect(call?.options?.effort).toBe('low');
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          type: 'compatibility',
          feature: 'reasoning',
          details: expect.stringContaining('reasoning "minimal"'),
        })
      );
    });

    it('warns and ignores unsupported portable reasoning values without throwing', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-reasoning-unsupported',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      } as unknown as Query; // Minimal Query double; this path only consumes AsyncIterable.
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      // Simulates an untyped JS caller or future AI SDK value reaching this runtime boundary.
      const unsupportedReasoning = 'ultra' as unknown as LanguageModelV4CallOptions['reasoning'];
      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: unsupportedReasoning,
      });

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(call?.options?.thinking).toBeUndefined();
      expect(call?.options?.effort).toBeUndefined();
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          type: 'unsupported',
          feature: 'reasoning',
          details: expect.stringContaining('reasoning "ultra"'),
        })
      );
    });

    it("maps portable reasoning 'none' to disabled Claude thinking", async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-reasoning-none',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      } as unknown as Query; // Minimal Query double; this path only consumes AsyncIterable.
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: 'none',
      });

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(call?.options?.thinking).toEqual({ type: 'disabled' });
      expect(call?.options?.effort).toBeUndefined();
    });

    it('keeps Claude-specific effort ahead of portable reasoning', async () => {
      const modelWithEffort = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { effort: 'xhigh' },
      });
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-reasoning-precedence',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      } as unknown as Query; // Minimal Query double; this path only consumes AsyncIterable.
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      await modelWithEffort.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: 'high',
      });

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(call?.options?.thinking).toBeUndefined();
      expect(call?.options?.effort).toBe('xhigh');
    });

    it('applies claude-code providerOptions reasoning ahead of sdkOptions and settings', async () => {
      const modelWithReasoning = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          thinking: { type: 'disabled' },
          effort: 'low',
          maxThinkingTokens: 64,
          sdkOptions: {
            thinking: { type: 'enabled', budgetTokens: 111 },
            effort: 'medium',
            maxThinkingTokens: 111,
          },
        },
      });
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-provider-reasoning',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      } as unknown as Query;
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      await modelWithReasoning.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: 'high',
        providerOptions: {
          'claude-code': {
            thinking: { type: 'enabled', budgetTokens: 222 },
            effort: 'max',
            maxThinkingTokens: 333,
          },
        },
      });

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(call?.options?.thinking).toEqual({ type: 'enabled', budgetTokens: 222 });
      expect(call?.options?.effort).toBe('max');
      expect(call?.options?.maxThinkingTokens).toBe(333);
    });

    it('warns and ignores invalid claude-code providerOptions reasoning so portable effort still applies', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-invalid-provider-reasoning',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      } as unknown as Query;
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: 'high',
        providerOptions: {
          'claude-code': {
            thinking: { type: 'invalid' },
            effort: 'hgih',
            maxThinkingTokens: 'many',
          },
        },
      });

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(call?.options?.thinking).toBeUndefined();
      expect(call?.options?.effort).toBe('high');
      expect(call?.options?.maxThinkingTokens).toBeUndefined();
      expect(result.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'other',
            message: expect.stringContaining("providerOptions['claude-code'].thinking"),
          }),
          expect.objectContaining({
            type: 'other',
            message: expect.stringContaining("providerOptions['claude-code'].effort"),
          }),
          expect.objectContaining({
            type: 'other',
            message: expect.stringContaining("providerOptions['claude-code'].maxThinkingTokens"),
          }),
        ])
      );
    });

    it('should pass through systemPrompt as an array of blocks', async () => {
      const systemPrompt = [
        'Static instructions.',
        '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__',
        'Session-specific context.',
      ];
      const modelWithArrayPrompt = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { systemPrompt } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-sysprompt-array',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithArrayPrompt.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.systemPrompt).toEqual(systemPrompt);
    });

    it('should pass through systemPrompt preset with excludeDynamicSections', async () => {
      const modelWithPreset = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          systemPrompt: {
            type: 'preset',
            preset: 'claude_code',
            excludeDynamicSections: true,
          },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-sysprompt-preset',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithPreset.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.systemPrompt).toEqual({
        type: 'preset',
        preset: 'claude_code',
        excludeDynamicSections: true,
      });
    });

    it('should pass through alpha options (taskBudget, sessionStore, sessionStoreFlush, loadTimeoutMs)', async () => {
      const sessionStore = {
        append: async () => undefined,
        load: async () => null,
      };
      const modelWithAlphaOptions = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          taskBudget: { total: 50000 },
          sessionStore,
          sessionStoreFlush: 'eager',
          loadTimeoutMs: 30000,
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-alpha',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithAlphaOptions.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.taskBudget).toEqual({ total: 50000 });
      expect(call?.options?.sessionStore).toBe(sessionStore);
      expect(call?.options?.sessionStoreFlush).toBe('eager');
      expect(call?.options?.loadTimeoutMs).toBe(30000);
    });

    it('should pass through sessionId option', async () => {
      const modelWithSessionId = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          sessionId: 'custom-session-123',
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'custom-session-123',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithSessionId.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.sessionId).toBe('custom-session-123');
    });

    it('should stop forwarding sessionId once a resume target exists (CLI rejects --session-id with --resume)', async () => {
      const customSessionId = '4ed1ad15-2d5e-4e0c-92cb-e4ae42049fb6';
      const modelWithSessionId = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          sessionId: customSessionId,
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: customSessionId,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const doGenerateOptions = {
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any;

      // Turn 1: no resume target yet, sessionId is forwarded.
      await modelWithSessionId.doGenerate(doGenerateOptions);
      const firstCall = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(firstCall?.options?.sessionId).toBe(customSessionId);
      expect(firstCall?.options?.resume).toBeUndefined();

      // Turn 2: the provider auto-resumes via the captured session ID (which
      // already IS the custom ID); forwarding sessionId again would send the
      // CLI-forbidden --resume + --session-id combination.
      await modelWithSessionId.doGenerate(doGenerateOptions);
      const secondCall = vi.mocked(mockQuery).mock.calls[1]?.[0] as any;
      expect(secondCall?.options?.resume).toBe(customSessionId);
      expect(secondCall?.options?.sessionId).toBeUndefined();
    });

    it('should keep forwarding sessionId alongside resume when forkSession is set', async () => {
      const forkId = '9bd1ad15-2d5e-4e0c-92cb-e4ae42049fb7';
      const modelWithFork = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          sessionId: forkId,
          resume: 'original-session',
          forkSession: true,
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: forkId,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithFork.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.resume).toBe('original-session');
      expect(call?.options?.sessionId).toBe(forkId);
      expect(call?.options?.forkSession).toBe(true);
    });

    it('should honor forkSession from the sdkOptions escape hatch when forwarding sessionId', async () => {
      const forkId = '4f3a2b1c-8d7e-4f6a-9b0c-1d2e3f4a5b6c';
      const modelWithSdkFork = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          sessionId: forkId,
          resume: 'original-session',
          sdkOptions: { forkSession: true },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: forkId,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithSdkFork.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.resume).toBe('original-session');
      expect(call?.options?.sessionId).toBe(forkId);
      expect(call?.options?.forkSession).toBe(true);
    });

    it('drops sdkOptions.sessionId on the auto-resumed turn (resume re-added it)', async () => {
      // sdkOptions: { sessionId } works on turn one, but on turn two the
      // provider auto-resumes (this.sessionId -> opts.resume) AND the generic
      // sdkOptions merge re-adds sessionId. The CLI rejects --session-id with
      // --resume unless --fork-session; the merged-option enforcement must
      // suppress the sdkOptions.sessionId here.
      const sid = '7a3b9c2d-1e4f-4a6b-8c0d-2e3f4a5b6c7d';
      const modelWithSdkSessionId = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          // simulate the auto-resume second turn directly via resume:
          resume: 'prior-session',
          sdkOptions: { sessionId: sid },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'prior-session',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithSdkSessionId.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.resume).toBe('prior-session');
      // sessionId suppressed: --session-id + --resume without --fork-session is rejected.
      expect(call?.options?.sessionId).toBeUndefined();
    });

    it('keeps sdkOptions.sessionId when forkSession is also set via sdkOptions', async () => {
      const sid = '8b4c0d3e-2f5a-4b7c-9d1e-3f4a5b6c7d8e';
      const modelWithBoth = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          resume: 'prior-session',
          sdkOptions: { sessionId: sid, forkSession: true },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: sid,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithBoth.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.sessionId).toBe(sid);
      expect(call?.options?.forkSession).toBe(true);
    });

    it('does not let a blank sdkOptions.resume erase the settings.resume fallback', async () => {
      const modelBlankSdkResume = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          resume: 'real-session',
          sdkOptions: { resume: '   ' },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'real-session',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelBlankSdkResume.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      // Blank sdkOptions.resume is ignored; the real settings.resume survives.
      expect(call?.options?.resume).toBe('real-session');
    });

    it('forwards sessionId when resume is a blank string (treated as absent)', async () => {
      // { sessionId, resume: '' } previously suppressed sessionId (resume was
      // still '' when the guard ran) then cleared resume -> a random new
      // session instead of the requested deterministic ID. A blank resume is
      // now normalized to absent BEFORE the guard, so sessionId is forwarded.
      const sid = '9c5d1e4f-3a6b-4c8d-0e2f-4a5b6c7d8e9f';
      const modelBlankResume = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { sessionId: sid, resume: '   ' } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: sid,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelBlankResume.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      // Blank resume is dropped (not passed as --resume ''), and sessionId is
      // forwarded as the deterministic ID.
      expect(call?.options?.resume).toBeUndefined();
      expect(call?.options?.sessionId).toBe(sid);
    });

    it('does not drain for prompt suggestions when promptSuggestions is explicitly false', async () => {
      const onPromptSuggestion = vi.fn();
      const modelNoDrain = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onPromptSuggestion, promptSuggestions: false } as any,
      });

      let iteratedAfterResult = false;
      const mockResponse = (async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'no-drain-session',
          usage: { input_tokens: 0, output_tokens: 0 },
        };
        // If the drain ran, the loop would pull this next value.
        iteratedAfterResult = true;
        yield {
          type: 'prompt_suggestion',
          suggestion: 'should not be consumed',
          session_id: 'no-drain-session',
        };
      })();
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelNoDrain.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      // promptSuggestions:false => no drain => generator not advanced past result,
      // callback never fires.
      expect(iteratedAfterResult).toBe(false);
      expect(onPromptSuggestion).not.toHaveBeenCalled();
    });

    it('should drop sessionId when continue arrives via the sdkOptions escape hatch without forkSession', async () => {
      const modelWithSdkContinue = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          sdkOptions: { continue: true },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'continued-session',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithSdkContinue.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      // --session-id --continue is an invalid CLI invocation without
      // --fork-session; sessionId must be suppressed.
      expect(call?.options?.continue).toBe(true);
      expect(call?.options?.sessionId).toBeUndefined();
    });

    it('should forward sessionId with sdkOptions.continue when forkSession is also set', async () => {
      const forkId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
      const modelWithContinueFork = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          sessionId: forkId,
          sdkOptions: { continue: true, forkSession: true },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: forkId,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithContinueFork.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.continue).toBe(true);
      expect(call?.options?.forkSession).toBe(true);
      expect(call?.options?.sessionId).toBe(forkId);
    });

    it('should let sdkOptions.forkSession: false override settings.forkSession for the sessionId decision', async () => {
      const modelWithForkDisabled = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          resume: 'original-session',
          forkSession: true,
          sdkOptions: { forkSession: false },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'original-session',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithForkDisabled.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.resume).toBe('original-session');
      // Fork disabled via escape hatch -> sessionId must be dropped to avoid
      // the CLI's --session-id/--resume conflict.
      expect(call?.options?.sessionId).toBeUndefined();
      expect(call?.options?.forkSession).toBe(false);
    });

    it('does not leak the abort listener when createQueryOptions throws (doGenerate + doStream)', async () => {
      // The fallbackModel===model check throws inside createQueryOptions, before
      // the listener-removing finally. The listener must never be attached in
      // that case, so a long-lived caller AbortSignal is not retained.
      const signal = new AbortController().signal;
      const addSpy = vi.spyOn(signal, 'addEventListener');

      const badModel = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { fallbackModel: 'sonnet' } as any,
      });

      await expect(
        badModel.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          abortSignal: signal,
        } as any)
      ).rejects.toThrow(/fallbackModel cannot be the same as the model/);

      // doStream throws synchronously from createQueryOptions inside start();
      // surface it by reading the stream.
      await expect(
        (async () => {
          const { stream } = await badModel.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            abortSignal: signal,
          } as any);
          const reader = stream.getReader();
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
        })()
      ).rejects.toThrow(/fallbackModel cannot be the same as the model/);

      expect(addSpy).not.toHaveBeenCalledWith('abort', expect.anything(), expect.anything());
    });

    it('should reject fallbackModel equal to the main model before invoking the SDK', async () => {
      const modelWithSameFallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          fallbackModel: 'sonnet',
        } as any,
      });

      await expect(
        modelWithSameFallback.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any)
      ).rejects.toThrow(/fallbackModel cannot be the same as the model/);
      expect(vi.mocked(mockQuery)).not.toHaveBeenCalled();

      // A different fallbackModel passes through untouched.
      const modelWithFallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          fallbackModel: 'haiku',
        } as any,
      });
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-fallback',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);
      await modelWithFallback.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);
      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.fallbackModel).toBe('haiku');
    });

    it('should pass through debug and debugFile options', async () => {
      const modelWithDebug = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          debug: true,
          debugFile: '/tmp/debug.log',
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-debug',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithDebug.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.debug).toBe(true);
      expect(call?.options?.debugFile).toBe('/tmp/debug.log');
    });

    it('should use stop_reason from result message for finish reason', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-stop-reason',
            usage: { input_tokens: 10, output_tokens: 5 },
            stop_reason: 'end_turn',
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      expect(result.finishReason).toEqual({ unified: 'stop', raw: 'end_turn' });
    });

    it('returns structured_output JSON as stopped text when the CLI stops on its internal tool', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'structured-tool-use-session',
            structured_output: { answer: 42 },
            usage: { input_tokens: 12, output_tokens: 4 },
            stop_reason: 'tool_use',
          };
        },
      };
      // Test double implements the AsyncIterable surface consumed from Query.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Return JSON' }] }],
        responseFormat: {
          type: 'json',
          schema: {
            type: 'object',
            properties: { answer: { type: 'number' } },
            required: ['answer'],
            additionalProperties: false,
          },
        },
      });

      expect(result.content).toEqual([{ type: 'text', text: '{"answer":42}' }]);
      expect(result.finishReason).toEqual({ unified: 'stop', raw: 'tool_use' });
    });

    it('should pass through spawnClaudeCodeProcess option', async () => {
      const customSpawner = vi.fn();
      const modelWithSpawner = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          spawnClaudeCodeProcess: customSpawner,
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-spawn',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithSpawner.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.spawnClaudeCodeProcess).toBe(customSpawner);
    });

    it('should sync sdkOptions.resume with streaming prompt session_id', async () => {
      const modelWithResume = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          streamingInput: 'always',
          resume: 'settings-session',
          sdkOptions: { resume: 'sdk-session' },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'sdk-session',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };

      let promptSessionId: string | undefined;
      let promptSessionPromise: Promise<void> | undefined;
      vi.mocked(mockQuery).mockImplementation(({ prompt }) => {
        const iterator =
          prompt && typeof (prompt as any)[Symbol.asyncIterator] === 'function'
            ? (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]()
            : undefined;
        if (iterator) {
          promptSessionPromise = iterator.next().then(({ value }) => {
            promptSessionId = value?.session_id;
          });
        }
        return mockResponse as any;
      });

      await modelWithResume.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      if (promptSessionPromise) {
        await promptSessionPromise;
      }

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.resume).toBe('sdk-session');
      expect(promptSessionId).toBe('sdk-session');
    });

    it('should ignore blocked sdkOptions fields', async () => {
      const externalAbortController = new AbortController();
      const modelWithBlocked = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          sdkOptions: {
            model: 'override-model',
            abortController: externalAbortController,
            prompt: 'override-prompt',
            outputFormat: { type: 'json_schema', schema: { foo: 'bar' } },
          },
        } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-blocked',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithBlocked.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
      expect(call?.options?.model).not.toBe('override-model');
      expect(call?.options?.abortController).not.toBe(externalAbortController);
    });

    it('should merge base env with settings and sdkOptions env', async () => {
      const originalProcessEnv = { ...process.env };
      try {
        process.env.C2_ENV_PROCESS = 'from-process';
        process.env.C2_ENV_OVERRIDE = 'process';
        process.env.CLAUDE_CONFIG_DIR = 'from-process';

        const modelWithEnv = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: {
            env: {
              C2_ENV_SETTINGS: 'from-settings',
              C2_ENV_OVERRIDE: 'settings',
            },
            sdkOptions: {
              env: {
                C2_ENV_SDK: 'from-sdk',
                C2_ENV_OVERRIDE: 'sdk',
              },
            },
          } as any,
        });

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 's-env-merge',
              usage: { input_tokens: 0, output_tokens: 0 },
            };
          },
        };
        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        await modelWithEnv.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);

        const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as any;
        expect(call?.options?.env?.CLAUDE_CONFIG_DIR).toBe('from-process');
        expect(call?.options?.env?.C2_ENV_SETTINGS).toBe('from-settings');
        expect(call?.options?.env?.C2_ENV_SDK).toBe('from-sdk');
        expect(call?.options?.env?.C2_ENV_OVERRIDE).toBe('sdk');
        expect(call?.options?.env?.C2_ENV_PROCESS).toBeUndefined();
      } finally {
        process.env = originalProcessEnv;
      }
    });

    it('should preserve stderr collector when sdkOptions.stderr is set', async () => {
      const sdkStderr = vi.fn();
      const modelWithStderr = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: {
          sdkOptions: {
            stderr: sdkStderr,
          },
        } as any,
      });

      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        if (options?.stderr) {
          options.stderr('Diagnostic chunk one\n');
          options.stderr('Diagnostic chunk two\n');
        }
        const error = new Error('Failed with exit code: 1');
        (error as any).exitCode = 1;
        throw error;
      });

      let thrownError: unknown;
      try {
        await modelWithStderr.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as any);
      } catch (error) {
        thrownError = error;
      }

      expect(sdkStderr).toHaveBeenCalledWith('Diagnostic chunk one\n');
      expect(sdkStderr).toHaveBeenCalledWith('Diagnostic chunk two\n');
      const metadata = getErrorMetadata(thrownError);
      expect(metadata?.stderr).toBe('Diagnostic chunk one\nDiagnostic chunk two\n');
      expect(metadata?.exitCode).toBe(1);
    });
    it('should generate text from SDK response', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'init',
            session_id: 'test-session-123',
          };
          yield {
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'Hello, ' },
                { type: 'text', text: 'world!' },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'test-session-123',
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            total_cost_usd: 0.001,
            duration_ms: 1000,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(result.content).toEqual([{ type: 'text', text: 'Hello, world!' }]);
      expect(result.usage.inputTokens.total).toBe(10);
      expect(result.usage.outputTokens.total).toBe(5);
      expect(result.finishReason.unified).toBe('stop');
    });

    it('invokes onSdkMessage for doGenerate SDK messages and isolates callback errors', async () => {
      const seenMessages: SDKMessage[] = [];
      const onSdkMessage = vi.fn((message: SDKMessage) => {
        seenMessages.push(message);
        if (message.type === 'assistant') {
          throw new Error('observer failed');
        }
      });
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onSdkMessage },
      });
      const systemMessage = {
        type: 'system',
        subtype: 'init',
        session_id: 'sdk-message-generate',
        mcp_servers: [],
      };
      const assistantMessage = {
        type: 'assistant',
        session_id: 'sdk-message-generate',
        uuid: 'uuid-assistant-generate',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: 'Hello from SDK' }] },
      };
      const resultMessage = {
        type: 'result',
        subtype: 'success',
        session_id: 'sdk-message-generate',
        usage: { input_tokens: 1, output_tokens: 2 },
        total_cost_usd: 0.001,
        duration_ms: 25,
      };
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield systemMessage;
          yield assistantMessage;
          yield resultMessage;
        },
      };
      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await modelWithCallback.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(result.content).toEqual([{ type: 'text', text: 'Hello from SDK' }]);
      expect(onSdkMessage).toHaveBeenCalledTimes(3);
      expect(seenMessages).toEqual([systemMessage, assistantMessage, resultMessage]);
    });

    it('isolates mutable onSdkMessage observers from generated content and metadata', async () => {
      const seenMessages: SDKMessage[] = [];
      const onSdkMessage = vi.fn((message: SDKMessage) => {
        seenMessages.push(message);
        if (message.type === 'assistant') {
          const content = Reflect.get(message.message, 'content');
          if (Array.isArray(content)) {
            const firstBlock = content[0];
            if (isRecord(firstBlock)) {
              attemptObserverMutation(() => {
                Reflect.set(firstBlock, 'text', 'Mutated by observer');
              });
            }
            attemptObserverMutation(() => {
              content.push({ type: 'text', text: 'Injected by observer', citations: null });
            });
          }
        }
        if (message.type === 'result') {
          attemptObserverMutation(() => {
            Reflect.set(message, 'subtype', 'error');
          });
          attemptObserverMutation(() => {
            Reflect.set(message, 'duration_ms', 999);
          });
          const usage = Reflect.get(message, 'usage');
          if (isRecord(usage)) {
            attemptObserverMutation(() => {
              Reflect.set(usage, 'output_tokens', 999);
            });
          }
        }
      });
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onSdkMessage },
      });
      const assistantMessage = {
        type: 'assistant',
        session_id: 'sdk-message-immutable',
        uuid: 'uuid-assistant-immutable',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: 'Original SDK text' }] },
      };
      const resultMessage = {
        type: 'result',
        subtype: 'success',
        session_id: 'sdk-message-immutable',
        usage: { input_tokens: 1, output_tokens: 2 },
        total_cost_usd: 0.001,
        duration_ms: 25,
      };
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield assistantMessage;
          yield resultMessage;
        },
      };
      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await modelWithCallback.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(result.content).toEqual([{ type: 'text', text: 'Original SDK text' }]);
      expect(result.usage.outputTokens.total).toBe(2);
      expect(onSdkMessage).toHaveBeenCalledTimes(2);
      expect(seenMessages[0]).not.toBe(assistantMessage);
      expect(seenMessages[1]).not.toBe(resultMessage);
      expectJsonRoundTrip(seenMessages);
      const claudeMetadata = result.providerMetadata?.['claude-code'];
      expect(claudeMetadata).toEqual(
        expect.objectContaining({
          costUsd: 0.001,
          durationMs: 25,
        })
      );
      expectJsonRoundTrip(claudeMetadata);
    });

    it('invokes raw onSdkMessage for post-result prompt_suggestion in doGenerate', async () => {
      const seenMessages: SDKMessage[] = [];
      const onSdkMessage = vi.fn((message: SDKMessage) => {
        seenMessages.push(message);
      });
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onSdkMessage },
      });
      const resultMessage = {
        type: 'result',
        subtype: 'success',
        session_id: 'raw-gen-suggestion-session',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const promptSuggestionMessage = {
        type: 'prompt_suggestion',
        suggestion: 'Try a follow-up generate prompt',
        session_id: 'raw-gen-suggestion-session',
      };
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield resultMessage;
          yield promptSuggestionMessage;
        },
      } as unknown as Query; // Replayable Query double; callback delivery is asserted below.
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      await modelWithCallback.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(seenMessages).toEqual([resultMessage, promptSuggestionMessage]);
      expect(onSdkMessage).toHaveBeenCalledTimes(2);
    });

    it('does not duplicate onSdkMessage delivery while draining replayable doGenerate iterables', async () => {
      const seenMessages: SDKMessage[] = [];
      const onSdkMessage = vi.fn((message: SDKMessage) => {
        seenMessages.push(message);
      });
      const onPromptSuggestion = vi.fn();
      const modelWithCallbacks = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onPromptSuggestion, onSdkMessage },
      });
      const assistantMessage = {
        type: 'assistant',
        session_id: 'replayable-gen-suggestion-session',
        message: { content: [{ type: 'text', text: 'Replay-safe generate' }] },
      };
      const resultMessage = {
        type: 'result',
        subtype: 'success',
        session_id: 'replayable-gen-suggestion-session',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const promptSuggestionMessage = {
        type: 'prompt_suggestion',
        suggestion: 'Replay-safe generate follow-up',
        session_id: 'replayable-gen-suggestion-session',
      };
      const messages = [assistantMessage, resultMessage, promptSuggestionMessage];
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield* messages;
        },
      } as unknown as Query; // Deliberately replayable; a second iterator would re-emit prior messages.
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      const result = await modelWithCallbacks.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(result.content).toEqual([{ type: 'text', text: 'Replay-safe generate' }]);
      expect(seenMessages).toEqual(messages);
      expect(onSdkMessage).toHaveBeenCalledTimes(3);
      expect(onPromptSuggestion).toHaveBeenCalledTimes(1);
      expect(onPromptSuggestion).toHaveBeenCalledWith('Replay-safe generate follow-up');
    });

    it('surfaces init MCP servers through providerMetadata and onMcpStatusChange', async () => {
      const mcpServers = [
        { name: 'filesystem', status: 'connected' },
        { name: 'exa', status: 'pending' },
      ] satisfies McpServerStatus[];
      const mcpSnapshots: ClaudeCodeMcpStatusEvent[] = [];
      const onMcpStatusChange = vi.fn((status: ClaudeCodeMcpStatusEvent) => {
        mcpSnapshots.push(status);
      });
      const modelWithMcpCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onMcpStatusChange },
      });
      const initMessage = {
        type: 'system',
        subtype: 'init',
        session_id: 'mcp-metadata-session',
        mcp_servers: mcpServers,
      };
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield initMessage;
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'mcp-metadata-session',
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      };
      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await modelWithMcpCallback.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(result.providerMetadata?.['claude-code']).toEqual(
        expect.objectContaining({
          mcpServers,
        })
      );
      expect(mcpSnapshots).toEqual([
        expect.objectContaining({
          subtype: 'init',
          sessionId: 'mcp-metadata-session',
          servers: mcpServers,
          raw: initMessage,
        }),
      ]);
    });

    it('surfaces task and hook system messages through callbacks and providerMetadata', async () => {
      const taskEvents: ClaudeCodeTaskEvent[] = [];
      const hookEvents: ClaudeCodeHookEvent[] = [];
      const onTaskEvent = vi.fn((event: ClaudeCodeTaskEvent) => {
        taskEvents.push(event);
      });
      const onHookEvent = vi.fn((event: ClaudeCodeHookEvent) => {
        hookEvents.push(event);
      });
      const modelWithEventCallbacks = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onTaskEvent, onHookEvent, includeHookEvents: true },
      });
      const taskStarted = {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-1',
        tool_use_id: 'tool-task-1',
        description: 'Review the diff',
        subagent_type: 'reviewer',
        uuid: 'uuid-task-started',
        session_id: 'event-metadata-session',
      };
      const taskProgress = {
        type: 'system',
        subtype: 'task_progress',
        task_id: 'task-1',
        tool_use_id: 'tool-task-1',
        description: 'Inspecting tests',
        subagent_type: 'reviewer',
        usage: { total_tokens: 42, tool_uses: 2, duration_ms: 500 },
        summary: 'Reading relevant tests',
        uuid: 'uuid-task-progress',
        session_id: 'event-metadata-session',
      };
      const hookResponse = {
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'hook-1',
        hook_name: 'pre-tool-check',
        hook_event: 'PreToolUse',
        output: 'allowed',
        stdout: 'allowed',
        stderr: '',
        outcome: 'success',
        uuid: 'uuid-hook-response',
        session_id: 'event-metadata-session',
      };
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield taskStarted;
          yield taskProgress;
          yield hookResponse;
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'event-metadata-session',
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      };
      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await modelWithEventCallbacks.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(taskEvents.map((event) => event.subtype)).toEqual(['task_started', 'task_progress']);
      expect(hookEvents.map((event) => event.subtype)).toEqual(['hook_response']);
      expect(taskEvents[0]).toEqual(
        expect.objectContaining({
          subtype: 'task_started',
          taskId: 'task-1',
          toolUseId: 'tool-task-1',
          subagentType: 'reviewer',
          sessionId: 'event-metadata-session',
          raw: taskStarted,
        })
      );
      expect(taskEvents[1]).toEqual(
        expect.objectContaining({
          subtype: 'task_progress',
          taskId: 'task-1',
          summary: 'Reading relevant tests',
          raw: taskProgress,
        })
      );
      expect(hookEvents[0]).toEqual(
        expect.objectContaining({
          subtype: 'hook_response',
          hookId: 'hook-1',
          hookEvent: 'PreToolUse',
          outcome: 'success',
          raw: hookResponse,
        })
      );
      expect(result.providerMetadata?.['claude-code']).toEqual(
        expect.objectContaining({
          taskEvents: expect.arrayContaining([
            expect.objectContaining({
              subtype: 'task_started',
              taskId: 'task-1',
              raw: taskStarted,
            }),
            expect.objectContaining({
              subtype: 'task_progress',
              taskId: 'task-1',
              raw: taskProgress,
            }),
          ]),
          hookEvents: expect.arrayContaining([
            expect.objectContaining({
              subtype: 'hook_response',
              hookId: 'hook-1',
              raw: hookResponse,
            }),
          ]),
        })
      );
    });

    it('isolates task, hook, and MCP callback mutations from providerMetadata', async () => {
      const taskEvents: ClaudeCodeTaskEvent[] = [];
      const hookEvents: ClaudeCodeHookEvent[] = [];
      const mcpSnapshots: ClaudeCodeMcpStatusEvent[] = [];
      const onTaskEvent = vi.fn((event: ClaudeCodeTaskEvent) => {
        taskEvents.push(event);
        attemptObserverMutation(() => {
          event.taskId = 'mutated-task';
        });
        attemptObserverMutation(() => {
          Reflect.set(event.raw, 'task_id', 'mutated-task');
        });
      });
      const onHookEvent = vi.fn((event: ClaudeCodeHookEvent) => {
        hookEvents.push(event);
        attemptObserverMutation(() => {
          event.hookId = 'mutated-hook';
        });
        attemptObserverMutation(() => {
          Reflect.set(event.raw, 'hook_id', 'mutated-hook');
        });
      });
      const onMcpStatusChange = vi.fn((status: ClaudeCodeMcpStatusEvent) => {
        mcpSnapshots.push(status);
        const firstServer = status.servers[0];
        if (firstServer !== undefined) {
          attemptObserverMutation(() => {
            firstServer.status = 'failed';
          });
        }
        if (isRecord(status.raw)) {
          const rawServers = Reflect.get(status.raw, 'mcp_servers');
          if (Array.isArray(rawServers) && isRecord(rawServers[0])) {
            attemptObserverMutation(() => {
              Reflect.set(rawServers[0], 'status', 'failed');
            });
          }
        }
      });
      const modelWithEventCallbacks = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onTaskEvent, onHookEvent, onMcpStatusChange, includeHookEvents: true },
      });
      const mcpServers = [{ name: 'filesystem', status: 'connected' }] satisfies McpServerStatus[];
      const initMessage = {
        type: 'system',
        subtype: 'init',
        session_id: 'immutable-events-session',
        mcp_servers: mcpServers,
      };
      const taskStarted = {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-immutable',
        tool_use_id: 'tool-task-immutable',
        description: 'Review immutable callback handling',
        uuid: 'uuid-task-immutable',
        session_id: 'immutable-events-session',
      };
      const hookResponse = {
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'hook-immutable',
        hook_name: 'pre-tool-check',
        hook_event: 'PreToolUse',
        output: 'allowed',
        stdout: 'allowed',
        stderr: '',
        outcome: 'success',
        uuid: 'uuid-hook-immutable',
        session_id: 'immutable-events-session',
      };
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield initMessage;
          yield taskStarted;
          yield hookResponse;
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'immutable-events-session',
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      };
      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await modelWithEventCallbacks.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expectJsonRoundTrip(taskEvents);
      expectJsonRoundTrip(hookEvents);
      expectJsonRoundTrip(mcpSnapshots);
      expect(taskEvents[0]?.raw).not.toBe(taskStarted);
      expect(hookEvents[0]?.raw).not.toBe(hookResponse);
      expect(mcpSnapshots[0]?.raw).not.toBe(initMessage);

      const claudeMetadata = result.providerMetadata?.['claude-code'];
      expectJsonRoundTrip(claudeMetadata);
      if (!isRecord(claudeMetadata)) {
        throw new Error('Expected claude-code provider metadata');
      }
      const metadataMcpServers = Reflect.get(claudeMetadata, 'mcpServers');
      const metadataTaskEvents = Reflect.get(claudeMetadata, 'taskEvents');
      const metadataHookEvents = Reflect.get(claudeMetadata, 'hookEvents');
      expect(metadataMcpServers).toEqual(mcpServers);
      expect(metadataMcpServers).not.toBe(mcpSnapshots[0]?.servers);
      expect(metadataTaskEvents).not.toBe(taskEvents);
      expect(metadataHookEvents).not.toBe(hookEvents);
      if (!Array.isArray(metadataTaskEvents) || !Array.isArray(metadataHookEvents)) {
        throw new Error('Expected task and hook metadata arrays');
      }
      expect(metadataTaskEvents[0]).not.toBe(taskEvents[0]);
      expect(metadataHookEvents[0]).not.toBe(hookEvents[0]);
      expect(metadataTaskEvents[0]).toEqual(
        expect.objectContaining({
          subtype: 'task_started',
          taskId: 'task-immutable',
          raw: expect.objectContaining({ task_id: 'task-immutable' }),
        })
      );
      expect(metadataHookEvents[0]).toEqual(
        expect.objectContaining({
          subtype: 'hook_response',
          hookId: 'hook-immutable',
          raw: expect.objectContaining({ hook_id: 'hook-immutable' }),
        })
      );
    });

    it('debug-logs informational system messages as intentional telemetry', async () => {
      const debug = vi.fn();
      const logger: Logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const modelWithLogger = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { logger, verbose: true },
      });
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'informational',
            content: 'Stop hook feedback for the host UI',
            level: 'notice',
            uuid: 'uuid-informational',
            session_id: 'informational-session',
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'informational-session',
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      };
      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      await modelWithLogger.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(debug).toHaveBeenCalledWith(
        '[claude-code] Ignoring informational system message: informational'
      );
      expect(debug).not.toHaveBeenCalledWith(
        expect.stringContaining('Unhandled system message subtype: informational')
      );
    });

    it('should log actionable MCP warnings for failed and needs-auth servers on init', async () => {
      const warn = vi.fn();
      const logger: Logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn,
        error: vi.fn(),
      };
      const modelWithLogger = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { logger },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'init',
            session_id: 'test-session-123',
            mcp_servers: [
              { name: 'filesystem', status: 'failed', error: 'connection refused' },
              { name: 'exa', status: 'needs-auth' },
              { name: 'ok', status: 'connected' },
            ],
          };
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'hello' }],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'test-session-123',
            usage: {
              input_tokens: 10,
              output_tokens: 5,
            },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithLogger.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(warn).toHaveBeenCalledTimes(1);
      const warning = warn.mock.calls[0]?.[0] as string;
      expect(warning).toContain('filesystem:failed (connection refused)');
      expect(warning).toContain('exa:needs-auth');
      expect(warning).not.toContain('[object Object]');
    });

    it('should not warn for pending or disabled MCP servers on init', async () => {
      const warn = vi.fn();
      const logger: Logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn,
        error: vi.fn(),
      };
      const modelWithLogger = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { logger },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'init',
            session_id: 'test-session-123',
            mcp_servers: [
              { name: 'filesystem', status: 'pending' },
              { name: 'exa', status: 'disabled' },
              { name: 'ok', status: 'connected' },
            ],
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'test-session-123',
            usage: {
              input_tokens: 10,
              output_tokens: 5,
            },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithLogger.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      expect(warn).not.toHaveBeenCalled();
    });

    it('should handle error_max_turns as length finish reason', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Partial response' }],
            },
          };
          yield {
            type: 'result',
            subtype: 'error_max_turns',
            session_id: 'test-session-123',
            usage: {
              input_tokens: 100,
              output_tokens: 50,
            },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Complex task' }] }],
      });

      expect(result.finishReason.unified).toBe('length');
    });

    it('should handle AbortError correctly', async () => {
      const abortController = new AbortController();
      const abortReason = new Error('User cancelled');

      // Set up the mock to throw AbortError when called
      vi.mocked(mockQuery).mockImplementation(() => {
        throw new MockAbortError('Operation aborted');
      });

      // Abort before calling to ensure signal.aborted is true
      abortController.abort(abortReason);

      const promise = model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test abort' }] }],
        abortSignal: abortController.signal,
      });

      // Should throw the abort reason since signal is aborted
      await expect(promise).rejects.toThrow(abortReason);
    });

    it('should classify a bare SDK exit error as auth from captured stderr', async () => {
      const stderrMessages: string[] = [];
      const stderrCallback = vi.fn((data: string) => {
        stderrMessages.push(data);
      });

      const modelWithStderr = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { stderr: stderrCallback },
      });

      // Mock query to call stderr callback then throw an error
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        // Simulate stderr output before error (e.g., auth failure message)
        if (options?.stderr) {
          options.stderr('Error: Not authenticated\n');
          options.stderr('Please run: claude login\n');
        }

        // The pinned SDK throws a bare process-exit error without stderr or exitCode.
        throw new Error('Claude Code process exited with code 1');
      });

      let thrownError: unknown;
      try {
        await modelWithStderr.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      // Verify user's stderr callback was still called
      expect(stderrCallback).toHaveBeenCalledWith('Error: Not authenticated\n');
      expect(stderrCallback).toHaveBeenCalledWith('Please run: claude login\n');

      expect(thrownError).toBeDefined();
      expect(thrownError).toBeInstanceOf(LoadAPIKeyError);
      expect(isAuthenticationError(thrownError)).toBe(true);
      expect((thrownError as Error).message).toContain('Please run: claude login');
      expect(getErrorMetadata(thrownError)?.stderr).toBe(
        'Error: Not authenticated\nPlease run: claude login\n'
      );
    });

    it('classifies a bare SDK exit error as auth from not authenticated stderr', async () => {
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        options?.stderr?.('Error: Not authenticated\n');
        throw new Error('Claude Code process exited with code 1');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toBeInstanceOf(LoadAPIKeyError);
      expect(isAuthenticationError(thrownError)).toBe(true);
      expect((thrownError as Error).message).toContain('stderr (tail): Error: Not authenticated');
      expect(getErrorMetadata(thrownError)?.stderr).toBe('Error: Not authenticated\n');
    });

    it('does not classify incidental auth wording on stderr as an auth error', async () => {
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        options?.stderr?.(
          'fetch failed: 401 Unauthorized from https://internal.example\n' +
            '[debug] authentication middleware initialized\n'
        );
        throw new Error('Claude Code process exited with code 1');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect(thrownError).not.toBeInstanceOf(LoadAPIKeyError);
      expect(isAuthenticationError(thrownError)).toBe(false);
      expect((thrownError as Error).message).toContain(
        'stderr (tail): fetch failed: 401 Unauthorized from https://internal.example'
      );
      expect((thrownError as Error).message).toContain(
        '[debug] authentication middleware initialized'
      );
    });

    it('surfaces and caps captured stderr for a bare SDK process-exit error', async () => {
      const collectedStderr = `discarded-prefix-${'x'.repeat(4100)}\nkept diagnostic`;
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        options?.stderr?.(collectedStderr);
        throw new Error('Claude Code process exited with code 1');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as Error).message).toContain('stderr (tail):');
      expect((thrownError as Error).message).toContain('kept diagnostic');
      const stderr = getErrorMetadata(thrownError)?.stderr;
      expect(stderr).toBeDefined();
      expect(Array.from(stderr ?? '')).toHaveLength(4000);
      expect(stderr?.endsWith('kept diagnostic')).toBe(true);
      expect(stderr).not.toContain('discarded-prefix');
    });

    it('classifies a bare SDK process-exit error as timeout from narrow stderr text', async () => {
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        options?.stderr?.('Request timed out while contacting the API\n');
        throw new Error('Claude Code process exited with code 1');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as APICallError).isRetryable).toBe(true);
      expect(getErrorMetadata(thrownError)?.code).toBe('TIMEOUT');
      expect(getErrorMetadata(thrownError)?.stderr).toBe(
        'Request timed out while contacting the API\n'
      );
      expect((thrownError as Error).message).toContain(
        'stderr (tail): Request timed out while contacting the API'
      );
    });

    it('classifies timeout from the capped SDK error stderr tail before mapping', async () => {
      const sdkStderr = `discarded-sdk-prefix-${'s'.repeat(4100)}\nRequest timed out from SDK stderr`;
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        options?.stderr?.('collected diagnostic\n');
        const error = new Error('Claude Code process exited with code 1');
        (error as Error & { stderr: string }).stderr = sdkStderr;
        throw error;
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (error) {
        thrownError = error;
      }

      expect(getErrorMetadata(thrownError)?.code).toBe('TIMEOUT');
      expect((thrownError as APICallError).isRetryable).toBe(true);
      const stderr = getErrorMetadata(thrownError)?.stderr;
      expect(Array.from(stderr ?? '').length).toBeLessThanOrEqual(4000);
      expect(stderr?.endsWith('Request timed out from SDK stderr')).toBe(true);
      expect(stderr).not.toContain('discarded-sdk-prefix');
      expect((thrownError as Error).message).toContain('stderr (tail):');
      expect((thrownError as Error).message).toContain('Request timed out from SDK stderr');
    });

    it('does not classify incidental timeout wording on stderr as a timeout', async () => {
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        options?.stderr?.('Loaded timeout configuration from disk\n');
        throw new Error('Claude Code process exited with code 1');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as APICallError).isRetryable).toBe(false);
      expect(getErrorMetadata(thrownError)?.code).toBeUndefined();
      expect((thrownError as Error).message).toContain('Loaded timeout configuration from disk');
    });

    it('prefers meaningful SDK error stderr and caps it before mapping', async () => {
      const sdkStderr = `discarded-sdk-prefix-${'s'.repeat(4100)}\nSDK diagnostic`;
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        options?.stderr?.('collected diagnostic\n');
        const error = new Error('Claude Code process exited with code 1');
        (error as Error & { stderr: string }).stderr = sdkStderr;
        throw error;
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (error) {
        thrownError = error;
      }

      const stderr = getErrorMetadata(thrownError)?.stderr;
      expect(Array.from(stderr ?? '')).toHaveLength(4000);
      expect(stderr?.endsWith('SDK diagnostic')).toBe(true);
      expect(stderr).not.toContain('collected diagnostic');
      expect(stderr).not.toContain('discarded-sdk-prefix');
    });

    it('falls back to collected stderr when SDK error stderr has no real content', async () => {
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        options?.stderr?.('collected diagnostic\n');
        const error = new Error('Claude Code process exited with code 1');
        (error as Error & { stderr: string }).stderr = ' \t\x1b[31m\x1b[0m ';
        throw error;
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (error) {
        thrownError = error;
      }

      expect(getErrorMetadata(thrownError)?.stderr).toBe('collected diagnostic\n');
      expect((thrownError as Error).message).toContain('collected diagnostic');
    });

    it('should detect /login pattern as authentication error', async () => {
      vi.mocked(mockQuery).mockImplementation(() => {
        throw new Error('Please run /login to authenticate');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeDefined();
      expect(isAuthenticationError(thrownError)).toBe(true);
    });

    it('should detect invalid api key pattern as authentication error', async () => {
      vi.mocked(mockQuery).mockImplementation(() => {
        throw new Error('Invalid API key provided');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeDefined();
      expect(isAuthenticationError(thrownError)).toBe(true);
    });

    it('should detect oauth_org_not_allowed pattern as authentication error', async () => {
      vi.mocked(mockQuery).mockImplementation(() => {
        throw new Error('Request failed: oauth_org_not_allowed');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeDefined();
      expect(isAuthenticationError(thrownError)).toBe(true);
    });

    it('should map overloaded errors to a retryable APICallError', async () => {
      vi.mocked(mockQuery).mockImplementation(() => {
        throw new Error('API error: overloaded');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as APICallError).isRetryable).toBe(true);
      expect((thrownError as APICallError).message).toContain('overloaded');
    });

    it('should map model_not_found errors to a non-retryable APICallError', async () => {
      vi.mocked(mockQuery).mockImplementation(() => {
        throw new Error('API error: model_not_found');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as APICallError).isRetryable).toBe(false);
      expect((thrownError as APICallError).message).toContain('model was not found');
    });

    it("should map 'no such model' errors to a non-retryable APICallError", async () => {
      vi.mocked(mockQuery).mockImplementation(() => {
        throw new Error('No such model: claude-nonexistent');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as APICallError).isRetryable).toBe(false);
      expect((thrownError as APICallError).message).toContain('model was not found');
    });

    // SDK 0.3.x delivers error kinds structurally: SDKAssistantMessage.error
    // carries the kind, and SDKResultError has `errors: string[]` (no `result`
    // field). These tests exercise that delivery path end to end.
    const structuredErrorResponse = (kind: string, errors: string[]) => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'assistant',
          error: kind,
          message: { type: 'message', role: 'assistant', content: [] },
          session_id: 'structured-error-session',
        };
        yield {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors,
          session_id: 'structured-error-session',
          total_cost_usd: 0,
          duration_ms: 10,
          usage: { input_tokens: 0, output_tokens: 0 },
        };
      },
    });

    it('should classify structured overloaded result errors as retryable', async () => {
      vi.mocked(mockQuery).mockReturnValue(
        structuredErrorResponse('overloaded', ['API request failed']) as any
      );

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as APICallError).isRetryable).toBe(true);
      // SDKResultError detail comes from errors[], not the missing result field
      expect((thrownError as APICallError).message).toContain('API request failed');
      expect(getErrorMetadata(thrownError)?.errorKind).toBe('overloaded');
    });

    it('should classify structured rate_limit result errors as retryable with the kind preserved', async () => {
      vi.mocked(mockQuery).mockReturnValue(
        structuredErrorResponse('rate_limit', ['Request failed with status 429']) as any
      );

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as APICallError).isRetryable).toBe(true);
      expect(getErrorMetadata(thrownError)?.errorKind).toBe('rate_limit');
    });

    it('should classify structured model_not_found result errors as non-retryable', async () => {
      vi.mocked(mockQuery).mockReturnValue(
        structuredErrorResponse('model_not_found', ['Request failed with status 404']) as any
      );

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as APICallError).isRetryable).toBe(false);
      expect((thrownError as APICallError).message).toContain('model was not found');
      expect(getErrorMetadata(thrownError)?.errorKind).toBe('model_not_found');
    });

    it.each(['oauth_org_not_allowed', 'authentication_failed'])(
      'should classify structured %s result errors as authentication errors with the kind preserved',
      async (kind) => {
        vi.mocked(mockQuery).mockReturnValue(
          structuredErrorResponse(kind, ['Request failed with status 403']) as any
        );

        let thrownError: unknown;
        try {
          await model.doGenerate({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
          });
        } catch (e) {
          thrownError = e;
        }

        expect(thrownError).toBeDefined();
        expect(thrownError).toBeInstanceOf(LoadAPIKeyError);
        expect(isAuthenticationError(thrownError)).toBe(true);
        expect(getErrorMetadata(thrownError)?.errorKind).toBe(kind);
      }
    );

    it('should emit a retryable error chunk for structured overloaded errors in streaming', async () => {
      vi.mocked(mockQuery).mockReturnValue(
        structuredErrorResponse('overloaded', ['API request failed']) as any
      );

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: ExtendedStreamPart[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const errorChunk = chunks.find((chunk) => chunk.type === 'error') as
        | { type: 'error'; error: unknown }
        | undefined;
      expect(errorChunk).toBeDefined();
      expect(errorChunk!.error).toBeInstanceOf(APICallError);
      expect((errorChunk!.error as APICallError).isRetryable).toBe(true);
      expect((errorChunk!.error as APICallError).message).toContain('API request failed');
    });

    // Account-state kinds (issue #155): billing hold / billing failure.
    // Non-retryable APICallError with console guidance — never LoadAPIKeyError,
    // because re-authenticating cannot fix the account.
    const ACCOUNT_ON_HOLD_GUIDANCE =
      'Your Anthropic account is on hold, so requests are being rejected. Resolve the hold in the Anthropic Console (https://console.anthropic.com), then retry — signing in again will not fix this.';
    const BILLING_ERROR_GUIDANCE =
      'A billing problem on your Anthropic account is blocking requests. Resolve the billing issue in the Anthropic Console (https://console.anthropic.com), then retry — signing in again will not fix this.';

    it.each([
      ['account_on_hold', ACCOUNT_ON_HOLD_GUIDANCE],
      ['billing_error', BILLING_ERROR_GUIDANCE],
    ])(
      'should map structured %s result errors to actionable non-retryable APICallErrors',
      async (kind, guidance) => {
        vi.mocked(mockQuery).mockReturnValue(
          structuredErrorResponse(kind, ['Request failed with status 402']) as any
        );

        let thrownError: unknown;
        try {
          await model.doGenerate({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
          });
        } catch (e) {
          thrownError = e;
        }

        expect(thrownError).toBeInstanceOf(APICallError);
        expect(thrownError).not.toBeInstanceOf(LoadAPIKeyError);
        expect((thrownError as APICallError).isRetryable).toBe(false);
        expect((thrownError as APICallError).message).toBe(
          `Request failed with status 402. ${guidance}`
        );
        expect(isAuthenticationError(thrownError)).toBe(false);
        expect(isAccountStateError(thrownError)).toBe(true);
        expect(getErrorMetadata(thrownError)?.errorKind).toBe(kind);
      }
    );

    it('should classify structured account_on_hold errors before the auth-substring heuristics', async () => {
      vi.mocked(mockQuery).mockReturnValue(
        structuredErrorResponse('account_on_hold', ['Request unauthorized: account on hold']) as any
      );

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect(thrownError).not.toBeInstanceOf(LoadAPIKeyError);
      expect(isAuthenticationError(thrownError)).toBe(false);
      expect(isAccountStateError(thrownError)).toBe(true);
    });

    it.each([
      ['billing_error', 'upstream flagged account_on_hold for this org', BILLING_ERROR_GUIDANCE],
      ['account_on_hold', 'upstream flagged billing_error for this org', ACCOUNT_ON_HOLD_GUIDANCE],
    ])(
      'should keep the structured kind %s authoritative over conflicting message text',
      async (kind, errorsText, guidance) => {
        vi.mocked(mockQuery).mockReturnValue(structuredErrorResponse(kind, [errorsText]) as any);

        let thrownError: unknown;
        try {
          await model.doGenerate({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
          });
        } catch (e) {
          thrownError = e;
        }

        expect(thrownError).toBeInstanceOf(APICallError);
        expect((thrownError as APICallError).message).toBe(`${errorsText}. ${guidance}`);
        expect(getErrorMetadata(thrownError)?.errorKind).toBe(kind);
      }
    );

    it('should not treat account-state tokens in message text as account-state errors without a structured kind', async () => {
      vi.mocked(mockQuery).mockImplementation(() => {
        throw new Error('API error: billing_error');
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      expect((thrownError as APICallError).isRetryable).toBe(false);
      expect((thrownError as APICallError).message).not.toContain('console.anthropic.com');
      expect((thrownError as APICallError).message).not.toContain('Anthropic Console');
      expect(getErrorMetadata(thrownError)?.errorKind).toBeUndefined();
      expect(isAccountStateError(thrownError)).toBe(false);
    });

    it('should preserve the structured kind when message text routes to the timeout branch', async () => {
      vi.mocked(mockQuery).mockReturnValue(
        structuredErrorResponse('unknown', ['Gateway timeout while routing request']) as any
      );

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(isTimeoutError(thrownError)).toBe(true);
      expect((thrownError as APICallError).isRetryable).toBe(true);
      expect(getErrorMetadata(thrownError)?.code).toBe('TIMEOUT');
      expect(getErrorMetadata(thrownError)?.errorKind).toBe('unknown');
    });

    it.each(['server_error', 'future_sdk_kind'])(
      'should fall through unmapped structured kind %s to a generic non-retryable error with the kind preserved',
      async (kind) => {
        vi.mocked(mockQuery).mockReturnValue(
          structuredErrorResponse(kind, ['Internal server error']) as any
        );

        let thrownError: unknown;
        try {
          await model.doGenerate({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
          });
        } catch (e) {
          thrownError = e;
        }

        expect(thrownError).toBeInstanceOf(APICallError);
        expect(thrownError).not.toBeInstanceOf(LoadAPIKeyError);
        expect((thrownError as APICallError).isRetryable).toBe(false);
        expect((thrownError as APICallError).message).not.toContain('Anthropic Console');
        expect((thrownError as APICallError).message).not.toContain('model was not found');
        expect((thrownError as APICallError).message).not.toContain('authenticated');
        expect(getErrorMetadata(thrownError)?.errorKind).toBe(kind);
        expect(isAccountStateError(thrownError)).toBe(false);
        expect(isAuthenticationError(thrownError)).toBe(false);
      }
    );

    it.each([
      ['account_on_hold', ACCOUNT_ON_HOLD_GUIDANCE],
      ['billing_error', BILLING_ERROR_GUIDANCE],
    ])(
      'should emit a non-retryable error chunk for structured %s errors in streaming',
      async (kind, guidance) => {
        vi.mocked(mockQuery).mockReturnValue(
          structuredErrorResponse(kind, ['Request failed with status 402']) as any
        );

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });

        const chunks: ExtendedStreamPart[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        const errorChunk = chunks.find((chunk) => chunk.type === 'error') as
          | { type: 'error'; error: unknown }
          | undefined;
        expect(errorChunk).toBeDefined();
        expect(errorChunk!.error).toBeInstanceOf(APICallError);
        expect((errorChunk!.error as APICallError).isRetryable).toBe(false);
        expect((errorChunk!.error as APICallError).message).toBe(
          `Request failed with status 402. ${guidance}`
        );
        expect(getErrorMetadata(errorChunk!.error)?.errorKind).toBe(kind);
        expect(isAccountStateError(errorChunk!.error)).toBe(true);
      }
    );

    it('should append the stderr tail once to account-state errors and keep full stderr in metadata', async () => {
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        options?.stderr?.('Billing hold diagnostic line\n');
        return structuredErrorResponse('account_on_hold', [
          'Request failed with status 402',
        ]) as any;
      });

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeInstanceOf(APICallError);
      const message = (thrownError as APICallError).message;
      expect(message).toBe(
        `Request failed with status 402. ${ACCOUNT_ON_HOLD_GUIDANCE} | stderr (tail): Billing hold diagnostic line`
      );
      expect(message.match(/ \| stderr \(tail\):/g)).toHaveLength(1);
      expect(getErrorMetadata(thrownError)?.stderr).toBe('Billing hold diagnostic line\n');
      expect(getErrorMetadata(thrownError)?.errorKind).toBe('account_on_hold');
      expect(isAccountStateError(thrownError)).toBe(true);
    });

    it('should throw error when result message has is_error flag', async () => {
      // This simulates the actual CLI response when unauthenticated
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success', // CLI returns success subtype even on error
            is_error: true,
            result: 'Invalid API key · Please run /login',
            session_id: 'test-session',
            total_cost_usd: 0,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeDefined();
      expect(thrownError).toBeInstanceOf(Error);
      // The error message should contain the original error content
      expect((thrownError as Error).message).toContain('Invalid API key');
      // The error should be converted to an auth error (contains /login pattern)
      expect(isAuthenticationError(thrownError)).toBe(true);
    });

    it('should use default message when is_error is true but result field is missing', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            is_error: true,
            // No result field
            session_id: 'test-session',
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      let thrownError: unknown;
      try {
        await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeDefined();
      expect(thrownError).toBeInstanceOf(Error);
      expect((thrownError as Error).message).toBe('Claude Code CLI returned an error');
    });

    it('should include stderr in error metadata when is_error is true', async () => {
      const stderrCallback = vi.fn();
      const modelWithStderr = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { stderr: stderrCallback },
      });

      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        // Simulate stderr being emitted before the is_error result
        if (options?.stderr) {
          options.stderr('Warning: some diagnostic info\n');
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              subtype: 'success',
              is_error: true,
              result: 'Some error occurred',
              session_id: 'test-session',
            };
          },
        } as any;
      });

      let thrownError: unknown;
      try {
        await modelWithStderr.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });
      } catch (e) {
        thrownError = e;
      }

      // Verify stderr callback was invoked
      expect(stderrCallback).toHaveBeenCalledWith('Warning: some diagnostic info\n');

      // Verify error was thrown
      expect(thrownError).toBeDefined();
      expect((thrownError as Error).message).toBe(
        'Some error occurred | stderr (tail): Warning: some diagnostic info'
      );

      // Verify error metadata includes collected stderr
      const metadata = getErrorMetadata(thrownError);
      expect(metadata?.stderr).toBe('Warning: some diagnostic info\n');
    });

    it('recovers from CLI truncation errors and returns buffered text', async () => {
      const repeatedTasks = Array.from({ length: 400 }, (_, i) => `task-${i}`).join('","');
      const partialResponse = `{"tasks": ["${repeatedTasks}`;
      const truncationPosition = partialResponse.length;
      const truncationError = new SyntaxError(
        `Unexpected end of JSON input at position ${truncationPosition} (line 1 column ${
          truncationPosition + 1
        })`
      );

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: partialResponse }],
            },
          };
          throw truncationError;
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate tasks' }] }],
        responseFormat: { type: 'json' },
      } as any);

      expect(result.finishReason.unified).toBe('length');
      const hasTruncationWarning = result.warnings.some(
        (warning) =>
          'message' in warning &&
          typeof warning.message === 'string' &&
          warning.message.includes('output ended unexpectedly')
      );
      expect(hasTruncationWarning).toBe(true);
      expect(result.providerMetadata?.['claude-code']?.truncated).toBe(true);
      expect(result.content[0]).toEqual(
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('task-10'),
        })
      );
    });

    it('propagates JSON syntax errors without marking truncation', async () => {
      const partialResponse = '{"tasks": ["task-1"}';
      const parseError = new SyntaxError('Unexpected token } in JSON at position 18');

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: partialResponse }],
            },
          };
          throw parseError;
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await expect(
        model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate tasks' }] }],
          responseFormat: { type: 'json' },
        } as any)
      ).rejects.toThrow(/Unexpected token \}/);
    });

    it('propagates short unexpected end errors without treating as truncation', async () => {
      const partialResponse = '{"tasks": "';
      const parseError = new SyntaxError('Unexpected end of JSON input');

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: partialResponse }],
            },
          };
          throw parseError;
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await expect(
        model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate tasks' }] }],
          responseFormat: { type: 'json' },
        } as any)
      ).rejects.toThrow(/Unexpected end of JSON input/);
    });

    it('should include modelUsage in providerMetadata when available', async () => {
      const mockModelUsage = {
        'claude-sonnet-4-20250514': {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 10,
          webSearchRequests: 0,
          costUSD: 0.001,
          contextWindow: 200000,
          maxOutputTokens: 16384,
        },
      };

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'model-usage-session',
            usage: { input_tokens: 100, output_tokens: 50 },
            total_cost_usd: 0.001,
            duration_ms: 500,
            modelUsage: mockModelUsage,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      expect(result.providerMetadata?.['claude-code']?.modelUsage).toEqual(mockModelUsage);
    });

    it('should not include modelUsage in providerMetadata when not available', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'no-model-usage-session',
            usage: { input_tokens: 100, output_tokens: 50 },
            total_cost_usd: 0.001,
            duration_ms: 500,
            // No modelUsage field
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      expect(result.providerMetadata?.['claude-code']?.modelUsage).toBeUndefined();
    });

    it('extracts thinking blocks as reasoning content parts', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                { type: 'thinking', thinking: 'Let me reason about this...' },
                { type: 'text', text: 'Here is the answer.' },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'thinking-session',
            usage: { input_tokens: 50, output_tokens: 30 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Think about this' }] }],
      } as any);

      if (result.content.length < 2) {
        throw new Error(`expected at least 2 content parts, got ${result.content.length}`);
      }
      expect(result.content[0]).toEqual({ type: 'reasoning', text: 'Let me reason about this...' });
      expect(result.content[1]).toEqual({ type: 'text', text: 'Here is the answer.' });
      expect(result.providerMetadata?.['claude-code']?.thinkingTraces).toEqual([
        'Let me reason about this...',
      ]);
    });

    it('returns only text part when no thinking blocks present', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Just text, no thinking.' }],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'no-thinking-session',
            usage: { input_tokens: 10, output_tokens: 10 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      } as any);

      expect(result.content).toHaveLength(1);
      expect(result.content[0]).toEqual({ type: 'text', text: 'Just text, no thinking.' });
      expect(result.providerMetadata?.['claude-code']?.thinkingTraces).toBeUndefined();
    });

    describe('provider-executed tool content parts', () => {
      it('suppresses the internal StructuredOutput tool-call in JSON-mode doGenerate content', async () => {
        const toolUseId = 'toolu_gen_structured_output';
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: toolUseId,
                    name: 'StructuredOutput',
                    input: { name: 'Alice' },
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-structured-output-session',
              structured_output: { name: 'Alice' },
              stop_reason: 'tool_use',
              usage: { input_tokens: 8, output_tokens: 4 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        } as any);

        expect(result.content.some((part: any) => part.type === 'tool-call')).toBe(false);
        expect(result.content).toEqual([{ type: 'text', text: '{"name":"Alice"}' }]);
        expect(result.finishReason).toEqual({ unified: 'stop', raw: 'tool_use' });
      });

      it('suppresses internal StructuredOutput tool results in JSON-mode doGenerate content', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            for (const [id, input, verdict, isError] of [
              ['toolu_gen_so_1', { answer: 'forty-two' }, 'answer must be a number', true],
              ['toolu_gen_so_2', { answer: 42 }, 'Structured output provided successfully', false],
            ] as const) {
              yield {
                type: 'assistant',
                message: { content: [{ type: 'tool_use', id, name: 'StructuredOutput', input }] },
              };
              yield {
                type: 'user',
                message: {
                  content: [
                    { type: 'tool_result', tool_use_id: id, content: verdict, is_error: isError },
                  ],
                },
              };
            }
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-structured-output-retry-session',
              structured_output: { answer: 42 },
              usage: { input_tokens: 8, output_tokens: 4 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        } as any);

        expect(result.content).toEqual([{ type: 'text', text: '{"answer":42}' }]);
      });

      it('emits ordered tool-call and tool-result content parts interleaved with text', async () => {
        const toolUseId = 'toolu_gen_calc';
        const toolName = 'mcp__myTools__calculator';
        const toolInput = { operation: 'multiply', a: 12, b: 34 };

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              message: {
                content: [
                  { type: 'text', text: 'Let me calculate that. ' },
                  { type: 'tool_use', id: toolUseId, name: toolName, input: toolInput },
                ],
              },
            };
            yield {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: toolUseId,
                    name: toolName,
                    content: '{"result":408}',
                    is_error: false,
                  },
                ],
              },
            };
            yield {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'The answer is 408.' }] },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-tool-session',
              usage: { input_tokens: 5, output_tokens: 3 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Multiply 12 by 34' }] }],
        } as any);

        expect(result.content.map((part: any) => part.type)).toEqual([
          'text',
          'tool-call',
          'tool-result',
          'text',
        ]);
        expect(result.content[0]).toEqual({ type: 'text', text: 'Let me calculate that. ' });
        expect(result.content[1]).toEqual({
          type: 'tool-call',
          toolCallId: toolUseId,
          toolName,
          input: JSON.stringify(toolInput),
          providerExecuted: true,
          dynamic: true,
          providerMetadata: {
            'claude-code': {
              rawInput: JSON.stringify(toolInput),
              parentToolCallId: null,
            },
          },
        });
        expect(result.content[2]).toEqual({
          type: 'tool-result',
          toolCallId: toolUseId,
          toolName,
          // JSON string results are normalized to objects (matches doStream)
          result: { result: 408 },
          isError: false,
          dynamic: true,
          providerMetadata: {
            'claude-code': {
              rawResult: '{"result":408}',
              rawResultTruncated: false,
              parentToolCallId: null,
            },
          },
        });
        expect(result.content[3]).toEqual({ type: 'text', text: 'The answer is 408.' });
        expect(result.finishReason.unified).toBe('stop');
      });

      it('truncates long tool results in doGenerate content at maxToolResultSize', async () => {
        const maxToolResultSize = 100;
        const modelWithLimit = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: { maxToolResultSize },
        });
        const toolUseId = 'toolu_gen_truncate';
        const toolName = 'Read';
        const longText = 'x'.repeat(maxToolResultSize + 15);
        const truncatedText = `${longText.slice(0, maxToolResultSize)}\n...[truncated ${
          longText.length - maxToolResultSize
        } chars]`;

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: toolUseId,
                    name: toolName,
                    input: { file_path: '/tmp/example.txt' },
                  },
                ],
              },
            };
            yield {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: toolUseId,
                    name: toolName,
                    content: longText,
                    is_error: false,
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-tool-truncate-session',
              usage: { input_tokens: 4, output_tokens: 2 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await modelWithLimit.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Read file' }] }],
        } as any);

        const toolResult = result.content.find((part: any) => part.type === 'tool-result') as any;
        expect(toolResult).toBeDefined();
        expect(toolResult.result).toBe(truncatedText);
        expect(toolResult.providerMetadata?.['claude-code']).toEqual({
          rawResult: truncatedText,
          rawResultTruncated: true,
          parentToolCallId: null,
        });
      });

      it('maps tool_error blocks to V4 isError tool-result content parts', async () => {
        const toolUseId = 'toolu_gen_error';
        const toolName = 'Read';
        const errorMessage = 'File not found: /nonexistent.txt';

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: toolUseId,
                    name: toolName,
                    input: { file_path: '/nonexistent.txt' },
                  },
                ],
              },
            };
            yield {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_error',
                    tool_use_id: toolUseId,
                    name: toolName,
                    error: errorMessage,
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-tool-error-session',
              usage: { input_tokens: 10, output_tokens: 0 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Read missing file' }] }],
        });

        // V4 provider output has no 'tool-error' content member. The provider
        // maps CLI tool_error blocks to tool-result parts with isError: true;
        // AI SDK core derives user-facing tool-error semantics from that shape.
        const partTypes = result.content.map((part) => part.type);
        expect(partTypes).not.toContain('tool-error');
        expect(partTypes.indexOf('tool-result')).toBeGreaterThan(partTypes.indexOf('tool-call'));
        const toolError = result.content.find((part) => part.type === 'tool-result');
        expect(toolError).toEqual({
          type: 'tool-result',
          toolCallId: toolUseId,
          toolName,
          result: errorMessage,
          isError: true,
          dynamic: true,
          providerMetadata: {
            'claude-code': {
              rawError: errorMessage,
              parentToolCallId: null,
            },
          },
        });
      });

      it('emits result: "" for tool_result blocks with no content field (NonNullable contract)', async () => {
        const noContentToolId = 'toolu_gen_nocontent';
        const nullStringToolId = 'toolu_gen_nullstring';

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: noContentToolId,
                    name: 'Bash',
                    input: { command: 'true' },
                  },
                  { type: 'tool_use', id: nullStringToolId, name: 'Bash', input: { command: 'x' } },
                ],
              },
            };
            yield {
              type: 'user',
              message: {
                content: [
                  // No `content` field at all (optional per the SDK types)
                  { type: 'tool_result', tool_use_id: noContentToolId, name: 'Bash' },
                  // String "null" normalizes to JSON null, which must not
                  // violate NonNullable<JSONValue> either
                  {
                    type: 'tool_result',
                    tool_use_id: nullStringToolId,
                    name: 'Bash',
                    content: 'null',
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-empty-result-session',
              usage: { input_tokens: 2, output_tokens: 1 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run it' }] }],
        } as any);

        const toolResults = result.content.filter(
          (part: any) => part.type === 'tool-result'
        ) as any[];
        expect(toolResults).toHaveLength(2);
        const noContentResult = toolResults.find((part) => part.toolCallId === noContentToolId);
        expect(noContentResult?.result).toBe('');
        expect(noContentResult?.providerMetadata?.['claude-code']?.rawResult).toBe('');
        const nullStringResult = toolResults.find((part) => part.toolCallId === nullStringToolId);
        expect(nullStringResult?.result).toBe('');
        // rawResult preserves the original string the tool returned
        expect(nullStringResult?.providerMetadata?.['claude-code']?.rawResult).toBe('null');
      });

      it('infers parentToolCallId from a single active Task tool', async () => {
        const taskToolId = 'toolu_gen_task';
        const childToolId = 'toolu_gen_child';
        const childToolName = 'Bash';

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: taskToolId,
                    name: 'Task',
                    input: { objective: 'Run command' },
                  },
                  {
                    type: 'tool_use',
                    id: childToolId,
                    name: childToolName,
                    input: { command: 'ls' },
                  },
                ],
              },
            };
            yield {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: childToolId,
                    name: childToolName,
                    content: 'done',
                    is_error: false,
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-task-parent-session',
              usage: { input_tokens: 2, output_tokens: 1 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Do work' }] }],
        } as any);

        const toolCalls = result.content.filter((part: any) => part.type === 'tool-call') as any[];
        expect(toolCalls).toHaveLength(2);
        const taskCall = toolCalls.find((part) => part.toolCallId === taskToolId);
        const childCall = toolCalls.find((part) => part.toolCallId === childToolId);
        // Task tools are top-level (never have a parent)
        expect(taskCall?.providerMetadata?.['claude-code']?.parentToolCallId).toBeNull();
        expect(childCall?.providerMetadata?.['claude-code']?.parentToolCallId).toBe(taskToolId);
        const childResult = result.content.find(
          (part: any) => part.type === 'tool-result' && part.toolCallId === childToolId
        ) as any;
        expect(childResult?.providerMetadata?.['claude-code']?.parentToolCallId).toBe(taskToolId);
      });

      it('treats an explicit null parent_tool_use_id as top-level (not inferred under an active Task)', async () => {
        // SDK 0.3 messages always carry parent_tool_use_id (string | null).
        // A null value means top-level; it must NOT fall through to the
        // single-active-Task timing inference.
        const taskToolId = 'toolu_gen_active_task';
        const topLevelToolId = 'toolu_gen_toplevel';

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // A Task starts (becomes the single active Task).
            yield {
              type: 'assistant',
              uuid: 'uuid-task',
              parent_tool_use_id: null,
              message: {
                content: [
                  { type: 'tool_use', id: taskToolId, name: 'Task', input: { objective: 'x' } },
                ],
              },
            };
            // A separate top-level message (parent_tool_use_id: null) emits a
            // normal tool WHILE the Task is active. It must stay top-level.
            yield {
              type: 'assistant',
              uuid: 'uuid-top',
              parent_tool_use_id: null,
              message: {
                content: [
                  { type: 'tool_use', id: topLevelToolId, name: 'Read', input: { file: 'x' } },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-explicit-null-session',
              usage: { input_tokens: 2, output_tokens: 1 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Do work' }] }],
        } as any);

        const toolCalls = result.content.filter((p: any) => p.type === 'tool-call') as any[];
        const topCall = toolCalls.find((p) => p.toolCallId === topLevelToolId);
        // Explicit null => top-level, NOT nested under the active Task.
        expect(topCall?.providerMetadata?.['claude-code']?.parentToolCallId).toBeNull();
      });

      it("infers parentToolCallId for subagents launched via the 'Agent' tool name", async () => {
        // Upstream Agent SDK docs name the subagent tool 'Agent' ('Task' is
        // the backwards-compatible alias used by the currently-pinned CLI);
        // parent tracking must recognize both.
        const agentToolId = 'toolu_gen_agent';
        const childToolId = 'toolu_gen_agent_child';

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: agentToolId,
                    name: 'Agent',
                    input: { description: 'Run command', prompt: 'ls' },
                  },
                  {
                    type: 'tool_use',
                    id: childToolId,
                    name: 'Bash',
                    input: { command: 'ls' },
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-agent-parent-session',
              usage: { input_tokens: 2, output_tokens: 1 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Do work' }] }],
        } as any);

        const toolCalls = result.content.filter((part: any) => part.type === 'tool-call') as any[];
        const agentCall = toolCalls.find((part) => part.toolCallId === agentToolId);
        const childCall = toolCalls.find((part) => part.toolCallId === childToolId);
        // 'Agent' tools are top-level subagent launchers (never have a parent)
        expect(agentCall?.providerMetadata?.['claude-code']?.parentToolCallId).toBeNull();
        // ...and act as the fallback parent for nested tools, same as 'Task'
        expect(childCall?.providerMetadata?.['claude-code']?.parentToolCallId).toBe(agentToolId);
      });

      it('retracts tool parts from superseded assistant messages', async () => {
        const refusedToolId = 'toolu_gen_refused';

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              uuid: 'uuid-refused',
              message: {
                content: [
                  { type: 'text', text: 'Refused partial answer' },
                  {
                    type: 'tool_use',
                    id: refusedToolId,
                    name: 'Bash',
                    input: { command: 'echo refused' },
                  },
                ],
              },
            };
            yield {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: refusedToolId,
                    name: 'Bash',
                    content: 'refused',
                    is_error: false,
                  },
                ],
              },
            };
            yield {
              type: 'assistant',
              uuid: 'uuid-replacement',
              supersedes: ['uuid-refused'],
              message: { content: [{ type: 'text', text: 'Replacement answer' }] },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-supersede-tools-session',
              usage: { input_tokens: 10, output_tokens: 5 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        } as any);

        // The retracted tool-call AND its already-arrived tool-result are
        // dropped along with the refused text; only the replacement survives.
        expect(result.content).toEqual([{ type: 'text', text: 'Replacement answer' }]);
      });

      it('evicts content named only by the model_refusal_fallback notice in doGenerate', async () => {
        // No assistant `supersedes`: the end-of-turn fallback notice's
        // retracted_message_uuids is the sole eviction signal, and it must
        // still drop the refused text + tool call + tool result.
        const refusedToolId = 'toolu_gen_notice_refused';
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              uuid: 'uuid-refused',
              message: {
                content: [
                  { type: 'text', text: 'Refused partial answer' },
                  {
                    type: 'tool_use',
                    id: refusedToolId,
                    name: 'Bash',
                    input: { command: 'echo refused' },
                  },
                ],
              },
            };
            yield {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: refusedToolId,
                    name: 'Bash',
                    content: 'refused',
                    is_error: false,
                  },
                ],
              },
            };
            yield {
              type: 'assistant',
              uuid: 'uuid-replacement',
              // No `supersedes` - the notice below is the only signal.
              message: { content: [{ type: 'text', text: 'Replacement answer' }] },
            };
            yield {
              type: 'system',
              subtype: 'model_refusal_fallback',
              trigger: 'refusal',
              direction: 'retry',
              original_model: 'claude-opus-4-6',
              fallback_model: 'claude-sonnet-4-5',
              request_id: 'req-notice',
              retracted_message_uuids: ['uuid-refused'],
              content: 'Retried on fallback model',
              session_id: 'gen-notice-session',
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-notice-session',
              usage: { input_tokens: 10, output_tokens: 5 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        } as any);

        expect(result.content).toEqual([{ type: 'text', text: 'Replacement answer' }]);
      });

      it('evicts a tool_result by its OWN message uuid named in retracted_message_uuids', async () => {
        // The tool_use is NOT retracted; only the tool_result frame's own
        // message uuid appears in retracted_message_uuids (the SDK documents
        // tombstoned tool_results as direct entries). It must still be evicted.
        const keptToolId = 'toolu_gen_kept_call';
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              uuid: 'uuid-assistant',
              message: {
                content: [
                  { type: 'text', text: 'Answer.' },
                  { type: 'tool_use', id: keptToolId, name: 'Read', input: { file: 'x' } },
                ],
              },
            };
            yield {
              type: 'user',
              uuid: 'uuid-toolresult',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: keptToolId,
                    name: 'Read',
                    content: 'stale result',
                    is_error: false,
                  },
                ],
              },
            };
            yield {
              type: 'system',
              subtype: 'model_refusal_fallback',
              trigger: 'refusal',
              direction: 'retry',
              original_model: 'claude-opus-4-6',
              fallback_model: 'claude-sonnet-4-5',
              request_id: 'req-notice',
              // Names the tool_result frame's own uuid, NOT the assistant uuid.
              retracted_message_uuids: ['uuid-toolresult'],
              content: 'Retried',
              session_id: 'gen-toolresult-uuid-session',
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-toolresult-uuid-session',
              usage: { input_tokens: 10, output_tokens: 5 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        } as any);

        // The tool-result is gone; the kept text and its (non-retracted)
        // tool-call remain.
        const kinds = result.content.map((part: any) => part.type);
        expect(result.content.some((part: any) => part.type === 'tool-result')).toBe(false);
        expect(kinds).toContain('text');
        expect(
          result.content.some(
            (part: any) => part.type === 'tool-call' && part.toolCallId === keptToolId
          )
        ).toBe(true);
      });

      it('removes retracted Task tools from fallback-parent inference', async () => {
        const retractedTaskId = 'toolu_gen_retracted_task';
        const laterToolId = 'toolu_gen_later_tool';

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // Refused message contains a Task tool whose result never arrives
            yield {
              type: 'assistant',
              uuid: 'uuid-refused-task',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: retractedTaskId,
                    name: 'Task',
                    input: { objective: 'refused work' },
                  },
                ],
              },
            };
            yield {
              type: 'assistant',
              uuid: 'uuid-replacement',
              supersedes: ['uuid-refused-task'],
              message: { content: [{ type: 'text', text: 'Replacement' }] },
            };
            // A later top-level tool with no parent info must NOT be
            // attributed to the retracted (never-emitted) Task.
            yield {
              type: 'assistant',
              uuid: 'uuid-later',
              message: {
                content: [
                  { type: 'tool_use', id: laterToolId, name: 'Bash', input: { command: 'ls' } },
                ],
              },
            };
            yield {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: laterToolId,
                    name: 'Bash',
                    content: 'ok',
                    is_error: false,
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-retracted-task-session',
              usage: { input_tokens: 5, output_tokens: 3 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        } as any);

        const toolCalls = result.content.filter((part: any) => part.type === 'tool-call') as any[];
        expect(toolCalls.map((part) => part.toolCallId)).toEqual([laterToolId]);
        // No dangling parent reference to the retracted Task
        expect(toolCalls[0]?.providerMetadata?.['claude-code']?.parentToolCallId).toBeNull();
        const toolResult = result.content.find((part: any) => part.type === 'tool-result') as any;
        expect(toolResult?.providerMetadata?.['claude-code']?.parentToolCallId).toBeNull();
      });

      it('drops late tool results for retracted tool calls instead of emitting orphans', async () => {
        const retractedToolId = 'toolu_gen_late_result';

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              uuid: 'uuid-refused-call',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: retractedToolId,
                    name: 'Bash',
                    input: { command: 'echo refused' },
                  },
                ],
              },
            };
            yield {
              type: 'assistant',
              uuid: 'uuid-replacement',
              supersedes: ['uuid-refused-call'],
              message: { content: [{ type: 'text', text: 'Replacement answer' }] },
            };
            // tool_result arrives AFTER the supersede: it must be dropped,
            // not paired with a synthesized call or left as an orphan
            // (AI SDK core's asContent throws on unpaired tool-results).
            yield {
              type: 'user',
              message: {
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: retractedToolId,
                    name: 'Bash',
                    content: 'late result',
                    is_error: false,
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'gen-late-result-session',
              usage: { input_tokens: 5, output_tokens: 3 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        } as any);

        expect(result.content).toEqual([{ type: 'text', text: 'Replacement answer' }]);
      });
    });
  });

  describe('doStream', () => {
    it('invokes onQueryCreated with the query response', async () => {
      const onQueryCreated = vi.fn();
      const modelWithHook = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onQueryCreated } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Hello' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'stream-query',
            usage: { input_tokens: 1, output_tokens: 1 },
            total_cost_usd: 0.001,
            duration_ms: 50,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await modelWithHook.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      const reader = stream.getReader();
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }

      expect(onQueryCreated).toHaveBeenCalledTimes(1);
      expect(onQueryCreated).toHaveBeenCalledWith(mockResponse);
    });

    it('isolates onQueryControllerCreated throw/reject failures in doStream', async () => {
      const failures = [
        {
          label: 'sync throw',
          callback: () => {
            throw new Error('stream controller observer failed');
          },
        },
        {
          label: 'async reject',
          callback: async () => {
            throw new Error('stream controller observer rejected');
          },
        },
      ];

      for (const failure of failures) {
        const warn = vi.fn();
        const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
        const onQueryControllerCreated = vi.fn(failure.callback);
        const modelWithHook = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: { logger, onQueryControllerCreated },
        });
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'Controller stream' }] },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: `stream-controller-isolation-${failure.label}`,
              usage: { input_tokens: 1, output_tokens: 1 },
            };
          },
        } as unknown as Query; // Minimal Query double; this path only consumes AsyncIterable.
        vi.mocked(mockQuery).mockReturnValue(mockResponse);

        const { stream } = await modelWithHook.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
        });
        const chunks: LanguageModelV4StreamPart[] = [];
        const reader = stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        expect(chunks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'text-delta', delta: 'Controller stream' }),
            expect.objectContaining({ type: 'finish' }),
          ])
        );
        expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);
        expect(onQueryControllerCreated).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => {
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('onQueryControllerCreated callback failed')
          );
        });
      }
    });

    it('invokes onSdkMessage for doStream SDK messages and isolates callback errors', async () => {
      const seenMessages: SDKMessage[] = [];
      const onSdkMessage = vi.fn((message: SDKMessage) => {
        seenMessages.push(message);
        if (message.type === 'assistant') {
          throw new Error('observer failed');
        }
      });
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onSdkMessage },
      });
      const systemMessage = {
        type: 'system',
        subtype: 'init',
        session_id: 'sdk-message-stream',
        mcp_servers: [],
      };
      const assistantMessage = {
        type: 'assistant',
        session_id: 'sdk-message-stream',
        uuid: 'uuid-assistant-stream',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: 'Hello stream' }] },
      };
      const resultMessage = {
        type: 'result',
        subtype: 'success',
        session_id: 'sdk-message-stream',
        usage: { input_tokens: 1, output_tokens: 2 },
        total_cost_usd: 0.001,
        duration_ms: 25,
      };
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield systemMessage;
          yield assistantMessage;
          yield resultMessage;
        },
      };
      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await modelWithCallback.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      const chunks: LanguageModelV4StreamPart[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      expect(chunks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'text-delta', delta: 'Hello stream' }),
          expect.objectContaining({ type: 'finish' }),
        ])
      );
      expect(onSdkMessage).toHaveBeenCalledTimes(3);
      expect(seenMessages).toEqual([systemMessage, assistantMessage, resultMessage]);
    });

    it('invokes raw onSdkMessage for post-result prompt_suggestion in doStream', async () => {
      const seenMessages: SDKMessage[] = [];
      const onSdkMessage = vi.fn((message: SDKMessage) => {
        seenMessages.push(message);
      });
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onSdkMessage },
      });
      const resultMessage = {
        type: 'result',
        subtype: 'success',
        session_id: 'raw-stream-suggestion-session',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const promptSuggestionMessage = {
        type: 'prompt_suggestion',
        suggestion: 'Try a follow-up stream prompt',
        session_id: 'raw-stream-suggestion-session',
      };
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield resultMessage;
          yield promptSuggestionMessage;
        },
      } as unknown as Query; // Replayable Query double; callback delivery is asserted below.
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      const { stream } = await modelWithCallback.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });
      const reader = stream.getReader();
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }

      await vi.waitFor(() => {
        expect(seenMessages).toEqual([resultMessage, promptSuggestionMessage]);
      });
      expect(onSdkMessage).toHaveBeenCalledTimes(2);
    });

    it('does not duplicate onSdkMessage delivery while draining replayable doStream iterables', async () => {
      const seenMessages: SDKMessage[] = [];
      const onSdkMessage = vi.fn((message: SDKMessage) => {
        seenMessages.push(message);
      });
      const onPromptSuggestion = vi.fn();
      const modelWithCallbacks = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onPromptSuggestion, onSdkMessage },
      });
      const assistantMessage = {
        type: 'assistant',
        session_id: 'replayable-stream-suggestion-session',
        message: { content: [{ type: 'text', text: 'Replay-safe stream' }] },
      };
      const resultMessage = {
        type: 'result',
        subtype: 'success',
        session_id: 'replayable-stream-suggestion-session',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      const promptSuggestionMessage = {
        type: 'prompt_suggestion',
        suggestion: 'Replay-safe stream follow-up',
        session_id: 'replayable-stream-suggestion-session',
      };
      const messages = [assistantMessage, resultMessage, promptSuggestionMessage];
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield* messages;
        },
      } as unknown as Query; // Deliberately replayable; a second iterator would re-emit prior messages.
      vi.mocked(mockQuery).mockReturnValue(mockResponse);

      const { stream } = await modelWithCallbacks.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });
      const chunks: LanguageModelV4StreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      expect(chunks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'text-delta', delta: 'Replay-safe stream' }),
          expect.objectContaining({ type: 'finish' }),
        ])
      );
      await vi.waitFor(() => {
        expect(seenMessages).toEqual(messages);
      });
      expect(onSdkMessage).toHaveBeenCalledTimes(3);
      expect(onPromptSuggestion).toHaveBeenCalledTimes(1);
      expect(onPromptSuggestion).toHaveBeenCalledWith('Replay-safe stream follow-up');
    });

    it('should log actionable MCP warnings on stream init for failed servers', async () => {
      const warn = vi.fn();
      const logger: Logger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn,
        error: vi.fn(),
      };
      const modelWithLogger = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { logger },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'init',
            session_id: 'stream-session-1',
            mcp_servers: [{ name: 'filesystem', status: 'failed', error: 'spawn failed' }],
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'stream-session-1',
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await modelWithLogger.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      });

      const reader = stream.getReader();
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('filesystem:failed (spawn failed)');
    });

    it('should stream text chunks from SDK response', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Hello' }],
            },
          };
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: ', world!' }],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'test-session-123',
            usage: {
              input_tokens: 10,
              output_tokens: 5,
            },
            total_cost_usd: 0.001,
            duration_ms: 1000,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      expect(chunks).toHaveLength(6);
      expect(chunks[0]).toMatchObject({
        type: 'stream-start',
        warnings: [],
      });
      expect(chunks[1]).toMatchObject({
        type: 'text-start',
      });
      expect(chunks[2]).toMatchObject({
        type: 'text-delta',
        delta: 'Hello',
      });
      expect(chunks[3]).toMatchObject({
        type: 'text-delta',
        delta: ', world!',
      });
      expect(chunks[4]).toMatchObject({
        type: 'text-end',
      });
      expect(chunks[5]).toMatchObject({
        type: 'finish',
        finishReason: { unified: 'stop' },
        usage: {
          inputTokens: { total: 10 },
          outputTokens: { total: 5 },
        },
      });
    });

    it('emits raw stream parts with SDK messages only when includeRawChunks is true', async () => {
      const assistantMessage = {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
      };
      const resultMessage = {
        type: 'result',
        subtype: 'success',
        session_id: 'raw-session',
        usage: {
          input_tokens: 3,
          output_tokens: 2,
        },
      };
      const makeResponse = (): Query =>
        ({
          async *[Symbol.asyncIterator]() {
            yield assistantMessage;
            yield resultMessage;
          },
        }) as unknown as Query;
      const readAll = async (
        stream: ReadableStream<LanguageModelV4StreamPart>
      ): Promise<LanguageModelV4StreamPart[]> => {
        const chunks: LanguageModelV4StreamPart[] = [];
        const reader = stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        return chunks;
      };

      vi.mocked(mockQuery).mockReturnValue(makeResponse());
      const withRaw = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
        includeRawChunks: true,
      });
      const rawChunks = await readAll(withRaw.stream);

      expect(rawChunks.filter((chunk) => chunk.type === 'raw')).toEqual([
        { type: 'raw', rawValue: assistantMessage },
        { type: 'raw', rawValue: resultMessage },
      ]);

      vi.mocked(mockQuery).mockReturnValue(makeResponse());
      const withoutRaw = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
      });
      const defaultChunks = await readAll(withoutRaw.stream);

      expect(defaultChunks.some((chunk) => chunk.type === 'raw')).toBe(false);
    });

    it('should emit error chunk when result message has is_error flag in streaming', async () => {
      // This simulates the actual CLI response when unauthenticated during streaming
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success', // CLI returns success subtype even on error
            is_error: true,
            result: 'Invalid API key · Please run /login',
            session_id: 'test-session',
            total_cost_usd: 0,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: ExtendedStreamPart[] = [];
      const reader = result.stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // Should emit stream-start and then error
      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toMatchObject({
        type: 'stream-start',
      });
      expect(chunks[1]).toMatchObject({
        type: 'error',
      });
      // The error should contain the auth message
      expect((chunks[1] as any).error.message).toContain('Invalid API key');
      // The error should be converted to an auth error (contains /login pattern)
      expect(isAuthenticationError((chunks[1] as any).error)).toBe(true);
    });

    it('caps the streaming stderr collector before emitting an error', async () => {
      const collectedStderr = `discarded-stream-prefix-${'y'.repeat(4100)}\nstream diagnostic`;
      vi.mocked(mockQuery).mockImplementation(({ options }: any) => {
        return {
          async *[Symbol.asyncIterator]() {
            yield* [];
            options?.stderr?.(collectedStderr);
            throw new Error('Claude Code process exited with code 1');
          },
        } as any;
      });

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });
      const chunks: ExtendedStreamPart[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const errorChunk = chunks.find((chunk) => chunk.type === 'error') as
        | { type: 'error'; error: unknown }
        | undefined;
      expect(errorChunk?.error).toBeInstanceOf(APICallError);
      const stderr = getErrorMetadata(errorChunk?.error)?.stderr;
      expect(Array.from(stderr ?? '')).toHaveLength(4000);
      expect(stderr?.endsWith('stream diagnostic')).toBe(true);
      expect(stderr).not.toContain('discarded-stream-prefix');
      expect((errorChunk?.error as Error).message).toContain('stream diagnostic');
    });

    const lengthReasons = ['max_tokens', 'model_context_window_exceeded'];
    it.each(lengthReasons)('maps %s to a length finish in the stream', async (reason) => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'text', text: 'Hello' }],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-stream-stop',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
            stop_reason: reason,
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      });

      const chunks: ExtendedStreamPart[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishEvent = chunks.find((c) => c.type === 'finish');
      expect(finishEvent).toBeDefined();
      expect((finishEvent as any).finishReason).toEqual({
        unified: 'length',
        raw: reason,
      });
    });

    describe('stream_event handling (includePartialMessages)', () => {
      // Helper to create stream_event messages with text_delta
      const createTextDeltaEvent = (text: string, index = 0) => ({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text },
        },
      });

      // Helper to create a result message
      const createResultMessage = (sessionId = 'test-session') => ({
        type: 'result',
        subtype: 'success',
        session_id: sessionId,
        usage: { input_tokens: 10, output_tokens: 5 },
        total_cost_usd: 0.001,
        duration_ms: 1000,
      });

      it('streams text via stream_event deltas', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield createTextDeltaEvent('Hello');
            yield createTextDeltaEvent(' world');
            yield createResultMessage();
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        expect(chunks).toHaveLength(6);
        expect(chunks[0]).toMatchObject({ type: 'stream-start' });
        expect(chunks[1]).toMatchObject({ type: 'text-start' });
        expect(chunks[2]).toMatchObject({ type: 'text-delta', delta: 'Hello' });
        expect(chunks[3]).toMatchObject({ type: 'text-delta', delta: ' world' });
        expect(chunks[4]).toMatchObject({ type: 'text-end' });
        expect(chunks[5]).toMatchObject({ type: 'finish', finishReason: { unified: 'stop' } });
      });

      it('deduplicates text when assistant messages follow stream_events', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // Stream events deliver text token-by-token
            yield createTextDeltaEvent('Hello');
            yield createTextDeltaEvent(' world');
            // Assistant message arrives with cumulative text (same content)
            yield {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'Hello world' }] },
            };
            yield createResultMessage();
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // Should NOT have duplicate text from assistant message
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas).toHaveLength(2);
        expect(textDeltas[0].delta).toBe('Hello');
        expect(textDeltas[1].delta).toBe(' world');
      });

      it('emits new text from assistant message that extends beyond streamed content', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // Stream event delivers partial text
            yield createTextDeltaEvent('Hello');
            // Assistant message has more text than was streamed
            yield {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'Hello world!' }] },
            };
            yield createResultMessage();
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // Should have 'Hello' from stream_event and ' world!' from assistant message
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas).toHaveLength(2);
        expect(textDeltas[0].delta).toBe('Hello');
        expect(textDeltas[1].delta).toBe(' world!');
      });

      it('accumulates text without streaming in JSON mode', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield createTextDeltaEvent('{"key":');
            yield createTextDeltaEvent('"value"}');
            yield createResultMessage();
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Return JSON' }] }],
          responseFormat: { type: 'json' },
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // In JSON mode, text should be accumulated and emitted at the end
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas).toHaveLength(1);
        expect(textDeltas[0].delta).toBe('{"key":"value"}');
      });

      it('falls back to assistant message streaming when no stream_events received', async () => {
        // This tests the original behavior when includePartialMessages doesn't produce stream_events
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'Hello' }] },
            };
            yield {
              type: 'assistant',
              message: { content: [{ type: 'text', text: ', world!' }] },
            };
            yield createResultMessage();
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas).toHaveLength(2);
        expect(textDeltas[0].delta).toBe('Hello');
        expect(textDeltas[1].delta).toBe(', world!');
      });

      it('ignores non-text_delta stream_events', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // content_block_start should be ignored
            yield {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            };
            // text_delta should be processed
            yield createTextDeltaEvent('Hi');
            // content_block_stop should be ignored
            yield {
              type: 'stream_event',
              event: { type: 'content_block_stop', index: 0 },
            };
            // message_delta should be ignored
            yield {
              type: 'stream_event',
              event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
            };
            yield createResultMessage();
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hi' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // Only one text-delta from the text_delta event
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas).toHaveLength(1);
        expect(textDeltas[0].delta).toBe('Hi');
      });

      it('preserves tool input when tool block stop follows assistant tool_use', async () => {
        const toolUseId = 'toolu_race';
        const toolName = 'RaceTool';
        const toolInput = { plan: 'do stuff', steps: ['a', 'b'] };

        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'tool_use', id: toolUseId, name: toolName },
              },
            };
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: toolUseId,
                    name: toolName,
                    input: toolInput,
                  },
                ],
              },
            };
            yield {
              type: 'stream_event',
              event: { type: 'content_block_stop', index: 0 },
            };
            yield createResultMessage('tool-race-session');
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run tool' }] }],
        });

        const events: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          events.push(value);
        }

        const toolInputDelta = events.find((event) => event.type === 'tool-input-delta') as any;
        const toolCall = events.find((event) => event.type === 'tool-call') as any;

        expect(toolInputDelta?.delta).toBe(JSON.stringify(toolInput));
        expect(toolCall?.input).toBe(JSON.stringify(toolInput));
        expect(toolCall?.providerMetadata?.['claude-code']?.rawInput).toBe(
          JSON.stringify(toolInput)
        );
      });

      it('does not emit duplicate text-end when user message arrives mid-block', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            };
            yield createTextDeltaEvent('Hello', 0);
            yield {
              type: 'user',
              message: {
                content: [],
              },
            };
            yield {
              type: 'stream_event',
              event: { type: 'content_block_stop', index: 0 },
            };
            yield createResultMessage('mid-block-user');
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hi' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        const textEnds = chunks.filter((c) => c.type === 'text-end');
        expect(textEnds).toHaveLength(1);
      });

      it('does not emit duplicate text-end when tool content_block_start arrives mid-text-block', async () => {
        const toolUseId = 'toolu_mid_text';
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // Start a text content block
            yield {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            };
            yield createTextDeltaEvent('Hello', 0);
            // Tool content block starts before text block stops
            yield {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 1,
                content_block: { type: 'tool_use', id: toolUseId, name: 'TestTool' },
              },
            };
            // Text block stops (should not emit a second text-end)
            yield {
              type: 'stream_event',
              event: { type: 'content_block_stop', index: 0 },
            };
            yield {
              type: 'stream_event',
              event: { type: 'content_block_stop', index: 1 },
            };
            yield {
              type: 'assistant',
              message: {
                content: [{ type: 'tool_use', id: toolUseId, name: 'TestTool', input: {} }],
              },
            };
            yield createResultMessage('tool-mid-text');
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hi' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        const textEnds = chunks.filter((c) => c.type === 'text-end');
        expect(textEnds).toHaveLength(1);
      });

      it('does not emit duplicate text-end when assistant message with tools arrives mid-text-block', async () => {
        const toolUseId = 'toolu_asst_mid';
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // Start a text content block
            yield {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            };
            yield createTextDeltaEvent('Hello', 0);
            // Assistant message with tool arrives before text block stops
            yield {
              type: 'assistant',
              message: {
                content: [
                  { type: 'text', text: 'Hello' },
                  { type: 'tool_use', id: toolUseId, name: 'TestTool', input: {} },
                ],
              },
            };
            // Text block stops (should not emit a second text-end)
            yield {
              type: 'stream_event',
              event: { type: 'content_block_stop', index: 0 },
            };
            yield createResultMessage('asst-mid-text');
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hi' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        const textEnds = chunks.filter((c) => c.type === 'text-end');
        expect(textEnds).toHaveLength(1);
      });

      it('does not emit duplicate text-end when reasoning content_block_start arrives mid-text-block', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // Start a text content block
            yield {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            };
            yield createTextDeltaEvent('Hello', 0);
            // Reasoning block starts before text block stops
            yield {
              type: 'stream_event',
              event: {
                type: 'content_block_start',
                index: 1,
                content_block: { type: 'thinking', thinking: '' },
              },
            };
            // Text block stops (should not emit a second text-end)
            yield {
              type: 'stream_event',
              event: { type: 'content_block_stop', index: 0 },
            };
            yield {
              type: 'stream_event',
              event: { type: 'content_block_stop', index: 1 },
            };
            yield createResultMessage('reasoning-mid-text');
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hi' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        const textEnds = chunks.filter((c) => c.type === 'text-end');
        expect(textEnds).toHaveLength(1);
      });

      it('recovers from truncation when streaming via stream_events', async () => {
        // Generate enough text to exceed MIN_TRUNCATION_LENGTH (512 chars)
        const longText = 'A'.repeat(600);
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // Stream text via stream_events
            yield createTextDeltaEvent(longText);
            // Simulate truncation error before assistant message arrives
            throw new SyntaxError('Unexpected end of JSON input');
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate text' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // Should have recovered with truncated text
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas.length).toBeGreaterThan(0);
        expect(textDeltas[0].delta).toBe(longText);

        // Should have finish event with truncated metadata
        const finishEvent = chunks.find((c) => c.type === 'finish');
        expect(finishEvent).toBeDefined();
        expect(finishEvent.finishReason.unified).toBe('length'); // Truncation uses 'length' finish reason
        expect(finishEvent.providerMetadata?.['claude-code']?.truncated).toBe(true);
      });

      // Helper to create stream_event messages with input_json_delta (structured output)
      const createJsonDeltaEvent = (partialJson: string, index = 0) => ({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: partialJson },
        },
      });

      const createIndexlessJsonDeltaEvent = (partialJson: string) => ({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json: partialJson },
        },
      });

      const createToolUseStartEvent = (id: string, name: string, index = 0) => ({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id, name },
        },
      });

      const createServerToolUseStartEvent = (id: string, name: string, index = 0) => ({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index,
          content_block: { type: 'server_tool_use', id, name },
        },
      });

      const createContentBlockStopEvent = (index = 0) => ({
        type: 'stream_event',
        event: { type: 'content_block_stop', index },
      });

      describe('structured output attempts (#175)', () => {
        const jsonSchemaFormat = {
          type: 'json' as const,
          schema: {
            type: 'object' as const,
            properties: { answer: { type: 'number' as const } },
            required: ['answer'],
          },
        };

        const collectChunks = async (stream: ReadableStream<any>) => {
          const chunks: any[] = [];
          const reader = stream.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
          }
          return chunks;
        };

        const textOf = (chunks: any[]) =>
          chunks
            .filter((chunk) => chunk.type === 'text-delta')
            .map((chunk) => chunk.delta)
            .join('');

        function* structuredOutputAttempt(
          id: string,
          input: Record<string, unknown>,
          verdict: { content: string; isError: boolean },
          parentToolUseId: string | null = null
        ) {
          const scope = { parent_tool_use_id: parentToolUseId };
          yield { ...createToolUseStartEvent(id, 'StructuredOutput'), ...scope };
          yield { ...createJsonDeltaEvent(JSON.stringify(input)), ...scope };
          yield { ...createContentBlockStopEvent(), ...scope };
          yield {
            type: 'assistant',
            ...scope,
            message: {
              content: [{ type: 'tool_use', id, name: 'StructuredOutput', input }],
            },
          };
          yield {
            type: 'user',
            ...scope,
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: id,
                  content: verdict.content,
                  is_error: verdict.isError,
                },
              ],
            },
          };
        }

        const rejected = {
          content: 'Output does not match required schema: answer must be a number',
          isError: true,
        };
        const accepted = { content: 'Structured output provided successfully', isError: false };

        it('emits only the CLI-validated object when a StructuredOutput attempt is rejected', async () => {
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield* structuredOutputAttempt('toolu_so_1', { answer: 'forty-two' }, rejected);
              yield* structuredOutputAttempt('toolu_so_2', { answer: 42 }, accepted);
              yield {
                type: 'result',
                subtype: 'success',
                session_id: 'so-retry-session',
                structured_output: { answer: 42 },
                usage: { input_tokens: 10, output_tokens: 8 },
              };
            },
          } as any);

          const result = await model.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
            responseFormat: jsonSchemaFormat,
          });
          const chunks = await collectChunks(result.stream);

          expect(textOf(chunks)).toBe('{"answer":42}');
          expect(chunks.filter((chunk) => chunk.type === 'text-delta')).toHaveLength(1);
          // The internal tool's verdicts are suppressed, not synthesized as unknown tools.
          expect(chunks.some((chunk) => chunk.type.startsWith('tool-'))).toBe(false);
          expect(chunks.at(-1)).toMatchObject({
            type: 'finish',
            finishReason: { unified: 'stop' },
          });
        });

        it('emits a single object when the model submits two schema-valid attempts', async () => {
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield* structuredOutputAttempt('toolu_so_1', { answer: 1 }, accepted);
              yield* structuredOutputAttempt('toolu_so_2', { answer: 2 }, accepted);
              yield {
                type: 'result',
                subtype: 'success',
                session_id: 'so-double-session',
                structured_output: { answer: 2 },
                usage: { input_tokens: 10, output_tokens: 8 },
              };
            },
          } as any);

          const result = await model.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
            responseFormat: jsonSchemaFormat,
          });

          expect(textOf(await collectChunks(result.stream))).toBe('{"answer":2}');
        });

        it('holds structured output back until the result arrives', async () => {
          let reachedResultGate = false;
          let releaseResult!: () => void;
          const resultGate = new Promise<void>((resolve) => {
            releaseResult = resolve;
          });
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield createToolUseStartEvent('toolu_so_1', 'StructuredOutput');
              yield createJsonDeltaEvent('{"answer":');
              yield createJsonDeltaEvent('42}');
              yield createContentBlockStopEvent();
              reachedResultGate = true;
              await resultGate;
              yield {
                type: 'result',
                subtype: 'success',
                session_id: 'so-buffer-session',
                structured_output: { answer: 42 },
                usage: { input_tokens: 10, output_tokens: 8 },
              };
            },
          } as any);

          const result = await model.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
            responseFormat: jsonSchemaFormat,
          });
          const chunks: any[] = [];
          const collected = (async () => {
            const reader = result.stream.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value);
            }
          })();

          await vi.waitFor(() => expect(reachedResultGate).toBe(true));
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(chunks.some((chunk) => chunk.type === 'text-delta')).toBe(false);

          releaseResult();
          await collected;
          const types = chunks.map((chunk) => chunk.type);
          expect(types.slice(-4)).toEqual(['text-start', 'text-delta', 'text-end', 'finish']);
          expect(textOf(chunks)).toBe('{"answer":42}');
        });

        it.each([false, true])(
          'never lets subagent StructuredOutput frames reach the answer (streamStructuredOutput: %s)',
          async (streamStructuredOutput) => {
            const scopedModel = new ClaudeCodeLanguageModel({
              id: 'sonnet',
              settings: { streamStructuredOutput },
            });
            vi.mocked(mockQuery).mockReturnValue({
              async *[Symbol.asyncIterator]() {
                yield* structuredOutputAttempt(
                  'toolu_child_so',
                  { child: true },
                  accepted,
                  'toolu_task_parent'
                );
                // Untracked subagent delta with no content_block_start.
                yield {
                  ...createJsonDeltaEvent('{"stray":1}', 3),
                  parent_tool_use_id: 'toolu_task_parent',
                };
                yield* structuredOutputAttempt('toolu_root_so', { answer: 7 }, accepted);
                yield {
                  type: 'result',
                  subtype: 'success',
                  session_id: 'so-subagent-session',
                  structured_output: { answer: 7 },
                  usage: { input_tokens: 10, output_tokens: 8 },
                };
              },
            } as any);

            const result = await scopedModel.doStream({
              prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
              responseFormat: jsonSchemaFormat,
            });

            expect(textOf(await collectChunks(result.stream))).toBe('{"answer":7}');
          }
        );

        it('recovers from the latest non-rejected attempt when structured_output is missing', async () => {
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield* structuredOutputAttempt('toolu_so_1', { answer: 'forty-two' }, rejected);
              yield* structuredOutputAttempt('toolu_so_2', { answer: 42 }, accepted);
              yield {
                type: 'result',
                subtype: 'success',
                session_id: 'so-recover-session',
                usage: { input_tokens: 10, output_tokens: 8 },
              };
            },
          } as any);

          const result = await model.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
            responseFormat: jsonSchemaFormat,
          });

          expect(textOf(await collectChunks(result.stream))).toBe('{"answer":42}');
        });

        it('never recovers a rejected attempt when structured_output is missing', async () => {
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield* structuredOutputAttempt('toolu_so_1', { answer: 'forty-two' }, rejected);
              yield {
                type: 'result',
                subtype: 'success',
                session_id: 'so-rejected-only-session',
                usage: { input_tokens: 10, output_tokens: 8 },
              };
            },
          } as any);

          const result = await model.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
            responseFormat: jsonSchemaFormat,
          });
          const chunks = await collectChunks(result.stream);

          expect(textOf(chunks)).toBe('');
          expect(chunks.find((chunk) => chunk.type === 'error')?.error.message).toMatch(
            /returned no structured_output/
          );
        });

        it.each(['supersedes', 'model_refusal_fallback'] as const)(
          'never recovers an attempt from a message retracted via %s',
          async (signal) => {
            vi.mocked(mockQuery).mockReturnValue({
              async *[Symbol.asyncIterator]() {
                yield {
                  type: 'assistant',
                  uuid: 'uuid-old',
                  message: {
                    content: [
                      {
                        type: 'tool_use',
                        id: 'toolu_so_old',
                        name: 'StructuredOutput',
                        input: { answer: 1 },
                      },
                    ],
                  },
                };
                yield {
                  type: 'assistant',
                  uuid: 'uuid-new',
                  ...(signal === 'supersedes' && { supersedes: ['uuid-old'] }),
                  message: { content: [{ type: 'text', text: '{"answer":2}' }] },
                };
                if (signal === 'model_refusal_fallback') {
                  yield {
                    type: 'system',
                    subtype: 'model_refusal_fallback',
                    trigger: 'refusal',
                    direction: 'retry',
                    original_model: 'claude-opus-4-6',
                    fallback_model: 'claude-sonnet-4-5',
                    request_id: 'req-so-notice',
                    retracted_message_uuids: ['uuid-old'],
                    content: 'Retried on fallback model',
                    session_id: 'so-retracted-session',
                  };
                }
                yield {
                  type: 'result',
                  subtype: 'success',
                  session_id: 'so-retracted-session',
                  usage: { input_tokens: 10, output_tokens: 8 },
                };
              },
            } as any);

            const result = await model.doStream({
              prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
              responseFormat: jsonSchemaFormat,
            });

            expect(textOf(await collectChunks(result.stream))).toBe('{"answer":2}');
          }
        );

        it('applies a rejection to untracked fragments once their call is identified', async () => {
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              // Fragments with no content_block_start, so no call id yet.
              yield createJsonDeltaEvent('{"answer":"bad"}');
              yield {
                type: 'assistant',
                message: {
                  content: [
                    {
                      type: 'tool_use',
                      id: 'toolu_so_1',
                      name: 'StructuredOutput',
                      input: { answer: 'bad' },
                    },
                  ],
                },
              };
              yield {
                type: 'user',
                message: {
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: 'toolu_so_1',
                      content: rejected.content,
                      is_error: true,
                    },
                  ],
                },
              };
              yield {
                type: 'result',
                subtype: 'success',
                session_id: 'so-untracked-rejected-session',
                usage: { input_tokens: 10, output_tokens: 8 },
              };
            },
          } as any);

          const result = await model.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
            responseFormat: jsonSchemaFormat,
          });
          const chunks = await collectChunks(result.stream);

          expect(textOf(chunks)).toBe('');
          expect(chunks.find((chunk) => chunk.type === 'error')?.error.message).toMatch(
            /returned no structured_output/
          );
        });

        const unrelatedToolResult = (scope: 'subagent' | 'root') => ({
          type: 'user',
          parent_tool_use_id: scope === 'subagent' ? 'toolu_task_parent' : null,
          message: {
            content: [{ type: 'tool_result', tool_use_id: `toolu_${scope}_read`, content: 'ok' }],
          },
        });

        it.each(['subagent', 'root'] as const)(
          'applies a rejection to untracked fragments across an interleaved %s tool result',
          async (scope) => {
            vi.mocked(mockQuery).mockReturnValue({
              async *[Symbol.asyncIterator]() {
                yield createJsonDeltaEvent('{"answer":"bad"}');
                yield unrelatedToolResult(scope);
                yield {
                  type: 'assistant',
                  message: {
                    content: [
                      {
                        type: 'tool_use',
                        id: 'toolu_so_1',
                        name: 'StructuredOutput',
                        input: { answer: 'bad' },
                      },
                    ],
                  },
                };
                yield {
                  type: 'user',
                  message: {
                    content: [
                      {
                        type: 'tool_result',
                        tool_use_id: 'toolu_so_1',
                        content: rejected.content,
                        is_error: true,
                      },
                    ],
                  },
                };
                yield {
                  type: 'result',
                  subtype: 'success',
                  session_id: 'so-interleaved-rejected-session',
                  usage: { input_tokens: 10, output_tokens: 8 },
                };
              },
            } as any);

            const result = await model.doStream({
              prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
              responseFormat: jsonSchemaFormat,
            });
            const chunks = await collectChunks(result.stream);

            expect(textOf(chunks)).toBe('');
            expect(chunks.find((chunk) => chunk.type === 'error')?.error.message).toMatch(
              /returned no structured_output/
            );
          }
        );

        it.each(['subagent', 'root'] as const)(
          'retracts untracked fragments across an interleaved %s tool result',
          async (scope) => {
            vi.mocked(mockQuery).mockReturnValue({
              async *[Symbol.asyncIterator]() {
                yield createJsonDeltaEvent('{"answer":1}');
                yield unrelatedToolResult(scope);
                yield {
                  type: 'assistant',
                  uuid: 'uuid-old',
                  message: {
                    content: [
                      {
                        type: 'tool_use',
                        id: 'toolu_so_old',
                        name: 'StructuredOutput',
                        input: { answer: 1 },
                      },
                    ],
                  },
                };
                yield {
                  type: 'assistant',
                  uuid: 'uuid-new',
                  supersedes: ['uuid-old'],
                  message: { content: [{ type: 'text', text: '{"answer":2}' }] },
                };
                yield {
                  type: 'result',
                  subtype: 'success',
                  session_id: 'so-interleaved-retracted-session',
                  usage: { input_tokens: 10, output_tokens: 8 },
                };
              },
            } as any);

            const result = await model.doStream({
              prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
              responseFormat: jsonSchemaFormat,
            });

            expect(textOf(await collectChunks(result.stream))).toBe('{"answer":2}');
          }
        );

        it.each([
          ['a text-only', [{ type: 'text', text: 'Let me answer that.' }]],
          ['an empty-content', []],
        ] as const)(
          'never recovers a rejected attempt whose fragments preceded %s root assistant message',
          async (_label, interveningContent) => {
            vi.mocked(mockQuery).mockReturnValue({
              async *[Symbol.asyncIterator]() {
                yield createJsonDeltaEvent('{"answer":"bad"}');
                yield { type: 'assistant', message: { content: interveningContent } };
                yield {
                  type: 'assistant',
                  message: {
                    content: [
                      {
                        type: 'tool_use',
                        id: 'toolu_so_1',
                        name: 'StructuredOutput',
                        input: { answer: 'bad' },
                      },
                    ],
                  },
                };
                yield {
                  type: 'user',
                  message: {
                    content: [
                      {
                        type: 'tool_result',
                        tool_use_id: 'toolu_so_1',
                        content: rejected.content,
                        is_error: true,
                      },
                    ],
                  },
                };
                yield {
                  type: 'result',
                  subtype: 'success',
                  session_id: 'so-orphan-session',
                  usage: { input_tokens: 10, output_tokens: 8 },
                };
              },
            } as any);

            const result = await model.doStream({
              prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
              responseFormat: jsonSchemaFormat,
            });
            const chunks = await collectChunks(result.stream);

            expect(textOf(chunks)).toBe('');
            expect(chunks.find((chunk) => chunk.type === 'error')?.error.message).toMatch(
              /returned no structured_output/
            );
          }
        );

        it('keeps a new attempt when an earlier untracked fragment is retracted', async () => {
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield { ...createJsonDeltaEvent('{"answer":1}'), uuid: 'old-delta' };
              yield {
                type: 'user',
                message: { content: [{ type: 'text', text: 'Try again' }] },
              };
              yield* structuredOutputAttempt('toolu_so_new', { answer: 9 }, accepted);
              yield {
                type: 'system',
                subtype: 'model_refusal_fallback',
                trigger: 'refusal',
                direction: 'retry',
                original_model: 'claude-opus-4-6',
                fallback_model: 'claude-sonnet-4-5',
                request_id: 'req-so-old-delta',
                retracted_message_uuids: ['old-delta'],
                content: 'Retried on fallback model',
                session_id: 'so-old-delta-session',
              };
              yield {
                type: 'result',
                subtype: 'success',
                session_id: 'so-old-delta-session',
                usage: { input_tokens: 10, output_tokens: 8 },
              };
            },
          } as any);

          const result = await model.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
            responseFormat: jsonSchemaFormat,
          });

          expect(textOf(await collectChunks(result.stream))).toBe('{"answer":9}');
        });

        it('does not flush a partial attempt when the stream is truncated', async () => {
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield createToolUseStartEvent('toolu_so_1', 'StructuredOutput');
              yield createJsonDeltaEvent('{"answer":');
              throw new SyntaxError('Unexpected end of JSON input');
            },
          } as any);

          const result = await model.doStream({
            prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
            responseFormat: jsonSchemaFormat,
          });

          expect(textOf(await collectChunks(result.stream))).toBe('');
        });
      });

      it('streams JSON via input_json_delta events in JSON mode with streamStructuredOutput', async () => {
        const streamingModel = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: { streamStructuredOutput: true },
        });
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield createJsonDeltaEvent('{"name":');
            yield createJsonDeltaEvent('"Alice"');
            yield createJsonDeltaEvent(',"age":');
            yield createJsonDeltaEvent('30}');
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'json-stream-session',
              structured_output: { name: 'Alice', age: 30 },
              usage: { input_tokens: 10, output_tokens: 5 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await streamingModel.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // Should have streamed JSON deltas (not accumulated into one chunk)
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas.length).toBe(4);
        expect(textDeltas[0].delta).toBe('{"name":');
        expect(textDeltas[1].delta).toBe('"Alice"');
        expect(textDeltas[2].delta).toBe(',"age":');
        expect(textDeltas[3].delta).toBe('30}');
      });

      it('streams index-less JSON via input_json_delta events in JSON mode', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield createIndexlessJsonDeltaEvent('{"status":');
            yield createIndexlessJsonDeltaEvent('"ok"}');
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'indexless-json-stream-session',
              structured_output: { status: 'ok' },
              usage: { input_tokens: 8, output_tokens: 3 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        expect(
          chunks
            .filter((chunk) => chunk.type === 'text-delta')
            .map((chunk) => chunk.delta)
            .join('')
        ).toBe('{"status":"ok"}');
      });

      it('suppresses the internal StructuredOutput tool lifecycle while streaming JSON', async () => {
        const toolUseId = 'toolu_stream_structured_output';
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield createToolUseStartEvent(toolUseId, 'StructuredOutput');
            yield createJsonDeltaEvent('{"name":');
            yield createJsonDeltaEvent('"Alice"}');
            yield createContentBlockStopEvent();
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: toolUseId,
                    name: 'StructuredOutput',
                    input: { name: 'Alice' },
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'stream-structured-output-session',
              structured_output: { name: 'Alice' },
              stop_reason: 'tool_use',
              usage: { input_tokens: 8, output_tokens: 4 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        expect(
          chunks
            .filter((chunk) => chunk.type === 'text-delta')
            .map((chunk) => chunk.delta)
            .join('')
        ).toBe('{"name":"Alice"}');
        expect(
          chunks.filter((chunk) =>
            ['tool-input-start', 'tool-input-delta', 'tool-input-end', 'tool-call'].includes(
              chunk.type
            )
          )
        ).toEqual([]);
        expect(chunks.find((chunk) => chunk.type === 'finish')).toMatchObject({
          finishReason: { unified: 'stop', raw: 'tool_use' },
        });
      });

      it('keeps ordinary tool JSON input out of JSON-mode structured-output text', async () => {
        const readToolUseId = 'toolu_read_1';
        const structuredToolUseId = 'toolu_structured_output_1';
        const readInput = '{"file_path":"/tmp/a.txt"}';
        const structuredJson = '{"answer":42}';
        const lifecycleTypes = [
          'tool-input-start',
          'tool-input-delta',
          'tool-input-end',
          'tool-call',
        ];
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield createToolUseStartEvent(readToolUseId, 'Read', 0);
            yield createJsonDeltaEvent('{"file_path":', 0);
            yield createJsonDeltaEvent('"/tmp/a.txt"}', 0);
            yield createContentBlockStopEvent(0);
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: readToolUseId,
                    name: 'Read',
                    input: { file_path: '/tmp/a.txt' },
                  },
                ],
              },
            };
            yield createToolUseStartEvent(structuredToolUseId, 'StructuredOutput', 1);
            yield createJsonDeltaEvent('{"answer":', 1);
            yield createJsonDeltaEvent('42}', 1);
            yield createContentBlockStopEvent(1);
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: structuredToolUseId,
                    name: 'StructuredOutput',
                    input: { answer: 42 },
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'json-mode-ordinary-tool-session',
              structured_output: { answer: 42 },
              stop_reason: 'tool_use',
              usage: { input_tokens: 14, output_tokens: 6 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Read then answer JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        expect(
          chunks
            .filter((chunk) => chunk.type === 'text-delta')
            .map((chunk) => chunk.delta)
            .join('')
        ).toBe(structuredJson);

        const readLifecycleParts = chunks.filter(
          (chunk) =>
            lifecycleTypes.includes(chunk.type) &&
            (chunk.id === readToolUseId || chunk.toolCallId === readToolUseId)
        );
        expect(readLifecycleParts.map((chunk) => chunk.type)).toEqual([
          'tool-input-start',
          'tool-input-delta',
          'tool-input-delta',
          'tool-input-end',
          'tool-call',
        ]);
        expect(readLifecycleParts[0]).toMatchObject({
          type: 'tool-input-start',
          id: readToolUseId,
          toolName: 'Read',
        });
        expect(
          readLifecycleParts
            .filter((chunk) => chunk.type === 'tool-input-delta')
            .map((chunk) => chunk.delta)
            .join('')
        ).toBe(readInput);
        expect(readLifecycleParts[3]).toMatchObject({
          type: 'tool-input-end',
          id: readToolUseId,
        });
        expect(readLifecycleParts[4]).toMatchObject({
          type: 'tool-call',
          toolCallId: readToolUseId,
          toolName: 'Read',
          input: readInput,
          providerExecuted: true,
        });

        expect(
          chunks.filter(
            (chunk) =>
              lifecycleTypes.includes(chunk.type) &&
              (chunk.id === structuredToolUseId ||
                chunk.toolCallId === structuredToolUseId ||
                chunk.toolName === 'StructuredOutput')
          )
        ).toEqual([]);

        const readToolCallIndex = chunks.findIndex(
          (chunk) => chunk.type === 'tool-call' && chunk.toolCallId === readToolUseId
        );
        expect(readToolCallIndex).toBeGreaterThanOrEqual(0);
        expect(
          chunks.some(
            (chunk, index) =>
              index > readToolCallIndex &&
              chunk.type === 'tool-input-delta' &&
              chunk.id === readToolUseId
          )
        ).toBe(false);
        expect(chunks.find((chunk) => chunk.type === 'finish')).toMatchObject({
          finishReason: { unified: 'stop', raw: 'tool_use' },
        });
      });

      it('keeps server tool JSON input out of JSON-mode structured-output text', async () => {
        const serverToolUseId = 'srv_1';
        const structuredToolUseId = 'toolu_structured_output_server_tool_1';
        const structuredJson = '{"answer":42}';
        const lifecycleTypes = [
          'tool-input-start',
          'tool-input-delta',
          'tool-input-end',
          'tool-call',
        ];
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield createServerToolUseStartEvent(serverToolUseId, 'web_search', 0);
            yield createJsonDeltaEvent('{"query":"x"}', 0);
            yield createContentBlockStopEvent(0);
            yield createToolUseStartEvent(structuredToolUseId, 'StructuredOutput', 1);
            yield createJsonDeltaEvent('{"answer":', 1);
            yield createJsonDeltaEvent('42}', 1);
            yield createContentBlockStopEvent(1);
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: structuredToolUseId,
                    name: 'StructuredOutput',
                    input: { answer: 42 },
                  },
                ],
              },
            };
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'json-mode-server-tool-session',
              structured_output: { answer: 42 },
              stop_reason: 'tool_use',
              usage: { input_tokens: 14, output_tokens: 6 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Search then answer JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        expect(
          chunks
            .filter((chunk) => chunk.type === 'text-delta')
            .map((chunk) => chunk.delta)
            .join('')
        ).toBe(structuredJson);
        expect(chunks.filter((chunk) => lifecycleTypes.includes(chunk.type))).toEqual([]);
        expect(chunks.find((chunk) => chunk.type === 'finish')).toMatchObject({
          finishReason: { unified: 'stop', raw: 'tool_use' },
          providerMetadata: {
            'claude-code': {
              sessionId: 'json-mode-server-tool-session',
            },
          },
        });
      });

      it('still emits a StructuredOutput-named tool lifecycle outside JSON mode', async () => {
        const toolUseId = 'toolu_non_json_structured_output';
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield createToolUseStartEvent(toolUseId, 'StructuredOutput');
            yield createJsonDeltaEvent('{"value":');
            yield createJsonDeltaEvent('42}');
            yield createContentBlockStopEvent();
            yield createResultMessage('non-json-structured-output-tool');
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Use a tool' }] }],
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        const lifecycleParts = chunks.filter((chunk) =>
          ['tool-input-start', 'tool-input-delta', 'tool-input-end', 'tool-call'].includes(
            chunk.type
          )
        );
        expect(lifecycleParts.map((part) => part.type)).toEqual([
          'tool-input-start',
          'tool-input-delta',
          'tool-input-delta',
          'tool-input-end',
          'tool-call',
        ]);
        expect(lifecycleParts[0]).toMatchObject({
          type: 'tool-input-start',
          id: toolUseId,
          toolName: 'StructuredOutput',
        });
        expect(lifecycleParts[1]).toMatchObject({
          type: 'tool-input-delta',
          id: toolUseId,
          delta: '{"value":',
        });
        expect(lifecycleParts[2]).toMatchObject({
          type: 'tool-input-delta',
          id: toolUseId,
          delta: '42}',
        });
        expect(lifecycleParts[3]).toMatchObject({
          type: 'tool-input-end',
          id: toolUseId,
        });
        expect(lifecycleParts[4]).toMatchObject({
          type: 'tool-call',
          toolCallId: toolUseId,
          toolName: 'StructuredOutput',
          input: '{"value":42}',
          providerExecuted: true,
        });
      });

      it('ignores input_json_delta events in non-JSON mode', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // Text delta should be emitted
            yield createTextDeltaEvent('Hello');
            // JSON delta should be ignored in non-JSON mode (it is tool input)
            yield createJsonDeltaEvent('{"key":"value"}');
            yield createResultMessage();
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }],
          // No responseFormat - plain text mode
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // Should only have 'Hello' text delta, not the JSON delta
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas).toHaveLength(1);
        expect(textDeltas[0].delta).toBe('Hello');
      });

      it('skips empty input_json_delta events with streamStructuredOutput', async () => {
        const streamingModel = new ClaudeCodeLanguageModel({
          id: 'sonnet',
          settings: { streamStructuredOutput: true },
        });
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            yield createJsonDeltaEvent(''); // Empty delta (common at start)
            yield createJsonDeltaEvent('{"key":');
            yield createJsonDeltaEvent(''); // Another empty
            yield createJsonDeltaEvent('"value"}');
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'json-empty-session',
              structured_output: { key: 'value' },
              usage: { input_tokens: 10, output_tokens: 5 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await streamingModel.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // Should only have non-empty JSON deltas
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas).toHaveLength(2);
        expect(textDeltas[0].delta).toBe('{"key":');
        expect(textDeltas[1].delta).toBe('"value"}');
      });

      it('does not double-emit JSON when structured_output arrives after streaming', async () => {
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // JSON deltas stream the content
            yield createJsonDeltaEvent('{"name":"Bob"}');
            // Result arrives with structured_output (same content)
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'no-double-session',
              structured_output: { name: 'Bob' },
              usage: { input_tokens: 10, output_tokens: 5 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // Should NOT have duplicate JSON - only the streamed delta
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        expect(textDeltas).toHaveLength(1);
        expect(textDeltas[0].delta).toBe('{"name":"Bob"}');

        // Should have proper text lifecycle (start, delta, end)
        const textStarts = chunks.filter((c) => c.type === 'text-start');
        const textEnds = chunks.filter((c) => c.type === 'text-end');
        expect(textStarts).toHaveLength(1);
        expect(textEnds).toHaveLength(1);
      });

      it('does not double-emit JSON when tool calls follow JSON streaming', async () => {
        const toolUseId = 'toolu_json_1';
        const toolName = 'noop';
        const toolInput = { ok: true };
        const mockResponse = {
          async *[Symbol.asyncIterator]() {
            // JSON deltas stream the content
            yield createJsonDeltaEvent('{"name":"Bob"}');
            // Assistant emits a tool call after JSON streaming
            yield {
              type: 'assistant',
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: toolUseId,
                    name: toolName,
                    input: toolInput,
                  },
                ],
              },
            };
            // Result arrives with structured_output (same content)
            yield {
              type: 'result',
              subtype: 'success',
              session_id: 'json-tool-session',
              structured_output: { name: 'Bob' },
              usage: { input_tokens: 10, output_tokens: 5 },
            };
          },
        };

        vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

        const result = await model.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
          responseFormat: { type: 'json', schema: { type: 'object' } },
        });

        const chunks: any[] = [];
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }

        // Should NOT have duplicate JSON - only the streamed delta
        const textStarts = chunks.filter((c) => c.type === 'text-start');
        const textDeltas = chunks.filter((c) => c.type === 'text-delta');
        const textEnds = chunks.filter((c) => c.type === 'text-end');
        expect(textStarts).toHaveLength(1);
        expect(textDeltas).toHaveLength(1);
        expect(textDeltas[0].delta).toBe('{"name":"Bob"}');
        expect(textEnds).toHaveLength(1);
      });
    });

    it('auto-enables streaming input for image prompts in doStream when streamingInput is auto', async () => {
      const modelWithAutoImages = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { streamingInput: 'auto' },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'stream-auto-image-session',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };

      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await modelWithAutoImages.doStream({
        prompt: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look at this image.' },
              {
                type: 'file',
                mediaType: 'image/png',
                data: { type: 'url', url: 'data:image/png;base64,aGVsbG8=' },
              },
            ],
          },
        ],
      } as unknown as LanguageModelV4CallOptions);

      const chunks: LanguageModelV4StreamPart[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      const prompt = call?.prompt;
      expect(
        prompt !== undefined && typeof prompt === 'object' && Symbol.asyncIterator in prompt
      ).toBe(true);
      expect(chunks[0]).toEqual(
        expect.objectContaining({
          type: 'stream-start',
          warnings: expect.not.arrayContaining([
            expect.objectContaining({
              message: expect.stringContaining(IMAGE_STREAMING_WARNING_MESSAGE_FRAGMENT),
            }),
          ]),
        })
      );
    });

    it('emits streaming prerequisite warning when images are provided without streaming input', async () => {
      const modelWithStreamingOff = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { streamingInput: 'off' },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'warn-session',
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };

      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await modelWithStreamingOff.doStream({
        prompt: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look at this image.' },
              {
                type: 'file',
                mediaType: 'image/png',
                data: { type: 'url', url: 'data:image/png;base64,aGVsbG8=' },
              },
            ],
          },
        ],
      } as unknown as LanguageModelV4CallOptions);

      const reader = result.stream.getReader();
      const start = await reader.read();
      expect(start.done).toBe(false);
      expect(start.value).toMatchObject({
        type: 'stream-start',
        warnings: expect.arrayContaining([
          expect.objectContaining({
            type: 'other',
            message: expect.stringContaining(IMAGE_STREAMING_WARNING_MESSAGE_FRAGMENT),
          }),
        ]),
      });

      await reader.cancel();

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0];
      expect(typeof call.prompt).toBe('string');
    });

    it('should emit JSON from structured_output in object-json mode and return finish metadata', async () => {
      // SDK 0.1.45+ returns structured_output directly in the result message
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'json-session-1',
            structured_output: { a: 1, b: 2 },
            usage: {
              input_tokens: 6,
              output_tokens: 3,
            },
            total_cost_usd: 0.001,
            duration_ms: 1000,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Return JSON' }] }],
        temperature: 0.5, // This will trigger a warning
        responseFormat: { type: 'json', schema: { type: 'object' } }, // Add responseFormat with schema
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      expect(chunks).toHaveLength(5);
      expect(chunks[0]).toMatchObject({
        type: 'stream-start',
        warnings: expect.arrayContaining([
          expect.objectContaining({
            type: 'unsupported',
            feature: 'temperature',
          }),
        ]),
      });
      expect(chunks[1]).toMatchObject({
        type: 'text-start',
      });
      expect(chunks[2]).toMatchObject({
        type: 'text-delta',
        delta: '{"a":1,"b":2}',
      });
      expect(chunks[3]).toMatchObject({
        type: 'text-end',
      });
      expect(chunks[4]).toMatchObject({
        type: 'finish',
        finishReason: { unified: 'stop' },
        usage: {
          inputTokens: { total: 6 },
          outputTokens: { total: 3 },
        },
        providerMetadata: {
          'claude-code': {
            sessionId: 'json-session-1',
            costUsd: 0.001,
            durationMs: 1000,
          },
        },
      });

      // Warnings are now included in the stream-start event
      expect(chunks[0].warnings).toHaveLength(1);
      expect(chunks[0].warnings?.[0]).toMatchObject({
        type: 'unsupported',
        feature: 'temperature',
      });

      // Verify outputFormat was passed to SDK
      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as {
        options: { outputFormat?: { type: string; schema: unknown } };
      };
      expect(call.options?.outputFormat).toEqual({
        type: 'json_schema',
        schema: { type: 'object' },
      });
    });

    it('should emit structured_output JSON as stop when the internal StructuredOutput tool stops the CLI', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'json-structured-tool-session',
            structured_output: { answer: 42 },
            usage: {
              input_tokens: 12,
              output_tokens: 4,
            },
            stop_reason: 'tool_use',
          };
        },
      };

      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Return JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      });

      const chunks: LanguageModelV4StreamPart[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const streamedText = chunks
        .filter((chunk) => chunk.type === 'text-delta')
        .map((chunk) => chunk.delta)
        .join('');
      expect(streamedText).toBe('{"answer":42}');
      expect(chunks.find((chunk) => chunk.type === 'finish')).toMatchObject({
        finishReason: { unified: 'stop', raw: 'tool_use' },
      });
    });

    it('should handle structured output error from SDK', async () => {
      // SDK 0.1.45+ returns error_max_structured_output_retries when it can't produce valid output
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'error_max_structured_output_retries',
            session_id: 'json-error-session',
            usage: {
              input_tokens: 8,
              output_tokens: 5,
            },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Return invalid JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // Should emit stream-start and then error
      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toMatchObject({
        type: 'stream-start',
      });
      expect(chunks[1]).toMatchObject({
        type: 'error',
      });
      expect(chunks[1].error.message).toContain('structured output');
    });

    it('should warn and treat as plain text when JSON mode requested without schema', async () => {
      // When responseFormat.type === 'json' but no schema is provided,
      // Claude Code (like Anthropic) does not support JSON-without-schema.
      // We emit an unsupported-setting warning and treat as plain text.
      const plainText = 'Here is some text that happens to look like JSON: {"name": "test"}';
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: plainText }],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'json-no-schema-session',
            // No structured_output field - SDK didn't use outputFormat
            usage: {
              input_tokens: 10,
              output_tokens: 15,
            },
            total_cost_usd: 0.002,
            duration_ms: 200,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Return JSON' }] }],
        responseFormat: { type: 'json' }, // No schema provided
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // Should emit: stream-start (with warning), text-start, text-delta, text-end, finish
      expect(chunks).toHaveLength(5);

      // Verify unsupported warning is emitted
      expect(chunks[0]).toMatchObject({
        type: 'stream-start',
      });
      const streamStartWarnings = chunks[0].warnings;
      expect(streamStartWarnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'unsupported',
            feature: 'responseFormat',
            details: expect.stringContaining('requires a schema'),
          }),
        ])
      );

      // Verify response is plain text (not parsed or modified)
      expect(chunks[1]).toMatchObject({
        type: 'text-start',
      });
      expect(chunks[2]).toMatchObject({
        type: 'text-delta',
        delta: plainText,
      });
      expect(chunks[3]).toMatchObject({
        type: 'text-end',
      });
      expect(chunks[4]).toMatchObject({
        type: 'finish',
        finishReason: { unified: 'stop' },
        usage: {
          inputTokens: { total: 10 },
          outputTokens: { total: 15 },
        },
      });

      // Verify outputFormat was NOT passed to SDK (no schema)
      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as {
        options: { outputFormat?: unknown };
      };
      expect(call.options?.outputFormat).toBeUndefined();
    });

    it('emits tool streaming events for provider-executed tools', async () => {
      const toolUseId = 'toolu_123';
      const toolName = 'list_directory';
      const toolInput = { command: 'ls', args: ['-lah'] };
      const toolResultPayload = JSON.stringify([
        { name: 'README.md', size: 1024 },
        { name: 'package.json', size: 2048 },
      ]);

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: toolInput,
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: toolResultPayload,
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'tool-session',
            usage: {
              input_tokens: 12,
              output_tokens: 3,
            },
            total_cost_usd: 0.002,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'List files' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolInputStart = events.find((event) => event.type === 'tool-input-start');
      const toolInputDelta = events.find((event) => event.type === 'tool-input-delta');
      const toolInputEnd = events.find((event) => event.type === 'tool-input-end');
      const toolCall = events.find((event) => event.type === 'tool-call');
      const toolResult = events.find((event) => event.type === 'tool-result');

      expect(toolInputStart).toMatchObject({
        type: 'tool-input-start',
        id: toolUseId,
        toolName,
        providerExecuted: true,
      });

      expect(toolInputDelta).toMatchObject({
        type: 'tool-input-delta',
        id: toolUseId,
        delta: JSON.stringify(toolInput),
      });

      expect(toolInputEnd).toMatchObject({
        type: 'tool-input-end',
        id: toolUseId,
      });

      expect(events.indexOf(toolInputDelta!)).toBeLessThan(events.indexOf(toolInputEnd!));

      expect(toolCall).toMatchObject({
        type: 'tool-call',
        toolCallId: toolUseId,
        toolName,
        input: JSON.stringify(toolInput),
        providerExecuted: true,
        providerMetadata: {
          'claude-code': {
            rawInput: JSON.stringify(toolInput),
          },
        },
      });

      expect(events.indexOf(toolInputEnd!)).toBeLessThan(events.indexOf(toolCall!));
      expect(events.indexOf(toolCall!)).toBeLessThan(events.indexOf(toolResult!));

      expect(toolResult).toMatchObject({
        type: 'tool-result',
        toolCallId: toolUseId,
        toolName,
        result: JSON.parse(toolResultPayload),
        isError: false,
        providerMetadata: {
          'claude-code': {
            rawResult: toolResultPayload,
          },
        },
      });
      expect(toolResult).not.toHaveProperty('providerExecuted');
    });

    it('propagates parent_tool_use_id into tool stream metadata', async () => {
      const parentToolId = 'toolu_task_parent';
      const toolUseId = 'toolu_child';
      const toolName = 'Bash';
      const toolInput = { command: 'echo "hi"' };

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            parent_tool_use_id: parentToolId,
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: toolInput,
                },
              ],
            },
          };
          yield {
            type: 'user',
            parent_tool_use_id: parentToolId,
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: 'ok',
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'tool-parent-session',
            usage: {
              input_tokens: 1,
              output_tokens: 1,
            },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run command' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolInputStart = events.find((event) => event.type === 'tool-input-start') as
        | (ExtendedStreamPart & {
            type: 'tool-input-start';
            providerMetadata?: Record<string, unknown>;
          })
        | undefined;
      const toolCall = events.find((event) => event.type === 'tool-call') as
        | (ExtendedStreamPart & { type: 'tool-call'; providerMetadata?: Record<string, unknown> })
        | undefined;
      const toolResult = events.find((event) => event.type === 'tool-result') as
        | (ExtendedStreamPart & { type: 'tool-result'; providerMetadata?: Record<string, unknown> })
        | undefined;

      expect(toolInputStart).toMatchObject({
        type: 'tool-input-start',
        id: toolUseId,
        providerMetadata: {
          'claude-code': {
            parentToolCallId: parentToolId,
          },
        },
      });

      expect(toolCall).toMatchObject({
        type: 'tool-call',
        toolCallId: toolUseId,
        providerMetadata: {
          'claude-code': {
            parentToolCallId: parentToolId,
          },
        },
      });

      expect(toolResult).toMatchObject({
        type: 'tool-result',
        toolCallId: toolUseId,
        providerMetadata: {
          'claude-code': {
            parentToolCallId: parentToolId,
          },
        },
      });
    });

    it('infers parentToolCallId from a single active Task tool', async () => {
      const taskToolId = 'toolu_task';
      const childToolId = 'toolu_child_inferred';
      const childToolName = 'Bash';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: taskToolId,
                  name: 'Task',
                  input: { objective: 'Run command' },
                },
                {
                  type: 'tool_use',
                  id: childToolId,
                  name: childToolName,
                  input: { command: 'ls' },
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: childToolId,
                  name: childToolName,
                  content: 'done',
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'tool-fallback-session',
            usage: {
              input_tokens: 2,
              output_tokens: 1,
            },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Do work' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolCall = events.find(
        (event) => event.type === 'tool-call' && (event as any).toolCallId === childToolId
      ) as ExtendedStreamPart | undefined;
      const toolResult = events.find(
        (event) => event.type === 'tool-result' && (event as any).toolCallId === childToolId
      ) as ExtendedStreamPart | undefined;

      expect(toolCall).toMatchObject({
        type: 'tool-call',
        toolCallId: childToolId,
        providerMetadata: {
          'claude-code': {
            parentToolCallId: taskToolId,
          },
        },
      });

      expect(toolResult).toMatchObject({
        type: 'tool-result',
        toolCallId: childToolId,
        providerMetadata: {
          'claude-code': {
            parentToolCallId: taskToolId,
          },
        },
      });
    });

    it('does not infer parentToolCallId when multiple Task tools are active', async () => {
      const taskToolIdA = 'toolu_task_a';
      const taskToolIdB = 'toolu_task_b';
      const childToolId = 'toolu_child_ambiguous';
      const childToolName = 'Bash';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: taskToolIdA,
                  name: 'Task',
                  input: { objective: 'Task A' },
                },
                {
                  type: 'tool_use',
                  id: taskToolIdB,
                  name: 'Task',
                  input: { objective: 'Task B' },
                },
                {
                  type: 'tool_use',
                  id: childToolId,
                  name: childToolName,
                  input: { command: 'pwd' },
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: childToolId,
                  name: childToolName,
                  content: 'ok',
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'tool-ambiguous-session',
            usage: {
              input_tokens: 3,
              output_tokens: 1,
            },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Do work' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolCall = events.find(
        (event) => event.type === 'tool-call' && (event as any).toolCallId === childToolId
      ) as ExtendedStreamPart | undefined;

      expect(toolCall).toMatchObject({
        type: 'tool-call',
        toolCallId: childToolId,
        providerMetadata: {
          'claude-code': {
            parentToolCallId: null,
          },
        },
      });
    });

    it('normalizes MCP text content arrays into structured results', async () => {
      const toolUseId = 'toolu_mcp_text';
      const toolName = 'mcp_tool';
      const toolInput = { query: 'status' };
      const toolResultContent = [
        { type: 'text', text: '{ "foo": "bar",' },
        { type: 'text', text: '"baz": 1 }' },
      ];

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: toolInput,
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: toolResultContent,
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'tool-session-text',
            usage: {
              input_tokens: 4,
              output_tokens: 2,
            },
            total_cost_usd: 0.001,
            duration_ms: 120,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Summarize' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolResult = events.find((event) => event.type === 'tool-result') as
        | (ExtendedStreamPart & { type: 'tool-result'; result: unknown })
        | undefined;

      expect(toolResult).toBeDefined();
      expect(toolResult?.result).toEqual({ foo: 'bar', baz: 1 });
    });

    it('preserves non-text MCP content blocks in tool results', async () => {
      const toolUseId = 'toolu_mcp_mixed';
      const toolName = 'mcp_tool';
      const toolInput = { query: 'image' };
      const toolResultContent = [
        { type: 'text', text: 'Here is an image' },
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      ];

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: toolInput,
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: toolResultContent,
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'tool-session-mixed',
            usage: {
              input_tokens: 6,
              output_tokens: 3,
            },
            total_cost_usd: 0.0015,
            duration_ms: 140,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Show image' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolResult = events.find((event) => event.type === 'tool-result') as
        | (ExtendedStreamPart & { type: 'tool-result'; result: unknown })
        | undefined;

      expect(toolResult).toBeDefined();
      expect(toolResult?.result).toEqual(toolResultContent);
    });

    it('truncates long string tool results in stream metadata', async () => {
      const maxToolResultSize = 100;
      const modelWithLimit = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { maxToolResultSize },
      });
      const toolUseId = 'toolu_truncate_string';
      const toolName = 'Read';
      const toolInput = { file_path: '/tmp/example.txt' };
      const longText = 'x'.repeat(maxToolResultSize + 15);
      const truncatedText = `${longText.slice(0, maxToolResultSize)}\n...[truncated ${
        longText.length - maxToolResultSize
      } chars]`;

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: toolInput,
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: longText,
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'tool-session-truncate-string',
            usage: {
              input_tokens: 4,
              output_tokens: 2,
            },
            total_cost_usd: 0.001,
            duration_ms: 80,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await modelWithLimit.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Read file' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolResult = events.find((event) => event.type === 'tool-result') as
        | (ExtendedStreamPart & { type: 'tool-result'; result: unknown })
        | undefined;

      const metadata = toolResult?.providerMetadata?.['claude-code'] as
        | { rawResult?: string; rawResultTruncated?: boolean }
        | undefined;

      expect(toolResult?.result).toBe(truncatedText);
      expect(metadata?.rawResult).toBe(truncatedText);
      expect(metadata?.rawResultTruncated).toBe(true);
    });

    it('truncates the largest string field in object tool results', async () => {
      const maxToolResultSize = 100;
      const modelWithLimit = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { maxToolResultSize },
      });
      const toolUseId = 'toolu_truncate_object';
      const toolName = 'Read';
      const toolInput = { file_path: '/tmp/example.txt' };
      const longText = 'y'.repeat(maxToolResultSize + 18);
      const truncatedText = `${longText.slice(0, maxToolResultSize)}\n...[truncated ${
        longText.length - maxToolResultSize
      } chars]`;
      const toolResultContent = { short: 'ok', long: longText };

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: toolInput,
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: toolResultContent,
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'tool-session-truncate-object',
            usage: {
              input_tokens: 4,
              output_tokens: 2,
            },
            total_cost_usd: 0.001,
            duration_ms: 80,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await modelWithLimit.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Read file' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolResult = events.find((event) => event.type === 'tool-result') as
        | (ExtendedStreamPart & { type: 'tool-result'; result: unknown })
        | undefined;

      const metadata = toolResult?.providerMetadata?.['claude-code'] as
        | { rawResultTruncated?: boolean }
        | undefined;

      expect(toolResult?.result).toEqual({ short: 'ok', long: truncatedText });
      expect(metadata?.rawResultTruncated).toBe(true);
    });

    it('truncates the largest string element in array tool results', async () => {
      const maxToolResultSize = 100;
      const modelWithLimit = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { maxToolResultSize },
      });
      const toolUseId = 'toolu_truncate_array';
      const toolName = 'Read';
      const toolInput = { file_path: '/tmp/example.txt' };
      const longText = 'z'.repeat(maxToolResultSize + 14);
      const truncatedText = `${longText.slice(0, maxToolResultSize)}\n...[truncated ${
        longText.length - maxToolResultSize
      } chars]`;
      const toolResultContent = ['ok', longText, 'done'];

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: toolInput,
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: toolResultContent,
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'tool-session-truncate-array',
            usage: {
              input_tokens: 4,
              output_tokens: 2,
            },
            total_cost_usd: 0.001,
            duration_ms: 80,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await modelWithLimit.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Read file' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolResult = events.find((event) => event.type === 'tool-result') as
        | (ExtendedStreamPart & { type: 'tool-result'; result: unknown })
        | undefined;

      const metadata = toolResult?.providerMetadata?.['claude-code'] as
        | { rawResultTruncated?: boolean }
        | undefined;

      expect(toolResult?.result).toEqual(['ok', truncatedText, 'done']);
      expect(metadata?.rawResultTruncated).toBe(true);
    });

    it('finalizes tool calls even when no tool result is emitted', async () => {
      const toolUseId = 'toolu_missing_result';
      const toolName = 'Read';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: { file_path: '/tmp/example.txt' },
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'session-missing-result',
            usage: {
              input_tokens: 5,
              output_tokens: 0,
            },
            total_cost_usd: 0,
            duration_ms: 10,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Read file' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolInputStartIndex = events.findIndex((event) => event.type === 'tool-input-start');
      const toolInputEndIndex = events.findIndex((event) => event.type === 'tool-input-end');
      const toolCallIndex = events.findIndex((event) => event.type === 'tool-call');
      const toolResultIndex = events.findIndex((event) => event.type === 'tool-result');
      const finishIndex = events.findIndex((event) => event.type === 'finish');

      expect(toolInputStartIndex).toBeGreaterThan(-1);
      expect(toolInputEndIndex).toBeGreaterThan(toolInputStartIndex);
      expect(toolCallIndex).toBeGreaterThan(toolInputEndIndex);
      expect(toolResultIndex).toBe(-1);
      expect(finishIndex).toBeGreaterThan(toolCallIndex);

      const toolCallEvent = events[toolCallIndex];
      expect(toolCallEvent).toMatchObject({
        type: 'tool-call',
        toolCallId: toolUseId,
        toolName,
        input: JSON.stringify({ file_path: '/tmp/example.txt' }),
        providerExecuted: true,
      });
    });

    it('emits isError tool-result events for tool failures and orders after tool-call', async () => {
      const toolUseId = 'toolu_error';
      const toolName = 'Read';
      const errorMessage = 'File not found: /nonexistent.txt';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: { file_path: '/nonexistent.txt' },
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_error',
                  tool_use_id: toolUseId,
                  name: toolName,
                  error: errorMessage,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'error-session',
            usage: { input_tokens: 10, output_tokens: 0 },
            total_cost_usd: 0.001,
            duration_ms: 100,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Read missing file' }] }],
      } as any);

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolError = events.find((e) => e.type === 'tool-result' && e.isError === true);
      const toolCall = events.find((e) => e.type === 'tool-call');

      expect(toolCall).toMatchObject({
        type: 'tool-call',
        toolCallId: toolUseId,
        toolName,
        providerExecuted: true,
      });

      expect(toolError).toMatchObject({
        type: 'tool-result',
        toolCallId: toolUseId,
        toolName,
        result: errorMessage,
        isError: true,
        dynamic: true,
      });
      expect(toolError).not.toHaveProperty('providerExecuted');

      expect(events.indexOf(toolCall!)).toBeLessThan(events.indexOf(toolError!));
    });

    it('emits only one tool-call for multiple tool-result chunks', async () => {
      const toolUseId = 'toolu_chunked';
      const toolName = 'Bash';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  name: toolName,
                  input: { command: 'echo "test"' },
                },
              ],
            },
          };
          // First result chunk
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: 'Chunk 1\n',
                  is_error: false,
                },
              ],
            },
          };
          // Second result chunk - same tool_use_id
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: 'Chunk 2\n',
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'chunked-session',
            usage: { input_tokens: 15, output_tokens: 5 },
            total_cost_usd: 0.002,
            duration_ms: 200,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run command' }] }],
      } as any);

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolCalls = events.filter((e) => e.type === 'tool-call');
      const toolResults = events.filter((e) => e.type === 'tool-result');

      expect(toolCalls).toHaveLength(1);
      expect(toolResults).toHaveLength(2);
      expect(toolCalls[0]).toMatchObject({
        type: 'tool-call',
        toolCallId: toolUseId,
        toolName,
      });
    });

    it('synthesizes lifecycle for orphaned tool results (no prior tool_use)', async () => {
      const toolUseId = 'toolu_orphan';
      const toolName = 'Read';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: toolName,
                  content: 'OK',
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'orphan-session',
            usage: { input_tokens: 5, output_tokens: 1 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run' }] }],
      } as any);

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const inputStartIndex = events.findIndex((e) => e.type === 'tool-input-start');
      const inputEndIndex = events.findIndex((e) => e.type === 'tool-input-end');
      const callIndex = events.findIndex((e) => e.type === 'tool-call');
      const resultIndex = events.findIndex((e) => e.type === 'tool-result');

      expect(inputStartIndex).toBeGreaterThan(-1);
      expect(inputEndIndex).toBeGreaterThan(inputStartIndex);
      expect(callIndex).toBeGreaterThan(inputEndIndex);
      expect(resultIndex).toBeGreaterThan(callIndex);
    });

    it('synthesizes orphaned tool_error lifecycle with parent metadata', async () => {
      const parentToolId = 'toolu_parent_task';
      const toolUseId = 'toolu_orphan_error';
      const toolName = 'Read';
      const errorMessage = 'ENOENT: missing.txt';

      const mockResponse = {
        async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage, void, unknown> {
          // The Claude Agent SDK emits provider tool_error blocks that are narrower
          // than the public Anthropic MessageParam content union.
          yield {
            type: 'user',
            parent_tool_use_id: parentToolId,
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_error',
                  tool_use_id: toolUseId,
                  name: toolName,
                  error: errorMessage,
                },
              ],
            },
          } as unknown as SDKMessage;
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'orphan-error-session',
            usage: { input_tokens: 5, output_tokens: 1 },
          } as unknown as SDKMessage;
        },
      };

      // Minimal Query double; this path only consumes AsyncIterable.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Run' }] }],
      });

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const orphanEvents = events.filter(
        (event) =>
          (event.type === 'tool-input-start' && event.id === toolUseId) ||
          (event.type === 'tool-input-end' && event.id === toolUseId) ||
          (event.type === 'tool-call' && event.toolCallId === toolUseId) ||
          (event.type === 'tool-result' && event.toolCallId === toolUseId)
      );

      expect(orphanEvents.map((event) => event.type)).toEqual([
        'tool-input-start',
        'tool-input-end',
        'tool-call',
        'tool-result',
      ]);
      expect(orphanEvents[0]).toMatchObject({
        type: 'tool-input-start',
        id: toolUseId,
        toolName,
        providerExecuted: true,
        dynamic: true,
        providerMetadata: {
          'claude-code': {
            parentToolCallId: parentToolId,
          },
        },
      });
      expect(orphanEvents[2]).toMatchObject({
        type: 'tool-call',
        toolCallId: toolUseId,
        toolName,
        input: '',
        providerExecuted: true,
        dynamic: true,
        providerMetadata: {
          'claude-code': {
            rawInput: '',
            parentToolCallId: parentToolId,
          },
        },
      });
      expect(orphanEvents[3]).toMatchObject({
        type: 'tool-result',
        toolCallId: toolUseId,
        toolName,
        result: errorMessage,
        isError: true,
        dynamic: true,
        providerMetadata: {
          'claude-code': {
            rawError: errorMessage,
            parentToolCallId: parentToolId,
          },
        },
      });
    });

    it('does not emit delta for non-prefix input updates', async () => {
      const toolUseId = 'toolu_nonprefix';
      const toolName = 'TestTool';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          // First chunk
          yield {
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', id: toolUseId, name: toolName, input: { arg: 'initial' } },
              ],
            },
          };
          // Second chunk - non-prefix replacement
          yield {
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', id: toolUseId, name: toolName, input: { arg: 'replaced' } },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'nonprefix-session',
            usage: { input_tokens: 10, output_tokens: 2 },
            total_cost_usd: 0.001,
            duration_ms: 50,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const deltas = events.filter((e) => e.type === 'tool-input-delta');
      const toolCall = events.find((e) => e.type === 'tool-call') as any;

      expect(deltas).toHaveLength(1);
      expect((deltas[0] as any).delta).toBe(JSON.stringify({ arg: 'initial' }));
      expect(toolCall.input).toBe(JSON.stringify({ arg: 'replaced' }));
    });

    it('emits multiple isError tool-result chunks without duplicate tool-call', async () => {
      const toolUseId = 'toolu_multi_error';
      const toolName = 'Read';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'tool_use', id: toolUseId, name: toolName, input: { file: 'x' } }],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                { type: 'tool_error', tool_use_id: toolUseId, name: toolName, error: 'e1' },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                { type: 'tool_error', tool_use_id: toolUseId, name: toolName, error: 'e2' },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'multierror-session',
            usage: { input_tokens: 1, output_tokens: 0 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'run' }] }],
      } as any);

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolCalls = events.filter((e) => e.type === 'tool-call');
      const toolErrors = events.filter((e) => e.type === 'tool-result' && e.isError === true);
      expect(toolCalls).toHaveLength(1);
      expect(toolErrors).toHaveLength(2);
    });

    it('handles multiple concurrent tool calls', async () => {
      const id1 = 't1';
      const id2 = 't2';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', id: id1, name: 'Read', input: { p: 'a' } },
                { type: 'tool_use', id: id2, name: 'Bash', input: { c: 'echo' } },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: id1,
                  name: 'Read',
                  content: 'A',
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: id2,
                  name: 'Bash',
                  content: 'B',
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'concurrent',
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'run' }] }],
      } as any);
      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolCalls = events.filter((e) => e.type === 'tool-call');
      const toolResults = events.filter((e) => e.type === 'tool-result');
      expect(toolCalls).toHaveLength(2);
      expect(toolResults).toHaveLength(2);
    });

    it('supports interleaved text and tool events', async () => {
      const toolUseId = 'tool_interleave';
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Intro ' }] } };
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: { p: '/f' } }],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  name: 'Read',
                  content: 'OK',
                  is_error: false,
                },
              ],
            },
          };
          yield { type: 'assistant', message: { content: [{ type: 'text', text: ' Outro' }] } };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'inter',
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);
      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as any);
      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const firstTextIndex = events.findIndex((e) => e.type === 'text-delta');
      const toolCallIndex = events.findIndex((e) => e.type === 'tool-call');
      const lastTextIndex = events.findIndex(
        (e, i) => i > toolCallIndex && e.type === 'text-delta'
      );
      expect(firstTextIndex).toBeGreaterThan(-1);
      expect(toolCallIndex).toBeGreaterThan(firstTextIndex);
      expect(lastTextIndex).toBeGreaterThan(toolCallIndex);
    });

    it('passes outputFormat to SDK when responseFormat has schema', async () => {
      // SDK 0.1.45+ uses native structured outputs via outputFormat
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'structured-output-session',
            structured_output: { name: 'test', value: 42 },
            usage: { input_tokens: 10, output_tokens: 20 },
            total_cost_usd: 0.002,
            duration_ms: 100,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const schema = {
        type: 'object',
        properties: {
          name: { type: 'string' },
          value: { type: 'number' },
        },
        required: ['name', 'value'],
      };

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema },
      } as any);

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      // Verify outputFormat was passed correctly to SDK
      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as {
        options: { outputFormat?: { type: string; schema: unknown } };
      };
      expect(call.options?.outputFormat).toEqual({
        type: 'json_schema',
        schema,
      });

      // Verify structured output was emitted as text
      const textDelta = events.find((e) => e.type === 'text-delta') as any;
      expect(textDelta).toBeDefined();
      expect(textDelta.delta).toBe('{"name":"test","value":42}');

      const finishEvent = events.find((e) => e.type === 'finish') as any;
      expect(finishEvent).toBeDefined();
      expect(finishEvent.providerMetadata?.['claude-code']?.sessionId).toBe(
        'structured-output-session'
      );
    });

    it('uses consistent fallback name for unknown tools', async () => {
      const toolUseId = 'toolu_unknown_name';

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: toolUseId,
                  // name omitted/unknown
                  input: { x: 1 },
                } as any,
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseId,
                  content: 'ok',
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 's-unknown',
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'run' }] }],
      } as any);

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const toolCall = events.find((e) => e.type === 'tool-call');
      expect(toolCall).toMatchObject({
        type: 'tool-call',
        toolName: 'unknown-tool',
      });
    });

    it('emits finish event with truncated metadata when CLI truncates JSON stream', async () => {
      const repeatedItems = Array.from({ length: 300 }, (_, i) => `item-${i}`).join('","');
      const partialJson = `{"result": {"items": ["${repeatedItems}`;
      const truncationPosition = partialJson.length;
      const truncationError = new SyntaxError(
        `Unterminated string in JSON at position ${truncationPosition}`
      );

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: partialJson }],
            },
          };
          throw truncationError;
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Return JSON' }] }],
        responseFormat: { type: 'json' },
      } as any);

      const events: LanguageModelV4StreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      expect(events.some((event) => event.type === 'error')).toBe(false);

      const finishEvent = events.find((event) => event.type === 'finish');
      expect(finishEvent).toBeDefined();
      expect(
        finishEvent && 'finishReason' in finishEvent
          ? (finishEvent.finishReason as { unified: string }).unified
          : undefined
      ).toBe('length');

      const finishMetadata =
        finishEvent && 'providerMetadata' in finishEvent ? finishEvent.providerMetadata : undefined;
      const claudeMetadata =
        finishMetadata && 'claude-code' in finishMetadata
          ? (finishMetadata['claude-code'] as Record<string, unknown>)
          : undefined;
      expect(claudeMetadata?.truncated).toBe(true);

      const serializedWarnings = Array.isArray(claudeMetadata?.warnings)
        ? (claudeMetadata?.warnings as Array<Record<string, unknown>>)
        : [];
      expect(
        serializedWarnings.some(
          (warning) =>
            typeof warning.message === 'string' &&
            warning.message.includes('output ended unexpectedly')
        )
      ).toBe(true);

      const textDelta = events.find((event) => event.type === 'text-delta');
      expect(textDelta && 'delta' in textDelta ? textDelta.delta : '').toContain('items');

      const textEnd = events.find((event) => event.type === 'text-end');
      expect(textEnd).toBeDefined();
    });

    it('emits an error event for malformed JSON without treating it as truncation', async () => {
      const partialJson = '{"result": {"items": [1, 2}}';
      const parseError = new SyntaxError('Unexpected token } in JSON at position 24');

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: partialJson }],
            },
          };
          throw parseError;
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const { stream } = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Return JSON' }] }],
        responseFormat: { type: 'json' },
      } as any);

      const events: ExtendedStreamPart[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        events.push(value);
      }

      const errorEvent = events.find((event) => event.type === 'error');
      expect(errorEvent).toBeDefined();
      expect(
        errorEvent && 'error' in errorEvent && errorEvent.error
          ? (errorEvent.error as Error).message
          : ''
      ).toMatch(/Unexpected token \}/);
      expect(events.some((event) => event.type === 'finish')).toBe(false);
    });

    it('should include modelUsage in providerMetadata when available', async () => {
      const mockModelUsage = {
        'claude-sonnet-4-20250514': {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 10,
          webSearchRequests: 0,
          costUSD: 0.001,
          contextWindow: 200000,
          maxOutputTokens: 16384,
        },
      };

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'model-usage-session',
            usage: { input_tokens: 100, output_tokens: 50 },
            total_cost_usd: 0.001,
            duration_ms: 500,
            modelUsage: mockModelUsage,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishChunk = chunks.find((c) => c.type === 'finish');
      expect(finishChunk.providerMetadata['claude-code'].modelUsage).toEqual(mockModelUsage);
    });

    it('should not include modelUsage in doStream providerMetadata when not available', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'no-model-usage-session',
            usage: { input_tokens: 100, output_tokens: 50 },
            total_cost_usd: 0.001,
            duration_ms: 500,
            // No modelUsage field
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishChunk = chunks.find((c) => c.type === 'finish');
      expect(finishChunk.providerMetadata['claude-code'].modelUsage).toBeUndefined();
    });
  });

  describe('SDK 0.3.x stream handling and metadata enrichment', () => {
    it('should include SDK timing metadata in doGenerate providerMetadata', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'timing-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
            ttft_ms: 120,
            ttft_stream_ms: 80,
            time_to_request_ms: 40,
            warm_spare_claimed: true,
            terminal_reason: 'completed',
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      const metadata = result.providerMetadata?.['claude-code'] as Record<string, unknown>;
      expect(metadata.ttftMs).toBe(120);
      expect(metadata.ttftStreamMs).toBe(80);
      expect(metadata.timeToRequestMs).toBe(40);
      expect(metadata.warmSpareClaimed).toBe(true);
      expect(metadata.terminalReason).toBe('completed');
      // Existing fields are untouched
      expect(metadata.costUsd).toBe(0.001);
      expect(metadata.durationMs).toBe(500);
    });

    it('should omit timing metadata in doGenerate when absent on the result message', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'no-timing-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      const metadata = result.providerMetadata?.['claude-code'] as Record<string, unknown>;
      expect(metadata.ttftMs).toBeUndefined();
      expect(metadata.ttftStreamMs).toBeUndefined();
      expect(metadata.timeToRequestMs).toBeUndefined();
      expect(metadata.warmSpareClaimed).toBeUndefined();
      expect(metadata.terminalReason).toBeUndefined();
    });

    it('should include SDK timing metadata in doStream finish providerMetadata', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Hello' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'stream-timing-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
            ttft_ms: 150,
            ttft_stream_ms: 95,
            time_to_request_ms: 55,
            warm_spare_claimed: false,
            terminal_reason: 'completed',
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishChunk = chunks.find((c) => c.type === 'finish');
      const metadata = finishChunk.providerMetadata['claude-code'];
      expect(metadata.ttftMs).toBe(150);
      expect(metadata.ttftStreamMs).toBe(95);
      expect(metadata.timeToRequestMs).toBe(55);
      // false (not just true) is surfaced so consumers can distinguish
      // "reported as not claimed" from "not reported at all"
      expect(metadata.warmSpareClaimed).toBe(false);
      expect(metadata.terminalReason).toBe('completed');
      // Existing fields are untouched
      expect(metadata.costUsd).toBe(0.001);
      expect(metadata.durationMs).toBe(500);
    });

    it('should count api_retry messages into apiRetries in doStream finish metadata', async () => {
      const debug = vi.fn();
      const logger: Logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const modelWithLogger = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { logger, verbose: true },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'api_retry',
            attempt: 1,
            max_retries: 3,
            retry_delay_ms: 1000,
            error_status: 529,
            error: 'overloaded',
            session_id: 'retry-session',
          };
          yield {
            type: 'system',
            subtype: 'api_retry',
            attempt: 2,
            max_retries: 3,
            retry_delay_ms: 2000,
            error_status: 529,
            error: 'overloaded',
            session_id: 'retry-session',
          };
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Recovered' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'retry-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await modelWithLogger.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishChunk = chunks.find((c) => c.type === 'finish');
      expect(finishChunk.providerMetadata['claude-code'].apiRetries).toBe(2);
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('API retry 1/3'));
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('API retry 2/3'));
    });

    it('should record permission_denied messages in doStream finish metadata and warn', async () => {
      const warn = vi.fn();
      const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
      const modelWithLogger = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { logger },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'permission_denied',
            tool_name: 'Bash',
            tool_use_id: 'tool-1',
            agent_id: 'agent-1',
            decision_reason_type: 'rule',
            decision_reason: 'Matched deny rule',
            message: 'Permission denied by rule',
            uuid: 'uuid-denied-1',
            session_id: 'denied-session',
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'denied-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await modelWithLogger.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishChunk = chunks.find((c) => c.type === 'finish');
      expect(finishChunk.providerMetadata['claude-code'].permissionDenials).toEqual([
        expect.objectContaining({
          toolName: 'Bash',
          toolUseId: 'tool-1',
          reason: 'Matched deny rule',
          agentId: 'agent-1',
          decisionReasonType: 'rule',
          raw: expect.objectContaining({
            subtype: 'permission_denied',
            agent_id: 'agent-1',
            decision_reason_type: 'rule',
          }),
        }),
      ]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Permission denied - Tool: Bash'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Matched deny rule'));
    });

    it('should surface task and hook events in doStream finish metadata and callbacks', async () => {
      const taskEvents: ClaudeCodeTaskEvent[] = [];
      const hookEvents: ClaudeCodeHookEvent[] = [];
      const onTaskEvent = vi.fn((event: ClaudeCodeTaskEvent) => {
        taskEvents.push(event);
      });
      const onHookEvent = vi.fn((event: ClaudeCodeHookEvent) => {
        hookEvents.push(event);
      });
      const modelWithEventCallbacks = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onTaskEvent, onHookEvent, includeHookEvents: true },
      });
      const taskNotification = {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-stream-1',
        tool_use_id: 'tool-task-stream-1',
        status: 'completed',
        output_file: '/tmp/task-stream-1.txt',
        summary: 'Finished review',
        usage: { total_tokens: 100, tool_uses: 3, duration_ms: 1000 },
        uuid: 'uuid-task-notification-stream',
        session_id: 'stream-event-session',
      };
      const hookStarted = {
        type: 'system',
        subtype: 'hook_started',
        hook_id: 'hook-stream-1',
        hook_name: 'post-tool',
        hook_event: 'PostToolUse',
        uuid: 'uuid-hook-started-stream',
        session_id: 'stream-event-session',
      };
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield taskNotification;
          yield hookStarted;
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'stream-event-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };
      // Query double implements only the AsyncIterable surface consumed by this test.
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await modelWithEventCallbacks.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: LanguageModelV4StreamPart[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishChunk = chunks.find((chunk) => chunk.type === 'finish');
      expect(taskEvents).toEqual([
        expect.objectContaining({
          subtype: 'task_notification',
          taskId: 'task-stream-1',
          outputFile: '/tmp/task-stream-1.txt',
          raw: taskNotification,
        }),
      ]);
      expect(hookEvents).toEqual([
        expect.objectContaining({
          subtype: 'hook_started',
          hookId: 'hook-stream-1',
          hookEvent: 'PostToolUse',
          raw: hookStarted,
        }),
      ]);
      expect(finishChunk).toEqual(
        expect.objectContaining({
          providerMetadata: {
            'claude-code': expect.objectContaining({
              taskEvents: expect.arrayContaining([
                expect.objectContaining({
                  subtype: 'task_notification',
                  taskId: 'task-stream-1',
                  raw: taskNotification,
                }),
              ]),
              hookEvents: expect.arrayContaining([
                expect.objectContaining({
                  subtype: 'hook_started',
                  hookId: 'hook-stream-1',
                  raw: hookStarted,
                }),
              ]),
            }),
          },
        })
      );
    });

    it('should record api_retry and permission_denied in doGenerate providerMetadata', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'api_retry',
            attempt: 1,
            max_retries: 3,
            retry_delay_ms: 1000,
            error_status: 529,
            error: 'overloaded',
            session_id: 'gen-meta-session',
          };
          yield {
            type: 'system',
            subtype: 'permission_denied',
            tool_name: 'Write',
            tool_use_id: 'tool-2',
            agent_id: 'agent-2',
            decision_reason_type: 'mode',
            decision_reason: 'Auto-denied in dontAsk mode',
            message: 'Auto-denied in dontAsk mode',
            uuid: 'uuid-denied-2',
            session_id: 'gen-meta-session',
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'gen-meta-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      const metadata = result.providerMetadata?.['claude-code'] as Record<string, unknown>;
      expect(metadata.apiRetries).toBe(1);
      expect(metadata.permissionDenials).toEqual([
        expect.objectContaining({
          toolName: 'Write',
          toolUseId: 'tool-2',
          reason: 'Auto-denied in dontAsk mode',
          agentId: 'agent-2',
          decisionReasonType: 'mode',
          raw: expect.objectContaining({
            subtype: 'permission_denied',
            agent_id: 'agent-2',
            decision_reason_type: 'mode',
          }),
        }),
      ]);
    });

    it('should surface PreToolUse-hook denials from the result permission_denials list', async () => {
      // Hook denies bypass canUseTool and emit NO permission_denied system
      // event (SDK docs on SDKPermissionDeniedMessage) — the result message's
      // permission_denials list is the only place they appear.
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'hook-denial-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
            permission_denials: [
              { tool_name: 'Bash', tool_use_id: 'hook-tool-1', tool_input: { command: 'rm -rf' } },
            ],
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      const metadata = result.providerMetadata?.['claude-code'] as Record<string, unknown>;
      expect(metadata.permissionDenials).toEqual([
        expect.objectContaining({ toolName: 'Bash', toolUseId: 'hook-tool-1' }),
      ]);
    });

    it('should dedupe result permission_denials against stream-recorded denials by tool_use_id', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'permission_denied',
            tool_name: 'Write',
            tool_use_id: 'tool-9',
            message: 'Auto-denied in dontAsk mode',
            session_id: 'dedupe-session',
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'dedupe-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
            permission_denials: [
              // Same denial as the stream event — must not duplicate
              { tool_name: 'Write', tool_use_id: 'tool-9', tool_input: {} },
              // Hook-only denial — must be appended
              { tool_name: 'Edit', tool_use_id: 'tool-10', tool_input: {} },
            ],
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishChunk = chunks.find((c) => c.type === 'finish');
      expect(finishChunk.providerMetadata['claude-code'].permissionDenials).toEqual([
        expect.objectContaining({
          toolName: 'Write',
          toolUseId: 'tool-9',
          reason: 'Auto-denied in dontAsk mode',
        }),
        expect.objectContaining({ toolName: 'Edit', toolUseId: 'tool-10' }),
      ]);
    });

    it('should invoke onPromptSuggestion for the post-result message in doStream', async () => {
      const onPromptSuggestion = vi.fn();
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onPromptSuggestion } as any,
      });

      // Use a true generator so iteration continues past the result message,
      // matching the real Query async-generator behavior.
      const mockResponse = (async function* () {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Done' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'suggestion-session',
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
          duration_ms: 500,
        };
        yield {
          type: 'prompt_suggestion',
          suggestion: 'Run the test suite next',
          session_id: 'suggestion-session',
        };
      })();

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await modelWithCallback.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // Stream finished normally before the suggestion arrived
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();

      // The suggestion is drained after the stream closes
      await vi.waitFor(() => {
        expect(onPromptSuggestion).toHaveBeenCalledWith('Run the test suite next');
      });
      expect(onPromptSuggestion).toHaveBeenCalledTimes(1);
    });

    it('should invoke onPromptSuggestion in doGenerate', async () => {
      const onPromptSuggestion = vi.fn();
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onPromptSuggestion } as any,
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'gen-suggestion-session',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
          yield {
            type: 'prompt_suggestion',
            suggestion: 'Try asking about tests',
            session_id: 'gen-suggestion-session',
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      await modelWithCallback.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      expect(onPromptSuggestion).toHaveBeenCalledTimes(1);
      expect(onPromptSuggestion).toHaveBeenCalledWith('Try asking about tests');
    });

    it('should emit the canonical replacement as a new text part for superseding assistant messages in doStream', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: { content: [{ type: 'text', text: 'Refused partial answer' }] },
          };
          yield {
            type: 'system',
            subtype: 'model_refusal_fallback',
            trigger: 'refusal',
            direction: 'retry',
            original_model: 'claude-opus-4-6',
            fallback_model: 'claude-sonnet-4-5',
            request_id: 'req-1',
            content: 'Retried on fallback model',
            session_id: 'supersede-session',
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'Replacement answer' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'supersede-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // The retracted text was already emitted and cannot be un-streamed, but
      // the canonical replacement must still reach the stream: the refused
      // text part is closed and the replacement is emitted as a NEW text part.
      const textDeltas = chunks.filter((c) => c.type === 'text-delta');
      expect(textDeltas.map((c) => c.delta)).toEqual([
        'Refused partial answer',
        'Replacement answer',
      ]);
      // The replacement uses a fresh text part, opened after the refused part closed.
      expect(textDeltas[0].id).not.toBe(textDeltas[1].id);
      const partEvents = chunks
        .filter((c) => ['text-start', 'text-end'].includes(c.type))
        .map((c) => `${c.type}:${c.id === textDeltas[0].id ? 'refused' : 'replacement'}`);
      expect(partEvents).toEqual([
        'text-start:refused',
        'text-end:refused',
        'text-start:replacement',
        'text-end:replacement',
      ]);
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
    });

    it('should keep earlier non-retracted text when a supersede arrives in doStream JSON mode', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            uuid: 'uuid-kept',
            message: { content: [{ type: 'text', text: 'Kept intro. ' }] },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: { content: [{ type: 'text', text: 'Refused partial answer' }] },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'Replacement answer' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'supersede-json-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        responseFormat: { type: 'json' },
      } as any);

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // JSON mode without schema falls back to emitting the accumulated text,
      // which must contain the kept segment plus the replacement - only the
      // retracted segment is dropped (matches doGenerate).
      const streamedText = chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.delta)
        .join('');
      expect(streamedText).toBe('Kept intro. Replacement answer');
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
    });

    it('should retract superseded segments even when the superseding message carries no text', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            uuid: 'uuid-kept',
            message: { content: [{ type: 'text', text: 'Kept intro. ' }] },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: { content: [{ type: 'text', text: 'Refused partial answer' }] },
          };
          // The SDK does not guarantee the canonical replacement carries text
          // blocks - here it is tool_use-only, and the retraction must still
          // happen on arrival (matches doGenerate).
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: {
              content: [{ type: 'tool_use', id: 'tool-supersede-1', name: 'Read', input: {} }],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'supersede-no-text-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        responseFormat: { type: 'json' },
      } as any);

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // JSON mode without schema falls back to emitting the accumulated text,
      // which must no longer contain the retracted segment - only the kept one.
      const streamedText = chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.delta)
        .join('');
      expect(streamedText).toBe('Kept intro. ');
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
    });

    it('should not re-emit the replacement when it was already streamed via stream_events', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Refused partial answer' },
            },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: { content: [{ type: 'text', text: 'Refused partial answer' }] },
          };
          yield {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'text_delta', text: 'Replacement answer' },
            },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'Replacement answer' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'supersede-stream-events-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // The replacement already arrived via stream_event deltas, so the
      // superseding assistant message must not emit it a second time.
      const textDeltas = chunks.filter((c) => c.type === 'text-delta');
      expect(textDeltas.map((c) => c.delta)).toEqual([
        'Refused partial answer',
        'Replacement answer',
      ]);
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
    });

    it('should emit unstreamed replacement text even when earlier stream events occurred', async () => {
      // A tool-input stream event sets hasReceivedStreamEvents, but the
      // superseding message's replacement text below never arrives as deltas.
      // The skip decision must gate on the replacement text actually having
      // been streamed, not on the global stream-events flag.
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: { content: [{ type: 'text', text: 'Refused partial answer' }] },
          };
          yield {
            type: 'stream_event',
            event: {
              type: 'content_block_start',
              index: 1,
              content_block: {
                type: 'tool_use',
                id: 'tool-pre-supersede',
                name: 'Read',
                input: {},
              },
            },
          };
          yield {
            type: 'stream_event',
            event: {
              type: 'content_block_stop',
              index: 1,
            },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'Replacement answer' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'supersede-tool-event-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // The canonical replacement was never streamed, so it must be emitted
      // as a new text part despite stream events having occurred.
      const textDeltas = chunks.filter((c) => c.type === 'text-delta');
      expect(textDeltas.map((c) => c.delta)).toEqual([
        'Refused partial answer',
        'Replacement answer',
      ]);
      expect(textDeltas[0].id).not.toBe(textDeltas[1].id);
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
    });

    it('should emit an unstreamed replacement even when it is a substring of the refused text', async () => {
      // The replacement text is contained verbatim in the already-emitted
      // refused text. A transcript-wide substring search would false-positive
      // and skip the canonical replacement; the streamed-replacement check
      // must be scoped to deltas attributable to the superseding message.
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: {
              content: [
                {
                  type: 'text',
                  text: 'The answer is 4. Actually, I cannot continue with that request.',
                },
              ],
            },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'The answer is 4.' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'supersede-substring-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const textDeltas = chunks.filter((c) => c.type === 'text-delta');
      expect(textDeltas.map((c) => c.delta)).toEqual([
        'The answer is 4. Actually, I cannot continue with that request.',
        'The answer is 4.',
      ]);
      expect(textDeltas[0].id).not.toBe(textDeltas[1].id);
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
    });

    it('emits only the unstreamed suffix when a prefix of the replacement already streamed', async () => {
      // A stream_event delta emits a PREFIX of the replacement ('Replace'),
      // then the superseding assistant message carries the full text
      // ('Replacement answer'). Emitting the full text again would duplicate
      // the prefix ('ReplaceReplacement answer'); only the suffix should ship.
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: { content: [{ type: 'text', text: 'Refused partial answer' }] },
          };
          // Partial replacement streamed as a delta (a prefix of the full text).
          yield {
            type: 'stream_event',
            uuid: 'uuid-replacement',
            event: {
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'text_delta', text: 'Replace' },
            },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'Replacement answer' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'partial-suffix-session',
            usage: { input_tokens: 5, output_tokens: 2 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });
      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // The refused text streamed live and cannot be un-streamed, but the
      // REPLACEMENT must not duplicate its already-streamed prefix: the deltas
      // after the prefix must be the suffix ('ment answer'), so the joined
      // stream contains 'Replacement answer' once and never 'ReplaceReplacement'.
      const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta);
      const streamed = deltas.join('');
      expect(streamed).not.toContain('ReplaceReplacement');
      expect(streamed.endsWith('Replacement answer')).toBe(true);
      expect(deltas).toContain('ment answer');
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
    });

    it('uses the partial-message envelope parent_tool_use_id for stream-event tool parts', async () => {
      // Stream-event tool parts are emitted immediately, before the final
      // assistant message could retroactively fix parents - the envelope's
      // parent_tool_use_id is the authoritative source at that moment.
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'stream_event',
            parent_tool_use_id: 'toolu_subagent_parent',
            uuid: 'uuid-partial-1',
            event: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'toolu_nested', name: 'Bash', input: {} },
            },
          };
          yield {
            type: 'stream_event',
            parent_tool_use_id: 'toolu_subagent_parent',
            uuid: 'uuid-partial-1',
            event: { type: 'content_block_stop', index: 0 },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'partial-parent-session',
            usage: { input_tokens: 5, output_tokens: 2 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });
      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const inputStart = chunks.find((c) => c.type === 'tool-input-start');
      const toolCall = chunks.find((c) => c.type === 'tool-call');
      expect(inputStart?.providerMetadata?.['claude-code']?.parentToolCallId).toBe(
        'toolu_subagent_parent'
      );
      expect(toolCall?.providerMetadata?.['claude-code']?.parentToolCallId).toBe(
        'toolu_subagent_parent'
      );
    });

    it('retracts pending stream-event tool calls from superseded messages', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          // Tool input started via stream events (no content_block_stop) on
          // the message that gets refused...
          yield {
            type: 'stream_event',
            parent_tool_use_id: null,
            uuid: 'uuid-refused',
            event: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'toolu_retracted', name: 'Bash', input: {} },
            },
          };
          // ...then the canonical replacement supersedes it.
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'Replacement answer' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'retract-tool-session',
            usage: { input_tokens: 5, output_tokens: 2 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });
      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // The open input part is closed, but the retracted call is NOT emitted
      // by finalizeToolCalls at stream end.
      expect(chunks.some((c) => c.type === 'tool-input-end' && c.id === 'toolu_retracted')).toBe(
        true
      );
      expect(chunks.some((c) => c.type === 'tool-call' && c.toolCallId === 'toolu_retracted')).toBe(
        false
      );
      const textDeltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta);
      expect(textDeltas).toEqual(['Replacement answer']);
    });

    it('removes retracted Task tools from stream fallback-parent inference', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          // A Task tool starts streaming on the refused message...
          yield {
            type: 'stream_event',
            parent_tool_use_id: null,
            uuid: 'uuid-refused',
            event: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'toolu_stale_task', name: 'Task', input: {} },
            },
          };
          // ...gets superseded...
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'Replacement' }] },
          };
          // ...and a later top-level tool must NOT be parented to the stale Task.
          yield {
            type: 'assistant',
            uuid: 'uuid-later',
            message: {
              content: [
                { type: 'tool_use', id: 'toolu_later', name: 'Read', input: { file: 'x' } },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'stale-task-session',
            usage: { input_tokens: 5, output_tokens: 2 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });
      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const laterCall = chunks.find(
        (c) => c.type === 'tool-call' && c.toolCallId === 'toolu_later'
      );
      expect(laterCall?.providerMetadata?.['claude-code']?.parentToolCallId).toBeNull();
      expect(
        chunks.some((c) => c.type === 'tool-call' && c.toolCallId === 'toolu_stale_task')
      ).toBe(false);
    });

    it('drops late tool results for retracted pending tool calls instead of resurrecting them', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          // Pending tool (input started, never finalized) on the refused message...
          yield {
            type: 'stream_event',
            parent_tool_use_id: null,
            uuid: 'uuid-refused',
            event: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'toolu_zombie', name: 'Bash', input: {} },
            },
          };
          // ...superseded by the canonical replacement...
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'Replacement' }] },
          };
          // ...then a LATE tool_result for the retracted call arrives. The
          // unknown-tool path must not synthesize a new call/result pair.
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu_zombie',
                  content: 'late output',
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'zombie-tool-session',
            usage: { input_tokens: 5, output_tokens: 2 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });
      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // No synthesized resurrection: nothing for the zombie id after the
      // retraction's input-end (one input-start from before the supersede,
      // one input-end at retraction, and nothing else).
      const zombieParts = chunks.filter(
        (c) => c.id === 'toolu_zombie' || c.toolCallId === 'toolu_zombie'
      );
      expect(zombieParts.map((c) => c.type)).toEqual(['tool-input-start', 'tool-input-end']);
      expect(chunks.some((c) => c.type === 'tool-result' && c.toolCallId === 'toolu_zombie')).toBe(
        false
      );
    });

    it('evicts uuids named only by the model_refusal_fallback notice (not assistant supersedes)', async () => {
      // The refused assistant message arrives WITHOUT a superseding assistant
      // frame; the end-of-turn fallback notice is the only retraction signal,
      // and it must still evict the refused content.
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: { content: [{ type: 'text', text: 'Refused partial answer' }] },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            // NOTE: no `supersedes` here - only the notice below names the uuid
            message: { content: [{ type: 'text', text: 'Replacement answer' }] },
          };
          yield {
            type: 'system',
            subtype: 'model_refusal_fallback',
            trigger: 'refusal',
            direction: 'retry',
            original_model: 'claude-opus-4-6',
            fallback_model: 'claude-sonnet-4-5',
            request_id: 'req-notice',
            retracted_message_uuids: ['uuid-refused'],
            content: 'Retried on fallback model',
            session_id: 'fallback-notice-session',
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'fallback-notice-session',
            usage: { input_tokens: 5, output_tokens: 2 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });
      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      // The notice-only retraction runs without error and the stream finishes;
      // the refused text already streamed live cannot be un-streamed, but the
      // eviction path is exercised (accumulator cleared) and the replacement
      // is delivered.
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
      const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.delta);
      expect(deltas).toContain('Replacement answer');
    });

    it('should drop superseded thinking traces in doGenerate', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: {
              content: [
                { type: 'thinking', thinking: 'Refused thinking trace' },
                { type: 'text', text: 'Refused partial answer' },
              ],
            },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: {
              content: [
                { type: 'thinking', thinking: 'Replacement thinking trace' },
                { type: 'text', text: 'Replacement answer' },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'gen-supersede-thinking-session',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      // Reasoning from the retracted (refused) message is evicted along with
      // its text; only the replacement's thinking survives.
      const reasoningParts = result.content.filter((c: any) => c.type === 'reasoning') as any[];
      expect(reasoningParts.map((c) => c.text)).toEqual(['Replacement thinking trace']);
      expect(result.providerMetadata?.['claude-code']?.thinkingTraces).toEqual([
        'Replacement thinking trace',
      ]);
      const textContent = result.content.find((c: any) => c.type === 'text') as any;
      expect(textContent.text).toBe('Replacement answer');
    });

    it('should drop superseded text segments in doGenerate', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            uuid: 'uuid-refused',
            message: { content: [{ type: 'text', text: 'Refused partial answer' }] },
          };
          yield {
            type: 'assistant',
            uuid: 'uuid-replacement',
            supersedes: ['uuid-refused'],
            message: { content: [{ type: 'text', text: 'Replacement answer' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'gen-supersede-session',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      const textContent = result.content.find((c: any) => c.type === 'text') as any;
      expect(textContent.text).toBe('Replacement answer');
    });

    it('should debug-log and ignore informational SDK 0.3.x system messages in doStream', async () => {
      const debug = vi.fn();
      const logger: Logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const taskEvents: ClaudeCodeTaskEvent[] = [];
      const onTaskEvent = vi.fn((event: ClaudeCodeTaskEvent) => {
        taskEvents.push(event);
      });
      const modelWithLogger = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { logger, verbose: true, onTaskEvent },
      });

      const taskUpdatedMessage = {
        type: 'system',
        subtype: 'task_updated',
        session_id: 'info-session',
        task_id: 't1',
        patch: { status: 'running' },
        uuid: 'uuid-task-updated',
      };

      const informationalMessages = [
        { subtype: 'notification', key: 'k', text: 'note', priority: 'low' },
        { subtype: 'status', status: 'requesting' },
        { subtype: 'status', status: null, compact_result: 'failed', compact_error: 'boom' },
        { subtype: 'session_state_changed', state: 'running' },
        { subtype: 'commands_changed', commands: [] },
        { subtype: 'memory_recall', mode: 'select', memories: [] },
        { subtype: 'plugin_install', status: 'started' },
      ];

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield taskUpdatedMessage;
          for (const informational of informationalMessages) {
            yield { type: 'system', session_id: 'info-session', ...informational };
          }
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Still working' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'info-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await modelWithLogger.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      // The stream completes normally with no error chunks
      expect(chunks.find((c) => c.type === 'error')).toBeUndefined();
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
      const streamedText = chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.delta)
        .join('');
      expect(streamedText).toBe('Still working');

      // Each remaining informational subtype is debug-logged as intentionally ignored
      for (const informational of informationalMessages) {
        expect(debug).toHaveBeenCalledWith(
          expect.stringContaining(`Ignoring informational system message: ${informational.subtype}`)
        );
      }

      expect(onTaskEvent).toHaveBeenCalledTimes(1);
      expect(taskEvents).toEqual([
        expect.objectContaining({
          subtype: 'task_updated',
          taskId: 't1',
          patch: { status: 'running' },
          raw: taskUpdatedMessage,
        }),
      ]);
      expect(debug).not.toHaveBeenCalledWith(
        expect.stringContaining('Ignoring informational system message: task_updated')
      );
    });

    it('surfaces mirror_error (dropped transcript batch) as a warning and in providerMetadata', async () => {
      const warn = vi.fn();
      const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
      const modelWithLogger = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { logger },
      });

      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'mirror_error',
            error: 'append failed after retries',
            key: { projectKey: 'p', sessionId: 'mirror-sess' },
            session_id: 'mirror-sess',
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'mirror-sess',
            usage: { input_tokens: 5, output_tokens: 2 },
            total_cost_usd: 0.001,
            duration_ms: 100,
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await modelWithLogger.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });
      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('SessionStore mirror error'));
      const finish = chunks.find((c) => c.type === 'finish');
      expect(finish.providerMetadata['claude-code'].mirrorErrors).toEqual([
        { error: 'append failed after retries', sessionId: 'mirror-sess' },
      ]);
    });

    describe('session_writes_lost (transcript or global config not saved)', () => {
      const writesLost = {
        type: 'system',
        subtype: 'session_writes_lost',
        error_code: 'ENOSPC',
        lost: ['transcript', 'global_config'],
        transcript_session_ids: ['writes-lost-sess'],
        uuid: '6f0c1d0e-5d0c-4b0e-9a57-0f2f3f1f8a11',
        session_id: 'writes-lost-sess',
      };
      const result = {
        type: 'result',
        subtype: 'success',
        session_id: 'writes-lost-sess',
        usage: { input_tokens: 5, output_tokens: 2 },
        total_cost_usd: 0.001,
        duration_ms: 100,
      };
      const expectedWarning =
        'Session writes lost (ENOSPC) - Not saved: transcript, global_config, Transcript sessions: writes-lost-sess';

      async function run(
        method: 'doGenerate' | 'doStream',
        model: ClaudeCodeLanguageModel
      ): Promise<void> {
        const options: LanguageModelV4CallOptions = {
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        };
        if (method === 'doGenerate') {
          await model.doGenerate(options);
          return;
        }
        const { stream } = await model.doStream(options);
        const reader = stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          expect(value.type).not.toBe('error');
        }
      }

      // The CLI sends it as it exits, after the last result, so the provider
      // only reads it while the post-result drain is running (onSdkMessage or
      // onPromptSuggestion set).
      it.each(['doGenerate', 'doStream'] as const)(
        'warns and forwards the raw message when it follows the result in %s',
        async (method) => {
          const warn = vi.fn();
          const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
          const onSdkMessage = vi.fn();
          const model = new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: { logger, onSdkMessage },
          });
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield result;
              yield writesLost;
            },
          } as any);

          await run(method, model);

          await vi.waitFor(() => {
            expect(warn).toHaveBeenCalledWith(expect.stringContaining(expectedWarning));
          });
          expect(warn).toHaveBeenCalledTimes(1);
          expect(onSdkMessage).toHaveBeenCalledWith(writesLost);
        }
      );

      it.each(['doGenerate', 'doStream'] as const)(
        'keeps draining for the prompt suggestion after warning in %s',
        async (method) => {
          const warn = vi.fn();
          const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
          const onPromptSuggestion = vi.fn();
          const model = new ClaudeCodeLanguageModel({
            id: 'sonnet',
            settings: { logger, onPromptSuggestion, promptSuggestions: true },
          });
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield result;
              yield writesLost;
              yield {
                type: 'prompt_suggestion',
                suggestion: 'Free some disk space',
                session_id: 'writes-lost-sess',
              };
            },
          } as any);

          await run(method, model);

          await vi.waitFor(() => {
            expect(onPromptSuggestion).toHaveBeenCalledWith('Free some disk space');
          });
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(expect.stringContaining(expectedWarning));
        }
      );

      it.each(['doGenerate', 'doStream'] as const)(
        'warns when it arrives before the result in %s',
        async (method) => {
          const warn = vi.fn();
          const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
          const model = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: { logger } });
          vi.mocked(mockQuery).mockReturnValue({
            async *[Symbol.asyncIterator]() {
              yield { ...writesLost, lost: ['global_config'], transcript_session_ids: undefined };
              yield result;
            },
          } as any);

          await run(method, model);

          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('Session writes lost (ENOSPC) - Not saved: global_config')
          );
          expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Transcript sessions'));
        }
      );

      it('reports unknown losses and no session list when the arrays are empty', async () => {
        const warn = vi.fn();
        const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
        const model = new ClaudeCodeLanguageModel({ id: 'sonnet', settings: { logger } });
        vi.mocked(mockQuery).mockReturnValue({
          async *[Symbol.asyncIterator]() {
            yield { ...writesLost, lost: [], transcript_session_ids: [] };
            yield result;
          },
        } as any);

        await run('doGenerate', model);

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toMatch(
          /Session writes lost \(ENOSPC\) - Not saved: unknown$/
        );
      });
    });

    it('should accumulate thinking_tokens deltas into estimatedThinkingTokens in doStream finish metadata', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          // First thinking block: running total grows 40 -> 100
          yield {
            type: 'system',
            subtype: 'thinking_tokens',
            estimated_tokens: 40,
            estimated_tokens_delta: 40,
            session_id: 'thinking-session',
          };
          yield {
            type: 'system',
            subtype: 'thinking_tokens',
            estimated_tokens: 100,
            estimated_tokens_delta: 60,
            session_id: 'thinking-session',
          };
          // Second thinking block: per-block running total resets, so only
          // summing deltas yields the correct cross-block estimate (125).
          yield {
            type: 'system',
            subtype: 'thinking_tokens',
            estimated_tokens: 25,
            estimated_tokens_delta: 25,
            session_id: 'thinking-session',
          };
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Answer' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'thinking-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishChunk = chunks.find((c) => c.type === 'finish');
      expect(finishChunk.providerMetadata['claude-code'].estimatedThinkingTokens).toBe(125);
      // The estimate is not authoritative billed output tokens, so usage is untouched.
      expect(finishChunk.usage.outputTokens.reasoning).toBeUndefined();
    });

    it('should surface estimatedThinkingTokens in doGenerate providerMetadata', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'thinking_tokens',
            estimated_tokens: 100,
            estimated_tokens_delta: 100,
            session_id: 'gen-thinking-session',
          };
          yield {
            type: 'system',
            subtype: 'thinking_tokens',
            estimated_tokens: 150,
            estimated_tokens_delta: 50,
            session_id: 'gen-thinking-session',
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'gen-thinking-session',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      const metadata = result.providerMetadata?.['claude-code'] as Record<string, unknown>;
      expect(metadata.estimatedThinkingTokens).toBe(150);
      expect(result.usage.outputTokens.reasoning).toBeUndefined();
    });

    it('should include apiRetries and permissionDenials in the truncation-recovery finish metadata', async () => {
      // Long enough to pass the truncation-detection length threshold
      const longText = 'A'.repeat(600);
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system',
            subtype: 'api_retry',
            attempt: 1,
            max_retries: 3,
            retry_delay_ms: 1000,
            error_status: 529,
            error: 'overloaded',
            session_id: 'truncated-session',
          };
          yield {
            type: 'system',
            subtype: 'permission_denied',
            tool_name: 'Bash',
            tool_use_id: 'tool-1',
            decision_reason: 'Matched deny rule',
            session_id: 'truncated-session',
          };
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: longText }] },
          };
          throw new SyntaxError('Unexpected end of JSON input');
        },
      };

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const chunks: any[] = [];
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }

      const finishChunk = chunks.find((c) => c.type === 'finish');
      const metadata = finishChunk.providerMetadata['claude-code'];
      expect(metadata.truncated).toBe(true);
      expect(metadata.apiRetries).toBe(1);
      expect(metadata.permissionDenials).toEqual([
        expect.objectContaining({
          toolName: 'Bash',
          toolUseId: 'tool-1',
          reason: 'Matched deny rule',
        }),
      ]);
    });

    it('should stop the post-result drain after the first prompt_suggestion', async () => {
      const onPromptSuggestion = vi.fn();
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onPromptSuggestion } as any,
      });

      let yieldedAfterSuggestion = false;
      let generatorClosed = false;
      const mockResponse = (async function* () {
        try {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Done' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'bounded-drain-session',
            usage: { input_tokens: 10, output_tokens: 5 },
            total_cost_usd: 0.001,
            duration_ms: 500,
          };
          yield {
            type: 'prompt_suggestion',
            suggestion: 'Run the test suite next',
            session_id: 'bounded-drain-session',
          };
          yieldedAfterSuggestion = true;
          // Simulate a lingering CLI that never exits on its own.
          await new Promise(() => {});
        } finally {
          generatorClosed = true;
        }
      })();

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await modelWithCallback.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      });

      const reader = result.stream.getReader();
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }

      await vi.waitFor(() => {
        expect(onPromptSuggestion).toHaveBeenCalledWith('Run the test suite next');
        // The drain closes the SDK iterator after the (at most one per turn)
        // suggestion instead of holding the subprocess open indefinitely.
        expect(generatorClosed).toBe(true);
      });
      expect(yieldedAfterSuggestion).toBe(false);
    });

    it('should time out the post-result drain when no prompt_suggestion arrives', async () => {
      const debug = vi.fn();
      const logger: Logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const onPromptSuggestion = vi.fn();
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onPromptSuggestion, logger, verbose: true } as any,
      });

      const mockResponse = (async function* () {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Done' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'drain-timeout-session',
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
          duration_ms: 500,
        };
        // Lingering CLI: never emits a prompt_suggestion and never exits.
        await new Promise(() => {});
      })();

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      vi.useFakeTimers();
      try {
        const result = await modelWithCallback.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        });

        const reader = result.stream.getReader();
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }

        await vi.advanceTimersByTimeAsync(10_000);

        expect(onPromptSuggestion).not.toHaveBeenCalled();
        expect(debug).toHaveBeenCalledWith(
          expect.stringContaining('Post-result drain timed out; closing SDK iterator')
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('should time out the doGenerate post-result drain when no prompt_suggestion arrives', async () => {
      const debug = vi.fn();
      const logger: Logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const onPromptSuggestion = vi.fn();
      const modelWithCallback = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { onPromptSuggestion, logger, verbose: true } as any,
      });

      const mockResponse = (async function* () {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Done' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'gen-drain-timeout-session',
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
          duration_ms: 500,
        };
        // Lingering CLI: never emits a prompt_suggestion and never exits.
        await new Promise(() => {});
      })();

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      vi.useFakeTimers();
      try {
        const resultPromise = modelWithCallback.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        } as any);

        // Let doGenerate's microtask chain reach the drain and register its
        // timeout timer before advancing the fake clock.
        for (let i = 0; i < 50 && vi.getTimerCount() === 0; i++) {
          await Promise.resolve();
        }
        expect(vi.getTimerCount()).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await resultPromise;

        // generateText is unblocked by the bounded drain despite the wedged CLI.
        expect(result.content).toContainEqual(
          expect.objectContaining({ type: 'text', text: 'Done' })
        );
        expect(onPromptSuggestion).not.toHaveBeenCalled();
        expect(debug).toHaveBeenCalledWith(
          expect.stringContaining('Post-result drain timed out; closing SDK iterator')
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('should return doGenerate immediately at result when neither prompt suggestion nor raw SDK callback is set', async () => {
      let generatorClosed = false;
      const mockResponse = (async function* () {
        try {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Done' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'gen-no-drain-session',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
          // Lingering CLI after the result: must NOT block doGenerate.
          await new Promise(() => {});
        } finally {
          generatorClosed = true;
        }
      })();

      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      // No fake timers: this resolves immediately via break, or the test times out.
      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      expect(result.content).toContainEqual(
        expect.objectContaining({ type: 'text', text: 'Done' })
      );
      await vi.waitFor(() => expect(generatorClosed).toBe(true));
    });
  });

  describe('unsupported call option warnings', () => {
    const mockSimpleResponse = () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Hello' }] },
          };
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'warnings-session',
            usage: { input_tokens: 5, output_tokens: 2 },
          };
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);
    };

    it('should warn when AI SDK tools are provided', async () => {
      mockSimpleResponse();

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        tools: [
          {
            type: 'function',
            name: 'getWeather',
            description: 'Get the weather',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      } as any);

      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          type: 'unsupported',
          feature: 'tools',
          details: expect.stringContaining('createAiSdkMcpServer'),
        })
      );
      const toolsWarning = result.warnings.find(
        (w: any) => w.type === 'unsupported' && w.feature === 'tools'
      ) as any;
      expect(toolsWarning?.details).toContain('mcpServers');
    });

    it('should not warn when tools array is empty', async () => {
      mockSimpleResponse();

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        tools: [],
      } as any);

      expect(result.warnings).not.toContainEqual(
        expect.objectContaining({ type: 'unsupported', feature: 'tools' })
      );
    });

    it('should warn when toolChoice is set to a non-auto value', async () => {
      mockSimpleResponse();

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        toolChoice: { type: 'required' },
      } as any);

      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          type: 'unsupported',
          feature: 'toolChoice',
          details: expect.stringContaining("'required'"),
        })
      );
    });

    it('should warn when toolChoice requests a specific tool', async () => {
      mockSimpleResponse();

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        toolChoice: { type: 'tool', toolName: 'getWeather' },
      } as any);

      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          type: 'unsupported',
          feature: 'toolChoice',
        })
      );
    });

    it('should not warn when toolChoice is auto or unset', async () => {
      mockSimpleResponse();

      const autoResult = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        toolChoice: { type: 'auto' },
      } as any);

      expect(autoResult.warnings).not.toContainEqual(
        expect.objectContaining({ type: 'unsupported', feature: 'toolChoice' })
      );

      mockSimpleResponse();

      const unsetResult = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
      } as any);

      expect(unsetResult.warnings).not.toContainEqual(
        expect.objectContaining({ type: 'unsupported', feature: 'toolChoice' })
      );
    });

    it('should warn when maxOutputTokens is set', async () => {
      mockSimpleResponse();

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        maxOutputTokens: 1024,
      } as any);

      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          type: 'unsupported',
          feature: 'maxOutputTokens',
          details: expect.stringContaining('output token cap'),
        })
      );
    });

    it('should emit the warnings on the doStream stream-start event', async () => {
      mockSimpleResponse();

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Test' }] }],
        tools: [
          {
            type: 'function',
            name: 'getWeather',
            description: 'Get the weather',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
        toolChoice: { type: 'none' },
        maxOutputTokens: 256,
      } as any);

      const reader = result.stream.getReader();
      const { value: first } = await reader.read();
      await reader.cancel();

      expect(first).toMatchObject({ type: 'stream-start' });
      const warnings = (first as any).warnings;
      expect(warnings).toContainEqual(
        expect.objectContaining({ type: 'unsupported', feature: 'tools' })
      );
      expect(warnings).toContainEqual(
        expect.objectContaining({ type: 'unsupported', feature: 'toolChoice' })
      );
      expect(warnings).toContainEqual(
        expect.objectContaining({ type: 'unsupported', feature: 'maxOutputTokens' })
      );
    });
  });
});

describe('structured output hardening', () => {
  let model: ClaudeCodeLanguageModel;

  beforeEach(() => {
    vi.clearAllMocks();

    model = new ClaudeCodeLanguageModel({
      id: 'sonnet',
      settings: { logger: false },
    });
  });

  const successResult = (overrides: Record<string, unknown> = {}) => ({
    type: 'result',
    subtype: 'success',
    session_id: 'structured-hardening-session',
    usage: { input_tokens: 10, output_tokens: 5 },
    total_cost_usd: 0.001,
    duration_ms: 100,
    ...overrides,
  });

  describe('outputFormat schema sanitization', () => {
    it('strips format keywords and folds descriptions before passing the schema to query()', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield successResult({ structured_output: { email: 'a@b.co', createdAt: 'now' } });
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const schema = {
        type: 'object',
        properties: {
          email: { type: 'string', format: 'email' },
          createdAt: {
            type: 'string',
            format: 'date-time',
            description: 'Creation timestamp',
          },
          nested: {
            type: 'object',
            properties: {
              link: { type: 'string', format: 'uri' },
            },
          },
          code: { type: 'string', pattern: '^[A-Z]+$' },
        },
        required: ['email'],
      };

      await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema },
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as {
        options: { outputFormat?: { type: string; schema: Record<string, any> } };
      };
      expect(call.options?.outputFormat?.type).toBe('json_schema');
      const sentSchema = call.options!.outputFormat!.schema;
      expect(sentSchema.properties.email).toEqual({
        type: 'string',
        description: 'Expected format: email',
      });
      expect(sentSchema.properties.createdAt).toEqual({
        type: 'string',
        description: 'Creation timestamp (expected format: date-time)',
      });
      expect(sentSchema.properties.nested.properties.link).toEqual({
        type: 'string',
        description: 'Expected format: uri',
      });
      // pattern is real enforcement and must be passed through untouched
      expect(sentSchema.properties.code).toEqual({ type: 'string', pattern: '^[A-Z]+$' });
      expect(sentSchema.required).toEqual(['email']);
      // The user's schema object is not mutated
      expect(schema.properties.email).toEqual({ type: 'string', format: 'email' });
    });

    it('passes a format-free schema through by reference', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield successResult({ structured_output: { name: 'x' } });
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const schema = {
        type: 'object',
        properties: { name: { type: 'string' } },
      };

      await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema },
      } as any);

      const call = vi.mocked(mockQuery).mock.calls[0]?.[0] as {
        options: { outputFormat?: { schema: unknown } };
      };
      expect(call.options?.outputFormat?.schema).toBe(schema);
    });
  });

  describe('doGenerate missing structured_output handling', () => {
    it('recovers by parsing prose JSON when the result lacks structured_output', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: '{"name":"Alice","age":30}' }] },
          };
          yield successResult(); // no structured_output
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      const textPart = result.content.find((part) => part.type === 'text') as
        | { type: 'text'; text: string }
        | undefined;
      expect(textPart).toBeDefined();
      expect(JSON.parse(textPart!.text)).toEqual({ name: 'Alice', age: 30 });
      expect(result.finishReason.unified).toBe('stop');
    });

    it('recovers JSON from a fenced code block in the prose', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'text',
                  text: 'Here is the result:\n```json\n{"name":"Bob"}\n```\nDone.',
                },
              ],
            },
          };
          yield successResult(); // no structured_output
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      const textPart = result.content.find((part) => part.type === 'text') as
        | { type: 'text'; text: string }
        | undefined;
      expect(textPart).toBeDefined();
      expect(JSON.parse(textPart!.text)).toEqual({ name: 'Bob' });
    });

    it('treats scalar JSON prose (null, numbers) as unrecoverable and fails loudly', async () => {
      // 'null' parses as JSON but is not an object/array; letting it through
      // would just fail downstream with the opaque AI_NoObjectGeneratedError
      // this path exists to eliminate.
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'null' }] },
          };
          yield successResult(); // no structured_output
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const promise = model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      await expect(promise).rejects.toThrow(/structured_output/);
      await promise.catch((error: unknown) => {
        expect(APICallError.isInstance(error)).toBe(true);
        expect((error as APICallError).isRetryable).toBe(false);
      });
    });

    it('recovers JSON from the final assistant turn in multi-turn tool runs', async () => {
      // Earlier-turn chatter ('Let me check...') concatenated with the final
      // JSON does not parse as a whole; the final turn alone must be tried
      // (mirrors doStream, which resets its accumulator on user messages).
      const toolUseId = 'toolu_recovery_multiturn';
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'Let me check the data first.' },
                { type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: '/x' } },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                { type: 'tool_result', tool_use_id: toolUseId, name: 'Read', content: 'data' },
              ],
            },
          };
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: '{"name":"Eve"}' }] },
          };
          yield successResult(); // no structured_output
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      const textPart = result.content.find((part) => part.type === 'text') as
        | { type: 'text'; text: string }
        | undefined;
      expect(textPart).toBeDefined();
      expect(JSON.parse(textPart!.text)).toEqual({ name: 'Eve' });
    });

    it('throws a descriptive non-retryable APICallError when the prose is not JSON', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Sorry, I can only answer in plain language.' }],
            },
          };
          yield successResult(); // no structured_output
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const promise = model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      await expect(promise).rejects.toThrow(/structured_output/);
      await promise.catch((error: unknown) => {
        expect(APICallError.isInstance(error)).toBe(true);
        expect((error as APICallError).isRetryable).toBe(false);
        expect((error as APICallError).message).toContain('schema');
        expect((error as APICallError).message).toContain('README');
      });
    });

    it('reports a full context window when structured output is truncated', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: '{"name":' }] },
          };
          yield successResult({ stop_reason: 'model_context_window_exceeded' });
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as unknown as Query);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      });
      expect(result.finishReason).toEqual({
        unified: 'length',
        raw: 'model_context_window_exceeded',
      });
      expect(result.content).toContainEqual({ type: 'text', text: '{"name":' });
    });

    it('does not throw for non-stop finish reasons (preserves max-turns behavior)', async () => {
      const proseText = 'Partial answer before hitting the turn limit';
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: proseText }] },
          };
          yield successResult({ subtype: 'error_max_turns' });
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      expect(result.finishReason.unified).toBe('length');
      const textPart = result.content.find((part) => part.type === 'text') as
        | { type: 'text'; text: string }
        | undefined;
      expect(textPart?.text).toBe(proseText);
    });
  });

  describe('doStream missing structured_output handling', () => {
    const readAll = async (stream: ReadableStream<unknown>) => {
      const chunks: any[] = [];
      const reader = stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      return chunks;
    };

    it('recovers by parsing accumulated prose JSON when the result lacks structured_output', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Sure:\n```json\n{"name":"Carol"}\n```' }],
            },
          };
          yield successResult(); // no structured_output
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      const chunks = await readAll(result.stream);

      expect(chunks.some((c) => c.type === 'error')).toBe(false);
      const streamedText = chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.delta)
        .join('');
      expect(JSON.parse(streamedText)).toEqual({ name: 'Carol' });
      expect(chunks.find((c) => c.type === 'finish')).toMatchObject({
        finishReason: { unified: 'stop' },
      });
    });

    it('recovers the final object when prose preceded a tool call in streaming JSON mode', async () => {
      // Prose accumulated before a tool call must be discarded at the
      // user/tool-result boundary even though JSON mode never opens a text
      // part (textPartId stays undefined) - otherwise the recovery parses
      // "prose + JSON" and fails.
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'Let me look that up first.' },
                { type: 'tool_use', id: 'toolu_json_1', name: 'Read', input: { file: 'x' } },
              ],
            },
          };
          yield {
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu_json_1',
                  content: 'data',
                  is_error: false,
                },
              ],
            },
          };
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: '{"name":"Dave"}' }] },
          };
          yield successResult(); // no structured_output
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      const chunks = await readAll(result.stream);

      expect(chunks.some((c) => c.type === 'error')).toBe(false);
      const streamedText = chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.delta)
        .join('');
      expect(JSON.parse(streamedText)).toEqual({ name: 'Dave' });
    });

    it('emits a descriptive non-retryable error when the prose is not JSON', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'I cannot answer that as JSON, sorry.' }],
            },
          };
          yield successResult(); // no structured_output
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      const chunks = await readAll(result.stream);

      const errorChunk = chunks.find((c) => c.type === 'error');
      expect(errorChunk).toBeDefined();
      expect(APICallError.isInstance(errorChunk.error)).toBe(true);
      expect((errorChunk.error as APICallError).isRetryable).toBe(false);
      expect((errorChunk.error as APICallError).message).toContain('structured_output');
      expect((errorChunk.error as APICallError).message).toContain('README');
      // No finish event - the stream fails instead of delivering prose
      expect(chunks.some((c) => c.type === 'finish')).toBe(false);
    });

    it('treats scalar JSON prose as unrecoverable and emits the loud error', async () => {
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: '42' }] },
          };
          yield successResult(); // no structured_output
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      const chunks = await readAll(result.stream);

      const errorChunk = chunks.find((c) => c.type === 'error');
      expect(errorChunk).toBeDefined();
      expect(APICallError.isInstance(errorChunk.error)).toBe(true);
      expect((errorChunk.error as APICallError).isRetryable).toBe(false);
      expect(chunks.some((c) => c.type === 'finish')).toBe(false);
    });

    it('does not interfere when structured output was already streamed via input_json_delta (streamStructuredOutput)', async () => {
      const streamingModel = new ClaudeCodeLanguageModel({
        id: 'sonnet',
        settings: { streamStructuredOutput: true },
      });
      const mockResponse = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: '{"name":"Dave"}' },
            },
          };
          yield successResult(); // no structured_output on the result message
        },
      };
      vi.mocked(mockQuery).mockReturnValue(mockResponse as any);

      const result = await streamingModel.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Generate JSON' }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);

      const chunks = await readAll(result.stream);

      expect(chunks.some((c) => c.type === 'error')).toBe(false);
      const streamedText = chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => c.delta)
        .join('');
      expect(JSON.parse(streamedText)).toEqual({ name: 'Dave' });
      expect(chunks.find((c) => c.type === 'finish')).toBeDefined();
    });
  });
});

describe('promptExcerpt truncation on a code-point boundary', () => {
  const emoji = '\u{1F3AC}'; // two UTF-16 code units
  // 'Human: ' is 7 code units, so 192 'a' units put the emoji across indices 199..200.
  const straddlingPromptText = 'a'.repeat(192) + emoji.repeat(10);
  const expectedExcerpt = `Human: ${'a'.repeat(192)}`;
  const isWellFormed = (s: string): boolean =>
    Array.from(s).every((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return c < 0xd800 || c > 0xdfff;
    });
  const failingQuery = (err: Error) => ({
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(err),
    }),
  });

  const assertWellFormedExcerpt = (error: unknown) => {
    expect(APICallError.isInstance(error)).toBe(true);
    const apiError = error as APICallError;
    const metadata = getErrorMetadata(apiError);
    expect(metadata?.promptExcerpt).toBe(expectedExcerpt);
    expect(apiError.requestBodyValues).toEqual({ prompt: expectedExcerpt });
    expect(isWellFormed(metadata?.promptExcerpt ?? '')).toBe(true);
  };

  it.each([
    {
      label: 'billing_error assistant error',
      makeMock: () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'assistant',
            error: 'billing_error',
            message: { type: 'message', role: 'assistant', content: [] },
            session_id: 'excerpt-billing-session',
          };
          yield {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: ['billing failed'],
            session_id: 'excerpt-billing-session',
          };
        },
      }),
    },
    {
      label: 'timeout error',
      makeMock: () =>
        failingQuery(Object.assign(new Error('Request timeout'), { code: 'ETIMEDOUT' })),
    },
    {
      label: 'overloaded error',
      makeMock: () => failingQuery(new Error('API overloaded')),
    },
    {
      label: 'model_not_found error',
      makeMock: () => failingQuery(new Error('model_not_found: invalid')),
    },
    {
      label: 'general SDK error',
      makeMock: () => failingQuery(new Error('unexpected CLI failure')),
    },
  ])('does not split a surrogate pair in promptExcerpt on $label', async ({ makeMock }) => {
    const testModel = new ClaudeCodeLanguageModel({ id: 'sonnet' });
    vi.mocked(mockQuery).mockReturnValue(makeMock() as any);

    let caught: unknown;
    try {
      await testModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: straddlingPromptText }] }],
      } as any);
    } catch (error) {
      caught = error;
    }

    assertWellFormedExcerpt(caught);
  });

  it('does not split a surrogate pair in promptExcerpt when doGenerate misses structured_output', async () => {
    const testModel = new ClaudeCodeLanguageModel({ id: 'sonnet' });
    vi.mocked(mockQuery).mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Not JSON at all.' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'missing-so-gen',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    } as any);

    let caught: unknown;
    try {
      await testModel.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: straddlingPromptText }] }],
        responseFormat: { type: 'json', schema: { type: 'object' } },
      } as any);
    } catch (error) {
      caught = error;
    }

    assertWellFormedExcerpt(caught);
  });

  it('does not split a surrogate pair in promptExcerpt when doStream misses structured_output', async () => {
    const testModel = new ClaudeCodeLanguageModel({ id: 'sonnet' });
    vi.mocked(mockQuery).mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Not JSON at all.' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'missing-so-stream',
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    } as any);

    const result = await testModel.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: straddlingPromptText }] }],
      responseFormat: { type: 'json', schema: { type: 'object' } },
    } as any);

    const reader = result.stream.getReader();
    const chunks: any[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    const errorChunk = chunks.find((c) => c.type === 'error');
    expect(errorChunk).toBeDefined();
    assertWellFormedExcerpt(errorChunk.error);
  });
});

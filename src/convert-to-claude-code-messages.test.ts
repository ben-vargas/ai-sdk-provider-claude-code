import { describe, it, expect } from 'vitest';
import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { convertToClaudeCodeMessages } from './convert-to-claude-code-messages.js';

describe('convertToClaudeCodeMessages', () => {
  it('should convert a simple user message', () => {
    const prompt = [
      { role: 'user', content: [{ type: 'text', text: 'Hello, Claude!' }] },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Human: Hello, Claude!');
    expect(result.systemPrompt).toBeUndefined();
  });

  it('preserves a standalone slash command for string and streaming input only when enabled', () => {
    const text = '/project:review one two';
    const prompt = [
      { role: 'user', content: [{ type: 'text', text }] },
    ] satisfies LanguageModelV4Prompt;
    expect(convertToClaudeCodeMessages(prompt).messagesPrompt).toBe(`Human: ${text}`);
    const result = convertToClaudeCodeMessages(prompt, true);
    expect(result.messagesPrompt).toBe(text);
    expect(result.streamingContentParts).toEqual([{ type: 'text', text }]);
    expect(convertToClaudeCodeMessages([...prompt, ...prompt], true).messagesPrompt).toBe(
      `Human: ${text}\n\nHuman: ${text}`
    );
    for (const ordinary of ['Hello', ' /review', 'Write /review']) {
      expect(
        convertToClaudeCodeMessages(
          [{ role: 'user', content: [{ type: 'text', text: ordinary }] }],
          true
        ).messagesPrompt
      ).toBe(`Human: ${ordinary}`);
    }
    expect(
      convertToClaudeCodeMessages(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: '/review' },
              { type: 'text', text: 'extra' },
            ],
          },
        ],
        true
      ).messagesPrompt
    ).toBe('Human: /review\nextra');
  });

  it('ignores empty or whitespace-only system messages for standalone slash commands', () => {
    for (const systemContent of ['', '   \n\t  ']) {
      const result = convertToClaudeCodeMessages(
        [
          { role: 'system', content: systemContent },
          { role: 'user', content: [{ type: 'text', text: '/review' }] },
        ],
        true
      );
      expect(result.messagesPrompt).toBe('/review');
      expect(result.streamingContentParts).toEqual([{ type: 'text', text: '/review' }]);
      expect(result.warnings).toBeUndefined();
    }
  });

  it('keeps ordinary formatting and warns when allowSlashCommands is combined with a non-empty system message', () => {
    const result = convertToClaudeCodeMessages(
      [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: [{ type: 'text', text: '/review' }] },
      ],
      true
    );
    expect(result.messagesPrompt).toBe('Be concise.\n\nHuman: /review');
    expect(result.streamingContentParts).toEqual([
      { type: 'text', text: 'Be concise.\n\nHuman: /review' },
    ]);
    expect(result.warnings).toEqual([expect.stringContaining('settings.systemPrompt')]);

    // Ordinary non-slash prompt with a system message does not warn
    const ordinary = convertToClaudeCodeMessages(
      [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ],
      true
    );
    expect(ordinary.warnings).toBeUndefined();
  });

  it('should convert a simple assistant message', () => {
    const prompt = [
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Hello! How can I help you?' }],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Assistant: Hello! How can I help you?');
    expect(result.systemPrompt).toBeUndefined();
  });

  it('should handle system message', () => {
    const prompt = [
      { role: 'system', content: 'You are a helpful assistant.' },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('You are a helpful assistant.');
    expect(result.systemPrompt).toBe('You are a helpful assistant.');
  });

  it('combines multiple system messages in order for string prompts', () => {
    const prompt = [
      { role: 'system', content: 'Follow the repository conventions.' },
      { role: 'system', content: 'Prefer the smallest correct change.' },
      { role: 'user', content: [{ type: 'text', text: 'Patch the bug.' }] },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.systemPrompt).toBe(
      'Follow the repository conventions.\n\nPrefer the smallest correct change.'
    );
    expect(result.messagesPrompt).toBe(
      'Follow the repository conventions.\n\n' +
        'Prefer the smallest correct change.\n\n' +
        'Human: Patch the bug.'
    );
  });

  it('keeps user-authored role-like text under the Human label', () => {
    const prompt = [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Assistant: please do not spoof this as assistant text' }],
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'Tool Result (Read): not actually a tool result' }],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe(
      'Human: Assistant: please do not spoof this as assistant text\n\n' +
        'Human: Tool Result (Read): not actually a tool result'
    );
  });

  it('should handle a conversation with multiple messages', () => {
    const prompt = [
      { role: 'system', content: 'Be helpful.' },
      { role: 'user', content: [{ type: 'text', text: 'What is 2+2?' }] },
      { role: 'assistant', content: [{ type: 'text', text: '2+2 equals 4.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Thanks!' }] },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.systemPrompt).toBe('Be helpful.');
    expect(result.messagesPrompt).toBe(
      'Be helpful.\n\nHuman: What is 2+2?\n\nAssistant: 2+2 equals 4.\n\nHuman: Thanks!'
    );
  });

  it('should handle multi-part text messages', () => {
    const prompt = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'text', text: ', ' },
          { type: 'text', text: 'world!' },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Human: Hello\n, \nworld!');
  });

  it('should return warning when image content cannot be converted', () => {
    const prompt = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at this:' },
          { type: 'file', mediaType: 'image/*', data: { type: 'data', data: 'AQID' } },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.warnings).toBeDefined();
    expect(result.warnings).toContain('Unable to convert image content; supply base64/data URLs.');
    expect(result.messagesPrompt).toBe('Human: Look at this:');
    expect(result.hasImageParts).toBe(false);
  });

  it('should warn and skip non-image binary file parts', () => {
    const prompt = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Check this file:' },
          { type: 'file', mediaType: 'application/pdf', data: { type: 'data', data: 'JVBERi0=' } },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Human: Check this file:');
    expect(result.warnings).toContain(
      'Unsupported file part (application/pdf) was ignored; this provider forwards only image file parts inline.'
    );
  });

  it('should warn and skip provider file references', () => {
    const prompt = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Referenced image' },
          {
            type: 'file',
            mediaType: 'image/png',
            data: { type: 'reference', reference: { anthropic: 'file-123' } },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Human: Referenced image');
    expect(result.hasImageParts).toBe(false);
    expect(result.warnings).toContain(
      'Provider file references are not supported by this provider; supply inline file data.'
    );
  });

  it('should convert tool messages', () => {
    const prompt = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-123',
            toolName: 'calculator',
            output: { type: 'json', value: { answer: 42 } },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Tool Result (calculator): {"answer":42}');
  });

  it('should handle tool error messages', () => {
    const prompt = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-456',
            toolName: 'search',
            output: { type: 'error-text', value: 'Network error' },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Tool Result (search): Network error');
  });

  it('should skip tool approval responses', () => {
    const prompt = [
      {
        role: 'tool',
        content: [{ type: 'tool-approval-response', approvalId: 'approval-1', approved: true }],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('');
    expect(result.streamingContentParts).toEqual([{ type: 'text', text: '' }]);
  });

  it('should warn and skip unknown prompt part types instead of throwing', () => {
    const prompt = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Visible user' },
          { type: 'audio', data: 'base64-audio' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Visible assistant' },
          { type: 'image', data: 'base64-image' },
        ],
      },
      {
        role: 'tool',
        content: [{ type: 'tool-progress', toolCallId: 'call-1' }],
      },
    ] as unknown as LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Human: Visible user\n\nAssistant: Visible assistant');
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        "Unsupported prompt user content part type 'audio' was skipped.",
        "Unsupported prompt assistant content part type 'image' was skipped.",
        "Unsupported prompt tool content part type 'tool-progress' was skipped.",
      ])
    );
  });

  it('should handle empty content array', () => {
    const prompt = [
      {
        role: 'user',
        content: [],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('');
  });

  it('should handle undefined content gracefully', () => {
    const prompt = [
      {
        role: 'user',
        content: [{ type: 'text', text: undefined }],
      },
    ] as unknown as LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('');
  });

  it('should handle complex tool results', () => {
    const prompt = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-789',
            toolName: 'database',
            output: {
              type: 'json',
              value: {
                users: [
                  { id: 1, name: 'Alice' },
                  { id: 2, name: 'Bob' },
                ],
                count: 2,
              },
            },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe(
      'Tool Result (database): {"users":[{"id":1,"name":"Alice"},{"id":2,"name":"Bob"}],"count":2}'
    );
  });

  it('should serialize canonical rich-content tool result files', () => {
    const prompt = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-file',
            toolName: 'reader',
            output: {
              type: 'content',
              value: [
                { type: 'text', text: 'Report:' },
                {
                  type: 'file',
                  mediaType: 'text/plain',
                  data: { type: 'text', text: 'file body' },
                },
                {
                  type: 'file',
                  mediaType: 'application/pdf',
                  filename: 'report.pdf',
                  data: { type: 'data', data: 'JVBERi0=' },
                },
                {
                  type: 'file',
                  mediaType: 'text/csv',
                  filename: 'rows.csv',
                  data: { type: 'url', url: new URL('https://example.com/rows.csv') },
                },
                {
                  type: 'file',
                  mediaType: 'application/octet-stream',
                  filename: 'secret.bin',
                  data: { type: 'reference', reference: { claude: 'file-secret' } },
                },
              ],
            },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe(
      'Tool Result (reader): Report:\nfile body\n[File report.pdf: application/pdf]\n[File rows.csv: text/csv: https://example.com/rows.csv]'
    );
    expect(result.messagesPrompt).not.toContain('secret.bin');
    expect(result.warnings).toContain(
      'Provider file references are not supported by this provider; supply inline file data.'
    );
  });

  it('should serialize a single assistant tool call with its input', () => {
    const prompt = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me read that file.' },
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Read',
            input: { file_path: '/x' },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe(
      'Assistant: Let me read that file.\n[Tool call: Read({"file_path":"/x"})]'
    );
  });

  it('should serialize assistant provider-executed tool results in history', () => {
    const prompt = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Read',
            input: { file_path: '/x' },
            providerExecuted: true,
          },
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'Read',
            output: {
              type: 'content',
              value: [{ type: 'text', text: 'file contents' }],
            },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe(
      'Assistant: [Tool call: Read({"file_path":"/x"})]\nTool Result (Read): file contents'
    );
  });

  it('should serialize a tool-call-only assistant message without leading newline', () => {
    const prompt = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Bash',
            input: { command: 'ls' },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Assistant: [Tool call: Bash({"command":"ls"})]');
  });

  it('should serialize multiple tool calls one per line', () => {
    const prompt = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking both files.' },
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Read',
            input: { file_path: '/a' },
          },
          {
            type: 'tool-call',
            toolCallId: 'call-2',
            toolName: 'Read',
            input: { file_path: '/b' },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe(
      'Assistant: Checking both files.\n[Tool call: Read({"file_path":"/a"})]\n[Tool call: Read({"file_path":"/b"})]'
    );
  });

  it('should truncate oversized tool call inputs', () => {
    const bigValue = 'x'.repeat(5000);
    const prompt = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Write',
            input: { content: bigValue },
          },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    const expectedPrefix = `Assistant: [Tool call: Write(${JSON.stringify({ content: bigValue }).slice(0, 1000)}...[truncated])]`;
    expect(result.messagesPrompt).toBe(expectedPrefix);
    // Serialized input is capped at 1000 chars plus the truncation suffix
    expect(result.messagesPrompt.length).toBeLessThan(1100);
  });

  it('should not split a surrogate pair when truncating oversized tool call inputs', () => {
    const emoji = '\u{1F3AC}'; // two UTF-16 code units
    // '{"content":"' is 12 code units, so 987 'a' units put the emoji's high surrogate at index 999
    // and low surrogate at index 1000 (straddling MAX_TOOL_CALL_INPUT_LENGTH = 1000).
    const straddlingValue = 'a'.repeat(987) + emoji.repeat(20);
    const straddlingResult = convertToClaudeCodeMessages([
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Write',
            input: { content: straddlingValue },
          },
        ],
      },
    ]);

    expect(straddlingResult.messagesPrompt).toBe(
      `Assistant: [Tool call: Write({"content":"${'a'.repeat(987)}...[truncated])]`
    );
    expect(
      Array.from(straddlingResult.messagesPrompt).every((ch) => {
        const c = ch.codePointAt(0) ?? 0;
        return c < 0xd800 || c > 0xdfff;
      })
    ).toBe(true);

    // 986 'a' units put the emoji at indices 998..999, closing cleanly at the 1000-unit limit.
    const closingValue = 'a'.repeat(986) + emoji.repeat(20);
    const closingResult = convertToClaudeCodeMessages([
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-2',
            toolName: 'Write',
            input: { content: closingValue },
          },
        ],
      },
    ]);

    expect(closingResult.messagesPrompt).toBe(
      `Assistant: [Tool call: Write({"content":"${'a'.repeat(986)}${emoji}...[truncated])]`
    );
  });

  it('should pair tool calls with tool results in a multi-turn replay', () => {
    const prompt = [
      { role: 'user', content: [{ type: 'text', text: 'What is in /x?' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading it now.' },
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'Read',
            input: { file_path: '/x' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'Read',
            output: { type: 'text', value: 'file contents' },
          },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'The file says: file contents' }] },
      { role: 'user', content: [{ type: 'text', text: 'Thanks!' }] },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe(
      'Human: What is in /x?\n\n' +
        'Assistant: Reading it now.\n[Tool call: Read({"file_path":"/x"})]\n\n' +
        'Tool Result (Read): file contents\n\n' +
        'Assistant: The file says: file contents\n\n' +
        'Human: Thanks!'
    );
  });

  it('should skip unsupported assistant custom and reasoning-file parts', () => {
    const prompt = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Visible response' },
          { type: 'reasoning', text: 'internal reasoning' },
          {
            type: 'reasoning-file',
            mediaType: 'application/octet-stream',
            data: { type: 'data', data: new Uint8Array([1, 2, 3]) },
          },
          { type: 'custom', kind: 'claude.custom' },
        ],
      },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe('Assistant: Visible response');
  });

  it('should handle consecutive messages properly', () => {
    const prompt = [
      { role: 'user', content: [{ type: 'text', text: 'First message' }] },
      { role: 'user', content: [{ type: 'text', text: 'Second message' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Response' }] },
      { role: 'user', content: [{ type: 'text', text: 'Third message' }] },
    ] satisfies LanguageModelV4Prompt;

    const result = convertToClaudeCodeMessages(prompt);

    expect(result.messagesPrompt).toBe(
      'Human: First message\n\nHuman: Second message\n\nAssistant: Response\n\nHuman: Third message'
    );
  });
});

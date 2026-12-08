import { describe, it, expect } from 'vitest';
import { convertToClaudeCodeMessages } from './convert-to-claude-code-messages.js';
import type { ModelMessage } from 'ai';

describe('convertToClaudeCodeMessages', () => {
  it('should convert a simple user message', () => {
    const result = convertToClaudeCodeMessages([
      { role: 'user', content: 'Hello, Claude!' },
    ] as ModelMessage[]);

    expect(result.messagesPrompt).toBe('Human: Hello, Claude!');
    expect(result.systemPrompt).toBeUndefined();
  });

  it('preserves a standalone slash command for string and streaming input only when enabled', () => {
    const text = '/project:review one two';
    for (const prompt of [
      [{ role: 'user', content: text }] as ModelMessage[],
      [{ role: 'user', content: [{ type: 'text', text }] }] as ModelMessage[],
    ]) {
      expect(convertToClaudeCodeMessages(prompt).messagesPrompt).toBe(`Human: ${text}`);
      const result = convertToClaudeCodeMessages(prompt, true);
      expect(result.messagesPrompt).toBe(text);
      expect(result.streamingContentParts).toEqual([{ type: 'text', text }]);
      expect(convertToClaudeCodeMessages([...prompt, ...prompt], true).messagesPrompt).toBe(
        `Human: ${text}\n\nHuman: ${text}`
      );
    }
    for (const ordinary of ['Hello', ' /review', 'Write /review']) {
      expect(
        convertToClaudeCodeMessages(
          [{ role: 'user', content: [{ type: 'text', text: ordinary }] }] as ModelMessage[],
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
        ] as ModelMessage[],
        true
      ).messagesPrompt
    ).toBe('Human: /review\nextra');
  });

  it('ignores empty or whitespace-only system messages for standalone slash commands', () => {
    for (const systemContent of ['', '   \n\t  ']) {
      for (const userMsg of [
        { role: 'user', content: '/review' },
        { role: 'user', content: [{ type: 'text', text: '/review' }] },
      ] as ModelMessage[]) {
        const result = convertToClaudeCodeMessages(
          [{ role: 'system', content: systemContent } as ModelMessage, userMsg],
          true
        );
        expect(result.messagesPrompt).toBe('/review');
        expect(result.streamingContentParts).toEqual([{ type: 'text', text: '/review' }]);
        expect(result.warnings).toBeUndefined();
      }
    }
  });

  it('keeps ordinary formatting and warns when allowSlashCommands is combined with a non-empty system message', () => {
    for (const userMsg of [
      { role: 'user', content: '/review' },
      { role: 'user', content: [{ type: 'text', text: '/review' }] },
    ] as ModelMessage[]) {
      const result = convertToClaudeCodeMessages(
        [{ role: 'system', content: 'Be concise.' } as ModelMessage, userMsg],
        true
      );
      expect(result.messagesPrompt).toBe('Be concise.\n\nHuman: /review');
      expect(result.streamingContentParts).toEqual([
        { type: 'text', text: 'Be concise.\n\nHuman: /review' },
      ]);
      expect(result.warnings).toEqual([expect.stringContaining('settings.systemPrompt')]);
    }

    // Ordinary non-slash prompt with a system message does not warn
    const ordinary = convertToClaudeCodeMessages(
      [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ] as ModelMessage[],
      true
    );
    expect(ordinary.warnings).toBeUndefined();
  });

  it('should convert a simple assistant message', () => {
    const result = convertToClaudeCodeMessages([
      { role: 'assistant', content: 'Hello! How can I help you?' },
    ] as ModelMessage[]);

    expect(result.messagesPrompt).toBe('Assistant: Hello! How can I help you?');
    expect(result.systemPrompt).toBeUndefined();
  });

  it('should handle system message', () => {
    const result = convertToClaudeCodeMessages([
      { role: 'system', content: 'You are a helpful assistant.' },
    ] as ModelMessage[]);

    expect(result.messagesPrompt).toBe('You are a helpful assistant.');
    expect(result.systemPrompt).toBe('You are a helpful assistant.');
  });

  it('should handle a conversation with multiple messages', () => {
    const result = convertToClaudeCodeMessages([
      { role: 'system', content: 'Be helpful.' },
      { role: 'user', content: 'What is 2+2?' },
      { role: 'assistant', content: '2+2 equals 4.' },
      { role: 'user', content: 'Thanks!' },
    ] as ModelMessage[]);

    expect(result.systemPrompt).toBe('Be helpful.');
    expect(result.messagesPrompt).toBe(
      'Be helpful.\n\nHuman: What is 2+2?\n\nAssistant: 2+2 equals 4.\n\nHuman: Thanks!'
    );
  });

  it('should handle multi-part text messages', () => {
    const result = convertToClaudeCodeMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'text', text: ', ' },
          { type: 'text', text: 'world!' },
        ],
      },
    ] as ModelMessage[]);

    expect(result.messagesPrompt).toBe('Human: Hello\n, \nworld!');
  });

  it('should return warning when image content cannot be converted', () => {
    const result = convertToClaudeCodeMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at this:' },
          { type: 'image', image: new Uint8Array([1, 2, 3]) },
        ],
      },
    ] as ModelMessage[]);

    expect(result.warnings).toBeDefined();
    expect(result.warnings).toContain('Unable to convert image content; supply base64/data URLs.');
    expect(result.messagesPrompt).toBe('Human: Look at this:');
    expect(result.hasImageParts).toBe(false);
  });

  it('should handle unknown content types gracefully', () => {
    const result = convertToClaudeCodeMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Check this file:' },
          { type: 'file', data: 'data:text/plain;base64,AQID', mimeType: 'text/plain' },
        ],
      },
    ] as any);

    // Unknown content types are filtered out
    expect(result.messagesPrompt).toBe('Human: Check this file:');
  });

  it('should convert tool messages', () => {
    const result = convertToClaudeCodeMessages([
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
    ] as any);

    expect(result.messagesPrompt).toBe('Tool Result (calculator): {"answer":42}');
  });

  it('should handle tool error messages', () => {
    const result = convertToClaudeCodeMessages([
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-456',
            toolName: 'search',
            output: { type: 'text', value: 'Network error' },
          },
        ],
      },
    ] as any);

    expect(result.messagesPrompt).toBe('Tool Result (search): Network error');
  });

  it('should handle empty content array', () => {
    const result = convertToClaudeCodeMessages([
      {
        role: 'user',
        content: [],
      },
    ] as ModelMessage[]);

    expect(result.messagesPrompt).toBe('');
  });

  it('should handle undefined content gracefully', () => {
    const result = convertToClaudeCodeMessages([
      {
        role: 'user',
        content: [{ type: 'text', text: undefined as any }],
      },
    ] as ModelMessage[]);

    expect(result.messagesPrompt).toBe('');
  });

  it('should handle complex tool results', () => {
    const result = convertToClaudeCodeMessages([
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
    ] as any);

    expect(result.messagesPrompt).toBe(
      'Tool Result (database): {"users":[{"id":1,"name":"Alice"},{"id":2,"name":"Bob"}],"count":2}'
    );
  });

  it('should serialize a single assistant tool call with its input', () => {
    const result = convertToClaudeCodeMessages([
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
    ] as any);

    expect(result.messagesPrompt).toBe(
      'Assistant: Let me read that file.\n[Tool call: Read({"file_path":"/x"})]'
    );
  });

  it('should serialize a tool-call-only assistant message without leading newline', () => {
    const result = convertToClaudeCodeMessages([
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
    ] as any);

    expect(result.messagesPrompt).toBe('Assistant: [Tool call: Bash({"command":"ls"})]');
  });

  it('should serialize multiple tool calls one per line', () => {
    const result = convertToClaudeCodeMessages([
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
    ] as any);

    expect(result.messagesPrompt).toBe(
      'Assistant: Checking both files.\n[Tool call: Read({"file_path":"/a"})]\n[Tool call: Read({"file_path":"/b"})]'
    );
  });

  it('should truncate oversized tool call inputs', () => {
    const bigValue = 'x'.repeat(5000);
    const result = convertToClaudeCodeMessages([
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
    ] as any);

    const expectedPrefix = `Assistant: [Tool call: Write(${JSON.stringify({ content: bigValue }).slice(0, 1000)}...[truncated])]`;
    expect(result.messagesPrompt).toBe(expectedPrefix);
    // Serialized input is capped at 1000 chars plus the truncation suffix
    expect(result.messagesPrompt.length).toBeLessThan(1100);
  });

  it('should pair tool calls with tool results in a multi-turn replay', () => {
    const result = convertToClaudeCodeMessages([
      { role: 'user', content: 'What is in /x?' },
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
      { role: 'assistant', content: 'The file says: file contents' },
      { role: 'user', content: 'Thanks!' },
    ] as any);

    expect(result.messagesPrompt).toBe(
      'Human: What is in /x?\n\n' +
        'Assistant: Reading it now.\n[Tool call: Read({"file_path":"/x"})]\n\n' +
        'Tool Result (Read): file contents\n\n' +
        'Assistant: The file says: file contents\n\n' +
        'Human: Thanks!'
    );
  });

  it('should handle consecutive messages properly', () => {
    const result = convertToClaudeCodeMessages([
      { role: 'user', content: 'First message' },
      { role: 'user', content: 'Second message' },
      { role: 'assistant', content: 'Response' },
      { role: 'user', content: 'Third message' },
    ] as ModelMessage[]);

    expect(result.messagesPrompt).toBe(
      'Human: First message\n\nHuman: Second message\n\nAssistant: Response\n\nHuman: Third message'
    );
  });
});

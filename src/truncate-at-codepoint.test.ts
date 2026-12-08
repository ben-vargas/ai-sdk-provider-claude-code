import { describe, expect, it } from 'vitest';
import { createClaudeCode } from './claude-code-provider.js';
import { sliceUnitsWellFormed } from './truncate-at-codepoint.js';

const EMOJI = '\u{1F3AC}'; // two UTF-16 code units
/** `start` filler units, then emoji: the first high surrogate sits at index `start`. */
const emojiFrom = (start: number): string => 'a'.repeat(start) + EMOJI.repeat(1000);

/** True when `s` contains no lone surrogate (ES2024 `isWellFormed`, inlined for the repo's ES2022 lib). */
const isWellFormed = (s: string): boolean =>
  Array.from(s).every((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c < 0xd800 || c > 0xdfff;
  });

describe('sliceUnitsWellFormed', () => {
  it('backs off when the cut would split a surrogate pair', () => {
    expect(sliceUnitsWellFormed(`ab${EMOJI}c`, 3)).toBe('ab');
  });

  it('does not back off when the last kept unit closes a pair', () => {
    expect(sliceUnitsWellFormed(`a${EMOJI}c`, 3)).toBe(`a${EMOJI}`);
  });

  it('returns the value unchanged when it already fits', () => {
    expect(sliceUnitsWellFormed(`ab${EMOJI}`, 4)).toBe(`ab${EMOJI}`);
  });
});

describe('tool result truncation on a code-point boundary', () => {
  const model = createClaudeCode()('sonnet') as unknown as {
    buildToolResultPart(
      toolCallId: string,
      toolName: string,
      result: unknown,
      isError: boolean
    ): { result: unknown };
  };

  it.each([9998, 9999, 10000])(
    'string result, first emoji at index %i: well-formed and counts the dropped units',
    (start) => {
      const value = emojiFrom(start);
      const kept = sliceUnitsWellFormed(value, 10000);
      const { result } = model.buildToolResultPart('t1', 'Bash', value, false);
      expect(result).toBe(`${kept}\n...[truncated ${value.length - kept.length} chars]`);
      expect(isWellFormed(result as string)).toBe(true);
    }
  );

  it('array and object results: the largest string is cut on a code-point boundary', () => {
    const value = emojiFrom(9999);
    const expected = `${sliceUnitsWellFormed(value, 10000)}\n...[truncated ${value.length - 9999} chars]`;
    const array = model.buildToolResultPart('t1', 'Bash', ['head', value], false);
    expect((array.result as string[])[1]).toBe(expected);
    const object = model.buildToolResultPart('t1', 'Bash', { stdout: value }, false);
    expect((object.result as { stdout: string }).stdout).toBe(expected);
  });
});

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

  it('returns an empty string for non-positive, NaN, or -Infinity limits', () => {
    expect(sliceUnitsWellFormed(`ab${EMOJI}`, 0)).toBe('');
    expect(sliceUnitsWellFormed(`ab${EMOJI}`, -1)).toBe('');
    expect(sliceUnitsWellFormed(`ab${EMOJI}`, -10)).toBe('');
    expect(sliceUnitsWellFormed(`ab${EMOJI}`, Number.NaN)).toBe('');
    expect(sliceUnitsWellFormed(`ab${EMOJI}`, Number.NEGATIVE_INFINITY)).toBe('');
  });

  it('handles Infinity, fractional limits, and max = 1 boundaries', () => {
    expect(sliceUnitsWellFormed(`ab${EMOJI}c`, Number.POSITIVE_INFINITY)).toBe(`ab${EMOJI}c`);
    expect(sliceUnitsWellFormed(`ab${EMOJI}c`, 3.9)).toBe('ab');
    expect(sliceUnitsWellFormed(`${EMOJI}a`, 1)).toBe('');
    expect(sliceUnitsWellFormed(`a${EMOJI}`, 1)).toBe('a');
  });
});

describe('tool result truncation on a code-point boundary', () => {
  const model = createClaudeCode()('sonnet') as unknown as {
    buildToolResultPart(
      toolCallId: string,
      toolName: string,
      result: unknown,
      isError: boolean,
      parentToolCallId: string | null | undefined
    ): {
      result: unknown;
      providerMetadata?: {
        'claude-code'?: {
          rawResult: string;
          rawResultTruncated: boolean;
          parentToolCallId: string | null;
        };
      };
    };
  };

  it.each([
    { start: 9998, expectedKept: `${'a'.repeat(9998)}${EMOJI}`, keptUnits: 10000 },
    { start: 9999, expectedKept: 'a'.repeat(9999), keptUnits: 9999 },
    { start: 10000, expectedKept: 'a'.repeat(10000), keptUnits: 10000 },
  ])(
    'string result, first emoji at index $start: well-formed and counts the dropped units',
    ({ start, expectedKept, keptUnits }) => {
      const value = emojiFrom(start);
      const expected = `${expectedKept}\n...[truncated ${value.length - keptUnits} chars]`;
      const part = model.buildToolResultPart('t1', 'Bash', value, false, null);

      expect(part.result).toBe(expected);
      expect(isWellFormed(part.result as string)).toBe(true);
      expect(part.providerMetadata?.['claude-code']).toEqual({
        rawResult: expected,
        rawResultTruncated: true,
        parentToolCallId: null,
      });
      expect(isWellFormed(part.providerMetadata?.['claude-code']?.rawResult ?? '')).toBe(true);
    }
  );

  it('array and object results: largest string and rawResult are cut on a code-point boundary', () => {
    const value = emojiFrom(9999);
    const expected = `${'a'.repeat(9999)}\n...[truncated ${value.length - 9999} chars]`;

    const arrayPart = model.buildToolResultPart('t1', 'Bash', ['head', value], false, null);
    expect((arrayPart.result as string[])[1]).toBe(expected);
    expect(isWellFormed((arrayPart.result as string[])[1])).toBe(true);
    const arrayRaw = arrayPart.providerMetadata?.['claude-code']?.rawResult;
    expect(typeof arrayRaw).toBe('string');
    expect(arrayRaw?.length).toBeGreaterThan(10000);
    expect(arrayPart.providerMetadata?.['claude-code']?.rawResultTruncated).toBe(true);
    expect(isWellFormed(arrayRaw as string)).toBe(true);

    const objectPart = model.buildToolResultPart('t1', 'Bash', { stdout: value }, false, null);
    expect((objectPart.result as { stdout: string }).stdout).toBe(expected);
    expect(isWellFormed((objectPart.result as { stdout: string }).stdout)).toBe(true);
    const objectRaw = objectPart.providerMetadata?.['claude-code']?.rawResult;
    expect(typeof objectRaw).toBe('string');
    expect(objectRaw?.length).toBeGreaterThan(10000);
    expect(objectPart.providerMetadata?.['claude-code']?.rawResultTruncated).toBe(true);
    expect(isWellFormed(objectRaw as string)).toBe(true);

    // '{"stdout":"' is 11 code units, so 9988 'a' units place the emoji across indices 9999..10000
    // in the JSON-serialized rawResult string itself.
    const rawStraddlingValue = emojiFrom(9988);
    const rawStraddlingPart = model.buildToolResultPart(
      't2',
      'Bash',
      { stdout: rawStraddlingValue },
      false,
      null
    );
    const rawJson = JSON.stringify({ stdout: rawStraddlingValue });
    const expectedRaw = `{"stdout":"${'a'.repeat(9988)}\n...[truncated ${rawJson.length - 9999} chars]`;
    expect(rawStraddlingPart.providerMetadata?.['claude-code']?.rawResult).toBe(expectedRaw);
    expect(isWellFormed(rawStraddlingPart.providerMetadata?.['claude-code']?.rawResult ?? '')).toBe(
      true
    );
  });
});

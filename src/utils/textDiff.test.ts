import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { diffRange } from './textDiff';

describe('diffRange', () => {
  it('turns the first text into the second', () => {
    const text = fc.string({ unit: fc.constantFrom('a', 'b', '\n') });
    fc.assert(
      fc.property(text, text, (before, after) => {
        const { from, to, insert } = diffRange(before, after);
        expect(before.slice(0, from) + insert + before.slice(to)).toBe(after);
      }),
    );
  });

  it('touches only the part that differs', () => {
    expect(diffRange('one two three', 'one 2 three')).toEqual({ from: 4, to: 7, insert: '2' });
  });
});

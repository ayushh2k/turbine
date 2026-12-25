import { describe, expect, it } from 'vitest';
import { stripAnsi } from './ansi';

describe('stripAnsi', () => {
  it.each([
    ['colours', '\x1b[1;31mERROR\x1b[0m x', 'ERROR x'],
    ['private modes and cursor moves', '\x1b[?25lwait\x1b[2K\x1b[1Gdone', 'waitdone'],
    ['a title ended by BEL', '\x1b]0;my title\x07text', 'text'],
    ['a link ended by ST', '\x1b]8;;https://a.b\x1b\\link\x1b]8;;\x1b\\', 'link'],
    ['a device control string', '\x1bP1$r0m\x1b\\text', 'text'],
    ['a charset selection', '\x1b(Btext', 'text'],
    ['control characters', 'be\x07ll\x00', 'bell'],
    ['nothing in plain text', 'a [31m b\tcafé ✓', 'a [31m b\tcafé ✓'],
  ])('removes %s', (_what, input, expected) => {
    expect(stripAnsi(input)).toBe(expected);
  });
});

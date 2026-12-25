import { expect, it } from 'vitest';
import { parseDiff } from './diffLines';

const kinds = (text: string) => parseDiff(text).lines.map((line) => line.kind);

it('tells file headers from changed lines that look like them', () => {
  expect(
    kinds(
      [
        'diff --git a/q.sql b/q.sql',
        'index 1..2 100644',
        '--- a/q.sql',
        '+++ b/q.sql',
        '@@ -1,2 +1,2 @@',
        '--- old comment',
        '+++i;',
        ' same',
        'diff --git a/b b/b',
        '--- a/b',
        '+++ b/b',
      ].join('\n'),
    ),
  ).toEqual(['meta', 'meta', 'context', 'context', 'hunk', 'remove', 'add', 'context', 'meta', 'context', 'context']);
});

it('reads the combined diff of a merge conflict', () => {
  expect(kinds('diff --cc a\nindex 1,2..0\n--- a/a\n+++ b/a\n@@@ -1,1 -1,1 +1,5 @@@\n++<<<<<<< HEAD\n +ours\n--old')).toEqual(
    ['meta', 'meta', 'context', 'context', 'hunk', 'add', 'context', 'remove'],
  );
});

it('counts the lines it leaves out', () => {
  expect(parseDiff('a\nb\nc\n', 3)).toMatchObject({ hiddenLines: 0, lines: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] });
  expect(parseDiff('a\nb\nc\n', 2)).toMatchObject({ hiddenLines: 1, lines: [{ text: 'a' }, { text: 'b' }] });
  expect(parseDiff('')).toEqual({ lines: [], hiddenLines: 0 });
});

it('shortens a very long line', () => {
  expect(parseDiff(`+${'x'.repeat(5_000_000)}`).lines[0].text.length).toBeLessThan(5000);
});

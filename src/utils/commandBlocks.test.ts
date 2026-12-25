import { describe, expect, it } from 'vitest';
import { CommandBlockParser } from './commandBlocks';

const SESSION =
  '\x1b]133;A\x07$ \x1b]133;B\x07ls \x1b[1m-la\x1b[0m\r\n\x1b]133;C\x07a\r\nb\r\n\x1b]133;D;0\x07' +
  '\x1b]133;A\x1b\\$ \x1b]133;B\x1b\\false\r\n\x1b]133;C\x1b\\\x1b]133;D;1\x1b\\';

function summarise(chunks: string[]) {
  const parser = new CommandBlockParser();
  return chunks
    .flatMap((chunk) => parser.push(chunk))
    .map(({ command, startLine, endLine, exitCode }) => ({ command, startLine, endLine, exitCode }));
}

describe('CommandBlockParser', () => {
  const expected = [
    { command: 'ls -la', startLine: 0, endLine: 3, exitCode: 0 },
    { command: 'false', startLine: 3, endLine: 4, exitCode: 1 },
  ];

  it('reports each finished command with its lines and exit code', () => {
    expect(summarise([SESSION])).toEqual(expected);
  });

  it('gives the same result wherever the output is cut', () => {
    for (let cut = 1; cut < SESSION.length; cut++) {
      expect(summarise([SESSION.slice(0, cut), SESSION.slice(cut)])).toEqual(expected);
    }
    expect(summarise([...SESSION])).toEqual(expected);
  });

  it('reports a command once, not again with later output', () => {
    const parser = new CommandBlockParser();
    expect(parser.push(SESSION)).toHaveLength(2);
    expect(parser.push('more output\r\n')).toHaveLength(0);
  });

  it('does not hold on to output between commands', () => {
    const parser = new CommandBlockParser();
    for (let i = 0; i < 200; i++) parser.push(`\x1b[32m${'x'.repeat(10_000)}\x1b[0m\r\n`);
    expect(JSON.stringify(parser).length).toBeLessThan(1000);
  });

  it('ignores an end marker that has no start', () => {
    expect(summarise(['\x1b]133;D;0\x07'])).toEqual([]);
  });
});

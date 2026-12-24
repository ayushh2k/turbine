import { describe, expect, it } from 'vitest';
import { LogLineReader, keepNewest } from './logLines';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('LogLineReader', () => {
  it('gives the same lines wherever the output is cut', () => {
    const output = bytes('ERROR café ✓\n\nsecond\nthird\n');
    for (let cut = 0; cut <= output.length; cut++) {
      const reader = new LogLineReader();
      const lines = [...reader.push(output.subarray(0, cut)), ...reader.push(output.subarray(cut))];
      expect(lines).toEqual(['ERROR café ✓', '', 'second', 'third']);
    }
  });

  it('holds an unfinished line until it is taken', () => {
    const reader = new LogLineReader();
    expect(reader.push(bytes('one\nPassword:'))).toEqual(['one']);
    expect(reader.takePartialLine()).toEqual(['Password:']);
    expect(reader.takePartialLine()).toEqual([]);
    expect(reader.push(bytes('next\n'))).toEqual(['next']);
  });

  it('starts at a whole line when a flood is cut to its newest part', () => {
    const reader = new LogLineReader();
    reader.push(bytes('unfinished'));
    const lines = reader.push(bytes('0123456789é\n'.repeat(100_000)));
    expect(lines.length).toBeGreaterThan(1000);
    expect(lines.length).toBeLessThan(100_000);
    expect(new Set(lines)).toEqual(new Set(['0123456789é']));
  });

  it('drops the rest of a line that lost its start', () => {
    const reader = new LogLineReader();
    expect(reader.push(bytes('x'.repeat(2_000_000)))).toEqual([]);
    expect(reader.takePartialLine()).toEqual([]);
    expect(reader.push(bytes('xxx\nwhole\n'))).toEqual(['whole']);
  });

  it('does not collect a line without end', () => {
    const reader = new LogLineReader();
    let received = 0;
    for (let i = 0; i < 100; i++) {
      for (const line of reader.push(bytes('x'.repeat(10_000)))) received += line.length;
    }
    expect(received).toBeGreaterThan(900_000);
  });
});

describe('keepNewest', () => {
  const lines = ['a', 'bb', 'ccc', 'dddd'].map((text) => ({ text }));

  it('keeps the newest lines within both limits', () => {
    expect(keepNewest(lines, 10, 100)).toEqual(lines);
    expect(keepNewest(lines, 2, 100)).toEqual(lines.slice(2));
    expect(keepNewest(lines, 10, 9)).toEqual(lines.slice(1));
    expect(keepNewest(lines, 10, 8)).toEqual(lines.slice(2));
  });
});

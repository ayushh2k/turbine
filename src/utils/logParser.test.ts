import { describe, it, expect } from 'vitest';
import { detectLevel, extractTimestamp, parseLine } from './logParser';
import { matchesFilter } from './filterEngine';

describe('detectLevel', () => {
  it('detects ERROR level (case-insensitive)', () => {
    expect(detectLevel('2024-01-01 ERROR something failed')).toBe('error');
    expect(detectLevel('error: connection refused')).toBe('error');
    expect(detectLevel('Error in module')).toBe('error');
  });

  it('detects WARN level', () => {
    expect(detectLevel('2024-01-01 WARN disk space low')).toBe('warn');
    expect(detectLevel('warn: deprecated API')).toBe('warn');
  });

  it('detects WARNING as warn level', () => {
    expect(detectLevel('WARNING: memory usage high')).toBe('warn');
    expect(detectLevel('2024-01-01 warning something')).toBe('warn');
  });

  it('detects INFO level', () => {
    expect(detectLevel('2024-01-01 INFO server started')).toBe('info');
    expect(detectLevel('info: listening on port 3000')).toBe('info');
  });

  it('detects DEBUG level', () => {
    expect(detectLevel('2024-01-01 DEBUG request payload')).toBe('debug');
    expect(detectLevel('debug: cache miss')).toBe('debug');
  });

  it('detects TRACE level', () => {
    expect(detectLevel('2024-01-01 TRACE entering function')).toBe('trace');
    expect(detectLevel('trace: method call')).toBe('trace');
  });

  it('returns info as default when no keyword found', () => {
    expect(detectLevel('just a plain log line')).toBe('info');
    expect(detectLevel('')).toBe('info');
    expect(detectLevel('some output without level')).toBe('info');
  });

  it('matches the first keyword by position in the line', () => {
    expect(detectLevel('ERROR then WARN later')).toBe('error');
    expect(detectLevel('WARN before ERROR')).toBe('warn');
    expect(detectLevel('DEBUG: got ERROR response')).toBe('debug');
    expect(detectLevel('TRACE INFO DEBUG')).toBe('trace');
  });

  it('handles mixed case keywords', () => {
    expect(detectLevel('ErRoR in processing')).toBe('error');
    expect(detectLevel('WaRnInG: something')).toBe('warn');
  });
});

describe('parseLine', () => {
  const parse = (line: string) => parseLine(line, 'source', 'label', '#fff');
  const matches = (line: string, regex: string) =>
    matchesFilter(parse(line), { regex, levels: new Set(), sources: new Set() });

  it('drops the carriage return and colours a terminal adds', () => {
    expect(parse('job failed\r')).toMatchObject({ message: 'job failed', rawText: 'job failed' });
    expect(parse('\x1b[31mERROR\x1b[0m x\r')).toMatchObject({
      level: 'error',
      message: 'ERROR x',
      rawText: 'ERROR x',
    });
  });

  it('matches filters anchored to the start or end of the line', () => {
    expect(matches('job failed\r', 'failed$')).toBe(true);
    expect(matches('\x1b[31mERROR\x1b[0m x', '^ERROR')).toBe(true);
  });

  it('keeps numbers that are not timestamps searchable', () => {
    expect(matches('order 4567890123 failed', '4567890123')).toBe(true);
    expect(matches('order 1700000000 failed', '1700000000')).toBe(true);
  });
});

describe('extractTimestamp for epoch seconds', () => {
  it.each([
    '1700000000 started',
    '[1700000000] started',
    'level=info ts=1700000000 msg=started',
    '{"level":"info","ts":1700000000,"msg":"started"}',
    '{"time": 1700000000}',
  ])('reads %s', (line) => {
    const extracted = extractTimestamp(line);
    expect(extracted?.timestamp.toISOString()).toBe('2023-11-14T22:13:20.000Z');
    expect(extracted?.remainingText).not.toContain('1700000000');
  });

  it('reads fractions of a second', () => {
    expect(extractTimestamp('{"ts":1700000000.25}')?.timestamp.getTime()).toBe(1700000000250);
  });

  it.each([
    'order 4567890123 failed',
    'order 1700000000 failed',
    '4567890123 is out of range',
    '0123456789 is out of range',
    '1700000000abc',
    'response_time=1700000000',
  ])('ignores %s', (line) => {
    expect(extractTimestamp(line)).toBeNull();
  });
});

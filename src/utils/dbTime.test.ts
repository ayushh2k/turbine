import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDbTime } from './dbTime';

describe('parseDbTime', () => {
  beforeEach(() => void vi.stubEnv('TZ', 'Asia/Kolkata'));
  afterEach(() => void vi.unstubAllEnvs());

  it('reads SQLite timestamps as UTC', () => {
    expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(-330);
    expect(parseDbTime('2026-04-08 12:00:00').toISOString()).toBe('2026-04-08T12:00:00.000Z');
  });

  it('keeps the zone of timestamps that have one', () => {
    expect(parseDbTime('2026-04-08T12:00:00.500Z').toISOString()).toBe('2026-04-08T12:00:00.500Z');
    expect(parseDbTime('2026-04-08T12:00:00+05:30').toISOString()).toBe('2026-04-08T06:30:00.000Z');
  });

  it('gives an invalid date for text that is no timestamp', () => {
    expect(parseDbTime('soon').getTime()).toBeNaN();
  });
});

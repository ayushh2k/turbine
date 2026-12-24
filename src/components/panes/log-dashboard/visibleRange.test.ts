import { describe, expect, it } from 'vitest';
import { visibleRange } from './visibleRange';

const heights = (rows: number[]) => (index: number) => rows[index];

describe('visibleRange', () => {
  it('covers the viewport at every scroll position', () => {
    const rows = Array.from({ length: 200 }, (_, i) => (i % 7 === 0 ? 120 : 28));
    const total = rows.reduce((sum, h) => sum + h, 0);
    for (let scrollTop = 0; scrollTop <= total - 300; scrollTop += 13) {
      const range = visibleRange(rows.length, heights(rows), scrollTop, 300);
      const above = rows.slice(0, range.start).reduce((sum, h) => sum + h, 0);
      const drawn = rows.slice(range.start, range.end).reduce((sum, h) => sum + h, 0);
      expect(range.offsetTop).toBe(above);
      expect(range.offsetTop).toBeLessThanOrEqual(scrollTop);
      expect(range.offsetTop + drawn).toBeGreaterThanOrEqual(scrollTop + 300);
      expect(range.end - range.start).toBeLessThan(60);
      expect(range.totalHeight).toBe(total);
    }
  });

  it('shows the end of a list that became shorter than the scroll position', () => {
    const range = visibleRange(100, () => 28, 50_000, 560);
    expect(range.end).toBe(100);
    expect(range.start).toBeLessThanOrEqual(80);
  });

  it('is empty for an empty list', () => {
    expect(visibleRange(0, () => 28, 0, 560)).toEqual({ start: 0, end: 0, offsetTop: 0, totalHeight: 0 });
  });
});

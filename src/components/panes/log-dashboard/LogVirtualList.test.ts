// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LogEntry } from '../../../types';
import { LogVirtualList } from './LogVirtualList';

// jsdom has no layout, so the scroll box is played here the way WebKit behaves.
let visible = true;
let position = 0;
let resized: () => void;
const contentHeight = (el: Element) =>
  parseFloat(el.querySelector<HTMLElement>('.log-virtual-list__spacer')!.style.height);
const clamp = (el: Element, top: number) => Math.max(0, Math.min(top, contentHeight(el) - 560));

beforeEach(() => {
  visible = true;
  position = 0;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) {
      resized = callback;
    }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => (visible ? 560 : 0));
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return visible ? contentHeight(this) : 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
    return visible ? clamp(this, position) : 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, top: number) {
    if (visible) position = clamp(this, top);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const entries = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: String(i), sourceId: 's', sourceName: 's', sourceColor: '#fff', level: 'info',
    timestamp: new Date(0), message: `message ${i}`, rawText: `message ${i}`,
  })) as unknown as LogEntry[];
const onAutoScrollChange = vi.fn();
const list = (count: number) =>
  createElement(LogVirtualList, {
    entries: entries(count), expandedIds: new Set<string>(), onToggleExpand: () => {},
    autoScroll: true, onAutoScrollChange,
  });

it('shows the newest line after the log grew while the list was hidden', () => {
  const { rerender } = render(list(1000));
  act(() => resized());
  visible = false;
  act(() => resized());
  rerender(list(1500));
  visible = true;
  act(() => resized());
  expect(screen.queryByText('message 1499')).not.toBeNull();
});

it('keeps following when a filter makes the list shorter', () => {
  const { container, rerender } = render(list(1500));
  act(() => resized());
  const box = container.querySelector('.log-virtual-list')!;
  fireEvent.scroll(box);
  onAutoScrollChange.mockClear();

  rerender(list(100));
  fireEvent.scroll(box);
  expect(onAutoScrollChange).not.toHaveBeenCalled();

  box.scrollTop -= 200;
  fireEvent.scroll(box);
  expect(onAutoScrollChange).toHaveBeenCalledWith(false);
});

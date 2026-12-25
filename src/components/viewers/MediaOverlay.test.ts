// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MediaOverlay, detectMediaUrl, type MediaItem } from './MediaOverlay';

const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl }));

afterEach(cleanup);

function detect(line: string): MediaItem {
  const item = detectMediaUrl(line);
  if (!item) throw new Error(`no media in: ${line}`);
  return item;
}

it('opens a video link only when it is clicked', () => {
  const items = [detect('saved https://example.com/clips/demo.mp4')];
  const { container } = render(createElement(MediaOverlay, { items, onDismiss: () => {} }));

  expect(container.querySelector('video')).toBeNull();
  expect(openUrl).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(/demo\.mp4/));
  expect(openUrl).toHaveBeenCalledWith('https://example.com/clips/demo.mp4');
});

it('dismisses a video link', () => {
  const item = detect('https://example.com/demo.mp4');
  const onDismiss = vi.fn();
  render(createElement(MediaOverlay, { items: [item], onDismiss }));
  fireEvent.click(screen.getByTitle('Dismiss'));
  expect(onDismiss).toHaveBeenCalledWith(item.id);
});

it('ignores file links, which the opener refuses', () => {
  expect(detectMediaUrl('file:///tmp/demo.mp4')).toBeNull();
  expect(detectMediaUrl('file:///tmp/photo.heic')).toBeNull();
});

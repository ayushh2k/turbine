// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MediaViewer } from './MediaViewer';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const reads = new Map<string, { resolve: (bytes: ArrayBuffer) => void; reject: (error: string) => void }>();
const createObjectURL = vi.fn((blob: Blob) => `blob:${blob.type}`);

beforeEach(() => {
  reads.clear();
  createObjectURL.mockClear();
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = vi.fn();
  invoke.mockImplementation(
    (_command: string, { path }: { path: string }) =>
      new Promise((resolve, reject) => reads.set(path, { resolve, reject })),
  );
});
afterEach(cleanup);

const viewer = (filePath: string) => createElement(MediaViewer, { filePath });

it('shows a file that arrives as raw bytes', async () => {
  const { container } = render(viewer('/a.png'));
  await act(async () => reads.get('/a.png')?.resolve(new ArrayBuffer(2048)));

  expect(createObjectURL.mock.calls[0][0].size).toBe(2048);
  expect(container.querySelector('img')?.src).toBe('blob:image/png');
  expect(container.textContent).toContain('2.0 KB');
});

it('keeps the new file when the previous one finishes late', async () => {
  const { container, rerender } = render(viewer('/a.mov'));
  rerender(viewer('/b.png'));
  await act(async () => reads.get('/b.png')?.resolve(new ArrayBuffer(8)));
  await act(async () => reads.get('/a.mov')?.resolve(new ArrayBuffer(8)));

  expect(container.querySelector('img')?.src).toBe('blob:image/png');
  expect(createObjectURL).toHaveBeenCalledTimes(1);
});

it('ignores a late failure of the previous file', async () => {
  const { container, rerender } = render(viewer('/a.mov'));
  rerender(viewer('/b.png'));
  await act(async () => reads.get('/b.png')?.resolve(new ArrayBuffer(8)));
  await act(async () => reads.get('/a.mov')?.reject('gone'));
  expect(container.querySelector('img')).not.toBeNull();
});

it('creates no URL after it was closed', async () => {
  const { unmount } = render(viewer('/a.png'));
  unmount();
  await act(async () => reads.get('/a.png')?.resolve(new ArrayBuffer(8)));
  expect(createObjectURL).not.toHaveBeenCalled();
});

it('shows why a file could not be read', async () => {
  render(viewer('/a.mov'));
  await act(async () => reads.get('/a.mov')?.reject('File is too large to preview (300.0 MB, limit 100.0 MB).'));
  expect(screen.queryByText(/too large to preview/)).not.toBeNull();
});

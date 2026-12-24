// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { FileTreeEntry } from '../../types';
import { FileBrowser } from './FileBrowser';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

interface Answer { resolve: (statuses: Record<string, string>) => void; reject: (error: string) => void }
let answers: Record<string, Answer> = {};

beforeEach(() => {
  answers = {};
  invoke.mockImplementation(
    (_command: string, { path }: { path: string }) =>
      new Promise((resolve, reject) => { answers[path] = { resolve, reject }; }),
  );
});
afterEach(cleanup);

const packageJson: FileTreeEntry[] = [{ path: '/x/package.json', relativePath: 'package.json', isDir: false }];
const browser = (rootPath: string, entries = packageJson) =>
  createElement(FileBrowser, { rootPath, entries, onOpenFile: () => {} });
const badge = () => screen.queryByLabelText(/^Git status/)?.textContent ?? null;

it('drops the badges of the previous folder when the new one has no git', async () => {
  const { rerender } = render(browser('/repo'));
  await act(async () => answers['/repo'].resolve({ 'package.json': 'modified' }));
  expect(badge()).toBe('M');

  rerender(browser('/plain'));
  expect(badge()).toBeNull();
  await act(async () => answers['/plain'].reject('Not a git repository'));
  expect(badge()).toBeNull();
});

it('ignores a late answer for the previous folder', async () => {
  const { rerender } = render(browser('/a'));
  rerender(browser('/b'));
  await act(async () => answers['/b'].resolve({ 'package.json': 'new' }));
  await act(async () => answers['/a'].resolve({ 'package.json': 'deleted' }));
  expect(badge()).toBe('U');
});

it('keeps the badges on screen while a refresh runs', async () => {
  const { rerender } = render(browser('/repo'));
  await act(async () => answers['/repo'].resolve({ 'package.json': 'modified' }));
  rerender(browser('/repo', [...packageJson]));
  expect(badge()).toBe('M');
  await act(async () => answers['/repo'].reject('git failed'));
  expect(badge()).toBeNull();
});

it('says when the listing was cut', () => {
  const many = Array.from({ length: 20_000 }, (_, i) => ({
    path: `/x/dir/f${i}`,
    relativePath: `dir/f${i}`,
    isDir: false,
  }));
  const { rerender } = render(browser('/x', [{ path: '/x/dir', relativePath: 'dir', isDir: true }, ...many.slice(1)]));
  expect(screen.queryByText(/not listed/)).not.toBeNull();
  rerender(browser('/x'));
  expect(screen.queryByText(/not listed/)).toBeNull();
});

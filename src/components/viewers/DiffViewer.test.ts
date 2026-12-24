// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { DiffViewer } from './DiffViewer';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const header = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n';

beforeEach(() => {
  invoke.mockReset();
});
afterEach(cleanup);

it('renders a capped part of a large diff and says how much is hidden', async () => {
  invoke.mockResolvedValue({ diff: header + '+x\n'.repeat(50_000), truncated: false });
  const { container } = render(createElement(DiffViewer, { projectPath: '/a' }));

  await screen.findByText(/^40,004 more lines not shown/);
  expect(container.querySelectorAll('.diff-line').length).toBeLessThanOrEqual(10_001);
});

it('says so when the backend already cut the diff', async () => {
  invoke.mockResolvedValue({ diff: `${header}+x\n`, truncated: true });
  render(createElement(DiffViewer, { projectPath: '/a' }));
  await screen.findByText(/not shown/);
});

it('shows a small diff without a note', async () => {
  invoke.mockResolvedValue({ diff: `${header}--- old comment\n`, truncated: false });
  const { container } = render(createElement(DiffViewer, { projectPath: '/a' }));

  const removed = await screen.findByText('--- old comment');
  expect(removed.closest('.diff-line--remove')).not.toBeNull();
  expect(container.textContent).not.toMatch(/not shown/);
});

it('ignores a late answer for the previous project', async () => {
  let answerOld: (value: { diff: string; truncated: boolean }) => void = () => {};
  invoke.mockImplementation((_command: string, { path }: { path: string }) =>
    path === '/old'
      ? new Promise((resolve) => { answerOld = resolve; })
      : Promise.resolve({ diff: `${header}+new project\n`, truncated: false }),
  );
  const { rerender } = render(createElement(DiffViewer, { projectPath: '/old' }));
  rerender(createElement(DiffViewer, { projectPath: '/new' }));
  await screen.findByText('+new project');

  answerOld({ diff: `${header}+old project\n`, truncated: false });
  await waitFor(() => expect(screen.getByRole('button').textContent).toBe('Refresh'));
  expect(screen.queryByText('+old project')).toBeNull();
  expect(screen.queryByText('+new project')).not.toBeNull();
});

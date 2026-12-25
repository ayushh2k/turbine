// @vitest-environment jsdom
import { execFileSync } from 'node:child_process';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { Task } from '../../types';
import { BUILTIN_AGENTS, TaskBoard } from './TaskBoard';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const task = (id: string, status: string): Task => ({
  id,
  project_path: '/repo',
  title: id,
  description: null,
  status,
  linked_files_json: '[]',
});

const column = (label: string) =>
  screen.getByRole('heading', { name: label }).closest<HTMLElement>('.task-board__column')!;
const cards = (label: string) =>
  [...column(label).querySelectorAll('.task-board__card-title')].map((el) => el.textContent);
const count = (label: string) => column(label).querySelector('.task-board__count')?.textContent;

const onRunTask = vi.fn();

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === 'load_tasks' ? [task('new one', 'todo'), task('in a lost column', 'testing'), task('finished', 'done')] : undefined,
  );
  render(createElement(TaskBoard, { projectPath: '/repo', workspaceId: 'none', onRunTask }));
  await screen.findByText('new one');
});
afterEach(cleanup);

it('shows and counts a task whose column is gone in the first column only', () => {
  expect(cards('To Do')).toEqual(['new one', 'in a lost column']);
  expect(count('To Do')).toBe('2');
  expect(screen.getAllByText('in a lost column')).toHaveLength(1);
  expect(cards('Done')).toEqual(['finished']);
  expect(invoke).not.toHaveBeenCalledWith('save_task', expect.anything());
});

it('moves such a task to the second column when it is run', () => {
  const card = screen.getByText('in a lost column').closest<HTMLElement>('.task-board__card')!;
  fireEvent.click(within(card).getByRole('button', { name: /Run/ }));
  fireEvent.click(within(card).getByRole('button', { name: 'Codex' }));

  expect(onRunTask).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledWith('save_task', {
    task: expect.objectContaining({ id: 'in a lost column', status: 'in_progress' }),
  });
});

it.skipIf(process.platform === 'win32').each(BUILTIN_AGENTS)('gives $label the task text exactly as written', (agent) => {
  const title = 'Remove `echo RAN` $(echo RAN) $HOME "x" it\'s';
  const command = agent.buildCommand({ ...task('t', 'todo'), title, description: 'line 1\nline 2' });
  const [program] = command.split(' ');
  const out = execFileSync('/bin/sh', ['-c', `${program}() { for last; do :; done; printf %s "$last"; }; ${command}`], { encoding: 'utf8' });
  expect(out).toBe(`${title}. line 1\nline 2`);
});

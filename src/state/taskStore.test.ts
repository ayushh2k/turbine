import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { Task } from '../types';
import { useTaskStore } from './taskStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const task = (id: string, projectPath: string): Task => ({
  id,
  project_path: projectPath,
  title: id,
  description: null,
  status: 'todo',
  linked_files_json: '[]',
});

describe('loadTasks', () => {
  beforeEach(() => useTaskStore.setState({ tasks: [] }));

  it('keeps the tasks of other projects and replaces its own', async () => {
    const rows: Record<string, Task[]> = {
      '/a': [task('a1', '/a'), task('a2', '/a')],
      '/b': [task('b1', '/b')],
    };
    vi.mocked(invoke).mockImplementation(async (_command, args) => {
      const path = args && 'projectPath' in args ? String(args.projectPath) : '';
      return rows[path];
    });
    const idsOf = (path: string) =>
      useTaskStore.getState().tasks.filter((t) => t.project_path === path).map((t) => t.id);

    await useTaskStore.getState().loadTasks('/a');
    await useTaskStore.getState().loadTasks('/b');
    expect(idsOf('/a')).toEqual(['a1', 'a2']);
    expect(idsOf('/b')).toEqual(['b1']);

    rows['/a'] = [task('a2', '/a')];
    await useTaskStore.getState().loadTasks('/a');
    expect(idsOf('/a')).toEqual(['a2']);
    expect(idsOf('/b')).toEqual(['b1']);
  });
});

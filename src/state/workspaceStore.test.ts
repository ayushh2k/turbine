import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { LayoutNode, PaneConfig, Workspace } from '../types';
import { findLeafIds } from './layoutEngine';
import { createDefaultPane, useWorkspaceStore } from './workspaceStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

interface Row {
  id: string;
  tab_order: number;
  layout_json: string;
  board_columns_json: string | null;
  panes: { id: string; workspace_id: string }[];
  [column: string]: unknown;
}

const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && 'layout_json' in value;

/** Behaves like save_workspace, delete_workspace and load_workspaces in commands.rs. */
function fakeDatabase() {
  const rows = new Map<string, Row>();
  const saves: string[] = [];
  let beforeSave: (id: string) => Promise<void> | void = () => {};

  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'save_workspace' && args && 'workspace' in args && isRow(args.workspace)) {
      const workspace = args.workspace;
      saves.push(workspace.id);
      await beforeSave(workspace.id);
      const moved = new Set(workspace.panes.map((p) => p.id));
      for (const row of rows.values()) row.panes = row.panes.filter((p) => !moved.has(p.id));
      rows.set(workspace.id, structuredClone(workspace));
    }
    if (command === 'delete_workspace' && args && 'workspaceId' in args) rows.delete(String(args.workspaceId));
    if (command === 'load_workspaces') {
      return structuredClone([...rows.values()].sort((a, b) => a.tab_order - b.tab_order));
    }
    return undefined;
  });

  return {
    rows,
    saves,
    onSave(hook: typeof beforeSave) {
      beforeSave = hook;
    },
  };
}

const store = () => useWorkspaceStore.getState();
const split = (a: LayoutNode, b: LayoutNode): LayoutNode => ({
  type: 'split',
  direction: 'vertical',
  ratio: 0.3,
  children: [a, b],
});

function workspace(id: string, paneIds: string[], changes: Partial<Workspace> = {}): Workspace {
  const panes: PaneConfig[] = paneIds.map((paneId) => ({ ...createDefaultPane(id), id: paneId }));
  const leaves = paneIds.map((paneId): LayoutNode => ({ type: 'leaf', paneId }));
  return {
    id,
    name: id,
    tabColor: null,
    tabOrder: 0,
    layout: leaves.slice(1).reduce((layout, leaf) => split(layout, leaf), leaves[0]),
    isActive: false,
    boardColumns: null,
    panes,
    ...changes,
  };
}

async function restart() {
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
  await store().restoreAll();
}

let db: ReturnType<typeof fakeDatabase>;
beforeEach(() => {
  db = fakeDatabase();
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
});

describe('persistAll and restoreAll', () => {
  it('bring back every field, the order and the active workspace', async () => {
    const first = workspace('one', ['a', 'b'], {
      name: 'Turbine',
      tabColor: '#7b61ff',
      boardColumns: [{ id: 'todo', label: 'To do' }, { id: 'testing', label: 'Testing' }],
    });
    first.panes[1] = {
      ...first.panes[1],
      type: 'code_viewer',
      workingDirectory: '/repo/x.ts',
      startupCommand: 'npm run dev',
      autoLaunch: true,
      envVars: { PORT: '3000' },
      label: 'Label',
      title: 'Title',
      taskId: 'task-1',
    };
    const second = workspace('two', ['c'], { tabOrder: 1, isActive: true });
    useWorkspaceStore.setState({ workspaces: [first, second], activeWorkspaceId: 'two' });

    await store().persistAll();
    await restart();

    expect(store().workspaces).toEqual([first, second]);
    expect(store().activeWorkspaceId).toBe('two');
  });

  it('keep a detached pane in its new workspace only, also when that tab is moved first', async () => {
    useWorkspaceStore.setState({ workspaces: [workspace('src', ['a', 'b'])], activeWorkspaceId: 'src' });
    await store().persistAll();

    store().detachPane('src', 'b');
    store().reorderWorkspaces(1, 0);
    const detached = store().workspaces[0].id;
    await store().persistAll();
    await restart();

    expect(store().workspaces.map((w) => [w.id, w.panes.map((p) => [p.id, p.workspaceId])])).toEqual([
      [detached, [['b', detached]]],
      ['src', [['a', 'src']]],
    ]);
    expect(store().workspaces.map((w) => findLeafIds(w.layout))).toEqual([['b'], ['a']]);
  });

  it('do not detach the only pane', () => {
    useWorkspaceStore.setState({ workspaces: [workspace('src', ['a'])], activeWorkspaceId: 'src' });
    store().detachPane('src', 'a');
    expect(store().workspaces).toHaveLength(1);
  });
});

describe('changes made while a save is running', () => {
  it('a deleted workspace is not written again', async () => {
    useWorkspaceStore.setState({
      workspaces: [workspace('one', ['a']), workspace('two', ['b']), workspace('three', ['c'])],
      activeWorkspaceId: 'one',
    });
    db.onSave((id) => {
      if (id === 'one') store().deleteWorkspace('two');
    });

    await store().persistAll();
    await restart();

    expect(store().workspaces.map((w) => w.id)).toEqual(['one', 'three']);
  });

  it('a rename is saved instead of the old name', async () => {
    useWorkspaceStore.setState({
      workspaces: [workspace('one', ['a']), workspace('two', ['b'])],
      activeWorkspaceId: 'one',
    });
    db.onSave((id) => {
      if (id === 'one') store().renameWorkspace('two', 'Renamed');
    });

    await store().persistAll();

    expect(db.rows.get('two')?.name).toBe('Renamed');
  });
});

it('a workspace that fails to save does not stop the others, and the save still rejects', async () => {
  useWorkspaceStore.setState({
    workspaces: [workspace('one', ['a']), workspace('two', ['b'])],
    activeWorkspaceId: 'one',
  });
  db.onSave((id) => {
    if (id === 'one') throw new Error('disk full');
  });

  await expect(store().persistAll()).rejects.toThrow('disk full');
  expect(db.saves).toEqual(['one', 'two']);
  expect(db.rows.has('two')).toBe(true);
});

describe('restoring damaged rows', () => {
  const leaf = (paneId: string) => ({ type: 'leaf', paneId });

  it.each([
    ['not JSON', '{"type":'],
    ['null', 'null'],
    ['an empty object', '{}'],
    ['a split without children', '{"type":"split","direction":"vertical","ratio":0.5}'],
    ['a split with one child', JSON.stringify({ type: 'split', direction: 'vertical', ratio: 0.5, children: [leaf('b')] })],
    ['an unknown direction', JSON.stringify({ type: 'split', direction: 'up', ratio: 0.5, children: [leaf('b'), leaf('c')] })],
    ['a ratio that is not a number', JSON.stringify({ type: 'split', direction: 'vertical', ratio: null, children: [leaf('b'), leaf('c')] })],
    ['a leaf without an id', JSON.stringify({ type: 'split', direction: 'vertical', ratio: 0.5, children: [leaf('b'), { type: 'leaf' }] })],
    ['the same pane twice', JSON.stringify({ type: 'split', direction: 'vertical', ratio: 0.5, children: [leaf('b'), leaf('b')] })],
  ])('rebuilds a layout that is %s from the panes and keeps the other workspaces', async (_name, layoutJson) => {
    useWorkspaceStore.setState({
      workspaces: [workspace('one', ['a']), workspace('bad', ['b', 'c', 'd']), workspace('two', ['e'])],
      activeWorkspaceId: 'one',
    });
    await store().persistAll();
    db.rows.get('bad')!.layout_json = layoutJson;

    await restart();

    expect(store().workspaces.map((w) => findLeafIds(w.layout))).toEqual([['a'], ['b', 'c', 'd'], ['e']]);
    expect(store().workspaces.map((w) => w.panes.map((p) => p.id))).toEqual([['a'], ['b', 'c', 'd'], ['e']]);
  });

  it.each(['[{', '{}', '[{"id":1}]', '[]'])('uses the default board columns for %s', async (columns) => {
    useWorkspaceStore.setState({ workspaces: [workspace('one', ['a'])], activeWorkspaceId: 'one' });
    await store().persistAll();
    db.rows.get('one')!.board_columns_json = columns;

    await restart();

    expect(store().workspaces.map((w) => w.boardColumns)).toEqual([null]);
  });

  it('gives a workspace with a bad layout and no panes one new pane', async () => {
    useWorkspaceStore.setState({ workspaces: [workspace('one', ['a'])], activeWorkspaceId: 'one' });
    await store().persistAll();
    Object.assign(db.rows.get('one')!, { layout_json: '{}', panes: [] });

    await restart();

    const [restored] = store().workspaces;
    expect(restored.panes).toHaveLength(1);
    expect(findLeafIds(restored.layout)).toEqual([restored.panes[0].id]);
  });
});

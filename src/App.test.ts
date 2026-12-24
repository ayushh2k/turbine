// @vitest-environment jsdom
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import App from './App';
import { usePtyStatusStore } from './hooks/usePtyStatus';
import { findLeafIds } from './state/layoutEngine';
import { useNotificationStore } from './state/notificationStore';
import { useWorkspaceStore } from './state/workspaceStore';
import type { LayoutNode } from './types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ setTitle: async () => {}, toggleMaximize: async () => {} }),
}));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {}, isFocused: async () => true }),
}));

// xterm needs a real browser. This stands in for it with the props App controls.
vi.mock('./components/terminal/TerminalPane', async () => {
  const { createElement } = await import('react');
  return {
    TerminalPane: (props: { paneId: string; cwd: string; isFocused: boolean; onDetachPane?: () => void }) =>
      createElement(
        'div',
        { 'data-testid': `terminal-${props.paneId}`, 'data-focused': props.isFocused, 'data-cwd': props.cwd },
        createElement('textarea'),
        createElement('button', { onClick: () => props.onDetachPane?.() }, 'Detach from menu'),
      ),
  };
});

interface PaneRow {
  id: string;
  type?: string;
  cwd?: string;
}

const leaf = (paneId: string): LayoutNode => ({ type: 'leaf', paneId });

function row(id: string, panes: PaneRow[], isActive = false) {
  const [first, ...rest] = panes.map((p) => leaf(p.id));
  const layout = rest.reduce<LayoutNode>(
    (left, right) => ({ type: 'split', direction: 'horizontal', ratio: 0.5, children: [left, right] }),
    first,
  );
  return {
    id,
    name: id,
    tab_color: null,
    tab_order: 0,
    layout_json: JSON.stringify(layout),
    is_active: isActive,
    board_columns_json: null,
    panes: panes.map((p) => ({
      id: p.id,
      workspace_id: id,
      pane_type: p.type ?? 'terminal',
      working_directory: p.cwd ?? '/repo',
      startup_command: null,
      auto_launch: false,
      env_vars: {},
      label: null,
      title: null,
      task_id: null,
    })),
  };
}

const savedNames = () =>
  vi.mocked(invoke).mock.calls
    .filter(([command]) => command === 'save_workspace')
    .map(([, args]) => (args && 'workspace' in args ? args.workspace : null));

async function start(rows: ReturnType<typeof row>[] | Error) {
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === 'load_settings') throw new Error('defaults');
    if (command === 'load_workspaces') {
      if (rows instanceof Error) throw rows;
      return rows;
    }
    return [];
  });
  render(createElement(App));
  await screen.findByRole('button', { name: 'Home' });
}

const workspace = (id: string) => useWorkspaceStore.getState().workspaces.find((w) => w.id === id);
const leaves = (id: string) => findLeafIds(workspace(id)?.layout ?? leaf('missing'));
const terminal = (id: string) => screen.getByTestId(`terminal-${id}`);
const focused = () =>
  [...document.querySelectorAll('[data-focused="true"]')].map((el) => el.getAttribute('data-testid'));
const run = (...paneIds: string[]) =>
  act(() => paneIds.forEach((id) => usePtyStatusStore.getState().setStatus(id, 'running', null)));
const press = (key: string, modifiers = {}) =>
  fireEvent.keyDown(document.body, { key, ctrlKey: true, ...modifiers });
const dialog = () => screen.getByRole('alertdialog');
const click = (name: string | RegExp, container: HTMLElement = document.body) =>
  fireEvent.click(within(container).getByRole('button', { name }));
const switchTo = (id: string) => act(() => useWorkspaceStore.getState().switchWorkspace(id));

function pickLayout(name: string) {
  click('Choose pane layout');
  fireEvent.click(screen.getByRole('option', { name }));
}

function runFromPalette(label: string) {
  press('P', { shiftKey: true });
  fireEvent.change(screen.getByPlaceholderText(/search|command/i), { target: { value: `>${label}` } });
  fireEvent.click(screen.getByText(label));
}

/** jsdom has no DataTransfer. getData is empty during dragover, as in a browser. */
function dragOnto(target: Element, data: Record<string, string>) {
  const types = Object.keys(data);
  const over = { types, dropEffect: 'none', getData: () => '' };
  fireEvent.dragOver(target, { dataTransfer: over });
  const swapOffered = document.querySelector('.pane-drop-overlay') !== null;
  fireEvent.drop(target, { dataTransfer: { types, getData: (type: string) => data[type] ?? '' } });
  return { swapOffered };
}

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {};
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
  usePtyStatusStore.setState({ statuses: new Map() });
  useNotificationStore.setState({ notifications: [] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('Home', () => {
  it('hides the open workspace without unmounting its terminals, and gives focus back', async () => {
    await start([row('one', [{ id: 'a' }, { id: 'b' }], true)]);
    const before = terminal('a');
    const input = within(before).getByRole('textbox');
    input.focus();

    click('Home');

    expect(screen.getByRole('heading', { name: 'Turbine' })).toBeTruthy();
    expect(terminal('a')).toBe(before);
    expect(before.closest('.app__workspace-panel--active')).toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(focused()).toEqual([]);

    fireEvent.click(screen.getByRole('tab', { name: /one/ }));

    expect(screen.queryByRole('heading', { name: 'Turbine' })).toBeNull();
    expect(before.closest('.app__workspace-panel--active')).not.toBeNull();
    expect(focused()).toEqual(['terminal-a']);
  });

  it('adds a pane for a quick action instead of replacing a terminal', async () => {
    await start([row('one', [{ id: 'a' }], true)]);

    click('Home');
    click(/Task Board/);

    expect(workspace('one')?.panes.map((p) => [p.type, p.workingDirectory])).toEqual([
      ['terminal', '/repo'],
      ['task_board', '/repo'],
    ]);
    expect(leaves('one')).toEqual(workspace('one')?.panes.map((p) => p.id));
    expect(terminal('a')).toBeTruthy();
  });

  it('opens and focuses a new shell when the pane is already a terminal', async () => {
    await start([row('one', [{ id: 'a' }], true)]);

    click('Home');
    click(/Open a new shell session/);

    const added = leaves('one')[1];
    expect(focused()).toEqual([`terminal-${added}`]);
    expect(terminal(added).dataset.cwd).toBe('/repo');
  });

  it('still converts an empty home pane', async () => {
    await start([row('one', [{ id: 'a', type: 'home', cwd: '.' }], true)]);

    click('Home');
    fireEvent.click(screen.getAllByRole('button', { name: /Open a new shell session/ })[0]);

    expect(workspace('one')?.panes.map((p) => [p.id, p.type])).toEqual([['a', 'terminal']]);
  });
});

describe('closing', () => {
  it('asks once before the shortcut closes a running terminal', async () => {
    await start([row('one', [{ id: 'a' }, { id: 'b' }], true)]);
    run('a', 'b');

    press('w');
    expect(leaves('one')).toEqual(['a', 'b']);
    click('Cancel', dialog());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(leaves('one')).toEqual(['a', 'b']);

    press('w');
    press('w');
    click('Close', dialog());
    expect(leaves('one')).toEqual(['b']);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(focused()).toEqual(['terminal-b']);
  });

  it('gives the keyboard back to the terminal after Cancel', async () => {
    await start([row('one', [{ id: 'a' }], true)]);
    run('a');
    const input = within(terminal('a')).getByRole('textbox');
    input.focus();

    press('w');
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel' }));
    click('Cancel', dialog());

    expect(document.activeElement).toBe(input);
  });

  it('asks once from the pane title bar and the command palette', async () => {
    await start([row('one', [{ id: 'a' }, { id: 'b' }], true)]);
    run('a', 'b');

    runFromPalette('Close Pane');
    expect(leaves('one')).toEqual(['a', 'b']);
    click('Close', dialog());
    expect(leaves('one')).toEqual(['b']);

    click('Close pane');
    click('Close', dialog());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(workspace('one')).toBeUndefined();
  });

  it('does not ask for a pane whose process has ended', async () => {
    await start([row('one', [{ id: 'a' }, { id: 'b' }], true)]);
    act(() => usePtyStatusStore.getState().setStatus('a', 'exited', 0));

    press('w');

    expect(leaves('one')).toEqual(['b']);
  });

  it('closes the pane that was asked about after switching workspace', async () => {
    await start([row('one', [{ id: 'a' }, { id: 'b' }], true), row('two', [{ id: 'c' }])]);
    run('a', 'b', 'c');

    press('w');
    switchTo('two');
    click('Close', dialog());

    expect(leaves('one')).toEqual(['b']);
    expect(leaves('two')).toEqual(['c']);
  });

  it.each(['the tab menu', 'the tab button'])('asks before %s closes a workspace', async (source) => {
    await start([row('one', [{ id: 'a' }], true), row('two', [{ id: 'b' }])]);
    if (source === 'the tab menu') {
      fireEvent.contextMenu(screen.getByRole('tab', { name: /two/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    } else {
      click('Close two');
    }

    expect(workspace('two')).toBeDefined();
    click('Close workspace', dialog());
    expect(workspace('two')).toBeUndefined();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('layout templates', () => {
  it('ask before replacing running terminals', async () => {
    await start([row('one', [{ id: 'a' }], true)]);
    run('a');

    pickLayout('4 panes');
    expect(leaves('one')).toEqual(['a']);
    click('Cancel', dialog());
    expect(leaves('one')).toEqual(['a']);

    runFromPalette('Apply Layout: 2 Panes (Side by Side)');
    click('Apply layout', dialog());
    expect(leaves('one')).toHaveLength(2);
  });

  it('keep the project folder and focus the first new pane', async () => {
    await start([row('one', [{ id: 'a' }], true)]);

    pickLayout('4 panes');

    expect(workspace('one')?.panes.map((p) => p.workingDirectory)).toEqual(Array(4).fill('/repo'));
    expect(focused()).toEqual([`terminal-${leaves('one')[0]}`]);
  });
});

it('returns to the pane last used in a workspace', async () => {
  await start([row('one', [{ id: 'a' }], true), row('two', [{ id: 'b' }, { id: 'c' }])]);

  switchTo('two');
  press('ArrowRight');
  expect(focused()).toEqual(['terminal-c']);
  switchTo('one');
  expect(focused()).toEqual(['terminal-a']);
  switchTo('two');
  expect(focused()).toEqual(['terminal-c']);
});

it('detaches a terminal from its context menu', async () => {
  await start([row('one', [{ id: 'a' }, { id: 'b' }], true)]);

  click('Detach from menu', terminal('b'));

  expect(leaves('one')).toEqual(['a']);
  expect(useWorkspaceStore.getState().workspaces).toHaveLength(2);
});

describe('drag and drop on a pane', () => {
  it.each([
    ['a file', { 'application/turbine-filepath': '/repo/x.ts', 'text/plain': '/repo/x.ts' }],
    ['a workspace tab', { 'text/plain': '0' }],
    ['a task card', { 'text/plain': 'task-1' }],
  ])('leaves the layout alone for %s', async (_name, data) => {
    await start([row('one', [{ id: 'a' }, { id: 'b' }], true)]);

    expect(dragOnto(terminal('a'), data).swapOffered).toBe(false);

    expect(leaves('one')).toEqual(['a', 'b']);
  });

  it('refuses a file from outside, which would otherwise replace the app', async () => {
    await start([row('one', [{ id: 'a' }], true)]);
    const dataTransfer = { types: ['Files'], dropEffect: 'copy', getData: () => '' };

    const notPrevented = fireEvent.dragOver(terminal('a'), { dataTransfer });

    expect(notPrevented).toBe(false);
    expect(dataTransfer.dropEffect).toBe('none');
  });

  it('swaps two panes', async () => {
    await start([row('one', [{ id: 'a' }, { id: 'b' }], true)]);
    const data: Record<string, string> = {};
    const handle = document.querySelector('[data-pane-id="a"] .pane-drag-handle')!;
    fireEvent.dragStart(handle, {
      dataTransfer: { setData: (type: string, value: string) => { data[type] = value; }, setDragImage: () => {} },
    });

    expect(dragOnto(terminal('b'), data).swapOffered).toBe(true);

    expect(leaves('one')).toEqual(['b', 'a']);
  });

  it('does not reorder tabs when a pane is dropped on one', async () => {
    await start([row('one', [{ id: 'a' }, { id: 'b' }], true), row('two', [{ id: 'c' }])]);
    const data: Record<string, string> = {};
    fireEvent.dragStart(document.querySelector('[data-pane-id="a"] .pane-drag-handle')!, {
      dataTransfer: { setData: (type: string, value: string) => { data[type] = value; }, setDragImage: () => {} },
    });

    dragOnto(screen.getByRole('tab', { name: /two/ }), data);

    expect(useWorkspaceStore.getState().workspaces.map((w) => w.id)).toEqual(['one', 'two']);
  });
});

it('assigns a colour from the tab menu and closes the picker with Escape', async () => {
  await start([row('one', [{ id: 'a' }], true)]);
  const openPicker = () => {
    fireEvent.contextMenu(screen.getByRole('tab', { name: /one/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Assign Color' }));
    return screen.getByRole('listbox', { name: 'Choose a color' });
  };

  openPicker();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByRole('listbox')).toBeNull();
  openPicker();
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole('listbox')).toBeNull();

  fireEvent.click(within(openPicker()).getByRole('option', { name: '#7b61ff' }));
  expect(workspace('one')?.tabColor).toBe('#7b61ff');
  expect(screen.queryByRole('listbox')).toBeNull();
});

describe('saving', () => {
  it('writes a rename at once and a resize later', async () => {
    await start([row('one', [{ id: 'a' }, { id: 'b' }], true)]);
    await waitFor(() => expect(savedNames().length).toBeGreaterThan(0), { timeout: 3000 });
    vi.useFakeTimers();
    vi.mocked(invoke).mockClear();

    act(() => useWorkspaceStore.getState().renameWorkspace('one', 'Renamed'));
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(savedNames()).toEqual([expect.objectContaining({ name: 'Renamed' })]);

    const resized: LayoutNode = { type: 'split', direction: 'horizontal', ratio: 0.7, children: [leaf('a'), leaf('b')] };
    act(() =>
      useWorkspaceStore.setState((s) => ({ workspaces: s.workspaces.map((w) => ({ ...w, layout: resized })) })),
    );
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(savedNames()).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(1100));
    expect(savedNames()).toHaveLength(2);
  });
});

it('starts even when the workspaces cannot be loaded, and says so', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await start(new Error('database is locked'));

  expect(screen.getByRole('heading', { name: 'Turbine' })).toBeTruthy();
  expect(useNotificationStore.getState().notifications).toHaveLength(1);
});

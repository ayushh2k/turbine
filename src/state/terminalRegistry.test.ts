import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { usePtyStatusStore } from '../hooks/usePtyStatus';
import type { PaneConfig, Workspace } from '../types';
import { getTerminal, registerTerminal, type LiveTerminal } from './terminalRegistry';
import { useWorkspaceStore } from './workspaceStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => new ArrayBuffer(0)) }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));

function pane(id: string, workspaceId: string, type: PaneConfig['type'] = 'terminal'): PaneConfig {
  return {
    id, workspaceId, type, workingDirectory: '.', startupCommand: null, autoLaunch: false,
    envVars: {}, label: null, title: null, taskId: null,
  };
}

function workspace(id: string, panes: PaneConfig[]): Workspace {
  return {
    ...useWorkspaceStore.getState().createWorkspace(id),
    id,
    panes,
  };
}

function open(paneId: string) {
  const dispose = vi.fn();
  const live = { terminal: { dispose, write: vi.fn() }, fitAddon: {}, searchAddon: {} };
  registerTerminal(paneId, live as unknown as LiveTerminal);
  usePtyStatusStore.getState().setStatus(paneId, 'running', null);
  return dispose;
}

const killed = () =>
  vi.mocked(invoke).mock.calls.filter(([c]) => c === 'pty_kill').map(([, args]) => args);

beforeEach(() => {
  useWorkspaceStore.setState({ workspaces: [] });
  vi.mocked(invoke).mockClear();
});

describe('terminals of closed panes', () => {
  it('end when their pane goes away, even with nothing mounted', () => {
    useWorkspaceStore.setState({ workspaces: [workspace('w', [pane('a', 'w'), pane('b', 'w')])] });
    const disposeA = open('a');
    const disposeB = open('b');

    useWorkspaceStore.setState({ workspaces: [workspace('w', [pane('b', 'w')])] });

    expect(killed()).toEqual([{ paneId: 'a' }]);
    expect(disposeA).toHaveBeenCalledOnce();
    expect(disposeB).not.toHaveBeenCalled();
    expect(getTerminal('a')).toBeUndefined();
    expect(usePtyStatusStore.getState().statuses.has('a')).toBe(false);
  });

  it('end when the pane becomes something other than a terminal', () => {
    useWorkspaceStore.setState({ workspaces: [workspace('w', [pane('c', 'w')])] });
    open('c');
    useWorkspaceStore.setState({ workspaces: [workspace('w', [pane('c', 'w', 'task_board')])] });
    expect(killed()).toEqual([{ paneId: 'c' }]);
  });

  it('keep running when the pane moves to another workspace', () => {
    useWorkspaceStore.setState({ workspaces: [workspace('w', [pane('d', 'w'), pane('e', 'w')])] });
    open('d');
    useWorkspaceStore.setState({
      workspaces: [workspace('w', [pane('e', 'w')]), workspace('new', [pane('d', 'new')])],
    });
    expect(killed()).toEqual([]);
    expect(getTerminal('d')).toBeDefined();
  });
});

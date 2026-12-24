// @vitest-environment jsdom
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogEntry } from '../../../types';
import type { RustLogSourceConfig } from '../../../utils/logStreamManager';

interface FakeProcess {
  command: string | null;
  /** A command typed into a shell leaves the shell running when it ends. */
  endsWithCommand: boolean;
  output: string;
}

type EventHandler = (event: { payload: { pane_id: string; exit_code?: number | null } }) => void;

const backend = vi.hoisted(() => ({
  savedSources: new Map<string, unknown[]>(),
  processes: new Map<string, FakeProcess>(),
  launched: [] as string[],
  spawnDelayMs: 0,
  handlers: new Map<string, Set<EventHandler>>(),
}));

function run(process: FakeProcess, command: string) {
  process.command ??= command;
  backend.launched.push(command);
}

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    const paneId = String(args.paneId);
    switch (cmd) {
      case 'load_log_sources':
        return backend.savedSources.get(paneId) ?? [];
      case 'load_filter_presets':
        return [];
      case 'pty_spawn': {
        if (backend.spawnDelayMs) await new Promise((r) => setTimeout(r, backend.spawnDelayMs));
        if (backend.processes.has(paneId)) return false;
        const process: FakeProcess = {
          command: null,
          endsWithCommand: typeof args.command === 'string',
          output: '',
        };
        backend.processes.set(paneId, process);
        if (typeof args.command === 'string') run(process, args.command);
        return true;
      }
      case 'pty_write': {
        const process = backend.processes.get(paneId);
        if (!process || !Array.isArray(args.data)) throw new Error('no such PTY');
        run(process, new TextDecoder().decode(Uint8Array.from(args.data)).trim());
        return null;
      }
      case 'pty_kill':
        backend.processes.delete(paneId);
        return null;
      case 'pty_take_output': {
        const process = backend.processes.get(paneId);
        const output = process?.output ?? '';
        if (process) process.output = '';
        return new TextEncoder().encode(output).buffer;
      }
      default:
        return null;
    }
  },
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    listen: async (event: string, handler: EventHandler) => {
      const handlers = backend.handlers.get(event) ?? new Set<EventHandler>();
      backend.handlers.set(event, handlers.add(handler));
      return () => void handlers.delete(handler);
    },
  }),
}));

import { LogDashboardPane } from './LogDashboardPane';
import { useLogDashboardStore } from '../../../state/logDashboardStore';
import { useWorkspaceStore } from '../../../state/workspaceStore';

const VIEWPORT_HEIGHT = 560;

function emitEvent(name: string, payload: { pane_id: string; exit_code?: number | null }) {
  backend.handlers.get(name)?.forEach((handler) => handler({ payload }));
}

function processRunning(command: string): [string, FakeProcess] {
  const found = [...backend.processes].find(([, process]) => process.command?.includes(command));
  if (!found) throw new Error(`"${command}" is not running`);
  return found;
}

async function settle(ms = 600) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

async function print(command: string, output: string) {
  const [ptyId, process] = processRunning(command);
  process.output += output;
  emitEvent('pty_data_ready', { pane_id: ptyId });
  await settle();
}

async function endCommand(command: string, exitCode: number | null) {
  const [ptyId, process] = processRunning(command);
  if (process.endsWithCommand) emitEvent('pty_exit', { pane_id: ptyId, exit_code: exitCode });
  await settle();
}

function customSource(id: string, command: string): RustLogSourceConfig {
  return {
    id,
    pane_id: 'logs',
    source_type: 'custom_command',
    display_name: `label-${id}`,
    color: '#00e5c8',
    params_json: JSON.stringify({ command }),
    sort_order: 0,
  };
}

function openWorkspace() {
  return useWorkspaceStore.getState().createWorkspace('Logs', {
    layout: { type: 'leaf', paneId: 'logs' },
    panes: [{ id: 'logs', type: 'log_dashboard' }],
  });
}

async function showDashboard() {
  const view = render(
    createElement(LogDashboardPane, { paneId: 'logs', workspaceId: 'w', onFocus: () => {} }),
  );
  await settle();
  return view;
}

function logEntries(count: number): LogEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `entry-${i}`,
    sourceId: 'a',
    sourceLabel: 'label-a',
    sourceColor: '#00e5c8',
    timestamp: new Date(0),
    level: 'info',
    message: `message ${i}`,
    rawText: `message ${i}`,
  }));
}

/** Rows on screen as [source label, message]. */
function shownRows(): Array<[string, string]> {
  return [...document.querySelectorAll('.log-entry-row')].map((row) => [
    row.querySelector('.log-entry-row__source-badge')?.textContent ?? '',
    row.querySelector('.log-entry-row__message')?.textContent ?? '',
  ]);
}

function sourceItem(id: string): HTMLElement {
  const item = screen.getByText(`label-${id}`, { selector: '.log-source-panel__source-name' });
  const element = item.closest('.log-source-panel__source-item');
  if (!(element instanceof HTMLElement)) throw new Error(`source ${id} is not listed`);
  return element;
}

function pressInSource(id: string, name: string) {
  const button = [...sourceItem(id).querySelectorAll('button')].find((b) => b.textContent === name);
  if (!button) throw new Error(`source ${id} has no ${name} button`);
  fireEvent.click(button);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT_HEIGHT);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    const spacer = this.querySelector('.log-virtual-list__spacer');
    return spacer instanceof HTMLElement ? parseFloat(spacer.style.height) : 0;
  });
});

afterEach(async () => {
  cleanup();
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
  await settle();
  backend.savedSources.clear();
  backend.processes.clear();
  backend.launched.length = 0;
  backend.spawnDelayMs = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('log dashboard sources', () => {
  it('runs the command of a saved source once', async () => {
    backend.savedSources.set('logs', [customSource('a', './collect-logs.sh')]);
    openWorkspace();
    await showDashboard();
    expect(backend.launched).toEqual(['./collect-logs.sh']);
  });

  it('keeps the other sources working when one is removed', async () => {
    backend.savedSources.set('logs', [customSource('a', 'stream-a'), customSource('b', 'stream-b')]);
    openWorkspace();
    await showDashboard();
    fireEvent.click(screen.getByLabelText('Manage log sources'));
    pressInSource('a', 'Remove');
    await settle();

    await print('stream-b', 'from b\r\n');
    expect(shownRows()).toEqual([['label-b', 'from b']]);
    expect([...backend.processes.values()].map((p) => p.command)).toEqual(['stream-b']);
  });

  it('shows the last output of a command, even without a line break', async () => {
    backend.savedSources.set('logs', [customSource('a', 'stream-a')]);
    openWorkspace();
    await showDashboard();
    processRunning('stream-a')[1].output = 'one\r\nlast words';
    await endCommand('stream-a', 0);
    expect(shownRows().map(([, message]) => message)).toEqual(['one', 'last words']);
  });

  it('ends a source that is removed while its command is starting', async () => {
    backend.savedSources.set('logs', [customSource('a', 'stream-a')]);
    backend.spawnDelayMs = 5_000;
    openWorkspace();
    await showDashboard();
    fireEvent.click(screen.getByLabelText('Manage log sources'));
    pressInSource('a', 'Remove');
    await settle(20_000);
    expect(backend.processes.size).toBe(0);
  });

  it.each([1, 0, null])('offers Reconnect after an exit with code %s', async (exitCode) => {
    backend.savedSources.set('logs', [customSource('a', 'stream-a')]);
    openWorkspace();
    await showDashboard();
    fireEvent.click(screen.getByLabelText('Manage log sources'));
    await endCommand('stream-a', exitCode);

    pressInSource('a', 'Reconnect');
    await settle();
    expect(backend.launched).toEqual(['stream-a', 'stream-a']);
    await print('stream-a', 'back again\r\n');
    expect(shownRows()).toEqual([['label-a', 'back again']]);
  });

  it('keeps sources, logs and filter while the pane is unmounted', async () => {
    backend.savedSources.set('logs', [customSource('a', 'stream-a')]);
    openWorkspace();
    const view = await showDashboard();
    await print('stream-a', 'first\r\n');
    fireEvent.change(screen.getByLabelText('Filter log entries by regex'), { target: { value: 'i' } });

    view.unmount();
    await settle();
    await print('stream-a', 'while hidden\r\nno match\r\n');
    await showDashboard();

    expect(backend.launched).toEqual(['stream-a']);
    expect(shownRows().map(([, message]) => message)).toEqual(['first', 'while hidden']);
    expect(screen.getByLabelText('Filter log entries by regex')).toHaveProperty('value', 'i');
  });

  it('ends every source when its workspace closes while the pane is hidden', async () => {
    backend.savedSources.set('logs', [customSource('a', 'stream-a'), customSource('b', 'stream-b')]);
    const workspace = openWorkspace();
    const view = await showDashboard();
    view.unmount();
    useWorkspaceStore.getState().deleteWorkspace(workspace.id);
    await settle();
    expect(backend.processes.size).toBe(0);
    expect(useLogDashboardStore.getState().dashboards.size).toBe(0);
  });
});

describe('log dashboard list', () => {
  async function showEntries(count: number) {
    backend.savedSources.set('logs', [customSource('a', 'stream-a')]);
    openWorkspace();
    const view = await showDashboard();
    act(() => useLogDashboardStore.getState().addEntries('logs', logEntries(count)));
    await settle();
    return view;
  }

  function scrollTo(top: number) {
    const list = document.querySelector('.log-virtual-list');
    if (!list) throw new Error('no list');
    list.scrollTop = top;
    fireEvent.scroll(list);
  }

  it('freezes the rows while paused, also across a remount', async () => {
    const view = await showEntries(3);
    fireEvent.click(screen.getByLabelText('Pause'));
    await print('stream-a', 'new line\r\n');
    const paused = [0, 1, 2].map((i) => ['label-a', `message ${i}`]);
    expect(shownRows()).toEqual(paused);

    view.unmount();
    await showDashboard();
    expect(shownRows()).toEqual(paused);

    fireEvent.click(screen.getByLabelText('Resume'));
    expect(shownRows()).toHaveLength(4);
  });

  it('draws the newest rows after a large batch', async () => {
    await showEntries(1000);
    expect(shownRows()).toContainEqual(['label-a', 'message 999']);
  });

  it('draws the rows at the scroll position of a quiet log', async () => {
    await showEntries(1000);
    act(() => useLogDashboardStore.getState().setAutoScroll('logs', false));
    for (const row of [900, 500]) {
      scrollTo(row * 28);
      await settle();
      expect(shownRows().map(([, message]) => message)).toContain(`message ${row}`);
    }
  });

  it('shows a prompt that has no line break', async () => {
    backend.savedSources.set('logs', [customSource('a', 'ssh host')]);
    openWorkspace();
    await showDashboard();
    await print('ssh host', 'Password: ');
    await settle(1_000);
    expect(shownRows()).toEqual([['label-a', 'Password:']]);
  });

  it('joins lines and characters that arrive in pieces, without terminal codes', async () => {
    backend.savedSources.set('logs', [customSource('a', 'stream-a')]);
    openWorkspace();
    await showDashboard();
    await print('stream-a', '\x1b[31mERR');
    await print('stream-a', 'OR\x1b[0m failed\r\n');
    expect(shownRows()).toEqual([['label-a', 'ERROR failed']]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { spawnPaneSession } from './terminalSession';
import { useSettingsStore } from './settingsStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const running = new Set<string>();
let typed: { paneId: string; text: string; at: number }[] = [];
let commands: Record<string, unknown> = {};

beforeEach(() => {
  vi.useFakeTimers();
  running.clear();
  typed = [];
  commands = {};
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    const { paneId, data, command: run } = args as { paneId: string; data: number[]; command: unknown };
    if (command === 'pty_spawn') {
      if (running.has(paneId)) return false;
      running.add(paneId);
      commands[paneId] = run;
      return true;
    }
    if (command === 'pty_write') {
      typed.push({ paneId, text: new TextDecoder().decode(new Uint8Array(data)), at: Date.now() });
    }
    return undefined;
  });
});

afterEach(() => vi.useRealTimers());

describe('spawnPaneSession', () => {
  it('spaces startup commands by the launch delay without delaying the shells', async () => {
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, agentLaunchDelay: 500 } }));
    const start = Date.now();
    const panes = ['a', 'b', 'c'].map((paneId) =>
      spawnPaneSession({ paneId, startup: { kind: 'typed', command: `run ${paneId}` } }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect([...running]).toEqual(['a', 'b', 'c']);
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all(panes);
    expect(typed.map((t) => ({ ...t, at: t.at - start }))).toEqual([
      { paneId: 'a', text: 'run a\n', at: 0 },
      { paneId: 'b', text: 'run b\n', at: 500 },
      { paneId: 'c', text: 'run c\n', at: 1000 },
    ]);
  });

  it('runs a one-off job as the process of the pane, so the pane exits with it', async () => {
    await spawnPaneSession({ paneId: 'agent', startup: { kind: 'process', command: 'claude -p hi' } });
    expect(commands.agent).toBe('claude -p hi');
    expect(typed).toEqual([]);
  });

  it('does not repeat the startup command for a shell that is still running', async () => {
    await spawnPaneSession({ paneId: 'p' });
    await spawnPaneSession({ paneId: 'p', startup: { kind: 'typed', command: 'again' } });
    await vi.runAllTimersAsync();
    expect(typed).toEqual([]);
  });
});

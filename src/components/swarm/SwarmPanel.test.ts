// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SwarmAgent, SwarmRun } from '../../types';

const backend = vi.hoisted(() => ({
  calls: new Array<{ command: string; args: unknown }>(),
  replies: new Map<string, () => unknown>(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: unknown) => {
    backend.calls.push({ command, args });
    return backend.replies.get(command)?.() ?? [];
  },
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));

import { useSwarmStore } from '../../state/swarmStore';
import { SwarmPanel } from './SwarmPanel';

const run: SwarmRun = {
  id: 'run-1',
  task_id: null,
  project_path: '/a',
  status: 'Running',
  current_role: 'Builder',
  prompt: null,
  started_at: '2026-04-08T12:00:00.000Z',
  updated_at: '2026-04-08 12:00:00',
};

const agent: SwarmAgent = {
  id: 'agent-1',
  swarm_run_id: run.id,
  preset_id: 'preset',
  pane_id: 'swarm-pane-1',
  role: 'Builder',
  command: 'work',
  status: 'running',
  exit_code: null,
  output_summary: null,
  started_at: '2026-04-08 12:00:00',
  completed_at: null,
};

let root: Root;
let container: HTMLElement;

async function render() {
  await act(async () => root.render(createElement(SwarmPanel, { projectPath: '/a', workspaceId: 'w' })));
}

async function click(label: string) {
  const button = [...container.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label || b.title === label,
  );
  if (!button) throw new Error(`No button "${label}"`);
  await act(async () => button.click());
}

const commands = () => backend.calls.map((call) => call.command);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  backend.calls.length = 0;
  backend.replies.clear();
  useSwarmStore.setState(useSwarmStore.getInitialState());
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('SwarmPanel', () => {
  it('ends the agents of a run that is cancelled', async () => {
    backend.replies.set('load_swarm_runs', () => [run]);
    useSwarmStore.setState({ activeRunId: run.id });
    await render();
    await click('Cancel');
    expect(commands()).toContain('swarm_cancel_run');
  });

  it('starts the waiting steps of a run that is resumed', async () => {
    backend.replies.set('load_swarm_runs', () => [{ ...run, status: 'Paused' }]);
    useSwarmStore.setState({ activeRunId: run.id });
    await render();
    await click('Resume');
    expect(commands()).toContain('swarm_resume_run');
  });

  it('says why an agent preset cannot be deleted', async () => {
    const preset = { id: 'p', name: 'Claude', role: 'Builder', cli_command_template: 'claude' };
    backend.replies.set('load_agent_presets', () => [preset]);
    backend.replies.set('delete_agent_preset', () => Promise.reject('Still in use'));
    await render();
    await click('Settings');
    await click('Delete');
    expect(container.textContent).toContain('Still in use');
    expect(container.textContent).toContain('Claude');
  });

  it('shows the age of an agent independent of the time zone', async () => {
    vi.stubEnv('TZ', 'Asia/Kolkata');
    vi.setSystemTime('2026-04-08T12:05:00Z');
    backend.replies.set('load_swarm_runs', () => [run]);
    backend.replies.set('load_swarm_agents', () => [agent]);
    useSwarmStore.setState({ activeRunId: run.id });
    await render();
    expect(container.querySelector('.agent-card__time')?.textContent).toBe('5m ago');
    vi.useRealTimers();
  });
});

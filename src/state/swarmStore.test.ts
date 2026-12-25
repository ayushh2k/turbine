import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SwarmAgent, SwarmRun, WorkflowStep, Workspace } from '../types';

type ExitHandler = (event: { payload: { pane_id: string; exit_code: number | null } }) => unknown;

interface Args {
  run?: SwarmRun;
  steps?: WorkflowStep[];
  runId?: string;
  swarmRunId?: string;
  projectPath?: string;
}

const backend = vi.hoisted(() => ({
  runs: new Map<string, SwarmRun>(),
  agents: new Map<string, SwarmAgent>(),
  steps: new Map<string, WorkflowStep>(),
  calls: new Array<{ command: string; args: Args }>(),
  engine: new Map<string, (args: Args) => unknown>(),
  fireExit: null as ExitHandler | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: Args = {}) => {
    backend.calls.push({ command, args });
    const engine = backend.engine.get(command);
    if (engine) return engine(args);
    switch (command) {
      case 'pty_take_output':
        return new ArrayBuffer(0);
      case 'save_swarm_run':
        if (args.run) backend.runs.set(args.run.id, args.run);
        return null;
      case 'save_workflow_steps':
        for (const step of args.steps ?? []) backend.steps.set(step.id, step);
        return null;
      case 'load_swarm_runs':
        return [...backend.runs.values()].filter((run) => run.project_path === args.projectPath);
      case 'load_swarm_agents':
        return [...backend.agents.values()].filter((a) => a.swarm_run_id === args.swarmRunId);
      case 'load_workflow_steps':
        return [...backend.steps.values()].filter((s) => s.swarm_run_id === args.swarmRunId);
      default:
        return null;
    }
  },
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    listen: async (event: string, handler: ExitHandler) => {
      if (event === 'pty_exit') backend.fireExit = handler;
      return () => {};
    },
  }),
}));

import { useSwarmStore } from './swarmStore';
import { usePtyStatusStore } from '../hooks/usePtyStatus';
import { createDefaultPane, createDefaultWorkspace, useWorkspaceStore } from './workspaceStore';

const store = () => useSwarmStore.getState();
const calls = (command: string) => backend.calls.filter((call) => call.command === command);
const agentIn = (runId: string, agentId: string) =>
  store().agents.get(runId)?.find((agent) => agent.id === agentId);
const runStatus = (runId: string) => store().runs.find((run) => run.id === runId)?.status;

/** Lets every promise the store has started settle. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

let nextAgent = 0;

function newAgent(runId: string): SwarmAgent {
  nextAgent += 1;
  const agent: SwarmAgent = {
    id: `agent-${nextAgent}`,
    swarm_run_id: runId,
    preset_id: 'preset',
    pane_id: `swarm-pane-${nextAgent}`,
    role: 'Builder',
    command: 'work',
    status: 'running',
    exit_code: null,
    output_summary: null,
    started_at: null,
    completed_at: null,
  };
  backend.agents.set(agent.id, agent);
  return agent;
}

function setRunStatus(runId: string, status: SwarmRun['status']) {
  const run = backend.runs.get(runId);
  if (run) backend.runs.set(runId, { ...run, status });
}

function setAgentStatus(agentId: string, status: SwarmAgent['status']) {
  const agent = backend.agents.get(agentId);
  if (agent) backend.agents.set(agentId, { ...agent, status });
}

function step(runId: string, order: number): WorkflowStep {
  return {
    id: `${runId}:step-${order}`,
    swarm_run_id: runId,
    step_order: order,
    preset_id: 'preset',
    prompt_override: null,
    depends_on_json: '[]',
    status: 'pending',
    agent_id: null,
  };
}

let workspace: Workspace;

/** What App does with an agent that waits for its pane. */
function openPendingPanes() {
  for (const { agent, workspaceId } of store().pendingAgentPanes) {
    const pane = { ...createDefaultPane(workspaceId), id: agent.pane_id };
    useWorkspaceStore.setState((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === workspaceId ? { ...w, panes: [...w.panes, pane] } : w,
      ),
    }));
    store().consumePendingAgentPane(agent.pane_id);
  }
}

function closePaneOf(agent: SwarmAgent) {
  useWorkspaceStore.setState((s) => ({
    workspaces: s.workspaces.map((w) => ({
      ...w,
      panes: w.panes.filter((pane) => pane.id !== agent.pane_id),
    })),
  }));
}

async function startAgent({ withSteps = false } = {}) {
  const run = await store().startAdHocRun('/a', 'do it', workspace.id);
  if (withSteps) await store().saveWorkflowSteps(run.id, [step(run.id, 0), step(run.id, 1)]);
  const agent = await store().spawnAgent(run.id, 'preset', 'do it', '/a');
  openPendingPanes();
  return { run, agent };
}

function exit(agent: SwarmAgent, exitCode: number | null) {
  void backend.fireExit?.({ payload: { pane_id: agent.pane_id, exit_code: exitCode } });
}

beforeEach(async () => {
  backend.runs.clear();
  backend.agents.clear();
  backend.steps.clear();
  backend.calls.length = 0;
  backend.engine.clear();
  backend.engine.set('swarm_spawn_agent', ({ runId }) => {
    setRunStatus(String(runId), 'Running');
    return newAgent(String(runId));
  });
  backend.engine.set('swarm_advance_run', () => []);

  useSwarmStore.setState({ agents: new Map() });
  workspace = createDefaultWorkspace('one');
  useWorkspaceStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id });
  store().cleanup();
  useSwarmStore.setState(useSwarmStore.getInitialState());
  await store().initListeners();
});

describe('when an agent exits', () => {
  it.each([
    [0, 'completed'],
    [3, 'failed'],
    [null, 'cancelled'],
  ] as const)('records exit code %s as %s', async (exitCode, status) => {
    const { run, agent } = await startAgent({ withSteps: true });
    backend.engine.set('swarm_advance_run', () => new Promise(() => {}));

    exit(agent, exitCode);
    await settled();

    expect(agentIn(run.id, agent.id)?.status).toBe(status);
    expect(calls('swarm_advance_run').map((call) => call.args)).toMatchObject([
      { runId: run.id, completedAgentPaneId: agent.pane_id, exitCode },
    ]);
  });

  it('does not call an unknown result a success in the mailbox', async () => {
    const { run, agent } = await startAgent();
    exit(agent, null);
    await settled();
    expect(store().messages.get(run.id)?.[0]?.content).not.toContain('success');
  });

  it('takes the final status of a quick run from the engine', async () => {
    const { run, agent } = await startAgent();
    backend.engine.set('swarm_advance_run', () => {
      setAgentStatus(agent.id, 'completed');
      setRunStatus(run.id, 'Completed');
      return [];
    });
    exit(agent, 0);
    await settled();
    expect(runStatus(run.id)).toBe('Completed');
    expect(calls('swarm_advance_run')).toHaveLength(1);
  });

  it('opens a pane for the next agent while another project is on screen', async () => {
    const { run, agent } = await startAgent({ withSteps: true });
    await store().loadRuns('/b');
    backend.engine.set('swarm_advance_run', () => [newAgent(run.id)]);

    exit(agent, 0);
    await settled();

    expect(store().pendingAgentPanes).toMatchObject([
      { workspaceId: workspace.id, projectPath: '/a', agent: { swarm_run_id: run.id } },
    ]);
  });

  it('opens the pane of the next agent elsewhere when its workspace was deleted', async () => {
    const { run, agent } = await startAgent({ withSteps: true });
    const other = { ...createDefaultWorkspace('two'), panes: workspace.panes };
    const pane = { ...createDefaultPane(other.id), id: agent.pane_id };
    useWorkspaceStore.setState({
      workspaces: [{ ...other, panes: [pane] }],
      activeWorkspaceId: other.id,
    });
    backend.engine.set('swarm_advance_run', () => [newAgent(run.id)]);

    exit(agent, 0);
    await settled();

    expect(store().pendingAgentPanes).toMatchObject([{ workspaceId: other.id }]);
  });
});

describe('loadRuns', () => {
  it('drops runs of the project that no longer exist and keeps other projects', async () => {
    const a = await store().startAdHocRun('/a');
    const b = await store().startAdHocRun('/b');
    backend.runs.delete(a.id);
    await store().loadRuns('/a');
    expect(store().runs.map((run) => run.id)).toEqual([b.id]);
  });
});

describe('stopping an agent', () => {
  it('keeps it cancelled when the exit arrives before the backend answers', async () => {
    const { run, agent } = await startAgent({ withSteps: true });
    let answer = () => {};
    backend.engine.set(
      'swarm_kill_agent',
      () =>
        new Promise<void>((resolve) => {
          answer = () => {
            setAgentStatus(agent.id, 'cancelled');
            setRunStatus(run.id, 'Failed');
            resolve();
          };
        }),
    );

    const stopped = store().killAgent(agent.id);
    exit(agent, null);
    await settled();
    answer();
    await stopped;

    expect(calls('swarm_advance_run')).toHaveLength(0);
    expect(agentIn(run.id, agent.id)?.status).toBe('cancelled');
    expect(runStatus(run.id)).toBe('Failed');
  });

  it('shows the agent as running again when the backend could not stop it', async () => {
    const { run, agent } = await startAgent();
    backend.engine.set('swarm_kill_agent', () => Promise.reject('locked'));
    await expect(store().killAgent(agent.id)).rejects.toBe('locked');
    expect(agentIn(run.id, agent.id)?.status).toBe('running');
  });
});

describe('closing the pane of an agent', () => {
  it('cancels an agent that is still running', async () => {
    const { run, agent } = await startAgent();
    backend.engine.set('swarm_kill_agent', () => {
      setAgentStatus(agent.id, 'cancelled');
      setRunStatus(run.id, 'Failed');
    });
    closePaneOf(agent);
    await settled();
    expect(calls('swarm_kill_agent').map((call) => call.args)).toEqual([{ agentId: agent.id }]);
    expect(agentIn(run.id, agent.id)?.status).toBe('cancelled');
    expect(runStatus(run.id)).toBe('Failed');
  });

  it('leaves an agent alone that had already finished', async () => {
    const { agent } = await startAgent();
    backend.engine.set('swarm_advance_run', () => {
      setAgentStatus(agent.id, 'completed');
      return [];
    });
    exit(agent, 0);
    closePaneOf(agent);
    await settled();
    expect(calls('swarm_kill_agent')).toHaveLength(0);
  });

  it('leaves an agent alone whose pane moved to another workspace', async () => {
    const { run, agent } = await startAgent();
    useWorkspaceStore.getState().detachPane(workspace.id, agent.pane_id);
    await settled();
    expect(calls('swarm_kill_agent')).toHaveLength(0);
    expect(agentIn(run.id, agent.id)?.status).toBe('running');
  });
});

describe('cancelling a run', () => {
  it('ends the run and ignores the exits of its agents', async () => {
    const { run, agent } = await startAgent({ withSteps: true });
    backend.engine.set('swarm_cancel_run', () => {
      setAgentStatus(agent.id, 'cancelled');
      setRunStatus(run.id, 'Failed');
    });

    const cancelled = store().cancelRun(run.id);
    exit(agent, 0);
    await cancelled;
    await settled();

    expect(calls('swarm_cancel_run').map((call) => call.args)).toEqual([{ runId: run.id }]);
    expect(calls('swarm_advance_run')).toHaveLength(0);
    expect(agentIn(run.id, agent.id)?.status).toBe('cancelled');
    expect(runStatus(run.id)).toBe('Failed');
  });
});

describe('the pane of an agent that was stopped', () => {
  const paneStatus = (paneId: string) => usePtyStatusStore.getState().statuses.get(paneId)?.status;

  it.each([
    ['Stop', (_runId: string, agentId: string) => store().killAgent(agentId)],
    ['Cancel', (runId: string, _agentId: string) => store().cancelRun(runId)],
  ])('no longer counts as running after %s', async (_name, end) => {
    const { run, agent } = await startAgent();
    usePtyStatusStore.getState().setStatus(agent.pane_id, 'running', null);
    await end(run.id, agent.id);
    expect(paneStatus(agent.pane_id)).toBe('errored');
  });
});

describe('resuming a run', () => {
  it('opens panes for the agents that were waiting', async () => {
    const { run } = await startAgent({ withSteps: true });
    await store().updateRunStatus(run.id, 'Paused', null);
    backend.engine.set('swarm_resume_run', () => {
      setRunStatus(run.id, 'Running');
      return [newAgent(run.id)];
    });
    await store().resumeRun(run.id);
    expect(store().pendingAgentPanes).toMatchObject([{ workspaceId: workspace.id }]);
    expect(runStatus(run.id)).toBe('Running');
  });
});

describe('restarting an agent', () => {
  it('replaces it and leaves the run running', async () => {
    const { run, agent } = await startAgent();
    backend.engine.set('swarm_restart_agent', () => {
      setAgentStatus(agent.id, 'cancelled');
      return newAgent(run.id);
    });
    const next = await store().restartAgent(agent);
    expect(agentIn(run.id, agent.id)?.status).toBe('cancelled');
    expect(agentIn(run.id, next.id)?.status).toBe('running');
    expect(store().pendingAgentPanes.map((item) => item.agent.id)).toEqual([next.id]);
    expect(runStatus(run.id)).toBe('Running');
  });
});

describe('spawning the first agents of a workflow', () => {
  it('shows their steps as running', async () => {
    const run = await store().startAdHocRun('/a', 'do it', workspace.id);
    await store().saveWorkflowSteps(run.id, [step(run.id, 0), step(run.id, 1)]);
    backend.engine.set('swarm_spawn_agent', () => {
      const agent = newAgent(run.id);
      const first = step(run.id, 0);
      backend.steps.set(first.id, { ...first, status: 'running', agent_id: agent.id });
      return agent;
    });

    const agent = await store().spawnAgent(run.id, 'preset', null, '/a');

    expect(store().workflowSteps.get(run.id)?.[0]).toMatchObject({
      status: 'running',
      agent_id: agent.id,
    });
  });
});

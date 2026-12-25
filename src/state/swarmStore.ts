import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import type { SwarmRun, SwarmAgent, AgentStatus, MailboxMessage, SwarmStatus, WorkflowStep, Task, Workspace } from '../types';
import { attachPtyConsumer, flushPtyOutput } from '../utils/ptyData';
import { usePtyStatusStore } from '../hooks/usePtyStatus';
import { useWorkspaceStore } from './workspaceStore';

const OUTPUT_BUFFER_MAX = 10 * 1024; // 10KB rolling buffer per agent
let listenerInitPromise: Promise<void> | null = null;
/** Agents whose process has ended but whose last output is still being read. */
const exitingAgentIds = new Set<string>();
const outputWatchers = new Map<string, () => void>();

function unwatchOutput(paneId: string): void {
  outputWatchers.get(paneId)?.();
  outputWatchers.delete(paneId);
}

/** Strip ANSI escape sequences from raw PTY output. */
function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[^[\]]/g, '')
    .replace(/\r(?!\n)/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

function isLive(agent: SwarmAgent): boolean {
  return agent.status === 'running' || agent.status === 'pending';
}

function statusForExit(exitCode: number | null): AgentStatus {
  if (exitCode === null) return 'cancelled';
  return exitCode === 0 ? 'completed' : 'failed';
}

function describeExit(exitCode: number | null): string {
  if (exitCode === null) return 'ended without an exit code';
  return exitCode === 0 ? 'completed successfully' : `failed (exit code: ${exitCode})`;
}

interface SwarmState {
  runs: SwarmRun[];
  messages: Map<string, MailboxMessage[]>;
  agents: Map<string, SwarmAgent[]>;       // run_id → agents
  outputBuffers: Map<string, string>;       // pane_id → rolling text output
  workflowSteps: Map<string, WorkflowStep[]>; // run_id → steps
  runWorkspaceIds: Map<string, string>;
  runSourcePaneIds: Map<string, string | null>;
  pendingAgentPanes: Array<{ agent: SwarmAgent; workspaceId: string; sourcePaneId: string | null; projectPath: string }>;
  activeRunId: string | null;

  // Event listener cleanup
  _unlisteners: UnlistenFn[];

  // Init / teardown
  initListeners: () => Promise<void>;
  cleanup: () => void;

  // Run management
  loadRuns: (projectPath: string) => Promise<void>;
  loadMessages: (swarmRunId: string) => Promise<void>;
  loadAgents: (swarmRunId: string) => Promise<void>;
  startRun: (task: Task, projectPath: string) => Promise<SwarmRun>;
  startAdHocRun: (projectPath: string, prompt?: string, workspaceId?: string, sourcePaneId?: string | null) => Promise<SwarmRun>;
  updateRunStatus: (runId: string, status: SwarmStatus, currentRole: string | null) => Promise<void>;
  postMessage: (swarmRunId: string, senderRole: string, content: string) => Promise<void>;
  setActiveRun: (runId: string | null) => void;
  deleteRun: (runId: string) => Promise<void>;
  consumePendingAgentPane: (paneId: string) => void;

  // Agent execution
  spawnAgent: (runId: string, presetId: string, prompt: string | null, cwd: string, taskTitle?: string, taskDescription?: string) => Promise<SwarmAgent>;
  killAgent: (agentId: string) => Promise<void>;
  restartAgent: (agent: SwarmAgent) => Promise<SwarmAgent>;
  cancelRun: (runId: string) => Promise<void>;
  resumeRun: (runId: string) => Promise<void>;

  // Workflow
  saveWorkflowSteps: (runId: string, steps: WorkflowStep[]) => Promise<void>;
  loadWorkflowSteps: (runId: string) => Promise<void>;
}

export const useSwarmStore = create<SwarmState>((set, get) => {
  const appendSwarmOutput = (pane_id: string, text: string) => {
    set((s) => {
      const next = new Map(s.outputBuffers);
      const existing = next.get(pane_id) ?? '';
      let updated = existing + text;
      // Rolling buffer: keep last OUTPUT_BUFFER_MAX chars
      if (updated.length > OUTPUT_BUFFER_MAX) {
        updated = updated.slice(updated.length - OUTPUT_BUFFER_MAX);
      }
      next.set(pane_id, updated);
      return { outputBuffers: next };
    });
  };
  const watchOutput = (paneId: string) => {
    if (outputWatchers.has(paneId)) return;
    const decoder = new TextDecoder();
    outputWatchers.set(
      paneId,
      attachPtyConsumer(paneId, {
        onBytes: (bytes) => appendSwarmOutput(paneId, decoder.decode(bytes, { stream: true })),
      }),
    );
  };

  const findAgent = (matches: (agent: SwarmAgent) => boolean) =>
    [...get().agents.values()].flat().find(matches);

  const updateAgents = (agentIds: string[], patch: Partial<SwarmAgent>) => {
    set((s) => ({
      agents: new Map(
        [...s.agents].map(([runId, list]) => [
          runId,
          list.map((a) => (agentIds.includes(a.id) ? { ...a, ...patch } : a)),
        ]),
      ),
    }));
  };

  /** Lists agents that the backend has recorded and queues a pane for each to run in. */
  const addAgents = (runId: string, added: SwarmAgent[]) => {
    if (added.length === 0) return;
    added.forEach((agent) => watchOutput(agent.pane_id));
    const { workspaces, activeWorkspaceId } = useWorkspaceStore.getState();
    set((s) => {
      const nextAgents = new Map(s.agents);
      nextAgents.set(runId, [...(nextAgents.get(runId) ?? []), ...added]);
      const startedIn = s.runWorkspaceIds.get(runId);
      const workspaceId = workspaces.find((w) => w.id === startedIn)?.id ?? activeWorkspaceId;
      const sourcePaneId = s.runSourcePaneIds.get(runId) ?? null;
      const projectPath = s.runs.find((r) => r.id === runId)?.project_path;
      const pendingAgentPanes = workspaceId && projectPath
        ? [
            ...s.pendingAgentPanes,
            ...added.map((agent) => ({ agent, workspaceId, sourcePaneId, projectPath })),
          ]
        : s.pendingAgentPanes;
      return { agents: nextAgents, pendingAgentPanes };
    });
  };

  /** Reads back what the engine decided about a run. */
  const refreshRun = async (runId: string) => {
    const projectPath = get().runs.find((r) => r.id === runId)?.project_path;
    await Promise.all([
      get().loadAgents(runId),
      get().loadWorkflowSteps(runId),
      projectPath ? get().loadRuns(projectPath) : null,
    ]);
  };

  /**
   * Shows live agents as cancelled while the backend ends them. This comes first so
   * that an exit reported in the meantime is not taken for a result.
   */
  const cancelWhile = async <T>(agents: SwarmAgent[], end: () => Promise<T>): Promise<T> => {
    const live = agents.filter(isLive);
    const ids = live.map((a) => a.id);
    updateAgents(ids, { status: 'cancelled', completed_at: new Date().toISOString() });
    try {
      const result = await end();
      const openPanes = new Set(agentPaneIds(useWorkspaceStore.getState().workspaces));
      for (const { pane_id } of live) {
        unwatchOutput(pane_id);
        // The backend reports no exit for a process it was asked to end.
        if (openPanes.has(pane_id)) usePtyStatusStore.getState().setStatus(pane_id, 'errored', null);
      }
      return result;
    } catch (e) {
      live.forEach((a) => updateAgents([a.id], a));
      throw e;
    }
  };

  const handleExit = async (paneId: string, exitCode: number | null) => {
    const agent = findAgent((a) => a.pane_id === paneId);
    if (!agent || !isLive(agent) || exitingAgentIds.has(agent.id)) return;
    const runId = agent.swarm_run_id;

    // The exit event can overtake output that is still buffered in the backend.
    exitingAgentIds.add(agent.id);
    await flushPtyOutput(paneId);
    exitingAgentIds.delete(agent.id);
    if (!findAgent((a) => a.id === agent.id && isLive(a))) return;
    unwatchOutput(paneId);

    const rawOutput = get().outputBuffers.get(paneId) ?? '';
    const outputSummary = rawOutput ? stripAnsi(rawOutput).slice(-4096) : null;
    updateAgents([agent.id], {
      status: statusForExit(exitCode),
      exit_code: exitCode,
      output_summary: outputSummary,
      completed_at: new Date().toISOString(),
    });

    void get().postMessage(runId, agent.role, `Agent ${describeExit(exitCode)}.${outputSummary ? `\n\nOutput (last 500 chars):\n${outputSummary.slice(-500)}` : ''}`);

    try {
      const next = await invoke<SwarmAgent[]>('swarm_advance_run', {
        runId,
        completedAgentPaneId: paneId,
        exitCode,
        outputSummary,
      });
      addAgents(runId, next);
      await refreshRun(runId);
    } catch (e) {
      console.error('Failed to advance swarm run', e);
    }
  };

  return {
  runs: [],
  messages: new Map(),
  agents: new Map(),
  outputBuffers: new Map(),
  workflowSteps: new Map(),
  runWorkspaceIds: new Map(),
  runSourcePaneIds: new Map(),
  pendingAgentPanes: [],
  activeRunId: null,
  _unlisteners: [],

  initListeners: async () => {
    if (get()._unlisteners.length > 0) return;
    if (listenerInitPromise) {
      await listenerInitPromise;
      return;
    }

    listenerInitPromise = (async () => {
      const unlisteners: UnlistenFn[] = [];

      const appWindow = getCurrentWebviewWindow();

      // Listen for PTY exit events from swarm agents
      const unlisten2 = await appWindow.listen<{ pane_id: string; exit_code: number | null }>('pty_exit', (event) => {
        const { pane_id, exit_code } = event.payload;
        if (pane_id.startsWith('swarm-')) void handleExit(pane_id, exit_code);
      });
      unlisteners.push(unlisten2);

      set({ _unlisteners: unlisteners });
    })();

    try {
      await listenerInitPromise;
    } finally {
      listenerInitPromise = null;
    }
  },

  cleanup: () => {
    get()._unlisteners.forEach((fn) => fn());
    set({ _unlisteners: [] });
  },

  loadRuns: async (projectPath) => {
    try {
      const runs = await invoke<SwarmRun[]>('load_swarm_runs', { projectPath });
      set((s) => ({
        runs: [...s.runs.filter((r) => r.project_path !== projectPath), ...runs],
      }));
    } catch (e) {
      console.error('Failed to load swarm runs', e);
    }
  },

  loadMessages: async (swarmRunId) => {
    try {
      const msgs = await invoke<MailboxMessage[]>('load_mailbox_messages', { swarmRunId });
      set((s) => {
        const next = new Map(s.messages);
        next.set(swarmRunId, msgs);
        return { messages: next };
      });
    } catch (e) {
      console.error('Failed to load mailbox messages', e);
    }
  },

  loadAgents: async (swarmRunId) => {
    try {
      const agents = await invoke<SwarmAgent[]>('load_swarm_agents', { swarmRunId });
      set((s) => {
        const next = new Map(s.agents);
        next.set(swarmRunId, agents);
        return { agents: next };
      });
    } catch (e) {
      console.error('Failed to load swarm agents', e);
    }
  },

  startRun: async (task, projectPath) => {
    const run: SwarmRun = {
      id: crypto.randomUUID(),
      task_id: task.id,
      project_path: projectPath,
      status: 'Initializing',
      current_role: null,
      prompt: task.description ?? task.title,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await invoke('save_swarm_run', { run });
    set((s) => ({ runs: [run, ...s.runs], activeRunId: run.id }));
    return run;
  },

  startAdHocRun: async (projectPath, prompt, workspaceId, sourcePaneId) => {
    const run: SwarmRun = {
      id: crypto.randomUUID(),
      task_id: null,
      project_path: projectPath,
      status: 'Initializing',
      current_role: null,
      prompt: prompt ?? null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await invoke('save_swarm_run', { run });
    set((s) => {
      const runWorkspaceIds = new Map(s.runWorkspaceIds);
      const runSourcePaneIds = new Map(s.runSourcePaneIds);
      if (workspaceId) {
        runWorkspaceIds.set(run.id, workspaceId);
      }
      runSourcePaneIds.set(run.id, sourcePaneId ?? null);
      return { runs: [run, ...s.runs], activeRunId: run.id, runWorkspaceIds, runSourcePaneIds };
    });
    return run;
  },

  updateRunStatus: async (runId, status, currentRole) => {
    const existing = get().runs.find((r) => r.id === runId);
    if (!existing) return;

    const updated: SwarmRun = {
      ...existing,
      status,
      current_role: currentRole,
      updated_at: new Date().toISOString(),
    };
    await invoke('save_swarm_run', { run: updated });
    set((s) => ({
      runs: s.runs.map((r) => (r.id === runId ? updated : r)),
    }));
  },

  postMessage: async (swarmRunId, senderRole, content) => {
    const msg: MailboxMessage = {
      id: crypto.randomUUID(),
      swarm_run_id: swarmRunId,
      sender_role: senderRole,
      content,
      created_at: new Date().toISOString(),
    };
    await invoke('save_mailbox_message', { message: msg });
    set((s) => {
      const next = new Map(s.messages);
      const existing = next.get(swarmRunId) ?? [];
      next.set(swarmRunId, [...existing, msg]);
      return { messages: next };
    });
  },

  setActiveRun: (runId) => set({ activeRunId: runId }),

  consumePendingAgentPane: (paneId) => {
    set((s) => ({
      pendingAgentPanes: s.pendingAgentPanes.filter((item) => item.agent.pane_id !== paneId),
    }));
  },

  deleteRun: async (runId) => {
    try {
      await invoke('delete_swarm_run', { runId });
      get().agents.get(runId)?.forEach((a) => unwatchOutput(a.pane_id));
      set((s) => {
        const nextAgents = new Map(s.agents);
        nextAgents.delete(runId);
        const nextMessages = new Map(s.messages);
        nextMessages.delete(runId);
        const nextSteps = new Map(s.workflowSteps);
        nextSteps.delete(runId);
        const nextWorkspaceIds = new Map(s.runWorkspaceIds);
        nextWorkspaceIds.delete(runId);
        const nextSourcePaneIds = new Map(s.runSourcePaneIds);
        nextSourcePaneIds.delete(runId);
        return {
          runs: s.runs.filter((r) => r.id !== runId),
          agents: nextAgents,
          messages: nextMessages,
          workflowSteps: nextSteps,
          runWorkspaceIds: nextWorkspaceIds,
          runSourcePaneIds: nextSourcePaneIds,
          pendingAgentPanes: s.pendingAgentPanes.filter((item) => item.agent.swarm_run_id !== runId),
          activeRunId: s.activeRunId === runId ? null : s.activeRunId,
        };
      });
    } catch (e) {
      console.error('Failed to delete swarm run', e);
    }
  },

  spawnAgent: async (runId, presetId, prompt, cwd, taskTitle, taskDescription) => {
    const agent = await invoke<SwarmAgent>('swarm_spawn_agent', {
      runId,
      presetId,
      prompt,
      cwd,
      env: null,
      taskTitle: taskTitle ?? null,
      taskDescription: taskDescription ?? null,
    });

    addAgents(runId, [agent]);
    set((s) => {
      const nextOutputBuffers = new Map(s.outputBuffers);
      nextOutputBuffers.set(agent.pane_id, '');

      // Also update the run status to Running
      const nextRuns = s.runs.map((r) =>
        r.id === runId ? { ...r, status: 'Running' as SwarmStatus, current_role: agent.role } : r,
      );

      return { outputBuffers: nextOutputBuffers, runs: nextRuns };
    });

    // The backend has linked the agent to its step, if the run has any.
    if (get().workflowSteps.get(runId)?.length) await get().loadWorkflowSteps(runId);

    return agent;
  },

  killAgent: async (agentId) => {
    const agent = findAgent((a) => a.id === agentId);
    await cancelWhile(agent ? [agent] : [], () => invoke('swarm_kill_agent', { agentId }));
    if (agent) await refreshRun(agent.swarm_run_id);
  },

  restartAgent: async (agent) => {
    const next = await cancelWhile([agent], () =>
      invoke<SwarmAgent>('swarm_restart_agent', { agentId: agent.id }),
    );
    addAgents(agent.swarm_run_id, [next]);
    await refreshRun(agent.swarm_run_id);
    return next;
  },

  cancelRun: async (runId) => {
    await cancelWhile(get().agents.get(runId) ?? [], () => invoke('swarm_cancel_run', { runId }));
    await refreshRun(runId);
  },

  resumeRun: async (runId) => {
    addAgents(runId, await invoke<SwarmAgent[]>('swarm_resume_run', { runId }));
    await refreshRun(runId);
  },

  saveWorkflowSteps: async (runId, steps) => {
    await invoke('save_workflow_steps', { steps });
    set((s) => {
      const next = new Map(s.workflowSteps);
      next.set(runId, steps);
      return { workflowSteps: next };
    });
  },

  loadWorkflowSteps: async (runId) => {
    try {
      const steps = await invoke<WorkflowStep[]>('load_workflow_steps', { swarmRunId: runId });
      set((s) => {
        const next = new Map(s.workflowSteps);
        next.set(runId, steps);
        return { workflowSteps: next };
      });
    } catch (e) {
      console.error('Failed to load workflow steps', e);
    }
  },
  };
});

function agentPaneIds(workspaces: Workspace[]): string[] {
  return workspaces
    .flatMap((w) => w.panes)
    .filter((p) => p.type === 'terminal' && p.id.startsWith('swarm-'))
    .map((p) => p.id);
}

// The backend reports no exit for a pane that was closed, so an agent that lost its
// pane while it was working is noticed here.
useWorkspaceStore.subscribe((state, previous) => {
  if (state.workspaces === previous.workspaces) return;
  const open = new Set(agentPaneIds(state.workspaces));
  const closed = agentPaneIds(previous.workspaces).filter((id) => !open.has(id));
  if (closed.length === 0) return;

  const { agents, killAgent } = useSwarmStore.getState();
  for (const agent of [...agents.values()].flat()) {
    if (!closed.includes(agent.pane_id) || !isLive(agent) || exitingAgentIds.has(agent.id)) continue;
    killAgent(agent.id).catch((e) => console.error('Failed to cancel swarm agent', e));
  }
});

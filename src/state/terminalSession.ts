import { invoke } from '@tauri-apps/api/core';
import { useSettingsStore } from './settingsStore';

export type StartupCommand =
  /** Typed at the prompt of a shell that stays open afterwards. */
  | { kind: 'typed'; command: string }
  /** Runs as the pane's process, so the pane exits with the command's status. */
  | { kind: 'process'; command: string };

interface SpawnPaneSessionOptions {
  paneId: string;
  cwd?: string;
  env?: Record<string, string>;
  shell?: string | null;
  startup?: StartupCommand | null;
  cols?: number;
  rows?: number;
}

const MIN_TERMINAL_DIMENSION = 2;
const DEFAULT_TERMINAL_COLS = 80;
const DEFAULT_TERMINAL_ROWS = 24;

function normalizeDimension(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }

  return Math.max(MIN_TERMINAL_DIMENSION, Math.floor(value ?? fallback));
}

let nextLaunchAt = 0;

/** Spaces out startup commands so that restoring a workspace doesn't start them all at once. */
async function waitForLaunchSlot(): Promise<void> {
  const { agentLaunchDelay } = useSettingsStore.getState().settings;
  const now = Date.now();
  const launchAt = Math.max(now, nextLaunchAt);
  nextLaunchAt = launchAt + agentLaunchDelay;
  if (launchAt > now) await new Promise((resolve) => setTimeout(resolve, launchAt - now));
}

/** Starts a pane's shell. Does nothing if the pane still has one from an earlier mount. */
export async function spawnPaneSession({
  paneId,
  cwd = '.',
  env = {},
  shell = null,
  startup = null,
  cols,
  rows,
}: SpawnPaneSessionOptions): Promise<void> {
  const wasSpawned = await invoke<boolean>('pty_spawn', {
    paneId,
    cwd,
    env,
    shell,
    command: startup?.kind === 'process' ? startup.command : null,
    cols: normalizeDimension(cols, DEFAULT_TERMINAL_COLS),
    rows: normalizeDimension(rows, DEFAULT_TERMINAL_ROWS),
  });

  if (!wasSpawned || startup?.kind !== 'typed') {
    return;
  }

  await waitForLaunchSlot();
  await invoke('pty_write', {
    paneId,
    data: Array.from(new TextEncoder().encode(`${startup.command}\n`)),
  });
}

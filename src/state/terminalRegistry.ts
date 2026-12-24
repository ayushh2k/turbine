import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type { SearchAddon } from '@xterm/addon-search';
import { invoke } from '@tauri-apps/api/core';
import { attachPtyConsumer } from '../utils/ptyData';
import { usePtyStatusStore } from '../hooks/usePtyStatus';
import { useWorkspaceStore } from './workspaceStore';
import type { Workspace } from '../types';

export interface LiveTerminal {
  terminal: Terminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
}

interface RegisteredTerminal extends LiveTerminal {
  detachOutput: () => void;
}

// Terminals outlive their React component: splitting a pane, opening Home or
// moving a pane to another tab unmounts it while the shell keeps running.
const terminals = new Map<string, RegisteredTerminal>();

export function getTerminal(paneId: string): LiveTerminal | undefined {
  return terminals.get(paneId);
}

export function allTerminals(): LiveTerminal[] {
  return [...terminals.values()];
}

export function registerTerminal(paneId: string, live: LiveTerminal): void {
  const detachOutput = attachPtyConsumer(paneId, {
    // Resolving after the parse paces the pull to xterm's own throughput.
    onBytes: (bytes) => new Promise<void>((resolve) => live.terminal.write(bytes, resolve)),
  });
  terminals.set(paneId, { ...live, detachOutput });
}

/** Ends the shell and frees the terminal of every pane that is no longer one. */
function releaseClosedTerminals(workspaces: Workspace[]): void {
  if (terminals.size === 0) return;
  const open = new Set(
    workspaces.flatMap((w) => w.panes.filter((p) => p.type === 'terminal').map((p) => p.id)),
  );
  for (const [paneId, entry] of terminals) {
    if (open.has(paneId)) continue;
    terminals.delete(paneId);
    entry.detachOutput();
    invoke('pty_kill', { paneId }).catch(() => {});
    entry.terminal.dispose();
    usePtyStatusStore.getState().forgetPane(paneId);
  }
}

useWorkspaceStore.subscribe((state, previous) => {
  if (state.workspaces !== previous.workspaces) releaseClosedTerminals(state.workspaces);
});

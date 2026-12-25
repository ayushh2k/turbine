import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import type { LogSourceConfig, SourceStatus, Workspace } from '../types';
import { LogLineReader, keepNewest } from '../utils/logLines';
import { parseLine } from '../utils/logParser';
import {
  fromRustLogSource,
  generateCommand,
  getSyntheticPaneId,
  toRustLogSource,
  type RustLogSourceConfig,
} from '../utils/logStreamManager';
import { attachPtyConsumer, flushPtyOutput } from '../utils/ptyData';
import { useLogDashboardStore } from './logDashboardStore';
import { useWorkspaceStore } from './workspaceStore';

// Output flood guards: a chatty source (e.g. `docker logs` dumping history) prints far
// more than anyone can read. The Rust side keeps only the newest 4MB of a log PTY, so
// slow takes bound what arrives here, and parsing (regexes + UUID per line) is batched
// and capped. Dropping the oldest lines matches tail semantics.
const TAKE_PACE_MS = 250;
const FLUSH_INTERVAL_MS = 100;
const MAX_ENTRIES_PER_FLUSH = 2_000;
const MAX_PENDING_CHARS = 512_000;

/** Longer than the take pace, so that a busy source's cut lines are joined first. */
const PARTIAL_LINE_IDLE_MS = 1_000;

const DEFAULT_SOURCE_COLOR = '#00e5c8';

interface LogStream {
  paneId: string;
  source: LogSourceConfig;
  reader: LogLineReader;
  phase: 'waiting' | 'spawned' | 'exited';
  idleTimer?: ReturnType<typeof setTimeout>;
  detachOutput?: () => void;
}

interface PendingLine {
  text: string;
  source: LogSourceConfig;
}

// Sources outlive their React component: splitting a pane or opening Home unmounts the
// dashboard while its commands keep running.
const streams = new Map<string, LogStream>();
const pendingLines = new Map<string, PendingLine[]>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let exitListener: Promise<unknown> | null = null;

function setStatus({ paneId, source }: LogStream, status: SourceStatus): void {
  useLogDashboardStore.getState().updateSourceStatus(paneId, source.id, status);
}

function flushPendingLines(): void {
  flushTimer = null;
  for (const [paneId, lines] of pendingLines) {
    const entries = lines
      .map(({ text, source }) =>
        parseLine(text, source.id, source.displayName, source.color ?? DEFAULT_SOURCE_COLOR),
      )
      .filter((entry) => entry.rawText !== '');
    useLogDashboardStore.getState().addEntries(paneId, entries);
  }
  pendingLines.clear();
}

function queueLines({ paneId, source }: LogStream, texts: string[]): void {
  if (texts.length === 0) return;
  const lines = [...(pendingLines.get(paneId) ?? []), ...texts.map((text) => ({ text, source }))];
  pendingLines.set(paneId, keepNewest(lines, MAX_ENTRIES_PER_FLUSH, MAX_PENDING_CHARS));
  flushTimer ??= setTimeout(flushPendingLines, FLUSH_INTERVAL_MS);
}

function receive(stream: LogStream, bytes: Uint8Array): void {
  clearTimeout(stream.idleTimer);
  queueLines(stream, stream.reader.push(bytes));
  // A prompt or a progress line has no line break, but should still show up.
  stream.idleTimer = setTimeout(
    () => queueLines(stream, stream.reader.takePartialLine()),
    PARTIAL_LINE_IDLE_MS,
  );
}

/** Ends the source's process, or frees what is left of a finished one. */
async function endStream(ptyId: string): Promise<void> {
  const stream = streams.get(ptyId);
  streams.delete(ptyId);
  clearTimeout(stream?.idleTimer);
  stream?.detachOutput?.();
  await invoke('pty_kill', { paneId: ptyId }).catch(() => {});
}

async function handleExit(ptyId: string, exitCode: number | null): Promise<void> {
  const stream = streams.get(ptyId);
  // Until this stream has its own process, an exit is about the one before it.
  if (stream?.phase !== 'spawned') return;
  stream.phase = 'exited';
  setStatus(stream, exitCode === 0 ? 'stopped' : 'error');
  await flushPtyOutput(ptyId);
  if (streams.get(ptyId) !== stream) return;
  queueLines(stream, stream.reader.takePartialLine());
  await endStream(ptyId);
}

function listenForExits(): Promise<unknown> {
  exitListener ??= getCurrentWebviewWindow().listen<{ pane_id: string; exit_code: number | null }>(
    'pty_exit',
    ({ payload }) => void handleExit(payload.pane_id, payload.exit_code),
  );
  return exitListener;
}

/** Starts a source's command, ending the one it may still have from before. */
export async function startLogSource(paneId: string, source: LogSourceConfig): Promise<void> {
  const ptyId = getSyntheticPaneId(paneId, source.id);
  const previousEnded = endStream(ptyId);
  const stream: LogStream = { paneId, source, reader: new LogLineReader(), phase: 'waiting' };
  const isCurrent = () => streams.get(ptyId) === stream;
  streams.set(ptyId, stream);
  setStatus(stream, 'connecting');

  try {
    await Promise.all([previousEnded, listenForExits()]);
    if (!isCurrent()) return;
    stream.detachOutput = attachPtyConsumer(ptyId, {
      onBytes: (bytes) => receive(stream, bytes),
      paceMs: TAKE_PACE_MS,
    });
    stream.phase = 'spawned';
    await invoke('pty_spawn', {
      paneId: ptyId,
      cwd: null,
      env: null,
      shell: null,
      command: generateCommand(source),
      cols: 80,
      rows: 24,
    });
    if (isCurrent() && stream.phase === 'spawned') setStatus(stream, 'running');
    // Removed while the spawn was on its way, so the kill may have come too early.
    if (!streams.has(ptyId)) await endStream(ptyId);
  } catch (error) {
    if (!isCurrent()) return;
    console.error(`Failed to start log source ${source.id}:`, error);
    setStatus(stream, 'error');
    await endStream(ptyId);
  }
}

function saveSources(paneId: string): void {
  const sources = useLogDashboardStore.getState().dashboards.get(paneId)?.sources ?? [];
  invoke('save_log_sources', { paneId, sources: sources.map(toRustLogSource) }).catch(() => {});
}

/** Adds, starts and saves a source. Returns false when the dashboard is full. */
export function addLogSource(paneId: string, source: LogSourceConfig): boolean {
  if (!useLogDashboardStore.getState().addSource(paneId, source)) return false;
  void startLogSource(paneId, source);
  saveSources(paneId);
  return true;
}

export function removeLogSource(paneId: string, sourceId: string): void {
  void endStream(getSyntheticPaneId(paneId, sourceId));
  useLogDashboardStore.getState().removeSource(paneId, sourceId);
  saveSources(paneId);
}

/** Loads and starts a pane's saved sources. Does nothing if its dashboard is already open. */
export async function openLogDashboard(paneId: string): Promise<void> {
  const store = useLogDashboardStore.getState();
  if (store.dashboards.has(paneId)) return;
  store.initDashboard(paneId);

  const currentBuffer = () => useLogDashboardStore.getState().dashboards.get(paneId)?.buffer;
  const buffer = currentBuffer();
  const rows = await invoke<RustLogSourceConfig[]>('load_log_sources', { paneId }).catch(() => []);
  // The pane may have been closed, and even opened again, in the meantime.
  if (currentBuffer() !== buffer) return;
  for (const source of rows.map(fromRustLogSource)) {
    if (store.addSource(paneId, source)) void startLogSource(paneId, source);
  }
}

/** Ends the sources of every dashboard whose pane is gone or shows something else now. */
function closeRemovedDashboards(workspaces: Workspace[]): void {
  const { dashboards, destroyDashboard } = useLogDashboardStore.getState();
  if (dashboards.size === 0) return;
  const open = new Set(
    workspaces.flatMap((w) => w.panes.filter((p) => p.type === 'log_dashboard').map((p) => p.id)),
  );
  for (const [paneId, { sources }] of dashboards) {
    if (open.has(paneId)) continue;
    for (const source of sources) void endStream(getSyntheticPaneId(paneId, source.id));
    pendingLines.delete(paneId);
    destroyDashboard(paneId);
  }
}

useWorkspaceStore.subscribe((state, previous) => {
  if (state.workspaces !== previous.workspaces) closeRemovedDashboards(state.workspaces);
});

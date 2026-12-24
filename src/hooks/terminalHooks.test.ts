// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore } from '../state/workspaceStore';
import { useBroadcast } from './useBroadcast';
import { usePtyStatusListener, usePtyStatusStore } from './usePtyStatus';

type ExitHandler = (event: { payload: { pane_id: string; exit_code: number | null } }) => void;
let reportExit: ExitHandler = () => {};

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    listen: async (_event: string, handler: ExitHandler) => {
      reportExit = handler;
      return () => {};
    },
  }),
}));

beforeEach(() => vi.mocked(invoke).mockClear());
afterEach(cleanup);

describe('useBroadcast', () => {
  const written = () =>
    vi.mocked(invoke).mock.calls.map(([, args]) => (args as { paneId: string }).paneId).sort();

  it('types into the other terminals of the workspace, not into those of the previous one', () => {
    const { result, rerender } = renderHook(
      ({ focused, panes }) => useBroadcast(focused, panes),
      { initialProps: { focused: 'a1', panes: ['a1', 'a2'] } },
    );
    act(() => result.current.toggleBroadcast());
    result.current.broadcastWrite(new Uint8Array([120]));
    expect(written()).toEqual(['a1', 'a2']);

    vi.mocked(invoke).mockClear();
    rerender({ focused: 'b1', panes: ['b1', 'b2'] });
    result.current.broadcastWrite(new Uint8Array([120]));
    expect(written()).toEqual(['b1']);
  });
});

describe('usePtyStatusListener', () => {
  it('shows a shell that exits right after it started as exited', async () => {
    useWorkspaceStore.setState({ workspaces: [] });
    renderHook(() => usePtyStatusListener());
    await act(async () => {
      usePtyStatusStore.getState().setStatus('p', 'running', null);
      reportExit({ payload: { pane_id: 'p', exit_code: 0 } });
    });
    expect(usePtyStatusStore.getState().statuses.get('p')).toEqual({ status: 'exited', exitCode: 0 });
  });
});

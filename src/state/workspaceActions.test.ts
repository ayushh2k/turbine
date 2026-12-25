import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { registerUnsavedCheck } from './unsavedPanes';
import { closePrompt, type CloseRequest } from './workspaceActions';
import { createDefaultPane } from './workspaceStore';
import type { Workspace } from '../types';

const pane = (id: string, type: 'terminal' | 'code_viewer') => ({ ...createDefaultPane('w'), id, type });
const workspace = {
  id: 'w',
  name: 'shop',
  panes: [pane('term', 'terminal'), pane('code', 'code_viewer')],
} as Workspace;
const ask = (request: CloseRequest) => closePrompt(request, workspace, () => false);

describe('closing a pane with unsaved edits', () => {
  let unregister: () => void;
  beforeEach(() => {
    unregister = registerUnsavedCheck((paneId) => paneId === 'code');
  });
  afterEach(() => unregister());

  it('asks only for the pane that would lose them', () => {
    expect(ask({ kind: 'pane', workspaceId: 'w', paneId: 'code' })?.message).toContain('unsaved changes');
    expect(ask({ kind: 'pane', workspaceId: 'w', paneId: 'term' })).toBeNull();
  });

  it('warns when the whole workspace or its layout is replaced', () => {
    expect(ask({ kind: 'workspace', workspaceId: 'w' })?.message).toContain('Unsaved changes');
    const template = { kind: 'template', workspaceId: 'w', template: '2-columns' } as unknown as CloseRequest;
    expect(ask(template)?.message).toContain('Unsaved changes');
    unregister();
    expect(ask(template)).toBeNull();
  });
});

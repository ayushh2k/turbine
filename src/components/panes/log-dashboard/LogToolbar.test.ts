// @vitest-environment jsdom
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const backend = vi.hoisted(() => ({
  presets: [] as unknown[],
  saveError: null as string | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: { preset?: unknown }) => {
    if (cmd === 'load_filter_presets') return [];
    if (cmd === 'save_filter_preset') {
      if (backend.saveError) throw backend.saveError;
      backend.presets.push(args.preset);
    }
    return null;
  },
}));

import { LogToolbar } from './LogToolbar';
import { useLogDashboardStore } from '../../../state/logDashboardStore';

function openNameInput(): HTMLElement {
  render(createElement(LogToolbar, { paneId: 'p', workspaceId: 'w', onOpenSourcePanel: () => {} }));
  fireEvent.click(screen.getByLabelText('Filter presets'));
  fireEvent.click(screen.getByText('+ Save current filter'));
  return screen.getByLabelText('Preset name');
}

function submit(input: HTMLElement, name: string) {
  fireEvent.change(input, { target: { value: name } });
  const form = input.closest('form');
  if (!form) throw new Error('the name input is not in a form');
  fireEvent.submit(form);
}

beforeEach(() => {
  // What WebKit returns when the host app has no prompt panel.
  vi.stubGlobal('prompt', () => null);
  backend.presets.length = 0;
  backend.saveError = null;
  useLogDashboardStore.getState().initDashboard('p');
  useLogDashboardStore.getState().setFilter('p', { regex: 'timeout', levels: new Set(['error']) });
});

afterEach(() => {
  cleanup();
  useLogDashboardStore.getState().destroyDashboard('p');
  vi.unstubAllGlobals();
});

describe('saving a filter preset', () => {
  it('saves the current filter under the typed name', async () => {
    submit(openNameInput(), ' Timeouts ');
    await waitFor(() =>
      expect(backend.presets).toEqual([
        expect.objectContaining({
          workspace_id: 'w',
          name: 'Timeouts',
          regex_pattern: 'timeout',
          levels_json: '["error"]',
        }),
      ]),
    );
    await waitFor(() => expect(screen.queryByLabelText('Preset name')).toBeNull());

    fireEvent.click(screen.getByLabelText('Filter presets'));
    expect(screen.getByText('Timeouts')).toBeTruthy();
  });

  it('keeps the typed name and says what to do when saving fails', async () => {
    backend.saveError = 'database is locked';
    const input = openNameInput();
    submit(input, 'Timeouts');
    expect((await screen.findByRole('alert')).textContent).toContain('Press Enter to try again');
    expect(input).toHaveProperty('value', 'Timeouts');

    backend.saveError = null;
    submit(input, 'Timeouts');
    await waitFor(() => expect(backend.presets).toHaveLength(1));
  });

  it('does not save a preset without a name', () => {
    submit(openNameInput(), '  ');
    expect(backend.presets).toEqual([]);
  });
});

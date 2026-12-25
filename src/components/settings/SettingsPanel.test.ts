// @vitest-environment jsdom
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { keybindingManager } from '../../state/keybindingManager';
import { useSettingsStore } from '../../state/settingsStore';
import { SettingsPanel } from './SettingsPanel';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const onClose = vi.fn();
const closePane = vi.fn();
const settings = () => useSettingsStore.getState().settings;

async function press(init: KeyboardEventInit) {
  await act(async () => {
    fireEvent.keyDown(document.body, init);
  });
}

async function click(text: string) {
  await act(async () => {
    fireEvent.click(screen.getByText(text));
  });
}

async function enter(input: HTMLElement, value: string) {
  await act(async () => {
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(invoke).mockResolvedValue(null);
  useSettingsStore.getState().resetSettings();
  keybindingManager.register('closePane', closePane);
  keybindingManager.activate();
  render(createElement(SettingsPanel, { onClose }));
});

afterEach(() => {
  cleanup();
  keybindingManager.deactivate();
});

describe('recording a shortcut', () => {
  beforeEach(() => click('Keybindings'));

  it('does not run the action already bound to the keys', async () => {
    await click('Ctrl+D');
    await press({ key: 'w', ctrlKey: true });
    expect(closePane).not.toHaveBeenCalled();
  });

  it('gives the shortcuts back once recording ends or the panel goes away', async () => {
    await click('Ctrl+D');
    await press({ key: 'k', ctrlKey: true });
    await press({ key: 'w', ctrlKey: true });
    expect(closePane).toHaveBeenCalledTimes(1);

    await click('Ctrl+K');
    cleanup();
    await press({ key: 'w', ctrlKey: true });
    expect(closePane).toHaveBeenCalledTimes(2);
  });

  it('refuses a key without Ctrl, Cmd or Alt and keeps recording', async () => {
    await click('Ctrl+D');
    await press({ key: 't' });
    await press({ key: 'T', shiftKey: true });
    expect(settings().customKeybindings).toEqual({});
    screen.getByText(/Ctrl, Cmd or Alt/);
    await press({ key: 'F5' });
    expect(settings().customKeybindings).toEqual({ splitHorizontal: 'F5' });
  });

  it('names the action that already uses the shortcut', async () => {
    await click('Ctrl+D');
    await press({ key: 'w', ctrlKey: true });
    expect(settings().customKeybindings).toEqual({});
    screen.getByText(/already used by Close Pane/);
  });

  it('cancels on Escape without closing Settings', async () => {
    await click('Ctrl+D');
    await press({ key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(settings().customKeybindings).toEqual({});
    screen.getByText('Ctrl+D');
    await press({ key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('saving settings', () => {
  it('caps the scrollback at a million lines', async () => {
    await click('Terminal');
    await enter(screen.getByRole('spinbutton'), '99999999999');
    expect(settings().terminalScrollbackLines).toBe(1_000_000);
  });

  it('caps the launch delay at an hour', async () => {
    await enter(screen.getByRole('spinbutton'), '99999999999999999999999');
    expect(settings().agentLaunchDelay).toBe(3_600_000);
  });

  it('says so and goes back when saving fails', async () => {
    vi.mocked(invoke).mockRejectedValue('database is locked');
    await click('Terminal');
    await enter(screen.getByRole('spinbutton'), '500');
    screen.getByText(/database is locked/);
    expect(settings().terminalScrollbackLines).toBe(10_000);
  });
});

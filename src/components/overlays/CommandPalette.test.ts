// @vitest-environment jsdom
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTheme } from '../../themes/themeEngine';
import { useSettingsStore } from '../../state/settingsStore';
import { CommandPalette, type PaletteAction } from './CommandPalette';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

const SUBNAUTICA = '#0b1929';
const MONOCHROME = '#111111';
const DEEP_OCEAN = '#0a0e1a';

const background = () => document.documentElement.style.getPropertyValue('--color-bg');

function themeAction(id: string): PaletteAction {
  return {
    id,
    label: id,
    category: 'Theme',
    type: 'command',
    handler: () => {
      applyTheme(id);
      void useSettingsStore.getState().saveSettings({ theme: id });
    },
    preview: () => applyTheme(id),
  };
}

const actions: PaletteAction[] = [
  themeAction('monochrome'),
  { id: 'split', label: 'Split', category: 'Pane', type: 'command', handler: () => {} },
  themeAction('deep-ocean'),
];

const press = (key: string) => fireEvent.keyDown(screen.getByRole('textbox'), { key });

function openCommands() {
  const palette = render(createElement(CommandPalette, { actions, onClose: () => palette.unmount() }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '>' } });
  return palette;
}

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {};
  useSettingsStore.getState().resetSettings();
  applyTheme('subnautica');
});

afterEach(cleanup);

describe('CommandPalette theme preview', () => {
  it('ends when the selection moves to another command', () => {
    openCommands();
    expect(background()).toBe(MONOCHROME);
    press('ArrowDown');
    expect(background()).toBe(SUBNAUTICA);
  });

  it('ends when the palette is taken away', () => {
    openCommands().unmount();
    expect(background()).toBe(SUBNAUTICA);
  });

  it('goes back to the theme picked last, not to the one from before', () => {
    openCommands();
    press('Enter');
    expect(background()).toBe(MONOCHROME);

    openCommands();
    press('ArrowDown');
    press('ArrowDown');
    expect(background()).toBe(DEEP_OCEAN);
    press('Escape');
    expect(background()).toBe(MONOCHROME);
  });
});

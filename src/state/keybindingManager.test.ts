// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { keybindingManager, type Action } from './keybindingManager';
import { DEFAULT_SETTINGS, useSettingsStore } from './settingsStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

function press(key: string, modifiers: KeyboardEventInit = {}, target: Element = document.body) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers });
  target.dispatchEvent(event);
  return event;
}

function handlerFor(action: Action) {
  const handler = vi.fn();
  keybindingManager.register(action, handler);
  registered.push(action);
  return handler;
}

const registered: Action[] = [];

beforeEach(() => {
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, customKeybindings: {} } });
  keybindingManager.activate();
});

afterEach(() => {
  keybindingManager.deactivate();
  keybindingManager.setSuspended(false);
  registered.splice(0).forEach((action) => keybindingManager.unregister(action));
  document.body.innerHTML = '';
});

describe('combo matching', () => {
  it.each<[Action, string, KeyboardEventInit]>([
    ['closePane', 'w', { ctrlKey: true }],
    ['closePane', 'w', { metaKey: true }],
    ['splitVertical', 'D', { ctrlKey: true, shiftKey: true }],
    ['prevWorkspace', 'Tab', { ctrlKey: true, shiftKey: true }],
    ['navUp', 'ArrowUp', { ctrlKey: true }],
    ['openSettings', ',', { metaKey: true }],
  ])('fires %s and swallows the key', (action, key, modifiers) => {
    const handler = handlerFor(action);
    const event = press(key, modifiers);
    expect(handler).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
  });

  it('tells Ctrl+D from Ctrl+Shift+D', () => {
    const horizontal = handlerFor('splitHorizontal');
    const vertical = handlerFor('splitVertical');
    press('d', { ctrlKey: true });
    expect(horizontal).toHaveBeenCalledOnce();
    expect(vertical).not.toHaveBeenCalled();
  });

  it('lets unmodified and unhandled keys through', () => {
    const handler = handlerFor('closePane');
    expect(press('w').defaultPrevented).toBe(false);
    expect(press('Control', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press('t', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('rebinding', () => {
  it('uses the new combo, frees the old one and saves it', async () => {
    const handler = handlerFor('closePane');
    await keybindingManager.rebind('closePane', 'Alt+Ctrl+K');

    press('w', { ctrlKey: true });
    expect(handler).not.toHaveBeenCalled();
    press('k', { ctrlKey: true, altKey: true });
    expect(handler).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith('save_settings', {
      settings: expect.objectContaining({ custom_keybindings: { closePane: 'Alt+Ctrl+K' } }),
    });
  });

  it('ignores saved bindings for actions that no longer exist', () => {
    useSettingsStore.setState({
      settings: { ...DEFAULT_SETTINGS, customKeybindings: { gone: 'Ctrl+W' } },
    });
    expect(keybindingManager.getBindings()).not.toHaveProperty('gone');
    expect(keybindingManager.getBindings().closePane).toBe('Ctrl+W');
  });
});

describe('suspended', () => {
  it('runs nothing and swallows nothing, even after activate is called again', () => {
    const handler = handlerFor('closePane');
    keybindingManager.setSuspended(true);
    keybindingManager.deactivate();
    keybindingManager.activate();

    expect(press('w', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(handler).not.toHaveBeenCalled();

    keybindingManager.setSuspended(false);
    press('w', { ctrlKey: true });
    expect(handler).toHaveBeenCalledOnce();
  });
});

describe('Cmd+Left and Cmd+Right', () => {
  it.each([
    ['a text field', '<input id="target">'],
    ['a text area', '<textarea id="target"></textarea>'],
    ['the code editor', '<div contenteditable="true"><div id="target"></div></div>'],
  ])('reach %s', (_name, html) => {
    document.body.innerHTML = html;
    const target = document.querySelector('#target')!;
    const left = handlerFor('navLeft');
    const right = handlerFor('navRight');

    expect(press('ArrowLeft', { metaKey: true }, target).defaultPrevented).toBe(false);
    expect(press('ArrowRight', { metaKey: true }, target).defaultPrevented).toBe(false);
    expect(left).not.toHaveBeenCalled();
    expect(right).not.toHaveBeenCalled();
  });

  it('still move between panes from a terminal', () => {
    document.body.innerHTML = '<div class="xterm"><textarea id="target"></textarea></div>';
    const handler = handlerFor('navLeft');
    press('ArrowLeft', { metaKey: true }, document.querySelector('#target')!);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('leave Ctrl+Left and other shortcuts alone in a text field', () => {
    document.body.innerHTML = '<input id="target">';
    const target = document.querySelector('#target')!;
    const nav = handlerFor('navLeft');
    const close = handlerFor('closePane');
    press('ArrowLeft', { ctrlKey: true }, target);
    press('w', { metaKey: true }, target);
    expect(nav).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});

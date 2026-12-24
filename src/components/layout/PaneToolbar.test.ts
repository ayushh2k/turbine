// @vitest-environment jsdom
import { createElement, useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PaneToolbar } from './PaneToolbar';

const onRun = vi.fn();
const onSave = vi.fn();
let toolbar: HTMLElement;

function Pane({ saved }: { saved: string | null }) {
  const [startupCommand, setStartupCommand] = useState(saved);
  return createElement(PaneToolbar, {
    onSplitH: () => {},
    onSplitV: () => {},
    onClose: () => {},
    onAutoLaunchChange: () => {},
    startupCommand,
    onStartupCommandChange: (command: string | null) => {
      onSave(command);
      setStartupCommand(command);
    },
    onRunCommand: onRun,
  });
}

const field = () => screen.getByPlaceholderText<HTMLInputElement>('Startup command...');

function open() {
  fireEvent.mouseEnter(toolbar);
  fireEvent.click(screen.getByRole('button', { name: 'Auto-launch settings' }));
}

/** One change event per character, which is what a controlled input gets when typing. */
function type(text: string) {
  for (const character of text) {
    fireEvent.change(field(), { target: { value: field().value + character } });
  }
}

function start(saved: string | null = null) {
  toolbar = render(createElement(Pane, { saved })).container.querySelector<HTMLElement>('.pane-toolbar-trigger')!;
  open();
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

it('keeps typed spaces and saves the trimmed command on blur', () => {
  start();
  type(' npm run dev ');
  expect(field().value).toBe(' npm run dev ');
  expect(onSave).not.toHaveBeenCalled();

  fireEvent.blur(field());

  expect(onSave.mock.calls).toEqual([['npm run dev']]);
  expect(field().value).toBe('npm run dev');
});

it('saves when the pointer leaves the toolbar', () => {
  start();
  type('npm run dev');
  fireEvent.mouseLeave(toolbar);
  expect(onSave.mock.calls).toEqual([['npm run dev']]);

  open();
  expect(field().value).toBe('npm run dev');
});

it.each(['Enter', 'Run'])('runs and saves what was typed with %s', (how) => {
  start();
  type('npm run dev ');
  if (how === 'Enter') {
    fireEvent.keyDown(field(), { key: 'Enter' });
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  }
  expect(onRun.mock.calls).toEqual([['npm run dev']]);
  expect(onSave.mock.calls).toEqual([['npm run dev']]);
});

it('clears the command when the field is emptied', () => {
  start('npm run dev');
  fireEvent.change(field(), { target: { value: '  ' } });
  fireEvent.keyDown(field(), { key: 'Enter' });
  expect(onRun).not.toHaveBeenCalled();
  expect(onSave.mock.calls).toEqual([[null]]);
});

it('does not save a command that was only looked at', () => {
  start('npm run dev');
  fireEvent.blur(field());
  fireEvent.mouseLeave(toolbar);
  expect(onSave).not.toHaveBeenCalled();
});

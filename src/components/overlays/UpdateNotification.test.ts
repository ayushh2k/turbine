// @vitest-environment jsdom
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { UpdateNotification } from './UpdateNotification';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

describe('UpdateNotification', () => {
  let failure = '';

  beforeEach(async () => {
    failure = 'connection lost';
    let checks = 0;
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'check_for_updates' && checks++ === 0) {
        return { version: '9.9.9', body: null, date: null };
      }
      throw failure;
    });
    await act(async () => {
      render(createElement(UpdateNotification));
    });
    await click('Update');
  });

  afterEach(cleanup);

  it('shows the reason again when a retry fails', async () => {
    expect(screen.getByRole('alert').textContent).toContain('connection lost');
    failure = 'still offline';
    await click('Retry');
    expect(screen.getByRole('alert').textContent).toContain('still offline');
  });

  it('goes away when a retry finds no update', async () => {
    failure = 'No update available';
    await click('Retry');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

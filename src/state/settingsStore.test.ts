import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useSettingsStore } from './settingsStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const store = () => useSettingsStore.getState();

describe('saveSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store().resetSettings();
  });

  it('undoes only its own change when the save fails', async () => {
    let failFirst = (_reason: string) => {};
    vi.mocked(invoke)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (failFirst = reject)))
      .mockResolvedValue(null);

    const first = store().saveSettings({ theme: 'monochrome', agentLaunchDelay: 1 });
    await store().saveSettings({ agentLaunchDelay: 2, terminalScrollbackLines: 7 });
    failFirst('nope');

    await expect(first).rejects.toBe('nope');
    expect(store().settings).toMatchObject({
      theme: 'subnautica',
      agentLaunchDelay: 2,
      terminalScrollbackLines: 7,
    });
  });
});

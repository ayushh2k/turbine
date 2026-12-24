import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import type { AppSettings } from '../types';

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'subnautica',
  defaultShell: null,
  agentLaunchDelay: 500,
  terminalScrollbackLines: 10000,
  customKeybindings: {},
  autoUpdateEnabled: true,
};

interface SettingsState {
  settings: AppSettings;
  loadSettings: () => Promise<void>;
  saveSettings: (settings: Partial<AppSettings>) => Promise<void>;
  resetSettings: () => void;
}

function isSettingKey(key: string): key is keyof AppSettings {
  return key in DEFAULT_SETTINGS;
}

/** Undo a failed change, but keep any setting that was changed again since. */
function revertSettings(
  latest: AppSettings,
  attempted: AppSettings,
  previous: AppSettings,
  keys: (keyof AppSettings)[],
): AppSettings {
  const reverted = { ...latest };
  const revert = <K extends keyof AppSettings>(key: K) => {
    if (reverted[key] === attempted[key]) reverted[key] = previous[key];
  };
  keys.forEach(revert);
  return reverted;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: { ...DEFAULT_SETTINGS },

  loadSettings: async () => {
    try {
      const raw = await invoke<{
        theme: string;
        default_shell: string | null;
        agent_launch_delay: number;
        terminal_scrollback_lines: number;
        custom_keybindings: Record<string, string>;
        auto_update_enabled: boolean;
      }>('load_settings');

      set({
        settings: {
          theme: raw.theme,
          defaultShell: raw.default_shell,
          agentLaunchDelay: raw.agent_launch_delay,
          terminalScrollbackLines: raw.terminal_scrollback_lines,
          customKeybindings: raw.custom_keybindings,
          autoUpdateEnabled: raw.auto_update_enabled,
        },
      });
    } catch {
      // If loading fails, keep defaults
      set({ settings: { ...DEFAULT_SETTINGS } });
    }
  },

  saveSettings: async (partial: Partial<AppSettings>) => {
    const current = get().settings;
    const merged: AppSettings = { ...current, ...partial };

    set({ settings: merged });

    try {
      await invoke('save_settings', {
        settings: {
          theme: merged.theme,
          default_shell: merged.defaultShell,
          agent_launch_delay: merged.agentLaunchDelay,
          terminal_scrollback_lines: merged.terminalScrollbackLines,
          custom_keybindings: merged.customKeybindings,
          auto_update_enabled: merged.autoUpdateEnabled,
        },
      });
    } catch (err) {
      const keys = Object.keys(partial).filter(isSettingKey);
      set((state) => ({ settings: revertSettings(state.settings, merged, current, keys) }));
      throw err;
    }
  },

  resetSettings: () => {
    set({ settings: { ...DEFAULT_SETTINGS } });
  },
}));

export { DEFAULT_SETTINGS };

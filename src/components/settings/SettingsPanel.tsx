import { useState, useEffect, useCallback } from 'react';
import { useSettingsStore } from '../../state/settingsStore';
import { keybindingManager, DEFAULT_BINDINGS } from '../../state/keybindingManager';
import {
  getAllThemes,
  applyTheme,
  loadCustomThemeJson,
  persistCustomTheme,
} from '../../themes/themeEngine';
import type { Action } from '../../state/keybindingManager';
import { recordKeys } from './keyRecorder';
import { readNumberInput } from './numberInput';
import './SettingsPanel.css';

type Section = 'general' | 'terminal' | 'keybindings';

const MAX_SCROLLBACK_LINES = 1_000_000;
const MAX_LAUNCH_DELAY_MS = 3_600_000;

const SECTIONS: { id: Section; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'keybindings', label: 'Keybindings' },
];

const ACTION_LABELS: Record<Action, string> = {
  newWorkspace: 'New Workspace',
  closePane: 'Close Pane',
  commandPalette: 'Command Palette',
  nextWorkspace: 'Next Workspace',
  prevWorkspace: 'Previous Workspace',
  splitHorizontal: 'Split Horizontal',
  splitVertical: 'Split Vertical',
  navUp: 'Navigate Up',
  navDown: 'Navigate Down',
  navLeft: 'Navigate Left',
  navRight: 'Navigate Right',
  search: 'Search',
  searchPanes: 'Search All Panes',
  toggleBroadcast: 'Toggle Broadcast',
  workspace1: 'Workspace 1',
  workspace2: 'Workspace 2',
  workspace3: 'Workspace 3',
  workspace4: 'Workspace 4',
  workspace5: 'Workspace 5',
  workspace6: 'Workspace 6',
  workspace7: 'Workspace 7',
  workspace8: 'Workspace 8',
  workspace9: 'Workspace 9',
  openSettings: 'Open Settings',
  showShortcuts: 'Keyboard Shortcuts',
};

const ACTIONS = Object.keys(DEFAULT_BINDINGS) as Action[];

interface SettingsPanelProps {
  onClose: () => void;
}

interface SectionProps {
  /** Show an error if the save fails. */
  onSave: (saving: Promise<void>) => void;
}

export function SettingsPanel({ onClose }: SettingsPanelProps) {
  const [activeSection, setActiveSection] = useState<Section>('general');
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleSave = useCallback((saving: Promise<void>) => {
    saving.then(
      () => setSaveError(null),
      (err) => setSaveError(`Settings were not saved (${err}). Try again.`),
    );
  }, []);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKey, true);
    return () => document.removeEventListener('keydown', handleKey, true);
  }, [onClose]);

  const handleTabKeyDown = useCallback(
    (e: React.KeyboardEvent, index: number) => {
      let nextIndex: number | null = null;
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault();
        nextIndex = (index + 1) % SECTIONS.length;
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault();
        nextIndex = (index - 1 + SECTIONS.length) % SECTIONS.length;
      }
      if (nextIndex !== null) {
        setActiveSection(SECTIONS[nextIndex].id);
        // Focus the newly active tab button
        const sidebar = e.currentTarget.parentElement;
        if (sidebar) {
          const buttons = sidebar.querySelectorAll<HTMLButtonElement>('[role="tab"]');
          buttons[nextIndex]?.focus();
        }
      }
    },
    [],
  );

  return (
    <div className="settings-panel__backdrop" onClick={onClose}>
      <div className="settings-panel" role="dialog" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <div className="settings-panel__sidebar" role="tablist" aria-label="Settings sections">
          {SECTIONS.map((section, index) => (
            <button
              key={section.id}
              role="tab"
              aria-selected={activeSection === section.id}
              tabIndex={activeSection === section.id ? 0 : -1}
              className={`settings-panel__tab ${activeSection === section.id ? 'settings-panel__tab--active' : ''}`}
              onClick={() => setActiveSection(section.id)}
              onKeyDown={(e) => handleTabKeyDown(e, index)}
            >
              {section.label}
            </button>
          ))}
        </div>
        <div className="settings-panel__content" role="tabpanel" aria-label={`${activeSection} settings`}>
          {saveError && (
            <div className="settings-panel__helper settings-panel__helper--error" role="alert">
              {saveError}
            </div>
          )}
          {activeSection === 'general' && <GeneralSection onSave={handleSave} />}
          {activeSection === 'terminal' && <TerminalSection onSave={handleSave} />}
          {activeSection === 'keybindings' && <KeybindingsSection onSave={handleSave} />}
        </div>
      </div>
    </div>
  );
}

/* ---------- General Section ---------- */

function GeneralSection({ onSave }: SectionProps) {
  const { settings, saveSettings } = useSettingsStore();
  const themes = getAllThemes();

  const [defaultShell, setDefaultShell] = useState(settings.defaultShell ?? '');
  const [agentLaunchDelay, setAgentLaunchDelay] = useState(
    String(settings.agentLaunchDelay),
  );
  const [themeImportError, setThemeImportError] = useState<string | null>(null);

  const handleShellBlur = useCallback(() => {
    const value = defaultShell.trim() || null;
    if (value !== settings.defaultShell) {
      onSave(saveSettings({ defaultShell: value }));
    }
  }, [defaultShell, settings.defaultShell, saveSettings, onSave]);

  const handleDelayBlur = useCallback(() => {
    const value = readNumberInput(agentLaunchDelay, {
      min: 0,
      max: MAX_LAUNCH_DELAY_MS,
      fallback: settings.agentLaunchDelay,
    });
    setAgentLaunchDelay(String(value));
    if (value !== settings.agentLaunchDelay) {
      onSave(saveSettings({ agentLaunchDelay: value }));
    }
  }, [agentLaunchDelay, settings.agentLaunchDelay, saveSettings, onSave]);

  const handleThemeImport = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) {
        return;
      }

      try {
        const json = await file.text();
        const theme = loadCustomThemeJson(json);
        await persistCustomTheme(theme, json);
        await saveSettings({ theme: theme.id });
        applyTheme(theme.id);
        setThemeImportError(null);
      } catch (error) {
        setThemeImportError(error instanceof Error ? error.message : String(error));
      }
    },
    [saveSettings],
  );

  return (
    <>
      <h3 className="settings-panel__section-title">General</h3>

      <div className="settings-panel__field">
        <label className="settings-panel__label">Theme</label>
        <div className="settings-panel__theme-grid">
          {themes.map((t) => {
            const isActive = settings.theme === t.id;
            const tc = t.colors.terminal;
            return (
              <button
                key={t.id}
                type="button"
                className={`settings-panel__theme-card ${isActive ? 'settings-panel__theme-card--active' : ''}`}
                onClick={() => {
                  onSave(saveSettings({ theme: t.id }));
                  applyTheme(t.id);
                }}
              >
                <div className="settings-panel__theme-swatches">
                  <span className="settings-panel__swatch" style={{ background: t.colors.background }} title="Background" />
                  <span className="settings-panel__swatch" style={{ background: t.colors.foreground }} title="Foreground" />
                  <span className="settings-panel__swatch" style={{ background: t.colors.accent }} title="Accent" />
                  <span className="settings-panel__swatch" style={{ background: tc.red }} title="Red" />
                  <span className="settings-panel__swatch" style={{ background: tc.green }} title="Green" />
                  <span className="settings-panel__swatch" style={{ background: tc.blue }} title="Blue" />
                  <span className="settings-panel__swatch" style={{ background: tc.yellow }} title="Yellow" />
                  <span className="settings-panel__swatch" style={{ background: tc.cyan }} title="Cyan" />
                </div>
                <span className="settings-panel__theme-name">{t.name}</span>
                {isActive && <span className="settings-panel__theme-check" aria-label="Active">✓</span>}
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-panel__field">
        <label className="settings-panel__label">Import Theme JSON</label>
        <input
          className="settings-panel__input"
          type="file"
          accept=".json,application/json"
          onChange={handleThemeImport}
        />
        {themeImportError && (
          <div className="settings-panel__helper settings-panel__helper--error">
            {themeImportError}
          </div>
        )}
      </div>

      <div className="settings-panel__field">
        <label className="settings-panel__label">Default Shell</label>
        <input
          className="settings-panel__input"
          type="text"
          placeholder="System default"
          value={defaultShell}
          onChange={(e) => setDefaultShell(e.target.value)}
          onBlur={handleShellBlur}
        />
      </div>

      <div className="settings-panel__field">
        <label className="settings-panel__label">Agent Launch Delay (ms)</label>
        <input
          className="settings-panel__input settings-panel__input--number"
          type="number"
          min={0}
          max={MAX_LAUNCH_DELAY_MS}
          value={agentLaunchDelay}
          onChange={(e) => setAgentLaunchDelay(e.target.value)}
          onBlur={handleDelayBlur}
        />
      </div>

      <div className="settings-panel__field">
        <label className="settings-panel__label">
          <input
            type="checkbox"
            checked={settings.autoUpdateEnabled}
            onChange={(e) => onSave(saveSettings({ autoUpdateEnabled: e.target.checked }))}
            style={{ marginRight: 8 }}
          />
          Check for updates automatically
        </label>
      </div>
    </>
  );
}

/* ---------- Terminal Section ---------- */

function TerminalSection({ onSave }: SectionProps) {
  const { settings, saveSettings } = useSettingsStore();
  const [scrollback, setScrollback] = useState(
    String(settings.terminalScrollbackLines),
  );

  const handleBlur = useCallback(() => {
    const value = readNumberInput(scrollback, {
      min: 1,
      max: MAX_SCROLLBACK_LINES,
      fallback: settings.terminalScrollbackLines,
    });
    setScrollback(String(value));
    if (value !== settings.terminalScrollbackLines) {
      onSave(saveSettings({ terminalScrollbackLines: value }));
    }
  }, [scrollback, settings.terminalScrollbackLines, saveSettings, onSave]);

  return (
    <>
      <h3 className="settings-panel__section-title">Terminal</h3>

      <div className="settings-panel__field">
        <label className="settings-panel__label">Scrollback Lines</label>
        <input
          className="settings-panel__input settings-panel__input--number"
          type="number"
          min={1}
          max={MAX_SCROLLBACK_LINES}
          value={scrollback}
          onChange={(e) => setScrollback(e.target.value)}
          onBlur={handleBlur}
        />
      </div>
    </>
  );
}

/* ---------- Keybindings Section ---------- */

function KeybindingsSection({ onSave }: SectionProps) {
  // Subscribed so the shortcuts below follow the saved settings.
  const { saveSettings } = useSettingsStore();
  const bindings = keybindingManager.getBindings();
  const [recordingAction, setRecordingAction] = useState<Action | null>(null);
  const [recordingError, setRecordingError] = useState<string | null>(null);

  useEffect(() => {
    if (!recordingAction) return;

    const handler = (e: KeyboardEvent) => {
      const current = keybindingManager.getBindings();
      const result = recordKeys(
        e,
        recordingAction,
        new Map(ACTIONS.map((action) => [action, current[action]])),
      );
      if (result.kind === 'ignored') return;

      e.preventDefault();
      e.stopPropagation();

      switch (result.kind) {
        case 'needsModifier':
          setRecordingError('Press Ctrl, Cmd or Alt with another key, or a function key.');
          return;
        case 'conflict':
          setRecordingError(
            `${result.combo} is already used by ${ACTION_LABELS[result.usedBy]}. Press other keys, or Esc to cancel.`,
          );
          return;
        case 'recorded':
          onSave(keybindingManager.rebind(recordingAction, result.combo));
          break;
        case 'cancelled':
          break;
      }
      setRecordingAction(null);
    };

    // On window, so Escape gets here before the panel's own listener on document.
    keybindingManager.setSuspended(true);
    window.addEventListener('keydown', handler, true);
    return () => {
      keybindingManager.setSuspended(false);
      window.removeEventListener('keydown', handler, true);
      setRecordingError(null);
    };
  }, [recordingAction, onSave]);

  const handleReset = useCallback(() => {
    onSave(saveSettings({ customKeybindings: {} }));
  }, [saveSettings, onSave]);

  return (
    <>
      <h3 className="settings-panel__section-title">Keybindings</h3>

      <table className="settings-panel__keybinding-table">
        <thead>
          <tr>
            <th>Action</th>
            <th>Shortcut</th>
          </tr>
        </thead>
        <tbody>
          {ACTIONS.map((action) => (
            <tr key={action}>
              <td>{ACTION_LABELS[action]}</td>
              <td>
                {recordingAction === action ? (
                  <>
                    <span className="settings-panel__keybinding-recording">
                      Press keys...
                    </span>
                    {recordingError && (
                      <div className="settings-panel__helper settings-panel__helper--error" role="alert">
                        {recordingError}
                      </div>
                    )}
                  </>
                ) : (
                  <span
                    className="settings-panel__keybinding-shortcut"
                    onClick={() => setRecordingAction(action)}
                  >
                    {bindings[action]}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <button className="settings-panel__reset-btn" onClick={handleReset}>
        Reset to defaults
      </button>
    </>
  );
}

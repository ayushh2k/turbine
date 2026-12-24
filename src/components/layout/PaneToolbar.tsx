import { useState } from 'react';
import './PaneToolbar.css';

interface PaneToolbarProps {
  onSplitH: () => void;
  onSplitV: () => void;
  onClose: () => void;
  autoLaunch?: boolean;
  startupCommand?: string | null;
  onAutoLaunchChange?: (autoLaunch: boolean) => void;
  onStartupCommandChange?: (command: string | null) => void;
  onRunCommand?: (command: string) => void;
  onDetach?: () => void;
}

export function PaneToolbar({
  onSplitH,
  onSplitV,
  onClose,
  autoLaunch,
  startupCommand,
  onAutoLaunchChange,
  onStartupCommandChange,
  onRunCommand,
  onDetach,
}: PaneToolbarProps) {
  const [visible, setVisible] = useState(false);
  const [showConfig, setShowConfig] = useState(false);

  // What is being typed. Null when the field shows the saved command.
  const [draft, setDraft] = useState<string | null>(null);
  const commandText = draft ?? startupCommand ?? '';

  const saveCommand = () => {
    if (draft === null) return;
    setDraft(null);
    onStartupCommandChange?.(draft.trim() || null);
  };

  const runCommand = () => {
    const command = commandText.trim();
    saveCommand();
    if (command) onRunCommand?.(command);
  };

  return (
    <div
      className="pane-toolbar-trigger"
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => {
        // Hiding the field unmounts it without a blur
        saveCommand();
        setVisible(false);
        setShowConfig(false);
      }}
    >
      {visible && (
        <div className="pane-toolbar" role="toolbar" aria-label="Pane controls">
          <button
            className="pane-toolbar__btn"
            title="Split horizontal"
            aria-label="Split horizontal"
            onClick={onSplitH}
          >
            ⬌
          </button>
          <button
            className="pane-toolbar__btn"
            title="Split vertical"
            aria-label="Split vertical"
            onClick={onSplitV}
          >
            ⬍
          </button>
          {onAutoLaunchChange && (
            <button
              className={`pane-toolbar__btn ${showConfig ? 'pane-toolbar__btn--active' : ''}`}
              title="Auto-launch settings"
              aria-label="Auto-launch settings"
              onClick={() => setShowConfig((v) => !v)}
            >
              &#9881;
            </button>
          )}
          {onDetach && (
            <button
              className="pane-toolbar__btn"
              title="Detach to new workspace"
              aria-label="Detach to new workspace"
              onClick={onDetach}
            >
              ⇱
            </button>
          )}
          <button
            className="pane-toolbar__btn pane-toolbar__btn--close"
            title="Close pane"
            aria-label="Close pane"
            onClick={onClose}
          >
            ×
          </button>
        </div>
      )}
      {showConfig && visible && (
        <div className="pane-toolbar__config">
          <label className="pane-toolbar__config-row">
            <input
              type="checkbox"
              checked={autoLaunch ?? false}
              onChange={(e) => onAutoLaunchChange?.(e.target.checked)}
            />
            <span>Auto-launch on open</span>
          </label>
          <div className="pane-toolbar__config-command">
            <input
              className="pane-toolbar__config-input"
              type="text"
              placeholder="Startup command..."
              value={commandText}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={saveCommand}
              onKeyDown={(e) => {
                if (e.key === 'Enter') runCommand();
              }}
            />
            {commandText.trim() && onRunCommand && (
              <button
                className="pane-toolbar__config-run"
                title="Run command now"
                onClick={runCommand}
              >
                Run
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import { displayedEntries, useLogDashboardStore } from '../../../state/logDashboardStore';
import { openLogDashboard } from '../../../state/logSources';
import { LogToolbar } from './LogToolbar';
import { LogSourcePanel } from './LogSourcePanel';
import { LogVirtualList } from './LogVirtualList';
import './LogDashboard.css';

interface LogDashboardPaneProps {
  paneId: string;
  workspaceId: string;
  onFocus: () => void;
}

export function LogDashboardPane({ paneId, workspaceId, onFocus }: LogDashboardPaneProps) {
  const dashboard = useLogDashboardStore((s) => s.dashboards.get(paneId));
  const toggleExpanded = useLogDashboardStore((s) => s.toggleExpanded);
  const setAutoScroll = useLogDashboardStore((s) => s.setAutoScroll);

  const [showSourcePanel, setShowSourcePanel] = useState(false);

  useEffect(() => {
    void openLogDashboard(paneId);
  }, [paneId]);

  const handleToggleExpand = useCallback(
    (id: string) => {
      toggleExpanded(paneId, id);
    },
    [paneId, toggleExpanded],
  );

  const handleAutoScrollChange = useCallback(
    (v: boolean) => {
      setAutoScroll(paneId, v);
    },
    [paneId, setAutoScroll],
  );

  // Filtering a full 100k-entry buffer is the heaviest per-render work. While live it
  // reruns when the dashboard changes (once per flush), while paused only for the filter.
  const entries = useMemo(
    () => (dashboard ? displayedEntries(dashboard) : []),
    [dashboard?.filter, dashboard?.pausedEntries ?? dashboard],
  );
  const hasSources = (dashboard?.sources.length ?? 0) > 0;

  return (
    <div className="log-dashboard" onClick={onFocus}>
      <LogToolbar
        paneId={paneId}
        workspaceId={workspaceId}
        onOpenSourcePanel={() => setShowSourcePanel(true)}
      />

      {hasSources ? (
        <LogVirtualList
          entries={entries}
          expandedIds={dashboard?.expandedEntryIds ?? new Set()}
          onToggleExpand={handleToggleExpand}
          autoScroll={dashboard?.autoScroll ?? true}
          onAutoScrollChange={handleAutoScrollChange}
        />
      ) : (
        <div className="log-dashboard__empty">
          <div className="log-dashboard__empty-icon">📋</div>
          <div className="log-dashboard__empty-text">No log sources configured</div>
          <button
            className="log-dashboard__empty-btn"
            onClick={() => setShowSourcePanel(true)}
          >
            Add Source
          </button>
        </div>
      )}

      {showSourcePanel && (
        <LogSourcePanel paneId={paneId} onClose={() => setShowSourcePanel(false)} />
      )}
    </div>
  );
}

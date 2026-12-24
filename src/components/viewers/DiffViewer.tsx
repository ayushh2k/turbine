import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { GitDiff } from '../../types';
import { parseDiff, type DiffLineKind } from '../../utils/diffLines';
import './DiffViewer.css';

const LINE_CLASS: Record<DiffLineKind, string> = {
  add: 'diff-line diff-line--add',
  remove: 'diff-line diff-line--remove',
  hunk: 'diff-line diff-line--hunk',
  meta: 'diff-line diff-line--meta',
  context: 'diff-line',
};

interface DiffViewerProps {
  projectPath: string;
  onFocus?: () => void;
}

export function DiffViewer({ projectPath, onFocus }: DiffViewerProps) {
  const [gitDiff, setGitDiff] = useState<GitDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const latestRequest = useRef(0);

  const loadDiff = useCallback(async () => {
    const request = ++latestRequest.current;
    setLoading(true);
    setError(null);
    try {
      const result = await invoke<GitDiff>('get_git_diff', { path: projectPath });
      if (request === latestRequest.current) setGitDiff(result);
    } catch (e) {
      if (request === latestRequest.current) setError(String(e));
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  }, [projectPath]);

  useEffect(() => {
    void loadDiff();
  }, [loadDiff]);

  const { lines, hiddenLines } = useMemo(() => parseDiff(gitDiff?.diff ?? ''), [gitDiff]);
  const truncated = gitDiff?.truncated ?? false;

  return (
    <div className="diff-viewer" onClick={onFocus}>
      <div className="diff-viewer__header">
        <span className="diff-viewer__title">Agent Changes (git diff)</span>
        <button className="diff-viewer__refresh-btn" onClick={loadDiff} disabled={loading}>
          {loading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      <div className="diff-viewer__content">
        {error && <div className="diff-viewer__error">{error}</div>}
        
        {!error && !loading && gitDiff?.diff === '' && (
          <div className="diff-viewer__empty">No active changes found in workspace.</div>
        )}

        {!error && lines.length > 0 && (
          <div className="diff-viewer__code">
            {lines.map((line, index) => (
              <div key={index} className={LINE_CLASS[line.kind]}>
                <span className="diff-line-content">{line.text}</span>
              </div>
            ))}
            {(hiddenLines > 0 || truncated) && (
              <div className="diff-line--meta">
                {hiddenLines > 0
                  ? `${hiddenLines.toLocaleString('en-US')}${truncated ? '+' : ''} more lines`
                  : 'More changes'}{' '}
                not shown. Run git diff in a terminal to see them.
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

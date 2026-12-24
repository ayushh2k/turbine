import { useCallback, useEffect, useRef, useState } from 'react';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, lineNumbers, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { searchKeymap, openSearchPanel } from '@codemirror/search';
import { oneDark } from '@codemirror/theme-one-dark';
import { invoke } from '@tauri-apps/api/core';
import { type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { detectLanguage, getLanguageExtension } from '../../utils/languageDetect';
import { diffRange } from '../../utils/textDiff';
import {
  isDirty,
  useCodeDocumentStore,
  type CodeDocument,
} from '../../state/codeDocumentStore';
import { CloseConfirmDialog } from '../overlays/CloseConfirmDialog';
import { EmptyViewer } from './EmptyViewer';
import './CodeViewer.css';

interface CodeViewerProps {
  paneId: string;
  filePath: string;
  onFocus?: () => void;
  onActiveFileChange?: (filePath: string) => void;
}

function getBanner(doc: CodeDocument | undefined): string | null {
  if (!doc) return null;
  if (doc.saveError) return doc.saveError;
  if (doc.loadError) return doc.loadError;
  if (doc.conflict) {
    return 'File changed on disk. You have unsaved edits. Save to keep your changes, or close and reopen to load the external version.';
  }
  if (doc.loaded && !doc.editable) {
    return 'This file is not UTF-8 text, so it is read-only.';
  }
  return null;
}

export function CodeViewer({
  paneId,
  filePath,
  onFocus,
  onActiveFileChange,
}: CodeViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [closingFile, setClosingFile] = useState<string | null>(null);

  const pane = useCodeDocumentStore((s) => s.panes[paneId]);
  const openFile = useCodeDocumentStore((s) => s.openFile);
  const closeFile = useCodeDocumentStore((s) => s.closeFile);
  const activeFile = pane?.activeFile ?? null;
  const activeDocument = activeFile === null ? undefined : pane?.documents[activeFile];
  const banner = getBanner(activeDocument);

  // New panes hold '.' until a file is picked.
  useEffect(() => {
    if (filePath !== '.') openFile(paneId, filePath);
  }, [paneId, filePath, openFile]);

  useEffect(() => {
    const handleSearch = (event: Event) => {
      const customEvent = event as CustomEvent<{ paneId?: string }>;
      if (customEvent.detail?.paneId !== paneId || !viewRef.current) {
        return;
      }

      viewRef.current.focus();
      openSearchPanel(viewRef.current);
    };

    window.addEventListener('turbine:search-focused-pane', handleSearch);
    return () => window.removeEventListener('turbine:search-focused-pane', handleSearch);
  }, [paneId]);

  // Editor for the active tab
  useEffect(() => {
    if (!containerRef.current || activeFile === null) return;

    const getDocument = () =>
      useCodeDocumentStore.getState().panes[paneId]?.documents[activeFile];
    const undoHistory = new Compartment();
    const readOnly = new Compartment();
    const initial = getDocument();

    const extensions = [
      lineNumbers(),
      undoHistory.of(history()),
      readOnly.of(EditorState.readOnly.of(!initial?.editable)),
      oneDark,
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          useCodeDocumentStore.getState().edit(paneId, activeFile, update.state.doc.toString());
        }
      }),
    ];

    const langExtension = getLanguageExtension(detectLanguage(activeFile));
    if (langExtension) {
      extensions.push(langExtension);
    }

    const view = new EditorView({
      state: EditorState.create({ doc: initial?.content ?? '', extensions }),
      parent: containerRef.current,
    });
    viewRef.current = view;

    let shownRevision = initial?.revision;
    const unsubscribe = useCodeDocumentStore.subscribe(() => {
      const doc = getDocument();
      if (!doc || doc.revision === shownRevision) return;
      shownRevision = doc.revision;

      // Taking the history out and putting it back clears it, so undo cannot go past a load.
      view.dispatch({
        changes: diffRange(view.state.doc.toString(), doc.content),
        effects: [
          undoHistory.reconfigure([]),
          readOnly.reconfigure(EditorState.readOnly.of(!doc.editable)),
        ],
      });
      view.dispatch({ effects: undoHistory.reconfigure(history()) });
    });

    return () => {
      unsubscribe();
      view.destroy();
      viewRef.current = null;
    };
  }, [paneId, activeFile]);

  // Read the active file, and again whenever it changes on disk
  useEffect(() => {
    if (activeFile === null) return;

    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    const refresh = () => {
      if (!disposed) void useCodeDocumentStore.getState().refresh(paneId, activeFile);
    };

    const watching = invoke('watch_file', { path: activeFile }).then(
      () => true,
      () => false,
    );
    const listening = getCurrentWebviewWindow()
      .listen<string | { path: string }>('file_changed', (event) => {
        const changedPath =
          typeof event.payload === 'string' ? event.payload : event.payload.path;
        if (changedPath === activeFile) refresh();
      })
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
      })
      .catch(() => {});
    void Promise.all([watching, listening]).then(refresh);

    return () => {
      disposed = true;
      unlisten?.();
      // The backend counts viewers, so only a watch that started may be taken back.
      void watching.then((started) => {
        if (started) invoke('unwatch_file', { path: activeFile }).catch(() => {});
      });
    };
  }, [paneId, activeFile]);

  // Save handler (Cmd+S or Ctrl+S)
  useEffect(() => {
    if (activeFile === null) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void useCodeDocumentStore.getState().save(paneId, activeFile);
      }
      if (e.ctrlKey && e.key === 'f') {
        e.preventDefault();
        if (viewRef.current) {
          openSearchPanel(viewRef.current);
        }
      }
    };

    const container = containerRef.current;
    container?.addEventListener('keydown', handleKeyDown);
    return () => container?.removeEventListener('keydown', handleKeyDown);
  }, [paneId, activeFile]);

  const handleSelectTab = useCallback(
    (path: string) => {
      if (path === activeFile) return;
      openFile(paneId, path);
      onActiveFileChange?.(path);
    },
    [paneId, activeFile, openFile, onActiveFileChange],
  );

  const closeTab = useCallback(
    (path: string) => {
      setClosingFile(null);
      closeFile(paneId, path);
      const nextFile = useCodeDocumentStore.getState().panes[paneId]?.activeFile;
      if (path === activeFile && nextFile) onActiveFileChange?.(nextFile);
    },
    [paneId, activeFile, closeFile, onActiveFileChange],
  );

  const handleCloseTab = useCallback(
    (path: string) => {
      const doc = useCodeDocumentStore.getState().panes[paneId]?.documents[path];
      if (doc && isDirty(doc)) {
        setClosingFile(path);
      } else {
        closeTab(path);
      }
    },
    [paneId, closeTab],
  );

  const handleCancelClose = useCallback(() => setClosingFile(null), []);

  const handleCloseTabMouseDown = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
  }, []);

  if (activeFile === null && (filePath === '.' || pane)) {
    return <EmptyViewer onFocus={onFocus} />;
  }

  const openFiles = pane?.openFiles ?? [];
  const activePath = activeFile ?? filePath;

  return (
    <div className="code-viewer" onClick={onFocus}>
      <div className="code-viewer__header">
        <div className="code-viewer__tabs" role="tablist" aria-label="Open files">
          {openFiles.map((path) => {
            const isActive = path === activeFile;
            const doc = pane?.documents[path];
            return (
              <button
                key={path}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={[
                  'code-viewer__tab',
                  isActive ? 'code-viewer__tab--active' : '',
                ].filter(Boolean).join(' ')}
                onClick={() => handleSelectTab(path)}
              >
                <span className="code-viewer__tab-label">
                  {path.split('/').pop()}
                  {doc && isDirty(doc) && <span className="code-viewer__dirty-dot" title="Unsaved changes" />}
                </span>
                {openFiles.length > 1 && (
                  <span
                    className="code-viewer__tab-close"
                    role="button"
                    tabIndex={0}
                    onMouseDown={handleCloseTabMouseDown}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleCloseTab(path);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        event.stopPropagation();
                        handleCloseTab(path);
                      }
                    }}
                  >
                    ×
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className="code-viewer__meta">
          <span className="code-viewer__filename" title={activePath}>
            {activePath}
          </span>
          <span className="code-viewer__lang">
            {activeDocument?.loaded || banner ? detectLanguage(activePath) : 'Loading...'}
          </span>
        </div>
      </div>
      {banner && <div className="code-viewer__error">{banner}</div>}
      <div className="code-viewer__editor" ref={containerRef} />
      {closingFile !== null && (
        <CloseConfirmDialog
          message={`${closingFile.split('/').pop()} has unsaved edits. Close and lose them?`}
          onConfirm={() => closeTab(closingFile)}
          onCancel={handleCancelClose}
        />
      )}
    </div>
  );
}

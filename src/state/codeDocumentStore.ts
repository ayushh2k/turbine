import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore } from './workspaceStore';
import { registerUnsavedCheck } from './unsavedPanes';
import type { FileContent } from '../types';

const CHUNK_SIZE = 512 * 1024;

type LineEnding = '\n' | '\r\n' | '\r';

export interface CodeDocument {
  /** Editor text, with LF line endings. */
  content: string;
  /** Text last seen on disk, with LF line endings. */
  baseline: string;
  lineEnding: LineEnding;
  loaded: boolean;
  editable: boolean;
  /** The file changed on disk while there were unsaved edits. */
  conflict: boolean;
  loadError: string | null;
  saveError: string | null;
  /** Goes up whenever the editor has to take over content or editability from here. */
  revision: number;
}

export interface PaneDocuments {
  openFiles: string[];
  activeFile: string | null;
  documents: Record<string, CodeDocument>;
}

interface DiskFile {
  text: string;
  isText: boolean;
}

interface CodeDocumentState {
  panes: Record<string, PaneDocuments>;
  /** Add the file to the pane's tabs if needed and make it the active one. */
  openFile: (paneId: string, path: string) => void;
  /** Close a tab and forget its edits. */
  closeFile: (paneId: string, path: string) => void;
  edit: (paneId: string, path: string, content: string) => void;
  /** Read the file and take over the disk version unless there are unsaved edits. */
  refresh: (paneId: string, path: string) => Promise<void>;
  save: (paneId: string, path: string) => Promise<void>;
}

const EMPTY_PANE: PaneDocuments = { openFiles: [], activeFile: null, documents: {} };

const EMPTY_DOCUMENT: CodeDocument = {
  content: '',
  baseline: '',
  lineEnding: '\n',
  loaded: false,
  editable: false,
  conflict: false,
  loadError: null,
  saveError: null,
  revision: 0,
};

export function isDirty(doc: CodeDocument): boolean {
  return doc.loaded && doc.content !== doc.baseline;
}

/** The most common line ending in the text, LF when there is a tie or none. */
export function detectLineEnding(text: string): LineEnding {
  if (!text.includes('\r')) return '\n';
  const crlf = text.split('\r\n').length - 1;
  const lf = text.split('\n').length - 1 - crlf;
  const cr = text.split('\r').length - 1 - crlf;
  if (crlf > lf && crlf >= cr) return '\r\n';
  return cr > lf ? '\r' : '\n';
}

/** Decide what a fresh read of the file means for the open document. */
export function applyDiskFile(doc: CodeDocument, disk: DiskFile): CodeDocument {
  const text = disk.text.replace(/\r\n?/g, '\n');

  if (isDirty(doc) && text !== doc.content && text !== doc.baseline) {
    return { ...doc, conflict: true, loadError: null };
  }

  const keepEdits = isDirty(doc) && text === doc.baseline;
  const content = keepEdits ? doc.content : text;
  const editorIsCurrent =
    doc.loaded && content === doc.content && disk.isText === doc.editable;

  return {
    ...doc,
    content,
    baseline: text,
    lineEnding: detectLineEnding(disk.text),
    loaded: true,
    editable: disk.isText,
    conflict: false,
    loadError: null,
    revision: editorIsCurrent ? doc.revision : doc.revision + 1,
  };
}

async function readFile(path: string): Promise<DiskFile> {
  let text = '';
  let offset = 0;
  let isText = true;

  for (;;) {
    const chunk = await invoke<FileContent>('read_file', { path, offset, limit: CHUNK_SIZE });
    text += chunk.content;
    isText = isText && chunk.isText;
    if (chunk.isComplete) return { text, isText };
    if (!(chunk.nextOffset > offset)) throw new Error('the file could not be read to the end');
    offset = chunk.nextOffset;
  }
}

interface PendingRead {
  /** A change was reported after this read started. */
  again: boolean;
  /** A save started after this read started, so its result may be old or half written. */
  stale: boolean;
  promise: Promise<void>;
}

const reads = new Map<string, PendingRead>();
const saves = new Map<string, Promise<void>>();

const documentKey = (paneId: string, path: string) => `${paneId}\n${path}`;

export const useCodeDocumentStore = create<CodeDocumentState>((set, get) => {
  const getDocument = (paneId: string, path: string) => get().panes[paneId]?.documents[path];

  const updateDocument = (
    paneId: string,
    path: string,
    update: (doc: CodeDocument) => CodeDocument,
  ) => {
    set((state) => {
      const pane = state.panes[paneId];
      const doc = pane?.documents[path];
      if (!doc) return state;
      const documents = { ...pane.documents, [path]: update(doc) };
      return { panes: { ...state.panes, [paneId]: { ...pane, documents } } };
    });
  };

  const waitForSaves = async (key: string) => {
    while (saves.has(key)) await saves.get(key);
  };

  const readUntilCurrent = async (read: PendingRead, paneId: string, path: string) => {
    const key = documentKey(paneId, path);
    do {
      await waitForSaves(key);
      read.again = false;
      read.stale = false;
      try {
        const disk = await readFile(path);
        if (read.stale) {
          read.again = true;
        } else {
          updateDocument(paneId, path, (doc) => applyDiskFile(doc, disk));
        }
      } catch (err) {
        if (/is a directory/i.test(String(err)) && !getDocument(paneId, path)?.loaded) {
          get().closeFile(paneId, path);
        } else {
          updateDocument(paneId, path, (doc) => ({
            ...doc,
            loadError: `Failed to load file: ${err}`,
          }));
        }
      }
    } while (read.again);
    reads.delete(key);
  };

  const write = async (paneId: string, path: string, doc: CodeDocument) => {
    const { content, lineEnding } = doc;
    try {
      await invoke('write_file', { path, content: content.replace(/\n/g, lineEnding) });
      updateDocument(paneId, path, (current) =>
        current.loaded
          ? { ...current, baseline: content, conflict: false, loadError: null, saveError: null }
          : current,
      );
    } catch (err) {
      updateDocument(paneId, path, (current) => ({
        ...current,
        saveError: `Save failed: ${err}`,
      }));
    }
  };

  return {
    panes: {},

    openFile: (paneId, path) => {
      set((state) => {
        const pane = state.panes[paneId] ?? EMPTY_PANE;
        if (pane.activeFile === path) return state;
        const next: PaneDocuments = pane.openFiles.includes(path)
          ? { ...pane, activeFile: path }
          : {
              openFiles: [...pane.openFiles, path],
              activeFile: path,
              documents: { ...pane.documents, [path]: EMPTY_DOCUMENT },
            };
        return { panes: { ...state.panes, [paneId]: next } };
      });
    },

    closeFile: (paneId, path) => {
      set((state) => {
        const pane = state.panes[paneId];
        const index = pane?.openFiles.indexOf(path) ?? -1;
        if (index === -1) return state;
        const openFiles = pane.openFiles.filter((file) => file !== path);
        const { [path]: _closed, ...documents } = pane.documents;
        const activeFile =
          pane.activeFile === path
            ? (openFiles[Math.max(0, index - 1)] ?? null)
            : pane.activeFile;
        return { panes: { ...state.panes, [paneId]: { openFiles, activeFile, documents } } };
      });
    },

    edit: (paneId, path, content) => {
      const doc = getDocument(paneId, path);
      if (!doc?.loaded || !doc.editable || doc.content === content) return;
      updateDocument(paneId, path, (current) => ({ ...current, content }));
      // Undoing back to the old disk text leaves nothing to protect, so take the new version.
      if (doc.conflict && content === doc.baseline) void get().refresh(paneId, path);
    },

    refresh: (paneId, path) => {
      const key = documentKey(paneId, path);
      const running = reads.get(key);
      if (running) {
        running.again = true;
        return running.promise;
      }
      const read: PendingRead = { again: false, stale: false, promise: Promise.resolve() };
      reads.set(key, read);
      read.promise = readUntilCurrent(read, paneId, path);
      return read.promise;
    },

    save: async (paneId, path) => {
      const key = documentKey(paneId, path);
      await waitForSaves(key);
      const doc = getDocument(paneId, path);
      if (!doc || !doc.editable || !isDirty(doc)) return;

      const read = reads.get(key);
      if (read) read.stale = true;

      const saving = write(paneId, path, doc).finally(() => saves.delete(key));
      saves.set(key, saving);
      await saving;
    },
  };
});

/** True when any file open in the pane has edits that are not on disk. */
export function hasUnsavedChanges(paneId: string): boolean {
  const pane = useCodeDocumentStore.getState().panes[paneId];
  return pane !== undefined && Object.values(pane.documents).some(isDirty);
}

registerUnsavedCheck(hasUnsavedChanges);

// Documents outlive the component (split, Home) and go away with the pane itself.
useWorkspaceStore.subscribe((state, prevState) => {
  if (state.workspaces === prevState.workspaces) return;
  const { panes } = useCodeDocumentStore.getState();
  const paneIds = new Set(state.workspaces.flatMap((w) => w.panes.map((pane) => pane.id)));
  const kept = Object.entries(panes).filter(([paneId]) => paneIds.has(paneId));
  if (kept.length < Object.keys(panes).length) {
    useCodeDocumentStore.setState({ panes: Object.fromEntries(kept) });
  }
});

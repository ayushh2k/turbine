import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { detectLineEnding, hasUnsavedChanges, useCodeDocumentStore } from './codeDocumentStore';
import { paneHasUnsavedChanges } from './unsavedPanes';
import { createDefaultWorkspace, useWorkspaceStore } from './workspaceStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const PATH = '/a.ts';
const store = () => useCodeDocumentStore.getState();
const doc = (paneId: string) => store().panes[paneId]?.documents[PATH];

let disk: string;
let onRead: (content: string) => Promise<void>;

beforeEach(() => {
  disk = 'disk';
  onRead = async () => {};
  useCodeDocumentStore.setState({ panes: {} });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'read_file') {
      const content = disk;
      await onRead(content);
      return {
        content,
        totalSize: content.length,
        nextOffset: content.length,
        isComplete: true,
        isText: true,
      };
    }
    if (command === 'write_file' && args && 'content' in args) disk = String(args.content);
    return null;
  });
});

async function openLoaded(paneId: string) {
  store().openFile(paneId, PATH);
  await store().refresh(paneId, PATH);
}

describe('codeDocumentStore', () => {
  it('reports unsaved changes for a pane until they are saved', async () => {
    await openLoaded('p');
    expect(hasUnsavedChanges('p')).toBe(false);
    store().edit('p', PATH, 'edited');
    expect(hasUnsavedChanges('p')).toBe(true);
    // This is what the close dialog asks.
    expect(paneHasUnsavedChanges('p')).toBe(true);
    await store().save('p', PATH);
    expect(disk).toBe('edited');
    expect(hasUnsavedChanges('p')).toBe(false);
    expect(hasUnsavedChanges('unknown')).toBe(false);
  });

  it('ignores a read that started before a save', async () => {
    await openLoaded('p');
    const finishRead = vi.fn();
    onRead = () => new Promise((resolve) => finishRead.mockImplementation(resolve));
    const reading = store().refresh('p', PATH);
    await vi.waitFor(() => expect(finishRead.getMockImplementation()).toBeDefined());
    store().edit('p', PATH, 'edited');
    await store().save('p', PATH);
    onRead = async () => {};
    finishRead();
    await reading;
    expect(doc('p')).toMatchObject({ content: 'edited', baseline: 'edited', conflict: false });
  });

  it('keeps the edits and says so when a save fails', async () => {
    await openLoaded('p');
    store().edit('p', PATH, 'edited');
    vi.mocked(invoke).mockRejectedValueOnce('disk full');
    await store().save('p', PATH);
    expect(hasUnsavedChanges('p')).toBe(true);
    expect(doc('p').saveError).toContain('disk full');
  });

  it('takes the disk version once a conflicting edit is undone', async () => {
    await openLoaded('p');
    store().edit('p', PATH, 'edited');
    disk = 'from agent';
    await store().refresh('p', PATH);
    expect(doc('p')).toMatchObject({ content: 'edited', conflict: true });
    store().edit('p', PATH, 'disk');
    await store().refresh('p', PATH);
    expect(doc('p')).toMatchObject({ content: 'from agent', conflict: false });
  });

  it('closes a path that turns out to be a folder', async () => {
    vi.mocked(invoke).mockRejectedValueOnce('Failed to read file: Is a directory (os error 21)');
    await openLoaded('p');
    expect(store().panes.p).toMatchObject({ openFiles: [], activeFile: null });
  });

  it('keeps documents while the pane is in some workspace and drops them after', async () => {
    const first = createDefaultWorkspace('one');
    const second = createDefaultWorkspace('two');
    const paneId = first.panes[0].id;
    useWorkspaceStore.setState({ workspaces: [first, second] });
    await openLoaded(paneId);
    store().edit(paneId, PATH, 'edited');

    useWorkspaceStore.setState({
      workspaces: [{ ...second, panes: [...second.panes, ...first.panes] }],
    });
    expect(hasUnsavedChanges(paneId)).toBe(true);

    useWorkspaceStore.setState({ workspaces: [second] });
    expect(store().panes[paneId]).toBeUndefined();
  });

  it.each([
    ['a\r\nb\r\nc\n', '\r\n'],
    ['a\nb\nc\r\n', '\n'],
    ['a\rb\r', '\r'],
    ['no newline', '\n'],
  ])('picks the dominant line ending of %j', (text, expected) => {
    expect(detectLineEnding(text)).toBe(expected);
  });
});

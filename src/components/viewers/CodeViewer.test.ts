// @vitest-environment jsdom
import { createElement } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeViewer } from './CodeViewer';

const backend = vi.hoisted(() => ({
  disk: new Map<string, Uint8Array>(),
  writes: [] as { path: string; content: string }[],
  reads: [] as string[],
  maxChunk: Infinity,
  readGate: null as Promise<void> | null,
  writeGate: null as Promise<void> | null,
  listeners: new Set<(event: { payload: string }) => void>(),
}));

function readChunk(path: string, offset: number, limit: number) {
  if (path === '/project') throw 'Failed to read file: Is a directory (os error 21)';
  const bytes = backend.disk.get(path);
  if (!bytes) throw 'No such file';
  let end = Math.min(bytes.length, offset + Math.min(limit, backend.maxChunk));
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
  const chunk = bytes.slice(offset, end);
  let isText = true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(chunk);
  } catch {
    isText = false;
  }
  return {
    content: new TextDecoder('utf-8', { ignoreBOM: true }).decode(chunk),
    totalSize: bytes.length,
    nextOffset: end,
    isComplete: end >= bytes.length,
    isText,
  };
}

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (
    command: string,
    args: { path: string; offset: number; limit: number; content: string },
  ) => {
    if (command === 'read_file') {
      backend.reads.push(args.path);
      const chunk = readChunk(args.path, args.offset, args.limit);
      await (args.offset > 0 || chunk.isComplete ? backend.readGate : null);
      return chunk;
    }
    if (command === 'write_file') {
      backend.writes.push({ path: args.path, content: args.content });
      backend.disk.set(args.path, new TextEncoder().encode(args.content));
      await backend.writeGate;
    }
    return null;
  },
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    listen: async (_name: string, callback: (event: { payload: string }) => void) => {
      backend.listeners.add(callback);
      return () => backend.listeners.delete(callback);
    },
  }),
}));

let nextPane = 0;
let paneId = '';
let root: HTMLElement;

function gate() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function putFile(path: string, content: string) {
  backend.disk.set(path, new TextEncoder().encode(content));
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function open(filePath: string) {
  const result = render(createElement(CodeViewer, { paneId, filePath }));
  root = result.container;
  await settle();
  return {
    unmount: result.unmount,
    show: async (path: string) => {
      result.rerender(createElement(CodeViewer, { paneId, filePath: path }));
      await settle();
    },
  };
}

function editor(): EditorView {
  const element = root.querySelector<HTMLElement>('.cm-editor');
  const view = element && EditorView.findFromDOM(element);
  if (!view) throw new Error('no editor');
  return view;
}

const text = () => editor().state.doc.toString();
const banner = () => root.querySelector('.code-viewer__error')?.textContent ?? null;
const isDirty = () => root.querySelector('.code-viewer__dirty-dot') !== null;

function type(insert: string, at = 0) {
  act(() => editor().dispatch({ changes: { from: at, insert }, userEvent: 'input.type' }));
}

function pressSave(modifier: 'ctrlKey' | 'metaKey' = 'ctrlKey') {
  fireEvent.keyDown(editor().contentDOM, { key: 's', [modifier]: true });
}

async function fileChanged(path: string) {
  backend.listeners.forEach((listener) => listener({ payload: path }));
  await settle();
}

async function click(element: Element | null | undefined) {
  if (!element) throw new Error('nothing to click');
  fireEvent.click(element);
  await settle();
}

const tab = (name: string) =>
  Array.from(root.querySelectorAll('[role="tab"]')).find((el) => el.textContent?.includes(name));

beforeEach(() => {
  paneId = `pane-${(nextPane += 1)}`;
  backend.disk.clear();
  backend.writes.length = 0;
  backend.reads.length = 0;
  backend.maxChunk = Infinity;
  backend.readGate = null;
  backend.writeGate = null;
  Range.prototype.getClientRects = () => document.createElement('div').getClientRects();
});

afterEach(cleanup);

describe('CodeViewer', () => {
  it('joins multi-byte files that arrive in several chunks', async () => {
    const content = 'aé漢字😀b'.repeat(6);
    putFile('/a.ts', content);
    backend.maxChunk = 8;
    await open('/a.ts');
    expect(text()).toBe(content);
  });

  it('never writes a file that is not UTF-8', async () => {
    backend.disk.set('/a.txt', new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
    await open('/a.txt');
    type('x');
    pressSave();
    await settle();
    expect(backend.writes).toEqual([]);
    expect(editor().state.readOnly).toBe(true);
    expect(banner()).toContain('read-only');
  });

  it('does not write when there is nothing to save', async () => {
    putFile('/a.ts', 'hello');
    await open('/a.ts');
    pressSave();
    await settle();
    expect(backend.writes).toEqual([]);
  });

  it('does not save a file that is still loading', async () => {
    putFile('/a.ts', 'one two three');
    backend.maxChunk = 4;
    const reading = gate();
    backend.readGate = reading.promise;
    await open('/a.ts');
    type('x');
    pressSave();
    await settle();
    expect(backend.writes).toEqual([]);
    reading.open();
    await settle();
    expect(text()).toBe('one two three');
  });

  it('shows the whole file after switching away while it was loading', async () => {
    putFile('/a.ts', 'one two three');
    putFile('/b.ts', 'b');
    backend.maxChunk = 4;
    const reading = gate();
    backend.readGate = reading.promise;
    const viewer = await open('/a.ts');
    await viewer.show('/b.ts');
    await viewer.show('/a.ts');
    reading.open();
    await settle();
    type('X');
    pressSave();
    await settle();
    expect(backend.writes).toEqual([{ path: '/a.ts', content: 'Xone two three' }]);
  });

  it('re-reads a clean background tab when it becomes active', async () => {
    putFile('/a.ts', 'old');
    putFile('/b.ts', 'b');
    const viewer = await open('/a.ts');
    await viewer.show('/b.ts');
    putFile('/a.ts', 'new from agent');
    await viewer.show('/a.ts');
    expect(text()).toBe('new from agent');
    expect(isDirty()).toBe(false);
  });

  it('warns when an edited background tab changed on disk', async () => {
    putFile('/a.ts', 'old');
    putFile('/b.ts', 'b');
    const viewer = await open('/a.ts');
    type('mine ');
    await viewer.show('/b.ts');
    putFile('/a.ts', 'new from agent');
    await viewer.show('/a.ts');
    expect(text()).toBe('mine old');
    expect(banner()).toContain('changed on disk');
  });

  it('asks before closing an edited tab and then forgets the edits', async () => {
    putFile('/a.ts', 'disk');
    putFile('/b.ts', 'b');
    const viewer = await open('/a.ts');
    type('mine ');
    await viewer.show('/b.ts');
    await click(tab('a.ts')?.querySelector('.code-viewer__tab-close'));
    expect(tab('a.ts')).toBeDefined();
    await click(root.querySelector('.close-confirm__btn--close'));
    expect(tab('a.ts')).toBeUndefined();
    await viewer.show('/a.ts');
    expect(text()).toBe('disk');
  });

  it('keeps edits and tabs when the pane is remounted', async () => {
    putFile('/a.ts', 'disk');
    putFile('/b.ts', 'b');
    const viewer = await open('/a.ts');
    await viewer.show('/b.ts');
    type('mine ');
    viewer.unmount();
    await open('/b.ts');
    expect(text()).toBe('mine b');
    expect(isDirty()).toBe(true);
    expect(tab('a.ts')).toBeDefined();
  });

  it('keeps the cursor and later typing when the watcher reports our own save', async () => {
    putFile('/a.ts', 'abcdef');
    await open('/a.ts');
    type('X', 3);
    act(() => editor().dispatch({ selection: { anchor: 4 } }));
    pressSave();
    await settle();
    await fileChanged('/a.ts');
    expect(editor().state.selection.main.head).toBe(4);
    type('Y', 4);
    await fileChanged('/a.ts');
    expect(text()).toBe('abcXYdef');
    expect(banner()).toBeNull();
  });

  it('shows no conflict when the watcher reports a save that has not resolved yet', async () => {
    putFile('/a.ts', 'abc');
    await open('/a.ts');
    type('X');
    const writing = gate();
    backend.writeGate = writing.promise;
    pressSave();
    await fileChanged('/a.ts');
    type('Y');
    writing.open();
    await settle();
    expect(banner()).toBeNull();
    expect(text()).toBe('YXabc');
    expect(isDirty()).toBe(true);
  });

  it('keeps text typed while an external change is being read', async () => {
    putFile('/a.ts', 'abc');
    await open('/a.ts');
    putFile('/a.ts', 'agent');
    const reading = gate();
    backend.readGate = reading.promise;
    await fileChanged('/a.ts');
    type('mine ');
    reading.open();
    await settle();
    expect(text()).toBe('mine abc');
    expect(banner()).toContain('changed on disk');
  });

  it('loads an external change without moving the cursor off its text', async () => {
    putFile('/a.ts', 'one\ntwo\nthree');
    await open('/a.ts');
    act(() => editor().dispatch({ selection: { anchor: 9 } }));
    putFile('/a.ts', 'zero\none\ntwo\nthree');
    await fileChanged('/a.ts');
    expect(text()).toBe('zero\none\ntwo\nthree');
    expect(editor().state.selection.main.head).toBe(14);
  });

  it('writes CRLF files back with CRLF and reloads them when they change', async () => {
    putFile('/a.ts', 'a\r\nb\r\n');
    await open('/a.ts');
    type('X');
    pressSave();
    await settle();
    expect(backend.writes[0].content).toBe('Xa\r\nb\r\n');
    putFile('/a.ts', 'agent\r\n');
    await fileChanged('/a.ts');
    expect(text()).toBe('agent\n');
    expect(banner()).toBeNull();
  });

  it('cannot undo the load or an external reload', async () => {
    putFile('/a.ts', 'hello');
    await open('/a.ts');
    act(() => {
      undo(editor());
    });
    expect(text()).toBe('hello');
    type('X');
    pressSave();
    await settle();
    putFile('/a.ts', 'agent');
    await fileChanged('/a.ts');
    act(() => {
      undo(editor());
    });
    expect(text()).toBe('agent');
  });

  it('saves with Cmd+S', async () => {
    putFile('/a.ts', 'a');
    await open('/a.ts');
    type('X');
    pressSave('metaKey');
    await settle();
    expect(backend.writes).toEqual([{ path: '/a.ts', content: 'Xa' }]);
    expect(isDirty()).toBe(false);
  });

  it('asks for a file instead of reading the placeholder path', async () => {
    await open('.');
    expect(backend.reads).toEqual([]);
    expect(root.textContent).toContain('Open a file');
  });

  it('asks for a file when the pane points at a folder, then opens the picked one', async () => {
    putFile('/project/a.ts', 'hello');
    const viewer = await open('/project');
    expect(root.textContent).toBe('Open a file from the sidebar');
    await viewer.show('/project/a.ts');
    expect(text()).toBe('hello');
    expect(tab('project')).toBeUndefined();
  });
});

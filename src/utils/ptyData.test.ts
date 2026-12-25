import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type SignalHandler = (event: { payload: { pane_id: string } }) => void;

const backend = vi.hoisted(() => ({
  buffers: new Map<string, string>(),
  takes: 0,
  signal: null as SignalHandler | null,
  onTake: null as (() => void) | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (_cmd: string, { paneId }: { paneId: string }) => {
    backend.takes += 1;
    const data = backend.buffers.get(paneId) ?? '';
    backend.buffers.set(paneId, '');
    backend.onTake?.();
    await Promise.resolve();
    return new TextEncoder().encode(data).buffer;
  },
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    listen: async (_event: string, handler: SignalHandler) => {
      backend.signal = handler;
      return () => {};
    },
  }),
}));

import { attachPtyConsumer, flushPtyOutput } from './ptyData';

/** Same contract as the Rust buffer: signal only when it goes from empty to non-empty. */
function emit(paneId: string, text: string) {
  const before = backend.buffers.get(paneId) ?? '';
  backend.buffers.set(paneId, before + text);
  if (before === '') backend.signal?.({ payload: { pane_id: paneId } });
}

function collector() {
  const seen = { text: '' };
  return { seen, onBytes: (bytes: Uint8Array) => void (seen.text += new TextDecoder().decode(bytes)) };
}

const detachers: Array<() => void> = [];
function attach(paneId: string, consumer: Parameters<typeof attachPtyConsumer>[1]) {
  const detach = attachPtyConsumer(paneId, consumer);
  detachers.push(detach);
  return detach;
}

beforeEach(() => {
  vi.useFakeTimers();
  backend.buffers.clear();
  backend.takes = 0;
  backend.onTake = null;
});

afterEach(() => {
  detachers.splice(0).forEach((detach) => detach());
  vi.useRealTimers();
});

describe('PTY output delivery', () => {
  it('gives every consumer of a pane all of its output', async () => {
    const terminal = collector();
    const summary = collector();
    attach('swarm-1', terminal);
    attach('swarm-1', summary);

    emit('swarm-1', 'one');
    await vi.advanceTimersByTimeAsync(100);
    emit('swarm-1', 'two');
    await vi.advanceTimersByTimeAsync(100);

    expect(terminal.seen.text).toBe('onetwo');
    expect(summary.seen.text).toBe('onetwo');
  });

  it('keeps a remounted consumer fed while output never pauses', async () => {
    const before = collector();
    const after = collector();
    const detach = attach('p', before);

    emit('p', 'a');
    await vi.advanceTimersByTimeAsync(5);
    detach();
    attach('p', after);
    for (const chunk of ['b', 'c', 'd']) {
      emit('p', chunk);
      await vi.advanceTimersByTimeAsync(40);
    }

    expect(before.seen.text + after.seen.text).toBe('abcd');
  });

  it('does not wait for the next kick when bytes land during an empty take', async () => {
    const terminal = collector();
    attach('p', terminal);
    await vi.advanceTimersByTimeAsync(0);

    backend.onTake = () => {
      backend.onTake = null;
      emit('p', 'late');
    };
    await flushPtyOutput('p');
    await vi.advanceTimersByTimeAsync(50);

    expect(terminal.seen.text).toBe('late');
  });

  it('recovers from a lost signal within one kick interval', async () => {
    const terminal = collector();
    attach('p', terminal);
    await vi.advanceTimersByTimeAsync(10);

    backend.buffers.set('p', 'unsignalled');
    await vi.advanceTimersByTimeAsync(2100);

    expect(terminal.seen.text).toBe('unsignalled');
  });

  it('is not stalled by a consumer that detaches without finishing its write', async () => {
    const summary = collector();
    const detachStuck = attach('p', { onBytes: () => new Promise<void>(() => {}) });
    attach('p', summary);

    emit('p', 'first ');
    await vi.advanceTimersByTimeAsync(10);
    detachStuck();
    emit('p', 'second');
    await vi.advanceTimersByTimeAsync(100);

    expect(summary.seen.text).toBe('first second');
  });

  it('waits for a slow consumer before pulling more, so the child gets backpressure', async () => {
    let finishWrite = () => {};
    attach('p', { onBytes: () => new Promise<void>((resolve) => (finishWrite = resolve)) });
    emit('p', 'chunk');
    await vi.advanceTimersByTimeAsync(10);
    const takesWhileBusy = backend.takes;

    emit('p', 'more');
    await vi.advanceTimersByTimeAsync(1000);
    expect(backend.takes).toBe(takesWhileBusy);

    finishWrite();
    await vi.advanceTimersByTimeAsync(100);
    expect(backend.takes).toBeGreaterThan(takesWhileBusy);
  });

  it('stops polling once nothing is attached', async () => {
    attach('p', collector())();
    await vi.advanceTimersByTimeAsync(50);
    const takes = backend.takes;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(backend.takes).toBe(takes);
  });

  it('flush resolves only after buffered output was delivered', async () => {
    const summary = collector();
    attach('p', summary);
    await vi.advanceTimersByTimeAsync(10);
    backend.buffers.set('p', 'tail');

    const flushed = flushPtyOutput('p').then(() => summary.seen.text);
    await vi.advanceTimersByTimeAsync(100);
    expect(await flushed).toBe('tail');
  });
});

import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';

/**
 * PTY data travels over the raw-byte invoke response path instead of Tauri
 * events: event payloads are injected as JSON literals inside
 * evaluateJavaScript source strings, which forces WebKit to parse megabytes of
 * script per second under output floods. The backend emits a tiny
 * `pty_data_ready { pane_id }` signal and this module pulls the bytes.
 *
 * A take empties the backend buffer, so each pane has exactly one pull loop
 * here and every consumer of the pane gets the same bytes from it.
 */
export interface PtyConsumer {
  onBytes: (bytes: Uint8Array) => void | Promise<void>;
  /**
   * Pause between takes. The default of ~30 takes/s keeps the raw-byte IPC
   * roundtrips from pegging the content process; the fastest consumer wins.
   */
  paceMs?: number;
}

interface AttachedConsumer extends PtyConsumer {
  detached: Promise<void>;
}

interface PaneFeed {
  consumers: Set<AttachedConsumer>;
  loop: Promise<void> | null;
  signalled: boolean;
}

const DEFAULT_PACE_MS = 33;
const KICK_INTERVAL_MS = 2000;

const feeds = new Map<string, PaneFeed>();
let signalListener: Promise<unknown> | null = null;
let kickTimer: ReturnType<typeof setInterval> | null = null;

async function takePtyOutput(paneId: string): Promise<Uint8Array> {
  const data = await invoke<ArrayBuffer>('pty_take_output', { paneId });
  return new Uint8Array(data);
}

async function runLoop(paneId: string, feed: PaneFeed): Promise<void> {
  while (feed.consumers.size > 0) {
    feed.signalled = false;
    const bytes = await takePtyOutput(paneId);
    if (bytes.length === 0) {
      // A signal that lands while an empty take is in flight announces bytes
      // that take missed; without another pull they wait for the next kick.
      if (feed.signalled) continue;
      return;
    }
    const consumers = [...feed.consumers];
    await Promise.all(
      consumers.map((consumer) => Promise.race([deliver(consumer, bytes), consumer.detached])),
    );
    const pace = Math.min(...consumers.map((consumer) => consumer.paceMs ?? DEFAULT_PACE_MS));
    await new Promise((resolve) => setTimeout(resolve, pace));
  }
}

async function deliver(consumer: PtyConsumer, bytes: Uint8Array): Promise<void> {
  try {
    await consumer.onBytes(bytes);
  } catch (error) {
    console.error('PTY consumer failed', error);
  }
}

function pull(paneId: string): Promise<void> {
  const feed = feeds.get(paneId);
  if (!feed) return Promise.resolve();
  feed.signalled = true;
  feed.loop ??= runLoop(paneId, feed)
    .catch(() => {
      // PTY gone — pty_exit handles cleanup.
    })
    .finally(() => {
      feed.loop = null;
    });
  return feed.loop;
}

function pullAll(): void {
  for (const paneId of feeds.keys()) void pull(paneId);
}

function startSignals(): void {
  signalListener ??= getCurrentWebviewWindow()
    .listen<{ pane_id: string }>('pty_data_ready', (event) => {
      void pull(event.payload.pane_id);
    })
    .then(pullAll);
  // The signal only fires on the buffer's empty→non-empty transition, so a lost
  // one would stall a pane forever. An empty take is one cheap roundtrip.
  kickTimer ??= setInterval(pullAll, KICK_INTERVAL_MS);
}

/** Delivers a pane's output to `consumer` until the returned function is called. */
export function attachPtyConsumer(paneId: string, consumer: PtyConsumer): () => void {
  let markDetached = () => {};
  const attached: AttachedConsumer = {
    ...consumer,
    detached: new Promise((resolve) => {
      markDetached = resolve;
    }),
  };

  const feed = feeds.get(paneId) ?? { consumers: new Set(), loop: null, signalled: false };
  feeds.set(paneId, feed);
  feed.consumers.add(attached);
  startSignals();
  void pull(paneId);

  return () => {
    feed.consumers.delete(attached);
    markDetached();
    if (feed.consumers.size === 0 && feeds.get(paneId) === feed) feeds.delete(paneId);
    if (feeds.size === 0 && kickTimer !== null) {
      clearInterval(kickTimer);
      kickTimer = null;
    }
  };
}

/** Resolves once everything the backend has buffered for the pane is delivered. */
export function flushPtyOutput(paneId: string): Promise<void> {
  return pull(paneId);
}

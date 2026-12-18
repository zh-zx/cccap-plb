// Sequential scan queue for all barcode / USB-wedge entry points (v1.30.9 batch ② S1).
// Every non-empty scan is either processed, debounced as a rapid same-code repeat,
// or explicitly queued — never silently dropped while another lookup is in flight.

export type ScanQueueState = { pending: number; active: string | null };
export type ScanQueueEnqueueResult = 'queued' | 'debounced' | 'empty';
export type ScanQueue<T> = {
  enqueue(raw: string): ScanQueueEnqueueResult;
  pause(): void;
  resume(): void;
  isPaused(): boolean;
  state(): ScanQueueState;
  subscribe(fn: (state: ScanQueueState) => void): () => void;
  whenIdle(): Promise<void>;
  size(): number;
};
export type ScanQueueOptions<T> = {
  handle: (code: string) => Promise<T> | T;
  onError?: (code: string, err: unknown) => void;
  dedupeMs?: number;
  now?: () => number;
};

export function createScanQueue<T>(opts: ScanQueueOptions<T>): ScanQueue<T> {
  const dedupeMs = opts.dedupeMs ?? 2500;
  const now = opts.now ?? (() => Date.now());
  const queue: string[] = [];
  const lastAccepted = new Map<string, number>();
  const listeners = new Set<(s: ScanQueueState) => void>();
  const waiters: Array<() => void> = [];
  let active: string | null = null;
  let paused = false;
  let pumping = false;

  const snapshot = (): ScanQueueState => ({ pending: queue.length, active });
  const emit = () => {
    const s = snapshot();
    listeners.forEach((fn) => {
      try { fn(s); } catch { /* listener errors must not break the queue */ }
    });
  };
  const flushWaiters = () => {
    if (active !== null || queue.length > 0) return;
    while (waiters.length) waiters.shift()!();
  };

  const kick = () => {
    if (pumping) return;
    pumping = true;
    void (async () => {
      try {
        while (!paused && queue.length > 0) {
          const code = queue.shift()!;
          active = code;
          emit();
          try {
            await opts.handle(code);
          } catch (err) {
            try { opts.onError?.(code, err); } catch { /* ignore onError failure */ }
          } finally {
            active = null;
            emit();
          }
        }
      } finally {
        pumping = false;
        flushWaiters();
      }
    })();
  };

  return {
    enqueue(raw: string): ScanQueueEnqueueResult {
      const code = String(raw ?? '').trim();
      if (!code) return 'empty';
      const t = now();
      const norm = code.toLowerCase();
      const last = lastAccepted.get(norm);
      if (dedupeMs > 0 && last != null && t - last >= 0 && t - last < dedupeMs) {
        return 'debounced';
      }
      lastAccepted.set(norm, t);
      queue.push(code);
      emit();
      kick();
      return 'queued';
    },
    pause() {
      if (paused) return;
      paused = true;
      emit();
    },
    resume() {
      if (!paused) return;
      paused = false;
      emit();
      kick();
    },
    isPaused() { return paused; },
    state() { return snapshot(); },
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    whenIdle() {
      if (active === null && queue.length === 0 && !pumping) return Promise.resolve();
      return new Promise<void>((resolve) => { waiters.push(resolve); });
    },
    size() { return queue.length; },
  };
}

import type { TimedSample, WorkerTimer } from '../../../src/probe/index';

declare const __ROUGHLYHERE_WORKER_SOURCE__: string | undefined;

export type FallbackTimerFn = (url: string, parentSignal: AbortSignal, timeoutMs?: number) => Promise<TimedSample>;

/**
 * Spawns the off-main-thread probe worker from an inline Blob URL injected at build time.
 * Falls back silently to main-thread `fallbackTimeOnce` if unavailable or blocked by CSP
 * either synchronously on construction or asynchronously via `error` / `messageerror`.
 */
export function createBlobWorkerTimer(
  defaultTimeoutMs: number,
  fallbackTimeOnce?: FallbackTimerFn,
  redirect?: RequestRedirect,
): WorkerTimer | null {
  if (
    typeof Worker === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof __ROUGHLYHERE_WORKER_SOURCE__ !== 'string' ||
    __ROUGHLYHERE_WORKER_SOURCE__.length === 0
  ) {
    return null;
  }
  let blobUrl: string | null = null;
  let worker: Worker;
  try {
    const blob = new Blob([__ROUGHLYHERE_WORKER_SOURCE__], { type: 'text/javascript' });
    blobUrl = URL.createObjectURL(blob);
    worker = new Worker(blobUrl);
  } catch {
    if (blobUrl) {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
    }
    return null;
  }

  let revoked = false;
  const revokeOnce = () => {
    if (revoked || !blobUrl) return;
    revoked = true;
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      // ignore
    }
  };

  let nextId = 1;
  let dead = false;
  let terminated = false;
  const pending = new Map<
    number,
    {
      url: string;
      timeoutMs: number;
      parentSignal: AbortSignal;
      resolve(s: TimedSample): void;
      reject(err: unknown): void;
      cleanup(): void;
    }
  >();

  const killWorker = () => {
    dead = true;
    revokeOnce();
    try {
      worker.terminate();
    } catch {
      // ignore
    }
  };

  const fallbackAll = (err: Error) => {
    if (dead) return;
    killWorker();
    const stranded = [...pending.values()];
    pending.clear();
    for (const p of stranded) {
      p.cleanup();
      if (p.parentSignal.aborted) {
        p.reject(p.parentSignal.reason ?? new Error('Probe aborted'));
        continue;
      }
      if (fallbackTimeOnce) {
        fallbackTimeOnce(p.url, p.parentSignal, p.timeoutMs).then(p.resolve, p.reject);
      } else {
        p.reject(err);
      }
    }
  };

  worker.addEventListener('message', (ev: MessageEvent<{ id?: unknown; rttMs?: unknown; tao?: unknown; error?: unknown; reason?: unknown }>) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || typeof msg.id !== 'number') return;
    revokeOnce();
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    entry.cleanup();
    if (msg.error) entry.reject(new Error(typeof msg.reason === 'string' && msg.reason ? msg.reason : 'Probe failed'));
    else entry.resolve({ rttMs: typeof msg.rttMs === 'number' ? msg.rttMs : NaN, tao: Boolean(msg.tao) });
  });
  worker.addEventListener('error', (ev) => {
    try {
      ev.preventDefault?.();
    } catch {
      // ignore
    }
    fallbackAll(new Error('Probe worker error'));
  });
  worker.addEventListener('messageerror', () => fallbackAll(new Error('Probe worker message error')));

  return {
    timeOnce(url, parentSignal, timeoutMs = defaultTimeoutMs) {
      if (parentSignal.aborted) return Promise.reject(parentSignal.reason ?? new Error('Probe aborted'));
      if (terminated) return Promise.reject(new Error('Probe worker terminated'));
      if (dead) {
        return fallbackTimeOnce
          ? fallbackTimeOnce(url, parentSignal, timeoutMs)
          : Promise.reject(new Error('Probe worker terminated'));
      }
      const id = nextId++;
      return new Promise<TimedSample>((resolve, reject) => {
        const onAbort = () => {
          const entry = pending.get(id);
          if (!entry) return;
          pending.delete(id);
          entry.cleanup();
          if (!dead) {
            try {
              worker.postMessage({ type: 'abort', id });
            } catch {
              // ignore
            }
          }
          reject(parentSignal.reason ?? new Error('Probe aborted'));
        };
        parentSignal.addEventListener('abort', onAbort, { once: true });
        const cleanup = () => parentSignal.removeEventListener('abort', onAbort);
        pending.set(id, { url, timeoutMs, parentSignal, resolve, reject, cleanup });
        try {
          worker.postMessage({ type: 'probe', id, url, timeoutMs, redirect });
        } catch (err) {
          pending.delete(id);
          cleanup();
          if (fallbackTimeOnce && !terminated) {
            fallbackTimeOnce(url, parentSignal, timeoutMs).then(resolve, reject);
          } else {
            reject(err);
          }
        }
      });
    },
    terminate() {
      if (terminated) return;
      terminated = true;
      if (!dead) {
        try {
          worker.postMessage({ type: 'abortAll' });
        } catch {
          // ignore
        }
        killWorker();
      }
      const stranded = [...pending.values()];
      pending.clear();
      for (const p of stranded) {
        p.cleanup();
        p.reject(new Error('Probe worker terminated'));
      }
    },
  };
}

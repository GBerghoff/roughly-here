// Off-main-thread HTTP HEAD latency timer so WebGL/UI frames never add jitter to wall-clock RTTs.
interface ProbeRequest {
  type: 'probe';
  id: number;
  url: string;
  timeoutMs: number;
  redirect?: RequestRedirect;
}

interface AbortRequest {
  type: 'abort';
  id: number;
}

interface AbortAllRequest {
  type: 'abortAll';
}

type WorkerMessage = ProbeRequest | AbortRequest | AbortAllRequest;

const MAX_TIMING_CACHE = 512;
const MAX_TIMER_MS = 2_147_483_647;
const controllers = new Map<number, AbortController>();
const timingCache = new Map<string, PerformanceResourceTiming>();

try {
  performance.setResourceTimingBufferSize?.(2048);
} catch {
  // ignore in restricted worker environments
}

function cacheEntry(entry: PerformanceResourceTiming): void {
  if (!entry.name) return;
  if (timingCache.size >= MAX_TIMING_CACHE) {
    const oldest = timingCache.keys().next().value;
    if (oldest !== undefined) timingCache.delete(oldest);
  }
  timingCache.set(entry.name, entry);
}

let hasObserver = false;
if (typeof PerformanceObserver !== 'undefined') {
  try {
    const obs = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        cacheEntry(e as PerformanceResourceTiming);
      }
    });
    obs.observe({ type: 'resource', buffered: false });
    hasObserver = true;
  } catch {
    hasObserver = false;
  }
}

function lookupTiming(full: string): PerformanceResourceTiming | undefined {
  const cached = timingCache.get(full);
  if (cached) {
    timingCache.delete(full);
    return cached;
  }
  try {
    const list = performance.getEntriesByName?.(full, 'resource');
    return list && list.length > 0 ? (list[list.length - 1] as PerformanceResourceTiming) : undefined;
  } catch {
    return undefined;
  }
}

function bust(url: string): string {
  const token = Math.random().toString(36).slice(2);
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    parsed.searchParams.append('r', token);
    return parsed.href;
  } catch {
    const hashIdx = url.indexOf('#');
    const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
    return base + (base.includes('?') ? '&' : '?') + 'r=' + token;
  }
}

function clampTimeout(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 6000;
  return Math.max(1, Math.min(MAX_TIMER_MS, Math.round(ms)));
}

self.addEventListener('message', async (ev: MessageEvent<WorkerMessage>) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'abort') {
    if (typeof msg.id === 'number') {
      controllers.get(msg.id)?.abort();
      controllers.delete(msg.id);
    }
    return;
  }
  if (msg.type === 'abortAll') {
    for (const ctl of controllers.values()) ctl.abort();
    controllers.clear();
    return;
  }
  if (msg.type !== 'probe' || typeof msg.id !== 'number' || typeof msg.url !== 'string') {
    return;
  }

  const { id, url, timeoutMs, redirect } = msg;
  const full = bust(url);
  controllers.get(id)?.abort();
  const ctl = new AbortController();
  controllers.set(id, ctl);
  const timer = setTimeout(() => ctl.abort(), clampTimeout(timeoutMs));
  try {
    const t0 = performance.now();
    const init: RequestInit = {
      method: 'HEAD',
      mode: 'no-cors',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: ctl.signal,
    };
    if (redirect !== undefined) init.redirect = redirect;
    const res = await fetch(full, init);
    const wall = performance.now() - t0;
    if (res && res.type !== 'opaque' && res.status !== 0 && !res.ok) {
      void res.body?.cancel?.().catch(() => {});
      self.postMessage({ id, error: true, reason: `HTTP ${res.status}` });
      return;
    }
    let rttMs = wall > 0 ? wall : NaN;
    let tao = false;
    let entry = lookupTiming(full);
    if (!entry && hasObserver) {
      // Allow ResourceTiming DidFinishLoading IPC task to flush without stalling normal probes.
      await new Promise((r) => setTimeout(r, 0));
      entry = lookupTiming(full);
    }
    if (entry && entry.requestStart > 0 && entry.responseStart > entry.requestStart) {
      rttMs = entry.responseStart - entry.requestStart;
      tao = true;
    } else if (!Number.isFinite(rttMs) && entry && entry.responseEnd > entry.fetchStart && entry.fetchStart > 0) {
      const dur = entry.responseEnd - entry.fetchStart;
      if (dur > 0) rttMs = dur;
    }
    self.postMessage({ id, rttMs, tao });
  } catch (err) {
    const reason = ctl.signal.aborted
      ? `Probe timed out after ${clampTimeout(timeoutMs)}ms`
      : err instanceof Error && err.message
        ? err.message
        : 'Probe failed';
    self.postMessage({ id, error: true, reason });
  } finally {
    clearTimeout(timer);
    if (controllers.get(id) === ctl) controllers.delete(id);
  }
});

// Live measurement: times real HTTP requests from this browser to each anchor.
import type { Anchor, Estimate, PingResult, SimulationRun } from '../coreTypes';
import { estimate, toPingResult } from '../estimator';
import { haversineKm } from '../geoMath';
import {
  NEAR_ROUNDS,
  nearPlannedCount,
  pickNear,
  pickRegional,
  pickSpread,
  plannedCount,
  SAME_PLACE_KM,
  SCOUTS,
  SEED_MIN_FOR_NEAR_ONLY,
} from './plan';

const SAMPLES = 4;
/** Baseline adaptive windows above running minRtt so mobile/Starlink/VPN users still sample nearby hosts. */
const NEAR_MS = 80;
const NEAR_EXTRA_SAMPLES = 3;
const FAR_MS = 180;
const CONCURRENCY = 6;
/** Second round: the nearest servers set the answer, so they are timed again, one at a time. */
const REFINE_SERVERS = 8;
const REFINE_SAMPLES = 4;
const REFINE_CONCURRENCY = 1;
const TIMEOUT_MS = 6000;
const ESTIMATE_GAP_MS = 120;
const BURST_MIN_SAMPLES = 4;
const BURST_MAX_SAMPLES = 8;

const MAX_TIMER_MS = 2_147_483_647;
const MAX_RAW_WALL_SAMPLES = 256;

/** Signals a caller contract error from `measure()` that must abort the run instead of triggering `onFail`. */
export class FatalProbeError extends Error {
  readonly fatal = true;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = cause instanceof Error ? cause.name : 'FatalProbeError';
    this.cause = cause;
  }
}

function isFatalError(err: unknown): err is FatalProbeError {
  return err instanceof FatalProbeError || (typeof err === 'object' && err !== null && (err as { fatal?: unknown }).fatal === true);
}

function perfNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function clampTimeout(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return TIMEOUT_MS;
  return Math.max(1, Math.min(MAX_TIMER_MS, Math.round(ms)));
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Probe aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Probe aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export interface LiveOptions {
  anchors: Anchor[];
  /** Optional prior run results to accumulate onto (keeps fastest RTT per anchor). */
  seed?: PingResult[];
  /** Ask every server, not only the planned ones. For checking accuracy (?all), not for visitors. */
  askAll?: boolean;
  /** Per-request timeout in milliseconds (default 6000). */
  timeoutMs?: number;
  /** Maximum concurrent anchor probes during discovery rounds (default 6). */
  concurrency?: number;
  /** Optional AbortSignal to cancel the run externally. */
  signal?: AbortSignal;
  /** Optional fetch redirect mode (default `'follow'`). */
  redirect?: RequestRedirect;
  /**
   * Anchor scheduling strategy:
   * - 'auto' (default): always probe kind==='own' plus staged public anchors.
   * - 'staged': stage the entire pool (probe all immediately when <= 24 anchors).
   * - 'all': probe every anchor.
   */
  strategy?: 'auto' | 'staged' | 'all';
  /** Custom estimator function (defaults to module-level estimate()). */
  estimator?: (results: PingResult[]) => Estimate;
  /** Custom fetch implementation (disables default Web Worker timer). */
  fetch?: typeof globalThis.fetch;
  /** Custom RTT measurement hook (bypasses HTTP fetch and Web Worker; allows anchors without url). */
  measure?: (anchor: Anchor, signal: AbortSignal) => Promise<TimedSample>;
  /** Custom worker timer factory (defaults to module Worker('./worker.ts')). */
  createWorkerTimer?: () => WorkerTimer | null;
  /** When true, skips calling performance.clearResourceTimings(). */
  preserveResourceTimings?: boolean;
  /** When true, suppresses console.info and console.error output. */
  quiet?: boolean;
  /** Called if a fatal contract error (e.g. FatalProbeError) aborts the run. */
  onFatal?(err: unknown): void;
  onPing(result: PingResult, all: PingResult[], interim: Estimate, runDone?: number, runTotal?: number): void;
  /** An anchor did not answer (offline, blocked by an extension, timed out, or non-2xx HTTP status). */
  onFail(anchor: Anchor, error?: Error, runDone?: number, runTotal?: number): void;
  /** Every server has answered once; the nearest ones are about to be timed again. */
  onRefine?(): void;
  /** Emitted when the probe moves into a new measurement phase. */
  onStage?(stage: 'scouts' | 'nearby' | 'refine'): void;
  /** Emitted when quantized wall-clock timing (e.g. Firefox RFP) is detected. */
  onCoarseTimer?(quantumMs: number): void;
  /** A server came out quicker on a re-ping or second round. `all` holds its new figures. */
  onUpdate?(result: PingResult, all: PingResult[], interim: Estimate, runDone?: number, runTotal?: number): void;
  /** A seeded server answered no faster than before; reports progress for the current run. */
  onProgress?(runDone: number, runTotal?: number): void;
  onDone(all: PingResult[], estimate: Estimate | null): void;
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

function withTimeout(parent: AbortSignal, ms: number): { signal: AbortSignal; done(): void } {
  const ctl = new AbortController();
  if (parent.aborted) {
    ctl.abort(parent.reason);
    return { signal: ctl.signal, done() {} };
  }
  const onAbort = () => ctl.abort(parent.reason);
  parent.addEventListener('abort', onAbort, { once: true });
  const msClamped = clampTimeout(ms);
  const timer = setTimeout(() => {
    const err = new Error(`Probe timed out after ${msClamped}ms`);
    err.name = 'TimeoutError';
    ctl.abort(err);
  }, msClamped);
  return {
    signal: ctl.signal,
    done() {
      clearTimeout(timer);
      parent.removeEventListener('abort', onAbort);
    },
  };
}

export interface TimedSample {
  rttMs: number;
  tao: boolean;
}

export interface WorkerTimer {
  timeOnce(url: string, parentSignal: AbortSignal, timeoutMs?: number): Promise<TimedSample>;
  terminate(): void;
}

function createWorkerTimer(): WorkerTimer | null {
  if (typeof Worker === 'undefined') return null;
  try {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    let nextId = 1;
    let dead = false;
    const pending = new Map<
      number,
      {
        url: string;
        timeoutMs: number;
        parentSignal: AbortSignal;
        resolve(s: TimedSample): void;
        reject(err: Error): void;
        cleanup(): void;
      }
    >();
    const killWorker = () => {
      if (dead) return;
      dead = true;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
    };
    const fallbackAll = () => {
      if (dead) return;
      killWorker();
      const stranded = [...pending.values()];
      pending.clear();
      for (const p of stranded) {
        p.cleanup();
        if (p.parentSignal.aborted) {
          p.reject(new Error('Probe aborted'));
          continue;
        }
        // Transparently retry stranded probes on the main thread if module Worker fails asynchronously.
        timeOnce(p.url, p.parentSignal, p.timeoutMs).then(p.resolve, p.reject);
      }
    };
    worker.addEventListener('message', (ev: MessageEvent<{ id: number; rttMs?: number; tao?: boolean; error?: boolean; reason?: string }>) => {
      const msg = ev.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      entry.cleanup();
      if (msg.error) entry.reject(new Error(typeof msg.reason === 'string' && msg.reason ? msg.reason : 'Probe failed'));
      else entry.resolve({ rttMs: msg.rttMs ?? NaN, tao: Boolean(msg.tao) });
    });
    worker.addEventListener('error', fallbackAll);
    worker.addEventListener('messageerror', fallbackAll);
    return {
      timeOnce(url, parentSignal, timeoutMs = TIMEOUT_MS) {
        if (parentSignal.aborted) return Promise.reject(new Error('Probe aborted'));
        if (dead) return timeOnce(url, parentSignal, timeoutMs);
        const id = nextId++;
        return new Promise<TimedSample>((resolve, reject) => {
          const onAbort = () => {
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            entry.cleanup();
            if (!dead) worker.postMessage({ type: 'abort', id });
            reject(new Error('Probe aborted'));
          };
          parentSignal.addEventListener('abort', onAbort, { once: true });
          const cleanup = () => parentSignal.removeEventListener('abort', onAbort);
          pending.set(id, { url, timeoutMs, parentSignal, resolve, reject, cleanup });
          worker.postMessage({ type: 'probe', id, url, timeoutMs });
        });
      },
      terminate() {
        if (dead) return;
        try {
          worker.postMessage({ type: 'abortAll' });
        } catch {
          // ignore
        }
        killWorker();
        for (const p of pending.values()) {
          p.cleanup();
          p.reject(new Error('Probe worker terminated'));
        }
        pending.clear();
      },
    };
  } catch {
    return null;
  }
}

/** One timed request. Returns round-trip ms and whether exact Timing-Allow-Origin timing was used. */
export async function timeOnce(
  url: string,
  parentSignal: AbortSignal,
  timeoutMs = TIMEOUT_MS,
  fetchFn?: typeof globalThis.fetch,
  redirect?: RequestRedirect,
): Promise<TimedSample> {
  const full = bust(url);
  const { signal, done } = withTimeout(parentSignal, timeoutMs);
  try {
    const t0 = perfNow();
    const init: RequestInit = {
      method: 'HEAD',
      mode: 'no-cors',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal,
    };
    if (redirect !== undefined) init.redirect = redirect;
    // no-cors: we never read the reply, we only need to know when it arrived.
    // HEAD, not GET: avoids ORB/CORB body teardowns that force reconnects on cross-origin responses.
    const reqPromise = fetchFn ? fetchFn(full, init) : globalThis.fetch(full, init);
    let res: Response;
    try {
      res = await raceAbort(reqPromise, signal);
    } catch (err) {
      if (err instanceof Error && err.message === 'fetch failed') {
        const cause = (err as Error & { cause?: unknown }).cause;
        const causeMsg =
          cause instanceof Error
            ? cause.message
            : typeof cause === 'string'
              ? cause
              : '';
        if (causeMsg) {
          const enriched = new Error(`fetch failed: ${causeMsg}`, { cause });
          enriched.name = err.name;
          throw enriched;
        }
      }
      throw err;
    }
    const wall = perfNow() - t0;
    if (res && res.type !== 'opaque' && res.status !== 0 && !res.ok) {
      void res.body?.cancel?.().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    let entry: PerformanceResourceTiming | undefined;
    try {
      if (typeof performance !== 'undefined' && typeof performance.getEntriesByName === 'function') {
        const list = performance.getEntriesByName(full, 'resource');
        entry = list.length > 0 ? (list[list.length - 1] as PerformanceResourceTiming) : undefined;
      }
    } catch {
      entry = undefined;
    }
    if (entry && entry.requestStart > 0 && entry.responseStart > entry.requestStart) {
      return { rttMs: entry.responseStart - entry.requestStart, tao: true };
    }
    // Coarse browser timers (e.g. Firefox RFP 100 ms quantization) can round fast RTTs to 0;
    // treat non-positive deltas as invalid so they cannot collapse hard speed-of-light bounds.
    return { rttMs: wall > 0 ? wall : NaN, tao: false };
  } finally {
    done();
  }
}

/** Back-to-back burst averaging reduces coarse-timer quantization error when single deltas read 0 ms. */
async function burstAverage(
  anchor: Anchor,
  parentSignal: AbortSignal,
  cancelled: () => boolean,
  timer: (anchor: Anchor, signal: AbortSignal, timeoutMs?: number) => Promise<TimedSample>,
  timeoutMs: number,
): Promise<{ avgMs: number; dt: number }> {
  const t0 = perfNow();
  let ok = 0;
  for (let i = 0; i < BURST_MAX_SAMPLES && !cancelled(); i++) {
    try {
      await timer(anchor, parentSignal, timeoutMs);
      ok++;
    } catch (err) {
      if (isFatalError(err)) throw err;
      break;
    }
    if (ok >= BURST_MIN_SAMPLES && perfNow() - t0 > 0) break;
  }
  const dt = perfNow() - t0;
  return { avgMs: ok > 0 && dt > 0 ? dt / ok : NaN, dt: dt > 0 ? dt : 0 };
}

function isMultipleOf(v: number, step: number): boolean {
  const rem = Math.abs(v - Math.round(v / step) * step);
  return rem <= 0.05;
}

function inferQuantum(deltas: number[], burstDt: number, sawZero: boolean): number {
  if (sawZero) {
    let ref = burstDt;
    for (const d of deltas) {
      if (d > 0 && (ref <= 0 || d < ref)) ref = d;
    }
    if (ref <= 0) return typeof performance !== 'undefined' ? 20 : 0;
    if (ref < 5) return 0;
    if (ref >= 80) return 100;
    if (ref >= 15) return 20;
    return 10;
  }
  if (deltas.length < 6) return 0;
  if (deltas.every((d) => isMultipleOf(d, 100))) return 100;
  if (deltas.every((d) => isMultipleOf(d, 20))) return 20;
  if (deltas.every((d) => isMultipleOf(d, 10))) return 10;
  return 0;
}

interface ProbeOutcome extends TimedSample {
  sawZeroWall: boolean;
  rawWallDeltas: number[];
  burstDt: number;
}

async function probe(
  anchor: Anchor,
  parentSignal: AbortSignal,
  cancelled: () => boolean,
  timer: (anchor: Anchor, signal: AbortSignal, timeoutMs?: number) => Promise<TimedSample>,
  getThresholds: () => { nearMs: number; farMs: number },
  timeoutMs: number,
): Promise<ProbeOutcome> {
  await timer(anchor, parentSignal, timeoutMs); // warm-up: DNS, TCP and TLS setup, not counted
  let best = Infinity;
  let bestTao = false;
  let sawZeroWall = false;
  let burstDt = 0;
  let lastErr: unknown;
  const rawWallDeltas: number[] = [];
  const { nearMs, farMs } = getThresholds();
  for (let i = 0; i < SAMPLES && !cancelled(); i++) {
    let sample: TimedSample;
    try {
      sample = await timer(anchor, parentSignal, timeoutMs);
    } catch (err) {
      if (isFatalError(err)) throw err;
      lastErr = err;
      if (cancelled()) break;
      continue;
    }
    if (Number.isFinite(sample.rttMs) && sample.rttMs > 0) {
      if (!sample.tao) rawWallDeltas.push(sample.rttMs);
      if (sample.rttMs < best) {
        best = sample.rttMs;
        bestTao = sample.tao;
      }
    } else if (!sample.tao) {
      sawZeroWall = true;
    }
    // a server this slow is far away and only rules out the far side of the world: two samples will do
    if (i === 1 && Number.isFinite(best) && best > farMs) break;
  }
  if (sawZeroWall && !bestTao && !cancelled()) {
    const burst = await burstAverage(anchor, parentSignal, cancelled, timer, timeoutMs);
    burstDt = burst.dt;
    if (Number.isFinite(burst.avgMs) && burst.avgMs > 0 && (!Number.isFinite(best) || burst.avgMs < best)) {
      best = burst.avgMs;
      bestTao = false;
    }
  }
  if (best < nearMs) {
    // the fastest of many samples is the one least disturbed by queueing along the way
    for (let i = 0; i < NEAR_EXTRA_SAMPLES && !cancelled(); i++) {
      try {
        const sample = await timer(anchor, parentSignal, timeoutMs);
        if (Number.isFinite(sample.rttMs) && sample.rttMs > 0) {
          if (!sample.tao) rawWallDeltas.push(sample.rttMs);
          if (sample.rttMs < best) {
            best = sample.rttMs;
            bestTao = sample.tao;
          }
        } else if (!sample.tao) {
          sawZeroWall = true;
        }
      } catch (err) {
        if (isFatalError(err)) throw err;
        lastErr = err;
        if (cancelled()) break;
        continue;
      }
    }
  }
  if (!Number.isFinite(best)) throw lastErr ?? new Error('Zero/invalid RTT');
  return { rttMs: best, tao: bestTao, sawZeroWall, rawWallDeltas, burstDt };
}

export function runLive(opts: LiveOptions): SimulationRun {
  const runTimeoutMs = clampTimeout(opts.timeoutMs ?? TIMEOUT_MS);
  const runConcurrency = Math.max(1, Math.floor(opts.concurrency ?? CONCURRENCY));
  const strategy = opts.askAll ? 'all' : (opts.strategy ?? 'auto');
  const estimateFn = opts.estimator ?? estimate;
  const fetchFn = opts.fetch;
  const redirectMode = opts.redirect;
  const customMeasure = opts.measure;
  const quiet = Boolean(opts.quiet);

  let cancelled = false;
  const runCtl = new AbortController();
  const isCancelled = () => cancelled;
  let workerTimer: WorkerTimer | null = null;
  const externalSignal = opts.signal;
  const onExternalAbort = () => {
    cancel();
  };
  const cleanupSignal = () => {
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  };
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    cleanupSignal();
    runCtl.abort(externalSignal?.aborted ? externalSignal.reason : undefined);
    workerTimer?.terminate();
  };

  if (externalSignal?.aborted) {
    cancelled = true;
    runCtl.abort(externalSignal.reason);
    return { cancel() {} };
  }
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  // servers not yet asked; most of them never will be (see plan.ts)
  let remaining = customMeasure ? opts.anchors.slice() : opts.anchors.filter((a) => a.url);
  // Track succeeded anchors separately so blocked/failed endpoints never consume PER_PLACE city quota.
  const succeeded: Anchor[] = [];
  let queue: Anchor[] = [];

  // Deduplicate opts.seed by anchor.id keeping the lowest positive finite RTT.
  const all: PingResult[] = [];
  const byId = new Map<string, number>();
  if (opts.seed) {
    for (const s of opts.seed) {
      const idx = byId.get(s.anchor.id);
      if (idx === undefined) {
        byId.set(s.anchor.id, all.length);
        all.push({ ...s });
      } else if (Number.isFinite(s.rttMs) && s.rttMs > 0 && (!(all[idx].rttMs > 0) || s.rttMs < all[idx].rttMs)) {
        all[idx] = { ...s };
      }
    }
  }

  let minRtt = Infinity;
  for (const r of all) if (Number.isFinite(r.rttMs) && r.rttMs > 0 && r.rttMs < minRtt) minRtt = r.rttMs;
  const getThresholds = () => {
    if (!Number.isFinite(minRtt)) return { nearMs: NEAR_MS, farMs: FAR_MS };
    return { nearMs: Math.max(NEAR_MS, minRtt + 50), farMs: Math.max(FAR_MS, minRtt + 150) };
  };

  let last: Estimate | null = null;
  try {
    last = all.length > 0 ? estimateFn(all) : null;
  } catch (err) {
    cleanupSignal();
    throw err;
  }
  const nearOnly = Boolean(opts.seed && all.length >= SEED_MIN_FOR_NEAR_ONLY && last && strategy !== 'all');
  const ownCount = remaining.filter((a) => a.kind === 'own').length;
  const pubCount = remaining.length - ownCount;
  let runTotal =
    strategy === 'all'
      ? remaining.length
      : strategy === 'staged'
        ? remaining.length <= 24
          ? remaining.length
          : nearOnly
            ? nearPlannedCount(remaining.length, 0)
            : plannedCount(remaining.length, 0)
        : nearOnly
          ? nearPlannedCount(pubCount, ownCount)
          : plannedCount(pubCount, ownCount);
  let runDone = 0;
  let lastEstAt = 0;
  let estDirty = false;
  let doneCalled = false;
  const rawWallSamples: number[] = [];
  let detectedCoarseMs = 0;
  const coarseNoiseFloor = () => (detectedCoarseMs > 0 ? Math.max(12, detectedCoarseMs * 0.25) : undefined);

  const noteWallTiming = (deltas: number[], burstDt: number, sawZero: boolean) => {
    for (const d of deltas) {
      if (rawWallSamples.length >= MAX_RAW_WALL_SAMPLES) break;
      rawWallSamples.push(d);
    }
    const quantum = inferQuantum(rawWallSamples, burstDt, sawZero);
    if (quantum > detectedCoarseMs) {
      detectedCoarseMs = quantum;
      const floor = coarseNoiseFloor();
      for (let i = 0; i < all.length; i++) {
        if (all[i].tao === false) {
          const keepFloor = Math.max(all[i].coarseMs ?? 0, floor ?? 0) || undefined;
          all[i] = toPingResult(all[i].anchor, all[i].rttMs, false, keepFloor);
        }
      }
      estDirty = true;
      opts.onCoarseTimer?.(quantum);
    }
  };

  workerTimer = customMeasure
    ? null
    : opts.createWorkerTimer
      ? opts.createWorkerTimer()
      : opts.fetch
        ? null
        : createWorkerTimer();
  if (!workerTimer && !customMeasure && typeof performance !== 'undefined') {
    const needed = Math.max(500, remaining.length * (SAMPLES + NEAR_EXTRA_SAMPLES + 1) * 2 + REFINE_SERVERS * REFINE_SAMPLES * 2);
    try {
      if (!opts.preserveResourceTimings) {
        performance.clearResourceTimings?.();
      }
      performance.setResourceTimingBufferSize?.(needed);
    } catch {
      // ignore in restricted environments
    }
  }
  const sampleTimer = customMeasure
    ? async (anchor: Anchor, signal: AbortSignal, timeoutMs = runTimeoutMs): Promise<TimedSample> => {
        const { signal: tSig, done } = withTimeout(signal, timeoutMs);
        try {
          return await raceAbort(customMeasure(anchor, tSig), tSig);
        } finally {
          done();
        }
      }
    : workerTimer
      ? (anchor: Anchor, signal: AbortSignal, timeoutMs = runTimeoutMs) => workerTimer!.timeOnce(anchor.url!, signal, timeoutMs)
      : (anchor: Anchor, signal: AbortSignal, timeoutMs = runTimeoutMs) => timeOnce(anchor.url!, signal, timeoutMs, fetchFn, redirectMode);

  const recompute = () => {
    last = estimateFn(all);
    lastEstAt = perfNow();
    estDirty = false;
    return last;
  };

  const worker = async () => {
    while (queue.length && !cancelled) {
      const anchor = queue.shift()!;
      let sample: ProbeOutcome;
      try {
        sample = await probe(anchor, runCtl.signal, isCancelled, sampleTimer, getThresholds, runTimeoutMs);
      } catch (err) {
        if (isFatalError(err)) throw err;
        if (!cancelled) {
          runTotal = Math.max(runDone, runTotal - 1);
          opts.onFail(anchor, err instanceof Error ? err : new Error(String(err)), runDone, runTotal);
        }
        continue;
      }
      if (cancelled || !Number.isFinite(sample.rttMs) || sample.rttMs <= 0) continue;
      if (sample.rawWallDeltas.length > 0 || sample.sawZeroWall) {
        noteWallTiming(sample.rawWallDeltas, sample.burstDt, sample.sawZeroWall);
      }
      runDone++;
      if (sample.rttMs < minRtt) minRtt = sample.rttMs;
      succeeded.push(anchor);
      const result = toPingResult(anchor, sample.rttMs, sample.tao, sample.tao ? undefined : coarseNoiseFloor());
      const existingIdx = byId.get(anchor.id);
      if (existingIdx === undefined) {
        byId.set(anchor.id, all.length);
        all.push(result);
        const now = perfNow();
        if (!last || all.length <= 6 || now - lastEstAt >= ESTIMATE_GAP_MS) {
          recompute();
        } else {
          estDirty = true;
        }
        opts.onPing(result, all.slice(), last!, runDone, runTotal);
      } else if (sample.rttMs < all[existingIdx].rttMs) {
        const keepFloor = sample.tao ? undefined : Math.max(all[existingIdx].coarseMs ?? 0, coarseNoiseFloor() ?? 0) || undefined;
        const updated = toPingResult(anchor, sample.rttMs, sample.tao, keepFloor);
        all[existingIdx] = updated;
        const now = perfNow();
        if (!last || all.length <= 6 || now - lastEstAt >= ESTIMATE_GAP_MS) {
          recompute();
        } else {
          estDirty = true;
        }
        opts.onUpdate?.(updated, all.slice(), last!, runDone, runTotal);
      } else {
        opts.onProgress?.(runDone, runTotal);
      }
    }
  };

  /** Times the nearest servers again. The first round ran several at once, which itself adds delay. */
  const refine = async () => {
    if (succeeded.length === 0 || cancelled) return;
    // Only refine anchors that succeeded in this run, using the current caller anchor (never stale seed URLs).
    const succeededById = new Map<string, Anchor>();
    for (const a of succeeded) succeededById.set(a.id, a);
    const rawPool = last?.calibrated.length ? last.calibrated : all;
    const pool: PingResult[] = [];
    for (const r of rawPool) {
      const current = succeededById.get(r.anchor.id);
      if (!current || (!customMeasure && !current.url)) continue;
      pool.push(r.anchor === current ? r : { ...r, anchor: current });
    }
    const byRtt = [...pool].sort((a, b) => a.rttMs - b.rttMs);
    const nearest: PingResult[] = [];
    const seen = new Set<string>();
    const addCandidate = (r: PingResult, checkPlace: boolean) => {
      if (nearest.length >= REFINE_SERVERS || seen.has(r.anchor.id)) return;
      if (checkPlace && nearest.some((p) => haversineKm(p.anchor, r.anchor) < SAME_PLACE_KM)) return;
      seen.add(r.anchor.id);
      nearest.push(r);
    };
    for (const r of byRtt) {
      if (nearest.length >= Math.min(4, REFINE_SERVERS)) break;
      addCandidate(r, true);
    }
    if (last && nearest.length < REFINE_SERVERS) {
      const byDist = [...pool].sort((a, b) => haversineKm(a.anchor, last!.center) - haversineKm(b.anchor, last!.center));
      for (const r of byDist) addCandidate(r, true);
    }
    for (const r of byRtt) addCandidate(r, false);
    if (nearest.length === 0 || cancelled) return;
    opts.onStage?.('refine');
    opts.onRefine?.();
    const again = async () => {
      while (nearest.length && !cancelled) {
        const was = nearest.shift()!;
        if (!customMeasure && !was.anchor.url) continue;
        let best = was.rttMs;
        let bestTao = was.tao;
        const refineTimeout = Math.min(runTimeoutMs, Math.max(1500, Math.round(was.rttMs * 6)));
        try {
          for (let i = 0; i < REFINE_SAMPLES && !cancelled; i++) {
            const sample = await sampleTimer(was.anchor, runCtl.signal, refineTimeout);
            if (Number.isFinite(sample.rttMs) && sample.rttMs > 0 && sample.rttMs < best) {
              best = sample.rttMs;
              bestTao = sample.tao;
            }
          }
        } catch (err) {
          if (isFatalError(err)) throw err;
          // keep whatever was learnt before it failed
        }
        if (cancelled || !(best < was.rttMs)) continue;
        const keepFloor = bestTao ? undefined : Math.max(was.coarseMs ?? 0, coarseNoiseFloor() ?? 0) || undefined;
        const result = toPingResult(was.anchor, best, bestTao, keepFloor);
        const idx = byId.get(was.anchor.id) ?? all.indexOf(was);
        if (idx >= 0) all[idx] = result;
        recompute();
        opts.onUpdate?.(result, all.slice(), last!);
      }
    };
    await Promise.all(Array.from({ length: REFINE_CONCURRENCY }, again));
  };

  /** Asks one batch of servers, a few at a time (and never one server twice at once). */
  const ask = async (batch: Anchor[]) => {
    const batchSet = new Set(batch);
    remaining = remaining.filter((a) => !batchSet.has(a));
    queue = batch;
    const workers = Math.min(runConcurrency, Math.max(1, batch.length));
    await Promise.all(Array.from({ length: workers }, worker));
    if (!cancelled && estDirty && all.length > 0) recompute();
  };
  const emitStage = (stage: 'scouts' | 'nearby' | 'refine') => {
    if (!cancelled) opts.onStage?.(stage);
  };
  const rounds = async () => {
    if (strategy === 'all') {
      emitStage('scouts');
      if (cancelled) return;
      await ask(remaining.slice());
      return;
    }
    if (strategy === 'staged') {
      if (nearOnly) {
        if (NEAR_ROUNDS.length > 0 && remaining.length > 0) emitStage('nearby');
        if (cancelled) return;
        if (remaining.length <= 24) {
          await ask(remaining.slice());
          return;
        }
        for (const n of NEAR_ROUNDS) {
          if (cancelled || !last || remaining.length === 0) break;
          await ask(pickNear(remaining, succeeded, last.center, n));
        }
        return;
      }
      emitStage('scouts');
      if (cancelled) return;
      if (remaining.length <= 24) {
        await ask(remaining.slice());
        return;
      }
      await ask(pickSpread(remaining, SCOUTS));
      if (!cancelled && last) await ask(pickRegional(remaining, last.center));
      if (NEAR_ROUNDS.length > 0 && !cancelled && last && remaining.length > 0) {
        emitStage('nearby');
      }
      for (const n of NEAR_ROUNDS) {
        if (cancelled || !last || remaining.length === 0) break;
        await ask(pickNear(remaining, succeeded, last.center, n));
      }
      return;
    }
    const own = remaining.filter((a) => a.kind === 'own');
    if (nearOnly) {
      if (own.length > 0 || (NEAR_ROUNDS.length > 0 && remaining.length > 0)) {
        emitStage('nearby');
      }
      if (cancelled) return;
      if (own.length > 0) await ask(own);
      for (const n of NEAR_ROUNDS) {
        if (cancelled || !last || remaining.length === 0) break;
        await ask(pickNear(remaining, succeeded, last.center, n));
      }
      return;
    }
    emitStage('scouts');
    if (cancelled) return;
    await ask([...own, ...pickSpread(remaining.filter((a) => a.kind !== 'own'), SCOUTS)]);
    if (!cancelled && last) await ask(pickRegional(remaining, last.center));
    if (NEAR_ROUNDS.length > 0 && !cancelled && last && remaining.length > 0) {
      emitStage('nearby');
    }
    for (const n of NEAR_ROUNDS) {
      if (cancelled || !last || remaining.length === 0) break;
      await ask(pickNear(remaining, succeeded, last.center, n));
    }
  };

  rounds()
    .then(refine)
    .then(() => {
      if (cancelled || doneCalled) return;
      if (estDirty && all.length > 0) recompute();
      cleanupSignal();
      workerTimer?.terminate();
      doneCalled = true;
      if (!quiet) {
        console.info(
          `[roughly-here] ${all.length} of ${opts.anchors.length} servers asked; fastest:`,
          [...all].sort((a, b) => a.rttMs - b.rttMs).slice(0, 5).map((r) => `${r.anchor.city} ${r.rttMs.toFixed(1)}ms`).join(', '),
        );
      }
      opts.onDone(all.slice(), last);
    })
    .catch((err) => {
      if (cancelled || doneCalled) return;
      cancelled = true;
      cleanupSignal();
      runCtl.abort();
      workerTimer?.terminate();
      if (isFatalError(err) && opts.onFatal) {
        opts.onFatal(err.cause ?? err);
        return;
      }
      doneCalled = true;
      if (!quiet) console.error('[roughly-here] live run failed', err);
      opts.onDone(all.slice(), last);
    })
    .finally(() => {
      cleanupSignal();
      workerTimer?.terminate();
    });
  return { cancel };
}

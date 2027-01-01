import {
  CITIES as CORE_CITIES,
  checkClaimAgainstPings,
  createEstimatorEngine,
  decodePeople as coreDecodePeople,
  logLikelihood as coreLogLikelihood,
  toPingResult as coreToPingResult,
  type EstimatorEngine,
} from '../../../src/estimator/index';
import {
  compassDirection as coreCompassDirection,
  EARTH_RADIUS_KM as CORE_EARTH_RADIUS_KM,
  FIBRE_KM_PER_MS as CORE_FIBRE_KM_PER_MS,
  haversineKm as coreHaversineKm,
  MAX_FIBRE_KM_PER_MS as CORE_MAX_FIBRE_KM_PER_MS,
  MAX_SURFACE_KM as CORE_MAX_SURFACE_KM,
} from '../../../src/geoMath';
import { createNetwork as coreCreateNetwork } from '../../../src/network/index';
import { FatalProbeError, runLive, timeOnce, type TimedSample } from '../../../src/probe/index';
import type { PingResult as CorePingResult, SimulationRun } from '../../../src/coreTypes';
import {
  normalizeAnchor,
  normalizeAnchors,
  normalizeCities,
  normalizePings,
  validateConcurrency,
  validateLatLon,
  validateNetwork,
  validatePeople,
  validateTimeoutMs,
  validateTuning,
} from './validate';
import { createBlobWorkerTimer } from './workerSource';
import type {
  Anchor,
  City,
  ClaimCheck,
  CompassDirection,
  Estimate,
  Estimator,
  EstimatorOptions,
  LatLon,
  LocateOptions,
  LocateResult,
  Network,
  NetworkFile,
  NormalizedAnchor,
  PeopleFile,
  PeopleGrid,
  PingInput,
  PingResult,
  ProbeFailure,
} from './types';

export type {
  Anchor,
  City,
  ClaimCheck,
  ClaimViolation,
  CompassDirection,
  Estimate,
  Estimator,
  EstimatorOptions,
  EstimatorTuning,
  LatLon,
  LocateAnchor,
  LocateBaseOptions,
  LocateOptions,
  LocateResult,
  MeasureFn,
  MeasureResult,
  Network,
  NetworkFile,
  NormalizedAnchor,
  PeopleFile,
  PeopleGrid,
  PingInput,
  PingResult,
  ProbeFailure,
  ProbeStage,
  Route,
  RouteHop,
} from './types';

/** Mean radius of Earth in km (6371). */
export const EARTH_RADIUS_KM: 6371 = CORE_EARTH_RADIUS_KM as 6371;
/** Maximum great-circle distance between any two points on Earth in km. */
export const MAX_SURFACE_KM: number = CORE_MAX_SURFACE_KM;
/** Nominal speed of light in optical fiber in km/ms (200). */
export const FIBRE_KM_PER_MS: 200 = CORE_FIBRE_KM_PER_MS as 200;
/** Conservative physical upper bound on fiber propagation speed in km/ms (205.2). */
export const MAX_FIBRE_KM_PER_MS: 205.2 = CORE_MAX_FIBRE_KM_PER_MS as 205.2;

/** Frozen built-in reference city list used for nearest-city labeling. */
export const CITIES: readonly City[] = /* @__PURE__ */ (() =>
  Object.freeze(CORE_CITIES.map((c) => Object.freeze({ ...c }))))();

/** Computes great-circle distance between two coordinates in km. */
export function haversineKm(a: LatLon, b: LatLon): number {
  return coreHaversineKm(validateLatLon(a, 'a'), validateLatLon(b, 'b'));
}

/** Returns the 8-point compass direction (`"N"`, `"NE"`, ..., `"NW"`) from `from` towards `to`. */
export function compassDirection(from: LatLon, to: LatLon): CompassDirection {
  return coreCompassDirection(validateLatLon(from, 'from'), validateLatLon(to, 'to'));
}

/** Builds a queryable land mask and submarine-cable routing graph from serialized JSON. */
export function createNetwork(file: NetworkFile): Network {
  return coreCreateNetwork(file);
}

/** Decodes a serialized population/night-lights prior raster. */
export function decodePeople(file: PeopleFile): PeopleGrid {
  return coreDecodePeople(file);
}

/** Converts a raw anchor and RTT measurement into a `PingResult` with physical distance bounds. */
export function toPingResult(
  anchor: Anchor,
  rttMs: number,
  options?: { tao?: boolean | undefined; coarseMs?: number | undefined },
): PingResult {
  const normalized = normalizeAnchor(anchor, 'anchor', false);
  if (typeof rttMs !== 'number') {
    throw new TypeError('rttMs must be a number');
  }
  if (!Number.isFinite(rttMs) || rttMs <= 0 || rttMs > 10_000_000) {
    throw new RangeError('rttMs must be a finite number between 0 (exclusive) and 10000000');
  }
  if (options !== undefined) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new TypeError('options must be an object');
    }
    if (options.tao !== undefined && typeof options.tao !== 'boolean') {
      throw new TypeError('options.tao must be a boolean');
    }
    if (options.coarseMs !== undefined) {
      if (typeof options.coarseMs !== 'number') {
        throw new TypeError('options.coarseMs must be a number');
      }
      if (!Number.isFinite(options.coarseMs) || options.coarseMs < 0 || options.coarseMs > 10_000_000) {
        throw new RangeError('options.coarseMs must be a non-negative finite number');
      }
    }
  }
  return coreToPingResult(normalized, rttMs, options?.tao, options?.coarseMs);
}

/**
 * Evaluates raw Gaussian log-likelihood at `point` given a set of pings (`-Infinity` outside any hard disc;
 * returns `0` when `pings` is empty).
 */
export function logLikelihood(point: LatLon, pings: readonly (PingInput | PingResult)[]): number {
  const pt = validateLatLon(point, 'point');
  const normalized = normalizePings(pings);
  return coreLogLikelihood(pt, normalized);
}

/**
 * Checks whether a claimed location satisfies every ping's hard speed-of-light feasibility disc.
 * Runs in O(n) and never prunes outliers; an empty `pings` array vacuously returns `feasible: true`.
 */
export function checkClaim(claim: LatLon, pings: readonly (PingInput | PingResult)[]): ClaimCheck {
  const pt = validateLatLon(claim, 'claim');
  const normalized = normalizePings(pings);
  return checkClaimAgainstPings(pt, normalized);
}

function buildEngine(options?: EstimatorOptions): EstimatorEngine {
  if (options === undefined) return createEstimatorEngine();
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('estimator options must be an object');
  }
  if (options.pruneOutliers !== undefined && typeof options.pruneOutliers !== 'boolean') {
    throw new TypeError('options.pruneOutliers must be a boolean');
  }
  return createEstimatorEngine({
    network: options.network != null ? validateNetwork(options.network) : null,
    people: options.people != null ? validatePeople(options.people) : null,
    cities: options.cities !== undefined ? normalizeCities(options.cities) : undefined,
    tuning: options.tuning !== undefined ? validateTuning(options.tuning) : undefined,
    pruneOutliers: options.pruneOutliers,
  });
}

/**
 * Estimates the client's location from raw or precomputed ping measurements.
 * Stateless: never reads or mutates module-global priors or tuning weights.
 * For repeated calls with `network` / `people` priors, reuse `createEstimator(options)`.
 * Throws `RangeError` if `pings` is empty.
 */
export function estimate(pings: readonly (PingInput | PingResult)[], options?: EstimatorOptions): Estimate {
  const normalized = normalizePings(pings);
  const engine = buildEngine(options);
  if (normalized.length === 0) {
    throw new RangeError('pings must be a non-empty array');
  }
  return engine.estimate(normalized);
}

/** Creates an isolated, reusable estimator bound to optional priors, cities, and tuning weights. */
export function createEstimator(options?: EstimatorOptions): Estimator {
  const engine = buildEngine(options);
  const pruneOutliers = options?.pruneOutliers !== false;
  return {
    estimate(pings: readonly (PingInput | PingResult)[]): Estimate {
      const normalized = normalizePings(pings);
      if (normalized.length === 0) {
        throw new RangeError('pings must be a non-empty array');
      }
      return engine.estimate(normalized);
    },
    checkClaim(claim: LatLon, pings: readonly (PingInput | PingResult)[]): ClaimCheck {
      const pt = validateLatLon(claim, 'claim');
      const normalized = normalizePings(pings);
      if (pruneOutliers && normalized.length >= 6) {
        const est = engine.estimate(normalized);
        const check = checkClaimAgainstPings(pt, est.calibrated);
        return { ...check, pruned: est.pruned };
      }
      return checkClaimAgainstPings(pt, normalized);
    },
    warm(): void {
      engine.warm();
    },
  };
}

function toAbortError(reason: unknown): unknown {
  if (reason !== undefined) return reason;
  if (typeof DOMException === 'function') return new DOMException('The operation was aborted.', 'AbortError');
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function clonePing(p: CorePingResult): PingResult {
  return { ...p, anchor: { ...p.anchor } };
}

/**
 * Probes caller-supplied server anchors and estimates the client's location from round-trip latency alone.
 * No anchors are bundled; callers must pass their own `anchors` array.
 */
export function locate(options: LocateOptions): Promise<LocateResult> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    return Promise.reject(new TypeError('options must be an object'));
  }

  let anchors: ReturnType<typeof normalizeAnchors>;
  let seed: ReturnType<typeof normalizePings> | undefined;
  let engine: EstimatorEngine | undefined;
  let timeoutMs: number;
  let concurrency: number;
  let redirect: 'error' | 'follow';
  const externalSignal = options.signal;
  try {
    if (externalSignal !== undefined && (typeof externalSignal !== 'object' || externalSignal === null || typeof externalSignal.addEventListener !== 'function')) {
      throw new TypeError('options.signal must be an AbortSignal');
    }
    if (options.measure !== undefined && typeof options.measure !== 'function') {
      throw new TypeError('options.measure must be a function');
    }
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
      throw new TypeError('options.fetch must be a function');
    }
    if (options.useWorker !== undefined && typeof options.useWorker !== 'boolean') {
      throw new TypeError('options.useWorker must be a boolean');
    }
    for (const key of ['onPing', 'onUpdate', 'onFail', 'onProgress', 'onStage', 'onCoarseTimer'] as const) {
      if (options[key] !== undefined && typeof options[key] !== 'function') {
        throw new TypeError(`options.${key} must be a function`);
      }
    }
    if (options.strategy !== undefined) {
      if (typeof options.strategy !== 'string') {
        throw new TypeError('options.strategy must be "auto", "staged", or "all"');
      }
      if (options.strategy !== 'auto' && options.strategy !== 'staged' && options.strategy !== 'all') {
        throw new RangeError('options.strategy must be "auto", "staged", or "all"');
      }
    }
    if (options.redirect !== undefined) {
      if (typeof options.redirect !== 'string') {
        throw new TypeError('options.redirect must be "error" or "follow"');
      }
      if (options.redirect !== 'error' && options.redirect !== 'follow') {
        throw new RangeError('options.redirect must be "error" or "follow"');
      }
    }
    anchors = normalizeAnchors(options.anchors, options.measure === undefined);
    seed = options.seed !== undefined ? normalizePings(options.seed, true) : undefined;
    timeoutMs = options.timeoutMs !== undefined ? validateTimeoutMs(options.timeoutMs) : 6000;
    concurrency = options.concurrency !== undefined ? validateConcurrency(options.concurrency) : 6;
    redirect = options.redirect ?? 'follow';
    if (options.estimator !== undefined) engine = buildEngine(options.estimator);
  } catch (err) {
    return Promise.reject(err);
  }

  if (externalSignal?.aborted) {
    return Promise.reject(toAbortError(externalSignal.reason));
  }

  const activeEngine = engine ?? createEstimatorEngine();
  const estimatorFn = (res: CorePingResult[]) => activeEngine.estimate(res);
  const useBlobWorker = options.useWorker !== false && !options.fetch && !options.measure;
  const fallbackFetch = options.fetch;

  const measureFn = options.measure
    ? async (anchor: Anchor, signal: AbortSignal): Promise<TimedSample> => {
        const raw = await options.measure!({ ...(anchor as NormalizedAnchor) }, signal);
        let rttMs: number;
        let tao = false;
        if (typeof raw === 'number') {
          rttMs = raw;
        } else if (typeof raw === 'object' && raw !== null && typeof (raw as { rttMs?: unknown }).rttMs === 'number') {
          const obj = raw as { rttMs: number; tao?: unknown };
          if (obj.tao !== undefined && typeof obj.tao !== 'boolean') {
            throw new FatalProbeError(new TypeError('measure callback tao field must be a boolean'));
          }
          rttMs = obj.rttMs;
          tao = Boolean(obj.tao);
        } else {
          throw new FatalProbeError(new TypeError('measure callback must resolve to a number or { rttMs, tao? }'));
        }
        if (!Number.isFinite(rttMs) || rttMs <= 0 || rttMs > 10_000_000) {
          throw new FatalProbeError(new RangeError('measure callback must resolve to a positive finite RTT in ms'));
        }
        return { rttMs, tao };
      }
    : undefined;

  return new Promise<LocateResult>((resolve, reject) => {
    const failed: NormalizedAnchor[] = [];
    const failures: ProbeFailure[] = [];
    const innerCtl = new AbortController();
    let coarseTimerMs: number | undefined;
    let measuredCount = 0;
    let settled = false;
    let handle: SimulationRun | null = null;

    const cleanup = () => {
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
    };
    const rejectSafely = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      innerCtl.abort(err);
      handle?.cancel();
      reject(err);
    };
    const resolveSafely = (res: LocateResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };
    const onAbort = () => {
      rejectSafely(toAbortError(externalSignal?.reason));
    };
    if (externalSignal) {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }

    const safeCall = <A extends unknown[]>(fn: ((...args: A) => void) | undefined, ...args: A) => {
      if (!fn || settled) return;
      try {
        fn(...args);
      } catch (err) {
        rejectSafely(err);
      }
    };

    try {
      handle = runLive({
        anchors,
        seed,
        timeoutMs,
        concurrency,
        signal: innerCtl.signal,
        redirect,
        strategy: options.strategy ?? 'staged',
        estimator: estimatorFn,
        fetch: options.fetch,
        measure: measureFn,
        createWorkerTimer: useBlobWorker
          ? () => createBlobWorkerTimer(timeoutMs, (url, sig, ms) => timeOnce(url, sig, ms, fallbackFetch, redirect), redirect)
          : () => null,
        preserveResourceTimings: true,
        quiet: true,
        onFatal(err) {
          rejectSafely(err);
        },
        onPing(result, all, interim, runDone, runTotal) {
          if (typeof runDone === 'number') measuredCount = Math.max(measuredCount, runDone);
          safeCall(options.onPing, clonePing(result), all.map(clonePing), interim, runDone, runTotal);
        },
        onUpdate(result, all, interim, runDone, runTotal) {
          if (typeof runDone === 'number') measuredCount = Math.max(measuredCount, runDone);
          safeCall(options.onUpdate, clonePing(result), all.map(clonePing), interim, runDone, runTotal);
        },
        onFail(anchor, error, runDone, runTotal) {
          const copy = { ...(anchor as NormalizedAnchor) };
          const errObj = error instanceof Error ? error : new Error('Probe failed');
          failed.push(copy);
          failures.push({ anchor: { ...copy }, error: errObj });
          safeCall(options.onFail, { ...copy }, errObj, runDone ?? measuredCount, runTotal ?? measuredCount);
        },
        onProgress(runDone, runTotal) {
          measuredCount = Math.max(measuredCount, runDone);
          safeCall(options.onProgress, runDone, runTotal ?? runDone);
        },
        onStage(stage) {
          safeCall(options.onStage, stage);
        },
        onCoarseTimer(quantumMs) {
          coarseTimerMs = quantumMs;
          safeCall(options.onCoarseTimer, quantumMs);
        },
        onDone(all, est) {
          const out: LocateResult = { estimate: est, pings: all.map(clonePing), failed, failures, measuredCount };
          if (coarseTimerMs !== undefined) out.coarseTimerMs = coarseTimerMs;
          resolveSafely(out);
        },
      });
      if (settled) handle.cancel();
    } catch (err) {
      rejectSafely(err);
    }
  });
}

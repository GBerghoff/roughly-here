import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  City as CoreCity,
  Estimate as CoreEstimate,
  LatLon as CoreLatLon,
  PingResult as CorePingResult,
} from '../../../src/coreTypes';
import type {
  Network as CoreNetwork,
  NetworkFile as CoreNetworkFile,
  Route as CoreRoute,
} from '../../../src/network/index';
import {
  ANCHORS as CORE_ANCHORS,
  mulberry32,
  setNetwork as setCoreNetwork,
  setPeople as setCorePeople,
  simulateRtt,
  tuning as coreTuning,
} from '../../../src/estimator/index';
import {
  CITIES,
  checkClaim,
  compassDirection,
  createEstimator,
  createNetwork,
  decodePeople,
  EARTH_RADIUS_KM,
  estimate,
  FIBRE_KM_PER_MS,
  haversineKm,
  locate,
  logLikelihood,
  MAX_FIBRE_KM_PER_MS,
  MAX_SURFACE_KM,
  toPingResult,
  type Anchor,
  type City,
  type CompassDirection,
  type Estimate,
  type LatLon,
  type LocateBaseOptions,
  type Network,
  type NetworkFile,
  type PingInput,
  type PingResult,
  type ProbeFailure,
  type Route,
} from '../src/index';
import { createBlobWorkerTimer } from '../src/workerSource';

// Compile-time type parity checks between public SDK types and core internal contracts.
type AssertAssignable<T, _U extends T> = true;
type _P1 = AssertAssignable<LatLon, CoreLatLon>;
type _P2 = AssertAssignable<CoreLatLon, LatLon>;
type _P3 = AssertAssignable<City, CoreCity>;
type _P4 = AssertAssignable<CoreCity, City>;
type _P5 = AssertAssignable<PingResult, CorePingResult>;
type _P6 = AssertAssignable<CorePingResult, PingResult>;
type _P7 = AssertAssignable<Estimate, CoreEstimate>;
type _P8 = AssertAssignable<CoreEstimate, Estimate>;
type _P9 = AssertAssignable<NetworkFile, CoreNetworkFile>;
type _P10 = AssertAssignable<CoreNetworkFile, NetworkFile>;
type _P11 = AssertAssignable<Route, CoreRoute>;
type _P12 = AssertAssignable<CoreRoute, Route>;
type _P13 = AssertAssignable<Network, CoreNetwork>;
type _P14 = AssertAssignable<CoreNetwork, Network>;
const _parity: [_P1, _P2, _P3, _P4, _P5, _P6, _P7, _P8, _P9, _P10, _P11, _P12, _P13, _P14] = [
  true, true, true, true, true, true, true, true, true, true, true, true, true, true,
];
void _parity;

const defaultCoreTuning = { ...coreTuning };

afterEach(() => {
  vi.restoreAllMocks();
  setCoreNetwork(null);
  setCorePeople(null);
  Object.assign(coreTuning, defaultCoreTuning);
});

function makeSimPings(target: LatLon, seed = 7): PingInput[] {
  const rng = mulberry32(seed);
  return CORE_ANCHORS.map((a) => ({
    anchor: { id: a.id, city: a.city, country: a.country, lat: a.lat, lon: a.lon },
    rttMs: simulateRtt(a, target, rng),
  }));
}

describe('roughlyhere SDK constants & math helpers', () => {
  it('exports expected physical constants, CITIES, haversineKm, and compassDirection', () => {
    expect(EARTH_RADIUS_KM).toBe(6371);
    expect(FIBRE_KM_PER_MS).toBe(200);
    expect(MAX_FIBRE_KM_PER_MS).toBe(205.2);
    expect(MAX_SURFACE_KM).toBeCloseTo(Math.PI * 6371, 6);
    expect(CITIES.length).toBeGreaterThan(100);
    const d = haversineKm({ lat: 40.71, lon: -74.01 }, { lat: 51.51, lon: -0.13 });
    expect(d).toBeGreaterThan(5500);
    expect(d).toBeLessThan(5600);
    const dir: CompassDirection = compassDirection({ lat: 40, lon: -83 }, { lat: 40, lon: -74 });
    expect(dir).toBe('E');
  });
});

describe('estimate() & checkClaim()', () => {
  it('locates from raw PingInput values without mutating caller inputs', () => {
    const dallas = { lat: 32.78, lon: -96.8 };
    const pings = makeSimPings(dallas, 11);
    const snapshot = structuredClone(pings);

    const est = estimate(pings);
    expect(pings).toEqual(snapshot);
    expect(haversineKm(est.center, dallas)).toBeLessThan(350);
    expect(est.overheadMs).toBeDefined();
    expect(est.inflation).toBeDefined();
    expect(est.calibrated.length).toBe(pings.length);
  });

  it('accepts precomputed PingResult values, rejects empty pings, and handles empty checkClaim/logLikelihood', () => {
    expect(() => estimate([])).toThrow(RangeError);
    expect(() => createEstimator().estimate([])).toThrow(RangeError);

    const ny = { lat: 40.71, lon: -74.01 };
    expect(checkClaim(ny, [])).toEqual({
      claim: ny,
      feasible: true,
      ruledOut: false,
      excessKm: 0,
      tightestViolation: null,
      pruned: [],
    });
    expect(Object.is(logLikelihood(ny, []), 0)).toBe(true);

    const berlin = { lat: 52.52, lon: 13.4 };
    const precomputed = makeSimPings(berlin, 5).map((p) => toPingResult(p.anchor, p.rttMs));
    const est = estimate(precomputed);
    expect(est.feasible).toBe(true);
    expect(est.pruned).toEqual([]);
    expect(haversineKm(est.center, berlin)).toBeLessThan(350);

    const contradictory = estimate([
      { anchor: { id: 'dfw', lat: 32.78, lon: -96.8 }, rttMs: 5 },
      { anchor: { id: 'syd', lat: -33.87, lon: 151.21 }, rttMs: 5 },
    ]);
    expect(contradictory.feasible).toBe(false);
    expect(contradictory.feasibleAreaKm2).toBe(0);
    expect(contradictory.overheadMs).toBeUndefined();
    expect(contradictory.inflation).toBeUndefined();
  });

  it('prunes a blatant speed-of-light outlier in estimate() and estimator.checkClaim() when pruneOutliers is enabled', () => {
    const chicago = { lat: 41.88, lon: -87.63 };
    const pings = makeSimPings(chicago, 3);
    // Replace Tokyo anchor RTT with an impossibly fast 2ms anycast/spoofed reply.
    const idx = pings.findIndex((p) => p.anchor.id === 'nrt');
    expect(idx).toBeGreaterThanOrEqual(0);
    pings[idx] = { ...pings[idx], rttMs: 2 };

    const est = estimate(pings);
    expect(est.feasible).toBe(true);
    expect(haversineKm(est.center, chicago)).toBeLessThan(400);
    expect(est.calibrated.some((p) => p.anchor.id === 'nrt')).toBe(false);
    expect(est.pruned.map((p) => p.anchor.id)).toEqual(['nrt']);

    // Top-level checkClaim never prunes outliers.
    const rawCheck = checkClaim(chicago, pings);
    expect(rawCheck.ruledOut).toBe(true);
    expect(rawCheck.pruned).toEqual([]);

    // createEstimator({ pruneOutliers: true }).checkClaim honors outlier pruning and reports pruned pings.
    const pruningEst = createEstimator({ pruneOutliers: true });
    const prunedCheck = pruningEst.checkClaim(chicago, pings);
    expect(prunedCheck.feasible).toBe(true);
    expect(prunedCheck.ruledOut).toBe(false);
    expect(prunedCheck.pruned.map((p) => p.anchor.id)).toEqual(['nrt']);

    // createEstimator({ pruneOutliers: false }).checkClaim does not prune.
    const rawEst = createEstimator({ pruneOutliers: false });
    const unprunedEst = rawEst.estimate(pings);
    expect(unprunedEst.pruned).toEqual([]);
    const unprunedCheck = rawEst.checkClaim(chicago, pings);
    expect(unprunedCheck.ruledOut).toBe(true);
    expect(unprunedCheck.pruned).toEqual([]);
  });

  it('checks feasible vs ruled-out claims accurately', () => {
    const dallas = { lat: 32.78, lon: -96.8 };
    const pings = makeSimPings(dallas, 11);

    const ok = checkClaim(dallas, pings);
    expect(ok.feasible).toBe(true);
    expect(ok.ruledOut).toBe(false);
    expect(ok.excessKm).toBe(0);
    expect(ok.tightestViolation).toBeNull();

    const amsterdam = { lat: 52.37, lon: 4.9 };
    const bad = checkClaim(amsterdam, pings);
    expect(bad.feasible).toBe(false);
    expect(bad.ruledOut).toBe(true);
    expect(bad.excessKm).toBeGreaterThan(1000);
    expect(bad.tightestViolation).not.toBeNull();
    expect(bad.tightestViolation!.excessKm).toBeCloseTo(bad.excessKm, 6);
  });

  it('computes logLikelihood (-Infinity outside hard discs, finite inside)', () => {
    const anchor: Anchor = { id: 'iad', lat: 39.04, lon: -77.49 };
    const pings = [{ anchor, rttMs: 20 }];
    expect(Number.isFinite(logLikelihood(anchor, pings))).toBe(true);
    expect(logLikelihood({ lat: 35.68, lon: 139.69 }, pings)).toBe(-Infinity);
  });
});

describe('createEstimator() stateless isolation', () => {
  it('supports custom cities (including empty []), network, people, and tuning without mutating globals', () => {
    const dallas = { lat: 32.78, lon: -96.8 };
    const pings = makeSimPings(dallas, 19);

    // Mutating global tuning must not affect isolated estimator instances.
    coreTuning.landBonus = 999;
    coreTuning.peopleBonus = 999;
    coreTuning.nearExtra = 4;

    const customCity: City = { name: 'TestHub', country: 'Nowhere', lat: 32.78, lon: -96.8 };
    const custom = createEstimator({
      cities: [customCity],
      tuning: { landBonus: 0, peopleBonus: 0, nearExtra: 0.2 },
    });
    custom.warm();
    const estCustom = custom.estimate(pings);
    expect(estCustom.nearestCity.name).toBe('TestHub');
    expect(haversineKm(estCustom.center, dallas)).toBeLessThan(350);

    const noCities = createEstimator({ cities: [] });
    const estEmptyCities = noCities.estimate(pings);
    expect(estEmptyCities.nearestCity.name).toBe('');
    expect(estEmptyCities.nearestCity.country).toBe('');
    expect(estEmptyCities.nearestCityKm).toBe(0);

    const tinyLand: Network = {
      isLand: () => true,
      routesFrom: (_o, targets) => targets.map(() => null),
    };
    const people = decodePeople({
      w: 2,
      h: 2,
      data: Buffer.from([255, 0, 0, 255]).toString('base64'),
    });
    const withPriors = createEstimator({ network: tinyLand, people, tuning: { landBonus: 1, peopleBonus: 1.5 } });
    withPriors.warm();
    expect(haversineKm(withPriors.estimate(pings).center, dallas)).toBeLessThan(350);

    // Ensure createNetwork parses a minimal valid NetworkFile cleanly.
    const net = createNetwork({
      cableCount: 0,
      grid: { step: 90, cols: 4, rows: 2, bits: Buffer.from([0xff]).toString('base64') },
      nodeLat: [],
      nodeLon: [],
      nodeHub: [],
      hubNode: [],
      hubAdj: Buffer.from([]).toString('base64'),
      edges: [],
    });
    expect(net.isLand(0, 0)).toBe(true);
  });
});

describe('locate()', () => {
  it('runs HTTP probes via injected fetch, preserves ResourceTiming, stays silent, and tracks stages/updates', async () => {
    const clearSpy = vi.fn();
    const perf = performance as Performance & { clearResourceTimings?: () => void };
    const origClear = perf.clearResourceTimings;
    perf.clearResourceTimings = clearSpy;
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const counts = new Map<string, number>();
    const seenModes = new Set<RequestMode | undefined>();
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenModes.add(init?.mode);
      const url = String(input);
      if (url.includes('fail.example')) throw new TypeError('offline');
      const key = url.split('?')[0];
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      const rtt = key.includes('fast.example') && n > 8 ? 2 : 15;
      vi.spyOn(performance, 'getEntriesByName').mockImplementation((name) =>
        name === url ? ([{ requestStart: 10, responseStart: 10 + rtt }] as unknown as PerformanceEntryList) : [],
      );
      return new Response(null, { status: 204 });
    }) as unknown as typeof globalThis.fetch;

    const stages: string[] = [];
    const failedIds: string[] = [];
    const failureEntries: ProbeFailure[] = [];
    const failProgress: Array<[number, number]> = [];
    const updates: PingResult[] = [];
    const updateMeta: Array<[number | undefined, number | undefined]> = [];
    const pingMeta: Array<[number | undefined, number | undefined]> = [];
    const seenPings: PingResult[] = [];

    try {
      const baseOpts: LocateBaseOptions = {
        onStage: (s) => stages.push(s),
        onPing: (p, _all, _est, done, total) => {
          seenPings.push(p);
          pingMeta.push([done, total]);
        },
        onUpdate: (u, _all, _est, done, total) => {
          updates.push(u);
          updateMeta.push([done, total]);
        },
        onFail: (a, err, done, total) => {
          failedIds.push(a.id);
          failureEntries.push({ anchor: a, error: err });
          failProgress.push([done, total]);
        },
      };
      const result = await locate({
        ...baseOpts,
        anchors: [
          { id: 'fast', lat: 41.88, lon: -87.63, url: 'https://fast.example/ping', kind: 'own' },
          { id: 'fail', lat: 51.5, lon: -0.1, url: 'https://fail.example/ping' },
        ],
        fetch: mockFetch,
      });

      expect([...seenModes]).toEqual(['no-cors']);
      expect(clearSpy).not.toHaveBeenCalled();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
      expect(stages).toContain('scouts');
      expect(stages).toContain('refine');
      expect(failedIds).toEqual(['fail']);
      expect(failProgress).toHaveLength(1);
      expect(failProgress[0][1]).toBe(1);
      expect(failureEntries[0].error.message).toContain('offline');
      expect(result.failed.map((a) => a.id)).toEqual(['fail']);
      expect(result.failures.map((f) => f.anchor.id)).toEqual(['fail']);
      expect(result.failures[0].error.message).toContain('offline');
      expect(result.measuredCount).toBe(1);
      expect(result.pings.map((p) => p.anchor.id)).toEqual(['fast']);
      expect(seenPings.length).toBe(1);
      expect(pingMeta).toEqual([[1, 1]]);
      expect(updates.length).toBe(1);
      expect(updateMeta).toEqual([[undefined, undefined]]);
      expect(updates[0].rttMs).toBe(2);
      expect(result.estimate).not.toBeNull();
    } finally {
      perf.clearResourceTimings = origClear;
    }
  });

  it('rejects non-opaque HTTP 404/500 responses with reasons while still accepting opaque no-cors responses', async () => {
    const failReasons = new Map<string, string>();
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('e404.example')) return new Response(null, { status: 404 });
      if (url.includes('e500.example')) return new Response(null, { status: 500 });
      if (url.includes('opaque.example')) return { type: 'opaque', status: 0, ok: false } as unknown as Response;
      return new Response(null, { status: 204 });
    }) as unknown as typeof globalThis.fetch;

    const result = await locate({
      anchors: [
        { id: 'ok204', lat: 41.88, lon: -87.63, url: 'https://ok204.example/ping' },
        { id: 'opaque', lat: 39.04, lon: -77.49, url: 'https://opaque.example/ping' },
        { id: 'e404', lat: 51.5, lon: -0.1, url: 'https://e404.example/ping' },
        { id: 'e500', lat: 35.68, lon: 139.69, url: 'https://e500.example/ping' },
      ],
      fetch: mockFetch,
      onFail(anchor, err) {
        failReasons.set(anchor.id, err.message);
      },
    });

    expect(result.pings.map((p) => p.anchor.id).sort()).toEqual(['ok204', 'opaque']);
    expect(result.measuredCount).toBe(2);
    expect(failReasons.get('e404')).toMatch(/HTTP 404/);
    expect(failReasons.get('e500')).toMatch(/HTTP 500/);
    expect(result.failures.find((f) => f.anchor.id === 'e404')?.error.message).toMatch(/HTTP 404/);
    expect(result.failures.find((f) => f.anchor.id === 'e500')?.error.message).toMatch(/HTTP 500/);
  });

  it('never probes stale seed URLs during refine and enriches fetch failed causes', async () => {
    const hits: Record<string, number> = { old: 0, v2: 0, err500: 0, redir: 0 };
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/old')) {
        hits.old++;
        return new Response(null, { status: 204 });
      }
      if (url.includes('/v2')) {
        hits.v2++;
        return new Response(null, { status: 204 });
      }
      if (url.includes('/err500')) {
        hits.err500++;
        return new Response(null, { status: 500 });
      }
      hits.redir++;
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    }) as unknown as typeof globalThis.fetch;

    const r1 = await locate({
      anchors: [{ id: 'a1', lat: 39.96, lon: -83.0, url: 'https://anchor.example/old' }],
      fetch: mockFetch,
    });
    expect(r1.measuredCount).toBe(1);
    hits.old = 0;

    // Seeded re-run where anchor URL changed to /err500: refine must not touch /old.
    const stagesFail: string[] = [];
    const rFail = await locate({
      anchors: [{ id: 'a1', lat: 39.96, lon: -83.0, url: 'https://anchor.example/err500' }],
      seed: r1.pings,
      fetch: mockFetch,
      onStage: (s) => stagesFail.push(s),
    });
    expect(rFail.measuredCount).toBe(0);
    expect(hits.old).toBe(0);
    expect(hits.err500).toBe(1);
    expect(stagesFail).not.toContain('refine');

    // Seeded re-run where anchor URL changed to /v2: refine hits /v2, never /old.
    const rV2 = await locate({
      anchors: [{ id: 'a1', lat: 39.96, lon: -83.0, url: 'https://anchor.example/v2' }],
      seed: r1.pings,
      fetch: mockFetch,
    });
    expect(rV2.measuredCount).toBe(1);
    expect(hits.old).toBe(0);
    expect(hits.v2).toBeGreaterThan(5);

    // Node/undici-style fetch failed cause surfaces in error.message.
    const rRedir = await locate({
      anchors: [{ id: 'rd', lat: 39.96, lon: -83.0, url: 'https://anchor.example/redir' }],
      redirect: 'error',
      fetch: mockFetch,
    });
    expect(rRedir.failures[0].error.message).toContain('unexpected redirect');
  });

  it('supports strategy "staged" (caps large pools) vs "all" (probes every anchor)', async () => {
    const anchors: Anchor[] = Array.from({ length: 30 }, (_, i) => ({
      id: `a-${i}`,
      lat: -30 + (i % 6) * 12,
      lon: -150 + i * 10,
      kind: 'own',
    }));

    const stagedSeen = new Set<string>();
    const stagedRes = await locate({
      anchors,
      strategy: 'staged',
      measure: async (a) => {
        stagedSeen.add(a.id);
        return 40;
      },
    });
    expect(stagedRes.pings.length).toBeGreaterThan(0);

    // Build 80 spread anchors so staged mode stays strictly below full pool size.
    const bigAnchors: Anchor[] = Array.from({ length: 80 }, (_, i) => ({
      id: `b-${i}`,
      lat: -40 + (i % 10) * 9,
      lon: -170 + Math.floor(i / 10) * 45,
      kind: 'own',
    }));
    const stagedBig = await locate({
      anchors: bigAnchors,
      strategy: 'staged',
      measure: async () => 25,
    });
    const allBig = await locate({
      anchors: bigAnchors,
      strategy: 'all',
      measure: async () => 25,
    });
    expect(stagedBig.pings.length).toBeLessThan(80);
    expect(allBig.pings.length).toBe(80);
  });

  it('supports custom measure() without URLs and resolves { estimate: null } when all fail', async () => {
    const dallas = { lat: 32.78, lon: -96.8 };
    const rng = mulberry32(42);
    const coreSample = CORE_ANCHORS.slice(0, 12);
    const anchors: Anchor[] = coreSample.map((a) => ({
      id: a.id,
      city: a.city,
      country: a.country,
      lat: a.lat,
      lon: a.lon,
    }));
    const rtts = new Map(coreSample.map((a) => [a.id, simulateRtt(a, dallas, rng)]));

    const res = await locate({
      anchors,
      measure: async (a) => ({ rttMs: rtts.get(a.id)!, tao: true }),
    });
    expect(res.estimate).not.toBeNull();
    expect(res.pings.length).toBe(12);
    expect(res.pings.every((p) => p.tao === true)).toBe(true);

    const allFailed = await locate({
      anchors: anchors.slice(0, 2),
      measure: async () => {
        throw new Error('boom');
      },
    });
    expect(allFailed.estimate).toBeNull();
    expect(allFailed.pings).toEqual([]);
    expect(allFailed.failed.length).toBe(2);
  });

  it('rejects immediately on pre-aborted signal and aborts in-flight requests mid-run', async () => {
    const pre = new AbortController();
    pre.abort();
    await expect(
      locate({
        anchors: [{ id: 'a', lat: 0, lon: 0, url: 'https://a.example/ping' }],
        signal: pre.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const mid = new AbortController();
    const seenSignals: AbortSignal[] = [];
    const promise = locate({
      anchors: [{ id: 'slow', lat: 35.68, lon: 139.69 }],
      signal: mid.signal,
      measure: (_a, sig) => {
        seenSignals.push(sig);
        return new Promise((_resolve, reject) => {
          sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      },
    });

    await Promise.resolve();
    expect(seenSignals.length).toBeGreaterThan(0);
    mid.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(seenSignals.every((s) => s.aborted)).toBe(true);
  });

  it('rejects cleanly when a user callback throws', async () => {
    await expect(
      locate({
        anchors: [{ id: 'ok', lat: 0, lon: 0 }],
        measure: async () => 12,
        onPing() {
          throw new Error('callback exploded');
        },
      }),
    ).rejects.toThrow('callback exploded');
  });
});

describe('input validation', () => {
  it('enforces url at compile time when measure is omitted', () => {
    const typeCheckOnly = () =>
      // @ts-expect-error url is required when no custom measure callback is supplied
      locate({
        anchors: [{ id: 'missing-url', lat: 0, lon: 0 }],
      });
    void typeCheckOnly;
    expect(true).toBe(true);
  });

  it('rejects malformed coordinates, anchors, URLs, RTTs, and locate options', async () => {
    expect(() => estimate([{ anchor: { id: 'x', lat: 95, lon: 0 }, rttMs: 10 }])).toThrow(RangeError);
    expect(() => estimate([{ anchor: { id: 'x', lat: 0, lon: 200 }, rttMs: 10 }])).toThrow(RangeError);
    expect(() => estimate([{ anchor: { id: 'x', lat: 0, lon: 0 }, rttMs: 0 }])).toThrow(RangeError);
    expect(() => estimate([{ anchor: { id: 'x', lat: 0, lon: 0 }, rttMs: Number.NaN }])).toThrow(RangeError);
    expect(() => checkClaim({ lat: -91, lon: 0 }, [])).toThrow(RangeError);

    await expect(locate({ anchors: [] })).rejects.toThrow(RangeError);
    await expect(
      locate({
        anchors: [
          { id: 'dup', lat: 0, lon: 0, url: 'https://a.example/ping' },
          { id: 'dup', lat: 1, lon: 1, url: 'https://b.example/ping' },
        ],
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      // @ts-expect-error runtime guard for JS callers omitting url without measure
      locate({
        anchors: [{ id: 'nourl', lat: 0, lon: 0 }],
      }),
    ).rejects.toThrow(RangeError);
    await expect(locate({ anchors: [{ id: 'ftp', lat: 0, lon: 0, url: 'ftp://example.com/ping' }] })).rejects.toThrow(
      RangeError,
    );
    await expect(
      locate({
        anchors: [{ id: 'a', lat: 0, lon: 0, url: 'https://a.example/ping' }],
        timeoutMs: 0,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      locate({
        anchors: [{ id: 'a', lat: 0, lon: 0, url: 'https://a.example/ping' }],
        concurrency: 1.5,
      }),
    ).rejects.toThrow(RangeError);
    expect(() => createEstimator({ tuning: { landBonus: -1 } })).toThrow(RangeError);
    expect(() => createEstimator({ cities: [{ name: 'Bad', country: 'X', lat: 120, lon: 0 }] })).toThrow(RangeError);
    expect(() => toPingResult({ id: 'a', lat: 0, lon: 0 }, 10, { coarseMs: -5 })).toThrow(RangeError);
  });
});

describe('URL cache-busting, edge geometry, seed accumulation, and measure edge cases', () => {
  it('inserts cache-buster before #fragment in HTTP probe URLs', async () => {
    const requestedUrls: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(null, { status: 204 });
    }) as unknown as typeof globalThis.fetch;

    await locate({
      anchors: [{ id: 'frag', lat: 40, lon: -80, url: 'https://frag.example/ping?v=1#section' }],
      fetch: mockFetch,
    });

    expect(requestedUrls.length).toBeGreaterThan(0);
    for (const u of requestedUrls) {
      expect(u).toMatch(/^https:\/\/frag\.example\/ping\?v=1&r=[a-z0-9]+$/);
    }
  });

  it('handles antimeridian, polar, 1/2/3 anchors, roundTrips, and uncertaintyKm safely', () => {
    const antimeridian: PingInput[] = [
      { anchor: { id: 'fji', lat: -18.14, lon: 179.9 }, rttMs: 12 },
      { anchor: { id: 'wsm', lat: -13.83, lon: -179.9 }, rttMs: 14 },
      { anchor: { id: 'akl', lat: -36.85, lon: 174.76 }, rttMs: 32 },
      { anchor: { id: 'hnl', lat: 21.31, lon: -157.86 }, rttMs: 65 },
    ];
    const antiEst = estimate(antimeridian);
    expect(Number.isFinite(antiEst.center.lat)).toBe(true);
    expect(Number.isFinite(antiEst.center.lon)).toBe(true);
    expect(Math.abs(antiEst.center.lon)).toBeGreaterThan(150);

    const polar: PingInput[] = [
      { anchor: { id: 'p1', lat: 89.9, lon: 0 }, rttMs: 8 },
      { anchor: { id: 'p2', lat: 89.9, lon: 120 }, rttMs: 9 },
      { anchor: { id: 'p3', lat: 89.9, lon: -120 }, rttMs: 8 },
    ];
    const polarEst = estimate(polar);
    expect(Number.isFinite(polarEst.center.lat)).toBe(true);
    expect(polarEst.center.lat).toBeGreaterThan(80);

    const one = estimate([{ anchor: { id: 'one', lat: 40, lon: -83, uncertaintyKm: 25 }, rttMs: 10 }]);
    expect(Number.isFinite(one.radiusKm)).toBe(true);
    expect(one.overheadMs).toBeUndefined();
    expect(one.calibrated[0].maxKm).toBeCloseTo(5 * MAX_FIBRE_KM_PER_MS + 25, 3);

    const two = estimate([
      { anchor: { id: 'a', lat: 40, lon: -83 }, rttMs: 10 },
      { anchor: { id: 'b', lat: 41, lon: -87, roundTrips: 3 }, rttMs: 30 },
    ]);
    expect(two.calibrated[1].maxKm).toBeCloseTo(15 * MAX_FIBRE_KM_PER_MS, 3);
    expect(two.overheadMs).toBeUndefined();
  });

  it('supports seed accumulation with onProgress/runTotal, reports measuredCount 0 when all fail seeded, and rejects invalid measure results', async () => {
    const progressCalls: Array<[number, number]> = [];
    const res = await locate({
      anchors: [{ id: 's1', lat: 39.96, lon: -83.0 }],
      seed: [{ anchor: { id: 's1', lat: 39.96, lon: -83.0 }, rttMs: 5 }],
      measure: async () => 25,
      onProgress: (done, total) => progressCalls.push([done, total]),
    });
    expect(progressCalls).toEqual([[1, 1]]);
    expect(res.measuredCount).toBe(1);
    expect(res.pings[0].rttMs).toBe(5);

    const allFailSeeded = await locate({
      anchors: [{ id: 's1', lat: 39.96, lon: -83.0 }],
      seed: [{ anchor: { id: 's1', lat: 39.96, lon: -83.0 }, rttMs: 5 }],
      measure: async () => {
        throw new Error('offline');
      },
    });
    expect(allFailSeeded.estimate).not.toBeNull();
    expect(allFailSeeded.measuredCount).toBe(0);
    expect(allFailSeeded.failures[0].error.message).toBe('offline');

    const badMeasure = locate({
      anchors: [{ id: 'bad', lat: 0, lon: 0 }],
      measure: async () => Number.NaN,
    });
    await expect(badMeasure).rejects.toThrow(RangeError);

    const badTao = locate({
      anchors: [{ id: 'bad', lat: 0, lon: 0 }],
      // @ts-expect-error runtime guard for non-boolean tao
      measure: async () => ({ rttMs: 10, tao: 'false' }),
    });
    await expect(badTao).rejects.toThrow(TypeError);

    let fetchesAfterStageThrow = 0;
    const mockFetchAfterThrow = vi.fn(async () => {
      fetchesAfterStageThrow++;
      return new Response(null, { status: 204 });
    }) as unknown as typeof globalThis.fetch;
    await expect(
      locate({
        anchors: [{ id: 's1', lat: 40, lon: -80, url: 'https://s1.example/ping' }],
        fetch: mockFetchAfterThrow,
        onStage() {
          throw new Error('stage boom');
        },
      }),
    ).rejects.toThrow('stage boom');
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchesAfterStageThrow).toBe(0);
  });

  it('prevents mutation of CITIES/nearestCity, rejects malformed people/network inputs, and enforces TypeError vs RangeError', async () => {
    expect(Object.isFrozen(CITIES)).toBe(true);
    expect(Object.isFrozen(CITIES[0])).toBe(true);
    const onePing: PingInput[] = [{ anchor: { id: 'cmh', lat: 39.96, lon: -83.0 }, rttMs: 12 }];
    const e1 = estimate(onePing);
    e1.nearestCity.name = 'CORRUPTED';
    expect(estimate(onePing).nearestCity.name).not.toBe('CORRUPTED');

    // TypeError vs RangeError & sparse/duplicate/credential/bound validation
    expect(() => estimate([{ anchor: { id: 'x', lat: '39' as unknown as number, lon: 0 }, rttMs: 10 }])).toThrow(TypeError);
    expect(() => haversineKm({ lat: Number.NaN, lon: 0 }, { lat: 0, lon: 0 })).toThrow(RangeError);
    expect(() => compassDirection({ lat: 0, lon: 0 }, { lat: 0, lon: 181 })).toThrow(RangeError);
    expect(() => toPingResult({ id: 'a', lat: 0, lon: 0 }, 10, { tao: 'yes' as unknown as boolean })).toThrow(TypeError);
    expect(() =>
      estimate([
        { anchor: { id: 'dup', lat: 0, lon: 0 }, rttMs: 10 },
        { anchor: { id: 'dup', lat: 1, lon: 1 }, rttMs: 20 },
      ]),
    ).toThrow(RangeError);
    const sparse: PingInput[] = [];
    sparse[1] = { anchor: { id: 'ok', lat: 0, lon: 0 }, rttMs: 10 };
    expect(() => estimate(sparse)).toThrow(TypeError);
    expect(() =>
      estimate([{ anchor: { id: 'a', lat: 0, lon: 0 }, rttMs: 20, maxKm: 500 } as unknown as PingResult]),
    ).toThrow(TypeError);
    expect(() => estimate([{ anchor: { id: 'a', lat: 0, lon: 0, roundTrips: 0.5 }, rttMs: 10 }])).toThrow(RangeError);
    expect(() => estimate([{ anchor: { id: 'a', lat: 0, lon: 0 }, rttMs: 1e300 }])).toThrow(RangeError);
    expect(() => createEstimator({ tuning: { slowTolerance: 1e-9 } })).toThrow(RangeError);
    await expect(
      locate({ anchors: [{ id: 'cred', lat: 0, lon: 0, url: 'https://user:pass@example.com/ping' }] }),
    ).rejects.toThrow(RangeError);
    await expect(
      locate({ anchors: [{ id: 'a', lat: 0, lon: 0, url: 'https://a.example/ping' }], timeoutMs: 1e12 }),
    ).rejects.toThrow(RangeError);
    await expect(
      locate({ anchors: [{ id: 'a', lat: 0, lon: 0, url: 'https://a.example/ping' }], concurrency: 1000 }),
    ).rejects.toThrow(RangeError);
    await expect(
      locate({
        anchors: Array.from({ length: 2001 }, (_, i) => ({ id: `a${i}`, lat: 0, lon: 0 })),
        measure: async () => 10,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      locate({
        anchors: [{ id: 'a', lat: 0, lon: 0 }],
        measure: async () => 10,
        useWorker: 'yes' as unknown as boolean,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      locate({
        anchors: [{ id: 'a', lat: 0, lon: 0 }],
        measure: async () => 10,
        onPing: 'bad' as unknown as () => void,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      locate({
        anchors: [{ id: 'a', lat: 0, lon: 0 }],
        measure: async () => 10,
        onFail: 123 as unknown as () => void,
      }),
    ).rejects.toThrow(TypeError);

    // decodePeople OOM & validation guards
    expect(() => decodePeople(null as unknown as { w: number; h: number; data: string })).toThrow(TypeError);
    expect(() => decodePeople({ w: 100_000, h: 100_000, encoding: 'rle0', data: 'AA==' })).toThrow(RangeError);
    expect(() => decodePeople({ w: 1, h: 1, encoding: 'gzip' as 'rle0', data: 'AA==' })).toThrow(RangeError);
    expect(() => decodePeople({ w: 1, h: 1, data: '!!!' })).toThrow(RangeError);

    // createNetwork negative edge weight, NaN, and malformed schema guards
    const validGrid = { step: 90, cols: 4, rows: 2, bits: Buffer.from([0xff]).toString('base64') };
    const net = createNetwork({
      cableCount: 0,
      grid: validGrid,
      nodeLat: [],
      nodeLon: [],
      nodeHub: [],
      hubNode: [],
      hubAdj: '',
      edges: [],
    });
    expect(net.isLand(Number.NaN, 0)).toBe(false);
    expect(() =>
      createNetwork({
        cableCount: 1,
        grid: validGrid,
        nodeLat: [0, 1],
        nodeLon: [0, 1],
        nodeHub: [-1, -1],
        hubNode: [],
        hubAdj: '',
        edges: [0, 1, -5, 0, 0],
      }),
    ).toThrow(RangeError);
    expect(() =>
      createNetwork({
        cableCount: 0,
        grid: validGrid,
        nodeLat: [],
        nodeLon: [],
        nodeHub: [],
        hubNode: [],
        hubAdj: '',
        edges: [0, 1, 10],
      }),
    ).toThrow(RangeError);
    expect(() =>
      createNetwork({
        cableCount: 1,
        grid: validGrid,
        nodeLat: [95, 10],
        nodeLon: [0, 10],
        nodeHub: [-1, -1],
        hubNode: [],
        hubAdj: '',
        edges: [],
      }),
    ).toThrow(RangeError);
    expect(() =>
      createNetwork({
        cableCount: -1,
        grid: validGrid,
        nodeLat: [],
        nodeLon: [],
        nodeHub: [],
        hubNode: [],
        hubAdj: '',
        edges: [],
      }),
    ).toThrow(RangeError);
    expect(() =>
      createNetwork({
        cableCount: 1,
        grid: validGrid,
        nodeLat: [0, 1],
        nodeLon: [0, 1],
        nodeHub: [-1, -1],
        hubNode: [],
        hubAdj: '',
        edges: [0, 1, 10, 2, 0],
      }),
    ).toThrow(RangeError);
    expect(() =>
      createNetwork({
        cableCount: 1,
        grid: validGrid,
        nodeLat: [0, 1],
        nodeLon: [0, 1],
        nodeHub: [-1, -1],
        hubNode: [],
        hubAdj: '',
        edges: [0, 1, 10, 0, -1],
      }),
    ).toThrow(RangeError);

    // Custom measure ignoring AbortSignal still times out cleanly
    const hung = await locate({
      anchors: [{ id: 'hung', lat: 0, lon: 0 }],
      timeoutMs: 30,
      measure: () => new Promise(() => {}),
    });
    expect(hung.estimate).toBeNull();
    expect(hung.failed.map((a) => a.id)).toEqual(['hung']);
  });
});

describe('createBlobWorkerTimer', () => {
  const savedWorker = globalThis.Worker;
  const savedCreateObjectURL = URL.createObjectURL;
  const savedRevokeObjectURL = URL.revokeObjectURL;

  afterEach(() => {
    globalThis.Worker = savedWorker;
    URL.createObjectURL = savedCreateObjectURL;
    URL.revokeObjectURL = savedRevokeObjectURL;
    vi.unstubAllGlobals();
  });

  function setupMockBlobEnv(factory: (url: string) => unknown) {
    vi.stubGlobal('__ROUGHLYHERE_WORKER_SOURCE__', '/* mock worker */');
    const createSpy = vi.fn(() => 'blob:mock-worker');
    const revokeSpy = vi.fn();
    URL.createObjectURL = createSpy as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeSpy as unknown as typeof URL.revokeObjectURL;
    globalThis.Worker = vi.fn(function (_url: string) {
      return factory(_url);
    }) as unknown as typeof Worker;
    return { createSpy, revokeSpy };
  }

  it('handles happy path and lazily revokes the Blob URL on first message', async () => {
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const mockWorker = {
      addEventListener(type: string, fn: (ev: unknown) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), fn]);
      },
      postMessage(msg: { type: string; id?: number }) {
        if (msg.type === 'probe') {
          queueMicrotask(() => {
            for (const fn of listeners.get('message') ?? []) {
              fn({ data: { id: msg.id, rttMs: 7.5, tao: true } });
            }
          });
        }
      },
      terminate: vi.fn(),
    };
    const { revokeSpy } = setupMockBlobEnv(() => mockWorker);
    const timer = createBlobWorkerTimer(5000);
    expect(timer).not.toBeNull();
    expect(revokeSpy).not.toHaveBeenCalled();

    const sample = await timer!.timeOnce('https://ok.example/ping', new AbortController().signal, 1000);
    expect(sample).toEqual({ rttMs: 7.5, tao: true });
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    timer!.terminate();
  });

  it('returns null and revokes Blob URL when Worker construction throws synchronously (CSP)', () => {
    const { revokeSpy } = setupMockBlobEnv(() => {
      throw new DOMException('Blocked by CSP', 'SecurityError');
    });
    const timer = createBlobWorkerTimer(5000);
    expect(timer).toBeNull();
    expect(revokeSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back seamlessly to fallbackTimeOnce on async Worker error (strict worker-src CSP)', async () => {
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const mockWorker = {
      addEventListener(type: string, fn: (ev: unknown) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), fn]);
      },
      postMessage(msg: { type: string }) {
        if (msg.type === 'probe') {
          queueMicrotask(() => {
            for (const fn of listeners.get('error') ?? []) fn(new Event('error'));
          });
        }
      },
      terminate: vi.fn(),
    };
    const { revokeSpy } = setupMockBlobEnv(() => mockWorker);
    const fallback = vi.fn(async () => ({ rttMs: 11.2, tao: true }));
    const timer = createBlobWorkerTimer(5000, fallback);
    expect(timer).not.toBeNull();

    const sig = new AbortController().signal;
    const first = await timer!.timeOnce('https://csp.example/ping', sig, 1000);
    const second = await timer!.timeOnce('https://csp.example/ping', sig, 1000);
    expect(first).toEqual({ rttMs: 11.2, tao: true });
    expect(second).toEqual({ rttMs: 11.2, tao: true });
    expect(fallback).toHaveBeenCalledTimes(2);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it('rejects stranded probes without falling back when terminate() is called explicitly', async () => {
    const mockWorker = {
      addEventListener: vi.fn(),
      postMessage: vi.fn(),
      terminate: vi.fn(),
    };
    setupMockBlobEnv(() => mockWorker);
    const fallback = vi.fn(async () => ({ rttMs: 99, tao: false }));
    const timer = createBlobWorkerTimer(5000, fallback);
    expect(timer).not.toBeNull();

    const pending = timer!.timeOnce('https://hang.example/ping', new AbortController().signal, 5000);
    timer!.terminate();
    await expect(pending).rejects.toThrow('Probe worker terminated');
    expect(fallback).not.toHaveBeenCalled();
  });
});

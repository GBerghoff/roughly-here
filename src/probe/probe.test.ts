import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Anchor, Estimate, PingResult } from '../types';
import { runLive } from './index';

function makeAnchor(id: string, lat: number, lon: number, url: string): Anchor {
  return { id, city: id, country: 'Test', lat, lon, url, kind: 'public' };
}

function stubPerf() {
  const perf = performance as Performance & {
    clearResourceTimings?: () => void;
    setResourceTimingBufferSize?: (n: number) => void;
  };
  if (!perf.clearResourceTimings) perf.clearResourceTimings = () => {};
  if (!perf.setResourceTimingBufferSize) perf.setResourceTimingBufferSize = () => {};
  vi.spyOn(performance, 'getEntriesByName').mockReturnValue([]);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('runLive', () => {
  it('uses no-cors with browser-valid redirect mode, reports failures, runs stages, updates on faster refine, and finishes', async () => {
    stubPerf();
    const seenModes = new Set<RequestMode | undefined>();
    const seenRedirects = new Set<RequestRedirect | undefined>();
    const counts = new Map<string, number>();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        seenModes.add(init?.mode);
        seenRedirects.add(init?.redirect);
        const url = String(input);
        if (url.includes('fail.example')) throw new TypeError('network error');
        const key = url.split('?')[0];
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        // Return 15 ms initially, then 2 ms during refine via Resource Timing.
        const rtt = key.includes('fast.example') && n > 8 ? 2 : 15;
        vi.mocked(performance.getEntriesByName).mockImplementation((name) =>
          name === url
            ? ([{ requestStart: 10, responseStart: 10 + rtt }] as unknown as PerformanceEntryList)
            : [],
        );
        return new Response(null, { status: 200 });
      }),
    );

    const stages: string[] = [];
    const failed: string[] = [];
    const updates: PingResult[] = [];
    let doneResult: { all: PingResult[]; est: Estimate | null } | null = null;

    await new Promise<void>((resolve) => {
      runLive({
        anchors: [
          makeAnchor('fast', 41.88, -87.63, 'https://fast.example/ping'),
          makeAnchor('fail', 51.5, -0.1, 'https://fail.example/ping'),
        ],
        onPing() {},
        onFail(a) {
          failed.push(a.id);
        },
        onStage(s) {
          stages.push(s);
        },
        onUpdate(r) {
          updates.push(r);
        },
        onDone(all, est) {
          doneResult = { all, est };
          resolve();
        },
      });
    });

    expect([...seenModes]).toEqual(['no-cors']);
    for (const r of seenRedirects) {
      expect(r === undefined || r === 'follow').toBe(true);
    }
    expect(failed).toEqual(['fail']);
    expect(stages).toContain('scouts');
    expect(stages).toContain('refine');
    expect(doneResult).not.toBeNull();
    expect(doneResult!.all.map((r) => r.anchor.id)).toEqual(['fast']);
    expect(doneResult!.est).not.toBeNull();
    expect(updates.length).toBe(1);
    expect(updates[0].rttMs).toBe(2);
  });

  it('aborts in-flight fetch signals when cancelled', async () => {
    stubPerf();
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: string | URL, init?: RequestInit) => {
        const sig = init?.signal as AbortSignal;
        signals.push(sig);
        return new Promise<Response>((_resolve, reject) => {
          sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }),
    );

    const onDone = vi.fn();
    const run = runLive({
      anchors: [makeAnchor('slow', 35.68, 139.69, 'https://slow.example/ping')],
      onPing() {},
      onFail() {},
      onDone,
    });

    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => !s.aborted)).toBe(true);
    run.cancel();
    expect(signals.every((s) => s.aborted)).toBe(true);
    await Promise.resolve();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('calls onDone instead of hanging when onPing throws', async () => {
    stubPerf();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onFail = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));

    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [makeAnchor('ok', 40.7, -74.0, 'https://ok.example/ping')],
        onPing() {
          throw new Error('boom');
        },
        onFail,
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(onFail).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(done.all.length).toBe(1);
    expect(done.est).not.toBeNull();
  });

  it('keeps faster seeded RTTs, updates improved ones, adds new servers, and emits merged results', async () => {
    stubPerf();
    const timingByUrl = new Map<string, number>();
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rtt = timingByUrl.get(name);
      return rtt === undefined
        ? []
        : ([{ requestStart: 10, responseStart: 10 + rtt }] as unknown as PerformanceEntryList);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        const rtt = url.includes('keep.example') ? 25 : url.includes('better.example') ? 8 : 18;
        timingByUrl.set(url, rtt);
        return new Response(null, { status: 200 });
      }),
    );

    const keepAnchor = makeAnchor('keep', 40.7, -74.0, 'https://keep.example/ping');
    const betterAnchor = makeAnchor('better', 41.8, -87.6, 'https://better.example/ping');
    const addedAnchor = makeAnchor('added', 34.0, -118.2, 'https://added.example/ping');
    const seed: PingResult[] = [
      { anchor: keepAnchor, rttMs: 10, maxKm: 1000, likelyKm: 500, sigmaKm: 200 },
      { anchor: betterAnchor, rttMs: 30, maxKm: 3000, likelyKm: 1500, sigmaKm: 300 },
    ];

    const pingIds: Array<[string, number | undefined]> = [];
    const updateIds: Array<[string, number, number | undefined]> = [];
    const progress: number[] = [];

    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [keepAnchor, betterAnchor, addedAnchor],
        seed,
        onPing(r, _all, _est, runDone) {
          pingIds.push([r.anchor.id, runDone]);
        },
        onUpdate(r, _all, _est, runDone) {
          updateIds.push([r.anchor.id, r.rttMs, runDone]);
        },
        onProgress(runDone) {
          progress.push(runDone);
        },
        onFail() {},
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(pingIds.map(([id]) => id)).toEqual(['added']);
    expect(updateIds.map(([id, rtt]) => [id, rtt])).toEqual([['better', 8]]);
    expect(progress.length).toBe(1);
    const doneSteps = [...pingIds.map(([, d]) => d), ...updateIds.map(([, , d]) => d), ...progress].sort(
      (a, b) => (a ?? 0) - (b ?? 0),
    );
    expect(doneSteps).toEqual([1, 2, 3]);
    expect(done.all.map((r) => [r.anchor.id, r.rttMs])).toEqual([
      ['keep', 10],
      ['better', 8],
      ['added', 18],
    ]);
    expect(done.est).not.toBeNull();
  });

  it('skips global scouts on seeded runs with >= 4 pings and only probes nearby servers', async () => {
    stubPerf();
    const timingByUrl = new Map<string, number>();
    const fetchedIds = new Set<string>();
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rtt = timingByUrl.get(name);
      return rtt === undefined
        ? []
        : ([{ requestStart: 10, responseStart: 10 + rtt }] as unknown as PerformanceEntryList);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        const id = new URL(url).hostname.replace('.example', '');
        fetchedIds.add(id);
        timingByUrl.set(url, id.startsWith('far-') ? 150 : 20);
        return new Response(null, { status: 200 });
      }),
    );

    const seedAnchors: Anchor[] = [
      { ...makeAnchor('seed-dfw', 32.78, -96.8, 'https://seed-dfw.example/ping'), provider: 'aws' },
      { ...makeAnchor('seed-ord', 41.88, -87.63, 'https://seed-ord.example/ping'), provider: 'aws' },
      { ...makeAnchor('seed-iad', 39.04, -77.49, 'https://seed-iad.example/ping'), provider: 'aws' },
      { ...makeAnchor('seed-atl', 33.75, -84.39, 'https://seed-atl.example/ping'), provider: 'aws' },
    ];
    const gridAnchors: Anchor[] = [];
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 6; c++) {
        const id = `near-${r}-${c}`;
        gridAnchors.push({
          ...makeAnchor(id, 35 + r * 1.6, -91 + c * 2.2, `https://${id}.example/ping`),
          provider: 'vultr',
        });
      }
    }
    const farCoords: [string, number, number][] = [
      ['far-tyo', 35.68, 139.69],
      ['far-syd', -33.87, 151.21],
      ['far-cpt', -33.92, 18.42],
      ['far-eze', -34.6, -58.38],
      ['far-sin', 1.35, 103.82],
      ['far-bom', 19.08, 72.88],
      ['far-dxb', 25.2, 55.27],
      ['far-akl', -36.85, 174.76],
      ['far-per', -31.95, 115.86],
      ['far-icn', 37.57, 126.98],
    ];
    const farAnchors: Anchor[] = farCoords.map(([id, lat, lon]) => ({
      ...makeAnchor(id, lat, lon, `https://${id}.example/ping`),
      provider: 'aws',
    }));

    const seed: PingResult[] = [
      { anchor: seedAnchors[0], rttMs: 14, maxKm: 1400, likelyKm: 50, sigmaKm: 180 },
      { anchor: seedAnchors[1], rttMs: 17, maxKm: 1700, likelyKm: 350, sigmaKm: 240 },
      { anchor: seedAnchors[2], rttMs: 17, maxKm: 1700, likelyKm: 450, sigmaKm: 260 },
      { anchor: seedAnchors[3], rttMs: 21, maxKm: 2100, likelyKm: 650, sigmaKm: 310 },
    ];

    const stages: string[] = [];
    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [...seedAnchors, ...gridAnchors, ...farAnchors],
        seed,
        onPing() {},
        onFail() {},
        onStage(s) {
          stages.push(s);
        },
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(stages).not.toContain('scouts');
    expect(stages).toContain('nearby');
    expect(stages).toContain('refine');
    for (const far of farAnchors) {
      expect(fetchedIds.has(far.id), `should not scout ${far.id}`).toBe(false);
    }
    expect(done.all.length).toBeGreaterThanOrEqual(38);
    expect(done.all.length).toBeLessThanOrEqual(40);
    expect(done.est).not.toBeNull();
  });

  it('refines the geographically closest server even if its initial RTT spiked outside the top 8 fastest', async () => {
    stubPerf();
    const timingByUrl = new Map<string, number>();
    const counts = new Map<string, number>();
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rtt = timingByUrl.get(name);
      return rtt === undefined
        ? []
        : ([{ requestStart: 10, responseStart: 10 + rtt }] as unknown as PerformanceEntryList);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        const host = new URL(url).hostname;
        const id = host.replace('.example', '');
        const n = (counts.get(id) ?? 0) + 1;
        counts.set(id, n);
        let rtt: number;
        if (id === 'riga') {
          // 1 warmup + 4 samples + 3 extra near samples = 8 calls in round 1 (ranked #9 at 45 ms), then 10 ms in refine.
          rtt = n <= 8 ? 45 : 10;
        } else {
          const idx = Number(id.replace('ring-', ''));
          rtt = 20 + idx;
        }
        timingByUrl.set(url, rtt);
        return new Response(null, { status: 200 });
      }),
    );

    const riga = makeAnchor('riga', 56.95, 24.11, 'https://riga.example/ping');
    const ring: Anchor[] = Array.from({ length: 8 }, (_, i) => {
      const angle = (i / 8) * Math.PI * 2;
      const lat = 56.95 + Math.sin(angle) * 4.0;
      const lon = 24.11 + (Math.cos(angle) * 4.0) / Math.cos((56.95 * Math.PI) / 180);
      return makeAnchor(`ring-${i}`, lat, lon, `https://ring-${i}.example/ping`);
    });

    const updates: PingResult[] = [];
    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [riga, ...ring],
        onPing() {},
        onFail() {},
        onUpdate(r) {
          updates.push(r);
        },
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(updates.some((r) => r.anchor.id === 'riga' && r.rttMs === 10)).toBe(true);
    expect(done.all.find((r) => r.anchor.id === 'riga')?.rttMs).toBe(10);
    expect(counts.get('riga')).toBe(12);
  });

  it('ignores 0 ms coarse-timer samples and fails anchors whose samples are all 0 ms', async () => {
    stubPerf();
    let seq = 0;
    const timingByUrl = new Map<string, number>();
    vi.spyOn(performance, 'now').mockReturnValue(100);
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rt = timingByUrl.get(name);
      return rt !== undefined
        ? ([{ requestStart: 10, responseStart: 10 + rt }] as unknown as PerformanceEntryList)
        : [];
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('coarse.example')) {
          seq++;
          // Simulate alternating 0 ms and 100 ms quantized samples via Resource Timing fallback.
          if (seq % 2 === 0) timingByUrl.set(url, 100);
        }
        return new Response(null, { status: 200 });
      }),
    );

    const failed: string[] = [];
    const done = await new Promise<{ all: PingResult[]; est: Estimate | null }>((resolve) => {
      runLive({
        anchors: [
          makeAnchor('coarse', 48.86, 2.35, 'https://coarse.example/ping'),
          makeAnchor('allzero', 52.37, 4.9, 'https://allzero.example/ping'),
        ],
        onPing() {},
        onFail(a) {
          failed.push(a.id);
        },
        onDone(all, est) {
          resolve({ all, est });
        },
      });
    });

    expect(failed).toEqual(['allzero']);
    expect(done.all.map((r) => r.anchor.id)).toEqual(['coarse']);
    expect(done.all[0].rttMs).toBe(100);
  });

  it('keeps valid samples in probe() when a single sample throws transiently', async () => {
    stubPerf();
    let calls = 0;
    const timingByUrl = new Map<string, number>();
    vi.mocked(performance.getEntriesByName).mockImplementation((name) => {
      const rt = timingByUrl.get(name);
      return rt !== undefined
        ? ([{ requestStart: 10, responseStart: 10 + rt }] as unknown as PerformanceEntryList)
        : [];
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        calls++;
        if (calls === 3) throw new TypeError('transient reset');
        timingByUrl.set(String(input), 14);
        return new Response(null, { status: 200 });
      }),
    );

    const failed: string[] = [];
    const done = await new Promise<{ all: PingResult[] }>((resolve) => {
      runLive({
        anchors: [makeAnchor('flaky', 48.86, 2.35, 'https://flaky.example/ping')],
        onPing() {},
        onFail(a) {
          failed.push(a.id);
        },
        onDone(all) {
          resolve({ all });
        },
      });
    });

    expect(failed).toEqual([]);
    expect(done.all.map((r) => [r.anchor.id, r.rttMs])).toEqual([['flaky', 14]]);
  });

  it('runs burst averaging on mixed [0, 0, 100, 0] RFP wall-clock samples and flags coarseMs', async () => {
    stubPerf();
    let nowVal = 0;
    let calls = 0;
    let burstCalls = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => nowVal);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        // Call 1 = warmup; calls 2-5 = 4 samples yielding [0, 0, 100, 0]; calls 6-10 = burst ticking 100 ms on the 5th shot.
        if (calls === 4) nowVal += 100;
        else if (calls >= 6) {
          burstCalls++;
          if (burstCalls === 5) nowVal += 100;
        }
        return new Response(null, { status: 200 });
      }),
    );

    const quanta: number[] = [];
    const done = await new Promise<{ all: PingResult[] }>((resolve) => {
      runLive({
        anchors: [makeAnchor('rfp', 48.86, 2.35, 'https://rfp.example/ping')],
        onPing() {},
        onFail() {},
        onCoarseTimer(q) {
          quanta.push(q);
        },
        onDone(all) {
          resolve({ all });
        },
      });
    });

    expect(quanta).toEqual([100]);
    expect(done.all.length).toBe(1);
    expect(done.all[0].rttMs).toBe(20);
    expect(done.all[0].tao).toBe(false);
    expect(done.all[0].coarseMs).toBe(25);
  });

  it('rejects non-opaque HTTP 404/500 responses into onFail with error reasons and tracks runTotal', async () => {
    stubPerf();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('e404.example')) return new Response(null, { status: 404 });
        if (url.includes('e500.example')) return new Response(null, { status: 500 });
        return new Response(null, { status: 204 });
      }),
    );

    const fails: Array<[string, string]> = [];
    const pingTotals: Array<[number | undefined, number | undefined]> = [];
    await new Promise<void>((resolve) => {
      runLive({
        anchors: [
          makeAnchor('ok', 40.71, -74.01, 'https://ok.example/ping'),
          makeAnchor('e404', 51.5, -0.1, 'https://e404.example/ping'),
          makeAnchor('e500', 35.68, 139.69, 'https://e500.example/ping'),
        ],
        onPing(_r, _all, _est, runDone, runTotal) {
          pingTotals.push([runDone, runTotal]);
        },
        onFail(anchor, err) {
          fails.push([anchor.id, err?.message ?? '']);
        },
        onDone() {
          resolve();
        },
      });
    });

    expect(fails.sort((a, b) => a[0].localeCompare(b[0]))).toEqual([
      ['e404', 'HTTP 404'],
      ['e500', 'HTTP 500'],
    ]);
    expect(pingTotals.length).toBe(1);
    expect(pingTotals[0][0]).toBe(1);
    expect(pingTotals[0][1]).toBeLessThanOrEqual(3);
  });

  it('never probes stale seed URLs during refine and reports runDone/runTotal on onFail', async () => {
    stubPerf();
    const hits: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        hits.push(url);
        if (url.includes('/err500')) return new Response(null, { status: 500 });
        return new Response(null, { status: 204 });
      }),
    );

    const staleAnchor = makeAnchor('a1', 39.96, -83.0, 'https://stale.example/old');
    const seed: PingResult[] = [
      { anchor: staleAnchor, rttMs: 12, maxKm: 1300, likelyKm: 500, sigmaKm: 200 },
    ];
    const failProgress: Array<[number | undefined, number | undefined]> = [];
    const stages: string[] = [];

    await new Promise<void>((resolve) => {
      runLive({
        anchors: [makeAnchor('a1', 39.96, -83.0, 'https://fresh.example/err500')],
        seed,
        onPing() {},
        onStage(s) {
          stages.push(s);
        },
        onFail(_a, _err, done, total) {
          failProgress.push([done, total]);
        },
        onDone() {
          resolve();
        },
      });
    });

    expect(hits.some((u) => u.includes('stale.example'))).toBe(false);
    expect(hits.length).toBe(1);
    expect(stages).not.toContain('refine');
    expect(failProgress).toEqual([[0, 0]]);
  });
});

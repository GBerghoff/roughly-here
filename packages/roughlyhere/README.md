# @gberghoff/roughlyhere

Latency-based geolocation from network round-trip times alone — no GPS, no IP lookup.

Built from the core solver powering [roughlyhere.com](https://roughlyhere.com). Zero runtime dependencies, MIT license, dual ESM + CJS with full TypeScript declarations (`DOM` or `@types/node >= 18` lib types, including `exactOptionalPropertyTypes: true`). Works in browsers, Node.js (`>= 18`), Bun, and edge runtimes.

> **Status (`0.1.0`):** Pre-1.0 API. Minor breaking refinements may occur before `1.0.0`, though core semantics and exports are tested and used in production on roughlyhere.com.

## Install

```bash
npm install @gberghoff/roughlyhere
```

## Why bring-your-own anchors?

`@gberghoff/roughlyhere` **deliberately bundles no server list**. Calling third-party endpoints from production apps creates reliability, CSP, GDPR, and abuse problems. Point `locate()` at your own multi-region endpoints, or use `estimate()` with RTTs collected over any transport (WebRTC, WebSockets, ICMP, or server-side probes).

## Quickstart

### Browser / live HTTP probing (`locate`)

```ts
import { locate } from '@gberghoff/roughlyhere';

const controller = new AbortController();

const result = await locate({
  anchors: [
    { id: 'iad', city: 'Ashburn', country: 'United States', lat: 39.04, lon: -77.49, url: 'https://iad.example.com/ping', uncertaintyKm: 10 },
    { id: 'fra', city: 'Frankfurt', country: 'Germany', lat: 50.11, lon: 8.68, url: 'https://fra.example.com/ping', uncertaintyKm: 10 },
    { id: 'sin', city: 'Singapore', country: 'Singapore', lat: 1.35, lon: 103.82, url: 'https://sin.example.com/ping', uncertaintyKm: 10 },
    { id: 'nrt', city: 'Tokyo', country: 'Japan', lat: 35.68, lon: 139.69, url: 'https://nrt.example.com/ping', uncertaintyKm: 10 },
  ],
  signal: controller.signal,
  onStage(stage) {
    console.log('stage:', stage);
  },
  onPing(ping, _all, interim, runDone, runTotal) {
    console.log(`[${runDone ?? '?'}/${runTotal ?? '?'}]`, ping.anchor.id, `${ping.rttMs.toFixed(1)}ms`, '->', interim.nearestCity.name);
  },
  onFail(anchor, err, runDone, runTotal) {
    console.warn(`[${runDone}/${runTotal}] probe failed:`, anchor.id, err.message);
  },
});

if (result.measuredCount > 0 && result.estimate?.feasible) {
  const e = result.estimate;
  const withinKm = Math.round(e.nearestCityKm > 25 ? e.nearestCityKm + e.radiusKm : e.radiusKm);
  const label = e.nearestCity.name ? `${e.nearestCity.name}, ${e.nearestCity.country}` : `${e.center.lat.toFixed(2)}, ${e.center.lon.toFixed(2)}`;
  console.log(`Likely within ${withinKm} km of ${label}`);
}
```

### Offline solver (`estimate`)

Use `estimate()` anywhere (Node.js, Cloudflare Workers, Bun, browsers) when you already have RTT measurements:

```ts
import { estimate, checkClaim } from '@gberghoff/roughlyhere';

const pings = [
  { anchor: { id: 'iad', lat: 39.04, lon: -77.49 }, rttMs: 18 },
  { anchor: { id: 'cmh', lat: 39.96, lon: -83.0 }, rttMs: 11 },
  { anchor: { id: 'dfw', lat: 32.78, lon: -96.8 }, rttMs: 36 },
  { anchor: { id: 'sjc', lat: 37.34, lon: -121.89 }, rttMs: 62 },
];

const est = estimate(pings);
console.log(est.nearestCity.name, est.radiusKm, est.overheadMs, est.inflation);

// Test whether a claimed location obeys speed-of-light bounds (e.g. VPN / spoofing check)
const verdict = checkClaim({ lat: 52.37, lon: 4.9 }, est.calibrated);
console.log(verdict.ruledOut, verdict.excessKm, verdict.tightestViolation?.anchor.id);
```

### Reusable isolated estimator (`createEstimator`)

Prefer `createEstimator()` whenever you call `estimate()` repeatedly with `network` or `people` priors so the coarse prior grid is computed only once:

```ts
import { createEstimator, createNetwork, decodePeople } from '@gberghoff/roughlyhere';

const estimator = createEstimator({
  network: myNetworkJson ? createNetwork(myNetworkJson) : undefined,
  people: myPeopleJson ? decodePeople(myPeopleJson) : undefined,
  tuning: { landBonus: 1, peopleBonus: 1.5, slowTolerance: 1 },
  pruneOutliers: true,
});

estimator.warm();
const est = estimator.estimate(pings);
```

## Anchor options & strategy

- **`uncertaintyKm`** *(default `0`, max `25000`)* — Spatial slack (km) added to each anchor's hard speed-of-light bound. Suggested values: `5-15` km for a single VPS in a known city, `25-50` km for a multi-AZ cloud region, or higher for approximate city centroids.
- **`roundTrips`** *(default `1`)* — Approximate round trips per timed request. Only affects `likelyKm`; the hard `maxKm` bound always assumes `1`. Leave at `1` when HTTP/2 or keep-alive reuses the warm-up connection.
- **`provider`** — Used to prefer distinct operators when multiple anchors sit within `60 km` of each other, and to prioritize major cloud hosts during round-1 scouting when `> 24` anchors are supplied.
- **`kind`** (`'own' | 'public'`) — Under `strategy: 'auto'`, `'own'` anchors are always probed alongside staged `'public'` anchors; omitted `kind` is treated as `'public'`.
- **`strategy`** — Emits `ProbeStage` transitions `'scouts'` -> `'nearby'` -> `'refine'`:
  - `'staged'` *(default)*: probes all anchors when `<= 24` (skipping `'nearby'`), otherwise spreads scouts -> nearby -> refine. Seeded runs with `>= 4` pings skip `'scouts'` and enter `'nearby'` directly even when `<= 24` anchors.
  - `'all'`: probes every anchor (`'scouts'` -> `'refine'`).
  - `'auto'`: always probes `'own'` anchors plus staged `'public'` anchors.
- **`signal`** — Cancels probing and rejects with `signal.reason` (defaults to `DOMException` with `name: 'AbortError'` when `abort()` is called with no argument).

## Re-running & accumulating (`seed`)

Pass a previous run's `result.pings` as `seed` to retain the fastest RTT observed per anchor across runs (callers' `seed` arrays and objects are never mutated):

- If an anchor fails during a seeded re-run, its prior `seed` entry stays in `result.pings` while the anchor also appears in `result.failed` / `result.failures`.
- `'refine'` only re-probes anchors from the **current** `anchors` list that succeeded in discovery — stale `seed` URLs are never contacted.
- If **every** anchor fails on a seeded re-run (e.g. user went offline), `result.estimate` is still non-null from the stale `seed`, with **`result.measuredCount === 0`**. Check `measuredCount > 0` before treating a re-run as fresh.
- Clear `seed` whenever the user switches networks or toggles a VPN, otherwise old fast RTTs remain pinned.

## Setting up your own timing anchors

`locate()` sends HTTP `HEAD` requests with `?r=<nonce>` cache-busters and fixed `RequestInit` options `{ method: 'HEAD', mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', redirect, signal }`. If a strict Edge runtime rejects any of those `RequestInit` fields, strip them inside a custom `fetch` wrapper. Serve a lightweight `204 No Content` endpoint with `Timing-Allow-Origin: *` so browsers expose exact 1-RTT `responseStart - requestStart` timings.

Operational checklist:
- Use **unicast regional hosts** only — disable Anycast / CDN proxying (such as Cloudflare orange-cloud), because they terminate TCP at the nearest POP rather than the named region.
- Disable access logs on `/ping` and exempt it from tight rate limits: each user sends ~5–12 `HEAD` requests per probed anchor (1 discarded warm-up + samples + refine).
- Keep HTTP/2 or HTTP/1.1 keep-alive enabled so the warm-up request reuses the TLS/TCP connection for 1-RTT timing.
- **Opaque response caveat:** Browser cross-origin `no-cors` responses are opaque (`status === 0`), so JS cannot detect `404`/`500` responses there — verify each endpoint returns `204` during deployment. In Node.js and same-origin fetches (non-opaque responses), non-2xx statuses automatically fail into `onFail(anchor, err, runDone, runTotal)` and `result.failures`.

### Caddy (`>= 2.8`)

```caddyfile
ping.iad.example.com {
  handle /ping {
    log_skip
    header Timing-Allow-Origin "*"
    header Cache-Control "no-store"
    respond 204
  }
  handle {
    respond 404
  }
}
```

### Nginx (`>= 1.25.1`)

> On older Nginx (`< 1.25.1`, e.g. Ubuntu 22.04 / Debian 12), remove `http2 on;` and use `listen 443 ssl http2;` / `listen [::]:443 ssl http2;`.

```nginx
server {
  listen 443 ssl;
  listen [::]:443 ssl;
  http2 on;
  server_name ping.iad.example.com;

  ssl_certificate     /etc/letsencrypt/live/ping.iad.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/ping.iad.example.com/privkey.pem;

  location = /ping {
    access_log off;
    add_header Timing-Allow-Origin "*" always;
    add_header Cache-Control "no-store" always;
    return 204;
  }

  location / {
    return 404;
  }
}
```

### Node.js

> Use HTTPS (via a reverse proxy or `node:https`) when serving browser pages — browsers block `http://` anchors from `https://` origins as mixed content.

```js
import http from 'node:http';

http.createServer((req, res) => {
  let pathname;
  try {
    ({ pathname } = new URL(req.url ?? '/', 'http://localhost'));
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (pathname === '/ping') {
    res.writeHead(204, {
      'Timing-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end();
    return;
  }
  res.writeHead(404).end();
}).listen(8080, '127.0.0.1');
```

## Content Security Policy (CSP) & Web Workers

- **`connect-src` (always required):** allow every anchor origin in `connect-src` in both worker and main-thread modes.
- **`worker-src` / `child-src`:** default `useWorker: true` runs HTTP probes inside an inline Blob Web Worker so UI/WebGL frames do not add jitter to wall-clock fallback RTTs. Permit `worker-src 'self' blob:` (keeping `'self'` so existing app/service workers still work; `child-src blob:` is the fallback for older browsers).
- **Strict `worker-src 'self'` or Trusted Types:** `locate()` automatically falls back to main-thread `fetch` on sync or async worker failures. Pass `useWorker: false` to avoid CSP console warnings and `securitypolicyviolation` / `report-to` reports altogether. When all anchors return `Timing-Allow-Origin: *`, `useWorker: false` has minimal accuracy impact because Resource Timing is already insulated from main-thread frame jitter.

## Custom transports (`measure`)

When `measure` is provided, anchor `url` fields are optional (though any `url` you still supply is validated) and no HTTP `fetch` or Web Worker is used. Note:
- `measure` is invoked multiple times per anchor (1 discarded warm-up + 4 samples, plus extra samples for nearby/refined anchors).
- Omitted `tao` normalizes to `false` on resulting `PingResult` objects; `tao: true` requires exact timing (built-in Resource Timing in browsers/Node).
- A failure on the warm-up call fails that anchor immediately; isolated failures on post-warmup samples are skipped (unless all fail), and `'refine'` errors stop refining that anchor silently.
- Returning a non-finite, `<= 0`, or `> 10_000_000` RTT (or non-boolean `tao`) rejects `locate()` immediately:

```ts
const result = await locate({
  anchors: myAnchors,
  async measure(anchor, signal) {
    const rttMs = await myCustomPing(anchor.id, signal);
    return { rttMs, tao: true };
  },
});
```

## VPN / Anti-Fraud & Interpreting `Estimate`

- **Never trust raw client-reported RTTs blindly:** a hostile client can fabricate a fast RTT to a nearby anchor without violating hard feasibility discs. Collect RTTs server-side or pair `checkClaim()` with IP/ASN risk signals.
- **`checkClaim()` vs `estimator.checkClaim()`:**
  - Top-level `checkClaim(claim, pings)` is a fast O(n) hard speed-of-light check and **never prunes** outliers (an empty `pings` array vacuously returns `feasible: true, pruned: []`).
  - `estimator.checkClaim(claim, pings)` honors `pruneOutliers` (default `true`): with `>= 6` pings it runs the estimator's outlier pruning first and reports dropped pings in `pruned`. Check `verdict.pruned.length > 0` alongside `verdict.ruledOut` if you want to alert on anomalous/tampered pings rather than silently absorbing them. If you already called `estimator.estimate(pings)`, pass `est.calibrated` to top-level `checkClaim()` to avoid solving twice.
- **Infeasible & sparse runs:**
  - Always check `est.feasible` (equivalent to `est.feasibleAreaKm2 > 0`). When `false`, pings contradict speed-of-light bounds, `overheadMs` and `inflation` are omitted, and `center`/`radiusKm` are a least-violating fallback — do **not** display them as a normal confidence region.
  - With `< 4` pings, `overheadMs` and `inflation` are not fitted and estimates are substantially wider/skewed.
- **Outlier pruning (`pruned`) & slow outliers:**
  - Consensus pruning (`>= 6` pings, up to 15% dropped) and early-reply/anycast pruning (`>= 8` pings, up to 10% dropped) list removed pings in `est.pruned`.
  - Slow detour outliers are not dropped; they are down-weighted via IRLS (`slowTolerance`), which inflates their calibrated `sigmaKm` (sometimes beyond Earth's diameter — normal for a heavily down-weighted sample).
- **`tao`, `toPingResult()`, and `onCoarseTimer`:**
  - `tao: true` marks exact Resource Timing (`responseStart - requestStart`). `toPingResult()` stores `tao` and `coarseMs` unchanged without altering `likelyKm`/`sigmaKm` — only `estimate()` uses them during calibration.
  - When quantized wall-clock timers (`10`, `20`, or `100` ms, e.g. Firefox `resistFingerprinting`) are detected, `onCoarseTimer(quantumMs)` fires on each step-up, noise floors widen automatically, and `result.coarseTimerMs` is set even when `estimate === null`.

## Prior file formats (`NetworkFile` & `PeopleFile`)

Both optional priors are plain JSON objects generated by [`scripts/build-network.mjs`](https://github.com/GBerghoff/roughly-here/blob/main/scripts/build-network.mjs) and [`scripts/build-people.mjs`](https://github.com/GBerghoff/roughly-here/blob/main/scripts/build-people.mjs) in the GitHub repository (not bundled in the npm package):

- **`NetworkFile`** (`createNetwork(file)`):
  - `grid.bits` / `landGrid.bits`: **base64** LSB-first bitset ordered **south-to-north**, west-to-east (`row = floor((lat + 90) / step)`, `col = floor((lon + 180) / step)`, bit index `row * cols + col`). `grid` backs `isLand()`; optional `landGrid` overrides land checks strictly for overland routing.
  - `nodeLat` / `nodeLon`: coordinates in `[-90, 90]` / `[-180, 180]`.
  - `nodeHub`: land hub index (`0..hubNode.length - 1`) for shore nodes, or `-1` for submarine junctions.
  - `hubAdj`: **base64** LSB-first bitset for the strict upper triangle of hub pairs `(a < b)` at bit `k = a * H - a * (a + 1) / 2 + (b - a - 1)`, length `>= ceil(H * (H - 1) / 16)` bytes.
  - `edges`: flat 5-tuples `[nodeA, nodeB, km, cableIndex, lineIndex]`.
  - `routesFrom()` returns `null` when an origin is offshore or the best mapped route exceeds `1.95x` great-circle distance, and clamps `route.km >= directKm`.
- **`PeopleFile`** (`decodePeople(file)`):
  - `data`: **base64** byte raster (`0..255`) ordered **north-to-south** (row 0 at north pole), capped at `16,777,216` cells.
  - `encoding`: defaults to `'raw'`. Under `'rle0'`, each `0` byte is followed by a 1-byte unsigned run length (`0..255`) representing that many consecutive zeros.

## API Reference

- **`locate(options): Promise<LocateResult>`** — Probes caller-supplied anchors (inline Blob Web Worker in browsers by default; auto-fallback to main thread on CSP failure) and returns `{ estimate, pings, failed, failures, measuredCount, coarseTimerMs? }`. Supports `strategy` (`'staged' | 'all' | 'auto'`), `timeoutMs` (max `300000`), `concurrency` (max `64`), `redirect` (`'follow' | 'error'`, default `'follow'`), `signal`, `seed`, `fetch`, `measure`, `useWorker`, `estimator`, and callbacks (`onStage`, `onPing`, `onUpdate`, `onProgress`, `onFail`, `onCoarseTimer`). `onFail(anchor, err, runDone, runTotal)` reports decremented totals so progress bars never stall; `runDone` and `runTotal` are `undefined` during `'refine'`.
- **`estimate(pings, options?): Estimate`** — Stateless solver returning `{ center, peakLogL, radiusKm, nearestCity, nearestCityKm, feasibleAreaKm2, feasible, overheadMs?, inflation?, calibrated, pruned }`. Input arrays and objects are never mutated; throws `RangeError` on empty `pings`. `overheadMs` and `inflation` are omitted when `< 4` pings or `!feasible`.
- **`createEstimator(options?): Estimator`** — Isolated instance exposing `estimate()`, `checkClaim()`, and `warm()`.
- **`checkClaim(claim, pings): ClaimCheck`** — O(n) check against every ping's speed-of-light disc (`Math.min(MAX_SURFACE_KM, rtt / 2 * 205.2 + uncertaintyKm)`), returning `{ claim, feasible, ruledOut, excessKm, tightestViolation, pruned }`.
- **`toPingResult(anchor, rttMs, options?): PingResult`** — Converts a raw RTT measurement into bounded distance inputs.
- **`logLikelihood(point, pings): number`** — Raw Gaussian log-likelihood at `point`, `-Infinity` outside any hard disc, or `0` when `pings` is empty.
- **`createNetwork(file)` / `decodePeople(file)`** — Validated helpers for optional land/cable routing graphs and population priors (require global `atob()`).
- **`haversineKm(a, b)` / `compassDirection(from, to)`** — Validated great-circle distance and 8-point bearing helpers (`CompassDirection`: `'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW'`; degenerate inputs: identical points return `'N'`, exact antipodes return `'E'`).
- **`CITIES`** — Frozen built-in list of 795 major reference cities using full English country names (e.g. `'United States'`; compiled in-repo for nearest-city labeling with no ODbL/third-party server data bundled).
- **Constants:** `EARTH_RADIUS_KM` (`6371`), `MAX_SURFACE_KM`, `FIBRE_KM_PER_MS` (`200`), `MAX_FIBRE_KM_PER_MS` (`205.2`).

## Accuracy & Limitations

- Light in SMF-28 optical fiber travels at ~204 km/ms (`MAX_FIBRE_KM_PER_MS = 205.2` with ellipsoid margin). Each round-trip time defines a hard upper bound on great-circle distance.
- Typical broadband accuracy with well-distributed unicast anchors is **~50–250 km**.
- VPNs resolve to the exit node, Starlink to the ground station, and mobile networks to the carrier PGW/exit.
- Validation bounds: `anchors.length <= 2000`, `pings.length <= 2000`, `0 < rttMs <= 10_000_000`, `0 <= uncertaintyKm <= 25_000`, `1 <= timeoutMs <= 300_000`, integer `1 <= concurrency <= 64`, trimmed non-empty `anchor.id`. Invalid inputs throw `TypeError` (wrong type) or `RangeError` (invalid bounds), or reject in `locate()`.

## Privacy & Security

`@gberghoff/roughlyhere` makes no calls to analytics, IP geolocation APIs, or bundled hosts. In `locate()`, requests are sent to the `anchors` you provide with `credentials: 'omit'` and `referrerPolicy: 'no-referrer'` (`redirect: 'follow'` by default for cross-origin browser `no-cors` compatibility; a 3xx redirect from a supplied anchor could contact another host). In Node.js/server environments, pass `redirect: 'error'` and never pass untrusted user-supplied anchor URLs without an allowlist or custom `fetch` (SSRF protection).

## License

MIT © [Gage Berghoff](https://github.com/GBerghoff)

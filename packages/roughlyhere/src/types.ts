/** Geographic coordinate in decimal degrees (north and east positive). */
export interface LatLon {
  lat: number;
  lon: number;
}

/** 8-point cardinal/intercardinal compass direction. */
export type CompassDirection = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';

/** Named reference city used for nearest-city labeling. */
export interface City extends LatLon {
  name: string;
  /** Country or region label. Built-in `CITIES` uses full English names (e.g. `"United States"`). */
  country: string;
}

/** Server anchor definition used for offline estimation. */
export interface Anchor extends LatLon {
  /** Unique anchor identifier (non-empty string without leading/trailing whitespace, e.g. "iad", "fra"). */
  id: string;
  /** Human-readable city name (defaults to `id` when omitted). */
  city?: string | undefined;
  /** Country or region label (defaults to `""` when omitted). Built-in `CITIES` uses full English names. */
  country?: string | undefined;
  /** Optional HTTP(S) endpoint URL used by `locate()`. */
  url?: string | undefined;
  /**
   * Optional operator/provider label used to prefer distinct providers when multiple anchors
   * sit within 60 km of each other, and to prioritize major cloud hosts during scouting (`> 24` anchors).
   */
  provider?: string | undefined;
  /**
   * Spatial uncertainty radius (km) added to the hard speed-of-light bound (defaults to `0`, max `25000`).
   * Typical values: `5-15` for a single VPS in a known city, `25-50` for a multi-AZ cloud region.
   */
  uncertaintyKm?: number | undefined;
  /**
   * Distinguishes caller-owned anchors (`"own"`) from shared/public anchors (`"public"`).
   * Under `strategy: "auto"`, omitted `kind` is treated as `"public"`.
   */
  kind?: 'public' | 'own' | undefined;
  /**
   * Approximate number of network round trips per timed request.
   * Defaults to 1. Only affects likely distance; the physical hard bound always assumes 1.
   */
  roundTrips?: number | undefined;
}

/** Server anchor definition with a required endpoint URL for HTTP probing via `locate()`. */
export interface LocateAnchor extends Anchor {
  url: string;
}

/** Raw latency measurement input accepted by `estimate()`, `checkClaim()`, and `logLikelihood()`. */
export interface PingInput {
  anchor: Anchor;
  /** Measured round-trip time in milliseconds (must be finite, `> 0`, and `<= 10000000`). */
  rttMs: number;
  /**
   * True when RTT came from exact Resource Timing (`responseStart - requestStart`).
   * Cross-origin browsers require `Timing-Allow-Origin`; Node.js and same-origin fetches report it automatically.
   */
  tao?: boolean | undefined;
  /** Optional timing noise floor (ms) when browser timer coarsening is detected. */
  coarseMs?: number | undefined;
}

/** Anchor after defaults have been filled (`city` and `country` are always present strings). */
export interface NormalizedAnchor extends Anchor {
  city: string;
  country: string;
}

/** Calibrated or uncalibrated ping measurement with physical distance bounds. */
export interface PingResult {
  anchor: NormalizedAnchor;
  /** Measured round-trip time in milliseconds (must be finite, `> 0`, and `<= 10000000`). */
  rttMs: number;
  /** Hard physical upper bound: the client cannot lie further than this (km). */
  maxKm: number;
  /** Most likely great-circle distance after overhead and route inflation (km). */
  likelyKm: number;
  /** One-sigma uncertainty around `likelyKm` (km). */
  sigmaKm: number;
  /**
   * True when RTT came from exact Resource Timing (`responseStart - requestStart`).
   * Cross-origin browsers require `Timing-Allow-Origin`; Node.js and same-origin fetches report it automatically.
   */
  tao?: boolean | undefined;
  /** Optional timing noise floor (ms) when browser timer coarsening is detected. */
  coarseMs?: number | undefined;
}

/** Output of the joint location, local-delay, and route-inflation solver. */
export interface Estimate {
  /** Highest-likelihood feasible point (or MAP point when priors are enabled; least-violating point if infeasible). */
  center: LatLon;
  /** Raw log-likelihood at the MLE peak (used for normalized confidence contours). */
  peakLogL: number;
  /**
   * Approximate 68% 2D confidence radius around `center` (km).
   * When `feasible === false` (`feasibleAreaKm2 === 0`), `center` and `radiusKm` are a least-violating
   * fallback and should not be shown as a normal confidence region.
   */
  radiusKm: number;
  /** Nearest reference city to `center` (empty name/country when `cities` is empty). */
  nearestCity: City;
  /** Great-circle distance from `center` to `nearestCity` (km). */
  nearestCityKm: number;
  /** Surface area of the hard-feasible intersection region (km^2; `0` when infeasible). */
  feasibleAreaKm2: number;
  /** True when at least one point on Earth satisfies every calibrated ping's hard speed-of-light bound. */
  feasible: boolean;
  /** Fitted fixed connection delay / last-mile overhead in ms (omitted with `< 4` pings or when infeasible). */
  overheadMs?: number | undefined;
  /** Fitted route-length inflation multiplier (omitted with `< 4` pings or when infeasible). */
  inflation?: number | undefined;
  /** Copy of input pings with calibrated `likelyKm` and `sigmaKm` (omits pruned outliers). */
  calibrated: PingResult[];
  /** Input pings dropped by outlier pruning (`[]` when none were pruned). */
  pruned: PingResult[];
}

/** Details for the single anchor disc most strongly violated by a claimed location. */
export interface ClaimViolation {
  anchor: NormalizedAnchor;
  rttMs: number;
  distanceKm: number;
  maxKm: number;
  excessKm: number;
}

/** Result of checking whether a claimed location obeys every ping's speed-of-light bound. */
export interface ClaimCheck {
  claim: LatLon;
  /** True when the claim lies inside every checked anchor's hard speed-of-light disc. */
  feasible: boolean;
  /** Convenience inverse of `feasible`. */
  ruledOut: boolean;
  /** Distance outside the tightest violated disc in km (`0` when feasible). */
  excessKm: number;
  /** Most severely violated anchor disc, or `null` when feasible. */
  tightestViolation: ClaimViolation | null;
  /** Pings dropped by outlier pruning (populated by `estimator.checkClaim()`; always `[]` from top-level `checkClaim()`). */
  pruned: PingResult[];
}

/** Anchor failure entry including the underlying error reason. */
export interface ProbeFailure {
  anchor: NormalizedAnchor;
  error: Error;
}

/** Measurement stage emitted during `locate()`. */
export type ProbeStage = 'scouts' | 'nearby' | 'refine';

/** Structured RTT sample returned by a custom `measure` callback. */
export interface MeasureResult {
  /** Measured round-trip time in milliseconds (must be finite, `> 0`, and `<= 10000000`). */
  rttMs: number;
  /** True for exact timing; omitted values normalize to `false` on resulting `PingResult`. */
  tao?: boolean | undefined;
}

/**
 * Custom RTT timer callback allowing non-HTTP transports (e.g. WebRTC, WebSockets, ICMP).
 * Called multiple times per anchor (1 discarded warm-up + 4 samples + up to 3 extra near + 4 refine).
 */
export type MeasureFn = (
  anchor: NormalizedAnchor,
  signal: AbortSignal,
) => number | MeasureResult | Promise<number | MeasureResult>;

/** Tuning weights for the optional priors, outlier resistance, and cable-routing model. */
export interface EstimatorTuning {
  /** Log-likelihood bonus favoring land over open sea (default 1). */
  landBonus: number;
  /** Log-likelihood bonus favoring populated areas from `people` grid (default 1.5). */
  peopleBonus: number;
  /** Strength of robust outlier down-weighting; `0` disables (default 1). */
  slowTolerance: number;
  /** Extra route circuity fraction over the first 3,000 km (default 0.2). */
  nearExtra: number;
  /** Weight applied to submarine-cable detour lengths from `network` (`0` disables, default 1). */
  cableRouting: number;
}

/**
 * Serialized land and submarine-cable routing graph accepted by `createNetwork()`.
 *
 * Bitset layout:
 * - `grid.bits` and `landGrid.bits`: base64-encoded LSB-first bitset ordered **south-to-north**, west-to-east
 *   (`row = floor((lat + 90) / step)`, `col = floor((lon + 180) / step)`, bit index `row * cols + col`).
 *   `grid` backs `isLand()`; `landGrid` (optional) overrides land checks strictly for overland routing.
 * - `nodeHub`: land hub index (`0..hubNode.length - 1`) for shore nodes, or `-1` for submarine junctions.
 * - `hubAdj`: base64-encoded LSB-first bitset for the strict upper triangle of hub pairs `(a < b)` at bit
 *   `k = a * H - a * (a + 1) / 2 + (b - a - 1)`, length `>= ceil(H * (H - 1) / 16)` bytes.
 * - `edges`: flat 5-tuples `[nodeA, nodeB, km, cableIndex, lineIndex]`.
 */
export interface NetworkFile {
  cableCount: number;
  grid: { step: number; cols: number; rows: number; bits: string };
  /** Optional unwidened land raster used strictly for overland routing (same south-to-north LSB-first encoding). */
  landGrid?: { step: number; cols: number; rows: number; bits: string } | undefined;
  nodeLat: number[];
  nodeLon: number[];
  /** Land hub index for shore nodes, or `-1` for junctions at sea. */
  nodeHub: number[];
  hubNode: number[];
  hubAdj: string;
  /** Flat 5-tuples `[nodeA, nodeB, km, cableIndex, lineIndex]`. */
  edges: number[];
}

/** One land or submarine-cable segment along a computed route. */
export interface RouteHop {
  kind: 'land' | 'cable';
  from: LatLon;
  to: LatLon;
  km: number;
  cable?: number | undefined;
  line?: number | undefined;
  reverse?: boolean | undefined;
}

/** Routed path estimate between two coordinates. */
export interface Route {
  km: number;
  directKm: number;
  hops: RouteHop[];
}

/** Queryable land mask and submarine-cable routing graph. */
export interface Network {
  isLand(lat: number, lon: number): boolean;
  routesFrom(origin: LatLon, targets: LatLon[]): (Route | null)[];
}

/**
 * Serialized population/built-up raster accepted by `decodePeople()`.
 * Base64-encoded byte values `0..255` ordered **north-to-south** (row 0 at north pole), capped at `16777216` cells.
 * `encoding` defaults to `'raw'`. Under `'rle0'`, each `0` byte is followed by a 1-byte unsigned run length (`0..255`)
 * representing that many consecutive zeros.
 */
export interface PeopleFile {
  w: number;
  h: number;
  encoding?: 'raw' | 'rle0' | undefined;
  data: string;
}

/** Decoded population/built-up prior raster (`0..255` per cell, row 0 at north pole). */
export interface PeopleGrid {
  w: number;
  h: number;
  data: Uint8Array;
}

/** Options for creating an isolated, stateless estimator instance. */
export interface EstimatorOptions {
  /** Optional land/cable routing graph (created via `createNetwork()`). */
  network?: Network | null | undefined;
  /** Optional population prior raster (decoded via `decodePeople()`). */
  people?: PeopleGrid | null | undefined;
  /** Reference cities for nearest-city labeling (defaults to built-in `CITIES`). */
  cities?: readonly City[] | undefined;
  /** Partial overrides for solver tuning parameters. */
  tuning?: { [K in keyof EstimatorTuning]?: EstimatorTuning[K] | undefined } | undefined;
  /** Whether to run consensus and anycast outlier pruning (default `true`). */
  pruneOutliers?: boolean | undefined;
}

/** Isolated estimator bound to a fixed set of priors, cities, and tuning weights. */
export interface Estimator {
  estimate(pings: readonly (PingInput | PingResult)[]): Estimate;
  /**
   * Checks whether `claim` satisfies speed-of-light bounds.
   * When `pruneOutliers` is enabled (default) and `pings.length >= 6`, runs outlier pruning with this
   * estimator's configuration and exposes dropped pings in `pruned`. If you already called `estimate()`,
   * pass `est.calibrated` directly to top-level `checkClaim()` to avoid solving twice.
   */
  checkClaim(claim: LatLon, pings: readonly (PingInput | PingResult)[]): ClaimCheck;
  /** Precomputes the coarse land/population prior grid ahead of the first `estimate()` call. */
  warm(): void;
}

/** Shared options passed to `locate()`. Caller must supply their own `anchors`. */
export interface LocateBaseOptions {
  /** Optional prior measurements to accumulate onto (retaining fastest RTT per anchor). */
  seed?: readonly (PingInput | PingResult)[] | undefined;
  /**
   * Scheduling strategy:
   * - `"staged"` (default): probe all anchors when `<= 24`, otherwise `'scouts'` -> `'nearby'` -> `'refine'`.
   *   Seeded runs with `>= 4` pings skip `'scouts'` and enter `'nearby'` directly even when `<= 24` anchors.
   * - `"all"`: probe every anchor (`'scouts'` -> `'refine'`).
   * - `"auto"`: always probe `kind === "own"` anchors plus staged `"public"` anchors (omitted `kind` is treated as `"public"`).
   */
  strategy?: 'auto' | 'staged' | 'all' | undefined;
  /** Per-request timeout in ms (default 6000, max 300000). */
  timeoutMs?: number | undefined;
  /** Max concurrent anchor probes during discovery rounds (default 6, max 64). */
  concurrency?: number | undefined;
  /** HTTP redirect handling for built-in fetch probes (default `'follow'`; note browsers reject `'error'` with cross-origin `no-cors`). */
  redirect?: 'error' | 'follow' | undefined;
  /** Optional AbortSignal to cancel probing; rejects with `signal.reason` (default `DOMException` `'AbortError'`). */
  signal?: AbortSignal | undefined;
  /**
   * Run HTTP probes inside an inline Blob Web Worker when supported (default `true`).
   * Keeps wall-clock timing off the UI thread; falls back to main-thread `fetch` if blocked by CSP or Trusted Types.
   */
  useWorker?: boolean | undefined;
  /** Optional custom fetch implementation (runs on current thread when provided). */
  fetch?: typeof globalThis.fetch | undefined;
  /** Optional isolated estimator configuration used for interim and final solves. */
  estimator?: EstimatorOptions | undefined;
  /**
   * Called once when an anchor replies for the first time.
   * `runDone` is the 1-based count of non-failed anchors finished in discovery; `runTotal` is the
   * planned anchor count (decremented when an anchor fails). Both are `undefined` during `'refine'`.
   */
  onPing?: ((result: PingResult, all: PingResult[], interim: Estimate, runDone?: number, runTotal?: number) => void) | undefined;
  /**
   * Called when an already-measured anchor reports a faster RTT.
   * `runDone` and `runTotal` are populated during discovery and `undefined` during `'refine'`.
   */
  onUpdate?: ((result: PingResult, all: PingResult[], interim: Estimate, runDone?: number, runTotal?: number) => void) | undefined;
  /**
   * Called when an anchor fails, times out, or returns a non-2xx non-opaque HTTP status.
   * Includes current `runDone` and decremented `runTotal` so progress bars never stall on trailing failures.
   */
  onFail?: ((anchor: NormalizedAnchor, error: Error, runDone: number, runTotal: number) => void) | undefined;
  /** Called when a seeded anchor answers no faster than its prior best. */
  onProgress?: ((runDone: number, runTotal: number) => void) | undefined;
  /** Called when probing transitions into a new stage (`'scouts'`, `'nearby'`, or `'refine'`). */
  onStage?: ((stage: ProbeStage) => void) | undefined;
  /**
   * Called when quantized browser timers (`10`, `20`, or `100` ms, e.g. Firefox RFP) are detected.
   * Fires each time a coarser quantum is observed during the run.
   */
  onCoarseTimer?: ((quantumMs: number) => void) | undefined;
}

/** Options passed to `locate()`. Anchors require `url` unless a custom `measure` callback is supplied. */
export type LocateOptions =
  | (LocateBaseOptions & {
      /** Non-empty list of HTTP(S) server anchors with required `url`. */
      anchors: readonly LocateAnchor[];
      measure?: undefined;
    })
  | (LocateBaseOptions & {
      /** Non-empty list of server anchors (`url` is optional when `measure` is provided). */
      anchors: readonly Anchor[];
      /** Custom RTT timer function (bypasses HTTP fetch and Web Worker). */
      measure: MeasureFn;
    });

/** Final output resolved by `locate()`. */
export interface LocateResult {
  /** Final location estimate, or `null` if no anchors replied (and no `seed` was supplied). */
  estimate: Estimate | null;
  /** All successful ping results (minimum RTT retained per anchor, including any prior `seed`). */
  pings: PingResult[];
  /** Anchors that failed, errored, timed out, or returned a non-2xx non-opaque HTTP status. */
  failed: NormalizedAnchor[];
  /** Detailed failure entries paired with each anchor's `Error` reason. */
  failures: ProbeFailure[];
  /** Count of anchors that answered in this run (`0` if all failed, even when `seed` yields an `estimate`). */
  measuredCount: number;
  /** Detected browser timer coarsening quantum in ms (populated even when `estimate === null`). */
  coarseTimerMs?: number | undefined;
}

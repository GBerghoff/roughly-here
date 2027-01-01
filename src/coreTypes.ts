// Core runtime-agnostic contracts shared by the web app and headless SDK (no Three.js or DOM imports).

export interface LatLon {
  lat: number; // degrees, north positive
  lon: number; // degrees, east positive
}

export interface City extends LatLon {
  name: string;
  country: string;
}

/** A server we time (real public endpoints in live mode, simulated in ?sim mode). */
export interface Anchor extends LatLon {
  id: string; // e.g. "fra"
  city: string;
  country: string;
  /** Live mode only: the URL the browser times. */
  url?: string;
  /** Who runs it, e.g. "aws", "oracle", "vultr", "own". */
  provider?: string;
  /** How far the real machine may be from lat/lon, km. Added to the hard limit so it stays true. */
  uncertaintyKm?: number;
  kind?: 'public' | 'own';
  /**
   * How many network round trips one timed request costs. 1 when the server keeps the connection
   * open; about 3 when it opens a new one every time. Only used for the likely distance: the hard
   * limit always assumes 1, so it can never be wrong.
   */
  roundTrips?: number;
}

export interface PingResult {
  anchor: Anchor;
  /** Measured round-trip time in ms (minimum of several samples). */
  rttMs: number;
  /** Hard physical limit: the visitor cannot be further than this. rtt/2 * MAX_FIBRE_KM_PER_MS + uncertaintyKm. */
  maxKm: number;
  /** Most likely distance, after allowing for indirect routes and last-mile delay. Always <= maxKm. */
  likelyKm: number;
  /** Spread (one standard deviation) around likelyKm, in km. */
  sigmaKm: number;
  /** True when RTT came from exact Timing-Allow-Origin resource timing, false for wall-clock fallback. */
  tao?: boolean;
  /** Extra timing noise floor (ms) added when browser timer coarsening is detected. */
  coarseMs?: number;
}

/**
 * THE LIKELIHOOD MODEL (estimator in TypeScript and heat shader in GLSL must agree):
 *   d_i      = great-circle distance from a candidate point to anchor i
 *   feasible = d_i <= maxKm_i for every i
 *   logL     = -0.5 * sum_i ((d_i - likelyKm_i) / sigmaKm_i)^2
 *   confidence at a point = feasible ? exp(logL - peakLogL) : 0     (0..1)
 */
export interface Estimate {
  /** Highest-likelihood feasible point. */
  center: LatLon;
  /** logL at center; the heat shader subtracts this to normalise confidence to 0..1. */
  peakLogL: number;
  /** Radius in km of the ~68% 2D confidence region around center. */
  radiusKm: number;
  nearestCity: City;
  /** Distance from center to nearestCity in km. */
  nearestCityKm: number;
  /** Area of the hard-feasible region in square km. */
  feasibleAreaKm2: number;
  /** True when at least one point on Earth satisfies every calibrated ping's hard speed-of-light bound. */
  feasible: boolean;
  /** Fitted fixed connection delay of the visitor's own connection, ms (absent with too few results to fit). */
  overheadMs?: number;
  /** Fitted route inflation: how much longer real routes are than a straight line. */
  inflation?: number;
  /** Copy of the input results with likelyKm/sigmaKm updated for the fitted model (inputs are never mutated); may omit pruned speed-of-light outliers. */
  calibrated: PingResult[];
  /** Input pings dropped by outlier pruning (`[]` when none were pruned). */
  pruned: PingResult[];
}

export interface VpnVerdict {
  claim: City;
  /** True when the claimed city lies outside at least one hard disc. */
  ruledOut: boolean;
  /** How far outside the tightest violated disc the claim is, km (0 if not ruled out). */
  excessKm: number;
}

export interface SimulationRun {
  cancel(): void;
}

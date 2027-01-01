import { toPingResult as coreToPingResult } from '../../../src/estimator/index';
import { MAX_SURFACE_KM } from '../../../src/geoMath';
import type { Anchor as CoreAnchor, PingResult as CorePingResult } from '../../../src/coreTypes';
import type { Anchor, City, EstimatorTuning, LatLon, Network, PeopleGrid, PingInput, PingResult } from './types';

const MAX_PINGS = 2_000;
const MAX_ANCHORS = MAX_PINGS;
const MAX_RTT_MS = 10_000_000;
const MAX_UNCERTAINTY_KM = 25_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_CONCURRENCY = 64;
const MIN_SIGMA_KM = 1e-3;
const MIN_SLOW_TOLERANCE = 1e-3;
const MAX_TUNING_VALUE = 1_000;

function assertObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

function assertDenseArray(value: unknown, label: string): asserts value is unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array`);
  }
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) {
      throw new TypeError(`${label}[${i}] must not be a sparse array hole`);
    }
  }
}

export function validateLatLon(point: unknown, label = 'point'): LatLon {
  assertObject(point, label);
  const { lat, lon } = point;
  if (typeof lat !== 'number') {
    throw new TypeError(`${label}.lat must be a number`);
  }
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new RangeError(`${label}.lat must be a finite number between -90 and 90`);
  }
  if (typeof lon !== 'number') {
    throw new TypeError(`${label}.lon must be a number`);
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new RangeError(`${label}.lon must be a finite number between -180 and 180`);
  }
  return { lat, lon };
}

export function normalizeCities(cities: readonly City[]): City[] {
  assertDenseArray(cities, 'cities');
  const out: City[] = [];
  for (let i = 0; i < cities.length; i++) {
    const city = cities[i] as City;
    const coords = validateLatLon(city, `cities[${i}]`);
    if (typeof city.name !== 'string') {
      throw new TypeError(`cities[${i}].name must be a string`);
    }
    if (typeof city.country !== 'string') {
      throw new TypeError(`cities[${i}].country must be a string`);
    }
    out.push({ name: city.name, country: city.country, lat: coords.lat, lon: coords.lon });
  }
  return out;
}

export function validateTuning(
  tuning: { [K in keyof EstimatorTuning]?: EstimatorTuning[K] | undefined },
): Partial<EstimatorTuning> {
  assertObject(tuning, 'tuning');
  const keys: (keyof EstimatorTuning)[] = ['landBonus', 'peopleBonus', 'slowTolerance', 'nearExtra', 'cableRouting'];
  const out: Partial<EstimatorTuning> = {};
  for (const key of keys) {
    const val = tuning[key];
    if (val === undefined) continue;
    if (typeof val !== 'number') {
      throw new TypeError(`tuning.${key} must be a number`);
    }
    if (!Number.isFinite(val) || val < 0 || val > MAX_TUNING_VALUE) {
      throw new RangeError(`tuning.${key} must be a finite number between 0 and ${MAX_TUNING_VALUE}`);
    }
    if (key === 'slowTolerance' && val > 0 && val < MIN_SLOW_TOLERANCE) {
      throw new RangeError(`tuning.slowTolerance must be 0 or between ${MIN_SLOW_TOLERANCE} and ${MAX_TUNING_VALUE}`);
    }
    out[key] = val;
  }
  return out;
}

export function validateNetwork(value: unknown): Network {
  assertObject(value, 'options.network');
  if (typeof value.isLand !== 'function' || typeof value.routesFrom !== 'function') {
    throw new TypeError('options.network must implement isLand() and routesFrom()');
  }
  return value as unknown as Network;
}

export function validatePeople(value: unknown): PeopleGrid {
  assertObject(value, 'options.people');
  const { w, h, data } = value;
  if (typeof w !== 'number' || typeof h !== 'number' || !(data instanceof Uint8Array)) {
    throw new TypeError('options.people must have numeric w/h and Uint8Array data');
  }
  if (!Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0) {
    throw new RangeError('options.people dimensions must be positive integers');
  }
  const expected = w * h;
  if (!Number.isSafeInteger(expected) || data.length < expected) {
    throw new RangeError('options.people data length is smaller than w * h');
  }
  return { w, h, data };
}

export function normalizeAnchor(input: unknown, label: string, requireUrl: boolean): CoreAnchor {
  assertObject(input, label);
  const id = input.id;
  if (typeof id !== 'string') {
    throw new TypeError(`${label}.id must be a string`);
  }
  if (id.length === 0 || id.trim() !== id) {
    throw new RangeError(`${label}.id must be a non-empty string without leading or trailing whitespace`);
  }
  const { lat, lon } = validateLatLon(input, label);

  let url: string | undefined;
  if (input.url !== undefined) {
    if (typeof input.url !== 'string') {
      throw new TypeError(`${label}.url must be a string`);
    }
    if (requireUrl || input.url.length > 0) {
      if (typeof URL !== 'function') {
        throw new Error('Anchor URL validation requires global URL in this runtime');
      }
      let parsed: URL;
      try {
        parsed = new URL(input.url);
      } catch {
        throw new RangeError(`${label}.url must be a valid http:// or https:// URL`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new RangeError(`${label}.url must use http: or https: protocol`);
      }
      if (parsed.username || parsed.password) {
        throw new RangeError(`${label}.url must not contain embedded credentials`);
      }
      parsed.hash = '';
      url = parsed.href;
    }
  } else if (requireUrl) {
    throw new RangeError(`${label}.url is required unless a custom measure function is provided`);
  }

  let uncertaintyKm: number | undefined;
  if (input.uncertaintyKm !== undefined) {
    if (typeof input.uncertaintyKm !== 'number') {
      throw new TypeError(`${label}.uncertaintyKm must be a number`);
    }
    if (!Number.isFinite(input.uncertaintyKm) || input.uncertaintyKm < 0 || input.uncertaintyKm > MAX_UNCERTAINTY_KM) {
      throw new RangeError(`${label}.uncertaintyKm must be a finite number between 0 and ${MAX_UNCERTAINTY_KM}`);
    }
    uncertaintyKm = input.uncertaintyKm;
  }

  let roundTrips: number | undefined;
  if (input.roundTrips !== undefined) {
    if (typeof input.roundTrips !== 'number') {
      throw new TypeError(`${label}.roundTrips must be a number`);
    }
    if (!Number.isFinite(input.roundTrips) || input.roundTrips < 1) {
      throw new RangeError(`${label}.roundTrips must be a finite number >= 1`);
    }
    roundTrips = input.roundTrips;
  }

  if (input.kind !== undefined) {
    if (typeof input.kind !== 'string') {
      throw new TypeError(`${label}.kind must be "public" or "own"`);
    }
    if (input.kind !== 'public' && input.kind !== 'own') {
      throw new RangeError(`${label}.kind must be "public" or "own"`);
    }
  }

  if (input.city !== undefined && typeof input.city !== 'string') {
    throw new TypeError(`${label}.city must be a string`);
  }
  if (input.country !== undefined && typeof input.country !== 'string') {
    throw new TypeError(`${label}.country must be a string`);
  }
  if (input.provider !== undefined && typeof input.provider !== 'string') {
    throw new TypeError(`${label}.provider must be a string`);
  }

  const normalized: CoreAnchor = {
    id,
    city: input.city ?? id,
    country: input.country ?? '',
    lat,
    lon,
  };
  if (url !== undefined) normalized.url = url;
  if (input.provider !== undefined) normalized.provider = input.provider;
  if (uncertaintyKm !== undefined) normalized.uncertaintyKm = uncertaintyKm;
  if (input.kind !== undefined) normalized.kind = input.kind;
  if (roundTrips !== undefined) normalized.roundTrips = roundTrips;
  return normalized;
}

export function normalizeAnchors(anchors: readonly Anchor[], requireUrl: boolean): CoreAnchor[] {
  assertDenseArray(anchors, 'anchors');
  if (anchors.length === 0) {
    throw new RangeError('anchors must be a non-empty array');
  }
  if (anchors.length > MAX_ANCHORS) {
    throw new RangeError(`anchors length (${anchors.length}) exceeds maximum (${MAX_ANCHORS})`);
  }
  const seen = new Set<string>();
  const out: CoreAnchor[] = [];
  for (let i = 0; i < anchors.length; i++) {
    const normalized = normalizeAnchor(anchors[i], `anchors[${i}]`, requireUrl);
    if (seen.has(normalized.id)) {
      throw new RangeError(`Duplicate anchor id "${normalized.id}"`);
    }
    seen.add(normalized.id);
    out.push(normalized);
  }
  return out;
}

export function normalizePing(input: unknown, index: number): CorePingResult {
  const label = `pings[${index}]`;
  assertObject(input, label);
  const anchor = normalizeAnchor(input.anchor, `${label}.anchor`, false);
  const rttMs = input.rttMs;
  if (typeof rttMs !== 'number') {
    throw new TypeError(`${label}.rttMs must be a number`);
  }
  if (!Number.isFinite(rttMs) || rttMs <= 0 || rttMs > MAX_RTT_MS) {
    throw new RangeError(`${label}.rttMs must be a finite number between 0 (exclusive) and ${MAX_RTT_MS}`);
  }
  if (input.tao !== undefined && typeof input.tao !== 'boolean') {
    throw new TypeError(`${label}.tao must be a boolean`);
  }
  if (input.coarseMs !== undefined) {
    if (typeof input.coarseMs !== 'number') {
      throw new TypeError(`${label}.coarseMs must be a number`);
    }
    if (!Number.isFinite(input.coarseMs) || input.coarseMs < 0 || input.coarseMs > MAX_RTT_MS) {
      throw new RangeError(`${label}.coarseMs must be a non-negative finite number`);
    }
  }

  const hasAnyBound = input.maxKm !== undefined || input.likelyKm !== undefined || input.sigmaKm !== undefined;
  if (hasAnyBound) {
    const { maxKm, likelyKm, sigmaKm } = input;
    if (typeof maxKm !== 'number' || typeof likelyKm !== 'number' || typeof sigmaKm !== 'number') {
      throw new TypeError(`${label} must provide all of maxKm, likelyKm, and sigmaKm as numbers when supplying bounds`);
    }
    if (!Number.isFinite(maxKm) || maxKm < 0 || maxKm > MAX_SURFACE_KM + MAX_UNCERTAINTY_KM) {
      throw new RangeError(`${label}.maxKm must be a finite number between 0 and ${Math.round(MAX_SURFACE_KM + MAX_UNCERTAINTY_KM)}`);
    }
    if (!Number.isFinite(likelyKm) || likelyKm < 0 || likelyKm > maxKm + 1e-6) {
      throw new RangeError(`${label}.likelyKm must be a finite number between 0 and maxKm`);
    }
    if (!Number.isFinite(sigmaKm) || sigmaKm < MIN_SIGMA_KM) {
      throw new RangeError(`${label}.sigmaKm must be a finite number >= ${MIN_SIGMA_KM}`);
    }
    const out: CorePingResult = { anchor, rttMs, maxKm, likelyKm, sigmaKm };
    if (input.tao !== undefined) out.tao = input.tao;
    if (input.coarseMs !== undefined && input.coarseMs > 0) out.coarseMs = input.coarseMs;
    return out;
  }

  return coreToPingResult(anchor, rttMs, input.tao, input.coarseMs);
}

export function normalizePings(pings: readonly (PingInput | PingResult)[], allowDuplicates = false): CorePingResult[] {
  assertDenseArray(pings, 'pings');
  if (pings.length > MAX_PINGS) {
    throw new RangeError(`pings length (${pings.length}) exceeds maximum (${MAX_PINGS})`);
  }
  const seen = allowDuplicates ? null : new Set<string>();
  const out: CorePingResult[] = [];
  for (let i = 0; i < pings.length; i++) {
    const normalized = normalizePing(pings[i], i);
    if (seen) {
      if (seen.has(normalized.anchor.id)) {
        throw new RangeError(`Duplicate ping anchor id "${normalized.anchor.id}"`);
      }
      seen.add(normalized.anchor.id);
    }
    out.push(normalized);
  }
  return out;
}

export function validateTimeoutMs(value: unknown): number {
  if (typeof value !== 'number') {
    throw new TypeError('options.timeoutMs must be a number');
  }
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new RangeError(`options.timeoutMs must be a finite number between 1 and ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

export function validateConcurrency(value: unknown): number {
  if (typeof value !== 'number') {
    throw new TypeError('options.concurrency must be a number');
  }
  if (!Number.isInteger(value) || value < 1 || value > MAX_CONCURRENCY) {
    throw new RangeError(`options.concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }
  return value;
}

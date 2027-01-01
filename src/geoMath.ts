// Runtime-agnostic geography math helpers (zero Three.js dependency).
import type { LatLon } from './coreTypes';

export const EARTH_RADIUS_KM = 6371;
/** Furthest two points on Earth can be apart: half the circumference, km. */
export const MAX_SURFACE_KM = Math.PI * EARTH_RADIUS_KM;
/** Nominal speed of light in optical fibre, km per millisecond (about 2/3 c). */
export const FIBRE_KM_PER_MS = 200;
/** Conservative physical upper bound: ITU-T G.652 SMF-28 (~204.19 km/ms) plus 0.5% WGS-84 ellipsoid margin. */
export const MAX_FIBRE_KM_PER_MS = 205.2;

const DEG = Math.PI / 180;

/** Great-circle distance in km. */
export function haversineKm(a: LatLon, b: LatLon): number {
  const dLat = (b.lat - a.lat) * DEG;
  const dLon = (b.lon - a.lon) * DEG;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * DEG) * Math.cos(b.lat * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(Math.max(0, s))));
}

/** Kilometres on the surface to an angle in radians at the Earth's centre. */
export function kmToRad(km: number): number {
  return km / EARTH_RADIUS_KM;
}

const COMPASS_8 = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

export type CompassDirection = (typeof COMPASS_8)[number];

/** 8-point compass direction from `from` towards `to` (e.g. 'SW'). */
export function compassDirection(from: LatLon, to: LatLon): CompassDirection {
  const lat1 = from.lat * DEG;
  const lat2 = to.lat * DEG;
  const dLon = (to.lon - from.lon) * DEG;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const deg = (Math.atan2(y, x) / DEG + 360) % 360;
  return COMPASS_8[Math.round(deg / 45) % 8];
}

/** Decodes a base64 string into bytes. Throws RangeError on invalid base64 input. */
export function decodeBase64(b64: string): Uint8Array {
  if (typeof b64 !== 'string') throw new TypeError('base64 input must be a string');
  if (typeof atob !== 'function') {
    throw new Error('Base64 decoding requires global atob() in this runtime');
  }
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new RangeError('Invalid base64 data');
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

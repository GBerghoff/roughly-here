// Shared geography helpers. EVERY module must use these so that positions agree.
import * as THREE from 'three';
import type { LatLon } from './coreTypes';

export * from './geoMath';

/** Radius of the globe sphere in scene units. */
export const GLOBE_RADIUS = 1;

const DEG = Math.PI / 180;

/**
 * Latitude/longitude in degrees to a point on a sphere of radius r.
 * Matches three.js SphereGeometry UVs with an equirectangular texture
 * (u = (lon + 180) / 360, v = (lat + 90) / 180), so textures and vectors agree.
 */
export function latLonToVec3(lat: number, lon: number, r: number = GLOBE_RADIUS, out = new THREE.Vector3()): THREE.Vector3 {
  const phi = (90 - lat) * DEG;
  const theta = (lon + 180) * DEG;
  return out.set(-r * Math.sin(phi) * Math.cos(theta), r * Math.cos(phi), r * Math.sin(phi) * Math.sin(theta));
}

export function vec3ToLatLon(v: THREE.Vector3): LatLon {
  const r = v.length();
  if (r === 0) return { lat: 0, lon: 0 };
  const lat = 90 - Math.acos(THREE.MathUtils.clamp(v.y / r, -1, 1)) / DEG;
  let lon = Math.atan2(v.z, -v.x) / DEG - 180;
  if (lon < -180) lon += 360;
  if (lon > 180) lon -= 360;
  return { lat, lon };
}

/** A closed circle on a sphere of the given radius around a unit direction vector. */
export function circleLoop(
  center: THREE.Vector3,
  angle: number,
  radius: number,
  segments: number,
  material: THREE.Material,
): THREE.LineLoop {
  const east = new THREE.Vector3(0, 1, 0).cross(center);
  if (east.lengthSq() < 1e-8) east.set(1, 0, 0);
  east.normalize();
  const north = new THREE.Vector3().crossVectors(center, east).normalize();
  const pos = new Float32Array(segments * 3);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  for (let i = 0; i < segments; i++) {
    const t = (i / segments) * Math.PI * 2;
    const ct = sin * Math.cos(t);
    const st = sin * Math.sin(t);
    pos[i * 3] = (center.x * cos + east.x * ct + north.x * st) * radius;
    pos[i * 3 + 1] = (center.y * cos + east.y * ct + north.y * st) * radius;
    pos[i * 3 + 2] = (center.z * cos + east.z * ct + north.z * st) * radius;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  return new THREE.LineLoop(geo, material);
}

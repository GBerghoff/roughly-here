// A routable picture of the internet's long-haul paths: undersea cables at sea, straight lines over land.
// Pure maths over public/data/network.json (built by scripts/build-network.mjs); no rendering, no fetching.
//
// It answers "how far does data plausibly travel between two places". That is an illustration, not a
// trace: a browser cannot see the real route. It is still far closer to the truth than a straight line
// across an ocean, which is what makes it useful to the estimator and worth drawing.
import { decodeBase64, EARTH_RADIUS_KM } from '../geoMath';
import type { LatLon } from '../coreTypes';
import { isOverLand } from './overland.js';

export interface NetworkFile {
  cableCount: number;
  grid: { step: number; cols: number; rows: number; bits: string };
  /** Unwidened land raster (with narrow straits open as water) used strictly for overland routing. */
  landGrid?: { step: number; cols: number; rows: number; bits: string };
  nodeLat: number[];
  nodeLon: number[];
  /** Land hub of a node that is ashore, -1 for a junction at sea. */
  nodeHub: number[];
  hubNode: number[];
  hubAdj: string;
  /** [nodeA, nodeB, km, cableIndex, lineIndex] per cable line. */
  edges: number[];
}

/** One leg of a route: a straight run over land, or one line of one cable. */
interface Hop {
  kind: 'land' | 'cable';
  from: LatLon;
  to: LatLon;
  km: number;
  /** For cable legs: indexes into cables.json, and whether the line is travelled end to start. */
  cable?: number;
  line?: number;
  reverse?: boolean;
}

export interface Route {
  /** Length of the path found, km. Never shorter than directKm. */
  km: number;
  /** Great-circle distance between the two ends, km. */
  directKm: number;
  /** Legs in order from the origin to the target. */
  hops: Hop[];
}

export interface Network {
  /** True on land or within about 50 km of a coast. */
  isLand(lat: number, lon: number): boolean;
  /** Routes from one origin to many targets. An entry is null when no believable path is known (an origin at sea, a cable missing from the map). */
  routesFrom(origin: LatLon, targets: LatLon[]): (Route | null)[];
}

const DEG = Math.PI / 180;
/** Realistic terrestrial fiber circuity factor applied when choosing between land vs submarine paths. */
const LAND_COST_MULT = 1.22;
/**
 * The cable map is incomplete. A path much longer than the straight line usually means the real
 * cable is simply missing from it, so such a path is reported as unknown instead of drawn.
 */
const MAX_PLAUSIBLE_DETOUR = 1.95;

const MAX_NET_NODES = 50_000;
const MAX_NET_HUBS = 10_000;
const MAX_NET_EDGES = 200_000;

function validateGrid(g: unknown, label: string): { step: number; cols: number; rows: number; bits: string; decoded: Uint8Array } {
  if (typeof g !== 'object' || g === null || Array.isArray(g)) {
    throw new TypeError(`${label} must be an object`);
  }
  const obj = g as Record<string, unknown>;
  if (typeof obj.step !== 'number' || typeof obj.cols !== 'number' || typeof obj.rows !== 'number' || typeof obj.bits !== 'string') {
    throw new TypeError(`${label} has invalid field types`);
  }
  if (!Number.isFinite(obj.step) || obj.step <= 0 || !Number.isInteger(obj.cols) || obj.cols <= 0 || !Number.isInteger(obj.rows) || obj.rows <= 0) {
    throw new RangeError(`${label} dimensions must be positive numbers/integers`);
  }
  const cells = obj.cols * obj.rows;
  if (!Number.isSafeInteger(cells) || cells > 16_777_216) {
    throw new RangeError(`${label} grid exceeds maximum allowed cell count`);
  }
  const decoded = decodeBase64(obj.bits);
  if (decoded.length < Math.ceil(cells / 8)) {
    throw new RangeError(`${label}.bits is truncated`);
  }
  return { step: obj.step, cols: obj.cols, rows: obj.rows, bits: obj.bits, decoded };
}

export function createNetwork(file: NetworkFile): Network {
  if (typeof file !== 'object' || file === null || Array.isArray(file)) {
    throw new TypeError('network file must be an object');
  }
  if (typeof file.cableCount !== 'number' || !Number.isInteger(file.cableCount) || file.cableCount < 0) {
    throw new RangeError('network.cableCount must be a non-negative integer');
  }
  if (!Array.isArray(file.nodeLat) || !Array.isArray(file.nodeLon) || !Array.isArray(file.nodeHub) || !Array.isArray(file.hubNode) || !Array.isArray(file.edges) || typeof file.hubAdj !== 'string') {
    throw new TypeError('network file is missing required arrays/strings');
  }
  const mainGrid = validateGrid(file.grid, 'network.grid');
  const { step, cols, rows, decoded: grid } = mainGrid;
  const rGrid = file.landGrid ? validateGrid(file.landGrid, 'network.landGrid') : mainGrid;
  const routeBits = rGrid.decoded;
  const N = file.nodeLat.length;
  const H = file.hubNode.length;
  if (N > MAX_NET_NODES || H > MAX_NET_HUBS || file.edges.length > MAX_NET_EDGES * 5) {
    throw new RangeError('network file exceeds maximum supported graph size');
  }
  if (file.nodeLon.length !== N || file.nodeHub.length !== N) {
    throw new RangeError('network node arrays must have equal lengths');
  }
  if (file.edges.length % 5 !== 0) {
    throw new RangeError('network.edges length must be a multiple of 5');
  }
  const adjBits = decodeBase64(file.hubAdj);
  const expectedAdjBits = (H * (H - 1)) / 2;
  if (adjBits.length < Math.ceil(expectedAdjBits / 8)) {
    throw new RangeError('network.hubAdj is truncated');
  }

  const isLand = (lat: number, lon: number): boolean => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    const r = Math.min(rows - 1, Math.max(0, Math.floor((lat + 90) / step)));
    const c = ((Math.floor((lon + 180) / step) % cols) + cols) % cols;
    const i = r * cols + c;
    return ((grid[i >> 3] >> (i & 7)) & 1) === 1;
  };
  const isRouteLand = (lat: number, lon: number): boolean => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    const r = Math.min(rGrid.rows - 1, Math.max(0, Math.floor((lat + 90) / rGrid.step)));
    const c = ((Math.floor((lon + 180) / rGrid.step) % rGrid.cols) + rGrid.cols) % rGrid.cols;
    const i = r * rGrid.cols + c;
    return ((routeBits[i >> 3] >> (i & 7)) & 1) === 1;
  };

  const hubsLinked = (a: number, b: number): boolean => {
    if (a === b) return true;
    if (a > b) [a, b] = [b, a];
    // index into the upper triangle, row by row
    const k = a * H - (a * (a + 1)) / 2 + (b - a - 1);
    return ((adjBits[k >> 3] >> (k & 7)) & 1) === 1;
  };

  // unit vectors of every node, for fast distances
  const nx = new Float64Array(N);
  const ny = new Float64Array(N);
  const nz = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const lat = file.nodeLat[i];
    const lon = file.nodeLon[i];
    const hub = file.nodeHub[i];
    if (typeof lat !== 'number' || !Number.isFinite(lat) || typeof lon !== 'number' || !Number.isFinite(lon)) {
      throw new RangeError(`network node ${i} has invalid coordinates`);
    }
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      throw new RangeError(`network node ${i} has out-of-range coordinates`);
    }
    if (!Number.isInteger(hub) || hub < -1 || hub >= H) {
      throw new RangeError(`network node ${i} has out-of-range hub index`);
    }
    const cl = Math.cos(lat * DEG);
    nx[i] = cl * Math.cos(lon * DEG);
    ny[i] = cl * Math.sin(lon * DEG);
    nz[i] = Math.sin(lat * DEG);
  }
  for (let h = 0; h < H; h++) {
    const node = file.hubNode[h];
    if (!Number.isInteger(node) || node < 0 || node >= N) {
      throw new RangeError(`network hub ${h} has out-of-range node index`);
    }
  }
  const ashore: number[] = [];
  for (let i = 0; i < N; i++) if (file.nodeHub[i] >= 0) ashore.push(i);

  // Deduplicate parallel cable edges (keeping shortest km per pair) for fast Dijkstra relaxation.
  const bestPairEdge = new Map<string, [number, number, number]>();
  const E = file.edges.length / 5;
  for (let e = 0; e < E; e++) {
    const a = file.edges[e * 5];
    const b = file.edges[e * 5 + 1];
    const km = file.edges[e * 5 + 2];
    const cable = file.edges[e * 5 + 3];
    const line = file.edges[e * 5 + 4];
    if (!Number.isInteger(a) || a < 0 || a >= N || !Number.isInteger(b) || b < 0 || b >= N) {
      throw new RangeError(`network edge ${e} has out-of-range node index`);
    }
    if (typeof km !== 'number' || !Number.isFinite(km) || km < 0) {
      throw new RangeError(`network edge ${e} has invalid weight`);
    }
    if (!Number.isInteger(cable) || cable < 0 || (file.cableCount > 0 && cable >= file.cableCount)) {
      throw new RangeError(`network edge ${e} has invalid cable index`);
    }
    if (!Number.isInteger(line) || line < 0) {
      throw new RangeError(`network edge ${e} has invalid line index`);
    }
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const key = `${lo},${hi}`;
    const prev = bestPairEdge.get(key);
    if (!prev || km < prev[0]) bestPairEdge.set(key, [km, e, lo]);
  }
  const out: number[][] = Array.from({ length: N }, () => []);
  for (const [key, [km, e]] of bestPairEdge) {
    const comma = key.indexOf(',');
    const a = Number(key.slice(0, comma));
    const b = Number(key.slice(comma + 1));
    out[a].push(b, km, e);
    out[b].push(a, km, e);
  }

  const unit = (p: LatLon): [number, number, number] => {
    const cl = Math.cos(p.lat * DEG);
    return [cl * Math.cos(p.lon * DEG), cl * Math.sin(p.lon * DEG), Math.sin(p.lat * DEG)];
  };
  const arcKm = (ax: number, ay: number, az: number, bx: number, by: number, bz: number): number => {
    const d = ax * bx + ay * by + az * bz;
    return EARTH_RADIUS_KM * Math.acos(d > 1 ? 1 : d < -1 ? -1 : d);
  };

  /** Which land hubs a point can reach in a straight line over land. Cached: anchors are asked about every run. */
  const reachCache = new Map<string, Uint8Array>();
  const hubsReachable = (p: LatLon, ux: number, uy: number, uz: number): Uint8Array => {
    const key = `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
    let hit = reachCache.get(key);
    if (hit) return hit;
    hit = new Uint8Array(H);
    // Reject offshore origins/targets immediately; allow coastal cable hubs sitting 1 pixel offshore on 0.5° grid.
    if (isRouteLand(p.lat, p.lon)) {
      for (let h = 0; h < H; h++) {
        const n = file.hubNode[h];
        if (isOverLand(ux, uy, uz, nx[n], ny[n], nz[n], isRouteLand, false)) hit[h] = 1;
      }
    }
    if (reachCache.size >= 4000) {
      const oldest = reachCache.keys().next().value;
      if (oldest !== undefined) reachCache.delete(oldest);
    }
    reachCache.set(key, hit);
    return hit;
  };

  const nodeAt = (i: number): LatLon => ({ lat: file.nodeLat[i], lon: file.nodeLon[i] });

  function routesFrom(origin: LatLon, targets: LatLon[]): (Route | null)[] {
    const o = unit(origin);
    const cost = new Float64Array(N).fill(Infinity);
    const dist = new Float64Array(N).fill(Infinity);
    /** Previous node on the best path; -1 means the origin itself. */
    const prev = new Int32Array(N).fill(-2);
    /** Cable edge used to arrive, or -1 for a run over land. */
    const via = new Int32Array(N).fill(-1);
    const done = new Uint8Array(N);

    const reachO = hubsReachable(origin, o[0], o[1], o[2]);
    for (const i of ashore) {
      if (!reachO[file.nodeHub[i]]) continue;
      const d = arcKm(o[0], o[1], o[2], nx[i], ny[i], nz[i]);
      dist[i] = d;
      cost[i] = d * LAND_COST_MULT;
      prev[i] = -1;
    }

    // Dijkstra minimizing fiber-realistic cost (land legs carry terrestrial circuity).
    for (;;) {
      let u = -1;
      let bestCost = Infinity;
      for (let i = 0; i < N; i++) {
        if (!done[i] && cost[i] < bestCost) {
          bestCost = cost[i];
          u = i;
        }
      }
      if (u < 0) break;
      done[u] = 1;
      const uDist = dist[u];
      const edges = out[u];
      for (let k = 0; k < edges.length; k += 3) {
        const v = edges[k];
        if (done[v]) continue;
        const edgeKm = edges[k + 1];
        const c = bestCost + edgeKm;
        if (c < cost[v]) {
          cost[v] = c;
          dist[v] = uDist + edgeKm;
          prev[v] = u;
          via[v] = edges[k + 2];
        }
      }
      const hu = file.nodeHub[u];
      if (hu < 0) continue;
      for (const v of ashore) {
        if (done[v] || !hubsLinked(hu, file.nodeHub[v])) continue;
        const hopKm = arcKm(nx[u], ny[u], nz[u], nx[v], ny[v], nz[v]);
        const c = bestCost + hopKm * LAND_COST_MULT;
        if (c < cost[v]) {
          cost[v] = c;
          dist[v] = uDist + hopKm;
          prev[v] = u;
          via[v] = -1;
        }
      }
    }

    return targets.map((target) => {
      const t = unit(target);
      const directKm = arcKm(o[0], o[1], o[2], t[0], t[1], t[2]);
      const directLand = isOverLand(o[0], o[1], o[2], t[0], t[1], t[2], isRouteLand);
      let bestCost = directLand ? directKm * LAND_COST_MULT : Infinity;
      let bestKm = directLand ? directKm : Infinity;
      let last = -1;
      const reachT = hubsReachable(target, t[0], t[1], t[2]);
      for (const i of ashore) {
        if (!reachT[file.nodeHub[i]] || cost[i] === Infinity) continue;
        const tailKm = arcKm(nx[i], ny[i], nz[i], t[0], t[1], t[2]);
        const c = cost[i] + tailKm * LAND_COST_MULT;
        if (c < bestCost) {
          bestCost = c;
          bestKm = dist[i] + tailKm;
          last = i;
        }
      }
      if (bestKm === Infinity || bestKm > directKm * MAX_PLAUSIBLE_DETOUR) return null;
      if (last < 0) return { km: directKm, directKm, hops: [{ kind: 'land', from: origin, to: target, km: directKm }] };

      const hops: Hop[] = [{ kind: 'land', from: nodeAt(last), to: target, km: bestKm - dist[last] }];
      let steps = 0;
      for (let v = last; ; ) {
        if (++steps > N + 1) return null;
        const u = prev[v];
        if (u === -1) {
          hops.push({ kind: 'land', from: origin, to: nodeAt(v), km: dist[v] });
          break;
        }
        const e = via[v];
        if (e < 0) hops.push({ kind: 'land', from: nodeAt(u), to: nodeAt(v), km: dist[v] - dist[u] });
        else {
          hops.push({
            kind: 'cable',
            from: nodeAt(u),
            to: nodeAt(v),
            km: file.edges[e * 5 + 2],
            cable: file.edges[e * 5 + 3],
            line: file.edges[e * 5 + 4],
            // a cable line runs from the edge's first node to its second
            reverse: file.edges[e * 5] !== u,
          });
        }
        v = u;
      }
      hops.reverse();
      return { km: Math.max(bestKm, directKm), directKm, hops: hops.filter((h) => h.km > 1e-3 || h.kind === 'cable') };
    });
  }

  return { isLand, routesFrom };
}

// Local-only history of live runs and optional GPS miss distances (never sent anywhere).
import type { Units } from './units';

const STORAGE_KEY = 'roughly-here-history';
const MAX_ENTRIES = 25;
const KM_PER_MI = 1.609344;

export interface RunRecord {
  at: number;
  city: string;
  country: string;
  lat: number;
  lon: number;
  radiusKm: number;
  reachKm: number;
  overheadMs?: number;
  truthKm?: number;
}

export interface HistogramBin {
  label: string;
  count: number;
  minKm: number;
  maxKm: number;
}

export interface HistorySummary {
  totalRuns: number;
  gpsRuns: number;
  medianKm: number | null;
  bestKm: number | null;
  worstKm: number | null;
  bins: HistogramBin[];
}

function getStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function isValidRecord(value: unknown): value is RunRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<RunRecord>;
  return (
    typeof r.at === 'number' &&
    Number.isFinite(r.at) &&
    typeof r.city === 'string' &&
    typeof r.country === 'string' &&
    typeof r.lat === 'number' &&
    Number.isFinite(r.lat) &&
    typeof r.lon === 'number' &&
    Number.isFinite(r.lon) &&
    typeof r.radiusKm === 'number' &&
    Number.isFinite(r.radiusKm) &&
    typeof r.reachKm === 'number' &&
    Number.isFinite(r.reachKm) &&
    (r.overheadMs === undefined || (typeof r.overheadMs === 'number' && Number.isFinite(r.overheadMs))) &&
    (r.truthKm === undefined || (typeof r.truthKm === 'number' && Number.isFinite(r.truthKm) && r.truthKm >= 0))
  );
}

let memoryRuns: RunRecord[] | null = null;

function save(runs: RunRecord[]): void {
  const capped = runs.slice(-MAX_ENTRIES);
  const storage = getStorage();
  if (!storage) {
    memoryRuns = capped;
    return;
  }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(capped));
    memoryRuns = null;
  } catch {
    memoryRuns = capped;
  }
}

export function loadHistory(): RunRecord[] {
  if (memoryRuns !== null) return memoryRuns.slice();
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidRecord).slice(-MAX_ENTRIES);
  } catch {
    return [];
  }
}

export function recordRun(rec: RunRecord): RunRecord[] {
  const next = [...loadHistory(), rec].slice(-MAX_ENTRIES);
  save(next);
  return next;
}

/** Attach the GPS miss to the measurement that was actually compared, even if another tab ran later. */
export function attachTruthToRun(target: RunRecord, truthKm: number): RunRecord[] {
  const runs = loadHistory();
  if (!Number.isFinite(truthKm) || truthKm < 0) return runs;
  const index = runs.findIndex(
    (r) =>
      r.at === target.at &&
      r.city === target.city &&
      r.country === target.country &&
      r.lat === target.lat &&
      r.lon === target.lon &&
      r.radiusKm === target.radiusKm &&
      r.reachKm === target.reachKm &&
      r.overheadMs === target.overheadMs,
  );
  // The original run may have been cleared or evicted while the GPS request was pending.
  if (index === -1) return runs;
  const record = runs[index];
  const rounded = +truthKm.toFixed(2);
  if (record.truthKm !== undefined && Math.abs(record.truthKm - rounded) < 1e-6) return runs;
  runs[index] = { ...record, truthKm: rounded };
  save(runs);
  return runs;
}

export function clearHistory(): void {
  memoryRuns = null;
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

function makeBins(unit: Units): HistogramBin[] {
  if (unit === 'mi') {
    const t = [30, 60, 125, 250].map((m) => m * KM_PER_MI);
    return [
      { label: '<30', count: 0, minKm: 0, maxKm: t[0] },
      { label: '30–60', count: 0, minKm: t[0], maxKm: t[1] },
      { label: '60–125', count: 0, minKm: t[1], maxKm: t[2] },
      { label: '125–250', count: 0, minKm: t[2], maxKm: t[3] },
      { label: '250+', count: 0, minKm: t[3], maxKm: Infinity },
    ];
  }
  return [
    { label: '<50', count: 0, minKm: 0, maxKm: 50 },
    { label: '50–100', count: 0, minKm: 50, maxKm: 100 },
    { label: '100–200', count: 0, minKm: 100, maxKm: 200 },
    { label: '200–400', count: 0, minKm: 200, maxKm: 400 },
    { label: '400+', count: 0, minKm: 400, maxKm: Infinity },
  ];
}

export function summarizeHistory(runs: RunRecord[], unit: Units): HistorySummary {
  const bins = makeBins(unit);
  const misses = runs
    .map((r) => r.truthKm)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);

  for (const km of misses) {
    const bin = bins.find((b) => km >= b.minKm && km < b.maxKm) ?? bins[bins.length - 1];
    bin.count++;
  }

  let medianKm: number | null = null;
  if (misses.length > 0) {
    const mid = Math.floor(misses.length / 2);
    medianKm = misses.length % 2 === 1 ? misses[mid] : (misses[mid - 1] + misses[mid]) / 2;
  }

  return {
    totalRuns: runs.length,
    gpsRuns: misses.length,
    medianKm,
    bestKm: misses.length > 0 ? misses[0] : null,
    worstKm: misses.length > 0 ? misses[misses.length - 1] : null,
    bins,
  };
}

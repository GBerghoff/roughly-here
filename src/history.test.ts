import { beforeEach, describe, expect, it, vi } from 'vitest';
import { attachTruthToRun, clearHistory, loadHistory, recordRun, summarizeHistory, type RunRecord } from './history';

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key) {
      return map.get(key) ?? null;
    },
    key(index) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key) {
      map.delete(key);
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
  };
}

const sample = (n: number, truthKm?: number): RunRecord => ({
  at: 1000 + n,
  city: `City ${n}`,
  country: 'United States',
  lat: 41.88,
  lon: -87.63,
  radiusKm: 70,
  reachKm: 110,
  overheadMs: 10,
  ...(truthKm !== undefined ? { truthKm } : {}),
});

describe('history', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', makeMemoryStorage());
    clearHistory();
  });

  it('records runs, caps at 25 entries, attaches truth, and clears', () => {
    expect(loadHistory()).toEqual([]);
    for (let i = 1; i <= 30; i++) recordRun(sample(i));
    const loaded = loadHistory();
    expect(loaded.length).toBe(25);
    expect(loaded[0].city).toBe('City 6');
    expect(loaded[24].city).toBe('City 30');

    const updated = attachTruthToRun(loaded[24], 42.356);
    expect(updated[24].truthKm).toBe(42.36);
    expect(loadHistory()[24].truthKm).toBe(42.36);

    clearHistory();
    expect(loadHistory()).toEqual([]);
  });

  it('attaches a comparison to its original run rather than a later run in another tab', () => {
    const first = sample(1);
    const second = { ...sample(2), lat: 35.68, lon: 139.69 };
    recordRun(first);
    recordRun(second);

    const saved = attachTruthToRun(first, 42.356);
    expect(saved.map((r) => r.truthKm)).toEqual([42.36, undefined]);
    expect(loadHistory().map((r) => r.truthKm)).toEqual([42.36, undefined]);

    attachTruthToRun(second, 100);
    expect(loadHistory().map((r) => r.truthKm)).toEqual([42.36, 100]);
  });

  it('does not attach a delayed comparison to another run after clearing or eviction', () => {
    const first = sample(1);
    recordRun(first);
    clearHistory();
    recordRun(sample(2));
    expect(attachTruthToRun(first, 25)).toEqual([sample(2)]);

    recordRun(first);
    for (let i = 3; i <= 27; i++) recordRun(sample(i));
    const before = loadHistory();
    expect(before.some((r) => r.at === first.at)).toBe(false);
    expect(attachTruthToRun(first, 25)).toEqual(before);
    expect(loadHistory()).toEqual(before);
  });

  it('ignores corrupt localStorage data safely', () => {
    localStorage.setItem('roughly-here-history', '{not json');
    expect(loadHistory()).toEqual([]);
    localStorage.setItem('roughly-here-history', JSON.stringify([{ bad: true }, sample(1, 25)]));
    expect(loadHistory().length).toBe(1);
    expect(loadHistory()[0].truthKm).toBe(25);
  });

  it('summarizes median, best, worst, and unit-native histogram bins', () => {
    const runs = [sample(1, 20), sample(2, 75), sample(3, 150), sample(4, 300), sample(5, 500), sample(6)];

    const km = summarizeHistory(runs, 'km');
    expect(km.totalRuns).toBe(6);
    expect(km.gpsRuns).toBe(5);
    expect(km.medianKm).toBe(150);
    expect(km.bestKm).toBe(20);
    expect(km.worstKm).toBe(500);
    expect(km.bins.map((b) => [b.label, b.count])).toEqual([
      ['<50', 1],
      ['50–100', 1],
      ['100–200', 1],
      ['200–400', 1],
      ['400+', 1],
    ]);

    // Even count median: average of middle two (75 and 150 => 112.5)
    const mi = summarizeHistory([sample(1, 20), sample(2, 75), sample(3, 150), sample(4, 500)], 'mi');
    expect(mi.medianKm).toBe(112.5);
    expect(mi.bins.map((b) => [b.label, b.count])).toEqual([
      ['<30', 1],
      ['30–60', 1],
      ['60–125', 1],
      ['125–250', 0],
      ['250+', 1],
    ]);
  });

  it('falls back to in-memory history when localStorage.setItem throws', () => {
    const failing = makeMemoryStorage();
    failing.setItem = () => {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    };
    vi.stubGlobal('localStorage', failing);

    recordRun(sample(1));
    expect(loadHistory().map((r) => r.city)).toEqual(['City 1']);

    attachTruthToRun(sample(1), 12.345);
    expect(loadHistory()[0].truthKm).toBe(12.35);

    clearHistory();
    expect(loadHistory()).toEqual([]);
  });
});

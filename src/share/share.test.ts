import { afterEach, describe, expect, it } from 'vitest';
import { setUnits } from '../units';
import type { Estimate } from '../types';
import { reachKm, roundOff, shareCaption } from './index';

function makeEstimate(country = 'United States'): Estimate {
  return {
    center: { lat: 41.88, lon: -87.63 },
    peakLogL: 0,
    radiusKm: 145,
    nearestCity: { name: 'Chicago', country, lat: 41.88, lon: -87.63 },
    nearestCityKm: 135,
    feasibleAreaKm2: 100000,
    feasible: true,
    calibrated: [],
    pruned: [],
  };
}

afterEach(() => {
  setUnits('km');
});

describe('share helpers', () => {
  it('adds nearestCityKm to radiusKm for reachKm', () => {
    expect(reachKm(makeEstimate())).toBe(280);
  });

  it('rounds miss distances sensibly in km and miles', () => {
    setUnits('km');
    expect(roundOff(4.26)).toBe('4.3');
    expect(roundOff(42.4)).toBe('42');
    expect(roundOff(146)).toBe('150');

    setUnits('mi');
    expect(roundOff(160.9344)).toBe('100');
  });

  it('builds captions for unchecked, checked, includeTruth=false, and empty country', () => {
    setUnits('km');
    const e = makeEstimate();
    expect(shareCaption(e)).toBe(
      'Roughly Here placed me within 280 km of Chicago, United States using only network delay. No GPS, no IP lookup.',
    );
    expect(shareCaption(makeEstimate(''))).toBe(
      'Roughly Here placed me within 280 km of Chicago using only network delay. No GPS, no IP lookup.',
    );
    expect(shareCaption(e, 42)).toBe(
      'Roughly Here guessed my location 42 km from where I actually am — using only ping times. No GPS, no IP lookup.',
    );
    expect(shareCaption(e, 42, { includeTruth: false })).toBe(
      'Roughly Here placed me within 280 km of Chicago, United States using only network delay. No GPS, no IP lookup.',
    );

    setUnits('mi');
    expect(shareCaption(e)).toContain('within 170 mi of Chicago, United States');
  });
});

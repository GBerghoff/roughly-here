// Settings for the ping simulator (used by the tests and by ?sim in the address bar).

export interface SimParams {
  mode: 'live' | 'simulated';
  trueCity: string;
  vpnEnabled: boolean;
  vpnClaimCity: string;
  pingIntervalMs: number;
  lastMileMs: number;
  routeInflation: number;
  jitterMs: number;
  anchorCount: number;
  seed: number;
}

export const simParams: SimParams = {
  mode: 'live',
  trueCity: 'Dallas',
  vpnEnabled: true,
  vpnClaimCity: 'Amsterdam',
  pingIntervalMs: 220,
  lastMileMs: 8,
  routeInflation: 1.6,
  jitterMs: 3,
  anchorCount: 40,
  seed: 1,
};

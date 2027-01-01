// Shared contracts between modules. Do not change these without telling the integrator.
import type * as THREE from 'three';
import type { RunRecord } from './history';
import type { Estimate, LatLon, PingResult, VpnVerdict } from './coreTypes';

export type { Anchor, City, Estimate, LatLon, PingResult, SimulationRun, VpnVerdict } from './coreTypes';

// ---------- module handles ----------

export interface GlobeHandle {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  /** Add anything that should sit on the Earth's surface to this group. */
  globeGroup: THREE.Group;
  /** Called every frame before render. t = seconds since start, dt = seconds since last frame. */
  update(t: number, dt: number): void;
  /** Draws the frame (including any post-processing). */
  render(): void;
  /** Smoothly rotate/zoom the camera to look at a point. */
  flyTo(target: LatLon, opts?: { durationMs?: number; distance?: number }): void;
  /** Zoom in (<1) or out (>1) by multiplying camera distance, clamped to min/max. */
  zoomBy(factor: number): void;
  resize(): void;
  /** Turns the slow idle spin on or off. Off once there is a result, so it stays in view. */
  setSpin(on: boolean): void;
  /** Shifts the globe's vertical screen center upward (>0) in viewport height fraction for mobile sheets. */
  setVerticalOffset(fraction: number): void;
  /** True while dragging, flying, auto-rotating, moving due to damping, or settling viewport offset. */
  isBusy(): boolean;
  /** Caps renderer devicePixelRatio (e.g., 1 on slow/software GPUs, 2 normally). */
  setMaxPixelRatio(cap: number): void;
  /** True while the WebGL rendering context is currently lost. */
  isContextLost(): boolean;
  /**
   * Draws the globe looking straight down at a point from a set distance, and returns the middle
   * square of that picture. It does not depend on where the visitor has turned or zoomed the
   * globe, and the view on screen is left as it was.
   */
  snapshot(target: LatLon, distance: number, opts?: { includeTruth?: boolean }): HTMLCanvasElement;
}

export type GlobeSnapshotSource = Pick<GlobeHandle, 'snapshot'>;

export interface CablesHandle {
  object: THREE.Object3D;
  update(t: number, dt: number): void;
}

export interface HeatHandle {
  object: THREE.Object3D;
  /** Replace the full set of results. The newest ping (last in the array) should animate in. */
  setResults(results: PingResult[], estimate: Estimate | null): void;
  setVpn(verdict: VpnVerdict | null): void;
  reset(): void;
  update(t: number, dt: number, pixelRatio?: number): void;
  /** True when all ring, dot, fade, and VPN transitions have finished animating. */
  isSettled(): boolean;
}

export interface UIHandlers {
  onRun(): void;
  onReset(): void;
  /** Resolves to a short feedback message (and error flag). Reuses `previewCard` if supplied. */
  onShare(action: ShareAction, opts?: ShareOptions, previewCard?: HTMLCanvasElement | null): Promise<ShareFeedback>;
  /** The image that sharing would produce right now, for the preview in the Share menu. */
  sharePreview(opts?: ShareOptions): HTMLCanvasElement | null;
  /** The caption text that sharing would produce right now. */
  shareCaption(opts?: ShareOptions): string;
  /** The pointer moved onto a server's row in the list, or off it (null). */
  onHoverServer(id: string | null): void;
  /** The visitor clicked a server's row in the list. */
  onSelectServer(id: string): void;
  /** The visitor asked to compare the estimate with their device's own location. */
  onCheckLocation(): void;
  /** The visitor clicked + or - on the globe controls. */
  onZoom(dir: 'in' | 'out'): void;
  /** The visitor clicked Re-center on the globe controls. */
  onRecenter(): void;
  /** The visitor clicked Clear in the local run history panel. */
  onClearHistory(): void;
  /** The visitor toggled session run accumulation on or off. */
  onToggleAccumulate(on: boolean): void;
  /** Portrait mobile vertical camera offset fraction (0 on desktop / landscape / collapsed). */
  onViewportOffset?(fraction: number): void;
}

export interface UIHandle {
  setStatus(text: string): void;
  /** total = number of anchors that will be pinged in this run. */
  addPing(result: PingResult, index: number, total: number): void;
  /** Pre-populates prior accumulated server results without advancing current-run progress. */
  seedPings(results: PingResult[]): void;
  /** A server already listed was timed again and came out quicker: show its new figures. */
  updatePing(result: PingResult, index?: number, total?: number): void;
  /** Advances current-run progress when a seeded server did not beat its prior RTT. */
  setProgress(count: number, total: number): void;
  setEstimate(estimate: Estimate | null): void;
  setVpn(verdict: VpnVerdict | null): void;
  /** Marks a server's row (the pointer is on that server on the globe); null clears it. */
  highlightServer(id: string | null): void;
  /** How the comparison with the device's own location stands. */
  setTruth(state: TruthState): void;
  /** Enables the Share button once there is a final result. */
  setShareable(on: boolean): void;
  /** Before the first run: the card offers a button to start, and nothing has been asked of any server. */
  setIdle(on: boolean): void;
  /** Small line under the title saying where the data comes from. */
  setNote(text: string): void;
  /** Updates the denominator when unreachable servers are dropped from the run. */
  setTotal(total: number): void;
  /** Short phase label shown during a live measurement. */
  setStage(label: string): void;
  /** Explicitly marks the run finished (never inferred from count >= total). */
  setFinal(final: boolean): void;
  /** Shows a failure message inside the card when no servers replied; null clears it. */
  setFailed(title: string | null, detail?: string): void;
  /** Shows/clears the live-run cooldown countdown on start/rerun buttons. */
  setCooldown(seconds: number): void;
  /** Shows or hides the Re-center globe control. */
  setRecenterVisible(visible: boolean): void;
  /** Fades out the OpenStreetMap cable credit in the footer (the full credit remains in About). */
  dismissFooter(): void;
  /** Updates the local run history & GPS accuracy histogram shown on completed runs. */
  setHistory(runs: RunRecord[]): void;
  /** Syncs the Accumulate runs toggle and accumulated run count label. */
  setAccumulate(on: boolean, runCount: number): void;
  reset(): void;
}

/** What the visitor picked in the Share menu. */
export type ShareAction = 'x' | 'linkedin' | 'copy' | 'copy-text' | 'save' | 'native' | 'data';

export interface ShareOptions {
  /** Whether to include the verified device distance when available (defaults to true). */
  includeTruth?: boolean;
}

export interface ShareFeedback {
  text: string;
  error?: boolean;
}

/** The comparison with the device's own location: not asked, waiting, failed, or how far off the estimate was. */
export type TruthState = null | 'asking' | 'denied' | 'timeout' | 'unavailable' | { km: number; accuracyKm: number };

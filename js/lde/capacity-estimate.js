// capacity-estimate.js — LDE.3b: will an import fit the Supabase Free plan?
// Pure; counts in, megabytes out. The coefficients are the measured sizes of
// the as-built vault (docs/lde/STORAGE_BENCHMARK.md, PROJECTIONS.md,
// AUTO_PROCESSING.md §6), rounded up, plus a safety margin, so the estimate
// errs high. Identity counts are upper bounds (some artists and tracks may
// already exist from the Companion), which also errs high.

export const BYTES = Object.freeze({
  observation: 300,       // 93.3 MB / 324,235 observations (heap + indexes)
  sourceTrack: 270,       // 22.1 MB / 85,779, plus the stated uri bytes
  recording: 260,         // 13.1 MB / 53,548
  artist: 180,            // 1.5 MB / 8,969
  buildListen: 170,       // one build's partitions: 52 MB / 324,235 listens
  projectionListen: 50,   // a complete projection run incl. the weekly series: 47.5 B
  stagingListen: 300,     // blue/green peak while a new build and run stage: +92 MB / 305,600
});

export const THRESHOLDS = Object.freeze({ warnMb: 300, stopMb: 350, criticalMb: 425, planLimitMb: 500 });

const MB = 1048576;
const round1 = (x) => Math.round(x * 10) / 10;

/**
 * @param {{ observations: number, sourceTracks: number, recordings: number, artists: number, uriBytes?: number,
 *           currentMb?: number|null, existingListens?: number, margin?: number, thresholds?: object }} input
 */
export function estimateImportCapacity({ observations, sourceTracks, recordings, artists, uriBytes = 0,
  currentMb = null, existingListens = 0, margin = 0.15, thresholds = THRESHOLDS } = {}) {
  const m = 1 + margin;
  const obs = (observations * BYTES.observation * m) / MB;
  const identity = ((sourceTracks * BYTES.sourceTrack + uriBytes + recordings * BYTES.recording + artists * BYTES.artist) * m) / MB;
  const derived = (observations * (BYTES.buildListen + BYTES.projectionListen) * m) / MB;
  const peakExtra = ((existingListens + observations) * BYTES.stagingListen * m) / MB;
  const addedServed = obs + identity + derived;
  const out = {
    assumptions: { bytes: BYTES, margin, existingListens, identityIsUpperBound: true },
    addedMb: { observations: round1(obs), identity: round1(identity), buildAndProjection: round1(derived), served: round1(addedServed) },
    peakExtraMb: round1(peakExtra),
    currentMb: currentMb == null ? null : round1(currentMb),
    servedMb: null, peakMb: null, thresholds, verdict: "unknown_current_size",
  };
  if (currentMb != null && Number.isFinite(currentMb)) {
    out.servedMb = round1(currentMb + addedServed);
    out.peakMb = round1(currentMb + addedServed + peakExtra);
    out.verdict = out.peakMb >= thresholds.stopMb ? "stop" : out.peakMb >= thresholds.warnMb || out.servedMb >= thresholds.warnMb ? "warn" : "ok";
  }
  return out;
}

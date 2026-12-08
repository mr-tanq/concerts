// snapshot-provider.js — the existing public snapshot (data/identity.json and
// data/listening-timeseries.json, written by the GitHub Actions from Last.fm)
// as a listening-data provider. Unchanged data, unchanged behaviour: the
// views ARE the loaded files, passed through as they are.

export function snapshotDataset(identity, timeseries) {
  const id = identity || { meta: {} };
  const ts = timeseries || { meta: { weekStarts: [] }, artists: {} };
  const capabilities = new Set();
  if (id.meta?.lastUpdated) capabilities.add("hero").add("rankings").add("artistCounts").add("artistTracks");
  if ((ts.meta?.weekStarts || []).length) capabilities.add("weeklyArtistSeries");
  if ((id.recentTracks || []).length) capabilities.add("recentTracks");
  return {
    source: "snapshot",
    state: id.meta?.lastUpdated ? "ok" : "empty",
    identity: id,
    timeseries: ts,
    capabilities,
    quality: {
      notes: [],
      crossSourceReconciled: null,     // one public source: not applicable
      monthsWithMultipleSources: [],
      duration: { shareMeasured: null, measuredMs: null, measured: null, unmeasured: null },
      classes: null,
      coverage: { firstDay: id.profile?.registeredAt?.slice(0, 10) || null, lastDay: id.meta?.lastUpdated?.slice(0, 10) || null, sources: {} },
      provenance: { source: "public snapshot", lastUpdated: id.meta?.lastUpdated || null, timeseriesUpdated: ts.meta?.lastUpdated || null },
      caveats: [],
    },
  };
}

/** Provider over already-loaded snapshot files (the app loads them in its phase 2). */
export function createSnapshotProvider({ identity, timeseries }) {
  return { id: "snapshot", load: async () => snapshotDataset(identity, timeseries) };
}

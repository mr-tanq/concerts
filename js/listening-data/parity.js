// parity.js — local, private dual-run comparison of the public snapshot and
// the Listening Vault (LDE.6). Pure: no network, no storage, no logging. The
// report lives in memory in the owner's browser and is shown only to the
// signed-in owner; it is never uploaded, stored or sent anywhere.
//
// It does NOT establish parity. Until the historical imports (LDE.3a/3b) and
// cross-source reconciliation (LDE.3c) are complete, the two sources do not
// describe the same plays: the snapshot is Last.fm scrobbles, the vault is
// whatever has been imported, counted once per source. So the report's
// overall status is "not_established" whenever the vault is unreconciled,
// whatever the individual checks say, and every check carries the reason it
// is or is not comparable.

import { normalizeArtistKey } from "./provider.js";

export const PARITY_VERSION = "lde6-parity-1";
const TOLERANCE = { relative: 0.01, absolute: 2 };

const within = (a, b, tol = TOLERANCE) => Math.abs(a - b) <= Math.max(tol.absolute, tol.relative * Math.max(a, b));

function snapshotYearTotals(timeseries) {
  const out = {};
  for (const entry of Object.values(timeseries?.artists || {})) {
    for (const [week, n] of Object.entries(entry.weeks || {})) {
      const y = Number(week.slice(0, 4));
      if (Number.isFinite(y)) out[y] = (out[y] || 0) + (Number(n) || 0);
    }
  }
  return out;
}

const topKeys = (rows, n, key = (r) => normalizeArtistKey(r.name)) => (rows || []).slice(0, n).map(key);
const overlap = (a, b) => {
  const B = new Set(b);
  const shared = a.filter((x) => B.has(x));
  return { shared: shared.length, of: Math.max(a.length, b.length) };
};

/**
 * Compare a snapshot dataset with a vault dataset.
 * @param {import("./provider.js").ListeningDataset} snapshot
 * @param {import("./provider.js").ListeningDataset & { years?: {year:number, plays:number}[] }} lde
 */
export function compareListening(snapshot, lde, { now = new Date() } = {}) {
  const reconciled = lde?.quality?.crossSourceReconciled === true;
  const ldeSources = Object.keys(lde?.quality?.coverage?.sources || {});
  const lastfmOnly = ldeSources.length === 1 && ldeSources[0] === "lastfm_export";
  // The snapshot counts Last.fm scrobbles. Counts are like-for-like only when
  // the vault holds Last.fm alone, or several sources already reconciled.
  const countsComparable = reconciled || lastfmOnly;
  const why = countsComparable ? null : ldeSources.length === 0
    ? "The vault has no imported source yet."
    : ldeSources.includes("lastfm_export")
      ? "The vault's sources are not reconciled (LDE.3c): plays recorded by several sources are counted once per source."
      : "The vault has no Last.fm import yet: the snapshot counts Last.fm scrobbles, the vault counts other sources.";

  const checks = [];
  // ok: true = match, false = differs, null = incomplete (the vault's index is
  // truncated, so some values are unknown: never read as a difference or a match).
  const add = (id, title, comparable, ok, detail) =>
    checks.push({ id, title, comparable, reason: comparable ? null : why,
      verdict: !comparable ? "not_comparable" : ok === null ? "incomplete" : ok ? "match" : "differs", detail });

  if (!lde || !lde.identity || !snapshot?.identity) {
    return report({ now, lde, checks, overall: "unavailable", note: `The vault dataset is ${lde?.state || "missing"}: nothing to compare.` });
  }
  const s = snapshot.identity, v = lde.identity;

  // 1. Total plays.
  const sTotal = Number(s.profile?.totalScrobbles) || 0, vTotal = Number(v.profile?.totalScrobbles) || 0;
  add("total_plays", "All-time plays", countsComparable, within(sTotal, vTotal), { snapshot: sTotal, vault: vTotal, difference: vTotal - sTotal });

  // 2. Per-artist all-time counts for the snapshot's 25 most played artists.
  const sCounts = s.artistCounts?.overall || {}, vCounts = v.artistCounts?.overall || {};
  // An artist missing from a truncated vault index is UNKNOWN (it has at
  // most `floor` plays), never 0. Only a complete index makes absence zero.
  const idx = v.meta?.indexes?.artistsOverall;
  const vComplete = idx ? idx.complete === true : v.meta?.artistCountsComplete === true;
  const floor = vComplete ? null : (idx?.floor ?? null);
  const rows = Object.entries(sCounts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 25).map(([k, n]) => {
    const has = Object.prototype.hasOwnProperty.call(vCounts, k);
    const vault = has ? vCounts[k] : vComplete ? 0 : null;
    // A truncated index bounds an absent artist: a snapshot count above the
    // floor (with tolerance) cannot match, whatever the true value.
    const verdict = vault !== null ? (within(n, vault) ? "match" : "differs")
      : floor !== null && !within(n, floor) && n > floor ? "differs" : "unknown";
    return { artist: k, snapshot: n, vault, vaultAtMost: vault === null ? floor : null, verdict };
  });
  const differs = rows.some((r) => r.verdict === "differs"), unknown = rows.some((r) => r.verdict === "unknown");
  add("artist_counts", "All-time plays of the 25 most played artists", countsComparable,
    rows.length === 0 ? false : differs ? false : unknown ? null : true,
    { rows, match: rows.filter((r) => r.verdict === "match").length, differs: rows.filter((r) => r.verdict === "differs").length,
      unknown: rows.filter((r) => r.verdict === "unknown").length, indexComplete: vComplete });

  // 3. Yearly totals (snapshot weeks counted by the year their week starts).
  const sYears = snapshotYearTotals(snapshot.timeseries);
  const yRows = [...new Set([...Object.keys(sYears).map(Number), ...(lde.years || []).map((y) => y.year)])].sort((a, b) => a - b).map((year) => {
    const snap = sYears[year] || 0, vault = (lde.years || []).find((y) => y.year === year)?.plays || 0;
    // A week that starts in late December can belong to the next year: allow one week's worth.
    return { year, snapshot: snap, vault, verdict: within(snap, vault, { relative: 0.02, absolute: 2 }) ? "match" : "differs" };
  });
  add("yearly_totals", "Plays per year", countsComparable && yRows.length > 0, yRows.every((r) => r.verdict === "match"),
    { rows: yRows, note: "Snapshot weeks start on Sunday (UTC) and are counted in the year they start; the vault counts local calendar years." });

  // 4. Ranking agreement (names only; independent of how plays are counted).
  const a = overlap(topKeys(s.topArtistsOverall, 10), topKeys(v.topArtistsOverall, 10));
  add("top_artists", "Top 10 artists, all time", true, a.shared >= 8, a);
  const t = overlap(topKeys(s.topTracks, 10, (r) => `${normalizeArtistKey(r.artist)} / ${normalizeArtistKey(r.name)}`),
    topKeys(v.topTracks, 10, (r) => `${normalizeArtistKey(r.artist)} / ${normalizeArtistKey(r.name)}`));
  add("top_tracks", "Top 10 tracks, all time", true, t.shared >= 7, t);

  const overall = !reconciled ? "not_established" : checks.every((c) => c.verdict === "match") ? "candidate" : "differs";
  return report({ now, lde, checks, overall });
}

function report({ now, lde, checks, overall, note = null }) {
  const p = lde?.quality?.provenance || null;
  return {
    kind: "lde-dual-run-report",
    version: PARITY_VERSION,
    generatedAt: now.toISOString(),
    private: true,
    overall,
    claim: "No parity is claimed. Parity can only be assessed after the historical imports (LDE.3a, LDE.3b) and cross-source reconciliation (LDE.3c).",
    note,
    vault: { state: lde?.state || null, crossSourceReconciled: lde?.quality?.crossSourceReconciled ?? null,
      buildId: p?.buildId ?? null, projectionHash: p?.projectionHash ?? null, versions: p?.versions ?? null, timezone: p?.timezone ?? null },
    summary: {
      match: checks.filter((c) => c.verdict === "match").length,
      differs: checks.filter((c) => c.verdict === "differs").length,
      notComparable: checks.filter((c) => c.verdict === "not_comparable").length,
    },
    checks,
  };
}

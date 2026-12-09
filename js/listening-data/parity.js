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

export const PARITY_VERSION = "lde6b-parity-2";
// The public snapshot keeps only the top 40 artists of each week
// (scripts/fetch-listening-history.mjs, TOP_N_PER_WEEK). In a week that lists
// 40 artists, an absent artist is UNKNOWN (at most the week's smallest listed
// count), and the week's total is a lower bound. Only a week listing fewer
// than 40 artists is complete, so only there does absence mean 0.
export const SNAPSHOT_TOP_N_PER_WEEK = 40;
const TOLERANCE = { relative: 0.01, absolute: 2 };

const within = (a, b, tol = TOLERANCE) => Math.abs(a - b) <= Math.max(tol.absolute, tol.relative * Math.max(a, b));

// Per snapshot week: how many artists it lists and the smallest listed count.
function snapshotWeeks(timeseries) {
  const weeks = new Map();
  for (const w of timeseries?.meta?.weekStarts || []) weeks.set(w, { artists: 0, min: null, total: 0 });
  for (const entry of Object.values(timeseries?.artists || {})) {
    for (const [week, n0] of Object.entries(entry.weeks || {})) {
      const n = Number(n0) || 0;
      if (n <= 0) continue;
      const w = weeks.get(week) || { artists: 0, min: null, total: 0 };
      w.artists++; w.total += n; w.min = w.min === null ? n : Math.min(w.min, n);
      weeks.set(week, w);
    }
  }
  for (const w of weeks.values()) w.complete = w.artists < SNAPSHOT_TOP_N_PER_WEEK;
  return weeks;
}

function snapshotYearTotals(weeks) {
  const out = {};
  for (const [week, w] of weeks) {
    const y = Number(week.slice(0, 4));
    if (!Number.isFinite(y)) continue;
    const o = (out[y] ||= { plays: 0, complete: true });
    o.plays += w.total;
    if (!w.complete) o.complete = false;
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
  // A year with a top-40 week is a LOWER BOUND in the snapshot: it can only
  // differ when the snapshot already exceeds the vault, otherwise it is unknown.
  const sWeeks = snapshotWeeks(snapshot.timeseries);
  const sYears = snapshotYearTotals(sWeeks);
  const yTol = { relative: 0.02, absolute: 2 };
  const yRows = [...new Set([...Object.keys(sYears).map(Number), ...(lde.years || []).map((y) => y.year)])].sort((a, b) => a - b).map((year) => {
    const sy = sYears[year] || { plays: 0, complete: true };
    const snap = sy.plays, vault = (lde.years || []).find((y) => y.year === year)?.plays || 0;
    // A week that starts in late December can belong to the next year: allow one week's worth.
    const verdict = within(snap, vault, yTol) ? (sy.complete ? "match" : "unknown")
      : sy.complete || snap > vault ? "differs" : "unknown";
    return { year, snapshot: snap, snapshotComplete: sy.complete, vault, verdict };
  });
  const yDiffers = yRows.some((r) => r.verdict === "differs"), yUnknown = yRows.some((r) => r.verdict === "unknown");
  add("yearly_totals", "Plays per year", countsComparable && yRows.length > 0, yDiffers ? false : yUnknown ? null : true,
    { rows: yRows, note: "Snapshot weeks start on Sunday 12:00 UTC and are counted in the year they start; the vault counts local calendar years. A snapshot year with a week of 40 listed artists is a lower bound (top 40 per week only)." });

  // 3b. Weekly plays per artist (LDE.6b): the snapshot's 25 most played
  // artists, week by week, over the weeks both sides cover. The vault's
  // series is complete for every week it lists (the adapter guarantees it);
  // the snapshot's is complete only in weeks with fewer than 40 artists.
  const weekly = weeklyComparison(snapshot.timeseries, sWeeks, lde);
  if (weekly.reason) {
    checks.push({ id: "weekly_artist_counts", title: "Weekly plays of the 25 most played artists", comparable: false,
      reason: weekly.reason, verdict: "not_comparable", detail: weekly.summary });
  } else {
    const wDiffers = weekly.rows.some((r) => r.differs > 0), wUnknown = weekly.rows.some((r) => r.unknown > 0);
    add("weekly_artist_counts", "Weekly plays of the 25 most played artists", countsComparable && weekly.summary.weeksCompared > 0,
      wDiffers ? false : wUnknown ? null : true, { rows: weekly.rows, ...weekly.summary });
  }

  // 4. Ranking agreement (names only; independent of how plays are counted).
  const a = overlap(topKeys(s.topArtistsOverall, 10), topKeys(v.topArtistsOverall, 10));
  add("top_artists", "Top 10 artists, all time", true, a.shared >= 8, a);
  const t = overlap(topKeys(s.topTracks, 10, (r) => `${normalizeArtistKey(r.artist)} / ${normalizeArtistKey(r.name)}`),
    topKeys(v.topTracks, 10, (r) => `${normalizeArtistKey(r.artist)} / ${normalizeArtistKey(r.name)}`));
  add("top_tracks", "Top 10 tracks, all time", true, t.shared >= 7, t);

  const overall = !reconciled ? "not_established" : checks.every((c) => c.verdict === "match") ? "candidate" : "differs";
  return report({ now, lde, checks, overall, weekly: weekly.summary });
}

/**
 * Week-by-week comparison of per-artist plays. Never treats a missing or
 * truncated value as 0: a cell is "unknown" unless both sides are known,
 * except that a vault count above the snapshot week's smallest listed count
 * (with tolerance) proves the snapshot should have listed the artist.
 */
function weeklyComparison(snapTs, sWeeks, lde) {
  const vTs = lde?.timeseries;
  const vaultWeekly = lde?.capabilities?.has?.("weeklyArtistSeries") && vTs?.meta?.source === "lde";
  const sWeekList = [...sWeeks.keys()].sort();
  const summary = {
    vaultWeekly: lde?.quality?.weekly?.state || (vaultWeekly ? "complete" : "unavailable"),
    snapshotWeeks: sWeekList.length,
    snapshotTruncatedWeeks: sWeekList.filter((w) => !sWeeks.get(w).complete).length,
    vaultWeeks: vaultWeekly ? (vTs.meta.weekStarts || []).length : 0,
    weeksCompared: 0, weeksNotInVault: 0, weekBasis: "Sunday 12:00 UTC to the next Sunday 12:00 UTC",
  };
  if (!vaultWeekly) return { reason: "The vault's weekly artist series is not available, so weeks cannot be compared.", summary };
  const vWeeks = new Set(vTs.meta.weekStarts || []);
  // Weeks the vault lists for observed plays without confirmed coverage:
  // its value there is a lower bound, never an exact count or a zero.
  const vUnconfirmed = new Set(vTs.meta.unconfirmedWeekStarts || []);
  summary.vaultUnconfirmedWeeks = weeks0(vUnconfirmed, sWeeks);
  const weeks = sWeekList.filter((w) => vWeeks.has(w));
  summary.weeksCompared = weeks.length;
  summary.weeksNotInVault = sWeekList.length - weeks.length;
  const totals = Object.entries(snapTs?.artists || {}).map(([k, e]) =>
    [k, Object.values(e.weeks || {}).reduce((a, n) => a + (Number(n) || 0), 0)]);
  const top = totals.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 25);
  const rows = top.map(([k]) => {
    const sw = snapTs.artists[k]?.weeks || {}, vw = vTs.artists[k]?.weeks || {};
    const r = { artist: k, weeks: weeks.length, match: 0, differs: 0, unknown: 0, examples: [] };
    for (const w of weeks) {
      const info = sWeeks.get(w);
      const listed = Number(sw[w]) > 0;
      const snap = listed ? Number(sw[w]) : info.complete ? 0 : null;
      const vault = Number(vw[w]) || 0;
      const vaultExact = !vUnconfirmed.has(w);
      let verdict;
      if (snap !== null && vaultExact) verdict = within(snap, vault) ? "match" : "differs";
      // The vault is at least `vault`: only exceeding the snapshot's value (or bound) proves a difference.
      else if (snap !== null) verdict = vault > snap && !within(snap, vault) ? "differs" : "unknown";
      else verdict = info.min !== null && vault > info.min && !within(vault, info.min) ? "differs" : "unknown";
      r[verdict]++;
      if (verdict === "differs" && r.examples.length < 5)
        r.examples.push({ week: w, snapshot: snap, snapshotAtMost: snap === null ? info.min : null, vault });
    }
    return r;
  });
  return { rows, summary };
}

const weeks0 = (set, sWeeks) => [...set].filter((w) => sWeeks.has(w)).length;

function report({ now, lde, checks, overall, note = null, weekly = null }) {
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
      incomplete: checks.filter((c) => c.verdict === "incomplete").length,
      notComparable: checks.filter((c) => c.verdict === "not_comparable").length,
    },
    weekly,
    checks,
  };
}

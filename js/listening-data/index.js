// index.js — chooses, section by section, which listening data the Self page
// shows (LDE.6), and runs the local dual-run comparison.
//
//   flag off     the snapshot, exactly as before; the vault is never contacted
//   flag shadow  the snapshot on screen; with an owner session the vault is
//                read in the background and compared (report in memory)
//   flag lde     the vault for available sections; the app uses vaultOnly
//                so unavailable sections never display archived statistics.
//                Legacy fallback remains a diagnostic compatibility option.
//
// Nothing here persists a response. The view and the report are dropped on
// sign-out or a change of owner.

import { SECTIONS, USABLE_STATES } from "./provider.js";
import { snapshotDataset } from "./snapshot-provider.js";
import { compareListening } from "./parity.js";

const FALLBACK_NOTE = {
  signed_out: null,
  empty: "Your Listening Vault is empty, so Self shows the public snapshot.",
  not_ready: "Your Listening Vault has no finished projection yet, so Self shows the public snapshot.",
  projecting: "Your Listening Vault is projecting, so Self shows the public snapshot for now.",
  error: "Your Listening Vault could not be read, so Self shows the public snapshot.",
};

// Why stories, the timeline and Insights stay on the snapshot when the vault
// serves the hero (LDE.6b): the weekly series is used complete or not at all.
const WEEKLY_FALLBACK_NOTE = {
  not_projected: "Stories and the listening timeline come from the public snapshot: this vault projection has no weekly series yet (project again to add it).",
  too_large: "Stories and the listening timeline come from the public snapshot: the vault's weekly series is larger than this page reads at once.",
  incomplete: "Stories and the listening timeline come from the public snapshot: the vault's weekly series could not be read completely.",
  inconsistent: "Stories and the listening timeline come from the public snapshot: the vault's weekly series did not add up, so it is not shown.",
  error: "Stories and the listening timeline come from the public snapshot: the vault's weekly series could not be read.",
  unavailable: "Stories and the listening timeline come from the public snapshot: the vault's weekly series is not available.",
};

/**
 * The Self view: per section, the dataset that serves it, plus the views the
 * existing components take.
 */
export function selfView(snapshot, lde, { vaultOnly = false } = {}) {
  const usable = !!lde && USABLE_STATES.includes(lde.state) && !!lde.identity;
  const sections = {};
  const fallback = vaultOnly ? "unavailable" : "snapshot";
  for (const [section, capability] of Object.entries(SECTIONS)) {
    sections[section] = usable && lde.capabilities.has(capability) ? "lde" : fallback;
  }
  const identityFromVault = sections.hero === "lde";
  const notes = [];
  if (usable) {
    notes.push(...lde.quality.notes);
    if (Object.values(sections).includes(fallback))
      notes.push(vaultOnly ? (lde.quality?.weekly?.state === "loading" ? "Loading the listening timeline." : "The weekly listening series is unavailable. Stories and the timeline will appear when it is ready.") :
        WEEKLY_FALLBACK_NOTE[lde.quality?.weekly?.state] || WEEKLY_FALLBACK_NOTE.unavailable);
  } else if (lde && FALLBACK_NOTE[lde.state]) {
    notes.push(vaultOnly ? "Listening statistics are unavailable from the vault right now." : FALLBACK_NOTE[lde.state]);
  }
  return {
    source: identityFromVault ? "lde" : fallback,
    sections,
    identity: identityFromVault ? { ...lde.identity, qualityNotes: notes } : vaultOnly ? null : snapshot.identity,
    timeseries: sections.timeline === "lde" ? lde.timeseries : vaultOnly ? null : snapshot.timeseries,
    notes,
    state: lde?.state || "off",
  };
}

/**
 * Controller for the app: owns mode, the current view and the private report.
 * @param {{ mode: "off"|"shadow"|"lde", provider: { load(o?): Promise<any> }, auth: { onChange(fn): () => void },
 *           onChange: (view) => void, now?: () => Date }} deps
 */
export function createListeningDataController({ mode, provider, auth, vaultOnly = false, onChange = () => {}, now = () => new Date() }) {
  let snapshot = null;
  let view = null;           // no private view yet
  let lde = null;            // last vault dataset (memory only)
  let report = null;         // last dual-run report (memory only)
  let seq = 0;               // ignore late results after sign-out or a newer refresh

  const reset = () => {
    seq++;
    lde = null; report = null;
    const had = view !== null;
    view = null;
    if (had) onChange(null);
  };
  const unsubscribe = auth?.onChange?.(() => reset()) || (() => {});

  return {
    get mode() { return mode; },
    /** Current private view; null before a read, in diagnostic modes or after sign-out. */
    get view() { return view; },
    get report() { return report; },
    get vaultState() { return lde?.state || (mode === "off" ? "off" : "unknown"); },
    get qualityNotes() { return view?.notes || (lde ? selfView(snapshot, lde, { vaultOnly }).notes : []); },

    setSnapshot(identity, timeseries) {
      snapshot = snapshotDataset(identity, timeseries);
      // A vault read that finished before the public files arrived is
      // compared again against them (the private report only; the view is
      // unchanged, and owner mode never shows the snapshot).
      if (lde && mode !== "off") report = compareListening(snapshot, lde, { now: now() });
    },

    /** Read the vault (unless the flag is off) and update view and report. Never throws. */
    async refresh() {
      if (mode === "off" || !snapshot) return view;
      const mine = ++seq;
      let ds;
      let provisional = false;
      const onProgress = vaultOnly && mode === "lde" ? (partial) => {
        if (mine !== seq) return;
        if (!partial) {
          if (provisional) {
            provisional = false;
            view = null; lde = null; report = null;
            onChange(null);
          }
          return;
        }
        // Avoid replacing a complete same-projection timeline on an ordinary refresh.
        const hash = partial.quality?.provenance?.projectionHash;
        if (view?.sections?.timeline === "lde" && hash &&
            hash === lde?.quality?.provenance?.projectionHash) return;
        const next = selfView(snapshot, partial, { vaultOnly });
        if (next.source !== "lde") return;
        if (view?.source === "lde" && lde?.quality?.provenance?.projectionHash === hash &&
            lde?.quality?.weekly?.state === "loading") {
          provisional = true; // this refresh now owns the provisional view
          return;
        }
        provisional = true;
        lde = partial; report = null; view = next;
        onChange(view);
      } : undefined;
      try { ds = await provider.load({ now: now(), onProgress }); }
      catch (e) { onProgress?.(null); ds = { source: "lde", state: "error", error: e?.code || "error", capabilities: new Set(), quality: { notes: [] } }; }
      if (mine !== seq) return view;      // signed out or refreshed again meanwhile
      // The owner session changed while reading (a new sign-in, even by the
      // same owner): nothing from the earlier session is shown or compared.
      if (ds?.error === "superseded") { onProgress?.(null); return view; }
      const fingerprint = (v, d) => v && JSON.stringify([v.sections, v.notes, d?.quality?.provenance?.projectionHash || null]);
      const before = fingerprint(view, lde);
      lde = ds;
      report = compareListening(snapshot, ds, { now: now() });
      // Shadow mode never changes what is on screen.
      view = mode === "lde" ? selfView(snapshot, ds, { vaultOnly }) : null;
      if (fingerprint(view, ds) !== before) onChange(view);
      return view;
    },

    /** Forget the vault data (sign-out, or the owner turns the flag off). */
    clear: reset,
    dispose() { unsubscribe(); reset(); },
  };
}

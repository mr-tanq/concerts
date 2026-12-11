// flags.js — the LDE.6 feature flag for Self, Insights and the Listening
// Timeline. Vault by default; explicit off remains a persistent rollback.
// Signed-out readers and unavailable sections use the frozen public snapshot.
//
//   off     the public snapshot only (explicit rollback)
//   shadow  dual-run: the UI keeps the snapshot; when the owner is signed in,
//           the vault's projections are read in the background and compared
//           locally (parity report, in memory only)
//   lde     the UI reads the vault where it can, section by section, and
//           falls back to the snapshot for everything else or on any problem
//
// The value is a preference, not data: it lives in localStorage. It can be
// set from Settings, or once with a URL fragment (#lde=shadow, #lde=lde,
// #lde=off), which is removed from the address afterwards.

export const LDE_FLAG_KEY = "lm_flag_lde_self";
export const LDE_MODES = Object.freeze(["off", "shadow", "lde"]);

export function readLdeMode(storage = safeLocalStorage()) {
  try {
    const v = storage?.getItem(LDE_FLAG_KEY);
    return v == null ? "lde" : LDE_MODES.includes(v) ? v : "off";
  } catch { return "off"; }
}

export function writeLdeMode(mode, storage = safeLocalStorage()) {
  if (!LDE_MODES.includes(mode)) throw new Error("bad_mode");
  try {
    storage?.setItem(LDE_FLAG_KEY, mode);
  } catch { /* storage unavailable: readLdeMode handles it */ }
  return readLdeMode(storage);
}

/** Apply a #lde=… fragment once. Returns the mode now in effect. */
export function applyLdeModeFromHash(loc = globalThis.location, history = globalThis.history, storage = safeLocalStorage()) {
  const fragment = new URLSearchParams((loc?.hash || "").slice(1));
  if (fragment.has("lde")) {
    const v = fragment.get("lde");
    if (LDE_MODES.includes(v)) writeLdeMode(v, storage);
    fragment.delete("lde");
    const rest = fragment.toString();
    try { history?.replaceState?.(null, "", `${loc.pathname}${loc.search}${rest ? `#${rest}` : ""}`); } catch { /* ignore */ }
  }
  return readLdeMode(storage);
}

function safeLocalStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

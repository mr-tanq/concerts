// Notification links contain only a planned concert ID in the fragment.
// Do not treat arbitrary URLs, artist names or date guesses as concert IDs.
export function takeConcertDayLink(loc = globalThis.location, history = globalThis.history) {
  const params = new URLSearchParams((loc?.hash || "").slice(1));
  if (!params.has("concert")) return null;
  const values = params.getAll("concert");
  const raw = values[0] || "";
  const id = values.length === 1 && raw.length <= 512 && raw.trim() === raw &&
    raw.length > 0 && !/[\u0000-\u001f\u007f]/.test(raw) ? raw : null;
  params.delete("concert");
  const rest = params.toString();
  // Preserve other fragment/query fields and existing Back-navigation state.
  try { history.replaceState(history.state, "", loc.pathname + loc.search + (rest ? "#" + rest : "")); }
  catch { /* a restricted browser can still open the concert */ }
  return { id };
}

export function findConcertDayTarget(link, planned) {
  if (!link?.id || !Array.isArray(planned)) return null;
  return planned.find(c => c?.id === link.id) || null;
}

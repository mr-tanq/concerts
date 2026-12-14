// Deciding, in words. The ranking score is never shown: the card says why a
// night is there, in sentences built only from what the app already knows —
// the match reason the recommender gave, and the Archive of nights you lived.
// Nothing is guessed: with no Archive, there is no "first time" line.

const norm = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const TIMES = ["", "once", "twice"];

export function decisionReasons(c, { primary = "", archive = [], seenOf = () => [], today = "" } = {}) {
  const out = [];
  if (primary) out.push(primary);
  if (!c || c.isFestival || !c.artist || !Array.isArray(archive) || !archive.length) return out;
  const who = norm(c.artist);
  const nights = archive.filter((n) => (!today || String(n.date) <= today) && (seenOf(n) || []).some((a) => norm(a) === who));
  if (!nights.length) {
    out.push("First time live — not in your Archive yet");
  } else {
    const last = nights.map((n) => String(n.date)).sort().at(-1).slice(0, 4);
    const n = nights.length;
    out.push(`You've seen ${c.artist} ${TIMES[n] || `${n} times`}, last in ${last}`);
  }
  return out;
}

export function reasonsHTML(lines, esc) {
  if (!lines.length) return "";
  return `<ul class="ink-reasons" aria-label="Why this night">${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`;
}

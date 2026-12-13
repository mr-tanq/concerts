// Seeking in the Mirror progress bar. Pure helpers, so the timing rules can
// be tested without a browser.
//
// Why seeking felt laggy before: the bar only moved when a new Spotify state
// arrived (every 5 s), and right after a seek Spotify's "currently playing"
// can still report the old position for a second or two, so the bar jumped
// back. Here the bar follows the local clock, a drag shows its own position
// immediately, and polled positions that still describe the old place are
// ignored for a short grace period after a seek.

export const SEEK_GRACE_MS = 4000;      // how long a seek outranks polled positions
export const SEEK_TOLERANCE_MS = 2500;  // a polled position this close confirms the seek
export const KEY_STEP_MS = 5000;        // arrow keys move five seconds

export function seekFraction(clientX, rect) {
  if (!rect || !(rect.width > 0) || !Number.isFinite(clientX)) return 0;
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
}

export function seekTargetMs(fraction, durationMs) {
  if (!(durationMs > 0)) return 0;
  // Never seek onto the very end: Spotify would skip to the next track.
  return Math.round(Math.min(durationMs - 1000, Math.max(0, fraction * durationMs)));
}

export function formatPlaybackTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0:00";
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// Whether a freshly polled position should replace the local clock.
// `pending` is {targetMs, atMs} for the last seek, or null.
export function acceptPolledPosition({ polledMs, expectedMs, pending, nowMs }) {
  if (!pending) return true;
  if (nowMs - pending.atMs >= SEEK_GRACE_MS) return true;
  return Number.isFinite(expectedMs) && Math.abs(polledMs - expectedMs) <= SEEK_TOLERANCE_MS;
}

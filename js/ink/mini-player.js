// mini-player.js — the always-visible mini-player of the 2.0 shell
// (Master Spec §3.2). It shows what is playing and opens the full Mirror.
//
// Battery: the Mirror polls every 5 s while it is open. The mini-player
// never keeps a poll running: every MINI.everyMs, while the page is visible
// and the Mirror is closed, it starts the same listening provider for one
// reading and stops it as soon as a state has settled (or after
// MINI.burstMs). The provider is a singleton owned by the Mirror, so the
// two never run together: the shell stops the mini-player before opening
// the Mirror and starts it again after closing it.

import { mirrorMetadata } from "../mirror-metadata.js";

export const MINI = Object.freeze({ everyMs: 30_000, burstMs: 6_000, settleMs: 1_200 });

/** What the mini-player says for a listening state (pure, tested). */
export function miniLabel(state) {
  if (!state || !state.track) return { idle: true, title: "Mirror", detail: "Nothing playing right now", artwork: null, playing: false };
  const metadata = mirrorMetadata(state);
  return {
    idle: false,
    title: metadata.track,
    detail: metadata.artist || metadata.primaryArtist,
    artwork: typeof state.artwork === "string" && /^https:\/\//.test(state.artwork) ? state.artwork : null,
    playing: state.isPlaying !== false,
  };
}

/**
 * @param {object} o
 * @param {() => {spotify: boolean, android: boolean}} o.sources  which sources are set up
 * @param {(opts: object) => void} o.start   startListeningProvider
 * @param {() => void} o.stop                stopListeningProvider
 * @param {(label: object) => void} o.onLabel
 */
export function createMiniPlayer({ sources, start, stop, onLabel, doc = document, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let running = false, timer = null, burst = null, settle = null, last = null;

  const finish = () => {
    clearTimer(burst); clearTimer(settle); burst = settle = null;
    stop();
    if (running) timer = setTimer(read, MINI.everyMs);
  };

  function read() {
    timer = null;
    if (!running || doc.hidden) return;            // resumes on visibilitychange
    const s = sources();
    if (!s.spotify && !s.android) { last = miniLabel(null); onLabel(last); return; }
    let latest;
    start({
      enableSpotify: s.spotify, enableAndroid: s.android,
      // Both sources may answer: take the arbitrated state after a short settle.
      onState: (state) => {
        latest = state;
        if (!settle) settle = setTimer(() => { last = miniLabel(latest); onLabel(last); finish(); }, MINI.settleMs);
      },
      onError: () => {},
    });
    burst = setTimer(() => { if (latest !== undefined) { last = miniLabel(latest); onLabel(last); } finish(); }, MINI.burstMs);
  }

  const onVisibility = () => {
    if (!running) return;
    if (doc.hidden) { clearTimer(timer); timer = null; return; }
    if (!timer && !burst) read();
  };

  return {
    start() {
      if (running) return;
      running = true;
      doc.addEventListener("visibilitychange", onVisibility);
      read();
    },
    stop() {
      if (!running) return;
      running = false;
      doc.removeEventListener("visibilitychange", onVisibility);
      clearTimer(timer); timer = null;
      if (burst || settle) { clearTimer(burst); clearTimer(settle); burst = settle = null; stop(); }
    },
    get running() { return running; },
    get last() { return last; },
  };
}

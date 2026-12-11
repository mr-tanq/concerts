// Tap a song anywhere in the app and it plays on Spotify.
//
// Connected to Spotify: find the track and start it on the active device.
// If Spotify can't start it here (no device open, no Premium, any error),
// a small note offers "Open in Spotify", a link to the track itself, which
// the phone opens in the Spotify app.
// Not connected: open Spotify straight away, on the track's search.
import { getValidAccessToken, isSpotifyConnected } from "./spotify-auth.js";

export function spotifySearchURL(name, artist) {
  return "https://open.spotify.com/search/" + encodeURIComponent([name, artist].filter(Boolean).join(" "));
}

// Spotify's own track URL for a search hit; nothing else is ever linked.
export function spotifyTrackURL(item) {
  const id = item?.id;
  return typeof id === "string" && /^[A-Za-z0-9]{10,40}$/.test(id) ? "https://open.spotify.com/track/" + id : "";
}

let note, noteTimer;
function showNote(text, { href = "", busy = false, bad = false, hold = 2600 } = {}) {
  if (typeof document === "undefined") return;
  note?.remove();
  clearTimeout(noteTimer);
  note = document.createElement("div");
  note.className = "saving play-note" + (busy ? " is-busy" : "") + (bad ? " is-bad" : "");
  note.setAttribute("role", "status");
  const span = document.createElement("span");
  span.textContent = text;
  note.appendChild(span);
  if (href) {
    const a = document.createElement("a");
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "Open in Spotify ↗";
    note.appendChild(a);
  }
  document.body.appendChild(note);
  const mine = note;
  if (!busy) noteTimer = setTimeout(() => { if (note === mine) { note.remove(); note = null; } }, href ? 7000 : hold);
}

function openOutside(url) {
  window.open(url, "_blank", "noopener");
}

export async function playSong(name, artist) {
  name = String(name ?? "").trim();
  artist = String(artist ?? "").trim();
  if (!name) return;
  // No await before this: the browser only lets a tap open Spotify directly.
  if (!isSpotifyConnected()) { openOutside(spotifySearchURL(name, artist)); return; }

  showNote("Finding it on Spotify…", { busy: true });
  let fallback = spotifySearchURL(name, artist);
  try {
    const token = await getValidAccessToken();
    if (!token) throw new Error("no token");
    const q = encodeURIComponent(artist ? `track:${name} artist:${artist}` : name);
    const found = await fetch(`https://api.spotify.com/v1/search?q=${q}&type=track&limit=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!found.ok) throw new Error("search " + found.status);
    const item = (await found.json())?.tracks?.items?.[0];
    if (!item?.uri) { showNote("Not found on Spotify.", { href: fallback, bad: true }); return; }
    fallback = spotifyTrackURL(item) || fallback;
    const played = await fetch("https://api.spotify.com/v1/me/player/play", {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ uris: [item.uri] }),
    });
    if (played.ok || played.status === 204) { showNote("Playing on Spotify"); return; }
    const why = played.status === 404 ? "Spotify isn't open on a device."
      : played.status === 403 ? "Playing from here needs Premium."
      : "Spotify didn't start it.";
    showNote(why, { href: fallback, bad: true });
  } catch {
    showNote("Couldn't reach Spotify.", { href: fallback, bad: true });
  }
}

// Make an element a play button for a song: tap or Enter/Space.
export function makePlayable(node, name, artist) {
  if (!node || !name) return node;
  node.classList.add("is-playable");
  if (!/^(BUTTON|A)$/.test(node.tagName)) {
    node.setAttribute("role", "button");
    node.tabIndex = 0;
    node.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); playSong(name, artist); }
    });
  }
  node.setAttribute("aria-label", "Play " + name + (artist ? " by " + artist : "") + " on Spotify");
  node.addEventListener("click", (e) => { e.stopPropagation(); playSong(name, artist); });
  return node;
}

// Presentation and lookup metadata only. Never change the provider state,
// external ID, listening history, or source arbitration.
const VIDEO_TAG = "(?:official(?:\\s+(?:music\\s+video|video|audio|lyric\\s+video|lyrics))?|music\\s+video|lyric\\s+video|lyrics|audio|video|hd|4k)";
const BRACKET_TAG = new RegExp("\\s*(?:\\("+VIDEO_TAG+"\\)|\\["+VIDEO_TAG+"\\])\\s*$","i");
const DASH_TAG = new RegExp("\\s+[-–—]\\s+"+VIDEO_TAG+"\\s*$","i");
const DASH = /\s+[-–—]\s+/;
const key = (v) => String(v || "").normalize("NFKD").replace(/\p{M}/gu,"").toLowerCase().replace(/&/g," and ").replace(/[^\p{L}\p{N}]+/gu," ").trim();
const missing = (v) => !v || /^(?:[-–—]+|unknown(?: artist)?|youtube(?: music)?)$/i.test(v.trim());

export function mirrorMetadata(state) {
  const rawArtist = String(state?.artist || "");
  const rawPrimary = String(state?.primaryArtist || "");
  const rawTrack = String(state?.track || "");
  const original = { artist: rawArtist, primaryArtist: rawPrimary || rawArtist, track: rawTrack };
  if (!["youtube_android","youtube_music_android"].includes(state?.source)) return original;

  const credited = !missing(rawArtist) ? rawArtist : !missing(rawPrimary) ? rawPrimary : "";
  const channel = credited.replace(/\s*-\s*topic$/i,"").replace(/vevo$/i,"").trim();
  let track = rawTrack.trim();
  let tagged = false;
  // Only remove terminal video labels; legitimate words inside a title remain.
  for (let i=0;i<4;i++) {
    const next = track.replace(BRACKET_TAG,"").replace(DASH_TAG,"").trim();
    if (next === track) break;
    tagged = true;
    track = next;
  }
  if (!track) return original;
  const parts = track.split(DASH);
  if (parts.length === 2 && parts.every(p => p.trim())) {
    const [artist,title] = parts.map(p=>p.trim());
    const matches = !!key(channel) && key(artist) === key(channel);
    // A generic YouTube video without an artist and without a music hint is
    // ambiguous. Don't guess for long/multi-dash titles or unrelated channels.
    if (matches || (!channel && (tagged || state.source === "youtube_music_android"))) {
      return { artist, primaryArtist: artist, track: title };
    }
  }
  if (!channel) return original;
  return { artist: channel, primaryArtist: !missing(rawPrimary) && key(rawPrimary) !== key(rawArtist) ? rawPrimary : channel, track };
}

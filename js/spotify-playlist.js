import { getValidAccessToken } from "./spotify-auth.js";
import { warmupArtistKey } from "./warmup-setlist-model.js?v=spotify-warmup-20261203";

export function cleanPlaylistSongs(songs) {
  const seen = new Set();
  return (Array.isArray(songs) ? songs : []).flatMap((song) => {
    const name = String(song?.name ?? song ?? "").trim();
    const key = warmupArtistKey(name);
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [name];
  });
}

async function spotifyRequest(url, token, options, fetcher) {
  const response = await fetcher(url, {
    ...options,
    headers: { ...options?.headers, Authorization: "Bearer " + token },
  });
  if (!response.ok) throw new Error(`Spotify request failed (HTTP ${response.status}).`);
  return response.status === 204 ? null : response.json();
}

export async function createSpotifyPlaylist(artist, concert, songs, {
  token,
  fetcher = fetch,
} = {}) {
  const names = cleanPlaylistSongs(songs);
  if (!warmupArtistKey(artist) || !names.length)
    throw new Error("This setlist has no songs to add to a playlist.");
  const accessToken = token || await getValidAccessToken();
  if (!accessToken) throw new Error("Connect Spotify in Mirror first.");

  const uris = [];
  for (const name of names) {
    const query = new URLSearchParams({ q: `track:${name} artist:${artist}`, type: "track", limit: "10" });
    const results = await spotifyRequest(
      `https://api.spotify.com/v1/search?${query}`, accessToken, {}, fetcher
    );
    const track = results?.tracks?.items?.find((item) =>
      item?.uri && item.artists?.some((credited) =>
        warmupArtistKey(credited.name) === warmupArtistKey(artist)
      )
    );
    if (track) uris.push(track.uri);
  }
  if (!uris.length) throw new Error("Spotify could not find any songs from this setlist.");

  const date = String(concert?.date || "").trim();
  const place = [concert?.venue, concert?.city].filter(Boolean).join(", ");
  const playlist = await spotifyRequest("https://api.spotify.com/v1/me/playlists", accessToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: `${artist} — ${date} setlist`,
      description: `Warm-up setlist for ${artist}${place ? ` at ${place}` : ""}${date ? ` on ${date}` : ""}.`,
      public: false,
    }),
  }, fetcher);
  if (!playlist?.id) throw new Error("Spotify did not return the new playlist.");

  for (let start = 0; start < uris.length; start += 100) {
    await spotifyRequest(`https://api.spotify.com/v1/playlists/${encodeURIComponent(playlist.id)}/items`,
      accessToken, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uris: uris.slice(start, start + 100) }),
      }, fetcher);
  }
  return playlist.external_urls?.spotify || `https://open.spotify.com/playlist/${encodeURIComponent(playlist.id)}`;
}

export const spotifyPlaylistScopes = ["playlist-modify-private"];

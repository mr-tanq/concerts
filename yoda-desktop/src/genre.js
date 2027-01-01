// A song's genre from Deezer (public API, no key), remembered per artist.
import { styleFromGenres } from './logic/music.js';
import { load, save } from './store.js';

async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export async function genreOf(artist, title) {
  const key = (artist || '').trim().toLowerCase();
  if (!key) return { genre: null, style: null };
  const cache = load().genres || {};
  if (key in cache) return { genre: cache[key] || null, style: styleFromGenres((cache[key] || '').split(', ')) };
  let names = [];
  try {
    const q = encodeURIComponent(`artist:"${artist}" track:"${title}"`);
    const t = (await getJson(`https://api.deezer.com/search?limit=1&q=${q}`)).data?.[0];
    const ids = [];
    if (t?.album?.id) ids.push(t.album.id);
    else {
      const a = await getJson(`https://api.deezer.com/search/album?limit=3&q=${encodeURIComponent(`artist:"${artist}"`)}`);
      for (const al of a.data || []) ids.push(al.id);
    }
    for (const id of ids.slice(0, 3)) {
      const g = (await getJson(`https://api.deezer.com/album/${id}`)).genres?.data || [];
      names = g.map(x => x.name).filter(Boolean);
      if (names.length) break;
    }
  } catch { return { genre: null, style: null }; } // offline: try again next time
  save({ genres: { ...cache, [key]: names.join(', ') } });
  return { genre: names.join(', ') || null, style: styleFromGenres(names) };
}

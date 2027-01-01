// Song genre -> how the pet moves. Same table as the Android app.
export const Styles = ['headbang', 'guitar', 'dance', 'tango', 'chill'];

const table = [
  ['headbang', ['metal', 'hardcore', 'punk', 'grind', 'thrash', 'sludge', 'doom', 'djent', 'deathcore', 'screamo']],
  ['guitar', ['rock', 'alternative', 'indie', 'grunge', 'blues', 'stoner', 'shoegaze', 'garage', 'math']],
  ['tango', ['latin', 'tango', 'salsa', 'flamenco', 'bossa', 'cumbia', 'bachata', 'brazil', 'samba', 'mexican', 'mexicano', 'reggaeton', 'merengue']],
  ['dance', ['dance', 'pop', 'electro', 'house', 'techno', 'edm', 'rap', 'hip hop', 'hip-hop', 'r&b', 'rnb', 'soul', 'funk', 'disco', 'trap', 'drum', 'dubstep', 'k-pop']],
  ['chill', ['jazz', 'chill', 'lounge', 'ambient', 'classical', 'folk', 'acoustic', 'reggae', 'lo-fi', 'lofi', 'singer', 'new age', 'soundtrack', 'film', 'piano', 'country', 'easy listening']],
];

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Style for a list of genre names (e.g. Deezer's "Rock", "Metal"), or null. First match in table order wins. */
export function styleFromGenres(genres) {
  const all = (genres || []).join(' | ').toLowerCase();
  if (!all.trim()) return null;
  for (const [style, words] of table) {
    if (words.some(w => new RegExp('(^|[^a-z])' + escape(w)).test(all))) return style;
  }
  return null;
}

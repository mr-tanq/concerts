import { countryCode, locationKey } from '../../js/concert-countries.js';

export const artistKey = value => String(value || '').normalize('NFKD')
  .replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export const targetIdentity = (c, artist) =>
  JSON.stringify([artist,c.date,c.venue,c.city,c.country]);

export function setlistURL(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password
      && ['setlist.fm','www.setlist.fm'].includes(u.hostname) ? u.href : null;
  } catch { return null; }
}

const iso = value => {
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(value || ''));
  if (!match) return null;
  const date = `${match[3]}-${match[2]}-${match[1]}`;
  const time = Date.parse(date + 'T12:00:00Z');
  return Number.isFinite(time)
    && new Date(time).toISOString().slice(0,10) === date ? date : null;
};

const fmDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '')
  ? value.split('-').reverse().join('-') : '';

const distance = (date, target) =>
  Math.abs(Date.parse(date + 'T12:00Z') - Date.parse(target + 'T12:00Z')) / 86400000;

const compatibleVenue = (a,b) => {
  const x = artistKey(a), y = artistKey(b);
  return !!x && !!y && (x === y || x.startsWith(y + ' ')
    || y.startsWith(x + ' ') || x.endsWith(' ' + y) || y.endsWith(' ' + x));
};

export function exactEvent(c, artist, item) {
  const expected=countryCode(c.countryCode) || countryCode(c.country);
  const actual=countryCode(item?.venue?.city?.country?.code)
    || countryCode(item?.venue?.city?.country?.name);

  return !!expected && expected===actual && !!item?.id
    && !!setlistURL(item.url) && !!artistKey(artist)
    && artistKey(item.artist?.name)===artistKey(artist)
    && iso(item.eventDate)===c.date;
}

export function selectExactEvent(c, artist, items) {
  let candidates=[...new Map(
    items.filter(item=>exactEvent(c,artist,item))
      .map(item=>[item.id,item])
  ).values()];

  if (candidates.length===1) return candidates[0];
  if (!candidates.length) return null;

  const city=candidates.filter(item=>locationKey(c.city)
    && locationKey(c.city)===locationKey(item.venue?.city?.name));
  if (city.length) candidates=city;
  if (candidates.length===1) return candidates[0];

  const venue=candidates.filter(item=>
    compatibleVenue(c.venue,item.venue?.name));
  return venue.length===1 ? venue[0] : null;
}

export function extractSets(item) {
  const raw = item?.sets?.set ?? item?.set;
  return (Array.isArray(raw) ? raw : raw ? [raw] : []).map((set,i) => {
    const songs = Array.isArray(set.song) ? set.song : set.song ? [set.song] : [];
    const rows = songs.map(song => ({
      title: typeof song === 'string' ? song : song?.name,
      cover: typeof song?.cover?.name === 'string' ? song.cover.name.trim() : null
    })).filter(row => typeof row.title === 'string' && row.title.trim());
    const covers = rows.map(row => row.cover && row.cover.length <= 300
      && !/[\u0000-\u001f\u007f]/.test(row.cover) ? row.cover : null);
    return {
      name: String(set.name || (set.encore ? `Encore ${set.encore}`
        : i ? `Set ${i+1}` : 'Set')),
      songs: rows.map(row => row.title.trim()),
      ...(covers.some(Boolean) ? {coverArtists:covers} : {})
    };
  }).filter(set=>set.songs.length);
}

// A setlist with fewer songs than this is treated as incomplete (often only
// the songs someone noted down). A fuller setlist of the same artist from the
// same tour or a nearby date is then shown instead, clearly as a reference.
export const MIN_COMPLETE_SONGS = 5;
const complete = result => (result?.songCount || 0) >= MIN_COMPLETE_SONGS;

function saved(c, artist, item, matchType, evidence) {
  const sets = extractSets(item);
  return {
    artist, sets, songCount: sets.reduce((n,s)=>n+s.songs.length,0),
    sourceUrl: setlistURL(item.url), setlistFmId: item.id,
    matchingVersion: 5, coverMetadataVersion: 1, matchType, targetIdentity: targetIdentity(c,artist),
    tourEvidence: evidence || null,
    sourceEvent: {
      artist:item.artist.name, date:iso(item.eventDate),
      venue:item.venue?.name || '', city:item.venue?.city?.name || '',
      country:item.venue?.city?.country?.code || '', tour:item.tour?.name || ''
    }
  };
}

export async function resolveSetlist(c, artist, get, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0,10);
  if (!fmDate(c.date) || iso(fmDate(c.date)) !== c.date)
    throw new Error('Invalid concert date');

  const search = async params => {
    const u = new URL('https://api.setlist.fm/rest/1.0/search/setlists');
    for (const [key,value] of Object.entries(params))
      if (value) u.searchParams.set(key,String(value));
    const json = await get(u.href);
    if (json === null) return { items:[], more:false };
    if (!json || !Object.hasOwn(json,'setlist'))
      throw new Error('Unexpected setlist search response');
    const items = Array.isArray(json.setlist)
      ? json.setlist : json.setlist ? [json.setlist] : [];
    return {
      items,
      more: Number(json.page) * Number(json.itemsPerPage) < Number(json.total)
    };
  };

  const hydrate = async item => {
    if (extractSets(item).length) return item;
    const full = await get('https://api.setlist.fm/rest/1.0/setlist/'
      + encodeURIComponent(item.id));
    if (full === null) return item;
    if (full.id !== item.id) throw new Error('Wrong setlist detail response');
    return full;
  };

  const nearbyReference = async () => {
    const windowDays=30;
    const target=Date.parse(c.date+'T12:00Z');
    const years=[...new Set([-windowDays,windowDays].map(days=>
      new Date(target+days*86400000).getUTCFullYear()))];
    const options=new Map();

    const eligible=item=>{
      const date=iso(item?.eventDate);
      const gap=date && distance(date,c.date);
      return !!item?.id && !!setlistURL(item.url)
        && artistKey(item.artist?.name)===artistKey(artist)
        && !!date && date<=today && gap>0 && gap<=windowDays;
    };

    for (const year of years) {
      for (let p=1;p<=3;p++) {
        const response=await search({artistName:artist,year,p});
        for (const item of response.items)
          if (eligible(item)) options.set(item.id,item);
        if (!response.more) break;
      }
    }

    const candidates=[...options.values()].sort((a,b)=>
      distance(iso(a.eventDate),c.date)-distance(iso(b.eventDate),c.date)
      || String(a.id).localeCompare(String(b.id)));

    const playable=candidates.filter(item=>extractSets(item).length);
    let first=null;
    // Closest playable show first; a complete one wins over a closer partial one.
    for (const candidate of [...playable,...candidates.filter(i=>!playable.includes(i)).slice(0,3)]) {
      const full=await hydrate(candidate);
      if (!eligible(full) || !extractSets(full).length) continue;
      const result=saved(c,artist,full,'similar-show',{
        kind:'nearby-date',confirmed:false,maxDistanceDays:windowDays
      });
      if (complete(result)) return result;
      first ||= result;
    }
    return first;
  };

  const country=countryCode(c.countryCode) || countryCode(c.country);
  if (!country) return null;

  const events=new Map();
  for (let p=1;p<=3;p++) {
    const response=await search({
      artistName:artist,date:fmDate(c.date),countryCode:country,p
    });
    for (const item of response.items)
      if (exactEvent(c,artist,item)) events.set(item.id,item);

    if (!response.more) break;
    if (p===3)
      throw new Error('Exact search incomplete; cannot resolve ambiguity');
  }

  const eligible=[...events.values()];
  let anchor=selectExactEvent(c,artist,eligible);
  if (eligible.length && !anchor) return null;

  if (anchor) {
    const full=await hydrate(anchor);
    const selected=selectExactEvent(c,artist,
      eligible.map(item=>item.id===anchor.id ? full : item));
    if (!selected || selected.id!==anchor.id)
      throw new Error('Event details changed identity');
    anchor=selected;
    if (extractSets(anchor).length) {
      const exact=saved(c,artist,anchor,'exact');
      if (complete(exact)) return exact;
      // Only a few songs were noted for this night: look for a fuller
      // setlist of the same tour or a nearby date, and keep the partial one.
      const fuller=await referenceFor(anchor);
      if (fuller && fuller.songCount > exact.songCount)
        return {...fuller, exactPartial:{
          songCount:exact.songCount, sets:exact.sets,
          sourceUrl:exact.sourceUrl, setlistFmId:exact.setlistFmId
        }};
      return exact;
    }
  }
  return referenceFor(anchor);

  async function referenceFor(anchor) {

  const explicitTour = artistKey(artist) === artistKey(c.artist)
    ? c.tourName || c.tour?.name : null;
  const tour = anchor?.tour?.name || explicitTour;
  if (!artistKey(tour)) return nearbyReference();

  const evidence = anchor
    ? {kind:'target-event',id:anchor.id,tour}
    : {kind:'concert-tour',tour};

  const options = new Map();
  for (let p=1;p<=3;p++) {
    const response = await search({artistName:artist,tourName:tour,p});
    for (const item of response.items) {
      const date = iso(item.eventDate), gap = date && distance(date,c.date);
      if (item.id && setlistURL(item.url)
        && artistKey(item.artist?.name) === artistKey(artist)
        && artistKey(item.tour?.name) === artistKey(tour)
        && date <= today && gap > 0 && gap <= 60)
        options.set(item.id,{item,gap});
    }
    if (!response.more) break;
  }

  const candidates = [...options.values()].sort((a,b)=>
    a.gap-b.gap || String(a.item.id).localeCompare(String(b.item.id)));

  let first = null;
  for (const {item} of candidates.slice(0,3)) {
    const full = await hydrate(item), date = iso(full.eventDate);
    if (artistKey(full.artist?.name) !== artistKey(artist)
      || artistKey(full.tour?.name) !== artistKey(tour)
      || !date || date > today || distance(date,c.date) <= 0
      || distance(date,c.date) > 60 || !setlistURL(full.url)) continue;
    if (!extractSets(full).length) continue;
    const result = saved(c,artist,full,'tour-reference',evidence);
    if (complete(result)) return result;
    first ||= result;
  }
  // A known tour never falls back to shows outside it.
  return first;
  }
}

export function shouldCheckSetlist(previous, c, artist, now = Date.now()) {
  if (!previous) return true;
  // The owner's own edit (js/setlist-edit.js) is final: never re-checked or replaced.
  if (previous.matchType === 'manual') return false;
  if (previous.lastError && now-Date.parse(previous.lastAttemptAt) < 3600000)
    return false;
  const validVersion = previous.matchingVersion === 5
    || (previous.matchingVersion === 4 && previous.matchType === 'exact' && previous.sets?.length);
  if (previous.targetIdentity !== targetIdentity(c,artist) || !validVersion) return true;
  // A complete exact setlist is final; a partial one is re-checked like a
  // reference, until setlist.fm has more or a fuller reference is found.
  if (previous.matchType === 'exact' && previous.sets?.length
    && (previous.songCount ?? MIN_COMPLETE_SONGS) >= MIN_COMPLETE_SONGS) return false;

  const recent = now-Date.parse(c.date+'T12:00Z') < 30*86400000;
  const interval = ['tour-reference','similar-show'].includes(previous.matchType) || recent
    ? 86400000 : 7*86400000;
  const age = now-Date.parse(previous.lastExactCheckAt || previous.checkedAt);
  return !Number.isFinite(age) || age >= interval;
}


// Old confirmed sets retain their song order and provenance. Refresh only
// cover credits by the stored ID, within the regular job's request budget.
export function shouldCheckCovers(previous,c,artist,now=Date.now()) {
  return previous?.matchType === 'exact' && previous.coverMetadataVersion !== 1
    && previous.targetIdentity === targetIdentity(c,artist)
    && [4,5].includes(previous.matchingVersion)
    && typeof previous.setlistFmId === 'string' && !!previous.setlistFmId
    && previous.sets?.length && !shouldCheckSetlist(previous,c,artist,now)
    && (!previous.coverMetadataCheckedAt
      || now-Date.parse(previous.coverMetadataCheckedAt) >= 7*86400000);
}

export async function refreshCoverMetadata(previous,c,artist,get,now=Date.now()) {
  const checkedAt = new Date(now).toISOString();
  const item = await get('https://api.setlist.fm/rest/1.0/setlist/'
    + encodeURIComponent(previous.setlistFmId));
  const kept = {...previous,coverMetadataCheckedAt:checkedAt};
  if (!exactEvent(c,artist,item) || item.id !== previous.setlistFmId) return kept;
  const sets = extractSets(item);
  const shape = sets => JSON.stringify(sets.map(set => [set.name,set.songs]));
  if (shape(sets) !== shape(previous.sets)) return kept;
  return {...kept,coverMetadataVersion:1,sets:previous.sets.map((set,i) => {
    const {coverArtists:old,...rest} = set;
    return {...rest,...(sets[i].coverArtists ? {coverArtists:sets[i].coverArtists} : {})};
  })};
}

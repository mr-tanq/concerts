// Shared, conservative live-billing validation. Not a global listening-history
// identity merger: spelling corrections below require a verified concert context.
export const billingKey = value => String(value || '').normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g,' ').trim();

const aliases = [
  // https://www.mojo.nl/concerten/nothing-but-thieves
  {head:'nothing but thieves', names:['gang of youths'], canonical:'Gang of Youths'},
  {head:'nothing but thieves', names:['tom a smith','tom a. smith'], canonical:'Tom A. Smith'},
  // https://baroeg.nl/productie/oh-hiroshima-torzs/
  // https://zik-zak.be/agenda/oh-hiroshima-swe-torz-hun/ (body spells TÖRZS)
  {head:'oh hiroshima', names:['torz','torzs'], canonical:'TÖRZS'},
  // https://muziekgieterij.nl/event/igorrr-secret-chiefs-3-fange-2027-04-02/
  {head:'igorrr', names:['secret chief 3','secret chiefs 3'], canonical:'Secret Chiefs 3'},
  {head:null,names:['sons of the town hall','sons of town hall'],canonical:'Sons of Town Hall'}
];
const headKey = c => billingKey(c?.lineup?.[0] || c?.artist);
export function canonicalSupportName(name, concert) {
  const clean=String(name || '').replace(/\s+/g,' ').trim(), k=billingKey(clean);
  return aliases.find(a=>(a.head===null || a.head===headKey(concert)) && a.names.includes(k))?.canonical || clean;
}
export function supportNameCandidates(name,concert) {
  const canonical=canonicalSupportName(name,concert);
  const a=aliases.find(a=>(a.head===null || a.head===headKey(concert)) && billingKey(a.canonical)===billingKey(canonical));
  return [...new Set([canonical,...(a?.names || [])])];
}

// Only an explicit second role marks a boundary. Never split ordinary names
// on "and", "en", "&" or "/" (e.g. Simon & Garfunkel, AC/DC).
export function splitSupportLabel(raw) {
  return String(raw || '').replace(/\s+/g,' ').trim()
    .replace(/^(?:support act|voorprogramma|opener)\s*[:–-]?\s+/i,'')
    .split(/\s+(?:en|and|&)\s+(?:opener|support act|voorprogramma)\s*[:–-]?\s+/i)
    .map(s=>s.trim()).filter(Boolean);
}
export function isSupportPlaceholder(name) {
  return /^(support|support act|voorprogramma|opener|tba|special guest|unknown|none|geen(?: voorprogramma| support(?: act)?)?|no support(?: act)?|nog niet bekend)$/.test(billingKey(name));
}
export function normalizeSupportNames(names,concert) {
  const map=new Map();
  for(const raw of names || []) for(const piece of splitSupportLabel(raw)) {
    const name=canonicalSupportName(piece,concert), k=billingKey(name);
    if(k && !isSupportPlaceholder(name) && k!==headKey(concert) && !map.has(k))map.set(k,name);
  }
  return [...map.values()];
}

// Explicit tribute-billing markers, not loose fuzzy matches to artist names.
// Festivals are excluded: a tribute act on a festival bill must not hide
// unrelated real performers. Never delete or rewrite a user's saved plans.
export function isTributeBilling(c) {
  if(c?.isFestival)return false;
  const labels=[c?.artist,c?.eventName,c?.lineup?.[0]];
  const marker=[...(c?.lineup || []).slice(1),...(c?.supportingArtists || [])].some(n=>billingKey(n)==='band undercoversessie');
  return marker || labels.some(raw=>{
    const k=billingKey(raw);
    return /(?:^|\s)undercoversessie$/.test(k)
      || /(?:^|\s)(?:a tribute to|tribute to|ode aan)\s+\S/.test(k);
  });
}

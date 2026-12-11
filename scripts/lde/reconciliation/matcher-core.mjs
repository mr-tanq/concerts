// LDE.3c B1 — offline, deterministic matcher reference core.
// No database access, runtime integration, writes or automatic approvals.
// Inputs must be a single owner's committed observation snapshot, mapped by
// the future server adapter; recordingId must be a trusted vault identity.
export const MATCHER_VERSION = "m1-reference-v2";
const BROAD_MS = 120_000;
const PROVISIONAL_MS = 2_000;
const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const validId = x => typeof x === "string" && x.length > 0;
const validMs = x => Number.isSafeInteger(x);
const pairKey = (c,l) => JSON.stringify([c,l]);
const fail = code => { throw new Error(code); };

function snapshot(rows) {
  if (!Array.isArray(rows)) fail("lde_matcher_invalid_snapshot");
  const byId = new Map();
  for (const row of rows) {
    if (!row || !validId(row.id) || !validId(row.ownerId) ||
        !validId(row.source) || byId.has(row.id)) fail("lde_matcher_invalid_snapshot");
    if (row.startMs != null && !validMs(row.startMs)) fail("lde_matcher_invalid_time");
    if (row.durationMs != null && (!validMs(row.durationMs) || row.durationMs <= 0))
      fail("lde_matcher_invalid_duration");
    byId.set(row.id, row);
  }
  if (new Set(rows.map(r => r.ownerId)).size > 1) fail("lde_matcher_mixed_owners");
  return byId;
}

const comparable = r => r.committed === true && r.content === "music" &&
  validId(r.recordingId) && validMs(r.startMs);
const eligible = r => comparable(r) &&
  // Explicit null means the source did not report the flag. Both supported
  // sources may omit these values. Unknown is review-only, never auto-approved.
  [r.skipped,r.offline,r.privateSession].every(v => v === false || v === null) &&
  r.excluded === false && r.duplicateSuspect === false;

function lowerBound(rows, t) {
  let lo=0, hi=rows.length;
  while (lo<hi) {
    const mid=lo+Math.floor((hi-lo)/2);
    if (rows[mid].startMs<t) lo=mid+1; else hi=mid;
  }
  return lo;
}

export function proposeMatches(rows) {
  snapshot(rows);
  const index = new Map();
  for (const r of rows) {
    if (r.source !== "lastfm_export" || !comparable(r)) continue;
    if (!index.has(r.recordingId)) index.set(r.recordingId, []);
    index.get(r.recordingId).push(r);
  }
  for (const group of index.values()) group.sort((a,b)=>a.startMs-b.startMs||cmp(a.id,b.id));
  const candidates=[], degrees=new Map();
  let examined=0;
  const inc=id=>degrees.set(id,(degrees.get(id)||0)+1);
  for (const c of rows) {
    if (c.source !== "companion" || !comparable(c)) continue;
    const group=index.get(c.recordingId)||[];
    for (let i=lowerBound(group,c.startMs-BROAD_MS); i<group.length; i++) {
      const l=group[i];
      if (l.startMs>c.startMs+BROAD_MS) break;
      const deltaMs=Math.abs(c.startMs-l.startMs);
      const durationCapMs=Math.min(BROAD_MS,(c.durationMs??150_000)/2,(l.durationMs??150_000)/2);
      if(++examined>1_000_000) fail("lde_matcher_candidate_limit");
      // Ineligible neighbors still block reciprocal uniqueness: removing a
      // duplicate suspect must never manufacture an apparently unique pair.
      inc(c.id); inc(l.id);
      if(!eligible(c)||!eligible(l)) continue;
      candidates.push({key:pairKey(c.id,l.id),companionId:c.id,lastfmId:l.id,deltaMs,
        durationCapMs,unknownSourceFlags:[c.skipped,c.offline,c.privateSession,l.skipped,l.offline,l.privateSession].includes(null),qualificationOK:c.qualification==="qualified"&&l.qualification==="source_asserted"});
    }
  }
  return candidates.map(p=>({...p,category:
    degrees.get(p.companionId)!==1||degrees.get(p.lastfmId)!==1?"ambiguous":
    p.deltaMs>Math.min(PROVISIONAL_MS,p.durationCapMs)?"outside_proposal_window":
    !p.qualificationOK?"qualification_review":"proposed_pair"
  })).sort((a,b)=>a.deltaMs-b.deltaMs||cmp(a.key,b.key));
}

// Replay explicit review events against the exact current candidate set.
// Events are ordered by the caller's durable ledger sequence. The adapter
// must bind that ledger to an immutable input fingerprint before persistence.
// Stale/invalid approvals fail closed, never silently change canonical totals.
export function previewReviewedMatches(rows, events=[]) {
  const byId=snapshot(rows);
  if (!Array.isArray(events)) fail("lde_matcher_invalid_ledger");
  const candidates=proposeMatches(rows);
  const proposed=new Map(candidates.filter(p=>p.category==="proposed_pair").map(p=>[p.key,p]));
  const seen=new Set(), active=new Map(), occupied=new Set();
  for (const event of events) {
    if (!event || !validId(event.id) || seen.has(event.id)) fail("lde_matcher_invalid_ledger");
    seen.add(event.id);
    if (event.action==="approve") {
      const pair=proposed.get(pairKey(event.companionId,event.lastfmId));
      if (!pair || occupied.has(pair.companionId)||occupied.has(pair.lastfmId))
        fail("lde_matcher_approval_not_eligible");
      active.set(event.id,pair);
      occupied.add(pair.companionId); occupied.add(pair.lastfmId);
    } else if (event.action==="revoke") {
      const pair=active.get(event.approvalId);
      if (!pair) fail("lde_matcher_invalid_revocation");
      active.delete(event.approvalId);
      occupied.delete(pair.companionId); occupied.delete(pair.lastfmId);
    } else fail("lde_matcher_invalid_ledger");
  }
  // A preview of evidence membership only, NOT a build or play-count projection.
  // Non-music/uncommitted/etc. inputs are left untouched as singleton groups.
  const groups=[];
  for (const [approvalId,pair] of active) {
    groups.push({primaryId:pair.companionId,evidenceIds:[pair.companionId,pair.lastfmId],approvalId});
  }
  for (const id of byId.keys()) if (!occupied.has(id))
    groups.push({primaryId:id,evidenceIds:[id],approvalId:null});
  groups.sort((a,b)=>cmp(a.primaryId,b.primaryId));
  const all=groups.flatMap(g=>g.evidenceIds);
  if (all.length!==rows.length || new Set(all).size!==rows.length ||
      groups.length!==rows.length-active.size) fail("lde_matcher_conservation");
  return {version:MATCHER_VERSION,candidates,groups,
    observationCount:rows.length,reviewedPairCount:active.size,groupCount:groups.length};
}

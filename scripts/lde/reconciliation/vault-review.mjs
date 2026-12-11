// LDE.3c B2a: privileged, LOCAL, read-only snapshot adapter.
// Not an RPC, browser module, migration or production job. No network I/O.
// The caller must use the existing private PostgreSQL connection/runbook.
// The result contains private IDs/times and must never enter CI or GitHub.
import { createHash } from "node:crypto";
import { MATCHER_VERSION, previewReviewedMatches } from "./matcher-core.mjs";

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROWS=400000;
const HEX64=/^[0-9a-f]{64}$/;
const ID=/^[1-9][0-9]*$/;
const fail=code=>{throw new Error(code);};
const hash=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const cmp=(a,b)=>a<b?-1:a>b?1:0;

export function vaultSnapshotSql(ownerId) {
  if(typeof ownerId!=="string"||!UUID.test(ownerId)) fail("lde_matcher_owner_required");
  // A single statement gives a consistent MVCC snapshot. Only a current m0/q1
  // active build is usable. Bound the returned working set; no partial review.
  return `with active as (
    select b.id,b.input_fingerprint,b.owner_id
    from lde.owner_state os join lde.builds b
      on b.id=os.active_build_id and b.owner_id=os.owner_id
    where os.owner_id='${ownerId}'::uuid and not os.needs_rebuild
      and b.status='active' and b.matcher_version='m0' and b.qualifier_version='q1'
      and b.input_fingerprint=lde._fingerprint(os.owner_id,'m0','q1')
  ), selected as materialized (
    select o.id::text as id,o.owner_id::text as "ownerId",
      o.source_kind::text as source,o.content::text as content,
      r.id::text as "recordingId",
      extract(epoch from o.start_est)*1000 as "startMs",
      st.duration_ms as "durationMs",true as committed,
      o.skipped,o.offline,o.private_session as "privateSession",
      (l.id is null or (l.flags & 34)<>0 or exists(
        select 1 from lde.decisions d where d.owner_id=o.owner_id
        and d.revoked_at is null and d.kind='exclude_observation'
        and d.payload->>'observation_id'=o.id::text)) as excluded,
      (l.id is null or (l.flags & 1)<>0) as "duplicateSuspect",
      case when l.recording_id=r.id then l.qualification::text end as qualification
    from active a join lde.observations o on o.owner_id=a.owner_id
    join lde.import_batches b on b.id=o.batch_id and b.owner_id=o.owner_id
      and b.source_kind=o.source_kind and b.status='committed'
    left join lde.source_tracks st on st.id=o.source_track_id and st.owner_id=o.owner_id
      and st.source_kind=o.source_kind
    left join lde.recordings r on r.id=st.recording_id and r.owner_id=o.owner_id
    left join lde.listens l on l.build_id=a.id and l.id=o.id
    where o.content='music'
    order by o.id limit ${MAX_ROWS+1}
  )
  select jsonb_build_object('ownerId','${ownerId.toLowerCase()}',
    'buildId',(select id::text from active),
    'buildFingerprint',(select encode(input_fingerprint,'hex') from active),
    'rows',coalesce((select jsonb_agg(to_jsonb(s) order by s.id) from selected s),'[]'::jsonb));`;
}

// Canonicalize the exact, minimal adapter contract; refuse unknown columns.
// A fingerprint is a stale-input guard, not authentication or a signature.
const FIELDS=["id","ownerId","source","content","recordingId","startMs","durationMs",
  "committed","skipped","offline","privateSession","excluded","duplicateSuspect","qualification"];
const boolOrNull=v=>v===null||typeof v==="boolean";
export function bindVaultSnapshot(snapshot, expectedOwner) {
  if(typeof expectedOwner!=="string"||!UUID.test(expectedOwner)||
      !snapshot||snapshot.ownerId!==expectedOwner.toLowerCase()||
      typeof snapshot.buildId!=="string"||!ID.test(snapshot.buildId)||
      typeof snapshot.buildFingerprint!=="string"||!HEX64.test(snapshot.buildFingerprint)||
      !Array.isArray(snapshot.rows)||snapshot.rows.length>MAX_ROWS)
    fail("lde_matcher_snapshot_unavailable");
  const rows=snapshot.rows.map(r=>{
    if(!r||Object.keys(r).length!==FIELDS.length||FIELDS.some(k=>!Object.hasOwn(r,k))||
        typeof r.id!=="string"||!ID.test(r.id)||r.ownerId!==snapshot.ownerId||
        r.committed!==true||r.content!=="music"||typeof r.source!=="string"||
        (r.recordingId!==null&&(typeof r.recordingId!=="string"||!ID.test(r.recordingId)))||
        (r.startMs!==null&&!Number.isSafeInteger(r.startMs))||
        (r.durationMs!==null&&(!Number.isSafeInteger(r.durationMs)||r.durationMs<=0))||
        ![r.skipped,r.offline,r.privateSession].every(boolOrNull)||
        typeof r.excluded!=="boolean"||typeof r.duplicateSuspect!=="boolean"||
        ![null,"qualified","source_asserted","not_qualified","indeterminate"].includes(r.qualification))
      fail("lde_matcher_invalid_vault_row");
    return Object.fromEntries(FIELDS.map(k=>[k,r[k]]));
  }).sort((a,b)=>cmp(a.id,b.id));
  if(new Set(rows.map(r=>r.id)).size!==rows.length)fail("lde_matcher_invalid_vault_row");
  const fingerprint=hash([MATCHER_VERSION,snapshot.ownerId,snapshot.buildId,snapshot.buildFingerprint,rows.map(r=>FIELDS.map(k=>r[k]))]);
  return {ownerId:snapshot.ownerId,fingerprint,rows};
}

export function newReviewLedger(snapshot,ownerId) {
  const b=bindVaultSnapshot(snapshot,ownerId);
  return {version:MATCHER_VERSION,ownerId:b.ownerId,fingerprint:b.fingerprint,events:[]};
}
function cleanEvent(event) {
  if(!event||typeof event.id!=="string"||!event.id.length||event.id.length>128)
    fail("lde_matcher_invalid_ledger");
  const keys=event.action==="approve"?["id","action","companionId","lastfmId"]:
    event.action==="revoke"?["id","action","approvalId"]:null;
  if(!keys||Object.keys(event).length!==keys.length||
      keys.some(k=>typeof event[k]!=="string"||!event[k].length||event[k].length>128))
    fail("lde_matcher_invalid_ledger");
  return Object.fromEntries(keys.map(k=>[k,event[k]]));
}
function checked(snapshot,ownerId,ledger) {
  const b=bindVaultSnapshot(snapshot,ownerId);
  if(!ledger||ledger.version!==MATCHER_VERSION||ledger.ownerId!==b.ownerId||
      ledger.fingerprint!==b.fingerprint||!Array.isArray(ledger.events)||
      Object.keys(ledger).length!==4||ledger.events.length>MAX_ROWS*2)
    fail("lde_matcher_stale_ledger");
  return {b,events:ledger.events.map(cleanEvent)};
}
export function replayVaultReview(snapshot,ownerId,ledger) {
  const {b,events}=checked(snapshot,ownerId,ledger);
  return previewReviewedMatches(b.rows,events);
}
export function appendVaultReview(snapshot,ownerId,ledger,event) {
  const {b,events}=checked(snapshot,ownerId,ledger);
  const next=[...events,cleanEvent(event)];
  // Validate before returning a new serializable ledger; original is unchanged.
  previewReviewedMatches(b.rows,next);
  return {version:MATCHER_VERSION,ownerId:b.ownerId,fingerprint:b.fingerprint,events:next};
}

// B2b prototype: local SQL generation only, no connection or automatic writes.
// Only use with a privately loaded snapshot and a trusted database session.
// SQL prototype is not a production migration or Data API contract.
import { bindVaultSnapshot, replayVaultReview, appendVaultReview } from "./vault-review.mjs";
import { MATCHER_VERSION } from "./matcher-core.mjs";
const fail=code=>{throw new Error(code);};
const literal=x=>"'"+x.replaceAll("'","''")+"'";
const eventId=x=>typeof x==="string"&&/^[A-Za-z0-9._:-]{1,128}$/.test(x);
const bigint=x=>typeof x==="string"&&/^(0|[1-9][0-9]{0,18})$/.test(x)&&BigInt(x)<=9223372036854775807n;
const id=x=>bigint(x)&&x!=="0";
const requireId=x=>{if(!id(x))fail("lde_matcher_invalid_id");return x+"::bigint";};

export function loadReviewSql(snapshot,ownerId) {
  const b=bindVaultSnapshot(snapshot,ownerId);
  return `select jsonb_build_object('revision',coalesce(max(seq),0)::text,
    'ledger',jsonb_build_object('version',${literal(MATCHER_VERSION)},'ownerId',${literal(b.ownerId)},
      'fingerprint',${literal(b.fingerprint)},'events',coalesce(jsonb_agg(
        case when action='approve' then jsonb_build_object('id',event_id,'action',action,
          'companionId',companion_id::text,'lastfmId',lastfm_id::text)
        else jsonb_build_object('id',event_id,'action',action,'approvalId',approval_id) end
        order by seq),'[]'::jsonb)))
    from lde.matcher_review_events where owner_id=${literal(b.ownerId)}::uuid
      and snapshot_hash=${literal(b.fingerprint)};`;
}
export function appendReviewSql(snapshot,ownerId,loaded,event) {
  const b=bindVaultSnapshot(snapshot,ownerId);
  if(!loaded||!bigint(loaded.revision)||!eventId(event?.id)||
    (event.action==="revoke"&&!eventId(event.approvalId)))
    fail("lde_matcher_invalid_persistence_input");
  replayVaultReview(snapshot,ownerId,loaded.ledger);
  appendVaultReview(snapshot,ownerId,loaded.ledger,event);
  // No automatic rebase: optimistic revision conflict requires reloading
  // both the current snapshot and the persisted ledger before any new review.
  const approve=event.action==="approve";
  return `select lde._matcher_review_append(
    ${literal(b.ownerId)}::uuid,${literal(b.fingerprint)},${requireId(snapshot.buildId)},
    ${literal(snapshot.buildFingerprint)},${literal(MATCHER_VERSION)},${loaded.revision}::bigint,
    ${literal(event.id)},${literal(event.action)},${approve?requireId(event.companionId):"null"},
    ${approve?requireId(event.lastfmId):"null"},${approve?"null":literal(event.approvalId)});`;
}

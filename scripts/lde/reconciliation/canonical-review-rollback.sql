-- Rehearsal only; run before review-ledger-prototype-rollback.sql.
-- Removes proposed identity decisions, never raw history or existing builds.
begin;
drop function lde._canonical_review_summary(uuid,text,bigint,bigint);
drop function lde._canonical_review_rows(uuid,text,bigint,bigint);
drop function lde._identity_review_append(uuid,bigint,text,text,bigint,bigint,text,text,text);
drop function lde._identity_review_active(uuid);
drop function lde._identity_review_hash(uuid,bigint,bigint);
drop table lde.identity_review_events;
commit;

-- Rehearsal only. Drops experimental review history, not listening data.
-- Do not run against production.
begin;
drop function lde._matcher_review_append(uuid,text,bigint,text,text,bigint,text,text,bigint,bigint,text);
drop function lde._matcher_review_candidate(jsonb,bigint,bigint);
drop function lde._matcher_review_hash(jsonb);
drop function lde._matcher_review_snapshot(uuid);
drop table lde.matcher_review_events;
commit;

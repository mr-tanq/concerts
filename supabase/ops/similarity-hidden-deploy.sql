-- Owner-only passed suggestions. No source event, affinity, or action is
-- written to the public repository by this feature.
begin;
create table lde.similarity_hidden (
 owner_id uuid not null references lde.owner_state(owner_id) on delete cascade,
 event_id text not null check(length(event_id) between 1 and 200),
 end_date date not null,
 hidden_at timestamptz not null default now(),
 primary key(owner_id,event_id)
);
alter table lde.similarity_hidden enable row level security;
create policy similarity_hidden_owner on lde.similarity_hidden for all to authenticated
 using(owner_id=(select auth.uid())) with check(owner_id=(select auth.uid()));
revoke all on lde.similarity_hidden from public,anon,authenticated,service_role;
create function public.lde_similarity_hidden_read() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,pg_temp as $$
declare o uuid:=lde._owner();
begin
 return coalesce((select jsonb_agg(event_id order by event_id) from lde.similarity_hidden
 where owner_id=o and end_date>=current_date-1),'[]'::jsonb);
end $$;
create function public.lde_similarity_hide(p_event_id text,p_end_date date,p_hidden boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare o uuid:=lde._owner();
begin
 if p_event_id is null or length(p_event_id)>200 or p_event_id !~ '^rec-(podiuminfo|festivalinfo|officialfestival)-[A-Za-z0-9._:-]+$'
 or p_end_date is null or p_end_date<current_date-1 or p_end_date>current_date+730 or p_hidden is null
 then raise exception 'lde_invalid_similarity_decision' using errcode='22023'; end if;
 if not exists(select 1 from lde.owner_state where owner_id=o)
 then raise exception 'lde_similarity_seed_unavailable' using errcode='22023'; end if;
 perform lde._lock(o);
 delete from lde.similarity_hidden where owner_id=o and end_date<current_date-1;
 if p_hidden then
   if (select count(*) from lde.similarity_hidden where owner_id=o)>=4000
     and not exists(select 1 from lde.similarity_hidden where owner_id=o and event_id=p_event_id)
   then raise exception 'lde_similarity_capacity' using errcode='53400'; end if;
   perform lde._require_capacity();
   insert into lde.similarity_hidden(owner_id,event_id,end_date) values(o,p_event_id,p_end_date)
   on conflict(owner_id,event_id) do update set end_date=greatest(lde.similarity_hidden.end_date,excluded.end_date);
 else delete from lde.similarity_hidden where owner_id=o and event_id=p_event_id;
 end if;
 return jsonb_build_object('hidden',p_hidden);
end $$;
revoke all on function public.lde_similarity_hidden_read(),public.lde_similarity_hide(text,date,boolean) from public,anon,authenticated,service_role;
grant execute on function public.lde_similarity_hidden_read(),public.lde_similarity_hide(text,date,boolean) to authenticated;
commit;

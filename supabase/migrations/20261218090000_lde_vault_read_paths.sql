-- =====================================================================
-- Vault read paths: faster owner reads over the existing (packed)
-- projections. No table, column, index, row, grant, cron schedule or
-- counting rule changes; no projection step changes; nothing is stored.
--
-- Measured on the production-shaped synthetic history (about 341,000
-- listens; scripts/lde/bench/vault-read-benchmark.mjs), two read functions
-- did work that does not depend on the request:
--
--   1. lde._proj_rank (lde_top, Wrapped, discovery) joined the name of
--      EVERY entity of the period (about 54,000 recordings all time) only
--      to break ties by name, then kept the first p_limit. It now ranks by
--      the numeric keys first (no join), keeps the rows that can still be
--      in the first p_limit (rank() <= p_limit keeps every row tied with
--      the last place), and joins names only for those. Same order, same
--      tie-break (key collate "C"), same filter, same items.
--
--   2. lde_weekly_artist_series recomputed the run's first and last week
--      on every page by calling lde._week_anchor for each of the run's
--      artist-year rows. The anchor depends on the week-year only, so the
--      extremes are now taken per week-year first (one anchor per year).
--      Same values. The page size cap rises from 500 to 2,000 artists; the
--      pair cap per page (lde._week_page_pairs(), 20,000) is unchanged, so
--      a page is no larger in weeks than before, and fewer round trips
--      read the same series. A client asking for 500 gets exactly the
--      pages it got before.
--
-- Packed builds (Deep Listening) and row builds read the same way: both
-- functions read lde._entities / lde.proj_week as before. q1/q2 qualifier
-- versions are not read here. Owner-only: SECURITY DEFINER bodies keep
-- lde._owner() and lde._proj_ready(); grants are preserved by CREATE OR
-- REPLACE (lde._proj_rank stays revoked from API roles).
-- Rollback: supabase/ops/lde-vault-read-paths-rollback.sql
-- =====================================================================
begin;

create or replace function lde._proj_rank(p_run bigint, p_rows lde.entity_agg[], p_limit integer, p_order text)
returns jsonb language sql stable set search_path = pg_catalog, pg_temp as $$
  with lim as (
    select greatest(1, least(coalesce(p_limit, 50), 500)) as n
  ), cand as (
    -- The same order without the name key: a row whose numeric keys rank
    -- below p_limit can never reach the first p_limit once ties are
    -- broken by name; rank() gives every row tied with the last place
    -- the same rank, so all of them stay.
    select e.*
    from (
      select u.*, rank() over (order by case when p_order = 'ms' then u.ms_measured else 0 end desc,
                                        (u.qualified + u.source_asserted) desc, u.ms_measured desc) as pre
      from unnest(p_rows) u
      where u.qualified + u.source_asserted > 0
    ) e
    where e.pre <= (select n from lim)
  )
  select coalesce(jsonb_agg(z.item order by z.rn), '[]'::jsonb) from (
    select y.rn, jsonb_strip_nulls(jsonb_build_object(
             'rank', y.rn, 'key', y.key, 'name', y.name, 'artist', y.artist,
             'plays', y.qualified + y.source_asserted,
             'qualified', y.qualified, 'source_asserted', y.source_asserted,
             'indeterminate', y.indeterminate, 'not_qualified', y.not_qualified,
             'listening_ms_measured', y.ms_measured, 'listens_measured', y.listens_ms_known,
             'active_days', y.active_days, 'first_day', y.first_day, 'last_day', y.last_day,
             'sources', lde._sources(y.source_mask))) as item
    from (
      select row_number() over (order by case when p_order = 'ms' then e.ms_measured else 0 end desc,
                                         (e.qualified + e.source_asserted) desc, e.ms_measured desc, k.key collate "C") as rn,
             e.kind, e.entity_id, e.qualified, e.source_asserted, e.indeterminate, e.not_qualified,
             e.ms_measured, e.listens_ms_known, e.active_days, e.first_day, e.last_day, e.source_mask,
             k.key,
             case e.kind when 1 then a1.display_name when 2 then r2.title else al.title end as name,
             case when e.kind in (2, 3) then a2.display_name end as artist
      from cand e
      left join lde.artists a1 on e.kind = 1 and a1.id = e.entity_id
      left join lde.recordings r2 on e.kind = 2 and r2.id = e.entity_id
      left join lde.proj_album al on e.kind = 3 and al.run_id = p_run and al.album_key = e.entity_id
      left join lde.artists a2 on a2.id = coalesce(r2.artist_id, al.artist_id)
      cross join lateral (select case e.kind when 1 then a1.norm_key when 2 then a2.norm_key || ' / ' || r2.norm_key
                                             else e.entity_id::text end as key) k
    ) y
    where y.rn <= (select n from lim)
  ) z
$$;

-- lde_weekly_artist_series: edit the deployed body in place (it was rebound
-- to lde._entities by the Deep Listening release), two exact fragments.
do $edit$
declare
  target constant regprocedure := 'public.lde_weekly_artist_series(integer,integer)'::regprocedure;
  def text := pg_get_functiondef(target);
  old_cap constant text := 'least(coalesce(p_limit, 200), 500)';
  new_cap constant text := 'least(coalesce(p_limit, 200), 2000)';
  old_ext constant text := $o$  select min((lde._week_anchor(w.wyear) at time zone 'UTC')::date + 7 * w.wk[1]),
         max((lde._week_anchor(w.wyear) at time zone 'UTC')::date + 7 * w.wk[cardinality(w.wk)])
    into v_first, v_last
  from lde.proj_week w where w.run_id = pr.id;$o$;
  new_ext constant text := $n$  -- The anchor depends on the week-year only: extremes per week-year first.
  select min((lde._week_anchor(y.wyear) at time zone 'UTC')::date + 7 * y.lo),
         max((lde._week_anchor(y.wyear) at time zone 'UTC')::date + 7 * y.hi)
    into v_first, v_last
  from (select w.wyear, min(w.wk[1]) as lo, max(w.wk[cardinality(w.wk)]) as hi
        from lde.proj_week w where w.run_id = pr.id group by w.wyear) y;$n$;
begin
  if (length(def) - length(replace(def, old_cap, ''))) / length(old_cap) <> 1
     or (length(def) - length(replace(def, old_ext, ''))) / length(old_ext) <> 1 then
    raise exception 'lde_reader_baseline_mismatch %', target;
  end if;
  execute replace(replace(def, old_cap, new_cap), old_ext, new_ext);
end $edit$;

commit;

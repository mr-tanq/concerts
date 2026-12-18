-- =====================================================================
-- Rollback of 20261218090000_lde_vault_read_paths.sql
--
-- Restores the previous bodies of lde._proj_rank (LDE.5, byte for byte)
-- and lde_weekly_artist_series (the two fragments put back in the deployed
-- body). Nothing else was changed by the migration, so nothing else is
-- touched here: no data, grant, schedule or projection is affected, and
-- every response returns to the previous (identical) values, read in the
-- previous way. Run as the database owner in one transaction.
--
-- Check afterwards (production md5 before the migration, 18 December 2026):
--   select md5(pg_get_functiondef('lde._proj_rank(bigint,lde.entity_agg[],integer,text)'::regprocedure));
--     -- a63375fd11c86608da9d0733c916f9b8
--   select md5(pg_get_functiondef('public.lde_weekly_artist_series(integer,integer)'::regprocedure));
--     -- 1a543422cfe51e134a3b640883ec8f82
-- =====================================================================
begin;

create or replace function lde._proj_rank(p_run bigint, p_rows lde.entity_agg[], p_limit integer, p_order text) returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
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
             e.*, k.key,
             case e.kind when 1 then a1.display_name when 2 then r2.title else al.title end as name,
             case when e.kind in (2, 3) then a2.display_name end as artist
      from unnest(p_rows) e
      left join lde.artists a1 on e.kind = 1 and a1.id = e.entity_id
      left join lde.recordings r2 on e.kind = 2 and r2.id = e.entity_id
      left join lde.proj_album al on e.kind = 3 and al.run_id = p_run and al.album_key = e.entity_id
      left join lde.artists a2 on a2.id = coalesce(r2.artist_id, al.artist_id)
      cross join lateral (select case e.kind when 1 then a1.norm_key when 2 then a2.norm_key || ' / ' || r2.norm_key
                                             else e.entity_id::text end as key) k
      where e.qualified + e.source_asserted > 0
    ) y
    where y.rn <= greatest(1, least(coalesce(p_limit, 50), 500))
  ) z
$$;

do $edit$
declare
  target constant regprocedure := 'public.lde_weekly_artist_series(integer,integer)'::regprocedure;
  def text := pg_get_functiondef(target);
  new_cap constant text := 'least(coalesce(p_limit, 200), 500)';
  old_cap constant text := 'least(coalesce(p_limit, 200), 2000)';
  new_ext constant text := $o$  select min((lde._week_anchor(w.wyear) at time zone 'UTC')::date + 7 * w.wk[1]),
         max((lde._week_anchor(w.wyear) at time zone 'UTC')::date + 7 * w.wk[cardinality(w.wk)])
    into v_first, v_last
  from lde.proj_week w where w.run_id = pr.id;$o$;
  old_ext constant text := $n$  -- The anchor depends on the week-year only: extremes per week-year first.
  select min((lde._week_anchor(y.wyear) at time zone 'UTC')::date + 7 * y.lo),
         max((lde._week_anchor(y.wyear) at time zone 'UTC')::date + 7 * y.hi)
    into v_first, v_last
  from (select w.wyear, min(w.wk[1]) as lo, max(w.wk[cardinality(w.wk)]) as hi
        from lde.proj_week w where w.run_id = pr.id group by w.wyear) y;$n$;
begin
  if (length(def) - length(replace(def, old_cap, ''))) / length(old_cap) <> 1
     or (length(def) - length(replace(def, old_ext, ''))) / length(old_ext) <> 1 then
    raise exception 'lde_rollback_baseline_mismatch %', target;
  end if;
  execute replace(replace(def, old_cap, new_cap), old_ext, new_ext);
end $edit$;

commit;

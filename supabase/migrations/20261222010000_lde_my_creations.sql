-- Private owner-defined creations: exclude from artist charts before LIMIT.
-- No changes to raw observations, canonical listens, projections or totals.
-- Configure via owner_state.settings.creation_artist_keys (exact norm_key array).
-- Existing RPC signature and grants are unchanged; no personal values in source.
begin;

CREATE OR REPLACE FUNCTION public.lde_top(p_kind text, p_period text DEFAULT 'all'::text, p_limit integer DEFAULT 50, p_order text DEFAULT 'plays'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
declare
  o uuid := lde._owner();
  pr lde.proj_runs;
  k smallint := case p_kind when 'artist' then 1 when 'track' then 2 when 'album' then 3 end;
  v_ents lde.entity_agg[];
  v_lo date; v_hi date;
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 500));
  v_total bigint;
  v_creation_ids bigint[] := '{}';
  v_creation_rows lde.entity_agg[] := '{}';
  v_note jsonb := '{}'::jsonb;
begin
  if k is null then raise exception 'lde_bad_kind' using errcode = '22023'; end if;
  if p_order is null or p_order not in ('plays', 'ms') then raise exception 'lde_bad_order' using errcode = '22023'; end if;
  if p_period is null or p_period !~ '^(all|\d{4}|\d{4}-\d{2}|\d{4}-\d{2}-\d{2})$' then raise exception 'lde_bad_period' using errcode = '22023'; end if;
  pr := lde._proj_ready(o);
  begin
    if p_period = 'all' then
      v_ents := lde._proj_stored(pr.id, 0::smallint, k);
    elsif length(p_period) = 4 then
      v_lo := make_date(p_period::integer, 1, 1); v_hi := make_date(p_period::integer + 1, 1, 1);
      v_ents := lde._proj_stored(pr.id, p_period::smallint, k);
      v_total := (pr.metrics -> 'entities' -> p_period ->> k::text)::bigint;
      if k in (2, 3) then
        v_limit := least(v_limit, lde._proj_year_top());
        v_note := jsonb_build_object('year_note', format('Year rankings of tracks and albums keep the top %s by plays and by measured time.', lde._proj_year_top()));
      end if;
    else
      -- A month or a day: computed live from the active build (bounded by
      -- the time index), with the same rules as the stored rows.
      v_lo := to_date(p_period || case when length(p_period) = 7 then '-01' else '' end, 'YYYY-MM-DD');
      v_hi := case when length(p_period) = 7 then (v_lo + interval '1 month')::date else v_lo + 1 end;
      if to_char(v_lo, case when length(p_period) = 7 then 'YYYY-MM' else 'YYYY-MM-DD' end) <> p_period then
        raise exception 'lde_bad_period' using errcode = '22023';
      end if;
      select coalesce(array_agg(e), '{}') into v_ents
      from lde._proj_entities((select coalesce(array_agg(z), '{}') from lde._proj_rows(pr.owner_id, pr.build_id, pr.timezone, v_lo::timestamp, v_hi::timestamp) z)) e
      where e.kind = k;
    end if;
  exception when datetime_field_overflow or invalid_datetime_format or numeric_value_out_of_range then
    raise exception 'lde_bad_period' using errcode = '22023';
  end;
  -- Classify only artist rankings, never the canonical observations or totals.
  -- The owner-specific keys live in private settings, not in this migration.
  if k = 1 then
    select coalesce(array_agg(a.id), '{}') into v_creation_ids
    from lde.artists a join lde.owner_state s on s.owner_id = a.owner_id
    where a.owner_id = o
      and jsonb_typeof(s.settings -> 'creation_artist_keys') = 'array'
      and (s.settings -> 'creation_artist_keys') ? a.norm_key;
    if cardinality(v_creation_ids) > 0 then
      select coalesce(array_agg(e::lde.entity_agg) filter (where e.entity_id = any(v_creation_ids)), '{}'),
             coalesce(array_agg(e::lde.entity_agg) filter (where not (e.entity_id = any(v_creation_ids))), '{}')
        into v_creation_rows, v_ents
      from unnest(v_ents) e;
      v_total := null;
    end if;
  end if;
  return jsonb_build_object('kind', p_kind, 'period', p_period, 'order', p_order,
    'entities', coalesce(v_total, (select count(*) from unnest(v_ents) e where e.qualified + e.source_asserted > 0)),
    'items', lde._proj_rank(pr.id, v_ents, v_limit, p_order),
    'possible_double_count_months', case when p_period = 'all' then lde._proj_overlap_months(pr.id, null, null)
                                         else lde._proj_overlap_months(pr.id, v_lo, v_hi - 1) end,
    'meta', lde._proj_meta(pr) || v_note || case when p_order = 'ms' then jsonb_build_object('order_note',
      'Ordered by measured duration only: plays without a measured duration (all Last.fm scrobbles) add nothing to it.') else '{}'::jsonb end)
    || case when k = 1 and cardinality(v_creation_ids) > 0 then jsonb_build_object(
      'my_creations', lde._proj_rank(pr.id, v_creation_rows, 500, p_order),
      'creation_entities', (select count(*) from unnest(v_creation_rows) e where e.qualified + e.source_asserted > 0))
      else '{}'::jsonb end;
end $function$;

CREATE OR REPLACE FUNCTION public.lde_wrapped(p_year integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
declare o uuid := lde._owner(); pr lde.proj_runs; v_doc jsonb; v_all lde.entity_agg[]; v_own lde.entity_agg[]; v_creation_ids bigint[];
begin
  pr := lde._proj_ready(o);
  if p_year is null then
    return jsonb_build_object('years', (select coalesce(jsonb_agg(w.year order by w.year), '[]'::jsonb) from lde.mart_wrapped w where w.run_id = pr.id),
                              'meta', lde._proj_meta(pr));
  end if;
  select w.doc into v_doc from lde.mart_wrapped w where w.run_id = pr.id and w.year = p_year;
  -- Read the same pinned projection, not a second RPC or a mutated mart.
  if v_doc is not null then
    select coalesce(array_agg(a.id), '{}') into v_creation_ids
    from lde.artists a join lde.owner_state s on s.owner_id = a.owner_id
    where a.owner_id = o
      and jsonb_typeof(s.settings -> 'creation_artist_keys') = 'array'
      and (s.settings -> 'creation_artist_keys') ? a.norm_key;
    if cardinality(v_creation_ids) > 0 then
      select coalesce(array_agg(e::lde.entity_agg) filter (where e.entity_id = any(v_creation_ids)), '{}'),
             coalesce(array_agg(e::lde.entity_agg) filter (where not (e.entity_id = any(v_creation_ids))), '{}')
        into v_own, v_all
      from unnest(lde._proj_stored(pr.id, p_year::smallint, 1::smallint)) e;
      v_doc := v_doc || jsonb_build_object(
        'top_artists', lde._proj_rank(pr.id, v_all, 10, 'plays'),
        'my_creations', lde._proj_rank(pr.id, v_own, 500, 'plays'));
    end if;
  end if;
  return jsonb_build_object('year', p_year, 'available', v_doc is not null, 'wrapped', v_doc, 'meta', lde._proj_meta(pr));
end $function$;

commit;

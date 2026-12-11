// SYNTHETIC history of more than 300,000 observations for the LDE.5 scale
// test (and for local measurements): generated with set-based SQL and
// deterministic md5-based pseudo-random numbers. Nothing here reads real data.

import { lit } from "./pg-harness.mjs";

export const O = "00000000-0000-4000-8000-00000000050a";
export const TZ = "Europe/Berlin";
export const N = { spotify: 170_000, duplicates: 600, lastfm: 110_000, companion: 25_000 };

export function generate(c, db, counts = N) {
  const N = counts;
  const o = lit(O);
  c.sql(`
create function pg_temp.rnd(s text) returns float8 language sql immutable as
  $$ select ('x' || substr(md5(s), 1, 8))::bit(32)::bigint / 4294967296.0 $$;
insert into lde.owner_state (owner_id) values (${o});
insert into lde.import_batches (owner_id, source_kind, parser_version, manifest_sha256, manifest, options, rows_expected, chunks_expected,
                                rows_received, rows_inserted, status, committed_at, covered_from, covered_to)
values (${o}, 'spotify_extended', 'synthetic-scale-1', sha256('scale-sp'::bytea), '{}', '{"declared_complete": true}', ${N.spotify + N.duplicates}, 1,
        ${N.spotify + N.duplicates}, ${N.spotify + N.duplicates}, 'committed', now(), '2015-01-01T00:00:00Z', '2025-01-01T00:00:00Z'),
       (${o}, 'lastfm_export', 'synthetic-scale-1', sha256('scale-lf'::bytea), '{}', '{}', ${N.lastfm}, 1, ${N.lastfm}, ${N.lastfm},
        'committed', now(), '2019-01-01T00:00:00Z', '2026-11-01T00:00:00Z'),
       (${o}, 'companion', 'synthetic-scale-1', sha256('scale-co'::bytea), '{}', '{}', ${N.companion}, 1, ${N.companion}, ${N.companion},
        'committed', now(), null, null);
insert into lde.coverage (owner_id, source_kind, batch_id, period, completeness, basis)
select owner_id, source_kind, id, tstzrange(covered_from, covered_to, '[]'),
       case when source_kind = 'spotify_extended' then 'complete' else 'unknown' end,
       case when source_kind = 'spotify_extended' then 'declared_by_owner' else 'observed_range' end
from lde.import_batches where owner_id = ${o} and covered_from is not null;

-- 1,500 artists x 8 recordings; album = artist + one of 3 titles (Last.fm writes it lower-case, sometimes not at all).
insert into lde.artists (owner_id, display_name, norm_key) select ${o}, 'Scale Artist ' || a, 'scale artist ' || a from generate_series(1, 1500) a;
insert into lde.recordings (owner_id, artist_id, title, norm_key, work_key)
select ${o}, ar.id, 'Scale Track ' || t, 'scale track ' || t, 'scale track ' || t from lde.artists ar cross join generate_series(1, 8) t where ar.owner_id = ${o};
insert into lde.source_tracks (owner_id, source_kind, key_hash, artist_raw, track_raw, album_raw, recording_id)
select ${o}, s.k, decode(md5(s.k::text || ':' || r.id), 'hex'), a.display_name, r.title,
       case when s.k = 'lastfm_export' and r.norm_key = 'scale track 8' then null
            when s.k = 'lastfm_export' then 'scale album ' || (right(r.norm_key, 1)::int % 3)
            else 'Scale Album ' || (right(r.norm_key, 1)::int % 3) end,
       r.id
from lde.recordings r join lde.artists a on a.id = r.artist_id,
     (values ('spotify_extended'::lde.source_kind), ('lastfm_export'), ('companion')) as s(k)
where r.owner_id = ${o};
insert into lde.source_tracks (owner_id, source_kind, key_hash, artist_raw, track_raw, album_raw, recording_id)
values (${o}, 'spotify_extended', decode(md5('podcast'), 'hex'), null, null, null, null);
create temp table stm as
select st.source_kind as src, substring(a.norm_key from '(\\d+)$')::int as ai, substring(r.norm_key from '(\\d+)$')::int as ti, st.id as st_id
from lde.source_tracks st join lde.recordings r on r.id = st.recording_id join lde.artists a on a.id = r.artist_id where st.owner_id = ${o};
create index on stm (src, ai, ti);

-- Spotify: ~46 plays a day for 10 years; popular artists more often; evenings busier.
create temp table sp as
select i,
       1 + floor(1500 * power(pg_temp.rnd('a' || i), 2.5))::int as ai,
       1 + floor(8 * pg_temp.rnd('t' || i))::int as ti,
       pg_temp.rnd('m' || i) as rm, pg_temp.rnd('v' || i) as rv, pg_temp.rnd('e' || i) as re,
       pg_temp.rnd('p' || i) as rp, pg_temp.rnd('o' || i) as ro, pg_temp.rnd('c' || i) as rc,
       timestamptz '2015-01-01 00:00:00+00' + floor(i * 3653.0 / ${N.spotify}) * interval '1 day'
         + (case when pg_temp.rnd('h' || i) < 0.08 then floor(pg_temp.rnd('hh' || i) * 7) else 7 + floor(pg_temp.rnd('hh' || i) * 17) end) * interval '1 hour'
         + floor(pg_temp.rnd('s' || i) * 3600) * interval '1 second' as t0
from generate_series(1, ${N.spotify}) i;
alter table sp add column ms int, add column reason_end smallint;
update sp set ms = case when rm < 0.15 then 3000 + floor(rv * 26000) when rm < 0.40 then 30000 + floor(rv * 200000) else 200000 + floor(rv * 150000) end,
              reason_end = case when rm < 0.15 then 2 when rm < 0.40 then (case when re < 0.5 then 1 else 2 end) else 1 end;
insert into lde.observations (owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played,
                              reason_start, reason_end, skipped, shuffle, offline, private_session, platform_class)
select ${o}, b.id, 'spotify_extended', decode(md5('sp:' || g.i), 'hex'),
       case when g.rc < 0.03 then (select id from lde.source_tracks where owner_id = ${o} and key_hash = decode(md5('podcast'), 'hex')) else m.st_id end,
       case when g.rc < 0.03 then 'podcast' else 'music' end::lde.content_kind,
       g.t0 + g.ms * interval '1 millisecond', 'end', g.t0, g.ms, 1, g.reason_end, g.ms < 30000, false, g.ro < 0.05, g.rp < 0.02, 1
from sp g join stm m on m.src = 'spotify_extended' and m.ai = g.ai and m.ti = g.ti
cross join (select id from lde.import_batches where owner_id = ${o} and source_kind = 'spotify_extended') b;
-- Near-duplicates: the same play again 4 seconds later (flagged by the build; one in six confirmed by the owner).
insert into lde.observations (owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played,
                              reason_start, reason_end, skipped, shuffle, offline, private_session, platform_class)
select owner_id, batch_id, source_kind, decode(md5('spdup:' || g.i), 'hex'), source_track_id, content, ts_raw + interval '4 seconds', ts_basis,
       start_est + interval '4 seconds', ms_played, reason_start, reason_end, skipped, shuffle, offline, private_session, platform_class
from generate_series(1, ${N.duplicates}) g(i)
join lde.observations x on x.owner_id = ${o} and x.source_kind = 'spotify_extended' and x.record_key = decode(md5('sp:' || (g.i * 283)), 'hex');
insert into lde.decisions (owner_id, kind, payload)
select ${o}, 'duplicate_confirm', jsonb_build_object('observation_id', x.id)
from generate_series(1, ${N.duplicates}, 6) g(i) join lde.observations x on x.owner_id = ${o} and x.record_key = decode(md5('spdup:' || g.i), 'hex');

-- Last.fm: scrobbles 2019-01 .. 2026-10 (start times, no duration).
insert into lde.observations (owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played)
select ${o}, b.id, 'lastfm_export', decode(md5('lf:' || i), 'hex'), m.st_id, 'music', t, 'start', t, null
from (select i, 1 + floor(1500 * power(pg_temp.rnd('la' || i), 2.2))::int as ai, 1 + floor(8 * pg_temp.rnd('lt' || i))::int as ti,
             timestamptz '2019-01-01 00:00:00+00' + floor(i * 2860.0 / ${N.lastfm}) * interval '1 day'
               + (6 + floor(pg_temp.rnd('lh' || i) * 18)) * interval '1 hour' + floor(pg_temp.rnd('ls' || i) * 3600) * interval '1 second' as t
      from generate_series(1, ${N.lastfm}) i) g
join stm m on m.src = 'lastfm_export' and m.ai = g.ai and m.ti = g.ti
cross join (select id from lde.import_batches where owner_id = ${o} and source_kind = 'lastfm_export') b;

-- Companion: 2024-06 .. 2026-11, start times and played time, the device's UTC offset (home zone; 5% travelling at UTC-5).
create temp table co as
select i, 1 + floor(1500 * power(pg_temp.rnd('ca' || i), 2.5))::int as ai, 1 + floor(8 * pg_temp.rnd('ct' || i))::int as ti,
       timestamptz '2024-06-01 00:00:00+00' + floor(i * 912.0 / ${N.companion}) * interval '1 day'
         + (7 + floor(pg_temp.rnd('ch' || i) * 16)) * interval '1 hour' + floor(pg_temp.rnd('cs' || i) * 3600) * interval '1 second' as t,
       20000 + floor(pg_temp.rnd('cm' || i) * 340000)::int as ms, pg_temp.rnd('cz' || i) as rz
from generate_series(1, ${N.companion}) i;
insert into lde.observations (owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played, private_session)
select ${o}, b.id, 'companion', decode(md5('co:' || g.i), 'hex'), m.st_id, 'music', g.t, 'start', g.t, g.ms, null
from co g join stm m on m.src = 'companion' and m.ai = g.ai and m.ti = g.ti
cross join (select id from lde.import_batches where owner_id = ${o} and source_kind = 'companion') b;
insert into lde.companion_observations (observation_id, owner_id, device_id, device_seq, app, ts_end, utc_offset_min, end_reason, flags)
select x.id, ${o}, null, g.i, 1, g.t + g.ms * interval '1 millisecond',
       case when g.rz < 0.05 then -300 when extract(month from g.t) between 4 and 10 then 120 else 60 end, 0, 0
from co g join lde.observations x on x.owner_id = ${o} and x.source_kind = 'companion' and x.record_key = decode(md5('co:' || g.i), 'hex');
`, { db });
  c.sql("vacuum analyze", { db });
}

/** Whole-table oracle: one plain query over the active build's listens, no projection function. */
export function oracleSql(c, db, what) {
  const base = `
    with l as (
      select x.source_kind as src, l.qualification as q, l.flags, l.ms_played as ms, a.norm_key as artist, r.norm_key as track,
             case when co.utc_offset_min is null then x.t_sort at time zone ${lit(TZ)}
                  else (x.t_sort at time zone 'UTC') + co.utc_offset_min * interval '1 minute' end as lt,
             (l.qualification in ('qualified', 'source_asserted') and l.flags & 34 = 0) as counted
      from lde.listens l
      join lde.owner_state s on s.owner_id = ${lit(O)} and s.active_build_id = l.build_id
      join lde.observations x on x.id = l.id
      join lde.recordings r on r.id = l.recording_id join lde.artists a on a.id = r.artist_id
      left join lde.companion_observations co on co.observation_id = x.id)`;
  if (what === "months") return c.sql(`${base}
    select json_object_agg(m, j) from (select to_char(lt, 'YYYY-MM') as m, json_build_array(
      count(*) filter (where counted), count(*) filter (where q = 'qualified' and flags & 34 = 0),
      count(*) filter (where q = 'source_asserted' and flags & 34 = 0), count(*) filter (where q = 'indeterminate' and flags & 34 = 0),
      count(*) filter (where q = 'not_qualified' and flags & 34 = 0), count(*) filter (where flags & 34 = 32), count(*) filter (where flags & 2 = 2),
      coalesce(sum(ms) filter (where flags & 34 = 0), 0), count(ms) filter (where flags & 34 = 0),
      count(distinct src) filter (where counted) > 1) as j from l group by 1) z`, { db, json: true });
  if (what === "sources") return c.sql(`${base}
    , m as (select src, date_trunc('month', lt)::date as mo from l group by 1, 2)
    select json_object_agg(src, j) from (select src::text as src, json_build_object(
      'first_day', min(lt)::date, 'last_day', max(lt)::date,
      'months_with_listens', (select count(*) from m where m.src = l.src),
      'gap_months', (select coalesce(json_agg(to_char(g, 'YYYY-MM') order by g), '[]') from generate_series(
          (select min(mo) from m where m.src = l.src)::timestamp, (select max(mo) from m where m.src = l.src)::timestamp, interval '1 month') g
          where not exists (select 1 from m where m.src = l.src and m.mo = g::date)),
      'plays', count(*) filter (where counted), 'qualified', count(*) filter (where q = 'qualified' and flags & 34 = 0),
      'source_asserted', count(*) filter (where q = 'source_asserted' and flags & 34 = 0),
      'indeterminate', count(*) filter (where q = 'indeterminate' and flags & 34 = 0),
      'not_qualified', count(*) filter (where q = 'not_qualified' and flags & 34 = 0),
      'excluded', json_build_object('private_session', count(*) filter (where flags & 34 = 32), 'duplicate_confirmed', count(*) filter (where flags & 2 = 2)),
      'listening_ms_measured', coalesce(sum(ms) filter (where flags & 34 = 0), 0),
      'listens_measured', count(ms) filter (where flags & 34 = 0),
      'listens_unmeasured', count(*) filter (where flags & 34 = 0 and ms is null),
      'observations', (select json_object_agg(content, n) from (select x.content::text as content, count(*) as n from lde.observations x
          where x.owner_id = ${lit(O)} and x.source_kind = l.src group by 1) o)) as j
    from l group by l.src) z`, { db, json: true });
  const [kind, period] = what;
  const key = kind === "artist" ? "artist" : "artist || ' / ' || track";
  const where = period === "all" ? "true" : `to_char(lt, ${lit(period.length === 4 ? "YYYY" : "YYYY-MM")}) = ${lit(period)}`;
  return c.sql(`${base}
    select json_agg(json_build_array(k, p, ms) order by p desc, ms desc, k collate "C") from (
      select ${key} as k, count(*) filter (where counted) as p, coalesce(sum(ms), 0) as ms from l
      where flags & 34 = 0 and ${where} group by 1 having count(*) filter (where counted) > 0
      order by 2 desc, 3 desc, (${key}) collate "C" limit 25) z`, { db, json: true });
}


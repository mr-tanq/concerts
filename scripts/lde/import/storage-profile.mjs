// Fixed labels only. Sum leaf storage, including TOAST, across both generations.
export const profileSQL = `with sizes as (
  select case
    when relname in ('observations','source_tracks','artists','recordings') then relname
    when relname ~ '^listen_evidence_b' then 'evidence'
    when relname ~ '^listens_b|^listen_blocks_b' then 'canonical'
    when relname ~ '^proj_(packed|work)_r' then 'scratch'
    when relname ~ '^proj_entity|^proj_blocks' then 'entities'
    when relname ~ '^proj_|^mart_' then 'other_projection'
    when relname ~ '^import_' then 'ingest'
    when relname='review_items' then 'review'
    else 'other' end k, pg_table_size(oid) heap, pg_indexes_size(oid) idx
  from pg_class where relnamespace='lde'::regnamespace and relkind='r'
) select json_object_agg(k,json_build_object('heap',heap,'indexes',idx))
from (select k,sum(heap) heap,sum(idx) idx from sizes group by k) g`;

export function metadataProfile(sql) {
  return JSON.parse(sql(`select json_build_object('textBytes',sum(octet_length(v)),
    'distinctTextBytes',(select sum(octet_length(v)) from
       (select distinct v from lde.source_tracks s cross join lateral
         unnest(array[s.artist_raw,s.track_raw,s.album_raw,s.provider_uri]) v) d),
    'keyBytes',(select sum(octet_length(record_key)) from lde.observations))
    from lde.source_tracks s cross join lateral
      unnest(array[s.artist_raw,s.track_raw,s.album_raw,s.provider_uri]) v`));
}

-- =====================================================================
-- LDE.6d: turn automatic processing on or off for ONE owner (key 2 of 2)
-- from the SQL editor. OWNER APPROVAL REQUIRED.
--
-- Replace the placeholders, then run. The same switch is available to the
-- signed-in owner as public.lde_auto_configure(...). Enabling requires the
-- confirmation phrase; disabling does not. Enabling also clears a halt and
-- any backoff. The time zone is the one Self statistics are computed in
-- (an IANA name, e.g. Europe/Amsterdam); omit it (null) to keep the stored
-- one or the one last used for statistics.
-- Settings (minutes): quiet 15 (wait until uploads settle), interval 60
-- (at most one automatic rebuild per hour), max_wait 240 (process anyway
-- once the oldest unprocessed upload is 4 hours old).
-- =====================================================================
do $$
declare
  v_owner_id text := 'OWNER-UUID-HERE';                                -- auth.users.id
  v_owner uuid;
  v_enable boolean := true;                                             -- false to turn off
  v_timezone text := null;                                              -- e.g. 'Europe/Amsterdam'
begin
  if v_owner_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'replace OWNER-UUID-HERE with the owner''s auth.users id';
  end if;
  v_owner := v_owner_id::uuid;
  if not exists (select 1 from auth.users where id = v_owner) then raise exception 'no such user'; end if;
  perform lde._auto_configure(v_owner, v_enable, v_timezone, null, null, null,
                              case when v_enable then 'ENABLE AUTOMATIC PROCESSING' end);
end $$;

select owner_id, enabled, timezone, quiet_minutes, min_interval_minutes, max_wait_minutes from lde.auto_config order by owner_id;

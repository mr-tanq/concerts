-- =====================================================================
-- Supabase compatibility shim — FOR ISOLATED TEST CLUSTERS ONLY.
--
-- Recreates the small part of a Supabase project that our SQL depends on,
-- so the live-schema baseline and every migration can be loaded into a
-- throwaway PostgreSQL cluster in CI or on a laptop:
--   * roles anon / authenticated / service_role (NOLOGIN, like Supabase)
--   * schema extensions with pgcrypto + uuid-ossp
--   * schema auth with a minimal auth.users table and auth.uid()/auth.role()
--     that read request.jwt.claims exactly as PostgREST sets them
--
-- NEVER apply this file to a real Supabase project.
-- =====================================================================

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
grant usage on schema extensions to anon, authenticated, service_role;

create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;

create table if not exists auth.users (
  id         uuid primary key,
  email      text,
  created_at timestamptz not null default now()
);

-- PostgREST sets request.jwt.claims (JSON) per request; Supabase's auth.uid()
-- reads the `sub` claim from it. Tests set the same GUC.
create or replace function auth.uid() returns uuid
language sql stable
as $$
  select nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid
$$;

create or replace function auth.role() returns text
language sql stable
as $$
  select nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'
$$;

grant execute on function auth.uid(), auth.role() to anon, authenticated, service_role;

-- Supabase's default privileges on public (tables created later by postgres
-- become reachable by the API roles unless explicitly revoked) — reproduced
-- so the baseline's grants behave as they do in production.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

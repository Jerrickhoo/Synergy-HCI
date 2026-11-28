-- Synergy on Supabase (Free plan). Run this once in the project's SQL Editor
-- (Dashboard > SQL Editor > New query > paste > Run). Running it again is safe.
--
-- What it creates:
--   1. public.synergy_records: the permanent copy of Synergy's workspace. Same
--      rows as the server's local SQLite file (kind, id, value).
--   2. public.synergy_commit(): applies one batch of saved changes atomically,
--      and refuses it when another server has written in between.
--   3. Storage bucket "synergy-uploads": private evidence files and profile
--      photos, 5 MB per file (Synergy's own upload limit).
--
-- Only the server's secret key can reach any of it. Row level security is on
-- with no policies, and the browser (anon/authenticated roles) has no access.

create table if not exists public.synergy_records (
  kind text not null,
  id text not null,
  value text not null,
  updated_at timestamptz not null default now(),
  primary key (kind, id)
);

alter table public.synergy_records enable row level security;
revoke all on table public.synergy_records from public, anon, authenticated;
grant select, insert, update, delete on table public.synergy_records to service_role;

create or replace function public.synergy_commit(
  expected text,
  upserts jsonb,
  removes jsonb
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  current_revision text;
begin
  -- One batch at a time, even before the revision row exists.
  perform pg_advisory_xact_lock(hashtext('synergy_commit'));
  select value into current_revision
  from public.synergy_records
  where kind = 'meta' and id = 'revision';
  if current_revision is distinct from expected then
    raise exception 'synergy_revision_conflict';
  end if;
  insert into public.synergy_records (kind, id, value, updated_at)
  select r.kind, r.id, r.value, now()
  from jsonb_to_recordset(upserts) as r(kind text, id text, value text)
  on conflict (kind, id)
    do update set value = excluded.value, updated_at = excluded.updated_at;
  delete from public.synergy_records t
  using jsonb_to_recordset(removes) as r(kind text, id text)
  where t.kind = r.kind and t.id = r.id;
end;
$$;

revoke all on function public.synergy_commit(text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.synergy_commit(text, jsonb, jsonb)
  to service_role;

insert into storage.buckets (id, name, public, file_size_limit)
values ('synergy-uploads', 'synergy-uploads', false, 5242880)
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit;

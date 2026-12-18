-- MeetSlots database setup for Supabase.
-- This is already applied to the project in public/config.js. To use a different Supabase project,
-- run this whole file once in that project's SQL editor, then put its URL and publishable key in public/config.js.
-- Every object is prefixed ms_ (or lives in schema ms_private) so it can share a project with other apps.

create schema if not exists ms_private;
grant usage on schema ms_private to anon, authenticated;

create or replace function ms_private.ms_random_code() returns text
language plpgsql volatile set search_path = '' as $$
declare
  abc constant text := 'abcdefghijkmnopqrstuvwxyz';
  b bytea := uuid_send(gen_random_uuid());
  idx int[] := array[0,1,2,3,4,5,10,11,12,13,14,15]; -- the fully random bytes of a v4 uuid
  s text := '';
  i int;
begin
  foreach i in array idx loop
    s := s || substr(abc, (get_byte(b, i) % 25) + 1, 1);
  end loop;
  return substr(s,1,3) || '-' || substr(s,4,4) || '-' || substr(s,8,5);
end $$;
revoke execute on function ms_private.ms_random_code() from public;
grant execute on function ms_private.ms_random_code() to authenticated;

-- ---------- Tables ----------
create table public.ms_slots (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null default 'Meeting' check (char_length(title) between 1 and 120),
  code text not null unique default ms_private.ms_random_code(),
  start_at timestamptz not null,
  end_at timestamptz not null,
  ended_early_at timestamptz,
  created_at timestamptz not null default now(),
  constraint ms_slots_valid_times check (end_at > start_at and end_at - start_at <= interval '12 hours')
);
create index ms_slots_user_start on public.ms_slots (user_id, start_at);

create table public.ms_recordings (
  id bigint generated always as identity primary key,
  slot_id bigint not null references public.ms_slots(id) on delete cascade,
  upload_key uuid not null default gen_random_uuid(),
  recorder_name text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  parts int not null default 0,
  size bigint not null default 0
);
create index ms_recordings_slot on public.ms_recordings (slot_id);

-- ---------- Row-level security ----------
alter table public.ms_slots enable row level security;
alter table public.ms_recordings enable row level security;

create policy "ms owners read slots" on public.ms_slots for select to authenticated using (user_id = (select auth.uid()));
create policy "ms owners create slots" on public.ms_slots for insert to authenticated
  with check (user_id = (select auth.uid()) and end_at > now());
create policy "ms owners update slots" on public.ms_slots for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "ms owners delete slots" on public.ms_slots for delete to authenticated using (user_id = (select auth.uid()));

create policy "ms owners read recordings" on public.ms_recordings for select to authenticated
  using (exists (select 1 from public.ms_slots s where s.id = slot_id and s.user_id = (select auth.uid())));
create policy "ms owners delete recordings" on public.ms_recordings for delete to authenticated
  using (exists (select 1 from public.ms_slots s where s.id = slot_id and s.user_id = (select auth.uid())));

-- Owners may only change the title or end a meeting early.
revoke update on public.ms_slots from anon, authenticated;
grant update (ended_early_at, title) on public.ms_slots to authenticated;

-- ---------- Functions ----------
create or replace function ms_private.ms_effective_end(s public.ms_slots) returns timestamptz
language sql immutable set search_path = '' as $$
  select case when s.ended_early_at is not null then least(s.ended_early_at, s.end_at) else s.end_at end
$$;
grant execute on function ms_private.ms_effective_end(public.ms_slots) to anon, authenticated;

-- Public info for a meeting link (anyone with the link).
create or replace function public.ms_get_room(p_code text) returns json
language plpgsql stable security definer set search_path = '' as $$
declare s public.ms_slots; e timestamptz; host text;
begin
  select * into s from public.ms_slots where code = p_code;
  if not found then return null; end if;
  e := ms_private.ms_effective_end(s);
  select coalesce(u.raw_user_meta_data->>'name', split_part(u.email, '@', 1)) into host from auth.users u where u.id = s.user_id;
  return json_build_object(
    'id', s.id, 'title', s.title, 'code', s.code,
    'start_at', (extract(epoch from s.start_at) * 1000)::bigint,
    'end_at', (extract(epoch from e) * 1000)::bigint,
    'status', case when now() < s.start_at then 'upcoming' when now() < e then 'live' else 'ended' end,
    'host_name', host, 'is_host', s.user_id = auth.uid(),
    'server_now', (extract(epoch from clock_timestamp()) * 1000)::bigint);
end $$;

-- Start a recording part for a live meeting; returns its id and secret upload folder.
create or replace function public.ms_start_recording(p_code text, p_name text) returns json
language plpgsql volatile security definer set search_path = '' as $$
declare s public.ms_slots; r public.ms_recordings;
begin
  select * into s from public.ms_slots where code = p_code;
  if not found or now() < s.start_at - interval '1 minute' or now() >= ms_private.ms_effective_end(s) then
    raise exception 'Meeting is not live';
  end if;
  if (select count(*) from public.ms_recordings where slot_id = s.id) >= 50 then raise exception 'Too many recording parts'; end if;
  insert into public.ms_recordings (slot_id, recorder_name) values (s.id, left(coalesce(p_name, 'Guest'), 40)) returning * into r;
  return json_build_object('id', r.id, 'folder', s.code || '/' || r.id || '-' || r.upload_key);
end $$;

-- Upload progress from the recorder (after each chunk, and once when it stops).
create or replace function public.ms_recording_progress(p_id bigint, p_key uuid, p_parts int, p_size bigint, p_finished boolean)
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  update public.ms_recordings r
     set parts = greatest(r.parts, p_parts),
         size = greatest(r.size, p_size),
         finished_at = case when p_finished then coalesce(r.finished_at, now()) else r.finished_at end
   where r.id = p_id and r.upload_key = p_key;
end $$;

grant execute on function public.ms_get_room(text), public.ms_start_recording(text, text),
  public.ms_recording_progress(bigint, uuid, int, bigint, boolean) to anon, authenticated;

-- ---------- Storage: recordings saved as "<code>/<recId>-<uploadKey>/<part>.webm" ----------
create or replace function ms_private.ms_can_upload(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.ms_recordings r join public.ms_slots s on s.id = r.slot_id
    where s.code = split_part(p_name, '/', 1)
      and r.id::text || '-' || r.upload_key::text = split_part(p_name, '/', 2)
      and now() < ms_private.ms_effective_end(s) + interval '2 minutes')
$$;
create or replace function ms_private.ms_owns_object(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.ms_slots s where s.code = split_part(p_name, '/', 1) and s.user_id = auth.uid())
$$;
revoke execute on function ms_private.ms_can_upload(text), ms_private.ms_owns_object(text) from public;
grant execute on function ms_private.ms_can_upload(text), ms_private.ms_owns_object(text) to anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('meetslots-recordings', 'meetslots-recordings', false, 26214400, array['video/webm'])
on conflict (id) do nothing;

create policy "ms recorder uploads" on storage.objects for insert to anon, authenticated
  with check (bucket_id = 'meetslots-recordings' and ms_private.ms_can_upload(name));
create policy "ms owner reads recordings" on storage.objects for select to authenticated
  using (bucket_id = 'meetslots-recordings' and ms_private.ms_owns_object(name));
create policy "ms owner deletes recordings" on storage.objects for delete to authenticated
  using (bucket_id = 'meetslots-recordings' and ms_private.ms_owns_object(name));

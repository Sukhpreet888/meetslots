-- MeetSlots: weekly repeating slots (run after schema.sql). Already applied to the project in public/config.js.
-- A weekly slot keeps the same link every week on its weekday(s), at a wall-clock time in the creator's time zone.
-- Validate a time zone by trying to use it (pg_timezone_names is too slow to scan per row).
create or replace function ms_private.ms_valid_tz(p text) returns boolean
language plpgsql stable set search_path = '' as $$
begin
  if p is null or length(p) > 64 or p !~ '^[A-Za-z][A-Za-z0-9_+/-]*$' then return false; end if;
  perform now() at time zone p;
  return true;
exception when others then
  return false;
end $$;
grant execute on function ms_private.ms_valid_tz(text) to anon, authenticated;

alter table public.ms_slots
  alter column start_at drop not null,
  alter column end_at drop not null,
  add column recur_days smallint[],
  add column start_min int check (start_min between 0 and 1439),
  add column duration_min int check (duration_min between 5 and 720),
  add column tz text;
alter table public.ms_slots drop constraint ms_slots_valid_times;
alter table public.ms_slots add constraint ms_slots_valid_times check (
  (recur_days is null and start_at is not null and end_at is not null and end_at > start_at and end_at - start_at <= interval '12 hours')
  or (recur_days is not null and cardinality(recur_days) between 1 and 7 and recur_days <@ array[0,1,2,3,4,5,6]::smallint[]
      and start_min is not null and duration_min is not null and tz is not null and ms_private.ms_valid_tz(tz)));

alter table public.ms_recordings add column occ_start timestamptz, add column occ_end timestamptz;

drop policy "ms owners create slots" on public.ms_slots;
create policy "ms owners create slots" on public.ms_slots for insert to authenticated
  with check (user_id = (select auth.uid()) and (recur_days is not null or end_at > now()));

-- The current occurrence (if live) or the next one. One-time slots return their single occurrence.
-- An "end now" by the host shortens the occurrence it falls in.
create or replace function ms_private.ms_occurrence(s public.ms_slots, p_at timestamptz, out occ_start timestamptz, out occ_end timestamptz)
language plpgsql stable set search_path = '' as $$
declare d date; i int; st timestamptz; en timestamptz;
begin
  if s.recur_days is null then
    occ_start := s.start_at;
    occ_end := case when s.ended_early_at is not null then least(s.ended_early_at, s.end_at) else s.end_at end;
    return;
  end if;
  for i in -1..8 loop
    d := (p_at at time zone s.tz)::date + i;
    if extract(dow from d)::smallint = any (s.recur_days) then
      st := (d::timestamp + make_interval(mins => s.start_min)) at time zone s.tz;
      en := st + make_interval(mins => s.duration_min);
      if s.ended_early_at is not null and s.ended_early_at >= st and s.ended_early_at < en then en := s.ended_early_at; end if;
      if en > p_at then occ_start := st; occ_end := en; return; end if;
    end if;
  end loop;
end $$;
grant execute on function ms_private.ms_occurrence(public.ms_slots, timestamptz) to anon, authenticated;

-- Computed fields for the dashboard: select=...,occ_start:ms_occ_start,occ_end:ms_occ_end
create or replace function public.ms_occ_start(s public.ms_slots) returns timestamptz
language sql stable set search_path = '' as $$ select (ms_private.ms_occurrence(s, now())).occ_start $$;
create or replace function public.ms_occ_end(s public.ms_slots) returns timestamptz
language sql stable set search_path = '' as $$ select (ms_private.ms_occurrence(s, now())).occ_end $$;
revoke execute on function public.ms_occ_start(public.ms_slots), public.ms_occ_end(public.ms_slots) from public, anon;
grant execute on function public.ms_occ_start(public.ms_slots), public.ms_occ_end(public.ms_slots) to authenticated;

create or replace function public.ms_get_room(p_code text) returns json
language plpgsql stable security definer set search_path = '' as $$
declare s public.ms_slots; o record; host text;
begin
  select * into s from public.ms_slots where code = p_code;
  if not found then return null; end if;
  o := ms_private.ms_occurrence(s, now());
  select coalesce(u.raw_user_meta_data->>'name', split_part(u.email, '@', 1)) into host from auth.users u where u.id = s.user_id;
  return json_build_object(
    'id', s.id, 'title', s.title, 'code', s.code,
    'start_at', (extract(epoch from o.occ_start) * 1000)::bigint,
    'end_at', (extract(epoch from o.occ_end) * 1000)::bigint,
    'status', case when now() < o.occ_start then 'upcoming' when now() < o.occ_end then 'live' else 'ended' end,
    'recurring', s.recur_days is not null, 'days', s.recur_days, 'tz', s.tz,
    'host_name', host, 'is_host', s.user_id = auth.uid(),
    'server_now', (extract(epoch from clock_timestamp()) * 1000)::bigint);
end $$;

create or replace function public.ms_start_recording(p_code text, p_name text) returns json
language plpgsql volatile security definer set search_path = '' as $$
declare s public.ms_slots; o record; r public.ms_recordings;
begin
  select * into s from public.ms_slots where code = p_code;
  if not found then raise exception 'Meeting is not live'; end if;
  o := ms_private.ms_occurrence(s, now());
  if now() < o.occ_start - interval '1 minute' or now() >= o.occ_end then raise exception 'Meeting is not live'; end if;
  if (select count(*) from public.ms_recordings where slot_id = s.id and occ_start = o.occ_start) >= 50 then
    raise exception 'Too many recording parts';
  end if;
  insert into public.ms_recordings (slot_id, recorder_name, occ_start, occ_end)
  values (s.id, left(coalesce(p_name, 'Guest'), 40), o.occ_start, o.occ_end) returning * into r;
  return json_build_object('id', r.id, 'folder', s.code || '/' || r.id || '-' || r.upload_key);
end $$;

-- Uploads are accepted from 1 minute before the recording's meeting until 2 minutes after it ends.
create or replace function ms_private.ms_can_upload(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.ms_recordings r join public.ms_slots s on s.id = r.slot_id
    where s.code = split_part(p_name, '/', 1)
      and r.id::text || '-' || r.upload_key::text = split_part(p_name, '/', 2)
      and now() >= r.occ_start - interval '1 minute'
      and now() < r.occ_end + interval '2 minutes')
$$;

drop function if exists ms_private.ms_effective_end(public.ms_slots);

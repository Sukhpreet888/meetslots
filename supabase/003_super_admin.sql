-- MeetSlots super admins (run after 002_weekly_slots.sql). Already applied to the project in public/config.js.
-- Passwords are never readable; admins can send a reset email or set a temporary password instead.
-- To add another admin later, run in the Supabase SQL editor:
--   insert into ms_private.admins (user_id) select id from auth.users where email = 'someone@example.com';
create table ms_private.admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  added_at timestamptz not null default now()
);
insert into ms_private.admins (user_id) select id from auth.users where email = 'sukhpreet7991@gmail.com';

create or replace function ms_private.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from ms_private.admins a where a.user_id = auth.uid())
$$;
revoke execute on function ms_private.is_admin() from public;
grant execute on function ms_private.is_admin() to authenticated;

create or replace function public.ms_is_admin() returns boolean
language sql stable set search_path = '' as $$ select ms_private.is_admin() $$;
revoke execute on function public.ms_is_admin() from public, anon;
grant execute on function public.ms_is_admin() to authenticated;

-- Admins can see and delete every slot and recording.
create policy "ms admins read slots" on public.ms_slots for select to authenticated using ((select ms_private.is_admin()));
create policy "ms admins delete slots" on public.ms_slots for delete to authenticated using ((select ms_private.is_admin()));
create policy "ms admins read recordings" on public.ms_recordings for select to authenticated using ((select ms_private.is_admin()));
create policy "ms admins delete recordings" on public.ms_recordings for delete to authenticated using ((select ms_private.is_admin()));
create policy "ms admins read recording files" on storage.objects for select to authenticated
  using (bucket_id = 'meetslots-recordings' and (select ms_private.is_admin()));
create policy "ms admins delete recording files" on storage.objects for delete to authenticated
  using (bucket_id = 'meetslots-recordings' and (select ms_private.is_admin()));

-- All accounts (no passwords).
create or replace function public.ms_admin_users() returns json
language plpgsql stable security definer set search_path = '' as $$
begin
  if not ms_private.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  return coalesce((
    select json_agg(json_build_object(
      'id', u.id, 'email', u.email,
      'name', u.raw_user_meta_data->>'name',
      'created_at', u.created_at, 'last_sign_in_at', u.last_sign_in_at,
      'confirmed', u.email_confirmed_at is not null,
      'is_admin', exists (select 1 from ms_private.admins a where a.user_id = u.id),
      'is_me', u.id = auth.uid(),
      'slots', (select count(*) from public.ms_slots s where s.user_id = u.id),
      'recordings', (select count(*) from public.ms_recordings r join public.ms_slots s on s.id = r.slot_id where s.user_id = u.id and r.parts > 0),
      'recording_bytes', (select coalesce(sum(r.size), 0) from public.ms_recordings r join public.ms_slots s on s.id = r.slot_id where s.user_id = u.id)
    ) order by u.created_at)
    from auth.users u), '[]'::json);
end $$;

-- Set a temporary password for someone (also confirms their email and signs them out everywhere else).
create or replace function public.ms_admin_set_password(p_user uuid, p_password text) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not ms_private.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  if p_password is null or length(p_password) < 8 then raise exception 'The temporary password must be at least 8 characters.'; end if;
  update auth.users
     set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf')),
         email_confirmed_at = coalesce(email_confirmed_at, now()),
         updated_at = now()
   where id = p_user;
  if not found then raise exception 'No such user.'; end if;
  if p_user <> auth.uid() then
    delete from auth.sessions where user_id = p_user;
  end if;
end $$;

-- Delete an account; its slots and recording rows go with it (files are removed by the admin page first).
create or replace function public.ms_admin_delete_user(p_user uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not ms_private.is_admin() then raise exception 'Admins only' using errcode = '42501'; end if;
  if p_user = auth.uid() then raise exception 'You can’t delete your own admin account here.'; end if;
  if exists (select 1 from ms_private.admins where user_id = p_user) then raise exception 'Remove admin rights before deleting this account.'; end if;
  delete from auth.users where id = p_user;
  if not found then raise exception 'No such user.'; end if;
end $$;

revoke execute on function public.ms_admin_users(), public.ms_admin_set_password(uuid, text), public.ms_admin_delete_user(uuid) from public, anon;
grant execute on function public.ms_admin_users(), public.ms_admin_set_password(uuid, text), public.ms_admin_delete_user(uuid) to authenticated;

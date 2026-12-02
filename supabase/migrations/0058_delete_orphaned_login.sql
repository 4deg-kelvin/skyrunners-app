-- ===========================================================================
-- 0058 — remove the Google login of somebody whose profile has been deleted
-- ===========================================================================
--
-- `deleteMember` removes a `profiles` row. On its own that STRANDS the person:
-- their `auth.users` row survives, and `handle_new_auth_user` (0005) fires only
-- on INSERT into auth.users — i.e. the first sign-in ever. So the next time
-- they sign in they have a login and no profile, and land on /auth/no-profile,
-- whose only control is "sign in with a different account". The exact dead end
-- 0005 was written to remove.
--
-- Deleting the auth row as well means a later sign-in IS a first sign-in
-- again: the trigger creates a fresh INACTIVE profile, they land on
-- /auth/inactive, and a Lead sees them on the waiting list. That is the
-- behaviour the club asked for when it asked to Decline people — declined, not
-- banned.
--
-- ---------------------------------------------------------------------------
-- Why a function, and why it is safe to grant
-- ---------------------------------------------------------------------------
--
-- Deleting from `auth.users` needs privileges no member has, and there is no
-- RLS path to it. The alternative was the service-role key inside a Server
-- Action, which `lib/supabase/admin.ts` forbids for good reason: that key
-- bypasses every policy in the database, and a Server Action runs as a member.
--
-- So the privilege lives here instead, and it is deliberately NARROW. It can
-- only remove a login whose profile is ALREADY GONE. Every decision about WHO
-- may be deleted — leadership protected, anybody with history refused — stays
-- in `deletionBlockers` and `deleteMember`, which run first. This function
-- cannot be used to lock out a live member, because a live member has a
-- profile and is refused below.
--
-- `search_path` is pinned, as every SECURITY DEFINER function should be, so a
-- caller cannot shadow `profiles` or `auth.users` with objects of their own.
-- ===========================================================================

create or replace function delete_orphaned_login(target uuid)
returns void
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
begin
  if not auth_is_co_lead() then
    raise exception 'Only a Co-Lead can remove a login.'
      using errcode = '42501';
  end if;

  if target = auth.uid() then
    raise exception 'You cannot remove your own login.'
      using errcode = '42501';
  end if;

  if exists (select 1 from public.profiles where id = target) then
    raise exception 'That person still has a profile, so their login stays.'
      using errcode = '42501';
  end if;

  delete from auth.users where id = target;
end;
$$;

revoke all on function delete_orphaned_login(uuid) from public;
grant execute on function delete_orphaned_login(uuid) to authenticated;

comment on function delete_orphaned_login(uuid) is
  'Removes the auth.users row of a person whose profile was already deleted, so a later sign-in creates a fresh inactive profile instead of dead-ending on /auth/no-profile. Co-Lead only, never yourself, and refuses while a profile exists — WHO may be deleted is decided in lib/member-deletion.ts, not here.';

insert into schema_migrations (version)
values ('0058_delete_orphaned_login')
on conflict (version) do nothing;

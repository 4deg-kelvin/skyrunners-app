-- ===========================================================================
-- 0059 — `delete_orphaned_login` must not be callable anonymously
-- ===========================================================================
--
-- 0058 ended with
--
--     revoke all on function delete_orphaned_login(uuid) from public;
--     grant execute on function delete_orphaned_login(uuid) to authenticated;
--
-- and checked in production afterwards, `anon` could STILL execute it.
-- Supabase sets default privileges that grant EXECUTE on every new function in
-- `public` to `anon` and `authenticated` DIRECTLY — not through PUBLIC — so
-- revoking from PUBLIC removes nothing those direct grants gave. PostgREST then
-- exposes the function at /rest/v1/rpc/delete_orphaned_login to anybody
-- holding the publishable key.
--
-- It was not exploitable: the first thing the function does is
-- `auth_is_co_lead()`, which is false with no session, and the refusal was
-- verified live. But "the guard inside holds" is not a reason to leave a
-- function that deletes logins on an anonymous endpoint — the same lesson as
-- the views in 0048, where every policy was correct and the exposure was
-- still real. A second layer costs one line.
--
-- **The general trap, for the next SECURITY DEFINER function here:** in
-- Supabase, `revoke ... from public` is not enough. Revoke from `anon` by
-- name, then check `has_function_privilege('anon', ...)` rather than reading
-- the migration and assuming.
-- ===========================================================================

revoke execute on function delete_orphaned_login(uuid) from anon;

insert into schema_migrations (version)
values ('0059_login_cleanup_not_anon')
on conflict (version) do nothing;

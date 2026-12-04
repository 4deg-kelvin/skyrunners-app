-- ===========================================================================
-- 0060 — a Project Lead can delete a project they lead, not just a Co-Lead
-- ===========================================================================
--
-- Reported 2026-12-03: "when someone is a project lead and they create a sub
-- project, they are not allowed to delete the subproject."
--
-- `can.deleteProject` lets a PL of the project or anything above it delete
-- it, so the Delete button showed and the Server Action agreed. But
-- `projects_delete` had said `auth_is_co_lead()` since 0004 and nothing ever
-- moved it — 0052 taught `projects_insert` that a parent's PL may create a
-- sub-project, and the matching right to remove one was never written. The
-- database refused the last step.
--
-- And it refused it HALF WAY, which is the worse part. `persistDiff` deletes
-- the rows hanging off a project first and the project row last, each its own
-- request, so the PL's own seat on the sub-project was deleted (they are
-- allowed to edit the roster) and then the project row was not. Measured
-- against production in a rolled-back transaction, as a member who is PL of
-- the parent:
--
--     before 0060:  membership rows deleted = 1, project rows deleted = 0
--
-- So the sub-project survived with its PL removed from it, and the person
-- saw an error about row-level security.
--
-- `auth_is_re_for` is the database's copy of `isREofOrAbove`: a PL seat on
-- the project or any ancestor, the primary PL column on any of them, leading
-- a team at or above, or Co-Lead. That is the audience `can.deleteProject`
-- names, so the policy is simply that.
--
-- The same bug class as `events_write` (see `lib/data/rls.test.ts`): a policy
-- correct for the audience it was written for, left behind when the feature
-- grew a new one. RLS does not raise — it just matches nothing.
-- ===========================================================================

drop policy if exists projects_delete on projects;
create policy projects_delete on projects
  for delete to authenticated
  using (auth_is_re_for(id));

insert into schema_migrations (version)
values ('0060_pls_can_delete_projects')
on conflict (version) do nothing;

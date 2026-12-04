-- ===========================================================================
-- 0061 — deleting a project unlinks its calendar events instead of deleting them
-- ===========================================================================
--
-- The club's call, 2026-12-03: "just make it so it unlinks to the project, but
-- stays in the calendar."
--
-- `events.project_id` was ON DELETE CASCADE, so deleting a project silently
-- deleted every session linked to it — including ones somebody else organised.
-- That was always at odds with how the link is meant to work (CLAUDE.md: the
-- link is optional and editable, and "a session created club-wide is very often
-- about work the organiser isn't on"), and since 0060 any PL of a project can
-- trigger it, not only a Co-Lead.
--
-- Measured against production in a rolled-back transaction, as a member who is
-- PL of the parent deleting their sub-project, with a session a Co-Lead had
-- organised linked to it:
--
--     cascade (before):   project deleted = 1, session still there = 0
--     set null (after):   project deleted = 1, session still there = 1, unlinked
--
-- WHY THE DATABASE DOES THE UNLINKING, NOT THE APP
--
-- The obvious alternative is for `deleteProject` to clear `projectId` on each
-- event itself. That would send an UPDATE per event as the PL, and a PL may
-- not edit somebody else's event — `events_update` is creator-or-leadership,
-- and the RSVP guard refuses anything but attendance — so the delete would
-- fail on exactly the sessions this exists to keep. A referential action runs
-- as the table owner, which `events_rsvp_only_touches_attendance` exempts on
-- its first line, so the unlink always lands. The measurement above includes
-- that trigger.
--
-- Demo mode has no foreign keys, so an event there keeps pointing at the
-- deleted project. Every reader already resolves the project with a lookup and
-- renders nothing when it misses, which is the same as unlinked.
-- ===========================================================================

alter table events drop constraint if exists events_project_id_fkey;
alter table events
  add constraint events_project_id_fkey
  foreign key (project_id) references projects (id) on delete set null;

insert into schema_migrations (version)
values ('0061_events_outlive_their_project')
on conflict (version) do nothing;

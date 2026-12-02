import { createClient } from "./server";

/**
 * Remove the Google login of somebody whose profile was just deleted.
 *
 * Calls `delete_orphaned_login` (migration 0058) as the SIGNED-IN member, not
 * with the service-role key: the function checks the caller is a Co-Lead via
 * `auth.uid()`, which only means something on a real session, and
 * `lib/supabase/admin.ts` forbids that key in a Server Action anyway.
 *
 * Without this a deleted person is stranded — see the migration's header. The
 * function refuses while a profile still exists, so this must run AFTER
 * `deleteMember` has committed, never before.
 *
 * Inert when Supabase is not configured, the same way file storage and Discord
 * are: demo mode has no logins to remove, so there is nothing to do and nothing
 * to report.
 */
export async function deleteOrphanedLogin(
  memberId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  if (!supabase) return { ok: true };

  const { error } = await supabase.rpc("delete_orphaned_login", {
    target: memberId,
  });

  if (error) {
    console.error(
      `[logins] couldn't remove login ${memberId}: ${error.message}`
    );
    return { ok: false, error: error.message };
  }
  return { ok: true };
}

"use client";

import { useState } from "react";

import { ActionButton, ActionForm } from "./action-form";
import { admitMemberAction, deleteMemberAction } from "@/lib/actions";

/**
 * Let somebody into the club.
 *
 * One press, and that is the whole feature. It used to also pick who they
 * report to, because a member with no Lead was invisible to the half of the app
 * that ran on the reporting chain -- nobody read their check-ins and nothing
 * escalated when they went quiet. That half of the app is gone as of
 * 2026-08-24, so there is nothing to assign and no second step to skip.
 *
 * A member with no PROJECT is the shape of that problem now, and it is a much
 * better one: it is visible on Find Work, it is visible on the roster, and the
 * member can fix it themselves by asking to join something.
 *
 * `admitMemberAction`, not `setMemberStatusAction`. Admitting is open to any
 * Lead; deactivating somebody is Co-Lead only. One action serving both acts is
 * what forced the old code to guess which one it was from the row.
 */
export function AdmitMemberForm({
  memberId,
  memberName,
}: {
  memberId: string;
  /** Used in the confirmation copy, so it names a person rather than "them". */
  memberName: string;
}) {
  const firstName = memberName.split(" ")[0];

  return (
    <ActionForm
      action={admitMemberAction}
      className="flex flex-wrap items-center justify-end gap-2"
      renderSubmit={(pending) => (
        <button
          type="submit"
          disabled={pending}
          className="rounded-tile bg-cardinal-600 hover:bg-cardinal-700 px-3 py-1.5 text-sm font-semibold text-white transition-colors disabled:opacity-60"
          title={`Give ${firstName} access to the club's pages.`}
        >
          {pending ? "Admitting…" : "Admit"}
        </button>
      )}
    >
      <input type="hidden" name="memberId" value={memberId} />
    </ActionForm>
  );
}

/**
 * Turn somebody away from the waiting list.
 *
 * The other answer to the question `AdmitMemberForm` asks. Declining removes
 * their profile AND their Google login (migration 0058), so they are not left
 * in limbo on the "account inactive" screen — and if they sign in again they
 * simply show up here as waiting again. Declined, not banned.
 *
 * Offered only when `deletionBlockers` is empty and the viewer is a Co-Lead,
 * decided on the server; this component just asks. Somebody waiting who
 * already has history is never offered it, because leaving them inactive is
 * already "not let in" and declining would erase what they did.
 *
 * Two steps, because unlike Admit it cannot be undone from here — and the
 * second step names the person, so it is never a click on the wrong row.
 */
export function DeclineMemberForm({
  memberId,
  memberName,
}: {
  memberId: string;
  memberName: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const firstName = memberName.split(" ")[0];

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        className="text-ink-muted hover:text-risk-fg px-2 py-1.5 text-sm font-semibold transition-colors"
      >
        Decline
      </button>
    );
  }

  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="text-ink-soft text-xs">Decline {firstName}?</span>
      <ActionButton
        action={deleteMemberAction}
        fields={{ memberId }}
        label="Yes, decline"
        pendingLabel="Declining…"
        tone="danger"
      />
      <button
        type="button"
        onClick={() => setConfirming(false)}
        className="text-ink-muted hover:text-ink text-xs font-semibold"
      >
        Keep
      </button>
    </span>
  );
}

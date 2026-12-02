import Link from "next/link";

import { PageHeader } from "@/components/layout/page-header";
import {
  InviteMemberForm,
  MemberAdminControls,
} from "@/components/forms/member-admin";
import { Badge } from "@/components/ui/badge";
import { AccessIssues } from "@/components/ui/access-issues";
import { Avatar } from "@/components/ui/avatar";
import { Card, CardBody } from "@/components/ui/card";
import { SectionLabel } from "@/components/ui/section-label";
import { getRoster } from "@/lib/data/members";
import { getViewer } from "@/lib/data/viewer";
import { ROLE_LABELS, ROLE_TONES } from "@/lib/labels";
import { can, isCoLead } from "@/lib/permissions";
import { appUrl } from "@/lib/urls";

export default async function MembersPage() {
  const [roster, viewer] = await Promise.all([getRoster(), getViewer()]);
  const mayInvite = can.inviteMember(viewer.actor);

  /*
    Two ways to be locked out, and the roster showed them identically.

    `lastActiveAt` is the discriminator: set means they've signed in at least
    once, so an inactive row is one click from working. Undefined means the row
    has never been used — nearly always because the invite email isn't the
    address Google returns, in which case inviting them again just creates a
    second row that also never links.
  */
  const lockedOut = roster.filter(({ member }) => member.status !== "active");
  const waitingRows = lockedOut.filter(({ member }) => member.lastActiveAt);
  const waitingForActivation = waitingRows.map(({ member }) => member);

  /*
    Who on the waiting list can be DECLINED — the same rule as Delete, because
    declining IS deleting: it removes the profile and the login, so a later
    sign-in starts them over as somebody waiting.

    Somebody waiting who already HAS history (deactivated after doing real work)
    is not offered it. Leaving them inactive is already "not let in", and
    declining would erase what they did — and the row says so, because the
    roster card above it only counts DELIVERED work, so somebody with six log
    entries reads "0 delivered · 0 projects" and a missing button looks like a
    bug. That is exactly how it was first reported.
  */
  const declinable = new Set(
    waitingRows
      .filter(
        ({ member, deletionBlockers }) =>
          can.deleteMember(viewer.actor, member.id) &&
          deletionBlockers.length === 0
      )
      .map(({ member }) => member.id)
  );
  const declineBlockedBecause = new Map(
    waitingRows
      .filter(
        ({ member, deletionBlockers }) =>
          can.deleteMember(viewer.actor, member.id) &&
          deletionBlockers.length > 0
      )
      .map(({ member, deletionBlockers }): [string, string[]] => [
        member.id,
        deletionBlockers,
      ])
  );
  const neverSignedIn = roster
    .filter(({ member }) => !member.lastActiveAt && member.status !== "alumni")
    .map(({ member }) => member);
  const mayAppointLeadership = isCoLead(viewer.actor);

  return (
    <div className="space-y-6">
      <PageHeader
        label="Roster"
        title="Members"
        description={`${roster.length} active members. Who's on what, and what they're cleared to use, is public.`}
        action={
          mayInvite ? (
            <InviteMemberForm
              canAppointLeadership={mayAppointLeadership}
              /*
                Built here, not in the form: `appUrl` reads the host out of the
                environment, which only exists on the server.
              */
              joinUrl={appUrl("/login")}
            />
          ) : undefined
        }
      />

      {/*
        Shown only to whoever can actually fix it, and only when there IS
        something to fix. A standing "0 access issues" panel is how a page
        teaches you to skip a section.
      */}
      {mayInvite ? (
        <AccessIssues
          waitingForActivation={waitingForActivation}
          declinable={declinable}
          declineBlockedBecause={declineBlockedBecause}
          neverSignedIn={neverSignedIn}
        />
      ) : null}

      <Card>
        <CardBody>
          <SectionLabel>All Members</SectionLabel>

          <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {roster.map(
              ({
                member,
                leads,
                committedCount,
                reCount,
                deliverablesCompleted,
                overdueDeliverables,
                deletionBlockers,
              }) => (
                // A div, not a Link. The card now holds admin controls, and
                // buttons cannot be nested inside an anchor — the name below
                // carries the link instead.
                /*
                  `min-w-0` is load-bearing, not tidiness.

                  A grid item defaults to `min-width: auto`, which means it
                  refuses to shrink below the intrinsic minimum of its content
                  — here a long major, a division badge and an avatar on one
                  row. On a 375px phone every card came out 302px inside a
                  286px column and the roster scrolled sideways off an iPhone.
                  Measured, not guessed: 302 -> 286 with this one class.
                */
                <div
                  key={member.id}
                  className="rounded-tile border-line min-w-0 border px-4 py-4"
                >
                  <div className="flex items-start gap-3">
                    <Avatar
                      name={member.fullName}
                      photoUrl={member.photoUrl}
                      className="size-11 text-sm"
                    />
                    <div className="min-w-0 flex-1">
                      {/*
                        The name owns its own line, and the badges own theirs.

                        They used to share a non-wrapping flex row: the name was
                        `truncate` (so it could shrink) and every badge is
                        `whitespace-nowrap` (so none of them could). Add a
                        division called "Stanford UAV Operational Support" and
                        the badges claimed the whole row, the name truncated to
                        nothing, and the ONLY link to somebody's profile
                        silently disappeared from the roster.

                        Splitting the rows makes that impossible rather than
                        unlikely — no amount of badge text can push the name out
                        now, whatever anybody names a division.
                      */}
                      <Link
                        href={`/members/${member.id}`}
                        className="text-ink hover:text-cardinal-600 block truncate text-[15px] font-bold"
                      >
                        {member.fullName}
                      </Link>

                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {member.globalRole !== "member" ? (
                          <Badge tone={ROLE_TONES[member.globalRole]}>
                            {ROLE_LABELS[member.globalRole]}
                          </Badge>
                        ) : null}
                        {/*
                          WHAT they lead, not just that they do.

                          "Lead" alone doesn't say whether somebody runs a whole
                          division — which makes them a top PL over every project
                          inside it — or one sub-team. This page is where people
                          answer "who do I ask about this?", so it names the unit.

                          Capped and title-attributed: division names are free
                          text and somebody will eventually write a sentence.
                        */}
                        {leads.map((unit) => (
                          <Badge
                            key={unit.id}
                            tone={unit.isDivision ? "cardinal" : "neutral"}
                            className="max-w-[13rem] overflow-hidden text-ellipsis"
                          >
                            <span
                              className="truncate"
                              title={`${unit.name} — ${unit.isDivision ? "division lead" : "sub-team lead"}`}
                            >
                              {unit.name}
                            </span>
                          </Badge>
                        ))}
                        {/* Alumni and deactivated people stay on the roster so
                            they can be brought back. Say which they are. */}
                        {member.status !== "active" ? (
                          <Badge tone="neutral">
                            {member.status === "alumni"
                              ? "Alumni"
                              : "Deactivated"}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="text-ink-muted mt-0.5 truncate text-sm">
                        {member.major}
                        {member.classYear
                          ? ` · '${String(member.classYear).slice(2)}`
                          : ""}
                      </p>

                      <div className="text-ink-soft mt-2.5 space-y-1 text-sm">
                        {/* Delivered work leads — it's the public, honest signal */}
                        <p>
                          <span className="text-ink font-semibold">
                            {deliverablesCompleted}
                          </span>{" "}
                          delivered
                          {overdueDeliverables > 0 ? (
                            <span className="text-cardinal-600">
                              {" "}
                              · {overdueDeliverables} overdue
                            </span>
                          ) : null}
                        </p>
                        <p>
                          {committedCount}{" "}
                          {committedCount === 1 ? "project" : "projects"}
                          {reCount > 0 ? (
                            <span className="text-cardinal-600 font-semibold">
                              {" "}
                              · PL on {reCount}
                            </span>
                          ) : null}
                        </p>
                      </div>

                      <div className="mt-3">
                        <MemberAdminControls
                          memberId={member.id}
                          memberName={member.fullName}
                          role={member.globalRole}
                          status={member.status}
                          canSetRole={can.setGlobalRole(
                            viewer.actor,
                            member.id
                          )}
                          canSetStatus={can.setMemberStatus(
                            viewer.actor,
                            viewer.graph,
                            member.id
                          )}
                          /*
                            Offered only when the operation would accept it.
                            Permission says WHO may delete (a Co-Lead, never
                            themselves); the blockers say WHOM. Both have to
                            pass, or the button is a dead control.
                          */
                          canDelete={
                            can.deleteMember(viewer.actor, member.id) &&
                            deletionBlockers.length === 0
                          }
                          deleteBlockedBecause={
                            can.deleteMember(viewer.actor, member.id)
                              ? deletionBlockers
                              : []
                          }
                        />
                      </div>
                    </div>
                  </div>
                </div>
              )
            )}
          </div>
        </CardBody>
      </Card>
    </div>
  );
}

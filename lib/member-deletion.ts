/**
 * ============================================================================
 * Who may be deleted outright — and why it is almost nobody
 * ============================================================================
 *
 * CLAUDE.md's standing rule is "never hard-delete people: deactivate. History
 * must survive graduations." That rule is about HISTORY, and this module is the
 * one place it is precise about what history is, so the exception can be exact
 * rather than a judgement call made at a button.
 *
 * A person may be deleted only when the app holds nothing that is theirs:
 *
 *   - they own no deliverable,
 *   - they have logged no work,
 *   - they are on no project, in any role,
 *   - they are not the primary PL of anything,
 *   - they started no project,
 *   - they lead no division,
 *   - they have no check-in on record,
 *   - they hold no training certification,
 *   - they have asked for no help, and replied to nobody else's ask,
 *   - they have sent leadership no request,
 *   - they have asked to join no project,
 *
 * and they are NOT leadership. Co-Leads, Leads and Advisors are protected
 * whatever they have done: a Lead with an empty record is a seat the club gave
 * somebody on purpose, and an Advisor is not expected to own work at all, so
 * "has done nothing" is the normal state of a good one rather than evidence of
 * anything. Those people leave through Deactivate, like everyone with history.
 *
 * Decided by the club on 2026-12-01, alongside a full reset of projects and
 * divisions. The definition is the one the club was shown and chose.
 *
 * ---------------------------------------------------------------------------
 * Why this is not a judgement anybody can override
 * ---------------------------------------------------------------------------
 *
 * `deleteMember` used to take `force`, letting a Co-Lead delete somebody WITH
 * history after ticking a box that said "only for a duplicate profile". A
 * duplicate profile has nothing on it — it is a row nobody can sign in to — so
 * it passes this rule without any override, and the box only ever did anything
 * for a real person's real record. That is the case the standing rule exists
 * to protect, so the override went rather than being kept for an edge case
 * that does not need it.
 *
 * ---------------------------------------------------------------------------
 * Evaluated LIVE, which has one consequence worth knowing
 * ---------------------------------------------------------------------------
 *
 * Deleting a project takes its deliverables and memberships with it, so after
 * a reset somebody whose only involvement was being on a project reads as
 * having nothing. That is correct — the club deleted that history itself — but
 * it means the set of deletable people grows when projects are removed, and a
 * Co-Lead clearing out a roster after a reset should expect that.
 */

import type {
  Deliverable,
  HelpRequest,
  JoinRequest,
  Member,
  MemberCertification,
  MemberRequest,
  Project,
  ProjectAdvisor,
  ProjectMembership,
  ProgressUpdate,
  Team,
  WorkLog,
} from "./types.ts";

/** The collections the rule reads. A subset of the store, so tests stay small. */
export interface DeletionFacts {
  deliverables: Deliverable[];
  workLogs: WorkLog[];
  projectMemberships: ProjectMembership[];
  projects: Project[];
  teams: Team[];
  progressUpdates: ProgressUpdate[];
  /**
   * Added on top of the definition the club chose, deliberately: a training
   * certification is a record somebody VERIFIED about this person, and
   * `member_certifications` cascades on profile delete, so without this it
   * would vanish silently. It changed nobody's eligibility when it was added —
   * none of the twelve people deletable at the time held one — and the
   * direction worth erring in is more protection, never less.
   */
  certifications: MemberCertification[];
  /*
    Everything below was MISSING from the first version of this rule. It was
    found on 2026-12-02 by listing every foreign key that points at
    `profiles` and asking of each one "does the rule look here?". Each of
    these cascades on profile delete and is something the person did, and the
    club's definition was "nothing at all" — so leaving them out quietly
    deleted things that definition protects. Nobody was affected: none of the
    people deletable at the time had any of them.

    The ones deliberately NOT counted, so the next reader doesn't re-add them:
      - `calendar_feeds`, `mcp_tokens` — access, not history. Going with the
        person is the point.
      - `team_memberships`, `lead_history` — nothing in the app reads or
        writes either any more (`lead_history` went with the reporting chain).
      - `advisor_profiles` — Advisors are protected by role already.

    Worth repeating whenever a table gains a `member_id`: a rule that forgets a
    kind of history deletes it without anybody being told it existed.
  */
  /**
   * "I'm stuck" asks, with their replies attached. An ask is the asker's; a
   * reply is the replier's — and deleting an ask takes every reply on it, so
   * either one is something.
   */
  helpRequests: HelpRequest[];
  /** Asks sent to somebody in leadership — "can I have access to…". */
  memberRequests: MemberRequest[];
  /**
   * A pending one sits in a PL's queue; deleting the asker would make it
   * vanish from under them with no explanation.
   */
  joinRequests: JoinRequest[];
  /**
   * An advisor slot on a project. Only an Advisor can be given one, and they
   * are protected by role — but somebody demoted afterwards keeps the slot,
   * and "on no project, in any role" should mean what it says.
   */
  projectAdvisors: ProjectAdvisor[];
}

const PROTECTED_ROLE_REASON: Partial<Record<Member["globalRole"], string>> = {
  co_lead: "is a Co-Lead",
  lead: "is a Lead",
  advisor: "is an Advisor",
};

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Every reason this person cannot be deleted. Empty means they can be.
 *
 * Returns ALL the reasons rather than the first, because the refusal is shown
 * to a person deciding what to do next, and "is on 2 projects" alone invites
 * removing them from both and trying again only to hit "has logged work".
 */
export function deletionBlockers(
  member: Pick<Member, "id" | "globalRole">,
  facts: DeletionFacts
): string[] {
  const reasons: string[] = [];

  const role = PROTECTED_ROLE_REASON[member.globalRole];
  if (role) reasons.push(role);

  const owns = facts.deliverables.filter((d) => d.ownerId === member.id).length;
  if (owns > 0) reasons.push(`owns ${plural(owns, "deliverable")}`);

  const logs = facts.workLogs.filter((w) => w.memberId === member.id).length;
  if (logs > 0) reasons.push(`has logged work ${plural(logs, "time")}`);

  const onProjects = new Set(
    [...facts.projectMemberships, ...facts.projectAdvisors]
      .filter((m) => m.memberId === member.id)
      .map((m) => m.projectId)
  ).size;
  if (onProjects > 0) reasons.push(`is on ${plural(onProjects, "project")}`);

  /*
    Primary PL is checked on its own even though a primary PL is normally also
    a member of the project. In Postgres `projects.primary_re_id` is ON DELETE
    RESTRICT, so a delete that slipped past here would fail at the database
    with a constraint name instead of a sentence.
  */
  const primary = facts.projects.filter(
    (p) => p.primaryReId === member.id
  ).length;
  if (primary > 0) {
    reasons.push(`is the primary PL of ${plural(primary, "project")}`);
  }

  const started = facts.projects.filter(
    (p) => p.createdBy === member.id
  ).length;
  if (started > 0) reasons.push(`started ${plural(started, "project")}`);

  const leads = facts.teams.filter((t) => t.leadId === member.id).length;
  if (leads > 0) reasons.push(`leads ${plural(leads, "division")}`);

  const checkIns = facts.progressUpdates.filter(
    (u) => u.memberId === member.id
  ).length;
  if (checkIns > 0)
    reasons.push(`has ${plural(checkIns, "check-in")} on record`);

  const certs = facts.certifications.filter(
    (c) => c.memberId === member.id
  ).length;
  if (certs > 0) {
    reasons.push(`holds ${plural(certs, "training certification")}`);
  }

  const asked = facts.helpRequests.filter(
    (h) => h.memberId === member.id
  ).length;
  if (asked > 0) reasons.push(`has asked for help ${plural(asked, "time")}`);

  /*
    Counted by ask, not by reply: three replies on one thread is one
    conversation, and "has replied on 3 help requests" would overstate it.
  */
  const repliedOn = facts.helpRequests.filter((h) =>
    h.replies.some((r) => r.memberId === member.id)
  ).length;
  if (repliedOn > 0) {
    reasons.push(`has replied on ${plural(repliedOn, "help request")}`);
  }

  const sent = facts.memberRequests.filter(
    (r) => r.memberId === member.id
  ).length;
  if (sent > 0) reasons.push(`has sent leadership ${plural(sent, "request")}`);

  const askedToJoin = new Set(
    facts.joinRequests
      .filter((j) => j.memberId === member.id)
      .map((j) => j.projectId)
  ).size;
  if (askedToJoin > 0) {
    reasons.push(`has asked to join ${plural(askedToJoin, "project")}`);
  }

  return reasons;
}

/** "is a Lead and has logged work 3 times" — for the refusal and the UI. */
export function describeBlockers(reasons: string[]): string {
  if (reasons.length <= 1) return reasons[0] ?? "";
  return `${reasons.slice(0, -1).join(", ")} and ${reasons[reasons.length - 1]}`;
}

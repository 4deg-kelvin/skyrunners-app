/**
 * Project tree and project detail.
 *
 * PHASE 1 NOTE: `getProjectTree` is the one query worth turning into a single
 * recursive CTE (`v_project_tree` in docs/DATA_MODEL.md). Fetching children per
 * node would be a round trip per project — that's the classic way a tree view
 * gets slow.
 */

import {
  activeMembers,
  archivedDivisions,
  artifactsFor,
  childProjects,
  childTeams,
  deliverableTodos,
  divisionForProject,
  getMember,
  getProject,
  daysWorkedOnProject,
  isOverdue,
  pendingRequestsFor,
  projectAdvisors,
  advisorOptions,
  projectAttentionFlags,
  projectBreadcrumb,
  baselineDueDate,
  baselineTargetDate,
  deadlineChanges,
  projectDeliverables,
  projectMembers,
  projectNotices,
  projectProgress,
  projectREs,
  projectUpdateFeed,
  divisions,
  today,
} from "@/lib/mock-data";
import { readStore } from "@/lib/store/disk";
import { MAX_BACKDATE_DAYS } from "@/lib/store/operations";
import { addDays, daysBetweenDays } from "@/lib/dates";
import {
  eligibleDeliverableTargets,
  eligibleProjectTargets,
  resolveDependencies,
  rootProjectIdOf,
  type ResolvedDependency,
} from "@/lib/dependencies";
import { milestoneStage, type MilestoneStage } from "@/lib/milestones";
import { undoRefusal } from "@/lib/deadline-undo";
import { signDocumentUrls } from "@/lib/supabase/storage";
import type {
  DependencyEndKind,
  ClubEvent,
  Deliverable,
  DeliverableTodo,
  JoinRequest,
  Member,
  Project,
  ProjectArtifact,
  ProjectAttentionFlag,
  ProjectMembership,
  ProjectDeadlineChange,
  ProjectNotice,
  Team,
  WorkLog,
  UpdateEntry,
} from "@/lib/types";

function daysWaitingOn(since: string): number {
  const ms = new Date(today()).getTime() - new Date(since).getTime();
  return Math.max(0, Math.round(ms / 86_400_000));
}
import type { BreadcrumbNode } from "./my-work";
import { preloadLiveStore } from "@/lib/store/request";
import {
  buildGantt,
  projectTone,
  type GanttChart,
  type GanttTone,
} from "@/lib/gantt";
import {
  isCoLead,
  leadsTeamAtOrAbove,
  type Actor,
  type OrgGraph,
} from "@/lib/permissions";

/**
 * How far ahead a scheduled session shows on a project's Gantt chart.
 *
 * A week. See the note at the loop that uses it: a project with a weekly build
 * session would otherwise put fifty-two dots a year on a chart whose rows are
 * meant to be deliverables, and nobody reads a Gantt to learn that Tuesdays
 * exist. Sessions further out live on /calendar, which is built for browsing.
 */
const GANTT_SESSION_DAYS = 7;

export interface ProjectTreeNode {
  project: Project;
  /** Primary PL first. */
  res: Member[];
  /** Committed members only — following doesn't count as staffing. */
  memberCount: number;
  progress: ReturnType<typeof projectProgress>;
  /**
   * Deliverables somebody has marked blocked.
   *
   * Separate from `project.health`, which is the PL's own judgement and only
   * changes when they update it. Someone marking their work blocked is a fact,
   * and it needs to reach the page people browse — otherwise the person who
   * could unblock them never finds out.
   */
  blockedCount: number;
  children: ProjectTreeNode[];
}

export interface DivisionProjects {
  division: Team;
  lead?: Member;
  roots: ProjectTreeNode[];
}

/**
 * Every project under this one, at any depth.
 *
 * Cycle-guarded: `parentId` is a plain column, and a project reparented under
 * its own child would spin here rather than fail. Mirrors the guard in
 * `operations.ts`, which is what actually refuses the completion — this copy
 * exists so the page can warn first.
 */
function descendantsOf(projectId: string): Project[] {
  const found: Project[] = [];
  const seen = new Set<string>([projectId]);
  let frontier = [projectId];

  while (frontier.length > 0) {
    const next: string[] = [];
    for (const parentId of frontier) {
      for (const child of childProjects(parentId)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        found.push(child);
        next.push(child.id);
      }
    }
    frontier = next;
  }
  return found;
}

/** Look up a signed URL, tolerating a row that has no stored file. */
function signedFor(
  signed: Map<string, string>,
  storagePath?: string
): string | undefined {
  return storagePath ? signed.get(storagePath) : undefined;
}

function buildNode(project: Project): ProjectTreeNode {
  return {
    project,
    res: projectREs(project.id),
    memberCount: projectMembers(project.id).filter(
      (pm) => pm.commitment === "committed"
    ).length,
    progress: projectProgress(project.id),
    blockedCount: projectDeliverables(project.id).filter(
      (d) => d.status === "blocked"
    ).length,
    children: childProjects(project.id).map(buildNode),
  };
}

/**
 * Every project, grouped under the Division it ultimately belongs to.
 *
 * Grouping uses `divisionForProject`, which walks the org tree upward, rather
 * than matching `teamId` against divisions directly. A project owned by a
 * sub-team (Propulsion, say) would otherwise appear under no division at all
 * and be invisible on the page whose whole job is discoverability.
 */
export async function getProjectTree(): Promise<DivisionProjects[]> {
  // Ensure the live snapshot exists before any synchronous read.
  //
  // Idempotent and free once loaded. It's here rather than left to the caller
  // because pages legitimately do `Promise.all([getRoster(), getViewer()])` —
  // which starts the read BEFORE getViewer has preloaded, and every such page
  // then died on "Live store not loaded". Guarding at the boundary means call
  // order stops mattering.
  await preloadLiveStore();
  /*
    `childProjects(null)` rather than filtering the store by hand: it's the
    same set, with projects ordered by target date and undated ones last.
    Every level uses the same order as the project and division timelines.
  */
  const roots = childProjects(null);

  return divisions().map((division) => ({
    division,
    lead: division.leadId ? getMember(division.leadId) : undefined,
    roots: roots
      .filter((p) => divisionForProject(p.id)?.id === division.id)
      .map(buildNode),
  }));
}

/** Projects whose division can't be resolved — a data-integrity warning. */
export async function getOrphanedProjects(): Promise<Project[]> {
  // Ensure the live snapshot exists before any synchronous read.
  //
  // Idempotent and free once loaded. It's here rather than left to the caller
  // because pages legitimately do `Promise.all([getRoster(), getViewer()])` —
  // which starts the read BEFORE getViewer has preloaded, and every such page
  // then died on "Live store not loaded". Guarding at the boundary means call
  // order stops mattering.
  await preloadLiveStore();
  return readStore().projects.filter(
    (p) => p.parentId === null && !divisionForProject(p.id)
  );
}

export interface ProjectMemberRow {
  membership: ProjectMembership;
  member?: Member;
  /**
   * Distinct days this person has logged work ON THIS PROJECT.
   *
   * `can.viewMemberWorkOnProject` has existed since the privacy model was
   * written and was referenced by nothing but its own tests — so the one thing
   * a PL is explicitly allowed to see about somebody's effort was computable,
   * permitted, and displayed nowhere.
   *
   * This is the per-project half of the split: a PL sees engagement with their
   * own work, and never the person's record, reliability or anything about
   * projects they don't run. Those belong to the member and their Lead.
   *
   * Was a sum of hours until 2026-08-14. Days rather than entries, so three
   * entries in one afternoon read as one day — counting entries would rebuild
   * the volume metric that was just removed, in a new unit.
   *
   * Live off `work_logs`, so it moves the moment somebody logs — it does NOT
   * wait for a check-in.
   */
  daysWorked: number;
}

export interface DeliverableRowData {
  deliverable: Deliverable;
  owner?: Member;
  overdue: boolean;
  /**
   * The checklist under it, already ordered.
   *
   * Joined here rather than fetched by the row component, for the same reason
   * everything else on this page is: a lookup inside the render loop is
   * harmless against an array and one round trip per deliverable against
   * Postgres.
   */
  todos: DeliverableTodo[];
  /**
   * What this deliverable waits on, resolved and date-checked.
   *
   * Declared links only. The conflict flag is computed here, in the one place
   * that comparison lives, so the panel, the row and the timeline mark can
   * never disagree about whether something is late.
   */
  dependencies: ResolvedDependency[];
  /** What this deliverable may wait on, for its picker. */
  dependencyOptions: DependencyOptions;
  /**
   * For a MILESTONE, which stage of the chain it is at. Undefined for a
   * deliverable, which has an owner and therefore a real stored status.
   *
   * Derived here rather than in the row, because deciding it needs every other
   * milestone on the project and a component is given one row. See
   * `lib/milestones.ts`.
   */
  milestoneStage?: MilestoneStage;
}

/**
 * What a picker may offer, for one dependent.
 *
 * Shared between the project panel and every deliverable panel, and NOT the
 * same list for each: the scope rules take the dependent's kind into account,
 * so a project and a deliverable on that project see different things. See
 * `lib/dependencies.ts`.
 */
export interface DependencyOptions {
  projects: { id: string; name: string }[];
  /** Attributed to their project when that isn't the one being edited. */
  deliverables: { id: string; title: string; projectName?: string }[];
  /**
   * The top-level project everything above sits under, for the panel's copy.
   *
   * Absent when the panel's own project IS that top-level project, because
   * "anything under X" reads as a restriction and there is none to state.
   */
  rootName?: string;
}

/** One scheduled session on a project, with everything the row needs. */
export interface ProjectEventRow {
  event: ClubEvent;
  attendees: Member[];
  organiser?: Member;
  isAttending: boolean;
  /** The organiser, or leadership. Same rule as the calendar. */
  canManage: boolean;
}

export interface ProjectDetailView {
  project: Project;
  breadcrumb: BreadcrumbNode[];
  division?: Team;
  res: Member[];
  /**
   * Faculty or project advisors named on this project.
   *
   * Separate from `members` and `res` on purpose — an advisor is not staff, so
   * they appear beside "Who to ask" and in none of the counts. See
   * `ProjectAdvisor`.
   */
  advisors: Member[];
  /** Active advisors not already named here, for the PL's picker. */
  advisorChoices: { id: string; fullName: string }[];
  members: ProjectMemberRow[];
  children: ProjectTreeNode[];
  parent?: Project;
  /**
   * This project's own timeline: its span, its deliverables, its sub-projects.
   *
   * Scoped to the project and nothing above or beside it. The division chart
   * on /projects answers "how does the division's work stack up"; this one
   * answers "how does MY work stack up", which is the question somebody
   * standing on this page actually has. Deliverables appear here and ONLY here
   * — putting every deliverable in the club on the division chart would bury
   * the projects under a hundred diamonds.
   */
  timeline: GanttChart | null;
  /**
   * Sessions and reviews scheduled for this project, soonest first.
   *
   * The other half of the calendar link. An event already carried a
   * `projectId` and the calendar already linked BACK to the project — but
   * nothing went the other way, so somebody reading a project had no idea a
   * build session for it was on Thursday. That is exactly the "I can't find
   * something to do" problem the app exists to remove, arriving on the page
   * where the work is described.
   *
   * Past events are dropped. A project page is about what happens next; the
   * calendar is the record.
   */
  events: ProjectEventRow[];
  /**
   * Recent hours logged against this project, newest first, with what people
   * wrote.
   *
   * The per-project half of the effort split, and the useful half for a PL:
   * "3.5 hrs — ran the tensile coupons" tells you what happened, where "3.5
   * hrs" only tells you somebody was busy. The description field has existed
   * since hours logging shipped and was rendered on exactly one screen: the
   * member's own list of their own entries.
   *
   * Independent of deliverables and of check-ins. Logging is blocked only by
   * not being on the project, dating it more than a week back, or a check-in
   * already having reported that day — signing a deliverable off has no
   * bearing on it at all.
   */
  recentWorkLog: {
    log: WorkLog;
    member?: Member;
  }[];
  /** The whole task model: one flat list, one owner each. */
  deliverables: DeliverableRowData[];
  /**
   * The project's engineering record — mostly links, not uploads.
   *
   * `href` is resolved HERE rather than in the component, because an uploaded
   * file lives in a private bucket and its address is a signed URL that has to
   * be minted per request. A component can't do that (it would need a Supabase
   * client and an await), and letting it try is how a page ends up doing one
   * round trip per row.
   *
   * Undefined when a stored file can't be signed — a missing object should
   * render as an un-openable row, not take the page down.
   */
  artifacts: {
    artifact: ProjectArtifact;
    uploadedBy?: Member;
    href?: string;
  }[];
  progress: ReturnType<typeof projectProgress>;
  /**
   * What this PROJECT waits on, resolved and date-checked.
   *
   * Declared links only — nothing here is derived from the tree. See
   * `lib/dependencies.ts` for why this is not a critical path.
   */
  dependencies: ResolvedDependency[];
  /**
   * What waits on THIS project, so a PL can see they are holding somebody up.
   *
   * The half a PL cannot otherwise discover: the other project's page shows the
   * link, and theirs would not. Names only — the detail belongs on the page
   * that declared it.
   */
  blocking: { name: string; href?: string; kind: DependencyEndKind }[];
  /**
   * What this project could wait on, for the picker.
   *
   * Computed here rather than in the form because it needs the whole project
   * list, and a Client Component must not read the store.
   */
  dependencyOptions: DependencyOptions;
  /** Why this project may need leadership attention. */
  attentionFlags: ProjectAttentionFlag[];
  /** Every update entry written about this project, newest first. */
  updateFeed: {
    entry: UpdateEntry;
    author?: Member;
    submittedAt: string;
    /** Which PL answered this section, if one has. */
    responder?: Member;
  }[];
  /**
   * Automatic announcements, newest first, with the chain they went up
   * resolved to names. Rendered in the same feed as `updateFeed`.
   */
  notices: {
    notice: ProjectNotice;
    actor?: Member;
    notified: Member[];
  }[];
  /**
   * Every move of this project's target date, newest first, with who did it.
   *
   * The whole point of recording slips is that somebody can read them, so this
   * is unconditional — no permission gate. A schedule is the public per-project
   * half of the transparency rule, and a slip nobody outside the project can see
   * is how a division plans against a date that was abandoned weeks ago.
   */
  deadlineHistory: {
    change: ProjectDeadlineChange;
    actor?: Member;
    /** Days the date moved. Negative when it was pulled IN. */
    daysMoved: number;
    /**
     * The deliverable this row is about, when it is about one.
     *
     * Undefined means the row records the PROJECT's own target moving. Since
     * migration 0042 one list covers both, which is the point — "this slipped
     * three weeks, and here is which work slipped with it" is one question.
     *
     * Resolved here rather than in the page: a lookup per row inside a render
     * loop is a query per row once this is Postgres.
     */
    deliverableTitle?: string;
    /**
     * The date Undo would put back, when this push-back can be undone — the
     * same rule the operation applies (`lib/deadline-undo.ts`), so the button
     * appears exactly where it would work. Undefined when it can't be.
     * Whether THIS viewer may press it is the page's question, not this one.
     */
    undoBackTo?: string;
  }[];
  /**
   * The first date ever committed to, when it differs from the current target.
   *
   * Derived from `deadlineHistory` rather than stored — see
   * `baselineTargetDate`. Undefined means the schedule has never moved, which
   * the UI says out loud rather than showing an empty history panel.
   */
  baselineTargetDate?: string;
  /**
   * Sub-projects at any depth that aren't complete yet.
   *
   * The operation refuses a completion while this is non-empty. Surfacing it
   * here lets the edit form say so BEFORE the submit, rather than only in the
   * error afterwards — the difference between a rule and a rejection.
   */
  incompleteDescendants: { id: string; name: string; slug: string }[];
  /** Requests waiting on the PL, with requester attached. */
  pendingRequests: {
    request: JoinRequest;
    requester?: Member;
    daysWaiting: number;
  }[];
  /** The viewer's own pending request, if they've already asked. */
  myPendingRequest?: JoinRequest;
  /**
   * Who a PL can hand work to: everyone active, not just current members.
   *
   * Assigning a deliverable is how someone gets added (the action auto-adds
   * them), so limiting this to existing members would reintroduce the two-step
   * that decision removed. It lives here rather than in the page because pages
   * are not allowed to import `lib/mock-data` — ESLint enforces that boundary.
   */
  assignableMembers: { id: string; fullName: string }[];
  /**
   * Teams this project could belong to, for the owning-team picker.
   *
   * Both `/projects` and `/find-work` group by division and resolve it by
   * walking up from the project's team, so a project with no team shows up on
   * neither. Fixing that has to be possible from the project itself.
   */
  teamOptions: { id: string; name: string }[];
  /**
   * Today in club time, and how far back a log entry may be dated.
   *
   * Here because the project page now carries its own "log what you did" form —
   * the same component the dashboard and My Work use, scoped to this project. The
   * form needs both, and computing "today" in the component would read the
   * browser's clock, which is the seven-hour bug in `lib/dates.ts`.
   */
  today: string;
  maxBackdateDays: number;
}

export async function getProjectBySlug(
  slug: string,
  viewerId: string,
  /** Whether the viewer may manage anyone's event here. Same rule as the calendar. */
  viewerIsLeadership = false
): Promise<ProjectDetailView | null> {
  // Ensure the live snapshot exists before any synchronous read.
  //
  // Idempotent and free once loaded. It's here rather than left to the caller
  // because pages legitimately do `Promise.all([getRoster(), getViewer()])` —
  // which starts the read BEFORE getViewer has preloaded, and every such page
  // then died on "Live store not loaded". Guarding at the boundary means call
  // order stops mattering.
  await preloadLiveStore();
  const project = readStore().projects.find((p) => p.slug === slug);
  if (!project) return null;

  const allFlags = projectAttentionFlags();

  /*
    Read the three collections dependencies need ONCE, here.

    `resolveDependencies` is called for the project and again for every
    deliverable, and each call needs the full project and deliverable lists to
    resolve a target's name and date. Reading the store inside that loop would
    be a snapshot read per deliverable — the round-trip-per-row mistake
    `lib/data/*` exists to prevent.
  */
  const store = readStore();
  const allDependencies = store.dependencies;
  const allProjects = store.projects;
  const allDeliverables = store.deliverables;
  const requests = pendingRequestsFor(project.id);

  /*
    What the pickers may offer, for the project itself and for each deliverable.

    One helper for both, because the two lists differ ONLY by `dependentKind` —
    and the scope rules already take that as an argument. Two hand-written
    versions is how the panel and the write path drifted the first time.

    `projectName` is attached only when the deliverable lives somewhere other
    than the panel's own project: on its own project it is noise, and across a
    boundary it is the difference between two similarly-named rows.
  */
  const rootId = rootProjectIdOf(project.id, allProjects);
  const rootName = allProjects.find((p) => p.id === rootId)?.name;

  const dependencyOptionsFor = (
    dependentKind: DependencyEndKind,
    dependentId: string
  ) => ({
    projects: eligibleProjectTargets(
      project.id,
      allProjects,
      dependentKind
    ).map((p) => ({ id: p.id, name: p.name })),
    deliverables: eligibleDeliverableTargets({
      dependentKind,
      dependentId,
      homeProjectId: project.id,
      projects: allProjects,
      deliverables: allDeliverables,
    }).map((d) => ({
      id: d.id,
      title: d.title,
      ...(d.projectId === project.id
        ? {}
        : {
            projectName: allProjects.find((p) => p.id === d.projectId)?.name,
          }),
    })),
    ...(rootName && rootId !== project.id ? { rootName } : {}),
  });

  /*
    Sign every stored document in ONE batch before building the view model.

    Not inside the map below: `createSignedUrl` is a network call, and calling
    it per row is the round-trip-per-row mistake this whole layer exists to
    prevent. Links and demo mode cost nothing here — the batch is empty and
    the call is skipped.
  */
  const record = artifactsFor(project.id);
  const signed = await signDocumentUrls(
    record.map((a) => a.storagePath).filter((p): p is string => Boolean(p))
  );

  return {
    project,
    breadcrumb: projectBreadcrumb(project.id),
    division: divisionForProject(project.id),
    res: projectREs(project.id),
    /*
      PLs first, then everybody else alphabetically.

      `projectMembers` returns rows in whatever order the store hands back,
      which for Postgres is not merely arbitrary but NOT STABLE — two loads
      could list the same roster differently, so finding a name meant reading
      the card top to bottom every time. Same failure as the project tree, and
      the reason `lib/data/projects.test.ts` exists at all: ordering never
      throws and never looks broken, so only the person hunting for a name
      notices.

      The rank mirrors `projectREs` exactly, because the two lists sit on the
      same page and disagreeing about who comes first would read as a bug:

        0  the primary PL   — the go-to contact, and labelled as such
        1  other PLs        — multiple per project is part of the model
        2  everyone else

      Ties break on `fullName`, and a membership whose member record is missing
      sorts last on an empty string rather than crashing the comparator. That
      row renders as "Unknown member", so putting it at the bottom is right.

      Followers are NOT a separate tier, deliberately. The card shows the role
      badge and not the commitment, so a follower is visually identical to a
      contributor — inventing a rank the reader cannot see would make the order
      look arbitrary again. If following ever gets its own badge, revisit this
      together with the badge, not before.
    */
    members: projectMembers(project.id)
      .map((pm) => ({
        membership: pm,
        member: pm.member,
        daysWorked: daysWorkedOnProject(pm.memberId, project.id),
      }))
      .sort((a, b) => {
        const rank = (r: typeof a) =>
          r.membership.memberId === project.primaryReId
            ? 0
            : r.membership.role === "re"
              ? 1
              : 2;
        return (
          rank(a) - rank(b) ||
          (a.member?.fullName ?? "").localeCompare(b.member?.fullName ?? "")
        );
      }),
    advisors: projectAdvisors(project.id),
    advisorChoices: advisorOptions()
      .filter(
        (a) => !projectAdvisors(project.id).some((named) => named.id === a.id)
      )
      .map((a) => ({ id: a.id, fullName: a.fullName })),
    children: childProjects(project.id).map(buildNode),
    parent: project.parentId ? getProject(project.parentId) : undefined,
    timeline: projectTimeline(project),
    events: upcomingEventsFor(project.id, viewerId, viewerIsLeadership),
    recentWorkLog: recentWorkLogOn(project.id),
    deliverables: projectDeliverables(project.id).map((d) => ({
      deliverable: d,
      owner: getMember(d.ownerId),
      overdue: isOverdue(d),
      todos: deliverableTodos(d.id),
      /*
        Resolved per deliverable, in the same pass that already loops them.

        `resolveDependencies` filters the whole list each time, which is O(n*m)
        — fine at this size, and the alternative is a second grouped structure
        the page would have to join back up. If the club ever has thousands of
        links, group once here rather than pushing the lookup into the render.
      */
      dependencies: resolveDependencies({
        dependencies: allDependencies,
        ownKind: "deliverable",
        ownId: d.id,
        ownDate: d.dueDate,
        projects: allProjects,
        deliverables: allDeliverables,
      }),
      /** What this deliverable may wait on, for its picker. */
      dependencyOptions: dependencyOptionsFor("deliverable", d.id),
      ...(d.kind === "milestone"
        ? {
            milestoneStage: milestoneStage(
              d,
              projectDeliverables(project.id),
              today()
            ),
          }
        : {}),
    })),
    artifacts: record.map((a) => ({
      artifact: a,
      uploadedBy: getMember(a.uploadedById),
      // Precedence matches how the row was written: exactly one of the three
      // is ever set, so the order only decides what happens to legacy rows.
      href: a.externalUrl ?? a.fileUrl ?? signedFor(signed, a.storagePath),
    })),
    progress: projectProgress(project.id),
    dependencies: resolveDependencies({
      dependencies: allDependencies,
      ownKind: "project",
      ownId: project.id,
      ownDate: project.targetDate,
      projects: allProjects,
      deliverables: allDeliverables,
    }),
    /*
      Who is waiting on us. Both kinds, because a deliverable on another project
      can wait on this whole project.
    */
    blocking: allDependencies
      .filter(
        (dep) => dep.targetKind === "project" && dep.targetId === project.id
      )
      .map((dep) => {
        if (dep.dependentKind === "project") {
          const p = allProjects.find((x) => x.id === dep.dependentId);
          return p
            ? {
                name: p.name,
                href: `/projects/${p.slug}`,
                kind: "project" as const,
              }
            : undefined;
        }
        const d = allDeliverables.find((x) => x.id === dep.dependentId);
        if (!d) return undefined;
        const home = allProjects.find((x) => x.id === d.projectId);
        return {
          name: home ? `${d.title} (${home.name})` : d.title,
          href: home ? `/projects/${home.slug}` : undefined,
          kind: "deliverable" as const,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .sort((a, b) => a.name.localeCompare(b.name)),
    dependencyOptions: dependencyOptionsFor("project", project.id),
    attentionFlags: allFlags.filter((f) => f.projectId === project.id),
    updateFeed: projectUpdateFeed(project.id).map((f) => ({
      entry: f.entry,
      author: getMember(f.memberId),
      submittedAt: f.submittedAt,
      responder: f.entry.respondedBy
        ? getMember(f.entry.respondedBy)
        : undefined,
    })),
    notices: projectNotices(project.id).map((notice) => ({
      notice,
      actor: getMember(notice.createdById),
      // Resolved here, not in the page: a lookup per recipient inside a render
      // loop is one query per row once this is Postgres.
      notified: notice.notifiedMemberIds
        .map((id) => getMember(id))
        .filter((m): m is Member => Boolean(m)),
    })),
    deadlineHistory: deadlineChanges(project.id).map((change) => ({
      change,
      actor: change.changedById ? getMember(change.changedById) : undefined,
      deliverableTitle: change.deliverableId
        ? readStore().deliverables.find((d) => d.id === change.deliverableId)
            ?.title
        : undefined,
      /*
        Computed here, not in the page, for the usual reason: the component
        renders identically whenever it renders and never does date arithmetic
        of its own. Both dates are `YYYY-MM-DD`, parsed as UTC — a Pacific day
        is 23 or 25 hours twice a year, so day counts are done in UTC per
        `lib/dates.ts`.
      */
      daysMoved: change.fromDate
        ? daysBetweenDays(change.fromDate, change.toDate)
        : 0,
      undoBackTo:
        undoRefusal(change, readStore()) === null ? change.fromDate : undefined,
    })),
    baselineTargetDate: baselineTargetDate(project.id),
    incompleteDescendants: descendantsOf(project.id)
      .filter((p) => p.phase !== "complete")
      .map((p) => ({ id: p.id, name: p.name, slug: p.slug })),
    pendingRequests: requests.map((r) => ({
      request: r,
      requester: getMember(r.memberId),
      daysWaiting: daysWaitingOn(r.requestedAt),
    })),
    myPendingRequest: requests.find((r) => r.memberId === viewerId),
    assignableMembers: activeMembers().map((m) => ({
      id: m.id,
      fullName: m.fullName,
    })),
    teamOptions: readStore()
      .teams.filter((t) => t.isActive)
      .map((t) => ({ id: t.id, name: t.name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    today: today(),
    maxBackdateDays: MAX_BACKDATE_DAYS,
  };
}

/**
 * Options the "new project" form needs.
 *
 * Here rather than in the page because pages may not import `lib/mock-data`.
 */
export async function getProjectFormOptions(actor?: {
  actor: Actor;
  graph: OrgGraph;
}): Promise<{
  parents: { id: string; name: string }[];
  divisions: { id: string; name: string }[];
  people: { id: string; name: string }[];
}> {
  await preloadLiveStore();
  return {
    /*
      Two kinds of project can't be a parent for new work.

      **In an archived division.** `createProject` gives a sub-project its
      parent's `teamId`, so picking one would file brand-new work into a
      retired division — where it renders on neither /projects nor /find-work,
      since both group by ACTIVE division. The project would exist, be
      assigned, and be invisible: the disappearing-work failure this app was
      built to remove, arriving through the door archiving just opened.

      **Already complete.** A live child under a finished parent is exactly the
      state `updateProject` refuses to create from the other direction. Offering
      it here would let the form build in one click what the rule forbids, and
      the parent could then never be edited again without reopening it. If work
      really does resume, reopening the parent is the honest move — and it
      announces itself.
    */
    parents: readStore()
      .projects.filter(
        (p) =>
          p.phase !== "complete" && divisionForProject(p.id)?.isActive !== false
      )
      .map((p) => ({ id: p.id, name: p.name }))
      // Alphabetical, like every other list of projects. A dropdown ordered by
      // whatever the database felt like is one you have to read end to end.
      .sort((a, b) => a.name.localeCompare(b.name)),
    /*
      Only divisions this person may actually file work into.

      `can.createProject` is division-scoped for Leads, so offering every
      division would put options in the dropdown that fail on submit — a dead
      control with extra steps. Co-Leads get all of them; a Division Lead gets
      theirs; a sub-team lead gets the division above their team, since that's
      where `teamChain` says their authority reaches.

      Undefined actor means "don't filter" — the page always passes one, and
      the permission check on the action is the real gate either way.
    */
    divisions: divisions()
      .filter(
        (d) =>
          !actor ||
          isCoLead(actor.actor) ||
          leadsTeamAtOrAbove(actor.actor, actor.graph, d.id)
      )
      .map((d) => ({ id: d.id, name: d.name })),
    people: activeMembers().map((m) => ({ id: m.id, name: m.fullName })),
  };
}

/** How many divisions sit in the archive. Drives the link on /projects. */
export async function countArchivedDivisions(): Promise<number> {
  await preloadLiveStore();
  return archivedDivisions().length;
}

export interface ArchivedDivision {
  division: Team;
  lead?: Member;
  archivedBy?: Member;
  /** Sub-teams that went with it, so the shape of what was retired is legible. */
  subTeams: Team[];
  /**
   * What it built. Every project that still points at this division or one of
   * its sub-teams — which is the entire reason archiving exists rather than
   * deleting.
   */
  projects: {
    project: Project;
    res: Member[];
    /** Signed-off deliverables. The honest measure of what got finished. */
    delivered: number;
  }[];
  /** Everyone whose primary team was here. Alumni included, deliberately. */
  memberCount: number;
}

/**
 * The archive: divisions that were retired, and what they did.
 *
 * Readable by every member, not just Co-Leads. This is the club's record of
 * what it has built, and the transparency rule applies to activity — the thing
 * gated on leadership is restoring one, which happens in the action.
 */
export async function getArchivedDivisions(): Promise<ArchivedDivision[]> {
  await preloadLiveStore();
  const store = readStore();

  return archivedDivisions().map((division) => {
    // The sub-tree, so a project owned by a sub-team still shows up here
    // rather than looking like it belonged to nothing.
    const teamIds = new Set<string>([division.id]);
    const subTeams: Team[] = [];
    const frontier = [division.id];
    for (let i = 0; i < frontier.length; i++) {
      for (const child of childTeams(frontier[i])) {
        if (teamIds.has(child.id)) continue;
        teamIds.add(child.id);
        subTeams.push(child);
        frontier.push(child.id);
      }
    }

    return {
      division,
      lead: division.leadId ? getMember(division.leadId) : undefined,
      archivedBy: division.archivedBy
        ? getMember(division.archivedBy)
        : undefined,
      subTeams,
      projects: store.projects
        .filter((p) => p.teamId && teamIds.has(p.teamId))
        .map((project) => ({
          project,
          res: projectREs(project.id),
          delivered: projectDeliverables(project.id).filter(
            (d) => d.status === "done"
          ).length,
        }))
        .sort((a, b) => a.project.name.localeCompare(b.project.name)),
      memberCount: store.members.filter(
        (m) => m.primaryTeamId && teamIds.has(m.primaryTeamId)
      ).length,
    };
  });
}

/*
  `getAllProjectSlugs` used to live here, for `generateStaticParams` — removed
  for the same reason as `getAllMemberIds`. See the note in `lib/data/members.ts`
  and docs/HANDOFF.md §4.
*/

/**
 * One project's own timeline: its span, its deliverables, its sub-projects.
 *
 * Deliverables are here and nowhere else. On the division chart they'd bury
 * five projects under a hundred diamonds; on the project you're reading, they
 * ARE the work, and seeing that three of them land the same week is the point.
 *
 * Sub-projects come with their own deliverables, capped at the same two levels
 * as everywhere else — `buildGantt` drops anything deeper and reports how much.
 */
function projectTimeline(project: Project): GanttChart | null {
  const now = today();
  const store = readStore();
  const rows: Parameters<typeof buildGantt>[0] = [];
  const seen = new Set<string>();

  /*
    Declared dependencies, turned into dates for the chart.

    Nothing is computed: each mark is a date the TARGET row already carries.
    `conflict` comes from `resolveDependencies`, which is the one place the
    comparison lives, so the panel on the page and the mark on the bar can
    never disagree about whether something is late.
  */
  const waitingOnFor = (
    kind: "project" | "deliverable",
    id: string,
    ownDate?: string
  ) =>
    resolveDependencies({
      dependencies: store.dependencies,
      ownKind: kind,
      ownId: id,
      ownDate,
      projects: store.projects,
      deliverables: store.deliverables,
    })
      // A mark needs a date to sit on, and a finished target is not a wait.
      .filter((r) => r.targetDate && !r.targetDone)
      .map((r) => {
        /*
          The mark carries the TARGET's colour, not its own status.

          "Waiting on" is a pointer, so the useful thing to read off it is how
          the pointed-at work is going: a red tick means the thing you are
          waiting for is blocked or overdue, which is the one case a PL has to
          act on and could not previously see without opening the other
          project.

          Colour used to mean "date conflict", and that signal has NOT been
          dropped — it is in the hover panel in words, which is where it
          belongs. A conflict is a claim about two dates and needs a sentence;
          health is a single value and needs a colour.

          Both branches call the SAME helper the target's own row calls, so a
          mark and the row it points at cannot disagree. That is the entire
          requirement.
        */
        const target =
          r.targetKind === "project"
            ? store.projects.find((x) => x.id === r.dependency.targetId)
            : store.deliverables.find((x) => x.id === r.dependency.targetId);

        let tone: GanttTone = "neutral";
        if (target) {
          tone =
            r.targetKind === "project"
              ? toneOfProject(target as Project)
              : deliverableTone(target as Deliverable);
        }

        return {
          name: r.targetName,
          date: r.targetDate!,
          conflict: Boolean(r.conflict),
          tone,
        };
      });

  /*
    The tone a DELIVERABLE row takes.

    Lifted out of the row literal on 2026-09-09 so a waiting-on mark can ask
    the same question. The whole point of colouring a mark is that it matches
    the row it points at, and two copies of this expression would drift.

    Past its date is RED, not amber. A deliverable has one date and one owner —
    there is no "slightly late". It is either done, or the date has gone and
    somebody needs to either do it or move it. Blocked and overdue share the
    colour deliberately: both mean "this needs a person today", and splitting
    them into two shades of urgent makes neither register.
  */
  const deliverableTone = (d: Deliverable): GanttTone => {
    /*
      A milestone has no owner, so it has no "blocked" and no owner-set
      progress. Its colour comes from the same derived chain the row badge
      uses, or the two would disagree about the same checkpoint.
    */
    if (d.kind === "milestone") {
      const stage = milestoneStage(d, projectDeliverables(d.projectId), now);
      if (stage === "reached") return "done";
      if (stage === "overdue") return "risk";
      /*
        The current checkpoint is ON TRACK, not "at risk".

        This was `warn`, and `warn` is the chart's amber — whose legend entry
        reads "At risk". So being the next milestone up, which is the ordinary
        healthy state, was drawn in the colour that means somebody should
        worry. It was also the only amber on the chart: a regular deliverable
        in progress is `neutral`, so milestones alone claimed a health nobody
        had reported.

        `ok` says "on track", which is exactly what an unreached checkpoint
        whose date has not passed is. `overdue` above is the branch that turns
        it red, and that is the only judgement this derivation makes.
      */
      if (stage === "active" || stage === "awaiting") return "ok";
      return "neutral";
    }
    return d.status === "done"
      ? "done"
      : d.status === "blocked" || isOverdue(d)
        ? "risk"
        : "neutral";
  };

  /** The tone a PROJECT row takes. Same call the row itself makes. */
  const toneOfProject = (project: Project): GanttTone =>
    projectTone(
      project.phase,
      project.health,
      !!project.targetDate && project.targetDate < now
    );

  const addProject = (p: Project, depth: number) => {
    // `parent_id` is a plain column; a loop would hang the request rather than
    // fail it. Same guard as `projectChain`.
    if (seen.has(p.id)) return;
    seen.add(p.id);

    const progress = projectProgress(p.id);
    rows.push({
      id: p.id,
      name: p.name,
      // The project you're already on doesn't need a link to itself.
      href: p.id === project.id ? undefined : `/projects/${p.slug}`,
      start: p.startDate,
      end: p.targetDate,
      /*
        The original date, so the chart shows the schedule MOVING.

        Only on the project chart, which is the one that runs with
        `clipToToday` off precisely because "its own history is half the
        answer". `buildGantt` drops a baseline that falls outside a narrowed
        window rather than clamping it, so passing it here is safe even when a
        caller does clip.
      */
      baselineEnd: baselineTargetDate(p.id),
      depth,
      tone: toneOfProject(p),
      progress: progress.total > 0 ? progress.fraction : undefined,
      kind: "project",
      waitingOn: waitingOnFor("project", p.id, p.targetDate),
    });

    // Its deliverables sit one level in from it — they belong to it, and the
    // indent is the only thing saying so once there are sub-projects too.
    for (const d of projectDeliverables(p.id)) {
      if (!d.dueDate) continue; // A date-less deliverable has nowhere to sit.
      rows.push({
        id: d.id,
        name: d.title,
        end: d.dueDate,
        /*
          Its ORIGINAL due date, when it has been pushed back.

          Drawn as a hollow diamond beside the solid one, so a slipped piece of
          work shows the slip rather than silently redrawing itself. Same
          mechanism as the project bar's baseline — see `baselineEnd` in
          `lib/gantt.ts`.
        */
        baselineEnd: baselineDueDate(d.id),
        depth: depth + 1,
        /*
          Past its date is RED, not amber.

          A deliverable has one date and one owner — there is no "slightly
          late". It's either done, or the date has gone and somebody needs to
          either do it or move it. Amber said "keep an eye on this" about a
          thing that has already failed, and next to a red blocked diamond it
          read as the lesser problem when it's the same problem.

          Blocked and overdue share the colour deliberately: both mean "this
          needs a person today", and splitting them into two shades of urgent
          makes neither register.
        */
        tone: deliverableTone(d),
        kind: d.kind === "milestone" ? "milestone" : "deliverable",
        waitingOn: waitingOnFor("deliverable", d.id, d.dueDate),
      });
    }

    /*
      Sessions and reviews scheduled for this project, alongside its
      deliverables — but only the IMMINENT ones.

      This is the calendar link made visible where the work is. A build session
      on Thursday is a date about this project in exactly the way a deliverable
      due date is, and the chart's whole job is showing that things land near
      each other — a design review the day before a deliverable is due is worth
      seeing, and no list sorted by type would show it.

      ---------------------------------------------------------------------------
      Why the window is a week and not "everything upcoming"
      ---------------------------------------------------------------------------

      A project with a weekly build session generates fifty-two dots a year. The
      chart's rows are deliverables — the things with owners and consequences —
      and a recurring session buries them under markers that carry no
      information: nobody reads a Gantt to find out that Tuesdays exist.

      A week is the horizon where a session is still a fact you might act on
      ("the review is Thursday and the spar analysis isn't finished"). Past that
      it is routine, and routine belongs on the calendar, which is the page built
      for browsing it.

      Past sessions stay excluded, as before, and for a second reason now: they
      would drag the window months backwards and squash everything ahead into the
      right-hand edge. The project's history is told by its deliverables and its
      deadline moves, not by which Tuesdays it met on.
    */
    const sessionHorizon = addDays(now, GANTT_SESSION_DAYS);

    for (const event of store.events) {
      if (event.projectId !== p.id) continue;
      const day = event.startsAt.slice(0, 10);
      if (day < now || day > sessionHorizon) continue;
      rows.push({
        id: event.id,
        name: event.title,
        end: event.startsAt.slice(0, 10),
        depth: depth + 1,
        // Deliberately neutral. Tone carries HEALTH everywhere else on this
        // chart, and a session is neither on track nor at risk — colouring it
        // would make the other rows' colours mean less.
        tone: "neutral",
        kind: "event",
      });
    }

    for (const child of childProjects(p.id)) addProject(child, depth + 1);
  };

  addProject(project, 0);

  // Only this project, undated, and nothing under it — an axis with one
  // nameless bar on it tells you less than the empty space would.
  if (!rows.some((r) => r.start || r.end)) return null;
  return buildGantt(rows, now);
}

/**
 * This project's upcoming sessions, soonest first.
 *
 * Closed events still appear. The time IS taken and the calendar shows it to
 * everyone for that reason — hiding an invite-only design review from the
 * project it's about would make the project page quietly less true than the
 * calendar. What a non-attendee can't do is join it.
 */
function upcomingEventsFor(
  projectId: string,
  viewerId: string,
  isLeadership: boolean
): ProjectEventRow[] {
  const store = readStore();
  const now = today();

  return store.events
    .filter((e) => e.projectId === projectId && e.startsAt.slice(0, 10) >= now)
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
    .map((event) => ({
      event,
      attendees: event.attendeeIds
        .map((id) => getMember(id))
        .filter((m): m is Member => Boolean(m)),
      organiser: event.createdBy ? getMember(event.createdBy) : undefined,
      isAttending: event.attendeeIds.includes(viewerId),
      canManage: isLeadership || event.createdBy === viewerId,
    }));
}

/**
 * The last three weeks of logged work on one project.
 *
 * Three weeks rather than everything: a PL wants "what's been happening",
 * and a project a year old would render a wall nobody reads. The total per
 * person is on the member rows above for the longer view.
 */
function recentWorkLogOn(
  projectId: string
): { log: WorkLog; member?: Member }[] {
  const cutoff = new Date(`${today()}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - 21);
  const from = cutoff.toISOString().slice(0, 10);

  return readStore()
    .workLogs.filter((w) => w.projectId === projectId && w.workDate >= from)
    .sort(
      (a, b) => b.workDate.localeCompare(a.workDate) || b.id.localeCompare(a.id)
    )
    .map((log) => ({ log, member: getMember(log.memberId) }));
}

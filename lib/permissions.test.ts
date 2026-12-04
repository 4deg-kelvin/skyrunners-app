/**
 * Tests for the permission module.
 *
 * Run with:  npm test
 *
 * The project-tree inheritance cases are written first on purpose — that's the
 * logic most likely to have a bug, and a bug there means someone can edit work
 * they shouldn't, or can't edit work they should.
 */

import assert from "node:assert/strict";
import { test, describe } from "node:test";

import {
  can,
  isAdvisor,
  isCoLead,
  isLeadership,
  isREofOrAbove,
  projectChain,
  type Actor,
  type OrgGraph,
} from "./permissions.ts";
import type { Member, Project, Team } from "./types.ts";

// ---------------------------------------------------------------------------
// A small fixture world
//
//   Projects:  root ── mid ── leaf
//              other (separate tree)
//
//   People:    coLead
//              lead1  -> reports to coLead
//              lead2  -> reports to lead1
//              worker -> reports to lead2
//              outsider -> reports to coLead
// ---------------------------------------------------------------------------

function project(
  id: string,
  parentId: string | null,
  reIds: string[],
  teamId?: string
): Project {
  return {
    id,
    name: id,
    slug: id,
    parentId,
    teamId,
    primaryReId: reIds[0] ?? "",
    reIds,
    phase: "concept",
    health: "on_track",
    datesOverridden: false,
    isOpenToJoin: true,
  };
}

function team(id: string, parentId: string | null, leadId?: string): Team {
  return { id, name: id, slug: id, parentId, leadId, isActive: true };
}

function member(
  id: string,
  leadId: string | null,
  globalRole: Member["globalRole"] = "member"
): Member {
  return {
    id,
    fullName: id,
    email: `${id}@stanford.edu`,
    globalRole,
    status: "active",
    leadId,
    joinedAt: "2026-01-01",
  };
}

const projects: Project[] = [
  project("root", null, ["reRoot"], "divA"),
  project("mid", "root", ["reMid"]),
  project("leaf", "mid", ["reLeaf"]),
  project("other", null, ["reOther"], "divB"),

  /*
    A deliberately DEEP branch, five levels, with a PL only at the top.

    The main tree is three deep, which is enough to prove inheritance happens
    and not enough to prove it doesn't stop. "Is a PL four projects down still
    covered?" is a real question about a real club structure, so it gets a real
    fixture rather than an argument from reading `projectChain`.
  */
  project("d1", null, ["reD1"], "subA"),
  project("d2", "d1", []),
  project("d3", "d2", []),
  project("d4", "d3", []),
  project("d5", "d4", ["reD5"]),
];

/*
  Org tree, separate from the project tree:

    divA (divLead)          owns `root` and everything under it
      └ subA (subLead)      owns `d1` and everything under it
    divB (otherDivLead)     owns `other`
*/
const teams: Team[] = [
  team("divA", null, "divLead"),
  team("subA", "divA", "subLead"),
  team("divB", null, "otherDivLead"),
];

const members: Member[] = [
  member("coLead", null, "co_lead"),
  member("lead1", "coLead", "lead"),
  member("lead2", "lead1", "lead"),
  member("worker", "lead2"),
  member("outsider", "coLead"),
  member("reRoot", "coLead", "lead"),
  member("reMid", "coLead", "lead"),
  member("reLeaf", "coLead"),
  member("reOther", "coLead"),
  member("reD1", "coLead"),
  member("reD5", "coLead"),
  member("divLead", "coLead", "lead"),
  member("subLead", "divLead", "lead"),
  member("otherDivLead", "coLead", "lead"),
];

const graph: OrgGraph = {
  getMember: (id) => members.find((m) => m.id === id),
  getProject: (id) => projects.find((p) => p.id === id),
  directREs: (id) => projects.find((p) => p.id === id)?.reIds ?? [],
  getTeam: (id) => teams.find((t) => t.id === id),
};

const actor = (id: string): Actor => {
  const m = members.find((x) => x.id === id);
  return { id, globalRole: m?.globalRole ?? "member" };
};

// ---------------------------------------------------------------------------

/*
  Deleting a project — reported 2026-12-03: a PL could not delete a sub-project
  they had just created.

  The rule is "authority that outlives the cascade", because a live delete
  removes the project's member list before the project row and the database
  checks each step as it goes. These pin who that is, including the one PL it
  deliberately leaves out.
*/
describe("who may delete a project", () => {
  test("a PL of the parent can delete the child — the reported case", () => {
    assert.equal(can.deleteProject(actor("reMid"), graph, "leaf"), true);
  });

  test("…at any depth", () => {
    assert.equal(can.deleteProject(actor("reRoot"), graph, "leaf"), true);
    assert.equal(can.deleteProject(actor("reD1"), graph, "d5"), true);
  });

  test("the project's primary PL can delete it", () => {
    assert.equal(can.deleteProject(actor("reLeaf"), graph, "leaf"), true);
    // Top-level too: the primary-PL column is on the row itself.
    assert.equal(can.deleteProject(actor("reRoot"), graph, "root"), true);
  });

  test("a Division Lead and a sub-team lead can, over their own work", () => {
    assert.equal(can.deleteProject(actor("divLead"), graph, "leaf"), true);
    assert.equal(can.deleteProject(actor("subLead"), graph, "d5"), true);
    assert.equal(
      can.deleteProject(actor("otherDivLead"), graph, "leaf"),
      false
    );
  });

  test("a Co-Lead can delete anything", () => {
    assert.equal(can.deleteProject(actor("coLead"), graph, "leaf"), true);
    assert.equal(can.deleteProject(actor("coLead"), graph, "other"), true);
  });

  test("nobody sideways or below can", () => {
    assert.equal(can.deleteProject(actor("reOther"), graph, "leaf"), false);
    assert.equal(can.deleteProject(actor("reLeaf"), graph, "mid"), false);
    assert.equal(can.deleteProject(actor("worker"), graph, "leaf"), false);
  });

  /*
    The two-PL cases need their own little tree: `top` is led by `topPl`, and
    its child has a primary PL plus two more seats — one held by `topPl`, one by
    `coPl`, whose only authority anywhere is that seat.
  */
  const twoPl: Project[] = [
    project("top", null, ["topPl"], "divA"),
    project("child", "top", ["childPrimary", "topPl", "coPl"]),
  ];
  const twoPlGraph: OrgGraph = {
    getMember: () => undefined,
    getProject: (id) => twoPl.find((p) => p.id === id),
    directREs: (id) => twoPl.find((p) => p.id === id)?.reIds ?? [],
    getTeam: (id) => teams.find((t) => t.id === id),
  };

  test("a parent's PL who ALSO holds a seat on the child still can", () => {
    /*
      The trap `isREaboveProject` would spring: it disqualifies the project's own
      PL, which is right for approving and wrong here. This person's authority
      comes from `top`, which the delete never touches.
    */
    assert.equal(can.deleteProject(actor("topPl"), twoPlGraph, "child"), true);
    assert.equal(
      can.deleteProject(actor("childPrimary"), twoPlGraph, "child"),
      true
    );
  });

  test("a second PL whose ONLY authority is their seat here cannot", () => {
    /*
      The delete removes that seat before the project row, so the database
      would refuse the last step and leave the project with its roster wiped.
      No button beats a button that fails half way.
    */
    assert.equal(can.deleteProject(actor("coPl"), twoPlGraph, "child"), false);
  });
});

// ---------------------------------------------------------------------------

describe("project tree traversal", () => {
  test("chain from leaf includes all ancestors, leaf first", () => {
    assert.deepEqual(projectChain(graph, "leaf"), ["leaf", "mid", "root"]);
  });

  test("chain from a root is just itself", () => {
    assert.deepEqual(projectChain(graph, "root"), ["root"]);
  });

  test("a cycle terminates instead of hanging", () => {
    const cyclic: OrgGraph = {
      ...graph,
      getProject: (id) =>
        id === "a"
          ? project("a", "b", [])
          : id === "b"
            ? project("b", "a", [])
            : undefined,
    };
    assert.deepEqual(projectChain(cyclic, "a"), ["a", "b"]);
  });
});

describe("PL authority inherits DOWN the project tree", () => {
  test("PL of root can act on a deeply nested descendant", () => {
    assert.equal(isREofOrAbove(actor("reRoot"), graph, "leaf"), true);
  });

  test("PL of mid can act on leaf", () => {
    assert.equal(isREofOrAbove(actor("reMid"), graph, "leaf"), true);
  });

  test("PL of leaf CANNOT act upward on its parent", () => {
    assert.equal(isREofOrAbove(actor("reLeaf"), graph, "mid"), false);
    assert.equal(isREofOrAbove(actor("reLeaf"), graph, "root"), false);
  });

  test("PL of a sibling tree has no authority here", () => {
    assert.equal(isREofOrAbove(actor("reOther"), graph, "leaf"), false);
  });

  test("a plain member has no PL authority", () => {
    assert.equal(isREofOrAbove(actor("worker"), graph, "leaf"), false);
  });

  // -------------------------------------------------------------------------
  // Depth. There is no limit, and these say so at a depth nobody would reach
  // by accident — d1 → d2 → d3 → d4 → d5, with the PL only at the top.
  // -------------------------------------------------------------------------

  test("a PL four levels up still owns the bottom of the tree", () => {
    assert.deepEqual(projectChain(graph, "d5"), ["d5", "d4", "d3", "d2", "d1"]);
    assert.equal(isREofOrAbove(actor("reD1"), graph, "d5"), true);
  });

  test("every level in between is covered too", () => {
    for (const id of ["d2", "d3", "d4", "d5"]) {
      assert.equal(isREofOrAbove(actor("reD1"), graph, id), true, id);
    }
  });

  test("and it still doesn't leak upward from the bottom", () => {
    // Four levels of inheritance downward must not become one upward.
    for (const id of ["d1", "d2", "d3", "d4"]) {
      assert.equal(isREofOrAbove(actor("reD5"), graph, id), false, id);
    }
    assert.equal(isREofOrAbove(actor("reD5"), graph, "d5"), true);
  });

  test("a PL deep in one tree has nothing in another", () => {
    assert.equal(isREofOrAbove(actor("reD5"), graph, "leaf"), false);
    assert.equal(isREofOrAbove(actor("reD1"), graph, "other"), false);
  });
});

describe("a Division Lead is a top PL over their division", () => {
  test("they have PL authority on a project their division owns", () => {
    // divLead is not a PL of anything. Before this rule they owned the
    // division on the org chart and could do nothing inside it.
    assert.equal(isREofOrAbove(actor("divLead"), graph, "root"), true);
  });

  test("it reaches sub-projects that carry no team of their own", () => {
    // `mid` and `leaf` have no teamId — sub-projects inherit their parent's
    // team in practice, and the walk goes up the PROJECT tree to find it.
    assert.equal(isREofOrAbove(actor("divLead"), graph, "mid"), true);
    assert.equal(isREofOrAbove(actor("divLead"), graph, "leaf"), true);
  });

  test("and all the way down a five-deep tree under a sub-team", () => {
    assert.equal(isREofOrAbove(actor("divLead"), graph, "d5"), true);
  });

  test("a sub-team lead covers their own team's work", () => {
    assert.equal(isREofOrAbove(actor("subLead"), graph, "d1"), true);
    assert.equal(isREofOrAbove(actor("subLead"), graph, "d5"), true);
  });

  test("but a sub-team lead does NOT reach the rest of the division", () => {
    // subA sits under divA; authority flows down, never sideways or up.
    assert.equal(isREofOrAbove(actor("subLead"), graph, "root"), false);
    assert.equal(isREofOrAbove(actor("subLead"), graph, "leaf"), false);
  });

  test("leading one division grants nothing in another", () => {
    assert.equal(isREofOrAbove(actor("otherDivLead"), graph, "root"), false);
    assert.equal(isREofOrAbove(actor("divLead"), graph, "other"), false);
  });

  test("the real powers follow, not just the predicate", () => {
    // The point of putting this in `isREofOrAbove` rather than in each rule:
    // every project permission inherits it at once.
    assert.equal(can.manageDeliverables(actor("divLead"), graph, "leaf"), true);
    assert.equal(can.assignRE(actor("divLead"), graph, "leaf"), true);
    assert.equal(can.reviewJoinRequest(actor("divLead"), graph, "leaf"), true);
    assert.equal(can.manageProject(actor("divLead"), graph, "leaf"), true);

    // …and the same list stays shut for a lead from elsewhere.
    assert.equal(
      can.manageDeliverables(actor("otherDivLead"), graph, "leaf"),
      false
    );
    assert.equal(can.assignRE(actor("otherDivLead"), graph, "leaf"), false);
  });

  test("a division lead's authority is over work, not people", () => {
    /*
      "Top PL" means top PL, not Co-Lead, and this is the test that keeps the
      Division-Lead route above from quietly becoming one.

      It has now lost its subject twice. It asserted `viewMemberEffort` and
      `reviewUpdate`, both deleted on 2026-08-24; then
      `can.readArchivedCheckIns(divLead) === false`, until the private note went
      and that rule became `() => true`. There is no longer any per-person read
      to deny, which is the point rather than a gap -- so what it pins is the
      shape that mattered: division authority reaches the division's PROJECTS
      and stops.
    */
    assert.equal(can.manageProject(actor("divLead"), graph, "root"), true);
    // Co-Lead-only, both of them: these are the two rules that act on a
    // PERSON rather than on work. `inviteMember` is deliberately NOT here —
    // it is `isLeadership`, so a Division Lead can invite, which is about
    // growing the club rather than authority over anybody in it.
    assert.equal(can.setMemberStatus(actor("divLead"), graph, "worker"), false);
    assert.equal(can.setGlobalRole(actor("divLead"), "worker"), false);
  });

  test("a team with no lead grants nobody anything", () => {
    const leaderless: OrgGraph = {
      ...graph,
      getTeam: (id) => (id === "divA" ? team("divA", null) : undefined),
    };
    assert.equal(isREofOrAbove(actor("divLead"), leaderless, "root"), false);
  });

  test("a cycle in the org tree terminates instead of hanging", () => {
    // `teams.parent_id` has no constraint against this, same as projects.
    const cyclic: OrgGraph = {
      ...graph,
      getTeam: (id) =>
        id === "divA"
          ? team("divA", "subA")
          : id === "subA"
            ? team("subA", "divA")
            : undefined,
    };
    assert.equal(isREofOrAbove(actor("divLead"), cyclic, "root"), false);
  });
});

/*
  "Lead authority inherits UP the reporting chain" was a five-test block here.
  It asserted that `leadChain(graph, "worker")` walked to the top and that every
  Lead on the way oversaw the member. Both functions went with the chain on
  2026-08-24.

  Deleted rather than rewritten. Those assertions WERE the rule -- there is no
  weaker version of "your Lead's Lead oversees you" that is still true -- and
  pointing them at something else would invent a claim the club did not make.

  What the block protected is the separation of authority over PEOPLE from
  authority over WORK, and that survives: the two suites above assert PL
  authority down the project tree and the Division-Lead route into it, and they
  pass with no reporting chain in the fixture at all.

  The invariant to preserve is narrower and stated as a test in the contribution
  suite below: `can` has no rule left that walks the graph from a memberId.
*/

describe("co-lead is unconditional", () => {
  test("isCoLead", () => {
    assert.equal(isCoLead(actor("coLead")), true);
    assert.equal(isCoLead(actor("lead1")), false);
  });

  test("co-lead can manage divisions, nobody else can", () => {
    // `manageTeams`, not the old `manageDivisions` — that was a second name for
    // this same rule, called by nothing but this test. A divison IS a team with
    // no parent, and the real UI has always gated on this one.
    assert.equal(can.manageTeams(actor("coLead")), true);
    assert.equal(can.manageTeams(actor("lead1")), false);
    assert.equal(can.manageTeams(actor("worker")), false);
  });
});

/*
  "effort visibility is restricted to the reporting chain" was here -- four
  tests on `can.viewMemberEffort`. The rule was deleted on 2026-08-24 along with
  the thing it guarded: reliability, and the contribution record it sat inside.

  This is the deletion most worth being suspicious of, so here is what it did
  NOT do. It never guarded what somebody logged on a project; that went public
  on 2026-08-16 and is asserted directly below. It guarded a PERSON-level
  judgment -- how reliably they filed check-ins, how many roles they hold, a
  completion rate. All three are gone. Two counts of finished work are what is
  left, and a count of finished work needs no rule.

  The only thing on a member's profile that is still not public is the archived
  check-ins, which have their own suite below.
*/

describe("work on a project is public", () => {
  /*
    This block asserted the opposite until 2026-08-16: a PL of the project or
    above, the person themselves, and the Lead chain — nobody else.

    That rule was about HOURS. "3.5 hrs" invites comparison between volunteers
    with different course loads, which the club refuses to do, so hiding it from
    everyone but the two people who needed it was right. The hours went on
    2026-08-14 and what is left is a sentence about a project, which is the
    project's business. Anish's call: a log line and a check-in entry are the same
    kind of thing, and both are public.

    What is still private is asserted directly below — the PERSON-level view.
  */
  test("anybody signed in can see what was logged on a project", () => {
    assert.equal(can.viewMemberWorkOnProject(), true);
  });

  test("and now the archive is public too", () => {
    /*
      This asserted the opposite three times, and each version was right when it
      was written.

      First it kept "how this member is doing overall" private when the
      per-project half went public. Then reliability and the contribution
      record went on 2026-08-24, leaving only the general note somebody wrote
      about their term. Then the note itself went, so there is nothing behind
      the gate.
    */
    assert.equal(can.readArchivedCheckIns(), true);
  });
});

describe("nothing about a member is private", () => {
  /*
    This block has been rewritten twice and the shape of the rewrite is the
    interesting part.

    It began as "update review is the Lead's job, and only theirs", asserting
    `can.reviewUpdate` for the Lead chain. Nobody reviews anything now. It
    became "the archived check-ins are the last non-public thing", asserting
    that a `generalNote` written under a stated promise stayed with the member
    and the Co-Leads.

    Then the note went, and the sentence has no qualifier left. **That is the
    thing to defend.** The table in CLAUDE.md once had three rows and a long
    argument about which half of a check-in was whose; it now has one row
    reading "everyone". Every assertion here fails if somebody adds an
    exception, which is the whole reason they are worth keeping now that they
    all read `true`.
  */
  test("every role can read anyone's archived check-ins", () => {
    /*
      One assertion, not a loop over roles, and that is the change worth
      noticing: the rule takes no arguments now, so "for every role" is not
      something a test can express any more. The arity IS the guarantee. The
      third test below is what checks it stayed that way.
    */
    assert.equal(can.readArchivedCheckIns(), true);
  });

  test("and the two rules that were always public still are", () => {
    assert.equal(can.viewProjectUpdates(), true);
    assert.equal(can.viewMemberWorkOnProject(), true);
  });

  /*
    The rule takes no arguments any more. Calling it with the old signature
    still compiles -- extra arguments to a zero-arity function are legal in JS
    -- so this pins that it does not accidentally depend on them, which is how
    a `() => true` quietly becomes a gate again.
  */
  test("it does not read its arguments", () => {
    const rule = can.readArchivedCheckIns as (...a: unknown[]) => boolean;
    assert.equal(rule(), true);
    assert.equal(rule(actor("outsider"), "worker"), true);
    assert.equal(rule(undefined, undefined), true);
  });
});

describe("per-project update content is public", () => {
  test("anyone can read what's happening on a project", () => {
    // It belongs to the project, not the person: it's how someone finds work
    // and how a passing member spots a blocker they can clear.
    assert.equal(can.viewProjectUpdates(), true);
  });
});

describe("training verification", () => {
  test("member requests their own, cannot verify it", () => {
    assert.equal(can.requestTraining(actor("worker"), "worker"), true);
    assert.equal(can.verifyTraining(actor("worker"), graph, "worker"), false);
  });

  test("any Lead verifies, and this is the INTERIM rule", () => {
    /*
      It was the member's Lead chain until 2026-08-24. The club's replacement is
      that each catalogue item is either assigned to a NAMED Lead who signs it
      off, or marked self-verify -- and both need columns that do not exist yet
      (`catalogue_items.verifier_id`, `catalogue_items.self_verify`).

      "unrelated lead does not" was a test here and this asserts the opposite,
      so be explicit: this is a WIDENING, and it is temporary. The alternative,
      Co-Lead only, puts shop access for 35 people behind two individuals, which
      is the bottleneck this app exists to remove. When `verifier_id` lands,
      narrow this to that person plus Co-Leads and rewrite this test to name
      them.
    */
    assert.equal(can.verifyTraining(actor("lead2"), graph, "worker"), true);
    assert.equal(can.verifyTraining(actor("coLead"), graph, "worker"), true);
    // A Lead of a DIFFERENT division, with no connection to `worker` at all.
    // This is the case the old rule refused and this one allows.
    assert.equal(
      can.verifyTraining(actor("otherDivLead"), graph, "worker"),
      true
    );
  });

  test("a plain member cannot verify anybody, including themselves", () => {
    // The half of the old rule that must not widen. Two people sign off a
    // safety clearance and one of them is never the person being cleared.
    assert.equal(can.verifyTraining(actor("worker"), graph, "worker"), false);
    assert.equal(can.verifyTraining(actor("worker"), graph, "outsider"), false);
    // `outsider` is a plain member too, despite the name.
    assert.equal(can.verifyTraining(actor("outsider"), graph, "worker"), false);
  });
});

describe("membership is PL-controlled, with no cap", () => {
  test("anyone can follow anything — visibility is never gated", () => {
    assert.equal(can.followProject(), true);
  });

  /*
    `requestToJoin` takes only the ACTOR, which is why the open/closed project
    fixtures that used to sit here are gone. "Not looking for anyone new" is a
    signal to read before asking, not a lock on the ask — a project that has
    stopped recruiting still has to be askable, or the flag quietly recreates
    the dead end `join_requests` exists to remove.

    The actor matters for exactly one role: see the advisor block at the bottom.
  */
  test("a member can ask to join, but cannot add themselves", () => {
    assert.equal(can.requestToJoin(actor("worker")), true);
    assert.equal(can.addProjectMember(actor("worker"), graph, "leaf"), false);
  });

  test("the project's PL can add members", () => {
    assert.equal(can.addProjectMember(actor("reLeaf"), graph, "leaf"), true);
  });

  test("an ancestor PL can too, since authority inherits down", () => {
    assert.equal(can.addProjectMember(actor("reRoot"), graph, "leaf"), true);
  });

  test("an unrelated PL cannot", () => {
    assert.equal(can.addProjectMember(actor("reOther"), graph, "leaf"), false);
  });

  test("there is no commitment cap — PLs staff as they see fit", () => {
    assert.ok(!("isAtCommitmentCap" in can));
    assert.ok(!("commitToProject" in can));
  });

  test("'not recruiting' is a signal, not a lock", () => {
    /*
      This used to assert the opposite — a closed project refused requests.
      That turned "we're not looking right now" into "you may not even ask",
      and hid the one button that gets somebody onto a project. A member who
      can't ask has no route in except knowing somebody, which is the problem
      the app exists to remove. The PL still decides.
    */
    assert.equal(can.requestToJoin(actor("worker")), true);
    assert.equal(can.followProject(), true);
  });
});

describe("join requests keep the PL gate from becoming a dead end", () => {
  test("the PL reviews requests for their project", () => {
    assert.equal(can.reviewJoinRequest(actor("reLeaf"), graph, "leaf"), true);
  });

  test("an ancestor PL can also review", () => {
    assert.equal(can.reviewJoinRequest(actor("reRoot"), graph, "leaf"), true);
  });

  test("a co-lead can unblock a request a PL has ignored", () => {
    assert.equal(can.reviewJoinRequest(actor("coLead"), graph, "leaf"), true);
  });

  test("a random member cannot approve their own way in", () => {
    assert.equal(can.reviewJoinRequest(actor("worker"), graph, "leaf"), false);
  });

  test("a member can withdraw their own request, not someone else's", () => {
    assert.equal(can.withdrawJoinRequest(actor("worker"), "worker"), true);
    assert.equal(can.withdrawJoinRequest(actor("worker"), "outsider"), false);
  });
});

describe("deliverables", () => {
  test("an owner can update the status of their own deliverable", () => {
    assert.equal(
      can.updateDeliverableStatus(actor("worker"), graph, "leaf", "worker"),
      true
    );
  });

  test("an unrelated member cannot touch someone else's deliverable", () => {
    assert.equal(
      can.updateDeliverableStatus(actor("outsider"), graph, "leaf", "worker"),
      false
    );
  });

  test("an ancestor PL can, since they own the project subtree", () => {
    assert.equal(
      can.updateDeliverableStatus(actor("reRoot"), graph, "leaf", "worker"),
      true
    );
  });

  test("only PLs and Co-Leads shape the list itself", () => {
    assert.equal(can.manageDeliverables(actor("reLeaf"), graph, "leaf"), true);
    assert.equal(can.manageDeliverables(actor("worker"), graph, "leaf"), false);
  });

  /*
    The checklist is the one place the OWNER gets a right their PL-only
    neighbours don't. Safe because a todo counts towards nothing — the only
    thing it can do is hold up a sign-off, and the PL can clear it themselves.
  */
  test("the owner keeps their own checklist, even though they can't shape the list", () => {
    assert.equal(
      can.manageDeliverables(actor("worker"), graph, "leaf"),
      false,
      "precondition: the owner is not a PL here"
    );
    assert.equal(
      can.manageDeliverableTodos(actor("worker"), graph, "leaf", "worker"),
      true
    );
  });

  test("a PL of the project can too", () => {
    assert.equal(
      can.manageDeliverableTodos(actor("reLeaf"), graph, "leaf", "worker"),
      true
    );
  });

  test("and a PL above it, since authority inherits down the tree", () => {
    assert.equal(
      can.manageDeliverableTodos(actor("reRoot"), graph, "leaf", "worker"),
      true
    );
  });

  test("a passer-by cannot — owning nothing here grants nothing", () => {
    // The rule reads `ownerId` as the DELIVERABLE's owner, which is why the
    // action layer takes it from the stored row rather than the form. Claiming
    // to be the owner has to buy nothing, or the wider rule becomes a hole.
    assert.equal(
      can.manageDeliverableTodos(actor("outsider"), graph, "leaf", "worker"),
      false
    );
  });
});

describe("contribution visibility", () => {
  /*
    Three of the four tests here asserted `viewMemberContribution` for the Lead
    chain and against everybody else. It guarded a three-signal record that no
    longer exists; what replaced it is two counts of finished work, and they are
    public. So the interesting assertion is that NO rule guards them.
  */
  test("everyone can always see their own record", () => {
    assert.equal(can.viewOwnContribution(), true);
  });

  test("no rule guards anybody else's, and both are absent by name", () => {
    // Absent, not renamed. Adding a rule back here means adding a private
    // judgment about a person, and the club's decision on 2026-08-24 was that
    // there is no such thing left in this app.
    assert.equal("viewMemberContribution" in can, false);
    assert.equal("viewMemberEffort" in can, false);
  });

  test("and no rule walks a chain of people any more", () => {
    /*
      The invariant left behind by the deleted "Lead authority inherits UP"
      suite, asserted structurally because there is no function left to call.

      `reassignLead`, `reviewUpdate`, `viewMemberEffort` and
      `viewMemberContribution` were the four rules that answered "who oversees
      this PERSON". Every rule that remains asks about a PROJECT, or about the
      actor's own row. If a name reappears here, somebody has rebuilt the chain.
    */
    for (const gone of [
      "reassignLead",
      "reviewUpdate",
      "viewMemberEffort",
      "viewMemberContribution",
      "submitRollup",
    ]) {
      assert.equal(
        gone in can,
        false,
        `can.${gone} is back -- it decided authority over a PERSON. See docs/REPORTING_REMOVAL_PLAN.md.`
      );
    }
  });
});

describe("project creation is easy for leadership, but scoped to their division", () => {
  test("a Co-Lead can create anywhere", () => {
    assert.equal(
      can.createProject(actor("coLead"), graph, { teamId: "divA" }),
      true
    );
    assert.equal(
      can.createProject(actor("coLead"), graph, { teamId: "divB" }),
      true
    );
  });

  test("a Division Lead can create in their own division", () => {
    assert.equal(
      can.createProject(actor("divLead"), graph, { teamId: "divA" }),
      true
    );
  });

  test("…and in a sub-team beneath it", () => {
    // subA sits under divA, so authority reaches down the org tree.
    assert.equal(
      can.createProject(actor("divLead"), graph, { teamId: "subA" }),
      true
    );
  });

  test("but NOT in somebody else's division", () => {
    /*
      The rule this replaced was a bare `globalRole === "lead"` check — the only
      unscoped rule in the file. It let a sub-team lead in one division start
      top-level work in another, which is the silo problem wearing a different
      hat: work appearing in a division whose lead didn't know about it.
    */
    assert.equal(
      can.createProject(actor("divLead"), graph, { teamId: "divB" }),
      false
    );
  });

  test("a sub-team lead is scoped to their own team, not the division above", () => {
    assert.equal(
      can.createProject(actor("subLead"), graph, { teamId: "subA" }),
      true
    );
    assert.equal(
      can.createProject(actor("subLead"), graph, { teamId: "divA" }),
      false
    );
  });

  test("a plain member cannot", () => {
    assert.equal(
      can.createProject(actor("worker"), graph, { teamId: "divA" }),
      false
    );
  });

  test("a PL can create a sub-project under something they own", () => {
    assert.equal(
      can.createProject(actor("reLeaf"), graph, { parentProjectId: "leaf" }),
      true
    );
  });

  test("a PL cannot create a sub-project under someone else's tree", () => {
    assert.equal(
      can.createProject(actor("reLeaf"), graph, { parentProjectId: "other" }),
      false
    );
  });

  test("no target at all is false, including for a Lead", () => {
    // The page asks "is there a division you could pick" instead — `OrgGraph`
    // looks teams up by id and can't enumerate them.
    assert.equal(can.createProject(actor("lead1"), graph), false);
    assert.equal(can.createProject(actor("divLead"), graph), false);
  });
});

// ---------------------------------------------------------------------------
// Approving is not the same right as doing
// ---------------------------------------------------------------------------

describe("only somebody above a project can approve it", () => {
  /*
    Fixture recap, since these tests turn entirely on it:

      root (reRoot)   owned by team divA, led by divLead
        └ mid (reMid)
            └ leaf (reLeaf)

    `mid` and `leaf` carry no teamId, so they inherit divA through the project
    tree — which is exactly the case a naive implementation drops.
  */

  test("the project's own PL cannot mark it complete", () => {
    // The whole point. reMid runs `mid` and can edit everything about it…
    assert.equal(can.manageProject(actor("reMid"), graph, "mid"), true);
    // …but declaring their own work finished is somebody else's job.
    assert.equal(can.completeProject(actor("reMid"), graph, "mid"), false);
  });

  test("the PL one level up can", () => {
    assert.equal(can.completeProject(actor("reRoot"), graph, "mid"), true);
  });

  test("a PL four levels up can, at any depth", () => {
    assert.equal(can.completeProject(actor("reD1"), graph, "d5"), true);
  });

  test("the Division Lead can, including on projects with no teamId", () => {
    // `leaf` has no team of its own — it inherits divA up the project tree.
    assert.equal(can.completeProject(actor("divLead"), graph, "leaf"), true);
    assert.equal(can.completeProject(actor("divLead"), graph, "root"), true);
  });

  test("a Division Lead who is ALSO the project's PL is still excluded", () => {
    /*
      Wearing both hats doesn't create a reviewer. The app can't fix an org
      that assigns a project to the person who approves it — but it can decline
      to pretend a review happened, and escalate to whoever is above them.
    */
    const selfAssigned: Project[] = projects.map((p) =>
      p.id === "root" ? { ...p, reIds: ["divLead"], primaryReId: "divLead" } : p
    );
    const g: OrgGraph = {
      ...graph,
      getProject: (id) => selfAssigned.find((p) => p.id === id),
      directREs: (id) => selfAssigned.find((p) => p.id === id)?.reIds ?? [],
    };

    assert.equal(can.manageProject(actor("divLead"), g, "root"), true);
    assert.equal(can.completeProject(actor("divLead"), g, "root"), false);
  });

  test("a Co-Lead always can — that's the escape hatch", () => {
    // Without it, a Co-Lead who is the PL of a top-level project could never
    // complete it, and it would be stuck forever.
    const selfAssigned: Project[] = projects.map((p) =>
      p.id === "root" ? { ...p, reIds: ["coLead"], primaryReId: "coLead" } : p
    );
    const g: OrgGraph = {
      ...graph,
      getProject: (id) => selfAssigned.find((p) => p.id === id),
      directREs: (id) => selfAssigned.find((p) => p.id === id)?.reIds ?? [],
    };

    assert.equal(can.completeProject(actor("coLead"), g, "root"), true);
  });

  test("a sub-team lead covers their own subtree and nothing sideways", () => {
    assert.equal(can.completeProject(actor("subLead"), graph, "d5"), true);
    assert.equal(can.completeProject(actor("subLead"), graph, "mid"), false);
  });

  test("a PL of a sibling tree cannot", () => {
    assert.equal(can.completeProject(actor("reOther"), graph, "mid"), false);
  });

  test("a plain member cannot", () => {
    assert.equal(can.completeProject(actor("worker"), graph, "leaf"), false);
  });

  test("a Lead with no project authority cannot", () => {
    // Being somebody's Lead is the reporting chain, not the project tree.
    assert.equal(can.completeProject(actor("lead2"), graph, "leaf"), false);
  });
});

describe("withdrawing a sign-off needs the same authority", () => {
  test("signing off stays with the project's own PL", () => {
    // Unchanged, and deliberately so — that's the job the deliverable model
    // costs them five minutes a week for.
    assert.equal(can.manageDeliverables(actor("reMid"), graph, "mid"), true);
  });

  test("but that PL cannot overturn a sign-off on their own project", () => {
    assert.equal(can.withdrawSignOff(actor("reMid"), graph, "mid"), false);
  });

  test("the PL above can", () => {
    assert.equal(can.withdrawSignOff(actor("reRoot"), graph, "mid"), true);
  });

  test("so can the Division Lead and a Co-Lead", () => {
    assert.equal(can.withdrawSignOff(actor("divLead"), graph, "leaf"), true);
    assert.equal(can.withdrawSignOff(actor("coLead"), graph, "leaf"), true);
  });

  test("the deliverable's owner cannot, even on their own work", () => {
    assert.equal(can.withdrawSignOff(actor("worker"), graph, "leaf"), false);
  });
});

describe("closing an event off is narrower than creating one", () => {
  test("a Co-Lead can make an invite-only event", () => {
    assert.equal(can.createClosedEvent(actor("coLead")), true);
  });

  test("a Lead cannot, even though they can create club-wide events", () => {
    /*
      An open calendar is the point of the feature — /find-work and the
      calendar exist so a member can plug into the club's work without asking
      permission, and every closed event subtracts from that. The cases that
      need one (a sponsor visit with a headcount, an interview panel) are
      things a Co-Lead is arranging anyway.
    */
    assert.equal(can.createEvent(actor("lead1")), true);
    assert.equal(can.createClosedEvent(actor("lead1")), false);
  });

  test("a member cannot", () => {
    assert.equal(can.createClosedEvent(actor("worker")), false);
  });

  test("the organiser owns the guest list, whoever they are", () => {
    // The only route by which a closed event's list can ever change —
    // `setEventAttendance` refuses those by design.
    assert.equal(can.manageEventGuestList(actor("worker"), "worker"), true);
    assert.equal(can.manageEventGuestList(actor("worker"), "lead1"), false);
  });

  test("a Co-Lead can fix anybody's list", () => {
    assert.equal(can.manageEventGuestList(actor("coLead"), "worker"), true);
  });

  test("a Lead cannot take over somebody else's guest list", () => {
    // Deliberately tighter than `manageEvent`, which lets any leadership
    // cancel a stale event. Rewriting who is invited to somebody else's
    // meeting is a different act from tidying the calendar.
    assert.equal(can.manageEvent(actor("lead1"), "worker"), true);
    assert.equal(can.manageEventGuestList(actor("lead1"), "worker"), false);
  });
});

/**
 * The advisor role.
 *
 * A faculty or project advisor: sees everything, comments on anything, builds
 * nothing. Most of that falls out of the model for free — an advisor is never
 * a PL and never in a Lead chain, so every project and review right declines
 * on its own. What needs pinning is the half that does NOT fall out:
 *
 * `globalRole !== "member"` was shorthand for "is leadership" in twenty places.
 * Adding a fourth role turned every one of them into a silent grant, because an
 * advisor is not a member. These tests are the guard on that, and the reason
 * `isLeadership` exists as a named predicate.
 */
describe("an advisor holds no authority", () => {
  const advisor = (): Actor => ({ id: "prof", globalRole: "advisor" });

  test("isLeadership says no, even though they aren't a member", () => {
    assert.equal(isLeadership(advisor()), false);
    assert.equal(advisor().globalRole !== "member", true, "the old trap");
  });

  test("isAdvisor identifies them and nobody else", () => {
    assert.equal(isAdvisor(advisor()), true);
    assert.equal(isAdvisor(actor("coLead")), false);
    assert.equal(isAdvisor(actor("worker")), false);
  });

  /*
    Each of these read `globalRole !== "member"` before `isLeadership` existed,
    and each would have been granted to a professor.
  */
  test("cannot invite or admit people", () => {
    assert.equal(can.inviteMember(advisor()), false);
    assert.equal(can.admitMember(advisor(), "worker"), false);
  });

  test("CAN put a session on the calendar, but not a closed one", () => {
    /*
      Changed on 2026-08-16, on Anish's report that his advisor couldn't schedule
      anything. Deliberate rather than a slip in either direction:

      An advisor can already attend anything on the calendar and read every
      project, so "book a design review" or "office hours Thursday" adds no
      authority they didn't have — it saves them emailing a Co-Lead to type it in.
      The calendar is open by design; one more open session on it costs nothing.

      What stays shut is the invite-only event, which is Co-Lead-only because every
      closed event subtracts from an open calendar, and attendance-taking, which is
      a claim about other people rather than an offer of your own time.
    */
    assert.equal(can.createEvent(advisor()), true);
    assert.equal(can.createClosedEvent(advisor()), false);
    assert.equal(can.inviteToEvent(advisor()), false);
    assert.equal(can.recordAttendance(advisor()), false);
  });

  test("cannot ask to join a project — that is not their route in", () => {
    /*
      Also changed on 2026-08-16. The button was there for everybody, and for an
      advisor it offered a request that, if approved, would have made them staff:
      joining is how somebody takes on deliverables, and an advisor holds none.

      The way an advisor attaches to a project is a PL naming them as its
      advisor — a different act, recorded in `project_advisors`.
    */
    assert.equal(can.requestToJoin(advisor()), false);
    assert.equal(can.requestToJoin(actor("worker")), true);
    // Following is untouched: watching the club is the whole point of the role.
    assert.equal(can.followProject(), true);
  });

  test("cannot manage, complete or delete a project", () => {
    assert.equal(can.manageProject(advisor(), graph, "leaf"), false);
    assert.equal(can.manageDeliverables(advisor(), graph, "leaf"), false);
    assert.equal(can.completeProject(advisor(), graph, "leaf"), false);
    assert.equal(can.deleteProject(advisor(), graph, "leaf"), false);
    assert.equal(can.createProject(advisor(), graph, { teamId: "div" }), false);
  });

  test("CAN read what a member delivered, for references", () => {
    /*
      An advisor was given `viewMemberEffort` on 2026-08-16 so they could write
      letters of reference: doing that from a page that hides what somebody
      delivered is not possible. The rule went on 2026-08-24 with the
      contribution record, and the need it served is now met by the profile
      being public.

      The archived check-ins were the one thing still not theirs, on reasoning
      worth keeping on the record: an advisor reading somebody's weekly notes
      about being underwater in a class is surveillance, while reading what they
      finished is a reference.

      That distinction died with its subject. The notes are gone -- removed
      content and all in migration `0050` -- and what is left of a check-in is a
      date, a status and who the member's Lead was. There is nothing here an
      advisor should not see, so the exception went rather than being narrowed
      again. **If a private field ever comes back, this is the first test to
      restore.**
    */
    assert.equal(can.readArchivedCheckIns(), true);
  });

  /* The positive half: what an advisor is FOR. */
  test("can see the project-side of check-ins, like everyone", () => {
    assert.equal(can.viewProjectUpdates(), true);
  });

  test("can post and answer on the help board", () => {
    assert.equal(can.postHelpRequest(), true);
  });

  test("can propose a 1:1 with anyone", () => {
    assert.equal(can.requestMeeting(), true);
  });
});

// ---------------------------------------------------------------------------
// The engineering record
//
// The only project write that is WIDER than `manageProject`, and the only one
// that changes when a project finishes. Both halves are easy to get backwards,
// so both are pinned here.
// ---------------------------------------------------------------------------

/** The same world, but `leaf` has shipped. */
const completedGraph: OrgGraph = {
  ...graph,
  getProject: (id) =>
    id === "leaf"
      ? { ...project("leaf", "mid", ["reLeaf"]), phase: "complete" }
      : projects.find((p) => p.id === id),
};

describe("attaching to the engineering record", () => {
  test("a committed member can attach, without being a PL", () => {
    // The point of the rule: the person who ran the test holds the report.
    assert.equal(
      can.attachArtifact(actor("worker"), graph, "leaf", true),
      true
    );
  });

  test("someone merely FOLLOWING cannot", () => {
    // `committedToProject` is false for an observer. Watching isn't working.
    assert.equal(
      can.attachArtifact(actor("worker"), graph, "leaf", false),
      false
    );
  });

  test("a PL above the project can, without being on it", () => {
    assert.equal(
      can.attachArtifact(actor("reRoot"), graph, "leaf", false),
      true
    );
  });

  test("a Division Lead can, through the same inheritance", () => {
    assert.equal(
      can.attachArtifact(actor("divLead"), graph, "leaf", false),
      true
    );
  });

  test("a Co-Lead always can", () => {
    assert.equal(
      can.attachArtifact(actor("coLead"), graph, "leaf", false),
      true
    );
  });

  test("an unrelated member cannot", () => {
    assert.equal(
      can.attachArtifact(actor("outsider"), graph, "leaf", false),
      false
    );
  });

  test("COMPLETING a project does not close attaching", () => {
    /*
      Deliberate, and the case most likely to be "fixed" into a bug. The final
      report is written after the work stops. Adding extends the record;
      removing rewrites it, and only the second one is locked.
    */
    assert.equal(
      can.attachArtifact(actor("worker"), completedGraph, "leaf", true),
      true
    );
    assert.equal(
      can.attachArtifact(actor("reLeaf"), completedGraph, "leaf", false),
      true
    );
  });
});

describe("removing from the engineering record freezes on completion", () => {
  test("while active, the project's own PL can remove", () => {
    assert.equal(can.manageArtifact(actor("reLeaf"), graph, "leaf"), true);
  });

  test("while active, a PL above can remove", () => {
    assert.equal(can.manageArtifact(actor("reRoot"), graph, "leaf"), true);
  });

  test("a committed member cannot remove even while active", () => {
    // Adding is open, curation is not — that asymmetry is the whole design.
    assert.equal(can.manageArtifact(actor("worker"), graph, "leaf"), false);
  });

  test("once COMPLETE, the PL loses it", () => {
    assert.equal(
      can.manageArtifact(actor("reLeaf"), completedGraph, "leaf"),
      false
    );
  });

  test("once COMPLETE, a PL above loses it too", () => {
    assert.equal(
      can.manageArtifact(actor("reRoot"), completedGraph, "leaf"),
      false
    );
  });

  test("once COMPLETE, a Division Lead loses it", () => {
    // A Division Lead is a top PL, so this follows — but it's the case where
    // "surely a Lead can" is most tempting, so it gets its own line.
    assert.equal(
      can.manageArtifact(actor("divLead"), completedGraph, "leaf"),
      false
    );
  });

  test("a Co-Lead keeps it — the escape hatch, and the repair path", () => {
    /*
      There is no edit-in-place for an artifact. Fixing a rotted link on a
      finished project IS a Co-Lead removing it and anyone re-attaching. If
      this returns false the record becomes genuinely unfixable.
    */
    assert.equal(
      can.manageArtifact(actor("coLead"), completedGraph, "leaf"),
      true
    );
  });

  test("completion of one project doesn't freeze its siblings", () => {
    assert.equal(
      can.manageArtifact(actor("reMid"), completedGraph, "mid"),
      true
    );
  });
});

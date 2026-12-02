/**
 * Who may be deleted outright.
 *
 * Run with:  npm test
 *
 * The club's rule, chosen on 2026-12-01: nobody with anything in the app, and
 * nobody in leadership whatever they have done. Each case below is one way a
 * person can have "something", because the failure this guards is silent — a
 * rule that forgets one kind of history deletes that history without anybody
 * being told it existed.
 */

import assert from "node:assert/strict";
import { test, describe } from "node:test";

import {
  deletionBlockers,
  describeBlockers,
  type DeletionFacts,
} from "./member-deletion.ts";
import type { Member } from "./types.ts";

const NOBODY: DeletionFacts = {
  deliverables: [],
  workLogs: [],
  projectMemberships: [],
  projects: [],
  teams: [],
  progressUpdates: [],
  certifications: [],
  helpRequests: [],
  memberRequests: [],
  joinRequests: [],
  projectAdvisors: [],
};

function person(globalRole: Member["globalRole"] = "member") {
  return { id: "m-x", globalRole };
}

function facts(over: Partial<DeletionFacts>): DeletionFacts {
  return { ...NOBODY, ...over } as DeletionFacts;
}

describe("somebody with nothing can be deleted", () => {
  test("an ordinary member with no history has no blockers", () => {
    assert.deepEqual(deletionBlockers(person(), NOBODY), []);
  });

  /*
    The case the old `force` override claimed to exist for. A duplicate row is
    one nobody can sign in to, so it has nothing on it and passes WITHOUT an
    override — which is why the override could go.
  */
  test("a duplicate profile passes without any override", () => {
    assert.deepEqual(deletionBlockers(person("member"), NOBODY), []);
  });
});

describe("leadership is protected whatever they have done", () => {
  for (const role of ["co_lead", "lead", "advisor"] as const) {
    test(`${role} with an empty record is still refused`, () => {
      const reasons = deletionBlockers(person(role), NOBODY);
      assert.equal(reasons.length, 1);
      assert.match(reasons[0], /Co-Lead|Lead|Advisor/);
    });
  }

  /*
    An Advisor is not expected to own work, so "has done nothing" is the normal
    state of a good one. Deleting them for it would be reading the absence of
    work as evidence of absence.
  */
  test("an advisor's empty record is the normal state, not a reason", () => {
    assert.ok(deletionBlockers(person("advisor"), NOBODY).length > 0);
  });
});

describe("every kind of history blocks it, on its own", () => {
  const cases: [string, Partial<DeletionFacts>, RegExp][] = [
    [
      "owning a deliverable",
      { deliverables: [{ id: "d", ownerId: "m-x" } as never] },
      /owns 1 deliverable/,
    ],
    [
      "logging work",
      { workLogs: [{ id: "w", memberId: "m-x" } as never] },
      /logged work 1 time/,
    ],
    [
      "being on a project",
      {
        projectMemberships: [{ memberId: "m-x", projectId: "p" } as never],
      },
      /on 1 project/,
    ],
    [
      "being a primary PL",
      { projects: [{ id: "p", primaryReId: "m-x" } as never] },
      /primary PL of 1 project/,
    ],
    [
      "starting a project",
      { projects: [{ id: "p", createdBy: "m-x" } as never] },
      /started 1 project/,
    ],
    [
      "leading a division",
      { teams: [{ id: "t", leadId: "m-x" } as never] },
      /leads 1 division/,
    ],
    [
      "having a check-in",
      { progressUpdates: [{ id: "u", memberId: "m-x" } as never] },
      /1 check-in on record/,
    ],
    /*
      Not in the definition the club was shown — added because a certification
      is a record somebody verified, and it cascades away with the profile.
    */
    [
      "holding a training certification",
      { certifications: [{ id: "c", memberId: "m-x" } as never] },
      /holds 1 training certification/,
    ],
    /*
      The four below were missed by the first version of the rule and found
      by walking every foreign key to `profiles`. Each one cascades away with
      the profile, so a rule that skips it deletes it silently.
    */
    [
      "asking for help",
      { helpRequests: [{ id: "h", memberId: "m-x", replies: [] } as never] },
      /asked for help 1 time/,
    ],
    [
      "replying to somebody else's ask",
      {
        helpRequests: [
          {
            id: "h",
            memberId: "someone-else",
            replies: [{ id: "r", requestId: "h", memberId: "m-x" }],
          } as never,
        ],
      },
      /replied on 1 help request/,
    ],
    [
      "sending leadership a request",
      { memberRequests: [{ id: "q", memberId: "m-x", leadId: "l" } as never] },
      /sent leadership 1 request/,
    ],
    [
      "asking to join a project",
      { joinRequests: [{ id: "j", memberId: "m-x", projectId: "p" } as never] },
      /asked to join 1 project/,
    ],
    [
      "holding an advisor slot on a project",
      { projectAdvisors: [{ memberId: "m-x", projectId: "p" } as never] },
      /on 1 project/,
    ],
  ];

  for (const [what, over, pattern] of cases) {
    test(`${what} blocks deletion`, () => {
      const reasons = deletionBlockers(person(), facts(over));
      assert.equal(reasons.length, 1, JSON.stringify(reasons));
      assert.match(reasons[0], pattern);
    });
  }

  test("somebody else's history does not count against them", () => {
    const reasons = deletionBlockers(
      person(),
      facts({
        deliverables: [{ id: "d", ownerId: "someone-else" } as never],
        workLogs: [{ id: "w", memberId: "someone-else" } as never],
        helpRequests: [
          {
            id: "h",
            memberId: "someone-else",
            replies: [{ id: "r", requestId: "h", memberId: "another" }],
          } as never,
        ],
        memberRequests: [
          { id: "q", memberId: "someone-else", leadId: "m-x" } as never,
        ],
        joinRequests: [
          { id: "j", memberId: "someone-else", projectId: "p" } as never,
        ],
      })
    );
    assert.deepEqual(reasons, []);
  });

  /*
    Three replies on one thread is one conversation. Counting replies would
    make a single back-and-forth read as "replied on 3 help requests".
  */
  test("several replies on one ask count as one ask", () => {
    const reasons = deletionBlockers(
      person(),
      facts({
        helpRequests: [
          {
            id: "h",
            memberId: "someone-else",
            replies: [
              { id: "r1", requestId: "h", memberId: "m-x" },
              { id: "r2", requestId: "h", memberId: "m-x" },
              { id: "r3", requestId: "h", memberId: "m-x" },
            ],
          } as never,
        ],
      })
    );
    assert.deepEqual(reasons, ["has replied on 1 help request"]);
  });

  /*
    Being a member AND an advisor on the same project is still one project,
    the same way two membership rows are.
  */
  test("a membership and an advisor slot on one project are one project", () => {
    const reasons = deletionBlockers(
      person(),
      facts({
        projectMemberships: [{ memberId: "m-x", projectId: "p" } as never],
        projectAdvisors: [{ memberId: "m-x", projectId: "p" } as never],
      })
    );
    assert.deepEqual(reasons, ["is on 1 project"]);
  });

  /*
    Several memberships on ONE project are one project — a PL row and a
    contributor row for the same person should not read as "on 2 projects".
  */
  test("two rows on the same project count as one project", () => {
    const reasons = deletionBlockers(
      person(),
      facts({
        projectMemberships: [
          { memberId: "m-x", projectId: "p" } as never,
          { memberId: "m-x", projectId: "p" } as never,
        ],
      })
    );
    assert.match(reasons[0], /on 1 project$/);
  });
});

describe("the refusal names everything at once", () => {
  /*
    All the reasons, not the first. "Is on 2 projects" alone invites removing
    them from both and trying again, only to hit "has logged work".
  */
  test("every blocker is listed", () => {
    const reasons = deletionBlockers(
      person("lead"),
      facts({
        workLogs: [
          { id: "a", memberId: "m-x" } as never,
          { id: "b", memberId: "m-x" } as never,
        ],
        projectMemberships: [{ memberId: "m-x", projectId: "p" } as never],
      })
    );
    assert.equal(reasons.length, 3);
    assert.equal(
      describeBlockers(reasons),
      "is a Lead, has logged work 2 times and is on 1 project"
    );
  });

  test("one reason reads as a plain clause", () => {
    assert.equal(describeBlockers(["is an Advisor"]), "is an Advisor");
  });

  test("no reasons reads as nothing", () => {
    assert.equal(describeBlockers([]), "");
  });
});

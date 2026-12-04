/**
 * The undo rule and the notice matcher, on their own.
 *
 * Run with:  npm test
 *
 * `noticeForChange` matters more than it looks: a notice carries no link back
 * to its history row, so the sentence IS the link. Getting it wrong either
 * leaves a mark the club said should not be there, or removes somebody else's.
 */

import assert from "node:assert/strict";
import { test, describe } from "node:test";

import {
  movePhrase,
  noticeForChange,
  undoRefusal,
  type UndoFacts,
} from "./deadline-undo.ts";
import type { ProjectDeadlineChange, ProjectNotice } from "./types.ts";

function change(over: Partial<ProjectDeadlineChange>): ProjectDeadlineChange {
  return {
    id: "c1",
    projectId: "p",
    fromDate: "2026-03-01",
    toDate: "2026-04-01",
    reason: "Late parts.",
    changedById: "pl",
    changedAt: "2026-02-10T18:00:00.000Z",
    ...over,
  };
}

function notice(over: Partial<ProjectNotice>): ProjectNotice {
  return {
    id: "n1",
    projectId: "p",
    kind: "deadline_pushed",
    body: `Sam moved Wing's target ${movePhrase("2026-03-01", "2026-04-01")}31 days later. Reason: Late parts.`,
    createdById: "pl",
    createdAt: "2026-02-10T12:00:00.000Z",
    notifiedMemberIds: [],
    ...over,
  };
}

function facts(over: Partial<UndoFacts> = {}): UndoFacts {
  return {
    projectDeadlineChanges: [change({})],
    projects: [
      { id: "p", name: "Wing", phase: "concept", targetDate: "2026-04-01" },
    ],
    deliverables: [],
    ...over,
  };
}

describe("which push-backs can be undone", () => {
  test("the latest push-back on a date nothing has touched since", () => {
    assert.equal(undoRefusal(change({}), facts()), null);
  });

  test("a move earlier never — so undo can't slip anything", () => {
    const pullIn = change({ fromDate: "2026-04-01", toDate: "2026-03-01" });
    assert.match(
      undoRefusal(pullIn, facts({ projectDeadlineChanges: [pullIn] }))!,
      /Only a push-back/
    );
  });

  test("not past a later change to the SAME date", () => {
    const later = change({
      id: "c2",
      fromDate: "2026-04-01",
      toDate: "2026-05-01",
      changedAt: "2026-02-20T18:00:00.000Z",
    });
    const f = facts({
      projectDeadlineChanges: [change({}), later],
      projects: [
        { id: "p", name: "Wing", phase: "concept", targetDate: "2026-05-01" },
      ],
    });
    assert.match(undoRefusal(change({}), f)!, /later one first/);
    assert.equal(undoRefusal(later, f), null);
  });

  test("a later change to a DIFFERENT date doesn't block it", () => {
    // A deliverable on the same project moving afterwards is a different date.
    const other = change({
      id: "c2",
      deliverableId: "d",
      fromDate: "2026-03-10",
      toDate: "2026-03-20",
      changedAt: "2026-02-20T18:00:00.000Z",
    });
    const f = facts({
      projectDeadlineChanges: [change({}), other],
      deliverables: [{ id: "d", dueDate: "2026-03-20", status: "in_progress" }],
    });
    assert.equal(undoRefusal(change({}), f), null);
  });

  test("not once the date has moved by another route", () => {
    const f = facts({
      projects: [
        { id: "p", name: "Wing", phase: "concept", targetDate: "2026-04-15" },
      ],
    });
    assert.match(undoRefusal(change({}), f)!, /changed since/);
  });

  test("not on finished work", () => {
    const done = facts({
      projects: [
        { id: "p", name: "Wing", phase: "complete", targetDate: "2026-04-01" },
      ],
    });
    assert.match(undoRefusal(change({}), done)!, /complete/);

    const d = change({ deliverableId: "d" });
    const signedOff = facts({
      projectDeadlineChanges: [d],
      deliverables: [{ id: "d", dueDate: "2026-04-01", status: "done" }],
    });
    assert.match(undoRefusal(d, signedOff)!, /signed off/);
  });

  test("a deliverable's date with a time on it still compares as a day", () => {
    const d = change({ deliverableId: "d" });
    const f = facts({
      projectDeadlineChanges: [d],
      deliverables: [
        { id: "d", dueDate: "2026-04-01T00:00:00Z", status: "in_progress" },
      ],
    });
    assert.equal(undoRefusal(d, f), null);
  });
});

describe("finding the notice a push-back posted", () => {
  test("the project's own push-back notice", () => {
    assert.equal(noticeForChange(change({}), [notice({})])?.id, "n1");
  });

  test("a deliverable's notice is told apart from the project's", () => {
    const projectNotice = notice({ id: "np" });
    const deliverableNotice = notice({
      id: "nd",
      body: `Sam moved "Spar layup" ${movePhrase("2026-03-01", "2026-04-01")}31 days later. Reason: x`,
    });
    const all = [projectNotice, deliverableNotice];
    assert.equal(noticeForChange(change({}), all)?.id, "np");
    assert.equal(
      noticeForChange(change({ deliverableId: "d" }), all, "Spar layup")?.id,
      "nd"
    );
  });

  test("somebody else's push-back with the same dates is not it", () => {
    assert.equal(
      noticeForChange(change({}), [notice({ createdById: "someone-else" })]),
      undefined
    );
  });

  test("the newest wins, and a tie goes to the one written last", () => {
    const old = notice({ id: "old", createdAt: "2026-01-01T12:00:00.000Z" });
    const a = notice({ id: "a" });
    const b = notice({ id: "b" });
    assert.equal(noticeForChange(change({}), [old, a, b])?.id, "b");
  });

  test("a title settles two deliverables moved by the same dates", () => {
    const phrase = movePhrase("2026-03-01", "2026-04-01");
    const ribs = notice({
      id: "ribs",
      body: `Sam moved "Ribs" ${phrase}31 days later.`,
    });
    const skin = notice({
      id: "skin",
      body: `Sam moved "Skin" ${phrase}31 days later.`,
    });
    const d = change({ deliverableId: "d-ribs" });
    assert.equal(noticeForChange(d, [ribs, skin], "Ribs")?.id, "ribs");
  });

  test("no notice at all is fine — a pull-in never posted one", () => {
    assert.equal(noticeForChange(change({}), []), undefined);
  });
});

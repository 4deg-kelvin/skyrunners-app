/**
 * Undoing a deadline push-back, through the real operations.
 *
 * Run with:  npm test
 *
 * The club's call on 2026-12-03: an undone push-back leaves NO mark — the date
 * goes back, the history row goes, the notice goes, and nobody is told. The
 * rules that keep that from reaching further are in `lib/deadline-undo.ts`;
 * these check the operation applies them, and that a refusal changes nothing.
 *
 * `SKYRUNNERS_STORE_DIR` is set BEFORE the store is imported, because
 * `disk.ts` resolves its path at module scope.
 */

import assert from "node:assert/strict";
import { test, describe, before, beforeEach } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_DIR = mkdtempSync(join(tmpdir(), "skyrunners-deadline-undo-"));
process.env.SKYRUNNERS_STORE_DIR = TEST_DIR;

let ops: typeof import("./operations.ts");
let disk: typeof import("./disk.ts");

const TODAY = "2026-08-10";
const PL = "m-tyler";
const PROJECT = "p-wing-spar";

before(async () => {
  ops = await import("./operations.ts");
  disk = await import("./disk.ts");
});

beforeEach(() => {
  disk.resetStore();
});

process.on("exit", () => {
  try {
    rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    // Best effort — a leftover temp dir is harmless.
  }
});

const project = () => disk.readStore().projects.find((p) => p.id === PROJECT)!;

function plus(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const changesOn = () =>
  disk
    .readStore()
    .projectDeadlineChanges.filter((c) => c.projectId === PROJECT);
const pushNoticesOn = () =>
  disk
    .readStore()
    .projectNotices.filter(
      (n) => n.projectId === PROJECT && n.kind === "deadline_pushed"
    );

async function pushTarget(days: number) {
  const r = await ops.changeProjectDeadline({
    projectId: PROJECT,
    targetDate: plus(project().targetDate!, days),
    reason: "Waiting on the laser cutter.",
    actorId: PL,
    today: TODAY,
  });
  assert.equal(r.ok, true, r.ok ? "" : r.error);
  return changesOn().sort((a, b) => b.changedAt.localeCompare(a.changedAt))[0];
}

/** A deliverable on the project with room to move, and the project made roomy. */
function roomyDeliverable() {
  const store = disk.readStore();
  const p = store.projects.find((x) => x.id === PROJECT)!;
  const d = store.deliverables.find(
    (x) => x.projectId === PROJECT && x.status !== "done" && x.dueDate
  )!;
  // Far enough out that pushing the deliverable never meets the project's date.
  p.targetDate = plus(d.dueDate!.slice(0, 10), 120);
  return d;
}

async function pushDeliverable(id: string, days: number) {
  const d = disk.readStore().deliverables.find((x) => x.id === id)!;
  const r = await ops.changeDeliverableDeadline({
    deliverableId: id,
    dueDate: plus(d.dueDate!.slice(0, 10), days),
    reason: "Supplier slipped the carbon by a week.",
    actorId: PL,
    today: TODAY,
  });
  assert.equal(r.ok, true, r.ok ? "" : r.error);
  return disk
    .readStore()
    .projectDeadlineChanges.filter((c) => c.deliverableId === id)
    .sort((a, b) => b.changedAt.localeCompare(a.changedAt))[0];
}

describe("undoing a push-back leaves no mark", () => {
  test("the project's target goes back, and the record and notice go", async () => {
    const original = project().targetDate!;
    const historyBefore = changesOn().length;
    const noticesBefore = pushNoticesOn().length;

    const change = await pushTarget(14);
    assert.equal(pushNoticesOn().length, noticesBefore + 1);

    const r = await ops.undoDeadlineChange({ changeId: change.id });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    assert.equal(project().targetDate, original);
    assert.equal(changesOn().length, historyBefore);
    assert.equal(pushNoticesOn().length, noticesBefore);
  });

  test("nothing is posted about the undo itself", async () => {
    const before = disk.readStore().projectNotices.length;
    const change = await pushTarget(7);
    await ops.undoDeadlineChange({ changeId: change.id });
    assert.equal(disk.readStore().projectNotices.length, before);
  });

  test("a deliverable's date goes back, and its feed entry goes", async () => {
    const d = roomyDeliverable();
    const original = d.dueDate!.slice(0, 10);
    const feedBefore = pushNoticesOn().length;

    const change = await pushDeliverable(d.id, 5);
    assert.equal(pushNoticesOn().length, feedBefore + 1);

    const r = await ops.undoDeadlineChange({ changeId: change.id });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    const after = disk.readStore().deliverables.find((x) => x.id === d.id)!;
    assert.equal(after.dueDate, original);
    assert.equal(
      disk.readStore().projectDeadlineChanges.some((c) => c.id === change.id),
      false
    );
    assert.equal(pushNoticesOn().length, feedBefore);
  });

  test("only that push-back's notice goes, not a neighbour's", async () => {
    // The project's own push-back first, within its parent's date…
    await pushTarget(10);
    // …then a deliverable with room to move inside the project's new date.
    const d = disk
      .readStore()
      .deliverables.find(
        (x) => x.projectId === PROJECT && x.status !== "done"
      )!;
    d.dueDate = plus(project().targetDate!, -10);
    const mine = await pushDeliverable(d.id, 3);
    const before = pushNoticesOn().length;

    const r = await ops.undoDeadlineChange({ changeId: mine.id });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    const left = pushNoticesOn();
    assert.equal(left.length, before - 1);
    // The project's own push-back notice is still there.
    assert.ok(left.some((n) => n.body.includes("'s target from")));
  });
});

describe("undo steps back one push-back at a time", () => {
  test("the earlier one waits until the later one is undone", async () => {
    const original = project().targetDate!;
    const first = await pushTarget(7);
    const second = await pushTarget(7);

    const early = await ops.undoDeadlineChange({ changeId: first.id });
    assert.equal(early.ok, false);
    if (!early.ok) assert.match(early.error, /Undo the later one first/);

    assert.equal(
      (await ops.undoDeadlineChange({ changeId: second.id })).ok,
      true
    );
    assert.equal(
      (await ops.undoDeadlineChange({ changeId: first.id })).ok,
      true
    );
    assert.equal(project().targetDate, original);
  });

  test("an already-undone push-back says so", async () => {
    const change = await pushTarget(7);
    await ops.undoDeadlineChange({ changeId: change.id });
    const again = await ops.undoDeadlineChange({ changeId: change.id });
    assert.equal(again.ok, false);
    if (!again.ok) assert.match(again.error, /already gone/);
  });
});

describe("what undo refuses — and a refusal changes nothing", () => {
  async function refusedAndUnchanged(changeId: string, pattern: RegExp) {
    const targetBefore = project().targetDate;
    const historyBefore = changesOn().length;
    const noticesBefore = pushNoticesOn().length;

    const r = await ops.undoDeadlineChange({ changeId });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, pattern);

    assert.equal(project().targetDate, targetBefore);
    assert.equal(changesOn().length, historyBefore);
    assert.equal(pushNoticesOn().length, noticesBefore);
  }

  test("a move EARLIER isn't a push-back, so undo can never slip a date", async () => {
    const r = await ops.changeProjectDeadline({
      projectId: PROJECT,
      targetDate: plus(project().targetDate!, -1),
      reason: "Bringing it in.",
      actorId: PL,
      today: TODAY,
    });
    // Pulling in can clash with deliverables already dated; only test the
    // refusal when the pull-in itself was accepted.
    if (!r.ok) return;
    const change = changesOn().sort((a, b) =>
      b.changedAt.localeCompare(a.changedAt)
    )[0];
    await refusedAndUnchanged(change.id, /Only a push-back/);
  });

  test("a date moved since, by another route, is left alone", async () => {
    const change = await pushTarget(7);
    // What the editor would do: move the target without a history row.
    project().targetDate = plus(project().targetDate!, 3);
    await refusedAndUnchanged(change.id, /changed since/);
  });

  test("a completed project keeps its dates", async () => {
    const change = await pushTarget(7);
    project().phase = "complete";
    await refusedAndUnchanged(change.id, /complete/);
  });

  test("a signed-off deliverable keeps its dates", async () => {
    const d = roomyDeliverable();
    const change = await pushDeliverable(d.id, 4);
    disk.readStore().deliverables.find((x) => x.id === d.id)!.status = "done";

    const r = await ops.undoDeadlineChange({ changeId: change.id });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, /signed off/);
  });

  test("work dated after the old target since then refuses it", async () => {
    const original = project().targetDate!;
    const change = await pushTarget(20);
    // Somebody dates a deliverable into the gap the push-back opened.
    const d = disk
      .readStore()
      .deliverables.find(
        (x) => x.projectId === PROJECT && x.status !== "done"
      )!;
    d.dueDate = plus(original, 5);
    await refusedAndUnchanged(change.id, /due after/);
  });

  test("a start date moved past the old target refuses it", async () => {
    const original = project().targetDate!;
    const change = await pushTarget(20);
    project().startDate = plus(original, 1);
    await refusedAndUnchanged(change.id, /starts/);
  });
});

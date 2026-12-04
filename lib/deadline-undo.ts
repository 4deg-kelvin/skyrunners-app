/**
 * ============================================================================
 * Undoing a deadline push-back — and why it is narrower than it sounds
 * ============================================================================
 *
 * Decided by the club on 2026-12-03: a PL or a Co-Lead can undo a push-back,
 * and an undone push-back leaves NO mark. The history row goes, the notice it
 * posted goes, and nobody is told — in the club's words, "deadlines won't be
 * pushed back, projects just wrap up earlier", so there is nothing for anybody
 * planning around the project to hear.
 *
 * That reverses one specific promise `project_deadline_changes` was built on
 * (migration 0040): "a slip its author can tidy away is worth nothing". The
 * rules below are what stop the reversal reaching further than the club chose:
 *
 *   - **Only a push-back** — a change that moved the date LATER. Undoing one
 *     only ever moves a date EARLIER, so undo can never be used to slip a
 *     deadline without a reason; the required reason still covers every slip.
 *   - **Only the most recent change to that date.** Undo steps back one at a
 *     time. Reaching past a later move would restore a date the later move no
 *     longer agrees with.
 *   - **Only while nothing else has moved the date since.** If the editor
 *     changed it afterwards, "undo" would overwrite that edit with a date
 *     nobody chose this time.
 *   - **Not on finished work.** A completed project or a signed-off
 *     deliverable keeps its dates — the rule pushing back already follows.
 *
 * Pure, and shared by the page (Undo is offered only where it would work) and
 * the operation (which refuses everything else), so the two cannot drift.
 */

import type {
  Deliverable,
  Project,
  ProjectDeadlineChange,
  ProjectNotice,
} from "./types.ts";

/** The collections the rule reads. A subset of the store, so tests stay small. */
export interface UndoFacts {
  projectDeadlineChanges: ProjectDeadlineChange[];
  projects: Pick<Project, "id" | "name" | "phase" | "targetDate">[];
  deliverables: Pick<Deliverable, "id" | "dueDate" | "status">[];
}

/** Same date being moved: the project's own target, or one deliverable's. */
function sameDate(a: ProjectDeadlineChange, b: ProjectDeadlineChange) {
  return (
    a.projectId === b.projectId &&
    (a.deliverableId ?? "") === (b.deliverableId ?? "")
  );
}

/** Why this change can't be undone, or null when it can. */
export function undoRefusal(
  change: ProjectDeadlineChange,
  facts: UndoFacts
): string | null {
  if (!change.fromDate || change.toDate <= change.fromDate) {
    return "Only a push-back can be undone, and this moved the date earlier.";
  }

  const later = facts.projectDeadlineChanges.some(
    (c) =>
      c.id !== change.id &&
      sameDate(c, change) &&
      c.changedAt > change.changedAt
  );
  if (later) return "It was moved again after this. Undo the later one first.";

  if (change.deliverableId) {
    const deliverable = facts.deliverables.find(
      (d) => d.id === change.deliverableId
    );
    if (!deliverable) return "That deliverable no longer exists.";
    if (deliverable.status === "done") {
      return "This is signed off, so its dates are part of the record.";
    }
    if (deliverable.dueDate?.slice(0, 10) !== change.toDate) {
      return "Its date has changed since, so there's nothing to undo. Change it directly instead.";
    }
    return null;
  }

  const project = facts.projects.find((p) => p.id === change.projectId);
  if (!project) return "That project no longer exists.";
  if (project.phase === "complete") {
    return `${project.name} is complete, so its dates are part of the record.`;
  }
  if (project.targetDate !== change.toDate) {
    return "The target has changed since, so there's nothing to undo. Change it directly instead.";
  }
  return null;
}

/**
 * The words a push-back notice uses for the move itself.
 *
 * Shared by the operations that WRITE the notice and by `noticeForChange`,
 * which has to FIND it again to remove it. A notice carries no link back to
 * its history row, so the sentence is the link — and one function for both
 * sides means rewording the notice cannot silently break undo.
 */
export function movePhrase(from: string, to: string): string {
  return `from ${from} to ${to} — `;
}

/**
 * The notice a push-back posted, if there is one.
 *
 * Matched on what the push-back wrote: same project, same author, and the
 * move phrase in the right shape — `'s target from …` for the project's own
 * date, `" from …` after a deliverable's quoted title. When several match,
 * the newest wins, because the change being undone is always the most recent
 * of its kind; a title, when given, settles a tie between two deliverables
 * moved by the same dates on the same day.
 */
export function noticeForChange(
  change: ProjectDeadlineChange,
  notices: ProjectNotice[],
  deliverableTitle?: string
): ProjectNotice | undefined {
  if (!change.fromDate) return undefined;
  const phrase = movePhrase(change.fromDate, change.toDate);
  const marker = change.deliverableId ? `" ${phrase}` : `'s target ${phrase}`;

  const matches = notices.filter(
    (n) =>
      n.kind === "deadline_pushed" &&
      n.projectId === change.projectId &&
      (n.createdById ?? "") === (change.changedById ?? "") &&
      n.body.includes(marker)
  );

  const titled = deliverableTitle
    ? matches.filter((n) => n.body.includes(`"${deliverableTitle}" ${phrase}`))
    : [];
  const pool = titled.length > 0 ? titled : matches;

  // Newest wins; on a tie the later one in the list, which was written last.
  let best: ProjectNotice | undefined;
  for (const n of pool) {
    if (!best || n.createdAt >= best.createdAt) best = n;
  }
  return best;
}

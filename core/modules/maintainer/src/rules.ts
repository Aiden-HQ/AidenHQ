// The Maintainer's per-author triage cap, as pure rules over one repo's runs of the last day (ported from the legacy watcher).
// A stranger's spam takes no verdict, so two bounds apply to a non-member author: the cap on runs that ended rejected, and a
// ceiling on runs still unanswered. A productive author is never held; members are never capped.

export const DEFAULT_CAP = 5;
const ADMISSION_CEILING = 20;

export type Run = { author: string; reject_labels: string[]; closed_reject: boolean; answered: boolean };

const rejected = (r: Run) => r.closed_reject || r.reject_labels.length > 0;

/** Whether a new issue by `author` gets a triage run now: members always; others until their rejected runs reach the cap or their unanswered runs the ceiling. */
export function admit(runs: Run[], author: string, member: boolean, cap: number): { ok: true } | { ok: false; why: string } {
  if (member) return { ok: true };
  const mine = runs.filter((r) => r.author === author);
  if (mine.filter(rejected).length >= cap) return { ok: false, why: `${cap} of ${author}'s issues in the last day were rejected` };
  if (mine.filter((r) => !rejected(r) && !r.answered).length >= ADMISSION_CEILING) return { ok: false, why: `${ADMISSION_CEILING} of ${author}'s issues in the last day are still unanswered` };
  return { ok: true };
}

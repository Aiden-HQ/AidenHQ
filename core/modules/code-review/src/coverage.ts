// What a PR head still needs from code review: one pure decision read by both the merge gate (rubric.ts `verdict`) and the
// scheduler (schedule.ts `reconcile`), so the two can never disagree about which reviews a head waits on.
//
// A head's obligations are chosen first, from the tier and the PR's history; only then does each one's newest attempt at the
// head give its state. The head owes its opening reviews (every `on_open` combo the PR lacks, or the ones it already ran
// here): one head gets one review. Otherwise it owes its push reviews, unless the tier reviews only on
// open or the PR's posted push reviews already reached `push_rounds`: then it stands on the PR's earlier reviews.
import { backoff } from "@aidenhq/core-sdk";
import { gated, sameCombo, type Combo, type Moment, type TierCfg } from "./config.ts";

export type Run = {
  id: string; kind: string; engine: Combo["engine"]; model: string; effort: string; moment: Moment; head: string;
  status: "queued" | "running" | "done" | "failed" | "skipped"; posted: "pending" | "posted" | "refused" | null; why: string | null;
  /** Whether it gates (a mandatory combo's run); an advisory one only tells the scheduler what the PR had. */
  mandatory?: boolean;
  /** When its post was last sent (the post's backoff counts from it). */
  sent?: number | null;
  /** What a finished review left unread: the head still passes, said as partial coverage. */
  partial?: string | null;
  /** Whether its post was handed to GitHub (a send not yet settled may still land). */
  claimed?: boolean;
  /** Times its post was sent. */
  tries?: number;
  /** Under an earlier base branch (a retarget since): another change's review, which satisfies nothing on this base. */
  otherBase?: boolean;
  created: number; ended: number | null;
};

type SlotState = "covered" | "running" | "posting" | "post_refused" | "failed" | "missing" | "waiting";
export type Slot = { moment: Moment; combo: Combo; state: SlotState; run?: Run; failures: number };
export type Need = {
  /** The moment this head is reviewed at; null: it stands on the PR's earlier reviews. */
  moment: Moment | null;
  /** Each mandatory review the head waits on, with the state of its newest attempt here. */
  slots: Slot[];
  /** Runs of older heads whose post was sent and not yet settled: it may still land, so its findings may yet gate. */
  holds: Run[];
  /** Push reviews posted on other heads, against the tier's push_rounds. */
  rounds: number;
};

const live = (r: Run) => r.status === "queued" || r.status === "running" || (r.status === "done" && r.posted !== "posted" && r.posted !== "refused");
const good = (r: Run) => r.status === "done" && r.posted === "posted";
const newest = (runs: Run[]) => [...runs].sort((a, b) => b.created - a.created)[0];

/** The state of one owed review at the head, from its attempts there (skipped ones never count). */
function slotOf(moment: Moment, combo: Combo, at: Run[], auto: boolean): Slot {
  const tries = at.filter((r) => r.mandatory !== false && r.moment === moment && sameCombo(r, combo));
  const r = newest(tries);
  const lastGood = Math.max(-Infinity, ...tries.filter(good).map((x) => x.created));
  const failures = tries.filter((x) => x.status === "failed" && x.created > lastGood).length;
  const state: SlotState = !r ? (auto ? "missing" : "waiting")
    : r.status === "queued" || r.status === "running" ? "running"
    : r.status === "failed" ? "failed"
    : r.posted === "posted" ? "covered"
    : r.posted === "refused" ? "post_refused"
    : "posting";
  return { moment, combo, state, ...(r ? { run: r } : {}), failures };
}

/**
 * The head's need. `runs`: the PR's review runs of every head (one-offs left out). `auto`: whether the module reviews this
 * head by itself (false: a draft while drafts are off, or a fork under `forks: manual`); an owed review nobody asked for is
 * then `waiting`, never queued.
 */
export function need(cfg: TierCfg, runs: Run[], head: string, auto: boolean): Need {
  const at = runs.filter((r) => r.head === head && r.status !== "skipped");
  // A head spends a round when its push batch ended with a review posted, under whatever setting it ran (a settings change never
  // gives rounds back): its mandatory reviews if it had any, else all, each one's newest run done (posted, or refused once the head
  // moved). A batch a newer head cut short spends none, nor a carried review (a bare rebase); a skipped run of a reviewer the tier
  // no longer names is not part of it.
  const batches = new Map<string, Run[]>();
  const retired = (r: Run) => r.status === "skipped" && !cfg.on_push.some((c) => sameCombo(c, r));
  for (const r of runs) if (r.head !== head && r.moment === "push" && r.kind !== "carried" && !retired(r)) batches.set(r.head, [...(batches.get(r.head) ?? []), r]);
  const latest = (list: Run[]) => list.filter((r) => !list.some((x) => x !== r && sameCombo(x, r) && x.created > r.created));
  const spent = (list: Run[]) => {
    const batch = latest(list.some((r) => r.mandatory !== false) ? list.filter((r) => r.mandatory !== false) : list);
    return batch.some(good) && batch.every((r) => r.status === "done" && (r.posted === "posted" || r.posted === "refused"));
  };
  const rounds = [...batches.values()].filter(spent).length;
  const holds = runs.filter((r) => r.mandatory !== false && r.head !== head && r.claimed === true && r.status === "done" && r.posted === "pending");
  // The PR has an opening combo when one of its opening reviews was posted at any head, or one is under way at this head. A
  // review of this head under another base branch (a retarget since) reviewed another change and satisfies nothing here, and an
  // advisory review never stands for a combo the tier now makes mandatory.
  const had = (c: Combo) => runs.some((r) => r.moment === "open" && sameCombo(r, c) && !r.otherBase && (!c.mandatory || r.mandatory !== false) && (good(r) || (r.head === head && live(r))));
  const ranHere = (c: Combo) => at.some((r) => r.moment === "open" && sameCombo(r, c));
  const mandatory = (list: Combo[]) => list.filter((c) => c.mandatory);
  // A gated tier decides by its mandatory combos (an advisory one that failed never holds the PR at its opening); an
  // advisory-only tier by all of them.
  const decides = (list: Combo[]) => (gated(cfg) ? mandatory(list) : list);
  const opening = decides(cfg.on_open).filter((c) => !had(c) || ranHere(c));
  if (opening.length) return { moment: "open", slots: mandatory(opening).map((c) => slotOf("open", c, at, auto)), holds, rounds };
  // A head that already has a push review of its own keeps it; another needs a round left.
  const pushedHere = at.some((r) => r.moment === "push");
  const standing = !cfg.on_push.length || (!pushedHere && cfg.push_rounds !== null && rounds >= cfg.push_rounds);
  if (standing) return { moment: null, slots: [], holds, rounds };
  return { moment: "push", slots: mandatory(cfg.on_push).map((c) => slotOf("push", c, at, auto)), holds, rounds };
}

/**
 * The head the PR's newest posted mandatory review covered, whole or in part: `head` itself when one did (a bare base merge's carried
 * review included). Undefined when no such review exists on this base branch. A head can pass while an older one is the last reviewed.
 */
export const reviewedHead = (runs: Run[], head: string): string | undefined => {
  const reviews = runs.filter((r) => r.mandatory !== false && !r.otherBase && good(r));
  return (reviews.find((r) => r.head === head) ?? newest(reviews))?.head;
};

/** The one backoff schedule: 5 minutes, doubling to an hour, for a failed review, a refused post and a thread resolve that did not land. */
const RETRY = { firstMs: 5 * 60_000, maxMs: 60 * 60_000 };
/** The wait after the failure or refusal that `n` earlier ones preceded (0: the first). */
export const backoffMs = (n: number): number => backoff(n, RETRY);
/** The same wait in SQL seconds, over a column that counts the earlier ones. */
export const backoffSecs = (n: string): string => `least(${RETRY.maxMs / 1000}, ${RETRY.firstMs / 1000} * power(2, ${n}))`;

/** How long a sent post waits for its outcome before the marker on the PR decides it. */
export const POST_CONFIRM_MS = 60 * 60_000;
/** The same bound as a SQL interval. */
export const POST_CONFIRM = `${POST_CONFIRM_MS / 60_000} minutes`;

/** How long after a slot's `n`th failure it is tried again: the first at once, then the backoff steps. No cap on tries. */
export const retryAfterMs = (n: number): number => (n <= 1 ? 0 : backoffMs(n - 2));

/** How long after a post's `sends`th send was refused it is sent again: a post never sent goes at once, then the backoff steps from the first send. */
export const postRetryMs = (sends: number): number => (sends < 1 ? 0 : backoffMs(sends - 1));

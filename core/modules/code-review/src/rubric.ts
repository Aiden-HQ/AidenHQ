// The merge rubric: whether a PR may merge at a head, judged against the head's tier. A pure function of the facts the
// module's rows give it, so Task 5's merge rule and the `aidenhq/review` status read one answer. Ported from the legacy
// engine's verdict(): pass once the mandatory reviewers are done and no important finding of a mandatory run is open;
// else wait, naming each reason and how it unblocks. There is no fail: the merge rule asks again.
import type { Tier } from "../recipe/tiers.ts";
import { gated, label, openOnly, sameCombo, type Combo, type TierCfg } from "./config.ts";

/** A post GitHub may have taken though it never said so: never posted again by itself at its head, and it keeps a newer head gated until a review of that head replaces it. */
export const UNCONFIRMED = "GitHub did not confirm the post";
export type Reason = { code: string; text: string; unblock?: string };
export type Run = { id: string; engine: Combo["engine"]; model: string; effort: string; moment: "open" | "push"; head: string; status: "queued" | "running" | "done" | "failed" | "skipped"; posted: "pending" | "posted" | "refused" | null; why: string | null;
  /** What a finished review left unread: the head still passes, said as partial coverage. */
  partial?: string | null; created: number };
export type OpenFinding = { id: string; title: string; path: string; line: number };
export type Facts = {
  /** Whether the repo is in the watch list; an unwatched repo has no review coming, so the gate passes it. */
  watched: boolean;
  /** The watch setting's errors: while it has any, an unwatched repo may be one whose entry was dropped, so the gate waits. */
  configErrors?: string[] | undefined;
  /** The head module state has for the PR: undefined when the PR was never seen. */
  seen?: string | undefined;
  head: string;
  /** The head's tier and its config; undefined while it is unclassified. */
  tier?: { name: Tier; cfg: TierCfg } | undefined;
  /** Pushed heads of this PR that got an on_push review round. */
  rounds: number;
  /** Every mandatory run of the PR, any head. */
  runs: Run[];
  /** Important findings still open that a mandatory, posted run found. */
  open: OpenFinding[];
};
/** A failed mandatory run's whole cause: the status description is capped at 140 characters, so it is said on the PR instead. */
export type FailureCause = { run: string; label: string; head: string; why: string };
export type Verdict = { verdict: "pass" | "wait"; reasons: Reason[]; requires_review: boolean; tier?: Tier; open_important: number; partial?: true; causes?: FailureCause[] };

/** A run its model call was refused by the install's spend limit (the gateway's words). */
const SPEND_LIMIT = /spend limit (?:was )?reached|spend cap reached|cap_reached/i;

export const capped = (cfg: Pick<TierCfg, "push_rounds">, rounds: number) => cfg.push_rounds !== null && rounds >= cfg.push_rounds;
/** The PR's later heads are gated by the opening review and the findings still open: no mandatory on_push, or the rounds are used up. */
export const openOnlyPr = (cfg: TierCfg, rounds: number) => openOnly(cfg) || (gated(cfg) && capped(cfg, rounds));

const comboKey = (r: Pick<Run, "engine" | "model" | "effort">) => `${r.engine}|${r.model}|${r.effort}`;
/** A settled clean attempt; on two attempts created in one transaction (the same millisecond) it ranks below the rest, so a tie keeps the gate closed rather than passing on a failed run's twin. */
const clean = (r: Run) => r.status === "done" && r.posted === "posted";
const newestCombo = (runs: Run[]) => {
  const seen = new Set<string>();
  return [...runs].sort((x, y) => y.created - x.created || Number(clean(x)) - Number(clean(y))).filter((r) => !seen.has(comboKey(r)) && !!seen.add(comboKey(r)));
};

/**
 * What a head's verdict waits on: each mandatory reviewer's newest attempt at the head (any moment), and the opening review
 * of every mandatory opening combo (the PR's first, at any head, which stands for later heads when the opening review is all
 * the PR gets). An opening combo the PR never had is `missing`: the subscriber queues it.
 */
export function waitsOn(cfg: TierCfg, rounds: number, runs: Run[], head: string): { runs: Run[]; missing: Combo[] } {
  const opening = cfg.on_open.filter((c) => c.mandatory);
  const standing = openOnlyPr(cfg, rounds);
  // The newest attempt of each combo first, so dropping a retired one cannot resurrect an older attempt of it.
  // A failed or refused run of a combo the tier no longer names (a model the settings or a release replaced) is no
  // reviewer to wait on once every mandatory reviewer of that moment has tried this head, or the tier names none any
  // more: until then it keeps the head waiting, so the tick queues the replacement instead of letting a spent push round
  // stand on an unreviewed head. Another reviewer already there is no replacement for the one that retired.
  const named = (r: Run) => [...cfg.on_open, ...cfg.on_push].some((c) => sameCombo(r, c));
  const settled = (r: Run) => r.status === "failed" || (r.status === "done" && r.posted === "refused");
  const wanted = (moment: Run["moment"]) => (moment === "open" ? cfg.on_open : cfg.on_push).filter((c) => c.mandatory);
  const replaced = (r: Run) => {
    const combos = wanted(r.moment);
    return !combos.length || combos.every((c) => runs.some((x) => x.head === head && x.moment === r.moment && sameCombo(x, c)));
  };
  // A later attempt at the head decides over an earlier one whichever moment it ran at: an opening combo does not outrank a push.
  const atHead = newestCombo(runs.filter((r) => r.head === head)).filter((r) => !settled(r) || named(r) || !replaced(r));
  // An opening review whose post GitHub refused at an earlier head was never seen: it is missing, and is queued again at this head.
  const open = opening.map((c) => {
    const r = newestCombo(runs.filter((x) => x.moment === "open" && sameCombo(x, c)))[0];
    return { c, r: r && r.posted === "refused" && r.head !== head ? undefined : r };
  });
  // An opening review still running or being posted holds the head even when push rounds remain: its findings gate once posted.
  const unsettled = (r: Run) => r.status === "queued" || r.status === "running" || (r.status === "done" && r.posted !== "posted");
  // An unconfirmed push review at an older head may have landed its findings: the newer head holds until a review of its own
  // replaces it, where the opening review alone would stand for the head.
  const unconfirmed = (r: Run) => r.moment === "push" && r.status === "done" && r.posted === "refused" && r.why === UNCONFIRMED;
  // A newer attempt of the same combo at the same head decides it; an opening review the older head kept alive still holds this one until it posts.
  const newerAtHead = (r: Run) => atHead.some((n) => n.head === r.head && sameCombo(n, r) && n.created > r.created);
  const kept = open.flatMap((o) => (o.r && (standing || unsettled(o.r)) && !newerAtHead(o.r) ? [o.r] : []));
  // Any review of an earlier head still running or being posted holds the head too; one GitHub refused holds nothing, as it is said on that head.
  const holding = newestCombo(runs.filter((r) => r.head !== head && ((unsettled(r) && r.posted !== "refused") || (unconfirmed(r) && named(r) && !atHead.some((n) => sameCombo(n, r))))));
  const out = [...atHead, ...kept.filter((r) => !atHead.includes(r)), ...holding.filter((r) => !atHead.includes(r) && !kept.includes(r))];
  // Without a standing opening review, the opening combos count only where they ran (at this head) or never ran at all.
  return { runs: out, missing: open.filter((o) => !o.r).map((o) => o.c) };
}

const short = (sha: string) => sha.slice(0, 7);

export function verdict(f: Facts): Verdict {
  const causes: FailureCause[] = [];
  const wait = (reasons: Reason[], requires_review = true): Verdict => ({ verdict: "wait", reasons, requires_review, ...(f.tier ? { tier: f.tier.name } : {}), open_important: f.open.length, ...(causes.length ? { causes } : {}) });
  if (!f.watched) {
    if (!f.configErrors?.length) return { verdict: "pass", reasons: [], requires_review: false, open_important: 0 };
    return wait([{ code: "config", text: `settings.code_review has errors, so this repo may be a watched one whose entry was dropped: ${f.configErrors.join("; ").slice(0, 300)}`, unblock: "fix settings.code_review" }], false);
  }
  // Until the head is seen and classified nothing is known of it: these answers carry no tier.
  const bare = (r: Reason[]): Verdict => ({ verdict: "wait", reasons: r, requires_review: true, open_important: f.open.length });
  if (f.seen === undefined) return bare([{ code: "not_started", text: "code review hasn't seen this pull request yet", unblock: "it starts by itself within a minute or two" }]);
  if (f.seen !== f.head) return bare([{ code: "moved", text: `code review sees the pull request at ${short(f.seen)}, not ${short(f.head)}: the newer head is being reviewed`, unblock: "it resumes by itself once the head is reviewed" }]);
  if (!f.tier) return bare([{ code: "not_started", text: `classifying: the risk tier of ${short(f.head)} isn't read yet`, unblock: "it resumes by itself within a minute or two" }]);
  const { cfg } = f.tier;
  const reasons: Reason[] = [];
  const findings = () => reasons.push({
    code: "findings",
    text: `${f.open.length} important finding${f.open.length === 1 ? "" : "s"} open: ${f.open.slice(0, 10).map((o) => `${o.title.slice(0, 80)} (${o.path}:${o.line}, id ${o.id})`).join("; ")}${f.open.length > 10 ? "; …" : ""}`,
    unblock: "fix and push (the next review rechecks each), or record each outcome with code_review_resolve ({ repo, number, id, word: fixed, disputed, by design or won't fix, reason }); the owner may also dismiss it",
  });
  // A tier no mandatory combo gates asks for no review, only what earlier mandatory runs left open.
  if (!gated(cfg)) {
    if (f.open.length) findings();
    return reasons.length ? wait(reasons, false) : { verdict: "pass", reasons: [], requires_review: false, tier: f.tier.name, open_important: 0 };
  }
  const { runs, missing } = waitsOn(cfg, f.rounds, f.runs, f.head);
  for (const c of missing) reasons.push({ code: "not_started", text: `the opening review by ${c.engine} · ${c.model} hasn't started`, unblock: "it starts by itself within a minute or two" });
  if (!runs.length && !missing.length) reasons.push({ code: "not_started", text: `the review of ${short(f.head)} hasn't started`, unblock: "it starts by itself within a minute or two" });
  const caused = (r: Run) => causes.push({ run: r.id, label: label(r), head: r.head, why: r.why ?? "" });
  for (const r of runs) {
    const spend = SPEND_LIMIT.test(r.why ?? "");
    if (r.status === "queued" || r.status === "running") {
      if (spend) {
        reasons.push({ code: "spend_limit", text: `install spend limit reached: the mandatory review of ${short(r.head)} can't run`, unblock: "raise the spend limit in Settings, or wait for it to reset" });
      } else reasons.push({ code: "running", text: `the mandatory review of ${short(r.head)} is ${r.status}`, unblock: "it resumes by itself when the review finishes" });
    } else if (r.status === "done" && r.posted !== "posted") {
      if (r.posted === "refused") {
        reasons.push({ code: "not_posted", text: `the mandatory review of ${short(r.head)} finished but wasn't posted (${(r.why ?? "refused").slice(0, 200)})`, unblock: "it runs again by itself; `aiden review` on the pull request runs it now" });
      } else reasons.push({ code: "running", text: `the mandatory review of ${short(r.head)} is being posted to GitHub`, unblock: "it resumes by itself once the post lands" });
    } else if (r.status === "failed") {
      reasons.push({ code: "failed", text: `the mandatory review of ${short(r.head)} failed (${(r.why ?? "").slice(0, 200)})`, unblock: "it runs again by itself, sooner after a first failure and then less often; `aiden review` on the pull request runs it now" });
      caused(r);
    } else if (r.status === "skipped") {
      reasons.push({ code: "not_reviewed", text: `${short(r.head)} hasn't been reviewed by every mandatory reviewer (${(r.why ?? "").slice(0, 200)})`, unblock: "it runs again by itself at the current head; on a manual fork, `aiden review` on the pull request runs it now" });
    }
  }
  if (f.open.length) findings();
  // Partial coverage is said, never waited on (legacy finalOf): never presented as clean.
  return reasons.length ? wait(reasons) : { verdict: "pass", reasons: [], requires_review: true, tier: f.tier.name, open_important: 0, ...(runs.some((r) => r.partial) ? { partial: true as const } : {}) };
}

/** The reasons that fail the head's status: each needs an action before it can merge. The others wait (pending). */
const FAILING = new Set(["failed", "not_posted", "spend_limit", "not_reviewed"]);
export type Status = { state: "pending" | "success" | "failure"; description: string };

/**
 * The head's `aidenhq/review` commit status, from its verdict: success once it passes, failure with what is open or what cannot
 * run, pending while a review is still to come. Undefined while nothing is known (unwatched, not seen, tier unread): nothing is
 * written for a head that is not final.
 */
export function statusOf(v: Verdict): Status | undefined {
  if (v.verdict === "pass") return { state: "success", description: !v.requires_review ? "code review not required for this change" : v.partial ? "code review passed, with partial coverage" : "code review passed" };
  const codes = v.reasons.map((r) => r.code);
  if (codes.some((c) => c === "config" || c === "moved") || (!v.tier && codes.includes("not_started"))) return undefined;
  if (codes.includes("findings")) return { state: "failure", description: `${v.open_important} important finding${v.open_important === 1 ? "" : "s"} open` };
  const failing = v.reasons.find((r) => FAILING.has(r.code));
  if (failing) return { state: "failure", description: failing.text.slice(0, 140) };
  return { state: "pending", description: "code review is running" };
}

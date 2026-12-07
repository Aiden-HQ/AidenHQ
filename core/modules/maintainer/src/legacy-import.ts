// The Maintainer's cutover import (phase 8 Task 7): its legacy state.json holds two strings. `maintainer_issues` is the
// watcher's state; of it the new module keeps what it cannot rebuild from the feed: the trusted needs-decision issues
// (`decisions`) and the last day's triage runs (`triage_runs`, which the per-author cap counts). `maintainer_prs` is the
// legacy quiet-PR state, which Ship's own import has no place for either.
import { legacyImport, z, type LegacyResult } from "@aidenhq/core-sdk";

export const MAINTAINER_STATE = "data/modules/maintainer/maintainer/state.json";

const Run = z.object({ at: z.number(), author: z.string(), issue: z.number().int().min(1).optional(), reject_labels: z.array(z.string()).optional(), closed_reject: z.boolean().optional(), answered: z.boolean().optional() });
const Repo = z.object({
  decisions: z.array(z.number().int().min(1)).optional(),
  recent: z.array(z.unknown()).optional(),
  answers: z.array(z.object({ number: z.number().int().min(1), comment: z.number() })).optional(),
});
const Issues = z.object({ repos: z.record(z.string(), Repo).default({}) });
const State = z.object({ maintainer_issues: z.string().optional() });

export default legacyImport("maintainer", async (run) => {
  const text = run.file(MAINTAINER_STATE);
  const raw = text ? State.parse(JSON.parse(text)).maintainer_issues : undefined;
  const repos = raw ? Issues.parse(JSON.parse(raw)).repos : {};
  const counts = { decisions: 0, triage_runs: 0 };
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  for (const [repo, st] of Object.entries(repos)) {
    for (const number of st.decisions ?? []) {
      await run.db.query("insert into decisions (repo, number) values ($1, $2) on conflict do nothing", [repo, number]);
      counts.decisions++;
    }
    // A run an older build kept without its issue cannot be keyed: only the cap's count would use it, and it is at most a day old.
    for (const x of st.recent ?? []) {
      const r = Run.safeParse(x);
      if (!r.success || r.data.issue === undefined) continue;
      await run.db.query(
        "insert into triage_runs (repo, number, author, at, reject_labels, closed_reject, answered) values ($1, $2, $3, to_timestamp($4::float8 / 1000), $5, $6, $7) on conflict do nothing",
        [repo, r.data.issue, r.data.author, r.data.at, r.data.reject_labels ?? [], r.data.closed_reject ?? false, r.data.answered ?? false],
      );
      counts.triage_runs++;
    }
    // A trusted member's decision comment whose task was still owed: the new module files only on a new event.
    for (const a of st.answers ?? []) obligations.push({ legacyRef: `${repo}#${a.number}`, key: `answer:${repo}#${a.number}:${a.comment}`, state: "answer", file: MAINTAINER_STATE });
  }
  return {
    counts,
    obligations,
    dropped: [
      { table: "maintainer_issues.sets", why: "fired, built, noted, triaged, held and unsure: the filed tasks keep their markers and the new module reads the feed and the repos' labels afresh, so a report is never filed twice; held and unsure issues are re-judged by the daily triage" },
      { table: "maintainer_issues.feed", why: "the legacy log cursor, attempts and skipped events: the new module has its own feed position" },
      { table: "maintainer_prs", why: "the legacy quiet-PR nudges are keyed by number alone, and Ship's watch needs each PR's author and draft state to see author activity; it watches PRs from its own events, so a PR nudged before the cutover is nudged afresh once quiet" },
    ],
  };
});

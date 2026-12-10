// Code review's cutover import: the legacy engine's store (code-review.sqlite) holds every PR it watched, its review runs and
// their findings. What the gate reads on a PR still open is carried, so the cutover neither reviews a head again nor loses an
// answer: the PR's row with the tier legacy read at its head, its runs (the opening review, the push rounds spent) and every
// finding with its outcome (a closed one stays closed when a later review reports it again). A closed PR is history.
import { legacyImport, tally, z, type LegacyResult } from "@aidenhq/core-sdk";
import { authorKind } from "../recipe/tiers.ts";

export const CODE_REVIEW_DB = "data/modules/code-review/reviews/code-review.sqlite";

const ENGINES = new Set(["codex", "claude-code", "codegenie", "codex-native"]);
const KINDS = new Set(["auto", "command", "oneoff"]);
const TIERS = new Set(["skip", "trivial", "standard", "sensitive"]);
const SHA = /^[0-9a-f]{40}$/;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const opt = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const iso = (v: unknown): string | null => (typeof v === "number" && Number.isFinite(v) ? new Date(v).toISOString() : typeof v === "string" && v ? v : null);
const Obj = z.record(z.string(), z.unknown()).catch({});
const json = (v: unknown): Record<string, unknown> => {
  try {
    return Obj.parse(JSON.parse(str(v)));
  } catch {
    return {};
  }
};

type Run = { id: string; status: "queued" | "done" | "failed"; posted: "posted" | "refused" | null; kind: string; why?: string };

/**
 * A legacy run as the core records it, or why it is not carried. A skipped run is not carried: the core counts any opening run as
 * the PR's opening review, where legacy counted only a finished one, so a skipped one would stand for a review that never ran. A
 * run still to do at the PR's head is queued again under a new id (the core posts only a review it recorded from a verified receipt,
 * as its migration 0003 does for its own), so the findings of a review legacy never posted never gate through its replacement. A
 * finished push review whose post legacy had not made at an older head stands as refused there: it holds nothing, the head's own
 * review replaces it, and like any review that never posted it spends no push round. Any other review still to run or post at an older
 * head is not carried.
 */
function runOf(r: Record<string, unknown>, head: string): Run | { skip: string } {
  const id = str(r.id);
  if (!KINDS.has(str(r.kind))) return { skip: `kind ${str(r.kind)}` };
  if (!ENGINES.has(str(r.engine))) return { skip: `engine ${str(r.engine)}` };
  const status = str(r.status), posted = str(r.posted);
  if (status === "skipped") return { skip: "skipped" };
  const unposted = status === "done" && posted !== "posted" && posted !== "carried" && posted !== "refused";
  if (str(r.head) === head && (status === "queued" || status === "running" || unposted)) return { id: `${id}-again`, status: "queued", posted: null, kind: str(r.kind) };
  if (status === "queued" || status === "running") return { skip: "unfinished at an older head" };
  if (unposted && str(r.moment) === "push") return { id, status: "done", posted: "refused", kind: str(r.kind), why: "the cutover stopped its post: the review of the PR's head replaces it" };
  if (unposted) return { skip: "unposted at an older head" };
  if (status === "done") return { id, status: "done", posted: posted === "refused" ? "refused" : "posted", kind: posted === "carried" ? "carried" : str(r.kind) };
  if (status === "failed") return { id, status: "failed", posted: posted === "refused" ? "refused" : null, kind: str(r.kind) };
  return { skip: `status ${status}` };
}

export default legacyImport("code-review", async (run) => {
  const src = run.store(CODE_REVIEW_DB);
  if (!src) return { counts: {} };
  const t = tally();
  const skipped: Record<string, number> = {};
  const prs = src.rows("select * from prs where open = 1");
  t.read("prs", prs.length);
  const agent = (by: string) => {
    const m = /^agent:(.+)$/.exec(by);
    const id = m?.[1] ? run.idmap.agents[m[1]] : undefined;
    return id ? `agent:${id}` : by;
  };
  await run.db.tx(async (q) => {
    for (const p of prs) {
      const repo = str(p.repo).toLowerCase(), number = Number(p.number), head = str(p.head);
      // The inputs legacy classified the head with: the tier stands at that head under the same rules' hash and author kind,
      // else it is left stale for the tick to re-read.
      const cls = json(p.cls);
      const kind = authorKind(str(p.author), str(cls.association), false, Number(p.fork) === 1);
      // Only a tier the legacy classifier read under this same kind can stand for the row the core will read.
      const tier = TIERS.has(str(p.tier)) && str(cls.head) === head && str(cls.author) === kind ? str(p.tier) : null;
      const config = opt(cls.config);
      await q.query(
        `insert into prs (repo, number, head, base_ref, draft, fork, author, association, own, open, merged, tier, tier_rule, tier_why, tier_head, tier_config, base_sha, intent, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, false, true, false, $9, $10, $11, $12, $13, $14, $15, coalesce($16::timestamptz, now())) on conflict (repo, number) do nothing`,
        [repo, number, head, str(cls.ref), Number(p.draft) === 1, Number(p.fork) === 1, str(p.author), str(cls.association), tier, tier ? (p.rule ?? null) : null, tier ? opt(p.why) : null, head, tier ? config && `${config}:${kind}` : null, SHA.test(str(p.base)) ? str(p.base) : null, opt(p.title), iso(p.updated)],
      );
      // Every imported open PR is reconciled once by the work pass (its tier read, what it owes queued).
      await q.query("insert into due (repo, number) values ($1, $2) on conflict do nothing", [repo, number]);
      t.carried("prs");
      const carried = new Set<string>();
      // Legacy spent a push round only on an automatic push batch whose runs all finished. Its other push runs are carried as
      // `carried` (standing reviews that spent no round); a batch's review that never posted spends none in the core either.
      const spent = new Set(src.rows(
        `select r.id from runs r join reviews v on v.run = r.id where r.repo = ? and r.number = ? and r.kind = 'auto' and r.moment = 'push' and r.status in ('done', 'failed')
         and not exists (select 1 from runs q where q.repo = r.repo and q.number = r.number and q.batch = r.batch and q.status not in ('done', 'failed'))`,
        str(p.repo), number,
      ).map((r) => str(r.id)));
      const runs = src.rows("select * from runs where repo = ? and number = ? and target = 'pr' order by created", str(p.repo), number);
      t.read("runs", runs.length);
      for (const r of runs) {
        const ran = runOf(r, head);
        const m = "skip" in ran || ran.kind !== "auto" || str(r.moment) !== "push" || ran.status === "queued" || spent.has(str(r.id)) ? ran : { ...ran, kind: "carried" };
        if ("skip" in m) {
          skipped[m.skip] = (skipped[m.skip] ?? 0) + 1;
          t.skipped("runs", m.skip);
          continue;
        }
        // Partial coverage is said with the run, as the core keeps it (legacy `complete` = 0, its words in the review's coverage).
        const coverage = Number(r.complete) === 0 && m.status === "done" ? json(src.rows("select json from reviews where run = ?", m.id)[0]?.json).coverage : undefined;
        const partial = coverage === undefined ? null : str(Obj.parse(coverage).incomplete) || "part of the change was not read";
        await q.query(
          `insert into runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, why, posted, partial, created_at, started_at, ended_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) on conflict (id) do nothing`,
          [m.id, repo, number, str(r.head), str(r.moment) === "push" ? "push" : "open", m.kind, str(r.engine), str(r.model), str(r.effort), Number(r.mandatory) === 1, m.status, m.status === "queued" ? null : (m.why ?? opt(r.why))?.slice(0, 500) ?? null, m.posted, partial?.slice(0, 500) ?? null, iso(r.created) ?? new Date(0).toISOString(), m.status === "queued" ? null : iso(r.started), m.status === "queued" ? null : iso(r.ended)],
        );
        t.carried("runs");
        // A finding comes only from a review legacy posted (as its gate read it): a run queued again reviews afresh, and an unposted
        // copy never reopens what a posted review's finding closed.
        if (m.status === "done" && m.posted === "posted") carried.add(str(r.id));
      }
      // One finding per id, from the run legacy's gate read it by: a mandatory, posted run's report first (an important one first),
      // then the newest. Open while any of its reports is open (legacy's own reading); else the outcome and the answer it closed with.
      const rows = src.rows(
        `select f.*, x.mandatory, x.posted, f.rowid as seq from findings f join runs x on x.id = f.run where f.repo = ? and f.number = ?
         order by f.id, (x.mandatory = 1 and x.posted = 'posted') desc, case f.severity when 'important' then 0 when 'nit' then 1 else 2 end, f.rowid desc`,
        str(p.repo), number,
      );
      const byId = new Map<string, Record<string, unknown>[]>();
      t.read("findings", rows.length);
      for (const f of rows) {
        if (carried.has(str(f.run))) byId.set(str(f.id), [...(byId.get(str(f.id)) ?? []), f]);
        else t.skipped("findings", "from a review legacy did not post");
      }
      for (const [id, all] of byId) {
        const f = all[0];
        if (!f) continue;
        // One finding per id: its other reports are read into it (open while any is open).
        t.skipped("findings", "another report of the same finding", all.length - 1);
        const open = all.some((x) => x.outcome !== "fixed" && x.outcome !== "dismissed");
        const outcome = open ? null : str(f.outcome);
        // The answer: the claim it was closed with ("disputed: …"), else the newest disposition's words; who gave it.
        const said = src.rows("select state, reason, by, at from dispositions where repo = ? and number = ? and finding = ? order by at desc limit 1", str(p.repo), number, id)[0];
        const claim = all.map((x) => opt(x.claim)).find((c) => c !== null) ?? null;
        const reason = outcome ? (claim ?? (said ? `${str(said.state)}: ${str(said.reason)}` : null)) : null;
        await q.query(
          `insert into findings (repo, number, id, run, severity, path, line, title, why, evidence, outcome, outcome_reason, outcome_by, outcome_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) on conflict (repo, number, id) do nothing`,
          [repo, number, id, str(f.run), ["important", "nit", "pre_existing"].includes(str(f.severity)) ? str(f.severity) : "nit", str(f.path), Number(f.line) || 0, str(f.title).slice(0, 300), opt(f.why), opt(f.evidence), outcome, reason?.slice(0, 1500) ?? null, outcome && said ? agent(str(said.by)).slice(0, 100) : null, outcome ? iso(f.outcome_at) : null],
        );
        // The gate reads a finding's posted evidence from its run's report (state.ts openImportant).
        await q.query("insert into run_findings (run, id, severity, path, line, title, why, evidence) select run, id, severity, path, line, title, why, evidence from findings where repo = $1 and number = $2 and id = $3 on conflict do nothing", [repo, number, id]);
        t.carried("findings");
      }
    }
  });
  const count = (sql: string) => Number(src.rows(sql)[0]?.n ?? 0);
  const dropped: NonNullable<LegacyResult["dropped"]> = [
    { table: "prs, runs, findings, reviews, dispositions, comments, covered", why: "closed pull requests: history; a PR reopened after the cutover is reviewed afresh" },
    { table: "runs (target tree), batches, area_seen, setups, askers", why: "repository reviews (audits) and their one-off reports: history; a new audit reads the repository whole" },
    { table: "reviews, dispositions", why: "each review's report and each answer's log on an open PR: the core keeps the findings with their outcome and the answer they closed with" },
    { table: "statuses", why: "the aidenhq/review status legacy last wrote per commit: GitHub keeps it, and the core writes a head's status again from its own verdict on the PR's next event" },
    { table: "prs.patch_head, prs.mode, prs.focus, prs.handled, prs.noted, prs.ack", why: "the legacy engine's own bookkeeping (tier comment, acknowledgements, rebase fingerprint): a push that only merges the base right after the cutover is reviewed as a push" },
    { table: "seen, cursors, due, comments, cutoffs", why: "comment and feed bookkeeping: the core reads `aiden review` from the event log, and a PR open at a repo's first look is reviewed from the feed's first snapshot of it (`github.pr_state`)" },
    { table: "replies", why: "legacy's queued GitHub replies to answered findings: the core posts each answer's reply as its own signed post" },
    { table: "judges", why: "unused" },
  ];
  for (const [why, n] of Object.entries(skipped)) dropped.push({ table: "runs", why: `${n} run(s) on open PRs not carried (${why})` });
  const unsent = count("select count(*) n from statuses where want is not null and (sent is null or sent <> want)");
  if (unsent) dropped.push({ table: "statuses", why: `${unsent} status write(s) legacy had not sent: the core writes each on its PR's next event` });
  const replies = count("select count(*) n from replies");
  if (replies) dropped.push({ table: "replies", why: `${replies} reply(ies) to answered findings not yet posted on GitHub` });
  const due = count("select count(*) n from due");
  if (due) dropped.push({ table: "due", why: `${due} \`aiden review\` comment(s) not yet handled: say it again on the PR` });
  const asked = count("select count(*) n from askers where text is not null and (sent is null or sent <> pending)");
  if (asked) dropped.push({ table: "askers", why: `${asked} one-off review summary(ies) not yet sent to their asker` });
  return { counts: t.counts, dropped };
});

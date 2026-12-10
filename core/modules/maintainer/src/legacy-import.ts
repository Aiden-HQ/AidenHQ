// The Maintainer's cutover import: the legacy service's state.json holds, per repo, the issues whose fix and build tasks were
// filed (`fired`, `built`: the new Maintainer finds an open task itself, so these are counted, not kept), the triaged issues
// (each kept as looked at on the import, so the daily sweep triages it again only once it changes) and the last day's triage
// runs (the per-author cap), and the trusted needs-decision issues. The rest is bookkeeping of the legacy watcher (feed
// cursors, held issues, a log-only `noted` set) or belongs to another module (the quiet-PR nudges are Ship's).
import { legacyImport, tally, z, type LegacyResult } from "@aidenhq/core-sdk";

export const MAINTAINER_STATE = "data/modules/maintainer/maintainer/state.json";
const Numbers = z.array(z.number().int().positive()).catch([]);
const Recent = z.object({ at: z.number(), author: z.string(), issue: z.number().int().positive().optional(), reject_labels: z.array(z.string()).optional(), closed_reject: z.boolean().optional(), answered: z.boolean().optional() });
const Repo = z.object({ fired: Numbers, built: Numbers, decisions: Numbers, triaged: Numbers, recent: z.array(Recent).catch([]), held: z.array(z.unknown()).catch([]), unsure: Numbers });
// The state's two values are JSON strings (a key-value store's values).
const Json = z.string().transform((t, ctx) => {
  try {
    return JSON.parse(t) as unknown;
  } catch {
    ctx.addIssue({ code: "custom", message: "not JSON" });
    return z.NEVER;
  }
});
const State = z.object({ maintainer_issues: Json.pipe(z.object({ repos: z.record(z.string(), z.unknown()).default({}) })).optional(), maintainer_prs: z.string().optional() });

// GitHub's own timestamp form (no milliseconds), which `seen.updated_at` compares as text.
const IMPORTED_AT = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

export default legacyImport("maintainer", async (run) => {
  const text = run.file(MAINTAINER_STATE);
  const t = tally();
  if (!text) return { counts: t.counts };
  const state = State.parse(JSON.parse(text));
  let heldIssues = 0;
  let unsure = 0;
  let orphanRuns = 0;
  let malformed = 0;
  await run.db.tx(async (q) => {
    for (const [name, raw] of Object.entries(state.maintainer_issues?.repos ?? {})) {
      const parsed = Repo.safeParse(raw ?? {});
      t.read("repos", 1);
      if (!parsed.success) {
        t.skipped("repos", "not in the legacy shape");
        malformed++;
        continue;
      }
      const repo = name.toLowerCase();
      const r = parsed.data;
      t.carried("repos");
      heldIssues += r.held.length;
      unsure += r.unsure.length;
      t.read("held", r.held.length);
      t.skipped("held", "waiting on a freed triage slot: the new Maintainer holds none", r.held.length);
      t.read("unsure", r.unsure.length);
      t.skipped("unsure", "its needs-decision label is read again at its next event", r.unsure.length);
      t.read("filed", r.fired.length + r.built.length);
      t.skipped("filed", "the new Maintainer finds the open task on an issue itself; a labelled issue with none is filed again by the daily sweep", r.fired.length + r.built.length);
      t.read("decisions", r.decisions.length);
      for (const num of r.decisions) {
        await q.query("insert into decisions (repo, number) values ($1, $2) on conflict do nothing", [repo, num]);
        t.carried("decisions");
      }
      // The last day's runs carry their author and verdict (the cap counts them); a triaged issue with no run is settled long ago: it
      // is looked at as of the import, so the sweep triages it again only once it changes, and it counts against nobody.
      const runs = new Map<number, z.infer<typeof Recent>>();
      t.read("recent", r.recent.length);
      for (const x of r.recent) {
        if (!x.issue) {
          orphanRuns++;
          t.skipped("recent", "no issue number to key it by");
          continue;
        }
        if (runs.has(x.issue)) t.skipped("recent", "an earlier run of the same issue (the last one is kept)");
        runs.set(x.issue, x);
      }
      for (const [num, x] of runs) {
        await q.query("insert into triage_runs (repo, number, author, at, reject_labels, closed_reject, answered) values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing", [repo, num, x.author.toLowerCase(), new Date(x.at).toISOString(), (x.reject_labels ?? []).map((l) => l.toLowerCase()), x.closed_reject === true, x.answered === true]);
        t.carried("recent");
      }
      const settled = r.triaged.filter((i) => !runs.has(i));
      t.read("triaged", r.triaged.length);
      t.carried("triaged", r.triaged.length - settled.length);
      for (const num of settled) {
        await q.query("insert into seen (repo, number, updated_at) values ($1, $2, $3) on conflict do nothing", [repo, num, IMPORTED_AT]);
        t.carried("triaged");
      }
    }
  });
  const dropped: NonNullable<LegacyResult["dropped"]> = [
    { table: "feed", why: "the legacy event cursors: the new core keeps its own reader position, and the daily run covers what the cut-over missed" },
    { table: "repos.cursor, repos.triage_cursor, repos.noted, repos.featured", why: "feed bookkeeping and a log-only set of untrusted-label notes: nothing reads them" },
    { table: "maintainer_prs", why: "quiet-PR nudges belong to Ship's watch (another module's schema, which an import cannot write); Ship tracks a PR from its next event" },
  ];
  if (heldIssues) dropped.push({ table: "repos.held", why: `${heldIssues} issue(s) waiting on a freed triage slot: the new Maintainer holds none. Where triage is "new+backlog" the daily run triages them; where it is "new" they stay untriaged until a person labels them` });
  if (unsure) dropped.push({ table: "repos.unsure", why: `${unsure} issue(s) whose needs-decision label was never read: the label is read again when its next event arrives` });
  if (orphanRuns) dropped.push({ table: "repos.recent", why: `${orphanRuns} triage run(s) with no issue number cannot be keyed; they only counted toward today's per-author cap` });
  if (malformed) dropped.push({ table: "repos", why: `${malformed} repo entr${malformed === 1 ? "y" : "ies"} not in the legacy shape` });
  return { counts: t.counts, dropped };
});

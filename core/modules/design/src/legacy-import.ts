// Design's cutover import: the legacy service's design.sqlite keeps its review runs (each with its report) and the issues a pass
// filed per app and marker. Both carry: a run's report stays readable on the UI testing page, and the issue notes keep a pass from
// filing the same issue twice.
import { legacyImport } from "@aidenhq/core-sdk";

export const DESIGN_DB = "data/modules/design/evidence/design.sqlite";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const opt = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const report = (v: unknown): string | null => {
  try {
    return typeof v === "string" && v ? JSON.stringify(JSON.parse(v)) : null;
  } catch {
    return null;
  }
};

export default legacyImport("design", async (run) => {
  const src = run.store(DESIGN_DB);
  if (!src) return { counts: {} };
  const runs = src.rows("select * from runs");
  const issues = src.rows("select app, repo, marker, number from issues");
  await run.db.tx(async (q) => {
    for (const r of runs) {
      // A run still going when legacy stopped has nobody to finish it: it is carried as stopped, and frees its app's pass slot.
      const live = r.status === "running";
      await q.query(
        `insert into runs (id, target, kind, app, task, agent, model, status, started, ended, cost_usd, report, depth, mode, trigger, why, slot)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, null) on conflict (id) do nothing`,
        [
          str(r.id), str(r.target), ["review", "scan", "pass"].includes(str(r.kind)) ? str(r.kind) : "review", opt(r.app),
          opt(r.task) ? (run.idmap.tasks[str(r.task)] ?? null) : null, run.idmap.agents[str(r.agent)] ?? "", str(r.model),
          live ? "stopped" : str(r.status), str(r.started) || new Date(0).toISOString(), live ? new Date().toISOString() : opt(r.ended),
          typeof r.cost_usd === "number" ? r.cost_usd : null, report(r.report), opt(r.depth), opt(r.mode), opt(r.trigger),
          live ? "stopped by the cutover" : opt(r.why),
        ],
      );
    }
    for (const i of issues) await q.query("insert into issues (app, repo, marker, number) values ($1, $2, $3, $4) on conflict do nothing", [str(i.app), str(i.repo), str(i.marker), Number(i.number)]);
  });
  const owed = Number(src.rows("select count(*) n from deploys where owed = 1")[0]?.n ?? 0);
  return {
    counts: { runs: { read: runs.length, carried: runs.length }, issues: { read: issues.length, carried: issues.length } },
    dropped: [
      { table: "runs evidence files", why: "each run's screenshots and notes beside the store (evidence/<run>/): the stage copy carries SQLite and state files only, so a carried run keeps its report and loses its files" },
      { table: "runs.source, runs.stopping", why: "the legacy pass loop's own bookkeeping" },
      { table: "deploys", why: `which deploy events a pass already answered: the core answers each deploy event once by its position${owed ? `; ${owed} deploy pass(es) legacy still owed are not run` : ""}` },
    ],
  };
});

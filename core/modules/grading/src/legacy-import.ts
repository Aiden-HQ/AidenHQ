// Grading's cutover import: the legacy grader kept one rubric per task (grades.sqlite `rubrics`) and, once it checked the task's
// report, whether every criterion was met. Each checked task carries as its grade, so the task drawer keeps its line.
import { legacyImport } from "@aidenhq/core-sdk";

export const GRADES_DB = "data/modules/grading/grades/grades.sqlite";

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The sentence a grade rests on: legacy's own reason, else the first unmet criterion's, else that every criterion was met. */
function reasonOf(r: Record<string, unknown>, met: boolean): string {
  let criteria: { met?: unknown; reason?: unknown }[] = [];
  try {
    const c: unknown = JSON.parse(str(r.criteria));
    if (Array.isArray(c)) criteria = c.filter((x): x is { met?: unknown; reason?: unknown } => typeof x === "object" && x !== null);
  } catch {
    // A criteria list that isn't JSON says nothing: the default sentence stands.
  }
  const unmet = criteria.find((c) => c.met === "no");
  const text = str(r.reason).trim() || (!met && typeof unmet?.reason === "string" ? unmet.reason.trim() : "") || (met ? `All ${criteria.length || "the"} criteria were met.` : "A criterion was not met.");
  return text.slice(0, 500);
}

export default legacyImport("grading", async (run) => {
  const src = run.store(GRADES_DB);
  if (!src) return { counts: {} };
  let grades = 0, unmapped = 0;
  const grader = run.idmap.keys.grader ?? "grader";
  const rows = src.rows("select task, state, criteria, reason, checked_at, updated_at from rubrics where state in ('met', 'unmet')");
  await run.db.tx(async (q) => {
    for (const r of rows) {
      const task = Number(run.idmap.numbers[str(r.task)]);
      if (!Number.isInteger(task) || task < 1) {
        unmapped++;
        continue;
      }
      const met = r.state === "met";
      await q.query("insert into grades (task, verdict, reason, agent, at) values ($1, $2, $3, $4, $5) on conflict (task) do nothing", [task, met ? "met" : "unmet", reasonOf(r, met), grader, str(r.checked_at) || str(r.updated_at) || new Date(0).toISOString()]);
      grades++;
    }
  });
  const open = Number(src.rows("select count(*) n from rubrics where state not in ('met', 'unmet')")[0]?.n ?? 0);
  return {
    counts: { grades: { read: rows.length + open, carried: grades, skipped: { ...(open ? { "check not finished": open } : {}), ...(unmapped ? { "task not carried": unmapped } : {}) } } },
    dropped: [
      { table: "rubrics.rubric, rubrics.criteria", why: "the criteria legacy checked against: the core's grader reads the task's request itself; each checked task keeps its verdict and the sentence it rests on" },
      { table: "rubrics.told", why: "whether legacy told the filer of an unmet check: the core's grade is a note on the task and tells nobody (owner, 2026-11-27)" },
      { table: "grade_resubmits", why: "legacy's send-back bookkeeping, no longer read: a grade sends nothing back (owner, 2026-11-27)" },
      ...(open ? [{ table: "rubrics", why: `${open} check(s) not finished (open or failed): the core grades a task when it closes` }] : []),
      ...(unmapped ? [{ table: "rubrics", why: `${unmapped} grade(s) of a task the import did not carry` }] : []),
    ],
  };
});

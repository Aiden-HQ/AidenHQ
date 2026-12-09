// The github module's cutover import: the legacy GitHub service kept which task opened each PR (pr-tasks.json, keyed by the PR's
// URL, with the task's identifier and branch). Each becomes a `pr_tasks` row, so the task can keep pushing to its PR's branch and
// a PR still says which task opened it. A PR whose `ship:stop` label the publisher set as its hold (`held`) also becomes a `pr_holds` row,
// so `pr_hold` with `hold: false` lifts that label (and only a label recorded there).
import { legacyImport, z } from "@aidenhq/core-sdk";

export const PR_TASKS = "data/modules/github/cache/pr-tasks.json";

const Entry = z.object({ task: z.string(), branch: z.string(), held: z.boolean().optional() });
const URL_ = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/i;

export default legacyImport("github", async (run) => {
  const text = run.file(PR_TASKS);
  if (text === undefined) return { counts: {} };
  const entries = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
  let pr_tasks = 0, pr_holds = 0, held = 0, unmapped = 0;
  await run.db.tx(async (q) => {
    for (const [url, raw] of Object.entries(entries)) {
      const e = Entry.safeParse(raw);
      const at = URL_.exec(url);
      // Legacy named the task by its identifier: only a task the import carried under that exact identifier owns the PR.
      const task = e.success ? run.idmap.identifiers[e.data.task] : undefined;
      if (!e.success || !at?.[1] || !task) {
        unmapped++;
        continue;
      }
      if (e.data.held) {
        held++;
        await q.query("insert into pr_holds (repo, number, task_id) values ($1, $2, $3) on conflict (repo, number) do nothing", [at[1].toLowerCase(), Number(at[2]), task]);
        pr_holds++;
      }
      await q.query("insert into pr_tasks (repo, number, branch, task_id) values ($1, $2, $3, $4) on conflict (repo, number) do nothing", [at[1].toLowerCase(), Number(at[2]), e.data.branch, task]);
      pr_tasks++;
    }
  });
  return {
    counts: { pr_tasks: { read: Object.keys(entries).length, carried: pr_tasks, skipped: unmapped ? { "task not carried": unmapped } : {} }, pr_holds: { read: held, carried: pr_holds } },
    dropped: [
      { table: "pr-tasks.json opened_at", why: "legacy kept no time a PR was opened: each carried row is dated at the cutover" },
      ...(unmapped ? [{ table: "pr-tasks.json", why: `${unmapped} PR(s) whose task the import did not carry` }] : []),
    ],
  };
});

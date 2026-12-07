// The github module's cutover import: the legacy GitHub service kept which task opened each PR (pr-tasks.json, keyed by the PR's
// URL, with the task's identifier and branch). Each becomes a `pr_tasks` row, so the task can keep pushing to its PR's branch and
// a PR still says which task opened it.
import { legacyImport, z } from "@aidenhq/core-sdk";

export const PR_TASKS = "data/modules/github/cache/pr-tasks.json";

const Entry = z.object({ task: z.string(), branch: z.string(), held: z.boolean().optional() });
const URL_ = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/i;
// Legacy named a task by its identifier (prefix, dash, number); the cutover keeps each task's number.
const NUMBER = /-(\d+)$/;

export default legacyImport("github", async (run) => {
  const text = run.file(PR_TASKS);
  if (text === undefined) return { counts: {} };
  const entries = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
  // A carried task by its number: the legacy id each number came from, then that id's new task.
  const byNumber = new Map(Object.entries(run.idmap.numbers).flatMap(([legacy, n]) => (run.idmap.tasks[legacy] ? [[n, run.idmap.tasks[legacy]] as const] : [])));
  let pr_tasks = 0, unmapped = 0, held = 0;
  await run.db.tx(async (q) => {
    for (const [url, raw] of Object.entries(entries)) {
      const e = Entry.safeParse(raw);
      const at = URL_.exec(url);
      const task = e.success ? byNumber.get(NUMBER.exec(e.data.task)?.[1] ?? "") : undefined;
      if (!e.success || !at?.[1] || !task) {
        unmapped++;
        continue;
      }
      if (e.data.held) held++;
      pr_tasks += (await q.query("insert into pr_tasks (repo, number, branch, task_id) values ($1, $2, $3, $4) on conflict (repo, number) do nothing", [at[1].toLowerCase(), Number(at[2]), e.data.branch, task])).rowCount;
    }
  });
  return {
    counts: { pr_tasks },
    dropped: [
      { table: "pr-tasks.json opened_at", why: "legacy kept no time a PR was opened: each carried row is dated at the cutover" },
      ...(held ? [{ table: "pr-tasks.json held", why: `${held} PR(s) whose ship:stop label the publisher set as its hold: the label stays until a person removes it` }] : []),
      ...(unmapped ? [{ table: "pr-tasks.json", why: `${unmapped} PR(s) whose task the import did not carry` }] : []),
    ],
  };
});

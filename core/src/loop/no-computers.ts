import { TaskId, UserId } from "../kinds/index.ts";
import { close, createTask, type W } from "../work/index.ts";

// A kernel with no launcher runs no agent: one owner task in Needs you says so, raised by the first run that can't start and
// closed by the first agent run of a kernel that has computers again.
const MARKER = "core:no-computers";
const TITLE = "Agent runs need agent computers";
const BODY =
  "Every agent runs in its own computer, and this server runs none right now, so agent work is waiting (none of it is lost). Make sure the launcher service is running on the server: the updater starts it with the core. The waiting work starts by itself once it runs, and this task closes then.";

const openTasks = async (w: W) =>
  (
    await w.tx.query(
      "select t.id from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id where m.workspace_id = $1 and m.marker = $2 and t.status in ('open', 'waiting_owner')",
      [w.ws, MARKER],
    )
  ).rows.map((r) => TaskId.parse(r.id));

export async function raiseNoComputers(w: W): Promise<void> {
  await w.tx.query("select pg_advisory_xact_lock(hashtext($1))", [`${MARKER}:${w.ws}`]);
  if ((await openTasks(w)).length) return;
  const owner = (await w.tx.query("select id from core.users where workspace_id = $1 and role = 'owner' order by created_at limit 1", [w.ws])).rows[0];
  if (!owner) return;
  const id = await createTask(w, { title: TITLE, body: BODY, assignee: { user: UserId.parse(owner.id) }, markers: [MARKER], by: { kind: "system" }, authority: "external" });
  await w.tx.query("update core.tasks set labels = array_append(labels, 'needs-response') where workspace_id = $1 and id = $2 and not ('needs-response' = any(labels))", [w.ws, id]);
}

export async function clearNoComputers(w: W): Promise<void> {
  for (const id of await openTasks(w)) await close(w, id, "done", { kind: "system" });
}

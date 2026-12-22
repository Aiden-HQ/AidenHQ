import { z } from "zod";
import { FAILED, type ConnectSignins, type TaskId, type WorkspaceId } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import { connectRows } from "../../work/index.ts";
import type { ConnectView } from "../contract.ts";

/** A chat's connect request as its page shows it: what to offer, what happened, and what the mail read after it came to. */
export async function connectRead(tx: Tx, ws: WorkspaceId, task: TaskId, signins: ConnectSignins): Promise<ConnectView | undefined> {
  const rows = await connectRows(tx, ws, task);
  const [first] = rows;
  if (!first) return undefined;
  const ended = rows.find((r) => r.endedAt);
  const offers = signins.offers();
  const options: ConnectView["options"] = [];
  let failed: ConnectView["failed"];
  for (const r of ended ? [] : rows) {
    const offer = offers.find((o) => o.connection === r.connection);
    if (!offer) continue;
    const access = r.access ? offer.access?.[r.access] : undefined;
    const scopes = access?.scopes;
    // The optional groups that give the access asked for, in the module's order: the picker starts with one of them ticked.
    const groups = scopes ? Object.entries(offer.groups).filter(([, list]) => list.some((s) => scopes.some((x) => s === x || s.endsWith(`/${x}`)))).map(([g]) => g) : [];
    const holding = await signins.holds(r.connection, { ...(r.account ? { account: r.account } : {}), ...(scopes ? { scopes } : {}) });
    options.push({ connection: r.connection, module: offer.module, label: r.label, setup: offer.setup, ...(r.account ? { account: r.account } : {}), groups, ...(access?.before ? { before: access.before } : {}), state: holding === "no_access" ? "no_access" : "open" });
    if (r.failed) failed = { connection: r.connection, why: { text: r.failed, untrusted: true } };
  }
  const view: ConnectView = { since: first.since.toISOString(), mail: first.access === "mail", options, ...(failed ? { failed } : {}) };
  if (!ended?.endedAt) return view;
  view.connected = { connection: ended.connection, label: ended.label, at: ended.endedAt.toISOString() };
  if (!view.mail) return view;
  // The read handed on once connected, and its retries. Once the chat has answered a read, later handoffs are other work.
  const reads = await tx.query(
    `select t.status, t.closed_at, coalesce(${FAILED("p")}, false) as failed
     from core.tasks t left join core.pending p on p.workspace_id = t.workspace_id and p.task_id = t.id and p.agent_id = t.assignee_agent_id
     where t.workspace_id = $1 and t.parent_id = $2 and t.created_at >= $3
       and exists (select 1 from core.grants g where g.workspace_id = t.workspace_id and g.agent_id = t.assignee_agent_id and g.connection = $4)
     order by t.created_at, t.number`,
    [ws, task, ended.endedAt, ended.connection],
  );
  const Read = z.object({ status: z.string(), closed_at: z.date().nullable(), failed: z.boolean() });
  const list = reads.rows.map((r) => Read.parse(r));
  const broken = (r: z.infer<typeof Read>) => r.status === "cancelled" || r.failed;
  const latest = list.at(-1);
  if (!latest) return view;
  const read = list.find((r) => !broken(r) && r.status === "done" && r.closed_at);
  // The answer to the read is the chat agent's next reply: the daily brief is said once, under it.
  const answer = read?.closed_at ? (await tx.query("select id from core.comments where workspace_id = $1 and task_id = $2 and author->>'kind' = 'agent' and kind = 'comment' and at >= $3 order by at, id limit 1", [ws, task, read.closed_at])).rows[0] : undefined;
  if (!answer) {
    if (broken(latest)) return { ...view, read: "failed" };
    return latest.status === "done" ? view : { ...view, read: "reading" };
  }
  const brief = (await tx.query("select next_at, paused from core.schedules where workspace_id = $1 and key = 'daily-brief' and module is not null", [ws])).rows[0];
  const b = z.object({ next_at: z.date(), paused: z.boolean() }).optional().parse(brief);
  return b ? { ...view, brief: { after: String(answer.id), nextAt: b.paused ? null : b.next_at.toISOString() } } : view;
}

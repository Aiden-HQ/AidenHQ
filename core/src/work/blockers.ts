import { z } from "zod";
import { TaskId, refuse, type Actor, type Authority, type Refusal } from "../kinds/index.ts";
import { lockHead } from "../events/index.ts";
import { policyOfActor } from "../policy/index.ts";
import { emit, ownerWaitStarts, scopeOfActor, type W } from "./tasks.ts";
import { lockBlockers } from "../store/index.ts";

// First-class blockers: a task waits on other open tasks and resumes by itself once the last of them closes. A row lives
// only while its blocker is open, so "blocked" is simply "has a row".

const MAX_BLOCKERS = 10;

type EdgeContext = { tools: string[] | null; policy: string | null; ask: string | null; kind: string | null };

// The wait resumes with the least scope and the strongest policy across its edges: a later block never widens or drops one.
function mergeContext(edges: EdgeContext[]): { tools: string[] | null; policy: string | null; ask: string | null } {
  const scopes = edges.flatMap((e) => (e.tools === null ? [] : [e.tools]));
  const tools = scopes.length ? scopes.reduce((a, b) => a.filter((t) => b.includes(t))) : null;
  const rank = (kind: string | null) => (kind === "service" || kind === "represent" ? 2 : kind === "background" ? 1 : 0);
  const withPolicy = edges.filter((e) => e.policy !== null).sort((a, b) => rank(b.kind) - rank(a.kind) || (a.policy ?? "").localeCompare(b.policy ?? ""));
  const chosen = withPolicy[0];
  const ask = chosen ? (chosen.ask ?? withPolicy.find((e) => e.policy === chosen.policy && e.ask !== null)?.ask ?? null) : (edges.find((e) => e.ask !== null)?.ask ?? null);
  return { tools, policy: chosen?.policy ?? null, ask };
}

/** Blocks `task` on `blockers` (open tasks, none of them waiting on `task` in turn). Its agent runs again once all close. */
export async function block(w: W, task: TaskId, blockers: TaskId[], by: { actor: Actor; authority: Authority }): Promise<{ ok: true } | Refusal> {
  const want = [...new Set(blockers)];
  if (!want.length || want.length > MAX_BLOCKERS) return refuse("bad_blockers", `block on 1 to ${MAX_BLOCKERS} tasks`);
  if (want.includes(task)) return refuse("self_block", "a task cannot wait on itself");
  // One graph change at a time per workspace: two blocks on disjoint tasks could otherwise each pass the cycle check.
  await lockBlockers(w.tx, w.ws);
  // Each blocker is share-locked so a close waits for this edge (and releases it); one being changed right now is skipped,
  // never waited on, so a block holding the graph lock never waits on a row and two blocks can't deadlock.
  const { rows } = await w.tx.query("select id, number, status from core.tasks where workspace_id = $1 and id = any($2::uuid[]) for share skip locked", [w.ws, [task, ...want]]);
  const found = rows.map((r) => z.object({ id: TaskId, number: z.coerce.number(), status: z.string() }).parse(r));
  const self = found.find((r) => r.id === task);
  if (!self || self.status === "done" || self.status === "cancelled") return refuse("not_open", "only an open task waits on others");
  for (const id of want) {
    const b = found.find((r) => r.id === id);
    if (!b) return refuse("not_found", "no such task, or it is changing right now: try again");
    if (b.status === "done" || b.status === "cancelled") return refuse("closed_blocker", `task #${b.number} is already ${b.status}`);
  }
  // A blocker that already waits on this task, directly or through others, would never close: refused.
  const cycle = await w.tx.query(
    `with recursive up(id) as (select unnest($2::uuid[]) union select b.blocker_id from core.task_blockers b join up on b.workspace_id = $1 and b.task_id = up.id)
     select 1 from up where id = $3 limit 1`,
    [w.ws, want, task],
  );
  if (cycle.rowCount) return refuse("cycle", "one of those tasks already waits on this one");
  // The waiting run's context rides the edge: an unblocked wake continues that run, never the run that closes the blocker.
  const tools = await scopeOfActor(w, by.actor);
  const prov = await policyOfActor(w, by.actor);
  const kind = prov.policy ? z.string().parse((await w.tx.query("select kind from core.request_policies where workspace_id = $1 and id = $2", [w.ws, prov.policy])).rows[0]?.kind) : null;
  const existing = (await w.tx.query(
    `select b.tools, b.policy_id, b.ask_id, p.kind from core.task_blockers b
     left join core.request_policies p on p.workspace_id = b.workspace_id and p.id = b.policy_id
     where b.workspace_id = $1 and b.task_id = $2 order by b.blocker_id`,
    [w.ws, task],
  )).rows.map((r) => {
    const e = z.object({ tools: z.array(z.string()).nullable(), policy_id: z.uuid().nullable(), ask_id: z.uuid().nullable(), kind: z.string().nullable() }).parse(r);
    return { tools: e.tools, policy: e.policy_id, ask: e.ask_id, kind: e.kind };
  });
  const merged = mergeContext([...existing, { tools, policy: prov.policy, ask: prov.ask, kind }]);
  // The event head before any edge, the order a close takes them (its event, then its edges).
  await lockHead(w.tx, w.ws);
  for (const id of want)
    await w.tx.query(
      "insert into core.task_blockers (workspace_id, task_id, blocker_id, authority, tools, policy_id, ask_id) values ($1, $2, $3, $4, $5, $6, $7) on conflict (workspace_id, task_id, blocker_id) do update set authority = case when excluded.authority = 'external' then 'external' else core.task_blockers.authority end, tools = excluded.tools, policy_id = excluded.policy_id, ask_id = excluded.ask_id",
      [w.ws, task, id, by.authority, merged.tools, merged.policy, merged.ask],
    );
  // Every edge of the wait agrees on the merged context, however its blockers close.
  await w.tx.query("update core.task_blockers set tools = $3, policy_id = $4, ask_id = $5 where workspace_id = $1 and task_id = $2", [w.ws, task, merged.tools, merged.policy, merged.ask]);
  // The whole wait resumes with the least authority any of its blocks had, whatever order its blockers close in.
  await w.tx.query(
    "update core.task_blockers set authority = 'external' where workspace_id = $1 and task_id = $2 and exists (select 1 from core.task_blockers x where x.workspace_id = $1 and x.task_id = $2 and x.authority = 'external')",
    [w.ws, task],
  );
  // An owner's task that agent work now waits on starts a wait on them: told once.
  for (const id of want) await ownerWaitStarts(w, id);
  await emit(w, "task.blocked", { actor: by.actor, task, body: { blockers: found.filter((r) => r.id !== task).map((r) => r.number) } });
  return { ok: true };
}

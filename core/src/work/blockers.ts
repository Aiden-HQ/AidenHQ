import { z } from "zod";
import { TaskId, refuse, type Actor, type Authority, type Refusal } from "../kinds/index.ts";
import { lockHead } from "../events/index.ts";
import { outsideBudgetExempt, policyOfActor } from "../policy/index.ts";
import { emit, ownerWaitStarts, scopeOfActor, type W } from "./tasks.ts";
import { lockBlockers } from "../store/index.ts";

// First-class blockers: a task waits on other open tasks and resumes by itself once the last of them closes. A row lives
// only while its blocker is open, so "blocked" is simply "has a row".

const MAX_BLOCKERS = 10;

const PolicyKind = z.enum(["service", "represent", "background"]);
const PolicyProvenance = z.enum(["claim", "filing", "note", "derived"]);
const PolicyDepth = z.union([z.literal(0), z.literal(1)]);
const PolicyInfo = z.object({ kind: PolicyKind, provenance: PolicyProvenance, depth: PolicyDepth });
type PolicyInfo = z.infer<typeof PolicyInfo>;
type EdgeContext = { tools: string[] | null; ask: string | null; recorded: boolean } & ({ policy: null; info: null } | { policy: string; info: PolicyInfo });

function strictness(e: EdgeContext): number {
  if (e.policy === null) return 0;
  if (e.info.kind === "background") return outsideBudgetExempt(e.info) ? 1 : 2;
  return 4 + e.info.depth;
}

// The wait resumes with the least scope and the strongest policy across its edges: a later block never widens or drops one.
function mergeContext(edges: EdgeContext[]): { tools: string[] | null; policy: string | null; ask: string | null; recorded: boolean } {
  const scopes = edges.flatMap((e) => (e.tools === null ? [] : [e.tools]));
  const tools = scopes.length ? scopes.reduce((a, b) => a.filter((t) => b.includes(t))) : null;
  const withPolicy = edges.filter((e) => e.policy !== null).sort((a, b) => strictness(b) - strictness(a) || (a.policy ?? "").localeCompare(b.policy ?? ""));
  const chosen = withPolicy[0];
  // Edges are oldest first and the current block is appended last, so the last non-null ask under the chosen policy is the latest.
  const ask = (chosen ? edges.filter((e) => e.policy === chosen.policy) : edges).findLast((e) => e.ask !== null)?.ask ?? null;
  return { tools, policy: chosen?.policy ?? null, ask, recorded: edges.every((e) => e.recorded) };
}

// How long a block waits on a task row another transaction holds: long enough for a check or a transition to commit, short of
// the deadlock detector, so two tool calls that each hold their own task and block on the other's both refuse, never abort.
const ROW_WAIT = "500ms";

/**
 * The task and each blocker, share-locked in id order so a close waits for the edge (and releases it); undefined when a row
 * stays held past ROW_WAIT. Rows come before the graph lock, the order merge takes them, so a block holding the graph lock
 * never waits on a row.
 */
async function lockRows(w: W, ids: TaskId[]): Promise<Record<string, unknown>[] | undefined> {
  const prev = z.string().parse((await w.tx.query("select current_setting('lock_timeout') as v")).rows[0]?.v);
  await w.tx.query("savepoint block_rows");
  try {
    await w.tx.query("select set_config('lock_timeout', $1, true)", [ROW_WAIT]);
    const { rows } = await w.tx.query("select id, number, status from core.tasks where workspace_id = $1 and id = any($2::uuid[]) order by id for share", [w.ws, ids]);
    await w.tx.query("select set_config('lock_timeout', $1, true)", [prev]);
    await w.tx.query("release savepoint block_rows");
    return rows;
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "55P03")) throw e;
    // The rollback puts the caller's lock_timeout back too.
    await w.tx.query("rollback to savepoint block_rows");
    return undefined;
  }
}

/** Blocks `task` on `blockers` (open tasks, none of them waiting on `task` in turn). Its agent runs again once all close. */
export async function block(w: W, task: TaskId, blockers: TaskId[], by: { actor: Actor; authority: Authority }): Promise<{ ok: true } | Refusal> {
  const want = [...new Set(blockers)];
  if (!want.length || want.length > MAX_BLOCKERS) return refuse("bad_blockers", `block on 1 to ${MAX_BLOCKERS} tasks`);
  if (want.includes(task)) return refuse("self_block", "a task cannot wait on itself");
  const rows = await lockRows(w, [task, ...want]);
  if (!rows) return refuse("busy", "one of those tasks is changing right now: try again");
  // One graph change at a time per workspace: two blocks on disjoint tasks could otherwise each pass the cycle check.
  await lockBlockers(w.tx, w.ws);
  const found = rows.map((r) => z.object({ id: TaskId, number: z.coerce.number(), status: z.string() }).parse(r));
  const self = found.find((r) => r.id === task);
  if (!self || self.status === "done" || self.status === "cancelled") return refuse("not_open", "only an open task waits on others");
  for (const id of want) {
    const b = found.find((r) => r.id === id);
    if (!b) return refuse("not_found", "no such task");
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
  const existing: EdgeContext[] = (await w.tx.query(
    `select b.tools, b.policy_id, b.ask_id, b.context_recorded, p.kind, p.provenance, p.depth from core.task_blockers b
     left join core.request_policies p on p.workspace_id = b.workspace_id and p.id = b.policy_id
     where b.workspace_id = $1 and b.task_id = $2 order by b.since, b.blocker_id`,
    [w.ws, task],
  )).rows.map((r): EdgeContext => {
    const e = z
      .object({
        tools: z.array(z.string()).nullable(),
        policy_id: z.uuid().nullable(),
        ask_id: z.uuid().nullable(),
        context_recorded: z.boolean(),
        kind: PolicyKind.nullable(),
        provenance: PolicyProvenance.nullable(),
        depth: PolicyDepth.nullable(),
      })
      .parse(r);
    return e.policy_id === null
      ? { tools: e.tools, ask: e.ask_id, policy: null, info: null, recorded: e.context_recorded }
      : { tools: e.tools, ask: e.ask_id, policy: e.policy_id, info: PolicyInfo.parse({ kind: e.kind, provenance: e.provenance, depth: e.depth }), recorded: e.context_recorded };
  });
  const current: EdgeContext =
    prov.policy === null
      ? { tools, policy: null, ask: prov.ask, info: null, recorded: true }
      : {
          tools,
          policy: prov.policy,
          ask: prov.ask,
          info: PolicyInfo.parse((await w.tx.query("select kind, provenance, depth from core.request_policies where workspace_id = $1 and id = $2", [w.ws, prov.policy])).rows[0]),
          recorded: true,
        };
  const merged = mergeContext([...existing, current]);
  // The event head before any edge, the order a close takes them (its event, then its edges).
  await lockHead(w.tx, w.ws);
  for (const id of want)
    await w.tx.query(
      "insert into core.task_blockers (workspace_id, task_id, blocker_id, authority, tools, policy_id, ask_id, context_recorded) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (workspace_id, task_id, blocker_id) do update set authority = case when excluded.authority = 'external' then 'external' else core.task_blockers.authority end, tools = excluded.tools, policy_id = excluded.policy_id, ask_id = excluded.ask_id, context_recorded = excluded.context_recorded",
      [w.ws, task, id, by.authority, merged.tools, merged.policy, merged.ask, merged.recorded],
    );
  // Every edge of the wait agrees on the merged context, however its blockers close.
  await w.tx.query("update core.task_blockers set tools = $3, policy_id = $4, ask_id = $5, context_recorded = $6 where workspace_id = $1 and task_id = $2", [w.ws, task, merged.tools, merged.policy, merged.ask, merged.recorded]);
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

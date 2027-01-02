import { z } from "zod";
import { AgentId, OPEN_TASK, PARKED, TaskId, type RunEndCode, type WorkspaceId } from "../kinds/index.ts";
import { claimOnce } from "../engine/index.ts";
import { workspaces, type Store, type Tx } from "../store/index.ts";
import { backoffMs, FAULTS, NO_EFFECT } from "./decide.ts";
import { retry, type W, type WorkDeps } from "./tasks.ts";

// The automatic retries of a run that failed (the claim is an effect of the item, never the pending row's `fails`, which paces the
// backoff): a few after a fault of the run, renewed by newer input, and one per item when what parked it works again.

/**
 * Whether a write of the item (`item`, on `task`) reached anyone, or may have: one its runs made or reused, or one it was handed
 * (approved for it to send, or unknown for it to settle), that did not end with no effect. A retry could word such a send differently, which the write record
 * would take for a new one.
 */
const MAY_HAVE_SENT = (ws: string, task: string, item: string): string => `exists (
  select 1 from core.writes w where w.workspace_id = ${ws} and w.state not in (${NO_EFFECT.map((s) => `'${s}'`).join(", ")}) and (
    (w.task_id = ${task} and w.attempt_id in (select a.id from core.attempts a where a.workspace_id = ${ws} and a.task_id = ${task} and a.work_item = ${item}))
    or w.id in (select o.write_id from core.write_ops o where o.workspace_id = ${ws} and o.item = ${item})
    or w.id::text in (select n.body->>'write' from core.work_items wi
        join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev
        where wi.workspace_id = ${ws} and wi.id = ${item} and n.body->>'kind' in ('decision.made', 'write.unresolved'))))`;

/** How often an input's failing runs start again by themselves. */
const FAULT_RETRIES = 5;
/** The ends that may have taken two hours (a run, or its wait for a computer): an input gets one retry of those. */
const SLOW: ReadonlySet<RunEndCode> = new Set(["timeout", "no_computer"]);

/**
 * Claims the next retry after a fault that the item's newest input still has, and says when it runs: the first at once, then after
 * 1, 2, 4 and 8 minutes. Undefined when none is left. The caller holds its task's lock, in the transaction that ends the run.
 */
export async function claimFaultRetry(w: Pick<W, "tx" | "ws" | "now">, o: { task: TaskId; item: string; code: RunEndCode }): Promise<Date | undefined> {
  if (!FAULTS.has(o.code)) return undefined;
  const { sent, rev } = z.object({ sent: z.boolean(), rev: z.string() }).parse(
    (await w.tx.query(`select ${MAY_HAVE_SENT("$1", "$2", "$3")} as sent, to_rev::text as rev from core.work_items where workspace_id = $1 and id = $3`, [w.ws, o.task, o.item])).rows[0],
  );
  if (sent) return undefined;
  const claim = (n: number | "slow") => claimOnce(w, `retry:fault:${o.item}:${rev}:${n}`, o.item, "retry");
  if (SLOW.has(o.code)) return (await claim("slow")) ? w.now() : undefined;
  for (let n = 1; n <= FAULT_RETRIES; n++) if (await claim(n)) return new Date(w.now().getTime() + (n === 1 ? 0 : backoffMs(n - 1)));
  return undefined;
}

const recoveryKey = (item: string) => `retry:provider:${item}`;
const Parked = z.object({ agent: AgentId, task: TaskId, item: z.string() });

/**
 * Work parked on its provider's credit or sign-in, or on computers that could not start or reach the server, and never retried for
 * it. A chat counts for a day: an answer any later is to a question its person has moved on from. Any other refusal (a bad request, a model gone) says nothing about the provider. `answered`: only what its provider
 * answered since, by a computer launched on the same provider after the failed one ended, in a run that finished (the key or
 * sign-in may be a new one: replacing it is the repair).
 */
async function onProvider(tx: Tx, ws: WorkspaceId, answered: boolean, item: string | null = null): Promise<z.infer<typeof Parked>[]> {
  const { rows } = await tx.query(
    `select p.agent_id as agent, p.task_id as task, p.item from core.pending p
     join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id and ${OPEN_TASK("t")}
     join lateral (select a.id, a.ended_at, a.outcome->>'code' as code from core.attempts a where a.workspace_id = p.workspace_id and a.task_id = p.task_id
       order by a.started_at desc, a.id desc limit 1) a on a.code in ('provider', 'signed_out', 'listener_unreachable', 'no_computer') and (t.chat_agent is null or a.ended_at > now() - interval '1 day')
     join lateral (select s.provider, s.ended_at, coalesce(s.run_state->'paused'->>'kind', s.run_state->'provider'->>'kind') as kind
       from core.sandboxes s where s.workspace_id = p.workspace_id and s.launched_by = a.id order by s.created_at desc limit 1) s on a.code <> 'provider' or s.kind in ('quota', 'auth')
     where p.workspace_id = $1 and ($2::text is null or p.item = $2) and p.item is not null and ${PARKED("p")}
       and not exists (select 1 from core.effects e where e.workspace_id = p.workspace_id and e.effect_key = '${recoveryKey("")}' || p.item)
       and not ${MAY_HAVE_SENT("p.workspace_id", "p.task_id", "p.item")}
       and (not $3::boolean or exists (select 1 from core.sandboxes g join core.attempts d on d.workspace_id = g.workspace_id and d.id = g.launched_by and d.state = 'done'
         where g.workspace_id = p.workspace_id and g.provider = s.provider and g.created_at > s.ended_at and g.result->>'exit' = 'done'))`,
    [ws, item, answered],
  );
  return rows.map((r) => Parked.parse(r));
}

/** The tasks whose parked work runs again by itself once its model provider works. */
export const waitingForProvider = async (tx: Tx, ws: WorkspaceId): Promise<Set<string>> => new Set((await onProvider(tx, ws, false)).map((p) => p.task));

/** Runs each such item again, once. Returns how many. */
export async function resumeRecovered(store: Store, deps: WorkDeps): Promise<number> {
  let resumed = 0;
  for (const ws of await workspaces(store)) {
    for (const p of await store.tx((tx) => onProvider(tx, ws, true))) {
      const after = await store.tx((tx) =>
        retry({ ...deps, tx, ws }, p.agent, p.task, { kind: "system" }, async (_loaded, q) => (await onProvider(q, ws, true, p.item)).length > 0 && (await claimOnce({ tx: q, ws }, recoveryKey(p.item), p.item, "retry"))),
      );
      if (after.failedRev === null) resumed++;
    }
  }
  return resumed;
}

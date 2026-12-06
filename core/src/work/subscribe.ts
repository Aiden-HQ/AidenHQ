import { z } from "zod";
import { read } from "../events/index.ts";
import { AgentId, Authority, TaskId, WorkspaceId, type Actor } from "../kinds/index.ts";
import { authorityOf } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import { serialPass } from "./loop.ts";
import { emit, enqueue, type W, type WorkDeps } from "./tasks.ts";

const Sub = z.object({ workspace_id: WorkspaceId, id: z.uuid(), agent_id: AgentId, task_id: TaskId, kinds: z.array(z.string()), sources: z.array(z.string()), position: z.coerce.bigint() });
const BATCH = 100;

// The sender's authority, loaded fresh: an agent's is that of the attempt that acted.
export async function authorityFor(w: W, actor: Actor): Promise<Authority> {
  let role: "owner" | "member" | undefined;
  let attempt: Authority = "external";
  if (actor.kind === "user") {
    const { rows } = await w.tx.query("select role from core.users where workspace_id = $1 and id = $2 and disabled_at is null", [w.ws, actor.user]);
    role = z.enum(["owner", "member"]).optional().parse(rows[0]?.role);
  } else if (actor.kind === "agent") {
    const { rows } = await w.tx.query("select authority from core.attempts where workspace_id = $1 and id = $2", [w.ws, actor.attempt]);
    attempt = Authority.optional().parse(rows[0]?.authority) ?? "external";
  }
  return authorityOf(actor, { userRole: () => role, attests: w.attests, attemptAuthority: () => attempt, scheduleAuthority: "owner" });
}

// Each subscription turns new log events into owed input on its standing task, keyed by position so each is owed once,
// and advances its checkpoint in the same transaction.
export function startConsumer(store: Store, deps: WorkDeps, o: { backstopMs?: number } = {}) {
  const pass = async () => {
    const subs = await store.pool.query("select workspace_id, id, agent_id, task_id, kinds, sources, position from core.subscriptions where task_id is not null");
    for (const s of subs.rows.map((r) => Sub.parse(r))) {
      await store.tx(async (tx) => {
        const w: W = { ...deps, tx, ws: s.workspace_id };
        const locked = await tx.query("select position from core.subscriptions where workspace_id = $1 and id = $2 for update skip locked", [s.workspace_id, s.id]);
        if (!locked.rowCount) return;
        const after = z.coerce.bigint().parse(locked.rows[0]?.position);
        // Delivery waits while the standing task belongs to another agent: nothing is queued for a former assignee and the
        // checkpoint stays put. The share lock orders this against a concurrent reassignment.
        const target = await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 for share", [s.workspace_id, s.task_id, s.agent_id]);
        if (!target.rowCount) return;
        const { rows, gap, prunedThrough } = await read(tx, s.workspace_id, after, { ...(s.kinds.length ? { kinds: s.kinds } : {}), ...(s.sources.length ? { sources: s.sources } : {}), limit: BATCH });
        // Retention removed events the subscription never saw: say so before the checkpoint moves past them.
        if (gap) await emit(w, "subscription.gap", { task: s.task_id, body: { subscription: s.id, from: after.toString(), through: prunedThrough.toString() }, sourceId: `subscription.gap:${s.id}:${prunedThrough}` });
        for (const e of rows) {
          // Attempt and work bookkeeping reaches only a subscription that names it, or two wildcard subscribers wake each other forever.
          if ((e.actor.kind === "agent" && e.actor.agent === s.agent_id) || (!s.kinds.length && e.source === "core" && (e.kind.startsWith("attempt.") || e.kind.startsWith("work.")))) continue;
          const body = { kind: "event", position: e.position.toString(), source: e.source, event: e.kind, body: e.body };
          await enqueue(w, { agent: s.agent_id, task: s.task_id, key: `event:${e.position}`, input: { sender: e.actor, authority: await authorityFor(w, e.actor), body } });
        }
        const last = rows.at(-1);
        const to = last && last.position > prunedThrough ? last.position : gap ? prunedThrough : last?.position;
        if (to !== undefined) await tx.query("update core.subscriptions set position = $3 where workspace_id = $1 and id = $2", [s.workspace_id, s.id, to.toString()]);
      });
    }
  };
  const loop = serialPass("consumer", pass, o.backstopMs ?? 1000);
  const listening = store.listen("events", { notify: loop.kick, reconnected: loop.kick });
  return {
    pass: loop.run,
    async close() {
      await (await listening).close();
      await loop.close();
    },
  };
}

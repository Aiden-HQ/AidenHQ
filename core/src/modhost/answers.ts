import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { HostRefused, type HostFn } from "./workers.ts";

// `notices.answered`: which task a message the owner replied to (on a channel) was about. A channel module names the
// vendor's id of the message replied to and where its send's answer keeps that id (Telegram: `/result/message_id`); the
// kernel finds the notice its own connection delivered with that answer in the last 14 days, from the write it recorded,
// never from anything the message says. It returns the notice's task and, when that task waits on the owner's answer to
// a question, the wait, so the reply answers it.

const Answered = z.strictObject({ connection: z.string().min(1), at: z.string().regex(/^(\/[A-Za-z0-9_]{1,64}){1,6}$/), value: z.string().min(1).max(200) });
const Waiting = z.object({ kind: z.string(), wait: z.string(), requester: z.object({ kind: z.string() }).optional() }).nullable().catch(null);

export function answerFns(d: { store: Store; ws: WorkspaceId }): Record<string, HostFn> {
  return {
    "notices.answered": {
      args: Answered,
      declared: (m) => Object.values(m.manifest.connections ?? {}).some((c) => c.channel !== undefined),
      async run(call, args) {
        const a = Answered.parse(args);
        const c = call.module.manifest.connections?.[a.connection];
        if (!c?.channel) throw new HostRefused(`${a.connection} is not a channel connection of module ${call.module.name}`);
        const { rows } = await d.store.pool.query(
          `select n.task_id, t.waiting_on from core.notices n
             join core.writes w on w.workspace_id = n.workspace_id and w.id = n.write_id
             left join core.tasks t on t.workspace_id = n.workspace_id and t.id = n.task_id
           where n.workspace_id = $1 and n.state = 'delivered' and w.connection = $2 and n.created_at > now() - interval '14 days'
             and w.outcome #>> $3::text[] = $4
           order by n.created_at desc limit 1`,
          [d.ws, a.connection, a.at.split("/").slice(1), a.value],
        );
        const task = typeof rows[0]?.task_id === "string" ? rows[0].task_id : null;
        const w = Waiting.parse(rows[0]?.waiting_on ?? null);
        return { task, ...(task && w?.kind === "reply" && w.requester?.kind === "owner" ? { wait: w.wait } : {}) };
      },
    },
  };
}

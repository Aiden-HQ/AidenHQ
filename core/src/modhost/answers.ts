import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { HostRefused, type HostFn } from "./workers.ts";

// `notices.answered`: which task a message the owner replied to (on a channel) was about. A channel module names where
// its send's answer keeps the replied-to message's identity and the values to match (Telegram: the message id and the
// chat id), and the kernel finds the notice its own connection delivered with that answer in the last 14 days, from the
// write it recorded for the notice's try (never from anything the message says). It returns the notice's task and, for a
// question the kernel asked the owner (a requester notice), the wait that notice was for: the reply answers that question
// only while the task still waits on it. For a decision notice whose decision still waits it also names that decision and its digest: a
// channel where the owner answers by quoting (WhatsApp's group) decides on that very notification (`exact`: a button names its question and gets it back even when the task waits on another, so
// the kernel refuses that press and tells the owner).

const Pointer = z.string().regex(/^(\/[A-Za-z0-9_]{1,64}){1,6}$/);
const Answered = z.strictObject({ connection: z.string().min(1), exact: z.literal(true).optional(), match: z.record(Pointer, z.string().min(1).max(200)).refine((m) => Object.keys(m).length > 0 && Object.keys(m).length <= 4, "one to four pointers") });
const REQUESTER = "core:requester:";
const Waiting = z.object({ kind: z.string(), wait: z.string(), requester: z.object({ kind: z.string() }).optional() }).nullable();

export function answerFns(d: { store: Store; ws: WorkspaceId }): Record<string, HostFn> {
  return {
    "notices.answered": {
      db: true,
      args: Answered,
      declared: (m) => Object.values(m.manifest.connections ?? {}).some((c) => c.channel !== undefined),
      async run(call, args) {
        const a = Answered.parse(args);
        if (!call.module.manifest.connections?.[a.connection]?.channel) throw new HostRefused(`${a.connection} is not a channel connection of module ${call.module.name}`);
        const params: unknown[] = [d.ws, a.connection];
        const conds = Object.entries(a.match).map(([at, value]) => {
          params.push(at.split("/").slice(1), value);
          return `w.outcome #>> $${params.length - 1}::text[] = $${params.length}`;
        });
        // The write of the notice's delivered try. The queue links it the moment the send returns, long before a person
        // can read the message and reply.
        const { rows } = await d.store.pool.query(
          `select n.source, n.kind, n.task_id, t.waiting_on, x.id as decision_id, x.digest as decision_digest from core.notices n
             join core.writes w on w.workspace_id = n.workspace_id and w.id = n.write_id
             left join core.tasks t on t.workspace_id = n.workspace_id and t.id = n.task_id
             left join core.decisions x on x.workspace_id = n.workspace_id and x.id = n.decision_id and x.state = 'pending' and x.expires_at > now()
           where n.workspace_id = $1 and w.connection = $2 and w.state = 'delivered' and n.created_at > now() - interval '14 days' and ${conds.join(" and ")}
           order by n.created_at desc limit 1`,
          params,
        );
        const task = typeof rows[0]?.task_id === "string" ? rows[0].task_id : null;
        const decision = typeof rows[0]?.decision_id === "string" && typeof rows[0]?.decision_digest === "string" ? { id: rows[0].decision_id, digest: rows[0].decision_digest } : undefined;
        const source = typeof rows[0]?.source === "string" ? rows[0].source : "";
        const wait = task && rows[0]?.kind === "decision" && source.startsWith(REQUESTER) ? source.slice(REQUESTER.length) : undefined;
        // A task now waiting on the owner's answer to another question would refuse this reply: it goes on as a plain
        // message instead (to the agent's chat), as every Telegram message did before threading.
        const on = Waiting.safeParse(rows[0]?.waiting_on);
        if (a.exact !== true && on.success && on.data && on.data.kind === "reply" && on.data.requester?.kind === "owner" && on.data.wait !== wait) return { task: null, ...(decision ? { decision } : {}) };
        return { task, ...(wait ? { wait } : {}), ...(decision ? { decision } : {}) };
      },
    },
  };
}

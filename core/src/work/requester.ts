import { recordNotice } from "../events/index.ts";
import { z } from "zod";
import { Actor, AgentId, TaskId, type Authority } from "../kinds/index.ts";
import type { Requester } from "./decide.ts";
import { createTask, emit, enqueue, type W } from "./tasks.ts";

export type Route = { kind: "agent"; agent: AgentId; task: TaskId } | { kind: "settler"; agent: AgentId } | { kind: "owner"; fallthrough: boolean };

const Row = z.object({
  created_by: Actor,
  parent_id: TaskId.nullable(),
  parent_status: z.string().nullable(),
  parent_agent: AgentId.nullable(),
  parent_enabled: z.boolean().nullable(),
  settler: AgentId.nullable(),
  chat: z.boolean(),
  manager: z.boolean(),
});

// Whoever asked for the task: the agent of an open parent that made it; the settler (the agent of the module providing
// `fleet_ops`) when that requester is gone or nobody asked (a schedule's or the system's task); the owner when the owner or
// a connector asked, on an agent's chat, and as the last resort. The settler's own tasks and those of the agent it reports
// to (the one that brings the owner their calls) go to the owner.
// `told`: a question or failure being told (tellRequester), which the settler's manager brings to the owner; a finished
// child's answer still goes to whoever asked.
export async function requesterOf(w: W, task: TaskId, o: { told?: boolean } = {}): Promise<Route> {
  const { rows } = await w.tx.query(
    `select t.created_by, t.parent_id, p.status as parent_status, p.assignee_agent_id as parent_agent, a.enabled as parent_enabled,
            (select id from core.agents where workspace_id = t.workspace_id and settler and enabled and id is distinct from t.assignee_agent_id
              and reports_to is distinct from t.assignee_agent_id) as settler,
            exists (select 1 from core.agents c where c.workspace_id = t.workspace_id and c.chat_task = t.id) as chat,
            exists (select 1 from core.agents s where s.workspace_id = t.workspace_id and s.settler and s.enabled and s.reports_to = t.assignee_agent_id) as manager
     from core.tasks t
     left join core.tasks p on p.workspace_id = t.workspace_id and p.id = t.parent_id
     left join core.agents a on a.workspace_id = t.workspace_id and a.id = p.assignee_agent_id
     where t.workspace_id = $1 and t.id = $2`,
    [w.ws, task],
  );
  const r = Row.parse(rows[0]);
  if (r.chat || r.created_by.kind === "user" || r.created_by.kind === "connector") return { kind: "owner", fallthrough: false };
  // The agent the settler reports to brings the owner their calls: its questions are the owner's, even on a task the settler filed.
  if (o.told && r.manager) return { kind: "owner", fallthrough: true };
  const parentLive = r.parent_status === "open" || r.parent_status === "waiting_owner";
  if (r.created_by.kind === "agent" && r.parent_id && parentLive && r.parent_agent && r.parent_enabled) return { kind: "agent", agent: r.parent_agent, task: r.parent_id };
  if (r.settler) return { kind: "settler", agent: r.settler };
  return { kind: "owner", fallthrough: r.created_by.kind === "agent" };
}

// Tells the requester once per key: the requesting agent gets keyed input, the settler its own keyed task. The owner gets
// a notice when it is the last resort, or when it asked directly and the caller says so (a failure, not a question); a
// failure an agent requester handles never pages the owner.
export async function tellRequester(
  w: W,
  task: TaskId,
  // `notice`: what the owner reads when the notice reaches them (the `notice.owner` body's kind and text).
  o: { key: string; item: string; title: string; body: Record<string, unknown>; notice: { kind: "decision" | "alert"; text: string }; by: Actor; authority: Authority; noticeDirectOwner: boolean },
): Promise<Requester> {
  const r = await requesterOf(w, task, { told: true });
  const input = { sender: o.by, authority: o.authority, body: o.body };
  switch (r.kind) {
    case "agent":
      await enqueue(w, { agent: r.agent, task: r.task, key: o.key, input });
      return r;
    case "settler": {
      // Filed by the core, not by the run it tells about: the settler works it with its own tools, never inside that run's
      // recipe scope.
      const settle = await createTask(w, {
        title: o.title,
        assignee: { agent: r.agent },
        by: { kind: "system" },
        authority: o.authority,
        effect: { key: `settle:${task}:${o.key}`, item: o.item },
        input: { key: o.key, body: o.body },
      });
      return { kind: "agent", agent: r.agent, task: settle };
    }
    case "owner":
      if (o.noticeDirectOwner || r.fallthrough) await recordNotice(w.tx, w.ws, { source: "core", key: `requester:${o.key}`, actor: o.by, task, notice: o.notice });
      return { kind: "owner" };
    default: {
      const never: never = r;
      return never;
    }
  }
}

import { z } from "zod";
import { Actor, AgentId, refuse, TaskId, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { checkOwnerCall, fleetWork, type OwnerCall } from "./owner-call.ts";
import type { Requester } from "./decide.ts";
import type { Tx } from "../store/index.ts";

export type Route = { kind: "agent"; agent: AgentId; task: TaskId } | { kind: "settler"; agent: AgentId } | { kind: "owner"; fallthrough: boolean; fleet?: true };

const Row = z.object({
  created_by: Actor,
  parent_id: TaskId.nullable(),
  parent_status: z.string().nullable(),
  parent_agent: AgentId.nullable(),
  parent_enabled: z.boolean().nullable(),
  assignee: AgentId.nullable(),
  settler: AgentId.nullable(),
  settler_reports_to: AgentId.nullable(),
  chat: z.boolean(),
  owner_decision: z.boolean(),
});

// Whoever asked for the task: the agent of an open parent that made it; the settler (the agent of the module providing
// `fleet_ops`) when that requester is gone or nobody asked (a schedule's or the system's task); the owner when the owner or
// a connector asked, on an agent's chat, and as the last resort. The settler's own tasks and those of the agent it reports to
// (the one that brings the owner their calls) go to the owner, except fleet work's question that is no owner call
// (`ownerCall: false` on fleetWork: the settler's task, one it filed, or one under those): that one is the settler's to decide.
// `told`: a question or failure being told (tellRequester), which the settler's manager brings to the owner; a finished
// child's answer still goes to whoever asked.
export async function requesterOf(w: { tx: Tx; ws: WorkspaceId }, task: TaskId, o: { told?: boolean; ownerCall?: boolean; ownerDecision?: boolean } = {}): Promise<Route> {
  const { rows } = await w.tx.query(
    `select t.created_by, t.parent_id, p.status as parent_status, p.assignee_agent_id as parent_agent, a.enabled as parent_enabled, t.assignee_agent_id as assignee,
            s.id as settler, s.reports_to as settler_reports_to, t.chat_agent is not null as chat, t.owner_decision
     from core.tasks t
     left join core.tasks p on p.workspace_id = t.workspace_id and p.id = t.parent_id
     left join core.agents a on a.workspace_id = t.workspace_id and a.id = p.assignee_agent_id
     left join lateral (select id, reports_to from core.agents where workspace_id = t.workspace_id and settler and enabled order by id limit 1) s on true
     where t.workspace_id = $1 and t.id = $2`,
    [w.ws, task],
  );
  const r = Row.parse(rows[0]);
  if (r.chat || r.created_by.kind === "user" || r.created_by.kind === "connector") return { kind: "owner", fallthrough: false };
  const manager = r.assignee !== null && r.settler_reports_to === r.assignee;
  const fleet = r.settler !== null && (await fleetWork(w.tx, w.ws, task));
  // A question told on a task the Steward filed with the owner-decision marker is the owner's, not the fleet work it settles.
  const reserved = o.ownerDecision === true && o.told === true && r.owner_decision;
  const settles = o.ownerCall === false && fleet && !reserved;
  // The agent the settler reports to brings the owner their calls: its questions are the owner's, even on a task the settler filed.
  if (o.told && manager && !settles) return { kind: "owner", fallthrough: true };
  const parentLive = r.parent_status === "open" || r.parent_status === "waiting_owner";
  if (r.created_by.kind === "agent" && r.parent_id && parentLive && r.parent_agent && r.parent_enabled) return { kind: "agent", agent: r.parent_agent, task: r.parent_id };
  if (r.settler && r.settler !== r.assignee && (!manager || settles)) return { kind: "settler", agent: r.settler };
  const fallthrough = r.created_by.kind === "agent";
  return settles ? { kind: "owner", fallthrough, fleet: true } : { kind: "owner", fallthrough };
}

/**
 * Where an agent's question may go: with an owner call that holds now, as before; without one, fleet work (fleetWork) never
 * reaches the owner: the settler decides it, and its own question is refused so it decides and acts.
 * A wrong owner call is refused with why.
 */
export async function questionRoute(w: { tx: Tx; ws: WorkspaceId }, task: TaskId, call: OwnerCall | undefined): Promise<{ ownerCall: boolean; ownerDecision?: boolean } | Refusal> {
  if (call?.class === "security") return refuse("alert_only", "a security signal goes to the owner as an alert (`notify`), never as a question that waits");
  if (call) return (await checkOwnerCall(w.tx, w.ws, call)) ?? { ownerCall: true };
  // The marker routes only while the task is still with the agent the Steward reports to: a reassigned task is no longer
  // the manager's question, so it goes back through the ordinary fleet route.
  const marked = Boolean((await w.tx.query(
    `select t.owner_decision and exists (select 1 from core.agents m where m.workspace_id = t.workspace_id and m.settler and m.enabled and m.reports_to = t.assignee_agent_id) as applies
     from core.tasks t where t.workspace_id = $1 and t.id = $2`,
    [w.ws, task],
  )).rows[0]?.applies);
  const r = await requesterOf(w, task, { told: true, ownerCall: false, ...(marked ? { ownerDecision: true } : {}) });
  if (r.kind === "owner" && r.fleet) return refuse("not_owner_only", "the owner hears from the fleet only what they alone can do (`owner` names it); decide this yourself from the owner's decisions (owner_profile) and act, or hand it to the agent that can");
  return marked ? { ownerCall: false, ownerDecision: true } : { ownerCall: false };
}

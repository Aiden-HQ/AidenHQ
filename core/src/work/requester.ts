import { z } from "zod";
import { Actor, AgentId, refuse, TaskId, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { checkOwnerCall, fleetWork, notOwners, type OwnerCall } from "./owner-call.ts";
import type { Tx } from "../store/index.ts";

/** How an agent's question is routed: whether it is a checked owner call, and what its notice is about. */
export type AskRoute = { ownerCall: boolean; ownerDecision?: boolean; subject?: string };

export type Route = { kind: "agent"; agent: AgentId; task: TaskId } | { kind: "settler"; agent: AgentId } | { kind: "owner"; notice: boolean; fleet?: true };

/**
 * Why the requester is told: `answer`, a child's result or failure; `idle`, a child with nothing to move it, which never pages
 * the owner; `failure`, one the owner hears whenever it is theirs; `notice`, a word for whoever asked; a `question`, with its
 * route (questionRoute), none for one already asked.
 */
export type Purpose = "answer" | "idle" | "failure" | "notice" | { question: AskRoute | undefined };

const Facts = z.object({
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
  // fleetWork, read only with a settler.
  fleet: z.boolean(),
});
export type Facts = z.infer<typeof Facts>;

async function factsOf(w: { tx: Tx; ws: WorkspaceId }, task: TaskId): Promise<Facts> {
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
  const settler = rows[0]?.settler != null;
  return Facts.parse({ ...rows[0], fleet: settler && (await fleetWork(w.tx, w.ws, task)) });
}

// Whoever asked for the task: the agent of an open parent that made it; the settler (the agent of the module providing
// `fleet_ops`) when that requester is gone or nobody asked (a schedule's or the system's task); the owner when the owner or
// a connector asked, on an agent's chat, and as the last resort. The settler's own tasks and those of the agent it reports to
// (the one that brings the owner their calls) go to the owner, except fleet work's question that is no owner call: that one
// is the settler's to decide, unless the Steward marked the task as the owner's decision. That manager's told words
// (everything but a child's answer) go to the owner. The owner is noticed of a failure, and of the rest only as the last
// resort, never of an idle child.
export function routeOf(f: Facts, purpose: Purpose): Route {
  const told = purpose !== "answer" && purpose !== "idle";
  const q = typeof purpose === "object" ? purpose.question : undefined;
  const owner = (lastResort: boolean, fleet = false): Route => ({ kind: "owner", notice: purpose === "failure" || (lastResort && purpose !== "idle"), ...(fleet ? { fleet: true } : {}) });
  if (f.chat || f.created_by.kind === "user" || f.created_by.kind === "connector") return owner(false);
  const manager = f.assignee !== null && f.settler_reports_to === f.assignee;
  const settles = q?.ownerCall === false && f.fleet && !(q.ownerDecision === true && f.owner_decision);
  if (told && manager && !settles) return owner(true);
  const parentLive = f.parent_status === "open" || f.parent_status === "waiting_owner";
  if (f.created_by.kind === "agent" && f.parent_id && parentLive && f.parent_agent && f.parent_enabled) return { kind: "agent", agent: f.parent_agent, task: f.parent_id };
  if (f.settler && f.settler !== f.assignee && (!manager || settles)) return { kind: "settler", agent: f.settler };
  return owner(f.created_by.kind === "agent", settles);
}

export const requesterOf = async (w: { tx: Tx; ws: WorkspaceId }, task: TaskId, purpose: Purpose): Promise<Route> => routeOf(await factsOf(w, task), purpose);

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
  const r = await requesterOf(w, task, { question: { ownerCall: false, ...(marked ? { ownerDecision: true } : {}) } });
  if (r.kind === "owner" && r.fleet) return notOwners();
  return marked ? { ownerCall: false, ownerDecision: true } : { ownerCall: false };
}

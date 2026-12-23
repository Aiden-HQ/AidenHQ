import { z } from "zod";
import { Actor, AgentId, TaskId, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { alertOnly, checkOwnerCall, fleetWork, notOwners, type OwnerCall } from "./owner-call.ts";
import { lockNotifyBrake, type Tx } from "../store/index.ts";

/** How an agent's question is routed: whether it is a checked owner call, and what its notice is about. */
export type AskRoute = { ownerCall: boolean; ownerDecision?: boolean; subject?: string };

export type Route = { kind: "agent"; agent: AgentId; task: TaskId } | { kind: "settler"; agent: AgentId } | { kind: "owner"; notice: boolean; fleet?: true };

/**
 * Why the requester is told: `answer`, a child's result or failure; `idle`, a child with nothing to move it, which never pages
 * the owner; `failure`, one the owner hears whenever it is theirs; `action`, a write that failed, whose writer already has the
 * result; `notice`, a word for whoever asked; a `question`, with its route (questionRoute), none for one already asked.
 */
export type Purpose = "answer" | "idle" | "failure" | "action" | "notice" | { question: AskRoute | undefined };

/** The owner's own work: filed by them, on the Board or from a connected app. */
const ownerFiled = (by: Actor): boolean => by.kind === "user" || by.kind === "connector";
/** `ownerFiled` over `core.tasks` aliased `t`. */
export const OWNER_FILED_SQL = (t: string): string => `${t}.created_by->>'kind' in ('user', 'connector')`;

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
type Facts = z.infer<typeof Facts>;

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
// a connector asked, on an agent's chat, and as the last resort. A checked owner call goes straight to the owner; a question
// never routes to its own parent (held by the asking agent), falling through to the settler and then the owner. The settler's
// own tasks and those of the agent it reports to
// (the one that brings the owner their calls) go to the owner, except a child's answer on the settler's own task (its parked
// failure is the settler's to settle) and fleet work's question that is no owner call: that one is the settler's to decide,
// unless the Steward marked the task as the owner's decision. That manager's told words
// (everything but a child's answer) go to the owner. The owner is noticed of a failure, and of the rest only as the last
// resort, never of an idle child. A failed write notices the owner only on work they asked for: elsewhere there is nothing
// of theirs to hear, and the writer acts on the result.
function routeOf(f: Facts, purpose: Purpose): Route {
  const told = purpose !== "answer" && purpose !== "idle";
  const question = typeof purpose === "object";
  const q = typeof purpose === "object" ? purpose.question : undefined;
  const theirs = f.chat || ownerFiled(f.created_by);
  const notices = (lastResort: boolean) => (purpose === "action" ? theirs : purpose === "failure" || (lastResort && purpose !== "idle"));
  const owner = (lastResort: boolean, fleet = false): Route => ({ kind: "owner", notice: notices(lastResort), ...(fleet ? { fleet: true } : {}) });
  if (theirs) return owner(false);
  if (q?.ownerCall === true) return owner(true);
  const manager = f.assignee !== null && f.settler_reports_to === f.assignee;
  const settles = q?.ownerCall === false && f.fleet && !(q.ownerDecision === true && f.owner_decision);
  if (told && purpose !== "action" && manager && !settles) return owner(true);
  const parentLive = f.parent_status === "open" || f.parent_status === "waiting_owner";
  if (f.created_by.kind === "agent" && f.parent_id && parentLive && f.parent_agent && f.parent_enabled && !(question && f.parent_agent === f.assignee)) return { kind: "agent", agent: f.parent_agent, task: f.parent_id };
  if (f.settler && (f.settler !== f.assignee || purpose === "answer") && (!manager || settles)) return { kind: "settler", agent: f.settler };
  return owner(f.created_by.kind === "agent", settles);
}

export const requesterOf = async (w: { tx: Tx; ws: WorkspaceId }, task: TaskId, purpose: Purpose): Promise<Route> => routeOf(await factsOf(w, task), purpose);

/**
 * Where an agent's question may go: with an owner call that holds now, as before; without one, fleet work (fleetWork) never
 * reaches the owner: the settler decides it, and its own question is refused so it decides and acts.
 * A wrong owner call is refused with why.
 */
export async function questionRoute(w: { tx: Tx; ws: WorkspaceId }, task: TaskId, call: OwnerCall | undefined): Promise<{ ownerCall: boolean; ownerDecision?: boolean } | Refusal> {
  const alert = alertOnly(call, "send it to the owner with `notify`, never as a question that waits");
  if (alert) return alert;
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

export const PENDING_QUESTION = "A question is already waiting for the owner's answer on this task. Nothing was sent; wait for their reply before asking again, and combine all open questions in one `ask` when you do.";

/** Whether one unanswered question or decision is waiting on the owner: an open owner reply wait, or an asking notice no owner comment has answered. */
export async function awaitingOwner(tx: Tx, ws: WorkspaceId, task: TaskId): Promise<boolean> {
  const { rowCount } = await tx.query(
    `select 1 where exists (
       select 1 from core.tasks t
        where t.workspace_id = $1 and t.id = $2 and t.status = 'waiting_owner'
          and t.waiting_on->>'kind' = 'reply' and t.waiting_on->'requester'->>'kind' = 'owner'
          and not exists (select 1 from core.wait_results r
            where r.workspace_id = $1 and r.wait = t.waiting_on->>'wait' and r.payload->>'expired' = 'true')
     ) or exists (
       select 1 from events.log l
        left join core.notices n on n.workspace_id = l.workspace_id and n.source = l.source || ':' || l.source_id
        where l.workspace_id = $1 and l.kind = 'notice.owner' and l.task_id = $2
          and (l.body->>'kind' = 'decision' or l.body ? 'questions')
          -- Kernel write-approval cards carry body.decision and end on the write decision, never on an owner comment.
          and not (l.body ? 'decision')
          -- An ask's own notice follows the task's wait (checked above); without an open wait it no longer holds the brake.
          and not (l.source = 'core' and l.source_id like 'requester:%')
          -- Intake drops a duplicate or muted notice; one not yet in the ledger is still about to go.
          and (n.id is null or n.state in ('queued', 'delivered', 'unknown'))
          and not exists (
            select 1 from core.comments c
            left join events.log e on e.workspace_id = c.workspace_id and e.source = 'core' and e.source_id = 'comment:' || c.id::text
            where c.workspace_id = $1 and c.task_id = $2 and c.authority = 'owner'
              and c.author->>'kind' in ('user', 'connector') and not c.operator
              and ((e.position is not null and e.position > l.position) or (e.position is null and c.at >= l.at))
          )
     )`,
    [ws, task],
  );
  return (rowCount ?? 0) > 0;
}

/** The refusal for a second owner question on a task; atomic because it takes the same task lock the notice brake uses. */
export async function questionBrake(tx: Tx, ws: WorkspaceId, task: TaskId): Promise<string | undefined> {
  await lockNotifyBrake(tx, ws, task);
  return (await awaitingOwner(tx, ws, task)) ? PENDING_QUESTION : undefined;
}

/** Who an ask goes to, and its refusal when the owner already has a question waiting on the task. */
export async function questionTarget(w: { tx: Tx; ws: WorkspaceId }, task: TaskId, route: AskRoute | undefined): Promise<{ to: Route; refusal?: string }> {
  const to = await requesterOf(w, task, { question: route });
  if (to.kind !== "owner") return { to };
  const refusal = await questionBrake(w.tx, w.ws, task);
  return refusal ? { to, refusal } : { to };
}

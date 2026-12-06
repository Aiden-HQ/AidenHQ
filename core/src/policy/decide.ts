import { refuse, type Actor, type AgentId, type AttemptId, type Authority, type Refusal, type UserId } from "../kinds/index.ts";

export type AdmitInput = { assignee: AgentId | null; agent: AgentId; taskStatus: string; enabled: boolean };
export type Principals = {
  userRole(user: UserId): "owner" | "member" | undefined;
  attests(connection: string): boolean;
};

// Authority is never frozen at admission: this guard runs again at every handler entry, outside the journal.
export function admit(i: AdmitInput): { kind: "admit" } | Refusal {
  if (i.assignee !== i.agent) return refuse("stale_authority", "the task is assigned to someone else");
  if (i.taskStatus === "done" || i.taskStatus === "cancelled") return refuse("stale_authority", "the task is closed");
  if (!i.enabled) return refuse("stale_authority", "the agent is disabled");
  return { kind: "admit" };
}

// Who the owner is, by identity: never an agent, even one acting with inherited owner authority.
export function isOwnerPrincipal(actor: Actor, p: Principals): boolean {
  switch (actor.kind) {
    case "user":
      return p.userRole(actor.user) === "owner";
    case "connector":
      return actor.attestedOwner && p.attests(actor.connection);
    case "agent":
    case "schedule":
    case "system":
      return false;
    default: {
      const never: never = actor;
      return never;
    }
  }
}

// Authority follows the verified sender: an agent carries the authority of the attempt that acted.
export function authorityOf(actor: Actor, p: Principals & { attemptAuthority(a: AttemptId): Authority; scheduleAuthority: "owner" }): Authority {
  switch (actor.kind) {
    case "user":
    case "connector":
      return isOwnerPrincipal(actor, p) ? "owner" : "external";
    case "agent":
      return p.attemptAuthority(actor.attempt);
    case "schedule":
      return p.scheduleAuthority;
    case "system":
      return "external";
    default: {
      const never: never = actor;
      return never;
    }
  }
}

// A batch runs with its least-trusted input, so one external message withholds owner authority from the whole attempt.
export const lowest = (as: Authority[]): Authority => (as.every((a) => a === "owner") && as.length > 0 ? "owner" : "external");


export type Access = "read" | "write" | "destructive";
// `attempt` and `task` are absent only for a module's own call made outside any attempt (its `calls.as` agent).
export type PolicyInput = {
  attempt?: { state: string; fence: number; storedFence: number };
  task?: { status: string; assignee: AgentId | null };
  agent: AgentId;
  enabled: boolean;
  granted: boolean;
  // `refuses`: the module's declared reason this write never runs (`sends.<tool>.refuse`); the tool stays listed.
  tool: { access: Access; needsOwner: boolean; signs?: string; refuses?: string };
  authority: Authority;
  spend: { spentDay: number; spentMonth: number; limitDay: number; limitMonth: number };
};
export type Verdict =
  | { kind: "allow"; review: "none" | "destructive" }
  | { kind: "refused"; code: "stale_authority" | "not_granted" | "tool_refuses" | "needs_owner_authority" | "spend_limit"; why: string };

// One check before every tool call, in a fixed order: authority to act at all, then the grant, then the tool's own
// refusal, then owner authority, then spend.
export function check(c: PolicyInput): Verdict {
  if (c.attempt && (c.attempt.state !== "running" || c.attempt.fence !== c.attempt.storedFence)) {
    return { kind: "refused", code: "stale_authority", why: "this attempt was superseded or has ended" };
  }
  if (c.task && (c.task.assignee !== c.agent || c.task.status === "done" || c.task.status === "cancelled")) {
    return { kind: "refused", code: "stale_authority", why: "the task is no longer this agent's open work" };
  }
  if (!c.enabled) return { kind: "refused", code: "stale_authority", why: "the agent is disabled" };
  if (!c.granted) return { kind: "refused", code: "not_granted", why: "this agent has no grant for the tool" };
  if (c.tool.refuses !== undefined) return { kind: "refused", code: "tool_refuses", why: c.tool.refuses };
  if (c.tool.needsOwner && c.authority !== "owner") {
    return { kind: "refused", code: "needs_owner_authority", why: "only the owner's own request can use this tool" };
  }
  if (c.spend.spentDay >= c.spend.limitDay || c.spend.spentMonth >= c.spend.limitMonth) {
    return { kind: "refused", code: "spend_limit", why: "the install's spend limit is reached" };
  }
  return { kind: "allow", review: c.tool.access === "destructive" ? "destructive" : "none" };
}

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

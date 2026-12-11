import { refuse, type Actor, type AttemptId, type Authority, type Refusal, type UserId } from "../kinds/index.ts";
import { staleWhy, type Run } from "./held.ts";

type Principals = {
  userRole(user: UserId): "owner" | "member" | undefined;
  attests(connection: string): boolean;
};

// Authority is never frozen at admission: this guard runs again at every handler entry, outside the journal.
export function admit(r: Omit<Run, "attempt"> & Required<Pick<Run, "task">>): { kind: "admit" } | Refusal {
  const why = staleWhy(r);
  if (why === "off") return refuse("agent_off", "the agent is turned off");
  if (why) return refuse("stale_authority", why === "closed" ? "the task is closed" : "the task is assigned to someone else");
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
export type PolicyInput = Run & {
  granted: boolean;
  // `refuses`: the module's declared reason this write never runs (`sends.<tool>.refuse`); the tool stays listed.
  tool: { access: Access; needsOwner: boolean; signs?: string; refuses?: string };
  authority: Authority;
  spend: { spentDay: number; spentMonth: number; limitDay: number; limitMonth: number };
};
export type Verdict =
  | { kind: "allow"; review: "none" | "destructive" }
  | { kind: "refused"; code: "stale_authority" | "not_granted" | "tool_refuses" | "needs_owner_authority" | "spend_limit"; why: string };

const STALE = { ended: "this attempt was superseded or has ended", reassigned: "the task is no longer this agent's open work", closed: "the task is no longer this agent's open work", off: "the agent is disabled" };

// One check before every tool call, in a fixed order: authority to act at all, then the grant, then the tool's own
// refusal, then owner authority, then spend.
export function check(c: PolicyInput): Verdict {
  const stale = staleWhy(c);
  if (stale) return { kind: "refused", code: "stale_authority", why: STALE[stale] };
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

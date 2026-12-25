import { isBound, ownerSaid, refuse, type Actor, type AgentId, type AttemptId, type Authority, type Refusal, type RequestCode, type RequestFacts, type RequestRefusal, type UserId } from "../kinds/index.ts";
import { backgroundRule, discloses } from "./decide-background.ts";
import { boundRule } from "./decide-bound.ts";

/** What AUTH(run) decides on; `attempt` and `task` are absent only for a module's own call made outside any attempt (its `calls.as` agent). */
export type Run = { attempt?: { state: string; fence: number; storedFence: number }; task?: { status: string; assignee: AgentId | null }; agent: AgentId; enabled: boolean };

/**
 * AUTH(run), the one predicate: why the run may no longer act (its attempt ended or moved past this fence, the task is another's or
 * closed, its agent is off), else undefined while the attempt still runs at its fence and its agent is the enabled assignee of an open task.
 */
export function staleWhy(r: Run): "ended" | "reassigned" | "closed" | "off" | undefined {
  if (r.attempt && (r.attempt.state !== "running" || r.attempt.fence !== r.attempt.storedFence)) return "ended";
  if (r.task && r.task.assignee !== r.agent) return "reassigned";
  if (r.task && (r.task.status === "done" || r.task.status === "cancelled")) return "closed";
  if (!r.enabled) return "off";
  return undefined;
}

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
  if (!ownerSaid(actor)) return false;
  return actor.kind === "user" ? p.userRole(actor.user) === "owner" : actor.kind === "connector" && p.attests(actor.connection);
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
  // `ownerGranted`: the owner's own grant is its whole approval (`tools.owner_granted`).
  tool: { access: Access; needsOwner: boolean; signs?: string; refuses?: string; ownerGranted: boolean };
  // A module's code makes the call, inside the run's call of another tool.
  nested?: boolean;
  authority: Authority;
  spend: { spentDay: number; spentMonth: number; limitDay: number; limitMonth: number };
} & Omit<RequestFacts, "access">;
// `discloses`: an allowed background write that must pass the disclosure review whatever the autonomy says.
// `ownerGranted`: the owner granted this tool directly and the work is the owner's own, so it runs at every autonomy, unreviewed.
export type Verdict =
  | { kind: "allow"; review: "none" | "destructive"; discloses?: true; ownerGranted?: true }
  | { kind: "refused"; code: "stale_authority" | "not_granted" | "tool_refuses" | "needs_owner_authority" | "spend_limit" | RequestCode; why: string };

const STALE = { ended: "this attempt was superseded or has ended", reassigned: "the task is no longer this agent's open work", closed: "the task is no longer this agent's open work", off: "the agent is disabled" };

/** The request step: with no policy, nothing (today's rules); else the background or the bound rule. Every path applies it. */
export function requestRule(c: RequestFacts): RequestRefusal | undefined {
  if (c.policy === null) return undefined;
  return c.policy.kind === "background" ? backgroundRule(c) : boundRule(c);
}

// One check before every tool call, in a fixed order: authority to act at all, then the grant, then the tool's own
// refusal, then the request step, then owner authority, then spend.
export function check(c: PolicyInput): Verdict {
  const stale = staleWhy(c);
  if (stale) return { kind: "refused", code: "stale_authority", why: STALE[stale] };
  if (!c.granted) return { kind: "refused", code: "not_granted", why: "this agent has no grant for the tool" };
  // A run answering someone other than the owner reads the kernel's words, never the module's.
  if (c.tool.refuses !== undefined) return { kind: "refused", code: "tool_refuses", why: isBound(c.policy) ? "this tool never runs here" : c.tool.refuses };
  const request = requestRule({ ...c, access: c.tool.access });
  if (request) return { kind: "refused", ...request };
  if (c.tool.needsOwner && c.authority !== "owner") {
    return { kind: "refused", code: "needs_owner_authority", why: "only the owner's own request can use this tool" };
  }
  // A live run on the owner's own word, calling the tool itself: never a module's own call, nor work anyone else began.
  if (c.tool.ownerGranted && (c.attempt === undefined || c.task === undefined || c.nested === true || c.policy !== null || c.authority !== "owner")) {
    return { kind: "refused", code: "needs_owner_authority", why: "an agent uses this tool only in work the owner started, with no one else's request behind it" };
  }
  if (c.spend.spentDay >= c.spend.limitDay || c.spend.spentMonth >= c.spend.limitMonth) {
    return { kind: "refused", code: "spend_limit", why: "the install's spend limit is reached" };
  }
  if (c.tool.ownerGranted) return { kind: "allow", review: "none", ownerGranted: true };
  return { kind: "allow", review: c.tool.access === "destructive" ? "destructive" : "none", ...(c.policy?.kind === "background" && discloses({ ...c, access: c.tool.access }) ? { discloses: true as const } : {}) };
}

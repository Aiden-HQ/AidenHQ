// The Agents door's reads and actions on the kernel's Board API: the roster and its attention strip, one agent's page, its chat,
// Costs, Flow and the sources' Resync and Replay. Saves go through kernel-settings.ts.
import { kernel, path, type C, type In, type Of } from "./kernel";

export type RosterAgent = Of<typeof C.RosterAgent>;
export type BehindRow = Of<typeof C.BehindRow>;
export type AgentPage = Of<typeof C.AgentPage>;
export type Chats = Of<typeof C.Chats>;
export type TaskRef = Of<typeof C.TaskRef>;
export type CostLedger = Of<typeof C.CostLedger>;
export type CostTop = Of<typeof C.CostTop>;
/** A Costs window: the last `days`, or a custom `from` to `to`; `bucket` cuts the series by hour or day (the kernel picks by span when absent). */
export type CostsQuery = { days: number; bucket?: "hour" | "day" } | { from: string; to: string; bucket?: "hour" | "day" };
export type FlowRead = Of<typeof C.Flow>;
export type Journey = Of<typeof C.Journey>;
export type Lifecycle = Of<typeof C.Lifecycle>;
export type Churn = Of<typeof C.Churn>;
export type FlowTotals = Of<typeof C.FlowTotals>;
export type WhyHit = Of<typeof C.WhyHit>;
export type IssueView = Of<typeof C.IssueView>;
export type TeammateRow = Of<typeof C.TeammateRow>;
export type Scorecard = Of<typeof C.Scorecard>;
export type AgentMemory = Of<typeof C.AgentMemory>;
type Ok = Of<typeof C.Ok>;

export const agentsApi = {
  read: () => kernel.get<Of<typeof C.Agents>>("/api/agents"),
  page: (key: string) => kernel.get<AgentPage>(path`/api/agents/${key}`),
  chats: (key: string) => kernel.get<Chats>(path`/api/agents/${key}/chats`),
  /** The thread of a chat task: its comments are the history. */
  thread: (task: string) => kernel.get<IssueView>(path`/api/tasks/${task}`),
  say: (key: string, body: string) => kernel.post<Of<typeof C.Posted>>(path`/api/agents/${key}/chat`, { body }),
  /** A subscription that fell behind the log's retention starts again from now. */
  resync: (subscription: string) => kernel.post<Ok>(path`/api/subscriptions/${subscription}/resync`),
  /** Re-delivers one poisoned or skipped event. */
  replay: (subscription: string, position: string) => kernel.post<Ok>(path`/api/subscriptions/${subscription}/replay`, { position }),
  why: (q: string) => kernel.get<Of<typeof C.Why>>("/api/why", { q }),
  costs: (q: CostsQuery) => kernel.get<CostLedger>("/api/costs", q),
  /** Where one agent's or one model's spend in the window went. */
  costsTop: (q: CostsQuery, focus: { agent: string } | { model: string }) => kernel.get<CostTop>("/api/costs/top", { ...q, ...focus }),
  flow: (days: number) => kernel.get<FlowRead>("/api/flow", { days }),
  memory: (key: string) => kernel.get<AgentMemory>(path`/api/agents/${key}/memory`),
  scorecard: (key: string) => kernel.get<Scorecard>(path`/api/agents/${key}/scorecard`),
  /** Pause and stop now: the pause is a settings save on `base` (its `revision` is what Undo takes); each running attempt stops. */
  stop: (key: string, base: number) => kernel.post<Of<typeof C.AgentStopped>>(path`/api/agents/${key}/stop`, { base } satisfies In<typeof C.AgentStop>),
  teammates: () => kernel.get<Of<typeof C.Teammates>>("/api/teammates"),
  /** Sets a teammate on the team up: its paused routines (and its staff's) resume, as one settings save. */
  start: (ref: string) => kernel.post<Of<typeof C.TeammateStarted>>(path`/api/teammates/${ref}/start`),
  /** Where a teammate's first look stands and what it filed. */
  trial: (ref: string) => kernel.get<Of<typeof C.TeammateTrial>>(path`/api/teammates/${ref}/trial`),
  /** Runs a failed first look again. */
  retry: (ref: string) => kernel.post<Of<typeof C.TeammateRetried>>(path`/api/teammates/${ref}/retry`),
};

/** The agent's teammate card (job, face, staff), or null for a hidden agent. */
export const teammateOf = (a: RosterAgent) => a.teammate;

/** A teammate: an agent with a `teammate:` card. Everything else is hidden staff: never in Home's team, Team, hiring or "@". */
export const isTeammate = (a: RosterAgent) => a.teammate != null;

/** Whether the agent takes chat: a teammate (it has a card) or one whose chat already exists. `hasChat` alone is only "a chat task exists": the kernel makes it on the first message. */
export const takesChat = (a: RosterAgent) => a.hasChat || a.teammate != null;

/** The revision of one of the agent's fields as its page shows it. */
export const agentRev = (page: AgentPage, field: string) => page.settings.find((r) => r.subject.kind === "agent" && r.subject.field === field)?.rev ?? 0;

/** One agent field as a change to save on the revision the caller showed, so a change made elsewhere since is refused as stale. */
export const agentChange = (agent: string, field: string, value: unknown, base: number) => ({ subject: { kind: "agent" as const, agent, field }, value, base });

/** The revision of a roster agent's `enabled` field as the roster showed it. */
export const enabledRev = (a: RosterAgent) => a.revs.enabled;

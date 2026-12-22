// The Agents door's reads and actions on the kernel's Board API: the roster and its attention strip, one agent's page, its chat,
// Costs, Flow and the sources' Resync and Replay. Saves go through kernel-settings.ts.
import { api, type C, type Of } from "./kernel";

export type RosterAgent = Of<typeof C.RosterAgent>;
export type BehindRow = Of<typeof C.BehindRow>;
export type Attention = Of<typeof C.Attention>;
export type AgentPage = Of<typeof C.AgentPage>;
export type AgentServices = Of<typeof C.AgentServices>;
export type ServiceRow = Of<typeof C.ServiceRow>;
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

export const agentsApi = {
  read: () => api("GET /api/agents"),
  page: (key: string) => api("GET /api/agents/:key", { params: { key } }),
  /** A subscription that fell behind the log's retention starts again from now. */
  resync: (subscription: string) => api("POST /api/subscriptions/:id/resync", { params: { id: subscription } }),
  /** Re-delivers one poisoned or skipped event. */
  replay: (subscription: string, position: string) => api("POST /api/subscriptions/:id/replay", { params: { id: subscription }, input: { position } }),
  why: (q: string) => api("GET /api/why", { input: { q } }),
  costs: (q: CostsQuery) => api("GET /api/costs", { input: q }),
  /** Where one agent's or one model's spend in the window went. */
  costsTop: (q: CostsQuery, focus: { agent: string } | { model: string }) => api("GET /api/costs/top", { input: { ...q, ...focus } }),
  flow: (days: number) => api("GET /api/flow", { input: { days } }),
  memory: (key: string) => api("GET /api/agents/:key/memory", { params: { key } }),
  scorecard: (key: string) => api("GET /api/agents/:key/scorecard", { params: { key } }),
  /** Pause and stop now: the pause is a settings save on `base` (its `revision` is what Undo takes); each running attempt stops. */
  stop: (key: string, base: number) => api("POST /api/agents/:key/stop", { params: { key }, input: { base } }),
  teammates: () => api("GET /api/teammates"),
  /** Sets a teammate on the team up: its paused routines (and its staff's) resume, as one settings save. */
  start: (ref: string) => api("POST /api/teammates/:ref/start", { params: { ref } }),
  /** Where a teammate's first look stands and what it filed. */
  trial: (ref: string) => api("GET /api/teammates/:ref/trial", { params: { ref } }),
  /** Runs a failed first look again. */
  retry: (ref: string) => api("POST /api/teammates/:ref/retry", { params: { ref } }),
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

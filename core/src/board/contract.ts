// The Board's one typed contract: a Zod schema per route input and output, plus the row types the web renders. The web
// imports this file only, type-only (dependency-cruiser `web-contract-only`). Names follow the web's own types, so the
// port keeps component props. Ids are strings on the wire.
import { z } from "zod";

export { RefusalBody } from "./route.ts";

// --- Session and sign-in (Task 6) ---

export const Login = z.enum(["password", "oidc"]);
export const SignInOptions = z.object({ login: Login, issuer: z.string().nullable() });
const Credentials = z.object({ email: z.string().max(320), password: z.string().max(1024) });
// The second step: the authenticator's code, or one of the owner's single-use backup codes.
export const SignInInput = z.union([Credentials.extend({ totp: z.string().regex(/^\d{6}$/) }), Credentials.extend({ backupCode: z.string().min(1).max(64) })]);
export const SessionView = z.object({ user: z.string(), name: z.string(), role: z.enum(["owner", "member"]), ready: z.boolean(), login: Login });
export const SessionRow = z.object({ id: z.string(), created: z.string(), seen: z.string(), expires: z.string(), agent: z.string().nullable() });
export const Sessions = z.object({ sessions: z.array(SessionRow) });
export const McpClient = z.object({ id: z.string(), client: z.string(), name: z.string(), lastUsed: z.string().nullable() });
export const McpClients = z.object({ clients: z.array(McpClient) });
export const BackupCodesInput = z.object({ password: z.string().max(1024) });
export const BackupCodes = z.object({ codes: z.array(z.string()) });
export const DeviceDecision = z.object({ digest: z.string(), decision: z.enum(["approve", "reject"]), reason: z.string().max(2000).optional() });
export const Decided = z.object({ id: z.string(), state: z.enum(["approved", "rejected"]) });
export const ConsentInput = z.object({ accept: z.boolean(), oauth_query: z.string() });

// --- Tasks: fields, search (Task 5) and the board (Task 7) ---

export const Bucket = z.enum(["triage", "today", "tomorrow", "later", "backlog"]);
export const Priority = z.enum(["none", "low", "medium", "high", "urgent"]);
export const SearchHit = z.object({ id: z.string(), identifier: z.string(), title: z.string(), status: z.string() });
export const SearchResult = z.object({ rows: z.array(SearchHit), semantic: z.boolean() });
export const SearchQuery = z.object({ q: z.string().trim().min(1).max(200), limit: z.coerce.number().int().min(1).max(100).default(30) });
// Each field present is changed; `null` clears the bucket, the planned day or the rank.
export const TaskPlan = z.object({
  bucket: Bucket.nullable().optional(),
  planOn: z.iso.date().nullable().optional(),
  rank: z.number().nullable().optional(),
  labels: z.array(z.string().max(60)).max(20).optional(),
  priority: Priority.optional(),
  // The day a moved task entered its bucket: only Undo sends it, so a task returned to Today keeps its carried-over count.
  since: z.iso.date().nullable().optional(),
});
// The values `plan` replaced: Undo is one more plan with them.
export const Planned = z.object({ undo: z.object({ bucket: Bucket.nullable(), planOn: z.string().nullable(), rank: z.number().nullable(), labels: z.array(z.string()), priority: Priority, since: z.string().nullable() }) });
export const TaskMerge = z.object({ into: z.uuid() });

// --- Home (Task 7) ---

const Id = z.string();
// An ISO instant on the wire.
const At = z.string();
export type Bucket = z.infer<typeof Bucket>;
export const BUCKETS: Bucket[] = Bucket.options;
export const Lane = z.enum(["working", "needs_you", "blocked", "queued", "done_today"]);
export type Lane = z.infer<typeof Lane>;
const TaskStatus = z.enum(["open", "waiting_owner", "done", "cancelled"]);
export const Label = z.object({ name: z.string(), color: z.string() });
export type Label = z.infer<typeof Label>;
export const TaskRef = z.object({ id: Id, identifier: z.string(), title: z.string() });
export type TaskRef = z.infer<typeof TaskRef>;
export const FaceRef = z.object({ key: z.string(), name: z.string() });
export type FaceRef = z.infer<typeof FaceRef>;
/** "me" is the owner; any other key is an agent id. */
export const Assignee = z.object({ key: z.string(), kind: z.enum(["me", "agent"]), name: z.string(), model: z.string().optional() });
export type Assignee = z.infer<typeof Assignee>;
export const Working = z.object({ agent: z.string(), since: At.nullable(), queued: z.boolean() });
export type Working = z.infer<typeof Working>;
export const Recurring = z.object({ schedule: Id, cron: z.string(), tz: z.string(), nextRunAt: At.nullable(), paused: z.boolean() });
export type Recurring = z.infer<typeof Recurring>;

export const Card = z.object({
  id: Id,
  identifier: z.string(),
  title: z.string(),
  status: TaskStatus,
  priority: Priority,
  labels: z.array(Label),
  assignee: z.string().nullable(),
  assigneeName: z.string(),
  /** The agent that filed it, when an agent did. */
  filedBy: z.string().nullable(),
  executor: z.object({ model: z.string().optional(), effort: z.string().optional() }).optional(),
  unread: z.boolean(),
  createdAt: At,
  activityAt: At,
  scheduled: z.object({ date: z.string(), bucket: Bucket }).optional(),
  /** In Today: workdays carried over unfinished. */
  carried: z.number().optional(),
  working: Working.optional(),
  recurring: Recurring.optional(),
  projectId: Id.nullable(),
  parent: Id.nullable(),
});
export type Card = z.infer<typeof Card>;
/** One agent task in its lane; `failed` marks work that stopped on an error and waits for a retry. */
export const WorkCard = Card.extend({ lane: Lane, failed: z.boolean(), openChildren: z.number(), closedAt: At.nullable() });
export type WorkCard = z.infer<typeof WorkCard>;
export const SpendNow = z.object({ day: z.object({ spent: z.number(), cap: z.number() }), month: z.object({ spent: z.number(), cap: z.number() }) });
export type SpendNow = z.infer<typeof SpendNow>;
export const ScheduledRow = z.object({ id: Id, agent: FaceRef, title: z.string(), cron: z.string(), tz: z.string(), nextRunAt: At.nullable(), lastRunAt: At.nullable(), paused: z.boolean(), task: Id.nullable(), revs: z.object({ paused: z.number(), cron: z.number(), tz: z.number() }) });
export type ScheduledRow = z.infer<typeof ScheduledRow>;
export const Board = z.object({
  buckets: z.record(Bucket, z.array(Card)),
  work: z.array(WorkCard),
  done: z.array(Card),
  schedules: z.array(ScheduledRow),
  assignees: z.array(Assignee),
  labels: z.array(Label),
  projects: z.array(z.object({ id: Id, name: z.string() })),
  asOf: At,
  timezone: z.string(),
  timeFormat: z.enum(["12h", "24h"]),
  agentsActive: z.number(),
  spend: SpendNow.nullable(),
});
export type Board = z.infer<typeof Board>;

export const CommentView = z.object({
  id: Id,
  body: z.string(),
  kind: z.enum(["comment", "notice"]),
  author: z.object({ kind: z.enum(["me", "user", "agent", "connector", "schedule", "system"]), name: z.string() }),
  /** Not the owner's own words: shown fenced as data. */
  untrusted: z.boolean(),
  createdAt: At,
});
export type CommentView = z.infer<typeof CommentView>;
export const FileView = z.object({ id: Id, name: z.string(), type: z.string(), size: z.number() });
export type FileView = z.infer<typeof FileView>;
const TaskWait = z.object({ kind: z.enum(["reply", "decision", "delivery"]), since: At, toOwner: z.boolean(), write: Id.optional() });
const AttemptRow = z.object({ id: Id, agent: z.string(), state: z.string(), startedAt: At, endedAt: At.nullable(), why: z.string().nullable() });

/** Text that did not come from the owner: shown as data, never as instructions. */
export const Fenced = z.object({ text: z.string(), untrusted: z.boolean() });
export type Fenced = z.infer<typeof Fenced>;
export const DecisionState = z.enum(["pending", "approved", "rejected", "expired", "cancelled"]);
export const WriteState = z.enum(["intent", "awaiting_decision", "sending", "delivered", "failed", "unknown", "refused", "cancelled"]);
export const DecisionRow = z.object({
  /** The write's id. */
  id: Id,
  decision: z.object({ id: Id, state: DecisionState, digest: z.string(), expiresAt: At }).nullable(),
  task: TaskRef.nullable(),
  agent: FaceRef.nullable(),
  connection: z.string(),
  tool: z.string(),
  state: WriteState,
  decidedBy: z.string().nullable(),
  via: z.string().nullable(),
  reason: z.string().nullable(),
  outcome: z.string().nullable(),
  createdAt: At,
});
export type DecisionRow = z.infer<typeof DecisionRow>;

export const IssueView = Card.extend({
  description: z.string(),
  bucket: Bucket.nullable(),
  lane: Lane.nullable(),
  comments: z.array(CommentView),
  files: z.array(FileView),
  parentRef: TaskRef.nullable(),
  children: z.array(TaskRef.extend({ status: TaskStatus })),
  waiting: TaskWait.nullable(),
  /** Pending cards on this task. */
  decisions: z.array(DecisionRow),
  attempts: z.array(AttemptRow),
  mergedInto: TaskRef.nullable(),
});
export type IssueView = z.infer<typeof IssueView>;

export const TaskCreate = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().max(20_000).optional(),
  /** "me" or an agent id. */
  assignee: z.string(),
  parent: Id.optional(),
  project: z.string().optional(),
  labels: z.array(z.string().min(1).max(60)).max(20).optional(),
  priority: Priority.optional(),
  bucket: Bucket.optional(),
  planOn: z.iso.date().optional(),
});
export const TaskCreated = z.object({ id: Id, identifier: z.string() });
export const TaskComment = z.object({ body: z.string().trim().min(1).max(20_000) });
export const TaskAssign = z.object({ to: z.string(), note: z.string().trim().max(20_000).optional() });
export const TaskClose = z.object({ as: z.enum(["done", "cancelled"]).default("done") });
export const TaskAttach = z.object({ name: z.string().min(1).max(200), mime: z.string().min(1).max(100), data: z.string() });
export const TaskRecurring = z.object({ cron: z.string().min(1).max(100), tz: z.string().min(1).max(60) });
export const WriteResolve = z.object({ outcome: z.enum(["delivered", "failed"]) });
export const DecisionDecide = DeviceDecision;
export const ScheduleRun = z.object({ request: z.uuid() });
export const ChatMessage = z.object({ body: z.string().trim().min(1).max(20_000) });
export const Posted = z.object({ task: Id, comment: Id });
export const Resolved = z.object({ id: Id });
export const RunStarted = z.object({ task: Id });
export const RecurringSet = z.object({ schedule: Id });

export const NeedRow = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("answer"), id: Id, since: At, task: TaskRef, agent: FaceRef.nullable(), question: Fenced }),
  z.object({ kind: z.literal("approval"), id: Id, since: At, task: TaskRef.nullable(), agent: FaceRef.nullable(), decision: DecisionRow }),
  z.object({ kind: z.literal("open"), id: Id, since: At, task: TaskRef, agent: FaceRef.nullable() }),
  z.object({ kind: z.literal("failed"), id: Id, since: At, task: TaskRef, agent: FaceRef, why: Fenced.nullable() }),
  z.object({ kind: z.literal("delivery"), id: Id, since: At, task: TaskRef, agent: FaceRef.nullable(), write: Id }),
]);
export type NeedRow = z.infer<typeof NeedRow>;
export const Waiting = z.object({ id: Id, task: TaskRef, ageDays: z.number(), quietDays: z.number() });
export type Waiting = z.infer<typeof Waiting>;
export const SinceItem = z.object({ text: Fenced, at: At, task: TaskRef.nullable(), agent: FaceRef.nullable(), kind: z.enum(["done", "closed", "fyi"]) });
export type SinceItem = z.infer<typeof SinceItem>;
export const AgentState = z.enum(["working", "queued", "waiting", "idle", "failing", "paused"]);
export type AgentState = z.infer<typeof AgentState>;
export const Today = z.object({ timezone: z.string(), events: z.array(z.object({ id: Id, start: At, title: z.string(), all_day: z.boolean(), url: z.string().optional(), prep: z.string().optional() })) });
export type Today = z.infer<typeof Today>;
export const GetStarted = z.object({
  phase: z.enum(["open", "done"]),
  steps: z.array(z.object({ id: z.enum(["model", "teammate", "reach"]), state: z.enum(["todo", "done"]) })),
  model: z.object({ ready: z.boolean(), state: z.enum(["ready", "quota", "auth"]) }),
  teammate: FaceRef.nullable(),
  reach: z.object({ set: z.boolean(), transports: z.array(z.string()) }),
});
export type GetStarted = z.infer<typeof GetStarted>;
export const Home = z.object({
  asOf: At,
  greeting: z.object({ needs: z.number() }),
  needs: z.object({ total: z.number(), rows: z.array(NeedRow) }),
  waiting: z.object({ total: z.number(), rows: z.array(Waiting) }),
  /** Past the retention watermark `clamped` is true and `from` is that watermark: the window began earlier than the log reaches, and `total` is null. */
  since: z.object({ position: z.string(), from: z.string(), clamped: z.boolean(), total: z.number().nullable(), items: z.array(SinceItem) }),
  today: Today.optional(),
  /** Left out when no connection-status port is wired. */
  getStarted: GetStarted.optional(),
  team: z.array(z.object({ agent: FaceRef, state: AgentState })),
});
export type Home = z.infer<typeof Home>;
// `ref` is task:<id> or decision:<id>; `until: null` wakes it at once.
export const HomeSnooze = z.object({ ref: z.string().max(80), until: z.iso.datetime({ offset: true }).nullable() });
// The newest event position the owner has seen.
export const HomeSeen = z.object({ position: z.string().regex(/^\d{1,18}$/) });

// --- Agents, decisions, costs, flow, trace (Task 7) ---

// --- Settings rows, shared by the agent page and the settings API ---
const SubjectWire = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("setting"), key: z.string() }),
  z.object({ kind: z.literal("agent"), agent: z.string(), field: z.string() }),
  z.object({ kind: z.literal("grant"), agent: z.string(), connection: z.string() }),
  z.object({ kind: z.literal("schedule"), schedule: z.string(), field: z.string() }),
  z.object({ kind: z.literal("module"), module: z.string() }),
]);
const Scalar = z.union([z.string(), z.number(), z.boolean()]);
export const SettingDeclWire = z.object({
  title: z.string(),
  doc: z.string().optional(),
  type: z.enum(["string", "number", "boolean", "url", "object", "array"]).optional(),
  default: z.unknown().optional(),
  values: z.array(Scalar).optional(),
  pattern: z.string().optional(),
  host: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  whole: z.boolean().optional(),
  exclusiveMin: z.boolean().optional(),
  entry: z.string().optional(),
  writers: z.array(z.string()).optional(),
  required: z.boolean().optional(),
  install: z.boolean().optional(),
  apply: z.enum(["live", "host"]).optional(),
  when: z.record(z.string(), Scalar).optional(),
});
export type SettingDeclWire = z.infer<typeof SettingDeclWire>;
export const SettingRow = z.object({
  subject: SubjectWire,
  key: z.string(),
  value: z.unknown(),
  default: z.unknown().optional(),
  rev: z.number(),
  overridden: z.boolean(),
  decl: SettingDeclWire.optional(),
  /** False while a `when` condition is unmet. */
  active: z.boolean(),
  host: z.enum(["pending", "applied", "failed", "waiting_updater"]).optional(),
});
export type SettingRow = z.infer<typeof SettingRow>;

// --- Agents ---
/** Each agent field's settings revision (absent = 0): the `base` a save of that field sends. */
export const AgentRevs = z.object({ enabled: z.number(), max_parallel: z.number(), models: z.number() });
export type AgentRevs = z.infer<typeof AgentRevs>;
/** A teammate's face: a face-kit spec from its manifest, or null (the web hashes features from the key). */
const TeammateFace = z.object({ kit: z.record(z.string(), z.union([z.string(), z.number()])) }).nullable();
/** An agent's `teammate:` block: what the owner meets it as. Hidden staff have none. */
export const TeammateCard = z.object({ job: z.string(), sample: z.string(), face: TeammateFace, staff: z.array(z.string()) });
export type TeammateCard = z.infer<typeof TeammateCard>;
export const RosterAgent = z.object({
  id: Id,
  key: z.string(),
  name: z.string(),
  model: z.string(),
  reportsTo: Id.nullable(),
  state: AgentState,
  /** Failing: the latest failure's reason. */
  stateNote: z.string().optional(),
  running: z.number(),
  queued: z.number(),
  workingSince: At.nullable(),
  maxParallel: z.number(),
  schedules: z.array(z.object({ id: Id, title: z.string(), paused: z.boolean(), nextRunAt: At.nullable() })),
  lastRunAt: At.nullable(),
  lastRunStatus: z.string().nullable(),
  hasChat: z.boolean(),
  /** Null for hidden staff, and when no module registry is wired. */
  teammate: TeammateCard.nullable(),
  revs: AgentRevs,
});
export type RosterAgent = z.infer<typeof RosterAgent>;
/** A subscription that fell behind the log's retention: Resync gives it a fresh start. */
export const BehindRow = z.object({ id: Id, agent: FaceRef, kinds: z.array(z.string()), sources: z.array(z.string()), position: z.string() });
export type BehindRow = z.infer<typeof BehindRow>;
export const Attention = z.object({
  failed: z.array(z.object({ task: TaskRef, agent: FaceRef, since: At, why: Fenced.nullable() })),
  idle: z.array(z.object({ task: TaskRef, agent: FaceRef, since: At })),
  behind: z.array(BehindRow),
});
export type Attention = z.infer<typeof Attention>;
export const Agents = z.object({ roster: z.array(RosterAgent), attention: Attention });
export type Agents = z.infer<typeof Agents>;
/** `rev`: the grant subject's revision, the `base` a save of it sends. */
export const GrantConnection = z.object({ id: z.string(), rev: z.number(), tools: z.array(z.object({ name: z.string(), class: z.enum(["read", "write", "destructive"]), granted: z.boolean() })) });
export type GrantConnection = z.infer<typeof GrantConnection>;
export const TaskRow = z.object({ task: TaskRef, status: TaskStatus, updatedAt: At });
export type TaskRow = z.infer<typeof TaskRow>;
export const ActivityItem = z.object({ at: At, kind: z.string(), task: TaskRef.nullable() });
export type ActivityItem = z.infer<typeof ActivityItem>;
export const AgentPage = z.object({
  profile: RosterAgent,
  handbook: z.string(),
  rules: z.string().nullable(),
  grants: z.array(GrantConnection),
  settings: z.array(SettingRow),
  activity: z.array(ActivityItem),
  tasks: z.array(TaskRow),
  behind: z.array(BehindRow),
  chatTask: Id.nullable(),
});
export type AgentPage = z.infer<typeof AgentPage>;
export const ChatRow = z.object({ task: TaskRef, open: z.boolean(), updatedAt: At });
export type ChatRow = z.infer<typeof ChatRow>;
export const Chats = z.object({ current: Id.nullable(), earlier: z.array(ChatRow) });

// --- Agents door: teammates, memory, scorecard, stop now, a module page's contents ---
/** `ref` is `<module>:<key>`, what start takes; `connections` are its module's connections not yet connected. */
export const TeammateRow = z.object({ ref: z.string(), key: z.string(), name: z.string(), job: z.string(), sample: z.string(), module: z.string(), onTeam: z.boolean(), connections: z.array(z.string()), face: TeammateFace, staff: z.array(z.string()) });
export type TeammateRow = z.infer<typeof TeammateRow>;
/** `first`: the teammate Get started recommends. */
export const Teammates = z.object({ rows: z.array(TeammateRow), first: z.string().nullable() });
export type Teammates = z.infer<typeof Teammates>;
/** `trial: false` skips the teammate's first look at the owner's data. */
export const TeammateStart = z.object({ trial: z.boolean().default(true) });
/** How many first-look runs were filed now (0 when they already ran or are still owed). */
export const TeammateStarted = z.object({ trials: z.number() });
/** `on`: in use; `needs`: set up but not working yet; `off`: not set up. `manage` is the module page that sets it up. */
export const ReachRow = z.object({ id: z.string(), label: z.string(), kind: z.enum(["app", "address"]), state: z.enum(["on", "needs", "off"]), detail: z.string(), address: z.array(z.string()).optional(), manage: z.object({ module: z.string(), page: z.string().optional() }) });
export type ReachRow = z.infer<typeof ReachRow>;
/** `address`: some way is on with an address; `bot`: the channel's own bot is connected. */
export const TeammateReach = z.object({ rows: z.array(ReachRow), address: z.boolean(), bot: z.boolean() });
export type TeammateReach = z.infer<typeof TeammateReach>;
/** The agent's live memory, newest first; `updated`: its last change (a note or a forget). */
export const AgentMemory = z.object({ facts: z.array(z.object({ date: z.string(), src: z.string(), fact: z.string() })), updated: At.nullable() });
export type AgentMemory = z.infer<typeof AgentMemory>;
/** One agent's last 7 owner days against the 7 before. `cost.billed`: every charge in the week carried its real price. */
export const Scorecard = z.object({
  window: z.object({ from: z.string(), days: z.number() }),
  done: z.object({ count: z.number(), prior: z.number(), tasks: z.array(TaskRef) }),
  approvals: z.object({ filed: z.number(), rejected: z.number(), priorRejected: z.number() }),
  runsFailed: z.number(),
  cost: z.object({ usd: z.number(), prior: z.number(), perDone: z.number().nullable(), billed: z.boolean() }),
  daily: z.array(z.object({ day: z.string(), done: z.number(), usd: z.number() })),
});
export type Scorecard = z.infer<typeof Scorecard>;
/** Pause and stop now: `base` is the agent's `enabled` revision. */
export const AgentStop = z.object({ base: z.number().int().min(0) });
/** The pause's settings revision (Undo resumes) and how many running attempts were stopped. */
export const AgentStopped = z.object({ revision: z.string(), stopped: z.number() });
const ContentsRoutine = z.object({ id: Id, key: z.string(), title: z.string(), agent: FaceRef.nullable(), cron: z.string().nullable(), tz: z.string().nullable(), paused: z.boolean(), nextRunAt: At.nullable(), revs: z.object({ paused: z.number(), cron: z.number(), tz: z.number() }) });
/** A module page's Contents: its connections, routines and README (null when the module isn't loaded or has none). */
export const ModuleContents = z.object({
  connections: z.array(z.object({ name: z.string(), status: z.enum(["connected", "needs_connect", "problem", "disabled"]), problem: z.string().nullable() })),
  routines: z.array(ContentsRoutine),
  readme: z.string().nullable(),
});
export type ModuleContents = z.infer<typeof ModuleContents>;

// --- Decisions ---
export const DecisionsList = z.object({ rows: z.array(DecisionRow) });
export const ExplainQuery = z.object({ full: z.enum(["true", "false"]).optional() });
export const Explanation = z.object({
  id: Id,
  sentence: z.string(),
  decider: z.object({ kind: z.enum(["code", "reviewer", "owner", "pending-owner", "none"]), words: z.string() }),
  path: z.array(z.string()),
  review: z.object({ note: z.string() }).nullable(),
  ownerReason: z.string().nullable(),
  asked: Fenced.nullable(),
  // Everything the digest covers; `partial` when a part was cut to its preview (`full=true` reads it whole).
  request: z.object({ connection: z.string(), tool: z.string(), account: z.string().nullable(), args: Fenced, rendered: Fenced.nullable(), partial: z.boolean() }),
  digest: z.string(),
  outcome: z.object({ ok: z.boolean(), text: z.string() }).nullable(),
});
export type Explanation = z.infer<typeof Explanation>;

// --- Costs (main views only) ---
export const LedgerMetrics = z.object({ usd: z.number(), calls: z.number(), input: z.number(), cached: z.number(), output: z.number() });
export type LedgerMetrics = z.infer<typeof LedgerMetrics>;
export const LedgerPeriod = z.object({ usd: z.number(), calls: z.number(), prev: z.number().nullable() });
export const CostLedger = z.object({
  from: At,
  to: At,
  overview: z.object({
    today: LedgerPeriod,
    week: LedgerPeriod,
    month: LedgerPeriod,
    limits: SpendNow.nullable(),
    todayByAgent: z.array(z.object({ agentId: Id, name: z.string(), usd: z.number() })),
  }),
  totals: LedgerMetrics,
  models: z.array(LedgerMetrics.extend({ model: z.string() })),
  agents: z.array(LedgerMetrics.extend({ agentId: Id, name: z.string(), model: z.string().nullable(), today: z.number() })),
  features: z.array(LedgerMetrics.extend({ feature: z.string() })),
  series: z.array(z.object({ t: z.string(), model: z.string(), usd: z.number(), calls: z.number() })),
});
export type CostLedger = z.infer<typeof CostLedger>;

// --- Flow (journeys only) ---
export const Journey = z.object({
  task: TaskRef,
  status: TaskStatus,
  agent: FaceRef.nullable(),
  startedAt: At,
  lastAt: At,
  events: z.array(z.object({ at: At, kind: z.string() })),
  attempts: z.number(),
  failed: z.number(),
});
export type Journey = z.infer<typeof Journey>;
export const Flow = z.object({ journeys: z.array(Journey) });
export type Flow = z.infer<typeof Flow>;

// --- Trace ---
export const RunTrace = z.object({
  id: Id,
  agent: FaceRef,
  task: TaskRef,
  state: z.string(),
  why: z.string().nullable(),
  startedAt: At,
  endedAt: At.nullable(),
  durationMs: z.number().nullable(),
  outputs: z.array(z.object({ step: z.string(), at: At, text: z.string() })),
  writes: z.array(z.object({ id: Id, connection: z.string(), tool: z.string(), state: WriteState })),
  usd: z.number(),
  ledger: z.array(z.object({ at: At, step: z.string(), model: z.string().nullable(), input: z.number(), cached: z.number(), output: z.number(), usd: z.number(), status: z.string() })),
});
export type RunTrace = z.infer<typeof RunTrace>;

// --- Sources (why didn't it arrive, resync, replay) ---
export const WhyHit = z.object({
  outcome: z.string(),
  at: At,
  scope: z.string().nullable(),
  subscription: Id.nullable(),
  /** A poisoned or skipped event's position: Replay re-delivers it. */
  position: z.string().nullable(),
  detail: z.string().nullable(),
  resolved: z.boolean(),
});
export type WhyHit = z.infer<typeof WhyHit>;
export const WhyInput = z.object({ q: z.string().min(1).max(200), limit: z.coerce.number().int().min(1).max(100).default(30) });
export const Why = z.object({ hits: z.array(WhyHit) });
export const Replay = z.object({ position: z.string().regex(/^\d{1,18}$/) });

// --- Settings (Task 7) ---
export const RevisionRow = z.object({
  id: Id,
  seq: z.number(),
  by: z.object({ kind: z.string(), name: z.string() }),
  via: z.string(),
  undoes: Id.nullable(),
  hostState: z.string().nullable(),
  at: At,
  changes: z.array(z.object({ subject: z.string(), before: z.unknown(), after: z.unknown() })),
});
export type RevisionRow = z.infer<typeof RevisionRow>;
export const SettingsRead = z.object({ rows: z.array(SettingRow), revisions: z.array(RevisionRow) });
export type SettingsRead = z.infer<typeof SettingsRead>;
export const SettingsScope = z.object({ scope: z.string().min(1).max(63).default("core") });
// `null` resets to the default; a missing value is refused, never read as a reset.
const Value = z.unknown().refine((v) => v !== undefined, "a value is required (null resets to the default)");
export const SettingsSave = z.object({
  changes: z.array(z.object({ subject: SubjectWire, value: Value, base: z.number().int().min(0) })).min(1).max(50),
  /** A module page's proposal: limited to that page's own keys. */
  page: z.string().optional(),
});
export const SettingsSaved = z.object({ revision: z.string(), rev: z.record(z.string(), z.number()) });
export type SettingsSaved = z.infer<typeof SettingsSaved>;
export const SettingsUndo = z.object({ revision: z.uuid() });
export const RevisionsQuery = z.object({ subject: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(30) });
export const Revisions = z.object({ revisions: z.array(RevisionRow) });

export const Ok = z.object({ ok: z.literal(true) });

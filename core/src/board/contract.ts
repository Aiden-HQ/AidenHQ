// The Board's one typed contract: a Zod schema per route input and output, plus the row types the web renders. The web
// imports this file only, type-only (dependency-cruiser `web-contract-only`). Names follow the web's own types, so the
// port keeps component props. Ids are strings on the wire.
import { z } from "zod";
import { MODULE_NAME } from "../../sdk/src/manifest.ts";
import { BRINGS } from "../../sdk/src/state-names.ts";
import { Batch, BoardAction, NOTE_MAX, Report } from "../kinds/telemetry.ts";


// The refusal as the web and the owner MCP see it: code, why, and a SaveRefusal's subject, value and rev.
export const RefusalBody = z.object({
  code: z.string(),
  why: z.string(),
  subject: z.string().optional(),
  value: z.unknown().optional(),
  rev: z.number().optional(),
  errors: z.array(z.object({ field: z.string(), message: z.string() })).optional(),
});
export type RefusalBody = z.infer<typeof RefusalBody>;
// Extra query keys (a cache buster) are dropped.
const NoInput = z.object({});
// A task attachment: 25 MiB decoded, sent base64 inside JSON (4/3 of it, plus the fields), by the Board or the owner MCP's attach_file.
export const UPLOAD_MAX = 34 * 1024 * 1024;
/** A dictation's caps: the board stops recording at the length; the kernel refuses past the size. */
export const AUDIO_MAX_SECONDS = 300;
export const AUDIO_MAX_BYTES = 8 * 1024 * 1024;
/** The characters one read-aloud request takes; the board sends a longer reply in pieces. */
const SAY_MAX_CHARS = 2000;

// --- Session and sign-in ---

export const Login = z.enum(["password", "oidc"]);
export const SignInOptions = z.object({ login: Login, issuer: z.string().nullable() });
const Credentials = z.object({ email: z.string().max(320), password: z.string().max(1024) });
// The second step: the authenticator's code, or one of the owner's single-use backup codes.
export const SignInInput = z.union([Credentials.extend({ totp: z.string().regex(/^\d{6}$/) }), Credentials.extend({ backupCode: z.string().min(1).max(64) })]);
/** `build`: the running web build (its hashed entry script's name, "" when unknown); a tab on another build reloads. */
/** `recoveryNeeded`: the owner signs in through an identity provider and has no recovery code yet, so a backup could not be opened. */
export const SessionView = z.object({ user: z.string(), name: z.string(), role: z.enum(["owner", "member"]), ready: z.boolean(), login: Login, build: z.string(), recoveryNeeded: z.boolean() });
/** The owner's recovery code, shown once; it opens backups only once typed back. */
export const RecoveryCode = z.object({ code: z.string() });
const RecoveryConfirm = z.object({ code: z.string().max(200) });
/** `current`: the session this request came with ("This browser"). */
export const SessionRow = z.object({ id: z.string(), created: z.string(), seen: z.string(), expires: z.string(), agent: z.string().nullable(), current: z.boolean() });
export const Sessions = z.object({ sessions: z.array(SessionRow) });
export const McpClient = z.object({ id: z.string(), client: z.string(), name: z.string(), lastUsed: z.string().nullable() });
const McpClients = z.object({ clients: z.array(McpClient) });
const BackupCodesInput = z.object({ password: z.string().max(1024) });
const BackupCodes = z.object({ codes: z.array(z.string()) });
// `stale`: a reject clearing a stale or duplicate decision, which never counts as the owner's veto.
const DecisionDecide = z.object({ digest: z.string(), decision: z.enum(["approve", "reject"]), reason: z.string().max(2000).optional(), stale: z.boolean().optional() });
// A paired device's decision. A push device's tap also names the notification text it was made under, which must be the
// kernel's own for that decision.
const DeviceDecision = DecisionDecide.extend({ shown: z.string().max(8_000).optional() });
// A module's question (`owner.question`): `option` is the button's place. A paired device names the notification text it was tapped under.
const QuestionAnswer = z.object({ option: z.number().int().min(0).max(2) });
const DeviceAnswer = QuestionAnswer.extend({ shown: z.string().max(8_000).optional(), label: z.string().max(100).optional() });
const Answered = z.object({ answer: z.string() });
export const Decided = z.object({ id: z.string(), state: z.enum(["approved", "rejected"]) });
// The consent page's client: the name the app registered under (the app's own claim), null when it registered none.
const ConsentClientQuery = z.object({ client_id: z.string().min(1).max(2048) });
const ConsentClient = z.object({ name: z.string().nullable() });
export const ConsentInput = z.object({ accept: z.boolean(), oauth_query: z.string() });
// Enrolment: an account's first authenticator, before its first sign-in. Refused once one is confirmed.
export const EnrollInput = Credentials;
export const Enrolled = z.object({ uri: z.string() });
export const PasswordChange = z.object({ current: z.string().max(1024), password: z.string().max(1024) });

// First run's four steps, each bound to the one-time setup token (an unknown or missing one is a used link).
const SetupToken = z.string().min(16).max(200);
const FirstRunQuery = z.object({ token: z.string().max(200).default("") });
const FirstRunState = z.object({ step: z.enum(["account", "totp", "finish"]), email: z.string().nullable(), name: z.string().nullable() });
const FirstRunAccount = z.strictObject({ token: SetupToken, email: z.email(), name: z.string().trim().min(1).max(200), password: z.string().min(1).max(1_000) });
const FirstRunAccountMade = z.object({ ok: z.literal(true), enrolled: z.boolean() });
const FirstRunTotp = z.strictObject({ token: SetupToken, password: z.string().min(1).max(1_000) });
const FirstRunTotpAnswer = z.union([z.object({ enrolled: z.literal(true) }), z.object({ enrolled: z.literal(false), uri: z.string() })]);
// A setup link that was used, a wrong password, or a step already running.
const SETUP_LINK_STATUSES = { setup_link_used: 410, invalid_credentials: 401, busy: 409 };
const FirstRunFinish = z.strictObject({ token: SetupToken, password: z.string().min(1).max(1_000), totp_code: z.string().regex(/^\d{6}$/), openrouter_key: z.string().trim().min(8).max(500).optional() });

// --- People ---
/** `enrolled`: the account has confirmed an authenticator (a member signs in with it; until then they enrol at the sign-in page). */
export const Person = z.object({ id: z.string(), email: z.string(), name: z.string(), role: z.enum(["owner", "member"]), disabled: z.boolean(), enrolled: z.boolean() });
export const People = z.object({ people: z.array(Person) });
// A second person, as a member: they enrol an authenticator, then sign in with the password and its code.
export const PersonAdd = z.object({ email: z.string().max(320), name: z.string().trim().min(1).max(100), password: z.string().max(1024) });
const PersonAdded = z.object({ id: z.string() });
/** Ends (or restores) a member's access. */
const PersonChange = z.object({ disabled: z.boolean() });
/** An invitation for one address: a link the owner passes on, which that person opens to choose their name and password, once, before it expires. */
const InviteCreate = z.object({ email: z.string().max(320) });
export const Invite = z.object({ link: z.string(), expires: z.string() });
/** A member's new password, with the one-time link the owner gave them. */
export const PasswordReset = z.object({ code: z.string().min(1).max(1000), password: z.string().max(1024) });
export const InviteAccept = z.object({ code: z.string().min(1).max(1000), name: z.string().trim().min(1).max(100), password: z.string().max(1024) });

// --- Tasks: fields, search and the board ---

export const Bucket = z.enum(["triage", "today", "tomorrow", "later", "backlog"]);
export const Priority = z.enum(["none", "low", "medium", "high", "urgent"]);
const SearchHit = z.object({ id: z.string(), identifier: z.string(), title: z.string(), status: z.string() });
/** `more`: matches rank past this page (ask again with `offset` = the rows held). */
export const SearchResult = z.object({ rows: z.array(SearchHit), semantic: z.boolean(), more: z.boolean() });
/** The Tasks page's project, label and agent chips, applied before the page is cut: the same values and meanings as the board's chips (`none` = no project or no one, `me` = the owner's own). */
export const SearchFilter = z.object({ project: z.array(z.string()).optional(), label: z.array(z.string()).optional(), agent: z.array(z.string()).optional() });
export type SearchFilter = z.infer<typeof SearchFilter>;
const SearchQuery = z.object({ q: z.string().trim().min(1).max(200), filter: z.string().max(4000).optional().transform((s, ctx) => {
  if (s === undefined) return undefined;
  try { return SearchFilter.parse(JSON.parse(s)); } catch { ctx.addIssue({ code: "custom", message: "filter is not valid" }); return z.NEVER; }
}), limit: z.coerce.number().int().min(1).max(100).default(30), offset: z.coerce.number().int().min(0).max(500).default(0) });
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
/** A reassignment's Undo: who held the task (an agent's id, or `me`) and, for a task that was the owner's, the placement the hand-over cleared. */
const Assigned = z.object({ ok: z.literal(true), undo: z.object({ to: z.string(), plan: Planned.shape.undo.nullable() }) });
/** Each field present is changed: a task's own words, its project (by name; null clears it) and the model and effort it runs on instead of its agent's (null clears it). */
export const TaskEdit = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(20_000).optional(),
  project: z.string().max(200).nullable().optional(),
  // `provider`: the model provider the pick belongs to; on another provider the task runs on its agent's own pick.
  executor: z.object({ model: z.string().min(1).max(200).optional(), effort: z.string().regex(/^[a-z]{1,20}$/).optional(), provider: z.enum(["openrouter", "chatgpt", "claude"]).optional() }).nullable().optional(),
});
/** The owner's tasks in the order they are to rank, first on top; `move` first plans one of them (a drop from another column). */
const TaskOrder = z.object({ ids: z.array(z.uuid()).min(1).max(1000), move: z.object({ task: z.uuid(), bucket: Bucket, planOn: z.iso.date().nullable().optional(), since: z.iso.date().nullable().optional() }).optional() });
/** What a `move` replaced (the web's Undo is one more plan with it), or null without one. */
export const Ordered = z.object({ undo: Planned.shape.undo.nullable() });
const TaskMerge = z.object({ into: z.uuid() });

// --- Home ---

const Id = z.string();
// An ISO instant on the wire.
const At = z.string();
export type Bucket = z.infer<typeof Bucket>;
export const Lane = z.enum(["working", "needs_you", "blocked", "queued", "done_today"]);
export type Lane = z.infer<typeof Lane>;
const TaskStatus = z.enum(["open", "waiting_owner", "done", "cancelled"]);
export const Label = z.object({ name: z.string(), color: z.string() });
export type Label = z.infer<typeof Label>;
export const TaskRef = z.object({ id: Id, identifier: z.string(), title: z.string() });
export type TaskRef = z.infer<typeof TaskRef>;
export const FaceRef = z.object({ key: z.string(), name: z.string() });
export type FaceRef = z.infer<typeof FaceRef>;
/** A teammate's face: a face-kit spec from its manifest, or null (the web hashes features from the key). */
const TeammateFace = z.object({ kit: z.record(z.string(), z.union([z.string(), z.number()])) }).nullable();
/** "me" is the owner; any other key is an agent id. */
export const Assignee = z.object({ key: z.string(), kind: z.enum(["me", "agent"]), name: z.string(), model: z.string().optional(), /** The agent's routing description (one line): what the assign picker shows under the name and matches a task's title against. */ role: z.string().optional(), /** A teammate's job ("PR reviewer"): shown beside its name; absent for hidden staff. */ job: z.string().optional() });
export type Assignee = z.infer<typeof Assignee>;
export const Working = z.object({ agent: z.string(), since: At.nullable(), queued: z.boolean() });
export type Working = z.infer<typeof Working>;
export const Recurring = z.object({ schedule: Id, cron: z.string(), tz: z.string(), nextRunAt: At.nullable(), paused: z.boolean(), definition: z.boolean().optional() });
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
  executor: z.object({ model: z.string().optional(), effort: z.string().optional(), provider: z.string().optional() }).optional(),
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
export const WorkCard = Card.extend({
  lane: Lane,
  failed: z.boolean(),
  openChildren: z.number(),
  closedAt: At.nullable(),
  /** What the card's one line points at: the write whose card waits on the owner, the run that failed, the task it is blocked on. */
  attention: z.object({ approval: Id.optional(), run: Id.optional(), blocker: TaskRef.optional() }).optional(),
});
export type WorkCard = z.infer<typeof WorkCard>;
/** `task`: the per-task cap (`task_usd`) and the open tasks that have spent the most against it. */
export const SpendNow = z.object({
  /** `spent`: the money spent, which is what the limit counts. */
  day: z.object({ spent: z.number(), cap: z.number() }),
  month: z.object({ spent: z.number(), cap: z.number() }),
  task: z.object({ cap: z.number(), tasks: z.array(z.object({ task: TaskRef, spent: z.number() })) }),
});
export type SpendNow = z.infer<typeof SpendNow>;
export const ScheduledRow = z.object({ /** Upkeep its module declares (`maintenance`); a routine the owner made is never one. */ maintenance: z.boolean(), /** An official module declares it: "Comes with AidenHQ". */ builtIn: z.boolean(), /** The task that made it repeat, for Stop repeating; null unless the owner made it. */ definition: Id.nullable(), id: Id, agent: FaceRef, title: z.string(), cron: z.string(), tz: z.string(), nextRunAt: At.nullable(), lastRunAt: At.nullable(), /** How the latest run ended (`why` is the error text, shown as data); null before any run. */ last: z.object({ run: Id, state: z.string(), why: z.object({ text: z.string(), untrusted: z.boolean() }).nullable() }).nullable(), paused: z.boolean(), /** The connections it needs that are not connected: while any is, each due slot passes quietly. */ waiting: z.array(z.string()), task: Id.nullable(), /** The model its runs use in place of the agent's (null: the agent's), and the one its module declares; they differ once the owner picked one. */ model: z.string().nullable(), modelDefault: z.string().nullable(), revs: z.object({ paused: z.number(), cron: z.number(), tz: z.number(), model: z.number() }) });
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
  /** Per connection: web host → the vendor's id for it, as its connected accounts reported them. Links to those hosts open in the vendor's app. */
  appHosts: z.record(z.string(), z.record(z.string(), z.string())),
  /** The read lists the newest tasks only and the board holds more than it listed. */
  incomplete: z.boolean().optional(),
  agentsActive: z.number(),
  spend: SpendNow.nullable(),
});
export type Board = z.infer<typeof Board>;

export const CommentView = z.object({
  id: Id,
  body: z.string(),
  kind: z.enum(["comment", "notice"]),
  author: z.object({ kind: z.enum(["me", "user", "agent", "connector", "schedule", "system"]), name: z.string(), /** An agent's key: the stable identity its face resolves by (display names are not unique). */ key: z.string().optional() }),
  /** Not the owner's own words: shown fenced as data. */
  untrusted: z.boolean(),
  /** An agent reply the owner marked "Not right". */
  corrected: z.boolean(),
  /** The run an agent reply was written in (an attempt of this task) and how long it ran, once it has ended. */
  ran: z.object({ id: Id, seconds: z.number() }).optional(),
  createdAt: At,
});
export type CommentView = z.infer<typeof CommentView>;
/** `reply`: the comment the file belongs to, when a run attached it and then answered. */
const FileView = z.object({ id: Id, name: z.string(), type: z.string(), size: z.number(), reply: Id.optional() });
type FileView = z.infer<typeof FileView>;
/** `questions`: the form the waiting ask offered (its options, for one-tap answers); one typed question when it offered none. Only a `reply` wait has it. */
const TaskWait = z.object({ kind: z.enum(["reply", "decision", "delivery"]), wait: Id, since: At, toOwner: z.boolean(), write: Id.optional(), questions: z.array(z.lazy(() => Question)).optional() });
const AttemptRow = z.object({ id: Id, agent: z.string(), state: z.string(), startedAt: At, endedAt: At.nullable(), why: z.string().nullable() });

/** Text that did not come from the owner: shown as data, never as instructions. */
export const Fenced = z.object({ text: z.string(), untrusted: z.boolean() });
export type Fenced = z.infer<typeof Fenced>;
export const DecisionState = z.enum(["pending", "approved", "rejected", "expired", "cancelled"]);
export const WriteState = z.enum(["intent", "awaiting_decision", "sending", "delivered", "failed", "unknown", "refused", "cancelled"]);
/** A module's short question to the owner, answered with one tap: `text` is the module's words, `quote` anyone's; both are plain text. */
export const OwnerQuestion = z.object({ id: Id, text: z.string(), quote: Fenced.nullable(), options: z.array(z.string()), state: z.enum(["open", "answered", "expired", "withdrawn"]), answer: z.string().nullable(), expiresAt: At });
export type OwnerQuestion = z.infer<typeof OwnerQuestion>;
export const DecisionRow = z.object({
  /** The write's id. */
  id: Id,
  /** `stale`: rejected only to clear a stale or duplicate card, never the owner's veto. */
  decision: z.object({ id: Id, state: DecisionState, digest: z.string(), expiresAt: At, stale: z.boolean() }).nullable(),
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

/** One task in a family: who holds it, what it ran on and what it cost. `depth` 1 is a sub-task of the task asked about. */
export const LineageRow = z.object({
  task: TaskRef,
  depth: z.number(),
  parent: Id.nullable(),
  agent: z.string().nullable(),
  model: z.string().nullable(),
  state: z.enum(["working", "needs_you", "blocked", "queued", "failed", "done", "cancelled"]),
  /** How it ended, when it failed or was refused (the run's own words, shown as data). */
  latest: Fenced.nullable(),
  tokens: z.number(),
  usd: z.number(),
  startedAt: At.nullable(),
  endedAt: At.nullable(),
});
export type LineageRow = z.infer<typeof LineageRow>;
export const Lineage = z.object({
  rows: z.array(LineageRow),
  /** The task and every task under it: billed spend, runs, and the span from the first run's start to the last end (`running`: one is still going). */
  total: z.object({ tasks: z.number(), usd: z.number(), tokens: z.number(), runs: z.number(), firstAt: At.nullable(), lastAt: At.nullable(), running: z.boolean(), /** The family is larger or deeper than a read walks: the totals leave some out. */ partial: z.boolean().optional() }),
});
export type Lineage = z.infer<typeof Lineage>;

/** A chat's request that the owner connect something (`connect_request`), as its Connect card shows it. */
export const ConnectView = z.object({
  /** When it was asked. */
  since: At,
  /** Asked to read mail: the card words it so, and the read that follows is followed up here. */
  mail: z.boolean(),
  /** What can be connected, while nothing is yet. `groups`: the optional scope groups that give the access asked for. */
  options: z.array(z.object({ connection: z.string(), module: z.string(), label: z.string(), account: z.string().optional(), groups: z.array(z.string()), before: z.string().optional(), setup: z.enum(["needed", "done", "none"]), state: z.enum(["open", "no_access"]) })),
  connected: z.object({ connection: z.string(), label: z.string(), at: At }).optional(),
  /** The last sign-in a person came back from failed. */
  failed: z.object({ connection: z.string(), why: Fenced }).optional(),
  /** The work handed on once connected: still going, or it could not be done. */
  read: z.enum(["reading", "failed"]).optional(),
  /** Said once under the answer (`after`: that comment): the daily brief's next run, or null while it is paused. */
  brief: z.object({ after: z.string(), nextAt: At.nullable() }).optional(),
});
export type ConnectView = z.infer<typeof ConnectView>;

/** Why a chat's latest run stopped and the one action that fixes it; `connection` names the one to open. */
export const RunFailure = z.object({ says: z.string(), fix: z.enum(["retry", "signin", "credit", "limit", "connection"]), connection: z.string().nullable() });
export type RunFailure = z.infer<typeof RunFailure>;

export const IssueView = Card.extend({
  connect: ConnectView.optional(),
  description: z.string(),
  bucket: Bucket.nullable(),
  lane: Lane.nullable(),
  /** The task's latest work stopped on an error and waits for a retry (a chat task's too, which the board's work list leaves out). */
  failed: z.boolean(),
  /** Set when the latest run failed. */
  failure: RunFailure.nullable(),
  comments: z.array(CommentView),
  files: z.array(FileView),
  parentRef: TaskRef.nullable(),
  children: z.array(TaskRef.extend({ status: TaskStatus })),
  waiting: TaskWait.nullable(),
  /** Pending cards on this task. */
  decisions: z.array(DecisionRow),
  /** The latest cards on this task that timed out or were replaced, newest first: a chat folds each to one line. */
  expired: z.array(DecisionRow).optional(),
  /** On the lead agent's chat: a module's questions to the owner, the open ones and those that ended within the hour, oldest first. */
  questions: z.array(OwnerQuestion).optional(),
  attempts: z.array(AttemptRow),
  mergedInto: TaskRef.nullable(),
  /** An owner chat: the agent it is with and whether it is settled. */
  chat: z.object({ agent: z.object({ key: z.string(), name: z.string() }), settled: z.boolean() }).nullable(),
  /** The side chat about this task, and (on a side chat) the task it is about. */
  aside: TaskRef.nullable(),
  asideOf: TaskRef.nullable(),
  /**
   * The provider pause a live run is in (the plan limit it is sleeping off): the chat's live row says why the run waits
   * instead of "is working". Null while no attempt waits on the provider.
   */
  modelPaused: z.object({ state: z.enum(["quota", "auth"]), message: z.string() }).nullable(),
  /** One line per module read declared under `board.task_lines` that has something to say about this task. */
  lines: z.array(z.object({ id: z.string(), label: z.string(), text: z.string(), tone: z.enum(["ok", "bad", "warn"]).optional() })),
  /** The work this task started: its sub-tasks and theirs, with what each cost, and the whole family's totals. Left out of a read that skips it. */
  lineage: Lineage.optional(),
});
export type IssueView = z.infer<typeof IssueView>;

const TaskCreate = z.object({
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
  /** An agent's task that repeats: `needs` the connections it reads, `writes` the tools it may change something with. It runs once now. */
  repeats: z.object({ cron: z.string().min(1).max(100), tz: z.string().min(1).max(60).optional(), needs: z.array(z.string().max(100)).max(10).default([]), writes: z.array(z.string().max(200)).max(20).default([]) }).optional(),
  /** Made once per task and resent on a retry, so it is made once. */
  request: z.uuid().optional(),
});
/** `said`: a repeat in words, as stored. */
const TaskCreated = z.object({ id: Id, identifier: z.string(), said: z.string().optional() });
/** `wait`: the wait a reply answers (`TaskWait.wait`, a Needs row's `wait`); if the task no longer waits on it, the reply is refused as stale. */
// `request`: made once per send and resent on a retry, so a chat message is posted once (the chat route's own key).
const TaskComment = z.object({ body: z.string().trim().min(1).max(20_000), wait: Id.optional(), request: z.uuid().optional() });
const TaskAssign = z.object({ to: z.string(), note: z.string().trim().max(20_000).optional() });
const TaskClose = z.object({ as: z.enum(["done", "cancelled"]).default("done") });
const TaskAttach = z.object({ name: z.string().min(1).max(200), mime: z.string().min(1).max(100), data: z.string() });
const AttachmentAdded = z.object({ id: z.string() });
/** The `speech` setting's two engines. */
const SpeechEngine = z.literal(["openrouter", "server"]);
/** `needs`: what is missing before speech works (an OpenRouter key, or the Voice notes add-on); `reads`: whether this engine can read aloud. */
export const SpeechState = z.object({ engine: SpeechEngine, reads: z.boolean(), needs: z.enum(["key", "addon"]).nullable() });
/** `engine`: the setting the recording was made under; a changed one is refused. */
const Dictated = z.object({ audio: z.base64().min(1), mime: z.string().min(1).max(100), engine: SpeechEngine });
const Transcript = z.object({ text: z.string() });
const Say = z.object({ text: z.string().min(1).max(SAY_MAX_CHARS) });
const Spoken = z.object({ audio: z.string(), mime: z.string() });
// `agent`: the agent that runs the copies of a task the owner holds (an agent's own task repeats with its holder).
const TaskRecurring = z.object({ cron: z.string().min(1).max(100), tz: z.string().min(1).max(60), agent: z.string().max(80).optional() });
const WriteResolve = z.object({ outcome: z.enum(["delivered", "failed"]) });
const ScheduleRun = z.object({ request: z.uuid() });
// `request` is made once per send and resent on a retry: a repeat returns the message already posted.
const ChatMessage = z.object({ body: z.string().trim().min(1).max(20_000), request: z.uuid().optional() });
// What was not right, tied to the agent reply it corrects (a comment on the task) when the owner names one.
const NotRight = z.object({ text: z.string().trim().min(1).max(500), reply: z.uuid().optional() });
export const Stopped = z.object({ stopped: z.boolean() });
/** `run`: the run the page showed working; a Stop never ends another (one that started since stops nothing). */
const StopRun = z.object({ run: Id.optional() });
// `request`: made once per send and resent on a retry, so a chat is started once.
const NewChat = z.object({ text: z.string().trim().min(1).max(20_000), agent: z.string().max(80).optional(), request: z.uuid().optional() });
const NewChatOut = z.object({ identifier: z.string(), task: Id, comment: Id });
const ChatSettle = z.object({ settled: z.boolean() });
const ChatSettled = z.object({ settled: z.boolean() });
// `agent`: the key of the agent that answers (the front agent, Aiden unless named), as for a new chat.
const SideChatAsk = z.object({ text: z.string().trim().min(1).max(20_000), agent: z.string().max(80).optional() });
export const SideChat = z.object({ task: Id, identifier: z.string(), comment: Id });
export const Posted = z.object({ task: Id, comment: Id });
/** Task references in text (`T-12`): each one's status and title, so its link shows whether it is done. Keyed by the reference as asked. */
export const Refs = z.record(z.string(), z.object({ status: z.enum(["open", "waiting_owner", "done", "cancelled"]), title: z.string() }));
const RefsQuery = z.object({ ids: z.string().max(2000) });
export const Resolved = z.object({ id: Id });
const RunStarted = z.object({ task: Id });
const RecurringSet = z.object({ schedule: Id });
const RecurringStopped = z.object({ stopped: z.boolean() });

/** A multiple-choice question an agent asks (its recommended option first); the owner may always answer in their own words. */
export const Question = z.object({ question: z.string(), options: z.array(z.string()), multi: z.boolean().optional() });
export type Question = z.infer<typeof Question>;
/** A write as its card shows it: the question, then what will be sent. `complete`: every argument is here, whole. */
export const WriteCard = z.object({
  layout: z.enum(["message", "event", "action"]),
  title: z.string(),
  /** What the approving button says. */
  action: z.string(),
  /** The Needs you line under the question. */
  waits: z.string(),
  /** The question when a send could not be confirmed. */
  check: z.string(),
  fields: z.array(z.object({ label: z.string(), value: z.string() })),
  body: z.string().nullable(),
  /** Lines of the body left out. */
  more: z.number(),
  /** Code confirms the card shows every argument that will be sent, so Approve works without opening the full request. */
  complete: z.boolean(),
});
export type WriteCard = z.infer<typeof WriteCard>;
/** Every row says what is asked (`title`) and why, in words the kernel chose; the board adds who and when. */
// `group`: what an agent asks of the owner, or the owner's own to-do. `closes`: Dismiss closes its task (never a chat). `link`: where it came from, and the connection that reaches it.
const Asks = { title: z.string(), why: z.string(), group: z.enum(["ask", "todo"]), closes: z.boolean(), link: z.object({ url: z.string(), connection: z.string().nullable() }).nullable() };
/** Parked work stopped for one cause: `fix` is its row's button. `retry`: the task takes a Try again; else it continues by itself once fixed. */
export const StoppedWork = z.object({ fix: z.enum(["retry", "signin", "credit", "limit", "connection"]), connection: z.string().nullable(), tasks: z.array(TaskRef.extend({ agent: z.string(), retry: z.boolean() })) });
export const NeedRow = z.discriminatedUnion("kind", [
  // `options` are the first question's, for one-tap answers; `questions` is the whole form (one typed question when the ask offered none).
  z.object({ ...Asks, kind: z.literal("answer"), id: Id, wait: Id, since: At, task: TaskRef, agent: FaceRef.nullable(), question: Fenced, options: z.array(z.string()), questions: z.array(Question) }),
  z.object({ ...Asks, kind: z.literal("approval"), id: Id, since: At, task: TaskRef.nullable(), agent: FaceRef.nullable(), decision: DecisionRow, card: WriteCard, note: z.object({ note: z.string(), concern: z.boolean() }).nullable() }),
  // The owner's own task (no `agent`), or an agent's that stopped. `chip` and `carried` (workdays in Today) show on a to-do.
  z.object({ ...Asks, kind: z.literal("open"), id: Id, since: At, task: TaskRef, agent: FaceRef.nullable(), chip: z.string().optional(), carried: z.number().optional() }),
  z.object({ ...Asks, kind: z.literal("failed"), id: Id, since: At, task: TaskRef, agent: FaceRef, detail: Fenced.nullable() }),
  StoppedWork.extend({ ...Asks, kind: z.literal("stopped"), id: Id, since: At, task: z.null(), agent: z.null() }),
  z.object({ ...Asks, kind: z.literal("question"), id: Id, since: At, task: TaskRef, agent: FaceRef.nullable(), question: OwnerQuestion }),
  // A write whose delivery no check or agent could confirm: `id` is the write's, `task` its task when it has one.
  z.object({ ...Asks, kind: z.literal("delivery"), id: Id, since: At, task: TaskRef.nullable(), agent: FaceRef.nullable(), write: Id, connection: z.string(), tool: z.string() }),
]);
export type NeedRow = z.infer<typeof NeedRow>;
export const Waiting = z.object({ id: Id, task: TaskRef, ageDays: z.number(), quietDays: z.number() });
export type Waiting = z.infer<typeof Waiting>;
/** `reopen`: an agent closed one of the owner's tasks and it is still closed, so the owner may reopen it. */
export const AgentState = z.enum(["working", "queued", "waiting", "idle", "failing", "paused"]);
export type AgentState = z.infer<typeof AgentState>;
export const Today = z.object({ timezone: z.string(), events: z.array(z.object({ id: Id, start: At, end: At.optional(), title: z.string(), all_day: z.boolean(), url: z.string().optional(), prep: z.string().optional() })) });
export type Today = z.infer<typeof Today>;
/** When the calendar was last read (null before the first read) and why the newest attempt failed (null when it did not).
 * `lost`: the calendar's connection, when its sign-in stopped working. */
export const TodayRead = z.object({ at: At.nullable(), error: z.string().nullable(), lost: z.string().optional() });
export type TodayRead = z.infer<typeof TodayRead>;
export const GetStarted = z.object({
  phase: z.enum(["open", "done"]),
  steps: z.array(z.object({ id: z.enum(["model", "teammate", "reach"]), state: z.enum(["todo", "done", "skipped"]) })),
  model: z.object({ ready: z.boolean(), state: z.enum(["ready", "quota", "auth"]) }),
  /** `look`: the recommended teammate's first look (its latest run). */
  teammate: FaceRef.extend({ look: z.enum(["none", "running", "done", "failed"]) }).nullable(),
  reach: z.object({ set: z.boolean(), transports: z.array(z.string()), channels: z.array(z.object({ connection: z.string(), title: z.string() })) }),
  /** The setting `represent` (Aiden answers when the owner is tagged or messaged): the tip that offers it shows only while it is off. */
  represent: z.boolean(),
  /** Home's Tips: all hidden, or single tips dismissed (by id). */
  tips: z.object({ hidden: z.boolean(), dismissed: z.array(z.string()) }),
});
export type GetStarted = z.infer<typeof GetStarted>;
/** `total`: every row, both groups (what a page is a page of). `asks`: the first group alone. */
export const Needs = z.object({ total: z.number(), asks: z.number(), rows: z.array(NeedRow) });
export type Needs = z.infer<typeof Needs>;
export const Home = z.object({
  asOf: At,
  greeting: z.object({ needs: z.number() }),
  needs: Needs,
  /** Today's brief, for the brief overlay. */
  brief: z.object({ task: Id, identifier: z.string() }).optional(),
  waiting: z.object({ total: z.number(), rows: z.array(Waiting) }),
  today: Today.optional(),
  /** The calendar's read: left out when no module declares one. */
  todayRead: TodayRead.optional(),
  /** Left out when no connection-status port is wired. */
  getStarted: GetStarted.optional(),
  /** Only teammates (an agent with a `teammate:` block), each as "Name · job"; hidden staff are never listed. */
  team: z.array(z.object({ agent: FaceRef, job: z.string(), face: TeammateFace, state: AgentState })),
});
export type Home = z.infer<typeof Home>;
// `ref` is task:<id> or decision:<id>; `until: null` wakes it at once.
const HomeSnooze = z.object({ ref: z.string().max(80), until: z.iso.datetime({ offset: true }).nullable() });
const NeedsPage = z.object({ offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(100).default(50) });
// The model step can't be skipped: nothing runs without one.
// Hide or bring back all Tips, or dismiss one of them.
const GetStartedTips = z.object({ hidden: z.boolean().optional(), dismiss: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/).optional() }).refine((t) => (t.hidden === undefined) !== (t.dismiss === undefined), "name one thing: hidden or dismiss");
const GetStartedSkip = z.object({ step: z.enum(["teammate", "reach"]), skipped: z.boolean().default(true) });

// --- Agents, decisions, costs, flow, trace ---

// --- Settings rows, shared by the agent page and the settings API ---
const SubjectWire = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("setting"), key: z.string() }),
  z.object({ kind: z.literal("agent"), agent: z.string(), field: z.string() }),
  z.object({ kind: z.literal("grant"), agent: z.string(), connection: z.string() }),
  z.object({ kind: z.literal("schedule"), schedule: z.string(), field: z.string() }),
  z.object({ kind: z.literal("module"), module: z.string() }),
  z.object({ kind: z.literal("marketplace"), name: z.string() }),
]);
const Scalar = z.union([z.string(), z.number(), z.boolean()]);
export const SettingDeclWire = z.object({
  title: z.string(),
  doc: z.string().optional(),
  type: z.enum(["string", "number", "boolean", "url", "timezone", "object", "array"]).optional(),
  default: z.unknown().optional(),
  values: z.array(Scalar).optional(),
  pattern: z.string().optional(),
  repo: z.boolean().optional(),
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
  /** An address guessed for this setting from the owner's email domain (its `suggest` filled in), when it fits the setting's pattern. */
  suggestion: z.string().optional(),
  host: z.enum(["pending", "applied", "failed", "waiting_updater"]).optional(),
  /** Why the host apply failed, when it did. */
  hostDetail: z.string().optional(),
});
export type SettingRow = z.infer<typeof SettingRow>;

// --- Agents ---
/** Each agent field's settings revision (absent = 0): the `base` a save of that field sends. */
export const AgentRevs = z.object({ enabled: z.number(), max_parallel: z.number(), models: z.number() });
export type AgentRevs = z.infer<typeof AgentRevs>;
/** An agent's `teammate:` block: what the owner meets it as. Hidden staff have none. */
export const TeammateCard = z.object({ job: z.string(), sample: z.string(), face: TeammateFace, staff: z.array(z.string()) });
export type TeammateCard = z.infer<typeof TeammateCard>;
export const RosterAgent = z.object({
  id: Id,
  key: z.string(),
  name: z.string(),
  model: z.string(),
  reportsTo: Id.nullable(),
  /** Internal identities are never the team's lead. */
  internal: z.boolean(),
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
  /** The module that declared it (null: made by hand). `own`: not an official module's agent, so the owner's ("Your agents"; the rest is the platform's). */
  module: z.string().nullable(),
  own: z.boolean(),
  /** Its title and one-line description, as its module or the owner wrote them (empty when none). */
  title: z.string(),
  description: z.string(),
  /** The tasks its running attempts are on (three at most) and the task of its latest attempt. */
  now: z.array(TaskRef),
  lastTask: TaskRef.nullable(),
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
/**
 * `rev`: the grant subject's revision, the `base` a save of it sends.
 * `defaults`: the tools its module granted at its last load (what Reset puts back), null when the module granted none on this connection.
 */
export const GrantConnection = z.object({ id: z.string(), rev: z.number(), defaults: z.array(z.string()).nullable(), tools: z.array(z.object({ name: z.string(), class: z.enum(["read", "write", "destructive"]), granted: z.boolean() })) });
export type GrantConnection = z.infer<typeof GrantConnection>;
export const TaskRow = z.object({ task: TaskRef, status: TaskStatus, updatedAt: At });
export type TaskRow = z.infer<typeof TaskRow>;
/** One run (an attempt) of the agent: how it ended, how long, what it cost, the error it stopped on and the writes it filed. `state` is `running`, `done`, `failed`, `refused` or `superseded`. */
export const AgentRun = z.object({
  id: Id,
  task: TaskRef,
  state: z.string(),
  startedAt: At,
  endedAt: At.nullable(),
  durationMs: z.number().nullable(),
  usd: z.number(),
  why: Fenced.nullable(),
  writes: z.array(z.object({ id: Id, connection: z.string(), tool: z.string(), state: z.string() })),
});
export type AgentRun = z.infer<typeof AgentRun>;
/** One capability of a service: what it releases to the person asking (`label`), its module's widest cell and the cell in force. */
const ServiceCap = z.object({ tool: z.string(), label: z.string(), ceiling: z.enum(["off", "team", "anyone"]), cell: z.enum(["off", "team", "anyone"]) });
/** One service an agent offers people outside the team: what it is, the audience its module allows (`ceiling`), whether it is on, and who it reaches now (`to`). */
export const ServiceRow = z.object({ offer: z.string(), title: z.string(), what: z.string(), ceiling: z.enum(["team", "anyone"]), on: z.boolean(), to: z.enum(["team", "anyone"]), caps: z.array(ServiceCap) });
export type ServiceRow = z.infer<typeof ServiceRow>;
/** An agent's Services card: its rows, with the `agent_offers` setting as saved (all agents') and its revision, for the save. */
export const AgentServices = z.object({ rev: z.number(), saved: z.record(z.string(), z.record(z.string(), z.unknown())), rows: z.array(ServiceRow) });
export type AgentServices = z.infer<typeof AgentServices>;
export const AgentPage = z.object({
  profile: RosterAgent,
  handbook: z.string(),
  rules: z.string().nullable(),
  grants: z.array(GrantConnection),
  settings: z.array(SettingRow),
  /** Newest first; a routine's run that found nothing to do is left out. */
  runs: z.array(AgentRun),
  tasks: z.array(TaskRow),
  /** Every board need attributed to this agent, the same feed Home's Needs you reads; `total` counts all of them, not the page. */
  needs: z.object({ total: z.number(), rows: z.array(NeedRow) }),
  behind: z.array(BehindRow),
  chatTask: Id.nullable(),
  /** The services it offers people outside the team; null when it offers none. */
  services: AgentServices.nullable(),
});
export type AgentPage = z.infer<typeof AgentPage>;
/**
 * `settled`: out of the active list until something is said on it. `current`: the one chat channels land in.
 * `link`: the chat's own conversation in its source (a Slack thread's permalink), when it has one.
 */
/** `link`: the chat's conversation in its source (a Slack thread); `source`: that source's connection, for the link's words. */
export const ChatRow = z.object({ task: TaskRef, open: z.boolean(), settled: z.boolean(), current: z.boolean(), updatedAt: At, link: z.string().nullable(), source: z.string().nullable() });
export type ChatRow = z.infer<typeof ChatRow>;
/**
 * An agent's chats, active before settled, newest first: `currentRow` is the channel chat, `earlier` every other one (side chats are on their task).
 * `more`: older chats follow past this page (`offset` in `ChatsPage`).
 */
export const Chats = z.object({ current: Id.nullable(), currentRow: ChatRow.nullable(), earlier: z.array(ChatRow), more: z.boolean() });
const ChatsPage = z.object({ offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(100).default(50) });

// --- Agents door: teammates, memory, scorecard, stop now, a module page's contents ---
/** `ref` is `<module>:<key>`, what start takes; `connections` are its module's connections not yet connected. */
export const TeammateRow = z.object({ ref: z.string(), key: z.string(), name: z.string(), job: z.string(), does: z.string(), sample: z.string(), module: z.string(), onTeam: z.boolean(), connections: z.array(z.string()), face: TeammateFace, staff: z.array(z.string()) });
export type TeammateRow = z.infer<typeof TeammateRow>;
/** `first`: the teammate Get started recommends. */
export const Teammates = z.object({ rows: z.array(TeammateRow), first: z.string().nullable() });
// A teammate's "How to reach" card: `on` in use, `needs` set up but waiting (its app tokens), `off` not set up. `manage`
// opens the module's page for it (or its settings); `address` says there is an address to cc; `bot` that a connected
// channel bot already takes messages naming the teammate.
export const TeammateReach = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      kind: z.enum(["app", "address"]),
      state: z.enum(["on", "needs", "off"]),
      detail: z.string(),
      address: z.array(z.string()).optional(),
      manage: z.object({ module: z.string(), page: z.string().optional() }),
    }),
  ),
  address: z.boolean(),
  bot: z.boolean(),
});
export type Teammates = z.infer<typeof Teammates>;
/** Setting a teammate up resumed this many paused routines (its own and its staff's in its module). */
const TeammateStarted = z.object({ resumed: z.number() });
/** A teammate's first look: `state` of its trial runs (`none` before it is owed, `failed` when its latest run did not finish) and
 * the tasks its agents filed since it began, newest first. */
export const TeammateTrial = z.object({ state: z.enum(["none", "running", "done", "failed"]), found: z.array(z.object({ identifier: z.string(), title: z.string() })) });
export type TeammateTrial = z.infer<typeof TeammateTrial>;
/** Retry of a failed first look: how many runs were filed again. */
const TeammateRetried = z.object({ retried: z.number() });
/** The agent's live memory, newest first; `updated`: its last change (a note or a forget). */
export const AgentMemory = z.object({ facts: z.array(z.object({ date: z.string(), src: z.string(), fact: z.string(), ends: z.string() })), updated: At.nullable() });
export type AgentMemory = z.infer<typeof AgentMemory>;
/** One agent's last 7 owner days against the 7 before. `cost.billed`: no charge in the week was an estimate or cut off. */
export const Scorecard = z.object({
  window: z.object({ from: z.string(), days: z.number() }),
  done: z.object({ count: z.number(), prior: z.number(), tasks: z.array(TaskRef) }),
  approvals: z.object({ filed: z.number(), rejected: z.number(), priorRejected: z.number() }),
  runsFailed: z.number(),
  cost: z.object({ usd: z.number(), prior: z.number(), perDone: z.number().nullable(), billed: z.boolean() }),
  daily: z.array(z.object({ day: z.string(), done: z.number(), costUsd: z.number() })),
});
export type Scorecard = z.infer<typeof Scorecard>;
/** Pause and stop now: `base` is the agent's `enabled` revision. */
const AgentStop = z.object({ base: z.number().int().min(0) });
/** The pause's settings revision (Undo resumes) and how many running attempts were stopped. */
const AgentStopped = z.object({ revision: z.string(), stopped: z.number() });
const ContentsRoutine = z.object({ id: Id, key: z.string(), title: z.string(), agent: FaceRef.nullable(), cron: z.string().nullable(), tz: z.string().nullable(), paused: z.boolean(), nextRunAt: At.nullable(), /** The connections it needs that are not connected. */ waiting: z.array(z.string()), revs: z.object({ paused: z.number(), cron: z.number(), tz: z.number(), model: z.number() }) });
/** A module page's Contents: its connections, routines and README (null when the module isn't loaded or has none). */
export const ModuleContents = z.object({
  /** `optional`: an extra the module works without (not connected, it needs nothing). */
  connections: z.array(z.object({ name: z.string(), status: z.enum(["connected", "needs_connect", "problem", "disabled"]), problem: z.string().nullable(), optional: z.boolean().optional() })),
  routines: z.array(ContentsRoutine),
  /** The agents this module brings, as hired (`on`: it is on the team now). */
  agents: z.array(z.object({ key: z.string(), name: z.string(), on: z.boolean() })),
  readme: z.string().nullable(),
});
export type ModuleContents = z.infer<typeof ModuleContents>;

// --- Decisions ---
const DecisionsList = z.object({ rows: z.array(DecisionRow) });
const WritesQuery = z.object({ pending: z.enum(["true", "false"]).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });
const ExplainQuery = z.object({ full: z.enum(["true", "false"]).optional() });
/** The short plain-language summary a card opens with: the decision and why it is this person's, the visible change, and the need. */
export const ApprovalSummary = z.object({
  why: z.string(),
  what: z.string(),
  needed: z.string(),
});
export type ApprovalSummary = z.infer<typeof ApprovalSummary>;
export const Explanation = z.object({
  id: Id,
  card: WriteCard,
  sentence: z.string(),
  /** Cached or generated for this write; a read that could not generate one falls back to neutral plain words. */
  summary: ApprovalSummary.nullable(),
  decider: z.object({ kind: z.enum(["code", "reviewer", "owner", "pending-owner", "none"]), words: z.string() }),
  path: z.array(z.string()),
  /** `concern`: the reviewer (or a check) objected; without one the note only says why the decision is the owner's. */
  review: z.object({ note: z.string(), concern: z.boolean() }).nullable(),
  ownerReason: z.string().nullable(),
  asked: Fenced.nullable(),
  // Everything the digest covers; `partial` when a part was cut to its preview (`full=true` reads it whole).
  request: z.object({ connection: z.string(), tool: z.string(), account: z.string().nullable(), args: Fenced, rendered: Fenced.nullable(), partial: z.boolean() }),
  digest: z.string(),
  outcome: z.object({ ok: z.boolean(), text: z.string() }).nullable(),
  /** The write's own decision row (its decision id, state and digest): an imported write opened by its old id is decided from this. */
  row: DecisionRow,
});
export type Explanation = z.infer<typeof Explanation>;

// --- Costs (main views only) ---
const LedgerMetrics = z.object({ usd: z.number(), calls: z.number(), input: z.number(), cached: z.number(), output: z.number() });
type LedgerMetrics = z.infer<typeof LedgerMetrics>;
const LedgerPeriod = z.object({ usd: z.number(), calls: z.number(), prev: z.number().nullable() });
export const CostLedger = z.object({
  from: At,
  to: At,
  /** How `series` is cut: by the hour (a slot is the UTC hour, named by the instant it starts, `YYYY-MM-DDTHH:00:00Z`) or the day (`YYYY-MM-DD`, in the owner's zone). */
  bucket: z.enum(["hour", "day"]),
  /** The owner's zone: the day a `YYYY-MM-DD` slot is, and how an hour's instant reads on the clock. */
  zone: z.string(),
  /** The first and last slot the window touches, cut like `series`: the chart draws every slot between them. */
  span: z.object({ from: z.string(), to: z.string() }),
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
  /** The costliest tasks in the window. */
  tasks: z.array(z.object({ task: TaskRef, usd: z.number(), calls: z.number() })),
  series: z.array(z.object({ t: z.string(), model: z.string(), usd: z.number(), calls: z.number() })),
});
export type CostLedger = z.infer<typeof CostLedger>;
/** The window of a Costs read: the last `days`, or `from` to `to` (a custom range, at most as long as spend is kept). */
export const CostsWindow = z.object({ days: z.coerce.number().int().min(1).optional(), from: z.iso.datetime().optional(), to: z.iso.datetime().optional(), bucket: z.enum(["hour", "day"]).optional() });
/** Where one agent's or model's spend went: split by model (an agent) or by agent (a model), its costliest tasks and runs, and the part no task claims. */
const CostsTopQuery = CostsWindow.extend({ agent: z.uuid().optional(), model: z.string().min(1).max(200).optional() });
export const CostTop = z.object({
  total: LedgerMetrics,
  split: z.array(LedgerMetrics.extend({ key: z.string(), name: z.string() })),
  tasks: z.array(z.object({ task: TaskRef, agent: z.string().nullable(), usd: z.number(), calls: z.number() })),
  runs: z.array(z.object({ run: Id, agent: z.string().nullable(), first: At, usd: z.number(), calls: z.number() })),
  noTask: z.number(),
});
export type CostTop = z.infer<typeof CostTop>;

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
/**
 * A module's declared journey (`journeys:` in its manifest: a start and an end event kind, such as a pull request opened and closed),
 * as the events of one subject show it: in progress (open) or finished, with how long it took. `title` and `url` are the
 * source's own words, shown as data.
 */
export const Lifecycle = z.object({
  /** The declaring module: two modules may declare a journey of one name. */
  module: z.string(),
  name: z.string(),
  label: z.string(),
  open: z.number(),
  /** Of the open ones, how many are waiting on something now (all of them, not only the rows below). */
  waiting: z.number(),
  finished: z.number(),
  medianMs: z.number().nullable(),
  /** The declared steps that took place, each with how many finished and how long they typically took. */
  steps: z.array(z.object({ name: z.string(), label: z.string(), n: z.number(), medianMs: z.number().nullable() })),
  /** The declared waits that took place: what items waited on, how many spans ended and how long they typically lasted. */
  idle: z.array(z.object({ reason: z.string(), label: z.string(), n: z.number(), medianMs: z.number().nullable() })),
  /**
   * In-progress ones first, the oldest start first, then the newest finished; at most 30.
   * `id`: stable per source, account and subject (two accounts may ingest one pull request); `subject` is what reads.
   */
  rows: z.array(
    z.object({
      id: z.string(),
      subject: z.string(),
      title: z.string().nullable(),
      url: z.string().nullable(),
      startedAt: At,
      endedAt: At.nullable(),
      /** Who started it, as the source says: a person, a bot account, or one of our agents (the manifest says how to tell). */
      author: z.object({ name: z.string(), kind: z.enum(["human", "bot", "agent"]) }).nullable(),
      /** The item's steps in order (a step ends where the next begins; the last at the end, or still going) and where it waited on something. */
      steps: z.array(z.object({ name: z.string(), label: z.string(), startedAt: At, endedAt: At.nullable(), rounds: z.number() })),
      waits: z.array(z.object({ reason: z.string(), label: z.string(), startedAt: At, endedAt: At.nullable() })),
    }),
  ),
});
export type Lifecycle = z.infer<typeof Lifecycle>;
/** Code churn (docs/design/flow.md): of the lines of PRs merged more than 30 days ago, the share a later PR rewrote within 30 days (null while no PR is that old), and the lines of PRs rewritten by three or more different later PRs. */
export const Churn = z.object({ added: z.number(), rewritten: z.number(), share30d: z.number().nullable(), hotLines: z.number() });
export type Churn = z.infer<typeof Churn>;
/** The period's own counts, over every task (the journeys list is cut at its limit): tasks created, tasks finished, tasks with activity still open, failed attempts. */
export const FlowTotals = z.object({ started: z.number(), finished: z.number(), open: z.number(), failed: z.number() });
export const Flow = z.object({ journeys: z.array(Journey), lifecycles: z.array(Lifecycle), churn: Churn.nullable(), totals: FlowTotals });
const FlowQuery = z.object({ days: z.coerce.number().int().min(1).max(14).default(7), limit: z.coerce.number().int().min(1).max(200).default(50) });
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
const WhyInput = z.object({ q: z.string().min(1).max(200), limit: z.coerce.number().int().min(1).max(100).default(30) });
export const Why = z.object({ hits: z.array(WhyHit) });
export const Replay = z.object({ position: z.string().regex(/^\d{1,18}$/) });

// --- Settings ---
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
const SettingsRead = z.object({ rows: z.array(SettingRow), revisions: z.array(RevisionRow) });
/** `page`: read the settings that module page may propose (its module's own and the others its `settings:` names) instead of a module's. */
const SettingsScope = z.object({ scope: z.string().min(1).max(63).default("core"), page: z.string().min(1).max(31).optional() });
// `null` resets to the default; a missing value is refused, never read as a reset.
const Value = z.unknown().refine((v) => v !== undefined, "a value is required (null resets to the default)");
export const SettingsSave = z.object({
  changes: z.array(z.object({ subject: SubjectWire, value: Value, base: z.number().int().min(0) })).min(1).max(50),
  /** A module page's proposal: limited to that page's own keys. */
  page: z.string().optional(),
});
export const SettingsSaved = z.object({ revision: z.string(), rev: z.record(z.string(), z.number()) });
export type SettingsSaved = z.infer<typeof SettingsSaved>;
const SettingsUndo = z.object({ revision: z.uuid() });
const RevisionsQuery = z.object({ subject: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(30) });
export const Revisions = z.object({ revisions: z.array(RevisionRow) });
/** The update the reviewer refused, as Settings › Updates offers Retry: the exact release, why, and when. */
export const RefusedUpdate = z.object({ release: z.string(), manifestSha256: z.string(), reason: z.string(), at: At }).nullable();
export type RefusedUpdate = z.infer<typeof RefusedUpdate>;
/** The Retry names the manifest the owner saw, so a refusal recorded since is never retried in its place. */
const UpdateRetry = z.object({ manifestSha256: z.string().regex(/^[0-9a-f]{64}$/) });
/** What the update loop answered to Retry (started, or why not). */
const UpdateRetried = z.object({ said: z.string() });
/** An error the Board's browser caught: the error's class name and its bundle frames (`assets/<file>.js:<line>:<col>`), never its message. */
const BoardErrorInput = z.strictObject({ name: z.string().max(60), frames: z.array(z.string().max(200)).max(10) });
/** Settings › Privacy: whether this server sends product telemetry, why not, its last send, and the kernel's next batch exactly as it would go. */
export const PrivacyState = z.object({
  on: z.boolean(),
  // `env`: DO_NOT_TRACK or AIDENHQ_TELEMETRY on the server; `setting`: the owner's switch; `no_updater`: an install with no host updater sends nothing.
  off_reason: z.enum(["env", "setting", "no_updater"]).nullable(),
  last: z.object({ at: z.string(), ok: z.boolean() }).nullable(),
  // The kernel's own next batch (the updater sends its update outcomes itself); null when off or nothing is waiting.
  preview: Batch.nullable(),
});
export type PrivacyState = z.infer<typeof PrivacyState>;
/** The Board actions product telemetry times (the contract's catalogue). */
export type BoardActionName = z.infer<typeof BoardAction>;
/**
 * A Board tab's counts since its last post (at most one a minute): per catalogued action, outcome counts and latency buckets, and the
 * live stream's visible and fallback seconds. Names are plain strings here: the kernel maps one outside the catalogue to `other`.
 */
const BoardHealthInput = z.strictObject({
  age_s: z.number(),
  actions: z.array(z.strictObject({ action: z.string().max(40), outcomes: z.record(z.string().max(20), z.number()), ms: z.array(z.number()).max(20) })).max(40),
  live: z.strictObject({ visible_s: z.number(), polling_s: z.number(), resets: z.number(), drops: z.number() }),
});
export type BoardHealthPost = z.infer<typeof BoardHealthInput>;
/** Report a problem: the owner's optional note; the kernel builds the rest. */
const ReportPreviewInput = z.strictObject({ note: z.string().max(NOTE_MAX) });
/** The report exactly as Send would send it, held by the kernel under `id`. */
const PreparedReport = z.object({ id: z.string(), report: Report });
const ReportSendInput = z.strictObject({ id: z.string().regex(/^[0-9a-f]{32}$/) });
/** Every skill the loaded modules offer. */
const SkillList = z.object({ skills: z.array(z.object({ id: z.string(), summary: z.string() })) });
/**
 * What runs, what the updater found and its last error; `null` when this build has no updater.
 * `settled`: no update step is under way (the last run finished, or failed).
 */
export const UpdateStatus = z
  .object({
    running: z.string().nullable(),
    // `compare`: every change from the running release to this one.
    available: z.object({ release: z.string(), notes: z.array(z.string()), compare: z.string() }).nullable(),
    phase: z.string(),
    settled: z.boolean(),
    error: z.string().nullable(),
    // The install night (`window`: hours of the day in `timezone`) and whether the setting lets the update wait for it.
    auto: z.boolean(),
    timezone: z.string(),
    window: z.object({ from: z.number(), to: z.number() }).nullable(),
    last: z.object({ release: z.string(), outcome: z.enum(["installed", "failed"]), at: z.string().nullable(), why: z.string().nullable() }).nullable(),
  })
  .nullable();
export type UpdateStatus = z.infer<typeof UpdateStatus>;

// --- Phones and desktops that get notifications ---
export const PushDevice = z.object({ id: z.string(), label: z.string(), created: z.string(), last_ok: z.string().nullable() });
const PushLabel = z.string().trim().min(1).max(80);
// What a browser's `PushSubscription.toJSON()` holds; the push service's endpoint is https and nothing else.
const PushSubscription = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(2048),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
});
// `rekey`: a listed device of this browser takes a new key; it never enrolls a device removed meanwhile.
const PushAdd = z.object({ subscription: PushSubscription, label: PushLabel, rekey: z.string().optional() });
const PushRename = z.object({ label: PushLabel });
const NotifyTestInput = z.object({ transport: z.string().min(1).max(100) });
// Every installed notice transport and whether it can send now (its connection is connected).
const NotifyChannels = z.object({ channels: z.array(z.object({ module: z.string(), up: z.boolean() })) });
const PushList = z.object({ key: z.string(), devices: z.array(PushDevice) });
// `key`: the device's own paired-device key, shown once to the browser that enrolled: its worker decides a tap with it.
const PushAdded = z.object({ id: z.string(), key: z.string() });
// One channel's own answer to the owner's test message.
const NotifyTestResult = z.object({ sent: z.boolean(), off: z.literal(true).optional(), reason: z.string().optional(), note: z.string().optional() });

// --- Module pages ---

// `request`: the client's id for one press, so a retried write applies once.
const PageToolInput = z.object({ arguments: z.record(z.string(), z.unknown()).default({}), request: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional() });
// `proposal`: the tool's settings change, shown on the bar outside the frame and saved only by the owner's click.
const PageToolAnswer = z.object({ result: z.unknown(), proposal: z.array(z.unknown()).optional() });
// The Agents sidebar's module pages: one row per page an enabled module declares. `ready`: set up, so it shows in the sidebar
// (every connection its module and the modules it requires declare as needed is connected).
export const PageRow = z.object({ id: z.string(), title: z.string(), icon: z.string(), order: z.number(), module: z.string(), ready: z.boolean() });
const PagesList = z.object({ pages: z.array(PageRow) });
const SecretField = z.object({ name: z.string(), label: z.string(), kind: z.enum(["text", "password", "key", "totp"]), maxLength: z.number().int().positive().optional() });
export const SecretMaps = z.object({
  maps: z.array(z.object({ secret: z.string(), fields: z.array(SecretField), keys: z.array(z.object({ key: z.string(), set: z.boolean(), listed: z.boolean() })) })),
});
// `values` null clears the key; otherwise it is the whole entry (Set and Replace are the same write).
const SecretMapInput = z.object({
  secret: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
  key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  values: z.record(z.string().max(64), z.string().max(65536)).nullable(),
});
// --- Models: the active provider's catalog, for the role picker (USD per million tokens; `output` the most a reply may write) ---
// `name` is what the provider calls it (the id when it gives none); `created` is when the provider released it (null when unknown), the order the list comes in.
// The release proof graduation runs (runtime/box-proof.ts): one proof per route this release's agents take, and each one's verdict.
const BoxProofAsk = z.strictObject({ release: z.string().min(1).max(200) });
const BoxProofQuery = z.strictObject({ release: z.string().min(1).max(200) });
const BoxProofs = z.object({
  release: z.string(),
  notConfigured: z.boolean(),
  routes: z.array(z.object({ cause: z.string(), task: z.string(), number: z.number(), verdict: z.enum(["pass", "failed", "inconclusive"]).nullable(), detail: z.string().nullable(), retried: z.boolean() })),
});

const ModelCatalog = z.object({
  provider: z.string(),
  models: z.array(
    z.object({
      id: z.string(),
      /** What the provider calls it, else a name made from the id. */
      name: z.string(),
      /** Its vendor, worded ("OpenAI"), and its family (the id without versions and dates: the newest of a family shows, its older versions wait for a search). */
      provider: z.string(),
      family: z.string(),
      in: z.number(),
      cachedIn: z.number(),
      out: z.number(),
      output: z.number(),
      context: z.number().nullable(),
      created: z.string().nullable(),
      tools: z.boolean(),
      reasoning: z.boolean(),
    }),
  ),
});

// --- Marketplaces: the owner's saved sources (settings subject `marketplace`; save and remove through /api/settings) ---
export const MarketplaceRow = z.object({ name: z.string(), url: z.string(), sha: z.string(), rev: z.number(), usedBy: z.array(z.string()) });
const Marketplaces = z.object({ marketplaces: z.array(MarketplaceRow) });
/**
 * A branch, tag or commit of a marketplace's repository (default: its default branch), resolved to the commit it names now.
 * `name`: the marketplace being added, so the answer carries that name's revision (a name removed earlier keeps its revision, and an add must base on it).
 */
const MarketplaceResolve = z.object({ url: z.string().max(300), ref: z.string().regex(/^[\w][\w./-]{0,199}$/).default("HEAD"), name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/).optional() });
/** `rev`: the named marketplace's revision now (0 without a name or a history): the `base` of the save that adds it. */
const MarketplaceResolved = z.object({ sha: z.string(), date: z.string(), rev: z.number() });

export const Ok = z.object({ ok: z.literal(true) });
/** A disconnect: `revoked` is whether the vendor took the revoke (absent when it has no revocation endpoint); the disconnect stands either way. */
export const Disconnected = Ok.extend({ revoked: z.boolean().optional() });

// --- Modules and the Library ---

const ModuleName = z.string().max(63).regex(MODULE_NAME);
/** What else turning a module on turns on, in the same save: each with its own note and access, and `connect`, the add-ons among them all (by title) with a connection still to connect. */
const TurnOn = z.object({
  also: z.array(z.object({ name: z.string(), title: z.string(), description: z.string().optional(), thirdParty: z.boolean().optional(), note: z.string().optional(), access: z.array(z.string()), rev: z.number(), source: z.unknown().optional(), unavailable: z.string().optional() })),
  connect: z.array(z.string()),
});
export type TurnOn = z.infer<typeof TurnOn>;
const ModuleSource = z.union([
  z.object({ marketplace: z.string(), url: z.string(), path: z.string(), sha: z.string() }),
  z.object({ repo: z.string(), path: z.string(), sha: z.string(), digest: z.string() }),
]);
/** One module as Agents › Modules shows it: on/off is the `module` setting (`rev` is its base), `running` whether the host loaded it now. */
export const ModuleRow = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string(),
  /** What the Board says, and asks about, before turning it on. */
  turnOnNote: z.string().optional(),
  /** For an off module: what turning it on takes with it. */
  turnOn: TurnOn.optional(),
  tier: z.enum(["official", "local", "third-party"]),
  on: z.boolean(),
  running: z.boolean(),
  why: z.string().nullable(),
  /** It adds a page of its own. */
  feature: z.boolean(),
  /** What a person gets from it (`bringsOf`, modhost/consent.ts). */
  brings: z.enum(BRINGS),
  source: ModuleSource.nullable(),
  rev: z.number(),
  /** The modules it needs on, and the enabled ones that need it (turning it off stops them). */
  requires: z.array(z.string()),
  neededBy: z.array(z.string()),
  /** Open marketplace advisories against its pinned commit. */
  advisories: z.array(z.object({ id: z.string(), severity: z.string(), summary: z.string(), url: z.string(), fixed: z.string() })),
  /** Where its marketplace lists it now when that is not where it runs: Update moves it there (the update names this pin). */
  newer: z.strictObject({ url: z.string(), path: z.string(), sha: z.string() }).nullable(),
});
export type ModuleRow = z.infer<typeof ModuleRow>;
const ConsentLine = z.object({ text: z.string(), class: z.enum(["serious", "notable", "plain"]) });
const ModuleConsent = z.object({ lines: z.array(ConsentLine), needs: z.array(z.string()), settings: z.array(z.object({ key: z.string(), title: z.string() })), sample: z.string(), recipe: z.boolean(), brings: z.enum(BRINGS) });
/** What the install or update dialog showed, per agent key: `<connection>.<tool>:<access>` (sorted). Saved with the pin; a publish that would hand out more is refused (`access_changed`) until the owner reviews it again. */
const ConsentSet = z.record(z.string().max(64), z.array(z.string().max(200).regex(/^[^:]+:(read|write|destructive)$/)).max(20_000));
/** A module a marketplace lists at its pin that isn't installed (the Library). `consent`: what installing it hands out (serious lines first), the connections it needs and the settings it asks for, read from its manifest; `from` is the source to read before trusting it. */
const LibraryListing = z.object({
  name: z.string(),
  marketplace: z.string(),
  title: z.string(),
  description: z.string(),
  sha: z.string(),
  from: z.object({ url: z.string(), path: z.string() }),
  consent: ModuleConsent,
});
/** `library: "false"` leaves out the marketplaces (their listings, their "newer version" hints): the cheap list the owner MCP reads. */
const ModulesIn = z.object({ library: z.enum(["true", "false"]).default("true") });
const ModulesList = z.object({ modules: z.array(ModuleRow), library: z.array(LibraryListing), problems: z.array(z.string()) });
/** The official modules that fit what is connected now (at most three): each `because` names the connected modules it waits on and `rev` is its `module` setting's revision (the base of Turn on). */
const LibrarySuggestions = z.object({ suggestions: z.array(z.object({ name: z.string(), title: z.string(), description: z.string(), because: z.array(z.string()), rev: z.number(), turnOnNote: z.string().optional(), turnOn: TurnOn })) });
/** The repository, folder and commit a listing shows or an update moves to. */
const ListedPin = z.strictObject({ url: z.string().max(2048), path: z.string().max(2048), sha: z.string().regex(/^[0-9a-f]{40}$/) });
/** `pin` (required: a request without it, or from a board tab that still sends `sha`, is refused as invalid): the repository, folder and commit the dialog showed; if the marketplace lists another since, the install is refused (`moved`) before anything is recorded, so what the owner read is what installs. */
const LibraryInstall = z.strictObject({
  marketplace: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  name: ModuleName,
  pin: ListedPin,
  consent: ConsentSet,
  /** The add-ons the dialog listed as turned on with it (`turnOn.also`), each at the revision it showed. */
  also: z.array(z.strictObject({ name: ModuleName, rev: z.number().int().min(0) })).max(49).default([]),
});
/** The install dialog's consent: the listing's pin run as an install on this server and rolled back (nothing recorded). */
const LibraryConsentInput = z.strictObject({ marketplace: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/), name: ModuleName, pin: ListedPin });
/** The effective consent: its lines (`added`: the line texts new against the running pin, on an update), and `effective`, the set the install or update carries back. */
export const ConsentShown = z.object({ consent: ModuleConsent, effective: ConsentSet, added: z.array(z.string()), turnOn: TurnOn.optional() });
// A local module's Share (docs/design/sharing.md): the owner previews what would leave and where it lands, then saves exactly that.
const ShareRepo = z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/);
const ShareRef = z.string().regex(/^(?!-)(?!.*\.\.)[\w./-]{1,200}$/);
export const SharePreviewInput = z.strictObject({ module: ModuleName, repo: ShareRepo, ref: ShareRef });
/** What a share would send and where it lands. `files` hold their text only while nothing blocks the share; `findings` (the scan's, naming a file and a kind, never a value) or a `conflict` (why the destination refuses) block it. `source` is the instance commit read, `base` the branch tip it lands on, `digest` the files'. */
export const SharePreview = z.object({
  module: ModuleName,
  repo: z.string(),
  ref: z.string(),
  source: z.string(),
  base: z.string(),
  digest: z.string(),
  files: z.array(z.object({ path: z.string(), bytes: z.number(), text: z.string().optional() })),
  removes: z.array(z.string()),
  findings: z.array(z.object({ file: z.string(), rule: z.string(), detail: z.string() })),
  conflict: z.string().nullable(),
  /** What installing it would hand out on an install like this one, as the destination reads it (third-party); null while findings block it. */
  consent: ModuleConsent.nullable(),
});
/** Save of a preview: only what the preview showed. The files are read again at `source`, never taken from the page. */
export const ShareSave = z.strictObject({ module: ModuleName, repo: ShareRepo, ref: ShareRef, source: z.string().regex(/^[0-9a-f]{40}$/), base: z.string().regex(/^[0-9a-f]{40}$/), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/) });
const ShareSaved = z.object({ ok: z.literal(true), commit: z.string().nullable() });
/** The module's page showed an update to this pin; one that moved since is refused (`moved`). */
const ModuleUpdate = z.strictObject({ pin: ListedPin, consent: ConsentSet });
const ModuleConsentInput = z.strictObject({ pin: ListedPin });

// --- Connections ---

/** `unchecked`: connected from the start (it signs in to nothing) and never checked. */
const ConnState = z.enum(["connected", "unchecked", "retrying", "not_connected", "needs_reconnect", "problem", "needs_setup", "disabled"]);
const ConnectionAction = z.object({ kind: z.enum(["connect", "reconnect", "setup", "link"]), label: z.string(), href: z.string().optional() });
/** What a connection means for the owner, derived once on the server (`connectionView`). `secondary`: a second way out beside
 *  the primary action (Reconnect beside "Fix app settings"). */
export const ConnectionStateView = z.object({ state: ConnState, label: z.string(), why: z.string().optional(), action: ConnectionAction.optional(), secondary: ConnectionAction.optional(), since: z.string().optional() });
export type ConnectionStateView = z.infer<typeof ConnectionStateView>;
/** `key`: a line a module raised as a need (a suggestion): the owner can dismiss it (`POST /api/connections/:id/dismiss`). */
const ConnLine = z.object({ label: z.string(), value: z.string(), time: z.string().optional(), state: z.enum(["ok", "warn", "error"]), hint: z.string().optional(), key: z.string().optional() });
const ConnAccount = z.object({ id: z.string(), label: z.string(), detail: z.string().optional(), state: z.enum(["ok", "expired", "unknown"]), primary: z.boolean().optional() });
/** An optional scope group Connect may ask for: its words, the vendor scopes it adds, and whether the picker starts it ticked. */
const ScopeGroupView = z.object({ id: z.string(), label: z.string(), scopes: z.array(z.string()), on: z.boolean() });
export const ConnectionTile = z.object({
  name: z.string(),
  module: z.string(),
  /** The module the connection row belongs to, kept when the module is not loaded (`module` is then empty). */
  holder: z.string(),
  title: z.string(),
  /** The module's short line on what it is for. */
  about: z.string().optional(),
  kind: z.enum(["connection", "service"]),
  /** The row's raw status, and whether the module declares it an optional extra (not connected, it asks nothing of the owner). */
  status: z.enum(["connected", "needs_connect", "problem", "disabled"]),
  optional: z.boolean(),
  view: ConnectionStateView,
  account: z.string().nullable(),
  lines: z.array(ConnLine).nullable(),
  accounts: z.array(ConnAccount).nullable(),
  connectedAt: z.string().nullable(),
  lastOkAt: z.string().nullable(),
  /** `groups`: optional scope groups Connect may ask for (`granted`: per account, the groups its grant holds, where it records them; `readOnly`: the organisation's read-only app is the client, so none is asked); `many`: Connect may name another account to add. */
  signin: z.object({ id: z.string(), mode: z.enum(["redirect", "device", "qr", "none"]), offer: z.boolean(), phone: z.boolean(), groups: z.array(ScopeGroupView), granted: z.record(z.string(), z.array(z.string())), readOnly: z.boolean(), many: z.boolean() }).nullable(),
  /** `skipped`: the owner set the setup aside ("Skip this step"): it is theirs to come back to. */
  setup: z.object({ flow: z.string(), done: z.boolean(), skipped: z.boolean() }).nullable(),
  /** Present when the connection works but a setup step still pairs the owner's own account on it: whether that pairing has landed on `connection`, the attesting one. */
  pairing: z.object({ paired: z.boolean(), connection: z.string() }).optional(),
  /** The "Keep a saved copy" toggle. */
  bulkIngest: z.boolean(),
  /** How many tools it offers: reads, and the ones that write (destructive ones included). */
  tools: z.object({ read: z.number(), write: z.number() }),
  /** The agents holding any of its tools; `writes` when one of them writes. */
  usedBy: z.array(z.object({ agent: FaceRef, writes: z.boolean() })),
});
export type ConnectionTile = z.infer<typeof ConnectionTile>;
/**
 * One warehouse source's scope as the owner reads it: how far its reading is proven (`coveredTo`) and how it stands. `behind`: a live scope that
 * has not polled for much longer than its cadence; `gap`: a range the vendor no longer lists is unresolved; `empty`: the source's tables
 * hold no rows while a recent pass reported rows; `why`: why a retired scope was left out (`retired` only); `resync`: the owner may press
 * Resync (it restarts a scope behind its cursor, walks a gap, clears a refused authorisation, or re-baselines a retired one or an empty
 * one that walks history). `historyAll`: the scope reads every record, not a day window; `baselineFrom`: where its baseline walk started
 * (null until one is recorded).
 * Messages from the vendor are data.
 */
export const SourceRow = z.object({
  source: z.string(),
  /** The connection the source reads, for its details; null when the source names none that is loaded. */
  connection: z.string().nullable(),
  account: z.string(),
  scope: z.string(),
  state: z.enum(["starting", "history", "live", "needs_authorization", "retired"]),
  coveredTo: At.nullable(),
  baselineFrom: At.nullable(),
  historyAll: z.boolean(),
  fails: z.number(),
  error: Fenced.nullable(),
  auth: z.object({ cause: z.string(), message: Fenced, url: z.string().optional() }).nullable(),
  behind: z.boolean(),
  gap: z.boolean(),
  empty: z.boolean(),
  why: z.string().nullable(),
  resync: z.boolean(),
});
export type SourceRow = z.infer<typeof SourceRow>;
/**
 * A connected source whose module declares warehouse coverage settings and has no scope that walks history yet: there is
 * nothing for its warehouse tables to copy. `settings`: the module's settings (key and title) that set what it copies;
 * `bulkIngest`: whether "Keep a saved copy" is on for the connection.
 */
export const SourceCoverage = z.object({
  source: z.string(),
  module: z.string(),
  connection: z.string(),
  bulkIngest: z.boolean(),
  settings: z.array(z.object({ key: z.string(), title: z.string() })),
});
export type SourceCoverage = z.infer<typeof SourceCoverage>;
const SourceRows = z.object({ sources: z.array(SourceRow), missingCoverage: z.array(SourceCoverage) });
/** `key`: the provider takes a pasted key (`POST /api/models/providers/:id/key`); otherwise it signs in through Connect. */
const ProviderTile = z.object({ id: z.enum(["openrouter", "chatgpt", "claude"]), label: z.string(), terms: z.string(), connection: z.string(), view: ConnectionStateView, account: z.string().nullable(), key: z.boolean() });
// --- Connections the owner adds (an MCP server or an HTTP API) ---
const AddedName = z.string().regex(/^[a-z][a-z0-9_]{1,30}$/);
/** How it signs in: nothing, a key sent in one header, or OAuth (`client`: with a client id the vendor issued). */
const AddedAuth = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }),
  z.object({ mode: z.literal("header"), header: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/) }),
  z.object({ mode: z.literal("oauth"), client: z.boolean().optional() }),
]);
const ToolClass = z.enum(["read", "write", "destructive"]);
/** Its tools as the owner set them: each one's class and whether it is offered. An HTTP API's are `get` and `request`. */
const AddedToolSetting = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/), class: ToolClass, on: z.boolean() });
/**
 * What the owner saved; `revision` is what a save or remove names. `reviewAll`: an HTTP API whose every call is reviewed.
 * `testPath`: the path an HTTP API's Test GETs.
 */
const AddedView = z.object({ label: z.string(), kind: z.enum(["mcp", "http"]), url: z.string(), auth: AddedAuth, tools: z.array(AddedToolSetting), guide: z.string().nullable(), reviewAll: z.boolean(), testPath: z.string().nullable(), revision: z.number().int() });
/** A tool the vendor offers, with the class its hints propose; `known`: on as saved. */
const AddedTool = z.object({ name: z.string(), description: z.string(), proposed: ToolClass, known: z.boolean().optional() });
const TestPath = z.string().regex(/^\/\S{0,500}$/);
/** Tries a draft before it is saved. `value`: the header's key, used for this try only. `testPath`: an HTTP API's path to GET. */
export const AddedTry = z.object({ kind: z.enum(["mcp", "http"]), url: z.string().max(500), auth: AddedAuth, value: z.string().max(4096).optional(), testPath: TestPath.optional() });
/** `signin`: an OAuth server is tried after its sign-in; `sample`: the start of an HTTP API's answer. */
const AddedTried = z.union([
  z.object({ ok: z.literal(true), signin: z.literal(true).optional(), tools: z.array(AddedTool).optional(), sample: z.string().optional() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
/**
 * Adds a connection (no `revision`) or replaces one (the revision it read). `value` (the header's key), `clientId` and
 * `clientSecret` are stored by the kernel and never come back. Who may use it is saved as grants (`POST /api/settings`).
 */
export const AddedSave = z.object({
  name: AddedName,
  label: z.string().max(60).default(""),
  kind: z.enum(["mcp", "http"]),
  url: z.string().max(500),
  auth: AddedAuth,
  tools: z.array(AddedToolSetting).max(500),
  guide: z.string().max(20_000).optional(),
  reviewAll: z.boolean().optional(),
  testPath: TestPath.optional(),
  value: z.string().min(1).max(4096).optional(),
  clientId: z.string().min(1).max(200).optional(),
  clientSecret: z.string().min(1).max(4096).optional(),
  revision: z.number().int().min(1).optional(),
});
const AddedSaved = z.object({ revision: z.number().int() });
const AddedRemove = z.object({ revision: z.number().int().min(1) });
/** One connection's tools as every agent holds them: `rev` is the grant subject's revision, the `base` of a save. */
const ConnectionAccess = z.object({ agents: z.array(z.object({ id: z.string(), key: z.string(), name: z.string(), job: z.string().nullable(), rev: z.number(), tools: z.array(z.object({ name: z.string(), class: ToolClass, granted: z.boolean() })) })) });
export const AddedRefreshed = z.object({ tools: z.array(AddedTool), revision: z.number().int() });

export const Connections = z.object({
  tiles: z.array(ConnectionTile),
  /** Connections the owner added themself, with what they saved. */
  added: z.array(ConnectionTile.extend({ def: AddedView })),
  /** Organisations that run shared sign-in apps, with the modules each one's apps serve. */
  organisations: z.array(z.object({ id: z.string(), name: z.string(), domains: z.array(z.string()), connections: z.array(z.string()) })),
  /** The one whose apps are in use (null: the owner's own), and the one the owner's email suggests. */
  organisation: z.object({ chosen: z.string().nullable(), suggested: z.string().nullable() }),
  model: z.object({ active: z.string(), worked: z.boolean(), providers: z.array(ProviderTile) }),
});
/** `groups`: the optional scope groups to ask for; `paste`: the owner will paste the address the sign-in ends on; `phone`: link an adapter by a code typed in the vendor's app for this number, instead of a QR code. */
const ConnectInput = z.object({ account: z.string().max(200).optional(), groups: z.array(z.string().max(80)).max(20).optional(), paste: z.boolean().optional(), returnTo: z.string().max(500).default("/"), phone: z.string().max(20).optional() });
/** What the owner does next to link their own account: scan `value` as a QR code, type `value` in the vendor's app, or give the password (`label`, `hint`). */
export const PairStep = z.object({ kind: z.enum(["qr", "code", "password_needed"]), value: z.string().optional(), label: z.string().optional(), hint: z.string().optional() });
/** `paste`: what the owner pastes back into Test, `code` (Claude's code) or `url` (the address a loopback sign-in ended on). */
export const ConnectStarted = z.union([
  z.object({ url: z.string(), paste: z.enum(["code", "url"]).optional() }),
  z.object({ device: z.object({ code: z.string(), verifyUrl: z.string(), expiresAt: z.number().optional() }) }),
  // `expiresAt` (epoch ms) the step stays good; `interval` seconds between reads of `GET /api/connections/:id/pair`.
  z.object({ pair: PairStep.extend({ expiresAt: z.number().optional(), interval: z.number().optional() }) }),
  // The connection's on-demand service is being started: read `GET .../pair` until it leaves `starting`, then connect again.
  z.object({ starting: z.literal(true) }),
]);
/** A pairing in progress: waiting (its current step: a QR code refreshes, a wrong password asks again with `why`), linked, or failed. */
const PairState = z.object({ state: z.enum(["starting", "start_failed", "waiting", "linked", "failed"]), step: PairStep.optional(), account: z.string().optional(), why: z.string().optional() });
const PairSubmit = z.object({ value: z.string().min(1).max(256) });
/**
 * `code`: what the vendor showed after sign-in (Claude's paste-back); `url`: the address a loopback sign-in ended on.
 * `account`: the account a device sign-in was started for, so its dialog reads its own attempt.
 */
const ConnectionTestInput = z.object({ code: z.string().max(4096).optional(), url: z.string().max(8192).optional(), account: z.string().max(200).optional() });
/** The key of a line the connection's sign-in report raised as a suggestion. */
const ConnectionDismiss = z.object({ key: z.string().min(1).max(120) });
/** `skipped: false` takes the skip back. */
const SetupSkip = z.object({ skipped: z.boolean().default(true) });
/** `account`: which account of a connection holding several; absent, the default one. */
const PrimaryInput = z.object({ account: z.string().min(1).max(200) });
const DisconnectInput = z.object({ account: z.string().max(200).optional() });
// A one-time pairing code: the owner sends it from their own account (Telegram's `/start <code>`) within 15 minutes.
// `link_label`: the link opens the conversation as it is (it carries no code): the owner sends the code as a message, and the button says this.
const PairCode = z.object({ code: z.string(), expires_at: z.string(), link: z.string().optional(), link_label: z.string().optional(), command: z.string().optional() });
// `stalled`: a code has gone a minute unused; `observed` is what the connection's module can see of why.
const OwnerPaired = z.object({ paired: z.boolean(), paired_at: z.string().optional(), stalled: z.object({ observed: z.array(z.string()) }).optional() });
/** `ended`: a device sign-in attempt that expired or was denied (`problem` says which). */
const ConnectionTested = z.object({ state: z.enum(["pending", "connected", "checked", "ended"]), status: z.string().optional(), account: z.string().optional(), problem: z.string().nullable().optional() });
/**
 * `title`, `text`: a step's heading and markdown instructions, with `{redirect_url}`, `{callback_note}` and `{scopes}` already filled.
 * `redirect`: the address the vendor's app registers for this module's sign-in, and how a sign-in returns (`callback`: the tab
 * comes back to the board itself; `loopback`: the person pastes the address the tab ends on).
 */
export const ConnectionSetupFlows = z.object({
  module: z.string(),
  redirect: z.object({ url: z.string(), via: z.enum(["callback", "loopback"]) }).optional(),
  flows: z.array(z.object({ id: z.string(), label: z.string(), steps: z.array(z.object({ id: z.string(), kind: z.enum(["paste", "choose", "action", "wait", "redirect"]), title: z.string().optional(), text: z.string().optional(), pairs: z.string().optional(), link: z.object({ label: z.string(), href: z.string() }).optional(), confirm: z.string().optional(), check: z.array(z.string()).optional(), ask: z.array(z.string()).optional(), secret: z.string().optional(), client_file: z.string().optional(), saved: z.boolean().optional(), if_unsaved: z.boolean().optional(), values: z.array(z.string()).optional() })) })),
});
/** `request`: this press's own id; an action sent again with it runs once. */
const ConnectionSetupStep = z.object({ flow: z.string().max(80), step: z.string().max(80), input: z.record(z.string(), z.unknown()).default({}), request: z.string().min(8).max(100).optional() });
const ConnectionSetupDone = z.object({ result: z.unknown(), unsaved: z.array(z.object({ secret: z.string(), why: z.string() })).optional() });
/** `id: null` returns to the owner's own apps. */
const OrganisationChoice = z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/).nullable() });
const OrganisationApplied = z.object({ ok: z.boolean(), results: z.array(z.object({ module: z.string(), secret: z.string(), ok: z.boolean(), why: z.string().optional() })) });
const ProviderKeyInput = z.object({ key: z.string().trim().min(1).max(4096) });
/** The tailnet auth key a switch to the tailnet joins with: what Tailscale issues, kept in the vault as `tailscale_authkey`. */
const TailnetKeyInput = z.object({ key: z.string().trim().regex(/^tskey-auth-\S{8,}$/, "a Tailscale auth key starts with tskey-auth-").max(512) });
const TailnetKeyState = z.object({ set: z.boolean() });
/** An empty `value` clears the secret. */
const SecretSave = z.object({ module: z.string().max(80), secret: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/), value: z.string().max(65536) });
export const ReconnectBanner = z.object({ rows: z.array(z.object({ connection: z.string(), name: z.string() })) });
const IngestInput = z.object({ on: z.boolean() });
// --- App sharing (the apps platform's page; the gate reads these rows) ---

const APP_NAME = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
// A role an app names (`blocked` is the gate's refusal); `admin` only for one person, never as the default everyone gets.
const APP_ROLE = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const APP_HOST = z.string().regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/).max(253);
export const AppAccess = z.object({
  app: APP_NAME,
  // Where the app is shared (its own host); null: opened by its door, by the owner alone.
  host: z.string().nullable(),
  // The front door's or Access's audience tag for that host.
  aud: z.string().nullable(),
  // What anyone with an account gets without a row of their own.
  default_role: z.string(),
  roles: z.array(z.object({ email: z.string(), role: z.string() })),
});
const AppAccessList = z.object({ apps: z.array(AppAccess) });
export const AppAccessSet = z.object({
  host: APP_HOST.nullable().optional(),
  aud: z.string().trim().min(1).max(200).nullable().optional(),
  default_role: APP_ROLE.refine((r) => r !== "admin", "everyone cannot be admin").optional(),
});
const AppRoleSet = z.object({
  email: z.string().trim().toLowerCase().max(200).refine((e) => /^[^@\s]+@[^@\s]+$/.test(e), "an email address"),
  // null removes the person's row.
  role: APP_ROLE.nullable(),
});
export const AppNameParam = APP_NAME;

// --- Audit log (the event log, read by the owner only) ---

// `after` is the last row's position (a string: positions are bigints on the wire).
const AuditQuery = z.object({
  person: z.uuid().optional(),
  action: z.string().min(1).max(200).optional(),
  from: z.string().min(1).max(60).optional(),
  to: z.string().min(1).max(60).optional(),
  after: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export const AuditPerson = z.object({ id: z.string(), email: z.string(), name: z.string() });
export const AuditRow = z.object({
  position: z.string(),
  at: z.string(),
  // null for the operator's own actions (there is no board account behind them).
  person: AuditPerson.nullable(),
  action: z.string(),
  target: z.string(),
  detail: z.string(),
});
export const AuditRead = z.object({
  rows: z.array(AuditRow),
  people: z.array(AuditPerson),
  actions: z.array(z.string()),
  windowDays: z.number().int(),
});

// --- The route table: every JSON route, keyed "METHOD /path". The server binds a handler to a key (`on` in route.ts), the
// owner MCP and the web call by key and get the output's type; the routes that answer with their own Response stay outside it.

// Who may call a route, each checked its own way (Decision 12): the owner's session cookie (plus the CSRF check on
// mutations), the owner MCP's OAuth bearer, a paired device key, or nothing (the route checks its own single-use state).
export type RouteAuth = "session" | "bearer" | "device" | "none";
export type RouteSpec = {
  auth: RouteAuth;
  // `NoInput` for a route that takes none: the query string for GET and DELETE, the JSON body otherwise.
  input: z.ZodType;
  output: z.ZodType;
  // A way in that `login: oidc` closes (`password`: a password, an authenticator or a setup link), or one only it opens (`oidc`),
  // read from the committed policy on every request.
  door?: "password" | "oidc";
  // A credential-free mutation guarded as a cookie one is: `strict` like a session's; `scripts` also lets a
  // request with no Origin through (a sign-in that sets the session cookies may come from a script with no browser headers).
  csrf?: "strict" | "scripts";
  // Never through the owner MCP: the owner does this on the Board's own page.
  boardOnly?: true;
  // The listener's bounds for this route: its body in bytes (1 MiB unless set) and the seconds its answer may take.
  maxBody?: number;
  seconds?: number;
  // The status of a refusal code this route answers other than `statusOf` does; `*` is every code not named here or there.
  statuses?: Record<string, number>;
};

export const ROUTES = {
  // Apps: who may open each app
  "GET /api/app-access": { auth: "session", input: NoInput, output: AppAccessList },
  "GET /api/apps/:app/access": { auth: "session", input: NoInput, output: AppAccess },
  "POST /api/apps/:app/access": { auth: "session", input: AppAccessSet, output: AppAccess },
  "POST /api/apps/:app/roles": { auth: "session", input: AppRoleSet, output: AppAccess },

  // Audit log
  "GET /api/access/tailnet-key": { auth: "session", input: NoInput, output: TailnetKeyState, boardOnly: true },
  "POST /api/access/tailnet-key": { auth: "session", input: TailnetKeyInput, output: Ok, boardOnly: true },
  "GET /api/audit": { auth: "session", input: AuditQuery, output: AuditRead },

  // Sign-in, people, sessions and devices
  "GET /api/sign-in": { auth: "none", input: NoInput, output: SignInOptions },
  "POST /api/sign-in": { auth: "none", input: SignInInput, output: Ok, door: "password", csrf: "scripts", statuses: { "*": 401 } },
  "POST /api/sign-in/enroll": { auth: "none", input: EnrollInput, output: Enrolled, door: "password", statuses: { "*": 401 } },
  // A wrong current password is 422, not 401: the web reads every 401 as signed out.
  "POST /api/password": { auth: "session", input: PasswordChange, output: Ok, door: "password", statuses: { weak_password: 400 } },
  "POST /api/recovery-code": { auth: "session", input: NoInput, output: RecoveryCode },
  "POST /api/recovery-code/confirm": { auth: "session", input: RecoveryConfirm, output: Ok },
  "GET /api/people": { auth: "session", input: NoInput, output: People },
  "POST /api/people": { auth: "session", input: PersonAdd, output: PersonAdded, door: "password" },
  "POST /api/people/:id/reset": { auth: "session", input: NoInput, output: Ok, door: "password" },
  "POST /api/people/:id": { auth: "session", input: PersonChange, output: Ok },
  "POST /api/invites": { auth: "session", input: InviteCreate, output: Invite, door: "password" },
  "POST /api/people/:id/link": { auth: "session", input: NoInput, output: Invite, door: "password" },
  "POST /api/password/reset": { auth: "none", input: PasswordReset, output: Ok, door: "password" },
  "POST /api/invites/accept": { auth: "none", input: InviteAccept, output: PersonAdded, door: "password" },
  "POST /api/sign-out": { auth: "none", input: NoInput, output: Ok, csrf: "strict" },
  "GET /api/session": { auth: "session", input: NoInput, output: SessionView },
  "GET /api/sessions": { auth: "session", input: NoInput, output: Sessions },
  "DELETE /api/sessions/:id": { auth: "session", input: NoInput, output: Ok },
  "GET /api/mcp-clients": { auth: "session", input: NoInput, output: McpClients },
  "DELETE /api/mcp-clients/:id": { auth: "session", input: NoInput, output: Ok },
  "POST /api/backup-codes": { auth: "session", input: BackupCodesInput, output: BackupCodes, door: "password" },
  "POST /api/questions/:id": { auth: "device", input: DeviceAnswer, output: Answered },
  "POST /api/decisions/:id": { auth: "device", input: DeviceDecision, output: Decided },
  "GET /api/consent-client": { auth: "session", input: ConsentClientQuery, output: ConsentClient },

  // Connections
  "GET /api/connections": { auth: "session", input: NoInput, output: Connections },
  "GET /api/connections/banner": { auth: "session", input: NoInput, output: ReconnectBanner },
  // An adapter's pairing waits for the vendor's first step or its logout (60 s each, after a 60 s session setup and a status read).
  "POST /api/connections/:id/connect": { auth: "session", input: ConnectInput, output: ConnectStarted, boardOnly: true, seconds: 250 },
  // An adapter's pairing waits for the vendor's first step or its logout (60 s each, after a 60 s session setup and a status read).
  "POST /api/connections/:id/disconnect": { auth: "session", input: DisconnectInput, output: Disconnected, boardOnly: true, seconds: 250 },
  "GET /api/connections/sources": { auth: "session", input: NoInput, output: SourceRows, boardOnly: true },
  "POST /api/connections/:id/primary": { auth: "session", input: PrimaryInput, output: Ok, boardOnly: true },
  // A model sign-in's test call (90 s).
  "POST /api/connections/:id/test": { auth: "session", input: ConnectionTestInput, output: ConnectionTested, boardOnly: true, seconds: 100 },
  "GET /api/connections/:id/pair": { auth: "session", input: NoInput, output: PairState, boardOnly: true },
  "POST /api/connections/:id/pair/submit": { auth: "session", input: PairSubmit, output: Ok, boardOnly: true },
  "POST /api/connections/:id/pair/cancel": { auth: "session", input: NoInput, output: Ok, boardOnly: true },
  "POST /api/connections/:id/ingest": { auth: "session", input: IngestInput, output: Ok, boardOnly: true },
  // A setup step's worker op (30 s).
  "GET /api/connections/setup/:module": { auth: "session", input: NoInput, output: ConnectionSetupFlows, seconds: 40 },
  // A setup step's worker op (30 s).
  "POST /api/connections/setup/:module": { auth: "session", input: ConnectionSetupStep, output: ConnectionSetupDone, boardOnly: true, seconds: 40 },
  "POST /api/secrets": { auth: "session", input: SecretSave, output: Ok, boardOnly: true },
  // An owner-added connection's try, save and refresh read one vendor's tool list (60 s).
  "POST /api/connections/added/try": { auth: "session", input: AddedTry, output: AddedTried, boardOnly: true, seconds: 100 },
  // An owner-added connection's try, save and refresh read one vendor's tool list (60 s).
  "POST /api/connections/added": { auth: "session", input: AddedSave, output: AddedSaved, boardOnly: true, seconds: 100 },
  "POST /api/connections/added/:name/remove": { auth: "session", input: AddedRemove, output: Ok, boardOnly: true },
  // An owner-added connection's try, save and refresh read one vendor's tool list (60 s).
  "POST /api/connections/added/:name/refresh": { auth: "session", input: NoInput, output: AddedRefreshed, boardOnly: true, seconds: 100 },
  "POST /api/connections/organisation": { auth: "session", input: OrganisationChoice, output: OrganisationApplied, boardOnly: true },
  // A provider key's test call (90 s).
  "POST /api/models/providers/:id/key": { auth: "session", input: ProviderKeyInput, output: ConnectionTested, boardOnly: true, seconds: 100 },
  "POST /api/connections/:id/owner-pairing": { auth: "session", input: NoInput, output: PairCode, boardOnly: true },
  "GET /api/connections/:id/owner-pairing": { auth: "session", input: NoInput, output: OwnerPaired, boardOnly: true },
  "POST /api/connections/:id/dismiss": { auth: "session", input: ConnectionDismiss, output: Ok, boardOnly: true },
  "POST /api/connections/setup/:module/skip": { auth: "session", input: SetupSkip, output: Ok, boardOnly: true },

  // First run
  "GET /v1/firstrun/state": { auth: "none", input: FirstRunQuery, output: FirstRunState, door: "password", statuses: { busy: 409, setup_starting: 503, "*": 410 } },
  "POST /v1/firstrun/account": { auth: "none", input: FirstRunAccount, output: FirstRunAccountMade, door: "password", statuses: { ...SETUP_LINK_STATUSES, email_bound: 403 } },
  "POST /v1/firstrun/totp": { auth: "none", input: FirstRunTotp, output: FirstRunTotpAnswer, door: "password", statuses: SETUP_LINK_STATUSES },
  // OpenRouter's own key check (10 s) and the provider's test call (90 s) before the setup token closes.
  // It sets the session cookies, so a cross-site form post (text/plain JSON) must not reach it.
  "POST /v1/firstrun/finish": { auth: "none", input: FirstRunFinish, output: Ok, door: "password", csrf: "scripts", seconds: 120, statuses: SETUP_LINK_STATUSES },

  // Modules and the Library
  // A Library browse (90 s).
  "GET /api/modules": { auth: "session", input: ModulesIn, output: ModulesList, seconds: 100 },
  "GET /api/library/suggestions": { auth: "session", input: NoInput, output: LibrarySuggestions },
  // Resolving a marketplace's branch is one bounded git fetch (120 s).
  "POST /api/marketplaces/resolve": { auth: "session", input: MarketplaceResolve, output: MarketplaceResolved, seconds: 125 },
  "POST /api/modules/:name/update": { auth: "session", input: ModuleUpdate, output: SettingsSaved },
  // The update dialog's consent: one pinned git fetch (120 s) and a rolled-back install.
  "POST /api/modules/:name/consent": { auth: "session", input: ModuleConsentInput, output: ConsentShown, seconds: 130 },
  "POST /api/library/consent": { auth: "session", input: LibraryConsentInput, output: ConsentShown, seconds: 130 },
  // An install's two pinned git fetches (120 s each).
  "POST /api/library/install": { auth: "session", input: LibraryInstall, output: SettingsSaved, seconds: 255 },
  "POST /api/library/share/preview": { auth: "session", input: SharePreviewInput, output: SharePreview },
  // The owner's own save, on the Board where its preview is shown: it publishes the instance's files to a public repository.
  "POST /api/library/share": { auth: "session", input: ShareSave, output: ShareSaved, boardOnly: true },

  // Module pages
  // A page's tool may be the apps platform's deploy (its connection's 300 s).
  "POST /api/pages/:id/tools/:tool": { auth: "session", input: PageToolInput, output: PageToolAnswer, seconds: 320 },
  "GET /api/pages/:id/secret-maps": { auth: "session", input: NoInput, output: SecretMaps, seconds: 320 },
  "POST /api/pages/:id/secret-maps": { auth: "session", input: SecretMapInput, output: Ok, seconds: 320 },
  "GET /api/pages": { auth: "session", input: NoInput, output: PagesList },

  // Phone notifications and notice channels
  "GET /api/push": { auth: "session", input: NoInput, output: PushList },
  "POST /api/push": { auth: "session", input: PushAdd, output: PushAdded },
  "PATCH /api/push/:id": { auth: "session", input: PushRename, output: Ok },
  "DELETE /api/push/:id": { auth: "session", input: NoInput, output: Ok },
  "GET /api/notify/channels": { auth: "session", input: NoInput, output: NotifyChannels },
  // A channel test waits for the channel's own send, which a push service may take 15 s to accept.
  "POST /api/notify/test": { auth: "session", input: NotifyTestInput, output: NotifyTestResult, seconds: 90 },

  // Reach
  "GET /api/teammates/:key/reach": { auth: "session", input: NoInput, output: TeammateReach },

  // Tasks, chats, agents, Home, decisions, costs and flow
  "GET /api/board": { auth: "session", input: NoInput, output: Board },
  "GET /api/tasks/:id": { auth: "session", input: NoInput, output: IssueView },
  "POST /api/tasks": { auth: "session", input: TaskCreate, output: TaskCreated },
  "POST /api/tasks/:id/comments": { auth: "session", input: TaskComment, output: Posted },
  "POST /api/tasks/:id/aside": { auth: "session", input: SideChatAsk, output: SideChat },
  "POST /api/tasks/:id/assign": { auth: "session", input: TaskAssign, output: Assigned },
  "POST /api/tasks/:id/close": { auth: "session", input: TaskClose, output: Ok },
  "POST /api/tasks/:id/reopen": { auth: "session", input: NoInput, output: Ok },
  "POST /api/tasks/:id/plan": { auth: "session", input: TaskPlan, output: Planned },
  "POST /api/tasks/:id/edit": { auth: "session", input: TaskEdit, output: Ok },
  "POST /api/board/order": { auth: "session", input: TaskOrder, output: Ordered },
  "POST /api/tasks/:id/merge": { auth: "session", input: TaskMerge, output: Ok },
  "POST /api/tasks/:id/read": { auth: "session", input: NoInput, output: Ok },
  "POST /api/tasks/:id/retry": { auth: "session", input: NoInput, output: Ok },
  "POST /api/tasks/:id/stop": { auth: "session", input: StopRun, output: Stopped },
  "POST /api/tasks/:id/not-right": { auth: "session", input: NotRight, output: Posted },
  "GET /api/speech": { auth: "session", input: NoInput, output: SpeechState },
  "POST /api/speech/transcribe": { auth: "session", input: Dictated, output: Transcript, boardOnly: true, seconds: 200, maxBody: 12 * 1024 * 1024 },
  "POST /api/speech/say": { auth: "session", input: Say, output: Spoken, boardOnly: true, seconds: 110 },
  "POST /api/tasks/:id/attachments": { auth: "session", input: TaskAttach, output: AttachmentAdded, maxBody: UPLOAD_MAX },
  "POST /api/tasks/:id/recurring": { auth: "session", input: TaskRecurring, output: RecurringSet },
  "POST /api/tasks/:id/recurring/stop": { auth: "session", input: NoInput, output: RecurringStopped },
  "POST /api/schedules/:id/run": { auth: "session", input: ScheduleRun, output: RunStarted },
  "GET /api/writes": { auth: "session", input: WritesQuery, output: DecisionsList },
  // An approval card's first read may wait on its summary model, which is bounded at 60 s.
  "GET /api/writes/:id": { auth: "session", input: ExplainQuery, output: Explanation, seconds: 70 },
  "POST /api/questions/:id/answer": { auth: "session", input: QuestionAnswer, output: Answered },
  "POST /api/decisions/:id/decide": { auth: "session", input: DecisionDecide, output: Decided },
  "POST /api/writes/:id/resolve": { auth: "session", input: WriteResolve, output: Resolved },
  "GET /api/agents": { auth: "session", input: NoInput, output: Agents },
  "GET /api/connections/added/:name/access": { auth: "session", input: NoInput, output: ConnectionAccess },
  "GET /api/agents/:key": { auth: "session", input: NoInput, output: AgentPage },
  "GET /api/agents/:key/chats": { auth: "session", input: ChatsPage, output: Chats },
  "POST /api/chats": { auth: "session", input: NewChat, output: NewChatOut },
  "POST /api/chats/:id/settle": { auth: "session", input: ChatSettle, output: ChatSettled },
  "POST /api/agents/:key/chat": { auth: "session", input: ChatMessage, output: Posted },
  "GET /api/agents/:key/memory": { auth: "session", input: NoInput, output: AgentMemory },
  "GET /api/agents/:key/scorecard": { auth: "session", input: NoInput, output: Scorecard },
  "POST /api/agents/:key/stop": { auth: "session", input: AgentStop, output: AgentStopped },
  "GET /api/teammates": { auth: "session", input: NoInput, output: Teammates },
  "POST /api/teammates/:ref/start": { auth: "session", input: NoInput, output: TeammateStarted },
  "GET /api/teammates/:ref/trial": { auth: "session", input: NoInput, output: TeammateTrial },
  "POST /api/teammates/:ref/retry": { auth: "session", input: NoInput, output: TeammateRetried },
  "GET /api/modules/:name/contents": { auth: "session", input: NoInput, output: ModuleContents },
  "GET /api/home": { auth: "session", input: NoInput, output: Home },
  "GET /api/home/needs": { auth: "session", input: NeedsPage, output: Needs },
  "POST /api/home/snooze": { auth: "session", input: HomeSnooze, output: Ok },
  "POST /api/get-started": { auth: "session", input: NoInput, output: Ok },
  "POST /api/get-started/skip": { auth: "session", input: GetStartedSkip, output: Ok },
  "POST /api/get-started/tips": { auth: "session", input: GetStartedTips, output: Ok },
  "GET /api/refs": { auth: "session", input: RefsQuery, output: Refs },
  // A search's query embedding takes up to 30 s.
  "GET /api/search": { auth: "session", input: SearchQuery, output: SearchResult, seconds: 45 },
  "POST /api/box-proof": { auth: "session", input: BoxProofAsk, output: BoxProofs },
  "GET /api/box-proof": { auth: "session", input: BoxProofQuery, output: BoxProofs },
  "GET /api/models": { auth: "session", input: NoInput, output: ModelCatalog },
  "GET /api/costs": { auth: "session", input: CostsWindow, output: CostLedger },
  "GET /api/costs/top": { auth: "session", input: CostsTopQuery, output: CostTop },
  "GET /api/flow": { auth: "session", input: FlowQuery, output: Flow },
  "GET /api/attempts/:id": { auth: "session", input: NoInput, output: RunTrace },
  "GET /api/why": { auth: "session", input: WhyInput, output: Why },
  "POST /api/sources/:source/:account/:scope/resync": { auth: "session", input: NoInput, output: Ok },
  "POST /api/subscriptions/:id/resync": { auth: "session", input: NoInput, output: Ok },
  "POST /api/subscriptions/:id/replay": { auth: "session", input: Replay, output: Ok },

  // Settings and updates
  "GET /api/settings": { auth: "session", input: SettingsScope, output: SettingsRead },
  "POST /api/settings": { auth: "session", input: SettingsSave, output: SettingsSaved },
  "POST /api/settings/undo": { auth: "session", input: SettingsUndo, output: SettingsSaved },
  "GET /api/marketplaces": { auth: "session", input: NoInput, output: Marketplaces },
  "GET /api/settings/revisions": { auth: "session", input: RevisionsQuery, output: Revisions },
  "GET /api/settings/updates/refused": { auth: "session", input: NoInput, output: RefusedUpdate },
  "GET /api/skills": { auth: "session", input: NoInput, output: SkillList },
  "GET /api/settings/updates/status": { auth: "session", input: NoInput, output: UpdateStatus },
  // Product telemetry's count of the Board's own errors (lifecycle/telemetry-health.ts re-checks every field against the contract).
  "POST /api/telemetry/board-error": { auth: "session", input: BoardErrorInput, output: Ok, boardOnly: true },
  "GET /api/settings/telemetry": { auth: "session", input: NoInput, output: PrivacyState },
  // Report a problem: the bundle built and held for review, then that held bundle sent.
  "POST /api/settings/telemetry/report/preview": { auth: "session", input: ReportPreviewInput, output: PreparedReport, boardOnly: true, seconds: 30 },
  "POST /api/settings/telemetry/report": { auth: "session", input: ReportSendInput, output: Ok, boardOnly: true, seconds: 30 },
  // A Board tab's action timings and live-stream health, counted only while telemetry is on.
  "POST /api/telemetry/board-health": { auth: "session", input: BoardHealthInput, output: Ok, boardOnly: true },
  // The update review's two bounded checker calls (120 s each), then the updater starts it.
  "POST /api/settings/updates/now": { auth: "session", input: NoInput, output: UpdateRetried, seconds: 255 },
  // The update review's two bounded checker calls (120 s each), then the updater starts it.
  "POST /api/settings/updates/retry": { auth: "session", input: UpdateRetry, output: UpdateRetried, seconds: 255 },
} as const satisfies Record<string, RouteSpec>;
export type Routes = typeof ROUTES;
export type RouteKey = keyof Routes;

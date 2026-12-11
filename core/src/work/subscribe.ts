import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentNotice, append, lockHead, read, recordNotice, type Logged } from "../events/index.ts";
import { Actor, AgentId, Authority, CHECK_INPUT_PREFIX, refuse, TaskId, UserId, WorkspaceId, type Refusal } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { ToolResult } from "../writes/index.ts";
import { serialLane, serialPass } from "./loop.ts";
import { openIncidents, raiseIncident } from "./incidents.ts";
import { routineModel } from "./routine-model.ts";
import { matches, Selector, type SelectedEvent } from "./selector.ts";
import { applyPending, attachFiling, attachFilingToTask, attachOnce, lockNumbering, lockQuestions, authorityFor, chatTask, close, comment, createTask, emit, enqueue, eventConversation, filedByModule, notice, stop, type Conversation, type W, type WorkDeps } from "./tasks.ts";
import { claimEffect, recordEffect } from "../engine/index.ts";
import { unarmedSql } from "./unarmed-sql.ts";
import { lowest } from "../policy/index.ts";
import { taskTitle } from "../text/index.ts";

// An event as a subscriber receives it: owner fields from a connection that does not attest are stripped, and a held or
// pending event (a summoned conversation's) is flagged for module subscribers, which still see it.
// A module selector naming connection `core` reads the kernel's own events (`task.done`, `task.cancelled`, …).
export type Delivered = { position: string; source: string; sourceId: string; connection?: string; kind: string; actor: Actor; body: unknown; at: string; taskId?: string; route?: "held" | "pending"; released?: true };

// The ports runtime binds: module subscriber code in workers, a module's own write as its `calls.as` agent, the module's
// `calls` list, and each source connection's designated read tools (absent: not a source connection).
// `dbOnly`: an event delivery, whose host calls are kept to the database (the module host refuses the rest).
type SubscriberCalls = { handle(module: string, handler: string, events: Delivered[], o: { deadlineMs: number; dbOnly: boolean }): Promise<unknown> };
type ModuleCall = (ws: WorkspaceId, c: { module: string; agent: string; connection: string; tool: string; args: unknown; authority: Authority; key: string }) => Promise<ToolResult>;
// What an owner channel's button press says (the notify module decides it): one decision on its digest and the text it sat under, or every waiting one.
export type ChannelTap = { answer: "approve" | "reject"; decision?: string | undefined; digest?: string | undefined; shown?: string | undefined; all?: boolean | undefined; before?: number | undefined; quoted?: { at: string; id: string } | undefined };
export type ConsumerPorts = {
  subscribers?: SubscriberCalls;
  moduleCall?: ModuleCall;
  callsOf?(module: string): { as?: string; tools: Record<string, string[]> } | undefined;
  // An official or local module (not third-party): the only ones whose subscribers may tell the owner (`notify`).
  trusted?(module: string): boolean;
  // A source connection's designated read tools: absent means the connection is not a source's (no read gate), and an
  // empty list means nothing exposes it (a source that failed to load, an unknown connection).
  readsOf?(connection: string): readonly string[] | undefined;
  // An owner channel's button press, decided like a phone's tap (the notify module's `tapFromChannel`); the words come back for the owner.
  tap?(tx: Tx, ws: WorkspaceId, connection: string, t: ChannelTap): Promise<string>;
  // The workspace whose module host runs subscriber code: other workspaces' module subscriptions are not dispatched here.
  workspace?: WorkspaceId;
  // Whether the module's event deliveries are held to database work in 5 s (module API 2.1); absent, they are.
  dbOnly?(module: string): boolean;
  // The module that declares a source connection: its own subscribers read it without a grant.
  ownerOf?(connection: string): string | undefined;
  // The task labels a module's manifest lets it close by key (`closes_labelled`), honoured only for a trusted module.
  closesLabelled?(module: string): readonly string[];
};

// What a module subscriber may return: a closed union, every member bound to the position of the event that caused it,
// whose sender and authority the kernel takes from the log, never from the module.
const position = z.string().regex(/^\d+$/);
const OfPositions = z.array(position).min(1).max(100);
const FilingKey = z.string().min(3).max(500);
export const Effect = z.discriminatedUnion("kind", [
  // Without `task`, the standing task of the agent's event routine `routine` (`<module>.<routine>`), or of its one event
  // subscription when it names none.
  // `of`: the source events this work is for (earlier deliveries to this module): it carries the lowest of their verified
  // authorities, read from the log, instead of the triggering event's (a dispatcher's tick or `.due` is the system's).
  z.strictObject({ kind: z.literal("enqueue"), position, agent: z.string().min(1), task: TaskId.optional(), routine: z.string().min(1).optional(), body: z.unknown(), of: OfPositions.optional() }),
  // `prefer: "fleet_ops"`: the agent of the module providing fleet_ops (the settler) while one is on, else `agent`.
  // `owner: true` in place of `agent`: the workspace owner's task. `key`: the module's filing (C4): a task already carrying it
  // as a filing comes back (open, or in any status with `dedupe_closed`) and nothing new is made; `evidence` rides on it.
  // `attach` (with `key`): the filing goes onto the open task carrying the filing `attach` instead, as evidence (`role`
  // 'owner' only for a module that closes that task's label). `labels`, `priority`: set with the task.
  z.strictObject({ kind: z.literal("create_task"), position, agent: z.string().min(1).optional(), owner: z.literal(true).optional(), prefer: z.literal("fleet_ops").optional(), title: z.string().min(1).max(500), body: z.string().max(100_000).optional(), markers: z.array(z.string().min(1).max(500)).max(20).optional(), key: FilingKey.optional(), dedupe_closed: z.literal(true).optional(), evidence: z.record(z.string(), z.unknown()).optional(), attach: z.union([FilingKey, z.strictObject({ task: TaskId })]).optional(), role: z.enum(["owner", "evidence"]).optional(), labels: z.array(z.string().trim().min(1).max(60)).max(20).optional(), priority: z.enum(["none", "low", "medium", "high", "urgent"]).optional(), of: OfPositions.optional() })
    .refine((e) => (e.agent === undefined) !== (e.owner === undefined), "a task names one assignee: `agent` or `owner: true`")
    .refine((e) => (e.attach === undefined && e.role === undefined) || e.key !== undefined, "`attach` and `role` go with a `key`"),
  // `open_only`: the note lands only while the task is open (checked under its lock); a closed task refuses it and the module
  // hears so as its own `comment.outcome` event (`{ position, task, outcome: "refused", why }`).
  z.strictObject({ kind: z.literal("comment"), position, task: TaskId, body: z.string().min(1).max(100_000), open_only: z.literal(true).optional() }),
  // The same words, once, on each open task (open or waiting on the owner) carrying any of `markers`, the module's own key for the work: none is no error.
  z.strictObject({ kind: z.literal("comment_marked"), position, markers: z.array(z.string().min(1).max(500)).min(1).max(20), body: z.string().min(1).max(100_000) }),
  // Ends each open task carrying any of `markers` that this module's own subscriber filed (create_task): cancelled, its run
  // superseded and its computer stopped, with `body` as a notice that wakes no one. Any other task with the marker is left be,
  // and so is one waiting on a delivery whose outcome is unknown. `unarmed_item` (the `item` of the `task.unarmed` event being
  // answered): each task closes only while that item is still its newest work item and still unarmed (finished idle, or parked), checked under the task's
  // lock; otherwise it stays open (no event, no error: input arrived since, and its run's start reaches the module).
  z.strictObject({ kind: z.literal("close_marked"), position, markers: z.array(z.string().min(1).max(500)).min(1).max(20), body: z.string().min(1).max(100_000), unarmed_item: z.string().min(1).max(500).optional() }),
  // Ends the open task carrying the filing `key`, when this module filed it (role 'owner') or its manifest's `closes_labelled`
  // names one of the task's labels; `body` is a notice that wakes no one. A delivery wait still unknown keeps it, as above.
  z.strictObject({ kind: z.literal("close_keyed"), position, key: FilingKey, as: z.enum(["done", "cancelled"]).default("cancelled"), body: z.string().min(1).max(100_000) }),
  // The owner's own reply from a source (a Slack tap), authored as the event's attested owner: refused unless that event
  // carries owner authority. With `wait`, it answers only that wait while the task still waits on it; without, it never
  // answers a question the task is waiting on the owner for. `exact` (a button's press): it answers that wait only while the task waits on it, and a question since answered refuses it. Its outcome comes back to the module alone, as its own `reply.outcome`
  // event (`{ position, task, outcome: "applied" | "refused", why? }`). With `agent` (a key) in place of `task`, it is the
  // owner's chat message to that agent, on its chat task, as the Board's chat posts it. `passed` is someone else's text
  // the owner passed on (a forward): it lands first, as its own comment from the connection, not the owner, so it is fenced.
  // `files`: keys of files this module's source staged for this message (`files.stage`), attached to the task with it.
  // `conversation`: where the message came from (the router's key, channel, thread root and link), which the chat it lands on
  // and the answer's notice both take; absent, the effect adds no conversation of its own.
  z.strictObject({ kind: z.literal("reply"), position, task: TaskId.optional(), agent: z.string().min(1).optional(), wait: z.string().min(1).optional(), exact: z.literal(true).optional(), body: z.string().min(1).max(100_000), passed: z.string().min(1).max(100_000).optional(), files: z.array(z.string().min(1).max(200)).min(1).max(10).optional(), conversation: z.object({ key: z.string().min(1).max(500), channel: z.string().min(1).max(200).optional(), thread: z.string().min(1).max(200).optional(), url: z.string().min(1).max(1_000).optional() }).optional() }),
  // A line to the owner where they wrote (the event's own connection, as a reply notice): a voice note's transcript, or
  // why a file didn't come through. Only for an attested owner's event, once per event and ordinal.
  z.strictObject({ kind: z.literal("say"), position, text: z.string().min(1).max(4_000) }),
  // The owner's own button on a decision the channel showed (Telegram's Approve and Reject): decided as the owner through the
  // same tap path a phone's is, bound to the decision's digest (its first 16 or more characters) and to the notification
  // text the button sat under (`shown`). `all`: every decision this channel delivered no later than `before` that still waits and showed its whole request, each on its own
  // digest. `quoted`: the owner quoted the notification itself (WhatsApp's group), which stands for the text the button would name. Refused unless the event carries owner authority; how it went is told to the owner on that channel.
  z.strictObject({ kind: z.literal("decide"), position, answer: z.enum(["approve", "reject"]), decision: z.uuid().optional(), digest: z.string().min(16).max(64).optional(), shown: z.string().max(8_000).optional(), all: z.literal(true).optional(), before: z.number().int().positive().optional(), quoted: z.strictObject({ at: z.string().regex(/^(\/[A-Za-z0-9_]{1,64}){1,6}$/), id: z.string().min(1).max(200) }).optional() }),
  // The owner's own `/stop` from a source: stops the live run on that agent's chat task (never another task), under the same
  // owner attestation as `reply`. Its outcome comes back to the module alone, as its own `stop.outcome` event
  // (`{ position, task, outcome: "stopped" | "idle" | "refused", why? }`).
  z.strictObject({ kind: z.literal("stop"), position, agent: z.string().min(1) }),
  z.strictObject({ kind: z.literal("emit"), position, event: z.string().min(1).max(200), body: z.unknown() }),
  // A line to the owner from the module itself (monitoring's critical alert), once per event and ordinal: legacy modules'
  // notify_owner. A module with no agent of its own has no `calls.as` to send `core.notify` as.
  z.strictObject({ kind: z.literal("notify"), position, notice: AgentNotice }),
  // With `ref`, how the call ended comes back to the module alone, as its own `call.outcome` event (`{ position, ref, connection,
  // tool, outcome: "delivered" | "failed" | "refused" | "unknown", why? }`), so the module records the outcome of that call.
  z.strictObject({ kind: z.literal("call"), position, connection: z.string().min(1), tool: z.string().min(1), args: z.unknown(), ref: z.string().min(1).max(200).optional(), of: OfPositions.optional() }),
]);
export type Effect = z.infer<typeof Effect>;

const AgentSub = z.object({
  workspace_id: WorkspaceId,
  id: z.uuid(),
  agent_id: AgentId,
  // An event routine's standing task, filed at its first event (null until then, and after it closes).
  task_id: TaskId.nullable(),
  routine: z.string().nullable(),
  schedule_id: z.string().nullable(),
  history: z.boolean(),
  kinds: z.array(z.string()),
  sources: z.array(z.string()),
  position: z.coerce.bigint(),
  filter: Selector.nullable(),
  state: z.enum(["active", "behind"]),
  tools: z.array(z.string()).nullable(),
  due_at: z.date().nullable(),
  held: z.boolean(),
  // Held because the owner paused it (else its agent is off or a connection it requires is not connected).
  paused: z.boolean(),
});
const ModuleSub = z.object({
  workspace_id: WorkspaceId,
  id: z.uuid(),
  module: z.string(),
  handler: z.string(),
  position: z.coerce.bigint(),
  filter: Selector,
  state: z.enum(["active", "behind"]),
  tries: z.number(),
});
const BATCH = 100;
// How many pages a held routine reads to tell whether the window floor passed anything it would have read.
const MISSED_PAGES = 5;
// The kernel events a subscriber may read: the task lifecycle, with its public body, and a check run's end (its id and
// verdict only: its record is read through `checks.result`, by the module that started it), the host's own idle reboot
// (`host.reboot`: its text, for the fleet's log), and a release that settled healthy
// (`deploy.settled`: release, product commit, previous, time, repository), and a problem the kernel's own check found after
// an update (`upgrade.problem`: a public-safe report, src/lifecycle/problems.ts).
const PUBLIC_CORE = new Set(["task.created", "task.assigned", "task.owner_replied", "task.done", "task.cancelled", "task.reopened", "check.finished", "host.reboot", "deploy.settled", "upgrade.problem"]);
// A run starting or ending on a task, or a filing added to an open task (its keys, filers and roles: a second origin of the same
// obligation): reaches a module subscription only when its selector names the kind (a module that owns the work can end a task
// whose cause is gone before it works); a `core` subscription naming no kinds never gets it.
const NAMED_CORE = new Set(["attempt.started", "attempt.done", "attempt.failed", "attempt.refused", "attempt.stopped", "code.pushed", "task.unarmed", "task.filed"]);
// `task.unarmed` (a task left with nothing armed, work/unarmed.ts) is addressed: only the module its body names, the one that filed the task, takes it.
const ADDRESSED = "task.unarmed";
// A module subscription naming `core` also reads `settings.changed`, narrowed to the setting keys that module declares
// (`{ revision, keys }`); a change to none of them does not reach it. Agents' subscriptions never read it.
const SETTINGS_CHANGED = "settings.changed";
// Each changed setting key's declaring module, as the settings catalog named it when the change was saved.
const Changed = z.object({ revision: z.unknown(), modules: z.record(z.string(), z.string()) });
// A module's reply, stop and call receipts reach only that module's own subscriptions.
const RECEIPT = "reply.outcome";
const STOP_RECEIPT = "stop.outcome";
const CALL_RECEIPT = "call.outcome";
const COMMENT_RECEIPT = "comment.outcome";
const receipt = (e: Pick<Logged, "kind" | "actor" | "sourceId">) => (e.kind === RECEIPT || e.kind === STOP_RECEIPT || e.kind === CALL_RECEIPT || e.kind === COMMENT_RECEIPT) && emitted(e);

// An event routine runs only while its schedule row allows: not paused, its agent enabled, every connection it requires
// connected (`schedules.needs` holds only required ones). Its events batch to the earliest cron slot of its lines (none: as they arrive). `s` is the subscription.
const ROUTINE_HELD = `exists (select 1 from core.schedules sc join core.agents a on a.workspace_id = sc.workspace_id and a.id = sc.agent_id
  where sc.workspace_id = s.workspace_id and sc.id = s.schedule_id and (sc.paused or not a.enabled
    or exists (select 1 from unnest(sc.needs) n where not exists (select 1 from core.connections c where c.workspace_id = sc.workspace_id and c.name = n and c.status = 'connected'))))`;
const ROUTINE_DUE = `(select min(x.next_at) from core.schedules sc join core.schedules x on x.workspace_id = sc.workspace_id and (x.key = sc.key or starts_with(x.key, sc.key || '#'))
  where sc.workspace_id = s.workspace_id and sc.id = s.schedule_id and x.cron is not null and not x.paused)`;
const ROUTINE_PAUSED = `exists (select 1 from core.schedules sc where sc.workspace_id = s.workspace_id and sc.id = s.schedule_id and sc.paused)`;
// A recipe routine's scope is its schedule's resolved tools, read live, so a refresh that narrows them narrows delivery.
const ROUTINE_TOOLS = `(select case when sc.task_template ? 'tools' then array(select jsonb_array_elements_text(sc.task_template->'tools')) end
  from core.schedules sc where sc.workspace_id = s.workspace_id and sc.id = s.schedule_id)`;
const AGENT_COLS = `s.workspace_id, s.id, s.agent_id, s.task_id, s.routine, s.schedule_id, s.history, s.kinds, s.sources, s.position, s.filter, s.state, ${ROUTINE_TOOLS} as tools, ${ROUTINE_DUE} as due_at, ${ROUTINE_HELD} as held, ${ROUTINE_PAUSED} as paused`;

const Template = z.object({ title: z.string(), body: z.string().default(""), tools: z.array(z.string()).optional() });

// The title and body a routine's standing task carries: `createTask` splits a title with a line break in it, or cuts a
// long one and leads the body with the whole text (`taskTitle`), so a re-registration looks for the task as it was filed.
const standingFiled = (t: z.infer<typeof Template>): { title: string; body: string } => {
  const filed = taskTitle(t.title, t.body);
  return { title: filed.title, body: filed.body ?? "" };
};

// An open standing task a re-registration of `sub` can carry on: one its predecessor filed for the same agent, title and
// body (the title and body `createTask` stored, never rendered) and left unowned when a load dropped its subscription row
// (a release or restart, a rename, a module turned off and on). The predecessor is demonstrable, never just a title: a
// task a module stamped at retraction (`created_by.module`) is only adopted by that module, so another module's routine
// of the same title and body cannot take it. Two candidates are no guess, so none is adopted; the next event files a
// fresh task and the scheduler retires the rest.
async function adoptStandingTask(
  tx: Tx,
  ws: WorkspaceId,
  sub: { id: string; agent_id: AgentId; schedule_id: string | null },
  title: string,
  body: string,
): Promise<TaskId | undefined> {
  const { rows } = await tx.query(
    `select t.id, (t.created_by->>'schedule' = $4::text) as mine from core.tasks t
      where t.workspace_id = $1 and t.assignee_agent_id = $2 and t.status in ('open', 'waiting_owner')
        and t.title = $3 and t.body = $5 and t.schedule_id is null and t.chat_agent is null
        and t.created_by->>'kind' = 'schedule' and t.created_by->>'standing' = 'true'
        and not exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id and s.task_id = t.id)
        and (t.created_by->>'module' is null
          or t.created_by->>'module' = (select split_part(s.routine, '.', 1) from core.subscriptions s where s.workspace_id = $1 and s.id = $6))
      order by (t.created_by->>'schedule' = $4::text) desc, t.created_at, t.id
      limit 2
      for update of t`,
    [ws, sub.agent_id, title, sub.schedule_id, body, sub.id],
  );
  const pick = rows.length === 1 ? rows[0] : rows.length === 2 && rows[0]?.mine === true && rows[1]?.mine === false ? rows[0] : undefined;
  const task = TaskId.optional().parse(pick?.id);
  if (!task) return undefined;
  await tx.query("update core.subscriptions set task_id = $3 where workspace_id = $1 and id = $2", [ws, sub.id, task]);
  return task;
}

// An event routine's standing task: its open one, or a new one its schedule files (so a recipe's narrowing reaches it).
// The caller holds the subscription row's lock. Its first input waits for the events it is filed for, and is due no
// sooner than they are.
async function routineTask(w: W, s: { id: string; agent_id: AgentId; task_id: TaskId | null; schedule_id: string | null; due_at?: Date | null }): Promise<TaskId | undefined> {
  if (s.task_id) {
    const open = await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 and status in ('open', 'waiting_owner') for share", [w.ws, s.task_id, s.agent_id]);
    if (open.rowCount) return s.task_id;
  }
  if (!s.schedule_id) return undefined;
  const sc = await w.tx.query("select task_template from core.schedules where workspace_id = $1 and id = $2", [w.ws, s.schedule_id]);
  if (!sc.rowCount) return undefined;
  const t = Template.parse(sc.rows[0]?.task_template);
  // A row that lost its task (a load that dropped it, a rename) carries on the open task its predecessor left.
  const filed = standingFiled(t);
  const adopted = await adoptStandingTask(w.tx, w.ws, s, filed.title, filed.body);
  if (adopted) return adopted;
  // The task a move left behind is locked before the new one is made (task, then numbering and head: the order its runs take).
  const left = TaskId.nullable().optional().parse((await w.tx.query("select handoff_from from core.subscriptions where workspace_id = $1 and id = $2", [w.ws, s.id])).rows[0]?.handoff_from);
  if (left) await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, left]);
  const task = await createTask(w, { title: t.title, body: t.body, assignee: { agent: s.agent_id }, by: { kind: "schedule", schedule: s.schedule_id, standing: true }, authority: "owner", ...(t.tools ? { tools: t.tools } : {}), ...(s.due_at ? { due: s.due_at } : {}), hold: true });
  await routineModel(w, task, s.schedule_id);
  // The routine moved to another agent (`handoff_from`): the standing task it left is handed over here, in the same transaction
  // that names the new one, so a routine never has two.
  const moved = await w.tx.query("update core.subscriptions set task_id = $3, handoff_from = null where workspace_id = $1 and id = $2 returning (select handoff_from from core.subscriptions where workspace_id = $1 and id = $2) as former", [w.ws, s.id, task]);
  const former = TaskId.nullable().optional().parse(moved.rows[0]?.former);
  if (former) await handOver(w, former, { agent: s.agent_id, task }, s.due_at ?? undefined);
  return task;
}

/**
 * A routine's former standing task, once its routine runs as another agent: what it still owed (its run's snapshot too: the
 * run is superseded) moves to the new standing task under the same keys and the routine's due time, and the former task closes
 * as cancelled. The caller decides when the new task's batch is due.
 */
async function handOver(w: W, former: TaskId, to: { agent: AgentId; task: TaskId }, due?: Date): Promise<number> {
  const open = await w.tx.query("select assignee_agent_id from core.tasks where workspace_id = $1 and id = $2 and status in ('open', 'waiting_owner') for no key update", [w.ws, former]);
  const holder = AgentId.nullable().optional().parse(open.rows[0]?.assignee_agent_id);
  if (!holder) return 0;
  const { rows } = await w.tx.query(
    `select i.key, i.sender, i.authority, i.body, i.tools from core.inputs i join core.pending p on p.workspace_id = i.workspace_id and p.agent_id = i.agent_id and p.task_id = i.task_id
     where i.workspace_id = $1 and i.task_id = $2 and i.agent_id = $3 and i.revision > p.acked order by i.revision`,
    [w.ws, former, holder],
  );
  for (const r of rows.map((x) => z.object({ key: z.string().nullable(), sender: Actor, authority: Authority, body: z.unknown(), tools: z.array(z.string()).nullable() }).parse(x))) {
    await enqueue(w, { agent: to.agent, task: to.task, ...(r.key ? { key: r.key } : {}), ...(r.tools ? { tools: r.tools } : {}), ...(due ? { due } : {}), hold: true, input: { sender: r.sender, authority: r.authority, body: r.body } });
  }
  await close(w, former, "cancelled", { kind: "system" });
  return rows.length;
}

/**
 * A routine whose agent changed (`handoff_from`) and that may run: the standing task left behind is handed over at once. With
 * nothing owed it just closes; the new standing task is made by the next delivery, as any routine's first. One routine per
 * transaction, so the former task's lock is always taken before the workspace locks.
 */
export async function handOverRoutine(w: W, sub: string): Promise<void> {
  const { rows } = await w.tx.query(
    `select s.id, s.agent_id, s.task_id, s.schedule_id, s.handoff_from, ${ROUTINE_DUE} as due_at from core.subscriptions s
     where s.workspace_id = $1 and s.id = $2 and s.owner_kind = 'agent' and s.routine is not null and s.handoff_from is not null and not ${ROUTINE_HELD}
     for update of s skip locked`,
    [w.ws, sub],
  );
  for (const r of rows.map((x) => z.object({ id: z.string(), agent_id: AgentId, task_id: TaskId.nullable(), schedule_id: z.string().nullable(), handoff_from: TaskId, due_at: z.date().nullable() }).parse(x))) {
    // Under the former task's lock and the event head, so no input reaches it between this check and its close.
    await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, r.handoff_from]);
    // Tasks waiting on its replies are locked before the head too, as a finish that closes does: the close expires those waits.
    await lockQuestions(w, r.handoff_from);
    await lockNumbering(w.tx, w.ws);
    await lockHead(w.tx, w.ws);
    const owed = await w.tx.query("select 1 from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id and t.assignee_agent_id = p.agent_id where p.workspace_id = $1 and p.task_id = $2 and p.revision > p.acked", [w.ws, r.handoff_from]);
    if (owed.rowCount) {
      const task = await routineTask(w, r);
      if (task) await applyPending(w, { agent: r.agent_id, task }, { kind: "due", now: w.now() });
      continue;
    }
    await w.tx.query("update core.subscriptions set handoff_from = null where workspace_id = $1 and id = $2", [w.ws, r.id]);
    await handOver(w, r.handoff_from, { agent: r.agent_id, task: r.handoff_from });
  }
}
const MODULE_BATCH = 50;
const SLOW_HANDLER_MS = 50;
const SLOW_PASS_MS = 1000;
// An event delivery is database work only: twice the slowest healthy full batch measured live (50 events, 2.5 s). A work pass
// (the module's own `.due`, ticks and receipts) may read vendors and start checks, in its own lane.
const EVENT_MS = 5_000;
const WORK_MS = 30_000;
const POISON_TRIES = 3;
/** The producer of the incidents the consumer raises about a module's delivery; one cause per module. */
export const DELIVERY = "core:consumer";
export const deliveryCause = (module: string) => `module:${module}`;

/** A handler's failure that cannot succeed before `at` (epoch ms), as the module said it (the SDK's `RetryAt`): the subscription waits for it, and no try is counted. */
export class HandlerRetry extends Error {
  readonly at: number;
  constructor(message: string, at: number) {
    super(message);
    this.at = at;
  }
}
type DeliveryKind = "event" | "work";
/** Work: what the module produced for itself (its emitted events, ticks and call receipts); anything else is an event. */
const kindOf = (e: Delivered, module: string): DeliveryKind => (e.source === module && e.actor.kind === "system" ? "work" : "event");
type Timing = { handler: string; kind: DeliveryKind; ms: number; events: number; outcome: string; at: Date };
const RECENT_MS = 10 * 60_000;
/** A delivery that broke the subscriber contract: it ran past its budget, or an event delivery made a host call other than database work. */
export class HandlerBreach extends Error {
  readonly reason: "timeout" | "db_only";
  constructor(message: string, reason: "timeout" | "db_only") {
    super(message);
    this.reason = reason;
  }
}
export const RELEASE = "release:";
const OWNER_FIELDS = ["from_owner", "to_agent", "entry"] as const;
const Body = z.looseObject({ resource: z.string().optional(), kind: z.string().optional(), author: z.string().optional(), labels: z.array(z.string()).optional(), text: z.string().optional(), bot: z.boolean().optional(), data: z.record(z.string(), z.unknown()).optional() });

// The connection an event came from: a connector's own, or the one a released copy hands back.
// An event a module subscriber's `emit` effect wrote: system-authored under the module's name, keyed by its effect.
const emitted = (e: Pick<Logged, "actor" | "sourceId">) => e.actor.kind === "system" && e.sourceId.startsWith("sub:");
/** A tick event's source id prefix (`tick:<name>:<slot>`, posted by scheduler.ts `ticks`). */
export const TICK = "tick:";
// The scheduler's tick for a module: it reaches only that module's own subscriber.
const ticked = (e: Pick<Logged, "actor" | "sourceId" | "source">, module: string) => e.actor.kind === "system" && e.sourceId.startsWith(TICK) && e.source === module;

export function connectionOf(e: Pick<Logged, "source" | "actor">): string | undefined {
  if (e.source.startsWith(RELEASE)) return e.source.slice(RELEASE.length);
  // The connection the host bound when it logged the event (a module's own appends carry its module name as source).
  // Kernel bookkeeping (`core`) that a connector's words caused, such as `comment.added`, is not that connection's event.
  return e.actor.kind === "connector" && e.source !== "core" ? e.actor.connection : undefined;
}

// Owner fields are honoured only from a connection that attests; anywhere else a reader never sees them.
function strip(body: unknown, attests: boolean): unknown {
  if (attests || typeof body !== "object" || body === null || Array.isArray(body)) return body;
  const out: Record<string, unknown> = { ...body };
  for (const f of OWNER_FIELDS) delete out[f];
  return out;
}

function selected(e: Logged, connection: string): SelectedEvent {
  const b = Body.safeParse(e.body);
  const d = b.success ? b.data : {};
  return {
    connection,
    resource: d.resource ?? "",
    kind: e.kind,
    ...(d.author === undefined ? {} : { author: d.author }),
    ...(d.labels === undefined ? {} : { labels: d.labels }),
    ...(d.text === undefined ? {} : { text: d.text }),
    ...(d.bot === undefined ? {} : { bot: d.bot }),
    ...(d.data === undefined ? {} : { data: d.data }),
  };
}

// Subscribers read only what the router has routed: no router row means nothing is delivered, never unrouted delivery.
async function ceiling(tx: Tx, ws: WorkspaceId): Promise<bigint | undefined> {
  const { rows } = await tx.query("select position from core.subscriptions where workspace_id = $1 and owner_kind = 'router'", [ws]);
  return rows[0] ? z.coerce.bigint().parse(rows[0].position) : undefined;
}

export async function routesOf(tx: Tx, ws: WorkspaceId, rows: Logged[]): Promise<Map<bigint, string>> {
  if (!rows.length) return new Map();
  const { rows: r } = await tx.query("select position, route from core.event_routes where workspace_id = $1 and position = any($2::bigint[])", [ws, rows.map((e) => e.position.toString())]);
  return new Map(r.map((x) => [z.coerce.bigint().parse(x.position), z.string().parse(x.route)]));
}

// A released copy reaches a reader as its original's sender, with the authority that sender has.
// It carries the original's time too: the message arrived then, not when its summons was released.
async function originalsOf(tx: Tx, ws: WorkspaceId, rows: Logged[]): Promise<Map<bigint, { actor: Actor; at: Date }>> {
  const copies = rows.filter((e) => e.source.startsWith(RELEASE));
  if (!copies.length) return new Map();
  const { rows: r } = await tx.query(
    `select r.copy_position, l.actor, l.at from core.summon_releases r join events.log l on l.workspace_id = r.workspace_id and l.position = r.original_position
     where r.workspace_id = $1 and r.copy_position = any($2::bigint[])`,
    [ws, copies.map((e) => e.position.toString())],
  );
  return new Map(r.map((x) => [z.coerce.bigint().parse(x.copy_position), { actor: Actor.parse(x.actor), at: z.date().parse(x.at) }]));
}

export async function subscriptionDisposition(tx: Tx, ws: WorkspaceId, sub: string, d: { outcome: string; why: string; position?: bigint; sourceId?: string; detail?: Record<string, unknown> }) {
  await tx.query("insert into core.dispositions (workspace_id, subject_kind, subject, position, source_id, outcome, why, detail) values ($1, 'subscription', $2, $3, $4, $5, $6, $7)", [
    ws, `subscription:${sub}`, d.position?.toString() ?? null, d.sourceId ?? null, d.outcome, d.why, JSON.stringify({ subscription: sub, ...d.detail }),
  ]);
}

// How far back a subscription that could not run is replayed once it can: older events are let go, as retention does at
// two weeks. The checkpoint is never moved past the log's head, and never back.
const REPLAY_DAYS = 7;
async function replayFloor(tx: Tx, ws: WorkspaceId): Promise<bigint> {
  const { rows } = await tx.query(
    `select greatest(h.pruned_through, coalesce((select min(position) - 1 from events.log where workspace_id = $1 and at >= now() - make_interval(days => $2)), h.position)) as p
     from events.heads h where h.workspace_id = $1`,
    [ws, REPLAY_DAYS],
  );
  return rows[0] ? z.coerce.bigint().parse(rows[0].p) : 0n;
}
const withinWindow = async (tx: Tx, ws: WorkspaceId, from: bigint, through: bigint): Promise<bigint> => {
  const floor = await replayFloor(tx, ws);
  return from > floor ? from : floor < through ? floor : through;
};

// A held routine keeps its checkpoint while the replay window covers it. What the floor passes is recorded with the move:
// one open window_expired row for the hold, extended while the floor keeps passing its checkpoint, and opened only when the
// passed range held something the routine would have read (`missed`).
async function holdWithinWindow(tx: Tx, ws: WorkspaceId, sub: string, from: bigint, through: bigint, missed: (from: bigint, to: bigint) => Promise<boolean>): Promise<void> {
  const to = await withinWindow(tx, ws, from, through);
  if (to === from) return;
  const extended = await tx.query(
    "update core.dispositions set detail = detail || jsonb_build_object('to', $4::text) where workspace_id = $1 and subject = $2 and outcome = 'window_expired' and resolved_at is null and detail ? 'held' and detail->>'to' = $3",
    [ws, `subscription:${sub}`, from.toString(), to.toString()],
  );
  if (!extended.rowCount && (await missed(from, to))) await subscriptionDisposition(tx, ws, sub, { outcome: "window_expired", why: "the routine was held (its agent off or a connection it requires not connected) longer than the replay window", position: from, detail: { from: from.toString(), to: to.toString(), held: true } });
  await tx.query("update core.subscriptions set position = $3 where workspace_id = $1 and id = $2", [ws, sub, to.toString()]);
}

// A connection the subscriber names and was never granted a read of: one open, payload-free `refused` per (subscription,
// connection), written under the subscription's row lock with its checkpoint move. Retention keeps it while it is open;
// each later refusal moves its time, so the fleet's recent view shows it while events keep being refused.
// A connection read again (its grant was added since), or one only a wildcard matched and so is not a refusal, resolves
// its open refusal in the same transaction.
async function refuseUngranted(tx: Tx, ws: WorkspaceId, sub: string, connections: Iterable<string>, granted: Iterable<string> = [], settled: Iterable<string> = []): Promise<void> {
  const read = [...granted, ...settled];
  if (read.length) await tx.query("update core.dispositions set resolved_at = now() where workspace_id = $1 and subject = $2 and outcome = 'refused' and resolved_at is null and detail->>'connection' = any($3)", [ws, `subscription:${sub}`, read]);
  for (const c of connections) {
    const open = await tx.query("update core.dispositions set at = now() where workspace_id = $1 and subject = $2 and outcome = 'refused' and resolved_at is null and detail->>'connection' = $3", [ws, `subscription:${sub}`, c]);
    if (!open.rowCount) await subscriptionDisposition(tx, ws, sub, { outcome: "refused", why: `not granted a read of ${c}: its events are not delivered to this subscriber`, detail: { connection: c } });
  }
}

/**
 * Remembers where a refused module's subscriptions stood (its subscriber handlers, and the event routines it declares),
 * before the refusal retracts them, so the ones made again when the module loads resume there, under their own ids. The
 * module's first refusal is marked too, for a subscription it did not have yet.
 */
export async function parkSubscriptions(tx: Tx, ws: WorkspaceId, module: string): Promise<void> {
  await tx.query(
    `insert into core.parked_cursors (workspace_id, key, position, sub_id)
     select workspace_id, case when owner_kind = 'module' then 'module:' || module || ':' || handler else 'routine:' || routine end, position, id from core.subscriptions
     where workspace_id = $1 and ((owner_kind = 'module' and module = $2) or (owner_kind = 'agent' and starts_with(routine, $2 || '.')))
     on conflict (workspace_id, key) do update set position = excluded.position, sub_id = excluded.sub_id, parked_at = now()`,
    [ws, module],
  );
  await tx.query(
    "insert into core.parked_cursors (workspace_id, key, position) values ($1, 'mark:' || $2, coalesce((select position from events.heads where workspace_id = $1), 0)) on conflict (workspace_id, key) do nothing",
    [ws, module],
  );
}

/** A module turned off, or loaded with its subscriptions made again, keeps no parked checkpoint. */
export async function dropParked(tx: Tx, ws: WorkspaceId, module: string): Promise<void> {
  await tx.query("delete from core.parked_cursors where workspace_id = $1 and (key = 'mark:' || $2 or starts_with(key, 'module:' || $2 || ':') or starts_with(key, 'routine:' || $2 || '.'))", [ws, module]);
}

// Where a subscription made again begins, and the id it had: its parked checkpoint, else where its module was first refused,
// within the replay window; undefined for the usual start.
// A `history` subscription it never had starts at its retained history, not at the mark.
async function resumeFrom(tx: Tx, ws: WorkspaceId, key: string, module: string, history: boolean): Promise<{ position: bigint; id: string | null } | undefined> {
  const own = await tx.query("delete from core.parked_cursors where workspace_id = $1 and key = $2 returning position, sub_id", [ws, key]);
  const row = own.rows[0] ?? (history ? undefined : (await tx.query("select position, null::uuid as sub_id from core.parked_cursors where workspace_id = $1 and key = $2", [ws, `mark:${module}`])).rows[0]);
  if (!row) return undefined;
  const parked = z.coerce.bigint().parse(row.position);
  const floor = await replayFloor(tx, ws);
  return { position: parked > floor ? parked : floor, id: z.string().nullable().parse(row.sub_id ?? null) };
}

// Retention removed events a subscription never saw: it stops and says so until the owner resyncs it (Q4). A module
// subscription that declared `on_behind: resync` (it converges from level events) moves past the gap itself, in the same
// transaction, the window_expired disposition kept as the record.
async function behind(tx: Tx, ws: WorkspaceId, sub: string, from: bigint, through: bigint) {
  await tx.query("update core.subscriptions set state = 'behind' where workspace_id = $1 and id = $2", [ws, sub]);
  await subscriptionDisposition(tx, ws, sub, { outcome: "window_expired", why: "retention removed events this subscription had not read", position: from, detail: { from: from.toString(), to: through.toString() } });
  const own = await tx.query("select 1 from core.subscriptions where workspace_id = $1 and id = $2 and owner_kind = 'module' and on_behind = 'resync'", [ws, sub]);
  if (own.rowCount) await toFloor(tx, ws, sub, from, "the subscription resynced itself past the removed events (on_behind: resync)");
}

/** A behind subscription moved to the retention watermark and active again; its window_expired disposition resolved. */
async function toFloor(tx: Tx, ws: WorkspaceId, sub: string, from: bigint, why: string): Promise<bigint> {
  const head = await tx.query("select coalesce((select pruned_through from events.heads where workspace_id = $1), 0) as p", [ws]);
  const through = z.coerce.bigint().parse(head.rows[0]?.p);
  await tx.query("update core.subscriptions set position = greatest(position, $3), state = 'active', tries = 0 where workspace_id = $1 and id = $2", [ws, sub, through.toString()]);
  await tx.query("update core.dispositions set resolved_at = now() where workspace_id = $1 and subject = $2 and outcome = 'window_expired' and resolved_at is null", [ws, `subscription:${sub}`]);
  await subscriptionDisposition(tx, ws, sub, { outcome: "resynced", why, detail: { from: from.toString(), to: through.toString() } });
  return through;
}

// A `settings.changed` body as one module reads it: only the keys it declares, or undefined when none changed.
const ownSettings = (body: unknown, module: string): { revision: unknown; keys: string[] } | undefined => {
  const b = Changed.safeParse(body);
  if (!b.success) return undefined;
  const keys = Object.entries(b.data.modules).flatMap(([key, owner]) => (owner === module ? [key] : []));
  return keys.length ? { revision: b.data.revision, keys } : undefined;
};

/**
 * What a module subscription's selector takes of one logged event, as delivery reads it: the connection it arrives on,
 * the source connection for the read gate, and the module's own `settings.changed` body. Undefined when it does not take it.
 */
export function moduleSelects(e: Logged, filter: Selector, module: string): { connection: string; source: string | undefined; settings: { revision: unknown; keys: string[] } | undefined } | undefined {
  if (receipt(e) && e.source !== module) return undefined;
  if (e.source === "core" && e.kind === ADDRESSED && z.object({ module: z.string() }).safeParse(e.body).data?.module !== module) return undefined;
  // Kernel events reach only a subscription that names `core`, and only the task lifecycle with its public body (and
  // the module's own settings changes, and a run's start where the selector names it).
  const kernel = e.source === "core";
  const settings = kernel && e.kind === SETTINGS_CHANGED ? ownSettings(e.body, module) : undefined;
  if (kernel && (filter.connection !== "core" || !(PUBLIC_CORE.has(e.kind) || settings || (NAMED_CORE.has(e.kind) && filter.kind?.includes(e.kind))))) return undefined;
  // A module's emitted events are selected only by naming their producer: a `*` selector never takes them, so an
  // emitting wildcard subscriber cannot feed itself. Other host bookkeeping (notices) reaches no module.
  const source = kernel ? undefined : connectionOf(e);
  if (!kernel && source === undefined && !((emitted(e) || ticked(e, module)) && filter.connection === e.source)) return undefined;
  const connection = kernel ? "core" : (source ?? e.source);
  return matches(filter, selected(e, connection)) ? { connection, source, settings } : undefined;
}

/**
 * Delivery's ownership gate, applied to the events `moduleSelects()` takes: a `code.pushed` receipt reaches only the module
 * whose own subscriber filed the task it names. A taskless push, an unknown task or another module's task reaches none.
 * Every other event is unaffected.
 */
export async function moduleOwnsEvent(tx: Tx, ws: WorkspaceId, module: string, e: Logged): Promise<boolean> {
  if (e.source !== "core" || e.kind !== "code.pushed") return true;
  if (!e.taskId) return false;
  const { rowCount } = await tx.query(`select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and ${filedByModule("$3")}`, [ws, e.taskId, module]);
  return (rowCount ?? 0) > 0;
}

// Each subscription turns new log events into owed input on its standing task (agents) or into its handler's effects
// (modules), keyed by position so each is owed once, and advances its checkpoint in the same transaction.
// `route` is the router's pass, run first on every kick so subscribers read what it has just routed.
/** The module host's read ports a delivery gate needs, shared with the detector's waiting count. */
export type ModuleGate = Pick<ConsumerPorts, "readsOf" | "ownerOf" | "callsOf">;

/** An agent reads a source connection only while it holds one of that connection's designated read tools. */
async function grantedRead(tx: Tx, ws: WorkspaceId, agent: AgentId, connection: string, scope: string[] | null, reads: readonly string[]): Promise<boolean> {
  const allowed = scope ? reads.filter((t) => scope.includes(`${connection}.${t}`)) : [...reads];
  if (!allowed.length) return false;
  const { rowCount } = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = any($4)", [ws, agent, connection, allowed]);
  return (rowCount ?? 0) > 0;
}

/**
 * Module code's read gate, [R:core.routed-before-delivered]: the owning module, or its own enabled `calls.as` agent.
 * The detector applies this to the same events delivery does, so a subscription is not reported behind on an event it
 * would never be handed.
 */
export async function moduleReadable(tx: Tx, ws: WorkspaceId, module: string, connection: string, gate: ModuleGate): Promise<boolean> {
  return (await moduleAccess(tx, ws, module, connection, gate)) === "read";
}

// `off`: no loaded module serves the source now, or its `calls.as` agent holds the read grant but is disabled: temporary
// states that are no refusal.
type Access = "read" | "off" | "ungranted";
async function moduleAccess(tx: Tx, ws: WorkspaceId, module: string, connection: string, gate: ModuleGate): Promise<Access> {
  const reads = gate.readsOf?.(connection);
  if (reads === undefined || gate.ownerOf?.(connection) === module) return "read";
  if (!reads.length && gate.ownerOf?.(connection) === undefined) return "off";
  const as = gate.callsOf?.(module)?.as;
  const agent = as ? await tx.query("select id, enabled from core.agents where workspace_id = $1 and key = $2 and module = $3", [ws, as, module]) : undefined;
  const row = agent?.rows[0];
  if (!row || !(await grantedRead(tx, ws, AgentId.parse(row.id), connection, null, reads))) return "ungranted";
  return row.enabled === true ? "read" : "off";
}

// Whether a replay that answers a set-aside row finds it settled: the row exists (the event was poisoned) and a replay
// that ran first resolved it, so this one must deliver nothing. A position with no poison row is not a set-aside replay
// (the Board's eligibility checks decide it). In the module's lane two replays of one position run one after the other; an
// agent replay takes the row under this lock in the transaction that enqueues and resolves it.
const replaySettled = async (tx: Tx, ws: WorkspaceId, sub: string, at: bigint): Promise<boolean> => {
  const rows = await tx.query("select resolved_at from core.dispositions where workspace_id = $1 and subject = $2 and position = $3 and outcome = 'poison' for update", [ws, `subscription:${sub}`, at.toString()]);
  return rows.rows.length > 0 && rows.rows.every((r) => r.resolved_at !== null);
};

export function startConsumer(store: Store, deps: WorkDeps, o: { backstopMs?: number; ports?: ConsumerPorts; route?: () => Promise<void> } = {}) {
  const ports = o.ports ?? {};
  // A source connection's events reach an agent only while it holds one of that source's designated read tools (and,
  // for a recipe's routine, only through the recipe's own tools).
  // `off`: no loaded module serves that source now (its events wait on nothing and are no refusal).
  const readable = async (tx: Tx, ws: WorkspaceId, agent: AgentId, connection: string, scope: string[] | null): Promise<Access> => {
    const reads = ports.readsOf?.(connection);
    if (reads === undefined) return "read";
    if (!reads.length && ports.ownerOf?.(connection) === undefined) return "off";
    return (await grantedRead(tx, ws, agent, connection, scope, reads)) ? "read" : "ungranted";
  };

  const agentPass = async (listed: { workspace_id: WorkspaceId; id: string }) => {
    await store.tx(async (tx) => {
      const w: W = { ...deps, tx, ws: listed.workspace_id };
      // The whole delivery row is read under its lock, so a publish that changed the routine since the listing is seen.
      const locked = await tx.query(`select ${AGENT_COLS} from core.subscriptions s where s.workspace_id = $1 and s.id = $2 for update of s skip locked`, [listed.workspace_id, listed.id]);
      if (!locked.rowCount) return;
      const s = AgentSub.parse(locked.rows[0]);
      if (s.state !== "active") return;
      const after = s.position;
      const sub = s;
      // Delivery waits while a fixed standing task belongs to another agent: nothing is queued for a former assignee and
      // the checkpoint stays put. The share lock orders this against a concurrent reassignment.
      if (!sub.routine) {
        const target = await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 for share", [s.workspace_id, sub.task_id, s.agent_id]);
        if (!target.rowCount) return;
      }
      const through = await ceiling(tx, s.workspace_id);
      if (through === undefined || through <= after) return;
      const advance = (to: bigint) => tx.query("update core.subscriptions set position = $3 where workspace_id = $1 and id = $2", [s.workspace_id, s.id, to.toString()]);
      // A routine that may not run and opted into history keeps the retained backlog until it first runs. One the owner
      // paused passes its events unread, so it resumes with news. One whose agent is off, or a connection it requires is
      // not connected, keeps what it has not read and runs on it when it can; what the replay window no longer covers is
      // passed and recorded.
      if (s.held && s.history && s.task_id === null) return;
      if (s.held && s.paused) return void (await advance(through));
      const sources = s.sources.length ? [...s.sources, ...s.sources.map((x) => `${RELEASE}${x}`)] : undefined;
      const narrow = { ...(s.kinds.length ? { kinds: s.kinds } : {}), ...(sources ? { sources } : {}) };
      // Whether events the routine would have read lie in (from, to]. A range retention already removed can't be told, and
      // one too long to read in this pass is not read: both count.
      const missed = async (from: bigint, to: bigint): Promise<boolean> => {
        for (let at = from, pages = 0; at < to; pages++) {
          if (pages === MISSED_PAGES) return true;
          const page = await read(tx, s.workspace_id, at, { ...narrow, limit: BATCH, through: to });
          if (page.gap) return true;
          if ((await agentInputs(w, s, page.rows)).owed.length) return true;
          const last = page.rows.at(-1)?.position;
          if (page.rows.length < BATCH || last === undefined) return false;
          at = last;
        }
        return false;
      };
      if (s.held) return void (await holdWithinWindow(tx, s.workspace_id, s.id, after, through, missed));
      // Running again: the gap a hold recorded is closed (its row stays as the record of what was passed).
      await tx.query("update core.dispositions set resolved_at = now() where workspace_id = $1 and subject = $2 and outcome = 'window_expired' and resolved_at is null and detail ? 'held'", [s.workspace_id, `subscription:${s.id}`]);
      const { rows, gap, prunedThrough } = await read(tx, s.workspace_id, after, { ...narrow, limit: BATCH, through });
      // A history routine that has not run yet reads whatever is still retained: retention moving past it is no gap.
      if (gap && s.history && s.task_id === null) return void (await advance(prunedThrough));
      if (gap) return void (await behind(tx, s.workspace_id, s.id, after, prunedThrough));
      const { owed, refused, granted, settled } = await agentInputs(w, s, rows);
      if (owed.length) {
        const task = sub.routine ? await routineTask(w, sub) : (sub.task_id ?? undefined);
        if (!task) return;
        // One page is one decision: every input is owed before the task's spawn is decided.
        for (const d of owed) await enqueue(w, { ...d, task, key: `event:${d.position}`, hold: true });
        await applyPending(w, { agent: s.agent_id, task }, { kind: "due", now: w.now() });
      }
      // A short page read everything the router routed (filters drop the rest), so the checkpoint moves to its ceiling.
      const to = rows.length < BATCH ? through : rows.at(-1)?.position;
      await refuseUngranted(tx, s.workspace_id, s.id, refused, granted, settled);
      if (to !== undefined) await advance(to);
    });
  };

  // What an agent subscription owes for each read event: the eligibility the live pass and a replay share (routes,
  // selector, designated read grants, a recipe's scope) and the input built from the logged sender.
  const agentInputs = async (w: W, s: z.infer<typeof AgentSub>, rows: Logged[]) => {
    const routes = await routesOf(w.tx, w.ws, rows);
    const originals = await originalsOf(w.tx, w.ws, rows);
    const canRead = new Map<string, Access>();
    const refused = new Set<string>();
    const granted = new Set<string>();
    const settled = new Set<string>();
    const out: { position: bigint; agent: AgentId; input: { sender: Actor; authority: Authority; body: unknown }; due?: Date; tools?: string[] }[] = [];
    for (const e of rows) {
      // Attempt, work and wake bookkeeping reaches only a subscription that names it, or two wildcard subscribers wake each other forever.
      // Its standing task's own lifecycle is bookkeeping too (a routine reading task.created would wake on its own filing).
      if (receipt(e) || (e.source === "core" && e.kind === ADDRESSED)) continue;
      if ((s.routine !== null && e.source === "core" && e.taskId !== undefined && e.taskId === s.task_id) || (e.actor.kind === "agent" && e.actor.agent === s.agent_id) || (!s.kinds.length && e.source === "core" && (e.kind.startsWith("attempt.") || e.kind.startsWith("work.") || e.kind.startsWith("wake.")))) continue;
      // Day 0 is history read back on a first connect, context for a module's own judgment (Intake): never news that wakes a routine.
      if (s.routine !== null && z.object({ day0: z.literal(true) }).safeParse(e.body).success) continue;
      const route = routes.get(e.position);
      // A summoned conversation's messages are its task's: routines never see them, only the hand-back.
      if (route === "held" || route === "pending") continue;
      const connection = connectionOf(e);
      // A selector reads a source by its connection; a module's emitted events, or the kernel's public task lifecycle,
      // only by naming that module or `core`.
      if (s.filter && connection === undefined && !(s.filter.connection === e.source && (emitted(e) || (e.source === "core" && PUBLIC_CORE.has(e.kind))))) continue;
      if (s.filter && !matches(s.filter, selected(e, connection ?? e.source))) continue;
      if (connection !== undefined) {
        const a = canRead.get(connection) ?? (await readable(w.tx, w.ws, s.agent_id, connection, s.tools));
        canRead.set(connection, a);
        if (a === "ungranted") (s.filter?.connection === connection ? refused : settled).add(connection);
        if (a !== "read") continue;
        granted.add(connection);
      }
      const copy = e.source.startsWith(RELEASE);
      const sender: Actor = copy ? (originals.get(e.position)?.actor ?? { kind: "system" }) : e.actor;
      const body = { kind: "event", position: e.position.toString(), source: connection ?? e.source, event: e.kind, body: strip(e.body, connection !== undefined && deps.attests(connection)), ...(copy ? { released: true } : {}) };
      out.push({ position: e.position, agent: s.agent_id, input: { sender, authority: await authorityFor(w, sender), body }, ...(s.due_at ? { due: s.due_at } : {}), ...(s.tools ? { tools: s.tools } : {}) });
    }
    return { owed: out, refused, granted, settled };
  };

  // What a module subscription is handed: its selector's events, held ones flagged, and a released summons' hand-back.
  const owns = (module: string) => (connection: string) => ports.ownerOf?.(connection) === module;
  // The actors of the source events an effect's `of` names: each must still be in the log and be one this module's own
  // subscriptions were handed (a subscription past it, whose selector and grants pass it now), read as delivered (a released
  // copy is its original sender's). An event pruned or never this module's is missing: the caller runs it as the system's.
  const verifyOf = async (tx: Tx, ws: WorkspaceId, module: string, positions: string[]): Promise<{ actors: Actor[]; missing: string[] }> => {
    const subs = (await tx.query("select id, position, filter, module from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = $2", [ws, module])).rows.map((r) => z.object({ position: z.coerce.bigint(), filter: Selector, module: z.string() }).parse(r));
    const actors: Actor[] = [];
    const missing: string[] = [];
    for (const p of [...new Set(positions)]) {
      const at = BigInt(p);
      const r = await read(tx, ws, at - 1n, { limit: 1 });
      const row = r.rows[0]?.position === at ? r.rows[0] : undefined;
      let actor: Actor | undefined;
      for (const sub of row ? subs.filter((x) => x.position >= at) : []) {
        const d = row ? (await moduleEvents(tx, ws, sub, [row])).events[0] : undefined;
        if (d) {
          actor = d.actor;
          break;
        }
      }
      if (actor) actors.push(actor);
      else missing.push(p);
    }
    return { actors, missing };
  };
  const applyCtx = (module: string, keyOf: KeyOf): ApplyCtx => ({
    keyOf,
    owns: owns(module),
    ...(ports.tap ? { tap: ports.tap } : {}),
    trusted: ports.trusted?.(module) === true,
    closesLabelled: ports.trusted?.(module) === true ? (ports.closesLabelled?.(module) ?? []) : [],
    verifyOf: (tx, ws, positions) => verifyOf(tx, ws, module, positions),
  });
  const moduleReads = (tx: Tx, ws: WorkspaceId, module: string, connection: string): Promise<boolean> => moduleReadable(tx, ws, module, connection, ports);

  // Also the source connections it was never granted, for the transaction that moves its checkpoint to record.
  const moduleEvents = async (tx: Tx, ws: WorkspaceId, s: { filter: Selector; module: string }, rows: Logged[]): Promise<{ events: Delivered[]; refused: Set<string>; granted: Set<string>; settled: Set<string> }> => {
    const routes = await routesOf(tx, ws, rows);
    const originals = await originalsOf(tx, ws, rows);
    const events: Delivered[] = [];
    const refused = new Set<string>();
    const granted = new Set<string>();
    const settled = new Set<string>();
    const access = new Map<string, Access>();
    for (const e of rows) {
      // A summons released without a task hands its held lines back once, as their original sender's: code readers get
      // that copy like any other event of its connection, flagged `released`. Only the host's release row makes a copy.
      const copy = e.source.startsWith(RELEASE);
      if (copy && routes.get(e.position) !== "released") continue;
      const selectedEvent = moduleSelects(e, s.filter, s.module);
      if (!selectedEvent) continue;
      if (!(await moduleOwnsEvent(tx, ws, s.module, e))) continue;
      const { connection, source, settings } = selectedEvent;
      if (source !== undefined) {
        const a = access.get(source) ?? (await moduleAccess(tx, ws, s.module, source, ports));
        access.set(source, a);
        if (a === "ungranted") (s.filter.connection === source ? refused : settled).add(source);
        if (a !== "read") continue;
        granted.add(source);
      }
      const route = routes.get(e.position);
      events.push({
        position: e.position.toString(),
        source: e.source,
        sourceId: e.sourceId,
        connection,
        kind: e.kind,
        actor: copy ? (originals.get(e.position)?.actor ?? { kind: "system" }) : e.actor,
        body: settings ?? (e.source === "core" ? e.body : strip(e.body, source !== undefined && deps.attests(source))),
        at: ((copy ? originals.get(e.position)?.at : undefined) ?? e.at).toISOString(),
        ...(e.taskId ? { taskId: e.taskId } : {}),
        ...(route === "held" || route === "pending" ? { route } : {}),
        ...(copy ? { released: true as const } : {}),
      });
    }
    return { events, refused, granted, settled };
  };

  // Q2-Q3: the batch runs in the module's worker outside any transaction; its effects and the checkpoint then commit
  // together. A failure shrinks the batch to its first event, and a third failure on one event records it as poison and
  // moves past it, so a subscription never stalls.
  // Each parked subscription's resume time. In memory: a restart asks the module again, and a module that still knows the reset answers at once.
  const parked = new Map<string, number>();
  // After a failed batch, its rows are read one at a time until the cursor is past them: a batch that fails only as a whole (too
  // slow together) is worked through event by event, and one event failing alone is poisoned, instead of a full batch failing again
  // each time a single event succeeds. In memory: a restart meets the failure once more first.
  const shrunk = new Map<string, bigint>();
  // Handlers run side by side, but their effects commit one at a time: two batches writing the same tasks and the log's
  // head in different orders would otherwise deadlock and roll one back.
  let effectsTail: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = effectsTail.then(fn, fn);
    effectsTail = run.catch(() => undefined);
    return run;
  };
  // An event delivery of a module on module API 2.1 or later: database work only, in EVENT_MS.
  const strict = (module: string, kind: DeliveryKind) => kind === "event" && (ports.dbOnly?.(module) ?? true);
  // Each module's slowest handler of the last ten minutes, by handler, and when a delivery of it last broke the contract. In
  // memory: the incident a breach raises holds what was seen, and after a restart the slowest is measured afresh.
  const timings = new Map<string, Map<string, Timing>>();
  const lastBreach = new Map<string, Date>();
  const timed = (module: string, t: Timing) => {
    const by = timings.get(module) ?? new Map<string, Timing>();
    const cur = by.get(t.handler);
    if (!cur || t.ms >= cur.ms || t.at.getTime() - cur.at.getTime() > RECENT_MS) by.set(t.handler, t);
    timings.set(module, by);
  };
  const slowestOf = (module: string): Timing | undefined => {
    const now = deps.now().getTime();
    return [...(timings.get(module)?.values() ?? [])].filter((t) => now - t.at.getTime() <= RECENT_MS).sort((a, b) => b.ms - a.ms)[0];
  };
  // A broken delivery opens the module's incident at once (one while it is open), even when the batch then succeeds event by event.
  const breached = async (s: z.infer<typeof ModuleSub>, kind: DeliveryKind, b: { reason: HandlerBreach["reason"]; ms: number }, events: Delivered[]) => {
    lastBreach.set(s.module, deps.now());
    const budget = `${(strict(s.module, kind) ? EVENT_MS : WORK_MS) / 1000} s budget`;
    const what = b.reason === "timeout" ? `ran past its ${budget}` : "made a host call or returned a call an event handler may not make (event handlers do database work only)";
    const slow = slowestOf(s.module);
    const body = [
      `Module ${s.module}'s handler ${s.handler} ${what}, on ${events.length} event(s) from position ${events[0]?.position ?? "?"} (${b.ms} ms).`,
      "Its batch is retried one event at a time; an event that fails three times is set aside (fleet_status dead_events) and the subscription moves on. Other modules are not held up.",
      slow ? `Its slowest recent handler: ${slow.handler} (${slow.kind}), ${slow.ms} ms for ${slow.events} event(s), ${slow.outcome}.` : "",
      `Fix it in the module: an event handler records what it owes and emits its own \`${s.module}.due\`; network, vendor and model calls, and the calls it makes, run in that work pass. Then replay the set-aside events on the Board.`,
    ].filter(Boolean).join("\n\n");
    await store
      .tx(async (tx) => {
        const w: W = { ...deps, tx, ws: s.workspace_id };
        if ((await openIncidents(w, DELIVERY)).some((i) => i.cause === deliveryCause(s.module))) return;
        await raiseIncident(w, DELIVERY, { cause: deliveryCause(s.module), episode: String(deps.now().getTime()), title: `${s.module}'s event delivery broke its contract`.slice(0, 200), body: body.slice(0, 4_000), facts: { module: s.module, handler: s.handler, reason: b.reason, position: events[0]?.position ?? "" } });
      })
      .catch((err: unknown) => console.error(`consumer: raising ${s.module}'s delivery incident failed`, err));
  };
  // Resolves true when the subscription moved its cursor over a full page, so more may be waiting for it.
  const modulePass = async (s: z.infer<typeof ModuleSub>): Promise<boolean> => {
    const calls = ports.subscribers;
    if (!calls) return false;
    const until = parked.get(s.id);
    if (until !== undefined && until > deps.now().getTime()) return false;
    parked.delete(s.id);
    const single = s.tries > 0 || (shrunk.get(s.id) ?? -1n) > s.position;
    if (!single) shrunk.delete(s.id);
    const batch = await store.tx(async (tx) => {
      const through = await ceiling(tx, s.workspace_id);
      if (through === undefined || through <= s.position) return undefined;
      // The selector's kinds narrow the read in SQL (matches() takes no other kind), so the page holds only rows this
      // subscription may want, and a short page means nothing else is owed up to the router's ceiling.
      const limit = single ? 1 : MODULE_BATCH;
      const { rows, gap, prunedThrough } = await read(tx, s.workspace_id, s.position, { limit, through, ...(s.filter.kind ? { kinds: s.filter.kind } : {}) });
      if (gap) {
        const locked = await tx.query("select 1 from core.subscriptions where workspace_id = $1 and id = $2 and position = $3 and state = 'active' for update skip locked", [s.workspace_id, s.id, s.position.toString()]);
        if (locked.rowCount) await behind(tx, s.workspace_id, s.id, s.position, prunedThrough);
        return undefined;
      }
      const all = await moduleEvents(tx, s.workspace_id, s, rows);
      // One kind a delivery: the page is cut before the first event of the other kind, and the rest is read on the next run.
      const first = all.events[0];
      const kind = first ? kindOf(first, s.module) : "event";
      const cut = all.events.find((e) => kindOf(e, s.module) !== kind);
      if (cut) {
        const kept = rows.filter((r) => r.position < BigInt(cut.position));
        const events = all.events.filter((e) => BigInt(e.position) < BigInt(cut.position));
        return { rows: kept, events, refused: all.refused, granted: all.granted, settled: all.settled, kind, full: true, reached: kept.at(-1)?.position ?? s.position };
      }
      const full = rows.length === limit;
      return { rows, events: all.events, refused: all.refused, granted: all.granted, settled: all.settled, kind, full, reached: full ? (rows.at(-1)?.position ?? through) : through };
    });
    if (!batch) return false;
    const last = batch.rows.at(-1);
    const advance = async (tx: Tx) => {
      await refuseUngranted(tx, s.workspace_id, s.id, batch.refused, batch.granted, batch.settled);
      await tx.query("update core.subscriptions set position = $3, tries = 0 where workspace_id = $1 and id = $2", [s.workspace_id, s.id, batch.reached.toString()]);
    };
    if (!last || !batch.events.length) {
      const moved = await store.tx(async (tx) => {
        if (!(await stillAt(tx, s))) return false;
        await advance(tx);
        return true;
      });
      return moved && batch.full;
    }
    const failed = (error: string) =>
      oneAtATime(() => store.tx(async (tx) => {
        if (!(await stillAt(tx, s))) return;
        if (last.position > (shrunk.get(s.id) ?? -1n)) shrunk.set(s.id, last.position);
        const tries = s.tries + 1;
        const first = batch.rows[0];
        if (tries >= POISON_TRIES && batch.rows.length === 1 && first) {
          await subscriptionDisposition(tx, s.workspace_id, s.id, { outcome: "poison", why: `${s.module}.${s.handler} failed ${tries} times: ${error}`, position: first.position, sourceId: first.sourceId, detail: { module: s.module, handler: s.handler } });
          await tx.query("update core.subscriptions set position = $3, tries = 0 where workspace_id = $1 and id = $2", [s.workspace_id, s.id, first.position.toString()]);
        } else await tx.query("update core.subscriptions set tries = $3 where workspace_id = $1 and id = $2", [s.workspace_id, s.id, tries]);
      }));
    const done = await runHandler(s, batch.events, calls, batch.kind);
    if ("error" in done) {
      // A reset the module knows is waited out: running again before it meets the same refusal, and three of them would poison the
      // event. Only a work pass defers so: an event delivery that cannot finish now records what it owes for its work pass instead.
      if (done.retryAt !== undefined && !strict(s.module, batch.kind)) {
        parked.set(s.id, done.retryAt);
        return false;
      }
      if (done.breach) await breached(s, batch.kind, done.breach, batch.events);
      await failed(done.error);
      return false;
    }
    // A call another process is still sending (a claim not yet abandoned) has no outcome yet: the batch is held as it is, with no
    // try counted, and runs again on a later pass, when the write has settled (delivered, failed, or found by its claim's sweep).
    if (done.effects.some((k) => k.result?.kind === "refused" && k.result.code === "in_flight")) return false;
    try {
      const moved = await oneAtATime(() => store.tx(async (tx) => {
        if (!(await stillAt(tx, s))) return false;
        await applyEffects({ ...deps, tx, ws: s.workspace_id }, s, done.effects, batch.events, applyCtx(s.module, (p, n) => `sub:${s.id}:${p}:${n}`));
        await advance(tx);
        return true;
      }));
      return moved && batch.full;
    } catch (err) {
      // An effect the database refuses as data (class 22) or integrity (class 23) fails the same way every time: it counts
      // as the handler's failure, so the batch shrinks and the event is poisoned; anything else is retried as is.
      const code = z.object({ code: z.string() }).safeParse(err);
      if (!code.success || !/^2[23]/.test(code.data.code)) throw err;
      await failed(err instanceof Error ? err.message.slice(0, 500) : code.data.code);
      return false;
    }
  };

  // The handler's answer, checked whole before anything is applied; its calls are filed under their effect keys before the
  // checkpoint commits, so a re-run batch files each once.
  const runHandler = async (s: Pick<z.infer<typeof ModuleSub>, "id" | "workspace_id" | "module" | "handler">, events: Delivered[], calls: SubscriberCalls, kind: DeliveryKind, keyOf: KeyOf = (p, n) => `sub:${s.id}:${p}:${n}`): Promise<{ effects: Keyed[] } | { error: string; retryAt?: number; breach?: { reason: HandlerBreach["reason"]; ms: number } }> => {
    const started = performance.now();
    let outcome = "ok";
    try {
      return await answer();
    } finally {
      // The delivery's cost per handler, its calls filed included, to find the ones doing slow work on the event path.
      const took = Math.round(performance.now() - started);
      timed(s.module, { handler: s.handler, kind, ms: took, events: events.length, outcome, at: deps.now() });
      if (took >= SLOW_HANDLER_MS) console.warn(`consumer: ${kind === "work" ? "work pass" : "handler"} ${s.module}.${s.handler} took ${took} ms for ${events.length} events (${Math.round(took / events.length)} ms/event)`);
    }
    // A call's own failure to be filed is not the handler's: it is thrown, and the batch runs again with no try counted.
    async function answer(): Promise<{ effects: Keyed[] } | { error: string; retryAt?: number; breach?: { reason: HandlerBreach["reason"]; ms: number } }> {
      const dbOnly = strict(s.module, kind);
      let raw: unknown;
      try {
        raw = await calls.handle(s.module, s.handler, events, { deadlineMs: dbOnly ? EVENT_MS : WORK_MS, dbOnly });
      } catch (err) {
        outcome = err instanceof HandlerBreach ? err.reason : "failed";
        return { error: err instanceof Error ? err.message.slice(0, 500) : String(err), ...(err instanceof HandlerRetry ? { retryAt: err.at } : {}), ...(err instanceof HandlerBreach ? { breach: { reason: err.reason, ms: Math.round(performance.now() - started) } } : {}) };
      }
      const parsed = z.array(Effect).max(500).safeParse(raw);
      if (!parsed.success) return { error: `the handler answered something that is not a list of effects: ${parsed.error.issues[0]?.message ?? "invalid"}` };
      // An event delivery is database work only, and a call is a host call: refused whole, as the host refuses any other.
      const filing = dbOnly ? parsed.data.find((e) => e.kind === "call") : undefined;
      if (filing?.kind === "call") {
        outcome = "db_only";
        return { error: `db_only: an event delivery returned a call (${filing.connection} ${filing.tool}); a call is made from the module's work pass`, breach: { reason: "db_only", ms: Math.round(performance.now() - started) } };
      }
      const inBatch = new Set(events.map((e) => e.position));
      const allowed = ports.callsOf?.(s.module);
      for (const e of parsed.data) {
        if (!inBatch.has(e.position)) return { error: `an effect names position ${e.position}, which is not in its batch` };
        if (e.kind === "call" && !allowed?.tools[e.connection]?.includes(e.tool)) return { error: `${e.connection} ${e.tool} is not in module ${s.module}'s calls` };
      }
      // Each effect's ordinal counts within its own event, so a differently composed batch keys it the same.
      const seen = new Map<string, number>();
      const keyed: Keyed[] = parsed.data.map((e) => {
        const n = seen.get(e.position) ?? 0;
        seen.set(e.position, n + 1);
        return { effect: e, n };
      });
      for (const k of keyed) {
        if (k.effect.kind !== "call") continue;
        const ev = events.find((x) => x.position === k.effect.position);
        if (!ev) continue;
        k.result = await fileCall(s, k.effect, ev, keyOf(k.effect.position, k.n)).catch((err: unknown) => {
          outcome = "call_unfiled";
          throw err;
        });
      }
      return { effects: keyed };
    }
  };

  const fileCall = async (s: Pick<z.infer<typeof ModuleSub>, "id" | "workspace_id" | "module" | "handler">, e: Extract<Effect, { kind: "call" }>, ev: Delivered, key: string): Promise<ToolResult> => {
    const as = ports.callsOf?.(s.module)?.as;
    if (!ports.moduleCall || !as) return refusedResult(refuse("no_identity", `module ${s.module} declares no calls.as agent`));
    // The authority of the event the call names, or with `of`, of the source events it is for (a work pass acts for the owner's word it recorded).
    const authority = await store.tx((tx) => effectAuthority({ ...deps, tx, ws: s.workspace_id }, s, ev, e.of, applyCtx(s.module, () => key)));
    return ports.moduleCall(s.workspace_id, { module: s.module, agent: as, connection: e.connection, tool: e.tool, args: e.args, authority, key });
  };

  const pass = async () => {
    const t0 = performance.now();
    if (o.route) await o.route();
    const t1 = performance.now();
    const agents = await store.pool.query("select s.workspace_id, s.id from core.subscriptions s where (s.task_id is not null or s.routine is not null) and s.owner_kind = 'agent' and s.state = 'active'");
    // One subscription's failure is logged and the rest go on.
    const each = async <T extends { id: string }>(list: T[], fn: (s: T) => Promise<void>) => {
      for (const s of list) await fn(s).catch((err: unknown) => console.error(`consumer: subscription ${s.id} failed`, err));
    };
    await each(agents.rows.map((r) => z.object({ workspace_id: WorkspaceId, id: z.string() }).parse(r)), agentPass);
    const t2 = performance.now();
    if (t2 - t0 >= SLOW_PASS_MS) console.warn(`consumer: pass took ${Math.round(t2 - t0)} ms (route ${Math.round(t1 - t0)}, agents ${Math.round(t2 - t1)})`);
    if (!ports.workspace) return;
    // Each module's lanes run on their own: the pass kicks them and never waits for a handler.
    const listed = await store.pool.query("select distinct module from core.subscriptions where owner_kind = 'module' and state = 'active' and workspace_id = $1", [ports.workspace]);
    for (const r of listed.rows.map((x) => z.object({ module: z.string() }).parse(x))) laneOf(ports.workspace, r.module).kick();
  };
  // One lane a module: its subscriptions in turn, one invocation at a time, as module code expects (a work pass never runs beside
  // the handler that records its work); the lanes of different modules run side by side.
  const lanes = new Map<string, ReturnType<typeof serialLane>>();
  let closed = false;
  const laneOf = (ws: WorkspaceId, module: string) => {
    const known = lanes.get(module);
    if (known) return known;
    const lane = serialLane(`consumer ${module}`, async () => {
      const { rows } = await store.pool.query(
        "select workspace_id, id, module, handler, position, filter, state, tries from core.subscriptions where owner_kind = 'module' and state = 'active' and workspace_id = $1 and module = $2 order by handler",
        [ws, module],
      );
      let more = false;
      for (const s of rows.map((r) => ModuleSub.parse(r))) {
        // A subscription still behind after a full page goes again at once, rather than one page per kick.
        if (await modulePass(s).catch((err: unknown) => (console.error(`consumer: subscription ${s.id} failed`, err), false))) more = true;
      }
      return more;
    });
    lanes.set(module, lane);
    // A lane an in-flight pass makes after the close began starts nothing.
    if (closed) void lane.close();
    return lane;
  };
  const loop = serialPass("consumer", pass, o.backstopMs ?? 1000);
  const listening = store.listen("events", { notify: loop.kick, reconnected: loop.kick });
  return {
    // A drain: one consumer pass, then every lane until it has caught up.
    pass: async () => {
      await loop.run();
      await Promise.all([...lanes.values()].map((l) => l.idle()));
    },
    /** What the delivery health check reads of a module: its slowest recent handler and its last broken delivery. */
    delivery: {
      slowest: (module: string) => slowestOf(module),
      breachAt: (module: string) => lastBreach.get(module),
      // The module's episode ended: its timings and breach start afresh.
      settled: (module: string) => {
        timings.delete(module);
        lastBreach.delete(module);
      },
    },
    // Q6: one poisoned or skipped event delivered again under fresh keys, with the live pass's eligibility: an event this
    // subscription would not be handed is refused. The `replayed` record commits with the delivery. `still` is the caller's
    // authority recheck at delivery ([R:core.policy-one-check]): once where the handler starts, and again in the transaction
    // that commits its effects, with that transaction's `tx`.
    replay: async (ws: WorkspaceId, sub: string, at: bigint, ...rest: [by: Actor, still?: (tx?: Tx) => Promise<void | Refusal>]): Promise<void | Refusal> => {
      const [by, still] = rest;
      const row = await store.pool.query(`select s.*, ${ROUTINE_TOOLS} as tools, ${ROUTINE_DUE} as due_at, ${ROUTINE_HELD} as held from core.subscriptions s where s.workspace_id = $1 and s.id = $2`, [ws, sub]);
      const kind = z.enum(["agent", "module", "router"]).safeParse(row.rows[0]?.owner_kind);
      if (!kind.success || kind.data === "router") return refuse("unknown_subscription", "no such subscription");
      if (at > z.coerce.bigint().parse(row.rows[0]?.position)) return refuse("not_reached", "the subscription has not reached that event yet");
      // Each replay request gets its own key, so two concurrent requests are two deliveries, each recorded once.
      const k = randomUUID();
      // A delivered replay settles the poison it answers, so the Board stops offering the same replay.
      const record = async (tx: Tx) => {
        await tx.query("update core.dispositions set resolved_at = now() where workspace_id = $1 and subject = $2 and position = $3 and outcome = 'poison' and resolved_at is null", [ws, `subscription:${sub}`, at.toString()]);
        await subscriptionDisposition(tx, ws, sub, { outcome: "replayed", why: `replayed by ${by.kind}`, position: at, detail: { resolved: true } });
      };
      // Only what the router has routed, as the live pass reads.
      const one = async (tx: Tx) => {
        const through = await ceiling(tx, ws);
        if (through === undefined || at > through) return undefined;
        const r = await read(tx, ws, at - 1n, { limit: 1 });
        const e = r.rows[0];
        return e && e.position === at ? e : undefined;
      };
      if (kind.data === "agent") {
        return store.tx(async (tx) => {
          const e = await one(tx);
          if (!e) return refuse("pruned", "the event is not in the routed log");
          // Another replay of the same poisoned event may have delivered it while this one waited: the row lock orders the two.
          if (await replaySettled(tx, ws, sub, at)) return refuse("settled", "the set-aside event was already replayed");
          // The live pass's guards, on the row read under its lock: an active subscription whose routine may run, or
          // whose fixed standing task is still its agent's, and its own kind and source filters.
          // Locked first, then read in a fresh statement, so the schedule columns are as current as the row.
          await tx.query("select 1 from core.subscriptions where workspace_id = $1 and id = $2 for update", [ws, sub]);
          const live = await tx.query(`select ${AGENT_COLS} from core.subscriptions s where s.workspace_id = $1 and s.id = $2`, [ws, sub]);
          if (!live.rowCount) return refuse("unknown_subscription", "no such subscription");
          const s = AgentSub.parse(live.rows[0]);
          const conn = connectionOf(e);
          const kindOk = !s.kinds.length || s.kinds.includes(e.kind);
          const sourceOk = !s.sources.length || s.sources.includes(e.source) || (conn !== undefined && e.source.startsWith(RELEASE) && s.sources.includes(conn));
          if (s.state !== "active" || s.held || !kindOk || !sourceOk) return refuse("not_deliverable", "this subscription is not handed that event");
          const w: W = { ...deps, tx, ws };
          const current = s;
          const fixed = current.routine ? undefined : await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 for share", [ws, current.task_id, s.agent_id]);
          if (fixed && !fixed.rowCount) return refuse("not_deliverable", "this subscription is not handed that event");
          const [d] = (await agentInputs(w, s, [e])).owed;
          if (!d) return refuse("not_deliverable", "this subscription is not handed that event");
          const task = current.routine ? await routineTask(w, current) : (current.task_id ?? undefined);
          if (!task) return refuse("not_deliverable", "this subscription is not handed that event");
          await enqueue(w, { ...d, task, key: `sub:${sub}:${at}:r${k}`, input: { ...d.input, body: { ...(typeof d.input.body === "object" ? d.input.body : {}), replayed: true } } });
          await record(tx);
          return undefined;
        });
      }
      const calls = ports.subscribers;
      if (!calls) return refuse("not_wired", "no module subscribers in this build");
      const s = ModuleSub.parse(row.rows[0]);
      const events = await store.tx(async (tx) => {
        const e = await one(tx);
        return e ? (await moduleEvents(tx, ws, s, [e])).events : undefined;
      });
      if (!events) return refuse("pruned", "the event is not in the routed log");
      if (!events.length) return refuse("not_deliverable", "this subscription is not handed that event");
      const keyOf: KeyOf = (p, n) => `sub:${s.id}:${p}:r${k}:${n}`;
      const first = events[0];
      const delivery = first ? kindOf(first, s.module) : "event";
      // In the module's lane, so a replay never runs beside the module's live delivery.
      return laneOf(ws, s.module).exclusive(async () => {
        // The lane may have waited on a busy handler while the caller's authority was revoked: recheck where the handler
        // starts. A replay that ran first has settled the row, so this one delivers nothing.
        const held = await still?.();
        if (held) return held;
        if (await store.tx((tx) => replaySettled(tx, ws, sub, at))) return refuse("settled", "the set-aside event was already replayed");
        const done = await runHandler(s, events, calls, delivery, keyOf);
        if ("error" in done) return refuse("handler_failed", done.error);
        try {
          // Recheck in the transaction that commits the effects: authority revoked while the handler ran is refused there.
          const atClaim = await oneAtATime(() =>
            store.tx(async (tx) => {
              const gone = await still?.(tx);
              if (gone) return gone;
              await applyEffects({ ...deps, tx, ws }, s, done.effects, events, applyCtx(s.module, keyOf));
              await record(tx);
              return undefined;
            }),
          );
          if (atClaim) return atClaim;
        } catch (err) {
          // An effect the database refuses as data (class 22) or integrity (class 23) fails the same way every time: the
          // event stays set aside, as a handler failure does, rather than throwing out of the write that filed this replay.
          // Anything else is retried as is.
          const code = z.object({ code: z.string() }).safeParse(err);
          if (!code.success || !/^2[23]/.test(code.data.code)) throw err;
          return refuse("effects_failed", err instanceof Error ? err.message.slice(0, 500) : code.data.code);
        }
        return undefined;
      });
    },
    async close() {
      // The loop and every lane stop starting passes at once; the listener's close and the running passes then finish side by side.
      closed = true;
      const stopped = [loop.close(), ...[...lanes.values()].map((l) => l.close())];
      await (await listening).close();
      await Promise.all(stopped);
    },
  };
}

type Keyed = { effect: Effect; n: number; result?: ToolResult };
type KeyOf = (position: string, n: number) => string;
const refusedResult = (r: Refusal): ToolResult => ({ kind: "refused", code: r.code, why: r.why });

async function stillAt(tx: Tx, s: { workspace_id: WorkspaceId; id: string; position: bigint }): Promise<boolean> {
  const { rowCount } = await tx.query("select 1 from core.subscriptions where workspace_id = $1 and id = $2 and position = $3 and state = 'active' for update", [s.workspace_id, s.id, s.position.toString()]);
  return rowCount === 1;
}

type ApplyCtx = {
  keyOf: KeyOf;
  owns: (connection: string) => boolean;
  tap?: ConsumerPorts["tap"];
  trusted: boolean;
  closesLabelled: readonly string[];
  verifyOf: (tx: Tx, ws: WorkspaceId, positions: string[]) => Promise<{ actors: Actor[]; missing: string[] }>;
};

// The task rows a batch's effects end or comment on, locked in one stable order before anything in the batch takes the
// event head: the order every transaction takes (a task, then the numbering, then the head). `close_keyed` and the
// marked effects resolve their tasks here, so the set is what they act on; each applying case asserts its task is in it.
class Prelocked {
  readonly #ids: Set<string>;
  // Only `prelock` makes one, right after taking the rows' locks.
  private constructor(ids: Set<string>) {
    this.#ids = ids;
  }
  static taken(ids: Set<string>): Prelocked {
    return new Prelocked(ids);
  }
  has(task: string): boolean {
    return this.#ids.has(task);
  }
  // A task this transaction inserted is its own from the insert on: a later marked effect in the batch may act on it.
  made(task: string): void {
    this.#ids.add(task);
  }
}
async function prelock(w: W, s: { module: string }, effects: Keyed[], ctx: ApplyCtx): Promise<{ locked: Prelocked; keyed: Map<string, TaskId[]> }> {
  const ids = new Set<string>();
  const keyed = new Map<string, TaskId[]>();
  for (const { effect: e } of effects) {
    if (e.kind === "comment" || (e.kind === "enqueue" && e.task)) ids.add(e.task ?? "");
    if (e.kind === "create_task" && e.attach) for (const id of typeof e.attach === "string" ? await filingTasks(w, e.attach, false) : [e.attach.task]) ids.add(id);
    if (e.kind === "close_keyed") {
      const hit = await closableByKey(w, s.module, e.key, ctx.closesLabelled);
      keyed.set(e.key, hit);
      for (const id of hit) ids.add(id);
    }
    if (e.kind === "comment_marked" || e.kind === "close_marked") for (const id of await markedOpen(w, e.markers)) ids.add(id);
  }
  ids.delete("");
  await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = any($2::uuid[]) order by id for no key update", [w.ws, [...ids].sort()]);
  // An adoption takes the numbering lock inside the batch: take it now, before any effect appends (a task, then the numbering, then the head).
  // A guarded close reads whether a child exists, which only the numbering lock orders against a child's creation.
  if (effects.some(({ effect: e }) => (e.kind === "create_task" && e.attach !== undefined) || (e.kind === "close_marked" && e.unarmed_item !== undefined))) await lockNumbering(w.tx, w.ws);
  const locked = Prelocked.taken(new Set(ids));
  return { locked, keyed };
}

const assertLocked = (locked: Prelocked, task: string, what: string) => {
  if (!locked.has(task)) throw new Error(`${what}: task ${task} was not locked before the event head`);
};

const filingTasks = async (w: W, key: string, closed: boolean): Promise<string[]> =>
  (await w.tx.query("select t.id from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id where m.workspace_id = $1 and m.marker = $2 and m.filer is not null and ($3::boolean or t.status in ('open', 'waiting_owner'))", [w.ws, key, closed])).rows.map((r) => String(r.id));

const markedOpen = async (w: W, markers: string[]): Promise<string[]> =>
  (await w.tx.query("select t.id from core.tasks t where t.workspace_id = $1 and t.status in ('open', 'waiting_owner') and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($2::text[]))", [w.ws, markers])).rows.map((r) => String(r.id));

// The open task carrying the filing `key` that this module may end: it filed it (role 'owner'), or its manifest closes one of
// the task's labels. A send whose delivery is unknown is the owner's to resolve first (as a stop refuses): that task stays.
async function closableByKey(w: W, module: string, key: string, labels: readonly string[]): Promise<TaskId[]> {
  const { rows } = await w.tx.query(
    `select t.id from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.marker = $2 and m.filer is not null and t.status in ('open', 'waiting_owner')
       and ((m.filer = $3 and m.role = 'owner') or t.labels && $4::text[])
       and t.waiting_on->>'kind' is distinct from 'delivery'
     order by t.id`,
    [w.ws, key, module, [...labels]],
  );
  return rows.map((r) => TaskId.parse(r.id));
}

// The authority an effect acts with: the event it names, or with `of`, the lowest of the source events it is for (verified from
// the log). One missing (pruned, never delivered to this module) makes it external, and says so in a disposition.
async function effectAuthority(w: W, s: { id: string; module: string; handler: string }, ev: Delivered, of: string[] | undefined, ctx: ApplyCtx): Promise<Authority> {
  if (!of) return authorityFor(w, ev.actor);
  const { actors, missing } = await ctx.verifyOf(w.tx, w.ws, of);
  if (missing.length) {
    await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: the source event${missing.length > 1 ? "s" : ""} ${missing.slice(0, 5).join(", ")} it names (of) ${missing.length > 1 ? "are" : "is"} no longer in the log or not this module's: it runs as external`, position: BigInt(ev.position) });
    return "external";
  }
  const as: Authority[] = [];
  for (const a of actors) as.push(await authorityFor(w, a));
  return lowest(as);
}

// Every effect acts with the authority of the event it names (or, with `of`, of the source events it is for); a module adds
// no authority of its own.
async function applyEffects(w: W, s: { id: string; module: string; handler: string }, effects: Keyed[], events: Delivered[], ctx: ApplyCtx) {
  const { locked, keyed } = await prelock(w, s, effects, ctx);
  // Enqueues and comments hold their spawn: each target decides it once, after the whole batch is owed, so one batch is one attempt.
  const targets = new Map<string, { agent: AgentId; task: TaskId }>();
  // A `say` goes after the rest: a reply locks its task before anything appends to the log (the order a finishing run
  // takes), and the line can then name the task its event's reply landed on.
  const ordered = [...effects.filter((k) => k.effect.kind !== "say"), ...effects.filter((k) => k.effect.kind === "say")];
  await applyEach(w, s, ordered, events, ctx, targets, locked, keyed);
  for (const t of targets.values()) await applyPending(w, t, { kind: "due", now: w.now() });
}

async function applyEach(w: W, s: { id: string; module: string; handler: string }, effects: Keyed[], events: Delivered[], ctx: ApplyCtx, targets: Map<string, { agent: AgentId; task: TaskId }>, locked: Prelocked, keyed: Map<string, TaskId[]>) {
  const { keyOf, owns, tap, trusted } = ctx;
  // The task each event's reply landed on, so a reply to that event's line (the voice echo) threads back to it.
  const landed = new Map<string, TaskId>();
  for (const { effect: e, n, result } of effects) {
    const ev = events.find((x) => x.position === e.position);
    if (!ev) continue;
    const k = keyOf(e.position, n);
    const item = `sub:${s.id}`;
    switch (e.kind) {
      case "enqueue": {
        const agent = await agentByKey(w, e.agent);
        // Without a task: the standing task of the named routine, or of the agent's one subscription. A routine that may
        // not run refuses it, and its slot is the input's due time.
        const standing = agent && !e.task
          ? await w.tx.query(`select s.id, s.agent_id, s.task_id, s.routine, s.schedule_id, ${ROUTINE_HELD} as held, ${ROUTINE_DUE} as due_at from core.subscriptions s
               where s.workspace_id = $1 and s.agent_id = $2 and s.owner_kind = 'agent' and (s.task_id is not null or s.routine is not null) and ($3::text is null or s.routine = $3) for update of s`, [w.ws, agent, e.routine ?? null])
          : undefined;
        const sub = standing?.rowCount === 1 ? z.object({ id: z.string(), agent_id: AgentId, task_id: TaskId.nullable(), routine: z.string().nullable(), schedule_id: z.string().nullable(), held: z.boolean(), due_at: z.date().nullable() }).parse(standing.rows[0]) : undefined;
        if (sub?.held) {
          await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: routine ${sub.routine} may not run now (paused, its agent off, or a connection it needs disconnected)`, position: BigInt(e.position) });
          break;
        }
        const target = e.task ?? (sub ? (sub.routine ? await routineTask(w, sub) : (sub.task_id ?? undefined)) : undefined);
        const task = target ? await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3", [w.ws, target, agent]) : undefined;
        if (!agent || !target || !task?.rowCount) {
          await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: no ${e.task ? `task ${e.task}` : e.routine ? `routine ${e.routine} task` : "one standing task"} assigned to ${e.agent}`, position: BigInt(e.position) });
          break;
        }
        targets.set(`${agent}:${target}`, { agent, task: target });
        await enqueue(w, { agent, task: target, key: k, hold: true, merge: true, ...(sub?.due_at ? { due: sub.due_at } : {}), input: { sender: ev.actor, authority: await effectAuthority(w, s, ev, e.of, ctx), body: { kind: "subscriber", module: s.module, position: e.position, body: e.body } } });
        break;
      }
      case "create_task": {
        const authority = await effectAuthority(w, s, ev, e.of, ctx);
        const file = e.key ? { key: e.key, filer: s.module, ...(e.dedupe_closed ? { closed: true } : {}), ...(e.evidence ? { evidence: e.evidence } : {}) } : undefined;
        if (file && typeof e.attach === "object") {
          // An adoption: an owner filing on one open task that has none of this module's, allowed only for a label the module closes.
          assertLocked(locked, e.attach.task, "create_task attach");
          const r = e.role !== "owner" ? { why: "an adoption is an owner filing: pass role: owner" } : await attachFilingToTask(w, e.attach.task, file, { kind: "system" }, ctx.closesLabelled);
          if (typeof r === "object") await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: ${r.why}`, position: BigInt(e.position) });
          break;
        }
        if (file && typeof e.attach === "string") {
          // A second filing on another producer's open task: evidence, or owner only for a module that closes its label.
          const onto = await filingTasks(w, e.attach, false);
          for (const t of onto) assertLocked(locked, t, "create_task attach");
          const role = e.role === "owner" && ctx.closesLabelled.length && onto.length && (await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and labels && $3::text[]", [w.ws, onto[0], [...ctx.closesLabelled]])).rowCount ? "owner" : "evidence";
          const r = await attachFiling(w, e.attach, { ...file, role }, { kind: "system" });
          if (typeof r === "object") await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: ${r.why}`, position: BigInt(e.position) });
          break;
        }
        const owner = e.owner ? (await w.tx.query("select id from core.users where workspace_id = $1 and role = 'owner' and disabled_at is null order by id limit 1", [w.ws])).rows[0] : undefined;
        const settler = e.prefer === "fleet_ops" ? (await w.tx.query("select id from core.agents where workspace_id = $1 and settler and enabled", [w.ws])).rows[0] : undefined;
        const agent = e.owner ? undefined : settler ? AgentId.parse(settler.id) : await agentByKey(w, e.agent ?? "");
        if (e.owner ? !owner : !agent) {
          await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: ${e.owner ? "this install has no owner" : `no agent ${e.agent}`}`, position: BigInt(e.position) });
          break;
        }
        await createTask(w, {
          route: agent !== undefined,
          title: e.title,
          ...(e.body === undefined ? {} : { body: e.body }),
          assignee: agent ? { agent } : { user: UserId.parse(owner?.id) },
          ...(e.markers ? { markers: e.markers } : {}),
          ...(file ? { file } : {}),
          ...(e.labels ? { labels: e.labels } : {}),
          ...(e.priority ? { priority: e.priority } : {}),
          by: { kind: "system" },
          authority,
          effect: { key: k, item },
          input: { key: k, body: { kind: "subscriber", module: s.module, position: e.position } },
          // A key some task already carries comes back as that task, which this batch did not lock: only an insert is its own.
          inserted: (t) => locked.made(t),
        });
        break;
      }
      case "comment": {
        assertLocked(locked, e.task, "comment");
        const task = await w.tx.query("select status from core.tasks where workspace_id = $1 and id = $2", [w.ws, e.task]);
        if (!task.rowCount) {
          await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: no task ${e.task}`, position: BigInt(e.position) });
          break;
        }
        const status = String(task.rows[0]?.status);
        if (e.open_only && status !== "open" && status !== "waiting_owner") {
          // Read under the lock taken before the head, so the module hears the task's state as the note would have met it.
          await append(w.tx, w.ws, { source: s.module, sourceId: `${k}:comment:refused`, kind: COMMENT_RECEIPT, actor: { kind: "system" }, body: { position: e.position, task: e.task, outcome: "refused", why: `the task is ${status}` } });
          break;
        }
        // The module's own words: never the triggering sender's authority.
        const owner = await w.tx.query("select assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [w.ws, e.task]);
        const assignee = AgentId.nullable().parse(owner.rows[0]?.assignee_agent_id ?? null);
        if (assignee) targets.set(`${assignee}:${e.task}`, { agent: assignee, task: e.task });
        await comment(w, e.task, { body: e.body, by: { kind: "system" }, effect: { key: k, item }, hold: true });
        break;
      }
      case "comment_marked": {
        // Every task row is locked, in one order, before the first comment takes the event head's lock (the order an attempt's transaction takes them).
        const open = await w.tx.query(
          `select t.id, t.assignee_agent_id from core.tasks t
           where t.workspace_id = $1 and t.status in ('open', 'waiting_owner')
             and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($2::text[]))
           order by t.id for no key update`,
          [w.ws, e.markers],
        );
        for (const [i, row] of open.rows.entries()) {
          const task = TaskId.parse(row.id);
          assertLocked(locked, task, "comment_marked");
          const assignee = AgentId.nullable().parse(row.assignee_agent_id ?? null);
          if (assignee) targets.set(`${assignee}:${task}`, { agent: assignee, task });
          await comment(w, task, { body: e.body, by: { kind: "system" }, effect: { key: `${k}:${i}`, item }, hold: true });
        }
        break;
      }
      case "close_marked": {
        // Rows locked in one order, as comment_marked takes them; each close is keyed by its task, so a redelivery closes nothing twice.
        const open = await w.tx.query(
          `select t.id from core.tasks t
           where t.workspace_id = $1 and t.status in ('open', 'waiting_owner')
             and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($2::text[]))
             and ${filedByModule("$3")}
             -- A send whose delivery is unknown is the owner's to resolve first (as a stop refuses): that task stays.
             and t.waiting_on->>'kind' is distinct from 'delivery'
           order by t.id for no key update`,
          [w.ws, e.markers, s.module],
        );
        for (const row of open.rows) {
          const task = TaskId.parse(row.id);
          assertLocked(locked, task, "close_marked");
          if (e.unarmed_item !== undefined) {
            // The head lock first: it waits out any input another transaction is enqueueing to this task, so the recheck reads it.
            await lockHead(w.tx, w.ws);
            if ((await w.tx.query(`select 1 from (${unarmedSql("$1", "$2", true)} union all ${unarmedSql("$1", "$2", true, true)}) u where u.item = $3`, [w.ws, task, e.unarmed_item])).rowCount === 0) continue;
          }
          await notice(w, task, { body: e.body, by: { kind: "system" }, effectKey: `${k}:notice:${task}`, item });
          await close(w, task, "cancelled", { kind: "system" }, { key: `${k}:close:${task}`, item });
        }
        break;
      }
      case "close_keyed": {
        // Resolved and locked before the head (prelock); rechecked here, under that lock, since an earlier effect may have closed it.
        for (const task of keyed.get(e.key) ?? []) {
          assertLocked(locked, task, "close_keyed");
          // Still open, and still this module's to end (its own filing, or a label it closes the owner may have removed since).
          if (!(await closableByKey(w, s.module, e.key, ctx.closesLabelled)).includes(task)) continue;
          await notice(w, task, { body: e.body, by: { kind: "system" }, effectKey: `${k}:notice:${task}`, item });
          await close(w, task, e.as, { kind: "system" }, { key: `${k}:close:${task}`, item });
        }
        break;
      }
      case "reply": {
        // Only an attested owner's own message on a source speaks as the owner, and only through the module that owns
        // that connection (it already supplies those events' text and owner flag), so the effect adds no authority.
        const owner = ev.actor.kind === "connector" && owns(ev.actor.connection) && (await authorityFor(w, ev.actor)) === "owner";
        const chat = owner && e.task === undefined && e.agent !== undefined ? await w.tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled", [w.ws, e.agent]) : undefined;
        const chatAgent = chat?.rows[0] ? AgentId.parse(chat.rows[0].id) : undefined;
        // The module that owns the connection names the conversation its message came by; the event's own body supplies it
        // when the effect does not.
        const conversation = e.conversation ?? (ev.actor.kind === "connector" ? eventConversation(ev.actor.connection, ev.body) : undefined);
        const task = e.task ?? (chatAgent && e.wait === undefined ? await chatTask(w, chatAgent, ev.actor, conversation) : undefined);
        const row = task ? await w.tx.query("select assignee_agent_id, waiting_on from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task]) : undefined;
        const waitingOn = z.object({ kind: z.string(), wait: z.string(), requester: z.object({ kind: z.string() }).optional() }).nullable().catch(null).parse(row?.rows[0]?.waiting_on ?? null);
        const why = !owner
          ? "its event does not carry the owner's authority"
          : (e.task === undefined) === (e.agent === undefined) || (e.agent !== undefined && e.wait !== undefined)
            ? "a reply names one task, or one agent's chat without a wait"
            : !task || !row?.rowCount || (e.agent !== undefined && row.rows[0]?.assignee_agent_id !== chatAgent)
              ? e.agent !== undefined ? `agent ${e.agent} has no chat it is assigned` : `no task ${e.task}`
              : e.task !== undefined && waitingOn?.wait !== e.wait && waitingOn?.kind === "reply" && waitingOn.requester?.kind === "owner"
                ? `task ${task} waits on the owner's answer to another question`
                : e.exact === true && e.wait !== undefined && waitingOn?.wait !== e.wait
                  ? `that question is no longer open on task ${task}`
                  : undefined;
        // One reply per event and ordinal, whoever delivers it: a replay of an event whose reply already landed adds nothing.
        const rk = `sub:${s.id}:${e.position}:${n}:reply`;
        if ((await w.tx.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, rk])).rowCount) break;
        // The module hears how its reply ended (its own emitted event), so it can show it where the owner answered.
        const outcome = (o: { outcome: "applied" } | { outcome: "refused"; why: string }) =>
          append(w.tx, w.ws, { source: s.module, sourceId: `${rk}:${o.outcome}`, kind: RECEIPT, actor: { kind: "system" }, body: { position: e.position, task: task ?? null, ...o } });
        if (why || !task) {
          const reason = why ?? "no task";
          await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: reply refused: ${reason}`, position: BigInt(e.position) });
          await outcome({ outcome: "refused", why: reason });
          // The owner hears it where they wrote, so their words are never dropped without a word: in their thread when it is one.
          if (owner && ev.actor.kind === "connector") await recordNotice(w.tx, w.ws, { source: "core", key: `${rk}:refused`, actor: { kind: "system" }, ...(task ? { task } : {}), notice: { kind: "reply", text: "That didn't reach its task. Reply to the newest message about it, or write on the Board.", dedupe_key: rk, via: ev.actor.connection, ...(conversation?.channel && conversation.thread ? { channel: conversation.channel, thread: conversation.thread } : {}) } });
          break;
        }
        const assignee = AgentId.nullable().parse(row?.rows[0]?.assignee_agent_id ?? null);
        if (assignee) targets.set(`${assignee}:${task}`, { agent: assignee, task });
        if (e.passed !== undefined && ev.actor.kind === "connector") await comment(w, task, { body: e.passed, by: { ...ev.actor, attestedOwner: false }, effect: { key: `${rk}:passed`, item }, hold: true });
        if (e.files) await attachStaged(w, task, s.module, e.files, { key: `${rk}:files`, item, by: ev.actor, conversation });
        await comment(w, task, { body: e.body, by: ev.actor, effect: { key: rk, item }, hold: true });
        landed.set(e.position, task);
        await outcome({ outcome: "applied" });
        break;
      }
      case "say": {
        const owner = ev.actor.kind === "connector" && owns(ev.actor.connection) && (await authorityFor(w, ev.actor)) === "owner";
        const yk = `sub:${s.id}:${e.position}:${n}:say`;
        if (!owner || ev.actor.kind !== "connector") {
          await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: say refused: its event does not carry the owner's authority`, position: BigInt(e.position) });
          break;
        }
        const on = landed.get(e.position);
        const sayTo = ev.actor.kind === "connector" ? eventConversation(ev.actor.connection, ev.body) : undefined;
        await recordNotice(w.tx, w.ws, { source: "core", key: yk, actor: { kind: "system" }, ...(on ? { task: on } : {}), notice: { kind: "reply", text: e.text, dedupe_key: yk, via: ev.actor.connection, ...(sayTo?.channel && sayTo.thread ? { channel: sayTo.channel, thread: sayTo.thread } : {}) } });
        break;
      }
      case "notify": {
        if (!trusted) {
          await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: notify refused: only an official or local module tells the owner`, position: BigInt(e.position) });
          break;
        }
        const nk = `sub:${s.id}:${e.position}:${n}:notify`;
        await recordNotice(w.tx, w.ws, { source: s.module, key: nk, actor: { kind: "system" }, notice: { ...e.notice, dedupe_key: e.notice.dedupe_key ?? nk } });
        break;
      }
      case "decide": {
        const owner = ev.actor.kind === "connector" && owns(ev.actor.connection) && (await authorityFor(w, ev.actor)) === "owner";
        const dk = `sub:${s.id}:${e.position}:${n}:decide`;
        if (!owner || ev.actor.kind !== "connector" || !tap) {
          await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: decide refused: ${!owner ? "its event does not carry the owner's authority" : "no decision path is wired"}`, position: BigInt(e.position) });
          break;
        }
        // One decision per event and ordinal: a replayed tap decides nothing twice.
        if (!(await claimEffect(w, dk, item, "decide")).fresh) break;
        const said = await tap(w.tx, w.ws, ev.actor.connection, { answer: e.answer, decision: e.decision, digest: e.digest, shown: e.shown, all: e.all, before: e.before, quoted: e.quoted });
        await recordEffect(w, dk, "done");
        await recordNotice(w.tx, w.ws, { source: "core", key: `${dk}:said`, actor: { kind: "system" }, notice: { kind: "reply", text: said.slice(0, 3_900), dedupe_key: dk, via: ev.actor.connection } });
        break;
      }
      case "stop": {
        const owner = ev.actor.kind === "connector" && owns(ev.actor.connection) && (await authorityFor(w, ev.actor)) === "owner";
        // One stop per event and ordinal: a replay of an event whose stop already ran stops nothing newer.
        const sk = `sub:${s.id}:${e.position}:${n}:stop`;
        if (!(await claimEffect(w, sk, item, "stop")).fresh) break;
        const chat = owner ? await w.tx.query("select id, chat_task from core.agents where workspace_id = $1 and key = $2 and enabled", [w.ws, e.agent]) : undefined;
        const agent = AgentId.nullable().catch(null).parse(chat?.rows[0]?.id ?? null);
        // In a thread, the run to stop is that thread's chat's, not the DM's: a thread with no chat of its own has no run to stop.
        const where = ev.actor.kind === "connector" ? eventConversation(ev.actor.connection, ev.body) : undefined;
        const inThread = where?.thread !== undefined;
        // A `/stop` written in a thread without a mention carries no entry, so its key lacks the `|slack:bot` a bot mention's
        // chat was opened with. Match the thread's chat by its conversation's base (the key without the entry), so the stop
        // reaches the chat the mention made; the base is an exact key or one with an entry after it, never another thread's.
        const base = where === undefined || where.thread === undefined ? undefined : where.key.split("|").slice(0, 4).join("|");
        const saidChat = agent && where
          ? (await w.tx.query(
              `select id, conversation from core.tasks where workspace_id = $1 and chat_agent = $2
                 and (conversation = $3 or ($4::text is not null and starts_with(conversation, $4 || '|')))
               order by conversation = $3 desc limit 1 for no key update`,
              [w.ws, agent, where.key, base ?? null],
            )).rows[0]
          : undefined;
        // The agent's own DM chat is the fallback only for a message on the main timeline, never for a thread: a thread with no chat
        // of its own has nothing running to stop, so it must not fall back to the DM's and stop that unrelated run.
        const target = inThread ? saidChat?.id : (saidChat?.id ?? chat?.rows[0]?.chat_task);
        const task = TaskId.nullable().catch(null).parse(target ?? null);
        const emptyThread = inThread && !target;
        // The answer goes back through the chat's own conversation, so a thread chat opened by a bot mention is answered as that
        // entry; a thread with no chat of its own answers with the words' own conversation.
        const saidEntry = typeof saidChat?.conversation === "string" ? saidChat.conversation.split("|")[4] : undefined;
        // Still that agent's chat (a chat task reassigned on the Board is not), read under the task's lock.
        const mine = agent && task ? (await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 for no key update", [w.ws, task, agent])).rowCount === 1 : false;
        // An earlier message in this batch whose run start was deferred starts first, so the stop sees it, as it would
        // have in separate batches.
        const deferred = agent && task ? targets.get(`${agent}:${task}`) : undefined;
        if (mine && deferred) {
          await applyPending(w, deferred, { kind: "due", now: w.now() });
          targets.delete(`${agent}:${task}`);
        }
        const done = mine && task ? await stop(w, task, ev.actor) : undefined;
        const why = !owner ? "its event does not carry the owner's authority" : emptyThread ? undefined : !mine ? `agent ${e.agent} has no chat it is assigned` : typeof done === "object" ? done.why : undefined;
        const outcome = why ? "refused" : done ? "stopped" : "idle";
        if (why) await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: stop refused: ${why}`, position: BigInt(e.position) });
        await recordEffect(w, sk, outcome);
        // The owner hears how it went where they asked, as a reply on that channel, in the thread they asked in.
        if (owner && ev.actor.kind === "connector") {
          const said = outcome === "stopped" ? "Stopped." : outcome === "idle" ? "Nothing was running to stop." : `Couldn't stop it: ${why ?? "refused"}.`;
          await recordNotice(w.tx, w.ws, { source: "core", key: `${sk}:said`, actor: { kind: "system" }, ...(task ? { task } : {}), notice: { kind: "reply", text: said, dedupe_key: sk, via: ev.actor.connection, ...(where?.channel && where.thread ? { channel: where.channel, thread: where.thread, ...(saidEntry ? { entry: saidEntry } : {}) } : {}) } });
        }
        await append(w.tx, w.ws, { source: s.module, sourceId: `${sk}:${outcome}`, kind: STOP_RECEIPT, actor: { kind: "system" }, body: { position: e.position, task, outcome, ...(why ? { why } : {}) } });
        break;
      }
      case "emit":
        await append(w.tx, w.ws, { source: s.module, sourceId: k, kind: e.event, actor: { kind: "system" }, body: e.body ?? null });
        break;
      case "call":
        if (result && result.kind !== "ok") await subscriptionDisposition(w.tx, w.ws, s.id, { outcome: "refused", why: `${s.module}.${s.handler}: ${e.connection} ${e.tool} ${result.kind === "refused" ? `refused (${result.code}): ${result.why}` : result.kind === "failed" ? `failed: ${result.error}` : "delivery unknown"}`, position: BigInt(e.position) });
        // The module hears how a call it named (`ref`) ended: its own emitted event, once per effect.
        if (result && e.ref !== undefined) {
          const outcome = result.kind === "ok" ? "delivered" : result.kind;
          const why = result.kind === "refused" ? result.why : result.kind === "failed" ? result.error : undefined;
          await append(w.tx, w.ws, { source: s.module, sourceId: `${k}:call.outcome`, kind: CALL_RECEIPT, actor: { kind: "system" }, body: { position: e.position, ref: e.ref, connection: e.connection, tool: e.tool, outcome, ...(why ? { why: why.slice(0, 500) } : {}) } });
        }
        break;
      default: {
        const never: never = e;
        return never;
      }
    }
  }
}

/**
 * Files one input on an event routine of the importing module's own, for a cutover import, which has no event to take
 * authority from: the input is always external (the lowest), never what the worker names. Filed once per key whatever
 * standing task the routine has had. Returns why it was refused (no such agent or routine of the module, or the routine may
 * not run now), else undefined.
 */
export async function enqueueRoutineWork(w: W, b: { agent: string; routine: string; key: string; module: string; body: unknown }): Promise<string | undefined> {
  const agent = await agentByKey(w, b.agent);
  const standing = agent
    ? await w.tx.query(`select s.id, s.agent_id, s.task_id, s.schedule_id, ${ROUTINE_HELD} as held, ${ROUTINE_DUE} as due_at from core.subscriptions s
         join core.schedules sc on sc.workspace_id = s.workspace_id and sc.id = s.schedule_id and sc.module = $4
         where s.workspace_id = $1 and s.agent_id = $2 and s.owner_kind = 'agent' and s.routine = $3 for update of s`, [w.ws, agent, b.routine, b.module])
    : undefined;
  const sub = standing?.rows[0] ? z.object({ id: z.string(), agent_id: AgentId, task_id: TaskId.nullable(), schedule_id: z.string().nullable(), held: z.boolean(), due_at: z.date().nullable() }).parse(standing.rows[0]) : undefined;
  if (!agent || !sub) return `no event routine ${b.routine} of module ${b.module} for agent ${b.agent}`;
  if ((await w.tx.query("select 1 from core.inputs where workspace_id = $1 and agent_id = $2 and key = $3 limit 1", [w.ws, agent, b.key])).rowCount) return undefined;
  if (sub.held) return `routine ${b.routine} may not run now (paused, its agent off, or a connection it needs disconnected)`;
  const task = await routineTask(w, sub);
  if (!task) return `routine ${b.routine} has no standing task`;
  await enqueue(w, { agent, task, key: b.key, hold: true, ...(sub.due_at ? { due: sub.due_at } : {}), input: { sender: { kind: "system" }, authority: "external", body: { kind: "subscriber", module: b.module, body: b.body } } });
  await applyPending(w, { agent, task }, { kind: "due", now: w.now() });
  return undefined;
}

async function agentByKey(w: W, key: string): Promise<AgentId | undefined> {
  const { rows } = await w.tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled", [w.ws, key]);
  return rows[0] ? AgentId.parse(rows[0].id) : undefined;
}

const SubRow = z.object({ id: z.string(), owner_kind: z.enum(["agent", "module", "router"]), agent_id: AgentId.nullable(), task_id: TaskId.nullable(), routine: z.string().nullable(), schedule_id: z.string().nullable(), position: z.coerce.bigint(), held: z.boolean(), due_at: z.date().nullable() });

// Q5: an owner's resync moves a behind subscription to the retention watermark; an agent's gets one input naming the
// range it missed, so it can read the warehouse for it.
export async function resync(w: W, sub: string, by: Actor): Promise<void | Refusal> {
  const { rows } = await w.tx.query(`select s.id, s.owner_kind, s.agent_id, s.task_id, s.routine, s.schedule_id, s.position, ${ROUTINE_HELD} as held, ${ROUTINE_DUE} as due_at from core.subscriptions s where s.workspace_id = $1 and s.id = $2 and s.state = 'behind' for update of s`, [w.ws, sub]);
  if (!rows[0]) return refuse("not_behind", "the subscription is not behind");
  const s = SubRow.parse(rows[0]);
  const through = await toFloor(w.tx, w.ws, sub, s.position, "the owner resynced the subscription past the removed events");
  // A routine that may not run gets no notice (it starts with news when it resumes); one that batches gets it at its slot.
  const task = s.owner_kind === "agent" && s.agent_id && !s.held ? (s.routine ? await routineTask(w, { ...s, agent_id: s.agent_id }) : (s.task_id ?? undefined)) : undefined;
  if (s.agent_id && task) {
    const body = { kind: "subscription.missed", from: s.position.toString(), to: through.toString() };
    await enqueue(w, { agent: s.agent_id, task, ...(s.due_at ? { due: s.due_at } : {}), key: `missed:${sub}:${through}`, input: { sender: by, authority: await authorityFor(w, by), body } });
  }
  await emit(w, "subscription.resynced", { actor: by, body: { subscription: sub, from: s.position.toString(), to: through.toString() } });
}

// A module's `subscribes:` entries become its subscription rows at enable, starting at the head so a new subscriber
// starts with news (an entry with `history` starts at the oldest retained event, for state a module learns only from events,
// such as the live deploy); handlers it no longer declares are removed.
export async function syncModuleSubscriptions(tx: Tx, ws: WorkspaceId, module: string, entries: { handler: string; filter: Selector; history?: boolean; onBehind?: "resync" }[]): Promise<void> {
  const names = entries.map((e) => e.handler);
  await tx.query("delete from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = $2 and not (handler = any($3))", [ws, module, names]);
  for (const e of entries) {
    // A subscription made again after a refusal is the refused one: its id, and where it stood.
    const resume = await resumeFrom(tx, ws, `module:${module}:${e.handler}`, module, e.history === true);
    await tx.query(
      `insert into core.subscriptions (workspace_id, id, owner_kind, module, handler, filter, position, on_behind)
       values ($1, coalesce($6::uuid, gen_random_uuid()), 'module', $2, $3, $4, coalesce($5::bigint, (select ${e.history ? "pruned_through" : "position"} from events.heads where workspace_id = $1), 0), $7)
       on conflict (workspace_id, module, handler) where owner_kind = 'module' do update set filter = excluded.filter, on_behind = excluded.on_behind`,
      [ws, module, e.handler, JSON.stringify(Selector.parse(e.filter)), resume?.position.toString() ?? null, resume?.id ?? null, e.onBehind ?? "stop"],
    );
    // A refusal its (new) selector no longer names is stale: resolve it here, so a module load clears it.
    await tx.query(
      `update core.dispositions d set resolved_at = now()
       from core.subscriptions s
       where s.workspace_id = $1 and s.owner_kind = 'module' and s.module = $2 and s.handler = $3
         and d.workspace_id = s.workspace_id and d.subject = 'subscription:' || s.id::text
         and d.outcome = 'refused' and d.resolved_at is null and d.detail->>'connection' <> $4`,
      [ws, module, e.handler, Selector.parse(e.filter).connection],
    );
    // One already stopped behind a gap that now declares `on_behind: resync` moves past it here (polling reads only active rows).
    const stuck = await tx.query("select id, position from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and module = $2 and handler = $3 and state = 'behind' and on_behind = 'resync' for update", [ws, module, e.handler]);
    for (const r of stuck.rows) await toFloor(tx, ws, z.string().parse(r.id), z.coerce.bigint().parse(r.position), "the subscription resynced itself past the removed events (on_behind: resync)");
  }
}

// An event routine (any tier) is its agent's subscription, bound to its schedule row: the row decides whether it runs
// and when, and removing the row removes it. A new one starts at the head (with `history`, at the oldest retained
// event); a changed agent names the former standing task `handoff_from` until it is handed over (`routineTask`). A recipe's scope
// is read from the schedule row.
export async function syncRoutineSubscription(
  tx: Tx,
  ws: WorkspaceId,
  r: { routine: string; agent: AgentId; filter: Selector; schedule: string; history?: boolean },
): Promise<void> {
  const resume = await resumeFrom(tx, ws, `routine:${r.routine}`, r.routine.split(".")[0] ?? "", r.history === true);
  const start = `coalesce($7::bigint, (select ${r.history ? "pruned_through" : "position"} from events.heads where workspace_id = $1), 0)`;
  await tx.query(
    `insert into core.subscriptions (workspace_id, id, owner_kind, agent_id, routine, filter, schedule_id, history, position)
     values ($1, coalesce($8::uuid, gen_random_uuid()), 'agent', $2, $3, $4, $5, $6, ${start})
     on conflict (workspace_id, routine) where routine is not null do update set agent_id = excluded.agent_id,
       task_id = case when core.subscriptions.agent_id = excluded.agent_id then core.subscriptions.task_id end,
       handoff_from = case when core.subscriptions.agent_id = excluded.agent_id then core.subscriptions.handoff_from else coalesce(core.subscriptions.task_id, core.subscriptions.handoff_from) end,
       filter = excluded.filter, schedule_id = excluded.schedule_id, history = excluded.history`,
    [ws, r.agent, r.routine, JSON.stringify(Selector.parse(r.filter)), r.schedule, r.history === true, resume?.position.toString() ?? null, resume?.id ?? null],
  );
  // A refusal its (new) selector no longer names is stale: resolve it here, so a routine sync clears it too.
  await tx.query(
    `update core.dispositions d set resolved_at = now()
     from core.subscriptions s
     where s.workspace_id = $1 and s.owner_kind = 'agent' and s.routine = $2
       and d.workspace_id = s.workspace_id and d.subject = 'subscription:' || s.id::text
       and d.outcome = 'refused' and d.resolved_at is null and d.detail->>'connection' <> $3`,
    [ws, r.routine, Selector.parse(r.filter).connection],
  );
  // A routine registered again carries on the standing task its predecessor left: its schedule row (and the subscription
  // with it) may have been retracted while the task stayed open, and the next event would otherwise file a second.
  const cur = z
    .object({ id: z.string(), agent_id: AgentId, task_id: TaskId.nullable(), handoff_from: TaskId.nullable(), schedule_id: z.string().nullable() })
    .parse((await tx.query("select id, agent_id, task_id, handoff_from, schedule_id from core.subscriptions where workspace_id = $1 and routine = $2", [ws, r.routine])).rows[0]);
  if (cur.task_id === null && cur.handoff_from === null) {
    const tpl = await tx.query("select task_template from core.schedules where workspace_id = $1 and id = $2", [ws, r.schedule]);
    if (tpl.rowCount) {
      const t = Template.parse(tpl.rows[0]?.task_template);
      const filed = standingFiled(t);
      await adoptStandingTask(tx, ws, cur, filed.title, filed.body);
    }
  }
}

// A resumed routine starts with news: its checkpoint moves to the head in the resume's own transaction, so no event
// logged while it was paused is delivered (one that opted into history and never ran keeps its backlog).
export async function resumeRoutineSubscriptions(tx: Tx, ws: WorkspaceId, schedule: string): Promise<void> {
  await tx.query(
    `update core.subscriptions set position = greatest(position, coalesce((select position from events.heads where workspace_id = $1), 0))
     where workspace_id = $1 and schedule_id = $2 and not (history and task_id is null)`,
    [ws, schedule],
  );
}

// A module's event routines no longer declared keep no subscription (`keep`: the routine keys still declared).
export async function retractRoutineSubscriptions(tx: Tx, ws: WorkspaceId, module: string, keep: string[]): Promise<void> {
  await tx.query("delete from core.subscriptions where workspace_id = $1 and owner_kind = 'agent' and starts_with(routine, $2 || '.') and not (routine = any($3))", [ws, module, keep]);
}

// A routine's standing task no longer has a routine to run it: its event subscription is gone (the routine was retracted,
// renamed away, or its module turned off) and no subscription has adopted the task. The scan only finds candidates. Each
// task is locked and its shape read again before it closes, so a task a re-registration adopts meanwhile is left alone.
// A task that still owes work (an unprocessed input or a live run) or waits on the owner is never closed: closing retires
// that work, and nothing would deliver it again.
const RetiredStanding = `t.status = 'open' and t.schedule_id is null and t.chat_agent is null
  and t.assignee_agent_id is not null and t.created_by->>'kind' = 'schedule' and t.created_by->>'standing' = 'true'
  and not exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id
    and (s.task_id = t.id or s.handoff_from = t.id))
  and not exists (select 1 from core.pending p where p.workspace_id = t.workspace_id and p.task_id = t.id
    and (p.live_run is not null or p.revision > p.acked))`;

export async function closeRetiredRoutineTasks(store: Store, deps: WorkDeps): Promise<number> {
  const found = await store.pool.query(`select t.workspace_id, t.id from core.tasks t where ${RetiredStanding} order by t.created_at limit 100`);
  let closed = 0;
  for (const r of found.rows.map((x) => z.object({ workspace_id: WorkspaceId, id: TaskId }).parse(x))) {
    await store.tx(async (tx) => {
      const w: W = { ...deps, tx, ws: r.workspace_id };
      await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [r.workspace_id, r.id]);
      if (!(await tx.query(`select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and ${RetiredStanding}`, [r.workspace_id, r.id])).rowCount) return;
      await close(w, r.id, "cancelled", { kind: "system" });
      closed++;
    });
  }
  return closed;
}

// The files a module's source staged under these keys, attached to the task once per effect and then let go. A key no
// longer staged (pruned after a day) attaches nothing, and the owner is told. A check input (`checks.input`) is never one.
async function attachStaged(w: W, task: TaskId, module: string, keys: string[], o: { key: string; item: string; by: Actor; conversation?: Conversation | undefined }): Promise<void> {
  const { rows } = await w.tx.query("select key, name, mime, bytes from core.staged_files where workspace_id = $1 and module = $2 and key = any($3) and not starts_with(key, $4) order by array_position($3, key)", [w.ws, module, keys, CHECK_INPUT_PREFIX]);
  const files = z.array(z.object({ key: z.string(), name: z.string(), mime: z.string(), bytes: z.instanceof(Buffer) })).parse(rows);
  const fresh = (await w.tx.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, o.key])).rowCount === 0;
  // A file no longer held (its message waited over a day): the owner hears so where they sent it, once.
  if (fresh && files.length < keys.length && o.by.kind === "connector") {
    await recordNotice(w.tx, w.ws, { source: "core", key: `${o.key}:missing`, actor: { kind: "system" }, task, notice: { kind: "reply", text: "A file you sent expired before it reached its task. Please send it again.", dedupe_key: `${o.key}:missing`, via: o.by.connection, ...(o.conversation?.channel && o.conversation.thread ? { channel: o.conversation.channel, thread: o.conversation.thread } : {}) } });
  }
  await attachOnce(w, task, files, o);
  await w.tx.query("delete from core.staged_files where workspace_id = $1 and module = $2 and key = any($3) and not starts_with(key, $4)", [w.ws, module, keys, CHECK_INPUT_PREFIX]);
}

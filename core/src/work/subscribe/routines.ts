// Subscription rows: event routines and their standing tasks, a module's and a routine's sync, park and resume, and the
// checkpoint's replay window.
import { z } from "zod";
import { lockHead } from "../../events/index.ts";
import { Actor, AgentId, Authority, refuse, TaskId, WorkspaceId, type Refusal, OPEN_TASK } from "../../kinds/index.ts";
import { lockNumbering, tryLockRoutine, type Store, type Tx } from "../../store/index.ts";
import { routineModel } from "../routine-model.ts";
import { renderRoutineBody, routineFiledFingerprint, routineTemplateFingerprint } from "../routine-body.ts";
import { Selector } from "@aidenhq/core-sdk";
import { applyPending, lockQuestions, authorityFor, close, createTask, emit, enqueue, type W, type WorkDeps } from "../tasks.ts";
import { taskTitle } from "../../text/index.ts";

// An agent subscription's routine side (`ROUTINE_COLS`): its standing task, the schedule row that decides whether it may
// run (`held`) and the slot its events batch to (`due_at`).
export const RoutineRow = z.object({
  id: z.string(),
  agent_id: AgentId,
  // An event routine's standing task, filed at its first event (null until then, and after it closes).
  task_id: TaskId.nullable(),
  routine: z.string().nullable(),
  schedule_id: z.string().nullable(),
  held: z.boolean(),
  due_at: z.date().nullable(),
});
export const AgentSub = RoutineRow.extend({
  workspace_id: WorkspaceId,
  id: z.uuid(),
  history: z.boolean(),
  kinds: z.array(z.string()),
  sources: z.array(z.string()),
  position: z.coerce.bigint(),
  filter: Selector.nullable(),
  state: z.enum(["active", "behind"]),
  tools: z.array(z.string()).nullable(),
  // Held because the owner paused it (else its agent is off or a connection it requires is not connected).
  paused: z.boolean(),
  keeps: z.boolean(),
});

// How far back a subscription that could not run is replayed once it can: older events are let go, as retention does at two weeks.
const REPLAY_DAYS = 7;
// An event routine runs only while its schedule row allows: not paused, its agent enabled, every connection it requires
// connected (`schedules.needs` holds only required ones). Its events batch to the earliest cron slot of its lines (none: as they arrive). `s` is the subscription.
const ROUTINE_HELD = `exists (select 1 from core.schedules sc join core.agents a on a.workspace_id = sc.workspace_id and a.id = sc.agent_id
  where sc.workspace_id = s.workspace_id and sc.id = s.schedule_id and (sc.paused or not a.enabled
    or exists (select 1 from unnest(sc.needs) n where not exists (select 1 from core.connections c where c.workspace_id = sc.workspace_id and c.name = n and c.status = 'connected'))))`;
const HANDS_OVER = `s.owner_kind = 'agent' and s.routine is not null and s.handoff_from is not null and not ${ROUTINE_HELD}`;
const ROUTINE_DUE = `(select min(x.next_at) from core.schedules sc join core.schedules x on x.workspace_id = sc.workspace_id and (x.key = sc.key or starts_with(x.key, sc.key || '#'))
  where sc.workspace_id = s.workspace_id and sc.id = s.schedule_id and x.cron is not null and not x.paused)`;
/** An input an event routine batches to one of its slots: marked so the run it starts is one a schedule started (`loop/scheduled`). */
export const routineInput = (due: Date | null, body: Record<string, unknown>): Record<string, unknown> => (due ? { ...body, scheduled: true } : body);
const ROUTINE_PAUSED = `exists (select 1 from core.schedules sc where sc.workspace_id = s.workspace_id and sc.id = s.schedule_id and sc.paused)`;
// A recipe routine's scope is its schedule's resolved tools, read live, so a refresh that narrows them narrows delivery.
const ROUTINE_TOOLS = `(select case when sc.task_template ? 'tools' then array(select jsonb_array_elements_text(sc.task_template->'tools')) end
  from core.schedules sc where sc.workspace_id = s.workspace_id and sc.id = s.schedule_id)`;
export const ROUTINE_COLS = `s.id, s.agent_id, s.task_id, s.routine, s.schedule_id, ${ROUTINE_HELD} as held, ${ROUTINE_DUE} as due_at`;
/**
 * An agent subscription (`s`) that leaves its checkpoint where it is, so a pass has nothing to do for it: a routine that may not
 * run and keeps the backlog until it first runs, one held whose next event the replay window still covers, and a task's own
 * subscription whose task another agent holds now. `worked`: the condition that a model has worked.
 */
export const KEEPS_CHECKPOINT = (worked: string) => `(case
  when s.routine is null then not exists (select 1 from core.tasks k where k.workspace_id = s.workspace_id and k.id = s.task_id and k.assignee_agent_id = s.agent_id)
  when s.history and s.task_id is null then ${ROUTINE_HELD} or not ${worked}
  else ${ROUTINE_HELD} and not ${ROUTINE_PAUSED} and ${worked}
    and not exists (select 1 from events.heads h where h.workspace_id = s.workspace_id and h.pruned_through > s.position)
    and (not exists (select 1 from events.log e where e.workspace_id = s.workspace_id and e.position = s.position + 1 and e.at < now() - make_interval(days => ${REPLAY_DAYS}))
      or exists (select 1 from events.log e where e.workspace_id = s.workspace_id and e.position <= s.position and e.at >= now() - make_interval(days => ${REPLAY_DAYS}))) end)`;
export const AGENT_COLS = (worked: string) =>
  `${ROUTINE_COLS}, s.workspace_id, s.history, s.kinds, s.sources, s.position, s.filter, s.state, ${ROUTINE_TOOLS} as tools, ${ROUTINE_PAUSED} as paused, ${KEEPS_CHECKPOINT(worked)} as keeps`;

/** The routine lock a subscription's bound schedule row names, without waiting: false when a slot, delivery or batch holds it. */
export async function tryLockRoutineFor(tx: Tx, ws: WorkspaceId, scheduleId: string | null): Promise<boolean> {
  if (!scheduleId) return true;
  const { rows } = await tx.query("select module, key from core.schedules where workspace_id = $1 and id = $2", [ws, scheduleId]);
  const row = rows[0];
  return row ? tryLockRoutine(tx, ws, z.string().nullable().parse(row.module) ?? "", z.string().nullable().parse(row.key) ?? "") : true;
}

/** The routine lock a routine's text names (`<module>.<key>`): for a subscription whose schedule row is gone. */
export function tryLockRoutineText(tx: Tx, ws: WorkspaceId, routine: string): Promise<boolean> {
  const dot = routine.indexOf(".");
  return dot <= 0 ? Promise.resolve(true) : tryLockRoutine(tx, ws, routine.slice(0, dot), routine);
}

/**
 * The standing subscription an enqueue targets (`undefined`: not exactly one), read without its row's lock: the row, the
 * task it stands on, the routine it runs and the schedule that decides its slot. A caller locks a routine's task before
 * its subscription row, as a module refresh does, and a plain subscription's row before its task, as event delivery does;
 * either way it checks the target again once it holds the row.
 */
export async function standingTarget(w: W, agent: AgentId, routine: string | null): Promise<{ id: string; task: TaskId | null; schedule: string | null; routine: string | null } | undefined> {
  const { rows } = await w.tx.query(
    `select s.id, s.task_id, s.schedule_id, s.routine from core.subscriptions s
     where s.workspace_id = $1 and s.agent_id = $2 and s.owner_kind = 'agent' and (s.task_id is not null or s.routine is not null)
       and ($3::text is null or s.routine = $3)`,
    [w.ws, agent, routine],
  );
  const row = rows[0];
  if (rows.length !== 1 || !row) return undefined;
  return { id: z.string().parse(row.id), task: TaskId.nullable().parse(row.task_id), schedule: z.string().nullable().parse(row.schedule_id), routine: z.string().nullable().parse(row.routine) };
}

const Template = z.object({ title: z.string(), body: z.string().default(""), tools: z.array(z.string()).optional(), settings: z.record(z.string(), z.unknown()).optional() });

// The title and body a routine's standing task carries: `createTask` splits a title with a line break in it, or cuts a
// long one and leads the body with the whole text (`taskTitle`), so a re-registration looks for the task as it was filed.
const standingFiled = (t: z.infer<typeof Template>, body: string): { title: string; body: string } => {
  const filed = taskTitle(t.title, body);
  return { title: filed.title, body: filed.body ?? "" };
};

// A schedule's standing-task template and its body rendered at the filing time.
async function renderStandingTemplate(w: { tx: Tx; ws: WorkspaceId }, schedule: string, at: Date): Promise<{ t: z.infer<typeof Template>; body: string } | undefined> {
  const sc = await w.tx.query("select task_template, tz from core.schedules where workspace_id = $1 and id = $2", [w.ws, schedule]);
  if (!sc.rowCount) return undefined;
  const row = z.object({ task_template: Template, tz: z.string().nullable() }).parse(sc.rows[0]);
  return { t: row.task_template, body: await renderRoutineBody(w, row.task_template, at, row.tz) };
}

/** A routine's standing task is locked by another transaction: the caller defers or retries rather than waiting on it
 * while holding the subscription row. */
export class RoutineBusy extends Error {}

// A new standing task keeps the routine identity a later re-registration compares: the routine key it was filed for, its
// template's fingerprint and the rendered title and body it was filed with.
async function stampStandingIdentity(tx: Tx, ws: WorkspaceId, task: TaskId, routine: string | null, template: string, filed: { title: string; body: string }): Promise<void> {
  await tx.query(
    "update core.tasks set created_by = created_by || jsonb_build_object('routine', $3::text, 'routineTemplate', $4::text, 'routineFiled', $5::text) where workspace_id = $1 and id = $2",
    [ws, task, routine, template, routineFiledFingerprint(filed)],
  );
}

// An open standing task brought in line with what its routine renders now: its filed title and body (so an upgrade's new
// instructions and a changed setting reach the task the routine already files into) and the routine identity a later
// re-registration compares. A task that no longer holds the title and body the routine last filed was edited by its
// owner and keeps them; the edit event its live views follow is emitted only when the title or body changed.
async function refreshStandingTask(
  tx: Tx,
  ws: WorkspaceId,
  task: TaskId,
  agent: AgentId,
  schedule: string | null,
  routine: string | null,
  filed: { title: string; body: string },
  template: string,
): Promise<void> {
  const cur = await tx.query(
    `select t.title, t.body, t.created_by->>'routine' as routine, t.created_by->>'routineTemplate' as template,
            t.created_by->>'routineFiled' as filed
       from core.tasks t
      where t.workspace_id = $1 and t.id = $2 and t.assignee_agent_id = $3 and ${OPEN_TASK("t")} for no key update`,
    [ws, task, agent],
  );
  if (!cur.rowCount) return;
  const row = z
    .object({ title: z.string(), body: z.string(), routine: z.string().nullable(), template: z.string().nullable(), filed: z.string().nullable() })
    .parse(cur.rows[0]);
  const edited = row.routine !== null && row.filed !== null && row.filed !== routineFiledFingerprint({ title: row.title, body: row.body });
  if (edited) {
    // The owner's text stays; only the routine identity follows the routine so a re-registration still adopts it.
    if (row.routine === routine && row.template === template) return;
    await tx.query(
      "update core.tasks set created_by = created_by || jsonb_build_object('routine', $4::text, 'routineTemplate', $5::text) where workspace_id = $1 and id = $2 and assignee_agent_id = $3",
      [ws, task, agent, routine, template],
    );
    return;
  }
  const fields = [...(row.title !== filed.title ? ["title"] : []), ...(row.body !== filed.body ? ["body"] : [])];
  const fingerprint = routineFiledFingerprint(filed);
  if (!fields.length && row.routine === routine && row.template === template && row.filed === fingerprint) return;
  await tx.query(
    `update core.tasks t set title = $4, body = $5,
        created_by = t.created_by || jsonb_build_object('routine', $6::text, 'routineTemplate', $7::text, 'routineFiled', $8::text),
        updated_at = case when $9::boolean then now() else t.updated_at end
      where t.workspace_id = $1 and t.id = $2 and t.assignee_agent_id = $3`,
    [ws, task, agent, filed.title, filed.body, routine, template, fingerprint, fields.length > 0],
  );
  if (fields.length) await emit({ tx, ws }, "task.edited", { ...(schedule ? { actor: { kind: "schedule" as const, schedule } } : {}), task, body: { fields } });
}

type AdoptionCandidate = { id: TaskId; mine: boolean; routine: string | null; template: string | null; live: boolean };

// An open standing task a re-registration of `sub` can carry on: one its predecessor filed for the same agent and title,
// and left unowned when a load dropped its subscription row (a release or restart, a rename, a module turned off and on).
// The predecessor is demonstrable, never just a title or a body: the task names the routine key it was filed for (the
// same routine registered again), or after a rename carries the same template identity while the routine it names is no
// longer registered, and a module stamped at retraction proves it is this module's. A body is never matched by
// placeholders, so two routines of one module, agent and title with different bodies cannot adopt each other's task.
// Two candidates are no guess, so none is adopted; the next event files a fresh task and the scheduler retires the
// rest. `busy` locks candidates without waiting (`RoutineBusy` when one is held) for a caller that holds the subscription.
async function adoptStandingTask(
  tx: Tx,
  ws: WorkspaceId,
  sub: { id: string; agent_id: AgentId; schedule_id: string | null; routine: string | null },
  t: z.infer<typeof Template>,
  body: string,
  o: { busy?: boolean } = {},
): Promise<TaskId | undefined> {
  const filed = standingFiled(t, body);
  const fingerprint = routineTemplateFingerprint(t);
  const select = `select t.id, (t.created_by->>'schedule' = $4::text) as mine,
      t.created_by->>'routine' as routine, t.created_by->>'routineTemplate' as template,
      exists (select 1 from core.subscriptions x where x.workspace_id = t.workspace_id and x.routine = t.created_by->>'routine') as live
    from core.tasks t
    where t.workspace_id = $1 and t.assignee_agent_id = $2 and ${OPEN_TASK("t")}
      and t.title = $3 and t.schedule_id is null and t.chat_agent is null
      and t.created_by->>'kind' = 'schedule' and t.created_by->>'standing' = 'true'
      and not exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id and s.task_id = t.id)
      and (t.created_by->>'module' is null
        or t.created_by->>'module' = (select split_part(s.routine, '.', 1) from core.subscriptions s where s.workspace_id = $1 and s.id = $5))
    order by (t.created_by->>'schedule' = $4::text) desc, t.created_at, t.id`;
  const params = [ws, sub.agent_id, filed.title, sub.schedule_id, sub.id];
  const parse = (rows: unknown[]): AdoptionCandidate[] =>
    z.array(z.object({ id: TaskId, mine: z.boolean(), routine: z.string().nullable(), template: z.string().nullable(), live: z.boolean() })).parse(rows);
  const matches = (r: AdoptionCandidate): boolean =>
    (sub.routine !== null && r.routine === sub.routine) || (r.routine !== null && r.routine !== sub.routine && r.template === fingerprint && !r.live);
  let candidates: AdoptionCandidate[];
  if (o.busy) {
    const wanted = parse((await tx.query(select, params)).rows).filter(matches).map((r) => r.id);
    if (!wanted.length) return undefined;
    candidates = parse((await tx.query(`${select} for no key update of t skip locked`, params)).rows);
    const locked = new Set(candidates.map((r) => r.id));
    // Another matching candidate may have appeared since the unlocked read; two are no guess, so defer to a later pass.
    const after = parse((await tx.query(select, params)).rows).filter(matches);
    if (wanted.some((id) => !locked.has(id)) || after.some((r) => !locked.has(r.id))) throw new RoutineBusy("the routine's standing task is locked");
  } else {
    candidates = parse((await tx.query(`${select} for no key update of t`, params)).rows);
  }
  const found = candidates.filter(matches);
  const mine = found.filter((r) => r.mine);
  const pick = mine.length === 1 ? mine[0] : found.length === 1 ? found[0] : undefined;
  const task = TaskId.optional().parse(pick?.id);
  if (!task) return undefined;
  await refreshStandingTask(tx, ws, task, sub.agent_id, sub.schedule_id, sub.routine, filed, fingerprint);
  await tx.query("update core.subscriptions set task_id = $3 where workspace_id = $1 and id = $2", [ws, sub.id, task]);
  return task;
}

// An event routine's standing task: its open one, or a new one its schedule files (so a recipe's narrowing reaches it).
// The caller holds the subscription row's lock. Its first input waits for the events it is filed for, and is due no
// sooner than they are.
export async function routineTask(
  w: W,
  s: { id: string; agent_id: AgentId; task_id: TaskId | null; schedule_id: string | null; routine?: string | null; due_at?: Date | null },
): Promise<TaskId | undefined> {
  const routine = s.routine === undefined ? z.string().nullable().parse((await w.tx.query("select routine from core.subscriptions where workspace_id = $1 and id = $2", [w.ws, s.id])).rows[0]?.routine ?? null) : s.routine;
  if (s.task_id) {
    const open = await w.tx.query(`select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id = $3 and ${OPEN_TASK()} for share`, [w.ws, s.task_id, s.agent_id]);
    if (open.rowCount) {
      // The standing task reads what its routine renders now: a changed setting or a new day reaches the next event's run.
      if (s.schedule_id) {
        const rendered = await renderStandingTemplate(w, s.schedule_id, w.now());
        if (rendered) await refreshStandingTask(w.tx, w.ws, s.task_id, s.agent_id, s.schedule_id, routine, standingFiled(rendered.t, rendered.body), routineTemplateFingerprint(rendered.t));
      }
      return s.task_id;
    }
  }
  if (!s.schedule_id) return undefined;
  const rendered = await renderStandingTemplate(w, s.schedule_id, w.now());
  if (!rendered) return undefined;
  const { t, body } = rendered;
  const filed = standingFiled(t, body);
  // A row that lost its task (a load that dropped it, a rename) carries on the open task its predecessor left.
  const adopted = await adoptStandingTask(w.tx, w.ws, { ...s, routine }, t, body, { busy: true });
  if (adopted) return adopted;
  // The task a move left behind is locked before the new one is made (task, then numbering and head: the order its runs take).
  const left = TaskId.nullable().optional().parse((await w.tx.query("select handoff_from from core.subscriptions where workspace_id = $1 and id = $2", [w.ws, s.id])).rows[0]?.handoff_from);
  if (left) await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, left]);
  const task = await createTask(w, { title: t.title, body, assignee: { agent: s.agent_id }, by: { kind: "schedule", schedule: s.schedule_id, standing: true }, authority: "owner", ...(t.tools ? { tools: t.tools } : {}), ...(s.due_at ? { due: s.due_at } : {}), hold: true });
  await stampStandingIdentity(w.tx, w.ws, task, routine, routineTemplateFingerprint(t), filed);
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
  const open = await w.tx.query(`select assignee_agent_id from core.tasks where workspace_id = $1 and id = $2 and ${OPEN_TASK()} for no key update`, [w.ws, former]);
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

/** The routines whose former standing task still has to be handed over. */
export const HANDOFFS = `select s.workspace_id, s.id from core.subscriptions s where ${HANDS_OVER} limit 500`;
/**
 * A routine whose agent changed (`handoff_from`) and that may run: the standing task left behind is handed over at once. With
 * nothing owed it just closes; the new standing task is made by the next delivery, as any routine's first. One routine per
 * transaction, so the former task's lock is always taken before the workspace locks.
 */
export async function handOverRoutine(w: W, sub: string): Promise<void> {
  const { rows } = await w.tx.query(
    `select ${ROUTINE_COLS}, s.handoff_from from core.subscriptions s
     where s.workspace_id = $1 and s.id = $2 and ${HANDS_OVER}
     for update of s skip locked`,
    [w.ws, sub],
  );
  for (const r of rows.map((x) => RoutineRow.extend({ handoff_from: TaskId }).parse(x))) {
    // Under the former task's lock and the event head, so no input reaches it between this check and its close.
    await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, r.handoff_from]);
    // Tasks waiting on its replies are locked before the head too, as a finish that closes does: the close expires those waits.
    await lockQuestions(w, r.handoff_from);
    await lockNumbering(w.tx, w.ws);
    await lockHead(w.tx, w.ws);
    const owed = await w.tx.query("select 1 from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id and t.assignee_agent_id = p.agent_id where p.workspace_id = $1 and p.task_id = $2 and p.revision > p.acked", [w.ws, r.handoff_from]);
    if (owed.rowCount) {
      let task: TaskId | undefined;
      try {
        task = await routineTask(w, r);
      } catch (err) {
        if (err instanceof RoutineBusy) continue;
        throw err;
      }
      if (task) await applyPending(w, { agent: r.agent_id, task }, { kind: "due", now: w.now() });
      continue;
    }
    await w.tx.query("update core.subscriptions set handoff_from = null where workspace_id = $1 and id = $2", [w.ws, r.id]);
    await handOver(w, r.handoff_from, { agent: r.agent_id, task: r.handoff_from });
  }
}

export async function subscriptionDisposition(tx: Tx, ws: WorkspaceId, sub: string, d: { outcome: string; why: string; position?: bigint; sourceId?: string; detail?: Record<string, unknown> }) {
  await tx.query("insert into core.dispositions (workspace_id, subject_kind, subject, position, source_id, outcome, why, detail) values ($1, 'subscription', $2, $3, $4, $5, $6, $7)", [
    ws, `subscription:${sub}`, d.position?.toString() ?? null, d.sourceId ?? null, d.outcome, d.why, JSON.stringify({ subscription: sub, ...d.detail }),
  ]);
}

// Where the replay window (REPLAY_DAYS) starts. The checkpoint is never moved past the log's head, and never back.
async function replayFloor(tx: Tx, ws: WorkspaceId): Promise<bigint> {
  const { rows } = await tx.query(
    `select greatest(h.pruned_through, coalesce((select min(position) - 1 from events.log where workspace_id = $1 and at >= now() - make_interval(days => $2)), h.position)) as p
     from events.heads h where h.workspace_id = $1`,
    [ws, REPLAY_DAYS],
  );
  return rows[0] ? z.coerce.bigint().parse(rows[0].p) : 0n;
}
export const withinWindow = async (tx: Tx, ws: WorkspaceId, from: bigint, through: bigint): Promise<bigint> => {
  const floor = await replayFloor(tx, ws);
  return from > floor ? from : floor < through ? floor : through;
};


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
export async function behind(tx: Tx, ws: WorkspaceId, sub: string, from: bigint, through: bigint) {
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


export async function agentByKey(w: W, key: string): Promise<AgentId | undefined> {
  const { rows } = await w.tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled", [w.ws, key]);
  return rows[0] ? AgentId.parse(rows[0].id) : undefined;
}

const SubRow = RoutineRow.extend({ owner_kind: z.enum(["agent", "module", "router"]), agent_id: AgentId.nullable(), position: z.coerce.bigint() });

// Q5: an owner's resync moves a behind subscription to the retention watermark; an agent's gets one input naming the
// range it missed, so it can read the warehouse for it.
export async function resync(w: W, sub: string, by: Actor): Promise<void | Refusal> {
  // A routine's standing task is locked before its subscription row, the order delivery and a module refresh take them.
  const pre = await w.tx.query("select routine, task_id from core.subscriptions where workspace_id = $1 and id = $2", [w.ws, sub]);
  const preRoutine = z.string().nullable().parse(pre.rows[0]?.routine ?? null);
  const preTask = TaskId.nullable().parse(pre.rows[0]?.task_id ?? null);
  if (preRoutine && preTask) await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, preTask]);
  const { rows } = await w.tx.query(`select ${ROUTINE_COLS}, s.owner_kind, s.position from core.subscriptions s where s.workspace_id = $1 and s.id = $2 and s.state = 'behind' for update of s`, [w.ws, sub]);
  if (!rows[0]) return refuse("not_behind", "the subscription is not behind");
  const s = SubRow.parse(rows[0]);
  if (preRoutine && (s.routine !== preRoutine || s.task_id !== preTask)) return refuse("busy", "the routine's standing task changed; try again");
  // A routine that may not run gets no notice (it starts with news when it resumes); one that batches gets it at its slot.
  // Resolve its standing task before the resync writes, so a busy task leaves the subscription unchanged.
  let task: TaskId | undefined;
  if (s.owner_kind === "agent" && s.agent_id && !s.held) {
    try {
      task = s.routine ? await routineTask(w, { ...s, agent_id: s.agent_id }) : (s.task_id ?? undefined);
    } catch (err) {
      if (err instanceof RoutineBusy) return refuse("busy", "the routine's standing task is locked; try again");
      throw err;
    }
  }
  const through = await toFloor(w.tx, w.ws, sub, s.position, "the owner resynced the subscription past the removed events");
  if (s.agent_id && task) {
    const body = { kind: "subscription.missed", from: s.position.toString(), to: through.toString() };
    await enqueue(w, { agent: s.agent_id, task, ...(s.due_at ? { due: s.due_at } : {}), key: `missed:${sub}:${through}`, input: { sender: by, authority: await authorityFor(w, by), body: routineInput(s.due_at, body) } });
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
  r: { routine: string; agent: AgentId; filter: Selector; schedule: string; history?: boolean; now?: Date },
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
  const rendered = await renderStandingTemplate({ tx, ws }, r.schedule, r.now ?? new Date());
  if (cur.task_id === null) {
    if (cur.handoff_from === null && rendered) await adoptStandingTask(tx, ws, { ...cur, routine: r.routine }, rendered.t, rendered.body);
    return;
  }
  // An event routine's bound standing task follows its manifest's current instructions and settings: an upgrade reaches
  // the task it already files into, and its routine identity stays current for a later re-registration.
  if (rendered) await refreshStandingTask(tx, ws, cur.task_id, cur.agent_id, cur.schedule_id, r.routine, standingFiled(rendered.t, rendered.body), routineTemplateFingerprint(rendered.t));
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


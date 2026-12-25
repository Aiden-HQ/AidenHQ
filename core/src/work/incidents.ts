import { z } from "zod";
import { clip, HostFns } from "@aidenhq/core-sdk";
import { recordNotice } from "../events/index.ts";
import { AgentId, log, TaskId, UserId, WorkspaceId, OPEN_TASK, PARKED, STANDING } from "../kinds/index.ts";
import { lockIncident, type Store, type Tx } from "../store/index.ts";
import { assign, close, comment, createTask, notice, retry, type W, type WorkDeps } from "./tasks.ts";
import { ownerId } from "../identity/index.ts";
import { claimEffect, recordEffect } from "../engine/index.ts";
import { gapMs, kernelHeartbeat } from "./heartbeat.ts";

// One incident lifecycle for every producer (the updater's host observer, the CI runners, modules through `incident.*` host
// functions), built on what exists: a marked task for the agent responsible and `core.effects` receipts.
// - `incident:<producer>|<cause>|<episode>`: one receipt per episode (a replay of it is a no-op; a new one is a recurrence).
// - `incident-task:<task>`: the task's own record, `{ producer, cause, episode, facts }`, the newest episode raised on it, which a
//   resolve must name (the generation check). Its existence is what makes a task an incident's: an agent's task carrying the
//   marker by hand is never closed by a resolve.
// - markers `incident:<producer>|<cause>` (find the open one) and `incident-of:<producer>` (list a producer's open ones).
// A resolve closes the open task only on positive evidence its producer observed, and only for the newest episode.

export const IncidentRaise = HostFns["incident.raise"].args;
export type IncidentRaise = z.infer<typeof IncidentRaise>;
export const Cause = IncidentRaise.shape.cause;
export const Episode = IncidentRaise.shape.episode;
export const IncidentResolve = HostFns["incident.resolve"].args;
export type IncidentResolve = z.infer<typeof IncidentResolve>;
type OpenIncident = { cause: string; episode: string; since: string; facts: Record<string, string>; task: TaskId };
/** Runs `fn` in one transaction with the work deps (bound by the runtime once its engine runs). */
export type IncidentPort = <T>(ws: WorkspaceId, fn: (w: W) => Promise<T>) => Promise<T>;

const Rec = z.object({ producer: z.string(), cause: z.string(), episode: z.string(), facts: z.record(z.string(), z.string()).default({}) });
type Rec = z.infer<typeof Rec>;
// `|` is in neither a producer (a module name or `core:<part>`) nor a cause or episode, so no two pairs share a key.
const receipt = (producer: string, cause: string, episode: string) => `incident:${producer}|${cause}|${episode}`;
const marker = (producer: string, cause: string) => `incident:${producer}|${cause}`;
const producerMarker = (producer: string) => `incident-of:${producer}`;
const taskRecord = (task: string) => `incident-task:${task}`;
const FALLBACK = "chief-of-staff";

/** Binds the port to a store: refused until the engine runs (the caller tries again on its next pass). */
export function incidentPort(tx: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>, work: () => WorkDeps | undefined): IncidentPort {
  return async (ws, fn) => {
    const deps = work();
    if (!deps) throw new Error("the kernel's work is not started yet: try again");
    return tx((t) => fn({ ...deps, tx: t, ws }));
  };
}

async function lock(w: Pick<W, "tx" | "ws">, producer: string, cause: string) {
  await lockIncident(w.tx, w.ws, marker(producer, cause));
}

/** The open task of this producer's cause: carrying its marker and its own incident record (never an agent's look-alike). */
async function openTask(w: Pick<W, "tx" | "ws">, producer: string, cause: string): Promise<{ id: TaskId; record: Rec } | undefined> {
  const { rows } = await w.tx.query(
    `select t.id, fx.result from core.task_markers m
     join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id and ${OPEN_TASK("t")}
     join core.effects fx on fx.workspace_id = t.workspace_id and fx.effect_key = 'incident-task:' || t.id::text
     where m.workspace_id = $1 and m.marker = $2 and fx.result->>'producer' = $3 and fx.result->>'cause' = $4
     order by t.created_at desc limit 1 for no key update of t`,
    [w.ws, marker(producer, cause), producer, cause],
  );
  const r = rows[0];
  return r ? { id: TaskId.parse(r.id), record: Rec.parse(r.result) } : undefined;
}

/** Who an incident goes to: `to` while it is on, else the fleet's settler, else the chief of staff, else the owner. */
async function responsible(w: W, to: string | undefined): Promise<{ agent: AgentId } | { user: UserId } | undefined> {
  const { rows } = await w.tx.query(
    `select id from core.agents where workspace_id = $1 and enabled and (key = $2 or settler or key = $3)
     order by case when key = $2 then 0 when settler then 1 else 2 end limit 1`,
    [w.ws, to ?? null, FALLBACK],
  );
  if (rows[0]) return { agent: AgentId.parse(rows[0].id) };
  const owner = await ownerId(w.tx, w.ws);
  return owner ? { user: owner } : undefined;
}

/**
 * Raises one episode of a cause. A replay of an episode changes nothing; a new episode while the cause's task is open is one
 * line on it (it wakes no one); with none open it is a new task for whoever is responsible, naming the last one it recurs from.
 */
export async function raiseIncident(w: W, producer: string, r: IncidentRaise): Promise<{ state: "opened" | "recurred" | "replay" }> {
  await lock(w, producer, r.cause);
  const key = receipt(producer, r.cause, r.episode);
  if ((await w.tx.query("select 1 from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, key])).rowCount) return { state: "replay" };
  const record: Rec = { producer, cause: r.cause, episode: r.episode, facts: r.facts ?? {} };
  const page = async (task: TaskId) => {
    if (r.severity !== "critical") return;
    await recordNotice(w.tx, w.ws, { source: "core", key: `${key}|owner`, actor: { kind: "system" }, task, notice: { kind: "alert", text: clip(`${r.title}. A task is open for it.`, 400) } });
  };
  const open = await openTask(w, producer, r.cause);
  if (open) {
    await w.tx.query("insert into core.effects (workspace_id, effect_key, work_item, kind, ref_id) values ($1, $2, 'incident', 'incident', $3)", [w.ws, key, open.id]);
    await w.tx.query("update core.effects set result = $3 where workspace_id = $1 and effect_key = $2", [w.ws, taskRecord(open.id), JSON.stringify(record)]);
    await notice(w, open.id, { body: clip(`It happened again: ${r.title}\n\n${r.body}`, 4_000), by: { kind: "system" }, effectKey: `${key}|again`, item: "incident" });
    await page(open.id);
    return { state: "recurred" };
  }
  const to = await responsible(w, r.to);
  if (!to) throw new Error("this workspace has no agent or owner to give an incident to");
  const last = await w.tx.query(
    `select t.number from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.marker = $2 order by t.created_at desc limit 1`,
    [w.ws, marker(producer, r.cause)],
  );
  const before = last.rows[0] ? `\n\nThis happened before: task #${String(last.rows[0].number)}.` : "";
  const task = await createTask(w, {
    route: "agent" in to,
    title: r.title,
    body: `${r.body}${before}\n\nThis task closes itself when the problem is seen recovered; close it yourself only once you have checked it is fixed.`,
    assignee: to,
    markers: [marker(producer, r.cause), producerMarker(producer)],
    by: { kind: "system" },
    authority: "external",
  });
  await w.tx.query("insert into core.effects (workspace_id, effect_key, work_item, kind, ref_id) values ($1, $2, 'incident', 'incident', $3)", [w.ws, key, task]);
  await w.tx.query("insert into core.effects (workspace_id, effect_key, work_item, kind, ref_id, result) values ($1, $2, 'incident', 'incident', $3, $4)", [w.ws, taskRecord(task), task, JSON.stringify(record)]);
  await page(task);
  return { state: "opened" };
}

/**
 * Closes the cause's open task on recovery its producer observed (`evidence`), only while `episode` is still the newest raised
 * on it: a recovery seen for an older episode never closes a newer recurrence. `blocked`: not now (a delivery the owner must
 * settle first); the producer offers the same recovery again.
 */
export async function resolveIncident(w: W, producer: string, r: IncidentResolve): Promise<"closed" | "stale" | "none" | "blocked"> {
  await lock(w, producer, r.cause);
  const open = await openTask(w, producer, r.cause);
  if (!open) return "none";
  if (open.record.episode !== r.episode) return "stale";
  // A send whose delivery is unknown is the owner's to resolve first (as close_marked leaves it): the producer keeps its recovery
  // and offers it again.
  const waiting = await w.tx.query("select waiting_on->>'kind' as kind from core.tasks where workspace_id = $1 and id = $2", [w.ws, open.id]);
  if (waiting.rows[0]?.kind === "delivery") return "blocked";
  const key = `${receipt(producer, r.cause, r.episode)}|resolved`;
  await notice(w, open.id, { body: clip(`Recovered: ${r.evidence}`, 1_000), by: { kind: "system" }, effectKey: key, item: "incident" });
  await close(w, open.id, "done", { kind: "system" }, { key: `${key}|close`, item: "incident" });
  return "closed";
}

/**
 * Moves the producer's open incident from one cause to another, keeping its task, episode, history and delivered notices: the
 * finding marker, the task's record and the episode's receipt take the new cause, so a raise of the same episode under it is a
 * replay; `facts` are added to the record's (what the new cause's producer reads). Nothing is filed or said. False: no open
 * incident under `from`, or one is already open under `to`.
 */
export async function rekeyIncident(w: W, producer: string, from: string, to: string, facts?: Record<string, string>): Promise<boolean> {
  Cause.parse(to);
  for (const c of [from, to].sort()) await lock(w, producer, c);
  const open = await openTask(w, producer, from);
  if (!open || (await openTask(w, producer, to))) return false;
  await w.tx.query("update core.task_markers set marker = $4 where workspace_id = $1 and task_id = $2 and marker = $3", [w.ws, open.id, marker(producer, from), marker(producer, to)]);
  await w.tx.query("update core.effects set result = $3 where workspace_id = $1 and effect_key = $2", [w.ws, taskRecord(open.id), JSON.stringify({ ...open.record, cause: to, facts: { ...open.record.facts, ...facts } })]);
  await w.tx.query("update core.effects set effect_key = $3 where workspace_id = $1 and effect_key = $2", [w.ws, receipt(producer, from, open.record.episode), receipt(producer, to, open.record.episode)]);
  return true;
}

/**
 * Adds `facts` to the open incident's record when `episode` is still the newest raised on it: what a later recovery check reads,
 * without filing or saying anything. False: no open incident, or a newer episode replaced it.
 */
export async function recordIncidentFacts(w: W, producer: string, cause: string, episode: string, facts: Record<string, string>): Promise<boolean> {
  await lock(w, producer, cause);
  const open = await openTask(w, producer, cause);
  if (!open || open.record.episode !== episode) return false;
  await w.tx.query("update core.effects set result = $3 where workspace_id = $1 and effect_key = $2", [w.ws, taskRecord(open.id), JSON.stringify({ ...open.record, facts: { ...open.record.facts, ...facts } })]);
  return true;
}

/** Replaces the newest episode's facts for one incident, clearing values an earlier report carried. False: nothing open or a newer episode. */
export async function replaceIncidentFacts(w: Pick<W, "tx" | "ws">, o: { producer: string; cause: string; episode: string; facts: Record<string, string> }): Promise<boolean> {
  await lock(w, o.producer, o.cause);
  const open = await openTask(w, o.producer, o.cause);
  if (!open || open.record.episode !== o.episode) return false;
  await w.tx.query("update core.effects set result = $3 where workspace_id = $1 and effect_key = $2", [w.ws, taskRecord(open.id), JSON.stringify({ ...open.record, facts: o.facts })]);
  return true;
}

/** The producer's open incidents, for it to look for their recovery. */
export async function openIncidents(w: Pick<W, "tx" | "ws">, producer: string): Promise<OpenIncident[]> {
  const { rows } = await w.tx.query(
    `select fx.result, t.created_at, t.id from core.task_markers m
     join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id and ${OPEN_TASK("t")}
     join core.effects fx on fx.workspace_id = t.workspace_id and fx.effect_key = 'incident-task:' || t.id::text
     where m.workspace_id = $1 and m.marker = $2 and fx.result->>'producer' = $3
     order by t.created_at`,
    [w.ws, producerMarker(producer), producer],
  );
  return rows.map((row) => {
    const rec = Rec.parse(row.result);
    return { cause: rec.cause, episode: rec.episode, since: z.date().parse(row.created_at).toISOString(), facts: rec.facts, task: TaskId.parse(row.id) };
  });
}

/** How long an incident's repair may show no progress before it is woken, and again before it is moved on. */
const STALL_MS = 60 * 60_000;
const stallKey = (task: string, agent: string, stage: "wake" | "move") => `incident-stall:${task}:${agent}:${stage}`;

// An incident task whose assignee has nothing of its own to wait for: no running attempt (a run spawned and not yet started is not one), no timed wake, no open fact wait, no
// reachable blocker or child (the outgoing waits of work/unarmed-sql.ts; a queued run that never started is the stall, not a wait),
// and no wait on the owner. Whether other tasks wait ON it is no exemption: that is when a stall costs most.
const NOT_WAITING = `t.status = 'open' and t.merged_into is null
  and not exists (select 1 from core.attempts x where x.workspace_id = t.workspace_id and x.task_id = t.id and x.state = 'running')
  and not exists (select 1 from core.wakes k where k.workspace_id = t.workspace_id and k.task_id = t.id)
  and not exists (select 1 from core.fact_waits f where f.workspace_id = t.workspace_id and f.task_id = t.id and f.ended_at is null and f.agent_id = t.assignee_agent_id)
  and not exists (select 1 from core.task_blockers b join core.tasks bt on bt.workspace_id = b.workspace_id and bt.id = b.blocker_id
                  left join core.agents ba on ba.workspace_id = bt.workspace_id and ba.id = bt.assignee_agent_id
                  where b.workspace_id = t.workspace_id and b.task_id = t.id and ${REACHABLE("bt", "ba")})
  and not exists (select 1 from core.tasks c left join core.agents ca on ca.workspace_id = c.workspace_id and ca.id = c.assignee_agent_id
                  where c.workspace_id = t.workspace_id and c.parent_id = t.id and not ${STANDING("c")} and ${REACHABLE("c", "ca")})`;

function REACHABLE(via: string, dep: string): string {
  return `${OPEN_TASK(via)} and (${via}.assignee_agent_id is null or ${dep}.enabled)
    and not exists (select 1 from core.task_blockers back where back.workspace_id = t.workspace_id and back.task_id = ${via}.id and back.blocker_id = t.id)`;
}

const Stalled = z.object({ workspace_id: WorkspaceId, id: TaskId, agent: AgentId, progress: z.date() });
/** Open incident tasks an agent holds with nothing to wait for, with when they last moved: created, an attempt, a person's or agent's comment, or an escalation. */
const stalledRows = async (q: Pick<Tx, "query">, before: Date, one?: z.infer<typeof Stalled>) =>
  (
    await q.query(
      // The effects are read once: matched per task, under this collation the key patterns scan the whole table each time.
      `with incident as materialized (
         select workspace_id, substr(effect_key, 15)::uuid as task from core.effects
         where ($3::uuid is null or workspace_id = $3) and effect_key like 'incident-task:%' and ($2::uuid is null or effect_key = 'incident-task:' || $2::uuid::text)),
       stall as materialized (
         select workspace_id, split_part(effect_key, ':', 2) as task, max((result->>'at')::timestamptz) as at
         from core.effects where ($3::uuid is null or workspace_id = $3) and effect_key like 'incident-stall:' || coalesce($2::uuid::text, '%') || ':%' group by 1, 2)
       select * from (
         select t.workspace_id, t.id, t.assignee_agent_id as agent,
           greatest(t.created_at,
             coalesce((select max(greatest(a.started_at, coalesce(a.ended_at, a.started_at))) from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id), t.created_at),
             coalesce((select max(c.at) from core.comments c where c.workspace_id = t.workspace_id and c.task_id = t.id and c.kind = 'comment' and c.author->>'kind' <> 'system'), t.created_at),
             coalesce(s.at, t.created_at)) as progress
         from incident i join core.tasks t on t.workspace_id = i.workspace_id and t.id = i.task
           left join stall s on s.workspace_id = t.workspace_id and s.task = t.id::text
         where t.assignee_agent_id is not null and ($2::uuid is null or t.id = $2) and ${NOT_WAITING}) s
       where progress < $1 order by progress limit 200`,
      [before, one?.id ?? null, one?.workspace_id ?? null],
    )
  ).rows.map((x) => Stalled.parse(x));

/**
 * A module that is off watches nothing, so it can never report a recovery: what it raised closes, and its episodes are forgotten, so a
 * problem it still sees once back on opens anew. A send the owner must settle first waits.
 */
export async function closeOffModuleIncidents(store: Store, deps: WorkDeps): Promise<void> {
  // Its health episode ends too, whether or not its task is still open.
  await store.pool.query("delete from core.module_health h using core.modules m where m.workspace_id = h.workspace_id and m.name = h.module and not m.enabled");
  const open = (task: string) => `select t.workspace_id, t.id, m.name, fx.result from core.modules m
     join core.task_markers k on k.workspace_id = m.workspace_id and k.marker = 'incident-of:' || m.name
     join core.tasks t on t.workspace_id = k.workspace_id and t.id = k.task_id and ${OPEN_TASK("t")}
     join core.effects fx on fx.workspace_id = t.workspace_id and fx.effect_key = 'incident-task:' || t.id::text and fx.result->>'producer' = m.name
     where not m.enabled and t.waiting_on->>'kind' is distinct from 'delivery' and ${task}`;
  const Row = z.object({ workspace_id: WorkspaceId, id: TaskId, name: z.string(), result: Rec });
  for (const c of (await store.pool.query(`${open("true")} limit 200`)).rows.map((r) => Row.parse(r))) {
    // One task's contested lock or failure never skips the incidents after it.
    await store.tx(async (tx) => {
      const w: W = { ...deps, tx, ws: c.workspace_id };
      await tx.query("set local statement_timeout = '30000 ms'");
      await tx.query("set local lock_timeout = '10000 ms'");
      await lock(w, c.name, c.result.cause);
      // Rechecked under the locks: switched on again, closed or waiting on a delivery since the scan.
      if (!(await tx.query(`${open("t.workspace_id = $1 and t.id = $2")} for share of m for no key update of t`, [w.ws, c.id])).rowCount) return;
      const key = `incident-module-off:${c.id}:${deps.now().getTime()}`;
      await notice(w, c.id, { body: `Closed: the ${c.name} module is off, so it no longer watches this.`, by: { kind: "system" }, effectKey: key, item: "incident" });
      await close(w, c.id, "cancelled", { kind: "system" }, { key: `${key}|close`, item: "incident" });
      await tx.query("delete from core.effects where workspace_id = $1 and effect_key = $2", [w.ws, receipt(c.name, c.result.cause, c.result.episode)]);
    }).catch((e: unknown) => log("error", "scheduler", `could not close ${c.name}'s incident ${c.id}`, e));
  }
}

/**
 * Wakes, then moves on, an incident repair that shows no progress. Stage 1 (an hour without progress): a notice and a wake for the
 * assignee. Stage 2 (another hour): the task goes to the next of the settler, the chief of staff, the owner that has not held it, and
 * lands in the owner's needs once it reaches them. Each stage is one claim per assignee; elapsed time leaves out host sleeps and
 * the gaps before a kernel boot, so a restart never fires a stage early.
 */
export async function stalledIncidents(store: Store, deps: WorkDeps): Promise<number> {
  const now = deps.now();
  let moved = 0;
  const gaps = new Map<string, { at: Date; ms: number }[]>();
  for (const c of await stalledRows(store.pool, new Date(now.getTime() - STALL_MS))) {
    // One task's contested lock or failure never skips the incidents after it.
    const did = await store.tx(async (tx) => {
      const w: W = { ...deps, tx, ws: c.workspace_id };
      // Bounded like the rest of the pass: a lock a killed run left aborts this task's turn instead of holding the minute.
      await tx.query("set local statement_timeout = '30000 ms'");
      await tx.query("set local lock_timeout = '10000 ms'");
      await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [c.workspace_id, c.id]);
      // Rechecked under the lock: it may have moved, been reassigned or closed since the scan.
      const now2 = deps.now();
      const [cur] = await stalledRows(tx, new Date(now2.getTime() - STALL_MS), c);
      if (!cur) return;
      if (!gaps.has(c.workspace_id)) {
        const hb = await kernelHeartbeat(tx, c.workspace_id, now2);
        gaps.set(c.workspace_id, hb ? [...hb.suspends, ...hb.bootGaps] : []);
      }
      const from = cur.progress.getTime();
      if (now2.getTime() - from - gapMs(gaps.get(c.workspace_id) ?? [], from, now2.getTime()) <= STALL_MS) return;
      const task = cur.id;
      const wake = stallKey(task, cur.agent, "wake");
      const move = stallKey(task, cur.agent, "move");
      const mark = async (key: string) => {
        if (!(await claimEffect(w, key, key, "incident-stall")).fresh) return false;
        await recordEffect(w, key, task, { at: now2.toISOString() });
        return true;
      };
      const held = (await tx.query("select effect_key from core.effects where workspace_id = $1 and effect_key like $2 and effect_key not like '%|%'", [w.ws, `incident-stall:${task}:%`])).rows.map((r) => String(r.effect_key));
      if (!held.includes(wake)) {
        if (!(await mark(wake))) return;
        const text = "No one has worked on this incident for an hour. Look at it now: fix it, or say what stops you.";
        const parked = (await tx.query(`select 1 from core.pending p where p.workspace_id = $1 and p.task_id = $2 and p.agent_id = $3 and ${PARKED("p")}`, [w.ws, task, cur.agent])).rowCount;
        await notice(w, task, { body: text, by: { kind: "system" }, effectKey: `${wake}|note`, item: wake });
        // A parked run only a retry restarts; any other assignee takes the comment as input.
        if (parked) await retry(w, cur.agent, task, { kind: "system" });
        else await comment(w, task, { body: text, by: { kind: "system" }, wake: true });
        return 1;
      } else if (!held.includes(move)) {
        const had = [...new Set(held.map((k) => k.split(":")[2]).filter((x): x is string => !!x))];
        const next = await tx.query(
          `select id from core.agents where workspace_id = $1 and enabled and (settler or key = $2) and id::text <> all($3::text[])
           order by case when settler then 0 else 1 end limit 1`,
          [w.ws, FALLBACK, had],
        );
        const agent = next.rows[0] ? AgentId.parse(next.rows[0].id) : undefined;
        const owner = agent ? undefined : await ownerId(w.tx, w.ws);
        const to = agent ? { agent } : owner ? { user: owner } : undefined;
        if (!to || !(await mark(move))) return;
        await notice(w, task, { body: "Still no progress after another hour, so this moves to the next in line.", by: { kind: "system" }, effectKey: `${move}|note`, item: move });
        await assign(w, task, { to, by: { kind: "system" }, authority: "external" });
        // The owner is the end of the line: the Board lists an owner task labelled needs-response among what needs them.
        if (!agent) await tx.query("update core.tasks set labels = array_append(labels, 'needs-response') where workspace_id = $1 and id = $2 and not ('needs-response' = any(labels))", [w.ws, task]);
        return 1;
      }
    }).catch((err: unknown) => {
      log("error", "scheduler", `the stall check of task ${c.id} failed`, err);
      return 0;
    });
    moved += did ?? 0;
  }
  return moved;
}

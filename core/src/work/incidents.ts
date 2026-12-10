import { z } from "zod";
import { clip } from "@aidenhq/core-sdk";
import { recordNotice } from "../events/index.ts";
import { AgentId, TaskId, UserId, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { close, createTask, notice, type W, type WorkDeps } from "./tasks.ts";

// One incident lifecycle for every producer (the updater's host observer, the CI runners, modules through `incident.*` host
// functions), built on what exists: a marked task for the agent responsible and `core.effects` receipts.
// - `incident:<producer>|<cause>|<episode>`: one receipt per episode (a replay of it is a no-op; a new one is a recurrence).
// - `incident-task:<task>`: the task's own record, `{ producer, cause, episode, facts }`, the newest episode raised on it, which a
//   resolve must name (the generation check). Its existence is what makes a task an incident's: an agent's task carrying the
//   marker by hand is never closed by a resolve.
// - markers `incident:<producer>|<cause>` (find the open one) and `incident-of:<producer>` (list a producer's open ones).
// A resolve closes the open task only on positive evidence its producer observed, and only for the newest episode.

export const Cause = z.string().regex(/^[A-Za-z0-9_.:/@-]{1,160}$/);
export const Episode = z.string().regex(/^[A-Za-z0-9_.:/@+-]{1,100}$/);
const Facts = z.record(z.string().max(100), z.string().max(500)).refine((f) => Object.keys(f).length <= 20, "at most 20 facts");
export const IncidentRaise = z.strictObject({
  cause: Cause,
  episode: Episode,
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(4_000),
  /** The responsible agent's key; absent or off, the fleet's settler, then the chief of staff, then the owner. */
  to: z.string().min(1).max(100).optional(),
  /** `critical` also tells the owner once per episode. */
  severity: z.enum(["warning", "critical"]).optional(),
  facts: Facts.optional(),
});
export type IncidentRaise = z.infer<typeof IncidentRaise>;
export const IncidentResolve = z.strictObject({ cause: Cause, episode: Episode, evidence: z.string().trim().min(1).max(500) });
export type IncidentResolve = z.infer<typeof IncidentResolve>;
export type OpenIncident = { cause: string; episode: string; since: string; facts: Record<string, string> };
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

async function lock(w: W, producer: string, cause: string) {
  await w.tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${w.ws}:${marker(producer, cause)}`]);
}

/** The open task of this producer's cause: carrying its marker and its own incident record (never an agent's look-alike). */
async function openTask(w: W, producer: string, cause: string): Promise<{ id: TaskId; record: Rec } | undefined> {
  const { rows } = await w.tx.query(
    `select t.id, fx.result from core.task_markers m
     join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id and t.status in ('open', 'waiting_owner')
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
  const owner = await w.tx.query("select id from core.users where workspace_id = $1 and role = 'owner' and disabled_at is null order by id limit 1", [w.ws]);
  return owner.rows[0] ? { user: UserId.parse(owner.rows[0].id) } : undefined;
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

/** The producer's open incidents, for it to look for their recovery. */
export async function openIncidents(w: Pick<W, "tx" | "ws">, producer: string): Promise<OpenIncident[]> {
  const { rows } = await w.tx.query(
    `select fx.result, t.created_at from core.task_markers m
     join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id and t.status in ('open', 'waiting_owner')
     join core.effects fx on fx.workspace_id = t.workspace_id and fx.effect_key = 'incident-task:' || t.id::text
     where m.workspace_id = $1 and m.marker = $2 and fx.result->>'producer' = $3
     order by t.created_at`,
    [w.ws, producerMarker(producer), producer],
  );
  return rows.map((row) => {
    const rec = Rec.parse(row.result);
    return { cause: rec.cause, episode: rec.episode, since: z.date().parse(row.created_at).toISOString(), facts: rec.facts };
  });
}

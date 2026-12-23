import { z } from "zod";
import { type Actor, type AgentId, type Authority, refuse, type Refusal, TaskId } from "../kinds/index.ts";
import { cronProblem, describeCron, slotWords, validZone, type ClockFormat } from "../schedule/index.ts";
import { runFirst } from "./scheduler.ts";
import { createTask, recur, type Report, scopeOfActor, type W } from "./tasks.ts";

// A task that repeats, made on the owner's word (the chat's `task_recurring` and their MCP's `create_task`): its definition, its
// schedule and its first run, in one transaction. The definition only holds the words; it never runs itself.

type RepeatAsk = {
  title: string;
  body: string;
  agent: AgentId;
  cron: string;
  tz: string;
  /** The connections its work reads: no run starts until each is connected. */
  needs: string[];
  /** The tools (`<connection>.<tool>`) the owner's words ask it to change something with; every other one its runs hold only reads. */
  writes: string[];
};
/** The core's own tools (`core.<tool>`) every repeat may read with, and those one may be given to write with. */
type RepeatCore = { reads: string[]; writes: string[] };
export type Repeat = { task: TaskId; schedule: string; next: Date; started: boolean; waits: string[]; agent: string; already: boolean; cron: string; tz: string; paused: boolean };

const Named = z.object({ name: z.string(), unheld: z.array(z.string()), writes: z.array(z.string()) });
const Conn = z.object({ name: z.string(), connected: z.boolean(), known: z.boolean(), held: z.boolean() });

/**
 * `key`: what the ask came in (the owner's message), so its second delivery answers with the repeat the first one made. Everything is
 * checked before anything is written.
 */
export async function createRepeat(w: W, p: RepeatAsk & { by: Actor; authority: Authority; core: RepeatCore; report: Report; effect?: { key: string; item: string } }): Promise<Repeat | Refusal> {
  const bad = cronProblem(p.cron);
  if (bad) return refuse("invalid", bad);
  if (!validZone(p.tz)) return refuse("invalid", `${p.tz.slice(0, 60)} is not a time zone; use an IANA name such as Asia/Dubai`);
  // Its runs hold more than a run held to some tools does, so such a run makes none.
  if (await scopeOfActor(w, p.by)) return refuse("held_to_tools", "this run is held to some tools, so it can't make a task that repeats: the owner asks for it in a chat");
  const { rows } = await w.tx.query(
    `with held as (select t.connection || '.' || t.tool as tool from core.grants g join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
                   where g.workspace_id = $1 and g.agent_id = $2 and t.connection <> 'core' and t.access <> 'read' and t.drift is null
                   union all select unnest($4::text[]))
     select a.name, array(select x from unnest($3::text[]) x where x not in (select tool from held)) as unheld, array(select tool from held order by tool) as writes
       from core.agents a where a.workspace_id = $1 and a.id = $2 and a.enabled and not a.internal`,
    [w.ws, p.agent, p.writes, p.core.writes],
  );
  const a = Named.optional().parse(rows[0]);
  if (!a) return refuse("agent_off", "that agent is turned off");
  if (a.unheld.length) {
    const on = new Set(a.unheld.map((t) => t.split(".")[0]));
    const near = a.writes.filter((t) => on.has(t.split(".")[0]));
    return refuse("not_granted", `${a.name} can't be given ${a.unheld.join(", ")} here: ${near.length ? `what it may change something with there is ${near.join(", ")}` : "it changes nothing there"}. Its result reaches the owner by itself`);
  }
  const conns = (await w.tx.query(
    `select c.name, c.status = 'connected' as connected, exists (select 1 from core.tools t where t.workspace_id = c.workspace_id and t.connection = c.name) as known, exists (select 1 from core.grants g where g.workspace_id = c.workspace_id and g.agent_id = $3 and g.connection = c.name) as held
       from core.connections c where c.workspace_id = $1 and c.name = any($2) order by c.name`,
    [w.ws, p.needs, p.agent],
  )).rows.map((r) => Conn.parse(r));
  const unknown = p.needs.filter((n) => !conns.some((c) => c.name === n));
  if (unknown.length) return refuse("unknown_connection", `there is no connection ${unknown.join(", ")}; fleet_catalog lists them`);
  const closed = conns.filter((c) => (c.connected || c.known) && !c.held).map((c) => c.name);
  if (closed.length) return refuse("not_granted", `${a.name} has no tools on ${closed.join(", ")}: name an agent that does (fleet_catalog, section "grants")`);

  let made = false;
  const task = await createTask(w, { title: p.title, body: p.body, assignee: { agent: p.agent }, by: p.by, authority: p.authority, quiet: true, ...(p.effect ? { effect: p.effect } : {}), inserted: () => (made = true) });
  if (!made && !(await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and schedule_id is not null", [w.ws, task])).rowCount) return refuse("stopped", "that message already made a task that repeats, and it was stopped since: the owner asks again to start a new one");
  const tools = [...new Set([...p.core.reads, "core.report", ...p.writes])];
  const note = [
    ...(p.writes.length ? [`The owner asked for the changes this makes with ${p.writes.join(", ")}.`] : []),
    "The owner's later comments on that task change what to do: read them first (task_get). Your final message is the result and goes to the owner as you write it: give only what they asked for. With nothing to report, end with exactly NO_REPLY. This task closes by itself.",
  ].join(" ");
  const schedule = await recur(w, task, { cron: p.cron, tz: p.tz, by: p.by, repeat: { tools, reads: true, report: p.report, needs: p.needs, note } });
  if (typeof schedule !== "string") return schedule;
  const started = made && (await runFirst(w, schedule));
  // Read back, so a second delivery says what it is now, changed or paused since.
  const now = z.object({ next: z.date(), cron: z.string(), tz: z.string(), paused: z.boolean() }).parse((await w.tx.query("select next_at as next, cron, tz, paused from core.schedules where workspace_id = $1 and id = $2", [w.ws, schedule])).rows[0]);
  return { task, schedule, ...now, started, waits: conns.filter((c) => !c.connected).map((c) => c.name), agent: a.name, already: !made };
}

/** What the owner is told of a new repeat: every fact from the schedule as stored. `label`: a connection's name as they know it. */
export function repeatWords(r: Repeat, o: { now: Date; timezone: string; timeFormat: ClockFormat; label?: (connection: string) => string }): string {
  const waits = r.waits.map(o.label ?? ((c) => c)).join(" and ");
  const next = `Next run: ${slotWords(r.next, r.tz, o.now, o.timeFormat)}.`;
  const then = r.paused ? "It is paused." : waits ? `It needs ${waits} first, and starts with one run as soon as that is connected.` : r.already ? next : r.started ? `${next} Running it once now.` : `${next} It also runs once as soon as a model works.`;
  return `Repeats ${describeCron(r.cron, o.timeFormat, true)}${r.tz === o.timezone ? "" : ` (${r.tz} time)`}. ${r.agent} does it. ${then}`;
}

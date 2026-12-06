import { z } from "zod";
import { AgentId, TaskId, type WorkspaceId } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { LoadedSource } from "../sources/index.ts";
import type { Store } from "../store/index.ts";
import { authorityFor, createTask, Selector, syncModuleSubscriptions, syncRoutineSubscription, type ConsumerPorts, type WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";

// Routing and subscriber wiring: the consumer's ports bound to the module host and the write path, and each loaded
// module's `subscribes:` block turned into its subscription rows.

const HandlerName = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
// `subscribes: { <connection>: { handler, filter } }` as the port writes it; a connection ending `?` is optional.
const Subscribes = z.record(z.string().min(1), z.strictObject({ handler: HandlerName, filter: z.record(z.string(), z.unknown()) }));

export function consumerPorts(o: { host?: ModuleHost; writes: () => Writes | undefined; sources: () => LoadedSource[] }): ConsumerPorts {
  const host = o.host;
  // A connection a module declares a source on is read only through that source's designated read tools, from the
  // manifest, so a source whose declaration failed to load still exposes nothing. With a module host, a connection no
  // loaded module declares (a removed module's backlog) exposes nothing either.
  const readsOf = (connection: string): readonly string[] | undefined => {
    if (!host) {
      const s = o.sources().filter((x) => x.connection === connection);
      return s.length ? s.flatMap((x) => x.reads) : undefined;
    }
    const owner = [...host.registry.modules.values()].find((m) => m.manifest.connections?.[connection]);
    if (!owner) return [];
    const entries = Object.values(owner.manifest.sources ?? {}).filter((e) => e.connection === connection);
    return entries.length ? entries.flatMap((e) => e.reads) : undefined;
  };
  const moduleCall: ConsumerPorts["moduleCall"] = async (ws, c) => {
    const w = o.writes();
    if (!w) return { kind: "refused", code: "not_wired", why: "the write path is not started" };
    return w.moduleWrite(ws, { connection: c.connection, tool: c.tool, args: c.args, module: c.module, agent: c.agent, authority: c.authority, key: c.key });
  };
  const ownerOf = (connection: string) => (host ? [...host.registry.modules.values()].find((m) => m.manifest.connections?.[connection])?.name : o.sources().find((x) => x.connection === connection)?.module);
  if (!host) return { readsOf, moduleCall, ownerOf };
  return {
    readsOf,
    moduleCall,
    ownerOf,
    workspace: host.registry.ws,
    subscribers: {
      async handle(module, handler, events, deadlineMs) {
        const r = await host.workers.invoke(module, `subscriber:${module}.${handler}`, { events }, deadlineMs);
        if ("ok" in r) return r.value;
        throw new Error(`${r.error}: ${r.why}`);
      },
    },
    callsOf(module) {
      const calls = host.registry.modules.get(module)?.manifest.calls;
      if (!calls) return undefined;
      const tools: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(calls)) if (k !== "as" && Array.isArray(v)) tools[k] = v;
      return { ...(typeof calls.as === "string" ? { as: calls.as } : {}), tools };
    },
  };
}

// Each loaded module's subscribers, synced at start: a filter that does not parse (a setting reference not yet bound)
// refuses that module's subscriptions loudly and leaves the rest.
export async function syncSubscribers(store: Store, ws: WorkspaceId, host: ModuleHost, work: WorkDeps): Promise<void> {
  const names = [...host.registry.modules.keys()];
  // A module no longer loaded keeps no subscriber.
  await store.pool.query("delete from core.subscriptions where workspace_id = $1 and owner_kind = 'module' and not (module = any($2))", [ws, names]);
  for (const m of host.registry.modules.values()) {
    const parsed = Subscribes.safeParse(m.later.subscribes ?? {});
    const entries = parsed.success
      ? Object.entries(parsed.data).map(([conn, s]) => ({ handler: s.handler, filter: Selector.safeParse({ ...s.filter, connection: conn.replace(/\?$/, "") }) }))
      : undefined;
    const valid = entries?.flatMap((e) => (e.filter.success ? [{ handler: e.handler, filter: e.filter.data }] : []));
    if (!entries || !valid || valid.length !== entries.length) console.error(`runtime: module ${m.name}'s subscribes block does not parse; its subscribers are stopped`);
    await store.tx((tx) => syncModuleSubscriptions(tx, ws, m.name, valid && entries && valid.length === entries.length ? valid : []));
  }
  await syncRoutines(store, ws, host, work);
}

// A legacy `event:` names one kind as a string; the selector takes a list.
const RoutineEvent = z.record(z.string(), z.unknown()).transform((e) => (typeof e.kind === "string" ? { ...e, kind: [e.kind] } : e)).pipe(Selector);
const ScheduleRow = z.object({ id: z.string(), agent_id: AgentId, paused: z.boolean(), task_template: z.object({ tools: z.array(z.string()).optional() }).loose() });

// Each published routine with `event:` is its agent's subscription on the routine's standing task (marker
// `routine:<key>`, filed once and reused while open). It carries the routine's schedule (its slot is the due time, its
// pause holds delivery) and a recipe's tools. A routine no longer declared, or whose selector does not parse, keeps none.
async function syncRoutines(store: Store, ws: WorkspaceId, host: ModuleHost, work: WorkDeps): Promise<void> {
  const keys: string[] = [];
  for (const m of host.registry.modules.values()) {
    for (const [rkey, r] of Object.entries(m.manifest.routines ?? {})) {
      if (!r.event) continue;
      const key = `${m.name}.${rkey}`;
      const filter = RoutineEvent.safeParse(r.event);
      if (!filter.success) {
        console.error(`runtime: routine ${key}'s event selector does not parse; it receives no events`);
        continue;
      }
      const done = await store.tx(async (tx) => {
        const sched = await tx.query("select id, agent_id, paused, task_template from core.schedules where workspace_id = $1 and key = $2", [ws, key]);
        if (!sched.rowCount) return false;
        const row = ScheduleRow.parse(sched.rows[0]);
        const w = { ...work, tx, ws };
        const marker = `routine:${key}`;
        const open = await tx.query(
          `select t.id from core.task_markers k join core.tasks t on t.workspace_id = k.workspace_id and t.id = k.task_id
           where k.workspace_id = $1 and k.marker = $2 and t.assignee_agent_id = $3 and t.status in ('open', 'waiting_owner') order by t.number desc limit 1`,
          [ws, marker, row.agent_id],
        );
        const tools = row.task_template.tools;
        const task = open.rowCount
          ? TaskId.parse(open.rows[0]?.id)
          : await createTask(w, { title: r.title, body: r.description, assignee: { agent: row.agent_id }, markers: [marker], ...(tools ? { tools } : {}), by: { kind: "system" }, authority: await authorityFor(w, { kind: "system" }), hold: true });
        await syncRoutineSubscription(tx, ws, { routine: key, agent: row.agent_id, task, filter: filter.data, paused: row.paused, schedule: row.id, ...(tools ? { tools } : {}) });
        return true;
      });
      if (done) keys.push(key);
    }
  }
  await store.pool.query("delete from core.subscriptions where workspace_id = $1 and owner_kind = 'agent' and routine is not null and not (routine = any($2))", [ws, keys]);
}

// A summon reaction is a kernel receipt only when the module declares it a reversible write on the source's connection.
export function reactionAllowed(host: ModuleHost | undefined, src: LoadedSource): boolean {
  if (!src.summon) return false;
  if (!host) return true;
  const conn = host.registry.modules.get(src.module)?.manifest.connections?.[src.connection];
  return conn?.tools.write.includes(src.summon.react) === true;
}

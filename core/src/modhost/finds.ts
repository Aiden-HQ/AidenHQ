import { HostFns } from "@aidenhq/core-sdk";
import { z } from "zod";
import { TaskId, type WorkspaceId } from "../kinds/index.ts";
import { answerOf } from "../work/index.ts";
import type { Store } from "../store/index.ts";
import { echoOf, wholeId } from "../writes/index.ts";
import { pointEntries } from "./declarations.ts";
import type { Registry } from "./registry.ts";
import { HostRefused, type HostFn } from "./workers.ts";
import { OPEN_TASK } from "../kinds/index.ts";

// Lookups a module needs: the entries of its own points, the team directory, which task made the thing its source's news
// is about (Primer's comment on a document an agent published), and the tasks a marker or filing names. Never an
// argument or a vendor's answer.

const Found = HostFns["writes.found"].args;
const Echo = HostFns["writes.echo"].args;
type Hit = { task: string; agent: string; open: boolean } | null;
const PAGE = 100;
const Directory = HostFns["agents.directory"].args;
const Find = HostFns["tasks.find"].args;
const FilingsOut = z.array(z.object({ key: z.string(), filer: z.string(), role: z.enum(["owner", "evidence"]), evidence: z.record(z.string(), z.unknown()).nullable().optional() }));
type FoundTask = { task: string; number: number; title: string; status: string; assignee: string | null; assignee_module: string | null; assignee_template: string | null; labels: string[]; filings: z.infer<typeof FilingsOut>; created_at: string };

export function findFns(d: { store: Store; ws: WorkspaceId; registry: Pick<Registry, "modules"> }): Record<string, HostFn> {
  const declared = (m: { manifest: { connections?: Record<string, unknown> | undefined } }) => Object.keys(m.manifest.connections ?? {}).length > 0;
  return {
    // The entries other modules contribute to one of the calling module's own points.
    "points.read": {
      db: true,
      args: HostFns["points.read"].args,
      declared: (m) => m.manifest.points !== undefined,
      run: async (call, a) => {
        const { point } = HostFns["points.read"].args.parse(a);
        if (!call.module.manifest.points || !Object.hasOwn(call.module.manifest.points, point)) throw new HostRefused(`point ${point} is not declared by module ${call.module.name}`);
        return d.store.tx((tx) => pointEntries(tx, d.ws, call.module, point));
      },
    },
    // The workspace's team directory, for module code that routes work: each agent's key, name, description and whether
    // it is enabled, with the asked connections whose events it may read. A connection with a declared source is read
    // through that source's designated read tools; one without, through any of its read tools.
    "agents.directory": {
      db: true,
      args: Directory,
      declared: (m) => m.manifest.agents !== undefined || m.manifest.calls !== undefined,
      run: async (_call, a) => {
        const { connections } = Directory.parse(a);
        const designated = (c: string): string[] | null => {
          const owner = [...d.registry.modules.values()].find((x) => x.manifest.connections?.[c]);
          const entries = Object.values(owner?.manifest.sources ?? {}).filter((e) => e.connection === c);
          return entries.length ? entries.flatMap((e) => e.reads) : null;
        };
        const { rows } = await d.store.pool.query(
          `select a.key, a.name, a.description, a.enabled, coalesce(array_agg(distinct g.connection || '.' || g.tool) filter (where g.tool is not null and t.access = 'read' and t.drift is null), '{}') as reads
           from core.agents a left join core.grants g on g.workspace_id = a.workspace_id and g.agent_id = a.id and g.connection = any($2)
           left join core.tools t on t.workspace_id = g.workspace_id and t.connection = g.connection and t.tool = g.tool
           where a.workspace_id = $1 group by a.workspace_id, a.id order by a.key`,
          [d.ws, connections],
        );
        const Agent = z.object({ key: z.string(), name: z.string(), description: z.string(), enabled: z.boolean(), reads: z.array(z.string()) });
        return rows.map((r) => {
          const x = Agent.parse(r);
          const may = connections.filter((c) => {
            const held = x.reads.filter((t) => t.startsWith(`${c}.`)).map((t) => t.slice(c.length + 1));
            const des = designated(c);
            return des === null ? held.length > 0 : held.some((t) => des.includes(t));
          });
          return { key: x.key, name: x.name, description: x.description, enabled: x.enabled, reads: may };
        });
      },
    },
    // The task of the earliest delivered write of the module's own connections, by one of `tools`, whose vendor answer holds `contains` as a whole id
    // (an id the vendor made for it, not a part of a longer one): who published the document, who made the thread.
    "writes.found": {
      db: true,
      args: Found,
      declared,
      async run(call, args): Promise<Hit> {
        const a = Found.parse(args);
        const own = Object.keys(call.module.manifest.connections ?? {});
        const { rows } = await d.store.pool.query(
          `select w.task_id, g.key, ${OPEN_TASK("t")} and t.assignee_agent_id = w.agent_id as open
             from core.writes w join core.tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id
             join core.agents g on g.workspace_id = w.workspace_id and g.id = w.agent_id
            where w.workspace_id = $1 and w.connection = any($2) and w.tool = any($3) and w.state = 'delivered' and w.outcome::text ~ $4
            order by w.updated_at limit 1`,
          [d.ws, own, a.tools, wholeId(a.contains)],
        );
        const r = rows[0];
        return r ? { task: String(r.task_id), agent: String(r.key), open: r.open === true } : null;
      },
    },
    // Whether a write of the module's own connections by one of `tools` is being sent (claimed, the vendor not yet answered: a write not yet claimed cannot have an echo) whose request names
    // `contains`: its answer, and the id in it, are not recorded yet, so an event about it cannot yet be told from someone else's.
    "writes.pending": {
      db: true,
      args: HostFns["writes.pending"].args,
      declared,
      async run(call, args): Promise<boolean> {
        const a = HostFns["writes.pending"].args.parse(args);
        const own = Object.keys(call.module.manifest.connections ?? {});
        const { rows } = await d.store.pool.query(
          "select 1 from core.writes w where w.workspace_id = $1 and w.connection = any($2) and w.tool = any($3) and w.state = 'sending' and strpos(w.args::text, $4) > 0 limit 1",
          [d.ws, own, a.tools, a.contains],
        );
        return rows.length > 0;
      },
    },
    // Whether a write of the module's own connections by one of `tools` whose request names `contains` is in an unknown state:
    // the vendor may or may not have acted, so an event or retry cannot be told from its effect.
    "writes.unknown": {
      db: true,
      args: HostFns["writes.unknown"].args,
      declared,
      async run(call, args): Promise<boolean> {
        const a = HostFns["writes.unknown"].args.parse(args);
        const own = Object.keys(call.module.manifest.connections ?? {});
        const { rows } = await d.store.pool.query(
          "select 1 from core.writes w where w.workspace_id = $1 and w.connection = any($2) and w.tool = any($3) and w.state = 'unknown' and strpos(w.args::text, $4) > 0 limit 1",
          [d.ws, own, a.tools, a.contains],
        );
        return rows.length > 0;
      },
    },
    // Whether text the module's source reports at `target` is the echo of one of its own connections' writes (N16): `own` once
    // that write's answer names the target and its text matches, `pending` while a write with that text is still being sent.
    "writes.echo": {
      db: true,
      args: Echo,
      declared,
      async run(call, args): Promise<{ echo: "own" | "pending" | "none"; task?: string }> {
        const a = Echo.parse(args);
        const e = await echoOf(d.store, d.ws, Object.keys(call.module.manifest.connections ?? {}), a.target, a.text);
        return e.kind === "own" && e.task ? { echo: "own", task: e.task } : { echo: e.kind };
      },
    },
    // The newest answer of a task the calling module filed; null for anyone else's.
    "tasks.answer": {
      db: true,
      args: HostFns["tasks.answer"].args,
      declared: () => true,
      run: (call, args) => d.store.tx((tx) => answerOf(tx, d.ws, call.module.name, TaskId.parse(HostFns["tasks.answer"].args.parse(args).task))),
    },
    // Tasks by their markers and filings (C4), newest first, a page at a time: by filing `keys`, by plain `markers` (a
    // conversation), by `task` id, by `number`, by `label` (open only), by an obligation's `counterparty` address (open only), or every
    // open one the owner holds (`owner_open`; never a chat or a routine's own task). Each comes with
    // its status, assignee (an agent's key, or "owner") with the assignee's module and template, labels and filings with their evidence
    // (origin, counterparty, due), for every module alike.
    "tasks.find": {
      db: true,
      args: Find,
      declared: () => true,
      async run(_call, args): Promise<{ tasks: FoundTask[]; next?: string }> {
        const a = Find.parse(args);
        const after = a.after === undefined ? null : a.after;
        const { rows } = await d.store.pool.query(
          `select t.id, t.number, t.title, t.status, t.labels, t.created_at, g.key as agent, g.module as assignee_module, g.template as assignee_template, t.assignee_user_id is not null as owner,
             coalesce((select jsonb_agg(jsonb_build_object('key', m.marker, 'filer', m.filer, 'role', m.role, 'evidence', m.evidence) order by m.marker)
               from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.filer is not null), '[]'::jsonb) as filings
           from core.tasks t left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
           where t.workspace_id = $1 and ($7::bigint is null or t.number < $7)
             and case
               when $2::text[] is not null then exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($2) and m.filer is not null)
               when $3::text[] is not null then exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($3))
               when $4::uuid is not null then t.id = $4
               when $8::bigint is not null then t.number = $8
               when $9::boolean then ${OPEN_TASK("t")} and t.schedule_id is null and t.chat_agent is null and exists (select 1 from core.users u where u.workspace_id = t.workspace_id and u.id = t.assignee_user_id and u.role = 'owner')
               when $5::text is not null then $5 = any(t.labels) and ${OPEN_TASK("t")}
               else ${OPEN_TASK("t")} and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.filer is not null and m.evidence->'counterparty'->>'address' = $6)
             end
           order by t.number desc limit ${PAGE + 1}`,
          [d.ws, a.keys ?? null, a.markers ?? null, a.task ?? null, a.label ?? null, a.counterparty ?? null, after, a.number === undefined ? null : String(a.number), a.owner_open === true],
        );
        const page = rows.slice(0, PAGE).map((r): FoundTask => ({
          task: String(r.id),
          number: Number(r.number),
          title: String(r.title),
          status: String(r.status),
          assignee: typeof r.agent === "string" ? r.agent : r.owner === true ? "owner" : null,
          assignee_module: typeof r.assignee_module === "string" ? r.assignee_module : null,
          assignee_template: typeof r.assignee_template === "string" ? r.assignee_template : null,
          labels: Array.isArray(r.labels) ? r.labels.map(String) : [],
          filings: FilingsOut.parse(r.filings),
          created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        }));
        const last = page.at(-1);
        return rows.length > PAGE && last ? { tasks: page, next: String(last.number) } : { tasks: page };
      },
    },
  };
}

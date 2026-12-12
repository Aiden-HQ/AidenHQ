import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { echoOf, wholeId } from "../writes/index.ts";
import { pointEntries } from "./declarations.ts";
import type { Registry } from "./registry.ts";
import { HostRefused, type HostFn } from "./workers.ts";
import { OPEN_TASK } from "../kinds/index.ts";

// Lookups a module needs: the entries of its own points, the team directory, which task made the thing its source's news
// is about (Primer's comment on a document an agent published), and the tasks a marker or filing names. Never an
// argument or a vendor's answer.

const Found = z.strictObject({ tools: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/)).min(1).max(10), contains: z.string().regex(/^[\w:.-]{1,200}$/) });
const Echo = z.strictObject({ target: z.string().regex(/^[\w:.-]{1,200}$/), text: z.string().min(1).max(262_144) });
type Hit = { task: string; agent: string; open: boolean } | null;
const PAGE = 100;
const Directory = z.object({ connections: z.array(z.string().min(1)).max(50).default([]) });
const Strs = z.array(z.string().min(1).max(500)).min(1).max(100);
const Find = z
  .strictObject({ keys: Strs.optional(), markers: Strs.optional(), task: z.uuid().optional(), label: z.string().min(1).max(60).optional(), counterparty: z.string().min(1).max(500).optional(), after: z.string().regex(/^\d+$/).optional() })
  .refine((a) => [a.keys, a.markers, a.task, a.label, a.counterparty].filter((x) => x !== undefined).length === 1, "name one of keys, markers, task, label or counterparty");
const FilingsOut = z.array(z.object({ key: z.string(), filer: z.string(), role: z.enum(["owner", "evidence"]), evidence: z.record(z.string(), z.unknown()).nullable().optional() }));
type FoundTask = { task: string; number: number; title: string; status: string; assignee: string | null; labels: string[]; filings: z.infer<typeof FilingsOut>; created_at: string };

export function findFns(d: { store: Store; ws: WorkspaceId; registry: Pick<Registry, "modules"> }): Record<string, HostFn> {
  const declared = (m: { manifest: { connections?: Record<string, unknown> | undefined } }) => Object.keys(m.manifest.connections ?? {}).length > 0;
  return {
    // The entries other modules contribute to one of the calling module's own points.
    "points.read": {
      db: true,
      args: z.object({ point: z.string() }),
      declared: (m) => m.manifest.points !== undefined,
      run: async (call, a) => {
        const { point } = z.object({ point: z.string() }).parse(a);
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
      args: Found,
      declared,
      async run(call, args): Promise<boolean> {
        const a = Found.parse(args);
        const own = Object.keys(call.module.manifest.connections ?? {});
        const { rows } = await d.store.pool.query(
          "select 1 from core.writes w where w.workspace_id = $1 and w.connection = any($2) and w.tool = any($3) and w.state = 'sending' and strpos(w.args::text, $4) > 0 limit 1",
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
    // Tasks by their markers and filings (C4), newest first, a page at a time: by filing `keys`, by plain `markers` (a
    // conversation), by `task` id, by `label` (open only), or by an obligation's `counterparty` address (open only). Each comes with
    // its status, assignee (an agent's key, or "owner"), labels and filings; a filing's evidence (origin, counterparty, due) is
    // told only to an official or local module, and a third-party module finds only tasks it filed.
    "tasks.find": {
      db: true,
      args: Find,
      declared: () => true,
      async run(call, args): Promise<{ tasks: FoundTask[]; next?: string }> {
        const a = Find.parse(args);
        const evidence = call.module.tier !== "third-party";
        // A counterparty search matches on evidence, so it is evidence too.
        if (a.counterparty !== undefined && !evidence) throw new Error("tasks.find: a counterparty search is for official and local modules");
        // A third-party module sees only the tasks it filed, and only its own filings on them.
        const only = evidence ? null : call.module.name;
        const after = a.after === undefined ? null : a.after;
        const { rows } = await d.store.pool.query(
          `select t.id, t.number, t.title, t.status, t.labels, t.created_at, g.key as agent, t.assignee_user_id is not null as owner,
             coalesce((select jsonb_agg(jsonb_build_object('key', m.marker, 'filer', m.filer, 'role', m.role, 'evidence', case when $8 then m.evidence end) order by m.marker)
               from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.filer is not null and ($9::text is null or m.filer = $9)), '[]'::jsonb) as filings
           from core.tasks t left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
           where t.workspace_id = $1 and ($7::bigint is null or t.number < $7)
             and ($9::text is null or exists (select 1 from core.task_markers o where o.workspace_id = t.workspace_id and o.task_id = t.id and o.filer = $9))
             and case
               when $2::text[] is not null then exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($2) and m.filer is not null)
               when $3::text[] is not null then exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($3))
               when $4::uuid is not null then t.id = $4
               when $5::text is not null then $5 = any(t.labels) and ${OPEN_TASK("t")}
               else ${OPEN_TASK("t")} and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.filer is not null and m.evidence->'counterparty'->>'address' = $6)
             end
           order by t.number desc limit ${PAGE + 1}`,
          [d.ws, a.keys ?? null, a.markers ?? null, a.task ?? null, a.label ?? null, a.counterparty ?? null, after, evidence, only],
        );
        const page = rows.slice(0, PAGE).map((r): FoundTask => ({
          task: String(r.id),
          number: Number(r.number),
          title: String(r.title),
          status: String(r.status),
          assignee: typeof r.agent === "string" ? r.agent : r.owner === true ? "owner" : null,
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

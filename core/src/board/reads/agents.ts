import { z } from "zod";
import type { WorkspaceId } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import type { ActivityItem, AgentPage, Attention, BehindRow, GrantConnection, RosterAgent } from "../contract.ts";
import { identifier, iso, isoOrNull, Num } from "./common.ts";

const Roster = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  model: z.string(),
  reports_to: z.string().nullable(),
  enabled: z.boolean(),
  max_parallel: z.number(),
  chat_task: z.string().nullable(),
  running: Num,
  parked: Num,
  queued: Num,
  failing: Num,
  working_since: z.date().nullable(),
  last_at: z.date().nullable(),
  last_state: z.string().nullable(),
  last_why: z.string().nullable(),
});

const ROSTER = `select g.id, g.key, g.name, g.model, g.reports_to, g.enabled, g.max_parallel, g.chat_task,
    (select count(*) from core.attempts a where a.workspace_id = g.workspace_id and a.agent_id = g.id and a.state = 'running' and a.waiting is null) as running,
    (select count(*) from core.attempts a where a.workspace_id = g.workspace_id and a.agent_id = g.id and a.state = 'running' and a.waiting is not null) as parked,
    (select count(*) from core.pending p where p.workspace_id = g.workspace_id and p.agent_id = g.id and p.revision > p.acked and (p.failed_rev is null or p.revision > p.failed_rev)
       and not exists (select 1 from core.attempts a where a.workspace_id = p.workspace_id and a.id = p.live_run and a.state = 'running')) as queued,
    (select count(*) from core.pending p where p.workspace_id = g.workspace_id and p.agent_id = g.id and p.failed_rev is not null and p.live_run is null) as failing,
    (select min(a.started_at) from core.attempts a where a.workspace_id = g.workspace_id and a.agent_id = g.id and a.state = 'running') as working_since,
    l.at as last_at, l.state as last_state, l.why as last_why
  from core.agents g
  left join lateral (select coalesce(ended_at, started_at) as at, state, why from core.attempts a where a.workspace_id = g.workspace_id and a.agent_id = g.id order by started_at desc limit 1) l on true
  where g.workspace_id = $1`;

function stateOf(r: z.infer<typeof Roster>): RosterAgent["state"] {
  if (!r.enabled) return "paused";
  if (r.running > 0) return "working";
  if (r.failing > 0) return "failing";
  if (r.parked > 0) return "waiting";
  return r.queued > 0 ? "queued" : "idle";
}

export async function roster(tx: Tx, ws: WorkspaceId, only?: string): Promise<RosterAgent[]> {
  const { rows } = await tx.query(`${ROSTER} and ($2::text is null or g.key = $2) order by g.name`, [ws, only ?? null]);
  const sched = await tx.query("select s.id, s.agent_id, s.task_template->>'title' as title, s.paused, s.next_at from core.schedules s where s.workspace_id = $1 and s.cron is not null order by s.next_at", [ws]);
  const schedules = sched.rows.map((s) => z.object({ id: z.string(), agent_id: z.string(), title: z.string().nullable(), paused: z.boolean(), next_at: z.date() }).parse(s));
  return rows.map((x) => {
    const r = Roster.parse(x);
    const state = stateOf(r);
    return {
      id: r.id,
      key: r.key,
      name: r.name,
      model: r.model,
      reportsTo: r.reports_to,
      state,
      ...(state === "failing" && r.last_why ? { stateNote: r.last_why } : {}),
      running: r.running,
      queued: r.queued,
      workingSince: isoOrNull(r.working_since),
      maxParallel: r.max_parallel,
      schedules: schedules.filter((s) => s.agent_id === r.id).map((s) => ({ id: s.id, title: s.title ?? "", paused: s.paused, nextRunAt: s.paused ? null : iso(s.next_at) })),
      lastRunAt: isoOrNull(r.last_at),
      lastRunStatus: r.last_state,
      hasChat: r.chat_task !== null,
    };
  });
}

const Ref = z.object({ id: z.string(), number: Num, title: z.string(), key: z.string(), name: z.string() });
const taskRef = (r: z.infer<typeof Ref>) => ({ id: r.id, identifier: identifier(r.number), title: r.title });

async function behindRows(tx: Tx, ws: WorkspaceId, agent?: string): Promise<BehindRow[]> {
  const { rows } = await tx.query(
    `select s.id, s.kinds, s.sources, s.position, g.key, g.name from core.subscriptions s
       join core.agents g on g.workspace_id = s.workspace_id and g.id = s.agent_id
       where s.workspace_id = $1 and s.position < coalesce((select pruned_through from events.heads where workspace_id = $1), 0) and ($2::text is null or g.key = $2) order by s.id`,
    [ws, agent ?? null],
  );
  return rows.map((r) => {
    const s = z.object({ id: z.string(), kinds: z.array(z.string()), sources: z.array(z.string()), position: z.coerce.string(), key: z.string(), name: z.string() }).parse(r);
    return { id: s.id, agent: { key: s.key, name: s.name }, kinds: s.kinds, sources: s.sources, position: s.position };
  });
}

const IDLE_AFTER_MS = 3_600_000;
/** Failed work, open work with nothing to wake it, and subscriptions behind the log's retention. */
export async function attention(tx: Tx, ws: WorkspaceId, now: Date): Promise<Attention> {
  const failed = await tx.query(
    `select t.id, t.number, t.title, g.key, g.name, t.updated_at as since,
       (select a.why from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.state = 'failed' order by a.started_at desc limit 1) as why
     from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id join core.agents g on g.workspace_id = p.workspace_id and g.id = p.agent_id
     where p.workspace_id = $1 and p.failed_rev is not null and p.live_run is null and t.status = 'open' order by t.updated_at desc limit 50`,
    [ws],
  );
  const idle = await tx.query(
    `select t.id, t.number, t.title, g.key, g.name, t.updated_at as since from core.tasks t join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
     where t.workspace_id = $1 and t.status = 'open' and t.merged_into is null and g.enabled and t.updated_at < $2
       and not exists (select 1 from core.pending p where p.workspace_id = t.workspace_id and p.task_id = t.id and p.agent_id = t.assignee_agent_id and (p.live_run is not null or p.revision > p.acked))
       and not exists (select 1 from core.tasks c where c.workspace_id = t.workspace_id and c.parent_id = t.id and c.status in ('open', 'waiting_owner'))
     order by t.updated_at limit 50`,
    [ws, new Date(now.getTime() - IDLE_AFTER_MS)],
  );
  const Since = Ref.extend({ since: z.date() });
  return {
    failed: failed.rows.map((x) => {
      const r = Since.extend({ why: z.string().nullable() }).parse(x);
      return { task: taskRef(r), agent: { key: r.key, name: r.name }, since: iso(r.since), why: r.why ? { text: r.why, untrusted: true } : null };
    }),
    idle: idle.rows.map((x) => {
      const r = Since.parse(x);
      return { task: taskRef(r), agent: { key: r.key, name: r.name }, since: iso(r.since) };
    }),
    behind: await behindRows(tx, ws),
  };
}

type PageRest = Omit<AgentPage, "settings">;
export async function agentPageRest(tx: Tx, ws: WorkspaceId, key: string): Promise<PageRest | undefined> {
  const [profile] = await roster(tx, ws, key);
  if (!profile) return undefined;
  const { rows } = await tx.query("select handbook, rules, chat_task from core.agents where workspace_id = $1 and id = $2", [ws, profile.id]);
  const a = z.object({ handbook: z.string(), rules: z.string().nullable(), chat_task: z.string().nullable() }).parse(rows[0]);
  const tools = await tx.query(
    `select t.connection, t.tool, t.access, exists (select 1 from core.grants g where g.workspace_id = t.workspace_id and g.agent_id = $2 and g.connection = t.connection and g.tool = t.tool) as granted
     from core.tools t where t.workspace_id = $1 and t.connection in (select connection from core.grants where workspace_id = $1 and agent_id = $2) order by t.connection, t.tool`,
    [ws, profile.id],
  );
  const grants = new Map<string, GrantConnection>();
  for (const x of tools.rows) {
    const t = z.object({ connection: z.string(), tool: z.string(), access: z.enum(["read", "write", "destructive"]), granted: z.boolean() }).parse(x);
    const g = grants.get(t.connection) ?? { id: t.connection, tools: [] };
    g.tools.push({ name: t.tool, class: t.access, granted: t.granted });
    grants.set(t.connection, g);
  }
  const events = await tx.query(
    `select l.kind, l.at, t.id, t.number, t.title from events.log l left join core.tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id
     where l.workspace_id = $1 and (l.actor->>'agent' = $2 or t.assignee_agent_id::text = $2) order by l.position desc limit 30`,
    [ws, profile.id],
  );
  const activity: ActivityItem[] = events.rows.map((x) => {
    const e = z.object({ kind: z.string(), at: z.date(), id: z.string().nullable(), number: Num.nullable(), title: z.string().nullable() }).parse(x);
    return { at: iso(e.at), kind: e.kind, task: e.id && e.number !== null && e.title !== null ? { id: e.id, identifier: identifier(e.number), title: e.title } : null };
  });
  const tasks = await tx.query("select id, number, title, status, updated_at from core.tasks where workspace_id = $1 and assignee_agent_id = $2 and merged_into is null order by updated_at desc limit 20", [ws, profile.id]);
  return {
    profile,
    handbook: a.handbook,
    rules: a.rules,
    grants: [...grants.values()],
    activity,
    tasks: tasks.rows.map((x) => {
      const t = z.object({ id: z.string(), number: Num, title: z.string(), status: z.enum(["open", "waiting_owner", "done", "cancelled"]), updated_at: z.date() }).parse(x);
      return { task: { id: t.id, identifier: identifier(t.number), title: t.title }, status: t.status, updatedAt: iso(t.updated_at) };
    }),
    behind: await behindRows(tx, ws, key),
    chatTask: a.chat_task,
  };
}

/** The agent's current chat task and its earlier chats (closed chat tasks marked `chat:<key>`). */
export async function chatsOf(tx: Tx, ws: WorkspaceId, key: string): Promise<{ current: string | null; earlier: { task: { id: string; identifier: string; title: string }; open: boolean; updatedAt: string }[] } | undefined> {
  const cur = await tx.query("select chat_task from core.agents where workspace_id = $1 and key = $2", [ws, key]);
  if (!cur.rows[0]) return undefined;
  const current = z.string().nullable().parse(cur.rows[0].chat_task);
  const { rows } = await tx.query(
    `select t.id, t.number, t.title, t.status, t.updated_at from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
     where m.workspace_id = $1 and m.marker = $2 and t.id is distinct from $3::uuid order by t.updated_at desc limit 50`,
    [ws, `chat:${key}`, current],
  );
  return {
    current,
    earlier: rows.map((x) => {
      const t = z.object({ id: z.string(), number: Num, title: z.string(), status: z.string(), updated_at: z.date() }).parse(x);
      return { task: { id: t.id, identifier: identifier(t.number), title: t.title }, open: t.status === "open" || t.status === "waiting_owner", updatedAt: iso(t.updated_at) };
    }),
  };
}

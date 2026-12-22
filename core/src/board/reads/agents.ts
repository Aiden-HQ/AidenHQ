import { z } from "zod";
import { AgentId, type UserId, type WorkspaceId, AGENT_FAILED, CLOSED_TASK, FAILED, OWED } from "../../kinds/index.ts";
import type { Facts, Registry } from "../../modhost/index.ts";
import { COUNTED, isEnvelope, minCell, offerStates, savedOffers } from "../../policy/index.ts";
import { trialRuns, unarmedSql } from "../../work/index.ts";
import { zoneOr } from "../../schedule/index.ts";
import type { Tx } from "../../store/index.ts";
import type { AgentPage, AgentRun, AgentServices, Attention, BehindRow, ChatRow, GrantConnection, RosterAgent, Scorecard, TeammateCard, TeammateRow, Teammates, TeammateTrial } from "../contract.ts";
import { agentRef, identifier, iso, isoOrNull, Num, revsOf, revsSql, taskRef } from "./common.ts";
import { needs } from "./needs.ts";

// An agent's `teammate:` card, from a loaded manifest or a marketplace listing's (unchecked) one: one that doesn't parse is no teammate.
const TeammateDecl = z.object({ job: z.string().min(1), does: z.string().default(""), sample: z.string().default(""), face: z.unknown().optional(), staff: z.array(z.string()).default([]), first: z.number().int().optional() });
const FaceKit = z.record(z.string(), z.union([z.string(), z.number()]));
/** The agent's teammate card from its manifest, or null (hidden staff, or a block that doesn't parse). A face given as a
 * file has no route serving it yet: it reads as null. */
function teammateOf(decl: unknown): (TeammateCard & { does: string; first?: number }) | null {
  const t = TeammateDecl.safeParse(decl);
  if (!t.success) return null;
  const kit = FaceKit.safeParse(t.data.face);
  return { job: t.data.job, does: t.data.does, sample: t.data.sample, face: kit.success ? { kit: kit.data } : null, staff: t.data.staff, ...(t.data.first !== undefined ? { first: t.data.first } : {}) };
}
/** The `job` of an agent's teammate block, or undefined (hidden staff, or no registry). */
export const jobOf = (reg: Registry | undefined, module: string | null, key: string): string | undefined => teammateOf(declOf(reg, module, key)?.teammate)?.job;
const declOf = (reg: Registry | undefined, module: string | null, key: string) => (module ? reg?.modules.get(module)?.manifest.agents?.[key] : undefined);
const AGENT_FIELDS = ["enabled", "max_parallel", "models"] as const;
const AgentRevs = revsOf(AGENT_FIELDS);

const Roster = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  model: z.string(),
  reports_to: z.string().nullable(),
  internal: z.boolean(),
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
  module: z.string().nullable(),
  module_tier: z.string().nullable(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  /** The tasks its running attempts are on (oldest first, three at most) and the one of its latest attempt. */
  now_tasks: z.array(z.object({ id: z.string(), number: Num, title: z.string() })),
  last_task: z.object({ id: z.string(), number: Num, title: z.string() }).nullable(),
  revs: AgentRevs,
});

// What an agent's state is read from: its running and parked attempts, its queued and failing work.
const LIVE = `cross join lateral (select count(*) filter (where a.waiting is null) as running, count(*) filter (where a.waiting is not null) as parked, min(a.started_at) as working_since
    from core.attempts a where a.workspace_id = g.workspace_id and a.agent_id = g.id and a.state = 'running') live`;
const QUEUED = `(select count(*) from core.pending p where p.workspace_id = g.workspace_id and p.agent_id = g.id and ${OWED("p")}
       and not exists (select 1 from core.attempts a where a.workspace_id = p.workspace_id and a.id = p.live_run and a.state = 'running'))`;
const FAILING = `(select count(*) from core.pending p where p.workspace_id = g.workspace_id and p.agent_id = g.id and ${FAILED("p")})`;

const ROSTER = `select g.id, g.key, g.name, g.model, g.reports_to, g.internal, g.enabled, g.max_parallel, g.chat_task, g.module, g.title, g.description,
    (select m.tier from core.modules m where m.workspace_id = g.workspace_id and m.name = g.module) as module_tier,
    (select coalesce(json_agg(json_build_object('id', t.id, 'number', t.number, 'title', t.title) order by r.started_at), '[]'::json)
       from (select a.task_id, a.started_at from core.attempts a where a.workspace_id = g.workspace_id and a.agent_id = g.id and a.state = 'running' and a.waiting is null order by a.started_at limit 3) r
       join core.tasks t on t.workspace_id = g.workspace_id and t.id = r.task_id) as now_tasks,
    (select json_build_object('id', t.id, 'number', t.number, 'title', t.title) from core.tasks t where t.workspace_id = g.workspace_id and t.id = l.task_id) as last_task,
    ${revsSql("g.workspace_id", "'agent:' || g.id", AGENT_FIELDS)} as revs,
    live.running, live.parked,
    ${QUEUED} as queued,
    ${FAILING} as failing,
    live.working_since, l.at as last_at, l.state as last_state, l.why as last_why
  from core.agents g
  ${LIVE}
  left join lateral (select a.task_id, coalesce(a.ended_at, a.started_at) as at, a.state, a.why from core.attempts a where a.workspace_id = g.workspace_id and a.agent_id = g.id order by a.started_at desc limit 1) l on true
  where g.workspace_id = $1`;

const TeamState = Roster.pick({ key: true, name: true, enabled: true, running: true, parked: true, queued: true, failing: true });

/** The teammates the Home team strip shows (enabled, not internal, with a `teammate:` block in their module's manifest), with
 * their job, face and state. Hidden staff (an agent with no block) and everything without a module registry are left out. */
export async function teamStrip(tx: Tx, ws: WorkspaceId, reg: Registry | undefined): Promise<HomeTeam[]> {
  if (!reg) return [];
  const { rows } = await tx.query(`select g.key, g.name, g.enabled, g.module, live.running, live.parked, ${QUEUED} as queued, ${FAILING} as failing from core.agents g ${LIVE} where g.workspace_id = $1 and g.enabled and not g.internal order by g.name`, [ws]);
  return rows.flatMap((x) => {
    const r = TeamState.extend({ module: z.string().nullable() }).parse(x);
    const t = card(teammateOf(declOf(reg, r.module, r.key)?.teammate));
    return t ? [{ agent: agentRef(r), job: t.job, face: t.face, state: stateOf(r) }] : [];
  });
}
type HomeTeam = { agent: { key: string; name: string }; job: string; face: TeammateCard["face"]; state: RosterAgent["state"] };

function stateOf(r: Pick<z.infer<typeof Roster>, "enabled" | "running" | "failing" | "parked" | "queued">): RosterAgent["state"] {
  if (!r.enabled) return "paused";
  if (r.running > 0) return "working";
  if (r.failing > 0) return "failing";
  if (r.parked > 0) return "waiting";
  return r.queued > 0 ? "queued" : "idle";
}

/** Every agent (or the one keyed `only`) as the roster and the agent page show it; `reg` supplies teammate cards. */
export async function roster(tx: Tx, ws: WorkspaceId, only?: string, reg?: Registry): Promise<RosterAgent[]> {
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
      internal: r.internal,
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
      module: r.module,
      own: r.module_tier !== "official",
      title: r.title ?? "",
      description: r.description ?? "",
      now: r.now_tasks.map(taskRef),
      lastTask: r.last_task ? taskRef(r.last_task) : null,
      teammate: card(teammateOf(declOf(reg, r.module, r.key)?.teammate)),
      revs: r.revs,
    };
  });
}
const card = (t: ReturnType<typeof teammateOf>): TeammateCard | null => (t ? { job: t.job, sample: t.sample, face: t.face, staff: t.staff } : null);

const Ref = z.object({ id: z.string(), number: Num, title: z.string(), key: z.string(), name: z.string() });

async function behindRows(tx: Tx, ws: WorkspaceId, agent?: string): Promise<BehindRow[]> {
  const { rows } = await tx.query(
    `select s.id, s.kinds, s.sources, s.position, g.key, g.name from core.subscriptions s
       join core.agents g on g.workspace_id = s.workspace_id and g.id = s.agent_id
       where s.workspace_id = $1 and s.position < coalesce((select pruned_through from events.heads where workspace_id = $1), 0) and ($2::text is null or g.key = $2) order by s.id`,
    [ws, agent ?? null],
  );
  return rows.map((r) => {
    const s = z.object({ id: z.string(), kinds: z.array(z.string()), sources: z.array(z.string()), position: z.coerce.string(), key: z.string(), name: z.string() }).parse(r);
    return { id: s.id, agent: agentRef(s), kinds: s.kinds, sources: s.sources, position: s.position };
  });
}

/** Failed work, open work with nothing to wake it, and subscriptions behind the log's retention. */
export async function attention(tx: Tx, ws: WorkspaceId, now: Date): Promise<Attention> {
  const failed = await tx.query(
    `select t.id, t.number, t.title, g.key, g.name, t.updated_at as since,
       (select a.why from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.state = 'failed' order by a.started_at desc limit 1) as why
     from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id join core.agents g on g.workspace_id = p.workspace_id and g.id = p.agent_id
     where p.workspace_id = $1 and ${FAILED("p")} and t.status = 'open' order by t.updated_at desc limit 50`,
    [ws],
  );
  // Open work with nothing armed to move it, as the core reported it (work/unarmed.ts: one definition, one report).
  const idle = await tx.query(
    `select t.id, t.number, t.title, g.key, g.name, e.at as since
     from (${unarmedSql("$1", null, true)}) u join core.tasks t on t.workspace_id = $1 and t.id = u.task join core.agents g on g.workspace_id = t.workspace_id and g.id = u.agent
     join core.effects e on e.workspace_id = t.workspace_id and e.effect_key = 'failed:' || u.item and e.result->>'to' is distinct from 'seeded' order by e.at limit 50`,
    [ws],
  );
  const Since = Ref.extend({ since: z.date() });
  return {
    failed: failed.rows.map((x) => {
      const r = Since.extend({ why: z.string().nullable() }).parse(x);
      return { task: taskRef(r), agent: agentRef(r), since: iso(r.since), why: r.why ? { text: r.why, untrusted: true } : null };
    }),
    idle: idle.rows.map((x) => {
      const r = Since.parse(x);
      return { task: taskRef(r), agent: agentRef(r), since: iso(r.since) };
    }),
    behind: await behindRows(tx, ws),
  };
}

// A quiet routine run found nothing to do: a routine's attempt that ended done having only closed its own task. It filed
// no task, comment, write or notice, so it is left out of the agent's Activity: a routine that found nothing doesn't fill
// the list. A run that did anything, or was not a routine's, always shows. `l` is the outer row (it names the workspace).
const quietAttempt = (which: string) => `exists (
  select 1 from core.attempts q join core.tasks qt on qt.workspace_id = q.workspace_id and qt.id = q.task_id
  where q.workspace_id = l.workspace_id and ${which} and q.state = 'done'
    and (qt.schedule_id is not null or exists (select 1 from core.subscriptions s where s.workspace_id = qt.workspace_id and s.task_id = qt.id and s.routine is not null))
    and not exists (select 1 from events.log e where e.workspace_id = q.workspace_id and e.actor->>'attempt' = q.id::text and not (e.kind in ('attempt.started', 'attempt.done', 'sandbox.requested') or (e.kind in ('task.done', 'task.cancelled') and e.task_id = q.task_id)))
    and not exists (select 1 from core.comments c where c.workspace_id = q.workspace_id and c.author->>'attempt' = q.id::text)
    and not exists (select 1 from core.writes x where x.workspace_id = q.workspace_id and x.attempt_id = q.id))`;

type PageRest = Omit<AgentPage, "settings">;
/** Every need attributed to one agent: the board's SQL pages until `total` is reached, so the count and the list agree.
 * The offset moves by the page size, not by the rows returned: the board drops rows it cannot render (a card whose
 * decision is gone), and those must not shift the next window. */
async function agentNeeds(tx: Tx, who: { ws: WorkspaceId; user: UserId; now: Date }, key: string): Promise<AgentPage["needs"]> {
  const limit = 100;
  const all = await needs(tx, who.ws, who.user, who.now, { offset: 0, limit }, key);
  for (let offset = limit; offset < all.total; offset += limit) {
    const page = await needs(tx, who.ws, who.user, who.now, { offset, limit }, key);
    all.rows.push(...page.rows);
  }
  return all;
}
export async function agentPageRest(tx: Tx, ws: WorkspaceId, key: string, user: UserId, now: Date, reg?: Registry): Promise<PageRest | undefined> {
  const [profile] = await roster(tx, ws, key, reg);
  if (!profile) return undefined;
  const { rows } = await tx.query("select handbook, rules, chat_task from core.agents where workspace_id = $1 and id = $2", [ws, profile.id]);
  const a = z.object({ handbook: z.string(), rules: z.string().nullable(), chat_task: z.string().nullable() }).parse(rows[0]);
  const tools = await tx.query(
    `select t.connection, t.tool, t.access, exists (select 1 from core.grants g where g.workspace_id = t.workspace_id and g.agent_id = $2 and g.connection = t.connection and g.tool = t.tool) as granted,
       coalesce((select r.rev from core.subject_revs r where r.workspace_id = t.workspace_id and r.subject_key = 'grant:' || $2::text || ':' || t.connection), 0) as rev,
       (select sd.tools from core.grant_seeds sd where sd.workspace_id = t.workspace_id and sd.agent_id = $2 and sd.connection = t.connection) as seeded
     from core.tools t where t.workspace_id = $1 and t.grants <> 'none'
       and (t.connection in (select connection from core.grants where workspace_id = $1 and agent_id = $2) or t.connection in (select name from core.connections where workspace_id = $1 and status <> 'disabled') or not exists (select 1 from core.connections c where c.workspace_id = $1 and c.name = t.connection))
     order by t.connection, t.tool`,
    [ws, profile.id],
  );
  const grants = new Map<string, GrantConnection>();
  for (const x of tools.rows) {
    const t = z.object({ connection: z.string(), tool: z.string(), access: z.enum(["read", "write", "destructive"]), granted: z.boolean(), rev: Num, seeded: z.array(z.string()).nullable() }).parse(x);
    const g = grants.get(t.connection) ?? { id: t.connection, rev: t.rev, defaults: t.seeded, tools: [] };
    g.tools.push({ name: t.tool, class: t.access, granted: t.granted });
    grants.set(t.connection, g);
  }
  const attempts = await tx.query(
    `select l.id, l.state, l.why, l.started_at, l.ended_at, t.id as task_id, t.number, t.title,
       (select coalesce(sum(lg.usd), 0) from core.spend s join core.ledger lg on lg.workspace_id = s.workspace_id and lg.id = s.id where s.workspace_id = l.workspace_id and s.attempt_id = l.id) as usd
     from core.attempts l join core.tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id
     where l.workspace_id = $1 and l.agent_id = $2 and not ${quietAttempt("q.id = l.id")} order by l.started_at desc limit 30`,
    [ws, profile.id],
  );
  const filed = attempts.rows.length ? await tx.query("select attempt_id, id, connection, tool, state from core.writes where workspace_id = $1 and attempt_id = any($2) order by created_at", [ws, attempts.rows.map((x) => x.id)]) : { rows: [] };
  const Run = z.object({ id: z.string(), state: z.string(), why: z.string().nullable(), started_at: z.date(), ended_at: z.date().nullable(), task_id: z.string(), number: Num, title: z.string(), usd: Num });
  const Filed = z.object({ attempt_id: z.string(), id: z.string(), connection: z.string(), tool: z.string(), state: z.string() });
  const writesOf = filed.rows.map((x) => Filed.parse(x));
  const runs: AgentRun[] = attempts.rows.map((x) => {
    const r = Run.parse(x);
    return {
      id: r.id,
      task: { id: r.task_id, identifier: identifier(r.number), title: r.title },
      state: r.state,
      startedAt: iso(r.started_at),
      endedAt: isoOrNull(r.ended_at),
      durationMs: r.ended_at ? r.ended_at.getTime() - r.started_at.getTime() : null,
      usd: r.usd,
      why: r.why ? { text: r.why, untrusted: true } : null,
      writes: writesOf.filter((w) => w.attempt_id === r.id).map((w) => ({ id: w.id, connection: w.connection, tool: w.tool, state: w.state })),
    };
  });
  // The page shows live work and finished work apart: each gets its own newest 20, so recent finished tasks never push open ones off.
  const tasks = await tx.query(
    `select id, number, title, status, updated_at from (
       select id, number, title, status, updated_at, row_number() over (partition by ${CLOSED_TASK()} order by updated_at desc) as n
       from core.tasks where workspace_id = $1 and assignee_agent_id = $2 and merged_into is null and chat_agent is null
     ) x where n <= 20 order by updated_at desc`,
    [ws, profile.id],
  );
  return {
    profile,
    handbook: a.handbook,
    rules: a.rules,
    grants: [...grants.values()],
    runs,
    tasks: tasks.rows.map((x) => {
      const t = z.object({ id: z.string(), number: Num, title: z.string(), status: z.enum(["open", "waiting_owner", "done", "cancelled"]), updated_at: z.date() }).parse(x);
      return { task: taskRef(t), status: t.status, updatedAt: iso(t.updated_at) };
    }),
    needs: await agentNeeds(tx, { ws, user, now }, key),
    behind: await behindRows(tx, ws, key),
    chatTask: a.chat_task,
    services: await servicesOf(tx, ws, profile.id),
  };
}

const words = (name: string) => (name.charAt(0).toUpperCase() + name.slice(1)).replace(/_/g, " ");
/** The first sentence of a brief: what the service does, in a line (never more than 160 characters). */
const firstLine = (brief: string) => {
  const one = brief.split(/\n/)[0]?.trim() ?? "";
  const end = one.search(/[.!?](\s|$)/);
  return (end > 0 ? one.slice(0, end + 1) : one).slice(0, 160);
};
/** The agent's Services card (null: it offers nothing, or it is a team's member, whose template carries the offers). */
async function servicesOf(tx: Tx, ws: WorkspaceId, agent: string): Promise<AgentServices | null> {
  const own = await tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and template is null", [ws, agent]);
  if (!own.rowCount) return null;
  // The revision first: the rows after it are at least as new, so a save on it can only fail stale, never overwrite what the owner didn't see.
  const rev = (await tx.query("select rev from core.subject_revs where workspace_id = $1 and subject_key = 'setting:agent_offers'", [ws])).rows[0]?.rev;
  const saved = await savedOffers(tx, ws);
  const states = await offerStates(tx, ws, AgentId.parse(agent));
  if (!states.length) return null;
  return {
    rev: Number(rev ?? 0),
    saved,
    rows: states.map((s) => ({
      offer: s.name,
      title: words(s.name),
      what: firstLine(s.brief),
      ceiling: s.ceiling.to,
      on: s.now.on,
      to: s.now.to,
      caps: Object.entries(s.ceiling.uses).flatMap(([tool, cell]) => {
        const c = s.caps.get(tool);
        return c ? [{ tool, label: c.releases, ceiling: minCell(cell, c.max), cell: s.now.uses[tool] ?? "off" }] : [];
      }),
    })),
  };
}

const ChatSql = z.object({ id: z.string(), number: Num, title: z.string(), status: z.string(), updated_at: z.date(), settled_at: z.date().nullable(), conversation_url: z.string().nullable(), source: z.string().nullable() });
const CHAT_COLUMNS = "t.id, t.number, t.title, t.status, t.updated_at, t.settled_at, t.conversation_url, nullif(split_part(t.conversation, '|', 1), '') as source";

/** The agent's chats: the channel chat (`current`, on every page) and a page of its others, active before settled, newest first. Side chats are listed on their task. */
export async function chatsOf(tx: Tx, ws: WorkspaceId, key: string, page: { offset: number; limit: number }): Promise<{ current: string | null; currentRow: ChatRow | null; earlier: ChatRow[]; more: boolean } | undefined> {
  const cur = await tx.query("select id, chat_task from core.agents where workspace_id = $1 and key = $2", [ws, key]);
  if (!cur.rows[0]) return undefined;
  const current = z.string().nullable().parse(cur.rows[0].chat_task);
  const row = (x: unknown): ChatRow => {
    const t = ChatSql.parse(x);
    return { task: taskRef(t), open: t.status === "open" || t.status === "waiting_owner", settled: t.settled_at !== null, current: t.id === current, updatedAt: iso(t.updated_at), link: t.conversation_url, source: t.source };
  };
  const own = current ? await tx.query(`select ${CHAT_COLUMNS} from core.tasks t where t.workspace_id = $1 and t.id = $2`, [ws, current]) : undefined;
  const { rows } = await tx.query(
    `select ${CHAT_COLUMNS} from core.tasks t where t.workspace_id = $1 and t.chat_agent = $2 and t.aside_of is null and t.id is distinct from $3::uuid
     order by (t.settled_at is not null or ${CLOSED_TASK("t")}), t.updated_at desc, t.id offset $4 limit $5`,
    [ws, cur.rows[0].id, current, page.offset, page.limit + 1],
  );
  return { current, currentRow: own?.rows[0] ? row(own.rows[0]) : null, earlier: rows.slice(0, page.limit).map(row), more: rows.length > page.limit };
}

/** Teammate keys in Get started's order: a declared `first` rank, then by key. Undefined without a registry. */
export function teammateOrder(reg: Registry | undefined): string[] | undefined {
  if (!reg) return undefined;
  const decls = [...reg.modules.values()].flatMap((m) => Object.entries(m.manifest.agents ?? {}).flatMap(([key, a]) => {
    const t = teammateOf(a.teammate);
    return t ? [{ key, first: t.first ?? Number.MAX_SAFE_INTEGER }] : [];
  }));
  return decls.sort((a, b) => a.first - b.first || a.key.localeCompare(b.key)).map((d) => d.key);
}

/** The teammate Get started recommends: an enabled agent holding a tool on a connected source, the first in `order`
 * (teammates only, by rank), else the first by key when no registry gives an order. `ran` once it has run; `look` is its
 * first look, read as Hire reads it (`staff` names each teammate's staff by key). */
const Recommended = z.object({ key: z.string(), name: z.string(), module: z.string().nullable(), ran: z.boolean() });
export async function recommended(tx: Tx, ws: WorkspaceId, connected: string[], order?: string[], staff: ReadonlyMap<string, string[]> = new Map()): Promise<(z.infer<typeof Recommended> & { look: TeammateTrial["state"] }) | undefined> {
  // Ranked and cut to one in SQL, so the trial lookup runs for the pick alone.
  const { rows } = await tx.query(
    `select r.key, r.name, r.module, r.ran
     from (select g.id, g.key, g.name, g.module, exists (select 1 from core.attempts a where a.workspace_id = g.workspace_id and a.agent_id = g.id) as ran from core.agents g
       where g.workspace_id = $1 and g.enabled and exists (select 1 from core.grants x where x.workspace_id = g.workspace_id and x.agent_id = g.id and x.connection = any($2))
         and ($3::text[] is null or g.key = any($3))
       order by array_position($3::text[], g.key), g.key limit 1) r`,
    [ws, connected, order ?? null],
  );
  const r = rows[0] ? Recommended.parse(rows[0]) : undefined;
  return r && { ...r, look: r.module ? (await trialOf(tx, ws, [r.key, ...(staff.get(r.key) ?? [])], r.module)).state : "none" };
}

/**
 * A teammate's first look: the latest run of each trial routine of its agents (any running is running; any that did not
 * finish is failed), and the tasks its agents' trial runs filed. One reading for Hire and Home.
 */
export async function trialOf(tx: Tx, ws: WorkspaceId, keys: string[], module: string): Promise<TeammateTrial> {
  const agents = (await tx.query("select id from core.agents where workspace_id = $1 and key = any($2)", [ws, keys])).rows.map((r) => AgentId.parse(r.id));
  const { latest, tasks } = await trialRuns(tx, ws, module, agents);
  if (!latest.length) return { state: "none", found: [] };
  const state = latest.some((r) => r.state === "running") ? "running" : latest.every((r) => r.state === "done") ? "done" : "failed";
  const found = (
    await tx.query(
      `select t.number, t.title from core.tasks t where t.workspace_id = $1 and t.merged_into is null and t.created_by->>'kind' = 'agent'
         and t.created_by->>'attempt' in (select a.id from core.attempts a where a.workspace_id = $1 and a.task_id = any($2::uuid[])) order by t.created_at desc limit 5`,
      [ws, tasks],
    )
  ).rows.map((r) => z.object({ number: Num, title: z.string() }).parse(r));
  return { state, found: found.map((f) => ({ identifier: identifier(f.number), title: f.title })) };
}

const TIER_ORDER = { official: 0, local: 1, "third-party": 2 } as const;
/** Every teammate the loaded modules declare, official first; `first` follows Get started's recommendation. */
/** Each teammate's staff by key, from the loaded modules' manifests. */
export function teammateStaff(reg: Registry | undefined): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of reg?.modules.values() ?? []) {
    for (const [key, a] of Object.entries(m.manifest.agents ?? {})) {
      const t = teammateOf(a.teammate);
      if (t) out.set(key, t.staff);
    }
  }
  return out;
}

export async function teammates(tx: Tx, ws: WorkspaceId, reg: Registry | undefined, shipped: readonly Facts[] = []): Promise<Teammates> {
  if (!reg) return { rows: [], first: null };
  const agents = await tx.query("select key, enabled, module from core.agents where workspace_id = $1", [ws]);
  const live = new Map(agents.rows.map((x) => z.object({ key: z.string(), enabled: z.boolean(), module: z.string().nullable() }).parse(x)).map((a) => [a.key, a]));
  const conns = (await tx.query("select name, module, status from core.connections where workspace_id = $1 order by name", [ws])).rows.map((x) => z.object({ name: z.string(), module: z.string(), status: z.string() }).parse(x));
  const mods = [...reg.modules.values()].sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || a.name.localeCompare(b.name));
  const rows: TeammateRow[] = mods.flatMap((m) =>
    Object.entries(m.manifest.agents ?? {}).flatMap(([key, a]) => {
      const t = teammateOf(a.teammate);
      if (!t) return [];
      const g = live.get(key);
      // Its own module's connections and those of the modules it requires, still to connect: what setup walks through.
      const needs = new Set([m.name, ...(m.manifest.requires ?? [])]);
      const connections = conns.filter((c) => needs.has(c.module) && c.status !== "connected").map((c) => c.name);
      return [{ ref: `${m.name}:${key}`, key, name: a.name, job: t.job, does: t.does, sample: t.sample, module: m.name, onTeam: Boolean(g?.enabled && g.module === m.name), connections, face: t.face, staff: t.staff }];
    }),
  );
  // A shipped module that is off isn't loaded, so its manifest facts stand in: the owner sees who it would add before turning it on.
  const connected = new Set(conns.filter((c) => c.status === "connected").map((c) => c.name));
  const offRows: TeammateRow[] = shipped.filter((f) => !reg.modules.has(f.name)).flatMap((f) =>
    f.agents.flatMap((a) => {
      const t = teammateOf(a.teammate);
      // Its own module's connections and those of the modules it requires, as for a loaded teammate: the ones still to connect.
      const mods = new Set([f.name, ...f.requires]);
      const names = new Set([...conns.filter((c) => mods.has(c.module)).map((c) => c.name), ...shipped.filter((s) => mods.has(s.name)).flatMap((s) => s.connections)]);
      return t ? [{ ref: `${f.name}:${a.key}`, key: a.key, name: a.name, job: t.job, does: t.does, sample: t.sample, module: f.name, onTeam: false, connections: [...names].filter((c) => !connected.has(c)).sort(), face: t.face, staff: t.staff }] : [];
    }),
  );
  rows.push(...offRows);
  const pick = await recommended(tx, ws, [...connected], teammateOrder(reg), teammateStaff(reg));
  return { rows, first: rows.find((r) => r.key === pick?.key)?.ref ?? null };
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** One agent's last 7 days in the owner's zone against the 7 before: tasks done (when their latest `task.done` event
 * landed), cards filed and rejected, failed runs, and its spend. */
export async function scorecard(tx: Tx, ws: WorkspaceId, agent: AgentId, o: { now: Date; tz: string }): Promise<Scorecard> {
  await tx.query("select set_config('timezone', $1, true)", [zoneOr(o.tz)]);
  const day = z.object({ today: z.string(), from: z.date() }).parse((await tx.query("select ($1::timestamptz)::date::text as today, (($1::timestamptz)::date - 6)::timestamptz as from", [o.now])).rows[0]);
  const week = addDays(day.today, -6);
  const prior = addDays(day.today, -13);
  const done = (
    await tx.query(
      `select t.id, t.number, t.title, max(l.at)::date::text as day from events.log l join core.tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id
       where l.workspace_id = $1 and l.kind = 'task.done' and l.at >= $3::date::timestamptz and t.assignee_agent_id = $2 and t.status = 'done' and t.merged_into is null
       group by t.id, t.number, t.title order by max(l.at) desc`,
      [ws, agent, prior],
    )
  ).rows.map((x) => z.object({ id: z.string(), number: Num, title: z.string(), day: z.string() }).parse(x));
  const cards = (
    await tx.query(
      "select d.state, x.created_at::date::text as day from core.decisions d join core.writes x on x.workspace_id = d.workspace_id and x.id = d.write_id where d.workspace_id = $1 and x.agent_id = $2 and x.created_at::date >= $3::date",
      [ws, agent, prior],
    )
  ).rows.map((x) => z.object({ state: z.string(), day: z.string() }).parse(x));
  const failed = Num.parse((await tx.query(`select count(*) as n from core.attempts where workspace_id = $1 and agent_id = $2 and ${AGENT_FAILED()} and started_at::date >= $3::date`, [ws, agent, week])).rows[0]?.n);
  const spend = (
    await tx.query(
      `select s.at::date::text as day, coalesce(sum(${COUNTED}), 0) as usd, bool_and(s.status = 'settled' and (s.reserved_usd = 0 or s.cost_usd <> s.reserved_usd)) as billed from core.spend s join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
       where s.workspace_id = $1 and a.agent_id = $2 and s.at::date >= $3::date and s.status <> 'reserved' and not ${isEnvelope("s")} group by 1`,
      [ws, agent, prior],
    )
  ).rows.map((x) => z.object({ day: z.string(), usd: Num, billed: z.boolean() }).parse(x));
  const inWeek = (d: string) => d >= week;
  const usd = (keep: (d: string) => boolean) => spend.filter((s) => keep(s.day)).reduce((n, s) => n + s.usd, 0);
  const thisWeek = done.filter((t) => inWeek(t.day));
  const weekUsd = usd(inWeek);
  const weekCards = cards.filter((c) => inWeek(c.day));
  return {
    window: { from: iso(day.from), days: 7 },
    done: { count: thisWeek.length, prior: done.length - thisWeek.length, tasks: thisWeek.slice(0, 20).map(taskRef) },
    approvals: { filed: weekCards.length, rejected: weekCards.filter((c) => c.state === "rejected").length, priorRejected: cards.filter((c) => !inWeek(c.day) && c.state === "rejected").length },
    runsFailed: failed,
    cost: { usd: weekUsd, prior: usd((d) => !inWeek(d)), perDone: thisWeek.length ? weekUsd / thisWeek.length : null, billed: spend.filter((s) => inWeek(s.day)).every((s) => s.billed) },
    daily: Array.from({ length: 7 }, (_, k) => {
      const d = addDays(week, k);
      return { day: d, done: thisWeek.filter((t) => t.day === d).length, costUsd: usd((x) => x === d) };
    }),
  };
}

const AccessRow = z.object({ agent: z.string(), tool: z.string().nullable(), access: z.enum(["read", "write", "destructive"]).nullable(), granted: z.boolean(), rev: Num });
/** One connection's tools as each agent holds them, on each grant subject's revision: an added connection's one read of who uses it. */
export async function connectionAccess(tx: Tx, ws: WorkspaceId, connection: string, reg?: Registry) {
  const agents = await roster(tx, ws, undefined, reg);
  // Every agent has a row (a connection with no tool on still carries the agent's revision), each tool of it one more.
  const { rows } = await tx.query(
    `select g.id as agent, t.tool, t.access, coalesce(exists (select 1 from core.grants x where x.workspace_id = g.workspace_id and x.agent_id = g.id and x.connection = $2 and x.tool = t.tool), false) as granted,
       coalesce((select r.rev from core.subject_revs r where r.workspace_id = g.workspace_id and r.subject_key = 'grant:' || g.id::text || ':' || $2), 0) as rev
     from core.agents g left join core.tools t on t.workspace_id = g.workspace_id and t.connection = $2 and t.grants <> 'none' where g.workspace_id = $1 order by t.tool`,
    [ws, connection],
  );
  const byAgent = new Map<string, { rev: number; tools: { name: string; class: "read" | "write" | "destructive"; granted: boolean }[] }>();
  for (const x of rows) {
    const r = AccessRow.parse(x);
    const held = byAgent.get(r.agent) ?? { rev: r.rev, tools: [] };
    if (r.tool !== null && r.access !== null) held.tools.push({ name: r.tool, class: r.access, granted: r.granted });
    byAgent.set(r.agent, held);
  }
  return { agents: agents.map((a) => ({ id: a.id, key: a.key, name: a.name, job: a.teammate?.job ?? null, rev: byAgent.get(a.id)?.rev ?? 0, tools: byAgent.get(a.id)?.tools ?? [] })) };
}

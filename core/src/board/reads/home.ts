import { z } from "zod";
import { NEEDS_REPLY } from "../../../sdk/src/state-names.ts";
import { type UserId, type WorkspaceId, CLOSED_TASK, OPEN_TASK } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import type { StatusFacts } from "../ports.ts";
import type { Registry } from "../../modhost/index.ts";
import type { GetStarted, Home, Question, SinceItem, Today, TodayRead, Waiting } from "../contract.ts";
import { recommended, teamStrip } from "./agents.ts";
import { Day, identifier, iso, modelPauseOf, Num, PER_CARD, taskRef } from "./common.ts";
import { awake, needs } from "./needs.ts";


async function waiting(tx: Tx, ws: WorkspaceId, user: UserId, now: Date): Promise<Home["waiting"]> {
  const { rows } = await tx.query(
    `select t.id, t.number, t.title, t.created_at, t.updated_at, count(*) over () as total from core.tasks t
     where t.workspace_id = $1 and t.assignee_user_id = $2 and t.status = 'open' and 'waiting-on' = any(t.labels) and t.merged_into is null and ${awake("'task:' || t.id")}
     order by t.updated_at asc limit ${PER_CARD}`,
    [ws, user, now],
  );
  const list: Waiting[] = [];
  let total = 0;
  for (const x of rows) {
    const r = z.object({ id: z.string(), number: Num, title: z.string(), created_at: z.date(), updated_at: z.date(), total: Num }).parse(x);
    total = r.total;
    list.push({ id: r.id, task: taskRef(r), ageDays: Math.floor((now.getTime() - r.created_at.getTime()) / Day), quietDays: Math.floor((now.getTime() - r.updated_at.getTime()) / Day) });
  }
  return { total, rows: list };
}

const DIGEST = { "task.done": "done", "task.cancelled": "closed", "notice.owner": "fyi" } as const;

// "Since you last looked": the digest events after the user's seen position. A window that starts before what the log
// still holds is clamped to the retention watermark, and no count is claimed for it.
async function since(tx: Tx, ws: WorkspaceId, user: UserId): Promise<Home["since"]> {
  const kinds = Object.keys(DIGEST);
  const seen = await tx.query("select position from core.user_seen where workspace_id = $1 and user_id = $2", [ws, user]);
  const head = await tx.query("select position, pruned_through from events.heads where workspace_id = $1", [ws]);
  const after = z.coerce.bigint().catch(0n).parse(seen.rows[0]?.position ?? 0);
  const h = z.object({ position: z.coerce.string(), pruned_through: z.coerce.string() }).catch({ position: "0", pruned_through: "0" }).parse(head.rows[0]);
  const clamped = after < BigInt(h.pruned_through);
  const from = clamped ? h.pruned_through : after.toString();
  const { rows } = await tx.query(
    `select l.kind, l.at, l.actor, l.body->>'text' as note, t.id, t.number, t.title, g.key, g.name, count(*) over () as total,
       (l.actor->>'kind' = 'agent' and t.assignee_user_id is not null and ${CLOSED_TASK("t")}
         and not exists (select 1 from events.log n where n.workspace_id = l.workspace_id and n.task_id = l.task_id and n.position > l.position
           and n.kind in ('task.done', 'task.cancelled', 'task.reopened'))) as reopen
     from events.log l left join core.tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id
       left join core.agents g on g.workspace_id = l.workspace_id and g.id::text = l.actor->>'agent'
     where l.workspace_id = $1 and l.position > $2 and l.kind = any($3)
       and not exists (select 1 from core.agents ia where ia.workspace_id = t.workspace_id and ia.id = t.assignee_agent_id and ia.internal)
     order by l.position desc limit 30`,
    [ws, from, kinds],
  );
  let total = 0;
  const items: SinceItem[] = [];
  for (const x of rows) {
    const r = z.object({ kind: z.string(), at: z.date(), note: z.string().nullable(), id: z.string().nullable(), number: Num.nullable(), title: z.string().nullable(), key: z.string().nullable(), name: z.string().nullable(), total: Num, reopen: z.boolean().nullable() }).parse(x);
    total = r.total;
    const kind = r.kind === "task.done" || r.kind === "task.cancelled" || r.kind === "notice.owner" ? DIGEST[r.kind] : "fyi";
    // An FYI carries its notice's own text, which an agent or module wrote; otherwise the task's title says what happened.
    const text = kind === "fyi" && r.note ? { text: r.note, untrusted: true } : { text: r.title ?? "", untrusted: false };
    items.push({ text, at: iso(r.at), task: r.id && r.number !== null && r.title !== null ? { id: r.id, identifier: identifier(r.number), title: r.title } : null, agent: r.key && r.name ? { key: r.key, name: r.name } : null, kind, ...(kind !== "fyi" && r.reopen ? { reopen: true as const } : {}) });
  }
  return { position: h.position, from, clamped, total: clamped ? null : total, items };
}

/** The connections Intake reads mail from, as their modules declare them. */
const mailSources = (reg: Registry | undefined) => [...(reg?.modules.values() ?? [])].flatMap((m) => Object.entries(m.manifest.contributes ?? {}).filter(([k]) => k.startsWith("intake.sources")).flatMap(([, rows]) => rows.flatMap((r) => (r.label === "Email" && typeof r.connection === "string" ? [r.connection] : []))));

async function getStarted(tx: Tx, ws: WorkspaceId, user: UserId, f: StatusFacts, order: string[] | undefined, staff: ReadonlyMap<string, string[]> | undefined, mail: string[]): Promise<GetStarted> {
  // Its step is the first job, which reads mail: done once a mail source is connected (where any module has one) and either
  // that chat was answered or the recommended teammate has run.
  const t = await recommended(tx, ws, f.connected, order, staff);
  const mailOn = mail.length === 0 || mail.some((c) => f.connected.includes(c));
  const mine = (await tx.query("select skipped, tips_hidden, tips_dismissed from core.get_started where workspace_id = $1 and user_id = $2", [ws, user])).rows[0];
  const skipped = new Set(z.array(z.string()).catch([]).parse(mine?.skipped));
  const state = (done: boolean, id: string) => (done ? ("done" as const) : skipped.has(id) ? ("skipped" as const) : ("todo" as const));
  const asked = t !== undefined && (await tx.query("select 1 from core.tasks k join core.attempts a on a.workspace_id = k.workspace_id and a.task_id = k.id where k.workspace_id = $1 and k.chat_agent is not null and k.title = $2 and k.created_by->>'kind' in ('user', 'connector') and a.state = 'done' limit 1", [ws, NEEDS_REPLY])).rows.length > 0;
  const steps = [
    { id: "model" as const, state: f.model.ready ? ("done" as const) : ("todo" as const) },
    { id: "teammate" as const, state: state(mailOn && (t?.ran === true || asked), "teammate") },
    { id: "reach" as const, state: state(f.reach.set, "reach") },
  ];
  const finished = (await tx.query("select onboarded_at is not null as done from core.workspaces where id = $1", [ws])).rows[0]?.done === true;
  // A live run sleeping off a provider plan limit is the one truth for a quota pause (the same wait record a chat reads); it
  // overrides the connection rows, which only say ready or not-connected. Home then says so until the cause is fixed.
  const { rows: waits } = await tx.query("select waiting from core.attempts where workspace_id = $1 and state = 'running' and waiting->'pause'->>'kind' = 'model'", [ws]);
  const paused = waits.some((w) => modelPauseOf(w.waiting)?.state === "quota");
  const model = paused ? { ...f.model, state: "quota" as const } : f.model;
  return { phase: finished ? "done" : "open", steps, model, teammate: t ? { key: t.key, name: t.name, look: t.look } : null, reach: f.reach, represent: (await tx.query("select value from core.settings where workspace_id = $1 and key = 'represent'", [ws])).rows[0]?.value === "on", tips: { hidden: mine?.tips_hidden === true, dismissed: z.array(z.string()).catch([]).parse(mine?.tips_dismissed) } };
}

// Today's brief: the newest open task carrying the board's `daily-brief` label (marking it read closes it).
async function brief(tx: Tx, ws: WorkspaceId): Promise<Home["brief"]> {
  const { rows } = await tx.query(`select id, number from core.tasks where workspace_id = $1 and 'daily-brief' = any(labels) and ${OPEN_TASK()} and merged_into is null order by created_at desc limit 1`, [ws]);
  const r = z.object({ id: z.string(), number: Num }).safeParse(rows[0]);
  return r.success ? { task: r.data.id, identifier: identifier(r.data.number) } : undefined;
}

type HomeIn = { ws: WorkspaceId; user: UserId; now: Date; status?: StatusFacts | undefined; today?: Today | undefined; todayRead?: TodayRead | undefined; order?: string[] | undefined; staff?: ReadonlyMap<string, string[]> | undefined; reg?: Registry | undefined };
export async function homeRead(tx: Tx, i: HomeIn): Promise<Home> {
  const n = await needs(tx, i.ws, i.user, i.now);
  const b = await brief(tx, i.ws);
  const team = await teamStrip(tx, i.ws, i.reg);
  return {
    asOf: iso(i.now),
    greeting: { needs: n.total },
    needs: n,
    ...(b ? { brief: b } : {}),
    waiting: await waiting(tx, i.ws, i.user, i.now),
    since: await since(tx, i.ws, i.user),
    ...(i.today ? { today: i.today } : {}),
    ...(i.todayRead ? { todayRead: i.todayRead } : {}),
    ...(i.status ? { getStarted: await getStarted(tx, i.ws, i.user, i.status, i.order, i.staff, mailSources(i.reg)) } : {}),
    team,
  };
}

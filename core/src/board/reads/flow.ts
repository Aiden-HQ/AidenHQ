import { z } from "zod";
import type { WorkspaceId } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import type { Flow, Lifecycle } from "../contract.ts";
import { identifier, iso, Num } from "./common.ts";

const Row = z.object({
  id: z.string(),
  number: Num,
  title: z.string(),
  status: z.enum(["open", "waiting_owner", "done", "cancelled"]),
  key: z.string().nullable(),
  name: z.string().nullable(),
  first: z.date(),
  last: z.date(),
  events: z.array(z.object({ at: z.coerce.date(), kind: z.string() })),
  attempts: Num,
  failed: Num,
});

/** A module's declared journey: the event kind that starts it and the one that ends it, among the events the module and its own connections record. */
export type JourneyDecl = { module: string; name: string; label: string; start: string; end: string; sources: string[] };
const Decl = z.record(z.string(), z.object({ label: z.string(), start: z.string(), end: z.string() }));
/** The journeys the loaded modules declare (a malformed or foreign `journeys:` is left out). */
export function declaredJourneys(modules: Iterable<{ name: string; manifest: { journeys?: unknown; connections?: Record<string, unknown> | undefined } }>): JourneyDecl[] {
  const out = new Map<string, JourneyDecl>();
  for (const { name: module, manifest: m } of modules) {
    const d = Decl.safeParse(m.journeys);
    if (d.success) for (const [name, j] of Object.entries(d.data)) out.set(`${module}\0${name}`, { module, name, label: j.label, start: j.start, end: j.end, sources: [module, ...Object.keys(m.connections ?? {})] });
  }
  return [...out.values()];
}

const Logged = z.object({ source: z.string(), source_id: z.string(), kind: z.string(), at: z.date(), body: z.unknown() });
const Body = z.object({ account: z.string().catch(""), url: z.string().optional().catch(undefined), text: z.string().optional().catch(undefined) }).catch({ account: "" });
// An event's id is `[<account>/]<subject>:<what>[:<more>]` (`acme/api#12:opened`, `acme/api#12:merged:<sha>`): its subject is what comes before the first `:`, once the account's prefix is off.
const subjectOf = (sourceId: string, account: string) => (account && sourceId.startsWith(`${encodeURIComponent(account)}/`) ? sourceId.slice(encodeURIComponent(account).length + 1) : sourceId).split(":")[0] ?? sourceId;
const text = (v: string | undefined, max: number) => (v ?? "").split("\n")[0]!.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max);

/** Each declared journey over the window: its subjects (one source's events sharing a subject) in progress or finished, and the median time to finish. Times are when the kernel recorded the events, so a pass that finds both an open and its close dates them together. */
export async function lifecycles(tx: Tx, ws: WorkspaceId, decls: JourneyDecl[], since: Date): Promise<Lifecycle[]> {
  const out: Lifecycle[] = [];
  for (const d of decls) {
    if (!d.sources.length) continue;
    const { rows } = await tx.query("select source, source_id, kind, at, body from events.log where workspace_id = $1 and at >= $2 and kind in ($3, $4) and source = any($5) order by position", [ws, since, d.start, d.end, d.sources]);
    const subjects = new Map<string, { id: string; subject: string; title: string | null; url: string | null; startedAt: Date; endedAt: Date | null }>();
    for (const r of rows) {
      const e = Logged.parse(r);
      const b = Body.parse(e.body);
      const subject = subjectOf(e.source_id, b.account);
      const key = `${e.source}\0${b.account}\0${subject}`;
      const have = subjects.get(key);
      if (e.kind === d.start && !have) subjects.set(key, { id: key, subject, title: text(b.text, 120) || null, url: b.url?.startsWith("https://") ? b.url : null, startedAt: e.at, endedAt: null });
      else if (e.kind === d.end && have && !have.endedAt) have.endedAt = e.at;
    }
    const all = [...subjects.values()];
    const open = all.filter((s) => !s.endedAt).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    const done = all.filter((s) => s.endedAt).sort((a, b) => b.endedAt!.getTime() - a.endedAt!.getTime());
    const spans = done.map((s) => s.endedAt!.getTime() - s.startedAt.getTime()).sort((a, b) => a - b);
    const mid = spans.length ? (spans.length % 2 ? spans[(spans.length - 1) / 2]! : (spans[spans.length / 2 - 1]! + spans[spans.length / 2]!) / 2) : null;
    out.push({
      module: d.module,
      name: d.name,
      label: d.label,
      open: open.length,
      finished: done.length,
      medianMs: mid,
      rows: [...open, ...done].slice(0, 30).map((s) => ({ id: s.id, subject: s.subject, title: s.title, url: s.url, startedAt: iso(s.startedAt), endedAt: s.endedAt ? iso(s.endedAt) : null })),
    });
  }
  return out;
}

/** Journeys: the events of each task over the window, grouped by task, newest activity first; attempts and failures are the window's too. */
export async function flow(tx: Tx, ws: WorkspaceId, o: { since: Date; limit: number; declared?: JourneyDecl[] }): Promise<Flow> {
  const { rows } = await tx.query(
    `select t.id, t.number, t.title, t.status, g.key, g.name, min(l.at) as first, max(l.at) as last,
       (array_agg(json_build_object('at', l.at, 'kind', l.kind) order by l.position desc))[1:12] as events,
       (select count(*) from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.started_at >= $2) as attempts,
       (select count(*) from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.ended_at >= $2 and a.state = 'failed') as failed
     from events.log l join core.tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
     where l.workspace_id = $1 and l.at >= $2 group by t.id, t.number, t.title, t.status, g.key, g.name, t.workspace_id order by max(l.position) desc limit $3`,
    [ws, o.since, o.limit],
  );
  return {
    lifecycles: await lifecycles(tx, ws, o.declared ?? [], o.since),
    journeys: rows.map((x) => {
      const r = Row.parse(x);
      return {
        task: { id: r.id, identifier: identifier(r.number), title: r.title },
        status: r.status,
        agent: r.key && r.name ? { key: r.key, name: r.name } : null,
        startedAt: iso(r.first),
        lastAt: iso(r.last),
        events: r.events.map((e) => ({ at: iso(e.at), kind: e.kind })).reverse(),
        attempts: r.attempts,
        failed: r.failed,
      };
    }),
  };
}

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

/** A module's declared journey: the event kind that starts it and the one that ends it. */
export type JourneyDecl = { name: string; label: string; start: string; end: string };
const Decl = z.record(z.string(), z.object({ label: z.string(), start: z.string(), end: z.string() }));
/** The journeys the loaded modules declare (a malformed or foreign `journeys:` is left out). */
export function declaredJourneys(manifests: Iterable<{ journeys?: unknown }>): JourneyDecl[] {
  const out = new Map<string, JourneyDecl>();
  for (const m of manifests) {
    const d = Decl.safeParse(m.journeys);
    if (d.success) for (const [name, j] of Object.entries(d.data)) if (!out.has(name)) out.set(name, { name, label: j.label, start: j.start, end: j.end });
  }
  return [...out.values()];
}

const Logged = z.object({ source_id: z.string(), kind: z.string(), at: z.date(), body: z.unknown() });
// One subject's events share an id up to the last `:`: `acme/api#12:opened` and `acme/api#12:closed` are PR 12.
const subjectOf = (sourceId: string) => sourceId.replace(/:[^:]*$/, "").replace(/^[^/]*\/(?=[^/]*\/)/, "");
const text = (v: unknown, max: number) => (typeof v === "string" ? v.split("\n")[0]!.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max) : "");

/** Each declared journey over the window: its subjects (events sharing a subject) in progress or finished, and the median time to finish. */
export async function lifecycles(tx: Tx, ws: WorkspaceId, decls: JourneyDecl[], since: Date): Promise<Lifecycle[]> {
  if (!decls.length) return [];
  const { rows } = await tx.query(
    "select source_id, kind, at, body from events.log where workspace_id = $1 and at >= $2 and kind = any($3) order by position limit 20000",
    [ws, since, [...new Set(decls.flatMap((d) => [d.start, d.end]))]],
  );
  const events = rows.map((r) => Logged.parse(r));
  return decls.map((d) => {
    const subjects = new Map<string, { title: string | null; url: string | null; startedAt: Date; endedAt: Date | null }>();
    for (const e of events) {
      const id = subjectOf(e.source_id);
      const have = subjects.get(id);
      if (e.kind === d.start && !have) {
        const b = typeof e.body === "object" && e.body !== null ? (e.body as Record<string, unknown>) : {};
        const url = typeof b.url === "string" && b.url.startsWith("https://") ? b.url : null;
        subjects.set(id, { title: text(b.text, 120) || null, url, startedAt: e.at, endedAt: null });
      } else if (e.kind === d.end && have && !have.endedAt) have.endedAt = e.at;
    }
    const all = [...subjects.entries()].map(([subject, s]) => ({ subject, ...s }));
    const open = all.filter((s) => !s.endedAt).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    const done = all.filter((s) => s.endedAt).sort((a, b) => b.endedAt!.getTime() - a.endedAt!.getTime());
    const spans = done.map((s) => s.endedAt!.getTime() - s.startedAt.getTime()).sort((a, b) => a - b);
    const mid = spans.length ? (spans.length % 2 ? spans[(spans.length - 1) / 2]! : (spans[spans.length / 2 - 1]! + spans[spans.length / 2]!) / 2) : null;
    return {
      name: d.name,
      label: d.label,
      open: open.length,
      finished: done.length,
      medianMs: mid,
      rows: [...open, ...done].slice(0, 30).map((s) => ({ subject: s.subject, title: s.title, url: s.url, startedAt: iso(s.startedAt), endedAt: s.endedAt ? iso(s.endedAt) : null })),
    };
  });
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

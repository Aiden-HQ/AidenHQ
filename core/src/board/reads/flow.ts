import { z } from "zod";
import type { WorkspaceId } from "../../kinds/index.ts";
import type { Tx } from "../../store/index.ts";
import type { Churn, Flow, Lifecycle } from "../contract.ts";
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

/**
 * A module's declared journey (`journeys:` in its manifest): the event kind that starts it and the one that ends it, among the events the module
 * and its own connections record. `phases` split it into steps: a step runs from the first event of its kinds to the next step's first event (or
 * to an `until` event); a further event of the same step is another round. `waits` are spans where the item waits on something (`reason`), from one
 * event kind to another. A step or wait with `where` takes only start events whose body holds those values at those dotted paths (`run: code-review`);
 * with `by` (a body path) its end pairs with the start that has the same value there, so overlapping ones stay apart. `subjects` names where a kind
 * that does not carry its subject in its id finds it: a template over the event body (`{resource}#{data.number}`; a `[]` fans out over a list), or
 * the subject of an earlier event of another kind that has the same value at `by`. `reopen` lists the kinds that bring a finished item back to in progress. `author_kind` is the body path that says an author is an agent.
 */
export type JourneyDecl = {
  module: string;
  name: string;
  label: string;
  start: string;
  end: string;
  reopen: string[];
  sources: string[];
  phases: { name: string; label: string; from: string[]; until: string[]; where: Record<string, string>; by: string | null }[];
  waits: { reason: string; label: string; from: string[]; to: string[]; where: Record<string, string>; endWhere: Record<string, string>; by: string | null }[];
  subjects: Record<string, string | { from: string; by: string }>;
  authorKind: string | null;
};
const kinds = z.array(z.string()).min(1);
const where = z.record(z.string(), z.string()).default({});
const Decl = z.record(
  z.string(),
  z.object({
    label: z.string(),
    start: z.string(),
    end: z.string(),
    reopen: z.array(z.string()).default([]),
    phases: z.array(z.object({ name: z.string(), label: z.string(), from: kinds, until: z.array(z.string()).default([]), where, by: z.string().nullable().default(null) })).default([]),
    waits: z.array(z.object({ reason: z.string(), label: z.string(), from: kinds, to: z.array(z.string()).default([]), where, end_where: where, by: z.string().nullable().default(null) })).default([]),
    subjects: z.record(z.string(), z.union([z.string(), z.object({ from: z.string(), by: z.string() })])).default({}),
    author_kind: z.string().optional(),
  }),
);
/** The journeys the loaded modules declare (a malformed or foreign `journeys:` is left out). */
export function declaredJourneys(modules: Iterable<{ name: string; manifest: { journeys?: unknown; connections?: Record<string, unknown> | undefined } }>): JourneyDecl[] {
  const out = new Map<string, JourneyDecl>();
  for (const { name: module, manifest: m } of modules) {
    const d = Decl.safeParse(m.journeys);
    if (d.success) for (const [name, j] of Object.entries(d.data)) out.set(`${module}\0${name}`, { module, name, label: j.label, start: j.start, end: j.end, reopen: j.reopen, sources: [module, ...Object.keys(m.connections ?? {})], phases: j.phases, waits: j.waits.map(({ end_where, ...w }) => ({ ...w, endWhere: end_where })), subjects: j.subjects, authorKind: j.author_kind ?? null });
  }
  return [...out.values()];
}

const Logged = z.object({ source: z.string(), source_id: z.string(), kind: z.string(), at: z.date(), body: z.unknown() });
const Body = z.record(z.string(), z.unknown()).catch({});
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
// An event's id is `[<account>/]<subject>[@<version>]:<what>[:<more>]` (`acme/api#12:opened`, `acme/api#12@3f9c:review.started`): its subject is what comes before the first `:` and `@`, once the account's prefix is off.
const subjectOf = (sourceId: string, account: string) => ((account && sourceId.startsWith(`${encodeURIComponent(account)}/`) ? sourceId.slice(encodeURIComponent(account).length + 1) : sourceId).split(":")[0] ?? sourceId).split("@")[0] ?? sourceId;
const text = (v: string | undefined, max: number) => (v ?? "").split("\n")[0]!.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max);

/** The values at a dotted path of a body; a segment ending in `[]` fans out over a list. */
function pick(v: unknown, path: string[]): unknown[] {
  const [head, ...rest] = path;
  if (head === undefined) return [v];
  const list = head.endsWith("[]");
  const next = typeof v === "object" && v !== null && !Array.isArray(v) ? Object.entries(v).find(([k]) => k === (list ? head.slice(0, -2) : head))?.[1] : undefined;
  return list ? (Array.isArray(next) ? next.flatMap((x) => pick(x, rest)) : []) : pick(next, rest);
}
/** The one plain value at a path (a string or number, as text). */
const valueAt = (body: unknown, path: string | null) => (path === null ? undefined : pick(body, path.split(".")).flatMap((x) => (typeof x === "string" || typeof x === "number" ? [String(x)] : []))[0]);
/** The subjects a template names for a body: every `{path}` filled, once per value of a list; none when a path is missing. */
function subjectsOf(body: Record<string, unknown>, template: string): string[] {
  let out = [template];
  for (const token of new Set(template.match(/\{[^}]+\}/g) ?? [])) {
    const values = pick(body, token.slice(1, -1).split(".")).flatMap((x) => (typeof x === "string" || typeof x === "number" ? [String(x)] : []));
    out = out.flatMap((t) => values.map((x) => t.replaceAll(token, x)));
  }
  return out;
}

type Seen = { at: Date; kind: string; body: Record<string, unknown> };
type Item = { id: string; source: string; account: string; subject: string; title: string | null; url: string | null; author: string | null; bot: boolean; agent: boolean; startedAt: Date; endedAt: Date | null; events: Seen[] };
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2) : null;
};

// A value starting with `!` must not be the one at that path (`data.state: "!pending"`).
const fits = (where: Record<string, string>, e: Seen) => Object.entries(where).every(([path, v]) => pick(e.body, path.split(".")).some((x) => (typeof x === "string" || typeof x === "number" || typeof x === "boolean") && String(x) === (v.startsWith("!") ? v.slice(1) : v)) === !v.startsWith("!"));
/** One item's steps and waits from its events in order: a step ends where the next begins (or at its `until`, or the item's end), a wait runs from a `from` event to the next `to` (of the same `by` value, where it has one). */
function shape(d: JourneyDecl, it: Item) {
  const phases: { name: string; label: string; id?: string; startedAt: Date; endedAt: Date | null; rounds: number }[] = [];
  const waits: { reason: string; label: string; id?: string; startedAt: Date; endedAt: Date | null }[] = [];
  for (const e of it.events) {
    // A close ends whatever is open (a reopen starts it again).
    if (e.kind === d.end) for (const x of [...phases, ...waits]) x.endedAt ??= e.at;
    for (const x of d.phases) {
      const ending = x.until.includes(e.kind) ? phases.findLast((b) => b.name === x.name && !b.endedAt && (x.by === null || b.id === valueAt(e.body, x.by))) : undefined;
      if (ending) ending.endedAt = e.at;
    }
    const p = d.phases.find((x) => x.from.includes(e.kind) && fits(x.where, e));
    if (p) {
      const id = valueAt(e.body, p.by);
      // A further event of the open step is another round; with `by`, only one of the same id (checks of one step may overlap, each ending at its own finish).
      const same = phases.findLast((b) => b.name === p.name && !b.endedAt && (p.by === null || b.id === id));
      if (same && (p.by !== null || same === phases.at(-1))) same.rounds++;
      else {
        for (const b of phases) if (!b.endedAt && (p.by === null || b.name !== p.name)) b.endedAt = e.at;
        phases.push({ name: p.name, label: p.label, ...(id === undefined ? {} : { id }), startedAt: e.at, endedAt: null, rounds: 1 });
      }
    }
    for (const w of d.waits) {
      const id = valueAt(e.body, w.by);
      const open = waits.findLast((x) => x.reason === w.reason && !x.endedAt && (w.by === null || x.id === id));
      if (open && w.to.includes(e.kind) && fits(w.endWhere, e)) open.endedAt = e.at;
      else if (!open && w.from.includes(e.kind) && fits(w.where, e) && (w.by === null || id !== undefined)) waits.push({ reason: w.reason, label: w.label, ...(id === undefined ? {} : { id }), startedAt: e.at, endedAt: null });
    }
  }
  if (it.endedAt) for (const x of [...phases, ...waits]) x.endedAt ??= it.endedAt;
  return { phases, waits };
}

/** Each declared journey over the window: its subjects (events of a source sharing a subject) in progress or finished, the median time to finish, and where the time went. Times are when the kernel recorded the events, so a pass that finds both an open and its close dates them together. */
export async function lifecycles(tx: Tx, ws: WorkspaceId, decls: JourneyDecl[], since: Date): Promise<Lifecycle[]> {
  const out: Lifecycle[] = [];
  for (const d of decls) {
    if (!d.sources.length) continue;
    const ends = [d.start, d.end];
    const rules = Object.entries(d.subjects).flatMap(([kind, r]) => (typeof r === "string" ? [] : [{ kind, from: r.from, by: r.by }]));
    const between = [...new Set([...d.reopen, ...d.phases.flatMap((p) => [...p.from, ...p.until]), ...d.waits.flatMap((w) => [...w.from, ...w.to]), ...rules.flatMap((r) => [r.kind, r.from])])].filter((k) => !ends.includes(k));
    // The start and the end are the declaring module's own; the steps and waits between may be any module's events about the same subject.
    const { rows } = await tx.query("select source, source_id, kind, at, body from events.log where workspace_id = $1 and at >= $2 and ((kind = any($3) and source = any($4)) or kind = any($5)) order by position", [ws, since, ends, d.sources, between]);
    const items = new Map<string, Item>();
    const bySubject = new Map<string, Item[]>();
    const links = new Map<string, string[]>();
    for (const r of rows) {
      const e = Logged.parse(r);
      const body = Body.parse(e.body);
      const account = str(body["account"]) ?? "";
      const rule = d.subjects[e.kind];
      const subjects = typeof rule === "string" ? subjectsOf(body, rule) : rule ? (links.get(`${rule.from}\0${valueAt(body, rule.by)}`) ?? []) : [subjectOf(e.source_id, account)];
      for (const x of rules) if (x.from === e.kind) links.set(`${e.kind}\0${valueAt(body, x.by)}`, subjects);
      const own = d.sources.includes(e.source);
      for (const subject of subjects) {
        if (e.kind === d.start && own && !items.has(`${e.source}\0${account}\0${subject}`)) {
          const kind = d.authorKind ? pick(body, d.authorKind.split(".")).find((x) => typeof x === "string") : undefined;
          const url = str(body["url"]);
          const it: Item = { id: `${e.source}\0${account}\0${subject}`, source: e.source, account, subject, title: text(str(body["text"]), 120) || null, url: url?.startsWith("https://") ? url : null, author: text(str(body["author"]), 80) || null, bot: body["bot"] === true, agent: kind === "agent", startedAt: e.at, endedAt: null, events: [] };
          items.set(it.id, it);
          bySubject.set(subject, [...(bySubject.get(subject) ?? []), it]);
        }
        // The start, end and reopen are one source's and account's own; any other event joins the items of its subject that it does not contradict by account.
        for (const it of bySubject.get(subject) ?? []) {
          if (account !== "" && it.account !== account) continue;
          const ownItem = own && it.source === e.source && it.account === account;
          if (d.reopen.includes(e.kind) && ownItem && it.endedAt) it.endedAt = null;
          else if (it.endedAt) continue;
          if ((e.kind === d.start || e.kind === d.end) && !ownItem) continue;
          if (e.kind === d.end) it.endedAt = e.at;
          it.events.push({ at: e.at, kind: e.kind, body });
        }
      }
    }
    const all = [...items.values()];
    const open = all.filter((s) => !s.endedAt).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    const done = all.filter((s) => s.endedAt).sort((a, b) => b.endedAt!.getTime() - a.endedAt!.getTime());
    const spans = done.map((s) => s.endedAt!.getTime() - s.startedAt.getTime());
    const shaped = new Map(all.map((s) => [s.id, shape(d, s)]));
    const durations = (xs: { startedAt: Date; endedAt: Date | null }[]) => xs.flatMap((x) => (x.endedAt ? [x.endedAt.getTime() - x.startedAt.getTime()] : []));
    const blocks = [...shaped.values()];
    out.push({
      module: d.module,
      name: d.name,
      label: d.label,
      open: open.length,
      waiting: open.filter((s) => shaped.get(s.id)!.waits.some((w) => !w.endedAt)).length,
      finished: done.length,
      medianMs: median(spans),
      steps: d.phases.map((p) => ({ name: p.name, label: p.label, ...stat(durations(blocks.flatMap((x) => x.phases.filter((b) => b.name === p.name)))) })).filter((x) => x.n),
      idle: [...new Set(d.waits.map((w) => w.reason))].flatMap((reason) => {
        const spans_ = blocks.flatMap((x) => x.waits.filter((w) => w.reason === reason));
        return [{ reason, label: spans_[0]?.label ?? reason, ...stat(durations(spans_)) }];
      }).filter((x) => x.n),
      rows: [...open, ...done].slice(0, 30).map((s) => {
        const sh = shaped.get(s.id)!;
        return {
          id: s.id,
          subject: s.subject,
          title: s.title,
          url: s.url,
          startedAt: iso(s.startedAt),
          endedAt: s.endedAt ? iso(s.endedAt) : null,
          author: s.author ? { name: s.author, kind: s.agent ? ("agent" as const) : s.bot ? ("bot" as const) : ("human" as const) } : null,
          steps: sh.phases.map((p) => ({ name: p.name, label: p.label, startedAt: iso(p.startedAt), endedAt: p.endedAt ? iso(p.endedAt) : null, rounds: p.rounds })),
          waits: sh.waits.map((w) => ({ reason: w.reason, label: w.label, startedAt: iso(w.startedAt), endedAt: w.endedAt ? iso(w.endedAt) : null })),
        };
      }),
    });
  }
  return out;
}
const stat = (xs: number[]) => ({ n: xs.length, medianMs: median(xs) });

const ChurnRow = z.object({ kind: z.enum(["added", "rewritten"]), pr: z.string(), by_pr: z.string().nullable(), lines: z.number(), days: z.number().nullable(), merged_at: z.date() });
const DAY = 86_400_000;

/** Code churn from the churn pass's rows: the mature cohort is the PRs merged more than 30 days ago, so a share is never read off code too young to have been rewritten. */
export async function churn(tx: Tx, ws: WorkspaceId, now: Date): Promise<Churn | null> {
  const { rows } = await tx.query("select kind, pr, by_pr, lines, days, merged_at from core.flow_churn where workspace_id = $1", [ws]);
  const all = rows.map((r) => ChurnRow.parse(r));
  if (!all.length) return null;
  const added = all.filter((r) => r.kind === "added");
  const rewritten = all.filter((r) => r.kind === "rewritten");
  const cohort = new Map(added.filter((a) => a.merged_at.getTime() <= now.getTime() - 30 * DAY).map((a) => [a.pr, a.lines]));
  const base = [...cohort.values()].reduce((n, v) => n + v, 0);
  const re = rewritten.filter((w) => cohort.has(w.pr) && (w.days ?? 0) <= 30).reduce((n, w) => n + w.lines, 0);
  const byPr = new Map<string, { by: Set<string>; lines: number }>();
  for (const w of rewritten) {
    const c = byPr.get(w.pr) ?? { by: new Set<string>(), lines: 0 };
    c.by.add(w.by_pr ?? "");
    c.lines += w.lines;
    byPr.set(w.pr, c);
  }
  return {
    added: added.reduce((n, a) => n + a.lines, 0),
    rewritten: rewritten.reduce((n, w) => n + w.lines, 0),
    share30d: base ? re / base : null,
    hotLines: [...byPr.values()].filter((c) => c.by.size >= 3).reduce((n, c) => n + c.lines, 0),
  };
}

/** Journeys: the events of each task over the window, grouped by task, newest activity first; attempts and failures are the window's too. */
/** `task`: only that task's journey (by number), with no fleet-wide lifecycles or churn. */
export async function flow(tx: Tx, ws: WorkspaceId, o: { since: Date; limit: number; declared?: JourneyDecl[]; now?: Date; task?: number }): Promise<Flow> {
  const { rows } = await tx.query(
    `select t.id, t.number, t.title, t.status, g.key, g.name, min(l.at) as first, max(l.at) as last,
       (array_agg(json_build_object('at', l.at, 'kind', l.kind) order by l.position desc))[1:12] as events,
       (select count(*) from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.started_at >= $2) as attempts,
       (select count(*) from core.attempts a where a.workspace_id = t.workspace_id and a.task_id = t.id and a.ended_at >= $2 and a.state = 'failed') as failed
     from events.log l join core.tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id left join core.agents g on g.workspace_id = t.workspace_id and g.id = t.assignee_agent_id
     where l.workspace_id = $1 and l.at >= $2 and ($4::bigint is null or t.number = $4::bigint) group by t.id, t.number, t.title, t.status, g.key, g.name, t.workspace_id order by max(l.position) desc limit $3`,
    [ws, o.since, o.limit, o.task ?? null],
  );
  const counted = await tx.query(
    `select (select count(distinct l.task_id) from events.log l where l.workspace_id = $1 and l.at >= $2 and l.kind = 'task.created') as started,
       (select count(distinct l.task_id) from events.log l where l.workspace_id = $1 and l.at >= $2 and l.kind = 'task.done') as finished,
       (select count(*) from core.tasks t where t.workspace_id = $1 and t.status in ('open', 'waiting_owner') and exists (select 1 from events.log l where l.workspace_id = t.workspace_id and l.task_id = t.id and l.at >= $2)) as open,
       (select count(*) from core.attempts a where a.workspace_id = $1 and a.ended_at >= $2 and a.state = 'failed') as failed`,
    [ws, o.since],
  );
  const totals = z.object({ started: z.coerce.number(), finished: z.coerce.number(), open: z.coerce.number(), failed: z.coerce.number() }).parse(counted.rows[0]);
  return {
    totals,
    lifecycles: o.task === undefined ? await lifecycles(tx, ws, o.declared ?? [], o.since) : [],
    churn: o.task === undefined ? await churn(tx, ws, o.now ?? new Date()) : null,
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

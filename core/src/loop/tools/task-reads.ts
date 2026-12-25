import { z } from "zod";
import type { RunLogPage, RunLogView } from "../../sandbox/index.ts";
import { setBySql } from "../../store/index.ts";
import { dayIn, zoneOr } from "../../schedule/index.ts";
import { cap, head, stripHidden } from "../fence.ts";
import { error, ok, type Handlers, LIST_MAX } from "../core-kit.ts";
import { LIST_LIMIT_MAX } from "../../tool-rows/index.ts";
import { CLOSED_TASK, OPEN_TASK, OWNER_AUTHOR_SQL, taskIdentifier } from "../../kinds/index.ts";
import { BUCKETS, filingKey, PRIORITIES, taskBucketSql } from "../../work/index.ts";
import { searchMessages } from "../../search/index.ts";

// Reading tasks: the team, the task list, one task with its comments and runs, a run's logs and a search. Each read is the
// call's journaled step, so a replay sees the same answer.

// `task_list`: the list holds `limit` tasks (default 100, at most 200), read in pages of about 4,000 characters, whole tasks; with `all: true`, `limit` caps each page and the cursor continues to the end.
const LIST_DEFAULT = 100;
const LIST_PAGE_CHARS = 4_000;
const LIST_BODY_MAX = 6_000;
const BucketRow = z.enum(BUCKETS);
const TaskMetaRow = z.object({ bucket: BucketRow.nullable(), assignee: z.string(), filer: z.string(), created_at: z.date(), priority: z.enum(PRIORITIES) });
const taskMeta = (r: { bucket: string | null; assignee: string; filer: string; created: string }) =>
  `bucket=${r.bucket ?? "none"} assignee=${r.assignee} filer=${r.filer} created=${r.created}`;
const descriptionLine = (body: string | null) => {
  const one = body ? stripHidden(body).replace(/\s+/g, " ").trim() : "";
  return one ? cap(one, LIST_BODY_MAX) : "";
};
const ASSIGNEE_SQL = (agent: string) => `case when t.assignee_user_id is not null then 'owner' else coalesce(${agent}.key, 'none') end`;
const FILER_SQL = (agent: string) => `case when t.filed_by is not null then t.filed_by when ${OWNER_AUTHOR_SQL("t.created_by")} then 'owner' when t.created_by->>'kind' = 'agent' then coalesce(${agent}.key, 'agent') when t.created_by->>'kind' = 'system' then 'system' when t.created_by->>'kind' = 'schedule' then 'schedule' else coalesce(nullif(t.created_by->>'kind', ''), 'unknown') end`;
const ListRow = TaskMetaRow.extend({ number: z.coerce.number(), title: z.string(), status: z.string(), body: z.string().nullable(), due_at: z.date().nullable() });
// `task_get`'s runs: the latest few, newest first, each one line (a run's reason cut short).
const TASK_RUNS = 5;
const RunRow = z.object({ id: z.string(), started_at: z.date(), ended_at: z.date().nullable(), state: z.string(), why: z.string().nullable(), key: z.string() });
const instant = (d: Date) => `${d.toISOString().slice(0, 19)}Z`;
function runsLine(runs: z.infer<typeof RunRow>[]): string {
  if (!runs.length) return "\nRuns: none yet";
  const line = (r: z.infer<typeof RunRow>) => `${r.id}: ${instant(r.started_at)} to ${r.ended_at ? instant(r.ended_at) : "now"} by ${r.key}: ${r.state}${r.why ? ` (${head(r.why.replace(/\s+/g, " "), 160)})` : ""}`;
  return `\nRuns, newest first:\n${runs.map((r) => `- ${line(r)}`).join("\n")}`;
}

// `run_log`: one page per file in a reply, each masked and capped at 8,000 characters; both first pages share one reply.
const RUN_LOG_PAGE = 8_000;
const RUN_LOG_BOTH = 7_500;
function runLogText(v: RunLogView, asked: "events" | "harness" | undefined, from: number): string {
  const part = (label: "Events" | "Harness", page: RunLogPage | undefined) => {
    if (!page) return `${label}: none this run wrote`;
    const more = page.more ? `\n(…more: call again with file "${label.toLowerCase()}" and from ${page.from})` : "";
    return `${label}: ${page.name}, ${page.size} bytes${from ? `, from ${from}` : ""}\n${page.text}${more}`;
  };
  const head = `Run ${v.run} (task #${v.task})`;
  if (asked === "events") return `${head}\n\n${part("Events", v.files.events)}`;
  if (asked === "harness") return `${head}\n\n${part("Harness", v.files.harness)}`;
  const harness = v.withheld ? `Harness: withheld — ${v.withheld}` : part("Harness", v.files.harness);
  return `${head}\n\n${part("Events", v.files.events)}\n\n${harness}`;
}

// `task_get`'s markers line: whole markers only (each is an exact `task_search` key), at most this many characters, then how many more there are.
const MARKERS_CHARS = 2_000;
function markerLine(all: string[]): string {
  const kept: string[] = [];
  let size = 0;
  for (const m of all) {
    size += m.length + 2;
    if (kept.length && size > MARKERS_CHARS) break;
    kept.push(m);
  }
  return all.length ? `\nMarkers: ${kept.join(", ")}${kept.length < all.length ? ` (and ${all.length - kept.length} more)` : ""}` : "";
}
// A page of one comment, or of comments read on from a point, that `task_get` returns: a small reply (R:design.small-replies).
const READ_FULL = 8_000;

// A marker as it may be stored: as asked, plain, or as a filing key (`source:`).
const markerForms = (marker: string) => {
  const key = filingKey(marker);
  return [marker, key, key.slice("source:".length)];
};

// Who wrote a comment, as the core knows it: the agent `self` (named `as`), another agent by key, the owner, or the source it came from.
const Author = z.object({ kind: z.string(), agent: z.string().optional(), connection: z.string().optional() });
function who(raw: unknown, authority: unknown, agent: unknown, self: unknown, as: string): string {
  const author = Author.parse(raw);
  if (author.kind === "agent") return author.agent === self ? as : `agent ${String(agent ?? "unknown")}`;
  return authority === "owner" && (author.kind === "user" || author.kind === "connector") ? "the owner" : author.kind === "connector" ? `via ${author.connection ?? "?"}` : author.kind;
}

export const TASK_READS = {
  team: async ({ ws, name, read }) => {
    const rows = await read(async (tx) => (await tx.query("select key, name, description from core.agents where workspace_id = $1 and enabled and not internal order by key", [ws])).rows);
    return ok(z.array(z.object({ key: z.string(), name: z.string(), description: z.string() })).parse(rows).map((r) => `- ${r.key}: ${r.name}${r.description ? ` (${r.description})` : ""}`).join("\n") || "No agents.");
  },
  task_list: async ({ e, a, ws, read }, p) => {
    // Newest first by number, which never changes: a cursor is the last number served and the rest of the list (or the page size with `all`).
    const at = p.cursor === undefined ? null : /^(\d{1,15})\.(\d{1,3})(\.all)?$/.exec(p.cursor);
    if (p.cursor !== undefined && !at) return error("bad_cursor", "cursor is not one from a task_list `more` note: pass it back unchanged, or leave it out to read the list from its top");
    const before = at ? Number(at[1]) : null;
    const all = at?.[3] !== undefined || p.all === true;
    const left = at ? Number(at[2]) : (p.limit ?? LIST_DEFAULT);
    if (left < 1 || left > LIST_LIMIT_MAX) return error("bad_cursor", "cursor is not one from a task_list `more` note: pass it back unchanged, or leave it out to read the list from its top");
    const zone = zoneOr(e.facts().timezone);
    const today = dayIn(zone, e.now());
    const details = p.details === true;
    const rows = await read(async (tx) => {
      const due = p.due === true;
      const { rows } = await tx.query(
        `select t.number, t.title, t.status, t.body, t.priority, t.created_at, ${taskBucketSql("t", "$10")} as bucket, ${ASSIGNEE_SQL("aa")} as assignee, ${FILER_SQL("ca")} as filer,
           least(case when pe.due_at > $5 and pe.revision > pe.acked then pe.due_at end, k.due_at) as due_at
         from core.tasks t
         left join core.agents aa on aa.workspace_id = t.workspace_id and aa.id = t.assignee_agent_id
         left join core.agents ca on ca.workspace_id = t.workspace_id and ca.id::text = t.created_by->>'agent'
         left join core.pending pe on pe.workspace_id = t.workspace_id and pe.task_id = t.id and pe.agent_id = t.assignee_agent_id
         left join lateral (select min(due_at) as due_at from core.wakes k where k.workspace_id = t.workspace_id and k.task_id = t.id and k.agent_id = $3 and k.agent_id = t.assignee_agent_id and k.due_at > $5) k on true
         where t.workspace_id = $1 and (case when $7::timestamptz is null then ${OPEN_TASK("t")} else t.status = 'done' and exists (select 1 from events.log l where l.workspace_id = t.workspace_id and l.task_id = t.id and l.kind = 'task.done' and l.at >= $7) end)
           and ($2::boolean is not true or t.assignee_agent_id = $3)
           and ($4::boolean is not true or (t.assignee_agent_id = $3 and ((pe.due_at > $5 and pe.revision > pe.acked) or k.due_at is not null)))
           and ($6::text is null or $6 = any(t.labels))
           and ($11::text is null or ${taskBucketSql("t", "$10")} = $11)
           and ($8::bigint is null or t.number < $8)
         order by t.number desc limit $9`,
        [ws, p.mine === true || due, a.agent, due, e.now(), p.label ?? null, p.done_since ?? null, before, left + 1, today, p.bucket ?? null],
      );
      return rows.map((raw) => {
        const r = ListRow.parse(raw);
        return {
          number: r.number, title: r.title, status: r.status, bucket: r.bucket, assignee: r.assignee, filer: r.filer, created: dayIn(zone, r.created_at),
          due: r.due_at ? r.due_at.toISOString() : null, priority: r.priority, description: details ? descriptionLine(r.body) : "",
        };
      });
    });
    const inList = rows.slice(0, left);
    const page: string[] = [];
    let size = 0;
    for (const r of inList) {
      const line = `#${r.number} [${r.status}] ${taskMeta(r)}${r.due ? ` due ${r.due}` : ""}${details ? ` priority=${r.priority}` : ""} ${r.title}${r.description ? ` — ${r.description}` : ""}`;
      size += line.length + 1;
      if (page.length && size > LIST_PAGE_CHARS) break;
      page.push(line);
    }
    if (!page.length) return ok("No tasks.");
    const rest = left - page.length;
    // More inside the limit: the cursor. The limit reached with more behind it: say so, so a short list is not taken for the whole.
    // With `all`: every page with more behind names the cursor, so following it reads the whole list past the limit.
    const note = all
      ? rows.length > page.length
        ? `\n\nMore: call again with cursor ${inList[page.length - 1]?.number}.${left}.all for the next page.`
        : ""
      : page.length < inList.length
        ? `\n\nMore: call again with cursor ${inList[page.length - 1]?.number}.${rest} for the next page.`
        : rows.length > left
          ? `\n\nThe list holds more than its limit: pass a larger \`limit\` (at most ${LIST_LIMIT_MAX}) or a \`label\` to narrow it.`
          : "";
    return ok(page.join("\n") + note);
  },
  task_get: async ({ e, a, ws, read }, p) => {
    const zone = zoneOr(e.facts().timezone);
    const today = dayIn(zone, e.now());
    const out = await read(async (tx) => {
      const { rows } = await tx.query(
        `select t.id, t.number, t.title, t.body, t.status, t.created_at, t.priority, ${taskBucketSql("t", "$4")} as bucket, ${ASSIGNEE_SQL("aa")} as assignee, ${FILER_SQL("ca")} as filer, t.owner_decision,
           exists (select 1 from core.agents m where m.workspace_id = t.workspace_id and m.settler and m.enabled and m.reports_to = t.assignee_agent_id) as owner_decision_route,
           t.assignee_agent_id::text as assignee_id, p.number as parent, s.id as schedule, s.cron, s.tz, s.paused,
           array(select m.marker from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id order by m.marker) as markers,
           (select string_agg(split_part(r.subject_key, ':', 3) || ' ' || r.rev, ', ' order by r.subject_key) from core.subject_revs r
            where r.workspace_id = t.workspace_id and r.subject_key like 'schedule:' || lower(s.id::text) || ':%') as revs,
           ${setBySql("t.workspace_id", "'schedule:' || lower(s.id::text) || ':paused'")} as paused_by
         from core.tasks t
         left join core.agents aa on aa.workspace_id = t.workspace_id and aa.id = t.assignee_agent_id
         left join core.agents ca on ca.workspace_id = t.workspace_id and ca.id::text = t.created_by->>'agent'
         left join core.tasks p on p.workspace_id = t.workspace_id and p.id = t.parent_id
         left join core.schedules s on s.workspace_id = t.workspace_id and s.id = t.schedule_id
         where t.workspace_id = $1 and (($2::bigint is null and t.id = $3) or t.number = $2)`,
        [ws, p.task ?? null, a.task, today],
      );
      if (!rows[0]) return null;
      const metaRow = TaskMetaRow.parse(rows[0]);
      const meta = `${taskMeta({ bucket: metaRow.bucket, assignee: metaRow.assignee, filer: metaRow.filer, created: dayIn(zone, metaRow.created_at) })} priority=${metaRow.priority}`;
      // Newest first, as the reply budget keeps the newest; `since`/`after` read forward instead, in (at, id) order, so a page
      // boundary between comments of one instant neither skips nor repeats one.
      const forward = p.since !== undefined || p.after !== undefined;
      const c = await tx.query(
        `select c.id, c.author, c.authority, c.body, g.key as agent from core.comments c left join core.agents g on g.workspace_id = c.workspace_id and g.id::text = c.author->>'agent'
         where c.workspace_id = $1 and c.task_id = $2 and ($4::uuid is null or c.id = $4)
           and ($5::timestamptz is null or c.at > $5)
           and ($6::uuid is null or (c.at, c.id) > (select a.at, a.id from core.comments a where a.workspace_id = $1 and a.task_id = $2 and a.id = $6))
         order by ${forward ? "c.at, c.id" : "c.at desc, c.id desc"} limit $3`,
        [ws, rows[0].id, forward ? 100 : (p.limit ?? 10), p.comment ?? null, p.since ?? null, p.after ?? null],
      );
      // Its latest runs as the core recorded them: a wake that ran shows here whether or not it posted anything.
      const runs = await tx.query(
        `select x.id, x.started_at, x.ended_at, x.state, x.why, g.key from core.attempts x join core.agents g on g.workspace_id = x.workspace_id and g.id = x.agent_id
         where x.workspace_id = $1 and x.task_id = $2 order by x.started_at desc, x.id desc limit ${TASK_RUNS}`,
        [ws, rows[0].id],
      );
      // Who wrote each comment, as the core knows it: the task's assignee, another agent by key, the owner, or the source it came from.
      return {
        head: `#${rows[0].number} [${rows[0].status}] ${meta} ${rows[0].title}${rows[0].parent ? ` (part of #${Number(rows[0].parent)})` : ""}${rows[0].owner_decision ? (rows[0].owner_decision_route ? "\nOwner decision: the Steward marked this task so an ask with no `owner` class reaches the owner." : "\nOwner decision: the Steward marked this task, but it is not assigned to the agent the Steward reports to, so an ask here goes back to the Steward.") : ""}${
          // The markers it carries (source:..., idempotency keys): where its item came from, and what task_search finds it by.
          markerLine(z.array(z.string()).parse(rows[0].markers))
        }${
          // What a change to its repeat through change_settings names: the schedule, its fields and their revisions (0 when never changed).
          rows[0].schedule ? `\nRepeats on schedule ${String(rows[0].schedule)}: cron ${String(rows[0].cron)}, tz ${String(rows[0].tz)}, paused ${String(rows[0].paused)} (set by ${String(rows[0].paused_by)}); revisions: ${String(rows[0].revs ?? "none changed yet")}` : ""
        }${runsLine(runs.rows.map((r) => RunRow.parse(r)))}`,
        body: cap(stripHidden(String(rows[0].body)), 6_000),
        comments: c.rows.map((r) => ({ id: String(r.id), by: `[${String(r.id)}] by ${who(r.author, r.authority, r.agent, rows[0]?.assignee_id, "the assignee")}:`, body: stripHidden(String(r.body)) })),
        // An `after` that is no comment of this task would read as "caught up": it is refused instead.
        cursor: p.after === undefined || (await tx.query("select 1 from core.comments where workspace_id = $1 and task_id = $2 and id = $3", [ws, rows[0].id, p.after])).rowCount === 1,
      };
    });
    const t = z.object({ head: z.string(), body: z.string(), comments: z.array(z.object({ id: z.string(), by: z.string(), body: z.string() })), cursor: z.boolean() }).nullable().parse(out);
    if (!t) return error("unknown_task", `no task #${p.task}`);
    if (!t.cursor) return error("unknown_comment", `that task has no comment ${p.after ?? ""}: read again from a \`since\` instant`);
    if (p.comment) {
      const one = t.comments[0];
      if (!one) return error("unknown_comment", `that task has no comment ${p.comment}`);
      const from = p.offset ?? 0;
      if (/[\uDC00-\uDFFF]/.test(one.body.charAt(from))) return error("bad_offset", "offset falls inside a character: use the offset the last page named");
      const page = head(one.body.slice(from), READ_FULL);
      const rest = from + page.length < one.body.length ? `\n\n(${one.body.length - from - page.length} more characters: read on with offset ${from + page.length})` : "";
      return ok(`${t.head}\n\n---\n${one.by}\n${page}${rest}`);
    }
    const shown = (c: { by: string; body: string }) => `${c.by}\n${cap(c.body, 1_000)}`;
    if (p.since !== undefined || p.after !== undefined) {
      // Oldest first: what fits the budget, then the comment to read on after, so none is missed.
      let room = READ_FULL - t.head.length;
      const kept: { id: string; text: string }[] = [];
      for (const c of t.comments) {
        room -= shown(c).length + 6;
        if (room < 0 && kept.length) break;
        kept.push({ id: c.id, text: shown(c) });
      }
      const last = kept.at(-1)?.id ?? p.after;
      const more = kept.length < t.comments.length || t.comments.length === 100;
      const next = last ? `\n\n${more ? "More comments follow: read on" : "That is every comment so far: a later check reads on"} with after ${last}.` : "\n\nNo comments since then.";
      return ok(`${[t.head, ...kept.map((c) => `---\n${c.text}`)].join("\n\n")}${next}`);
    }
    // The newest comments win the reply budget: older ones drop first, never the latest.
    let room = 14_000 - t.head.length - t.body.length;
    const kept: string[] = [];
    for (const c of t.comments) {
      room -= shown(c).length + 6;
      if (room < 0 && kept.length) break;
      kept.push(shown(c));
    }
    return ok([t.head, t.body, ...kept.reverse().map((c) => `---\n${c}`)].join("\n\n"));
  },
  run_log: async ({ e, a }, p) => {
    const log = e.runLog;
    if (!log) return error("unavailable", "this install reads no run logs");
    const view = await log(a, p.run, p.file, p.file ? (p.from ?? 0) : 0, p.file ? RUN_LOG_PAGE : RUN_LOG_BOTH);
    if ("kind" in view) return error(view.code, view.why);
    if (p.file && !view.files[p.file]) return p.file === "harness" && view.withheld ? error("not_allowed", view.withheld) : error("unknown_file", `run ${p.run} has no ${p.file} log`);
    return ok(runLogText(view, p.file, p.file ? (p.from ?? 0) : 0));
  },
  task_search: async ({ e, a, ws, read }, p) => {
    if (p.messages === true) {
      const q = p.query;
      if (q === undefined || p.marker !== undefined) return error("invalid", "`messages` searches by words: give `query`, and no `marker`");
      const zone = zoneOr(e.facts().timezone);
      // The step keeps the finished text: a replay reads it back as JSON, where a date is no longer one.
      const found = await read(async (tx) => {
        const { hits, more } = await searchMessages(tx, ws, a.agent, q, p.limit ?? 10);
        // The link is what a reply shows; the comment id is only task_get's argument, for a message the snippet cuts.
        const lines = hits.map((h) => `[${h.chat ? "Chat" : "Task"} "${cap(h.title, 80).replace(/[[\]]/g, "")}"](#/t/${taskIdentifier(h.number)}), ${dayIn(zone, h.at)}, ${who(h.author, h.authority, h.agent, a.agent, "you")}: ${h.snippet} (in full: task_get task ${h.number} comment ${h.id})`);
        return `${lines.join("\n")}${more ? "\n\nOlder matches are not shown: add words to narrow the search." : ""}`;
      });
      return ok(found || "No message matches those words.");
    }
    if ((p.marker === undefined) === (p.query === undefined)) return error("invalid", p.marker === undefined ? "the call had neither `marker` nor `query`: give one" : "give `marker` or `query`, not both");
    if (p.query !== undefined) {
      const q = p.query;
      const search = e.searchTasks;
      if (!search) return error("unavailable", "this install searches no tasks by words");
      const hits = await read((tx) => search(tx, ws, q, { limit: p.limit ?? 10, open: p.closed !== true }));
      return ok(hits.map((r) => `${r.identifier} [${r.status}] ${r.title}`).join("\n") || (p.closed ? "No task matches those words." : "No open task matches those words."));
    }
    const rows = await read(async (tx) =>
      (
        await tx.query(
          `select t.number, t.title, t.status from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
           where m.workspace_id = $1 and m.marker = any($2) and ($3::boolean or ${OPEN_TASK("t")})
           order by ${CLOSED_TASK("t")}, case when ${CLOSED_TASK("t")} then -t.number else t.number end limit ${LIST_MAX}`,
          [ws, markerForms(p.marker ?? ""), p.closed === true],
        )
      ).rows.map((r) => `#${Number(r.number)} [${String(r.status)}] ${String(r.title)}`),
    );
    return ok(z.array(z.string()).parse(rows).join("\n") || (p.closed ? "No task carries that marker." : "No open task carries that marker."));
  },
} satisfies Partial<Handlers>;

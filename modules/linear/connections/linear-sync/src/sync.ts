// src_linear writer: reads Linear through the connection's own tools (the kernel's proxy as this module, `calls:` in module.yaml), never Linear's
// API: the connector's OAuth token is bound to the MCP address. Issues updated since the cursor are re-read with a two-hour overlap (an unchanged row
// is a no-op); the first pass is baseline rows (30 days) and posts nothing. News is only what involves the owner: an issue newly assigned to them
// and comments by others on issues they own or created. A comment is new when its row is and it was made inside the window, so the overlap never posts one twice and an old discussion never floods Intake.
import type { Logger } from "pino";
import { SourceStore, tableDdl, USERS, type Row, type Table } from "@aidenhq/sdk/source-store";
import { assignedEvent, commentEvent } from "./events.js";
import { comment, cycle, issue, jsonOf, page, parseMe, project, teamKey, user, type Issue, type Page, type Person, type ToolResult } from "./map.js";

export type Call = (tool: string, args: Record<string, unknown>) => Promise<ToolResult>;
export type Post = (event: ReturnType<typeof assignedEvent> | ReturnType<typeof commentEvent>) => void;

const ISSUE: Table = {
  name: "issue", key: ["issue_id"],
  cols: { issue_id: "text", identifier: "text", title: "text", description: "text", status: "text", priority: "text", assignee_id: "text", assignee: "text", creator_id: "text", team: "text", project: "text", labels: "text[]", created_at_src: "timestamptz", source_updated_at: "timestamptz", url: "text" },
  tracked: ["title", "status", "assignee_id", "priority", "project"], scope: "team", url: "url", search: ["title", "description"],
};
const COMMENT: Table = {
  name: "comment", key: ["comment_id"],
  cols: { comment_id: "text", issue_id: "text", identifier: "text", team: "text", author_id: "text", author: "text", body: "text", created_at: "timestamptz", url: "text" },
  tracked: [], scope: "team", url: "url", search: ["body"],
};
const PROJECT: Table = {
  name: "project", key: ["project_id"],
  cols: { project_id: "text", name: "text", state: "text", lead: "text", target_date: "text", url: "text", source_updated_at: "timestamptz" },
  tracked: ["name", "state", "lead", "target_date"], url: "url",
};
const CYCLE: Table = {
  name: "cycle", key: ["cycle_id"],
  cols: { cycle_id: "text", team: "text", number: "integer", name: "text", starts_at: "text", ends_at: "text" },
  tracked: ["name", "starts_at", "ends_at"], scope: "team",
};

const common = "baseline, first_seen_at, ingested_at, seq";
export const DDL = `${tableDdl("src_linear", ISSUE)}
${tableDdl("src_linear", COMMENT)}
${tableDdl("src_linear", PROJECT)}
${tableDdl("src_linear", CYCLE)}
${tableDdl("src_linear", USERS)}
CREATE OR REPLACE VIEW src_linear.issues AS SELECT issue_id, identifier, title, description, status, priority, assignee_id, assignee, creator_id, team, project, labels, created_at_src, source_updated_at, url, ${common}, tsv FROM src_linear.issue;
COMMENT ON VIEW src_linear.issues IS 'Linear issues updated in the last 30 days, then every change (list_issues). source_updated_at is Linear''s; first_seen_at ours; baseline = from the first sync. assignee_id joins src_linear.users.user_id.';
CREATE OR REPLACE VIEW src_linear.comments AS SELECT comment_id, issue_id, identifier, team, author_id, author, body, created_at, url, ${common}, tsv FROM src_linear.comment;
COMMENT ON VIEW src_linear.comments IS 'Comments on the issues the owner is assigned or created (list_comments), not every issue.';
CREATE OR REPLACE VIEW src_linear.projects AS SELECT project_id, name, state, lead, target_date, url, source_updated_at, ${common} FROM src_linear.project;
COMMENT ON VIEW src_linear.projects IS 'Linear projects (list_projects).';
CREATE OR REPLACE VIEW src_linear.cycles AS SELECT cycle_id, team, number, name, starts_at, ends_at, ${common} FROM src_linear.cycle;
COMMENT ON VIEW src_linear.cycles IS 'Linear cycles per team (list_cycles).';
CREATE OR REPLACE VIEW src_linear.changes AS SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_linear.change;
COMMENT ON VIEW src_linear.changes IS 'Field changes after the baseline: entity issue (title, status, assignee_id, priority, project; scope = team), project or cycle.';
COMMENT ON TABLE src_linear.users IS 'Linear people by user id: name, handle and email, from list_users.';
GRANT SELECT ON src_linear.issues, src_linear.comments, src_linear.projects, src_linear.cycles, src_linear.changes, src_linear.users TO agents_open;`;

const BASELINE_DAYS = 30, LATE_WINDOW_H = 2, PAGE = 50;
/** The issue fields asked for by name (list_issues' documented `fields`), so the answer's shape never depends on a default. */
const ISSUE_FIELDS = ["id", "uuid", "title", "description", "url", "createdAt", "updatedAt", "status", "labels", "assignee", "assigneeId", "createdBy", "createdById", "project", "team", "priority"];

async function all<T>(fetch: (cursor?: string) => Promise<Page<T>>): Promise<T[]> {
  const out: T[] = [];
  for (let cursor: string | undefined, n = 0; n < 200; n++) {
    const p = await fetch(cursor);
    out.push(...p.items);
    if (!p.next) return out;
    cursor = p.next;
  }
  throw new Error("a list did not end after 200 pages");
}

/** Where the comment scan got to: the window it belongs to, the issues already read in it with the `updatedAt` they had then, and the
 * start of the scan's first pass. A pass the SDK ends at its deadline resumes at the first issue it had not reached, and an issue that
 * changed since it was read is read again (a comment added to it mid-scan would otherwise fall behind the cursor the scan saves).
 * `complete` marks a window read whole. */
type CommentScan = { key: string; done: Record<string, string>; since: string; complete?: boolean };

/** A saved scan place, or undefined when there is none or its text is not one this version wrote: a malformed value rescans, never skips. */
function parseScan(cursor: string | null): CommentScan | undefined {
  if (!cursor) return undefined;
  try {
    // as: the stored scope row is text this file wrote, and every field it reads is checked below before use.
    const v = JSON.parse(cursor) as Partial<CommentScan>;
    const done = v?.done;
    if (typeof v?.key !== "string" || typeof v.since !== "string" || !done || typeof done !== "object" || Array.isArray(done)) return undefined;
    if (!Object.values(done).every((x) => typeof x === "string")) return undefined;
    // as: every value was just checked to be a string, as the type says.
    return { key: v.key, done: done as Record<string, string>, since: v.since, complete: v.complete === true };
  } catch {
    return undefined;
  }
}

export async function syncLinear(store: SourceStore, call: Call, post: Post, log: Pick<Logger, "info">, now = Date.now()): Promise<number> {
  await store.migrate(DDL);
  const me: Person = parseMe(jsonOf("get_user", await call("get_user", { query: "me" })));
  let written = 0;
  const st = await store.scope("issues");
  const baseline = !st.baselined;
  const put = async (t: Table, row: Row, base = baseline) => {
    const r = await store.upsert(t, row, { baseline: base });
    if (r !== "same") written++;
    return r;
  };

  for (const u of await all(async (cursor) => page("list_users", jsonOf("list_users", await call("list_users", { limit: PAGE, ...(cursor ? { cursor } : {}) })), "users", (x, i) => user("list_users", x, i)))) await store.upsert(USERS, u, { baseline });
  const teams = await all(async (cursor) => page("list_teams", jsonOf("list_teams", await call("list_teams", { limit: PAGE, ...(cursor ? { cursor } : {}) })), "teams", (x, i) => teamKey("list_teams", x, i)));
  for (const t of teams) for (const c of page("list_cycles", jsonOf("list_cycles", await call("list_cycles", { teamId: t.id })), "cycles", (x, i) => cycle("list_cycles", t.key, x, i)).items) await put(CYCLE, c);
  for (const p of await all(async (cursor) => page("list_projects", jsonOf("list_projects", await call("list_projects", { limit: PAGE, ...(cursor ? { cursor } : {}) })), "projects", (x, i) => project("list_projects", x, i)))) await put(PROJECT, p);

  const since = st.cursor ? Date.parse(st.cursor) : now - BASELINE_DAYS * 86_400_000;
  // `updatedAt` is "updated after": an absolute time, the overlap behind the last pass.
  const window = new Date(since - LATE_WINDOW_H * 3_600_000).toISOString();
  const issues = await all(async (cursor) => page("list_issues", jsonOf("list_issues", await call("list_issues", { updatedAt: window, orderBy: "updatedAt", fields: ISSUE_FIELDS, limit: PAGE, ...(cursor ? { cursor } : {}) })), "issues", (x, i) => issue("list_issues", x, i)));
  const mine: Issue[] = [];
  // The baseline also holds every issue assigned to the owner whatever its age, so a row we lack for an issue assigned to them is a new assignment, not an old one first seen.
  const owned = baseline ? await all(async (cursor) => page("list_issues", jsonOf("list_issues", await call("list_issues", { assignee: "me", fields: ISSUE_FIELDS, limit: PAGE, ...(cursor ? { cursor } : {}) })), "issues", (x, i) => issue("list_issues", x, i))) : [];
  const known = new Set(issues.map((i) => i.issue_id));
  issues.push(...owned.filter((i) => !known.has(i.issue_id)));
  // News is only what came after the baseline pass (its time, saved once).
  const base = await store.scope("comments_baseline");
  // Written once, and also for an install that baselined its issues before this marker existed: a pass the SDK ends part-way is retried, and
  // a marker stamped from the retry's own `now` would move the scan's window (and throw away its saved progress) under it.
  if (!base.cursor) await store.saveScope("comments_baseline", new Date(now).toISOString(), true);
  const baselineAt = base.cursor ? Date.parse(base.cursor) : now;
  for (const i of issues) {
    // An assignment is a changed assignee on a row we hold, or an issue created after the baseline: an old issue we hold no row for (it fell outside
    // the baseline) was not assigned just now. The event goes first (its id names this state of the issue, so a repeat is a duplicate the kernel drops), then the row.
    if (!baseline && i.assignee_id === me.id) {
      const prior = (await store.pool.query(`SELECT assignee_id FROM src_linear.issue WHERE issue_id = $1`, [i.issue_id])).rows[0] as { assignee_id: string | null } | undefined;
      if (prior ? prior.assignee_id !== me.id : Date.parse(i.created_at_src ?? "") >= baselineAt) post(assignedEvent(i));
    }
    await put(ISSUE, i);
    if (i.assignee_id === me.id || i.creator_id === me.id) mine.push(i);
  }

  // Every owned issue changed in this window is scanned, the baseline's too (a cap would leave later ones unread once they age out of the overlap).
  const fromTime = Math.max(since - LATE_WINDOW_H * 3_600_000, baselineAt);
  // The SDK ends a pass at its deadline, so a first connect with thousands of owned issues cannot read them all in one pass: progress is
  // saved per issue and a pass that was ended continues at the first issue it had not read. The key is the window, built from what a retry
  // reads the same way (the baseline's start and the stored cursor, which only a completed pass moves); `now` is not in it, or a retry's new
  // `now` would throw the saved work away.
  const scanKey = `${baselineAt}|${st.cursor ?? ""}`;
  const saved = parseScan((await store.scope("comments_scan")).cursor);
  const resumed = saved?.key === scanKey ? saved : undefined;
  const done = new Map<string, string>(Object.entries(resumed?.done ?? {}));
  // The cursor is the start of the first pass that read this window, never the completing pass's: an issue read early in a scan that spans
  // passes can take a comment while the later passes run, and moving the cursor past that issue's new `updatedAt` would leave the comment
  // unread. The saved scan start keeps every issue changed during the scan inside the next pass's window.
  const scanStart = resumed?.since ?? new Date(now).toISOString();
  if (!(resumed?.complete)) {
    for (const i of mine) {
      // An issue is done only if it was read and has not changed since: a retried read is cheap (its rows are no-ops and a repeated event is dropped by the kernel).
      if (done.get(i.issue_id) === i.source_updated_at) continue;
      for (const c of await all(async (cursor) => page("list_comments", jsonOf("list_comments", await call("list_comments", { issueId: i.issue_id, ...(cursor ? { cursor } : {}) })), "comments", (x, n) => comment("list_comments", x, n)))) {
        const known = await store.pool.query(`SELECT 1 FROM src_linear.comment WHERE comment_id = $1`, [c.comment_id]);
        // News is a comment made inside the window: an issue newly assigned to the owner brings its older discussion to the warehouse alone.
        if (!baseline && !known.rowCount && (c.author_id ? c.author_id !== me.id : c.author !== me.name) && Date.parse(c.created_at) >= fromTime) post(commentEvent(i, c, me));
        await put(COMMENT, { comment_id: c.comment_id, issue_id: i.issue_id, identifier: i.identifier, team: i.team, author_id: c.author_id, author: c.author, body: c.body, created_at: c.created_at, url: c.url });
      }
      // After the issue's rows are in: a pass ended mid-issue reads that issue again next time (its writes are no-ops and its events repeat, which the kernel drops).
      done.set(i.issue_id, i.source_updated_at);
      // Every 50 issues rather than each one: the place is one row holding the ids, and re-reading at most the 49 after a checkpoint is cheaper than 3,500 rewrites.
      if (done.size % 50 === 0) await store.saveScope("comments_scan", JSON.stringify({ key: scanKey, done: Object.fromEntries(done), since: scanStart }), true);
    }
    await store.saveScope("comments_scan", JSON.stringify({ key: scanKey, done: Object.fromEntries(done), since: scanStart, complete: true }), true);
  }
  // The cursor is where the scan started, never the newest item it saw or the completing pass's start: the next pass re-reads the overlap behind it, so an update (or a comment) the vendor's list showed late is still read.
  await store.saveScope("issues", scanStart, true);
  log.info({ issues: issues.length, mine: mine.length, written }, "src_linear pass");
  return written;
}

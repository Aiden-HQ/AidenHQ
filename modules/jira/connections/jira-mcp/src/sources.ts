// src_jira writer (docs/design/sources.md), run inside jira-mcp to share its OAuth token pair. It reads through Atlassian's MCP server (site pinned by the proxy): the sign-in's "agent-interface" scopes are refused by Jira's REST and Agile APIs.
// Every 15 minutes: issues updated since the cursor (first pass: the last BASELINE_DAYS days, as baseline), read with view "full" and the field ids named: the default "compact" view drops resolution, parent and every custom field. The sprint and story-point
// custom field ids differ per site: found once a day from a sample of sprint issues (discoverFields). Hourly: boards, and every non-kanban board's sprints (id, name, state, dates, goal) and board-to-sprint mapping from the MCP board tools.
// Then the changelog queue (syncChangelogs): every issue whose changelog was not read at its current updated time, newest first, time-bounded: the backfill of old rows and the incremental follow-up are the same query.
// Weekly: issues updated in the last 30 days that Jira no longer returns are marked deleted (no delete signal). Optional one-time history backfill per listed project (history_projects, 365 days; syncHistory).
// Confluence pages share this schema, DDL and sign-in (src/confluence.ts). No LLM.
import type { Logger } from "pino";
import { capText, SourceStore, tableDdl, USERS, type Row, type Table } from "@aidenhq/sdk/source-store";

const ISSUE: Table = {
  name: "issue",
  key: ["key"],
  cols: {
    key: "text", project: "text", issue_type: "text", summary: "text", description: "text", description_truncated: "boolean", status: "text",
    status_category: "text", assignee_id: "text", assignee: "text", reporter_id: "text", priority: "text", labels: "text[]", fix_versions: "text[]",
    parent_key: "text", sprint: "text", sprint_ids: "integer[]", due_date: "date", resolution: "text", resolved_at: "timestamptz",
    created_at_src: "timestamptz", source_updated_at: "timestamptz", url: "text", deleted: "boolean", story_points: "double precision",
  },
  tracked: ["summary", "status", "assignee_id", "priority", "labels", "fix_versions", "parent_key", "sprint", "due_date", "resolution", "story_points", "deleted"],
  scope: "project",
  url: "url",
  search: ["summary", "description"],
};
const SPRINT: Table = {
  name: "sprint",
  key: ["sprint_id"],
  cols: { sprint_id: "integer", board_id: "integer", name: "text", state: "text", start_date: "timestamptz", end_date: "timestamptz", complete_date: "timestamptz", goal: "text" },
  tracked: ["name", "state", "start_date", "end_date", "goal"],
  scope: "board_id",
};

const BOARD: Table = {
  name: "board",
  key: ["board_id"],
  cols: { board_id: "integer", name: "text", type: "text", project_keys: "text[]", filter_id: "text", filter_jql: "text" },
  tracked: ["name", "type", "project_keys", "filter_jql"],
  scope: "board_id",
};
const BOARD_SPRINT: Table = {
  name: "board_sprint",
  key: ["board_id", "sprint_id"],
  cols: { board_id: "integer", sprint_id: "integer", state: "text", start_date: "timestamptz", end_date: "timestamptz", complete_date: "timestamptz" },
  tracked: ["state", "start_date", "end_date", "complete_date"],
  scope: "board_id",
};

/** One field change from an issue's history: entry_no is the entry's position in Jira's oldest-first list (history only grows, so it is stable), item_no the item inside it. */
const ISSUE_CHANGE: Table = {
  name: "issue_change",
  key: ["issue_key", "entry_no", "item_no"],
  cols: {
    issue_key: "text", entry_no: "integer", item_no: "integer", project: "text", changed_at: "timestamptz", author_id: "text", author: "text",
    field: "text", field_id: "text", from_id: "text", from_value: "text", to_id: "text", to_value: "text",
  },
  tracked: [],
  scope: "project",
};
/** Per issue: the updated time its changelog was read at and the field ids it was read with (the queue in syncChangelogs: stale, read with other ids, or missing means read it). */
const CHANGELOG_SYNC: Table = { name: "issue_changelog_sync", key: ["issue_key"], cols: { issue_key: "text", synced_for: "timestamptz", fields_key: "text" }, tracked: [] };

export const PAGE_T: Table = {
  name: "confluence_page",
  key: ["page_id"],
  cols: {
    page_id: "text", space: "text", title: "text", url: "text", owner_id: "text", owner_name: "text", last_modified_by: "text",
    created_at_src: "timestamptz", source_updated_at: "timestamptz", version: "text", body_excerpt: "text",
    summary: "text", summary_rev: "text", summary_model: "text", summary_prompt: "text", summarized_at: "timestamptz", summary_error: "text",
  },
  tracked: ["title", "version", "space", "owner_id"],
  scope: "space",
  url: "url",
  search: ["title", "summary", "body_excerpt"],
};

const common = "baseline, first_seen_at, ingested_at, seq";
export const DDL = `${tableDdl("src_jira", ISSUE)}
${tableDdl("src_jira", PAGE_T)}
${tableDdl("src_jira", SPRINT)}
${tableDdl("src_jira", USERS)}
${tableDdl("src_jira", BOARD)}
${tableDdl("src_jira", BOARD_SPRINT)}
${tableDdl("src_jira", ISSUE_CHANGE)}
${tableDdl("src_jira", CHANGELOG_SYNC)}
ALTER TABLE src_jira.issue ADD COLUMN IF NOT EXISTS story_points double precision;
CREATE OR REPLACE VIEW src_jira.issues AS
  SELECT key, project, issue_type, summary, description, description_truncated, status, status_category, assignee_id, assignee, reporter_id, priority,
    labels, fix_versions, parent_key, sprint, sprint_ids, due_date, resolution, resolved_at, created_at_src, source_updated_at, url, deleted, ${common}, tsv, story_points
  FROM src_jira.issue;
COMMENT ON VIEW src_jira.issues IS 'Jira issues on the configured site. source_updated_at is Jira''s; first_seen_at ours; baseline = from the first sync (not a recent change). sprint = the active (else latest) sprint''s name; sprint_ids (every sprint the issue was in) join src_jira.sprints; resolved_at/resolution/parent_key/story_points as Jira has them. description is plain text capped at 4 KB (description_truncated; url for the rest). deleted = gone from Jira (weekly check). People: assignee_id/reporter_id join src_jira.users. Field changes since we started watching: src_jira.changes; the full history (status, sprint, resolution, assignee, story points): src_jira.issue_changelog.';
CREATE OR REPLACE VIEW src_jira.sprints AS SELECT sprint_id, board_id, name, state, start_date, end_date, complete_date, goal, ${common} FROM src_jira.sprint;
COMMENT ON VIEW src_jira.sprints IS 'Every sprint of every board the signed-in account can list (board_id = the board it was created on): name, state active/future/closed, start, end, complete dates, goal. Hourly. Sprints on boards the account cannot see are missing (their ids stay in issues.sprint_ids).';
CREATE OR REPLACE VIEW src_jira.boards AS SELECT board_id, name, type, project_keys, filter_id, filter_jql, ${common} FROM src_jira.board;
COMMENT ON VIEW src_jira.boards IS 'Every Jira board the signed-in owner can see (type scrum or kanban; project_keys and filter_jql = what the board shows). Hourly.';
CREATE OR REPLACE VIEW src_jira.board_sprints AS SELECT board_id, sprint_id, state, start_date, end_date, complete_date, ${common} FROM src_jira.board_sprint;
COMMENT ON VIEW src_jira.board_sprints IS 'Board to sprint mapping from the board''s own sprint list (a sprint can be on several boards); join src_jira.sprints on sprint_id for name and goal. Hourly.';
CREATE OR REPLACE VIEW src_jira.changes AS
  SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_jira.change;
COMMENT ON VIEW src_jira.changes IS 'Field changes after the baseline: entity issue (scope = project key), confluence_page (scope = space key), sprint, board or board_sprint (scope = board id), with observed_at (when the sync saw it; Jira''s own time is the row''s source_updated_at).';
CREATE OR REPLACE VIEW src_jira.issue_changelog AS
  SELECT issue_key, project, changed_at, field, from_value, to_value, from_id, to_id, author_id, author, field_id, entry_no, item_no, seq, ingested_at, baseline, first_seen_at FROM src_jira.issue_change;
COMMENT ON VIEW src_jira.issue_changelog IS 'Jira''s own change history per issue (Jira''s time, not ours): status transitions (field status, from_value to to_value, e.g. In Progress to Done), sprint changes (field Sprint: from/to are the comma-separated sprint names, from_id/to_id the sprint ids that join src_jira.sprints), resolution, assignee and story points, with the author (join src_jira.users). baseline = history: an issue''s first changelog read (the backfill) and every entry older than the 30-day live window, never a recent change, so skip them unless you ask for history; first_seen_at/ingested_at are ours, changed_at is Jira''s. Read from the first sync, oldest issues last; a changed issue is re-read within the hour. Time in a status = the gap between consecutive status rows of one issue.';
CREATE OR REPLACE VIEW src_jira.confluence_pages AS
  SELECT page_id, space, title, url, owner_id, owner_name, last_modified_by, created_at_src, source_updated_at, version, body_excerpt,
    summary, summary_rev, summary_model, summary_prompt, summarized_at, ${common}, tsv
  FROM src_jira.confluence_page;
COMMENT ON VIEW src_jira.confluence_pages IS 'Confluence pages on the configured site (pages modified in the last 30 days, then every change; Confluence is not in src_docs). Metadata, the link, a search excerpt, and a short summary by a cheap model (summary_model, summary_prompt) of version summary_rev, made once the page was quiet 3 hours: a pointer for finding pages, never evidence. Read the page live (getConfluenceContent, or Glean) before quoting, claiming or acting on it. space = space key. owner_id = the page creator''s account id (join src_jira.users). baseline = from the first sync. Changes (title, version = an edit, space = moved, owner_id): src_jira.changes, entity confluence_page, scope = space.';
COMMENT ON TABLE src_jira.users IS 'Jira people by account id: display name, email (from the issue payloads, else getJiraUser; a hidden profile is retried weekly, a stored address refreshed monthly and cleared when Jira stops exposing it).';
GRANT SELECT ON src_jira.confluence_pages, src_jira.issues, src_jira.sprints, src_jira.changes, src_jira.users, src_jira.boards, src_jira.board_sprints, src_jira.issue_changelog TO agents_open;`;

export const textsOf = (r: Awaited<ReturnType<CallJira>>): string[] => (Array.isArray(r.content) ? r.content : []).filter((c: any) => c?.type === "text").map((c: any) => String(c.text));

export type CallJira = (tool: string, args: Record<string, unknown>) => Promise<{ content?: unknown; structuredContent?: unknown; isError?: boolean }>;

/** How long a search or list API may take to show an item: a sync re-reads this far behind its newest item (unchanged rows are no-ops). */
export const LATE_WINDOW_MS = 2 * 3_600_000;
export const BASELINE_DAYS = 30;
export const DAY = 86_400_000;
const PAGE = 50;

/** The search result as {issues, next}: JSON in a text block or structured content (shapes Atlassian has used). */
function searchPage(r: Awaited<ReturnType<CallJira>>): { issues: any[]; next?: string } {
  const texts = textsOf(r);
  if (r.isError) throw new Error(`Jira search failed: ${String(texts.join(" ")).slice(0, 300)}`);
  for (const cand of [r.structuredContent, ...texts.map((t) => { try { return JSON.parse(t); } catch { return undefined; } })]) {
    const o = (cand as any)?.data ?? cand;
    if (Array.isArray(o?.issues)) return { issues: o.issues, ...(o.nextPageToken && !o.isLast ? { next: o.nextPageToken } : {}) };
  }
  throw new Error(`unexpected Jira search response: ${String(texts.join(" ")).slice(0, 200)}`);
}

function plain(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === "string") return v;
  const out: string[] = [];
  const walk = (n: any) => {
    if (typeof n?.text === "string") out.push(n.text);
    for (const c of Array.isArray(n?.content) ? n.content : []) walk(c);
    if (["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(n?.type)) out.push("\n");
  };
  walk(v);
  return out.join("").trim();
}

/** The custom fields (view full): {label: {id, value}}, the first value present among the field ids given. */
function customOf(f: Record<string, any>, ...ids: (string | undefined)[]): unknown {
  for (const c of Object.values(f?.customFields ?? {}) as { id?: string; value?: unknown }[]) if (c?.id && ids.includes(c.id) && c.value != null) return c.value;
  return undefined;
}

const isPoints = (label: string) => /^story points?( estimate)?$/i.test(label.trim());
const isSprints = (v: unknown): v is any[] => Array.isArray(v) && v.length > 0 && v.every((s) => s && typeof s === "object" && "id" in s && "boardId" in s && "state" in s);

function issueRow(i: any, site: string, ids: FieldIds): Row {
  const f = i.fields ?? {};
  const raw = customOf(f, ids.sprint);
  const sprints = isSprints(raw) ? raw : [];
  const current = sprints.find((s) => s.state === "active") ?? sprints.at(-1);
  const d = capText(plain(f.description));
  const points = customOf(f, ...ids.points);
  return {
    key: i.key, project: f.project?.key ?? String(i.key).split("-")[0], issue_type: f.issuetype?.name ?? null, summary: capText(f.summary ?? null).text,
    description: d.text, description_truncated: d.truncated, status: f.status?.name ?? null, status_category: f.status?.statusCategory?.name ?? null,
    assignee_id: f.assignee?.accountId ?? null, assignee: f.assignee?.displayName ?? null, reporter_id: f.reporter?.accountId ?? null, priority: f.priority?.name ?? null,
    labels: [...(f.labels ?? [])].sort(), fix_versions: (f.fixVersions ?? []).map((v: any) => v.name).sort(), parent_key: f.parent?.key ?? null,
    // Field ids unknown because discovery failed: leave the stored sprint and points alone rather than clear them.
    ...(ids.failed ? {} : { sprint: current?.name ?? null, sprint_ids: sprints.map((s) => Number(s.id)).filter(Number.isFinite), story_points: Number.isFinite(Number(points)) && points != null ? Number(points) : null }),
    due_date: f.duedate ?? null,
    resolution: f.resolution?.name ?? null, resolved_at: f.resolutiondate ?? null, created_at_src: f.created ?? null, source_updated_at: f.updated ?? null,
    url: `${site.replace(/\/$/, "")}/browse/${i.key}`, deleted: false,
  };
}

/** The ids of this site's sprint and story-point custom fields (they differ per site), as found by discoverFields; absent when the site has none. */
type FieldIds = { sprint?: string; points: string[]; failed?: boolean };
/** Bump when the fields or view the issue read uses change: the changelog queue reads every stored issue again (fieldsKey). */
const ISSUE_READ_REV = 2;
const ISSUE_FIELDS = ["summary", "description", "status", "assignee", "reporter", "creator", "priority", "issuetype", "created", "updated", "labels", "fixVersions", "project", "duedate", "parent", "resolution", "resolutiondate"];
const FIELD_TTL_MS = DAY;
const discovered = new WeakMap<CallJira, { at: number; ids: FieldIds }>();

/**
 * Field ids from a sample of recent sprint issues read with every field (Jira's field list is not offered through the MCP): the sprint field is the custom field holding sprint objects, the story-point field the one labelled
 * "Story Points" or "Story point estimate". Kept a day. A field a site lacks (no Jira Software) is kept as none. Any other failed lookup (a throttled call) is logged and not kept: issues are read without those fields, their stored sprint and points are left as they are, and the changelog queue waits.
 */
async function discoverFields(call: CallJira, now = Date.now(), log?: Pick<Logger, "warn">): Promise<FieldIds> {
  const hit = discovered.get(call);
  if (hit && now - hit.at < FIELD_TTL_MS) return hit.ids;
  const ids: FieldIds = { points: [] };
  const sample = async (jql: string) => searchPage(await call("searchJiraIssuesUsingJql", { jql, fields: ["*all"], maxResults: 25, view: "evidence" })).issues;
  const learn = (issues: any[]) => {
    for (const i of issues)
      for (const [label, c] of Object.entries(i.fields?.customFields ?? {}) as [string, { id?: string; value?: unknown }][]) {
        if (typeof c?.id !== "string") continue;
        if (!ids.sprint && isSprints(c.value)) ids.sprint = c.id;
        if (isPoints(label) && !ids.points.includes(c.id)) ids.points.push(c.id); // company- and team-managed projects can use different fields
      }
  };
  try {
    // The sprint field and Atlassian's two built-in story-point names (points on projects without sprints, e.g. kanban). A site without Jira Software answers that the field does not exist: an answer (none), kept; any other failure (a throttled call) is not.
    for (const jql of ["sprint is not EMPTY", '"Story Points" is not EMPTY', '"Story point estimate" is not EMPTY'])
      learn(await sample(`${jql} ORDER BY updated DESC`).catch((err) => (/does not exist/i.test(String(err)) ? [] : Promise.reject(err))));
  } catch (err) {
    log?.warn({ err: String(err).slice(0, 200) }, "src_jira: sprint and story-point fields not found, issues are read without them and the changelog waits");
    return { points: [], failed: true };
  }
  discovered.set(call, { at: now, ids });
  return ids;
}

const fieldsKey = (ids: FieldIds) => [`rev${ISSUE_READ_REV}`, ids.sprint ?? "", ...[...ids.points].sort()].join(",");
const fieldsFor = (ids: FieldIds) => [...ISSUE_FIELDS, ...(ids.sprint ? [ids.sprint] : []), ...ids.points];

async function* search(call: CallJira, jql: string, fields: string[], view: "compact" | "full" = "compact"): AsyncGenerator<any> {
  let next: string | undefined;
  do {
    const p = searchPage(await call("searchJiraIssuesUsingJql", { jql, fields, maxResults: PAGE, view, ...(next ? { nextPageToken: next } : {}) }));
    for (const i of p.issues) yield i;
    next = p.next;
  } while (next);
}

/** Writes the issue row and its people; the row's upsert result. */
async function putIssue(put: (t: Table, row: Row, baseline: boolean) => Promise<string>, i: any, site: string, ids: FieldIds, baseline: boolean): Promise<string> {
  const f = i.fields ?? {};
  const r = await put(ISSUE, issueRow(i, site, ids), baseline);
  for (const u of [f.assignee, f.reporter, f.creator].filter((u: any) => u?.accountId))
    await put(USERS, { user_id: u.accountId, display_name: u.displayName ?? null, ...(u.emailAddress ? { email: u.emailAddress } : {}), is_bot: u.accountType === "app" }, false);
  return r;
}

const fullSearch = (call: CallJira, jql: string, ids: FieldIds) => search(call, jql, fieldsFor(ids), "full");

/** When each account's email was last looked up: a stored address is refreshed monthly, a person whose profile hides theirs is retried weekly. */
const askedAt = new Map<string, number>();
const EMAIL_RETRY_MS = 7 * DAY;
const EMAIL_REFRESH_MS = 30 * DAY;
const EMAILS_PER_PASS = 50;
const EMAIL_BUDGET_MS = 60_000;

/**
 * Emails for src_jira.users (Jira hides emailAddress in issue payloads; getJiraUser with read:account returns it). A person without an address is asked at most weekly, one with an address monthly; address-less people go first
 * (the people matcher can't link them), bounded by EMAILS_PER_PASS and EMAIL_BUDGET_MS. A failed lookup is skipped, a profile that stops exposing an address has the stored one cleared.
 * Own ingest_run, run even when the issue search failed: Confluence page owners land in this table too.
 */
export async function syncUserEmails(store: SourceStore, call: CallJira, now = Date.now()): Promise<number> {
  await store.migrate(DDL);
  const { rows } = await store.pool.query(`SELECT user_id, email FROM src_jira.users WHERE is_bot IS NOT TRUE ORDER BY email IS NOT NULL, user_id`);
  const started = Date.now();
  let n = 0;
  let written = 0;
  for (const { user_id, email: known } of rows as { user_id: string; email: string | null }[]) {
    if (n >= EMAILS_PER_PASS || Date.now() - started >= EMAIL_BUDGET_MS) break; // the rest wait for the next pass
    const last = askedAt.get(user_id);
    if (last != null && now - last < (known ? EMAIL_REFRESH_MS : EMAIL_RETRY_MS)) continue;
    askedAt.set(user_id, now);
    n++;
    // A failed lookup (a deleted account, a rate limit) never fails the pass; the person is asked again after the retry window.
    const found = await call("getJiraUser", { accountId: user_id })
      .then((r) => ({ ok: true as const, email: toolJson(r, "getJiraUser")?.emailAddress }))
      .catch(() => ({ ok: false as const }));
    if (!found.ok) continue;
    // An answer without an address clears one the profile used to expose: it is no longer Jira's to give, so it is no longer ours to keep.
    const email = typeof found.email === "string" && found.email.includes("@") ? found.email : null;
    if (email !== known) {
      await store.upsert(USERS, { user_id, email }, { baseline: false });
      written++;
    }
  }
  return written;
}

class Refused extends Error {}

export async function syncJira(store: SourceStore, call: CallJira, site: string, now = Date.now(), log?: Pick<Logger, "warn">): Promise<number> {
  await store.migrate(DDL);
  const ids = await discoverFields(call, now, log);
  let written = 0;
  const put = async (t: Table, row: Row, baseline: boolean) => {
    const r = await store.upsert(t, row, { baseline });
    if (r !== "same") written++;
    return r;
  };
  const st = await store.scope("issues");
  const baseline = !st.baselined;
  const since = st.cursor ? Date.parse(st.cursor) : now - BASELINE_DAYS * DAY;
  const minutes = Math.ceil((now - since + LATE_WINDOW_MS) / 60_000); // re-reads the late-item window: unchanged rows are no-ops
  let newest = st.cursor ?? new Date(since).toISOString();
  for await (const i of fullSearch(call, `updated >= -${minutes}m ORDER BY updated ASC`, ids)) {
    await putIssue(put, i, site, ids, baseline);
    const u = i.fields?.updated;
    if (u && Date.parse(u) > Date.parse(newest)) newest = new Date(Date.parse(u)).toISOString();
  }
  await store.saveScope("issues", newest, true);

  const rec = await store.scope("reconcile");
  if (rec.baselined && now - Date.parse(rec.cursor ?? "") < 7 * DAY) return written;
  let checkedAt = now;
  if (rec.baselined) {
    // Its own ingest_run: a refused check is visible there and doesn't fail the issue sync; a failed search is retried tomorrow, a refusal waits the week.
    await store
      .run("jira", "reconcile", async () => {
        const live = new Set<string>();
        for await (const i of search(call, "updated >= -30d ORDER BY updated ASC", ["updated"])) live.add(i.key);
        const ours = await store.pool.query(`SELECT key FROM src_jira.issue WHERE NOT deleted AND source_updated_at > now() - interval '28 days'`);
        const gone = ours.rows.map((r: { key: string }) => r.key).filter((k: string) => !live.has(k));
        // Deletes are rare: an empty or short answer (paging not followed, a permission change) must not tombstone the site.
        if (ours.rows.length && (!live.size || gone.length > Math.max(5, ours.rows.length * 0.1))) throw new Refused(`delete check refused: ${gone.length} of ${ours.rows.length} recent issues missing from Jira's answer (${live.size} returned)`);
        for (const key of gone) await put(ISSUE, { key, deleted: true }, false);
        return gone.length;
      })
      .catch((err) => void (err instanceof Refused || (checkedAt = now - 6 * DAY)));
  }
  await store.saveScope("reconcile", new Date(checkedAt).toISOString(), true);
  return written;
}

/** A history pass stops starting new work after this long; the next pass resumes from the project's cursor. */
const HISTORY_BUDGET_MS = 5 * 60_000;

/**
 * One-time backfill of quiet projects' history (the live pass only reaches back BASELINE_DAYS): per listed project, issues updated in the last `days`, oldest first, as baseline rows. Resumable and time-bounded: the cursor is saved
 * as it goes and the project is marked done only when its search ended; a project that errors is logged and skipped. Returns rows written with a difference.
 */
export async function syncHistory(store: SourceStore, call: CallJira, site: string, projects: string[], days: number, now = Date.now(), budgetMs = HISTORY_BUDGET_MS, log?: Pick<Logger, "warn">): Promise<number> {
  await store.migrate(DDL);
  const ids = await discoverFields(call, now, log);
  let written = 0;
  const started = Date.now();
  const put = async (t: Table, row: Row, baseline: boolean) => {
    const r = await store.upsert(t, row, { baseline });
    if (r !== "same") written++;
    return r;
  };
  for (const project of projects) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(project)) {
      log?.warn({ project }, "src_jira history: not a project key, skipped");
      continue;
    }
    const scope = `history:${project}`;
    const st = await store.scope(scope);
    if (st.baselined) continue;
    if (Date.now() - started >= budgetMs) break;
    let newest = st.cursor ?? new Date(now - days * DAY).toISOString();
    let done = false;
    try {
      const minutes = Math.ceil((now - Date.parse(newest)) / 60_000) + 5; // a short overlap: a resumed pass must reach its cursor inside the budget, and this is a one-time backfill of old issues
      done = true;
      for await (const i of fullSearch(call, `project = "${project}" AND updated >= -${minutes}m ORDER BY updated ASC`, ids)) {
        await putIssue(put, i, site, ids, true);
        const u = Date.parse(i.fields?.updated);
        if (u > Date.parse(newest)) newest = new Date(u).toISOString();
        if (Date.now() - started >= budgetMs) {
          done = false;
          break;
        }
      }
    } catch (err) {
      done = false;
      log?.warn({ project, err: String(err).slice(0, 200) }, "src_jira history: project failed, will resume");
    }
    await store.saveScope(scope, newest, done);
  }
  return written;
}

export function toolJson(r: Awaited<ReturnType<CallJira>>, tool: string): any {
  const texts = textsOf(r);
  if (r.isError) throw new Error(`${tool} failed: ${texts.join(" ").slice(0, 300)}`);
  for (const cand of [r.structuredContent, ...texts.map((t) => { try { return JSON.parse(t); } catch { return undefined; } })]) if (cand != null) return (cand as any).data ?? cand;
  throw new Error(`unexpected ${tool} response: ${texts.join(" ").slice(0, 200)}`);
}

const listOf = (o: any, name: string): any[] => (Array.isArray(o) ? o : Array.isArray(o?.[name]) ? o[name] : Array.isArray(o?.values) ? o.values : []);

/** Every page of a board tool: pages on only when the answer says there is more (isLast false, or total above what we hold). */
async function pages(call: CallJira, tool: string, args: Record<string, unknown>, name: string): Promise<any[]> {
  const out: any[] = [];
  for (;;) {
    const o = toolJson(await call(tool, { ...args, ...(out.length ? { startAt: out.length } : {}) }), tool);
    const got = listOf(o, name);
    out.push(...got);
    if (!got.length || (o?.isLast !== false && !(Number(o?.total) > out.length))) return out;
  }
}

export async function syncBoards(store: SourceStore, call: CallJira, now = Date.now(), log?: Pick<Logger, "warn">): Promise<number> {
  await store.migrate(DDL);
  let written = 0;
  const failed: string[] = [];
  const put = async (t: Table, row: Row, baseline: boolean) => {
    const r = await store.upsert(t, row, { baseline });
    if (r !== "same") written++;
    return r;
  };
  const baseline = !(await store.scope("boards")).baselined;
  const sprintBaseline = !(await store.scope("sprints")).baselined;
  const boards = await pages(call, "listJiraBoards", {}, "boards");
  // An empty list means the tool is gated or the account sees no boards: say so rather than record an empty pass.
  if (!boards.length) throw new Error("listJiraBoards returned no boards (does the signed-in account have Jira Software access?)");
  for (const b of boards) {
    const id = Number(b.id ?? b.boardId);
    if (!Number.isFinite(id)) continue;
    const cfg = toolJson(await call("getJiraBoardConfig", { boardId: id }), "getJiraBoardConfig");
    const keys = new Set<string>();
    for (const p of [...listOf(b.projects, "projects"), b.location, ...listOf(cfg.projects, "projects"), cfg.location]) {
      const k = p?.projectKey ?? p?.key;
      if (typeof k === "string") keys.add(k);
    }
    const f = cfg.filter ?? b.filter ?? {};
    await put(BOARD, { board_id: id, name: b.name ?? cfg.name ?? null, type: b.type ?? cfg.type ?? null, project_keys: [...keys].sort(), filter_id: f.id != null ? String(f.id) : null, filter_jql: capText(f.query ?? f.jql ?? null).text }, baseline);
    // Kanban boards have no sprints; any other type may (company-managed "scrum", team-managed "simple"). A board with sprints switched off answers 400: expected, not a failure; any other board's error doesn't fail the pass.
    if (String(b.type ?? cfg.type ?? "").toLowerCase() === "kanban") continue;
    const sprints = await pages(call, "listJiraBoardSprints", { boardId: id }, "sprints").catch((err) => (/does not support sprints/i.test(String(err)) || failed.push(`${id}: ${String(err).slice(0, 120)}`), []));
    for (const s of sprints) {
      const sid = Number(s.id);
      if (!Number.isFinite(sid)) continue;
      await put(BOARD_SPRINT, { board_id: id, sprint_id: sid, state: s.state ?? null, start_date: s.startDate ?? null, end_date: s.endDate ?? null, complete_date: s.completeDate ?? null }, baseline);
      await put(SPRINT, { sprint_id: sid, board_id: Number(s.originBoardId) || id, name: s.name ?? null, state: s.state ?? null, start_date: s.startDate ?? null, end_date: s.endDate ?? null, complete_date: s.completeDate ?? null, goal: s.goal || null }, sprintBaseline);
    }
  }
  if (failed.length) log?.warn({ boards: failed }, "src_jira: some boards' sprints couldn't be read");
  await store.saveScope("boards", new Date(now).toISOString(), true);
  await store.saveScope("sprints", null, true);
  return written;
}

/** A changelog pass stops starting new issues after this long; the queue is the table itself, so the next pass picks up where this one stopped. */
const CHANGELOG_BUDGET_MS = 4 * 60_000;
const CHANGELOG_BATCH = 50;
const CHANGELOG_PAGE = 50;
/** A pause between issues: the backfill reads thousands of changelogs one call each, and Atlassian's per-user rate limit is not published. */
const CHANGELOG_PACE_MS = 200;
const SIMPLE_FIELDS = new Set(["status", "resolution", "assignee"]);

/** Jira answers 404 for an issue that is gone or hidden; any other failure (authorization, the MCP session, a rate limit) may pass. */
const permanent = (err: unknown) => /Issue does not exist or you do not have permission/i.test(String(err));

/** The changelog items worth keeping: status, resolution, assignee, and the sprint and story-point fields by their ids. */
function keptItems(it: any, ids: FieldIds): boolean {
  return (ids.sprint != null && it?.fieldId === ids.sprint) || ids.points.includes(it?.fieldId) || SIMPLE_FIELDS.has(String(it?.field).toLowerCase());
}

/**
 * Reads the issue's history page by page; false when the deadline came first (its pages so far are kept, the issue stays queued).
 * `firstRead`: the issue's changelog was never read, so its whole history is a baseline (`baseline = true`); otherwise only entries
 * older than `historyBefore` are history and the rest are news, so a consumer reading by `ingested_at` doesn't get the backfill as change.
 */
async function readChangelog(put: (t: Table, row: Row, baseline: boolean) => Promise<string>, call: CallJira, key: string, ids: FieldIds, deadline: number, firstRead: boolean, historyBefore: number): Promise<boolean> {
  const project = key.split("-")[0];
  for (let at = 0; ; ) {
    if (at > 0 && Date.now() >= deadline) return false;
    const o = toolJson(await call("listJiraIssueChangelogs", { issueIdOrKey: key, startAt: at, maxResults: CHANGELOG_PAGE }), "listJiraIssueChangelogs");
    if (!Array.isArray(o?.values)) throw new Error(`unexpected listJiraIssueChangelogs response for ${key}`);
    const entries: any[] = o.values;
    for (const [n, e] of entries.entries())
      for (const [k, it] of (e.items ?? []).entries()) {
        if (!keptItems(it, ids)) continue;
        await put(ISSUE_CHANGE, {
          issue_key: key, entry_no: at + n, item_no: k, project, changed_at: e.created ?? null, author_id: e.author?.accountId ?? null, author: e.author?.displayName ?? null,
          field: it.field ?? null, field_id: it.fieldId ?? null, from_id: it.from ?? null, from_value: capText(it.fromString ?? null, 1024).text, to_id: it.to ?? null, to_value: capText(Object.hasOwn(it, "toString") ? it.toString : null, 1024).text, // own key: a missing one reads Object.prototype.toString
        }, firstRead || !(Date.parse(String(e.created ?? "")) > historyBefore));
      }
    at += entries.length;
    if (!entries.length || o.isLast === true || (o.isLast === undefined && !(Number(o.total) > at))) return true;
  }
}

/**
 * The changelog queue: issues whose changelog was not read at their current updated time (never read: the backfill of rows from before this existed or from a history pass; stale: an edit since), newest first.
 * Each batch re-reads the issues in full first (rows written by an older sync lack resolution, parent and sprint; written as baseline, so no field change is logged), then each issue's changelog, then marks the issue read.
 * Time-bounded; a transient error skips that issue until the next pass, a permanent one (the issue is gone or hidden) marks it read. Returns rows written; throws when issues failed so the ingest run shows it.
 */
export async function syncChangelogs(store: SourceStore, call: CallJira, site: string, now = Date.now(), budgetMs = CHANGELOG_BUDGET_MS, log?: Pick<Logger, "warn">, paceMs = CHANGELOG_PACE_MS): Promise<number> {
  await store.migrate(DDL);
  const ids = await discoverFields(call, now, log);
  if (ids.failed) throw new Error("sprint and story-point fields not discovered; the changelog queue waits");
  let written = 0;
  const put = async (t: Table, row: Row, baseline: boolean) => {
    const r = await store.upsert(t, row, { baseline });
    if (r !== "same") written++;
    return r;
  };
  const started = Date.now();
  const deadline = started + budgetMs;
  const skipped: string[] = [];
  let failures = 0;
  while (Date.now() - started < budgetMs) {
    const { rows } = await store.pool.query(
      `SELECT i.key, i.source_updated_at, s.issue_key IS NULL AS first FROM src_jira.issue i LEFT JOIN src_jira.issue_changelog_sync s ON s.issue_key = i.key
       WHERE NOT i.deleted AND (s.issue_key IS NULL OR s.synced_for IS DISTINCT FROM i.source_updated_at OR s.fields_key IS DISTINCT FROM $2) AND i.key <> ALL($1::text[])
       ORDER BY i.source_updated_at DESC NULLS LAST LIMIT ${CHANGELOG_BATCH}`,
      [skipped, fieldsKey(ids)],
    );
    if (!rows.length) break;
    const batch = rows as { key: string; source_updated_at: Date | null; first: boolean }[];
    // An issue whose changelog was never read arrives as history; one read before only has news in this window.
    const historyBefore = now - BASELINE_DAYS * DAY;
    // Only the revision the queue holds is written here, silently; a newer one is the live sync's to log.
    const held = new Map(batch.map((r) => [r.key, r.source_updated_at?.getTime() ?? null]));
    for await (const i of fullSearch(call, `key in (${batch.map((r) => `"${r.key}"`).join(",")})`, ids)) {
      const at = held.get(i.key);
      if (at === null || at === Date.parse(i.fields?.updated)) await putIssue(put, i, site, ids, true);
    }
    for (const r of batch) {
      if (Date.now() - started >= budgetMs) break;
      try {
        if (!(await readChangelog(put, call, r.key, ids, deadline, r.first, historyBefore))) break;
      } catch (err) {
        if (!permanent(err)) {
          failures++;
          skipped.push(r.key);
          log?.warn({ key: r.key, err: String(err).slice(0, 200) }, "src_jira changelog: issue skipped until the next pass");
          continue;
        }
      }
      await put(CHANGELOG_SYNC, { issue_key: r.key, synced_for: r.source_updated_at, fields_key: fieldsKey(ids) }, true);
      if (paceMs) await new Promise((res) => setTimeout(res, paceMs));
    }
  }
  if (failures) throw new Error(`${failures} issues' changelogs could not be read (will retry)`);
  return written;
}

export function startSync(store: SourceStore, call: CallJira, site: string, log: Logger, history: { projects: string[]; days: number } = { projects: [], days: 365 }, everyMs = 15 * 60_000, boardsEveryMs = 60 * 60_000): void {
  SourceStore.schedule("src_jira sync", async () => {
    try {
      const rows = await store.run("jira", "issues", () => syncJira(store, call, site, Date.now(), log));
      log.info({ rows }, "src_jira sync done");
    } catch (err) {
      log.warn({ err: String(err).slice(0, 300) }, "src_jira sync failed");
    }
    // Email enrichment runs whether or not the issue search did (Confluence page owners land in src_jira.users too); its own ingest_run, never fails the pass.
    await store.run("jira", "user_emails", () => syncUserEmails(store, call)).catch((err) => log.warn({ err: String(err).slice(0, 300) }, "src_jira user emails failed"));
    // The changelog queue (the backfill and the follow-up of every edit): its own ingest_run, never fails the live pass.
    await store.run("jira", "changelog", () => syncChangelogs(store, call, site, Date.now(), CHANGELOG_BUDGET_MS, log)).catch((err) => log.warn({ err: String(err).slice(0, 300) }, "src_jira changelog failed"));
    // The listed projects' history, once each (resumes across passes); its own ingest_run, and never fails the live pass.
    if (history.projects.length)
      await store.run("jira", "history", () => syncHistory(store, call, site, history.projects, history.days, Date.now(), HISTORY_BUDGET_MS, log)).catch((err) => log.warn({ err: String(err).slice(0, 300) }, "src_jira history failed"));
  }, { everyMs, log });
  SourceStore.schedule("src_jira boards sync", () => store.run("jira", "boards", () => syncBoards(store, call, Date.now(), log)), { everyMs: boardsEveryMs, firstMs: 120_000, log });
}

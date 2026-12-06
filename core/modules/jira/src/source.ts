// src_jira: Jira issues, boards and sprints, issue changelogs and Confluence pages, read through the Atlassian MCP connection's own read
// tools (the module's own connection, read tools only), never Jira's REST API: the sign-in's agent-interface scopes are refused there.
// One scope per kind of read, each with its own cadence: `issues` (updated since the cursor, a 2 h overlap), `boards` (hourly), `changelog`
// (the queue of issues whose changelog was not read at their current `updated`), `user_emails`, `reconcile` (weekly: issues Jira no longer
// returns), `confluence`, and one-time `history:<project>` walks. No LLM: ingest is code. Confluence page summaries are not ingest; their
// columns are declared and left to the summaries routine.
import { capText, readOwn, readSetting, readTool, USERS, type FetchFrom, type HostApi, type Item, type Json, type Page, type Row, type ScopeDecl, type SourceDecl, type SourceImpl, type Table, z } from "@aidenhq/core-sdk";
import { ChangelogPage, changeRows, confluencePage, DAY, fieldsFor, iso, siteCloudId, fieldsKey, issueRow, learnFields, listOf, MINUTE, pageRow, peopleOf, searchKeys, searchPage, toolData, type FieldIds, type Issue } from "./map.ts";

const CONNECTION = "jira";
const FEATURES = ["apps-platform"];
const HOUR = 3_600_000;
const OVERLAP_MS = 2 * HOUR;
const PAGE = 50;
const EPOCH = "1970-01-01T00:00:00.000Z";
const FIELD_TTL_MS = DAY;
// A pass lasts at most this long (the runner's own budget).
const PASS_MS = 10 * MINUTE;
const EMAIL_RETRY_MS = 7 * DAY;
const EMAIL_REFRESH_MS = 30 * DAY;
const EMAILS_PER_PASS = 50;
const CHANGELOG_BATCH = 50;
const CHANGELOG_PAGE = 50;
const HISTORY_DAYS = 365;
const EVERY = { issues: 15 * MINUTE, confluence: 15 * MINUTE, boards: HOUR, changelog: 15 * MINUTE, user_emails: 15 * MINUTE, reconcile: 7 * DAY };

const ISSUE: Table = {
  name: "issue", key: ["key"],
  cols: {
    key: "text", project: "text", issue_type: "text", summary: "text", description: "text", description_truncated: "boolean", status: "text",
    status_category: "text", assignee_id: "text", assignee: "text", reporter_id: "text", priority: "text", labels: "text[]", fix_versions: "text[]",
    parent_key: "text", sprint: "text", sprint_ids: "integer[]", due_date: "date", resolution: "text", resolved_at: "timestamptz",
    created_at_src: "timestamptz", source_updated_at: "timestamptz", url: "text", deleted: "boolean", story_points: "double precision",
  },
  tracked: ["summary", "status", "assignee_id", "priority", "labels", "fix_versions", "parent_key", "sprint", "due_date", "resolution", "story_points", "deleted"],
  scope: "project", url: "url", search: ["summary", "description"], deleted: "deleted", edited: "source_updated_at",
};
const SPRINT: Table = {
  name: "sprint", key: ["sprint_id"],
  cols: { sprint_id: "integer", board_id: "integer", name: "text", state: "text", start_date: "timestamptz", end_date: "timestamptz", complete_date: "timestamptz", goal: "text" },
  tracked: ["name", "state", "start_date", "end_date", "goal"], scope: "board_id",
};
const BOARD: Table = {
  name: "board", key: ["board_id"],
  cols: { board_id: "integer", name: "text", type: "text", project_keys: "text[]", filter_id: "text", filter_jql: "text" },
  tracked: ["name", "type", "project_keys", "filter_jql"], scope: "board_id",
};
const BOARD_SPRINT: Table = {
  name: "board_sprint", key: ["board_id", "sprint_id"],
  cols: { board_id: "integer", sprint_id: "integer", state: "text", start_date: "timestamptz", end_date: "timestamptz", complete_date: "timestamptz" },
  tracked: ["state", "start_date", "end_date", "complete_date"], scope: "board_id",
};
// One field change from an issue's history: entry_no is the entry's position in Jira's oldest-first list (history only grows, so it is stable), item_no the item inside it.
const ISSUE_CHANGE: Table = {
  name: "issue_change", key: ["issue_key", "entry_no", "item_no"],
  cols: {
    issue_key: "text", entry_no: "integer", item_no: "integer", project: "text", changed_at: "timestamptz", author_id: "text", author: "text",
    field: "text", field_id: "text", from_id: "text", from_value: "text", to_id: "text", to_value: "text",
  },
  tracked: [], scope: "project",
};
// Per issue: the updated time its changelog was read at and the field ids it was read with (the queue: stale, read with other ids, or missing means read it).
const CHANGELOG_SYNC: Table = { name: "issue_changelog_sync", key: ["issue_key"], cols: { issue_key: "text", synced_for: "timestamptz", fields_key: "text" }, tracked: [] };
const PAGE_T: Table = {
  name: "confluence_page", key: ["page_id"],
  cols: {
    page_id: "text", space: "text", title: "text", url: "text", owner_id: "text", owner_name: "text", last_modified_by: "text",
    created_at_src: "timestamptz", source_updated_at: "timestamptz", version: "text", body_excerpt: "text",
    summary: "text", summary_rev: "text", summary_model: "text", summary_prompt: "text", summarized_at: "timestamptz", summary_error: "text",
  },
  tracked: ["title", "version", "space", "owner_id"], scope: "space", url: "url", search: ["title", "summary", "body_excerpt"],
};

const common = "baseline, first_seen_at, ingested_at, seq";
export const decl: SourceDecl = {
  name: "jira",
  // Nothing here is read by a feature module: every stream is the bulk-ingest toggle's (or an enabled app's), people apart.
  tables: [ISSUE, PAGE_T, SPRINT, { ...USERS, requiredBy: FEATURES }, BOARD, BOARD_SPRINT, ISSUE_CHANGE, CHANGELOG_SYNC],
  views: [
    {
      name: "issues",
      select: `SELECT key, project, issue_type, summary, description, description_truncated, status, status_category, assignee_id, assignee, reporter_id, priority,
    labels, fix_versions, parent_key, sprint, sprint_ids, due_date, resolution, resolved_at, created_at_src, source_updated_at, url, deleted, ${common}, tsv, story_points
  FROM src_jira.issue`,
      comment: "Jira issues on the configured site. source_updated_at is Jira's; first_seen_at ours; baseline = from the first sync (not a recent change). sprint = the active (else latest) sprint's name; sprint_ids (every sprint the issue was in) join src_jira.sprints; resolved_at/resolution/parent_key/story_points as Jira has them. description is plain text capped at 4 KB (description_truncated; url for the rest). deleted = gone from Jira (weekly check). People: assignee_id/reporter_id join src_jira.users. Field changes since we started watching: src_jira.changes; the full history (status, sprint, resolution, assignee, story points): src_jira.issue_changelog.",
    },
    { name: "sprints", select: `SELECT sprint_id, board_id, name, state, start_date, end_date, complete_date, goal, ${common} FROM src_jira.sprint`, comment: "Every sprint of every board the signed-in account can list (board_id = the board it was created on): name, state active/future/closed, start, end, complete dates, goal. Hourly. Sprints on boards the account cannot see are missing (their ids stay in issues.sprint_ids)." },
    { name: "boards", select: `SELECT board_id, name, type, project_keys, filter_id, filter_jql, ${common} FROM src_jira.board`, comment: "Every Jira board the signed-in owner can see (type scrum or kanban; project_keys and filter_jql = what the board shows). Hourly." },
    { name: "board_sprints", select: `SELECT board_id, sprint_id, state, start_date, end_date, complete_date, ${common} FROM src_jira.board_sprint`, comment: "Board to sprint mapping from the board's own sprint list (a sprint can be on several boards); join src_jira.sprints on sprint_id for name and goal. Hourly." },
    {
      name: "changes",
      select: "SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_jira.change",
      comment: "Field changes after the baseline: entity issue (scope = project key), confluence_page (scope = space key), sprint, board or board_sprint (scope = board id), with observed_at (when the sync saw it; Jira's own time is the row's source_updated_at).",
    },
    {
      name: "issue_changelog",
      select: "SELECT issue_key, project, changed_at, field, from_value, to_value, from_id, to_id, author_id, author, field_id, entry_no, item_no, seq, ingested_at, baseline, first_seen_at FROM src_jira.issue_change",
      comment: "Jira's own change history per issue (Jira's time, not ours): status transitions (field status, from_value to to_value, e.g. In Progress to Done), sprint changes (field Sprint: from/to are the comma-separated sprint names, from_id/to_id the sprint ids that join src_jira.sprints), resolution, assignee and story points, with the author (join src_jira.users). baseline = history: an issue's first changelog read (the backfill) and every entry older than the 30-day live window, never a recent change, so skip them unless you ask for history; first_seen_at/ingested_at are ours, changed_at is Jira's. Read from the first sync, oldest issues last; a changed issue is re-read within the hour. Time in a status = the gap between consecutive status rows of one issue.",
    },
    {
      name: "confluence_pages",
      select: `SELECT page_id, space, title, url, owner_id, owner_name, last_modified_by, created_at_src, source_updated_at, version, body_excerpt,
    summary, summary_rev, summary_model, summary_prompt, summarized_at, ${common}, tsv
  FROM src_jira.confluence_page`,
      comment: "Confluence pages on the configured site (pages modified in the last 30 days, then every change; Confluence is not in src_docs). Metadata, the link, a search excerpt, and a short summary by a cheap model (summary_model, summary_prompt) of version summary_rev, made once the page was quiet 3 hours: a pointer for finding pages, never evidence. Read the page live (getConfluenceContent, or Glean) before quoting, claiming or acting on it. space = space key. owner_id = the page creator's account id (join src_jira.users). baseline = from the first sync. Changes (title, version = an edit, space = moved, owner_id): src_jira.changes, entity confluence_page, scope = space.",
    },
  ],
  reads: {
    // Stored issues whose changelog was not read at their current `updated` (or with the current fields key), newest first. $2 the fields key, $3 keys skipped this pass.
    changelog_queue: `SELECT i.key, i.source_updated_at, s.issue_key IS NULL AS first FROM src_jira.issue i
      LEFT JOIN src_jira.issue_changelog_sync s ON s.workspace_id = i.workspace_id AND s.issue_key = i.key
      WHERE i.workspace_id = $1 AND NOT i.deleted AND (s.issue_key IS NULL OR s.synced_for IS DISTINCT FROM i.source_updated_at OR s.fields_key IS DISTINCT FROM $2) AND i.key <> ALL($3::text[])
      ORDER BY i.source_updated_at DESC NULLS LAST LIMIT ${CHANGELOG_BATCH}`,
    // Issues we hold that were updated since $2 and not deleted.
    recent_issues: "SELECT key FROM src_jira.issue WHERE workspace_id = $1 AND NOT deleted AND source_updated_at > $2::timestamptz",
    users_to_ask: "SELECT user_id, email FROM src_jira.users WHERE workspace_id = $1 AND is_bot IS NOT TRUE ORDER BY email IS NOT NULL, user_id",
  },
  cursor: "time",
  overlapMs: OVERLAP_MS,
  historyDays: 30,
  everyMs: 15 * MINUTE,
};

type Obj = Record<string, unknown>;
const call = (ctx: HostApi, tool: string, args: Obj) => readTool(ctx, CONNECTION, tool, args);
// The site and the listed history projects are the module's settings (strings; projects comma-separated).
const textSetting = async (ctx: HostApi, key: string): Promise<string> => {
  const v = await readSetting(ctx, key);
  return Array.isArray(v) ? v.join(",") : typeof v === "string" ? v : "";
};
async function siteOf(ctx: HostApi): Promise<string> {
  const site = (await textSetting(ctx, "jira_url")).trim();
  if (!site) throw new Error("Jira has no site yet: the jira_url setting is empty");
  return site;
}
// Atlassian's tools take the site as `cloudId`: found once from the configured site and kept in the scope's state, then set on every call this source makes.
async function onSite(ctx: HostApi, state: Record<string, Json>): Promise<{ ctx: HostApi; set?: Record<string, Json> }> {
  const site = await siteOf(ctx);
  const kept = z.object({ site: z.string(), id: z.string() }).safeParse(state.cloud);
  let id = kept.success && kept.data.site === site ? kept.data.id : undefined;
  if (id === undefined) {
    id = siteCloudId(await call(ctx, "getAccessibleAtlassianResources", {}), site);
    if (id === undefined) throw new Error(`the signed-in Atlassian account can't reach ${site} through Atlassian's MCP server (check its Rovo access, then Reconnect on the board)`);
  }
  const cloudId = id;
  return { ctx: { ...ctx, tools: { call: (connection, tool, args) => ctx.tools.call(connection, tool, { ...(typeof args === "object" && args !== null ? args : {}), cloudId }) } }, ...(kept.success && kept.data.id === id ? {} : { set: { cloud: { site, id } } }) };
}
const projectsOf = async (ctx: HostApi) => (await textSetting(ctx, "history_projects")).split(",").map((p) => p.trim()).filter((p) => /^[A-Za-z][A-Za-z0-9_]*$/.test(p));

const Sample = z.object({ at: z.number(), sprint: z.string().optional(), points: z.array(z.string()) });
// The ids of this site's sprint and story-point custom fields, found from a sample of recent sprint issues read with every field (Jira's field list is not
// offered through the MCP). Kept a day in the scope's state. A field a site lacks (no Jira Software) is kept as none; any other failed lookup (a throttled
// call) is not kept: issues are read without those fields and their stored sprint and points are left alone.
async function discoverFields(ctx: HostApi, state: Record<string, Json>, nowMs: number): Promise<{ ids: FieldIds; set?: Record<string, Json> }> {
  const kept = Sample.safeParse(state.fields);
  if (kept.success && nowMs - kept.data.at < FIELD_TTL_MS) return { ids: { ...(kept.data.sprint ? { sprint: kept.data.sprint } : {}), points: kept.data.points } };
  const ids: FieldIds = { points: [] };
  const sample = async (jql: string) => searchPage(await call(ctx, "searchJiraIssuesUsingJql", { jql, fields: ["*all"], maxResults: 25, view: "evidence" })).issues;
  try {
    for (const jql of ["sprint is not EMPTY", '"Story Points" is not EMPTY', '"Story point estimate" is not EMPTY']) {
      learnFields(ids, await sample(`${jql} ORDER BY updated DESC`).catch((err) => (/does not exist/i.test(String(err)) ? [] : Promise.reject(err))));
    }
  } catch {
    return { ids: { points: [], failed: true } };
  }
  return { ids, set: { fields: { at: nowMs, ...(ids.sprint ? { sprint: ids.sprint } : {}), points: ids.points } } };
}

const Packed = z.object({ t: z.string().optional(), m: z.number() });
const pack = (t: string | undefined, m: number) => JSON.stringify({ ...(t === undefined ? {} : { t }), m });
const unpack = (page: string | undefined) => (page === undefined ? undefined : Packed.parse(JSON.parse(page)));

export type JiraOptions = { now?: () => Date; paceMs?: number };

export function jira(o: JiraOptions = {}): SourceImpl {
  const now = o.now ?? (() => new Date());
  const pace = o.paceMs ?? 200;
  const stamp = () => now().toISOString();

  // One page of a time-windowed read: the window is fixed when the walk's first page is read (minutes back from now, `extra` more for the late-item window),
  // and rides in the page cursor so every later page, and a resumed pass, asks the same question.
  const windowOf = (from: FetchFrom, extra: number) => {
    const p = "page" in from ? unpack(from.page) : undefined;
    const since = "since" in from ? Date.parse(from.since) : now().getTime();
    return { token: p?.t, minutes: p?.m ?? Math.ceil((now().getTime() - since + extra) / MINUTE) };
  };
  const done = (items: Item[], mode: "live" | "history", set?: Record<string, Json>, del?: string[]): Page => ({
    items,
    done: true,
    ...(mode === "live" ? { next: { kind: "time" as const, high: stamp() } } : {}),
    ...(set || del ? { state: { ...(set ? { set } : {}), ...(del ? { del } : {}) } } : {}),
  });
  const more = (items: Item[], from: FetchFrom, mode: "live" | "history", page: string, set?: Record<string, Json>): Page => ({
    items,
    done: false,
    next: { kind: "time", high: new Date("since" in from ? Date.parse(from.since) + (mode === "live" ? OVERLAP_MS : 0) : now().getTime()).toISOString(), page },
    ...(set ? { state: { set } } : {}),
  });

  const issueItems = (issues: Issue[], site: string, ids: FieldIds, baseline: boolean): Item[] =>
    issues.flatMap((i) => [
      { at: baseline ? EPOCH : (iso(i.fields.updated) ?? stamp()), table: "issue", row: issueRow(i, site, ids) },
      ...peopleOf(i).map((row) => ({ at: stamp(), table: "users", row })),
    ]);

  async function searchAll(ctx: HostApi, jql: string, fields: string[], view: "compact" | "full"): Promise<Issue[]> {
    const out: Issue[] = [];
    let next: string | undefined;
    do {
      const p = searchPage(await call(ctx, "searchJiraIssuesUsingJql", { jql, fields, maxResults: PAGE, view, ...(next ? { nextPageToken: next } : {}) }));
      out.push(...p.issues);
      next = p.next;
    } while (next);
    return out;
  }

  // Issues updated in a window, one search page per fetch (`jqlPrefix` narrows to a project).
  async function issuesPage(ctx: HostApi, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>, o: { jqlPrefix: string; extra: number }): Promise<Page> {
    const site = await siteOf(ctx);
    const { ids, set } = await discoverFields(ctx, state, now().getTime());
    const w = windowOf(from, o.extra);
    const p = searchPage(await call(ctx, "searchJiraIssuesUsingJql", { jql: `${o.jqlPrefix}updated >= -${w.minutes}m ORDER BY updated ASC`, fields: fieldsFor(ids), maxResults: PAGE, view: "full", ...(w.token ? { nextPageToken: w.token } : {}) }));
    // A history walk stops at its window's end: the live feed owns everything after it.
    const until = "until" in from ? Date.parse(from.until) : undefined;
    const items = issueItems(p.issues.filter((i) => until === undefined || !(Date.parse(i.fields.updated ?? "") >= until)), site, ids, false);
    return p.next ? more(items, from, mode, pack(p.next, w.minutes), set) : done(items, mode, set);
  }

  async function boards(ctx: HostApi): Promise<Page> {
    const items: Item[] = [];
    const at = stamp();
    const pages = async (tool: string, args: Obj, name: string): Promise<unknown[]> => {
      const out: unknown[] = [];
      for (;;) {
        const raw = toolData(tool, await call(ctx, tool, { ...args, ...(out.length ? { startAt: out.length } : {}) }));
        const got = listOf(raw, name);
        out.push(...got);
        const meta = z.looseObject({ isLast: z.boolean().optional(), total: z.unknown().optional() }).safeParse(raw);
        if (!got.length || (meta.success && meta.data.isLast !== false && !(Number(meta.data.total) > out.length))) return out;
      }
    };
    const Board = z.looseObject({ id: z.unknown().optional(), boardId: z.unknown().optional(), name: z.string().optional(), type: z.string().optional(), projects: z.unknown().optional(), location: z.unknown().optional(), filter: z.unknown().optional() });
    const Project = z.looseObject({ projectKey: z.string().optional(), key: z.string().optional() });
    const Filter = z.looseObject({ id: z.unknown().optional(), query: z.string().optional(), jql: z.string().optional() });
    const Sprint = z.looseObject({ id: z.unknown().optional(), originBoardId: z.unknown().optional(), name: z.string().optional(), state: z.string().optional(), startDate: z.string().optional(), endDate: z.string().optional(), completeDate: z.string().optional(), goal: z.string().optional() });
    const listed = await pages("listJiraBoards", {}, "boards");
    // An empty list means the tool is gated or the account sees no boards: say so rather than record an empty pass.
    if (!listed.length) throw new Error("listJiraBoards returned no boards (does the signed-in account have Jira Software access?)");
    for (const raw of listed) {
      const b = Board.safeParse(raw);
      if (!b.success) continue;
      const id = Number(b.data.id ?? b.data.boardId);
      if (!Number.isFinite(id)) continue;
      const cfg = Board.extend({ projects: z.unknown().optional(), location: z.unknown().optional() }).parse(toolData("getJiraBoardConfig", await call(ctx, "getJiraBoardConfig", { boardId: id })));
      const keys = new Set<string>();
      for (const p of [...listOf(b.data.projects, "projects"), b.data.location, ...listOf(cfg.projects, "projects"), cfg.location]) {
        const k = Project.safeParse(p);
        const key = k.success ? (k.data.projectKey ?? k.data.key) : undefined;
        if (typeof key === "string") keys.add(key);
      }
      const f = Filter.safeParse(cfg.filter ?? b.data.filter ?? {});
      const type = b.data.type ?? cfg.type;
      items.push({ at, table: "board", row: { board_id: id, name: b.data.name ?? cfg.name ?? null, type: type ?? null, project_keys: [...keys].sort(), filter_id: f.success && f.data.id != null ? String(f.data.id) : null, filter_jql: f.success ? capText(f.data.query ?? f.data.jql ?? null).text : null } });
      // Kanban boards have no sprints; any other type may (company-managed "scrum", team-managed "simple"). A board with sprints switched off answers 400:
      // expected, not a failure; any other board's error doesn't fail the pass.
      if (String(type ?? "").toLowerCase() === "kanban") continue;
      let sprints: unknown[] = [];
      try {
        sprints = await pages("listJiraBoardSprints", { boardId: id }, "sprints");
      } catch (err) {
        if (!/does not support sprints/i.test(String(err))) continue;
      }
      for (const raw of sprints) {
        const s = Sprint.safeParse(raw);
        const sid = s.success ? Number(s.data.id) : Number.NaN;
        if (!s.success || !Number.isFinite(sid)) continue;
        const dates = { start_date: s.data.startDate ?? null, end_date: s.data.endDate ?? null, complete_date: s.data.completeDate ?? null };
        items.push({ at, table: "board_sprint", row: { board_id: id, sprint_id: sid, state: s.data.state ?? null, ...dates } });
        items.push({ at, table: "sprint", row: { sprint_id: sid, board_id: Number(s.data.originBoardId) || id, name: s.data.name ?? null, state: s.data.state ?? null, ...dates, goal: s.data.goal || null } });
      }
    }
    return done(items, "live");
  }

  // Emails for src_jira.users (Jira hides emailAddress in issue payloads; getJiraUser with read:account returns it). A person without an address is asked at most weekly, one with an address
  // monthly; address-less people go first (the people matcher can't link them), at most EMAILS_PER_PASS a pass. A failed lookup is skipped, a profile that stops exposing an address has the stored one cleared.
  async function userEmails(ctx: HostApi, state: Record<string, Json>): Promise<Page> {
    const asked = z.record(z.string(), z.number()).catch({}).parse(state.asked);
    const nowMs = now().getTime();
    const items: Item[] = [];
    const next = { ...asked };
    let n = 0;
    for (const r of await readOwn(ctx, "users_to_ask")) {
      if (n >= EMAILS_PER_PASS) break;
      const id = String(r.user_id);
      const known = typeof r.email === "string" ? r.email : null;
      const last = asked[id];
      if (last !== undefined && nowMs - last < (known ? EMAIL_REFRESH_MS : EMAIL_RETRY_MS)) continue;
      next[id] = nowMs;
      n++;
      // A failed lookup (a deleted account, a rate limit) never fails the pass; the person is asked again after the retry window.
      const found = await call(ctx, "getJiraUser", { accountId: id }).then(
        (res) => ({ ok: true as const, email: z.looseObject({ emailAddress: z.unknown().optional() }).safeParse(toolData("getJiraUser", res)) }),
        () => ({ ok: false as const }),
      );
      if (!found.ok) continue;
      // An answer without an address clears one the profile used to expose: it is no longer Jira's to give, so it is no longer ours to keep.
      const addr = found.email.success && typeof found.email.data.emailAddress === "string" && found.email.data.emailAddress.includes("@") ? found.email.data.emailAddress : null;
      if (addr !== known) items.push({ at: stamp(), table: "users", row: { user_id: id, email: addr } });
    }
    return done(items, "live", { asked: next });
  }

  // The changelog queue, a batch a page: each batch re-reads its issues in full (rows written by an older sync lack resolution, parent and sprint; written as baseline, so no field change is logged),
  // then each issue's changelog, then marks the issue read. A transient error skips that issue until the next pass, a permanent one (the issue is gone or hidden) marks it read.
  async function changelogs(ctx: HostApi, from: FetchFrom, state: Record<string, Json>): Promise<Page> {
    const site = await siteOf(ctx);
    const { ids, set } = await discoverFields(ctx, state, now().getTime());
    if (ids.failed) throw new Error("sprint and story-point fields not discovered; the changelog queue waits");
    const resumed = "page" in from && from.page !== undefined;
    // The keys skipped earlier in this pass; a pass that failed leaves them behind, and the next one (later than a pass lasts) reads them again.
    const kept = z.object({ at: z.number(), keys: z.array(z.string()) }).safeParse(state.skip);
    const skipped = resumed && kept.success && now().getTime() - kept.data.at < PASS_MS ? [...kept.data.keys] : [];
    const batch = z
      .array(z.object({ key: z.string(), source_updated_at: z.coerce.date().nullable(), first: z.boolean() }))
      .parse(await readOwn(ctx, "changelog_queue", [fieldsKey(ids), skipped]));
    if (!batch.length) {
      if (skipped.length) throw new Error(`${skipped.length} issues' changelogs could not be read (will retry)`);
      return done([], "live", set, ["skip"]);
    }
    const items: Item[] = [];
    // Only the revision the queue holds is written here, silently; a newer one is the live sync's to log.
    const held = new Map(batch.map((r) => [r.key, r.source_updated_at?.getTime() ?? null]));
    for (const i of await searchAll(ctx, `key in (${batch.map((r) => `"${r.key}"`).join(",")})`, fieldsFor(ids), "full")) {
      const at = held.get(i.key);
      if (at === null || at === Date.parse(i.fields.updated ?? "")) items.push(...issueItems([i], site, ids, true));
    }
    for (const r of batch) {
      try {
        items.push(...(await readChangelog(ctx, r.key, ids, r.first)));
      } catch (err) {
        // Jira answers 404 for an issue that is gone or hidden; any other failure (authorization, the MCP session, a rate limit) may pass.
        if (!/Issue does not exist or you do not have permission/i.test(String(err))) {
          skipped.push(r.key);
          continue;
        }
      }
      items.push({ at: EPOCH, table: "issue_changelog_sync", row: { issue_key: r.key, synced_for: r.source_updated_at?.toISOString() ?? null, fields_key: fieldsKey(ids) } });
      // A pause between issues: the backfill reads thousands of changelogs one call each, and Atlassian's per-user rate limit is not published.
      if (pace) await new Promise((res) => setTimeout(res, pace));
    }
    return more(items, from, "live", "queue", { ...set, skip: { at: kept.success && skipped.length ? kept.data.at : now().getTime(), keys: skipped } });
  }

  // `firstRead`: the issue's changelog was never read, so its whole history is baseline; otherwise an entry's own time decides.
  async function readChangelog(ctx: HostApi, key: string, ids: FieldIds, firstRead: boolean): Promise<Item[]> {
    const out: Item[] = [];
    for (let at = 0; ; ) {
      const o = ChangelogPage.safeParse(toolData("listJiraIssueChangelogs", await call(ctx, "listJiraIssueChangelogs", { issueIdOrKey: key, startAt: at, maxResults: CHANGELOG_PAGE })));
      if (!o.success) throw new Error(`unexpected listJiraIssueChangelogs response for ${key}`);
      for (const [n, e] of o.data.values.entries()) for (const c of changeRows(key, at + n, e, ids)) out.push({ at: firstRead ? EPOCH : (iso(c.at) ?? EPOCH), table: "issue_change", row: c.row });
      at += o.data.values.length;
      if (!o.data.values.length || o.data.isLast === true || (o.data.isLast === undefined && !(Number(o.data.total) > at))) return out;
    }
  }

  // Issues updated in the last 30 days that Jira no longer returns are marked deleted (no delete signal). Deletes are rare: an empty or short answer (paging not followed, a permission change) must not tombstone the site.
  async function reconcile(ctx: HostApi): Promise<Page> {
    const live = new Set<string>();
    for (let next: string | undefined; ; ) {
      const p = searchKeys(await call(ctx, "searchJiraIssuesUsingJql", { jql: "updated >= -30d ORDER BY updated ASC", fields: ["updated"], maxResults: PAGE, view: "compact", ...(next ? { nextPageToken: next } : {}) }));
      for (const k of p.keys) live.add(k);
      next = p.next;
      if (!next) break;
    }
    const ours = (await readOwn(ctx, "recent_issues", [new Date(now().getTime() - 28 * DAY).toISOString()])).map((r) => String(r.key));
    const gone = ours.filter((k) => !live.has(k));
    if (ours.length && (!live.size || gone.length > Math.max(5, ours.length * 0.1))) throw new Error(`delete check refused: ${gone.length} of ${ours.length} recent issues missing from Jira's answer (${live.size} returned)`);
    return done(gone.map((key) => ({ at: stamp(), table: "issue", row: { key, deleted: true } })), "live");
  }

  // Confluence pages by CQL: pages modified since the cursor, oldest first, a page of results a fetch. Metadata only.
  async function confluence(ctx: HostApi, from: FetchFrom, mode: "live" | "history"): Promise<Page> {
    const site = await siteOf(ctx);
    const w = windowOf(from, mode === "history" ? OVERLAP_MS : 0);
    const cql = `type = page AND lastmodified >= now("-${w.minutes}m") ORDER BY lastmodified ASC`;
    const p = confluencePage(await call(ctx, "searchConfluence", { cql, limit: PAGE, expand: "content.space,content.version,content.history", ...(w.token ? { cursor: w.token } : {}) }));
    const items: Item[] = [];
    const until = "until" in from ? Date.parse(from.until) : undefined;
    for (const r of p.items) {
      const row = pageRow(r, site);
      if (!row) continue;
      if (until !== undefined && typeof row.source_updated_at === "string" && Date.parse(row.source_updated_at) >= until) continue;
      items.push({ at: (typeof row.source_updated_at === "string" ? iso(row.source_updated_at) : undefined) ?? stamp(), table: "confluence_page", row });
      if (row.owner_id) items.push({ at: stamp(), table: "users", row: { user_id: row.owner_id, display_name: row.owner_name ?? null, is_bot: false } satisfies Row });
    }
    return p.next ? more(items, from, mode, pack(p.next, w.minutes)) : done(items, mode);
  }

  return {
    decl,
    async scopes(_account, ctx) {
      const base: ScopeDecl[] = [
        { scope: "issues", retire: "keep", everyMs: EVERY.issues },
        { scope: "confluence", retire: "keep", everyMs: EVERY.confluence },
        { scope: "boards", retire: "keep", historyDays: 0, everyMs: EVERY.boards },
        { scope: "changelog", retire: "keep", historyDays: 0, everyMs: EVERY.changelog },
        { scope: "user_emails", retire: "keep", historyDays: 0, everyMs: EVERY.user_emails },
        { scope: "reconcile", retire: "keep", historyDays: 0, everyMs: EVERY.reconcile },
      ];
      // One-time backfill of quiet projects' history (the live scope only reaches back 30 days): its history walk runs once and the scope never runs again.
      return [...base, ...(await projectsOf(ctx)).map((p): ScopeDecl => ({ scope: `history:${p}`, retire: "keep", historyDays: HISTORY_DAYS, everyMs: 0 }))];
    },
    async start(_at, since) {
      return { kind: "time", high: (since === "now" ? now() : since).toISOString() };
    },
    async fetch({ scope }, from, mode, state, raw): Promise<Page> {
      // Nothing to read, so no call: the live walk of a history scope, and a history walk of a scope that has none.
      if (scope.startsWith("history:") ? mode === "live" : mode === "history" && scope !== "issues" && scope !== "confluence") return done([], mode);
      const { ctx, set } = await onSite(raw, state);
      const page = await scopePage(scope, from, mode, state, ctx);
      return set ? { ...page, state: { ...page.state, set: { ...page.state?.set, ...set } } } : page;
    },
  };

  async function scopePage(scope: string, from: FetchFrom, mode: "live" | "history", state: Record<string, Json>, ctx: HostApi): Promise<Page> {
    if (scope === "issues") return issuesPage(ctx, from, mode, state, { jqlPrefix: "", extra: mode === "history" ? OVERLAP_MS : 0 });
    if (scope.startsWith("history:")) {
      // The live walk of a history scope has nothing to read: its one history walk is the scope.
      if (mode === "live") return done([], "live");
      const project = scope.slice("history:".length);
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(project)) throw new Error(`${project} is not a project key`);
      return issuesPage(ctx, from, mode, state, { jqlPrefix: `project = "${project}" AND `, extra: 5 * MINUTE });
    }
    if (scope === "confluence") return confluence(ctx, from, mode);
    if (mode === "history") return done([], "history");
    switch (scope) {
      case "boards":
        return boards(ctx);
      case "changelog":
        return changelogs(ctx, from, state);
      case "user_emails":
        return userEmails(ctx, state);
      case "reconcile":
        return reconcile(ctx);
      default:
        throw new Error(`no scope ${scope}`);
    }
  }
}

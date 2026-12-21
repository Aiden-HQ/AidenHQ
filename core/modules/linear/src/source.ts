// src_linear: reads Linear through the connection's own tools (the module's own connection, read tools only), never Linear's API: the
// connector's OAuth token is bound to the MCP address. Issues updated since the cursor are re-read with a two-hour overlap (an unchanged
// row is a no-op). News is only what involves the owner: an issue newly assigned to them and comments by others on issues they own or
// created. The host decides news from the vendor time and the scope's connect time, so the overlap never posts a comment twice.
import { authNeedOf, callNow, CursorInvalid, readOwn, readTool, retryAtOf, ShapeError, toolObject, USERS, z, clip, HOUR_MS, DAY_MS, type Cursor, type HostApi, type Item, type Json, type Page, type SourceDecl, type SourceImpl, type SourceScope, type Table } from "@aidenhq/core-sdk";
import { comment, cycle, issue, page, parseMe, project, teamKey, user, type Issue, type Page as ListPage, type Person } from "./map.ts";

const CONNECTION = "linear";
const FEATURE = ["intake"];
const PEOPLE = ["apps-platform"];
const OVERLAP_MS = 2 * HOUR_MS;
const PAGE = 50;
const MIN_LIMIT = 5;
// The issue fields asked for by name (list_issues' documented `fields`), so the answer's shape never depends on a default.
const ISSUE_FIELDS = ["id", "uuid", "title", "description", "url", "createdAt", "updatedAt", "status", "labels", "assignee", "assigneeId", "createdBy", "createdById", "project", "team", "priority"];

const ISSUE: Table = {
  name: "issue", key: ["issue_id"],
  cols: { issue_id: "text", identifier: "text", title: "text", description: "text", status: "text", priority: "text", assignee_id: "text", assignee: "text", creator_id: "text", team: "text", project: "text", labels: "text[]", created_at_src: "timestamptz", source_updated_at: "timestamptz", url: "text" },
  tracked: ["title", "status", "assignee_id", "priority", "project"], scope: "team", url: "url", search: ["title", "description"], requiredBy: FEATURE,
};
const COMMENT: Table = {
  name: "comment", key: ["comment_id"],
  cols: { comment_id: "text", issue_id: "text", identifier: "text", team: "text", author_id: "text", author: "text", body: "text", created_at: "timestamptz", url: "text" },
  tracked: [], scope: "team", url: "url", search: ["body"], requiredBy: FEATURE,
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
export const decl: SourceDecl = {
  name: "linear",
  // People are read by the apps platform's people matching; projects and cycles are the bulk-ingest toggle's.
  tables: [ISSUE, COMMENT, PROJECT, CYCLE, { ...USERS, requiredBy: PEOPLE }],
  views: [
    { name: "issues", select: `SELECT issue_id, identifier, title, description, status, priority, assignee_id, assignee, creator_id, team, project, labels, created_at_src, source_updated_at, url, ${common}, tsv FROM src_linear.issue`, comment: "Linear issues updated in the last 30 days, then every change (list_issues). source_updated_at is Linear's; first_seen_at ours; baseline = from the first sync. assignee_id joins src_linear.users.user_id." },
    { name: "comments", select: `SELECT comment_id, issue_id, identifier, team, author_id, author, body, created_at, url, ${common}, tsv FROM src_linear.comment`, comment: "Comments on the issues the owner is assigned or created (list_comments), not every issue." },
    { name: "projects", select: `SELECT project_id, name, state, lead, target_date, url, source_updated_at, ${common} FROM src_linear.project`, comment: "Linear projects (list_projects)." },
    { name: "cycles", select: `SELECT cycle_id, team, number, name, starts_at, ends_at, ${common} FROM src_linear.cycle`, comment: "Linear cycles per team (list_cycles)." },
    { name: "changes", select: "SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_linear.change", comment: "Field changes after the baseline: entity issue (title, status, assignee_id, priority, project; scope = team), project or cycle." },
  ],
  reads: { assignee_of: "SELECT issue_id, assignee_id FROM src_linear.issue WHERE workspace_id = $1 AND issue_id = ANY($2::text[])" },
  cursor: "time",
  overlapMs: OVERLAP_MS,
  historyDays: 30,
  everyMs: 5 * 60_000,
};

const Me = z.object({ id: z.string(), name: z.string().nullable(), email: z.string().nullable(), handle: z.string().nullable() });

function assignedEvent(i: Issue) {
  return {
    resource: i.team ?? "linear", id: `assigned:${i.issue_id}:${i.source_updated_at}`, object: `issue:${i.issue_id}`, kind: "issue_assigned", thread: i.identifier,
    text: clip(`${i.identifier} was assigned to you: ${i.title ?? ""}`, 400), labels: ["assigned_to_me"], ...(i.url ? { url: i.url } : {}),
    data: { identifier: i.identifier, status: i.status ?? null, priority: i.priority ?? null },
  };
}

/** `mentions`: the body names the owner (`@handle`, `@name` or their email); otherwise the comment is on an issue they own or created. */
function commentEvent(i: Issue, c: ReturnType<typeof comment>, me: Person) {
  const body = c.body.toLowerCase();
  const url = c.url ?? i.url ?? undefined;
  const mentions = [me.handle, me.name, me.email].some((n) => n && body.includes(`@${n.toLowerCase()}`)) || (me.email !== null && body.includes(me.email.toLowerCase()));
  return {
    resource: i.team ?? "linear", id: `comment:${c.comment_id}`, object: `comment:${c.comment_id}`, kind: "comment", thread: i.identifier,
    ...(c.author_id ? { author: c.author_id } : {}), ...(c.author ? { author_name: c.author } : {}), text: clip(c.body, 1500), labels: mentions ? ["mentions_me"] : ["replies_to_me"], ...(url ? { url } : {}),
    data: { identifier: i.identifier, issue_title: clip(i.title ?? "", 150) },
  };
}

type Call = (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

// Linear's hosted MCP serves some sessions the snake_case tools and others a PascalCase set. A read refused because the
// old name is unavailable (drift, unknown tool, not offered) is tried under the PascalCase name; an auth failure, rate
// limit or unreadable answer is not availability and still throws.
const CURSOR_REFUSED = /(invalid|expired|unknown|malformed)[^.]{0,30}cursor|cursor[^.]{0,30}(invalid|expired|not found|malformed)/i;
const UNAVAILABLE = /gone upstream|is not offered|unknown tool|no such tool|not found|not granted/i;
const RESOURCE_MISSING = /\b(issue|user|team|project|cycle|comment|label|document|milestone|attachment|view|release)\b[^.]{0,40}\bnot found\b/i;
const PASCAL: Record<string, { tool: string; args?: () => Record<string, unknown> }[]> = {
  get_user: [{ tool: "GetUser" }, { tool: "GetCurrentUser", args: () => ({}) }],
  list_issues: [{ tool: "ListIssues" }],
  list_comments: [{ tool: "ListComments" }],
  list_users: [{ tool: "ListUsers" }],
  list_teams: [{ tool: "ListTeams" }],
  list_cycles: [{ tool: "ListCycles" }],
  list_projects: [{ tool: "ListProjects" }],
};

const unavailable = (err: unknown): boolean =>
  err instanceof Error && !(err instanceof ShapeError) && authNeedOf(err) === undefined && retryAtOf(err) === undefined && !CURSOR_REFUSED.test(err.message) && !RESOURCE_MISSING.test(err.message) && UNAVAILABLE.test(err.message);

const caller = (ctx: HostApi): Call => async (tool, args) => {
  const attempts = [{ tool, args }, ...(PASCAL[tool] ?? []).map((x) => ({ tool: x.tool, args: x.args ? x.args() : args }))];
  let last: unknown;
  for (const a of attempts) {
    try {
      return toolObject(a.tool, await readTool(ctx, CONNECTION, a.tool, a.args));
    } catch (err) {
      last = err;
      if (!unavailable(err)) throw err;
    }
  }
  throw last;
};

async function all<T>(read: (cursor?: string) => Promise<ListPage<T>>): Promise<T[]> {
  const out: T[] = [];
  for (let cursor: string | undefined, n = 0; n < 200; n++) {
    const p = await read(cursor);
    out.push(...p.items);
    if (!p.next) return out;
    cursor = p.next;
  }
  throw new Error("a list did not end after 200 pages");
}
const cursorArg = (cursor?: string) => (cursor ? { cursor } : {});

// Users, cycles and projects: small lists read whole on a walk's first page.
async function reference(call: Call, at: string): Promise<Item[]> {
  const items: Item[] = [];
  // A reference table the connection does not offer under either tool set is skipped; the issue walk still runs.
  const bestEffort = async (read: () => Promise<Item[]>) => {
    try {
      items.push(...(await read()));
    } catch (err) {
      if (!unavailable(err)) throw err;
    }
  };
  await bestEffort(async () => {
    const out: Item[] = [];
    for (const u of await all(async (cursor) => page("list_users", await call("list_users", { limit: PAGE, ...cursorArg(cursor) }), "users", (x, i) => user("list_users", x, i)))) out.push({ at, table: "users", row: u });
    return out;
  });
  let teams: { id: string; key: string }[] = [];
  await bestEffort(async () => {
    teams = await all(async (cursor) => page("list_teams", await call("list_teams", { limit: PAGE, ...cursorArg(cursor) }), "teams", (x, i) => teamKey("list_teams", x, i)));
    return [];
  });
  await bestEffort(async () => {
    const out: Item[] = [];
    for (const t of teams) for (const c of page("list_cycles", await call("list_cycles", { teamId: t.id }), "cycles", (x, i) => cycle("list_cycles", t.key, x, i)).items) out.push({ at, table: "cycle", row: c });
    return out;
  });
  await bestEffort(async () => {
    const out: Item[] = [];
    for (const p of await all(async (cursor) => page("list_projects", await call("list_projects", { limit: PAGE, ...cursorArg(cursor) }), "projects", (x, i) => project("list_projects", x, i)))) out.push({ at, table: "project", row: p });
    return out;
  });
  return items;
}

const issueRows = (call: Call, args: Record<string, unknown>, limit: number, cursor?: string) =>
  call("list_issues", { ...args, fields: ISSUE_FIELDS, limit, ...cursorArg(cursor) }).then((j) => page("list_issues", j, "issues", (x, i) => issue("list_issues", x, i)));

// A cursor Linear no longer accepts ("Invalid cursor ...", "cursor expired") is a dead page token: the walk restarts from its checkpoint.
const walkRows: typeof issueRows = async (call, args, limit, cursor) => {
  try {
    return await issueRows(call, args, limit, cursor);
  } catch (err) {
    if (cursor !== undefined && err instanceof Error && CURSOR_REFUSED.test(err.message)) throw new CursorInvalid(`Linear no longer accepts the page cursor: ${err.message.slice(0, 200)}`);
    throw err;
  }
};

export function linear(now: () => Date = callNow): SourceImpl {
  return {
    decl,
    async scopes() {
      return [{ scope: "issues", retire: "keep", requiredBy: [...FEATURE, ...PEOPLE] }];
    },
    async start(at: SourceScope, since) {
      // A first cursor is the kernel's `now` (the scope's `live_since`), never this worker's later clock: an item that
      // lands in between is news, and a worker clock here would put it behind the baseline and drop its event.
      return { kind: "time", high: (since === "now" ? (at.now ?? now()) : since).toISOString() };
    },
    async fetch(_at, from, mode, state, ctx): Promise<Page> {
      if (!("since" in from)) throw new Error("a time source reads from a time");
      const call = caller(ctx);
      const stamp = now().toISOString();
      const set: Record<string, Json> = {};
      const del: string[] = [];
      const commentSince = typeof state.comment_since === "string" ? state.comment_since : undefined;
      const kept = Me.safeParse(state.me);
      let me: Person | undefined = kept.success ? kept.data : undefined;
      if (!me) {
        me = parseMe(await call("get_user", { query: "me" }));
        set.me = me;
      }
      const owner = me;
      // `updatedAt` is "updated after": an absolute time, the overlap behind where this walk reads from.
      const window = new Date(Date.parse(from.since) - (mode === "history" ? OVERLAP_MS : 0)).toISOString();
      const live = mode === "live";
      const until = "until" in from ? Date.parse(from.until) : undefined;
      // The first time a live walk runs, its start is the connect time: news is only what came after it.
      const baselineAt = typeof state.baseline_at === "string" ? Date.parse(state.baseline_at) : live ? Date.parse(from.since) + OVERLAP_MS : undefined;
      if (typeof state.baseline_at !== "string" && baselineAt !== undefined) set.baseline_at = new Date(baselineAt).toISOString();

      // Reference rows carry the window's start, so they never move the newest time a repair would restart from.
      const items: Item[] = from.page === undefined && live ? await reference(call, from.since) : [];
      const limit = z.number().int().min(MIN_LIMIT).catch(PAGE).parse(state.limit);
      const here: Cursor = { kind: "time", high: new Date(Date.parse(from.since) + (live ? OVERLAP_MS : 0)).toISOString(), ...(from.page === undefined ? {} : { page: from.page }) };
      let issues: Issue[];
      let next: string | undefined;
      try {
        const listed = await walkRows(call, { updatedAt: window, orderBy: "updatedAt" }, limit, from.page);
        next = listed.next;
        // A history walk keeps to its window: the live feed owns everything after it.
        issues = until === undefined ? listed.items : listed.items.filter((i) => Date.parse(i.source_updated_at) < until);
        // The first history page also holds every issue assigned to the owner whatever its age, so a row we lack for an issue assigned to them is a new assignment.
        if (!live && from.page === undefined) {
          const known = new Set(issues.map((i) => i.issue_id));
          issues.push(...(await all((cursor) => issueRows(call, { assignee: "me" }, limit, cursor))).filter((i) => !known.has(i.issue_id)));
        }
      } catch (err) {
        // A page too large for one read is asked again at half the size.
        if (!(err instanceof Error && /oversized/i.test(err.message)) || limit <= MIN_LIMIT) throw err;
        return { items, done: false, next: here, state: { set: { ...set, limit: Math.max(MIN_LIMIT, Math.floor(limit / 2)) } } };
      }
      const prior = new Map<string, string | null>();
      const mineAssigned = issues.filter((i) => i.assignee_id === owner.id).map((i) => i.issue_id);
      if (mineAssigned.length) for (const r of await readOwn(ctx, "assignee_of", [mineAssigned])) prior.set(String(r.issue_id), r.assignee_id === null ? null : String(r.assignee_id));
      const mine: Issue[] = [];
      for (const i of issues) {
        // An assignment is a changed assignee on a row we hold, or an issue created after the connect time: an old issue we hold no row for was not assigned just now.
        // A recovery walk offers the same events as a live read: the kernel decides from the item's time whether they are news, owed or silent.
        const assigned = i.assignee_id === owner.id && (prior.has(i.issue_id) ? prior.get(i.issue_id) !== owner.id : Date.parse(i.created_at_src ?? "") >= (baselineAt ?? 0));
        items.push({ at: i.source_updated_at, table: "issue", row: { ...i }, ...(assigned ? { events: [assignedEvent(i)] } : {}) });
        if (i.assignee_id === owner.id || i.creator_id === owner.id) mine.push(i);
      }
      const commentItems: Item[] = [];
      // Comments skipped while the tool is unavailable stay owed at the earliest window start, so a later pass reads them back
      // even after their issues age out of the ordinary listing.
      const commentFloor = commentSince !== undefined && Date.parse(commentSince) < Date.parse(from.since) ? commentSince : from.since;
      const collectComments = async (issues: Issue[]) => {
        for (const i of issues) {
          for (const c of await all(async (cursor) => page("list_comments", await call("list_comments", { issueId: i.issue_id, ...cursorArg(cursor) }), "comments", (x, n) => comment("list_comments", x, n)))) {
            const byOwner = c.author_id ? c.author_id === owner.id : c.author === owner.name;
            commentItems.push({
              at: c.created_at,
              table: "comment",
              row: { comment_id: c.comment_id, issue_id: i.issue_id, identifier: i.identifier, team: i.team, author_id: c.author_id, author: c.author, body: c.body, created_at: c.created_at, url: c.url },
              // News is a comment made inside this read's window and after the connect: an issue newly relevant to the owner brings its older discussion to the warehouse alone.
              ...(!byOwner && Date.parse(c.created_at) >= Math.max(Date.parse(commentFloor), baselineAt ?? 0) ? { events: [commentEvent(i, c, owner)] } : {}),
            });
          }
        }
      };
      const oweComments = () => {
        if (commentSince === undefined || Date.parse(from.since) < Date.parse(commentSince)) set.comment_since = from.since;
      };
      let commentsRead = true;
      try {
        await collectComments(mine);
      } catch (err) {
        // A connection that cannot read comments still ingests its issues; the unread interval is checkpointed for the next pass.
        if (!unavailable(err)) throw err;
        commentsRead = false;
        oweComments();
      }
      if (commentsRead && commentSince !== undefined) {
        try {
          // The owed interval starts a little before the checkpoint so an issue updated just before it is still listed.
          const catchUpFrom = new Date(Math.max(0, Date.parse(commentSince) - OVERLAP_MS)).toISOString();
          const seen = new Set(mine.map((i) => i.issue_id));
          const owed = (await all((cursor) => issueRows(call, { updatedAt: catchUpFrom, orderBy: "updatedAt" }, limit, cursor))).filter((i) => until === undefined || Date.parse(i.source_updated_at) < until);
          await collectComments(owed.filter((i) => !seen.has(i.issue_id) && (i.assignee_id === owner.id || i.creator_id === owner.id)));
          del.push("comment_since");
        } catch (err) {
          // Access dropped again before the owed comments were read: the checkpoint stays for the next pass.
          if (!unavailable(err)) throw err;
          oweComments();
        }
      }
      items.push(...commentItems);
      const state_ = Object.keys(set).length || del.length ? { state: { ...(Object.keys(set).length ? { set } : {}), ...(del.length ? { del } : {}) } } : {};
      if (next) return { items, done: false, next: { kind: "time", high: new Date(Date.parse(from.since) + (live ? OVERLAP_MS : 0)).toISOString(), page: next }, ...state_ };
      // The cursor is where this pass started, never the newest item it saw: the next pass re-reads the overlap behind it, so an update the vendor's list showed late is still read.
      return live ? { items, done: true, next: { kind: "time", high: stamp }, ...state_ } : { items, done: true, ...state_ };
    },
  };
}

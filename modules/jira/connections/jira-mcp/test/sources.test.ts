import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { DDL, syncBoards, syncChangelogs, syncHistory, syncJira, syncUserEmails } from "../src/sources.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";

// The writer side against a fake store: what lands, and with which baseline flag (the SQL itself was smoke-run on postgres:17).
function fakeStore() {
  const scopes = new Map<string, { baselined: boolean; cursor: string | null }>();
  const writes: { table: string; row: Record<string, any>; baseline: boolean }[] = [];
  const store = {
    migrate: async () => undefined,
    run: async (_source: string, _scope: string, fn: () => Promise<number>) => fn(),
    scope: async (s: string) => scopes.get(s) ?? { baselined: false, cursor: null },
    saveScope: async (s: string, cursor: string | null, baselined = false) => void scopes.set(s, { baselined: baselined || !!scopes.get(s)?.baselined, cursor: cursor ?? scopes.get(s)?.cursor ?? null }),
    upsert: async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => (writes.push({ table: t.name, row, baseline: o.baseline }), "new"),
    pool: { query: async (sql: string) => ({ rows: /src_jira\.users/.test(sql) ? [{ user_id: "a2", email: null }, { user_id: "a3", email: null }] : [{ key: "PRJ-1" }, { key: "PRJ-9" }] }) },
  };
  return { store: store as unknown as SourceStore, writes, scopes };
}

it("src_jira: the first pass is a baseline over the last 30 days, later passes from the cursor; sprints from the sprint field; weekly deletes", async () => {
  const { store, writes, scopes } = fakeStore();
  const issue = (key: string, updated: string) => ({
    key, fields: {
      summary: "Ship it", status: { name: "In Progress", statusCategory: { name: "In Progress" } }, project: { key: "PRJ" }, updated,
      assignee: { accountId: "a1", displayName: "Ann", emailAddress: "ann@x" }, description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Details" }] }] },
      parent: { key: "PRJ-0" }, resolution: { name: "Done" }, resolutiondate: "2026-11-10T09:00:00.000+0000",
      customFields: { Sprint: { id: "customfield_10020", value: [{ id: 7, boardId: 3, name: "Sprint 7", state: "active" }] }, "Story point estimate": { id: "customfield_10016", value: 3 } },
    },
  });
  let issues = [issue("PRJ-1", "2026-11-10T10:00:00.000+0000")];
  const jql: string[] = [];
  const call = async (tool: string, args: Record<string, any>) => {
    if (tool === "getJiraUser") return { content: [{ type: "text", text: JSON.stringify({ data: args.accountId === "a2" ? { accountId: "a2", emailAddress: "bo@x" } : { accountId: "a3" } }) }] };
    if (args.view === "evidence") return { content: [{ type: "text", text: JSON.stringify({ issues: issues, isLast: true }) }] }; // field discovery sample
    jql.push(args.jql);
    expect(args.view).toBe(args.fields[0] === "updated" ? "compact" : "full");
    if (args.fields[0] !== "updated") expect(args.fields).toEqual(expect.arrayContaining(["resolution", "resolutiondate", "parent", "customfield_10020", "customfield_10016"]));
    return { content: [{ type: "text", text: JSON.stringify({ issues: args.fields[0] === "updated" ? [{ key: "PRJ-1" }] : issues, isLast: true }) }] };
  };
  const now = Date.parse("2026-11-11T00:00:00Z");
  await syncJira(store, call, "https://acme.atlassian.net", now);
  expect(jql[0]).toBe(`updated >= -${30 * 24 * 60 + 120}m ORDER BY updated ASC`);
  expect(writes.find((w) => w.table === "issue")).toMatchObject({
    row: { key: "PRJ-1", project: "PRJ", sprint: "Sprint 7", sprint_ids: [7], parent_key: "PRJ-0", resolution: "Done", resolved_at: "2026-11-10T09:00:00.000+0000", story_points: 3, description: "Details", url: "https://acme.atlassian.net/browse/PRJ-1" },
    baseline: true,
  });
  expect(writes.find((w) => w.table === "users")?.row).toMatchObject({ user_id: "a1", email: "ann@x" });
  expect(scopes.get("issues")).toEqual({ baselined: true, cursor: "2026-11-10T10:00:00.000Z" });
  // emails are enriched by their own pass, not the issue pass: a2's profile shows it (stored), a3's hides it (nothing written)
  await syncUserEmails(store, call, now);
  expect(writes.filter((w) => w.table === "users" && w.row.user_id !== "a1")).toEqual([{ table: "users", row: { user_id: "a2", email: "bo@x" }, baseline: false }]);

  writes.length = 0;
  jql.length = 0;
  issues = [issue("PRJ-2", "2026-11-11T07:00:00.000+0000")];
  await syncJira(store, call, "https://acme.atlassian.net", now + 8 * 86_400_000); // a week later: the delete check runs too
  expect(jql[0]).toMatch(/^updated >= -\d+m ORDER BY updated ASC$/);
  expect(writes.find((w) => w.table === "issue")).toMatchObject({ row: { key: "PRJ-2" }, baseline: false });
  expect(writes.filter((w) => w.row.deleted === true)).toEqual([{ table: "issue", row: { key: "PRJ-9", deleted: true }, baseline: false }]);
});

it("src_jira emails: a stored address is refreshed monthly and a changed one written; a person without an address is retried weekly", async () => {
  const writes: { table: string; row: Record<string, any>; baseline: boolean }[] = [];
  let current = "ann@old";
  let rows: { user_id: string; email: string | null }[] = [
    { user_id: "r1", email: "ann@old" }, // an address already enriched
    { user_id: "r2", email: null }, // a page owner whose profile was hidden
  ];
  const store = {
    migrate: async () => undefined,
    upsert: async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => (writes.push({ table: t.name, row, baseline: o.baseline }), "new"),
    pool: { query: async (sql: string) => ({ rows: sql.includes("src_jira.users") ? rows : [] }) },
  } as unknown as SourceStore;
  const asked: string[] = [];
  const call = async (tool: string, args: Record<string, any>) => {
    expect(tool).toBe("getJiraUser");
    asked.push(args.accountId);
    return { content: [{ type: "text", text: JSON.stringify({ data: args.accountId === "r1" ? { emailAddress: current } : {} }) }] };
  };
  const t0 = Date.parse("2026-11-11T00:00:00Z");
  expect(await syncUserEmails(store, call, t0)).toBe(0); // r1 unchanged, r2 still hidden
  expect(asked).toEqual(["r1", "r2"]); // nobody has an address yet, so both are asked; no email means no write

  asked.length = 0;
  current = "ann@new";
  await syncUserEmails(store, call, t0 + 8 * 86_400_000); // a week: r2 retried, r1's address not due
  expect(asked).toEqual(["r2"]);
  await syncUserEmails(store, call, t0 + 31 * 86_400_000); // a month: r1's address is refreshed
  expect(asked).toEqual(["r2", "r1", "r2"]); // r2's weekly retry comes round too
  expect(writes).toEqual([{ table: "users", row: { user_id: "r1", email: "ann@new" }, baseline: false }]);

  // A profile that stops exposing the address clears the stored one; a failed lookup (a deleted account) leaves it alone.
  writes.length = 0;
  asked.length = 0;
  rows = [{ user_id: "r1", email: "ann@new" }, { user_id: "r2", email: "bo@x" }];
  const hiding = async (tool: string, args: Record<string, any>) => {
    expect(tool).toBe("getJiraUser");
    asked.push(args.accountId);
    if (args.accountId === "r1") return { content: [{ type: "text", text: JSON.stringify({ data: { accountId: "r1" } }) }] };
    return { isError: true, content: [{ type: "text", text: "404 user not found" }] };
  };
  await syncUserEmails(store, hiding, t0 + 62 * 86_400_000); // both addresses are a month old
  expect(asked).toEqual(["r1", "r2"]);
  expect(writes).toEqual([{ table: "users", row: { user_id: "r1", email: null }, baseline: false }]);
});

it("src_jira changelog: a site without Jira Software (no sprint field) still reads status history; a failed field lookup keeps the queue waiting", async () => {
  const writes: { table: string; row: Record<string, any>; baseline: boolean }[] = [];
  const store = {
    migrate: async () => undefined,
    upsert: async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => (writes.push({ table: t.name, row, baseline: o.baseline }), "new"),
    pool: { query: async () => ({ rows: writes.some((w) => w.table === "issue_changelog_sync") ? [] : [{ key: "PRJ-1", source_updated_at: null, first: true }] }) },
  } as unknown as SourceStore;
  const json = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
  const call = async (tool: string, args: Record<string, any>) => {
    if (args.view === "evidence") return { isError: true, content: [{ type: "text", text: "Field 'sprint' does not exist or you do not have permission to view it." }] };
    if (tool === "searchJiraIssuesUsingJql") return json({ issues: [], isLast: true });
    return json({ values: [{ created: "2026-11-01T10:00+0000", author: { accountId: "a1" }, items: [{ field: "status", fromString: "To Do", toString: "Done" }, { field: "assignee", from: "a1", fromString: "Al" }] }], isLast: true });
  };
  await syncChangelogs(store, call, "https://acme.atlassian.net", Date.now(), 60_000, undefined, 0);
  expect(writes.map((w) => w.table)).toEqual(["issue_change", "issue_change", "issue_changelog_sync"]);
  expect(writes[1]!.row.to_value).toBeNull(); // an item with no toString key stores null, not Object.prototype.toString
  // The issue's first changelog read is history whatever its change date.
  expect(writes.filter((w) => w.table === "issue_change").map((w) => w.baseline)).toEqual([true, true]);
  const throttled = async (_tool: string, args: Record<string, any>) => (args.view === "evidence" ? { isError: true, content: [{ type: "text", text: "429 rate limited" }] } : json({ issues: [], isLast: true }));
  await expect(syncChangelogs(store, throttled, "https://acme.atlassian.net", Date.now(), 60_000, undefined, 0)).rejects.toThrow(/waits/);
});

it("src_jira changelog: on a re-read, entries inside the live window are news and older ones stay history", async () => {
  const writes: { table: string; row: Record<string, any>; baseline: boolean }[] = [];
  const store = {
    migrate: async () => undefined,
    upsert: async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => (writes.push({ table: t.name, row, baseline: o.baseline }), "new"),
    // Read before (not the first read), and its updated time moved: the queue re-reads it.
    pool: { query: async () => ({ rows: writes.some((w) => w.table === "issue_changelog_sync") ? [] : [{ key: "PRJ-1", source_updated_at: new Date("2026-11-30T10:00:00Z"), first: false }] }) },
  } as unknown as SourceStore;
  const json = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
  const now = Date.parse("2026-12-04T00:00:00Z");
  const call = async (_tool: string, args: Record<string, any>) => {
    if (args.view === "evidence") return json({ issues: [], isLast: true });
    if (args.issueIdOrKey !== "PRJ-1") return json({ issues: [], isLast: true });
    return json({
      values: [
        { created: "2026-09-01T10:00+0000", items: [{ field: "status", fromString: "To Do", toString: "In Progress" }] },
        { created: "2026-12-01T10:00+0000", items: [{ field: "status", fromString: "In Progress", toString: "Done" }] },
      ],
      isLast: true,
    });
  };
  await syncChangelogs(store, call, "https://acme.atlassian.net", now, 60_000, undefined, 0);
  const rows = writes.filter((w) => w.table === "issue_change");
  expect(rows.map((w) => [w.row.changed_at, w.baseline])).toEqual([
    ["2026-09-01T10:00+0000", true], // older than the 30-day live window: history
    ["2026-12-01T10:00+0000", false], // the change the re-read was queued for: news
  ]);
});

it("src_jira views: every exposed view carries the common columns, so a consumer can skip the baseline history", () => {
  const cols = (view: string) => DDL.slice(DDL.indexOf(`VIEW src_jira.${view} AS`)).split(";")[0]!.match(/\b[a-z_]+\b(?=,|\s+FROM)/g) ?? [];
  for (const view of ["issues", "sprints", "boards", "board_sprints", "changes", "issue_changelog", "confluence_pages"]) {
    const common = view === "changes" ? "baseline" : "baseline, first_seen_at";
    for (const c of common.split(", ")) expect(cols(view)).toContain(c);
  }
  // Appended, not inserted: an existing view is replaced, never dropped and recreated.
  expect(DDL).toMatch(/VIEW src_jira\.issue_changelog AS\s+SELECT [^;]*\bseq, ingested_at, baseline, first_seen_at FROM/);
});

it("src_jira views: every relation the view comments tell a reader to join is exposed to apps", async () => {
  // The manifest lists what an app may read (app-sources grants only those relations); a comment that promises a join to
  // something absent is a permission error at the app's first query.
  const manifest = readFileSync(new URL("../../../module.yaml", import.meta.url), "utf8");
  const viewsList = manifest.slice(manifest.indexOf("      views:"), manifest.indexOf("settings:"));
  const exposed = new Set([...viewsList.matchAll(/- \{ name: ([a-z_]+)/g)].map((m) => `src_jira.${m[1]!}`));
  const granted = new Set((DDL.match(/GRANT SELECT ON ([^;]+) TO agents_open/)![1]!).split(",").map((r) => r.trim()));
  const joined = new Set([...DDL.matchAll(/join (src_jira\.[a-z_]+)/g)].map((m) => m[1]!));
  expect(joined.size).toBeGreaterThan(0);
  for (const rel of joined) {
    expect(granted).toContain(rel); // the writer grants it to agents at start
    expect(exposed).toContain(rel); // and the manifest exposes it to apps
  }
});

it("src_jira boards: boards, their filter and project keys, and board sprints land as baseline; a tool error is thrown for the ingest run", async () => {
  const { store, writes, scopes } = fakeStore();
  const json = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
  const call = async (tool: string, args: Record<string, any>) => {
    if (tool === "listJiraBoards") return json({ values: [{ id: 3, name: "PRJ board", type: "scrum", location: { projectKey: "PRJ" } }], isLast: true });
    if (tool === "getJiraBoardConfig") return json({ id: args.boardId, filter: { id: "10001", query: "project = PRJ ORDER BY Rank" } });
    return json({ values: [{ id: 7, state: "active", startDate: "2026-11-03T00:00:00Z", endDate: "2026-11-17T00:00:00Z" }] });
  };
  await syncBoards(store, call, Date.parse("2026-11-11T00:00:00Z"));
  expect(writes.find((w) => w.table === "board")).toMatchObject({ row: { board_id: 3, name: "PRJ board", type: "scrum", project_keys: ["PRJ"], filter_jql: "project = PRJ ORDER BY Rank" }, baseline: true });
  expect(writes.find((w) => w.table === "board_sprint")).toMatchObject({ row: { board_id: 3, sprint_id: 7, state: "active" }, baseline: true });
  await syncBoards(store, call);
  expect(writes.filter((w) => w.table === "board").at(-1)?.baseline).toBe(false);
  expect(scopes.get("boards")?.baselined).toBe(true);
  await expect(syncBoards(store, async () => ({ isError: true, content: [{ type: "text", text: 'Unknown operation "listJiraBoards"' }] }))).rejects.toThrow(/Unknown operation/);
});

it("src_jira boards: a kanban board is stored without asking for its sprints, and one board's sprint error doesn't fail the pass", async () => {
  const { store, writes } = fakeStore();
  const json = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
  const asked: number[] = [];
  const call = async (tool: string, args: Record<string, any>) => {
    if (tool === "listJiraBoards") return json({ values: [{ id: 3, name: "K", type: "kanban" }, { id: 4, name: "S", type: "scrum" }, { id: 5, name: "S2", type: "simple" }], isLast: true });
    if (tool === "getJiraBoardConfig") return json({ id: args.boardId });
    asked.push(args.boardId);
    if (args.boardId === 4) return { isError: true, content: [{ type: "text", text: "400 The board does not support sprints" }] };
    return json({ values: [{ id: 9, state: "active", name: "S2 Sprint 9", goal: "Ship", originBoardId: 5 }] });
  };
  await syncBoards(store, call);
  expect(asked).toEqual([4, 5]);
  expect(writes.filter((w) => w.table === "board").length).toBe(3);
  expect(writes.find((w) => w.table === "board_sprint")).toMatchObject({ row: { board_id: 5, sprint_id: 9 } });
  expect(writes.find((w) => w.table === "sprint")).toMatchObject({ row: { sprint_id: 9, board_id: 5, name: "S2 Sprint 9", state: "active", goal: "Ship" } }); // a team-managed ("simple") board's sprints too
});

it("src_jira changelog: the queue re-reads each issue in full, stores status and sprint changes with from, to, author and time, and marks the issue read at its updated time; a transient error skips, a gone issue is marked", async () => {
  const writes: { table: string; row: Record<string, any>; baseline: boolean }[] = [];
  const queue = [{ key: "PRJ-1", source_updated_at: new Date("2026-11-10T10:00:00Z"), first: true }, { key: "PRJ-2", source_updated_at: new Date("2026-11-09T10:00:00Z") }, { key: "PRJ-3", source_updated_at: null }];
  const store = {
    migrate: async () => undefined,
    upsert: async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => (writes.push({ table: t.name, row, baseline: o.baseline }), "new"),
    pool: { query: async (_sql: string, [skip, key]: [string[], string]) => ({ rows: queue.filter((q) => !skip.includes(q.key) && !writes.some((w) => w.table === "issue_changelog_sync" && w.row.issue_key === q.key)) }) },
  } as unknown as SourceStore;
  const json = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
  const author = { accountId: "a1", displayName: "Ann" };
  const call = async (tool: string, args: Record<string, any>) => {
    if (args.view === "evidence") return json({ issues: [{ key: "PRJ-1", fields: { customFields: { Sprint: { id: "customfield_10020", value: [{ id: 7, boardId: 3, state: "active", name: "S7" }] } } } }], isLast: true });
    if (tool === "searchJiraIssuesUsingJql") return json({ issues: [{ key: "PRJ-1", fields: { summary: "s", project: { key: "PRJ" }, resolution: { name: "Done" }, updated: "2026-11-10T10:00:00.000Z" } }], isLast: true });
    if (args.issueIdOrKey === "PRJ-2") return { isError: true, content: [{ type: "text", text: "Failed to fetch changelog (404): Issue does not exist or you do not have permission to see it." }] };
    if (args.issueIdOrKey === "PRJ-3") return { isError: true, content: [{ type: "text", text: "503 unavailable" }] };
    const page = args.startAt === 0
      ? [{ created: "2026-11-01T10:00+0000", author, items: [{ field: "description", toString: "long text" }, { field: "status", from: "1", fromString: "To Do", to: "2", toString: "In Progress" }] }]
      : [{ created: "2026-11-05T10:00+0000", author, items: [{ field: "Sprint", fieldId: "customfield_10020", from: "6", fromString: "S6", to: "6, 7", toString: "S6, S7" }, { field: "labels", toString: "x" }] }];
    return json({ values: page, startAt: args.startAt, total: 2, isLast: args.startAt === 1 });
  };
  const failed = syncChangelogs(store, call, "https://acme.atlassian.net", Date.now(), 60_000, undefined, 0);
  await expect(failed).rejects.toThrow(/1 issues/); // PRJ-3 will be retried
  expect(writes.filter((w) => w.table === "issue_change").map((w) => w.row)).toMatchObject([
    { issue_key: "PRJ-1", entry_no: 0, item_no: 1, field: "status", from_value: "To Do", to_value: "In Progress", author: "Ann", changed_at: "2026-11-01T10:00+0000" },
    { issue_key: "PRJ-1", entry_no: 1, item_no: 0, field: "Sprint", field_id: "customfield_10020", from_id: "6", to_id: "6, 7", to_value: "S6, S7" },
  ]);
  expect(writes.find((w) => w.table === "issue")).toMatchObject({ row: { key: "PRJ-1", resolution: "Done" }, baseline: true });
  // PRJ-1 was never read before, so its rows are history.
  expect(writes.find((w) => w.row.issue_key === "PRJ-1" && w.table === "issue_change")).toMatchObject({ baseline: true });
  expect(writes.filter((w) => w.table === "issue").length).toBe(1); // the queue writes the revision it holds only
  expect(writes.filter((w) => w.table === "issue_changelog_sync").map((w) => w.row.issue_key)).toEqual(["PRJ-1", "PRJ-2"]); // read; gone (404); PRJ-3 left in the queue
});

it("src_jira history: each listed project is read once as baseline rows, resumes after a budget stop, one failing project doesn't stop the others, a new project is picked up", async () => {
  const { store, writes, scopes } = fakeStore();
  const issue = (key: string, updated: string) => ({ key, fields: { summary: "Old", project: { key: key.split("-")[0] }, updated } });
  const jql: string[] = [];
  let boom = true;
  const call = async (_tool: string, args: Record<string, any>) => {
    if (args.view === "evidence") return { content: [{ type: "text", text: JSON.stringify({ issues: [], isLast: true }) }] };
    jql.push(args.jql);
    if (args.jql.includes('"BAD"') && boom) return { isError: true, content: [{ type: "text", text: "nope" }] };
    const key = /project = "(\w+)"/.exec(args.jql)![1];
    return { content: [{ type: "text", text: JSON.stringify({ issues: [issue(`${key}-1`, "2026-03-01T10:00:00.000+0000")], isLast: true }) }] };
  };
  const now = Date.parse("2026-11-11T00:00:00Z");
  await syncHistory(store, call, "https://acme.atlassian.net", ["AGR", "BAD", "TRM"], 365, now);
  expect(jql[0]).toBe(`project = "AGR" AND updated >= -${365 * 24 * 60 + 5}m ORDER BY updated ASC`);
  expect(writes.filter((w) => w.table === "issue").map((w) => [w.row.key, w.baseline])).toEqual([["AGR-1", true], ["TRM-1", true]]); // BAD failed, TRM still ran
  expect(scopes.get("history:AGR")?.baselined).toBe(true);
  expect(scopes.get("history:BAD")?.baselined).toBe(false);

  writes.length = 0;
  jql.length = 0;
  boom = false;
  await syncHistory(store, call, "https://acme.atlassian.net", ["AGR", "BAD", "TRM", "POS"], 365, now + 1000);
  expect(jql.map((q) => /"(\w+)"/.exec(q)![1])).toEqual(["BAD", "POS"]); // finished projects are never re-read
  expect(scopes.get("history:BAD")?.baselined).toBe(true);

  jql.length = 0;
  await syncHistory(store, call, "https://acme.atlassian.net", ["QQQ"], 365, now, 0); // zero budget: stops before starting
  expect(jql).toEqual([]);
});

it("src_jira: an issue Jira lists late, older than the newest seen but inside the late-item window, is still written", async () => {
  const { store, writes, scopes } = fakeStore();
  const issue = (key: string, updated: string) => ({ key, fields: { summary: "s", status: { name: "Open" }, project: { key: "PRJ" }, updated } });
  let issues = [issue("PRJ-1", "2026-11-10T10:00:00.000+0000")];
  const jql: string[] = [];
  const call = async (_tool: string, args: Record<string, any>) => (args.view === "evidence" ? undefined : jql.push(args.jql), { content: [{ type: "text", text: JSON.stringify({ issues: args.fields[0] === "updated" ? [] : issues, isLast: true }) }] });
  await syncJira(store, call, "https://acme.atlassian.net", Date.parse("2026-11-10T10:30:00Z"));
  expect(scopes.get("issues")?.cursor).toBe("2026-11-10T10:00:00.000Z");
  issues = [issue("PRJ-1", "2026-11-10T10:00:00.000+0000"), issue("PRJ-2", "2026-11-10T09:00:00.000+0000")];
  jql.length = 0;
  writes.length = 0;
  await syncJira(store, call, "https://acme.atlassian.net", Date.parse("2026-11-10T11:00:00Z"));
  expect(jql[0]).toBe("updated >= -180m ORDER BY updated ASC"); // 1 h since the cursor, plus the 2 h window
  expect(writes.some((w) => w.table === "issue" && w.row.key === "PRJ-2")).toBe(true);
});

it("src_jira changelog: the queue key carries the issue read revision, so rows stored under an older read are queued again", async () => {
  const writes: { table: string; row: Record<string, any> }[] = [];
  let asked = "";
  const store = {
    migrate: async () => undefined,
    upsert: async (t: { name: string }, row: Record<string, any>) => (writes.push({ table: t.name, row }), "new"),
    pool: { query: async (_sql: string, [, key]: [string[], string]) => ((asked = key), { rows: writes.length ? [] : [{ key: "PRJ-1", source_updated_at: new Date("2026-11-10T10:00:00Z"), first: false }] }) },
  } as unknown as SourceStore;
  const json = (o: unknown) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
  const call = async (tool: string, args: Record<string, any>) =>
    args.view === "evidence" ? json({ issues: [], isLast: true }) : tool === "searchJiraIssuesUsingJql" ? json({ issues: [{ key: "PRJ-1", fields: { summary: "s", project: { key: "PRJ" }, resolution: { name: "Done" }, updated: "2026-11-10T10:00:00.000Z" } }], isLast: true }) : json({ values: [], isLast: true });
  await syncChangelogs(store, call, "https://acme.atlassian.net", Date.now(), 60_000, undefined, 0);
  expect(writes.find((w) => w.table === "issue")!.row).toMatchObject({ key: "PRJ-1", resolution: "Done" });
  expect(asked).toMatch(/^rev\d+,/);
  expect(writes.find((w) => w.table === "issue_changelog_sync")!.row.fields_key).toBe(asked);
});

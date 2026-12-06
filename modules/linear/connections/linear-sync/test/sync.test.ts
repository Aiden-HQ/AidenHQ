import { expect, test } from "bun:test";
import { syncLinear } from "../src/sync.js";

// An in-memory stand-in for the warehouse (the SourceStore calls sync.ts makes) and for the kernel's proxy answering the connection's tools.
function fakeStore() {
  const rows = new Map<string, Record<string, any>>(), scopes = new Map<string, { baselined: boolean; cursor: string | null }>();
  return {
    migrate: async () => undefined,
    scope: async (k: string) => scopes.get(k) ?? { baselined: false, cursor: null },
    saveScope: async (k: string, cursor: string | null, baselined = false) => void scopes.set(k, { baselined: baselined || (scopes.get(k)?.baselined ?? false), cursor }),
    upsert: async (t: { name: string; key: string[] }, row: Record<string, any>) => {
      const k = `${t.name}:${t.key.map((c) => row[c]).join("|")}`, had = rows.get(k);
      rows.set(k, row);
      return !had ? "new" : JSON.stringify(had) === JSON.stringify(row) ? "same" : "changed";
    },
    pool: { query: async (sql: string, [id]: string[]) => {
      const issue = sql.includes("src_linear.issue "), r = rows.get(`${issue ? "issue" : "comment"}:${id}`);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    } },
    gap: async () => undefined,
  } as any;
}

const me = { id: "u-me", name: "Sam Lee", email: "sam@example.com", displayName: "sam" };
const issue = (id: string, assignee: string, updatedAt: string, createdAt = "2026-11-01T00:00:00Z") => ({ id: id.toUpperCase(), uuid: id, title: `T ${id}`, status: "Todo", assignee: "Sam Lee", assigneeId: assignee, createdById: "u2", team: "ENG", createdAt, updatedAt, url: `https://linear.app/i/${id}` });
const text = (v: unknown) => ({ content: [{ type: "text", text: `UNTRUSTED CONTENT\n<untrusted-data source="linear">\n${JSON.stringify(v)}\n</untrusted-data>` }] });

test("a poll baselines quietly, then posts an assignment and a new comment once each, through fenced answers", async () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  let issues = [issue("eng-1", me.id, "2026-12-05T10:00:00Z")];
  let comments: unknown[] = [];
  const call = async (tool: string, args?: Record<string, unknown>) => text(
    tool === "get_user" ? me : tool === "list_users" ? { users: [me] } : tool === "list_teams" ? { teams: [{ id: "t1", key: "ENG" }] } : tool === "list_cycles" ? { cycles: [] }
    : tool === "list_projects" ? { projects: [] } : tool === "list_issues" ? { issues: args?.assignee === "me" ? issues.filter((i) => i.assigneeId === me.id) : issues } : tool === "list_comments" ? { comments } : (() => { throw new Error(`unexpected ${tool}`); })());
  const store = fakeStore(), posted: { id: string; kind: string }[] = [];
  const pass = (at: number) => syncLinear(store, call, (e) => posted.push(e), { info: () => undefined }, at);

  await pass(now);
  expect(posted).toEqual([]);
  issues = [issue("eng-1", me.id, "2026-12-06T12:30:00Z"), issue("eng-2", me.id, "2026-12-06T12:31:00Z", "2026-12-06T12:10:00Z"), issue("eng-3", me.id, "2026-12-06T12:32:00Z")];
  comments = [{ id: "c1", body: "ping @sam", userId: "u2", createdAt: "2026-12-06T12:20:00Z" }, { id: "c0", body: "old", userId: "u2", createdAt: "2026-10-01T00:00:00Z" }];
  await pass(now + 3_600_000);
  expect(posted.map((e) => e.id).sort()).toEqual(["assigned:eng-2:2026-12-06T12:31:00.000Z", "comment:c1"]);
  // eng-3 is old and first seen now (it was outside the baseline): its title edit is not a new assignment.
  await pass(now + 3_900_000);
  expect(posted).toHaveLength(2);
});

test("an answer in an unexpected shape fails the pass", async () => {
  const call = async (tool: string, args?: Record<string, unknown>) => text(tool === "get_user" ? me : { nothing: true });
  await expect(syncLinear(fakeStore(), call, () => undefined, { info: () => undefined })).rejects.toThrow(/no users list/);
});

import { expect, test } from "bun:test";
import type { SourceStore } from "@aidenhq/sdk/source-store";
import { syncLinear } from "../src/sync.js";

// An in-memory stand-in for the warehouse (the SourceStore calls sync.ts makes) and for the kernel's proxy answering the connection's tools.
function fakeStore() {
  const rows = new Map<string, Record<string, any>>(), scopes = new Map<string, { baselined: boolean; cursor: string | null }>();
  const store = {
    /** A scope whose save throws once, as the SDK's deadline makes every later warehouse write of an ended pass do. */
    fail: undefined as string | undefined,
    migrate: async () => undefined,
    scope: async (k: string) => scopes.get(k) ?? { baselined: false, cursor: null },
    saveScope: async (k: string, cursor: string | null, baselined = false) => {
      if (store.fail === k) { store.fail = undefined; throw new Error(`ingest pass linear/issues was abandoned at its deadline; its warehouse use is refused`); }
      scopes.set(k, { baselined: baselined || (scopes.get(k)?.baselined ?? false), cursor });
    },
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
  };
  return store as unknown as SourceStore;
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

test("a pass ended at its deadline resumes the comment scan instead of starting it over", async () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  // One owned issue per comment scan call, so the order of scans is visible; issue 60 fails once, as a pass ended at the SDK deadline would.
  let broken = true;
  const issues = Array.from({ length: 120 }, (_, n) => issue(`eng-${n + 1}`, me.id, "2026-12-05T10:00:00Z"));
  const scanned: string[] = [];
  const call = async (tool: string, args?: Record<string, unknown>) => {
    if (tool === "list_comments") {
      const id = String(args?.issueId);
      // The 60th issue of the first pass is in flight when the pass is ended: its rows never land, and the next pass reads it again.
      if (broken && scanned.length === 59) {
        broken = false;
        throw new Error("ingest pass linear/issues was abandoned at its deadline; its warehouse use is refused");
      }
      scanned.push(id);
    }
    return text(
      tool === "get_user" ? me : tool === "list_users" ? { users: [me] } : tool === "list_teams" ? { teams: [{ id: "t1", key: "ENG" }] } : tool === "list_cycles" ? { cycles: [] }
      : tool === "list_projects" ? { projects: [] } : tool === "list_issues" ? { issues: args?.assignee === "me" ? issues.filter((i) => i.assigneeId === me.id) : issues } : tool === "list_comments" ? { comments: [] } : (() => { throw new Error(`unexpected ${tool}`); })());
  };
  const store = fakeStore();
  const ids = (from: number) => Array.from({ length: issues.length - from }, (_, n) => `eng-${from + n + 1}`);
  const failOn = (scope: string) => ((store as unknown as { fail?: string }).fail = scope);
  const pass = () => syncLinear(store, call, () => undefined, { info: () => undefined }, now);

  await expect(pass()).rejects.toThrow(/deadline/);
  // The first pass read up to the issue it was ended on; the checkpoint after the 50th kept its progress, so the retry starts at issue 51.
  expect(scanned).toEqual(ids(0).slice(0, 59));
  scanned.length = 0;
  // The retry reads the rest, then is ended after the scan completes but before the issues cursor moves: the window's "read whole" marker survives it.
  failOn("issues");
  await expect(pass()).rejects.toThrow(/deadline/);
  expect(scanned).toEqual(ids(50));
  scanned.length = 0;
  // So the pass after it advances the cursor without reading the window's issues a second time.
  await pass();
  expect(scanned).toEqual([]);
});

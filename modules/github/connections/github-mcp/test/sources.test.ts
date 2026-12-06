import { expect, it } from "bun:test";
import { itemRow, syncEmails, syncOrg, syncPass } from "../src/sources.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";
import { createAccess } from "../src/client.js";
import { Projects } from "../src/projects.js";
import { accessFor } from "./fake-access.js";

// The writer side against a fake store: what lands, and with which baseline flag (the SQL itself was smoke-run on postgres:17).
function fakeStore() {
  const scopes = new Map<string, { baselined: boolean; cursor: string | null }>();
  const writes: { table: string; row: Record<string, any>; baseline: boolean }[] = [];
  const runs: { scope: string; error: string | null }[] = []; // each pass's finish row, as SourceStore.run records it (a failure keeps its message, then rethrows)
  const onBoard = new Map<string, string | null>(); // item_id -> its stored content_type (null: stored without content)
  const store = {
    migrate: async () => undefined,
    run: async (_source: string, scope: string, fn: () => Promise<number>) => {
      try { return await fn(); } catch (err) { runs.push({ scope, error: String((err as Error).message) }); throw err; }
    },
    scopesByPrefix: async () => new Map(),
    scope: async (s: string) => scopes.get(s) ?? { baselined: false, cursor: null },
    saveScope: async (s: string, cursor: string | null, baselined = false) => void scopes.set(s, { baselined: baselined || !!scopes.get(s)?.baselined, cursor: cursor ?? scopes.get(s)?.cursor ?? null }),
    upsert: async (t: { name: string }, row: Record<string, any>, o: { baseline: boolean }) => {
      if (t.name === "project_item") void (row.removed ? onBoard.delete(row.item_id) : onBoard.set(row.item_id, "content_type" in row ? row.content_type : (onBoard.get(row.item_id) ?? null)));
      return (writes.push({ table: t.name, row, baseline: o.baseline }), "new");
    },
    pool: { query: async () => ({ rows: [...onBoard].map(([item_id, content_type]) => ({ item_id, content_type })) }) },
  };
  return { store: store as unknown as SourceStore, writes, scopes, runs };
}

it("src_github: an org's first sync is a baseline (issues, PRs, boards); later passes read from the cursor; items gone from a board are removed", async () => {
  const { store, writes, scopes } = fakeStore();
  const issue = (n: number, updated: string, pr = false) => ({
    number: n, title: `t${n}`, body: "b", state: "open", user: { id: 1, login: "ann" }, assignees: [], labels: [{ name: "p1" }], html_url: `https://github.com/o/r/issues/${n}`,
    repository_url: "https://api.github.com/repos/o/r", created_at: updated, updated_at: updated, ...(pr ? { pull_request: { merged_at: null } } : {}),
  });
  let items = [{ id: "I1", updatedAt: "2026-11-10T00:00:00Z", content: { __typename: "Issue", title: "Ship", url: "u", number: 1, state: "OPEN", repository: { nameWithOwner: "o/r" } }, fieldValues: { nodes: [{ __typename: "ProjectV2ItemFieldSingleSelectValue", name: "Todo", field: { name: "Status" } }] } }];
  let issues = [issue(1, "2026-11-10T00:00:00Z")];
  const queries: string[] = [];
  const gh = {
    account: async () => ({ user: false, projects: true }),
    request: async (_org: string, _m: string, path: string, body?: any) => {
      if (path.startsWith("/search/issues")) {
        queries.push(decodeURIComponent(path));
        return { items: path.includes("pull-request") ? [] : issues };
      }
      if (body.query.includes("projectsV2(")) return { data: { organization: { projectsV2: { pageInfo: { hasNextPage: false }, nodes: [{ number: 5, title: "Roadmap", url: "b", closed: false, updatedAt: "x" }] } } } };
      return { data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false }, nodes: items } } } } };
    },
  };

  await syncOrg(store, gh as any, "o", Date.parse("2026-11-11T00:00:00Z"));
  expect(queries[0]).toContain("org:o is:issue updated:>=2026-10-12T00:00:00Z"); // the baseline window
  expect(writes.find((w) => w.table === "issue")).toMatchObject({ row: { repo: "o/r", number: 1, kind: "issue", labels: ["p1"] }, baseline: true });
  expect(writes.find((w) => w.table === "project_item")).toMatchObject({ row: { project: "o/5", item_id: "I1", fields: { Status: "Todo" } }, baseline: true });
  expect(writes.find((w) => w.table === "users")?.row).toEqual({ user_id: "1", handle: "ann", is_bot: false });
  expect(scopes.get("issues:o")).toEqual({ baselined: true, cursor: "2026-11-09T22:00:00Z" }); // the newest item less the late-item window

  writes.length = 0;
  queries.length = 0;
  issues = [issue(2, "2026-11-11T01:00:00Z")];
  items = [];
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-11T02:00:00Z")); // boards are read at most hourly
  expect(queries[0]).toContain("updated:>=2026-11-09T22:00:00Z");
  expect(writes.find((w) => w.table === "issue")).toMatchObject({ row: { number: 2 }, baseline: false });
  expect(writes.filter((w) => w.table === "project_item")).toEqual([{ table: "project_item", row: { project: "o/5", item_id: "I1", removed: true }, baseline: false }]);
});

it("src_github: an item the search lists late, older than the newest seen but inside the late-item window, is still written", async () => {
  const { store, writes } = fakeStore();
  const issue = (n: number, updated: string) => ({ number: n, title: `t${n}`, state: "open", user: { id: 1, login: "ann" }, assignees: [], labels: [], html_url: `https://github.com/o/r/issues/${n}`, repository_url: "https://api.github.com/repos/o/r", created_at: updated, updated_at: updated });
  let issues = [issue(1, "2026-11-10T10:00:00Z")];
  const queries: string[] = [];
  const gh = {
    account: async () => ({ user: false, projects: false }),
    request: async (_o: string, _m: string, path: string) => {
      if (!path.startsWith("/search/issues")) return {};
      if (path.includes("pull-request")) return { total_count: 0, items: [] };
      queries.push(decodeURIComponent(path));
      return { total_count: issues.length, items: issues };
    },
  };
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-10T11:00:00Z"));
  issues = [issue(1, "2026-11-10T10:00:00Z"), issue(2, "2026-11-10T09:30:00Z")]; // #2 is listed only now, though it was updated before #1
  queries.length = 0;
  writes.length = 0;
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-10T11:05:00Z"));
  expect(queries[0]).toContain("updated:>=2026-11-10T08:00:00Z");
  expect(writes.some((w) => w.table === "issue" && w.row.number === 2)).toBe(true);
});

it("src_github: a walk that can't account for every item leaves the cursor where it was, so nothing is skipped", async () => {
  const { store, scopes } = fakeStore();
  const issue = (n: number, updated: string) => ({ number: n, title: `t${n}`, state: "open", user: { id: 1, login: "ann" }, assignees: [], labels: [], html_url: `https://github.com/o/r/issues/${n}`, repository_url: "https://api.github.com/repos/o/r", created_at: updated, updated_at: updated });
  // Past 1000 matches (only the oldest 1000 are asked for), one item moves on and shifts the next onto a page already read:
  // every attempt comes back one short, so the cursor must not move past the item that was never seen.
  let shifted = true;
  let calls = 0;
  const gh = {
    account: async () => ({ user: false, projects: false }),
    request: async (_o: string, _m: string, path: string) => {
      if (!path.startsWith("/search/issues")) return {};
      if (path.includes("pull-request")) return { total_count: 0, items: [] };
      const page = Number(/[?&]page=(\d+)/.exec(path)![1]);
      calls++;
      const items = [];
      for (let i = 0; i < 100; i++) {
        // The oldest item of each attempt jumps to the end (its update moved it), so the walk's distinct count is one short.
        const n = shifted && page === 1 && i === 0 ? 1001 : (page - 1) * 100 + i + 1;
        items.push(issue(n, `2026-11-10T00:${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}Z`));
      }
      return { total_count: 5000, items };
    },
  };
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-11T00:00:00Z"));
  shifted = false;
  expect(scopes.get("issues:o")?.cursor).toBeNull(); // never past a gap
  expect(calls).toBe(30); // ten pages, three attempts
});

it("src_github: past 1000 matches the next window starts on a re-read boundary, so a later update can't slip between windows", async () => {
  const { store, scopes } = fakeStore();
  const issue = (n: number) => ({ id: n, number: n, title: `t${n}`, state: "open", user: { id: 1, login: "ann" }, assignees: [], labels: [], html_url: `https://github.com/o/r/issues/${n}`, repository_url: "https://api.github.com/repos/o/r", created_at: "2026-01-01T00:00:00Z", updated_at: `${new Date(Date.parse("2026-01-01T00:00:00Z") + n * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z")}` });
  const gh = {
    account: async () => ({ user: false, projects: false }),
    request: async (_o: string, _m: string, path: string) => {
      if (!path.startsWith("/search/issues")) return {};
      if (path.includes("pull-request")) return { total_count: 0, items: [] };
      const page = Number(/[?&]page=(\d+)/.exec(path)![1]);
      return { total_count: 5000, items: Array.from({ length: 100 }, (_, i) => issue((page - 1) * 100 + i + 1)) };
    },
  };
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-11T00:00:00Z"));
  const cursor = scopes.get("issues:o")!.cursor!;
  // Not the newest item (which would leave a gap for anything updated mid-walk): 100 items back from it.
  const newest = issue(1000).updated_at!;
  expect(cursor).toBe(issue(900).updated_at!);
  expect(cursor < newest).toBe(true);
});

it("an item whose content GitHub refused writes only the board's own columns", () => {
  const row = itemRow("acme/1", { id: "i1", content: null, updatedAt: "t", fieldValues: { nodes: [] } }, true);
  expect(Object.keys(row).sort()).toEqual(["archived", "fields", "item_id", "project", "removed", "source_updated_at"]);
});

it("an item that simply has no content is written as returned", () => {
  expect(itemRow("acme/1", { id: "i1", content: null, updatedAt: "t", fieldValues: { nodes: [] } })).toMatchObject({ title: null, url: null, state: null, labels: [] });
});

it("src_github: only the item whose own error is the content refusal keeps its stored details", async () => {
  const { store, writes } = fakeStore();
  const nodes = [{ id: "A", updatedAt: "t", content: null, fieldValues: { nodes: [] } }, { id: "B", updatedAt: "t", content: null, fieldValues: { nodes: [] } }];
  const gh = {
    account: async () => ({ user: false, projects: true }),
    request: async (_o: string, _m: string, path: string, body?: any) => {
      if (path.startsWith("/search/issues")) return { items: [] };
      if (body.query.includes("projectsV2(")) return { data: { organization: { projectsV2: { pageInfo: { hasNextPage: false }, nodes: [{ number: 5, title: "R", url: "b", closed: false, updatedAt: "x" }] } } } };
      return { data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false }, nodes } } } }, errors: [{ type: "FORBIDDEN", path: ["organization", "projectV2", "items", "nodes", 1, "content"], message: "m" }] };
    },
  };
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-11T00:00:00Z"));
  const rows = writes.filter((w) => w.table === "project_item").map((w) => w.row);
  expect("title" in rows.find((r) => r.item_id === "A")!).toBe(true);
  expect("title" in rows.find((r) => r.item_id === "B")!).toBe(false);
});

it("src_github: a closed board with a refused item is read again weekly, and an item's first content read is a backfill", async () => {
  const { store, scopes, writes } = fakeStore();
  let granted = false;
  const node = () => ({ id: "A", updatedAt: "t", content: granted ? { __typename: "Issue", title: "T", url: "u", number: 1, state: "OPEN", repository: { nameWithOwner: "x/y" } } : null, fieldValues: { nodes: [] } });
  let reads = 0;
  const gh = {
    account: async () => ({ user: false, projects: true }),
    request: async (_o: string, _m: string, path: string, body?: any) => {
      if (path.startsWith("/search/issues")) return { items: [] };
      if (body.query.includes("projectsV2(")) return { data: { organization: { projectsV2: { pageInfo: { hasNextPage: false }, nodes: [{ number: 5, title: "R", url: "b", closed: true, updatedAt: "x" }] } } } };
      reads++;
      return { data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false }, nodes: [node()] } } } }, ...(granted ? {} : { errors: [{ type: "FORBIDDEN", path: ["organization", "projectV2", "items", "nodes", 0, "content"], message: "m" }] }) };
    },
  };
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-11T00:00:00Z"));
  expect(scopes.get("board:o/5")?.baselined).toBe(true);
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-12T00:00:00Z"));
  expect(reads).toBe(1);
  granted = true;
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-19T00:00:01Z"));
  expect(reads).toBe(2);
  const last = writes.filter((w) => w.table === "project_item").slice(-2);
  expect(last[0]).toMatchObject({ row: { title: "T" }, baseline: true }); // the content first: backfill
  expect(last[1]).toMatchObject({ baseline: false, row: { url: "u" } }); // then the board's own columns: normal change logging, the change record's link
  expect("title" in last[1]!.row).toBe(false);
});


// The scope store plus the two statements a retirement writes: the retired ingest_run row and the scope rows' delete. The
// writer holds an org's rows as the sync scopes it writes: `issues:<org>`, `prs:<org>` and `board:<org>/<number>` (the
// `org:<org>` pass name has no row of its own).
function retireStore(orgs: string[]) {
  const held = new Map(orgs.flatMap((o) => [`issues:${o}`, `prs:${o}`, `board:${o}/1`].map((s) => [s, { baselined: true, cursor: "2026-11-10T00:00:00Z", syncedAt: 0 }] as [string, { baselined: boolean; cursor: string | null; syncedAt: number }])));
  const retired: { source: string; scope: string; error: string | null; status: string }[] = [];
  const deleted: string[] = [];
  const queries: string[] = [];
  const saved: string[] = [];
  const store = {
    scopesByPrefix: async (prefix: string) => new Map([...held].filter(([s]) => s.startsWith(prefix))),
    run: async (_source: string, _scope: string, fn: () => Promise<number>) => fn(),
    migrate: async () => undefined,
    scope: async () => ({ baselined: true, cursor: null }),
    saveScope: async (scope: string) => void (saved.push(scope), held.set(scope, { baselined: false, cursor: null, syncedAt: 0 })),
    upsert: async () => "same",
    pool: {
      query: async (sql: string, p: any[] = []) => {
        queries.push(sql);
        if (sql.startsWith("INSERT INTO src_meta.ingest_run")) retired.push({ source: p[0], scope: p[1], error: null, status: "retired" });
        if (sql.startsWith("DELETE FROM src_github.scope")) {
          deleted.push(p[0]);
          held.delete(p[0]);
        }
        return { rows: [] };
      },
    },
  };
  return { store: store as unknown as SourceStore, held, retired, deleted, queries, saved };
}

it("src_github: an org dropped from the configured list gets one retired ingest_run row and loses its scope rows; a re-start writes nothing", async () => {
  const { store, held, retired, deleted } = retireStore(["acme", "kept"]);
  await syncPass(store, { account: async () => ({ user: false, projects: false }), request: async () => ({ items: [] }) } as any, ["kept"], { info: () => {}, warn: () => {} } as any)();

  expect(retired).toEqual([{ source: "github", scope: "org:acme", error: null, status: "retired" }, { source: "github", scope: "velocity:acme", error: null, status: "retired" }]); // the org's sync and its velocity pass
  expect(deleted.sort()).toEqual(["board:acme/1", "issues:acme", "prs:acme"]);
  expect([...held.keys()].filter((s) => s.includes("acme"))).toEqual([]);
  expect([...held.keys()].filter((s) => s.includes("kept")).sort()).toEqual(["board:kept/1", "issues:kept", "org:kept", "prs:kept"]);

  // A second start (the process restarts, or a later tick) finds the rows gone and writes nothing new.
  retired.length = 0;
  deleted.length = 0;
  await syncPass(store, { account: async () => ({ user: false, projects: false }), request: async () => ({ items: [] }) } as any, ["kept"], { info: () => {}, warn: () => {} } as any)();
  expect(retired).toEqual([]);
  expect(deleted).toEqual([]);
});

it("src_github: an org name compares case-insensitively, and a removed org's history is retired under both spellings", async () => {
  // Configured as "acme", the writer holds the old release's "Acme" rows: kept, not retired.
  const kept = retireStore(["Acme"]);
  await syncPass(kept.store, { account: async () => ({ user: false, projects: false }), request: async () => ({ items: [] }) } as any, ["acme"], { info: () => {}, warn: () => {} } as any)();
  expect(kept.retired).toEqual([]);
  expect(kept.deleted).toEqual([]);

  // Removed: a marker under both spellings, so whichever the failed history used, it is retired.
  const gone = retireStore(["Acme"]);
  await syncPass(gone.store, { account: async () => ({ user: false, projects: false }), request: async () => ({ items: [] }) } as any, [], { info: () => {}, warn: () => {} } as any)();
  expect(gone.retired.map((r) => r.scope).sort()).toEqual(["org:Acme", "org:acme", "velocity:Acme", "velocity:acme"]);
  expect(gone.deleted.sort()).toEqual(["board:Acme/1", "issues:Acme", "prs:Acme"]);
});

it("src_github: an org records its own scope row before its first request, so an org whose passes all fail is still retired once removed", async () => {
  // A configured org that has never saved a scope row (its every pass failed): syncPass saves `org:<org>` before syncOrg.
  const { store, held, retired, deleted, saved } = retireStore([]);
  const failing = { account: async () => { throw new Error("GitHub refused: SSO required"); }, request: async () => ({ items: [] }) } as any;
  await syncPass(store, failing, ["acme"], { info: () => {}, warn: () => {} } as any)();
  expect(saved).toContain("org:acme");
  expect(held.has("org:acme")).toBe(true);

  // Removed with no orgs left to sync: the retirement sweep still runs and retires it.
  await syncPass(store, failing, [], { info: () => {}, warn: () => {} } as any)();
  expect(retired).toEqual([{ source: "github", scope: "org:acme", error: null, status: "retired" }, { source: "github", scope: "velocity:acme", error: null, status: "retired" }]);
  expect(deleted).toEqual(["org:acme"]);
});

it("src_github emails: the public profile email, else a commit address in the configured orgs; noreply and renamed logins never stored; weekly", async () => {
  const { store, writes, scopes } = fakeStore();
  (store as any).pool.query = async () => ({ rows: [{ user_id: "1", handle: "ann" }, { user_id: "2", handle: "bob" }, { user_id: "3", handle: "cy" }, { user_id: "4", handle: "di" }, { user_id: "5", handle: "ed" }] });
  const searches: string[] = [];
  const gh = {
    request: async (_o: string, _m: string, path: string) => {
      if (path.startsWith("/users/")) {
        const h = path.slice(7);
        return { id: h === "ed" ? 99 : { ann: 1, bob: 2, cy: 3, di: 4 }[h], email: h === "ann" ? "Ann@Corp.com" : h === "di" ? "1+di@users.noreply.github.com" : h === "ed" ? "ed@evil.io" : null };
      }
      const q = decodeURIComponent(path);
      searches.push(q);
      const commit = (email: string) => ({ author: { login: q.match(/author:(\w+)/)![1] }, commit: { author: { email } } });
      return { items: q.includes("author:bob") ? [commit("no-reply@aidenhq.ai"), commit("bob@work.io")] : q.includes("author:di") ? [commit("di@x.org")] : [commit("cy@users.noreply.github.com")] };
    },
  };
  await syncEmails(store, gh as any, ["o", "p"], Date.parse("2026-11-30T00:00:00Z"));
  expect(writes.map((w) => w.row)).toEqual([{ user_id: "1", email: "ann@corp.com" }, { user_id: "2", email: "bob@work.io" }, { user_id: "4", email: "di@x.org" }]);
  expect(searches[0]).toContain("OR feat) author:bob user:o user:p"); // search text is required: qualifiers alone are a 422
  expect(scopes.get("emails")?.cursor).toBe("done:2026-11-30T00:00:00.000Z");
  writes.length = 0;
  expect(await syncEmails(store, gh as any, ["o"], Date.parse("2026-12-02T00:00:00Z"))).toBe(0); // within the week
  expect(writes).toEqual([]);
});

it("src_github emails: a commit by someone else never gives an address, and an unsearchable login (422) is skipped, not fatal", async () => {
  const { store, writes, scopes } = fakeStore();
  (store as any).pool.query = async () => ({ rows: [{ user_id: "1", handle: "ann" }, { user_id: "2", handle: "bob" }] });
  const gh = {
    request: async (_o: string, _m: string, path: string) => {
      if (path.startsWith("/users/")) return { id: path === "/users/ann" ? 1 : 2, email: null };
      if (path.includes("author:ann")) throw new Error('GitHub GET /search/commits failed (422): "Validation Failed"');
      return { items: [{ author: { login: "zed" }, commit: { author: { email: "zed@x.io" } } }] };
    },
  };
  expect(await syncEmails(store, gh as any, ["o"], Date.parse("2026-11-30T00:00:00Z"))).toBe(0);
  expect(writes).toEqual([]);
  expect(scopes.get("emails")?.cursor).toBe("done:2026-11-30T00:00:00.000Z");
});

it("src_github emails: a pass that runs out of time keeps the round open at its place, and its requests inherit the deadline", async () => {
  const people = [{ user_id: "1", handle: "ann" }, { user_id: "2", handle: "bob" }, { user_id: "3", handle: "cy" }];
  const { store, writes, scopes } = fakeStore();
  const afterParam = (params: any[]) => Number(params[0]);
  (store as any).pool.query = async (_sql: string, params: any[]) => ({ rows: people.filter((p) => Number(p.user_id) > afterParam(params)) });
  const ids: Record<string, number> = { ann: 1, bob: 2, cy: 3 };
  const deadlines: (number | undefined)[] = [];
  let clock = Date.parse("2026-11-30T00:00:00Z");
  const gh = {
    request: async (_o: string, _m: string, path: string, _b?: unknown, o?: { deadline?: number }) => {
      deadlines.push(o?.deadline);
      clock += 1000; // every read costs the pass a second
      if (path.startsWith("/users/")) return { id: ids[path.slice(7)], email: path === "/users/bob" ? "bob@work.io" : null };
      return { items: [] };
    },
  };
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    // A two-second budget reads one person (two reads), then yields: the cursor holds the round's place, never `done:`.
    const byTwo = Date.parse("2026-11-30T00:00:02Z");
    expect(await syncEmails(store, gh as any, ["o"], Date.parse("2026-11-30T00:00:00Z"), undefined, byTwo)).toBe(0);
    expect(scopes.get("emails")?.cursor).toBe("after:1");
    expect(deadlines).toEqual([byTwo, byTwo]);
    expect(writes).toEqual([]);
    // A budget spent before its first person leaves the round exactly where it was: not `done:`, so the round stays open.
    const spent = Date.parse("2026-12-01T00:00:00Z");
    clock = spent;
    await syncEmails(store, gh as any, ["o"], spent, undefined, spent);
    expect(scopes.get("emails")?.cursor).toBe("after:1");
    expect(writes).toEqual([]);
  } finally {
    Date.now = realNow;
  }
  // The next pass resumes after that person, not from the top, and a list read to its end closes the round.
  clock = Date.parse("2026-11-30T00:15:00Z");
  const asked: string[] = [];
  gh.request = async (_o: string, _m: string, path: string) => (asked.push(path), path.startsWith("/users/") ? { id: ids[path.slice(7)], email: path === "/users/bob" ? "bob@work.io" : null } : { items: [] });
  await syncEmails(store, gh as any, ["o"], Date.parse("2026-11-30T00:15:00Z"));
  expect(asked[0]).toBe("/users/bob");
  expect(writes.map((w) => w.row)).toEqual([{ user_id: "2", email: "bob@work.io" }]);
  expect(scopes.get("emails")?.cursor).toBe("done:2026-11-30T00:15:00.000Z");
});

it("src_github: a scope whose first scan came back incomplete is not marked baselined, so the next pass backfills", async () => {
  const { store, scopes, writes } = fakeStore();
  const issue = (n: number, updated: string) => ({ id: n, number: n, title: `t${n}`, state: "open", user: { id: 1, login: "ann" }, assignees: [], labels: [], html_url: `https://github.com/o/r/issues/${n}`, repository_url: "https://api.github.com/repos/o/r", created_at: updated, updated_at: updated });
  // The first walk can't account for every item: one moves on every attempt, so all three attempts come back a short.
  let shifted = true;
  const gh = {
    account: async () => ({ user: false, projects: false }),
    request: async (_o: string, _m: string, path: string) => {
      if (!path.startsWith("/search/issues")) return {};
      if (path.includes("pull-request")) return { total_count: 0, items: [] };
      const page = Number(/[?&]page=(\d+)/.exec(path)![1]);
      const items = [];
      for (let i = 0; i < (page === 1 ? (shifted ? 99 : 100) : 0); i++) {
        const n = shifted && page === 1 && i === 0 ? 1001 : (page - 1) * 100 + i + 1;
        items.push(issue(n, `2026-11-10T00:00:${String(n % 60).padStart(2, "0")}Z`));
      }
      return { total_count: shifted ? 1000 : 100, items };
    },
  };
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-11T00:00:00Z"));
  // The initial scan wrote a baseline (its rows are backfill), but the scope stays open: the next pass is not a live change.
  expect(writes.find((w) => w.table === "issue")?.baseline).toBe(true);
  expect(scopes.get("issues:o")).toEqual({ baselined: false, cursor: null });

  // The next pass reads again from the baseline window and writes as a baseline, not as live changes.
  shifted = false;
  writes.length = 0;
  await syncOrg(store, gh as any, "o", Date.parse("2026-11-11T01:00:00Z"));
  expect(writes.find((w) => w.table === "issue")?.baseline).toBe(true);
  expect(scopes.get("issues:o")?.baselined).toBe(true);
});

// GitHub's answer to `GET /search/issues` for an org whose SAML SSO the owner hasn't authorized: a 422 that names the org.
const samlSearch = (org: string) => new Response(JSON.stringify({ message: "Validation Failed", errors: [{ resource: "Search", field: "q", code: "invalid", message: `Access to the requested organization (${org}) is blocked by SAML single sign-on. Your session or token does not satisfy the organization's or enterprise's conditional access policies.` }] }), { status: 422 });
/** An org that answers: one issue, in the shape the search returns. */
const listing = (org: string) => new Response(JSON.stringify({ total_count: 1, items: [{ id: 1, number: 1, title: "t", state: "open", user: { id: 1, login: "ann" }, assignees: [], labels: [], html_url: `https://github.com/${org}/r/issues/1`, repository_url: `https://api.github.com/repos/${org}/r`, created_at: "2026-11-11T00:10:00Z", updated_at: "2026-11-11T00:10:00Z" }] }), { status: 200 });

it("src_github: an org blocked by SAML SSO on /search/issues fails its scope as the typed sso need (that ingest_run error, no cursor, no rows), and a pass after authorizing clears it", async () => {
  const { store, writes, scopes, runs } = fakeStore();
  let blocked = true;
  let fail = "";
  // The one real client (src/client.ts) over a fake GitHub, so its classifier runs; `request` rethrows exactly as projects.ts does.
  let clock = Date.parse("2026-11-11T00:00:00Z");
  const access = createAccess({ auth: { headers: async () => ({ authorization: "Bearer gho_owner" }), refresh: async () => {}, status: () => ({ state: "ok", since: "" }), mark: () => {}, signedIn: () => true }, now: () => clock, sleep: async (ms) => void (clock += ms), fetchImpl: (async (url: string) => {
    if (!url.includes("/search/issues")) return new Response(JSON.stringify({ user: false, projects: false }), { status: 200 });
    const org = decodeURIComponent(url).match(/org:(\w+)/)![1]!;
    return blocked && org === "acme" ? samlSearch(org) : listing(org);
  }) as typeof fetch });
  const request = async (org: string, method: string, path: string) => {
    try { return await new Projects(access).request(org, method, path); } catch (e) { fail = (e as Error).message; throw e; }
  };
  // Existing orgs with a place to keep: the blocked one's cursor must not move.
  for (const org of ["acme", "kept"]) scopes.set(`issues:${org}`, { baselined: true, cursor: "2026-11-10T00:00:00Z" });
  await syncPass(store, { account: async () => ({ user: false, projects: false }), request } as any, ["acme", "kept"], { info: () => {}, warn: () => {} } as any)();
  // The failed scope says why: the org and its Authorize link, not GitHub's bare 422.
  expect(fail).toStartWith("The acme organization needs you to authorize single sign-on for AidenHQ: https://github.com/orgs/acme/sso");
  expect(runs.find((r) => r.scope === "org:acme")?.error).toStartWith("The acme organization needs you to authorize single sign-on for AidenHQ: https://github.com/orgs/acme/sso"); // the org's ingest_run row, never a bare 422
  expect(scopes.get("issues:acme")?.cursor).toBe("2026-11-10T00:00:00Z"); // no cursor advance
  expect(writes.filter((w) => w.table === "issue" && String(w.row.url).includes("/acme/"))).toEqual([]); // nothing written for it
  expect(scopes.get("issues:kept")).toMatchObject({ baselined: true }); // the other org completed
  expect(writes.some((w) => w.table === "issue" && String(w.row.url).includes("github.com/kept/"))).toBe(true);
  expect(access.status().problems).toEqual([{ org: "acme", cause: "sso", url: "https://github.com/orgs/acme/sso", message: expect.stringContaining("blocked by SAML single sign-on") }]); // the card's row, with its Authorize action

  // Authorized later: a normal pass reads it and baselines the scope, with no manual reset.
  blocked = false;
  await syncOrg(store, { account: async () => ({ user: false, projects: false }), request } as any, "acme", Date.parse("2026-11-11T00:15:00Z"));
  expect(scopes.get("issues:acme")?.baselined).toBe(true);
  expect(scopes.get("issues:acme")?.cursor).not.toBe("2026-11-10T00:00:00Z");
  // A search 200 is not proof: it answers partial or public results under SSO. The search-derived warning expires with the GraphQL ones.
  const card = () => access.status().problems;
  clock = Date.parse("2026-11-11T02:00:01Z");
  expect(card()).toEqual([]);
});

it("src_github: a /search/issues 422 that isn't a SAML SSO block stays an ordinary error, with no sso need", async () => {
  const { store } = fakeStore();
  const access = accessFor(() => new Response(JSON.stringify({ message: "Validation Failed", errors: [{ resource: "Search", field: "q", code: "missing" }] }), { status: 422 }));
  const gh = { account: async () => ({ user: false, projects: false }), request: async (org: string, method: string, path: string) => new Projects(access).request(org, method, path) };
  expect(await syncOrg(store, gh as any, "acme", Date.parse("2026-11-11T00:00:00Z")).catch((e: Error) => e.message)).toMatch(/failed \(422\).*Validation Failed/);
  expect(access.status().problems).toEqual([]);
});

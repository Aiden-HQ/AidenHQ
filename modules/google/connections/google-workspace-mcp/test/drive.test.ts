import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { checkGoogle, MultiWorkspace } from "../src/accounts.js";
import { GoogleClient } from "../src/google.js";
import { driveSearchQ, Workspace } from "../src/workspace.js";

type Call = { url: URL };
const DRIVE = "/drive/v3/files";

const file = (id: string, name = `Doc ${id}`) => ({ id, name, mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-11-20T10:00:00.000Z" });

type Paged = { files: ReturnType<typeof file>[]; nextPageToken?: string }[];

/**
 * A Drive list of chunks served a page at a time: a request's `pageSize` cuts a chunk, handing back `part-<chunk>-<offset>`
 * for the rest, else `page-<chunk+1>` for the next chunk. `nextPageToken` on a chunk pins that literal token, so a test can
 * say what Google hands out.
 */
function serve(chunks: Paged, url: URL, forced: Map<string, string>) {
  const token = url.searchParams.get("pageToken");
  let chunk = 0, offset = 0;
  if (token?.startsWith("part-")) [chunk, offset] = token.slice(5).split("-").map(Number) as [number, number];
  else if (token?.startsWith("page-")) chunk = Number(token.slice(5));
  const rows = chunks[chunk]?.files ?? [];
  const rest = rows.slice(offset);
  const take = rest.slice(0, Math.max(1, Number(url.searchParams.get("pageSize") ?? 100)));
  const pinned = offset === 0 ? forced.get(`${chunk}`) : undefined;
  const next = rest.length > take.length ? `part-${chunk}-${offset + take.length}` : pinned ?? (chunks[chunk + 1] ? `page-${chunk + 1}` : undefined);
  return { files: take, ...(next ? { nextPageToken: next } : {}) };
}

function oneAccountDrive(chunks: Paged) {
  const calls: Call[] = [];
  const forced = new Map(chunks.flatMap((c, i) => (c.nextPageToken ? [[String(i), c.nextPageToken] as [string, string]] : [])));
  const impl = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
    if (url.pathname !== DRIVE) return new Response("not found", { status: 404 });
    calls.push({ url });
    return Response.json(serve(chunks, url, forced));
  }) as typeof fetch;
  return { impl, calls };
}

/** Two accounts: each account's refresh_token becomes its bearer (`at-<refresh>`), so a Drive call is routed to its account. */
function drive(perAccount: Record<string, Paged>) {
  const calls: Call[] = [];
  const forced = new Map(Object.entries(perAccount).flatMap(([who, chunks]) => chunks.flatMap((c, i) => (c.nextPageToken ? [[`${who}:${i}`, c.nextPageToken] as [string, string]] : []))));
  const impl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") {
      const refresh = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
      return Response.json({ access_token: `at-${refresh}`, expires_in: 3600 });
    }
    if (url.pathname !== DRIVE) return new Response("not found", { status: 404 });
    calls.push({ url });
    const who = ((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer at-/, "");
    const chunks = perAccount[who] ?? [];
    const own = new Map([...forced].filter(([k]) => k.startsWith(`${who}:`)).map(([k, v]) => [k.slice(who.length + 1), v]));
    return Response.json(serve(chunks, url, own));
  }) as typeof fetch;
  return { impl, calls };
}

const creds = (accounts: Record<string, string>) => {
  const p = join(mkdtempSync(join(tmpdir(), "gw-")), "creds.json");
  writeFileSync(p, JSON.stringify({ client_id: "cid", primary: Object.keys(accounts)[0], accounts: Object.fromEntries(Object.entries(accounts).map(([email, token]) => [email, { refresh_token: token }])) }));
  return p;
};

describe("Drive paging", () => {
  it("listFiles sends pageToken and returns the next one; searchFiles walks both pages and every row comes back", async () => {
    const g = oneAccountDrive([
      { files: [file("a"), file("b")], nextPageToken: "page-1" },
      { files: [file("c")] },
    ]);
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");

    const one = await ws.listFiles("trashed = false", 50);
    expect(one.files.map((f) => f.id)).toEqual(["a", "b"]);
    expect(one.nextPageToken).toBe("page-1");
    expect(g.calls[0]!.url.searchParams.get("fields")).toContain("nextPageToken");

    g.calls.length = 0;
    const found = await ws.searchFiles("plan", 100);
    expect(found.files.map((f) => f.id)).toEqual(["a", "b", "c"]);
    expect(found.truncated).toBe(false);
    expect(found.nextPageToken).toBeUndefined();
    // Page two was fetched, and the second request carried the token page one handed out.
    expect(g.calls).toHaveLength(2);
    expect(g.calls[1]!.url.searchParams.get("pageToken")).toBe("page-1");
  });

  it("a raw q is used verbatim, and modified_after + parent_id reach the request unescaped while a plain query is still escaped", async () => {
    const g = oneAccountDrive([{ files: [] }]);
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");

    const raw = "mimeType = 'application/pdf' and modifiedTime > '2026-01-01T00:00:00Z'";
    await ws.searchFiles({ q: raw }, 10);
    expect(g.calls[0]!.url.searchParams.get("q")).toContain(raw);

    // A filter joined with `and` applies to the whole raw expression, so an `or` in it cannot swallow the filter.
    g.calls.length = 0;
    await ws.searchFiles({ q: "mimeType = 'application/pdf' or mimeType = 'image/png'", modifiedAfter: "2026-11-01T00:00:00Z" }, 10);
    const combined = g.calls[0]!.url.searchParams.get("q")!;
    expect(combined.startsWith("(mimeType = 'application/pdf' or mimeType = 'image/png')")).toBe(true);
    expect(combined).toContain("and modifiedTime > '2026-11-01T00:00:00.000Z'");

    g.calls.length = 0;
    await ws.searchFiles({ modifiedAfter: "2026-11-01T00:00:00Z", parentId: "folder-1" }, 10);
    const filtered = g.calls[0]!.url.searchParams.get("q")!;
    expect(filtered).toContain("modifiedTime > '2026-11-01T00:00:00.000Z'");
    expect(filtered).toContain("'folder-1' in parents");
    expect(filtered).not.toContain("\\'");

    g.calls.length = 0;
    await ws.searchFiles({ text: "Q3 plan's" }, 10);
    const textQ = g.calls[0]!.url.searchParams.get("q")!;
    expect(textQ).toContain("name contains 'Q3 plan\\'s'");
    expect(textQ).toContain("fullText contains 'Q3 plan\\'s'");

    expect(() => driveSearchQ({})).toThrow(/nothing to search/);
  });

  it("truncated is true only when the cap stopped a page that has a token, false when the token runs out", async () => {
    const g = oneAccountDrive([
      { files: [file("a"), file("b")], nextPageToken: "page-1" },
      { files: [file("c")] },
    ]);
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");

    const capped = await ws.searchFiles("x", 2);
    expect(capped.files.map((f) => f.id)).toEqual(["a", "b"]);
    expect(capped.truncated).toBe(true);
    expect(capped.nextPageToken).toBe("page-1");

    const ends = await ws.searchFiles("x", 100);
    expect(ends.files.map((f) => f.id)).toEqual(["a", "b", "c"]);
    expect(ends.truncated).toBe(false);
  });

  it("max_results above 25 is honoured, never treated as a ceiling, and stops only at the cap", async () => {
    const many = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => file(`f${from + i}`));
    const g = oneAccountDrive([{ files: many(0, 40), nextPageToken: "page-1" }, { files: many(40, 60) }]);
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");

    // Above the old hard-coded 25: every row of both pages, and no truncation because the token ran out.
    const wide = await ws.searchFiles("x", 60);
    expect(wide.files).toHaveLength(60);
    expect(wide.truncated).toBe(false);
    expect(wide.nextPageToken).toBeUndefined();

    // A cap in the middle of page two keeps the token for the rest and says it was truncated.
    g.calls.length = 0;
    const cut = await ws.searchFiles("x", 50);
    expect(cut.files).toHaveLength(50);
    expect(cut.truncated).toBe(true);
    expect(cut.nextPageToken).toBe("part-1-10");
    expect(g.calls.at(-1)!.url.searchParams.get("pageSize")).toBe("10");
  });

  it("recentFilesPaged walks past 100: page two is fetched with the token page one handed out", async () => {
    const many = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => file(`r${from + i}`));
    const g = oneAccountDrive([{ files: many(0, 100), nextPageToken: "page-1" }, { files: many(100, 150) }]);
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");

    const rows = await ws.recentFilesPaged("2026-11-01T00:00:00Z", 150);
    expect(rows.files).toHaveLength(150);
    expect(rows.files[100]!.id).toBe("r100");
    expect(rows.truncated).toBe(false);
    expect(g.calls).toHaveLength(2);
    expect(g.calls[0]!.url.searchParams.get("pageSize")).toBe("100");
    expect(g.calls[1]!.url.searchParams.get("pageToken")).toBe("page-1");
  });

  it("recentFiles still answers rows (checkGoogle's read) and carries its next page token as a property", async () => {
    const g = oneAccountDrive([{ files: [file("a")], nextPageToken: "page-1" }, { files: [file("b")] }]);
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");
    const rows = await ws.recentFiles("2026-11-01T00:00:00Z", 1);
    expect(rows.map((f) => f.id)).toEqual(["a"]);
    expect((rows as unknown as { nextPageToken?: string }).nextPageToken).toBe("page-1");

    // checkGoogle reads Calendar, Gmail and Drive on the same workspace: the Drive read (recentFiles, 1 row) still answers rows.
    const receiving = { listEvents: async () => [], gmailSearch: async () => [], recentFiles: (since: string, max: number) => ws.recentFiles(since, max) };
    expect(await checkGoogle(receiving)).toMatchObject({ ok: true });
  });
});

describe("Drive search across accounts", () => {
  it("sweeps every account with a token this tool accepts back, resuming at the right account past a cap", async () => {
    const g = drive({ "r1": [{ files: [file("a1"), file("a2")] }], "r2": [{ files: [file("b1")] }] });
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1", "me@side.io": "r2" }), "primary", g.impl);

    const first = await ws.searchFiles({ query: "plan", max_results: 2 });
    expect(first.files.map((f) => [f.id, f.account])).toEqual([["a1", "me@work.com"], ["a2", "me@work.com"]]);
    expect(first.truncated).toBe(true);
    expect(first.next_page_token).toBeString();

    const rest = await ws.searchFiles({ query: "plan", max_results: 10, page_token: first.next_page_token });
    expect(rest.files.map((f) => [f.id, f.account])).toEqual([["b1", "me@side.io"]]);
    expect(rest.truncated).toBe(false);
    expect(rest.next_page_token).toBeUndefined();
  });

  it("a reply cut by its size budget keeps a token that resumes mid-page with no row dropped or repeated", async () => {
    // Rows whose JSON is ~250 characters each, so 60 of them overrun the ~6.8k reply budget.
    const wide = (from: number) => file(`w${from}`, `Doc ${from} ${"x".repeat(200)}`);
    const g = oneAccountDrive([{ files: Array.from({ length: 60 }, (_, i) => wide(i)) }]);
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1" }), "primary", g.impl);

    const seen: string[] = [];
    let token: string | undefined, calls = 0;
    for (;;) {
      const page = await ws.searchFiles({ query: "plan", max_results: 1000, page_token: token });
      expect(JSON.stringify(page.files).length).toBeLessThanOrEqual(6800);
      seen.push(...page.files.map((f) => f.id));
      token = page.next_page_token;
      if (!token) break;
      expect(page.truncated).toBe(true);
      if (++calls > 10) throw new Error("the cursor never ran out");
    }
    expect(seen).toEqual(Array.from({ length: 60 }, (_, i) => `w${i}`));
    expect(calls).toBeGreaterThan(0);
  });

  it("a size cut on a capped page that also has a next token loses no buffered row", async () => {
    // Google answers 20 wide rows and a token for page two. max_results=20 makes collectFiles stop at its cap with that
    // token (truncated), while the reply's ~6.8k budget cuts inside the same 20 rows: the continuation must resume this
    // page past the rows already sent, not jump to page two (which would drop the rows after the cut).
    const wide = (id: string) => file(id, `Doc ${id} ${"z".repeat(300)}`);
    let asked: (string | null)[] = [];
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      const token = url.searchParams.get("pageToken");
      asked.push(token);
      return Response.json(token ? { files: [wide("p2-0")] } : { files: Array.from({ length: 20 }, (_, i) => wide(`p1-${i}`)), nextPageToken: "page-1" });
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1" }), "primary", impl);

    const seen: string[] = [];
    let token: string | undefined;
    for (let n = 0; ; n++) {
      if (n > 10) throw new Error("the cursor never ran out");
      const page = await ws.searchFiles({ query: "plan", max_results: 20, page_token: token });
      seen.push(...page.files.map((f) => f.id));
      token = page.next_page_token;
      if (!token) break;
    }
    // Every row of page one, once, then page two: nothing dropped by the size cut and nothing repeated.
    expect(seen).toEqual([...Array.from({ length: 20 }, (_, i) => `p1-${i}`), "p2-0"]);
    expect(asked.filter((t) => t === "page-1")).toHaveLength(1);
  });

  it("an all-drives search Google reports as incomplete is truncated, not a complete list", async () => {
    const impl = (async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "at", expires_in: 3600 });
      return Response.json({ files: [file("a")], incompleteSearch: true });
    }) as typeof fetch;
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1" }), "primary", impl);

    const page = await ws.searchFiles({ query: "plan", max_results: 100 });
    expect(page.files.map((f) => f.id)).toEqual(["a"]);
    // No page to resume, but the caller must not be told this is the whole list.
    expect(page.next_page_token).toBeUndefined();
    expect(page.truncated).toBe(true);
    expect(page.incomplete_search).toBe(true);

    // A complete search that simply ran out of rows is still not truncated.
    const g = oneAccountDrive([{ files: [file("a")] }]);
    const complete = await new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary").searchFiles("plan", 100);
    expect(complete.truncated).toBe(false);
    expect(complete.incompleteSearch).toBeUndefined();
  });

  it("a reply cut just before an account's first row resumes at that account, not past it", async () => {
    const huge = { ...file("b1"), name: "B " + "y".repeat(9000) };
    const g = drive({ "r1": [{ files: [file("a1")] }], "r2": [{ files: [huge] }] });
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1", "me@side.io": "r2" }), "primary", g.impl);

    const first = await ws.searchFiles({ query: "plan", max_results: 1000 });
    // The first account's row fits; the second account's row is too big to join it, so the reply stops at the boundary.
    expect(first.files.map((f) => [f.id, f.account])).toEqual([["a1", "me@work.com"]]);
    expect(first.truncated).toBe(true);

    const second = await ws.searchFiles({ query: "plan", max_results: 1000, page_token: first.next_page_token });
    expect(second.files.map((f) => [f.id, f.account])).toEqual([["b1", "me@side.io"]]);
    expect(second.truncated).toBe(false);
    expect(second.next_page_token).toBeUndefined();
  });

  it("the reply's budget accounts for the pretty-printed JSON the MCP handler actually sends", async () => {
    // Ordinary short rows, the case where indent-only padding inflates the reply most (a row gains ~50 characters at
    // two spaces a line): budgeting them as compact JSON fits far more than the pretty reply can carry.
    const ordinary = (from: number) => file(`p${from}`);
    const g = oneAccountDrive([{ files: Array.from({ length: 120 }, (_, i) => ordinary(i)) }]);
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1" }), "primary", g.impl);

    const seen: string[] = [];
    let token: string | undefined;
    for (let n = 0; ; n++) {
      if (n > 20) throw new Error("the cursor never ran out");
      const page = await ws.searchFiles({ query: "plan", max_results: 1000, page_token: token });
      // main.ts serializes with JSON.stringify(result, null, 2): that is the string the 8,000-character guidance bounds.
      expect(JSON.stringify(page, null, 2).length).toBeLessThanOrEqual(8000);
      seen.push(...page.files.map((f) => f.id));
      token = page.next_page_token;
      if (!token) break;
    }
    expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => `p${i}`));
  });

  it("a continuation past a size cut returns its full max_results of new rows, not fewer", async () => {
    const wide = (from: number) => file(`w${from}`, `Doc ${from} ${"x".repeat(200)}`);
    const g = oneAccountDrive([{ files: Array.from({ length: 60 }, (_, i) => wide(i)) }]);
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1" }), "primary", g.impl);

    const first = await ws.searchFiles({ query: "plan", max_results: 1000 });
    expect(first.truncated).toBe(true);
    const firstCount = first.files.length;
    expect(firstCount).toBeGreaterThan(0);

    // The cap applies to the rows the caller gets, on top of the rows the cursor already sent.
    const next = await ws.searchFiles({ query: "plan", max_results: 5, page_token: first.next_page_token });
    expect(next.files.map((f) => f.id)).toEqual(["w" + firstCount, "w" + (firstCount + 1), "w" + (firstCount + 2), "w" + (firstCount + 3), "w" + (firstCount + 4)]);
  });

  it("a token from inside one account's pages goes back to that same account's next page", async () => {
    const g = drive({ "r1": [{ files: [file("a1")], nextPageToken: "page-1" }, { files: [file("a2")] }], "r2": [{ files: [file("b1")] }] });
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1", "me@side.io": "r2" }), "primary", g.impl);

    const first = await ws.searchFiles({ query: "plan", max_results: 1 });
    expect(first.files.map((f) => f.id)).toEqual(["a1"]);
    const second = await ws.searchFiles({ query: "plan", max_results: 10, page_token: first.next_page_token });
    expect(second.files.map((f) => [f.id, f.account])).toEqual([["a2", "me@work.com"], ["b1", "me@side.io"]]);
  });
});

// The tools as an agent's MCP client calls them: the schema passes max_results above 25, page_token and the filters through.
describe("the Drive read tools over MCP", () => {
  it("drive_search_files takes max_results above 25, resumes on page_token, and refuses a call with nothing to search", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { registerDriveReads } = await import("../src/drive-tools.js");
    const { z } = await import("zod");

    const many = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => file(`m${from + i}`));
    const g = oneAccountDrive([{ files: many(0, 40), nextPageToken: "page-1" }, { files: many(40, 90) }]);
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1" }), "primary", g.impl);
    const server = new McpServer({ name: "t", version: "0" });
    const run = <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await fn(ws, a)) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text" as const, text: `Refused: ${(err as Error).message}.` }] };
      }
    };
    registerDriveReads(server, run, z.string().max(320).optional());
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      const text = r.content[0]!.text;
      return { isError: r.isError, text, body: text.startsWith("{") ? JSON.parse(text) : undefined };
    };

    // 90 rows over two Google pages, well above the old hard-coded 25: the cursor walks all of them once.
    const seen: string[] = [];
    let token: string | undefined;
    for (;;) {
      const page = await call("drive_search_files", { query: "plan", max_results: 1000, ...(token ? { page_token: token } : {}) });
      expect(page.isError).toBeFalsy();
      seen.push(...page.body.files.map((f: { id: string }) => f.id));
      token = page.body.next_page_token;
      if (!token) {
        expect(page.body.truncated).toBe(false);
        break;
      }
      expect(page.body.truncated).toBe(true);
    }
    expect(seen).toEqual(many(0, 90).map((f) => f.id));

    const filtered = await call("drive_search_files", { modified_after: "2026-11-01T00:00:00Z", parent_id: "folder-1", max_results: 5 });
    expect(filtered.isError).toBeFalsy();
    expect(g.calls.at(-1)!.url.searchParams.get("q")).toContain("'folder-1' in parents");
    expect(g.calls.at(-1)!.url.searchParams.get("q")).toContain("modifiedTime > '2026-11-01T00:00:00.000Z'");

    const refused = await call("drive_search_files", {});
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("give a text query, a raw q, or a filter");
  });

  it("drive_list_recent_files takes a page_token and returns the next one, walking past 100", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { registerDriveReads } = await import("../src/drive-tools.js");
    const { z } = await import("zod");

    // 250 rows of three pages: the reply budget cuts each page, and the cursor still walks every row exactly once.
    const many = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => file(`r${from + i}`));
    const g = oneAccountDrive([{ files: many(0, 100) }, { files: many(100, 200) }, { files: many(200, 250) }]);
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1" }), "primary", g.impl);
    const server = new McpServer({ name: "t", version: "0" });
    const run = <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => ({ content: [{ type: "text" as const, text: JSON.stringify(await fn(ws, a)) }] });
    registerDriveReads(server, run, z.string().max(320).optional());
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);
    const call = async (args: Record<string, unknown>) => JSON.parse((((await client.callTool({ name: "drive_list_recent_files", arguments: args })).content as { text: string }[])[0]!).text);

    const seen: string[] = [];
    let token: string | undefined, calls = 0, sawMoreThanOnePage = false;
    for (;;) {
      const page = await call({ since: "2026-11-01T00:00:00Z", max_results: 1000, ...(token ? { page_token: token } : {}) });
      // The reply itself, as the engine sees it, stays under the tool's own size budget.
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(7000);
      seen.push(...page.files.map((f: { id: string }) => f.id));
      token = page.next_page_token;
      if (!token) break;
      expect(page.truncated).toBe(true);
      if (++calls > 10) throw new Error("the cursor never ran out");
    }
    expect(seen).toEqual(Array.from({ length: 250 }, (_, i) => `r${i}`));
    // Google was asked for a second page of its own, not just the reply split.
    expect(g.calls.some((c) => c.url.searchParams.get("pageToken") === "page-1")).toBe(true);
    sawMoreThanOnePage = calls > 0;
    expect(sawMoreThanOnePage).toBe(true);
  });
});

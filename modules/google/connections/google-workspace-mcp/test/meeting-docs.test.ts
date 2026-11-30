import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { MultiWorkspace } from "../src/accounts.js";
import { GoogleClient } from "../src/google.js";
import { Workspace } from "../src/workspace.js";

const DRIVE = "/drive/v3/files";

const doc = (id: string, name = `Notes by Gemini ${id}`, time = "2026-11-20T10:00:00.000Z") => ({
  id,
  name,
  mimeType: "application/vnd.google-apps.document",
  modifiedTime: time,
});

/**
 * A Drive list served a page at a time: a page is a chunk of `files`, and `nextPageToken` on a chunk pins the literal token
 * the next request must carry, so a test can say exactly which page a request landed on. Any other token continues the chunk
 * at the offset it names (a page size cut).
 */
function serve(chunks: { files: ReturnType<typeof doc>[]; nextPageToken?: string }[], url: URL) {
  const token = url.searchParams.get("pageToken");
  let chunk = 0, offset = 0;
  if (token?.startsWith("part-")) [chunk, offset] = token.slice(5).split("-").map(Number) as [number, number];
  else if (token?.startsWith("page-")) chunk = Number(token.slice(5));
  const rows = chunks[chunk]?.files ?? [];
  const rest = rows.slice(offset);
  const take = rest.slice(0, Math.max(1, Number(url.searchParams.get("pageSize") ?? 100)));
  const pinned = offset === 0 ? chunks[chunk]?.nextPageToken : undefined;
  const next = rest.length > take.length ? `part-${chunk}-${offset + take.length}` : pinned ?? (chunks[chunk + 1] ? `page-${chunk + 1}` : undefined);
  return { files: take, ...(next ? { nextPageToken: next } : {}) };
}

/** One account. `who` (the refresh_token) becomes the bearer, so a multi-account test can route by it. */
function drive(perAccount: Record<string, { files: ReturnType<typeof doc>[]; nextPageToken?: string }[]>) {
  const calls: { url: URL }[] = [];
  const impl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") {
      const refresh = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
      return Response.json({ access_token: `at-${refresh}`, expires_in: 3600 });
    }
    if (url.pathname !== DRIVE) return new Response("not found", { status: 404 });
    calls.push({ url });
    const who = ((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer at-/, "");
    return Response.json(serve(perAccount[who] ?? [], url));
  }) as typeof fetch;
  return { impl, calls };
}

const creds = (accounts: Record<string, string>) => {
  const p = join(mkdtempSync(join(tmpdir(), "gw-")), "creds.json");
  writeFileSync(p, JSON.stringify({ client_id: "cid", primary: Object.keys(accounts)[0], accounts: Object.fromEntries(Object.entries(accounts).map(([email, token]) => [email, { refresh_token: token }])) }));
  return p;
};

const HINTS = ["Transcript", "Notes by Gemini"];

describe("meetingDocuments paging", () => {
  it("walks to page two: a meeting document behind a full first page of other changes is still returned", async () => {
    // Page one is a handful of other documents with more behind it; the meeting document sits on page two. A single-page
    // read would drop it — the defect #2255 reports — because the first answer is short but still has a token.
    const other = Array.from({ length: 5 }, (_, i) => doc(`other-${i}`, `Q3 plan ${i}`));
    const g = drive({ r1: [{ files: other, nextPageToken: "page-1" }, { files: [doc("meeting-1", "Notes by Gemini 2026-11-27")] }] });
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");

    const found = await ws.meetingDocuments("2026-11-27T18:00:00Z", HINTS, 100);
    expect(found.files.map((f) => f.id)).toContain("meeting-1");
    expect(found.truncated).toBe(false);
    expect(found.nextPageToken).toBeUndefined();
    // The second request carried the token page one handed out.
    expect(g.calls).toHaveLength(2);
    expect(g.calls[1]!.url.searchParams.get("pageToken")).toBe("page-1");
  });

  it("a full first page at the cap is truncated with a token, never returned as a complete list (`max_results: 100`)", async () => {
    // The issue's exact shape: page one is a full 100 rows and the meeting document is on page two. At max 100 the answer
    // is 100 rows and must say it is truncated with a token the caller can pass back — a single-page read would silently
    // drop the token and the document.
    const other = Array.from({ length: 100 }, (_, i) => doc(`other-${i}`, `Q3 plan ${i}`));
    const g = drive({ r1: [{ files: other, nextPageToken: "page-1" }, { files: [doc("meeting-1", "Notes by Gemini 2026-11-27")] }] });
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");

    const first = await ws.meetingDocuments("2026-11-27T18:00:00Z", HINTS, 100);
    expect(first.files).toHaveLength(100);
    expect(first.truncated).toBe(true);
    expect(first.nextPageToken).toBe("page-1");

    const rest = await ws.meetingDocuments("2026-11-27T18:00:00Z", HINTS, 100, first.nextPageToken);
    expect(rest.files.map((f) => f.id)).toEqual(["meeting-1"]);
    expect(rest.truncated).toBe(false);
  });

  it("truncated is true when the cap stops a page that still has a token, false when the token runs out", async () => {
    const g = drive({ r1: [{ files: [doc("a"), doc("b")], nextPageToken: "page-1" }, { files: [doc("c")] }] });
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");

    const capped = await ws.meetingDocuments("2026-11-01T00:00:00Z", HINTS, 2);
    expect(capped.files.map((f) => f.id)).toEqual(["a", "b"]);
    expect(capped.truncated).toBe(true);
    expect(capped.nextPageToken).toBe("page-1");

    const ends = await ws.meetingDocuments("2026-11-01T00:00:00Z", HINTS, 100);
    expect(ends.files.map((f) => f.id)).toEqual(["a", "b", "c"]);
    expect(ends.truncated).toBe(false);
    expect(ends.nextPageToken).toBeUndefined();
  });

  it("a continuation token resumes after the capped page, so no document is lost by the cap either", async () => {
    const g = drive({ r1: [{ files: [doc("a"), doc("b")], nextPageToken: "page-1" }, { files: [doc("c")] }] });
    const ws = new Workspace(new GoogleClient({ client_id: "cid", refresh_token: "r1" }, g.impl), "primary");

    const first = await ws.meetingDocuments("2026-11-01T00:00:00Z", HINTS, 2);
    const rest = await ws.meetingDocuments("2026-11-01T00:00:00Z", HINTS, 100, first.nextPageToken);
    expect(rest.files.map((f) => f.id)).toEqual(["c"]);
    expect(rest.truncated).toBe(false);
  });
});

describe("drive_list_meeting_documents across accounts", () => {
  it("sweeps every account and resumes at the right account past a cap", async () => {
    const g = drive({ r1: [{ files: [doc("a1"), doc("a2")] }], r2: [{ files: [doc("b1")] }] });
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1", "me@side.io": "r2" }), "primary", g.impl);

    const first = await ws.meetingDocuments("2026-11-01T00:00:00Z", HINTS, 2);
    expect(first.files.map((f) => [f.id, f.account])).toEqual([["a1", "me@work.com"], ["a2", "me@work.com"]]);
    expect(first.truncated).toBe(true);
    expect(first.next_page_token).toBeString();

    const rest = await ws.meetingDocuments("2026-11-01T00:00:00Z", HINTS, 10, first.next_page_token);
    expect(rest.files.map((f) => [f.id, f.account])).toEqual([["b1", "me@side.io"]]);
    expect(rest.truncated).toBe(false);
    expect(rest.next_page_token).toBeUndefined();
  });

  it("a page-two document in the second account's own Drive is reached by walking pages", async () => {
    const g = drive({
      r1: [{ files: [doc("a1")] }],
      r2: [{ files: [doc("b1")], nextPageToken: "page-1" }, { files: [doc("meeting-2", "Notes by Gemini 2026-11-27")] }],
    });
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1", "me@side.io": "r2" }), "primary", g.impl);

    const first = await ws.meetingDocuments("2026-11-01T00:00:00Z", HINTS, 1);
    expect(first.files.map((f) => [f.id, f.account])).toEqual([["a1", "me@work.com"]]);
    const second = await ws.meetingDocuments("2026-11-01T00:00:00Z", HINTS, 10, first.next_page_token);
    expect(second.files.map((f) => [f.id, f.account])).toEqual([["b1", "me@side.io"], ["meeting-2", "me@side.io"]]);
    expect(second.truncated).toBe(false);
  });
});

describe("a failing account in a sweep", () => {
  /** One account answers, the other's Drive read fails with a transient 500 (the shape a Drive outage takes). */
  function halfBroken() {
    return (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com") {
        const refresh = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
        return Response.json({ access_token: `at-${refresh}`, expires_in: 3600 });
      }
      const who = ((init?.headers as Record<string, string> | undefined)?.authorization ?? "").replace(/^Bearer at-/, "");
      if (who === "r2") return new Response("backend error", { status: 500 });
      return Response.json({ files: [doc("a1")] });
    }) as typeof fetch;
  }

  it("never reports a sweep complete while an account's read errored", async () => {
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1", "me@side.io": "r2" }), "primary", halfBroken());
    const first = await ws.meetingDocuments("2026-11-01T00:00:00Z", HINTS, 100);
    // The answered account's row goes out, the failed one is named, and the list is truncated with a token to ask again:
    // a scan that treated this as complete would advance its cursor past documents the failed account never returned.
    expect(first.files.filter((f) => (f as { error?: string }).error === undefined).map((f) => [f.id, f.account])).toEqual([["a1", "me@work.com"]]);
    expect(first.files).toContainEqual(expect.objectContaining({ account: "me@side.io", error: expect.stringContaining("500") }));
    // `truncated: true` marks the list as not the whole one. There is no page to ask for (the failure is not a page), so no
    // token is issued: the walk ends, and the skill reports it rather than advancing the cursor on it.
    expect(first.truncated).toBe(true);
    expect(first.next_page_token).toBeUndefined();
  });
});

// The tool as an agent's MCP client calls it: the schema takes and passes page_token, and every row across pages comes back.
describe("drive_list_meeting_documents over MCP", () => {
  it("accepts page_token, walks every page, and returns each row with its account", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { registerDriveReads } = await import("../src/drive-tools.js");
    const { z } = await import("zod");

    const g = drive({ r1: [{ files: [doc("m0"), doc("m1")], nextPageToken: "page-1" }, { files: [doc("meeting-mcp", "Notes by Gemini 2026-11-27")] }] });
    const ws = new MultiWorkspace(creds({ "me@work.com": "r1" }), "primary", g.impl);
    const server = new McpServer({ name: "t", version: "0" });
    const run = <A,>(_name: string, fn: (w: MultiWorkspace, a: A) => Promise<unknown>) => async (a: A) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await fn(ws, a)) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text" as const, text: `Refused: ${(err as Error).message}.` }] };
      }
    };
    registerDriveReads(server, run, z.string().max(320).optional(), HINTS);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent", version: "0" });
    await client.connect(ct);
    const call = async (args: Record<string, unknown>) => {
      const r = (await client.callTool({ name: "drive_list_meeting_documents", arguments: args })) as { isError?: boolean; content: { text: string }[] };
      return { isError: r.isError, body: JSON.parse(r.content[0]!.text) };
    };

    const seen: string[] = [];
    let token: string | undefined;
    for (let n = 0; ; n++) {
      if (n > 10) throw new Error("the cursor never ran out");
      const page = await call({ since: "2026-11-01T00:00:00Z", max_results: 100, ...(token ? { page_token: token } : {}) });
      expect(page.isError).toBeFalsy();
      seen.push(...page.body.files.map((f: { id: string }) => f.id));
      token = page.body.next_page_token;
      if (!token) break;
      expect(page.body.truncated).toBe(true);
    }
    expect(seen).toEqual(["m0", "m1", "meeting-mcp"]);
    // Page two was a real Drive page, fetched with the token page one handed out.
    expect(g.calls.some((c) => c.url.searchParams.get("pageToken") === "page-1")).toBe(true);
  });
});

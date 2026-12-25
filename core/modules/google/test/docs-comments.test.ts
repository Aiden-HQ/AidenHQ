import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, writeDigest, type HostApi } from "@aidenhq/core-sdk";
import { checkPlan, createExecutor, resolveConnections } from "../../../src/modhost/index.ts";
import { GOOGLE, type Google } from "../src/client.ts";
import { docsReads } from "../src/docs.ts";
import { google } from "../src/module.ts";

describe("docs_comments", () => {
  // docs_comments walks Drive's comment pages and keeps every reply: a long thread continues at its next reply.

  type GoogleReply = Record<string, unknown>;
  type CommentPage = { comments: Record<string, unknown>[]; nextPageToken?: string };

  const author = (name: string, email: string, me = false) => ({ displayName: name, emailAddress: email, me });
  const replyOf = (id: string, content: string, at: string, extra: Record<string, unknown> = {}) => ({ id, author: author("Dana", "dana@example.com"), content, createdTime: at, modifiedTime: at, ...extra });

  function setup(o: { pages?: Record<string, CommentPage>; replies?: Record<string, GoogleReply[][]> } = {}) {
    const asked: Record<string, unknown>[] = [];
    const g: Google = {
      api: { ...GOOGLE },
      get: async (schema, url, params) => {
        const u = String(url);
        const repliesFor = /\/comments\/([^/?]+)\/replies/.exec(u)?.[1];
        if (repliesFor) {
          const embedded = Object.values(o.pages ?? {}).flatMap((page) => page.comments).find((c) => c["id"] === repliesFor)?.["replies"];
          const pages = o.replies?.[repliesFor] ?? [(embedded as GoogleReply[] | undefined) ?? []];
          const at = Number(params?.pageToken ?? 0);
          return schema.parse({ replies: pages[at] ?? [], ...(at + 1 < pages.length ? { nextPageToken: String(at + 1) } : {}) });
        }
        if (!u.endsWith("/comments")) throw new Error(`unexpected GET ${u}`);
        asked.push({ ...params });
        const page = o.pages?.[String(params?.pageToken ?? "start")] ?? { comments: [] };
        return schema.parse(page);
      },
      getText: async () => ({ text: "", truncated: false }),
      readPost: async () => ({}) as never,
    };
    const at = (account: string) => ({ g, ctx: { call: { bound: { account } } } as unknown as HostApi, zone: async () => "UTC", owner: async () => `${account}@corp.com` });
    const read = (args: Record<string, unknown>, account = "work") =>
      docsReads.docs_comments!.run({ document: "https://docs.google.com/document/d/doc1/edit", ...args }, at(account)) as Promise<{ threads: Thread[]; next_page_token?: string; truncated: boolean }>;
    return { asked, read };
  }

  type Author = { display_name?: string; email?: string; me?: boolean };
  type Reply = { id: string; author?: Author; content: string; action?: string; created_time?: string; modified_time?: string };
  type Thread = { id: string; author?: Author; content: string; quoted_content?: { mime_type?: string; value: string }; anchor?: string; resolved: boolean; created_time?: string; modified_time?: string; replies: Reply[] };

  test("comment pages are walked, each thread keeps its anchor, resolved state and replies in order", async () => {
    const { asked, read } = setup({
      pages: {
        start: {
          comments: [
            {
              id: "c1",
              author: author("Mudit", "mudit@example.com", true),
              content: "Please reword this",
              quotedFileContent: { mimeType: "text/plain", value: "Original sentence" },
              anchor: '{"r":1}',
              resolved: false,
              createdTime: "2026-12-09T10:00:00Z",
              modifiedTime: "2026-12-09T10:05:00Z",
              replies: [replyOf("r1", "First reply", "2026-12-09T10:01:00Z"), replyOf("r2", "Resolving this", "2026-12-09T10:05:00Z", { action: "resolve" })],
            },
            { id: "c2", content: "A second thread", createdTime: "2026-12-09T11:00:00Z", modifiedTime: "2026-12-09T11:00:00Z", replies: [] },
          ],
          nextPageToken: "p2",
        },
        p2: { comments: [{ id: "c3", content: "On the next page", createdTime: "2026-12-09T12:00:00Z", modifiedTime: "2026-12-09T12:00:00Z", replies: [] }] },
      },
    });
    const first = await read({ page_size: 2 });
    expect(first.threads.map((t) => t.id)).toEqual(["c1", "c2"]);
    expect(first.threads[0]).toMatchObject({ resolved: false, quoted_content: { mime_type: "text/plain", value: "Original sentence" }, anchor: '{"r":1}', author: { display_name: "Mudit", email: "mudit@example.com", me: true } });
    expect(first.threads[0]?.replies.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(first.next_page_token).toContain("p2");
    expect(first.truncated).toBe(true);
    const second = await read({ page_token: first.next_page_token, page_size: 5 });
    expect(second.threads.map((t) => t.id)).toEqual(["c3"]);
    expect(second.next_page_token).toBeUndefined();
    expect(second.truncated).toBe(false);
    expect(asked[0]?.pageSize).toBe(2);
    expect(asked[1]?.pageSize).toBe(2);
    expect(String(asked[0]?.fields)).toContain("replies(");
  });

  test("a page token continues only its own account's comments", async () => {
    const { read } = setup({
      pages: {
        start: { comments: [{ id: "c1", content: "One", createdTime: "2026-12-09T10:00:00Z", modifiedTime: "2026-12-09T10:00:00Z", replies: [] }], nextPageToken: "p2" },
        p2: { comments: [{ id: "c2", content: "Two", createdTime: "2026-12-09T10:00:00Z", modifiedTime: "2026-12-09T10:00:00Z", replies: [] }] },
      },
    });
    const first = await read({});
    await expect(read({ page_token: first.next_page_token }, "personal")).rejects.toThrow('pass account "work"');
  });

  test("a thread whose embedded replies stop short is listed in full, in API order, without deleted replies", async () => {
    const { read } = setup({
      pages: {
        start: {
          comments: [{ id: "c1", content: "A thread", createdTime: "2026-12-09T10:00:00Z", modifiedTime: "2026-12-09T10:10:00Z", replies: [replyOf("r1", "one", "2026-12-09T10:01:00Z")] }],
        },
      },
      replies: { c1: [[replyOf("r1", "one", "2026-12-09T10:01:00Z"), replyOf("gone", "deleted", "2026-12-09T10:02:00Z", { deleted: true })], [replyOf("r3", "three", "2026-12-09T10:10:00Z")]] },
    });
    const r = await read({});
    expect(r.threads[0]?.replies.map((x) => x.id)).toEqual(["r1", "r3"]);
  });

  test("a long thread is cut with a continuation, and every reply appears once in order", async () => {
    const replies = Array.from({ length: 30 }, (_, i) => replyOf(`r${String(i).padStart(2, "0")}`, "Reply text ".repeat(60), new Date(Date.UTC(2026, 11, 9, 10, 0, i)).toISOString()));
    const { read } = setup({
      pages: { start: { comments: [{ id: "c1", content: "A long discussion", createdTime: "2026-12-09T09:00:00Z", modifiedTime: replies.at(-1)?.["modifiedTime"] as string, replies }] } },
    });
    const seen: string[] = [];
    let token: string | undefined;
    for (let n = 0; n < 20; n++) {
      const page = await read({ ...(token ? { page_token: token } : {}) });
      expect(page.threads.map((t) => t.id)).toEqual(["c1"]);
      const ids = page.threads[0]?.replies.map((r) => r.id) ?? [];
      expect(new Set(ids).size).toBe(ids.length);
      seen.push(...ids);
      token = page.next_page_token;
      if (!token) break;
    }
    expect(seen).toEqual(replies.map((r) => r["id"] as string));
  });

  test("a continuation whose next reply was deleted is refused, never resumed onto a shifted reply", async () => {
    const replies = Array.from({ length: 20 }, (_, i) => replyOf(`r${String(i).padStart(2, "0")}`, "Reply text ".repeat(60), new Date(Date.UTC(2026, 11, 9, 10, 0, i)).toISOString()));
    const { read } = setup({
      pages: { start: { comments: [{ id: "c1", content: "A long discussion", createdTime: "2026-12-09T09:00:00Z", modifiedTime: replies.at(-1)?.["modifiedTime"] as string, replies }] } },
    });
    const first = await read({});
    const token = first.next_page_token ?? "";
    const anchor = token.slice(token.indexOf("|") + 1).split(":")[3] ?? "";
    const at = replies.findIndex((r) => r["id"] === anchor);
    expect(at).toBeGreaterThanOrEqual(0);
    replies.splice(at, 1);
    await expect(read({ page_token: token })).rejects.toThrow("the replies changed");
  });

  /** Follow every page to its end; `read` is the test's call into docs_comments. */
  async function walk(read: (args: Record<string, unknown>) => Promise<{ threads: Thread[]; next_page_token?: string; truncated: boolean }>, args: Record<string, unknown> = {}) {
    const pages: { threads: Thread[]; next_page_token?: string; truncated: boolean }[] = [];
    let token: string | undefined;
    for (let n = 0; n < 50; n++) {
      const page = await read({ ...args, ...(token ? { page_token: token } : {}) });
      pages.push(page);
      token = page.next_page_token;
      if (!token) return pages;
    }
    throw new Error("docs_comments did not finish paging");
  }

  test("a comment and a reply that do not fit together page on, so neither is dropped", async () => {
    const content = "Comment text. ".repeat(420).trim();
    const replyText = "A reply beside it. ".repeat(110).trim();
    const { read } = setup({
      pages: { start: { comments: [{ id: "c1", content, createdTime: "2026-12-09T09:00:00Z", modifiedTime: "2026-12-09T10:00:00Z", replies: [replyOf("r1", replyText, "2026-12-09T10:00:00Z")] }] } },
    });
    const pages = await walk(read);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.slice(0, -1).every((p) => p.truncated && p.next_page_token)).toBe(true);
    expect(pages.at(-1)?.truncated).toBe(false);
    expect(pages.map((p) => p.threads[0]?.content ?? "").join("")).toBe(content);
    expect(pages.flatMap((p) => p.threads[0]?.replies ?? []).filter((r) => r.id === "r1").map((r) => r.content).join("")).toBe(replyText);
  });

  test("comment text, quoted text and anchor larger than a page each page to their end", async () => {
    const content = "c".repeat(12_000);
    const quoted = "q".repeat(9_000);
    const anchor = "a".repeat(8_000);
    const { read } = setup({
      pages: { start: { comments: [{ id: "c1", content, quotedFileContent: { mimeType: "text/plain", value: quoted }, anchor, createdTime: "2026-12-09T09:00:00Z", modifiedTime: "2026-12-09T10:00:00Z", replies: [] }] } },
    });
    const pages = await walk(read);
    expect(pages.at(-1)?.truncated).toBe(false);
    expect(pages.map((p) => p.threads[0]?.content ?? "").join("")).toBe(content);
    expect(pages.map((p) => p.threads[0]?.quoted_content?.value ?? "").join("")).toBe(quoted);
    expect(pages.map((p) => p.threads[0]?.anchor ?? "").join("")).toBe(anchor);
  });

  test("a single reply larger than a page is paged by its own id", async () => {
    const replyText = "r".repeat(20_000);
    const { read } = setup({
      pages: { start: { comments: [{ id: "c1", content: "Short", createdTime: "2026-12-09T09:00:00Z", modifiedTime: "2026-12-09T10:00:00Z", replies: [replyOf("r1", replyText, "2026-12-09T10:00:00Z")] }] } },
    });
    const pages = await walk(read);
    expect(pages.at(-1)?.truncated).toBe(false);
    const pieces = pages.flatMap((p) => p.threads[0]?.replies ?? []).filter((r) => r.id === "r1");
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.map((r) => r.content).join("")).toBe(replyText);
  });

  // docs_read names a tab as docs_write does: by id or title, and a title two tabs share is refused.
  test("docs_read refuses an ambiguous tab title and a missing tab, and reads a unique title or an id", async () => {
    const tab = (tabId: string, title: string, text: string) => ({ tabProperties: { tabId, title }, documentTab: { body: { content: [{ paragraph: { elements: [{ textRun: { content: `${text}\n` } }] } }] } } });
    const doc = { documentId: "doc1", title: "Plan", tabs: [tab("t1", "Notes", "first"), tab("t2", "Notes", "second"), tab("t3", "Budget", "third")] };
    const g = { api: { ...GOOGLE }, get: async (schema: { parse: (v: unknown) => unknown }) => schema.parse(doc) } as unknown as Google;
    const read = (args: Record<string, unknown>) =>
      docsReads.docs_read!.run({ document: "https://docs.google.com/document/d/doc1/edit", ...args }, { g, ctx: { call: { bound: { account: "work" } } } as unknown as HostApi, zone: async () => "UTC", owner: async () => "me@corp.com" }) as Promise<{ tab: { id: string; content: string } }>;
    await expect(read({ tab_id: "notes" })).rejects.toThrow(/several tabs are titled "notes"/);
    await expect(read({ tab_id: "gone" })).rejects.toThrow(/no tab "gone"/);
    expect((await read({ tab_id: "budget" })).tab.id).toBe("t3");
    expect((await read({ tab_id: "t2" })).tab.content).toContain("second");
  });
});

describe("docs comment writes", () => {
  // docs_reply and docs_comment_create render one Drive comments POST, and the manifest's verify binds each to its own route and text.

  const plans = google(GOOGLE).plans!.google_workspace!;
  const ctx = {} as never;
  const doc = "https://docs.google.com/document/d/doc1/edit";
  const sent = (plan: unknown) => (plan as { requests: unknown[] }).requests;
  const CONNECTION = "google_workspace";
  const BOARD = "https://board.example";
  const DRIVE = "https://www.googleapis.com/auth/drive";
  const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";

  /** The real manifest, parsed once: what the executor reads for the connection's optional scopes. */
  function manifest() {
    const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    return parsed.manifest;
  }

  /** A write through the real executor with a fake store, net and grant: the module's own plan renders the request. */
  async function execute(tool: "docs_reply" | "docs_comment_create", scopes: string[] | undefined) {
    const m = manifest();
    const args = tool === "docs_reply" ? { document: doc, comment_id: "c1", content: "Thanks, done." } : { document: doc, content: "Please check this." };
    const rendered = await plans[tool]!(args, ctx);
    const row = {
      id: "w1", task_id: null, origin: { kind: "owner" }, state: "intent", outcome: null, claimant: null, connection: CONNECTION, tool, account: null,
      args, rendered, digest: "", effect_key: "e1", authority: "owner", signed: null, offered: true, drift: null, signs: "content",
    };
    row.digest = writeDigest(row);
    const store = { pool: { query: async (sql: string) => (sql.includes("from core.writes") ? { rows: [row] } : { rows: [{}] }) } };
    const requests: string[] = [];
    const executor = createExecutor({
      store: store as never,
      ws: "00000000-0000-4000-8000-000000000000" as never,
      registry: { connection: (n: string) => resolveConnections([{ name: "google", tier: "official", manifest: m } as never], () => undefined).get(n) } as never,
      workers: {} as never,
      mcp: {} as never,
      net: {
        allowHttp: true,
        request: async (url: URL) => {
          requests.push(url.toString());
          return { status: 200, headers: {}, body: Buffer.from('{"id":"c1"}') };
        },
      } as never,
      credentials: { headers: async () => ({ authorization: "Bearer token-work" }) } as never,
      creds: { accounts: async () => [{ account: "work", isDefault: true }], grantedScopes: async () => scopes } as never,
      vault: {} as never,
      board: BOARD,
    });
    const out = await executor.execute({ ws: "00000000-0000-4000-8000-000000000000" as never, writeId: "w1" as never, connection: CONNECTION, tool, args, rendered, effectKey: "e1" });
    return { out, requests };
  }

  test("docs_reply posts a reply in the thread its comment_id names", async () => {
    expect(sent(await plans.docs_reply!({ document: doc, comment_id: "c1", content: "Thanks, done." }, ctx))).toEqual([
      { method: "POST", path: `${GOOGLE.www}/drive/v3/files/doc1/comments/c1/replies`, body: { content: "Thanks, done." } },
    ]);
  });

  test("docs_comment_create posts a new thread on the Doc its URL or id names", async () => {
    expect(sent(await plans.docs_comment_create!({ document: "https://drive.google.com/open?id=doc2", content: "  Please check this.  " }, ctx))).toEqual([
      { method: "POST", path: `${GOOGLE.www}/drive/v3/files/doc2/comments`, query: { fields: "id,content,author,createdTime,modifiedTime" }, body: { content: "  Please check this.  " } },
    ]);
  });

  test("the inputs refuse a reply without a thread and a comment with no text", async () => {
    expect(() => plans.docs_reply!({ document: doc, content: "No thread" }, ctx)).toThrow();
    expect(() => plans.docs_comment_create!({ document: doc, content: "   " }, ctx)).toThrow();
  });

  test("the comment writes sign their content and declare the optional drive scope they need", () => {
    const m = manifest();
    for (const tool of ["docs_reply", "docs_comment_create"]) {
      const send = m.connections?.[CONNECTION]?.sends?.[tool];
      expect(send?.signs).toBe("content");
      expect(send?.requires_scope).toEqual({ group: "drive", detail: "Docs AidenHQ created or uploaded work without it, but the grant cannot tell whether this Doc is one" });
      expect(send?.verify?.content).toEqual({ arg: "content", at: "/content" });
    }
  });

  test("without the drive grant both comment writes refuse before sending, naming the scope and the connection", async () => {
    for (const tool of ["docs_reply", "docs_comment_create"] as const) {
      const { out, requests } = await execute(tool, [DRIVE_FILE]);
      expect(requests).toHaveLength(0);
      expect(out).toMatchObject({ outcome: "failed" });
      const why = out.outcome === "failed" ? out.error : "";
      expect(why).toContain("Full Drive access");
      expect(why).toContain(DRIVE);
      expect(why).toContain(`${BOARD}/#/connections?connect=${CONNECTION}`);
      expect(why).toContain("Docs AidenHQ created or uploaded work without it");
      expect(why).toContain("account work");
    }
  });

  test("a saved account with no recorded scopes refuses the comment write before sending", async () => {
    const { out, requests } = await execute("docs_comment_create", undefined);
    expect(requests).toHaveLength(0);
    expect(out).toMatchObject({ outcome: "failed" });
    const why = out.outcome === "failed" ? out.error : "";
    expect(why).toContain(DRIVE);
    expect(why).toContain("account work");
  });

  test("with the drive grant both comment writes render and send", async () => {
    const create = await execute("docs_comment_create", [DRIVE_FILE, DRIVE]);
    expect(create.out).toMatchObject({ outcome: "delivered" });
    expect(create.requests).toHaveLength(1);
    expect(create.requests[0]).toContain("/drive/v3/files/doc1/comments");

    const reply = await execute("docs_reply", [DRIVE_FILE, DRIVE]);
    expect(reply.out).toMatchObject({ outcome: "delivered" });
    expect(reply.requests).toHaveLength(1);
    expect(reply.requests[0]).toContain("/drive/v3/files/doc1/comments/c1/replies");
  });

  test("each tool's verify accepts only its own Drive comments route and the text the agent gave", async () => {
    const c = connection();
    const reply = verifyOf("docs_reply");
    const create = verifyOf("docs_comment_create");
    const replyArgs = { document: doc, comment_id: "c1", content: "Thanks, done." };
    const createArgs = { document: doc, content: "Please check this." };

    expect(await checkPlan(c, { tool: reply, plan: (await plans.docs_reply!(replyArgs, ctx)) as never, args: replyArgs, allowHttp: true })).toBeUndefined();
    expect(await checkPlan(c, { tool: create, plan: (await plans.docs_comment_create!(createArgs, ctx)) as never, args: createArgs, allowHttp: true })).toBeUndefined();

    // A reply tool may not use comments.create, and a create tool may not use comments.replies.
    const onOtherRoute = await checkPlan(c, { tool: reply, plan: (await plans.docs_comment_create!(createArgs, ctx)) as never, args: createArgs, allowHttp: true });
    expect(onOtherRoute).toContain("not one of the tool's routes");
    const replyPlan = { requests: [{ method: "POST", path: `${GOOGLE.www}/drive/v3/files/doc1/comments/c1/replies`, body: { content: createArgs.content } }] };
    expect(await checkPlan(c, { tool: create, plan: replyPlan as never, args: createArgs, allowHttp: true })).toContain("not one of the tool's routes");

    // The text in the request is the one the agent gave.
    const altered = { requests: [{ method: "POST", path: `${GOOGLE.www}/drive/v3/files/doc1/comments`, body: { content: "Something else" } }] };
    expect(await checkPlan(c, { tool: create, plan: altered as never, args: createArgs, allowHttp: true })).toContain("is not the argument content");
  });

  /** The connection's declared verify for a tool, parsed from the real manifest. */
  function verifyOf(tool: string) {
    const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const sends = parsed.manifest.connections?.google_workspace?.sends?.[tool];
    if (!sends?.verify) throw new Error(`no sends block for ${tool}`);
    return { verify: sends.verify };
  }

  const connection = () =>
    ({ transport: { kind: "http", base: GOOGLE.www, auth: { kind: "none" } }, tools: { read: [], write: [], destructive: ["docs_reply", "docs_comment_create"] }, sends: {} }) as never;
});

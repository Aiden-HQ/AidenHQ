import { expect, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { GOOGLE, type Google } from "../src/client.ts";
import { docsReads } from "../src/docs.ts";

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

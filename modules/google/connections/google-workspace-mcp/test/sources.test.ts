import { expect, it } from "bun:test";
import type { SourceStore } from "@aidenhq/sdk/source-store";
import type { Logger } from "pino";
import { gatewaySummarise, docsSink } from "../src/sources.js";

// The writer side against a fake store (the SQL is the shared source-store's): what lands, with which baseline flag.
function fakeStore(due: Record<string, unknown>[] = []) {
  const scopes = new Map<string, { baselined: boolean; cursor: string | null }>();
  const writes: { row: Record<string, any>; baseline: boolean }[] = [];
  const queries: unknown[][] = [];
  const store = {
    migrate: async () => undefined,
    run: async (_s: string, _c: string, fn: (p: object) => Promise<number>) => fn({}),
    scope: async (s: string) => scopes.get(s) ?? { baselined: false, cursor: null },
    saveScope: async (s: string, cursor: string | null, baselined = false) => void scopes.set(s, { baselined: baselined || !!scopes.get(s)?.baselined, cursor }),
    upsert: async (_t: unknown, row: Record<string, any>, o: { baseline: boolean }) => (writes.push({ row, baseline: o.baseline }), "new"),
    pool: { query: async (_q: string, v: unknown[]) => (queries.push(v), { rows: due }) },
  };
  return { store: store as unknown as SourceStore, writes, scopes, queries };
}

const file = (id: string, modifiedTime: string) => ({
  id, name: `Doc ${id}`, mimeType: "application/vnd.google-apps.document", modifiedTime, version: "12", webViewLink: `https://docs.google.com/d/${id}`,
  driveId: "drv1", owners: [{ displayName: "Ann", emailAddress: "Ann@X.com" }],
});

const none = { modifiedSince: async () => ({ files: [] as ReturnType<typeof file>[] }) };

it("src_docs: the first pass lists the baseline, then a change's files (trashed kept, folders skipped) are written", async () => {
  const { store, writes, scopes } = fakeStore();
  const drive = { modifiedSince: async (since: string) => ({ files: since < "2026-11-10T00:00:00.000Z" ? [file("a", "2026-11-10T00:00:00.000Z")] : [] }) };
  const sink = docsSink(store, drive).sync;
  const now = Date.parse("2026-11-11T00:00:00Z");
  await sink([], true, now);
  expect(writes.map((w) => [w.row.doc_id, w.baseline])).toEqual([["a", true]]);
  await sink([file("late", "2025-01-01T00:00:00.000Z"), { ...file("trashed", "2026-11-10T00:00:00.000Z"), trashed: true }, { ...file("dir", "2026-11-10T00:00:00.000Z"), mimeType: "application/vnd.google-apps.folder" }], false, now + 60_000);
  expect(writes.slice(1).map((w) => [w.row.doc_id, w.row.trashed, w.baseline])).toEqual([["late", false, false], ["trashed", true, false]]);
  expect(scopes.get("drive")).toEqual({ baselined: true, cursor: null });
});

it("src_docs: a quiet pass does nothing until the visibility window is due; a late-listed file is written from it, and an incomplete listing is logged, not fatal", async () => {
  const { store, writes } = fakeStore();
  await store.saveScope("drive", null, true);
  const now = Date.parse("2026-11-11T12:00:00Z");
  let listed = 0;
  const sink = docsSink(store, { modifiedSince: async (since: string) => (listed++, { files: since === "2026-11-11T10:00:00.000Z" ? [file("late", "2026-11-11T09:59:00.000Z")] : [] }) }).sync;
  await sink([], false, now);
  expect(writes.map((w) => w.row.doc_id)).toEqual(["late"]);
  await sink([], false, now + 60_000);
  expect(listed).toBe(1); // nothing to write and the window was read a minute ago
  const warned: unknown[] = [];
  await docsSink(store, { modifiedSince: async () => ({ files: [], incompleteSearch: true }) }, { warn: (...a: unknown[]) => warned.push(a) } as unknown as Logger).sync([], false, now);
  expect(warned.length).toBeGreaterThan(0); // a possible loss is logged
});

it("src_docs: a rebaseline of an already baselined table lists the baseline window as baseline rows", async () => {
  const { store, writes } = fakeStore();
  await store.saveScope("drive", null, true);
  let listed = 0;
  await docsSink(store, { modifiedSince: async () => (listed++, { files: [file("a", "2026-11-10T00:00:00.000Z")] }) }).sync([], true, Date.parse("2026-11-11T00:00:00Z"));
  expect(listed).toBe(2); // the baseline, then the visibility window
  expect(writes.map((w) => w.baseline)).toEqual([true, false]);
});

it("summary uses role:default over responses", async () => {
  let seen: { url: string; auth: string | null; body: Record<string, any> } | undefined;
  const fetchFn = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    seen = { url, auth: init.headers.authorization ?? null, body: JSON.parse(init.body) };
    const done = { type: "response.completed", response: { model: "gpt-6-luna", output: [], usage: { input_tokens: 5, output_tokens: 3 } } };
    return new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "A spec." })}\n\ndata: ${JSON.stringify(done)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  process.env.OPENROUTER_BASE_URL = "http://gw/api/v1";
  expect(await gatewaySummarise("src-key", fetchFn)("Plan", "the text")).toBe("A spec.");
  expect(seen!.url).toBe("http://gw/api/v1/responses");
  expect(seen!.auth).toBe("Bearer src-key");
  expect(seen!.body).toMatchObject({ model: "role:default", stream: true, store: false });
  expect(JSON.stringify(seen!.body.input)).toContain("<document>");
});

it("src_docs: a model 400 naming a shared request field is retried, not stamped as the document's; one naming its input is stamped", async () => {
  const { summariseDocs } = await import("../src/sources.js");
  const { ModelError } = await import("@aidenhq/sdk/responses");
  const due = [{ doc_id: "1", title: "Shared", revision: "5" }, { doc_id: "2", title: "Ours", revision: "6" }, { doc_id: "3", title: "Fine", revision: "7" }];
  const { store, writes } = fakeStore(due);
  const drive = { ...none, readFile: async () => ({ text: "text", truncated: false }) };
  const summarise = async (title: string) => {
    if (title === "Shared") throw new ModelError("other", 400, "reasoning.effort not supported", "reasoning.effort");
    if (title === "Ours") throw new ModelError("other", 413, "input too large", "input");
    return "A doc.";
  };
  await expect(summariseDocs(store, drive, summarise, "m1")).rejects.toBeInstanceOf(ModelError); // the shared failure ends the pass, retried next time
  expect(writes.map((w) => [w.row.doc_id, w.row.summary_error])).toEqual([["2", expect.stringContaining("input too large")], ["3", null]]); // shared doc not stamped; the pass went on past it
  expect(writes.every((w) => w.row.doc_id !== "1")).toBe(true);
});

it("src_docs: the summaries pass stops at its deadline and leaves the rest due", async () => {
  const { summariseDocs } = await import("../src/sources.js");
  const due = [{ doc_id: "1", title: "A", revision: "1" }, { doc_id: "2", title: "B", revision: "1" }];
  const { store, writes } = fakeStore(due);
  const drive = { ...none, readFile: async () => ({ text: "t", truncated: false }) };
  await expect(summariseDocs(store, drive, async () => "Summary.", "m1", Date.now() - 1)).rejects.toThrow(/deadline/);
  expect(writes).toEqual([]); // nothing read, nothing stamped: both rows stay due
});

it("src_docs: the warehouse's old page token is the reader's first position, once", async () => {
  const { store } = fakeStore();
  await store.saveScope("drive", "old-token", true);
  const docs = docsSink(store, none);
  expect(await docs.cursor()).toBe("old-token");
  await docs.sync([], false, Date.parse("2026-11-11T00:00:00Z"));
  expect(await docs.cursor()).toBeNull();
});

it("src_docs: an unreachable warehouse writes nothing and reports the skip, so the Drive token is kept", async () => {
  const { store } = fakeStore();
  const down = () => Object.assign(new Error("getaddrinfo ENOTFOUND app-warehouse-postgres-1"), { code: "ENOTFOUND" });
  // `run` rejects as the real store does for a connect-level failure; no row reaches a fake write path.
  (store as unknown as { run: () => Promise<never> }).run = async () => { throw down(); };
  const docs = docsSink(store, none);
  expect(await docs.sync([file("a", "2026-11-10T00:00:00.000Z")], false, Date.parse("2026-11-11T00:00:00Z"))).toBe(false);
  expect(await docs.cursor()).toBeNull();
});

it("src_docs: a statement failure from a reachable warehouse is not swallowed as a skip", async () => {
  const { store } = fakeStore();
  (store as unknown as { run: () => Promise<never> }).run = async () => { throw Object.assign(new Error("boom"), { code: "42P01" }); };
  await expect(docsSink(store, none).sync([], true, Date.now())).rejects.toThrow(/boom/);
});

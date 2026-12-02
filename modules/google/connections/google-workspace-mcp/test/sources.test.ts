import { expect, it } from "bun:test";
import type { SourceStore } from "@aidenhq/sdk/source-store";
import type { Logger } from "pino";
import { gatewaySummarise, syncDrive } from "../src/sources.js";

// The writer side against a fake store (the SQL is the shared source-store's): what lands, with which baseline flag.
function fakeStore(due: Record<string, unknown>[] = []) {
  const scopes = new Map<string, { baselined: boolean; cursor: string | null }>();
  const writes: { row: Record<string, any>; baseline: boolean }[] = [];
  const queries: unknown[][] = [];
  const store = {
    migrate: async () => undefined,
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

const noChanges = { modifiedSince: async () => ({ files: [] }), startPageToken: async () => "t0", changes: async () => ({ changes: [], newStartPageToken: "t0" }), readFile: async () => ({ text: "", truncated: false }) };

it("src_docs: a file changed with an old modifiedTime (newly shared) is written from the Changes feed, and the token advances only after the writes", async () => {
  const { store, writes, scopes } = fakeStore();
  const asked: string[] = [];
  const drive = {
    ...noChanges,
    modifiedSince: async (since: string) => ({ files: since < "2026-11-10T00:00:00.000Z" ? [file("a", "2026-11-10T00:00:00.000Z")] : [] }),
    startPageToken: async () => "t1",
    changes: async (token: string) => {
      asked.push(token);
      return token === "t1"
        ? { changes: [{ fileId: "late", file: file("late", "2025-01-01T00:00:00.000Z") }, { fileId: "gone", removed: true }], nextPageToken: "p2" }
        : { changes: [{ fileId: "trashed", file: { ...file("trashed", "2026-11-10T00:00:00.000Z"), trashed: true } }], newStartPageToken: "t2" };
    },
  };
  await syncDrive(store, drive, undefined, Date.parse("2026-11-11T00:00:00Z"));
  expect(asked).toEqual(["t1", "p2"]); // the start token was taken before the baseline listing
  expect(writes.map((w) => [w.row.doc_id, w.row.trashed])).toEqual([["a", false], ["late", false], ["trashed", true]]);
  expect(scopes.get("drive")).toEqual({ baselined: true, cursor: "t2" });
});

it("src_docs: a file the listing shows late is written from the recent re-list, and an incomplete listing is logged, not fatal", async () => {
  const { store, writes, scopes } = fakeStore();
  await store.saveScope("drive", "t1", true);
  const now = Date.parse("2026-11-11T12:00:00Z");
  const drive = { ...noChanges, changes: async () => ({ changes: [], newStartPageToken: "t2" }), modifiedSince: async (since: string) => ({ files: since === "2026-11-11T10:00:00.000Z" ? [file("late", "2026-11-11T09:59:00.000Z")] : [] }) };
  await syncDrive(store, drive, undefined, now);
  expect(writes.map((w) => w.row.doc_id)).toEqual(["late"]);
  await syncDrive(store, { ...drive, changes: async () => ({ changes: [], newStartPageToken: "t3" }), modifiedSince: async () => ({ files: [], incompleteSearch: true }) }, undefined, now);
  expect(scopes.get("drive")!.cursor).toBe("t3"); // the recent re-list the feed keeps going
  const fresh = fakeStore();
  const warned: unknown[] = [];
  await syncDrive(fresh.store, { ...drive, startPageToken: async () => "b1", modifiedSince: async () => ({ files: [], incompleteSearch: true }) }, { warn: (...a: unknown[]) => warned.push(a) } as unknown as Logger, now);
  expect(warned.length).toBeGreaterThan(0); // a possible loss is logged
  expect(fresh.scopes.get("drive")).toEqual({ baselined: true, cursor: "t2" }); // and the baseline still commits
});

it("src_docs: a token Drive rejects re-baselines loudly instead of restarting from a timestamp; other failures keep the token", async () => {
  const { store, writes, scopes } = fakeStore();
  await store.saveScope("drive", "old", true);
  const warned: unknown[] = [];
  const log = { warn: (...a: unknown[]) => warned.push(a) } as unknown as Logger;
  let listed = 0;
  const drive = {
    ...noChanges,
    modifiedSince: async () => (listed++, { files: [file("a", "2026-11-10T00:00:00.000Z")] }),
    startPageToken: async () => "fresh",
    changes: async (token: string) => {
      if (token === "old") throw new Error("Google API 400: Invalid Value");
      return { changes: [], newStartPageToken: "t3" };
    },
  };
  await syncDrive(store, drive, log);
  expect(warned.length).toBe(1);
  expect(listed).toBe(2); // the baseline, then the visibility window
  expect(writes.map((w) => w.baseline)).toEqual([false, false]); // already baselined: a re-baseline logs changes
  expect(scopes.get("drive")!.cursor).toBe("t3");
  await expect(syncDrive(store, { ...drive, changes: async () => { throw new Error("Google API 503"); } }, log)).rejects.toThrow(/503/);
  expect(scopes.get("drive")!.cursor).toBe("t3");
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
  const drive = { ...noChanges, readFile: async () => ({ text: "text", truncated: false }) };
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
  const drive = { ...noChanges, readFile: async () => ({ text: "t", truncated: false }) };
  await expect(summariseDocs(store, drive, async () => "Summary.", "m1", Date.now() - 1)).rejects.toThrow(/deadline/);
  expect(writes).toEqual([]); // nothing read, nothing stamped: both rows stay due
});

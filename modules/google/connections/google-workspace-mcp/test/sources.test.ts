import { expect, it } from "bun:test";
import type { SourceStore } from "@aidenhq/sdk/source-store";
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

it("src_docs: a pass that hits the file cap resumes the same query at its page token, so one shared timestamp never loops", async () => {
  const { store, scopes } = fakeStore();
  const pages: [string, string | undefined][] = [];
  const same = "2026-11-09T10:00:00.000Z";
  const drive = {
    changedFiles: async (since: string, page?: string) => {
      pages.push([since, page]);
      const n = Number(page ?? 0);
      return { files: Array.from({ length: 250 }, (_, i) => file(`d${n}-${i}`, same)), nextPageToken: n < 2 ? String(n + 1) : undefined };
    },
    readFile: async () => ({ text: "", truncated: false }),
  };
  const now = Date.parse("2026-11-11T00:00:00Z");
  await syncDrive(store, drive, now);
  expect(scopes.get("drive")).toEqual({ baselined: false, cursor: `2026-10-12T00:00:00.000Z#2#${same}` });
  await syncDrive(store, drive, now);
  expect(pages.at(-1)).toEqual(["2026-10-12T00:00:00.000Z", "2"]);
  expect(scopes.get("drive")).toEqual({ baselined: true, cursor: same });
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
  const { ModelError } = await import("../src/aidenhq-sdk/responses.js");
  const due = [{ doc_id: "1", title: "Shared", revision: "5" }, { doc_id: "2", title: "Ours", revision: "6" }, { doc_id: "3", title: "Fine", revision: "7" }];
  const { store, writes } = fakeStore(due);
  const drive = { changedFiles: async () => ({ files: [] }), readFile: async () => ({ text: "text", truncated: false }) };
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
  const drive = { changedFiles: async () => ({ files: [] }), readFile: async () => ({ text: "t", truncated: false }) };
  await expect(summariseDocs(store, drive, async () => "Summary.", "m1", Date.now() - 1)).rejects.toThrow(/deadline/);
  expect(writes).toEqual([]); // nothing read, nothing stamped: both rows stay due
});

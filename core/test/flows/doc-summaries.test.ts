import { afterEach, expect, test } from "bun:test";
import type { ToolResult } from "../../src/writes/index.ts";
import { googleWorld, type GoogleWorld } from "../google-world.ts";
import { until } from "../until.ts";

// The Docs and Slides summaries: the google module's own schema keeps them, written by `doc_summary_save` and read
// back through the `summaries` view by `doc_summaries`.

let g: GoogleWorld | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
}, 30_000);

test("a saved summary is read back, and a newer revision replaces it", async () => {
  g = await googleWorld();
  const { h, agent } = g;
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'google_docs', 'doc_summaries'), ($1, $2, 'google_docs', 'doc_summary_save')", [h.ws, agent]);
  const call = async (tool: string, args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    h.bodies.set(agent, async (a) => ((result = await a.tool(tool, { connection: "google_docs", tool, args })), {}));
    await h.task(agent);
    return until(`${tool} to answer`, async () => result, 20_000);
  };
  const doc = { file_id: "1AbCdEfGhIjKlMnOp", account: "work", title: "Q3 plan", mime: "application/vnd.google-apps.document" };
  expect(await call("doc_summary_save", { ...doc, revision: "2026-12-01T10:00:00Z", summary: "A plan for Q3." })).toMatchObject({ kind: "ok" });
  expect(await call("doc_summary_save", { ...doc, revision: "2026-12-02T10:00:00Z", summary: "A revised plan for Q3." })).toMatchObject({ kind: "ok" });
  // An older revision finishing last never replaces the newer summary.
  expect(await call("doc_summary_save", { ...doc, revision: "2026-12-01T12:00:00Z", summary: "A stale plan." })).toMatchObject({ kind: "ok" });
  expect(JSON.stringify(await call("doc_summaries", {}))).toContain("A revised plan for Q3.");
  expect(JSON.stringify(await call("doc_summaries", { file_ids: [doc.file_id] }))).toContain("2026-12-02T10:00:00.000Z");
  expect(await h.db.owner.pool.query(`select to_char(revision at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI') as revision, summary from "mod_google".summaries`)).toMatchObject({ rows: [{ revision: "2026-12-02T10:00", summary: "A revised plan for Q3." }] });
  // A summary of something that is not a Doc or a deck is refused.
  expect(await call("doc_summary_save", { ...doc, mime: "application/pdf", revision: "2026-12-03T10:00:00Z", summary: "x" })).toMatchObject({ kind: "refused" });
}, 60_000);

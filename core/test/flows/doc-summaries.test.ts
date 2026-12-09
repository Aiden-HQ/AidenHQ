import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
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

test("doc_summaries_due lists the quiet, unsummarised Docs and Slides of every account, oldest change first", async () => {
  g = await googleWorld({ accounts: ["work", "home"] });
  const { h, agent, vendor } = g;
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'google_docs', 'doc_summaries_due'), ($1, $2, 'google_docs', 'doc_summary_save')", [h.ws, agent]);
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const DOC = "application/vnd.google-apps.document";
  const file = (id: string, hours: number, mimeType = DOC) => ({ id, name: `file ${id}`, mimeType, modifiedTime: ago(hours), version: "7" });
  const lists: Record<string, ReturnType<typeof file>[]> = {
    "token-work": [file("workDocA00001", 5), file("workTooNew001", 1), file("workPdf00001", 5, "application/pdf"), file("workSaved001", 6)],
    "token-home": [file("homeDeckB0001", 4, "application/vnd.google-apps.presentation"), file("homeOldDoc01", 10)],
  };
  vendor.state.answer = (r) => ({ status: 200, body: { files: lists[String(r.headers.authorization).replace("Bearer ", "")] ?? [] } });
  const call = async (tool: string, args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    h.bodies.set(agent, async (a) => ((result = await a.tool(tool, { connection: "google_docs", tool, args })), {}));
    await h.task(agent);
    return until(`${tool} to answer`, async () => result, 20_000);
  };
  // One already summarised at its current revision is not due.
  const saved = lists["token-work"]?.[3];
  expect(await call("doc_summary_save", { file_id: saved?.id, account: "work", title: "saved", mime: DOC, revision: saved?.modifiedTime, summary: "Already summarised." })).toMatchObject({ kind: "ok" });
  const due = await call("doc_summaries_due", {});
  expect(due).toMatchObject({ kind: "ok" });
  const body = z.object({ files: z.array(z.object({ file_id: z.string(), account: z.string().nullable(), revision: z.string(), version: z.string().optional() })), more: z.number() }).parse(due.kind === "ok" ? due.result : undefined);
  expect(body.files.map((f) => [f.file_id, f.account, f.version])).toEqual([["homeOldDoc01", "home", "7"], ["workDocA00001", "work", "7"], ["homeDeckB0001", "home", "7"]]);
  expect(body.more).toBe(0);
  // One account Drive will not list does not hide the others: it is named, and the rest still count.
  vendor.state.answer = (r) => (String(r.headers.authorization).endsWith("token-home") ? { status: 403, body: { error: { message: "insufficient scope" } } } : { status: 200, body: { files: lists["token-work"] } });
  const partial = await call("doc_summaries_due", {});
  const part = z.object({ files: z.array(z.object({ file_id: z.string() })), accounts_failed: z.array(z.object({ account: z.string() })) }).parse(partial.kind === "ok" ? partial.result : undefined);
  expect(part.files.map((f) => f.file_id)).toEqual(["workDocA00001"]);
  expect(part.accounts_failed.map((f) => f.account)).toEqual(["home"]);
}, 60_000);

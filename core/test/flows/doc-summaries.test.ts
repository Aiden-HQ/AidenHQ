import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import type { TaskId } from "../../src/kinds/index.ts";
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

test("the hourly run's pre-check lists in code as the routine's own agent: due while a document needs a summary, nothing due once it has one, and a refused check says due", async () => {
  g = await googleWorld();
  const { h, agent, vendor } = g;
  // The recipe's agent belongs to another module (the chief of staff's), as in an install.
  await h.db.owner.pool.query("update core.agents set module = 'chief-of-staff' where id = $1", [agent]);
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'google_docs', 'doc_summaries_due'), ($1, $2, 'google_docs', 'doc_summary_save')", [h.ws, agent]);
  const DOC = "application/vnd.google-apps.document";
  const modifiedTime = new Date(Date.now() - 5 * 3_600_000).toISOString();
  vendor.state.answer = () => ({ status: 200, body: { files: [{ id: "workDocA00001", name: "plan", mimeType: DOC, modifiedTime, version: "7" }] } });
  const check = { tool: "google_docs.doc_summaries_due", nonempty: ["files"] };
  // The agent's body is in place before any task is filed: the routine's own runs do nothing, and the test's save runs what it sets.
  let script: Parameters<Parameters<typeof h.bodies.set>[1]>[0] extends infer A ? ((a: A) => Promise<unknown>) | undefined : never;
  h.bodies.set(agent, async (a) => (await script?.(a), {}));
  // The routine's slot, as the scheduler takes it: a run is filed unless its pre-check says nothing is due.
  let n = 0;
  const due = async (only_if: unknown): Promise<boolean> => {
    const filed = async () => Number((await h.q("select count(*)::int as n from core.tasks where title = 'summaries'"))[0]?.n);
    const before = await filed();
    await h.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, $3, '0 * * * *', 'UTC', now() - interval '1 minute', 'chief-of-staff', $4)", [h.ws, agent, JSON.stringify({ title: "summaries", only_if }), `chief-of-staff.summaries-${n++}`]);
    await h.core.pass();
    const made = (await h.q("select id from core.tasks where title = 'summaries' order by created_at desc limit 1"))[0]?.id;
    // A run it filed finishes before the test scripts the agent for anything else.
    if ((await filed()) > before) await h.settled(made as TaskId);
    return (await filed()) > before;
  };
  expect(await due(check)).toBe(true);
  const call = async (tool: string, args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    script = async (a) => (result = await a.tool(tool, { connection: "google_docs", tool, args }));
    await h.task(agent);
    try {
      return await until(`${tool} to answer`, async () => result, 20_000);
    } finally {
      // The save is one run's: the routine's later runs do nothing.
      script = undefined;
    }
  };
  expect(await call("doc_summary_save", { file_id: "workDocA00001", account: "work", title: "plan", mime: DOC, revision: modifiedTime, summary: "A plan." })).toMatchObject({ kind: "ok" });
  expect(await due(check)).toBe(false);
  // The agent's own grants decide: one that lost the check's tool is refused, and a refused check never silences the routine.
  await h.db.owner.pool.query("delete from core.grants where workspace_id = $1 and agent_id = $2 and tool = 'doc_summaries_due'", [h.ws, agent]);
  expect(await due(check)).toBe(true);
  // An answer without the named key is not "nothing due".
  expect(await due({ tool: "google_docs.doc_summaries", nonempty: ["files"] })).toBe(true);
}, 60_000);

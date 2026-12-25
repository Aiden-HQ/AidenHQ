import { expect, test } from "bun:test";
import { join } from "node:path";
import type { HttpRequest, HttpResponse } from "@aidenhq/core-sdk";
import { expectedGoogleDocs } from "../../../test/fixtures/expected-google.ts";
import { checkExpected } from "../../../test/fixtures/source-suite.ts";
import { sourcesDb, sourceWorld, tapedHttp, type SourceWorld } from "../../../test/fixtures/source-world.ts";
import { until } from "../../../test/until.ts";
import { parseAddresses } from "../src/mail-map.ts";
import { docsDecl, docsSource, gmailSource, type Deps } from "../src/source.ts";

// The connect time of every synthetic tape: its mail is dated from here, and its recorded requests carry times from here.
const AT = new Date("2030-06-01T00:00:00Z");
// These flows pin labels, routing and recorded traffic, not the first-connect window (gmail-day0.test.ts).
const noDay0 = (s: ReturnType<typeof gmailSource>): ReturnType<typeof gmailSource> => ({ ...s, decl: { ...s.decl, historyDays: 0 } });
const MAIL = "owner@example.com";
const tape = (name: string) => join(import.meta.dir, "tapes", `${name}.ndjson`);

async function gmail(name: string, fn: (s: SourceWorld) => Promise<void>, o: Partial<Deps> & { summon?: boolean } = {}) {
  const { summon, ...deps } = o;
  const s = await sourceWorld({ module: "google", connection: "google_workspace", attests: "google_workspace", impl: (now) => noDay0(gmailSource({ now, ...deps })), http: tapedHttp(tape(name)), at: AT, pin: true, ...(summon ? { summon: {} } : {}) });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}
// The events the connection appended, as the log holds them.
const log = (s: SourceWorld) => s.w.q("select body->>'id' as id, kind, body, actor from events.log where source = 'google_workspace' order by position");

test("gmail: mail to an agent's own address is that agent's event, and the owner's own mail is both", () =>
  gmail(
    "gmail-reach",
    async (s) => {
      await s.connect();
      await s.settle();
      const ev = await log(s);
      const A = "aria@example.com";
      // x1: only the agent's event. x2: the owner's own mail is the agent's event and the mailbox's message, naming the agent.
      // x3 names no agent. x4 names an address the owner cannot send as, so it is ordinary mail. x5 is automated mail to the agent: the address is its one consumer, so it is no event at all.
      expect(ev.map((e) => e.id).sort()).toEqual([`${MAIL}:x1:${A}`, `${MAIL}:x2`, `${MAIL}:x2:${A}`, `${MAIL}:x3`, `${MAIL}:x4`]);
      const by = (id: string) => ev.find((e) => e.id === id)?.body;
      expect(by(`${MAIL}:x1:${A}`)).toMatchObject({ kind: "message", resource: `${MAIL}:${A}`, to_agent: "aria", entry: `gmail:${MAIL}:${A}`, from_owner: false, text: "Subject: Subject x1\n\nAria, please help" });
      expect(by(`${MAIL}:x2:${A}`)).toMatchObject({ to_agent: "aria", from_owner: true, text: "looping Aria in" });
      expect(by(`${MAIL}:x2`)).toMatchObject({ from_owner: true, data: { agent_address: ["aria"] } });
      expect(by(`${MAIL}:x4`)).not.toHaveProperty("to_agent");
      // Every address the mail names, lowercased: whom the owner's own mail asked.
      expect(by(`${MAIL}:x2`)).toMatchObject({ parties: ["alice@corp.test", "aria@example.com"] });
      expect(by(`${MAIL}:x4`)).toHaveProperty("parties");
      // The module's own fields are honoured only because google_workspace attests: the connector actor carries the owner's attestation.
      expect(ev.find((e) => e.id === `${MAIL}:x2:${A}`)?.actor.attestedOwner).toBe(true);
    },
    { addresses: async () => parseAddresses([{ agent: "aria", address: "Aria@Example.com" }, { agent: "pending", address: "pending@example.com" }, { agent: "bad", address: "not an address" }]) },
  ), 30_000);

test("gmail: mail to an agent's address opens a task for that agent, with no reaction sent", () =>
  gmail(
    "gmail-reach",
    async (s) => {
      const aria = await s.w.agent("aria");
      // Aria offers a conversation service to anyone, so the stranger who mails her is admitted to it.
      await s.w.q("insert into core.offers (workspace_id, agent_id, offer, version, module, when_, to_, brief, gate, context) values ($1, $2, 'scheduling', 1, 'aria', 'addressed', 'anyone', 'Schedule.', 'none', 'conversation')", [s.w.ws, aria]);
      await s.connect();
      await s.settle();
      await until("the summons is filed", async () => (await s.w.core.pass(), (await s.w.q("select 1 from core.summon_claims where state = 'filed'")).length === 2));
      // Two mail threads to the address: a task each, the stranger's words external and the owner's own mail the owner's.
      const tasks = await s.w.q("select id from core.tasks where assignee_agent_id = $1", [aria]);
      expect(tasks).toHaveLength(2);
      const comments = await s.w.q("select c.authority from core.comments c where c.task_id = any($1) order by c.authority", [tasks.map((x) => x.id)]);
      expect(comments.map((c) => c.authority)).toEqual(["external", "owner"]);
      expect((await s.w.q("select reacted_at, react_result from core.summon_claims")).every((c) => c.reacted_at === null && c.react_result === null)).toBe(true);
    },
    { summon: true, addresses: async () => parseAddresses([{ agent: "aria", address: "aria@example.com" }]) },
  ), 30_000);

// A Drive that lists two files for the owner: a document with its people and place, and a trashed one that is a row and no event.
const driveHttp = async (req: HttpRequest): Promise<HttpResponse> => {
  const j = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });
  const u = new URL(req.url);
  const p = u.pathname.replace("/drive/v3", "");
  if (p === "/about") return j({ user: { emailAddress: MAIL } });
  if (p === "/changes/startPageToken") return j({ startPageToken: "10" });
  if (p === "/drives") return j({ drives: [] });
  if (p === "/changes") return j({ changes: [], newStartPageToken: "11" });
  if (p === "/files") {
    const mine = u.searchParams.get("q")?.startsWith("modifiedTime");
    const doc = "application/vnd.google-apps.document";
    return j({
      files: mine
        ? [
            { id: "d1", name: "Plan", mimeType: doc, modifiedTime: "2030-05-30T01:00:00.000Z", createdTime: "2030-05-01T00:00:00.000Z", version: "5", webViewLink: "https://docs.google.com/document/d/d1", parents: ["fold1"], owners: [{ emailAddress: "Ann@Corp.test", displayName: "Ann" }], lastModifyingUser: { emailAddress: "Bo@Corp.test", displayName: "Bo" } },
            { id: "d2", name: "Old", mimeType: doc, modifiedTime: "2030-05-25T01:00:00.000Z", version: "2", trashed: true },
          ]
        : [],
    });
  }
  return { status: 404, headers: {}, body: "{}" };
};

test("docs: a first connect leaves the listed files as rows, announces the live one once, and a repeat changes nothing", async () => {
  const w = await sourceWorld({ module: "google", connection: "google_workspace", impl: (now) => docsSource({ now }), http: driveHttp, at: AT, pin: true, features: ["meetings"], bulk: true });
  try {
    await w.connect();
    await w.settle();
    await checkExpected(w, expectedGoogleDocs);
    const before = { events: await w.events(), rows: await w.rows("doc") };
    await w.advance(5 * 60_000);
    expect({ events: await w.events(), rows: await w.rows("doc") }).toEqual(before);
  } finally {
    await w.close();
  }
}, 60_000);

// The external views' columns and types are a contract with whoever queries them: `summary*` stays though nothing writes it.
test("docs: the views an outside reader selects keep their columns and types, and the table is tenant-scoped", async () => {
  const s = await sourcesDb();
  try {
    await s.apply(docsDecl, "google");
    const got = await s.db.owner.pool.query(`select c.table_name, c.column_name, c.data_type, t.table_type from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where c.table_schema = 'src_docs'`);
    const rel = (name: string) => Object.fromEntries(got.rows.filter((r) => r.table_name === name && r.column_name !== "workspace_id").map((r) => [r.column_name, r.data_type])) as Record<string, string>;
    const kind = (name: string) => got.rows.find((r) => r.table_name === name)?.table_type;
    const T = "timestamp with time zone";
    expect([kind("doc"), kind("docs"), kind("changes")]).toEqual(["BASE TABLE", "VIEW", "VIEW"]);
    const pk = await s.db.owner.pool.query(`select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indrelid = 'src_docs.doc'::regclass and i.indisprimary`);
    expect(pk.rows.map((r) => r.attname).sort()).toEqual(["account", "doc_id", "source", "workspace_id"]);
    expect(rel("docs")).toEqual({
      account: "text", baseline: "boolean", container: "text", created_at_src: T, doc_id: "text", first_seen_at: T, ingested_at: T, last_modified_by: "text", mime_type: "text", owner_email: "text", owner_name: "text",
      revision: "text", seq: "bigint", source: "text", source_updated_at: T, summarized_at: T, summary: "text", summary_model: "text", summary_prompt: "text", summary_rev: "text", title: "text", trashed: "boolean", tsv: "tsvector", url: "text",
    });
    expect(rel("changes")).toEqual({ baseline: "boolean", entity: "text", entity_id: "text", field: "text", new_value: "text", observed_at: T, old_value: "text", scope: "text", seq: "bigint", url: "text" });
  } finally {
    await s.close();
  }
}, 30_000);

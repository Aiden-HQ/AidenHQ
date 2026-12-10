import { expect, test } from "bun:test";
import { join } from "node:path";
import { readGolden } from "../../../test/fixtures/compare-mappers.ts";
import { diffLegacy, EMPTY } from "../../../test/fixtures/golden.ts";
import { sourceWorld, tapedHttp, type SourceWorld } from "../../../test/fixtures/source-world.ts";
import { sourcesDb } from "../../../test/sources-fixture.ts";
import { until } from "../../../test/until.ts";
import { readFileSync } from "node:fs";
import { parseAddresses } from "../src/mail-map.ts";
import { docsDecl, docsSource, gmailSource, type Deps } from "../src/source.ts";

// The connect time of every synthetic tape: its mail is dated from here, and its recorded requests carry times from here.
const AT = new Date("2030-06-01T00:00:00Z");
const MAIL = "owner@example.com";
const tape = (name: string) => join(import.meta.dir, "tapes", `${name}.ndjson`);
const golden = (name: string) => readGolden(join(import.meta.dir, "tapes", `${name}.legacy.json`));

async function gmail(name: string, fn: (s: SourceWorld) => Promise<void>, o: Partial<Deps> & { summon?: boolean } = {}) {
  const { summon, ...deps } = o;
  const s = await sourceWorld({ module: "google", connection: "google_workspace", attests: "google_workspace", impl: (now) => gmailSource({ now, ...deps }), http: tapedHttp(tape(name)), at: AT, pin: true, ...(summon ? { summon: {} } : {}) });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}
async function drive(name: string, fn: (s: SourceWorld) => Promise<void>, o: { bulk?: boolean } = {}) {
  // Drive events are what the meetings module needs, so with bulk ingest off the scope exists only while it is enabled.
  const s = await sourceWorld({ module: "google", connection: "google_workspace", impl: (now) => docsSource({ now }), http: tapedHttp(tape(name)), at: AT, pin: true, features: ["meetings"], ...o });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}
// The events the connection appended, as the log holds them.
const log = (s: SourceWorld) => s.w.q("select body->>'id' as id, kind, body, actor from events.log where source = 'google_workspace' order by position");
const scope = async (s: SourceWorld, name: string) => (await s.w.q("select * from core.source_scopes where scope = $1", [name]))[0];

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

const LATE = String(Date.parse("2020-01-01T00:00:00Z") / 1000);
const rev = (offsetMs: number) => String((AT.getTime() + offsetMs) / 1000);

test("drive: changes become one event per file edit and rows; Day 0 history is stored as recovered rows, with no events", () =>
  drive(
    "drive-live",
    async (s) => {
      await s.connect();
      await s.settle();
      // A file shared late (old modified time) is news when the feed delivers it; trashed files and folders are no events.
      expect((await log(s)).map((e) => e.id).sort()).toEqual([`drive:${MAIL}:f1:${rev(3_600_000)}`, `drive:${MAIL}:late:${LATE}`].sort());
      const ev = (await log(s)).find((e) => e.id.includes(":f1:"))?.body;
      expect(ev).toMatchObject({ kind: "drive_file", resource: MAIL, object: "f1", text: "Roadmap", author: "alice@corp.test", thread: "f1", data: { file_id: "f1", account: MAIL, mime_type: "application/vnd.google-apps.document" } });
      const rows = await s.w.q("select doc_id, baseline, trashed, container, owner_email from src_docs.doc order by doc_id");
      expect(rows.map((r) => [r.doc_id, r.baseline, r.trashed])).toEqual([["f1", false, false], ["f3", false, true], ["gone", false, true], ["h1", false, false], ["h2", false, false], ["late", false, false]]);
      expect(rows[0]).toMatchObject({ container: "folderA", owner_email: "owner@example.com" });
      await s.advance(2 * 60_000);
      expect((await log(s)).length).toBe(2);
    },
    { bulk: true },
  ), 30_000);

test("drive: same input, same events and rows as legacy", () =>
  drive(
    "drive-live",
    async (s) => {
      await s.connect();
      await s.settle();
      // Every vendor column of every row, and the event keys, equal to what the legacy feed wrote.
      // The one difference: a file the feed reports removed (and Drive no longer serves) is a tombstone row, which legacy skipped.
      const diff = await diffLegacy(s.impl.decl, s, golden("drive-live"));
      expect(diff).toEqual({ ...EMPTY, tables: { doc: { differing: [], duplicates: [], extra: ['["drive","gone"]'], missing: [] } } });
    },
    { bulk: true },
  ), 30_000);

test("drive: with bulk ingest off the events flow and the warehouse copy is not written", () =>
  drive("drive-live", async (s) => {
    await s.connect();
    await s.settle();
    await until("both events", async () => (await log(s)).length === 2);
    expect(Number((await s.w.q("select count(*) as n from src_docs.doc"))[0].n)).toBe(0);
  }), 30_000);

test("drive: a refused changes token restarts from now and the recovery walk stores the files modified since its coverage", () =>
  drive(
    "drive-repair",
    async (s) => {
      await s.connect();
      await s.settle();
      await s.advance(2 * 60_000);
      await until("the recovered file is stored", async () => Number((await s.w.q("select count(*) as n from src_docs.doc where doc_id = 'r1'"))[0].n) === 1);
      await s.settle();
      // Drive's history read stores rows only: what the feed would have announced in the gap is not invented.
      expect(await log(s)).toEqual([]);
      expect((await s.dispositions()).map((x) => x.outcome)).toContain("repaired");
      const sc = await scope(s, "drive");
      expect(sc.live).toEqual({ kind: "token", token: "30" });
      expect([sc.owed_from, sc.resync]).toEqual([null, null]);
    },
    { bulk: true },
  ), 30_000);
test("docs: the relations match legacy, plus workspace_id on the tables", async () => {
  const s = await sourcesDb();
  try {
    await s.apply(docsDecl, "google");
    const got = await s.db.owner.pool.query(`select c.table_name, c.column_name, c.data_type, t.table_type from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where c.table_schema = 'src_docs'`);
    const mine: Record<string, { type: string; columns: Record<string, string> }> = {};
    for (const r of got.rows) (mine[r.table_name] ??= { type: r.table_type, columns: {} }).columns[r.column_name] = r.data_type;
    const legacy: Record<string, { type: string; columns: Record<string, string> }> = JSON.parse(readFileSync(join(import.meta.dir, "tapes", "docs-relations.legacy.json"), "utf8"));
    // Legacy's DDL run in a scratch schema is the golden; the only addition is the leading tenant column on tables.
    for (const rel of Object.values(legacy)) if (rel.type === "BASE TABLE") rel.columns.workspace_id = "uuid";
    // The per-scope cursor table is the kernel's now (`src_meta.scopes`), not a relation of the schema.
    delete legacy.scope;
    expect(mine).toEqual(legacy);
  } finally {
    await s.close();
  }
}, 30_000);

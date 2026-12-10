import { expect, test } from "bun:test";
import { join } from "node:path";
import { sourceWorld, tapedHttp, type SourceWorld } from "../../../test/fixtures/source-world.ts";
import { sourcesDb } from "../../../test/sources-fixture.ts";
import { until } from "../../../test/until.ts";
import { readFileSync } from "node:fs";
import { parseAddresses } from "../src/mail-map.ts";
import { docsDecl, gmailSource, type Deps } from "../src/source.ts";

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

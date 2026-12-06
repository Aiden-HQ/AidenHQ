import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compareMappers, isEmpty, portedEvents, readGolden, tableRows, type Output } from "../../../test/fixtures/compare-mappers.ts";
import { sourceWorld, tapedHttp } from "../../../test/fixtures/source-world.ts";
import { until } from "../../../test/until.ts";
import { sourcesDb } from "../../../test/sources-fixture.ts";
import { parseAddresses } from "../src/mail-map.ts";
import { docsDecl, docsSource, gmailSource, type Ctx } from "../src/source.ts";

// The connect time of every synthetic tape: its mail is dated from here, and its recorded requests carry times from here.
type World = Awaited<ReturnType<typeof sourceWorld>>;
const EPOCH = Date.parse("2030-06-01T00:00:00Z");
const MAIL = "owner@example.com";
// What the legacy feed produced on the same tape (run once from the legacy code; CI never needs it), compared as complete sets.
const golden = (name: string) => readGolden(join(import.meta.dir, "tapes", `${name}.legacy.json`));
const ported = async (s: World, tables: { name: string; key: string[] }[] = []): Promise<Output> => ({ tables: await tableRows(s.w.core.store.pool, "src_docs", tables, s.w.ws), events: await portedEvents(s.w.core.store.pool, s.w.ws, "google_workspace") });
// The part of an invocation the sources use: credentialed reads served from a tape, and a host that answers settings.read.
const ctxOf = (fetch: ReturnType<typeof tapedHttp>): Ctx => ({ http: { fetch }, host: async () => ({}) });
const tape = (name: string) => tapedHttp(join(import.meta.dir, "tapes", `${name}.ndjson`));

async function gmail(name: string, fn: (s: World) => Promise<void>, o: { listPages?: number; addresses?: (ctx: Ctx) => Promise<{ agent: string; address: string }[]> } = {}) {
  const http = tape(name);
  const s = await sourceWorld({ module: "google", connection: "google_workspace", epoch: EPOCH, ctx: ctxOf(http), make: (now) => [gmailSource({ now, ...o })] });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}

test("gmail: a first connect maps mail, label changes and the Aiden seed to events", () =>
  gmail("gmail-live", async (s) => {
    await s.connect("gmail", "default");
    await s.idle("gmail", "mail");
    const ev = await s.events("google_workspace");
    expect(ev.map((e) => e.id).sort()).toEqual([`${MAIL}:m1`, `${MAIL}:m1:label:102`, `${MAIL}:m2`, `${MAIL}:m3`, `${MAIL}:m4`, `${MAIL}:m4:label:new`, `${MAIL}:t9:label:seed`]);
    const by = (id: string) => ev.find((e) => e.id === `${MAIL}:${id}`)?.body;
    expect(by("m1")).toMatchObject({ kind: "message", resource: MAIL, author: "alice@corp.test", from_owner: false, text: "Subject: Subject m1\n\nPlease review.", labels: ["Clients", "INBOX"], data: { cc_only: false } });
    expect(by("m2")).toMatchObject({ kind: "message", from_owner: true, text: "cc Aria please", data: { from_owner: true, subject: "Subject m2" } });
    expect(by("m3")).toMatchObject({ kind: "calendar_reply", text: "Accepted: Sync", data: { method: "REPLY", uid: "abc123@corp.test", attendee: "alice@corp.test", response: "accepted", sender_is_attendee: true } });
    expect(by("m4")).toMatchObject({ kind: "message", data: { automated: "list", category: "category:promotions" } });
    expect(by("m1:label:102")).toMatchObject({ kind: "label_change", data: { added: ["Clients"], removed: [] } });
    expect(by("m4:label:new")).toMatchObject({ kind: "label_change", data: { added: ["Aiden"] } });
    // The owner's own mail is attested in code, anyone else's is not.
    const attested = await s.w.q("select body->>'id' as source_id, actor from events.log where source = 'google_workspace' and body->>'id' in ($1, $2)", [`${MAIL}:m1`, `${MAIL}:m2`]);
    expect(Object.fromEntries(attested.map((r) => [r.source_id, r.actor.attestedOwner]))).toEqual({ [`${MAIL}:m1`]: false, [`${MAIL}:m2`]: true });
    // The next poll finds nothing and the scope stays live.
    await s.nextPass("gmail", "mail");
    expect((await s.events("google_workspace")).length).toBe(7);
    expect((await s.scope("gmail", "mail")).state).toBe("live");
  }), 30_000);

test("gmail: a dead history id lists mail since the last poll, then adopts the new id", () =>
  gmail("gmail-repair", async (s) => {
    await s.connect("gmail", "default");
    await s.idle("gmail", "mail");
    expect(await s.events("google_workspace")).toEqual([]);
    await s.nextPass("gmail", "mail");
    // Only mail after the connect time is news: the one that arrived in the outage, once; the older two are silent.
    await until("the repair lists the outage's mail", async () => (await s.events("google_workspace")).length === 1);
    expect((await s.events("google_workspace")).map((e) => e.id)).toEqual([`${MAIL}:r2`]);
    expect((await s.dispositions()).map((d) => d.outcome)).toEqual(["repaired"]);
    const scope = await s.scope("gmail", "mail");
    expect(scope.live).toEqual({ kind: "token", token: "300" });
    expect(scope.repaired_from).toBeNull();
  }), 30_000);

test("gmail: same input, same events as legacy", () =>
  gmail("gmail-live", async (s) => {
    await s.connect("gmail", "default");
    await s.idle("gmail", "mail");
    expect(compareMappers(golden("gmail-live"), await ported(s))).toEqual({ tables: {}, events: { missing: [], extra: [] } });
  }), 30_000);

test("gmail: a repair listing cut short exposes only the unread range", () =>
  gmail(
    "gmail-cut",
    async (s) => {
      await s.connect("gmail", "default");
      await s.idle("gmail", "mail");
      await s.nextPass("gmail", "mail");
      await until("the listing's mail is read", async () => (await s.events("google_workspace")).filter((e) => e.kind === "message").length === 4);
      const lost = (await s.dispositions()).find((d) => d.outcome === "window_expired");
      // Newest first: what was not read is older than the oldest mail the listing did read, back to its start.
      expect(lost?.detail).toEqual({ from: "2030-06-01T00:00:00Z", to: "2030-06-01T00:05:00Z" });
      expect((await s.events("core")).map((e) => e.kind)).toContain("source.resync_needed");
      // The scope keeps polling live.
      expect((await s.scope("gmail", "mail")).state).toBe("live");
      // The owner's resync reads only that stretch, silently, and closes the gap.
      await s.api.resync(s.w.ws, "gmail", "default", "mail");
      await until("the range walk ends", async () => (await s.events("core")).some((e) => e.kind === "source.resynced"));
      expect((await s.events("google_workspace")).filter((e) => e.kind === "message").length).toBe(4);
    },
    { listPages: 2 },
  ), 30_000);

async function drive(name: string, fn: (s: World) => Promise<void>, o: { bulk?: boolean } = {}) {
  const http = tape(name);
  const s = await sourceWorld({ module: "google", connection: "google_workspace", epoch: EPOCH, ...o, ctx: ctxOf(http), make: (now) => [docsSource({ now })] });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}
const LATE = String(Date.parse("2020-01-01T00:00:00Z") / 1000);
const rev = (offsetMs: number) => String((EPOCH + offsetMs) / 1000);

test("drive: changes become one event per file edit and rows, and history stays silent", () =>
  drive(
    "drive-live",
    async (s) => {
      await s.connect("docs", "default");
      await s.idle("docs", "drive");
      await until("history ends", async () => (await s.scope("docs", "drive")).state === "live" && (await s.scope("docs", "drive")).live_run === null);
      // A file shared late (old modified time) is news when the feed delivers it; trashed files and folders are no events.
      expect((await s.events("google_workspace")).map((e) => e.id).sort()).toEqual([`drive:${MAIL}:f1:${rev(3_600_000)}:${rev(3_600_000)}`, `drive:${MAIL}:late:${LATE}:${LATE}`].sort());
      const ev = (await s.events("google_workspace")).find((e) => e.id.includes(":f1:"))?.body;
      expect(ev).toMatchObject({ kind: "drive_file", resource: MAIL, object: "f1", text: "Roadmap", author: "alice@corp.test", thread: "f1", data: { file_id: "f1", account: MAIL, mime_type: "application/vnd.google-apps.document" } });
      const rows = await s.w.q("select doc_id, baseline, trashed, container, owner_email from src_docs.doc order by doc_id");
      expect(rows.map((r) => [r.doc_id, r.baseline, r.trashed])).toEqual([["f1", false, false], ["f3", false, true], ["h1", true, false], ["h2", true, false], ["late", false, false]]);
      expect(rows[0]).toMatchObject({ container: "folderA", owner_email: "owner@example.com" });
      await s.nextPass("docs", "drive");
      expect((await s.events("google_workspace")).length).toBe(2);
    },
    { bulk: true },
  ), 30_000);

test("drive: same input, same events and rows as legacy", () =>
  drive(
    "drive-live",
    async (s) => {
      await s.connect("docs", "default");
      await s.idle("docs", "drive");
      await until("history ends", async () => (await s.scope("docs", "drive")).state === "live" && (await s.scope("docs", "drive")).live_run === null);
      // Every vendor column of every row, and the event keys, equal to what the legacy feed wrote.
      const diff = compareMappers(golden("drive-live"), await ported(s, [{ name: "doc", key: ["source", "doc_id"] }]));
      expect(isEmpty(diff)).toBe(true);
      expect(diff).toEqual({ tables: {}, events: { missing: [], extra: [] } });
    },
    { bulk: true },
  ), 30_000);

test("drive: with bulk ingest off the events flow and the warehouse copy is not written", () =>
  drive("drive-live", async (s) => {
    await s.connect("docs", "default");
    await s.idle("docs", "drive");
    await until("both events", async () => (await s.events("google_workspace")).length === 2);
    expect(Number((await s.w.q("select count(*) as n from src_docs.doc"))[0].n)).toBe(0);
  }), 30_000);

test("drive: a refused changes token re-lists the files as rows, with no events, and shows the gap", () =>
  drive(
    "drive-repair",
    async (s) => {
      await s.connect("docs", "default");
      await s.idle("docs", "drive");
      await s.nextPass("docs", "drive");
      await until("the re-listed file is stored", async () => Number((await s.w.q("select count(*) as n from src_docs.doc where doc_id = 'r1'"))[0].n) === 1);
      expect(await s.events("google_workspace")).toEqual([]);
      const d = await s.dispositions();
      expect(d.map((x) => x.outcome).sort()).toEqual(["repaired", "window_expired"]);
      expect((await s.scope("docs", "drive")).live).toEqual({ kind: "token", token: "30" });
    },
    { bulk: true },
  ), 30_000);

test("docs: the relations match legacy, plus workspace_id on the tables", async () => {
  const s = await sourcesDb();
  try {
    await s.apply(docsDecl, "google");
    const got = await s.db.owner.pool.query(
      `select c.table_name, c.column_name, c.data_type, t.table_type from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where c.table_schema = 'src_docs'`,
    );
    const mine: Record<string, { type: string; columns: Record<string, string> }> = {};
    for (const r of got.rows) (mine[r.table_name] ??= { type: r.table_type, columns: {} }).columns[r.column_name] = r.data_type;
    const golden: Record<string, { type: string; columns: Record<string, string> }> = JSON.parse(readFileSync(join(import.meta.dir, "tapes", "docs-relations.legacy.json"), "utf8"));
    // Legacy's DDL run in a scratch schema is the golden; the only addition is the leading tenant column on tables.
    for (const [name, rel] of Object.entries(golden)) if (rel.type === "BASE TABLE") rel.columns.workspace_id = "uuid";
    expect(mine).toEqual(golden);
  } finally {
    await s.close();
  }
}, 30_000);

test("gmail and drive: a second replay of the same tape maps to the same pages", async () => {
  const now = () => new Date(EPOCH);
  const gmailRun = async () => JSON.stringify(await gmailSource({ now }).fetch({ account: "default", scope: "mail" }, { token: "100" }, "live", {}, ctxOf(tape("gmail-live"))));
  expect(await gmailRun()).toBe(await gmailRun());
  const driveRun = async () => JSON.stringify(await docsSource({ now }).fetch({ account: "default", scope: "drive" }, { token: "10" }, "live", {}, ctxOf(tape("drive-live"))));
  expect(await driveRun()).toBe(await driveRun());
});

test("gmail: mail to an agent's own address is that agent's event, and the owner's own mail is both", () =>
  gmail(
    "gmail-reach",
    async (s) => {
      await s.connect("gmail", "default");
      await s.idle("gmail", "mail");
      const ev = await s.events("google_workspace");
      const A = "aria@example.com";
      // x1: only the agent's event. x2: the owner's own mail is the agent's event and the mailbox's message, naming the agent.
      // x3 names no agent. x4 names an address the owner cannot send as, so it is ordinary mail. x5 is automated mail to the agent: the address is its one consumer, so it is no event at all.
      expect((await s.w.q("select body->>'id' as id from events.log where source = 'google_workspace' order by 1")).map((r) => r.id)).toEqual([`${MAIL}:x1:${A}`, `${MAIL}:x2`, `${MAIL}:x2:${A}`, `${MAIL}:x3`, `${MAIL}:x4`]);
      const by = (id: string) => ev.find((e) => (e.body as { id: string }).id === id)?.body;
      expect(by(`${MAIL}:x1:${A}`)).toMatchObject({ kind: "message", resource: `${MAIL}:${A}`, to_agent: "aria", entry: `gmail:${MAIL}:${A}`, from_owner: false, text: "Subject: Subject x1\n\nAria, please help" });
      expect(by(`${MAIL}:x2:${A}`)).toMatchObject({ to_agent: "aria", from_owner: true, text: "looping Aria in" });
      expect(by(`${MAIL}:x2`)).toMatchObject({ from_owner: true, data: { agent_address: ["aria"] } });
      expect(by(`${MAIL}:x4`)).not.toHaveProperty("to_agent");
      // The module's own fields are honoured only because google_workspace attests: the connector actor carries the owner's attestation.
      const actor = await s.w.q("select actor from events.log where body->>'id' = $1", [`${MAIL}:x2:${A}`]);
      expect(actor[0]?.actor.attestedOwner).toBe(true);
    },
    { addresses: async () => parseAddresses([{ agent: "aria", address: "Aria@Example.com" }, { agent: "pending", address: "pending@example.com" }, { agent: "bad", address: "not an address" }]) },
  ), 30_000);

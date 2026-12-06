import type { Impl } from "../../../test/fixtures/source-world.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { compareMappers, portedEvents, readGolden } from "../../../test/fixtures/compare-mappers.ts";
import { sourceWorld, tapedHttp } from "../../../test/fixtures/source-world.ts";
import { until } from "../../../test/until.ts";
import { microsoftSource, type Ctx } from "../src/source.ts";

// The connect time of every synthetic tape: its mail is dated from here, and its recorded requests carry times from here.
const EPOCH = Date.parse("2030-06-01T00:00:00Z");
const tape = (name: string) => tapedHttp(join(import.meta.dir, "tapes", `${name}.ndjson`));
const only = <C>(s: Impl<C>, scopes: string[]): Impl<C> => ({ ...s, scopes: async (a, ctx) => (await s.scopes(a, ctx)).filter((x) => scopes.includes(x.scope)) });
const ctxOf = (fetch: ReturnType<typeof tapedHttp>): Ctx => ({ http: { fetch } });

async function graph(name: string, scopes: string[] | undefined, fn: (s: Awaited<ReturnType<typeof sourceWorld>>) => Promise<void>, bulk = true) {
  const http = tape(name);
  const s = await sourceWorld({ module: "microsoft", connection: "microsoft_365", epoch: EPOCH, bulk, ctx: ctxOf(http), make: (now) => [scopes ? only(microsoftSource({ now }), scopes) : microsoftSource({ now })] });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}
const MAIL = "owner@example.com";
const hash = (...p: string[]) => new Bun.CryptoHasher("sha256").update(p.join("\0")).digest("hex").slice(0, 40);

test("microsoft: a first connect maps Inbox, Sent Items and OneDrive and posts no history", () =>
  graph("graph-live", undefined, async (s) => {
    await s.connect("microsoft", "default");
    for (const scope of ["mail:inbox", "mail:sentitems", "drive"]) await s.idle("microsoft", scope);
    await s.nextPass("microsoft", "mail:inbox");
    const ev = await s.events("microsoft_365");
    const msg = (id: string) => `msg:${hash(MAIL, id)}`;
    const file = (id: string, tag: string) => `file:${hash(MAIL, id, tag)}`;
    // A3 was removed, A4 is older than the connect time, A5 is a draft, S2 is an agent's own send.
    expect(ev.map((e) => e.id).sort()).toEqual([msg("A1"), msg("A2"), msg("S1"), file("F1", "e2"), file("F2", "c1")].sort());
    const by = (id: string) => ev.find((e) => e.id === id)?.body;
    expect(by(msg("A1"))).toMatchObject({ kind: "message", resource: MAIL, author: "bob@corp.test", text: "Body of A1", thread: "conv-A1", data: { from_owner: false, subject: "Subject A1" } });
    expect(by(msg("A2"))).toMatchObject({ data: { automated: "list", cc_only: true, category: "other" } });
    expect(by(msg("S1"))).toMatchObject({ text: "cc Aria please", data: { from_owner: true } });
    expect(by(file("F1", "e2"))).toMatchObject({ kind: "drive_file", text: "Plan.docx", data: { mime_type: "application/msword" } });
    const attested = await s.w.q("select actor from events.log where body->>'id' = $1", [msg("S1")]);
    expect(attested[0].actor.attestedOwner).toBe(false); // from_owner is data only, as legacy: Microsoft never marked it for the kernel
    expect((await s.scope("microsoft", "drive")).live).toEqual({ kind: "token", token: "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=d2" });
  }), 30_000);

test("microsoft: a lost mail delta link re-reads since the last poll, then adopts the new link", () =>
  graph("graph-mail-repair", ["mail:inbox"], async (s) => {
    await s.connect("microsoft", "default");
    await s.idle("microsoft", "mail:inbox");
    await s.nextPass("microsoft", "mail:inbox");
    await until("the re-read mail is stored", async () => (await s.events("microsoft_365")).length === 1);
    // Mail received during the outage is one event; mail older than the folder's connect time stays silent.
    expect((await s.events("microsoft_365"))[0]?.id).toBe(`msg:${hash(MAIL, "R1")}`);
    expect((await s.dispositions()).map((d) => d.outcome)).toEqual(["repaired"]);
    expect((await s.scope("microsoft", "mail:inbox")).live).toMatchObject({ kind: "token", token: expect.stringContaining("r2") });
  }), 30_000);

test("microsoft: a lost OneDrive delta link re-lists the drive for changes since the last poll", () =>
  graph("graph-drive-repair", ["drive"], async (s) => {
    await s.connect("microsoft", "default");
    await s.idle("microsoft", "drive");
    await s.nextPass("microsoft", "drive");
    await until("the re-listed change is an event", async () => (await s.events("microsoft_365")).length === 1);
    expect((await s.events("microsoft_365"))[0]?.id).toBe(`file:${hash(MAIL, "N1", "n1")}`);
    expect((await s.scope("microsoft", "drive")).live).toMatchObject({ kind: "token", token: expect.stringContaining("x2") });
  }), 30_000);

test("microsoft: with bulk ingest off only the mail Intake needs is read", () =>
  graph("graph-live", undefined, async (s) => {
    await s.connect("microsoft", "default");
    await s.idle("microsoft", "mail:inbox");
    expect(await s.scope("microsoft", "drive")).toBeUndefined();
  }, false), 30_000);

test("microsoft: same input, same events as legacy, except an agent's own send", () =>
  graph("graph-live", undefined, async (s) => {
    await s.connect("microsoft", "default");
    for (const scope of ["mail:inbox", "mail:sentitems", "drive"]) await s.idle("microsoft", scope);
    const legacy = readGolden(join(import.meta.dir, "tapes", "graph-live.legacy.json"));
    const mine = { tables: {}, events: await portedEvents(s.w.core.store.pool, s.w.ws, "microsoft_365") };
    // Legacy skipped an agent's send only when its own ledger knew the token; the port skips any Sent Items message that carries
    // the send header, as Gmail's source does (the router's echo rule covers the rest). S2 carries the header and no ledger.
    const echo = `microsoft_365:msg:${hash(MAIL, "S2")}`;
    expect(legacy.events).toContain(echo);
    expect(compareMappers({ ...legacy, events: legacy.events.filter((k) => k !== echo) }, mine)).toEqual({ tables: {}, events: { missing: [], extra: [] } });
  }), 30_000);

test("microsoft: a resync reads its window as a plain listing, page by page", async () => {
  const src = microsoftSource({ now: () => new Date(EPOCH) });
  const ctx = ctxOf(tape("graph-history"));
  const from = { since: new Date(EPOCH).toISOString(), until: new Date(EPOCH + 600_000).toISOString() };
  const first = await src.fetch({ account: "default", scope: "mail:inbox" }, from, "history", {}, ctx);
  if (!("page" in first)) throw new Error("expected a page");
  expect(first.page.done).toBe(false);
  expect(first.page.items.map((i) => i.events?.[0]?.id)).toEqual([`msg:${hash(MAIL, "H1")}`]);
  const second = await src.fetch({ account: "default", scope: "mail:inbox" }, { ...from, page: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=p2" }, "history", { email: MAIL }, ctx);
  if (!("page" in second)) throw new Error("expected a page");
  expect(second.page.done).toBe(true);
  expect(second.page.items.map((i) => i.events?.[0]?.id)).toEqual([`msg:${hash(MAIL, "H2")}`]);
});

test("microsoft: a second replay of the same tape maps to the same page", async () => {
  const run = async () => JSON.stringify(await microsoftSource({ now: () => new Date(EPOCH) }).fetch({ account: "default", scope: "mail:inbox" }, { token: `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$select=id&$filter=${encodeURIComponent(`receivedDateTime ge ${new Date(EPOCH).toISOString()}`)}` }, "live", {}, ctxOf(tape("graph-live"))));
  expect(await run()).toBe(await run());
});

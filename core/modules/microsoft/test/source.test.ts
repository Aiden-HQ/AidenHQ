import { type SourceImpl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { prune } from "../../../src/events/index.ts";
import { readGolden } from "../../../test/fixtures/compare-mappers.ts";
import { diffLegacy, EMPTY } from "../../../test/fixtures/golden.ts";
import { sourceWorld, tapedHttp, type SourceWorld } from "../../../test/fixtures/source-world.ts";
import { until } from "../../../test/until.ts";
import { microsoftSource } from "../src/source.ts";

// The connect time of every synthetic tape: its mail is dated from here, and its recorded requests carry times from here.
const AT = new Date("2030-06-01T00:00:00Z");
const MAIL = "owner@example.com";
const tape = (name: string) => join(import.meta.dir, "tapes", `${name}.ndjson`);
const only = (s: SourceImpl, scopes: string[]): SourceImpl => ({ ...s, scopes: async (a, ctx) => (await s.scopes(a, ctx)).filter((x) => scopes.includes(x.scope)) });
const hash = (...p: string[]) => new Bun.CryptoHasher("sha256").update(p.join("\0")).digest("hex").slice(0, 40);
// A Graph delta feed position, as the feed writes it: the drive's link plus its `token` page.
const deltaLink = (page: string) => `https://graph.microsoft.com/v1.0/me/drive/root/delta?token=${page}`;

async function graph(name: string, scopes: string[] | undefined, fn: (s: SourceWorld) => Promise<void>, bulk = true) {
  const s = await sourceWorld({
    module: "microsoft", connection: "microsoft_365", attests: "microsoft_365", impl: (now) => (scopes ? only(microsoftSource({ now }), scopes) : microsoftSource({ now })), http: tapedHttp(tape(name)), at: AT, pin: true, bulk, features: ["intake"],
  });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}
const log = (s: SourceWorld) => s.w.q("select body->>'id' as id, kind, body, actor from events.log where source = 'microsoft_365' order by position");
const scope = async (s: SourceWorld, name: string) => (await s.w.q("select * from core.source_scopes where scope = $1", [name]))[0];

test("microsoft: a first connect maps Inbox, Sent Items and OneDrive and posts no history", () =>
  graph("graph-live", undefined, async (s) => {
    await s.connect();
    await s.settle();
    await s.advance(2 * 60_000);
    const ev = await log(s);
    const msg = (id: string) => `msg:${hash(MAIL, id)}`;
    const file = (id: string, tag: string) => `file:${hash(MAIL, id, tag)}`;
    // A3 was removed, A4 is older than the connect time, A5 is a draft, S2 is an agent's own send.
    expect(ev.map((e) => e.id).sort()).toEqual([msg("A1"), msg("A2"), msg("S1"), file("F1", "e2"), file("F2", "c1")].sort());
    const by = (id: string) => ev.find((e) => e.id === id)?.body;
    expect(by(msg("A1"))).toMatchObject({ kind: "message", resource: MAIL, author: "bob@corp.test", text: "Body of A1", thread: "conv-A1", data: { from_owner: false, subject: "Subject A1" } });
    expect(by(msg("A2"))).toMatchObject({ data: { automated: "list", cc_only: true, category: "other" } });
    expect(by(msg("S1"))).toMatchObject({ text: "cc Aria please", data: { from_owner: true } });
    expect(by(file("F1", "e2"))).toMatchObject({ kind: "drive_file", text: "Plan.docx", data: { mime_type: "application/msword" } });
    // from_owner is data only, as legacy: Microsoft never marked it for the kernel.
    expect(ev.find((e) => e.id === msg("S1"))?.actor.attestedOwner).toBe(false);
    expect((await scope(s, "drive")).live).toEqual({ kind: "token", token: deltaLink("d2") });
  }), 30_000);

test("microsoft: same input, same events as legacy, except an agent's own send", () =>
  graph("graph-live", undefined, async (s) => {
    await s.connect();
    await s.settle();
    // The kernel's retention may run at any moment of a pass (its first tick comes with the connect): the log's events carry the
    // kernel's clock, so the pruning of a clock that stands in 2030 leaves what this pass just stored.
    await prune(s.w.core.store, s.w.ws, new Date(s.now().getTime() - 14 * 86_400_000));
    const legacy = readGolden(join(import.meta.dir, "tapes", "graph-live.legacy.json"));
    // Legacy skipped an agent's send only when its own ledger knew the token; the port skips any Sent Items message that carries
    // the send header, as Gmail's source does (the router's echo rule covers the rest). S2 carries the header and no ledger.
    const echo = `microsoft_365:msg:${hash(MAIL, "S2")}`;
    expect(legacy.events).toContain(echo);
    expect(await diffLegacy(s.impl.decl, s, { ...legacy, events: legacy.events.filter((k) => k !== echo) })).toEqual(EMPTY);
  }), 30_000);

test("microsoft: a lost mail delta link re-reads since the last poll, then adopts the new link", () =>
  graph("graph-mail-repair", ["mail:inbox"], async (s) => {
    await s.connect();
    await s.settle();
    await s.advance(2 * 60_000);
    await until("the re-read mail is stored", async () => (await log(s)).length === 1);
    // Mail received during the outage is one event; mail older than the folder's connect time stays silent.
    expect((await log(s))[0]?.id).toBe(`msg:${hash(MAIL, "R1")}`);
    expect((await s.dispositions()).map((d) => d.outcome)).toEqual(["repaired"]);
    expect((await scope(s, "mail:inbox")).live).toMatchObject({ kind: "token", token: expect.stringContaining("r2") });
  }), 30_000);

test("microsoft: a lost OneDrive delta link re-lists the drive for changes since the last poll", () =>
  graph("graph-drive-repair", ["drive"], async (s) => {
    await s.connect();
    await s.settle();
    await s.advance(2 * 60_000);
    await until("the re-listed change is an event", async () => (await log(s)).length === 1);
    expect((await log(s))[0]?.id).toBe(`file:${hash(MAIL, "N1", "n1")}`);
    expect((await scope(s, "drive")).live).toMatchObject({ kind: "token", token: expect.stringContaining("x2") });
  }), 30_000);

test("microsoft: with bulk ingest off only the mail Intake needs is read", () =>
  graph("graph-live", undefined, async (s) => {
    await s.connect();
    await s.settle();
    expect((await s.scopes()).map((r) => r.scope).sort()).toEqual(["mail:inbox", "mail:sentitems"]);
  }, false), 30_000);

test("microsoft: a resync reads its window as a plain listing, page by page", () =>
  graph("graph-history", ["mail:inbox"], async (s) => {
    const from = { since: AT.toISOString(), until: new Date(AT.getTime() + 600_000).toISOString() };
    const at = { account: "acct", scope: "mail:inbox" };
    const first = await s.impl.fetch(at, from, "history", {}, s.ctx);
    expect(first.done).toBe(false);
    expect(first.items.map((i) => i.events?.[0]?.id)).toEqual([`msg:${hash(MAIL, "H1")}`]);
    const second = await s.impl.fetch(at, { ...from, page: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=p2" }, "history", { email: MAIL }, s.ctx);
    expect(second.done).toBe(true);
    expect(second.items.map((i) => i.events?.[0]?.id)).toEqual([`msg:${hash(MAIL, "H2")}`]);
  }), 30_000);

test("microsoft: an account with no `mail` is named by its sign-in address", async () => {
  const answer = (body: unknown) => ({ status: 200, headers: {}, body: JSON.stringify(body) });
  const s = await sourceWorld({
    module: "microsoft", connection: "microsoft_365", attests: "microsoft_365", impl: (now) => microsoftSource({ now }), at: AT, pin: true,
    http: async (req) => (req.url.includes("/me?") ? answer({ mail: null, userPrincipalName: "Owner@Example.onmicrosoft.com" }) : answer({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/drive/root/delta?token=n1" })),
  });
  try {
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { token: deltaLink("n0") }, "live", {}, s.ctx);
    expect(page.state?.set).toEqual({ email: "owner@example.onmicrosoft.com" });
  } finally {
    await s.close();
  }
}, 30_000);

test("microsoft: a OneDrive-only connection polls no Outlook folder", () =>
  graph("graph-no-mail", undefined, async (s) => {
    await s.connect();
    await s.settle();
    expect((await s.scopes()).map((r) => r.scope)).toEqual(["drive"]);
  }), 30_000);

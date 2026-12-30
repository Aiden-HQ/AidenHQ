import { SEND_HEADER, type SourceImpl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prune } from "../../../src/events/index.ts";
import { expectedMicrosoft } from "../../../test/fixtures/expected-microsoft.ts";
import { checkExpected } from "../../../test/fixtures/source-suite.ts";
import { sourceWorld, tapedHttp, type SourceWorld } from "../../../test/fixtures/source-world.ts";
import { until } from "../../../test/until.ts";
import { microsoftSource } from "../src/source.ts";

// The connect time of every synthetic tape: its mail is dated from here, and its recorded requests carry times from here.
const AT = new Date("2030-06-01T00:00:00Z");
const MAIL = "owner@example.com";
const tape = (name: string) => join(import.meta.dir, "tapes", `${name}.ndjson`);
const only = (s: SourceImpl, scopes: string[]): SourceImpl => ({ ...s, scopes: async (a, ctx, preserve) => (await s.scopes(a, ctx, preserve)).filter((x) => scopes.includes(x.scope)) });
// The recorded tapes read no Day 0 window; the Day 0 declaration is checked on its own below.
const noDay0 = (s: SourceImpl): SourceImpl => ({ ...s, scopes: async (a, ctx, preserve) => (await s.scopes(a, ctx, preserve)).map((x) => ({ ...x, historyDays: 0 })) });
const hash = (...p: string[]) => new Bun.CryptoHasher("sha256").update(p.join("\0")).digest("hex").slice(0, 40);
// A Graph delta feed position, as the feed writes it: the drive's link plus its `token` page.
const deltaLink = (page: string) => `https://graph.microsoft.com/v1.0/me/drive/root/delta?token=${page}`;

async function graph(name: string, scopes: string[] | undefined, fn: (s: SourceWorld) => Promise<void>, bulk = true, day0 = false) {
  const s = await sourceWorld({
    module: "microsoft", connection: "microsoft_365", attests: "microsoft_365", impl: (now) => (day0 ? (x: SourceImpl) => x : noDay0)(scopes ? only(microsoftSource({ now }), scopes) : microsoftSource({ now })), http: tapedHttp(tape(name)), at: AT, pin: true, bulk, features: ["intake"],
  });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}
const log = (s: SourceWorld) => s.w.q("select body->>'id' as id, kind, body, actor from events.log where source = 'microsoft_365' order by position");
const scope = async (s: SourceWorld, name: string) => (await s.w.q("select * from core.source_scopes where scope = $1", [name]))[0];

test("microsoft: a first connect announces the last 7 days of Outlook mail as Day 0 recovered, and reads no OneDrive history", () =>
  graph("graph-day0", ["mail:inbox"], async (s) => {
    await s.connect();
    await s.settle();
    // The window is the connect time less 7 days: D1 (5 days old) is announced; the listing itself excludes what is older.
    expect((await log(s)).map((e) => [e.id, e.body.recovered, e.body.day0])).toEqual([[`msg:${hash(MAIL, "D1")}`, true, true]]);
  }, true, true), 30_000);

test("microsoft: OneDrive declares no history window", async () => {
  const declared = await microsoftSource({ now: () => AT }).scopes("acct", { tools: { call: async () => ({ kind: "ok", result: {} }) } } as never);
  expect(declared.find((d) => d.scope === "drive")?.historyDays).toBe(0);
});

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
    // A message in Sent Items is the owner's: the kernel attests it from the top-level from_owner.
    expect(ev.find((e) => e.id === msg("S1"))?.actor.attestedOwner).toBe(true);
    expect((await scope(s, "drive")).live).toEqual({ kind: "token", token: deltaLink("d2") });
  }), 30_000);

test("microsoft: a Sent Items copy of an agent's outlook_send is skipped, and a repeat changes nothing", () =>
  graph("graph-live", undefined, async (s) => {
    // S2 in the tape is Sent Items mail carrying the header that outlook_send stamps.
    const recorded = readFileSync(tape("graph-live"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { key: string; res: { body: string } });
    const s2 = JSON.parse(recorded.find((r) => r.key.includes("/me/messages/S2?"))!.res.body) as { internetMessageHeaders: { name: string }[] };
    expect(s2.internetMessageHeaders.map((h) => h.name)).toContain(SEND_HEADER);
    await s.connect();
    await s.settle();
    // The kernel's retention may run at any moment of a pass (its first tick comes with the connect): the log's events carry the
    // kernel's clock, so the pruning of a clock that stands in 2030 leaves what this pass just stored.
    await prune(s.w.core.store, s.w.ws, new Date(s.now().getTime() - 14 * 86_400_000));
    await checkExpected(s, expectedMicrosoft);
    const before = await s.events();
    await s.advance(5 * 60_000);
    expect(await s.events()).toEqual(before);
  }), 30_000);

test("microsoft: a lost mail delta link restarts from now and the recovery walk announces the mail since its coverage, once", () =>
  graph("graph-mail-repair", ["mail:inbox"], async (s) => {
    await s.connect();
    await s.settle();
    await s.advance(2 * 60_000);
    // The owed window starts one overlap (10 minutes) before the connect time and ends when the walk claimed it: the two messages in
    // it are announced as recovered, the one older than that stays silent.
    await until("the recovery walk announces the window's mail", async () => (await log(s)).length === 2);
    expect((await log(s)).map((e) => e.id).sort()).toEqual([`msg:${hash(MAIL, "R1")}`, `msg:${hash(MAIL, "R2")}`].sort());
    expect((await log(s)).every((e) => e.body.recovered === true)).toBe(true);
    expect((await s.dispositions()).map((d) => d.outcome)).toEqual(["repaired", "resynced"]);
    const row = await scope(s, "mail:inbox");
    expect(row.live).toMatchObject({ kind: "token", token: expect.stringContaining("r2") });
    expect(row.state).toBe("live");
    expect(row.owed_from).toBeNull();
    expect(row.resync).toBeNull();
  }), 60_000);

test("microsoft: a lost OneDrive delta link restarts from now and the recovery walk announces the files changed since its coverage", () =>
  graph("graph-drive-repair", ["drive"], async (s) => {
    await s.connect();
    await s.settle();
    await s.advance(2 * 60_000);
    // The files are announced before the walk's last commit, which records it as resynced.
    await until("the recovery walk announces the window's files and ends", async () => (await log(s)).length === 2 && (await scope(s, "drive")).resync === null);
    // The walk lists the drive and keeps the files modified inside the owed window; the one modified a day before stays silent.
    expect((await log(s)).map((e) => e.id).sort()).toEqual([`file:${hash(MAIL, "N1", "n1")}`, `file:${hash(MAIL, "N2", "n2")}`].sort());
    expect((await log(s)).every((e) => e.body.recovered === true)).toBe(true);
    expect((await s.dispositions()).map((d) => d.outcome)).toEqual(["repaired", "resynced"]);
    const row = await scope(s, "drive");
    expect(row.live).toMatchObject({ kind: "token", token: expect.stringContaining("x2") });
    expect(row.state).toBe("live");
    expect(row.owed_from).toBeNull();
    expect(row.resync).toBeNull();
  }), 60_000);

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

test("microsoft: a throttled read waits the HTTP date Graph names, and a dropped delta link restarts the walk", async () => {
  const answers = [
    { status: 429, headers: { "Retry-After": "Sat, 01 Jun 2030 00:00:30 GMT" }, body: JSON.stringify({ error: { code: "TooManyRequests", message: "slow down" } }) },
    { status: 410, headers: {}, body: JSON.stringify({ error: { code: "syncStateNotFound", message: "gone" } }) },
  ];
  const impl = microsoftSource({ now: () => AT });
  const ctx = { http: { fetch: async () => answers.shift()! } } as never;
  const read = () => impl.fetch({ account: "acct", scope: "drive" }, { token: deltaLink("n0") }, "live", { email: MAIL }, ctx);
  await expect(read()).rejects.toMatchObject({ name: "Error", message: "Graph throttled the read", retryAfterMs: 30_000 });
  await expect(read()).rejects.toThrow("Graph dropped the delta link");
});

test("microsoft: a OneDrive-only connection polls no Outlook folder", () =>
  graph("graph-no-mail", undefined, async (s) => {
    await s.connect();
    await s.settle();
    expect((await s.scopes()).map((r) => r.scope)).toEqual(["drive"]);
  }), 30_000);

// A history walk against a hand-written Graph: `routes` maps a URL fragment to its answer.
async function history(routes: [string, unknown][], scope: string, from: { since: string; until: string }, fn: (urls: string[], page: Awaited<ReturnType<SourceImpl["fetch"]>>) => void) {
  const urls: string[] = [];
  const s = await sourceWorld({
    module: "microsoft", connection: "microsoft_365", attests: "microsoft_365", impl: (now) => microsoftSource({ now }), at: AT, pin: true,
    http: async (req) => {
      urls.push(decodeURIComponent(req.url));
      const hit = req.url.includes("/me?") ? { mail: MAIL } : routes.find(([k]) => decodeURIComponent(req.url).includes(k))?.[1];
      return { status: hit ? 200 : 404, headers: {}, body: JSON.stringify(hit ?? {}) };
    },
  });
  try {
    fn(urls, await s.impl.fetch({ account: "acct", scope }, from, "history", {}, s.ctx));
  } finally {
    await s.close();
  }
}
const WIN = { since: "2030-06-01T00:00:00.000Z", until: "2030-06-02T00:00:00.000Z" };
const msgOf = (id: string, sent: string, received: string) => ({ id, sentDateTime: sent, receivedDateTime: received, subject: id, conversationId: `c-${id}`, from: { emailAddress: { address: MAIL } }, toRecipients: [], uniqueBody: { content: "hi" } });

test("microsoft: Sent Items are listed and classified by sent time, and carry the owner flag at the top level", () =>
  history(
    [
      ["/mailFolders/sentitems/messages?", { value: [{ id: "IN" }, { id: "OUT" }, { id: "DEL" }, { id: "OBO" }] }],
      // A delegate's send shows in the folder but is not the owner's own words.
      ["/me/messages/DEL", { ...msgOf("DEL", "2030-06-01T10:00:00Z", "2030-06-01T10:00:01Z"), from: { emailAddress: { address: "boss@example.com" } } }],
      // On the mailbox's behalf: `from` is the mailbox, `sender` the delegate who sent it.
      ["/me/messages/OBO", { ...msgOf("OBO", "2030-06-01T11:00:00Z", "2030-06-01T11:00:01Z"), sender: { emailAddress: { address: "delegate@example.com" } } }],
      // Sent inside the window, received after it (the delivery lagged): in by sent time.
      ["/me/messages/IN", { ...msgOf("IN", "2030-06-01T23:59:00Z", "2030-06-02T00:01:00Z"), toRecipients: [{ emailAddress: { address: "Bob@Corp.test" } }], ccRecipients: [{ emailAddress: { address: "carol@corp.test" } }], bccRecipients: [{ emailAddress: { address: "bob@corp.test" } }, { emailAddress: { address: "Dan@Corp.test" } }] }],
      // Sent before the window, received inside it: out by sent time.
      ["/me/messages/OUT", msgOf("OUT", "2030-05-31T23:59:00Z", "2030-06-01T00:01:00Z")],
    ],
    "mail:sentitems", WIN,
    (urls, page) => {
      expect(urls.some((u) => u.includes("sentDateTime ge 2030-06-01T00:00:00.000Z and sentDateTime lt 2030-06-02T00:00:00.000Z"))).toBe(true);
      expect(page.done).toBe(true);
      expect(page.items.map((i) => i.events?.[0]?.id).sort()).toEqual([`msg:${hash(MAIL, "DEL")}`, `msg:${hash(MAIL, "IN")}`, `msg:${hash(MAIL, "OBO")}`].sort());
      const byId = (id: string) => page.items.find((i) => i.events?.[0]?.id === `msg:${hash(MAIL, id)}`);
      expect(byId("IN")?.events?.[0]).toMatchObject({ from_owner: true, parties: ["bob@corp.test", "carol@corp.test", "dan@corp.test"] });
      expect(byId("OBO")?.events?.[0]).not.toHaveProperty("parties");
      expect(byId("DEL")?.events?.[0]?.from_owner).toBeUndefined();
      expect(byId("OBO")?.events?.[0]?.from_owner).toBeUndefined();
      expect(byId("IN")?.at).toBe("2030-06-01T23:59:00.000Z");
    },
  ), 30_000);

test("microsoft: a OneDrive history read keeps both window bounds and stamps files with their modification time", () => {
  const file = (id: string, at: string) => ({ id, name: `${id}.docx`, file: { mimeType: "x" }, lastModifiedDateTime: at, eTag: `e-${id}` });
  return history(
    [["/me/drive/root/delta", { value: [file("IN", "2030-06-01T12:00:00Z"), file("NEW", "2030-06-02T00:00:00Z"), file("OLD", "2030-05-31T12:00:00Z")] }]],
    "drive", WIN,
    (_u, page) => {
      expect(page.done).toBe(true);
      expect(page.items.map((i) => i.events?.[0]?.id)).toEqual([`file:${hash(MAIL, "IN", "e-IN")}`]);
      expect(page.items[0]?.at).toBe("2030-06-01T12:00:00.000Z");
    },
  );
}, 30_000);


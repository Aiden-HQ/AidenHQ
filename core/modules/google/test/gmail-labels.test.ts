import { expect, test } from "bun:test";
import { CursorInvalid } from "@aidenhq/core-sdk";
import { sourceWorld, type SourceWorld } from "../../../test/fixtures/source-world.ts";
import { until } from "../../../test/until.ts";
import { parseAddresses } from "../src/mail-map.ts";
import { gmailSource, type Deps } from "../src/source.ts";
import { FakeGmail } from "./fake-gmail.ts";

// Gmail's label crossings and repair, against a scripted mailbox: a thread crossing in or out of a label a consumer declared
// is one event; the repair reads every page and the same label sets.
const AT = new Date("2030-06-01T00:00:00Z");
// These flows pin labels, routing and recorded traffic, not the first-connect window (gmail-day0.test.ts).
const noDay0 = (s: ReturnType<typeof gmailSource>): ReturnType<typeof gmailSource> => ({ ...s, decl: { ...s.decl, historyDays: 0 } });
const MAIL = "owner@example.com";

async function mailbox(gm: FakeGmail, fn: (s: SourceWorld, d: { names: string[] }) => Promise<void>, o: Partial<Deps> = {}) {
  const d = { names: ["Aiden"] };
  const s = await sourceWorld({ module: "google", connection: "google_workspace", attests: "google_workspace", impl: (now) => noDay0(gmailSource({ now, labels: async () => d.names, ...o })), http: gm.http, at: AT, pin: true });
  try {
    await fn(s, d);
  } finally {
    await s.close();
  }
}
const log = (s: SourceWorld) => s.w.q("select body->>'id' as id, kind, body from events.log where source = 'google_workspace' order by position");
const crossings = async (s: SourceWorld) => (await log(s)).filter((e) => e.kind.startsWith("label_")).map((e) => `${e.body.thread}${e.kind === "label_added" ? "+" : "-"}`);
const scope = async (s: SourceWorld) => (await s.w.q("select * from core.source_scopes where scope = 'mail'"))[0];
const poll = async (s: SourceWorld) => s.advance(60_000);

test("first connect announces every labelled thread once, however many, and later polls add nothing", async () => {
  const gm = new FakeGmail();
  for (let i = 0; i < 1500; i++) gm.seed(`m${i}`, `t${i}`, ["INBOX", "Label_A"]);
  gm.seed("x1", "tx", ["INBOX", "Label_B"]);
  await mailbox(gm, async (s) => {
    await s.connect();
    await s.settle();
    const ev = await log(s);
    expect(ev.filter((e) => e.kind === "label_added")).toHaveLength(1500);
    expect(ev[0]?.body).toMatchObject({ kind: "label_added", object: `${MAIL}:${ev[0]?.body.thread}`, labels: ["Aiden"], data: { label: "Aiden" } });
    expect(ev[0]?.id).toBe(`${MAIL}:${ev[0]?.body.thread}:label:Label_A:+:200`);
    await poll(s);
    expect((await log(s)).length).toBe(1500);
  });
}, 60_000);

test("a thread crossing in and out is one event each time, however many of its messages change", async () => {
  const gm = new FakeGmail();
  await mailbox(gm, async (s) => {
    await s.connect();
    await s.settle();
    gm.arrive("a1", "t1");
    gm.arrive("a2", "t1");
    gm.addLabel("a1", "Label_A");
    await poll(s);
    expect(await crossings(s)).toEqual(["t1+"]);
    // A second message gains the label: the thread already holds it.
    gm.addLabel("a2", "Label_A");
    await poll(s);
    expect(await crossings(s)).toEqual(["t1+"]);
    // One message loses it: the thread still holds it. The last loses it: out.
    gm.removeLabel("a1", "Label_A");
    await poll(s);
    expect(await crossings(s)).toEqual(["t1+"]);
    gm.removeLabel("a2", "Label_A");
    await poll(s);
    expect(await crossings(s)).toEqual(["t1+", "t1-"]);
    // In again: a third receipt with its own id.
    gm.addLabel("a1", "Label_A");
    await poll(s);
    expect(await crossings(s)).toEqual(["t1+", "t1-", "t1+"]);
    const ids = (await log(s)).filter((e) => e.kind.startsWith("label_")).map((e) => e.id);
    expect(new Set(ids).size).toBe(3);
  });
}, 60_000);

test("labels nobody declared emit nothing, and one declared later is read in full", async () => {
  const gm = new FakeGmail();
  gm.seed("c1", "tc", ["INBOX", "Label_B"]);
  await mailbox(gm, async (s, d) => {
    d.names = [];
    await s.connect();
    await s.settle();
    gm.arrive("n1", "tn");
    gm.addLabel("n1", "Label_B");
    await poll(s);
    expect(await crossings(s)).toEqual([]);
    expect(gm.seen.some((r) => r.startsWith("/threads"))).toBe(false);
    d.names = ["Clients"];
    await poll(s);
    expect((await crossings(s)).sort()).toEqual(["tc+", "tn+"]);
  });
}, 60_000);

test("a trashed last message takes the thread out, and mail restored from the trash is ingested", async () => {
  const gm = new FakeGmail();
  await mailbox(gm, async (s) => {
    await s.connect();
    await s.settle();
    gm.arrive("b1", "tb", ["INBOX", "Label_A"]);
    await poll(s);
    expect(await crossings(s)).toEqual(["tb+"]);
    gm.addLabel("b1", "TRASH");
    await poll(s);
    expect(await crossings(s)).toEqual(["tb+", "tb-"]);
    const before = (await log(s)).filter((e) => e.kind === "message").length;
    gm.removeLabel("b1", "TRASH");
    await poll(s);
    expect(await crossings(s)).toEqual(["tb+", "tb-", "tb+"]);
    // The restored mail is ingested as new, once.
    expect((await log(s)).filter((e) => e.kind === "message").length).toBe(before + 1);
  });
}, 60_000);

test("a dead history id: the repair reads every page, finds labels changed in the gap, and loses nothing", async () => {
  const gm = new FakeGmail();
  gm.seed("o1", "t1", ["INBOX", "Label_A"]);
  gm.seed("o2", "t2", ["INBOX", "Label_A"]);
  // 5,100 trashed messages in the gap: more than the old 5,000 cap, none an event.
  await mailbox(gm, async (s) => {
    await s.connect();
    await s.settle();
    expect(await crossings(s)).toEqual(["t1+", "t2+"]);
    gm.removeLabel("o1", "Label_A");
    gm.seed("o3", "t3", ["INBOX", "Label_A"]);
    for (let i = 0; i < 5100; i++) gm.seed(`g${i}`, `tg${i}`, ["TRASH"]);
    gm.expire();
    await poll(s);
    // The recovery walk reads the gap's mail; its end leaves the labels unsynced, and the next live polls read their sets again.
    await until("the repair ends", async () => (await crossings(s)).length === 4 || (await poll(s), false), 55_000);
    expect((await crossings(s)).sort()).toEqual(["t1+", "t1-", "t2+", "t3+"].sort());
    expect((await s.dispositions()).map((d) => d.outcome)).not.toContain("window_expired");
    expect((await s.w.q("select 1 from events.log where kind = 'source.resync_needed'")).length).toBe(0);
    expect((await scope(s)).state).toBe("live");
  });
}, 90_000);

test("a scope the old seed covered fills its label sets without announcing, and announces what changes after", async () => {
  const gm = new FakeGmail();
  gm.seed("s1", "ts", ["INBOX", "Label_A"]);
  await mailbox(gm, async (s, d) => {
    d.names = [];
    await s.connect();
    await s.settle();
    await s.w.q("update core.source_scopes set module_state = module_state || '{\"seeded\": true}'::jsonb where scope = 'mail'");
    d.names = ["Aiden"];
    // Labelled after the last poll, before the upgraded one: History delivers it, so it is announced, not absorbed.
    gm.arrive("s2", "tp");
    gm.addLabel("s2", "Label_A");
    // A plain reply on a thread that already held the label is not a label change: the thread stays in the set.
    gm.arrive("s3", "ts");
    await poll(s);
    expect(await crossings(s)).toEqual(["tp+"]);
    expect((await scope(s)).module_state).not.toHaveProperty("seeded");
    gm.removeLabel("s1", "Label_A");
    await poll(s);
    expect(await crossings(s)).toEqual(["tp+", "ts-"]);
  });
}, 60_000);

test("a history read (resync, recovery) hands mail to an agent address as the live walk does", async () => {
  const gm = new FakeGmail();
  gm.seed("h1", "th", ["INBOX"], "aria@example.com");
  await mailbox(
    gm,
    async (s) => {
      const page = await s.impl.fetch({ account: "acct", scope: "mail" }, { since: "2030-05-01T00:00:00Z", until: "2030-07-01T00:00:00Z" }, "history", { email: MAIL }, s.ctx);
      const ids = page.items.flatMap((i) => i.events ?? []).map((e) => e.id);
      expect(ids).toEqual([`${MAIL}:h1:aria@example.com`]);
      expect(page.state?.set).toHaveProperty("starts");
    },
    { addresses: async () => parseAddresses([{ agent: "aria", address: "aria@example.com" }]) },
  );
}, 60_000);

test("mail to an agent address filed as Updates stays dropped", async () => {
  const gm = new FakeGmail();
  gm.seed("u1", "tu", ["INBOX", "CATEGORY_UPDATES"], "aria@example.com");
  await mailbox(
    gm,
    async (s) => {
      const page = await s.impl.fetch({ account: "acct", scope: "mail" }, { since: "2030-05-01T00:00:00Z", until: "2030-07-01T00:00:00Z" }, "history", { email: MAIL }, s.ctx);
      expect(page.items).toEqual([]);
    },
    { addresses: async () => parseAddresses([{ agent: "aria", address: "aria@example.com" }]) },
  );
}, 60_000);

test("a label declared again after it was dropped is read in full", async () => {
  const gm = new FakeGmail();
  gm.seed("d1", "td", ["INBOX", "Label_A"]);
  await mailbox(gm, async (s, d) => {
    await s.connect();
    await s.settle();
    expect(await crossings(s)).toEqual(["td+"]);
    d.names = [];
    await poll(s);
    gm.seed("d2", "te", ["INBOX", "Label_A"]);
    gm.arrive("d3", "tq");
    await poll(s);
    d.names = ["Aiden"];
    await poll(s);
    expect((await crossings(s)).sort()).toEqual(["td+", "te+"]);
    // The thread held all along is not announced again, whatever History did meanwhile.
  });
}, 60_000);

test("a listing cursor saved before the upgrade (`<n>|<token>`) is read as its Gmail token", async () => {
  const gm = new FakeGmail();
  for (let i = 0; i < 250; i++) gm.seed(`z${i}`, `tz${i}`, ["TRASH"]);
  await mailbox(gm, async (s) => {
    const page = await s.impl.fetch({ account: "acct", scope: "mail" }, { since: "2030-05-01T00:00:00Z", until: "2030-07-01T00:00:00Z", page: "12|100" }, "history", { email: MAIL }, s.ctx);
    expect(gm.seen.some((r) => r.includes("pageToken=100"))).toBe(true);
    // The old form is read as today's and the answer's own cursor is in today's form.
    expect(page.next).toMatchObject({ page: expect.stringMatching(/^m\|/) });
  });
}, 60_000);

test("mail restored from the trash is a new arrival with its own id", async () => {
  const gm = new FakeGmail();
  await mailbox(gm, async (s, d) => {
    d.names = [];
    await s.connect();
    await s.settle();
    gm.arrive("r1", "tr");
    await poll(s);
    gm.addLabel("r1", "TRASH");
    await poll(s);
    gm.removeLabel("r1", "TRASH");
    await poll(s);
    const ids = (await log(s)).filter((e) => e.kind === "message").map((e) => e.id);
    expect(ids).toEqual([`${MAIL}:r1`, expect.stringMatching(new RegExp(`^${MAIL}:r1:restored:\\d+$`))]);
  });
}, 60_000);

test("a History page token Gmail rejects, while its history id lives, restarts the walk from that id: the cursor is kept", async () => {
  const gm = new FakeGmail();
  await mailbox(gm, async (s) => {
    gm.badPage = "stale";
    const start = String(gm.head);
    gm.arrive("n1", "t1");
    const r = await s.impl.fetch({ account: "acct", scope: "mail" }, { token: start, page: "stale" }, "live", { email: MAIL }, s.ctx);
    expect(r.items.flatMap((i) => i.events ?? []).map((e) => e.id)).toContain(`${MAIL}:n1`);
  });
}, 60_000);

test("a History restart that hands back the page token Gmail refused is a dead cursor, not a loop", async () => {
  const gm = new FakeGmail();
  await mailbox(gm, async (s) => {
    gm.badPage = "stale";
    gm.historyNext = "stale";
    const walk = s.impl.fetch({ account: "acct", scope: "mail" }, { token: String(gm.head), page: "stale" }, "live", { email: MAIL }, s.ctx);
    await expect(walk).rejects.toBeInstanceOf(CursorInvalid);
  });
}, 60_000);

test("a page token Gmail rejects (400 Invalid Value) is a dead cursor, not a failed read", async () => {
  const gm = new FakeGmail();
  gm.badPage = "stale";
  await mailbox(gm, async (s) => {
    const walk = s.impl.fetch({ account: "acct", scope: "mail" }, { since: "2030-05-01T00:00:00Z", until: "2030-07-01T00:00:00Z", page: "m|stale" }, "history", { email: MAIL }, s.ctx);
    await expect(walk).rejects.toBeInstanceOf(CursorInvalid);
  });
}, 60_000);

import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { adapterGuard, argsDigest, effectLedger, sendPacer, signSendAuth, UPDATES_TABLE, updateFeed } from "../src/adapter.ts";

const dir = () => mkdtempSync(join(tmpdir(), "sdk-adapter-"));

test("the pacer holds an account to its hourly cap and one action per chat per gap, across a restart", () => {
  const path = join(dir(), "pacing.sqlite");
  let t = 1_800_000_000_000;
  const pacer = () => sendPacer(path, { capPerHour: 3, gapMs: 10_000, now: () => t });
  let p = pacer();
  expect(p.take("a")).toBeUndefined();
  expect(p.take("a")).toContain("one action per chat every 10 s");
  t += 10_000;
  expect(p.take("a")).toBeUndefined();
  expect(p.take("b")).toBeUndefined();
  expect(p.take("c")).toContain("3 an hour");
  p.close();
  p = pacer(); // a restart does not forget
  t += 20_000;
  expect(p.take("d")).toContain("3 an hour");
  t += 3_600_000;
  expect(p.take("d")).toBeUndefined();
});

test("the guard refuses a write approved for another account, and one for no account passes", async () => {
  const keys = generateKeyPairSync("ed25519");
  let current: string | undefined = "acct-1";
  const guard = adapterGuard({ workspace: "w", connection: "c", publicKey: keys.publicKey, ledger: effectLedger(join(dir(), "e.sqlite")), account: () => current });
  const args = { text: "x" };
  const token = (account?: string, effectKey = "k") => signSendAuth(keys.privateKey, { workspace: "w", writeId: "w1", effectKey, connection: "c", tool: "t", digest: argsDigest(args), exp: Date.now() + 60_000, signature: "", ...(account ? { account } : {}) });
  const send = (tok: string) => guard.send("t", { none: "a test write with no text" }, { args, meta: { "aidenhq/auth": tok } }, async () => ({ outcome: "delivered", result: 1 }));
  expect(await send(token("acct-2", "k1"))).toEqual({ outcome: "refused", why: "wrong_account" });
  expect((await send(token("acct-1", "k2"))).outcome).toBe("delivered");
  expect((await send(token(undefined, "k3"))).outcome).toBe("delivered");
  current = undefined; // signed in as nobody the adapter can name: a write bound to an account is refused
  expect(await send(token("acct-1", "k4"))).toEqual({ outcome: "refused", why: "wrong_account" });
});

test("aidenhq_status answers a write's state from the ledger by its effect key", async () => {
  const keys = generateKeyPairSync("ed25519");
  const guard = adapterGuard({ workspace: "w", connection: "c", publicKey: keys.publicKey, ledger: effectLedger(join(dir(), "e.sqlite")) });
  const args = { text: "x" };
  const tok = signSendAuth(keys.privateKey, { workspace: "w", writeId: "w1", effectKey: "k1", connection: "c", tool: "t", digest: argsDigest(args), exp: Date.now() + 60_000, signature: "" });
  await guard.send("t", { none: "a test write with no text" }, { args, meta: { "aidenhq/auth": tok } }, async () => ({ outcome: "delivered", result: { message_id: 1 } }));
  expect(guard.status({ workspace: "w", effectKey: "k1" })).toEqual({ state: "delivered", result: { message_id: 1 } });
  expect(guard.status({ workspace: "w", effectKey: "never-seen" }).state).toBe("failed");
});

test("a pacing file written before pacing was kept per account opens in place and keeps its hour", () => {
  const path = join(dir(), "pacing.sqlite");
  const old = new DatabaseSync(path);
  const t = 1_800_000_000_000;
  old.exec("create table sends (at integer not null, chat text not null)");
  old.prepare("insert into sends (at, chat) values (?, 'a')").run(t - 1_000);
  old.close();
  const p = sendPacer(path, { capPerHour: 2, gapMs: 10_000, now: () => t });
  expect(p.take("b", "acct")).toBeUndefined(); // the unnamed row counts against every account until the hour is out
  expect(p.take("c", "acct")).toContain("2 an hour");
});

test("the feed's doorbell answers the head at once when it moved, on a push, or at its timeout, and reads nothing", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(UPDATES_TABLE);
  const feed = updateFeed(db);
  expect(await feed.wait(undefined, 10_000)).toBe(0);
  feed.push({ kind: "a" });
  // A head other than the caller's answers at once (a replaced file's lower head too).
  expect(await feed.wait(0, 10_000)).toBe(1);
  expect(await feed.wait(7, 10_000)).toBe(1);
  // Parked on the current head: the next push rings it.
  const parked = feed.wait(1, 10_000);
  setTimeout(() => feed.push({ kind: "b" }), 5);
  expect(await parked).toBe(2);
  // Nothing new: the timeout answers the same head; an abort ends the wait at once.
  expect(await feed.wait(2, 20)).toBe(2);
  const stop = new AbortController();
  const aborted = feed.wait(2, 10_000, stop.signal);
  stop.abort();
  expect(await aborted).toBe(2);
  // The doorbell trimmed nothing: the feed still pages both updates.
  expect(feed.page(0, 10).updates).toHaveLength(2);
});

test("a doorbell rung by a push that rolled back keeps waiting for a committed one", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(UPDATES_TABLE);
  const feed = updateFeed(db);
  let answered: number | undefined;
  const parked = feed.wait(0, 10_000).then((h) => (answered = h));
  db.exec("begin");
  feed.push({ kind: "rolled back" });
  db.exec("rollback");
  // The ring the rolled-back push queued has run: the wait is still parked.
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  expect(answered).toBeUndefined();
  feed.push({ kind: "kept" });
  expect(await parked).toBe(1);
  expect(feed.page(0, 10).updates).toEqual([expect.objectContaining({ kind: "kept" })]);
});

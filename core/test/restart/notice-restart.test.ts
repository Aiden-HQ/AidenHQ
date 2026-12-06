import { afterEach, expect, test } from "bun:test";
import { append } from "../../src/events/index.ts";
import { until } from "../until.ts";
import { gate, type Gate } from "./kill.ts";

// An owner notice across a kernel kill: each channel try is a system write keyed by notice, channel and try, so a
// restart re-files the same write and never tries a second channel for an uncertain first.

let g: Gate | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
});

async function setup() {
  const x = await gate();
  await x.db.owner.pool.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 't', 'send_b', 'write')", [x.ws]);
  await x.db.owner.pool.query(`insert into core.settings (workspace_id, key, value) values ($1, 'channels', '["t", "t2"]')`, [x.ws]);
  return x;
}
const notice = (x: Gate, text: string) =>
  x.db.store.tx((tx) => append(tx, x.ws, { source: "test", sourceId: `n:${text}`, kind: "notice.owner", actor: { kind: "system" }, body: { notice: "alert", text } }));
const noticeIn = (x: Gate, states: string[]) =>
  until(`a notice in ${states.join(" or ")}`, async () => (await x.q("select * from core.notices where state = any($1)", [states]))[0], 30_000);

test("a notice survives a kernel kill mid-delivery", async () => {
  g = await setup();
  const release = await g.hold("w:after-vendor:send");
  const first = await g.start({ NOTICES: "1", WS: g.ws });
  await notice(g, "Prod is down.");
  await g.marker("in:w:after-vendor:send");
  await g.kill(first);
  await release();
  const second = await g.start({ NOTICES: "1", WS: g.ws });
  // With no status from the vendor, the try that may have sent is unknown, and the notice ends there.
  const n = await noticeIn(g, ["unknown", "delivered"]);
  expect([n.state, n.channel, await g.vendorCalls()]).toEqual(["unknown", "t", 1]);
  expect(await g.q("select 1 from core.writes where tool = 'send_b'")).toEqual([]);
  await g.stop(second);
}, 60_000);

test("a notice killed before its first try is sent once after restart", async () => {
  g = await setup();
  // The kernel dies before it claims the notice: the claim waits on this latch.
  await g.db.owner.pool.query(`create function public.before_notice() returns trigger language plpgsql as $$ begin
      perform pg_advisory_lock(hashtext('latch:w:before-notice')); perform pg_advisory_unlock(hashtext('latch:w:before-notice')); return new; end $$;
    create trigger before_notice before update on core.notices for each row when (old.attempts = 0 and old.at = 0 and old.channel is null) execute function public.before_notice()`);
  const release = await g.hold("w:before-notice");
  const first = await g.start({ NOTICES: "1", WS: g.ws });
  await notice(g, "Disk is full.");
  await g.waitingOn("w:before-notice");
  await g.kill(first);
  await release();
  await g.db.owner.pool.query("drop trigger before_notice on core.notices");
  await g.start({ NOTICES: "1", WS: g.ws });
  const n = await noticeIn(g, ["delivered", "unknown"]);
  expect([n.state, n.channel, await g.vendorCalls()]).toEqual(["delivered", "t", 1]);
}, 60_000);

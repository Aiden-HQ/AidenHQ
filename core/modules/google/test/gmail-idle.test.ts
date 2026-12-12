import { expect, test } from "bun:test";
import { sourceWorld } from "../../../test/fixtures/source-world.ts";
import { gmailSource, idleEveryMs } from "../src/source.ts";
import { FakeGmail } from "./fake-gmail.ts";

const AT = new Date("2030-06-01T00:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

test("the mailbox is read every 20 seconds while mail moves, and less often the longer it sits idle", () => {
  expect([0, 9 * MIN].map(idleEveryMs)).toEqual([undefined, undefined]);
  expect([10 * MIN, HOUR, 2 * HOUR - 1].map(idleEveryMs)).toEqual([60_000, 60_000, 60_000]);
  expect([2 * HOUR, 30 * HOUR].map(idleEveryMs)).toEqual([120_000, 120_000]);
});

test("a quiet mailbox is polled at the idle step, and the poll that finds mail returns to 20 seconds", async () => {
  const gm = new FakeGmail();
  const s = await sourceWorld({ module: "google", connection: "google_workspace", attests: "google_workspace", impl: (now) => gmailSource({ now }), http: gm.http, at: AT, pin: true });
  const wait = async () => {
    const [row] = (await s.scopes()).filter((x) => x.scope === "mail");
    return new Date(String(row?.next_at)).getTime() - s.now().getTime();
  };
  try {
    await s.connect();
    await s.settle();
    expect(await wait()).toBeLessThanOrEqual(20_000);
    await s.advance(3 * HOUR);
    expect(await wait()).toBeGreaterThan(100_000);
    gm.arrive("m1", "t1");
    await s.advance(2 * MIN + 1000);
    expect(await wait()).toBeLessThanOrEqual(20_000);
    expect((await s.events()).some((e) => e.source_id === "owner@example.com:m1")).toBe(true);
  } finally {
    await s.close();
  }
}, 30_000);

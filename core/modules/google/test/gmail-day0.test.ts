import { expect, test } from "bun:test";
import { sourceWorld } from "../../../test/fixtures/source-world.ts";
import { gmailSource } from "../src/source.ts";
import { FakeGmail } from "./fake-gmail.ts";

// Day 0 for mail: a first connect reads the window before activation back, announcing it as recovered, as the legacy Intake did.
const AT = new Date("2030-06-01T00:00:00Z");
const DAY = 86_400_000;

test("a first Gmail connect announces a 5-day-old message as Day 0 recovered, and leaves a 10-day-old one", async () => {
  const gm = new FakeGmail();
  gm.at = AT.getTime() - 10 * DAY;
  gm.seed("ancient", "t0");
  gm.at = AT.getTime() - 5 * DAY;
  gm.seed("five", "t1");
  const s = await sourceWorld({ module: "google", connection: "google_workspace", attests: "google_workspace", impl: (now) => gmailSource({ now }), http: gm.http, at: AT, pin: true });
  try {
    await s.connect();
    await s.settle();
    const ev = await s.w.q("select body->>'id' as id, body->>'day0' as day0, body->>'recovered' as recovered from events.log where source = 'google_workspace' and kind = 'message' order by position");
    expect(ev).toEqual([{ id: "owner@example.com:five", day0: "true", recovered: "true" }]);
  } finally {
    await s.close();
  }
}, 30_000);

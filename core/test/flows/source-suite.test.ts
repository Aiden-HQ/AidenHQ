import type { Item, SourceImpl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { checkExpected, sourceSuite, withWorld, type Expected, type SourceScenario } from "../fixtures/source-suite.ts";
import { testDecl } from "../fixtures/source-world.ts";

// The suite every source meets, proved on a one-table source whose vendor answers `chat` rows: a scenario that connects, lets
// a vendor change land and passes twice leaves exactly the rows and events written down for it, and the check fails on a
// changed row, a missing row, an extra table or event, or a table left unnamed.
const T0 = new Date("2026-12-06T12:00:00Z");
const at = (m: number) => new Date(T0.getTime() + m * 60_000).toISOString();

const vendor = () => {
  const messages: Item[] = [{ at: at(1), table: "message", row: { channel_id: "c1", ts: "1", user_id: "u1", text: "hello", sent_at: at(1), deleted: false } }];
  return {
    messages,
    answer: (): unknown => undefined,
    // After the first pass: a second message, and the first one edited.
    changed() {
      messages.push({ at: at(3), table: "message", row: { channel_id: "c1", ts: "2", user_id: "u2", text: "again", sent_at: at(3), deleted: false } });
    },
  };
};

// Every pass re-reads the whole vendor (a token cursor that never moves), so a repeat must find nothing new.
const impl =
  (v: ReturnType<typeof vendor>) =>
  (): SourceImpl => ({
    decl: testDecl({ name: "test", cursor: "token", views: [], reads: {} }),
    scopes: async () => [{ scope: "c1", retire: "keep", requiredBy: ["intake"] }],
    start: async () => ({ kind: "token", token: "all" }),
    fetch: async () => ({ items: v.messages, done: true, next: { kind: "token", token: "all" } }),
  });

const expected: Expected = {
  rows: {
    message: {
      n: 2,
      has: [
        { channel_id: "c1", ts: "1", user_id: "u1", text: "hello", sent_at: at(1), deleted: false },
        { channel_id: "c1", ts: "2", user_id: "u2", text: "again", sent_at: at(3), deleted: false },
      ],
    },
  },
  empty: ["users"],
  events: ["test:message:c1/1", "test:message:c1/2"],
};

const shared = { module: "test", connection: "test", at: T0 };
const scenario = (v: ReturnType<typeof vendor>): SourceScenario<ReturnType<typeof vendor>> => ({
  ...shared,
  impl: impl(v),
  vendor: () => v,
  async play(w, vd) {
    await w.connect();
    await w.settle();
    vd.changed();
    await w.advance(5 * 60_000);
  },
});

const shown = vendor();
sourceSuite({ ...scenario(shown), expected });

// The same played world against expectations with one thing wrong each: every one is refused.
const wrong: [string, Expected][] = [
  ["a row that differs", { ...expected, rows: { message: { n: 2, has: [{ channel_id: "c1", ts: "1", text: "hullo" }] } } }],
  ["a row that is not there", { ...expected, rows: { message: { n: 2, has: [{ channel_id: "c1", ts: "9" }] } } }],
  ["a count that is off", { ...expected, rows: { message: { n: 3, has: [] } } }],
  ["a table the scenario fills, named empty", { ...expected, rows: {}, empty: ["message", "users"] }],
  ["a declared table not named", { ...expected, empty: [] }],
  ["an event not raised", { ...expected, events: [...expected.events, "test:message:c1/3"] }],
  ["an event raised and not listed", { ...expected, events: [] }],
];
test("the suite refuses what is wrong with the expectations", () => {
  const v = vendor();
  return withWorld(scenario(v), async (w, vd) => {
    await scenario(v).play(w, vd);
    await checkExpected(w, expected);
    for (const [name, bad] of wrong) {
      await expect(checkExpected(w, bad), name).rejects.toThrow();
    }
  });
});

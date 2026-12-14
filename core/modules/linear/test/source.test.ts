import { expect, test } from "bun:test";
import { linear as expected } from "../../../test/fixtures/expected-linear.ts";
import { sourceSuite, withWorld, type SourceSuite } from "../../../test/fixtures/source-suite.ts";

import { linear } from "../src/source.ts";
import { linearVendor, T0 } from "./vendor.ts";

const MIN = 60_000;
const suite: SourceSuite<ReturnType<typeof linearVendor>> = {
  module: "linear",
  connection: "linear",
  impl: linear,
  vendor: () => linearVendor(),
  at: T0,
  async play(w, v) {
    await w.connect();
    await w.settle();
    v.changed();
    await w.advance(60 * MIN);
    await w.advance(5 * MIN);
  },
  expected,
};

sourceSuite(suite);

test("with bulk ingest off, only what Intake and the people matching need is kept, and its events still flow", () =>
  withWorld(suite, async (w, v) => {
    await suite.play(w, v);
    expect((await w.rows("issue")).length).toBe(4);
    expect((await w.rows("users")).length).toBe(2);
    expect(await w.rows("project")).toEqual([]);
    expect(await w.rows("cycle")).toEqual([]);
    expect((await w.events()).map((e) => `linear:${String(e.source_id)}`).sort()).toEqual(expected.events);
  }, { bulk: false }), 120_000);

test("a rejected page token restarts the walk with no gap or duplicate", () => {
  let rejected = false;
  return withWorld(
    suite,
    async (w, v) => {
      await suite.play(w, v);
      expect(rejected).toBe(true);
      expect((await w.rows("issue")).length).toBe(4);
      expect((await w.events()).map((e) => `linear:${String(e.source_id)}`).sort()).toEqual(expected.events);
    },
    {
      wrap: (vendor) => (tool, args) => {
        if (tool === "list_issues" && args.cursor !== undefined && !rejected) {
          rejected = true;
          throw new Error("Invalid cursor: expired");
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);

test("a page too large for one read is asked again smaller", () => {
  let refused = 0;
  return withWorld(
    suite,
    async (w, v) => {
      await suite.play(w, v);
      expect(refused).toBeGreaterThan(0);
      expect((await w.rows("issue")).length).toBe(4);
    },
    {
      wrap: (vendor) => (tool, args) => {
        if (tool === "list_issues" && Number(args.limit) > 25) {
          refused++;
          throw new Error("oversized: linear.list_issues answered 2000000 bytes, too many for one read");
        }
        return vendor(tool, args);
      },
    },
  );
}, 120_000);

test("a recovery walk offers the same events a live read does, for the kernel to publish or keep silent", async () => {
  const vendor = linearVendor(100);
  vendor.changed();
  const host = { tools: { call: async (_c: string, tool: string, args: Record<string, unknown>) => ({ kind: "ok", result: vendor.answer(tool, args) }) }, host: async () => ({ rows: [] }) } as never;
  const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
  const impl = linear(() => new Date(iso(60 * MIN)));
  const scope = { scope: "issues", account: "a" } as never;
  const history = await impl.fetch(scope, { since: iso(6 * MIN), until: iso(60 * MIN) }, "history", {}, host);
  const kinds = (p: { items: { events?: { kind: string }[] | undefined }[] }) => new Set(p.items.flatMap((i) => i.events ?? []).map((e) => e.kind));
  expect(kinds(history)).toEqual(new Set(["issue_assigned", "comment"]));
  const live = await impl.fetch(scope, { since: iso(-120 * MIN) }, "live", {}, host);
  expect(kinds(live)).toEqual(new Set(["issue_assigned", "comment"]));
});

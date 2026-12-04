import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SourceStore, type Pass } from "../src/source-store.ts";

// SourceStore.run against a fake pool: what one ingest pass writes to src_meta.ingest_run.
const rows = () => {
  const written: Record<string, unknown>[] = [];
  const pool = { query: async (_text: string, values: unknown[]) => (written.push({ total: values[6], fetched: values[7], finished: values[8], error: values[4] }), { rows: [] }) };
  return { store: new SourceStore("src_x", pool as unknown as pg.Pool), written };
};

test("run: a pass that stops early records the counters it measured with finished false", async () => {
  const { store, written } = rows();
  await store.run("x", "scope", async (pass: Pass) => {
    pass.total = 10;
    pass.fetched = 4;
    pass.finished = false;
    return 3;
  });
  assert.deepEqual(written, [{ total: 10, fetched: 4, finished: false, error: null }]);
});

test("run: a pass that ran to its end records finished true, and a failure keeps its counters null", async () => {
  const { store, written } = rows();
  await store.run("x", "scope", async (pass: Pass) => {
    pass.total = 10;
    pass.fetched = 10;
    pass.finished = true;
    return 1;
  });
  assert.deepEqual(written, [{ total: 10, fetched: 10, finished: true, error: null }]);

  await assert.rejects(
    store.run("x", "scope", async (pass: Pass) => {
      pass.total = 10;
      pass.fetched = 2;
      pass.finished = true;
      throw new Error("down");
    }),
    /down/,
  );
  assert.deepEqual(written[1], { total: null, fetched: null, finished: true, error: "down" });
});

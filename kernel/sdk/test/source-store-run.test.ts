import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SourceStore, type Pass } from "../src/source-store.ts";

// SourceStore.run against a fake pool: what one ingest pass writes to src_meta.ingest_run.
const rows = () => {
  const written: { text: string; values: unknown[] }[] = [];
  const pool = { query: async (text: string, values: unknown[]) => (written.push({ text: String(text), values }), { rows: [] }) };
  return { store: new SourceStore("src_x", pool as unknown as pg.Pool), written };
};

const pass = ({ text, values }: { text: string; values: unknown[] }) => ({ total: values[6], fetched: values[7], finished: values[8], error: values[4], status: /status/.test(text) ? "gap" : null });

test("run: a pass that stops early records the counters it measured with finished false", async () => {
  const { store, written } = rows();
  await store.run("x", "scope", async (pass: Pass) => {
    pass.total = 10;
    pass.fetched = 4;
    pass.finished = false;
    return 3;
  });
  assert.deepEqual(written.map(pass), [{ total: 10, fetched: 4, finished: false, error: null, status: null }]);
});

test("run: a pass that ran to its end records finished true, and a failure keeps its counters null", async () => {
  const { store, written } = rows();
  await store.run("x", "scope", async (pass: Pass) => {
    pass.total = 10;
    pass.fetched = 10;
    pass.finished = true;
    return 1;
  });
  assert.deepEqual(written.map(pass), [{ total: 10, fetched: 10, finished: true, error: null, status: null }]);

  await assert.rejects(
    store.run("x", "scope", async (pass: Pass) => {
      pass.total = 10;
      pass.fetched = 2;
      pass.finished = true;
      throw new Error("down");
    }),
    /down/,
  );
  assert.deepEqual(pass(written[1]!), { total: null, fetched: null, finished: true, error: "down", status: null });
});

test("gap: writes one marker row with its why in detail, and a normal run after it writes the status-NULL recovery row", async () => {
  const { store, written } = rows();
  await store.gap("google_workspace", "account:acme@example.com", "Drive rejected the changes page token (400)");
  assert.equal(written.length, 1);
  assert.match(written[0]!.text, /\(source, scope, started_at, rows, error, status, detail\)/);
  assert.match(written[0]!.text, /'gap'/);
  assert.deepEqual(written[0]!.values, ["google_workspace", "account:acme@example.com", "Drive rejected the changes page token (400)"]);

  await store.run("google_workspace", "account:acme@example.com", async (p: Pass) => {
    p.finished = true;
    return 1;
  });
  assert.equal(written.length, 2);
  assert.doesNotMatch(written[1]!.text, /status/);
  assert.deepEqual(pass(written[1]!), { total: null, fetched: null, finished: true, error: null, status: null });
});

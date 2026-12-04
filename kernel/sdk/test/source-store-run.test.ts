import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SourceStore, type Pass } from "../src/source-store.ts";

// SourceStore.run against a fake pool: what one ingest pass writes to src_meta.ingest_run.
type Query = { text: string; values: unknown[] };
const fake = (query: (text: string, values: unknown[]) => Promise<unknown>) => new SourceStore("src_x", { query } as unknown as pg.Pool);
const rows = (before: (text: string) => unknown = () => undefined) => {
  const written: Query[] = [];
  const store = fake(async (text, values) => {
    before(text);
    written.push({ text: String(text), values });
    return { rows: [] };
  });
  return { store, written };
};

const pass = ({ text, values }: Query) => ({ total: values[6], fetched: values[7], finished: values[8], error: values[4], status: /status/.test(text) ? "gap" : null });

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

test("run: a pass that ran to its end records total, fetched and finished true, and a failure keeps its counters null", async () => {
  const { store, written } = rows();
  await store.run("x", "scope", async (pass: Pass) => {
    pass.total = 10;
    pass.fetched = 10;
    pass.finished = true;
    return 1;
  });
  assert.deepEqual(written.map(pass), [{ total: 10, fetched: 10, finished: true, error: null, status: null }]);
  assert.match(written[0]!.text, /\(source, scope, started_at, rows, error, commit, total, fetched, finished\)/);
  assert.equal(written[0]!.values.length, 9);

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

// A warehouse the provisioner has not migrated yet: the first statement naming `column` is rejected as that column missing.
const missing = (column: string) => (text: string) => {
  if (text.includes(column)) throw Object.assign(new Error(`column "${column}" does not exist`), { code: "42703" });
};

test("run: an ingest_run insert rejected on finished retries without it, keeping total and fetched", async () => {
  const { store, written } = rows(missing("finished"));
  assert.equal(await store.run("x", "scope", async (pass: Pass) => (pass.total = 10, pass.fetched = 7, pass.finished = true, 2)), 2);
  assert.equal(written.length, 1);
  assert.match(written[0]!.text, /\(source, scope, started_at, rows, error, commit, total, fetched\)/);
  assert.doesNotMatch(written[0]!.text, /finished/);
  assert.deepEqual(written[0]!.values.slice(0, 2), ["x", "scope"]);
  assert.deepEqual(pass(written[0]!), { total: 10, fetched: 7, finished: undefined, error: null, status: null });
});

test("run: a warehouse missing every newer column falls back to the core columns and keeps the row", async () => {
  const newer = ["finished", "total", "fetched"];
  const checks = newer.map(missing);
  const { store, written } = rows((text) => checks.forEach((f) => f(text)));
  await store.run("x", "scope", async (pass: Pass) => (pass.total = 10, pass.fetched = 4, 1));
  assert.equal(written.length, 1);
  assert.match(written[0]!.text, /\(source, scope, started_at, rows, error, commit\) VALUES/);
  assert.deepEqual(written[0]!.values.slice(0, 2), ["x", "scope"]);
  assert.equal(written[0]!.values[3], 1);
  assert.equal(written[0]!.values[4], null);
  assert.equal(written[0]!.values.length, 6);
});

test("run: a non-42703 ingest_run insert error still throws when the pass succeeded", async () => {
  const store = fake(async (text) => {
    if (String(text).startsWith("INSERT INTO src_meta.ingest_run")) throw new Error("warehouse down");
    return { rows: [] };
  });
  await assert.rejects(store.run("src_x", "all", async () => 3), /warehouse down/);
});

test("run: a non-42703 ingest_run insert error never masks the pass's own error", async () => {
  const warning = console.warn, warnings: string[] = [];
  console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
  try {
    const store = fake(async (text) => {
      if (String(text).startsWith("INSERT INTO src_meta.ingest_run")) throw new Error("warehouse down");
      return { rows: [] };
    });
    await assert.rejects(store.run("src_x", "all", async () => { throw new Error("vendor 502"); }), /vendor 502/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /src_x\/all: warehouse down/);
  } finally {
    console.warn = warning;
  }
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

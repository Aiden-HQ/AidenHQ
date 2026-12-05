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

// A pass writes a start row first and its finish row last; `finishes` drops the start row so the assertions below read the
// finish row's own values the way they did before start markers existed.
const finishes = (written: Query[]) => written.filter((q) => !/status|detail/.test(q.text));
const pass = ({ text, values }: Query) => ({ total: values[6], fetched: values[7], finished: values[8], error: values[4], status: /status/.test(text) ? "gap" : null });

test("run: the start row is written before the pass runs, as a marker that is not a completed pass", async () => {
  const { store, written } = rows();
  let seenAtStart: Query[] = [];
  await store.run("x", "scope", async (p: Pass) => (seenAtStart = [...written], p.finished = true, 1));
  // The pass saw the start row already written: status 'running', no error and no finished flag, so no reader reads it as a pass.
  assert.equal(seenAtStart.length, 1);
  assert.match(seenAtStart[0]!.text, /\(source, scope, started_at, rows, error, status\) VALUES/);
  assert.deepEqual(seenAtStart[0]!.values.slice(0, 2), ["x", "scope"]);
  assert.equal(seenAtStart[0]!.values[3], "running");
  assert.equal(seenAtStart[0]!.values.length, 4);
  // Its finish row follows, and is the only row a reader counts as a pass.
  assert.equal(written.length, 2);
  assert.deepEqual(finishes(written).map(pass), [{ total: null, fetched: null, finished: true, error: null, status: null }]);
});

test("run: a start row that cannot be written is logged, and the pass and its finish row still happen", async () => {
  const warning = console.warn, warnings: string[] = [];
  console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
  try {
    const written: Query[] = [];
    const store = fake(async (text, values) => {
      if (/status/.test(String(text))) throw new Error("marker table down");
      written.push({ text: String(text), values });
      return { rows: [] };
    });
    assert.equal(await store.run("src_x", "all", async (p: Pass) => (p.finished = true, 3)), 3);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /start row not written for src_x\/all: marker table down/);
    assert.equal(written.length, 1);
    assert.deepEqual(pass(written[0]!), { total: null, fetched: null, finished: true, error: null, status: null });
  } finally {
    console.warn = warning;
  }
});

test("run: a pass that stops early records the counters it measured with finished false", async () => {
  const { store, written } = rows();
  await store.run("x", "scope", async (pass: Pass) => {
    pass.total = 10;
    pass.fetched = 4;
    pass.finished = false;
    return 3;
  });
  assert.deepEqual(finishes(written).map(pass), [{ total: 10, fetched: 4, finished: false, error: null, status: null }]);
});

test("run: a pass that ran to its end records total, fetched and finished true, and a failure keeps its counters null", async () => {
  const { store, written } = rows();
  await store.run("x", "scope", async (pass: Pass) => {
    pass.total = 10;
    pass.fetched = 10;
    pass.finished = true;
    return 1;
  });
  assert.deepEqual(finishes(written).map(pass), [{ total: 10, fetched: 10, finished: true, error: null, status: null }]);
  assert.match(finishes(written)[0]!.text, /\(source, scope, started_at, rows, error, commit, total, fetched, finished\)/);
  assert.equal(finishes(written)[0]!.values.length, 9);

  await assert.rejects(
    store.run("x", "scope", async (pass: Pass) => {
      pass.total = 10;
      pass.fetched = 2;
      pass.finished = true;
      throw new Error("down");
    }),
    /down/,
  );
  assert.deepEqual(pass(finishes(written)[1]!), { total: null, fetched: null, finished: true, error: "down", status: null });
});

// A warehouse the provisioner has not migrated yet: the first statement naming `column` is rejected as that column missing.
const missing = (column: string) => (text: string) => {
  if (text.includes(column)) throw Object.assign(new Error(`column "${column}" does not exist`), { code: "42703" });
};

test("run: an ingest_run insert rejected on finished retries without it, keeping total and fetched", async () => {
  const { store, written } = rows(missing("finished"));
  assert.equal(await store.run("x", "scope", async (pass: Pass) => (pass.total = 10, pass.fetched = 7, pass.finished = true, 2)), 2);
  assert.equal(finishes(written).length, 1);
  assert.match(finishes(written)[0]!.text, /\(source, scope, started_at, rows, error, commit, total, fetched\)/);
  assert.doesNotMatch(finishes(written)[0]!.text, /finished/);
  assert.deepEqual(finishes(written)[0]!.values.slice(0, 2), ["x", "scope"]);
  assert.deepEqual(pass(finishes(written)[0]!), { total: 10, fetched: 7, finished: undefined, error: null, status: null });
});

test("run: a warehouse missing every newer column falls back to the core columns and keeps the row", async () => {
  const newer = ["finished", "total", "fetched"];
  const checks = newer.map(missing);
  const { store, written } = rows((text) => checks.forEach((f) => f(text)));
  await store.run("x", "scope", async (pass: Pass) => (pass.total = 10, pass.fetched = 4, 1));
  assert.equal(finishes(written).length, 1);
  assert.match(finishes(written)[0]!.text, /\(source, scope, started_at, rows, error, commit\) VALUES/);
  assert.deepEqual(finishes(written)[0]!.values.slice(0, 2), ["x", "scope"]);
  assert.equal(finishes(written)[0]!.values[3], 1);
  assert.equal(finishes(written)[0]!.values[4], null);
  assert.equal(finishes(written)[0]!.values.length, 6);
});

test("run: a non-42703 ingest_run insert error still throws when the pass succeeded", async () => {
  const store = fake(async (text) => {
    if (String(text).startsWith("INSERT INTO src_meta.ingest_run") && !/status/.test(String(text))) throw new Error("warehouse down");
    return { rows: [] };
  });
  await assert.rejects(store.run("src_x", "all", async () => 3), /warehouse down/);
});

test("run: a non-42703 ingest_run insert error never masks the pass's own error", async () => {
  const warning = console.warn, warnings: string[] = [];
  console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
  try {
    const store = fake(async (text) => {
      if (String(text).startsWith("INSERT INTO src_meta.ingest_run") && !/status/.test(String(text))) throw new Error("warehouse down");
      return { rows: [] };
    });
    await assert.rejects(store.run("src_x", "all", async () => { throw new Error("vendor 502"); }), /vendor 502/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /src_x\/all: warehouse down/);
  } finally {
    console.warn = warning;
  }
});

test("run: a pass past its deadline is recorded as failed with its source, scope and elapsed time, and the error is rethrown", async () => {
  const { store, written } = rows();
  const started = Date.now();
  await assert.rejects(store.run("src_x", "scope", () => new Promise<number>(() => undefined), { deadlineMs: 20 }), (err: Error) => {
    // The elapsed time is rounded to whole seconds (a busy worker may resume the timer late), so only its shape is fixed.
    assert.match(err.message, /^ingest pass src_x\/scope ran past its 0 s deadline \(\d+ s elapsed\); ended as failed$/);
    return true;
  });
  // The deadline, not the pass, wrote the finish row: a failure with NULL counters, and it names the pass that was abandoned.
  const finish = finishes(written).at(-1)!;
  assert.equal(written.length, 2);
  assert.match(String(finish.values[4]), /^ingest pass src_x\/scope ran past its 0 s deadline \(\d+ s elapsed\); ended as failed$/);
  assert.deepEqual(finish.values.slice(0, 2), ["src_x", "scope"]);
  assert.deepEqual(finish.values.slice(6), [null, null, false]);
  assert.ok(Date.now() - started < 1_000, "ended at its deadline rather than waiting for the pass");
});

test("run: a pass that rejects after its deadline has already fired cannot crash the writer as an unhandled rejection", async () => {
  // ignore: the assertion is that nothing reaches `process`'s unhandledRejection, which node:test would fail the run on
  const warnings = console.warn; let late = 0;
  console.warn = () => undefined;
  try {
    const store = fake(async () => ({ rows: [] }));
    await assert.rejects(store.run("src_x", "all", () => new Promise<number>((_, reject) => setTimeout(() => reject(new Error("late")), 40)), { deadlineMs: 10 }));
    await new Promise((r) => setTimeout(r, 80));
    late++;
    assert.equal(late, 1);
  } finally {
    console.warn = warnings;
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
  // The gap, then the pass's start marker, then its normal (status-NULL) recovery row.
  assert.equal(written.length, 3);
  assert.match(written[1]!.text, /\(source, scope, started_at, rows, error, status\)/);
  assert.doesNotMatch(finishes(written)[0]!.text, /status/);
  assert.deepEqual(pass(finishes(written)[0]!), { total: null, fetched: null, finished: true, error: null, status: null });
});

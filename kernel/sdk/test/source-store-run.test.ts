import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SourceStore, type Pass } from "../src/source-store.ts";

// SourceStore.run against a fake pool: what one ingest pass writes to src_meta.ingest_run.
type Query = { text: string; values: unknown[] };
// The fake pool hands out a client per checkout whose query is the fake's; `released` records what `release` was called with
// (an error means the connection is destroyed, the way `pg` removes it instead of pooling it).
const fake = (query: (text: string, values: unknown[]) => Promise<unknown>, released: unknown[] = []) =>
  new SourceStore("src_x", {
    query,
    connect: async () => ({ query, release: (err?: unknown) => void released.push(err) }),
  } as unknown as pg.Pool);
const rows = (before: (text: string) => unknown = () => undefined) => {
  const written: Query[] = [];
  const store = fake(async (text, values) => {
    before(text);
    written.push({ text: String(text), values });
    return { rows: [] };
  });
  return { store, written };
};

// A pass writes a start row first and its finish row last; `finishes` drops the start marker so the assertions below read the
// pass rows' own values.
const finishes = (written: Query[]) => written
  .filter((q) => !/\(source, scope, started_at, rows, error, status\) VALUES/.test(q.text) && !/status, detail/.test(q.text))
  // A finish row's new trailing `detail` is shown, the column list kept to what the assertions below name.
  .map((q) => ({ text: q.text.replace(", finished, detail) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", ", finished) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)"), values: q.values.slice(0, 9) }));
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

test("run: a pass that declares no finished value records finished NULL, not false", async () => {
  const { store, written } = rows();
  // A dormant pass: it ran and wrote nothing, but neither completed the scope nor was cut short, so it declares no `finished`.
  await store.run("x", "scope", async () => 0);
  assert.deepEqual(finishes(written).map(pass), [{ total: null, fetched: null, finished: null, error: null, status: null }]);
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

test("run: the widest finish row carries the pass's cut detail, and the 42703 fallback still lands it without the column", async () => {
  const { store, written } = rows();
  await store.run("x", "scope", async (pass: Pass) => {
    pass.total = 558;
    pass.fetched = 558;
    pass.finished = false;
    pass.detail = "the rate reserve ended this pass";
    return 1;
  });
  const widest = written.filter((q) => /commit/.test(q.text)).at(-1)!;
  assert.match(widest!.text, /\(source, scope, started_at, rows, error, commit, total, fetched, finished, detail\)/);
  assert.equal(widest!.values.length, 10);
  assert.equal(widest!.values[9], "the rate reserve ended this pass");
  // A warehouse provisioned before `detail`: the widest statement is rejected and the row still lands on the next one.
  const older = rows(missing("detail"));
  await older.store.run("x", "scope", async (pass: Pass) => {
    pass.total = 10;
    pass.fetched = 4;
    pass.finished = false;
    pass.detail = "the pass hit its time budget";
    return 1;
  });
  const landed = older.written.filter((q) => /commit/.test(q.text));
  assert.equal(landed.length, 1);
  assert.doesNotMatch(landed[0]!.text, /detail/);
  assert.deepEqual(landed[0]!.values.slice(5), [null, 10, 4, false]);
});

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
  // The deadline, not the pass, wrote the finish row: a failure with NULL counters and no declared `finished` (it did not
  // complete or cut short on its own), and it names the pass that was abandoned.
  const finish = finishes(written).at(-1)!;
  assert.equal(written.length, 2);
  assert.match(String(finish.values[4]), /^ingest pass src_x\/scope ran past its 0 s deadline \(\d+ s elapsed\); ended as failed$/);
  assert.deepEqual(finish.values.slice(0, 2), ["src_x", "scope"]);
  assert.deepEqual(finish.values.slice(6), [null, null, null]);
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

test("run: a start row whose warehouse call never answers is abandoned at a client-side bound, its connection destroyed, and the pass still runs and finishes", async () => {
  const written: Query[] = [];
  const released: unknown[] = [];
  // The first client's connection stopped answering: its statement never settles. A later checkout (the finish row) is healthy,
  // as the pool gives it a different connection once the wedged one is destroyed.
  let checkouts = 0;
  const store = new SourceStore("src_x", {
    query: async () => ({ rows: [] }),
    connect: async () => {
      const wedged = checkouts++ === 0;
      const query = async (text: string, values: unknown[]) => {
        if (wedged) return new Promise(() => undefined);
        written.push({ text: String(text), values });
        return { rows: [] };
      };
      return { query, release: (err?: unknown) => void released.push(err) };
    },
  } as unknown as pg.Pool);
  const warnings = console.warn; const said: string[] = [];
  console.warn = (...a: unknown[]) => void said.push(a.join(" "));
  try {
    // The pass's first two writes are its start row on the wedged client; the finish row then takes a healthy one.
    assert.equal(await store.run("src_x", "all", async (p: Pass) => (p.finished = true, 2), { deadlineMs: 40 }), 2);
  } finally {
    console.warn = warnings;
  }
  assert.equal(written.length, 1, "the finish row was written on a healthy connection");
  assert.deepEqual(pass(written[0]!), { total: null, fetched: null, finished: true, error: null, status: null });
  assert.equal(released.length, 2);
  assert.ok(released[0] instanceof Error, "the unanswered start row's connection was destroyed, not returned to the pool");
  assert.equal(released[1], undefined, "the healthy finish row's connection was returned");
  assert.match(said.join("\n"), /start row not written for src_x\/all: ingest_run start row for src_x\/all had no answer within/);
});

test("run: a finish row that answers slower than the old 10 s bound does not report a successful pass as failed", async () => {
  // The finish row's bound sits above the pool's statement timeout, unlike the start marker's 10 s: a warehouse merely slow to
  // take the row must not turn a pass that did its work into a failure.
  const written: Query[] = [];
  const store = fake(async (text, values) => {
    written.push({ text: String(text), values });
    if (!/status/.test(String(text))) await new Promise((r) => setTimeout(r, 110));
    return { rows: [] };
  });
  assert.equal(await store.run("src_x", "all", async (p: Pass) => (p.finished = true, 2)), 2);
  assert.deepEqual(pass(finishes(written)[0]!), { total: null, fetched: null, finished: true, error: null, status: null });
});

test("gap: an insert that did not land resolves false, so the caller keeps its gap open without a throw", async () => {
  // The warehouse is gone: the marker insert rejects, but the marker is best effort and never throws into the feed's poll.
  const store = fake(async () => Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND app-warehouse-postgres-1"), { code: "ENOTFOUND" })));
  assert.equal(await store.gap("google_workspace", "account:acme@example.com", "Drive rejected the changes page token (400)"), false);
});

test("run: a timed-out pass cannot write a stale result after its retry, because its warehouse use is fenced out", async () => {
  const written: Query[] = [];
  const store = fake(async (text, values) => {
    written.push({ text: String(text), values });
    return { rows: [] };
  });
  const stale = async () => {
    await new Promise((r) => setTimeout(r, 60));
    // What an abandoned pass's walk does next: write after the retry has already replaced its result.
    await store.pool.query("INSERT INTO src_x.t VALUES ($1)", ["stale"]);
    return 1;
  };
  await assert.rejects(store.run("src_x", "board", stale, { deadlineMs: 20 }), /ran past its 0 s deadline/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(written.filter((q) => q.text.includes("INSERT INTO src_x.t")).length, 0, "the abandoned pass's write never reached the warehouse");
  // Its own finish row still landed: the fence covers the pass's work, not the store's record of the pass.
  assert.ok(written.some((q) => /INSERT INTO src_meta.ingest_run/.test(q.text) && q.values[4] !== null));
});

test("run: the abandoned pass stopping at a fenced call does not escape as an unhandled rejection", async () => {
  // ignore: the assertion is that nothing reaches `process`'s unhandledRejection, which node:test would fail the run on
  const store = fake(async () => ({ rows: [] }));
  await assert.rejects(
    store.run("src_x", "board", async () => {
      await new Promise((r) => setTimeout(r, 50));
      // The pass's walk resumes straight into a warehouse write; at this point it is abandoned and the write throws.
      return (await store.pool.query("INSERT INTO src_x.t VALUES ($1)", ["stale"])).rowCount ?? 0;
    }, { deadlineMs: 15 }),
    /ran past its 0 s deadline/,
  );
  await new Promise((r) => setTimeout(r, 100));
});

test("run: a client checked out before the deadline is refused its next query after it, not only the checkout", async () => {
  // `upsert` holds a client across statements; the pool's checkout happened before the deadline, so fencing only `connect`
  // would let the abandoned pass write through the client it already has. The client itself is fenced too.
  const written: Query[] = [];
  let client: { query: (q: string) => Promise<unknown>; release: () => void } | undefined;
  const store = new SourceStore("src_x", {
    query: async () => ({ rows: [] }),
    connect: async () => {
      client = { query: async (q) => (written.push({ text: q, values: [] }), { rows: [] }), release: () => undefined };
      return client;
    },
  } as unknown as pg.Pool);
  await assert.rejects(
    store.run("src_x", "board", async () => {
      const c = (await store.pool.connect()) as unknown as typeof client;
      await new Promise((r) => setTimeout(r, 40));
      // The pass resumes on the client it acquired before its deadline: the write is refused.
      await assert.rejects(async () => c!.query("INSERT INTO src_x.t VALUES (1)"), /abandoned at its deadline/);
      return 1;
    }, { deadlineMs: 15 }),
    /ran past its 0 s deadline/,
  );
  assert.equal(written.filter((q) => q.text.includes("INSERT INTO src_x.t")).length, 0);
});

test("run: a pass run inside an abandoned pass is fenced too, but still records its own outcome", async () => {
  const written: Query[] = [];
  const store = fake(async (text, values) => {
    written.push({ text: String(text), values });
    return { rows: [] };
  });
  let innerDone = false;
  await assert.rejects(
    store.run("src_x", "outer", async () => {
      await new Promise((r) => setTimeout(r, 40));
      // The nested pass's own work is abandoned with its parent, so its data write is refused, and it fails.
      await assert.rejects(store.run("src_x", "inner", async () => (await store.pool.query("INSERT INTO src_x.t VALUES ($1)", ["stale"])).rowCount ?? 0), /abandoned at its deadline/);
      innerDone = true;
      return 0;
    }, { deadlineMs: 15 }),
    /ran past its 0 s deadline/,
  );
  await new Promise((r) => setTimeout(r, 60));
  // The nested pass's own start and failed-finish rows still landed; the stale data write never did.
  assert.ok(innerDone);
  assert.ok(written.some((q) => q.text.includes("status") && q.values[1] === "inner"), "the nested pass's start row landed");
  assert.ok(written.some((q) => /INSERT INTO src_meta.ingest_run/.test(q.text) && q.values[1] === "inner" && q.values[4] !== null), "the nested pass's failure row landed");
  assert.equal(written.filter((q) => q.text.includes("INSERT INTO src_x.t")).length, 0);
});

test("run: an abandoned pass's open transaction is rolled back and its client destroyed, so a retry cannot commit it", async () => {
  // `upsert` holds one client across BEGIN/statement/COMMIT. When the deadline fires between BEGIN and COMMIT, the statement is
  // refused; the retry then checks out the pool's only client again. If the abandoned transaction were still open on it, the
  // retry's COMMIT would land the abandoned pass's stale write (a `removed: true` over the retry's `removed: false`).
  const statements: string[] = [];
  let inTx = false, committedStale = false, destroyed = false;
  const shared = {
    query: async (q: unknown) => {
      const text = String((q as { text?: string })?.text ?? q).trim();
      statements.push(text.slice(0, 40));
      const up = text.toUpperCase();
      if (up === "BEGIN") inTx = true;
      if (up === "ROLLBACK") inTx = false;
      if (up === "COMMIT") {
        if (inTx && statements.some((x) => x.startsWith("UPDATE src_x.t"))) committedStale = true;
        inTx = false;
      }
      // The payload statement is where the deadline fires: it answers after the pass is already abandoned.
      if (/SELECT true AS found/.test(text)) await new Promise((r) => setTimeout(r, 60));
      return { rows: [] };
    },
    release: (err?: unknown) => {
      if (err) destroyed = true;
    },
  };
  const store = new SourceStore("src_x", {
    query: async () => ({ rows: [] }),
    connect: async () => shared,
  } as unknown as pg.Pool);
  await assert.rejects(
    store.run("src_x", "board", () => store.upsert({ name: "t", key: ["item_id"], cols: { item_id: "text", removed: "boolean" }, tracked: [] }, { item_id: "1", removed: true }, { baseline: false }), { deadlineMs: 15 }),
    /ran past its 0 s deadline/,
  );
  await new Promise((r) => setTimeout(r, 150)); // let the abandoned pass resume and reach its own error path
  // The abandoned transaction was rolled back, so nothing of it stays open...
  assert.ok(statements.includes("ROLLBACK"), `the abandoned transaction was rolled back (${statements.join(" | ")})`);
  // ...and its client was destroyed on release, never handed back to the pool with the stale transaction pending.
  assert.equal(destroyed, true, "the abandoned client was destroyed on release");
  assert.equal(committedStale, false);
});

test("run: a client a pass holds when its deadline fires is destroyed, even if its statement never settles", async () => {
  // A statement that never answers never reaches the pass's own `finally`, so its client would stay checked out for good and a
  // long-lived writer would run out of pool slots. The deadline destroys it instead.
  const released: unknown[] = [];
  const held: { query: (q: string) => Promise<unknown>; release: (e?: unknown) => void }[] = [];
  const store = new SourceStore("src_x", {
    query: async () => ({ rows: [] }),
    connect: async () => {
      // The pass's own client is the one whose statement never answers; the marker rows take their own and are released.
      const c = { query: (q: string) => (/INSERT INTO src_x.t/.test(q) ? new Promise<never>(() => undefined) : Promise.resolve({ rows: [] })), release: (e?: unknown) => void released.push(e) };
      held.push(c);
      return c;
    },
  } as unknown as pg.Pool);
  let trapped: (typeof held)[number] | undefined;
  await assert.rejects(
    store.run("src_x", "board", async () => {
      const c = (await store.pool.connect()) as unknown as (typeof held)[number];
      trapped = c;
      await c!.query("INSERT INTO src_x.t VALUES (1)"); // never settles, so the pass itself never returns
      return 1;
    }, { deadlineMs: 15 }),
    /ran past its 0 s deadline/,
  );
  // Exactly one client was destroyed: the one the pass held when its deadline fired.
  assert.equal(released.filter((e) => e instanceof Error).length, 1, "exactly the held client was destroyed at the deadline");
  assert.ok(released.some((e) => e === undefined), "the marker rows' own clients were released normally");
  // A second release from the pass's own path (if it ever resumes) must not release it again.
  const before = released.length;
  trapped!.release();
  assert.equal(released.length, before, "the destroyed client is released only once");
});

test("gap: writes one marker row with its why in detail, and a normal run after it writes the status-NULL recovery row", async () => {
  const { store, written } = rows();
  // Its result says whether the marker landed: feedHealth keeps a gap open only when it did.
  assert.equal(await store.gap("google_workspace", "account:acme@example.com", "Drive rejected the changes page token (400)"), true);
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

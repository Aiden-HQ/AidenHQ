import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SourceStore } from "../src/source-store.ts";

// A pool whose every connect-level call fails the way a fresh install without the warehouse does: the name does not resolve.
// `attempts` counts the calls that reached it, so the test proves the backoff kept them off the pool, not just quiet.
function unreachable(code = "ENOTFOUND") {
  const attempts: string[] = [];
  const fail = () => Object.assign(new Error(`getaddrinfo ${code} app-warehouse-postgres-1`), { code });
  const pool = { query: async () => (attempts.push("query"), Promise.reject(fail())), connect: async () => (attempts.push("connect"), Promise.reject(fail())), on: () => undefined };
  return { pool, attempts };
}

test("an unreachable warehouse is retried on a bounded interval, not per poll, and logs one warning", async () => {
  const warning = console.warn, info = console.info, warned: string[] = [], resumed: string[] = [];
  console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
  console.info = (...a: unknown[]) => void resumed.push(a.join(" "));
  try {
    const { pool, attempts } = unreachable();
    let at = 1_000_000;
    const store = new SourceStore("src_x", pool as unknown as pg.Pool, { now: () => at });
    // The pass still rejects (feedHealth relies on that to not advance its state), but it is not logged per poll: the store
    // said so once and paces the retry itself.
    const poll = () => store.run("gmail_feed", "me@x.com", async () => 0).catch(() => "down");

    // 20 s polls across the first minute: one attempt reaches the pool, every poll after it is short-circuited, and the
    // writer's own start/finish rows do not each log a failure.
    for (let i = 0; i < 3; i++) {
      assert.equal(await poll(), "down");
      at += 20_000;
    }
    assert.equal(attempts.length, 1);
    assert.deepEqual(warned.length, 1);
    assert.match(warned[0]!, /warehouse unreachable \(ENOTFOUND\).*source writes back off/);

    // Its interval passed: the next poll probes once (and fails again), then the polls after it stay off the pool. The
    // writer's rows are bounded client-side (10 s), so the probe's own attempt is what the pool counts.
    at += 41_000;
    assert.equal(await poll(), "down");
    assert.equal(attempts.length, 2);
    assert.equal(warned.length, 1, "a repeated probe is not warned a second time");
    at += 20_000;
    assert.equal(await poll(), "down");
    assert.equal(attempts.length, 2);

    // The polls' own cached rejections do not push the probe deadline further out: at most one interval elapses before one
    // probe runs, and the polls after it stay off the pool again.
    for (let i = 0; i < 6; i++) {
      at += 10_000;
      assert.equal(await poll(), "down");
    }
    assert.equal(attempts.length, 3);

    // A probe inside the window stays closed even while it is in flight: a slow connect does not let a second poll start one.
    let release!: () => void;
    pool.connect = async () => (attempts.push("connect"), new Promise((_, reject) => (release = () => reject(Object.assign(new Error("getaddrinfo ENOTFOUND app-warehouse-postgres-1"), { code: "ENOTFOUND" })))));
    at += 61_000;
    const slow = poll();
    await poll();
    assert.equal(attempts.length, 4);
    release();
    assert.equal(await slow, "down");

    // The warehouse comes up after at least one more failed probe (each warns no more than the first): the next probe reaches
    // it, and the writer resumes.
    let live = false;
    pool.connect = async () => (attempts.push("connect"), live ? { query: async () => ({ rows: [] }), release: () => undefined } : Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND app-warehouse-postgres-1"), { code: "ENOTFOUND" })));
    at += 61_000;
    assert.equal(await poll(), "down");
    assert.equal(warned.length, 1);
    at += 61_000;
    live = true;
    assert.equal(await store.run("gmail_feed", "me@x.com", async () => 0), 0);
    assert.equal(store.down, false);
    assert.equal(warned.length, 1);
    assert.deepEqual(resumed, ["warehouse reachable again; source writes resume"]);
  } finally {
    console.warn = warning;
    console.info = info;
  }
});

test("a callback probe that is refused extends the backoff instead of reading as a recovery", async () => {
  const warning = console.warn, info = console.info, resumed: string[] = [];
  console.warn = () => undefined;
  console.info = (...a: unknown[]) => void resumed.push(a.join(" "));
  try {
    let at = 1_000_000, refused = true;
    // pg's callback form: returns nothing, answers the callback asynchronously.
    const pool = {
      query: (_t: string, _v: unknown[], cb: (err: unknown, res?: unknown) => void) => void queueMicrotask(() => (refused ? cb(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { code: "ECONNREFUSED" })) : cb(null, { rows: [] }))),
      connect: (cb: (err: unknown, cl?: unknown) => void) => void queueMicrotask(() => (refused ? cb(Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" })) : cb(null, { query: async () => ({ rows: [] }), release: () => undefined }))),
      on: () => undefined,
    };
    const store = new SourceStore("src_x", pool as unknown as pg.Pool, { now: () => at });
    const connect = () => new Promise<unknown>((resolve) => (store.pool.connect as (cb: (err: unknown, cl?: unknown) => void) => void)((err, cl) => resolve(err ?? cl)));
    assert.match(String(await connect()), /ENOTFOUND/);
    assert.equal(store.down, true);

    // Its probe, through the callback form, is refused too: the warehouse is still down and the writer stays backed off. A
    // wrong read would log a recovery and let the next call hit the pool.
    at += 61_000;
    assert.match(String(await connect()), /ENOTFOUND/);
    assert.equal(store.down, true);
    assert.deepEqual(resumed, []);

    // Once it answers, the probe is a recovery.
    refused = false;
    at += 61_000;
    assert.ok(await connect());
    assert.equal(store.down, false);
  } finally {
    console.warn = warning;
    console.info = info;
  }
});

test("a call that began before an outage cannot clear it", async () => {
  const warning = console.warn;
  console.warn = () => undefined;
  try {
    let at = 1_000_000;
    let answer!: (r: unknown) => void;
    let first = true;
    const pool = {
      query: async () => (first ? ((first = false), new Promise((resolve) => (answer = resolve))) : Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))),
      connect: async () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })),
      on: () => undefined,
    };
    const store = new SourceStore("src_x", pool as unknown as pg.Pool, { now: () => at });
    const slow = store.scope("all"); // began healthy, still in flight
    await assert.rejects(store.scopesByPrefix("x"), /ECONNREFUSED/);
    assert.equal(store.down, true);
    // The slow query answers now: its success must not read as the warehouse returning.
    answer({ rows: [] });
    await slow;
    assert.equal(store.down, true);
    at += 61_000;
    assert.equal(store.down, false);
  } finally {
    console.warn = warning;
  }
});

test("a refused warehouse backs off the same way, and a statement-level failure still reaches the caller every time", async () => {
  const warning = console.warn;
  console.warn = () => undefined;
  try {
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { code: "ECONNREFUSED" });
    let tries = 0;
    const pool = { query: async () => (tries++, Promise.reject(refused)), connect: async () => { tries++; throw refused; }, on: () => undefined };
    let at = 1_000_000;
    const store = new SourceStore("src_x", pool as unknown as pg.Pool, { now: () => at });
    await assert.rejects(store.run("x", "scope", async () => 0), (err: { code?: string }) => (assert.equal(err.code, "ECONNREFUSED"), true));
    await assert.rejects(store.scope("all"), (err: Error) => (assert.match(err.message, /warehouse unreachable \(ECONNREFUSED\)/), true));
    assert.equal(tries, 1);
    assert.equal(store.down, true);

    // A callback caller (pg's `connect(cb)`) is answered while backed off, rather than waiting on a promise it never sees.
    await new Promise<void>((resolve, reject) => {
      (store.pool.connect as (cb: (err: Error | null) => void) => void)((err) => (err && /ECONNREFUSED/.test(err.message) ? resolve() : reject(new Error(`expected the cached refusal, got ${String(err)}`))));
    });
    at += 61_000;
    assert.equal(store.down, false);

    // A statement-level failure (the warehouse answered) is not a backoff: it surfaces every call.
    const broken = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    const healthy = { query: async () => Promise.reject(broken), connect: async () => ({ query: async () => Promise.reject(broken), release: () => undefined }), on: () => undefined };
    const s2 = new SourceStore("src_y", healthy as unknown as pg.Pool, { now: () => at });
    await assert.rejects(s2.scope("all"), broken);
    await assert.rejects(s2.scope("all"), broken);
    assert.equal(s2.down, false);
  } finally {
    console.warn = warning;
  }
});

test("a callback connect hands the caller pg's release, so a checked-out client is returned", async () => {
  const warning = console.warn;
  console.warn = () => undefined;
  try {
    let released = 0;
    const client = { query: async () => ({ rows: [] }), release: () => void released++ };
    // pg's callback form: `connect(cb)` calls `cb(null, client, release)`, and a caller uses that third argument.
    const pool = { query: async () => ({ rows: [] }), connect: (cb: (err: unknown, c?: unknown, release?: () => void) => void) => void queueMicrotask(() => cb(null, client, client.release)), on: () => undefined };
    const store = new SourceStore("src_x", pool as unknown as pg.Pool);
    await new Promise<void>((resolve, reject) => {
      (store.pool.connect as (cb: (err: unknown, c?: unknown, release?: (err?: Error) => void) => void) => void)((err, c, release) => {
        if (err) return reject(err);
        if (typeof release !== "function") return reject(new Error("the wrapper dropped pg's release callback"));
        release();
        resolve();
      });
    });
    assert.equal(released, 1, "the store fed the client back to the pool");
  } finally {
    console.warn = warning;
  }
});

test("a probe that throws synchronously frees the probe slot instead of refusing every later call", async () => {
  const warning = console.warn;
  console.warn = () => undefined;
  try {
    let at = 1_000_000, mode: "down" | "throws" | "up" = "down";
    const pool = {
      query: (): Promise<unknown> => {
        if (mode === "throws") throw new Error("ingest pass was abandoned at its deadline; its warehouse use is refused");
        return mode === "down" ? Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" })) : Promise.resolve({ rows: [] });
      },
      on: () => undefined,
    };
    const store = new SourceStore("src_x", pool as unknown as pg.Pool, { now: () => at });
    await assert.rejects(store.pool.query("select 1"), /ENOTFOUND/);
    at += 61_000;
    mode = "throws";
    assert.throws(() => store.pool.query("select 1"), /abandoned/);
    // The warehouse is back and the next call is due its probe: it reaches the pool, not the cached refusal.
    mode = "up";
    assert.deepEqual(await store.pool.query("select 1"), { rows: [] });
    assert.equal(store.down, false);
  } finally {
    console.warn = warning;
  }
});

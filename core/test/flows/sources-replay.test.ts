import type { Json } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { read } from "../../src/events/index.ts";
import { commitPage, openTape, withTape } from "../../src/sources/index.ts";
import type { Tx } from "../../src/store/index.ts";
import { sourcesDb, testDecl } from "../sources-fixture.ts";
import { until } from "../until.ts";
import { clean, readCapture, replayCapture, syntheticCapture, type ReplayReport } from "../fixtures/captured-vendor.ts";
import { compareMappers, isEmpty, tapeFetch, type Output } from "../fixtures/compare-mappers.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "ahq-tape-"));

type Req = (url: URL, o: { method: string; headers: Record<string, string>; body?: Buffer }) => Promise<{ status: number; headers: Record<string, string>; body: Buffer }>;

// A vendor behind the kernel's request: one list endpoint, paged, and a token it must never see on a tape.
function vendor() {
  const seen: string[] = [];
  const request: Req = async (url, o) => {
    seen.push(`${o.method} ${url.href}`);
    const page = Number(url.searchParams.get("page") ?? 0);
    const items = [0, 1].map((i) => ({ id: `m${page * 2 + i}`, text: `hello ${page * 2 + i}`, at: `2026-12-03T00:0${page}:0${i}Z` }));
    return { status: 200, headers: { "content-type": "application/json", "set-cookie": "s=1", etag: `"p${page}"` }, body: Buffer.from(JSON.stringify({ items, next: page < 2 ? page + 1 : null, echo: o.headers.authorization ?? null })) };
  };
  return { seen, request };
}

const Listed = z.object({ items: z.array(z.object({ id: z.string(), text: z.string(), at: z.string() })), next: z.number().nullable() });

// The mapper pair the comparator is checked with: the "legacy" side reads with `fetch`, the ported side through the
// kernel's request; both walk the same pages. `drop` and `add` break the ported side on purpose.
async function legacyMapper(fetchFn: ReturnType<typeof tapeFetch>): Promise<Output> {
  const rows: Record<string, Json>[] = [];
  for (let page: number | null = 0; page !== null; ) {
    const r = Listed.parse(await (await fetchFn(`https://vendor.test/list?page=${page}`, { headers: { authorization: "Bearer legacy-token-0123456789abcdef" } })).json());
    rows.push(...r.items.map((i) => ({ id: i.id, text: i.text, sent_at: i.at })));
    page = r.next;
  }
  return { tables: { message: { key: ["id"], rows } }, events: rows.map((r) => `demo:${String(r.id)}`) };
}
async function portedMapper(request: Req, o: { drop?: string; add?: string } = {}): Promise<Output> {
  const rows: Record<string, Json>[] = [];
  for (let page: number | null = 0; page !== null; ) {
    const res = await request(new URL(`https://vendor.test/list?page=${page}`), { method: "GET", headers: { authorization: "Bearer kernel-token-0123456789abcdef" } });
    const r = Listed.parse(JSON.parse(res.body.toString("utf8")));
    rows.push(...r.items.filter((i) => i.id !== o.drop).map((i) => ({ id: i.id, text: i.text, sent_at: i.at })));
    page = r.next;
  }
  if (o.add) rows.push({ id: o.add, text: "made up", sent_at: "2026-12-03T00:09:00Z" });
  return { tables: { message: { key: ["id"], rows } }, events: rows.map((r) => `demo:${String(r.id)}`) };
}

test("a tape replays what it recorded, keeps no credential and refuses an unrecorded request", async () => {
  const path = join(scratch(), "demo", "day.ndjson.gz");
  const v = vendor();
  const rec = openTape({ record: path });
  const recorded = await portedMapper(withTape(v.request, rec));
  rec.close();
  expect(v.seen).toHaveLength(3);
  const text = gunzipSync(readFileSync(path)).toString("utf8");
  expect(text).not.toContain("kernel-token");
  expect(text).not.toContain("set-cookie");
  expect(text.trim().split("\n")).toHaveLength(3);

  // Replayed, no request leaves, and the answers are the recorded ones, page by page.
  const play = openTape({ replay: path });
  const silent = vendor();
  const replayed = await portedMapper(withTape(silent.request, play));
  expect(silent.seen).toHaveLength(0);
  expect(isEmpty(compareMappers(recorded, replayed))).toBe(true);
  expect(play.unused()).toEqual([]);
  await expect(withTape(silent.request, play)(new URL("https://vendor.test/list?page=9"), { method: "GET", headers: {} })).rejects.toThrow("GET https://vendor.test/list?page=9");
});

test("a tape keys what changes the answer and redacts what names a credential", async () => {
  const path = join(scratch(), "t.ndjson");
  const answers: Record<string, { status: number; body: string }> = {
    "": { status: 200, body: JSON.stringify({ items: [1], access_token: "opaque-value", nested: { client_secret: "x" } }) },
    '"e1"': { status: 304, body: "" },
  };
  const request: Req = async (url, o) => {
    const a = answers[o.headers["If-None-Match"] ?? ""] ?? { status: 500, body: "" };
    const page = url.searchParams.get("page") ?? "";
    return { status: a.status, headers: { "set-cookie": `page=${page}` }, body: Buffer.from(a.status === 200 ? `${a.body.slice(0, -1)},"page":${page}}` : a.body) };
  };
  const rec = openTape({ record: path });
  const taped = withTape(request, rec);
  const u = (page: number) => new URL(`https://vendor.test/list?access_token=abcdefghijklmnopqrstuvwxyz0123&page=${page}`);
  const live = await taped(u(1), { method: "GET", headers: {} });
  // The caller sees the whole live answer; the tape keeps neither the cookie nor the credential-named values.
  expect(live.headers["set-cookie"]).toBe("page=1");
  await taped(u(2), { method: "GET", headers: {} });
  await taped(u(1), { method: "GET", headers: { "If-None-Match": '"e1"' } });
  rec.close();
  const text = readFileSync(path, "utf8");
  for (const leak of ["opaque-value", "abcdefghijklmnopqrstuvwxyz0123", "set-cookie", '"x"']) expect(text).not.toContain(leak);

  const play = withTape(request, openTape({ replay: path }));
  // Distinct pages stay distinct after masking (asked in reverse order), and a conditional request gets its own answer.
  const pageOf = (b: Buffer) => z.object({ page: z.number() }).parse(JSON.parse(b.toString("utf8"))).page;
  expect(pageOf((await play(u(2), { method: "GET", headers: {} })).body)).toBe(2);
  expect((await play(u(1), { method: "GET", headers: { "If-None-Match": '"e1"' } })).status).toBe(304);
  expect(pageOf((await play(u(1), { method: "GET", headers: {} })).body)).toBe(1);
});

test("one tape serves the legacy fetch and the kernel's request alike", async () => {
  const path = join(scratch(), "t.ndjson");
  const rec = openTape({ record: path });
  await portedMapper(withTape(vendor().request, rec));
  rec.close();
  const legacy = await legacyMapper(tapeFetch(openTape({ replay: path })));
  const ported = await portedMapper(withTape(vendor().request, openTape({ replay: path })));
  expect(compareMappers(legacy, ported)).toEqual({ tables: {}, events: { missing: [], extra: [] } });
});

test("the mapper comparison catches an omitted row", async () => {
  const path = join(scratch(), "t.ndjson");
  const rec = openTape({ record: path });
  await portedMapper(withTape(vendor().request, rec));
  rec.close();
  const legacy = await legacyMapper(tapeFetch(openTape({ replay: path })));
  const dropped = compareMappers(legacy, await portedMapper(withTape(vendor().request, openTape({ replay: path })), { drop: "m3" }));
  expect(dropped.tables.message?.missing).toEqual(['["m3"]']);
  expect(dropped.events.missing).toEqual(["demo:m3"]);
  const added = compareMappers(legacy, await portedMapper(withTape(vendor().request, openTape({ replay: path })), { add: "m9" }));
  expect(added.tables.message?.extra).toEqual(['["m9"]']);
  expect(added.events.extra).toEqual(["demo:m9"]);
  // A changed vendor column is named with both values.
  const changed = compareMappers(legacy, { ...legacy, tables: { message: { key: ["id"], rows: (legacy.tables.message?.rows ?? []).map((r) => (r.id === "m1" ? { ...r, text: "edited" } : r)) } } });
  expect(changed.tables.message?.differing).toEqual([{ key: '["m1"]', column: "text", legacy: "hello 1", ported: "edited" }]);
  // A second row under one key is named, even when the last one matches.
  const rows = legacy.tables.message?.rows ?? [];
  const doubled = compareMappers(legacy, { ...legacy, tables: { message: { key: ["id"], rows: [{ ...rows[0], text: "other" }, ...rows] } } });
  expect(doubled.tables.message?.duplicates).toEqual(['ported:["m0"]']);
});

// Two page transactions: the second waits on the first's head lock, so its rows and events can never land behind a reader
// that checkpointed between them. A subscription reading positions and an app reading `seq` both see every row.
test("late commit is seen by a checkpointed reader", async () => {
  const w = await sourcesDb();
  try {
    const decl = await w.apply(testDecl());
    await w.db.store.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'test', 'acct', now() - interval '1 hour')", [w.ws]);
    const key = { source: "test", connection: "test", account: "acct", scope: "c1" };
    const msg = (ts: string) => ({ at: new Date().toISOString(), table: "message", row: { channel_id: "c1", ts, text: `t ${ts}`, sent_at: new Date().toISOString() } });
    const commit = (tx: Tx, ts: string) => commitPage(tx, w.ws, key, { items: [msg(ts)], done: true }, { kind: "webhook" }, { decl, attests: false, writes: () => true, now: new Date() });
    const reader = { position: 0n, seq: 0n, seen: [] as string[], rows: [] as string[] };
    const catchUp = async () => {
      const r = await w.db.store.tx((tx) => read(tx, w.ws, reader.position, { limit: 100 }));
      for (const e of r.rows) {
        reader.position = e.position;
        reader.seen.push(e.sourceId);
      }
      for (const row of (await w.db.owner.pool.query("select ts, seq from src_test.message where seq > $1 order by seq", [reader.seq])).rows) {
        reader.seq = BigInt(String(row.seq));
        reader.rows.push(String(row.ts));
      }
    };
    const a = await w.db.store.pool.connect();
    const b = await w.db.store.pool.connect();
    try {
      await a.query("begin");
      await commit(a, "slow");
      await b.query("begin");
      const pid = (await b.query("select pg_backend_pid() as pid")).rows[0]?.pid;
      const late = commit(b, "fast");
      await until("the second page waits on the head lock", async () => (await w.db.owner.pool.query("select wait_event_type from pg_stat_activity where pid = $1", [pid])).rows[0]?.wait_event_type === "Lock");
      await catchUp();
      expect(reader.seen).toEqual([]);
      await a.query("commit");
      await late;
      await catchUp();
      await b.query("commit");
      await catchUp();
    } finally {
      a.release();
      b.release();
    }
    expect(reader.seen.map((id) => id.slice(id.lastIndexOf("/") + 1))).toEqual(["slow", "fast"]);
    expect(reader.rows).toEqual(["slow", "fast"]);
  } finally {
    await w.close();
  }
});

// Counts and the faults injected, never a key list (the capture is private).
const summary = (r: ReplayReport) => ({ liveSince: r.liveSince, expected: r.expected, missing: r.events.missing.length, extra: r.events.extra.length, twice: r.events.twice.length, rows: { missing: r.rows.missing.length, extra: r.rows.extra.length, baselineWrong: r.rows.baselineWrong.length, dataWrong: r.rows.dataWrong.length }, injected: r.injected, scopes: r.scopes });

test("the capture reader keeps sources, skips views and internal emitters, and names capped tables", () => {
  const dir = scratch();
  const cap = readCapture(dir, syntheticCapture(dir));
  expect(cap.capped).toEqual(["src_github.wf_job"]);
  expect(cap.events).toHaveLength(240);
  expect(cap.events.some((e) => e.connection === "intake")).toBe(false);
  expect(new Set(cap.rows.map((r) => r.rel))).toEqual(new Set(["src_slack.message"]));
  expect(cap.repeated).toEqual([]);
});

test("captured traffic replays with no gaps or duplicates", async () => {
  const dir = scratch();
  const cap = readCapture(dir, syntheticCapture(dir));
  const news = await replayCapture(cap, { faults: { late: true, deadCursor: true, deadline: true }, pageSize: 20 });
  expect(summary(news)).toMatchObject({ missing: 0, extra: 0, twice: 0, rows: { missing: 0, extra: 0, baselineWrong: 0, dataWrong: 0 } });
  expect(news.expected).toEqual({ events: 240, rows: 80 });
  // Each fault fired at least once.
  expect(Math.min(news.injected.deadCursor, news.injected.deadline, news.injected.late)).toBeGreaterThan(0);
  // From mid-capture: the half before `live_since` replays as silent history (baseline rows, no events).
  const mid = await replayCapture(cap, { faults: { deadCursor: true }, mid: true, pageSize: 20 });
  expect(clean(mid)).toBe(true);
  expect(mid.expected.events).toBeLessThan(240);
}, 240_000);

test("dead cursor mid-replay leaves no gap", async () => {
  const dir = scratch();
  const cap = readCapture(dir, syntheticCapture(dir));
  const r = await replayCapture(cap, { faults: { deadCursor: true }, pageSize: 20, seed: 11 });
  expect(r.injected.deadCursor).toBeGreaterThan(0);
  expect(summary(r)).toMatchObject({ missing: 0, extra: 0, twice: 0 });
  expect(clean(r)).toBe(true);
}, 240_000);

// The private capture (every day from 2026-12-03), run locally before the PR is marked ready: AIDENHQ_CAPTURE_DIR names it.
const PRIVATE = process.env.AIDENHQ_CAPTURE_DIR;
test.skipIf(!PRIVATE)("the private capture replays with no gaps or duplicates", async () => {
  const dir = PRIVATE ?? "";
  const days = (process.env.AIDENHQ_CAPTURE_DAYS ?? "2026-12-03,2026-12-04,2026-12-05,2026-12-06").split(",");
  const cap = readCapture(dir, days);
  console.log("capture", JSON.stringify({ days, events: cap.events.length, rows: cap.rows.length, capped: cap.capped, repeated: cap.repeated.length, reoffers: cap.reoffers.length }));
  for (const mid of [false, true]) {
    const r = await replayCapture(cap, { faults: { late: true, deadCursor: true, deadline: true }, mid, pageSize: 1000 });
    console.log("replay", JSON.stringify(summary(r)));
    expect(clean(r)).toBe(true);
  }
}, 7_200_000);

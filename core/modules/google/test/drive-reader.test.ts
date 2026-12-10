import { expect, test } from "bun:test";
import type { HttpRequest, HttpResponse } from "@aidenhq/core-sdk";
import { sourceWorld, type SourceWorld } from "../../../test/fixtures/source-world.ts";
import { until } from "../../../test/until.ts";
import { docsSource } from "../src/source.ts";

// Drive's reader and Changes feed against a scripted Drive: each member shared drive is its own corpus, a removal is checked
// with Drive before it is a tombstone, and a listing Drive calls incomplete is read again.
const AT = new Date("2030-06-01T00:00:00Z");
const MAIL = "owner@example.com";
const file = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `Doc ${id}`, mimeType: "application/vnd.google-apps.document", modifiedTime: "2030-06-01T01:00:00.000Z", version: "5", ...extra });

type Script = { drives: string[]; list: Record<string, { files: unknown[]; incomplete?: boolean }>; changes: unknown[]; left?: string[]; badToken?: string; get: Record<string, number | unknown>; listed: string[] };
let file_specific = false;
function drive(script: Script) {
  const j = (status: number, body: unknown): HttpResponse => ({ status, headers: {}, body: JSON.stringify(body) });
  return async (req: HttpRequest): Promise<HttpResponse> => {
    const u = new URL(req.url);
    const p = u.pathname.replace("/drive/v3", "");
    if (p === "/changes/startPageToken") return j(200, { startPageToken: "10" });
    if (p === "/about") return j(200, { user: { emailAddress: MAIL } });
    if (p === "/drives") return j(200, { drives: script.drives.map((id) => ({ id })) });
    if (p === "/files") {
      const corpus = u.searchParams.get("corpora") === "drive" ? u.searchParams.get("driveId")! : "user";
      script.listed.push(corpus);
      if (script.badToken && u.searchParams.get("pageToken") === script.badToken) return j(400, { error: { code: 400, message: "Invalid Value", errors: [{ reason: "invalid" }] } });
      if (script.left?.includes(corpus)) return j(404, { error: { code: 404, message: "Shared drive not found", errors: [{ reason: "notFound" }] } });
      const l = script.list[corpus] ?? { files: [] };
      return j(200, { files: l.files, ...(l.incomplete ? { incompleteSearch: true } : {}) });
    }
    if (p === "/changes") return j(200, { changes: script.changes.splice(0), newStartPageToken: "11" });
    const one = /^\/files\/(.+)$/.exec(p);
    if (one) {
      const r = script.get[one[1]!];
      return typeof r === "number" ? j(r, { error: { code: r, message: "gone", errors: r === 404 ? [{ reason: "notFound" }] : r === 403 && file_specific ? [{ reason: "dailyLimit" }, { reason: "insufficientFilePermissions" }] : [{ reason: r === 403 ? "insufficientPermissions" : "authError" }] } }) : j(200, r);
    }
    return j(404, { error: { code: 404, message: `unscripted ${p}` } });
  };
}

async function world(script: Script, fn: (s: SourceWorld) => Promise<void>) {
  const s = await sourceWorld({ module: "google", connection: "google_workspace", impl: (now) => docsSource({ now }), http: drive(script), at: AT, pin: true, features: ["meetings"], bulk: true });
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}
const ids = async (s: SourceWorld) => (await s.w.q("select doc_id, trashed from src_docs.doc order by doc_id")).map((r) => `${r.doc_id}${r.trashed ? "!" : ""}`);
const events = (s: SourceWorld) => s.w.q("select body->>'id' as id from events.log where source = 'google_workspace' order by position");

test("the reader lists the user corpus and each member shared drive", async () => {
  const script: Script = { drives: ["d2", "d1"], list: { user: { files: [file("u1")] }, d1: { files: [file("a1")] }, d2: { files: [file("b1")] } }, changes: [], get: {}, listed: [] };
  await world(script, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["a1", "b1", "u1"]);
    expect(script.listed.slice(0, 3)).toEqual(["user", "d1", "d2"]);
  });
}, 60_000);

test("a removed entry is checked with Drive: gone is a tombstone, readable is an ordinary change, a drive-level change is skipped", async () => {
  const script: Script = {
    drives: [], list: {}, listed: [],
    changes: [{ fileId: "gone", removed: true }, { fileId: "moved", removed: true }, { changeType: "drive", fileId: "d9", removed: true }],
    get: { gone: 404, moved: file("moved", { version: "7" }) },
  };
  await world(script, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["gone!", "moved"]);
    expect((await events(s)).map((e) => e.id)).toEqual([`drive:${MAIL}:moved:7`]);
  });
}, 60_000);

test("a quota refusal while checking a removal fails the page and leaves it to retry", async () => {
  const script: Script = { drives: [], list: {}, listed: [], changes: [{ fileId: "q1", removed: true }], get: { q1: 429 } };
  await world(script, async (s) => {
    await s.connect();
    await s.settle({ failures: true });
    await until("the failure is recorded", async () => ((await s.w.q("select last_error from core.source_scopes"))[0]?.last_error ?? null) !== null);
    expect(await ids(s)).toEqual([]);
    script.get.q1 = 404;
    script.changes.push({ fileId: "q1", removed: true });
    await s.advance(2 * 3_600_000);
    expect(await ids(s)).toEqual(["q1!"]);
  });
}, 60_000);

test("a relist Drive calls incomplete is read again at the next walk", async () => {
  const script: Script = { drives: [], list: { user: { files: [file("r1")] } }, changes: [], get: {}, listed: [] };
  await world(script, async (s) => {
    await s.connect();
    await s.settle();
    // The live relist runs at most every 15 minutes while complete; an incomplete one is not counted as done.
    script.list.user!.incomplete = true;
    await s.advance(16 * 60_000);
    const first = script.listed.length;
    await s.advance(60_000);
    expect(script.listed.length).toBeGreaterThan(first);
    script.list.user!.incomplete = false;
    await s.advance(60_000);
    const done = script.listed.length;
    await s.advance(60_000);
    expect(script.listed.length).toBe(done);
  });
}, 60_000);

test("an account-wide 403 while checking a removal is not a removal", async () => {
  const script: Script = { drives: [], list: {}, listed: [], changes: [{ fileId: "w1", removed: true }], get: { w1: 403 } };
  await world(script, async (s) => {
    await s.connect();
    await s.settle({ failures: true });
    await until("the failure is recorded", async () => ((await s.w.q("select last_error from core.source_scopes"))[0]?.last_error ?? null) !== null);
    expect(await ids(s)).toEqual([]);
  });
}, 60_000);

test("a listing cursor saved before the partitioned reader starts that listing over", async () => {
  const script: Script = { drives: [], list: { user: { files: [file("p1")] } }, changes: [], get: {}, listed: [] };
  await world(script, async (s) => {
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { since: "2030-05-01T00:00:00Z", page: "oldbaretoken" }, "history", {}, s.ctx);
    expect(page.items).toHaveLength(1);
  });
}, 60_000);

test("a 403 naming this file among its reasons is a removal", async () => {
  file_specific = true;
  const script: Script = { drives: [], list: {}, listed: [], changes: [{ fileId: "w2", removed: true }], get: { w2: 403 } };
  try {
    await world(script, async (s) => {
      await s.connect();
      await s.settle();
      expect(await ids(s)).toEqual(["w2!"]);
    });
  } finally {
    file_specific = false;
  }
}, 60_000);

test("a history listing Drive calls incomplete fails the page instead of advancing", async () => {
  const script: Script = { drives: [], list: { user: { files: [file("i1")], incomplete: true } }, changes: [], get: {}, listed: [] };
  await world(script, async (s) => {
    await expect(s.impl.fetch({ account: "acct", scope: "drive" }, { since: "2030-05-01T00:00:00Z" }, "history", {}, s.ctx)).rejects.toThrow(/incompleteSearch/);
  });
}, 60_000);

test("a shared drive the account has left ends its corpus and the listing goes on", async () => {
  const script: Script = { drives: ["d1", "d2"], list: { user: { files: [file("u1")] }, d2: { files: [file("b1")] } }, left: ["d1"], changes: [], get: {}, listed: [] };
  await world(script, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["b1", "u1"]);
  });
}, 60_000);

test("a page token Drive rejects restarts that corpus's listing", async () => {
  const script: Script = { drives: [], list: { user: { files: [file("t1")] } }, badToken: "stale", changes: [], get: {}, listed: [] };
  await world(script, async (s) => {
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { since: "2030-05-01T00:00:00Z", page: "user|stale" }, "history", {}, s.ctx);
    expect(page.items).toHaveLength(1);
  });
}, 60_000);

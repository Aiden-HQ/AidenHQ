import { expect, test } from "bun:test";
import { authNeedOf, sourceOps, type HttpRequest, type HttpResponse, type Json, type Page } from "@aidenhq/core-sdk";
import { sourceWorld, type SourceWorld } from "../../../test/fixtures/source-world.ts";
import { until } from "../../../test/until.ts";
import { docsSource } from "../src/source.ts";

// Drive's reader, Changes feed and recovery walk against a scripted Drive: each member shared drive is its own corpus, what was
// shared late is found by its share time, a removal is checked with Drive before it is a tombstone, a listing Drive calls
// incomplete is read again and infers nothing, and the one file two accounts see is announced once.
const AT = new Date("2030-06-01T00:00:00Z");
const DAY = 86_400_000;
const MAIL = "owner@example.com";
const file = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `Doc ${id}`, mimeType: "application/vnd.google-apps.document", modifiedTime: "2030-05-30T01:00:00.000Z", version: "5", ...extra });

type Script = {
  drives: string[];
  drivePages?: Record<string, { drives: string[]; nextPageToken?: string }>;
  driveTokens: string[];
  list: Record<string, ListPage & { pages?: Record<string, ListPage> }>;
  changes: unknown[];
  left?: string[];
  badToken?: string;
  get: Record<string, number | unknown>;
  listed: string[];
  driveLists?: number;
  gets?: number;
  queries?: string[];
  newStartPageToken?: string;
  timeouts?: (number | undefined)[];
  failOnce?: { corpus: string; status: number };
  // Every request answers this status, as a refused sign-in does.
  refuse?: { status: number; reasons: string[]; headers?: Record<string, string> };
};
type ListPage = { files: unknown[]; incomplete?: boolean; nextPageToken?: string };
let file_specific = false;
function drive(script: Script) {
  const j = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({ status, headers, body: JSON.stringify(body) });
  return async (req: HttpRequest): Promise<HttpResponse> => {
    script.timeouts?.push(req.timeout_ms);
    const u = new URL(req.url);
    const p = u.pathname.replace("/drive/v3", "");
    if (script.refuse) return j(script.refuse.status, { error: { code: script.refuse.status, message: "refused", errors: script.refuse.reasons.map((reason) => ({ reason })) } }, script.refuse.headers);
    if (p === "/changes/startPageToken") return j(200, { startPageToken: "10" });
    if (p === "/about") return j(200, { user: { emailAddress: MAIL } });
    if (p === "/drives") {
      script.driveLists = (script.driveLists ?? 0) + 1;
      const token = u.searchParams.get("pageToken") ?? "";
      script.driveTokens.push(token);
      if (script.badToken && token === script.badToken) return j(400, { error: { code: 400, message: "Invalid Value", errors: [{ reason: "invalid" }] } });
      const page = script.drivePages ? script.drivePages[token] : { drives: script.drives };
      return j(200, { drives: (page?.drives ?? []).map((id) => ({ id })), ...(page?.nextPageToken === undefined ? {} : { nextPageToken: page.nextPageToken }) });
    }
    if (p === "/files") {
      const q = u.searchParams.get("q") ?? "";
      const corpus = u.searchParams.get("corpora") === "drive" ? u.searchParams.get("driveId")! : q.includes("sharedWithMe") ? "shared" : "user";
      script.listed.push(corpus);
      script.queries?.push(q);
      if (script.failOnce?.corpus === corpus) {
        const status = script.failOnce.status;
        delete script.failOnce;
        return j(status, { error: { code: status, message: "failed" } });
      }
      if (script.badToken && u.searchParams.get("pageToken") === script.badToken) return j(400, { error: { code: 400, message: "Invalid Value", errors: [{ reason: "invalid" }] } });
      if (script.left?.includes(corpus)) return j(404, { error: { code: 404, message: "Shared drive not found", errors: [{ reason: "notFound" }] } });
      const l = script.list[corpus] ?? { files: [] };
      const page = l.pages ? l.pages[u.searchParams.get("pageToken") ?? ""] : l;
      return j(200, { files: page?.files ?? [], ...(page?.incomplete ? { incompleteSearch: true } : {}), ...(page?.nextPageToken === undefined ? {} : { nextPageToken: page.nextPageToken }) });
    }
    if (p === "/changes") return j(200, { changes: script.changes.splice(0), newStartPageToken: script.newStartPageToken ?? "11" });
    const one = /^\/files\/(.+)$/.exec(p);
    if (one) {
      script.gets = (script.gets ?? 0) + 1;
      const r = script.get[one[1]!];
      if (r === undefined) return j(404, { error: { code: 404, message: "gone", errors: [{ reason: "notFound" }] } });
      return typeof r === "number" ? j(r, { error: { code: r, message: "gone", errors: r === 404 ? [{ reason: "notFound" }] : r === 403 && file_specific ? [{ reason: "dailyLimit" }, { reason: "insufficientFilePermissions" }] : [{ reason: r === 403 ? "insufficientPermissions" : "authError" }] } }) : j(200, r);
    }
    return j(404, { error: { code: 404, message: `unscripted ${p}` } });
  };
}
const script = (o: Partial<Script> = {}): Script => ({ drives: [], list: {}, changes: [], get: {}, listed: [], queries: [], driveTokens: [], ...o });

async function world(s: Script, fn: (s: SourceWorld) => Promise<void>) {
  const w = await sourceWorld({ module: "google", connection: "google_workspace", impl: (now) => docsSource({ now }), http: drive(s), at: AT, pin: true, features: ["meetings"], bulk: true });
  try {
    await fn(w);
  } finally {
    await w.close();
  }
}
const rows = async (s: SourceWorld) => (await s.w.q("select account, doc_id, trashed from src_docs.doc order by account, doc_id")).map((r) => `${r.account}:${r.doc_id}${r.trashed ? "!" : ""}`);
const ids = async (s: SourceWorld) => (await s.w.q("select doc_id, trashed from src_docs.doc where account = 'acct' order by doc_id")).map((r) => `${r.doc_id}${r.trashed ? "!" : ""}`);
const driveState = async (s: SourceWorld) => ((await s.w.q("select module_state from core.source_scopes where scope = 'drive'"))[0]?.module_state ?? {}) as Record<string, unknown>;
// The announcements by their receipts (`drive/<file>/<revision>`), and the events the log holds for them.
const keys = async (s: SourceWorld) => (await s.w.q("select source_id from events.keys where source = 'google_workspace' order by source_id")).map((r) => String(r.source_id));
const events = (s: SourceWorld) => s.w.q("select body from events.log where source = 'google_workspace' order by position").then((r) => r.map((x) => x.body as Record<string, unknown>));
const owe = (s: SourceWorld, days: number, scope = "drive") => s.api!.gap(s.w.ws, "docs", "acct", [scope], new Date(s.now().getTime() - days * DAY));
// The recovery walk is over: nothing owed and no walk in flight.
const walked = (s: SourceWorld) => until("the walk ends", async () => { const r = (await s.w.q("select owed_from, resync from core.source_scopes"))[0]!; return r.owed_from === null && r.resync === null; });
const stamp = async (s: SourceWorld, id: string) => (await s.w.q("select seq, listed_at from src_docs.doc where doc_id = $1 and account = 'acct'", [id]))[0]!;

test("the reader lists the user corpus, what was shared with the account, and each member shared drive", async () => {
  const sc = script({ drives: ["d2", "d1"], list: { user: { files: [file("u1")] }, d1: { files: [file("a1")] }, d2: { files: [file("b1")] } } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["a1", "b1", "u1"]);
    expect(sc.listed.filter((corpus, i, all) => all.indexOf(corpus) === i).slice(0, 4)).toEqual(["user", "shared", "d1", "d2"]);
  });
}, 60_000);

test("first connect announces the window's files once, as recovered events, under the file's global key", async () => {
  const sc = script({ list: { user: { files: [file("u1", { modifiedTime: "2030-05-20T00:00:00.000Z", version: "9" }), file("t1", { trashed: true })] } } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(await keys(s)).toEqual(["drive/u1/9"]);
    const [e] = await events(s);
    expect(e).toMatchObject({ kind: "drive_file", ns: "drive", id: "u1", object: "u1", revision: "9", resource: MAIL, account: "acct", text: "Doc u1", recovered: true, data: { file_id: "u1", account: MAIL } });
  });
}, 60_000);

test("a removed entry is checked with Drive: gone is a tombstone, readable is an ordinary change, a drive-level change is skipped", async () => {
  const sc = script({ changes: [{ fileId: "gone", removed: true }, { fileId: "moved", removed: true }, { changeType: "drive", fileId: "d9", removed: true }], get: { gone: 404, moved: file("moved", { version: "7" }) } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["gone!", "moved"]);
    expect(await keys(s)).toEqual(["drive/moved/7"]);
  });
}, 60_000);

test("a quota refusal while checking a removal fails the page and leaves it to retry", async () => {
  const sc = script({ changes: [{ fileId: "q1", removed: true }], get: { q1: 429 } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle({ failures: true });
    await until("the failure is recorded", async () => ((await s.w.q("select last_error from core.source_scopes"))[0]?.last_error ?? null) !== null);
    expect(await ids(s)).toEqual([]);
    sc.get.q1 = 404;
    sc.changes.push({ fileId: "q1", removed: true });
    await s.advance(2 * 3_600_000);
    expect(await ids(s)).toEqual(["q1!"]);
  });
}, 60_000);

test("a relist Drive calls incomplete is owed: the recovery walk reads it again, infers nothing, and ends when Drive is complete", async () => {
  const sc = script({ list: { user: { files: [file("r1", { modifiedTime: "2030-05-31T23:30:00.000Z" })] } } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(s.gaps).toEqual([]);
    // The live relist runs every 15 minutes: an incomplete one tells the kernel what it could not prove.
    sc.list.user!.incomplete = true;
    sc.list.user!.files = [];
    sc.get.r1 = 404;
    await s.advance(16 * 60_000, { failures: true });
    expect(s.gaps.length).toBeGreaterThan(0);
    expect(s.gaps[0]).toMatchObject({ scopes: ["drive"] });
    const owed = (await s.w.q("select owed_from, resync from core.source_scopes"))[0]!;
    expect(owed.owed_from ?? owed.resync).not.toBeNull();
    // r1 is missing from an incomplete listing and Drive would call it gone: nothing is inferred while the listing stays incomplete.
    await s.advance(60_000, { failures: true });
    expect(await ids(s)).toEqual(["r1"]);
    // Complete at last: the unlisted file is checked and is gone.
    sc.list.user!.incomplete = false;
    await s.advance(2 * 60_000);
    await walked(s);
    expect(await ids(s)).toEqual(["r1!"]);
  });
}, 90_000);

test("a periodic relist commits one page per live fetch, resumes from its frozen window, and keeps live Changes flowing", async () => {
  const sc = script({ drives: ["d1"], list: { user: { files: [file("base")] }, d1: { files: [] } } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    const initial = await driveState(s);
    sc.driveLists = 0;
    const at = s.now().getTime() + 16 * 60_000;
    const since = new Date(at - 2 * 3_600_000).toISOString();
    sc.list.user = {
      files: [],
      pages: {
        "": { files: [file("r1", { modifiedTime: "2030-05-31T23:30:00.000Z", version: "1" })], nextPageToken: "p2" },
        p2: { files: [file("r2", { modifiedTime: "2030-05-31T23:30:00.000Z", version: "2" })] },
      },
    };
    sc.list.d1 = { files: [file("r1", { modifiedTime: "2030-05-31T23:30:00.000Z", version: "1" }), file("s1", { modifiedTime: "2030-05-31T23:30:00.000Z", version: "1" })] };
    sc.changes.push({ fileId: "r1", file: file("r1", { modifiedTime: "2030-05-31T23:30:00.000Z", version: "2", trashed: true }) });
    sc.failOnce = { corpus: "shared", status: 500 };
    await s.advance(16 * 60_000, { failures: true });
    const first = await driveState(s);
    expect(first.relistedAt).toBe(initial.relistedAt);
    expect(first.relist).toMatchObject({ since, page: "shared|", seen: ["r1"] });
    expect(sc.driveLists).toBe(0);
    expect(await ids(s)).toEqual(expect.arrayContaining(["r1!", "r2"]));

    sc.changes.push({ fileId: "live2", file: file("live2", { modifiedTime: "2030-05-31T23:40:00.000Z", version: "1" }) });
    await s.advance(60_000);
    const second = await driveState(s);
    expect(second.relist).toBeUndefined();
    expect(second.relistedAt).toBe(s.now().toISOString());
    expect(sc.driveLists).toBe(1);
    expect(await ids(s)).toEqual(expect.arrayContaining(["live2", "r1!", "r2", "s1"]));
  });
}, 90_000);

test("a stalled Drive request fails through its request timeout inside the source call budget", async () => {
  await world(script(), async (s) => {
    let seen: HttpRequest | undefined;
    const deadline = Date.now() + 300_000;
    const ctx = {
      ...s.ctx,
      call: { ...s.ctx.call, deadline: () => deadline },
      http: {
        fetch: async (req: HttpRequest) => {
          seen = req;
          throw new Error("Drive request timed out");
        },
      },
    };
    await expect(s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10" }, "live", { email: MAIL, relistedAt: s.now().toISOString() }, ctx)).rejects.toThrow("Drive request timed out");
    expect(Date.now()).toBeLessThan(deadline);
    expect(seen?.timeout_ms).toBeGreaterThanOrEqual(30_000);
    expect(seen?.timeout_ms).toBeLessThanOrEqual(60_000);
  });
}, 60_000);

test("a pending relist carries the completed Changes token forward", async () => {
  const sc = script({ newStartPageToken: "12", list: { user: { files: [], pages: { "": { files: [], nextPageToken: "p2" } } } } });
  await world(sc, async (s) => {
    const state = { email: MAIL, relistedAt: new Date(s.now().getTime() - 16 * 60_000).toISOString() };
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10" }, "live", state, s.ctx);
    expect(page).toMatchObject({ done: false });
    expect(page.next).toEqual({ kind: "token", token: "12" });
  });
}, 60_000);

test("a pending relist abandons its exclusion set instead of growing past the checkpoint", async () => {
  const seen = Array.from({ length: 10_001 }, (_, i) => `old-${i}`);
  const sc = script({ list: { shared: { files: [], nextPageToken: "p2" } }, changes: [{ fileId: "overflow", file: file("overflow") }] });
  await world(sc, async (s) => {
    const since = new Date(s.now().getTime() - 2 * 3_600_000).toISOString();
    const state = {
      email: MAIL,
      relistedAt: new Date(s.now().getTime() - 16 * 60_000).toISOString(),
      relist: { since, page: "shared|", seen },
    };
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10" }, "live", state, s.ctx);
    expect(page.state?.del).toContain("relist");
    expect(page.state?.set?.relistSkippedAt).toBe(s.now().toISOString());
    expect(page.state?.set?.relistRecoverSince).toBe(since);
    expect(page.state?.set?.relist).toBeUndefined();
  });
}, 60_000);

test("a relist abandoned past the checkpoint recovers its original window start", async () => {
  const sc = script({ list: { user: { files: [], pages: { "": { files: [], nextPageToken: "p2" } } } } });
  await world(sc, async (s) => {
    const abandonedSince = new Date(s.now().getTime() - 3 * 3_600_000).toISOString();
    const state = {
      email: MAIL,
      relistedAt: new Date(s.now().getTime() - 40 * 60_000).toISOString(),
      relistSkippedAt: new Date(s.now().getTime() - 20 * 60_000).toISOString(),
      relistRecoverSince: abandonedSince,
    };
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10" }, "live", state, s.ctx);
    expect(page.state?.set?.relist).toMatchObject({ since: abandonedSince, page: "user|p2" });
    expect(page.state?.del).toContain("relistRecoverSince");
    expect(page.state?.set?.relistRecoverSince).toBeUndefined();
  });
}, 60_000);

test("a sweep overflow keeps the abandoned relist window for recovery", async () => {
  const seen = Array.from({ length: 10_000 }, (_, i) => `old-${i}`);
  const sc = script({ list: { user: { files: [file("lost")] } } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["lost"]);
    await s.w.q("update src_docs.doc set listed_at = $1", [new Date(s.now().getTime() - 60_000).toISOString()]);
    const since = new Date(s.now().getTime() - 2 * 3_600_000).toISOString();
    const state = { email: MAIL, relist: { since, page: "shared|", seen } };
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { since, until: AT.toISOString(), page: "sweep|" }, "history", state, s.ctx);
    expect(page.state?.del).toContain("relist");
    expect(page.state?.set?.relistSkippedAt).toBe(s.now().toISOString());
    expect(page.state?.set?.relistRecoverSince).toBe(since);
    expect(page.state?.set?.relist).toBeUndefined();
  });
}, 60_000);

test("a Changes removal scan stops at the call budget and resumes the same page", async () => {
  const changes = [{ fileId: "g1", removed: true }, { fileId: "g2", removed: true }];
  const sc = script({ changes: [...changes], get: { g1: 404, g2: 404 } });
  await world(sc, async (s) => {
    let deadline = Date.now() + 60_000;
    const answer = drive(sc);
    const ctx = {
      ...s.ctx,
      call: { ...s.ctx.call, deadline: () => deadline },
      http: {
        fetch: async (req: HttpRequest) => {
          const res = await answer(req);
          if (new URL(req.url).pathname.endsWith("/files/g1")) deadline = Date.now() + 10_000;
          return res;
        },
      },
    };
    const state = { email: MAIL, relistedAt: s.now().toISOString() };
    const first = await s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10" }, "live", state, ctx);
    expect(first).toMatchObject({ done: false, yieldMs: 60_000, next: { token: "10", page: "10" } });
    expect(first.items).toHaveLength(1);
    expect(sc.gets).toBe(1);

    sc.changes.push(...changes);
    deadline = Date.now() + 300_000;
    const continued = { ...state, ...(first.state?.set ?? {}) };
    const second = await s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10", page: "10" }, "live", continued, ctx);
    expect(second).toMatchObject({ done: true, next: { token: "11" } });
    expect(second.items).toHaveLength(1);
    expect(sc.gets).toBe(2);
  });
}, 60_000);

test("shared-drive enumeration checkpoints its page and collected ids across calls", async () => {
  const sc = script({
    drivePages: { "": { drives: ["d1"], nextPageToken: "next" }, next: { drives: ["d2"] } },
    list: { shared: { files: [] }, d1: { files: [] }, d2: { files: [] } },
  });
  await world(sc, async (s) => {
    let deadline = Date.now() + 60_000;
    const answer = drive(sc);
    const ctx = {
      ...s.ctx,
      call: { ...s.ctx.call, deadline: () => deadline },
      http: {
        fetch: async (req: HttpRequest) => {
          const res = await answer(req);
          if (new URL(req.url).pathname.endsWith("/drives")) deadline = Date.now() + 10_000;
          return res;
        },
      },
    };
    const state = { email: MAIL };
    const first = await s.impl.fetch({ account: "acct", scope: "drive" }, { since: AT.toISOString(), until: AT.toISOString(), page: "shared|" }, "history", state, ctx);
    expect(first).toMatchObject({ done: false, next: { page: "shared|" }, state: { set: { historyDrives: { ids: ["d1"], page: "next", complete: false, listed: true } } } });
    expect(sc.driveLists).toBe(1);
    expect(sc.listed).toEqual(["shared"]);

    deadline = Date.now() + 300_000;
    const continued = { ...state, ...(first.state?.set ?? {}) };
    const second = await s.impl.fetch({ account: "acct", scope: "drive" }, { since: AT.toISOString(), until: AT.toISOString(), page: "shared|" }, "history", continued, ctx);
    expect(second).toMatchObject({ done: false, next: { page: "d1|" }, state: { set: { historyDrives: { ids: ["d1", "d2"], complete: true } } } });
    expect(sc.driveLists).toBe(2);
    expect(sc.listed).toEqual(["shared"]);
  });
}, 60_000);

const applyState = (state: Record<string, Json>, page: Page): Record<string, Json> => {
  const merged = { ...state, ...(page.state?.set ?? {}) };
  for (const key of page.state?.del ?? []) delete merged[key];
  return merged;
};

test("a new history window ignores a stale listed shared-drive checkpoint", async () => {
  const sc = script({
    drivePages: { "": { drives: ["d1"] }, old: { drives: ["stale"] } },
    list: { user: { files: [file("u1")] }, shared: { files: [file("s1")] }, d1: { files: [file("a1")] } },
  });
  await world(sc, async (s) => {
    const window = { since: AT.toISOString(), until: AT.toISOString() };
    const stale: Record<string, Json> = { email: MAIL, historyDrives: { ids: ["stale"], page: "old", complete: false, listed: true } };
    const tight = { ...s.ctx, call: { ...s.ctx.call, deadline: () => Date.now() + 10_000 } };
    const yielded = await s.impl.fetch({ account: "acct", scope: "drive" }, window, "history", stale, tight);
    expect(yielded).toMatchObject({ unread: true, done: false, yieldMs: 60_000 });
    expect(yielded.state).toBeUndefined();
    expect(sc.listed).toEqual([]);

    const first = await s.impl.fetch({ account: "acct", scope: "drive" }, window, "history", stale, s.ctx);
    expect(first.next).toMatchObject({ page: "shared|" });
    expect(first.state?.del).toContain("historyDrives");
    expect(sc.listed).toEqual(["user"]);
    expect(sc.driveTokens).toEqual([]);

    const second = await s.impl.fetch({ account: "acct", scope: "drive" }, { ...window, page: "shared|" }, "history", applyState(stale, first), s.ctx);
    expect(second).toMatchObject({ done: false, next: { page: "d1|" }, state: { set: { historyDrives: { ids: ["d1"], complete: true } } } });
    expect(sc.listed).toEqual(["user", "shared"]);
    expect(sc.driveTokens).toEqual([""]);
  });
}, 60_000);

test("a new history window re-enumerates shared drives instead of reusing a complete checkpoint", async () => {
  const sc = script({
    drivePages: { "": { drives: ["d1"] }, old: { drives: ["stale"] } },
    list: { user: { files: [] }, shared: { files: [] }, d1: { files: [file("a1")] } },
  });
  await world(sc, async (s) => {
    const window = { since: AT.toISOString(), until: AT.toISOString() };
    const stale: Record<string, Json> = { email: MAIL, historyDrives: { ids: ["stale"], complete: true } };
    const first = await s.impl.fetch({ account: "acct", scope: "drive" }, window, "history", stale, s.ctx);
    expect(first.next).toMatchObject({ page: "shared|" });
    expect(first.state?.del).toContain("historyDrives");

    const second = await s.impl.fetch({ account: "acct", scope: "drive" }, { ...window, page: "shared|" }, "history", applyState(stale, first), s.ctx);
    expect(second).toMatchObject({ done: false, next: { page: "d1|" }, state: { set: { historyDrives: { ids: ["d1"], complete: true } } } });
    expect(sc.listed).toEqual(["user", "shared"]);
    expect(sc.driveTokens).toEqual([""]);
  });
}, 60_000);

test("a shared-drive page token Drive rejects restarts the enumeration from its first page", async () => {
  const sc = script({ drivePages: { "": { drives: ["d2", "d1"] } }, badToken: "expired", list: { shared: { files: [] } } });
  await world(sc, async (s) => {
    const state = { email: MAIL, historyDrives: { ids: ["d1"], page: "expired", complete: false, listed: true } };
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { since: AT.toISOString(), until: AT.toISOString(), page: "shared|" }, "history", state, s.ctx);
    expect(sc.driveLists).toBe(2);
    expect(sc.listed).toEqual([]);
    expect(page).toMatchObject({ done: false, next: { page: "d1|" }, state: { set: { historyDrives: { ids: ["d1", "d2"], complete: true } } } });
    expect(page.state?.set?.historyDrives).not.toHaveProperty("restarted");
  });
}, 60_000);

test("a shared-drive token rejected again after the restart stops the enumeration", async () => {
  const sc = script({ drivePages: { "": { drives: ["d1"], nextPageToken: "stale" } }, badToken: "stale", list: { shared: { files: [] } } });
  await world(sc, async (s) => {
    const state = { email: MAIL, historyDrives: { ids: [], page: "stale", complete: false, listed: true } };
    await expect(s.impl.fetch({ account: "acct", scope: "drive" }, { since: AT.toISOString(), until: AT.toISOString(), page: "shared|" }, "history", state, s.ctx)).rejects.toThrow("Google API 400");
    expect(sc.driveLists).toBe(3);
  });
}, 60_000);

test("the shared-drive restart limit survives a history checkpoint after a rejected page token", async () => {
  const sc = script({ drivePages: { "": { drives: ["d1"], nextPageToken: "stale" } }, badToken: "stale", list: { shared: { files: [] } } });
  await world(sc, async (s) => {
    let deadline = Date.now() + 60_000;
    const answer = drive(sc);
    const ctx = {
      ...s.ctx,
      call: { ...s.ctx.call, deadline: () => deadline },
      http: {
        fetch: async (req: HttpRequest) => {
          const res = await answer(req);
          // Stop the pass after the restarted first page hands out the next token.
          if (res.status === 200 && new URL(req.url).pathname.endsWith("/drives")) deadline = Date.now() + 10_000;
          return res;
        },
      },
    };
    const state = { email: MAIL, historyDrives: { ids: ["d1"], page: "stale", complete: false, listed: true } };
    const first = await s.impl.fetch({ account: "acct", scope: "drive" }, { since: AT.toISOString(), until: AT.toISOString(), page: "shared|" }, "history", state, ctx);
    expect(sc.driveLists).toBe(2);
    expect(first).toMatchObject({ done: false, next: { page: "shared|" }, state: { set: { historyDrives: { ids: ["d1"], page: "stale", complete: false, listed: true, restarted: true } } } });

    const continued = { ...state, ...(first.state?.set ?? {}) };
    await expect(s.impl.fetch({ account: "acct", scope: "drive" }, { since: AT.toISOString(), until: AT.toISOString(), page: "shared|" }, "history", continued, s.ctx)).rejects.toThrow("Google API 400");
    expect(sc.driveLists).toBe(3);
  });
}, 60_000);

test("the shared-drive restart limit survives a relist checkpoint after a rejected page token", async () => {
  const sc = script({ drivePages: { "": { drives: ["d1"], nextPageToken: "stale" } }, badToken: "stale", list: { shared: { files: [] } } });
  await world(sc, async (s) => {
    let deadline = Date.now() + 60_000;
    const answer = drive(sc);
    const ctx = {
      ...s.ctx,
      call: { ...s.ctx.call, deadline: () => deadline },
      http: {
        fetch: async (req: HttpRequest) => {
          const res = await answer(req);
          if (res.status === 200 && new URL(req.url).pathname.endsWith("/drives")) deadline = Date.now() + 10_000;
          return res;
        },
      },
    };
    const since = new Date(s.now().getTime() - 2 * 3_600_000).toISOString();
    const state = {
      email: MAIL,
      relistedAt: new Date(s.now().getTime() - 16 * 60_000).toISOString(),
      relist: { since, page: "shared|", scan: { ids: ["d1"], page: "stale", listed: true } },
    };
    const first = await s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10" }, "live", state, ctx);
    expect(sc.driveLists).toBe(2);
    expect(first).toMatchObject({ done: false, unread: true, yieldMs: 60_000, state: { set: { relist: { since, page: "shared|", scan: { ids: ["d1"], page: "stale", listed: true, restarted: true } } } } });

    const continued = { ...state, ...(first.state?.set ?? {}) };
    await expect(s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10" }, "live", continued, s.ctx)).rejects.toThrow("Google API 400");
    expect(sc.driveLists).toBe(3);
  });
}, 60_000);

test("a pending relist resumes shared-drive enumeration without relisting the shared files page", async () => {
  const sc = script({ drives: ["d1"], drivePages: { next: { drives: ["d2"] } }, list: { shared: { files: [] } } });
  await world(sc, async (s) => {
    const since = new Date(s.now().getTime() - 2 * 3_600_000).toISOString();
    const state = {
      email: MAIL,
      relistedAt: new Date(s.now().getTime() - 16 * 60_000).toISOString(),
      relist: { since, page: "shared|", scan: { ids: ["d1"], page: "next", listed: true } },
    };
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10" }, "live", state, s.ctx);
    expect(sc.listed).toEqual([]);
    expect(sc.driveLists).toBe(1);
    expect(page).toMatchObject({ done: false, state: { set: { relist: { since, page: "d1|", drives: ["d1", "d2"] } } } });
  });
}, 60_000);

test("a resumed listed scan with no page token starts shared-drive enumeration at the first drive", async () => {
  const sc = script({ drivePages: { next: { drives: ["d2"] } }, list: { d1: { files: [file("a1")] }, d2: { files: [file("b1")] } } });
  await world(sc, async (s) => {
    const since = new Date(s.now().getTime() - 2 * 3_600_000).toISOString();
    const state = {
      email: MAIL,
      relistedAt: new Date(s.now().getTime() - 16 * 60_000).toISOString(),
      relist: { since, scan: { ids: ["d1"], page: "next", listed: true } },
    };
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { token: "10" }, "live", state, s.ctx);
    expect(sc.listed).toEqual([]);
    expect(sc.driveLists).toBe(1);
    expect(page).toMatchObject({ done: false, state: { set: { relist: { since, page: "d1|", drives: ["d1", "d2"] } } } });
  });
}, 60_000);

test("an account-wide 403 while checking a removal is not a removal", async () => {
  const sc = script({ changes: [{ fileId: "w1", removed: true }], get: { w1: 403 } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle({ failures: true });
    await until("the failure is recorded", async () => ((await s.w.q("select last_error from core.source_scopes"))[0]?.last_error ?? null) !== null);
    expect(await ids(s)).toEqual([]);
  });
}, 60_000);

test("a listing cursor saved before the partitioned reader starts that listing over", async () => {
  await world(script({ list: { user: { files: [file("p1")] } } }), async (s) => {
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { since: "2030-05-01T00:00:00Z", page: "oldbaretoken" }, "history", {}, s.ctx);
    expect(page.items).toHaveLength(1);
    // The listing started over in today's form: its answer names the next corpus.
    expect(page.next).toMatchObject({ page: "shared|" });
  });
}, 60_000);

test("a 403 naming this file among its reasons is a removal", async () => {
  file_specific = true;
  try {
    await world(script({ changes: [{ fileId: "w2", removed: true }], get: { w2: 403 } }), async (s) => {
      await s.connect();
      await s.settle();
      expect(await ids(s)).toEqual(["w2!"]);
    });
  } finally {
    file_specific = false;
  }
}, 60_000);

test("a history page Drive calls incomplete commits its files and is read again: it advances nothing", async () => {
  await world(script({ list: { user: { files: [file("i1")], incomplete: true } } }), async (s) => {
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { since: "2030-05-01T00:00:00Z", until: "2030-06-01T00:00:00Z" }, "history", {}, s.ctx);
    expect(page.items).toHaveLength(1);
    expect(page).toMatchObject({ done: false, next: { page: "user|" }, yieldMs: 30_000 });
  });
}, 60_000);

test("a shared drive the account has left ends its corpus and the listing goes on", async () => {
  const sc = script({ drives: ["d1", "d2"], list: { user: { files: [file("u1")] }, d2: { files: [file("b1")] } }, left: ["d1"] });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["b1", "u1"]);
  });
}, 60_000);

test("a page token Drive rejects restarts that corpus's listing", async () => {
  await world(script({ list: { user: { files: [file("t1")] } }, badToken: "stale" }), async (s) => {
    const page = await s.impl.fetch({ account: "acct", scope: "drive" }, { since: "2030-05-01T00:00:00Z", page: "user|stale" }, "history", {}, s.ctx);
    expect(page.items).toHaveLength(1);
  });
}, 60_000);

test("a window longer than the 30-day history is read from its owed start, and a late share keeps its old modified time", async () => {
  const sc = script({
    list: {
      user: { files: [file("old", { modifiedTime: "2030-04-20T00:00:00.000Z", version: "3" })] },
      shared: { files: [file("late", { modifiedTime: "2020-01-01T00:00:00.000Z", version: "1", sharedWithMeTime: "2030-05-25T00:00:00.000Z" }), file("before", { modifiedTime: "2020-01-01T00:00:00.000Z", sharedWithMeTime: "2030-01-01T00:00:00.000Z" })] },
    },
  });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    sc.queries!.length = 0;
    await owe(s, 60);
    await s.settle();
    await walked(s);
    expect(sc.queries!.some((q) => q.includes("modifiedTime >= '2030-04-02"))).toBe(true);
    expect(await ids(s)).toEqual(["late", "old"]);
    expect(await keys(s)).toEqual(["drive/late/1", "drive/old/3"]);
  });
}, 90_000);

test("an owed walk tombstones what its complete listing did not return, and nothing else", async () => {
  const sc = script({ list: { user: { files: [file("keep"), file("lost"), file("away")] } }, get: { lost: 404, away: file("away", { trashed: true }) } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["away", "keep", "lost"]);
    // The listing no longer shows `lost` (gone) or `away` (trashed since): the walk's sweep asks Drive about each.
    sc.list.user!.files = [file("keep")];
    await s.advance(60_000);
    await owe(s, 5);
    await s.settle();
    await walked(s);
    expect(await ids(s)).toEqual(["away!", "keep", "lost!"]);
  });
}, 90_000);

test("a document last edited long before the gap is checked too: access ends with no edit", async () => {
  const sc = script({ list: { user: { files: [file("ancient", { modifiedTime: "2029-01-01T00:00:00.000Z" })] } }, changes: [{ fileId: "ancient", file: file("ancient", { modifiedTime: "2029-01-01T00:00:00.000Z" }) }], get: { ancient: 404 } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["ancient"]);
    sc.list.user!.files = [];
    await s.advance(60_000);
    await owe(s, 5);
    await s.settle();
    await walked(s);
    expect(await ids(s)).toEqual(["ancient!"]);
  });
}, 90_000);

test("a row seen again unchanged is stamped and is not news: its seq stays", async () => {
  const sc = script({ list: { user: { files: [file("s1")] } } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    const first = await stamp(s, "s1");
    await s.advance(16 * 60_000);
    await s.advance(16 * 60_000);
    const again = await stamp(s, "s1");
    expect(again.seq).toBe(first.seq);
    expect(new Date(again.listed_at).getTime()).toBeGreaterThan(new Date(first.listed_at).getTime());
  });
}, 90_000);

test("the one file two accounts can see is two rows and one announcement", async () => {
  const sc = script({ list: { user: { files: [file("shared1", { modifiedTime: "2030-05-20T00:00:00.000Z" })] } } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    await s.api!.connect(s.w.ws, "docs", "second");
    await s.settle();
    expect(await rows(s)).toEqual(["acct:shared1", "second:shared1"]);
    expect(await keys(s)).toEqual(["drive/shared1/5"]);
    expect(await events(s)).toHaveLength(1);
  });
}, 90_000);

test("a recovered revision dedupes against its live copy", async () => {
  const sc = script({ changes: [{ fileId: "f9", file: file("f9", { version: "8" }) }] });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(await keys(s)).toEqual(["drive/f9/8"]);
    sc.list.user = { files: [file("f9", { version: "8" })] };
    await s.advance(60_000);
    await owe(s, 5);
    await s.settle();
    await walked(s);
    expect(await events(s)).toHaveLength(1);
  });
}, 90_000);

test("a file shared again comes back without a newer edit, and a read older than the row's edit never revives it", async () => {
  const sc = script({ changes: [{ fileId: "x1", removed: true }, { fileId: "x2", removed: true }], get: { x1: 404, x2: 404 } });
  await world(sc, async (s) => {
    await s.connect();
    await s.settle();
    expect(await ids(s)).toEqual(["x1!", "x2!"]);
    // x1 was never indexed (its tombstone has no edit time) and is listed again; x2 is read at an edit older than the row's.
    await s.w.q("update src_docs.doc set source_updated_at = '2030-05-30T00:00:00Z' where doc_id = 'x2'");
    sc.list.user = { files: [file("x1", { modifiedTime: "2030-05-30T00:00:00.000Z" }), file("x2", { modifiedTime: "2030-05-29T00:00:00.000Z" })] };
    await s.advance(16 * 60_000);
    expect(await ids(s)).toEqual(["x1", "x2!"]);
  });
}, 90_000);

test("a refused sign-in is the owner's to fix: a 401 is expired, a 403 about the account is forbidden, a rate limit keeps the wait Google named", async () => {
  const ops = (s: SourceWorld) => sourceOps({ docs: s.impl });
  const fetch = { account: "acct", scope: "drive", from: { token: "10" }, mode: "live", state: { email: MAIL } };
  const refused = async (refuse: NonNullable<Script["refuse"]>, call: "fetch" | "start" = "fetch") => {
    let out: unknown;
    await world(script({ refuse }), async (s) => {
      out = await ops(s)(`docs.${call}`, call === "fetch" ? fetch : { account: "acct", scope: "drive", since: "now" }, s.ctx);
    });
    return out;
  };
  expect(await refused({ status: 401, reasons: [] })).toMatchObject({ needsAuthorization: { cause: "expired" } });
  expect(await refused({ status: 401, reasons: [] }, "start")).toMatchObject({ needsAuthorization: { cause: "expired" } });
  expect(await refused({ status: 403, reasons: ["insufficientPermissions"] })).toMatchObject({ needsAuthorization: { cause: "forbidden" } });
  expect(await refused({ status: 403, reasons: ["accessNotConfigured"] }, "start")).toMatchObject({ needsAuthorization: { cause: "forbidden" } });
  expect(await refused({ status: 429, reasons: ["rateLimitExceeded"], headers: { "Retry-After": "17" } })).toMatchObject({ rateLimited: { retryAfterMs: 17_000 } });
  // A rate limit reported as a 403 is a wait, not a sign-in; any other failure is neither.
  expect(await refused({ status: 403, reasons: ["rateLimitExceeded", "insufficientPermissions"] })).toMatchObject({ rateLimited: {} });
  await expect(refused({ status: 500, reasons: [] })).rejects.toThrow(/Google API 500/);
  expect(authNeedOf(new Error("x"))).toBeUndefined();
}, 60_000);

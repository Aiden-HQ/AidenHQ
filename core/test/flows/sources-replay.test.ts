import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { openTape, withTape, withToolTape } from "../fixtures/tape.ts";
import { clean, readCapture, replayCapture, syntheticCapture, type ReplayReport } from "../fixtures/captured-vendor.ts";
import { runSourceTape } from "../fixtures/http-tape-run.ts";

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

// The ids a walk of the vendor's list endpoint reads, page by page through `request`.
async function walk(request: Req): Promise<string[]> {
  const ids: string[] = [];
  for (let page: number | null = 0; page !== null; ) {
    const res = await request(new URL(`https://vendor.test/list?page=${page}`), { method: "GET", headers: { authorization: "Bearer kernel-token-0123456789abcdef" } });
    const r = Listed.parse(JSON.parse(res.body.toString("utf8")));
    ids.push(...r.items.map((i) => i.id));
    page = r.next;
  }
  return ids;
}

test("a tape replays what it recorded, keeps no credential and refuses an unrecorded request", async () => {
  const path = join(scratch(), "demo", "day.ndjson.gz");
  const v = vendor();
  const rec = openTape({ record: path });
  const recorded = await walk(withTape(v.request, rec));
  rec.close();
  expect(v.seen).toHaveLength(3);
  const text = gunzipSync(readFileSync(path)).toString("utf8");
  expect(text).not.toContain("kernel-token");
  expect(text).not.toContain("set-cookie");
  expect(text.trim().split("\n")).toHaveLength(3);

  // Replayed, no request leaves, and the answers are the recorded ones, page by page.
  const play = openTape({ replay: path });
  const silent = vendor();
  const replayed = await walk(withTape(silent.request, play));
  expect(silent.seen).toHaveLength(0);
  expect(replayed).toEqual(recorded);
  expect(recorded).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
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

test("a page token masked on the tape still leads replay to the next page", async () => {
  const path = join(scratch(), "t.ndjson");
  // Fake values, built at run time so no secret scanner reads them as real ones.
  const token = ["CAESBggDEAIYAQ", "0123456789abcdefghij"].join("-");
  const signed = ["signed", "value", "0123456789"].join("-");
  const request: Req = async (url) => {
    const next = url.searchParams.get("pageToken");
    const body = next === null ? { files: ["a"], nextPageToken: token } : { files: ["b"], credentials: { value: "opaque-credential" }, "@microsoft.graph.downloadUrl": `https://dl.test/f?tempauth=${["v1", "signed-part"].join(".")}`, link: `https://x.test/f?access_token=${signed}&n=1` };
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) };
  };
  // The mapper follows whatever page token the answer carries.
  const walk = async (req: Req) => {
    const seen: string[] = [];
    let url = new URL("https://vendor.test/files");
    for (let i = 0; i < 2; i++) {
      const r = z.object({ files: z.array(z.string()), nextPageToken: z.string().optional() }).parse(JSON.parse((await req(url, { method: "GET", headers: {} })).body.toString("utf8")));
      seen.push(...r.files);
      if (!r.nextPageToken) break;
      url = new URL(`https://vendor.test/files?pageToken=${encodeURIComponent(r.nextPageToken)}`);
    }
    return seen;
  };
  const rec = openTape({ record: path });
  expect(await walk(withTape(request, rec))).toEqual(["a", "b"]);
  rec.close();
  const text = readFileSync(path, "utf8");
  for (const leak of [token, "opaque-credential", "signed-part", signed]) expect(text).not.toContain(leak);
  // A signed link stays a link (its signature masked), and a parameter after a masked token is kept.
  expect(text).toContain("https://dl.test/f?tempauth=[secret masked]");
  expect(text).toContain("access_token=[secret masked]&n=1");
  expect(await walk(withTape(request, openTape({ replay: path })))).toEqual(["a", "b"]);
});

test("a masked value sent back in a body or followed as a link replays to its own answer", async () => {
  const path = join(scratch(), "t.ndjson");
  const token = "next_page_token-0123456789abcdefghij";
  const request: Req = async (url, o) => {
    if (url.pathname === "/dl") return { status: 200, headers: {}, body: Buffer.from('{"file":"contents"}') };
    const cursor = o.body ? z.object({ cursor: z.string() }).parse(JSON.parse(o.body.toString("utf8"))).cursor : "";
    const body = cursor === "" ? { items: ["a"], next_token: token } : { items: ["b"], link: "https://vendor.test/dl?sig=signed-value-0123456789" };
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) };
  };
  // A Slack-like walk: the cursor goes back in a POST body under a name that is no secret's; then the signed link is read.
  const walk = async (req: Req) => {
    const Page = z.object({ items: z.array(z.string()), next_token: z.string().optional(), link: z.string().optional() });
    const first = Page.parse(JSON.parse((await req(new URL("https://vendor.test/list"), { method: "POST", headers: {}, body: Buffer.from(JSON.stringify({ cursor: "" })) })).body.toString("utf8")));
    const second = Page.parse(JSON.parse((await req(new URL("https://vendor.test/list"), { method: "POST", headers: {}, body: Buffer.from(JSON.stringify({ cursor: first.next_token })) })).body.toString("utf8")));
    const file = (await req(new URL(second.link ?? ""), { method: "GET", headers: {} })).body.toString("utf8");
    return [...first.items, ...second.items, file];
  };
  const rec = openTape({ record: path });
  const live = await walk(withTape(request, rec));
  rec.close();
  const text = readFileSync(path, "utf8");
  for (const leak of [token, "signed-value-0123456789"]) expect(text).not.toContain(leak);
  expect(await walk(withTape(request, openTape({ replay: path })))).toEqual(live);
});

test("a tape keeps the vendor's numbers and ordinary values, and masks a nested credential wherever it comes back", async () => {
  const path = join(scratch(), "t.ndjson");
  const nested = ["nested", "credential", "0123456789"].join("-");
  const request: Req = async (url) => {
    if (url.pathname.startsWith("/item/")) return { status: 200, headers: {}, body: Buffer.from(`{"id":1234567890123456789,"ratio":1.0,"enabled":"false","nick":""}`) };
    const body = `{"passwordRequired":"false","password":"","credentials":{"value":"${nested}"},"next":"/item/${nested}?k=${nested}"}`;
    return { status: 200, headers: {}, body: Buffer.from(body) };
  };
  const walk = async (req: Req) => {
    const first = z.object({ next: z.string() }).parse(JSON.parse((await req(new URL("https://vendor.test/start"), { method: "GET", headers: {} })).body.toString("utf8")));
    return (await req(new URL(`https://vendor.test${first.next}`), { method: "GET", headers: {} })).body.toString("utf8");
  };
  const rec = openTape({ record: path });
  const live = await walk(withTape(request, rec));
  rec.close();
  const text = readFileSync(path, "utf8");
  expect(text).not.toContain(nested);
  // Numbers keep their exact spelling; "false" and "" stay as they were.
  expect(text).toContain('1234567890123456789,\\"ratio\\":1.0,\\"enabled\\":\\"false\\",\\"nick\\":\\"\\"');
  expect(await walk(withTape(request, openTape({ replay: path })))).toBe(live);
});

test("a credential spelled another way in the JSON text, or held as a number, never reaches the tape", async () => {
  const path = join(scratch(), "t.ndjson");
  const slashed = ["https:", "", "vendor.test", "credential-path-0123456789"].join("/");
  const unicode = ["crédential", "0123456789"].join("-");
  const body = `{"secret":"${slashed.replace(/\//g, "\\/")}","api_key":${"9".repeat(12)},"client_secret":"${unicode.replace("é", "\\u00e9")}"}`;
  const rec = openTape({ record: path });
  await withTape(async () => ({ status: 200, headers: {}, body: Buffer.from(body) }), rec)(new URL("https://vendor.test/x"), { method: "GET", headers: {} });
  rec.close();
  const text = readFileSync(path, "utf8");
  for (const leak of ["credential-path-0123456789", "9".repeat(12), "0123456789"]) expect(text).not.toContain(leak);
});

test("a short credential under a credential-named key never reaches the tape, in a JSON or a form body", async () => {
  const path = join(scratch(), "t.ndjson");
  const short = ["zq", "7x"].join("");
  const rec = openTape({ record: path });
  const answer = async () => ({ status: 200, headers: {}, body: Buffer.from(`{"clientSecret":"${short}w","ok":true}`) });
  await withTape(answer, rec)(new URL("https://vendor.test/json"), { method: "POST", headers: { "content-type": "application/json" }, body: Buffer.from(`{"credential":"${short}","n":1}`) });
  await withTape(answer, rec)(new URL("https://vendor.test/form"), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: Buffer.from(`client_secret=${short}&grant=code`) });
  rec.close();
  const text = readFileSync(path, "utf8");
  expect(text).not.toContain(short);
  // Masked where it stands: the rest of the body keeps the vendor's exact text, a large id included.
  const big = join(scratch(), "big.ndjson");
  const exact = openTape({ record: big });
  await withTape(async () => ({ status: 200, headers: {}, body: Buffer.from(`{"credential": "${short}", "id": 9007199254740993}`) }), exact)(new URL("https://vendor.test/big"), { method: "GET", headers: {} });
  exact.close();
  const saved = readFileSync(big, "utf8");
  expect(saved).not.toContain(short);
  expect(saved).toContain('"id\\": 9007199254740993');
});

test("two calls under one key replay in the order they were made", async () => {
  const path = join(scratch(), "t.ndjson");
  let n = 0;
  let releaseFirst = (): void => undefined;
  const firstHeld = new Promise<void>((r) => (releaseFirst = r));
  const request: Req = async () => {
    const mine = ++n;
    // The first call answers only after the second has answered.
    if (mine === 1) await firstHeld;
    else releaseFirst();
    return { status: 200, headers: {}, body: Buffer.from(`{"n":${mine}}`) };
  };
  const rec = openTape({ record: path });
  const taped = withTape(request, rec);
  const u = new URL("https://vendor.test/same");
  await Promise.all([taped(u, { method: "GET", headers: {} }), taped(u, { method: "GET", headers: {} })]);
  rec.close();
  const play = withTape(request, openTape({ replay: path }));
  expect((await play(u, { method: "GET", headers: {} })).body.toString()).toBe('{"n":1}');
  expect((await play(u, { method: "GET", headers: {} })).body.toString()).toBe('{"n":2}');
});

// An MCP-backed source reads its vendor through its own connection's tools, not the kernel's HTTP request: the tool
// read is taped beside it, in the same format and with the same masking.

const TOOL_TOKEN = "cursor-0123456789abcdef";
const TOOL_SECRET = "key-0123456789abcdef-secret";

// A vendor that pages by a cursor token it hands out and answers a page's records in order.
function toolVendor() {
  const seen: string[] = [];
  const read = async (_connection: string, tool: string, args: unknown) => {
    seen.push(`${tool} ${JSON.stringify(args)}`);
    const cursor = typeof args === "object" && args !== null && "cursor" in args ? String(args.cursor) : undefined;
    return cursor === TOOL_TOKEN ? { kind: "ok", result: { issues: [{ id: "b" }] } } : { kind: "ok", result: { issues: [{ id: "a" }], endCursor: TOOL_TOKEN } };
  };
  return { seen, read };
}

const walkTools = async (read: (c: string, t: string, a: unknown) => Promise<unknown>) => {
  const first = await read("linear", "list_issues", { limit: 50, api_key: TOOL_SECRET });
  const next = typeof first === "object" && first !== null && "result" in first && typeof first.result === "object" && first.result !== null && "endCursor" in first.result ? first.result.endCursor : undefined;
  return [first, await read("linear", "list_issues", { limit: 50, api_key: TOOL_SECRET, cursor: next })];
};

test("a tool read records without its credentials and replays with no vendor", async () => {
  const path = join(scratch(), "t.ndjson");
  const live = toolVendor();
  const rec = openTape({ record: path });
  const recorded = await walkTools(withToolTape(live.read, rec));
  rec.close();
  expect(readFileSync(path, "utf8")).not.toContain(TOOL_SECRET);
  const replay = openTape({ replay: path });
  const none = toolVendor();
  const replayed = await walkTools(withToolTape(none.read, replay));
  expect(none.seen).toEqual([]);
  expect(JSON.stringify(replayed[1])).toBe(JSON.stringify(recorded[1]));
  expect(replay.unused()).toEqual([]);
});

test("an unrecorded read fails, naming it", async () => {
  const path = join(scratch(), "t.ndjson");
  const rec = openTape({ record: path });
  await withToolTape(toolVendor().read, rec)("linear", "list_issues", { limit: 50 });
  rec.close();
  await expect(withToolTape(toolVendor().read, openTape({ replay: path }))("linear", "list_projects", {})).rejects.toThrow(/tool linear\.list_projects/);
});

test("a credential a vendor echoes is masked in the recorded answer", async () => {
  const path = join(scratch(), "t.ndjson");
  const rec = openTape({ record: path });
  const echo = async (_c: string, _t: string, args: unknown) => ({ kind: "failed", error: `bad request ${JSON.stringify(args)}` });
  await withToolTape(echo, rec)("linear", "list_issues", { limit: 1, api_key: TOOL_SECRET });
  rec.close();
  expect(readFileSync(path, "utf8")).not.toContain(TOOL_SECRET);
});

// Two scopes read concurrently; the recording had `issues` finish before `changelog` read what it stored. A replay answers at once,
// so `changelog` can ask first: replayed in order it waits for its turn, and gets the answer recorded for it, not `issues`'.
test("an in-order replay holds a call until the calls recorded before it were asked", async () => {
  const path = join(scratch(), "jira.tools.ndjson");
  const rec = openTape({ record: path });
  const live = withToolTape(async (_c, tool, args) => ({ tool, args }), rec);
  for (const [tool, n] of [["search", 1], ["search", 2], ["changelog", 1]] as const) await live("jira", tool, { n });
  rec.close();

  const order: string[] = [];
  const play = withToolTape(async () => {
    throw new Error("no live read");
  }, openTape({ replay: path, inOrder: true }));
  const ask = async (tool: string, n: number) => void order.push(`${tool}${n}:${JSON.stringify(await play("jira", tool, { n }))}`);
  // The later-recorded read is asked first.
  await Promise.all([ask("changelog", 1), ask("search", 1).then(() => ask("search", 2))]);
  expect(order.map((o) => o.split(":")[0])).toEqual(["search1", "search2", "changelog1"]);

  // Without the order, the same race answers the later read first.
  const loose = withToolTape(async () => {
    throw new Error("no live read");
  }, openTape({ replay: path }));
  const got: string[] = [];
  await Promise.all([loose("jira", "changelog", { n: 1 }).then(() => got.push("changelog")), loose("jira", "search", { n: 1 }).then(() => got.push("search"))]);
  expect(got).toEqual(["changelog", "search"]);
});

test("an in-order replay that is never asked for an earlier line fails naming it", async () => {
  const path = join(scratch(), "jira.tools.ndjson");
  const rec = openTape({ record: path });
  const live = withToolTape(async () => ({}), rec);
  await live("jira", "search", {});
  await live("jira", "changelog", {});
  rec.close();
  const play = withToolTape(async () => ({}), openTape({ replay: path, inOrder: true, waitMs: 50 }));
  await expect(play("jira", "changelog", {})).rejects.toThrow(/waited 50 ms for tool jira\.search/);
});

// Counts and the faults injected, never a key list (the capture is private).
const summary = (r: ReplayReport) => ({ liveSince: r.liveSince, expected: r.expected, missing: r.events.missing.length, extra: r.events.extra.length, twice: r.events.twice.length, day0Wrong: r.day0Wrong.length, rows: { missing: r.rows.missing.length, extra: r.rows.extra.length, baselineWrong: r.rows.baselineWrong.length, dataWrong: r.rows.dataWrong.length }, injected: r.injected, scopes: r.scopes });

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
  // The two replays are independent worlds: run side by side. The dead-cursor fault is injected in the full replay (asserted below).
  const [news, mid] = await Promise.all([
    replayCapture(cap, { faults: { late: true, deadCursor: true, deadline: true, dupPush: true }, pageSize: 20 }),
    replayCapture(cap, { faults: { deadCursor: true }, mid: true, pageSize: 20 }),
  ]);
  expect(summary(news)).toMatchObject({ missing: 0, extra: 0, twice: 0, rows: { missing: 0, extra: 0, baselineWrong: 0, dataWrong: 0 } });
  expect(news.expected).toEqual({ events: 240, rows: 80 });
  // Each fault fired at least once.
  expect(Math.min(news.injected.deadCursor, news.injected.deadline, news.injected.late, news.injected.pushed)).toBeGreaterThan(0);
  // From mid-capture: the half before `live_since` is the first connect's Day 0, announced once with `day0` and kept baseline
  // (checked by `clean`).
  expect(clean(mid)).toBe(true);
  expect(mid.expected.events).toBe(240);
}, 240_000);

// The private capture (every day from 2026-12-03), run locally before the PR is marked ready: AIDENHQ_CAPTURE_DIR names it.
const PRIVATE = process.env.AIDENHQ_CAPTURE_DIR;
test.skipIf(!PRIVATE)("the private capture replays with no gaps or duplicates", async () => {
  const dir = PRIVATE ?? "";
  const days = (process.env.AIDENHQ_CAPTURE_DAYS ?? "2026-12-03,2026-12-04,2026-12-05,2026-12-06").split(",");
  const cap = readCapture(dir, days);
  console.log("capture", JSON.stringify({ days, events: cap.events.length, rows: cap.rows.length, capped: cap.capped, repeated: cap.repeated.length, reoffers: cap.reoffers.length }));
  for (const mid of [false, true]) {
    const r = await replayCapture(cap, { faults: { late: true, deadCursor: true, deadline: true, dupPush: true }, mid, pageSize: 1000 });
    console.log("replay", JSON.stringify(summary(r)));
    expect(clean(r)).toBe(true);
  }
}, 7_200_000);

// The recorded-tape seam end to end: a fixture source module recorded against a fake vendor through the real module host,
// then replayed from that tape with no vendor at all, at the same kernel clock, gives the same rows and events.
test("a ported source replays its recorded tape through the module host", async () => {
  const path = join(scratch(), "lister.ndjson");
  const T = new Date("2026-12-03T10:00:00.000Z");
  const pages: Record<string, unknown> = {
    "": { items: [{ id: "i1", title: "one", updated_at: "2026-12-03T10:00:01.000Z" }], next: "p2" },
    p2: { items: [{ id: "i2", title: "two", updated_at: "2026-12-03T10:00:02.000Z" }], high: "2026-12-03T10:00:02.000Z" },
  };
  const seen: string[] = [];
  const vendor = async (url: URL, o: { headers: Record<string, string> }) => {
    seen.push(`${url.pathname}?${url.searchParams.toString()} ${o.headers.authorization ?? ""}`);
    return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(pages[url.searchParams.get("page") ?? ""] ?? { items: [] })) };
  };
  const dir = new URL("../fixtures/modules/sources/lister", import.meta.url).pathname;
  const recorded = await runSourceTape({ dir, source: "listed", account: "a", tape: { record: path }, now: T, vendor, credential: { authorization: "Bearer live-token-0123456789abcdef" } });
  expect(seen[0]).toBe(`/api/items?since=${encodeURIComponent(T.toISOString()).replace(/%20/g, "+")} Bearer live-token-0123456789abcdef`);
  expect(recorded.output.events).toHaveLength(2);
  expect(recorded.output.tables.item?.rows).toHaveLength(2);
  expect(readFileSync(path, "utf8")).not.toContain("live-token");
  const replayed = await runSourceTape({ dir, source: "listed", account: "a", tape: { replay: path }, now: T });
  expect(replayed.output).toEqual(recorded.output);
  expect(replayed.unused).toEqual([]);
}, 120_000);

import type { Json } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { openTape, withTape } from "../../src/sources/index.ts";
import { compareMappers, isEmpty, tapeFetch, type Output } from "../fixtures/compare-mappers.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "ahq-tape-"));

// A vendor behind the kernel's request: one list endpoint, paged, and a token it must never see on a tape.
function vendor() {
  const seen: string[] = [];
  const request = async (url: URL, o: { method: string; headers: Record<string, string>; body?: Buffer }) => {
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
async function portedMapper(request: ReturnType<typeof vendor>["request"], o: { drop?: string; add?: string } = {}): Promise<Output> {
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
});

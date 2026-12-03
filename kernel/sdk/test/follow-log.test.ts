import { test } from "node:test";
import assert from "node:assert/strict";
import { followLog, type LogPage } from "../src/follow-log.ts";

test("followLog: starts at the log's end, pages while `more`, reports a gap, and a running pump is joined", async () => {
  const urls: string[] = [];
  const pages: Record<string, LogPage> = {
    "": { events: [], next: 10, gap: false },
    "10": { events: [{ seq: 11, connection: "github", resource: "a/b", id: "1", kind: "push" }], next: 11, gap: true, more: true },
    "11": { events: [{ seq: 12, connection: "github", resource: "a/c", id: "2", kind: "push" }], next: 12, gap: false },
    "12": { events: [], next: 12, gap: false },
  };
  const kernel = { call: async (_m: string, url: string) => { urls.push(url); await new Promise((r) => setTimeout(r, 5)); return pages[new URL(url, "http://k").searchParams.get("after") ?? ""]; } };
  const seen: string[] = [], said: string[] = [];
  const pump = followLog(kernel, { connection: "github", limit: 200, onStart: () => void said.push("start"), onGap: () => void said.push("gap"), onEvents: (es) => void seen.push(...es.map((e) => e.resource)) });
  const [a, b] = [pump(), pump()];
  assert.equal(a, b);
  assert.equal(await a, 2);
  assert.deepEqual(seen, ["a/b", "a/c"]);
  assert.deepEqual(said, ["start", "gap"]);
  assert.equal(urls[0], "/v1/events/log?connection=github&limit=200");
  assert.equal(await pump(), 0);
  assert.equal(urls.at(-1), "/v1/events/log?connection=github&limit=200&after=12");
});

test("followLog: one pump reads at most maxPages; the next goes on from the cursor", async () => {
  let n = 0;
  const kernel = { call: async () => ({ events: [{ seq: ++n }], next: n, gap: false, more: true }) };
  const pump = followLog(kernel as never, { connection: "*", maxPages: 3, onEvents: () => {} });
  assert.equal(await pump(), 3);
  assert.equal(await pump(), 3);
});

import assert from "node:assert/strict";
import test from "node:test";
import { PaperclipError, paperclipClient } from "../src/paperclip.ts";

test("each lane routes through the kernel as its caller, and an error carries the status and body", async () => {
  const seen: { path: string; method?: string; auth: string; extra: string }[] = [];
  const fetcher: any = async (url: URL, init: { method?: string; headers: Record<string, string> }) => {
    seen.push({ path: url.pathname, method: init.method, auth: init.headers.authorization, extra: init.headers["x-extra"] });
    return url.pathname.endsWith("/missing") ? new Response(JSON.stringify({ error: "no such task", details: 1 }), { status: 404 }) : new Response('{"ok":true}');
  };
  const opts = { url: "http://kernel:3130", token: "t", fetcher, headers: () => ({ "x-extra": "1" }) };
  await paperclipClient({ ...opts, lane: "owner" }).request("GET", "/api/issues/1");
  await paperclipClient({ ...opts, lane: "owner" }).request("PATCH", "/api/issues/1", { status: "done" });
  await paperclipClient({ ...opts, lane: "agent" }).request("GET", "/api/issues/1");
  await paperclipClient({ ...opts, lane: "direct" }).request("GET", "/api/issues/1");
  assert.deepEqual(seen.map((s) => s.path), ["/v1/cp/read/api/issues/1", "/v1/cp/owner/api/issues/1", "/v1/cp/agent/api/issues/1", "/api/issues/1"]);
  assert.ok(seen.every((s) => s.auth === "Bearer t" && s.extra === "1"));
  const err = await paperclipClient({ ...opts, lane: "agent" }).request("GET", "/api/issues/missing?x=1").catch((e: unknown) => e) as any;
  assert.ok(err instanceof PaperclipError);
  assert.equal(err.status, 404);
  assert.deepEqual(err.body, { error: "no such task", details: 1 });
  assert.equal(err.message, "Paperclip GET /api/issues/missing → 404: no such task");
});

test("a GET rides out a Paperclip restart (503, then a refused connection) and a write is sent once", async () => {
  let calls = 0;
  const fetcher: any = async () => {
    calls++;
    if (calls === 1) return new Response('{"error":"restarting"}', { status: 503, headers: { "retry-after": "0" } });
    if (calls === 2) throw new TypeError("fetch failed");
    return new Response('{"ok":true}');
  };
  const c = paperclipClient({ url: "http://kernel:3130", token: "t", lane: "owner", fetcher });
  assert.deepEqual(await c.request("GET", "/api/agents"), { ok: true });
  assert.equal(calls, 3);
  calls = 0;
  const err = await c.request("POST", "/api/issues", {}).catch((e: unknown) => e) as any;
  assert.equal(err.status, 503);
  assert.equal(calls, 1);
});

test("a retry's own timeout is bounded by what is left of the restart deadline, so a stall can't outlast it", async () => {
  const real = AbortSignal.timeout;
  const caps: number[] = [];
  (AbortSignal as any).timeout = (ms: number) => (caps.push(ms), real.call(AbortSignal, ms));
  let calls = 0;
  const fetcher: any = async () => {
    calls++;
    if (calls === 1) return new Response('{"error":"restarting"}', { status: 503, headers: { "retry-after": "0" } });
    return new Response('{"ok":true}');
  };
  try {
    const c = paperclipClient({ url: "http://kernel:3130", token: "t", lane: "owner", fetcher, timeoutMs: 60_000 });
    assert.deepEqual(await c.request("GET", "/api/agents"), { ok: true });
  } finally {
    (AbortSignal as any).timeout = real;
  }
  // The first attempt keeps the caller's 60 s; the retry is capped at the restart deadline, not given another 60 s.
  assert.equal(caps[0], 60_000);
  assert.ok(caps[1]! <= 20_000 && caps[1]! > 0, `retry cap ${caps[1]}`);
});

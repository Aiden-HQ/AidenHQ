import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { labelRoute, startHttp, type Http } from "../../src/http/index.ts";
import { mountHttpTimings } from "../../src/runtime/index.ts";

// How the listener delivers: the page is checked again each time and the fingerprinted files are kept for good (B2), every answer says how
// long it took and the updater can read the per-route numbers behind the probe key (B3).

let http: Http | undefined;
afterEach(async () => {
  await http?.stop();
  http = undefined;
});

function site() {
  const web = mkdtempSync(join(tmpdir(), "ahq-web-"));
  mkdirSync(join(web, "assets"));
  writeFileSync(join(web, "index.html"), "<!doctype html><script type=module src=/assets/index-abc.js></script>");
  writeFileSync(join(web, "sw.js"), "// worker");
  writeFileSync(join(web, "assets", "index-abc.js"), "console.log(1)");
  http = startHttp({ port: 0, webDir: web, headers: { "x-test": "1" } });
  return http;
}

test("the page and the worker revalidate with a validator, fingerprinted files are immutable, a matching validator gets a 304", async () => {
  const h = site();
  for (const path of ["/", "/setup", "/index.html", "/sw.js"]) {
    const r = await fetch(`${h.url}${path}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(r.headers.get("x-test")).toBe("1");
    const again = await fetch(`${h.url}${path}`, { headers: { "if-none-match": r.headers.get("etag") ?? "" } });
    expect(again.status).toBe(304);
    expect(again.headers.get("cache-control")).toBe("no-cache");
  }
  const asset = await fetch(`${h.url}/assets/index-abc.js`);
  expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  const stale = await fetch(`${h.url}/sw.js`, { headers: { "if-none-match": 'W/"other"' } });
  expect(stale.status).toBe(200);
});

test("every answer carries Server-Timing, and the numbers are per route template, never per path", async () => {
  const h = site();
  h.route("GET", "/v1/things/:id", (_req, p) => Response.json({ id: p.id }));
  h.catchAll(async (req) => {
    if (new URL(req.url).pathname.startsWith("/api/board-thing/")) labelRoute(req, "GET /api/board-thing/:id");
    return Response.json({ ok: true });
  });
  for (const id of ["a", "b", "c"]) expect((await fetch(`${h.url}/v1/things/${id}`)).headers.get("server-timing")).toMatch(/^total;dur=[\d.]+, route;desc="GET \/v1\/things\/:id"$/);
  await fetch(`${h.url}/api/board-thing/9`);
  await fetch(`${h.url}/api/nobody-home-1`);
  await fetch(`${h.url}/assets/index-abc.js`);
  const text = h.metrics();
  expect(text).toContain('aidenhq_http_request_duration_seconds_count{route="GET /v1/things/:id"} 3');
  expect(text).toContain('aidenhq_http_request_duration_seconds_count{route="GET /api/board-thing/:id"} 1');
  expect(text).toContain('aidenhq_http_request_duration_seconds_count{route="static"} 1');
  expect(text).toContain('aidenhq_http_request_duration_seconds_count{route="other"} 1');
  // A path a visitor made up is never a label.
  expect(text).not.toContain("nobody-home");
  expect(text).not.toMatch(/route="GET \/v1\/things\/[abc]"/);
});

test("the route timings are read behind the probe key alone", async () => {
  const h = site();
  mountHttpTimings(h, { probeKey: "k".repeat(32) });
  expect((await fetch(`${h.url}/v1/http-timings`)).status).toBe(404);
  expect((await fetch(`${h.url}/v1/http-timings`, { headers: { "x-aidenhq-probe": "wrong" } })).status).toBe(404);
  const ok = await fetch(`${h.url}/v1/http-timings`, { headers: { "x-aidenhq-probe": "k".repeat(32) } });
  expect(ok.status).toBe(200);
  expect(await ok.text()).toContain("# TYPE aidenhq_http_request_duration_seconds histogram");
});

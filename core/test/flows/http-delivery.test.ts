import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttp, type Http } from "../../src/http/index.ts";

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

test("every answer carries Server-Timing, labelled by route template, never by path", async () => {
  const h = site();
  h.route("GET", "/v1/things/:id", (_req, p) => Response.json({ id: p.id }));
  // A Board route is registered like any other, so its label is its pattern too.
  h.route("GET", "/api/board-thing/:id", () => Response.json({ ok: true }), { json: true });
  const route = async (path: string) => /route;desc="([^"]*)"/.exec((await fetch(`${h.url}${path}`)).headers.get("server-timing") ?? "")?.[1];
  for (const id of ["a", "b", "c"]) expect((await fetch(`${h.url}/v1/things/${id}`)).headers.get("server-timing")).toMatch(/^total;dur=[\d.]+, route;desc="GET \/v1\/things\/:id"$/);
  expect(await route("/api/board-thing/9")).toBe("GET /api/board-thing/:id");
  // A path a visitor made up is never a label, and its 404 is the Board's JSON.
  expect(await route("/api/nobody-home-1")).toBe("other");
  const missing = await fetch(`${h.url}/api/nobody-home-2`);
  expect([missing.status, await missing.json()]).toEqual([404, { code: "not_found", why: "no such route" }]);
  expect(await route("/assets/index-abc.js")).toBe("static");
});

// Bun's own cut is 10 s and says nothing to the log or telemetry: a Board read that a loaded host answered later failed every
// time it was asked, and left no trace. Real time (Bun checks idle sockets on a coarse tick), so all run at once.
test("an answer slower than ten seconds still arrives, and a request the listener cuts is logged by its route as it is cut", async () => {
  // sleep: Bun's idle cut is measured in real time, so the handlers take real time.
  const slow = (ms: number) => async () => (await Bun.sleep(ms), Response.json({ ok: true }));
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  const patient = startHttp({ port: 0 });
  http = startHttp({ port: 0, idleTimeout: 1 });
  try {
    patient.route("GET", "/api/slow", slow(16_000));
    // Never ends: the cut is told without it.
    http.route("GET", "/api/things/:id", () => new Promise<Response>(() => undefined));
    const [late, cut, left] = await Promise.allSettled([
      fetch(`${patient.url}/api/slow`),
      fetch(`${http.url}/api/things/secret-id`),
      // A caller that leaves long before the cut is due is no error.
      fetch(`${patient.url}/api/slow`, { signal: AbortSignal.timeout(500) }),
    ]);
    expect(late.status === "fulfilled" && late.value.status).toBe(200);
    expect([cut.status, left.status]).toEqual(["rejected", "rejected"]);
    expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^http: GET \/api\/things\/:id got no answer: the connection closed after \d+ s$/)]);
  } finally {
    await patient.stop();
    errors.mockRestore();
  }
}, 30_000);

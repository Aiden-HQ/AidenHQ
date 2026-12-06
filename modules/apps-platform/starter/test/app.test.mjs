// End to end: build the app, serve it, and check what a browser gets: the page with a strict CSP whose nonce matches the
// page's, the built assets from 'self', the client routes, the health check and the example API (read, write, refuse).
// (How it looks and behaves is checked in a browser with ui-review; see the README.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("built app: page, CSP, assets, routes, health and API", async () => {
  const dist = mkdtempSync(join(tmpdir(), "app-dist-"));
  execFileSync(join(root, "node_modules/.bin/vite"), ["build", "--outDir", dist, "--emptyOutDir", "--logLevel", "error"], { cwd: root, stdio: "inherit" });
  process.env.DIST_DIR = dist;
  const { server, recordStatus, recordError } = await import("../server.mjs");
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/?status=late`);
    assert.equal(res.status, 200);
    const html = await res.text(), policy = res.headers.get("content-security-policy");
    assert.match(policy, /script-src 'self';/);
    const nonce = /style-src 'self' 'nonce-([^']+)'/.exec(policy)?.[1];
    assert.ok(nonce, "style-src allows 'self' and a nonce");
    assert.doesNotMatch(policy, /unsafe-inline|https?:/);
    assert.ok(html.includes(`<meta name="csp-nonce" content="${nonce}"`), "the page carries the header's nonce");
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, "no inline script");
    for (const src of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) {
      const a = await fetch(base + src[1]);
      assert.equal(a.status, 200, src[1]);
      assert.match(a.headers.get("content-type"), /javascript|css/);
      // The library is a menu: only what the app imports is built. The example page doesn't use these.
      if (src[1].endsWith(".js")) {
        const slots = new Set([...(await a.text()).matchAll(/"data-slot":[`"']([\w-]+)/g)].map((m) => m[1]));
        assert.ok(slots.has("sheet-content") && slots.has("table"), "the components the page uses are built");
        for (const unused of ["tabs-list", "card-header", "breadcrumb", "sidebar-wrapper", "dialog-content", "toggle-group", "avatar"])
          assert.ok(!slots.has(unused), `the bundle carries ${unused}, which the example page doesn't import`);
      }
    }
    assert.equal((await fetch(`${base}/theme.js`)).status, 200);
    assert.equal((await fetch(`${base}/catalog`)).status, 404, "the catalog is a dev-only preview, never an app route");
    for (const route of ["/teams"]) assert.equal((await fetch(base + route)).status, 200, `${route} is a client route, so a reload of it answers 200`);
    assert.equal((await fetch(`${base}/no-such-page`)).status, 404);
    // The feature map ui-review reviews by default: its pages and stateful URLs all load (200), not the 404 page.
    const map = JSON.parse(readFileSync(join(root, "feature-map.json"), "utf8"));
    assert.ok(map.pages.length >= 3, "the starter's feature map lists its pages and stateful URLs");
    for (const { path } of map.pages) {
      assert.match(path, /^\//, `feature-map.json path ${path} is app-relative`);
      assert.equal((await fetch(base + path)).status, 200, `feature-map.json ${path} loads`);
    }
    assert.ok(map.pages.filter((p) => p.path.includes("?")).length >= 2, "at least two stateful URLs");

    // The error checks are present from startup and clean: a fresh instance reports both, passing, with count 0.
    const clean = await fetch(`${base}/api/health`);
    assert.equal(clean.status, 200);
    assert.deepEqual(await clean.json(), {
      ok: true,
      checks: [
        { name: "http-5xx", ok: true, count: 0, sample: null },
        { name: "unhandled-errors", ok: true, count: 0, sample: null },
      ],
    });
    const { items } = await (await fetch(`${base}/api/items`)).json();
    assert.ok(items.length >= 10 && items.every((i) => i.source?.url), "sample projects, each with its source");
    const patch = (body, type = "application/json") => fetch(`${base}/api/items/${items[0].id}`, { method: "PATCH", headers: { "content-type": type }, body });
    const saved = await (await patch(JSON.stringify({ status: "late" }))).json();
    assert.equal(saved.status, "late");
    assert.match(saved.history[0].text, /to Late$/);
    assert.equal((await patch(JSON.stringify({ status: "bogus" }))).status, 400);
    assert.equal((await patch("status=late", "application/x-www-form-urlencoded")).status, 415);
    assert.equal((await fetch(`${base}/api/items/nope`)).status, 404);
    // Invalid input is the API's own 400, never an unhandled error that turns the health checks.
    assert.equal((await patch("null")).status, 400, "a JSON null body is refused, not a 500");
    assert.deepEqual((await (await fetch(`${base}/api/health`)).json()).checks.map((c) => c.count), [0, 0]);

    // A path that only repeats the separator is a path, not an authority: it is the app's 404 and counts nothing (a
    // request target `new URL` would read as an authority and throw is exactly the kind of client input that must not turn
    // the checks).
    assert.equal(await rawStatus(server.address().port, "//"), 404, "`//` is an unknown path, not a server error");
    assert.deepEqual((await (await fetch(`${base}/api/health`)).json()).checks.map((c) => c.count), [0, 0]);

    // A 5xx response turns http-5xx on its own, and an error reaching the top-level catch turns both: its own 500 counts once
    // as a 5xx (the catch is not counted a second time) and its class is the sample. recordStatus and recordError are the
    // plain exports the request path itself calls (the response's `finish` hook and the catch), so no test-only route is
    // added to the served app.
    recordStatus(503);
    recordError(new TypeError("Invalid URL"));
    const failed = await fetch(`${base}/api/health`);
    assert.equal(failed.status, 200);
    const body = await failed.json();
    assert.equal(body.ok, true, "a failing check is a finding, never an outage");
    assert.deepEqual(body.checks.map(({ name, ok, count }) => ({ name, ok, count })), [
      { name: "http-5xx", ok: false, count: 1 },
      { name: "unhandled-errors", ok: false, count: 1 },
    ]);
    assert.equal(body.checks[1].sample, "TypeError", "the sample is the error's class, not its message");

    // The sample goes out on the unauthenticated health route, so the error's message never does: a database error quotes the
    // value it rejected (here a person's name and email), and the sample must carry only the error's class or code.
    recordError(Object.assign(new Error("Key (owner)=(Ana Silva) already exists: ana.silva@example.com"), { code: "23505" }));
    const sample = (await (await fetch(`${base}/api/health`)).json()).checks[1].sample;
    assert.equal(sample, "23505", "the sample is the error's code");
    for (const secret of ["Ana Silva", "ana.silva", "example.com", "already exists"]) assert.ok(!sample.includes(secret), `${secret} never reaches the sample`);

    // A client that drops mid-upload is the client's stop, not a server failure: the catch sees the abort but counts and logs
    // nothing, so one interrupted request cannot turn the checks for 15 minutes.
    const before = (await (await fetch(`${base}/api/health`)).json()).checks.map((c) => c.count);
    await dropUpload(server, items[0].id);
    const after = (await (await fetch(`${base}/api/health`)).json()).checks.map((c) => c.count);
    assert.deepEqual(after, before, "an interrupted upload is not counted as an unhandled error");

    // The window rolls: 15 minutes on, the burst has aged out and both checks are clean again.
    const { healthChecks } = await import("../server.mjs");
    assert.deepEqual(healthChecks(Date.now() + 15 * 60_000 + 1), [
      { name: "http-5xx", ok: true, count: 0, sample: null },
      { name: "unhandled-errors", ok: true, count: 0, sample: null },
    ]);
  } finally {
    server.close();
    rmSync(dist, { recursive: true, force: true });
  }
});

/**
 * A PATCH whose body is cut short: the client writes half of it, then closes the socket once the server has the request. Resolves
 * when the server's request closed and its handler ran, so the counters are read after the abort was handled; a socket that
 * fails first, or a server that never sees the request, rejects instead of hanging.
 */
const dropUpload = (server, id) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the server never saw the interrupted upload")), 5_000);
    server.once("request", (req) => {
      req.once("close", () => {
        clearTimeout(timer);
        setImmediate(resolve);
      });
      setImmediate(() => socket.destroy());
    });
    const socket = connect(server.address().port, "127.0.0.1", () => {
      socket.write(`PATCH /api/items/${id} HTTP/1.1\r\nhost: localhost\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{"status":`);
    });
    socket.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

/** One HTTP/1.1 request with the target written as given (fetch normalises it), answered with its status code. */
const rawStatus = (port, target) =>
  new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${target} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n`));
    let data = "";
    socket.on("data", (chunk) => (data += chunk));
    socket.on("error", reject);
    socket.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1])));
  });

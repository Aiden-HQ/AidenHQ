import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { netPolicy } from "../../src/modhost/index.ts";
import { hostWorld, probe, type HostWorld } from "../modhost-world.ts";

// A vendor whose diagnostic answer echoes the request's Authorization header, in its body and a header.
let vendor: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  vendor = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    // `/escaped` answers as a serializer that escapes `/` would: the key is in the JSON only in its escaped form.
    fetch: (req) =>
      new URL(req.url).pathname === "/escaped"
        ? new Response(`{"saw":"${(req.headers.get("authorization") ?? "").replaceAll("/", "\\/")}"}`, { headers: { "content-type": "application/json" } })
        : Response.json({ saw: req.headers.get("authorization") }, { headers: { "x-debug-auth": req.headers.get("authorization") ?? "" } }),
  });
});
afterAll(() => vendor.stop(true));
const net = () => netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true });

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

test("a sign-in's credential the vendor echoes is cut out of the answer the module gets", async () => {
  h = await hostWorld({ net: net(), credentials: { "probe-vendor/a": { authorization: "Bearer vendor-token-echoed" } } });
  const out = await probe(h, [{ fn: "http.fetch", args: { url: `http://vendor.test:${vendor.port}/debug`, credential: true } }], { ref: { bound: { connection: "probe-vendor", account: "a" } } });
  expect(out).toMatchObject({ ok: true, value: [{ ok: { status: 200, body: "{\"saw\":\"<redacted>\"}", headers: { "x-debug-auth": "<redacted>" } } }] });
  expect(JSON.stringify(out)).not.toContain("vendor-token-echoed");
  expect(JSON.stringify(out)).toContain("<redacted>");
}, 30_000);

test("a credential echoed JSON-escaped is cut out too", async () => {
  h = await hostWorld({ net: net(), credentials: { "probe-vendor/a": { authorization: "Bearer vendor/token/escaped" } } });
  const out = await probe(h, [{ fn: "http.fetch", args: { url: `http://vendor.test:${vendor.port}/escaped`, credential: true } }], { ref: { bound: { connection: "probe-vendor", account: "a" } } });
  expect(JSON.stringify(out)).not.toContain("token");
  expect(JSON.stringify(out)).toContain("<redacted>");
}, 30_000);

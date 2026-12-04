import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bearer, env, json, readJson, readSecretFile } from "../src/service-kit.ts";

test("service-kit: settings from NAME_FILE or NAME, secret files, bearer, and a JSON body with its size cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "service-kit-"));
  writeFileSync(join(dir, "s"), " secret\n");
  process.env.KIT_TEST_FILE = join(dir, "s");
  process.env.KIT_PLAIN = " plain ";
  assert.equal(env("KIT_TEST"), "secret");
  assert.equal(env("KIT_PLAIN"), "plain");
  process.env.KIT_GONE_FILE = join(dir, "missing");
  assert.equal(env("KIT_GONE"), "");
  assert.equal(readSecretFile(join(dir, "s")), "secret");
  assert.equal(readSecretFile(join(dir, "missing")), undefined);
  const server = createServer(async (req, res) => {
    if (!bearer(req, "k")) return json(res, 401, { error: "unauthorized" });
    try { json(res, 200, { got: (await readJson(req, 20)) ?? null }); } catch (e) { json(res, (e as { status?: number }).status ?? 400, { error: String((e as Error).message) }); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (body: string, auth = "Bearer k") => fetch(url, { method: "POST", headers: { authorization: auth }, body });
  try {
    assert.equal((await post("{}", "Bearer x")).status, 401);
    const ok = await post('{"a":1}');
    assert.deepEqual([ok.status, ok.headers.get("cache-control"), await ok.json()], [200, "no-store", { got: { a: 1 } }]);
    assert.deepEqual(await (await post("")).json(), { got: null });
    assert.equal((await post(JSON.stringify({ a: "x".repeat(40) }))).status, 413);
  } finally {
    server.close();
  }
});

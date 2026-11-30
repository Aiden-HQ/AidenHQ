// POST /v1/builds/app: only a module holding kernel.app-build (apps-platform) asks the kernel to build a local module's app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openRecords } from "../src/records.ts";
import { createBackplane } from "../src/backplane.ts";
import { serve } from "./helpers.ts";

test("a module without kernel.app-build gets 403; the one with it reaches the build", async (t) => {
  const who = { apps: { kind: "module", module: "apps-platform", roles: ["kernel.app-build"] }, other: { kind: "module", module: "other", roles: [] } };
  const built: unknown[] = [];
  const bp = createBackplane({ records: openRecords(":memory:"), whoami: async (k) => who[k] ?? Promise.reject(new Error("no")), asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({ agents: {} }), appBuild: async (b) => (built.push(b), { image: "aidenhq-local/app-x-web:0123456789abcdef" }) });
  const { s, url } = await serve(bp);
  t.after(() => s.close());
  const post = (key: string) => fetch(`${url}/v1/builds/app`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ app: "x", service: "web" }) });
  assert.equal((await post("other")).status, 403);
  assert.equal(built.length, 0);
  assert.deepEqual(await (await post("apps")).json(), { image: "aidenhq-local/app-x-web:0123456789abcdef" });
});

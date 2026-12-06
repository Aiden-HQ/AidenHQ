import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureEnvelope } from "../src/ingress-capture.ts";

const env = { source: "slack", account: "bot", transport: "socket" as const, raw: { event: { text: "hi" } } };

test("default-off: no capture directory creates no file or directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "capture-off-"));
  const dir = join(root, "ingress-capture");
  const pending = captureEnvelope(dir, env);
  assert.ok(pending instanceof Promise, "returns at once: the caller's ack never waits on it");
  await pending;
  assert.equal(existsSync(dir), false);
  assert.deepEqual(readdirSync(root), []);
});

test("capture writes one line per envelope in call order when enabled, prunes old days, and a write error does not reject", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "capture-on-")), "ingress-capture");
  mkdirSync(dir);
  writeFileSync(join(dir, "2026-11-20.ndjson"), "{}\n");
  writeFileSync(join(dir, "2026-11-30.ndjson"), "{}\n");
  const now = () => new Date("2026-12-06T10:00:00Z");
  await captureEnvelope(dir, env, { now });
  await captureEnvelope(dir, { ...env, transport: "http", raw: { n: 2 } }, { now });
  const file = join(dir, "2026-12-06.ndjson");
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.transport, l.raw]), [["socket", env.raw], ["http", { n: 2 }]]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir).sort(), ["2026-11-30.ndjson", "2026-12-06.ndjson"]);

  const burst = Array.from({ length: 30 }, (_, i) => captureEnvelope(dir, { ...env, raw: { i } }, { now }));
  await burst.at(-1);
  const order = readFileSync(file, "utf8").trim().split("\n").slice(2).map((l) => JSON.parse(l).raw.i);
  assert.deepEqual(order, burst.map((_, i) => i), "appended in call order, never overtaking one another");

  chmodSync(file, 0o400);
  const logged: string[] = [];
  await captureEnvelope(dir, env, { now, log: (m) => logged.push(m) });
  assert.deepEqual(logged, ["ingress capture failed"]);
});

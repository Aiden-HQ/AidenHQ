// Switching the model provider (provider-switch.ts) and waking what a plan pause cut off (parked.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createProviderSwitch } from "../src/provider-switch.ts";
import { wakeParked } from "../src/parked.ts";
import { swapsFor } from "../src/provider-switch.ts";
import { createModelStep } from "../src/model-step.ts";
import { readFileSync } from "node:fs";
import type { Adapter } from "../src/gateway/providers.ts";
import type { ProviderState } from "../sdk/src/provider.ts";

const picks = (m: string) => ({ default: { model: m, effort: "" }, checker: { model: m, effort: "" }, advisor: { model: m, effort: "" } });
const rig = (o: { probe?: true | { message: string } } = {}) => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, agent TEXT, task TEXT, engine TEXT, state TEXT, session TEXT, profile TEXT, authority TEXT, ended INTEGER, at INTEGER)");
  db.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT, state TEXT)");
  let state: ProviderState = { provider: "openrouter", picks: { openrouter: picks("~deepseek/x") } };
  const log: string[] = [];
  const adapter = (id: string) => ({ id, unready: () => undefined, probe: async () => o.probe ?? true }) as unknown as Adapter;
  const sw = createProviderSwitch({
    db, adapters: () => [adapter("openrouter"), adapter("chatgpt")],
    gw: { provider: () => state, setProvider: (s) => { state = s; log.push("write"); }, paused: () => state.paused, unpause: () => { delete state.paused; }, inflight: () => 0 },
    stop: (id) => { db.prepare("UPDATE jobs SET state = 'cancelled' WHERE id = ?").run(id); log.push(`stop ${id}`); },
    parked: () => log.push("parked"), restart: () => log.push("restart"), log: () => {}, wait: async () => {}, now: Date.now,
  });
  return { db, sw, log, state: () => state };
};
const next = (): ProviderState => ({ provider: "chatgpt", picks: { chatgpt: picks("gpt-6-luna") }, ready: "now" });
const settled = async (sw: ReturnType<typeof rig>["sw"]) => { for (let i = 0; i < 50 && sw.status().state === "draining"; i++) await new Promise((r) => setTimeout(r, 5)); return sw.status(); };

test("switch drops resumable sessions", async () => {
  const r = rig();
  r.db.exec(`INSERT INTO jobs VALUES ('j1', 'a', 't1', 'codex-openrouter', 'done', 'sess-1', 'engineer', '{}', 1, 1),
    ('j2', 'a', 't2', 'codex-openrouter', 'running', 'sess-2', 'session', '{}', NULL, 2)`);
  r.db.exec("INSERT INTO wakes VALUES ('w1', 't1', 'open')");
  const started = await r.sw.start(next());
  assert.equal(started.state, "draining", JSON.stringify(started));
  assert.equal(r.sw.switching(), true); // new admissions wait while it drains
  assert.equal((await settled(r.sw)).state, "done");
  // The session job was ended at a quiet moment, every session is cleared, the new provider is written once, then the kernel restarts.
  assert.deepEqual(r.log, ["stop j2", "write"]);
  assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE session IS NOT NULL").get()!.n, 0);
  assert.equal(r.db.prepare("SELECT state FROM wakes WHERE key = 'w1'").get()!.state, "open");
  assert.equal(r.state().provider, "chatgpt");
  assert.equal(r.sw.switching(), true); // admissions and checks stay held until the restart hands over
  await new Promise((ok) => setTimeout(ok, 600));
  assert.equal(r.log.at(-1), "restart");
});

test("a target that fails its probe, or is already active, is not switched to", async () => {
  const bad = rig({ probe: { message: "401" } });
  const a = await bad.sw.start(next());
  assert.match(a.blocked![0]!, /didn't answer a test call: 401/);
  assert.equal(bad.sw.switching(), false);
  assert.equal(bad.state().provider, "openrouter");
  const same = await rig().sw.start({ provider: "openrouter", picks: {} });
  assert.match(same.blocked![0]!, /already runs on openrouter/);
});

test("a plan pause's cut-off tasks wake once each", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, agent TEXT, task TEXT, state TEXT, profile TEXT, authority TEXT, ended INTEGER, at INTEGER)");
  db.exec(`INSERT INTO jobs VALUES ('old', 'a', 't1', 'failed', 'engineer', '{}', 500, 400), ('cut', 'a', 't2', 'failed', 'engineer', '{}', 2000, 1500),
    ('t3a', 'a', 't3', 'failed', 'engineer', '{}', 2000, 1500), ('t3b', 'a', 't3', 'done', 'engineer', '{}', 3000, 2500)`);
  const keys: string[] = [];
  assert.equal(wakeParked(db, (b) => keys.push(b.key), 1000), 1);
  assert.deepEqual(keys, ["resume:t2:cut"]); // t1 failed before the pause; t3 has a later job
});

test("the switch dialog lists the saved recipes the target swaps, from where compile puts them", async () => {
  // compile writes the module's setting at the top of config/kernel/modules.json (`code_review`), and the kernel reads it there.
  assert.match(readFileSync(new URL("../../scripts/modules.ts", import.meta.url), "utf8"), /\.\.\.\(enabled\.includes\("code-review"\) && settings\.code_review \? \{ code_review: settings\.code_review \} : \{\}\)/);
  const setting = { repos: [{ repo: "acme/app", by_tier: { standard: { on_open: [{ engine: "codegenie", model: "~deepseek/deepseek-flash-latest", effort: "high", mandatory: true }] } } }] };
  const lines = await swapsFor(setting, "chatgpt");
  assert.ok(lines.some((l) => /^acme\/app standard on_open\[0\]: codegenie .* becomes codex · role:checker/.test(l)), lines.join("\n"));
  assert.deepEqual(await swapsFor(setting, "openrouter"), []);
});

test("an OpenRouter install with no saved provider is ready once its key checks out (no recursion)", () => {
  const x = { id: "openrouter", label: "OpenRouter", signedIn: () => true } as never;
  const m = createModelStep({ signins: () => [x], adapters: () => [{ id: "openrouter", billing: "metered" } as never], gw: { provider: () => ({ provider: "openrouter", picks: {} }), setProvider() {}, paused: () => undefined, unpause() {} } });
  assert.equal(m.ready(), true);
  assert.equal(m.switching("openrouter"), false);
});

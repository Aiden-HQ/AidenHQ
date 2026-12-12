// The receiver's end-to-end check, against a local stack (smoke.sh) or the deployed one (README "Verify").
//   bun telemetry/deploy/e2e.ts post <ingest base URL>            posts the fixture batches for a fresh install id; prints it
//   bun telemetry/deploy/e2e.ts check <ClickHouse URL> <install>  asserts, as the read-only agent user, what landed
// `check` expects the rollup views refreshed (SYSTEM REFRESH VIEW) after `post`. CLICKHOUSE_AGENT_PASSWORD is read from the env.
import { randomUUID } from "node:crypto";
import { serialize, type TelemetryEvent } from "../../core/src/kinds/telemetry.ts";
import { batch, events, id } from "../test/fixture.ts";

const [cmd, url, install] = process.argv.slice(2);
const fail = (why: string): never => {
  console.error(`e2e: ${why}`);
  process.exit(1);
};
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

async function post(base: string, body: string) {
  const r = await fetch(new URL("/v1/batch", base), { method: "POST", body, headers: { "content-type": "application/json", "user-agent": "aidenhq-telemetry-e2e" }, redirect: "error" });
  return { status: r.status, body: await r.text() };
}

if (cmd === "post" && url) {
  const me = randomUUID();
  const day = events(me, yesterday);
  const kernel = serialize(batch(me, "kernel", day.kernel, { email: "e2e-check@polygon.technology" }));
  const results = [await post(url, kernel), await post(url, serialize(batch(me, "updater", day.updater))), await post(url, kernel)];
  // One batch mixing a valid new event with an unknown kind, a foreign kind and a malformed one: only the valid one is kept.
  const extra: TelemetryEvent = { kind: "upgrade.problem", id: id(me, "extra"), at: `${yesterday}T13:00:00.000Z`, check: "connection", module: "github", subject: "github", run_end: null };
  results.push(await post(url, JSON.stringify({ ...batch(me, "kernel", [extra]), events: [extra, { kind: "chat.message", id: id(me, "c"), at: extra.at, text: "hello" }, day.updater[0], { ...day.kernel[0], why: "free text" }] })));
  const want = ['{"accepted":10,"rejected":0}', '{"accepted":2,"rejected":0}', '{"accepted":10,"rejected":0}', '{"accepted":1,"rejected":3}'];
  results.forEach((r, i) => (r.status === 200 && r.body === want[i]) || fail(`batch ${i + 1} answered ${r.status} ${r.body}, expected ${want[i]}`));
  console.log(me);
} else if (cmd === "check" && url && install) {
  const pw = process.env.CLICKHOUSE_AGENT_PASSWORD ?? fail("CLICKHOUSE_AGENT_PASSWORD is not set");
  const q = async (sql: string) => {
    const r = await fetch(url, { method: "POST", body: sql, headers: { "x-clickhouse-user": "agent", "x-clickhouse-key": pw } });
    return { ok: r.ok, text: (await r.text()).trim() };
  };
  const one = async (sql: string) => {
    const r = await q(sql);
    return r.ok ? r.text : fail(`${sql}: ${r.text.slice(0, 200)}`);
  };
  const expect = async (sql: string, want: string) => {
    const got = await one(sql);
    if (got !== want) fail(`${sql}\n  got ${got}, expected ${want}`);
  };
  await expect(`SELECT count() FROM telemetry.events_v WHERE install_id = '${install}'`, "13");
  await expect(`SELECT count() FROM telemetry.receipts FINAL WHERE install_id = '${install}'`, "3");
  await expect(`SELECT sum(rejected) FROM telemetry.receipts FINAL WHERE install_id = '${install}'`, "3");
  await expect(`SELECT sum(n) FROM telemetry.daily_events FINAL WHERE install_id = '${install}'`, "13");
  await expect(`SELECT count() FROM telemetry.daily_active FINAL WHERE install_id = '${install}' AND day = '${yesterday}'`, "1");
  await expect(`SELECT count() FROM telemetry.installs_v WHERE install_id = '${install}' AND first_day = '${yesterday}'`, "1");
  const contacts = await q("SELECT count() FROM telemetry.contacts");
  if (contacts.ok || !/ACCESS_DENIED|Not enough privileges/.test(contacts.text)) fail("the agent user can read contacts");
  const write = await q(`INSERT INTO telemetry.events (install_id) VALUES ('${install}')`);
  if (write.ok) fail("the agent user can write");
  console.log(`e2e: ${install} landed deduped (13 events, 3 receipts, 3 rejected), rolled up, contacts and writes denied`);
} else fail("usage: e2e.ts post <ingest URL> | check <ClickHouse URL> <install>");

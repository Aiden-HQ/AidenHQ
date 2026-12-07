import { existsSync, readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { pairingsStep, pgDumpSchema, type StepCtx } from "../../src/cutover/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { withDb } from "../harness.ts";

const TELEGRAM = "data/modules/channel-telegram/telegram/telegram.sqlite";
const SLACK = "data/modules/slack/slack-live/slack-live.sqlite";
const PUSH = "data/modules/channel-push/push/push.sqlite";
let db: Awaited<ReturnType<typeof withDb>>;
let mini: LegacyMini;
let ws: WorkspaceId;
const ctx = (): StepCtx => ({ store: db.store, owner: db.owner, ws, src: { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: db.url }, stage: "final", now: () => new Date("2026-12-07T00:00:00Z"), dumpSchema: pgDumpSchema, settings: createSettings(db.store, NO_MODULES) });
const owners = async () => (await db.owner.tx((tx) => tx.query("select connection, identity, paired_at from core.connection_owners order by connection"))).rows;

beforeEach(async () => {
  db = await withDb();
  mini = buildLegacyMini({ stores: [TELEGRAM, SLACK, PUSH] });
  ws = WorkspaceId.parse(crypto.randomUUID());
  await db.store.tx((tx) => tx.query("insert into core.workspaces (id) values ($1)", [ws]));
});
afterEach(async () => {
  mini.close();
  await db.drop();
});

test("the owner's Telegram and Slack pairings are carried, once", async () => {
  mini.insert(TELEGRAM, "kv", { k: "owner_chat", v: "5550001" });
  mini.insert(TELEGRAM, "kv", { k: "paired_at", v: "2026-11-01T10:00:00.000Z" });
  mini.insert(SLACK, "pair_owner", { id: 1, user_id: "U0OWNER", channel: "D1", paired_at: Date.parse("2026-11-02T10:00:00Z") });
  expect(await pairingsStep.run(ctx())).toEqual({ legacy: 2, imported: 2, dropped: {} });
  const first = await owners();
  expect(first.map((r) => [r.connection, r.identity, (r.paired_at as Date).toISOString()])).toEqual([
    ["slack", "U0OWNER", "2026-11-02T10:00:00.000Z"],
    ["telegram_bot", "5550001", "2026-11-01T10:00:00.000Z"],
  ]);
  await pairingsStep.run(ctx());
  expect(await owners()).toEqual(first);
});

test("an install that never paired carries nothing", async () => {
  expect(await pairingsStep.run(ctx())).toEqual({ legacy: 0, imported: 0, dropped: {} });
  expect(await owners()).toEqual([]);
});

test("enrolled phones are carried as push subscriptions, once", async () => {
  mini.insert(PUSH, "device", { id: "d1", endpoint: "https://push.example/1", p256dh: "k1", auth: "a1", label: "Phone", created: "2026-11-03T10:00:00.000Z", last_ok: "2026-12-01T08:00:00.000Z" });
  expect(await pairingsStep.run(ctx())).toEqual({ legacy: 1, imported: 1, dropped: {} });
  await pairingsStep.run(ctx());
  const rows = (await db.owner.tx((tx) => tx.query("select id, endpoint, p256dh, auth, label, last_ok from core.push_subscriptions where workspace_id = $1", [ws]))).rows;
  expect(rows).toEqual([{ id: "d1", endpoint: "https://push.example/1", p256dh: "k1", auth: "a1", label: "Phone", last_ok: new Date("2026-12-01T08:00:00.000Z") }]);
});

// Every connection a module's pairing step names (`pairs:`) is one the cutover carries, so no owner imported from legacy finishes pairing again.
const PAIRED_ON_LEGACY = ["slack", "telegram_bot"];

test("every pairing step in the shipped modules reads paired once the legacy pairings are imported", async () => {
  const named = new Set<string>();
  const root = new URL("../../modules/", import.meta.url);
  for (const m of readdirSync(root).filter((d) => existsSync(new URL(`${d}/manifest.yaml`, root)))) {
    const manifest = Bun.YAML.parse(readFileSync(new URL(`${m}/manifest.yaml`, root), "utf8")) as { setup_flows?: { steps?: { pairs?: string }[] }[] };
    for (const f of manifest.setup_flows ?? []) for (const st of f.steps ?? []) if (st.pairs) named.add(st.pairs);
  }
  expect([...named].sort()).toEqual(PAIRED_ON_LEGACY);
  mini.insert(TELEGRAM, "kv", { k: "owner_chat", v: "5550001" });
  mini.insert(SLACK, "pair_owner", { id: 1, user_id: "U0OWNER", channel: "D1", paired_at: Date.parse("2026-11-02T10:00:00Z") });
  await pairingsStep.run(ctx());
  expect((await owners()).map((r) => r.connection)).toEqual(PAIRED_ON_LEGACY);
});

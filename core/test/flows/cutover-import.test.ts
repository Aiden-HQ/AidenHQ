import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { census } from "../../src/cutover/index.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { emptyDb } from "../harness.ts";

type Db = Awaited<ReturnType<typeof emptyDb>>;

describe("census", () => {
  let wh: Db;
  beforeAll(async () => {
    wh = await emptyDb();
    await wh.store.tx(async (tx) => {
      await tx.query("create schema src_slack; create table src_slack.message (id text primary key, seq bigint not null, body text)");
      await tx.query("create schema app_velocity; create table app_velocity.feedback (id bigint primary key, note text)");
    });
  });
  afterAll(async () => wh.drop());

  const run = async (mini: LegacyMini) => census({ root: mini.root, pcSchema: "cutover_pc", warehouseUrl: wh.url });

  test("every legacy table is classified, and one the map does not name is archived, never refused", async () => {
    const mini = buildLegacyMini();
    try {
      expect(await run(mini)).toMatchObject({ unclassified: [], archive: [] });
      mini.exec("data/kernel/kernel.db", "create table brand_new (id text)");
      expect(await run(mini)).toMatchObject({ unclassified: [], archive: [{ rel: "data/kernel/kernel.db", tables: ["brand_new"] }] });
    } finally {
      mini.close();
    }
  });

  test("a store the map does not name is archived whole", async () => {
    const mini = buildLegacyMini({ stores: ["data/kernel/kernel.db"] });
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(`${mini.root}/data/modules/novel/svc`, { recursive: true });
      new DatabaseSync(`${mini.root}/data/modules/novel/svc/novel.sqlite`).exec("create table t (id text)");
      expect(await run(mini)).toMatchObject({ unclassified: [], archive: [{ rel: "data/modules/novel/svc/novel.sqlite" }] });
    } finally {
      mini.close();
    }
  });

  test("an unknown release value, requester kind or reader fails the census by name", async () => {
    const mini = buildLegacyMini({ stores: ["data/kernel/kernel.db", "data/kernel/events.db"] });
    try {
      const at = Date.now();
      mini.insert("data/kernel/events.db", "events", { connection: "c", resource: "r", id: "42", object: "o", kind: "message", author: "U1", bot: 0, held: 0, release: "replay:x", body: "{}", at });
      mini.insert("data/kernel/events.db", "readers", { reader: "stray-reader", sel: "", acked: 0, at });
      mini.insert("data/kernel/kernel.db", "records", {
        id: "r1", kind: "send", module: "slack", args: "{}", targets: "[]", executor: "{}", policy: "{}", digest: "d", tier: 1, panel: 0, card: "{}",
        requester: JSON.stringify({ kind: "robot" }), task: "", state: "done", created_at: new Date(at).toISOString(), updated_at: new Date(at).toISOString(),
      });
      const { unclassified } = await run(mini);
      expect(unclassified).toContainEqual({ store: "data/kernel/events.db", table: "events.release:replay:x" });
      expect(unclassified).toContainEqual({ store: "data/kernel/events.db", table: "readers:stray-reader" });
      expect(unclassified).toContainEqual({ store: "data/kernel/kernel.db", table: "records.requester:robot" });
    } finally {
      mini.close();
    }
  });

  test("a warehouse schema outside src_/app_ or a keyless copied table fails the census", async () => {
    const mini = buildLegacyMini({ stores: [] });
    try {
      await wh.store.tx((tx) => tx.query("create schema odd; create table src_slack.keyless (seq bigint)"));
      const { unclassified } = await run(mini);
      expect(unclassified).toEqual([
        { store: "warehouse", table: "schema:odd" },
        { store: "warehouse", table: "no-primary-key:src_slack.keyless" },
      ]);
    } finally {
      await wh.store.tx((tx) => tx.query("drop schema odd; drop table src_slack.keyless"));
      mini.close();
    }
  });

  test("owed states are counted", async () => {
    const mini = buildLegacyMini({ stores: ["data/kernel/kernel.db"] });
    try {
      for (const [key, state] of [["w1", "open"], ["w2", "open"], ["w3", "done"]] as const)
        mini.insert("data/kernel/kernel.db", "wakes", { key, task: "t", agent: "a", cause: "comment", at: Date.now(), state });
      const { obligations } = await run(mini);
      expect(obligations).toContainEqual({ store: "data/kernel/kernel.db", state: "wakes.open", count: 2 });
      expect(obligations).toContainEqual({ store: "data/kernel/kernel.db", state: "records.claimed", count: 0 });
    } finally {
      mini.close();
    }
  });
});

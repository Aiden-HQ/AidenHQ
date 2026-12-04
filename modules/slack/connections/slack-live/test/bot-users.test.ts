import { describe, expect, it } from "bun:test";
import { botsOf } from "../src/bot-users.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";

/** The store as botsOf reads it: the bot rows of one team, and whether that team's people sync is baselined. */
const storeOf = (bots: string[], rowFor: (id: string) => boolean, baselined = true) =>
  ({ pool: { query: async (sql: string, params: string[]) =>
    String(sql).includes("FROM src_slack.scope") ? { rows: baselined ? [{ "?column?": 1 }] : [] }
      : { rows: bots.filter((id) => rowFor(id)).map((user_id) => ({ user_id })) } } }) as unknown as SourceStore;
const log = { warn: () => undefined } as never;
const tick = () => new Promise((r) => setTimeout(r, 0));
const DAY = 86_400_000;

describe("workspace bots", () => {
  it("answers from src_slack.users once read, and nothing for an id the table has no row for", async () => {
    const q = storeOf(["U_BOT"], (id) => id === "U_BOT");
    const now = () => 1000;
    const bots = botsOf(q, log, now);
    expect(bots.isBot("T1", "U_BOT")).toBe(false); // not read yet: unknown suppresses nothing
    bots.warm(["T1"]);
    await tick();
    expect(bots.isBot("T1", "U_BOT")).toBe(true);
    expect(bots.isBot("T1", "U_HUMAN")).toBe(false);
    expect(bots.isBot(undefined, "U_BOT")).toBe(false);
  });
  it("re-reads a workspace's people after a day, and never throws into a live message when the read fails", async () => {
    let calls = 0, at = 1000;
    const store = { pool: { query: async (sql: string) => { if (String(sql).includes("FROM src_slack.scope")) return { rows: [{ "?column?": 1 }] }; calls++; return { rows: [{ user_id: "U_BOT" }] }; } } } as unknown as SourceStore;
    const bots = botsOf(store, log, () => at);
    bots.warm(["T1"]);
    await tick();
    expect(calls).toBe(1);
    at += 12 * 3600_000;
    expect(bots.isBot("T1", "U_BOT")).toBe(true);
    expect(calls).toBe(1);
    at += 12 * 3600_000 + 1;
    expect(bots.isBot("T1", "U_BOT")).toBe(true); // the stale set answers while the next read runs
    await tick();
    await tick();
    expect(calls).toBe(2);
    // A set with no bots may be a read before the people sync filled the table: it is read again shortly, not kept for a day.
    let members: string[] = [], reads = 0, t = 0;
    let synced = false;
    const syncing = { pool: { query: async (sql: string) => {
      if (String(sql).includes("FROM src_slack.scope")) return { rows: synced ? [{ "?column?": 1 }] : [] };
      reads++; return { rows: members.map((user_id) => ({ user_id })) };
    } } } as unknown as SourceStore;
    const early = botsOf(syncing, log, () => t);
    early.warm(["T1"]);
    await tick();
    expect(early.isBot("T1", "U_BOT")).toBe(false);
    t += 60_000 + 1;
    members = ["U_BOT"];
    expect(early.isBot("T1", "U_BOT")).toBe(false); // still the stale answer while the next read runs
    await tick();
    expect(early.isBot("T1", "U_BOT")).toBe(true);
    expect(reads).toBe(2);
    // A sync still writing its baseline is never standing for a day, even once it has found some bots.
    synced = true;
    t += 60_000 + 1;
    expect(early.isBot("T1", "U_BOT")).toBe(true);
    await tick();
    expect(reads).toBe(3);
    t += DAY + 1;
    expect(early.isBot("T1", "U_BOT")).toBe(true);
    await tick();
    expect(reads).toBe(4);
    const broken = botsOf({ pool: { query: async () => Promise.reject(new Error("warehouse down")) } } as unknown as SourceStore, log, () => at);
    broken.warm(["T1"]);
    await tick();
    expect(broken.isBot("T1", "U_BOT")).toBe(false);
  });
});

import { describe, expect, it } from "bun:test";
import { botsOf } from "../src/bot-users.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";

const storeOf = (bots: string[], rowFor: (id: string) => boolean) =>
  ({ pool: { query: async (_sql: string, params: string[]) => ({ rows: bots.filter((id) => rowFor(id)).map((user_id) => ({ user_id })) }) } }) as unknown as SourceStore;
const log = { warn: () => undefined } as never;
const tick = () => new Promise((r) => setTimeout(r, 0));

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
    const store = { pool: { query: async () => { calls++; return { rows: [{ user_id: "U_BOT" }] }; } } } as unknown as SourceStore;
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
    const syncing = { pool: { query: async () => { reads++; return { rows: members.map((user_id) => ({ user_id })) }; } } } as unknown as SourceStore;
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
    const broken = botsOf({ pool: { query: async () => Promise.reject(new Error("warehouse down")) } } as unknown as SourceStore, log, () => at);
    broken.warm(["T1"]);
    await tick();
    expect(broken.isBot("T1", "U_BOT")).toBe(false);
  });
});

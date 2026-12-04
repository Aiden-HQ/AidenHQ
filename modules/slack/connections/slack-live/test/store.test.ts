// slack-live's sqlite on the SDK (node:sqlite): a file written by an earlier release (better-sqlite3) opens in place, pairing's
// redeem nests as a savepoint, and the kernel outbox posts each event once across a failed post.
import { expect, it } from "bun:test";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EventPost } from "@aidenhq/sdk/event-send";
import { kv, openDb, tx } from "@aidenhq/sdk/sqlite";
import { bindings } from "../src/bind.js";
import { channelMemoryOf } from "../src/memory.js";
import { createPairing } from "../src/pair.js";
import { kernelQueue } from "../src/sources.js";
import type { SourceEvent } from "../src/map.js";

// Written by the release before this one: a paired owner, a minted code (CODE, at T), a binding, a channel memory, one event
// queued for the kernel and one not attested yet.
const FIXTURE = fileURLToPath(new URL("fixtures/slack-live-before-sdk.db", import.meta.url));
const T = 1_800_000_000_000;
const CODE = "VemMvIwUI5v4DgaOLXANnA";
const open = () => {
  const path = join(mkdtempSync(join(tmpdir(), "slack-live-")), "slack-live.sqlite");
  copyFileSync(FIXTURE, path);
  const db = openDb(path);
  return { db, store: kv(db) };
};

it("an earlier release's file opens in place, and a redeem nested in a transaction that undoes it leaves the pairing as it was", () => {
  const { db, store } = open();
  const pairing = createPairing(db, () => T + 60_000);
  expect(pairing.owner()).toEqual({ user: "UOWNER", channel: "DOWNER" });
  expect(bindings(store).get("C1")?.agent).toBe("assistant");
  expect(channelMemoryOf(store, "C1").note).toBe("a note");

  tx(db, () => {
    store.set("outer", "kept");
    expect(() => tx(db, () => { expect(pairing.redeem(CODE, "UNEW", "DNEW").ok).toBe(true); throw new Error("undo"); })).toThrow("undo");
  });
  expect(store.get("outer")).toBe("kept");
  expect(pairing.owner()).toEqual({ user: "UOWNER", channel: "DOWNER" });

  expect(pairing.redeem(CODE, "UNEW", "DNEW")).toEqual({ ok: true, previous: { user: "UOWNER", channel: "DOWNER" } });
  expect(pairing.redeem(CODE, "UNEW", "DNEW").ok).toBe(false);
  expect(pairing.owner()).toEqual({ user: "UNEW", channel: "DNEW" });
});

it("the kernel outbox posts every event once: the earlier release's queue, a live one and an unattested one, across a failed post", async () => {
  const { db, store } = open();
  const attested: string[] = [];
  const queue = kernelQueue(db, store, async (e) => (attested.push(e.id), { ...e, attested: true }));
  expect(store.list("outbox:")).toEqual([]);
  queue.keep({ connection: "slack", resource: "C1", id: "C1:1800000000.000300", kind: "message", text: "live" } as SourceEvent);
  queue.keep({ connection: "slack", resource: "C1", id: "C1:1800000000.000300", kind: "message", text: "live, redelivered" } as SourceEvent);

  const posted: string[] = [];
  let fail = true;
  const post: EventPost = async ({ events }) => {
    if (fail) return (fail = false), { status: 503 };
    posted.push(...events.map((e) => e.id));
    return { status: 200, json: { results: events.map((e, i) => ({ id: e.id, seq: i + 1 })) } };
  };
  const pass = queue.pass(post, (r) => { throw new Error(`refused ${r.id}`); });
  expect(await pass()).toEqual({ sent: 0, left: 3 });
  expect(await pass()).toEqual({ sent: 3, left: 0 });
  expect(await pass()).toEqual({ sent: 0, left: 0 });
  expect(posted).toEqual(["C1:1800000000.000100", "C1:1800000000.000300", "C1:1800000000.000200"]);
  expect(attested).toEqual(["C1:1800000000.000200"]);
  expect(store.list("replay:")).toEqual([]);
});

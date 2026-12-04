import { copyFileSync } from "node:fs";
import { expect, it } from "bun:test";
import { sender } from "../src/send.js";
import { chat, fakeKernel, fakeWarehouse, ingestOn, newMessage, msg, openStore, outbox, scriptedTd, tmpDb } from "./helpers.js";

it("a file written by the release before node:sqlite opens in place: queued rows drain once, a send cut off mid-flight is unknown", async () => {
  const path = tmpDb();
  copyFileSync(new URL("./fixtures/telegram-live-before-sdk.db", import.meta.url), path);
  const store = openStore(path);
  expect(store.getKv("edit_seq")).toBe("7");
  expect(store.db.prepare(`SELECT chat_id, last_message_id FROM checkpoint ORDER BY chat_id`).all()).toEqual([{ chat_id: -100, last_message_id: 11 }, { chat_id: 7, last_message_id: 3 }]);

  const { td } = scriptedTd([chat(7, "dm"), chat(-100, "supergroup")], {});
  const ingest = ingestOn(store, td);
  const kernel = fakeKernel();
  const wh = fakeWarehouse();
  await ingest.drain({ warehouse: wh.store, kernel });
  await ingest.drain({ warehouse: wh.store, kernel });
  expect(wh.writes.map((w) => w.table)).toEqual(["chat", "users"]);
  expect(kernel.ids).toEqual(["7:3", "7:3:edit:7:abcdef012345"]);
  expect(kernel.scopes.at(-1)!.sort()).toEqual(["-100", "7"]);
  expect(store.db.prepare(`SELECT count(*) AS n FROM outbox`).get()).toEqual({ n: 0 });

  const ex = sender({ td: () => undefined, store, onAgentSend() {} });
  const cut = await ex.execute({ id: "rec-sending", kind: "telegram.send", digest: "d", idempotency_key: "i", args: { action: "send", chat_id: "7", text: "checking now", agent: "Aiden" } });
  expect(cut).toEqual({ ok: false, text: "Outcome unknown: AidenHQ restarted while sending. Check the chat in Telegram before asking again." });
  expect(store.db.prepare(`SELECT state FROM writes WHERE id = 'rec-sending'`).get()).toEqual({ state: "unknown" });
  expect(await ex.execute({ id: "rec-done", kind: "telegram.send", digest: "d", idempotency_key: "i", args: { action: "send", chat_id: "-100", text: "on it", agent: "Aiden" } })).toEqual({ ok: true, text: "Sent to chat -100 (message 11)." });
  ingest.stop();
});

it("the kernel's events post fails once, then succeeds: the running drain posts each event exactly once", async () => {
  const store = openStore(tmpDb());
  const { td } = scriptedTd([chat(7, "dm")], {});
  const ingest = ingestOn(store, td);
  const posted: string[] = [];
  let fail = true;
  const events = {
    post: async ({ events: batch }: { events: { id: string }[] }) => {
      if (fail) { fail = false; return { status: 503 }; }
      posted.push(...batch.map((e) => e.id));
      return { status: 200, json: { results: batch.map((e) => ({ id: e.id, seq: 1 })) } };
    },
    scope: async () => true,
  };
  ingest.startDrains({ warehouse: fakeWarehouse().store, kernel: { events } });
  for (const id of [1, 2, 3]) td.emit(newMessage(msg(7, id)));
  await ingest.idle();
  for (let i = 0; i < 100 && outbox(store, "kernel").length; i++) await new Promise((r) => setTimeout(r, 50));
  ingest.stop();
  expect(fail).toBe(false);
  expect(posted.sort()).toEqual(["7:1", "7:2", "7:3"]);
  expect(outbox(store, "kernel")).toEqual([]);
});

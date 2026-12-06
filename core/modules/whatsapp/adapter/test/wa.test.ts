import { expect, test } from "bun:test";
import { message, runFake, setup, stored, until } from "./helpers.js";

test("a message commits to the store, then acks; a crash before the commit sends no ack, and the redelivery lands once", async () => {
  const chat = "5551@s.whatsapp.net";
  const ev = message(chat, { id: "A1", text: "can you review this?" });

  // The handler commits, then the ack follows.
  const s1 = setup();
  const ok = runFake([ev], async (e) => void s1.handle(e));
  expect(await until(() => ok.lines().some((l) => l.ack === 1))).toBe(true);
  expect(s1.store.db.prepare(`SELECT text FROM message WHERE chat = ? AND id = 'A1'`).get(chat)).toEqual({ text: "can you review this?" });
  await ok.wa.close();

  // A handler that fails (the kill): no ack, the service is told to exit, nothing is stored.
  const s2 = setup();
  const crashed = runFake([ev], async () => {
    throw new Error("killed before commit");
  });
  expect(await until(() => crashed.fatal() !== undefined)).toBe(true);
  expect(crashed.lines().some((l) => l.ack !== undefined)).toBe(false);
  expect(stored(s2.store, chat)).toBe(0);
  await crashed.wa.close();

  // WhatsApp redelivers it, twice: stored once.
  const again = runFake([ev, ev], async (e) => void s2.handle(e));
  expect(await until(() => again.lines().filter((l) => l.ack !== undefined).length === 2)).toBe(true);
  expect(stored(s2.store, chat)).toBe(1);
  await again.wa.close();
});

import { expect, test } from "bun:test";
import { message, runFake, setup, until } from "./helpers.js";

const kernelRows = (s: ReturnType<typeof setup>) => (s.store.db.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE target = 'kernel'`).get() as { n: number }).n;

test("a message commits its rows and its kernel event, then acks; a crash before the commit sends no ack, and the redelivery lands once", async () => {
  const chat = "5551@s.whatsapp.net";
  const ev = message(chat, { id: "A1", text: "can you review this?" });

  // The handler commits, then the ack follows.
  const s1 = setup();
  const ok = runFake([ev], (e) => s1.ingest.handle(e));
  expect(await until(() => ok.lines().some((l) => l.ack === 1))).toBe(true);
  expect(kernelRows(s1)).toBe(1);
  expect((s1.store.db.prepare(`SELECT text FROM message WHERE chat = ? AND id = 'A1'`).get(chat) as { text: string }).text).toBe("can you review this?");
  await s1.drain();
  expect(s1.events).toHaveLength(1);
  expect(s1.events[0]).toMatchObject({ connection: "whatsapp_account", resource: chat, id: `${chat}:A1`, kind: "message", from_owner: false });
  await ok.wa.close();

  // A handler that fails (the kill): no ack, the service is told to exit, nothing is stored.
  const s2 = setup();
  const crashed = runFake([ev], async () => { throw new Error("killed before commit"); });
  expect(await until(() => crashed.fatal() !== undefined)).toBe(true);
  expect(crashed.lines().some((l) => l.ack !== undefined)).toBe(false);
  expect(kernelRows(s2)).toBe(0);
  await crashed.wa.close();

  // WhatsApp redelivers it, twice: stored and fired once.
  const again = runFake([ev, ev], (e) => s2.ingest.handle(e));
  expect(await until(() => again.lines().filter((l) => l.ack !== undefined).length === 2)).toBe(true);
  await s2.drain();
  expect(s2.events).toHaveLength(1);
  await again.wa.close();
});

test("an agent send's id is persisted before wa is called, and its echo fires no event and no owner message", async () => {
  const aiden = "999-1@g.us";
  const answers = { send: () => ({}) };
  const s = setup({ answers });
  s.store.setKv("aiden_chat", aiden);
  let persistedBeforeSend = false;
  s.wa.client.call = ((orig) => async (call: any, args: any) => {
    if (call === "send") persistedBeforeSend = !!s.store.db.prepare(`SELECT 1 FROM agent_sent WHERE chat = ? AND id = ?`).get(args.chat, args.id);
    return orig(call, args);
  })(s.wa.client.call);

  expect(await s.channel.transport({ kind: "fyi", text: "all good" })).toEqual({ sent: true });
  const sent = s.wa.calls.find((c) => c.call === "send")!.args;
  expect(persistedBeforeSend).toBe(true);
  expect(sent.text).toBe("Aiden: all good");

  // The echo comes back as the owner's own message in the Aiden chat.
  await s.ingest.handle(message(aiden, { id: sent.id, from_me: true, sender: "111@s.whatsapp.net", text: sent.text }));
  await s.drain();
  expect(s.owner).toHaveLength(0);
  expect(s.events).toHaveLength(0);

  // The same for a send into an ordinary chat: stored (outgoing), never an event.
  const chat = "5552@s.whatsapp.net";
  s.store.db.prepare(`INSERT INTO agent_sent (chat, id) VALUES (?, 'AG1')`).run(chat);
  await s.ingest.handle(message(chat, { id: "AG1", from_me: true, sender: "111@s.whatsapp.net", text: "sent by an agent" }));
  await s.drain();
  expect(s.events).toHaveLength(0);
  expect(s.store.db.prepare(`SELECT 1 FROM message WHERE chat = ? AND id = 'AG1'`).get(chat)).toBeTruthy();
});

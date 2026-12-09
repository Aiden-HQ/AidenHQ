import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createAuth } from "../src/auth.js";
import { openStore } from "../src/store.js";
import { log, ME, scriptedWa, tmp } from "./helpers.js";

function world(answers: Parameters<typeof scriptedWa>[0] = {}, o: { hasSession?: boolean } = {}) {
  const wa = scriptedWa({ me: () => ME, ...answers });
  const store = openStore(tmp("s.sqlite"));
  const exits: number[] = [];
  const dispatched: string[] = [];
  const auth = createAuth({ open: () => wa.client, hasSession: () => o.hasSession ?? true, dispatch: async (e) => void dispatched.push(e.event), store, dataDir: mkdtempSync(join(tmpdir(), "wa-auth-")), log, exit: (c) => void exits.push(c) });
  return { auth, wa, store, exits, dispatched };
}

test("a QR sign-in shows the code, then reads as linked once paired", async () => {
  const w = world({ pair_qr: () => queueMicrotask(() => void w.wa.emit({ event: "qr", data: { code: "2@qr-code" } })) });
  expect(w.auth.status()).toMatchObject({ state: "missing" });
  const started = await w.auth.deviceStart();
  expect(started.qr).toBe("2@qr-code");
  expect(w.auth.deviceState()).toEqual({ state: "pending", qr: "2@qr-code" });
  await w.wa.emit({ event: "paired", data: {} });
  expect(w.auth.deviceState()).toEqual({ state: "ok" });
  expect(w.auth.status()).toMatchObject({ state: "ok", login: "Owner +111" });
  expect(w.auth.me()).toEqual(ME);
  expect(w.auth.wa()).toBeDefined();
});

test("a carried session reconnecting reads as reconnecting, while a signed-out one stays idle", async () => {
  const carried = world();
  await carried.auth.resume();
  expect(carried.auth.deviceState()).toEqual({ state: "reconnecting" });
  await carried.wa.emit({ event: "connected", data: {} });
  expect(carried.auth.deviceState()).toEqual({ state: "ok" });

  const signedOut = world({}, { hasSession: false });
  await signedOut.auth.resume();
  expect(signedOut.auth.deviceState()).toEqual({ state: "idle" });
});

test("a phone number is checked before WhatsApp is asked", async () => {
  const w = world({ pair_phone: () => ({ code: "ABCD-EFGH" }) });
  await expect(w.auth.phone("not a number")).rejects.toMatchObject({ message: expect.stringContaining("international format") });
  expect(w.wa.calls.some((c) => c.call === "pair_phone")).toBe(false);
  expect(await w.auth.phone("+447700900123")).toEqual({ code: "ABCD-EFGH", expires_in: 160 });
});

test("WhatsApp unlinking the device, or a ban, reads as expired and stops everything until the owner connects again", async () => {
  for (const event of ["logged_out", "banned", "client_outdated"]) {
    const w = world();
    await w.auth.resume();
    await w.wa.emit({ event: "connected", data: {} });
    expect(w.auth.status().state).toBe("ok");
    await w.wa.emit({ event });
    expect(w.auth.status()).toMatchObject({ state: "expired", detail: expect.any(String) });
    expect(w.auth.wa()).toBeUndefined();
  }
});

test("another account linking clears the stored copy of the old one", async () => {
  const w = world();
  await w.auth.resume();
  await w.wa.emit({ event: "connected", data: {} });
  w.store.db.prepare(`INSERT INTO message (chat, id, ts) VALUES ('c', 'm', 1)`).run();
  const other = { jid: "999@s.whatsapp.net", phone: "999", push_name: "Someone" };
  w.wa.client.call = async <T,>() => other as T; // as: the scripted `me` answers the new account
  await w.wa.emit({ event: "connected", data: {} });
  expect(w.store.db.prepare(`SELECT COUNT(*) AS n FROM message`).get()).toEqual({ n: 0 });
  expect(w.auth.me()?.jid).toBe(other.jid);
});

test("events that are not the link's own go to the store handler", async () => {
  const w = world();
  await w.auth.resume();
  await w.wa.emit({ event: "connected", data: {} });
  await w.wa.emit({ event: "message", data: { chat: "5551@s.whatsapp.net" } });
  expect(w.dispatched).toEqual(["message"]);
});

test("a halt WhatsApp caused is a notice under a key of its own, until the owner connects again", async () => {
  const w = world();
  await w.auth.resume();
  await w.wa.emit({ event: "connected", data: {} });
  expect(w.auth.notices()).toEqual([]);
  await w.wa.emit({ event: "banned" });
  const seen = w.auth.notices();
  expect(seen).toHaveLength(1);
  expect(seen[0]!.key).toMatch(/^whatsapp:halt:banned:20/);
  expect(seen[0]).toMatchObject({ kind: "alert", text: expect.stringContaining("restricted the account") });
  expect(w.auth.notices()[0]!.key).toBe(seen[0]!.key);
});

test("a client that cannot say who it is names no account, whatever the store held before", async () => {
  const w = world();
  await w.auth.resume();
  await w.wa.emit({ event: "connected", data: {} });
  expect(w.auth.me()?.jid).toBe(ME.jid);
  w.wa.client.call = async () => {
    throw new Error("no answer");
  };
  await w.wa.emit({ event: "connected", data: {} });
  expect(w.auth.me()).toBeUndefined();
  expect(w.auth.status().state).toBe("ok");
});

test("a link is pending, not failed, between WhatsApp pairing and the account being read", async () => {
  let release: (v: unknown) => void = () => undefined;
  const w = world({ me: () => new Promise((r) => (release = r)) });
  await w.auth.deviceStart().catch(() => undefined);
  void w.wa.emit({ event: "paired", data: {} });
  expect(w.auth.deviceState()).toEqual({ state: "pending" });
  release(ME);
  await new Promise((r) => setImmediate(r));
  expect(w.auth.deviceState()).toEqual({ state: "ok" });
});

test("a failed logout keeps the session and says so; the next disconnect can try again", async () => {
  let fail = true;
  const w = world({ pair_qr: () => queueMicrotask(() => void w.wa.emit({ event: "qr", data: { code: "2@q" } })), logout: () => { if (fail) throw new Error("offline"); return {}; } });
  await w.auth.deviceStart();
  await w.wa.emit({ event: "paired", data: {} });
  await expect(w.auth.disconnect()).rejects.toMatchObject({ message: expect.stringContaining("try again") });
  expect(w.auth.wa()).toBeDefined();
  fail = false;
  await w.auth.disconnect();
  expect(w.exits).toEqual([]);
});

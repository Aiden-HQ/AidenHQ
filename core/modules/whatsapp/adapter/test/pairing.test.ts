// The reserved pairing tools over MCP: a QR link, or a code typed in WhatsApp for a number, then the linked account.
import { adapterGuard, effectLedger, PAIR_CANCEL_TOOL, PAIR_START_TOOL, PAIR_STATUS_TOOL, PAIR_SUBMIT_TOOL, PairStarted, PairStatus } from "@aidenhq/core-sdk/adapter";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createAuth } from "../src/auth.js";
import { sender } from "../src/send.js";
import { buildServer } from "../src/server.js";
import { openStore } from "../src/store.js";
import { aliases, exclusions } from "../src/filter.js";
import { connect, log, ME, scriptedWa, tmp } from "./helpers.js";

async function world(answers: Parameters<typeof scriptedWa>[0] = {}, o: { hasSession?: boolean } = {}) {
  const wa = scriptedWa({ me: () => ME, ...answers });
  const store = openStore(tmp("s.sqlite"));
  const names = aliases(store);
  const excluded = exclusions([], names.canon);
  const auth = createAuth({ open: () => wa.client, hasSession: () => o.hasSession ?? true, dispatch: async () => undefined, store, dataDir: mkdtempSync(join(tmpdir(), "wa-pair-")), log, exit: () => undefined });
  const keys = generateKeyPairSync("ed25519");
  const guard = adapterGuard({ workspace: "w", connection: "whatsapp_account", publicKey: keys.publicKey, ledger: effectLedger(tmp("e.sqlite")), account: () => (auth.status().state === "ok" && auth.me() ? `whatsapp:${ME.phone}` : undefined) });
  const send = sender({ wa: () => auth.wa(), store, aliases: names, excluded, me: () => auth.me() });
  // A fresh server per call, as the adapter's HTTP listener builds one per request: nothing may live in a server instance.
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const client = await connect(buildServer({ auth, guard, send, store, aliases: names, excluded }));
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError === true, text: r.content[0]!.text };
  };
  return { call, wa, auth };
}
const status = async (w: Awaited<ReturnType<typeof world>>) => PairStatus.parse(JSON.parse((await w.call(PAIR_STATUS_TOOL)).text));

test("a QR link is waiting until WhatsApp pairs, then linked as the account writes are bound to", async () => {
  const w = await world({ pair_qr: () => queueMicrotask(() => void w.wa.emit({ event: "qr", data: { code: "2@qr-code" } })) });
  expect(PairStarted.parse(JSON.parse((await w.call(PAIR_START_TOOL)).text))).toMatchObject({ kind: "qr", value: "2@qr-code" });
  expect(await status(w)).toEqual({ state: "waiting", step: { kind: "qr", value: "2@qr-code" } });
  await w.wa.emit({ event: "paired", data: {} });
  expect(await status(w)).toEqual({ state: "linked", account: "whatsapp:111" });
});

test("a carried session reconnecting reads waiting, and a signed-out one reads failed", async () => {
  const w = await world();
  await w.auth.resume();
  expect(await status(w)).toEqual({ state: "waiting" });

  const signedOut = await world({}, { hasSession: false });
  await signedOut.auth.resume();
  expect(await status(signedOut)).toMatchObject({ state: "failed", why: expect.stringContaining("No sign-in is in progress") });
});

test("a phone number gets a code to type in WhatsApp, shown again by every status read until it is cancelled", async () => {
  const w = await world({ pair_phone: () => ({ code: "ABCD-EFGH" }) });
  expect(PairStarted.parse(JSON.parse((await w.call(PAIR_START_TOOL, { phone: "+447700900123" })).text))).toMatchObject({ kind: "code", value: "ABCD-EFGH", expires_in: 160 });
  expect(await status(w)).toEqual({ state: "waiting", step: { kind: "code", value: "ABCD-EFGH" } });
  await w.call(PAIR_CANCEL_TOOL);
  expect(await status(w)).toMatchObject({ state: "failed" });
  expect((await w.call(PAIR_START_TOOL, { phone: "nope" })).error).toBe(true);
});

test("WhatsApp takes nothing typed on the board", async () => {
  const w = await world();
  expect(await w.call(PAIR_SUBMIT_TOOL, { value: "x" })).toMatchObject({ error: true, text: expect.stringContaining("asks for nothing here") });
});

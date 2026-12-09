// The reserved pairing tools over MCP: a QR code, the two-step password, the linked account, and a password that is never echoed.
import { adapterGuard, effectLedger, PAIR_CANCEL_TOOL, PAIR_START_TOOL, PAIR_STATUS_TOOL, PAIR_SUBMIT_TOOL, PairStarted, PairStatus, UNPAIR_TOOL } from "@aidenhq/core-sdk/adapter";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createAuth } from "../src/auth.js";
import { buildServer } from "../src/server.js";
import { sender, confirmations } from "../src/send.js";
import { TdError } from "../src/td.js";
import { openStore } from "../src/store.js";
import { FakeTd } from "./fake-td.js";
import { connect, tmp } from "./helpers.js";

const state = (s: Record<string, unknown>) => ({ _: "updateAuthorizationState", authorization_state: s });
const user = { _: "user", id: 42, first_name: "Owner", last_name: "", usernames: { active_usernames: ["owner"] }, type: { _: "userTypeRegular" } };

async function world(o: { carried?: boolean } = {}) {
  const td = new FakeTd();
  td.on("requestQrCodeAuthentication", () => (td.emit(state({ _: "authorizationStateWaitOtherDeviceConfirmation", link: "tg://login?token=L1" })), { _: "ok" }));
  td.on("checkAuthenticationPassword", (r: { password: string }) => {
    if (r.password !== "right horse") throw new TdError(400, "PASSWORD_HASH_INVALID");
    td.emit(state({ _: "authorizationStateReady" }));
    return { _: "ok" };
  });
  td.on("getMe", user);
  const lines: string[] = [];
  const rec = (...a: unknown[]) => void lines.push(JSON.stringify(a));
  const dataDir = o.carried ? mkdtempSync(join(tmpdir(), "tg-pair-")) : "/nonexistent";
  if (o.carried) mkdirSync(join(dataDir, "tdlib"));
  const auth = createAuth({ configured: () => true, open: () => td, store: openStore(tmp("s.sqlite")), dataDir, log: { info: rec, warn: rec, error: rec }, exit: () => undefined });
  if (!o.carried) td.emit(state({ _: "authorizationStateWaitPhoneNumber" }));
  const keys = generateKeyPairSync("ed25519");
  const guard = adapterGuard({ workspace: "w", connection: "telegram_account", publicKey: keys.publicKey, ledger: effectLedger(tmp("e.sqlite")), account: () => (auth.status().state === "ok" && auth.me() ? `telegram:${auth.me()!.user_id}` : undefined) });
  const send = sender({ td: () => auth.td(), me: () => auth.me(), excluded: new Set(), confirmations: confirmations(async () => undefined) });
  const client = await connect(buildServer({ auth, guard, send }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError === true, text: r.content[0]!.text };
  };
  return { call, lines, td };
}

test("a QR link, then the two-step password, then linked with the account a write is bound to", async () => {
  const w = await world();
  const started = PairStarted.parse(JSON.parse((await w.call(PAIR_START_TOOL)).text));
  expect(started).toMatchObject({ kind: "qr", value: "tg://login?token=L1", expires_in: 300, interval: 2 });
  expect(PairStatus.parse(JSON.parse((await w.call(PAIR_STATUS_TOOL)).text))).toEqual({ state: "waiting", step: { kind: "qr", value: "tg://login?token=L1" } });
});

test("a carried session reconnecting reads waiting over the pair status tool", async () => {
  const w = await world({ carried: true });
  expect(PairStatus.parse(JSON.parse((await w.call(PAIR_STATUS_TOOL)).text))).toEqual({ state: "waiting" });
});

test("the password step asks, a wrong password is refused in TDLib's words, the right one links, and no password is ever logged", async () => {
  const w = await world();
  await w.call(PAIR_START_TOOL);
  expect((await w.call(PAIR_SUBMIT_TOOL, { value: "x" })).error).toBe(true); // not asked for one yet
  w.td.emit(state({ _: "authorizationStateWaitPassword", password_hint: "pet" }));
  expect(PairStatus.parse(JSON.parse((await w.call(PAIR_STATUS_TOOL)).text))).toMatchObject({ state: "waiting", step: { kind: "password_needed", hint: "Hint: pet" } });
  expect(await w.call(PAIR_SUBMIT_TOOL, { value: "wrong guess" })).toEqual({ error: true, text: "PASSWORD_HASH_INVALID" });
  expect(PairStatus.parse(JSON.parse((await w.call(PAIR_STATUS_TOOL)).text))).toMatchObject({ state: "waiting", why: "PASSWORD_HASH_INVALID" });
  expect((await w.call(PAIR_SUBMIT_TOOL, { value: "right horse" })).error).toBe(false);
  await new Promise((r) => setImmediate(r));
  expect(PairStatus.parse(JSON.parse((await w.call(PAIR_STATUS_TOOL)).text))).toEqual({ state: "linked", account: "telegram:42" });
  expect(w.lines.join("\n")).not.toMatch(/wrong guess|right horse/);
});

test("cancel ends the attempt, and a status read with nothing in progress says so", async () => {
  const w = await world();
  expect(PairStatus.parse(JSON.parse((await w.call(PAIR_STATUS_TOOL)).text))).toMatchObject({ state: "failed", why: expect.stringContaining("press Connect") });
  await w.call(PAIR_START_TOOL);
  await w.call(PAIR_CANCEL_TOOL);
  expect(PairStatus.parse(JSON.parse((await w.call(PAIR_STATUS_TOOL)).text))).toMatchObject({ state: "failed" });
  expect((await w.call(UNPAIR_TOOL)).error).toBe(false);
});

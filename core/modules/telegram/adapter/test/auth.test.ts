import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { createAuth } from "../src/auth.js";
import { TdError } from "../src/td.js";
import { FakeTd } from "./fake-td.js";
import { openStore } from "../src/store.js";
import { tmp } from "./helpers.js";

const auth = (td: FakeTd) => {
  const lines: string[] = [];
  const rec = (...a: unknown[]) => void lines.push(JSON.stringify(a));
  const exits: number[] = [];
  const a = createAuth({ configured: () => true, open: () => td, store: openStore(tmp("s.sqlite")), dataDir: "/nonexistent", log: { info: rec, warn: rec, error: rec }, exit: (c) => void exits.push(c) });
  return { a, lines, exits };
};
const state = (s: Record<string, unknown>) => ({ _: "updateAuthorizationState", authorization_state: s });
const user = { _: "user", id: 42, first_name: "Owner", last_name: "", usernames: { active_usernames: ["owner"] }, type: { _: "userTypeRegular" } };

describe("auth", () => {
  it("a carried session still opening reads reconnecting, while a fresh signed-out start reads idle", () => {
    const dir = mkdtempSync(join(tmpdir(), "tg-carried-"));
    mkdirSync(join(dir, "tdlib"));
    const td = new FakeTd();
    const carried = createAuth({ configured: () => true, open: () => td, store: openStore(tmp("s.sqlite")), dataDir: dir, log: { info() {}, warn() {}, error() {} }, exit: () => undefined });
    expect(carried.deviceState()).toEqual({ state: "reconnecting" });
    td.emit(state({ _: "authorizationStateWaitPhoneNumber" }));
    expect(carried.deviceState()).toEqual({ state: "idle" });

    const fresh = createAuth({ configured: () => true, open: () => new FakeTd(), store: openStore(tmp("s.sqlite")), dataDir: mkdtempSync(join(tmpdir(), "tg-fresh-")), log: { info() {}, warn() {}, error() {} }, exit: () => undefined });
    expect(fresh.deviceState()).toEqual({ state: "idle" });
  });

  it("a carried session that never opens reads failed after the start window", () => {
    let at = 1_000;
    const dir = mkdtempSync(join(tmpdir(), "tg-stuck-"));
    mkdirSync(join(dir, "tdlib"));
    const stuck = createAuth({ configured: () => true, open: () => new FakeTd(), store: openStore(tmp("s.sqlite")), dataDir: dir, now: () => at, log: { info() {}, warn() {}, error() {} }, exit: () => undefined });
    expect(stuck.deviceState()).toEqual({ state: "reconnecting" });
    at += 120_001;
    expect(stuck.deviceState()).toMatchObject({ state: "failed", detail: expect.stringContaining("did not open") });
  });

  it("qr then password then ready", async () => {
    const td = new FakeTd();
    td.on("requestQrCodeAuthentication", () => (td.emit(state({ _: "authorizationStateWaitOtherDeviceConfirmation", link: "tg://login?token=L1" })), { _: "ok" }));
    td.on("checkAuthenticationPassword", (r: any) => {
      if (r.password !== "right horse") throw new TdError(400, "PASSWORD_HASH_INVALID");
      td.emit(state({ _: "authorizationStateReady" }));
      return { _: "ok" };
    });
    td.on("getMe", user);
    const { a, lines } = auth(td);
    const ready: unknown[] = [];
    a.onReady((t) => ready.push(t));
    expect(a.status()).toMatchObject({ state: "missing", configured: true });
    td.emit(state({ _: "authorizationStateWaitPhoneNumber" }));

    expect(await a.deviceStart()).toEqual({ qr: "tg://login?token=L1", expires_in: 300, interval: 2 });
    expect(td.calls.map((c) => c._)).toContain("requestQrCodeAuthentication");
    td.emit(state({ _: "authorizationStateWaitOtherDeviceConfirmation", link: "tg://login?token=L2" })); // TDLib refreshes the link
    expect(a.deviceState()).toEqual({ state: "pending", qr: "tg://login?token=L2" });

    td.emit(state({ _: "authorizationStateWaitPassword", password_hint: "pet" }));
    expect(a.deviceState()).toEqual({ state: "secret", secret: { label: "Two-step verification password", hint: "pet" } });
    await expect(a.deviceSecret("wrong guess")).rejects.toMatchObject({ status: 400, message: "PASSWORD_HASH_INVALID" });
    expect(a.deviceState()).toMatchObject({ state: "secret", detail: "PASSWORD_HASH_INVALID" });

    await a.deviceSecret("right horse");
    await new Promise((r) => setImmediate(r));
    expect(a.deviceState()).toEqual({ state: "ok" });
    expect(a.status()).toMatchObject({ state: "ok", login: "@owner" });
    expect(a.me()).toEqual({ user_id: 42, usernames: ["owner"], name: "Owner" });
    expect(a.td()).toBeDefined();
    expect(ready).toHaveLength(1);
    // The password reached TDLib and nothing else: not a log line.
    expect(lines.join("\n")).not.toMatch(/wrong guess|right horse/);
  });

  it("a late password never completes an expired or cancelled sign-in", async () => {
    const td = new FakeTd();
    td.on("requestQrCodeAuthentication", () => (td.emit(state({ _: "authorizationStateWaitOtherDeviceConfirmation", link: "tg://login?token=L1" })), { _: "ok" }));
    td.on("checkAuthenticationPassword", () => (td.emit(state({ _: "authorizationStateReady" })), { _: "ok" }));
    let t = 1_000_000;
    const a = createAuth({ configured: () => true, open: () => { queueMicrotask(() => td.emit(state({ _: "authorizationStateWaitPhoneNumber" }))); return td; }, store: openStore(tmp("s.sqlite")), dataDir: "/nonexistent", log: { info() {}, warn() {}, error() {} }, now: () => t, exit: () => undefined });
    await a.deviceStart();
    td.emit(state({ _: "authorizationStateWaitPassword" }));
    t += 301_000; // past the five minutes the owner was told
    await expect(a.deviceSecret("pw")).rejects.toMatchObject({ message: expect.stringContaining("took too long") });
    expect(td.calls.some((c) => c._ === "checkAuthenticationPassword")).toBe(false);
  });

  it("Connect replaces a client Telegram revoked while it still reads Ready", async () => {
    const tds = [new FakeTd(), new FakeTd()];
    tds[1]!.on("requestQrCodeAuthentication", () => (tds[1]!.emit(state({ _: "authorizationStateWaitOtherDeviceConfirmation", link: "tg://login?token=L2" })), { _: "ok" }));
    let opened = 0;
    const a = createAuth({ configured: () => true, open: () => { const x = tds[opened++]!; if (x === tds[1]) queueMicrotask(() => x.emit(state({ _: "authorizationStateWaitPhoneNumber" }))); return x; }, store: openStore(tmp("s.sqlite")), dataDir: "/nonexistent", log: { info() {}, warn() {}, error() {} }, exit: () => undefined });
    tds[0]!.on("getMe", user);
    tds[0]!.emit(state({ _: "authorizationStateReady" }));
    tds[0]!.emit({ _: "error", code: 401, message: "AUTH_KEY_UNREGISTERED" });
    expect(a.status().state).toBe("expired");
    expect((await a.deviceStart()).qr).toBe("tg://login?token=L2");
    expect(tds[0]!.closed).toBe(true);
  });

  it("a sign-out Telegram made is a notice under a key of its own, until the owner signs in again", async () => {
    const td = new FakeTd();
    td.on("getMe", user);
    const { a } = auth(td);
    td.emit(state({ _: "authorizationStateReady" }));
    expect(a.notices()).toEqual([]);
    td.emit({ _: "error", code: 401, message: "AUTH_KEY_UNREGISTERED" });
    td.emit({ _: "error", code: 401, message: "AUTH_KEY_UNREGISTERED" });
    const seen = a.notices();
    expect(seen).toHaveLength(1);
    const key = seen[0]!.key;
    expect(key).toMatch(/^telegram:session:20/);
    expect(seen[0]).toMatchObject({ kind: "alert", text: expect.stringContaining("signed AidenHQ out") });
    expect(a.notices()[0]!.key).toBe(key); // stable: a retry of the notice tells the owner once
    td.emit(state({ _: "authorizationStateReady" }));
    expect(a.notices()).toEqual([]);
  });

  it("a client that is ready but has not said who it is names no account, so a write bound to an account is refused", async () => {
    const td = new FakeTd();
    td.on("getMe", user);
    const { a } = auth(td);
    td.emit(state({ _: "authorizationStateReady" }));
    await new Promise((r) => setImmediate(r));
    expect(a.me()?.user_id).toBe(42);
    td.on("getMe", () => {
      throw new TdError(500, "no answer");
    });
    td.emit(state({ _: "authorizationStateReady" })); // a replacement client is ready; its getMe fails
    await new Promise((r) => setImmediate(r));
    expect(a.me()).toBeUndefined();
  });

});

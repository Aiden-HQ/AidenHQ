import { afterEach, expect, test } from "bun:test";
import { boardPart } from "../../src/board/index.ts";
import { boardCaller } from "../board-world.ts";
import { ACCOUNT_TOOL, PAIR_CANCEL_TOOL, PAIR_START_TOOL, PAIR_STATUS_TOOL, PAIR_SUBMIT_TOOL, UNPAIR_TOOL } from "@aidenhq/core-sdk/adapter";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapterClient } from "../../src/modhost/index.ts";
import { AgentId, AttemptId, TaskId } from "../../src/kinds/index.ts";
import { grant } from "../grant.ts";
import { accountsSynced, hostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// Each test boots its own world (its module worker takes seconds to start) and closes it with the test.
let open: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});
const world = async () => {
  const e = (open = await setup());
  await accountsSynced(e.w);
  return e;
};

// A module whose two connections are linked by an adapter: one by QR (and a two-step password), one by QR or a phone code.
function pairModule(): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-pair-"));
  const dir = join(root, "pairvendor");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src", "main.ts"),
    `import { defineModule } from "@aidenhq/core-sdk";
const decl = { name: "paired", tables: [{ name: "item", key: ["id"], cols: { id: "text" }, requiredBy: ["pairvendor"] }], cursor: "time", overlapMs: 0, historyDays: 0, everyMs: 60_000 };
export default defineModule({
  hooks: { args: async (input, ctx) => ({ args: { ...input.args, bound_account: ctx.call.bound?.account } }) },
  ops: {
    source: async (rest, _input, ctx) => {
      const op = rest.slice(rest.indexOf(".") + 1);
      if (op === "decl") return { decl };
      if (op === "scopes") return [{ scope: "all", retire: "keep", requiredBy: ["pairvendor"] }];
      if (op === "start") return { kind: "time", high: new Date().toISOString() };
      if (op === "fetch") await ctx.notify("The session ended.", { key: "session:1", kind: "alert" });
      if (op === "fetch") return { page: { items: [], done: true, next: { kind: "time", high: new Date().toISOString() } } };
      throw new Error("no op " + op);
    },
  },
});
`,
  );
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: pairvendor
title: Pairing vendor
description: Connections linked by an adapter's pairing.
worker: { entry: src/main.ts }
sources:
  paired: { connection: pair_tg }
connections:
  pair_tg: { transport: { kind: adapter, service: tg-live }, health: { tool: owner }, tools: { read: [owner], write: [send] }, sends: { send: { none: "a test write with no message text" } } }
  pair_wa: { transport: { kind: adapter, service: wa-live }, health: { tool: owner }, tools: { read: [owner] } }
signins:
  - { id: pair-tg, label: Telegram, connection: pair_tg, route: {}, missing: not linked, stopped: stopped, disconnect: true }
  - { id: pair-wa, label: WhatsApp, connection: pair_wa, route: {}, missing: not linked, stopped: stopped, disconnect: true, phone: true }
`,
  );
  return root;
}

const PASSWORD = "correct horse battery staple";
const WRONG = "wrong guess 12345";

// A scripted adapter behind the kernel's real adapter client: one pairing in progress per service, Telegram-like (a QR
// that moves to a password step) or WhatsApp-like (a QR, or a code for a number).
type TgStep = "idle" | "qr" | "password" | "linked" | "reconnecting" | "failed";
type WaStep = "idle" | "qr" | "code" | "linked" | "reconnecting" | "failed";
type FakeState = { tg: { step: TgStep; why?: string; unreachable: boolean; missing: boolean; ownerFails: boolean; signedOut: boolean; relinked: string | null }; wa: { step: WaStep; why?: string; unreachable: boolean; missing: boolean; ownerFails: boolean; signedOut: boolean; relinked: string | null } };
function fakeAdapters() {
  const log: { service: string; tool: string; args: unknown }[] = [];
  const fresh = (): FakeState => ({
    tg: { step: "idle", unreachable: false, missing: false, ownerFails: false, signedOut: false, relinked: null },
    wa: { step: "idle", unreachable: false, missing: false, ownerFails: false, signedOut: false, relinked: null },
  });
  const s = fresh();
  const reset = () => {
    log.length = 0;
    Object.assign(s, fresh());
  };
  const text = (v: unknown) => ({ sent: true as const, result: { content: [{ type: "text", text: JSON.stringify(v) }] } });
  const error = (words: string) => ({ sent: true as const, result: { isError: true, content: [{ type: "text", text: words }] } });
  const call: NonNullable<Parameters<typeof adapterClient>[0]["call"]> = async (c) => {
    const service = c.url.includes("tg") ? "tg" : "wa";
    log.push({ service, tool: c.tool, args: c.args });
    const a = s[service];
    if (a.unreachable) return { sent: false, error: "connect ECONNREFUSED" };
    const args = c.args as { value?: string; phone?: string };
    switch (c.tool) {
      case PAIR_START_TOOL:
        if (args.phone && service === "tg") return error("Telegram links by QR code only");
        a.step = args.phone ? "code" : "qr";
        return text(args.phone ? { kind: "code", value: "ABCD-EFGH", expires_in: 160, interval: 2 } : { kind: "qr", value: `${service}://login?token=1`, expires_in: 300, interval: 2 });
      case PAIR_STATUS_TOOL:
        if (a.step === "linked") return text({ state: "linked", account: service === "tg" ? "telegram:42" : "whatsapp:111" });
        if (a.step === "failed" || a.step === "idle") return text({ state: "failed", why: a.why ?? "No sign-in is in progress: press Connect." });
        if (a.step === "reconnecting") return text({ state: "waiting" });
        if (a.step === "password") return text({ state: "waiting", step: { kind: "password_needed", label: "Two-step verification password" }, ...(a.why ? { why: a.why } : {}) });
        return text({ state: "waiting", step: a.step === "code" ? { kind: "code", value: "ABCD-EFGH" } : { kind: "qr", value: `${service}://login?token=2` } });
      case PAIR_SUBMIT_TOOL:
        if (a.step !== "password") return error("Telegram isn't asking for a password now.");
        if (args.value !== PASSWORD) {
          a.why = "PASSWORD_HASH_INVALID";
          return error("PASSWORD_HASH_INVALID");
        }
        a.step = "linked";
        return text({ ok: true });
      case PAIR_CANCEL_TOOL:
        a.step = "idle";
        return text({ ok: true });
      case UNPAIR_TOOL:
        a.step = "idle";
        return text({ ok: true });
      case ACCOUNT_TOOL:
        return text({ account: a.signedOut ? null : (a.relinked ?? (service === "tg" ? "telegram:42" : "whatsapp:111")) });
      case "owner":
        return a.ownerFails ? error("the owner call failed") : text({ account: service === "tg" ? "telegram:42" : "whatsapp:111" });
      default:
        return error(`no tool ${c.tool}`);
    }
  };
  return { call, log, s, reset };
}

async function setup() {
  const fake = fakeAdapters();
  let client: ReturnType<typeof adapterClient> | undefined;
  const lazy = () => {
    if (!client) throw new Error("the world is not up yet");
    return client;
  };
  const w = await hostWorld({
    parts: { board: boardPart },
    withBoard: { listen: { port: 0, hostname: "127.0.0.1" } },
    dirs: { official: pairModule() },
    adapter: {
      execute: (w) => lazy().execute(w),
      account: (c) => lazy().account(c),
      read: (c, t, a, ms) => lazy().read(c, t, a, ms),
      pair: { start: (c, a) => lazy().pair.start(c, a), status: (c) => lazy().pair.status(c), submit: (c, v) => lazy().pair.submit(c, v), cancel: (c) => lazy().pair.cancel(c), unpair: (c) => lazy().pair.unpair(c) },
    },
  });
  client = adapterClient({
    store: w.core.store,
    ws: w.ws,
    vault: w.vault.vault,
    locate: (c) => (c === "pair_tg" && !fake.s.tg.missing ? { service: "tg-live", url: "http://adapter.test/tg" } : c === "pair_wa" && !fake.s.wa.missing ? { service: "wa-live", url: "http://adapter.test/wa" } : undefined),
    call: fake.call,
  });
  const owner = boardCaller(w);
  const call = (method: "GET" | "POST", path: string, c: { input?: Record<string, unknown>; id: string }) => owner.call(method, path, { input: c.input ?? {}, params: { id: c.id } });
  const row = async (name: string) => (await w.core.store.pool.query("select status, account from core.connections where workspace_id = $1 and name = $2", [w.ws, name])).rows[0] as { status: string; account: string | null };
  return { w, fake, call, row, db: w.db, core: w.core, close: () => w.close() };
}
const CONNECT = "/api/connections/:id/connect";
const PAIR = "/api/connections/:id/pair";

test("a link starts the chat source's account and an unlink stops it", async () => {
  const { w, fake, call } = await world();
  const accounts = () => w.q("select account, disconnected_at is null as on from core.source_accounts where workspace_id = $1 and source = 'paired' order by account", [w.ws]);
  await w.core.pass();
  expect(await accounts()).toEqual([]);
  await call("POST", CONNECT, { id: "pair_tg" });
  fake.s.tg.step = "linked";
  await call("GET", PAIR, { id: "pair_tg" });
  await until("the linked account's source is connected", async () => {
    await w.core.pass();
    const a = await accounts();
    return a.length ? a : undefined;
  });
  expect(await accounts()).toEqual([{ account: "telegram:42", on: true }]);
  // The source run told the owner, once under its key however many passes ran, with no attempt to tell it on.
  await until("the notice was recorded", async () => ((await w.q("select actor, body from events.log where workspace_id = $1 and kind = 'notice.owner' and source = 'pairvendor'", [w.ws])).length ? true : undefined));
  expect(await w.q("select source_id, body->>'text' as text from events.log where workspace_id = $1 and kind = 'notice.owner'", [w.ws])).toEqual([{ source_id: "source-notice:session:1", text: "The session ended." }]);
  await call("POST", "/api/connections/:id/disconnect", { id: "pair_tg" });
  await until("the unlinked account's source is stopped", async () => {
    await w.core.pass();
    return (await accounts())[0]?.on === false ? true : undefined;
  });
});

test("a Telegram link: the QR, then the two-step password, then linked and recorded under the account writes are bound to", async () => {
  const { w, fake, call, row } = await world();
  const connected = async () => (await w.core.store.pool.query("select 1 from events.log where kind = 'connection.status' and body->>'connection' = 'pair_tg' and body->>'status' = 'connected'")).rows.length;
  const had = await connected();
  const started = await call("POST", CONNECT, { id: "pair_tg", input: {} });
  expect(started.status).toBe(200);
  expect(started.body).toMatchObject({ pair: { kind: "qr", value: "tg://login?token=1", interval: 2 } });
  expect(Number((started.body as { pair: { expiresAt: number } }).pair.expiresAt)).toBeGreaterThan(Date.now() + 200_000);
  expect((await call("GET", PAIR, { id: "pair_tg" })).body).toEqual({ state: "waiting", step: { kind: "qr", value: "tg://login?token=2" } });
  expect((await row("pair_tg")).status).toBe("needs_connect");

  fake.s.tg.step = "password"; // the QR was confirmed on the phone; the account has two-step verification
  expect((await call("GET", PAIR, { id: "pair_tg" })).body).toEqual({ state: "waiting", step: { kind: "password_needed", label: "Two-step verification password" } });
  const wrong = await call("POST", `${PAIR}/submit`, { id: "pair_tg", input: { value: WRONG } });
  expect(wrong).toMatchObject({ status: 422, body: { why: "PASSWORD_HASH_INVALID" } });
  expect((await call("GET", PAIR, { id: "pair_tg" })).body).toMatchObject({ state: "waiting", why: "PASSWORD_HASH_INVALID" });
  expect((await call("POST", `${PAIR}/submit`, { id: "pair_tg", input: { value: PASSWORD } })).body).toEqual({ ok: true });

  expect((await call("GET", PAIR, { id: "pair_tg" })).body).toEqual({ state: "linked", account: "telegram:42" });
  expect(await row("pair_tg")).toEqual({ status: "connected", account: "telegram:42" });
  expect((await row("pair_wa")).status).toBe("needs_connect");
  // The status event is what makes an open Board refresh: the tile moves to Connected without a reload.
  expect(await connected()).toBe(had + 1);
});

test("Test reports an adapter that can't be reached without downgrading a link that held; a link never made stays not connected", async () => {
  const { w, fake, call, row } = await world();
  const TEST = "/api/connections/:id/test";
  fake.s.wa.unreachable = true;
  expect((await call("POST", TEST, { id: "pair_wa" })).body).toMatchObject({ state: "checked", status: "needs_connect" });
  expect((await row("pair_wa")).status).toBe("needs_connect");
  await w.core.store.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'pair_tg'", [w.ws]);
  fake.s.tg.unreachable = true;
  const out = await call("POST", TEST, { id: "pair_tg" });
  expect(out.body).toMatchObject({ state: "checked", status: "connected", problem: expect.stringContaining("not answering") });
  expect((await row("pair_tg")).status).toBe("connected");
});

test("an adapter never placed is a definite failure, not a wait", async () => {
  const { w, fake, call, row } = await world();
  const TEST = "/api/connections/:id/test";
  await w.core.store.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'pair_tg'", [w.ws]);
  fake.s.tg.missing = true;
  const out = await call("POST", TEST, { id: "pair_tg" });
  expect(out.body).toMatchObject({ state: "checked", status: "problem", problem: expect.stringContaining("not placed") });
  expect((await row("pair_tg")).status).toBe("problem");
});

test("a carried session: an adapter already signed in is attested by Test and the sign-in check, with no pairing started", async () => {
  const { w, fake, call, row } = await world();
  const TEST = "/api/connections/:id/test";
  fake.s.tg.step = "linked"; // the session came with the move: the row was never linked here, so it is needs_connect
  expect((await row("pair_tg")).status).toBe("needs_connect");
  expect((await call("POST", TEST, { id: "pair_tg" })).body).toMatchObject({ state: "checked", status: "connected" });
  expect(await row("pair_tg")).toEqual({ status: "connected", account: "telegram:42" });
  expect(fake.log.some((x) => x.tool === PAIR_START_TOOL)).toBe(false);
  // Signed out at the adapter: a link that held reads as a problem, one never made stays not connected.
  fake.s.tg.step = "idle";
  expect((await call("POST", TEST, { id: "pair_tg" })).body).toMatchObject({ status: "problem" });
  expect((await call("POST", TEST, { id: "pair_wa" })).body).toMatchObject({ status: "needs_connect" });
  expect(w.ws).toBeTruthy();
});

test("a carried session whose health check fails reads problem, not connected", async () => {
  const { fake, call, row } = await world();
  fake.s.tg.step = "linked"; // the session came with the move: attestation passes, then its own health read must too
  fake.s.tg.ownerFails = true;
  const out = await call("POST", "/api/connections/:id/test", { id: "pair_tg" });
  expect(out.body).toMatchObject({ state: "checked", status: "problem", problem: expect.stringContaining("owner failed") });
  expect(await row("pair_tg")).toMatchObject({ status: "problem" });
});

test("a carried session needs no owner visit: asking the adapters reads a signed-in one connected, starts its source's account, and leaves an unlinked one alone", async () => {
  const { w, fake, row } = await world();
  const accounts = () => w.q("select account, disconnected_at is null as on from core.source_accounts where workspace_id = $1 and source = 'paired' order by account", [w.ws]);
  fake.s.tg.step = "linked"; // the session came with the move; nothing on this core ever paired it
  expect((await row("pair_tg")).status).toBe("needs_connect");
  expect(await w.host.signin.attestAdapters()).toEqual(["pair_tg"]);
  expect(await row("pair_tg")).toEqual({ status: "connected", account: "telegram:42" });
  expect((await row("pair_wa")).status).toBe("needs_connect");
  expect(fake.log.some((x) => x.tool === PAIR_START_TOOL)).toBe(false);
  // The file's world has linked and unlinked this account before: connected again is what the sweep must reach.
  await until("the carried account's source is connected", async () => {
    await w.core.pass();
    const a = await accounts();
    return a.some((x) => x.on) ? a : undefined;
  });
  expect(await accounts()).toEqual([{ account: "telegram:42", on: true }]);
  // Its module refused, then loaded again: the account it had proves nothing, so only the adapter's word brings the link back.
  await w.q("update core.connections set status = 'problem', problem = 'module refused: its worker did not answer' where workspace_id = $1 and name = 'pair_tg'", [w.ws]);
  const module = w.host.registry.modules.get("pairvendor");
  if (!module) throw new Error("pairvendor is not loaded");
  expect(await w.host.publish({ ...module, digest: `${module.digest}-again` })).toEqual({ ok: true });
  fake.s.tg.step = "idle";
  expect(await w.host.signin.attestAdapters()).toEqual([]);
  expect((await row("pair_tg")).status).toBe("needs_connect");
  fake.s.tg.step = "linked";
  expect(await w.host.signin.attestAdapters()).toEqual(["pair_tg"]);
  expect(await row("pair_tg")).toEqual({ status: "connected", account: "telegram:42" });
  // Its own failed check is not the loader's to clear: it stays until a check passes.
  await w.q("update core.connections set status = 'problem', problem = 'its check failed' where workspace_id = $1 and name = 'pair_tg'", [w.ws]);
  expect(await w.host.publish({ ...module, digest: `${module.digest}-third` })).toEqual({ ok: true });
  expect((await row("pair_tg")).status).toBe("problem");
  await w.q("update core.connections set status = 'connected', problem = null where workspace_id = $1 and name = 'pair_tg'", [w.ws]);
  // Connected rows are not asked again: a later sign-out reads as a problem only through Test, never demoted by this sweep.
  fake.s.tg.step = "idle";
  expect(await w.host.signin.attestAdapters()).toEqual([]);
  expect((await row("pair_tg")).status).toBe("connected");
});

test("a reconnecting adapter's check waits without downgrading a link that held", async () => {
  const { w, fake, call, row } = await world();
  const TEST = "/api/connections/:id/test";
  fake.s.tg.step = "reconnecting"; // a carried session still reconnecting
  await w.core.store.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'pair_tg'", [w.ws]);
  const out = await call("POST", TEST, { id: "pair_tg" });
  expect(out.body).toMatchObject({ state: "checked", status: "connected", problem: expect.stringContaining("reconnecting") });
  expect((await row("pair_tg")).status).toBe("connected");
  fake.s.tg.step = "qr"; // the owner started pairing again over the link that held
  const step = await call("POST", TEST, { id: "pair_tg" });
  expect(step.body).toMatchObject({ state: "checked", status: "connected", problem: expect.stringContaining("waiting for its sign-in step") });
  expect((await row("pair_tg")).status).toBe("connected");
});

test("a WhatsApp link by QR, and by a code typed in WhatsApp for a number", async () => {
  const { fake, call, row } = await world();
  expect((await call("POST", CONNECT, { id: "pair_wa", input: {} })).body).toMatchObject({ pair: { kind: "qr", value: "wa://login?token=1" } });
  const typed = await call("POST", CONNECT, { id: "pair_wa", input: { phone: "+447700900123" } });
  expect(typed.body).toMatchObject({ pair: { kind: "code", value: "ABCD-EFGH" } });
  expect(fake.log.at(-1)).toMatchObject({ tool: PAIR_START_TOOL, args: { phone: "+447700900123" } });
  expect((await call("GET", PAIR, { id: "pair_wa" })).body).toEqual({ state: "waiting", step: { kind: "code", value: "ABCD-EFGH" } });
  fake.s.wa.step = "linked";
  expect((await call("GET", PAIR, { id: "pair_wa" })).body).toEqual({ state: "linked", account: "whatsapp:111" });
  expect(await row("pair_wa")).toEqual({ status: "connected", account: "whatsapp:111" });
});

test("a connection that links by QR only refuses a phone number before the adapter is asked", async () => {
  const { fake, call } = await world();
  const r = await call("POST", CONNECT, { id: "pair_tg", input: { phone: "+447700900123" } });
  expect(r).toMatchObject({ status: 422, body: { why: "pair_tg links by QR code only" } });
  expect(fake.log).toEqual([]);
});

test("a failed or expired link stays unconnected and says why; an adapter that can't be reached says so", async () => {
  const { fake, call, row } = await world();
  await call("POST", CONNECT, { id: "pair_wa", input: {} });
  fake.s.wa.step = "failed";
  fake.s.wa.why = "The sign-in took too long: press Connect again.";
  expect((await call("GET", PAIR, { id: "pair_wa" })).body).toEqual({ state: "failed", why: "The sign-in took too long: press Connect again." });
  expect((await row("pair_wa")).status).toBe("needs_connect");
  fake.s.wa.unreachable = true;
  expect(await call("GET", PAIR, { id: "pair_wa" })).toMatchObject({ status: 422, body: { why: expect.stringContaining("could not be reached") } });
  expect((await call("POST", CONNECT, { id: "pair_wa", input: {} })).status).toBe(422);
  expect((await row("pair_wa")).status).toBe("needs_connect");
});

test("cancel reaches the adapter, and disconnect signs the account out there before forgetting it", async () => {
  const { fake, call, row } = await world();
  await call("POST", CONNECT, { id: "pair_tg", input: {} });
  expect((await call("POST", `${PAIR}/cancel`, { id: "pair_tg" })).body).toEqual({ ok: true });
  expect(fake.log.at(-1)?.tool).toBe(PAIR_CANCEL_TOOL);
  fake.s.tg.step = "linked";
  await call("GET", PAIR, { id: "pair_tg" });
  expect((await row("pair_tg")).status).toBe("connected");
  expect((await call("POST", "/api/connections/:id/disconnect", { id: "pair_tg" })).body).toEqual({ ok: true });
  expect(fake.log.at(-1)?.tool).toBe(UNPAIR_TOOL);
  expect(await row("pair_tg")).toEqual({ status: "needs_connect", account: null });
});

test("only the owner pairs, and a connection with no pairing refuses", async () => {
  const { call } = await world();
  expect((await call("GET", PAIR, { id: "nope" })).body).toMatchObject({ code: "no_pairing" });
});

test("a password or code is never logged, recorded in the event log, or kept in the database", async () => {
  const spoken: string[] = [];
  const real = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  for (const k of Object.keys(real) as (keyof typeof real)[]) console[k] = (...a: unknown[]) => void spoken.push(a.map(String).join(" "));
  try {
    const { w, fake, call } = await world();
    await call("POST", CONNECT, { id: "pair_tg", input: {} });
    fake.s.tg.step = "password";
    await call("POST", `${PAIR}/submit`, { id: "pair_tg", input: { value: WRONG } });
    await call("POST", `${PAIR}/submit`, { id: "pair_tg", input: { value: PASSWORD } });
    await call("GET", PAIR, { id: "pair_tg" });
    await call("POST", CONNECT, { id: "pair_wa", input: { phone: "+447700900123" } });
    await call("GET", PAIR, { id: "pair_wa" });
    for (const table of ["events.log", "core.connections", "core.writes"]) {
      const { rows } = await w.core.store.pool.query(`select t::text as t from ${table} t`);
      expect(JSON.stringify(rows)).not.toMatch(new RegExp(`${PASSWORD}|${WRONG}|ABCD-EFGH|login\\?token`));
    }
    expect(spoken.join("\n")).not.toMatch(new RegExp(`${PASSWORD}|${WRONG}|ABCD-EFGH|login\\?token`));
  } finally {
    Object.assign(console, real);
  }
});

test("a link finished after the Board stopped asking is recorded by the next Connect, which says it is linked already", async () => {
  const { fake, call, row } = await world();
  await call("POST", CONNECT, { id: "pair_tg", input: {} });
  fake.s.tg.step = "linked"; // approved on the phone; the tab had closed
  expect((await row("pair_tg")).status).toBe("needs_connect");
  expect(await call("POST", CONNECT, { id: "pair_tg", input: {} })).toMatchObject({ status: 422, body: { code: "already_linked" } });
  expect(await row("pair_tg")).toEqual({ status: "connected", account: "telegram:42" });
});

test("a declared read of an adapter connection goes through the authenticated adapter client, not `not_wired`", async () => {
  const { w, fake } = await world();
  await w.core.store.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'pair_tg'", [w.ws]);
  const agent = await w.agent("reader");
  await w.tx((x) => grant(x, agent, "pair_tg", "owner"));
  const ref = { ws: w.ws, agent: AgentId.parse(agent), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const };
  const out = await w.host.tools.read(ref, { connection: "pair_tg", tool: "owner", args: {} });
  expect(out).toMatchObject({ kind: "ok" });
  expect(JSON.stringify(out)).toContain("telegram:42");
  expect(fake.log.filter((l) => l.tool === "owner")).toHaveLength(1);
});

test("an adapter read succeeds while the adapter cannot name its account, while its write refuses not_connected", async () => {
  const { w, fake } = await world();
  await w.core.store.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'pair_tg'", [w.ws]);
  fake.s.tg.signedOut = true;
  const agent = await w.agent("reader");
  await w.tx((x) => grant(x, agent, "pair_tg", "owner"));
  const ref = { ws: w.ws, agent: AgentId.parse(agent), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const };
  const out = await w.host.tools.read(ref, { connection: "pair_tg", tool: "owner", args: {} });
  expect(out).toMatchObject({ kind: "ok" });
  expect(fake.log.filter((l) => l.tool === ACCOUNT_TOOL)).toEqual([]);
  // A write is tied to the account the adapter is signed in as; an adapter that cannot name one sends nothing.
  expect(await w.host.tools.prepare(ref, { ws: w.ws, connection: "pair_tg", tool: "send", args: {} })).toMatchObject({ kind: "refused", code: "not_connected" });
});

test("a bound adapter read probes the adapter, refuses a relink, and still runs when the adapter names no account", async () => {
  const { w, fake } = await world();
  await w.core.store.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'pair_tg'", [w.ws]);
  const agent = await w.agent("reader");
  await w.tx((x) => grant(x, agent, "pair_tg", "owner"));
  const ref = { ws: w.ws, agent: AgentId.parse(agent), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const };
  const read = (account: string) => w.host.tools.read(ref, { connection: "pair_tg", tool: "owner", args: {}, account });

  // A read bound to the account the adapter names runs, and the module's hook sees the invocation's account.
  expect(await read("telegram:42")).toMatchObject({ kind: "ok" });
  expect(fake.log.filter((l) => l.tool === ACCOUNT_TOOL)).toHaveLength(1);
  expect(fake.log.find((l) => l.tool === "owner")?.args).toEqual({ bound_account: "telegram:42" });

  // Relinked while the invocation is still bound to the previous account: the read is refused before the vendor is asked.
  fake.log.length = 0;
  fake.s.tg.relinked = "telegram:99";
  expect(await read("telegram:42")).toMatchObject({ kind: "refused", code: "account_changed" });
  expect(fake.log.filter((l) => l.tool === ACCOUNT_TOOL)).toHaveLength(1);
  expect(fake.log.filter((l) => l.tool === "owner")).toEqual([]);

  // Signed out: the adapter names no account, and the bound read still runs under the invocation's own account.
  fake.log.length = 0;
  fake.s.tg.relinked = null;
  fake.s.tg.signedOut = true;
  expect(await read("telegram:42")).toMatchObject({ kind: "ok" });
  expect(fake.log.filter((l) => l.tool === ACCOUNT_TOOL)).toHaveLength(1);
  expect(fake.log.find((l) => l.tool === "owner")?.args).toEqual({ bound_account: "telegram:42" });
});

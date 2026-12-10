import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endsSigned } from "@aidenhq/core-sdk";
import { argsDigest, SendAnswer, signSendAuth, STATUS_TOOL, StatusAnswer, type SendAuth, writeDigest } from "@aidenhq/core-sdk/adapter";
import { z } from "zod";
import { WriteId, type TaskId } from "../../src/kinds/index.ts";
import { adapterClient, mcpCall } from "../../src/modhost/index.ts";
import { agentSignature, DEFAULT_SIGNATURE, signText } from "../../src/writes/index.ts";
import { until } from "../until.ts";
import { gate, type Gate } from "./kill.ts";
import { fileVault } from "../file-vault.ts";

const fakeAdapter = new URL("../fakes/adapter.ts", import.meta.url).pathname;
const SIG = agentSignature(DEFAULT_SIGNATURE, "Gate");
const SIGNED = { chat_id: "42", text: `hello\n\n${SIG}` };

let g: Gate | undefined;
let stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops) await s();
  stops = [];
  await g?.close();
  g = undefined;
});

// A gate fixture plus the fake adapter as its own process, serving connection `t` with the kernel's keys.
async function world() {
  g = await gate();
  const gw = g;
  const vaultDir = mkdtempSync(join(tmpdir(), "ahq-vault-"));
  const vault = fileVault(vaultDir);
  const dataDir = mkdtempSync(join(tmpdir(), "ahq-adapter-"));
  let url = "";
  const client = adapterClient({ store: gw.db.store, ws: gw.ws, vault, locate: (c) => (c === "t" ? { service: "fake", url } : undefined) });
  const { bearer } = client.keys("fake");
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  const start = async () => {
    const p = Bun.spawn(["bun", fakeAdapter], {
      env: { ...process.env, DATABASE_URL: gw.db.url, DATA_DIR: dataDir, PUBLIC_KEY_FILE: join(vaultDir, "send_auth_key.pub"), BEARER_FILE: join(vaultDir, "adapter_fake_key"), WORKSPACE: gw.ws, ACCOUNT: "acct-1" },
      stdout: "pipe",
      stderr: "inherit",
    });
    const first = await p.stdout.getReader().read();
    url = `http://127.0.0.1:${/port (\d+)/.exec(new TextDecoder().decode(first.value))?.[1]}/mcp`;
    proc = p;
  };
  const kill = async () => {
    proc?.kill(9);
    await proc?.exited;
    proc = undefined;
  };
  stops.push(kill);
  await start();
  for (const tool of ["telegram_send", "telegram_forward"]) {
    await gw.db.owner.pool.query("insert into core.tools (workspace_id, connection, tool, access, signs) values ($1, 't', $2, 'write', $3)", [gw.ws, tool, tool === "telegram_send" ? "text" : null]);
    await gw.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 't', $3)", [gw.ws, gw.agent, tool]);
  }
  const auth = (args: unknown, o: Partial<SendAuth> = {}): string =>
    signSendAuth(String(vault.get("send_auth_key")), { workspace: gw.ws, writeId: "w1", effectKey: "k1", connection: "t", tool: "telegram_send", digest: argsDigest(args), exp: Date.now() + 60_000, signature: SIG, ...o });
  const call = async (tool: string, args: unknown, token?: string, key = bearer) => {
    const r = await mcpCall({ url, bearer: key, tool, args, ...(token ? { meta: { "aidenhq/auth": token } } : {}), timeoutMs: 30_000 });
    if (!("result" in r)) return { error: r.error, sent: r.sent };
    const answer: unknown = JSON.parse(z.object({ content: z.array(z.object({ text: z.string() })) }).parse(r.result).content[0]?.text ?? "null");
    return answer;
  };
  const send = async (args: unknown, token?: string, tool = "telegram_send") => SendAnswer.parse(await call(tool, args, token));
  // The worker's core sends to the adapter through the kernel's adapter client.
  const kernel = () => gw.start({ ADAPTER_URL: url, VAULT_DIR: vaultDir, WS: gw.ws });
  // A write outside an attempt recorded as writes' `unattended` records it, already sending: the adapter client sends it.
  const unattendedWrite = async (origin: Record<string, unknown>, args: unknown, o: { signed?: { field: string; signature: string }; account?: string } = {}) => {
    const id = randomUUID();
    const effectKey = `${String(origin.kind)}:${id}`;
    await gw.db.owner.pool.query(
      `insert into core.writes (workspace_id, id, origin, connection, tool, account, args, digest, effect_key, authority, state, signed)
       values ($1, $2, $3, 't', 'telegram_send', $7, $4, $5, $6, 'owner', 'sending', $8)`,
      [gw.ws, id, JSON.stringify(origin), JSON.stringify(args), writeDigest({ connection: "t", tool: "telegram_send", account: o.account, args }), effectKey, o.account ?? null, o.signed ? JSON.stringify(o.signed) : null],
    );
    return client.execute({ ws: gw.ws, writeId: WriteId.parse(id), connection: "t", tool: "telegram_send", effectKey, args });
  };
  const ownerWrite = (args: unknown, account?: string) => unattendedWrite({ kind: "owner", user: randomUUID() }, args, account ? { account } : {});
  return { g: gw, client, vault, auth, call, send, start, kill, kernel, ownerWrite, unattendedWrite };
}

const writeIn = (task: TaskId, state: string) => until(`a ${state} write`, async () => (await g?.q("select * from core.writes where task_id = $1 and state = $2", [task, state]))?.[0], 30_000);

test("adapter refuses an unauthorized send", async () => {
  const w = await world();
  expect(await w.send(SIGNED)).toEqual({ outcome: "refused", why: "unsigned" });
  expect(await w.send(SIGNED, "not-a-token")).toEqual({ outcome: "refused", why: "bad_signature" });
  // Well formed, but signed by a key that is not the kernel's.
  const forged = signSendAuth(generateKeyPairSync("ed25519").privateKey, { workspace: w.g.ws, writeId: "w1", effectKey: "k1", connection: "t", tool: "telegram_send", digest: argsDigest(SIGNED), exp: Date.now() + 60_000, signature: SIG });
  expect(await w.send(SIGNED, forged)).toEqual({ outcome: "refused", why: "bad_signature" });
  expect(await w.g.vendorCalls()).toBe(0);
}, 60_000);

test("adapter refuses an altered send", async () => {
  const w = await world();
  const token = w.auth(SIGNED);
  expect(await w.send({ ...SIGNED, text: SIGNED.text.replace("hello", "hellp") }, token)).toEqual({ outcome: "refused", why: "altered" });
  expect(await w.send({ ...SIGNED, chat_id: "43" }, token)).toEqual({ outcome: "refused", why: "altered" });
  // Every adapter trusts the same key: an authorization for another connection's tool of the same name is refused.
  expect(await w.send(SIGNED, w.auth(SIGNED, { connection: "whatsapp" }))).toEqual({ outcome: "refused", why: "altered" });
  expect(await w.send(SIGNED, w.auth(SIGNED, { workspace: "another-workspace" }))).toEqual({ outcome: "refused", why: "altered" });
  expect(await w.g.vendorCalls()).toBe(0);
}, 60_000);

test("a read goes through the adapter client with the adapter's bearer; an unplaced adapter and a wrong bearer fail", async () => {
  const w = await world();
  const ok = await w.client.read("t", "telegram_read", { chat_id: "42" });
  expect(ok).toMatchObject({ ok: true });
  expect(JSON.stringify(ok)).toContain('chat');
  expect(await w.client.read("nowhere", "telegram_read", { chat_id: "42" })).toEqual({ ok: false, error: expect.stringContaining("no adapter serves nowhere") });
  const wrong = await w.call("telegram_read", { chat_id: "42" }, undefined, "not-the-bearer");
  expect(wrong).toMatchObject({ sent: false });
}, 60_000);

test("a write approved for one account never goes out from another", async () => {
  const w = await world();
  expect(await w.send(SIGNED, w.auth(SIGNED, { account: "acct-2" }))).toEqual({ outcome: "refused", why: "wrong_account" });
  expect(await w.g.vendorCalls()).toBe(0);
  expect((await w.send(SIGNED, w.auth(SIGNED, { account: "acct-1" }))).outcome).toBe("delivered");
  // Through the kernel: the account is fixed at intent (the write row), so a relink while it waited is refused, not sent.
  const words = { chat_id: "42", text: "hello from the owner" };
  expect(await w.ownerWrite(words, "acct-2")).toMatchObject({ outcome: "failed", error: expect.stringContaining("wrong_account") });
  expect((await w.ownerWrite({ ...words, text: "again" }, "acct-1")).outcome).toBe("delivered");
  expect(await w.g.vendorCalls()).toBe(2);
}, 60_000);

test("the kernel learns the account an adapter is signed in as, to tie a write to it at intent", async () => {
  const w = await world();
  expect(await w.client.account("t")).toBe("acct-1");
  expect(await w.client.account("unplaced")).toBeUndefined();
}, 60_000);

test("adapter refuses an expired send", async () => {
  const w = await world();
  expect(await w.send(SIGNED, w.auth(SIGNED, { exp: Date.now() - 1 }))).toEqual({ outcome: "refused", why: "expired" });
  expect(await w.g.vendorCalls()).toBe(0);
}, 60_000);

test("adapter refuses a message without the agent signature", async () => {
  const w = await world();
  const unsigned = { chat_id: "42", text: "hello" };
  expect(await w.send(unsigned, w.auth(unsigned))).toEqual({ outcome: "refused", why: "no_agent_signature" });
  // Quoted, or not its own paragraph, the signature is not the text's own.
  for (const text of [`hello\n\n> ${SIG}`, `hello ${SIG}`]) expect(await w.send({ chat_id: "42", text }, w.auth({ chat_id: "42", text }))).toEqual({ outcome: "refused", why: "no_agent_signature" });
  // An authorization naming no signature never passes a signed tool.
  expect(await w.send(SIGNED, w.auth(SIGNED, { signature: "" }))).toEqual({ outcome: "refused", why: "no_agent_signature" });
  expect(await w.g.vendorCalls()).toBe(0);
}, 60_000);

test("the owner's own action sends the owner's words unsigned, as the kernel's authorization says", async () => {
  const w = await world();
  const words = { chat_id: "42", text: "hello from the owner" };
  expect(await w.send(words, w.auth(words, { owner: true }))).toEqual({ outcome: "delivered", result: { message_id: "m1" } });
  expect(await w.g.vendorCalls()).toBe(1);
}, 60_000);

test("the kernel sends an owner's own action unsigned, and args the adapter's schema rejects fail", async () => {
  const w = await world();
  expect(await w.ownerWrite({ chat_id: "42", text: "hello from the owner" })).toEqual({ outcome: "delivered", result: { message_id: "m1" } });
  // Rejected before the handler ran: the key was never received, so its status closes the write as failed, not unknown.
  expect(await w.ownerWrite({ chat_id: "42" })).toMatchObject({ outcome: "failed" });
  expect(await w.g.vendorCalls()).toBe(1);
}, 60_000);

test("the adapter checks the signature recorded at intent, not one rebuilt from the signer's name now", async () => {
  const w = await world();
  // Signed as Gate when it was recorded; the module that filed it is named otherwise.
  expect(await w.unattendedWrite({ kind: "module", module: "renamed" }, SIGNED, { signed: { field: "text", signature: SIG } })).toEqual({ outcome: "delivered", result: { message_id: "m1" } });
  expect(await w.g.vendorCalls()).toBe(1);
}, 60_000);

test("a refused tool never dispatches, even when authorized", async () => {
  const w = await world();
  const args = { chat_id: "42", message_id: "7" };
  expect(await w.send(args, w.auth(args, { tool: "telegram_forward" }), "telegram_forward")).toMatchObject({ outcome: "refused", why: "refused" });
  expect(await w.g.vendorCalls()).toBe(0);
}, 60_000);

test("reads need the adapter's bearer", async () => {
  const w = await world();
  expect(await w.call("telegram_read", { chat_id: "42" }, undefined, "wrong-bearer")).toMatchObject({ sent: false });
  expect(await w.call(STATUS_TOOL, { workspace: w.g.ws, effectKey: "k1" }, undefined, "")).toMatchObject({ sent: false });
  expect(await w.call("telegram_read", { chat_id: "42" })).toEqual({ chat: "42", messages: [] });
}, 60_000);

test("adapter refuses a replayed authorization", async () => {
  const w = await world();
  const token = w.auth(SIGNED);
  const first = await w.send(SIGNED, token);
  expect(first).toEqual({ outcome: "delivered", result: { message_id: "m1" } });
  expect(await w.send(SIGNED, token)).toEqual(first);
  expect(await w.g.vendorCalls()).toBe(1);
}, 60_000);

test("concurrent replay sends once", async () => {
  const w = await world();
  const token = w.auth(SIGNED);
  const release = await w.g.hold("adapter:after-vendor:telegram_send");
  const first = w.send(SIGNED, token);
  await w.g.marker("in:adapter:after-vendor:telegram_send");
  // The first is past its vendor call and not yet recorded: the duplicate is answered without a send.
  expect(await w.send(SIGNED, token)).toEqual({ outcome: "in_flight" });
  await release();
  expect(await first).toMatchObject({ outcome: "delivered" });
  expect(await w.g.vendorCalls()).toBe(1);
}, 60_000);

test("a key the adapter never received is closed by its status", async () => {
  const w = await world();
  expect(await w.client.status({ ws: w.g.ws, connection: "t", effectKey: "k1" })).toBe("failed");
  expect(await w.send(SIGNED, w.auth(SIGNED))).toMatchObject({ outcome: "failed" });
  expect(await w.g.vendorCalls()).toBe(0);
}, 60_000);

test("kernel killed after the adapter delivered resolves delivered", async () => {
  const w = await world();
  const release = await w.g.hold("w:after-vendor:telegram_send");
  const first = await w.kernel();
  const task = await w.g.task("tgsend once");
  await w.g.marker("in:w:after-vendor:telegram_send");
  await w.g.kill(first);
  await release();
  await w.kernel();
  const write = await writeIn(task, "delivered");
  // Recovered from the adapter's ledger: the vendor's result survives the kernel's death.
  expect(write.outcome).toEqual({ message_id: "m1" });
  const calls = await w.g.q("select args from public.vendor_calls");
  expect(calls).toHaveLength(1);
  expect(endsSigned(SIG, JSON.parse(String(calls[0]?.args)).text)).toBe(true);
}, 90_000);

test("adapter killed after dispatch answers unknown", async () => {
  const w = await world();
  const release = await w.g.hold("adapter:after-vendor:telegram_send");
  await w.kernel();
  const task = await w.g.task("tgsend cut off");
  await w.g.marker("in:adapter:after-vendor:telegram_send");
  await w.kill();
  await release();
  const write = await writeIn(task, "unknown");
  await w.start();
  // The same authorization replayed after the restart sends nothing: the ledger claimed it before the vendor call.
  const replay = w.auth(write.args, { writeId: write.id, effectKey: write.effect_key });
  expect(await w.send(write.args, replay)).toMatchObject({ outcome: "unknown" });
  expect(StatusAnswer.parse(await w.call(STATUS_TOOL, { workspace: w.g.ws, effectKey: write.effect_key }))).toEqual({ state: "unknown" });
  expect(await w.client.status({ ws: w.g.ws, connection: "t", effectKey: write.effect_key })).toBe("unknown");
  expect(await w.g.vendorCalls()).toBe(1);
}, 90_000);

test("endsSigned is the rule signText signs by", () => {
  for (const text of ["hello", "hello\n\n", `> quoted\n\n${SIG}`, "a\n\nb"]) expect(endsSigned(SIG, signText(DEFAULT_SIGNATURE, "Gate", text))).toBe(true);
  expect(signText(DEFAULT_SIGNATURE, "Gate", SIGNED.text)).toBe(SIGNED.text);
  for (const text of [`hello ${SIG}`, `hello\n${SIG}`, `<blockquote>\n\n${SIG}`, `x\n\n> ${SIG}`]) expect(endsSigned(SIG, text)).toBe(false);
  expect(endsSigned("", "hello")).toBe(false);
  // A tag shown as code is not a quotation.
  for (const text of ["Use `<blockquote>` for quotes.", "```\n<blockquote>\n```"]) expect(endsSigned(SIG, signText(DEFAULT_SIGNATURE, "Gate", text))).toBe(true);
  // A real opener between backtick runs that are not fences still quotes the footer.
  expect(endsSigned(SIG, `a \`\`\` <blockquote> \`\`\` b\n\n${SIG}`)).toBe(false);
});

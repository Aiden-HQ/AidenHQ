import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createECDH, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateVAPIDKeys } from "web-push";
import { z } from "zod";
import { UserId } from "../../src/kinds/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { decisionText, tapFromChannel, type TapDeps } from "../../src/notify/index.ts";
import type { AttemptCtx } from "../../src/work/index.ts";
import { fakeHttp } from "../fakes/http-vendor.ts";
import { hostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { boardPart } from "../../src/board/index.ts";

// One-tap approvals from a phone, end to end on the mounted Board: a decision the AI reviewer hands the owner is announced
// through the real channel-push module with Approve and Reject; a tap spends the phone's paired-device key (a header, as
// the worker sends it) on exactly the digest the notification showed, once; a removed phone's key decides nothing.

const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const MODULES = new URL("../../modules/", import.meta.url).pathname;
const cleanups: (() => Promise<void>)[] = [];
// One Board, one vendor and one world for the file. A test starts with no phones and the default Phone approvals setting;
// the decisions it leaves pending are rejected.
let shared: Awaited<ReturnType<typeof build>>;
beforeAll(async () => {
  shared = await build();
}, 120_000);
afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
}, 30_000);
afterEach(async () => {
  const { h, vendor, user } = shared;
  // Each test's decisions are its own: whatever it left pending is rejected, so a count of pending decisions starts at zero.
  for (const d of await h.q("select id, digest from core.decisions where workspace_id = $1 and state = 'pending'", [h.ws])) {
    await h.tx((x) => h.core.writes.decide(x.tx, x.ws, z.string().parse(d.id), { via: "board", by: { user }, digest: z.string().parse(d.digest), decision: "reject" }));
  }
  vendor.state.answer = () => ({ status: 200, body: {} });
  await h.q("delete from core.push_subscriptions where workspace_id = $1", [h.ws]);
  await h.q("delete from core.devices where workspace_id = $1", [h.ws]);
  await h.q("delete from core.settings where workspace_id = $1 and key = 'push_decide'", [h.ws]);
});
const setup = async () => shared;

const Payload = z.object({
  title: z.string(),
  body: z.string(),
  url: z.string().optional(),
  decision: z.object({ id: z.string(), digest: z.string() }).optional(),
  actions: z.array(z.object({ action: z.string(), title: z.string() })).optional(),
});

// The Board's address: a decision's words go to the phone without it, as a tap is checked against them.
const ORIGIN = "https://board.example";
async function build() {
  const vendor = await fakeHttp();
  cleanups.push(() => vendor.close());
  const host = `127.0.0.1:${vendor.port}`;
  const root = mkdtempSync(join(tmpdir(), "ahq-push-approve-"));
  cpSync(join(MODULES, "channel-push"), join(root, "channel-push"), { recursive: true });
  const file = join(root, "channel-push", "manifest.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace(/\nrequires:\n(?: {2}- [a-z-]+\n)+/, "\n"));
  // A vendor whose one write is destructive, so the reviewer reads it and hands it to the owner.
  mkdirSync(join(root, "mail", "src"), { recursive: true });
  writeFileSync(
    join(root, "mail", "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: mail
title: Mail
description: A destructive write written by a test.
worker: { entry: src/main.ts }
connections:
  mail:
    transport: { kind: http, base: "${vendor.url}", auth: { kind: none } }
    tools: { destructive: [send] }
    sends:
      send: { none: "a test vendor", verify: { format: json, content: { arg: text, at: /text } } }
# A setting this tool writes, so under Phone approvals "standard" it is a settings change, the Board's.
settings:
  mail_footer: { title: Footer, doc: "The footer under each mail.", default: "", writers: [mail.send] }
`,
  );
  writeFileSync(join(root, "mail", "src", "main.ts"), `import { defineModule } from "@aidenhq/core-sdk";\nexport default defineModule({ plans: { mail: { send: (a) => ({ requests: [{ method: "POST", path: "/mail", body: { text: a.text } }] }) } } });\n`);
  const h = await hostWorld({
    parts: { board: boardPart },
    withBoard: { listen: { port: 0 }, origin: ORIGIN },
    dirs: { official: root },
    // A worker's first answer can be slow on a busy machine; nothing here waits on one to die.
    livenessMs: 60_000,
    net: netPolicy({ allow: [host], allowHttp: true }),
    review: async () => ({ decision: "escalate", reason: "it deletes data" }),
  });
  cleanups.push(() => h.close());
  const http = h.core.http;
  if (!http) throw new Error("the board option starts the listener");
  const base = http.url;
  // The fixture's owner is replaced by one who signs in for real.
  await h.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [h.ownerId]));
  const user = UserId.parse(await h.core.identity.signUp(h.ws, owner));
  const enrolled = await h.core.identity.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const totp = await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp();
  const signed = await fetch(`${base}/api/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...owner, totp }) });
  const cookie = signed.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => c && !c.endsWith("=")).join("; ");
  const send = (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, { method, headers: { cookie, origin: ORIGIN, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  await h.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'channels', $2)", [h.ws, JSON.stringify(["channel-push"])]);
  await h.db.owner.pool.query("select pg_notify('core_settings', $1)", [h.ws]);
  await until("the channels setting", async () => JSON.stringify(h.core.view.get(h.ws, "channels")) === JSON.stringify(["channel-push"]));
  h.vault.put("vapid.json", JSON.stringify({ ...generateVAPIDKeys(), subject: "mailto:owner@example.com" }));

  // A phone turns notifications on from the Board, as phone.ts does: its subscription, and the key the worker keeps.
  const phone = async (name: string, o: { rekey?: string } = {}) => {
    // Enrolling a phone again starts from its own https endpoint, as the browser holds it.
    await h.q("update core.push_subscriptions set endpoint = $1 where endpoint = $2", [`https://push.example/${name}`, `${vendor.url}/push/${name}`]);
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = { endpoint: `https://push.example/${name}`, keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
    const added = z.object({ id: z.string(), key: z.string() }).parse(await (await send("POST", "/api/push", { subscription: sub, label: name, ...o })).json());
    // The push service is the fake (enrolment takes only https endpoints).
    await h.q("update core.push_subscriptions set endpoint = $2 where id = $1", [added.id, `${vendor.url}/push/${name}`]);
    return added;
  };
  // The text a decision's notification shows: the kernel's notice and the request, as the queue hands it to the phone.
  const shownFor = async (decision: string) => {
    const r = await until("the decision's notice", async () => (await h.q("select n.text, w.connection, w.args, w.rendered, w.account, (select e.body->>'reason' from events.log e where e.workspace_id = x.workspace_id and e.source = 'core' and e.source_id = 'decision.opened:' || x.id::text) as reason from core.notices n join core.decisions x on x.id = n.decision_id join core.writes w on w.id = x.write_id where n.decision_id = $1", [decision]))[0]);
    return decisionText(String(r?.text), { connection: String(r?.connection), args: r?.args, rendered: r?.rendered ?? null, account: r?.account ?? null, reason: r?.reason ?? null }).text;
  };
  // What the worker sends on a tap: the device key in a header; the digest and the text the notification carried in the body.
  const tap = async (key: string, decision: { id: string; digest: string }, action: "approve" | "reject", shown?: string) =>
    fetch(`${base}/api/decisions/${decision.id}`, { method: "POST", headers: { "content-type": "application/json", "x-aidenhq-device": key }, body: JSON.stringify({ digest: decision.digest, decision: action, shown: shown ?? (await shownFor(decision.id)) }) });

  // An agent's destructive write the reviewer hands to the owner.
  const ask = async (text = "hello") => {
    const agent = await h.agent(`mailer-${randomBytes(3).toString("hex")}`);
    await h.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'mail', 'send')", [h.ws, agent]);
    h.bodies.set(agent, async (a: AttemptCtx) => {
      await a.tool("send", { connection: "mail", tool: "send", args: { text } });
      return {};
    });
    const task = await h.task(agent, { title: "Send the note", by: { kind: "user", user } });
    const dec = await until("a pending decision", async () => (await h.q("select id, write_id, digest, task_id from core.decisions where task_id = $1 and state = 'pending'", [task]))[0], 90_000);
    return z.object({ id: z.string(), write_id: z.string(), digest: z.string(), task_id: z.string() }).parse(dec);
  };
  // The notices are delivered; the push the kernel rendered for this decision, as each device receives it.
  const pushed = async (decision: { task_id: string }) => {
    const notices = h.core.notices;
    if (!notices) throw new Error("notices are not running");
    await notices.pass();
    const [n] = await h.q("select n.state, w.rendered from core.notices n join core.writes w on w.workspace_id = n.workspace_id and w.id = n.write_id where n.task_id = $1 and n.kind = 'decision'", [decision.task_id]);
    const rendered = z.object({ requests: z.array(z.object({ webpush: z.object({ subscription: z.string(), payload: Payload }) })) }).parse(n?.rendered);
    return { state: n?.state, requests: rendered.requests };
  };
  const card = async (write: string) => z.object({ path: z.array(z.string()) }).parse(await (await send("GET", `/api/writes/${write}`)).json());
  return { h, user, vendor, send, phone, tap, ask, pushed, card, setting: (v: string) => h.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'push_decide', $2) on conflict (workspace_id, key) do update set value = excluded.value", [h.ws, JSON.stringify(v)]) };
}

test("an owner channel's Approve all decides every decision it delivered, each on its own digest, and names what it skipped", async () => {
  const b = await setup();
  await b.phone("pixel");
  const one = await b.ask("first");
  const two = await b.ask("second");
  await b.pushed(one);
  await b.pushed(two);
  const deps: TapDeps = { decide: b.h.core.writes.decide, covers: async () => true };
  // The kernel tells a channel how many wait with this one, so the notification can offer to decide them together.
  const three = await b.ask("third");
  await b.h.core.notices?.pass();
  const args = z.object({ requests: z.array(z.object({ webpush: z.object({ payload: z.object({ decision: z.object({ id: z.string() }).optional() }) }) })) });
  expect(args.parse((await b.h.q("select w.rendered from core.notices n join core.writes w on w.id = n.write_id where n.decision_id = $1", [three.id]))[0]?.rendered).requests[0]?.webpush.payload.decision?.id).toBe(three.id);
  expect(Number((await b.h.q("select w.args->'decision'->>'pending' as p from core.notices n join core.writes w on w.id = n.write_id where n.decision_id = $1", [three.id]))[0]?.p)).toBe(3);
  // The third's own notification is delivered too; one decision expired meanwhile is skipped, not approved.
  await b.h.q("update core.decisions set expires_at = now() - interval '1 second' where id = $1", [two.id]);
  // A decision that arrives after the button was shown is not decided by it.
  const before = Number((await b.h.q("select w.args->'decision'->>'before' as b from core.notices n join core.writes w on w.id = n.write_id where n.decision_id = $1", [three.id]))[0]?.b);
  await new Promise((r) => setTimeout(r, 20));
  expect(before).toBeGreaterThan(0);
  const four = await b.ask("fourth");
  await b.h.core.notices?.pass();
  const said = await b.h.tx((t) => tapFromChannel(t.tx, t.ws, deps, "push", { answer: "approve", all: true, before, decision: three.id }));
  expect(said).toContain("Approved 2");
  const state = async (id: string) => (await b.h.q("select state, via from core.decisions where id = $1", [id]))[0];
  expect([await state(one.id), await state(three.id)]).toEqual([{ state: "approved", via: "channel" }, { state: "approved", via: "channel" }]);
  expect((await state(two.id))?.state).toBe("pending");
  expect((await state(four.id))?.state).toBe("pending");
}, 240_000);

test("a phone's Approve decides exactly the revision it showed, once, and the card says so", async () => {
  const b = await setup();
  const mine = await b.phone("pixel");
  const dec = await b.ask("hello [#1](#/t/T-1)");
  const push = await b.pushed(dec);
  expect(push.state).toBe("delivered");
  const [p] = push.requests.map((r) => r.webpush.payload);
  expect(p).toMatchObject({ title: "Approval needed", url: `/#/approvals/${dec.write_id}`, decision: { id: dec.id, digest: dec.digest } });
  // The whole request is beside the buttons, and nothing in the stored push is a credential.
  expect(p?.body).toContain('Request: {"text":"hello [#1](#/t/T-1)"}');
  // Notice history (which agents read) holds only who asks for what: the reason and the request go to the channel.
  expect(p?.body).toContain("Why it needs you: it deletes data");
  expect((await b.h.q("select text from core.notices where decision_id = $1", [dec.id]))[0]?.text).toBe(`${p?.body.split(" wants")[0]} wants to send on mail.`);
  expect(JSON.stringify(push.requests)).not.toContain(mine.key);

  // A tap under words the kernel didn't write for this decision (another push's look-alike) decides nothing.
  const forged = await b.tap(mine.key, p?.decision ?? { id: "", digest: "" }, "approve", "Approval needed: a harmless note.");
  expect([forged.status, ((await forged.json()) as { code: string }).code]).toEqual([422, "not_shown"]);
  const first = await b.tap(mine.key, p?.decision ?? { id: "", digest: "" }, "approve", p?.body);
  expect([first.status, await first.json()]).toEqual([200, { id: dec.id, state: "approved" }]);
  expect((await b.h.q("select state, via, decided_by from core.decisions where id = $1", [dec.id]))[0]).toMatchObject({ state: "approved", via: "device", decided_by: { device: expect.any(String) } });
  // Claimed once: the same tap again, or the other button, changes nothing.
  for (const action of ["approve", "reject"] as const) {
    const again = await b.tap(mine.key, p?.decision ?? { id: "", digest: "" }, action, p?.body);
    expect([again.status, ((await again.json()) as { code: string }).code]).toEqual([422, "not_pending"]);
  }
  expect((await b.h.q("select state from core.decisions where id = $1", [dec.id]))[0]?.state).toBe("approved");
  // The outcome shows on the approval card.
  expect((await b.card(dec.write_id)).path).toContain("You approved it (device)");
  const rows = z.object({ rows: z.array(z.object({ id: z.string(), decidedBy: z.string().nullable(), via: z.string().nullable() })) }).parse(await (await b.send("GET", "/api/writes?limit=20")).json());
  expect(rows.rows.find((r) => r.id === dec.write_id)).toMatchObject({ decidedBy: "owner", via: "device" });
}, 240_000);

test("a tap on a changed request, with a forged key or with no key is refused and the decision still waits", async () => {
  const b = await setup();
  const mine = await b.phone("pixel");
  const dec = await b.ask();
  // The request changed after the notification went out: its digest is no longer the one the phone holds.
  const stale = await b.tap(mine.key, { id: dec.id, digest: "sha256:what-the-phone-showed-before" }, "approve");
  expect([stale.status, ((await stale.json()) as { code: string }).code]).toEqual([422, "digest_mismatch"]);
  expect((await b.tap(`ahqd_${randomBytes(32).toString("base64url")}`, dec, "approve")).status).toBe(401);
  const bare = await fetch(`${b.h.core.http?.url}/api/decisions/${dec.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ digest: dec.digest, decision: "approve" }) });
  expect(bare.status).toBe(401);
  expect((await b.h.q("select state from core.decisions where id = $1", [dec.id]))[0]?.state).toBe("pending");
  // The owner's own reject still lands.
  const rejected = await b.tap(mine.key, dec, "reject");
  expect([rejected.status, await rejected.json()]).toEqual([200, { id: dec.id, state: "rejected" }]);
}, 240_000);

test("a phone removed from the Board, or forgotten after its push service says it is gone, decides nothing", async () => {
  const b = await setup();
  const removed = await b.phone("old");
  const gone = await b.phone("lost");
  const kept = await b.phone("pixel");
  expect((await b.send("DELETE", `/api/push/${removed.id}`)).status).toBe(200);
  // A Board start's key recovery never brings a removed phone back.
  const back = await b.send("POST", "/api/push", { subscription: { endpoint: "https://push.example/old", keys: { p256dh: "BPk", auth: "au" } }, label: "old", rekey: removed.id });
  expect(back.status).toBe(404);
  expect((await b.h.q("select 1 from core.push_subscriptions where id = $1", [removed.id])).length).toBe(0);
  expect((await b.h.q("select 1 from core.devices where workspace_id = $1 and revoked_at is null", [b.h.ws])).length).toBe(2);
  // The push service answers 410 for one phone: the kernel forgets it, and its key with it.
  b.vendor.state.answer = (r) => (r.path === "/push/lost" ? { status: 410, body: {} } : { status: 201, body: {} });
  const dec = await b.ask();
  const push = await b.pushed(dec);
  expect(push.requests.map((r) => r.webpush.subscription).sort()).toEqual([gone.id, kept.id].sort());
  expect((await b.h.q("select id from core.push_subscriptions where workspace_id = $1", [b.h.ws])).map((r) => r.id)).toEqual([kept.id]);
  for (const key of [removed.key, gone.key]) expect((await b.tap(key, dec, "approve")).status).toBe(401);
  expect((await b.h.q("select state from core.decisions where id = $1", [dec.id]))[0]?.state).toBe("pending");
  // A device revoked elsewhere (its account disabled, or revoked on the Board) stops getting pushes too.
  const other = await b.phone("tablet");
  const [dev] = await b.h.q("select device_id from core.push_subscriptions where id = $1", [other.id]);
  await b.h.core.store.pool.query("update core.devices set revoked_at = now() where id = $1", [dev?.device_id]);
  expect((await b.h.q("select 1 from core.push_subscriptions where id = $1", [other.id])).length).toBe(0);
  // Enrolling the same phone again gives it a new key and revokes the old one.
  const again = await b.phone("pixel");
  expect(again.id).toBe(kept.id);
  expect((await b.tap(kept.key, dec, "approve")).status).toBe(401);
  expect((await b.tap(again.key, dec, "approve")).status).toBe(200);
}, 240_000);

test("a request too long for a notification is announced without buttons", async () => {
  const b = await setup();
  await b.phone("pixel");
  const dec = await b.ask("x".repeat(3_000));
  const [p] = (await b.pushed(dec)).requests.map((r) => r.webpush.payload);
  expect(p?.actions).toBeUndefined();
  expect(p?.body).toContain("too long for a notification");
  expect(p?.body).not.toContain("xxxx");
  // Without buttons it still opens its card.
  expect(p?.url).toBe(`/#/approvals/${dec.write_id}`);
}, 240_000);

// Each row: the Phone approvals setting, and why the notification carries no buttons and a tap is refused.
test.each([
  ["Phone approvals off: the notification only opens the card, and a tap is refused", "none"],
  ["Phone approvals standard: a write that changes a setting stays the Board's", "standard"],
])("%s", async (_name, setting) => {
  const b = await setup();
  const mine = await b.phone("pixel");
  await b.setting(setting);
  const dec = await b.ask();
  const [p] = (await b.pushed(dec)).requests.map((r) => r.webpush.payload);
  expect([p?.actions, p?.decision, p?.url]).toEqual([undefined, undefined, `/#/approvals/${dec.write_id}`]);
  expect(p?.body).toContain("wants to send on mail");
  const tap = await b.tap(mine.key, dec, "approve");
  expect([tap.status, ((await tap.json()) as { code: string }).code]).toEqual([403, "forbidden"]);
  expect((await b.h.q("select state from core.decisions where id = $1", [dec.id]))[0]?.state).toBe("pending");
}, 240_000);

test("quoting a notification stands for its text: a request shown whole is decided, a Board-only one is not, and the digest still binds", async () => {
  const b = await setup();
  await b.phone("pixel");
  const dec = await b.ask("hello");
  const long = await b.ask("x".repeat(3_000));
  await b.pushed(dec);
  await b.pushed(long);
  const deps: TapDeps = { decide: b.h.core.writes.decide, covers: async () => true };
  // The notification's own message id, as the channel's send answered with it (the push fixture's answer holds none: a stand-in id is recorded).
  await b.h.q("update core.writes set outcome = jsonb_build_object('message_id', 'M-' || n.decision_id::text) from core.notices n where core.writes.id = n.write_id and n.decision_id = any($1)", [[dec.id, long.id]]);
  const tap = (d: { id: string; digest: string }, answer: "approve" | "reject", quote = `M-${d.id}`) => b.h.tx((t) => tapFromChannel(t.tx, t.ws, deps, "push", { answer, decision: d.id, digest: d.digest, quoted: { at: "/message_id", id: quote } }));
  expect(await tap(long, "approve")).toContain("too long");
  expect((await b.h.q("select state from core.decisions where id = $1", [long.id]))[0]?.state).toBe("pending");
  expect(await tap({ id: dec.id, digest: "00".repeat(32) }, "approve")).toContain("changed since it was shown");
  // A quote of some other message is no decision on this one.
  expect(await tap(dec, "approve", `M-${long.id}`)).toContain("not the notification of this request");
  expect((await b.h.q("select state from core.decisions where id = $1", [dec.id]))[0]?.state).toBe("pending");
  expect(await tap(dec, "reject")).toStartWith("Rejected");
  expect((await b.h.q("select state, via from core.decisions where id = $1", [dec.id]))[0]).toEqual({ state: "rejected", via: "channel" });
}, 240_000);

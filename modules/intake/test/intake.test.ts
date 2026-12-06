import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../service/src/store.ts";
import { apply, BUILTIN, setSources, settle, type Ctx, type Ev } from "../service/src/rules.ts";
import { BATCH_ITEMS, createJudgment, COALESCE_MS, REANNOUNCE_MS } from "../service/src/judgment.ts";
import { drain, type Kernel } from "../service/src/effects.ts";
import { corrections, ownerRule, proposeLearned, ruleExecutor } from "../service/src/learn.ts";
import { settlePage } from "../service/src/reader.ts";
import { DAY0_MAX, due, init } from "../service/src/day0.ts";

// What the source modules declare (intake.sources): a mailbox has no channels, a chat does.
setSources([{ connection: "google_workspace", prefix: "gmail", label: "Email", channels: false }, { connection: "slack", prefix: "slack", label: "Slack" }, { connection: "telegram_account", prefix: "telegram", label: "Telegram" }, { connection: "whatsapp_account", prefix: "whatsapp", label: "WhatsApp" }]);
import { intakeTools } from "../service/src/tools.ts";

const T0 = Date.parse("2026-11-30T10:00:00Z");
const dbPath = () => join(mkdtempSync(join(tmpdir(), "intake-")), "intake.db");
function fresh(path = dbPath()): Store {
  const s = openStore(path);
  for (const b of BUILTIN) s.putRule({ origin: "builtin", ...b }, T0);
  s.putRule({ origin: "module", match: { connection: "google_workspace", kind: ["calendar_reply"] }, action: "leave", source: "module:aria:0" }, T0);
  return s;
}
const ctx = (s: Store, canRoute = () => false): Ctx => ({ rules: s.rules(), marker: s.marker, canRoute });
const mail = (over: Partial<Ev> = {}): Ev => ({ connection: "google_workspace", resource: "owner@example.com", kind: "message", thread: "t1", author: "dana@acme.com", author_name: "Dana", text: "Renewal terms\nCan you sign off?", ...over, id: `owner@example.com:${over.id ?? "m1"}` });
const log = () => {};
const outbox = (s: Store) => s.outbox().map((o) => ({ op: o.op, key: o.key, body: JSON.parse(o.body) }));

test("rules settle in order: owner, signals, module, builtin, judgment", () => {
  const s = fresh();
  assert.equal(settle({ connection: "intake", resource: "queue", id: "jb:1", kind: "judgment" }, ctx(s)).action, "leave");
  const label = settle({ connection: "google_workspace", resource: "owner@example.com", id: "a:t9:label:5", object: "owner@example.com:t9", kind: "label_change", data: { added: ["Aiden"] } }, ctx(s));
  assert.deepEqual([label.action, label.target, label.source], ["route", "owner", "gmail:label:t9"]);
  assert.equal(settle(mail({ data: { automated: "list" } }), ctx(s)).action, "drop");
  assert.equal(settle(mail({ kind: "calendar_reply" }), ctx(s)).action, "leave");
  s.putRule({ origin: "module", match: { connection: "google_workspace", kind: ["drive_file"] }, action: "leave", source: "module:google:0" }, T0);
  assert.equal(settle(mail({ kind: "drive_file" }), ctx(s)).action, "leave");
  assert.equal(settle(mail(), ctx(s)).action, "judge");
  // A conversation whose task closed gets no second task from code: re-labelling it is judged.
  s.putMarker({ conv: "gmail:t8", task: "task-8" }, T0);
  s.closeTask("task-8");
  assert.equal(settle({ connection: "google_workspace", resource: "owner@example.com", id: "a:t8:label:6", object: "owner@example.com:t8", kind: "label_change", data: { added: ["Aiden"] } }, ctx(s)).action, "judge");
  // The owner's rule on a sender comes before the module's rule and the signals' absence alike.
  ownerRule(s, { key: "google_workspace|author|dana@acme.com", action: "drop", source: "page:dana" }, T0);
  const owned = settle(mail({ kind: "calendar_reply" }), ctx(s));
  assert.equal(owned.action, "drop");
  assert.equal(s.rules().find((r) => r.id === owned.rule)!.origin, "owner");
  // A route to an agent happens in code only when the agent can take it; otherwise the item is judged.
  ownerRule(s, { key: "slack|resource|C1", action: "route:engineer", source: "page:c1" }, T0);
  const sl: Ev = { connection: "slack", resource: "C1", id: "C1:1.1", kind: "message", author: "U1", text: "the build broke" };
  assert.equal(settle(sl, ctx(s)).action, "judge");
  assert.deepEqual(settle(sl, ctx(s, () => true)).target, "engineer");
});

// A Slack message naming another bot and not the owner is that bot's ask: the connector marks it, and Intake leaves it before
// module and learned rules, so a learned route:owner on the sender files nothing. Without the flag the same rule still files.
test("a message addressed to another bot files nothing, even under a learned route:owner rule", () => {
  const s = fresh();
  const key = "slack|author|U_DANA";
  s.putRule({ origin: "learned", match: { connection: "slack", author: ["U_DANA"] }, action: "route:owner", key, source: `learned:${key}` }, T0);
  const ask: Ev = { connection: "slack", resource: "C13", id: "C13:1796229458.000100", kind: "message", author: "U_DANA", author_name: "Dana",
    text: "<@U0OTHERBT> can you take this?", data: { other_bot: true } };
  assert.deepEqual(settle(ask, ctx(s)), { action: "leave", why: "a message addressed to another bot" });
  s.tx(() => apply(s, ask, settle(ask, ctx(s)), T0));
  assert.equal(outbox(s).filter((o) => o.op === "file").length, 0, "no owner task from another bot's ask");
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM pending").get() as { n: number }).n, 0, "and no judgment item either");
  // A flagged reply in a conversation with an open task is still noted on it (the bot's ask may close an owner task).
  s.putMarker({ conv: "slack:C13:1796229458.000100", task: "task-9", author: "U_DANA" }, T0);
  assert.deepEqual(settle({ ...ask, author: "U_DANA" }, ctx(s)), { action: "note", task: "task-9", judge: true, why: "In a conversation with an open task." });
  // The same sender without the flag still routes to the owner, as before.
  const direct: Ev = { connection: "slack", resource: "C13", id: "C13:1796229458.000200", kind: "message", author: "U_DANA", author_name: "Dana", text: "Can you sign off?" };
  assert.deepEqual([settle(direct, ctx(s)).action, settle(direct, ctx(s)).target], ["route", "owner"]);
  // The owner's own rules still apply first: an owner drop on the sender drops a flagged message too.
  ownerRule(s, { key, action: "drop", source: "page:dana" }, T0);
  assert.equal(settle(ask, ctx(s)).action, "drop");
});

test("a held Slack item is left before an owner rule that matches its author", () => {
  const s = fresh();
  s.putRule({ origin: "owner", match: { connection: "slack", author: ["U123"] }, action: "route:owner", source: "owner:0" }, T0);
  const slack = (over: Partial<Ev> = {}): Ev => ({ connection: "slack", resource: "C9", id: "C9:1.2", kind: "message", author: "U123", ...over });
  assert.equal(settle(slack({ held: true }), ctx(s)).action, "leave");
  assert.deepEqual([settle(slack(), ctx(s)).action, settle(slack(), ctx(s)).target], ["route", "owner"]);
});

test("an owner reply in a conversation with an open task is noted and judged", () => {
  const s = fresh();
  s.putMarker({ conv: "gmail:t1", task: "task-1", author: "dana@acme.com" }, T0);
  const ev = mail({ id: "m2", author: "owner@example.com", data: { from_owner: true }, text: "Signed, see attached." });
  const r = settle(ev, ctx(s));
  assert.deepEqual([r.action, r.task, r.judge], ["note", "task-1", true]);
  // Someone else in the thread is noted only.
  assert.equal(settle(mail({ id: "m3", author: "lee@acme.com" }), ctx(s)).judge, false);
  s.tx(() => apply(s, { ...ev, connection: "google_workspace" }, r, T0));
  const [note] = outbox(s);
  assert.equal(note!.op, "comment");
  assert.equal(note!.body.task, "task-1");
  // Who wrote and the link, never the message's words (a code or password must not land on a task).
  assert.doesNotMatch(note!.body.body, new RegExp(String(ev.text ?? "never-present").slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal((s.db.prepare("SELECT state FROM pending").get() as { state: string }).state, "queued");
});

test("judgment stays pending across a restart until intake_decide commits", () => {
  const path = dbPath();
  let s = fresh(path);
  settlePage(s, [mail({ id: "m1" }), mail({ id: "m2" }), mail({ id: "m9", thread: "t2" })], 10, () => ctx(s), T0);
  let j = createJudgment(s);
  assert.deepEqual(j.cut(T0 + 1000), [], "a conversation is coalesced for its quiet period first");
  // A conversation that keeps talking is still offered once its first item has waited the window.
  settlePage(s, [mail({ id: "m4" })], 11, () => ctx(s), T0 + COALESCE_MS);
  const [batch] = j.cut(T0 + COALESCE_MS + 1);
  const wake = outbox(s).find((o) => o.op === "event")!;
  assert.deepEqual(wake.body, { connection: "intake", resource: "queue", kind: "judgment", id: `jb:${batch}`, data: { batch, items: 4 } });
  j.logged(`jb:${batch}`, 41);
  s.db.close();

  // Restart: the batch is still offered; its wake was read (the routine's cursor passed it) without a decision.
  s = openStore(path);
  j = createJudgment(s);
  assert.equal(j.items(batch, 0).items.length, 4);
  assert.deepEqual(j.sweep(T0 + COALESCE_MS + 1000, 41), [], "not before two hours");
  assert.deepEqual(j.sweep(T0 + COALESCE_MS + REANNOUNCE_MS + 2, 40), [], "an unread wake is not repeated");
  assert.deepEqual(j.sweep(T0 + COALESCE_MS + REANNOUNCE_MS + 2, 41), [batch]);
  assert.ok(outbox(s).some((o) => o.body.id === `jb:${batch}:1`));
  const items = j.items(batch, 0).items.map((i) => String(i.item));
  assert.deepEqual(j.decide(items.map((item) => ({ item, outcome: "nothing" as const })), T0 + REANNOUNCE_MS * 2), { decided: 4, already: [], unknown: [] });
  assert.equal(j.status(T0).pending, 0);
  assert.deepEqual(j.sweep(T0 + REANNOUNCE_MS * 5, 99), []);
  assert.deepEqual(j.decide([{ item: items[0]!, outcome: "owner", task: "x" }], T0).already, [items[0]]);
  // A long conversation is split into batches of at most 20 items.
  settlePage(s, Array.from({ length: 45 }, (_, i) => mail({ id: `l${i}`, thread: "long" })), 50, () => ctx(s), T0);
  assert.deepEqual(j.cut(T0 + COALESCE_MS + 1).map((b) => j.items(b, 0).items.length + (j.items(b, 0).done ? 0 : 99)), [20, 20, 5]);
});

test("a note retried after a lost answer posts once", async () => {
  const s = fresh();
  s.putMarker({ conv: "gmail:t1", task: "task-1" }, T0);
  const ev = mail({ id: "m5" });
  s.tx(() => apply(s, ev, settle(ev, ctx(s)), T0));
  const posted: string[] = [];
  let lose = true;
  const kernel: Kernel = { call: async (_m, path, body: any) => {
    assert.match(path, /^\/v1\/tasks\/task-1\/comment$/);
    if (!posted.includes(body.key)) posted.push(body.key);
    if (lose) { lose = false; throw Object.assign(new Error("socket hang up"), { status: 0 }); }
    return { comment: "", duplicate: true };
  } };
  assert.equal((await drain(kernel, s, { now: () => T0, log })).left, 1);
  assert.deepEqual(await drain(kernel, s, { now: () => T0, log }), { done: 1, left: 0 });
  assert.equal(posted.length, 1);
  // The same write is never owed again: settling the item again changes nothing.
  s.tx(() => apply(s, ev, settle(ev, ctx(s)), T0));
  assert.equal(s.outbox().length, 0);
  // A note on a task that closed meanwhile: the conversation has no open task now, and the item is judged instead.
  const late = mail({ id: "m6" });
  s.tx(() => apply(s, late, settle(late, ctx(s)), T0));
  await drain({ call: async () => ({ comment: "", already: true }) }, s, { now: () => T0, log });
  assert.equal(s.marker("gmail:t1")!.open, 0);
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM pending WHERE id = ?").get("google_workspace:owner@example.com:m6") as { n: number }).n, 1);
});

test("over 2,000 pending, old low-value items go into one digest; none while paused", () => {
  const s = fresh();
  const old = T0 - 13 * 3600_000;
  s.tx(() => {
    const ins = s.db.prepare("INSERT INTO pending (id, conv, refs, bytes, low, state, batch, at) VALUES (?, ?, ?, 10, ?, 'queued', NULL, ?)");
    for (let i = 0; i < 2001; i++) ins.run(`p${i}`, `c${i}`, JSON.stringify(mail({ id: `x${i}` })), i < 30 ? 1 : 0, i < 40 ? old : T0);
  });
  const j = createJudgment(s);
  assert.equal(j.digest(T0, true), 0);
  assert.equal(j.digest(T0, undefined), 0, "a routine whose state is unknown is treated as paused");
  assert.equal(j.digest(T0, false), 30);
  const notes = outbox(s).filter((o) => o.op === "notify");
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.body.kind, "digest");
  assert.match(notes[0]!.body.text, /30 lower-priority items/);
  assert.equal(j.status(T0).pending, 1971);
  assert.equal(j.digest(T0, false), 0);
});

/** 20 decisions on one sender, all "nothing". */
function decided(s: Store, n = 20) {
  const evs = Array.from({ length: n }, (_, i) => mail({ id: `n${i}`, thread: `th${i}`, author: "news@acme.com" }));
  settlePage(s, evs, 1, () => ctx(s), T0);
  const j = createJudgment(s);
  for (const b of j.cut(T0 + COALESCE_MS + 1)) j.decide(j.items(b, 0).items.map((i) => ({ item: String(i.item), outcome: "nothing" as const })), T0 + COALESCE_MS + 2);
  // Items over one page: decide the rest.
  for (let b = j.items(undefined).batch; b; b = j.items(undefined).batch) j.decide(j.items(b, 0).items.map((i) => ({ item: String(i.item), outcome: "nothing" as const })), T0 + COALESCE_MS + 2);
}

test("20 identical decisions on one sender file one intake.rule write", async () => {
  const s = fresh();
  decided(s, 19);
  const filed: any[] = [];
  const kernel: Kernel = { call: async (_m, path, body) => { filed.push([path, body]); return { id: "k-0000000000000001" }; } };
  assert.equal(await proposeLearned(kernel, s, T0 + COALESCE_MS + 3, async () => "holder", log), 0);
  settlePage(s, [mail({ id: "n19", thread: "th19", author: "news@acme.com" })], 2, () => ctx(s), T0);
  const j = createJudgment(s);
  for (const b of j.cut(T0 + COALESCE_MS + 1)) j.decide(j.items(b, 0).items.map((i) => ({ item: String(i.item), outcome: "nothing" as const })), T0 + COALESCE_MS + 2);
  assert.equal(await proposeLearned(kernel, s, T0 + COALESCE_MS + 3, async () => "holder", log), 1);
  assert.equal(await proposeLearned(kernel, s, T0 + COALESCE_MS + 4, async () => "holder", log), 0);
  assert.equal(filed.length, 1);
  const [path, body] = filed[0];
  assert.equal(path, "/v1/writes");
  assert.equal(body.kind, "intake.rule");
  assert.equal(body.task, "holder");
  assert.deepEqual([body.args.key, body.args.action, body.args.match], ["google_workspace|author|news@acme.com", "drop", { connection: "google_workspace", author: ["news@acme.com"] }]);
  assert.equal(body.args.evidence.length, 10);
});

test("a fail-open approval never activates a learned rule; a finished approval does", async () => {
  const s = fresh();
  const ex = ruleExecutor(s, () => T0);
  const args = { key: "slack|resource|C9", match: { connection: "slack", resource: ["C9"] }, action: "drop", evidence: [] };
  const planned = await ex.plan({ kind: "intake.rule", args, requester: {} as any, task: "holder" });
  assert.match(String(planned.card?.sentence), /set aside without a task/);
  const base = { id: "k-0000000000000001", kind: "intake.rule", args, digest: "d", idempotency_key: "i" };
  assert.equal((await ex.execute({ ...base, review: { decision: "approve", code: "fail_open" } })).ok, false);
  assert.equal((await ex.execute({ ...base })).ok, false);
  assert.equal(s.rules().filter((r) => r.origin === "learned").length, 0);
  assert.equal((await ex.execute({ ...base, review: { decision: "approve", code: null } })).ok, true);
  const learned = s.rules().filter((r) => r.origin === "learned");
  assert.deepEqual(learned.map((r) => [r.key, r.action]), [["slack|resource|C9", "drop"]]);
  assert.equal(settle({ connection: "slack", resource: "C9", id: "C9:1.2", kind: "message", text: "lunch?" }, ctx(s)).action, "drop");
});

test("an owner cancel fact makes one owner drop rule and removes a contradicting learned rule; an agent's cancel does nothing", async () => {
  const s = fresh();
  const key = "google_workspace|author|dana@acme.com";
  s.putMarker({ conv: "gmail:t1", task: "T1", key, author: "dana@acme.com" }, T0);
  s.putMarker({ conv: "gmail:t2", task: "T2", key: "google_workspace|author|lee@acme.com" }, T0);
  s.putRule({ origin: "learned", match: { connection: "google_workspace", author: ["dana@acme.com"] }, action: "route:owner", key, source: `learned:${key}` }, T0);
  s.set("facts", "9");
  const at = new Date(T0 + 3600_000).toISOString();
  const kernel: Kernel = { call: async (_m, path) => {
    if (path.startsWith("/v1/facts")) return { facts: [{ seq: 10, type: "task.status_changed", task: "T1" }, { seq: 11, type: "task.status_changed", task: "T2" }, { seq: 12, type: "task.commented", task: "T1" }], tail: 12 };
    if (path === "/v1/flow?task=T1") return { facts: [{ seq: 10, type: "task.status_changed", task: "T1", actor: "account:u1", at, data: { from: "todo", to: "cancelled" } }] };
    if (path === "/v1/flow?task=T2") return { facts: [{ seq: 11, type: "task.status_changed", task: "T2", actor: "agent:inbox-agent", at, data: { from: "todo", to: "cancelled" } }] };
    throw new Error(`unexpected ${path}`);
  } };
  assert.equal(await corrections(kernel, s, T0, log), 1);
  s.set("facts", "9");
  assert.equal(await corrections(kernel, s, T0, log), 1, "replaying the same fact keeps one rule");
  const mine = s.rules().filter((r) => r.origin === "owner" || r.origin === "learned");
  assert.deepEqual(mine.map((r) => [r.origin, r.key, r.action, r.source]), [["owner", key, "drop", "fact:10"]]);
  assert.equal(s.marker("gmail:t2")!.open, 0, "an agent's cancel only closes the task's conversation");
  // Each closed email task's thread loses `Aiden`, once, in its own mailbox when known.
  const called: unknown[][] = [];
  await drain({ call: async () => ({}) }, s, { now: () => T0, log, tool: async (c, t, a) => void called.push([c, t, a]) });
  assert.deepEqual(called, [["google_workspace", "gmail_label", { thread_id: "t1", remove: ["Aiden"] }], ["google_workspace", "gmail_label", { thread_id: "t2", remove: ["Aiden"] }]] as unknown[][]);
  s.set("facts", "9");
  await corrections(kernel, s, T0, log);
  await drain({ call: async () => ({}) }, s, { now: () => T0, log, tool: async (c, t, a) => void called.push([c, t, a]) });
  assert.equal(called.length, 2, "a replayed close clears nothing twice");
});

test("day 0: once per source, an hour after its first item, at most 50 open conversations queued for judgment", async () => {
  const s = fresh();
  init(s, T0);
  settlePage(s, [mail({ id: "m1" })], 5, () => ctx(s), T0);
  due(s, T0 + 59 * 60_000);
  assert.equal(outbox(s).filter((o) => o.body.kind === "day0").length, 0, "not before the hour");
  due(s, T0 + 3600_000);
  due(s, T0 + 7200_000);
  assert.deepEqual(outbox(s).filter((o) => o.body.kind === "day0").map((o) => o.body.data), [{ connection: "google_workspace" }], "one wake per source");
  due(s, T0 + 3600_000 + 3 * 86_400_000);
  assert.equal(outbox(s).filter((o) => o.body.kind === "day0").length, 2, "a wake not taken within the log's retention is posted again");

  const tool = intakeTools({ store: s, judgment: createJudgment(s), now: () => T0, ctx: () => ctx(s), status: () => ({}) }).find((t) => t.name === "intake_day0")!;
  const caller = { agent: "inbox-agent", roles: [] };
  const item = (n: number) => ({ resource: "owner@example.com", id: `owner@example.com:d${n}`, thread: `dt${n}`, author: "x@acme.com", text: "Can you approve?", at: new Date(T0 - n * 60_000).toISOString(), open: "ask" });
  s.putMarker({ conv: "gmail:dt0", task: "task-0" }, T0); // a conversation with an open task is in hand already
  ownerRule(s, { key: "google_workspace|author|y@acme.com", action: "drop", source: "page:y", name: null }, T0); // the owner's "never show me" holds on day 0
  const items = Array.from({ length: 60 }, (_, i) => ({ ...item(i), ...(i === 1 ? { author: "y@acme.com" } : {}) }));
  const r = await tool.run({ connection: "google_workspace", found: 80, items }, caller) as { queued: number; set_aside: number; more: number };
  assert.deepEqual([r.queued, r.set_aside, r.more], [DAY0_MAX - 2, 2, 30]);
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM pending WHERE json_extract(refs, '$.data.day0') = 'ask'").get() as { n: number }).n, DAY0_MAX - 2);
  assert.equal(outbox(s).filter((o) => o.op === "notify").length, 1, "one line about the rest");
  await assert.rejects(tool.run({ connection: "google_workspace", found: 1, items: [item(99)] }, caller), /already taken/);
  due(s, T0 + 30 * 86_400_000);
  assert.equal(outbox(s).filter((o) => o.body.kind === "day0").length, 2, "a taken day 0 is never posted again");
  await assert.rejects(tool.run({ connection: "slack", found: 1, items: [item(99)] }, caller), /no day 0 waiting/);

  // An install that read its sources before day 0 existed files none for them.
  const old = fresh();
  old.set("cursor", "3");
  old.markProcessed("slack:C1:1.0", T0);
  init(old, T0);
  due(old, T0 + 7200_000);
  assert.equal(outbox(old).filter((o) => o.body.kind === "day0").length, 0);
});

test("intake_decide refuses missing, empty and non-array decisions instead of deciding nothing", async () => {
  const s = fresh();
  const j = createJudgment(s);
  const tool = intakeTools({ store: s, judgment: j, now: () => T0, ctx: () => ctx(s), status: () => ({}) }).find((t) => t.name === "intake_decide")!;
  const caller = { agent: "inbox-agent", roles: [] };
  const settles = async (args: Record<string, unknown>) => {
    try { return await tool.run(args, caller); } catch (e) { return { error: (e as Error).message }; }
  };
  for (const [what, args] of [["missing", {}], ["empty", { decisions: [] }], ["non-array", { decisions: 5 }], ["null", { decisions: null }]] as const) {
    const r = await settles(args);
    assert.ok("error" in (r as object), `${what} decisions threw`);
    assert.match((r as { error: string }).error, /decisions is required: an array of \{ item, outcome \}/, what);
    assert.notDeepEqual(r, { decided: 0, already: [], unknown: [] }, `${what} decisions never answers decided:0`);
  }
});

test("intake_decide accepts one full queue batch and refuses more than the batch ceiling", async () => {
  const s = fresh();
  const j = createJudgment(s);
  const tool = intakeTools({ store: s, judgment: j, now: () => T0, ctx: () => ctx(s), status: () => ({}) }).find((t) => t.name === "intake_decide")!;
  const caller = { agent: "inbox-agent", roles: [] };
  const schema = tool.inputSchema as { properties: { decisions: { maxItems: number } } };
  assert.equal(schema.properties.decisions.maxItems, BATCH_ITEMS, "the schema's cap is the queue's batch ceiling");
  settlePage(s, Array.from({ length: BATCH_ITEMS + 1 }, (_, i) => mail({ id: `b${i}`, thread: "batch" })), 60, () => ctx(s), T0);
  const [batch] = j.cut(T0 + COALESCE_MS + 1);
  const items = j.items(batch, 0).items.map((i) => String(i.item));
  assert.equal(items.length, BATCH_ITEMS);
  const full = await tool.run({ decisions: items.map((item) => ({ item, outcome: "nothing" })) }, caller) as { decided: number };
  assert.equal(full.decided, BATCH_ITEMS, "a full batch is decided, not refused");
  await assert.rejects(async () => tool.run({ decisions: Array.from({ length: BATCH_ITEMS + 1 }, (_, i) => ({ item: `x${i}`, outcome: "nothing" })) }, caller), new RegExp(`at most ${BATCH_ITEMS} entries`));
});

// Intake's backlog digest is one per owner-local day: a second batch the same day adds no second digest, and the
// next owner-local day produces a new one.
test("intake's backlog digest dedupes to one per owner-local day", () => {
  const prev = process.env.OWNER_TIMEZONE;
  process.env.OWNER_TIMEZONE = "Asia/Dubai"; // UTC+4: the owner's day starts four hours before UTC's
  try {
    const s = fresh();
    // Two aged low-value batches the same owner-local day: 01:00 and 03:00 UTC are both 2026-11-30 in Dubai.
    const first = Date.parse("2026-11-30T01:00:00Z");
    const second = Date.parse("2026-11-30T03:00:00Z");
    const add = (n: number, at: number) => s.tx(() => {
      const ins = s.db.prepare("INSERT INTO pending (id, conv, refs, bytes, low, state, batch, at) VALUES (?, ?, ?, 10, 1, 'queued', NULL, ?)");
      for (let i = 0; i < 2001; i++) ins.run(`p${n}-${i}`, `c${n}-${i}`, JSON.stringify(mail({ id: `x${n}-${i}` })), i < 3 ? at - 13 * 3600_000 : at);
    });
    add(1, first);
    const j = createJudgment(s);
    // Three low-value items aged past DIGEST_LOW_MS: the first digest sets those aside.
    assert.equal(j.digest(first, false), 3);
    add(2, second);
    // A second aged batch the same owner-local day is left queued (not marked digested without reaching the owner) and adds no
    // second message: today's digest is already owed.
    assert.equal(j.digest(second, false), 0);
    assert.equal(outbox(s).filter((o) => o.op === "notify").length, 1, "one digest per owner-local day");
    // The next owner-local day: yesterday's held batch goes with today's into one new digest.
    const next = Date.parse("2026-12-01T01:00:00Z");
    add(3, next);
    assert.ok(j.digest(next, false) >= 3, "the next owner-local day gets a new digest");
    assert.equal(outbox(s).filter((o) => o.op === "notify").length, 2);
    const keys = outbox(s).filter((o) => o.op === "notify").map((o) => o.body.dedupe_key);
    assert.deepEqual(keys, ["intake:digest:2026-11-30", "intake:digest:2026-12-01"]);
  } finally {
    if (prev === undefined) delete process.env.OWNER_TIMEZONE;
    else process.env.OWNER_TIMEZONE = prev;
  }
});

// `digested_today` counts what went into today's digest, on the owner's clock, not a UTC-day tally.
test("digested_today counts each day's digested items on the owner's day", () => {
  const prev = process.env.OWNER_TIMEZONE;
  process.env.OWNER_TIMEZONE = "Asia/Dubai";
  try {
    const s = fresh();
    const at = Date.parse("2026-11-30T01:00:00Z"); // 05:00 in Dubai, the same owner-local day
    s.tx(() => {
      const ins = s.db.prepare("INSERT INTO pending (id, conv, refs, bytes, low, state, batch, at) VALUES (?, ?, ?, 10, 1, 'queued', NULL, ?)");
      for (let i = 0; i < 2001; i++) ins.run(`p${i}`, `c${i}`, JSON.stringify(mail({ id: `x${i}` })), i < 4 ? at - 14 * 3600_000 : at);
    });
    assert.equal(createJudgment(s).digest(at, false), 4);
    assert.equal(createJudgment(s).status(at).digested_today, 4);
  } finally {
    if (prev === undefined) delete process.env.OWNER_TIMEZONE;
    else process.env.OWNER_TIMEZONE = prev;
  }
});

// An ask the owner already answered in the same Slack thread is never filed as an owner task: the queue carries the later
// owner message in the same conversation, marks the root item answered, and files nothing when the routine says `owner`.
test("a root ask the owner answered in its thread is marked answered and files no owner task", () => {
  const s = fresh();
  // A Slack event's id is `<channel>:<ts>`, and that ts is the message's own epoch (the kernel's `at` is ingest time).
  const root: Ev = { connection: "slack", resource: "C9", id: "C9:1796229458.000100", kind: "message", author: "U_DANA", author_name: "Dana",
    text: "Can you approve the renewal by Thursday?", at: "2026-12-02T16:37:38Z" };
  const reply: Ev = { connection: "slack", resource: "C9", id: "C9:1796305163.000200", kind: "message", author: "U_OWNER", author_name: "Mudit",
    thread: "1796229458.000100", from_owner: true, text: "Approved, go ahead.", at: "2026-12-03T13:39:23Z" };
  // A second thread with no reply after its ask, to show an unanswered ask still reaches a task.
  const open: Ev = { connection: "slack", resource: "C9", id: "C9:1796230800.000300", kind: "message", author: "U_LEE", text: "Sign this off?", at: "2026-12-02T17:00:00Z" };
  settlePage(s, [root, reply, open], 3, () => ctx(s), T0);
  const j = createJudgment(s);
  const [batch] = j.cut(T0 + COALESCE_MS + 1);
  const items = j.items(batch, 0).items;
  const byItem = new Map(items.map((i) => [String(i.item), i]));
  assert.equal(byItem.get(`slack:${root.id}`)!.answered, true, "the root ask is marked answered");
  assert.equal(byItem.get(`slack:${root.id}`)!.answered_at, "2026-12-03T13:39:23.000Z", "the flag names when the owner replied");
  assert.equal(byItem.get(`slack:${reply.id}`)!.answered, undefined, "the owner's own message is not answered by itself");
  assert.equal(byItem.get(`slack:${open.id}`)!.answered, undefined, "an ask with no later owner message is not answered");
  // The routine still decides as today; the answered item's `owner` outcome is recorded as nothing and files nothing.
  const rootItem = String(byItem.get(`slack:${root.id}`)!.item);
  // The routine files before it decides: a task it created for the answered ask is closed, not left open and untracked.
  const task = "00000000-0000-4000-8000-000000000001";
  assert.deepEqual(j.decide([{ item: rootItem, outcome: "owner", task }], T0 + COALESCE_MS + 2), { decided: 1, already: [], unknown: [] });
  const writes = outbox(s);
  assert.equal(writes.filter((o) => o.op === "file").length, 0, "no owner task from an answered ask");
  assert.deepEqual(writes.filter((o) => o.op === "close").map((o) => [o.body.task, o.body.status]), [[task, "done"]]);
  assert.equal(s.marker("slack:C9:1796229458.000100"), undefined, "and no marker for a task never filed");
  const decided = s.db.prepare("SELECT outcome FROM decisions WHERE item = ?").all(rootItem) as { outcome: string }[];
  assert.deepEqual(decided.map((d) => d.outcome), ["nothing", "nothing"], "each narrow key records the settled outcome");
});

// A foreign bot's reply is an ordinary `bot: true` event the builtin drop sets aside, but it is kept per conversation: a later
// ask in that same thread is marked answered, while a bot reply in another thread, another conversation, or before the ask is not.
test("a bot's in-thread reply marks the ask answered; a bot message elsewhere does not", () => {
  const s = fresh();
  const root: Ev = { connection: "slack", resource: "C13", id: "C13:1796229458.000100", kind: "message", author: "U_DANA", text: "<@U_BOT> can you check?", at: "2026-12-02T16:37:38Z" };
  const botReply: Ev = { connection: "slack", resource: "C13", id: "C13:1796305163.000200", kind: "message", author: "U_BOT", thread: "1796229458.000100", bot: true, text: "Checked: it is fine.", at: "2026-12-03T13:39:23Z" };
  const open: Ev = { connection: "slack", resource: "C13", id: "C13:1796230800.000300", kind: "message", author: "U_LEE", text: "Sign this off?", at: "2026-12-02T17:00:00Z" };
  const earlier: Ev = { connection: "slack", resource: "C13", id: "C13:1796200000.000050", kind: "message", author: "U_LEE", text: "Before the bot?", at: "2026-12-02T09:00:00Z" };
  const elsewhere: Ev = { connection: "slack", resource: "C14", id: "C14:1796230800.000400", kind: "message", author: "U_LEE", text: "Other channel?", at: "2026-12-02T17:00:00Z" };
  const botElsewhere: Ev = { connection: "slack", resource: "C14", id: "C14:1796305163.000500", kind: "message", author: "U_BOT", bot: true, text: "A top-level bot note.", at: "2026-12-03T13:39:23Z" };
  const botBefore: Ev = { connection: "slack", resource: "C13", id: "C13:1796200000.000060", kind: "message", author: "U_BOT", thread: "1796200000.000050", bot: true, text: "Earlier.", at: "2026-12-02T09:01:00Z" };
  settlePage(s, [root, open, earlier, elsewhere, botReply, botElsewhere, botBefore], 7, () => ctx(s), T0);
  const j = createJudgment(s);
  const items = new Map(j.items(j.cut(T0 + COALESCE_MS + 1)[0], 0).items.map((i) => [String(i.item), i]));
  assert.equal(items.get(`slack:${root.id}`)!.answered, true, "the bot's reply in its thread answers it");
  assert.equal(items.get(`slack:${root.id}`)!.answered_at, "2026-12-03T13:39:23.000Z");
  assert.equal(items.get(`slack:${open.id}`)!.answered, undefined, "a top-level ask in the same channel is a different conversation");
  assert.equal(items.get(`slack:${earlier.id}`)!.answered, undefined, "a bot reply sent before the ask is not its answer");
  assert.equal(items.get(`slack:${elsewhere.id}`)!.answered, undefined, "a bot message in another conversation answers nothing here");
  // The bot's messages never became judgment items themselves.
  assert.equal(items.has(`slack:${botReply.id}`), false, "the bot reply stays out of the queue");
});

// A reply is kept while its conversation still waits for judgment, so a paused routine that resumes keeps the answer it owes.
test("a bot reply outlives a long pause while its ask is still queued", () => {
  const s = fresh();
  const ask: Ev = { connection: "slack", resource: "C15", id: "C15:1796229458.000100", kind: "message", author: "U_DANA", text: "<@U_BOT> ping", at: "2026-12-02T16:37:38Z" };
  const reply: Ev = { connection: "slack", resource: "C15", id: "C15:1796305163.000200", kind: "message", author: "U_BOT", thread: "1796229458.000100", bot: true, at: "2026-12-03T13:39:23Z" };
  settlePage(s, [ask, reply], 2, () => ctx(s), T0);
  s.prune(T0 + 20 * 864e5);
  const j = createJudgment(s);
  const items = new Map(j.items(j.cut(T0 + 20 * 864e5 + COALESCE_MS + 1)[0], 0).items.map((i) => [String(i.item), i]));
  assert.equal(items.get(`slack:${ask.id}`)!.answered, true, "the queued ask still sees its bot answer after a long pause");
});

// A source may list a message late: an owner message that was sent before the ask must not mark it answered just because it
// was ingested after it. Slack's own `ts` decides, not the kernel's ingest order.
test("an owner message ingested late but sent before the ask does not mark it answered", () => {
  const s = fresh();
  const ask: Ev = { connection: "slack", resource: "C11", id: "C11:1796305163.000100", kind: "message", author: "U_DANA", at: "2026-12-04T09:00:00Z", seq: 200, text: "Approve?" };
  const ownerEarlier: Ev = { connection: "slack", resource: "C11", id: "C11:1796229458.000200", kind: "message", author: "U_OWNER", thread: "1796305163.000100",
    from_owner: true, at: "2026-12-04T09:01:00Z", seq: 201, text: "Approved (sent before the ask)." };
  settlePage(s, [ask, ownerEarlier], 2, () => ctx(s), T0);
  const j = createJudgment(s);
  const items = new Map(j.items(j.cut(T0 + COALESCE_MS + 1)[0], 0).items.map((i) => [String(i.item), i]));
  assert.equal(items.get(`slack:${ask.id}`)!.answered, undefined, "a message sent before the ask is not an answer to it, though ingested after");
  // And the routine's `owner` outcome for it is kept: the ask is still owed.
  const writes = (j.decide([{ item: String(items.get(`slack:${ask.id}`)!.item), outcome: "owner", task: "00000000-0000-4000-8000-000000000002" }], T0 + COALESCE_MS + 2), outbox(s));
  assert.equal(writes.filter((o) => o.op === "close").length, 0, "the task is kept: the ask was never answered");
});

// A task `task_create` deduplicated onto already tracks another outstanding request: an answered ask must not close it.
test("an answered ask does not close an open task already tracking its conversation", () => {
  const s = fresh();
  const root: Ev = { connection: "slack", resource: "C12", id: "C12:1796229458.000100", kind: "message", author: "U_DANA", at: "2026-12-02T16:37:38Z", text: "Approve?" };
  const reply: Ev = { connection: "slack", resource: "C12", id: "C12:1796305163.000200", kind: "message", author: "U_OWNER", thread: "1796229458.000100", from_owner: true, at: "2026-12-03T13:39:23Z", text: "Approved." };
  settlePage(s, [root, reply], 2, () => ctx(s), T0);
  // Another message in the thread became a task before this older ask was judged, so `task_create` deduplicates onto it.
  const existing = "00000000-0000-4000-8000-000000000003";
  s.putMarker({ conv: "slack:C12:1796229458.000100", task: existing }, T0);
  const j = createJudgment(s);
  const items = new Map(j.items(j.cut(T0 + COALESCE_MS + 1)[0], 0).items.map((i) => [String(i.item), i]));
  assert.equal(items.get(`slack:${root.id}`)!.open_task, existing, "the item sees the task its conversation already has");
  j.decide([{ item: String(items.get(`slack:${root.id}`)!.item), outcome: "owner", task: existing }], T0 + COALESCE_MS + 2);
  assert.equal(outbox(s).filter((o) => o.op === "close").length, 0, "the already-open task keeps the other outstanding request");
  assert.equal(s.marker("slack:C12:1796229458.000100")!.open, 1, "and it stays open");
});

// One ingest pass gives every event the same `at`; a source with no send time in the event is ordered by the log's seq, and
// an unanswered ask in another conversation is not affected.
test("a root ask and its owner reply drained in one ingest pass are still ordered by seq", () => {
  const s = fresh();
  const at = "2026-12-02T16:37:38Z";
  const root: Ev = { connection: "google_workspace", resource: "owner@example.com", kind: "message", id: "a:m20", thread: "t20", author: "dana@acme.com", at, seq: 100, text: "Approve?" };
  const reply: Ev = { connection: "google_workspace", resource: "owner@example.com", kind: "message", id: "a:m21", thread: "t20", author: "owner@example.com", data: { from_owner: true }, at, seq: 101, text: "Approved." };
  const own: Ev = { connection: "google_workspace", resource: "owner@example.com", kind: "message", id: "a:m22", thread: "t21", author: "owner@example.com", data: { from_owner: true }, at, seq: 102, text: "Late thought." };
  settlePage(s, [root, reply, own], 3, () => ctx(s), T0);
  const j = createJudgment(s);
  const items = new Map(j.items(j.cut(T0 + COALESCE_MS + 1)[0], 0).items.map((i) => [String(i.item), i]));
  assert.equal(items.get(`google_workspace:${root.id}`)!.answered, true, "the earlier seq is answered by a later owner event");
  assert.equal(items.get(`google_workspace:${own.id}`)!.answered, undefined, "the latest owner event has no later owner event");
});

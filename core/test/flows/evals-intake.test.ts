import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { append } from "../../src/events/index.ts";
import { SandboxId, TaskId, WorkspaceId, type Actor } from "../../src/kinds/index.ts";
import { createModels, createOpenRouter, OPENROUTER_PICKS } from "../../src/models/index.ts";
import { closeEnvelope } from "../../src/policy/index.ts";
import type { AgentCalls } from "../../src/sandbox/index.ts";
import { codeHostFor, localCodeHost } from "../../src/sandbox/index.ts";
import type { Engine } from "../../src/engine/index.ts";
import type { Store } from "../../src/store/index.ts";
import { close, itemOwner, resumeWait } from "../../src/work/index.ts";
import { itemKey } from "../../modules/intake/src/subscriber.ts";
import { resultOf, type EvalCase } from "../../evals/cases.ts";
import { captureAttempt } from "../../evals/capture.ts";
import type { CodexEval } from "../../evals/codex.ts";
import { intakeEval, Own } from "../../evals/intake.ts";
import { evalDatabases, liveRoot, openReplay, runWindow, type Window } from "../../evals/tape.ts";
import { fakeServer } from "../fake-openrouter.ts";
import { fileVault } from "../file-vault.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { moduleRoot } from "../module-world.ts";
import { STUBS } from "../../modules/intake/test/world.ts";
import { until } from "../until.ts";

// Intake's per-item eval on a run the core recorded here: Intake's agent decides five items through the real module, the owner
// corrects two of them afterwards (a cancel within 48 h, a rule on a sender), the run is captured with Intake's rows and the
// corrections, then replayed twice in a world where Intake runs for real (its dispatcher files the replay's tasks and alerts),
// and scored. No fixture text from the private store is used.

const MODULES = new URL("../../modules/", import.meta.url).pathname;
const ADMIN = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres";
let w: LoopWorld | undefined;
const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  await w?.close();
  w = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

type Q = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
type Call = (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

/** The first agent box a run waits on, driven by `script` as Codex would, then ended: returns its attempt. */
async function driveBox(o: { q: Q; store: Store; ws: WorkspaceId; engine: Engine; calls: AgentCalls }, script: (call: Call) => Promise<void>): Promise<string> {
  const b = await until(
    "an agent box waits",
    async () => (await o.q("select s.id, s.work_item, s.wait, s.untrusted, s.gen from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.workspace_id = $1 and s.spec->>'mode' = 'agent' and s.state in ('launching', 'running')", [o.ws]))[0],
    30_000,
  );
  const item = String(b.work_item);
  const owner = await o.store.tx((tx) => itemOwner(tx, o.ws, item));
  if (!owner.ref) throw new Error("no attempt holds the box");
  const caller = { ws: o.ws, sandbox: SandboxId.parse(b.id), gen: Number(b.gen), kind: "session" as const, ref: owner.ref, item, untrusted: b.untrusted === true, envelope: null };
  const served = await o.calls.tools(caller);
  if (served) await o.calls.listed(caller, served.map((t) => t.name));
  await script(async (name, args) => {
    const out = await o.calls.call(caller, name, args);
    if (!out.isError) await o.calls.released(caller, name, args);
    return out;
  });
  await o.store.tx(async (tx) => {
    const ended = await tx.query("update core.sandboxes set state = 'exited', result = $2, ended_at = now() where id = $1 returning envelope::text as envelope", [b.id, JSON.stringify({ exit: "done", final: "Decided 5 items.", harnessSession: "thread" })]);
    const envelope = ended.rows[0]?.envelope;
    if (envelope) await closeEnvelope(tx, { ws: o.ws, id: String(envelope) });
    await resumeWait({ tx, ws: o.ws, engine: o.engine }, String(b.wait), { exited: true });
  });
  return String(owner.ref.attempt);
}

// Five Slack lines, each its own sender and conversation.
const LINES = [
  { author: "U1", resource: "D1", text: "Can you review the board deck by Friday?" },
  { author: "U2", resource: "D2", text: "Please approve the vendor invoice." },
  { author: "U3", resource: "D3", text: "FYI the offsite lunch moved to noon." },
  { author: "U4", resource: "D4", text: "Prod is down and I need you on the bridge now." },
  { author: "U5", resource: "D5", text: "Any thoughts on the hiring plan?" },
];
type Decision = Record<string, unknown> & { outcome: string };
const decisions = (ids: Map<string, string>, by: Record<string, Decision>) => Object.entries(by).map(([author, d]) => ({ item: ids.get(author), ...d }));
const owner = (title: string): Decision => ({ outcome: "owner", title, body: `${title}, asked in Slack.` });
const ALERT: Decision = { outcome: "alert", text: "Prod is down: U4 needs you on the bridge now." };
const NOTHING: Decision = { outcome: "nothing" };

/** Reads Intake's items as the box got them, and records `by` (sender → decision) on them. */
const decide = (by: Record<string, Decision>) => async (call: Call) => {
  const read = await call("intake__intake_items", {});
  expect(read.isError).toBe(false);
  const r = resultOf(read.text, false, { connection: "intake", tool: "intake_items", fenced: true });
  const items = r.kind === "ok" ? (r.result as { items: { item: string; author: string }[] }).items : [];
  const ids = new Map(items.map((i) => [i.author, i.item]));
  expect(ids.size).toBe(5);
  const out = await call("intake__intake_decide", { decisions: decisions(ids, by) });
  expect(out.isError).toBe(false);
};

/** A Codex runtime whose boxes stay launching: the test drives each box's calls itself. */
function manualCodex(): CodexEval {
  const launcher = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/runs" ? Response.json([]) : req.method === "DELETE" ? Response.json({ ok: true }) : new Response("{}", { status: 503 })) });
  closers.push(() => launcher.stop(true));
  const data = tmp("eval-box-");
  return {
    image: "test",
    close: () => undefined,
    world: async () => ({
      http: { port: 0 },
      sandbox: () => ({ launcher: { url: `http://127.0.0.1:${launcher.port}`, key: () => "launcher-key", boxUrl: "http://10.231.10.1:8200" }, codeHost: codeHostFor({ local: localCodeHost(join(data, "local")) }), dataDir: data, scope: { listed: () => false, agentsOrgs: () => [] }, price: () => "unlisted", openrouterKey: () => undefined, image: () => "aidenhq-computer:test", backstopMs: 60_000 }),
      toolTimes: () => [],
      close: async () => undefined,
    }),
  };
}

/** One replay of the captured run in a world where Intake runs for real; its box decides `by`. */
async function replay(c: EvalCase, by: Record<string, Decision>): Promise<Window> {
  const or = fakeServer({ models: { data: Object.values(OPENROUTER_PICKS).map((p) => ({ id: p.model, pricing: { prompt: "1e-7", completion: "2e-7" }, context_length: 200_000, top_provider: { max_completion_tokens: 8_000 } })) } });
  closers.push(() => or.stop());
  const models = createModels({ providers: [createOpenRouter({ secret: { secret: () => "k" }, upstream: or.url })], active: () => undefined, log: () => undefined });
  await models.refresh();
  const live = { ...intakeEval, root: liveRoot(MODULES, "intake"), bundleDir: tmp("eval-bundles-") };
  dirs.push(live.root);
  const world = await openReplay({ models, databases: evalDatabases(ADMIN), skills: new Map(), live, codex: manualCodex(), log: () => undefined }, [c]);
  try {
    const calls = world.core.agentCalls;
    if (!calls) throw new Error("the replay has no agent calls");
    const q: Q = async (sql, params = []) => (await world.core.store.pool.query(sql, params)).rows;
    const driving = driveBox({ q, store: world.core.store, ws: world.ws, engine: world.core.engine, calls }, decide(by));
    const [out] = await Promise.all([runWindow(world, [c]), driving]);
    return out;
  } finally {
    await world.close();
  }
}

test("a captured Intake run with known decisions and the owner's corrections scores each item and gates as before", async () => {
  // The install: Intake loaded for real beside its test stand-ins (a Slack source among them), its agent's boxes driven by hand.
  const vault = fileVault(tmp("eval-vault-"));
  await vault.put("agent_token_key", "k".repeat(48));
  await vault.put("send_auth_key", "send-auth-key-0123456789-0123456789");
  const root = moduleRoot({ module: "intake", stubs: STUBS });
  dirs.push(root);
  w = await loopWorld({ manualBoxes: true, modules: { dirs: { official: root }, runDir: tmp("eval-run-"), vault, livenessMs: 30_000, credentials: { headers: async () => undefined } } });
  const l = w;
  const ws = WorkspaceId.parse(l.ws);
  const sender = (author: string): Actor => ({ kind: "connector", connection: "slack", externalId: author, attestedOwner: false });
  for (const [i, x] of LINES.entries()) {
    await l.tx((t) => append(t.tx, t.ws, { source: "slack", sourceId: `slack:${x.resource}:${i}`, kind: "message", actor: sender(x.author), body: { connection: "slack", resource: x.resource, id: `${x.resource}:${i}.000`, author: x.author, text: x.text } }));
  }
  const ownerQ: Q = async (sql, params = []) => (await l.db.owner.pool.query(sql, params)).rows;
  await until("Intake asks its agent about the five lines", async () => {
    await l.core.pass();
    return Number((await ownerQ("select count(*)::int as n from mod_intake.items where claim is not null"))[0]?.n) === 5 || undefined;
  }, 30_000);

  // The recorded run: owner tasks for U1 and U2, nothing for U3 and U5, an alert for U4.
  const calls = l.core.agentCalls;
  if (!calls) throw new Error("no agent calls");
  const attempt = await driveBox({ q: l.q, store: l.core.store, ws, engine: l.core.engine, calls }, decide({ U1: owner("Review the board deck"), U2: owner("Approve the vendor invoice"), U3: NOTHING, U4: ALERT, U5: NOTHING }));
  const items = new Map((await ownerQ("select ev->>'author' as author, id from mod_intake.items")).map((r) => [String(r.author), String(r.id)]));
  const filed = async (author: string) =>
    until(`Intake files ${author}'s task`, async () => {
      await l.core.pass();
      const [t] = await l.q("select t.id from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = $1 and m.filer = 'intake'", [itemKey(items.get(author) ?? "")]);
      return t ? TaskId.parse(t.id) : undefined;
    }, 30_000);
  const deck = await filed("U1");
  await filed("U2");

  // The owner's corrections: U1's task cancelled within the hour, and U2's sender put on the ignore list.
  await l.tx((t) => close(t, deck, "cancelled", l.owner));
  const rule = await l.core.modules?.workers.invoke("intake", "tool:intake.intake_rule_add", { key: "slack|author|U2", action: "drop" }, 20_000, { bound: { connection: "intake", account: "default" } });
  expect(rule).toMatchObject({ ok: true });

  // Captured with Intake's rows and the corrections.
  const c = await captureAttempt(async (sql, params = []) => (await l.db.owner.pool.query(sql, params)).rows, ws, attempt);
  if (!c) throw new Error("not captured");
  expect(c.complete).toBe(true);
  const own = Own.parse(c.own);
  expect(Object.fromEntries(own.items.map((i) => [i.id, i.outcome]))).toEqual({ [items.get("U1") ?? ""]: "owner", [items.get("U2") ?? ""]: "owner", [items.get("U3") ?? ""]: "nothing", [items.get("U4") ?? ""]: "alert", [items.get("U5") ?? ""]: "nothing" });
  expect(own.rules).toEqual([expect.objectContaining({ key: "slack|author|U2", action: "drop" })]);
  expect(own.cancels).toEqual([expect.objectContaining({ by: "owner" })]);
  await w.close();
  w = undefined;

  // Replayed twice: the first agrees on U2, U3 and U4, keeps U1's owner task (the owner's cancel says no) and files one for U5;
  // the second differs on U3 only.
  const first = { U1: owner("Review the board deck"), U2: NOTHING, U3: NOTHING, U4: ALERT, U5: owner("Share thoughts on the hiring plan") };
  const [w1, w2] = await Promise.all([replay(c, first), replay(c, { ...first, U3: owner("Note the lunch move") })]);
  expect(w1.runs.map((r) => r.failed)).toEqual([undefined]);
  // Intake's dispatcher filed the replay's owner tasks, and its alert went out.
  expect(w1.end.filter((t) => t.run === c.id && t.assignee === "owner")).toHaveLength(2);
  expect(w1.alerts[c.id]).toBe(1);

  // The blind judge rules on the one uncorrected disagreement (U5): a tie counts as good as today's.
  const asked: string[] = [];
  const s = await intakeEval.score({ cases: [c], windows: [w1, w2], judge: async (j) => (asked.push(j.id), { winner: "tie" }), concurrency: 2, coverage: 1 });
  expect(asked).toEqual([items.get("U5") ?? ""]);
  const byItem = new Map(s.detail.items.map((i) => [i.item, i]));
  const row = (author: string) => byItem.get(items.get(author) ?? "");
  expect(row("U1")).toMatchObject({ today: "owner", reference: "nothing", corrected: true, new: "owner" });
  expect(row("U2")).toMatchObject({ today: "owner", reference: "nothing", corrected: true, new: "nothing" });
  expect(row("U3")).toMatchObject({ today: "nothing", reference: "nothing", corrected: false, new: "nothing", second: "owner" });
  expect(row("U4")).toMatchObject({ today: "alert", reference: "alert", new: "alert" });
  expect(row("U5")).toMatchObject({ today: "nothing", reference: "nothing", new: "owner", verdict: "tie" });
  expect(s.score).toMatchObject({
    items: 5,
    corrected: 2,
    today_accuracy: 0.6,
    agree: 3,
    judged_equal: 1,
    new_accuracy: 0.8,
    noise: 0.2,
    duplicates: 0,
    owner_misassigned: 0,
    urgent_recall: { today: 1, new: 1, n: 1 },
    verdict: "fail",
    failed: ["noise", "size"],
  });
}, 180_000);

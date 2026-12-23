import { afterEach, expect, test } from "bun:test";
import { OPENROUTER_PICKS, fnCall } from "../fake-openrouter.ts";
import { proofResults, providerConnected, proveRelease, startBoxProof } from "../../src/runtime/index.ts";
import { seedKernelModule } from "../../src/modhost/index.ts";
import { ModelError, type ProviderId } from "../../src/models/index.ts";
import { closeEnvelope } from "../../src/policy/index.ts";
import type { ReviewTarget } from "../../src/sandbox/index.ts";
import { createTask, openIncidents, proofCause, raiseIncident, resumeWait, CANARY, type ProofSpec } from "../../src/work/index.ts";
import { TaskId } from "../../src/kinds/index.ts";
import { answer, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// The release proof (runtime/box-proof.ts, loop/proof.ts): a real agent run per configured route, whose verdict is read from what
// the kernel recorded (the served catalog, the released self-read, the box's stop and its calls' typed outcomes), never the words.
// The proofs are filed as the kernel files them: `proveRelease` for a restart's reopen and an owner's ask, `startBoxProof` for the
// release's start and the hourly recheck.

let w: LoopWorld | undefined;
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await w?.close();
  w = undefined;
});

const RELEASE = "2026.12.10-test";
const PICK = { model: OPENROUTER_PICKS.default.model, effort: "high" };
type Route = ProofSpec["route"];
const route = (model = PICK.model, o: Partial<Route> = {}): Route => ({ harness: "codex", provider: "openrouter", model, effort: "high", ...o });
const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));

async function world(o: { manualBoxes?: true } = {}) {
  const l = (w = await loopWorld(o));
  await seedKernelModule(l.core.store, l.ws, "models", ["openrouter", "chatgpt", "claude"]);
  await l.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'openrouter'", [l.ws]);
  // The release proof's own agent, as the kernel makes it on the first proof (its key is the kernel's).
  const agent = await l.agent("core-box-proof");
  await l.q("update core.agents set internal = true where id = $1", [agent]);
  return { l, agent };
}
// What the kernel hands the proofs: the install's picks. Every role and agent takes the default pick (`advisor`: the advisor role its own); `gone` names ids no provider lists.
function deps(l: LoopWorld, o: { provider?: ProviderId; gone?: string[]; advisor?: boolean; review?: () => Promise<ReviewTarget[]> } = {}) {
  const provider = o.provider ?? "openrouter";
  const refuse = (id: string) => {
    if (o.gone?.includes(id)) throw new ModelError("request", `${id} is not listed`);
  };
  const models = {
    provider: () => provider,
    resolve: (id: string) => (refuse(id), o.advisor && id === "role:advisor" ? { model: OPENROUTER_PICKS.advisor.model, effort: "high" } : PICK),
    resolveAgent: (m: { openrouter?: { model: string } }) => (refuse(m.openrouter?.model ?? ""), { model: m.openrouter?.model ?? PICK.model, effort: "high" }),
  };
  return { store: l.core.store, ws: l.ws, models, release: RELEASE, configured: (p: ProviderId) => providerConnected(l.core.store, l.ws, p), run: l.core.incidents, log: () => undefined, ...(o.review ? { review: o.review } : {}) };
}
const proveOne = async (l: LoopWorld, occasion: Parameters<typeof proveRelease>[1] = { kind: "reopen" }, o: Parameters<typeof deps>[1] = {}) => {
  const { proofs } = await proveRelease(deps(l, o), occasion);
  const p = proofs[0];
  if (!p || proofs.length !== 1) throw new Error(`expected one proof, got ${proofs.length}`);
  return p;
};
const nextNumber = async (l: LoopWorld) => Number((await l.q("select coalesce(max(number), 0) + 1 as n from core.tasks where workspace_id = $1", [l.ws]))[0]?.n);
const status = async (l: LoopWorld, task: TaskId) => String((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status);
const verdictOf = async (l: LoopWorld, task: TaskId) => (await l.tx((t) => proofResults(t.tx, t.ws, RELEASE))).find((p) => p.task === task);
const incidents = (l: LoopWorld) => l.tx((t) => openIncidents(t, CANARY));
// What a failed proof must never make: a failure report, a settle task or an owner alert.
async function quiet(l: LoopWorld, task: TaskId) {
  expect(await l.q("select 1 from core.attempts where task_id = $1 and state = 'failed'", [task])).toEqual([]);
  expect(await l.q("select 1 from events.log where workspace_id = $1 and kind = 'notice.owner'", [l.ws])).toEqual([]);
}

test("a run that lists its tools, has its self-read released and finishes passes, and resolves the route's open incident", async () => {
  const { l, agent } = await world();
  const r = route();
  // An incident a failed proof of an earlier release left open.
  await l.tx((t) => raiseIncident(t, CANARY, { cause: proofCause(r), episode: "1", title: "t", body: "b", facts: { harness: "codex", provider: "openrouter", model: r.model, detail: "fault" } }));
  const n = await nextNumber(l);
  l.replyAs(agent, { events: answer("", { items: [call("c1", "core__task_get", { task: n })] }) }, { events: answer("ok") });
  const p = await proveOne(l);
  expect(p.number).toBe(n);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "pass", detail: "called" });
  expect(await status(l, p.task)).toBe("done");
  expect(await l.q("select executor->'proof'->>'recovery' as recovery from core.tasks where id = $1", [p.task])).toEqual([{ recovery: "same-thread" }]);
  expect((await incidents(l)).filter((i) => i.cause.startsWith("box:"))).toEqual([]);
  // Its one turn was offered exactly its scope: no outcome tool.
  const spec = (await l.specs(agent)).at(-1);
  expect(spec?.model).toBe(r.model);
  await quiet(l, p.task);
});

// A run that never makes the proof's call gets one same-thread correction after a skipped fresh turn, bounded in all, then
// fails as a skipped call when every turn skips.
const skipped: { title: string; turns: ReturnType<typeof answer>[]; calls: number[] }[] = [
  { title: "a run that answers without the call on every turn fails as a skipped call: bounded turns, no settle task, no owner alert", turns: [answer("ok"), answer("ok"), answer("ok"), answer("ok"), answer("ok")], calls: [0, 0, 0, 0, 0] },
  // `task_get` without its number reads this task, but the proof asks for the explicit argument, so the correction and fresh
  // retries still do not pass it.
  {
    title: "a self-read without the task number is not the proof's call",
    turns: [answer("", { items: [call("c1", "core__task_get", {})] }), answer("ok"), answer("ok"), answer("ok"), answer("ok"), answer("ok")],
    calls: [1, 0, 0, 0, 0],
  },
];
for (const row of skipped) {
  test(row.title, async () => {
    const { l, agent } = await world();
    l.replyAs(agent, ...row.turns.map((events) => ({ events })));
    const p = await proveOne(l);
    await l.settled(p.task);
    expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "failed", detail: "model_skipped_call", retried: true });
    expect(await status(l, p.task)).toBe("cancelled");
    expect(await l.q("select 1 from core.sandboxes where task_id = $1", [p.task])).toHaveLength(5);
    expect((await l.specs(agent)).map((s) => s.fresh)).toEqual([true, false, true, false, true]);
    const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as { turns?: number; skipped?: number; skips?: { calls: number }[] };
    expect(evidence).toMatchObject({ turns: 3, corrections: 2, totalTurns: 5, skipped: 5, skippedFresh: 3, continued: true });
    expect(evidence.skips?.map((s) => s.calls)).toEqual(row.calls);
    expect((await incidents(l)).map((i) => i.cause)).toEqual([proofCause(route())]);
    await quiet(l, p.task);
  });
}

// The same-thread corrective continuation: a fresh turn that skipped its call goes back on its own thread, never accepting the
// argument-less self-read as a pass.
test("a self-read without the task argument is corrected on the same thread and passes", async () => {
  const { l, agent } = await world();
  const n = await nextNumber(l);
  l.replyAs(
    agent,
    { events: answer("", { items: [call("c1", "core__task_get", {})] }) },
    { events: answer("ok") },
    { events: answer("", { items: [call("c2", "core__task_get", { task: n })] }) },
    { events: answer("ok") },
  );
  const p = await proveOne(l);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "pass", detail: "called", retried: false });
  expect(await status(l, p.task)).toBe("done");
  const specs = await l.specs(agent);
  expect(specs.map((s) => s.fresh)).toEqual([true, false]);
  expect(specs[1]?.prompt).toBe(`Your last turn did not make the required core__task_get call. Call core__task_get now with the exact JSON arguments {"task": ${n}}, then answer ok in one word.`);
  const [first, second] = await l.q("select id, volume from core.sandboxes where task_id = $1 order by created_at", [p.task]);
  expect(second?.volume).toBe(first?.volume);
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  expect(evidence).toMatchObject({ verdict: "pass", detail: "called", retried: false, continued: true, turns: 1, corrections: 1, totalTurns: 2, skipped: 1, skippedFresh: 1 });
  const skips = evidence.skips as { calls?: number; failing?: number; finalKind?: string; released?: { tool: string; args: string }[] }[];
  expect(skips).toHaveLength(1);
  expect(skips[0]).toMatchObject({ calls: 1, failing: 0, finalKind: "text", released: [{ tool: "core__task_get", args: "{}" }] });
  await quiet(l, p.task);
});

test("a final that leaks tool-call markup is re-prompted on the same thread and passes", async () => {
  const { l, agent } = await world();
  const n = await nextNumber(l);
  const leak = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="mcp__aidenhq__core__task_get">\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
  l.replyAs(
    agent,
    { events: answer(`Let me check.\n\n${leak}`) },
    { events: answer("", { items: [call("c1", "core__task_get", { task: n })] }) },
    { events: answer("ok") },
  );
  const p = await proveOne(l);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "pass", detail: "called", retried: false });
  const specs = await l.specs(agent);
  expect(specs.map((s) => s.fresh)).toEqual([true, false]);
  expect(specs[1]?.prompt).toStartWith("Your last answer held tool-call markup as text, so that call was not run.");
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  expect(evidence).toMatchObject({ verdict: "pass", continued: true, turns: 1, corrections: 1, skipped: 1 });
  const skips = evidence.skips as { calls?: number; failing?: number; finalKind?: string; released?: unknown[] }[];
  expect(skips[0]).toMatchObject({ calls: 0, failing: 0, finalKind: "markup", released: [] });
  await quiet(l, p.task);
});

// A proof filed before same-thread recovery carries no marker: its journaled fresh-thread retries keep the earlier order.
test("a proof filed before same-thread recovery keeps its fresh-thread retry sequence", async () => {
  const { l, agent } = await world();
  const r = route();
  const p = await l.tx(async (w) => {
    const task = await createTask(w, {
      title: `Release proof: ${r.model} on ${r.provider}`,
      body: "Release proof.",
      assignee: { agent },
      tools: ["core.task_get"],
      by: { kind: "system" },
      authority: "external",
      file: { key: `box-proof:${RELEASE}|${proofCause(r)}|reopen`, filer: CANARY, evidence: {} },
    });
    const n = Number((await w.tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [w.ws, task])).rows[0]?.number);
    const spec = { release: RELEASE, cause: proofCause(r), route: r, number: n };
    await w.tx.query("update core.tasks set body = $3, executor = $4 where workspace_id = $1 and id = $2", [
      w.ws,
      task,
      `Call core__task_get with task ${n}, then answer ok in one word.`,
      JSON.stringify({ provider: r.provider, model: r.model, effort: r.effort, proof: spec }),
    ]);
    return { task, n };
  });
  l.replyAs(agent, { events: answer("ok") }, { events: answer("", { items: [call("c1", "core__task_get", { task: p.n })] }) }, { events: answer("ok") });
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "pass", detail: "called", retried: true });
  const specs = await l.specs(agent);
  expect(specs.map((s) => s.fresh)).toEqual([true, true]);
  expect(specs[1]?.prompt).toBe(specs[0]?.prompt);
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  expect(evidence).toMatchObject({ verdict: "pass", detail: "called", retried: true, continued: false, turns: 2, totalTurns: 2, skipped: 1, skippedFresh: 1 });
  expect(evidence.corrections).toBeUndefined();
  await quiet(l, p.task);
});

// `{}` is never a pass: when the model never corrects, all bounded fresh turns and same-thread corrections fail as one skipped
// call with one incident.
test("a self-read without correction fails after the bounded fresh turns and corrections, raising one incident", async () => {
  const { l, agent } = await world();
  l.replyAs(
    agent,
    ...[...Array(5)].flatMap((_, i) => [
      { events: answer("", { items: [call(`none-${i}`, "core__task_get", {})] }) },
      { events: answer("ok") },
    ]),
  );
  const p = await proveOne(l);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "failed", detail: "model_skipped_call", retried: true });
  expect(await status(l, p.task)).toBe("cancelled");
  expect(await l.q("select 1 from core.sandboxes where task_id = $1", [p.task])).toHaveLength(5);
  expect((await l.specs(agent)).map((s) => s.fresh)).toEqual([true, false, true, false, true]);
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  expect(evidence).toMatchObject({ verdict: "failed", detail: "model_skipped_call", retried: true, continued: true, turns: 3, corrections: 2, totalTurns: 5, skipped: 5, skippedFresh: 3 });
  const skips = evidence.skips as { calls?: number; released?: { tool: string; args: string }[] }[];
  expect(skips.map((s) => s.calls)).toEqual([1, 1, 1, 1, 1]);
  expect(skips.every((s) => s.released?.length === 1 && s.released[0]?.tool === "core__task_get" && s.released[0]?.args === "{}")).toBe(true);
  // Exhaustion raises one incident task, never one per skipped attempt.
  expect((await incidents(l)).map((i) => i.cause)).toEqual([proofCause(route())]);
  expect(await l.q("select 1 from core.tasks where workspace_id = $1 and title like 'Agents on %'", [l.ws])).toHaveLength(1);
  await quiet(l, p.task);
});

test("a call on an explicit wrong task number is not a pass", async () => {
  const { l, agent } = await world();
  // Another task exists, so a call naming its number succeeds and is released; the proof still requires its own number.
  const other = await l.tx((w) => createTask(w, { title: "Other task", body: "Other.", assignee: { user: l.ownerId }, by: l.owner, authority: "owner" }));
  const otherNumber = Number((await l.q("select number from core.tasks where id = $1", [other]))[0]?.number);
  const n = await nextNumber(l);
  expect(otherNumber).not.toBe(n);
  l.replyAs(
    agent,
    ...[...Array(5)].flatMap((_, i) => [
      { events: answer("", { items: [call(`wrong-${i}`, "core__task_get", { task: otherNumber })] }) },
      { events: answer("ok") },
    ]),
  );
  const p = await proveOne(l);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "failed", detail: "model_skipped_call", retried: true });
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  const skips = evidence.skips as { calls?: number; failing?: number; released?: { tool: string; args: string }[] }[];
  expect(skips).toHaveLength(5);
  expect(skips.every((s) => s.calls === 1 && s.failing === 0 && s.released?.[0]?.args === `{"task":${otherNumber}}`)).toBe(true);
  expect((await incidents(l)).map((i) => i.cause)).toEqual([proofCause(route())]);
  await quiet(l, p.task);
});

test("skip diagnostics record rejected calls and classify the final words without storing them", async () => {
  const { l, agent } = await world();
  const n = await nextNumber(l);
  const secret = "sk-or-v1-abcdefghijklmnopqrstuvwxyz0123456789";
  const leak = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="mcp__aidenhq__core__task_get">\n</｜DSML｜ invoke>\n</｜DSML｜ calls>';
  l.replyAs(
    agent,
    { events: answer("", { items: [call("bad", "core__task_get", { task: "not-a-number" })] }) },
    { events: answer(`${secret}\n\n${"x".repeat(400)}\n\n${leak}`) },
    { events: answer("", { items: [call("good", "core__task_get", { task: n })] }) },
    { events: answer("ok") },
  );
  const p = await proveOne(l);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "pass", detail: "called" });
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  expect(evidence).toMatchObject({ verdict: "pass", continued: true, corrections: 1, skipped: 1 });
  const skips = evidence.skips as { calls?: number; failing?: number; finalKind?: string; released?: unknown[] }[];
  expect(skips[0]).toMatchObject({ calls: 1, failing: 1, finalKind: "markup", released: [] });
  // The model's final words are classified, never stored: no secret or prose reaches the filing.
  const stored = JSON.stringify(evidence);
  expect(stored).not.toContain(secret);
  expect(stored).not.toContain("DSML");
  expect(stored).not.toContain("x".repeat(50));
  await quiet(l, p.task);
});

test("a run that skipped its call passes on its retry, which starts a fresh thread, and the verdict records the retry", async () => {
  const { l, agent } = await world();
  const n = await nextNumber(l);
  // The fresh turn skips, its same-thread correction skips too, and the next fresh-thread turn passes.
  l.replyAs(agent, { events: answer("ok") }, { events: answer("ok") }, { events: answer("", { items: [call("c1", "core__task_get", { task: n })] }) }, { events: answer("ok") });
  const p = await proveOne(l);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "pass", detail: "called", retried: true });
  expect(await status(l, p.task)).toBe("done");
  expect((await l.q("select spec->>'fresh' as fresh from core.sandboxes where task_id = $1 order by created_at", [p.task])).map((r) => r.fresh)).toEqual(["true", "false", "true"]);
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  expect(evidence).toMatchObject({ verdict: "pass", detail: "called", retried: true, continued: true, turns: 2, corrections: 1, totalTurns: 3, skipped: 2, skippedFresh: 1 });
  expect((await incidents(l)).filter((i) => i.cause.startsWith("box:"))).toEqual([]);
  await quiet(l, p.task);
});

test("a run that skips both same-thread corrections calls on the third fresh-thread turn, passes and resolves the route's incident", async () => {
  const { l, agent } = await world();
  const r = route();
  await l.tx((t) => raiseIncident(t, CANARY, { cause: proofCause(r), episode: "1", title: "t", body: "b", facts: { harness: "codex", provider: "openrouter", model: r.model, detail: "model_skipped_call" } }));
  const n = await nextNumber(l);
  l.replyAs(agent, { events: answer("ok") }, { events: answer("ok") }, { events: answer("ok") }, { events: answer("ok") }, { events: answer("", { items: [call("c1", "core__task_get", { task: n })] }) }, { events: answer("ok") });
  const p = await proveOne(l);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "pass", detail: "called", retried: true });
  expect(await status(l, p.task)).toBe("done");
  expect((await l.q("select spec->>'fresh' as fresh from core.sandboxes where task_id = $1 order by created_at", [p.task])).map((row) => row.fresh)).toEqual(["true", "false", "true", "false", "true"]);
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  expect(evidence).toMatchObject({ verdict: "pass", detail: "called", retried: true, continued: true, turns: 3, corrections: 2, totalTurns: 5, skipped: 4, skippedFresh: 2 });
  expect(evidence.skips).toHaveLength(4);
  expect((await incidents(l)).filter((i) => i.cause.startsWith("box:"))).toEqual([]);
  await quiet(l, p.task);
});

test("when all three turns skip, the proof fails once as model_skipped_call with the skip diagnostics, and raises one incident with no owner alert", async () => {
  const { l, agent } = await world();
  l.replyAs(agent, { events: answer("ok") }, { events: answer("ok") }, { events: answer("ok") }, { events: answer("ok") }, { events: answer("ok") });
  const p = await proveOne(l);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "failed", detail: "model_skipped_call", retried: true });
  expect(await status(l, p.task)).toBe("cancelled");
  expect(await l.q("select 1 from core.sandboxes where task_id = $1", [p.task])).toHaveLength(5);
  const open = await incidents(l);
  expect(open.map((i) => i.cause)).toEqual([proofCause(route())]);
  const body = String((await l.q("select t.body from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id where m.workspace_id = $1 and m.marker = $2 order by t.created_at desc limit 1", [l.ws, `incident:${CANARY}|${proofCause(route())}`]))[0]?.body ?? "");
  expect(body).toContain("all 3 turns skipped its call");
  expect(body).toContain("exit done, stop none, catalog served, calls 0");
  expect(body).toContain("after 3 of 3 fresh-thread turns skipped its call");
  expect(body).toContain("2 same-thread corrective continuations");
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  expect(evidence).toMatchObject({ verdict: "failed", detail: "model_skipped_call", retried: true, continued: true, turns: 3, corrections: 2, totalTurns: 5, skipped: 5, skippedFresh: 3 });
  expect(evidence.skips).toHaveLength(5);
  await quiet(l, p.task);
});

test("a retry launch refused at the spend limit does not count as a turn run or a retry", async () => {
  const { l } = await world({ manualBoxes: true });
  await l.q("insert into core.spend (workspace_id, effect_key, step, status, cost_usd) values ($1, 'spent', 'spent', 'settled', 1)", [l.ws]);
  const p = await proveOne(l);
  const sbx = await until("the proof's box waits", async () => (await l.q("select s.id, s.wait from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.state <> 'exited'", [p.task]))[0]);
  // The install is at its spend limit before the skipped turn ends, so the retry's launch is refused.
  await l.q("insert into core.settings (workspace_id, key, value) values ($1, 'spend_day_usd', '0.5'::jsonb)", [l.ws]);
  await l.tx(async (t) => {
    const ended = await t.tx.query(
      "update core.sandboxes set state = 'exited', result = $2, run_state = $3, stop_reason = null, gen = 1, spec = spec || $4::jsonb, ended_at = now() where id = $1 returning envelope::text as envelope",
      [sbx.id, JSON.stringify({ exit: "done", final: "ok", harnessSession: "t" }), JSON.stringify({ released: [] }), JSON.stringify({ toolCatalogGen: 1 })],
    );
    await closeEnvelope(t.tx, { ws: t.ws, id: String(ended.rows[0]?.envelope) });
    await resumeWait(t, String(sbx.wait), { exited: true });
  });
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "inconclusive", detail: "spend_limit", retried: false });
  expect(await l.q("select 1 from core.sandboxes where task_id = $1", [p.task])).toHaveLength(1);
  const evidence = (await l.q("select evidence from core.task_markers where task_id = $1 and filer = $2", [p.task, CANARY]))[0]?.evidence as Record<string, unknown>;
  expect(evidence).toMatchObject({ verdict: "inconclusive", detail: "spend_limit", retried: false, turns: 1, skipped: 1 });
  expect(evidence.skips).toHaveLength(1);
  await quiet(l, p.task);
});

// The verdict is read from the box's record, never the model's words: each row is a proof whose box the test ends by hand.
type Ended = { exit?: string; why?: string | null; unreachable?: true; stop?: string; gen?: number; readGen?: number; catalog?: boolean; called?: boolean; open?: boolean; outcomes?: string[] };
const verdicts: { title: string; end: Ended; verdict: string; detail: string }[] = [
  { title: "a listener fault fails it whatever followed", end: { exit: "timeout", stop: "fault" }, verdict: "failed", detail: "fault" },
  { title: "a pass stands over a refusal the gateway corrected within the turn", end: { outcomes: ["request"] }, verdict: "pass", detail: "called" },
  { title: "the last typed outcome that is the provider's refusal fails it", end: { exit: "lost", called: false, outcomes: ["transient", "auth"] }, verdict: "failed", detail: "auth" },
  { title: "a request the provider refused fails it", end: { exit: "lost", called: false, outcomes: ["request"] }, verdict: "failed", detail: "request" },
  { title: "a quota outcome is inconclusive", end: { exit: "lost", called: false, outcomes: ["auth", "quota"] }, verdict: "inconclusive", detail: "quota" },
  { title: "an ambiguous outcome is inconclusive", end: { exit: "lost", called: false, outcomes: ["auth", "ambiguous"] }, verdict: "inconclusive", detail: "ambiguous" },
  { title: "a timed-out box is inconclusive: the deadline", end: { exit: "timeout", called: false }, verdict: "inconclusive", detail: "deadline" },
  { title: "a lost box is inconclusive", end: { exit: "lost", called: false }, verdict: "inconclusive", detail: "lost" },
  { title: "a harness failure fails it", end: { exit: "harness_failed", why: "boom", called: false }, verdict: "failed", detail: "harness_failed" },
  { title: "a box that never reached the listener fails as such, not as a stall", end: { exit: "harness_failed", why: "could not connect", unreachable: true, called: false, catalog: false }, verdict: "failed", detail: "listener_unreachable" },
  { title: "a run whose first turn never listed its tools fails as a missing catalog", end: { catalog: false }, verdict: "failed", detail: "catalog_missing" },
  { title: "an envelope still open is inconclusive", end: { open: true }, verdict: "inconclusive", detail: "envelope_open" },
  { title: "a read an earlier generation made does not prove the one that finished", end: { gen: 2, readGen: 1 }, verdict: "failed", detail: "model_skipped_call" },
];
for (const row of verdicts) {
  test(`the proof's verdict: ${row.title}`, async () => {
    const { l } = await world({ manualBoxes: true });
    const n = await nextNumber(l);
    const p = await proveOne(l);
    const e = row.end;
    const gen = e.gen ?? 1;
    const released = e.called === false ? [] : [{ tool: "core__task_get", args: { task: n }, gen: e.readGen ?? gen }];
    // A skipped call's fresh turns and same-thread corrections end as its first turn did; nothing else goes again.
    const boxes = row.detail === "model_skipped_call" ? 5 : 1;
    for (let box = 1; box <= boxes; box++) {
      const sbx = await until("the proof's box waits", async () => (await l.q("select s.id, s.wait from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.state <> 'exited'", [p.task]))[0]);
      await l.tx(async (t) => {
        const spec = e.catalog === false ? {} : { toolCatalogGen: gen };
        const ended = await t.tx.query(
          "update core.sandboxes set state = 'exited', result = $2, run_state = $3, stop_reason = $4, gen = $5, spec = spec || $6::jsonb, ended_at = now() where id = $1 returning envelope::text as envelope",
          [sbx.id, JSON.stringify({ exit: e.exit ?? "done", final: "ok", ...(e.why ? { why: e.why } : {}), ...(e.unreachable ? { unreachable: true } : {}), harnessSession: "t" }), JSON.stringify({ released }), e.stop ?? null, gen, JSON.stringify(spec)],
        );
        const envelope = String(ended.rows[0]?.envelope);
        for (const [i, outcome] of (e.outcomes ?? []).entries())
          await t.tx.query("insert into core.spend (workspace_id, effect_key, step, status, parent_id, outcome, at) values ($1, $2, 'call', 'settled', $3, $4, now() + $5 * interval '1 second')", [l.ws, `k${box}-${i}`, envelope, outcome, i]);
        if (!e.open) await closeEnvelope(t.tx, { ws: t.ws, id: envelope });
        await resumeWait(t, String(sbx.wait), { exited: true });
      });
    }
    await l.settled(p.task);
    expect(await verdictOf(l, p.task)).toMatchObject({ verdict: row.verdict, detail: row.detail, retried: boxes > 1 });
    expect(await l.q("select 1 from core.sandboxes where task_id = $1", [p.task])).toHaveLength(boxes);
  }, 30_000);
}

test("a route whose pick no longer resolves fails without a run", async () => {
  const { l } = await world({ manualBoxes: true });
  // An agent declares a model no provider lists: its route is marked unavailable, and its proof fails without a box.
  await l.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'vendor/gone')", [l.ws]);
  const { proofs } = await proveRelease(deps(l, { gone: ["vendor/gone"] }), { kind: "reopen" });
  const gone = proofs.find((p) => p.cause === "box:codex:openrouter:vendor/gone");
  if (!gone) throw new Error("no proof for the unlisted pick");
  await l.settled(gone.task);
  expect(await verdictOf(l, gone.task)).toMatchObject({ verdict: "failed", detail: "unavailable" });
  expect(await l.q("select 1 from core.sandboxes where task_id = $1", [gone.task])).toEqual([]);
  expect((await incidents(l)).map((i) => i.cause)).toContain("box:codex:openrouter:vendor/gone");
});

test("a provider switched since filing is inconclusive without a run, and raises nothing", async () => {
  const { l } = await world({ manualBoxes: true });
  await l.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'chatgpt'", [l.ws]);
  // Filed on the ChatGPT plan while the loop runs OpenRouter: the install moved on since.
  const moved = await proveOne(l, { kind: "reopen" }, { provider: "chatgpt" });
  await l.settled(moved.task);
  expect(await verdictOf(l, moved.task)).toMatchObject({ verdict: "inconclusive", detail: "provider_changed" });
  expect(await l.q("select 1 from core.sandboxes where task_id = $1", [moved.task])).toEqual([]);
  expect(await incidents(l)).toEqual([]);
});

test("a reopen joins its release's proof; an ask reuses a pass and files afresh after a failure", async () => {
  const { l, agent } = await world();
  const r = route();
  l.replyAs(agent, { events: answer("ok") });
  const first = await proveOne(l);
  await l.settled(first.task);
  // A restart's reopen buys nothing.
  expect((await proveOne(l)).task).toBe(first.task);
  // After a failure, an owner's ask is fresh evidence.
  const n = await nextNumber(l);
  l.replyAs(agent, { events: answer("", { items: [call("c1", "core__task_get", { task: n })] }) }, { events: answer("ok") });
  const ask = await proveOne(l, { kind: "ask" });
  expect(ask.task).not.toBe(first.task);
  await l.settled(ask.task);
  expect(await verdictOf(l, ask.task)).toMatchObject({ verdict: "pass" });
  // A second ask reuses the pass.
  expect((await proveOne(l, { kind: "ask" })).task).toBe(ask.task);
  // The pass resolved the incident the skipped call raised, as it was filed against it.
  expect((await incidents(l)).filter((i) => i.cause.startsWith("box:"))).toEqual([]);
  expect(await l.q("select marker from core.task_markers where filer = $1 order by marker", [CANARY])).toEqual([{ marker: `box-proof:${RELEASE}|${proofCause(r)}|ask:1` }, { marker: `box-proof:${RELEASE}|${proofCause(r)}|reopen` }]);
});

test("the inventory is every route agents take on the provider in use, each once; a provider never connected has none", async () => {
  const { l } = await world({ manualBoxes: true });
  const declared = OPENROUTER_PICKS.checker.model;
  await l.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', $2)", [l.ws, declared]);
  await l.q("insert into core.agents (workspace_id, key, name, model, enabled) values ($1, 'off', 'Off', 'vendor/disabled', false)", [l.ws]);
  const { inventory: inv, proofs } = await proveRelease(deps(l, { advisor: true }), { kind: "reopen" });
  expect(inv.notConfigured).toBe(false);
  expect(inv.routes.map((x) => x.model).sort()).toEqual([OPENROUTER_PICKS.advisor.model, declared, PICK.model].sort());
  expect(inv.routes.every((x) => x.harness === "codex" && x.provider === "openrouter")).toBe(true);
  expect(proofs.map((p) => p.cause).sort()).toEqual(inv.routes.map((x) => proofCause(x)).sort());
  // The Claude plan's agents run Claude Code; never connected, there is nothing to prove.
  const plan = await proveRelease(deps(l, { provider: "claude" }), { kind: "reopen" });
  expect(plan).toEqual({ inventory: { provider: "claude", notConfigured: true, routes: [] }, proofs: [] });
  await l.q("update core.connections set last_ok_at = now() where workspace_id = $1 and name = 'claude'", [l.ws]);
  const expired = await proveRelease(deps(l, { provider: "claude" }), { kind: "reopen" });
  expect(expired.inventory.notConfigured).toBe(false);
  expect(expired.inventory.routes.every((x) => x.harness === "claude")).toBe(true);
});

test("an open model incident of an agent route becomes its box incident whole; a shared one, or any while review can't be read, stays", async () => {
  const { l } = await world({ manualBoxes: true });
  const agentOnly = PICK.model;
  const shared = OPENROUTER_PICKS.checker.model;
  await l.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', $2)", [l.ws, shared]);
  for (const m of [agentOnly, shared]) await l.tx((t) => raiseIncident(t, CANARY, { cause: `model:openrouter:responses:${m}`, episode: "7", title: "t", body: "b", facts: { model: m, provider: "openrouter", route: "responses" } }));
  const before = await l.q("select task_id from core.task_markers where marker = $1", [`incident:${CANARY}|model:openrouter:responses:${agentOnly}`]);
  const start = async (review: () => Promise<ReviewTarget[]>) => {
    const p = startBoxProof(deps(l, { review }));
    stops.push(p.stop);
    await p.ready;
    p.stop();
  };
  await start(async () => {
    throw new Error("the review inventory can't be read");
  });
  expect((await incidents(l)).map((i) => i.cause).sort()).toEqual([`model:openrouter:responses:${agentOnly}`, `model:openrouter:responses:${shared}`].sort());
  await start(async () => [{ engine: "codex", model: shared, route: "responses" }]);
  const open = await incidents(l);
  expect(open.map((i) => i.cause).sort()).toEqual([proofCause(route(agentOnly)), `model:openrouter:responses:${shared}`].sort());
  expect(open.find((i) => i.cause.startsWith("box:"))?.episode).toBe("7");
  expect(await l.q("select task_id from core.task_markers where marker = $1", [`incident:${CANARY}|${proofCause(route(agentOnly))}`])).toEqual(before);
  // Raised again under its new cause and episode, it is a replay: nothing new is said.
  const said = await l.q("select count(*)::int as n from core.comments where task_id = $1", [before[0]?.task_id]);
  await l.tx((t) => raiseIncident(t, CANARY, { cause: proofCause(route(agentOnly)), episode: "7", title: "t", body: "b" }));
  expect(await l.q("select count(*)::int as n from core.comments where task_id = $1", [before[0]?.task_id])).toEqual(said);
});

// An open box incident of a route is rechecked every hour by a fresh proof of that route, once per hour and episode.
const hourly = async (l: LoopWorld, episode = "1", everyMs = 20) => {
  const r = route();
  await l.tx((t) => raiseIncident(t, CANARY, { cause: proofCause(r), episode, title: "t", body: "b", facts: { harness: "codex", provider: "openrouter", model: r.model } }));
  const p = startBoxProof({ ...deps(l), everyMs, now: () => new Date() });
  stops.push(p.stop);
  await p.ready;
  return p;
};
const markers = async (l: LoopWorld) => (await l.q("select marker from core.task_markers where filer = $1 order by marker", [CANARY])).map((m) => String(m.marker).replace(`box-proof:${RELEASE}|${proofCause(route())}|`, ""));

test("proofs of one route never overlap: a restart's reopen and an ask join the proof still running", async () => {
  const { l } = await world({ manualBoxes: true });
  // The release's start files its proof (no hourly recheck runs in this test).
  await hourly(l, "1", 3_600_000);
  const first = await until("the start's proof is filed", async () => (await l.tx((t) => proofResults(t.tx, t.ws, RELEASE)))[0]);
  await until("the proof's box waits", async () => (await l.q("select 1 from core.sandboxes where task_id = $1", [first.task])).length === 1);
  expect((await proveOne(l, { kind: "ask" })).task).toBe(first.task);
  expect((await proveOne(l)).task).toBe(first.task);
  expect(await markers(l)).toEqual(["reopen"]);
});

test("an ask never reuses a pass an hourly failure followed", async () => {
  const { l, agent } = await world();
  const n = await nextNumber(l);
  l.replyAs(agent, { events: answer("", { items: [call("c1", "core__task_get", { task: n })] }) }, { events: answer("ok") });
  const first = await proveOne(l);
  await l.settled(first.task);
  expect(await verdictOf(l, first.task)).toMatchObject({ verdict: "pass" });
  // The hour's recheck of an open incident fails.
  l.replyAs(agent, { events: answer("ok") });
  await hourly(l);
  const hour = await until("the hour's proof is filed", async () => (await l.tx((t) => proofResults(t.tx, t.ws, RELEASE))).find((p) => p.task !== first.task));
  await l.settled(hour.task);
  expect(await verdictOf(l, hour.task)).toMatchObject({ verdict: "failed" });
  l.replyAs(agent, { events: answer("ok") });
  const ask = await proveOne(l, { kind: "ask" });
  expect([first.task, hour.task]).not.toContain(ask.task);
  await l.settled(ask.task);
});

test("a routine naming a role no provider knows: its proof keeps its route and fails, never runs as other work", async () => {
  const { l } = await world({ manualBoxes: true });
  await l.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', 'role:missing')", [l.ws]);
  const { proofs } = await proveRelease(deps(l, { gone: ["role:missing"] }), { kind: "reopen" });
  const missing = proofs.find((p) => p.cause.endsWith("role:missing"));
  if (!missing) throw new Error("no proof for the unknown role");
  await l.settled(missing.task);
  expect(await verdictOf(l, missing.task)).toMatchObject({ verdict: "failed", detail: "unavailable" });
});

type Clock = { at: Date; now(): Date; advance(ms: number): void };
const clockAt = (iso: string): Clock => {
  const clock: Clock = { at: new Date(iso), now: () => new Date(clock.at), advance: (ms) => void (clock.at = new Date(clock.at.getTime() + ms)) };
  return clock;
};
const count = async (l: LoopWorld, sql: string, params: unknown[] = []) => Number((await l.q(sql, params))[0]?.n);
const setCreated = (l: LoopWorld, task: TaskId, at: Date) => l.q("update core.tasks set created_at = $2 where id = $1", [task, at.toISOString()]);
const raiseBoxIncident = async (l: LoopWorld, o: { at?: Date } = {}) => {
  const r = route();
  await l.tx((t) => raiseIncident(t, CANARY, { cause: proofCause(r), episode: "1", title: "t", body: "b", facts: { harness: "codex", provider: "openrouter", model: r.model } }));
  const task = TaskId.parse((await l.q("select task_id from core.task_markers where workspace_id = $1 and marker = $2", [l.ws, `incident:${CANARY}|${proofCause(r)}`]))[0]?.task_id);
  if (o.at) await setCreated(l, task, o.at);
  return task;
};
// A finished release proof: its task is cancelled and its immutable created_at anchors the hourly schedule.
const failedBaseline = async (l: LoopWorld, at: Date, status: "open" | "cancelled" = "cancelled") => {
  const p = await proveOne(l, { kind: "reopen" });
  await setCreated(l, p.task, at);
  if (status === "cancelled") await l.q("update core.tasks set status = 'cancelled' where id = $1", [p.task]);
  return p;
};
const blockProofAgent = (l: LoopWorld, blocked: boolean) =>
  l.q("update core.agents set module = $2 where workspace_id = $1 and key = 'core-box-proof'", [l.ws, blocked ? "blocked" : null]);
const launch = (l: LoopWorld, clock: Clock, logs: string[] = []) => {
  const p = startBoxProof({ ...deps(l), now: () => clock.now(), log: (m, f) => void logs.push(`${m} ${JSON.stringify(f ?? {})}`) });
  stops.push(p.stop);
  return p;
};
const failureLogs = (logs: string[]) => logs.filter((line) => line.includes("the hourly recheck failed"));
const commentsOn = (l: LoopWorld, task: TaskId) => l.q("select kind, author, body from core.comments where task_id = $1 order by at", [task]);
const proofsOf = (l: LoopWorld) => l.tx((t) => proofResults(t.tx, t.ws, RELEASE));

test("a restart before the due hour keeps the stored proof deadline", async () => {
  const { l } = await world({ manualBoxes: true });
  await raiseBoxIncident(l);
  const base = await failedBaseline(l, new Date("2026-12-14T10:00:00Z"));
  const clock = clockAt("2026-12-14T10:30:00Z");
  const first = launch(l, clock);
  await first.ready;
  expect((await proofsOf(l)).map((p) => p.task)).toEqual([base.task]);
  first.stop();
  // A restart halfway through the hour keeps the 11:00 deadline, not an hour from the new process.
  clock.at = new Date("2026-12-14T10:45:00Z");
  const second = launch(l, clock);
  await second.ready;
  expect(await second.pass()).toBe(15 * 60_000);
  clock.advance(14 * 60_000);
  expect(await second.pass()).toBe(60_000);
  expect(await proofsOf(l)).toHaveLength(1);
  clock.advance(60_000);
  await second.pass();
  expect(await proofsOf(l)).toHaveLength(2);
  expect(await markers(l)).toEqual(["hour:1:2026-12-14T11", "reopen"]);
});

test("an overdue open incident catches up once when the gate opens", async () => {
  const { l } = await world({ manualBoxes: true });
  await raiseBoxIncident(l);
  const base = await failedBaseline(l, new Date("2026-12-14T08:00:00Z"));
  const clock = clockAt("2026-12-14T10:00:00Z");
  const p = launch(l, clock);
  await p.ready;
  const proofs = await proofsOf(l);
  expect(proofs).toHaveLength(2);
  expect(proofs.map((x) => x.task)).toContain(base.task);
  expect(await markers(l)).toEqual(["hour:1:2026-12-14T10", "reopen"]);
  await p.pass();
  expect(await proofsOf(l)).toHaveLength(2);
});

test("repeated restarts shorter than the hour still file the hourly proof", async () => {
  const { l } = await world({ manualBoxes: true });
  await raiseBoxIncident(l);
  await failedBaseline(l, new Date("2026-12-14T10:00:00Z"));
  const clock = clockAt("2026-12-14T10:10:00Z");
  let last: ReturnType<typeof startBoxProof> | undefined;
  for (const minutes of [10, 20, 30, 40, 50]) {
    clock.at = new Date(Date.parse("2026-12-14T10:00:00Z") + minutes * 60_000);
    const p = launch(l, clock);
    await p.ready;
    expect(await proofsOf(l)).toHaveLength(1);
    expect(await p.pass()).toBe((60 - minutes) * 60_000);
    if (minutes < 50) p.stop();
    else last = p;
  }
  if (!last) throw new Error("no surviving proof loop");
  clock.advance(10 * 60_000);
  await last.pass();
  expect(await proofsOf(l)).toHaveLength(2);
  expect(await markers(l)).toEqual(["hour:1:2026-12-14T11", "reopen"]);
});

test("joining an open proof advances the baseline instead of hot-looping", async () => {
  const { l } = await world({ manualBoxes: true });
  await raiseBoxIncident(l);
  const open = await failedBaseline(l, new Date("2026-12-14T10:00:00Z"), "open");
  const clock = clockAt("2026-12-14T11:00:00Z");
  const p = launch(l, clock);
  await p.ready;
  expect(await proofsOf(l)).toHaveLength(1);
  expect(await markers(l)).toEqual(["reopen"]);
  expect(await p.pass()).toBe(60 * 60_000);
  // The joined proof ends; a minute later the route is still not due because the join reset its baseline.
  await l.q("update core.tasks set status = 'cancelled' where id = $1", [open.task]);
  clock.advance(60_000);
  expect(await p.pass()).toBe(59 * 60_000);
  expect(await proofsOf(l)).toHaveLength(1);
  clock.advance(59 * 60_000);
  await p.pass();
  expect(await proofsOf(l)).toHaveLength(2);
  expect(await markers(l)).toEqual(["hour:1:2026-12-14T12", "reopen"]);
});

test("a pre-task recheck failure is one deduped system notice on the incident and wakes nobody", async () => {
  const { l } = await world({ manualBoxes: true });
  const incident = await raiseBoxIncident(l, { at: new Date("2026-12-14T09:00:00Z") });
  const clock = clockAt("2026-12-14T10:00:00Z");
  const logs: string[] = [];
  await blockProofAgent(l, true);
  const incidentEvents = await count(l, "select count(*)::int as n from events.log where workspace_id = $1 and task_id = $2", [l.ws, incident]);
  const incidentPending = await count(l, "select count(*)::int as n from core.pending where workspace_id = $1 and task_id = $2", [l.ws, incident]);
  const p = launch(l, clock, logs);
  await p.ready;
  expect(failureLogs(logs)).toHaveLength(1);
  expect(await p.pass()).toBe(60_000);
  expect(await count(l, "select count(*)::int as n from core.tasks where workspace_id = $1", [l.ws])).toBe(1);
  const notices = await commentsOn(l, incident);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ kind: "notice", author: { kind: "system" } });
  expect(String(notices[0]?.body)).toContain("failed");
  expect(await count(l, "select count(*)::int as n from events.log where workspace_id = $1 and task_id = $2", [l.ws, incident])).toBe(incidentEvents);
  expect(await count(l, "select count(*)::int as n from core.pending where workspace_id = $1 and task_id = $2", [l.ws, incident])).toBe(incidentPending);
  clock.advance(60_000);
  expect(await p.pass()).toBe(5 * 60_000);
  expect(failureLogs(logs)).toHaveLength(2);
  expect(await commentsOn(l, incident)).toHaveLength(1);
  p.stop();
  clock.advance(60_000);
  const again = launch(l, clock, logs);
  await again.ready;
  expect(failureLogs(logs)).toHaveLength(3);
  expect(await again.pass()).toBe(60_000);
  expect(await commentsOn(l, incident)).toHaveLength(1);
  expect(await count(l, "select count(*)::int as n from core.tasks where workspace_id = $1", [l.ws])).toBe(1);
  expect(await count(l, "select count(*)::int as n from core.effects where workspace_id = $1 and effect_key = $2", [l.ws, `box-proof-recheck:${proofCause(route())}|1`])).toBe(1);
});

test("a pre-task failure retries after its backoff and a later success files the proof", async () => {
  const { l } = await world({ manualBoxes: true });
  const incident = await raiseBoxIncident(l, { at: new Date("2026-12-14T09:00:00Z") });
  const clock = clockAt("2026-12-14T10:00:00Z");
  const logs: string[] = [];
  await blockProofAgent(l, true);
  const p = launch(l, clock, logs);
  await p.ready;
  expect(failureLogs(logs)).toHaveLength(1);
  expect(await p.pass()).toBe(60_000);
  expect(await commentsOn(l, incident)).toHaveLength(1);
  // Before the one-minute backoff expires nothing is attempted.
  clock.advance(30_000);
  expect(await p.pass()).toBe(30_000);
  expect(failureLogs(logs)).toHaveLength(1);
  // One minute after the failure the route works again and the retry files its proof.
  clock.advance(30_000);
  await blockProofAgent(l, false);
  await p.pass();
  expect(failureLogs(logs)).toHaveLength(1);
  expect(await proofsOf(l)).toHaveLength(1);
  expect(await markers(l)).toEqual(["hour:1:2026-12-14T10"]);
  expect(await commentsOn(l, incident)).toHaveLength(1);
});

test("exhausted pre-task failures return to the hourly schedule", async () => {
  const { l } = await world({ manualBoxes: true });
  const incident = await raiseBoxIncident(l, { at: new Date("2026-12-14T09:00:00Z") });
  const clock = clockAt("2026-12-14T10:00:00Z");
  const logs: string[] = [];
  await blockProofAgent(l, true);
  const p = launch(l, clock, logs);
  await p.ready;
  expect(failureLogs(logs)).toHaveLength(1);
  expect(await p.pass()).toBe(60_000);
  clock.advance(60_000);
  expect(await p.pass()).toBe(5 * 60_000);
  expect(failureLogs(logs)).toHaveLength(2);
  clock.advance(5 * 60_000);
  expect(await p.pass()).toBe(15 * 60_000);
  expect(failureLogs(logs)).toHaveLength(3);
  clock.advance(15 * 60_000);
  expect(await p.pass()).toBe(60 * 60_000);
  expect(failureLogs(logs)).toHaveLength(4);
  // Retries are exhausted: the next attempt is an hour away, not immediate.
  clock.advance(30 * 60_000);
  expect(await p.pass()).toBe(30 * 60_000);
  expect(failureLogs(logs)).toHaveLength(4);
  clock.advance(30 * 60_000);
  expect(await p.pass()).toBe(60_000);
  expect(failureLogs(logs)).toHaveLength(5);
  expect(await commentsOn(l, incident)).toHaveLength(1);
  expect(await count(l, "select count(*)::int as n from core.tasks where workspace_id = $1", [l.ws])).toBe(1);
});

test("a recovered proof timestamp replaces the incident-time baseline", async () => {
  const { l } = await world({ manualBoxes: true });
  const incident = await raiseBoxIncident(l, { at: new Date("2026-12-14T10:00:00Z") });
  await failedBaseline(l, new Date("2026-12-14T09:00:00Z"));
  const clock = clockAt("2026-12-14T10:30:00Z");
  let readFails = true;
  const run: typeof l.core.incidents = async (ws, fn) => {
    const result = await l.core.incidents(ws, fn);
    if (readFails && result instanceof Map) throw new Error("the proof timestamps could not be read");
    return result;
  };
  const p = startBoxProof({ ...deps(l), run, now: () => clock.now() });
  stops.push(p.stop);
  await p.ready;
  expect(await proofsOf(l)).toHaveLength(1);
  expect(await markers(l)).toEqual(["reopen"]);
  expect(await commentsOn(l, incident)).toHaveLength(1);
  expect(await p.pass()).toBe(5 * 60_000);
  expect(await commentsOn(l, incident)).toHaveLength(1);
  // A minute later the timestamp read works: the proof's 10:00 deadline is overdue even though the incident began at 10:00.
  readFails = false;
  clock.advance(60_000);
  await p.pass();
  expect(await proofsOf(l)).toHaveLength(2);
  expect(await markers(l)).toEqual(["hour:1:2026-12-14T10", "reopen"]);
});

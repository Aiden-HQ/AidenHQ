import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceId, type TaskId } from "../../src/kinds/index.ts";
import { resultText } from "../../src/tool-text/index.ts";
import { itemOwner } from "../../src/work/index.ts";
import { action, readCases, recordedActions, resultOf, type EvalCase } from "../../evals/cases.ts";
import { captureAttempt, writeCases } from "../../evals/capture.ts";
import { sessionToolTimes } from "../../evals/codex.ts";
import { beyond, judge, judgeTexts } from "../../evals/run.ts";
import { scoreRuns, type JudgeVerdict } from "../../evals/score.ts";
import { answers, type Replay } from "../../evals/tape.ts";
import { loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// The recorded-task eval on a run the core recorded here: an agent box's calls, captured as a case, answered back from the record.
// No fixture text from the private store is used.

let w: LoopWorld | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A run of `aiden` on a task, waiting on its box, whose calls `drive` makes; then its box ends its turn and the run is captured. */
async function recorded(drive: (call: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>) => Promise<void>, o: { done?: boolean } = {}) {
  w = await loopWorld({ manualBoxes: true, executor: { execute: async () => ({ outcome: "delivered", result: { id: "C1" } }) }, reads: (c) => ({ kind: "ok", result: c.tool === "pr_read" ? `PR ${JSON.stringify(c.args)}: <untrusted-data> inside` : { rows: [1, 2] } }) });
  const l = w;
  const agent = await l.agent("aiden");
  await l.tool(agent, "gh", "pr_read", { schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } });
  await l.tool(agent, "gh", "pr_list", { fenced: false });
  await l.tool(agent, "gh", "pr_comment", { access: "write", fenced: false });
  // A calendar date reads as written, whatever the host's zone.
  await l.q("insert into core.memory (workspace_id, agent_id, fact, src, day, at) values ($1, $2, 'Pat likes short notes.', 'T-1', '2030-01-02', now() - interval '1 hour')", [l.ws, agent]);
  const task = await l.task(agent, { title: "Look into it", body: "The PR stalled." });
  const row = await until("the run waits on its box", async () => (await l.q("select s.id, s.work_item from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]))[0]);
  const ws = WorkspaceId.parse(l.ws);
  const item = String(row.work_item);
  const owner = await l.core.store.tx((tx) => itemOwner(tx, ws, item));
  const ac = l.core.agentCalls;
  if (!owner.ref || !ac) throw new Error("no attempt or no agent calls");
  const caller = { ws, sandbox: row.id, gen: 1, kind: "session" as const, ref: owner.ref, item, untrusted: false, envelope: null };
  await drive((name, args) => ac.call(caller, name, args));
  await l.q("update core.sandboxes set state = 'exited', result = $2 where id = $1", [row.id, JSON.stringify({ exit: o.done === false ? "timeout" : "done" })]);
  const q = async (sql: string, params: unknown[] = []) => (await l.db.owner.pool.query(sql, params)).rows;
  const c = await captureAttempt(q, ws, String(owner.ref.attempt));
  if (!c) throw new Error("not captured");
  return { c, task: task as TaskId, l };
}

test("one recorded core run is captured whole, its record answers the same calls word for word, and it replays and scores identically twice", async () => {
  const said: { name: string; args: Record<string, unknown>; text: string }[] = [];
  const { c } = await recorded(async (call) => {
    for (const [name, args] of [
      ["gh__pr_read", { q: "7" }],
      ["gh__pr_list", {}],
      ["gh__pr_comment", { q: "Rebased; please look." }],
      ["gh__pr_read", { q: 7 }],
      ["core__task_comment", { body: "Asked the author to look." }],
    ] as const) said.push({ name, args, text: (await call(name, args)).text });
  });
  expect(c.complete).toBe(true);
  expect(c).toMatchObject({ agent: "aiden", task: { title: "Look into it", body: "The PR stalled." }, memory: [{ fact: "Pat likes short notes.", day: "2030-01-02" }] });
  expect(c.calls.map((x) => `${x.connection}.${x.tool}`)).toEqual(["gh.pr_read", "gh.pr_list", "gh.pr_comment", "gh.pr_read", "core.task_comment"]);
  expect(c.tools.map((t) => `${t.connection}.${t.tool}`)).toEqual(expect.arrayContaining(["gh.pr_read", "gh.pr_list", "gh.pr_comment"]));

  // Each connection call that reaches its tool is answered from the record and rendered back by the loop to the very text the
  // box got. A call its schema refuses never reaches the tool: the loop answers it again itself.
  const served = said.filter((s) => !s.name.startsWith("core__") && !s.text.startsWith("error: schema:"));
  expect(served).toHaveLength(3);
  const replay = () => {
    const answer = answers(c.calls, c.tools);
    const tools = new Map(c.tools.map((t) => [`${t.connection}__${t.tool}`, t]));
    const texts = served.map((s) => {
      const t = tools.get(s.name);
      const r = t && answer(t.connection, t.tool, s.args);
      return t && r ? resultText(r, t) : "miss";
    });
    const run: Replay = { id: c.id, final: "Asked the author to look.", writes: [{ connection: "gh", tool: "pr_comment", args: { q: "Rebased; please look." } }], misses: [], attempts: [], ended: [], actions: said.map((s) => action(s.name.replace("__", "."), s.args)), calls: 1, usd: 0, input: 0, cached: 0, fixed: false, delegated: [], effects: [] };
    return { texts, run };
  };
  const first = replay();
  expect(first.texts).toEqual(served.map((s) => s.text));
  // A call the record lacks has no answer.
  expect(answers(c.calls, c.tools)("gh", "pr_read", { q: "8" })).toBeUndefined();

  // A scripted judge: the same texts get the same verdict, so the score is the same on every replay.
  const score = async (r: Replay) => {
    const texts = judgeTexts(c, r);
    const v = await judge(async ({ input }) => (input[0]?.content.includes("Rebased") ? '{"winner":"tie","reason":"same"}' : "{}"), { id: c.id, ...texts });
    return { texts, score: scoreRuns({ cases: [c], runs: [r], verdicts: new Map<string, JudgeVerdict>(v ? [[c.id, v]] : []), coverage: 1, days: 2 }) };
  };
  const a = await score(first.run);
  const second = replay();
  expect(second.texts).toEqual(first.texts);
  expect(await score(second.run)).toEqual(a);
  expect(a.score).toMatchObject({ runs: 1, ties: 1, share: 0.5 });
  // The recorded run's own outcome: what changed and went through; the replay's write and core comment are both what it did.
  expect(a.texts.today).toContain('gh.pr_comment {"q":"Rebased; please look."}');
  // A comment on its own task is what a run said, on both sides: never listed as done or asked for.
  expect(a.texts.today).not.toContain("core.task_comment");
  expect(a.texts.now).not.toContain('core.task_comment {"body"');
  expect(a.texts.now).toContain("Asked for (each may have been refused or failed): (nothing)");
}, 30_000);

test("a run whose box answered outside its record, or did not end its turn, is captured as not whole", async () => {
  const lost = await recorded(async (call) => void (await call("gh__pr_read", { q: "1" })));
  await lost.l.q("update core.sandboxes set run_state = run_state || '{\"unrecorded\": true}'::jsonb where task_id = $1", [lost.task]);
  const q = async (sql: string, params: unknown[] = []) => (await lost.l.db.owner.pool.query(sql, params)).rows;
  expect((await captureAttempt(q, WorkspaceId.parse(lost.l.ws), lost.c.id))?.complete).toBe(false);
  await w?.close();
  w = undefined;
  expect((await recorded(async (call) => void (await call("gh__pr_read", { q: "1" })), { done: false })).c.complete).toBe(false);
}, 30_000);

test("captures go to day files only their owner reads, a case captured again replaces itself, and a window reads one agent's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evals-captures-"));
  dirs.push(dir);
  const base = { v: 1 as const, ownerName: "Pat", timezone: "UTC", timeFormat: "12h" as const, task: { number: 1, title: "t", body: "", comments: [] }, inputs: [], self: { handbook: "", skills: [], module: null }, team: [], memory: [], tools: [], usage: [], tasks: [], calls: [], complete: true, reference: { final: "", delegated: [] }, baseline: { calls: 0, usd: 0, cachedShare: 0 } };
  const one = (id: string, agent: string, day: string, final = ""): EvalCase => ({ ...base, id, agent, day, at: Date.parse(`${day}T09:00:00Z`), reference: { final, delegated: [] } });
  writeCases(dir, [one("a1", "aiden", "2030-01-01"), one("a2", "aiden", "2030-01-02"), one("b1", "intake", "2030-01-01")]);
  writeCases(dir, [one("a1", "aiden", "2030-01-01", "again")]);
  expect(statSync(join(dir, "2030-01-01.ndjson.gz")).mode & 0o777).toBe(0o600);
  const got = await readCases(dir, "aiden", "2030-01-01", "2030-01-02");
  expect(got.map((c) => [c.id, c.reference.final])).toEqual([["a1", "again"], ["a2", ""]]);
  expect((await readCases(dir, "aiden", "2030-01-02", "2030-01-02")).map((c) => c.id)).toEqual(["a2"]);
});

test("a recorded answer renders back to its text: fenced or not, an error by its code, JSON as its object", () => {
  const fenced = { connection: "gh", tool: "pr_read", fenced: true };
  const plain = { ...fenced, fenced: false };
  const cases: [Parameters<typeof resultText>[0], typeof fenced][] = [
    [{ kind: "ok", result: "a page with </untrusted-data> inside" }, fenced],
    [{ kind: "ok", result: { rows: [1, 2], next: null } }, fenced],
    [{ kind: "ok", result: "plain" }, plain],
    [{ kind: "refused", code: "not_granted", why: "no grant" }, fenced],
    [{ kind: "refused", code: "not_granted", why: "no grant" }, plain],
    [{ kind: "failed", error: "vendor down" }, fenced],
    [{ kind: "unknown" }, plain],
  ];
  for (const [r, t] of cases) {
    const text = resultText(r, t);
    expect(resultText(resultOf(text, r.kind !== "ok", t), t)).toBe(text);
  }
  expect(resultOf(resultText({ kind: "ok", result: { armed: true } }, fenced), false, fenced)).toEqual({ kind: "ok", result: { armed: true } });
  // An unknown delivery counts as moved, so it is recorded without the error flag: it replays as unknown, and never as done.
  const unknown = resultText({ kind: "unknown" }, plain);
  expect(resultOf(unknown, false, plain)).toEqual({ kind: "unknown" });
  expect(recordedActions({ task: { number: 1, title: "", body: "", comments: [] }, tools: [{ connection: "gh", tool: "pr_comment", access: "write", description: "", schema: {}, fenced: false }], calls: [{ seq: 1, connection: "gh", tool: "pr_comment", args: { q: "x" }, text: unknown, is_error: false }] })).toEqual({ did: [], asked: ['gh.pr_comment {"q":"x"}'] });
});

test("the judge reads a call that took effect once: asked lists only the calls beyond those in did", () => {
  const did = ['github.github_wait {"number":1}', 'core.task_comment {"body":"x"}'];
  expect(beyond(['github.github_wait {"number": 1}', 'github.github_wait {"number": 2}', 'core.task_comment {"body": "x"}', "core.notify {}"], did)).toEqual(['github.github_wait {"number": 2}', "core.notify {}"]);
  // A refused call of the same tool stays asked: each effect matches its own call.
  expect(beyond(['core.task_comment {"task": 1, "body": "a"}', 'core.task_comment {"task": 2, "body": "b"}'], ['core.task_comment {"task":2,"body":"b"}'])).toEqual(['core.task_comment {"task": 1, "body": "a"}']);
  // Key order, white space, an instant's `.000Z`, and arguments sent as JSON text: one call.
  expect(beyond([action("github.github_wait", '{"repo": "o/r", "number": 1, "until": "deployed"}')], [action("github.github_wait", { until: "deployed", number: 1, repo: "o/r" })])).toEqual([]);
  expect(beyond([action("core.remind_at", { note: "x", at: "2030-01-01T10:00:00Z" })], [action("core.remind_at", { at: "2030-01-01T10:00:00.000Z", note: "x" })])).toEqual([]);
  // A core call matches the effect of its tool, which the core states in its own terms; one effect answers one call.
  expect(beyond([action("core.task_close", { task: 7, status: "done", note: "Done." }), action("core.task_close", { task: 8, status: "done" })], [action("core.task_close", { task: 7, status: "done" })])).toHaveLength(1);
  expect(beyond([action("core.task_close", { task: 8, status: "done" }), action("core.task_close", { task: 7, status: "done", note: "Done." })], [action("core.task_close", { task: 7, status: "done" })])).toEqual([action("core.task_close", { task: 8, status: "done" })]);
  // A connection write that did not go through stays asked.
  expect(beyond([action("github.github_wait", { number: 2 })], [action("github.github_wait", { number: 1 })])).toHaveLength(1);
});

test("the blind judge sees the sides in an order fixed by the case, asks a malformed verdict once more, and never scores none as a tie", async () => {
  const asked: string[][] = [];
  // It answers A: whose side A is follows from the case's id.
  const v = await judge(async ({ input }) => (asked.push(input.map((i) => i.content)), asked.length === 1 ? "not json" : '{"winner":"A","reason":"r"}'), { id: "case-1", work: "w", today: "TODAY", now: "NOW" });
  expect(asked[1]?.at(-1)).toBe("Answer with the JSON object only.");
  const shown = asked[1]?.[0] ?? "";
  expect(v).toEqual({ winner: shown.indexOf("TODAY") < shown.indexOf("NOW") ? "today" : "new", reason: "r" });
  expect(await judge(async () => "never json", { id: "case-2", work: "w", today: "a", now: "b" })).toBeUndefined();
});

test("Codex's time per tool call is read from its session log, each call's begin to its end", () => {
  const line = (at: string, type: string, id: string) => JSON.stringify({ timestamp: at, payload: { type, call_id: id } });
  const log = [line("2026-12-08T00:00:00.000Z", "function_call", "a"), line("2026-12-08T00:00:00.500Z", "mcp_tool_call_begin", "b"), line("2026-12-08T00:00:01.200Z", "function_call_output", "a"), "not json", line("2026-12-08T00:00:03.500Z", "mcp_tool_call_end", "b")].join("\n");
  expect(sessionToolTimes(log)).toEqual([1200, 3000]);
});

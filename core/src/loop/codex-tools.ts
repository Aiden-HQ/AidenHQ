import type { StreamBus } from "./stream.ts";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { lockNumbering, type Tx } from "../store/index.ts";
import { errText, inputValidator, modelToolName, type AttemptRef, log } from "../kinds/index.ts";
import { ModelErrorKind } from "../models/index.ts";
import type { ToolFailure } from "../kinds/index.ts";
import { catalogDigest, patchedSpec, grantOnly, type AgentCalls, type AgentTool } from "../sandbox/index.ts";
import { PolicyRefused } from "../policy/index.ts";
import { OwnerCall, questionRoute, subjectOf, type AttemptCtx } from "../work/index.ts";
import { readContext } from "./context.ts";
import { callKind, pageSpendLimitFor, runCall } from "./dispatch.ts";
import { runEnv, type EnvDeps } from "./env.ts";
import type { ToolView } from "./render.ts";
import { coreRequest, coreToolOf } from "./tools/index.ts";
import { formMarker, type ToolEnv } from "./core-kit.ts";
import { Questions } from "../tool-rows/index.ts";
import { askAndWait } from "./tools/task-ops.ts";
import { countUse, didYouMean, TAIL_TOOLS, tailCall, tailSignal } from "./tail.ts";

// A Codex run's tools (ADR 0024): what the loop would offer its work item, less what can't run inside one MCP call. Each
// call is validated against its tool's schema and run through the loop's own dispatch as the attempt that holds the box's
// work item now. What a call leaves for the attempt's finish (a close, a report, whether work went through) is written on
// the box's row in the call's own turn, so a kernel restart loses none of it.

// A Codex run's `ask` files the question and ends the turn, and the answer wakes the task, as `askAndWait` does.
const isAsk = (t: Pick<ToolView, "connection" | "tool">) => t.connection === "core" && coreToolOf(t.tool)?.asks === true;
const AskArgs = z.object({ question: z.string(), questions: Questions.optional(), owner: OwnerCall.optional() });
// What an untrusted run may still use (ADR 0022): the core's own tools, which reach no connection.
const UNTRUSTED_OK = (t: Pick<ToolView, "connection">) => t.connection === "core";

const RELEASED_MAX = 64;

/** What a run's calls left for its finish, kept on its box's row. */
export const RunState = z.object({
  close: z.enum(["done", "cancelled"]).optional(),
  closeNote: z.string().optional(),
  retryLater: z.string().optional(),
  reported: z.string().optional(),
  worked: z.boolean().default(false),
  // A call armed a wake of this task (dispatch's `armed`).
  armed: z.literal(true).optional(),
  created: z.number().int().default(0),
  // What the run read (labels for a scheduled run's close note), and whether a call changed anything but its own close.
  reads: z.array(z.string()).optional(),
  wrote: z.literal(true).optional(),
  // Advisor calls this run made: the cap holds across the run's calls, as the loop's per-run counter does.
  advice: z.number().int().default(0),
  // Why the box was stopped for making no progress (the reconciler's watchdog), the words its notice carries.
  stalled: z.string().optional(),
  // The provider refused a call for its limit or a lost sign-in (the box gateway): the run waits it out and goes on.
  paused: z.object({ kind: z.enum(["quota", "auth"]), resetAt: z.string().optional(), message: z.string() }).optional(),
  // How the provider answered a call that ended the run for good (the box gateway's typed outcome): its kind and words.
  provider: z.object({ kind: ModelErrorKind, message: z.string() }).optional(),
  // The install's own spend limit refused a harness call in this box (the box gateway): the run parks at spend_limit.
  // `id` identifies the refusal, so an older call cannot clear a newer one's marker.
  spendLimit: z.object({ message: z.string(), id: z.string().optional() }).optional(),
  // What a box that ran before the journal became rows (`core.sandbox_answers`) journaled here: read, never added to.
  applied: z.array(z.string()).optional(),
  answers: z.record(z.string(), z.object({ text: z.string(), isError: z.boolean() })).optional(),
  // The comments the box's turn has read (steered into it mid-run), by generation: the run's work item covers them once the box ends done.
  read: z.object({ gen: z.number().int(), ids: z.array(z.string()) }).optional(),
  // The generation in which the box replaced its resumed thread with a fresh one: earlier turns' reads are not held by it.
  rotated: z.number().int().optional(),
  // The run's tool calls, and how many of its latest in a row were answered with an error: a run that ends on a run of
  // failing calls did not get its work done.
  calls: z.number().int().default(0),
  failing: z.number().int().default(0),
  // The latest calls in a row that were the same call answered the same way, and why the run was told to stop repeating it.
  streak: z.object({ call: z.string(), answer: z.string(), n: z.number().int() }).optional(),
  looped: z.string().optional(),
  // The first distinct calls the box's MCP answered without error, with their arguments and generation, recorded just before its
  // last check that the run still holds its task (a run that fails that check has lost its task): what a run's calls reached.
  released: z.array(z.object({ tool: z.string(), args: z.unknown(), gen: z.number().int() })).optional(),
  // The box got an answer that is not in its recorded calls (`core.tool_calls`): its record of the run is not whole.
  unrecorded: z.literal(true).optional(),
});
export type RunState = z.infer<typeof RunState>;

/** Sets a run's terminal outcome, keeping retry-later and close mutually exclusive; a later outcome replaces an earlier one. */
export function setRunOutcome(s: RunState, o: Pick<RunState, "close" | "closeNote" | "retryLater">): RunState {
  delete s.close;
  delete s.closeNote;
  delete s.retryLater;
  if (o.retryLater !== undefined) s.retryLater = o.retryLater;
  else if (o.close !== undefined) {
    s.close = o.close;
    if (o.closeNote !== undefined) s.closeNote = o.closeNote;
  }
  return s;
}

// The journal of a box's calls, a row per step (`core.sandbox_answers`): a retried request is not applied twice and reads its first
// answer back rather than running its handler again against newer state (the advisor cap, a counter, a list that has since moved on).
// The newest REPLAY_ANSWERS answers are readable (a retry follows its lost response at once) and the last REPLAY_STEPS stay applied;
// older rows lose their text and go in blocks of REPLAY_BLOCK, so a call writes one row, not a delete too.
const REPLAY_STEPS = 200;
const REPLAY_ANSWERS = 16;
const REPLAY_BLOCK = 50;
type Journaled = { applied: boolean; kept?: { text: string; isError: boolean } };
type Box = { ws: string; sandbox: string; gen: number };
type Said = { text: string; isError: boolean; images?: string[] };
// What a call is recorded as (`core.tool_calls`): the tool it reached, by its connection when the run holds it. `step`: a call
// answered without dispatch (a tail tool's own answer), journaled with its count. `failure`: why an error answer failed, named
// where it was given (an error answer with none is the tool's own refusal); `ms`: how long a dispatched call took; `access`: the
// offered tool's (read, write or destructive) as it was when called.
type Rec = { connection?: string; tool: string; args: unknown; step?: string; failure?: ToolFailure; ms?: number; access?: string; account?: string };
/** A call's failure as recorded: a refused repeat (no answer), the class its answer named, or the tool's own refusal. */
const failureOf = (out: Said | undefined, rec: Rec): ToolFailure | null => (!out ? "repeated" : out.isError ? (rec.failure ?? "refused") : null);

async function lookup(q: Pick<Tx, "query">, c: Box, state: RunState, step: string): Promise<Journaled> {
  const { rows } = await q.query(
    `select text, is_error, step in (select step from core.sandbox_answers where workspace_id = $1 and sandbox = $2 and gen = $3 and text is not null order by seq desc limit $5) as recent
     from core.sandbox_answers where workspace_id = $1 and sandbox = $2 and gen = $3 and step = $4`,
    [c.ws, c.sandbox, c.gen, step, REPLAY_ANSWERS],
  );
  if (rows[0]) return { applied: true, ...(typeof rows[0].text === "string" && rows[0].recent === true ? { kept: { text: rows[0].text, isError: rows[0].is_error === true } } : {}) };
  const kept = state.answers?.[step];
  return { applied: state.applied?.includes(step) === true, ...(kept ? { kept } : {}) };
}

/** Journals a step in the transaction that holds the box's row (`for update`); false when it was already applied. No `answer`: nothing kept (images can be megabytes). */
async function journal(tx: Tx, c: Box, state: RunState, step: string, answer: { text: string; isError: boolean } | undefined): Promise<boolean> {
  if (state.applied?.includes(step)) return false;
  const { rows } = await tx.query(
    `insert into core.sandbox_answers (workspace_id, sandbox, gen, step, seq, text, is_error)
     select $1::uuid, $2::text, $3::int, $4::text, coalesce(max(seq), 0) + 1, $5::text, $6::boolean from core.sandbox_answers where workspace_id = $1 and sandbox = $2 and gen = $3
     on conflict do nothing returning seq`,
    [c.ws, c.sandbox, c.gen, step, answer?.text ?? null, answer?.isError ?? false],
  );
  if (!rows[0]) return false;
  const seq = z.coerce.number().parse(rows[0].seq);
  if (seq % REPLAY_BLOCK === 0) {
    await tx.query("delete from core.sandbox_answers where workspace_id = $1 and sandbox = $2 and gen = $3 and seq <= $4", [c.ws, c.sandbox, c.gen, seq - REPLAY_STEPS]);
    // The text outside the window can no longer be replayed; the step rows stay to keep a retry from applying twice.
    await tx.query(
      `update core.sandbox_answers set text = null where workspace_id = $1 and sandbox = $2 and gen = $3 and text is not null
         and step not in (select step from core.sandbox_answers where workspace_id = $1 and sandbox = $2 and gen = $3 and text is not null order by seq desc limit $4)`,
      [c.ws, c.sandbox, c.gen, REPLAY_ANSWERS],
    );
  }
  return true;
}

/** The tools a Codex run is offered, in the loop's order: every one is callable by name, the tail ones too. */
export const codexTools = (offered: readonly ToolView[], untrusted: boolean): ToolView[] => offered.filter((t) => !grantOnly(t) && (!untrusted || UNTRUSTED_OK(t)));
/** The set a run's thread resumes under: what it lists and what its tail holds (the tail names its instructions carry). */
export const threadTools = (tools: readonly ToolView[]): { name: string; core: boolean }[] => [
  ...listedTools(tools).map((t) => ({ name: t.name, core: t.connection === "core" })),
  ...tools.filter((t) => t.tail).map((t) => ({ name: `tail:${t.name}`, core: t.connection === "core" })),
];
/** What a Codex run lists: its direct tools, and the tail tools when it has a tail (tail.ts). */
const listedTools = (tools: readonly ToolView[]): ToolView[] => {
  const direct = tools.filter((t) => !t.tail);
  return direct.length < tools.length ? [...direct, ...TAIL_TOOLS] : direct;
};
/** The MCP tool names a run registers: what its harness lists under the trust it serves. */
export const catalogTools = (tools: readonly ToolView[], untrusted: boolean): string[] => listedTools(codexTools(tools, untrusted)).map((t) => t.name);
// The core tools that move a task to someone else.
const MOVES = new Set(["task_handoff", "task_assign"]);
const asMcp = (t: ToolView): AgentTool => ({ name: t.name, description: t.description, inputSchema: t.parameters, ack: t.connection === "core" && t.access !== "read" });

type CodexCallsDeps = EnvDeps & {
  // The attempt as a box's call acts for it (work's `boxAttempt`).
  attempt(ref: AttemptRef, item: string, sandbox: string): Promise<AttemptCtx | undefined>;
  /** Says which tool runs now to whoever watches the task; the returned function says it ended. */
  step?: StreamBus["step"];
};

/** The same call (tool and arguments) made this many times in a row, every earlier one answered the same way, is refused. */
export const REPEAT_MAX = 5;
const REPEATED = `error: repeated_call: this exact call (the same tool and arguments) already got the same answer ${REPEAT_MAX - 1} times in a row, and it will not change, so it was not run. Stop repeating it. If the arguments you meant are not reaching the tool, say so in your final message and end your turn.`;
const hashOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);

export function codexCalls(d: CodexCallsDeps): AgentCalls {
  const { store } = d;
  // The attempt the box's token resolves to, while it waits on this box; else the box acts for no one.
  const offered = async (caller: { ref: AttemptRef; item: string | null; sandbox: string; gen: number; untrusted: boolean }) => {
    // The box's generation rides on the attempt's ref, so every authority check down to a write's claim rechecks it.
    const a = caller.item ? await d.attempt({ ...caller.ref, box: { sandbox: caller.sandbox, gen: caller.gen } }, caller.item, caller.sandbox) : undefined;
    if (!a) return undefined;
    const ctx = await store.tx((tx) => readContext(tx, a));
    return { a, tools: codexTools(ctx.tools, caller.untrusted) };
  };
  const STALE: Said = { text: "error: stale_authority: this run no longer holds its task", isError: true };
  return {
    async tools(caller) {
      const got = await offered(caller);
      return got && listedTools(got.tools).map(asMcp);
    },
    async listed(caller, names) {
      // What Codex registers for the thread is the catalog its own tools/list served, recorded on the box that served it. A
      // box that starts a replacement thread (Codex could not find the session it resumed) lists again, and its own catalog
      // replaces the one the run meant to resume: the record follows the thread the harness actually started, not `fresh`.
      const catalog = catalogDigest(names);
      await store.tx(async (tx) => {
        // The box keeps the catalog of the thread it started: a later listing in the same generation (a connection disabled
        // for a moment) must not replace it, while a replacement box (a new generation) records the thread it started.
        const { rows } = await tx.query("select spec from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 for update", [caller.ws, caller.sandbox, caller.gen]);
        const spec = rows[0]?.spec;
        if (spec === undefined || z.object({ toolCatalogGen: z.number().optional() }).loose().parse(spec).toolCatalogGen === caller.gen) return;
        // Typed: a field the row's reader would refuse is never written, so the box keeps a record it can be served by.
        await tx.query("update core.sandboxes set spec = $4 where workspace_id = $1 and id = $2 and gen = $3", [caller.ws, caller.sandbox, caller.gen, JSON.stringify(patchedSpec(spec, { toolCatalog: catalog, toolCatalogGen: caller.gen }))]);
      });
    },
    async released(caller, name, args) {
      await store.tx(async (tx) => {
        const { rows } = await tx.query("select run_state from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 for update", [caller.ws, caller.sandbox, caller.gen]);
        if (!rows[0]) return;
        const s = RunState.parse(rows[0].run_state ?? {});
        // Per generation: a relaunched box's calls are its own evidence.
        const seen = (s.released ?? []).filter((c) => c.gen === caller.gen);
        if (seen.length >= RELEASED_MAX || seen.some((c) => c.tool === name && hashOf(c.args) === hashOf(args))) return;
        s.released = [...seen, { tool: name, args, gen: caller.gen }];
        await tx.query("update core.sandboxes set run_state = $3 where workspace_id = $1 and id = $2", [caller.ws, caller.sandbox, JSON.stringify(s)]);
      });
    },
    async offers(caller, name) {
      return (await offered(caller))?.tools.some((t) => t.name === name) === true;
    },
    unrecorded: (caller) => unrecorded(caller),
    async call(caller, asked, askedArgs, id) {
      const got = await offered(caller);
      if (!got) {
        await unrecorded(caller);
        return STALE;
      }
      // A tail tool: find and schema answer from the run's own tools; a tail call is the call of the tool it names, so every check
      // below (the step, replay, repeats, schema, dispatch, gates, counts) sees that tool.
      const tail = tailCall(got.tools, new Set(listedTools(got.tools).map((t) => t.name)), asked, askedArgs);
      const signalStep = `mcp:${caller.sandbox}:${caller.gen}:${id ?? randomUUID()}:${hashOf([asked, askedArgs])}`;
      // The box's run state, read once for the call: its replay journal, its streak and its counters.
      const before = await readState(caller.ws, caller.sandbox);
      // A retried request reads its first answer back, whatever resolves now: the named tool's (journaled under its own step), else
      // the tail tool's own (a miss).
      if (tail && id !== undefined) {
        // Only for a tool the run may still use (an untrusted run keeps the core's alone): its connection may just be down.
        const c = "call" in tail && (!caller.untrusted || UNTRUSTED_OK(tail.call)) ? tail.call : undefined;
        const named = c && (await lookup(store.pool, caller, before, `mcp:${caller.sandbox}:${caller.gen}:${id}:${hashOf([modelToolName(c.connection, c.tool), c.args])}`)).kept;
        if (c && named) return { text: named.text, isError: named.isError, as: modelToolName(c.connection, c.tool), ack: c.view ? asMcp(c.view).ack : false };
        const own = (await lookup(store.pool, caller, before, signalStep)).kept;
        if (own) return { text: own.text, isError: own.isError };
      }
      if (tail && ("answer" in tail || !tail.call.view)) {
        // Answered here (find, schema, a tail call naming no tool of the run's): journaled and counted as any call is, so a retried
        // request reads its first answer back and the same call repeated past the limit is refused.
        const out = "answer" in tail ? tail.answer : { text: `error: unknown_tool: you have no tool ${tail.call.tool.slice(0, 80)} on ${tail.call.connection.slice(0, 80)}; core__tool_find searches your tools.${await didYouMean(store.pool, caller.ws, got.a.agent, got.tools, tail.call.tool, caller.untrusted)}`, isError: true };
        const call = hashOf([asked, askedArgs]);
        const step = id === undefined ? undefined : signalStep;
        // Recorded as the core's tail tool it is (find, schema or call), whatever it named.
        const own = TAIL_TOOLS.find((t) => t.name === asked);
        const as = own ? { connection: own.connection, tool: own.tool, access: own.access } : { tool: asked };
        if (before.streak?.call === call && before.streak.n >= REPEAT_MAX - 1) {
          await tally(caller, call, undefined, { ...as, args: askedArgs });
          return { text: REPEATED, isError: true };
        }
        const signal = "answer" in tail ? (tail.miss === undefined ? undefined : { query: tail.miss }) : { connection: tail.call.connection, tool: tail.call.tool, found: false };
        if (signal) await store.tx((tx) => tailSignal(tx, caller.ws, got.a.agent, signalStep, signal));
        const failure = "answer" in tail ? tail.answer.failure : "unknown_tool";
        await tally(caller, call, out, { ...as, args: askedArgs, ...(step ? { step } : {}), ...(out.isError && failure ? { failure } : {}) });
        return { text: out.text, isError: out.isError };
      }
      if (tail) {
        const c = tail.call;
        await store.tx((tx) => tailSignal(tx, caller.ws, got.a.agent, signalStep, { connection: c.connection, tool: c.tool, found: true }));
      }
      const name = tail?.call.view?.name ?? asked;
      const args = tail?.call.args ?? askedArgs;
      // A retried request (the same id, tool and arguments, in this box generation) is the same step, so it never files a
      // second child or comment.
      const step = id === undefined ? `mcp:${randomUUID()}` : `mcp:${caller.sandbox}:${caller.gen}:${id}:${hashOf([name, args])}`;
      // Its first answer is replayed before the handler runs again: the handler reads newer state (the advisor's slot is
      // spent, a counter moved), and re-running it would answer with that state instead of what was already obtained.
      // Only while the tool is still offered: a run that lost it (marked untrusted) gets no answer it had before.
      const real = got.tools.find((t) => t.name === name);
      // The tool that answered, for the MCP's release checks (a tail call's is the tool it named, not core__tool_call).
      const as = real ? { as: name, ack: asMcp(real).ack } : {};
      const journaled = id === undefined ? undefined : await lookup(store.pool, caller, before, step);
      const kept = real ? journaled?.kept : undefined;
      if (kept) return { text: kept.text, isError: kept.isError, ...as };
      const call = hashOf([name, args]);
      // What the call is recorded as: the tool it reached (a tail call's named tool), by its connection when the run holds it.
      const rec = { ...(real ? { connection: real.connection, tool: real.tool, access: real.access } : { tool: name }), args };
      // The same call already answered the same way REPEAT_MAX - 1 times in a row is not run again: its answer will not change.
      if (before.streak?.call === call && before.streak.n >= REPEAT_MAX - 1) {
        await tally(caller, call, undefined, rec);
        return { text: REPEATED, isError: true, ...as };
      }
      const out = await answer(got, caller, before, { name, args, id, step, call, rec });
      // The run lost its task mid-call: the box's answer is the core's refusal, not a tool's, so its record is not whole.
      if (out === STALE) {
        await unrecorded(caller);
        return out;
      }
      // A retried request already applied (one whose answer was not kept, such as an image) is counted once, and its new answer
      // is not the one recorded.
      if (out.counted === "applied" || (!out.counted && journaled?.applied)) await unrecorded(caller);
      // An answer given before dispatch (an unknown tool, a schema error, a failure) is journaled too, so a retry is one call.
      else if (!out.counted) await tally(caller, call, out, { ...rec, ...(id !== undefined ? { step } : {}), ...(out.failure ? { failure: out.failure } : {}), ...(out.ms === undefined ? {} : { ms: out.ms }) });
      return { text: out.text, isError: out.isError, ...(out.images ? { images: out.images } : {}), ...as };
    },
  };

  // Counts the call on the run: how many it made, the failing ones in a row, and the same call answered the same way in a row.
  // `out` undefined: the call was refused as a repeat, and the run is marked looped (its finish fails it).
  // `rec`: what the call is recorded as (`core.tool_calls`), its row written in the same transaction and numbered by the count.
  // `rec.step`: a call answered without dispatch (a tail tool's own answer, an unknown tool, a schema error), journaled with its answer like a
  // dispatched one, so its retry is the same call.
  async function tally(caller: Box, call: string, out: Said | undefined, rec: Rec) {
    const { step } = rec;
    await store.tx(async (tx) => {
      const { rows } = await tx.query("select run_state from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 for update", [caller.ws, caller.sandbox, caller.gen]);
      if (!rows[0]) return;
      const s = RunState.parse(rows[0]?.run_state ?? {});
      // A step already journaled is a retried request answered anew: counted once, and its new answer is not the one recorded.
      if (step && out && !(await journal(tx, caller, s, step, out))) s.unrecorded = true;
      else await counts(tx, caller, s, { call, out, rec });
      await tx.query("update core.sandboxes set run_state = $3 where workspace_id = $1 and id = $2", [caller.ws, caller.sandbox, JSON.stringify(s)]);
    });
  }

  // The count on `s` and the call's row, in the transaction that holds the box's row. A row the database refuses (arguments
  // jsonb cannot hold) leaves the answer as it is and marks the record not whole.
  async function counts(tx: Tx, caller: Box, s: RunState, c: { call: string; out: Said | undefined; rec: Rec }) {
    const { call, out, rec } = c;
    s.calls += 1;
    const said = out ?? { text: REPEATED, isError: true };
    await tx.query("savepoint tool_call");
    try {
      await tx.query(
        `insert into core.tool_calls (workspace_id, sandbox, seq, gen, work_item, connection, tool, args, text, digest, is_error, images, failure, ms, access, account)
         select $1, $2, $3, $4, work_item, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15 from core.sandboxes where workspace_id = $1 and id = $2`,
        [caller.ws, caller.sandbox, s.calls, caller.gen, rec.connection ?? null, rec.tool, JSON.stringify(rec.args ?? {}), said.text, createHash("sha256").update(said.text).digest("hex"), said.isError, out?.images?.length ?? 0, failureOf(out, rec), rec.ms ?? null, rec.access ?? null, rec.account ?? null],
      );
      await tx.query("release savepoint tool_call");
    } catch (e) {
      await tx.query("rollback to savepoint tool_call");
      log("error", "box call", "its record was refused; the run's record is marked not whole", errText(e).slice(0, 200));
      s.unrecorded = true;
    }
    s.failing = !out || out.isError ? s.failing + 1 : 0;
    if (!out) s.looped ??= `the same tool call got the same answer ${REPEAT_MAX - 1} times in a row and was made again`;
    else {
      const answer = hashOf(out.text);
      s.streak = { call, answer, n: s.streak?.call === call && s.streak.answer === answer ? s.streak.n + 1 : 1 };
    }
  }

  // `counted`: the call was counted (and recorded) with its journal entry, or found already applied by an earlier request.
  async function answer(
    got: NonNullable<Awaited<ReturnType<typeof offered>>>,
    caller: Parameters<AgentCalls["call"]>[0],
    before: RunState,
    c: { name: string; args: Record<string, unknown>; id: Parameters<AgentCalls["call"]>[3]; step: string; call: string; rec: Rec },
  ): Promise<Said & { counted?: "counted" | "applied"; failure?: ToolFailure; ms?: number }> {
    const { name, args, id, step } = c;
    const { a, tools } = got;
    const tool = tools.find((t) => t.name === name);
    if (!tool) return { text: `error: unknown_tool: no tool named ${name.slice(0, 80)} is offered here.${await didYouMean(store.pool, caller.ws, a.agent, tools, name, caller.untrusted)}`, isError: true, failure: "unknown_tool" };
    const v = inputValidator(tool.parameters);
    if ("unreadable" in v) return { text: `error: schema: the input schema of ${tool.name} cannot be read`, isError: true, failure: "schema" };
    const parsed = v.safeParse(args);
    if (!parsed.success) return { text: `error: schema: ${z.prettifyError(parsed.error).slice(0, 600)}`, isError: true, failure: "schema" };
    const { env } = await runEnv(d, a);
    env.counters.created = before.created;
    env.counters.advice = before.advice;
    // The advisor's cap is the run's: the box of a continued turn (a pause, a markup retry) counts on from the most this attempt's earlier boxes used.
    if (tool.connection === "core" && tool.tool === "advisor_ask") {
      const { rows: turns } = await store.pool.query("select coalesce(max((run_state->>'advice')::int), 0) as n from core.sandboxes where workspace_id = $1 and launched_by = $2", [caller.ws, a.attempt]);
      env.counters.advice = Math.max(before.advice, z.number().parse(turns[0]?.n));
    }
    // A call that may move the run's own task off it (a hand-back, a reassignment) would leave the run's own-task words (`reported`)
    // unposted when it ends: they are posted first, while the run still holds the task.
    const flush = await movesOwnTask(tool, parsed.data, before, a);
    // Each call is its own step: a second call is a second action.
    let r: Awaited<ReturnType<typeof runCall>>;
    const started = performance.now();
    const ran = d.step?.(a, { connection: tool.connection, tool: tool.tool, access: tool.access });
    try {
      if (flush) await a.comment(`${step}:said`, flush);
      r = isAsk(tool) ? await askLater(env, a, step, AskArgs.parse(parsed.data)) : await runCall(env, { beating: (fn) => fn(), waiting: (fn) => fn() }, { name: step, tool, args: parsed.data, detach: true, epoch: `${caller.sandbox}:${caller.gen}` });
    } catch (e) {
      // The attempt lost the task (fenced, reassigned, closed) or a step failed: the call is answered, never left hanging.
      const why = errText(e);
      // A spend limit hit inside a tool call (a write's review, a billed call a tool makes) is answered here, so it never
      // ends the attempt: the owner is paged here instead.
      if (e instanceof PolicyRefused && e.code === "spend_limit") await pageSpendLimitFor(store, a);
      return e instanceof PolicyRefused && e.code === "stale_authority" ? STALE : { text: `error: failed: ${why.slice(0, 500)}`, isError: true, failure: "failed", ms: Math.round(performance.now() - started) };
    } finally {
      ran?.();
    }
    const ms = Math.round(performance.now() - started);
    const counted = await store.tx(async (tx) => {
      // Only for the generation that asked: a relaunched box's run state is its own.
      const { rows } = await tx.query("select run_state from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 for update", [caller.ws, caller.sandbox, caller.gen]);
      if (!rows[0]) return false;
      const s = RunState.parse(rows[0]?.run_state ?? {});
      // A call answered from its journal (a retried request) changes nothing a second time.
      // An answer carrying images is not kept: a retried one runs again, and its journaled step keeps its effect from landing twice.
      if (id !== undefined && !(await journal(tx, caller, s, step, r.images?.length ? undefined : { text: r.output, isError: !r.moved }))) return false;
      // Counted and recorded with its journal entry: a retry after a crash finds both or neither.
      await counts(tx, caller, s, { call: c.call, out: { text: r.output, isError: !r.moved, ...(r.images?.length ? { images: r.images } : {}) }, rec: { ...c.rec, ms, ...(r.failure ? { failure: r.failure } : {}), ...(r.account !== undefined ? { account: r.account } : {}) } });
      // The latest outcome stands whole: retry-later and close clear each other, and a close with no note drops its earlier note.
      if (r.close || r.retryLater !== undefined) setRunOutcome(s, { close: r.close, closeNote: r.closeNote, retryLater: r.retryLater });
      if (flush) delete s.reported;
      if (r.reply) s.reported = s.reported ? `${s.reported}\n\n${r.reply}` : r.reply;
      if (r.moved && !(tool.connection === "core" && coreToolOf(tool.tool)?.status)) s.worked = true;
      if (r.moved) {
        const did = callKind(tool, parsed.data, r.close !== undefined || r.retryLater !== undefined || r.reply !== undefined);
        if (did.read) s.reads = [...new Set([...(s.reads ?? []), did.read])].slice(-50);
        if (did.wrote) s.wrote = true;
      }
      // A Codex turn's question ends the turn and its answer wakes the task: it is armed.
      if (r.armed || (isAsk(tool) && r.moved)) s.armed = true;
      s.created = env.counters.created;
      s.advice = env.counters.advice;
      await tx.query("update core.sandboxes set run_state = $3 where workspace_id = $1 and id = $2", [caller.ws, caller.sandbox, JSON.stringify(s)]);
      return true;
    });
    // The ranking of the agent's direct tools counts every call it made, listed or through its tail (tail.ts): once per call, in a
    // transaction of its own so the box's row is never held while it waits.
    if (counted) await store.tx((tx) => countUse(tx, caller.ws, a.agent, tool, d.now()));
    // Images a tool returned reach Codex beside the text, which already says they are data.
    return { text: r.output, isError: !r.moved, ...(r.images?.length ? { images: r.images } : {}), counted: counted ? "counted" : "applied" };
  }

  async function movesOwnTask(tool: ToolView, args: unknown, before: RunState, a: AttemptCtx): Promise<string | undefined> {
    if (!(tool.connection === "core" && MOVES.has(tool.tool) && before.reported)) return undefined;
    const task = z.looseObject({ task: z.number().optional() }).safeParse(args).data?.task;
    if (task !== undefined && Number((await store.pool.query("select number from core.tasks where workspace_id = $1 and id = $2", [a.ws, a.task])).rows[0]?.number) !== task) return undefined;
    return before.reported;
  }

  // The question goes to whoever decides this task, with its one-tap choices; the task waits on the answer, which wakes it.
  async function askLater(env: ToolEnv, a: AttemptCtx, step: string, p: z.infer<typeof AskArgs>) {
    const request = await coreRequest(env, step, "ask", p);
    if (request.kind === "refused") return { output: `error: ${request.code}: ${request.why}`, moved: false };
    const refused = z.string().nullable().parse(
      await a.act(step, async (w, by) => {
        // The settler task a question files takes the task-number lock; take it before the owner-call check's sign-in lock,
        // the order a filing takes them.
        await lockNumbering(w.tx, w.ws);
        const route = await questionRoute(w, a.task, p.owner);
        if ("kind" in route) return `error: ${route.code}: ${route.why}`;
        const n = Number((await w.tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [a.ws, a.task])).rows[0]?.number);
        const subject = subjectOf(p.owner);
        const stop = await askAndWait(w, by, { id: a.task, number: n }, { question: `${p.question}${formMarker(p.questions)}`, route: { ownerCall: route.ownerCall, ...(route.ownerDecision ? { ownerDecision: true } : {}), ...(subject ? { subject } : {}) } });
        return stop ? `error: ${stop.code}: ${stop.why}` : null;
      }),
    );
    if (refused) return { output: refused, moved: false };
    return { output: "Asked. The answer comes back to this task and wakes you: end your turn now.", moved: true };
  }

  // The box got an answer its record does not hold: the record of its run is marked not whole.
  async function unrecorded(caller: { ws: string; sandbox: string; gen: number }) {
    await store.pool.query(`update core.sandboxes set run_state = coalesce(run_state, '{}'::jsonb) || '{"unrecorded": true}'::jsonb where workspace_id = $1 and id = $2 and gen = $3`, [caller.ws, caller.sandbox, caller.gen]);
  }

  async function readState(ws: string, sandbox: string): Promise<RunState> {
    const { rows } = await store.pool.query("select run_state from core.sandboxes where workspace_id = $1 and id = $2", [ws, sandbox]);
    return RunState.parse(rows[0]?.run_state ?? {});
  }
}

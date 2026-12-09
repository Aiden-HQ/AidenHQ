import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { errText, inputValidator, modelToolName, type AttemptRef } from "../kinds/index.ts";
import { catalogDigest, type AgentCalls, type AgentTool } from "../sandbox/index.ts";
import { holds, PolicyRefused } from "../policy/index.ts";
import { lockNumbering, OwnerCall, pageSpendLimit, questionRoute, subjectOf, type AttemptCtx } from "../work/index.ts";
import { readContext } from "./context.ts";
import { callKind, runCall } from "./dispatch.ts";
import { runEnv, type EnvDeps } from "./env.ts";
import { suspends, type ToolView } from "./render.ts";
import { coreToolOf } from "./tools.ts";
import { formMarker, Questions, refOf } from "./core-kit.ts";
import { askAndWait } from "./task-tools.ts";
import { countUse, legacyHint, TAIL_TOOLS, tailCall, tailSignal } from "./tail.ts";

// A Codex run's tools (ADR 0024): what the loop would offer its work item, less what can't run inside one MCP call. Each
// call is validated against its tool's schema and run through the loop's own dispatch as the attempt that holds the box's
// work item now. What a call leaves for the attempt's finish (a close, a report, whether work went through) is written on
// the box's row in the call's own turn, so a kernel restart loses none of it.

// The coding tool holds the attempt on a box of its own; a Codex run is already in its computer. Its `ask` files the question
// and ends the turn, and the answer wakes the task (legacy's `task_wait {for, question}`), as `askAndWait` does.
const HELD = (t: Pick<ToolView, "connection" | "tool">) => suspends(t);
const isAsk = (t: Pick<ToolView, "connection" | "tool">) => t.connection === "core" && t.tool === "ask";
const AskArgs = z.object({ question: z.string(), questions: Questions.optional(), owner: OwnerCall.optional() });
// What an untrusted run may still use (ADR 0022): the core's own tools, which reach no connection.
const UNTRUSTED_OK = (t: Pick<ToolView, "connection">) => t.connection === "core";

/** What a run's calls left for its finish, kept on its box's row. */
export const RunState = z.object({
  close: z.enum(["done", "cancelled"]).optional(),
  closeNote: z.string().optional(),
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
  // The calls whose effect on this state is applied (their step names): a retried request is not applied twice.
  applied: z.array(z.string()).optional(),
  // The completed answers of the calls `applied` names, by step: a retried request reads its first answer back rather
  // than running its handler again against newer state (the advisor cap, a counter, a list that has since moved on).
  answers: z.record(z.string(), z.object({ text: z.string(), isError: z.boolean() })).optional(),
  // The comments the box's turn has read (steered into it mid-run), by generation: the run's work item covers them once the box ends done.
  read: z.object({ gen: z.number().int(), ids: z.array(z.string()) }).optional(),
  // The run's tool calls, and how many of its latest in a row were answered with an error: a run that ends on a run of
  // failing calls did not get its work done.
  calls: z.number().int().default(0),
  failing: z.number().int().default(0),
  // The latest calls in a row that were the same call answered the same way, and why the run was told to stop repeating it.
  streak: z.object({ call: z.string(), answer: z.string(), n: z.number().int() }).optional(),
  looped: z.string().optional(),
});
export type RunState = z.infer<typeof RunState>;

/** The tools a Codex run is offered, in the loop's order: every one is callable by name, the tail ones too. */
export const codexTools = (offered: readonly ToolView[], untrusted: boolean): ToolView[] => offered.filter((t) => !HELD(t) && (!untrusted || UNTRUSTED_OK(t)));
/** The set a run's thread resumes under: what it lists and what its tail holds (the tail names its instructions carry). */
export const threadTools = (tools: readonly ToolView[]): { name: string; core: boolean }[] => [
  ...listedTools(tools).map((t) => ({ name: t.name, core: t.connection === "core" })),
  ...tools.filter((t) => t.tail).map((t) => ({ name: `tail:${t.name}`, core: t.connection === "core" })),
];
/** What a Codex run lists: its direct tools, and the tail tools when it has a tail (tail.ts). */
export const listedTools = (tools: readonly ToolView[]): ToolView[] => {
  const direct = tools.filter((t) => !t.tail);
  return direct.length < tools.length ? [...direct, ...TAIL_TOOLS] : direct;
};
/** The MCP tool names a run registers: what its harness lists under the trust it serves. */
export const catalogTools = (tools: readonly ToolView[], untrusted: boolean): string[] => listedTools(codexTools(tools, untrusted)).map((t) => t.name);
const asMcp = (t: ToolView): AgentTool => ({ name: t.name, description: t.description, inputSchema: t.parameters, ack: t.connection === "core" && t.access !== "read" });

export type CodexCallsDeps = EnvDeps & {
  // The attempt as a box's call acts for it (work's `boxAttempt`).
  attempt(ref: AttemptRef, item: string, sandbox: string): Promise<AttemptCtx | undefined>;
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
  const STALE = { text: "error: stale_authority: this run no longer holds its task", isError: true };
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
      await store.tx((tx) =>
        tx.query(
          // The box keeps the catalog of the thread it started: a later listing in the same generation (a connection disabled
          // for a moment) must not replace it, while a replacement box (a new generation) records the thread it started.
          `update core.sandboxes set spec = jsonb_set(jsonb_set(spec, '{toolCatalog}', $4::jsonb, true), '{toolCatalogGen}', to_jsonb($3::int), true)
           where workspace_id = $1 and id = $2 and gen = $3 and spec->>'toolCatalogGen' is distinct from $3::text`,
          [caller.ws, caller.sandbox, caller.gen, JSON.stringify(catalog)],
        ),
      );
    },
    async offers(caller, name) {
      return (await offered(caller))?.tools.some((t) => t.name === name) === true;
    },
    async call(caller, asked, askedArgs, id) {
      const got = await offered(caller);
      if (!got) return STALE;
      // A tail tool: find and schema answer from the run's own tools; a tail call is the call of the tool it names, so every check
      // below (the step, replay, repeats, schema, dispatch, gates, counts) sees that tool.
      const tail = tailCall(got.tools, new Set(listedTools(got.tools).map((t) => t.name)), asked, askedArgs);
      const signalStep = `mcp:${caller.sandbox}:${caller.gen}:${id ?? randomUUID()}:${hashOf([asked, askedArgs])}`;
      // A retried request reads its first answer back, whatever resolves now: the named tool's (journaled under its own step), else
      // the tail tool's own (a miss).
      if (tail && id !== undefined) {
        const answers = (await readState(caller.ws, caller.sandbox)).answers ?? {};
        // Only for a tool the run may still use (an untrusted run keeps the core's alone): its connection may just be down.
        const c = "call" in tail && (!caller.untrusted || UNTRUSTED_OK(tail.call)) ? tail.call : undefined;
        const named = c && answers[`mcp:${caller.sandbox}:${caller.gen}:${id}:${hashOf([modelToolName(c.connection, c.tool), c.args])}`];
        if (named) return { text: named.text, isError: named.isError, as: modelToolName(c.connection, c.tool), ack: c.view ? asMcp(c.view).ack : false };
        const own = answers[signalStep];
        if (own) return { text: own.text, isError: own.isError };
      }
      if (tail && ("answer" in tail || !tail.call.view)) {
        // Answered here (find, schema, a tail call naming no tool of the run's): journaled and counted as any call is, so a retried
        // request reads its first answer back and the same call repeated past the limit is refused.
        const out = "answer" in tail ? tail.answer : { text: `error: unknown_tool: you have no tool ${tail.call.tool.slice(0, 80)} on ${tail.call.connection.slice(0, 80)}; core__tool_find searches your tools.${legacyHint(tail.call.tool)}`, isError: true };
        const call = hashOf([asked, askedArgs]);
        const step = id === undefined ? undefined : signalStep;
        const before = await readState(caller.ws, caller.sandbox);
        if (before.streak?.call === call && before.streak.n >= REPEAT_MAX - 1) {
          await tally(caller, call, undefined);
          return { text: REPEATED, isError: true };
        }
        const signal = "answer" in tail ? (tail.miss === undefined ? undefined : { query: tail.miss }) : { connection: tail.call.connection, tool: tail.call.tool, found: false };
        if (signal) await store.tx((tx) => tailSignal(tx, caller.ws, got.a.agent, signalStep, signal));
        await tally(caller, call, out, step);
        return out;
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
      const before = await readState(caller.ws, caller.sandbox);
      // Only while the tool is still offered: a run that lost it (marked untrusted) gets no answer it had before.
      const real = got.tools.find((t) => t.name === name);
      // The tool that answered, for the MCP's release checks (a tail call's is the tool it named, not core__tool_call).
      const as = real ? { as: name, ack: asMcp(real).ack } : {};
      const kept = id === undefined || !real ? undefined : before.answers?.[step];
      if (kept) return { text: kept.text, isError: kept.isError, ...as };
      const call = hashOf([name, args]);
      // The same call already answered the same way REPEAT_MAX - 1 times in a row is not run again: its answer will not change.
      if (before.streak?.call === call && before.streak.n >= REPEAT_MAX - 1) {
        await tally(caller, call, undefined);
        return { text: REPEATED, isError: true, ...as };
      }
      const out = await answer(got, caller, name, args, id, step);
      // A retried request already applied (one whose answer was not kept, such as an image) is counted once.
      if (out !== STALE && !(id !== undefined && before.applied?.includes(step))) await tally(caller, call, out);
      return out === STALE ? out : { ...out, ...as };
    },
  };

  // Counts the call on the run: how many it made, the failing ones in a row, and the same call answered the same way in a row.
  // `out` undefined: the call was refused as a repeat, and the run is marked looped (its finish fails it).
  // `step`: a call answered without dispatch (a tail tool's own answer), kept with its answer like a dispatched one, so its retry reads it back.
  async function tally(caller: { ws: string; sandbox: string; gen: number }, call: string, out: { text: string; isError: boolean } | undefined, step?: string) {
    await store.tx(async (tx) => {
      const { rows } = await tx.query("select run_state from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 for update", [caller.ws, caller.sandbox, caller.gen]);
      if (!rows[0]) return;
      const s = RunState.parse(rows[0]?.run_state ?? {});
      if (step && out) {
        if (s.applied?.includes(step)) return;
        s.applied = [...(s.applied ?? []), step].slice(-200);
        s.answers = Object.fromEntries(Object.entries({ ...s.answers, [step]: { text: out.text, isError: out.isError } }).slice(-16));
      }
      s.calls += 1;
      s.failing = !out || out.isError ? s.failing + 1 : 0;
      if (!out) s.looped ??= `the same tool call got the same answer ${REPEAT_MAX - 1} times in a row and was made again`;
      else {
        const answer = hashOf(out.text);
        s.streak = { call, answer, n: s.streak?.call === call && s.streak.answer === answer ? s.streak.n + 1 : 1 };
      }
      await tx.query("update core.sandboxes set run_state = $3 where workspace_id = $1 and id = $2", [caller.ws, caller.sandbox, JSON.stringify(s)]);
    });
  }

  async function answer(got: NonNullable<Awaited<ReturnType<typeof offered>>>, caller: Parameters<AgentCalls["call"]>[0], name: string, args: Record<string, unknown>, id: Parameters<AgentCalls["call"]>[3], step: string) {
    const { a, tools } = got;
    const tool = tools.find((t) => t.name === name);
    if (!tool) return { text: `error: unknown_tool: no tool named ${name.slice(0, 80)} is offered here`, isError: true };
    const v = inputValidator(tool.parameters);
    if ("unreadable" in v) return { text: `error: schema: the input schema of ${tool.name} cannot be read`, isError: true };
    const parsed = v.safeParse(args);
    if (!parsed.success) return { text: `error: schema: ${z.prettifyError(parsed.error).slice(0, 600)}`, isError: true };
    const { env } = await runEnv(d, a);
    const before = await readState(caller.ws, caller.sandbox);
    env.counters.created = before.created;
    env.counters.advice = before.advice;
    // Each call is its own step: a second call is a second action, as a call to legacy's MCP was.
    let r: Awaited<ReturnType<typeof runCall>>;
    try {
      r = isAsk(tool) ? await askLater(a, step, AskArgs.parse(parsed.data)) : await runCall(env, { beating: (fn) => fn(), waiting: (fn) => fn() }, { name: step, tool, args: parsed.data, detach: true });
    } catch (e) {
      // The attempt lost the task (fenced, reassigned, closed) or a step failed: the call is answered, never left hanging.
      const why = errText(e);
      // A spend limit hit inside a tool call (a write's review, a billed call a tool makes) is answered here, so it never
      // ends the attempt: the owner is paged here instead.
      if (e instanceof PolicyRefused && e.code === "spend_limit") {
        try {
          await store.tx(async (tx) => {
            if (await holds(tx, refOf(a))) await pageSpendLimit(tx, a.ws, a);
          });
        } catch (pageError) {
          console.error("spend-limit page failed; the call is still answered", String(pageError).slice(0, 200));
        }
      }
      return /stale_authority|no longer holds/.test(why) ? STALE : { text: `error: failed: ${why.slice(0, 500)}`, isError: true };
    }
    const counted = await store.tx(async (tx) => {
      // Only for the generation that asked: a relaunched box's run state is its own.
      const { rows } = await tx.query("select run_state from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 for update", [caller.ws, caller.sandbox, caller.gen]);
      if (!rows[0]) return false;
      const s = RunState.parse(rows[0]?.run_state ?? {});
      // A call answered from its journal (a retried request) changes nothing a second time.
      if (id !== undefined) {
        if (s.applied?.includes(step)) return false;
        s.applied = [...(s.applied ?? []), step].slice(-200);
        // An answer carrying images is not kept (it can be megabytes); a retried one runs again, and `applied` keeps
        // its effect from landing twice.
        // The last few only: a retry follows its lost response at once, and an answer's text is not small.
        if (!r.images?.length) s.answers = Object.fromEntries([...Object.entries({ ...s.answers, [step]: { text: r.output, isError: !r.moved } })].slice(-16));
      }
      // The latest close stands whole: a later one with no note drops an earlier note.
      if (r.close) {
        s.close = r.close;
        if (r.closeNote === undefined) delete s.closeNote;
        else s.closeNote = r.closeNote;
      }
      if (r.reply) s.reported = s.reported ? `${s.reported}\n\n${r.reply}` : r.reply;
      if (r.moved && !(tool.connection === "core" && coreToolOf(tool.tool)?.status)) s.worked = true;
      if (r.moved) {
        const did = callKind(tool, parsed.data, r.close !== undefined || r.reply !== undefined);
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
    return { text: r.output, isError: !r.moved, ...(r.images?.length ? { images: r.images } : {}) };
  }

  // The question goes to whoever decides this task, with its one-tap choices; the task waits on the answer, which wakes it.
  async function askLater(a: AttemptCtx, step: string, p: z.infer<typeof AskArgs>) {
    const refused = z.string().nullable().parse(
      await a.act(step, async (w, by) => {
        // The settler task a question files takes the task-number lock; take it before the owner-call check's sign-in lock,
        // the order a filing takes them.
        await lockNumbering(w.tx, w.ws);
        const route = await questionRoute(w, a.task, p.owner);
        if ("kind" in route) return `error: ${route.code}: ${route.why}`;
        const n = Number((await w.tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [a.ws, a.task])).rows[0]?.number);
        const subject = subjectOf(p.owner);
        await askAndWait(w, by, { id: a.task, number: n }, { question: `${p.question}${formMarker(p.questions)}`, route: { ownerCall: route.ownerCall, ...(subject ? { subject } : {}) } });
        return null;
      }),
    );
    if (refused) return { output: refused, moved: false };
    return { output: "Asked. The answer comes back to this task and wakes you: end your turn now.", moved: true };
  }

  async function readState(ws: string, sandbox: string): Promise<RunState> {
    const { rows } = await store.pool.query("select run_state from core.sandboxes where workspace_id = $1 and id = $2", [ws, sandbox]);
    return RunState.parse(rows[0]?.run_state ?? {});
  }
}

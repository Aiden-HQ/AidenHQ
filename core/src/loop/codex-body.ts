import { z } from "zod";
import { isEngineControl } from "../engine/index.ts";
import { recordNotice } from "../events/index.ts";
import { isBound, refuse, SandboxId, WriteId, ownerSaid, CLOSED_TASK, runCause, TOOL_LIST_UNREAD } from "../kinds/index.ts";
import { AgentModels, PROVIDER_IDS, PROVIDER_LABEL, type ProviderId } from "../models/index.ts";
import { PolicyRefused, requiredToolGaps } from "../policy/index.ts";
import { fromComputer, sandboxIdOf, grantOnly, type AgentRunAsk, type AgentRuns } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptBody, AttemptCtx, Unfinished } from "../work/index.ts";
import { toPersonProblem } from "../text/index.ts";
import { ACK, CONTINUE, CONTINUE_TRIES, deferred, PROMISE, REPLY_TRIES, replyFixable, replyNotPosted, replyRefused } from "./chat.ts";
import type { codexInbox } from "./codex-input.ts";
import { codexPrompt } from "./codex-prompt.ts";
import { catalogTools, codexTools, RunState, threadTools } from "./codex-tools.ts";
import { attemptPolicy, contextStep, loadContext, readContext, type ContextDeps } from "./context.ts";
import { outsiderPrompt } from "./outsider-context.ts";
import { AGAIN, carryOf, codexOutcome, madeNoCall, mergeRunState, QUIET_STOPS, RESUMES, SILENT, stalledWhy, type Carried } from "./codex-outcome.ts";
import { scheduled } from "./scheduled.ts";
import { resultText } from "../tool-text/index.ts";
import { runEnv, type EnvDeps } from "./env.ts";
import { fence, head } from "./fence.ts";
import { EMPTY_CONTINUE, leaksMarkup, MARKUP_CONTINUE, NO_REPLY } from "./parse.ts";
import { runProof } from "./proof.ts";
import { searchesWeb } from "./web.ts";
import { sideCall } from "./tools/side.ts";
import type { StreamBus } from "./stream.ts";

// An input that is a message on the task (not an assignment, an unblock or a part's result).
const OwnerComment = z.object({ kind: z.literal("comment") });

// An agent's run (ADR 0024): one Codex turn in its computer, on the task's own thread.
// The attempt launches the box and waits on it durably; the box's tool calls act as this attempt
// (codex-tools.ts). What the run posts: the final words are the reply, exactly NO_REPLY posts
// nothing, and a run that did not finish says how it stopped.

const Exited = z.object({ exited: z.literal(true) });
const Launched = z.union([z.object({ id: SandboxId, deadline: z.string() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);
const Late = z.boolean();
const End = z.union([
  z.object({ exit: z.enum(["done", "timeout", "stopped", "harness_failed", "lost"]), final: z.string(), why: z.string().nullable(), stopReason: z.string().nullable(), runState: z.unknown(), steps: z.number().default(0), oom: z.literal(true).optional(), interrupted: z.literal(true).optional(), interim: z.literal(true).optional(), unreachable: z.literal(true).optional() }),
  z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() }),
]);
const Prompt = z.object({ prompt: z.string(), fullPrompt: z.string(), name: z.string(), readOnly: z.boolean().optional() });
const Named = z.object({ repos: z.array(z.string()), notes: z.array(z.string()) });
const InputKind = z.object({ kind: z.string() });
const SandboxRoute = z.object({ provider: z.string(), model: z.string(), effort: z.string() });
const READ_ONLY = "This task can only read: you have the tools listed and no shell, files or web, and nothing you do is sent or saved anywhere. Your last message is its answer.";
const NO_WORK_CONTINUE = "You wrote a message and stopped, but nothing is done: do the work now, or close, block or hand off the task, and then report what you did.";
// A final that wrote a tool call as text (DeepSeek's DSML markup) goes back up to twice on the same thread, as the loop's
// corrective turn does; its markup is never posted.
const MARKUP_RETRIES = 2;
// A turn the provider's pause cut off goes on once the pause is over, on the same thread.
const PAUSE_MAX_MS = 24 * 3_600_000;
const PAUSED_CONTINUE = "The model provider paused your last turn (its usage limit or sign-in); it is back now. Continue where you left off.";
const AUTH_STOPPED = `I couldn't think just now: the model provider didn't accept its key or sign-in. Reconnect it in Settings > Model and provider. ${RESUMES}`;
const AUTH_ALERT = "Model calls are stopped: the model provider didn't accept its key or sign-in. Reconnect it in Settings > Model and provider.";
// A paid account out of credit (or a key at its limit) stays paused until the owner acts; a plan limit, or a key limit with a reset, lifts by itself.
function quotaAlert(pause: { message: string; resetAt?: string | undefined }, provider: ProviderId): string {
  const paused = `Model calls are paused (${pause.message.slice(0, 300)}).`;
  const spent = !pause.resetAt && runCause(null, "failed", { outcome: "quota", status: null, provider }) === "model_credit";
  return spent ? `${paused} Your ${PROVIDER_LABEL[provider]} account is out of credit, or its key reached its spending limit: add credit or raise the key's limit there.` : `${paused} Runs pick up again by themselves.`;
}
const MARKUP_STOPPED = "**Stopped:** the agent wrote a tool call as text instead of making it, so it did not run.";
const DecisionMade = z.object({ kind: z.literal("decision.made"), write: WriteId, decision: z.literal("approve") });
// Well inside the engine's lease (runtime LEASE_SECONDS, 120 s).
const BEAT_MS = 20_000;

// A call the run waits on in its own step can outlast the lease (a first output may take 300 s): it heartbeats meanwhile, so
// no other worker reclaims the run and buys the call again. A heartbeat the engine refuses (the run was cancelled or
// fenced) stops the call; a lost worker stops beating, so its run is still reclaimed.
async function keepingLease<T>(a: Pick<AttemptCtx, "heartbeat">, everyMs: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const beat = setInterval(() => void a.heartbeat().catch((err: unknown) => stop.abort(err)), everyMs);
  try {
    return await fn(stop.signal);
  } finally {
    clearInterval(beat);
  }
}

/**
 * The providers an agent's run goes to, each on its harness: a Codex turn on OpenRouter and on the ChatGPT plan
 * through the Codex backend, Claude Code on the owner's Claude plan (models-claude's engine
 * `claude`), which calls Anthropic itself on the login its box mounts.
 */
export const AGENT_PROVIDERS: ReadonlySet<ProviderId> = new Set(PROVIDER_IDS);
const agentProvider = (p: ProviderId): p is AgentRunAsk["provider"] => AGENT_PROVIDERS.has(p);

type CodexBodyDeps = ContextDeps &
  EnvDeps & {
    runs: AgentRuns;
    ackAfterMs: number;
    // The comments the box's turn read mid-run become part of the run's work item when it ends done (codex-input.ts).
    inbox: Pick<ReturnType<typeof codexInbox>, "settle">;
    // The live text of the run's turn (its box's agent messages as they stream), cleared when the run finishes.
    stream: StreamBus;
    // The first wait of a launch that open reservations crowd out (a test shortens it); it doubles to HELD.max.
    pauseMs?: number;
    // How often a model call the run itself waits on renews its lease (a test with a short lease shortens it).
    beatMs?: number;
  };

/** How long a run waits out a provider pause that names no reset time. */
const PAUSE_MS = 5 * 60_000;
const NO_CALL_RETRIES = 1;
const NO_CALL_STOPPED = "**Stopped before finishing:** the run stopped after only writing a message, without using a tool.";
// A turn that goes back on the same thread with `text` (a pause, markup or empty-end re-prompt, refused reply or proof correction).
const continuedPrompt = (base: { prompt: string; fullPrompt: string }, text: string) => ({ prompt: text, fullPrompt: `${base.fullPrompt}\n\n${text}` });

/**
 * An attempt the owned loop left suspended on its own question resumes through that ask's own continuation: the stored reply,
 * or its expiry, settles under the task lock and fence, and lowers the attempt's authority to the reply's, before a box (whose
 * calls act with the attempt row's authority) reads the reply on the thread.
 */
export async function settleAsked(a: AttemptCtx, store: Pick<Store, "pool">): Promise<void> {
  const asked = z.string().nullable().parse(
    await a.step("asked:wait", async () =>
      (await store.pool.query("select waiting->>'name' as name from core.attempts where workspace_id = $1 and id = $2 and waiting->>'kind' = 'reply'", [a.ws, a.attempt])).rows[0]?.name ?? null,
    ),
  );
  const prefix = `${a.origKey}:reply:`;
  if (asked?.startsWith(prefix)) await a.ask(asked.slice(prefix.length), "");
}

export function createCodexBody(d: CodexBodyDeps): AttemptBody {
  const { store, models } = d;
  return async (a) => {
    // A turn's name, and so its box, envelope and answer: a resumed item's execution (generation > 0) runs on fresh ones.
    const T = (turn: number) => (a.gen ? `codex@${a.gen}:${turn}` : `codex:${turn}`);
    const { row, chat, taskSince, env } = await runEnv(d, a);
    // A stalled-work check whose task has closed has nothing to say: it ends without a run.
    const settled = await store.tx((tx) =>
      tx.query(
        `select 1 from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id::text = substr(m.marker, 7)
         where m.workspace_id = $1 and m.task_id = $2 and m.marker like 'check:%' and ${CLOSED_TASK("t")}`,
        [a.ws, a.task],
      ),
    );
    if (settled.rowCount) return { close: "done" };
    // An attempt the owned loop left suspended on its own question settles it first (its reply lowers the attempt's authority).
    await settleAsked(a, store);

    // A self-task holding a write the owner approved sends that same write first; its result goes into the turn. A send whose
    // delivery is unknown stays held: the turn ends, and the owner's word on it is the next input.
    // So is one this attempt itself holds and the owner has approved (an attempt the owned loop left suspended on its decision).
    const approved = z.array(WriteId).parse(
      await a.step("codex:approved", async () =>
        (await store.pool.query(
          `select w.id from core.writes w join core.decisions d on d.workspace_id = w.workspace_id and d.write_id = w.id
           where w.workspace_id = $1 and w.attempt_id = $2 and w.wait_task is null and w.state = 'intent' and d.state = 'approved' order by w.created_at`,
          [a.ws, a.attempt],
        )).rows.map((r) => String(r.id)),
      ),
    );
    const writes = [...new Set([...a.inputs.flatMap((n) => { const made = DecisionMade.safeParse(n.body); return made.success ? [made.data.write] : []; }), ...approved])];
    const held: string[] = [];
    for (const write of writes) {
      const r = await a.tool(`resume:${write}`, { resume: write });
      if (r.kind === "refused" && r.code === "delivery_unknown") return {};
      held.push(`The owner approved the held write ${write}. Its result:\n${fence(resultText(r, { connection: "write", tool: "result", fenced: false }), "write result")}`);
    }

    // A run answering someone other than the owner (a bound policy) starts from its outsider context alone: no skills, repos,
    // bundle or token, and a thread of its own policy only.
    const asked = await store.tx((tx) => attemptPolicy(tx, a));
    const bound = isBound(asked.policy) ? asked.policy : null;
    const required = await store.tx((tx) => requiredToolGaps(tx, a.ws, a.agent, a.item, bound, d.now()));
    if (required.missing.length) {
      const missing = required.missing.map((m) => `${m.name} (${m.why})`).join("; ");
      // A list nobody could read may be back in a minute; a tool its vendor dropped is not.
      const gone = required.missing.some((m) => !m.why.endsWith(TOOL_LIST_UNREAD));
      return { unfinished: { why: `required scoped tools are unavailable: ${missing}`, code: "tools_failing", cause: "failed" as const, ...(gone ? { disposition: "park" as const } : {}) } };
    }
    const { refreshed } = await contextStep(a, store, d);
    const ctx = await store.tx((tx) => readContext(tx, a));
    // The provider is read with the pick it resolves on: a launch never sends one provider's model to another.
    const provider = models.provider();
    // A model or effort the owner set on this task wins over its agent's pick, on the provider it was picked for: only the
    // model that runs is checked against the provider's list. A release proof's route is its own (below), never checked here.
    const ex = row.executor && !row.executor.proof && (!row.executor.provider || row.executor.provider === provider) ? row.executor : undefined;
    const pick = models.resolveAgent(AgentModels.parse(row.models ?? {}), chat ? "chat" : "default", ex);
    const p = Prompt.parse(
      await a.step("codex:prompt", () =>
        store.tx(async (tx) => {
          // Its conversation is in the item's persisted context; the prompt names only the ask it answers.
          if (bound) return { ...(await outsiderPrompt(tx, a.ws, asked.ask).then((t) => ({ prompt: t, fullPrompt: t }))), name: z.string().parse((await tx.query("select name from core.agents where workspace_id = $1 and id = $2", [a.ws, a.agent])).rows[0]?.name) };
          const { context, readOnly } = await loadContext(tx, a, d, ctx.at);
          const notes = [...held, ...(readOnly ? [READ_ONLY] : [])];
          const meta = await tx.query("select g.name, t.number from core.agents g, core.tasks t where g.workspace_id = $1 and g.id = $2 and t.workspace_id = $1 and t.id = $3", [a.ws, a.agent, a.task]);
          const name = String(meta.rows[0]?.name);
          return { ...codexPrompt(context, { agentName: name, taskNumber: Number(meta.rows[0]?.number), ...(notes.length ? { notes } : {}) }), name, ...(readOnly ? { readOnly } : {}) };
        }),
      ),
    );
    // An Engineer (one that codes and publishes) gets the repos its task names, the instance repo included; every other run gets
    // the listed ones its task names, unless a recipe scope holds it to a narrower boundary (which covers the credential-free
    // bundle too). `spec.repos` enables only the read-only bundle and a read token.
    const engineer = ctx.tools.some((t) => grantOnly(t) || fromComputer(t));
    // A recipe scope keeps even an Engineer's run from any bundle or read token.
    const bounded = bound !== null || required.scope !== null;
    const named = bounded ? { repos: [], notes: [] } : Named.parse(await a.step("codex:repos", () => d.runs.named(a, engineer ? "clone" : "listed")));
    const ask: Omit<AgentRunAsk, "prompt" | "fullPrompt" | "provider" | "tools" | "catalog" | "web"> & { provider: ProviderId } = { handbook: ctx.instructions, prefixRev: ctx.prefixRev, model: pick.model, effort: pick.effort, skills: bound ? [] : env.agentSkills, ...named, agentName: p.name, provider, ...(taskSince ? { since: taskSince } : {}) };
    // A release proof's turns, on the route it was filed for: fresh turns start a fresh thread and a corrective continuation
    // resumes the same one (loop/proof.ts): no reply, pause or nudge.
    const proof = row.executor?.proof;
    if (proof)
      return runProof(a, { store, provider }, proof, (name, turn) => {
        const next = turn.kind === "continuation" ? continuedPrompt(p, turn.prompt) : { prompt: p.prompt, fullPrompt: p.fullPrompt };
        return run(a, name, { ...ask, model: proof.route.model, effort: proof.route.effort, ...next, ...(turn.kind === "fresh" ? { fresh: true } : {}) }, { once: true });
      });

    // The lane's acknowledgement: an answer to the owner's own message still owed after 8 s gets "On it", once, whatever
    // restarts in between. A run woken only by the fleet (a part's result, a reminder, an event) owes the owner nothing, so it
    // promises nothing, whatever authority the wake carries.
    let suspended = false;
    const fromOwner = a.inputs.some((i) => i.authority === "owner" && OwnerComment.safeParse(i.body).success && ownerSaid(i.sender));
    const ack = chat ? setTimeout(() => void ackIfOwed(a, fromOwner).catch((e: unknown) => d.log("codex: acknowledgement not posted", { error: e })), d.ackAfterMs) : undefined;
    try {
      let turn = 1;
      let nudged = 0;
      // What the turns sent back (for a pause, markup, an empty end or a refused reply) did: the next turn's state carries it.
      let carried: Carried | undefined;
      let markup = 0;
      let prompt = { prompt: p.prompt, fullPrompt: p.fullPrompt };
      // How often a summoned reply the conversation refused for its words went back (at most REPLY_TRIES).
      let replyTries = 0;
      let promiseTries = 0;
      let emptyTries = 0;
      let answered = false;
      // The next turn goes on the same thread with `text`.
      const continueWith = (text: string) => {
        turn++;
        prompt = continuedPrompt(p, text);
      };
      // What turns 1 to `last` read of the comments that arrived while they ran is answered by this run.
      const settleReads = async (last: number) => {
        for (let t = 1; t <= last; t++) await a.step(`${T(t)}:read`, () => d.inbox.settle({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, item: a.item, authority: a.authority }, sandboxIdOf(a.item, `${T(t)}`)));
      };
      // A run that did not finish: a chat is told where it asked; a task gets the notice, and the run's
      // own `record` (its report, else its close note) stands.
      const stopWith = (o: { said: string; close: "done" | "cancelled" | undefined; unfinished: Unfinished; record?: string | undefined }) => {
        const close = o.close ? { close: o.close } : {};
        if (chat) return { reply: o.said, ...close, unfinished: o.unfinished };
        return { stopped: o.said, ...(o.record ? { reply: o.record } : {}), ...close, unfinished: o.unfinished };
      };
      for (;;) {
        const end = await run(a, `${T(turn)}`, { ...ask, ...prompt, ...(refreshed && turn === 1 ? { fresh: true as const } : {}) });
        if ("kind" in end) {
          // What an earlier turn did still stands: its close, and its report or close note. A close answers the comments those turns read;
          // with none, they stay owed.
          if (carried?.close) await settleReads(turn - 1);
          return stopWith({ said: `**Couldn't start:** ${end.why}. ${AGAIN}`, close: carried?.close, unfinished: { why: `couldn't start: ${head(end.why, 300)}`, code: "no_start", cause: "failed" }, record: carried?.reported ?? carried?.closeNote });
        }
        const own = RunState.parse(end.runState ?? {});
        const state = mergeRunState(carried, own);
        const steps = end.steps + (carried?.steps ?? 0);
        // The agent asked to retry later: keep its work item and recorded own-task words, and let it rerun after backoff.
        // A quiet stop by another actor already owns the task, so keep that path instead.
        if (state.retryLater && !(end.stopReason && QUIET_STOPS.has(end.stopReason))) {
          return { ...(state.reported ? { reply: state.reported } : {}), unfinished: { why: state.retryLater, code: "retry_later", cause: "failed" } };
        }
        // The provider paused mid-turn (its plan limit, a lost sign-in): the run waits it out, then the
        // same thread goes on. What the turn did before stands.
        if (own.paused && end.exit !== "done" && end.stopReason !== "fault" && !(end.stopReason && QUIET_STOPS.has(end.stopReason))) {
          const pause = own.paused;
          // The owner hears once an hour per kind and provider (Home's alert); a refused key or sign-in ends the run, since waiting would only
          // meet it again: its chat says to reconnect, keeping a close the run already asked for.
          await a.step(`${T(turn)}:pause-notice`, async () => {
            const hour = d.now().toISOString().slice(0, 13);
            d.log(pause.kind === "auth" ? "codex: a model call was refused for its key or sign-in; the run ends" : "codex: model calls paused (quota)", { agent: a.agent, task: a.task, attempt: a.attempt, provider_said: pause.message.slice(0, 200) });
            // The provider the paused turn ran on: the owner may have switched since.
            const ran = (await store.pool.query("select provider from core.sandboxes where workspace_id = $1 and id = $2", [a.ws, sandboxIdOf(a.item, T(turn))])).rows[0]?.provider;
            const on = PROVIDER_IDS.find((p) => p === ran) ?? provider;
            await store.tx((tx) =>
              recordNotice(tx, a.ws, {
                source: "core",
                key: `quota:${pause.kind}:${on}:${hour}`,
                actor: { kind: "agent", agent: a.agent, attempt: a.attempt },
                task: a.task,
                notice: { kind: "alert", text: pause.kind === "auth" ? AUTH_ALERT : quotaAlert(pause, on) },
              }),
            );
            return true;
          });
          if (pause.kind === "auth") return { reply: [AUTH_STOPPED, state.reported].filter(Boolean).join("\n\n"), ...(state.close ? { close: state.close } : {}), unfinished: { why: "the model provider refused its key or sign-in", code: "provider", cause: "provider" as const } };
          // Until the vendor's reset time when it names one, else PAUSE_MS.
          const at = z.number().parse(
            await a.step(`${T(turn)}:paused`, async () => {
              const now = d.now().getTime();
              const reset = pause.resetAt ? Date.parse(pause.resetAt) : NaN;
              // A day at most (a weekly limit): the next try meets the pause again if it holds, and keeps the workspace in use.
              return Math.min(Number.isFinite(reset) && reset > now ? reset : now + (d.pauseMs ?? PAUSE_MS), now + PAUSE_MAX_MS);
            }),
          );
          await a.sleepUntil(`${T(turn)}:paused`, new Date(at), { kind: "model", state: pause.kind, message: pause.message.slice(0, 300) });
          carried = carryOf(state, steps);
          continueWith(PAUSED_CONTINUE);
          continue;
        }
        if (end.exit === "done" && leaksMarkup(end.final)) {
          if (markup < MARKUP_RETRIES) {
            markup++;
            carried = carryOf(state, steps);
            continueWith(MARKUP_CONTINUE);
            continue;
          }
          // The collected box's route, not settings re-resolved after a restart, is the one that produced the leak.
          const row = (await store.pool.query("select provider, spec->>'model' as model, spec->>'effort' as effort from core.sandboxes where workspace_id = $1 and id = $2", [a.ws, sandboxIdOf(a.item, T(turn))])).rows[0];
          const route = SandboxRoute.catch({ provider: ask.provider, model: ask.model, effort: ask.effort }).parse(row);
          const leaked = head(end.final, 200);
          d.log("codex: the model wrote a tool call as text after re-prompts; the run ends", { agent: a.agent, task: a.task, attempt: a.attempt, provider: route.provider, model: route.model, effort: route.effort, leaked });
          const why = `wrote a tool call as text instead of making it (provider ${route.provider}, model ${route.model}, effort ${route.effort})`;
          return stopWith({ said: `${MARKUP_STOPPED} ${AGAIN}`, close: state.close, unfinished: { why, code: "text_as_call", cause: "failed" }, record: state.reported ?? state.closeNote });
        }
        // A chat answer that only promises the answer goes back once or twice on the same thread, unless the work was filed.
        if (chat && end.exit === "done" && PROMISE.test(end.final) && state.created === 0 && promiseTries < CONTINUE_TRIES) {
          // Named by the execution and turn, so a later execution's new words get their own verdict (the first execution's
          // name is unchanged). The call is the run's own work, not a wait: its lease is kept while it (and its retries' backoff) runs.
          const verdict = await keepingLease(a, d.beatMs ?? BEAT_MS, (signal) => sideCall(env, a.gen ? `judge@${a.gen}:${turn}` : `judge:${turn}`, "checker", d.prompts.deferred.text, `The reply:\n${fence(end.final, "reply")}`, { signal }));
          if ("text" in verdict && deferred(verdict.text)) {
            promiseTries++;
            carried = carryOf(state, steps);
            continueWith(CONTINUE);
            continue;
          }
        }
        // A run that sent the owner-approved write first did that work, so its words are its report.
        // Any other agent's run on work just given to it that wrote a message without a single tool call goes back once, then
        // says it stopped. A wake (a child's answer, a comment) may be answered from what it brought.
        const given = a.inputs.length > 0 && a.inputs.every((n) => InputKind.safeParse(n.body).data?.kind === "assigned");
        // An ungated bound run's words are its reply to the person who asked: it may answer from its brief and their message
        // alone. A gated one is sent back like any other: its answer is meant to go through `core.answer`. A task that can only
        // read answers in words, and may have nothing to call.
        if (!chat && !p.readOnly && (!bound || bound.gate === "useful") && !held.length && given && madeNoCall({ ...end, steps }, state)) {
          if (nudged++ < NO_CALL_RETRIES) {
            carried = carryOf(state, steps);
            continueWith(NO_WORK_CONTINUE);
            continue;
          }
          return stopWith({ said: `${NO_CALL_STOPPED} ${AGAIN}`, close: undefined, unfinished: { why: "only wrote a message, with no tool call", code: "no_call", cause: "failed" } });
        }
        const out = codexOutcome(end, state, scheduled(a.inputs));
        if (out.code === "no_reply" && emptyTries < CONTINUE_TRIES) {
          emptyTries++;
          carried = carryOf(state, steps);
          continueWith(EMPTY_CONTINUE);
          continue;
        }
        const code = out.code ?? "failed";
        // A run that closed its task before it stopped: its record (its report, else its close note) is its reply, as the close stands.
        const record = out.failed && out.close ? (state.reported ?? state.closeNote) : undefined;
        // Lost to the machinery: the item runs again by itself, so this run answers nothing (a tool's own note, or a close's record, still stands).
        if (out.failed && out.cause === "interrupted") {
          const closing = out.close ? { close: out.close, ...(record ? { reply: record } : {}) } : {};
          // A second no-progress stop of the item in a row, with no change made in between, is a failure that repeats (owner,
          // 2026-12-10), and so is a second memory kill in a row: the notice goes out and the item parks. The first resumes after the backoff.
          const stalled = end.stopReason === "progress" && !state.wrote && !state.created;
          // A run that closed its task is not parked: its close stands with its record.
          const repeated = !out.close && (stalled || end.oom === true) && (await endedBefore(a, T(turn), stalled ? "progress" : "oom"));
          if (repeated) return stopWith({ said: out.notice ?? stalledWhy(state), close: out.close, unfinished: { why: out.failed, code, cause: "failed" } });
          if (state.reported && !record) await a.notice(`${T(turn)}:note`, state.reported);
          return { ...closing, unfinished: { why: out.failed, code, cause: "interrupted" as const } };
        }
        // The provider's own answer ended the run: a transient or ambiguous one resumes the item unsaid, any other parks it and its
        // requester hears once (the episode's report).
        if (out.failed && out.cause === "provider") {
          const closing = out.close ? { close: out.close } : {};
          const unfinished = { why: out.failed, code, cause: "provider" as const, ...(out.disposition ? { disposition: out.disposition } : {}) };
          if (out.disposition === "resume") {
            if (state.reported) await a.notice(`${T(turn)}:note`, state.reported);
            return { ...closing, unfinished };
          }
          return stopWith({ said: out.notice ?? out.failed, close: out.close, unfinished });
        }
        // What the turns read of the comments that arrived while they ran is answered by this run, once the run finished: no second
        // run starts for them. A run that failed leaves them owed.
        if (end.exit === "done" && !out.failed) await settleReads(turn);
        // A chat is told how its run failed where it asked; a task gets the notice.
        // Finish says it, or retries the run and posts only what its tools noted (`kept`).
        const kept = state.reported ? { record: state.reported } : {};
        if (chat && out.failed && out.notice) return { reply: out.notice, ...kept, ...(out.close ? { close: out.close } : {}), unfinished: { why: out.failed, code, cause: "failed" as const } };
        // A Board chat answer is words to a person: one that tells them to run a command, or leaves a template blank, goes back to be
        // reworded, then is withheld.
        const unfit = chat && end.exit === "done" && !out.failed ? toPersonProblem(end.final) : null;
        if (unfit) {
          if (replyTries++ < REPLY_TRIES) {
            carried = carryOf(state, steps);
            continueWith(replyRefused(`bad_args: the reply ${unfit}`));
            continue;
          }
          return stopWith({ said: `The reply was withheld: ${unfit}.`, close: state.close, unfinished: { why: "the reply told the person to run a command", code: "failed", cause: "failed" } });
        }
        // A summoned task's answer goes into its conversation; what the conversation refuses goes back, on the same thread, to fix.
        // Only the run's final words go out: never a report or a close note, and nothing for NO_REPLY.
        const words = end.final.trim();
        if (end.exit === "done" && !out.failed && words && words !== NO_REPLY && !SILENT.test(words)) {
          const r = await a.conversationReply(`${T(turn)}:reply`, words);
          if (r?.answered) answered = true;
          if (replyFixable(r) && replyTries < REPLY_TRIES) {
            replyTries++;
            carried = carryOf(state, steps);
            continueWith(replyRefused(`${r.code}: ${r.why}`));
            continue;
          }
          const note = replyNotPosted(r);
          if (note) await a.replyMissed(`${T(turn)}:reply`, note);
        }
        // A finished run's note goes with its outcome (finish posts it and tells a requesting agent), and so does a failure notice,
        // unless the run already closed its task: the close stands with its record, and how its computer ended after is no news there.
        const note = out.notice && !out.failed ? out.notice : undefined;
        const stopped = out.failed && !out.close ? out.notice : undefined;
        const reply = out.reply ?? record;
        return { ...(reply ? { reply } : {}), ...(note ? { note } : {}), ...(stopped ? { stopped } : {}), ...(out.close ? { close: out.close } : {}), ...(out.failed ? { ...kept, unfinished: { why: out.failed, code, cause: "failed" as const } } : {}), ...(answered ? { answered: true as const } : {}) };
      }
    } catch (e) {
      // Waiting on the box unwinds the body; the acknowledgement stays armed across that wait.
      if (isEngineControl(e)) suspended = true;
      throw e;
    } finally {
      // A suspended run's box still streams; the preview ends only when the run does.
      if (!suspended) {
        clearTimeout(ack);
        d.stream.done(a);
      }
    }
  };

  // Whether the item's box before this one ended the same way, on the same input (a newer message starts the count again): stopped for
  // making no progress, or killed for memory. A stall the
  // provider alone caused counts for neither side: every call the box made failed to connect (the gateway tries it again until
  // the box is stopped), so it says nothing of the work.
  async function endedBefore(a: AttemptCtx, name: string, how: "progress" | "oom"): Promise<boolean> {
    const cutOff = `(s.stop_reason = 'progress' and exists (select 1 from core.spend c where c.workspace_id = s.workspace_id and c.parent_id = s.envelope)
      and not exists (select 1 from core.spend c where c.workspace_id = s.workspace_id and c.parent_id = s.envelope and (c.outcome is distinct from 'transient' or c.http_status is not null)))`;
    const seen = await a.step(`${name}:${how === "progress" ? "stalled" : "oom"}-before`, async () => {
      const { rows } = await store.pool.query(
        `select s.id, s.stop_reason, coalesce((s.result->>'oom')::boolean, false) as oom, b.handled::text as handled from core.sandboxes s
         left join core.attempts b on b.workspace_id = s.workspace_id and b.id = s.launched_by where s.workspace_id = $1 and s.work_item = $2 and s.kind = 'session' and s.spec->>'mode' = 'agent' and s.state in ('exited', 'collected') and not ${cutOff}
         order by s.id = $3 desc, coalesce(s.ended_at, s.created_at) desc, s.created_at desc limit 2`,
        [a.ws, a.item, sandboxIdOf(a.item, name)],
      );
      const before = rows[0]?.id === sandboxIdOf(a.item, name) && rows[1]?.handled === rows[0].handled ? rows[1] : undefined;
      return how === "progress" ? before?.stop_reason === "progress" : before?.oom === true;
    });
    return z.boolean().parse(seen);
  }

  // Launch, the durable wait on the box (and on its late stop past the deadline), then how it ended: each a step.
  // `once`: a launch the spend limits refuse comes back as that refusal (a release proof's verdict), never thrown.
  async function run(a: AttemptCtx, name: string, ask: Omit<AgentRunAsk, "provider" | "tools" | "catalog" | "web"> & { provider: ProviderId }, o: { once?: true } = {}): Promise<z.infer<typeof End>> {
    // What the box would serve now, read when the launch happens: a connection's status can change while the attempt waits (a
    // pause, a held launch), and the thread resumes only under the catalog the box's tools/list serves, never the snapshot
    // the attempt began with.
    const live = (await store.tx((tx) => readContext(tx, a))).tools;
    const served = codexTools(live, false);
    // The box's own web search follows the request step: off for work someone else's message caused, unless their service uses it.
    const { policy: own } = await store.tx((tx) => attemptPolicy(tx, a));
    const web = searchesWeb(live) && (own === null || (isBound(own) && own.uses.some((u) => u.name === "web.search")));
    const launchedAsk: AgentRunAsk = { ...ask, tools: threadTools(served), catalog: { all: catalogTools(served, false), core: catalogTools(served, true) }, web };
    // A computer's model calls go to the provider its model was picked on: one no agent runs on refuses the launch. Inside the
    // step, so a run already launched is collected whatever the provider is now.
    const launch = () =>
      !agentProvider(ask.provider)
        ? Promise.resolve(refuse("provider", `agent computers can't run an agent on ${ask.provider}`))
        : // The Claude plan's login is mounted into the computer: never for a run answering someone other than the owner.
          isBound(own) && ask.provider === "claude"
          ? Promise.resolve(refuse("provider", "a run answering someone other than the owner never runs on the owner's Claude plan login"))
          : d.runs.launch(a, launchedAsk, name);
    let launched = Launched.parse(await a.step(`${name}:launch`, launch));
    // A wait-for-room refusal an earlier release journaled [R:core.step-contract]: launched under its own step, which adopts
    // a box that release went on to start.
    if ("kind" in launched && launched.code === "spend_held") launched = Launched.parse(await a.step(`${name}:relaunch`, launch));
    // The install's limit itself ends the attempt: refused, its work item left to retry. The task's own cap fails it the same
    // way as a model call's does, so the item is retried by itself once the counted spend is back under the cap.
    if ("kind" in launched && !o.once && (launched.code === "spend_limit" || launched.code === "task_limit")) throw new PolicyRefused(launched.code, launched.why);
    if ("kind" in launched) return launched;
    const id = launched.id;
    const first = await a.waitOn(id, { kind: "sandbox", expiresAt: () => d.runs.deadlineOf(a, id, d.runs.lateMs), schema: Exited });
    if (first === "expired" && Late.parse(await a.step(`${name}:deadline`, () => d.runs.late(a, id)))) {
      await a.waitOn(`${id}:late`, { kind: "sandbox", expiresAt: () => d.runs.deadlineOf(a, id, d.runs.lateMs + d.runs.stopWaitMs), schema: Exited });
    }
    return End.parse(await a.step(`${name}:collect`, () => d.runs.collect(a, id)));
  }

  // Only while the run's box has not yet ended (a reply already on its way never gets an "On it" after it), and only when the run
  // answers the owner's own message: one that woke it, or one its box has read since.
  async function ackIfOwed(a: AttemptCtx, fromOwner: boolean) {
    const { rows } = await store.pool.query(
      `select 1 from core.sandboxes s where s.workspace_id = $1 and s.work_item = $2 and s.spec->>'mode' = 'agent' and s.state in ('launching', 'running')
         and ($3 or exists (select 1 from core.comments c where c.workspace_id = s.workspace_id and (s.run_state->'read'->>'gen')::int = s.gen
           and c.id::text in (select jsonb_array_elements_text(s.run_state->'read'->'ids'))
           and c.kind = 'comment' and c.authority = 'owner' and c.author->>'kind' in ('user', 'connector')))`,
      [a.ws, a.item, fromOwner],
    );
    if (rows.length) await a.notice("ack", ACK);
  }
}

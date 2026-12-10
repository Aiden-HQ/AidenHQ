import { z } from "zod";
import { isEngineControl } from "../engine/index.ts";
import { recordNotice } from "../events/index.ts";
import { refuse, SandboxId, WriteId } from "../kinds/index.ts";
import { AgentModels, disposition, type Disposition, type ProviderId } from "../models/index.ts";
import { PolicyRefused } from "../policy/index.ts";
import { sandboxIdOf, type AgentRunAsk, type AgentRunEnd, type AgentRuns } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import type { AttemptBody, AttemptCtx, Unfinished } from "../work/index.ts";
import type { TaskWaits } from "./core-kit.ts";
import { ACK, CONTINUE, CONTINUE_TRIES, deferred, FOLLOW_UP, FOLLOW_UP_CONTINUE, PROMISE, REPLY_TRIES, replyFixable, replyNotPosted, replyRefused } from "./chat.ts";
import type { codexInbox } from "./codex-input.ts";
import { catalogTools, codexTools, RunState, threadTools } from "./codex-tools.ts";
import { contextStep, loadContext, readContext, type ContextDeps } from "./context.ts";
import { checkedNote, scheduled } from "./dispatch.ts";
import { resultText } from "../tool-text/index.ts";
import { runEnv, type EnvDeps } from "./env.ts";
import { fence, head } from "./fence.ts";
import { leaksMarkup, NO_REPLY } from "./parse.ts";
import { runProof } from "./proof.ts";
import { searchesWeb } from "./web.ts";
import { fromComputer, suspends, type Context } from "./render.ts";
import { sideCall } from "./tools.ts";
import type { StreamBus } from "./stream.ts";

// An input that is a message on the task (not an assignment, an unblock or a part's result).
const OwnerComment = z.object({ kind: z.literal("comment") });

// An agent's run on the new kernel as legacy ran it (ADR 0024): one Codex turn in its computer, on the task's own thread.
// The attempt launches the box and waits on it durably, as `code_session` does; the box's tool calls act as this attempt
// (codex-tools.ts). What the run posts follows legacy's `outcome()`: the final words are the reply, exactly NO_REPLY posts
// nothing, and a run that did not finish says how it stopped.

const Exited = z.object({ exited: z.literal(true) });
const Launched = z.union([z.object({ id: SandboxId, deadline: z.string() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() })]);
const Late = z.boolean();
const End = z.union([
  z.object({ exit: z.enum(["done", "timeout", "stopped", "harness_failed", "lost"]), final: z.string(), why: z.string().nullable(), stopReason: z.string().nullable(), runState: z.unknown(), steps: z.number().default(0) }),
  z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() }),
]);
const Prompt = z.object({ prompt: z.string(), fullPrompt: z.string(), name: z.string() });
const Named = z.object({ repos: z.array(z.string()), notes: z.array(z.string()) });
// Legacy dispatch's retry of an Engineer run that only wrote a message (`madeNoChange`), as the turn after it.
const NO_WORK_CONTINUE = "You wrote a message and stopped, but nothing is done: do the work now, or close, block or hand off the task, and then report what you did.";
// A final that wrote a tool call as text (DeepSeek's DSML markup) goes back once on the same thread, as the loop's corrective
// turn does; its markup is never posted.
const MARKUP_CONTINUE = "Your last answer held tool-call markup as text, so that call was not run. Make the call through your tools now, then answer in plain words.";
// A turn the provider's pause cut off goes on once the pause is over, on the same thread.
const PAUSE_MAX_MS = 24 * 3_600_000;
const PAUSED_CONTINUE = "The model provider paused your last turn (its usage limit or sign-in); it is back now. Continue where you left off.";
const AUTH_STOPPED = "I couldn't think just now: the model provider didn't accept its key or sign-in. Reconnect it in Settings > Model and provider, then send this again.";
const AUTH_ALERT = "Model calls are stopped: the model provider didn't accept its key or sign-in. Reconnect it in Settings > Model and provider.";
const MARKUP_STOPPED = "**Stopped:** the agent wrote a tool call as text instead of making it, so it did not run.";
const DecisionMade = z.object({ kind: z.literal("decision.made"), write: WriteId, decision: z.literal("approve") });
const AGAIN = "Say **continue** to pick up where it stopped.";
// How long a launch whose room open reservations hold waits before it tries again, doubling to the cap.
const HELD = { base: 30_000, max: 5 * 60_000 };
// Stops another actor made (the owner's Stop, a reassignment, a closed task): the stop is already said where it happened.
const QUIET_STOPS = new Set(["stopped", "superseded", "reassigned", "disabled", "closed"]);
// Why the progress watchdog stopped the run, as its attempt records it.
const stalledWhy = (state: RunState) => `stopped for making no progress${state.stalled ? `: ${head(state.stalled, 300)}` : ""}`;

/**
 * The providers an agent's run goes to, each on the harness legacy ran there: a Codex turn on OpenRouter and on the ChatGPT plan
 * through the Codex backend (legacy's codex-openrouter engine), Claude Code on the owner's Claude plan (models-claude's engine
 * `claude`), which calls Anthropic itself on the login its box mounts.
 */
export const AGENT_PROVIDERS: ReadonlySet<ProviderId> = new Set(["openrouter", "chatgpt", "claude"]);
const agentProvider = (p: ProviderId): p is AgentRunAsk["provider"] => AGENT_PROVIDERS.has(p);

/** The turn input a Codex run gets, from its work item's context (legacy's `buildPrompt`). */
export type CodexPrompt = (c: Context, o: { agentName: string; number: number; held: string[] }) => { prompt: string; fullPrompt: string };
export type CodexBodyDeps = ContextDeps &
  EnvDeps & {
    runs: AgentRuns;
    ackAfterMs: number;
    // The turn input as legacy built it (`buildPrompt`): the full first-turn form, and the short form a resumed thread gets.
    prompt: CodexPrompt;
    // The comments the box's turn read mid-run become part of the run's work item when it ends done (codex-input.ts).
    inbox: Pick<ReturnType<typeof codexInbox>, "settle">;
    waits?: TaskWaits;
    // The live text of the run's turn (its box's agent messages as they stream), cleared when the run finishes.
    stream: StreamBus;
    // The first wait of a launch that open reservations crowd out (a test shortens it); it doubles to HELD.max.
    pauseMs?: number;
  };

/** How long a run waits out a provider pause that names no reset time. */
export const PAUSE_MS = 5 * 60_000;
// An Engineer's run that only wrote a message goes back this many times (legacy's six tries less the first), then says so.
const NO_WORK_RETRIES = 5;
const NO_WORK_STOPPED = "**Stopped before finishing:** the run stopped after only writing a message, with no code change. Say continue to try again.";
const NO_CALL_RETRIES = 1;
const NO_CALL_STOPPED = "**Stopped before finishing:** the run stopped after only writing a message, without using a tool. Say continue to try again.";

// A run woken (its reminder, its blocker or child settling, a note from outside the fleet, its own check-in) that ends with
// nothing said, closed or armed on a task its agent still holds goes back once: the follow-up it was woken for would otherwise
// be dropped without a word.
const SILENT_END =
  'You are ending this run after a wake with no reply, nothing closed and nothing armed to wake you, and this task is still yours. If you are still watching something here, arm its wake now (how you work, "Waiting"), or say in a short reply what happens next; if nothing is left open, end with exactly NO_REPLY.';
const WAKES = new Set(["reminder", "unblocked", "child.done", "child.blocked", "child.failed", "import.wake", "wait.ended"]);
const InputKind = z.object({ kind: z.string() });
function isWake(n: AttemptCtx["inputs"][number], self: AttemptCtx["agent"]): boolean {
  const kind = InputKind.safeParse(n.body).data?.kind;
  if (kind && WAKES.has(kind)) return true;
  return kind === "comment" && (n.sender.kind === "system" || (n.sender.kind === "connector" && !n.sender.attestedOwner) || (n.sender.kind === "agent" && n.sender.agent === self));
}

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

// The run's agent still holds its open task and nothing is armed to wake it there: no reminder, blocker, open child task or
// subscription (a feed), and no wait a module holds (`waits`, asked only when the core's own tables show none). A module that
// can't answer is logged and counts as holding none. Journaled by the caller, so a rerun decides the same.
async function heldUnarmed(store: Pick<Store, "tx">, a: Pick<AttemptCtx, "ws" | "task" | "agent">, waits?: TaskWaits): Promise<boolean> {
  const { rowCount } = await store.tx((tx) =>
    tx.query(
      `select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and t.assignee_agent_id = $3 and t.status not in ('done', 'cancelled')
         and not exists (select 1 from core.wakes k where k.workspace_id = t.workspace_id and k.task_id = t.id)
         and not exists (select 1 from core.task_blockers b where b.workspace_id = t.workspace_id and b.task_id = t.id)
         and not exists (select 1 from core.tasks c where c.workspace_id = t.workspace_id and c.parent_id = t.id and c.status not in ('done', 'cancelled'))
         and not exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id and s.task_id = t.id)
         and not exists (select 1 from core.fact_waits f where f.workspace_id = t.workspace_id and f.task_id = t.id and f.ended_at is null)`,
      [a.ws, a.task, a.agent],
    ),
  );
  if (!rowCount) return false;
  return !(await waits?.(a.task));
}

const SILENT = /\n\s*NO_REPLY\s*$/;

/**
 * An Engineer's run that ended on words alone (legacy dispatch `madeNoChange`): no work in its computer, no call that did work,
 * no close and no deliberate silence. Its words are a plan, not an answer.
 */
export function madeNoChange(end: Pick<AgentRunEnd, "exit" | "final" | "steps">, state: RunState): boolean {
  const final = end.final.trim();
  return end.exit === "done" && final !== "" && final !== NO_REPLY && !SILENT.test(final) && end.steps === 0 && !state.worked && !state.close;
}

/** A run whose last this many tool calls all failed gave up on them: it did not get its work done. */
const FAILING_CALLS = 3;
/** Why a run's tool calls say it could not work: it repeated a call past the limit, or it ended on a run of failing calls. */
function toolsFailed(state: Pick<RunState, "failing" | "looped">): string | undefined {
  if (state.looped) return `its tool calls looped: ${state.looped}`;
  if (state.failing >= FAILING_CALLS) return `its last ${state.failing} tool calls failed`;
  return undefined;
}

/**
 * A run that ended on words alone with no tool call at all, no work in its computer and no close: it said what it would do
 * and stopped ("I'll read…", then nothing).
 */
export function madeNoCall(end: Pick<AgentRunEnd, "exit" | "final" | "steps">, state: RunState): boolean {
  return madeNoChange(end, state) && state.calls === 0 && !state.reported;
}

/** What a finished Codex run posts, as legacy's `outcome()` decides it; a notice says how a run that did not finish stopped. */
// `failed`: why the run did not finish (the attempt's recorded reason); the notice says so, and in a chat it is the reply (the
// lane's failure reply), never a silent note.
// `scheduled`: a schedule started the run, so its record, when it closed its task and changed nothing else, lists the reads behind it.
// `cause: "interrupted"`: the machinery lost the run (no progress, the box lost or never started): it resumes by itself, unsaid.
export function codexOutcome(end: Pick<AgentRunEnd, "exit" | "final" | "why" | "stopReason">, state: RunState, scheduled = false): { reply?: string; notice?: string; failed?: string; cause?: Unfinished["cause"]; disposition?: Disposition; close?: "done" | "cancelled" } {
  const close = state.close ? { close: state.close } : {};
  // A quiet stop posts no notice, but a tool's own note (a `task_block` comment, a report) was meant to be said: keep it.
  if (end.stopReason && QUIET_STOPS.has(end.stopReason)) return state.reported ? { notice: state.reported } : {};
  const final = end.final.trim();
  // A run that ended on its words after its tool calls kept failing did not do its work, whatever it says: it fails, so the
  // fleet's failing agents list it. A run that closed its task stands.
  const broken = end.exit === "done" && !state.close ? toolsFailed(state) : undefined;
  // What it reported or said goes with the failure, as the record of what it found.
  const words = [state.reported, final === NO_REPLY ? "" : final].filter(Boolean).join("\n\n");
  // A tool's note (a `task_block` comment, a report) is part of this run's one post even when the notice replaces its reply.
  // A tool's note is this run's record, so it is kept whole; only the agent's own final words are bounded.
  const withNote = words ? ` The agent said: ${state.reported ? words : head(words, 1500)}` : "";
  if (broken) return { notice: `**Failed:** ${broken}.${withNote} ${AGAIN}`, failed: broken };
  if (end.exit === "done" && (final || state.close || state.reported)) {
    // Legacy's silent reply: words ending in a NO_REPLY line are a note on the task, never a reply anyone is told of.
    const silent = SILENT.exec(final);
    const note = silent ? final.slice(0, silent.index).trim() : undefined;
    const words = final === NO_REPLY || silent ? undefined : final || undefined;
    const said = [state.reported, words].filter((x): x is string => Boolean(x)).join("\n\n");
    // One post per close: the close note is posted only by a run that says nothing else.
    // The record of a scheduled run that closed its task and changed nothing else names the reads behind it.
    const quiet = (text: string) => (state.close && scheduled && !state.wrote ? checkedNote(text, state.reads ?? []) : text);
    const reply = state.reported || words ? quiet(said) : note ? "" : quiet(state.closeNote ?? "");
    // A silent end's note is the record when nothing else is said.
    const notice = note && !said ? quiet(note) : note;
    return { ...(reply ? { reply } : {}), ...(notice ? { notice } : {}), ...close };
  }
  // Legacy's progress judge: the run was stopped for making none, and the notice says what it last did.
  // A close the run already asked for goes with how it stopped: finish honours it while nothing unread arrived.
  // The notice is said only when the body parks it (a repeated stop); before that it resumes unsaid.
  if (end.stopReason === "progress" && end.exit !== "done") return { notice: `**Stopped:** ${state.stalled ?? "the run made no progress"}.${withNote} Rethink the approach, or ${AGAIN.charAt(0).toLowerCase()}${AGAIN.slice(1)}`, failed: stalledWhy(state), cause: "interrupted", ...close };
  // The kernel proved the box could never work (its session record no longer parses): a defect, never the agent's approach. It parks.
  if (end.stopReason === "fault" && end.exit !== "done") return { notice: `**Stopped:** ${state.stalled ?? "the run's computer could not go on"}.${withNote}`, failed: `the run's computer could not go on${state.stalled ? `: ${head(state.stalled, 300)}` : ""}` };
  if (end.exit === "timeout" || end.stopReason === "deadline") return { notice: `**Timed out.**${withNote} ${AGAIN}`, failed: "timed out", ...close };
  const failure = end.why === null ? undefined : head(end.why.split("\n")[0] ?? "", 300);
  // The provider answered the run's call with an outcome that ended it (the box gateway recorded it): its kind says whether the item resumes or parks.
  if (end.exit !== "done" && state.provider) return { notice: `**Failed:** the model provider said: ${head(state.provider.message, 300)}.${withNote} ${AGAIN}`, failed: `the model provider: ${head(state.provider.message, 300)}`, cause: "provider", disposition: disposition(state.provider.kind), ...close };
  if (end.exit === "harness_failed") return { notice: `**Failed**${failure ? `: ${failure}` : "."}${withNote} ${AGAIN}`, failed: `the harness failed${failure ? `: ${failure}` : ""}` };
  // The launcher refused it: the refusal may hold, so the item parks and its requester hears.
  if (end.exit === "lost" && end.why === "no_computer") return { notice: `**Couldn't start:** no computer could be started for this run.${withNote} ${AGAIN}`, failed: "no computer could be started" };
  if (end.exit === "lost" && end.why === "claude_signed_out") return { notice: `**Couldn't start:** Claude isn't signed in on this server: sign in again on the model step.${withNote} ${AGAIN}`, failed: "Claude isn't signed in" };
  if (end.exit === "lost" && end.why === "untrusted") return { notice: `**Couldn't start:** this task holds code from outside its repositories, and the Claude plan's login never goes to such a computer.${withNote}`, failed: "untrusted code on the Claude plan" };
  // The launcher lost the box (unobserved, no snapshot) with no stop of its own: the machinery's, so it resumes. A box a proven
  // fault stopped is never resumed by itself (it would only meet the fault again).
  if (end.exit === "lost" && end.stopReason === null) return { failed: `the computer was lost${end.why ? `: ${head(end.why, 300)}` : ""}`, cause: "interrupted", ...close };
  return { notice: `**Stopped before finishing:** the agent ended without a reply.${withNote} ${AGAIN}`, failed: end.exit === "done" ? "ended without a reply" : `ended ${end.exit}${end.why ? `: ${head(end.why, 300)}` : ""}` };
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
         where m.workspace_id = $1 and m.task_id = $2 and m.marker like 'check:%' and t.status in ('done', 'cancelled')`,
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

    await contextStep(a, store, d);
    const ctx = await store.tx((tx) => readContext(tx, a));
    // The provider is read with the pick it resolves on: a launch never sends one provider's model to another.
    const provider = models.provider();
    const own = models.resolveAgent(AgentModels.parse(row.models ?? {}), chat ? "chat" : "default");
    // A model or effort the owner set on this task wins over its agent's pick, on the provider it was picked for.
    const ex = row.executor && (!row.executor.provider || row.executor.provider === provider) ? row.executor : undefined;
    const pick = { model: ex?.model ?? own.model, effort: ex?.effort ?? own.effort };
    const p = Prompt.parse(
      await a.step("codex:prompt", () =>
        store.tx(async (tx) => {
          const { context } = await loadContext(tx, a, d, ctx.at);
          const meta = await tx.query("select g.name, t.number from core.agents g, core.tasks t where g.workspace_id = $1 and g.id = $2 and t.workspace_id = $1 and t.id = $3", [a.ws, a.agent, a.task]);
          const name = String(meta.rows[0]?.name);
          return { ...d.prompt(context, { agentName: name, number: Number(meta.rows[0]?.number), held }), name };
        }),
      ),
    );
    // An Engineer (one that codes and publishes) gets the repos its task names, as legacy's engineer profile did.
    const engineer = ctx.tools.some((t) => suspends(t) || fromComputer(t));
    const named = engineer ? Named.parse(await a.step("codex:repos", () => d.runs.named(a))) : { repos: [], notes: [] };
    const ask: Omit<AgentRunAsk, "prompt" | "fullPrompt" | "provider" | "tools" | "catalog" | "web"> & { provider: ProviderId } = { handbook: ctx.instructions, model: pick.model, effort: pick.effort, skills: env.agentSkills, ...named, agentName: p.name, provider, ...(taskSince ? { since: taskSince } : {}) };
    // A release proof's one turn, on the route it was filed for (loop/proof.ts): no reply, pause, nudge or retry.
    const proof = row.executor?.proof;
    if (proof) return runProof(a, { store, provider }, proof, (name) => run(a, name, { ...ask, model: proof.route.model, effort: proof.route.effort, prompt: p.prompt, fullPrompt: p.fullPrompt }, { once: true }));

    // The lane's acknowledgement: an answer to the owner's own message still owed after 8 s gets "On it", once, whatever
    // restarts in between. A run woken only by the fleet (a part's result, a reminder, an event) owes the owner nothing, so it
    // promises nothing, whatever authority the wake carries.
    let suspended = false;
    const fromOwner = a.inputs.some((i) => i.authority === "owner" && OwnerComment.safeParse(i.body).success && (i.sender.kind === "user" || (i.sender.kind === "connector" && i.sender.attestedOwner)));
    const ack = chat ? setTimeout(() => void ackIfOwed(a, fromOwner).catch((e: unknown) => d.log("codex: acknowledgement not posted", { error: String(e) })), d.ackAfterMs) : undefined;
    try {
      let turn = 1;
      let nudged = 0;
      // What a turn sent back for its markup asked for (a close, its note, a report): the next turn's state carries it.
      // What the turns sent back (for markup or an unarmed follow-up) did: a close, its note, a report, work and steps. The next turn's state carries it.
      let carried: (Pick<RunState, "close" | "closeNote" | "reported" | "worked" | "reads" | "wrote" | "calls" | "failing" | "looped"> & { steps: number }) | undefined;
      let markup = false;
      // Whether a final promising a follow-up was sent back once (the loop's rule), and whether an earlier turn armed a wake.
      let followUp = false;
      let silentChecked = false;
      let armedBefore = false;
      let prompt = { prompt: p.prompt, fullPrompt: p.fullPrompt };
      // How often a summoned reply the conversation refused for its words went back (at most REPLY_TRIES).
      let replyTries = 0;
      for (;;) {
        const end = await run(a, `${T(turn)}`, { ...ask, ...prompt });
        if ("kind" in end) {
          const said = `**Couldn't start:** ${end.why}. ${AGAIN}`;
          // What an earlier turn did still stands: its close, and its report or close note. A close answers the comments those turns read;
          // with none, they stay owed.
          const close = carried?.close ? { close: carried.close } : {};
          if (carried?.close) for (let t = 1; t < turn; t++) await a.step(`${T(t)}:read`, () => d.inbox.settle({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, item: a.item, authority: a.authority }, sandboxIdOf(a.item, `${T(t)}`)));
          const unfinished = { why: `couldn't start: ${head(end.why, 300)}`, cause: "failed" as const };
          if (chat) return { reply: said, ...close, unfinished };
          await a.notice(`refused:${T(turn)}`, said);
          const record = carried?.reported ?? carried?.closeNote;
          return { ...(record ? { reply: record } : {}), ...close, unfinished };
        }
        const own = RunState.parse(end.runState ?? {});
        const state = carried
          ? { ...own, ...(own.close ? {} : { close: carried.close, closeNote: carried.closeNote }), reported: [carried.reported, own.reported].filter(Boolean).join("\n\n") || undefined, worked: own.worked || carried.worked, reads: [...(carried.reads ?? []), ...(own.reads ?? [])], ...(own.wrote || carried.wrote ? { wrote: true as const } : {}), calls: own.calls + carried.calls, failing: own.failing === own.calls ? carried.failing + own.failing : own.failing, ...(own.looped || carried.looped ? { looped: own.looped ?? carried.looped } : {}) }
          : own;
        const steps = end.steps + (carried?.steps ?? 0);
        // The provider paused mid-turn (its plan limit, a lost sign-in): the run waits it out, then the
        // same thread goes on. What the turn did before stands.
        if (own.paused && end.exit !== "done" && end.stopReason !== "fault" && !(end.stopReason && QUIET_STOPS.has(end.stopReason))) {
          const pause = own.paused;
          // The owner hears once an hour per kind (Home's alert); a refused key or sign-in ends the run, since waiting would only
          // meet it again: its chat says to reconnect, keeping a close the run already asked for.
          await a.step(`${T(turn)}:pause-notice`, async () => {
            const hour = d.now().toISOString().slice(0, 13);
            d.log(pause.kind === "auth" ? "codex: a model call was refused for its key or sign-in; the run ends" : "codex: model calls paused (quota)", { agent: a.agent, task: a.task, attempt: a.attempt, provider_said: pause.message.slice(0, 200) });
            await store.tx((tx) =>
              recordNotice(tx, a.ws, {
                source: "core",
                key: `quota:${pause.kind}:${hour}`,
                actor: { kind: "agent", agent: a.agent, attempt: a.attempt },
                task: a.task,
                notice: { kind: "alert", text: pause.kind === "auth" ? AUTH_ALERT : `Model calls are paused (${pause.message.slice(0, 300)}). Runs pick up again by themselves.` },
              }),
            );
            return true;
          });
          if (pause.kind === "auth") return { reply: [AUTH_STOPPED, state.reported].filter(Boolean).join("\n\n"), ...(state.close ? { close: state.close } : {}), unfinished: { why: "the model provider refused its key or sign-in", cause: "provider" as const } };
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
          carried = { close: state.close, closeNote: state.closeNote, reported: state.reported, worked: state.worked, reads: state.reads, ...(state.wrote ? { wrote: true as const } : {}), calls: state.calls, failing: state.failing, ...(state.looped ? { looped: state.looped } : {}), steps };
          turn++;
          prompt = { prompt: PAUSED_CONTINUE, fullPrompt: `${p.fullPrompt}\n\n${PAUSED_CONTINUE}` };
          continue;
        }
        const carry = () => (carried = { close: state.close, closeNote: state.closeNote, reported: state.reported, worked: state.worked, reads: state.reads, ...(state.wrote ? { wrote: true as const } : {}), calls: state.calls, failing: state.failing, ...(state.looped ? { looped: state.looped } : {}), steps });
        if (end.exit === "done" && leaksMarkup(end.final)) {
          if (!markup) {
            markup = true;
            carry();
            turn++;
            prompt = { prompt: MARKUP_CONTINUE, fullPrompt: `${p.fullPrompt}\n\n${MARKUP_CONTINUE}` };
            continue;
          }
          const close = state.close ? { close: state.close } : {};
          const unfinished = { why: "wrote a tool call as text instead of making it", cause: "failed" as const };
          if (chat) return { reply: `${MARKUP_STOPPED} ${AGAIN}`, ...close, unfinished };
          await a.notice(`outcome:${T(turn)}`, `${MARKUP_STOPPED} ${AGAIN}`);
          // The run's own record stands: its report, else its close note.
          const record = state.reported ?? state.closeNote;
          return { ...(record ? { reply: record } : {}), ...close, unfinished };
        }
        // A chat answer that only promises the answer goes back once or twice on the same thread, unless the work was filed.
        if (chat && end.exit === "done" && PROMISE.test(end.final) && state.created === 0 && turn <= CONTINUE_TRIES) {
          const verdict = await sideCall(env, `judge:${turn}`, "checker", d.prompts.deferred.text, `The reply:\n${fence(end.final, "reply")}`);
          if ("text" in verdict && deferred(verdict.text)) {
            turn++;
            prompt = { prompt: CONTINUE, fullPrompt: `${p.fullPrompt}\n\n${CONTINUE}` };
            continue;
          }
        }
        // A final that promises a follow-up with nothing armed to wake the task goes back once, on the same thread, to arm it.
        armedBefore ||= state.armed === true;
        if (!followUp && !chat && end.exit === "done" && !armedBefore && !state.close && FOLLOW_UP.test(end.final) && z.boolean().parse(await a.step(`${T(turn)}:followup`, () => heldUnarmed(store, a, d.waits)))) {
          followUp = true;
          carry();
          turn++;
          prompt = { prompt: FOLLOW_UP_CONTINUE, fullPrompt: `${p.fullPrompt}\n\n${FOLLOW_UP_CONTINUE}` };
          continue;
        }
        const silentEnd = end.exit === "done" && (end.final.trim() === "" || end.final.trim() === NO_REPLY || SILENT.test(end.final));
        if (!silentChecked && silentEnd && !armedBefore && !state.close && !state.reported && a.inputs.some((n) => isWake(n, a.agent)) && z.boolean().parse(await a.step(`${T(turn)}:silent`, () => heldUnarmed(store, a, d.waits)))) {
          silentChecked = true;
          carry();
          turn++;
          prompt = { prompt: SILENT_END, fullPrompt: `${p.fullPrompt}\n\n${SILENT_END}` };
          continue;
        }
        // An Engineer's run that only wrote a message goes back, a few times, then says it stopped (legacy MAX_RAN_TRIES).
        // A run that sent the owner-approved write first did that work, so its words are its report.
        // Any other agent's run on work just given to it that wrote a message without a single tool call goes back once, then
        // says it stopped. A wake (a child's answer, a comment) may be answered from what it brought.
        const given = a.inputs.length > 0 && a.inputs.every((n) => InputKind.safeParse(n.body).data?.kind === "assigned");
        if (!chat && !held.length && (engineer ? madeNoChange({ ...end, steps }, state) : given && madeNoCall({ ...end, steps }, state))) {
          if (nudged++ < (engineer ? NO_WORK_RETRIES : NO_CALL_RETRIES)) {
            turn++;
            prompt = { prompt: NO_WORK_CONTINUE, fullPrompt: `${p.fullPrompt}\n\n${NO_WORK_CONTINUE}` };
            continue;
          }
          await a.notice(`outcome:${T(turn)}`, engineer ? NO_WORK_STOPPED : NO_CALL_STOPPED);
          return { unfinished: { why: engineer ? "only wrote a message, with no code change" : "only wrote a message, with no tool call", cause: "failed" as const } };
        }
        const out = codexOutcome(end, state, scheduled(a.inputs));
        // Lost to the machinery: the item runs again by itself, so this run answers nothing (a tool's own note still stands).
        if (out.failed && out.cause === "interrupted") {
          const closing = out.close ? { close: out.close } : {};
          // A second no-progress stop of the item in a row, with no change made in between, is a failure that repeats (owner,
          // 2026-12-10): the notice goes out and the item parks. The first resumes after the backoff.
          const repeated = end.stopReason === "progress" && !state.wrote && !state.created && (await stalledBefore(a, T(turn)));
          if (repeated) {
            const said = out.notice ?? stalledWhy(state);
            // A chat is told where it asked (legacy's failure reply); a task gets the notice.
            if (chat) return { reply: said, ...closing, unfinished: { why: out.failed, cause: "failed" as const } };
            await a.notice(`outcome:${T(turn)}`, said);
            return { ...closing, unfinished: { why: out.failed, cause: "failed" as const } };
          }
          if (state.reported) await a.notice(`${T(turn)}:note`, state.reported);
          return { ...closing, unfinished: { why: out.failed, cause: "interrupted" as const } };
        }
        // The provider's own answer ended the run: a transient or ambiguous one resumes the item unsaid, any other parks it and its
        // requester hears once (the episode's report).
        if (out.failed && out.cause === "provider") {
          const closing = out.close ? { close: out.close } : {};
          const unfinished = { why: out.failed, cause: "provider" as const, ...(out.disposition ? { disposition: out.disposition } : {}) };
          if (out.disposition === "resume") {
            if (state.reported) await a.notice(`${T(turn)}:note`, state.reported);
            return { ...closing, unfinished };
          }
          if (chat) return { reply: out.notice ?? out.failed, ...closing, unfinished };
          if (out.notice) await a.notice(`outcome:${T(turn)}`, out.notice);
          return { ...closing, unfinished };
        }
        // What the turns read of the comments that arrived while they ran is answered by this run, once the run finished: no second
        // run starts for them. A run that failed leaves them owed.
        if (end.exit === "done" && !out.failed) for (let t = 1; t <= turn; t++) await a.step(`${T(t)}:read`, () => d.inbox.settle({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, item: a.item, authority: a.authority }, sandboxIdOf(a.item, `${T(t)}`)));
        // A chat is told how its run failed where it asked (legacy's failure reply); a task gets the notice.
        if (chat && out.failed && out.notice) return { reply: out.notice, ...(out.close ? { close: out.close } : {}), unfinished: { why: out.failed, cause: "failed" as const } };
        // A summoned task's answer goes into its conversation; what the conversation refuses goes back, on the same thread, to fix.
        // Only the run's final words go out: never a report or a close note, and nothing for NO_REPLY.
        const words = end.final.trim();
        if (end.exit === "done" && !out.failed && words && words !== NO_REPLY && !SILENT.test(words)) {
          const r = await a.conversationReply(`${T(turn)}:reply`, words);
          if (replyFixable(r) && replyTries < REPLY_TRIES) {
            replyTries++;
            carry();
            turn++;
            const back = replyRefused(`${r.code}: ${r.why}`);
            prompt = { prompt: back, fullPrompt: `${p.fullPrompt}\n\n${back}` };
            continue;
          }
          const note = replyNotPosted(r);
          if (note) await a.notice(`${T(turn)}:reply`, note);
        }
        // A finished run's note goes with its outcome (finish posts it and tells a requesting agent); a failure notice goes now.
        const note = out.notice && !out.failed ? out.notice : undefined;
        if (out.notice && !note) await a.notice(`outcome:${T(turn)}`, out.notice);
        return { ...(out.reply ? { reply: out.reply } : {}), ...(note ? { note } : {}), ...(out.close ? { close: out.close } : {}), ...(out.failed ? { unfinished: { why: out.failed, cause: "failed" as const } } : {}) };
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

  // Whether the item's box before this one was stopped for making no progress too.
  async function stalledBefore(a: AttemptCtx, name: string): Promise<boolean> {
    const seen = await a.step(`${name}:stalled-before`, async () => {
      const { rows } = await store.pool.query(
        `select stop_reason from core.sandboxes where workspace_id = $1 and work_item = $2 and id <> $3 and kind = 'session' and spec->>'mode' = 'agent' and state in ('exited', 'collected')
         order by coalesce(ended_at, created_at) desc, created_at desc limit 1`,
        [a.ws, a.item, sandboxIdOf(a.item, name)],
      );
      return rows[0]?.stop_reason === "progress";
    });
    return z.boolean().parse(seen);
  }

  // Launch, the durable wait on the box (and on its late stop past the deadline), then how it ended: each a step.
  // `once`: a launch the spend limits hold or refuse comes back as that refusal (a release proof's verdict), never waited out or thrown.
  async function run(a: AttemptCtx, name: string, ask: Omit<AgentRunAsk, "provider" | "tools" | "catalog" | "web"> & { provider: ProviderId }, o: { once?: true } = {}): Promise<z.infer<typeof End>> {
    // What the box would serve now, read when the launch happens: a connection's status can change while the attempt waits (a
    // pause, a held launch), and the thread resumes only under the catalog the box's tools/list serves, never the snapshot
    // the attempt began with.
    const live = (await store.tx((tx) => readContext(tx, a))).tools;
    const served = codexTools(live, false);
    const launchedAsk: AgentRunAsk = { ...ask, tools: threadTools(served), catalog: { all: catalogTools(served, false), core: catalogTools(served, true) }, web: searchesWeb(live) };
    // A computer's model calls go to the provider its model was picked on: one no agent runs on refuses the launch. Inside the
    // step, so a run already launched is collected whatever the provider is now.
    let launched: z.infer<typeof Launched>;
    for (let held = 0; ; held++) {
      launched = Launched.parse(
        await a.step(held ? `${name}:launch:${held}` : `${name}:launch`, () =>
          agentProvider(ask.provider) ? d.runs.launch(a, launchedAsk, name) : Promise.resolve(refuse("provider", `agent computers can't run an agent on ${ask.provider}`)),
        ),
      );
      if (!("kind" in launched) || launched.code !== "spend_held" || o.once) break;
      // Open reservations hold the rest of the limit (a burst of launches): the launch waits for them to settle and tries
      // again, as legacy's spend-held job did on a later tick.
      const at = z.number().parse(await a.step(`${name}:held:${held}`, async () => d.now().getTime() + Math.min((d.pauseMs ?? HELD.base) * 2 ** held, HELD.max)));
      await a.sleepUntil(`${name}:held:${held}`, new Date(at));
    }
    // The install's limit itself ends the attempt: refused, its work item left to retry. The task's own cap fails it the same
    // way as a model call's does, so the item is retried by itself once the counted spend is back under the cap.
    if ("kind" in launched && !o.once && (launched.code === "spend_limit" || launched.code === "task_limit")) throw new PolicyRefused(launched.code, launched.why);
    if ("kind" in launched) return launched;
    const id = launched.id;
    const deadline = new Date(launched.deadline).getTime();
    const first = await a.waitOn(id, { kind: "sandbox", expiresAt: new Date(deadline + d.runs.lateMs), schema: Exited });
    if (first === "expired" && Late.parse(await a.step(`${name}:deadline`, () => d.runs.late(a, id)))) {
      await a.waitOn(`${id}:late`, { kind: "sandbox", expiresAt: new Date(deadline + d.runs.lateMs + d.runs.stopWaitMs), schema: Exited });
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

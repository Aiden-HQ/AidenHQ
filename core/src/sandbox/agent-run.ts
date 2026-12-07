import { createHash } from "node:crypto";
import { z } from "zod";
import { AgentSessionSpec, SessionResult } from "../../launcher/protocol.ts";
import { append } from "../events/index.ts";
import { refuse, SandboxId, type AttemptRef, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { closeEnvelope, envelopeUsd, holds, reserveEnvelope, type LimitsOf, type TrueUp } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { AttemptCtx } from "../work/index.ts";
import { sandboxIdOf } from "./session.ts";

// An agent's run as a Codex turn in its computer (ADR 0024): launch records the intent (the reconciler starts the box), the
// attempt waits on the box durably, and collect reads how it ended. The task keeps one Codex thread across its runs, on a
// workspace volume of its own; the kernel decides when a thread starts fresh and freezes the handbook it started under.

/** Jobs one Codex thread serves on a task before the next starts fresh (legacy MAX_SESSION_JOBS). */
export const THREAD_RUNS = 20;
// Legacy's run timeout on the owner's server (runner `timeout_minutes`).
const RUN_MIN = 120;
const LATE_MS = 15 * 60_000;
const STOP_WAIT_MS = 5 * 60_000;

/** What a run asks of its box: the turn, the handbook its thread runs under, the model, the skills, the repos it names. */
export type AgentRunAsk = {
  prompt: string;
  fullPrompt: string;
  handbook: string;
  model: string;
  effort: string;
  skills: string[];
  repos: string[];
  // Codex's own web search: the run is offered the `web` tools (its agent's `web_search`, its recipe's scope).
  web: boolean;
  agentName: string;
  // `openrouter` through the box gateway (the only provider of agent runs for now).
  provider: "openrouter";
  // A standing task's (owner chat, subscription) spend window: the owner-day start. The run's envelope and its model calls
  // count toward the task's cap from then, as the loop's own calls do; absent, the cap is the task's whole life.
  since?: Date;
};
export type AgentRunEnd = {
  exit: "done" | "timeout" | "stopped" | "harness_failed" | "lost";
  final: string;
  why: string | null;
  stopReason: string | null;
  runState: unknown;
};

/** The task's workspace volume: one per agent and task, kept across runs (its Codex thread and clones). */
export const agentVolume = (ws: string, agent: string, task: string) => `ws-${createHash("sha256").update(`${ws}:${agent}:${task}`).digest("hex").slice(0, 12)}`;

const Thread = z.object({ spec: z.unknown(), provider: z.string(), harness_session: z.string().nullable(), volume: z.string().nullable() });
const Frozen = z.looseObject({ handbook: z.string(), fresh: z.boolean() });

/**
 * Whether this run starts a fresh thread, and the handbook it runs under: a thread resumes the task's last agent run's,
 * under the handbook frozen when it began, until it has served THREAD_RUNS runs or the provider changed. A run whose
 * last box left no thread starts fresh. Read in the launch transaction.
 */
async function threadOf(tx: Tx, a: Pick<AttemptCtx, "ws" | "agent" | "task">, provider: string, handbook: string): Promise<{ fresh: boolean; handbook: string }> {
  const { rows } = await tx.query(
    `select spec, provider, volume, result->>'harnessSession' as harness_session from core.sandboxes
     where workspace_id = $1 and agent_id = $2 and task_id = $3 and kind = 'session' and spec->>'mode' = 'agent'
     order by created_at desc limit $4`,
    [a.ws, a.agent, a.task, THREAD_RUNS],
  );
  const runs = rows.map((r) => Thread.parse(r));
  const last = runs[0];
  // A reclaimed volume (reclaimVolumes) took the thread's files with it: the next run starts afresh.
  if (!last || last.provider !== provider || !last.harness_session || last.volume === null) return { fresh: true, handbook };
  // The runs since the thread began, the one that began it included.
  const began = runs.findIndex((r) => Frozen.safeParse(r.spec).data?.fresh === true);
  if (began < 0 || began + 1 >= THREAD_RUNS) return { fresh: true, handbook };
  const frozen = Frozen.safeParse(runs[began]?.spec).data?.handbook;
  return frozen === undefined ? { fresh: true, handbook } : { fresh: false, handbook: frozen };
}

export type AgentRuns = {
  /** Records the launch intent in one transaction: a retry or successor of the item finds the box its predecessor launched. */
  launch(a: AttemptCtx, ask: AgentRunAsk, step: string): Promise<{ id: SandboxId; deadline: string } | Refusal>;
  /** Asks a box still running past its deadline to stop; whether there is anything left to wait for. */
  late(a: AttemptCtx, id: SandboxId): Promise<boolean>;
  /** How the run ended, read once; a box that went unobserved past both waits is lost. */
  collect(a: AttemptCtx, id: SandboxId): Promise<AgentRunEnd | Refusal>;
  // How long past its deadline a box is waited on before it is asked to stop, and then before it is given up as lost.
  lateMs: number;
  stopWaitMs: number;
};

const Row = z.object({ state: z.string(), result: z.unknown().nullable(), stop_reason: z.string().nullable(), run_state: z.unknown().nullable(), envelope: z.string().nullable() });
const refOf = (a: AttemptCtx): AttemptRef => ({ ws: a.ws, agent: a.agent, task: a.task, attempt: a.attempt, fence: a.fence, authority: a.authority });

export function agentRuns(d: { store: Store; limits: LimitsOf; boxUrl: string; now(): Date; trueUp?: TrueUp }): AgentRuns {
  const { store } = d;
  const load = async (tx: Tx, ws: WorkspaceId, id: string, lock = false) => {
    const { rows } = await tx.query(`select state, result, stop_reason, run_state, envelope::text as envelope from core.sandboxes where workspace_id = $1 and id = $2${lock ? " for update" : ""}`, [ws, id]);
    return rows[0] ? Row.parse(rows[0]) : undefined;
  };
  return {
    lateMs: LATE_MS,
    stopWaitMs: STOP_WAIT_MS,
    async launch(a, ask, step) {
      const id = sandboxIdOf(a.item, step);
      return store.tx(async (tx) => {
        const had = await tx.query("select deadline_at from core.sandboxes where workspace_id = $1 and id = $2", [a.ws, id]);
        if (had.rowCount) return { id, deadline: z.date().parse(had.rows[0]?.deadline_at).toISOString() };
        if (!(await holds(tx, refOf(a)))) return refuse("stale_authority", "this attempt no longer holds the task");
        const limits = await d.limits(tx, a.ws);
        const volume = agentVolume(a.ws, a.agent, a.task);
        // Held until this commits, so a reclaim of the volume (reclaimVolumes) either finished first and the thread starts
        // fresh, or sees this box and leaves the volume.
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [volume]);
        const env = await reserveEnvelope(tx, { workItem: a.item, attempt: refOf(a), ...(ask.since ? { since: ask.since } : {}) }, step, envelopeUsd, limits);
        if ("kind" in env) return env;
        const thread = await threadOf(tx, a, ask.provider, ask.handbook);
        // A task already marked untrusted asks for no hosted search (the gateway would refuse its every call): ADR 0022.
        const untrusted = Boolean((await tx.query("select 1 from core.code_untrusted where workspace_id = $1 and task_id = $2", [a.ws, a.task])).rowCount);
        const deadline = new Date(d.now().getTime() + RUN_MIN * 60_000);
        // Built through the runner's own schema, so a spec the box would refuse fails here, loudly.
        const spec = AgentSessionSpec.parse({
          mode: "agent", sandbox: id, agent: ask.agentName, harness: "codex", model: ask.model, effort: ask.effort, models: [ask.model], skills: ask.skills,
          repos: ask.repos, web: ask.web && !untrusted, handbook: thread.handbook, fresh: thread.fresh, prompt: ask.prompt, fullPrompt: ask.fullPrompt, deadlineAt: deadline.toISOString(), kernelUrl: d.boxUrl,
        });
        await tx.query(
          `insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, wait, spec, envelope, untrusted, deadline_at, provider, volume)
           values ($1, $2, 'session', $3, $4, $5, $6, $7, $8, $9,
                   $13, $10, $11, $12)`,
          [a.ws, id, a.item, a.attempt, a.agent, a.task, `${a.origKey}:sandbox:${id}`, JSON.stringify(spec), env.id, deadline, ask.provider, volume, untrusted],
        );
        await append(tx, a.ws, { source: "core", sourceId: `sandbox.requested:${id}`, kind: "sandbox.requested", actor: { kind: "agent", agent: a.agent, attempt: a.attempt }, taskId: a.task, body: { sandbox: id, mode: "agent" } });
        await tx.query("select pg_notify('sandbox', $1)", [id]);
        return { id, deadline: deadline.toISOString() };
      });
    },
    async late(a, id) {
      return store.tx(async (tx) => {
        const row = await load(tx, a.ws, id, true);
        if (!row || row.state === "exited" || row.state === "collected") return false;
        await tx.query("update core.sandboxes set stop_reason = coalesce(stop_reason, 'deadline'), wait = $3, updated_at = now() where workspace_id = $1 and id = $2", [a.ws, id, `${a.origKey}:sandbox:${id}:late`]);
        await tx.query("select pg_notify('sandbox', $1)", [id]);
        return true;
      });
    },
    async collect(a, id) {
      return store.tx(async (tx): Promise<AgentRunEnd | Refusal> => {
        const row = await load(tx, a.ws, id, true);
        if (!row) return refuse("lost", "the run's record is gone");
        let exit: AgentRunEnd["exit"] = "lost";
        let final = "";
        let why: string | null = null;
        if (row.state === "exited" || row.state === "collected") {
          const r = SessionResult.partial().safeParse(row.result);
          const raw = z.looseObject({ exit: z.string(), why: z.string().optional() }).safeParse(row.result);
          const e = raw.data?.exit;
          exit = e === "done" || e === "timeout" || e === "stopped" || e === "harness_failed" ? e : "lost";
          final = r.data?.final ?? "";
          why = raw.data?.why ?? null;
        } else {
          // Unobserved past both waits: lost, and its spend settles here.
          await tx.query("update core.sandboxes set stop_reason = coalesce(stop_reason, 'deadline'), result = $3, ended_at = now() where workspace_id = $1 and id = $2", [a.ws, id, JSON.stringify({ exit: "lost", why: "unobserved", checkpoint: null })]);
          if (row.envelope) await closeEnvelope(tx, { ws: a.ws, id: row.envelope }, d.trueUp ? { trueUp: d.trueUp } : {});
          why = "unobserved";
        }
        await tx.query("update core.sandboxes set state = 'collected', updated_at = now() where workspace_id = $1 and id = $2", [a.ws, id]);
        await tx.query("select pg_notify('sandbox', $1)", [id]);
        return { exit, final, why, stopReason: row.stop_reason, runState: row.run_state };
      });
    },
  };
}


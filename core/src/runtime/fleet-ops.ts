// The Fleet Steward's operations (legacy kernel/src/fleet-ops.ts, `fleet_steward.fleet_operate`): one destructive `core` write the AI
// reviewer reads first, filed only by the fleet's settler (the agent of the module providing `fleet_ops`), checked at prepare and
// again right before it acts, since an approved write runs later. The ops core keeps:
//   stop_run <task>          the task's live run stops; the task stays open, with a note that wakes nobody
//   restart_service <name>   one of the modules' own services (a compose service), recreated by the updater under its lock
// A routine's or an agent's pause and resume are settings (`change_settings` / `change_authority`). A rollback is the updater's: a
// failed update goes back to the previous release by itself, and a healthy release is never downgraded (the core is forward-only).
import { z } from "zod";
import { AgentId, AttemptId, TaskId, refuse, type AttemptRef, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { holds } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { emit, notice, stop, type W, type WorkDeps } from "../work/index.ts";
import type { Executor, ToolCall, ToolPorts } from "../writes/index.ts";

export const FLEET_OPERATE = "fleet_operate";
/** The modules' own services, each by its compose name, through the updater: an updater from before these verbs answers `null`, and a
 * restart is refused with that reason. */
export type FleetHost = {
  services(): Promise<string[] | null>;
  restart(service: string): Promise<{ restarted: string } | { refused: string } | { unknown: string }>;
};
const OPS = ["stop_run", "restart_service"] as const;
// Legacy's argument limits, verbatim: a target is a name or an identifier, never a command; a reason is one line.
const Args = z.strictObject({
  op: z.enum(OPS),
  target: z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/),
  reason: z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u),
});
type Args = z.infer<typeof Args>;
// What the reviewer read: the op's sentence, and for a stop the runs live when it was filed (a run started since is not this write's).
const Prepared = Args.extend({ bound: z.strictObject({ agent: AgentId, sentence: z.string(), runs: z.array(z.string()).optional(), task: TaskId.optional() }) });

const DESCRIPTION =
  "The fleet's settler: one fleet operation, filed as a write the AI reviewer reads first (the result says when it ran). `op`: stop_run (`target` a task, such as T-12 or 12: its running run stops, the task stays open), restart_service (`target` one of the modules' own services by its compose name, such as monitoring-grafana: recreated under the updater's lock). A routine's or an agent's pause and resume are change_settings / change_authority. A rollback is the updater's: a failed update goes back to the previous release by itself, and a healthy release is never downgraded, so a bad release is fixed forward. `reason`: one line, why.";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["op", "target", "reason"],
  properties: {
    op: { type: "string", enum: [...OPS] },
    target: { type: "string", minLength: 1, maxLength: 100, pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]*$" },
    reason: { type: "string", minLength: 1, maxLength: 500 },
  },
};

/** Writes the tool's row for every workspace (idempotent, at each start), like the settings tools on connection `core`. */
export async function installFleetTools(tx: Tx): Promise<void> {
  await tx.query(
    `insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, fenced, review, sends)
     select w.id, 'core', $1, 'destructive', false, $2, $3, false, 'ai', $4 from core.workspaces w
     on conflict (workspace_id, connection, tool) do update set access = excluded.access, needs_owner = false, description = excluded.description,
       input_schema = excluded.input_schema, fenced = false, review = 'ai', sends = excluded.sends`,
    [FLEET_OPERATE, DESCRIPTION, JSON.stringify(SCHEMA), JSON.stringify({ none: "a fleet operation on this install; no message" })],
  );
}

const settlerName = async (tx: Tx, ws: WorkspaceId, agent: AgentId) =>
  z.string().optional().parse((await tx.query("select name from core.agents where workspace_id = $1 and id = $2 and settler and enabled", [ws, agent])).rows[0]?.name);
const NOT_SETTLER = refuse("not_the_settler", "only the fleet's settler (the Fleet Steward) operates the fleet this way");
// The task's live run: its assignee's (the run a stop ends).
const liveRuns = async (tx: Tx, ws: WorkspaceId, task: TaskId) =>
  (
    await tx.query(
      "select p.live_run from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id and t.assignee_agent_id = p.agent_id where p.workspace_id = $1 and p.task_id = $2 and p.live_run is not null",
      [ws, task],
    )
  ).rows.map((r) => z.string().parse(r.live_run));

// Each op's sentence from the live state, or a refusal (nothing to do is one too: legacy's `satisfied`, said to the settler).
async function stopCheck(tx: Tx, ws: WorkspaceId, target: string): Promise<{ sentence: string; runs: string[]; task: TaskId } | Refusal> {
  const n = /^(?:T-)?(\d{1,12})$/i.exec(target)?.[1];
  if (n === undefined) return refuse("bad_args", "a stop's target is a task, such as T-12 or 12");
  const t = (await tx.query("select id from core.tasks where workspace_id = $1 and number = $2", [ws, Number(n)])).rows[0];
  if (!t) return refuse("unknown_task", `no task T-${n}`);
  const task = TaskId.parse(t.id);
  const runs = await liveRuns(tx, ws, task);
  if (!runs.length) return refuse("nothing_to_do", `no run is going on task T-${n}`);
  return { sentence: `Stop the running run${runs.length === 1 ? "" : "s"} of task T-${n}, leaving it open.`, runs, task };
}
async function restartCheck(host: FleetHost | undefined, target: string): Promise<{ sentence: string } | Refusal> {
  if (!host) return refuse("not_wired", "this install has no updater to restart a service with");
  const services = await host.services();
  if (services === null) return refuse("not_supported", "this host's updater has no restart yet: it comes with the next update");
  if (!services.includes(target)) return refuse("unknown_service", `no module service ${target} (a compose service a module runs${services.length ? `: ${services.slice(0, 20).join(", ")}` : ""})`);
  return { sentence: `Restart service ${target} (recreated under the updater's lock).` };
}

export function fleetOps(d: { store: Store; work: () => WorkDeps | undefined; host?: FleetHost }) {
  const ports: Pick<ToolPorts, "prepare"> = {
    // The reviewer's card, from the live state: only the settler gets this far, and the runs a stop is bound to are the ones live now.
    async prepare(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }) {
      if (!ref) return refuse("not_allowed", "a fleet operation is the settler's call");
      const a = Args.safeParse(c.args);
      if (!a.success) return refuse("bad_args", `pass { op: ${OPS.join(" | ")}, target, reason }: ${a.error.issues[0]?.path.join(".") ?? ""} ${a.error.issues[0]?.message ?? ""}`.trim());
      if (!(await d.store.tx((tx) => settlerName(tx, ref.ws, ref.agent)))) return NOT_SETTLER;
      // The updater is asked outside the transaction: no lock waits on a socket.
      if (a.data.op === "restart_service") {
        const live = await restartCheck(d.host, a.data.target);
        return "kind" in live ? live : { args: { ...a.data, bound: { agent: ref.agent, sentence: live.sentence } } };
      }
      const target = a.data.target;
      const live = await d.store.tx((tx) => stopCheck(tx, ref.ws, target));
      return "kind" in live ? live : { args: { ...a.data, bound: { agent: ref.agent, sentence: live.sentence, runs: live.runs, task: live.task } } };
    },
  };

  const WriteRow = z.object({ workspace_id: z.string(), agent_id: AgentId.nullable(), attempt_id: z.string().nullable(), claimed_by: z.string().nullable() });
  const Claimant = z.object({ agent_id: AgentId, task_id: TaskId, fence: z.number(), authority: z.enum(["owner", "external"]) });
  // Checked again in the transaction that acts: the filer is still the settler, still holds its task and still holds the tool.
  async function claimant(tx: Tx, writeId: string): Promise<{ ws: WorkspaceId; agent: AgentId; attempt: AttemptId; name: string } | { failed: string }> {
    const row = WriteRow.parse((await tx.query("select workspace_id, agent_id, attempt_id, claimed_by from core.writes where id = $1", [writeId])).rows[0]);
    const ws = z.uuid().brand<"WorkspaceId">().parse(row.workspace_id);
    const attempt = row.claimed_by ?? row.attempt_id;
    const c = Claimant.safeParse(attempt ? (await tx.query("select agent_id, task_id, fence, authority from core.attempts where workspace_id = $1 and id = $2", [ws, attempt])).rows[0] : undefined);
    if (!attempt || !c.success) return { failed: "stale_authority: no attempt claims this write" };
    const ref: AttemptRef = { ws, agent: c.data.agent_id, task: c.data.task_id, attempt: AttemptId.parse(attempt), fence: c.data.fence, authority: c.data.authority };
    if (!(await holds(tx, ref))) return { failed: "stale_authority: the attempt no longer holds its task" };
    const g = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core' and tool = $3 for share", [ws, ref.agent, FLEET_OPERATE]);
    if (!g.rowCount) return { failed: `not_granted: the agent no longer holds core.${FLEET_OPERATE}` };
    const name = await settlerName(tx, ws, ref.agent);
    if (!name) return { failed: `${NOT_SETTLER.code}: ${NOT_SETTLER.why}` };
    return { ws, agent: ref.agent, attempt: ref.attempt, name };
  }
  // The op's proof: an event under the write's effect key, in the transaction that acted (a restart's, right after the updater answered).
  const done = (w: W, effectKey: string, body: Record<string, unknown>) => emit(w, "fleet.operated", { body, sourceId: `fleet_operate:${effectKey}` });

  const executor: Pick<Executor, "execute"> & { status(x: { ws: WorkspaceId; effectKey: string }): Promise<"delivered" | "failed" | "unknown" | undefined> } = {
    async execute(x) {
      const work = d.work();
      if (!work) return { outcome: "failed", error: "the kernel's engine is not up yet: file it again" };
      const p = Prepared.safeParse(x.args);
      if (!p.success) return { outcome: "failed", error: "bad_args: the write's arguments are not a prepared fleet operation" };
      const a = p.data;
      if (a.op === "stop_run") {
        return d.store.tx(async (tx) => {
          const who = await claimant(tx, x.writeId);
          if ("failed" in who) return { outcome: "failed" as const, error: who.failed };
          const w: W = { ...work, tx, ws: who.ws };
          const task = a.bound.task;
          if (!task) return { outcome: "failed" as const, error: "bad_args: a stop names its task" };
          // Bound to the runs on its card: a run that started since is never the one reviewed. [legacy fleet-ops stop_run]
          const now = await liveRuns(tx, who.ws, task);
          const reviewed = a.bound.runs ?? [];
          if (!now.some((r) => reviewed.includes(r))) {
            await done(w, x.effectKey, { op: a.op, target: a.target, stopped: 0 });
            return { outcome: "delivered" as const, result: { text: `Nothing stopped: the run${reviewed.length === 1 ? "" : "s"} reviewed no longer run${reviewed.length === 1 ? "s" : ""}; a run started since is not this write's.` } };
          }
          const by = { kind: "agent" as const, agent: who.agent, attempt: who.attempt };
          // `only`: stop() compares the run it reads under the pending row's lock with the reviewed ones.
          const r = await stop(w, task, by, `stopped by ${who.name}`, reviewed);
          if (typeof r === "object") return { outcome: "failed" as const, error: `${r.code}: ${r.why}` };
          if (r) await notice(w, task, { body: `**Stopped by ${who.name}:** ${a.reason.slice(0, 300)}. The task stays open.`, by, effectKey: `fleet_operate:note:${x.effectKey}` });
          await done(w, x.effectKey, { op: a.op, target: a.target, stopped: r ? 1 : 0 });
          return { outcome: "delivered" as const, result: { text: r ? `Stopped the run on ${a.target}; the task stays open.` : "Nothing stopped: the run reviewed no longer runs; a run started since is not this write's." } };
        });
      }
      const who = await d.store.tx((tx) => claimant(tx, x.writeId));
      if ("failed" in who) return { outcome: "failed", error: who.failed };
      if (!d.host) return { outcome: "failed", error: "not_wired: this install has no updater to restart a service with" };
      const r = await d.host.restart(a.target);
      if ("refused" in r) return { outcome: "failed", error: `Not restarted: ${r.refused}` };
      if ("unknown" in r) return { outcome: "unknown", why: r.unknown };
      await d.store.tx((tx) => done({ ...work, tx, ws: who.ws }, x.effectKey, { op: a.op, target: a.target }));
      return { outcome: "delivered", result: { text: `Restarted service ${a.target}.` } };
    },
    // The event under the effect key is the proof. Without it a stop did not run (it acts and records in one transaction), but a restart
    // may have: the updater may have recreated the service before the kernel recorded it. Undefined: not a fleet operation.
    async status(x): Promise<"delivered" | "failed" | "unknown" | undefined> {
      const wrote = await d.store.pool.query("select args->>'op' as op from core.writes where workspace_id = $1 and effect_key = $2 and connection = 'core' and tool = $3", [x.ws, x.effectKey, FLEET_OPERATE]);
      if (!wrote.rowCount) return undefined;
      const { rowCount } = await d.store.pool.query("select 1 from events.log where workspace_id = $1 and source = 'core' and source_id = $2", [x.ws, `fleet_operate:${x.effectKey}`]);
      return rowCount ? "delivered" : wrote.rows[0]?.op === "restart_service" ? "unknown" : "failed";
    },
  };
  return { ports, executor };
}

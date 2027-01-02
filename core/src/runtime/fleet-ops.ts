// The Fleet Steward's operations (`fleet_steward.fleet_operate`): one destructive `core` write the AI
// reviewer reads first, filed only by the fleet's settler (the agent of the module providing `fleet_ops`), checked at prepare and
// again right before it acts, since an approved write runs later. The ops core keeps:
//   stop_run <task>                       the task's live run stops; the task stays open, with a note that wakes nobody
//   restart_service <name>                a service this host can restart (a module's own or a core service such as postgres), recreated
//                                         by the updater under its lock
//   pause_source <source> <account>       the account's `paused_until` (the runner's own pause), for a required expiry of at most a day
//   resume_source <source> <account>      clears that pause
//   replay_events <subscription>          delivers a module subscription's set-aside (poisoned) events again, or drains the
//                                         connections the router holds, in their original order
//   resync_events <subscription>          starts a subscription that stopped behind a retention gap again, past what was removed
//   resync_source <source> <account> <scope>  re-reads the scope's uncovered range, or rebuilds an empty one silently from its live cursor
// A routine's or an agent's pause and resume are settings (`change_settings` / `change_authority`). A rollback is the updater's: a
// failed update goes back to the previous release by itself, and a healthy release is never downgraded (the core is forward-only).
import type { ToolRow } from "../tool-rows/index.ts";
import { z } from "zod";
import { Actor, AgentId, AttemptId, TaskId, refuse, type AttemptRef, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { lockHead } from "../events/index.ts";
import { bulkIngestOn, loadScope, scopeAbsentRefusal, type SourcesDeps } from "../sources/index.ts";
import { emit, notice, resync, stop, type W, type WorkDeps } from "../work/index.ts";
import type { Executor, ToolCall, ToolPorts } from "../writes/index.ts";
import { claimedWrite } from "./claimed-write.ts";

export const FLEET_OPERATE = "fleet_operate";
/** The services this host can restart, each by its compose name, through the updater: an updater from before these verbs answers `null`,
 * and a restart is refused with that reason. */
export type FleetHost = {
  services(): Promise<string[] | null>;
  restart(service: string): Promise<{ restarted: string } | { refused: string } | { unknown: string }>;
};
const OPS = ["stop_run", "restart_service", "pause_source", "resume_source", "replay_events", "resync_events", "resync_source"] as const;
/** Most set-aside events one replay op delivers again (oldest first); the rest wait for the next op. */
const REPLAY_MAX = 200;
const DAY_MS = 24 * 60 * 60_000;
// Argument limits: a target is a name or an identifier, never a command; a reason is one line.
const Target = z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const Reason = z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u);
// A source, account or scope name: real source names carry "/" and ":" (`default/feed:0xpolygon`), so only control characters are out.
const Name = z.string().min(1).max(200).regex(/^[^\p{Cc}]+$/u);
const Expiry = z.iso.datetime({ offset: true });
const Stop = z.strictObject({ op: z.literal("stop_run"), target: Target, reason: Reason });
const Restart = z.strictObject({ op: z.literal("restart_service"), target: Target, reason: Reason });
const Pause = z.strictObject({ op: z.literal("pause_source"), source: Name, account: Name, scope: Name.optional(), expiry: Expiry, reason: Reason });
const Resume = z.strictObject({ op: z.literal("resume_source"), source: Name, account: Name, scope: Name.optional(), reason: Reason });
// A subscription's id, or the `subscription:<id>` subject `fleet_status` `dead_events` names it by.
const Sub = z.string().regex(/^(?:subscription:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const Replay = z.strictObject({ op: z.literal("replay_events"), subscription: Sub, reason: Reason });
const ResyncEvents = z.strictObject({ op: z.literal("resync_events"), subscription: Sub, reason: Reason });
const Resync = z.strictObject({ op: z.literal("resync_source"), source: Name, account: Name, scope: Name, reason: Reason });
const Args = z.discriminatedUnion("op", [Stop, Restart, Pause, Resume, Replay, ResyncEvents, Resync]);
type Args = z.infer<typeof Args>;
// What the reviewer read: the op's sentence, and for a stop the runs live when it was filed (a run started since is not this write's).
const Bound = z.strictObject({ agent: AgentId, sentence: z.string(), runs: z.array(z.string()).optional(), task: TaskId.optional(), positions: z.array(z.string()).optional() });
const Prepared = z.discriminatedUnion("op", [Stop.extend({ bound: Bound }), Restart.extend({ bound: Bound }), Pause.extend({ bound: Bound }), Resume.extend({ bound: Bound }), Replay.extend({ bound: Bound }), ResyncEvents.extend({ bound: Bound }), Resync.extend({ bound: Bound })]);

const DESCRIPTION =
  "The fleet's settler: one fleet operation, filed as a write the AI reviewer reads first (the result says when it ran). `op`: stop_run (`target` a task, such as T-12 or 12: its running run stops, the task stays open), restart_service (`target` a service this host can restart, such as monitoring-grafana or postgres, by its compose name: recreated under the updater's lock), pause_source (`source` and `account` of a source account, an optional `scope` named for context only, and `expiry` an ISO 8601 instant after now and at most 24 hours after it: the whole account pauses, so none of its scopes starts a pass before it), resume_source (`source` and `account`, optionally `scope` for context only: clears the account's pause for every scope). replay_events (`subscription`, the id or the `subscription:<id>` subject of a `dead_events` row: delivers that module subscription's set-aside events again, oldest first up to 200; for the router's row (reader `router`, outcome withheld) it drains each held connection's withheld events in their original order; use it once the fix for what failed them is live, since an event that fails again stays set aside). resync_events (`subscription`, the id of a `feed_lag` or `routine_lag` row in state `behind`: it stopped because retention removed events it had not read, and starts again past them; an agent's routine is told the range it missed). resync_source (`source`, `account` and `scope` of one source scope: re-reads the range it does not cover yet when it has one, else rebuilds it silently from its live cursor, restoring bulk ingest for the connection where the source walks history; use it once the fix for what emptied or skipped the scope is live). A routine's or an agent's pause and resume are change_settings / change_authority. A rollback is the updater's: a failed update goes back to the previous release by itself, and a healthy release is never downgraded, so a bad release is fixed forward. `reason`: one line, why.";
// One `oneOf` branch per op, each listing every field that op takes: a typed client compiles a branch into a signature, so a
// field only in the top-level `properties` is dropped there. The handler still re-checks the same args with `Args`.
const FIELDS = {
  target: { type: "string", minLength: 1, maxLength: 100, pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]*$" },
  source: { type: "string", minLength: 1, maxLength: 200 },
  account: { type: "string", minLength: 1, maxLength: 200 },
  scope: { type: "string", minLength: 1, maxLength: 200 },
  expiry: { type: "string", format: "date-time" },
  subscription: { type: "string", minLength: 1, maxLength: 100 },
  reason: { type: "string", minLength: 1, maxLength: 500 },
} as const;
const variant = (op: string, properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  additionalProperties: false,
  properties: { op: { type: "string", enum: [op] }, ...properties },
  required: ["op", ...required],
});
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["op", "reason"],
  properties: { op: { type: "string", enum: [...OPS] }, ...FIELDS },
  oneOf: [
    variant("stop_run", { target: FIELDS.target, reason: FIELDS.reason }, ["target", "reason"]),
    variant("restart_service", { target: FIELDS.target, reason: FIELDS.reason }, ["target", "reason"]),
    variant("pause_source", { source: FIELDS.source, account: FIELDS.account, scope: FIELDS.scope, expiry: FIELDS.expiry, reason: FIELDS.reason }, ["source", "account", "expiry", "reason"]),
    variant("resume_source", { source: FIELDS.source, account: FIELDS.account, scope: FIELDS.scope, reason: FIELDS.reason }, ["source", "account", "reason"]),
    variant("replay_events", { subscription: FIELDS.subscription, reason: FIELDS.reason }, ["subscription", "reason"]),
    variant("resync_events", { subscription: FIELDS.subscription, reason: FIELDS.reason }, ["subscription", "reason"]),
    variant("resync_source", { source: FIELDS.source, account: FIELDS.account, scope: FIELDS.scope, reason: FIELDS.reason }, ["source", "account", "scope", "reason"]),
  ],
};

/** The tool's row for every workspace (written at each start), like the settings tools on connection `core`. */
export const fleetToolRow = (): ToolRow => ({ connection: "core", tool: FLEET_OPERATE, access: "destructive", needsOwner: false, description: DESCRIPTION, schema: SCHEMA, fenced: false, review: "ai", sends: { none: "a fleet operation on this install; no message" } });

const settlerName = async (tx: Tx, ws: WorkspaceId, agent: AgentId) =>
  z.string().optional().parse((await tx.query("select name from core.agents where workspace_id = $1 and id = $2 and settler and enabled", [ws, agent])).rows[0]?.name);
const NOT_SETTLER = refuse("not_the_settler", "only the fleet's settler (the Fleet Steward) operates the fleet this way");
// A set-aside row still open within retention: what the card's position names and the replay may deliver again.
// A withheld event's replay copies from its snapshot, so retention does not end it.
const openPoison = async (tx: Tx, ws: WorkspaceId, sub: string, pos: string): Promise<boolean> =>
  ((await tx.query("select 1 from core.dispositions where workspace_id = $1 and subject = $2 and position = $3 and resolved_at is null and (outcome = 'withheld' or (outcome = 'poison' and position > coalesce((select h.pruned_through from events.heads h where h.workspace_id = $1), 0)))", [ws, `subscription:${sub}`, pos])).rowCount ?? 0) > 0;
// `claimant`'s `code: why` text back as a refusal, for the rechecks the replay answers.
const refusalOf = (failed: string): Refusal => {
  const at = failed.indexOf(": ");
  return at === -1 ? refuse(failed, failed) : refuse(failed.slice(0, at), failed.slice(at + 2));
};
// The task's live run: its assignee's (the run a stop ends).
const liveRuns = async (tx: Tx, ws: WorkspaceId, task: TaskId) =>
  (
    await tx.query(
      "select p.live_run from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id and t.assignee_agent_id = p.agent_id where p.workspace_id = $1 and p.task_id = $2 and p.live_run is not null",
      [ws, task],
    )
  ).rows.map((r) => z.string().parse(r.live_run));

// Each op's sentence from the live state, or a refusal (nothing to do is one too, said to the settler).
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
  if (!services.includes(target)) return refuse("unknown_service", `no service ${target} (a service this host can restart${services.length ? `: ${services.slice(0, 20).join(", ")}` : ""})`);
  return { sentence: `Restart service ${target} (recreated under the updater's lock).` };
}

// A module subscription's set-aside events that can still be delivered again: unresolved poison rows within retention ; for the router's subscription, the oldest withheld event of each connection it holds
// (its replay drains that connection in order). An agent's or a routine's are not this op's.
const PoisonRow = z.object({ module: z.string(), handler: z.string(), position: z.coerce.bigint(), why: z.string() });
async function poisoned(tx: Tx, ws: WorkspaceId, sub: string) {
  const owner = await tx.query("select owner_kind from core.subscriptions where workspace_id = $1 and id = $2 and owner_kind in ('module', 'router')", [ws, sub]);
  if (!owner.rowCount) return undefined;
  if (owner.rows[0]?.owner_kind === "router") {
    const held = await tx.query(
      `select * from (
         select distinct on (coalesce(d.detail->>'queue', d.position::text)) 'router' as module, coalesce(d.detail->>'queue', 'no connection') as handler, d.position::text as position, left(d.why, 300) as why
         from core.dispositions d where d.workspace_id = $1 and d.subject = $2 and d.outcome = 'withheld' and d.resolved_at is null and d.position is not null
         order by coalesce(d.detail->>'queue', d.position::text), d.position
       ) x order by position::bigint limit ${REPLAY_MAX + 1}`,
      [ws, `subscription:${sub}`],
    );
    return held.rows.map((r) => PoisonRow.parse(r));
  }
  const rows = await tx.query(
    `select s.module, s.handler, d.position::text as position, left(d.why, 300) as why
     from core.dispositions d join core.subscriptions s on s.workspace_id = d.workspace_id and d.subject = 'subscription:' || s.id::text
     where d.workspace_id = $1 and s.id = $2 and d.outcome = 'poison' and d.resolved_at is null and d.position is not null
       and d.position > coalesce((select h.pruned_through from events.heads h where h.workspace_id = d.workspace_id), 0)
     order by d.position limit ${REPLAY_MAX + 1}`,
    [ws, sub],
  );
  return rows.rows.map((r) => PoisonRow.parse(r));
}
async function replayCheck(tx: Tx, ws: WorkspaceId, subject: string): Promise<{ sentence: string; subscription: string; positions: string[] } | Refusal> {
  const sub = subject.replace(/^subscription:/i, "").toLowerCase();
  const rows = await poisoned(tx, ws, sub);
  if (!rows) return refuse("unknown_subscription", "no module or router subscription with that id (a set-aside event of an agent's subscription is not replayed this way)");
  const first = rows[0];
  if (!first) return refuse("nothing_to_do", "that subscription has no set-aside events left to replay");
  if (first.module === "router") {
    const n = Math.min(rows.length, REPLAY_MAX);
    const held = rows.slice(0, n).map((r) => r.handler).join(", ");
    return { subscription: sub, positions: rows.slice(0, n).map((r) => r.position.toString()), sentence: `Drain the router's withheld events of ${n} held connection${n === 1 ? "" : "s"} (${held}): each connection's events are copied and routed again in their original order; an event that fails again keeps its connection held. What withheld the oldest: ${first.why}` };
  }
  const n = Math.min(rows.length, REPLAY_MAX);
  // `poisoned` reads oldest first: the newest failure in the batch is its last row, never the first's.
  const newest = rows[n - 1] ?? first;
  const more = rows.length > REPLAY_MAX ? " (the oldest 200; the rest wait for the next op)" : "";
  return { subscription: sub, positions: rows.slice(0, REPLAY_MAX).map((r) => r.position.toString()), sentence: `Deliver ${n} set-aside event${n === 1 ? "" : "s"} of ${first.module}.${first.handler} again${more}; an event that fails again stays set aside. What failed the newest: ${newest.why}` };
}

/** A subscription stopped behind a retention gap, by what reads it. */
async function behindCheck(tx: Tx, ws: WorkspaceId, subject: string): Promise<{ sentence: string; subscription: string } | Refusal> {
  const sub = subject.replace(/^subscription:/i, "").toLowerCase();
  const { rows } = await tx.query("select coalesce(module || '.' || handler, routine, 'an agent') as reader from core.subscriptions where workspace_id = $1 and id = $2 and state = 'behind'", [ws, sub]);
  if (!rows[0]) return refuse("nothing_to_do", "no subscription with that id is stopped behind a gap");
  return { subscription: sub, sentence: `Start the subscription of ${String(rows[0].reader)} again: it stopped because retention removed events it had not read, which stay unread.` };
}

const AccountRow = z.object({ pause_end: z.date().nullable(), limit_end: z.date().nullable() });
const accountRow = (tx: Tx, ws: WorkspaceId, key: { source: string; account: string }, o: { lock?: boolean } = {}) =>
  tx.query(`select paused_until as pause_end, limited_until as limit_end from core.source_accounts where workspace_id = $1 and source = $2 and account = $3${o.lock ? " for no key update" : ""}`, [ws, key.source, key.account]).then((r) => AccountRow.safeParse(r.rows[0]));
const accountName = (a: { source: string; account: string }) => `${a.source}/${a.account}`;
const place = (a: { source: string; account: string; scope?: string | undefined }) => `${accountName(a)}${a.scope ? ` (scope ${a.scope})` : ""}`;

// The account is the row `paused_until` lives on; `scope`, when named, must be one of its scopes and is context only: the
// pause and the resume cover every scope, and the reviewer's card says so.
async function sourceCheck(tx: Tx, ws: WorkspaceId, a: { op: "pause_source"; source: string; account: string; scope?: string | undefined; expiry: string } | { op: "resume_source"; source: string; account: string; scope?: string | undefined }, now: Date): Promise<{ sentence: string } | Refusal> {
  const acct = await accountRow(tx, ws, a);
  if (!acct.success) return refuse("unknown_account", `no source account ${a.source}/${a.account} on this install`);
  if (a.scope !== undefined) {
    const { rowCount } = await tx.query("select 1 from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = $4", [ws, a.source, a.account, a.scope]);
    if (!rowCount) return refuse("unknown_scope", `no scope ${a.scope} of source account ${a.source}/${a.account}`);
  }
  if (a.op === "resume_source") {
    const endsAt = acct.data.pause_end;
    if (!endsAt || endsAt.getTime() <= now.getTime()) return refuse("nothing_to_do", `${place(a)} is not paused`);
    const reach = a.scope === undefined ? "" : `, for every scope (not only ${a.scope})`;
    return { sentence: `Resume ${accountName(a)}: clear the account's pause (paused until ${endsAt.toISOString()})${reach}.` };
  }
  const endsAt = new Date(a.expiry);
  if (acct.data.pause_end && acct.data.pause_end.getTime() >= endsAt.getTime()) {
    return refuse("nothing_to_do", `${place(a)} is already paused until ${acct.data.pause_end.toISOString()}, at or beyond ${endsAt.toISOString()}`);
  }
  const reach = a.scope === undefined ? "" : `, not only ${a.scope}`;
  return { sentence: `Pause ${accountName(a)} until ${endsAt.toISOString()}: the whole account pauses${reach}, so none of its scopes starts a pass before then.` };
}

export function fleetOps(d: { store: Store; work: () => WorkDeps | undefined; now: () => Date; host?: FleetHost; owe?: (tx: Tx, ws: WorkspaceId, source: string, account: string) => Promise<void>; sources?: () => SourcesDeps | undefined; resync?: (ws: WorkspaceId, source: string, account: string, scope: string, claim: (tx: Tx) => Promise<void | Refusal>) => Promise<void | Refusal>; replay?: (ws: WorkspaceId, subscription: string, position: bigint, ...rest: [by: Actor, still?: (tx?: Tx) => Promise<void | Refusal>]) => Promise<void | Refusal> }) {
  const ports: Pick<ToolPorts, "prepare"> = {
    // The reviewer's card, from the live state: only the settler gets this far, and the runs a stop is bound to are the ones live now.
    async prepare(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }) {
      if (!ref) return refuse("not_allowed", "a fleet operation is the settler's call");
      const a = Args.safeParse(c.args);
      if (!a.success) return refuse("bad_args", `pass { op: ${OPS.join(" | ")}, reason } with target (stop_run, restart_service), source, account and expiry for a pause, or source, account and scope for a resync: ${a.error.issues[0]?.path.join(".") ?? ""} ${a.error.issues[0]?.message ?? ""}`.trim());
      if (!(await d.store.tx((tx) => settlerName(tx, ref.ws, ref.agent)))) return NOT_SETTLER;
      const data = a.data;
      // The updater is asked outside the transaction: no lock waits on a socket.
      if (data.op === "restart_service") {
        const live = await restartCheck(d.host, data.target);
        return "kind" in live ? live : { args: { ...data, bound: { agent: ref.agent, sentence: live.sentence } } };
      }
      if (data.op === "pause_source") {
        const now = d.now();
        const endsAt = new Date(data.expiry);
        if (endsAt.getTime() <= now.getTime()) return refuse("bad_args", "a pause's expiry must be after now");
        if (endsAt.getTime() > now.getTime() + DAY_MS) return refuse("bad_args", "a pause lasts at most 24 hours: pass an expiry no more than 24 hours after now");
        const live = await d.store.tx((tx) => sourceCheck(tx, ref.ws, data, now));
        return "kind" in live ? live : { args: { ...data, bound: { agent: ref.agent, sentence: live.sentence } } };
      }
      if (data.op === "resume_source") {
        const live = await d.store.tx((tx) => sourceCheck(tx, ref.ws, data, d.now()));
        return "kind" in live ? live : { args: { ...data, bound: { agent: ref.agent, sentence: live.sentence } } };
      }
      if (data.op === "replay_events") {
        const live = await d.store.tx((tx) => replayCheck(tx, ref.ws, data.subscription));
        return "kind" in live ? live : { args: { ...data, subscription: live.subscription, bound: { agent: ref.agent, sentence: live.sentence, positions: live.positions } } };
      }
      if (data.op === "resync_events") {
        const live = await d.store.tx((tx) => behindCheck(tx, ref.ws, data.subscription));
        return "kind" in live ? live : { args: { ...data, subscription: live.subscription, bound: { agent: ref.agent, sentence: live.sentence } } };
      }
      if (data.op === "resync_source") {
        const deps = d.sources?.();
        if (!deps) return refuse("not_wired", "the source runner is not up yet: file it again");
        const src = deps.source(data.source);
        if (!src) return refuse("unknown_source", `source ${data.source} is not loaded`);
        const connected = await d.store.pool.query("select 1 from core.source_accounts where workspace_id = $1 and source = $2 and account = $3 and live and disconnected_at is null", [ref.ws, data.source, data.account]);
        if (!connected.rowCount) return refuse("not_live", "the account is not live or was disconnected");
        const live = await d.store.tx((tx) => loadScope(tx, ref.ws, data, { lock: false }));
        // No vendor listing here: the executor reconciles the account's scopes, so a scope its current settings declare
        // (feature-required even with bulk off, or bulk coverage) is created; the sentence names the stored cause if it is
        // still absent, from the bulk switch alone.
        const sentence = live
          ? `Resync source ${place(data)}: re-read its uncovered range if it has one, else rebuild it silently from its live cursor, restoring bulk ingest for the connection where the source walks history.`
          : `Resync source ${place(data)}: reconcile the source's scopes under its current settings (creating and re-baselining this scope if declared). If it stays absent: ${scopeAbsentRefusal(src, data.account, data.scope, await bulkIngestOn({ store: d.store }, ref.ws, src.connection)).why}`;
        return { args: { ...data, bound: { agent: ref.agent, sentence } } };
      }
      const target = data.target;
      const live = await d.store.tx((tx) => stopCheck(tx, ref.ws, target));
      return "kind" in live ? live : { args: { ...data, bound: { agent: ref.agent, sentence: live.sentence, runs: live.runs, task: live.task } } };
    },
  };

  // Checked again in the transaction that acts: the filer is still the settler, still holds its task and still holds the tool.
  async function claimant(tx: Tx, writeId: string): Promise<{ ws: WorkspaceId; agent: AgentId; attempt: AttemptId; name: string } | { failed: string }> {
    const who = await claimedWrite(tx, writeId, FLEET_OPERATE);
    if ("failed" in who) return who;
    const name = await settlerName(tx, who.ws, who.agent);
    if (!name) return { failed: `${NOT_SETTLER.code}: ${NOT_SETTLER.why}` };
    return { ...who, name };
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
          // Bound to the runs on its card: a run that started since is never the one reviewed.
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
      if (a.op === "pause_source" || a.op === "resume_source") {
        return d.store.tx(async (tx) => {
          const who = await claimant(tx, x.writeId);
          if ("failed" in who) return { outcome: "failed" as const, error: who.failed };
          const w: W = { ...work, tx, ws: who.ws };
          const target = place(a);
          // The event head before the account, the order a page takes them in (the pause owes its scopes and both append).
          await lockHead(tx, who.ws);
          // Re-read inside the acting transaction: the runner's own row decides whether there is still a pause to take or clear.
          // Locked: the comparison and the update must not race a pass's longer Retry-After into the same field.
          const acct = await accountRow(tx, who.ws, a, { lock: true });
          if (!acct.success) return { outcome: "failed" as const, error: `unknown_account: no source account ${a.source}/${a.account}` };
          const pauseEnd = acct.data.pause_end;
          if (a.op === "pause_source") {
            const endsAt = new Date(a.expiry);
            // A pause can wait in review past its own expiry: writing it then would report a containment the scheduler
            // already treats as over. Say nothing was paused instead.
            if (endsAt.getTime() <= d.now().getTime()) {
              await done(w, x.effectKey, { op: a.op, target, expiry: a.expiry });
              return { outcome: "delivered" as const, result: { text: `Nothing paused: the pause until ${endsAt.toISOString()} expired before this write ran.` } };
            }
            if (pauseEnd && pauseEnd.getTime() >= endsAt.getTime()) {
              await done(w, x.effectKey, { op: a.op, target, expiry: a.expiry });
              return { outcome: "delivered" as const, result: { text: `Nothing paused: ${target} already pauses until ${pauseEnd.toISOString()}, at or beyond ${endsAt.toISOString()}.` } };
            }
            await tx.query("update core.source_accounts set paused_until = $4 where workspace_id = $1 and source = $2 and account = $3", [who.ws, a.source, a.account, endsAt]);
            // What the pause leaves unread is owed from each scope's coverage: the walk reads it back once the pause ends.
            await d.owe?.(tx, who.ws, a.source, a.account);
            await done(w, x.effectKey, { op: a.op, target, expiry: a.expiry });
            const reach = a.scope === undefined ? "" : `, not only ${a.scope}`;
            return { outcome: "delivered" as const, result: { text: `Paused ${accountName(a)} until ${endsAt.toISOString()}: the whole account pauses${reach}, so none of its scopes starts a pass before then.` } };
          }
          const now = d.now();
          if (!pauseEnd || pauseEnd.getTime() <= now.getTime()) {
            await done(w, x.effectKey, { op: a.op, target, expiry: null });
            return { outcome: "delivered" as const, result: { text: `Nothing resumed: ${target} is not paused.` } };
          }
          // The operator pause shares paused_until with the runner's own waits: a vendor rate limit records its end in
          // limited_until, so clearing the field to null would lift a vendor wait the pause merely covered. Keep it when
          // it is still ahead; that is the runner's own row state, never reset or shortened here.
          const vendorEnd = acct.data.limit_end && acct.data.limit_end.getTime() > now.getTime() ? acct.data.limit_end : null;
          await tx.query("update core.source_accounts set paused_until = $4 where workspace_id = $1 and source = $2 and account = $3", [who.ws, a.source, a.account, vendorEnd]);
          // A pass that met a vendor limit while this pause held recorded the pause's end as its scope's next_at (the
          // account pause is the later bound). Release exactly those deferrals to the moment passes may start again: the
          // vendor's end when it still holds, otherwise now. A later next_at is a wait the pause did not create, so it stays.
          await tx.query("update core.source_scopes set next_at = $5 where workspace_id = $1 and source = $2 and account = $3 and next_at = $4", [who.ws, a.source, a.account, pauseEnd, vendorEnd ?? now]);
          await done(w, x.effectKey, { op: a.op, target, expiry: null });
          // The vendor's wait can reach or pass the pause's end (an operator pause it subsumed, or one that never existed):
          // then clearing the pause starts no pass sooner, and the reply says that rather than claiming a clear.
          const text = vendorEnd && vendorEnd.getTime() >= pauseEnd.getTime()
            ? `Nothing resumed: the vendor's rate-limit wait holds ${accountName(a)} until ${vendorEnd.toISOString()}, at or beyond the pause's end; clearing the pause starts no pass sooner.`
            : vendorEnd
            ? `Resumed ${accountName(a)}: the account's operator pause is cleared for every scope, and the vendor's rate-limit wait still holds its passes until ${vendorEnd.toISOString()}.`
            : `Resumed ${accountName(a)}: the account's pause is cleared, and its scopes are eligible again at their next_at.`;
          return { outcome: "delivered" as const, result: { text } };
        });
      }
      if (a.op === "replay_events") {
        const who = await d.store.tx((tx) => claimant(tx, x.writeId));
        if ("failed" in who) return { outcome: "failed", error: who.failed };
        if (!d.replay) return { outcome: "failed", error: "not_wired: the kernel's consumer is not up yet: file it again" };
        // Only the positions the reviewer's card named, each checked again right before it is delivered: still set aside (a Board
        // replay or an earlier op may have settled it) and the filer still the settler holding its task and the tool.
        const by: Actor = { kind: "agent", agent: who.agent, attempt: who.attempt };
        let delivered = 0;
        let refused: string | undefined;
        for (const pos of a.bound.positions ?? []) {
          const ok = await d.store.tx(async (tx) => {
            const still = await claimant(tx, x.writeId);
            if ("failed" in still) return still.failed;
            const open = await openPoison(tx, who.ws, a.subscription, pos);
            return open ? undefined : "settled";
          });
          if (ok === "settled") continue;
          if (ok) {
            refused ??= ok;
            break;
          }
          // The replay may wait for the module's busy lane: recheck the filer's authority where delivery acts, not only here.
          const res = await d.replay(who.ws, a.subscription, BigInt(pos), by, async (tx) => {
            const held = tx ? await claimant(tx, x.writeId) : await d.store.tx((one) => claimant(one, x.writeId));
            return "failed" in held ? refusalOf(held.failed) : undefined;
          });
          if (res) refused ??= `${res.code}: ${res.why}`;
          else delivered++;
        }
        if (!delivered && refused) return { outcome: "failed", error: `Nothing replayed: ${refused}` };
        await d.store.tx((tx) => done({ ...work, tx, ws: who.ws }, x.effectKey, { op: a.op, target: a.subscription, delivered }));
        return { outcome: "delivered", result: { text: `Replayed ${delivered} set-aside event${delivered === 1 ? "" : "s"}${refused ? `; the rest stayed set aside (${refused})` : ""}.` } };
      }
      if (a.op === "resync_events") {
        return d.store.tx(async (tx) => {
          const who = await claimant(tx, x.writeId);
          if ("failed" in who) return { outcome: "failed" as const, error: who.failed };
          const w: W = { ...work, tx, ws: who.ws };
          const r = await resync(w, a.subscription, { kind: "agent", agent: who.agent, attempt: who.attempt });
          if (r) return { outcome: "failed" as const, error: `${r.code}: ${r.why}` };
          await done(w, x.effectKey, { op: a.op, target: a.subscription });
          return { outcome: "delivered" as const, result: { text: "The subscription reads again, past the events retention removed." } };
        });
      }
      if (a.op === "resync_source") {
        const who = await d.store.tx((tx) => claimant(tx, x.writeId));
        if ("failed" in who) return { outcome: "failed", error: who.failed };
        if (!d.resync) return { outcome: "failed", error: "not_wired: the source runner is not up yet: file it again" };
        // The vendor calls run outside a transaction, as the Board route commits its owner check before sources.resync.
        const r = await d.resync(who.ws, a.source, a.account, a.scope, async (tx) => {
          const held = await claimant(tx, x.writeId);
          return "failed" in held ? refusalOf(held.failed) : undefined;
        });
        if (r) return { outcome: "failed", error: `${r.code}: ${r.why}` };
        await d.store.tx((tx) => done({ ...work, tx, ws: who.ws }, x.effectKey, { op: a.op, target: place(a) }));
        return { outcome: "delivered", result: { text: `Resynced ${place(a)}: its authorization wait is cleared, or its uncovered range is owed and read back, or it rebuilds silently from its live cursor.` } };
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
      // A restart, a replay or a resync may have acted before the kernel recorded it (a replay commits the handler's effects on its own).
      return rowCount ? "delivered" : wrote.rows[0]?.op === "restart_service" || wrote.rows[0]?.op === "replay_events" || wrote.rows[0]?.op === "resync_source" ? "unknown" : "failed";
    },
  };
  return { ports, executor };
}

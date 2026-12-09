import { randomUUID } from "node:crypto";
import { writeDigest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { waitName } from "../engine/index.ts";
import { NOTICE_KINDS, recordNotice } from "../events/index.ts";
import { AgentId, TaskId, UserId, WriteId, type Actor, type Authority, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { createTask, enqueue, remind, wake, type W, type WorkDeps } from "../work/index.ts";
import type { ImportedWrite, PreparedWrite } from "../writes/index.ts";
import { approvalCarries, decidedByOwner, decodeRecord, historyState, isKernelRecord, mappedKind, spendCutoff, toolArgs } from "./decide.ts";
import { KIND, listed, mapped } from "./idmap.ts";
import { WRITE_MAPS } from "./map.ts";
import { legacyTime, openSqlite, type Sqlite } from "./legacy.ts";
import type { Counts, StepCtx } from "./step.ts";

// Unfinished effects and owed work (plan Task 6). Every legacy row in the state table becomes a `cutover.obligations` row and
// its new-core counterpart, once by its durable key. History never acts: nothing here sends, and nothing runs before
// reopen. A write the owner was asked about stays the owner's decision; an approval carries only to the exact request it
// approved; a write that may have been sent is `unknown` and is never sent again.

const KERNEL = "data/kernel/kernel.db";
const BOARD = "data/board/board.sqlite";
const LANES = ["data/modules/chat-lane/lane/lane.sqlite", "data/modules/owner-channel/slack-live/lane.sqlite"] as const;
// Legacy filed a record for a week: decided within it or not at all.
const TTL_MS = 7 * 86_400_000;
const REMINDER = "This is a reminder carried over from before the cutover. Post what it says on the task this is part of with core__report, then close this task with core__task_close and end with exactly NO_REPLY.";
const OWED = "You owe the owner an answer to the question below, asked before the cutover. Answer it now with core__report on this task, then close this task with core__task_close and end with exactly NO_REPLY.";
const SYSTEM: Actor = { kind: "system" };
const json = <T extends z.ZodType>(schema: T) => z.string().transform((s) => schema.parse(JSON.parse(s)));

const Requester = z.object({ kind: z.string().optional(), agent: z.string().optional(), key: z.string().optional() });
const Record = z.object({
  id: z.string(),
  kind: z.string(),
  args: json(z.unknown()),
  targets: json(z.record(z.string(), z.unknown())),
  requester: json(Requester),
  task: z.string(),
  state: z.string(),
  review: z.string().nullable(),
  decided_at: z.string().nullable().transform((x) => (x === null ? null : new Date(x))),
  decided_by: z.string().nullable(),
  via: z.string().nullable(),
  outcome: z.string().nullable().transform((s) => (s === null ? null : z.looseObject({ ok: z.boolean().optional(), text: z.string().optional() }).parse(JSON.parse(s)))),
  created_at: z.string().transform((s) => new Date(s)),
  updated_at: z.string().transform((s) => new Date(s)),
});
type LegacyRecord = z.infer<typeof Record>;
const accountOf = (r: LegacyRecord): string | undefined => (typeof r.targets["account"] === "string" ? r.targets["account"] : undefined);
const Fact = z.object({ actor: z.string() });
const JobAuthority = z.object({ scope: z.unknown().optional(), tools: z.record(z.string(), z.array(z.string())).optional() });
const Wake = z.object({ key: z.string(), task: z.string(), agent: z.string(), cause: z.string(), at: legacyTime, state: z.string(), job: z.string().nullable(), until: legacyTime.nullable() });
const Job = z.object({ id: z.string(), task: z.string(), agent: z.string(), state: z.string(), wake: z.string().nullable(), authority: z.string().nullable(), progress: z.string() });
const Envelope = z.object({ kind: z.string(), text: z.string(), task: z.string().optional() });
const Notify = z.object({ id: z.number(), msg: z.string() });
const Move = z.object({ issue_id: z.string(), date: z.string(), bucket: z.string() });
const Lane = z.object({ id: z.number(), agent: z.string().nullable(), due_at: legacyTime.nullable(), note: z.string().nullable(), task: z.string().nullable() });
const Owed = z.object({ id: z.number(), agent: z.string().nullable(), kind: z.string().nullable(), ask: z.string().nullable(), due_at: legacyTime.nullable(), task: z.string().nullable() });

const needWork = (ctx: StepCtx) => {
  if (!ctx.work) throw new Error("the effects import needs the core's work deps");
  return ctx.work;
};
const needWrites = (ctx: StepCtx) => {
  if (!ctx.writes) throw new Error("the effects import needs the core's writes");
  return ctx.writes;
};

const obligation = (tx: Tx, ws: WorkspaceId, o: { key: string; store: string; state: string; disposition: "imported" | "history" | "reconcile" | "module"; task?: string | null; payload?: unknown }) =>
  tx.query(
    "insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, task_id, payload) values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing",
    [ws, o.key, o.store, o.state, o.disposition, o.task ?? null, JSON.stringify(o.payload ?? {})],
  );

/** A legacy agent reference: a Paperclip id the idmap knows, or an agent key. */
async function agentOf(tx: Tx, ws: WorkspaceId, ref: string | null | undefined): Promise<AgentId | undefined> {
  if (!ref) return undefined;
  const id = await mapped(tx, ws, KIND.agent, ref);
  if (id) return AgentId.parse(id);
  const { rows } = await tx.query("select id from core.agents where workspace_id = $1 and key = $2", [ws, ref]);
  return rows[0] ? AgentId.parse(rows[0].id) : undefined;
}
const taskOf = async (tx: Tx, ws: WorkspaceId, ref: string | null | undefined) => {
  const id = ref ? await mapped(tx, ws, KIND.task, ref) : undefined;
  return id ? TaskId.parse(id) : undefined;
};
const authorityOf = (decidedBy: string | null): Authority => (decidedByOwner(decidedBy) ? "owner" : "external");

/** The request of a terminal record, as history: no ports, no signing, nothing to send. */
const historyRequest = (connection: string, tool: string, args: unknown, r: LegacyRecord): PreparedWrite => {
  const account = accountOf(r);
  return { kind: "request", call: { connection, tool, args }, account, args, rendered: undefined, digest: writeDigest({ connection, tool, account, args }), signed: null };
};

const LAST_TERMINAL = new Set(["done", "failed", "rejected", "stale", "cancelled"]);

const WRITE_TITLES = { decision: "Decide on", resume: "Resume", review: "Review" } as const;
// A record that may have reached its vendor, listed in the one owner item (`fileUncertain`) rather than confirmed one by one.
type Uncertain = { key: string; legacy: string; kind: string; connection: string; tool: string; task: TaskId; state: string; write: WriteId };
const UNCERTAIN_TITLE = "Move to the new core: writes with an unknown outcome";

/**
 * One open record as a write on its own self-task, which the held kernel runs once after reopen (an approved one) or leaves
 * waiting on the owner (an asked one). A record left `claimed` or `unknown` may have reached its vendor: its write row is
 * imported as `unknown` with no self-task, and one consolidated owner item lists them all (fileUncertain) instead of one
 * confirmation card per record.
 */
async function importRecord(ctx: StepCtx, r: LegacyRecord, counts: Counts, uncertain: Uncertain[]): Promise<void> {
  const { store, ws } = ctx;
  const writes = needWrites(ctx);
  const work = needWork(ctx);
  const key = `import:write:${r.id}`;
  const drop = (tx: Tx, why: string, notice?: string) => async () => {
    counts.dropped[why] = (counts.dropped[why] ?? 0) + 1;
    await listed(tx, ws, "tail", { kind: "write", ref: r.id, why: `${r.kind}: ${why}` });
    if (notice) await recordNotice(tx, ws, { source: "import", key: `write:${r.id}`, actor: SYSTEM, notice: { kind: "alert", text: notice } });
    await obligation(tx, ws, { key, store: KERNEL, state: `records.${r.state}`, disposition: "history", payload: { why } });
  };
  const refs = await store.tx(async (tx) => {
    const agent = (await agentOf(tx, ws, r.requester.agent)) ?? (await agentOf(tx, ws, r.requester.key));
    const task = await taskOf(tx, ws, r.task);
    const name = agent ? z.string().parse((await tx.query("select name from core.agents where workspace_id = $1 and id = $2", [ws, agent])).rows[0]?.name) : "";
    return { agent, task, name };
  });
  const { agent, task } = refs;
  if (!agent || !task) return void (await store.tx((tx) => drop(tx, "its task or agent was not carried")()));
  const mappedTo = mappedKind(r.kind, r.args, WRITE_MAPS);
  const lost = (why: string) => `A write you had asked about before the cutover (${r.kind}) could not be carried over: ${why}. Nothing was sent.`;
  // A write that may have been sent is reconciled whatever the new core can do with its tool now, so it needs no sendable request.
  const delivery = r.state === "claimed" || r.state === "unknown" || (r.state === "failed" && historyState(r.state, r.outcome?.text) === "unknown");
  const history = LAST_TERMINAL.has(r.state) && !delivery;
  if ("kind" in mappedTo && !delivery && !history) return void (await store.tx((tx) => drop(tx, mappedTo.why, lost(mappedTo.why))()));
  if (!("kind" in mappedTo) && mappedTo.pending && !delivery && !history) return void (await store.tx((tx) => drop(tx, mappedTo.pending!, lost(mappedTo.pending!))()));
  const call = "kind" in mappedTo ? { connection: "legacy", tool: r.kind } : { connection: mappedTo.connection, tool: mappedTo.tool };
  // Only a request that may still run is shaped for its tool; a finished or uncertain one keeps the arguments the owner would read.
  const args = "kind" in mappedTo ? r.args : toolArgs(r.args, mappedTo.omit);
  // The deadline is the legacy store's: a week from the last decision, else from filing.
  const expires = new Date((r.decided_at ?? r.created_at).getTime() + TTL_MS);
  const now = ctx.now();
  // A card past its week is one legacy could no longer act on (its sweep had not yet closed it): it is not revived.
  if ((r.state === "review" || r.state === "owner" || r.state === "approved") && expires.getTime() <= now.getTime()) return void (await store.tx((tx) => drop(tx, "expired before the cutover")()));
  // History: a finished record keeps its place as a terminal write; no work, no decision.
  if (history) {
    if (r.updated_at.toISOString().slice(0, 10) < spendCutoff(now)) return void (counts.dropped["history older than the ledger window"] = (counts.dropped["history older than the ledger window"] ?? 0) + 1);
    await store.tx(async (tx) => {
      const state = historyState(r.state, r.outcome?.text);
      await writes.importWrite(tx, ws, { id: WriteId.parse(randomUUID()), legacy: r.id, agent, task, request: historyRequest(call.connection, call.tool, r.args, r), effectKey: key, authority: authorityOf(r.decided_by), state, outcome: r.outcome?.text ?? null, legacyRequest: { kind: r.kind, state: r.state }, at: r.updated_at });
      await obligation(tx, ws, { key, store: KERNEL, state: `records.${r.state}`, disposition: "history", task });
    });
    return void counts.imported++;
  }
  // A record that may have been sent has no sendable request and no self-task: its write row records the unknown outcome,
  // and one owner item lists every such record (fileUncertain). Nothing here sends it again.
  if (delivery) {
    const id = WriteId.parse(randomUUID());
    // A retry after the write committed but before the owner item was filed gets the same row back; its link must name it.
    let written = id;
    await store.tx(async (tx) => {
      written = await writes.importWrite(tx, ws, {
        id,
        legacy: r.id,
        agent,
        task,
        request: historyRequest(call.connection, call.tool, r.args, r),
        effectKey: key,
        authority: authorityOf(r.decided_by),
        state: "unknown",
        legacyRequest: { kind: r.kind, plan: "delivery", ...(r.review ? { reviewReason: r.review } : {}), account: accountOf(r), decidedBy: r.decided_by, via: r.via, expiresAt: expires.toISOString(), state: r.state },
        at: r.created_at,
      });
      await listed(tx, ws, "tail", { kind: "write", ref: r.id, why: `${r.kind}: reconcile: its outcome is unknown, so it was not sent again` });
      await obligation(tx, ws, { key, store: KERNEL, state: `records.${r.state}`, disposition: "imported", payload: { kind: "write", plan: "delivery", write: written } });
    });
    uncertain.push({ key, legacy: r.id, kind: r.kind, connection: call.connection, tool: call.tool, task, state: r.state, write: written });
    counts.imported++;
    return;
  }
  // The request exactly as the new core would send it, built outside any transaction (the ports may call the module host).
  const prep = await writes.prepareImported(ws, { ...call, args, agentName: refs.name });
  if (prep.kind === "refused") return void (await store.tx((tx) => drop(tx, prep.why, lost(prep.why))()));
  const proved = r.state === "approved" ? approvalCarries({ tool: r.kind, args: r.args, targets: r.targets, account: accountOf(r), expiresAt: expires }, { tool: `${call.connection}.${call.tool}`, args: prep.args, account: prep.account }, now, WRITE_MAPS) : undefined;
  // A request the new core renders (an endpoint, a body) differs from anything legacy approved: only the arguments were bound.
  const carries = proved === true && prep.rendered !== undefined ? { why: "unprovable" as const } : proved;
  // `claimed` and `unknown` may have reached the vendor: never sent again. Everything the owner was asked about stays asked; an approval carries only when it provably covers this request.
  // A record the legacy reviewer had not decided is reviewed now by the AI, like any write without an attempt; one the owner was asked about stays asked.
  // An approval by the reviewer is not the owner's consent: it is reviewed again now, as an unreviewed record is.
  const plan = r.state === "review" || (r.state === "approved" && !decidedByOwner(r.decided_by)) ? ("review" as const) : carries === true ? ("resume" as const) : ("decision" as const);
  const id = WriteId.parse(randomUUID());
  const decisionId = randomUUID();
  const freshAsk = r.state === "approved" || expires.getTime() <= now.getTime();
  const authority = authorityOf(r.decided_by);
  await store.tx(async (tx) => {
    const w: W = { ...work, tx, ws };
    const wait = plan === "decision" ? { kind: "decision" as const, wait: waitName(key, "decision", decisionId), decision: decisionId, write: id } : undefined;
    const self = await createTask(w, {
      title: `${WRITE_TITLES[plan]} ${call.connection}.${call.tool}`,
      body: `A write from before the cutover (${r.kind}, legacy record ${r.id}) on task ${r.task}.`,
      assignee: { agent },
      parent: task,
      markers: [key],
      by: SYSTEM,
      authority,
      effect: { key, item: key },
      ...(wait ? { waiting: wait } : { input: { key, body: { kind: "import.resume" } } }),
    });
    const decision =
      plan === "review"
        ? undefined
        : plan === "resume"
          ? { id: decisionId, state: "approved" as const, decidedBy: { imported: r.decided_by ?? "" }, ...(r.via ? { via: r.via } : {}), expiresAt: expires, originKey: key }
          : { id: decisionId, state: "pending" as const, expiresAt: freshAsk ? new Date(now.getTime() + TTL_MS) : expires, originKey: key };
    await writes.importWrite(tx, ws, {
      id,
      legacy: r.id,
      agent,
      task,
      holder: self,
      request: prep,
      effectKey: key,
      authority,
      state: plan === "resume" || plan === "review" ? "intent" : "awaiting_decision",
      ...(decision ? { decision } : {}),
      legacyRequest: { kind: r.kind, plan, ...(r.review ? { reviewReason: r.review } : {}), account: accountOf(r), decidedBy: r.decided_by, via: r.via, expiresAt: expires.toISOString(), state: r.state, carried: carries === undefined ? undefined : carries === true ? true : carries.why },
      at: r.created_at,
    });
    await obligation(tx, ws, { key, store: KERNEL, state: `records.${r.state}`, disposition: "imported", task: self, payload: { kind: "write", plan, write: id } });
  });
  counts.imported++;
}

/** A kernel-filed record (the updater, settings, connection changes) is never carried; one that may have been applied is named to the owner. */
async function kernelRecord(ctx: StepCtx, r: LegacyRecord): Promise<void> {
  const { store, ws } = ctx;
  const key = `import:kernel:${r.id}`;
  await store.tx(async (tx) => {
    if (r.state === "review" || r.state === "owner" || r.state === "approved") {
      await listed(tx, ws, "tail", { kind: "kernel-write", ref: r.id, why: `${r.kind}: cancelled: cutover` });
      await obligation(tx, ws, { key, store: KERNEL, state: `records.${r.state}`, disposition: "history" });
    } else if (r.state === "unknown" || r.state === "claimed") {
      // Claimed at the drain's end (its executor died with the kernel, or it queued behind the apply lock the cutover holds): it
      // may or may not have been applied, so it is the owner's to check, as an unknown one is.
      await listed(tx, ws, "tail", { kind: "kernel-write", ref: r.id, why: `${r.kind}: reconcile: its outcome is unknown` });
      await recordNotice(tx, ws, { source: "import", key: `kernel:${r.id}`, actor: SYSTEM, notice: { kind: "alert", text: `A change the system made before the cutover (${r.kind}) may or may not have been applied. Please check its outcome once.` } });
      // The census still counts a claimed row under `records.claimed`: verification compares the obligation by its legacy state.
      await obligation(tx, ws, { key, store: KERNEL, state: `records.${r.state}`, disposition: "reconcile" });
    }
  });
}

/** One owner item listing every imported record whose outcome is unknown; each links its write's card, where the exact
 * request (owner-only) is read and the outcome recorded. Nothing is re-sent, and no per-record self-task is filed. */
async function fileUncertain(ctx: StepCtx, rows: Uncertain[]): Promise<void> {
  if (!rows.length) return;
  const { store, ws } = ctx;
  const work = needWork(ctx);
  await store.tx(async (tx) => {
    const owner = UserId.optional().parse((await tx.query("select id from core.users where workspace_id = $1 and role = 'owner' order by created_at limit 1", [ws])).rows[0]?.id);
    // Without an owner there is no one to file the item with: the import report still lists every record.
    if (!owner) return void (await listed(tx, ws, "tail", { kind: "uncertain-writes", ref: "no-owner", why: `${rows.length} uncertain writes listed in the import report: no owner to file one item with` }));
    const w: W = { ...work, tx, ws };
    // The imported task each record names, by the opaque id the write already holds.
    const where = new Map<string, number>();
    const named = await tx.query("select id, number from core.tasks where workspace_id = $1 and id = any($2::uuid[])", [ws, [...new Set(rows.map((r) => r.task))]]);
    for (const t of named.rows.map((x) => z.object({ id: z.string(), number: z.coerce.number() }).parse(x))) where.set(t.id, t.number);
    // Each line links its write's card, which reads the exact request from the owner-only record (Decisions shows only the newest 200).
    const lines = rows.map((r) => {
      const n = where.get(r.task);
      return `- \`${r.connection}.${r.tool}\` (${r.kind}, legacy record ${r.legacy})${n === undefined ? "" : ` on T-${n}`}: its outcome is unknown — [open the exact request and record whether it arrived](#/approvals/${r.write})`;
    });
    const body = [
      `${rows.length} write${rows.length === 1 ? "" : "s"} made before the move to the new core may or may not have reached ${rows.length === 1 ? "its vendor" : "their vendors"}. None of them was sent again, and none will be.`,
      "",
      "Each is recorded as unknown. Open its card to see the exact stored request (whatever its place in Agents › Decisions) and record whether it arrived. Nothing is re-sent automatically: if one did not arrive, ask for it again on its task. Close this task once every write has been checked.",
      "",
      ...lines,
    ].join("\n");
    const task = await createTask(w, {
      title: UNCERTAIN_TITLE,
      body,
      assignee: { user: owner },
      markers: ["import:uncertain"],
      by: SYSTEM,
      authority: "owner",
      effect: { key: "import:uncertain", item: "import:uncertain" },
    });
    await tx.query("update core.tasks set labels = array_append(labels, 'needs-response') where workspace_id = $1 and id = $2 and not ('needs-response' = any(labels))", [ws, task]);
    await obligation(tx, ws, { key: "import:uncertain-task", store: KERNEL, state: "records.uncertain", disposition: "imported", task });
  });
}

async function importRecords(ctx: StepCtx, db: Sqlite, counts: Counts): Promise<void> {
  const rows = db.rows(Record, "select id, kind, args, targets, requester, task, state, review, decided_at, decided_by, via, outcome, created_at, updated_at from records order by created_at, id");
  counts.legacy += rows.length;
  const uncertain: Uncertain[] = [];
  for (const r of rows) {
    if (isKernelRecord(r.requester)) await kernelRecord(ctx, r);
    else {
      const d = decodeRecord(r);
      await importRecord(ctx, { ...r, kind: d.kind, args: d.args, targets: d.targets }, counts, uncertain);
    }
  }
  await fileUncertain(ctx, uncertain);
}

/**
 * A timed wake or reminder more than the legacy record's week past its time is history: legacy would have run it long ago, so one
 * still waiting had been abandoned there (or the freeze outlasted it), and running it now would wake agents for a moment that has
 * passed (a cutover once started 22 three-week-old day checks within seconds). It is listed in the report with its time, so nothing
 * is lost silently. One within the week runs at once, as legacy's own catch-up would.
 */
const stale = (due: Date, now: Date): boolean => now.getTime() - due.getTime() > TTL_MS;
const staleWhy = (due: Date) => `it was due ${due.toISOString().slice(0, 10)}, long before the cutover: it is not run now`;

const interrupted = (cause: string) => ({ kind: "import.interrupted", cause });

/** Wakes, interrupted jobs, waits, owner notices and board moves: each owed once by its key, due when legacy owed it. */
async function importOwed(ctx: StepCtx, db: Sqlite, counts: Counts): Promise<void> {
  const { store, ws } = ctx;
  const now = ctx.now();
  const wakes = db.rows(Wake, "select key, task, agent, cause, at, state, job, until from wakes order by at");
  const jobs = db.rows(Job, "select id, task, agent, state, wake, authority, progress from jobs where state in ('admitted', 'running') order by at");
  counts.legacy += wakes.length + jobs.length;
  if (wakes.length + jobs.length) needWork(ctx);
  for (const wk of wakes) {
    const key = `import:wake:${wk.key}`;
    // A claimed wake whose job is live is covered by that job's own interruption.
    if (wk.state === "claimed" && wk.job !== null) {
      await store.tx((tx) => obligation(tx, ws, { key, store: KERNEL, state: "wakes.claimed", disposition: "history", payload: { why: "covered by its job" } }));
      continue;
    }
    if (wk.state !== "open" && wk.state !== "claimed") continue;
    await store.tx(async (tx) => {
      const agent = await agentOf(tx, ws, wk.agent);
      const task = await taskOf(tx, ws, wk.task);
      if (!agent || !task) return void (await obligation(tx, ws, { key, store: KERNEL, state: `wakes.${wk.state}`, disposition: "history", payload: { why: "its task or agent was not carried" } }));
      // A claimed wake's `until` is its dispatch lease, not a time it was scheduled for: only an open one can be stale.
      if (wk.state === "open" && wk.until && stale(wk.until, now)) {
        await listed(tx, ws, "tail", { kind: "wake", ref: wk.key, why: `${wk.cause.slice(0, 120)}: ${staleWhy(wk.until)}` });
        await obligation(tx, ws, { key, store: KERNEL, state: `wakes.${wk.state}`, disposition: "history", task, payload: { why: "stale" } });
        counts.imported++;
        return;
      }
      const authority = await wakeAuthority(tx, ws, db, wk.key);
      const w: W = { ...needWork(ctx), tx, ws };
      // A timed wake keeps its time: it never fires early. Any other is owed now.
      // One delivery path whenever the tail runs: a wake with no time, or one already due, fires at once after reopen.
      // A wake an earlier run of this stage found covered stays covered: arming it in a later minute would deliver it twice.
      const settled = await tx.query("select 1 from cutover.obligations where workspace_id = $1 and key = $2 and disposition = 'history'", [ws, key]);
      const armed = settled.rowCount ? false : await wake(w, { agent, task, due: wk.until && wk.until.getTime() > now.getTime() ? wk.until : now, note: wk.cause, key, sender: SYSTEM, authority });
      // The core keeps one wake per task, agent and minute: a second one is covered by the first, which runs the agent then.
      if (armed) await obligation(tx, ws, { key, store: KERNEL, state: `wakes.${wk.state}`, disposition: "imported", task, payload: { due: wk.until?.toISOString() ?? null } });
      else await obligation(tx, ws, { key, store: KERNEL, state: `wakes.${wk.state}`, disposition: "history", task, payload: { why: "covered by another wake on its task in the same minute" } });
      counts.imported++;
    });
  }
  for (const j of jobs) {
    const key = `import:job:${j.id}`;
    await store.tx(async (tx) => {
      const agent = await agentOf(tx, ws, j.agent);
      const task = await taskOf(tx, ws, j.task);
      if (!agent || !task) return void (await obligation(tx, ws, { key, store: KERNEL, state: `jobs.${j.state}`, disposition: "history" }));
      // The job's frozen scope (a recipe's tools) stays its scope; its sender's authority is its waking wake's.
      const frozen = JobAuthority.safeParse(j.authority === null ? {} : JSON.parse(j.authority));
      const scope = frozen.success && frozen.data.scope !== undefined ? Object.entries(frozen.data.tools ?? {}).flatMap(([c, ts]) => ts.map((t) => `${c}.${t}`)) : undefined;
      const authority = j.wake ? await wakeAuthority(tx, ws, db, j.wake) : "external";
      await enqueue({ ...needWork(ctx), tx, ws }, { agent, task, key, ...(scope ? { tools: scope } : {}), input: { sender: SYSTEM, authority, body: { ...interrupted("a run was interrupted by the cutover"), job: j.id, progress: j.progress } } });
      await obligation(tx, ws, { key, store: KERNEL, state: `jobs.${j.state}`, disposition: "imported", task });
      counts.imported++;
    });
  }
  // A park or a hold is history: the task imported with its status, and a hold's backing `hold:` wake is the obligation.
  for (const [table, state] of [["wait_parks", "wait_parks"], ["wait_holds", "wait_holds"]] as const) {
    const rows = db.rows(z.object({ task: z.string() }), `select task from ${table}`);
    counts.legacy += rows.length;
    for (const r of rows) await store.tx((tx) => obligation(tx, ws, { key: `import:${table}:${r.task}`, store: KERNEL, state, disposition: "history" }));
  }
  // The router leases a row for two minutes and deletes it on ack: unleased rows and rows whose lease lapsed are retried by
  // legacy, so they are owed; one taken a moment ago is being delivered.
  const notices = db.rows(Notify, "select id, msg from owner_notify where taken is null or taken < ? order by id", now.getTime() - 2 * 60_000);
  // A row taken within the lease was being delivered at the freeze: it is neither retried nor lost silently, but listed.
  const inFlight = db.rows(z.object({ id: z.number() }), "select id from owner_notify where taken >= ? order by id", now.getTime() - 2 * 60_000);
  for (const n of inFlight) {
    await store.tx(async (tx) => {
      await listed(tx, ws, "tail", { kind: "notice", ref: String(n.id), why: "in flight at the freeze: its delivery is not known, so it is not sent again" });
      await obligation(tx, ws, { key: `import:notify:${n.id}`, store: KERNEL, state: "owner_notify.in_flight", disposition: "history" });
    });
  }
  counts.legacy += notices.length;
  for (const n of notices) {
    await store.tx(async (tx) => {
      // The queue holds each notice as the kernel's JSON envelope: its words, its urgency and the task it was about.
      const env = Envelope.parse(JSON.parse(n.msg));
      const text = env.text;
      const task = env.task ? await taskOf(tx, ws, env.task) : undefined;
      await recordNotice(tx, ws, { source: "import", key: `notify:${n.id}`, actor: SYSTEM, ...(task ? { task } : {}), notice: { kind: env.kind === "alert" ? "alert" : "info", text: text.slice(0, 4_000) } });
      await obligation(tx, ws, { key: `import:notify:${n.id}`, store: KERNEL, state: "owner_notify.unsent", disposition: "imported" });
      counts.imported++;
    });
  }
}

/** A wake is the owner's when its opening fact names an account the import carried (only the owner's), else external. */
async function wakeAuthority(tx: Tx, ws: WorkspaceId, db: Sqlite, key: string): Promise<Authority> {
  const fact = db.rows(Fact, "select actor from facts where type = 'wake.opened' and subject = ? order by seq desc limit 1", `wake:${key}`)[0];
  const account = fact?.actor.startsWith("account:") ? fact.actor.slice("account:".length) : undefined;
  return account && (await mapped(tx, ws, KIND.user, account)) ? "owner" : "external";
}

/** The agent's chat task, made (waiting on the owner, as a chat is) when the cutover is the first to need it. */
async function chatOf(tx: Tx, ws: WorkspaceId, work: WorkDeps, agent: AgentId): Promise<TaskId> {
  const { rows } = await tx.query("select chat_task from core.agents where workspace_id = $1 and id = $2", [ws, agent]);
  const have = rows[0]?.chat_task;
  if (have) return TaskId.parse(have);
  const chat = await createTask({ ...work, tx, ws }, {
    title: "Chat", assignee: { agent }, by: SYSTEM, authority: "owner", chat: agent, effect: { key: `import:chat:${agent}`, item: `import:chat:${agent}` },
    waiting: { kind: "reply", wait: "import:chat", requester: { kind: "owner" } },
  });
  await tx.query("update core.agents set chat_task = $3 where workspace_id = $1 and id = $2", [ws, agent, chat]);
  return chat;
}

/** The owner's planned days carried by the Board's scheduled moves: the task's `plan_on`. */
async function importMoves(ctx: StepCtx, counts: Counts): Promise<void> {
  const db = openSqlite(ctx.src.root, BOARD);
  if (!db) return;
  let moves: z.infer<typeof Move>[];
  try {
    moves = db.rows(Move, "select issue_id, date, bucket from scheduled_moves");
  } finally {
    db.close();
  }
  counts.legacy += moves.length;
  for (const m of moves) {
    await ctx.store.tx(async (tx) => {
      const task = await taskOf(tx, ctx.ws, m.issue_id);
      // The new Board reads an elapsed `plan_on` as Today: only a move into Today is that. Any other destination is reported.
      const carried = task !== undefined && m.bucket === "today";
      if (carried) await tx.query("update core.tasks set plan_on = $3 where workspace_id = $1 and id = $2", [ctx.ws, task, m.date]);
      else if (task) await listed(tx, ctx.ws, "tail", { kind: "scheduled-move", ref: m.issue_id, why: `not carried: a move to ${m.bucket} on ${m.date} has no counterpart` });
      await obligation(tx, ctx.ws, { key: `import:move:${m.issue_id}`, store: BOARD, state: "scheduled_moves", disposition: carried ? "imported" : "history", ...(task ? { task } : {}) });
      if (carried) counts.imported++;
    });
  }
}

/** What the chat lanes still owe the owner: reminders on the agent's chat (or the named task), at their due times. */
async function importLanes(ctx: StepCtx, counts: Counts): Promise<void> {
  const { store, ws } = ctx;
  const now = ctx.now();
  for (const [n, rel] of LANES.entries()) {
    const db = openSqlite(ctx.src.root, rel);
    if (!db) continue;
    try {
      const cols = (t: string) => new Set(db.rows(z.object({ name: z.string() }), `select name from pragma_table_info('${t}')`).map((c) => c.name));
      // The chat lane marks a wake finished with `done_at`; the owner channel's older lane has only `fired_at`.
      const wakes = db.rows(Lane, `select id, agent, due_at, note, task from lane_wakes where ${cols("lane_wakes").has("done_at") ? "done_at" : "fired_at"} is null`);
      const owed = db.rows(Owed, `select id, agent, kind, ask, due_at, ${cols("lane_owed").has("task") ? "task" : "null as task"} from lane_owed where done_at is null`);
      counts.legacy += wakes.length + owed.length;
      const remindOn = async (tx: Tx, o: { key: string; state: string; ref: string | null; due: Date | null; note: string; body?: string; taskRef?: string | null }) => {
        const { key, ref, due, note, taskRef } = o;
        const agent = await agentOf(tx, ws, ref);
        const named = await taskOf(tx, ws, taskRef);
        // The wake goes to the task's own assignee (the task may have moved on); one now with a person falls back to the chat.
        const holder = named ? (await tx.query("select assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [ws, named])).rows[0]?.assignee_agent_id : undefined;
        const parent = named && holder ? named : (agent ? await chatOf(tx, ws, needWork(ctx), agent) : undefined);
        if (!agent || !parent) return void (await obligation(tx, ws, { key, store: rel, state: o.state, disposition: "history", payload: { why: "no chat or task to remind on" } }));
        // A continuation still owes the owner its answer, however late: only a reminder or a timed check expires.
        if (o.body === undefined && due && stale(due, now)) {
          await listed(tx, ws, "tail", { kind: "reminder", ref: key, why: `${note.slice(0, 120)}: ${staleWhy(due)}` });
          await obligation(tx, ws, { key, store: rel, state: o.state, disposition: "history", task: parent, payload: { why: "stale" } });
          counts.imported++;
          return;
        }
        // A reminder on a named task wakes that task's agent on it; one on the chat is a self-task that reports the note there.
        // Neither can show a verified sender, so neither carries the owner's authority.
        if (named && holder) await wake({ ...needWork(ctx), tx, ws }, { agent: AgentId.parse(holder), task: named, due: due ?? now, note, key, sender: SYSTEM, authority: "external" });
        else await remind({ ...needWork(ctx), tx, ws }, { agent, parent, due: due ?? now, note, key, body: o.body ?? `${REMINDER}\n\nThe reminder: ${note}`, check: parent, by: SYSTEM, authority: "external" });
        await obligation(tx, ws, { key, store: rel, state: o.state, disposition: "imported", task: parent });
        counts.imported++;
      };
      for (const w of wakes) await store.tx((tx) => remindOn(tx, { key: `import:lane-wake:${n}:${w.id}`, state: "lane_wakes.open", ref: w.agent, due: w.due_at, note: w.note ?? "A reminder from before the cutover", taskRef: w.task }));
      for (const o of owed) {
        const key = `import:lane-owed:${n}:${o.id}`;
        await store.tx(async (tx) => {
          if (o.kind === "deliver") {
            const text = (o.ask ?? "").slice(0, 4_000) || "A message from before the cutover";
            // A scheduled message keeps its time: the agent is woken at `due_at` to say it. One already due is sent now.
            const agent = await agentOf(tx, ws, o.agent);
            const chat = agent ? await chatOf(tx, ws, needWork(ctx), agent) : undefined;
            if (agent && chat && o.due_at && o.due_at.getTime() > now.getTime())
              await wake({ ...needWork(ctx), tx, ws }, { agent, task: chat, due: o.due_at, note: `Tell the owner now, exactly as written, with core__notify: ${text}`, key, sender: SYSTEM, authority: "external" });
            else await recordNotice(tx, ws, { source: "import", key: `lane:${n}:${o.id}`, actor: SYSTEM, notice: { kind: "info", text } });
            await obligation(tx, ws, { key, store: rel, state: "lane_owed.open", disposition: "imported", ...(chat ? { task: chat } : {}), payload: { due: o.due_at?.toISOString() ?? null } });
            counts.imported++;
          } else {
            const ask = o.ask ?? "A follow-up from before the cutover";
            // A continuation is an answer still owed: the agent finishes it. A task check looks in on the named task.
            await remindOn(tx, { key, state: "lane_owed.open", ref: o.agent, due: o.due_at, note: ask, taskRef: o.kind === "task" ? o.task : null, ...(o.kind === "continue" ? { body: `${OWED}\n\nThe question: ${ask}` } : {}) });
          }
        });
      }
    } finally {
      db.close();
    }
  }
}

type NoticeKind = (typeof NOTICE_KINDS)[number];
const OUTBOX = z.object({ id: z.number(), text: z.string() });
const WAITING = "data/modules/owner-channel/notify/notify.sqlite";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * What a `waiting` row says. The legacy notifier parks `{ m, to, at, keep }` with the message in `m` (its words, urgency and
 * the task it was about, as the queue holds them); a row that is only the kernel's own envelope is read the same way, and one
 * that is neither is carried as its own words.
 */
function waitingNotice(msg: string): [{ kind: NoticeKind; text: string }, string | undefined] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(msg);
  } catch {
    parsed = undefined;
  }
  const inner = isMap(parsed) && isMap(parsed.m) ? parsed.m : parsed;
  const env = Envelope.safeParse(inner);
  if (!env.success) return [{ kind: "info", text: msg }, undefined];
  // A kind the core knows keeps its urgency (a decision or a report is never held for the digest); another is news.
  return [{ kind: NOTICE_KINDS.find((k) => k === env.data.kind) ?? "info", text: env.data.text }, env.data.task];
}

/**
 * A message still in the owner channel's queues was never sent: it is carried as an owner notice, keyed by its row, so the
 * core's notice queue delivers it once. A `waiting` row is read by `waitingNotice`.
 */
async function importChannelQueues(ctx: StepCtx, kernel: Sqlite | undefined, counts: Counts): Promise<void> {
  const { store, ws } = ctx;
  const send = async (rel: string, state: string, id: number | string, notice: { kind: NoticeKind; text: string }, task?: string) => {
    counts.legacy++;
    await store.tx(async (tx) => {
      const named = task ? await taskOf(tx, ws, task) : undefined;
      await recordNotice(tx, ws, { source: "import", key: `${state}:${id}`, actor: SYSTEM, ...(named ? { task: named } : {}), notice: { ...notice, text: notice.text.slice(0, 4_000) || "(empty)" } });
      await obligation(tx, ws, { key: `import:${state}:${id}`, store: rel, state, disposition: "imported" });
    });
    counts.imported++;
  };
  // An install may never have made the table: then nothing is queued.
  for (const r of kernel?.tables().includes("channel_outbox") ? kernel.rows(OUTBOX, "select id, text from channel_outbox order by id") : []) await send(KERNEL, "channel_outbox", r.id, { kind: "info", text: r.text });
  const db = openSqlite(ctx.src.root, WAITING);
  if (!db) return;
  try {
    for (const r of db.rows(Notify, "select id, msg from waiting order by id")) {
      await send(WAITING, "waiting", r.id, ...waitingNotice(r.msg));
    }
    // The notifier keeps routine results for the next digest in its `digest:queue` entry (a JSON list): each unread one is
    // carried as a notice the core's digest holds, as legacy's would have; the notifier's other keys are bookkeeping.
    const queue = db.rows(z.object({ v: z.string() }), "select v from kv where k = 'digest:queue' and json_valid(v)")[0];
    const entries = z.array(z.unknown()).catch([]).parse(queue ? JSON.parse(queue.v) : []);
    for (const [i, e] of entries.entries()) {
      const one = isMap(e) ? e : {};
      const text = typeof e === "string" ? e : typeof one.text === "string" ? one.text : typeof one.msg === "string" ? one.msg : JSON.stringify(e);
      await send(WAITING, "digest", i, { kind: NOTICE_KINDS.find((k) => k === one.kind) ?? "done", text });
    }
  } finally {
    db.close();
  }
}

/** Every owed legacy state, from `kernel.db`, the board and the chat lanes. */
export async function importObligations(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const db = openSqlite(ctx.src.root, KERNEL);
  if (db) {
    try {
      await importRecords(ctx, db, counts);
      await importOwed(ctx, db, counts);
      await importChannelQueues(ctx, db, counts);
    } finally {
      db.close();
    }
  }
  await importMoves(ctx, counts);
  await importLanes(ctx, counts);
  return counts;
}

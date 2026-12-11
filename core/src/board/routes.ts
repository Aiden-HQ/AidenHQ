import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentId, refuse, TaskId, type Actor, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { scheduleProblem } from "../settings/index.ts";
import { facts } from "../memory/index.ts";
import { assign, attach, authorityFor, chatTask, close, comment, correct, createTask, edit, markRead, merge, order, plan, RECORD_DAYS, recur, reopen, retry, runNow, retryTrial, runTrial, seen, settleChat, sideChat, skipStep, snooze, startChat, tips, stop, stopRecurring, type Plan, type W } from "../work/index.ts";
import {
  Agents, AgentPage as AgentPageOut, Assigned, Board, Bucket, Priority, ChatMessage, GetStartedSkip, GetStartedTips, ModelCatalog, HomeSeen, Needs, NeedsPage, NotRight, Stopped, StopRun, HomeSnooze, Planned, SearchQuery, SearchResult, TaskEdit, TaskMerge, TaskOrder, Ordered, TaskPlan, Chats, CostLedger, CostsWindow, CostTop, DecisionDecide, Decided, DecisionsList, ExplainQuery, Explanation, Flow, Home, IssueView, Ok, Posted, Refs, RefsQuery, RecurringSet, RecurringStopped, Replay, Resolved, RunStarted, RunTrace, ScheduleRun, TaskAssign,
  ChatsPage, ChatSettle, ChatSettled, NewChat, NewChatOut, SideChat, SideChatAsk, TaskAttach, TaskClose, TaskComment, TaskCreate, TaskCreated, TaskRecurring, Why, WhyInput, WriteResolve, type SettingRow,
  BoxProofAsk, BoxProofQuery, BoxProofs, AgentMemory, AgentStop, AgentStopped, ConnectionAccess, ModuleContents, Scorecard, Teammates, TeammateRetried, TeammateStarted, TeammateTrial,
} from "./contract.ts";
import type { BoardDeps, BoxProofRow } from "./ports.ts";
import { agentPageRest, attention, chatsOf, connectionAccess, roster, scorecard, teammateOrder, teammateStaff, teammates, trialOf } from "./reads/agents.ts";
import { moduleContents } from "./reads/contents.ts";
import { Day, identifier, Num } from "./reads/common.ts";
import { costLedger, costTop } from "./reads/ledger.ts";
import { decisionRows, explainWrite } from "./reads/decisions.ts";
import { declaredJourneys, flow } from "./reads/flow.ts";
import { homeRead } from "./reads/home.ts";
import { needs } from "./reads/needs.ts";
import { boardRead, issueRead, type BoardIn } from "./reads/tasks.ts";
import { trace } from "./reads/trace.ts";
import { search, searchTasks } from "./search.ts";
import { NoInput, route, type AnyRoute, type Ctx } from "./route.ts";
import { settingsRoutes } from "./settings-routes.ts";

const noOwner = refuse("not_owner", "sign in as the owner");
const proofRow = (r: BoxProofRow) => ({ cause: r.cause, task: r.task, number: r.number, verdict: r.verdict ?? null, detail: r.detail ?? null });
const notFound = (what: string) => refuse("not_found", `no such ${what}`);

/** A Costs read's window: the last `days` (30 by default), or a custom `from` to `to` (at most now). Never wider than spend is kept; the series is hourly up to a week. */
function costsWindow(now: Date, i: z.infer<typeof CostsWindow>): { from: Date; to: Date; bucket: "hour" | "day" } | Refusal {
  if (i.from === undefined && i.to !== undefined) return refuse("bad_range", "a range that ends names where it starts");
  const to = new Date(Math.min(i.to ? Date.parse(i.to) : now.getTime(), now.getTime()));
  const from = i.from !== undefined ? new Date(i.from) : new Date(to.getTime() - (i.days ?? 30) * Day);
  if (!(to.getTime() > from.getTime())) return refuse("bad_range", "the range ends after it starts");
  if (to.getTime() - from.getTime() > RECORD_DAYS * Day || from.getTime() < now.getTime() - RECORD_DAYS * Day) return refuse("bad_range", `spend is kept for ${RECORD_DAYS} days`);
  const span = to.getTime() - from.getTime();
  return { from, to, bucket: span > 7 * Day ? "day" : (i.bucket ?? (span <= 2 * Day ? "hour" : "day")) };
}

/**
 * The Board's JSON routes over the core's entries: each read is SQL over the model, each mutation one thin call into the
 * entry that owns the change.
 */
export function boardRoutes(d: BoardDeps): AnyRoute[] {
  const { store, settings, writes, ports } = d;
  const w = (tx: Tx, ws: WorkspaceId): W => ({ ...d.work, tx, ws });
  const uuid = (v: string | undefined) => z.uuid().safeParse(v).data;

  // Every mutation is the owner's: the session's user must be the workspace's enabled owner.
  async function ownerOf(tx: Tx, ctx: Ctx<unknown>): Promise<{ user: UserId; by: Actor } | Refusal> {
    if (!ctx.user) return noOwner;
    const { rows } = await tx.query("select 1 from core.users where workspace_id = $1 and id = $2 and role = 'owner' and disabled_at is null", [ctx.ws, ctx.user]);
    return rows[0] ? { user: ctx.user, by: { kind: "user", user: ctx.user } } : noOwner;
  }
  // The owner is checked in the same transaction as the change, which a returned refusal leaves unwritten.
  // A refusal found after a write throws through `Rollback`, so the change is not committed with it.
  class Rollback extends Error {
    refusal: Refusal;
    constructor(refusal: Refusal) {
      super(refusal.why);
      this.refusal = refusal;
    }
  }
  const asOwner = <T>(ctx: Ctx<unknown>, fn: (tx: Tx, o: { user: UserId; by: Actor }) => Promise<T>): Promise<T | Refusal> =>
    store
      .tx(async (tx) => {
        const o = await ownerOf(tx, ctx);
        return "kind" in o ? o : fn(tx, o);
      })
      .catch((err: unknown) => {
        if (err instanceof Rollback) return err.refusal;
        throw err;
      });
  // A task that exists, locked as every transition locks it.
  async function taskIn(tx: Tx, ws: WorkspaceId, raw: string | undefined) {
    const id = TaskId.safeParse(raw);
    if (!id.success) return undefined;
    const { rows } = await tx.query("select assignee_agent_id, schedule_id from core.tasks where workspace_id = $1 and id = $2 for no key update", [ws, id.data]);
    return rows[0] ? { id: id.data, agent: AgentId.nullable().parse(rows[0].assignee_agent_id), schedule: z.string().nullable().parse(rows[0].schedule_id) } : undefined;
  }
  async function readIn(ctx: Ctx<unknown>): Promise<BoardIn | Refusal> {
    if (!ctx.user) return noOwner;
    const [tz, fmt] = await settings.read(ctx.ws, [
      { kind: "setting", key: "timezone" },
      { kind: "setting", key: "time_format" },
    ]).then((r) => [r.find((x) => x.key === "setting:timezone")?.value, r.find((x) => x.key === "setting:time_format")?.value]);
    return { ws: ctx.ws, user: ctx.user, now: d.work.now(), tz: typeof tz === "string" ? tz : "UTC", timeFormat: fmt === "24h" ? "24h" : "12h", limits: undefined };
  }
  const reading = async <T>(ctx: Ctx<unknown>, fn: (tx: Tx, i: BoardIn) => Promise<T>): Promise<T | Refusal> => {
    const i = await readIn(ctx);
    if ("kind" in i) return i;
    return store.tx(async (tx) => {
      await tx.query("set transaction isolation level repeatable read read only");
      return fn(tx, { ...i, limits: await settings.limits(tx, ctx.ws) });
    });
  };

  const taskRoutes: AnyRoute[] = [
    route({ method: "GET", path: "/api/board", auth: "session", input: NoInput, output: Board, handle: (ctx) => reading(ctx, (tx, i) => boardRead(tx, { ...i, reg: registry(ctx.ws) })) }),
    route({
      method: "GET",
      path: "/api/tasks/:id",
      auth: "session",
      input: NoInput,
      output: IssueView,
      async handle(ctx) {
        const id = uuid(ctx.params.id);
        const got = id ? await reading(ctx, (tx, i) => issueRead(tx, i, id)) : undefined;
        if (!got || "kind" in got) return got ?? notFound("task");
        // The modules' lines come from their own reads, outside the read transaction.
        const number = Number((await store.pool.query("select number from core.tasks where workspace_id = $1 and id = $2", [ctx.ws, id])).rows[0]?.number);
        return { ...got, lines: ports?.taskLines && Number.isInteger(number) ? await ports.taskLines.lines(ctx.ws, number) : [] };
      },
    }),
    route({
      method: "POST",
      path: "/api/tasks",
      auth: "session",
      input: TaskCreate,
      output: TaskCreated,
      async handle(ctx) {
        const i = ctx.input;
        return asOwner(ctx, async (tx, o) => {
          const agent = i.assignee === "me" ? undefined : AgentId.safeParse(i.assignee);
          if (agent) {
            const ok = agent.success && (await tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and enabled and not internal", [ctx.ws, agent.data])).rowCount;
            if (!agent.success || !ok) return refuse("unknown_agent", "no such teammate");
          }
          const parent = i.parent === undefined ? undefined : await taskIn(tx, ctx.ws, i.parent);
          if (i.parent !== undefined && !parent) return notFound("parent task");
          const x = w(tx, ctx.ws);
          const id = await createTask(x, {
            route: true,
            title: i.title,
            ...(i.body ? { body: i.body } : {}),
            assignee: agent?.success ? { agent: agent.data } : { user: o.user },
            ...(parent ? { parent: parent.id } : {}),
            ...(i.project ? { project: i.project } : {}),
            by: o.by,
            authority: await authorityFor(x, o.by),
            needsRequest: true,
          });
          // The Board's fields (labels, priority, bucket, planned day) are `plan`'s, validated there; a task an agent holds has no bucket.
          if (i.labels || i.priority || i.planOn || (i.bucket && !agent)) {
            const planned = await plan(x, id, { ...(i.labels ? { labels: i.labels } : {}), ...(i.priority ? { priority: i.priority } : {}), ...(i.planOn ? { planOn: i.planOn } : {}), ...(i.bucket && !agent ? { bucket: i.bucket } : {}) }, o.by);
            if ("kind" in planned) throw new Rollback(planned);
          }
          const { rows } = await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ctx.ws, id]);
          return { id, identifier: identifier(Num.parse(rows[0]?.number)) };
        });
      },
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/comments",
      auth: "session",
      input: TaskComment,
      output: Posted,
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          // A resent send claims the same key, so it returns the message it already posted (before any check the first send changed).
          const key = ctx.input.request ? `chat:${t.id}:${ctx.input.request}` : undefined;
          if (key) {
            const posted = await tx.query("select ref_id from core.effects where workspace_id = $1 and effect_key = $2 and ref_id is not null", [ctx.ws, key]);
            if (posted.rows[0]) return { task: t.id, comment: z.string().parse(posted.rows[0].ref_id) };
          }
          // An answer names the wait it answers; one the task has moved past (answered, replaced) is refused, not applied.
          if (ctx.input.wait !== undefined) {
            const on = await tx.query("select waiting_on->>'wait' as wait from core.tasks where workspace_id = $1 and id = $2 and waiting_on->>'kind' = 'reply' and waiting_on->'requester'->>'kind' = 'owner' for no key update", [ctx.ws, t.id]);
            if (on.rows[0]?.wait !== ctx.input.wait) return refuse("stale", "this question was already answered or replaced");
          }
          return { task: t.id, comment: await comment(w(tx, ctx.ws), t.id, { body: ctx.input.body, by: o.by, operator: ctx.via === "mcp", ...(key ? { effect: { key, item: key } } : {}) }) };
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/aside",
      auth: "session",
      input: SideChatAsk,
      output: SideChat,
      // The owner's question about this task, in its side chat (made on the first ask, the same one after). Nothing is posted on the task and its agent is not woken.
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          const { rows: found } = await tx.query("select id from core.agents where workspace_id = $1 and key = $2", [ctx.ws, ctx.input.agent ?? "chief-of-staff"]);
          const agent = AgentId.safeParse(found[0]?.id);
          if (!agent.success) return refuse("unknown_agent", "no such teammate");
          const said = await sideChat(w(tx, ctx.ws), t.id, o.by, ctx.input.text, agent.data);
          if ("code" in said) return said;
          const { rows } = await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ctx.ws, said.task]);
          return { identifier: identifier(Num.parse(rows[0]?.number)), ...said };
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/assign",
      auth: "session",
      input: TaskAssign,
      output: Assigned,
      // Answers who held the task and where it sat, so the web's Undo hands it back without reading anything first.
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          const was = (await tx.query("select assignee_agent_id, bucket, bucket_rank, labels, priority, bucket_since::text, plan_on::text from core.tasks where workspace_id = $1 and id = $2", [ctx.ws, t.id])).rows[0];
          const held = z.object({ assignee_agent_id: z.string().nullable(), bucket: Bucket.nullable(), plan_on: z.string().nullable(), bucket_rank: z.coerce.number().nullable(), labels: z.array(z.string()), priority: Priority, bucket_since: z.string().nullable() }).parse(was);
          const agent = ctx.input.to === "me" ? undefined : AgentId.safeParse(ctx.input.to);
          if (agent && !(agent.success && (await tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and enabled and not internal", [ctx.ws, agent.data])).rowCount)) return refuse("unknown_agent", "no such teammate");
          const x = w(tx, ctx.ws);
          // A conversation is one chat per agent: a chat for a Slack thread cannot move to an agent that already has that
          // thread's chat, so the request is refused as it stands rather than aborting on the unique index.
          if (agent?.success) {
            const clash = await tx.query(
              `select 1 from core.tasks b join core.tasks a on a.workspace_id = b.workspace_id and a.id = $2
               where b.workspace_id = $1 and b.chat_agent = $3 and b.id <> a.id and b.conversation is not null and b.conversation = a.conversation`,
              [ctx.ws, t.id, agent.data],
            );
            if (clash.rowCount) throw new Rollback(refuse("chat_taken", "that teammate already has this conversation's chat"));
          }
          // The reassignment stops the previous run (A7) first, so the note is input only for the new assignee.
          await assign(x, t.id, { to: agent?.success ? { agent: agent.data } : { user: o.user }, by: o.by, authority: await authorityFor(x, o.by), needsRequest: true, ...(ctx.input.note ? { withNote: true } : {}) });
          // A reassigned chat is that agent's chat from now on (assigned to the owner it keeps its agent, as legacy did).
          if (agent?.success) await tx.query("update core.tasks set chat_agent = $3 where workspace_id = $1 and id = $2 and chat_agent is not null", [ctx.ws, t.id, agent.data]);
          // An agent whose channel chat this was no longer has it: its next message makes a new one.
          await tx.query("update core.agents set chat_task = null where workspace_id = $1 and chat_task = $2 and id is distinct from $3::uuid", [ctx.ws, t.id, agent?.success ? agent.data : null]);
          if (ctx.input.note) await comment(x, t.id, { body: ctx.input.note, by: o.by });
          return { ok: true as const, undo: { to: held.assignee_agent_id ?? "me", plan: held.assignee_agent_id === null && held.bucket ? { bucket: held.bucket, planOn: held.plan_on, rank: held.bucket_rank, labels: held.labels, priority: held.priority, since: held.bucket_since } : null } };
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/close",
      auth: "session",
      input: TaskClose,
      output: Ok,
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          await close(w(tx, ctx.ws), t.id, ctx.input.as, o.by);
          return { ok: true as const };
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/reopen",
      auth: "session",
      input: NoInput,
      output: Ok,
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          const x = w(tx, ctx.ws);
          await reopen(x, t.id, { by: o.by, authority: await authorityFor(x, o.by) });
          return { ok: true as const };
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/plan",
      auth: "session",
      input: TaskPlan,
      output: Planned,
      // Answers what it replaced, so the web's Undo is one more plan with those values.
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          const i = ctx.input;
          const b: Plan = {
            ...(i.bucket !== undefined ? { bucket: i.bucket } : {}),
            ...(i.planOn !== undefined ? { planOn: i.planOn } : {}),
            ...(i.rank !== undefined ? { rank: i.rank } : {}),
            ...(i.labels ? { labels: i.labels } : {}),
            ...(i.priority ? { priority: i.priority } : {}),
            ...(i.since !== undefined ? { since: i.since } : {}),
          };
          return plan(w(tx, ctx.ws), t.id, b, o.by);
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/edit",
      auth: "session",
      input: TaskEdit,
      output: Ok,
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          const i = ctx.input;
          return edit(w(tx, ctx.ws), t.id, { ...(i.title !== undefined ? { title: i.title } : {}), ...(i.description !== undefined ? { body: i.description } : {}), ...(i.project !== undefined ? { project: i.project } : {}), ...(i.executor !== undefined ? { executor: i.executor } : {}) }, o.by);
        }),
    }),
    route({
      method: "POST",
      path: "/api/board/order",
      auth: "session",
      input: TaskOrder,
      output: Ordered,
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const m = ctx.input.move;
          const r = await order(w(tx, ctx.ws), ctx.input.ids.map((id) => TaskId.parse(id)), o.by, m ? { task: TaskId.parse(m.task), plan: { bucket: m.bucket, ...(m.planOn !== undefined ? { planOn: m.planOn } : {}), ...(m.since !== undefined ? { since: m.since } : {}) } } : undefined);
          // The move was written before the order refused: the whole write is undone.
          if ("kind" in r && m) throw new Rollback(r);
          return r;
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/merge",
      auth: "session",
      input: TaskMerge,
      output: Ok,
      handle: (ctx) =>
        // `merge` locks both tasks in id order; locking the source here first could deadlock an opposite merge.
        asOwner(ctx, async (tx, o) => {
          const id = TaskId.safeParse(ctx.params.id);
          return id.success ? merge(w(tx, ctx.ws), id.data, TaskId.parse(ctx.input.into), o.by) : notFound("task");
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/read",
      auth: "session",
      input: NoInput,
      output: Ok,
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          return t ? markRead(w(tx, ctx.ws), o.user, t.id) : notFound("task");
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/retry",
      auth: "session",
      input: NoInput,
      output: Ok,
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          const failed = t.agent ? await tx.query("select 1 from core.pending where workspace_id = $1 and agent_id = $2 and task_id = $3 and failed_rev is not null and live_run is null", [ctx.ws, t.agent, t.id]) : undefined;
          if (!t.agent || !failed?.rowCount) return refuse("not_failed", "this task has no failed work to retry");
          await retry(w(tx, ctx.ws), t.agent, t.id, o.by);
          return { ok: true as const };
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/stop",
      auth: "session",
      input: StopRun,
      output: Stopped,
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          const stopped = await stop(w(tx, ctx.ws), t.id, o.by, "stopped by the owner", ctx.input.run ? [ctx.input.run] : undefined);
          return typeof stopped === "boolean" ? { stopped } : stopped;
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/not-right",
      auth: "session",
      input: NotRight,
      output: Posted,
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          const id = await correct(w(tx, ctx.ws), t.id, { text: ctx.input.text, user: o.user, ...(ctx.input.reply ? { reply: ctx.input.reply } : {}) });
          return typeof id === "string" ? { task: t.id, comment: id } : id;
        }),
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/attachments",
      auth: "session",
      input: TaskAttach,
      output: z.object({ id: z.string() }),
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          const bytes = Buffer.from(ctx.input.data, "base64");
          if (!bytes.length || bytes.length > 25 * 1024 * 1024) return refuse("bad_file", "a file is 1 byte to 25 MB");
          return { id: await attach(w(tx, ctx.ws), t.id, { name: ctx.input.name, mime: ctx.input.mime, bytes, by: o.by }) };
        }),
    }),
    {
      method: "GET",
      path: "/api/tasks/:id/attachments/:file",
      auth: "session",
      async raw(_req, ctx) {
        const id = uuid(ctx.params.id);
        const file = uuid(ctx.params.file);
        if (!ctx.user || !id || !file) return new Response("not found", { status: 404 });
        const { rows } = await store.pool.query("select name, mime, bytes from core.attachments where workspace_id = $1 and task_id = $2 and id = $3", [ctx.ws, id, file]);
        const f = z.object({ name: z.string(), mime: z.string(), bytes: z.instanceof(Buffer) }).safeParse(rows[0]);
        if (!f.success) return new Response("not found", { status: 404 });
        // Always a download, never rendered in the board's origin.
        const safe = /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain)$/.test(f.data.mime) ? f.data.mime : "application/octet-stream";
        return new Response(new Uint8Array(f.data.bytes), { headers: { "content-type": safe, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.data.name)}`, "x-content-type-options": "nosniff", "content-security-policy": "sandbox" } });
      },
    },
    route({
      method: "POST",
      path: "/api/tasks/:id/recurring",
      auth: "session",
      input: TaskRecurring,
      output: RecurringSet,
      async handle(ctx) {
        const { cron, tz } = ctx.input;
        // The rules a save of the schedule applies, so a new schedule is held to them too.
        const bad = scheduleProblem("cron", cron) ?? scheduleProblem("tz", tz);
        if (bad) return refuse("invalid", bad);
        // A task repeats once; changing its schedule later is a save of the schedule's own fields.
        const made = await asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          if (t.schedule) return { existing: t.schedule };
          // A task the owner holds repeats through an agent that runs each copy; an agent's own task repeats with its holder.
          const runner = t.agent ? undefined : AgentId.safeParse((await tx.query("select id from core.agents where workspace_id = $1 and id::text = $2 and enabled and not internal", [ctx.ws, ctx.input.agent ?? ""])).rows[0]?.id).data;
          if (!t.agent && !runner) return refuse("owner_task", "name the teammate that runs each copy of a task you hold");
          const made = await recur(w(tx, ctx.ws), t.id, { cron, tz, by: o.by, ...(runner ? { agent: runner } : {}) });
          return typeof made === "string" ? { schedule: made } : made;
        });
        if ("kind" in made) return made;
        if ("schedule" in made) return { schedule: made.schedule };
        const id = made.existing;
        const rows = await settings.read(ctx.ws, [
          { kind: "schedule", schedule: id, field: "cron" },
          { kind: "schedule", schedule: id, field: "tz" },
        ]);
        const changes = rows.flatMap((r) => (r.subject.kind === "schedule" && r.value !== (r.subject.field === "cron" ? cron : tz) ? [{ subject: r.subject, value: r.subject.field === "cron" ? cron : tz, base: r.rev }] : []));
        if (ctx.user && changes.length) {
          const saved = await settings.ownerSave(ctx.ws, ctx.user, changes, ctx.via);
          if ("kind" in saved) return saved;
        }
        return { schedule: id };
      },
    }),
    route({
      method: "POST",
      path: "/api/tasks/:id/recurring/stop",
      auth: "session",
      input: NoInput,
      output: RecurringStopped,
      // Only the schedule a task made for itself ends here; a module's routine is the module's to change (its settings).
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          if (!t) return notFound("task");
          return { stopped: t.schedule ? await stopRecurring(w(tx, ctx.ws), t.id, o.by) : false };
        }),
    }),
    route({
      method: "POST",
      path: "/api/schedules/:id/run",
      auth: "session",
      input: ScheduleRun,
      output: RunStarted,
      // `request` is made once per click and resent on a retry: createTask claims it as the task's effect key and makes its
      // own assignment enqueue, the only one, so a repeat returns the recorded task and enqueues nothing.
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const sid = uuid(ctx.params.id);
          const task = sid ? await runNow(w(tx, ctx.ws), sid, { request: ctx.input.request, by: o.by }) : undefined;
          return task ? { task } : notFound("schedule");
        }),
    }),
  ];

  const decisionRoutes: AnyRoute[] = [
    route({
      method: "GET",
      path: "/api/writes",
      auth: "session",
      input: z.object({ pending: z.enum(["true", "false"]).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
      output: DecisionsList,
      handle: async (ctx) => (ctx.user ? store.tx(async (tx) => ({ rows: await decisionRows(tx, ctx.ws, { pending: ctx.input.pending === "true", limit: ctx.input.limit }) })) : noOwner),
    }),
    route({
      method: "GET",
      path: "/api/writes/:id",
      auth: "session",
      input: ExplainQuery,
      output: Explanation,
      async handle(ctx) {
        if (!ctx.user) return noOwner;
        const raw = ctx.params.id ?? "";
        // An imported write opens by its own id or by the legacy record's id it came from.
        const id = await store.tx(async (tx) =>
          uuid(raw) ?? uuid(String((await tx.query("select id from core.writes where workspace_id = $1 and origin->>'legacy' = $2 limit 1", [ctx.ws, raw])).rows[0]?.id)),
        );
        if (!id) return notFound("write");
        return (await explainWrite(store, ctx.ws, id, { full: ctx.input.full === "true", ...(d.summary ? { summary: d.summary } : {}) })) ?? notFound("write");
      },
    }),
    route({
      method: "POST",
      path: "/api/decisions/:id/decide",
      auth: "session",
      input: DecisionDecide,
      output: Decided,
      handle: async (ctx): Promise<unknown> => {
        const id = uuid(ctx.params.id);
        if (!ctx.user || !id) return ctx.user ? notFound("decision") : noOwner;
        const user = ctx.user;
        return store.tx((tx) => writes.decide(tx, ctx.ws, id, { digest: ctx.input.digest, decision: ctx.input.decision, by: { user }, via: ctx.via, ...(ctx.input.reason ? { reason: ctx.input.reason } : {}), ...(ctx.input.stale ? { stale: true } : {}) }));
      },
    }),
    route({
      method: "POST",
      path: "/api/writes/:id/resolve",
      auth: "session",
      input: WriteResolve,
      output: Resolved,
      handle: async (ctx): Promise<unknown> => {
        const id = uuid(ctx.params.id);
        if (!ctx.user || !id) return ctx.user ? notFound("write") : noOwner;
        const user = ctx.user;
        return store.tx((tx) => writes.resolveUnknown(tx, ctx.ws, id, ctx.input.outcome, { user }));
      },
    }),
  ];

  const registry = (ws: WorkspaceId) => ports?.modules?.registry(ws);
  const agentIdOf = async (tx: Tx, ws: WorkspaceId, key: string | undefined) =>
    AgentId.safeParse((await tx.query("select id from core.agents where workspace_id = $1 and key = $2", [ws, key ?? ""])).rows[0]?.id).data;
  const agentRoutes: AnyRoute[] = [
    route({
      method: "GET",
      path: "/api/agents",
      auth: "session",
      input: NoInput,
      output: Agents,
      handle: async (ctx) => (ctx.user ? store.tx(async (tx) => ({ roster: await roster(tx, ctx.ws, undefined, registry(ctx.ws)), attention: await attention(tx, ctx.ws, d.work.now()) })) : noOwner),
    }),
    route({
      method: "GET",
      path: "/api/connections/added/:name/access",
      auth: "session",
      input: NoInput,
      output: ConnectionAccess,
      handle: async (ctx) => (ctx.user ? store.tx((tx) => connectionAccess(tx, ctx.ws, ctx.params.name ?? "", registry(ctx.ws))) : noOwner),
    }),
    route({
      method: "GET",
      path: "/api/agents/:key",
      auth: "session",
      input: NoInput,
      output: AgentPageOut,
      async handle(ctx) {
        if (!ctx.user) return noOwner;
        const user = ctx.user;
        const page = await store.tx((tx) => agentPageRest(tx, ctx.ws, ctx.params.key ?? "", user, d.work.now(), registry(ctx.ws)));
        if (!page) return notFound("agent");
        const id = page.profile.id;
        const subjects = (["name", "models", "enabled", "handbook", "rules", "max_parallel", "title", "description"] as const).map((field) => ({ kind: "agent" as const, agent: AgentId.parse(id), field }));
        const rows = await settings.read(ctx.ws, subjects);
        // The page's own rows carry no declarations: the agent fields are the revision API's subjects, read as they are.
        const read: SettingRow[] = rows.map((r) => ({ subject: r.subject, key: r.key, value: r.value, ...(r.default !== undefined ? { default: r.default } : {}), rev: r.rev, overridden: r.overridden, active: true }));
        return { ...page, settings: read };
      },
    }),
    route({
      method: "GET",
      path: "/api/agents/:key/chats",
      auth: "session",
      input: ChatsPage,
      output: Chats,
      async handle(ctx) {
        if (!ctx.user) return noOwner;
        return (await store.tx((tx) => chatsOf(tx, ctx.ws, ctx.params.key ?? "", ctx.input))) ?? notFound("agent");
      },
    }),
    route({
      method: "POST",
      path: "/api/chats",
      auth: "session",
      input: NewChat,
      output: NewChatOut,
      // A new chat with Aiden (or the named teammate), alongside its others: the owner's own words are its first message, and its answer the thread.
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const { rows: found } = await tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled and not internal", [ctx.ws, ctx.input.agent ?? "chief-of-staff"]);
          const agent = AgentId.safeParse(found[0]?.id);
          if (!agent.success) return refuse("unknown_agent", "no such teammate");
          const said = await startChat(w(tx, ctx.ws), agent.data, o.by, ctx.input.text, ctx.input.request);
          if ("code" in said) return said;
          const { rows } = await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ctx.ws, said.task]);
          return { identifier: identifier(Num.parse(rows[0]?.number)), ...said };
        }),
    }),
    route({
      method: "POST",
      path: "/api/chats/:id/settle",
      auth: "session",
      input: ChatSettle,
      output: ChatSettled,
      // Out of the active list once the chat is at rest, or back; anything said on it brings it back by itself.
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const t = await taskIn(tx, ctx.ws, ctx.params.id);
          return t ? settleChat(w(tx, ctx.ws), t.id, ctx.input.settled, o.by) : notFound("chat");
        }),
    }),
    route({
      method: "POST",
      path: "/api/agents/:key/chat",
      auth: "session",
      input: ChatMessage,
      output: Posted,
      // A message to a teammate is the owner's comment on that agent's chat task: the thread is the history. The first
      // message makes the chat (its creation input held, so the message's input starts the one run).
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const { rows } = await tx.query("select id from core.agents where workspace_id = $1 and key = $2", [ctx.ws, ctx.params.key ?? ""]);
          if (!rows[0]) return notFound("agent");
          const chat = await chatTask(w(tx, ctx.ws), AgentId.parse(rows[0].id), o.by);
          if (!chat) return refuse("agent_off", "this teammate is turned off");
          const t = await taskIn(tx, ctx.ws, chat);
          if (!t) return notFound("chat");
          // A resent send claims the same key, so it returns the message it already posted.
          const key = ctx.input.request ? `chat:${t.id}:${ctx.input.request}` : undefined;
          return { task: t.id, comment: await comment(w(tx, ctx.ws), t.id, { body: ctx.input.body, by: o.by, operator: ctx.via === "mcp", ...(key ? { effect: { key, item: key } } : {}) }) };
        }),
    }),
    // The agent page's Memory block: what the agent's memory holds, read-only (its memory tools change it).
    route({
      method: "GET",
      path: "/api/agents/:key/memory",
      auth: "session",
      input: NoInput,
      output: AgentMemory,
      async handle(ctx) {
        if (!ctx.user) return noOwner;
        return store.tx(async (tx) => {
          const id = await agentIdOf(tx, ctx.ws, ctx.params.key);
          if (!id) return notFound("agent");
          const m = await facts(tx, ctx.ws, id, d.work.now());
          return { facts: m.facts, updated: m.updated ? m.updated.toISOString() : null };
        });
      },
    }),
    route({
      method: "GET",
      path: "/api/agents/:key/scorecard",
      auth: "session",
      input: NoInput,
      output: Scorecard,
      handle: async (ctx) =>
        (await reading(ctx, async (tx, i) => {
          const id = await agentIdOf(tx, ctx.ws, ctx.params.key);
          return id ? scorecard(tx, ctx.ws, id, { now: i.now, tz: i.tz }) : undefined;
        })) ?? notFound("agent"),
    }),
    // Pause and stop now: the pause is the owner's save of `enabled` (Undo resumes), then each running attempt is stopped.
    route({
      method: "POST",
      path: "/api/agents/:key/stop",
      auth: "session",
      input: AgentStop,
      output: AgentStopped,
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        const id = await store.tx((tx) => agentIdOf(tx, ctx.ws, ctx.params.key));
        if (!id) return notFound("agent");
        const saved = await settings.ownerSave(ctx.ws, ctx.user, [{ subject: { kind: "agent", agent: id, field: "enabled" }, value: false, base: ctx.input.base }], ctx.via);
        if ("kind" in saved) return saved;
        let stopped = 0;
        // One transaction per attempt, so a stop never holds two tasks' locks.
        // The one Stop, naming each run: an agent turned off keeps the input those runs were handling owed for when it is back.
        const { rows } = await store.pool.query("select id, task_id from core.attempts where workspace_id = $1 and agent_id = $2 and state = 'running' order by started_at", [ctx.ws, id]);
        for (const r of rows) {
          const done = await asOwner(ctx, (tx, o) => stop(w(tx, ctx.ws), TaskId.parse(r.task_id), o.by, "stopped by the owner", [z.string().parse(r.id)]));
          if (typeof done !== "boolean") return done;
          if (done) stopped++;
        }
        return { revision: saved.revision, stopped };
      },
    }),
    // Teammates: the agents the loaded modules declare with a `teammate:` block, on the team or not.
    route({
      method: "GET",
      path: "/api/teammates",
      auth: "session",
      input: NoInput,
      output: Teammates,
      handle: async (ctx) => (ctx.user ? store.tx((tx) => teammates(tx, ctx.ws, registry(ctx.ws), ports?.modules?.catalogue?.())) : noOwner),
    }),
    // Setting a teammate up: once it is on the team, its own paused routines and its staff's in its module resume, as the
    // owner's one settings save (Undo pauses them again).
    route({
      method: "POST",
      path: "/api/teammates/:ref/start",
      auth: "session",
      input: NoInput,
      output: TeammateStarted,
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        const user = ctx.user;
        // Setting a teammate up waits for a model, as chat does ("Connect a model first"), so its schedules stay paused until then.
        if (!ports?.status) return refuse("not_wired", "the connection status is not available in this build");
        if (!(await ports.status.facts(ctx.ws)).model.ready) return refuse("model_not_ready", "Connect a model first");
        const found = await store.tx(async (tx) => {
          const row = (await teammates(tx, ctx.ws, registry(ctx.ws))).rows.find((r) => r.ref === ctx.params.ref);
          if (!row) return notFound("teammate");
          if (!row.onTeam) return refuse("not_on_team", `${row.name} isn't on the team yet: turn on ${row.module} first`);
          const keys = [row.key, ...row.staff];
          const { rows } = await tx.query(
            `select s.id, coalesce((select r.rev from core.subject_revs r where r.workspace_id = s.workspace_id and r.subject_key = 'schedule:' || s.id || ':paused'), 0) as rev
             from core.schedules s join core.agents g on g.workspace_id = s.workspace_id and g.id = s.agent_id
             where s.workspace_id = $1 and s.module = $2 and s.paused and g.key = any($3) order by s.key`,
            [ctx.ws, row.module, keys],
          );
          const agents = (await tx.query("select id from core.agents where workspace_id = $1 and key = any($2)", [ctx.ws, keys])).rows.map((r) => AgentId.parse(r.id));
          return { trial: { module: row.module, agents }, paused: rows.map((r) => z.object({ id: z.string(), rev: z.coerce.number() }).parse(r)) };
        });
        if ("kind" in found) return found;
        if (found.paused.length) {
          const saved = await settings.ownerSave(ctx.ws, user, found.paused.map((s) => ({ subject: { kind: "schedule" as const, schedule: s.id, field: "paused" as const }, value: false, base: s.rev })), ctx.via);
          if ("kind" in saved) return saved;
        }
        // The first look of the teammate's routines, once ever (its marker is the receipt); a refused save above files nothing.
        // Start is idempotent: if the kernel stops right here, pressing it again files it.
        await store.tx((tx) => runTrial(w(tx, ctx.ws), found.trial.module, found.trial.agents));
        return { resumed: found.paused.length };
      },
    }),
    // The first look of a teammate: where its trial stands and what it filed (the Board polls it while the look runs).
    route({
      method: "GET",
      path: "/api/teammates/:ref/trial",
      auth: "session",
      input: NoInput,
      output: TeammateTrial,
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        return store.tx(async (tx) => {
          const row = (await teammates(tx, ctx.ws, registry(ctx.ws))).rows.find((r) => r.ref === ctx.params.ref);
          return row ? trialOf(tx, ctx.ws, [row.key, ...row.staff], row.module) : notFound("teammate");
        });
      },
    }),
    // Retry of a first look that did not finish: its failed trial routines run again, once per press.
    route({
      method: "POST",
      path: "/api/teammates/:ref/retry",
      auth: "session",
      input: NoInput,
      output: TeammateRetried,
      async handle(ctx): Promise<unknown> {
        if (!ctx.user) return noOwner;
        return store.tx(async (tx) => {
          const row = (await teammates(tx, ctx.ws, registry(ctx.ws))).rows.find((r) => r.ref === ctx.params.ref);
          if (!row) return notFound("teammate");
          if (!row.onTeam) return refuse("not_on_team", `${row.name} isn't on the team yet: turn on ${row.module} first`);
          const agents = (await tx.query("select id from core.agents where workspace_id = $1 and key = any($2)", [ctx.ws, [row.key, ...row.staff]])).rows.map((r) => AgentId.parse(r.id));
          return { retried: await retryTrial(w(tx, ctx.ws), row.module, agents) };
        });
      },
    }),
    route({
      method: "GET",
      path: "/api/modules/:name/contents",
      auth: "session",
      input: NoInput,
      output: ModuleContents,
      async handle(ctx) {
        if (!ctx.user) return noOwner;
        return (await store.tx((tx) => moduleContents(tx, ctx.ws, ctx.params.name ?? "", registry(ctx.ws)))) ?? notFound("module");
      },
    }),
  ];

  const insight: AnyRoute[] = [
    route({
      method: "GET",
      path: "/api/home",
      auth: "session",
      input: NoInput,
      output: Home,
      async handle(ctx) {
        const i = await readIn(ctx);
        if ("kind" in i) return i;
        const status = await ports?.status?.facts(ctx.ws).catch(() => undefined);
        const today = await ports?.today?.today(ctx.ws, i.user);
        return store.tx(async (tx) => {
          await tx.query("set transaction isolation level repeatable read read only");
          return homeRead(tx, { ws: ctx.ws, user: i.user, now: i.now, status, today: today?.today, todayRead: today?.read, order: teammateOrder(registry(ctx.ws)), staff: teammateStaff(registry(ctx.ws)), reg: registry(ctx.ws) });
        });
      },
    }),
    route({
      method: "GET",
      path: "/api/home/needs",
      auth: "session",
      input: NeedsPage,
      output: Needs,
      // Home shows the newest ten; "View all" pages through the rest.
      handle: (ctx) => reading(ctx, (tx, i) => needs(tx, ctx.ws, i.user, i.now, { offset: ctx.input.offset, limit: ctx.input.limit })),
    }),
    route({
      method: "POST",
      path: "/api/home/snooze",
      auth: "session",
      input: HomeSnooze,
      output: Ok,
      handle: (ctx) => asOwner(ctx, (tx, o) => snooze(w(tx, ctx.ws), o.user, ctx.input.ref, ctx.input.until === null ? null : new Date(ctx.input.until))),
    }),
    route({
      method: "POST",
      path: "/api/home/seen",
      auth: "session",
      input: HomeSeen,
      output: Ok,
      handle: (ctx) => asOwner(ctx, (tx, o) => seen(w(tx, ctx.ws), o.user, BigInt(ctx.input.position))),
    }),
    route({
      method: "POST",
      path: "/api/get-started",
      auth: "session",
      input: NoInput,
      output: Ok,
      // The workspace row's lock (no key update, so it never blocks a task insert's key check) orders concurrent finishes: the first enqueues the after_setup runs, the rest find it done.
      // Without the runner nothing is marked, so a later finish with it still runs them.
      handle: (ctx) =>
        asOwner(ctx, async (tx, o) => {
          const runner = ports?.afterSetup;
          if (!runner) return refuse("not_wired", "the after-setup runner is not available in this build");
          const { rows } = await tx.query("select onboarded_at from core.workspaces where id = $1 for no key update", [ctx.ws]);
          if (rows[0]?.onboarded_at) return { ok: true as const };
          await runner.runAfterSetup(tx, ctx.ws, o.by);
          await tx.query("update core.workspaces set onboarded_at = $2 where id = $1", [ctx.ws, d.work.now()]);
          return { ok: true as const };
        }),
    }),
    route({
      method: "POST",
      path: "/api/get-started/skip",
      auth: "session",
      input: GetStartedSkip,
      output: Ok,
      handle: (ctx) => asOwner(ctx, (tx, o) => skipStep(w(tx, ctx.ws), o.user, ctx.input.step, ctx.input.skipped)),
    }),
    route({
      method: "POST",
      path: "/api/get-started/tips",
      auth: "session",
      input: GetStartedTips,
      output: Ok,
      handle: (ctx) => asOwner(ctx, (tx, o) => tips(w(tx, ctx.ws), o.user, ctx.input)),
    }),
    route({
      method: "GET",
      path: "/api/refs",
      auth: "session",
      input: RefsQuery,
      output: Refs,
      handle: async (ctx) => {
        if (!ctx.user) return noOwner;
        // A reference is a prefix and this board's task number: an old link's prefix reads as this board's.
        const wanted = [...new Set(ctx.input.ids.split(",").map((s) => s.trim()))].flatMap((id) => {
          const n = /^[A-Za-z][A-Za-z0-9]{0,9}-(\d{1,7})$/.exec(id)?.[1];
          return n ? [{ id, n: Number(n) }] : [];
        }).slice(0, 100);
        const { rows } = await store.pool.query("select number, status, title from core.tasks where workspace_id = $1 and number = any($2::bigint[])", [ctx.ws, wanted.map((w) => w.n)]);
        const found = new Map(rows.map((r) => [Number(r.number), z.object({ status: z.enum(["open", "waiting_owner", "done", "cancelled"]), title: z.string() }).parse(r)]));
        return Object.fromEntries(wanted.flatMap((w) => { const t = found.get(w.n); return t ? [[w.id, t]] : []; }));
      },
    }),
    route({
      method: "GET",
      path: "/api/search",
      auth: "session",
      input: SearchQuery,
      output: SearchResult,
      // Each call bills its query embedding under its own request id; without an embedder the answer is keyword-only.
      async handle(ctx) {
        if (!ctx.user) return noOwner;
        const p = ports?.search;
        const { q, limit, offset, filter } = ctx.input;
        return p ? searchTasks(store, p, ctx.ws, q, { limit, offset, filter, requestId: randomUUID() }) : store.tx((tx) => search(tx, ctx.ws, q, { limit, offset, filter, vector: null, model: "" }));
      },
    }),
    // Graduation's release proof: the owner's session only, for the release that runs (a candidate is proved where it runs).
    route({
      method: "POST",
      path: "/api/box-proof",
      auth: "session",
      input: BoxProofAsk,
      output: BoxProofs,
      handle: async (ctx) => {
        if (!ctx.user) return noOwner;
        const p = ports?.boxProof;
        if (!p) return refuse("not_wired", "the release proof is not available in this build");
        if (ctx.input.release !== p.release) return refuse("wrong_release", `this server runs ${p.release}`);
        const r = await p.ask();
        return { release: p.release, notConfigured: r.notConfigured, routes: r.proofs.map(proofRow) };
      },
    }),
    route({
      method: "GET",
      path: "/api/box-proof",
      auth: "session",
      input: BoxProofQuery,
      output: BoxProofs,
      handle: async (ctx) => {
        if (!ctx.user) return noOwner;
        const p = ports?.boxProof;
        if (!p) return refuse("not_wired", "the release proof is not available in this build");
        if (ctx.input.release !== p.release) return refuse("wrong_release", `this server runs ${p.release}`);
        return { release: p.release, notConfigured: false, routes: (await p.results()).map(proofRow) };
      },
    }),
    route({
      method: "GET",
      path: "/api/models",
      auth: "session",
      input: NoInput,
      output: ModelCatalog,
      handle: async (ctx) => {
        if (!ctx.user) return noOwner;
        const c = ports?.models?.catalog();
        if (!c) return refuse("not_wired", "the model catalog is not available in this build");
        if (c === "cold") return refuse("not_ready", "the model list isn't loaded yet; try again in a moment");
        // Newest first (a list with no release time last, by id); a provider's missing field is null or false, not a guess.
        const models = c.models
          .map(({ created, context, name, tools, reasoning, ...price }) => ({ ...price, name: name ?? price.id, context: context ?? null, created: created === undefined ? null : new Date(created * 1000).toISOString(), tools: tools ?? false, reasoning: reasoning ?? false }))
          .sort((a, b) => (b.created ?? "").localeCompare(a.created ?? "") || a.id.localeCompare(b.id));
        return { provider: c.provider, models };
      },
    }),
    route({
      method: "GET",
      path: "/api/costs",
      auth: "session",
      input: CostsWindow,
      output: CostLedger,
      handle: (ctx) =>
        reading(ctx, async (tx, i) => {
          const win = costsWindow(i.now, ctx.input);
          return "kind" in win ? win : costLedger(tx, ctx.ws, { ...win, now: i.now, limits: i.limits, tz: i.tz });
        }),
    }),
    route({
      method: "GET",
      path: "/api/costs/top",
      auth: "session",
      input: CostsWindow.extend({ agent: z.uuid().optional(), model: z.string().min(1).max(200).optional() }),
      output: CostTop,
      handle: (ctx) =>
        reading(ctx, async (tx, i) => {
          const win = costsWindow(i.now, ctx.input);
          if ("kind" in win) return win;
          if (!ctx.input.agent === !ctx.input.model) return refuse("bad_focus", "name one agent or one model");
          return costTop(tx, ctx.ws, { ...win, now: i.now, limits: i.limits, tz: i.tz, ...(ctx.input.agent ? { agent: ctx.input.agent } : {}), ...(ctx.input.model ? { model: ctx.input.model } : {}) });
        }),
    }),
    route({
      method: "GET",
      path: "/api/flow",
      auth: "session",
      input: z.object({ days: z.coerce.number().int().min(1).max(14).default(7), limit: z.coerce.number().int().min(1).max(200).default(50) }),
      output: Flow,
      handle: async (ctx) => (ctx.user ? store.tx((tx) => flow(tx, ctx.ws, { since: new Date(d.work.now().getTime() - ctx.input.days * Day), now: d.work.now(), limit: ctx.input.limit, declared: declaredJourneys(registry(ctx.ws)?.modules.values() ?? []) })) : noOwner),
    }),
    route({
      method: "GET",
      path: "/api/attempts/:id",
      auth: "session",
      input: NoInput,
      output: RunTrace,
      async handle(ctx) {
        if (!ctx.user) return noOwner;
        return (await store.tx((tx) => trace(tx, ctx.ws, ctx.params.id ?? ""))) ?? notFound("attempt");
      },
    }),
  ];

  // Sources: phase 4's functions through a port; a function it lacks refuses rather than guessing.
  const sources = ports?.sources;
  const unwired = refuse("not_wired", "sources are not connected in this build");
  const sourceRoutes: AnyRoute[] = [
    route({
      method: "GET",
      path: "/api/why",
      auth: "session",
      input: WhyInput,
      output: Why,
      handle: async (ctx) => {
        const whyNot = sources?.whyNot;
        return !ctx.user ? noOwner : !whyNot ? unwired : { hits: await store.tx((tx) => whyNot(tx, ctx.ws, ctx.input.q, { limit: ctx.input.limit })) };
      },
    }),
    route({
      method: "POST",
      path: "/api/sources/:source/:account/:scope/resync",
      auth: "session",
      input: NoInput,
      output: Ok,
      // The owner check commits first: the resync calls the vendor, which never runs inside a transaction.
      handle: async (ctx) => {
        if (!sources) return unwired;
        const o = await asOwner(ctx, async () => ({ ok: true as const }));
        if ("kind" in o) return o;
        return (await sources.resync(ctx.ws, ctx.params.source ?? "", ctx.params.account ?? "", ctx.params.scope ?? "")) ?? { ok: true as const };
      },
    }),
    route({
      method: "POST",
      path: "/api/subscriptions/:id/resync",
      auth: "session",
      input: NoInput,
      output: Ok,
      handle: async (ctx) => {
        const resync = sources?.resyncSubscription;
        return !resync ? unwired : asOwner(ctx, async (tx, o) => (await resync(tx, ctx.ws, ctx.params.id ?? "", o.by)) ?? { ok: true as const });
      },
    }),
    route({
      method: "POST",
      path: "/api/subscriptions/:id/replay",
      auth: "session",
      input: Replay,
      output: Ok,
      handle: async (ctx) => {
        const replay = sources?.replay;
        if (!replay) return unwired;
        // The owner check commits first: a replay delivers the event in the consumer's own transactions.
        const o = await asOwner(ctx, async (_tx, owner) => owner);
        if ("kind" in o) return o;
        return (await replay(ctx.ws, ctx.params.id ?? "", BigInt(ctx.input.position), o.by)) ?? { ok: true as const };
      },
    }),
  ];

  return [...insight, ...taskRoutes, ...decisionRoutes, ...agentRoutes, ...sourceRoutes, ...settingsRoutes(d)];
}

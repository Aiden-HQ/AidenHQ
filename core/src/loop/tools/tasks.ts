import { z } from "zod";
import { AgentId, STANDING, TaskId } from "../../kinds/index.ts";
import { recordBoardPage } from "../../notify/index.ts";
import type { Store } from "../../store/index.ts";
import { alertOnly, annotateClosedTasks, assign, checkOwnerCall, comment, fleetWork, ownerGate, questionRoute, reopen, startsWork, subjectOf, unblock, type AttemptCtx } from "../../work/index.ts";
import { ownerHolder, resolveHolder } from "../assignee.ts";
import { fence } from "../fence.ts";
import { error, formMarker, maskedError, ok, infoByNumber, type Handlers } from "../core-kit.ts";
import { scheduled } from "../scheduled.ts";

// The core's own task tools: filing, commenting on, moving, asking on, closing and waiting on a task, and reporting on its
// parent. Each is a local action keyed by its step name, so a replay acts once.

const CHECK_AFTER_MS = 30 * 60_000;
const NO_START = "commented, but it starts no work there: only that task's asker, the owner or a fleet overseer do. Ask them to pass it on if it should change the work.";

export const TASK_HANDLERS = {
  task_create: async ({ e, a, store, ws, name }, p) => {
    // The parent is this run's task or one assigned to the caller, never someone else's.
    let parent: TaskId | undefined;
    if (p.parent !== undefined) {
      const t = (await store.tx((tx) => tx.query("select id, assignee_agent_id from core.tasks where workspace_id = $1 and number = $2", [ws, p.parent]))).rows[0];
      if (!t) return error("unknown_task", `no task #${p.parent}`);
      if (t.id !== a.task && t.assignee_agent_id !== a.agent) return error("parent_not_yours", "parent must be this task or a task assigned to you");
      parent = TaskId.parse(t.id);
    }
    // Left out, the task goes to the owner's board; named, the one resolver reads the name.
    const named = p.assignee;
    const held = named === undefined ? await ownerHolder(store, ws) : await resolveHolder(store, ws, named, a.agent);
    if (!("found" in held)) return error(held.code, held.error);
    const assignee = held.found;
    // A standing task is the caller's own long-lived one (a log it appends to between runs): no other holder may be given it.
    if (p.standing === true && !("agent" in assignee && assignee.agent === a.agent)) {
      return error("standing_not_self", "`standing: true` marks a long-lived task the calling agent keeps itself: name the caller as `assignee` (or use \"me\")");
    }
    // A heads-up the owner's operator posted into the chat is no ask of the owner: filing it back to them is noise on their board.
    // A typed `owner` call is a different thing, a need only the owner can act on, so it still files when live state backs it
    // (`checkOwnerCall`, which `ownerGate` runs for fleet work but a chat run skips): never on the agent's say-so.
    if (e.chat && "user" in assignee && operatorOnly(await a.inputsNow())) {
      const call = p.owner;
      if (!call) return error("operator_post", "this run was woken only by a post from the owner's operator, so it files nothing for the owner: answer in the chat, or file the work for an agent (name `assignee`)");
      const bad = await store.tx((tx) => checkOwnerCall(tx, ws, call));
      if (bad) return error(bad.code, bad.why);
    }
    // The owner-decision marker is the Steward's, for its own manager: a release authorization or another call the owner's
    // standing decisions reserve, where none of the four `owner` classes fits.
    if (p.owner_decision === true) {
      const settler = z.object({ id: AgentId, reports_to: AgentId.nullable() }).optional().parse(
        (await store.tx((tx) => tx.query("select id, reports_to from core.agents where workspace_id = $1 and settler and enabled order by id limit 1", [ws]))).rows[0],
      );
      if (!settler || settler.id !== a.agent) return error("not_settler", "`owner_decision` is the Fleet Steward's: only the workspace's enabled settler marks a task so an ask reaches the owner");
      if (!("agent" in assignee) || assignee.agent !== settler.reports_to) return error("not_manager", "`owner_decision` files for the agent the settler reports to");
      if (p.owner !== undefined) return error("owner_call_given", "`owner_decision` is for a call no `owner` class covers: leave `owner` out");
    }
    // An agent's task starts its run at once, so its brief can't follow in a later edit: an empty one is refused, not filed.
    if ("agent" in assignee && !p.body?.trim()) return error("no_body", "an agent's task needs its brief in `body` (what to do and what done looks like): nothing was filed, so call task_create again with it");
    // The push gate, asked when the task is filed (security work only): a fix task for a repo whose security fix PRs are off would
    // be built and refused at its push. For an agent it is refused here, naming where the finding goes; for the owner (where the
    // refusal sends it) the task is filed as asked, deduplicated only by the agent's own `marker` (a repo is not a finding).
    const gate = e.filing ? await e.filing({ ws, task: a.task }, `${p.title}\n${p.body ?? ""}`) : undefined;
    if (gate && "agent" in assignee) {
      const route = gate.productOnly
        ? "hand a published advisory upstream: file it with `github_product_issue` or comment on an open tracker issue with `github_issue_comment`; report an unpatched vulnerability in the product's own code, or a non-public or exploit-sensitive detail, privately to the owner (SECURITY.md). Without either GitHub tool, leave `assignee` out so one task goes to the owner's board to hand it upstream. If the work also changes another repository, file that part as its own task without naming these repositories."
        : "leave `assignee` out, so one task goes to the owner's board for the finding. If the work also changes another repository, file that part as its own task without naming these repositories.";
      return maskedError("security_prs_off", `${gate.words}. Nothing was filed: ${route}`);
    }
    const alert = alertOnly(p.owner, "send it with notify (`kind: alert`); task_create files work, not an alert");
    if (alert) return error(alert.code, alert.why);
    // `report` reaches the owner's board only from the run a schedule started, and only as an owner task. A flag that cannot
    // apply is refused, never silently dropped.
    const reports = p.report === true;
    if (reports && !("user" in assignee)) return error("not_owner_task", "`report` files the report a schedule asked for on the owner's board: name no assignee");
    const scheduledRun = reports && (parent === undefined || parent === a.task) && scheduled(a.inputs);
    if (reports && !scheduledRun) return error("not_scheduled", "`report` files a report a schedule asked for, under this task: this run was not started by one, or the parent is another task");
    // A task on the owner's board from fleet work is the same word to the owner as a notice or a question: it passes the same gate,
    // for the run's task and for the parent it names. The gate runs inside the filing's own journaled step (see `file` in
    // work/attempt.ts), so a replay returns the first answer. A filing the security policy sent here (`gate`: the repository takes
    // no fix PR) is allowed its no-call route only; a call it supplies is still checked. A `report` from a run a schedule filed is
    // the owner's own schedule, as for `notify`.
    let check: Parameters<AttemptCtx["fileChecked"]>[2] | undefined;
    let boardPage: { source: string; text: string; subject: string } | undefined;
    if ("user" in assignee && !scheduledRun) {
      // A plain outage call (no need, no write) is the one the gate dedupes by page: the owner's board task is that page.
      const outage = p.owner?.class === "access" && p.owner.need === undefined && p.owner.write === undefined;
      const subject = outage ? subjectOf(p.owner) : undefined;
      if (subject) boardPage = { source: `core:owner-task:${a.effectKey(name)}`, text: p.title, subject };
      check = async (w) => {
        const noCall = gate ? "security-filing" as const : undefined;
        const bad = (await ownerGate(w.tx, ws, { task: a.task, agent: a.agent, call: p.owner, asks: true, ...(noCall ? { noCall } : {}) })) ?? (parent ? await ownerGate(w.tx, ws, { task: parent, call: p.owner, asks: true, ...(noCall ? { noCall } : {}) }) : undefined);
        return bad;
      };
    }
    const marker = p.marker;
    // A task the owner holds is what they read (the daily brief is one): a closed task it names carries its status now.
    const owned = "user" in assignee;
    const title = owned ? await store.tx((tx) => annotateClosedTasks(tx, ws, p.title)) : p.title;
    const body = owned && p.body ? await store.tx((tx) => annotateClosedTasks(tx, ws, p.body ?? "")) : p.body;
    const fields = { title, needsRequest: true as const, ...(body ? { body } : {}), assignee, ...(p.project ? { project: p.project } : {}), ...(p.markers ? { markers: p.markers } : {}), ...(p.priority ? { priority: p.priority } : {}), ...(p.labels?.length ? { labels: p.labels } : {}), ...(parent ? { parent } : {}), ...(p.owner_decision === true ? { ownerDecision: true } : {}), ...(p.standing === true ? { standing: true } : {}) };
    // Idempotent per `marker`: under the numbering lock, the task already carrying it comes back unchanged.
    // Every filing goes through the one journaled step; a task that needs no owner gate carries a no-op check.
    const gateCheck = check ?? (async () => undefined);
    const after: Parameters<AttemptCtx["fileChecked"]>[3] = boardPage
      ? async (w, id) => {
          const fleet = (await fleetWork(w.tx, ws, a.task, a.agent)) || (parent !== undefined && (await fleetWork(w.tx, ws, parent)));
          if (fleet && boardPage) await recordBoardPage(w.tx, ws, { ...boardPage, task: id });
        }
      : undefined;
    let id: TaskId;
    if (marker) {
      const f = await a.fileChecked(name, { ...fields, dedupe: { marker, related: p.related_markers ?? [], closed: p.dedupe_closed === true } }, gateCheck, after);
      if ("kind" in f) return error(f.code, f.why);
      if (f.prior) {
        const note = f.prior.recorded ? "" : ` Your marker is not on it (another agent filed it): comment there with this item's source, and find the task by the related marker next time.`;
        return ok(`deduplicated: task #${f.prior.number} (${f.prior.status}) already carries this item; no new task. Comment on it with task_comment only for genuinely new information.${note}`);
      }
      id = f.id;
    } else {
      const made = await a.fileChecked(name, fields, gateCheck, after);
      if ("kind" in made) return error(made.code, made.why);
      id = made.id;
    }
    e.counters.created++;
    const n = await numberOf(store, ws, id);
    // Work filed from the chat gets a check of its own half an hour later; owner messages never run it early. A standing
    // task is intentional idle, so it gets none: a check would report it as still open, which is what it is.
    if (e.chat && p.standing !== true) await a.remind(`${name}:check`, { due: new Date(e.now().getTime() + CHECK_AFTER_MS), note: `check task #${n}`, body: checkBody(n), check: id });
    return ok(`created task #${n}`);
  },
  task_comment: async ({ e, a, store, ws, name }, p) => {
    const t = p.task === undefined ? { id: a.task, number: 0, status: "open" } : await store.tx((tx) => infoByNumber(tx, ws, p.task ?? 0));
    if (!t) return error("unknown_task", `no task #${p.task}`);
    // A run's comment on its own task is part of the run's one post, which lands when the run ends: one post per run, in code.
    // A chat's reply goes out to its conversation, so a chat's comment stays a comment on the task.
    if (t.id === a.task && !e.chat && !p.note && !p.reopen) {
      // Under the attempt's fence, as the comment would be: a run that lost its task is answered as one.
      await a.act(name, async () => "part of the reply");
      return { text: "this is the task you are running on: these words are part of your one reply here, posted when your run ends, so don't repeat them in your final message (`note: true` posts a line for the record now)", reply: p.body };
    }
    // One keyed action, the status read under the task's lock, so a retry replays its first answer. `reopen`: a closed task the caller asked for opens again, the comment its new request; only the owner's word
    // reopens a task otherwise.
    const said = await a.act(name, async (w, by) => {
      const { rows } = await w.tx.query("select status, assignee_agent_id from core.tasks where workspace_id = $1 and id = $2 for no key update", [ws, t.id]);
      const now = z.object({ status: z.string(), assignee_agent_id: AgentId.nullable() }).parse(rows[0]);
      const shut = now.status;
      const closed = shut === "done" || shut === "cancelled";
      // Whoever's comment starts work there may take it up, the comment then the assignee's request; its own assignee asks nothing of itself.
      const starts = await startsWork(w, t.id, a.agent);
      // The assignee's own comment on another task that is parked: it is new input, so the parked item runs once with it.
      const requeue =
        !p.note && t.id !== a.task && now.assignee_agent_id === a.agent &&
        ((await w.tx.query("select 1 from core.pending where workspace_id = $1 and agent_id = $2 and task_id = $3 and failed_rev is not null and live_run is null", [ws, a.agent, t.id])).rowCount ?? 0) > 0;
      if (closed && p.reopen) {
        // A check-in (a scheduled task's run) comments on its agent's other tasks as new input, as the comment itself does.
        const own = await w.tx.query(
          `select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and t.assignee_agent_id = $3 and not (t.created_by->>'kind' = 'agent' and t.created_by->>'agent' = $3::text)
             and not exists (select 1 from core.tasks r where r.workspace_id = t.workspace_id and r.id = $4 and r.id <> t.id and r.created_by->>'kind' = 'schedule')`,
          [ws, t.id, a.agent, a.task],
        );
        if (!starts || own.rowCount) return { error: `task #${t.number} is not one you asked for, so your comment can't take it up: ask whoever asked for it, or file a new task for anything still wanted` };
        // Opened first, so the comment that follows is the assignee's new request, as any delegator's comment is.
        await reopen(w, t.id, { by: by.actor, authority: by.authority });
      }
      await comment(w, t.id, { body: p.body, by: by.actor, effect: by.effect, ...(p.note ? { attach: true } : {}), ...(requeue ? { requeue: true } : {}) });
      if (p.note) return { ok: "noted: it wakes no one" };
      if (closed && p.reopen) return { ok: `commented, and task #${t.number} is open again: its agent is woken with your comment` };
      // The status after the comment: the owner's word reopens a closed task, an agent's does not.
      const after = z.string().parse((await w.tx.query("select status from core.tasks where workspace_id = $1 and id = $2", [ws, t.id])).rows[0]?.status);
      if (after === "done" || after === "cancelled") return { ok: `commented, but task #${t.number} is ${after} and stays closed; to take it up again, comment with \`reopen: true\` on a task you asked for, or file a new task` };
      return { ok: starts ? "commented" : NO_START };
    });
    // A string is a result journaled before the two paths became one: a retry replays it.
    const r = z.string().or(z.object({ ok: z.string() })).or(z.object({ error: z.string() })).parse(said);
    if (typeof r === "string") return ok(r);
    return "ok" in r ? ok(r.ok) : error("not_delegated", r.error);
  },
  report: async ({ a, store, ws, name }, p) => {
    const parent = (await store.tx((tx) => tx.query("select parent_id from core.tasks where workspace_id = $1 and id = $2", [ws, a.task]))).rows[0]?.parent_id;
    // A task with no parent (your chat, a task of your own) has nowhere else to report: the words are this run's reply here.
    if (!parent) return { text: "this task is part of no other task, so this is your reply here; end with exactly NO_REPLY unless you have more to say", reply: p.body };
    await a.notice(name, p.body, TaskId.parse(parent));
    return ok("reported");
  },
  task_assign: async ({ a, store, ws, name }, p) => {
    const t = await store.tx((tx) => infoByNumber(tx, ws, p.task));
    if (!t) return error("unknown_task", `no task #${p.task}`);
    const own = t.id === a.task || t.parent_id === a.task;
    // The settler settles stuck work with its delegator's authority: it may move any open task, not only its own.
    const settler = await isSettler(store, ws, a.agent);
    if (!own && !settler) return error("not_yours", "you can reassign only this task or a task under it");
    if (p.unblock && !settler) return error("not_the_settler", "only the fleet's settler drops a task's blockers");
    // A chat or a feed belongs to its agent: hand the work over as a task under it instead.
    if (await standingTask(store, ws, t.id)) return error("standing_task", "a chat or a feed stays with its agent; create a task for the other agent instead");
    const target = p.to === undefined ? undefined : await resolveHolder(store, ws, p.to, a.agent, { owner: false });
    if (target && !("found" in target)) return error(target.code, target.error);
    const to = target && "agent" in target.found ? target.found.agent : undefined;
    if (p.to === undefined && p.comment === undefined) return error("bad_args", "name the agent it goes to (`to`), or put it back in work with its agent with a `comment`");
    // A plain move is the step it always was (`assign:<name>`), so a call journaled before this tool took a comment replays as itself.
    if (to && p.comment === undefined && !p.unblock) {
      // The settler moves open tasks only, an owner-held one included; the step checks again under its lock.
      if (!own && (t.status === "done" || t.status === "cancelled")) return error("closed_task", `task #${t.number} is ${t.status}: a closed task stays closed, and new work is a new task`);
      // A route always carries the decision: a task the owner holds goes to an agent with the comment that says why.
      if (!own && t.assignee_agent_id === null) return error("comment_needed", `task #${t.number} is with the owner: say in a \`comment\` what is decided and what the agent does`);
      const refused = await a.assign(name, t.id, to);
      if (refused) return error(refused.code, refused.why);
      return ok(`task #${t.number} reassigned to ${p.to}`);
    }
    // One keyed action: the move first (a refused move wakes nobody), then the blockers, then the comment that wakes the agent.
    const said = await a.act(name, async (w, by) => {
      const { rows } = await w.tx.query("select status, assignee_agent_id from core.tasks where workspace_id = $1 and id = $2 for no key update", [ws, t.id]);
      const now = z.object({ status: z.string(), assignee_agent_id: AgentId.nullable() }).parse(rows[0]);
      // The settler's role is read again under its row's lock, held to commit: a role lost meanwhile moves nothing.
      const settles = !own || p.unblock ? ((await w.tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled for share", [ws, a.agent])).rowCount ?? 0) > 0 : false;
      if ((!own || p.unblock) && !settles) return { code: "not_the_settler", error: "only the fleet's settler moves another agent's task or drops its blockers" };
      // A comment on a closed task would open it again: a closed one stays closed, whoever moves it.
      if ((!own || p.comment) && (now.status === "done" || now.status === "cancelled")) return { code: "closed_task", error: `task #${t.number} is ${now.status}: a closed task stays closed, and new work is a new task` };
      // A task the owner holds moves with the comment that says why, whichever way it is asked.
      if (!own && !now.assignee_agent_id && p.comment === undefined) return { code: "comment_needed", error: `task #${t.number} is with the owner: say in a \`comment\` what is decided and what the agent does` };
      const agent = to ?? now.assignee_agent_id;
      if (!agent) return { code: "no_agent", error: `task #${t.number} is with the owner: name the agent it goes to (\`to\`)` };
      const enabled = await w.tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and enabled", [ws, agent]);
      if (!enabled.rowCount) return { code: "agent_off", error: `task #${t.number}'s agent is off: name an enabled agent it goes to (\`to\`)` };
      // Back in work with the agent that holds it: no move (its pending input stays owed); the comment is the new input.
      if (agent !== now.assignee_agent_id) {
        // The comment is the agent's wake only where the caller's words start work there (its asker or an overseer); otherwise the
        // move itself wakes the agent, and the comment is there to read.
        const starts = p.comment !== undefined && (settles || (await startsWork(w, t.id, a.agent))) && now.assignee_agent_id !== a.agent;
        const moved = await assign(w, t.id, { to: { agent }, by: by.actor, authority: by.authority, needsRequest: true, ...(starts ? { withNote: true } : {}) });
        if ("kind" in moved) return { code: moved.code, error: moved.why };
      }
      const freed = p.unblock ? await unblock(w, t.id) : 0;
      if (p.comment) await comment(w, t.id, { body: p.comment, by: by.actor, effect: by.effect, ...(t.id !== a.task ? { requeue: true } : {}) });
      const key = z.string().parse((await w.tx.query("select key from core.agents where workspace_id = $1 and id = $2", [ws, agent])).rows[0]?.key);
      return { ok: `task #${t.number} ${to ? "reassigned to" : "back in work with"} ${key}${p.unblock ? `, ${freed} blocker${freed === 1 ? "" : "s"} dropped` : ""}` };
    });
    const r = z.object({ ok: z.string() }).or(z.object({ code: z.string(), error: z.string() })).parse(said);
    return "ok" in r ? ok(r.ok) : error(r.code, r.error);
  },
  ask: async ({ a, ws, name, read }, p) => {
    const route = await read((tx) => questionRoute({ tx, ws }, a.task, p.owner));
    if ("kind" in route) return error(route.code, route.why);
    const subject = subjectOf(p.owner);
    const r = await a.ask(name, `${p.question}${formMarker(p.questions)}`, { ownerCall: route.ownerCall, ...(route.ownerDecision ? { ownerDecision: true } : {}), ...(subject ? { subject } : {}) });
    if (r !== "expired" && "kind" in r) return error(r.code, r.why);
    return ok(r === "expired" ? "No answer came before the question expired." : `The answer${r.operator ? ", posted for the owner by their operator" : ""}:
${fence(r.reply, "answer")}`);
  },
  task_close: async ({ e, a, store, ws, name }, p) => {
    const t = p.task === undefined ? undefined : await store.tx((tx) => infoByNumber(tx, ws, p.task ?? 0));
    if (p.task !== undefined && !t) return error("unknown_task", `no task #${p.task}`);
    if (!t || t.id === a.task) {
      // A chat or feed the run is on still ends the turn; the agent's own self-filed standing log closes with the run.
      if (e.standing && (await standingLocked(store, ws, a.task, a.agent))) return error("standing_task", "end the turn with your reply");
      return { text: `this task closes as ${p.status} when your run ends`, close: p.status, ...(p.note ? { note: p.note } : {}) };
    }
    // A recipe run ends its own work; closing other tasks needs the scope to name it.
    if (e.scope !== null && !e.scope.includes("core.task_close")) return error("not_in_scope", "this run closes only its own task");
    if (t.status === "done" || t.status === "cancelled") return ok(`task #${t.number} is already ${t.status}`);
    // A chat or a feed someone watches stays open; an agent's own self-filed standing log is the one standing task it may close.
    if (await standingLocked(store, ws, t.id, a.agent)) return error("standing_task", `task #${t.number} is a standing chat or feed and stays open`);
    await a.close(name, t.id, p.status, p.note);
    return ok(`task #${t.number} closed as ${p.status}`);
  },
  task_retry_later: async (_c, p) => ({
    text: "This run will end unfinished and retry the same work item after a backoff. The task stays open and its input stays unacknowledged; end your turn now.",
    retryLater: p.note.trim(),
  }),
  remind_at: async ({ a, name }, p) => {
    const at = new Date(p.at).toISOString();
    return ok((await a.wake(name, { due: new Date(p.at), note: p.note })) ? `reminder set for ${at}: you run again on this task then, with the note` : `a reminder is already armed in that minute: you run again on this task then (its first note stands)`);
  },
} satisfies Partial<Handlers>;

const standingTask = async (store: Store, ws: string, id: TaskId) =>
  ((await store.tx((tx) => tx.query(`select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and ${STANDING("t")}`, [ws, id]))).rowCount ?? 0) > 0;
const standingLocked = async (store: Store, ws: string, id: TaskId, agent: AgentId) =>
  ((await store.tx((tx) =>
    tx.query(
      `select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and ${STANDING("t")}
        and not (coalesce(t.created_by->>'kind' = 'agent' and t.created_by->>'standing' = 'true' and t.created_by->>'agent' = $3::text, false)
          and t.chat_agent is null
          and not exists (select 1 from core.subscriptions s where s.workspace_id = t.workspace_id and s.task_id = t.id))`,
      [ws, id, agent],
    ),
  )).rowCount ?? 0) > 0;
const numberOf = async (store: Store, ws: string, id: TaskId) =>
  z.coerce.number().parse((await store.tx((tx) => tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ws, id]))).rows[0]?.number);

const isSettler = async (store: Store, ws: string, agent: AgentId) =>
  ((await store.tx((tx) => tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled", [ws, agent]))).rowCount ?? 0) > 0;

const checkBody = (n: number) =>
  `A check you set when task #${n} was filed from your chat. Look at task #${n} with core__task_get. If it is still open, report one line on its status with core__report. Either way, close this task with core__task_close and end with exactly NO_REPLY.`;

/** Woken by the owner's operator alone: its comments, plus the chat's first `assigned` input; any other input is an independent wake. */
function operatorOnly(inputs: AttemptCtx["inputs"]): boolean {
  const kinds = inputs.map((n) => z.object({ kind: z.string(), operator: z.literal(true).optional() }).safeParse(n.body).data);
  return kinds.some((k) => k?.kind === "comment" && k.operator) && kinds.every((k) => k?.kind === "assigned" || (k?.kind === "comment" && k.operator));
}

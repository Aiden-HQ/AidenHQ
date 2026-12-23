import { z } from "zod";
import { CODE, CODING_TOOLS } from "../../sandbox/index.ts";
import { AgentId, TaskId, Actor, type Authority, type Refusal, ownerSaid, CLOSED_TASK, OPEN_TASK, refuse } from "../../kinds/index.ts";


import { askAndWait, asked, askedInRun, assign, comment, ownerGate, questionBrake, questionRoute, questionTarget, subjectOf, block, chatTask, claimOnce, createRepeat, createTask, claimEffect, edit, merge, plan, recordEffect, recur, repeatWords, runNow, snooze, stopRecurring, tellRequester, askNotice, waitOn, type AskRoute, type W, myChat, ownerWords } from "../../work/index.ts";
import { cap } from "../fence.ts";
import { error, formMarker, ok, infoByNumber, type Handlers, choicesText, infoById, type Info, task, answer, isRefusal, refused, LIST_MAX } from "../core-kit.ts";
import { ownerId } from "../../identity/index.ts";
import { slotWords } from "../../schedule/index.ts";
import { lockNumbering, lockPart } from "../../store/index.ts";
import { REPEAT_CORE } from "../../tool-rows/index.ts";
import { scheduled } from "../scheduled.ts";

// The task tools that act through the work module's own ops: editing and planning a task, blockers and hand-backs, joining
// the owner's task, the cards filed on it, recurring work, merges and passing on the owner's own words. Each acts in one
// journaled step that still holds this run's task, so a replay acts once.


const closed = (t: Info) => t.status === "done" || t.status === "cancelled";
const filedBy = (t: Info, agent: AgentId) => t.created_by.kind === "agent" && t.created_by.agent === agent;

// The owner's words posted as theirs on `to`, once per comment and place.
async function deliver(w: W, words: { id: string; author: Actor; body: string; operator: boolean }, d: { to: TaskId; note: string; item: string }): Promise<Refusal | undefined> {
  if (!(await claimOnce(w, `owner-words:${words.id}:${d.to}`, d.item, "owner_words"))) return refused("already", "that comment was already passed on there");
  // Passed on as it came: their operator's post stays the operator's.
  await comment(w, d.to, { body: `${words.body}\n\n_${d.note}_\n<!-- aidenhq-passed:${words.id} -->`, by: words.author, operator: words.operator });
  return undefined;
}

export const TASK_OPS = {
  task_update: task(async ({ act, target }, p) => {
    if (p.title === undefined && p.body === undefined && p.priority === undefined && p.project === undefined && p.labels === undefined) return error("nothing_to_update", "name a field to change");
    return answer(
      act(async (w, by) => {
        const t = await target(w.tx, p.task);
        if (!t) return refused("unknown_task", `no task #${p.task}`);
        if (p.title !== undefined || p.body !== undefined || p.project !== undefined) {
          const r = await edit(w, t.id, { ...(p.title !== undefined ? { title: p.title } : {}), ...(p.body !== undefined ? { body: p.body } : {}), ...(p.project !== undefined ? { project: p.project } : {}) }, by.actor);
          if (isRefusal(r)) return r;
        }
        if (p.priority !== undefined || p.labels !== undefined) {
          const r = await plan(w, t.id, { ...(p.priority ? { priority: p.priority } : {}), ...(p.labels ? { labels: p.labels } : {}) }, by.actor);
          if (isRefusal(r)) return r;
        }
        return { text: `task #${t.number} updated` };
      }),
    );
  }),
  task_schedule: task(async ({ a, e, ws, act }, p) => {
    return answer(
      act(async (w, by) => {
        const t = await infoByNumber(w.tx, ws, p.task);
        if (!t) return refused("unknown_task", `no task #${p.task}`);
        if (!t.owner_held || closed(t)) return refused("owner_task_only", "only an open task the owner holds goes on their board");
        // A scoped routine runs on inputs others sent: it moves the owner's tasks only on the owner's own authority.
        if (e.scope !== null && by.authority !== "owner") return refused("needs_owner_authority", "only the owner's own request can move the owner's work");
        // The owner's own moves win: an agent places a task only while it is unsorted, when it filed it, or on their word.
        if (!(t.bucket === null || t.bucket === "triage" || filedBy(t, a.agent) || by.authority === "owner")) return refused("owner_placed", "the owner placed this task; move it only when they ask");
        // A date brings it back to Today that day (the Board reads an elapsed planned day as Today); meanwhile it waits in
        // `column` (Later by default). It goes on top of its column.
        const bucket = p.column ?? (p.date ? "later" : "today");
        const top = z.number().parse((await w.tx.query("select coalesce(min(bucket_rank), 1) - 1 as rank from core.tasks where workspace_id = $1 and assignee_user_id = $2 and bucket = $3", [ws, t.assignee_user_id, bucket])).rows[0]?.rank);
        const r = await plan(w, t.id, p.clear ? { bucket: null, planOn: null } : { bucket, rank: top, planOn: p.date ?? null }, by.actor);
        if (isRefusal(r)) return r;
        if (p.reason) await comment(w, t.id, { body: p.reason, by: by.actor });
        return { text: p.clear ? `task #${t.number} is unscheduled` : `task #${t.number} is at the top of ${bucket}${p.date ? ` and comes back to Today on ${p.date}` : ""}` };
      }),
    );
  }),
  task_block: task(async ({ a, ws, act }, p) => {
    const out = await answer(
      act(async (w, by) => {
        const ids: TaskId[] = [];
        for (const n of p.blocked_by) {
          const t = await infoByNumber(w.tx, ws, n);
          if (!t) return refused("unknown_task", `no task #${n}`);
          ids.push(t.id);
        }
        const r = await block(w, a.task, ids, by);
        if (isRefusal(r)) return r;
        return { text: `this task waits on ${p.blocked_by.map((n) => `#${n}`).join(", ")}: end your turn; you run again once they are all closed` };
      }),
    );
    // One comment per run: the note is part of the run's reply (with its final words), never a post of its own.
    return p.comment && !out.error ? { ...out, reply: p.comment } : out;
  }),
  task_handoff: task(async ({ e, a, ws, act, target }, raw) => {
    if (e.standing && raw.task === undefined) return error("standing_task", "a chat or a feed is never handed back: reply instead");
    const p = { ...raw, comment: `${raw.comment}${formMarker(raw.questions)}` };
    return answer(
      act(async (w, by) => {
        const t = await target(w.tx, p.task);
        if (!t || closed(t)) return refused("unknown_task", "no such open task");
        if ((await w.tx.query("select 1 from core.agents where workspace_id = $1 and chat_task = $2", [ws, t.id])).rowCount) return refused("standing_task", "a chat is never handed back: reply instead");
        // Another task than this run's is only a part of yours: a run hands back no one else's work.
        if (t.id !== a.task && t.assignee_agent_id !== a.agent) return refused("not_yours", "you hand back this task or a part of yours");
        // A part whose own run already waits on an answer keeps that wait: its run asks the owner itself.
        if (t.id !== a.task) {
          const live = await w.tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and waiting_on ? 'run' for no key update", [ws, t.id]);
          if (live.rowCount) return refused("already_waiting", `task #${t.number} already waits on an answer`);
        }
        const parent = t.parent_id ? await infoById(w.tx, ws, t.parent_id) : undefined;
        const ownerFiled = ownerSaid(t.created_by);
        // The owner's own task goes back to them.
        if (ownerFiled && !parent?.owner_held && t.id === a.task) {
          const owner = await ownerId(w.tx, ws);
          if (!owner) return refused("no_owner", "this install has no owner to hand it to");
          // The task leaves the agent, so no answer form waits on it: the choices are written out where the owner reads.
          await comment(w, t.id, { body: `${raw.comment}${choicesText(raw.questions)}`, by: by.actor });
          await assign(w, t.id, { to: { user: owner }, by: by.actor, authority: by.authority });
          return { text: `task #${t.number} is back with the owner` };
        }
        // Your part of the owner's task stays yours and waits for their reply.
        if (parent?.owner_held) {
          if (closed(parent)) return refused("parent_closed", `the owner closed task #${parent.number}: close your part with task_close`);
          // A task the fleet put on the owner's board is still fleet work: its question passes the same gate.
          const bad = await ownerGate(w.tx, ws, { task: parent.id, call: raw.owner, asks: true });
          if (bad) return bad;
          const stop = await questionBrake(w.tx, ws, t.id);
          if (stop) return refuse("notify_limit", stop);
          await asked(w, by.effect, await comment(w, t.id, { body: p.comment, by: by.actor }));
          await waitOn(w, t.id, { kind: "reply", wait: `handoff:${by.effect.key}`, requester: { kind: "owner" } });
          return { text: `task #${t.number} waits for the owner's reply; end your turn` };
        }
        // Any other task stays yours, and its question goes to whoever asked for it (its delegator, else the Fleet Steward);
        // the owner hears it only as a checked owner call.
        // A settler question files its own task (tellRequester), which takes the task-number lock: take it here, before
        // the owner-call check takes a sign-in page lock, in the order a filing takes them.
        await lockNumbering(w.tx, ws);
        const route = await questionRoute(w, t.id, raw.owner);
        if ("kind" in route) return route;
        const subject = subjectOf(raw.owner);
        const stop = await askAndWait(w, by, t, { question: p.comment, route: { ownerCall: route.ownerCall, ...(subject ? { subject } : {}) } });
        if (isRefusal(stop)) return stop;
        return { text: `task #${t.number} stays yours and waits for the answer; end your turn` };
      }),
    );
  }),
  task_join: task(async ({ a, ws, act }, p) => {
    return answer(
      act(async (w, by) => {
        const parent = await infoByNumber(w.tx, ws, p.parent);
        if (!parent || !parent.owner_held) return refused("owner_task_only", "you join one of the owner's tasks");
        await lockPart(w.tx, parent.id, a.agent);
        const { rows } = await w.tx.query(
          `select number from core.tasks where workspace_id = $1 and parent_id = $2 and assignee_agent_id = $3 order by ${CLOSED_TASK()}, number desc limit 1`,
          [ws, parent.id, a.agent],
        );
        if (rows[0]) return { text: `your part is task #${Number(rows[0].number)} (already there)` };
        if (closed(parent)) return refused("closed", `task #${parent.number} is ${parent.status}`);
        const id = await createTask(w, { title: p.title, body: p.body, assignee: { agent: a.agent }, parent: parent.id, by: by.actor, authority: by.authority, effect: by.effect });
        const made = await infoById(w.tx, ws, id);
        return { text: `your part is task #${made?.number ?? "?"} (new)` };
      }),
    );
  }),
  task_approvals: task(async ({ a, ws, read, target }, p) => {
    const out = await read(async (tx) => {
      const t = await target(tx, p.task);
      if (!t) return null;
      const { rows } = await tx.query(
        `select w.connection, w.tool, w.state, w.args, w.outcome, w.created_at, d.state as decision, d.reason,
           w.state in ('intent', 'awaiting_decision', 'sending') as live,
           exists (select 1 from core.attempts a where a.workspace_id = w.workspace_id and a.id = w.attempt_id and a.state = 'running' and a.waiting is not null) as wakes
         from core.writes w
         left join core.decisions d on d.workspace_id = w.workspace_id and d.write_id = w.id
         where w.workspace_id = $1 and w.task_id = $2 order by w.created_at desc limit ${LIST_MAX}`,
        [ws, t.id],
      );
      // `live`: not decided or delivered yet; `wakes`: its outcome resumes the run that filed it; `request`: what it asks.
      return rows.map((r) =>
        [
          `- ${String(r.connection)}.${String(r.tool)} [${String(r.state)}] live ${String(r.live)}, wakes ${String(r.wakes)}, filed ${r.created_at instanceof Date ? r.created_at.toISOString() : ""}`,
          `request: ${cap(JSON.stringify(r.args), 300)}`,
          r.decision ? `decision: ${String(r.decision)}${r.reason ? ` (${cap(String(r.reason), 200)})` : ""}` : "",
          r.outcome ? `outcome: ${cap(JSON.stringify(r.outcome), 300)}` : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
    });
    const list = z.array(z.string()).nullable().parse(out);
    if (!list) return error("unknown_task", `no task #${p.task}`);
    return ok(list.join("\n") || "No writes were filed on that task.");
  }),
  task_stale: task(async ({ e, ws, read }) => {
    const rows = await read(async (tx) =>
      (
        await tx.query(
          `select t.number, left(t.title, 120) as title, floor(extract(epoch from ($2::timestamptz - t.updated_at)) / 86400) as idle from core.tasks t
           where t.workspace_id = $1 and t.stale_at is not null and ${OPEN_TASK("t")}
             and not exists (select 1 from core.snoozes z where z.workspace_id = t.workspace_id and z.user_id = t.assignee_user_id and z.ref = 'task:' || t.id::text and z.until > $2)
           order by t.number limit ${LIST_MAX}`,
          [ws, e.now()],
        )
      ).rows.map((r) => `#${Number(r.number)} ${String(r.title)} (${Number(r.idle)} days)`),
    );
    return ok(z.array(z.string()).parse(rows).join("\n") || "No unsorted task is idle.");
  }),
  task_snooze: task(async ({ ws, ownerAct }, p) => {
    return answer(
      ownerAct(async (w, by) => {
        const t = await infoByNumber(w.tx, ws, p.task);
        if (!t || !t.owner_held || !t.assignee_user_id) return refused("owner_task_only", "you snooze only a task the owner holds");
        const until = p.clear ? null : new Date(w.now().getTime() + (p.days ?? 7) * 86_400_000);
        const r = await snooze(w, t.assignee_user_id, `task:${t.id}`, until);
        if (isRefusal(r)) return r;
        return { text: until ? `task #${t.number} is snoozed until ${until.toISOString().slice(0, 10)}` : `task #${t.number} is awake` };
      }),
    );
  }),
  task_recurring: task(async (c, p) => {
    const { a, e, ws, act, ownerAct } = c;
    // The owner asks for a repeat and changes one: a run a schedule started never does, whatever it read.
    if (scheduled(a.inputs)) return error("scheduled_run", "a run a schedule started never makes or changes a task that repeats: only the owner's own message does");
    const { timezone, timeFormat } = e.facts();
    const tz = p.tz ?? timezone;
    if (p.action === "create") {
      const { title, body, cron } = p;
      if (!title || !body || !cron) return error("bad_args", "create takes `title`, `body` (what each run reads and reports) and `cron` (five fields, e.g. 0 9 * * 1-5)");
      return answer(
        act(async (w, by) => {
          const asked = await askedInRun(w, a);
          if (by.authority !== "owner" || !asked) return refused("not_the_owners_message", `nothing was made: a task that repeats comes only from the owner's own message, and ${asked ? "someone else's words came with it" : "none of theirs started this run"}. Tell them so plainly; sending it again as a message of its own works`);
          const agent = p.agent === undefined ? a.agent : AgentId.optional().parse((await w.tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled and not internal", [ws, p.agent])).rows[0]?.id);
          if (!agent) return refused("unknown_agent", `no enabled agent with key ${String(p.agent).slice(0, 60)}; core__team lists them`);
          const ask = { title, body, agent, cron, tz, needs: [...new Set(p.needs ?? [])], writes: [...new Set(p.writes ?? [])] };
          const made = await createRepeat(w, {
            ...ask,
            by: by.actor,
            authority: by.authority,
            core: REPEAT_CORE,
            report: { chat: a.task, ...(asked.author.kind === "connector" ? { via: asked.author.connection } : {}) },
            effect: { key: `repeat:${asked.id}:${agent}:${cron}:${tz}`, item: by.effect.item },
          });
          if (isRefusal(made)) return made;
          const label = (n: string) => e.connects?.offers().find((o) => o.connection === n)?.label ?? n;
          const words = repeatWords(made, { now: w.now(), timezone, timeFormat, label });
          const t = await infoById(w.tx, ws, made.task);
          return {
            text: [
              made.already ? `That message already made this one, task #${t?.number} "${t?.title}": nothing new was made.` : "Made.",
              `Tell the owner exactly this: "${words} [Pause, change or stop it](#/t/${made.task})"`,
              ...(made.waits.length ? [`Then ask them to connect ${made.waits.map(label).join(" and ")} (connect_request with \`connection\`: ${made.waits.join(", ")}).`] : []),
              ...(made.started ? ["Its result comes here by itself."] : []),
            ].join(" "),
          };
        }),
      );
    }
    return answer(
      ownerAct(async (w, by) => {
        const t = p.task === undefined ? undefined : await infoByNumber(w.tx, ws, p.task);
        if (!t) return refused("unknown_task", p.task === undefined ? `${p.action} takes \`task\`, its number` : `no task #${p.task}`);
        // One it neither holds nor filed is stopped or started only on the owner's own message to this run.
        const own = t.owner_held || t.assignee_agent_id === a.agent || t.parent_id === a.task;
        if (!own && (p.action === "set" || !(await askedInRun(w, a)))) return refused("not_yours", "you make only one of the owner's tasks or your own work repeat, and you stop or start another agent's only when the owner's own message here asks for it");
        if (p.action === "stop") {
          if (await stopRecurring(w, t.id, by.actor)) return { text: `task #${t.number} no longer repeats` };
          return refused("not_yours_to_stop", t.schedule_id ? "that one comes with its agent, or is one run of a task that repeats: name the task that repeats, or pause it or change its time with change_settings on its schedule" : `task #${t.number} doesn't repeat`);
        }
        if (p.action === "run_now") {
          if (!t.schedule_id) return refused("not_recurring", `task #${t.number} doesn't repeat`);
          const run = await runNow(w, t.schedule_id, { request: by.effect.key, by: by.actor });
          if (!run) return refused("not_recurring", "its schedule is gone");
          if (isRefusal(run)) return run;
          return { text: `task #${t.number}'s run started` };
        }
        if (!p.cron) return refused("bad_args", "set takes `cron` (five fields, e.g. 0 9 * * 1-5)");
        if (t.schedule_id) {
          // What a change through change_settings names: the schedule and each field's revision.
          const revs = await w.tx.query("select subject_key, rev from core.subject_revs where workspace_id = $1 and subject_key = any($2)", [ws, ["cron", "tz", "paused"].map((f) => `schedule:${String(t.schedule_id).toLowerCase()}:${f}`)]);
          const rev = (f: string) => Number(revs.rows.find((r) => String(r.subject_key).endsWith(`:${f}`))?.rev ?? 0);
          return refused("already_recurring", `task #${t.number} already repeats on schedule ${t.schedule_id} (revisions: cron ${rev("cron")}, tz ${rev("tz")}, paused ${rev("paused")}): change its cron, tz or paused with change_settings on that schedule`);
        }
        let made: string | Refusal;
        try {
          made = await recur(w, t.id, { cron: p.cron, tz, by: by.actor, ...(t.owner_held ? { agent: a.agent } : {}) });
        } catch {
          return refused("invalid", "that is not a five-field cron with an IANA time zone");
        }
        if (typeof made !== "string") return made;
        const next = z.date().parse((await w.tx.query("select next_at from core.schedules where workspace_id = $1 and id = $2", [ws, made])).rows[0]?.next_at);
        return { text: `task #${t.number} repeats on schedule ${made}; the next run is ${slotWords(next, tz, w.now(), timeFormat)}` };
      }),
    );
  }),
  task_merge: task(async ({ ws, ownerAct }, p) => {
    return answer(
      ownerAct(async (w, by) => {
        const from = await infoByNumber(w.tx, ws, p.task);
        const into = await infoByNumber(w.tx, ws, p.into);
        if (!from || !into) return refused("unknown_task", "no such task");
        if (!from.owner_held || !into.owner_held) return refused("owner_task_only", "you merge only the owner's tasks");
        if (closed(from) || closed(into)) return refused("closed", "both tasks must be open");
        if (from.schedule_id) return refused("recurring", `task #${from.number} repeats; stop its schedule first`);
        // A coding agent's work (its workspace and branches) doesn't move: an open part held by an agent granted a coding tool.
        const working = await w.tx.query(
          `select 1 from core.tasks t where t.workspace_id = $1 and t.parent_id = $2 and ${OPEN_TASK("t")} and exists (select 1 from core.grants g where g.workspace_id = t.workspace_id and g.agent_id = t.assignee_agent_id and g.connection = $3 and g.tool = any($4::text[]))`,
          [ws, from.id, CODE, CODING_TOOLS],
        );
        if (working.rowCount) return refused("agent_work", `an Engineer still works under task #${from.number}: merge the other task into it instead`);
        const r = await merge(w, from.id, into.id, by.actor);
        if (isRefusal(r)) return r;
        return { text: `merged task #${from.number} into #${into.number}` };
      }),
    );
  }),
  task_pass_on: task(async ({ a, ws, act }, p) => {
    if ((p.to === undefined) === (p.task === undefined)) return error("bad_args", "name exactly one of `to` (an agent) or `task` (a task number)");
    return answer(
      act(async (w, by) => {
        const here = await infoById(w.tx, ws, a.task);
        const on = [a.task, ...(here?.parent_id ? [here.parent_id] : []), ...(await myChat(w.tx, ws, a.agent))];
        const words = await ownerWords(w, p.comment, on, false, true);
        if (isRefusal(words)) return words;
        if (p.task !== undefined) {
          const t = await infoByNumber(w.tx, ws, p.task);
          if (!t || closed(t) || !t.assignee_agent_id || t.assignee_agent_id === a.agent) return refused("bad_target", "pass on to an open task another agent holds");
          const r = await deliver(w, words, { to: t.id, note: "Passed on from the owner's message.", item: by.effect.item });
          return r ?? { text: `passed on to task #${t.number}` };
        }
        const to = z.string().optional().parse((await w.tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled and not internal", [ws, p.to])).rows[0]?.id);
        if (!to || to === a.agent) return refused("unknown_agent", `no other enabled agent with key ${String(p.to).slice(0, 60)}; core__team lists them`);
        const source = await infoById(w.tx, ws, words.task);
        const owners = source?.owner_held ? source : source?.parent_id ? await infoById(w.tx, ws, source.parent_id) : undefined;
        if (!owners?.owner_held || closed(owners)) return refused("owner_task_only", "a comment passes on to an agent's part of the owner's open task");
        await lockPart(w.tx, owners.id, AgentId.parse(to));
        // Its part, or (for a team's address) the part one of its members already holds; a new one goes to a member.
        const { rows } = await w.tx.query(
          `select t.id from core.tasks t where t.workspace_id = $1 and t.parent_id = $2 and ${OPEN_TASK("t")}
             and (t.assignee_agent_id = $3 or t.assignee_agent_id in (select m.id from core.agents m join core.agents a on a.workspace_id = m.workspace_id and a.id = $3 where m.workspace_id = $1 and m.template = a.key and m.module = a.module))
           order by t.number limit 1`,
          [ws, owners.id, to],
        );
        const part =
          z.string().optional().parse(rows[0]?.id) ??
          (await createTask(w, { title: `${owners.title.slice(0, 180)} (passed on)`, body: `Your part of the owner's task #${owners.number}.`, assignee: { agent: AgentId.parse(to) }, parent: owners.id, by: by.actor, authority: by.authority, effect: by.effect, route: true }));
        const r = await deliver(w, words, { to: TaskId.parse(part), note: "Passed on from the owner's task.", item: by.effect.item });
        return r ?? { text: `passed on to ${p.to}` };
      }),
    );
  }),
  chat_open: task(async ({ a, ws, act }, p) => {
    return answer(
      act(async (w) => {
        const words = await ownerWords(w, p.comment, [a.task, ...(await myChat(w.tx, ws, a.agent))], true);
        if (isRefusal(words)) return words;
        const to = z.string().optional().parse((await w.tx.query("select id from core.agents where workspace_id = $1 and key = $2 and enabled and not internal", [ws, p.agent])).rows[0]?.id);
        if (!to || to === a.agent) return refused("unknown_agent", `no other enabled agent with key ${p.agent.slice(0, 60)}`);
        const chat = await chatTask(w, AgentId.parse(to), words.author);
        if (!chat) return refused("unknown_agent", "that agent has no chat");
        const r = await deliver(w, words, { to: chat, note: "Opened from the owner's chat with the chief of staff.", item: a.item });
        if (r) return r;
        const n = await infoById(w.tx, ws, chat);
        return { text: `the owner's message opened ${p.agent}'s chat, task #${n?.number ?? "?"}: link it as [the chat](#/t/${chat})` };
      }),
    );
  }),
} satisfies Partial<Handlers>;

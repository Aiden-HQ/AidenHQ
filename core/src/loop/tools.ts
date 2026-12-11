import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AgentNotice, recordNotice } from "../events/index.ts";
import { Actor, AgentId, inputSchema, TaskId, UserId, type AttemptRef, type WorkspaceId } from "../kinds/index.ts";
import { forget, note, read as memoryRead, rewrite, view as memoryView } from "../memory/index.ts";
import { NOTICE_CURSOR, NOTIFY_LIMIT, notifyBrake, recentNotices, recordBoardPage } from "../notify/index.ts";
import type { RunLogPage, RunLogView } from "../sandbox/index.ts";
import { ModelError, type Role, type TurnRequest } from "../models/index.ts";
import { holds, TASK_USD } from "../policy/index.ts";
import { setBySql, type Store, type Tx } from "../store/index.ts";
import { agentReview, annotateClosedTasks, assign, checkOwnerCall, comment, fleetStatus, fleetWork, OWNER_CALL_DOC, OwnerCall, ownerGate, PRIORITIES, questionRoute, reopen, startsWork, subjectOf, unblock, type AttemptCtx } from "../work/index.ts";
import { ownerHolder, resolveHolder } from "./assignee.ts";
import { toolView } from "./context.ts";
import { cap, fence, head, stripHidden } from "./fence.ts";
import type { Prompts } from "./prompts.ts";
import type { Facts, ToolView } from "./render.ts";
import { billedTurn } from "./billing.ts";
import { coreTool, error, formMarker, Num, ok, Questions, refOf, stale, taskByNumber, type CoreResult, type CoreTool, type CoreToolView, type ToolEnv } from "./core-kit.ts";
import { TASK_TOOLS } from "./task-tools.ts";
import { FLEET_TOOLS } from "./fleet-tools.ts";
import { scheduled } from "./scheduled.ts";
import { LOCAL_TOOL_ROWS } from "../tool-rows/index.ts";

export { refOf, type BilledCall, type Status, type ToolEnv } from "./core-kit.ts";

// The core tools (connection `core`): tasks, reports, memory, skills, reminders, the advisor and fan-out. Each is a
// local action keyed by its step name, so a replay acts once; reads are steps too, so a replay sees the same answer.

// `notify_recent` pages: at most this many notices, whole, in a reply of at most this many characters.
const RECENT_PAGE = 50;
const RECENT_PAGE_CHARS = 12_000;
const RECENT_ENTRY_CHARS = 6_000;
// Items per fan-out: bounds the combined reply (this many results of FANOUT_RESULT_MAX), which re-enters the run's context whole.
export const FANOUT_ITEMS = 25;
// Fan-out calls at once: the host's model concurrency.
const FANOUT_AT_ONCE = 8;
const CHECK_AFTER_MS = 30 * 60_000;
const NO_START = "commented, but it starts no work there: only that task's asker, the owner or a fleet overseer do. Ask them to pass it on if it should change the work.";
// What re-enters the run's context: an answer, a fan-out result and a task list are each trimmed so one tool result can't fill the window.
const ADVICE_MAX_CHARS = 6_000;
// Legacy's advisor limits (tasks-mcp models.ts), kept in the tool so every runtime gets them: a few calls a run, and a real brief.
const ADVISOR_CALLS = 5;
const ADVISOR_BRIEF_MIN = 40;
const FANOUT_RESULT_MAX = 2_000;
const LIST_MAX = 50;
// `task_list`, as legacy's: the whole list holds `limit` tasks (default 100, at most 200), read in pages of about 4,000 characters, whole tasks.
const LIST_DEFAULT = 100;
const LIST_LIMIT_MAX = 200;
const LIST_PAGE_CHARS = 4_000;
// `task_get`'s runs: the latest few, newest first, each one line (a run's reason cut short).
const TASK_RUNS = 5;
const RunRow = z.object({ id: z.string(), started_at: z.date(), ended_at: z.date().nullable(), state: z.string(), why: z.string().nullable(), key: z.string() });
const instant = (d: Date) => `${d.toISOString().slice(0, 19)}Z`;
function runsLine(runs: z.infer<typeof RunRow>[]): string {
  if (!runs.length) return "\nRuns: none yet";
  const line = (r: z.infer<typeof RunRow>) => `${r.id}: ${instant(r.started_at)} to ${r.ended_at ? instant(r.ended_at) : "now"} by ${r.key}: ${r.state}${r.why ? ` (${head(r.why.replace(/\s+/g, " "), 160)})` : ""}`;
  return `\nRuns, newest first:\n${runs.map((r) => `- ${line(r)}`).join("\n")}`;
}

// `run_log`: one page per file in a reply, each masked and capped at 8,000 characters; both first pages share one reply.
const RUN_LOG_PAGE = 8_000;
const RUN_LOG_BOTH = 7_500;
function runLogText(v: RunLogView, asked: "events" | "harness" | undefined, from: number): string {
  const part = (label: "Events" | "Harness", page: RunLogPage | undefined) => {
    if (!page) return `${label}: none this run wrote`;
    const more = page.more ? `\n(…more: call again with file "${label.toLowerCase()}" and from ${page.from})` : "";
    return `${label}: ${page.name}, ${page.size} bytes${from ? `, from ${from}` : ""}\n${page.text}${more}`;
  };
  const head = `Run ${v.run} (task #${v.task})`;
  if (asked === "events") return `${head}\n\n${part("Events", v.files.events)}`;
  if (asked === "harness") return `${head}\n\n${part("Harness", v.files.harness)}`;
  const harness = v.withheld ? `Harness: withheld — ${v.withheld}` : part("Harness", v.files.harness);
  return `${head}\n\n${part("Events", v.files.events)}\n\n${harness}`;
}

// `task_get`'s markers line: whole markers only (each is an exact `task_search` key), at most this many characters, then how many more there are.
const MARKERS_CHARS = 2_000;
function markerLine(all: string[]): string {
  const kept: string[] = [];
  let size = 0;
  for (const m of all) {
    size += m.length + 2;
    if (kept.length && size > MARKERS_CHARS) break;
    kept.push(m);
  }
  return all.length ? `\nMarkers: ${kept.join(", ")}${kept.length < all.length ? ` (and ${all.length - kept.length} more)` : ""}` : "";
}
// A page of one comment, or of comments read on from a point, that `task_get` returns: a small reply (R:design.small-replies).
const READ_FULL = 8_000;
// A page of `memory_read` stays inside one fenced tool result.
const MEMORY_PAGE = 12_000;
// `task_attachment` reads a file as text only when its type says it is text, a page of this many characters at a time.
const TEXT_MIME = /^(text\/|application\/(json|xml|yaml|x-yaml|toml|x-ndjson)\b|[^;]*\+(json|xml)\b)/i;
const ATTACHMENT_PAGE = 8_000;

// `notify`'s arguments: an owner notice as an agent may send one, with legacy's structured questions, the decision's detail,
// one-tap actions and the task it is about.
const NotifyArgs = z.object({
  ...AgentNotice.omit({ questions: true }).shape,
  task: Num.optional(),
  owner: OwnerCall.optional(),
  // As `ask`'s, with each label trimmed: a blank option would be a one-tap answer with no words.
  // A plain list of labels (the shape this tool took before) is one-tap answers, as `actions` are.
  questions: z.union([
    z.array(z.object({ question: z.string().trim().min(1).max(300), options: z.array(z.string().trim().min(1).max(100)).min(1).max(5), multi: z.boolean().optional() })).min(1).max(4),
    z.array(z.string().trim().min(1).max(200)).min(1).max(5),
  ]).optional(),
  detail: z.string().trim().min(1).max(2_000).optional(),
  actions: z.array(z.string().trim().min(1).max(40)).min(1).max(4).optional(),
});
const NOTICE_TEXT = 4_000;
// The questions as text, for every channel: numbered, each option lettered, the first marked recommended.
type Asked = { question: string; options: string[]; multi?: boolean | undefined }[];
const asked = (q: z.infer<typeof NotifyArgs>["questions"]): Asked | undefined => (q && q.every((x) => typeof x !== "string") ? q : undefined);
const labels = (q: z.infer<typeof NotifyArgs>["questions"]): string[] | undefined => (q && q.every((x) => typeof x === "string") ? q : undefined);
const spellOut = (q: Asked | undefined): string =>
  (q ?? []).map((x, n) => [`\n\n**${n + 1}. ${x.question}**${x.multi ? " (pick any)" : ""}`, ...x.options.map((o, i) => `- ${String.fromCharCode(97 + i)}) ${o}${i === 0 ? " (recommended)" : ""}`)].join("\n")).join("");
/** The notice a `notify` records: its words, the detail quoted and the questions spelled out under them, and its one-tap
 *  answers (the actions, else a single single-choice question's options). */
function noticeOf(p: z.infer<typeof NotifyArgs>, kind: z.infer<typeof AgentNotice>["kind"]): z.infer<typeof AgentNotice> | { tooLong: number } {
  const quoted = p.detail ? `\n\n${p.detail.split("\n").map((l) => `> ${l}`).join("\n")}` : "";
  const questions = asked(p.questions);
  // Never cut: the owner answers what they read, so a decision over the limit is refused for the agent to shorten.
  const text = `${p.text}${quoted}${spellOut(questions)}`;
  if (text.length > NOTICE_TEXT) return { tooLong: text.length };
  const one = questions?.length === 1 ? questions[0] : undefined;
  const taps = p.actions ?? labels(p.questions) ?? (one && !one.multi ? one.options.map((o) => o.slice(0, 200)) : undefined);
  // The same words with other one-tap answers are a new notice, never the 10-minute repeat.
  const key = p.dedupe_key ?? (taps?.length ? `taps:${createHash("sha256").update(JSON.stringify([text, taps])).digest("hex")}` : undefined);
  return { kind, text, ...(key ? { dedupe_key: key } : {}), ...(taps?.length ? { questions: taps } : {}) };
}

/** Every core tool, in the order they are offered: the basics here, then the task tools (task-tools.ts). */
const CORE_TOOLS: ReadonlyMap<string, CoreTool> = new Map([...Object.entries({
  task_create: coreTool({
    access: "write", fenced: false,
    text: `Create a task for an agent (\`assignee\`: its key or name; \`me\` is yourself) or the owner (\`assignee: "owner"\`; left out, the task goes to the owner's board, for what the owner must read), with a clear title and what done looks like. First look for one already doing the work (task_search, with \`closed: true\` for finished ones): add to an open one with task_comment, and take up a closed one you asked for with task_comment and \`reopen: true\`. \`markers\` (such as source:<conversation>) let a later run find it with task_search. \`marker\` makes the filing idempotent, a stable key for the item (source:slack:<channel>:<ts>, brief:<date>): when a task already carries it (else one of \`related_markers\`, the markers of other tasks for the same item), open or, with \`dedupe_closed: true\`, done or cancelled, that task comes back (\`deduplicated\`) instead of a new one, so nothing the owner closed is filed again. \`labels\` file it with those labels. \`priority\` (none, low, medium, high, urgent) only when it is known; left out, the task has none. From the Fleet Steward or work under a task it holds or filed, a task for the owner needs ${OWNER_CALL_DOC.replace("Without it the Fleet Steward decides", "without it the Steward decides and acts itself")}; \`owner_decision: true\` (only the Fleet Steward, for a task it files for the agent it reports to, when the owner's own standing decisions reserve the call and no \`owner\` class fits) marks the task so an \`ask\` with no class on it reaches the owner; \`report: true\` instead files the report a schedule asked for (only in a run a schedule started). The task is filed as a child of this one; \`parent\` (a task number) files it under another of your tasks instead, such as the original task a check-in looks after.`,
    schema: z.object({
      title: z.string().min(1).max(200),
      body: z.string().max(20_000).optional(),
      assignee: z.union([z.string().min(1), z.object({ agent: z.string().min(1) })]).optional(),
      project: z.string().optional(),
      markers: z.array(z.string().min(1).max(300)).max(10).optional(),
      marker: z.string().regex(/^[A-Za-z0-9:._/-]{3,200}$/, "a marker is 3 to 200 of A-Z a-z 0-9 : . _ / -").optional(),
      related_markers: z.array(z.string().min(1).max(300)).max(10).optional(),
      dedupe_closed: z.boolean().optional(),
      labels: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
      priority: z.enum(PRIORITIES).optional(),
      parent: Num.optional(),
      owner: OwnerCall.optional(),
      owner_decision: z.literal(true).optional(),
      report: z.boolean().optional(),
    }),
    run: async ({ e, a, store, ws, name }, p) => {
      // As in legacy: the parent is this run's task or one assigned to the caller, never someone else's.
      let parent: TaskId | undefined;
      if (p.parent !== undefined) {
        const t = (await store.tx((tx) => tx.query("select id, assignee_agent_id from core.tasks where workspace_id = $1 and number = $2", [ws, p.parent]))).rows[0];
        if (!t) return error("unknown_task", `no task #${p.parent}`);
        if (t.id !== a.task && t.assignee_agent_id !== a.agent) return error("parent_not_yours", "parent must be this task or a task assigned to you");
        parent = TaskId.parse(t.id);
      }
      // Left out, the task goes to the owner's board (as legacy's did); named, the one resolver reads the name.
      const named = p.assignee;
      const held = named === undefined ? await ownerHolder(store, ws) : await resolveHolder(store, ws, named, a.agent);
      if (!("found" in held)) return error(held.code, held.error);
      const assignee = held.found;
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
      if (gate && "agent" in assignee) return error("security_prs_off", `${gate.words}. Nothing was filed: leave \`assignee\` out, so one task goes to the owner's board for the finding. If the work also changes another repository, file that part as its own task without naming these repositories.`);
      if (p.owner?.class === "security") return error("alert_only", "a security signal is an alert with no answers: send it with notify (`kind: alert`); task_create files work, not an alert");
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
      const fields = { title, needsRequest: true as const, ...(body ? { body } : {}), assignee, ...(p.project ? { project: p.project } : {}), ...(p.markers ? { markers: p.markers } : {}), ...(p.priority ? { priority: p.priority } : {}), ...(p.labels?.length ? { labels: p.labels } : {}), ...(parent ? { parent } : {}), ...(p.owner_decision === true ? { ownerDecision: true } : {}) };
      // Idempotent per `marker`, as legacy: under the numbering lock, the task already carrying it comes back unchanged.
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
      // Work filed from the chat gets a check of its own half an hour later; owner messages never run it early.
      if (e.chat) await a.remind(`${name}:check`, { due: new Date(e.now().getTime() + CHECK_AFTER_MS), note: `check task #${n}`, body: checkBody(n), check: id });
      return ok(`created task #${n}`);
    },
  }),
  task_comment: coreTool({
    access: "write", fenced: false, status: true,
    text: "Comment on a task (by number; this task when omitted): its agent reads it as new input. To take up a closed task you asked for, comment on it with `reopen: true`: it opens again and its agent is woken with your comment, rather than a new task for the same work. The answer says when it starts no work there (only the task's asker, the owner or a fleet overseer start work). `note: true` posts a line for the record that wakes no one (a log line on a task of your own, a fact for whoever reads the task next): without it, a comment from a scheduled run on your own task wakes you again. task_get reads a task's comments.",
    schema: z.object({ task: Num.optional(), body: z.string().min(1).max(20_000), reopen: z.boolean().optional(), note: z.boolean().optional() }).refine((p) => !(p.note && p.reopen), "a note wakes no one, so it cannot reopen a task"),
    run: async ({ a, store, ws, name }, p) => {
      const t = p.task === undefined ? { id: a.task, number: 0, status: "open" } : await store.tx((tx) => taskByNumber(tx, ws, p.task ?? 0));
      if (!t) return error("unknown_task", `no task #${p.task}`);
      // A check-in's run task takes one comment, its final message: a separate comment there would post twice. A routine's
      // second schedule line is keyed `<key>#2`, so compare the routine's key rather than the line's.
      if (t.id === a.task) {
        const { rowCount } = await store.tx((tx) => tx.query(
          "select 1 from core.tasks t join core.schedules s on s.workspace_id = t.workspace_id and s.id = t.schedule_id where t.workspace_id = $1 and t.id = $2 and split_part(s.key, '#', 1) ~ '-check-in$'",
          [ws, t.id],
        ));
        if (rowCount) return error("check_in_own_task", "a check-in run's own task takes one comment, its final message (the close note): put this update in your reply and do not post a separate task_comment (a note is still a second comment)");
      }
      // Legacy's `reopen`: a closed task the caller asked for opens again, the comment its new request. One keyed action, the
      // status read under the task's lock, so a retry replays its first answer. [legacy tasks-mcp task_comment]
      if (p.reopen) {
        const said = await a.act(name, async (w, by) => {
          const { rows } = await w.tx.query("select status from core.tasks where workspace_id = $1 and id = $2 for no key update", [ws, t.id]);
          const shut = z.object({ status: z.string() }).parse(rows[0]).status;
          const closed = shut === "done" || shut === "cancelled";
          // Whoever's comment starts work there may take it up, the comment then the assignee's request; its own assignee asks nothing of itself.
          const starts = await startsWork(w, t.id, a.agent);
          // A check-in (a scheduled task's run) comments on its agent's other tasks as new input, as the comment itself does.
          const own = await w.tx.query(
            `select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and t.assignee_agent_id = $3 and not (t.created_by->>'kind' = 'agent' and t.created_by->>'agent' = $3::text)
               and not exists (select 1 from core.tasks r where r.workspace_id = t.workspace_id and r.id = $4 and r.id <> t.id and r.created_by->>'kind' = 'schedule')`,
            [ws, t.id, a.agent, a.task],
          );
          if (closed && (!starts || own.rowCount)) return { error: `task #${t.number} is not one you asked for, so your comment can't take it up: ask whoever asked for it, or file a new task for anything still wanted` };
          // Opened first, so the comment that follows is the assignee's new request, as any delegator's comment is.
          if (closed) await reopen(w, t.id, { by: by.actor, authority: by.authority });
          await comment(w, t.id, { body: p.body, by: by.actor, effect: by.effect });
          if (closed) return { ok: `commented, and task #${t.number} is open again: its agent is woken with your comment` };
          return { ok: starts ? "commented" : NO_START };
        });
        const r = z.object({ ok: z.string() }).or(z.object({ error: z.string() })).parse(said);
        return "ok" in r ? ok(r.ok) : error("not_delegated", r.error);
      }
      // One keyed action: the comment, and its answer from the task as it stands in the same transaction (only the owner's word
      // reopens a closed task), so a replay says what the first run did.
      const said = await a.act(name, async (w, by) => {
        await comment(w, t.id, { body: p.body, by: by.actor, effect: by.effect, ...(p.note ? { attach: true } : {}) });
        const { rows } = await w.tx.query("select status from core.tasks where workspace_id = $1 and id = $2", [ws, t.id]);
        const now = z.string().parse(rows[0]?.status);
        if (p.note) return "noted: it wakes no one";
        if (now === "done" || now === "cancelled") return `commented, but task #${t.number} is ${now} and stays closed; to take it up again, comment with \`reopen: true\` on a task you asked for, or file a new task`;
        return (await startsWork(w, t.id, a.agent)) ? "commented" : NO_START;
      });
      return ok(z.string().parse(said));
    },
  }),
  report: coreTool({
    access: "write", fenced: false, outcome: true,
    text: "Report on the task this one is part of (its parent), without waking anyone: how a reminder, check or follow-up delivers its note. On a task that is part of none, it is your reply here.",
    schema: z.object({ body: z.string().min(1).max(20_000) }),
    run: async ({ a, store, ws, name }, p) => {
      const parent = (await store.tx((tx) => tx.query("select parent_id from core.tasks where workspace_id = $1 and id = $2", [ws, a.task]))).rows[0]?.parent_id;
      // A task with no parent (your chat, a task of your own) has nowhere else to report: the words are this run's reply here.
      if (!parent) return { text: "this task is part of no other task, so this is your reply here; end with exactly NO_REPLY unless you have more to say", reply: p.body };
      await a.notice(name, p.body, TaskId.parse(parent));
      return ok("reported");
    },
  }),
  team: coreTool({
    access: "read", fenced: true,
    text: "The enabled agents, by key and name, each with what it does (as its module describes it).",
    schema: z.object({}),
    run: async ({ ws, name, read }) => {
      const rows = await read(async (tx) => (await tx.query("select key, name, description from core.agents where workspace_id = $1 and enabled and not internal order by key", [ws])).rows);
      return ok(z.array(z.object({ key: z.string(), name: z.string(), description: z.string() })).parse(rows).map((r) => `- ${r.key}: ${r.name}${r.description ? ` (${r.description})` : ""}`).join("\n") || "No agents.");
    },
  }),
  notify: coreTool({
    access: "write", fenced: false,
    text: `Tell the owner directly, on the first of their channels that delivers it. **bold**, \`code\`, - bullets and task numbers render. \`kind\`: \`decision\` needs their call (any message with \`questions\` is one), \`alert\` something wrong now, \`report\` one they scheduled (these go at once; a report always reaches them at once and is never held for the digest); \`done\` a finished result and \`info\` news wait for their 9:00 digest. \`task\`: the task it is about, this one or another open task assigned to you (by number; this task when omitted): the owner's answer lands there. The same words about the same task within 10 minutes go once (\`dedupe_key\` names that sameness yourself, on the same task). At most ${NOTIFY_LIMIT} notices about one task go until the owner writes there (a decision always goes): batch the rest into one. \`questions\`: up to 4 multiple-choice questions, each with its options (the recommended one first; \`multi\`: they may pick several), spelled out on their phone; put the context in \`text\` and the questions here, not both. They can always answer in their own words, so add no "Other" option. One single-choice question's options are one-tap answers. \`detail\`: the text a decision is about (e.g. the draft to send), quoted under the message. \`actions\`: up to 4 one-tap answers; a press sends the label as the owner's own message on the task, so write each as the exact words they'd type. From the Fleet Steward or work under a task it holds or filed, a decision or alert needs ${OWNER_CALL_DOC.replace("Without it the Fleet Steward decides", "without it the Steward decides and acts itself")}.`,
    schema: NotifyArgs,
    run: async ({ e, a, store, ws, name }, p) => {
      const kind = asked(p.questions)?.length ? "decision" : p.kind;
      // A closed task the message names, in its words, detail or question texts, carries its status now (one-tap answers stay the owner's words).
      const noted = await store.tx(async (tx) => {
        const note = (t: string) => annotateClosedTasks(tx, ws, t);
        const questions = p.questions && asked(p.questions) ? await Promise.all(asked(p.questions)?.map(async (q) => ({ ...q, question: await note(q.question) })) ?? []) : p.questions;
        return { ...p, text: await note(p.text), ...(p.detail ? { detail: await note(p.detail) } : {}), ...(questions ? { questions } : {}) };
      });
      const notice = noticeOf(noted, kind);
      if ("tooLong" in notice) return error("too_long", `the message with its detail and questions is ${notice.tooLong} characters, over ${NOTICE_TEXT}: shorten the text or the detail`);
      // The brake is checked inside the step, so a replay of a notice already recorded is not counted against itself.
      const held = await a.step(name, () =>
        store.tx(async (tx) => {
          if (!(await holds(tx, refOf(a)))) throw stale();
          // Legacy's `task`: this task, or another open one assigned to the caller that the message is about.
          const about = p.task === undefined ? a.task : (await tx.query("select id from core.tasks where workspace_id = $1 and number = $2 and assignee_agent_id = $3 and status not in ('done', 'cancelled')", [ws, p.task, a.agent])).rows[0]?.id;
          if (about === undefined) return { code: "not_your_task", why: `task #${p.task} is not an open task assigned to you: pass this task or one of yours that the message is about` };
          const task = TaskId.parse(about);
          // Fleet work tells the owner something now only when the owner alone can act on it (ownerGate, as for a question).
          // A report goes at once only about the run a schedule filed (the one the owner scheduled); any other is gated as an alert.
          const unscheduled = kind === "report" && (task !== a.task || !(await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and created_by->>'kind' = 'schedule'", [ws, a.task])).rowCount);
          // Answer buttons ask something whatever the kind says, so they count as a decision here and at the brake.
          const asks = kind === "decision" || notice.questions !== undefined;
          if (asks || kind === "alert" || unscheduled) {
            // Both the run's own task and the one the notice names: naming another task of yours never leaves fleet work.
            const bad = (await ownerGate(tx, ws, { task: a.task, agent: a.agent, call: p.owner, asks })) ?? (task === a.task ? undefined : await ownerGate(tx, ws, { task, call: p.owner, asks }));
            if (bad) return { code: bad.code, why: bad.why };
          }
          const limit = await notifyBrake(tx, ws, { agent: a.agent, task, kind: asks ? "decision" : kind, now: e.now(), timezone: e.facts().timezone, key: { source: "core", id: a.effectKey(name) } });
          if (limit) return { code: "notify_limit", why: limit };
          const subject = subjectOf(p.owner);
          await recordNotice(tx, ws, { source: "core", key: a.effectKey(name), actor: { kind: "agent", agent: a.agent, attempt: a.attempt }, task, notice: { ...notice, ...(subject ? { subject } : {}) } });
          return null;
        }),
      );
      // A step journaled before `task` existed holds the brake's words alone.
      const refused = z.union([z.object({ code: z.string(), why: z.string() }), z.string().transform((why) => ({ code: "notify_limit", why }))]).nullable().parse(held);
      if (refused) return error(refused.code, refused.why);
      // A notice with one-tap answers asks something, so it never waits for the digest (notify/index.ts).
      return ok((kind === "done" || kind === "info") && !notice.questions ? "queued for the owner's next digest" : "queued for the owner's channels");
    },
  }),
  // Legacy's grant: the chief of staff's and the settler's, the agents that speak to the owner for the fleet.
  notify_recent: coreTool({
    ...LOCAL_TOOL_ROWS.notify_recent,
    run: async ({ e, ws, read }, p) => {
      const all = await read((tx) => recentNotices(tx, ws, e.now(), RECENT_PAGE, p.before));
      // Whole notices up to a reply that stays readable (one notice's text is cut to fit on its own); the rest is the next page.
      const page: { cursor: string; notice: (typeof all)[number]["notice"] }[] = [];
      let size = 200;
      for (const r of all) {
        let n = r.notice;
        while (JSON.stringify(n).length > RECENT_ENTRY_CHARS) n = { ...n, text: `${n.text.slice(0, Math.floor(n.text.length / 2))}…` };
        size += JSON.stringify(n).length + 1;
        if (page.length && size > RECENT_PAGE_CHARS) break;
        page.push({ cursor: r.cursor, notice: n });
      }
      const last = page.at(-1);
      const more = last && (page.length < all.length || all.length === RECENT_PAGE);
      return ok(JSON.stringify({ notices: page.map((x) => x.notice), ...(more ? { more_before: last.cursor } : {}) }));
    },
  }),
  task_assign: coreTool({
    access: "write", fenced: false,
    text: "Reassign this task, or a task under it, to another agent by key (`to`; left out, the agent that holds it now, and then `comment` is needed), with your `comment` (what is decided and what to do next), which wakes that agent. The fleet's settler may put any stuck open agent task back in work this way (a closed one, done or cancelled, stays closed; a standing chat stays put), and may hand it a task the owner holds, naming the agent that does the work (`to`): to hand it to the agent that does the work, or to restart an agent's own task. `unblock: true` (the settler's) drops the task's blockers too (a cycle of tasks blocked on each other, broken at this one).",
    schema: z.object({ task: Num, to: z.string().min(1).optional(), comment: z.string().min(1).max(20_000).optional(), unblock: z.boolean().optional() }),
    run: async ({ a, store, ws, name }, p) => {
      const t = await store.tx((tx) => taskByNumber(tx, ws, p.task));
      if (!t) return error("unknown_task", `no task #${p.task}`);
      const own = t.id === a.task || t.parent_id === a.task;
      // The settler settles stuck work with its delegator's authority: it may move any open task, not only its own. [legacy task_route]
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
        // The settler moves open tasks only, an owner-held one included [legacy task_route]; the step checks again under its lock.
        if (!own && (t.status === "done" || t.status === "cancelled")) return error("closed_task", `task #${t.number} is ${t.status}: a closed task stays closed, and new work is a new task`);
        // Legacy's route always carried the decision: a task the owner holds goes to an agent with the comment that says why.
        if (!own && !(await agentHeld(store, ws, t.id))) return error("comment_needed", `task #${t.number} is with the owner: say in a \`comment\` what is decided and what the agent does`);
        await a.assign(name, t.id, to);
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
        // A task the owner holds moves with the comment that says why, whichever way it is asked (legacy's route always carried it).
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
          await assign(w, t.id, { to: { agent }, by: by.actor, authority: by.authority, needsRequest: true, ...(starts ? { withNote: true } : {}) });
        }
        const freed = p.unblock ? await unblock(w, t.id) : 0;
        if (p.comment) await comment(w, t.id, { body: p.comment, by: by.actor, effect: by.effect });
        const key = z.string().parse((await w.tx.query("select key from core.agents where workspace_id = $1 and id = $2", [ws, agent])).rows[0]?.key);
        return { ok: `task #${t.number} ${to ? "reassigned to" : "back in work with"} ${key}${p.unblock ? `, ${freed} blocker${freed === 1 ? "" : "s"} dropped` : ""}` };
      });
      const r = z.object({ ok: z.string() }).or(z.object({ code: z.string(), error: z.string() })).parse(said);
      return "ok" in r ? ok(r.ok) : error(r.code, r.error);
    },
  }),
  ask: coreTool({
    access: "write", fenced: false,
    text: `A judgement you can't make yourself, even with your handbook, the brief, the owner's decisions and the advisor, goes to whoever makes it: ask them and wait for the answer. It goes to whoever asked for this task: the owner on their own task or your chat with them, the agent that delegated it, else the Fleet Steward, which settles it from the owner's decisions; with no Steward, the owner. \`question\` is the decision you need, with the context, the options and your recommendation. Offer \`questions\` with options (recommended first) when the answer is a choice: the owner taps one. ${OWNER_CALL_DOC}. On a task the Fleet Steward filed with \`owner_decision: true\`, an ask with no \`owner\` class reaches the owner with its options. The answer comes back to this run.`,
    // `questions`: choices the owner can answer with one tap (recommended option first); they may always answer in their own words.
    schema: z.object({ question: z.string().min(1).max(4_000), questions: Questions.optional(), owner: OwnerCall.optional() }),
    run: async ({ a, ws, name, read }, p) => {
      const route = await read((tx) => questionRoute({ tx, ws }, a.task, p.owner));
      if ("kind" in route) return error(route.code, route.why);
      const subject = subjectOf(p.owner);
      const r = await a.ask(name, `${p.question}${formMarker(p.questions)}`, { ownerCall: route.ownerCall, ...(route.ownerDecision ? { ownerDecision: true } : {}), ...(subject ? { subject } : {}) });
      return ok(r === "expired" ? "No answer came before the question expired." : `The answer${r.operator ? ", posted for the owner by their operator" : ""}:
${fence(r.reply, "answer")}`);
    },
  }),
  task_list: coreTool({
    access: "read", fenced: true,
    text: "Open tasks, newest first: `mine` for those assigned to you, `due` for your own reminders and checks still to come, `label` for those carrying a label. `done_since` (a UTC instant) lists the tasks done since then instead. `limit` (default 100, at most 200) is how many tasks the whole list holds; it comes in pages, and a page that ends early names the `cursor` to pass back (with the same filters) for the next.",
    // `done_since`: tasks closed as done since that UTC instant, instead of open ones. `limit`: the size of the whole list; `cursor`: the `more` note's, opaque.
    schema: z.object({
      mine: z.boolean().optional(),
      due: z.boolean().optional(),
      label: z.string().min(1).max(60).optional(),
      done_since: z.iso.datetime({ offset: true }).optional(),
      limit: z.number().int().min(1).max(LIST_LIMIT_MAX).optional(),
      cursor: z.string().max(40).optional(),
    }),
    run: async ({ e, a, ws, read }, p) => {
      // Newest first by number, which never changes: a cursor is the last number served and how many of `limit` are left.
      const at = p.cursor === undefined ? null : /^(\d{1,15})\.(\d{1,3})$/.exec(p.cursor);
      if (p.cursor !== undefined && !at) return error("bad_cursor", "cursor is not one from a task_list `more` note: pass it back unchanged, or leave it out to read the list from its top");
      const before = at ? Number(at[1]) : null;
      const left = at ? Number(at[2]) : (p.limit ?? LIST_DEFAULT);
      if (left < 1 || left > LIST_LIMIT_MAX) return error("bad_cursor", "cursor is not one from a task_list `more` note: pass it back unchanged, or leave it out to read the list from its top");
      const rows = await read(async (tx) => {
        const due = p.due === true;
        const { rows } = await tx.query(
          `select t.number, t.title, t.status, least(case when pe.due_at > $5 and pe.revision > pe.acked then pe.due_at end, k.due_at) as due_at from core.tasks t
           left join core.pending pe on pe.workspace_id = t.workspace_id and pe.task_id = t.id and pe.agent_id = t.assignee_agent_id
           left join lateral (select min(due_at) as due_at from core.wakes k where k.workspace_id = t.workspace_id and k.task_id = t.id and k.agent_id = $3 and k.agent_id = t.assignee_agent_id and k.due_at > $5) k on true
           where t.workspace_id = $1 and (case when $7::timestamptz is null then t.status not in ('done', 'cancelled') else t.status = 'done' and exists (select 1 from events.log l where l.workspace_id = t.workspace_id and l.task_id = t.id and l.kind = 'task.done' and l.at >= $7) end)
             and ($2::boolean is not true or t.assignee_agent_id = $3)
             and ($4::boolean is not true or (t.assignee_agent_id = $3 and ((pe.due_at > $5 and pe.revision > pe.acked) or k.due_at is not null)))
             and ($6::text is null or $6 = any(t.labels))
             and ($8::bigint is null or t.number < $8)
           order by t.number desc limit $9`,
          [ws, p.mine === true || due, a.agent, due, e.now(), p.label ?? null, p.done_since ?? null, before, left + 1],
        );
        return rows.map((r) => ({ number: Number(r.number), title: String(r.title), status: String(r.status), due: r.due_at instanceof Date ? r.due_at.toISOString() : null }));
      });
      const inList = rows.slice(0, left);
      const page: string[] = [];
      let size = 0;
      for (const r of inList) {
        const line = `#${r.number} [${r.status}]${r.due ? ` due ${r.due}` : ""} ${r.title}`;
        size += line.length + 1;
        if (page.length && size > LIST_PAGE_CHARS) break;
        page.push(line);
      }
      if (!page.length) return ok("No tasks.");
      const rest = left - page.length;
      // More inside the limit: the cursor. The limit reached with more behind it: say so, so a short list is not taken for the whole.
      const note =
        page.length < inList.length
          ? `\n\nMore: call again with cursor ${inList[page.length - 1]?.number}.${rest} for the next page.`
          : rows.length > left
            ? `\n\nThe list holds more than its limit: pass a larger \`limit\` (at most ${LIST_LIMIT_MAX}) or a \`label\` to narrow it.`
            : "";
      return ok(page.join("\n") + note);
    },
  }),
  task_get: coreTool({
    access: "read", fenced: true, status: true,
    text: "A task by number (this task when omitted): its title, status, the task it is part of, whether it carries the owner decision (the Steward marked it so an ask with no class reaches the owner), the markers it carries (such as source:<conversation>: where it came from, and what task_search finds it by), its latest 5 runs (when each started and ended, whose, how it ended: done, failed with why, refused or superseded; a run that said nothing still ran), its body and latest comments (the latest 10, or `limit` of them, at most 100; the oldest drop first when the reply would pass about 14,000 characters), each with its id and who wrote it, cut at 1,000 characters. `comment` (an id) reads that one comment in full (a long one in pages: pass the `offset` the reply names). `since` (a UTC instant) reads every comment after it instead, oldest first, so none is missed when many arrived; the reply ends with the `after` (a comment id) to read on from, now or on a later check.",
    // `comment`: one comment in full, paged by `offset` (legacy task_comments `comment`); `since` or `after`: every comment after that instant or comment, oldest first.
    schema: z.object({
      task: Num.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      comment: z.uuid().optional(),
      offset: z.number().int().min(0).optional(),
      since: z.iso.datetime({ offset: true }).optional(),
      after: z.uuid().optional(),
    }),
    run: async ({ a, ws, read }, p) => {
      const out = await read(async (tx) => {
        const { rows } = await tx.query(
          `select t.id, t.number, t.title, t.body, t.status, t.owner_decision, exists (select 1 from core.agents m where m.workspace_id = t.workspace_id and m.settler and m.enabled and m.reports_to = t.assignee_agent_id) as owner_decision_route, t.assignee_agent_id::text as assignee, p.number as parent, s.id as schedule, s.cron, s.tz, s.paused,
             array(select m.marker from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id order by m.marker) as markers,
             (select string_agg(split_part(r.subject_key, ':', 3) || ' ' || r.rev, ', ' order by r.subject_key) from core.subject_revs r
              where r.workspace_id = t.workspace_id and r.subject_key like 'schedule:' || lower(s.id::text) || ':%') as revs,
             ${setBySql("t.workspace_id", "'schedule:' || lower(s.id::text) || ':paused'")} as paused_by
           from core.tasks t left join core.tasks p on p.workspace_id = t.workspace_id and p.id = t.parent_id
           left join core.schedules s on s.workspace_id = t.workspace_id and s.id = t.schedule_id
           where t.workspace_id = $1 and (($2::bigint is null and t.id = $3) or t.number = $2)`,
          [ws, p.task ?? null, a.task],
        );
        if (!rows[0]) return null;
        // Newest first, as the reply budget keeps the newest; `since`/`after` read forward instead, in (at, id) order, so a page
        // boundary between comments of one instant neither skips nor repeats one.
        const forward = p.since !== undefined || p.after !== undefined;
        const c = await tx.query(
          `select c.id, c.author, c.authority, c.body, g.key as agent from core.comments c left join core.agents g on g.workspace_id = c.workspace_id and g.id::text = c.author->>'agent'
           where c.workspace_id = $1 and c.task_id = $2 and ($4::uuid is null or c.id = $4)
             and ($5::timestamptz is null or c.at > $5)
             and ($6::uuid is null or (c.at, c.id) > (select a.at, a.id from core.comments a where a.workspace_id = $1 and a.task_id = $2 and a.id = $6))
           order by ${forward ? "c.at, c.id" : "c.at desc, c.id desc"} limit $3`,
          [ws, rows[0].id, forward ? 100 : (p.limit ?? 10), p.comment ?? null, p.since ?? null, p.after ?? null],
        );
        // Its latest runs as the core recorded them: a wake that ran shows here whether or not it posted anything.
        const runs = await tx.query(
          `select x.id, x.started_at, x.ended_at, x.state, x.why, g.key from core.attempts x join core.agents g on g.workspace_id = x.workspace_id and g.id = x.agent_id
           where x.workspace_id = $1 and x.task_id = $2 order by x.started_at desc, x.id desc limit ${TASK_RUNS}`,
          [ws, rows[0].id],
        );
        // Who wrote each comment, as the core knows it: the task's assignee, another agent by key, the owner, or the source it came from.
        const who = (r: Record<string, unknown>) => {
          const author = z.object({ kind: z.string(), agent: z.string().optional(), connection: z.string().optional() }).parse(r.author);
          if (author.kind === "agent") return author.agent === rows[0]?.assignee ? "the assignee" : `agent ${String(r.agent ?? "unknown")}`;
          return r.authority === "owner" && (author.kind === "user" || author.kind === "connector") ? "the owner" : author.kind === "connector" ? `via ${author.connection ?? "?"}` : author.kind;
        };
        return {
          head: `#${rows[0].number} [${rows[0].status}] ${rows[0].title}${rows[0].parent ? ` (part of #${Number(rows[0].parent)})` : ""}${rows[0].owner_decision ? (rows[0].owner_decision_route ? "\nOwner decision: the Steward marked this task so an ask with no `owner` class reaches the owner." : "\nOwner decision: the Steward marked this task, but it is not assigned to the agent the Steward reports to, so an ask here goes back to the Steward.") : ""}${
            // The markers it carries (source:..., idempotency keys), as legacy's description showed them: where its item came from, and what task_search finds it by.
            markerLine(z.array(z.string()).parse(rows[0].markers))
          }${
            // What a change to its repeat through change_settings names: the schedule, its fields and their revisions (0 when never changed).
            rows[0].schedule ? `\nRepeats on schedule ${String(rows[0].schedule)}: cron ${String(rows[0].cron)}, tz ${String(rows[0].tz)}, paused ${String(rows[0].paused)} (set by ${String(rows[0].paused_by)}); revisions: ${String(rows[0].revs ?? "none changed yet")}` : ""
          }${runsLine(runs.rows.map((r) => RunRow.parse(r)))}`,
          body: cap(stripHidden(String(rows[0].body)), 6_000),
          comments: c.rows.map((r) => ({ id: String(r.id), by: `[${String(r.id)}] by ${who(r)}:`, body: stripHidden(String(r.body)) })),
          // An `after` that is no comment of this task would read as "caught up": it is refused instead.
          cursor: p.after === undefined || (await tx.query("select 1 from core.comments where workspace_id = $1 and task_id = $2 and id = $3", [ws, rows[0].id, p.after])).rowCount === 1,
        };
      });
      const t = z.object({ head: z.string(), body: z.string(), comments: z.array(z.object({ id: z.string(), by: z.string(), body: z.string() })), cursor: z.boolean() }).nullable().parse(out);
      if (!t) return error("unknown_task", `no task #${p.task}`);
      if (!t.cursor) return error("unknown_comment", `that task has no comment ${p.after ?? ""}: read again from a \`since\` instant`);
      if (p.comment) {
        const one = t.comments[0];
        if (!one) return error("unknown_comment", `that task has no comment ${p.comment}`);
        const from = p.offset ?? 0;
        if (/[\uDC00-\uDFFF]/.test(one.body.charAt(from))) return error("bad_offset", "offset falls inside a character: use the offset the last page named");
        const page = head(one.body.slice(from), READ_FULL);
        const rest = from + page.length < one.body.length ? `\n\n(${one.body.length - from - page.length} more characters: read on with offset ${from + page.length})` : "";
        return ok(`${t.head}\n\n---\n${one.by}\n${page}${rest}`);
      }
      const shown = (c: { by: string; body: string }) => `${c.by}\n${cap(c.body, 1_000)}`;
      if (p.since !== undefined || p.after !== undefined) {
        // Oldest first: what fits the budget, then the comment to read on after, so none is missed.
        let room = READ_FULL - t.head.length;
        const kept: { id: string; text: string }[] = [];
        for (const c of t.comments) {
          room -= shown(c).length + 6;
          if (room < 0 && kept.length) break;
          kept.push({ id: c.id, text: shown(c) });
        }
        const last = kept.at(-1)?.id ?? p.after;
        const more = kept.length < t.comments.length || t.comments.length === 100;
        const next = last ? `\n\n${more ? "More comments follow: read on" : "That is every comment so far: a later check reads on"} with after ${last}.` : "\n\nNo comments since then.";
        return ok(`${[t.head, ...kept.map((c) => `---\n${c.text}`)].join("\n\n")}${next}`);
      }
      // The newest comments win the reply budget: older ones drop first, never the latest.
      let room = 14_000 - t.head.length - t.body.length;
      const kept: string[] = [];
      for (const c of t.comments) {
        room -= shown(c).length + 6;
        if (room < 0 && kept.length) break;
        kept.push(shown(c));
      }
      return ok([t.head, t.body, ...kept.reverse().map((c) => `---\n${c}`)].join("\n\n"));
    },
  }),
  run_log: coreTool({
    access: "read", fenced: true,
    text: "Read another run's session log by the run id `task_get` shows. Without `file`, both logs' first pages: `events` (the run's events.jsonl, or progress.jsonl when it has none) and `harness` (harness.log). With `file`, page that one from `from`, the offset the last page named. Only runs of tasks in your workspace, and the harness only when you hold every read grant the run's agent held. Every page is masked against the install's secrets and known token shapes and capped at 8,000 characters; a run whose session folder was removed no longer keeps its logs.",
    schema: z.object({ run: z.string().min(1).max(200), file: z.enum(["events", "harness"]).optional(), from: z.number().int().min(0).optional() }),
    run: async ({ e, a }, p) => {
      const log = e.runLog;
      if (!log) return error("unavailable", "this install reads no run logs");
      const view = await log(a, p.run, p.file, p.file ? (p.from ?? 0) : 0, p.file ? RUN_LOG_PAGE : RUN_LOG_BOTH);
      if ("kind" in view) return error(view.code, view.why);
      if (p.file && !view.files[p.file]) return p.file === "harness" && view.withheld ? error("not_allowed", view.withheld) : error("unknown_file", `run ${p.run} has no ${p.file} log`);
      return ok(runLogText(view, p.file, p.file ? (p.from ?? 0) : 0));
    },
  }),
  task_search: coreTool({
    access: "read", fenced: true,
    text: "Find tasks you don't know by number (one you know by number: read it with task_get). Tasks, whoever filed them: those carrying a `marker` (such as source:<conversation>), or those matching `query` (the words of a request: look for a recurring task that already does it before making one). Open ones only; `closed: true` includes done and cancelled ones; `limit` at most 25 for a `query`.",
    // Either a marker (an exact lookup) or `query` (the request's words, matched against tasks' titles, descriptions and comments).
    schema: z.object({ marker: z.string().min(1).max(500).optional(), query: z.string().min(1).max(300).optional(), closed: z.boolean().optional(), limit: z.number().int().min(1).max(25).optional() }),
    run: async ({ e, ws, read }, p) => {
      if ((p.marker === undefined) === (p.query === undefined)) return error("invalid", p.marker === undefined ? "the call had neither `marker` nor `query`: give one" : "give `marker` or `query`, not both");
      if (p.query !== undefined) {
        const q = p.query;
        const search = e.searchTasks;
        if (!search) return error("unavailable", "this install searches no tasks by words");
        const found = await read((tx) => search(tx, ws, q, { limit: p.limit ?? 10, open: p.closed !== true }));
        const hits = found;
        return ok(hits.map((r) => `${r.identifier} [${r.status}] ${r.title}`).join("\n") || (p.closed ? "No task matches those words." : "No open task matches those words."));
      }
      const rows = await read(async (tx) =>
        (
          await tx.query(
            `select t.number, t.title, t.status from core.task_markers m join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
             where m.workspace_id = $1 and m.marker = $2 and ($3::boolean or t.status not in ('done', 'cancelled'))
             order by t.status in ('done', 'cancelled'), case when t.status in ('done', 'cancelled') then -t.number else t.number end limit ${LIST_MAX}`,
            [ws, p.marker ?? "", p.closed === true],
          )
        ).rows.map((r) => `#${Number(r.number)} [${String(r.status)}] ${String(r.title)}`),
      );
      return ok(z.array(z.string()).parse(rows).join("\n") || (p.closed ? "No task carries that marker." : "No open task carries that marker."));
    },
  }),
  task_attachment: coreTool({
    access: "read", fenced: true,
    text: "A task's attached files by task number: without `file` the list (name, type, size); with a file's name or id its text, when the file is text. A long list or text comes in pages: pass the `from` the last page names.",
    // `file`: an attachment's name or id from the list this tool returns without it. `from`: where the next page of the list (an index) or of the file's text (a character offset) starts, as the last page said.
    schema: z.object({ task: Num, file: z.string().min(1).max(300).optional(), from: z.number().int().min(0).optional() }),
    run: async ({ ws, name, read }, p) => {
      const from = p.from ?? 0;
      const out = await read(async (tx) => {
        const t = await taskByNumber(tx, ws, p.task);
        if (!t) return null;
        const { rows } = await tx.query("select id, name, mime, octet_length(bytes) as size from core.attachments where workspace_id = $1 and task_id = $2 order by name, id", [ws, t.id]);
        const files = z.array(z.object({ id: z.string(), name: z.string(), mime: z.string(), size: z.coerce.number() })).parse(rows);
        if (p.file === undefined) return { files };
        const hits = files.filter((f) => f.id === p.file || f.name === p.file);
        const one = hits[0];
        if (hits.length !== 1 || !one) return { files, unclear: hits.length };
        if (!TEXT_MIME.test(one.mime)) return { files, binary: true };
        const bytes = await tx.query("select bytes from core.attachments where workspace_id = $1 and id = $2", [ws, one.id]);
        const text = stripHidden(Buffer.from(z.instanceof(Uint8Array).parse(bytes.rows[0]?.bytes)).toString("utf8"));
        // Only the page is journaled with the step; a NUL (a UTF-16 file read as UTF-8) is no text Postgres can keep.
        if (text.includes("\u0000")) return { files, binary: true };
        const start = from > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(from)) && /[\uD800-\uDBFF]/.test(text.charAt(from - 1)) ? -1 : from;
        const body = start < 0 ? "" : head(text.slice(start), ATTACHMENT_PAGE);
        return { files, page: { start, body, more: start >= 0 && start + body.length < text.length } };
      });
      const r = z.object({ files: z.array(z.object({ id: z.string(), name: z.string(), mime: z.string(), size: z.number() })), unclear: z.number().optional(), binary: z.boolean().optional(), page: z.object({ start: z.number(), body: z.string(), more: z.boolean() }).optional() }).nullable().parse(out);
      if (!r) return error("unknown_task", `no task #${p.task}`);
      if (p.file === undefined) {
        // Whole entries up to the reply budget (names are the uploader's and may be long), at least one.
        const lines: string[] = [];
        let size = 0;
        for (const f of r.files.slice(from, from + LIST_MAX)) {
          const line = `- ${f.name} (${f.mime}, ${f.size} bytes, id ${f.id})`;
          if (lines.length && size + line.length > ATTACHMENT_PAGE) break;
          lines.push(line);
          size += line.length + 1;
        }
        const next = from + lines.length;
        return ok(`${lines.join("\n") || "No attachments."}${next < r.files.length ? `\n…more: call again with from=${next}` : ""}`);
      }
      // The reply names no attachment: its name and type are the uploader's words, which only the fenced list carries.
      if (r.unclear !== undefined) return error("unknown_file", r.unclear === 0 ? "the task has no attachment by that name or id; call without file for the list" : "several attachments carry that name; use an id from the list");
      if (r.binary) return error("not_text", "that attachment is not text, so it cannot be read here");
      const pg = r.page;
      if (!pg) return error("not_text", "that attachment is not text, so it cannot be read here");
      if (pg.start < 0) return error("bad_offset", "from falls inside a character: use the from the last page named");
      return ok(`${pg.body}${pg.more ? `\n…more: call again with from=${pg.start + pg.body.length}` : ""}`);
    },
  }),
  task_close: coreTool({
    access: "write", fenced: false, outcome: true,
    text: "Close a task as done or cancelled, with an optional note: one call, the note in it (on the task you are working on, the note is posted when your run ends without a reply; a reply is the record otherwise). `task` closes that numbered task (only when closing it is the job); leave `task` out to close the task you are working on, which closes when your run ends. In a standing chat, your reply ends the turn instead.",
    schema: z.object({ task: Num.optional(), status: z.enum(["done", "cancelled"]), note: z.string().max(4_000).optional() }),
    run: async ({ e, a, store, ws, name }, p) => {
      const t = p.task === undefined ? undefined : await store.tx((tx) => taskByNumber(tx, ws, p.task ?? 0));
      if (p.task !== undefined && !t) return error("unknown_task", `no task #${p.task}`);
      if (!t || t.id === a.task) {
        if (e.standing) return error("standing_task", "end the turn with your reply");
        return { text: `this task closes as ${p.status} when your run ends`, close: p.status, ...(p.note ? { note: p.note } : {}) };
      }
      // A recipe run ends its own work; closing other tasks needs the scope to name it.
      if (e.scope !== null && !e.scope.includes("core.task_close")) return error("not_in_scope", "this run closes only its own task");
      if (t.status === "done" || t.status === "cancelled") return ok(`task #${t.number} is already ${t.status}`);
      // A chat or a feed someone watches stays open, whoever asks to close it.
      if (await standingTask(store, ws, t.id)) return error("standing_task", `task #${t.number} is a standing chat or feed and stays open`);
      await a.close(name, t.id, p.status, p.note);
      return ok(`task #${t.number} closed as ${p.status}`);
    },
  }),
  remind_at: coreTool({
    access: "write", fenced: false,
    text: "Record that this task waits until a time, so it isn't left idle: at `at` (a UTC instant) you run again on this task with `note` as your input, and the chat stays free meanwhile. Use it when no event can wake you (a card, a person outside the fleet, a time someone named): a pull request, issue or commit closing, merging or going live is `github_wait`, other tasks finishing is `task_block`, and a judgement you can't make yourself is `ask`. A comment or a notice on the task never substitutes for an armed wait: whatever you still watch when a run ends needs one. End your turn after it.",
    // A UTC instant with an offset, to the minute or finer, as the facts line shows them (2026-11-28T05:00Z).
    schema: z.object({ at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/).refine((s) => !Number.isNaN(Date.parse(s)), "not a real instant"), note: z.string().min(1).max(1_000) }),
    run: async ({ a, name }, p) => {
      const at = new Date(p.at).toISOString();
      return ok((await a.wake(name, { due: new Date(p.at), note: p.note })) ? `reminder set for ${at}: you run again on this task then, with the note` : `a reminder is already armed in that minute: you run again on this task then (its first note stands)`);
    },
  }),
  memory_note: coreTool({
    access: "write", fenced: false,
    text: "Remember one fact or lesson as a plain statement (at most 500 characters), with its source (a task id or an https link) and `ends`, when it stops holding: `never` for a lesson or how something works; a task (`#12`) for a state that ends when that task is done or cancelled (a hold, a freeze, an incident, a pending fix: name the task that tracks it); or a UTC instant (`2026-12-10T09:00Z`) when it ends at a time. A `never` fact whose text names a task (`#12`, `T-12`) ends with that task, and one naming a closed task is refused. Once it ends the fact leaves your memory by itself. A note about how a tool or person behaves has as its source the run or tool result that showed it. It is in your context from your next run. Memory holds facts; a standing rule goes in your handbook. When memory is full, compact it with memory_rewrite.",
    schema: z.object({ fact: z.string().min(1), src: z.string().min(1), ends: z.string().min(1) }),
    run: async ({ e, a, ws, name, read }, p) => {
      const day = new Intl.DateTimeFormat("en-CA", { timeZone: e.facts().timezone }).format(e.now());
      const r = await read(async (tx) => {
        if (!(await holds(tx, refOf(a)))) throw stale();
        return note(tx, ws, a.agent, { fact: p.fact, src: p.src, day, ends: p.ends }, { attempt: a.attempt, effectKey: a.effectKey(name), item: a.item, now: e.now() });
      });
      return "ok" in r ? ok("noted") : error(r.code, r.why);
    },
  }),
  memory_forget: coreTool({
    access: "write", fenced: false,
    text: "Forget every remembered fact containing this text, for good.",
    schema: z.object({ fact: z.string().min(1) }),
    run: async ({ e, a, ws, name, read }, p) => {
      const r = await read(async (tx) => {
        if (!(await holds(tx, refOf(a)))) throw stale();
        return forget(tx, ws, a.agent, p.fact, { attempt: a.attempt, effectKey: a.effectKey(name), item: a.item, now: e.now() });
      });
      return "ok" in r ? ok(`forgot ${r.forgotten} fact(s)`) : error(r.code, r.why);
    },
  }),
  memory_read: coreTool({
    access: "read", fenced: true,
    text: "Read your memory: its lines (date, src, fact, ends), oldest first, its size against the limit, and its digest (memory_rewrite needs it). A long memory comes in pages: when the reply has `next`, call again with `from` set to it and `digest` set to the first page's digest.",
    schema: z.object({ from: z.number().int().min(0).optional(), digest: z.string().optional() }),
    run: async ({ e, a, ws, read }, p) => {
      const m = await read(async (tx) => {
        if (!(await holds(tx, refOf(a)))) throw stale();
        return memoryRead(tx, ws, a.agent, e.now(), { from: p.from ?? 0, ...(p.digest ? { digest: p.digest } : {}), page: MEMORY_PAGE });
      });
      return "kind" in m ? error(m.code, m.why) : ok(JSON.stringify(m));
    },
  }),
  memory_rewrite: coreTool({
    access: "write", fenced: false,
    text: "Replace your memory with `facts` (each {date, src, fact, ends}, as memory_read gives them) to compact it: merge, fix or drop lines, given the `digest` from memory_read (a refusal that it changed means read again). A line you keep unchanged stays as it is; a new or changed one passes a note's checks and counts as your newest. Lines you drop are forgotten, and a fact no line carries any more isn't learned again.",
    schema: z.object({ facts: z.array(z.object({ date: z.string(), src: z.string(), fact: z.string(), ends: z.string().min(1) })).max(200), digest: z.string().min(1) }),
    run: async ({ e, a, ws, name, read }, p) => {
      const r = await read(async (tx) => {
        if (!(await holds(tx, refOf(a)))) throw stale();
        return rewrite(tx, ws, a.agent, p, { attempt: a.attempt, effectKey: a.effectKey(name), item: a.item, now: e.now() });
      });
      return "ok" in r ? ok(r.lines === undefined ? `memory rewritten: ${r.size} characters` : `memory rewritten: ${r.lines} line(s) now (${r.before} before), ${r.size} characters`) : error(r.code, r.why);
    },
  }),
  skill_read: coreTool({
    access: "read", fenced: false,
    text: "Load one of your skills by id (or one of its references) and follow it.",
    schema: z.object({ id: z.string().min(1), ref: z.string().optional() }),
    run: async ({ e, read }, p) => {
      if (!e.agentSkills.includes(p.id)) return error("not_your_skill", `${p.id.slice(0, 80)} is not one of your skills`);
      const s = e.skills().get(p.id);
      if (!s) return error("unknown_skill", `skill ${p.id.slice(0, 80)} is not loaded`);
      // A reference by the name it lists or the path its skill links (`references/slack.md`).
      const ref = p.ref?.replace(/^(?:\.\/)?references\//, "").replace(/\.md$/, "");
      if (ref !== undefined && !s.refs.includes(ref)) return error("unknown_reference", `${p.id} has no reference ${(p.ref ?? "").slice(0, 80)}`);
      const file = ref === undefined ? s.file : join(dirname(s.file), "references", `${ref}.md`);
      const text = await read(async () => readFileSync(file, "utf8"));
      return ok(z.string().parse(text));
    },
  }),
  advisor_ask: coreTool({
    access: "read", fenced: false,
    text: `Ask a stronger model (the advisor) for advice, billed to your run, at most ${ADVISOR_CALLS} times a run. Use it when a question needs several sources, a definition or judgement call, or a join or comparison, or the owner will act on the answer (once the facts are gathered, before you answer); when the same approach has failed twice; before an irreversible or costly step; on a design choice with real trade-offs; in an unfamiliar system. \`question\`: the decision. \`context\`: what you tried, the error or facts with links, the options and your leaning (at least ${ADVISOR_BRIEF_MIN} characters in all). Its answer is advice: you decide and do the work.`,
    schema: z.object({ question: z.string().min(1), context: z.string().optional() }),
    run: async ({ e, name }, p) => {
      const q = p.question.trim();
      const c = p.context?.trim() ?? "";
      if (!q || `${q} ${c}`.trim().length < ADVISOR_BRIEF_MIN || [q, c].some((x) => /^\W*placeholder\W*$/i.test(x)))
        return error("brief_too_short", `ask the real question, with what you tried, the error or facts, and the options (at least ${ADVISOR_BRIEF_MIN} characters in all)`);
      // Answers this run already got; a failed call gives its slot back.
      if (e.counters.advice >= ADVISOR_CALLS) return error("advisor_limit", `${ADVISOR_CALLS} advisor calls a run are used: decide yourself`);
      const r = await sideCall(e, `${name}:advice`, "advisor", e.prompts.advisor.text, `${q}${c ? `\n\n${fence(c, "context")}` : ""}`);
      if ("failed" in r) return error("advisor_failed", r.failed);
      e.counters.advice++;
      return ok(`${cap(r.text, ADVICE_MAX_CHARS)}\n\n(advisor calls left this run: ${ADVISOR_CALLS - e.counters.advice})`);
    },
  }),
  fanout_map: coreTool({
    access: "read", fenced: false,
    text: "Run one instruction over up to 25 items you already have (documents, threads, records) in parallel on a fast model with no tools; each item's answer comes back in order, `not_covered` where it failed. Use it for wide, mechanical reading (extract, classify, summarise each); you keep synthesis and verification.",
    schema: z.object({ instruction: z.string().min(1), items: z.array(z.string()).min(1).max(FANOUT_ITEMS) }),
    run: async ({ e, name }, p) => {
      const results: string[] = new Array<string>(p.items.length).fill("");
      let nextItem = 0;
      const worker = async () => {
        while (nextItem < p.items.length) {
          const k = nextItem++;
          const r = await sideCall(e, `${name}:f${k}`, "default", e.prompts.fanout.text, `${p.instruction}\n\n${fence(p.items[k] ?? "", "item")}`);
          results[k] = "failed" in r ? "not_covered" : cap(r.text, FANOUT_RESULT_MAX);
        }
      };
      await Promise.all(Array.from({ length: Math.min(FANOUT_AT_ONCE, p.items.length) }, worker));
      return ok(results.map((r, k) => `## Item ${k + 1}\n${r}`).join("\n\n"));
    },
  }),
  owner_profile: coreTool({
    access: "read", fenced: false,
    text: "The owner's profile: how they work and their standing decisions (its \"Owner decisions\" lines). Look here before asking anyone.",
    schema: z.object({}),
    run: async ({ ws, read }) => {
      const text = await read(async (tx) => z.string().catch("").parse((await tx.query("select value from core.settings where workspace_id = $1 and key = 'owner_profile'", [ws])).rows[0]?.value));
      return ok(text.trim() || "The owner has recorded no profile or decisions yet.");
    },
  }),
  fleet_status: coreTool({
    ...LOCAL_TOOL_ROWS.fleet_status,
    run: async ({ e, a, store, ws, name }, p) => {
      // One transaction: the attempt still holds its task and its agent is still the settler when the read is taken, and a
      // replay returns the journaled answer of that same check.
      const fleetRead = async (tx: Tx) => {
        if (!(await holds(tx, refOf(a)))) throw stale();
        if (p.agent === undefined) return { status: await fleetStatus(tx, ws, e.now(), p.owner_after, e.fleet ? { gate: e.fleet } : {}) };
        const settler = await tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled", [ws, a.agent]);
        if (!settler.rowCount) return { refused: true };
        return { agent: (await agentReview(tx, ws, p.agent, { memory: (id) => memoryView(tx, ws, AgentId.parse(id), e.now()), from: p.from ?? 0, now: e.now() })) ?? null };
      };
      // The fleet read carries the live deploy: the updater's answer, read in the same journaled step.
      const out = await a.step(name, async () => {
        const deploy = p.agent === undefined && e.deploy ? await e.deploy().catch((err: unknown) => `unreadable: ${err instanceof Error ? err.message.slice(0, 200) : "the updater did not answer"}`) : null;
        const r = await store.tx(fleetRead);
        return "status" in r ? { ...r, deploy } : r;
      });
      const r = z.object({ refused: z.literal(true).optional(), status: z.unknown().optional(), agent: z.unknown().optional(), deploy: z.unknown().optional() }).parse(out);
      if (r.refused) return error("not_the_settler", "only the fleet's settler reviews one agent");
      if (p.agent !== undefined && r.agent === null) return error("unknown_agent", `no agent with key ${p.agent.slice(0, 60)}; core__team lists them, and fleet_status with no arguments reads the whole fleet`);
      return ok(p.agent === undefined ? fitted(r.status, { deploy: r.deploy ?? "not known: this install has no updater" }) : fitted(r.agent));
    },
  }),
}), ...Object.entries(TASK_TOOLS), ...Object.entries(FLEET_TOOLS)]);

// A granted tool's row is written at start from LOCAL_TOOL_ROWS, without the loop: a tool granted here alone would never be installed.
for (const [n, t] of CORE_TOOLS) if (t.granted && !Object.hasOwn(LOCAL_TOOL_ROWS, n)) throw new Error(`core tool ${n} is granted but has no row in tool-rows`);

/** The core tool `tool` names, if it is one. */
export const coreToolOf = (tool: string): CoreTool | undefined => CORE_TOOLS.get(tool);
/** A core tool the loop runs itself; the others on connection `core` (the settings tools) are grant-checked writes. */
export const isLocalCore = (tool: string): boolean => CORE_TOOLS.has(tool);

const schemaOf = (t: CoreTool): Record<string, unknown> => inputSchema(t.schema);

/** Every local core tool's view; the context offers the granted ones only where granted (and the settler's to the settler). */
export function coreTools(): CoreToolView[] {
  return [...CORE_TOOLS].map(([n, t]) => ({
    view: toolView("core", n, { description: t.text, parameters: schemaOf(t), access: t.access, fenced: t.fenced }),
    granted: t.granted === true,
    settler: t.settler === true,
    outcome: t.outcome === true,
  }));
}
/** The local core tools every run of an agent is offered (before a recipe scope), by name. */
export const offeredCore = (settler: boolean): string[] => [...CORE_TOOLS].filter(([, t]) => !t.granted || (settler && t.settler)).map(([n]) => n);


const standingTask = async (store: Store, ws: string, id: TaskId) =>
  ((
    await store.tx((tx) => tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and chat_agent is not null union all select 1 from core.subscriptions where workspace_id = $1 and task_id = $2", [ws, id]))
  ).rowCount ?? 0) > 0;
const numberOf = async (store: Store, ws: string, id: TaskId) =>
  z.coerce.number().parse((await store.tx((tx) => tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ws, id]))).rows[0]?.number);

/**
 * A paid side call (the advisor, fan-out, the chat's promise check, the web search) in its own step: a failure is
 * journaled as such. `web`: the provider's hosted search runs in the call; its fee is reserved beside the tokens, and the
 * answer comes back with the links it cites.
 */
export async function sideCall(e: Pick<ToolEnv, "a" | "store" | "models" | "billedCall" | "taskSince">, step: string, role: Role, instructions: string, text: string, o: { web?: boolean } = {}): Promise<{ text: string; searched?: boolean | undefined } | { failed: string }> {
  const { a } = e;
  const out = await a.step(step, async () => {
    const pick = e.models.resolve(`role:${role}`);
    const req: TurnRequest = { model: pick.model, effort: pick.effort, instructions, input: [{ role: "user", content: text }], tools: [], affinity: a.agent, maxOutput: 0, ...(o.web ? { web: true } : {}) };
    const est = e.models.estimateUsd(req, TASK_USD);
    // Only the provider's failure is this call's own: policy, billing and storage failures end the step as usual.
    const call = (billed: string) => billedTurn(e, refOf(a), billed, req, { taskSince: e.taskSince, estimate: { usd: est.usd + (o.web ? WEB_SEARCH_RESERVE_USD : 0), maxOutput: est.maxOutput } });
    // The provider call retries itself (`billedTurn` owns that); what comes back is the answer or a failure that stays.
    const turn = await call(step);
    if (turn instanceof ModelError) return { failed: turn.message.slice(0, 300) };
    // A cut-off or tool-calling answer is not an answer.
    return turn.kind === "final" ? (o.web ? { text: withSources(turn.text, turn.output), searched: searchRan(turn.output) } : { text: turn.text }) : { failed: turn.kind === "incomplete" ? `the answer was cut off (${turn.reason})` : "the answer was not plain text" };
  });
  return z.union([z.object({ text: z.string(), searched: z.boolean().optional() }), z.object({ failed: z.string() })]).parse(out);
}

// What one hosted search may cost beyond its tokens (OpenRouter's Exa: about $0.007 a search, at most two a call, and the
// results' text as input), held with the call's reservation and settled at the real cost.
const WEB_SEARCH_RESERVE_USD = 0.05;
const Cited = z.looseObject({ type: z.literal("message"), content: z.array(z.looseObject({ annotations: z.array(z.looseObject({ type: z.string(), url: z.string().optional(), title: z.string().optional() })).optional() })) });
// Evidence the hosted search ran: a completed search call in the output, or a page it cited.
const searchRan = (output: Record<string, unknown>[]) =>
  output.some((i) => i["type"] === "web_search_call" && i["status"] === "completed") || output.some((i) => Cited.safeParse(i).data?.content.some((p) => p.annotations?.some((n) => n.type === "url_citation" && Boolean(n.url))) === true);
/** The answer, then each page its search cited (the Responses `url_citation` annotations) that the text doesn't already link. */
function withSources(text: string, output: Record<string, unknown>[]): string {
  const seen = new Map<string, string>();
  for (const item of output) {
    const m = Cited.safeParse(item);
    if (!m.success) continue;
    for (const part of m.data.content) for (const n of part.annotations ?? []) if (n.type === "url_citation" && n.url && !seen.has(n.url)) seen.set(n.url, n.title ?? "");
  }
  const extra = [...seen].filter(([url]) => !text.includes(url));
  return extra.length ? `${text}\n\nSources:\n${extra.map(([url, title]) => `- ${title ? `${title}: ` : ""}${url}`).join("\n")}` : text;
}

// A fleet read stays whole JSON inside one tool reply: the longest list gives up its last rows (marked `more`) until it fits.
const FLEET_REPLY_MAX = 14_000;
// `first`: fields shown first and never cut (the live deploy).
function fitted(v: unknown, first: Record<string, unknown> = {}): string {
  const whole = (lists: unknown) => JSON.stringify(typeof lists === "object" && lists !== null ? { ...first, ...lists } : lists);
  let text = whole(v);
  const lists = z.record(z.string(), z.object({ items: z.array(z.unknown()), more: z.boolean() })).safeParse(v);
  if (!lists.success) return text;
  const out = lists.data;
  while (text.length > FLEET_REPLY_MAX) {
    const longest = Object.values(out).reduce((a, b) => (b.items.length > a.items.length ? b : a));
    if (!longest.items.length) break;
    longest.items.pop();
    longest.more = true;
    text = whole(out);
  }
  return text;
}

const agentHeld = async (store: Store, ws: string, task: TaskId) =>
  ((await store.tx((tx) => tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 and assignee_agent_id is not null", [ws, task]))).rowCount ?? 0) > 0;
const isSettler = async (store: Store, ws: string, agent: AgentId) =>
  ((await store.tx((tx) => tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled", [ws, agent]))).rowCount ?? 0) > 0;

export async function runCore(e: ToolEnv, name: string, tool: string, raw: unknown): Promise<CoreResult> {
  const t = CORE_TOOLS.get(tool);
  if (!t) return error("unknown_tool", `no core tool ${tool}`);
  const { a, store } = e;
  const ws = a.ws;
  if (t.granted) {
    const may = await store.tx((tx) =>
      tx.query(
        "select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'core' and tool = $3 union all select 1 from core.agents where workspace_id = $1 and id = $2 and settler and enabled and $4",
        [ws, a.agent, tool, t.settler === true],
      ),
    );
    if (!may.rowCount) return error("not_granted", `${tool} is not one of your tools`);
  }
  return t.run({ e, a, store, ws, name, tool, granted: t.granted === true, settler: t.settler === true, read: (fn) => a.step(name, () => store.tx(fn)) }, raw);
}
const checkBody = (n: number) =>
  `A check you set when task #${n} was filed from your chat. Look at task #${n} with core__task_get. If it is still open, report one line on its status with core__report. Either way, close this task with core__task_close and end with exactly NO_REPLY.`;

/** Woken by the owner's operator alone: its comments, plus the chat's first `assigned` input; any other input is an independent wake. */
function operatorOnly(inputs: AttemptCtx["inputs"]): boolean {
  const kinds = inputs.map((n) => z.object({ kind: z.string(), operator: z.literal(true).optional() }).safeParse(n.body).data);
  return kinds.some((k) => k?.kind === "comment" && k.operator) && kinds.every((k) => k?.kind === "assigned" || (k?.kind === "comment" && k.operator));
}

import { z } from "zod";
import { recordNotice } from "../events/index.ts";
import { Actor, AgentId, maskOwnerText, ownerSaid, refuse, TaskId, type Refusal, ARMED, OPEN_TASK } from "../kinds/index.ts";
import { cutTitle } from "../text/index.ts";
import { fleetWork } from "./owner-call.ts";
import { authorityFor, comment, createTask, emit, quietChatTask, type W } from "./tasks.ts";

// The owner's chats: a chat is a task that names the agent it is with (`chat_agent`), and an agent has as many as the owner
// starts. `agents.chat_task` is only the one chat a channel's messages land in (`chatTask`). Settling is the Board's own
// state on a chat, never a close; a settled chat returns on its own when anything is said on it (`comment`).

export type Said = { task: TaskId; comment: string };

export type ChatState = {
  id: TaskId;
  number: number;
  conversation: string | null;
  channel: string | null;
  thread: string | null;
  assignee_agent_id: AgentId | null;
  chat_agent: AgentId | null;
};

/** The task row a chat's answer reads: its channel conversation, number and whose chat it is. */
export async function chatOf(w: Pick<W, "tx" | "ws">, task: TaskId): Promise<ChatState | undefined> {
  const { rows } = await w.tx.query(
    `select t.id, t.number, t.conversation, t.conversation_channel as channel, t.conversation_thread as thread,
            t.assignee_agent_id, t.chat_agent
       from core.tasks t where t.workspace_id = $1 and t.id = $2`,
    [w.ws, task],
  );
  return z.object({ id: TaskId, number: z.coerce.number(), conversation: z.string().nullable(), channel: z.string().nullable(), thread: z.string().nullable(), assignee_agent_id: AgentId.nullable(), chat_agent: AgentId.nullable() }).optional().parse(rows[0]);
}

const NOTICE_MAX = 4_000;

/**
 * A chat's reply notice: the words, cut with a pointer to the Board, to the channel the chat answers on. Only a chat its
 * own agent still holds answers there; `replyToChannel` (a chat run's finish) and the operator-ask route share this path.
 */
export async function recordChatReply(w: Pick<W, "tx" | "ws" | "taskLink">, o: { chat: ChatState; agent: AgentId; key: string; actor: Actor; text: string; via: string }): Promise<void> {
  if (o.chat.assignee_agent_id !== o.agent || o.chat.chat_agent !== o.agent) return;
  const where = w.taskLink ? w.taskLink(o.chat.number) : "the Board";
  const more = `\n\n… the rest is on ${where}`;
  let cut = o.text.slice(0, NOTICE_MAX - more.length);
  // Never half a surrogate pair: the event's JSON would refuse it.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  const text = o.text.length > NOTICE_MAX ? `${cut}${more}` : o.text;
  const entry = (o.chat.conversation?.split("|")[4] ?? "") || undefined;
  await recordNotice(w.tx, w.ws, {
    source: "core",
    key: o.key,
    actor: o.actor,
    task: o.chat.id,
    notice: { kind: "reply", text, dedupe_key: o.key, via: o.via, ...(o.chat.channel && o.chat.thread ? { channel: o.chat.channel, thread: o.chat.thread, ...(entry ? { entry } : {}) } : {}) },
  });
}

// The operator channel is the lead agent's chat: the one agent nobody manages (the operator session reads its chat
// task). A settler's manager is that lead in the default team; with no such link, a lone enabled non-internal lead.
async function operatorChannelAgent(w: Pick<W, "tx" | "ws">, settler: AgentId): Promise<AgentId | undefined> {
  const settlerRow = (await w.tx.query("select reports_to from core.agents where workspace_id = $1 and id = $2 and enabled and not internal", [w.ws, settler])).rows[0];
  const reportsTo = AgentId.nullable().parse(settlerRow?.reports_to ?? null);
  if (reportsTo) {
    let cur: AgentId | null = reportsTo;
    const seen = new Set<string>();
    for (let i = 0; cur && i < 20; i++) {
      if (seen.has(cur)) return undefined;
      seen.add(cur);
      const a = z.object({ reports_to: AgentId.nullable(), enabled: z.boolean(), internal: z.boolean() }).optional().parse(
        (await w.tx.query("select reports_to, enabled, internal from core.agents where workspace_id = $1 and id = $2", [w.ws, cur])).rows[0],
      );
      if (!a || !a.enabled || a.internal) return undefined;
      if (!a.reports_to) return AgentId.parse(cur);
      cur = a.reports_to;
    }
    return undefined;
  }
  const { rows } = await w.tx.query("select id from core.agents where workspace_id = $1 and reports_to is null and enabled and not internal and not settler", [w.ws]);
  return rows.length === 1 ? AgentId.parse(rows[0].id) : undefined;
}

type OperatorAskPosted = { chat: TaskId; number: number; relayed: boolean };

type OperatorAskFiling = { title: string; body: string; assignee_agent_id: AgentId | null; settler: AgentId };

/** The Fleet Steward's Operator ask filing a task carries, when a Fleet Steward filed it under an Operator ask title or marker. */
export async function operatorAskOf(w: Pick<W, "tx" | "ws">, task: TaskId, proposedTitle?: string): Promise<OperatorAskFiling | undefined> {
  const { rows } = await w.tx.query(
    `select t.title, t.body, t.assignee_agent_id, t.created_by,
            (select s.id from core.agents s where s.workspace_id = t.workspace_id and s.settler and s.enabled and not s.internal order by s.id limit 1) as settler
       from core.tasks t where t.workspace_id = $1 and t.id = $2`,
    [w.ws, task],
  );
  const t = z.object({ title: z.string(), body: z.string(), assignee_agent_id: AgentId.nullable(), created_by: Actor, settler: AgentId.nullable() }).optional().parse(rows[0]);
  if (!t || !t.settler || t.created_by.kind !== "agent" || t.created_by.agent !== t.settler) return undefined;
  const labelled = /^operator ask:/i.test(t.title.trim()) || (proposedTitle !== undefined && /^operator ask:/i.test(proposedTitle.trim())) || (await w.tx.query(
    "select 1 from core.task_markers where workspace_id = $1 and task_id = $2 and (marker like 'source:security:operator-ask:%' or marker like 'security:operator-ask:%') limit 1",
    [w.ws, task],
  )).rowCount === 1;
  return labelled ? { title: t.title, body: t.body, assignee_agent_id: t.assignee_agent_id, settler: t.settler } : undefined;
}

/**
 * The operator-ask route: on a Fleet Steward-filed "Operator ask:" task, the operator channel's own agent (the lead)
 * posts the filed ask (the task's title and body: the command and its done condition) into its chat — the chat channels
 * land in (`agents.chat_task`, made when the owner has not written yet) — and, where that chat answers on a connected
 * channel, records the reply notice there at once. Fleet work otherwise never pages the owner without an owner call
 * (ownerGate); the text is the filed ask, never the caller's, and pages nobody as a decision.
 */
export async function postOperatorAsk(w: W, by: { actor: Actor; effect: { key: string; item: string } }, o: { task: TaskId; agent: AgentId }): Promise<Refusal | OperatorAskPosted> {
  const t = await operatorAskOf(w, o.task);
  if (!t) return refuse("not_operator_ask", "only a Fleet Steward-filed Operator ask task can post to the operator channel");
  if (t.assignee_agent_id !== o.agent) return refuse("not_your_task", "only the task's assignee may post its operator ask");
  if (!(await fleetWork(w.tx, w.ws, o.task, o.agent))) return refuse("not_operator_ask", "only Fleet Steward work can post to the operator channel");
  const lead = await operatorChannelAgent(w, t.settler);
  if (!lead || lead !== o.agent) return refuse("not_operator_channel", "only the lead agent (the operator channel's own agent) may post an operator ask there");
  const chat = await quietChatTask(w, lead, by.actor);
  if (!chat) return refuse("agent_off", "the operator channel's agent is turned off");
  if (chat === o.task) return refuse("in_chat", "this is already the operator chat: answer in it normally; chat_post is for your other runs");
  const c = await chatOf(w, chat);
  if (!c || c.assignee_agent_id !== lead || c.chat_agent !== lead) return refuse("not_chat_owner", "the operator channel chat is not held by its own agent; nothing was posted");
  let via = c.conversation?.split("|")[0] || undefined;
  if (!via) {
    const said = (await w.tx.query(
      `select author from core.comments where workspace_id = $1 and task_id = $2 and kind = 'comment' and authority = 'owner'
          and author->>'kind' = 'connector' and author->>'attestedOwner' = 'true'
        order by at desc, id desc limit 1`,
      [w.ws, chat],
    )).rows[0];
    const author = Actor.safeParse(said?.author);
    if (author.success && author.data.kind === "connector" && ownerSaid(author.data)) via = author.data.connection;
  }
  const text = [t.title.trim(), t.body.trim()].filter(Boolean).join("\n\n");
  await comment(w, chat, { body: text, by: by.actor, effect: by.effect });
  if (via) await recordChatReply(w, { chat: c, agent: lead, key: by.effect.key, actor: by.actor, text, via });
  return { chat, number: c.number, relayed: Boolean(via) };
}

/**
 * A new chat with an enabled agent, opened by the owner's first message (its first line titles it). The chat's creation
 * input is held and that message's input starts the one run, so the two are one transaction here. A resent `request` returns the
 * chat and message it already made.
 */
export async function startChat(w: W, agent: AgentId, by: Actor, first: string, request?: string): Promise<Said | Refusal> {
  const { rows } = await w.tx.query("select name from core.agents where workspace_id = $1 and id = $2 and enabled and not internal", [w.ws, agent]);
  if (!rows[0]) return refuse("agent_off", "this teammate is turned off");
  // Masked before the title is cut, so a key straddling the cut is never half posted.
  const line = (by.kind === "user" || by.kind === "connector" ? maskOwnerText(first) : first).split("\n")[0]?.trim() || `Chat with ${z.string().parse(rows[0].name)}`;
  const key = request ? `chat.start:${request}` : undefined;
  const task = await createTask(w, { title: cutTitle(line), assignee: { agent }, by, authority: await authorityFor(w, by), hold: true, chat: agent, ...(key ? { effect: { key, item: key } } : {}) });
  return { task, comment: await comment(w, task, { body: first, by, ...(key ? { effect: { key: `${key}:first`, item: key } } : {}) }) };
}

const Row = z.object({ chat_agent: z.string().nullable(), status: z.enum(["open", "waiting_owner", "done", "cancelled"]), settled_at: z.date().nullable() });

/**
 * Settles a chat out of the active list, or brings it back. A chat is settled once it is at rest: no run, nothing waiting
 * on the owner or another task, and no work it handed out still running or waiting.
 */
export async function settleChat(w: W, task: TaskId, settled: boolean, by: Actor): Promise<{ settled: boolean } | Refusal> {
  const got = await w.tx.query("select chat_agent, status, settled_at from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task]);
  if (!got.rows[0]) return refuse("not_found", "no such chat");
  const t = Row.parse(got.rows[0]);
  if (!t.chat_agent) return refuse("not_a_chat", "only a chat is settled; a task is closed");
  if (settled === (t.settled_at !== null)) return { settled };
  if (settled) {
    const busy = await w.tx.query(
      // A turn that failed for good (`failed_rev`) runs again only with a retry or a new message: the chat is at rest. The
      // stalled-work checks a chat's own `task_create` schedules (marked `check:`) are no work handed out.
      `select exists (select 1 from core.attempts a where a.workspace_id = $1 and a.task_id = $2 and a.state = 'running')
           or exists (select 1 from core.pending p where p.workspace_id = $1 and p.task_id = $2 and ${ARMED("p")})
           or exists (select 1 from core.task_blockers b where b.workspace_id = $1 and b.task_id = $2) as busy,
              exists (select 1 from core.tasks k where k.workspace_id = $1 and k.parent_id = $2 and ${OPEN_TASK("k")}
                and not exists (select 1 from core.task_markers m where m.workspace_id = k.workspace_id and m.task_id = k.id and m.marker like 'check:%')) as handed`,
      [w.ws, task],
    );
    if (t.status === "waiting_owner" || busy.rows[0]?.busy === true) return refuse("chat_busy", "this chat isn't finished: its agent is working or waiting on you or on another task");
    if (busy.rows[0]?.handed === true) return refuse("chat_busy", "work handed out from here is still running or waiting on you");
  }
  await w.tx.query("update core.tasks set settled_at = case when $3 then now() end where workspace_id = $1 and id = $2", [w.ws, task, settled]);
  await emit(w, settled ? "task.settled" : "task.unsettled", { actor: by, task });
  return { settled };
}

/**
 * The owner's question about a task, in the side chat made on the first ask and the same one after: one per task, with
 * `agent` (the owner's front agent). The task's own agent is never asked or woken.
 */
export async function sideChat(w: W, task: TaskId, by: Actor, ask: string, agent: AgentId): Promise<Said | Refusal> {
  // The task's lock serialises two first asks, so the unique link never throws.
  const about = await w.tx.query("select number, title, aside_of from core.tasks where workspace_id = $1 and id = $2 for no key update", [w.ws, task]);
  const a = z.object({ number: z.coerce.number(), title: z.string(), aside_of: z.string().nullable() }).safeParse(about.rows[0]);
  if (!a.success) return refuse("not_found", "no such task");
  const have = await w.tx.query("select id from core.tasks where workspace_id = $1 and aside_of = $2", [w.ws, task]);
  if (have.rows[0]) {
    const chat = TaskId.parse(have.rows[0].id);
    return { task: chat, comment: await comment(w, chat, { body: ask, by }) };
  }
  const on = await w.tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and enabled", [w.ws, agent]);
  if (!on.rowCount) return refuse("agent_off", "this teammate is turned off");
  const title = `About T-${a.data.number}: ${a.data.title}`;
  const chat = await createTask(w, { title: cutTitle(title), assignee: { agent }, by, authority: await authorityFor(w, by), hold: true, chat: agent, asideOf: task });
  return { task: chat, comment: await comment(w, chat, { body: ask, by }) };
}

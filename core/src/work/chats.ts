import { z } from "zod";
import { AgentId, refuse, TaskId, type Actor, type Refusal } from "../kinds/index.ts";
import { authorityFor, comment, createTask, emit, type W } from "./tasks.ts";

// The owner's chats: a chat is a task that names the agent it is with (`chat_agent`), and an agent has as many as the owner
// starts. `agents.chat_task` is only the one chat a channel's messages land in (`chatTask`). Settling is the Board's own
// state on a chat, never a close; a settled chat returns on its own when anything is said on it (`comment`).

export type Said = { task: TaskId; comment: string };

/**
 * A new chat with an enabled agent, opened by the owner's first message (its first line titles it). The chat's creation
 * input is held and that message's input starts the one run, so the two are one transaction here. A resent `request` returns the
 * chat and message it already made.
 */
export async function startChat(w: W, agent: AgentId, by: Actor, first: string, request?: string): Promise<Said | Refusal> {
  const { rows } = await w.tx.query("select name from core.agents where workspace_id = $1 and id = $2 and enabled", [w.ws, agent]);
  if (!rows[0]) return refuse("agent_off", "this teammate is turned off");
  const line = first.split("\n")[0]?.trim() || `Chat with ${z.string().parse(rows[0].name)}`;
  const key = request ? `chat.start:${request}` : undefined;
  const task = await createTask(w, { title: line.length > 120 ? `${line.slice(0, 117)}...` : line, assignee: { agent }, by, authority: await authorityFor(w, by), hold: true, chat: agent, ...(key ? { effect: { key, item: key } } : {}) });
  return { task, comment: await comment(w, task, { body: first, by, ...(key ? { effect: { key: `${key}:first`, item: key } } : {}) }) };
}

const Row = z.object({ chat_agent: z.string().nullable(), status: z.enum(["open", "waiting_owner", "done", "cancelled"]), settled_at: z.date().nullable() });

/**
 * Settles a chat out of the active list, or brings it back. A chat is settled once it is at rest: no run, nothing waiting
 * on the owner, and no work it handed out still running or waiting.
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
           or exists (select 1 from core.pending p where p.workspace_id = $1 and p.task_id = $2 and (p.live_run is not null or (p.revision > p.acked and (p.failed_rev is null or p.revision > p.failed_rev)))) as busy,
              exists (select 1 from core.tasks k where k.workspace_id = $1 and k.parent_id = $2 and k.status in ('open', 'waiting_owner')
                and not exists (select 1 from core.task_markers m where m.workspace_id = k.workspace_id and m.task_id = k.id and m.marker like 'check:%')) as handed`,
      [w.ws, task],
    );
    if (t.status === "waiting_owner" || busy.rows[0]?.busy === true) return refuse("chat_busy", "this chat isn't finished: its agent is working or waiting on you");
    if (busy.rows[0]?.handed === true) return refuse("chat_busy", "work handed out from here is still running or waiting on you");
  }
  await w.tx.query("update core.tasks set settled_at = case when $3 then now() end where workspace_id = $1 and id = $2", [w.ws, task, settled]);
  await emit(w, settled ? "task.settled" : "task.unsettled", { actor: by, task });
  return { settled };
}

/** A chat whose agent is turned off takes no message: nothing would answer it, and the owner is told so. */
export async function chatOff(w: W, task: TaskId): Promise<Refusal | undefined> {
  const { rows } = await w.tx.query(
    "select not a.enabled as off from core.tasks t join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id where t.workspace_id = $1 and t.id = $2 and t.chat_agent is not null",
    [w.ws, task],
  );
  return rows[0]?.off === true ? refuse("agent_off", "this teammate is turned off") : undefined;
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
  if (a.data.aside_of) return refuse("no_aside_on_aside", "a side chat has no side chat of its own");
  const have = await w.tx.query("select id from core.tasks where workspace_id = $1 and aside_of = $2", [w.ws, task]);
  if (have.rows[0]) {
    const chat = TaskId.parse(have.rows[0].id);
    return (await chatOff(w, chat)) ?? { task: chat, comment: await comment(w, chat, { body: ask, by }) };
  }
  const on = await w.tx.query("select 1 from core.agents where workspace_id = $1 and id = $2 and enabled", [w.ws, agent]);
  if (!on.rowCount) return refuse("agent_off", "this teammate is turned off");
  const title = `About T-${a.data.number}: ${a.data.title}`;
  const chat = await createTask(w, { title: title.length > 120 ? `${title.slice(0, 117)}...` : title, assignee: { agent }, by, authority: await authorityFor(w, by), hold: true, chat: agent, asideOf: task });
  return { task: chat, comment: await comment(w, chat, { body: ask, by }) };
}

import { z } from "zod";
import { FENCE_OPEN } from "@aidenhq/core-sdk/fence";
import { Actor, AgentId, refuse, stripHidden, TaskId, type Refusal } from "../kinds/index.ts";
import { isOwnerPrincipal } from "../policy/index.ts";
import type { Tx } from "../store/index.ts";
import { claimOnce, recordEffect } from "../engine/index.ts";
import { comment, type W } from "./tasks.ts";

// An owner's message acts now only while it is fresh: an older one may no longer be what they meant.
export const FRESH_MS = 2 * 3_600_000;

/**
 * The owner's own comment `id`, as its words may travel: on one of `on`, written by the owner principal (never a notice,
 * an agent's line, or text the core relayed), not forwarded or fenced content, and under FRESH_MS old when `fresh`.
 */
export async function ownerWords(w: Pick<W, "tx" | "ws" | "now" | "attests">, id: string, on: TaskId[], fresh: boolean, ownerTasks = false): Promise<{ id: string; task: TaskId; author: Actor; body: string; operator: boolean } | Refusal> {
  const { rows } = await w.tx.query(
    `select c.task_id, c.author, c.authority, c.body, c.kind, c.at, c.operator,
       exists (select 1 from core.tasks t join core.users u on u.workspace_id = t.workspace_id and u.id = t.assignee_user_id and u.role = 'owner' where t.workspace_id = c.workspace_id and t.id = c.task_id) as owner_held
     from core.comments c where c.workspace_id = $1 and c.id = $2`,
    [w.ws, id],
  );
  const c = z.object({ task_id: TaskId, author: Actor, authority: z.string(), body: z.string(), kind: z.string(), at: z.date(), owner_held: z.boolean(), operator: z.boolean() }).optional().parse(rows[0]);
  // `ownerTasks`: also a comment on any task the owner holds (a reply run reads the owner's tasks from its own task).
  if (!c || !(on.includes(c.task_id) || (ownerTasks && c.owner_held))) return refuse("not_found", `no such comment on this task, your chat${ownerTasks ? " or a task the owner holds" : ""}`);
  const role = c.author.kind === "user" ? z.string().optional().parse((await w.tx.query("select role from core.users where workspace_id = $1 and id = $2 and disabled_at is null", [w.ws, c.author.user])).rows[0]?.role) : undefined;
  if (c.kind !== "comment" || c.authority !== "owner" || !isOwnerPrincipal(c.author, { userRole: () => (role === "owner" || role === "member" ? role : undefined), attests: w.attests }))
    return refuse("not_owner_words", "that comment is not the owner's own");
  if (/<!-- aidenhq-/.test(c.body)) return refuse("relayed", "that comment was passed on, not written there by the owner");
  const words = stripHidden(c.body).trim();
  if (!words || words.includes(FENCE_OPEN) || /^\[\w+\] Forwarded from /m.test(words)) return refuse("not_instruction", "that comment is forwarded or fenced content, never an instruction");
  if (fresh && w.now().getTime() - c.at.getTime() >= FRESH_MS) return refuse("too_old", "that comment is more than 2 hours old; ask the owner again");
  return { id, task: c.task_id, author: c.author, body: words, operator: c.operator };
}

// Inputs the kernel makes that carry nobody's words.
const WORDLESS = ["assigned", "reopened", "unblocked", "wait_expired", "decision.made"];
const passKey = (from: string, to: string) => `owner-words:${from}:${to}`;
/** The owner's words posted as theirs on `to`, once per comment and place. Passed on as they came: their operator's post stays the operator's. */
export async function passOn(w: W, words: { id: string; author: Actor; body: string; operator: boolean }, d: { to: TaskId; note: string; item: string }): Promise<Refusal | undefined> {
  const key = passKey(words.id, d.to);
  if (!(await claimOnce(w, key, d.item, "owner_words"))) return refuse("already", "that comment was already passed on there");
  await recordEffect(w, key, await comment(w, d.to, { body: `${words.body}\n\n_${d.note}_\n<!-- aidenhq-passed:${words.id} -->`, by: words.author, operator: words.operator }));
  return undefined;
}
/** The comment the owner wrote, where `id` is the copy `passOn` made of it on `on`: its record names the copy, so no text can claim to be one. */
async function passedFrom(w: Pick<W, "tx" | "ws">, id: string, on: TaskId) {
  const from = z.string().optional().parse((await w.tx.query("select substring(body from '<!-- aidenhq-passed:([0-9a-f-]{36}) -->$') as x from core.comments where workspace_id = $1 and id = $2", [w.ws, id])).rows[0]?.x ?? undefined);
  if (!from) return undefined;
  return z.object({ id: z.string(), task: TaskId }).optional().parse(
    (await w.tx.query("select c.id, c.task_id as task from core.effects e join core.comments c on c.workspace_id = e.workspace_id and c.id::text = $3 where e.workspace_id = $1 and e.effect_key = $2 and e.ref_id = $4", [w.ws, passKey(from, on), from, id])).rows[0],
  );
}
/** The newest message the run holding `item` answers, on its task, when every one it answers is the owner's own; undefined when none started it or anyone else's words came with theirs.
 *  `passed`: one passed on to this task counts too, as the message they wrote, while that is fresh. */
export async function askedInRun(w: Pick<W, "tx" | "ws" | "now" | "attests">, run: { item: string; task: TaskId; passed?: true }): Promise<{ id: string; author: Actor } | undefined> {
  const { rows } = await w.tx.query(
    `select n.comment_id as id, n.body->>'kind' = any($3) or (n.authority = 'owner' and n.sender->>'kind' in ('user', 'connector')) as fine from core.work_items wi join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev
      where wi.workspace_id = $1 and wi.id = $2 order by n.revision desc`,
    [w.ws, run.item, WORDLESS],
  );
  let newest: { id: string; author: Actor } | undefined;
  for (const r of rows) {
    // Another run's result, a reminder's note, an event: words the owner didn't write here.
    if (r.id === null && r.fine !== true) return undefined;
    if (r.id === null) continue;
    const from = run.passed && (await passedFrom(w, String(r.id), run.task));
    const words = from ? await ownerWords(w, from.id, [from.task], true) : await ownerWords(w, String(r.id), [run.task], false);
    if ("code" in words) return undefined;
    newest ??= words;
  }
  return newest;
}

export const myChat = async (tx: Tx, ws: string, agent: AgentId): Promise<TaskId[]> => {
  const { rows } = await tx.query("select chat_task from core.agents where workspace_id = $1 and id = $2 and chat_task is not null", [ws, agent]);
  return rows.map((r) => TaskId.parse(r.chat_task));
};

// Search over what was said (`task_search` with `messages`): keywords over `core.comments`, chats and tasks alike
// (docs/design/task-search.md). Postgres full text only, on the `comments_words` index.
import { z } from "zod";
import { Actor, TaskId, type AgentId, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { termsOf, typedQuery } from "./search.ts";

// What is searched and shown: the body without its HTML comments (as `stripHidden`), cut to keep a huge paste inside a
// tsvector's size limit. The index is on this expression, so the query must repeat it.
const SHOWN = "left(regexp_replace(c.body, '<!--.*?-->', '', 'g'), 100000)";
const SNIPPET_CHARS = 300;

const Row = z.object({ task: TaskId, number: z.coerce.number(), title: z.string(), chat: z.boolean(), id: z.string(), at: z.date(), author: Actor, authority: z.string(), agent: z.string().nullable(), body: z.string() });
type MessageHit = Omit<z.infer<typeof Row>, "body" | "task"> & { snippet: string };

/**
 * The newest messages holding every word of `q`, as `agent` may read them: all of its own chats (settled ones too), and
 * every task that is no chat, except one serving a conversation with someone other than the owner that another agent holds.
 * Another agent's chats are never searched. `more`: older matches were cut at `limit`.
 */
export async function searchMessages(tx: Tx, ws: WorkspaceId, agent: AgentId, q: string, limit: number): Promise<{ hits: MessageHit[]; more: boolean }> {
  const typed = await tx.query(`select ${typedQuery("$1")}::text as tq`, [termsOf(q)]);
  const tq = z.string().nullable().parse(typed.rows[0]?.tq);
  if (!tq) return { hits: [], more: false };
  const { rows } = await tx.query(
    `select t.id as task, t.number, t.title, t.chat_agent is not null as chat, c.id, c.at, c.author, c.authority, g.key as agent, ${SHOWN} as body
     from core.comments c
     join core.tasks t on t.workspace_id = c.workspace_id and t.id = c.task_id
     left join core.agents g on g.workspace_id = c.workspace_id and g.id::text = c.author->>'agent'
     where c.workspace_id = $1 and to_tsvector('simple', ${SHOWN}) @@ $3::tsquery
       and (t.chat_agent = $2 or (t.chat_agent is null and (t.assignee_agent_id = $2 or not exists (
             select 1 from core.request_policies p where p.workspace_id = t.workspace_id and p.id = t.policy_id and p.kind <> 'background'))))
     order by c.at desc, c.id desc limit $4`,
    [ws, agent, tq, limit + 1],
  );
  const found = rows.slice(0, limit).map((r) => Row.parse(r));
  const cut = await tx.query(
    `select ts_headline('simple', u.body, $2::tsquery, 'StartSel="", StopSel="", MaxWords=35, MinWords=15, MaxFragments=1') as snippet
     from unnest($1::text[]) with ordinality as u(body, n) order by u.n`,
    [found.map((r) => r.body), tq],
  );
  const snippets = z.array(z.object({ snippet: z.string() })).parse(cut.rows);
  return { hits: found.map(({ body: _, task: __, ...r }, i) => ({ ...r, snippet: (snippets[i]?.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, SNIPPET_CHARS) })), more: rows.length > limit };
}

import { Actor, type TaskId, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

// Where an agent's notice about a task goes first: the channel the owner's words on that task came in through (legacy
// `ownerViaOf`), not wherever they wrote last about anything. A task the owner's word opened or last answered on a channel
// answers there; the owner on the Board keeps it off every channel's front. Work handed out from a chat (a sub-task the
// chat's own agent, or the owner, created) takes its parent's origin until the owner writes on the sub-task itself; another
// agent's sub-task never borrows it. `undefined`: no owner word anywhere up the chain, so the channel the owner last wrote
// from (the caller's fallback) decides.
const DEPTH = 8;
type Q = Pick<Tx, "query">;

const ownerWord = (a: Actor) => a.kind === "user" || (a.kind === "connector" && a.attestedOwner);
// Legacy labelled a channel's messages with their channel in the words themselves ("[telegram] …"); the cutover keeps those
// comments and task openings as the owner's own, so on an imported one the label still says where it came in (a label a
// person types on the Board today is only words).
const LABELLED: Record<string, string> = { telegram: "channel-telegram", slack: "slack", whatsapp: "whatsapp", push: "channel-push" };
/** The channel module an owner word came in through; null for the Board. */
const through = (a: Actor, labelled: string | undefined, moduleOf: (connection: string) => string | undefined): string | null =>
  a.kind === "connector" ? (moduleOf(a.connection) ?? null) : (LABELLED[/^\[(telegram|slack|whatsapp|push)\b/.exec((labelled ?? "").trim())?.[1] ?? ""] ?? null);

export async function originChannel(q: Q, ws: WorkspaceId, task: TaskId, moduleOf: (connection: string) => string | undefined): Promise<string | null | undefined> {
  let id: string = task;
  for (let depth = 0; depth < DEPTH; depth++) {
    const t = (
      await q.query(
        `select t.parent_id, t.created_by, t.body, exists (select 1 from cutover.idmap m where m.workspace_id = t.workspace_id and m.kind = 'task' and m.new_id = t.id::text) as imported
         from core.tasks t where t.workspace_id = $1 and t.id = $2`,
        [ws, id],
      )
    ).rows[0];
    if (!t) return undefined;
    const said = await q.query(
      `select author, body, exists (select 1 from core.effects e where e.workspace_id = c.workspace_id and e.ref_id = c.id::text and e.effect_key like 'import:%') as imported from core.comments c where c.workspace_id = $1 and c.task_id = $2 and c.kind = 'comment' and c.authority = 'owner'
         and (c.author->>'kind' = 'user' or (c.author->>'kind' = 'connector' and c.author->>'attestedOwner' = 'true')) order by c.at desc, c.id desc limit 1`,
      [ws, id],
    );
    const last = Actor.safeParse(said.rows[0]?.author);
    if (last.success && ownerWord(last.data)) return through(last.data, said.rows[0]?.imported === true ? String(said.rows[0]?.body ?? "") : undefined, moduleOf);
    const opened = Actor.safeParse(t.created_by);
    // A sub-task's opening is the delegator's brief, whoever filed it; only a top-level task opens on the owner's own words.
    if (typeof t.parent_id !== "string") return opened.success && ownerWord(opened.data) ? through(opened.data, t.imported === true ? String(t.body ?? "") : undefined, moduleOf) : undefined;
    const parent = (await q.query("select assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [ws, t.parent_id])).rows[0];
    const handedOut = opened.success && (opened.data.kind === "user" || (opened.data.kind === "agent" && opened.data.agent === parent?.assignee_agent_id));
    if (!handedOut) return undefined;
    id = t.parent_id;
  }
  return undefined;
}

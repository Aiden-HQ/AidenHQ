import { z } from "zod";
import { refuse, type Refusal, type TaskId, type WorkspaceId } from "../kinds/index.ts";
import { taskSpentUsd, TASK_USD } from "../policy/index.ts";
import type { Tx } from "../store/index.ts";

// What reaches the owner from the fleet is only what the owner alone can do, named by type and checked against live state
// here, never a model's judgement that a call "is theirs" (owner, 2026-12-09: "why do I need to be bothered vs fleet
// steward?"). Everything else is the Fleet Steward's to decide.
//   access: a sign-in, credential, single sign-on or permission on a connection. It holds when the connection is not
//     connected, reports the named `need`, or the named failing `write` on it is still the latest word on that write.
//   limit: one of the owner's money limits (writers: owner). For `task_usd` naming a task, the task must really be at its cap.
//   security: a secret exposed, data deleted or an agent outside its grants: an alert only, never a question.
export const OwnerCall = z.discriminatedUnion("class", [
  z.strictObject({ class: z.literal("access"), connection: z.string().min(1).max(100), need: z.string().min(1).max(200).optional(), write: z.uuid().optional() }),
  z.strictObject({ class: z.literal("limit"), setting: z.enum(["spend_day_usd", "spend_month_usd", "task_usd"]), task: z.number().int().positive().optional() }),
  z.strictObject({ class: z.literal("security") }),
]);
export type OwnerCall = z.infer<typeof OwnerCall>;

/** What a notice from an owner call is about: the connection and its need, so the digest leaves out what an alert already said. */
export const subjectOf = (call: OwnerCall | undefined): string | undefined => (call?.class === "access" ? needSubject(call.connection, call.need) : undefined);
/** The subject of a connection's need notice (or of the connection as a whole). */
export const needSubject = (connection: string, need?: string): string => `connection:${connection}${need ? `:${need}` : ""}`;

/** One line for a tool's text: the field and its classes. */
export const OWNER_CALL_DOC =
  "`owner`: only when the owner alone can act, checked against live state: `{class: access, connection, need?, write?}` (a sign-in, credential, single sign-on or permission: the connection is not connected, reports `need`, or the failing `write` id is still its latest word) or `{class: limit, setting, task?}` (their money limits), or on an alert `{class: security}` (a secret exposed, data deleted, an agent outside its grants). Without it the Fleet Steward decides";

const HEADROOM_USD = 1;
const Conn = z.object({ status: z.string(), lines: z.array(z.object({ key: z.string().optional(), state: z.string().optional() }).loose()).nullable() });
const Failed = z.object({ tool: z.string(), repo: z.string().nullable(), at: z.date() });

const notOwners = (why: string) => refuse("not_owner_only", `${why}. Decide it yourself from the owner's decisions (owner_profile) and act, or hand it to the agent that can`);

/** Checks an owner call against live state: undefined when it holds, else why not (logged: the notice is never sent). */
export async function checkOwnerCall(tx: Tx, ws: WorkspaceId, call: OwnerCall): Promise<Refusal | undefined> {
  const r = await check(tx, ws, call);
  if (r) console.error(`owner call dropped (${JSON.stringify(call)}): ${r.why}`);
  return r;
}

async function check(tx: Tx, ws: WorkspaceId, call: OwnerCall): Promise<Refusal | undefined> {
  if (call.class === "security") return undefined;
  if (call.class === "limit") {
    if (call.setting !== "task_usd" || call.task === undefined) return undefined;
    const t = (await tx.query("select id, chat_agent is not null or exists (select 1 from core.subscriptions b where b.workspace_id = $1 and b.task_id = t.id) as standing from core.tasks t where workspace_id = $1 and number = $2", [ws, call.task])).rows[0];
    if (!t) return refuse("unknown_task", `no task #${call.task}`);
    // A chat's or a feed's cap is per owner-day, which this whole-life count doesn't read: its call stands.
    if (t.standing === true) return undefined;
    const capRow = (await tx.query("select (value #>> '{}')::float8 as cap from core.settings where workspace_id = $1 and key = 'task_usd'", [ws])).rows[0];
    const cap = capRow ? z.number().parse(capRow.cap) : TASK_USD;
    const spent = await taskSpentUsd(tx, ws, z.string().parse(t.id));
    // Well under the cap (a dollar of room for the next call's reservation), the cap is not what holds the task.
    return spent <= cap - HEADROOM_USD ? notOwners(`task #${call.task} has spent $${spent.toFixed(2)} of its $${cap.toFixed(2)} cap: it is not at the cap, so raising task_usd changes nothing`) : undefined;
  }
  const row = (await tx.query("select status, lines from core.connections where workspace_id = $1 and name = $2", [ws, call.connection])).rows[0];
  if (!row) return refuse("unknown_connection", `no connection ${call.connection}`);
  const c = Conn.parse(row);
  if (call.write) {
    const w = (await tx.query("select tool, args->>'repo' as repo, updated_at as at from core.writes where workspace_id = $1 and id = $2 and connection = $3 and state in ('failed', 'unknown')", [ws, call.write, call.connection])).rows[0];
    // A refused write never reached the vendor (a review or policy said no): nothing there for the owner to grant.
    if (!w) return refuse("unknown_write", `write ${call.write} is not a write ${call.connection} failed`);
    const f = Failed.parse(w);
    // A later success of the same write on the same target, or a release that settled since, makes the failure old news:
    // the write is tried again before anyone is asked to fix it.
    // Only a write that names its target (a repository) can be matched to a later success on that same target.
    const later = f.repo === null ? { rowCount: 0 } : await tx.query(
      "select 1 from core.writes where workspace_id = $1 and connection = $2 and tool = $3 and args->>'repo' = $4 and state = 'delivered' and created_at > $5 limit 1",
      [ws, call.connection, f.tool, f.repo, f.at],
    );
    if (later.rowCount) return notOwners(`${f.tool} has succeeded${f.repo ? ` on ${f.repo}` : ""} since that failure`);
    const deploy = (await tx.query("select body->>'release' as release from events.log where workspace_id = $1 and kind = 'deploy.settled' and at > $2 order by at desc limit 1", [ws, f.at])).rows[0];
    if (deploy) return notOwners(`release ${String(deploy.release)} settled after that failure, so try ${f.tool} again first; name the new failure if it still fails`);
    return undefined;
  }
  if (call.need) return (c.lines ?? []).some((l) => l.key === call.need && l.state === "warn") ? undefined : notOwners(`${call.connection} reports no need ${call.need} now`);
  return c.status === "connected" || c.status === "disabled" ? notOwners(`${call.connection} is ${c.status} and reports nothing the owner must fix; name its failing \`write\` or its \`need\``) : undefined;
}

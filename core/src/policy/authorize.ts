import { z } from "zod";
import { Authority, type AttemptRef } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { check, lowest, type Access, type Verdict } from "./decide.ts";
import { held } from "./held.ts";
import { scopeOf } from "./scope.ts";
import { spent, type Limits } from "./spend.ts";

type Refused = Extract<Verdict, { kind: "refused" }>;
export type Authorized = Exclude<Verdict, { kind: "refused" }> & { access: Access; signs: string | null; authority: Authority };

const Tool = z.object({ access: z.enum(["read", "write", "destructive"]), signs: z.string().nullable(), needs_owner: z.boolean() });

const stale: Refused = { kind: "refused", code: "stale_authority", why: "this attempt no longer holds the task" };

// The only caller of `check`: everything it decides on is read fresh and share-locked in the caller's transaction, so a
// revocation either commits first and is seen, or waits until the caller's write is claimed.
export async function authorize(tx: Tx, ref: AttemptRef, call: { connection: string; tool: string }, limits: Limits): Promise<Authorized | Refused> {
  const r = await held(tx, ref);
  if (!r) return stale;
  const grant = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = $4 for share", [ref.ws, r.agent_id, call.connection, call.tool]);
  const toolRow = await tx.query("select access, signs, needs_owner from core.tools where workspace_id = $1 and connection = $2 and tool = $3 for share", [ref.ws, call.connection, call.tool]);
  const tool = toolRow.rows[0] ? Tool.parse(toolRow.rows[0]) : undefined;
  // A recipe's work is held to its scope: a tool it does not name counts as ungranted, whatever the agent holds.
  const scope = await scopeOf(tx, ref.ws, r.work_item);
  const inScope = scope === null || scope.includes(`${call.connection}.${call.tool}`);
  // A reply can only lower an attempt's authority, so the lower of the stored and the carried value is the one that holds.
  const authority = lowest([ref.authority, r.authority]);
  const v = check({
    attempt: { state: r.state, fence: ref.fence, storedFence: r.fence },
    task: { status: r.status, assignee: r.assignee_agent_id },
    agent: r.agent_id,
    enabled: r.enabled,
    // A tool with no row is unknown to the install, so nobody holds a grant for it.
    granted: Boolean(grant.rowCount) && tool !== undefined && inScope,
    tool: { access: tool?.access ?? "destructive", needsOwner: tool?.needs_owner ?? true },
    authority,
    spend: await spent(tx, ref.ws, limits),
  });
  if (v.kind === "refused") return v;
  return { ...v, access: tool?.access ?? "destructive", signs: tool?.signs ?? null, authority };
}

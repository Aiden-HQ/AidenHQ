import { signedPaths } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { WorkspaceId } from "../../kinds/index.ts";
import type { Store, Tx } from "../../store/index.ts";
import { DecisionRow, DecisionState, type Explanation, type WriteCard, WriteState } from "../contract.ts";
import { cachedSummary, summaryFor, summaryState, type SummaryDeps } from "./summary.ts";
import { identifier, iso } from "./common.ts";
import { writeCard } from "./write-card.ts";

const Row = z.object({
  id: z.string(),
  state: WriteState,
  connection: z.string(),
  tool: z.string(),
  created_at: z.date(),
  outcome: z.unknown(),
  rules: z.object({ review: z.string().optional() }).nullable(),
  task_id: z.string().nullable(),
  number: z.coerce.number().nullable(),
  title: z.string().nullable(),
  agent_key: z.string().nullable(),
  agent_name: z.string().nullable(),
  d_id: z.string().nullable(),
  d_state: DecisionState.nullable(),
  d_digest: z.string().nullable(),
  d_expires: z.date().nullable(),
  d_via: z.string().nullable(),
  d_reason: z.string().nullable(),
  d_stale: z.boolean().nullable(),
});
type Row = z.infer<typeof Row>;

// A write's task is its decision's when it has one: a detached decision waits on its own self-task, not the write's.
const SELECT = `select w.id, w.state, w.connection, w.tool, w.created_at, w.outcome, w.rules, t.id as task_id, t.number, t.title, g.key as agent_key, g.name as agent_name,
    d.id as d_id, case when d.state = 'pending' and d.expires_at <= now() then 'expired' else d.state end as d_state, d.digest as d_digest, d.expires_at as d_expires, d.via as d_via, d.reason as d_reason, d.stale as d_stale
  from core.writes w
  left join core.decisions d on d.workspace_id = w.workspace_id and d.write_id = w.id
  left join core.tasks t on t.workspace_id = w.workspace_id and t.id = coalesce(d.task_id, w.task_id)
  left join core.agents g on g.workspace_id = w.workspace_id and g.id = w.agent_id`;

// Who made the call: code for a write that ran at once, the AI reviewer for a reviewed one, the owner for a decided one.
// A write refused with no owner decision names no one: the row can't tell the reviewer's rejection from a policy recheck.
function decider(r: Row): "code" | "reviewer" | "owner" | null {
  // A stale reject cleared a stale or duplicate card: no one's call on the request.
  if (r.d_stale) return null;
  if (r.d_state === "approved" || r.d_state === "rejected") return "owner";
  if (r.d_state || r.state === "refused") return null;
  return r.rules?.review === "destructive" ? "reviewer" : "code";
}
const PAST_GATE = new Set(["sending", "delivered", "failed", "unknown"]);

function outcomeText(r: Row): string | null {
  switch (r.state) {
    case "delivered":
      return "Delivered";
    case "failed":
      return z.string().catch("The vendor refused it").parse(r.outcome);
    case "unknown":
      return "Delivery unknown";
    case "refused":
    case "cancelled":
      return r.state === "refused" ? "Refused" : "Cancelled";
    default:
      return null;
  }
}

const rowOf = (r: Row): DecisionRow =>
  DecisionRow.parse({
    id: r.id,
    decision: r.d_id && r.d_state && r.d_digest && r.d_expires ? { id: r.d_id, state: r.d_state, digest: r.d_digest, expiresAt: iso(r.d_expires), stale: r.d_stale === true } : null,
    task: r.task_id && r.number !== null && r.title !== null ? { id: r.task_id, identifier: identifier(r.number), title: r.title } : null,
    agent: r.agent_key && r.agent_name ? { key: r.agent_key, name: r.agent_name } : null,
    connection: r.connection,
    tool: r.tool,
    state: r.state,
    decidedBy: decider(r),
    via: r.d_via,
    reason: r.d_reason,
    outcome: outcomeText(r),
    createdAt: iso(r.created_at),
  });

/** Writes newest first with their decision and outcome; `pending` keeps only those the owner has yet to decide, `expired` only those that timed out or were replaced. */
export async function decisionRows(tx: Tx, ws: WorkspaceId, o: { task?: string; pending?: boolean; expired?: boolean; ids?: string[]; limit: number }): Promise<DecisionRow[]> {
  const { rows } = await tx.query(
    `${SELECT} where w.workspace_id = $1 and ($2::uuid is null or coalesce(d.task_id, w.task_id) = $2) and (not $3 or (d.state = 'pending' and d.expires_at > now())) and (not $6 or d.state = 'expired')
       and ($4::uuid[] is null or w.id = any($4)) order by w.created_at desc limit $5`,
    [ws, o.task ?? null, o.pending ?? false, o.ids ?? null, o.limit, o.expired ?? false],
  );
  return rows.map((r) => rowOf(Row.parse(r)));
}

const Pointed = z.object({ arg: z.string() });
// A tool's stored send declaration and signed fields: which argument is the text, and which name who receives it.
const Sends = z.object({ verify: z.object({ content: Pointed.optional(), recipient: z.union([Pointed, z.array(Pointed)]).optional() }).optional() });
function sendFacts(sends: unknown, signs: string | null): { content: string | undefined; recipients: string[] } {
  const v = Sends.safeParse(sends).data?.verify;
  return { content: v?.content?.arg ?? (signs ? signedPaths(signs)[0] : undefined), recipients: [v?.recipient ?? []].flat().map((p) => p.arg) };
}

const Carded = z.object({ id: z.string(), connection: z.string(), tool: z.string(), account: z.string().nullable(), args: z.unknown(), rendered: z.unknown(), sends: z.unknown(), signs: z.string().nullable() });
const cardOf = (r: z.infer<typeof Carded>) => writeCard({ connection: r.connection, tool: r.tool, account: r.account, args: r.args, rendered: r.rendered, send: sendFacts(r.sends, r.signs) });
const TOOL_JOIN = "left join core.tools tool on tool.workspace_id = w.workspace_id and tool.connection = w.connection and tool.tool = w.tool";

/** The cards of these writes, by write id. */
export async function writeCards(tx: Tx, ws: WorkspaceId, ids: string[]): Promise<Map<string, WriteCard>> {
  if (!ids.length) return new Map();
  const { rows } = await tx.query(`select w.id, w.connection, w.tool, w.account, w.args, w.rendered, tool.sends, tool.signs from core.writes w ${TOOL_JOIN} where w.workspace_id = $1 and w.id = any($2::uuid[])`, [ws, ids]);
  return new Map(rows.map((r) => Carded.parse(r)).map((r) => [r.id, cardOf(r)]));
}

const fence = (text: string, untrusted: boolean) => ({ text, untrusted });

/** Why each of these writes waits for the owner, as the newest opening of its decision said; `concern`: a reviewer's, not the autonomy setting's. */
export async function reviewNotes(tx: Tx, ws: WorkspaceId, ids: string[]): Promise<Map<string, { note: string; concern: boolean }>> {
  if (!ids.length) return new Map();
  const { rows } = await tx.query("select distinct on (body->>'write') body->>'write' as write, body from events.log where workspace_id = $1 and kind = 'decision.opened' and body->>'write' = any($2) order by body->>'write', position desc", [ws, ids]);
  return new Map(rows.flatMap((r) => {
    const x = z.object({ write: z.string(), body: z.object({ reason: z.string(), by: z.string().optional() }) }).safeParse(r).data;
    return x && x.body.reason ? [[x.write, { note: x.body.reason, concern: x.body.by !== "autonomy" }]] : [];
  }));
}

// Characters of each part of the request shown before `full` is asked for.
const PREVIEW = 2000;

/**
 * Who decided, why, the request and its digest. Text that is not the owner's own is fenced. The request is everything
 * the digest covers; a part longer than the preview is cut and marked `partial` unless `full` is asked for.
 */
export async function explain(tx: Tx, ws: WorkspaceId, id: string, full = false): Promise<Explanation | undefined> {
  const { rows } = await tx.query(`${SELECT.replace("w.outcome,", "w.outcome, w.args, w.rendered, w.account, w.digest, w.origin, w.summary, w.task_id as origin_task, tool.sends, tool.signs,").replace("left join core.tasks t", `${TOOL_JOIN}\n  left join core.tasks t`)} where w.workspace_id = $1 and w.id = $2`, [ws, id]);
  if (!rows[0]) return undefined;
  const r = Row.extend({ args: z.unknown(), rendered: z.unknown(), account: z.string().nullable(), digest: z.string(), origin: z.object({ kind: z.string() }).nullable(), summary: z.unknown(), origin_task: z.string().nullable(), sends: z.unknown(), signs: z.string().nullable() }).parse(rows[0]);
  const row = rowOf(r);
  const who = decider(r);
  const kind = r.d_state === "pending" ? "pending-owner" : (who ?? "none");
  const note = (await reviewNotes(tx, ws, [id])).get(id);
  const asked = r.origin_task ? await tx.query("select body, created_authority, created_by->>'kind' as by_kind from core.tasks where workspace_id = $1 and id = $2", [ws, r.origin_task]) : undefined;
  const path = [`${r.agent_name ?? "An agent"} asked to ${r.tool} on ${r.connection}`];
  if (who === "code") path.push("It ran at once: nothing about it needs a person");
  if (who === "reviewer" && PAST_GATE.has(r.state)) path.push("The AI reviewer read it and approved it");
  if (who === "reviewer" && r.state === "intent") path.push("The AI reviewer is reading it");
  const refusedWhy = r.state === "refused" && !r.d_state ? z.string().optional().catch(undefined).parse(r.outcome) : undefined;
  if (r.state === "refused" && !r.d_state) path.push("It was refused before it ran");
  if (r.d_state === "pending") path.push("It waits for you");
  if (r.d_state === "expired") path.push("It expired before anyone decided it");
  if (r.d_stale) path.push(`It was cleared as a stale or duplicate card, not refused${r.d_via ? ` (${r.d_via})` : ""}`);
  else if (r.d_state === "approved" || r.d_state === "rejected") path.push(`You ${r.d_state === "approved" ? "approved" : "rejected"} it${r.d_via ? ` (${r.d_via})` : ""}`);
  if (row.outcome) path.push(row.outcome);
  const text = z.object({ body: z.string(), created_authority: z.string(), by_kind: z.string() }).safeParse(asked?.rows[0]);
  const untrusted = r.origin?.kind !== "owner";
  const args = JSON.stringify(r.args, null, 2) ?? "null";
  const rendered = r.rendered === null ? null : (JSON.stringify(r.rendered, null, 2) ?? "null");
  const cut = (t: string) => (full ? t : t.slice(0, PREVIEW));
  return {
    id,
    card: cardOf(r),
    sentence: `${r.agent_name ?? "An agent"} wants to ${r.tool} on ${r.connection}`,
    summary: cachedSummary(r.summary, summaryState(kind, r.d_state, r.state)),
    decider: { kind, words: who === "owner" ? "You" : who === "reviewer" ? "The AI reviewer" : who === "code" ? "Code, with no review" : r.d_state === "pending" ? "You" : "No one" },
    path,
    review: refusedWhy ? { note: refusedWhy, concern: true } : (note ?? null),
    // An open card's reason is the reviewer's, already in `review`.
    ownerReason: who === "owner" ? r.d_reason : null,
    asked: text.success && text.data.body ? fence(text.data.body.slice(0, 2000), !(text.data.by_kind === "user" && text.data.created_authority === "owner")) : null,
    request: {
      connection: r.connection,
      tool: r.tool,
      account: r.account,
      args: fence(cut(args), untrusted),
      rendered: rendered === null ? null : fence(cut(rendered), untrusted),
      partial: !full && (args.length > PREVIEW || (rendered?.length ?? 0) > PREVIEW),
    },
    digest: r.digest,
    outcome: row.outcome ? { ok: r.state === "delivered", text: row.outcome } : null,
    row,
  };
}

/**
 * The write's explanation with its plain-language summary: the cached one when there is one, otherwise one made now
 * outside any transaction. A failed or absent summary never fails the card.
 */
export async function explainWrite(store: Store, ws: WorkspaceId, id: string, o: { full: boolean; summary?: SummaryDeps }): Promise<Explanation | undefined> {
  const x = await store.tx((tx) => explain(tx, ws, id, o.full));
  if (!x) return undefined;
  if (x.summary) return x;
  const source = o.full ? x : ((await store.tx((tx) => explain(tx, ws, id, true))) ?? x);
  return { ...x, summary: source.summary ?? (await summaryFor(store, ws, source, o.summary)) };
}

import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";

const Row = z.object({
  id: z.uuid(),
  at: z.date(),
  subject_kind: z.enum(["source", "subscription", "event"]),
  subject: z.string(),
  position: z.coerce.bigint().nullable(),
  source_id: z.string().nullable(),
  outcome: z.string(),
  why: z.string(),
  detail: z.record(z.string(), z.unknown()),
  resolved_at: z.date().nullable(),
  event: z.object({ source: z.string(), kind: z.string(), body: z.unknown() }).nullable(),
  scope: z.object({ state: z.string(), last_error: z.string().nullable(), auth: z.object({ cause: z.string(), message: z.string(), url: z.string().optional(), fails: z.number() }).nullable() }).nullable(),
});
export type WhyNot = z.infer<typeof Row>;

// "Why didn't X reach Y": the dispositions matching the words, newest first, each with the event and scope it names.
export async function whyNot(tx: Tx, ws: WorkspaceId, q: string, o: { since?: Date; limit: number }): Promise<WhyNot[]> {
  const { rows } = await tx.query(
    `select d.id, d.at, d.subject_kind, d.subject, d.position, d.source_id, d.outcome, d.why, d.detail, d.resolved_at,
            case when l.position is null then null else jsonb_build_object('source', l.source, 'kind', l.kind, 'body', l.body) end as event,
            case when s.state is null then null else jsonb_build_object('state', s.state, 'last_error', s.last_error, 'auth', s.auth) end as scope
     from core.dispositions d
     left join events.log l on l.workspace_id = d.workspace_id and l.position = d.position
     left join core.source_scopes s on d.subject_kind = 'source' and s.workspace_id = d.workspace_id and s.source = d.source and s.account = d.account and s.scope = d.scope
     where d.workspace_id = $1 and (d.tsv @@ plainto_tsquery('simple', $2) or to_tsvector('simple', coalesce(l.body::text, '')) @@ plainto_tsquery('simple', $2)) and ($3::timestamptz is null or d.at >= $3)
     order by d.at desc limit $4`,
    [ws, q, o.since ?? null, Math.min(Math.max(o.limit, 1), 500)],
  );
  return rows.map((r) => Row.parse(r));
}

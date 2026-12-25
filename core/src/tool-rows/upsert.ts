import type { Tx } from "../store/index.ts";

/** One built-in tool's row (`core.tools`), the same for every workspace. */
// `outside`: the tool as a capability a service may use; `egress`: a read that fetches arbitrary addresses.
export type ToolRow = { connection: string; tool: string; access: "read" | "write" | "destructive"; needsOwner: boolean; description: string; schema: unknown; fenced: boolean; review: "ai" | "none"; sends?: unknown; outside?: unknown; egress?: true };

/** Writes the built-in tools' rows for every workspace in one statement (idempotent, at each start): a changed row is current. */
export async function upsertToolRows(tx: Tx, rows: readonly ToolRow[]): Promise<void> {
  if (!rows.length) return;
  await tx.query(
    `insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, fenced, review, sends, outside, egress)
     select w.id, t.connection, t.tool, t.access, t.needs_owner, t.description, t.input_schema::jsonb, t.fenced, t.review, t.sends::jsonb, t.outside::jsonb, t.egress
       from core.workspaces w
       cross join unnest($1::text[], $2::text[], $3::text[], $4::boolean[], $5::text[], $6::text[], $7::boolean[], $8::text[], $9::text[], $10::text[], $11::boolean[]) as t(connection, tool, access, needs_owner, description, input_schema, fenced, review, sends, outside, egress)
     on conflict (workspace_id, connection, tool) do update set access = excluded.access, needs_owner = excluded.needs_owner, description = excluded.description,
       input_schema = excluded.input_schema, fenced = excluded.fenced, review = excluded.review, sends = excluded.sends, outside = excluded.outside, egress = excluded.egress`,
    [
      rows.map((r) => r.connection),
      rows.map((r) => r.tool),
      rows.map((r) => r.access),
      rows.map((r) => r.needsOwner),
      rows.map((r) => r.description),
      rows.map((r) => JSON.stringify(r.schema)),
      rows.map((r) => r.fenced),
      rows.map((r) => r.review),
      rows.map((r) => (r.sends === undefined || r.sends === null ? null : JSON.stringify(r.sends))),
      rows.map((r) => (r.outside === undefined ? null : JSON.stringify(r.outside))),
      rows.map((r) => r.egress === true),
    ],
  );
}

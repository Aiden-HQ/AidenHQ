// The audit log: every person's action on the board, read from the one append-only event log. An operator's own actions
// (`ops.audit`, no board account behind them) read as Operator; a member's or an agent's events are never shown.
import { clip } from "@aidenhq/core-sdk";
import { z } from "zod";
import { LOG_DAYS } from "../events/index.ts";
import { refuse } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { AuditQuery, AuditRead, AuditPerson } from "./contract.ts";
import { route, type AnyRoute } from "./route.ts";

const Row = z.object({
  position: z.coerce.bigint(),
  at: z.date(),
  kind: z.string(),
  body: z.unknown(),
  user_id: z.uuid().nullable(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  task_number: z.coerce.bigint().nullable(),
  task_title: z.string().nullable(),
});
type Row = z.infer<typeof Row>;

const Body = z.record(z.string(), z.unknown());
const bodyOf = (raw: unknown): Record<string, unknown> => {
  const p = Body.safeParse(raw);
  return p.success ? p.data : {};
};
const text = (body: Record<string, unknown>, key: string): string | undefined => {
  const v = body[key];
  return typeof v === "string" ? v : undefined;
};
const texts = (body: Record<string, unknown>, key: string): string[] => {
  const p = z.array(z.string()).safeParse(body[key]);
  return p.success ? p.data : [];
};
const brief = (s: string) => clip(s, 200);
const taskLabel = (row: Row): string | undefined => (row.task_number === null || row.task_title === null ? undefined : `T-${row.task_number} · ${row.task_title}`);
const actionName = (s: string) => s.replace(/^setting:/, "").replace(/^agent:/, "agent ").replace(/^grant:/, "grant ");

/** A known event's target and detail, from the short fields it carries; no other part of the body is ever returned. */
function targetOf(row: Row): { target: string; detail: string } {
  const body = bodyOf(row.body);
  const target = text(body, "target");
  const detail = text(body, "detail");
  if (target !== undefined || detail !== undefined) return { target: brief(target ?? ""), detail: brief(detail ?? "") };
  switch (row.kind) {
    case "decision.made": {
      const decision = text(body, "decision");
      const via = text(body, "via");
      const said = decision === "approve" ? "Approved" : decision === "reject" ? "Rejected" : decision ?? "";
      return { target: taskLabel(row) ?? "Decision", detail: brief([said, via ? `via ${via}` : ""].filter(Boolean).join(" ")) };
    }
    case "settings.changed": {
      const subjects = texts(body, "subjects").map(actionName);
      const shown = subjects.slice(0, 3).join(", ");
      const more = subjects.length > 3 ? ` +${subjects.length - 3} more` : "";
      return { target: brief(shown ? `${shown}${more}` : "Settings"), detail: "Saved" };
    }
    case "comment.added":
      return { target: taskLabel(row) ?? "Task", detail: "Comment" };
    case "task.created":
      return { target: taskLabel(row) ?? "Task", detail: "Task created" };
    case "ops.audit": {
      const agent = text(body, "agent");
      const result = text(body, "result");
      return { target: brief(text(body, "route") ?? "Operator"), detail: brief([agent, result].filter(Boolean).join(" · ") || "Operator action") };
    }
    case "connection.status": {
      const ingest = body["bulkIngest"];
      const detail = typeof ingest === "boolean" ? (ingest ? "Bulk ingest on" : "Bulk ingest off") : "Set aside";
      return { target: brief(text(body, "connection") ?? "Connection"), detail };
    }
    default:
      return { target: taskLabel(row) ?? "", detail: "" };
  }
}

const parsed = (s: string): Date | undefined => {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
};
const dateOnly = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

type AuditDeps = { store: Store };

export function auditRoutes(d: AuditDeps): AnyRoute[] {
  const pool = d.store.pool;
  const read = route({
    method: "GET",
    path: "/api/audit",
    auth: "session",
    input: AuditQuery,
    output: AuditRead,
    async handle(ctx) {
      const from = ctx.input.from === undefined ? undefined : parsed(ctx.input.from);
      if (ctx.input.from !== undefined && from === undefined) return refuse("invalid", "from is not a date");
      const to = ctx.input.to === undefined ? undefined : parsed(ctx.input.to);
      if (ctx.input.to !== undefined && to === undefined) return refuse("invalid", "to is not a date");
      // A date-only `to` is the whole of that day: the filter is exclusive at its next midnight.
      if (to && dateOnly(ctx.input.to ?? "")) to.setUTCDate(to.getUTCDate() + 1);
      const { rows } = await pool.query(
        `select l.position, l.at, l.kind, l.body,
                u.id as user_id, u.email, u.name,
                t.number as task_number, t.title as task_title
           from events.log l
           left join core.users u on u.workspace_id = l.workspace_id and u.id = nullif(l.actor->>'user', '')::uuid
           left join core.tasks t on t.workspace_id = l.workspace_id and t.id = l.task_id
          where l.workspace_id = $1
            and (l.actor->>'kind' = 'user' or (l.kind = 'ops.audit' and l.source = 'ops' and l.actor->>'kind' = 'system'))
            -- A module save appends both settings.changed and module.changed (the host's own signal): the setting row is the action.
            and l.kind <> 'module.changed'
            and l.at >= now() - make_interval(days => $8::int)
            and ($2::uuid is null or nullif(l.actor->>'user', '')::uuid = $2::uuid)
            and ($3::text is null or l.kind = $3)
            and ($4::timestamptz is null or l.at >= $4)
            and ($5::timestamptz is null or l.at < $5)
            and ($6::bigint is null or (l.at, l.position) < (coalesce((select c.at from events.log c where c.workspace_id = $1 and c.position = $6::bigint), '-infinity'::timestamptz), $6::bigint))
          order by l.at desc, l.position desc
          limit $7::int`,
        [ctx.ws, ctx.input.person ?? null, ctx.input.action ?? null, from ?? null, to ?? null, ctx.input.after ?? null, ctx.input.limit, LOG_DAYS],
      );
      const people = (await pool.query("select id, email, name from core.users where workspace_id = $1 order by role desc, created_at", [ctx.ws])).rows;
      const actions = (await pool.query(
        `select distinct kind from events.log
          where workspace_id = $1 and (actor->>'kind' = 'user' or (kind = 'ops.audit' and source = 'ops' and actor->>'kind' = 'system')) and kind <> 'module.changed' and at >= now() - make_interval(days => $2::int)
          order by kind`,
        [ctx.ws, LOG_DAYS],
      )).rows;
      type Person = z.infer<typeof AuditPerson>;
      const personOf = (r: Row): Person | null =>
        r.user_id !== null && r.email !== null && r.name !== null ? { id: r.user_id, email: r.email, name: r.name } : null;
      return {
        rows: rows.map((raw) => {
          const r = Row.parse(raw);
          const t = targetOf(r);
          return { position: r.position.toString(), at: r.at.toISOString(), person: personOf(r), action: r.kind, target: t.target, detail: t.detail };
        }),
        people: people.map((p) => AuditPerson.parse(p)),
        actions: actions.map((a) => z.object({ kind: z.string() }).parse(a).kind),
        windowDays: LOG_DAYS,
      };
    },
  });
  return [read];
}

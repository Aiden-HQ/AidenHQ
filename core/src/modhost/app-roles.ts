import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";

// People's roles on a shared app, in one place for every writer: the Board (the owner), the Access page on the My apps host (an
// app's admins) and the maintaining agent. Each change is logged with who made it, for the Access page's Changes list.

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };
export const CORE_ROLES = ["blocked", "member", "admin"] as const;
const ROLE_MEANING: Record<string, string> = {
  blocked: "Can't open the app; it's hidden from their apps list.",
  member: "Opens the app; the app decides what members may do.",
  admin: "Manages this page and whatever the app gives its admins.",
};

/** Serialises every writer of one subject (a person's role, or `(default)`) until the transaction ends, so what each reads as "before" is the last write. */
export const lockRole = (tx: Q, ws: WorkspaceId, app: string, subject: string) => tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`app-role:${ws}:${app}:${subject}`]);

/** One assignment set (`role`) or removed (null), logged; → the role before. `by` is who changed it, `asked` the admin an agent acted for. */
export async function setRole(tx: Q, ws: WorkspaceId, app: string, email: string, role: string | null, by: string, asked?: { by: string; request?: string }, o?: { log?: boolean }): Promise<string | null> {
  await lockRole(tx, ws, app, email);
  const before = (await tx.query("select role from core.app_roles where workspace_id = $1 and app = $2 and email = $3", [ws, app, email])).rows[0]?.role;
  if (role === null) await tx.query("delete from core.app_roles where workspace_id = $1 and app = $2 and email = $3", [ws, app, email]);
  else
    await tx.query(
      `insert into core.app_roles (workspace_id, app, email, role) values ($1, $2, $3, $4)
       on conflict (workspace_id, app, email) do update set role = excluded.role`,
      [ws, app, email, role],
    );
  const was = typeof before === "string" ? before : null;
  if (o?.log !== false) await log(tx, ws, app, email, was, role, by, asked);
  return was;
}

/** The app's default role set, logged; → the role before. */
export async function setDefault(tx: Q, ws: WorkspaceId, app: string, role: string, by: string): Promise<string> {
  await lockRole(tx, ws, app, "(default)");
  const before = String((await tx.query("select default_role from core.app_access where workspace_id = $1 and app = $2", [ws, app])).rows[0]?.default_role ?? "blocked");
  await tx.query(
    `insert into core.app_access (workspace_id, app, default_role) values ($1, $2, $3)
     on conflict (workspace_id, app) do update set default_role = excluded.default_role`,
    [ws, app, role],
  );
  await log(tx, ws, app, "(default)", before, role, by);
  return before;
}

export const log = (tx: Q, ws: WorkspaceId, app: string, subject: string, before: string | null, after: string | null, by: string, asked?: { by: string; request?: string }) =>
  before === after ? undefined : tx.query("insert into core.app_access_log (workspace_id, app, subject, before, after, by, asked_by, request_id) values ($1, $2, $3, $4, $5, $6, $7, $8)", [ws, app, subject, before, after, by, asked?.by ?? null, asked?.request ?? null]);

const Declared = z.array(z.object({ name: z.string(), meaning: z.string() })).catch([]);
/** The roles the app's own declaration (its module's `apps:` entry, `roles:`) defines, with their meanings. */
async function declaredRoles(tx: Q, ws: WorkspaceId, app: string): Promise<{ name: string; meaning: string }[]> {
  const { rows } = await tx.query("select decl->'roles' as roles from core.apps where workspace_id = $1 and name = $2", [ws, app]);
  return Declared.parse(rows[0]?.roles ?? []).filter((r) => !CORE_ROLES.some((c) => c === r.name));
}

/** The roles an app's page may set: blocked, member and admin, the roles the app declares, and any other role already on this app (its default or an assignment). */
export async function knownRoles(tx: Q, ws: WorkspaceId, app: string): Promise<string[]> {
  const { rows } = await tx.query(
    `select role from core.app_roles where workspace_id = $1 and app = $2
     union select default_role from core.app_access where workspace_id = $1 and app = $2`,
    [ws, app],
  );
  return [...new Set([...CORE_ROLES, ...(await declaredRoles(tx, ws, app)).map((r) => r.name), ...rows.map((r) => String(Object.values(r)[0]))])];
}

export type AccessView = {
  app: string;
  host: string;
  roles: { name: string; meaning: string }[];
  default: string;
  assignments: { email: string; role: string; set_by: string }[];
  log: { at: string; subject: string; before: string | null; after: string | null; by: string; asked_by: string | null; request_id: string | null }[];
};

/** An app's roles with their meanings, its default, its assignments (with who set each) and the last 50 changes. */
export async function accessView(tx: Q, ws: WorkspaceId, app: string, host: string): Promise<AccessView> {
  const def = (await tx.query("select default_role from core.app_access where workspace_id = $1 and app = $2", [ws, app])).rows[0]?.default_role;
  const people = await tx.query(
    `select r.email, r.role, coalesce((select l.by from core.app_access_log l where l.workspace_id = r.workspace_id and l.app = r.app and l.subject = r.email order by l.id desc limit 1), '') as set_by
       from core.app_roles r where r.workspace_id = $1 and r.app = $2 order by r.email`,
    [ws, app],
  );
  const changes = await tx.query("select at, subject, before, after, by, asked_by, request_id from core.app_access_log where workspace_id = $1 and app = $2 order by id desc limit 50", [ws, app]);
  const Person = z.object({ email: z.string(), role: z.string(), set_by: z.string() });
  const Change = z.object({ at: z.date(), subject: z.string(), before: z.string().nullable(), after: z.string().nullable(), by: z.string(), asked_by: z.string().nullable(), request_id: z.string().nullable() });
  return {
    app,
    host,
    roles: await (async () => {
      const declared = new Map((await declaredRoles(tx, ws, app)).map((r) => [r.name, r.meaning]));
      return (await knownRoles(tx, ws, app)).map((name) => ({ name, meaning: Object.hasOwn(ROLE_MEANING, name) ? (ROLE_MEANING[name] ?? "") : (declared.get(name) ?? "This app's own role.") }));
    })(),
    default: typeof def === "string" ? def : "blocked",
    assignments: people.rows.map((r) => Person.parse(r)),
    log: changes.rows.map((r) => Change.parse(r)).map((c) => ({ ...c, at: c.at.toISOString() })),
  };
}

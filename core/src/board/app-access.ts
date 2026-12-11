// Who may open a shared app beyond the owner: its host, its audience tag, the role anyone gets by default and the roles by
// email. The gate (core/src/modhost/gate.ts) only reads these rows; the apps page writes them here, from the owner's own
// session. A member's session reads nothing and writes nothing.
import { z } from "zod";
import { recordUserAction } from "../events/index.ts";
import { refuse, type UserId, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { AppAccess, AppAccessList, AppAccessSet, AppNameParam, AppRoleSet } from "./contract.ts";
import { lockRole, logRole, setRole } from "../modhost/index.ts";
import { NoInput, route, type AnyRoute } from "./route.ts";
import { TRUSTED_WEB } from "../updater/index.ts";

export type AppAccessDeps = { store: Store; origin(): string };

const Row = z.object({ host: z.string().nullable(), aud: z.string().nullable(), default_role: z.string() });

export function appAccessRoutes(d: AppAccessDeps): AnyRoute[] {
  const pool = d.store.pool;
  async function owner(ws: WorkspaceId, user: UserId | undefined) {
    if (!user) return refuse("not_owner", "sign in as the owner");
    const { rows } = await pool.query("select role, disabled_at is null as live from core.users where workspace_id = $1 and id = $2", [ws, user]);
    return rows[0]?.role === "owner" && rows[0]?.live === true ? undefined : refuse("not_owner", "only the owner changes who opens an app");
  }
  const emailOf = async (ws: WorkspaceId, user: UserId | undefined) => String((await pool.query("select email from core.users where workspace_id = $1 and id = $2", [ws, user])).rows[0]?.email ?? "owner").toLowerCase();
  async function app(ws: WorkspaceId, name: string) {
    const ok = AppNameParam.safeParse(name);
    if (!ok.success) return refuse("not_found", "no such app");
    const { rows } = await pool.query("select 1 from core.apps where workspace_id = $1 and name = $2 and enabled", [ws, ok.data]);
    return rows[0] ? ok.data : refuse("not_found", "no such app");
  }
  async function read(ws: WorkspaceId, name: string): Promise<z.infer<typeof AppAccess>> {
    const { rows } = await pool.query("select host, aud, default_role from core.app_access where workspace_id = $1 and app = $2", [ws, name]);
    const a = rows[0] ? Row.parse(rows[0]) : { host: null, aud: null, default_role: "blocked" };
    const roles = await pool.query("select email, role from core.app_roles where workspace_id = $1 and app = $2 order by email", [ws, name]);
    return { app: name, ...a, roles: roles.rows.map((r) => z.object({ email: z.string(), role: z.string() }).parse(r)) };
  }
  const board = () => {
    try {
      return new URL(d.origin()).hostname.toLowerCase();
    } catch {
      return "";
    }
  };
  // The domain the Board is reached under (`board.<domain>` in cloudflare): where a module's own web service has its name.
  const domain = () => {
    const b = board();
    return b.startsWith("board.") ? b.slice("board.".length) : "";
  };

  const list = route({
    method: "GET",
    path: "/api/app-access",
    auth: "session",
    input: NoInput,
    output: AppAccessList,
    async handle(ctx) {
      const bad = await owner(ctx.ws, ctx.user);
      if (bad) return bad;
      const { rows } = await pool.query("select name from core.apps where workspace_id = $1 and enabled order by name", [ctx.ws]);
      return { apps: await Promise.all(rows.map((r) => read(ctx.ws, String(r.name)))) };
    },
  });

  const get = route({
    method: "GET",
    path: "/api/apps/:app/access",
    auth: "session",
    input: NoInput,
    output: AppAccess,
    async handle(ctx) {
      const bad = await owner(ctx.ws, ctx.user);
      if (bad) return bad;
      const name = await app(ctx.ws, ctx.params.app ?? "");
      return typeof name === "string" ? read(ctx.ws, name) : name;
    },
  });

  const set = route({
    method: "POST",
    path: "/api/apps/:app/access",
    auth: "session",
    input: AppAccessSet,
    output: AppAccess,
    async handle(ctx) {
      const bad = await owner(ctx.ws, ctx.user);
      if (bad) return bad;
      const user = ctx.user;
      if (!user) return refuse("not_owner", "sign in as the owner");
      const name = await app(ctx.ws, ctx.params.app ?? "");
      if (typeof name !== "string") return name;
      const { host, aud, default_role: role } = ctx.input;
      // The address this app already has: keeping it is not a new assignment (a module's name it holds stays the app's).
      const kept = String((await pool.query("select host from core.app_access where workspace_id = $1 and app = $2", [ctx.ws, name])).rows[0]?.host ?? "") || null;
      if (host && host === board()) return refuse("host_taken", "that is the Board's own address");
      if (host && /^pr-\d+\./.test(host)) return refuse("host_taken", "pr-<n>.<host> addresses are pull request previews': pick another");
      // A module's own web service (monitoring's Grafana) is reached at its own name, as the Board is: while the module is on,
      // an app cannot be shared there. An app already there keeps it, because the updater never takes an app's name.
      const under = domain();
      if (host && under) {
        for (const t of TRUSTED_WEB) {
          if (host !== `${t.label}.${under}` || host === kept) continue;
          const { rows } = await pool.query("select 1 from core.modules where workspace_id = $1 and name = $2 and enabled", [ctx.ws, t.module]);
          if (rows[0]) return refuse("host_taken", `that is the ${t.module} module's own address`);
        }
      }
      const shared = [host !== undefined ? `host ${host ?? "none"}` : "", aud !== undefined ? `audience ${aud ?? "none"}` : "", role !== undefined ? `default role ${role}` : ""].filter(Boolean).join(" · ");
      const by = role === undefined ? "" : await emailOf(ctx.ws, user);
      try {
        await d.store.tx(async (tx) => {
          // Serialise the default with the Access page's setDefault, which reads the value it replaces for its own log.
          if (role !== undefined) await lockRole(tx, ctx.ws, name, "(default)");
          const was = role === undefined ? undefined : String((await tx.query("select default_role from core.app_access where workspace_id = $1 and app = $2", [ctx.ws, name])).rows[0]?.default_role ?? "blocked");
          // One statement, so two overlapping saves each change only the fields they name: an omitted field keeps the row's value, an
          // explicit null clears it, and an audience tag belongs to its host (a new host with none named drops the old one's).
          await tx.query(
            `insert into core.app_access (workspace_id, app, host, aud, default_role) values ($1, $2, $3, $4, coalesce($7, 'blocked'))
             on conflict (workspace_id, app) do update set
               host = case when $5 then excluded.host else core.app_access.host end,
               aud = case when $6 then excluded.aud when $5 and excluded.host is distinct from core.app_access.host then null else core.app_access.aud end,
               default_role = coalesce($7, core.app_access.default_role)`,
            [ctx.ws, name, host ?? null, aud ?? null, host !== undefined, aud !== undefined, role ?? null],
          );
          // The app's Access page keeps its own history, so its attribution stays right when the Board changes a role.
          if (role !== undefined && was !== undefined) await logRole(tx, ctx.ws, name, "(default)", was, role, by);
          await recordUserAction(tx, ctx.ws, user, { kind: "app.access", target: name, detail: shared || "Saved" });
        });
      } catch (err) {
        // core.app_access.host is unique across apps: one host opens one app.
        if (typeof err === "object" && err !== null && "code" in err && err.code === "23505") return refuse("host_taken", "another app is shared at that address");
        throw err;
      }
      // The tunnel routes every app hostname: the host apply is told to look again.
      if (host !== undefined) await pool.query("select pg_notify('core_settings', $1)", [ctx.ws]);
      return read(ctx.ws, name);
    },
  });

  const role = route({
    method: "POST",
    path: "/api/apps/:app/roles",
    auth: "session",
    input: AppRoleSet,
    output: AppAccess,
    async handle(ctx) {
      const bad = await owner(ctx.ws, ctx.user);
      if (bad) return bad;
      const user = ctx.user;
      if (!user) return refuse("not_owner", "sign in as the owner");
      const name = await app(ctx.ws, ctx.params.app ?? "");
      if (typeof name !== "string") return name;
      const { email, role: r } = ctx.input;
      const by = await emailOf(ctx.ws, user);
      await d.store.tx(async (tx) => {
        await setRole(tx, ctx.ws, name, email, r, by);
        await recordUserAction(tx, ctx.ws, user, { kind: "app.role", target: name, detail: `${email} → ${r ?? "removed"}` });
      });
      return read(ctx.ws, name);
    },
  });

  return [list, get, set, role];
}

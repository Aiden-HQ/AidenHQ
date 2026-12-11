import { z } from "zod";
import { HostRefused, type LiveCall, type ModuleHost } from "../modhost/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";

// The apps platform's cutover import writes three things a module's own schema cannot hold (phase 8 Task 7): each app's
// gate default and per-email roles (`core.app_access`, `core.app_roles`) and its app task (`core.apps.task_id`). The module's
// database is confined to `mod_apps_platform`, so this host function does those writes. It answers one op only,
// `legacy_import:apps-platform`, which the kernel names (never the worker): no other call of the module can change a role.

/** The only op that may call `apps.legacy_gate`. */
const LEGACY_GATE_OP = "legacy_import:apps-platform";
const ROLE = /^[a-z][a-z0-9-]{1,30}$/;
const EMAIL = /^[^@\s]+@[^@\s]+$/;

const Decl = z.object({ calls: z.record(z.string(), z.array(z.string())).optional(), stateful: z.boolean().optional() });
const Args = z.strictObject({
  apps: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        default_role: z.string().optional(),
        roles: z.array(z.strictObject({ email: z.string(), role: z.string() })).default([]),
        // The number of the imported task that was the app's task.
        task: z.string().regex(/^[0-9]+$/).optional(),
      }),
    )
    .max(2000),
});

/** What each named app became: declared by an enabled app of a loaded module (else nothing is written for it), its `calls`, and the rows now live. */
type LegacyGate = Record<string, { declared: boolean; calls: boolean; stateful: boolean; roles: number; refused_roles: number; default: number; refused_default: number; task: number }>;

/** What the import writes for each named app; refused for any call but the apps platform's own legacy import. */
export async function legacyGate(d: { ws: WorkspaceId; store: Store }, call: Pick<LiveCall, "op"> & { module: Pick<LiveCall["module"], "name"> }, raw: unknown): Promise<LegacyGate> {
  if (call.op !== LEGACY_GATE_OP || call.module.name !== "apps-platform") throw new HostRefused("apps.legacy_gate answers only the apps platform's own legacy import");
  const { apps } = Args.parse(raw);
  const out: LegacyGate = {};
  await d.store.tx(async (tx) => {
    for (const a of apps) {
      const { rows } = await tx.query(
        `select a.decl from core.apps a
           join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
         where a.workspace_id = $1 and a.name = $2 and a.enabled`,
        [d.ws, a.name],
      );
      const decl = Decl.parse(rows[0]?.decl ?? {});
      const r = { declared: Boolean(rows[0]), calls: Object.keys(decl.calls ?? {}).length > 0, stateful: decl.stateful === true, roles: 0, refused_roles: 0, default: 0, refused_default: 0, task: 0 };
      out[a.name] = r;
      if (!rows[0]) continue;
      // Rows already on the new core (an owner's change since a first run) are never overwritten, and count as carried.
      if (a.default_role && ROLE.test(a.default_role) && a.default_role !== "admin") {
        await tx.query("insert into core.app_access (workspace_id, app, default_role) values ($1, $2, $3) on conflict (workspace_id, app) do nothing", [d.ws, a.name, a.default_role]);
        r.default = 1;
      } else if (a.default_role) r.refused_default = 1;
      for (const x of a.roles) {
        const email = x.email.trim().toLowerCase();
        if (!EMAIL.test(email) || !ROLE.test(x.role)) {
          r.refused_roles++;
          continue;
        }
        await tx.query("insert into core.app_roles (workspace_id, app, email, role) values ($1, $2, $3, $4) on conflict (workspace_id, app, email) do nothing", [d.ws, a.name, email, x.role]);
        r.roles++;
      }
      if (a.task)
        r.task = (await tx.query(
          "update core.apps set task_id = t.id, updated_at = now() from core.tasks t where core.apps.workspace_id = $1 and core.apps.name = $2 and core.apps.task_id is null and t.workspace_id = $1 and t.number = $3::bigint",
          [d.ws, a.name, a.task],
        )).rowCount ?? 0;
    }
  });
  return out;
}

export function bindLegacyGate(host: ModuleHost, d: { ws: WorkspaceId; store: Store }): void {
  host.registerHostFn("apps.legacy_gate", Args, (call, raw) => legacyGate(d, call, raw), (m) => m.manifest.powers?.includes("apps_host") === true);
}

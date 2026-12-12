import type { Manifest } from "@aidenhq/core-sdk";
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { z } from "zod";
import { readJson, type Http } from "../http/index.ts";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { grantSourceReads } from "../sources/index.ts";
import { lockCatalog, type Store, type Tx } from "../store/index.ts";
import type { ToolCall, ToolResult } from "../writes/index.ts";
import type { ResolvedConnection } from "./connection.ts";

// The apps modules declare (phase 3b Task 9; ported from kernel/src/app-principal.ts and apps-mcp's database.ts and
// app-sources.ts). Their rows are written with the module's other declarations; each app with `database` gets its own
// login and schema `app_<name>`, reading only the sources it declares; an app with `calls` gets one caller credential.

// The module host's vault (moddb.ts), named here structurally so this file imports nothing that imports the registry.
type Vault = { get(name: string): string | undefined; put(name: string, value: string): void; remove(name: string): void };
const ident = pg.escapeIdentifier;
const PREFIX = "ahqa_";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const AppRow = z.object({ name: z.string(), module: z.string(), owner: z.string(), decl: z.record(z.string(), z.unknown()), enabled: z.boolean() });

/** A pull request preview's name (`<app>-pr-<n>`, apps/app-previews.ts): reserved, so no declared app shares its login. */
export const PREVIEW = /^[a-z][a-z0-9-]*-pr-[1-9][0-9]*$/;
/** The schema an app's own data lives in (the name phase 8 imports into): `app_` and its name with `_` for `-`. */
export const appSchema = (app: string) => `app_${app.replaceAll("-", "_")}`;
/** An app's own database login: `app_`, a tag of the database's name (so two installs on one server never share a role), and its name with `_` for `-`. */
/** The limits every app login runs under (no per-app override): one app's query never holds the shared database. An app that hits one
 * fails that query in its own log, and the apps platform's health look raises it for the app's agent. */
export const ROLE_LIMITS: Readonly<Record<string, string>> = {
  statement_timeout: "60s",
  transaction_timeout: "120s",
  idle_in_transaction_session_timeout: "60s",
  temp_file_limit: "1GB",
  work_mem: "16MB",
  max_parallel_workers_per_gather: "0",
  jit: "off",
};
export const appLogin = (db: string, app: string) => `app_${sha256(db).slice(0, 8)}_${app.replaceAll("-", "_")}`;
/** Where the app's caller credential is written for the launcher, in place. */
export const appTokenSecret = (app: string) => `apps/${app}/AIDENHQ_APP_TOKEN`;
// How long a starting generation's credential answers before its generation is routed.
const STAGED_MINUTES = 15;
const callsOf = (decl: Record<string, unknown>) => z.record(z.string(), z.array(z.string())).catch({}).parse(decl.calls ?? {});
const sourcesOf = (decl: Record<string, unknown>) => z.array(z.string()).catch([]).parse(decl.sources ?? []);

// ---- Declarations (in the publish transaction) ----

type Declaring = { name: string; manifest: Manifest };

/** Writes the module's apps; an app it no longer declares is disabled. A name another module claimed is refused: why. */
export async function writeApps(tx: Tx, ws: WorkspaceId, m: Declaring): Promise<string | undefined> {
  const apps = m.manifest.apps ?? [];
  const names = apps.map((a) => a.name);
  // A name in this workspace is claimed with the module's other names (claims.ts); an app name is the install's across workspaces.
  const taken = await tx.query("select name from core.apps where name = any($1) and workspace_id <> $2", [names, ws]);
  if (taken.rows[0]) return `app ${String(taken.rows[0].name)} belongs to another workspace: give the app another name`;
  for (const a of apps) {
    const up = await tx.query(
      `insert into core.apps (workspace_id, name, module, owner, decl) values ($1, $2, $3, $4, $5)
       on conflict (workspace_id, name) do update set owner = excluded.owner, decl = excluded.decl, enabled = true, updated_at = now()
       where core.apps.module = excluded.module`,
      [ws, a.name, m.name, a.owner, JSON.stringify(a)],
    );
    if (!up.rowCount) return `app ${a.name} belongs to another module: give the app another name`;
    // An app that no longer calls connections loses its credential at once.
    if (!Object.keys(a.calls ?? {}).length) await tx.query("delete from core.app_tokens where workspace_id = $1 and app = $2", [ws, a.name]);
  }
  await retractApps(tx, ws, m.name, names);
  return undefined;
}

/** Disables the module's apps (all, or every one not in `keep`) and drops their credentials. */
async function retractApps(tx: Tx, ws: WorkspaceId, module: string, keep: string[] = []): Promise<void> {
  const { rows } = await tx.query("update core.apps set enabled = false, updated_at = now() where workspace_id = $1 and module = $2 and enabled and not (name = any($3)) returning name", [ws, module, keep]);
  if (rows.length) await tx.query("delete from core.app_tokens where workspace_id = $1 and app = any($2)", [ws, rows.map((r) => String(r.name))]);
}

/** The sources enabled apps declare: required ingest, the same as a feature's `requiredBy`. */
export async function appSources(tx: Tx, ws: WorkspaceId): Promise<string[]> {
  const { rows } = await tx.query(
    `select distinct s from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled,
       jsonb_array_elements_text(coalesce(a.decl->'sources', '[]')) s where a.workspace_id = $1 and a.enabled`,
    [ws],
  );
  return rows.map((r) => String(r.s)).sort();
}

// ---- Access: logins, source grants, credentials ----

export type Apps = ReturnType<typeof appsAccess>;
type AppCaller = { app: string; module: string; owner: string; ownerModule: string; calls: Record<string, string[]> };

export function appsAccess(o: { store: Store; admin: () => Store; ws: WorkspaceId; vault: Vault }) {
  let db: string | undefined;
  const loginOf = async (app: string) => {
    db ??= String((await o.store.pool.query("select current_database() as db")).rows[0]?.db);
    return appLogin(db, app);
  };
  const password = async (app: string) => {
    const key = `pg/app/${app}`;
    let p = o.vault.get(key);
    if (!p) {
      p = randomBytes(24).toString("base64url");
      await o.vault.put(key, p);
    }
    return p;
  };
  const rows = async (where: string, params: unknown[]) =>
    (await o.store.pool.query(`select name, module, owner, decl, enabled from core.apps where workspace_id = $1 ${where}`, [o.ws, ...params])).rows.map((r) => AppRow.parse(r));

  // The login owns only its schema and is a member of nothing (not agents_open): it reads a source only by `reconcile`.
  async function provisionDb(app: string): Promise<void> {
    const role = await loginOf(app);
    const schema = appSchema(app);
    const admin = o.admin();
    try {
      await admin.tx(async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtext($1))", [schema]);
        const pw = await password(app);
        await lockCatalog(tx);
        const exists = await tx.query("select 1 from pg_roles where rolname = $1", [role]);
        await tx.query(`${exists.rowCount ? "alter" : "create"} role ${ident(role)} login noinherit nocreatedb nocreaterole nobypassrls password ${pg.escapeLiteral(pw)}`);
        await tx.query(`do $$ begin execute format('grant connect on database %I to %I', current_database(), ${pg.escapeLiteral(role)}); end $$`);
        await tx.query(`revoke create on schema public from ${ident(role)}`);
        await tx.query(`create schema if not exists ${ident(schema)} authorization ${ident(role)}`);
        await tx.query(`revoke all on schema ${ident(schema)} from public`);
        await tx.query(`alter role ${ident(role)} set search_path = ${ident(schema)}`);
        for (const [k, v] of Object.entries(ROLE_LIMITS)) await tx.query(`alter role ${ident(role)} set ${k} = ${pg.escapeLiteral(v)}`);
      });
    } finally {
      await admin.close();
    }
  }

  // A new credential for the app, replacing its last one at once; the launcher reads it from the vault.
  async function mint(app: string): Promise<string> {
    const token = `${PREFIX}${randomBytes(32).toString("base64url")}`;
    await o.vault.put(appTokenSecret(app), token);
    const r = await o.store.pool.query(
      `insert into core.app_tokens (workspace_id, app, hash) select $1, $2, $3 from core.apps where workspace_id = $1 and name = $2 and enabled
       on conflict (workspace_id, app) do update set hash = excluded.hash, minted_at = now()`,
      [o.ws, app, sha256(token)],
    );
    if (!r.rowCount) throw new Error(`app ${app} is not enabled`);
    return token;
  }

  // The credential for the generation about to start: staged beside the serving one (both answer) for at most
  // STAGED_MINUTES, reused when that generation's start is retried (the launcher keeps a generation's first spec).
  // `activate` makes it the only one once the generation is routed; `discard` withdraws it when it is abandoned.
  async function stage(app: string, gen: number): Promise<string> {
    const { rows } = await o.store.pool.query("select next, next_gen from core.app_tokens where workspace_id = $1 and app = $2", [o.ws, app]);
    const held = o.vault.get(appTokenSecret(app));
    if (rows[0]?.next_gen === gen && held && sha256(held) === rows[0].next) {
      await o.store.pool.query(`update core.app_tokens set next_until = now() + interval '${STAGED_MINUTES} minutes' where workspace_id = $1 and app = $2`, [o.ws, app]);
      return held;
    }
    const token = `${PREFIX}${randomBytes(32).toString("base64url")}`;
    await o.vault.put(appTokenSecret(app), token);
    const r = await o.store.pool.query(
      `insert into core.app_tokens (workspace_id, app, hash, next, next_gen, next_until)
       select $1, $2, null, $3, $4, now() + interval '${STAGED_MINUTES} minutes' from core.apps where workspace_id = $1 and name = $2 and enabled
       on conflict (workspace_id, app) do update set next = excluded.next, next_gen = excluded.next_gen, next_until = excluded.next_until`,
      [o.ws, app, sha256(token), gen],
    );
    if (!r.rowCount) throw new Error(`app ${app} is not enabled`);
    return token;
  }

  // A pull request preview's own login and schema (`<app>-pr-<n>`, a name no declared app may take): made like an app's,
  // reading the parent's current sources, and dropped with everything it owns when the preview goes.
  // One at a time: two previews granting on one database or schema at once collide in Postgres ("tuple concurrently updated").
  let previewing: Promise<unknown> = Promise.resolve();
  const queued = (run: () => Promise<void>): Promise<void> => {
    const next = previewing.then(run, run);
    previewing = next.catch(() => undefined);
    return next;
  };
  function previewDb(name: string, parent: string): Promise<void> {
    if (!PREVIEW.test(name)) throw new Error(`${name} is not a preview`);
    const run = async () => {
      await provisionDb(name);
      const role = await loginOf(name);
      const admin = o.admin();
      try {
        await admin.tx(async (tx) => {
          // Under the grants' own lock, as `reconcile` takes it.
          await tx.query("select pg_advisory_xact_lock(hashtext('core.apps.reconcile:' || $1))", [o.ws]);
          // The parent's sources as declared now, read under the lock `reconcile` takes: never a declaration from before a change.
          const { rows: live } = await tx.query(
            `select a.decl from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
             where a.workspace_id = $1 and a.name = $2 and a.enabled`,
            [o.ws, parent],
          );
          await grantSourceReads(tx, o.ws, role, live[0] ? sourcesOf(z.record(z.string(), z.unknown()).parse(live[0].decl)) : []);
        });
      } finally {
        await admin.close();
      }
    };
    return queued(run);
  }
  function dropPreviewDb(name: string): Promise<void> {
    if (!PREVIEW.test(name)) throw new Error(`${name} is not a preview`);
    return queued(() => dropPreview(name));
  }
  async function dropPreview(name: string): Promise<void> {
    const role = await loginOf(name);
    const admin = o.admin();
    try {
      await admin.tx(async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtext('core.apps.reconcile:' || $1))", [o.ws]);
        await lockCatalog(tx);
        if (!(await tx.query("select 1 from pg_roles where rolname = $1", [role])).rowCount) return;
        await tx.query(`drop owned by ${ident(role)} cascade`);
        await tx.query(`drop role ${ident(role)}`);
      });
    } finally {
      await admin.close();
    }
    await o.vault.remove(`pg/app/${name}`);
  }

  return {
    login: loginOf,
    password,
    stage,
    previewDb,
    dropPreviewDb,
    /** The generation was abandoned (stopped without proving itself): its staged credential is withdrawn. */
    async discard(app: string, gen: number): Promise<void> {
      await o.store.pool.query("update core.app_tokens set next = null, next_gen = null, next_until = null where workspace_id = $1 and app = $2 and next_gen = $3", [o.ws, app, gen]);
    },
    /** The launcher replaced the routed generation with `gen`: an older generation's credential stops working with it. */
    async replaced(app: string, gen: number): Promise<void> {
      await o.store.pool.query("update core.app_tokens set hash = null, hash_gen = null where workspace_id = $1 and app = $2 and (hash_gen is null or hash_gen < $3)", [o.ws, app, gen]);
    },
    /** The generation is routed: its staged credential becomes the app's only one. */
    async activate(app: string, gen: number): Promise<void> {
      await o.store.pool.query("update core.app_tokens set hash = next, hash_gen = next_gen, next = null, next_gen = null, next_until = null where workspace_id = $1 and app = $2 and next_gen = $3", [o.ws, app, gen]);
    },
    /** After a module's publish: each enabled app's login and schema, and a credential for each app that calls connections. */
    async provision(module: string): Promise<void> {
      for (const a of await rows("and module = $2 and enabled", [module])) {
        if (a.decl.database === "warehouse") await provisionDb(a.name);
        if (!Object.keys(callsOf(a.decl)).length) {
          await o.vault.remove(appTokenSecret(a.name));
          continue;
        }
        const held = await o.store.pool.query("select 1 from core.app_tokens where workspace_id = $1 and app = $2", [o.ws, a.name]);
        if (!held.rowCount) await mint(a.name);
      }
    },
    mint,
    /**
     * Every app login's source grants: USAGE and SELECT on the views of the sources its enabled app declares, nothing on
     * any other. Run after a publish (an app's sources changed) and after the sources' schemas apply (their views changed).
     */
    async reconcile(): Promise<void> {
      const admin = o.admin();
      try {
        // One reconcile at a time per workspace, reading the declarations under the lock and granting in its transaction:
        // a pass that read an older declaration never applies it after a newer pass revoked it.
        await admin.tx(async (tx) => {
          await tx.query("select pg_advisory_xact_lock(hashtext('core.apps.reconcile:' || $1))", [o.ws]);
          const loaded = new Set((await o.store.pool.query("select name from core.modules where workspace_id = $1 and state = 'loaded' and enabled", [o.ws])).rows.map((r) => String(r.name)));
          // Every app that ever had a login: one whose app dropped `database` or `sources` loses its grants too.
          for (const a of await rows("", [])) {
            const role = await loginOf(a.name);
            const exists = await tx.query("select 1 from pg_roles where rolname = $1", [role]);
            if (!exists.rowCount) continue;
            await grantSourceReads(tx, o.ws, role, a.enabled && loaded.has(a.module) ? sourcesOf(a.decl) : []);
          }
          // A preview's login reads what its parent's does now, nothing once the parent is off.
          const parents = new Map((await rows("", [])).map((a) => [a.name, a.enabled && loaded.has(a.module) ? sourcesOf(a.decl) : []]));
          for (const p of (await tx.query("select name, app from core.app_previews where workspace_id = $1", [o.ws])).rows) {
            const role = await loginOf(String(p.name));
            if ((await tx.query("select 1 from pg_roles where rolname = $1", [role])).rowCount) await grantSourceReads(tx, o.ws, role, parents.get(String(p.app)) ?? []);
          }
        });
      } finally {
        await admin.close();
      }
      // An app of a module switched back on gets a fresh credential (switching it off retired the old one).
      const missing = await o.store.pool.query(
        `select a.name from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
         where a.workspace_id = $1 and a.enabled and a.decl->'calls' <> '{}'::jsonb
           and not exists (select 1 from core.app_tokens t where t.workspace_id = a.workspace_id and t.app = a.name)`,
        [o.ws],
      );
      for (const r of missing.rows) await mint(String(r.name));
    },
    /**
     * Who an `ahqa_` credential is, read live: an enabled app of a loaded module whose credential this is, its owner agent
     * (and that agent's module) and its declared calls. Anything else is no caller.
     */
    async caller(tx: Tx | undefined, token: string): Promise<AppCaller | undefined> {
      if (!token.startsWith(PREFIX)) return undefined;
      const q = tx ?? o.store.pool;
      const hash = sha256(token);
      // Share-locked in the order a publish takes them (the declaring module's row, then the app's row), never the token
      // row, so a claim and a revocation are ordered without a deadlock.
      const mod = await q.query("select a.module from core.app_tokens t join core.apps a on a.workspace_id = t.workspace_id and a.name = t.app where t.workspace_id = $1 and (t.hash = $2 or (t.next = $2 and t.next_until > now()))", [o.ws, hash]);
      if (!mod.rows[0]) return undefined;
      await q.query("select 1 from core.modules where workspace_id = $1 and name = $2 for share", [o.ws, String(mod.rows[0].module)]);
      const { rows: found } = await q.query(
        `select a.name, a.module, a.owner, a.decl, g.module as owner_module from core.app_tokens t
           join core.apps a on a.workspace_id = t.workspace_id and a.name = t.app and a.enabled
           join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
           left join core.agents g on g.workspace_id = a.workspace_id and g.key = a.owner
         where t.workspace_id = $1 and (t.hash = $2 or (t.next = $2 and t.next_until > now())) for share of a`,
        [o.ws, hash],
      );
      const r = found[0];
      if (!r || typeof r.owner_module !== "string") return undefined;
      const decl = z.record(z.string(), z.unknown()).parse(r.decl);
      return { app: String(r.name), module: String(r.module), owner: String(r.owner), ownerModule: r.owner_module, calls: callsOf(decl) };
    },
  };
}

// ---- The caller route (`/apps/v1/*` on the kernel's listener) ----

type AppCalls = {
  apps: Apps;
  // Whether the request came through the gate's app door (it carries the gate secret): no public host reaches these routes.
  fromGate(req: Request): boolean;
  ws: WorkspaceId;
  store: Store;
  registry: { connection(name: string): ResolvedConnection | undefined };
  // A read as the owner agent (its grants), outside any attempt.
  read(by: { module: string; agent: string; app: string }, call: ToolCall): Promise<ToolResult>;
  // The core's module write (`writes.moduleWrite`), as the owner agent with `external` authority.
  write(w: ToolCall & { module: string; agent: string; authority: "external"; key: string; app: { name: string; live(tx: Tx): Promise<Refusal | undefined> } }): Promise<ToolResult>;
  effectKey(app: string, request: string): string;
};

const Rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]),
  method: z.string(),
  params: z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).default({}), _meta: z.object({ idempotency_key: z.string().min(1).max(200) }).optional() }).optional(),
});
const bearer = (req: Request) => /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
const rpcError = (id: unknown, message: string, headers: Record<string, string> = {}, code = -32000) => Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { headers });
const STATE: Record<string, "pending" | "done" | "failed" | "unknown" | "refused"> = {
  intent: "pending", awaiting_decision: "pending", sending: "pending", delivered: "done", failed: "failed", unknown: "unknown", refused: "refused", cancelled: "refused",
};

/**
 * The starter's two routes, reached only through the gate's app door, with the app's credential: `POST /apps/v1/c/<connection>/mcp` (one `tools/call` as the app's
 * owner agent, narrowed to the app's `calls`) and `GET /apps/v1/records/<id>` (one of the app's own writes). A write
 * carries the app's request id (`_meta.idempotency_key`): the same id answers the recorded outcome and never sends again.
 */
export function mountAppCalls(http: Http, d: AppCalls): void {
  // The tool's access, or undefined when no loaded module serves it.
  const accessOf = async (connection: string, tool: string) => {
    const { rows } = await d.store.pool.query("select access from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [d.ws, connection, tool]);
    const a = rows[0]?.access;
    return a === "read" || a === "write" || a === "destructive" ? a : undefined;
  };
  // Whether the connection lets apps call the tool: its `tools.app` list when it declares one, else every tool.
  const open = (connection: string, tool: string) => {
    const list = d.registry.connection(connection)?.decl.tools.app;
    return list === undefined || list.includes(tool);
  };
  const unauthorized = () => Response.json({ code: "unauthorized", why: "not a live app's credential" }, { status: 401 });
  const hidden = () => new Response("not found", { status: 404 });
  http.route("POST", "/apps/v1/c/:connection/mcp", async (req, params) => {
    if (!d.fromGate(req)) return hidden();
    const token = bearer(req);
    const who = await d.apps.caller(undefined, token);
    if (!who) return unauthorized();
    const connection = params.connection ?? "";
    const rpc = await readJson(req, Rpc);
    if (!rpc) return rpcError(null, "not a JSON-RPC request", {}, -32600);
    const { id, method, params: p } = rpc;
    if (method !== "tools/call" || !p) return rpcError(id, "an app may only call tools/call", {}, -32601);
    const call = { connection, tool: p.name, args: p.arguments };
    // Re-read wherever the grant is checked: a credential revoked, an app disabled or a tool dropped refuses at once.
    const live = async (tx?: Tx): Promise<Refusal | undefined> => {
      const now = await d.apps.caller(tx, token);
      if (!now || now.app !== who.app || now.owner !== who.owner) return refuse("app_revoked", "this app's credential is revoked or the app changed");
      if (!(now.calls[connection] ?? []).includes(p.name)) return refuse("not_declared", `app ${who.app} does not declare ${connection}.${p.name} under calls`);
      if (!open(connection, p.name)) return refuse("not_open", `connection ${connection} does not let apps call ${p.name} (its tools.app)`);
      return undefined;
    };
    const gone = await live();
    if (gone) return rpcError(id, gone.why);
    const by = { module: who.ownerModule, agent: who.owner };
    const access = await accessOf(connection, p.name);
    let out: ToolResult;
    const headers: Record<string, string> = {};
    if (access === "read") {
      out = await d.read({ ...by, app: who.app }, call);
      const after = await live();
      if (after) return rpcError(id, after.why);
    } else {
      const request = p._meta?.idempotency_key;
      if (!request) return rpcError(id, "a write carries _meta.idempotency_key: the app's own id for this request", {}, -32602);
      let raced: unknown;
      out = await d.write({ ...call, ...by, authority: "external", key: request, app: { name: who.app, live } }).catch((err: unknown): ToolResult => {
        // Two calls with one request id: the one that lost the claim answers with the record the winner is sending.
        if (!(err instanceof Error && /moved away from \w+ concurrently$/.test(err.message))) throw err;
        raced = err;
        return { kind: "refused", code: "in_flight", why: "this request is being sent by another call right now: read its record" };
      });
      const rec = await d.store.pool.query("select id from core.writes where workspace_id = $1 and effect_key = $2", [d.ws, d.effectKey(who.app, request)]);
      if (rec.rows[0]) headers["x-aidenhq-record"] = String(rec.rows[0].id);
      else if (raced) throw raced;
    }
    switch (out.kind) {
      case "ok":
        return Response.json({ jsonrpc: "2.0", id, result: out.result }, { headers });
      case "unknown":
        return rpcError(id, "outcome unknown: it may have run and its answer was lost; read its record, never retry it blindly", headers);
      case "failed":
        return rpcError(id, out.error, headers);
      case "refused":
        return rpcError(id, `${out.code}: ${out.why}`, headers);
    }
    // A tool may run up to its connection's timeout: the answer must still reach the app.
  }, { maxBody: 1024 * 1024, stream: true });
  http.route("GET", "/apps/v1/records/:id", async (req, params) => {
    if (!d.fromGate(req)) return hidden();
    const who = await d.apps.caller(undefined, bearer(req));
    if (!who) return unauthorized();
    const id = z.uuid().safeParse(params.id);
    const { rows } = id.success
      ? await d.store.pool.query("select id, state, outcome from core.writes where workspace_id = $1 and id = $2 and origin->>'app' = $3", [d.ws, id.data, who.app])
      : { rows: [] };
    const r = rows[0];
    if (!r) return Response.json({ code: "not_found", why: "no such record of this app" }, { status: 404 });
    const text = typeof r.outcome === "string" ? r.outcome : r.outcome == null ? undefined : JSON.stringify(r.outcome);
    return Response.json({ id: String(r.id), state: STATE[String(r.state)] ?? "refused", ...(text ? { text: text.slice(0, 6000) } : {}) });
  });
}

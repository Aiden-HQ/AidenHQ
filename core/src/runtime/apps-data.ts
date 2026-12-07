import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { z } from "zod";
import { APP_BODY_CAP, AppRequestRefused, type AppPort, type AppResponse } from "../../launcher/protocol.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { HostRefused, identityKeys, lockRole, setRole, type LiveCall, type LoadedModule, type ModuleHost, type Vault } from "../modhost/index.ts";
import type { warehouseReader } from "../sources/index.ts";
import type { Store } from "../store/index.ts";
import { agentProbes, authorize, checkRead, METHODS } from "./app-api.ts";

// The apps platform's data host functions (phase 3b Task 9): reaching an app's own API (`app_query`, `app_api`), one-off
// scripts, the people roles of a shared app, and the warehouse read agents' SQL runs as. Like the run path (apps.ts), the
// worker names only the app and what it asks; who is calling, which app declares what and where it runs come from the
// kernel's own records.

export type AppsData = {
  ws: WorkspaceId;
  store: Store;
  vault: Vault;
  port: AppPort;
  reader: ReturnType<typeof warehouseReader>;
};

const IDENTITY_TTL_S = 300;
// Session headers outlive the 300 s identity token, so the agent never gets them.
const SESSION_HEADERS = new Set(["set-cookie", "set-cookie2"]);
const HEADER_CAP = 4096;
const SCRIPT = /^[a-z0-9][a-z0-9:_-]{0,63}$/;
// A script runs inside the tool call (the apps connection's 180 s), so its own limit sits under it.
const RUN_LIMIT_MS = 150_000;
const ROLE = /^[a-z][a-z0-9-]{1,30}$/;
const NAME = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const EMAIL = z.string().max(200).transform((e) => e.trim().toLowerCase()).pipe(z.string().regex(/^[^@\s]+@[^@\s]+$/));

const Declared = z.object({
  checks: z.object({ agent: z.array(z.string()).optional() }).optional(),
  api: z
    .object({
      callers: z.array(z.union([z.string(), z.object({ agent: z.string(), paths: z.array(z.string()) })])),
      paths: z.array(z.string()),
      member_paths: z.array(z.string()).optional(),
      reads: z.array(z.string()).optional(),
    })
    .optional(),
});

/** The token an app verifies `X-AidenHQ-Identity` with: a short-lived Ed25519 JWT naming the agent and exactly what it may do. */
export function agentToken(pem: string, app: string, agent: string, scope: { role: "admin" | "member"; methods: string[]; path?: string }, now = Date.now()): string {
  const key = createPrivateKey(pem);
  const x = createPublicKey(key).export({ format: "jwk" }).x ?? "";
  const kid = createHash("sha256").update(Buffer.from(x, "base64url")).digest("base64url").slice(0, 16);
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const iat = Math.floor(now / 1000);
  const body = `${b64({ alg: "EdDSA", kid, typ: "JWT" })}.${b64({ iss: "aidenhq-apps", aud: app, sub: `agent:${agent}`, kind: "agent", email: "", name: agent, role: scope.role, methods: scope.methods, ...(scope.path ? { path: scope.path } : {}), idp: "apps-platform", iat, exp: iat + IDENTITY_TTL_S })}`;
  return `${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`;
}

export function bindAppDataHostFns(host: ModuleHost, d: AppsData): void {
  const declared = (m: LoadedModule) => m.manifest.apps_host === true;
  const add = <S extends z.ZodType>(name: string, args: S, run: (call: LiveCall, a: z.infer<S>) => Promise<unknown>) => host.registerHostFn(name, args, (call, a) => run(call, args.parse(a)), declared);

  // The calling agent: the attempt's, or the agent a call outside an attempt was filed as; an app's own call carries the app.
  const whoOf = async (call: LiveCall): Promise<{ key: string; module: string; app?: string }> => {
    if (call.ref) {
      const row = (await d.store.pool.query("select key, module from core.agents where workspace_id = $1 and id = $2", [d.ws, call.ref.agent])).rows[0];
      if (row) return { key: String(row.key), module: String(row.module) };
    } else if (call.by) return { key: call.by.agent, module: call.by.module, ...(call.by.app !== undefined ? { app: call.by.app } : {}) };
    throw new HostRefused("this call acts for no agent");
  };
  const appOf = async (name: string) => {
    const { rows } = await d.store.pool.query(
      `select a.name, a.owner, a.decl, a.address, a.gen from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
       where a.workspace_id = $1 and a.name = $2 and a.enabled`,
      [d.ws, name],
    );
    const r = rows[0];
    if (!r) throw new HostRefused(`no enabled app ${name}`);
    const decl = Declared.parse(r.decl);
    return { name: String(r.name), owner: String(r.owner), address: typeof r.address === "string" ? r.address : null, gen: r.gen === null ? null : Number(r.gen), ...(decl.api ? { api: decl.api } : {}), ...(decl.checks ? { checks: decl.checks } : {}) };
  };
  // The app's owner, or the apps platform's own agents (the apps platform's rule for everything an app's people touch).
  const maintains = (call: LiveCall, who: { key: string; module: string; app?: string }, app: { name: string; owner: string }) => {
    if (who.app !== undefined) throw new HostRefused(`app ${who.app} acts only on itself, not through this tool`);
    return who.key === app.owner || who.module === call.module.name;
  };

  add("apps.who", z.strictObject({}), async (call) => whoOf(call));

  const Deliver = z.strictObject({ name: NAME, method: z.enum(METHODS), path: z.string().max(2000), body: z.unknown().optional(), role: z.enum(["admin", "member"]).optional() });
  // One request to the app as `agent`, signed for exactly that method and path; `hide` takes the token out of what came back.
  async function send(app: Awaited<ReturnType<typeof appOf>>, agent: string, req: { method: (typeof METHODS)[number]; path: string; body?: unknown; deadline: number }, role: "admin" | "member") {
    if (!app.address || app.gen === null) throw new HostRefused(`app ${app.name} isn't running: deploy or restart it first`);
    const request = d.port.request;
    if (!request) throw new HostRefused("this install's deploy port cannot reach an app's API");
    const base = "http://app.invalid";
    const url = new URL(base + req.path);
    if (url.origin !== base || url.pathname !== req.path.split("?")[0]) throw new HostRefused(`bad path ${req.path}`);
    identityKeys(d.vault);
    const pem = d.vault.get("identity/apps.pem");
    if (!pem) throw new HostRefused("the apps platform has no identity key");
    const token = agentToken(pem, app.name, agent, { role, methods: [req.method], path: url.pathname });
    const hide = (s: string) => s.replaceAll(token, "***");
    const headers: Record<string, string> = { "x-aidenhq-identity": token, accept: "application/json" };
    const body = req.body === undefined ? undefined : typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: AppResponse;
    try {
      res = await request(app.name, app.gen, { method: req.method, path: `${url.pathname}${url.search}`, headers, ...(body !== undefined ? { body } : {}) }, { timeoutMs: req.deadline - Date.now() });
    } catch (e) {
      if (e instanceof AppRequestRefused) throw new HostRefused(hide(`${app.name} API call not sent: ${e.message}`));
      // Not a refusal: the request may have reached the app, so its outcome is unknown.
      throw new Error(hide(`${app.name} API call failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    return { res, hide };
  }
  async function deliver(app: Awaited<ReturnType<typeof appOf>>, agent: string, req: { method: (typeof METHODS)[number]; path: string; body?: unknown; deadline: number }, role: "admin" | "member") {
    const { res, hide } = await send(app, agent, req, role);
    const out: Record<string, string | string[]> = Object.create(null);
    for (const [k, v] of Object.entries(res.headers)) {
      const key = k.toLowerCase();
      if (SESSION_HEADERS.has(key)) continue;
      const values = (Array.isArray(v) ? v : [v]).map((x) => hide(String(x))).filter((x) => x.length <= HEADER_CAP);
      if (values.length) out[key] = values.length === 1 ? (values[0] ?? "") : values;
    }
    const text = hide(res.body).slice(0, APP_BODY_CAP);
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // ignore: a body that isn't JSON stays text
    }
    return { status: res.status, headers: { ...out }, body: parsed, ...(res.cut || res.body.length >= APP_BODY_CAP ? { cut: true } : {}), ...(res.interrupted ? { interrupted: "the app stopped sending partway: the body is what arrived" } : {}) };
  }

  // `app_query`: GET under the app's `api.reads`, as a read-only identity named for the calling agent, for any agent granted it.
  add("apps.query", z.strictObject({ name: NAME, path: z.string().max(2000) }), async (call, a) => {
    const who = await whoOf(call);
    const app = await appOf(a.name);
    try {
      checkRead({ name: app.name, ...(app.api ? { api: app.api } : {}) }, a.path);
    } catch (e) {
      throw new HostRefused(e instanceof Error ? e.message : String(e));
    }
    return deliver(app, who.key, { method: "GET", path: a.path, deadline: call.deadline }, "member");
  });

  // app_check's agent probe: GET each probe path (agentProbes: from the declaration, never the caller) as the platform's own
  // `deploy-check`, never the caller, so any agent granted app_check gets a real signed answer without being one of the app's
  // api.callers. Bound to GET on that one path; only the status and whether the body was JSON come back, never the body.
  // `gen`: a candidate generation not routed yet (a deploy's checks run before the route): the launcher reaches it by generation,
  // and only while it is the one running now.
  add("apps.agent_probe", z.strictObject({ name: NAME, gen: z.number().int().positive().optional() }), async (call, a) => {
    const who = await whoOf(call);
    if (who.app !== undefined && who.app !== a.name) throw new HostRefused(`app ${who.app} looks only at itself, not at app ${a.name}`);
    let app = await appOf(a.name);
    if (a.gen !== undefined) {
      let lookup: string | undefined;
      const now = await d.port.status(a.name).catch((e: unknown) => ((lookup = `the launcher's status could not be read (${(e instanceof Error ? e.message : String(e)).slice(0, 120)})`), null));
      if (lookup !== undefined) {
        const why = lookup;
        const paths = (() => {
          try {
            return agentProbes({ name: app.name, ...(app.api ? { api: app.api } : {}), ...(app.checks ? { checks: app.checks } : {}) });
          } catch {
            // ignore: a bad declaration is refused below, as for any probe
            return [];
          }
        })();
        return { probes: paths.map((p) => ({ ...p, status: 0, json: false, error: why })) };
      }
      app = now?.gen === a.gen && now.state === "running" && now.address ? { ...app, address: now.address, gen: a.gen } : { ...app, address: null };
    }
    let probes: { path: string; declared: boolean }[];
    try {
      probes = agentProbes({ name: app.name, ...(app.api ? { api: app.api } : {}), ...(app.checks ? { checks: app.checks } : {}) });
    } catch (e) {
      throw new HostRefused(e instanceof Error ? e.message : String(e));
    }
    // `json`: null when the body was cut or broke off, so it couldn't be read whole.
    const out: { path: string; declared: boolean; status: number; json: boolean | null; error?: string }[] = [];
    for (const p of probes) {
      try {
        const { res } = await send(app, "deploy-check", { method: "GET", path: p.path, deadline: call.deadline }, "admin");
        // A partial body can only still be JSON if it is empty so far or starts like a JSON document.
        let json: boolean | null = res.cut || res.interrupted ? (/^\s*(?:[[{]|$)/.test(res.body) ? null : false) : true;
        if (json)
          try {
            JSON.parse(res.body);
          } catch {
            json = false;
          }
        out.push({ ...p, status: res.status, json });
      } catch (e) {
        out.push({ ...p, status: 0, json: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 200) });
      }
    }
    return { probes: out };
  });

  // What a refusal before anything is sent answers: the tool's own `{ refused }`, never an unknown write.
  const before = async <T>(f: () => Promise<T>): Promise<T | { refused: string }> => {
    try {
      return await f();
    } catch (e) {
      if (e instanceof HostRefused) return { refused: e.message };
      throw e;
    }
  };

  // `app_api`: the app's own API as an agent its declaration lists in `api.callers`, within its paths.
  add("apps.api", Deliver, (call, a) =>
    before(async () => {
      const who = await whoOf(call);
      const app = await appOf(a.name);
      // An app's own call (through `calls`) acts for its owner on that app alone.
      if (who.app !== undefined && who.app !== a.name) throw new HostRefused(`app ${who.app} acts only on itself, not on app ${a.name}`);
      try {
        authorize({ name: app.name, ...(app.api ? { api: app.api } : {}) }, who.key, a.path, a.method, a.role ?? "admin");
      } catch (e) {
        throw new HostRefused(e instanceof Error ? e.message : String(e));
      }
      return deliver(app, who.key, { method: a.method, path: a.path, deadline: call.deadline, ...(a.body !== undefined ? { body: a.body } : {}) }, a.role ?? "admin");
    }),
  );

  // `app_run_request`: `npm run <script>` once in the running app, by its owner alone (never a platform agent, never an app).
  add("apps.exec", z.strictObject({ name: NAME, script: z.string() }), (call, a) => before(async () => {
    const who = await whoOf(call);
    const app = await appOf(a.name);
    if (who.app !== undefined || who.key !== app.owner) throw new HostRefused(`only ${app.name}'s owner (${app.owner}) can run commands in it`);
    if (!SCRIPT.test(a.script)) throw new HostRefused(`bad script name "${a.script}" (lowercase letters, digits, ':', '_', '-')`);
    const run = d.port.run;
    if (!run) throw new HostRefused("this install's deploy port cannot run commands inside an app yet");
    const s = await d.port.status(app.name);
    if (s?.state !== "running") throw new HostRefused(`app ${app.name} isn't running: deploy or restart it first`);
    return run(app.name, s.gen, a.script, RUN_LIMIT_MS);
  }));

  // The people roles of a shared app (core.app_roles, core.app_access: the gate reads them).
  // Admin now: the workspace owner, or an explicit app admin, and in either case an account that is not disabled (the gate
  // refuses a disabled account everywhere, so an outstanding request of one authorises nothing).
  const adminNow = async (q: { query: Store["pool"]["query"] }, name: string, email: string): Promise<boolean> => {
    const { rows } = await q.query(
      `select exists (select 1 from core.users where workspace_id = $1 and lower(email) = $2 and disabled_at is not null) as disabled,
              exists (select 1 from core.users where workspace_id = $1 and lower(email) = $2 and role = 'owner' and disabled_at is null) as owner,
              exists (select 1 from core.app_roles where workspace_id = $1 and app = $3 and email = $2 and role = 'admin') as admin`,
      [d.ws, email, name],
    );
    const r = rows[0];
    return r?.disabled !== true && (r?.owner === true || r?.admin === true);
  };
  const shared = async (call: LiveCall, name: string) => {
    const who = await whoOf(call);
    const app = await appOf(name);
    if (!maintains(call, who, app)) throw new HostRefused(`only ${app.owner} (its owner) or the apps platform's own agents handle ${name}'s people roles`);
    const { rows } = await d.store.pool.query("select host, default_role from core.app_access where workspace_id = $1 and app = $2", [d.ws, name]);
    if (!rows[0]?.host) throw new HostRefused(`${name} isn't a shared app: it has no people roles`);
    return { who, app, host: String(rows[0].host), defaultRole: String(rows[0].default_role) };
  };
  add("apps.roles", z.strictObject({ name: NAME }), async (call, a) => {
    const s = await shared(call, a.name);
    const { rows } = await d.store.pool.query("select email, role from core.app_roles where workspace_id = $1 and app = $2 order by email", [d.ws, a.name]);
    return { app: a.name, host: s.host, default_role: s.defaultRole, roles: rows.map((r) => ({ email: String(r.email), role: String(r.role) })) };
  });
  // The one check that matters: the request's requester is an admin of the app now. The worker names the requester from its
  // own record of the request; the platform's rule is then applied here, to the live roles.
  add("apps.role_set", z.strictObject({ name: NAME, requester: EMAIL, email: EMAIL, role: z.string().regex(ROLE).nullable(), request: z.string().max(40).optional() }), async (call, a) => {
    const s = await shared(call, a.name);
    // The admin check and the write are one transaction, the requester's rows share-locked: a role revoked or an account disabled
    // meanwhile waits for this to finish, and no change lands on a request whose requester stopped being an admin.
    return d.store.tx(async (tx) => {
      // The Access page's order first: both people's locks, sorted, before any row lock.
      for (const person of [...new Set([a.requester, a.email])].sort()) await lockRole(tx, d.ws, a.name, person);
      await tx.query("select 1 from core.app_roles where workspace_id = $1 and app = $2 and email = $3 for share", [d.ws, a.name, a.requester]);
      await tx.query("select 1 from core.users where workspace_id = $1 and lower(email) = $2 for share", [d.ws, a.requester]);
      if (!(await adminNow(tx, a.name, a.requester))) throw new HostRefused(`${a.requester} is not an admin of ${a.name} now: the request cannot change anyone's role`);
      const was = await setRole(tx, d.ws, a.name, a.email, a.role, `agent:${s.who.key}`, { by: a.requester, ...(a.request ? { request: a.request } : {}) });
      return { app: a.name, email: a.email, role: a.role, was, agent: s.who.key };
    });
  });

  // The warehouse read: one statement as the agents' reader login (the views granted to agents, nothing else).
  add("warehouse.read", z.strictObject({ sql: z.string().min(1).max(100_000), params: z.array(z.unknown()).max(20).default([]), search_path: z.array(z.string()).max(4).optional() }), async (call, a) => {
    const rows = await d.reader.query(a.sql, a.params, { timeoutMs: Math.min(15_000, Math.max(1, call.deadline - Date.now())), ...(a.search_path ? { searchPath: a.search_path } : {}) });
    return { rows };
  });
}


import { z } from "zod";
import { randomBytes } from "node:crypto";
import { APP_BODY_CAP, APP_REQUEST_MAX, type AppRequest, AppRequestRefused, type AppPort, AppResponse } from "../../launcher/protocol.ts";
import type { AttemptRef, WorkspaceId } from "../kinds/index.ts";
import { accessView, GATE_HEADER, HostRefused, knownRoles, setRole, type LiveCall, type LoadedModule, type ModuleHost, type Vault } from "../modhost/index.ts";
import type { warehouseReader } from "../sources/index.ts";
import { lockAppRole, type Store } from "../store/index.ts";
import { agentProbes, authorize, checkRead, METHODS } from "./app-api.ts";
import { appGone, firstDeployPending } from "./app-gone.ts";
import { errText } from "../kinds/index.ts";

// The apps platform's data host functions (phase 3b Task 9): reaching an app's own API (`app_query`, `app_api`), one-off
// scripts, the people roles of a shared app, and the warehouse read agents' SQL runs as. Like the run path (apps.ts), the
// worker names only the app and what it asks; who is calling, which app declares what and where it runs come from the
// kernel's own records.

export type AppsData = {
  ws: WorkspaceId;
  store: Store;
  vault: Vault;
  port: AppPort;
  // The gate's pass door: the one way the kernel's own requests reach an app.
  door: AppDoor;
  reader: ReturnType<typeof warehouseReader>;
  /** Writes and removes a bounded export file in the calling attempt's own workspace; absent when no launcher runs. */
  workspace?: WorkspaceFiles;
  /** Rechecks the caller's authority before and after the export file is written. */
  exportAuthority: ExportAuthority;
  /** How long one call waits for a run before it answers with the run's handle (tests shorten it). */
  runWaitMs?: number;
};

/** Who the kernel's request is for at the app: an agent, its role, and the methods (and for one API call, the path) it may use. */
type As = { agent: string; role: "admin" | "member"; methods: string[]; path?: string };
/**
 * One request to one app, as one agent, through the gate's pass door (`POST /v1/request`): the gate signs the agent's token and
 * sends the request to `address`, and answers with the launcher's request envelope, the token scrubbed from it. Refused before
 * sending (AppRequestRefused: the app never saw it), or any other failure (the outcome is unknown).
 */
export type AppDoor = (app: string, address: string, as: As, request: AppRequest, o: { timeoutMs: number }) => Promise<AppResponse>;
export function gateDoor(o: { url: string; secret(): string }): AppDoor {
  const base = o.url.replace(/\/$/, "");
  return async (app, address, as, request, { timeoutMs }) => {
    if (timeoutMs <= 0) throw new AppRequestRefused("the call's time ran out before it was sent");
    const body = JSON.stringify({ app, address, as, request, timeoutMs: Math.min(Math.ceil(timeoutMs), 10 * 60_000) });
    if (Buffer.byteLength(body) > APP_REQUEST_MAX) throw new AppRequestRefused(`the request is over ${APP_REQUEST_MAX} bytes`);
    // The gate's own deadline is the call's; this one only outlasts it, so the gate's answer (with what it knows) comes first.
    const r = await fetch(`${base}/v1/request`, { method: "POST", body, headers: { [GATE_HEADER]: o.secret(), "content-type": "application/json" }, signal: AbortSignal.timeout(timeoutMs + 5_000) });
    if ([400, 404, 409, 413].includes(r.status)) throw new AppRequestRefused(`the gate didn't send it (${r.status}): ${(await r.text()).slice(0, 500)}`);
    if (!r.ok) throw new Error(`the gate's request to ${app} failed (${r.status}): ${(await r.text()).slice(0, 500)}`);
    return AppResponse.parse(await r.json());
  };
}

/** The one channel from a module into an attempt's workspace: a name the kernel made and bytes the kernel bounded. */
export type WorkspaceFiles = {
  write(box: { sandbox: string; gen: number }, name: string, data: Uint8Array<ArrayBuffer>): Promise<{ file: string; bytes: number }>;
  remove(box: { sandbox: string; gen: number }, name: string): Promise<void>;
};

/**
 * A write's authority is checked again after the read that gathered it and once more after the file exists: a revocation that
 * raced the read withholds the file, one that lands during the write refuses the result, and no connection or row lock is held
 * across the launcher call.
 */
export type ExportAuthority = (ref: AttemptRef, write: () => Promise<void>) => Promise<{ ok: true } | { refused: string }>;

// Session headers outlive the 300 s identity token, so the agent never gets them.
const SESSION_HEADERS = new Set(["set-cookie", "set-cookie2"]);
const HEADER_CAP = 4096;
const SCRIPT = /^[a-z0-9][a-z0-9:_-]{0,63}$/;
// A script may run up to 10 minutes (legacy's limit), but one tool call lasts at most 300 s (the manifest's `timeout_s` cap): a call waits
// RUN_WAIT_MS for the run, then answers `running` with the run's handle, and `app_run_result` with that handle waits again.
const RUN_LIMIT_MS = 600_000;
const RUN_WAIT_MS = 240_000;
// A finished run's result stays readable this long.
const RUN_KEEP_MS = 3_600_000;
const ROLE = /^[a-z][a-z0-9-]{1,30}$/;
const NAME = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const EMAIL = z.string().max(200).transform((e) => e.trim().toLowerCase()).pipe(z.string().regex(/^[^@\s]+@[^@\s]+$/));

const Declared = z.object({
  repo: z.string().optional(),
  own_repo: z.string().optional(),
  stateful: z.boolean().optional(),
  auto_deploy: z.boolean().optional(),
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

export function bindAppDataHostFns(host: ModuleHost, d: AppsData): void {
  const declared = (m: LoadedModule) => m.manifest.powers?.includes("apps_host") === true;
  const add = <S extends z.ZodType>(name: string, args: S, run: (call: LiveCall, a: z.infer<S>) => Promise<unknown>) => host.registerHostFn(name, args, (call, a) => run(call, args.parse(a)), declared);

  // The calling agent: the attempt's, or the agent a call outside an attempt was filed as; an app's own call carries the app.
  const whoOf = async (call: LiveCall): Promise<{ key: string; module: string; app?: string }> => {
    if (call.ref) {
      const row = (await d.store.pool.query("select key, module from core.agents where workspace_id = $1 and id = $2", [d.ws, call.ref.agent])).rows[0];
      if (row) return { key: String(row.key), module: String(row.module) };
    } else if (call.by) return { key: call.by.agent, module: call.by.module, ...(call.by.app !== undefined ? { app: call.by.app } : {}) };
    throw new HostRefused("this call acts for no agent");
  };
  const appOf = async (name: string, who: { app?: string }, tried = false) => {
    const { rows } = await d.store.pool.query(
      `select a.name, a.owner, a.decl, a.address, a.gen from core.apps a join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
       where a.workspace_id = $1 and a.name = $2 and a.enabled`,
      [d.ws, name],
    );
    const r = rows[0];
    if (!r) throw new HostRefused(await appGone(d.store, d.ws, name, () => who.app === undefined || who.app === name));
    const decl = Declared.parse(r.decl);
    return { name: String(r.name), owner: String(r.owner), address: typeof r.address === "string" ? r.address : null, gen: r.gen === null ? null : Number(r.gen), pending: firstDeployPending(decl, tried), ...(decl.api ? { api: decl.api } : {}), ...(decl.checks ? { checks: decl.checks } : {}) };
  };
  // The app's owner, or the apps platform's own agents (the apps platform's rule for everything an app's people touch).
  const maintains = (call: LiveCall, who: { key: string; module: string; app?: string }, app: { name: string; owner: string }) => {
    if (who.app !== undefined) throw new HostRefused(`app ${who.app} acts only on itself, not through this tool`);
    return who.key === app.owner || who.module === call.module.name;
  };

  add("apps.who", z.strictObject({}), async (call) => whoOf(call));

  // `tried`: the module's deploy history holds a deploy of the app (what its first-deploy answer must tell apart).
  const Deliver = z.strictObject({ tried: z.boolean().optional(), name: NAME, method: z.enum(METHODS), path: z.string().max(2000), body: z.unknown().optional(), role: z.enum(["admin", "member"]).optional() });
  // One request to the app as `agent`, its token (the gate's) for exactly that method and path and scrubbed from the answer.
  async function send(app: Awaited<ReturnType<typeof appOf>>, agent: string, req: { method: (typeof METHODS)[number]; path: string; body?: unknown; deadline: number }, role: "admin" | "member") {
    if (app.gen === null) throw new HostRefused(`app ${app.name} ${app.pending}`);
    if (!app.address) throw new HostRefused(`app ${app.name} isn't running: deploy or restart it first`);
    const base = "http://app.invalid";
    const url = new URL(base + req.path);
    if (url.origin !== base || url.pathname !== req.path.split("?")[0]) throw new HostRefused(`bad path ${req.path}`);
    const headers: Record<string, string> = { accept: "application/json" };
    const body = req.body === undefined ? undefined : typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: AppResponse;
    try {
      // The generation as the launcher runs it now: its address, read right before the send (the gate sends to it as given).
      const now = await d.port.status(app.name);
      if (!now || now.gen !== app.gen || now.state !== "running" || !now.address) throw new AppRequestRefused(`generation ${app.gen} isn't running`);
      res = await d.door(app.name, now.address, { agent, role, methods: [req.method], path: url.pathname }, { method: req.method, path: `${url.pathname}${url.search}`, headers, ...(body !== undefined ? { body } : {}) }, { timeoutMs: req.deadline - Date.now() });
    } catch (e) {
      if (e instanceof AppRequestRefused) throw new HostRefused(`${app.name} API call not sent: ${e.message}`);
      // Not a refusal: the request may have reached the app, so its outcome is unknown.
      throw new Error(`${app.name} API call failed: ${errText(e)}`);
    }
    return { res };
  }
  async function deliver(app: Awaited<ReturnType<typeof appOf>>, agent: string, req: { method: (typeof METHODS)[number]; path: string; body?: unknown; deadline: number }, role: "admin" | "member") {
    const { res } = await send(app, agent, req, role);
    const out: Record<string, string | string[]> = Object.create(null);
    for (const [k, v] of Object.entries(res.headers)) {
      const key = k.toLowerCase();
      if (SESSION_HEADERS.has(key)) continue;
      const values = (Array.isArray(v) ? v : [v]).map(String).filter((x) => x.length <= HEADER_CAP);
      if (values.length) out[key] = values.length === 1 ? (values[0] ?? "") : values;
    }
    const text = res.body.slice(0, APP_BODY_CAP);
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // ignore: a body that isn't JSON stays text
    }
    return { status: res.status, headers: { ...out }, body: parsed, ...(res.cut || res.body.length >= APP_BODY_CAP ? { cut: true } : {}), ...(res.interrupted ? { interrupted: "the app stopped sending partway: the body is what arrived" } : {}) };
  }

  // `app_query`: GET under the app's `api.reads`, as a read-only identity named for the calling agent, for any agent granted it.
  add("apps.query", z.strictObject({ tried: z.boolean().optional(), name: NAME, path: z.string().max(2000) }), async (call, a) => {
    const who = await whoOf(call);
    const app = await appOf(a.name, who, a.tried);
    try {
      checkRead({ name: app.name, ...(app.api ? { api: app.api } : {}) }, a.path);
    } catch (e) {
      throw new HostRefused(errText(e));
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
    let app = await appOf(a.name, who);
    if (a.gen !== undefined) {
      let lookup: string | undefined;
      const now = await d.port.status(a.name).catch((e: unknown) => ((lookup = `the launcher's status could not be read (${errText(e).slice(0, 120)})`), null));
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
      throw new HostRefused(errText(e));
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
        out.push({ ...p, status: 0, json: false, error: errText(e).slice(0, 200) });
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
      const app = await appOf(a.name, who, a.tried);
      // An app's own call (through `calls`) acts for its owner on that app alone.
      if (who.app !== undefined && who.app !== a.name) throw new HostRefused(`app ${who.app} acts only on itself, not on app ${a.name}`);
      try {
        authorize({ name: app.name, ...(app.api ? { api: app.api } : {}) }, who.key, a.path, a.method, a.role ?? "admin");
      } catch (e) {
        throw new HostRefused(errText(e));
      }
      return deliver(app, who.key, { method: a.method, path: a.path, deadline: call.deadline, ...(a.body !== undefined ? { body: a.body } : {}) }, a.role ?? "admin");
    }),
  );

  // `app_run_request`: `npm run <script>` once in the running app, by its owner alone (never a platform agent, never an app). It runs up
  // to RUN_LIMIT_MS; past one call's wait the answer is `{ running: true, handle }`, and `apps.exec_result` (`app_run_result`) waits on that handle.
  type Outcome = { exitCode: number | null; timedOut: boolean; output: string };
  type Run = { app: string; owner: string; script: string; startedAt: string; outcome?: Outcome; failed?: { error: unknown }; ended: Promise<void> };
  const runs = new Map<string, Run>();
  const waitMs = d.runWaitMs ?? RUN_WAIT_MS;
  const answer = async (id: string, r: Run) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([r.ended.then(() => true), new Promise<false>((res) => { timer = setTimeout(() => res(false), waitMs); timer.unref?.(); })]);
    clearTimeout(timer);
    if (!waited) return { running: true, handle: id, app: r.app, script: r.script, started_at: r.startedAt };
    // A launcher that dropped its reply after the script started leaves the outcome unknown: the error is the call's own.
    if (r.failed !== undefined) throw r.failed.error;
    return r.outcome!;
  };
  add("apps.exec", z.strictObject({ name: NAME, script: z.string(), gen: z.number().int().positive() }), (call, a) => before(async () => {
    const who = await whoOf(call);
    const app = await appOf(a.name, who);
    if (who.app !== undefined || who.key !== app.owner) throw new HostRefused(`only ${app.name}'s owner (${app.owner}) can run commands in it`);
    if (!SCRIPT.test(a.script)) throw new HostRefused(`bad script name "${a.script}" (lowercase letters, digits, ':', '_', '-')`);
    const run = d.port.run;
    if (!run) throw new HostRefused("this install's deploy port cannot run commands inside an app yet");
    const s = await d.port.status(app.name);
    if (s?.state !== "running") throw new HostRefused(`app ${app.name} isn't running: deploy or restart it first`);
    // The request (and the review of it) named a generation: another one runs its own code under the same script name.
    if (s.gen !== a.gen) throw new HostRefused(`${app.name} runs generation ${s.gen} now, not ${a.gen} which the request named: it was redeployed since; ask again with the running generation`);
    const id = `run_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const r: Run = { app: app.name, owner: app.owner, script: a.script, startedAt: new Date().toISOString(), ended: Promise.resolve() };
    r.ended = run(app.name, s.gen, a.script, RUN_LIMIT_MS).then(
      (o) => { r.outcome = o; },
      (e: unknown) => { r.failed = { error: e }; },
    ).finally(() => { setTimeout(() => runs.delete(id), RUN_KEEP_MS).unref?.(); });
    runs.set(id, r);
    return answer(id, r);
  }));
  // `app_run_result`: the run's result when it has finished, else (after one call's wait) `running` again. A run is lost when the kernel restarts.
  add("apps.exec_result", z.strictObject({ name: NAME, handle: z.string().regex(/^run_[0-9a-f]{16}$/) }), (call, a) => before(async () => {
    const who = await whoOf(call);
    const app = await appOf(a.name, who);
    if (who.app !== undefined || who.key !== app.owner) throw new HostRefused(`only ${app.name}'s owner (${app.owner}) can read a command's result in it`);
    const r = runs.get(a.handle);
    if (!r || r.app !== app.name) throw new HostRefused(`no run ${a.handle} of ${app.name} is known (the kernel restarted since, or it ended over an hour ago): check the app's logs and state before running it again`);
    return answer(a.handle, r);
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
    const app = await appOf(name, who);
    if (!maintains(call, who, app)) throw new HostRefused(`only ${app.owner} (its owner) or the apps platform's own agents handle ${name}'s people roles`);
    const { rows } = await d.store.pool.query("select host, default_role from core.app_access where workspace_id = $1 and app = $2", [d.ws, name]);
    if (!rows[0]?.host) throw new HostRefused(`${name} isn't a shared app: it has no people roles`);
    return { who, app, host: String(rows[0].host), defaultRole: String(rows[0].default_role) };
  };
  add("apps.roles", z.strictObject({ name: NAME }), async (call, a) => {
    const s = await shared(call, a.name);
    const v = await accessView(d.store.pool, d.ws, a.name, s.host);
    // `roles` are the role definitions (core blocked, member, admin, the roles the app declares in its module's `apps:` entry (`roles:`), and any other role already in use, with meanings).
    return { app: a.name, host: s.host, default_role: v.default, roles: v.roles, assignments: v.assignments.map((r) => ({ email: r.email, role: r.role })) };
  });
  // Whether an enabled app exists and where it is shared (its host), for a tool that files something about an app for a caller who need not maintain it.
  add("apps.sharing", z.strictObject({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/) }), async (_call, a) => {
    const { rows } = await d.store.pool.query(
      "select c.host from core.apps p left join core.app_access c on c.workspace_id = p.workspace_id and c.app = p.name where p.workspace_id = $1 and p.name = $2 and p.enabled",
      [d.ws, a.name],
    );
    return rows[0] ? { host: typeof rows[0].host === "string" ? rows[0].host : null } : null;
  });
  // The one check that matters: the request's requester is an admin of the app now. The worker names the requester from its
  // own record of the request; the platform's rule is then applied here, to the live roles.
  add("apps.role_set", z.strictObject({ name: NAME, requester: EMAIL, email: EMAIL, role: z.string().regex(ROLE).nullable(), request: z.string().max(40).optional() }), async (call, a) => {
    const s = await shared(call, a.name);
    // The admin check and the write are one transaction, the requester's rows share-locked: a role revoked or an account disabled
    // meanwhile waits for this to finish, and no change lands on a request whose requester stopped being an admin.
    return d.store.tx(async (tx) => {
      // The Access page's order first: both people's locks, sorted, before any row lock.
      for (const person of [...new Set([a.requester, a.email])].sort()) await lockAppRole(tx, d.ws, a.name, person);
      await tx.query("select 1 from core.app_roles where workspace_id = $1 and app = $2 and email = $3 for share", [d.ws, a.name, a.requester]);
      await tx.query("select 1 from core.users where workspace_id = $1 and lower(email) = $2 for share", [d.ws, a.requester]);
      if (!(await adminNow(tx, a.name, a.requester))) throw new HostRefused(`${a.requester} is not an admin of ${a.name} now: the request cannot change anyone's role`);
      if (a.role !== null && !(await knownRoles(tx, d.ws, a.name)).includes(a.role)) throw new HostRefused(`${a.name} has no role ${a.role}: its roles are ${(await knownRoles(tx, d.ws, a.name)).join(", ")}`);
      const was = await setRole(tx, d.ws, a.name, a.email, a.role, `agent:${s.who.key}`, { by: a.requester, ...(a.request ? { request: a.request } : {}) });
      return { app: a.name, email: a.email, role: a.role, was, agent: s.who.key };
    });
  });

  // The warehouse read: one statement as the agents' reader login (the views granted to agents, nothing else).
  add("warehouse.read", z.strictObject({ sql: z.string().min(1).max(100_000), params: z.array(z.unknown()).max(20).default([]), search_path: z.array(z.string()).max(4).optional() }), async (call, a) => {
    const rows = await d.reader.query(a.sql, a.params, { timeoutMs: Math.min(15_000, Math.max(1, call.deadline - Date.now())), ...(a.search_path ? { searchPath: a.search_path } : {}) });
    return { rows };
  });

  // A bulk export's file: the calling attempt's own workspace, never a path or box the module names. The kernel checks the box
  // against its own record of the attempt, reads with the same agent reader as `warehouse.read`, bounds the batch again, and
  // writes only the JSON Lines it counted, so the returned file and last seq always agree.
  const EXPORT = { rows: 20_000, bytes: 32 * 1024 * 1024, file: 32 * 1024 * 1024 };
  const Exported = z.object({ n: z.union([z.string(), z.number()]), r: z.string().nullable() });
  add("apps.workspace_export", z.strictObject({ sql: z.string().min(1).max(100_000), params: z.array(z.unknown()).max(20).default([]), rows: z.number().int().min(1).max(EXPORT.rows), bytes: z.number().int().min(1).max(EXPORT.bytes) }), async (call, a) => {
    const ref = call.ref, box = ref?.box;
    if (!ref || !box) throw new HostRefused("an export writes into the calling agent attempt's own workspace, and this call has none: use source_new");
    if (!d.workspace) throw new HostRefused("this install runs no launcher, so an export has no workspace to write");
    // The box is the kernel's record, never the module's word: same agent, same task, at the generation that holds this call.
    const { rows } = await d.store.pool.query("select volume, agent_id::text as agent_id, task_id::text as task_id, kind, state from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3", [d.ws, box.sandbox, box.gen]);
    const s = rows[0];
    if (!s || s.agent_id !== ref.agent || s.task_id !== ref.task || s.kind !== "session" || !["launching", "running"].includes(String(s.state)) || typeof s.volume !== "string" || !/^ws-[0-9a-f]{12}$/.test(s.volume)) {
      throw new HostRefused("this call's own attempt is not running with a workspace: use source_new");
    }
    const raw = await d.reader.query(a.sql, a.params, { timeoutMs: Math.min(15_000, Math.max(1, call.deadline - Date.now())), rows: a.rows + 1 });
    const lines: string[] = [];
    let bytes = 0, first: number | null = null, last: number | null = null;
    for (const row of raw) {
      if (lines.length >= a.rows) break;
      const x = Exported.safeParse(row);
      if (!x.success) throw new HostRefused("an export needs rows of {n, r}");
      // `r` null is the query's own byte cap ending the batch at a row boundary.
      if (x.data.r === null) break;
      // A row over the file bound is marked, never truncated: refuse the batch, name the row and how to get past it.
      if (x.data.r.startsWith('{"_export_oversize_seq"')) {
        throw new HostRefused(`row ${String(x.data.n)} is larger than a 32 MB export file, so it cannot be written whole: read it with source_new and ack its cursor, then export again; nothing was written or advanced`);
      }
      const size = Buffer.byteLength(x.data.r) + 1;
      // The first row always goes (a batch must make progress); the rest while they stay within the byte bound.
      if (lines.length && bytes + size > a.bytes) break;
      const n = Number(x.data.n);
      if (!Number.isSafeInteger(n)) break;
      lines.push(x.data.r);
      bytes += size;
      first ??= n;
      last = n;
    }
    if (!lines.length) return { file: null, rows: 0, first_seq: null, last_seq: null, bytes: 0 };
    const data = new TextEncoder().encode(`${lines.join("\n")}\n`);
    if (data.length > EXPORT.file) throw new HostRefused(`this batch is ${data.length} bytes, larger than a 32 MB export file: read it with source_new and ack its cursor, then export again; nothing was written or advanced`);
    const workspace = d.workspace;
    const name = `source-export-${randomBytes(6).toString("hex")}.jsonl`;
    let out: { file: string; bytes: number } | undefined;
    const checked = await d.exportAuthority(ref, async () => {
      out = await workspace.write(box, name, data);
    });
    if ("refused" in checked) {
      // A grant revoked during the write leaves no file behind: the refused caller keeps none of the rows it asked for.
      try {
        await workspace.remove(box, name);
      } catch (e) {
        throw new HostRefused(`${checked.refused}; the written file could not be removed: ${errText(e)}`);
      }
      throw new HostRefused(checked.refused);
    }
    if (!out) throw new HostRefused("the export file was not written");
    return { file: out.file, rows: lines.length, first_seq: first, last_seq: last, bytes: data.length };
  });
}


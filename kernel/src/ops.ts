// The platform's kill switch and offboarding (hosted: spec §3; self-hosted installs without an `ops_key` never serve it). Four
// routes on the admin listener, each behind `Authorization: Bearer <ops_key>` (constant-time; a missing or empty key refuses), each
// audited (an `ops_audit` row and an `ops.audit` event):
//   POST /v1/ops/pause {agent?}    an agent: its Paperclip lifecycle hold and a stop for its running jobs. No agent: the instance
//                                  pause (persisted: it holds across a restart): admission refuses, every running job is stopped,
//                                  every active routine is paused, and the runtime scales its module and app workloads to 0.
//                                  Volumes are kept. The core (kernel, Paperclip, board, gate) stays up so these routes answer.
//   POST /v1/ops/resume {agent?}   undoes exactly what that pause recorded: a hold or routine someone else made stays theirs.
//   POST /v1/ops/revoke-all        offboarding: persisted `offboarded` (implies the pause; nothing signs in or calls the gateway
//                                  again), every board session and MCP grant ends, every connection's own disconnect is called
//                                  (the services a pause scaled to 0 that those disconnects need are started for it, then stopped again);
//                                  answers each step, and lists the modules with no disconnect (their vendor-side revoke is the
//                                  platform's runbook). Re-runnable.
//   GET  /v1/ops/agents            per agent: status, running jobs, today's jobs and errors, spend: counts and dollars, no task text.
// Any other method on a route answers 405; the key is the `Bearer ` credential, nothing else.
// The runtime (compose here, Kubernetes hosted) is the one seam: `RuntimeOps` stops and restores workloads.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { readBody, safeEqual, sendJson } from "./http.ts";
import { agentPaused } from "../sdk/src/agent-paused.ts";
import type { Api } from "./channels.ts";
import { opsEvent } from "./ops-events.ts";

/** A workload pause changed, so a resume restores exactly it. */
export type Workload = { kind: "deployment" | "cronjob"; name: string; replicas?: number; /** The module it belongs to (its label), so an offboarding starts only the services of a connection still to disconnect. */ module?: string };
/** Where the platform's pause reaches the runtime. Self-hosted compose has no module workloads to scale (its pause is jobs, routines and admission); the Kubernetes runtime scales Deployments and suspends CronJobs. */
export interface RuntimeOps {
  /** Scales every kernel-owned module and app Deployment to 0 and suspends their CronJobs; returns what it changed (nothing already at 0). Idempotent. */
  stopWorkloads(): Promise<Workload[]>;
  /** Restores exactly `changed`. `ready`: also waits (bounded) until the services answer, for a caller that is about to call one. */
  startWorkloads(changed: Workload[], opts?: { ready?: boolean }): Promise<void>;
}
export const composeRuntime: RuntimeOps = { stopWorkloads: async () => [], startWorkloads: async () => {} };

/** The routes this serves on the admin listener, for the contract lock (scripts/lean/contract-lock.ts). */
export const OPS_ROUTES = [
  { method: "POST", path: "/v1/ops/pause", auth: "ops-key" },
  { method: "POST", path: "/v1/ops/resume", auth: "ops-key" },
  { method: "POST", path: "/v1/ops/revoke-all", auth: "ops-key" },
  { method: "GET", path: "/v1/ops/agents", auth: "ops-key" },
] as const;

type Record_ = { at: string; routines: Record<string, string[]>; workloads: Workload[] };
const METHOD = { pause: "POST", resume: "POST", "revoke-all": "POST", agents: "GET" } as const;
const WARM_TRIES = 6;
const refuse = (status: number, message: string) => Object.assign(new Error(message), { status });
const AGENT = /^[\w-]{1,100}$/;

export function createOps(d: {
  db: DatabaseSync;
  /** The ops key; empty means the routes are off. */
  key: () => string;
  /** The control plane as the owner (agents, routines). */
  owner: Api;
  /** Every admitted or running job's id, and one agent's. */
  live: (agent?: string) => string[];
  stop: (job: string) => unknown;
  runtime: RuntimeOps;
  /** Ends every session and grant and disables every account; absent when accounts are off. */
  accounts?: { revokeEverything(): unknown };
  /** The modules that sign in to something (compiled `signin`), and a call to one's /auth/disconnect (200 when it ended the sign-in). */
  signins: () => string[];
  disconnect: (module: string) => Promise<{ status: number }>;
  /** The wait between tries of a disconnect to a service just started (default 5 s). */
  warmupMs?: number;
  /** The granted agents (grants table keys) and each one's name. */
  agents: () => { id: string; name: string }[];
  /** The owner's day (YYYY-MM-DD) and month (YYYY-MM) now, as the gateway's ledger keys them, and when that day began (ms). */
  today: () => { day: string; month: string; start: number };
  log?: (msg: string, f?: Record<string, unknown>) => void;
}) {
  const log = d.log ?? (() => {});
  const { db } = d;
  db.exec(`CREATE TABLE IF NOT EXISTS ops_state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ops_pauses (target TEXT PRIMARY KEY, at TEXT NOT NULL, owned INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS ops_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, route TEXT NOT NULL, agent TEXT, result TEXT NOT NULL)`);
  const get = (k: string) => (db.prepare("SELECT v FROM ops_state WHERE k = ?").get(k) as { v: string } | undefined)?.v;
  const set = (k: string, v: string) => void db.prepare("INSERT OR REPLACE INTO ops_state (k, v) VALUES (?, ?)").run(k, v);
  const drop = (k: string) => void db.prepare("DELETE FROM ops_state WHERE k = ?").run(k);
  const record = (): Record_ | undefined => { const v = get("pause"); return v ? (JSON.parse(v) as Record_) : undefined; };
  let chain: Promise<unknown> = Promise.resolve();
  /** One platform action at a time: two pauses or a pause and a resume never interleave. */
  // ignore: the lock's tail ignores a failed step; its own caller gets the error
  const serial = <T>(f: () => Promise<T>): Promise<T> => { const p = chain.then(f, f); chain = p.catch(() => {}); return p; };

  const paused = () => get("paused") === "1";
  const offboarded = () => get("offboarded") === "1";
  const agentHeld = (agent: string) => Boolean(db.prepare("SELECT 1 FROM ops_pauses WHERE target = ?").get(`agent:${agent}`));

  async function agentState(id: string) {
    const r = await d.owner("GET", `/api/agents/${encodeURIComponent(id)}`);
    if (r.status === 404) throw refuse(404, `no agent ${id}`);
    if (r.status !== 200) throw refuse(502, `the control plane answered ${r.status} reading agent ${id}`);
    return r.json as { id: string; status: string; lifecycleHolds?: string[] };
  }

  async function pauseAgent(id: string) {
    if (!AGENT.test(id)) throw refuse(400, "agent is an agent id");
    const a = await agentState(id);
    // The platform's pause is always recorded (admission refuses the agent until the platform resumes it), but it owns the Paperclip
    // hold only when this call made it: a hold someone else made stays theirs, and resume never releases it.
    let owned = 0;
    if (!agentPaused(a)) {
      const u = await d.owner("POST", `/api/agents/${encodeURIComponent(id)}/pause`, {});
      if (u.status !== 200) throw refuse(502, `the control plane answered ${u.status} pausing agent ${id}`);
      owned = 1;
    }
    db.prepare("INSERT OR REPLACE INTO ops_pauses (target, at, owned) VALUES (?, ?, COALESCE((SELECT MAX(owned) FROM ops_pauses WHERE target = ?), ?))").run(`agent:${id}`, new Date().toISOString(), `agent:${id}`, owned);
    const jobs = d.live(id);
    for (const j of jobs) d.stop(j);
    return { paused: true, jobs_stopped: jobs.length };
  }

  async function resumeAgent(id: string) {
    if (!AGENT.test(id)) throw refuse(400, "agent is an agent id");
    if (!agentHeld(id)) return { resumed: false, why: "not paused by the platform" };
    const owned = (db.prepare("SELECT owned FROM ops_pauses WHERE target = ?").get(`agent:${id}`) as { owned: number }).owned === 1;
    if (owned) {
      const u = await d.owner("POST", `/api/agents/${encodeURIComponent(id)}/resume`, {});
      if (u.status !== 200 && u.status !== 404) throw refuse(502, `the control plane answered ${u.status} resuming agent ${id}`);
    }
    db.prepare("DELETE FROM ops_pauses WHERE target = ?").run(`agent:${id}`);
    return { resumed: true, ...(owned ? {} : { hold_left: "another's Paperclip hold stays" }) };
  }

  async function pauseInstance(workloads = true) {
    set("paused", "1");
    const rec: Record_ = record() ?? { at: new Date().toISOString(), routines: {}, workloads: [] };
    set("pause", JSON.stringify(rec));
    const jobs = d.live();
    for (const j of jobs) d.stop(j);
    // Every active routine, however it came to be (an apply while paused may add some): the record keeps the ones this pause made.
    const companies = await d.owner("GET", "/api/companies");
    if (companies.status !== 200) throw refuse(502, `the control plane answered ${companies.status} listing companies`);
    for (const c of companies.json as { id: string }[]) {
      const routines = await d.owner("GET", `/api/companies/${c.id}/routines`);
      if (routines.status !== 200) throw refuse(502, `the control plane answered ${routines.status} listing routines`);
      for (const r of (routines.json as { id: string; status: string }[]).filter((x) => x.status === "active")) {
        const u = await d.owner("PATCH", `/api/routines/${r.id}`, { status: "paused" });
        if (u.status !== 200) throw refuse(502, `the control plane answered ${u.status} pausing a routine`);
        (rec.routines[c.id] ??= []).push(r.id);
        set("pause", JSON.stringify(rec));
      }
    }
    // Workloads stay up while an offboarding's disconnects are pending: a stopped connection service cannot revoke its vendor sign-in.
    if (!workloads) return { paused: true, jobs_stopped: jobs.length, workloads_stopped: rec.workloads.length };
    // A failed stop may leave some workloads down for good if its own put-back also failed: it carries them so resume restores them.
    try {
      for (const w of await d.runtime.stopWorkloads()) {
        if (!rec.workloads.some((x) => x.kind === w.kind && x.name === w.name)) rec.workloads.push(w);
        set("pause", JSON.stringify(rec));
      }
    } catch (e) {
      for (const w of ((e as { stopped?: Workload[] }).stopped ?? [])) {
        if (!rec.workloads.some((x) => x.kind === w.kind && x.name === w.name)) rec.workloads.push(w);
        set("pause", JSON.stringify(rec));
      }
      throw e;
    }
    // What the runtime stopped is told, so a runtime with no workloads to scale (compose) never reads as one that stopped them.
    return { paused: true, jobs_stopped: jobs.length, workloads_stopped: rec.workloads.length };
  }

  async function resumeInstance() {
    if (offboarded()) throw refuse(409, "this instance is offboarded");
    const rec = record();
    if (rec) {
      await d.runtime.startWorkloads(rec.workloads);
      for (const ids of Object.values(rec.routines)) for (const id of ids) {
        const t = await d.owner("GET", `/api/routines/${encodeURIComponent(id)}`);
        if (t.status === 404) continue;
        if (t.status !== 200) throw refuse(502, `the control plane answered ${t.status} reading a routine`);
        // A routine an apply archived or someone else changed while paused is left as it is now.
        if ((t.json as { status?: string }).status !== "paused") continue;
        // Re-saved first, so each schedule's next run is the next tick from now, not a catch-up of every missed one.
        for (const tr of ((t.json as { triggers?: { id?: string; kind?: string; enabled?: boolean; cronExpression?: string; timezone?: string }[] }).triggers ?? []).filter((x) => x.kind === "schedule" && x.enabled && x.id && x.cronExpression)) {
          const s = await d.owner("PATCH", `/api/routine-triggers/${tr.id}`, { cronExpression: tr.cronExpression, ...(tr.timezone ? { timezone: tr.timezone } : {}), enabled: true });
          if (s.status !== 200) throw refuse(502, `the control plane answered ${s.status} re-saving a schedule`);
        }
        const u = await d.owner("PATCH", `/api/routines/${encodeURIComponent(id)}`, { status: "active" });
        if (u.status !== 200) throw refuse(502, `the control plane answered ${u.status} resuming a routine`);
      }
    }
    drop("pause");
    set("paused", "0");
    return { resumed: true };
  }

  async function revokeAll() {
    // Admissions stop at once, but the workloads stay up until each connection has been asked to disconnect: a stopped service
    // cannot revoke its vendor sign-in, and a re-run could not reach it.
    set("offboarded", "1");
    set("paused", "1");
    const steps: Record<string, string> = {};
    const step = async (name: string, f: () => unknown) => { try { await f(); steps[name] = "ok"; } catch (e) { steps[name] = String((e as Error).message ?? e).slice(0, 200); } };
    // Jobs stop first (a slow connector must not leave them running); only the workloads wait for the disconnects.
    for (const j of d.live()) d.stop(j);
    await step("sessions_and_grants", () => { if (d.accounts) d.accounts.revokeEverything(); });
    const without: string[] = [];
    const warm = neededNow().length > 0;
    if (warm) await step("connectors_started", reachConnectors);
    for (const m of d.signins()) await step(`disconnect:${m}`, () => disconnect(m, without, warm));
    const pending = Object.entries(steps).some(([k, v]) => k.startsWith("disconnect:") && v !== "ok");
    await step("pause", () => pauseInstance(!pending));
    if (pending) steps.workloads = "kept up until the pending disconnects are done: run revoke-all again";
    return { steps, no_disconnect: without };
  }

  /** A pause scaled the services to 0, and a stopped connection service cannot revoke its vendor sign-in: while any disconnect is still to do, the paused services of those modules are started (and awaited), then `pauseInstance` stops them again. Never another module's or a CronJob; a record with no module (from before it was kept) is started with them, and only while a disconnect is pending. */
  const neededNow = () => {
    const pending = d.signins().filter((m) => !disconnected()[m]);
    if (!pending.length) return [];
    return (record()?.workloads ?? []).filter((w) => w.kind === "deployment" && (w.module === undefined || pending.includes(w.module)));
  };
  async function reachConnectors() {
    const need = neededNow();
    if (need.length) await d.runtime.startWorkloads(need, { ready: true });
  }

  /** One connection's disconnect, remembered once done (or once it has none), so a restart finishes only the rest. `warm`: its service was just started, so a refused connection or a 5xx is tried again for a while (ready is the pod's, not yet the endpoint's). */
  async function disconnect(m: string, without: string[], warm = false) {
    const done = disconnected();
    if (done[m]) { if (done[m] === "none") without.push(m); return; }
    let r = { status: 0 };
    for (let i = 0; i < (warm ? WARM_TRIES : 1); i++) {
      if (i) await new Promise((ok) => setTimeout(ok, d.warmupMs ?? 5_000));
      try { r = await d.disconnect(m); } catch (e) { if (!warm || i === WARM_TRIES - 1) throw e; continue; }
      if (r.status < 500) break;
    }
    if (r.status === 404) without.push(m);
    else if (r.status >= 300) throw new Error(`answered ${r.status}`);
    set("disconnected", JSON.stringify({ ...disconnected(), [m]: r.status === 404 ? "none" : "ok" }));
  }
  const disconnected = (): Record<string, "ok" | "none"> => { try { const v = JSON.parse(get("disconnected") ?? "{}"); return v && !Array.isArray(v) ? v : {}; } catch { return {}; } };

  /** What a restart enforces again of a persisted pause or offboarding: the disconnects not yet done, the sessions, the pause. Throws while any part is incomplete, so the caller retries. */
  async function enforcePersisted() {
    if (!offboarded()) return void (paused() && (await pauseInstance()));
    // Each part on its own, so one failing never keeps the others from running; the first failure is thrown after all were tried.
    const failed: Error[] = [];
    const attempt = async (f: () => unknown) => { try { await f(); } catch (e) { failed.push(e as Error); } };
    const warm = neededNow().length > 0;
    await attempt(reachConnectors);
    for (const m of d.signins().filter((x) => !disconnected()[x])) await attempt(() => disconnect(m, [], warm));
    const pending = failed.length > 0;
    await attempt(() => d.accounts?.revokeEverything());
    await attempt(() => pauseInstance(!pending));
    if (failed.length) throw failed[0];
  }

  async function agents() {
    const { day, month, start } = d.today();
    const q = (sql: string, ...a: (string | number)[]) => db.prepare(sql).all(...a) as Record<string, number | string>[];
    const running = new Map(q("SELECT agent, COUNT(*) AS n FROM jobs WHERE state IN ('admitted', 'running') GROUP BY agent").map((r) => [String(r.agent), Number(r.n)]));
    const jobs = new Map(q("SELECT agent, COUNT(*) AS n, SUM(state IN ('failed', 'lost', 'timeout')) AS e FROM jobs WHERE at >= ? GROUP BY agent", start).map((r) => [String(r.agent), r]));
    const spend = (sql: string, v: string) => { try { return new Map(q(sql, v).map((r) => [String(r.agent_id), Number(r.s)])); } catch { return new Map<string, number>(); } };
    const dayS = spend("SELECT agent_id, COALESCE(SUM(cost_usd), 0) AS s FROM calls WHERE day = ? AND status NOT IN ('cap_reached', 'reserved') GROUP BY agent_id", day);
    const monthS = spend("SELECT agent_id, COALESCE(SUM(cost_usd), 0) AS s FROM calls WHERE day >= ? AND status NOT IN ('cap_reached', 'reserved') GROUP BY agent_id", `${month}-01`);
    const r4 = (n: number | undefined) => Math.round((n ?? 0) * 1e4) / 1e4;
    return d.agents().map((a) => ({
      agent: a.id, name: a.name,
      status: paused() || agentHeld(a.id) ? "paused" : (running.get(a.id) ?? 0) > 0 ? "running" : "idle",
      running: running.get(a.id) ?? 0,
      jobs_day: Number(jobs.get(a.id)?.n ?? 0), errors_day: Number(jobs.get(a.id)?.e ?? 0),
      spend_day_usd: r4(dayS.get(a.id)), spend_month_usd: r4(monthS.get(a.id)),
    }));
  }

  const audit = (route: string, agent: string | undefined, result: string) => {
    db.prepare("INSERT INTO ops_audit (at, route, agent, result) VALUES (?, ?, ?, ?)").run(new Date().toISOString(), route, agent ?? null, result);
    opsEvent("ops.audit", { route, agent, result });
    log("ops route", { route, agent, result });
  };

  const json = (res: ServerResponse, status: number, body: unknown) => sendJson(res, status, body, { "cache-control": "no-store" });
  // Strictly `Bearer <key>`: a bare key without the scheme is refused here, unlike the shared bearer().
  const authorized = (req: IncomingMessage) => safeEqual(/^Bearer (\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1] ?? "", d.key());

  return {
    paused, offboarded, agentHeld,
    /** Records the chart's start-paused input (AIDENHQ_PAUSED): paused from the first admission, unless a platform decision was already made. Returns whether enforcement is due. */
    startPaused(want: boolean): boolean {
      if (want && get("paused") === undefined) set("paused", "1");
      return paused();
    },
    /** Enforces a persisted pause again after a restart (routines and workloads), once the control plane is up; the caller retries on failure. */
    enforce: (): Promise<void> => serial(enforcePersisted),
    /** The routes. True when it answered. */
    async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const path = String(req.url ?? "").split("?")[0]!;
      const route = /^\/v1\/ops\/(pause|resume|revoke-all|agents)$/.exec(path)?.[1];
      if (!route) return false;
      if (!authorized(req)) { json(res, 401, { error: "the ops key is required" }); return true; }
      if (req.method !== METHOD[route as keyof typeof METHOD]) { json(res, 405, { error: "method not allowed" }); return true; }
      try {
        if (route === "agents") { const out = await agents(); audit(route, undefined, "ok"); return json(res, 200, out), true; }
        const raw = await readBody(req, 10_000, () => refuse(413, "too large"));
        let body: { agent?: unknown } = {};
        try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { throw refuse(400, "the body must be JSON"); }
        const agent = typeof body.agent === "string" && body.agent ? body.agent : undefined;
        if (body.agent !== undefined && !agent) throw refuse(400, "agent is an agent id");
        const out = await serial(async () => (route === "pause" ? (agent ? pauseAgent(agent) : pauseInstance()) : route === "resume" ? (agent ? resumeAgent(agent) : resumeInstance()) : revokeAll()));
        audit(route, agent, "ok");
        json(res, 200, out);
      } catch (e) {
        const status = (e as { status?: number }).status ?? 500;
        audit(route, undefined, `error ${status}`);
        json(res, status, { error: String((e as Error).message).slice(0, 300) });
      }
      return true;
    },
  };
}
/** What an offboarded instance's backplane still answers: a module saving its own state, which its disconnect does before revoking at the vendor. Authenticated as the module like any state save, and nothing else. */
export const offboardedAllows = (method: string | undefined, url: string | undefined) => method === "POST" && /^\/v1\/state\/[\w.-]{1,100}$/.test(String(url ?? "").split("?")[0]!);
export type Ops = ReturnType<typeof createOps>;

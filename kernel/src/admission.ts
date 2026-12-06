// Admission: a dispatcher module asks for a job on a wake it claimed; the kernel admits it in one SQLite
// transaction (the wake still claimed by this module, no live job on the task, a free computer among the agent jobs'
// (settings.computers_max) and the agent's max_parallel, the task's spend cap and the install's limits not used up), freezing the job's authority from its profile and grants at
// that instant (the job row's `authority`), and only then gets it a computer and starts it (`launch`, boxes.ts). A grant
// edited later never changes a running job. Everything the job gets comes from the wake's task and agent, never the request.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CODEHOSTS } from "./codehost.ts";
import { heldRoles } from "./identity.ts";
import { inTx, iso, strictFact } from "./factlog.ts";
import type { Facts } from "./facts.ts";
import { JobError, queueFacts } from "./jobs.ts";
import { agentWaitArmed } from "./task-state.ts";
import type { JobTools } from "./jobtools.ts";
import type { Skill } from "./sandbox.ts";
import type { Pool } from "./pool.ts";
import { resolveRole } from "./gateway/providers.ts";
import { ROLE_ID, sessionKey, type ProviderState, type Route } from "../sdk/src/provider.ts";
import type { EngineByProfile } from "./gateway/providers.ts";

export const PROFILES = ["crew", "engineer", "check", "session"] as const;
export type Profile = (typeof PROFILES)[number];
/** The role the code host reads as the product line (requester.platform), and the roles whose filed tasks may carry it (the Architect, the Fleet Steward). */
const PLATFORM = "kernel.platform-engineer";
const PLATFORM_FILERS = ["kernel.architect", "kernel.fleet-audit"];
/** The role that makes a session job's writes run at once (tier.ts `session`): it holds only on a profile-`session` authority. */
const SESSION_ROLE = "kernel.session";
/** Live agent jobs that take a computer from the pool (settings.computers_max): a session idles in the one standing box, bounded by its agent's max_parallel instead. */
export const agentJobsLive = (db: DatabaseSync) => (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state IN ('admitted', 'running') AND profile IS NOT 'session'").get() as { n: number }).n;

/** A grants-table entry (config/grants/grants.json `agents`, compiled by scripts/modules.ts grantEntry). */
export type AgentGrant = {
  key?: string; roles?: string[]; web_search?: string; profile?: Profile; engine?: string; engines?: string[]; model?: string; effort?: string; models?: string[]; skills?: Skill[];
  tools?: Record<string, string[]>; jobcaps?: string[]; max_parallel?: number; routines?: Record<string, { model?: string; effort?: string; tools?: Record<string, string[]>; web?: true }>;
  /** A team record (compile's teams): it never runs; its members do. A member names its team record's key. */
  team?: { name: string; members: string[] }; member_of?: string;
};
/** What a job may do, frozen at admission: the job token and the tool proxy read this, never the grants table again. */
export type Authority = {
  /** `engines`: the engines a job may ask its next turn to run on (`aidenhq engine`): the grant's, else only its own. */
  profile: Profile; engine: string; engines: string[]; model: string; effort: string; models: string[]; skills: Skill[];
  tools: Record<string, string[]>; jobcaps: string[]; writes: string[]; roles: string[];
  /** Web search: off for an agent whose definition turns it off (web_search: disabled), and for a recipe's run unless its recipe declares it. */
  web: boolean;
  /** The gateway route an engine that speaks one API uses (opencode): `chat` when the active provider serves chat/completions, else `responses`. */
  api: "chat" | "responses";
  /** The agent's or routine's own model, which the active provider doesn't list: the job runs the provider's default instead. */
  dormant?: string;
  /**
   * A recipe routine's run (grants `routines.<key>.tools`): its tools are the agent's ∩ that routine's, with no jobcaps. The key,
   * or `unresolved` for a later job on a scoped run's task whose routine no longer resolves: no tools at all.
   */
  scope?: string;
};

/** The active provider as admission reads it, before its transaction: its state, how it bills, its engine and (a plan) its catalog's ids. */
type ActiveProvider = { state: ProviderState; billing: "metered" | "plan"; engine: string | EngineByProfile; routes: Route[]; catalog: string[] };

/** The engine a plan runs a job of this profile on: its own for the profile, else its default (one engine for every profile). */
export const engineFor = (e: string | EngineByProfile, profile?: Profile) => (typeof e === "string" ? e : (profile && e[profile]) || e.default);

/**
 * A job's engine, model and effort on the active provider. A metered provider (any model its vendor lists) runs the
 * agent's own engine and model, a role or no model resolving to its pick. A plan runs its own engine, and the agent's
 * model only when its catalog lists it: any other is dormant (kept, shown as such) and the job runs the plan's default.
 */
export function providerAuthority(s: ProviderState, catalog: string[], adapter: { billing: "metered" | "plan"; engine: string | EngineByProfile }, own: { engine: string; model: string; effort: string; profile?: Profile }): { engine: string; model: string; effort: string; dormant?: string } {
  const pick = resolveRole(s, "role:default");
  const named = own.model ? (ROLE_ID.test(own.model) ? resolveRole(s, own.model) : { model: own.model }) : undefined;
  if (adapter.billing === "metered") {
    const m = named ?? pick;
    return { engine: own.engine, model: m.model, effort: own.effort || m.effort || pick.effort || "" };
  }
  // A role resolves to a model too: on a plan it is listed only when the catalog lists what it resolves to, or the job
  // would freeze a model the plan no longer offers (an engine sizes every model it is handed and stops at start).
  const listed = named && catalog.includes(named.model) ? named : undefined;
  const m = listed ?? pick;
  return { engine: engineFor(adapter.engine, own.profile), model: m.model, effort: own.effort || m.effort || pick.effort || "", ...(named && !listed ? { dormant: own.model } : {}) };
}
/** A wake in the inbox (wakes.ts): the task and agent it is for and why (`routine:<key>` names the routine whose run it is). */
export type Wake = { task: string; agent: string; cause: string; at?: number };
export type Wakes = {
  /** The wake, if this module claimed it and no job is bound to it yet. Synchronous: it runs inside the admission transaction. */
  claimed(module: string, key: string): Wake | undefined;
  /** The admitted job is this wake's (at most one job per wake). */
  bind(key: string, job: string): void;
  /** A job that started on the task ends the agent's own wait (idle.ts): its open timed wakes are dropped, and their keys
   * returned. Only once the job is running: a deferred job leaves the waits armed. `keep`: a session agent's own waits stay. */
  endWaits(key: string, keep?: string): string[];
  /** No job came of it (deferred): no job bound, claimable again by the same module at once. */
  unclaim(key: string): void;
};

/** The kernel's wake inbox (wakes.ts's table) as admission uses it. */
export const wakeInbox = (db: DatabaseSync): Wakes => ({
  claimed: (module, key) => db.prepare("SELECT task, agent, cause, at FROM wakes WHERE key = ? AND state = 'claimed' AND claimed_by = ? AND job IS NULL").get(key, module) as Wake | undefined,
  bind: (key, job) => { db.prepare("UPDATE wakes SET job = ? WHERE key = ?").run(job, key); },
  endWaits: (key, keep) => {
    const waits = db.prepare("SELECT key FROM wakes WHERE task = (SELECT task FROM wakes WHERE key = ?) AND state = 'open' AND key LIKE 'wait:%' AND key != ? AND agent IS NOT ?").all(key, key, keep ?? null) as { key: string }[];
    for (const w of waits) db.prepare("UPDATE wakes SET state = 'dropped', until = NULL WHERE key = ?").run(w.key);
    return waits.map((w) => w.key);
  },
  unclaim: (key) => { db.prepare("UPDATE wakes SET job = NULL, until = 0 WHERE key = ?").run(key); },
});
/** `fresh`: the last job asked for a fresh session (`aidenhq reset`): no session resumes, the dispatcher's included. */
/** `perpetual`: the task's spend is by the owner's day (a chat or routine task, or a session's), as the gateway counts it. */
export type Admitted = { id: string; module: string; agent: string; task: string; identifier: string; profile: Profile; authority: Authority; prompt: string; fullPrompt?: string; fresh: boolean; wake: string; perpetual: boolean;
  /** The same prompt with the ended-wait notice, taken by the launch when the kernel's verdict at the start is that it ends an armed wait (`jobs.runAdmitted`). */
  noticePrompt?: string; noticeFullPrompt?: string;
  /** Set by the launch (`jobs.runAdmitted`): this start ended the task's armed agent wait, so the start's answer says so (`wait_ended`). */
  waitEnded?: boolean };

const LIVE = "state IN ('admitted', 'running')";
const ID = /^[\w.:-]{1,200}$/;

export function createAdmission({ db, grants, kinds, capacity, pool, spend, paused = () => undefined, frozen = () => false, provider, mayDispatch, cp, wakes, nextTurn, launch, release, facts, routineKey = () => undefined, routineKnown = () => true, log }: {
  /** The cutover freeze (freeze.ts): while it stands no job is admitted (503, so the dispatcher keeps the wake and asks again). */
  frozen?: () => boolean;
  /** A Paperclip routine's compiled key (grants.json routine_keys): a routine run's task names its routine (originId), so a
   * later job on it (a retry, a reopen) is still that routine's. */
  routineKey?: (id: string) => string | undefined;
  /** Whether a compiled routine key is still one setup made (a value of grants.json routine_keys). */
  routineKnown?: (key: string) => boolean;
  /** Flow's fact log (facts.ts): job.queued and wake.bound with a job's first start (jobs.ts queueFacts) or its couldn't-start end, job.held when it is refused or deferred. */
  facts?: Facts;
  /** What the task's last job asked of this turn (jobtools.ts): read in the transaction, spent once the job has started. */
  nextTurn: Pick<JobTools, "pending" | "taken" | "refusal">;
  /** kernel.db, with the jobs table (jobs.ts) already made. */
  db: DatabaseSync;
  grants: () => Record<string, AgentGrant | undefined>;
  /** Write kinds (config/kernel/writes.json and the kernel's): a job may request the reviewed ones (floor 1+) whose tools it
   * holds; an engineer job also the code host's kinds and kernel.apply. */
  kinds: () => Record<string, { module: string; floor: number; tools: string[]; filer?: string }>;
  /** settings.computers_max (config/computers.json `max`): the launcher's pool, so no job is admitted it can't box. */
  capacity: () => number;
  /** The computer pool (pool.ts): agent jobs take at most `capacity`, apart from check jobs' own number. */
  pool: Pool;
  /** The spend limits a new job of this agent on this task would start over (the gateway's `exhausted`). */
  spend: (agent: string, task: string) => { scope: string }[];
  /** The active model provider (the gateway's), read before the transaction: a job's engine and model are resolved on it. */
  provider: () => Promise<ActiveProvider>;
  /** The model provider's pause (the gateway's): while it stands nothing is admitted, and the wake waits with its workspace. */
  paused?: (agent: string) => { kind: string } | undefined;
  mayDispatch: (module: string, agent: string) => boolean;
  cp: { task(id: string): Promise<{ id: string; identifier?: string; assigneeAgentId?: string | null; status?: string; description?: string | null; originKind?: string | null; originId?: string | null; createdByAgentId?: string | null; labels?: { name?: string }[] | null } | undefined> };
  wakes: Wakes;
  /** Gets the job its computer and starts it (boxes.ts); a 503 means the computers are full: the job waits for the next tick. */
  launch: (job: Admitted) => Promise<void>;
  /** Gives a job's box back (boxes.ts); a box the launcher can't take back now lapses with its lease. */
  release: (job: string) => Promise<void>;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}) {
  // Strict: each fact is written in the transaction of the change it describes, which fails with it.
  const fact = facts ? strictFact(facts) : () => {};
  /** The jobs this process admitted and is launching now: its drain waits for them, and recover() never takes them. */
  // Who filed a task with no agent creator, as the kernel itself saw it: the owner on the board (cp.ts createBoardCp) or a module
  // through /v1/tasks with the role it filed to (modtasks.ts). Made here too, so admission reads it in any order.
  db.exec("CREATE TABLE IF NOT EXISTS task_filers (task TEXT PRIMARY KEY, filer TEXT NOT NULL)");
  const launching = new Set<string>();
  const keyOf = (agent: string) => grants()[agent]?.key ?? agent;
  /**
   * Why an admission waits (flow's idle reasons), once per consecutive reason: the newest hold on the wake already naming this
   * reason means nothing changed (a retry loop writes one fact, not one per attempt); a reason that comes back after another
   * one is a new hold, with a version of its own so the fact id never drops it. Only a hold from the wake's current episode
   * counts: a rearmed wake (wakes.ts rearmRoutine moves its `at` forward) starts over, so the reason it was dropped on is written
   * again and `work.ts` (which reads holds at or after the wake's `at`) names it. It follows a refusal or a deferral that already
   * happened, so it moves nothing: one that can't be written is logged and the admission's own answer stands.
   */
  const held = (wake: string, task: string, agent: string, reason: string, since?: number) => {
    if (!facts) return;
    const subject = `wake:${wake}`;
    try {
      const newest = facts.latest(subject, ["job.held"]).get("job.held");
      if (newest?.data.reason === reason && Date.parse(newest.at) >= (since ?? -Infinity)) return;
      fact({ type: "job.held", subject, version: newest ? `${wake}:${reason}:${newest.seq}` : `${wake}:${reason}`, at: iso(Date.now()), actor: `agent:${keyOf(agent)}`, task, data: { reason } });
    } catch (e) {
      log("job.held not recorded", { wake, task, reason, err: (e as Error).message });
    }
  };

  /**
   * Platform authority comes only from a known filer, never from a missing one: a job holds the kernel.platform-engineer role on a
   * task the owner filed (on the board or with his own message: cp.ts, channels.ts), one the Architect or the Fleet Steward filed (the control plane's creator: the kernel's plugin creates a job's task as that job's
   * agent, and no write changes it), or a routine's run (an event routine never runs as a platform agent: compile). Anything
   * else (a Slack mention, a module's task, a task whose filer the kernel never saw) holds no platform authority.
   */
  function platformTask(t: { id?: string; originKind?: string | null; createdByAgentId?: string | null }): boolean {
    if (t.originKind === "routine_execution") return true;
    if (t.createdByAgentId) return heldRoles(grants(), t.createdByAgentId).some((r) => PLATFORM_FILERS.includes(r));
    const filer = t.id ? (db.prepare("SELECT filer FROM task_filers WHERE task = ?").get(t.id) as { filer: string } | undefined)?.filer : undefined;
    return filer === "owner";
  }

  /**
   * A routine run's scope (owner, 2026-11-28: "Scope each run"): a recipe routine's run gets only the tools its recipe declares.
   * Fails closed: a run whose routine was removed after it fired (its wake names a key setup no longer has), and a later job
   * on a task an earlier scoped job ran on whose routine no longer resolves to a scoped one, get no tools rather than their
   * agent's full grants.
   */
  function scopeOf(g: AgentGrant, key: string | undefined, task: string): { scope: string; tools: Record<string, string[]>; web?: true } | undefined {
    const declared = key && Object.hasOwn(g.routines ?? {}, key) ? g.routines![key]!.tools : undefined;
    if (declared) return { scope: key!, ...(g.routines![key!]!.web ? { web: true as const } : {}), tools: Object.fromEntries(Object.entries(g.tools ?? {}).flatMap(([c, t]) => { const keep = t.filter((x) => declared[c]?.includes(x)); return keep.length ? [[c, keep]] : []; })) };
    if (key && !routineKnown(key)) return { scope: "unresolved", tools: {} };
    if (db.prepare("SELECT 1 FROM jobs WHERE task = ? AND json_extract(authority, '$.scope') IS NOT NULL LIMIT 1").get(task)) return { scope: "unresolved", tools: {} };
    return undefined;
  }

  function freeze(g: AgentGrant, key: string | undefined, platform: boolean, task: string): Omit<Authority, "api"> {
    const profile: Profile = g.profile ?? "crew";
    if (!PROFILES.includes(profile)) throw new JobError(403, "bad-profile", `profile ${profile} isn't one of ${PROFILES.join(", ")}`);
    const routine = key ? g.routines?.[key] : undefined;
    const scoped = profile === "check" ? undefined : scopeOf(g, key, task);
    // A recipe runs as a crew agent (compile refuses any other): an Engineer's or a session's own powers (clones, git tokens) go by
    // profile, outside its declared tools, so a scoped run on one is refused rather than handed them.
    if (scoped && profile !== "crew") throw new JobError(409, "scoped-profile", `routine ${key ?? "(unresolved)"} is scoped to its recipe's tools, and agent profile ${profile} carries more: recipes run as crew agents`);
    if (scoped?.scope === "unresolved") log("a scoped routine run's later job holds no tools: its routine no longer resolves", { task, routine: key ?? null });
    // A check job runs repo code: no tools, no writes, nothing to reach. A recipe's run: its declared tools, frozen before the
    // write kinds below are read off them, and none of an Engineer's or a session's own kinds or roles.
    const tools = profile === "check" ? {} : scoped ? scoped.tools : Object.fromEntries(Object.entries(g.tools ?? {}).map(([c, t]) => [c, [...t]]));
    const holds = (ct: string) => { const [c, t] = ct.split("."); return Boolean(tools[c!]?.includes(t!)); };
    // An Engineer publishes its workspace's commits (push, PR, merge, close, a new repo) and applies instance changes: each
    // a record its tier decides, filed with the job's own workspace.
    const engineer = (id: string, k: { module: string }) => profile === "engineer" && (CODEHOSTS.includes(k.module) || id === "kernel.apply");
    // A session files every kind its tools reach (unrestricted: owner decisions 6 and 9), and merges and closes through the code
    // host (its pushes are git's, its own App token); a push, PR or new repo reads a tasks/<identifier> workspace it doesn't
    // have, and an apply is never a session's.
    const session = (id: string, k: { module: string }) => profile === "session" && CODEHOSTS.includes(k.module) && (id === `${k.module}.merge` || id === `${k.module}.close`);
    // A kind only the owner's own save files (`filer: owner`, a share's publish) is no job's.
    const writes = Object.entries(kinds()).filter(([id, k]) => !k.filer && ((k.floor >= 1 && k.tools.length > 0 && k.tools.some(holds)) || (!scoped && (engineer(id, k) || session(id, k))))).map(([id]) => id).sort();
    return {
      profile, engine: String(g.engine ?? ""), engines: [...(g.engines ?? [g.engine ?? ""])].filter(Boolean), model: String(routine?.model ?? g.model ?? ""), effort: String(routine?.effort ?? g.effort ?? ""),
      models: [...(g.models ?? [])], skills: (g.skills ?? []).map((k) => ({ ...k })), tools, jobcaps: profile === "check" || scoped ? [] : [...(g.jobcaps ?? [])], writes,
      // A recipe's run holds no roles: what a role opens (repo checkout, module job tools, role-gated tool behaviour) lies outside its tools.
      roles: profile === "check" || scoped ? [] : (g.roles ?? []).filter((r) => (platform || r !== PLATFORM) && (profile === "session" || r !== SESSION_ROLE)),
      // A recipe's run searches the web only when its recipe says so (web_search: true, shown in its install plan).
      web: g.web_search !== "disabled" && (!scoped || scoped.web === true),
      ...(scoped ? { scope: scoped.scope } : {}),
    };
  }

  async function admit(module: string, b: { wake: string; prompt: string; full_prompt?: string; saw?: string; notice_prompt?: string; notice_full_prompt?: string }) {
    const refuseFrozen = () => { if (frozen()) throw new JobError(503, "draining", "the kernel is frozen for a cutover; the job starts once it is lifted"); };
    refuseFrozen();
    const string = (v: unknown) => v === undefined || typeof v === "string";
    if (!b || typeof b !== "object" || !ID.test(String(b.wake)) || typeof b.prompt !== "string" || !string(b.full_prompt) || !string(b.notice_prompt) || !string(b.notice_full_prompt)) throw new JobError(400, "bad-request", "send {wake, prompt, full_prompt?, notice_prompt?, notice_full_prompt?}");
    const first = wakes.claimed(module, b.wake);
    if (!first) throw new JobError(409, "wake-not-claimed", `wake ${b.wake} isn't one this module claimed`);
    const { task, agent } = first;
    if (!mayDispatch(module, agent)) throw new JobError(403, "not-your-agent", `module ${module} doesn't dispatch agent ${agent}'s jobs`);
    const t = await cp.task(task);
    if (!t || t.assigneeAgentId !== agent) throw new JobError(403, "task-not-assigned", `task ${task} isn't assigned to agent ${agent}`);
    if (["done", "cancelled"].includes(String(t.status))) throw new JobError(409, "task-closed", `task ${task} is ${t.status}`);
    const identifier = String(t.identifier ?? "");
    if (!/^[\w.-]{1,100}$/.test(identifier)) throw new JobError(400, "bad-task", `task ${task} has no identifier`);

    const active = await provider();
    // From here to COMMIT nothing awaits: two admits never interleave.
    const id = `j-${randomBytes(8).toString("hex")}`;
    let job: Admitted;

    db.exec("BEGIN IMMEDIATE");
    try {
      refuseFrozen();
      const w = wakes.claimed(module, b.wake);
      if (!w || w.task !== task || w.agent !== agent) throw new JobError(409, "wake-not-claimed", `wake ${b.wake} isn't one this module claimed`);
      if (db.prepare(`SELECT 1 FROM jobs WHERE task = ? AND ${LIVE}`).get(task)) throw new JobError(409, "job-running", `task ${task} already has a job`);
      const own = grants()[agent];
      if (!own) throw new JobError(403, "no-grants", `agent ${agent} has no grants`);
      if (own.team) throw new JobError(409, "team-record", `agent ${agent} is team ${own.team.name}'s record: the kernel routes its tasks to a member, and it never runs`);
      // A member holds its team record's roles (heldRoles); the platform filter below still applies.
      const g: AgentGrant = { ...own, roles: heldRoles(grants(), agent) };
      if (own.profile !== "session" && !pool.mayAgent()) throw new JobError(429, "busy", `the computers agent jobs may take are taken (of ${capacity()}); try again shortly`);
      const mine = (db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE agent = ? AND ${LIVE}`).get(agent) as { n: number }).n;
      if (mine >= (g.max_parallel ?? 1)) throw new JobError(429, "max-parallel", `agent ${agent} already runs ${mine} job(s), its max_parallel`);
      const stopped = paused(agent);
      if (stopped) throw new JobError(429, "provider-paused", stopped.kind === "instance" || stopped.kind === "agent" ? `${stopped.kind === "agent" ? `agent ${agent}` : "the instance"} is paused by the platform; the task waits until it is resumed` : `the model provider is paused (${stopped.kind}); the task waits until it is back`);
      const over = spend(agent, task);
      if (over.length) throw new JobError(429, "over-cap", `${over.map((o) => (o.scope === "task" ? "the task's spend cap" : `the install's ${o.scope === "day" ? "daily" : "monthly"} spend limit`)).join(" and ")} is used up`);
      // The routine whose run this is: the wake's cause, else the routine its task came from (a retry or reopen of a run).
      const routineOf = /^routine:(.+)$/.exec(w.cause)?.[1] ?? (t.originKind === "routine_execution" && t.originId ? routineKey(t.originId) : undefined);
      const authority: Authority = { ...freeze(g, routineOf, platformTask(t), task), api: active.routes.includes("chat/completions") ? "chat" : "responses" };
      const resolved = providerAuthority(active.state, active.catalog, active, authority);
      Object.assign(authority, resolved, active.billing === "plan" ? { engines: [resolved.engine] } : {});
      // A plan offers only the models its catalog lists: an engine sizes every model it is handed, and an unlisted one stops it at start.
      if (active.billing === "plan") authority.models = authority.models.filter((m) => { try { return active.catalog.includes(ROLE_ID.test(m) ? resolveRole(active.state, m).model : m); } catch { return false; } });
      // The last job's `aidenhq engine`: applied when the agent may still run it now, else ignored loudly (refusing would
      // wedge the task: the request would stand at every retry). Never widens `models`.
      const asked = nextTurn.pending(task);
      if (asked?.engine) {
        // On a plan, the model must also be one the plan lists: the agent's grant may name a model only another provider serves.
        const unlisted = active.billing === "plan" && asked.engine.model && !ROLE_ID.test(asked.engine.model) && !active.catalog.includes(asked.engine.model);
        const why = nextTurn.refusal(asked.engine, authority) ?? (unlisted ? `model ${asked.engine.model} isn't one the active plan lists` : undefined);
        if (why) log("a job's next-turn engine request is ignored", { job: asked.job, task, why });
        else Object.assign(authority, { engine: asked.engine.kind }, asked.engine.model ? { model: asked.engine.model } : {});
      }
      const fresh = asked?.fresh === true;
      // `session_key`: whose engine conversation a session this job reports belongs to (provider, account, engine).
      db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, profile, wake, authority, routine, identifier, session_key) VALUES (?, ?, ?, ?, ?, 0, '', '', ?, ?, 0, 0, 'admitted', ?, ?, ?, ?, ?, ?)")
        .run(id, module, agent, task, authority.engine, Date.now(), JSON.stringify(authority.jobcaps), authority.profile, b.wake, JSON.stringify(authority), routineOf ?? null, identifier, sessionKey(active.state.provider, active.state.account, authority.engine));
      wakes.bind(b.wake, id);
      // The newest comment the prompt carried: what this job's replies answer.
      if (typeof b.saw === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(b.saw)) db.prepare("UPDATE jobs SET saw = ? WHERE id = ?").run(JSON.stringify([b.saw]), id);
      db.exec("COMMIT");
      const perpetual = authority.profile === "session" || t.originKind === "routine_execution" || (t.labels ?? []).some((l) => l?.name === "chat");
      job = { id, module, agent, task, identifier, profile: authority.profile, authority, prompt: b.prompt, ...(b.full_prompt ? { fullPrompt: b.full_prompt } : {}), fresh, wake: b.wake, perpetual,
        ...(typeof b.notice_prompt === "string" ? { noticePrompt: b.notice_prompt } : {}), ...(typeof b.notice_full_prompt === "string" ? { noticeFullPrompt: b.notice_full_prompt } : {}) };
    } catch (e) {
      if (db.isTransaction) db.exec("ROLLBACK");
      const reason = ({ busy: "capacity", "max-parallel": "max_parallel", "over-cap": "spend_cap", "provider-paused": "provider_paused" } as Record<string, string>)[(e as JobError).code];
      if (reason) held(b.wake, task, agent, reason, first.at);
      throw e;
    }
    log("job admitted", { job: id, module, agent, task, profile: job.authority.profile });
    launching.add(id);
    try {
      await launch(job);
    } catch (e) {
      launching.delete(id);
      if ((e as { status?: number }).status !== 503) {
        const why = `couldn't start: ${(e as Error).message}`.slice(0, 500);
        // The end and its fact in one transaction. If they can't be written the row stays admitted (the task runs nothing more)
        // until the next kernel's recover() gives its wake back.
        try {
          inTx(db, "job_unstarted", () => {
            if (db.prepare("UPDATE jobs SET state = 'failed', final = ?, ended = ? WHERE id = ? AND state = 'admitted'").run(why, Date.now(), id).changes) {
              queueFacts(db, fact, id, keyOf(agent));
              fact({ type: "job.ended", subject: `job:${id}`, version: "ended", at: iso(Date.now()), actor: `agent:${keyOf(agent)}`, task, data: { state: "failed", exit: null, why, model: "", cost_usd: 0, input: 0, cached: 0, output: 0, acted: false } });
            }
          });
        } catch (fe) {
          log("a job that couldn't start isn't recorded as ended", { job: id, task, err: (fe as Error).message });
        }
        throw e;
      }
      const v = view(id);
      defer(id, b.wake);
      const reason = (e as JobError).code === "launcher-unavailable" ? "launcher_unavailable" : "no_computer";
      held(b.wake, task, agent, reason, first.at);
      log("job deferred", { job: id, task, reason, err: (e as Error).message.slice(0, 300) });
      return { ...v, state: "deferred" };
    }
    launching.delete(id);
    nextTurn.taken(task);
    // What the launch's own start verdict found (`jobs.runAdmitted`, read from the fact log at the instant `job.started` was
    // written). A launcher that reports nothing back gets the same rule read here, after the start: a session keeps its own waits,
    // the wait's own due wake already says it is over, and a Steward's hold release is not the assignee's wait.
    const ended = job.waitEnded ?? (job.profile !== "session" && !/^(wait|hold)(:|$)/.test(String(first.cause ?? "")) && waitEnded(task));
    job.waitEnded = ended;
    // The job is running: its waits and their facts end together, and a failure here never fails the admission. A session
    // agent's own waits are its to keep: a job resumed after its box was replaced still waits on them (wakes.ts claim delivers
    // them live). Another agent's (the task's last assignee's) end here.
    try {
      inTx(db, "waits_end", () => { for (const k of wakes.endWaits(b.wake, job.profile === "session" ? agent : undefined)) fact({ type: "wake.dropped", subject: `wake:${k}`, version: "dropped", at: iso(Date.now()), actor: "kernel", task, data: { why: "the task's next job started" } }); });
    } catch (e) {
      log("a started job's waits stay armed", { job: id, task, err: (e as Error).message });
    }
    return { ...view(id), ...(ended ? { wait_ended: true } : {}) };
  }

  /**
   * Whether the task holds an agent's armed wait right now, by task state's one rule (task-state.ts `agentWaitArmed`): the newest
   * `work.waiting` on `wait:<task>` (`reason: agent_wait`) newer than any `job.started` on the task or `work.resumed` on the wait.
   * Derived from the fact log, never written as a new fact, so task state can't count the ending twice; a failed read says no.
   */
  function waitEnded(task: string): boolean {
    if (!facts) return false;
    try { return Boolean(agentWaitArmed(task, facts.forTask(task), iso(Date.now()))); } catch { return false; }
  }

  /**
   * No computer for it now: the job never ran, so its row goes (a job row would read as the task's last job, and the inbox
   * would drop the wake as older) and the wake goes back to its dispatcher for the next tick.
   */
  function defer(id: string, wake: string) {
    wakes.unclaim(wake);
    db.prepare("DELETE FROM jobs WHERE id = ? AND state = 'admitted'").run(id);
  }

  const view = (id: string) => {
    const r = db.prepare("SELECT id, module, agent, task, state, profile, wake, authority FROM jobs WHERE id = ?").get(id) as Record<string, string>;
    if (!r) throw new JobError(404, "no-job", `no job ${id}`);
    return { id: r.id, module: r.module, agent: r.agent, task: r.task, state: r.state, profile: r.profile as Profile, wake: r.wake, authority: JSON.parse(r.authority!) as Authority };
  };

  return {
    admit,
    /** A job's frozen authority (its job token and the tool proxy resolve it here), or undefined for a job admission didn't make. */
    authority(id: string): Authority | undefined {
      const r = db.prepare("SELECT authority FROM jobs WHERE id = ?").get(id) as { authority: string | null } | undefined;
      return r?.authority ? (JSON.parse(r.authority) as Authority) : undefined;
    },
    /**
     * Once the previous kernel has exited (main.ts afterPrevious: a draining kernel may still be launching what it admitted): a
     * job admitted but never started by it never runs; its box (it may have been cloning) goes back, then its wake. This
     * process's own launches are never touched.
     */
    async recover() {
      const rows = db.prepare("SELECT id, wake FROM jobs WHERE state = 'admitted'").all() as { id: string; wake: string }[];
      await Promise.all(rows.filter((r) => !launching.has(r.id)).map(async (r) => {
        await release(r.id).catch((e: Error) => log("couldn't release an abandoned launch's computer", { job: r.id, err: e.message }));
        defer(r.id, r.wake);
      }));
    },
    /** Launches in flight in this process (a drain waits for them). */
    inflight: () => launching.size,
  };
}
export type Admission = ReturnType<typeof createAdmission>;

// Teammates: the agents the owner sees and talks to by name (an agent's compiled `teammate:` block). Every chat entry point
// reaches only these; hidden agents work through their teammate. Read from the compiled config and the grants table (key by
// Paperclip id), never Paperclip metadata, which agents can edit.
import { z } from "zod";
import { faceKitProblem, type FaceKit } from "@aidenhq/sdk/face-kit";
import { setRoutinePaused } from "./fleet.js";
import { grantsTable } from "./grants.js";
import { AccountError, type AccountSession } from "./kernel-auth.js";
import { moduleId } from "./modules.js";
import { MODEL_FIRST_TEXT } from "./model-first.js";
import type { Agent, Paperclip } from "./paperclip.js";
import type { Compiled } from "./settings.js";
import type { SetupRoute } from "./setup-flows.js";
import type { Store } from "./store.js";
import type { TaskStates } from "./task-state.js";

export type Teammate = { key: string; job: string; sample: string; staff: string[]; controls: string[]; face: string | FaceKit | null };

/** Every compiled teammate by key. */
export function teammateKeys(compiled: Compiled | null): Map<string, Teammate> {
  const out = new Map<string, Teammate>();
  for (const [key, a] of Object.entries(compiled?.agents ?? {})) {
    const t = a.teammate as Partial<Teammate> | undefined;
    if (t && typeof t.job === "string") out.set(key, { key, job: t.job, sample: String(t.sample ?? ""), staff: t.staff ?? [], controls: t.controls ?? [], face: t.face ?? null });
  }
  return out;
}

/** The agent's key by the grants table (setup writes it, keyed by Paperclip id); undefined for an agent it doesn't list. */
export const grantsKeyOf = (id: string): string | undefined => grantsTable(process.env.AIDENHQ_GRANTS_FILE)()[id]?.key;

/** Whether the agent is a teammate: its grants-table key has a compiled teammate block. */
export function isTeammate(agent: Pick<Agent, "id">, keys: Map<string, Teammate>): boolean {
  const key = grantsKeyOf(agent.id);
  return key !== undefined && keys.has(key);
}

/** Who answers for `key` on the owner's surfaces: the teammate whose staff lists it, else itself if a teammate, else Aiden. */
export function teammateFor(key: string, keys: Map<string, Teammate>): string {
  if (keys.has(key)) return key;
  for (const t of keys.values()) if (t.staff.includes(key)) return t.key;
  return "chief-of-staff";
}

// ---------------------------------------------------------------------------------------------------------------- hiring
// The hiring list and a teammate's setup (its third-party routines resumed, its module's trial run once). Read from the compiled catalog
// (config/modules.json `teammates`, browse rows included) and config; a selection is always a `ref`, `<id>:<key>`.

/** A teammate's face as the roster draws it: a shipped file, a kit spec, or null (features hashed from the key). */
type HireFace = { src: string } | { kit: FaceKit } | null;
export interface HireRow {
  key: string; name: string; job: string; sample: string; description: string; department: string;
  /** Its module, and how a module change names that module: `name`, or `name@marketplace` for a third-party one. */
  module: string; id: string;
  /** `<id>:<key>`: the one handle for a selection (two marketplaces may list the same agent key). */
  ref: string;
  marketplace: string; browse: boolean; onTeam: boolean;
  /** Its start was asked for and refused or unfinished (no model yet): setup is still to finish. */
  pending: boolean;
  /** A browse row's face is only ever a checked kit spec, never a file. */
  face: HireFace;
  /** The modules turned on with it. */
  requires: string[];
  /** The setup flows (module names) its module and what it requires still need. */
  connections: string[];
  /** Every module with a setup flow among its module and what it requires (done or not): what it reads. None: it reads nothing outside. */
  sources: string[];
}
export type TrialState = "none" | "running" | "done" | "failed";
export interface TrialView { state: TrialState; found: { identifier: string; title: string; labels: string[] }[] }

type CatalogTeammate = { key: string; name: string; job: string; sample: string; description?: string; department?: string; face?: string | FaceKit | null; first?: number | null };
export type HireCatalogRow = { name: string; enabled?: boolean; marketplace?: string; browse?: boolean; requires?: string[]; agents?: string[]; routines?: string[]; teammates?: CatalogTeammate[] };
export type HireGrants = { agents?: Record<string, { key: string; roles?: string[] }>; routine_keys?: Record<string, string> } | null;

type TeammatesDeps = {
  pc: Pick<Paperclip, "request" | "routine" | "tasksSince">;
  store: Store;
  states: Pick<TaskStates, "read">;
  sources: () => { compiled: Compiled | null; catalog: HireCatalogRow[]; grants: HireGrants };
  /** The setup flows' done states (setup-flows.ts `states`). */
  flowStates: () => Promise<{ module: string; done: boolean }[]>;
  /** Whether a model is connected for this admin: a teammate's first look runs only once one is. Unset: always. */
  modelReady?: (who: AccountSession) => Promise<boolean>;
  now?: () => number;
};

const REF = /^([a-z0-9][a-z0-9-]{0,62}(?:@[a-z0-9][a-z0-9-]{0,62})?):([a-z0-9][a-z0-9-]{0,62})$/;
/** A run that never recorded its task within this long never will (the board stopped between reserving and running). */
const UNRUN_MS = 10 * 60_000;
const OFFICIAL = "aidenhq";
/** Meta key prefix: a teammate whose start ran (`started:<ref>`). */
const STARTED = "started:";
/** `pending:<ref>`: a start asked for while a model was missing, still to finish. */
const PENDING = "pending:";

export function createTeammates(d: TeammatesDeps) {
  const now = d.now ?? Date.now;
  const from = (m: HireCatalogRow) => m.marketplace ?? OFFICIAL;
  /** A module named by a `requires` entry: the installed or official one before a browse listing. */
  const byName = (catalog: HireCatalogRow[], n: string) => catalog.find((x) => x.name === n && !x.browse) ?? catalog.find((x) => x.name === n);
  const closureOf = (catalog: HireCatalogRow[], m: HireCatalogRow) => {
    const out: HireCatalogRow[] = [];
    const visit = (x: HireCatalogRow | undefined) => { if (!x || out.includes(x)) return; out.push(x); for (const r of x.requires ?? []) visit(byName(catalog, r)); };
    visit(m);
    return out;
  };
  const faceOf = (key: string, f: CatalogTeammate["face"], browse: boolean): HireFace =>
    typeof f === "string" ? (browse ? null : { src: `/api/faces/${key}` }) : f && !faceKitProblem(f) ? { kit: f } : null;
  const onTeam = (compiled: Compiled | null, m: HireCatalogRow, key: string) => !m.browse && Boolean(m.enabled) && compiled?.agents?.[key]?.module === m.name && Boolean((compiled.agents[key] as { teammate?: unknown }).teammate);

  /** Every catalog teammate: official first, then the owner's own, then each marketplace A to Z. `flows`: read the setup flows'
   * states for `connections` (pairing reads); without, `connections` is empty (a lookup by ref needs none). */
  async function rows(flows = true): Promise<HireRow[]> {
    const { compiled, catalog } = d.sources();
    const states = flows ? await d.flowStates().catch(() => []) : [];
    const open = new Set(states.filter((f) => !f.done).map((f) => f.module));
    const withFlow = new Set(states.map((f) => f.module));
    const rank = (m: HireCatalogRow) => (from(m) === OFFICIAL ? "0" : from(m) === "local" ? "1" : `2${from(m)}`);
    return catalog.filter((m) => m.name !== "kernel").sort((a, b) => rank(a).localeCompare(rank(b))).flatMap((m) => (m.teammates ?? []).map((t) => {
      const id = moduleId(m);
      return {
        key: t.key, name: t.name, job: t.job, sample: t.sample, description: t.description ?? "", department: t.department ?? "General",
        module: m.name, id, ref: `${id}:${t.key}`, marketplace: from(m), browse: Boolean(m.browse), onTeam: onTeam(compiled, m, t.key), pending: Boolean(d.store.meta(`${PENDING}${id}:${t.key}`)) && !d.store.meta(`${STARTED}${id}:${t.key}`),
        face: faceOf(t.key, t.face, Boolean(m.browse)), requires: m.requires ?? [],
        connections: closureOf(catalog, m).map((x) => x.name).filter((n) => open.has(n)),
        // A required module that is off has no live flow yet, so what the teammate reads isn't known: none counts as ready.
        sources: closureOf(catalog, m).slice(1).every((x) => x.enabled) ? closureOf(catalog, m).map((x) => x.name).filter((n) => withFlow.has(n)) : [],
        ...(t.first ? { first: t.first } : {}),
      } as HireRow & { first?: number };
    }));
  }
  /** The teammate onboarding recommends: the available one with the lowest `first`, else the first by job; null when all are hired. */
  const firstOf = (list: (HireRow & { first?: number })[]) => {
    const free = list.filter((r) => !r.onTeam);
    const ranked = free.filter((r) => r.first).sort((a, b) => a.first! - b.first!);
    return (ranked[0] ?? [...free].sort((a, b) => a.job.localeCompare(b.job))[0])?.ref ?? null;
  };
  /** Who builds a new teammate: the agent holding grants role `kernel.architect`, by its compiled name and face. */
  const builder = () => {
    const { compiled, grants } = d.sources();
    const key = Object.values(grants?.agents ?? {}).find((g) => g.roles?.includes("kernel.architect"))?.key;
    const a = key ? compiled?.agents?.[key] : undefined;
    if (!key || !a) return null;
    const t = (a as { teammate?: { face?: string | FaceKit | null } }).teammate;
    return { key, name: a.name ?? key, face: faceOf(key, t?.face ?? null, false) };
  };

  const resolve = async (raw: string) => {
    let ref: string;
    try { ref = decodeURIComponent(raw); } catch { throw new AccountError(404, "no such teammate"); }
    const row = REF.test(ref) ? (await rows(false)).find((r) => r.ref === ref) : undefined;
    if (!row) throw new AccountError(404, "no such teammate");
    return row;
  };
  /** D9 and D8: the third-party routines a teammate's setup resumes (compile creates them paused: scheduled or event ones of it,
   * or of a hidden agent of its module or one it requires) and the trial routines of those modules, by compiled key. */
  const plan = (row: HireRow) => {
    const { compiled, catalog } = d.sources();
    const m = catalog.find((x) => x.name === row.module && moduleId(x) === row.id)!;
    const closure = closureOf(catalog, m);
    const hidden = new Set(closure.flatMap((x) => (x.agents ?? []).filter((k) => compiled?.agents?.[k] && !(compiled.agents[k] as { teammate?: unknown }).teammate)));
    const all = Object.entries(compiled?.routines ?? {});
    return {
      resume: all.filter(([, r]) => r.tier !== "official" && r.status === "paused" && (r.agent === row.key || hidden.has(r.agent ?? "")) && (r.schedules?.length || r.event != null)).map(([k]) => k),
      trials: all.filter(([k, r]) => r.trial === true && closure.some((x) => x.routines?.includes(k))).map(([k, r]) => ({ key: k, agent: r.agent ?? "" })),
    };
  };
  const liveId = (key: string) => Object.entries(d.sources().grants?.routine_keys ?? {}).find(([, k]) => k === key)?.[0];
  /** `at`: when the trial began (its findings start there); `tried`: the latest attempt (when unrecorded runs time out). */
  type Trial = { at: string; tried?: string; attempt: number; runs: Record<string, string> };
  const trialOf = (ref: string): Trial | undefined => { try { return JSON.parse(d.store.meta(`trial:${ref}`) ?? "null") ?? undefined; } catch { return undefined; } };
  /** A trial's state from its runs' tasks (the kernel's task state): failed when one failed or a run never started. */
  const stateOf = async (t: Trial, wanted: number): Promise<TrialState> => {
    const ids = Object.values(t.runs);
    if (ids.length < wanted && now() - Date.parse(t.tried ?? t.at) > UNRUN_MS) return "failed";
    const got = ids.length ? (await d.states.read({ ids })).tasks : [];
    // A cancelled run counts as failed: the owner can retry it.
    if (got.some((r) => r.attention.some((a) => a.why === "failed") || (r.kind === "done" && r.reason === "cancelled"))) return "failed";
    return ids.length >= wanted && ids.every((id) => got.find((r) => r.task === id)?.kind === "done") ? "done" : "running";
  };

  const owner = (who: AccountSession) => { if (!who.account.owner) throw new AccountError(403, "only the owner sets up a teammate"); };

  /** Resume the teammate's third-party routines and run its trial once (idempotent). The route and Get started's queued start both run it. */
  async function runStart(row: HireRow, trial?: boolean) {
    const p = plan(row);
    // The module can read as on while apply is still creating its routines in Paperclip: not started until they all exist.
    if ([...p.resume, ...p.trials.map((t) => t.key)].some((k) => !liveId(k))) throw new AccountError(409, `${row.name} is still being set up: try again in a moment.`);
    for (const key of p.resume) {
      const r = await d.pc.routine(liveId(key)!);
      if (r?.status === "paused") await setRoutinePaused(d.pc, r, false);
    }
    // Started once everything below ran: a trial launch that fails leaves it open, so the start can be retried.
    const started = <T,>(r: T): T => (d.store.setMeta(`${STARTED}${row.ref}`, new Date(now()).toISOString()), r);
    const runnable = p.trials.filter((t) => liveId(t.key));
    if (trial === false || !runnable.length) return started({ trials: [] });
    // One trial per teammate: the reservation is set once (of two calls only one wins); a rerun only when it failed.
    const mkey = `trial:${row.ref}`;
    let t: Trial = { at: new Date(now()).toISOString(), attempt: 1, runs: {} };
    if (!d.store.claimMeta(mkey, JSON.stringify(t))) {
      const was = trialOf(row.ref)!;
      if ((await stateOf(was, runnable.length)) !== "failed") {
        // A reservation whose launch never recorded its runs is still pending (or being retried): not started yet.
        const launched = Object.keys(was.runs).length >= runnable.length;
        return launched ? started({ trials: [] }) : { trials: [] };
      }
      // Only routines whose run failed (or never recorded one) go again: a run that succeeded or still runs is kept, so the
      // owner's data is never read twice. A failed run means a new attempt (a new idempotency key); with none, the same
      // attempt again, so Paperclip's key dedupes any run it already accepted.
      const ids = Object.values(was.runs);
      const got = ids.length ? (await d.states.read({ ids })).tasks : [];
      const bad = new Set(got.filter((r) => r.attention.some((a) => a.why === "failed") || (r.kind === "done" && r.reason === "cancelled")).map((r) => r.task));
      const kept = Object.fromEntries(Object.entries(was.runs).filter(([, id]) => !bad.has(id)));
      t = { at: was.at, tried: new Date(now()).toISOString(), attempt: bad.size ? was.attempt + 1 : was.attempt, runs: kept };
      d.store.setMeta(mkey, JSON.stringify(t));
    }
    const trials: string[] = [];
    for (const r of runnable) {
      if (t.runs[r.key]) continue;
      const run = await d.pc.request<{ status?: string; linkedIssueId?: string }>("POST", `/api/routines/${encodeURIComponent(liveId(r.key)!)}/run`, { source: "manual", idempotencyKey: `aidenhq-trial:${row.ref}:${t.attempt}:${r.key}` });
      if (run?.linkedIssueId) { t.runs[r.key] = run.linkedIssueId; d.store.setMeta(mkey, JSON.stringify(t)); }
      trials.push(r.key);
    }
    // Done only once every expected trial has its task: a run answered without one is launched again.
    return runnable.every((r) => t.runs[r.key]) ? started({ trials }) : { trials };
  }

  const routes: SetupRoute[] = [
    {
      method: "GET",
      path: /^\/api\/teammates$/,
      handle: async () => { const list = await rows(); return { rows: list.map(({ first: _f, ...r }: HireRow & { first?: number }) => r), first: firstOf(list), builder: builder() }; },
    },
    {
      // Set up a teammate whose module is on: its third-party routines resumed (only paused ones), then its trial run once per reservation.
      method: "POST",
      path: /^\/api\/teammates\/([^/]{1,400})\/start$/,
      handle: async (m, body, who) => {
        owner(who);
        const row = await resolve(m[1]!);
        const { trial } = z.object({ trial: z.boolean().optional() }).strict().parse(body ?? {});
        if (!row.onTeam) throw new AccountError(409, `${row.name} isn't on the team yet: turn on ${row.id} first`);
        // Its first look is model-backed: it waits until a model is connected.
        if (d.modelReady && !(await d.modelReady(who))) { d.store.setMeta(`${PENDING}${row.ref}`, new Date(now()).toISOString()); throw new AccountError(409, MODEL_FIRST_TEXT); }
        return runStart(row, trial);
      },
    },
    {
      method: "GET",
      path: /^\/api\/teammates\/([^/]{1,400})\/trial$/,
      handle: async (m): Promise<TrialView> => {
        const row = await resolve(m[1]!);
        const t = trialOf(row.ref);
        const runnable = row.onTeam ? plan(row).trials.filter((x) => liveId(x.key)) : [];
        if (!t || !runnable.length) return { state: "none", found: [] };
        const state = await stateOf(t, runnable.length);
        // What the trial filed: open tasks its routines' agents created since it started.
        const grants = d.sources().grants?.agents ?? {};
        const agents = new Set(Object.entries(grants).filter(([, g]) => runnable.some((x) => x.agent === g.key)).map(([id]) => id));
        const runs = new Set(Object.values(t.runs));
        const found = (await d.pc.tasksSince(t.at))
          .filter((i) => i.createdByAgentId && agents.has(i.createdByAgentId) && !runs.has(i.id) && (i.createdAt ?? "") >= t.at && !["done", "cancelled"].includes(i.status))
          .slice(0, 10)
          .map((i) => ({ identifier: i.identifier, title: i.title, labels: (i.labels ?? []).map((l) => l.name) }));
        return { state, found };
      },
    },
  ];

  /** The teammate Get started offers first: `prefer` (the one the owner started), else the lowest `first` (hired or not), else the first by job;
   * only one that reads something and has every source connected (null: none yet, so Get started asks to connect
   * a source). Listed modules only: a marketplace's browse row is the owner's choice on the hiring page. */
  async function recommended(prefer?: string): Promise<HireRow | null> {
    const list = (await rows()).filter((r) => !r.browse) as (HireRow & { first?: number })[];
    const chosen = prefer ? list.find((r) => r.ref === prefer) : undefined;
    const ready = list.filter((r) => r.sources.length > 0 && r.connections.length === 0);
    const ranked = ready.filter((r) => r.first).sort((a, b) => a.first! - b.first!);
    // Else the first by job whose start hasn't run (hired or not), else one that did: the step is done then.
    const byJob = [...ready].sort((a, b) => a.job.localeCompare(b.job));
    const row = chosen ?? ranked[0] ?? byJob.find((r) => !startedOf(r.ref)) ?? byJob[0];
    return row ? (({ first: _f, ...r }) => r)(row) : null;
  }
  /** Whether the teammate's start ran to the end (its trial launched or none to run): Get started's item is done then;
   * a launch that failed leaves it open, with the start to retry. */
  const startedOf = (ref: string) => Boolean(d.store.meta(`${STARTED}${ref}`));
  /** Where the teammate's first look stands: none until its start ran, then its trial's state. */
  async function lookOf(row: HireRow): Promise<TrialState> {
    const t = trialOf(row.ref);
    const runnable = row.onTeam ? plan(row).trials.filter((x) => liveId(x.key)) : [];
    return t && runnable.length ? stateOf(t, runnable.length) : "none";
  }

  /** Each routine with `after_setup: true` (module.yaml) run once, now that the owner finished onboarding: Aiden's first brief
   * the same day, not the next weekday morning. Only a routine that never ran (an install from before this finished long ago
   * gets no extra run), and not one the owner paused. A run Paperclip confirms failed is asked again under the next attempt's
   * key on the next finish (the same key would answer the failed run again). */
  async function afterSetup(): Promise<void> {
    for (const [key, r] of Object.entries(d.sources().compiled?.routines ?? {})) {
      const id = r.after_setup === true ? liveId(key) : undefined;
      if (!id || d.store.meta(`after-setup:${key}`)) continue;
      const live = await d.pc.request<{ status?: string; lastTriggeredAt?: string | null }>("GET", `/api/routines/${encodeURIComponent(id)}`);
      const n = Number(d.store.meta(`after-setup-attempts:${key}`) ?? 0);
      // Paperclip stamps lastTriggeredAt on a failed run too: after a failed attempt of ours, it no longer means "it ran".
      const run = (live?.lastTriggeredAt && !n) || live?.status !== "active" ? undefined : await d.pc.request<{ status?: string; linkedIssueId?: string }>("POST", `/api/routines/${encodeURIComponent(id)}/run`, { source: "manual", idempotencyKey: `aidenhq-after-setup:${key}${n ? `#${n + 1}` : ""}` });
      if (!run) d.store.setMeta(`after-setup:${key}`, "skipped");
      else if (run.linkedIssueId) d.store.setMeta(`after-setup:${key}`, run.linkedIssueId);
      else if (run.status === "failed") d.store.setMeta(`after-setup-attempts:${key}`, String(n + 1));
    }
  }

  return { routes, rows, recommended, startedOf, lookOf, runStart, afterSetup };
}

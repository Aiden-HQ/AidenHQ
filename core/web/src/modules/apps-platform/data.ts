// What the Apps pages read and write: the apps platform's module tools through its page (`POST /api/pages/apps/tools/<tool>`),
// and who opens an app through the Board's own access routes. Everything the module answers is read once here, into the rows the
// pages show; a tool that isn't there yet (the data tools land with the tools PR) answers an error the caller shows.
import type { C, Of } from "../../kernel";

export const APPS_PAGE = "apps";
/** Module pages the Board draws itself, in place of the generic page frame. */
export const NATIVE_PAGES: ReadonlySet<string> = new Set([APPS_PAGE]);
/** The agents that build: the apps platform's own, and the agent builder's. */
export const BUILDER_KEYS = { app: "app-maintainer", teammate: "architect" } as const;

/** One app from app_list: the platform's fields, its newest deploy, and what its module declares. */
export interface AppRow {
  name: string;
  healthy: boolean;
  /** healthy, unhealthy, failed or not deployed. */
  state: string;
  sha?: string;
  /** Epoch ms. */
  deployed_at?: number;
  repo?: string;
  /** Newest first: the commit, what kind of start it was, and how it ended (healthy, failed, starting). */
  deploys?: { sha: string; at: number; by: string; status: string }[];
  owner?: string;
  sources?: string[];
  calls?: Record<string, string[]>;
  actions?: { name: string; inputs?: string[]; does: string }[];
  url?: string;
  incident?: { opened_at: string; kind: string; detail: string };
  stats?: { cpu_pct: number; mem_bytes: number; mem_limit_bytes: number };
  title?: string;
  does?: string;
}

/** A build record (an app, or a teammate being hired) as app_build_update keeps it. */
export interface BuildRow {
  name: string;
  kind?: "app" | "teammate";
  title: string;
  does?: string;
  /** The builder's request task (its identifier). */
  task: string;
  builder: "fleet" | "claude";
  stage: "plan" | "design" | "build" | "live";
  plan_url?: string;
  designs?: { name: string; does: string; image: string }[];
  design_task?: string;
  picked?: string;
  pr?: string;
  checks?: { code: boolean; review: boolean; setup: boolean; live: boolean };
  /** Epoch ms. */
  updated_at: number;
}

export type AppsData = { apps: AppRow[]; builds: BuildRow[] };
/** Who may open one app beyond the owner (core.app_access and core.app_roles, read by the gate). */
export type AppAccess = Of<typeof C.AppAccess>;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const ms = (v: unknown): number | undefined => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : num(v);
};
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined);

/** app_list's row for one app: the platform's own fields plus its newest deploy, in the page's AppRow. */
function appRow(v: unknown): AppRow | undefined {
  if (!isObj(v)) return undefined;
  const name = str(v.name);
  if (!name) return undefined;
  const status = isObj(v.status) ? v.status : undefined;
  const last = isObj(v.last) ? v.last : undefined;
  const healthy = status?.healthy === true;
  const lastFailed = last?.state === "failed";
  // A declared app with no deploy on this core yet is "pending" (the platform's own word), and one whose module is not loaded
  // is "unknown". Neither is a failure, so neither may fall into the unchecked "status present, not healthy" branch below.
  const word = str(status?.state);
  // The platform's current readiness first: an app whose module is switched off or refused is `unknown` now, whatever its last
  // deploy did (the failure stays in its deploy history); one awaiting its first deploy is `pending`.
  const state = healthy ? "healthy" : word === "unknown" ? "unknown" : word === "pending" ? "pending" : lastFailed ? "failed" : status || last ? "unhealthy" : "not deployed";
  const calls = isObj(v.calls) ? Object.fromEntries(Object.entries(v.calls).flatMap(([k, t]) => (strings(t) ? [[k, strings(t)!]] : []))) : undefined;
  const actions = Array.isArray(v.actions) ? v.actions.flatMap((a) => (isObj(a) && str(a.name) && str(a.does) ? [{ name: str(a.name)!, does: str(a.does)!, ...(strings(a.inputs) ? { inputs: strings(a.inputs)! } : {}) }] : [])) : undefined;
  const incident = isObj(v.incident) && str(v.incident.opened_at) && str(v.incident.kind) && str(v.incident.detail) ? { opened_at: str(v.incident.opened_at)!, kind: str(v.incident.kind)!, detail: str(v.incident.detail)! } : undefined;
  const at = ms(last?.at);
  return {
    name,
    healthy,
    state,
    ...(str(last?.sha) ? { sha: str(last?.sha)! } : {}),
    ...(at !== undefined ? { deployed_at: at, deploys: [{ sha: str(last?.sha) ?? "", at, by: "", status: str(last?.state) ?? "unknown" }] } : {}),
    ...(str(v.owner) ? { owner: str(v.owner)! } : {}),
    ...(str(v.title) ? { title: str(v.title)! } : {}),
    ...(str(v.description) ? { does: str(v.description)! } : {}),
    ...(strings(v.sources) ? { sources: strings(v.sources)! } : {}),
    ...(calls && Object.keys(calls).length ? { calls } : {}),
    ...(actions?.length ? { actions } : {}),
    ...(str(v.url) ? { url: str(v.url)! } : {}),
    ...(incident ? { incident } : {}),
  };
}

const STAGES = new Set(["plan", "design", "build", "live"]);
/** A build record, as app_build_update keeps it. */
function buildRow(v: unknown): BuildRow | undefined {
  if (!isObj(v)) return undefined;
  const { name, title, task, stage, builder } = { name: str(v.name), title: str(v.title), task: str(v.task), stage: str(v.stage), builder: str(v.builder) };
  const updated = ms(v.updated_at);
  if (!name || !title || !task || !stage || !STAGES.has(stage) || (builder !== "fleet" && builder !== "claude") || updated === undefined) return undefined;
  const designs = Array.isArray(v.designs) ? v.designs.flatMap((d) => (isObj(d) && str(d.name) && str(d.does) && str(d.image) ? [{ name: str(d.name)!, does: str(d.does)!, image: str(d.image)! }] : [])) : undefined;
  const c = isObj(v.checks) ? v.checks : undefined;
  return {
    name,
    title,
    task,
    builder,
    stage: stage as BuildRow["stage"],
    updated_at: updated,
    kind: v.kind === "teammate" ? "teammate" : "app",
    ...(str(v.does) ? { does: str(v.does)! } : {}),
    ...(str(v.plan_url) ? { plan_url: str(v.plan_url)! } : {}),
    ...(designs?.length ? { designs } : {}),
    ...(str(v.design_task) ? { design_task: str(v.design_task)! } : {}),
    ...(str(v.picked) ? { picked: str(v.picked)! } : {}),
    ...(str(v.pr) ? { pr: str(v.pr)! } : {}),
    ...(c ? { checks: { code: c.code === true, review: c.review === true, setup: c.setup === true, live: c.live === true } } : {}),
  };
}

/** app_list's answer: a row per app with its build record on `build`, and a row of its own (`build_only`) for a build with nothing deployed yet. */
export function readApps(result: unknown): AppsData {
  if (!Array.isArray(result)) throw new Error("the apps platform answered no list of apps");
  const rows = result.filter(isObj);
  return { apps: rows.flatMap((r) => (r.build_only === true ? [] : (appRow(r) ?? []))), builds: rows.flatMap((r) => buildRow(r.build) ?? []) };
}

/** app_status's deploys: newest first, each as the row the Deploys list shows (the kind of generation stands for who made it). */
export function readDeploys(result: unknown): NonNullable<AppRow["deploys"]> {
  const rows = isObj(result) && Array.isArray(result.deploys) ? result.deploys : [];
  const word = { deploy: "Deploy", restart: "Restart", rollback: "Rollback" } as const;
  return rows.flatMap((d) => {
    if (!isObj(d)) return [];
    const at = ms(d.at);
    const kind = d.kind === "restart" || d.kind === "rollback" ? d.kind : "deploy";
    return at === undefined ? [] : [{ sha: str(d.sha) ?? "", at, by: word[kind], status: str(d.state) ?? "unknown" }];
  });
}

/** app_logs' answer: the app's newest lines. */
export function readLogs(result: unknown): string {
  const log = isObj(result) ? result.log : undefined;
  if (typeof log !== "string") throw new Error("the apps platform answered no log");
  return log;
}

/** A deploy still building its image: it goes on by itself once built. */
export const writeBuilding = (result: unknown): boolean => isObj(result) && result.building === true;

/** What a write tool answered, in words: the module's `detail` when it didn't act, else nothing. */
export function writeFailure(result: unknown): string | undefined {
  if (!isObj(result) || result.ok !== false) return undefined;
  return str(result.detail) ?? str(result.error) ?? "the apps platform did not do it";
}

/** Who opens it, in a few words; nothing when the app isn't shared at its own address. */
export function whoOpens(access?: AppAccess): string | undefined {
  if (!access?.host) return undefined;
  return access.default_role === "blocked" ? "People you add" : "Everyone signed in";
}

/** An app's address, where it is shared. */
export const sharedUrl = (access?: AppAccess): string | undefined => (access?.host ? `https://${access.host}` : undefined);

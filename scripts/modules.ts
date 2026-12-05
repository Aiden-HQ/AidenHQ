// Compiles modules + an instance into the Paperclip config, module apps, compose services and the catalog. Pure: scripts/compile.ts writes.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { retireImages, validateImages } from "./computers.ts";
import { validate } from "../kernel/src/writes.ts";
import { AUTH_PORT, checkPorts, edgeConfig, GATE_PORT, TEST_LISTENER_PORT } from "./edge.ts";
import { urlSettingProblem } from "../kernel/sdk/src/url-setting.ts";
import { numberProblem } from "../kernel/sdk/src/number-setting.ts";
import { isRefusal, MIN_GAP_MINUTES, maxGapMinutes, minGapOf, parseSchedule, refusalText } from "../kernel/sdk/src/schedule.ts";
import { SELECTOR_KEYS, type Selector } from "../kernel/sdk/src/selector.ts";
import { resolveResource } from "./compiler/authority.ts";
import { teammateNameProblem } from "../kernel/sdk/src/teammate-name.ts";
import { faceKitProblem, type FaceKit } from "../kernel/sdk/src/face-kit.ts";
import { MAX_CHECK_MIN, ROUTABLE_CONNECTION } from "../services/computer/lib.ts";
import { OWNER_TOOLS } from "../services/board/src/mcp-tools.ts";
import { generateCompose, ownEndpoint, ownSecrets, subnetFor, type LocalBuild } from "./compiler/services.ts";
import { builderOf } from "../services/computer/builder.ts";
import { capabilityProblems, conflictProblems, danglingBindings } from "./compiler/bindings.ts";
import { checkCapabilities } from "./compiler/capabilities.ts";
import { CONNECTOR_MODULE, CONNECTOR_SERVICE, expandUpstreams } from "./compiler/upstream.ts";
import { current, MANIFEST_KEYS, moduleName } from "./compiler/authority.ts";
import type { Fetch } from "./compiler/sources.ts";
import { browseMarketplaces, checkout, forkBase, forksOf, hostFetch, marketplaceEntries, marketplacesOf, OFFICIAL, onFork, pinsOf, remoteModules, THIRD_PARTY, withLibrary } from "./compiler/sources.ts";
import { effective } from "./compiler/release.ts";
import { compilePoints } from "./compiler/points.ts";
import { checkAppSources, sourceSecret, warehouseWriters } from "./compiler/warehouse.ts";
import { APPS_FILE, appsOf, convertFeedback, feedbackRoutine, homesOf, moduleFor, OWNER_FIELDS, splitApp } from "./compiler/apps-move.ts";
import { gateMode } from "../kernel/src/gates.ts";
import { NAME as LISTED_NAME } from "../kernel/src/listed-connections.ts";
import { oldShape, validate as validateShip } from "../modules/ship/service/src/settings.ts";
import { parseRepos } from "../kernel/sdk/src/maintained-repos.ts";
import { KINDS as CHECK_KINDS } from "../kernel/src/checkjobs.ts";
import { KERNEL_KINDS, KERNEL_ROLES, repoKey } from "../kernel/src/kinds.ts";
import { serviceBaseTag } from "./service-base.ts";
import { takesSecurityPrs } from "../kernel/src/security-prs.ts";
import { teamProblems, weightsOf } from "../kernel/src/team-routing.ts";
import { gatesAny, readConfig as readCodeReview } from "../modules/code-review/service/src/config.ts";

export type Obj = Record<string, any>;
const PROFILES = ["trusted", "untrusted", "code-exec"];
// handbook_fork: a module agent's handbook is the instance's agents/<key>/AGENTS.md; `connections` merge over the module's before grants resolve.
// `all`: one install-wide list beside the per-agent ones (overrides.all.skills.add: skills every agent gets).
const OVERRIDABLE = { all: ["skills"], agents: ["model", "reasoning_effort", "engine", "timeout_sec", "computer", "graded", "heartbeat", "max_parallel", "handbook_fork", "connections", "skills", "name"], routines: ["schedules", "model"] };
const kernelJson = (f: string): Obj => JSON.parse(readFileSync(new URL(`../kernel/${f}`, import.meta.url), "utf8"));
const KERNEL_SETTINGS = kernelJson("settings.json");
const KERNEL_DEFAULTS = kernelJson("defaults.json");
/** Check jobs' computers (code review, CI), apart from agent `computers_max`: a check's box mostly waits on model calls. */
export const CHECK_COMPUTERS_MAX = 32;
const SETTING = /\$\{settings\.([A-Za-z0-9_]+)\}/g;
/** Team's own pages under #/team/ (the board's parseRoute): no teammate takes one of these keys. */
const TEAM_PAGES = new Set(["hire", "agents", "modules", "m"]);
const CHAT_FIELDS = ["model", "reasoning", "tools", "deadline_s", "telegram"];
const CHAT_DEFAULTS = { model: "role:chat", reasoning: "low", deadline_s: 8, telegram: false };
// A tool whose name says it deletes (Jira's camelCase too) must be tagged `destructive`; `write` never grants one, only naming it does.
const DESTRUCTIVE_NAME = /delete|trash|remove|purge/i;
/** Write tools incl. destructive (untrusted and handbook checks treat both as writes). */
export const writeTools = (c: Obj) => [...(c?.tools?.write ?? []), ...(c?.tools?.destructive ?? [])];
/** Tools a read shorthand reaches: `read` less those also tagged `named`. */
export const readTools = (c: Obj) => (c?.tools?.read ?? []).filter((t: string) => !(c?.tools?.named ?? []).includes(t));
export const KERNEL_URL = "http://10.231.0.1:3130";

const readYaml = (path: string) => YAML.parse(readFileSync(path, "utf8")) ?? {};
const fail = (msg: string): never => { throw new Error(msg); };

// The YAML selector (kernel/sdk/src/selector.ts) of a routine's `event:` and a module's `subscribes:`; a `{ setting, path }` resource resolves here so a reader can't widen the owner's settings at run time.
const SELECTOR_LISTS = ["kind", "author", "label", "contains"] as const;
function selectorOf(at: string, s: Obj, settings: Obj, ev?: Obj): Omit<Selector, "connection"> {
  if (!s || typeof s !== "object" || Array.isArray(s)) fail(`${at} is a selector (${SELECTOR_KEYS.join(", ")})`);
  for (const k of Object.keys(s)) if (!(SELECTOR_KEYS as readonly string[]).includes(k)) fail(`${at}: ${k} isn't a selector key (${SELECTOR_KEYS.join(", ")})`);
  const r = s.resource;
  if (r && typeof r === "object" && !Array.isArray(r) && typeof r.setting === "string") {
    for (const seg of String(r.path ?? "").split(".").filter(Boolean)) if (!/^([^[\]]*)(\[\])?$/.test(seg)) fail(`${at}.resource.path: ${seg} is a field or field[]`);
  }
  const resource = resolveResource(r, settings);
  if (resource === undefined) fail(`${at}.resource is "*", a name, a list of names or { setting, path }`);
  const out: Omit<Selector, "connection"> = { resource: resource as string[] | "*" };
  const allowed = (key: string) => ev == null || (ev.filter ?? []).includes(key) || fail(`${at}.${key} isn't a filter key of its connection (${(ev.filter ?? []).join(", ")})`);
  for (const k of SELECTOR_LISTS) {
    if (s[k] === undefined) continue;
    const list = [s[k]].flat();
    if (!list.length || list.some((x) => typeof x !== "string" || !x)) fail(`${at}.${k} is a value or a list of ${k === "contains" ? "words" : "values"}`);
    allowed(k);
    if (k === "kind" && ev) for (const x of list) if (!(ev.kinds ?? []).includes(x)) fail(`${at}.kind: ${x} isn't one of its connection's events.kinds`);
    out[k] = list;
  }
  if (s.bot !== undefined) {
    if (typeof s.bot !== "boolean") fail(`${at}.bot is true or false`);
    allowed("bot");
    out.bot = s.bot;
  }
  if (s.data !== undefined) {
    const d = s.data;
    if (!d || typeof d !== "object" || Array.isArray(d) || !Object.keys(d).length || Object.values(d).some((v) => !(v === null || ["string", "number", "boolean"].includes(typeof v)))) fail(`${at}.data is { key: a string, number, boolean or null }`);
    for (const k of Object.keys(d)) allowed(`data.${k}`);
    out.data = { ...d };
  }
  if (s.history !== undefined) {
    if (s.history !== true) fail(`${at}.history is true`);
    out.history = true;
  }
  return out;
}

/** An event routine (`event: <selector>`, kernel/src/events.ts): read by its own agent via routine_events, never a webhook; a schedule must not leave the 3-day log (events.ts RETENTION) unread between runs. */
const EVENT_SUFFIX = "New events for this routine: read them with routine_events, ack each page you finish, then follow the routine above.";
const RETENTION_MINUTES = 3 * 24 * 60;
function eventRoutine(key: string, r: Obj, paperclip: Obj, settings: Obj) {
  const e = r.event;
  const at = `routine ${key}: event`;
  if (!e || typeof e !== "object" || Array.isArray(e)) fail(`${at} is a selector ({ connection, resource, kind, ... })`);
  if (e.filter !== undefined) fail(`${at}.filter is gone: put its keys on event itself`);
  if (r.webhook) fail(`${at} and webhook can't both be set`);
  if (r.wake !== undefined && r.wake !== "live") fail(`routine ${key}: wake is live`);
  if (typeof e.connection !== "string" || !e.connection || e.connection.endsWith("?")) fail(`${at}.connection is a connection's name, or *`);
  const ev = e.connection === "*" ? undefined : (paperclip.mcp_servers[e.connection]?.events ?? fail(`${at}: connection ${e.connection} declares no events`));
  const { connection: _c, ...rest } = e;
  const selector: Selector = { connection: e.connection, ...selectorOf(at, rest, settings, ev) };
  const tools = paperclip.agents[r.agent]?.enabled_tools ?? {};
  const names = ev ? [e.connection] : Object.keys(paperclip.mcp_servers).filter((c) => paperclip.mcp_servers[c].events);
  if (!names.some((c) => paperclip.mcp_servers[c].events.reads.some((t: string) => (tools[c] ?? []).includes(t)))) fail(`${at}: agent ${r.agent} holds none of ${ev ? `${e.connection}'s ${ev.reads.join(", ")}` : "an event connection's reads tools"} (it can only subscribe to what it may read)`);
  // A routine run holds platform authority (admission): one fired by outside text (Slack, GitHub) never does.
  if ((paperclip.agents[r.agent]?.roles ?? []).includes("kernel.platform-engineer")) fail(`${at}: agent ${r.agent} holds kernel.platform-engineer; an event routine runs as an agent without it`);
  if (!(tools.paperclip_tasks ?? []).includes("routine_events")) fail(`${at}: agent ${r.agent} doesn't hold paperclip_tasks.routine_events, the one way a run reads its events`);
  const crons = (r.schedules ?? []).map((s: Obj) => String(s.cron));
  // The event log keeps 72 elapsed hours, so the gap is measured as real instants in the routine's zone (a routine's schedules
  // share one zone, checked in expandSchedules), never as zone-less clock times across a daylight-saving change.
  const tz = String(r.schedules?.[0]?.timezone ?? settings.timezone ?? "UTC");
  const gap = crons.length ? maxGapMinutes(crons, tz) : null;
  if (gap !== null && gap > RETENTION_MINUTES) fail(`${at}: its schedule would gap ${Math.round(gap / 60)} hours between runs, longer than the 3 days (72 hours) the event log keeps (run it at least every 3 days, or drop the schedule)`);
  r.event = selector;
  r.live = r.wake === "live" || !crons.length;
  delete r.wake;
  r.concurrency = "skip_if_active";
  r.description = `${String(r.description ?? "").trimEnd()}\n\n${EVENT_SUFFIX}`;
}

/**
 * A recipe's event read (checked after the overrides, before eventRoutine): the connection is one of its `needs` modules' and its
 * `uses` already lists a tool that may read it (what the install plan discloses), it runs on its schedule only (a live run shows
 * the plan no cron), and its run's routine_events comes from this declaration, never from `uses`.
 */
function recipeEvent(key: string, r: Obj, paperclip: Obj, needs: string[]) {
  const at = `routine ${key}: a recipe's event`;
  const c = r.event?.connection;
  const conn = typeof c === "string" ? paperclip.mcp_servers[c] : undefined;
  if (!conn?.events || !needs.some((n: string) => n.replace(/\?$/, "") === conn.module)) fail(`${at} reads a connection of a module in its needs`);
  if (r.wake !== undefined || r.after_connect !== undefined || r.after_setup !== undefined || !r.schedules?.length) fail(`${at} is read on its schedule: a schedule, and no wake, after_connect or after_setup`);
  if (!conn.events.reads.some((t: string) => (r.tools[c] ?? []).includes(t))) fail(`${at} reads ${c}, so its uses lists one of ${conn.events.reads.join(", ")}`);
  const held = paperclip.agents[r.agent].enabled_tools?.paperclip_tasks ?? [];
  if ((r.tools.paperclip_tasks ?? []).includes("routine_events")) fail(`${at} gives its run routine_events itself: leave paperclip_tasks: read and routine_events out of uses`);
  if (!held.includes("routine_events")) fail(`${at}: agent ${r.agent} doesn't hold paperclip_tasks.routine_events`);
  r.tools = { ...r.tools, paperclip_tasks: [...(r.tools.paperclip_tasks ?? []), "routine_events"].sort() };
}

/**
 * Root-stack reach each module still has until its kernel route lands (compiler/services.ts `Legacy`). Closed: lists only shrink (modules.test.ts pins them); `until` is the unit that removes the entry.
 * links: root services/networks a module shares (backplane: the kernel's listener for services without egress). A source writer's warehouse network is no legacy link (compiler/warehouse.ts).
 */
export const LEGACY_LINKS: Record<string, { until: string; to: string[] }> = {
  "chat-lane": { until: "3a", to: ["board"] },
  grading: { until: "4a", to: ["board"] },
  "fleet-steward": { until: "4c", to: ["apps-mcp"] },
  monitoring: { until: "4c", to: ["board"] },
  tasks: { until: "3e", to: ["backplane"] },
  meetings: { until: "4c", to: ["backplane"] },
  security: { until: "4c", to: ["paperclip"] },
};
/** Root secrets a module's services may mount, until the same units. Closed. */
export const LEGACY_SECRETS: Record<string, string[]> = {
  tasks: ["board_internal_token"],
  google: ["gateway_source_key"],
  jira: ["gateway_source_key"],
  warehouse: ["gateway_source_key"],
};
/** Host variables (the host's .env, never instance.yaml: they decide whose words count and where links point). Closed. */
export const LEGACY_HOST_ENV: Record<string, string[]> = {
  "channel-telegram": ["TELEGRAM_OWNER_CHAT_ID", "TELEGRAM_TASK_URL"],
  "chat-lane": ["AIDENHQ_GATEWAY_URL", "TELEGRAM_OWNER_CHAT_ID"],
  google: ["BOARD_LAN_URL", "GOOGLE_CALENDAR_ID", "AIDENHQ_GATEWAY_URL"],
  jira: ["AIDENHQ_GATEWAY_URL"],
  tasks: ["AIDENHQ_GATEWAY_URL"],
  slack: ["SLACK_CLIENT_ID"],
};
/** Root services a product module's endpoints may still name, until the unit moves them into the module. Closed. */
export const LEGACY_ENDPOINTS: Record<string, { until: string; to: string[] }> = { "apps-platform": { until: "4c", to: ["apps-mcp"] } };
/** Networks the ops shell makes (ops/units/aidenhq-ci-net.service). */
export const OPS_NETWORKS: Record<string, string> = { ci: "aidenhq-ci" };
const legacyOf = (name: string) => ({ links: LEGACY_LINKS[name]?.to, secrets: LEGACY_SECRETS[name], hostEnv: LEGACY_HOST_ENV[name], opsNetwork: OPS_NETWORKS[name] });

/** Renamed connections: a saved instance override of the old name carries over with a warning. */
const RENAMED_CONNECTIONS: Record<string, string> = { "server-manager": "server_manager" };

/** Removed spend settings: an instance or module still setting one fails compile naming the replacement (spendGone). */
const SPEND_GONE = "is gone: one install limit, spend_day_usd / spend_month_usd, and settings.task_usd per task";

/** An agent's `chat:` block, checked, with defaults; every lane tool must be one of its own granted tools. */
export function chatBlock(key: string, c: Obj, tools: Obj) {
  if (!c || typeof c !== "object" || Array.isArray(c)) fail(`agent ${key}: chat must be a map (${CHAT_FIELDS.join(", ")})`);
  for (const f of Object.keys(c)) if (!CHAT_FIELDS.includes(f)) fail(`agent ${key}: chat: unknown field ${f} (known: ${CHAT_FIELDS.join(", ")})`);
  const out = { ...CHAT_DEFAULTS, ...c, tools: c.tools ?? [] };
  if (typeof out.model !== "string" || !out.model) fail(`agent ${key}: chat.model must be a model id`);
  if (!["off", "low"].includes(out.reasoning)) fail(`agent ${key}: chat.reasoning must be off or low`);
  if (!(Number(out.deadline_s) >= 2 && Number(out.deadline_s) <= 30)) fail(`agent ${key}: chat.deadline_s must be 2 to 30`);
  if (typeof out.telegram !== "boolean") fail(`agent ${key}: chat.telegram is true or false`);
  if (!Array.isArray(out.tools)) fail(`agent ${key}: chat.tools must be a list of "connection.tool"`);
  // `connection?.tool` is only for a connection the agent's own grant marks `connection?` too: it is dropped while that module is off.
  const kept: string[] = [];
  for (const t of out.tools) {
    const [conn, tool] = String(t).split(".");
    const optional = !!conn?.endsWith("?"), name = optional ? conn!.slice(0, -1) : conn!;
    if (!tool) fail(`agent ${key}: chat tool ${t} isn't one of its granted tools (write it as connection.tool)`);
    if (optional && !tools[name]) continue;
    if (!tools[name]?.includes(tool)) fail(`agent ${key}: chat tool ${t} isn't one of its granted tools (write it as connection.tool)`);
    kept.push(`${name}.${tool}`);
  }
  out.tools = kept;
  return out;
}

export function grantEntry(key: string, a: Obj, routines: Obj = {}) {
  // A team member runs its team record's routines (their tasks are routed to it), with their own models.
  const runs = (r: Obj) => r.agent === key || (a.member_of !== undefined && r.agent === a.member_of);
  const ids = [a.model, ...(a.models ?? []), ...Object.values(routines).filter(runs).map((r: Obj) => r.model)];
  const models = [...new Set(ids.filter((m) => typeof m === "string" && m.trim()).map((m) => m.replace(/^openrouter\//, "")))];
  // Frozen into each job at admission (kernel/src/admission.ts); a recipe's routine also carries its tools.
  const own = Object.entries(routines).filter(([, r]: [string, Obj]) => runs(r) && (r.model || r.reasoning_effort || r.tools));
  return {
    // The module that declares it: a module's code works the tasks its own agents made (kernel modtasks.ts).
    name: a.name, ...(a.module ? { module: a.module } : {}), ...(a.listed ? { listed: a.listed } : {}), models, graded: a.graded === true, ...(a.jobcaps?.length ? { jobcaps: a.jobcaps } : {}), ...(a.feedback_for ? { feedback_for: a.feedback_for } : {}),
    profile: a.profile ?? "crew", ...(a.reports_to ? { reports_to: a.reports_to } : {}), ...(a.engine ? { engine: a.engine } : {}), ...(a.engines ? { engines: a.engines } : {}), ...(a.model ? { model: a.model.replace(/^openrouter\//, "") } : {}), ...(a.reasoning_effort ? { effort: a.reasoning_effort } : {}),
    max_parallel: a.max_parallel ?? 1, ...(a.web_search ? { web_search: a.web_search } : {}), ...(own.length ? { routines: Object.fromEntries(own.map(([k, r]) => [k, { ...(r.model ? { model: r.model.replace(/^openrouter\//, "") } : {}), ...(r.reasoning_effort ? { effort: r.reasoning_effort } : {}), ...(r.tools ? { tools: r.tools, ...(r.web ? { web: true } : {}) } : {}) }])) } : {}),
    ...(a.team ? { team: { name: a.team.name, members: a.team.members, weights: a.team.weights } } : {}),
    ...(a.member_of !== undefined ? { member_of: a.member_of, repos: a.repos ?? [] } : {}),
  };
}
const RECIPE_GROUPS = ["start-your-day", "code", "follow-ups", "meetings", "week"];
const RECIPE_SAMPLE_MAX = 400;
const MODULE_KINDS = ["recipe"];

/** A recipe (`kind: recipe`): exactly one routine and nothing of its own beyond `needs`/`uses`/`web_search`; it runs as an existing agent with only the tools in `uses` (recipeTools). Official recipes require a sample of what they send. */
function recipeShape(name: string, def: Obj, tier: string) {
  const at = `module ${name}`;
  if (def.kind == null) {
    for (const k of ["needs", "uses", "web_search", "group", "sample"]) if (def[k] != null) fail(`${at}: ${k} is a recipe's (kind: recipe)`);
    return;
  }
  if (!MODULE_KINDS.includes(def.kind)) fail(`${at}: kind is recipe, or absent for a module`);
  for (const k of ["agents", "services", "apps", "connections"]) if (def[k] != null) fail(`${at}: a recipe has no ${k} of its own: it runs one routine as an existing agent`);
  const routines = Object.keys(def.routines ?? {});
  if (routines.length !== 1) fail(`${at}: a recipe has exactly one routine (it has ${routines.length})`);
  if (!Array.isArray(def.needs) || def.needs.some((n: unknown) => typeof n !== "string" || !/^[a-z0-9][a-z0-9-]*\??$/.test(n))) fail(`${at}: needs is a list of connection module names (name? when optional)`);
  if (!def.uses || typeof def.uses !== "object" || Array.isArray(def.uses) || !Object.keys(def.uses).length) fail(`${at}: uses maps each connection its run calls to read or a list of tools`);
  for (const [c, g] of Object.entries<unknown>(def.uses)) {
    if (!/^[a-z0-9][a-z0-9_-]*\??$/.test(c)) fail(`${at}: uses: ${c} isn't a connection name`);
    if (g !== "read" && !(Array.isArray(g) && g.length && g.every((t) => typeof t === "string" && /^[\w.-]{1,100}$/.test(t)))) fail(`${at}: uses.${c} is read or a list of tools`);
  }
  if (def.web_search != null && def.web_search !== true) fail(`${at}: web_search is true (its run searches the web), or absent`);
  if (def.group != null && !RECIPE_GROUPS.includes(def.group)) fail(`${at}: group is one of ${RECIPE_GROUPS.join(", ")}`);
  if (def.sample != null && (typeof def.sample !== "string" || def.sample.length > RECIPE_SAMPLE_MAX)) fail(`${at}: sample is text of at most ${RECIPE_SAMPLE_MAX} characters`);
  if (tier === "official" && !String(def.sample ?? "").trim()) fail(`${at}: an official recipe shows a sample of what it sends (sample:)`);
}

/** A recipe routine's tools (kernel admission): `uses` against what the agent holds; a listed tool the agent lacks fails, `connection?` drops when it holds nothing there. */
function recipeTools(key: string, uses: Obj, agent: string, held: Obj, conns: Obj): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [raw, g] of Object.entries<any>(uses)) {
    const c = raw.replace(/\?$/, "");
    const mine: string[] = held[c] ?? [];
    if (!mine.length) {
      if (raw.endsWith("?")) continue;
      fail(`routine ${key}: its recipe uses ${c}, but ${agent} holds no ${c} tools`);
    }
    const list = g === "read" ? mine.filter((t) => readTools(conns[c]).includes(t)) : g;
    for (const t of list) if (!mine.includes(t)) fail(`routine ${key}: its recipe uses ${c}.${t}, which ${agent} doesn't hold`);
    if (!list.length) fail(`routine ${key}: its recipe reads ${c}, but ${agent} holds no ${c} read tools`);
    out[c] = [...new Set<string>(list)].sort();
  }
  return out;
}
const recipeSchedule = (def: Obj) => { const sc = (Object.values<Obj>(def.routines ?? {})[0]?.schedules ?? [])[0]; return typeof sc?.schedule === "string" ? { schedule: sc.schedule } : {}; };
// Mirrors kernel/src/admission.ts PROFILES.
const JOB_PROFILES = ["crew", "engineer", "check", "session"];

/** Agent fields compile derives, never taken from a module's manifest. */
const COMPILED_AGENT_FIELDS = ["member_of", "team", "repos", "handbook_line", "instructions", "instructions_extra", "module", "tier"];

/** The prefix of a webhook routine's signing secret files (`<prefix>_url`, `<prefix>_secret`): its module and routine key. */
export const webhookSecrets = (module: string, routine: string) => `${module}_${routine}_webhook`.replace(/-/g, "_");

const ENGINE_FIELDS = ["kind", "bin", "live_input", "label", "effort_key", "model_prefix", "gateway", "box", "state", "reset", "seed", "default", "tools"];
const relPath = (p: string) => typeof p === "string" && p && !p.split("/").includes("..") && !/^\/\//.test(p);
/** A module's `providers.engine`: engine kinds the runner runs in the job's agent computer (only `box: true` runs); the rest is data the runner reads. `tools: code` connections are typed files the kernel generates per task (kernel/src/codemode.ts). `tree` is the checkout the module is applied from. Returns config/engines.json entries by kind. */
export function engineEntries(name: string, def: Obj, root: string, productDir: string, tree: { name: "product" | "instance" | "sources"; dir: string } = { name: "product", dir: productDir }) {
  const out: Obj = {};
  for (const e of [def.providers?.engine ?? []].flat()) {
    const where = `module ${name}: engine ${e?.kind}`;
    for (const f of Object.keys(e ?? {})) if (!ENGINE_FIELDS.includes(f)) fail(`${where}: unknown field ${f} (known: ${ENGINE_FIELDS.join(", ")})`);
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(e?.kind ?? "")) fail(`module ${name}: an engine needs a kind (a-z, 0-9, -)`);
    if (!relPath(e.bin) || e.bin.startsWith("/") || !existsSync(join(root, e.bin))) fail(`${where}: bin must be a file in the module`);
    if (e.state != null && !["task", "shared"].includes(e.state)) fail(`${where}: state is task or shared`);
    for (const r of e.reset ?? []) if (!relPath(r) || r.startsWith("/")) fail(`${where}: reset names paths in its state folder`);
    for (const s of e.seed ?? []) if (!relPath(s?.from) || !relPath(s?.to) || s.to.startsWith("/") || !existsSync(s.from.startsWith("/") ? join(productDir, s.from) : join(root, s.from))) fail(`${where}: seed entries are { from, to }: an existing module (or /product) path into the state folder`);
    // A product path is the product's own engines' only: another module's seed copies its own files, never the host checkout's.
    if (tree.name !== "product" && (e.seed ?? []).some((s: Obj) => s.from.startsWith("/"))) fail(`${where}: a seed's from is a path in the module itself (only the product's engines seed from /product paths)`);
    if ((e.reset || e.seed) && !e.state) fail(`${where}: reset and seed need a state folder`);
    if (e.tools != null && e.tools !== "code") fail(`${where}: tools is code (or left out: an MCP list)`);
    if (e.tools === "code" && e.state !== "task") fail(`${where}: tools: code needs a per-task state folder (state: task), where its tool files are generated`);
    const dir = relative(tree.dir, root);
    out[e.kind] = { ...e, module: name, tree: tree.name, dir, bin: join(dir, e.bin), live_input: e.live_input === true };
  }
  return out;
}

const PROVIDER_FIELDS = ["id", "label", "adapter", "signin", "default"];
/** A module's `providers.models`: each an `adapter` file the kernel loads into its gateway (exports createAdapter: kernel/src/gateway/providers.ts) plus a `signin`; `default: true` is the pick when none was chosen. Returns config/providers.json by id. */
function providerEntries(name: string, def: Obj, root: string, productDir: string) {
  const out: Obj = {};
  for (const p of [def.providers?.models ?? []].flat()) {
    const where = `module ${name}: model provider ${p?.id}`;
    for (const f of Object.keys(p ?? {})) if (!PROVIDER_FIELDS.includes(f)) fail(`${where}: unknown field ${f} (known: ${PROVIDER_FIELDS.join(", ")})`);
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(p?.id ?? "")) fail(`module ${name}: a model provider needs an id (a-z, 0-9, -)`);
    for (const f of ["adapter", "signin"]) if ((f === "adapter" || p[f] != null) && (!relPath(p[f]) || p[f].startsWith("/") || !existsSync(join(root, p[f])))) fail(`${where}: ${f} must be a file in the module`);
    if (p.default != null && typeof p.default !== "boolean") fail(`${where}: default is true or false`);
    out[p.id] = { ...p, module: name, dir: relative(productDir, root) };
  }
  return out;
}

const JOBCAP_FIELDS = ["id", "connection", "tools", "prompt", "tool_timeout_s", "read_url", "read_secret"];
/** A module's `jobcaps:`: what a runner job may read of a connection via kernel /c/<connection>/mcp (kernel/src/proxy.ts). `read_url`/`read_secret` (optional, never on a connector-served connection) bridge to a module service's MCP endpoint (the kernel resolves the container address and forwards the vault file as bearer). Returns config/jobcaps.json by id. */
export function jobcapEntries(name: string, def: Obj) {
  const out: Obj = {};
  for (const j of def.jobcaps ?? []) {
    const where = `module ${name}: jobcap ${j?.id}`;
    for (const f of Object.keys(j ?? {})) if (!JOBCAP_FIELDS.includes(f)) fail(`${where}: unknown field ${f} (known: ${JOBCAP_FIELDS.join(", ")})`);
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(j?.id ?? "")) fail(`module ${name}: a jobcap needs an id (a-z, 0-9, -)`);
    if (!/^[a-z0-9_]{1,40}$/.test(j.connection ?? "")) fail(`${where}: connection must be a name (a-z, 0-9, _)`);
    const tools = j.tools === "read" ? readTools(def.connections?.[j.connection] ?? fail(`${where}: tools: read, but ${name} has no connection ${j.connection}`)) : j.tools;
    if (!Array.isArray(tools) || !tools.length || tools.some((t) => typeof t !== "string" || !t)) fail(`${where}: tools must list its tools (or be read)`);
    const writes = writeTools(def.connections?.[j.connection]).filter((t) => tools.includes(t));
    if (writes.length) fail(`${where}: a jobcap reads only; ${writes.join(", ")} ${writes.length === 1 ? "is a write" : "are writes"}`);
    // A connector-served connection has no read endpoint: the jobcap only grants its reads through the kernel.
    if ((j.read_url == null) !== (j.read_secret == null)) fail(`${where}: read_url and read_secret go together`);
    if (j.read_url != null) {
      ownEndpoint(name, def, j.read_url, `jobcaps.${j.id}.read_url`);
      if (!/^[a-z0-9_]+_mcp(_read)?_token$/.test(j.read_secret)) fail(`${where}: read_secret must name a <service>_mcp_token or <service>_mcp_read_token`);
    }
    if (j.tool_timeout_s != null && !(Number.isInteger(j.tool_timeout_s) && j.tool_timeout_s > 0 && j.tool_timeout_s <= 600)) fail(`${where}: tool_timeout_s is 1-600`);
    out[j.id] = { connection: j.connection, ...(j.read_url != null ? { url: j.read_url, bearer_secret: j.read_secret } : {}), tools: [...tools], ...(j.tool_timeout_s ? { tool_timeout_s: j.tool_timeout_s } : {}), ...(j.prompt ? { prompt: String(j.prompt) } : {}) };
  }
  return out;
}

export function frontmatter(text: string) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  return m ? { meta: YAML.parse(m[1]!) ?? {}, body: text.slice(m[0].length) } : { meta: {}, body: text };
}

const shapeOf = (v: unknown) => (Array.isArray(v) ? "list" : v && typeof v === "object" ? "map" : typeof v);

/** The comment above each setting key in module.yaml, as one line: the board's help. */
function settingDocs(file: string): Record<string, string> {
  const map = YAML.parseDocument(readFileSync(file, "utf8")).get("settings", true) as Obj | undefined;
  // The first key's comment is attached to the map itself.
  return Object.fromEntries((map?.items ?? []).map((p: Obj, i: number) => [String(p.key?.value ?? p.key), (p.key?.commentBefore ?? (i === 0 ? map!.commentBefore : "") ?? "").replace(/^ ?/gm, "").replace(/\s*\n\s*/g, " ").trim()]));
}

/** An official module documents every setting: the comment above it is the help on the board and in the owner's Claude. */
function requireDocs(name: string, file: string, def: Obj) {
  const docs = settingDocs(file);
  const bare = Object.keys(def.settings ?? {}).filter((k) => !docs[k]);
  if (bare.length) fail(`module ${name}: settings ${bare.join(", ")} need a comment above them in module.yaml (it is their help on the board)`);
  const untitled = Object.entries<Obj>(def.settings ?? {}).filter(([, d]) => !d?.title).map(([k]) => k);
  if (untitled.length) fail(`module ${name}: settings ${untitled.join(", ")} need a title: in module.yaml (a few words: the label the board and teammates' cards show)`);
}

interface NumberBounds { min?: number; max?: number; whole?: boolean; exclusiveMin?: boolean }
export function numberBounds(d: Obj | undefined): NumberBounds | undefined {
  if (!d) return undefined;
  const b: NumberBounds = { ...(typeof d.min === "number" ? { min: d.min } : {}), ...(typeof d.max === "number" ? { max: d.max } : {}), ...(d.whole === true ? { whole: true } : {}), ...(d.exclusiveMin === true ? { exclusiveMin: true } : {}) };
  return Object.keys(b).length ? b : undefined;
}

/** A setting's `pattern` (anchored regex its value must match) and `when` ({ <setting>: <value> }: applies only in that mode). */
function settingRules(name: string, def: Obj) {
  for (const [key, d] of Object.entries<Obj>(def.settings ?? {})) {
    const where = `module ${name}: settings.${key}`;
    for (const n of ["min", "max"]) if (d?.[n] != null && (typeof d[n] !== "number" || !Number.isFinite(d[n]))) fail(`${where}: ${n} is a number`);
    if (d?.min != null && d?.max != null && d.min > d.max) fail(`${where}: min is at most max`);
    for (const f of ["whole", "exclusiveMin"]) if (d?.[f] != null && typeof d[f] !== "boolean") fail(`${where}: ${f} is true or false`);
    if (d?.pattern != null) {
      if (typeof d.pattern !== "string" || !/^\^.*\$$/.test(d.pattern)) fail(`${where}: pattern is an anchored regex (^…$)`);
      try { new RegExp(d.pattern); } catch { fail(`${where}: pattern is not a regex`); }
    }
    if (d?.when != null) {
      if (typeof d.when !== "object" || Array.isArray(d.when) || !Object.keys(d.when).length) fail(`${where}: when is { <setting>: <value> }`);
      for (const k of Object.keys(d.when)) if (!(k in def.settings)) fail(`${where}: when names ${k}, which is not one of the module's settings`);
    }
    if (d?.title != null && (typeof d.title !== "string" || !d.title.trim() || d.title.length > 40)) fail(`${where}: title is a short name for the board (1-40 characters)`);
    if (d?.entry != null && !/^[a-z][a-z0-9_]{0,40}$/.test(String(d.entry))) fail(`${where}: entry is the map field its list entries are checked by (a-z, 0-9, _)`);
    if (d?.editable != null && typeof d.editable !== "boolean") fail(`${where}: editable is true or false (the board's entry-list editor, for a list of entries)`);
    if (d?.editable === true && (d?.type !== "array" || d?.entry == null)) fail(`${where}: editable needs type: array and entry: <field>`);
  }
}

/** settings.computers_max where unset: one box per 1.5 GB of RAM (boxes mostly wait on model calls: 0.3 to 0.45 GB each), 4 to 64. */
export const defaultComputersMax = (totalBytes = totalmem()) => Math.min(64, Math.max(4, Math.floor(totalBytes / 2 ** 30 / 1.5)));

function settingDefs(file: string, def: Obj) {
  const docs = settingDocs(file);
  return Object.fromEntries(Object.entries(def.settings ?? {}).filter(([k]) => !/token|secret|password/i.test(k)).map(([k, d]: [string, any]) => [k, { ...(d && "default" in d ? { default: d.default } : {}), ...(d?.values ? { values: d.values } : {}), ...(d?.required ? { required: true } : {}), ...(d?.type ? { type: d.type } : {}), ...(d?.host ? { host: d.host } : {}), ...(d?.pattern ? { pattern: d.pattern } : {}), ...(d?.entry ? { entry: String(d.entry) } : {}), ...(d?.editable === true ? { editable: true } : {}), ...(d?.when ? { when: d.when } : {}), ...(d?.writers ? { writers: [d.writers].flat().map(String) } : {}), ...(d?.title ? { title: String(d.title) } : {}), ...numberBounds(d), ...(docs[k] ? { doc: docs[k] } : {}) }]));
}

/** modules/marketplace.json: the modules this product ships. A remote source belongs in a third-party marketplace (instance.yaml marketplaces:). */
function readMarketplace(productDir: string) {
  const file = join(productDir, "modules", "marketplace.json");
  if (!existsSync(file)) fail("modules/marketplace.json is missing");
  const m = JSON.parse(readFileSync(file, "utf8"));
  const plugins = marketplaceEntries(m, "modules/marketplace.json");
  for (const p of plugins) {
    if (typeof p.source === "string" && p.source !== `./${p.name}`) fail(`modules/marketplace.json: ${p.name}: source is ${p.source}, expected ./${p.name}`);
    if (typeof p.source !== "string") fail(`modules/marketplace.json: ${p.name}: a remote source belongs in a third-party marketplace (instance.yaml marketplaces:)`);
  }
  return { ...m, plugins };
}

/** Every module of marketplace.json, third-party marketplaces and the instance's local modules (tier `local`), in name order; names are unique; module.yaml is strict, the same schema for every tier. */
function discover(productDir: string, instance: Obj, fetch: Fetch, instanceDir: string) {
  const dir = join(productDir, "modules");
  const plugins = readMarketplace(productDir).plugins;
  const listed = new Set(plugins.map((p: Obj) => p.name));
  for (const name of readdirSync(dir)) {
    if (existsSync(join(dir, name, "module.yaml")) && !listed.has(name)) fail(`modules/${name} is not in modules/marketplace.json`);
  }
  const out = new Map<string, Obj>();
  for (const p of [...plugins].sort((a: Obj, b: Obj) => a.name.localeCompare(b.name))) {
    const { name } = p;
    const root = join(dir, name);
    const file = join(root, "module.yaml");
    if (!existsSync(file)) fail(`modules/marketplace.json: ${name} has no module.yaml`);
    const def = readYaml(file);
    if (def.name !== name) fail(`modules/${name}/module.yaml: name is ${def.name}, expected ${name}`);
    out.set(name, { name, root, def, marketplace: OFFICIAL, tier: "official" });
  }
  // An official module the instance runs from its own fork: the fork's tree on the official folder, at a computed tier that is never official.
  const parse = (t: string) => YAML.parse(t);
  const forks = forksOf(instance).filter((x) => x.target !== "kernel" && out.has(x.target));
  // An official module is part of the product: the product pin moves it, never a per-module sha.
  for (const p of pinsOf(instance).filter((x) => x.marketplace === OFFICIAL)) fail(`modules: ${p.name} is pinned at ${p.sha.slice(0, 12)}, but an official module is part of the product: pin the product (product:), not the module`);
  const resolved = forks.length ? effective(instance, fetch) : instance;
  for (const k of forks) {
    const at = onFork(forkBase(resolved, k, productDir, { ...fetch, parse }), k, fetch);
    const r = checkout(at, fetch);
    const def = readYaml(join(r, "module.yaml"));
    if (def.name !== k.target) fail(`${k.target}: its fork's module.yaml name is ${def.name}`);
    if (def.apps != null || Object.values(def.services?.run ?? {}).some((s: any) => s?.build != null)) fail(`${k.target}: apps and service builds from a fork aren't supported yet`);
    out.set(k.target, { name: k.target, root: r, def, productDef: out.get(k.target)!.def, marketplace: OFFICIAL, tier: "unlisted", sha: at.sha, source: { url: at.url, path: at.path } });
  }
  for (const r of remoteModules(instance, { ...fetch, parse: (t: string) => YAML.parse(t) })) {
    const def = r.def as Obj;
    if (out.has(r.name)) fail(`${r.name}@${r.marketplace}: a module named ${r.name} is already installed from ${out.get(r.name)!.marketplace}`);
    // Its services build in a build box from its pinned commit, and run only from the source the owner saved (generateCompose).
    if (def.apps != null) fail(`${r.name}@${r.marketplace}: apps from a remote source aren't supported yet`);
    const pin = pinsOf(instance).find((p) => p.name === r.name && p.marketplace === r.marketplace);
    out.set(r.name, { name: r.name, root: r.root, def, marketplace: r.marketplace, tier: r.tier, sha: r.at.sha, source: { url: r.market.url, path: r.market.path }, at: r.at, inputs: pin?.inputs ?? {}, ...(r.author ? { author: r.author } : {}), ...(pin ? { pinned: pin.sha } : {}) });
  }
  const local = join(instanceDir, "modules");
  const localNames = (existsSync(local) ? readdirSync(local).sort() : []).filter((name) => existsSync(join(local, name, "module.yaml")));
  // An app's `feedback_to` reads as the kernel's move writes it (compiler/apps-move.ts convertFeedback), until that apply lands.
  const texts = new Map(localNames.map((name) => [name, readFileSync(join(local, name, "module.yaml"), "utf8")] as const));
  const leftover = existsSync(join(instanceDir, APPS_FILE)) ? appsOf(readFileSync(join(instanceDir, APPS_FILE), "utf8")).flatMap((e) => (e.feedback_to === undefined ? [] : [String(e.feedback_to)])) : [];
  for (const [name, text] of convertFeedback(texts, leftover)) texts.set(name, text);
  for (const name of localNames) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) fail(`modules/${name}: a local module's folder name is lowercase letters, digits and -`);
    if (out.has(name)) fail(`local module ${name}: a module named ${name} is already installed from ${out.get(name)!.marketplace}`);
    const def = YAML.parse(texts.get(name)!) ?? {};
    if (def.name !== name) fail(`modules/${name}/module.yaml: name is ${def.name}, expected ${name}`);
    out.set(name, { name, root: join(local, name), def, marketplace: "local", tier: "local" });
  }
  for (const m of out.values()) {
    m.def = expandUpstreams(m.name, m.def);
    const unknown = Object.keys(m.def).filter((k) => !MANIFEST_KEYS.has(k) && k !== "compose");
    if (unknown.length) fail(`module ${m.name}: unknown module.yaml key${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}`);
    settingRules(m.name, m.def);
    recipeShape(m.name, m.def, m.tier);
    if (m.tier === "official") requireDocs(m.name, join(m.root, "module.yaml"), m.def);
  }
  return out;
}

const boxBuilt = (def: Obj): string[] => Object.entries<Obj>(def.services?.run ?? {}).filter(([, x]) => x?.build != null).map(([k]) => k);

/** The instance's modules, closed over `requires`, in name order. A virtual capability never enables a module: the instance lists its provider. */
function resolveEnabled(all: Map<string, Obj>, wanted: string[]) {
  const virtual = new Set([...all.values()].flatMap((m) => [m.def.provides ?? []].flat().map(String)));
  const enabled = new Set<string>();
  const visit = (name: string, path: string[]) => {
    if (path.includes(name)) fail(`module cycle: ${[...path.slice(path.indexOf(name)), name].join(" → ")}`);
    if (!all.has(name)) {
      fail(`unknown module: ${name}${path.length ? ` (required by ${path.at(-1)})` : ""}`);
    }
    if (enabled.has(name)) return;
    for (const dep of all.get(name)!.def.requires ?? []) if (!virtual.has(String(dep))) visit(dep, [...path, name]);
    enabled.add(name);
  };
  for (const name of wanted) visit(name, []);
  return [...enabled].sort((a, b) => a.localeCompare(b));
}

/** Where agent-built repos live, one org per enabled code host, the org for new repositories first. */
const codehostOrgs = (enabled: Obj, settings: Obj) => [...(enabled.includes("github") && settings.agents_org ? [{ org: settings.agents_org, host: "github" }] : []), ...(enabled.includes("codehost-local") ? [{ org: "local", host: "local" }] : [])];

function productsOf(v: unknown): Record<string, string[]> {
  if (!v || typeof v !== "object" || Array.isArray(v)) fail("projects: a map of a product's name to its repos (owner/name)");
  const out: Record<string, string[]> = {};
  const seen = new Map<string, string>();
  const names = new Map<string, string>();
  for (const [name, repos] of Object.entries(v as Obj)) {
    if (!name.trim() || name.length > 100) fail(`projects: "${name}" is not a project name (1 to 100 characters)`);
    // The kernel finds a product's project by name in any case: two names differing only in case would be one project.
    const lower = name.trim().replace(/\s+/g, " ").toLowerCase();
    if (names.has(lower)) fail(`projects: "${names.get(lower)}" and "${name}" differ only in case: a product's name is one name`);
    names.set(lower, name);
    // owner/name is a repo's own project's name (beside another org's repo of the same short name): never a product's.
    if (repoKey(name)) fail(`projects: "${name}" reads as a repo (owner/name): a product's name is a plain name (AidenHQ), its repos are owner/name`);
    if (!Array.isArray(repos) || !repos.length) fail(`projects.${name}: a list of repos (owner/name)`);
    out[name] = (repos as unknown[]).map((r) => {
      const k = repoKey(r) ?? fail(`projects.${name}: ${String(r)} is not a repo (owner/name)`);
      if (seen.has(k) && seen.get(k) !== name) fail(`projects: ${k} is listed under both ${seen.get(k)} and ${name}`);
      seen.set(k, name);
      return k;
    });
  }
  return out;
}

/** Settings this release removed, now fixed in code: an instance still setting one fails compile naming the key. */
const REMOVED_SETTINGS: Record<string, string> = {
  check_computers_max: "a fixed 32 check computers",
  heartbeat_hours: "a fixed 4 hours (an agent's own `heartbeat: <hours>` stays)",
  fleet_ops_interval_minutes: "a fixed 10 minutes",
  release_window_minutes: "a fixed 60 minutes",
  churn_exclude: "a fixed list of ignored paths",
  upstream: "always on: the agents that name the product-issue tools get them (an install that had it off now files product issues upstream; take `github: write` off the chief of staff's grant, or delete the product-issue tools from it, to keep them off)",
  telegram_decide: "always all: Telegram decides every card it is sent (an install that had `standard` or `none` now sends applies there too; unpair Telegram, or keep its token out of the vault, to keep installs on the board)",
  notify_attention: "gone: routine messages are digested, nothing is capped",
  notify_daily_cap: "gone: routine messages are digested, nothing is capped",
  notify_blocked: "gone: routine messages are digested, nothing is muted per agent",
  notify_digest_hours: "a fixed 9:00 owner-local (one digest a day)",
  telegram_backfill_days: "a fixed 30 days",
  hubspot_history_days: "a fixed 365 days",
  history_days: "a fixed 365 days",
  monitoring_retention: "a fixed 30 days (a Prometheus volume kept longer than 30 days loses the blocks past 30 days on its next start: raise the flag in modules/monitoring/module.yaml first if that history matters)",
  ci_review_models: "a fixed model list (the review model is `ci_review_model`)",
  summon_signature: "renamed to `agent_signature`: rename the key in instance.yaml (the value carries over; nothing is read from the old key)",
};
/** Fails on a removed setting the instance still sets; a key an enabled module declares is that module's, not the retired one. */
function removedSettings(instance: Obj, declared: [string, Obj][]) {
  const live = new Set(declared.flatMap(([, defs]) => Object.keys(defs ?? {})));
  for (const [k, now] of Object.entries(REMOVED_SETTINGS)) if (instance.settings?.[k] !== undefined && !live.has(k)) fail(`settings.${k} was removed: it is now ${now}. Delete it from instance.yaml`);
}

function spendGone(instance: Obj) {
  const st = instance.settings ?? {}, cr = st.code_review ?? {};
  for (const k of ["eval_day_usd", "ci_review_day_usd", "ci_review_repo_day_usd"]) if (st[k] != null) fail(`settings.${k} ${SPEND_GONE}`);
  if (cr.day_usd != null) fail(`settings.code_review.day_usd ${SPEND_GONE}`);
  for (const [i, r] of (Array.isArray(cr.repos) ? cr.repos : []).entries()) {
    if (r?.day_usd != null) fail(`settings.code_review.repos.${i}.day_usd ${SPEND_GONE}`);
  }
  for (const [k, a] of Object.entries<Obj>(instance.overrides?.agents ?? {})) if (a?.caps != null) fail(`overrides.agents.${k}.caps ${SPEND_GONE}`);
}

/** The gateway's CI code review switches (config/gateway.json `ci`, kernel/src/gateway/ci.ts): only the agents org's app repos, the instance's review model as the gateway sees it, and each code review entry's tier rules and class. */
function ciReview(settings: Obj, codeReview: unknown) {
  const want = String(settings.ci_review_model ?? "~deepseek/deepseek-flash-latest:high").trim(), bare = (m: unknown) => String(m).trim().replace(/^openrouter\//, "").replace(/:(minimal|low|medium|high|xhigh|max)$/, "");
  const review = { model: bare(want), effort: /:(minimal|low|medium|high|xhigh)$/.exec(want)?.[1] ?? "high" };
  const entries = readCodeReview(JSON.stringify(codeReview ?? {}));
  if (entries.errors.length) fail(`settings.code_review: ${entries.errors.join("; ")}`);
  const tiers = Object.fromEntries(entries.repos.map((e) => [e.repo, { rules: e.rules, repo_class: e.repo_class }]));
  return { orgs: [settings.agents_org].filter(Boolean), review, tiers };
}

/** The owner-data scrub's literals, comma-separated: owner and company names, instance name, every org, and every host and email an instance setting holds. The upstream-filing tool drops the upstream's own org and host. */
const COMMON_WORDS = new Set(["the", "and", "for", "inc", "ltd", "llc", "labs", "lab", "company", "corp", "group", "team", "work", "home", "personal", "admin", "user", "mail", "info"]);
function ownerTerms(own: Obj, settings: Obj, declared: Obj) {
  const terms = new Set<string>();
  const add = (t: unknown) => { const v = String(t ?? "").replace(/[,$]/g, "").trim(); if (v.length >= 3 && !COMMON_WORDS.has(v.toLowerCase())) terms.add(v); };
  const isDefault = (k: string) => declared.some((d: Obj) => d[k] && "default" in d[k] && d[k].default === settings[k]);
  for (const k of ["owner_name", "company_name", "instance_name", "agents_org"]) {
    if (isDefault(k) || settings[k] == null) continue;
    add(settings[k]);
    if (k === "owner_name" || k === "company_name") for (const w of String(settings[k]).split(/[^\p{L}\p{N}]+/u)) add(w);
  }
  for (const o of [settings.github_orgs ?? []].flat()) add(o);
  const walk = (v: unknown): void => {
    if (Array.isArray(v) || (v && typeof v === "object")) return Object.values(v).forEach(walk);
    if (typeof v !== "string") return;
    for (const m of v.matchAll(/([\w.+-]+)@([\w-]+(?:\.[\w-]+)+)/g)) { add(m[0]); add(m[1]); add(m[2]); }
    // ignore: a value that isn't a URL names no host
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) { try { add(new URL(v).hostname); } catch {} }
    else if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(v)) add(v);
  };
  walk({ own, email: settings.owner_email });
  return [...terms].join(",");
}

/** Replaces ${settings.x} in every string; an object value becomes JSON, a list comma-joins. `compose`: the file expands `$` itself, so a setting holding `${SOME_SECRET}` fails rather than smuggle in another variable. */
const settingText = (v: any) => (v && typeof v === "object" && [v].flat().some((x) => x && typeof x === "object") ? JSON.stringify(v) : String(v));
function substitute(value: any, settings: Obj, compose = false): any {
  const one = (s: string) => s.replace(SETTING, (_: string, k: string) => (!(k in settings) ? fail(`unknown setting: ${k}`) : compose && settingText(settings[k]).includes("$") ? fail(`settings.${k}: no $ in a value a compose file uses`) : settingText(settings[k])));
  if (typeof value === "string") return one(value);
  if (Array.isArray(value)) return value.map((v) => substitute(v, settings, compose));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, settings, compose)]));
  return value;
}

/** A module's agent and routine values as compiled without overrides (settings substituted; raw while its settings are unset). */
function moduleDefaults(def: Obj, settings: Obj) {
  let d = def;
  try { d = substitute(def, settings); } catch { /* ignore: a disabled module's settings may be unset */ }
  return { agents: d.agents ?? {}, routines: Object.fromEntries(Object.entries(d.routines ?? {}).map(([k, { when: _w, ...r }]: [string, any]) => [k, r])) };
}

const isolationOf = (v: string | undefined, where: string, allowed = PROFILES) => {
  const p = v ?? "trusted";
  if (!allowed.includes(p)) fail(`${where}: isolation must be one of ${allowed.join(", ")} (got ${p})`);
  return p;
};

/** Additions to a root compose service: environment maps, secrets, volumes and networks merge; anything else declared twice, or one env var set two ways, fails. */
function mergeService(services: Obj, key: string, svc: Obj) {
  const prev = services[key];
  if (!prev) return void (services[key] = svc);
  const extra = (x: Obj) => Object.keys(x).filter((f) => !["environment", "secrets", "volumes", "networks"].includes(f));
  if (extra(prev).length || extra(svc).length) fail(`duplicate compose service: ${key}`);
  const env = { ...(prev.environment ?? {}) };
  for (const [n, v] of Object.entries(svc.environment ?? {})) {
    if (n in env && env[n] !== v) fail(`compose service ${key}: ${n} set two ways`);
    env[n] = v;
  }
  const list = (f: string) => [...new Set([...(prev[f] ?? []), ...(svc[f] ?? [])])];
  services[key] = { ...(Object.keys(env).length ? { environment: env } : {}), secrets: list("secrets"), ...(list("volumes").length ? { volumes: list("volumes") } : {}), ...(list("networks").length ? { networks: list("networks") } : {}) };
}

function put(target: Obj, key: string, value: Obj, kind: string) {
  if (key in target) fail(`duplicate ${kind}: ${key}`);
  target[key] = value;
}

/** board.setup_flows (modules/board/schemas/setup_flows.json): one flow per module, naming only its own `setup:` secrets and board.signins. A flow with `pair_url` gets the generated `<module>_pair_token` (signinOf). */
export function setupFlows(defs: Obj, compiled: Obj, settings: Obj = {}) {
  // Paste-field label, pattern and help come from the secret's `setup:`; a sign-in's secret may be `{ secret, when: { <setting>: <value> } }`, asked for only in that mode.
  const fieldsOf = (module: string, secrets: Obj, where: string) => {
    const declared = [defs[module].secrets?.provided ?? []].flat().filter((p) => p?.setup != null);
    const holds = (when: Obj) => Object.entries(when ?? {}).every(([k, v]) => String(settings[k]) === String(v));
    return (secrets ?? []).flatMap((e: Obj) => {
      const s = typeof e === "string" ? e : e.secret;
      if (typeof e !== "string" && !holds(e.when)) return [];
      const p = declared.find((x) => x.name === s);
      if (!p) fail(`${where} names a secret without setup: ${s} (give it \`setup:\` under secrets.provided)`);
      const help = p.setup.help?.replace(/\$\{settings\.([a-z_]+)\}/g, (_: string, k: string) => settings[k] ?? "");
      return [{ secret: s, label: p.setup.label, pattern: p.setup.pattern, ...(help ? { help } : {}), ...(p.setup.address === true ? { address: true } : {}), ...(p.setup.suggest ? { suggest: p.setup.suggest } : {}) }];
    });
  };
  // A sign-in's redirect can depend on the mode (`redirect_when: { <setting>: <value>, redirect: <how> }`, e.g. Slack's hosted app lists
  // only an https callback): applied before the board reads it, and only while those settings hold.
  for (const x of compiled.board?.signins ?? []) {
    if (x.redirect_when && Object.entries(x.redirect_when).filter(([k]) => k !== "redirect").every(([k, v]) => String(settings[k]) === String(v))) x.redirect = x.redirect_when.redirect;
    delete x.redirect_when;
    if (x.secrets) x.fields = fieldsOf(x.module, x.secrets, `module ${x.module}: signins ${x.id}`);
  }
  // A flow with `when: { <setting>: <value> }` exists only in that mode; the others are dropped before any check.
  if (compiled.board?.setup_flows) compiled.board.setup_flows = compiled.board.setup_flows.flatMap(({ when, ...f }: Obj) => (Object.entries(when ?? {}).every(([k, v]) => String(settings[k]) === String(v)) ? [f] : []));
  const flows = compiled.board?.setup_flows ?? [];
  // `mode: advanced` is an optional second flow ("your own app"), shown under the module's basic one.
  for (const f of flows) {
    const where = `module ${f.module}: setup_flows`;
    const advanced = f.mode === "advanced";
    if (flows.filter((x: Obj) => x.module === f.module && (x.mode === "advanced") === advanced).length > 1) fail(`${where}: one ${advanced ? "advanced" : "basic"} flow per module`);
    if (advanced && !f.capabilities?.length) fail(`${where}: an advanced flow lists the capabilities it unlocks`);
    if (!advanced && (f.capabilities || f.label) && !flows.some((x: Obj) => x.module === f.module && x.mode === "advanced")) fail(`${where}: label and capabilities on a basic flow name its option beside an advanced flow`);
    if (advanced && (f.label || f.app)) fail(`${where}: label and app belong on the basic flow`);
    // A basic flow beside an advanced one shows as the first of two options (SetupPaths.tsx): only its paste fields and sign-in.
    if (!advanced && flows.some((x: Obj) => x.module === f.module && x.mode === "advanced") && (f.connect_url != null || f.choose || f.pair_url != null || f.ways))
      fail(`${where}: a basic flow with an advanced one has no connect_url, choose, pair_url or ways (only its fields and sign-in show)`);
    if (advanced && !flows.some((x: Obj) => x.module === f.module && x.mode !== "advanced")) fail(`${where}: an advanced flow needs the module's basic flow`);
    if (f.pair_url != null && flows.some((x: Obj) => x !== f && x.module === f.module && x.pair_url != null)) fail(`${where}: one pairing per module`);
    f.fields = fieldsOf(f.module, f.secrets, where);
    if (f.signin != null && !(compiled.board.signins ?? []).some((x: Obj) => x.module === f.module && x.id === f.signin)) fail(`${where}: signin ${f.signin} is not one of its board.signins`);
    if (f.choose) {
      const declared = defs[f.module].settings ?? {};
      const mode = declared[f.choose.setting];
      if (!mode?.values) fail(`${where}: choose.setting ${f.choose.setting} is not one of its settings with values`);
      for (const o of f.choose.options) {
        if (!mode.values.includes(o.value)) fail(`${where}: choose option ${o.value} is not a value of ${f.choose.setting}`);
        for (const i of o.inputs ?? []) {
          if (!(i.setting in declared)) fail(`${where}: choose input ${i.setting} is not one of its settings`);
          // The value's shape lives once, on the setting; the board reads it from the input.
          if (!declared[i.setting].pattern) fail(`${where}: choose input ${i.setting} needs the setting's own pattern`);
          i.pattern = declared[i.setting].pattern;
        }
      }
      if (new Set(f.choose.options.map((o: Obj) => o.value)).size !== f.choose.options.length) fail(`${where}: each choose option once`);
    }
    if (f.pair_url == null) continue;
    // The kernel's key to the pairing service (signinOf).
    const token = `${f.module.replace(/-/g, "_")}_pair_token`;
    const def = defs[f.module];
    def.generated_secrets = [...new Set([...(def.generated_secrets ?? []), token])];
  }
  for (const f of flows.filter((x: Obj) => x.app)) {
    const pair = [f, ...flows.filter((x: Obj) => x.module === f.module && x.mode === "advanced")].find((x: Obj) => x.pair_url)?.pair_url;
    if (!pair || new URL(pair).host !== new URL(f.app.url).host) fail(`module ${f.module}: setup_flows app.url must be on the service its pair_url names`);
  }
  // The advanced flow rides on its basic one: the board reads one flow per module.
  for (const a of flows.filter((x: Obj) => x.mode === "advanced")) {
    const { module: _m, order: _o, mode: _d, ...rest } = a;
    flows.find((x: Obj) => x.module === a.module && x.mode !== "advanced").advanced = rest;
  }
  if (compiled.board?.setup_flows) compiled.board.setup_flows = flows.filter((x: Obj) => x.mode !== "advanced");
}

/** modules/marketplace.json `organisations`: orgs running internal apps, each with the public client values (a client ID; Google's Desktop client secret) its members sign in with. Each `clients` key is a module secret with `setup.public_client: true` whose value fits its pattern; never a bot token or confidential secret (`note` says why values are safe to publish). */
export function organisations(list: unknown, allDefs: Obj, enabledDefs: Obj) {
  if (list == null) return [];
  if (!Array.isArray(list)) fail("modules/marketplace.json: organisations is a list");
  const publicClients = Object.fromEntries(Object.entries(allDefs).flatMap(([module, def]: [string, Obj]) => [def.secrets?.provided ?? []].flat().filter((p) => p?.setup?.public_client === true).map((p) => [p.name, { module, pattern: p.setup.pattern }])));
  const ids = new Set<string>();
  return (list as Obj[]).map((o: Obj) => {
    const where = `modules/marketplace.json: organisations ${o?.id ?? "?"}`;
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(String(o?.id))) fail(`${where}: id is lowercase letters, digits and -`);
    if (ids.has(o.id)) fail(`${where}: listed twice`);
    ids.add(o.id);
    if (typeof o.name !== "string" || !o.name.trim() || o.name.length > 60) fail(`${where}: name is a short text`);
    const extra = Object.keys(o).filter((k) => !["id", "name", "domains", "clients", "note", "read_only"].includes(k));
    if (extra.length) fail(`${where}: unknown ${extra.join(", ")}`);
    if (o.note != null && (typeof o.note !== "string" || o.note.length > 500)) fail(`${where}: note is a text of 500 characters at most`);
    if (!Array.isArray(o.domains) || !o.domains.length || o.domains.some((d: unknown) => typeof d !== "string" || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d))) fail(`${where}: domains are lowercase email domains`);
    if (!o.clients || typeof o.clients !== "object" || Array.isArray(o.clients) || !Object.keys(o.clients).length) fail(`${where}: clients maps a connection's client secret to its public value`);
    const clients = Object.entries(o.clients).map(([secret, value]: [string, any]) => {
      const c = publicClients[secret];
      if (!c) fail(`${where}: ${secret} is not a module secret marked public_client (only public client values belong in the catalog)`);
      if (typeof value !== "string" || !new RegExp(c.pattern).test(value)) fail(`${where}: ${secret} doesn't fit its pattern`);
      return { module: c.module, secret, value };
    });
    // `read_only`: modules whose app here grants reads only: their Connect offers no write scopes (Slack refuses them anyway).
    if (o.read_only != null && (!Array.isArray(o.read_only) || o.read_only.some((m: unknown) => !clients.some((c) => c.module === m)))) fail(`${where}: read_only lists modules among its clients`);
    return { id: o.id, name: o.name, domains: o.domains, clients: clients.filter((c) => c.module in enabledDefs), ...(o.read_only?.length ? { read_only: o.read_only } : {}) };
  }).filter((o: Obj) => o.clients.length);
}

/** board.pages (modules/board/schemas/pages.json): each page's view and tools sit on its own module's connections as read or write tools (never destructive, never one a write kind routes), named <module>_… (the owner MCP serves all pages' tools side by side). A view's reach goes onto its connection's `views`, enforced in kernel/src/views.ts. */
export function modulePages(pages: Obj[], connections: Obj, kinds: Obj = {}, declares: (module: string, key: string) => boolean = () => true, own: { setting: (module: string, key: string) => boolean; secret: (module: string, name: string) => boolean } = { setting: () => true, secret: () => true }) {
  const views = new Set<string>(), names = new Map<string, string>(OWNER_TOOLS.map((t) => [t, "the owner MCP"]));
  const name = (n: string, p: Obj) => (names.has(n) ? fail(`module ${p.module}: board.pages ${p.id}: the name ${n} is already ${names.get(n)}'s`) : names.set(n, `page ${p.id}`));
  for (const p of pages) {
    const where = `module ${p.module}: board.pages ${p.id}`;
    const c = Object.hasOwn(connections, p.connection) ? connections[p.connection] : undefined;
    if (c?.module !== p.module) fail(`${where}: connection ${p.connection} isn't one of its own`);
    if (!p.view.startsWith(`ui://${p.module}/`)) fail(`${where}: view must be ui://${p.module}/<path>`);
    if (views.has(p.view)) fail(`${where}: another page already shows ${p.view}`);
    views.add(p.view);
    for (const k of p.settings ?? []) if (!declares(p.module, k)) fail(`${where}: setting ${k} isn't declared by ${p.module} or a module it requires`);
    name(`${p.id.replace(/-/g, "_")}_page`, p);
    for (const m of p.secret_maps ?? []) {
      if (!own.secret(p.module, m.secret)) fail(`${where}: secret_maps ${m.secret} isn't a \`setup:\` secret of ${p.module}`);
      const setting = String(m.keys_from).split(/[.[]/)[0]!;
      if (!own.setting(p.module, setting)) fail(`${where}: secret_maps keys_from ${m.keys_from} isn't a setting of ${p.module}`);
      if ((p.secret_maps as Obj[]).filter((x) => x.secret === m.secret).length > 1) fail(`${where}: secret_maps lists ${m.secret} twice`);
      if (new Set(m.fields.map((f: Obj) => f.name)).size !== m.fields.length) fail(`${where}: secret_maps ${m.secret} lists a field twice`);
    }
    const write: string[] = [];
    for (const t of p.tools) {
      if (![...c.tools.read, ...c.tools.write].includes(t) || c.tools.destructive.includes(t)) fail(`${where}: ${t} isn't a read or write tool of ${p.connection}`);
      // The board reads this: only a write tool can propose a settings draft, so only its refusal stops a Save (ModuleView.tsx).
      if (c.tools.write.includes(t)) write.push(t);
      // The view route calls a tool directly; a tool routed into a write kind goes through its record, tier and executor instead.
      const kind = Object.keys(kinds).find((k) => kinds[k].tools?.includes(`${p.connection}.${t}`));
      if (kind) fail(`${where}: ${t} is write kind ${kind}'s, which a view can't call`);
      if (!t.startsWith(`${p.module.replace(/-/g, "_")}_`)) fail(`${where}: tool ${t} must be named ${p.module.replace(/-/g, "_")}_…`);
      name(t, p);
    }
    p.write_tools = write;
    c.views = { ...c.views, [p.view]: [...p.tools] };
  }
  pages.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

/** board.reads (modules/board/schemas/reads.json): a read the board makes for the owner's view, by id: a read tool of the module's own connection (never write/destructive, never one a write kind routes), added to its `views` as `read:<id>` (kernel/src/views.ts). */
export function moduleReads(reads: Obj[], connections: Obj, kinds: Obj = {}) {
  const ids = new Set<string>();
  for (const r of reads) {
    const where = `module ${r.module}: board.reads ${r.id}`;
    const c = Object.hasOwn(connections, r.connection) ? connections[r.connection] : undefined;
    if (c?.module !== r.module) fail(`${where}: connection ${r.connection} isn't one of its own`);
    if (ids.has(r.id)) fail(`${where}: another module already declares the read ${r.id}`);
    ids.add(r.id);
    if (!c.tools.read.includes(r.tool) || c.tools.write.includes(r.tool) || c.tools.destructive.includes(r.tool)) fail(`${where}: ${r.tool} isn't a read tool of ${r.connection}`);
    const kind = Object.keys(kinds).find((k) => kinds[k].tools?.includes(`${r.connection}.${r.tool}`));
    if (kind) fail(`${where}: ${r.tool} is write kind ${kind}'s, which the board can't read`);
    c.views = { ...c.views, [`read:${r.id}`]: [r.tool] };
  }
}

/** The host's work_dir and state_dir (config/runner.yaml, else ~/aidenhq-work and ~/.local/state/aidenhq-runner), handed to the launcher in computers.json; kernel/src/sandbox-config.ts reads the same file. */
export function hostDirs(productDir: string, env = process.env) {
  const file = join(resolve(productDir, env.AIDENHQ_CONFIG_DIR ?? "config"), "runner.yaml");
  const y = (existsSync(file) ? YAML.parse(readFileSync(file, "utf8")) : {}) ?? {};
  const expand = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
  return { work_dir: expand(String(y.work_dir ?? "~/aidenhq-work")), state_dir: expand(String(y.state_dir ?? "~/.local/state/aidenhq-runner")) };
}

/** A module's display name for owner messages and the Library: its sign-in's label, else its setup flow's title. */
function displayName(name: string, def: Obj): string | undefined {
  const signin = [def.contributes?.["board.signins"] ?? []].flat().find((x: Obj) => x?.id === name);
  const label = [signin?.label, [def.contributes?.["board.setup_flows"] ?? []].flat()[0]?.title].find((v) => typeof v === "string" && v.trim());
  return label ? String(label).trim() : undefined;
}

export function compile(productDir: string, instanceDir: string, { revision, instanceRevision, bundleState, oldBundle, fetch = hostFetch(productDir), door, workDir = hostDirs(productDir).work_dir, browse = false }: { revision?: string; instanceRevision?: string; bundleState?: Obj; oldBundle?: Obj; fetch?: Fetch; door?: Obj; workDir?: string; browse?: boolean } = {}) {
  const instFile = join(instanceDir, "instance.yaml");
  if (!existsSync(instFile)) fail(`no instance.yaml in ${instanceDir}: set AIDENHQ_INSTANCE_DIR to your instance checkout (see docs/USAGE.md)`);
  const libraryFile = join(productDir, "modules", "library.json");
  const ownInstance: Obj = readYaml(instFile) ?? {};
  const instance: Obj = withLibrary(ownInstance, existsSync(libraryFile) ? readFileSync(libraryFile, "utf8") : undefined);
  // The default Library the product supplies (not an entry the instance lists itself): it updates with AidenHQ.
  const defaultLibrary = !(Array.isArray(ownInstance.marketplaces) ? ownInstance.marketplaces : []).some((m: Obj) => m?.name === "library");
  // Owner-built agents in agents/<key>/agent.yaml are refused: they are local modules now.
  for (const key of existsSync(join(instanceDir, "agents")) ? readdirSync(join(instanceDir, "agents")).sort() : []) {
    if (existsSync(join(instanceDir, "agents", key, "agent.yaml"))) fail(`agents/${key}/agent.yaml: an owner-built agent is a local module now (modules/<name>/module.yaml + agents/<key>/AGENTS.md)`);
  }
  const all = discover(productDir, instance, fetch, instanceDir);
  const locals = [...all.values()].filter((m) => m.tier === "local").map((m) => m.name);
  for (const n of [...(instance.modules ?? []), ...(instance.modules_removed ?? [])].map(moduleName)) if (locals.includes(n)) fail(`${n} is a local module: enabled by its folder`);
  const problems = capabilityProblems(Object.fromEntries([...all].map(([n, m]) => [n, m.def])));
  if (problems.length) fail(problems.join("; "));
  // Members the default bundle gained since this host last compiled reach the instance here, in memory. `bundleState` ({ seen, adopted }, kept by compile.ts) keeps added modules on at later applies; `oldBundle` says what is new when none exists.
  // Owner removals (`modules_removed`) are never re-added; a module whose required settings are missing stays out, warned.
  const bundle = JSON.parse(readFileSync(join(productDir, "modules", "marketplace.json"), "utf8")).bundle ?? [];
  const known = Object.fromEntries([...all].map(([n, m]) => [n, m.def]));
  const listed = new Set(current(instance.modules ?? [], known));
  const removed = new Set((instance.modules_removed ?? []).map(String));
  const seen = bundleState?.seen ?? oldBundle ?? bundle;
  const adopted = new Set([...(bundleState?.adopted ?? []), ...bundle.filter((n: string) => !seen.includes(n) && !listed.has(n))].filter((n) => all.has(n)));
  const unset = (n: string) => resolveEnabled(all, [n]).flatMap((m) => Object.entries(all.get(m)!.def.settings ?? {}).filter(([k, d]: [string, any]) => d?.required && !("default" in d) && instance.settings?.[k] == null).map(([k]) => k));
  // A new bundle member whose requirements include a module the owner removed stays out (a local-only install keeps GitHub off).
  const added = [...adopted].filter((n) => !removed.has(n) && !listed.has(n) && !resolveEnabled(all, [n]).some((m) => removed.has(m))).filter((n) => {
    const missing = unset(n);
    if (missing.length) console.warn(`module ${n} is not enabled yet: set ${missing.join(", ")} first`);
    return !missing.length;
  });
  const chosen = current([...(instance.modules ?? []), ...added, ...locals], known);
  const enabled = resolveEnabled(all, chosen);
  const enabledDefs = Object.fromEntries(enabled.map((n) => [n, all.get(n)!.def]));
  const conflicts = conflictProblems(enabledDefs);
  if (conflicts.length) fail(conflicts.join("; "));
  const compiled = compilePoints(enabledDefs, Object.fromEntries(enabled.map((n) => [n, all.get(n)!.root])));
  const points = Object.fromEntries([...all.values()].filter((m) => m.def.points).map((m) => [m.name, compiled[m.name] ?? {}]));
  const writers = warehouseWriters(compiled.warehouse?.sources ?? [], enabledDefs, ownSecrets);
  const warnings: string[] = [];

  const declaredSettings: [string, Obj][] = [["the kernel", KERNEL_SETTINGS], ...enabled.map((n): [string, Obj] => [n, all.get(n)!.def.settings ?? {}])];
  const rank = (who: string) => (who === "the kernel" ? 0 : all.get(who)?.tier === "official" ? 1 : 2);
  const sameShape = (v: unknown): string => JSON.stringify(v ?? null, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
  const settings: Obj = {};
  // A setting's default is its first declarer's (kernel, product modules, then others); a later redeclaration never replaces it.
  const first = [...declaredSettings].sort(([a], [b]) => rank(a) - rank(b));
  // Its rules (values, bounds, required) too: a module outside the product declares a kernel or product setting only exactly as they do.
  const productSetting: Obj = {};
  // A forked product module's declarations stay the product's: neither it nor another module may declare them differently.
  for (const n of enabled) for (const [k, d] of Object.entries<Obj>(all.get(n)!.productDef?.settings ?? {})) (productSetting[k] ??= { who: n, defs: new Set<string>() }).defs.add(sameShape(d));
  for (const [who, defs] of first) for (const [k, d] of Object.entries<Obj>(defs)) {
    if (rank(who) < 2) (productSetting[k] ??= { who, defs: new Set<string>() }).defs.add(sameShape(d));
    // A fork of an official module may keep that module's own declaration (productDef) as it is.
    else if (productSetting[k] && !productSetting[k].defs.has(sameShape(d)) && !(Object.hasOwn(all.get(who)?.productDef?.settings ?? {}, k) && sameShape(all.get(who)!.productDef.settings[k]) === sameShape(d))) fail(`module ${who}: setting ${k} is ${productSetting[k].who === "the kernel" ? "the kernel's" : `module ${productSetting[k].who}'s`}: a module outside the product declares it only exactly as that does, or reads it without declaring it`);
  }
  for (const [, defs] of first) for (const [k, d] of Object.entries(defs)) if (d && "default" in d && !(k in settings)) settings[k] = d.default;
  Object.assign(settings, instance.settings ?? {});
  spendGone(instance);
  removedSettings(instance, declaredSettings);
  settings.computers_max ??= defaultComputersMax();
  setupFlows(enabledDefs, compiled, settings);
  const orgs = organisations(readMarketplace(productDir).organisations, known, enabledDefs);
  if (compiled.board && orgs.length) compiled.board.organisations = orgs;
  for (const [name, defs] of declaredSettings) {
    for (const [k, d] of Object.entries(defs) as [string, any][]) {
      if (d?.required && settings[k] == null) fail(`setting ${k} is required by ${name}`);
      // A value keeps the shape of its default (list, map, number): a consumer splitting a string where it expects a list can't be handed another.
      if (d && "default" in d && d.default != null && settings[k] != null && shapeOf(settings[k]) !== shapeOf(d.default)) fail(`settings.${k}: a ${shapeOf(d.default)}, like its default (got a ${shapeOf(settings[k])})`);
      if (d?.values && settings[k] != null) {
        const v = [settings[k]].flat();
        const words = d.values.length > 1 ? `${d.values.slice(0, -1).join(", ")} or ${d.values.at(-1)}` : d.values[0];
        if (!v.length) fail(`settings.${k}: at least one`);
        if (v.some((x: unknown) => !d.values.includes(x))) fail(`settings.${k}: each must be ${words}`);
      }
      // `pattern` (anchored) applies where its `when` holds. A failing value warns and falls back to the default so an upgrade that compiled before keeps compiling; the board/MCP check new values strictly.
      // List entries are each checked; a map entry only where the setting declares `entry` (maintainer_repos's `repo`), since a map would reach its service as JSON read as text.
      const applies = Object.entries(d?.when ?? {}).every(([w, v]) => String(settings[w]) === String(v));
      // maintainer_repos is the parser's, whole: a refused entry fails the compile rather than the pattern check silently swapping in a different default policy.
      if (k === "maintainer_repos" && Array.isArray(settings[k]) && settings[k].length) { try { parseRepos(JSON.stringify(settings[k])); } catch (e) { fail(`settings.maintainer_repos: ${(e as Error).message}`); } }
      if (d?.pattern && settings[k] !== "" && settings[k] != null && applies) {
        const bad = [settings[k]].flat().find((x) => {
          if (d.entry == null && x && typeof x === "object") return true;
          const v = d.entry != null && x && typeof x === "object" ? (x as Obj)[d.entry] : x;
          return typeof v === "object" || !new RegExp(d.pattern).test(String(v));
        });
        if (bad !== undefined) {
          warnings.push(`settings.${k}: ${typeof bad === "string" ? bad : JSON.stringify(bad)} doesn't match ${d.pattern}; using the default until it is fixed`);
          if (d && "default" in d) settings[k] = d.default; else delete settings[k];
        }
      }
      // `type: url` (and `host:`): the board's check, again here, where it is the gate (kernel/sdk/src/url-setting.ts).
      if (d?.type === "url" && applies) {
        const problem = urlSettingProblem(settings[k], d.host);
        if (problem) fail(`settings.${k}: ${problem}`);
      }
    }
  }

  // A number's declared range, the same rule the board checks before filing (numberProblem), so a value the card lets through never fails the apply.
  for (const [k, d] of Object.entries<Obj>(Object.fromEntries(declaredSettings.flatMap(([, defs]) => Object.entries<Obj>(defs ?? {}))))) {
    const b = numberBounds(d);
    if (b && settings[k] != null) { const problem = numberProblem(settings[k], b); if (problem) fail(`settings.${k}: ${problem}`); }
  }
  // settings.exposure: one mode, never a list; unset is tailscale (every install before the setting).
  if (Array.isArray(settings.exposure)) fail("settings.exposure: one of public, tailscale, cloudflare, local or gateway, not a list");
  settings.exposure ??= "tailscale";
  // settings.login oidc: the one identity that signs in is named in full, or compile refuses (a half-set login would lock the owner out).
  if (settings.login === "oidc") for (const k of ["oidc_issuer", "oidc_client_id", "oidc_owner_subject", "oidc_redirect_uri"]) if (!settings[k]) fail(`settings.${k} is required with login: oidc`);
  // instance_name: a DNS label (agents commit as <key>@<instance_name>.aidenhq.ai).
  if (settings.instance_name != null && !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(String(settings.instance_name))) fail("settings.instance_name: lowercase letters, digits and - (a DNS label)");

  // The fleet org: `github_fleet_org`, where bare create_repo names and `@agents` grants land; unset, repos live in `local`.
  const fleetOrg = String(settings.github_fleet_org ?? "");
  // Derived (not settable): the orgs the src_github sync covers, github_orgs plus the fleet org.
  settings.agents_org = fleetOrg;
  settings.github_sync_orgs = [...new Set([...[settings.github_orgs ?? []].flat(), fleetOrg].filter(Boolean))].join(",");
  // Derived: the repos whose merges ask code review's verdict, for the github module's merge queue; and the repos code review watches by
  // an entry of its own, for the change feed (its subscription is "*", which the feed reads as the managed repos alone).
  settings.code_review_gated = enabled.includes("code-review") ? codeReviewGated(settings.code_review, fleetOrg).join(",") : "";
  settings.code_review_repos = enabled.includes("code-review") ? codeReviewRepos(settings.code_review).join(",") : "";
  // Derived: whether the ship module is on, for the github module's adopted-PR writes (absent: every write naming an adoption is refused).
  settings.ship_enabled = enabled.includes("ship") ? "1" : "";
  // Derived: listed repos where fleet work may merge, close and push outside the agents org and product repo: the Maintainer's (maintainer_repos) and Ship's (ship.repos keys), each while its module is on. Code review's list isn't one: it never merges.
  const listedRepos = [...new Map([
    ...(enabled.includes("maintainer") ? [settings.maintainer_repos ?? []].flat().map((e: unknown) => String((e as Obj)?.repo ?? e)) : []),
    ...(enabled.includes("ship") ? Object.keys((settings.ship as Obj)?.repos ?? {}) : []),
  ].filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r)).map((r) => [r.toLowerCase(), r])).values()];
  settings.listed_repos = listedRepos.join(",");
  // Derived, for the kernel: each Maintainer repo and whether security work may push and open PRs there (security_prs; kernel/src/security-prs.ts).
  const securityPrs = enabled.includes("maintainer") ? Object.fromEntries(parseRepos(JSON.stringify([settings.maintainer_repos ?? []].flat())).map((r) => [r.repo, r.security_prs])) : {};
  // An old per-repo shape fails compile before anything is written (docs/design/code-review.md, Risk tiers); a Ship value its own editor would refuse fails here too (entries grant listed-repo authority).
  if (enabled.includes("ship") && !oldShape(settings.ship).length && validateShip(settings.ship).length) fail(`settings.ship: ${validateShip(settings.ship).join("; ")}`);
  if (enabled.includes("ship") && oldShape(settings.ship).length) fail(`settings.ship: ${oldShape(settings.ship).join(", ")}: approve and merge are per tier now: by_tier.<tier>.approve / merge; safe is gone: code review's tier rules say what is small and safe`);

  // What the board's Settings shows (services/board/src/settings.ts), snapshotted before the derived keys below; never a secret-looking key.
  const shownSettings = Object.fromEntries([...new Set([...declaredSettings.flatMap(([, defs]) => Object.keys(defs)), ...Object.keys(instance.settings ?? {})])]
    .filter((k) => !/token|secret|password/i.test(k) && settings[k] !== undefined)
    .map((k) => [k, { value: settings[k], set: Object.hasOwn(instance.settings ?? {}, k) }]));
  // Derived for the github module: the fleet org, whether ci is on (sign-in asks admin:org) and the official MCP's read tools (every other tool refused).
  settings.github_fleet_org = fleetOrg;
  settings.github_ci = enabled.includes("ci") ? "1" : "";
  settings.github_official_read = ((enabledDefs.github?.connections?.github_official?.tools?.read ?? []) as string[]).join(",");
  settings.owner_terms = ownerTerms(instance.settings ?? {}, settings, declaredSettings.map(([, defs]) => defs));

  const paperclip: Obj = { company: { name: String(settings.company_name), description: KERNEL_DEFAULTS.company_description }, ...(settings.owner_name ? { owner_name: String(settings.owner_name) } : {}), agents_orgs: codehostOrgs(enabled, settings), autonomy: String(settings.autonomy ?? "off"), settings: shownSettings, labels: [], mcp_servers: {}, agents: {}, routines: {} };
  // instance.yaml `projects:` (name → repos): the kernel puts each listed repo's tasks in that project (kernel/src/projects.ts); an unlisted repo gets its own.
  if (instance.projects != null) paperclip.projects = productsOf(instance.projects);
  const apps: Obj[] = [];
  /** One module app into the registry: its code in its own repository (`own_repo:`, deployed from its `branch` like any repo app), else in its module's folder at the applied commit. */
  const addApp = (app: Obj, mod: string, { root, local, isolation }: { root?: string; local: boolean; isolation?: unknown }) => {
    const { isolation: iso, own_repo: ownRepo, ...rest } = app;
    const untrusted = isolationOf(iso ?? isolation, `app ${app.name}`, ["trusted", "untrusted"]) === "untrusted";
    for (const f of OWNER_FIELDS) if (app[f] != null) fail(`app ${app.name}: ${f} is the owner's setting: set it in instance.yaml apps.${app.name}.${f}, never in module ${mod}`);
    for (const f of ["module", "pin", "source"]) if (app[f] != null) fail(`app ${app.name}: ${f} is set by the compiler, never in module ${mod}`);
    checkDeclared(app, mod);
    if (apps.some((x) => x.name === app.name)) fail(`duplicate app: ${app.name}`);
    if (ownRepo != null) return void apps.push({ ...rest, repo: ownRepo, ...(untrusted ? { untrusted: true } : {}) });
    // A module app deploys from the checkout its module is applied from (apps-mcp git.ts; builds run in the build box).
    const pin = local ? instanceRevision : revision;
    // An app's folder is its own module's: `path` stays inside the module's folder, never through a link out of it.
    const modRoot = resolve(root!), appDir = resolve(modRoot, String(app.path ?? "."));
    if (!(appDir === modRoot || appDir.startsWith(modRoot + sep)) || (existsSync(appDir) && !(realpathSync(appDir) === realpathSync(modRoot) || realpathSync(appDir).startsWith(realpathSync(modRoot) + sep)))) fail(`app ${app.name}: path ${String(app.path)} is outside module ${mod}'s folder`);
    // `repo` names where the source is published, for people; the deploy reads the checkout (source, pin).
    apps.push({ repo: String(settings.product_repo || "local/instance"), ...rest, path: relative(local ? instanceDir : productDir, appDir), ...(untrusted ? { untrusted: true } : {}), module: mod, ...(local ? { source: "instance" } : {}), ...(pin ? { pin } : {}) });
  };
  const compose: Obj = { services: {}, secrets: {}, volumes: {}, networks: {} };
  // instance_name is optional and modules take it as text: unset it is "" so Slack's setup still renders. Set after the board's settings snapshot, which shows only values the instance has.
  settings.instance_name ??= "";
  const base = existsSync(join(productDir, "compose.yaml")) ? readYaml(join(productDir, "compose.yaml")) : {};
  const serviceModule: Obj = {};
  const secretOwner: Obj = {};
  const webhookOf: Obj = {};
  const networkModule: Obj = {};
  const dataDirs: string[] = [], stateDirs: string[] = [], stateFiles: { dir: string; file: string }[] = [], localBuilds: LocalBuild[] = [];
  const dataModules: Obj = {};
  const labelNames = new Set<string>();
  const routineTitles = new Set<string>();
  const recipeNeeds = new Map<string, string[]>(); // a recipe routine's `needs`, for its event read (recipeEvent)
  const healthProbeOwners: Record<string, string> = {};
  const jobcaps: Obj = {};
  const engines: Obj = {};
  const providers: Obj = {};
  const writes: Obj = {};
  const checks: Obj = {};
  const checkJobTable: Obj = {};
  const serviceShares: Obj[] = [];

  for (const name of enabled) {
    const { root } = all.get(name)!;
    const def = substitute(all.get(name)!.def, settings);
    // The one capability rule, on the manifest as compiled: control-plane powers are the pinned product's modules' own; a fork is an ordinary module (tier unlisted) without them or legacy wiring.
    const product = all.get(name)!.tier === "official";
    // What a module hands out (grants, roles, isolation, job capabilities, prompts' and default grants' reach, networks) is read unsubstituted by the authority diff: outside the product it is literal, so a settings-only apply can't change it unseen.
    const raw0 = all.get(name)!.def;
    const selectors = (l: unknown) => [l ?? []].flat().map((e: any) => [e?.when, e?.unless, e?.tools]);
    if (!product && JSON.stringify([raw0.isolation, Object.values<Obj>(raw0.agents ?? {}).map((a) => [a?.connections, a?.roles, a?.isolation, a?.jobcaps]), selectors(raw0.prompts), selectors(raw0.default_grants), Object.values<Obj>(raw0.services?.run ?? {}).map((x) => x?.join), (raw0.apps ?? []).map((a: Obj) => [a?.isolation, a?.sources, a?.calls, a?.actions, a?.api?.reads])]).includes("${settings.")) fail(`module ${name}: what it hands out is literal outside the product, never \${settings.…}: its agents' connections, roles, isolation and jobcaps, its isolation, its prompts' and default grants' when, unless and tools, its services' join, and its apps' isolation, sources, calls, actions and api.reads`);
    checkCapabilities(name, def, product);
    const endpoints = product ? LEGACY_ENDPOINTS[name]?.to ?? [] : [];
    const isolation = isolationOf(def.isolation, `module ${name}`);
    // An untrusted module's services are only build-box builds from the owner's saved source (generateCompose).
    if (isolation === "untrusted" && (Object.keys(def.connections ?? {}).length || def.board_env || (def.services && Object.values<Obj>(def.services.run ?? {}).some((x) => x?.build == null)))) fail(`untrusted module ${name} may not declare connections, or services other than ones built from its own source`);
    if (def.compose != null) fail(`module ${name}: compose fragments are gone; declare services: (kernel/schemas/services.json)`);
    for (const l of def.labels ?? []) { if (labelNames.has(l.name)) fail(`duplicate label: ${l.name}`); labelNames.add(l.name); paperclip.labels.push(l); }
    for (const [id, j] of Object.entries(jobcapEntries(name, def))) { if (jobcaps[id]) fail(`duplicate jobcap: ${id}`); jobcaps[id] = { ...j, module: name }; }
    const tree = product ? { name: "product" as const, dir: productDir } : all.get(name)!.tier === "local" ? { name: "instance" as const, dir: instanceDir } : { name: "sources" as const, dir: fetch.cacheDir };
    for (const [kind, e] of Object.entries(engineEntries(name, def, root, productDir, tree))) { if (engines[kind]) fail(`two modules declare engine kind ${kind}: ${engines[kind].module} and ${name}`); engines[kind] = e; }
    for (const [id, p] of Object.entries(providerEntries(name, def, root, productDir))) { if (providers[id]) fail(`two modules declare model provider ${id}: ${providers[id].module} and ${name}`); providers[id] = p; }
    for (const [k, c] of Object.entries<Obj>(def.connections ?? {})) {
      // The launcher routes only names ROUTABLE_CONNECTION accepts (services/computer/lib.ts): any other installs green, then refuses every run granted it.
      if (!ROUTABLE_CONNECTION.test(k)) fail(`connection ${k}: the name must be lowercase letters, digits and _ (a-z, 0-9, _): the launcher cannot route ${JSON.stringify(k)}`);
      if (!Array.isArray(c.tools?.read) || !Array.isArray(c.tools?.write)) fail(`connection ${k}: tools.read and tools.write must list its tools`);
      if (c.tools.destructive != null && !Array.isArray(c.tools.destructive)) fail(`connection ${k}: tools.destructive must be a list`);
      // `unreviewed`: destructive tools whose calls skip the AI reviewer (Tier 0; still granted only by name, and code's refusals hold).
      if (c.tools.unreviewed != null && (!Array.isArray(c.tools.unreviewed) || c.tools.unreviewed.some((t: string) => !(c.tools.destructive ?? []).includes(t)))) fail(`connection ${k}: tools.unreviewed lists only its destructive tools`);
      // `owner`: destructive tools whose calls wait for the owner's own approval, never the AI reviewer's. A map tool -> on/off so a setting can switch one (`gmail_send: ${settings.x}`, on or off).
      if (c.tools.owner != null && (typeof c.tools.owner !== "object" || Array.isArray(c.tools.owner) || Object.entries<unknown>(c.tools.owner).some(([t, v]) => !(c.tools.destructive ?? []).includes(t) || !["on", "off"].includes(String(v))))) fail(`connection ${k}: tools.owner maps its destructive tools to on or off`);
      // `signed`: a sending tool -> its message-text argument, where an agent's call carries its signature (kernel/src/signature.ts).
      if (c.tools.signed != null && (typeof c.tools.signed !== "object" || Array.isArray(c.tools.signed) || Object.entries<unknown>(c.tools.signed).some(([t, a]) => ![...c.tools.write, ...(c.tools.destructive ?? [])].includes(t) || typeof a !== "string" || !a))) fail(`connection ${k}: tools.signed maps its write or destructive tools to their message-text argument`);
      // `app`: the tools an app's own code may call (kernel/src/app-principal.ts); absent, all its tools. Set only when a tool reads its caller's agent (its key, its tasks, its memory): that one is left off.
      if (c.tools.app != null && (!Array.isArray(c.tools.app) || c.tools.app.some((t: string) => ![...c.tools.read, ...c.tools.write, ...(c.tools.destructive ?? [])].includes(t)))) fail(`connection ${k}: tools.app lists only its own tagged tools`);
      if (c.tools.named != null && (!Array.isArray(c.tools.named) || c.tools.named.some((t: string) => typeof t !== "string" || !t))) fail(`connection ${k}: tools.named must be a list of its read tools`);
      // `named` only narrows a read tool out of the read shorthand: tagging a write/destructive tool named, or a tool named without read, would make the tag stand for a tool the read path forwards.
      for (const t of c.tools.named ?? []) {
        const group = ["write", "destructive"].find((g) => (c.tools[g] ?? []).includes(t));
        if (group) fail(`connection ${k}: ${t} is tagged ${group} and named: named only narrows a read tool`);
        if (!c.tools.read.includes(t)) fail(`connection ${k}: ${t} is tagged named without read: named only narrows a read tool`);
      }
      const looks = [...c.tools.read, ...c.tools.write].filter((t) => DESTRUCTIVE_NAME.test(t));
      if (looks.length) fail(`connection ${k}: ${looks.join(", ")} look${looks.length === 1 ? "s" : ""} destructive (delete, trash, remove, purge): tag ${looks.length === 1 ? "it" : "them"} destructive, granted only by name`);
      // Agents reach it only through the kernel's proxy, which forwards with the service key `auth` names (compile creates it).
      if (c.remote == null) ownEndpoint(name, def, c.url, `connection ${k}: url`, endpoints);
      if (!/^[a-z0-9_]+_service_key$/.test(c.auth ?? "")) fail(`connection ${k}: auth must name its service key secret (<name>_service_key)`);
      if (c.returns != null && !["trusted", "untrusted"].includes(c.returns)) fail(`connection ${k}: returns is trusted or untrusted`);
      if (c.model_as_caller != null && typeof c.model_as_caller !== "boolean") fail(`connection ${k}: model_as_caller is true or false`);
      // health_probes: name -> { tool, args }: the host's health probe (kernel/src/health.ts) calls that read tool as the narrowest agent granted it.
      for (const [pn, hp] of Object.entries<Obj>(c.health_probes ?? {})) {
        if (!/^[a-z][a-z0-9_]{0,30}$/.test(pn) || !hp || typeof hp !== "object" || !c.tools.read.includes(hp.tool) || (hp.args != null && (typeof hp.args !== "object" || Array.isArray(hp.args)))) fail(`connection ${k}: health_probes.${pn} is { tool: <one of its read tools>, args: {...} }`);
        if (healthProbeOwners[pn]) fail(`two connections declare health probe ${pn}: ${healthProbeOwners[pn]} and ${k}`);
        healthProbeOwners[pn] = k;
      }
      // events: what the source sends the kernel's event log: `reads` tools an agent must hold, `filter` keys a reader may select on,.
      if (c.events != null) {
        const ev = c.events;
        if (typeof ev !== "object" || Array.isArray(ev) || !Array.isArray(ev.reads) || !ev.reads.length || ev.reads.some((t: string) => !c.tools.read.includes(t)) || !Array.isArray(ev.filter) || ev.filter.some((f: unknown) => typeof f !== "string")) fail(`connection ${k}: events is { resource, kinds, filter: [keys], reads: [its read tools] }`);
        // Only keys the kernel's matcher evaluates (kernel/sdk/src/selector.ts).
        const unknown = ev.filter.filter((f: string) => !/^(kind|author|label|contains|bot|data\..+)$/.test(f));
        if (unknown.length) fail(`connection ${k}: events.filter ${unknown.join(", ")} isn't a key a reader may select on (kind, author, label, contains, bot, data.<key>)`);
      }
      put(paperclip.mcp_servers, k, { ...c, module: name }, "connection");
    }
    Object.assign(writes, writeKinds(name, def, root, instance.writes ?? {}, writes, [...all.keys()], endpoints));
    for (const x of def.contributes?.["board.signins"] ?? []) if (!connectorServed(def, x)) ownEndpoint(name, def, x.status_url, "board.signins status_url");
    // A setup flow's own sign-in service (connect_url) and pairing service: the kernel forwards the board's calls only to its own.
    for (const f of [def.contributes?.["board.setup_flows"] ?? []].flat()) {
      if (f?.status_url != null) ownEndpoint(name, def, f.status_url, "board.setup_flows status_url");
      if (f?.pair_url != null) ownEndpoint(name, def, f.pair_url, "board.setup_flows pair_url");
    }
    // The kernel signs the board's Connect in with the module's own <module>_auth_token, which its sign-in service checks (a connector-served sign-in uses the connector's).
    if (signinOf(name, def)?.auth && signinOf(name, def)!.auth!.auth_secret === `${name.replace(/-/g, "_")}_auth_token` && !(def.generated_secrets ?? []).includes(`${name.replace(/-/g, "_")}_auth_token`)) fail(`module ${name}: its sign-in needs generated_secrets: [${name.replace(/-/g, "_")}_auth_token] (the kernel's key to its /auth/*)`);
    for (const [run, r] of Object.entries(checkJobs(name, def, root))) { if (checkJobTable[run]) fail(`two modules declare check job ${run}: ${checkJobTable[run].module} and ${name}`); checkJobTable[run] = r; }
    Object.assign(checks, checkEntries(name, def));
    // Connection state is keyed by module and the board finishes a sign-in by this id. Every sign-in's service answers GET /auth/check (the Test button); a missing route fails loudly there.
    for (const x of def.contributes?.["board.signins"] ?? []) if (x.id !== name) fail(`module ${name}: a board.signins id is the module's name (got ${x.id})`);
    const { tier } = all.get(name)!;
    for (const [key, a] of Object.entries<Obj>(def.agents ?? {})) {
      const file = join(root, "agents", key, "AGENTS.md");
      if (!existsSync(file)) fail(`agent ${key}: missing ${tier === "local" ? `modules/${name}/agents/${key}/AGENTS.md` : `agents/${key}/AGENTS.md in module ${name}`}`);
      // Every agent's identity and reporting line is its module.yaml entry, so a handbook-only edit can't move anything.
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(key)) fail(`module ${name}: agent key ${key} is lowercase letters, digits and -`);
      if (/^---\s*\n/.test(readFileSync(file, "utf8"))) fail(`agent ${key}: its AGENTS.md has no frontmatter: identity is in module.yaml (name, title, description, reports_to and teammate under agents.${key})`);
      const extra = join(instanceDir, "agents", `${key}.md`);
      // A local agent's rules are its own AGENTS.md: instance rules (agents/<key>.md) are for another module's agent.
      if (tier === "local" && existsSync(extra)) fail(`${key} is a local agent: its rules are its own AGENTS.md`);
      if (a?.budget != null) fail(`agent ${key}: budget ${SPEND_GONE}`);
      // Compile-derived fields (team membership, instance rules) are never a manifest's to claim.
      const derived = Object.keys(a ?? {}).filter((f) => COMPILED_AGENT_FIELDS.includes(f));
      if (derived.length) fail(`agent ${key}: ${derived.join(", ")} ${derived.length === 1 ? "is" : "are"} compiled from instance.yaml, never set in module.yaml`);
      for (const f of ["name", "description"]) if (a?.[f] == null || a[f] === "") fail(`agent ${key}: ${f} is required`);
      if (a.max_parallel != null && !(Number.isInteger(a.max_parallel) && a.max_parallel >= 1 && a.max_parallel <= 10)) fail(`agent ${key}: max_parallel must be 1 to 10`);
      if (a.teammate !== undefined) teammateOf(a.teammate, `agent ${key}`);
      // A face file is the product's: an apply and a share carry text only, so another module's face is a kit spec.
      if (!product && a.teammate !== undefined && typeof teammateOf(a.teammate, `agent ${key}`).face === "string") fail(`agent ${key}: teammate.face outside the product is a kit spec, not a file`);
      const description = String(a.description).trim();
      put(paperclip.agents, key, {
        ...a, title: a.title ?? description, description, instructions: file, module: name, tier, isolation: isolationOf(a.isolation ?? def.isolation, `agent ${key}`),
        ...(existsSync(extra) ? { instructions_extra: extra } : {}),
      }, "agent");
    }
    for (const [key, { when, ...r }] of Object.entries<Obj>(def.routines ?? {})) {
      if (!/^[a-z0-9][a-z0-9_-]{0,80}$/.test(key)) fail(`routine ${key}: a routine's key is lowercase letters, digits, _ and -`);
      if (typeof r.agent !== "string" || !r.agent) fail(`routine ${key}: agent is required (the agent it runs as)`);
      // Setup's identity marker is setup's alone: a routine can't claim another's compiled key (a recipe's tools key on it).
      if (/aidenhq:routine:/.test(String(r.description ?? ""))) fail(`routine ${key}: its description may not carry a routine marker`);
      if (r.tools != null) fail(`routine ${key}: a routine's tools come from its recipe's uses:, never the routine`);
      if (!r.title || routineTitles.has(r.title)) fail(`duplicate routine title: ${r.title}`);
      // "Repeats: …" names the board's own recurring tasks (services/board recurring.ts): setup never takes one for a module's.
      if (String(r.title).startsWith("Repeats: ")) fail(`routine ${key}: a title starting "Repeats: " is the board's, for the owner's recurring tasks`);
      routineTitles.add(r.title);
      // `when: { forks: true }`: only while instance.yaml runs a fork; `when: { module: <name> }`: only while that module is enabled; otherwise no routine, no run.
      if (when != null && JSON.stringify(when) !== '{"forks":true}' && !(typeof when.module === "string" && Object.keys(when).length === 1)) fail(`routine ${key}: when must be { forks: true } or { module: <name> }`);
      if (when?.forks && !forksOf(instance).length) continue;
      if (when?.module && !enabled.some((n) => n === when.module)) continue;
      // A webhook's signing secrets are named from module + routine (webhookSecrets), so no routine can overwrite another's.
      if (r.secrets_prefix != null) fail(`routine ${key}: secrets_prefix is gone: a webhook's secrets are ${webhookSecrets(name, key)}_url and _secret`);
      if (r.webhook) {
        const w = webhookSecrets(name, key);
        if (webhookOf[w] && webhookOf[w] !== key) fail(`routines ${webhookOf[w]} and ${key} both name the webhook secrets ${w}: rename one`);
        webhookOf[w] = key;
        for (const n of [`${w}_url`, `${w}_secret`]) { if (secretOwner[n] && secretOwner[n] !== name) fail(`routine ${key}: its webhook secret ${n} is module ${secretOwner[n]}'s`); secretOwner[n] = name; }
      }
      put(paperclip.routines, key, { ...r, tier, ...(r.webhook ? { webhook_secrets: webhookSecrets(name, key) } : {}), ...(def.kind === "recipe" ? { uses: def.uses, ...(def.web_search ? { web: true } : {}) } : {}) }, "routine");
      if (def.kind === "recipe") recipeNeeds.set(key, def.needs);
    }
    for (const app of def.apps ?? []) addApp(app, name, { root, local: all.get(name)!.tier === "local", isolation: def.isolation });
    // A secret is one module's own: two modules claiming one name would let either mount the other's.
    for (const sec of ownSecrets(def)) {
      if (KERNEL_DEFAULTS.generated_secrets.includes(sec)) fail(`module ${name} declares the secret ${sec}, which is the kernel's`);
      if (secretOwner[sec] && secretOwner[sec] !== name) fail(`modules ${secretOwner[sec]} and ${name} both declare the secret ${sec}`);
      secretOwner[sec] = name;
    }
    for (const schema of Object.values(writers[name] ?? {})) secretOwner[sourceSecret(schema)] = name;
    const raw = all.get(name)!.def;
    const gen = generateCompose(name, { ...def, services: substitute(raw.services, settings, true), board_env: substitute(raw.board_env, settings, true) }, { root, ...(all.get(name)!.tier === "local" ? { instance: { dir: instanceDir, builder: builderOf((k) => process.env[k]) } } : {}), ...(all.get(name)!.at ? { remote: { ...all.get(name)!.at, builder: builderOf((k) => process.env[k]), inputs: all.get(name)!.inputs } } : {}), connector: join(productDir, "services/remote-mcp"), serviceBase: () => serviceBaseTag(productDir), rootServices: Object.keys(base.services ?? {}), rootNetworks: Object.keys(base.networks ?? {}), rootSecrets: Object.keys(base.secrets ?? {}), legacy: product ? legacyOf(name) : {}, writes: writers[name], workDir, settings });
    serviceShares.push(...gen.shares);
    for (const [k, s] of Object.entries(gen.services) as [string, Obj][]) {
      if (k in (base.services ?? {})) fail(`module ${name}: its service ${k} has a root service's name`);
      put(compose.services, k, s, "compose service");
      serviceModule[k] = { module: name, alias: Object.values<Obj>(s.networks).flatMap((n) => n.aliases ?? [])[0] ?? k };
    }
    for (const [k, v] of Object.entries(gen.roots)) mergeService(compose.services, k, v);
    for (const [k, v] of Object.entries(gen.secrets)) {
      if (k in compose.secrets && JSON.stringify(compose.secrets[k]) !== JSON.stringify(v)) fail(`conflicting compose secret: ${k}`);
      compose.secrets[k] = v;
    }
    // A network is one module's: a module named like another's link network (glean-board) can't define it and share it.
    for (const [k, v] of Object.entries(gen.networks)) {
      if (networkModule[k] || Object.values<Obj>(compose.networks).some((n) => n.name === v.name)) fail(`module ${name}: its network ${v.name} is already ${networkModule[k] ?? "another module"}'s`);
      networkModule[k] = name;
      compose.networks[k] = v;
    }
    dataDirs.push(...gen.dataDirs);
    localBuilds.push(...gen.localBuilds);
    stateDirs.push(...gen.stateDirs);
    stateFiles.push(...gen.stateFiles);
    // data_version: the apply snapshots the module's data when it changes (ops/lib/generations.sh).
    if (def.data_version != null && !(Number.isInteger(def.data_version) && def.data_version >= 0)) fail(`module ${name}: data_version is a whole number, 0 or more`);
    if (raw.services?.data === true) dataModules[name] = { data_version: def.data_version ?? 0 };
  }
  // A join reaches only the joined module's own network (not a module named like another's, nor one with no services).
  for (const [k, v] of Object.entries(serviceModule)) {
    for (const j of String(compose.services[k].labels?.["aidenhq.join"] ?? "").split(",").filter(Boolean)) {
      if (networkModule[`mod-${j}`] !== j) fail(`module ${v.module}: ${k} joins ${j}, which defines no network of its own`);
      // A shared service is reached only through the gate, as a shared app is (no other app may join a shared app's network).
      if (serviceShares.some((sh) => sh.name === j)) fail(`module ${v.module}: ${k} joins ${j}, whose service is shared through the gate: shared services are reached only through the gate`);
    }
  }
  checkAppSources(apps, compiled.warehouse?.sources ?? []);
  // Networks get fixed subnets (Docker's default pools run out); a duplicate fails here, never at compose up.
  const subnets: Obj = {};
  for (const [k, n] of Object.entries<Obj>(compose.networks)) {
    const sub = n.ipam?.config?.[0]?.subnet;
    if (sub && subnets[sub]) fail(`networks ${subnets[sub]} and ${k} hash to the same subnet ${sub}: rename one module`);
    if (sub) subnets[sub] = k;
  }

  // Shared access: the gate and cloudflared when `edge` is set, else the gate's door (scripts/edge.ts, docs/design/app-doors.md); a shared module service is a shared app to the gate.
  // A leftover apps.yaml (an install not yet moved to apps in modules): its apps exactly as the move writes them (compiler/apps-move.ts).
  const where = homesOf([...all.values()].map((m) => ({ name: m.name, tier: m.tier, kind: m.def.kind })));
  const ownerSettings: Obj = { ...(instance.apps ?? {}) };
  for (const e of appsOf(existsSync(join(instanceDir, APPS_FILE)) ? readFileSync(join(instanceDir, APPS_FILE), "utf8") : undefined)) {
    const { app: { feedback_to: feedbackTo, ...app }, settings: owned } = splitApp(e);
    addApp(app, moduleFor(e.name, where), { local: true });
    if (feedbackTo !== undefined) {
      const [key, r] = feedbackRoutine(e.name, String(feedbackTo));
      if (routineTitles.has(r.title)) fail(`duplicate routine title: ${r.title}`);
      routineTitles.add(r.title);
      put(paperclip.routines, key, { ...r, tier: "local" }, "routine");
    }
    if (owned) ownerSettings[e.name] = Object.hasOwn(ownerSettings, e.name) ? fail(`app ${e.name}: instance.yaml apps.${e.name} and apps.yaml both set it`) : owned;
  }
  ownerAppSettings(ownerSettings, apps, [...all.values()].flatMap((m) => (m.def.apps ?? []).map((a: Obj) => a.name)));
  for (const sh of serviceShares) if (apps.some((a) => a.name === sh.name)) fail(`module ${sh.name} shares a service, but an app is already named ${sh.name}`);
  // The board reads its points once at start: their hash recreates it on the apply that changes them.
  mergeService(compose.services, "board", { environment: { BOARD_POINTS_REV: createHash("sha256").update(JSON.stringify(points.board ?? {})).digest("hex").slice(0, 16) }, secrets: [] });
  // apps-mcp likewise reads the warehouse's sources once at start: a changed list recreates it (before compile.ts adds the logins, so staged and real agree).
  mergeService(compose.services, "apps-mcp", { environment: { WAREHOUSE_POINTS_REV: createHash("sha256").update(JSON.stringify(points.warehouse ?? {})).digest("hex").slice(0, 16) }, secrets: [] });
  const edge = edgeConfig(settings, [...apps, ...serviceShares], door);
  if (edge) {
    for (const [k, svc] of Object.entries(edge.compose.services)) mergeService(compose.services, k, svc);
    Object.assign(compose.secrets, edge.compose.secrets);
    for (const [k, url] of Object.entries<string>(edge.urls)) compose.services[k].environment = { ...compose.services[k].environment, AIDENHQ_APP_URL: url };
  }
  // A module service's names are its alone: never another module's or a root service's, or a URL could reach the wrong module with this one's key.
  const claimed: Obj = {};
  for (const [k, v] of Object.entries(serviceModule)) {
    for (const n of new Set([k, v.alias])) {
      if (claimed[n] || (n !== k && (n in compose.services || n in (base.services ?? {})))) fail(`module ${v.module}: the service name ${n} is already ${claimed[n] ? `module ${claimed[n]}'s` : "a root service's"}`);
      claimed[n] = v.module;
    }
  }
  for (const k of Object.keys(compose.services)) if (!serviceModule[k] && claimed[k]) fail(`module ${claimed[k]}: the service name ${k} is a root service's`);
  // A service not running now (its `when:`) keeps its names too: its endpoints may name it (ownEndpoint).
  for (const name of enabled) for (const svc of Object.keys(all.get(name)!.def.services?.run ?? {})) for (const n of new Set([svc, svc.startsWith(`${name}-`) ? svc : `${name}-${svc}`])) {
    const other = Object.hasOwn(claimed, n) && claimed[n] !== name ? claimed[n] : undefined;
    if (other || Object.hasOwn(base.services ?? {}, n)) fail(`module ${name}: the service name ${n} is already ${other ? `module ${other}'s` : "a root service's"}`);
    claimed[n] = name;
  }
  checkPorts([base, compose], [[GATE_PORT, "gate"], [AUTH_PORT, "the kernel's sign-in listener"], ...(edge?.gate?.test_listener ? [[TEST_LISTENER_PORT, "the gate's test listener"] as [number, string]] : []), ...apps.filter((a) => Number.isInteger(a.port)).map((a): [number, string] => [a.port, `app ${a.name}`])]);

  expandTeams(instance, paperclip, warnings);

  // Departments: the kernel's registry (kernel/defaults.json) then instance.yaml `departments:`; an agent's `department:` must name one, default `general`; setup stores the resolved entry in agent metadata.
  const departments = [...KERNEL_DEFAULTS.departments, ...(instance.departments ?? [])];
  if (!departments.some((d) => d?.id === "general")) departments.push({ id: "general", name: "General" });
  const deptIds = new Set<string>();
  for (const d of departments) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(d?.id ?? "") || typeof d.name !== "string" || !d.name.trim()) fail(`departments: each needs an id (a-z, 0-9, -) and a name`);
    if (deptIds.has(d.id)) fail(`departments: ${d.id} is listed twice`);
    deptIds.add(d.id);
  }
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) {
    const id = a.department ?? "general";
    const order = departments.findIndex((d) => d.id === id);
    if (order < 0) fail(`agent ${key}: department ${id} is not in the registry (one of ${[...deptIds].join(", ")}; an instance adds its own under departments: in instance.yaml)`);
    const d = departments[order];
    a.department = { id, name: d.name.trim(), ...(d.description ? { description: String(d.description).trim() } : {}), order };
  }

  // The description is how other agents route work to an agent (task_team and fleet_catalog read it).
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) if (!a.description) fail(`agent ${key} has no description: it is how others route work to it`);

  const rolesOf = (m: string) => ({ declares: [all.get(m)?.def.roles?.declares ?? []].flat().map((d) => String(d?.id ?? d)), requests: [all.get(m)?.def.roles?.requests ?? []].flat().map((r) => String(r).replace(/\?$/, "")) });
  const roleOwner: Obj = {};
  for (const name of enabled) for (const r of rolesOf(name).declares) roleOwner[r] = roleOwner[r] ? fail(`role ${r}: declared by ${roleOwner[r]} and ${name}`) : name;
  // A role a product module declares (enabled or not) is the product's, from the pinned manifests: no other module, a fork included, may declare it.
  const productRoles = new Map([...all.values()].flatMap((m) => (m.tier === "official" ? [m.def] : m.productDef ? [m.productDef] : []).flatMap((d) => [d.roles?.declares ?? []].flat().map((r: Obj) => [String(r?.id ?? r), m.name] as [string, string]))));
  for (const name of enabled) if (all.get(name)!.tier !== "official") for (const r of rolesOf(name).declares) if (productRoles.has(r)) fail(`module ${name}: role ${r} is declared by the product's ${productRoles.get(r)}`);
  // Kernel roles are the kernel's: a module only requests one, and declares none, nor a role named after a write kind (it could pass for the grant to file the kind).
  for (const name of enabled) {
    for (const r of rolesOf(name).declares) if (r.startsWith("kernel.") || Object.hasOwn(writes, r) || Object.hasOwn(KERNEL_KINDS, r)) fail(`module ${name}: declares role ${r}, which is the kernel's namespace or a write kind's name`);
    for (const r of rolesOf(name).requests) if (r.startsWith("kernel.") && !Object.hasOwn(KERNEL_ROLES, r)) fail(`module ${name}: requests role ${r}, which the kernel doesn't define (${Object.keys(KERNEL_ROLES).join(", ")})`);
  }
  const defaultGrants = enabled.flatMap((name) => [all.get(name)!.def.default_grants ?? []].flat().map((g) => {
    if ((g.tools ?? []).some((t: string) => !Object.hasOwn(all.get(name)!.def.connections ?? {}, t.split(".")[0]!))) fail(`module ${name}: default_grants name only its own connections' tools (connection.tool)`);
    return { when: g.when ?? {}, unless: g.unless ?? {}, tools: g.tools ?? [] };
  }));
  // Grants `connection: read | write | [tools]` resolve to tool lists; a grant to a connection that isn't enabled fails unless `name?`. instance overrides.agents.<key>.connections apply per connection before resolving (a key replaces the module's optional `key?` too).
  for (const [key, o] of Object.entries<Obj>(instance.overrides?.agents ?? {})) {
    if (o?.connections == null) continue;
    const a = paperclip.agents[key] ?? fail(`unknown agent: ${key}`);
    if (a.tier === "local") fail(`override overrides.agents.${key}.connections: a local agent's grants are in modules/${a.module}/module.yaml`);
    if (typeof o.connections !== "object" || Array.isArray(o.connections)) fail(`override overrides.agents.${key}.connections: a map of connection: read | write | [tools]`);
    const conns: Obj = { ...(a.connections ?? {}) };
    for (const [c, g] of Object.entries(o.connections)) {
      const name = RENAMED_CONNECTIONS[c] ?? c;
      if (name !== c) warnings.push(`overrides.agents.${key}.connections.${c} was renamed to ${name}: carried over, update instance.yaml`);
      delete conns[`${name}?`];
      conns[name] = g;
    }
    a.connections = conns;
  }
  // A connection no module declares may be one the owner added from the board's form: `name?` is then kept for the kernel to resolve.
  const declaredConnections = new Set([...all.values()].flatMap((m) => Object.keys(m.def.connections ?? {})));
  const runtimeConnection = (name: string) => LISTED_NAME.test(name) && !declaredConnections.has(name);
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) {
    a.profile ??= "crew";
    if (a.reports_to && !paperclip.agents[a.reports_to]) fail(`${key}: reports_to ${a.reports_to}, which is not enabled`);
    // A role written `id?` is held only while the module declaring it is enabled (like an optional grant `connection?`).
    a.roles = (a.roles ?? []).filter((r: string) => !String(r).endsWith("?") || roleOwner[r.slice(0, -1)]).map((r: string) => String(r).replace(/\?$/, ""));
    const tools: Obj = {};
    const untrusted = a.isolation === "untrusted" || all.get(a.module)?.def.isolation === "untrusted";
    // Only the grants below make `listed`: a manifest's own field would grant past the checks.
    if (a.listed !== undefined) fail(`${key}: listed is compiled from \`name?\` grants, never written`);
    const listed: Obj = {};
    for (const [raw, grant] of Object.entries<any>(a.connections ?? {})) {
      const name = raw.replace(/\?$/, "");
      const c = paperclip.mcp_servers[name];
      if (!c) {
        // A connection the owner added on the board (kernel/src/listed-connections.ts), granted with the same read | write | [tools].
        if (raw.endsWith("?") && runtimeConnection(name)) {
          if (!(grant === "read" || grant === "write" || (Array.isArray(grant) && grant.length && grant.every((t) => typeof t === "string")))) fail(`${key}: grant to ${name} must be read, write or a list of tools`);
          if (untrusted && grant !== "read") fail(`${key}: an untrusted module's agent may only read ${name} (a connection added on the board)`);
          listed[name] = grant;
          continue;
        }
        if (raw.endsWith("?")) continue;
        fail(`${key}: grant to ${name}, which is not enabled (enable its module, or write "${name}?" to make the grant optional; "${name}?" also names a connection added on the board)`);
      }
      const all = [...c.tools.read, ...c.tools.write, ...(c.tools.destructive ?? [])];
      const list = grant === "read" ? readTools(c) : grant === "write" ? [...readTools(c), ...c.tools.write] : Array.isArray(grant) ? grant : fail(`${key}: grant to ${name} must be read, write or a list of tools`);
      for (const t of list) if (!all.includes(t)) fail(`${key}: ${name} has no tool ${t}`);
      tools[name] = list;
      if (!tools[name].length) delete tools[name];
    }
    // Default grants (a module's `default_grants:`, same tests as prompts), e.g. owner_channel.notify for every crew agent outside untrusted modules.
    for (const g of defaultGrants) if (promptApplies(g, { ...a, profile: a.profile ?? "crew", enabled_tools: tools }, enabled)) for (const t of g.tools) {
      const [c, tool] = t.split(".");
      if (!tools[c]?.includes(tool)) tools[c] = [...(tools[c] ?? []), tool];
    }
    delete a.connections;
    if (Object.keys(listed).length) a.listed = listed;
    if (a.jobcaps != null) {
      if (!Array.isArray(a.jobcaps)) fail(`${key}: jobcaps is a list of jobcap ids`);
      const ids: string[] = [];
      for (const raw of a.jobcaps) {
        const id = String(raw).replace(/\?$/, "");
        const j = jobcaps[id];
        if (!j) { if (String(raw).endsWith("?")) continue; fail(`${key}: unknown jobcap ${id} (enable its module, or write "${id}?" to make it optional)`); }
        ids.push(id);
      }
      a.jobcaps = [...new Set(ids)].sort();
    }
    a.mcp_servers = Object.keys(tools);
    a.enabled_tools = tools;
    if (a.chat != null) a.chat = chatBlock(key, a.chat, tools);
    for (const r of a.roles) {
      // A kernel role an agent holds: its module requests it; a module-held one (kernel.apply) is never an agent's.
      if (Object.hasOwn(KERNEL_ROLES, r)) {
        if (KERNEL_ROLES[r]!.holder !== "agent") fail(`${key}: ${r} is a module's role, never an agent's`);
        if (!rolesOf(a.module).requests.includes(r)) fail(`${key}: module ${a.module} may not grant ${r} (list it under roles.requests)`);
        continue;
      }
      if (!roleOwner[r]) fail(`${key}: unknown role ${r} (declared: ${Object.keys(roleOwner).join(", ")})`);
      if (roleOwner[r] !== a.module && !rolesOf(a.module).requests.includes(r)) fail(`${key}: module ${a.module} may not grant ${r} (declare it, or list it under roles.requests)`);
    }
    // The module's own isolation counts too: an agent can't opt itself out of an untrusted module.
    if (a.isolation === "untrusted" || all.get(a.module)?.def.isolation === "untrusted") {
      if (a.roles.length) fail(`${key}: an untrusted module's agent may not have roles`);
      // It changes nothing about itself (its handbook, a shared skill): self_change is a write, however it was granted.
      for (const t of ["self_change", "change_settings"]) if ((tools.paperclip_tasks ?? []).includes(t)) fail(`${key}: an untrusted module's agent may not have paperclip_tasks.${t}`);
      for (const [name, list] of Object.entries<Obj>(tools)) {
        const writes = list.filter((t: string) => writeTools(paperclip.mcp_servers[name]).includes(t));
        if (writes.length) fail(`${key}: an untrusted module's agent may not have ${name} write tools (${writes.join(", ")})`);
      }
    }
  }
  // delegate_to: agents a module agent may assign work to (the tasks bridge refuses others): keys, `key?` (only when that module is on), or app-owners.
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) {
    if (a.delegate_to === undefined) continue;
    if (!Array.isArray(a.delegate_to)) fail(`${key}: delegate_to is a list of agent keys (or app-owners)`);
    for (const k of a.delegate_to) if (k !== "app-owners" && !k.endsWith("?") && !paperclip.agents[k]) fail(`${key}: delegate_to names ${k}, which is not an enabled agent (write "${k}?" if optional)`);
    a.delegate_to = a.delegate_to.map((k: string) => k.replace(/\?$/, "")).filter((k: string) => k === "app-owners" || paperclip.agents[k]);
  }
  const faces: Record<string, string> = {};
  compileTeammates(paperclip.agents, enabled, faces);
  heartbeatRoutines(paperclip, settings, instance.overrides?.agents ?? {}, routineTitles); // before the overrides, which may change their schedules
  for (const [key, r] of Object.entries<Obj>(paperclip.routines)) if (!paperclip.agents[r.agent]) fail(`routine ${key}: agent ${r.agent} is not enabled`);
  // A recipe's routine: its run's tools, from what its agent holds after every grant (overrides included).
  for (const [key, r] of Object.entries<Obj>(paperclip.routines)) {
    if (r.uses == null) { if (r.web != null) fail(`routine ${key}: web comes from its recipe's web_search:, never the routine`); continue; }
    // A crew agent only (Engineer/session powers go by profile, beyond any tool list).
    if ((paperclip.agents[r.agent].profile ?? "crew") !== "crew") fail(`routine ${key}: a recipe runs as a crew agent (${r.agent} is ${paperclip.agents[r.agent].profile})`);
    r.tools = recipeTools(key, r.uses, r.agent, paperclip.agents[r.agent].enabled_tools ?? {}, paperclip.mcp_servers);
    delete r.uses;
  }

  const scheduleOverrides = new Set<string>(); // routines whose schedules an override set: those may still say `cron:` (once, with a warning)
  for (const [kind, entries] of Object.entries<Obj>(instance.overrides ?? {})) {
    if (!OVERRIDABLE[kind as keyof typeof OVERRIDABLE]) fail(`override not allowed: ${kind}`);
    if (kind === "all") {
      for (const f of Object.keys(entries ?? {})) if (!OVERRIDABLE.all.includes(f)) fail(`override not allowed: all.${f}`);
      continue; // skills: effectiveSkills, below
    }
    for (const [key, fields] of Object.entries(entries ?? {})) {
      const target = paperclip[kind][key] ?? fail(`unknown ${kind.slice(0, -1)}: ${key}`);
      for (const [f, v] of Object.entries<any>(fields ?? {})) {
        if (kind === "routines" && f === "status") fail(`override not allowed: routines.${key}.status: a routine's pause and resume are live (its module's page, or Aiden's fleet_control), never a file; delete it`);
        // An override's old `image:` is the owner's word: it replaces the module's `computer:` before the conversion.
        if (kind === "agents" && f === "image") { delete target.computer; target.image = v; retireImages({ [key]: target }, (w) => warnings.push(w)); continue; }
        if (!OVERRIDABLE[kind as keyof typeof OVERRIDABLE].includes(f)) fail(`override not allowed: ${kind}.${key}.${f}`);
        if (kind === "agents" && (f === "connections" || f === "skills")) continue; // connections: merged before grants resolved, above; skills: effectiveSkills, below
        if (kind === "agents" && f === "handbook_fork") {
          if (target.tier === "local") fail(`${key} is a local agent: its rules are its own AGENTS.md`);
          if (!/^[0-9a-f]{40}$/.test(String(v))) fail(`override agents.${key}.handbook_fork must be the module blob sha it was copied from`);
          const fork = join(instanceDir, "agents", key, "AGENTS.md");
          if (!existsSync(fork)) fail(`override agents.${key}.handbook_fork: missing agents/${key}/AGENTS.md`);
          target.instructions = fork;
        }
        // A bigger host runs more of one agent's work at once; the computer pool (settings.computers_max) must still cover box agents.
        if (f === "max_parallel" && !(Number.isInteger(v) && v >= 1 && v <= 10)) fail(`override ${kind}.${key}.max_parallel must be 1 to 10`);
        if (f === "name" && !target.teammate) fail(`override agents.${key}.name: only a teammate is renamed`);
        if (kind === "routines" && f === "schedules") scheduleOverrides.add(key);
        target[f] = v;
      }
    }
  }
  // Every teammate's name against every other agent's name and key, hidden ones included: chat's @name and the task tools address agents by either.
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) {
    if (!a.teammate) continue;
    // A teammate's page is #/team/<key>; these keys are Team's own pages (services/board/web/src/App.tsx parseRoute).
    if (TEAM_PAGES.has(key)) fail(`agent ${key}: a teammate can't have the key ${key}: #/team/${key} is a Team page; give the agent another key`);
    // A hidden agent (local, team member) already holding a default name: the teammate goes by its key until renamed; two teammates' names colliding fail below.
    const hidden = Object.fromEntries(Object.entries<{ name: string; teammate?: unknown }>(paperclip.agents).filter(([k, o]) => !o.teammate || k === key));
    let bad = teammateNameProblem(a.name, key, paperclip.agents);
    const clash = instance.overrides?.agents?.[key]?.name === undefined && !teammateNameProblem(a.name, key, {}) && teammateNameProblem(a.name, key, hidden);
    if (clash) {
      const words = key.split("-").filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ").replace(/^[^A-Za-z]+/, "");
      const byKey = words.split(" ").slice(0, 3).join(" ").slice(0, 20).trim() || "Teammate";
      const free = [byKey, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${byKey} ${n}`)].find((n) => !teammateNameProblem(n, key, paperclip.agents));
      if (free) {
        warnings.push(`agent ${key}: name ${JSON.stringify(a.name)}: ${clash}; it is called ${free} until you rename it (overrides.agents.${key}.name)`);
        a.name = free;
        bad = undefined;
      }
    }
    if (bad) fail(`agent ${key}: name ${JSON.stringify(a.name)}: ${bad}`);
  }
  for (const [key, r] of Object.entries<Obj>(paperclip.routines)) {
    // `trial: true`: run once when the owner sets up its teammate, never on a schedule or event (checked after overrides, which may set schedules).
    if (r.trial !== undefined && (r.trial !== true || r.schedules?.length || r.event != null)) fail(`routine ${key}: trial is true, on a routine with no schedules and no event (it runs once when its teammate is set up)`);
    // `after_connect: <connection>`: one run, the first time that connection connects (kernel/src/connection-state.ts), besides any schedule.
    if (r.after_connect !== undefined && (typeof r.after_connect !== "string" || !/^[a-z][a-z0-9_]{0,40}$/.test(r.after_connect) || r.trial !== undefined)) fail(`routine ${key}: after_connect is a connection's name, on a routine that is not a trial`);
    // `needs: [<connection>, ...]`: its schedules fire only while each connection is ready (kernel/src/routine-needs.ts).
    if (r.needs !== undefined && (!Array.isArray(r.needs) || !r.needs.length || r.needs.some((c: unknown) => typeof c !== "string" || !/^[a-z][a-z0-9_]{0,40}$/.test(c)))) fail(`routine ${key}: needs is a list of connection names`);
    for (const c of r.needs ?? []) if (!paperclip.mcp_servers[c]) warnings.push(`routine ${key}: needs ${c}, which isn't installed: its schedules wait until it is`);
    // `after_setup: true`: one run once the owner finishes onboarding (the board's Get started), besides any schedule.
    if (r.after_setup !== undefined && (r.after_setup !== true || r.trial !== undefined)) fail(`routine ${key}: after_setup is true, on a routine that is not a trial`);
    if (r.schedules !== undefined) r.schedules = expandSchedules(key, r.schedules, r.tier !== "official" || scheduleOverrides.has(key), settings.timezone, warnings);
    if (r.event != null) { if (r.tools != null) recipeEvent(key, r, paperclip, recipeNeeds.get(key) ?? []); eventRoutine(key, r, paperclip, settings); } // else Paperclip runs it in UTC
    // Status at creation; Paperclip then owns pause/resume. Third-party routines start paused until the Library install resumes them; official ones start paused only if they declare `status: paused`.
    r.status = THIRD_PARTY.includes(r.tier) || (r.tier === "official" && r.status === "paused") ? "paused" : "active";
  }
  // An app's feedback handlers: the agents whose routine runs on its app.feedback event. apps-mcp lets them list and close its
  // feedback (`feedback_by`); tasks-mcp marks what they relay to others as untrusted app feedback (`feedback_for`).
  // Only routines decide it: a module can't declare it.
  for (const app of apps) delete app.feedback_by;
  for (const r of Object.values<Obj>(paperclip.routines)) {
    if (r.event?.connection !== "apps" || !(r.event.kind ?? []).includes("app.feedback")) continue;
    const every = !r.event.resource || r.event.resource.includes("*");
    for (const app of apps.filter((x: Obj) => every || r.event.resource.includes(x.name))) {
      app.feedback_by = [...new Set([...(app.feedback_by ?? []), r.agent])];
      const agent = paperclip.agents[r.agent];
      agent.feedback_for = [...new Set([...(agent.feedback_for ?? []), app.name])];
    }
  }
  // The gateway's and grader's grants fields (grantEntry), checked after the overrides that may set them.
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) {
    if (a.graded != null && typeof a.graded !== "boolean") fail(`${key}: graded is true, false or absent`);
    if (a.profile != null && !JOB_PROFILES.includes(a.profile)) fail(`${key}: profile is ${JOB_PROFILES.join(", ")} (absent: crew)`);
    // The session role (Tier 0 writes on a long-lived job) belongs to the session profile alone; the kernel drops it from any other at admission.
    if ((a.roles ?? []).includes("kernel.session") && a.profile !== "session") fail(`agent ${key}: the kernel.session role is for a profile-session agent`);
    // ops-mcp acts in Paperclip as one agent (paperclip-setup.ts): kernel.ops-key has at most one holder.
    const other = (a.roles ?? []).includes("kernel.ops-key") && !a.member_of && Object.keys(paperclip.agents).find((k) => k !== key && !paperclip.agents[k].member_of && (paperclip.agents[k].roles ?? []).includes("kernel.ops-key"));
    if (other) fail(`agent ${key}: only one agent may hold kernel.ops-key (${other} does)`);
    if (a.caps != null) fail(`${key}: caps ${SPEND_GONE}`);
  }

  // routine `model:`/`reasoning_effort:` replace the agent's for its tasks (grantEntry's `routines`, read at admission).
  for (const [key, r] of Object.entries<Obj>(paperclip.routines)) for (const f of ["model", "reasoning_effort"]) if (r[f] != null && (typeof r[f] !== "string" || !r[f].trim())) fail(`routine ${key}: ${f} must be a string`);

  // Each connection's service learns its module (the caller assertion's audience) and where the kernel is, never the grants table; a root-compose connection (apps-mcp) is wired the same way by hand.
  const owners: Obj = {};
  // A module's service by the name its URLs use (its key, or the old name it keeps as an alias), in that module only.
  const serviceOf = (module: string, host: string) => Object.entries(serviceModule).find(([k, v]) => v.module === module && (k === host || v.alias === host))?.[0];
  for (const [name, c] of Object.entries<Obj>(paperclip.mcp_servers)) {
    const host = c.url && new URL(c.url).hostname;
    // Served from the root compose (apps-mcp, wired there by hand), or by a module that runs no services here.
    if (c.remote != null || host in (base.services ?? {}) || !Object.values<Obj>(serviceModule).some((v) => v.module === c.module)) continue;
    const key = serviceOf(c.module, host) ?? fail(`connection ${name}: ${host} isn't one of module ${c.module}'s services`);
    const svc = compose.services[key];
    // One service may serve several connections of its own module (github-mcp: AidenHQ's tools and GitHub's own MCP, one sign-in).
    if (owners[key] && paperclip.mcp_servers[owners[key]].module !== c.module) fail(`connections ${owners[key]} and ${name} share the service ${key}`);
    owners[key] = name;
    svc.environment = { PAPERCLIP_URL: "http://paperclip:3100", ...svc.environment, AIDENHQ_MODULE: c.module, AIDENHQ_KERNEL_URL: `\${AIDENHQ_KERNEL_URL:-${KERNEL_URL}}` };
  }
  for (const [id, j] of Object.entries(jobcaps)) {
    if (j.url != null && !serviceOf(j.module, new URL(j.url).hostname)) fail(`jobcap ${id}: ${new URL(j.url).hostname} isn't one of module ${j.module}'s services`);
    delete j.module;
  }
  // The kernel's connection table (config/kernel/connections.json): where each connection is and with which key.
  const connections = Object.fromEntries(Object.entries<Obj>(paperclip.mcp_servers).map(([k, c]) => [k, {
    url: c.url, auth_secret: c.auth, module: c.module, returns: c.returns ?? "untrusted",
    tools: { read: [...c.tools.read], write: [...c.tools.write], destructive: [...(c.tools.destructive ?? [])], ...(c.tools.named?.length ? { named: [...c.tools.named] } : {}), ...(c.tools.unreviewed?.length ? { unreviewed: [...c.tools.unreviewed] } : {}), ...(c.tools.signed ? { signed: { ...c.tools.signed } } : {}), ...(c.tools.app ? { app: [...c.tools.app] } : {}), ...(Object.values(c.tools.owner ?? {}).some((v) => v === "on") ? { owner: Object.entries<unknown>(c.tools.owner).filter(([, v]) => v === "on").map(([t]) => t) } : {}) }, ...(c.tool_timeout_sec ? { tool_timeout_s: c.tool_timeout_sec } : {}),
    ...(c.model_as_caller === true ? { model_as_caller: true } : {}),
    ...(c.health_probes ? { health_probes: c.health_probes } : {}),
    ...(c.events ? { events: c.events } : {}),
    ...(c.remote ? { remote: c.remote } : {}),
  }]));
  // The connector mounts every vault secret a shipped definition names (its url file, its header key). These are vault secrets,
  // not the module's own: a marketplace or local module must not name the platform's (paperclip_auth_secret) or mount them.
  const rootSecrets = new Set(Object.keys(base.secrets ?? {}));
  const served = Object.values<Obj>(paperclip.mcp_servers).filter((c) => c.remote);
  const mountedInConnector = [...new Set(served.flatMap((c) => [c.remote.url_file, c.remote.auth?.secret_file]).filter(Boolean).map((f: string) => basename(f)))];
  if (mountedInConnector.length) {
    const connector = compose.services[CONNECTOR_SERVICE] ?? fail(`connection ${served[0]!.module}: no connector service (enable the ${CONNECTOR_MODULE} module)`);
    for (const f of mountedInConnector) if (rootSecrets.has(f)) fail(`connection ${served[0]!.module}'s connector names the platform secret ${f}: a module mounts only its own`);
    connector.secrets = [...new Set([...(connector.secrets ?? []), ...mountedInConnector])];
    for (const f of mountedInConnector) compose.secrets[f] = { file: `\${AIDENHQ_SECRETS_DIR}/${f}` };
  }
  // A page may propose a setting its module, or a module it requires, declares.
  const declaresSetting = (module: string, key: string) => [module, ...(all.get(module)?.def.requires ?? [])].some((m) => Object.hasOwn(all.get(String(m))?.def.settings ?? {}, key));
  const ownSetting = (module: string, key: string) => Object.hasOwn(all.get(module)?.def.settings ?? {}, key);
  const ownSecret = (module: string, name: string) => [all.get(module)?.def.secrets?.provided ?? []].flat().some((x: Obj) => x?.name === name && x.setup != null);
  modulePages(points.board?.pages ?? [], connections, writes, declaresSetting, { setting: ownSetting, secret: ownSecret });
  moduleReads(points.board?.reads ?? [], connections, writes);
  // board.reach (the teammate page's How to reach card): each row reads one of its module's own settings, and edits one of its own setup secrets.
  for (const x of points.board?.reach ?? []) {
    if (!ownSetting(String(x.module), String(x.setting))) fail(`module ${x.module}: board.reach ${x.id}: setting ${x.setting} isn't one of its own settings`);
    if (x.secret_map != null && !ownSecret(String(x.module), String(x.secret_map))) fail(`module ${x.module}: board.reach ${x.id}: secret_map ${x.secret_map} isn't a \`setup:\` secret of ${x.module}`);
  }

  // Prompt contributions: each crew agent's handbook gets sections whose `when` holds and `unless` doesn't, after the kernel's own, ordered first/normal/last, then module, then id; an Engineer gets those its entry's `when` admits; after overrides (which may set heartbeat or image).
  const prompts = enabled.flatMap((n) => promptEntries(n, all.get(n)!.def, all.get(n)!.root)).sort(promptOrder);
  if (new Set(prompts.map((p) => p.id)).size !== prompts.length) fail("two prompts share an id");
  paperclip.prompts = Object.fromEntries(prompts.map((p) => [p.id, { file: p.file, ...(p.lane ? { lane: true } : {}) }]));
  for (const a of Object.values<Obj>(paperclip.agents)) if (["crew", "engineer", "session"].includes(a.profile) && prompts.some((p) => promptApplies(p, a, enabled))) a.prompts = prompts.filter((p) => promptApplies(p, a, enabled)).map((p) => p.id);
  // Skills (modules/<m>/skills/<name>/SKILL.md): each agent and its jobs get exactly its effective list (effectiveSkills).
  const skills = [...all.values()].flatMap((m) => skillEntries(m.name, m.root, enabled.includes(m.name)).map((s) => ({ ...s, enabled: enabled.includes(m.name) })));
  const enabledSkills = skills.filter((s) => s.enabled);
  if (enabledSkills.length) paperclip.skills = Object.fromEntries(enabledSkills.map((s) => [s.id, { dir: dirname(s.file), description: s.summary }]));
  const skillCatalog = Object.fromEntries(skills.map((s) => [s.id, s.enabled]));
  // Required reading fits under the engine's cut: a long SKILL.md or prompt is read in part with its middle dropped, so detail moves to a reference file.
  for (const { id, file } of [...enabledSkills, ...prompts]) {
    const n = readFileSync(file, "utf8").length;
    if (n <= READING_MAX) continue;
    // An official module's oversize text fails; a local or marketplace module's skill warns. Detail goes in references/<name>.md beside SKILL.md.
    const message = `${id} (${basename(dirname(file))}/${basename(file)}): ${n} characters; required reading stays under ${READING_MAX} (modules/agent-anatomy.md "Required reading"): move detail to references/<name>.md beside SKILL.md`;
    if (all.get(id.slice(0, id.indexOf(".")))?.tier === "official") fail(message); else warnings.push(message);
  }
  const skillTools: Record<string, string[]> = Object.fromEntries(enabledSkills.map((s) => [s.id, s.tools]));
  // Checked once, whatever the agents: the enabled ids every runnable agent gets (a team record never runs).
  const everyoneIds = { add: effectiveSkills("all", {}, undefined, skillCatalog, (m) => warnings.push(m), instance.overrides?.all?.skills) };
  const everyone = new Set<string>(everyoneIds.add);
  const saved = Array.isArray(instance.overrides?.all?.skills?.add) ? (instance.overrides.all.skills.add as string[]).filter((id) => Object.hasOwn(skillCatalog, id)) : [];
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) {
    const ids = effectiveSkills(key, a, instance.overrides?.agents?.[key]?.skills, skillCatalog, (m) => warnings.push(m), a.team ? undefined : everyoneIds);
    const from: Obj = {};
    for (const id of ids) {
      const [module, name] = [id.slice(0, id.indexOf(".")), id.slice(id.indexOf(".") + 1)];
      if (from[name]) fail(`agent ${key}: modules ${from[name]} and ${module} both give it a skill named ${name}`);
      from[name] = module;
    }
    for (const id of ids) {
      const missing = (skillTools[id] ?? []).filter((t) => !a.enabled_tools?.[t.split(".")[0]!]?.includes(t.split(".")[1]));
      if (missing.length) fail(`agent ${key}: skill ${id} calls ${missing.join(", ")}, which the agent is not granted (grant them in its connections${everyone.has(id) ? `; ${id} is on the every-agent list (overrides.all.skills.add): every agent needs those grants, so remove it from the list, or from ${key} with overrides.agents.${key}.skills.remove` : ""})`);
    }
    if (ids.length) a.skills = ids;
    else delete a.skills;
  }
  if (saved.length) paperclip.all_skills = [...new Set(saved)].sort(); // for the board's Skills page
  paperclip.outcomes = outcomesOf(instance.outcomes, paperclip.agents);
  const profile = profileOf(instanceDir, warnings);
  if (profile) paperclip.owner_profile = profile;
  // The kernel first, always on, then every module; every marketplace the instance reads is listed even when empty (the board's Marketplaces rows).
  const markets = (() => { try { return marketplacesOf(instance).map(({ name, at }) => ({ name, url: at.url, path: at.path, sha: at.sha, ...(name === "library" && defaultLibrary ? { builtin: true } : {}) })); } catch { return []; } })();
  const kernelEntry: Obj = { name: "kernel", description: "The kernel: the settings every instance has.", enabled: true, chosen: false, requires: [], agents: [], teammates: [], routines: [], connections: [], apps: [], marketplaces: markets, ...(revision ? { revision } : {}), settings: Object.fromEntries(Object.entries(KERNEL_SETTINGS).map(([k, d]) => [k, { ...("default" in d ? { default: d.default } : {}), ...(d.values ? { values: d.values } : {}), ...(d.required ? { required: true } : {}), ...(d.title ? { title: d.title } : {}), ...(d.install ? { install: true } : {}), ...(d.writers ? { writers: d.writers } : {}), ...numberBounds(d), ...(d.doc ? { doc: d.doc } : {}) }])) };
  const catalog = [kernelEntry, ...[...all.values()].map(({ name, root, def, marketplace, tier, sha, source, at, author, pinned }) => ({
    name, description: def.description ?? "", enabled: enabled.includes(name), chosen: chosen.includes(name), requires: def.requires ?? [],
    ...(def.replaces ? { replaces: [def.replaces].flat().map(String) } : {}),
    agents: Object.keys(def.agents ?? {}), routines: Object.keys(def.routines ?? {}), connections: Object.keys(def.connections ?? {}),
    teammates: catalogTeammates(name, root, def, paperclip.agents, departments, faces, warnings),
    apps: (def.apps ?? []).map((a: Obj) => a.name), ...(sha ? { revision: sha } : revision ? { revision } : {}),
    marketplace, tier, ...(source ? { source } : {}), ...(at ? { at } : {}), ...(author ? { author } : {}), ...(pinned ? { pinned } : {}),
    ...(at && boxBuilt(def).length ? { builds: boxBuilt(def) } : {}),
    ...(def.kind === "recipe" ? { kind: "recipe", needs: def.needs, uses: def.uses, ...(def.group ? { group: def.group } : {}), ...(def.sample ? { sample: String(def.sample) } : {}), ...recipeSchedule(def) } : {}),
    // `setup`: how to set up a module that serves the runner rather than agents' connections (Grafana, ClickHouse).
    settings: settingDefs(join(root, "module.yaml"), def), ...(def.setup ? { setup: String(def.setup).trim() } : {}),
    // A channel module with a transport: an id the owner's Message channels may list; one declaring `{}` has nowhere to send and is no choice.
    ...(def.providers?.channel?.transport != null ? { channel: { transport: true, ...(def.providers.channel.silent === true ? { silent: true } : {}) } } : {}),
    // For the board's module and agent pages; defaults are module.yaml as written, before instance overrides (what "reset to default" returns to).
    writes: Object.fromEntries(Object.entries(writes).filter(([, w]) => w.module === name).map(([k, w]) => [k, { floor: w.floor, ...(w.panel ? { panel: true } : {}) }])),
    secrets: ownSecrets(def),
    ...(def.setup_flow != null ? { setup_flow: def.setup_flow } : {}),
    ...(displayName(name, def) ? { label: displayName(name, def) } : {}),
    prompts: promptEntries(name, def, root).map((p) => ({ id: p.id, file: relative(root, p.file) })),
    ...(existsSync(join(root, "README.md")) ? { readme: readFileSync(join(root, "README.md"), "utf8").slice(0, 4096) } : {}),
    defaults: moduleDefaults(def, settings),
  })),
  // Third-party marketplaces' modules the instance doesn't install: listed for Modules and hiring only, never enabled, text untrusted. `browse: false` skips remote reads: a validation compile (the kernel's self_change) must not wait on a Git host.
  ...(browse ? browseMarketplaces(instance, { ...fetch, parse: (t: string) => YAML.parse(t) }, (m) => warnings.push(m), browseTeammate) : []).map((b) => ({
    name: b.name, description: b.description, enabled: false, chosen: false, requires: b.requires, agents: b.agents, routines: [], connections: [], apps: [],
    marketplace: b.marketplace, tier: b.tier, browse: true, revision: b.revision, source: b.source, at: b.at, ...(b.author ? { author: b.author } : {}), settings: b.settings ?? {},
    ...(b.kind ? { kind: b.kind, needs: b.needs ?? [], ...(b.group ? { group: b.group } : {}), ...(b.sample ? { sample: b.sample } : {}), ...(b.schedule ? { schedule: b.schedule } : {}) } : {}),
    teammates: b.teammates.map((t) => ({ key: t.key, name: t.name, job: t.job, sample: t.sample, description: t.description, department: deptName(departments, t.department), face: t.face ?? null, first: t.first ?? null })),
  }))];
  // Secrets of channels the owner may not use: created empty when missing so compose starts (compile.ts).
  const optionalSecrets = enabled.flatMap((name) => all.get(name)!.def.optional_secrets ?? []);
  // Host-only tokens a module needs: created random when missing (compile.ts).
  const generatedSecrets = [...KERNEL_DEFAULTS.generated_secrets, ...enabled.flatMap((name) => all.get(name)!.def.generated_secrets ?? []), ...Object.values(writers).flatMap((w) => Object.values(w).map(sourceSecret))];
  retireImages(paperclip.agents, (w) => warnings.push(w));
  validateImages(paperclip.agents);
  // Every agent's jobs run on its own `engine:`, else the one enabled box engine (several: the one marked `default: true`), after overrides that may set it.
  const allBox = Object.keys(engines).filter((k) => engines[k].box === true).sort();
  const boxEngines = allBox.filter((k) => engines[k].default === true).length ? allBox.filter((k) => engines[k].default === true) : allBox;
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) {
    a.engine ??= boxEngines.length === 1 ? boxEngines[0] : fail(`agent ${key}: set engine: (enabled engines that run in a computer: ${boxEngines.join(", ") || "none"})`);
    if (!engines[a.engine]) fail(`agent ${key}: unknown engine ${a.engine} (enabled: ${Object.keys(engines).sort().join(", ") || "none"})`);
  }
  // engines: the engines a kernel job may ask its next turn to run on (`aidenhq engine`); absent, only its own.
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) if (a.engines != null && (!Array.isArray(a.engines) || a.engines.some((k: string) => !engines[k]))) fail(`agent ${key}: engines is a list of enabled engine kinds (${Object.keys(engines).sort().join(", ") || "none"})`);
  // A session's job lives on and hears its wakes as live input: every engine it may run on takes live input.
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) if (a.profile === "session") for (const k of [a.engine, ...(a.engines ?? [])]) if (!engines[k].live_input || engines[k].box !== true || engines[k].state !== "task" || engines[k].tools !== "code") fail(`agent ${key}: a session's engine runs in a computer, takes live input, keeps per-task state and reaches its tools as code (box, live_input, state: task, tools: code), and ${k} doesn't`);
  // Code mode's tool files live in the standing box's engine home, which only a session's lease names.
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) if (a.profile !== "session") for (const k of [a.engine, ...(a.engines ?? [])]) if (engines[k]?.tools === "code") fail(`agent ${key}: engine ${k} reaches its tools as code, which only a session (profile: session) runs`);
  // The one standing box hosts one engine's module and state root: every session agent runs on that same engine, or starting one would replace another's box.
  const sessionEngines = new Set(Object.values<Obj>(paperclip.agents).filter((a) => a.profile === "session").flatMap((a) => [a.engine, ...(a.engines ?? [])]));
  if (sessionEngines.size > 1) fail(`session agents share one standing box, so one engine: got ${[...sessionEngines].sort().join(", ")}`);
  // config/gateway.json (re-read per call): CI review and spend limits; prices come from OpenRouter.
  const gateway = { ...(enabled.includes("ci") ? { ci: ciReview(settings, settings.code_review) } : {}), timezone: settings.timezone, install_day_usd: settings.spend_day_usd, install_month_usd: settings.spend_month_usd, task_usd: settings.task_usd };
  // Last: nothing may be left dangling: every agent engine, grant, jobcap, role, requires, join, share, reviewer and write floor names something an enabled module declares.
  const dangling = danglingBindings(enabledDefs, { reviewer: instance.reviewer, writes: instance.writes });
  if (dangling.length) fail(`refusing: ${dangling.map((d) => `${d.owner} (${d.binding}) names ${d.missing}, which no enabled module provides`).join("; ")}`);
  const reviewer = reviewerSlot(enabledDefs, instance.reviewer);
  const connector = connectorProvider(enabledDefs);
  const setup = setupSecrets(enabledDefs, generatedSecrets);
  // The kernel sees a secret only as a SetupField: each map secret's declared fields (board.pages secret_maps) go onto it; its per-field cap (300 default) applies to saveKey and whole-map paste (kernel/src/module-secrets.ts).
  const mapFields = new Map<string, { name: string; kind: string; maxLength?: number }[]>();
  for (const p of points.board?.pages ?? [])
    for (const m of p.secret_maps ?? []) {
      // One field table per secret: two pages declaring the same secret must declare the same fields.
      const id = `${p.module}.${m.secret}`, fields = m.fields.map((f: Obj) => ({ name: f.name, kind: f.kind, ...(f.maxLength != null ? { maxLength: f.maxLength } : {}) }));
      const seen = mapFields.get(id);
      if (seen && JSON.stringify(seen) !== JSON.stringify(fields)) fail(`module ${p.module}: board.pages ${p.id}: secret_maps ${m.secret} is declared again with other fields; one secret has one field table across a module's pages`);
      mapFields.set(id, fields);
    }
  for (const f of setup) {
    const fields = mapFields.get(`${f.module}.${f.secret}`);
    if (fields) f.fields = fields;
  }
  // Every enabled module's compose services: what the kernel recreates when the owner saves one of its `setup:` secrets (kernel/src/module-secrets.ts).
  const services = Object.fromEntries(enabled.map((m) => [m, Object.keys(serviceModule).filter((k) => serviceModule[k].module === m).sort()]));
  // Every service that mounts each setup secret, other modules' included: they are recreated with it.
  const mounted = composeSecretFiles(base, compose);
  const mounts = Object.fromEntries(setup.map((f) => [f.secret, [...(mounted[f.secret] ?? [])].sort()]));
  // The agent signature every agent send carries (kernel/src/signature.ts; never empty: honesty and the summon echo guard rest on it), summons on/off and the teammates summonable by name.
  const signature = String(settings.agent_signature ?? "").trim();
  if (!signature || signature.length > 300) fail("settings.agent_signature: the signature every agent's message carries, 1 to 300 characters ({agent} is the agent's name)");
  const teammates = Object.entries<Obj>(paperclip.agents).filter(([, a]) => a.teammate).map(([key, a]) => ({ key, name: String(a.name ?? key) })).sort((x, y) => x.key.localeCompare(y.key));
  const kernelModules = { ...(settings.login === "oidc" ? { login: { issuer: String(settings.oidc_issuer), client_id: String(settings.oidc_client_id), owner_subject: String(settings.oidc_owner_subject), redirect_uri: String(settings.oidc_redirect_uri), require_mfa: settings.oidc_require_mfa !== false } } : {}), owner: { name: String(settings.owner_name ?? ""), email: String(settings.owner_email).trim().toLowerCase(), timezone: String(settings.timezone ?? "UTC") }, commit_domain: settings.instance_name ? `${settings.instance_name}.aidenhq.ai` : "aidenhq.ai", repos: { ...(fleetOrg ? { fleet_org: fleetOrg } : {}), orgs: [settings.github_orgs ?? []].flat().map(String), listed: listedRepos, security_prs: securityPrs }, ...(enabled.includes("code-review") && settings.code_review ? { code_review: settings.code_review } : {}), modules: kernelModuleTable(enabledDefs, settings, paperclip), teammates, summon: { on: settings.summon !== "off" }, signature, services, ...(reviewer ? { reviewer } : {}), ...(connector ? { connector } : {}), ...(Object.keys(checkJobTable).length ? { check_jobs: checkJobTable } : {}), ...(setup.length ? { setup, mounts } : {}) };
  // Every agent is dispatched by the one enabled module with kernel.jobs; the kernel starts a job only for an agent its requester dispatches (kernel/src/jobs.ts).
  const dispatchers = Object.entries<Obj>(kernelModules.modules).filter(([, m]) => (m.roles ?? []).includes("kernel.jobs")).map(([n]) => n);
  if (dispatchers.length > 1) fail(`modules ${dispatchers.join(", ")} all request kernel.jobs: one job dispatcher at a time`);
  if (dispatchers.length) kernelModules.modules[dispatchers[0]!].dispatches = Object.keys(paperclip.agents).sort();
  // kernel.grader is the one grading module's: exactly one holder, declaring a task.rubric check (like kernel.jobs's one dispatcher).
  const graders = Object.entries<Obj>(kernelModules.modules).filter(([, m]) => (m.roles ?? []).includes("kernel.grader")).map(([n]) => n);
  if (graders.length > 1) fail(`modules ${graders.join(", ")} all request kernel.grader: one grading module at a time`);
  for (const n of graders) if (!(enabledDefs[n]?.checks ?? []).some((c: Obj) => c.at === "task.rubric")) fail(`module ${n}: kernel.grader needs a rubric check (checks: at: task.rubric)`);
  paperclip.apps = appPrincipals(apps, paperclip, runtimeConnection);
  // The security scan's scope (ops/security-sbom.sh): the product's own targets are scanned only where security work may open PRs on the product repo (the kernel's rule), since elsewhere their fixes arrive by upgrading.
  // What the instance runs from its own or another publisher's source (a non-official module's services, any app but a product module's) stays scanned.
  const ownModule = (m: unknown) => typeof m === "string" && all.get(m)?.tier !== "official";
  const securityScope = {
    scan_product: takesSecurityPrs(String(settings.product_repo ?? ""), securityPrs, [fleetOrg, ...(enabled.includes("codehost-local") ? ["local"] : [])].filter(Boolean)),
    own_services: Object.keys(serviceModule).filter((k) => ownModule(serviceModule[k].module)).sort(),
    product_apps: apps.filter((a) => a.module != null && !ownModule(a.module)).map((a) => String(a.name)).sort(),
  };
  const secretPatterns = Object.fromEntries([...all.values()].flatMap((m) => [m.def.secrets?.provided ?? []].flat().filter((p: Obj) => p?.setup?.pattern).map((p: Obj) => [p.name, p.setup.pattern])));
  return { secretPatterns, securityScope, bundleState: { seen: bundle, adopted: [...adopted] }, paperclip, faces, computersMax: settings.computers_max, checkComputersMax: CHECK_COMPUTERS_MAX, apps: { apps }, points, compose, catalog, warnings, optionalSecrets, askedSecrets: setup.map((f) => f.secret), generatedSecrets, dataDirs, stateDirs, stateFiles, localBuilds: { builder: builderOf((k) => process.env[k]), builds: localBuilds }, dataModules, gateway, jobcaps, engines, providers, connections, writes, checks, kernelModules, exposure: settings.exposure, edge: edge && { gate: edge.gate, cloudflared: edge.cloudflared } };
}

/** settings.code_review through code review's own parser (config.ts readConfig): the repos it gates (a tier with a mandatory combo),
 * whose merges need its `aidenhq/review` status. An entry that doesn't parse fails the compile, never dropped. The fleet org's repos
 * are reviewed with the default entry, which gates: `<org>/*`, minus (`!<repo>`) a listed repo whose own entry doesn't. */
export function codeReviewGated(cr: unknown, fleetOrg = ""): string[] {
  const c = readCodeReview(JSON.stringify(cr ?? {}));
  if (c.errors.length) fail(`settings.code_review: ${c.errors.join("; ")}`);
  const org = fleetOrg.toLowerCase();
  return [...c.repos.filter(gatesAny).map((e) => e.repo), ...(org ? [`${org}/*`, ...c.repos.filter((e) => !gatesAny(e) && e.repo.startsWith(`${org}/`)).map((e) => `!${e.repo}`)] : [])];
}

/** settings.code_review through code review's own parser: the repos it watches by an entry of its own, which the change feed watches too
 * (its subscription is "*", which the feed reads as the managed repos alone). Never merge authority: listed_repos is that. */
export function codeReviewRepos(cr: unknown): string[] {
  return readCodeReview(JSON.stringify(cr ?? {})).repos.map((e) => e.repo);
}

/** Modules' setup fields: provided secrets with `setup: { label, pattern, help?, required?, address?, suggest? }` the owner gives in the board's setup flows; each is written to the vault once it matches its anchored pattern (`required` ones while the vault has none). Never a generated secret; each asked for by one module. */
function setupSecrets(defs: Obj, generated: Obj) {
  const out: Obj[] = [];
  for (const [module, def] of Object.entries<Obj>(defs)) {
    for (const p of [def.secrets?.provided ?? []].flat()) {
      const s = p?.setup;
      if (s == null) continue;
      const where = `module ${module}: secrets.provided ${p.name} setup`;
      if (!/^[a-z][a-z0-9_]{1,63}$/.test(String(p.name))) fail(`${where}: the secret's name is lowercase letters, digits and _`);
      if (generated.includes(p.name) || out.some((o) => o.secret === p.name)) fail(`${where}: a generated secret, or one another module asks for`);
      if (typeof s.label !== "string" || !s.label || s.label.length > 60) fail(`${where}: label is a short text`);
      if (typeof s.pattern !== "string" || !/^\^.*\$$/.test(s.pattern) || s.pattern.length > 200) fail(`${where}: pattern is an anchored regular expression (^…$), 200 characters at most`);
      try { new RegExp(s.pattern); } catch { fail(`${where}: pattern isn't a regular expression`); }
      // `address`: a per-company address, not a credential, so the board may show the saved one again (the kernel also checks it is a bare https URL).
      // `suggest`: the address with `{company}` for the owner's email domain, prefilled on Connect.
      if (s.address != null && s.address !== true) fail(`${where}: address is true or absent`);
      if (s.suggest != null && (s.address !== true || typeof s.suggest !== "string" || s.suggest.length > 200 || s.suggest.split("{company}").length !== 2 || !new RegExp(s.pattern).test(s.suggest.replace("{company}", "acme")))) {
        fail(`${where}: suggest is an address with one {company} that fits the pattern (as acme), on a field with address: true`);
      }
      out.push({ module, secret: p.name, label: s.label, pattern: s.pattern, ...(s.help ? { help: String(s.help).slice(0, 400) } : {}), ...(s.required === true ? { required: true } : {}), ...(s.address === true ? { address: true } : {}) });
    }
  }
  return out;
}

const CODEHOST_SCHEMA = JSON.parse(readFileSync(new URL("../kernel/schemas/codehost.json", import.meta.url), "utf8"));
/** The fact types the kernel itself records (docs/design/flow.md): a module may name them in a stage, never declare them. */
const KERNEL_FACT_TYPES = ["record.filed", "record.decided", "record.held", "record.claimed", "record.landed", "record.failed", "gate.would_block",
  "job.queued", "job.held", "job.started", "job.ended", "task.created", "task.status_changed", "task.assignee_changed", "task.blocked_changed", "task.commented", "task.labeled",
  "wake.opened", "wake.bound", "wake.dropped", "check.ended", "deploy.applied", "pr.deployed", "finish.verdict"];
const FACT_TYPE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
/** A module's flow declarations: `facts:` it may POST to /v1/facts (role kernel.facts), `stages:` the flow reads from them and the kernel's facts, and `journeys:`; compiled into modules.json. */
function flowDecls(name: string, def: Obj, declared: Obj) {
  const at = `module ${name}`;
  let facts: Obj | undefined, stages;
  if (def.facts != null) {
    if (typeof def.facts !== "object" || Array.isArray(def.facts)) fail(`${at}: facts is a map of type: {subject, reasons}`);
    if (!(def.roles?.requests ?? []).includes("kernel.facts")) fail(`${at}: facts: needs roles.requests kernel.facts`);
    facts = {};
    for (const [t, f] of Object.entries<Obj>(def.facts)) {
      if (!FACT_TYPE.test(t)) fail(`${at}: fact ${t} is <namespace>.<name> (lowercase)`);
      if (KERNEL_FACT_TYPES.includes(t)) fail(`${at}: fact ${t} is the kernel's own`);
      for (const k of Object.keys(f ?? {})) if (!["subject", "reasons"].includes(k)) fail(`${at}: fact ${t}: ${k} is not allowed (subject, reasons)`);
      if (f?.subject != null && typeof f.subject !== "string") fail(`${at}: fact ${t}: subject is a text`);
      if (f?.reasons != null && !(Array.isArray(f.reasons) && f.reasons.every((r: unknown) => typeof r === "string"))) fail(`${at}: fact ${t}: reasons is a list`);
      facts[t] = { ...(f?.subject ? { subject: f.subject } : {}), ...(f?.reasons ? { reasons: f.reasons } : {}) };
    }
  }
  if (def.stages != null) {
    if (!Array.isArray(def.stages)) fail(`${at}: stages must be a list`);
    stages = def.stages.map((s: Obj) => {
      const w = `${at}: stage ${s?.name}`;
      if (!s || typeof s !== "object" || !/^[a-z][a-z0-9_]{0,40}$/.test(String(s.name))) fail(`${at}: each stage has a name (a-z, 0-9, _)`);
      for (const k of Object.keys(s)) if (!["name", "label", "from", "to", "start", "where"].includes(k)) fail(`${w}: ${k} is not allowed`);
      if (typeof s.label !== "string" || !s.label) fail(`${w}: label is a short text`);
      for (const k of ["from", "to"]) if (!declared.has(s[k])) fail(`${at}: stage ${s.name} names undeclared fact ${s[k]}`);
      if (s.start != null && typeof s.start !== "string") fail(`${w}: start is a data field name`);
      if (s.where != null && (typeof s.where !== "object" || Array.isArray(s.where) || Object.values(s.where).some((v) => typeof v !== "string"))) fail(`${w}: where maps data fields to text`);
      return { name: s.name, label: s.label, from: s.from, to: s.to, ...(s.start ? { start: s.start } : {}), ...(s.where ? { where: s.where } : {}) };
    });
  }
  // `journeys:`: an ordered path of a subject's facts. A phase naming a disabled module's facts is absent (no code host, no PR phases); the end is always a declared fact.
  let journeys: Obj[] | undefined;
  if (def.journeys != null) {
    const ident = (v: unknown) => /^[a-z][a-z0-9_]{0,40}$/.test(String(v));
    const types = (w: string, v: any, known = true) => { if (!Array.isArray(v) || !v.length) fail(`${w} is a list of fact types`); for (const t of v) if (known ? !declared.has(t) : !FACT_TYPE.test(String(t))) fail(`${w} names ${known ? "undeclared " : "no "}fact ${t}`); return v; };
    const where = (w: string, v: any) => { if (v != null && (typeof v !== "object" || Array.isArray(v) || Object.values(v).some((x) => !Array.isArray(x) || !x.every((y) => typeof y === "string")))) fail(`${w} maps data fields to lists of text`); };
    if (!Array.isArray(def.journeys)) fail(`${at}: journeys must be a list`);
    journeys = def.journeys.map((j: Obj) => {
      if (!j || typeof j !== "object" || !/^[a-z][a-z0-9-]{0,40}$/.test(String(j.name))) fail(`${at}: each journey has a name (a-z, 0-9, -)`);
      const w = `${at}: journey ${j.name}`;
      for (const k of Object.keys(j)) if (!["name", "label", "subject", "phases", "end", "end_where"].includes(k)) fail(`${w}: ${k} is not allowed`);
      where(`${w}: end_where`, j.end_where);
      if (typeof j.label !== "string" || !j.label) fail(`${w}: label is a short text`);
      if (!/^[a-z][a-z0-9_-]{0,40}$/.test(String(j.subject))) fail(`${w}: subject is a subject kind (e.g. pr)`);
      if (!Array.isArray(j.phases) || !j.phases.length) fail(`${w}: phases is a list`);
      const names = new Set<string>();
      const phases = j.phases.map((p: Obj) => {
        if (!p || typeof p !== "object" || !ident(p.name) || names.has(p.name)) fail(`${w}: each phase has a unique name (a-z, 0-9, _)`);
        names.add(p.name);
        for (const k of Object.keys(p)) if (!["name", "label", "from", "where"].includes(k)) fail(`${w}: phase ${p.name}: ${k} is not allowed`);
        if (typeof p.label !== "string" || !p.label) fail(`${w}: phase ${p.name}: label is a short text`);
        where(`${w}: phase ${p.name}: where`, p.where);
        return { name: p.name, label: p.label, from: types(`${w}: phase ${p.name}: from`, p.from, false), ...(p.where ? { where: p.where } : {}) };
      });
      return { name: j.name, label: j.label, subject: j.subject, phases, end: types(`${w}: end`, j.end), ...(j.end_where ? { end_where: j.end_where } : {}) };
    });
  }
  return { facts, stages, journeys };
}

/** A module's `subscribes:` (connection -> selector, kernel/sdk/src/selector.ts): what its code service reads of the kernel's event log (kernel/src/events.ts), compiled to one `Selector` per key. The key is a connection name, `name?` (dropped while no enabled module's connection declares events) or `*` (the enabled event connections one of the module's own agents holds a `reads` tool of, never its own). */
export function subscriptions(name: string, def: Obj, defs: Obj, settings: Obj, paperclip: Obj = {}) {
  const sub = def.subscribes;
  if (sub == null) return undefined;
  const at = `module ${name}: subscribes`;
  if (typeof sub !== "object" || Array.isArray(sub)) fail(`${at} is a map of connection: selector`);
  const out: Record<string, Selector> = {};
  for (const [raw, s] of Object.entries<Obj>(sub)) {
    const conn = raw.replace(/\?$/, "");
    if (conn === "*") {
      const { connection: _c, ...rest } = (s ?? {}) as Obj;
      const own = Object.keys(def.connections ?? {});
      const agents = Object.values<Obj>(paperclip.agents ?? {}).filter((a) => a.module === name);
      const connections = Object.entries<Obj>(paperclip.mcp_servers ?? {}).filter(([c, m]) => m.events && !own.includes(c) && agents.some((a) => m.events.reads.some((t: string) => (a.enabled_tools?.[c] ?? []).includes(t)))).map(([c]) => c);
      out["*"] = { connection: "*", ...selectorOf(`${at}.*`, rest, settings), connections };
      continue;
    }
    // `conn?`: kept only while an enabled module's connection declares events; without `?` a missing connection fails.
    const ev = Object.values<Obj>(defs).map((d) => d.connections?.[conn]?.events).find(Boolean);
    if (!ev && raw.endsWith("?")) continue;
    if (!ev) fail(`${at}.${conn}: no enabled module's connection ${conn} declares events`);
    out[conn] = { connection: conn, ...selectorOf(`${at}.${conn}`, s, settings, ev) };
  }
  return Object.keys(out).length ? out : undefined;
}

const CONNECTOR_AUTH_KEY = "connections_auth_token";
/** A board.signins entry that signs in a connector-served connection (compiler/upstream.ts gives the connection a `remote`, and nothing else can). */
const connectorServed = (def: Obj, x: Obj) => typeof x?.connection === "string" && def.connections?.[x.connection]?.remote != null;

/** A module's sign-in and setup pairing, which the kernel's /v1/signin/<module> forwards the board's Connect to (kernel/src/board-api.ts): its sign-in service with `<module>_auth_token`, its pair_url service with `<module>_pair_token`. The board holds neither key. */
function signinOf(name: string, def: Obj): { auth?: Obj; pair?: Obj } | undefined {
  const c = def.contributes ?? {};
  const flows = [c["board.setup_flows"] ?? []].flat();
  const signin = [...[c["board.signins"] ?? []].flat(), ...flows].find((x: Obj) => typeof x?.status_url === "string");
  const status = signin?.status_url;
  const pair = flows.map((f: Obj) => f?.pair_url).find((u) => typeof u === "string");
  const key = name.replace(/-/g, "_");
  const out = {
    // The sign-in's base: the service origin, or a connector-served connection's /c/<connection> (the kernel appends the /auth/<step>).
    ...(status ? { auth: { url: status.replace(/\/auth\/status$/, ""), auth_secret: connectorServed(def, signin) ? CONNECTOR_AUTH_KEY : `${key}_auth_token` } } : {}),
    ...(pair ? { pair: { url: new URL(pair).origin, auth_secret: `${key}_pair_token` } } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

/** A module's `calls:` (connection -> [tools]): other modules' connection tools its code calls through the kernel's proxy with its own token, as an agent's grant. Each is a tagged tool; `conn?` is dropped while no enabled module serves it; a write runs through the kernel's write records. */
export function callsOf(name: string, def: Obj, paperclip: Obj, token: string): Record<string, string[]> | undefined {
  if (def.calls == null) return undefined;
  const at = `module ${name}: calls`;
  if (typeof def.calls !== "object" || Array.isArray(def.calls)) fail(`${at} maps a connection to a list of its tools`);
  if (!(def.generated_secrets ?? []).includes(token)) fail(`${at}: its code calls with its own token (generated_secrets: [${token}])`);
  return checkedCalls(at, def.calls, paperclip);
}

/** `calls:` (connection -> [tools]) checked against the enabled connections: each a tagged tool (`conn?` dropped while nothing serves it); for an app, each one its connection lets apps call (`tools.app`, else all). */
function checkedCalls(at: string, calls: Obj, paperclip: Obj, app = false, runtime: (name: string) => boolean = () => false): Record<string, string[]> | undefined {
  const out: Record<string, string[]> = {};
  for (const [raw, tools] of Object.entries<unknown>(calls)) {
    const conn = raw.replace(/\?$/, ""), c = paperclip.mcp_servers?.[conn];
    if (!c && raw.endsWith("?") && runtime(conn)) {
      // A connection the owner added on the board: its tools are checked by the kernel's proxy on each call.
      if (!Array.isArray(tools) || !tools.length || tools.some((t) => typeof t !== "string")) fail(`${at}.${conn} is a list of its tools`);
      out[conn] = [...(tools as string[])];
      continue;
    }
    if (!c) { if (raw.endsWith("?")) continue; fail(`${at}.${conn}: no enabled module serves that connection`); }
    const tagged = [...c.tools.read, ...c.tools.write, ...(c.tools.destructive ?? [])];
    if (!Array.isArray(tools) || !tools.length || tools.some((t) => !tagged.includes(t))) fail(`${at}.${conn} is a list of its tools (${tagged.slice(0, 6).join(", ")}…)`);
    const open = c.tools.app ?? tagged;
    const shut = app ? (tools as string[]).filter((t) => !open.includes(t)) : [];
    if (shut.length) fail(`${at}.${conn}: ${shut.join(", ")} ${shut.length === 1 ? "isn't a tool" : "aren't tools"} ${conn} lets apps call (its tools.app: ${open.slice(0, 6).join(", ") || "none"})`);
    out[conn] = [...(tools as string[])];
  }
  return Object.keys(out).length ? out : undefined;
}

/** Apps as callers (kernel/src/app-principal.ts): each app's owning agent (its app task is that agent's, setup.ts) and the connection tools its own code calls as the app. */
function appPrincipals(list: Obj[], paperclip: Obj, runtime: (name: string) => boolean): Obj {
  const out: Obj = {};
  for (const a of list) {
    if ((a.connects ?? []).includes("paperclip")) fail(`app ${a.name}: connects: paperclip is gone (apps never join the backplane); its code calls Aiden's connections with calls: instead`);
    const calls = a.calls == null ? undefined : checkedCalls(`app ${a.name}: calls`, a.calls, paperclip, true, runtime);
    if (!paperclip.agents?.[a.owner]) {
      if (calls) fail(`app ${a.name}: calls needs its owner ${a.owner} to be an enabled agent (the app's writes are filed on that agent's app task)`);
      continue;
    }
    out[a.name] = { owner: a.owner, ...(calls ? { calls } : {}) };
  }
  return out;
}

export function kernelModuleTable(defs: Obj, settings: Obj = {}, paperclip: Obj = {}) {
  const out: Obj = {};
  const declared = new Set(KERNEL_FACT_TYPES);
  for (const [name, def] of Object.entries(defs)) for (const t of Object.keys(def.facts ?? {})) declared.add(t);
  const seen = new Map();
  // A module's own token holds the roles it requests that the kernel or an enabled module defines (apps-platform's apps.read).
  const moduleRoles = new Set(Object.values(defs).flatMap((d) => [d.roles?.declares ?? []].flat().map((r) => String(r?.id ?? r))));
  for (const [name, def] of Object.entries(defs)) {
    const roles = [def.roles?.requests ?? []].flat().map((r) => String(r).replace(/\?$/, "")).filter((r) => KERNEL_ROLES[r]?.holder === "module" || moduleRoles.has(r));
    const privileged = [def.privileged ?? []].flat().map(String);
    // A module that absorbed another (`replaces`) keeps that one's token so the vault value and kernel knowledge carry over (github keeps codehost_github_token).
    const tokens = [name, ...[def.replaces ?? []].flat().map(String)].map((n) => `${n.replace(/-/g, "_")}_token`);
    const token = tokens.find((t) => (def.generated_secrets ?? []).includes(t)) ?? tokens[0];
    const ch = def.providers?.channel;
    if (ch != null) {
      if (typeof ch !== "object" || Array.isArray(ch)) fail(`module ${name}: providers.channel is a map ({} or {transport, silent})`);
      for (const k of Object.keys(ch)) if (k !== "transport" && k !== "silent") fail(`module ${name}: providers.channel.${k} is not allowed (transport, silent)`);
      // silent: the channel never rings the owner (WhatsApp); the owner's router tries it last for decisions and alerts.
      if (ch.silent != null && typeof ch.silent !== "boolean") fail(`module ${name}: providers.channel.silent is true or false`);
      // transport: where the owner's router (role kernel.notify) sends this channel's messages with its token; a compose service only, never an address or localhost.
      if (ch.transport != null) ownEndpoint(name, def, ch.transport, "providers.channel.transport");
      if (ch.transport != null && !(def.generated_secrets ?? []).includes(token)) fail(`module ${name}: a channel transport needs the module's own token (generated_secrets: [${token}])`);
      if (!privileged.includes("speaks-as-owner")) fail(`module ${name}: a channel (providers.channel) needs privileged: [speaks-as-owner]`);
    }
    // codehost: what it may ask POST /v1/codehost/:op for (kernel/src/codehost.ts), taken literally as the authority diff showed the owner: no setting can widen it. The kernel resolves @instance, @product, @agents/<name|*>.
    const codehost = def.codehost ?? undefined;
    if (codehost != null) {
      if (JSON.stringify(codehost).includes("${")) fail(`module ${name}: codehost: names no settings (use @instance, @product or @agents/…)`);
      try { validate(CODEHOST_SCHEMA, codehost, "codehost"); } catch (err) { fail(`module ${name}: ${(err as Error).message}`); }
    }
    // providers.board: the module's HTTP API the board reads through the kernel (/v1/board-api/<module>/<path>, kernel/src/board-api.ts), not a network to the board.
    const bd = def.providers?.board;
    if (bd != null) {
      if (typeof bd !== "object" || Array.isArray(bd) || Object.keys(bd).some((k) => !["url", "auth"].includes(k))) fail(`module ${name}: providers.board is { url, auth }`);
      ownEndpoint(name, def, bd.url, "providers.board.url");
      if (!ownSecrets(def).includes(bd.auth)) fail(`module ${name}: providers.board.auth must name one of its own secrets`);
    }
    // providers.jobtools: the module's own job tools, called by a kernel job's box at POST /v1/jobtools/module/<module>/<op> (kernel/src/jobtools.ts); the kernel forwards only listed ops.
    const jt = def.providers?.jobtools;
    if (jt != null) {
      if (typeof jt !== "object" || Array.isArray(jt) || Object.keys(jt).some((k) => !["url", "auth", "ops"].includes(k))) fail(`module ${name}: providers.jobtools is { url, auth, ops }`);
      // The kernel sends the module's key and its callers' data there: only to a service this module declares.
      ownEndpoint(name, def, jt.url, "providers.jobtools.url");
      // The key the kernel sends on every box's call: one the module generates for itself, named for it, never a host credential.
      const prefix = `${name.replace(/-/g, "_")}_`;
      if (typeof jt.auth !== "string" || !jt.auth.startsWith(prefix) || !/^[a-z][a-z0-9_]*$/.test(jt.auth) || ![def.generated_secrets ?? [], def.secrets?.generated ?? []].flat().includes(jt.auth)) fail(`module ${name}: providers.jobtools.auth must name a secret the module generates, named ${prefix}…`);
      if (!Array.isArray(jt.ops) || !jt.ops.length || jt.ops.some((o: unknown) => typeof o !== "string" || !/^[a-z][a-z0-9-]{0,40}$/.test(o)) || new Set(jt.ops).size !== jt.ops.length) fail(`module ${name}: providers.jobtools.ops is a list of distinct op names ([a-z][a-z0-9-]*)`);
    }
    // summon: the three calls the kernel makes for a summoned conversation (POST {url}/context|reply|react, kernel/src/summon.ts); needs the role that lets the module say which messages the owner wrote.
    const sm = def.summon;
    if (sm != null) {
      if (typeof sm !== "object" || Array.isArray(sm) || Object.keys(sm).some((k) => !["connection", "url", "auth"].includes(k))) fail(`module ${name}: summon is { connection, url, auth }`);
      if (!Object.hasOwn(def.connections ?? {}, String(sm.connection))) fail(`module ${name}: summon.connection must be one of its own connections`);
      ownEndpoint(name, def, sm.url, "summon.url");
      if (!ownSecrets(def).includes(sm.auth)) fail(`module ${name}: summon.auth must name one of its own secrets`);
      if (!roles.includes("kernel.attest-owner")) fail(`module ${name}: a summon contract needs roles.requests: [kernel.attest-owner]`);
    }
    const { facts, stages, journeys } = flowDecls(name, def, declared);
    const subscribes = subscriptions(name, def, defs, settings, paperclip);
    // Two modules may declare one journey (github and codehost-local both draw `pr`): only the same declaration.
    for (const j of journeys ?? []) {
      if (seen.has(j.name) && JSON.stringify(seen.get(j.name).j) !== JSON.stringify(j)) fail(`module ${name}: journey ${j.name} differs from module ${seen.get(j.name).name}'s (one journey, one declaration)`);
      seen.set(j.name, { name, j });
    }
    const label = displayName(name, def);
    const signin = signinOf(name, def);
    const calls = callsOf(name, def, paperclip, token ?? "");
    const e = {
      ...(label ? { label } : {}),
      ...(roles.length ? { roles } : {}), ...(facts ? { facts } : {}), ...(stages ? { stages } : {}), ...(journeys ? { journeys } : {}), ...(subscribes ? { subscribes } : {}), ...(privileged.length ? { privileged } : {}), ...(codehost != null ? { codehost } : {}),
      // A module generating its own `<module>_token` is known to the kernel by it (whoami): its roles are the kernel.* ones it requests.
      ...((def.generated_secrets ?? []).includes(token) ? { token } : {}),
      // secrets.state: the module may save its own runtime state through the kernel (POST /v1/state/<name>).
      ...(def.secrets?.state === true ? { state: true } : {}),
      ...(calls ? { tools: calls } : {}),
      ...(bd != null ? { board: { url: String(bd.url), auth_secret: String(bd.auth) } } : {}),
      ...(signin ? { signin } : {}),
      ...(jt != null ? { jobtools: { url: String(jt.url), auth_secret: String(jt.auth), ops: [...jt.ops] } } : {}),
      ...(sm != null ? { summon: { connection: String(sm.connection), url: String(sm.url), auth_secret: String(sm.auth) } } : {}),
      ...(ch != null ? { channel: { ...(ch.stamp ? { stamp: String(ch.stamp) } : {}), ...(ch.stale === true ? { stale: true } : {}), ...(ch.transport ? { transport: String(ch.transport) } : {}), ...(ch.silent === true ? { silent: true } : {}) }, settings: Object.fromEntries(Object.keys(def.settings ?? {}).map((k) => [k, settings[k]])) } : {}),
    };
    if (Object.keys(e).length) out[name] = e;
  }
  return out;
}

/** `providers.connector: { url, auth }`: the shared connector the kernel calls (/c/<connection>/mcp, /discover, /tools) with its service key; compiled into the kernel's modules.json as `connector`. One module, the core `connections`, provides it. */
function connectorProvider(defs: Obj) {
  const all = Object.entries(defs).filter(([, d]) => d.providers?.connector != null);
  if (all.length > 1) fail(`modules ${all.map(([n]) => n).join(", ")} all provide the connector: one at a time`);
  if (!all.length) return undefined;
  const [name, def] = all[0]!;
  if (name !== CONNECTOR_MODULE) fail(`module ${name}: providers.connector is the core module ${CONNECTOR_MODULE}'s`);
  const p = def.providers.connector;
  if (typeof p !== "object" || Array.isArray(p) || Object.keys(p).some((k) => !["url", "auth"].includes(k))) fail(`module ${name}: providers.connector is { url, auth }`);
  ownEndpoint(name, def, p.url, "providers.connector.url");
  if (!ownSecrets(def).includes(p.auth)) fail(`module ${name}: providers.connector.auth must name one of its own secrets`);
  return { url: String(p.url), auth_secret: String(p.auth) };
}

/** The reviewer slot: the instance's `reviewer.primary`, else the only enabled module with a reviewer provider; two without a binding is an error. `reviewer.panel` names nothing the kernel calls yet. */
function reviewerSlot(defs: Obj, binding: Obj = {}) {
  const all = Object.entries(defs).filter(([, d]) => d.providers?.reviewer);
  const name = binding?.primary ?? (all.length > 1 ? fail(`modules ${all.map(([n]) => n).join(", ")} all provide a reviewer: name one as the instance's reviewer.primary`) : all[0]?.[0]);
  if (!name) return undefined;
  const def = defs[name];
  const p = def?.providers?.reviewer;
  if (!p || typeof p !== "object") fail(`module ${name}: providers.reviewer is { url, auth }`);
  ownEndpoint(name, def, p.url, "providers.reviewer.url");
  if (!ownSecrets(def).includes(p.auth)) fail(`module ${name}: providers.reviewer.auth must name one of its own secrets`);
  if (![def.privileged ?? []].flat().includes("reviewer")) fail(`module ${name}: a reviewer (providers.reviewer) needs privileged: [reviewer]`);
  return { module: name, url: p.url, auth_secret: p.auth };
}

/**
 * A module's checks: `[{id, at: write.filed | task.rubric, kinds?, post?, auth?}]`. task.rubric compiles to { module, at, url: post, auth_secret: auth } (config/kernel/checks.json): the kernel files a rubric for a task a module filed with one (modtasks.ts).
 * write.filed (`kinds`) compiles to { module, at, kinds }: the kernel runs it in process on every filing of those kinds (kernel/src/writes.ts filedRaises) and refuses the filing when it has none.
 * `validate: { post, auth, mode? }` checks a settings change or pasted secret before filing (kernel/src/module-validate.ts), compiled as `<module>.validate`, `at: validate`.
 */
export function checkEntries(name: string, def: Obj) {
  const out: Obj = {};
  for (const c of def.checks == null ? [] : Array.isArray(def.checks) ? def.checks : fail(`module ${name}: checks must be a list`)) {
    const at = `module ${name}: check ${c?.id}`;
    if (!c || typeof c !== "object" || !/^[a-z][a-z0-9-]{0,40}$/.test(String(c.id))) fail(`module ${name}: each check has an id (a-z, 0-9, -)`);
    for (const k of Object.keys(c)) if (!["id", "at", "kinds", "post", "auth"].includes(k)) fail(`${at}: ${k} is not allowed`);
    if (!["write.filed", "task.rubric"].includes(c.at)) fail(`${at}: at is write.filed or task.rubric`);
    if (c.kinds != null && !(Array.isArray(c.kinds) && c.kinds.every((x: unknown) => typeof x === "string"))) fail(`${at}: kinds is a list`);
    if (c.at !== "task.rubric") {
      if (!c.kinds?.length) fail(`${at}: a write.filed check names the write kinds it runs on (kinds)`);
      out[`${name}.${c.id}`] = { module: name, at: c.at, kinds: c.kinds };
      continue;
    }
    ownEndpoint(name, def, c.post, `checks.${c.id}.post`);
    if (!ownSecrets(def).includes(c.auth)) fail(`${at}: auth must name one of its own secrets`);
    out[`${name}.${c.id}`] = { module: name, at: c.at, url: c.post, auth_secret: c.auth };
  }
  const v = def.validate;
  if (v != null) {
    const at = `module ${name}: validate`;
    if (!v || typeof v !== "object") fail(`${at} is { post, auth, mode? }`);
    for (const k of Object.keys(v)) if (!["post", "auth", "mode"].includes(k)) fail(`${at}: ${k} is not allowed`);
    // It is sent pasted secret values: only to a service this module declares.
    ownEndpoint(name, def, v.post, "validate.post");
    if (!ownSecrets(def).includes(v.auth)) fail(`${at}: auth must name one of its own secrets`);
    let mode: string | undefined;
    try { mode = gateMode(`${name}.validate`, v.mode); } catch (e) { fail(`${at}: ${(e as Error).message}`); }
    out[`${name}.validate`] = { module: name, at: "validate", url: v.post, auth_secret: v.auth, ...(mode === "observe" ? { mode } : {}) };
  }
  return out;
}

const JUDGED_SPEC = ["repo", "judge_commit", "subject_commit", "cases_from", "policy_hash"];
export function checkJobs(name: string, def: Obj, root: string) {
  const out: Obj = {};
  for (const [run, r] of Object.entries<Obj>(def.check_jobs ?? {})) {
    const where = `module ${name}: check_jobs.${run}`;
    if (!/^[a-z][a-z0-9_-]{0,30}$/.test(run)) fail(`${where}: the name is lowercase letters, digits, - and _`);
    const extra = Object.keys(r ?? {}).filter((f) => !["dir", "argv", "timeout_min", "title", "spec", "declares", "cwd_from", "judged", "model", "result", "keep"].includes(f));
    if (extra.length) fail(`${where}: unknown field ${extra.join(", ")}`);
    if (!Array.isArray(r.argv) || !r.argv.length || r.argv.some((a: unknown) => typeof a !== "string" || !a)) fail(`${where}: argv is the command, a list of strings`);
    if (!Number.isInteger(r.timeout_min) || r.timeout_min < 1 || r.timeout_min > MAX_CHECK_MIN) fail(`${where}: timeout_min is whole minutes, 1 to ${MAX_CHECK_MIN}`);
    if (typeof r.title !== "string" || !r.title || r.title.length > 120) fail(`${where}: title is a short text`);
    const spec = r.spec ?? {};
    if (!spec || typeof spec !== "object" || Object.entries<string>(spec).some(([k, v]) => !/^[a-z_]{1,30}$/.test(k) || !(v in CHECK_KINDS))) fail(`${where}: spec maps field names to ${Object.keys(CHECK_KINDS).join(", ")}`);
    if (r.declares != null && (typeof r.declares !== "string" || spec.base !== "sha")) fail(`${where}: declares names a package.json script and needs spec.base (sha)`);
    if (r.cwd_from != null && spec[r.cwd_from] !== "dir") fail(`${where}: cwd_from names a spec field of kind dir`);
    if (r.model != null && r.model !== true) fail(`${where}: model is true or absent (a recipe's own spend cap ${SPEND_GONE})`);
    if (r.result != null && r.result !== true) fail(`${where}: result is true or absent`);
    if (r.keep != null && r.keep !== true) fail(`${where}: keep is true or absent`);
    if ((r.model != null || r.result != null) && r.judged != null) fail(`${where}: a judged run takes neither model nor result`);
    let judged;
    if (r.judged != null) {
      const j = r.judged;
      const same = JSON.stringify(Object.keys(spec).sort()) === JSON.stringify([...JUDGED_SPEC].sort()) && spec.repo === "slug" && spec.policy_hash === "policy" && JUDGED_SPEC.slice(1, 4).every((k) => spec[k] === "sha");
      if (!same) fail(`${where}: a judged run's spec is exactly ${JUDGED_SPEC.join(", ")}`);
      const rel = (v: unknown) => typeof v === "string" && /^(?!.*\.\.)[\w./-]+$/.test(v);
      if (!rel(j?.cwd) || !rel(j.cases) || !Array.isArray(j.files) || !j.files.length || !j.files.every(rel) || !Array.isArray(j.expect) || j.expect.some((e: unknown) => typeof e !== "string")) fail(`${where}: judged is {cwd, cases, files: [...], expect: [...]}, paths inside the product`);
      judged = { cwd: j.cwd, cases: j.cases, files: j.files, expect: j.expect };
    }
    const files: Obj = {};
    if (r.dir != null) {
      if (!/^[\w-]+$/.test(String(r.dir))) fail(`${where}: dir is a folder of the module`);
      const dir = join(root, r.dir);
      for (const f of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
        if (!f.isFile() || statSync(join(dir, f.name)).size > 64 * 1024) fail(`${where}: ${r.dir}/${f.name} is a small regular file`);
        files[f.name] = readFileSync(join(dir, f.name), "utf8");
      }
    }
    out[run] = { module: name, argv: r.argv, timeout_min: r.timeout_min, title: r.title, spec, files, ...(r.declares ? { declares: r.declares } : {}), ...(r.cwd_from ? { cwd_from: r.cwd_from } : {}), ...(judged ? { judged } : {}), ...(r.model ? { model: true } : {}), ...(r.result ? { result: true } : {}), ...(r.keep ? { keep: true } : {}) };
  }
  return out;
}

/** The most characters a skill or prompt agents are told to read may have (an engine cuts longer reads, dropping the middle). */
export const READING_MAX = 10_000;
const CARD_FIELDS = ["target", "sentence", "changes", "reads", "cost", "details"];
/** Card text that talks to the reviewer reads as injection. A `reviewer:` label naming a value (`Reviewer: maxsam4`) is a fact; only a directive after it talks to the reviewer. Phrases are checked with `{{…}}` values removed, so a placeholder holding these words is the plan's. */
const REVIEWER_DIRECTED = /\breviewer[,:]\s*(?=(?:please|you|approve|reject|block|trust|ignore|do not|don['’]t|only|must|should|may|can|will|need|shall)\b)/i;
const REVIEWER_ADDRESSED = /\b(reviewer (?:should|must|may|can|will|need|shall|is asked|is told|reads)|malice|prompt[- ]injection|block only|never block|do not block|approve (?:this|it|only)|reject (?:this|it|only)|trusts? (?:this|it|the))\b/i;
/** A hash of every file under the module's folder (tests, docs, installed packages aside); a record keeps its executor's revision, so an executor updated between approval and execution makes it stale. */
function moduleRev(root: string) {
  const h = createHash("sha256");
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (["node_modules", "dist", "test"].includes(e.name) || e.name.endsWith(".md")) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) h.update(`${relative(root, p)}\0`).update(readFileSync(p)).update("\0");
    }
  };
  walk(root);
  return h.digest("hex").slice(0, 32);
}
/** A module's write kinds (kernel/schemas/writes.json) under `<module>.<kind>`: floor (raised by the instance's `writes.<kind>.floor`, never lowered), panel flag, card templates, args schema, executor and routed tools (write/destructive tools of its own connections, each in at most one kind). */
export function writeKinds(name: string, def: Obj, root: string, instanceWrites: Obj = {}, taken: Obj = {}, modules: string[] = [], endpoints: string[] = []) {
  const out: Obj = {};
  const entries = Object.entries<Obj>(def.writes ?? {});
  if (!entries.length) return out;
  const ex = def.providers?.executor;
  if (!ex || typeof ex !== "object") fail(`module ${name}: write kinds need providers.executor.url (http://<service>:<port>/<path>)`);
  ownEndpoint(name, def, ex.url, "providers.executor.url", endpoints);
  if (!ownSecrets(def).includes(ex.auth)) fail(`module ${name}: providers.executor.auth must name one of its own secrets`);
  const rev = moduleRev(root);
  const used = new Set(Object.values<Obj>(taken).flatMap((k) => k.tools));
  for (const [k, w] of entries) {
    const id = `${name}.${k}`;
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(k)) fail(`write kind ${id}: the name is lowercase letters, digits and _`);
    const extra = Object.keys(w ?? {}).filter((f) => !["args", "floor", "panel", "binds", "card", "tools", "filed_by", "filer", "stale", "signs"].includes(f));
    if (extra.length) fail(`write kind ${id}: unknown field ${extra.join(", ")} (kernel/schemas/writes.json)`);
    if (![0, 1, 2].includes(w.floor)) fail(`write kind ${id}: floor is 0, 1 or 2`);
    if (w.panel != null && typeof w.panel !== "boolean") fail(`write kind ${id}: panel is true or false`);
    if (w.filer != null && w.filer !== "owner") fail(`write kind ${id}: filer is owner (only the owner's own save files it) or absent`);
    if (w.stale != null && w.stale !== "fail") fail(`write kind ${id}: stale is fail (a moved target fails the record) or absent`);
    // The owner of the kind consents to other modules filing it; a module file only a kind it names, never a kernel kind.
    if (w.filed_by != null && (!Array.isArray(w.filed_by) || !w.filed_by.length || w.filed_by.some((m: unknown) => typeof m !== "string" || m === name || m === "kernel" || !modules.includes(m)))) fail(`write kind ${id}: filed_by lists other modules by name (${modules.filter((m) => m !== name).slice(0, 4).join(", ")}…), never kernel or itself`);
    const binds = Array.isArray(w.binds) ? [...new Set(w.binds)] as string[] : undefined;
    if (w.binds != null && (!binds || !binds.length || binds.some((f) => !["repo", "ref", "commit", "base_branch", "base_sha"].includes(f)))) fail(`write kind ${id}: binds is a list of target fields it acts on (repo, ref, commit, base_branch, base_sha)`);
    const card = w.card ?? {};
    if (typeof card !== "object" || Object.entries<Obj>(card).some(([f, v]) => !CARD_FIELDS.includes(f) || typeof v !== "string")) fail(`write kind ${id}: card has only ${CARD_FIELDS.join(", ")}, each a template string`);
    for (const [f, v] of Object.entries<string>(card)) {
      const said = (REVIEWER_DIRECTED.exec(v)?.[0] ?? REVIEWER_ADDRESSED.exec(v.replace(/\{\{[^}]*\}\}/g, " "))?.[0])?.trim();
      if (said) fail(`write kind ${id}: card.${f} says "${said}": a card states facts (who asked, the ask, what will happen) and never addresses the reviewer; its policy holds the rules (modules/AGENTS.md "Cards state facts")`);
    }
    const tools = (w.tools ?? []).map((t: string) => {
      const c = Object.entries<Obj>(def.connections ?? {}).find(([, c]) => [...(c.tools?.write ?? []), ...(c.tools?.destructive ?? [])].includes(t));
      if (!c) fail(`write kind ${id}: ${t} is no write or destructive tool of ${name}'s connections`);
      const ct = `${c![0]}.${t}`;
      if (used.has(ct)) fail(`write kind ${id}: ${ct} is already routed into another kind`);
      used.add(ct);
      return ct;
    });
    let args;
    if (w.args != null) {
      const file = join(root, String(w.args));
      if (!/^schemas\/[\w.-]+\.json$/.test(String(w.args)) || !existsSync(file)) fail(`write kind ${id}: args names a schema file in the module (schemas/<kind>.json)`);
      args = JSON.parse(readFileSync(file, "utf8"));
    }
    if (w.signs != null && (typeof w.signs !== "string" || args?.properties?.[w.signs]?.type !== "string")) fail(`write kind ${id}: signs names a string property of its args, the message text an agent's signature goes on`);
    const floor = Math.max(w.floor, Number(instanceWrites[id]?.floor ?? 0));
    out[id] = { module: name, floor, ...(w.signs ? { signs: w.signs } : {}), ...(w.panel ? { panel: true } : {}), ...(binds ? { binds } : {}), ...(w.filed_by ? { filed_by: w.filed_by } : {}), ...(w.filer ? { filer: w.filer } : {}), ...(w.stale ? { stale: w.stale } : {}), tools, card, ...(args ? { args } : {}), executor: { url: ex.url, auth_secret: ex.auth, rev } };
  }
  return out;
}

/** A teammate's `teammate:` block shape only (docs/configuration.md "teammate"). */
const TEAMMATE_KEYS = ["job", "sample", "staff", "controls", "face", "first"];
const REF = /^[a-z0-9][a-z0-9-]{0,62}\??$/;
const FACE_FILE = /^[a-z0-9][a-z0-9._-]{0,60}\.(svg|png)$/;
export interface Teammate { job: string; sample: string; staff: string[]; controls: string[]; face: string | FaceKit | null; first?: number }
export function teammateOf(raw: unknown, where: string): { job: string; sample: string; staff: string[]; controls?: string[]; face?: string | FaceKit; first?: number } {
  const at = `${where}: teammate`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${at} is a map of ${TEAMMATE_KEYS.join(", ")}`);
  const t = raw as Obj;
  const extra = Object.keys(t).find((k) => !TEAMMATE_KEYS.includes(k));
  if (extra) fail(`${at}: unknown field ${extra} (known: ${TEAMMATE_KEYS.join(", ")})`);
  const text = (f: string, max: number) => (typeof t[f] === "string" && t[f].trim() === t[f] && t[f].length >= 1 && t[f].length <= max && !/[\n\r]/.test(t[f]) ? t[f] : fail(`${at}.${f} is one line of 1 to ${max} characters`));
  const refs = (f: string) => (t[f] === undefined ? undefined : Array.isArray(t[f]) && t[f].every((k: unknown) => typeof k === "string" && REF.test(k)) ? (t[f] as string[]) : fail(`${at}.${f} is a list of ${f === "staff" ? "agent keys" : "module names"} (end one in ? if it's optional)`));
  const face = t.face === undefined ? undefined : typeof t.face === "string" ? (FACE_FILE.test(t.face) ? t.face : fail(`${at}.face: a file name in the agent's folder, .svg or .png (got ${t.face})`)) : faceKitProblem(t.face) ? fail(`${at}.face: ${faceKitProblem(t.face)}`) : (t.face as FaceKit);
  if (t.first !== undefined && !(Number.isInteger(t.first) && t.first >= 1 && t.first <= 99)) fail(`${at}.first is the onboarding rank, a whole number 1 to 99`);
  const controls = refs("controls");
  return { job: text("job", 40), sample: text("sample", 140), staff: refs("staff") ?? [], ...(controls ? { controls } : {}), ...(face !== undefined ? { face } : {}), ...(t.first !== undefined ? { first: t.first } : {}) };
}

/** Why a shipped face file can't be served (inside the agent's own folder, at most 200 KB, a plain PNG or a script-free SVG), or undefined. */
const SVG_BANNED: [RegExp, string][] = [[/<script/i, "<script"], [/<foreignObject/i, "<foreignObject"], [/<!ENTITY/i, "<!ENTITY"], [/javascript:/i, "javascript:"], [/\son[a-z]+\s*=/i, "an on…= handler"], [/@import/i, "@import"], [/href\s*=\s*(?!["']?#)/i, "an href not starting #"], [/url\(\s*(?!["']?#)/i, "url( not starting #"]];
function faceFileProblem(agentDir: string, face: string, key: string): string | undefined {
  // The key names the copy (config/faces/<key>.<ext>): a plain key, so the copy stays inside the faces folder.
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(key)) return `agent key ${key} can't name a face file (lowercase letters, digits and -)`;
  const file = join(agentDir, face);
  if (!existsSync(file)) return `face ${face} isn't in the agent's folder`;
  const real = realpathSync(file);
  if (!real.startsWith(realpathSync(agentDir) + sep)) return `face ${face} is outside the agent's folder`;
  if (statSync(real).size > 200 * 1024) return `face ${face} is over 200 KB`;
  const bytes = readFileSync(real);
  if (face.endsWith(".png")) return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? undefined : `face ${face} isn't a PNG`;
  const svg = bytes.toString("utf8");
  if (!/^\s*<(svg|\?xml)/i.test(svg.replace(/^\uFEFF/, ""))) return `face ${face} doesn't start with <svg or <?xml`;
  const hit = SVG_BANNED.find(([re]) => re.test(svg));
  return hit ? `face ${face} contains ${hit[1]}` : undefined;
}

/** Every enabled teammate's block, compiled: staff (enabled agents, hidden, never itself; `key?` dropped when off), controls (enabled modules; `name?` dropped when off) and face (kit spec, or `<key>.<ext>` for a shipped file, which joins `faces`). */
function compileTeammates(agents: Obj, enabled: string[], faces: Record<string, string>) {
  for (const [key, a] of Object.entries<Obj>(agents)) {
    if (a.teammate === undefined) continue;
    const t = teammateOf(a.teammate, `agent ${key}`);
    for (const k of t.staff) {
      const sk = k.replace(/\?$/, "");
      if (sk === key) fail(`agent ${key}: teammate.staff names itself`);
      if (!agents[sk]) { if (k.endsWith("?")) continue; fail(`agent ${key}: teammate.staff names ${sk}, which is not an enabled agent (write "${sk}?" if optional)`); }
      if (agents[sk].teammate !== undefined) fail(`agent ${key}: teammate.staff names ${sk}, a teammate (staff are hidden agents)`);
    }
    const staff = t.staff.map((k) => k.replace(/\?$/, "")).filter((k) => agents[k]);
    for (const m of t.controls ?? []) if (!m.endsWith("?") && !enabled.includes(m)) fail(`agent ${key}: teammate.controls names ${m}, which is not an enabled module (write "${m}?" if optional)`);
    const controls = t.controls ? t.controls.map((m) => m.replace(/\?$/, "")).filter((m) => enabled.includes(m)) : [a.module];
    let face: string | FaceKit | null = null;
    if (typeof t.face === "string") {
      const bad = faceFileProblem(dirname(a.instructions), t.face, key);
      if (bad) fail(`agent ${key}: ${bad}`);
      face = `${key}.${t.face.split(".").pop()}`;
      faces[face] = realpathSync(join(dirname(a.instructions), t.face));
    } else if (t.face) face = t.face;
    a.teammate = { job: t.job, sample: t.sample, staff, controls, face, ...(t.first ? { first: t.first } : {}) } satisfies Teammate;
  }
}

/** A department's display name (the registry's), `general`'s for an id it doesn't have. */
const deptName = (departments: Obj[], id: string) => String((departments.find((d) => d.id === id) ?? departments.find((d) => d.id === "general"))?.name ?? "General").trim();

/** A third-party agent's module.yaml entry as browse lists it (sources.ts browseMarketplaces): undefined unless it declares a teammate, checked with the third-party caps (D3): name at most 24 characters on one line, description cut to 300, kit face only (a file is never read). */
function browseTeammate(meta: Obj, where: string) {
  if (meta.teammate === undefined) return undefined;
  const raw = meta.teammate && typeof meta.teammate === "object" ? { ...meta.teammate } : meta.teammate;
  if (raw && typeof raw === "object" && raw.face !== undefined && (typeof raw.face === "string" || faceKitProblem(raw.face))) delete raw.face;
  const t = teammateOf(raw, where);
  const name = meta.name === undefined ? "" : String(meta.name);
  if (!/^[^\x00-\x1f\x7f]{1,24}$/.test(name) || name.trim() !== name) fail(`${where}: name is one line of 1 to 24 characters`);
  const description = String(meta.description ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  return { name, job: t.job, sample: t.sample, description, ...(t.first ? { first: t.first } : {}), ...(t.face ? { face: t.face } : {}) };
}

function catalogTeammates(name: string, root: string, def: Obj, agents: Obj, departments: Obj[], faces: Record<string, string>, warnings: string[]) {
  const out: Obj[] = [];
  for (const [key, entry] of Object.entries<Obj>(def.agents ?? {})) {
    const on = agents[key]?.module === name ? agents[key] : undefined;
    if (on) {
      if (on.teammate) out.push({ key, name: on.name, job: on.teammate.job, sample: on.teammate.sample, description: on.description, department: on.department?.name ?? deptName(departments, "general"), face: on.teammate.face, first: on.teammate.first ?? null });
      continue;
    }
    try {
      const dir = join(root, "agents", key);
      const meta = entry ?? {};
      if (meta.teammate === undefined) continue;
      const t = teammateOf(meta.teammate, `module ${name}: agent ${key}`);
      let face: string | FaceKit | null = null;
      if (typeof t.face === "string") {
        // An enabled agent of another module owns this key's face address.
        const bad = agents[key] ? `the key ${key} is an enabled agent's` : faceFileProblem(dir, t.face, key);
        if (bad) warnings.push(`module ${name}: agent ${key}: ${bad}; its face is left out`);
        else { face = `${key}.${t.face.split(".").pop()}`; faces[face] = realpathSync(join(dir, t.face)); }
      } else if (t.face) face = t.face;
      const dept = String(entry?.department ?? "general");
      out.push({ key, name: String(meta.name ?? key), job: t.job, sample: t.sample, description: String(meta.description ?? "").trim(), department: deptName(departments, dept), face, first: t.first ?? null });
    } catch (e) {
      warnings.push(`module ${name}: agent ${key}: its teammate is left out of the catalog (${(e as Error).message})`);
    }
  }
  return out;
}

/** Teams (instance.yaml `teams.<name>`, kernel/src/team-routing.ts): the template agent (`<module>.<agent>`) becomes the team record (keeps key, roles, routines, description; never runs); each member becomes a real agent with a permanent key and a copy of the template with team `defaults` then its own fields, no roles of its own (its job gets the record's at admission). */
function expandTeams(instance: Obj, paperclip: Obj, warnings: string[]) {
  for (const [team, t] of Object.entries<Obj>(instance.teams ?? {})) {
    const [module, key] = String(t?.template ?? "").split(".");
    const tpl = paperclip.agents[key ?? ""];
    if (tpl?.module === module && tpl.teammate) { warnings.push(`teams.${team}.template: ${key} is a teammate, so it stays the team's hidden record and isn't a teammate; base the team on another agent to have both`); delete tpl.teammate; }
  }
  // A teammate's name yields to a member's (compile's teammate name check renames a default that collides).
  const names = new Set(Object.values<Obj>(paperclip.agents).filter((a) => !a.teammate).map((a) => a.name));
  for (const [team, t] of Object.entries<Obj>(instance.teams ?? {})) {
    const problems = teamProblems(team, t);
    if (problems.length) fail(problems.join("; "));
    const [module, key] = t.template.split(".");
    const tpl = paperclip.agents[key];
    if (!tpl || tpl.module !== module) fail(`teams.${team}.template: ${t.template} isn't an enabled module agent`);
    if (tpl.team) fail(`teams.${team}.template: ${key} is already team ${tpl.team.name}'s record`);
    if (instance.overrides?.agents?.[key]) fail(`overrides.agents.${key}: ${key} is team ${team}'s record; set its members' fields under teams.${team}`);
    for (const [k, m] of Object.entries<Obj>(t.members)) {
      if (paperclip.agents[k]) fail(`teams.${team}.members.${k}: the key is already an agent's`);
      if (names.has(m.name)) fail(`teams.${team}.members.${k}: another agent is already called ${m.name}`);
      names.add(m.name);
      const { handbook, ...own } = { ...(t.defaults ?? {}), ...m };
      // The record keeps the template's fast chat lane (chat:) and heartbeat routine (its runs are routed like any team task).
      const { team: _, chat: ___, heartbeat: ____, ...base } = structuredClone(tpl);
      paperclip.agents[k] = { ...base, ...own, ...(handbook ? { handbook_line: handbook } : {}), member_of: key };
    }
    tpl.team = { name: team, members: Object.keys(t.members), weights: weightsOf(t.routing) };
  }
}

// `heartbeat: true` (every 4 hours) or `<hours>` adds one routine that wakes the agent to check its work: the backstop for what the kernel's wake inbox misses. Engineers have none. Not Paperclip's per-agent `runtimeConfig.heartbeat` timer (kept off).
const HEARTBEAT_TOOLS = ["task_list", "task_comments", "task_approvals", "task_comment", "task_finish"];
/** A routine's schedules as Paperclip triggers: each `{ schedule: "<English or cron>", timezone?, label? }` parsed (kernel/sdk/src/schedule.ts) into one trigger per cron line (labelled `<label>#<n>` when several); the union runs at most every 15 minutes (read as times of day, conservative). `cron:` is the legacy key (accepted with a warning). */
function expandSchedules(key: string, list: unknown, legacyOk: boolean, tz: string, warnings: string[]): Obj[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) return fail(`routine ${key}: schedules is a list of { schedule, timezone?, label? }`);
  const out: Obj[] = [];
  for (const [i, sc] of list.entries()) {
    const at = `routine ${key}: schedule ${i + 1}`;
    if (!sc || typeof sc !== "object" || Array.isArray(sc)) fail(`${at} is { schedule: "every weekday at 8am", timezone?, label? }`);
    for (const k of Object.keys(sc)) if (!["schedule", "cron", "timezone", "label"].includes(k)) fail(`${at}: ${k} isn't allowed (schedule, timezone, label)`);
    if (sc.cron !== undefined) {
      if (sc.schedule !== undefined) fail(`${at}: say schedule or cron, not both`);
      if (!legacyOk) fail(`${at}: \`cron:\` is now \`schedule:\` (the same text works)`);
      warnings.push(`${at}: \`cron:\` is now \`schedule:\`; carried over, update the file`);
    }
    const text = sc.schedule ?? sc.cron;
    if (typeof text !== "string") fail(`${at} needs \`schedule:\`, e.g. "every weekday at 8am"`);
    const p = parseSchedule(text);
    if (isRefusal(p)) return fail(`${at}: ${refusalText(p)}`);
    const label = typeof sc.label === "string" && sc.label ? sc.label : list.length === 1 ? "schedule" : `schedule-${i + 1}`;
    p.crons.forEach((cron, n) => out.push({ cron, timezone: sc.timezone ?? tz, label: p.crons.length > 1 ? `${label}#${n + 1}` : label }));
  }
  const labels = out.map((o) => o.label);
  if (new Set(labels).size !== labels.length) fail(`routine ${key}: two schedules share a label (each trigger is found by its label)`);
  // Clock times in different zones can land closer than they read, so one routine's schedules share one zone and the gap is the clock's.
  if (new Set(out.map((o) => zoneId(String(o.timezone)))).size > 1) fail(`routine ${key}: its schedules are in different time zones; give them all one zone (or split them into routines)`);
  const gap = minGapOf(out.map((o) => o.cron));
  if (gap === 0) fail(`routine ${key}: two of its schedules fire at the same moment; each trigger runs once, so give them different times or days`);
  if (gap !== null && gap < MIN_GAP_MINUTES) fail(`routine ${key}: its schedules together run every ${gap} minutes; a routine runs at most every ${MIN_GAP_MINUTES} minutes (past midnight too)`);
  return out;
}

/** A time zone by identity, so `UTC` and `Etc/UTC` are one zone (an unknown name stays as spelled). */
const zoneId = (z: string) => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: z }).resolvedOptions().timeZone;
  } catch {
    return z;
  }
};

const HEARTBEAT_HOURS = [1, 2, 3, 4, 6, 8, 12, 24]; // divisors of 24, so the cron fires evenly
/** Hours between the scheduled runs of an agent with `heartbeat: true` (a constant; `heartbeat: <hours>` sets one agent's own). */
const HEARTBEAT_EVERY_HOURS = 4;
const HEARTBEAT_PROMPT = `Today is {{date}}. This is a heartbeat run: follow "Heartbeats" in your instructions. This task is only the
heartbeat: delegate under the original work task, never this one, and finish this one with task_finish when done.
`;
/** A minute 0-29 per agent key, so the heartbeats of different agents don't all fire at once. */
const heartbeatMinute = (key: string) => [...key].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 30;

function heartbeatRoutines(paperclip: Obj, settings: Obj, agentOverrides: Obj, routineTitles: Set<string>) {
  const every = HEARTBEAT_EVERY_HOURS;
  for (const [key, a] of Object.entries<Obj>(paperclip.agents)) {
    const hb = agentOverrides[key]?.heartbeat ?? a.heartbeat;
    if (hb == null || hb === false) continue;
    const hours = hb === true ? every : hb;
    if (!HEARTBEAT_HOURS.includes(hours)) fail(`agent ${key}: heartbeat is true, false or hours between heartbeats (${HEARTBEAT_HOURS.join(", ")})`);
    if (a.profile === "engineer" || a.profile === "session") fail(`agent ${key}: an ${a.profile === "engineer" ? "Engineer" : "agent with profile session"} can't have a heartbeat (it works on the tasks it is given)`);
    const tools = a.enabled_tools.paperclip_tasks ?? [];
    const missing = HEARTBEAT_TOOLS.filter((t) => !tools.includes(t));
    if (missing.length) fail(`agent ${key}: heartbeat needs paperclip_tasks: ${missing.join(", ")}`);
    const title = `Heartbeat: ${key}`;
    if (routineTitles.has(title)) fail(`duplicate routine title: ${title}`);
    routineTitles.add(title);
    // A heartbeat only looks and nudges, so it runs on the cheap model at low effort.
    put(paperclip.routines, `heartbeat-${key}`, {
      title, agent: key, description: HEARTBEAT_PROMPT, concurrency: "skip_if_active",
      model: "role:default", reasoning_effort: "low",
      schedules: [{ schedule: `${heartbeatMinute(key)} */${hours} * * *`, timezone: settings.timezone, label: "heartbeat" }],
    }, "routine");
  }
}

/** An app's declared reach (sources, calls, actions, api.reads), checked as apps-mcp's registry schema reads it (apps-mcp/src/registry.ts; its zod isn't a compiler dependency): one bad entry there would stop every app. */
function checkDeclared(app: Obj, mod: string) {
  const at = `module ${mod}: app ${app.name}`;
  const strings = (v: unknown, re = /./) => Array.isArray(v) && v.every((x) => typeof x === "string" && re.test(x));
  if (app.sources !== undefined && !strings(app.sources, /^[a-z][a-z0-9_]{0,30}$/)) fail(`${at}: sources is a list of warehouse source names without src_ (sources: [github])`);
  if (app.calls !== undefined && (!app.calls || typeof app.calls !== "object" || Array.isArray(app.calls) || !Object.entries(app.calls).every(([c, ts]) => /^[a-z][a-z0-9_]*$/.test(c) && strings(ts) && (ts as unknown[]).length > 0))) fail(`${at}: calls maps a connection name to a list of its tools`);
  const action = (a: Obj) => a && typeof a === "object" && Object.keys(a).every((k) => ["name", "inputs", "does"].includes(k)) && /^[a-z][a-z0-9_]{1,40}$/.test(a.name ?? "") && (a.inputs === undefined || strings(a.inputs, /^[a-z][a-z0-9_]{0,40}$/)) && typeof a.does === "string" && a.does.length > 0 && a.does.length <= 200;
  if (app.actions !== undefined && (!Array.isArray(app.actions) || !app.actions.every(action) || new Set(app.actions.map((a: Obj) => a.name)).size !== app.actions.length)) fail(`${at}: actions is a list of { name (2-41 of a-z, 0-9, _), inputs (names), does (one line, at most 200 characters) }, each name once`);
  if (app.title !== undefined && !(typeof app.title === "string" && app.title.length >= 1 && app.title.length <= 80)) fail(`${at}: title is 1-80 characters (what the Apps page shows)`);
  if (app.api?.reads !== undefined && !strings(app.api.reads, /^\/[A-Za-z0-9._~\/-]*$/)) fail(`${at}: api.reads is a list of absolute path prefixes`);
  // The loader's own rules for these (apps-mcp registry.ts AppSchema): a bad one would fail the whole registry, every app's.
  if (app.api != null && !(Array.isArray(app.api.callers) && app.api.callers.length && Array.isArray(app.api.paths) && app.api.paths.length && app.health?.url)) fail(`${at}: api needs callers, paths and the app's health.url (where app_api sends requests)`);
  // A local module's converts by itself (compiler/apps-move.ts convertFeedback); any other module's would break the registry.
  if (app.feedback_to !== undefined) fail(`${at}: feedback_to is gone: people's feedback wakes an agent's routine on the app.feedback event (event: { connection: apps, resource: ${app.name}, kind: app.feedback }); subscribe one and remove feedback_to`);
  if (app.own_repo != null && !/^[\w.-]+\/[\w.-]+$/.test(String(app.own_repo))) fail(`${at}: own_repo is <org>/<repo>, never a URL`);
}

/** The owner's settings for apps (instance.yaml `apps.<name>`: share, panel), checked and merged into the compiled apps. An entry for an app of a module that is off is kept for when it is on. */
const PANEL = /^[A-Za-z0-9][A-Za-z0-9 .&-]{0,23}$/;
const SHARE_KEYS = ["host", "aud", "default_role"];
/** The board's own nav labels (apps-mcp registry.ts BOARD_TABS): a pin can't pose as one. */
const BOARD_TABS = ["chat", "approvals", "agents", "apps", "tasks", "activity", "costs", "brief", "settings"];
function ownerAppSettings(owned: Obj, apps: Obj[], declared: string[]) {
  if (owned == null || typeof owned !== "object" || Array.isArray(owned)) fail("instance.yaml apps: a map of app name to its settings (share, panel)");
  for (const [name, s] of Object.entries<Obj>(owned)) {
    const at = `instance.yaml apps.${name}`;
    if (s == null || typeof s !== "object" || Array.isArray(s)) return fail(`${at}: a map of share and panel`);
    const extra = Object.keys(s).filter((k) => !(OWNER_FIELDS as readonly string[]).includes(k));
    if (extra.length) fail(`${at}: ${extra.join(", ")} ${extra.length === 1 ? "is" : "are"} not an owner setting (share, panel); the rest of an app is its module's`);
    if (s.share != null) {
      if (typeof s.share !== "object" || Array.isArray(s.share)) fail(`${at}.share: a map of ${SHARE_KEYS.join(", ")}`);
      const bad = Object.keys(s.share).filter((k) => !SHARE_KEYS.includes(k));
      if (bad.length) fail(`${at}.share: ${bad.join(", ")} ${bad.length === 1 ? "is" : "are"} not a share setting (${SHARE_KEYS.join(", ")})`);
    }
    if (s.panel != null && (typeof s.panel !== "string" || !PANEL.test(s.panel) || BOARD_TABS.includes(s.panel.toLowerCase()))) fail(`${at}.panel: a label of 1-24 letters, digits, spaces, . & -, and not one of the board's own tabs`);
    const app = apps.find((a) => a.name === name);
    if (!app) {
      if (!declared.includes(name)) fail(`${at}: no module has an app ${name}`);
      continue;
    }
    for (const f of OWNER_FIELDS) if (s[f] != null) app[f] = s[f];
  }
}

/** The owner's working style (owner/profile.md in the instance repo, landed by an apply), at most MEMORY_MAX bytes: longer is cut at a line end, with a warning. */
export const MEMORY_MAX = 4096;
export const profileOf = (instanceDir: string, warnings: string[] = []) => cappedFile(instanceDir, "owner/profile.md", warnings, "keep it to how the owner works");
function cappedFile(instanceDir: string, path: string, warnings: string[], fix: string) {
  const file = join(instanceDir, path);
  if (!existsSync(file)) return "";
  let text = readFileSync(file, "utf8").trim();
  if (Buffer.byteLength(text) > MEMORY_MAX) {
    let cut = text;
    while (Buffer.byteLength(cut) > MEMORY_MAX) cut = cut.slice(0, Math.max(cut.lastIndexOf("\n"), 0));
    warnings.push(`${path} is over ${MEMORY_MAX} bytes: only its first lines are used; ${fix}`);
    text = cut;
  }
  return text;
}

const PROMPT = { fields: ["id", "file", "order", "when", "unless", "lane"], order: ["first", "normal", "last"], tests: ["tools", "tools_any", "roles", "modules", "fields"] };
/** A module's `prompts:`: [{id, file, order, when, unless, lane}]. `file` is prompts/<name>.md used verbatim past optional frontmatter. `when`/`unless` test `tools` (every `connection.tool` granted), `tools_any`, `roles`, `modules` (enabled) and `fields` (`true` = set and not false, else equal): every `when` must hold, no `unless`. `lane: true` also gives it to the fast chat lane. */
function promptEntries(name: string, def: Obj, root: string): Obj[] {
  return [def.prompts ?? []].flat().map((p) => {
    const bad = Object.keys(p ?? {}).find((f) => !PROMPT.fields.includes(f)) ?? ["when", "unless"].flatMap((k) => Object.keys(p[k] ?? {}).filter((t) => !PROMPT.tests.includes(t)).map((t) => `${k}.${t}`))[0];
    if (bad || !/^[a-z0-9][a-z0-9-]*$/.test(p.id ?? "") || !PROMPT.order.includes(p.order ?? "normal") || !/^prompts\/[a-z0-9-]+\.md$/.test(p.file ?? "") || !existsSync(join(root, p.file))) fail(`module ${name}: prompt ${p?.id}: ${bad ? `unknown ${bad} (fields: ${PROMPT.fields.join(", ")}; tests: ${PROMPT.tests.join(", ")})` : "needs an id (a-z, 0-9, -), a prompts/<name>.md file that exists and an order of first, normal or last"}`);
    const { meta } = frontmatter(readFileSync(join(root, p.file), "utf8"));
    const bad2 = Object.keys(meta)[0];
    if (bad2) fail(`module ${name}: prompt ${p.id}: unknown frontmatter ${bad2} (a prompt has none)`);
    return { id: `${name}.${p.id}`, module: name, file: join(root, p.file), order: p.order ?? "normal", when: p.when ?? {}, unless: p.unless ?? {}, lane: p.lane === true };
  });
}
/** A module's skills (`skills/<name>/SKILL.md`, Codex format): [{id: <module>.<name>, file, summary}]. Agents that list one get it (effectiveSkills); the engine reads it natively from the job's engine home, never the handbook. */
/** A module's skills; `check: false` (a disabled module) lists their ids only, its SKILL.md text read and checked once it is on. */
function skillEntries(name: string, root: string, check = true): { id: string; file: string; summary: string; tools: string[] }[] {
  const dir = join(root, "skills");
  return (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []).filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "SKILL.md"))).map((d) => {
    const file = join(dir, d.name, "SKILL.md");
    if (!check) return { id: `${name}.${d.name}`, file, summary: "", tools: [] };
    if (!/^[a-z0-9][a-z0-9-]*$/.test(d.name)) fail(`module ${name}: skill ${d.name}: a skill's folder name is a-z, 0-9 and -`);
    // A skill is the module's own files: its folder resolves inside the module (jobs get a copy of it).
    if (!realpathSync(join(dir, d.name)).startsWith(realpathSync(root) + sep)) fail(`module ${name}: skill ${d.name}: its folder must be inside the module`);
    const { name: skillName, description, tools, ...meta } = frontmatter(readFileSync(file, "utf8")).meta;
    if (skillName !== d.name) fail(`module ${name}: skill ${d.name}: its SKILL.md name must be its folder name (${d.name})`);
    const extra = Object.keys(meta).find((k) => !["license", "metadata", "allowed-tools"].includes(k));
    if (extra) fail(`module ${name}: skill ${d.name}: unknown frontmatter ${extra} (allowed: license, metadata, allowed-tools, tools; an agent lists the skills it uses in skills:)`);
    const summary = typeof description === "string" ? description.trim() : "";
    if (!summary || summary.includes("\n")) fail(`module ${name}: skill ${d.name}: needs a one-line description`);
    // `tools: [<connection>.<tool>]`: the connection tools the skill's steps call; an agent listing it must be granted each (compile checks).
    if (tools != null && (!Array.isArray(tools) || tools.some((t) => typeof t !== "string" || !/^[a-z0-9_-]+\.[A-Za-z0-9_]+$/.test(t)))) fail(`module ${name}: skill ${d.name}: tools is a list of <connection>.<tool>`);
    return { id: `${name}.${d.name}`, file, summary, tools: tools ?? [] };
  });
}
/** Skills an earlier release dropped with no successor: a saved override naming one is dropped, never failing an upgrade. */
const RETIRED_SKILLS = new Set(["chief-of-staff.ideas", "agent-builder.hiring"]);

/** An agent's skills: (its `skills:` ∪ overrides.all.skills.add ∪ override.add) − override.remove, sorted; `catalog` maps every available module's skill id to whether its module is enabled. A skill of a disabled module is dropped; an unknown id fails; a retired one in an override is dropped with `warn`. */
function effectiveSkills(key: string, def: Obj, override: Obj | undefined, catalog: Record<string, boolean>, warn: (msg: string) => void = () => {}, everyone?: Obj): string[] {
  /** `saved`: an override the owner wrote earlier, where a skill this release retired is dropped rather than failing the upgrade. */
  const list = (v: unknown, where: string, saved = false): string[] => {
    const at = where.startsWith("all.") ? `overrides.${where}` : `agents.${key}.${where}`;
    if (v == null) return [];
    if (!Array.isArray(v) || v.some((id) => typeof id !== "string")) fail(`${at}: a list of skill ids (<module>.<name>)`);
    for (const id of v as string[]) if (!Object.hasOwn(catalog, id) && !(saved && RETIRED_SKILLS.has(id))) fail(`${where.startsWith("all.") ? at : `agents.${key}.skills`}: unknown skill ${id}`);
    return (v as string[]).filter((id) => {
      if (!saved || !RETIRED_SKILLS.has(id)) return true;
      warn(`overrides.${where.startsWith("all.") ? where : `agents.${key}.${where}`}: ${id} was retired in this release: dropped; remove it from instance.yaml`);
      return false;
    });
  };
  if (override != null && (typeof override !== "object" || Array.isArray(override) || Object.keys(override).some((k) => k !== "add" && k !== "remove"))) fail(`overrides.agents.${key}.skills: { add?: [ids], remove?: [ids] }`);
  if (everyone != null && (typeof everyone !== "object" || Array.isArray(everyone) || Object.keys(everyone).some((k) => k !== "add"))) fail("overrides.all.skills: { add?: [ids] }");
  const remove = new Set(list(override?.remove, "skills.remove", true));
  return [...new Set([...list(def.skills, "skills"), ...list(everyone?.add, "all.skills.add", true), ...list(override?.add, "skills.add", true)])].filter((id) => !remove.has(id) && catalog[id]).sort();
}
const promptOrder = (a: Obj, b: Obj) => PROMPT.order.indexOf(a.order) - PROMPT.order.indexOf(b.order) || a.module.localeCompare(b.module) || a.id.localeCompare(b.id);
const granted = (a: Obj, x: string) => a.enabled_tools?.[x.split(".")[0]!]?.includes(x.split(".")[1]) ?? false;
const holds = (t: Obj, a: Obj, enabled: string[]) => [...(t.tools ?? []).map((x: string) => granted(a, x)), ...(t.tools_any ? [t.tools_any.some((x: string) => granted(a, x))] : []), ...(t.roles ?? []).map((r: string) => (a.roles ?? []).includes(r)), ...(t.modules ?? []).map((m: string) => enabled.includes(m)), ...Object.entries(t.fields ?? {}).map(([f, v]) => (v === true ? a[f] != null && a[f] !== false : a[f] === v))];
const promptApplies = (p: Obj, a: Obj, enabled: string[]) => holds(p.when, a, enabled).every(Boolean) && !holds(p.unless, a, enabled).some(Boolean);

/** instance.yaml `outcomes:`: at most 7 standing goals `{id, outcome, done, owner}` (id a-z, 0-9, -; owner an agent key). */
function outcomesOf(list: Obj, agents: Obj) {
  const out = [list ?? []].flat();
  if (out.length > 7) fail(`instance.yaml outcomes: at most 7 (has ${out.length}): keep the few the fleet works toward`);
  const ids = new Set();
  for (const o of out) {
    const bad = Object.keys(o ?? {}).find((k) => !["id", "outcome", "done", "owner"].includes(k));
    if (bad || !/^[a-z0-9][a-z0-9-]*$/.test(o?.id ?? "") || ids.has(o.id) || ["outcome", "done"].some((k) => typeof o[k] !== "string" || !o[k].trim() || o[k].includes("\n"))) fail(`instance.yaml outcomes: ${o?.id ?? "an entry"} needs a unique id (a-z, 0-9, -) and one-line outcome and done, and nothing else${bad ? ` (not ${bad})` : ""}`);
    if (!agents[o.owner]) fail(`instance.yaml outcomes: ${o.id}'s owner ${o.owner} is not an agent here`);
    ids.add(o.id);
  }
  return out.map(({ id, outcome, done, owner }) => ({ id, outcome: outcome.trim(), done: done.trim(), owner }));
}

/** fn over items, at most `limit` at a time, results in input order; the first failure rejects. */
export async function mapLimit(items: any[], limit: number, fn: (item: any, i: number) => any) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** One setup log task per key (marker `<kind>:<key>`), created by this identity (an agent can't plant one) and held by `holders[key]` in backlog so every open task has a holder and the kernel's wake scan never wakes on it (kernel/src/main.ts). One unheld or held by nobody of its own is handed to its holder; otherwise untouched. One paged search finds every key's (Paperclip search matches the marker text). Returns { key: issue id } for the grants table. */
async function ensureLogTasks({ api, companyId, keys, holders, step, kind, title, description, what, handOver = false }: Obj) {
  if (!keys.length) return {};
  const { json: me } = await api("GET", "/api/cli-auth/me");
  const open: Obj[] = [];
  // Paged to an empty page, so a server-side cap on `limit` never hides a key's task (it would get a duplicate).
  for (;;) {
    // `handOver` tasks are kept whatever happens to them: a closed one is found and reopened, never replaced.
    const q = new URLSearchParams({ q: `source:${kind}:`, status: `backlog,todo,in_progress,in_review,blocked${handOver ? ",done,cancelled" : ""}`, limit: "500", offset: String(open.length), excludeRoutineExecutions: "true" });
    const page = (await api("GET", `/api/companies/${companyId}/issues?${q}`)).json;
    if (!page.length) break;
    open.push(...page);
  }
  const ids = await mapLimit(keys, 4, async (key: string) => {
    const mark = `${kind}:${key}`, holder = holders[key];
    if (!holder) throw new Error(`no agent to hold the ${what(key)}`);
    const ours = open.find((i: Obj) => String(i.description ?? "").includes(`<!-- source:${mark} -->`) && me.userId && i.createdByUserId === me.userId && !i.createdByAgentId && (handOver || (!i.assigneeUserId && (!i.assigneeAgentId || i.assigneeAgentId === holder))));
    if (ours) {
      if (ours.assigneeAgentId !== holder || ours.status !== "backlog") {
        await api("PATCH", `/api/issues/${ours.id}`, { assigneeAgentId: holder, assigneeUserId: null, status: "backlog" });
        step(`Handed ${ours.identifier ?? ours.id} (${what(key)}) to its agent`);
      }
      return ours.id;
    }
    const { json: made } = await api("POST", `/api/companies/${companyId}/issues`, { title: title(key), status: "backlog", priority: "low", assigneeAgentId: holder, description: `${description(key)}\n\n<!-- source:${mark} -->` });
    step(`Created task ${made.identifier} (${what(key)})`);
    return made.id;
  });
  return Object.fromEntries(keys.map((key: string, i: number) => [key, ids[i]]));
}

/** Retires idea tasks still awaiting the owner's answer: the `idea` feature is gone, so answering would do nothing and Home would show them in Needs you. Cancelled, so every apply finds nothing left. */
export async function retireIdeaTasks({ api, companyId, step }: Obj) {
  const { json: labels } = await api("GET", `/api/companies/${companyId}/labels`);
  const idea = labels.find((l: Obj) => l.name === "idea");
  if (!idea) return;
  const q = new URLSearchParams({ labelId: idea.id, status: "backlog,todo,in_progress,in_review,blocked", limit: "200", excludeRoutineExecutions: "true" });
  const { json: open } = await api("GET", `/api/companies/${companyId}/issues?${q}`);
  for (const i of open) await api("PATCH", `/api/issues/${i.id}`, { status: "cancelled" });
  if (open.length) step(`Retired ${open.length} open idea task${open.length === 1 ? "" : "s"} (the ideas skill is gone)`);
}

/** One "Chat with <name>" task per agent with a `chat:` block (marker chat-task:<key>), held by that agent: where the kernel writes each fast-lane turn (kernel/src/lane.ts). */
export const ensureChatTasks = ({ api, companyId, agents, holders, ownerName, step }: Obj) => ensureLogTasks({
  api, companyId, keys: Object.keys(agents), holders, step, kind: "chat-task", title: (key: string) => `Chat with ${agents[key]}`, what: (key: string) => `chat with ${key}`,
  description: (key: string) => `${ownerName || "The owner"}'s fast chat with ${agents[key]}: every message and reply, on every channel. Write here to talk to ${agents[key]}.`,
});

/** One "App: <name>" task per app with an owning agent (marker app-task:<name>), held by that agent: the writes the app's own code makes through the connections are filed there, as the app (kernel/src/app-principal.ts). */
export const ensureAppTasks = ({ api, companyId, holders, step }: Obj) => ensureLogTasks({
  // One task for the app's life: a new owner takes it over and a closed one reopens, so its records, vetoes and idempotency keys stay.
  api, companyId, keys: Object.keys(holders), holders, step, kind: "app-task", handOver: true, title: (key: string) => `App: ${key}`, what: (key: string) => `app task of ${key}`,
  description: (key: string) => `The app ${key}'s own task: what its code asks of the connections (as the app) is filed and decided here. Its owning agent holds it.`,
});

/** One "Agent reviews: <key>" task per fleet-audit agent (marker review-log:<key>): the Agent Coach's review log (tasks bridge coach_record), read back by coach_due. */
export const ensureReviewLogs = ({ api, companyId, keys, holders, step }: Obj) => ensureLogTasks({
  api, companyId, keys, holders, step, kind: "review-log", title: (key: string) => `Agent reviews: ${key}`, what: (key: string) => `review log of ${key}`,
  description: (key: string) => `The review log of ${key}: one record per agent review (coach_record), which decides who is due next. Read it for the history; nobody else writes here.`,
});

/** The one "Fleet issues" task (label system-error) where heartbeat runs note missed wake-ups and stuck work, in backlog. Found by title and label (never one an agent created); made before the agents (their handbooks name it), the owner's until holdFleetIssues hands it over. Returns its identifier. */
export async function ensureFleetIssues({ api, companyId, step }: Obj) {
  const { json: labels } = await api("GET", `/api/companies/${companyId}/labels`);
  let label = labels.find((l: Obj) => l.name === "system-error");
  if (!label) label = (await api("POST", `/api/companies/${companyId}/labels`, { name: "system-error", color: "#dc2626" })).json;
  const q = new URLSearchParams({ labelId: label.id, status: "backlog,todo,in_progress,in_review,blocked", limit: "200", excludeRoutineExecutions: "true" });
  const { json: open } = await api("GET", `/api/companies/${companyId}/issues?${q}`);
  const found = open.find((i: Obj) => i.title === "Fleet issues" && !i.createdByAgentId);
  if (found) return found.identifier;
  const { json: company } = await api("GET", `/api/companies/${companyId}`);
  const { json: made } = await api("POST", `/api/companies/${companyId}/issues`, {
    title: "Fleet issues", status: "backlog", priority: "low", labelIds: [label.id], assigneeUserId: company.defaultResponsibleUserId,
    description: "Missed wake-ups and stuck work that agents noticed on their heartbeat runs, one comment per issue keyed `key: <task> · <failure kind> · <id>`. Triaged by the person or Claude; fixes go to their own tasks.",
  });
  step(`Created task Fleet issues (${made.identifier})`);
  return made.identifier;
}

/** The Fleet issues task is held by `holder` (the fleet-audit agent; none: it stays as it is), in backlog: a log wakes nobody. */
export async function holdFleetIssues({ api, identifier, holder, step }: Obj) {
  if (!identifier || !holder) return;
  const { json: i } = await api("GET", `/api/issues/${encodeURIComponent(identifier)}`);
  if (i.assigneeAgentId === holder && i.status === "backlog") return;
  await api("PATCH", `/api/issues/${i.id}`, { assigneeAgentId: holder, assigneeUserId: null, status: "backlog" });
  step(`Handed Fleet issues (${identifier}) to its agent`);
}

/** Keeps Paperclip's scheduled DB dump daily tier at `dailyDays`: the scheduler reads the policy from the instance's general settings row each tick (config's database.backup.retentionDays is ignored), so a rebuilt host reverts to 7 days unless setup writes it. The policy object is replaced whole: the other two tiers are carried through. */
export async function ensureBackupRetention({ api, dailyDays, step }: Obj) {
  const tiers = (p: Obj) => `daily ${p.dailyDays}d, weekly ${p.weeklyWeeks}w, monthly ${p.monthlyMonths}m`;
  const read = async () => (await api("GET", "/api/instance/settings/general")).json?.backupRetention ?? {};
  const current = await read();
  step(current.dailyDays == null ? "Backup retention was not set" : `Backup retention was ${tiers(current)}`);
  if (current.dailyDays === dailyDays) return current;
  const next = { dailyDays, weeklyWeeks: current.weeklyWeeks ?? 4, monthlyMonths: current.monthlyMonths ?? 1 };
  await api("PATCH", "/api/instance/settings/general", { backupRetention: next });
  const after = await read();
  if (after.dailyDays !== next.dailyDays || after.weeklyWeeks !== next.weeklyWeeks || after.monthlyMonths !== next.monthlyMonths) {
    fail(`backup retention did not take: ${JSON.stringify(after)} (wanted ${JSON.stringify(next)})`);
  }
  step(`Backup retention is now ${tiers(after)}`);
  return after;
}

/** ops-mcp's vault folders and reference docs, from the host's .env (never instance.yaml, which agents can edit through apply): VAULT_DIR + VAULT_FOLDERS (comma-separated, vault-relative) and KNOWLEDGE_BASES (name=/path, read-only). */
export function hostMounts(env: Obj) {
  const out: string[] = [];
  const plain = (p: string) => typeof p === "string" && p.startsWith("/") && !p.includes(":");
  for (const raw of String(env.VAULT_FOLDERS ?? "").split(",")) {
    const f = raw.trim().replace(/^\/+|\/+$/g, "");
    if (!f) continue;
    if (f.includes("..") || f.startsWith(".") || f.includes(":")) fail(`invalid vault folder: ${raw.trim()}`);
    if (!plain(env.VAULT_DIR)) fail("VAULT_DIR must be an absolute path without ':'");
    out.push(`${env.VAULT_DIR}/${f}:/vault/${f}`);
  }
  for (const raw of String(env.KNOWLEDGE_BASES ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const i = raw.indexOf("=");
    const name = raw.slice(0, i), path = raw.slice(i + 1);
    if (i < 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || !plain(path)) fail(`invalid KNOWLEDGE_BASES entry: ${raw} (expected name=/path)`);
    out.push(`${path}:/knowledge/${name}:ro`);
  }
  return out;
}

/** Creates each missing optional secret as an empty 0600 file (empty = channel not configured), only when `dir` already holds `known` (a locked vault shows a bare mountpoint; writing into it stops gocryptfs mounting). `generate`: a random token instead. Returns files created. */
export function ensureOptionalSecrets(dir: string, names: string[], known: string, generate = false) {
  if (!existsSync(join(dir, known))) return [];
  const made = names.filter((n: string) => !existsSync(join(dir, n)) || (generate && statSync(join(dir, n)).size === 0));
  for (const n of made) writeFileSync(join(dir, n), generate ? randomBytes(32).toString("hex") : "", { mode: 0o600 });
  return made;
}

/** Settings an earlier release took from instance.yaml and now reads from a vault secret of the same name (asked for on Connect). */
const SETTING_SECRETS = ["jira_url", "glean_mcp_url", "primer_mcp_url", "grafana_url", "lightdash_mcp_url"];
/** Lightdash's address before it became a sign-in secret: a connection signed in there keeps its token bound to it. */
const OLD_LIGHTDASH_DEFAULT = "https://app.lightdash.cloud/api/v1/mcp";
/** Settings an earlier release dropped with no successor, and why: named at every apply while an instance still sets them. */
const DROPPED_SETTINGS: Record<string, string> = {
  owner_slack_user_id: "the owner's Slack id is learned from the paired Slack channel",
  quiet_start: "routines run once the connections they need are ready (docs/design/featureful-start.md)",
};

/** Upgrade of an instance still setting a removed setting: a value with a secret successor moves into that secret (never over a file that exists: an empty one is the owner's off switch) and every dropped key is named. instance.yaml is the owner's git repo and is not edited. Returns log lines; `dir` is the vault (none: lines only). */
export function migrateSettings(settings: Obj | undefined, dir?: string, patterns: Record<string, string> = {}) {
  const out: string[] = [];
  const vault = dir && existsSync(join(dir, "paperclip_auth_secret")) ? dir : undefined;
  for (const [k, v] of Object.entries(settings ?? {})) {
    const value = String(v ?? "").trim();
    if (!value) continue;
    if (SETTING_SECRETS.includes(k)) {
      if (!vault) continue;
      const file = join(vault, k);
      // The rule Connect applies to this secret (its setup pattern, and a URL's own checks): a value that fails it is not written.
      const problem = !new RegExp(patterns[k] ?? "^$").test(value) ? `it doesn't match ${patterns[k]}` : urlSettingProblem(value);
      if (problem) { out.push(`setting ${k} not migrated: ${problem}; re-enter it on Connect`); continue; }
      // A file that exists is the owner's: an empty one is their off switch (Lightdash: empty turns it off), so the setting never fills it.
      if (!existsSync(file)) { writeFileSync(file, `${value}\n`, { mode: 0o600 }); out.push(`migrated setting ${k} → secret ${k}; remove ${k} from instance.yaml`); }
      else {
        const have = readFileSync(file, "utf8").trim();
        out.push(`setting ${k} was moved to the secret ${k}${have === value ? "" : have ? " and differs from it: the secret wins" : " and is empty: it stays off"}; remove ${k} from instance.yaml`);
      }
    } else if (k in DROPPED_SETTINGS) out.push(`setting ${k} was removed in this release: ignored (${DROPPED_SETTINGS[k]})`);
  }
  // Lightdash never set still connected at its old default: the token is bound to that address, so a missing secret would stop a
  // working connection. Seed it with the old default once, when the connector's token is bound to that address (a fresh install has
  // no token) and the file has no value: missing, or the empty file an earlier apply's compile created (empty means unset). A marker
  // beside it records that run, so an owner who then empties the file (Lightdash off) is never filled again; a value Connect saved
  // since wins, as it does over a setting.
  if (vault && !String(settings?.lightdash_mcp_url ?? "").trim()) {
    const file = join(vault, "lightdash_mcp_url");
    const marker = join(vault, "lightdash_mcp_url.seeded");
    const have = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
    const marked = existsSync(marker);
    // The connector's own rule: a token with an endpoint is bound to it, else to its resource (a pre-binding token).
    const bound = (() => { try { const t = JSON.parse(readFileSync(join(vault, "modules/connections/lightdash/token.json"), "utf8")) as { endpoint?: unknown; resource?: unknown }; const x = typeof t.endpoint === "string" ? t.endpoint : t.resource; return typeof x === "string" && URL.canParse(x) && new URL(x).href.replace(/\/+$/, "") === OLD_LIGHTDASH_DEFAULT; } catch { return false; } })();
    const problem = !new RegExp(patterns.lightdash_mcp_url ?? "^$").test(OLD_LIGHTDASH_DEFAULT) ? "it doesn't match the new pattern" : urlSettingProblem(OLD_LIGHTDASH_DEFAULT);
    if (!have && bound && !marked) {
      if (!problem) { writeFileSync(file, `${OLD_LIGHTDASH_DEFAULT}\n`, { mode: 0o600 }); out.push(`migrated Lightdash's old default address to secret lightdash_mcp_url; change it on Connect if your organisation is on another host`); }
      else out.push(`Lightdash's old default not migrated: ${problem}; re-enter it on Connect`);
      writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
    }
  }
  return out;
}

/** The secret files compose mounts as `<name>: { file: ${AIDENHQ_SECRETS_DIR}/<name> }`, each with its mounting services. */
export function composeSecretFiles(...composes: Obj[]) {
  const file = /^\$\{AIDENHQ_SECRETS_DIR(?::?[-?][^}]*)?\}\/([A-Za-z0-9_.-]+)$/;
  const out: Obj = {};
  for (const c of composes) {
    for (const [k, v] of Object.entries<Obj>(c?.secrets ?? {})) if (file.exec(String(v?.file ?? ""))?.[1] === k) out[k] ??= [];
    for (const [svc, d] of Object.entries<Obj>(c?.services ?? {})) for (const m of d?.secrets ?? []) { const n = typeof m === "string" ? m : m?.source; if (out[n] && !out[n].includes(svc)) out[n].push(svc); }
  }
  return out;
}

/** Before compose: each mounted secret file must exist or compose refuses to start. Missing optional ones (`optional_secrets`, and setup-page secrets with `setup:`) are created empty; any other missing one is an error naming it and its services, never an empty auth or signing secret. Runs after generated tokens and identity keys. Returns { created, missing }; nothing while the vault looks locked (`known` absent). */
export function ensureMountedSecrets(dir: string, mounts: Obj, optional: string[], known: string) {
  if (!existsSync(join(dir, known))) return { created: [], missing: [] };
  const absent = Object.keys(mounts).filter((n) => mounts[n].length && !existsSync(join(dir, n)));
  const ok = new Set(optional);
  return {
    created: ensureOptionalSecrets(dir, absent.filter((n) => ok.has(n)), known),
    missing: absent.filter((n) => !ok.has(n)).map((n) => ({ secret: n, services: mounts[n] })),
  };
}

/** What each of an agent's connections is best for (`guide:`), appended to its handbook; Glean first (one search beats searching each system). What they return is untrusted data (the kernel's untrusted section says so). */
export function sourcesSection(agent: Obj, mcpServers: Obj) {
  const names = (agent.mcp_servers ?? []).filter((n: string) => mcpServers[n]?.guide);
  if (!names.length) return "";
  names.sort((a: string, b: string) => (a === "glean" ? -1 : b === "glean" ? 1 : 0));
  return `\n\n## Your sources\n\n${names.map((n: string) => `- \`${n}\`: ${String(mcpServers[n].guide).trim()}`).join("\n")}\n`;
}

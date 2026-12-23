import { DESTRUCTIVE_NAME, MODULE_API, PORT_TODO } from "@aidenhq/core-sdk";
import { scheduleCrons } from "./port-schedule.ts";

// The pure half of the port codemod: one legacy `module.yaml` (parsed) in, a protocol 2 manifest object, the files to
// copy and a list of findings out. Nothing is dropped silently: a legacy key either maps, retires with its reason (a
// `note`), needs a person (a `todo`, written into the manifest as a PORT_TODO value the loader refuses) or is unknown
// (`unmapped`: nothing is written until the table learns it).

export type Obj = Record<string, unknown>;
export type Level = "unmapped" | "todo" | "invalid" | "note";
export type Finding = { level: Level; path: string; line: number | undefined; message: string; fix: string };

/** What the mapper reads of the legacy module folder, so tests and the CLI supply it. */
export type Source = {
  input: Obj;
  moduleName: string;
  lineOf(path: (string | number)[]): number | undefined;
  exists(rel: string): boolean;
  /** The image a Dockerfile in `rel` starts from, or undefined when there is none. */
  baseImage(rel: string): string | undefined;
};
export type Mapped = { manifest: Obj; findings: Finding[]; assets: string[] };

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strs = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === "string");
const entries = (v: unknown): [string, unknown][] => (isObj(v) ? Object.entries(v) : []);
const todo = (what: string): string => `${PORT_TODO} ${what}`;
const pick = (o: Obj, keys: readonly string[]): Obj => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "x";
const optional = (name: string): string => name.replace(/\?$/, "");

/** Every top-level legacy key and where it goes. The completeness test walks the live modules against this table. */
export const KEY_TABLE: Record<string, string> = {
  name: "name", title: "title", description: "description", license: "license", replaces: "replaces", requires: "requires",
  kind: "kind", needs: "needs", uses: "uses", web_search: "web_search", group: "group", sample: "sample",
  settings: "settings", calls: "calls", labels: "labels", points: "points", contributes: "contributes (signins, setup_flows, pages move to their own keys)",
  prompts: "prompts", default_grants: "default_grants", agents: "agents", routines: "routines", subscribes: "subscribes",
  summon: "sources.<name>.summon", provides: "provides", apps: "apps", codehost: "retired: the code host's tools are granted like any connection's",
  isolation: "retired: the grant ceiling follows the module's tier", journeys: "journeys",
  check_jobs: "checks", connections: "connections", secrets: "secrets", services: "worker or services", data_version: "migrations",
  roles: "settings writers and grants (phase 5 Decision 6)", setup: "connections.<name>.guide",
  optional_secrets: "secrets", generated_secrets: "retired: no module service to authenticate",
  checks: "retired: a merge rule or an event routine", writes: "sends (signs) and retired write kinds", facts: "retired: Flow's Stages tab (R14)",
  stages: "retired: Flow's Stages tab (R14)", providers: "core providers", kernel: "core engine and reviewer", validate: "worker hook:validate",
  jobcaps: "retired: phase 1 trust model", privileged: "retired: product-only host power", board_env: "retired: product-only board power",
};

const AGENT_KEEP = ["name", "title", "description", "model", "models", "reports_to", "skills", "connections", "max_parallel", "teammate"] as const;
/** Legacy agent keys the new core has no place for, each with why (the cutover lists an instance override of one with it too). */
export const AGENT_DROPPED: Record<string, string> = {
  department: "display grouping: the Board derives teams from reports_to",
  timeout_sec: "run limits are the scheduler's lease deadline (phase 1), not an agent key",
  graded: "grading is the grading module's event routine on task.closed",
  brief: "the done report is graded by the grading module's event routine on task.closed",
  computer: "an agent computer is launched from the repo's .aidenhq/computer.yaml (phase 6)",
  engine: "there is one executor, code_session (phase 6)",
  profile: "prompt selectors read modules and tools, not an agent profile",
  isolation: "the grant ceiling follows the module's tier (3a Task 7b); code_session needs a code grant (phase 6)",
  chat: "the chat lane is retired: the loop answers directly (phase 2)",
  delegate_to: "delegation is core task_create plus assign: restrict it with grants",
  jobcaps: "retired with the phase 1 trust model",
  roles: "roles become writer-tool grants (phase 5 Decision 6)",
};
const AGENT_KEYS = new Set([...AGENT_KEEP, "reasoning_effort", "heartbeat", "web_search", ...Object.keys(AGENT_DROPPED)]);
/** Legacy's `heartbeat: true` (every 4 hours) or `heartbeat: <hours>` (a divisor of 24) as the check-in routine the official modules declare for it. */
export const HEARTBEAT_HOURS = [1, 2, 3, 4, 6, 8, 12, 24];
/** The check-in's cron for an agent every `hours`: a minute of its own per agent, so the check-ins of one install don't all start together. */
export const checkInCron = (key: string, hours: number): string => `${[...key].reduce((n, c) => n + c.charCodeAt(0), 0) % 60} ${hours === 24 ? "0" : `*/${hours}`} * * *`;
const checkIn = (key: string, hours: number): Obj => ({
  title: "Check in on open work",
  agent: key,
  description: 'A scheduled check-in on your open work (how you work, "Check-ins").',
  concurrency: "skip_if_active",
  only_if: "open_work",
  schedules: [{ schedule: checkInCron(key, hours), timezone: "${settings.timezone}", label: hours === 1 ? "every hour" : `every ${hours} hours` }],
});
const ROUTINE_KEYS = new Set(["title", "agent", "schedules", "description", "concurrency", "only_if", "wake", "event", "needs", "when", "after_setup", "after_connect", "trial", "status", "webhook", "model"]);
const CONNECTION_KEYS = new Set(["setup", "guide", "url", "auth", "tools", "returns", "model_as_caller", "events", "tool_timeout_sec", "health_probes", "upstream"]);
const TOOL_KEYS = new Set(["read", "write", "destructive", "named", "app", "unreviewed", "signed", "owner"]);
const UPSTREAM_KEYS = new Set(["url", "auth", "instructions", "lead", "deny", "timeout_s"]);
const SETTING_KEYS = new Set(["title", "type", "default", "pattern", "min", "max", "whole", "host", "required", "values", "when", "writers", "entry", "editable", "install"]);
const SIGNIN_KEYS = new Set(["id", "label", "status_url", "connect_url", "callback", "redirect", "missing", "stopped", "secrets", "connection", "named_host", "mode", "disconnect", "also_loopback", "redirect_when", "phone"]);
const FLOW_KEYS = new Set(["order", "title", "why", "effort", "steps", "signin", "choose", "secrets", "pair_url", "connect_url", "status_url", "console_scopes", "before_connect", "ways", "admin", "console_url", "pair", "when", "app", "mode", "capabilities"]);
const SERVICE_KEYS = new Set(["build", "tmp", "port", "egress", "state", "env", "data", "when", "ui_port", "share", "read_only", "healthcheck", "links", "join", "on_demand", "user", "entrypoint", "cpus", "memory", "pids", "secrets", "points", "connector", "workspaces", "command", "host_mounts", "image"]);
const SERVICE_DROPPED: Record<string, string> = {
  state: "a module service has no vault directory: connections go through the kernel's tools",
  secrets: "a module service holds no credentials",
  links: "root service links are product-only wiring",
  join: "a module service reaches another module through the kernel's tools",
  host_mounts: "a module service mounts only its own data volume",
  workspaces: "a module service mounts only its own data volume",
  connector: "the connector is the kernel's connection transport now",
  points: "extension points are declared by the module, not its container",
};
const CHECK_JOB_KEYS = ["argv", "timeout_min", "title", "spec", "judged", "model", "cwd_from", "result", "keep", "declares"] as const;
const SELECTOR_KEYS = new Set(["kind", "resource", "author", "label", "contains", "bot", "data", "history"]);
// aidenhq/service-base is the Node runtime image every service Dockerfile ends on (services/service-base).
const NODE_BASE = /(^|\/)(node|bun|deno)(:|$)|oven\/bun|service-base/i;

class Findings {
  readonly all: Finding[] = [];
  private readonly lineOf: Source["lineOf"];
  constructor(lineOf: Source["lineOf"]) {
    this.lineOf = lineOf;
  }
  add(level: Level, at: (string | number)[], message: string, fix: string): void {
    const path = at.map((p, i) => (typeof p === "number" ? `[${p}]` : i ? `.${p}` : p)).join("");
    this.all.push({ level, path, line: this.lineOf(at), message, fix });
  }
  note(at: (string | number)[], message: string, fix: string): void {
    this.add("note", at, message, fix);
  }
  unmapped(at: (string | number)[], message: string, fix: string): void {
    this.add("unmapped", at, message, fix);
  }
  /** Reports every key of `o` outside `known`, so a key this table has never seen stops the port instead of vanishing. */
  closed(at: (string | number)[], o: Obj, known: Set<string>): void {
    for (const k of Object.keys(o)) {
      if (!known.has(k)) this.unmapped([...at, k], `${k} is a legacy key the codemod has no mapping for`, `add ${k} to its table in core/src/cutover/port-map.ts with its protocol 2 home or its retirement reason, then rerun`);
    }
  }
}

type Svc = { kind: "node" | "foreign" | "unknown"; spec: Obj };

/** The host a legacy connection url names, and the service of this module it points at. */
function ownService(url: string, services: Map<string, Svc>, moduleName: string): string | undefined {
  const host = /^https?:\/\/([^:/]+)/.exec(url)?.[1];
  if (!host) return undefined;
  for (const name of services.keys()) if (host === name || host === `${moduleName}-${name}`) return name;
  return undefined;
}

function classify(src: Source, f: Findings): Map<string, Svc> {
  const out = new Map<string, Svc>();
  const services = src.input.services;
  if (services === undefined) return out;
  if (!isObj(services)) {
    f.unmapped(["services"], "services is not a map", "write services as { data?: true, run: { <name>: { ... } } }");
    return out;
  }
  f.closed(["services"], services, new Set(["data", "run"]));
  for (const [name, spec] of entries(services.run)) {
    if (!isObj(spec)) continue;
    f.closed(["services", "run", name], spec, SERVICE_KEYS);
    const build = str(spec.build);
    const base = build === undefined ? undefined : src.baseImage(build);
    if (str(spec.image) === undefined && build !== undefined && base === undefined) {
      f.note(["services", "run", name], `no Dockerfile found at ${build}: treated as a Node service`, `if it is a foreign runtime, publish its image and declare it under services with the digest`);
    }
    const kind = str(spec.image) !== undefined ? "foreign" : base === "?" ? "unknown" : base !== undefined && !NODE_BASE.test(base) ? "foreign" : "node";
    out.set(name, { kind, spec });
  }
  return out;
}

// The strict services shape (a pinned image, its port, literal or settings env, its own volume and its limits): what
// the legacy entry has that shape cannot carry is noted, and what only a person knows is left as a step.
const SERVICE_NOT_CARRIED: Record<string, string> = {
  entrypoint: "a service runs its image's entrypoint: put the arguments in command", user: "the placement picks the service's user",
  read_only: "the placement decides the root filesystem", egress: "outbound is open by design for every placed service, which gets its own network instead of this switch", tmp: "the placement gives every service a /tmp",
  healthcheck: "the image's own healthcheck runs", on_demand: "a placed service runs while its module is on", share: "a service is reached only by its own module",
  when: "a service runs while its module is on", ui_port: "a service is reached only by its own module through services.call",
};
function strictService(name: string, spec: Obj, at: (string | number)[], f: Findings): Obj {
  for (const [k, why] of Object.entries({ ...SERVICE_DROPPED, ...SERVICE_NOT_CARRIED })) if (spec[k] !== undefined) f.note([...at, k], `${k} is dropped: ${why}`, "nothing to do unless the service needs it, then redesign that access as a kernel tool");
  const out: Obj = {};
  out.image = str(spec.image) ?? todo(`${name} builds from ${str(spec.build) ?? "a folder"}: publish the image and write its digest here (repo@sha256:...)`);
  if (typeof out.image === "string" && !out.image.startsWith(PORT_TODO) && !/@sha256:[0-9a-f]{64}$/.test(out.image)) out.image = todo(`pin ${String(out.image)} by its digest (repo@sha256:...)`);
  out.port = typeof spec.port === "number" ? spec.port : todo(`the port ${name} listens on, which its module's worker reaches through services.call`);
  if (Array.isArray(spec.command)) out.command = strs(spec.command);
  else if (typeof spec.command === "string") out.command = spec.command.split(/\s+/).filter(Boolean);
  if (isObj(spec.env)) {
    const env = Object.fromEntries(Object.entries(spec.env).filter(([k, v]) => !/(^|_)(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIALS?)(_|$)/i.test(k) && !(typeof v === "string" && /\$\{(?!settings\.)/.test(v))).map(([k, v]) => [k, String(v)]));
    if (Object.keys(env).length !== Object.keys(spec.env).length) f.note([...at, "env"], "environment values that name a secret are dropped: a module service holds no credentials", "pass such a value through a kernel tool, or remove it");
    if (Object.keys(env).length) out.env = env;
  }
  if (spec.data !== undefined) out.volume = true;
  const memory = typeof spec.memory === "string" && /^[1-9][0-9]*[mg]$/i.test(spec.memory) ? spec.memory.toLowerCase() : undefined;
  const cpus = typeof spec.cpus === "number" ? spec.cpus : typeof spec.cpus === "string" && Number(spec.cpus) > 0 ? Number(spec.cpus) : undefined;
  out.limits = memory && cpus ? { memory, cpus, ...(typeof spec.pids === "number" ? { pids: spec.pids } : {}) } : todo(`${name}'s limits: { memory: <like 512m>, cpus: <number> }`);
  return out;
}

function mapServices(services: Map<string, Svc>, conns: Obj, moduleName: string, f: Findings, out: Obj): void {
  const foreign: Obj = {};
  let node = false;
  for (const [name, { kind, spec }] of services) {
    const at = ["services", "run", name];
    if (kind === "unknown") {
      const used = Object.entries(conns).filter(([, c]) => isObj(c) && typeof c.url === "string" && ownService(c.url, services, moduleName) === name).map(([n]) => n);
      foreign[name] = { image: todo(`${name}'s Dockerfile does not name its runtime image: if it is Node code, port it to worker tools and remove this entry, else write the image digest (repo@sha256:...) and set transport { kind: adapter, service: ${name} } on ${used.join(", ") || "its connections"}`) };
      continue;
    }
    if (kind === "node") {
      node = true;
      f.note(at, `${name} is Node code (${str(spec.build) ?? "its image"}) and becomes worker tools, hooks and plans`, "port its src into the module's src/worker.ts, then set worker.entry");
      continue;
    }
    foreign[name] = strictService(name, spec, at, f);
    continue;
  }
  if (Object.keys(foreign).length) out.services = foreign;
  if (node) {
    out.worker = { entry: todo("write the worker in src/worker.ts (the Node service becomes tools, hooks and plans), then set entry: src/worker.ts") };
  }
}

const REGISTER = new Map([["register", "dynamic"], ["preregistered", "preregistered"]]);

type Ctx = { src: Source; services: Map<string, Svc>; f: Findings };

function mapConnection(name: string, c: Obj, ctx: Ctx, signinFor: Obj | undefined): Obj {
  const { src, services, f } = ctx;
  const at = ["connections", name];
  f.closed(at, c, CONNECTION_KEYS);
  const conn: Obj = {};
  const up = c.upstream;
  const url = str(c.url);
  if (isObj(up)) {
    f.closed([...at, "upstream"], up, UPSTREAM_KEYS);
    conn.transport = { kind: "mcp", url: str(up.url) ?? todo("write the vendor's MCP url"), auth: mapAuth(up.auth, signinFor, f, [...at, "upstream", "auth"], name) };
  } else if (url !== undefined) {
    const svc = ownService(url, services, src.moduleName);
    const kind = svc === undefined ? undefined : services.get(svc)?.kind;
    conn.transport = kind === "foreign" && svc !== undefined ? { kind: "adapter", service: svc } : { kind: "worker" };
  } else {
    conn.transport = { kind: "worker" };
    f.note(at, "no url or upstream: treated as the module's own worker tools", "check the module really has its own tools");
  }
  if (signinFor?.mode === "device" && isObj(conn.transport) && isObj(conn.transport.auth) && isObj(conn.transport.auth.oauth)) conn.transport.auth.oauth.device = true;
  if (isObj(up)) {
    const deny = strs(up.deny);
    for (const k of ["instructions", "lead", "timeout_s"] as const) if (up[k] !== undefined) conn[k] = up[k];
    if (deny.length) conn.deny = deny.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  }
  const guide = str(c.guide);
  if (guide !== undefined) conn.guide = guide;
  if (str(c.setup) !== undefined) f.note([...at, "setup"], "the owner-facing setup text has no connection key", "it shows in the sign-in's missing text and the setup flow's frame");
  const returns = str(c.returns);
  if (returns !== undefined) conn.returns = returns;
  if (c.model_as_caller !== undefined) f.note([...at, "model_as_caller"], "model_as_caller is retired with the phase 1 trust model", "nothing to do");
  const timeout = typeof c.tool_timeout_sec === "number" ? c.tool_timeout_sec : undefined;
  if (timeout !== undefined) {
    conn.timeout_s = Math.min(timeout, 300);
    if (timeout > 300) f.note([...at, "tool_timeout_sec"], `${timeout} s is over the 300 s limit: written as 300`, "split the long call into steps, or poll it from the tool");
  }
  const probes = entries(c.health_probes);
  const first = probes[0];
  if (first && isObj(first[1])) conn.health = pick(first[1], ["tool", "args"]);
  if (probes.length > 1) f.note([...at, "health_probes"], `health takes one probe: ${first?.[0]} kept, ${probes.slice(1).map(([k]) => k).join(", ")} dropped`, "keep the probe that best shows the sign-in works");
  const ev = c.events;
  if (isObj(ev)) {
    f.closed([...at, "events"], ev, new Set(["resource", "kinds", "filter", "reads"]));
    for (const k of ["resource", "filter", "reads"] as const) if (ev[k] !== undefined) f.note([...at, "events", k], `events.${k} moves to the connection's source declaration (phase 4)`, "declare it under sources: with its required scopes");
  }
  const tools = isObj(c.tools) ? c.tools : {};
  if (isObj(c.tools)) f.closed([...at, "tools"], c.tools, TOOL_KEYS);
  const read = strs(tools.read);
  const write = strs(tools.write);
  const destructive = strs(tools.destructive);
  const out: Obj = { read, write, destructive };
  for (const k of ["named", "app"] as const) if (strs(tools[k]).length) out[k] = strs(tools[k]);
  const review: Obj = {};
  for (const t of strs(tools.unreviewed)) review[t] = "none";
  // `owner` is a list of tools every call of which waits for the owner, or a map from a tool to a setting that decides it.
  for (const t of strs(tools.owner)) review[t] = "owner";
  for (const [t, v] of entries(tools.owner)) review[t] = typeof v === "string" && /^\$\{settings\.[A-Za-z0-9_.-]+\}$/.test(v) ? v : "owner";
  if (Object.keys(review).length) out.review = review;
  conn.tools = out;
  const sends: Obj = {};
  for (const [t, field] of entries(tools.signed)) if (typeof field === "string") sends[t] = { signs: field };
  conn.sends = sends;
  return conn;
}

function mapAuth(auth: unknown, signin: Obj | undefined, f: Findings, at: (string | number)[], connection: string): unknown {
  if (auth === "oauth") {
    const register = REGISTER.get(str(signin?.redirect) ?? "register") ?? "dynamic";
    const oauth: Obj = { register, scopes: { always: [] } };
    if (register === "preregistered") oauth.client = { id_secret: todo(`name the secret holding ${connection}'s OAuth client id`) };
    return { oauth };
  }
  if (isObj(auth) && str(auth.header) !== undefined && str(auth.secret) !== undefined) return pick(auth, ["header", "secret", "prefix"]);
  f.unmapped(at, "auth is neither oauth nor a { header, secret } key", "use auth: oauth, or { header: <name>, secret: <own secret> }");
  return "none";
}

function mapSecrets(L: Obj, conns: Obj, f: Findings, out: Obj): void {
  const secrets = L.secrets;
  if (secrets === undefined) return;
  if (!isObj(secrets)) {
    f.unmapped(["secrets"], "secrets is not a map", "write secrets as { provided: [...], state: true }");
    return;
  }
  f.closed(["secrets"], secrets, new Set(["state", "provided"]));
  if (secrets.state === true) f.note(["secrets", "state"], "a module has no vault directory: its credentials live in the kernel", "keep the module's tokens behind its connection, not in a file");
  const injected = new Map<string, { header: string; prefix?: string; host: string | undefined }>();
  for (const c of Object.values(conns)) {
    const t = isObj(c) ? c.transport : undefined;
    if (!isObj(t) || !isObj(t.auth) || typeof t.auth.secret !== "string" || typeof t.auth.header !== "string") continue;
    const host = typeof t.url === "string" ? /^https?:\/\/([^:/]+)/.exec(t.url)?.[1] : undefined;
    injected.set(t.auth.secret, { header: t.auth.header, ...(typeof t.auth.prefix === "string" ? { prefix: t.auth.prefix } : {}), host });
  }
  const mapped: Obj = {};
  let display = false;
  list(secrets.provided).forEach((p, i) => {
    const name = typeof p === "string" ? p : isObj(p) ? str(p.name) : undefined;
    if (name === undefined) {
      f.unmapped(["secrets", "provided", i], "a provided secret has no name", "write it as { name, setup } or a bare name");
      return;
    }
    const setup = isObj(p) && isObj(p.setup) ? p.setup : {};
    f.closed(["secrets", "provided", i, "setup"], setup, new Set(["label", "pattern", "help", "address", "public_client", "suggest", "required"]));
    if (["label", "help", "suggest", "required"].some((k) => setup[k] !== undefined)) display = true;
    const use = injected.get(name);
    const entry: Obj = {
      header: use?.header ?? todo(`${name} is not injected into a header yet: name the header the kernel sends it in, or declare a setting if it is an address or an id`),
      ...(use?.prefix === undefined ? {} : { prefix: use.prefix }),
      hosts: [use?.host ?? todo(`name the host ${name} may be sent to`)],
    };
    const pattern = str(setup.pattern);
    if (pattern !== undefined) {
      try {
        new RegExp(pattern);
        entry.shape = { pattern };
      } catch {
        f.note(["secrets", "provided", i, "setup", "pattern"], "the legacy pattern is not a JavaScript regular expression: dropped", "rewrite it as shape.pattern");
      }
    }
    mapped[name] = entry;
  });
  if (display) f.note(["secrets", "provided"], "a secret's prompt (label, help, suggest, required) has no manifest key: a secret that is not set is simply absent", "the setup flow's frame owns it (phase 5)");
  if (Object.keys(mapped).length) out.secrets = mapped;
}

function mapSettings(L: Obj, roles: Set<string>, f: Findings, out: Obj): void {
  if (!isObj(L.settings)) return;
  const settings: Obj = {};
  for (const [name, s] of Object.entries(L.settings)) {
    if (!isObj(s)) continue;
    f.closed(["settings", name], s, SETTING_KEYS);
    const copy: Obj = { ...s };
    if (Array.isArray(s.writers)) {
      copy.writers = s.writers.map((w, i) => {
        if (typeof w !== "string" || w === "owner" || !roles.has(w)) return w;
        return todo(`${w} is a role: name the write tool that saves ${name} (<connection>.<tool>), or owner`);
      });
    }
    settings[name] = copy;
  }
  out.settings = settings;
}

function mapRoles(L: Obj, f: Findings): Set<string> {
  const ids = new Set<string>();
  const roles = L.roles;
  if (roles === undefined) return ids;
  if (!isObj(roles)) {
    f.unmapped(["roles"], "roles is not a map", "write roles as { declares: [{ id, description }], requests: [kernel.<role>] }");
    return ids;
  }
  f.closed(["roles"], roles, new Set(["declares", "requests"]));
  for (const d of list(roles.declares)) if (isObj(d) && str(d.id) !== undefined) ids.add(String(d.id));
  if (ids.size) f.note(["roles", "declares"], `roles ${[...ids].join(", ")} become writer-tool grants (phase 5 Decision 6)`, "each setting naming a role in writers carries a marker to resolve");
  const requests = strs(roles.requests);
  if (requests.length) f.note(["roles", "requests"], `${requests.join(", ")}: kernel roles are core tools and grants now`, "grant the agent the core tool it needs through its connections");
  return ids;
}

// The legacy built-in connections whose tools are core tools now (phase 2): every run has them, so a grant on one is
// dropped, a recipe's `uses` on one becomes `uses.core`, and a selector naming one names the core tool.
const CORE_CONNECTIONS = new Set(["paperclip_tasks", "owner_channel"]);
const CORE_TOOL: Record<string, string> = {
  task_create: "task_create", task_comment: "task_comment",
  task_get: "task_get", task_current: "task_get", task_list: "task_list", task_search: "task_search", task_team: "team",
  fanout_map: "fanout_map", advisor_ask: "advisor_ask", memory_note: "memory_note", memory_forget: "memory_forget",
  memory_read: "memory_read", memory_rewrite: "memory_rewrite", notify: "notify",
};
// Legacy built-in tools that are grant-checked core tools now (connection `core`, installed by settings): kept as grants.
const CORE_GRANTED: Record<string, string> = { change_settings: "change_settings" };
// Legacy tools a recipe's scope never lists now: every run is offered `task_close` for its own task, and listing it in
// `uses.core` would let the run close other tasks.
const CORE_IMPLIED = new Set(["task_finish"]);
// Connections of retired modules (the roadmap's phase 9 list): nothing serves them on the new core.
const RETIRED_CONNECTIONS: Record<string, string> = { fleet_steward: "the Fleet Steward's service is retired: its agent reads the core's own state (owner, 2026-12-07)", chat_lane: "the chat lane is retired (phase 2)" };

/** A selector's tool `<connection>.<tool>` with a built-in connection names the core tool, or a step for a person. */
const coreToolRef = (t: string): string => {
  const [c = "", tool = ""] = t.split(/\.(.*)/s);
  if (!CORE_CONNECTIONS.has(c)) return t;
  const core = CORE_TOOL[tool];
  return core ? `core.${core}` : todo(`${t} has no core tool: select on another tool, or drop the selector`);
};

/** A prompt's or default grant's selector: the legacy `roles` test has no key, so it becomes a tools test to complete. */
function selector(sel: unknown, at: (string | number)[], f: Findings): unknown {
  if (!isObj(sel)) return sel;
  const { roles, ...rest } = sel;
  const mapped = { ...rest, ...(rest.tools === undefined ? {} : { tools: strs(rest.tools).map(coreToolRef) }), ...(rest.tools_any === undefined ? {} : { tools_any: strs(rest.tools_any).map(coreToolRef) }) };
  if (roles === undefined) return mapped;
  return { ...mapped, tools: [...strs(mapped.tools), todo(`list the tools held by agents with ${strs(roles).join(", ")}`)] };
}

// Names a legacy `requires` may hold that nothing on the new core is: retired modules and the legacy provider capabilities.
const GONE_REQUIRES: Record<string, string> = {
  "owner-channel": "the owner channel is core notify now (phase 2)", dispatch: "dispatch is retired (roadmap)",
  "chat-lane": "the chat lane is retired (phase 2)", sessions: "Sessions are retired (owner decision 1)", "engine-opencode": "opencode is retired (owner decision 1)",
  warehouse: "the warehouse is the one Postgres now (spec 11.5)", engine: "a provider capability: there is one executor, code_session (phase 6)", codehost: "a provider capability: the code host is core (phase 6)",
};
function mapRequires(L: Obj, f: Findings): string[] {
  return strs(L.requires).filter((r) => {
    const why = GONE_REQUIRES[optional(r)];
    if (why) f.note(["requires"], `${r} is dropped: ${why}`, "nothing to do");
    return !why;
  });
}

/** An agent's grants without the built-in and retired connections: core tools come with every run. */
function coreGrants(grants: Obj, at: (string | number)[], f: Findings): Obj {
  const out: Obj = {};
  for (const [raw, g] of Object.entries(grants)) {
    const c = optional(raw);
    if (CORE_CONNECTIONS.has(c)) {
      const granted = strs(g).map((t) => CORE_GRANTED[t]).filter((t): t is string => t !== undefined);
      // `core?`: held while the settings' core tools are installed.
      if (granted.length) out["core?"] = [...new Set([...strs(out["core?"]), ...granted])].sort();
      f.note([...at, raw], `${c} is the core tools now: every run has them${granted.length ? ` (${granted.join(", ")} stays a grant on core)` : ""}`, "nothing to grant");
    }
    else if (RETIRED_CONNECTIONS[c]) f.note([...at, raw], `${c} is dropped: ${RETIRED_CONNECTIONS[c]}`, "nothing to grant");
    else out[raw] = g;
  }
  return out;
}

/** A recipe's `uses`: built-in connections become `uses.core` (tools with no core counterpart are noted), retired ones drop. */
function coreUses(uses: Obj, f: Findings): Obj {
  const core = new Set<string>();
  const kept = coreGrants(Object.fromEntries(Object.entries(uses).filter(([raw]) => !CORE_CONNECTIONS.has(optional(raw)))), ["uses"], f);
  for (const [raw, g] of Object.entries(uses)) {
    if (!CORE_CONNECTIONS.has(optional(raw))) continue;
    for (const t of strs(g)) {
      const mapped = CORE_TOOL[t];
      if (mapped) core.add(mapped);
      else if (CORE_IMPLIED.has(t)) continue;
      else f.note(["uses", raw], `${optional(raw)}.${t} has no core tool and is dropped from the run's scope`, "nothing to do, or name a core tool in uses.core");
    }
  }
  return { ...kept, ...(core.size ? { core: [...core].sort() } : {}) };
}

function mapSignins(entriesIn: unknown[], conns: Obj, moduleName: string, f: Findings): Obj[] {
  const signins: Obj[] = [];
  const names = Object.keys(conns);
  entriesIn.forEach((e, i) => {
    const at = ["contributes", "board.signins", i];
    if (!isObj(e)) return;
    f.closed(at, e, SIGNIN_KEYS);
    const id = str(e.id) ?? `${moduleName}-${i}`;
    const named = str(e.connection);
    const connection = named ?? (names.includes(id) ? id : names.length === 1 ? names[0] : undefined);
    const secretNames = list(e.secrets).flatMap((x) => (typeof x === "string" ? [x] : isObj(x) && typeof x.secret === "string" ? [x.secret] : []));
    if (list(e.secrets).some((x) => isObj(x) && x.when !== undefined)) f.note([...at, "secrets"], "a secret asked only when a setting has a value (its when) is asked always", "the Board page's frame (phase 5) can hide the field");
    const route: Obj = pick(e, ["named_host", "also_loopback"]);
    if (e.redirect === "https") route.https_only = true;
    const out: Obj = {
      id,
      label: e.label,
      connection: connection ?? todo(`name the connection sign-in ${id} signs in`),
      route,
      ...(secretNames.length ? { secrets: secretNames } : {}),
      missing: str(e.missing) ?? todo("write the line shown while the connection is not connected"),
      stopped: str(e.stopped) ?? todo("write the line shown when the connection stops working"),
      ...(e.disconnect === undefined ? {} : { disconnect: e.disconnect }),
    };
    if (str(e.callback) !== undefined && e.callback !== `/${id}/callback`) f.note([...at, "callback"], `the callback ${String(e.callback)} becomes /${id}/callback`, "register /${id}/callback with the vendor");
    if (e.redirect_when !== undefined) f.note([...at, "redirect_when"], "redirect_when (a route that depends on a setting) has no key: the route is one decision", "choose the route that works in every exposure mode");
    for (const k of ["status_url", "connect_url"] as const) if (e[k] !== undefined) f.note([...at, k], `${k} is the legacy service route: the kernel signs in now`, "nothing to do");
    if (e.mode === "qr" || e.phone !== undefined) f.note([...at, "mode"], "qr and phone pairing have no manifest key on an adapter transport", "the adapter service owns its pairing");
    signins.push(out);
  });
  return signins;
}

function mapSetupFlows(entriesIn: unknown[], f: Findings): Obj[] {
  const flows: Obj[] = [];
  const used = new Set<string>();
  entriesIn.forEach((e, i) => {
    const at = ["contributes", "board.setup_flows", i];
    if (!isObj(e)) return;
    f.closed(at, e, FLOW_KEYS);
    let id = slug(str(e.signin) ?? str(e.title) ?? `flow-${i}`);
    while (used.has(id)) id = `${id}-${i}`;
    used.add(id);
    const steps: Obj[] = strs(e.secrets).map((s) => ({ id: slug(s), kind: "paste", secret: s }));
    if (isObj(e.choose)) {
      const setting = str(e.choose.setting) ?? "its setting";
      const values = list(e.choose.options).flatMap((o) => (isObj(o) && typeof o.value === "string" ? [o.value] : []));
      steps.push({ id: "choose", kind: "choose", values, op: todo(`write the worker handler setup:${id}.choose that saves the choice into ${setting}`) });
    }
    if (e.signin !== undefined && (e.choose !== undefined || e.ways !== undefined || e.before_connect !== undefined)) {
      steps.push({ id: "connect", kind: "action", op: todo(`name the handler setup:${id}.connect that starts sign-in ${String(e.signin)} once the choices above are made`) });
    }
    if (isObj(e.app)) steps.push({ id: "app", kind: "action", op: `setup:${id}.app` });
    if (e.pair_url !== undefined || e.pair !== undefined) steps.push({ id: "pair", kind: "wait" });
    if (!steps.length) steps.push({ id: "connect", kind: "action", op: todo(`name the worker handler setup:${id}.connect for this flow's action`) });
    const dropped = ["order", "why", "effort", "admin", "steps", "capabilities", "ways", "before_connect", "console_scopes", "console_url", "mode", "connect_url", "status_url"].filter((k) => e[k] !== undefined);
    if (dropped.length) f.note(at, `${dropped.join(", ")} are display or routing copy with no setup_flows key`, "the Board page's frame (phase 5) shows the guidance; a setting and its values gate a way");
    // A way's setting condition: the settings values it fits (Slack's events mode), kept so the Board and its tiles select the way for the active mode.
    const when = isObj(e.when) ? Object.fromEntries(Object.entries(e.when).flatMap(([k, v]) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? [[k, v]] : []))) : {};
    flows.push({ id, label: str(e.title) ?? id, ...(Object.keys(when).length ? { when } : {}), steps });
  });
  return flows;
}

function mapContributes(L: Obj, conns: Obj, moduleName: string, f: Findings, out: Obj): void {
  if (L.contributes === undefined) return;
  if (!isObj(L.contributes)) {
    f.unmapped(["contributes"], "contributes is not a map", "write contributes as { <module>.<point>: [entries] }");
    return;
  }
  const rest: Obj = {};
  for (const [key, value] of Object.entries(L.contributes)) {
    const items = list(value);
    if (key === "board.signins") {
      out.signins = mapSignins(items, conns, moduleName, f);
    } else if (key === "board.setup_flows") out.setup_flows = mapSetupFlows(items, f);
    else if (key === "board.pages") {
      out.pages = Object.fromEntries(
        items.flatMap((p, i) => {
          if (!isObj(p)) return [];
          const id = str(p.id) ?? `page-${i}`;
          const entry: Obj = { ...Object.fromEntries(Object.entries(p).filter(([k]) => k !== "id")) };
          // A page the manifest schema accepts names its icon and its place in the sidebar.
          for (const [k, v] of [["icon", "list"], ["order", (i + 1) * 10]] as const) {
            if (entry[k] !== undefined) continue;
            entry[k] = v;
            f.note(["contributes", key, i], `page ${id} had no ${k}: ${String(v)} is its ${k}`, `set the page's ${k} in pages.${id}`);
          }
          return [[id, entry]];
        }),
      );
    } else if (key === "warehouse.sources") {
      f.note(["contributes", key], "a warehouse source is declared as a source now (phase 4)", `declare ${items.map((s) => (isObj(s) ? str(s.schema) : undefined)).filter(Boolean).join(", ")} under sources: with its tables and scopes`);
    } else {
      const seen = new Set<string>();
      rest[key] = items.map((e, i) => {
        if (!isObj(e)) return e;
        let id = str(e.id) ?? slug(str(e.connection) ?? str(e.prefix) ?? str(e.action) ?? `${moduleName}-${i}`);
        if (e.id === undefined) f.note(["contributes", key, i], `entry ${i} had no id: ${id} is its id`, "rename it if another module refers to it");
        while (seen.has(id)) id = `${id}-${i}`;
        seen.add(id);
        return { ...e, id };
      });
    }
  }
  if (Object.keys(rest).length) out.contributes = rest;
}

function mapAgents(L: Obj, f: Findings, out: Obj, assets: string[]): void {
  if (!isObj(L.agents)) return;
  const agents: Obj = {};
  for (const [key, a] of Object.entries(L.agents)) {
    if (!isObj(a)) continue;
    f.closed(["agents", key], a, AGENT_KEYS);
    const copy = pick(a, AGENT_KEEP);
    // The teammate card keeps the keys the Board reads; the rest (`controls`, `department`) was display only.
    if (isObj(a.teammate)) copy.teammate = pick(a.teammate, ["job", "sample", "face", "staff", "first"]);
    if (a.reasoning_effort !== undefined) copy.effort = a.reasoning_effort;
    // Legacy `web_search: disabled` is the agent's opt-out of the web (model-tools' default grant); `cached` and `live` are the default.
    if (a.web_search === "disabled") copy.web_search = "disabled";
    else if (a.web_search !== undefined && a.web_search !== "cached" && a.web_search !== "live") f.note(["agents", key, "web_search"], `web_search ${String(a.web_search)} is not disabled, cached or live`, "write web_search: disabled to keep the web off, or drop it");
    // A legacy agent's `models` is the allow-list of model ids it may be run with, not the per-provider picks the loader stores
    // from `models` (core/models AgentModels); copying it would make the loader read a list as picks. Drop it with a note.
    if (Array.isArray(a.models)) {
      delete copy.models;
      f.note(["agents", key, "models"], `a legacy model allow-list (${strs(a.models).length} ids) is not the per-provider picks a protocol 2 agent stores`, "an agent's model is picked per provider in `models` as { openrouter|chatgpt|claude: { model, effort } }, or leave it to role:default");
    }
    for (const [k, why] of Object.entries(AGENT_DROPPED)) {
      if (a[k] !== undefined) f.note(["agents", key, k], `${k} is dropped: ${why}`, "re-express it as a routine, a grant or a prompt when the agent needs the behaviour");
    }
    if (isObj(copy.connections)) copy.connections = coreGrants(copy.connections, ["agents", key, "connections"], f);
    if (a.heartbeat !== undefined && a.heartbeat !== false) {
      const hours = a.heartbeat === true ? 4 : typeof a.heartbeat === "number" && HEARTBEAT_HOURS.includes(a.heartbeat) ? a.heartbeat : undefined;
      const routines = isObj(out.routines) ? out.routines : (out.routines = {});
      const name = `${key}-check-in`;
      // A legacy routine of that name is the module's own check-in, and it stands for the heartbeat.
      if (isObj(L.routines) && L.routines[name] !== undefined) f.note(["agents", key, "heartbeat"], `heartbeat is the module's own routine ${name}`, "nothing to do");
      else if (hours === undefined) {
        f.add("todo", ["agents", key, "heartbeat"], `heartbeat ${JSON.stringify(a.heartbeat)} is not true or a number of hours that divides 24`, `declare the routine ${name} with the schedule you want`);
        // The marker keeps the manifest from loading until a person picks the schedule.
        if (routines[name] === undefined) routines[name] = { ...checkIn(key, 4), schedules: [{ schedule: todo(`legacy heartbeat ${JSON.stringify(a.heartbeat)}: write ${name}'s cron schedule`), timezone: "${settings.timezone}" }] };
      } else {
        if (routines[name] === undefined) routines[name] = checkIn(key, hours);
        f.note(["agents", key, "heartbeat"], `heartbeat becomes the routine ${name} (every ${hours} hour${hours === 1 ? "" : "s"}, concurrency skip_if_active)`, "nothing to do");
      }
    }
    agents[key] = copy;
    assets.push(`agents/${key}`);
  }
  out.agents = agents;
}

function mapRoutines(L: Obj, f: Findings, out: Obj): void {
  if (!isObj(L.routines)) return;
  // An agent's heartbeat routine is mapped already: a legacy routine of the same key is the module's own and wins.
  const routines: Obj = isObj(out.routines) ? out.routines : {};
  for (const [key, r] of Object.entries(L.routines)) {
    if (!isObj(r)) continue;
    f.closed(["routines", key], r, ROUTINE_KEYS);
    const copy: Obj = { ...r };
    if (r.schedules !== undefined) copy.schedules = cronSchedules(r.schedules, ["routines", key, "schedules"], f);
    if (r.webhook !== undefined) {
      copy.webhook = todo(`declare the webhook as a source and replace this routine's webhook with an event`);
    }
    routines[key] = copy;
  }
  out.routines = routines;
}

/**
 * A routine's schedules with each plain-English one as the cron lines legacy's parser ran (several lines: one entry each, labelled
 * `<label>#<n>` as legacy's triggers were); legacy's `cron:` key is `schedule:`. One that can't be said is a step for a person.
 */
function cronSchedules(list: unknown, at: (string | number)[], f: Findings): unknown {
  if (!Array.isArray(list)) return list;
  return list.flatMap((sc, i): unknown[] => {
    if (!isObj(sc)) return [sc];
    const { cron, ...rest } = sc;
    if (sc.schedule !== undefined && cron !== undefined) {
      f.add("todo", [...at, i], "a schedule names both schedule and cron (legacy refused that)", "keep the one you mean as a five-field cron line in schedule");
      return [{ ...rest, schedule: todo("keep schedule or cron, as a five-field cron line") }];
    }
    const text = str(sc.schedule) ?? str(cron);
    if (text === undefined) return [sc];
    const r = scheduleCrons(text);
    if ("error" in r) {
      f.add("todo", [...at, i], `the schedule "${text}" can't be said as cron (${r.error})`, "write it as a five-field cron line");
      return [{ ...rest, schedule: todo(`write "${text}" as a five-field cron line`) }];
    }
    const named = str(sc.label) || undefined;
    const label = named ?? (list.length === 1 ? "schedule" : `schedule-${i + 1}`);
    const { label: _given, ...bare } = rest;
    return r.crons.map((c, n) => ({ ...bare, schedule: c, ...(r.crons.length > 1 ? { label: `${label}#${n + 1}` } : named ? { label: named } : {}) }));
  });
}

function mapPrompts(L: Obj, f: Findings, out: Obj, assets: string[]): void {
  if (L.prompts === undefined) return;
  out.prompts = list(L.prompts).map((p, i) => {
    if (!isObj(p)) return p;
    const { lane, when, unless, ...rest } = p;
    if (lane !== undefined) f.note(["prompts", i, "lane"], "lane is dropped: the chat lane is retired", "nothing to do");
    const fields = (sel: unknown) => (isObj(sel) && isObj(sel.fields) && (sel.fields.profile !== undefined || sel.fields.isolation !== undefined) ? Object.keys(sel.fields).filter((k) => k === "profile" || k === "isolation") : []);
    const gone = [...fields(when), ...fields(unless)];
    if (gone.length) f.note(["prompts", i], `a selector on the agent field ${[...new Set(gone)].join(", ")}: protocol 2 agents carry no such field`, "select on tools or modules, or on fields.module, so the prompt reaches the same agents");
    if (str(p.file) !== undefined) assets.push(String(p.file));
    return { ...rest, ...(when === undefined ? {} : { when: selector(when, ["prompts", i, "when"], f) }), ...(unless === undefined ? {} : { unless: selector(unless, ["prompts", i, "unless"], f) }) };
  });
}

function mapChecks(L: Obj, f: Findings, out: Obj, assets: string[]): void {
  if (L.check_jobs !== undefined && isObj(L.check_jobs)) {
    const checks: Obj = {};
    for (const [id, job] of Object.entries(L.check_jobs)) {
      if (!isObj(job)) continue;
      f.closed(["check_jobs", id], job, new Set([...CHECK_JOB_KEYS, "dir"]));
      // `judged` (the reviewer eval's legacy layout) and `declares` have no new-core home: the eval is a recipe folder with a typed spec.
      for (const k of ["judged", "declares"] as const) if (job[k] !== undefined) f.note(["check_jobs", id, k], `${k} is retired: a check is a recipe folder and a typed spec`, "lay the files the check needs in its recipe folder and name its inputs under spec");
      const dir = str(job.dir) ?? todo(`the folder (inside the module) that holds ${id}'s recipe`);
      // The recipe's folder is laid read-only at /aidenhq-judge in the new core's check box (legacy copied it to /aidenhq-out/recipe).
      const argv = Array.isArray(job.argv) ? job.argv.map((a) => (typeof a === "string" ? a.replace(/^\/aidenhq-out\/recipe\//, "/aidenhq-judge/") : a)) : job.argv;
      // spec.json carries the run's own repo and head: a legacy field of either name is dropped (the run's value stood in it anyway).
      const spec = isObj(job.spec) ? Object.fromEntries(Object.entries(job.spec).filter(([k]) => k !== "repo" && k !== "head")) : job.spec;
      if (isObj(job.spec) && ("repo" in job.spec || "head" in job.spec)) f.note(["check_jobs", id, "spec"], "repo and head are the run's own in spec.json: the spec fields of those names are dropped", "read the run's repo and head from spec.json");
      checks[id] = { recipe: dir, ...pick(job, CHECK_JOB_KEYS.filter((k) => k !== "judged" && k !== "declares")), ...(argv === undefined ? {} : { argv }), ...(spec === undefined ? {} : { spec }) };
      if (!dir.startsWith(PORT_TODO)) assets.push(dir);
    }
    out.checks = checks;
  }
  if (Array.isArray(L.checks)) {
    L.checks.forEach((c, i) => {
      if (!isObj(c)) return;
      f.closed(["checks", i], c, new Set(["id", "at", "post", "auth", "kinds"]));
      const fix = c.at === "task.rubric" ? "declare an event routine on task.closed that checks the rubric" : "express the gate as the code host's merge rule or a reviewed write";
      f.note(["checks", i], `the ${String(c.at)} hook ${String(c.id)} is retired with the kernel's global hooks`, fix);
    });
  }
}

function mapSubscribes(L: Obj, f: Findings, out: Obj): void {
  if (!isObj(L.subscribes)) return;
  const subs: Obj = {};
  for (const [conn, sel] of Object.entries(L.subscribes)) {
    if (isObj(sel)) f.closed(["subscribes", conn], sel, SELECTOR_KEYS);
    if (!isObj(sel)) {
      subs[conn] = { handler: `on_${slug(optional(conn)).replace(/-/g, "_")}`, filter: sel };
      continue;
    }
    // Legacy took a bare value where the manifest takes a list, and `history` beside the selector's keys.
    const { history, ...filter } = sel;
    for (const k of ["resource", "kind", "author", "label", "contains"]) if (typeof filter[k] === "string" && !(k === "resource" && filter[k] === "*")) filter[k] = [filter[k]];
    // One read from a setting is a person's to write out.
    if (isObj(filter.resource)) filter.resource = todo(`resource reads setting ${String(filter.resource.setting)}: list the resources, or "*"`);
    subs[conn] = { handler: `on_${slug(optional(conn)).replace(/-/g, "_")}`, filter, ...(history === undefined ? {} : { history }) };
  }
  f.note(["subscribes"], "each subscription names a worker handler", "export a handler with that name from the worker (a subscriber returns keyed work, never a write)");
  out.subscribes = subs;
}

// Registry keys the platform now derives (an app's networks) or that were owner settings, not a module's.
const APP_DROPPED: Record<string, string> = {
  connects: "the platform puts an app on its own network: a database or source reaches it through its declared database and sources",
  host: "apps run on this server",
  internet: "an app's outbound network is the launcher's",
  access: "people's roles are the gate's",
  share: "sharing is the owner's gate setting, not a module's",
  panel: "the Board's nav is the owner's",
  feedback_by: "feedback wakes the owner agent's routine",
};

function mapApp(a: Obj, at: (string | number)[], f: Findings): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(a)) {
    const why = APP_DROPPED[k];
    if (why) f.note([...at, k], `${k} is dropped: ${why}`, "nothing to do");
    else if (k === "untrusted") out.isolation = v === true ? "untrusted" : "trusted";
    else if (typeof v === "string" && v.includes("${settings.")) out[k] = todo(`${k} names a setting (${v}): write the value, or move the app to a module that knows it`);
    else out[k] = v;
  }
  return out;
}

function mapMisc(L: Obj, f: Findings, out: Obj): void {
  // Legacy roles (`codehost`, `engine`) have no protocol 2 counterpart: protocol 2 `provides` is written by hand.
  if (L.provides !== undefined) f.note(["provides"], `provides ${JSON.stringify(L.provides)} is a legacy role: protocol 2 provides only publish_facts, review_gate and fleet_ops`, "declare provides by hand on the module that answers it");
  for (const k of ["codehost", "isolation"]) if (L[k] !== undefined) f.note([k], `${k} is retired: ${KEY_TABLE[k]?.slice("retired: ".length) ?? ""}`, "nothing to do");
  if (L.summon !== undefined) f.note(["summon"], "summon is declared on the source that reads the conversation now", "write it under sources.<name>.summon");
  for (const k of ["apps", "kind", "needs", "uses", "web_search", "group", "sample", "labels", "points", "default_grants", "calls"]) {
    if (k === "uses" && isObj(L.uses)) out.uses = coreUses(L.uses, f);
    else if (L[k] !== undefined) out[k] = k === "default_grants" ? list(L[k]).map((g, i) => (isObj(g) ? { ...g, ...(g.when === undefined ? {} : { when: selector(g.when, ["default_grants", i, "when"], f) }), ...(g.unless === undefined ? {} : { unless: selector(g.unless, ["default_grants", i, "unless"], f) }) } : g)) : L[k];
  }
  // Legacy journeys don't map: the manifest holds a step for a person, so the module is not enabled without them.
  if (L.journeys !== undefined) out.journeys = todo("rewrite the legacy journeys in the manifest's shape (core/sdk/src/manifest.ts Journeys): keyed by name, one start and one end event kind each");
  if (L.apps !== undefined) {
    f.note(["apps"], "apps are carried as declared; their code folder moves with the apps platform port", "port the app folder with the apps platform");
    // A malformed list is kept as written, so the schema names it.
    out.apps = Array.isArray(L.apps) ? L.apps.map((a: unknown, i) => (isObj(a) ? mapApp(a, ["apps", i], f) : a)) : L.apps;
  }
  for (const k of ["facts", "stages"]) if (L[k] !== undefined) f.note([k], `${k} are retired: Flow's Stages tab is gone`, "journeys carry the grouping");
  if (L.writes !== undefined) f.note(["writes"], `write kinds ${Object.keys(isObj(L.writes) ? L.writes : {}).join(", ")} are retired with the approval-card trust model`, "every write tool declares sends; an AI review covers destructive ones");
  if (L.providers !== undefined && isObj(L.providers)) {
    for (const k of Object.keys(L.providers)) {
      const home: Record<string, string> = { executor: "one executor, code_session (phase 6)", jobtools: "code_session (phase 6)", board: "the Board runs on the kernel", models: "the model Provider interface (phase 2)", reviewer: "the ReviewHook (phase 2)", engine: "the harness (phase 6)", channel: "a connection's channel declaration (3a)", connector: "the kernel's connection transport (3a)" };
      f.note(["providers", k], `providers.${k} moves to ${home[k] ?? "the kernel"}`, "nothing to declare here");
    }
  }
  for (const k of ["kernel", "validate", "jobcaps", "privileged", "board_env", "generated_secrets", "optional_secrets"]) {
    if (L[k] === undefined) continue;
    const why: Record<string, string> = {
      kernel: "engines and the reviewer are core providers",
      validate: "the worker implements hook:validate (it never sees a secret value)",
      jobcaps: "retired with the phase 1 trust model",
      privileged: "product-only host power with no counterpart",
      board_env: "product-only board power with no counterpart",
      generated_secrets: "no module service to authenticate",
      optional_secrets: "a secret that is not set is simply absent",
    };
    f.note([k], why[k] ?? "retired", "nothing to do");
  }
}

/** Maps one parsed legacy module. */
export function mapModule(src: Source): Mapped {
  const f = new Findings(src.lineOf);
  const L = src.input;
  const assets: string[] = [];
  for (const k of Object.keys(L)) {
    if (!(k in KEY_TABLE)) f.unmapped([k], `${k} is a legacy key the codemod has no mapping for`, `add ${k} to KEY_TABLE in core/src/cutover/port-map.ts with its protocol 2 home or its retirement reason, then rerun`);
  }
  const services = classify(src, f);
  const mapped: Obj = {};
  const roles = mapRoles(L, f);
  const conns: Obj = {};
  const connInput = isObj(L.connections) ? L.connections : {};
  // A connection's auth reads its sign-in's redirect mode, so the sign-ins are indexed first.
  const signinOf = new Map<string, Obj>();
  for (const e of list(isObj(L.contributes) ? L.contributes["board.signins"] : undefined)) {
    const key = isObj(e) ? (str(e.connection) ?? str(e.id)) : undefined;
    if (isObj(e) && key !== undefined) signinOf.set(key, e);
  }
  for (const [name, c] of Object.entries(connInput)) if (isObj(c)) conns[name] = mapConnection(name, c, { src, services, f }, signinOf.get(name));
  mapServices(services, connInput, src.moduleName, f, mapped);
  mapSecrets(L, conns, f, mapped);
  mapContributes(L, conns, src.moduleName, f, mapped);
  mapSettings(L, roles, f, mapped);
  mapAgents(L, f, mapped, assets);
  mapRoutines(L, f, mapped);
  mapPrompts(L, f, mapped, assets);
  mapChecks(L, f, mapped, assets);
  mapSubscribes(L, f, mapped);
  mapMisc(L, f, mapped);
  writesToSends(L, conns, f);
  attestToSummon(L, conns, f);
  setupNote(L, f);
  if (isObj(L.points)) for (const p of Object.values(L.points)) if (isObj(p) && str(p.schema) !== undefined) assets.push(String(p.schema));
  if (Object.keys(conns).length) mapped.connections = conns;
  completeSends(conns, f);
  if (isObj(L.calls)) callsAs(L, mapped, f);
  eventKinds(connInput, mapped);
  if (L.data_version !== undefined && isObj(L.services) && L.services.data === true) mapped.migrations = true;
  else if (L.data_version !== undefined) f.note(["data_version"], "data_version belongs to a module with its own data directory: this module has none", "nothing to do");
  if (mapped.migrations === true) f.note(["data_version"], "data_version becomes migrations: true (the mod_<module> schema)", "write core/modules/<module>/migrations/*.sql for its state; phase 8 imports the legacy data");
  if (src.exists("skills")) assets.push("skills");
  const order = ["protocol", "version", "core", "name", "title", "description", "license", "replaces", "requires", "kind", "needs", "uses", "web_search", "group", "sample", "connections", "secrets", "settings", "signins", "setup_flows", "events", "calls", "migrations", "worker", "services", "agents", "routines", "prompts", "default_grants", "labels", "points", "contributes", "pages", "subscribes", "checks", "journeys", "apps", "provides"];
  const base: Obj = { protocol: 2, version: "1.0.0", core: `^${MODULE_API}`, ...pick(L, ["name", "title", "description", "license", "replaces"]) };
  const requires = mapRequires(L, f);
  if (requires.length) base.requires = requires;
  base.title ??= L.name;
  const merged = { ...base, ...mapped };
  const manifest: Obj = Object.fromEntries(order.filter((k) => merged[k] !== undefined).map((k) => [k, merged[k]]));
  return { manifest, findings: f.all, assets: [...new Set(assets)] };
}

function writesToSends(L: Obj, conns: Obj, f: Findings): void {
  for (const [kind, w] of entries(L.writes)) {
    if (!isObj(w)) continue;
    f.closed(["writes", kind], w, new Set(["args", "floor", "filed_by", "tools", "card", "binds", "filer", "stale", "signs"]));
    const signs = str(w.signs);
    if (signs === undefined) continue;
    const tools = strs(w.tools);
    if (!tools.length) f.note(["writes", kind, "signs"], `write kind ${kind} signs ${signs} but lists no tool`, `declare sends.<tool>: { signs: ${signs} } on the worker tool that does this write`);
    for (const t of tools) {
      const home = Object.values(conns).find((c) => isObj(c) && isObj(c.tools) && [...strs(c.tools.write), ...strs(c.tools.destructive)].includes(t));
      if (isObj(home) && isObj(home.sends) && home.sends[t] === undefined) home.sends[t] = { signs };
    }
  }
}

function attestToSummon(L: Obj, conns: Obj, f: Findings): void {
  const requests = isObj(L.roles) ? strs(L.roles.requests) : [];
  if (!requests.includes("kernel.attest-owner") || !isObj(L.summon)) return;
  const target = str(L.summon.connection);
  const conn = target === undefined ? undefined : conns[optional(target)];
  if (isObj(conn)) conn.attests = true;
  else f.note(["summon"], "kernel.attest-owner marks the connection that attests the owner, and summon names none the module declares", "set attests: true on that connection");
}

function setupNote(L: Obj, f: Findings): void {
  if (str(L.setup) !== undefined) f.note(["setup"], "the owner-facing setup text has no manifest key", "the sign-in's missing text and the Board page's frame (phase 5) carry the guidance");
}

function completeSends(conns: Obj, f: Findings): void {
  for (const [name, c] of Object.entries(conns)) {
    if (!isObj(c) || !isObj(c.tools) || !isObj(c.sends)) continue;
    for (const t of [...strs(c.tools.write), ...strs(c.tools.destructive)]) {
      if (c.sends[t] !== undefined) continue;
      c.sends[t] = { none: todo(`decide whether ${t} carries the agent's signature: { signs: <text field> }, or { none: <why it sends no message> }`) };
    }
    for (const t of Object.keys(c.sends)) if (DESTRUCTIVE_NAME.test(t) && !strs(c.tools.destructive).includes(t)) f.note(["connections", name, "sends", t], `${t} looks destructive`, "tag it under tools.destructive");
  }
}

function callsAs(L: Obj, mapped: Obj, f: Findings): void {
  const agents = Object.keys(isObj(L.agents) ? L.agents : {});
  const calls = isObj(mapped.calls) ? mapped.calls : {};
  if (calls.as !== undefined) return;
  const as = agents.length === 1 ? agents[0] : undefined;
  if (as !== undefined) mapped.calls = { as, ...calls };
  else {
    mapped.calls = { as: todo(`name the agent key whose grants authorize this module's own calls`), ...calls };
  }
}

function eventKinds(conns: Obj, out: Obj): void {
  const kinds = [...new Set(Object.values(conns).flatMap((c) => (isObj(c) && isObj(c.events) ? strs(c.events.kinds) : [])))];
  if (kinds.length) out.events = { kinds };
}

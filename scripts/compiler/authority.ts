// The authority diff: what a module change hands out that it did not before, read from its manifest and code diff, never its description. Every change goes to the AI reviewer (blocks only malice); new authority is marked `owner`, and from foreign code (marketplace, fork) `ownerOnly`: the owner decides it after the reviewer (kernel/src/apply-tier.ts).
// Lines are built from code-chosen words and ids cleaned to [\w.:@/-], never manifest prose: they show on the owner's card and in the apply log.
import { ownSecrets } from "./services.ts";
import { forksOf, marketplacesOf, OFFICIAL, OFFICIAL_URL, pinsOf } from "./sources.ts";
import { heir } from "../../kernel/src/successor.ts";

type Dict = Record<string, unknown>;
type ModuleDef = Dict;
/** `ownerOnly`: new authority from foreign code (a marketplace's module, a fork), which the owner decides after the reviewer. */
export type Change = { what: string; owner: boolean; ownerOnly?: true };
/** `official`: read from the product's own modules/ (marketplace and fork lines never are). */
export type ModuleDiff = { module: string; changes: Change[]; code: boolean; official?: true };
/** `origin`: where a third-party module comes from on each side, for the card. `official`: read from the product's modules/ at the pinned commit (sources.ts officialSides), so CI, the reviewer and its eval passed it; absent is not official. */
export type ModuleInput = { base?: ModuleDef; head?: ModuleDef; codeChanged: boolean; textChanged?: boolean; replacing?: { name: string; def?: ModuleDef }[]; origin?: { base?: string; head?: string }; conns?: Dict; caps?: Dict; official?: boolean };

const isMap = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const map = (v: unknown): Dict => (isMap(v) ? v : {});
const list = (v: unknown): unknown[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
const eq = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const keys = (...ds: unknown[]) => [...new Set(ds.flatMap((d) => Object.keys(map(d))))];
/** Own keys only: a manifest name like `constructor` must never match what every object inherits. */
const has = (o: object, k: string) => Object.hasOwn(o, k);
const getOwn = <T>(o: Record<string, T>, k: string): T | undefined => (has(o, k) ? o[k] : undefined);
/** A module's `jobcaps:` entry as a job gets it: `tools: read` expanded to the connection's read tools (not `named`), plus connection and whether it reads a secret. Undefined when unreadable (an older product's shape): the diff then falls back to ids. */
const jobcapTools = (def: ModuleDef, j: Dict): { connection: string; tools: string[]; secret: boolean } | undefined => {
  if (j.connection == null) return undefined;
  const tools = map(map(getOwn(map(def.connections), String(j.connection))).tools);
  const expanded = j.tools === "read" ? list(tools.read).filter((t) => !list(tools.named).includes(t)) : list(j.tools);
  return { connection: String(j.connection), tools: expanded.map(String), secret: j.read_secret != null };
};

/** How a job capability an agent already holds widened between sides, as a card line (tools, connection, or a `read_secret` newly putting a credential behind it); a new secret read is the owner's, the rest the reviewer's. */
const jobcapWidening = (caps: Dict, cap: string): { secret: boolean; what: string } | undefined => {
  const [before, after] = [map(getOwn(map(caps[cap]), "base")), map(getOwn(map(caps[cap]), "head"))];
  if (!after.connection) return undefined;
  const had = list(before.tools).map(String);
  const gained = list(after.tools).map(String).filter((t) => !had.includes(t));
  const retarget = before.connection != null && before.connection !== after.connection;
  const secretOpened = after.secret === true && before.secret !== true;
  if (!gained.length && !retarget && !secretOpened) return undefined;
  const secret = after.secret === true;
  const parts = [
    retarget ? `moves from ${id(before.connection)} to ${id(after.connection)}` : "",
    gained.length ? `now reads ${gained.map(id).join(", ")}` : "",
    secretOpened ? "and now carries its read secret" : "",
  ].filter(Boolean);
  return { secret, what: `job capability ${id(cap)} ${parts.join(" ")}` };
};

export const id = (v: unknown) => String(v).replace(/[^\w.:@/~-]/g, "_").slice(0, 80) || "_";
/** A selector's `resource` resolved against settings (`{ setting, path }`), as compile stores it: `"*"`, a list of lower-cased names, or (an unresolvable setting) an empty list. The compiler's one resolution, so the authority diff compares what a run will actually read. */
export function resolveResource(r: unknown, s: Dict): string[] | "*" | undefined {
  if (r === "*") return "*";
  if (typeof r === "string" && r) return [r.toLowerCase()];
  if (Array.isArray(r) && r.every((x) => typeof x === "string" && x)) return [...new Set(r.map((x) => String(x).toLowerCase()))];
  if (r && typeof r === "object" && !Array.isArray(r) && typeof (r as Dict).setting === "string") {
    let vals: unknown[] = [s[(r as Dict).setting as string]];
    for (const seg of String((r as Dict).path ?? "").split(".").filter(Boolean)) {
      const [, field, many] = /^([^[\]]*)(\[\])?$/.exec(seg) ?? [""];
      vals = vals.map((v) => (field && v && typeof v === "object" ? (v as Dict)[field] : v));
      if (many) vals = vals.flatMap((v) => (Array.isArray(v) ? v : v == null ? [] : [v]));
    }
    return [...new Set(vals.flatMap((v) => (Array.isArray(v) ? v : [v])).filter((v): v is string => typeof v === "string" && !!v).map((v) => v.toLowerCase()))];
  }
  return undefined;
}

const added = (b: unknown, h: unknown) => list(h).map((x) => (isMap(x) ? x.name ?? x.id : x)).filter((x) => !list(b).map((y) => (isMap(y) ? y.name ?? y.id : y)).includes(x));

/** Top-level keys that never hand out authority by themselves (their contents are checked where they can). */
const PLAIN = new Set(["stages", "journeys", "name", "version", "title", "description", "license", "publisher", "homepage", "kernel", "requires", "provides", "conflicts", "replaces", "data_version", "labels", "company", "departments", "setup", "apps", "events", "checks", "points", "contributes", "prompts", "skills", "jobcaps", "kind", "needs", "sample", "group"]);
const CHECKED = new Set(["facts", "writes", "privileged", "secrets", "generated_secrets", "optional_secrets", "roles", "default_grants", "connections", "services", "agents", "providers", "isolation", "routines", "board_env", "workspaces", "codehost", "check_jobs", "settings", "validate", "subscribes", "calls", "summon", "uses", "web_search"]);
/** Every top-level module.yaml key the kernel knows; any other is a compile error (module.yaml is strict). */
export const MANIFEST_KEYS = new Set([...PLAIN, ...CHECKED]);
/** Agent fields that hand out nothing (model/engine choice, scheduling, presentation, skills and prompts text). Others are new authority. */
const AGENT_PLAIN = new Set(["department", "adapter", "max_parallel", "model", "models", "reasoning_effort", "timeout_sec", "heartbeat", "persona", "graded", "brief", "engine", "dispatch", "computer", "image", "web_search", "delegate_to", "builder", "description", "name", "title", "skills", "engines"]);
/** Service fields that change what runs or how much, not what it may reach (the code diff and the panel judge those). */
const SERVICE_PLAIN = new Set(["image", "build", "command", "entrypoint", "env", "secrets", "port", "healthcheck", "cpus", "memory", "pids", "tmp", "on_demand", "when"]);
/** What each kernel role a module requests opens (kinds.ts KERNEL_ROLES, backplane.ts), as its line on the card says. */
const KERNEL_ROLE_GRANTS: Record<string, string> = {
  "kernel.apply": "files instance applies",
  "kernel.attest-owner": "says which of its connection's messages the owner wrote: the owner's `cc <teammate>` there summons that teammate, and the teammate replies in that chat as the owner",
  "kernel.checks": "runs check jobs",
  "kernel.cp-read": "reads the control plane as the owner",
  "kernel.events": "sends the events of its connections to subscribed routines, and reads their batches for their runs",
  "kernel.facts": "records flow facts of the types it declares",
  "kernel.flow-read": "reads the fleet's flow timelines and metrics",
  "kernel.grader": "mints grader tokens for finished tasks",
  "kernel.jobs": "runs agents' jobs",
  "kernel.lane": "writes fast-lane turns to an agent's chat",
  "kernel.memory": "writes the calling agent's own memory, for its memory tools",
  "kernel.notify": "takes and sends the owner's messages",
  "kernel.owner-notice": "messages the owner",
  "kernel.routing": "files team routing changes (members' repos, routing weights) as reviewed applies, for its routing-tuner agents",
  "kernel.settings": "files its agents' changes to the settings its module names them writers of, as reviewed applies",
  "kernel.tasks": "files and closes tasks",
  "kernel.wake": "schedules wakes",
  "kernel.work-read": "reads the kernel's jobs and records",
  // Agent-held: the module's agents that list the role hold it.
  "kernel.session": "its session agent's writes run at once (Tier 0), the code's refusals and the owner's veto kept",
  "kernel.platform-engineer": "its agent makes fleet and product changes: settings changes, access proposals and Dependabot PRs are filed to it, and the tasks it files run on the product line",
  "kernel.architect": "the tasks its agent files may run on the product line",
  "kernel.fleet-admin": "its agent uses the board's fleet tools and relays the owner's words (the chief of staff: never paused, never passed to by an agent)",
  "kernel.fleet-audit": "its agent reads any agent's evidence and keeps a review log",
  "kernel.fleet-settle": "its agent settles stuck work on any agent-made task, answers the questions the kernel routes to it and files fleet operations",
  "kernel.fleet-read": "its agent reads the board's fleet status and the detector's incidents",
  "kernel.routing-tuner": "its agent reads team routing and proposes one routing change a day as a reviewed apply",
  "kernel.librarian": "its agent reads every handbook and every agent's memory, and decides proposed identity links",
  "kernel.repo-checkout": "its agent places a commit of an agents-org repo in its computer",
  "kernel.app-tester": "its agent signs in as the test user on its own open task (read-only, or app_page_canary's one submission)",
  "kernel.board-writer": "its agent moves board tasks and makes tasks recurring",
  "kernel.ops-key": "ops-mcp acts in Paperclip as its agent",
  "kernel.security-fixes": "its agent's work pushes and opens PRs only on the fleet's own repos and those the owner set to take security PRs",
  "kernel.researcher": "its agent gets read and reviewed-write access to each connection the owner adds from the form, unless he changes it",
};
const ISOLATION_RANK: Record<string, number> = { untrusted: 0, "code-exec": 1, trusted: 2 };

const settingWriters = (def: Dict) => Object.entries(map(def.settings)).flatMap(([k, d]) => (isMap(d) && d.writers != null ? [[k, list(d.writers).map(String)] as [string, string[]]] : []));

/** A grant is wider when it newly reaches tools: a new connection, read → write or a list, new names, or write → a list naming a tool outside the tags (fail closed when tags are unknown). */
function widerGrant(was: unknown, now: unknown, tags?: Dict): boolean {
  if (eq(was, now)) return false;
  if (was == null) return true;
  if (now === "read") return false;
  if (was === "write") return Array.isArray(now) && (!tags || now.some((t) => ![...list(tags.read), ...list(tags.write)].includes(t)));
  if (Array.isArray(was) && Array.isArray(now)) return now.some((t) => !was.includes(t));
  return true;
}

/** Tools a connection grant reaches that are tagged write or destructive (fail closed: unknown tags count as writes). */
function writesOf(grant: unknown, tags: Dict | undefined): string[] {
  if (grant === "read") return [];
  if (grant === "write") return ["write"];
  if (!Array.isArray(grant)) return grant == null ? [] : [String(grant)];
  if (!tags) return grant.map(String);
  const w = [...list(tags.write), ...list(tags.destructive)];
  return grant.filter((t) => w.includes(t)).map(String);
}

/** A's def with the ids A declares under its own prefix (`a.x`, `a-x`, `a_x`) renamed into B's namespace (spec A24) through an explicit map, so equal authority shows as no change; two ids landing on one name, or on another A id, are ambiguous and refused. */
export function renamed(def: ModuleDef, from: string, to: string): ModuleDef {
  const s = map(def.secrets), roles = map(def.roles);
  const declared = new Set([...keys(def.connections), ...ownSecrets(def), ...keys(def.writes), ...list(roles.declares).map((r) => String(isMap(r) ? r.id : r)), ...list(def.jobcaps).map((j) => String(map(j).id))]);
  const prefixes = [[from, to], [from.replace(/-/g, "_"), to.replace(/-/g, "_")]] as const;
  const m = new Map<string, string>();
  for (const x of declared) {
    const p = prefixes.find(([a]) => x === a || (x.startsWith(a) && /[._-]/.test(x[a.length] ?? "")));
    if (p) m.set(x, p[1] + x.slice(p[0].length));
  }
  const seen = new Map<string, string>();
  for (const [k, v] of m) {
    if (seen.has(v) || (declared.has(v) && !m.has(v))) throw new Error(`replacing ${from} with ${to}: ${k} and ${seen.get(v) ?? v} would both be ${v}`);
    seen.set(v, k);
  }
  const r = (x: unknown) => { const t = String(x); const opt = t.endsWith("?") ? "?" : ""; return (m.get(opt ? t.slice(0, -1) : t) ?? t.slice(0, t.length - opt.length)) + opt; };
  const once = <T>(pairs: [string, T][], where: string): [string, T][] => {
    const got = new Set<string>();
    for (const [k] of pairs) {
      if (got.has(k)) throw new Error(`replacing ${from} with ${to}: two entries of ${where} would both be ${k}`);
      got.add(k);
    }
    return pairs;
  };
  const rk = (o: unknown, where: string) => Object.fromEntries(once(Object.entries(map(o)).map(([k, v]) => [r(k), v]), where));
  const rl = (l: unknown[], where: string) => once(l.map((x) => [r(x), x] as [string, unknown]), where).map(([k]) => k);
  const out: Dict = structuredClone(def);
  if (isMap(def.connections)) out.connections = Object.fromEntries(once(Object.entries(def.connections).map(([k, c]) => [r(k), isMap(c) && c.auth != null ? { ...c, auth: r(c.auth) } : c]), "connections"));
  if (isMap(def.writes)) out.writes = rk(def.writes, "writes");
  for (const k of ["generated_secrets", "optional_secrets"]) if (Array.isArray(def[k])) out[k] = (def[k] as unknown[]).map(r);
  if (isMap(def.secrets)) out.secrets = { ...s, ...(Array.isArray(s.generated) ? { generated: s.generated.map(r) } : {}), ...(Array.isArray(s.provided) ? { provided: s.provided.map((p) => (isMap(p) ? { ...p, name: r(p.name) } : r(p))) } : {}) };
  if (isMap(def.roles)) out.roles = { ...roles, ...(Array.isArray(roles.declares) ? { declares: roles.declares.map((d) => (isMap(d) ? { ...d, id: r(d.id) } : r(d))) } : {}), ...(Array.isArray(roles.requests) ? { requests: roles.requests.map(r) } : {}) };
  if (Array.isArray(def.jobcaps)) out.jobcaps = def.jobcaps.map((j) => (isMap(j) ? { ...j, id: r(j.id), ...(j.connection != null ? { connection: r(j.connection) } : {}), ...(j.read_secret != null ? { read_secret: r(j.read_secret) } : {}) } : j));
  if (isMap(def.agents)) out.agents = Object.fromEntries(Object.entries(def.agents).map(([k, a]) => [k, isMap(a) ? { ...a, ...(isMap(a.connections) ? { connections: rk(a.connections, `agent ${k} connections`) } : {}), ...(Array.isArray(a.roles) ? { roles: rl(a.roles, `agent ${k} roles`) } : {}), ...(Array.isArray(a.jobcaps) ? { jobcaps: rl(a.jobcaps, `agent ${k} jobcaps`) } : {}) } : a]));
  const sv = map(def.services);
  if (isMap(sv.grants)) out.services = { ...sv, grants: rk(sv.grants, "services.grants") };
  return out;
}

const KEYED = new Set(["connections", "writes", "settings", "agents", "providers", "facts", "services.run", "services.grants"]);
const NESTED = new Set(["secrets", "roles", "services"]);

/** B's base joined with A's def (renamed into B's namespace), for a replace: what either had is not new in `head`. Lists join as sets; an entry or value both define and that differs counts as had only when B's head equals one of the two whole, else `conflict` names it (the owner's) and B's is kept. PLAIN keys stay B's. */
function join(b: Dict, a: Dict, h: Dict, conflict: (where: string) => void, path = ""): Dict {
  const out: Dict = { ...b };
  const pick = (bv: unknown, av: unknown, hv: unknown, where: string) => (eq(hv, bv) ? bv : eq(hv, av) ? av : (conflict(where), bv));
  for (const k of Object.keys(a)) {
    const p = path ? `${path}.${k}` : k;
    if (!has(b, k)) out[k] = a[k];
    else if (eq(b[k], a[k])) continue;
    else if (Array.isArray(b[k]) && Array.isArray(a[k])) out[k] = [...(b[k] as unknown[]), ...(a[k] as unknown[]).filter((x) => !(b[k] as unknown[]).some((y) => eq(x, y)))];
    else if (!path && PLAIN.has(k)) continue;
    else if (NESTED.has(p) && isMap(b[k]) && isMap(a[k])) out[k] = join(b[k], a[k], map(getOwn(h, k)), conflict, p);
    else if (KEYED.has(p) && isMap(b[k]) && isMap(a[k])) {
      const [be, ae, he] = [b[k] as Dict, a[k] as Dict, map(getOwn(h, k))];
      out[k] = { ...be, ...Object.fromEntries(Object.keys(ae).map((e) => [e, has(be, e) ? pick(be[e], ae[e], getOwn(he, e), `${p} ${e}`) : ae[e]])) };
    } else out[k] = pick(b[k], a[k], getOwn(h, k), p);
  }
  return out;
}

/** What `head` hands out that `base` did not (`base` undefined: install; `head` undefined: remove). `replacing`: B takes each A's place; with A's def (moduleInputs) B is diffed against its base joined with A's renamed def (join), so moved authority isn't new; without it the claim is the owner's. */
export function authorityDiff(name: string, base: ModuleDef | undefined, head: ModuleDef | undefined, codeChanged: boolean, replacing: { name: string; def?: ModuleDef }[] = [], origin: { base?: string; head?: string } = {}, conns: Dict = {}, official = false, caps: Dict = {}): ModuleDiff {
  const changes: Change[] = [];
  // Foreign code: a module from a marketplace or a fork (only those carry an origin). A local module's is the instance's own git.
  const foreign = !official && Boolean(origin.base || origin.head);
  const owner = (what: string) => changes.push({ what, owner: true, ...(foreign ? { ownerOnly: true as const } : {}) });
  const review = (what: string) => changes.push({ what, owner: false });
  if (head) {
    for (const r of replacing) {
      if (!r.def) {
        owner(`replaces ${id(r.name)}, but is not its one official successor: nothing it had carries over`);
        continue;
      }
      base = join(base ?? {}, renamed(r.def, r.name, name), head, (w) => owner(`${w}: ${id(name)} and ${id(r.name)} both had it, and it is neither one now`));
      review(`replaces ${id(r.name)}`);
    }
  }
  if (!head) {
    const enforces = [list(base?.checks).length && "a check", map(map(base?.providers)).reviewer && "a reviewer", map(map(base?.providers)).executor && "an executor"].filter(Boolean);
    if (enforces.length) owner(`removed, and it declares ${enforces.join(", ")}`);
    else review("removed");
    return { module: name, changes, code: false, ...(official ? { official: true as const } : {}) };
  }
  const b = base ?? {};
  // Code from off the official repository's main (sources.ts onOfficialMain: "unreviewed") is the owner's, as a fork is.
  const from = origin.head && /, unreviewed:/.test(origin.head) ? owner : review;
  if (!base) from(`installed${origin.head ? ` from ${origin.head}` : ""}`);
  else if (origin.head && origin.head !== origin.base) from(`now from ${origin.head}`);
  // Enforcement it drops (a check, reviewer or executor provider) is authority too, the owner's; a check moved to observe mode (gates.ts) counts as dropped.
  const checkIds = (x: Dict) => list(x.checks).filter((c) => !(isMap(c) && c.mode === "observe")).map((c) => JSON.stringify(isMap(c) ? c.id ?? c : c));
  const gone = checkIds(b).filter((c) => !checkIds(head).includes(c));
  if (gone.length) owner(`drops ${gone.length} check${gone.length === 1 ? "" : "s"}`);
  // A validate hook is sent the values of the settings and secrets the owner saves for the module: a new or changed one is the owner's.
  if (head.validate != null && !eq(b.validate, head.validate)) owner(`validate hook ${id(String(map(head.validate).post ?? ""))}: receives the module's pasted secrets and settings`);
  for (const k of ["reviewer", "executor"]) if (map(b.providers)[k] && !map(head.providers)[k]) owner(`drops its ${k} provider`);

  for (const k of keys(b, head)) {
    if (PLAIN.has(k) || CHECKED.has(k) || eq(b[k], head[k])) continue;
    owner(`unrecognised key ${id(k)}`);
  }

  // Write kinds: a new kind or a lowered floor is the owner's; other changes to a kind are the reviewer's.
  const [bw, hw] = [map(b.writes), map(head.writes)];
  for (const k of keys(hw)) {
    if (!has(bw, k)) owner(`adds write kind ${id(k)}`);
    else if (Number(map(hw[k]).floor ?? 1) < Number(map(bw[k]).floor ?? 1)) owner(`lowers the floor of write kind ${id(k)}`);
    else if (!eq(bw[k], hw[k])) review(`changes write kind ${id(k)}`);
  }
  for (const p of added(b.privileged, head.privileged)) owner(`adds privileged ${id(p)}`);
  // codehost: typed operations run as the owner's GitHub sign-in; any new or changed grant is the owner's.
  if (head.codehost != null && !eq(b.codehost, head.codehost)) owner("changes its code host grant (codehost: operations on repos as the owner)");
  else if (!eq(b.codehost, head.codehost)) review("drops its code host grant");
  // check_jobs (kernel/src/checkjobs.ts) run credential-free and decide a receipt the code host lands on: new or changed is the owner's.
  if (head.check_jobs != null && !eq(b.check_jobs, head.check_jobs)) owner("changes its check job recipes (check_jobs: what a signed receipt means)");
  else if (!eq(b.check_jobs, head.check_jobs)) review("drops its check job recipes");
  for (const p of added(head.privileged, b.privileged)) owner(`drops privileged ${id(p)}`);
  // subscribes (kernel/src/events.ts): outside text from those resources; new or widened is the reviewer's.
  if (head.subscribes != null && !eq(b.subscribes, head.subscribes)) review("changes what it reads of the event log (subscribes: connection, resource, kind and the other selector keys)");
  // calls: a tool it gains is standing authority for its code, like an agent's grant: the owner's.
  const calls = (x: Dict) => Object.entries(map(x.calls)).flatMap(([c, t]) => list(t).map((tool) => `${c.replace(/\?$/, "")}.${tool}`));
  for (const t of calls(head).filter((t) => !calls(b).includes(t))) owner(`grants its code the tool ${id(t)} (calls:)`);
  // summon (kernel/src/summon.ts): the kernel posts teammates' replies as the owner (role kernel.attest-owner); new or changed is the reviewer's.
  if (head.summon != null && !eq(b.summon, head.summon)) review("changes its summon contract (summon: where summoned teammates read and reply as the owner)");

  // A source writer (warehouse.sources) gets its schema's warehouse login and network (compiler/warehouse.ts), and with `extensions` the public schema: new, retargeted or newly extended is the owner's.
  const sourceWriters = (x: Dict) => new Map(list(map(x.contributes)["warehouse.sources"]).filter(isMap).map((s) => [String(s.schema), `${id(s.writer)}${s.extensions === true ? "+" : ""}`]));
  const bsw = sourceWriters(b);
  for (const [schema, w] of sourceWriters(head)) if (bsw.get(schema) !== w && bsw.get(schema) !== `${w}+`) owner(`service ${w.replace(/\+$/, "")} writes warehouse schema ${id(schema)} (its login and the warehouse's network${w.endsWith("+") ? ", and the extensions in schema public" : ""})`);
  // Secrets: every name it may mount (generated, optional, provided, connection service keys, jobcap read secrets).
  for (const s of ownSecrets(head).filter((x) => !ownSecrets(b).includes(x))) owner(`adds secret ${id(s)}`);
  if (map(head.secrets).state === true && map(b.secrets).state !== true) owner("gets its own vault dir read-write (secrets.state)");

  const [br, hr] = [map(b.roles), map(head.roles)];
  for (const r of added(br.declares, hr.declares)) owner(`declares role ${id(r)}`);
  for (const r of added(br.requests, hr.requests)) owner(`requests role ${id(r)}${getOwn(KERNEL_ROLE_GRANTS, String(r)) ? ` (${getOwn(KERNEL_ROLE_GRANTS, String(r))}${r === "kernel.settings" ? `: ${settingWriters(head).map(([k, w]) => `${id(k)} by ${w.map(id).join(", ")}`).join("; ") || "none yet"}` : ""})` : ""}`);
  // A setting's writers (kernel.settings): a role added is the owner's; the rest of a setting hands out nothing.
  const was = new Map(settingWriters(b));
  for (const [k, w] of settingWriters(head)) {
    const more = w.filter((r) => !(was.get(k) ?? []).includes(r));
    if (more.length) owner(`lets roles ${more.map(id).join(", ")} write setting ${id(k)}`);
  }
  // Each fact type it may record (POST /v1/facts) is a claim on the shared log Flow's views and deploy checks read: the reviewer's.
  const [bf, hf] = [map(b.facts), map(head.facts)];
  for (const t of keys(hf).filter((t) => !has(bf, t))) review(`declares fact ${id(t)}`);
  if (keys(hf).every((t) => has(bf, t)) && !eq(bf, hf)) review("changes its fact declarations");
  // A default grant hands its tools to every agent its tests match: any change to them is the owner's.
  if (!eq(b.default_grants ?? [], head.default_grants ?? [])) owner("changes its default grants (tools every matching agent gets)");
  // A recipe's `uses` (kind: recipe): the tools its run may call, as the agent it runs as holds them. Reaching a new tool is the owner's.
  const [bu, hu] = [map(b.uses), map(head.uses)];
  for (const c of keys(hu)) if (widerGrant(getOwn(bu, c), hu[c])) owner(`its run uses ${id(c)}: ${Array.isArray(hu[c]) ? list(hu[c]).map(id).join(", ") : id(hu[c])}`);
  // A recipe's event read (a routine's `event:`): outside text its run reads from the log: a changed selector on an installed recipe is the owner's, a first install shows it as a plain line (its read tools are `uses`, owner's above).
  // Each side resolves against its own setting defaults (`resolveResource`); a settings-driven resource only the instance can
  // resolve keeps its declaration, so switching to another setting is a change even without a default.
  const resolved = (r: unknown, def: Dict): Dict | undefined => {
    const ev = map(r).event;
    if (!isMap(ev) || ev.connection == null) return undefined;
    const own: Dict = Object.fromEntries(Object.entries(map(def.settings)).flatMap(([k, d]) => (isMap(d) && "default" in d ? [[k, d.default]] : [])));
    const res = resolveResource(ev.resource, own);
    // A settings-driven resource keeps its `{ setting, path }` beside the resolved values: a switch to another setting (even
    // one with the same default, or the instance's own value) is a change, and the card names the values it resolves to.
    const res2 = res === "*" ? {} : { resolved: res };
    return { ...ev, resource: isMap(ev.resource) ? { setting: ev.resource.setting, path: ev.resource.path ?? null, ...res2 } : res };
  };
  if (head.kind === "recipe") for (const [k, r] of Object.entries(map(head.routines))) {
    const ev = resolved(r, head);
    if (ev && !eq(ev, resolved(getOwn(map(b.routines), k), b))) {
      const where = isMap(ev.resource) ? ` of the resources ${id(ev.resource.setting)} names${list(ev.resource.resolved).length ? ` (${list(ev.resource.resolved).map(id).join(", ")})` : ""}` : !list(ev.resource).length || ev.resource === "*" ? "" : ` of ${list(ev.resource).map(id).join(", ")}`;
      (base ? owner : review)(`its run reads new ${id(ev.connection)} ${list(ev.kind).map(id).join(" or ") || "event"} events${where}${ev.history === true ? ", a first install starting from the oldest the log kept," : ""} since its last run${Object.keys(ev).some((x) => !["connection", "resource", "kind", "history"].includes(x)) ? ", filtered" : ""}`);
    }
  }
  // A recipe's run searching the web (web_search: true): what it searches can leave the instance, so turning it on is the owner's.
  if (head.web_search === true && b.web_search !== true) owner("its run searches the web");

  const [bc, hc] = [map(b.connections), map(head.connections)];
  for (const c of keys(hc)) {
    const [was, now] = [map(getOwn(bc, c)), map(hc[c])];
    if (!has(bc, c)) review(`adds connection ${id(c)}`);
    const tools = (x: Dict, ...tags: string[]) => tags.flatMap((t) => list(map(x.tools)[t]).map(String));
    for (const t of tools(now, "write", "destructive").filter((t) => !tools(was, "write", "destructive").includes(t))) owner(`connection ${id(c)}: adds write tool ${id(t)}`);
    for (const t of tools(now, "read").filter((t) => !tools(was, "read", "write", "destructive").includes(t))) review(`connection ${id(c)}: adds read tool ${id(t)}`);
    for (const t of tools(now, "unreviewed").filter((t) => !tools(was, "unreviewed").includes(t))) owner(`connection ${id(c)}: ${id(t)} skips the AI reviewer`);
    // A retag widens every grant naming its tag (a write tool tagged read reaches `read` grants): any tag change of an existing tool is the owner's.
    const tagOf = (x: Dict, t: string) => ["destructive", "write", "read"].find((g) => tools(x, g).includes(t));
    for (const t of tools(was, "read", "write", "destructive")) {
      const [from, to] = [tagOf(was, t), tagOf(now, t)];
      if (to && from !== to) owner(`connection ${id(c)}: retags ${id(t)} from ${from} to ${to}`);
    }
    // An upstream (compiler/upstream.ts) is served by the connector, which calls its address with the module's key or sign-in: new authority; where it points is a review.
    const host = (u: unknown) => { const url = map(u).url; return typeof url === "string" && URL.canParse(url) ? new URL(url).host : String(url ?? ""); };
    if (now.upstream != null && was.upstream == null) owner(`connection ${id(c)}: serves a remote MCP connection at ${id(host(now.upstream))} (the connector calls it with the module's key or sign-in)`);
    else if (now.upstream != null && host(now.upstream) !== host(was.upstream)) review(`connection ${id(c)}: its upstream moves to ${id(host(now.upstream))}`);
    if (now.returns === "trusted" && was.returns !== "trusted") owner(`connection ${id(c)}: returns trusted (no fencing)`);
    if (now.model_as_caller === true && was.model_as_caller !== true) owner(`connection ${id(c)}: model_as_caller`);
    if (has(bc, c) && keys(was, now).some((f) => !["tools", "returns", "model_as_caller", "guide", "setup", "health_probes", "events"].includes(f) && !eq(was[f], now[f]))) review(`connection ${id(c)}: changes its endpoint or settings`);
  }

  // Services: what they may reach (network, mounts, user, a published port, another module's network) is the owner's.
  const [bs, hs] = [map(b.services), map(head.services)];
  const [brun, hrun] = [map(bs.run), map(hs.run)];
  for (const s of keys(hrun)) {
    const [was, now] = [map(getOwn(brun, s)), map(hrun[s])];
    const at = `service ${id(s)}`;
    if (!has(brun, s)) review(`adds ${at}`);
    if (now.user === "image" && was.user !== "image") owner(`${at}: runs as the image's user`);
    if (now.read_only === false && was.read_only !== false) owner(`${at}: writable root filesystem`);
    if (now.egress === true && was.egress !== true) owner(`${at}: outbound network`);
    if (now.ui_port != null && !eq(now.ui_port, was.ui_port)) owner(`${at}: publishes ui_port ${id(now.ui_port)}`);
    if (now.state != null && !eq(now.state, was.state)) owner(`${at}: mounts its vault dir`);
    for (const j of added(was.join, now.join)) owner(`${at}: joins ${id(j)}'s network`);
    for (const l of added(was.links, now.links)) owner(`${at}: links ${id(l)}`);
    for (const m of added(was.host_mounts, now.host_mounts)) owner(`${at}: host mount ${id(String(m).split(":")[0])}`);
    // Job workspaces (need privileged git-credential) are the owner's; its own points file (config/points/<module>.json, read-only) the reviewer's.
    if (now.workspaces != null && !eq(now.workspaces, was.workspaces)) owner(`${at}: job workspaces read-only`);
    if (now.points != null && !eq(now.points, was.points)) review(`${at}: reads its points file`);
    for (const d of added(was.data, now.data)) (String(d).endsWith(":ro") ? review : owner)(`${at}: data ${id(String(d).split(":")[0])}${String(d).endsWith(":ro") ? " read-only" : " read-write"}`);
    for (const f of keys(was, now)) {
      if (eq(was[f], now[f]) || SERVICE_PLAIN.has(f) || ["user", "read_only", "egress", "ui_port", "state", "join", "links", "host_mounts", "data", "workspaces", "points"].includes(f)) continue;
      owner(`${at}: unrecognised field ${id(f)}`);
    }
    if (has(brun, s) && keys(was, now).some((f) => SERVICE_PLAIN.has(f) && !eq(was[f], now[f]))) review(`${at}: changes its image, command, env or limits`);
  }
  if (hs.data === true && bs.data !== true) review("gets a data dir");
  const [bg, hg] = [map(bs.grants), map(hs.grants)];
  for (const c of keys(hg)) if (widerGrant(getOwn(bg, c), hg[c])) owner(`services.grants: writes or reads more of ${id(c)}`);
  const share = (x: Dict) => list(map(x.workspaces).share_with).concat(list(map(map(x.services).workspaces).share_with));
  for (const m of added(share(b), share(head))) owner(`shares its workspace with ${id(m)}`);
  for (const k of keys(hs).filter((k) => !["run", "data", "grants", "workspaces"].includes(k) && !eq(bs[k], hs[k]))) owner(`services: unrecognised key ${id(k)}`);

  if (!eq(b.board_env, head.board_env)) owner("changes the board's environment (board_env)");
  // Isolation: an install is measured from the most restrictive level; agents and apps inherit the module's unless they set their own.
  const iso = (x: unknown) => getOwn(ISOLATION_RANK, String(x ?? "trusted")) ?? 3;
  const floor = base ? b.isolation : "untrusted";
  if (iso(head.isolation) > iso(floor)) owner(`isolation ${id(head.isolation ?? "trusted")}`);
  const apps = (x: Dict) => new Map(list(x.apps).map((a) => [String(map(a).name), map(a)]));
  const [bap, hap] = [apps(b), apps(head)];
  for (const [n, a] of hap) {
    const was = bap.get(n);
    if (iso(a.isolation ?? head.isolation) > iso(was ? was.isolation ?? b.isolation : base ? head.isolation : "untrusted")) owner(`app ${id(n)}: isolation ${id(a.isolation ?? head.isolation ?? "trusted")}`);
    // What the app's own code and people reach through it: warehouse sources, connection tools as the app, actions its agent runs, read paths agents query.
    const at = `app ${id(n)}`, w = was ?? {};
    const calls = (x: Dict) => Object.entries(map(x.calls)).flatMap(([c, ts]) => list(ts).map((t) => `${c}.${t}`));
    for (const x of added(w.sources, a.sources)) owner(`${at}: reads source ${id(x)}`);
    for (const x of added(calls(w), calls(a))) owner(`${at}: calls ${id(x)} as the app`);
    for (const x of added(w.actions, a.actions)) review(`${at}: action ${id(x)} for its agent`);
    for (const x of added(map(w.api).reads, map(a.api).reads)) review(`${at}: agents read ${id(x)}`);
    // Where its code reaches, marked like an agent's write grant: a database, another network, a container capability; its people's roles like an agent's reads.
    if (a.database != null && a.database !== w.database) owner(`${at}: database ${id(a.database)}`);
    for (const x of added(w.connects, a.connects)) owner(`${at}: connects to ${id(x)}`);
    for (const x of added(w.caps, a.caps)) owner(`${at}: capability ${id(x)}`);
    // Without access.roles every agent sees the app: dropping them opens it; added roles widen it only while it stays restricted.
    const [wr, nr] = [map(w.access).roles, map(a.access).roles];
    if (was && wr != null && nr == null) review(`${at}: visible to every agent`);
    else if (was && wr != null) for (const x of added(wr, nr)) review(`${at}: access role ${id(x)}`);
  }

  const engines = (x: Dict) => new Map(list(map(x.providers).engine).map((e) => [String(map(e).kind), map(e)]));
  const [be, he] = [engines(b), engines(head)];
  for (const [kind, e] of he) {
    const was = be.get(kind) ?? {};
    for (const s of keys(e.secret_env).filter((k) => !has(map(was.secret_env), k))) owner(`engine ${id(kind)}: secret ${id(s)} as env`);
    for (const r of added(was.rw, e.rw)) owner(`engine ${id(kind)}: writes ${id(r)}`);
    if (!be.has(kind)) review(`adds engine ${id(kind)}`);
  }
  const [bpv, hpv] = [map(b.providers), map(head.providers)];
  for (const k of keys(hpv).filter((k) => k !== "engine" && !eq(getOwn(bpv, k), hpv[k]))) review(`${has(bpv, k) ? "changes provider" : "provides"} ${id(k)}`);
  // A channel's transport gets the owner's messages and the channel's token from the kernel: the owner's.
  const [bch, hch] = [map(bpv.channel), map(hpv.channel)];
  if (hch.transport != null && !eq(hch.transport, bch.transport)) owner(`channel: the kernel sends the owner's messages and its token to ${id(hch.transport)}`);

  // Agents: a write/destructive grant, a role, isolation toward trusted, or an unknown field is the owner's. A grant is judged by the highest tag a tool has on either side; another module's connection by its tags on either side (`conns`, moduleInputs); unknown fails closed.
  const tags = (c: string) => {
    const n = c.replace(/\?$/, "");
    const own = isMap(getOwn(bc, n)) || isMap(getOwn(hc, n));
    const [x, y] = own ? [map(map(getOwn(bc, n)).tools), map(map(getOwn(hc, n)).tools)] : [map(map(map(getOwn(conns, n)).base).tools), map(map(map(getOwn(conns, n)).head).tools)];
    const destructive = [...list(x.destructive), ...list(y.destructive)];
    const write = [...list(x.write), ...list(y.write)].filter((t) => !destructive.includes(t));
    return { read: [...list(x.read), ...list(y.read)].filter((t) => !write.includes(t) && !destructive.includes(t)), write, destructive };
  };
  const known = (c: string) => [hc, bc, conns].some((d) => isMap(getOwn(d, c.replace(/\?$/, ""))));
  const [ba, ha] = [map(b.agents), map(head.agents)];
  for (const key of keys(ha)) {
    const [was, now] = [map(getOwn(ba, key)), map(ha[key])];
    const at = `agent ${id(key)}`;
    if (!has(ba, key)) review(`adds ${at}`);
    const [wg, ng] = [map(was.connections), map(now.connections)];
    for (const c of keys(ng)) {
      const t = known(c) ? tags(c) : undefined;
      if (!widerGrant(getOwn(wg, c), ng[c], t)) continue;
      const w = writesOf(ng[c], t).filter((x) => !writesOf(getOwn(wg, c), t).includes(x) && !(getOwn(wg, c) === "write" && x === "write"));
      (w.length ? owner : review)(`${at}: ${w.length ? "write grant on" : "reads"} ${id(c)}${w.length && w[0] !== "write" ? ` (${w.map(id).join(", ")})` : ""}`);
    }
    for (const r of added(was.roles, now.roles)) owner(`${at}: role ${id(r)}`);
    // A job capability it gains is what its jobs may read (jobcaps.json); one reading a secret is the owner's.
    for (const j of added(was.jobcaps, now.jobcaps)) {
      // One this module doesn't declare comes from another module: its secret use isn't visible here, so it is the owner's too.
      const decl = list(head.jobcaps).map(map).find((d) => d.id === String(j).replace(/\?$/, ""));
      const secret = !decl || decl.read_secret != null;
      (secret ? owner : review)(`${at}: job capability ${id(j)}${secret ? " (may read a secret)" : ""}`);
    }
    // A held capability can still widen: the declaring module lets more through and the kernel hands its jobs the new reads under the same id (identity.ts); compare what jobs get on each side.
    const held = (x: Dict) => list(x.jobcaps).map((raw) => String(raw).replace(/\?$/, ""));
    for (const cap of held(was).filter((j) => held(now).includes(j))) {
      const widened = jobcapWidening(caps, cap);
      if (!widened) continue;
      // As above (`!decl`): another module's secret use isn't visible here, so a widening reaching this module's agent is the owner's.
      const decl = list(head.jobcaps).map(map).find((d) => d.id === cap);
      const why = widened.secret ? " (may read a secret)" : decl ? "" : " (declared by another module)";
      (widened.secret || !decl ? owner : review)(`${at}: ${widened.what}${why}`);
    }
    const eff = (a: Dict, m: Dict) => a.isolation ?? m.isolation;
    if (iso(eff(now, head)) > iso(has(ba, key) ? eff(was, b) : base ? head.isolation : "untrusted")) owner(`${at}: isolation ${id(eff(now, head) ?? "trusted")}`);
    // Its profile decides the tools, writes and computer its jobs get (admission.ts): any but check is the owner's.
    const profile = (x: Dict) => String(x.profile ?? "crew");
    if (profile(now) !== profile(was) && profile(now) !== "check") owner(`${at}: profile ${id(profile(now))} (the tools, writes and computer its jobs get)`);
    else if (profile(now) !== profile(was)) review(`${at}: profile check (its jobs get no tools or writes)`);
    for (const f of keys(was, now).filter((f) => !eq(was[f], now[f]) && !AGENT_PLAIN.has(f) && !["connections", "roles", "isolation", "profile", "jobcaps"].includes(f))) owner(`${at}: unrecognised field ${id(f)}`);
  }
  // A declared capability can widen with no agent's list changing (`tools:` grows, or `tools: read` follows a gained read tool): name the other modules' agents so the card says who gains what.
  for (const j of list(head.jobcaps).filter(isMap)) {
    const cap = String(map(j).id);
    const widened = jobcapWidening(caps, cap);
    if (!widened) continue;
    const elsewhere = list(map(getOwn(map(caps[cap]), "head")).holders).map(String).filter((k) => !has(ha, k) && !has(ba, k));
    if (!elsewhere.length) continue;
    (widened.secret ? owner : review)(`agents ${elsewhere.map(id).join(", ")}: ${widened.what}${widened.secret ? " (may read a secret)" : ""}`);
  }
  if (base) for (const k of [...PLAIN].filter((k) => !eq(b[k], head[k]) && k !== "name")) review(`changes ${id(k)}`);
  if (codeChanged) review("code changes");
  if (!changes.length) review("text only");
  return { module: name, changes, code: codeChanged, ...(official ? { official: true as const } : {}) };
}

/** One line per change, as the apply log and the card show it: `<module>: <change> (owner|review)`. */
export const authorityLines = (diffs: ModuleDiff[]) => diffs.flatMap((d) => d.changes.map((c) => `${d.module}: ${c.what} (${c.owner ? "owner" : "review"})`));

/** What a change does to skills, for the reviewer (a shared skill steers every agent that lists it through tools it holds): each changed skill (file under `modules/<m>/skills/<name>/`) with its enabling agents and the files beside SKILL.md (code: anything but SKILL.md and `references/<name>.md`), then each agent's effective list gaining or losing a skill. `before`/`after` are compiled effective lists (agent key → skill ids). */
export function skillLines(a: { files: string[]; before: Record<string, string[]>; after: Record<string, string[]> }): string[] {
  const changed = new Map<string, Set<string>>();
  for (const f of a.files) {
    const m = /^modules\/([a-z0-9][a-z0-9-]*)\/skills\/([a-z0-9][a-z0-9-]*)\/(.+)$/.exec(f);
    if (m) (changed.get(`${m[1]}.${m[2]}`) ?? changed.set(`${m[1]}.${m[2]}`, new Set()).get(`${m[1]}.${m[2]}`)!).add(m[3]!);
  }
  const lines: string[] = [];
  for (const [skill, files] of [...changed].sort(([x], [y]) => x.localeCompare(y))) {
    const by = Object.keys(a.after).filter((k) => a.after[k]!.includes(skill)).sort();
    lines.push(`skill ${skill} changed; enabled by ${by.length ? `agent ${by.join(", ")}` : "no agent"} (review)`);
    const code = [...files].filter((f) => f !== "SKILL.md" && !/^references\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md$/.test(f)).length;
    if (code) lines.push(`skill ${skill} has code: ${code} files besides SKILL.md (review)`);
  }
  for (const k of [...new Set([...Object.keys(a.before), ...Object.keys(a.after)])].sort()) {
    const [was, is] = [a.before[k] ?? [], a.after[k] ?? []];
    for (const s of is.filter((x) => !was.includes(x))) lines.push(`agent ${k} enables skill ${s} (review)`);
    for (const s of was.filter((x) => !is.includes(x))) lines.push(`agent ${k} stops enabling skill ${s}`);
  }
  return lines;
}

export const moduleName = (m: unknown) => String(isMap(m) ? m.id : m).split("@")[0]!;

/** The listed modules' names as these manifests know them: a module folded into another says so (`replaces`), so a listed name no manifest has becomes its replacement and an older instance.yaml runs on a newer product unrewritten. */
export function current(listed: unknown[], defs: Record<string, ModuleDef>): string[] {
  const replacement = (n: string) => Object.keys(defs).find((d) => list(defs[d]!.replaces).map(String).includes(n)) ?? n;
  return [...new Set(listed.map(moduleName).map((n) => (has(defs, n) ? n : replacement(n))))];
}

/** Enabled modules: `always`, the instance's `modules:` and every `requires`, closed over. A virtual name (one some module `provides`) never enables a module: the provider is listed itself. */
function enabledModules(instance: Dict, defs: Record<string, ModuleDef>, always: string[] = []): string[] {
  const virtual = new Set(Object.values(defs).flatMap((d) => list(d.provides).map(String)));
  const out = new Set<string>();
  const visit = (n: string) => {
    if (out.has(n) || !getOwn(defs, n)) return;
    out.add(n);
    for (const r of list(defs[n]!.requires).map(String)) if (!virtual.has(r)) visit(r);
  };
  for (const n of [...always, ...current(list(instance.modules), defs)]) visit(n);
  return [...out].sort();
}

/** The module side of an apply: for each module enabled before or after, or whose folder changed, its def on each enabled side and whether code (anything but module.yaml and Markdown) changed. `replacing` lists each A that B `replaces` and this change stops running; its def only when B is A's one enabled official successor (successor.ts heir), then B is diffed against A's authority too, else the claim is the owner's. */
export function moduleInputs(a: { baseInstance: Dict; headInstance: Dict; baseDefs: Record<string, ModuleDef>; headDefs: Record<string, ModuleDef>; changed: string[]; always?: string[]; origins?: { base: Record<string, string>; head: Record<string, string> }; official?: { base: string[]; head: string[] } }): Record<string, ModuleInput> {
  const before = new Set(enabledModules(a.baseInstance, a.baseDefs, a.always));
  const after = new Set(enabledModules(a.headInstance, a.headDefs, a.always));
  const files = (m: string) => a.changed.filter((f) => f.startsWith(`modules/${m}/`));
  const tagsOf = (defs: Record<string, ModuleDef>) => Object.fromEntries(Object.values(defs).flatMap((d) => Object.entries(map(d?.connections))));
  const [bt, ht] = [tagsOf(a.baseDefs), tagsOf(a.headDefs)];
  const conns = Object.fromEntries(keys(bt, ht).map((c) => [c, { base: getOwn(bt, c), head: getOwn(ht, c) }]));
  // Each module's jobcaps as a job gets its tools, per side, so a widening capability is judged by the reads it gives.
  const capsOf = (defs: Record<string, ModuleDef>) => {
    const agents = Object.values(defs).flatMap((d) => Object.entries(map(d?.agents)));
    const out: Dict = {};
    for (const d of Object.values(defs)) for (const j of list(d?.jobcaps).filter(isMap)) {
      const cap = String(map(j).id), at = jobcapTools(d!, j);
      if (!at) continue;
      const holders = agents.filter(([, a]) => list(map(a).jobcaps).map((x) => String(x).replace(/\?$/, "")).includes(cap)).map(([k]) => k).sort();
      out[cap] = { ...at, holders };
    }
    return out;
  };
  const [bcap, hcap] = [capsOf(a.baseDefs), capsOf(a.headDefs)];
  const caps = Object.fromEntries(keys(bcap, hcap).map((c) => [c, { base: getOwn(bcap, c), head: getOwn(hcap, c) }]));
  const staged = [...after].map((n) => ({ name: n, enabled: true, replaces: list(a.headDefs[n]?.replaces).map(String) }));
  const out: Record<string, ModuleInput> = {};
  for (const m of [...new Set([...before, ...after])].sort()) {
    const fs = files(m);
    const base = before.has(m) ? a.baseDefs[m] : undefined;
    const head = after.has(m) ? a.headDefs[m] : undefined;
    const from = head ? list(head.replaces).map(String).filter((r) => before.has(r) && !after.has(r) && a.baseDefs[r]) : [];
    if (!from.length && !fs.length && before.has(m) === after.has(m) && eq(base, head) && a.origins?.base[m] === a.origins?.head[m]) continue;
    const input: ModuleInput = { base, head, codeChanged: Boolean(head) && fs.some((f) => f !== `modules/${m}/module.yaml` && !f.endsWith(".md")), textChanged: fs.length > 0, conns, caps };
    if ((head ? a.official?.head : a.official?.base)?.includes(m)) input.official = true;
    const origin = { base: base && a.origins?.base[m], head: head && a.origins?.head[m] };
    if (origin.base || origin.head) input.origin = origin;
    const heirOf = (r: string) => heir(staged, r) === m && a.official?.base.includes(r) && a.official.head.includes(m);
    if (from.length) input.replacing = from.map((r) => (heirOf(r) ? { name: r, def: a.baseDefs[r]! } : { name: r }));
    out[m] = input;
  }
  // A replaced module is not also removed on its own: its authority is B's diff.
  for (const i of Object.values(out)) for (const r of i.replacing ?? []) if (r.def) delete out[r.name];
  return out;
}

export const diffAll = (inputs: Record<string, ModuleInput>) => Object.entries(inputs).map(([m, i]) => authorityDiff(m, i.base, i.head, i.codeChanged, i.replacing, i.origin, i.conns, i.official === true, i.caps));

/** Module defs as an instance runs them: each agent's `overrides.agents.<key>.connections` merged per connection over its module's grants (a key replaces `key?` too), as the compiler does, so a grants override is diffed like any grant change. An override on an agent no module defines is refused. */
export function withGrantOverrides(defs: Record<string, ModuleDef>, instance: Dict): Record<string, ModuleDef> {
  const out = { ...defs };
  // The module the compiler takes the agent from: one enabled on this side (two defining it don't compile).
  const enabled = enabledModules(instance, defs);
  for (const [key, o] of Object.entries(map(map(instance.overrides).agents))) {
    if (map(o).connections == null) continue;
    if (!isMap(map(o).connections)) throw new Error(`overrides.agents.${key}.connections must be a map`);
    const found = enabled.filter((n) => isMap(map(out[n]?.agents)[key]));
    if (found.length !== 1) throw new Error(`overrides.agents.${key}.connections: ${found.length ? `modules ${found.join(", ")} all define` : "no enabled module defines"} agent ${key}`);
    const m = found[0]!;
    const def = out[m]!;
    const a = map(map(def.agents)[key]);
    const conns = { ...map(a.connections) };
    for (const [c, g] of Object.entries(map(map(o).connections))) {
      delete conns[`${c}?`];
      conns[c] = g;
    }
    out[m] = { ...def, agents: { ...map(def.agents), [key]: { ...a, connections: conns } } };
  }
  return out;
}

export const grantOverrides = (instance: Dict) => Object.fromEntries(Object.entries(map(map(instance.overrides).agents)).filter(([, o]) => map(o).connections != null).map(([k, o]) => [k, map(o).connections]));

/** The apps' effective sharing that changes between two compiled registries (each side's enabled apps with the owner's settings merged in), as card lines: a new or moved share host and a nav pin. */
export function appSharingChanges(base: Dict[], head: Dict[]): ModuleDiff[] {
  const [b, h] = [base, head].map((l) => new Map(l.map((a) => [String(a.name), a])));
  const changes: Change[] = [];
  for (const [n, now] of h!) {
    const was = b!.get(n) ?? {};
    const host = map(now.share).host;
    if (host != null && host !== map(was.share).host) changes.push({ what: `app ${id(n)}: shared with people at ${id(host)}`, owner: true });
    else if (now.share != null && !eq(now.share, was.share)) changes.push({ what: `app ${id(n)}: changes its sharing`, owner: true });
    if (now.panel != null && now.panel !== was.panel) changes.push({ what: `app ${id(n)}: pinned in the board's nav`, owner: false });
  }
  return changes.length ? [{ module: "apps", changes, code: false }] : [];
}

/** instance.yaml `marketplaces:` changes: a new or moved marketplace is where code comes from: the owner's; a sha bump or a removal is the reviewer's (modules' own diffs carry authority; compile refuses a removal whose modules are still listed). The official `aidenhq` marketplace moving between ./modules and the official repository is no line (modules' diffs by folder tree id, sources.ts officialSides); pointed anywhere else it is the owner's. */
export function marketplaceChanges(base: Dict, head: Dict): ModuleDiff[] {
  const [b, h] = [marketplacesOf(base), marketplacesOf(head)].map((l) => new Map(l.map((m) => [m.name, m.at])));
  const changes: Change[] = [];
  const at = (w: { url: string; path: string; sha: string }) => `${id(w.url)}${w.path ? `:${id(w.path)}` : ""} at ${w.sha.slice(0, 12)}`;
  const [ob, oh] = [b!.get(OFFICIAL), h!.get(OFFICIAL)];
  if (oh && (oh.url !== OFFICIAL_URL || oh.path) && (ob?.url !== oh.url || ob?.path !== oh.path)) changes.push({ what: `moves marketplace ${OFFICIAL} to ${at(oh)}`, owner: true, ownerOnly: true });
  [b!, h!].forEach((m) => m.delete(OFFICIAL));
  for (const [n, w] of h!) {
    const was = b!.get(n);
    if (!was) changes.push({ what: `adds marketplace ${id(n)} (${at(w)})`, owner: true, ownerOnly: true });
    else if (was.url !== w.url || was.path !== w.path) changes.push({ what: `moves marketplace ${id(n)} to ${at(w)}`, owner: true, ownerOnly: true });
    else if (was.sha !== w.sha) changes.push({ what: `marketplace ${id(n)} moves to ${w.sha.slice(0, 12)}`, owner: false });
  }
  for (const n of b!.keys()) if (!h!.has(n)) changes.push({ what: `removes marketplace ${id(n)}`, owner: false });
  return changes.length ? [{ module: "marketplaces", changes, code: false }] : [];
}

/** instance.yaml fork changes: entering or moving a fork is new code provenance, the owner's; leaving one is the reviewer's ("fork → official"), as is a changed branch or upstream_pr alone. Read from both instance.yaml sides so a fork whose code reads unchanged still has its line. */
export function forkChanges(base: Dict, head: Dict): ModuleDiff[] {
  const [b, h] = [forksOf(base), forksOf(head)];
  const out: ModuleDiff[] = [];
  const add = (module: string, what: string, owner: boolean) => out.push({ module, changes: [{ what, owner, ...(owner ? { ownerOnly: true as const } : {}) }], code: false });
  const at = (k: (typeof h)[number]) => `${id(k.at.url)} at ${k.at.sha.slice(0, 12)}`;
  for (const k of h) {
    const was = b.find((x) => x.target === k.target);
    if (!was) add(k.target, `runs fork ${at(k)} (tier no longer official)`, true);
    else if (was.at.url !== k.at.url || was.at.sha !== k.at.sha) add(k.target, `fork moves to ${at(k)}`, true);
    else if (was.branch !== k.branch || was.upstream_pr !== k.upstream_pr) add(k.target, "fork branch or upstream_pr changes", false);
  }
  for (const k of b) if (!h.some((x) => x.target === k.target)) add(k.target, "fork → official", false);
  return out;
}

/** The line for a marketplace module's service source the owner saves: the exact build input (build folder content hash at that commit) built in a build box by the pinned builder. Shared by the apply card and the Library's install plan (kernel/src/library-plan.ts). */
export const inputLine = (svc: string, hash: string, sha: string) => `service ${id(svc)}: builds and runs source ${hash.slice(0, 12)} from its commit ${sha.slice(0, 12)}, in a build box`;

/** instance.yaml source changes: a saved build input (`modules: - { inputs }`) that is new or different is code that will run: the owner's (after the reviewer). A dropped one is no line: the module fails to compile until one is saved. */
export function inputChanges(base: Dict, head: Dict): ModuleDiff[] {
  const was = new Map(pinsOf(base).map((p) => [`${p.name}@${p.marketplace}`, p.inputs ?? {}]));
  const out: ModuleDiff[] = [];
  for (const p of pinsOf(head)) {
    const before = was.get(`${p.name}@${p.marketplace}`) ?? {};
    const changes: Change[] = Object.entries(p.inputs ?? {}).filter(([svc, h]) => before[svc] !== h).map(([svc, h]) => ({ what: inputLine(svc, h, p.sha), owner: true, ownerOnly: true }));
    if (changes.length) out.push({ module: p.name, changes, code: false });
  }
  return out;
}

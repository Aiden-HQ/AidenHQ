import { createHash, randomUUID } from "node:crypto";
import { localToolRows, OFFER_ONLY, webToolRows } from "../tool-rows/index.ts";
import { grantCounts, introduced, markIntroduced, offerStates, pinFor, pinOffer, revokeOffer, revokePolicies, wider, type Declared } from "../policy/index.ts";
import { recordNotice } from "../events/index.ts";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { OnlyIf, toolsOf, type AgentDecl, type GrantRule, type Manifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { AgentId, Cell, errText, head, log, Tier, ToolOutside, type WorkspaceId, OPEN_TASK } from "../kinds/index.ts";
import { AgentModels } from "../models/index.ts";
import { applies } from "../kinds/index.ts";
import { loadSkills, type SkillIndex } from "./skills.ts";
import { lockRoutinesOf, type Tx } from "../store/index.ts";
import { readTeams, retractRoutineSubscriptions, type TeamMember, Selector, syncRoutineSubscription } from "../work/index.ts";
import { TIER, type LoadedModule } from "./module.ts";
import { coincide, cronProblem, nextSlot, validZone } from "../schedule/index.ts";

// The loader of a module's declarations (agents, grants, routines, recipes, skills, prompts, labels, points), the same
// for every tier. [R:core.module-powers]

/** A value the loader writes that the owner may also change (phase 5's subjects, same shapes). */
export type Subject =
  | { kind: "agent"; agent: AgentId; field: "name" | "models" | "enabled" | "handbook" | "rules" | "max_parallel" | "title" | "description" }
  | { kind: "grant"; agent: AgentId; connection: string }
  | { kind: "schedule"; schedule: string; field: "cron" | "tz" | "paused" | "model" };
/** The loader's one way to write a manifest value: settings' `seedDefault`, which keeps a value the owner saved. */
export type Seed = (tx: Tx, ws: WorkspaceId, subject: Subject, value: unknown) => Promise<"written" | "kept">;
export type DeclOpts = {
  seed: Seed;
  // The instance's own rules per agent key (its `agents/<key>.md`): absent leaves stored rules alone (the read failed or
  // no instance repository exists); present: an absent key seeds null, and a key mapped to undefined could not be read
  // and keeps its stored rule.
  instance?: { agentRules: Record<string, string | undefined> };
  // The install's time zone, for routines that name none or `${settings.timezone}`.
  timezone: string;
  now(): Date;
  // The install preview's run (access.ts), rolled back by its caller: no owner notice and no routine subscription sync,
  // so it never takes the event head.
  preview?: true;
};

/** The cap `AGENT_SCHEMA.rules` holds (`settings/kinds.ts`); `seedDefault` writes without parsing, so it holds here too. */
const RULES_MAX = 20_000;
/** A module agent's rules from their source: trimmed, null when empty, capped at RULES_MAX; undefined when unreadable. */
function seededRules(raw: string | undefined, what: string): string | null | undefined {
  const text = raw?.trim() ?? "";
  if (!text) return null;
  // PostgreSQL's text and jsonb cannot hold NUL: treat the file as unreadable so its stored rule stays, not the module refused.
  if (text.includes("\0")) {
    log("error", "modhost", `${what} contain a NUL character, which cannot be stored: the stored rule is kept`);
    return undefined;
  }
  if (text.length <= RULES_MAX) return text;
  const kept = head(text, RULES_MAX);
  log("warn", "modhost", `${what} are ${text.length.toLocaleString("en-US")} characters: seeding the first ${kept.length.toLocaleString("en-US")}`);
  return kept;
}

/** A declared module agent's rules: its pin's own `rules/<key>.md`, else the instance's `agents/<key>.md`; undefined keeps the stored rule. */
function rulesFor(m: LoadedModule, key: string, instance: DeclOpts["instance"]): string | null | undefined {
  if (m.pinnedRulesDir !== undefined) {
    const file = join(m.pinnedRulesDir, `${key}.md`);
    if (existsSync(file) && !lstatSync(file).isFile()) refuse(`agent ${key}'s rules file in its pin is not a plain file`);
    return seededRules(existsSync(file) ? readFileSync(file, "utf8") : undefined, `agent ${key}'s instance rules in its pin`);
  }
  if (instance === undefined) return undefined;
  if (!Object.hasOwn(instance.agentRules, key)) return null;
  const raw = instance.agentRules[key];
  return raw === undefined ? undefined : seededRules(raw, `agent ${key}'s instance rules`);
}

/** One load's transaction and every module of it by name, so a declaration may name another module's parts. */
// `all` is every module read for this load, for finding what a declaration names; `admitted` only the revisions that
// passed admission (and the one publishing), the only ones whose declarations grant powers or own names.
// `settled`: the set of admitted modules is final (a reload, or the boot's last pass), so open tasks may be narrowed.
export type Load = { tx: Tx; ws: WorkspaceId; all: ReadonlyMap<string, LoadedModule>; admitted: ReadonlyMap<string, LoadedModule>; settled: boolean };

/** A declaration that can't load: the module is refused with this reason and its previous revision stays whole. */
export class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

// The web connection's tools (loop/web.ts), which a recipe's `web_search: true` adds to its run's tools.
const WEB_SEARCH = "web.search";
const WEB_FETCH = "web.fetch";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const bare = (key: string) => key.replace(/\?$/, "");
const optional = (key: string) => key.endsWith("?");
/** An agent's listed skills as it holds them: `module.skill?` is held only while that skill is loaded (as `connection?` is), the rest as listed. */
const heldSkills = (listed: readonly string[] | undefined, index: SkillIndex): string[] =>
  (listed ?? []).flatMap((s) => (optional(s) ? (index.has(bare(s)) ? [bare(s)] : []) : [s]));
// A path a manifest names: a plain file in the module's own verified tree (never under node_modules, which the digest
// skips), read by the kernel only after its real path is checked.
const inside = (m: LoadedModule, rel: string, what: string): string => {
  if (rel.startsWith("/") || rel.split("/").some((p) => p === ".." || p === "node_modules")) refuse(`${what} ${rel} must be a path inside the module`);
  const file = join(m.dir, rel);
  if (!existsSync(file)) refuse(`${what}: add ${rel}`);
  const real = realpathSync(file);
  const under = relative(realpathSync(m.dir), real);
  if (under.startsWith("..") || under.split(sep).includes("node_modules") || !statSync(real).isFile()) refuse(`${what} ${rel} must be a plain file inside the module`);
  return real;
};

// Each module revision's skills are read from its folder once per process: every publish of a load asks for all of them.
const skillsRead = new WeakMap<LoadedModule, { index: SkillIndex } | { err: unknown }>();

/** Each module's own skills, keyed by id (`<module>.<skill>`): a module whose skills don't load has none here. */
function skillsOf(all: ReadonlyMap<string, LoadedModule>, own: LoadedModule): SkillIndex {
  const index = new Map<string, ReturnType<SkillIndex["get"]> & {}>();
  for (const m of all.values()) {
    let read = skillsRead.get(m);
    if (!read) {
      try {
        read = { index: loadSkills([{ module: m.name, dir: m.dir }]) };
      } catch (err) {
        read = { err };
      }
      skillsRead.set(m, read);
    }
    if ("err" in read) {
      // The module's own broken skill refuses it; another's refuses only that module, at its own load.
      if (m.name === own.name) refuse(errText(read.err));
      continue;
    }
    for (const [id, s] of read.index) index.set(id, s);
  }
  return index;
}

const SkillFront = z.looseObject({ tools: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*\.\S+$/)).optional() });
/** The tools a skill's steps call (its frontmatter `tools:`, `<connection>.<tool>`), or why they can't be read. */
export function readSkillTools(file: string): { tools: string[] } | { error: string } {
  let parsed;
  try {
    const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(file, "utf8"));
    parsed = SkillFront.safeParse(front ? Bun.YAML.parse(front[1] ?? "") : {});
  } catch (err) {
    return { error: `its file can't be read (${errText(err)})` };
  }
  return parsed.success ? { tools: parsed.data.tools ?? [] } : { error: "its frontmatter tools is a list of <connection>.<tool>" };
}
function skillTools(id: string, file: string): string[] {
  const r = readSkillTools(file);
  return "error" in r ? refuse(`skill ${id}: ${r.error} (${file})`) : r.tools;
}

const Row = z.object({ id: z.string() });

/**
 * Writes one module revision's declarations, in the caller's transaction (publishModule's): first every check, then the
 * rows, then the retraction of what this revision no longer declares, then every module agent's grants seeded again.
 * `all` is every module of this load by name, so a declaration may name another module's agent, connection or point.
 * Throws `Refused` (the caller rolls the revision back) when any declaration can't load.
 */
export async function loadDeclarations(c: Load, m: LoadedModule, o: DeclOpts): Promise<void> {
  const { tx, ws, all, admitted } = c;
  const man = m.manifest;
  const agents = Object.entries(man.agents ?? {});
  const keys = agents.map(([k]) => k);

  // (1) Its names were claimed by `claimRefused` (claims.ts) in the same transaction; contributions are checked here.
  const labels = man.labels ?? [];
  const contributions = contributionsOf(m, admitted);
  for (const c of contributions) {
    const taken = await tx.query("select contributor from core.module_contributions where workspace_id = $1 and point = $2 and id = $3 and contributor <> $4", [ws, c.point, c.id, m.name]);
    if (taken.rows[0]) refuse(`contribution ${c.id} to ${c.point} is already module ${String(taken.rows[0].contributor)}'s: give it another id`);
  }
  await recheckPointEntries(tx, ws, m);
  const adopted = adoptedContributions(m, admitted, contributions);
  for (const a of adopted) {
    const taken = await tx.query("select contributor from core.module_contributions where workspace_id = $1 and point = $2 and id = $3 and contributor <> $4 and contributor <> $5", [ws, a.point, a.id, a.contributor, m.name]);
    if (taken.rows[0]) refuse(`module ${a.contributor}'s contribution ${a.id} to ${a.point} is already module ${String(taken.rows[0].contributor)}'s: give it another id`);
  }
  const skills = skillsOf(all, m);
  // Skills other modules add to an agent by key (a local `library` module's `agent_skills`), alongside the agent's own module's list.
  const adders = [...[...admitted.values()].filter((x) => x.name !== m.name), m];
  const extraOf = (key: string): string[] => [...new Set(adders.flatMap((x) => x.manifest.agent_skills?.[key] ?? []))].filter((id) => skills.has(id));

  // (2) Agents. Handbook: the module's agents/<key>/AGENTS.md. Rules: a local pin's own rules/<key>.md, else the instance's
  // agents/<key>.md; when neither applies (unknown instance rules) the stored rules stay untouched.
  const existed = new Map<string, AgentId>();
  for (const r of (await tx.query("select id, key from core.agents where workspace_id = $1 and module = $2 and template is null", [ws, m.name])).rows) {
    const row = z.object({ id: z.string(), key: z.string() }).parse(r);
    existed.set(row.key, AgentId.parse(row.id));
  }
  const created = new Set<string>();
  const agentIds = new Map<string, AgentId>();
  for (const [key, a] of agents) {
    for (const s of a.skills ?? []) if (!optional(s) && !skills.has(s)) refuse(`agent ${key} lists skill ${s}, which no loaded module has: add skills/${s.split(".")[1] ?? s}/SKILL.md to module ${s.split(".")[0] ?? "?"}, or drop it (write ${s}? to use it only while its module is loaded)`);
    const handbook = readFileSync(inside(m, `agents/${key}/AGENTS.md`, `agent ${key}'s handbook`), "utf8").trim();
    const rules = rulesFor(m, key, o.instance);
    const up = await tx.query(
      `insert into core.agents (workspace_id, key, name, model, effort, skills, module, description) values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (workspace_id, key) do update set model = excluded.model, effort = excluded.effort, skills = excluded.skills
       where core.agents.module = excluded.module
       returning id, (xmax = 0) as created`,
      [ws, key, a.name, a.model ?? "role:default", a.effort ?? null, [...new Set([...heldSkills(a.skills, skills), ...extraOf(key)])], m.name, a.description ?? ""],
    );
    const row = z.object({ id: z.string(), created: z.boolean() }).parse(up.rows[0] ?? refuse(`agent ${key} belongs to another module`));
    const id = AgentId.parse(row.id);
    agentIds.set(key, id);
    if (row.created) created.add(key);
    // `internal` (never takes a task) and `read_only` (authorize.ts holds it to reads) are the module's own declarations, not owner-editable subjects.
    await tx.query("update core.agents set internal = $3, read_only = $4 where workspace_id = $1 and id = $2", [ws, id, a.internal === true, a.read_only === true]);
    const seeds: [Extract<Subject, { kind: "agent" }>["field"], unknown][] = [
      ["name", a.name],
      ["models", a.models ?? {}],
      ["enabled", a.enabled ?? true],
      ["handbook", handbook],
      ["max_parallel", a.max_parallel ?? 1],
      // Routing reads the description: the module's text, until the instance overrides it (a republish keeps the override).
      ["title", a.title ?? ""],
      ["description", a.description ?? ""],
    ];
    if (rules !== undefined) seeds.push(["rules", rules]);
    for (const [field, value] of seeds) await o.seed(tx, ws, { kind: "agent", agent: id, field }, value);
  }
  for (const [key, a] of agents) {
    const to = a.reports_to ? await tx.query("select id from core.agents where workspace_id = $1 and key = $2", [ws, a.reports_to]) : undefined;
    if (to && !to.rows[0]) refuse(`agent ${key} reports to ${a.reports_to}, which no loaded module declares`);
    await tx.query("update core.agents set reports_to = $3 where workspace_id = $1 and key = $2", [ws, key, to ? Row.parse(to.rows[0]).id : null]);
  }
  // The agents of the other loaded modules take (or lose) what this revision adds to them: their own list, then the additions.
  for (const r of (await tx.query("select key, module, skills from core.agents where workspace_id = $1 and module is not null and module <> $2 and template is null", [ws, m.name])).rows) {
    const declared = all.get(String(r.module))?.manifest.agents?.[String(r.key)];
    if (!declared) continue;
    const next = [...new Set([...heldSkills(declared.skills, skills), ...extraOf(String(r.key))])];
    if (JSON.stringify(next) !== JSON.stringify(r.skills)) await tx.query("update core.agents set skills = $3 where workspace_id = $1 and key = $2", [ws, String(r.key), next]);
  }
  // `provides: [fleet_ops]`: the module's one agent is the fleet's settler (work/requester.ts); one module provides it.
  const settles = man.provides?.includes("fleet_ops") === true;
  if (settles && keys.length !== 1) refuse(`provides fleet_ops makes the module's one agent the settler: module ${m.name} declares ${keys.length} agents`);
  if (settles) {
    const other = await tx.query("select key, module from core.agents where workspace_id = $1 and settler and enabled and module is distinct from $2", [ws, m.name]);
    if (other.rows[0]) refuse(`fleet_ops is already provided by ${other.rows[0].module ? `module ${String(other.rows[0].module)}` : `agent ${String(other.rows[0].key)}`}: turn it off first`);
  }
  await tx.query("update core.agents set settler = (key = any($3)) where workspace_id = $1 and module = $2", [ws, m.name, settles ? keys : []]);

  // (3) Prompts, (4) labels, (5) contributions.
  await tx.query("delete from core.module_prompts where workspace_id = $1 and module = $2", [ws, m.name]);
  for (const p of man.prompts ?? []) {
    const text = p.text ?? readFileSync(inside(m, p.file ?? "", `prompt ${p.id}`), "utf8").trim();
    const applies = { when: reachOf(p.when, m.name), ...(p.unless ? { unless: p.unless } : {}) };
    await tx.query("insert into core.module_prompts (workspace_id, module, id, text, rev, applies, first) values ($1, $2, $3, $4, $5, $6, $7)", [ws, m.name, p.id, text, sha256(text), JSON.stringify(applies), p.order === "first"]);
  }
  await tx.query("delete from core.module_labels where workspace_id = $1 and module = $2", [ws, m.name]);
  // A row still recorded for an owner that dropped the label (or left this load) moves to this module, colour and all.
  for (const l of labels) {
    await tx.query("insert into core.module_labels (workspace_id, name, module, color) values ($1, $2, $3, $4) on conflict (workspace_id, name) do update set module = excluded.module, color = excluded.color", [ws, l.name, m.name, l.color]);
  }
  await tx.query("delete from core.module_contributions where workspace_id = $1 and contributor = $2", [ws, m.name]);
  for (const c of contributions) {
    await tx.query("insert into core.module_contributions (workspace_id, point, contributor, id, entry) values ($1, $2, $3, $4, $5)", [ws, c.point, m.name, c.id, JSON.stringify(c.entry)]);
  }
  // What admitted modules contribute to this module's points (their `<module>.<point>?` ones skipped while it was absent).
  await tx.query("delete from core.module_contributions where workspace_id = $1 and starts_with(point, $2 || '.') and contributor = any($3)", [ws, m.name, [...new Set(adopted.map((a) => a.contributor))]]);
  for (const a of adopted) {
    await tx.query("insert into core.module_contributions (workspace_id, point, contributor, id, entry) values ($1, $2, $3, $4, $5)", [ws, a.point, a.contributor, a.id, JSON.stringify(a.entry)]);
  }

  // (6) Every module agent's grants, (7) the skills this module's agents list can reach their tools, (8) routines, whose
  // recipe tools resolve against their agent's grants.
  await seedGrants(c, o.seed, m);
  const migrateFrom = man.calls?.migrate_from;
  const callsAs = man.calls?.as;
  if (migrateFrom !== undefined && callsAs !== undefined && migrateFrom !== callsAs && created.has(callsAs) && existed.has(migrateFrom)) {
    const from = existed.get(migrateFrom);
    const to = agentIds.get(callsAs);
    if (from !== undefined && to !== undefined) await migrateCallsAgent(tx, ws, m, { from: { id: from, key: migrateFrom }, to: { id: to, key: callsAs } });
  }
  await writeOffers(c, m, agents, o.preview === true);
  for (const [key, a] of agents) await checkSkillTools(c, key, a, skills);
  await writeRoutines(c, m, o);
  await writeTicks(c, m, o);
  await refreshRecipes(c, m);
}

// The fields that pick out particular agents; `modules` names the install's loaded modules, so it picks every agent.
const SELECTING_FIELDS = ["key", "module", "settler"];
/**
 * A prompt's `when` as it is stored: one that selects particular agents (non-empty `tools` or `tools_any`, or a `key`, `module`
 * or `settler` field) stays as written; any other (none, empty, profile-only, `modules` alone) reaches only the module's own
 * agents, the rest of it kept. Text every agent must get lives in `core/prompts/rules.md`. Same for every tier. [R:core.module-powers]
 */
type PromptWhen = NonNullable<NonNullable<Manifest["prompts"]>[number]["when"]>;
function reachOf(when: PromptWhen | undefined, own: string): PromptWhen {
  const w = when ?? {};
  const selects = Boolean(w.tools?.length) || Boolean(w.tools_any?.length) || Object.keys(w.fields ?? {}).some((f) => SELECTING_FIELDS.includes(f));
  return selects ? w : { ...w, fields: { ...w.fields, module: own } };
}

type AgentRulesSeed = { tx: Tx; ws: WorkspaceId; instance: DeclOpts["instance"]; seed: Seed };

/** Reseeds loaded module agents' rules from their source (a pin's `rules/<key>.md` or the instance's `agents/<key>.md`), or one agent's after a Reset. */
export async function seedAgentRules(modules: Iterable<LoadedModule>, o: AgentRulesSeed, only?: AgentId): Promise<void> {
  const list = [...modules];
  // A pin file that stopped being plain is refused at its module's own load; here it keeps that agent's stored rule.
  const rulesOf = (m: LoadedModule, key: string): string | null | undefined => {
    try {
      return rulesFor(m, key, o.instance);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      log("error", "modhost", `agent ${key}'s rules in module ${m.name} could not be read: its stored rule is kept`, err);
      return undefined;
    }
  };
  if (only !== undefined) {
    const got = (await o.tx.query("select key, module, template from core.agents where workspace_id = $1 and id = $2", [o.ws, only])).rows[0];
    if (!got) return;
    const row = z.object({ key: z.string(), module: z.string().nullable(), template: z.string().nullable() }).parse(got);
    if (row.module === null || row.template !== null) return;
    const m = list.find((x) => x.name === row.module);
    const rules = m ? rulesOf(m, row.key) : undefined;
    if (rules !== undefined) await o.seed(o.tx, o.ws, { kind: "agent", agent: only, field: "rules" }, rules);
    return;
  }
  for (const m of list) {
    for (const key of Object.keys(m.manifest.agents ?? {})) {
      const rules = rulesOf(m, key);
      if (rules === undefined) continue;
      const row = (await o.tx.query("select id from core.agents where workspace_id = $1 and key = $2 and module = $3 and template is null", [o.ws, key, m.name])).rows[0];
      if (row) await o.seed(o.tx, o.ws, { kind: "agent", agent: AgentId.parse(Row.parse(row).id), field: "rules" }, rules);
    }
  }
}

// ---- Routines ----


// A recipe's required `needs` name connections or the modules that declare them: the connections a slot waits on. An
// optional one (`name?`) never holds a routine.
async function recipeNeeds({ admitted }: Load, man: Manifest): Promise<string[]> {
  const out: string[] = [];
  for (const raw of man.recipe?.needs ?? []) {
    if (optional(raw)) continue;
    const n = bare(raw);
    // A connection counts only while an admitted module declares it: a removed or refused one's row stays behind.
    if ([...admitted.values()].some((a) => a.manifest.connections?.[n] !== undefined)) out.push(n);
    else if (admitted.get(n)?.manifest.connections) out.push(...Object.keys(admitted.get(n)?.manifest.connections ?? {}));
    else refuse(`needs ${n}, which is no loaded connection or connection module (write ${n}? when optional)`);
  }
  return out;
}

// Only a routine's required needs hold it: a `name?` need never does.
const routineNeeds = (listed: readonly string[] | undefined): string[] => (listed ?? []).filter((raw) => !optional(raw));

const Template = z.object({ title: z.string(), body: z.string(), tools: z.array(z.string()).optional(), settings: z.record(z.string(), z.unknown()).optional(), concurrency: z.enum(["skip_if_active", "coalesce_if_active", "always_enqueue"]).optional(), catch_up: z.enum(["latest", "each", "none"]).optional(), only_if: OnlyIf.optional(), report: z.object({ own: z.literal(true) }).optional() });
// Each of the module's own settings a routine's description names, with its declared default (the scheduler reads the
// saved value). A key the module does not declare is never filled in: a routine reads only its own module's settings.
function settingDefaults(man: Manifest, body: string): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [, key = ""] of body.matchAll(/\$\{settings\.([A-Za-z0-9_.-]+)\}/g)) {
    const decl = man.settings && Object.hasOwn(man.settings, key) ? man.settings[key] : undefined;
    if (decl) out[key] = "default" in decl ? decl.default : null;
  }
  return Object.keys(out).length ? out : undefined;
}

function zoneOf(tz: string | undefined, o: DeclOpts, at: string): string {
  const zone = tz === undefined || tz === "${settings.timezone}" ? o.timezone : tz;
  if (!validZone(zone)) refuse(`${at}: ${zone} is not a time zone; use an IANA name such as Asia/Dubai`);
  return zone;
}

// A recipe's run, and a routine's that declares `uses`, is held to its `uses`, resolved against what its agent holds: a
// listed tool a recipe's agent lacks refuses the recipe (a routine's is left out: the owner may have narrowed its agent's
// grants), `read` is the agent's read tools there, and a `connection?` the agent holds nothing on drops. Core tools come as `core.<tool>`, and the web search and page reads when a recipe has `web_search: true`.
type RoutineOf = NonNullable<Manifest["routines"]>[string];
async function recipeTools(l: Load, man: Manifest, agent: string, routine?: RoutineOf, dropMissing = false): Promise<string[] | undefined> {
  const recipe = man.recipe !== undefined;
  const uses = man.recipe ? man.recipe.uses : routine?.uses;
  if (!uses) return undefined;
  const heldRows = await l.tx.query("select connection, tool from core.grants where workspace_id = $1 and agent_id = $2", [l.ws, agent]);
  const held = (c: string) => new Set(heldRows.rows.filter((r) => r.connection === c).map((r) => String(r.tool)));
  const out = new Set<string>();
  for (const [raw, g] of Object.entries(uses)) {
    const conn = bare(raw);
    if (conn === "core") {
      if (!Array.isArray(g)) refuse("uses.core lists the core tools the run calls by name");
      for (const t of Array.isArray(g) ? g : []) out.add(`core.${t}`);
      continue;
    }
    const tools = await toolsOn(l, conn, true);
    const mine = held(conn);
    if (!tools || !mine.size) {
      if (optional(raw) || !recipe) continue;
      refuse(`uses names connection ${conn}, but the recipe's agent holds no ${conn} tools (write ${conn}? to use it only while it is available)`);
    }
    const have = tools ?? [];
    if (!Array.isArray(g)) {
      // `read` and `write` expand as grants do (named and destructive tools only by name), to what the agent holds.
      for (const t of expand(conn, g, have).filter((t) => mine.has(t))) out.add(`${conn}.${t}`);
      continue;
    }
    // An explicit uses list names tools: a recipe's agent must hold each, and alternates join only when held too. A
    // refresh drops a name the connection no longer serves instead of emptying the routine's whole scope.
    const byTool = new Map(have.map((t) => [t.tool, t]));
    for (const t of g) {
      const row = byTool.get(t);
      if (!row) {
        if (dropMissing) continue;
        return refuse(`${conn} has no tool ${t}`);
      }
      if (recipe && !mine.has(t)) refuse(`uses ${conn}.${t}, which the recipe's agent doesn't hold`);
      if (mine.has(t)) out.add(`${conn}.${t}`);
      for (const alt of row.alternates ?? []) if (mine.has(alt)) out.add(`${conn}.${alt}`);
    }
  }
  if (man.recipe?.web_search) for (const t of [WEB_SEARCH, WEB_FETCH]) out.add(t);
  return [...out].sort();
}

// A contribution whose point owner ended unadmitted (refused or absent) leaves no row. Publish validated what stays.
export async function settleContributions({ tx, ws, admitted }: Load, o: { offers: boolean } = { offers: true }) {
  await tx.query("delete from core.module_contributions where workspace_id = $1 and not (split_part(point, '.', 1) = any($2))", [ws, [...admitted.keys()]]);
  // The services' introduction (below) needs every module's offers in and admission final: the boot's last settle asks for it.
  if (o.offers) await settleOffers(tx, ws);
}

const isScoped = (m: LoadedModule): boolean => m.manifest.recipe !== undefined || Object.values(m.manifest.routines ?? {}).some((r) => r.uses !== undefined);

/**
 * The routines a publish, a settle or a retraction of `modules` may write (their locks, their schedules, then the tasks they filed
 * in id order), taken before anything in its transaction takes the event head. A delivery, a slot, a run's end, a comment and an
 * unarmed check each hold one of these while they wait for the head, so taking one after it would deadlock with them.
 * `scopes`: the modules whose recipes and scoped routines are refreshed too (`refreshRecipes`).
 */
export async function lockRoutines(tx: Tx, ws: WorkspaceId, modules: string[], scopes: ReadonlyMap<string, LoadedModule> = new Map()): Promise<void> {
  const names = [...new Set([...modules, ...[...scopes.values()].filter(isScoped).map((m) => m.name)])];
  await lockRoutinesOf(tx, ws, names);
  const { rows } = await tx.query("select id from core.schedules where workspace_id = $1 and module = any($2::text[]) order by id for no key update", [ws, names]);
  // What `stampStandingModule` marks (a closed standing task too), `narrowOpen` narrows and a re-registration edits or adopts.
  await tx.query(
    `select 1 from core.tasks t
      where t.workspace_id = $1 and t.created_by->>'kind' = 'schedule'
        and ((t.created_by->>'schedule' = any($3::text[]) and (${OPEN_TASK("t")} or t.created_by->>'standing' = 'true'))
          or (${OPEN_TASK("t")} and (t.created_by->>'module' = any($2::text[])
            or t.id in (select b.task_id from core.subscriptions b where b.workspace_id = $1 and b.schedule_id::text = any($3::text[])))))
      order by t.id for no key update of t`,
    [ws, names, rows.map((r) => Row.parse(r).id)],
  );
}

// Every other recipe's (and scoped routine's) tools resolve again against today's tools and grants, so a tool reclassified
// or a grant dropped since it published never stays in its runs' scope. One that no longer resolves runs with no tools.
export async function refreshRecipes(c: Load, publishing?: LoadedModule) {
  for (const r of [...c.admitted.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if (r.name === publishing?.name || !isScoped(r)) continue;
    const { rows } = await c.tx.query("select id, agent_id, task_template, key from core.schedules where workspace_id = $1 and module = $2 order by id", [c.ws, r.name]);
    let needs: string[] = [];
    try {
      needs = await recipeNeeds(c, r.manifest);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      // A required need that no longer resolves holds every slot.
      needs = (r.manifest.recipe?.needs ?? []).filter((n) => !optional(n)).map(bare);
    }
    for (const row of rows) {
      const routine = r.manifest.routines?.[String(row.key).replace(/^[^.]+\./, "").replace(/#\d+$/, "")];
      // A module's routine with no `uses` of its own is not scoped.
      if (!r.manifest.recipe && routine?.uses === undefined) continue;
      let tools: string[] = [];
      try {
        tools = (await recipeTools(c, r.manifest, String(row.agent_id), routine, true)) ?? [];
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
      }
      const template = Template.parse(row.task_template);
      await c.tx.query("update core.schedules set task_template = $3, needs = $4 where workspace_id = $1 and id = $2", [c.ws, row.id, JSON.stringify({ ...template, tools }), [...new Set([...routineNeeds(routine?.needs), ...needs])].sort()]);
      await narrowOpen(c, String(row.id), tools, !r.manifest.recipe);
    }
  }
}

// A recipe schedule's open tasks already filed keep only what its tools still resolve to, once admission has settled
// (mid-boot a provider not yet loaded would narrow them for good). A task the recipe's subscription adopted from another
// routine carries no tools of its own (`tools is null`): it takes the recipe's scope whole, never an empty intersection.
// A module routine's standing task takes its scope whole (`whole`), so a tool granted since (an optional connection added)
// reaches its next run too.
async function narrowOpen(c: Load, schedule: string, tools: string[], whole = false) {
  if (!c.settled) return;
  await c.tx.query(
    `update core.tasks t set tools = case when $4::boolean then $3::text[] else array(select x from unnest(coalesce(t.tools, $3::text[])) x where x = any($3::text[])) end
      where t.workspace_id = $1 and ${OPEN_TASK("t")} and t.created_by->>'kind' = 'schedule'
        and (t.created_by->>'schedule' = $2::text
          or t.id in (select s.task_id from core.subscriptions s where s.workspace_id = $1 and s.schedule_id = $2::uuid and s.task_id is not null))`,
    [c.ws, schedule, tools, whole],
  );
}

/**
 * A new install timezone for one module's routines and ticks that run in it (no zone of their own, or `${settings.timezone}`):
 * each of their schedule rows takes the zone through `seed` (an owner-saved zone stays) and, when it moved, runs from now.
 * Its ticks that name no zone take it too. Nothing else of the module is written.
 */
export async function rezoneRoutines(tx: Tx, ws: WorkspaceId, m: LoadedModule, o: DeclOpts): Promise<void> {
  for (const [rkey, r] of Object.entries(m.manifest.routines ?? {})) {
    const lines = r.schedules ?? [];
    if (!lines.length || !lines.every((s) => s.timezone === undefined || s.timezone === "${settings.timezone}")) continue;
    const key = `${m.name}.${rkey}`;
    const { rows } = await tx.query("select id, tz from core.schedules where workspace_id = $1 and module = $2 and (key = $3 or starts_with(key, $3 || '#'))", [ws, m.name, key]);
    for (const row of rows.map((x) => z.object({ id: z.string(), tz: z.string().nullable() }).parse(x))) {
      if ((await o.seed(tx, ws, { kind: "schedule", schedule: row.id, field: "tz" }, o.timezone)) !== "written" || row.tz === o.timezone) continue;
      const now = z.object({ cron: z.string().nullable(), tz: z.string().nullable() }).parse((await tx.query("select cron, tz from core.schedules where workspace_id = $1 and id = $2", [ws, row.id])).rows[0]);
      await tx.query("update core.schedules set next_at = $3, last_slot = null where workspace_id = $1 and id = $2", [ws, row.id, nextSlot(now.cron, now.tz, o.now())]);
    }
  }
  // The module's ticks that name no zone follow the install's too (a tick has no owner-saved zone).
  for (const [tname, t] of Object.entries(m.manifest.ticks ?? {})) {
    if (t.timezone !== undefined && t.timezone !== "${settings.timezone}") continue;
    const row = (await tx.query("select cron, tz from core.module_ticks where workspace_id = $1 and module = $2 and name = $3", [ws, m.name, tname])).rows[0];
    if (!row || row.tz === o.timezone) continue;
    await tx.query("update core.module_ticks set tz = $4, next_at = $5 where workspace_id = $1 and module = $2 and name = $3", [ws, m.name, tname, o.timezone, nextSlot(String(row.cron), o.timezone, o.now())]);
  }
}

// A standing task about to lose its schedule keeps the module that filed it, so a successor routine can prove the task is
// its predecessor's, and another module's routine with the same title and body can never adopt it.
async function stampStandingModule(tx: Tx, ws: WorkspaceId, module: string) {
  await tx.query(
    `update core.tasks t set created_by = created_by || jsonb_build_object('module', $2)
       from core.schedules sc
      where t.workspace_id = $1 and sc.workspace_id = t.workspace_id and sc.id::text = t.created_by->>'schedule'
        and sc.module = $2 and t.created_by->>'kind' = 'schedule' and t.created_by->>'standing' = 'true'`,
    [ws, module],
  );
}

async function writeRoutines(c: Load, m: LoadedModule, o: DeclOpts) {
  const { tx, ws } = c;
  const man = m.manifest;
  // Retract what this revision no longer declares before the declarations are written again: a renamed or re-created
  // routine then finds its predecessor's standing task unowned, and a re-registration carries it on instead of filing a
  // second (`syncRoutineSubscription`).
  const keys = Object.entries(man.routines ?? {}).flatMap(([rkey, r]) => {
    const lines = Math.max((r.schedules ?? []).length, 1);
    return Array.from({ length: lines }, (_, i) => (i === 0 ? `${m.name}.${rkey}` : `${m.name}.${rkey}#${i + 1}`));
  });
  const events = Object.entries(man.routines ?? {}).filter(([, r]) => r.event !== undefined).map(([rkey]) => `${m.name}.${rkey}`);
  await stampStandingModule(tx, ws, m.name);
  await tx.query("delete from core.schedules where workspace_id = $1 and module = $2 and not (key = any($3))", [ws, m.name, keys]);
  if (!o.preview) await retractRoutineSubscriptions(tx, ws, m.name, events);
  const needs = await recipeNeeds(c, man);
  for (const [rkey, r] of Object.entries(man.routines ?? {})) {
    const at = `routine ${rkey}`;
    // A disabled agent's routine stays declared; the scheduler files nothing for it.
    const agent = await tx.query("select id, module from core.agents where workspace_id = $1 and key = $2", [ws, r.agent]);
    if (!agent.rows[0]) refuse(`${at} runs as agent ${r.agent}, which no loaded module declares (list its module under requires)`);
    const agentId = Row.parse(agent.rows[0]).id;
    const tools = await recipeTools(c, man, agentId, r);
    const settings = settingDefaults(man, r.description);
    const template = Template.parse({ title: r.title, body: r.description, ...(tools ? { tools } : {}), ...(settings ? { settings } : {}), ...(r.concurrency ? { concurrency: r.concurrency } : {}), ...(r.catch_up ? { catch_up: r.catch_up } : {}), ...(r.only_if ? { only_if: r.only_if } : {}), ...(r.report ? { report: { own: true } } : {}) });
    // A routine runs in the install's timezone or a named one, never both: a timezone change moves all its lines or none.
    const inherited = (r.schedules ?? []).map((s) => s.timezone === undefined || s.timezone === "${settings.timezone}");
    if (inherited.includes(true) && inherited.includes(false)) refuse(`${at}: its schedules mix the install's timezone with a named one; give a routine one zone`);
    const lines: { cron: string | null; tz: string | null }[] = [];
    for (const s of r.schedules ?? []) {
      const cron = s.schedule.trim().split(/\s+/).join(" ");
      const why = cronProblem(cron);
      if (why) refuse(`${at}: ${why}`);
      lines.push({ cron, tz: zoneOf(s.timezone, o, at) });
    }
    if (new Set(lines.map((l) => l.tz)).size > 1) refuse(`${at}: its schedules name different time zones; give a routine one zone`);
    // Two lines firing at one instant would file the routine's task twice.
    if (coincide(lines.map((l) => l.cron).filter((x): x is string => x !== null))) refuse(`${at}: two of its schedules fire at the same moment; a routine files one task per schedule, so give them times that don't overlap`);
    // A routine with no schedule line still has its row, for its one-off runs (and phase 4's event).
    if (!lines.length) lines.push({ cron: null, tz: null });
    const event = r.event && (({ history, ...filter }) => ({ filter, history: history === true }))(r.event);
    const paused = r.status === "paused";
    for (const [i, line] of lines.entries()) {
      const key = i === 0 ? `${m.name}.${rkey}` : `${m.name}.${rkey}#${i + 1}`;
      const first = i === 0;
      const next = nextSlot(line.cron, line.tz, o.now());
      const up = await tx.query(
        `insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key, needs, after_connect, after_setup, trial, paused)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         on conflict (workspace_id, key) do update set agent_id = excluded.agent_id, task_template = excluded.task_template, needs = excluded.needs,
           after_connect = excluded.after_connect, after_setup = excluded.after_setup, trial = excluded.trial,
           owed = array(select x from unnest(core.schedules.owed) x where (x <> 'after_connect' or excluded.after_connect is not distinct from core.schedules.after_connect)
             and (x <> 'after_setup' or excluded.after_setup) and (x <> 'trial' or excluded.trial))
         where core.schedules.module = excluded.module
         returning id, (xmax = 0) as created, cron, tz`,
        [ws, agentId, JSON.stringify(template), line.cron, line.tz, next, m.name, key, [...new Set([...routineNeeds(r.needs), ...needs])].sort(),
          first ? (r.after_connect ?? null) : null, first && r.after_setup === true, first && r.trial === true, paused],
      );
      const row = z.object({ id: z.string(), created: z.boolean(), cron: z.string().nullable(), tz: z.string().nullable() }).parse(up.rows[0] ?? refuse(`schedule ${key} belongs to another module`));
      if (first && event && !o.preview) {
        await syncRoutineSubscription(tx, ws, { routine: key, agent: AgentId.parse(agentId), filter: event.filter, schedule: row.id, now: o.now(), ...(event.history ? { history: true } : {}) });
      }
      const moved = (await o.seed(tx, ws, { kind: "schedule", schedule: row.id, field: "cron" }, line.cron)) === "written" && row.cron !== line.cron;
      const rezoned = (await o.seed(tx, ws, { kind: "schedule", schedule: row.id, field: "tz" }, line.tz)) === "written" && row.tz !== line.tz;
      if (tools) await narrowOpen(c, row.id, tools, !man.recipe);
      await o.seed(tx, ws, { kind: "schedule", schedule: row.id, field: "paused" }, paused);
      // The routine's model is the manifest's default: an owner's saved pick is kept and Reset returns to this one.
      await o.seed(tx, ws, { kind: "schedule", schedule: row.id, field: "model" }, r.model ?? null);
      // A changed cron or zone runs from now, from the pair stored after both seeds (an owner's saved one kept): missed
      // slots under the old one are not owed.
      if (!row.created && (moved || rezoned)) {
        const now = z.object({ cron: z.string().nullable(), tz: z.string().nullable() }).parse((await tx.query("select cron, tz from core.schedules where workspace_id = $1 and id = $2", [ws, row.id])).rows[0]);
        await tx.query("update core.schedules set next_at = $3, last_slot = null where workspace_id = $1 and id = $2", [ws, row.id, nextSlot(now.cron, now.tz, o.now())]);
      }
    }
  }
}

/** The module's ticks: one schedule line each, run from now when a line or zone changes, missed slots never owed. */
async function writeTicks(c: Load, m: LoadedModule, o: DeclOpts) {
  const { tx, ws } = c;
  const names: string[] = [];
  for (const [tname, t] of Object.entries(m.manifest.ticks ?? {})) {
    const at = `tick ${tname}`;
    const cron = t.schedule.trim().split(/\s+/).join(" ");
    const why = cronProblem(cron);
    if (why) refuse(`${at}: ${why}`);
    const tz = zoneOf(t.timezone, o, at);
    names.push(tname);
    await tx.query(
      `insert into core.module_ticks (workspace_id, module, name, cron, tz, next_at) values ($1, $2, $3, $4, $5, $6)
       on conflict (workspace_id, module, name) do update set cron = excluded.cron, tz = excluded.tz,
         next_at = case when core.module_ticks.cron = excluded.cron and core.module_ticks.tz = excluded.tz then core.module_ticks.next_at else excluded.next_at end`,
      [ws, m.name, tname, cron, tz, nextSlot(cron, tz, o.now())],
    );
  }
  await tx.query("delete from core.module_ticks where workspace_id = $1 and module = $2 and not (name = any($3))", [ws, m.name, names]);
}

// ---- Points ----

type Contribution = { point: string; id: string; entry: Record<string, unknown> };

// A point's schema, read from its owning module's file and checked as JSON Schema.
function pointSchema(owner: LoadedModule, point: string): z.ZodType {
  const decl = owner.manifest.points?.[point] ?? refuse(`module ${owner.name} declares no point ${point}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(inside(owner, decl.schema, `point ${owner.name}.${point}'s schema`), "utf8"));
  } catch (err) {
    if (err instanceof Refused) throw err;
    return refuse(`point ${owner.name}.${point}'s schema ${decl.schema} is not JSON: ${errText(err)}`);
  }
  try {
    return z.fromJSONSchema(z.record(z.string(), z.unknown()).parse(raw));
  } catch (err) {
    return refuse(`point ${owner.name}.${point}'s schema ${decl.schema} is not a JSON Schema the core reads: ${errText(err)}`);
  }
}

const entryProblem = (schema: z.ZodType, entry: unknown): string | undefined => {
  const r = schema.safeParse(entry);
  if (r.success) return undefined;
  const i = r.error.issues[0];
  return i ? `${i.path.join(".") || "entry"}: ${i.message}` : "does not match the point's schema";
};

// This module's contributions, each checked against its point's schema; one to a point of a module that is off is
// dropped when written `<module>.<point>?`.
function contributionsOf(m: LoadedModule, admitted: ReadonlyMap<string, LoadedModule>): Contribution[] {
  const out: Contribution[] = [];
  const seen = new Set<string>();
  for (const [raw, entries] of Object.entries(m.manifest.contributes ?? {})) {
    const [ownerName = "", point = ""] = bare(raw).split(".");
    const owner = admitted.get(ownerName);
    if (!owner) {
      if (optional(raw)) continue;
      refuse(`contributes to ${bare(raw)}, but module ${ownerName} is not loaded (write ${bare(raw)}? to contribute only while it is on)`);
    }
    const schema = pointSchema(owner ?? refuse("unreachable"), point);
    for (const e of entries) {
      if (seen.has(`${bare(raw)}\0${e.id}`)) refuse(`module ${m.name} contributes ${e.id} to ${bare(raw)} twice`);
      seen.add(`${bare(raw)}\0${e.id}`);
      const bad = entryProblem(schema, e);
      if (bad) refuse(`module ${m.name}'s contribution ${e.id} to ${bare(raw)} is refused: ${bad}`);
      out.push({ point: bare(raw), id: e.id, entry: e });
    }
  }
  return out;
}

// The contributions already-admitted modules make to this module's points, checked by its schemas, so an owner that
// publishes after its contributors still carries them. A refusal refuses this (the owner's) revision, naming both modules.
function adoptedContributions(owner: LoadedModule, admitted: ReadonlyMap<string, LoadedModule>, own: readonly Contribution[]): (Contribution & { contributor: string })[] {
  const out: (Contribution & { contributor: string })[] = [];
  const by = new Map<string, string>(own.map((c) => [`${c.point}\0${c.id}`, owner.name]));
  for (const x of [...admitted.values()].filter((a) => a.name !== owner.name).sort((a, b) => a.name.localeCompare(b.name))) {
    for (const [raw, entries] of Object.entries(x.manifest.contributes ?? {})) {
      const [ownerName = "", point = ""] = bare(raw).split(".");
      if (ownerName !== owner.name) continue;
      const schema = pointSchema(owner, point);
      for (const e of entries) {
        const key = `${bare(raw)}\0${e.id}`;
        const other = by.get(key);
        if (other) refuse(`module ${x.name}'s contribution ${e.id} to ${bare(raw)} is already module ${other}'s: give it another id`);
        by.set(key, x.name);
        const bad = entryProblem(schema, e);
        if (bad) refuse(`point ${bare(raw)}'s schema refuses module ${x.name}'s contribution ${e.id}: ${bad}`);
        out.push({ point: bare(raw), id: e.id, entry: e, contributor: x.name });
      }
    }
  }
  return out;
}

// A point owner's new schema must still accept what other modules contribute, or its revision is refused naming them.
async function recheckPointEntries(tx: Tx, ws: WorkspaceId, m: LoadedModule) {
  for (const point of Object.keys(m.manifest.points ?? {})) {
    const schema = pointSchema(m, point);
    const { rows } = await tx.query("select contributor, id, entry from core.module_contributions where workspace_id = $1 and point = $2 and contributor <> $3", [ws, `${m.name}.${point}`, m.name]);
    for (const r of rows) {
      const bad = entryProblem(schema, r.entry);
      if (bad) refuse(`point ${m.name}.${point}'s schema refuses module ${String(r.contributor)}'s contribution ${String(r.id)}: ${bad}`);
    }
  }
}

/** The entries contributed to one of the calling module's own points (`points.read`). */
export async function pointEntries(tx: Tx, ws: WorkspaceId, m: LoadedModule, point: string): Promise<{ contributor: string; id: string; entry: unknown }[]> {
  if (!m.manifest.points || !Object.hasOwn(m.manifest.points, point)) throw new Error(`point ${point} is not declared by module ${m.name}`);
  const { rows } = await tx.query("select contributor, id, entry from core.module_contributions where workspace_id = $1 and point = $2 order by id", [ws, `${m.name}.${point}`]);
  return rows.map((r) => z.object({ contributor: z.string(), id: z.string(), entry: z.unknown() }).parse(r));
}

// ---- Grants ----

type ToolRow = { tool: string; access: "read" | "write" | "destructive"; named: boolean; grants: GrantRule; alternates?: string[] };

// The tools a connection has now: the manifest of a module of this load that declares it, else the stored rows (the
// core's own tools, and a connection no loaded module declares); undefined when it has none. `dropping`: not the rows of a
// module of the load that no longer declares the connection (dropUndeclared removes them once it runs), for checks of what
// the load itself declares; until then the running revision still serves them to everyone else.
async function toolsOn({ tx, ws, all }: Pick<Load, "tx" | "ws" | "all">, connection: string, dropping = false): Promise<ToolRow[] | undefined> {
  // The manifest is the revision being loaded: its tools are visible before their owner publishes, and a tool it drops
  // is not granted mid-load from the previous revision's rows.
  for (const m of all.values()) {
    const decl = m.manifest.connections?.[connection];
    if (!decl) continue;
    const tools = toolsOf(decl);
    const families = decl.tools.alternates ?? {};
    return tools.length
      ? tools.map((t) => {
          const alternates = Object.hasOwn(families, t.tool) ? families[t.tool] : undefined;
          return { tool: t.tool, access: t.access, named: t.named, grants: t.grants, ...(alternates ? { alternates } : {}) };
        })
      : undefined;
  }
  const { rows } = await tx.query("select t.tool, t.access, t.grants from core.tools t left join core.connections c on c.workspace_id = t.workspace_id and c.name = t.connection where t.workspace_id = $1 and t.connection = $2 and not coalesce(c.module = any($3), false)", [ws, connection, dropping ? [...all.keys()] : []]);
  if (!rows.length) return undefined;
  // A service's own kernel tools come only by name, never with a broad `core: read` or `core: write`.
  return rows.map((r) => { const t = z.object({ tool: z.string(), access: z.enum(["read", "write", "destructive"]), grants: z.enum(["any", "owner", "none"]) }).parse(r); return { ...t, named: connection === "core" && OFFER_ONLY.includes(t.tool) }; });
}

/** Why an agent of `m` is granted a required connection that no admitted module declares, once admission is final. */
export async function uncoveredRequiredConnection(l: Load, m: LoadedModule): Promise<string | undefined> {
  for (const [key, a] of Object.entries(m.manifest.agents ?? {})) {
    for (const raw of Object.keys(a.connections ?? {})) {
      if (optional(raw)) continue;
      const connection = bare(raw);
      if (!(await toolsOn(l, connection, true))) return `agent ${key} is granted ${connection}, which no loaded module declares (write ${connection}? to grant it only while it is loaded)`;
    }
  }
  return undefined;
}

// `read`: the unnamed read tools; `write`: those and the write tools; a list: exactly those. Named and destructive tools
// come only by name.
function expand(connection: string, g: "read" | "write" | string[], tools: ToolRow[]): string[] {
  if (Array.isArray(g)) {
    const byTool = new Map(tools.map((t) => [t.tool, t]));
    const out = new Set<string>();
    for (const t of g) {
      const row = byTool.get(t);
      if (!row) return refuse(`${connection} has no tool ${t}`);
      if (row.grants !== "any") return refuse(`${connection}.${t} is granted by the owner directly, never by a manifest: remove it`);
      out.add(t);
      for (const alt of row.alternates ?? []) if (byTool.get(alt)?.grants === "any") out.add(alt);
    }
    return [...out];
  }
  // A named tool (a read listed once, or a service's own kernel tool) comes only by name, an owner-granted one only from the owner.
  return tools.filter((t) => !t.named && t.grants === "any" && (t.access === "read" || (g === "write" && t.access === "write"))).map((t) => t.tool);
}

/** The tools `<connection>: read` in a manifest grants that can run now (none the vendor changed under it); undefined while the connection has none loaded. */
export async function readsOf(l: Pick<Load, "tx" | "ws" | "all">, connection: string): Promise<string[] | undefined> {
  const tools = await toolsOn(l, connection);
  if (!tools) return undefined;
  const drifted = new Set((await l.tx.query("select tool from core.tools where workspace_id = $1 and connection = $2 and drift is not null", [l.ws, connection])).rows.map((r) => String(r.tool)));
  return expand(connection, "read", tools).filter((t) => !drifted.has(t));
}

// What a `read_only` agent never holds on a connection: every tool not declared a read. AidenHQ's own tools (`core`) stay.
const changing = (connection: string, held: string[], tools: ToolRow[]): string[] =>
  held.filter((t) => !grantCounts(true, connection, tools.find((x) => x.tool === t)?.access));

const AgentRow = z.object({ id: AgentId, key: z.string(), name: z.string(), module: z.string(), model: z.string(), effort: z.string().nullable(), enabled: z.boolean(), settler: z.boolean(), max_parallel: z.number(), template: z.string().nullable() });

/**
 * Seeds every module agent's grants again from its manifest's `connections` and every module's `default_grants`, for
 * every tier alike. Only what changed since the loader's last seed is written, and a grant no longer declared is retracted
 * through the same seed, so an owner's saved grant stays. `publishing`: the module whose revision this is; its own
 * agents' unresolvable grants refuse it, others' are left out until their connection loads.
 */
/** The agent keys a list setting names (`{ <field>: key }` entries or bare keys), as the install holds it, else the setting's default. */
async function listedAgents(tx: Tx, ws: WorkspaceId, owner: LoadedModule, l: { setting: string; field: string }): Promise<Set<string>> {
  const row = (await tx.query("select value from core.settings where workspace_id = $1 and key = $2", [ws, l.setting])).rows[0];
  const value: unknown = row ? row.value : owner.manifest.settings?.[l.setting]?.default;
  const keys = (Array.isArray(value) ? value : []).flatMap((e): string[] => {
    if (typeof e === "string") return [e];
    const k = z.object({ [l.field]: z.string() }).safeParse(e);
    return k.success ? [k.data[l.field] ?? ""] : [];
  });
  return new Set(keys);
}

/**
 * A grant list somebody saved is kept as saved, except for a tool the manifest declares that no saved list has ever covered: one
 * added after the list was made (or a seed that never reached it) is new to its owner, so it comes to the agent instead of
 * staying hidden for good. A tool a revision of the subject names, kept or left out, is a decision and stays as saved.
 */
async function restoreUnseen(tx: Tx, ws: WorkspaceId, agent: AgentId, connection: string, manifest: string[]) {
  await tx.query(
    `insert into core.grants (workspace_id, agent_id, connection, tool)
     select $1, $2, $3, t from unnest($4::text[]) t
     where not exists (
       select 1 from core.revision_changes c
       where c.workspace_id = $1 and c.subject_key = $5
         and ((jsonb_typeof(c.before) = 'array' and c.before ? t) or (jsonb_typeof(c.after) = 'array' and c.after ? t)))
     on conflict do nothing`,
    [ws, agent, connection, manifest, `grant:${agent}:${connection}`],
  );
}

type CarriedChange = { subject: Subject; key: string; before: unknown; after: unknown; rev: number };
type CarriedDecision = { subject: Subject; key: string; before: unknown; after: unknown; write: () => Promise<void>; changes: CarriedChange[] };

/** Records a decision carried from another agent on a subject the seed just wrote: its seeded default stays, the carried value
 *  takes effect, and later seeds keep it. The carried change joins the migration revision, so a later seed knows both sides. */
async function carryDecision(tx: Tx, ws: WorkspaceId, c: CarriedDecision): Promise<void> {
  await tx.query("insert into core.subject_revs (workspace_id, subject_key) values ($1, $2) on conflict do nothing", [ws, c.key]);
  const locked = z.object({ overridden: z.boolean() }).parse((await tx.query("select overridden from core.subject_revs where workspace_id = $1 and subject_key = $2 for update", [ws, c.key])).rows[0]);
  if (locked.overridden) return;
  await c.write();
  const rev = z.object({ rev: z.number() }).parse((await tx.query("update core.subject_revs set overridden = true, rev = rev + 1 where workspace_id = $1 and subject_key = $2 returning rev", [ws, c.key])).rows[0]).rev;
  c.changes.push({ subject: c.subject, key: c.key, before: c.before, after: c.after, rev });
}

/**
 * A module moved its calls to a newly created agent (`calls.migrate_from`): the owner's saved enablement and per-connection
 * grant restrictions on the old agent carry to the new one, and the calls' tools leave the old agent where its new declaration
 * no longer holds them. Other owner choices on the old agent stand.
 */
async function migrateCallsAgent(tx: Tx, ws: WorkspaceId, m: LoadedModule, move: { from: { id: AgentId; key: string }; to: { id: AgentId; key: string } }): Promise<void> {
  const { from, to } = move;
  const enabledSubject = (agent: AgentId) => `agent:${agent.toLowerCase()}:enabled`;
  const grantSubject = (agent: AgentId, connection: string) => `grant:${agent.toLowerCase()}:${connection}`;
  const saved = async (subject: string): Promise<boolean> => {
    const row = (await tx.query("select overridden from core.subject_revs where workspace_id = $1 and subject_key = $2", [ws, subject])).rows[0];
    return row !== undefined && z.object({ overridden: z.boolean() }).parse(row).overridden;
  };
  const tools = async (agent: AgentId, connection: string): Promise<string[]> =>
    (await tx.query("select tool from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 order by tool", [ws, agent, connection])).rows.map((r) => z.string().parse(r.tool));
  const changes: CarriedChange[] = [];

  if (await saved(enabledSubject(from.id))) {
    const fromRow = z.object({ enabled: z.boolean() }).parse((await tx.query("select enabled from core.agents where workspace_id = $1 and id = $2", [ws, from.id])).rows[0]);
    const toRow = z.object({ enabled: z.boolean() }).parse((await tx.query("select enabled from core.agents where workspace_id = $1 and id = $2", [ws, to.id])).rows[0]);
    await carryDecision(tx, ws, {
      subject: { kind: "agent", agent: to.id, field: "enabled" },
      key: enabledSubject(to.id),
      before: toRow.enabled,
      after: fromRow.enabled,
      write: async () => {
        await tx.query("update core.agents set enabled = $3 where workspace_id = $1 and id = $2", [ws, to.id, fromRow.enabled]);
      },
      changes,
    });
  }
  // A saved grant list on the old agent restricts the new one to what both the owner left and the new agent declares.
  const connections = new Set([
    ...Object.keys(m.manifest.agents?.[to.key]?.connections ?? {}).map(bare),
    ...Object.keys(m.manifest.calls?.tools ?? {}),
  ]);
  for (const connection of connections) {
    if (!(await saved(grantSubject(from.id, connection)))) continue;
    const want = await tools(to.id, connection);
    const keep = (await tools(from.id, connection)).filter((t) => want.includes(t));
    if (keep.length === want.length) continue;
    await carryDecision(tx, ws, {
      subject: { kind: "grant", agent: to.id, connection },
      key: grantSubject(to.id, connection),
      before: want,
      after: keep,
      write: async () => {
        await tx.query("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and not (tool = any($4::text[]))", [ws, to.id, connection, keep]);
        if (keep.length) {
          await tx.query(
            "insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, $3, x from unnest($4::text[]) x on conflict do nothing",
            [ws, to.id, connection, keep],
          );
        }
      },
      changes,
    });
  }
  if (changes.length) {
    const revision = randomUUID();
    await tx.query("insert into core.revisions (workspace_id, id, by, authority, via) values ($1, $2, $3, $4, $5)", [ws, revision, JSON.stringify({ kind: "system" }), "owner", "updater"]);
    for (const c of changes) {
      await tx.query(
        "insert into core.revision_changes (workspace_id, revision_id, subject_key, subject, before, before_inherited, after, rev) values ($1, $2, $3, $4, $5, $6, $7, $8)",
        [ws, revision, c.key, JSON.stringify(c.subject), JSON.stringify(c.before ?? null), true, JSON.stringify(c.after ?? null), c.rev],
      );
    }
  }
  // The calls' own tools are no longer the old agent's to hold, even where the owner saved a list that kept them.
  for (const [connection, listed] of Object.entries(m.manifest.calls?.tools ?? {})) {
    const seeded = (await tx.query("select tools from core.grant_seeds where workspace_id = $1 and agent_id = $2 and connection = $3", [ws, from.id, connection])).rows[0];
    const declared = seeded === undefined ? [] : z.array(z.string()).parse(seeded.tools);
    const held = await tools(from.id, connection);
    const gone = listed.filter((t) => held.includes(t) && !declared.includes(t));
    if (!gone.length) continue;
    await tx.query("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = any($4::text[])", [ws, from.id, connection, gone]);
    for (const t of gone) await revokePolicies(tx, ws, { agent: from.id, connection, tool: t });
    const subject = grantSubject(from.id, connection);
    await tx.query("insert into core.subject_revs (workspace_id, subject_key) values ($1, $2) on conflict do nothing", [ws, subject]);
    await tx.query("update core.subject_revs set rev = rev + 1 where workspace_id = $1 and subject_key = $2", [ws, subject]);
  }
}

/**
 * A tool a connection stops serving takes its grants with it, an owner's saved ones included: no agent keeps access on terms
 * nobody chose, and a tool that comes back starts ungranted. `byOwner`: the grants the owner gave directly stay (`owner_granted`). The grant subjects are locked in sorted order (as a settings save
 * takes them) and their revisions bumped, so a save racing this one is refused as changed.
 */
export async function retractGrants(tx: Tx, ws: WorkspaceId, connection: string, tools: string[], o: { byOwner?: "stay" } = {}): Promise<void> {
  if (!tools.length) return;
  const gone = "workspace_id = $1 and connection = $2 and tool = any($3::text[]) and not (by_owner and $4)";
  const holders = await tx.query(`select distinct agent_id from core.grants where ${gone}`, [ws, connection, tools, o.byOwner === "stay"]);
  const keys = holders.rows.map((x) => `grant:${z.string().parse(x.agent_id)}:${connection}`).sort();
  if (!keys.length) return;
  await tx.query("insert into core.subject_revs (workspace_id, subject_key) select $1, k from unnest($2::text[]) k on conflict do nothing", [ws, keys]);
  await tx.query("select 1 from core.subject_revs where workspace_id = $1 and subject_key = any($2::text[]) order by subject_key for update", [ws, keys]);
  await tx.query(`delete from core.grants where ${gone}`, [ws, connection, tools, o.byOwner === "stay"]);
  for (const tool of tools) await revokePolicies(tx, ws, { connection, tool });
  await tx.query("update core.subject_revs set rev = rev + 1 where workspace_id = $1 and subject_key = any($2::text[])", [ws, keys]);
}

export async function seedGrants(l: Load, seed: Seed, publishing?: LoadedModule) {
  const { tx, ws, admitted } = l;
  const rows = (await tx.query("select id, key, name, module, model, effort, enabled, settler, max_parallel, template from core.agents where workspace_id = $1 and module is not null order by key", [ws])).rows.map((r) => AgentRow.parse(r));
  const toolCache = new Map<string, ToolRow[] | undefined>();
  const tools = async (c: string) => {
    if (!toolCache.has(c)) toolCache.set(c, await toolsOn(l, c));
    return toolCache.get(c);
  };
  const desired = new Map<string, string[]>();
  const modules = [...admitted.keys()].sort();
  for (const a of rows) {
    // A team member holds what its template holds now (syncTeams), not what a declaration names.
    if (a.template) continue;
    const decl = admitted.get(a.module)?.manifest.agents?.[a.key];
    if (!decl) continue;
    const mine = publishing?.name === a.module;
    const held = new Map<string, Set<string>>();
    for (const [raw, g] of Object.entries(decl.connections ?? {})) {
      const c = bare(raw);
      const have = mine ? await toolsOn(l, c, true) : await tools(c);
      if (!have) {
        if (mine && !optional(raw)) refuse(`agent ${a.key} is granted ${c}, which no loaded module declares (write ${c}? to grant it only while it is loaded)`);
        continue;
      }
      let list: string[];
      try {
        list = expand(c, g, have);
        // The grant editor's own limit, so Reset and Undo can always restore the seeded list.
        if (list.length > 500) throw new Refused(`${c} grants ${list.length} tools; a grant holds at most 500`);
        const writes = decl.read_only ? changing(c, list, have) : [];
        if (writes.length) throw new Refused(`it is read_only, and ${c}.${writes.join(`, ${c}.`)} can change something: drop read_only or grant only reads`);
      } catch (err) {
        if (mine) throw new Refused(`agent ${a.key}: ${errText(err)}`);
        continue;
      }
      held.set(c, new Set([...(held.get(c) ?? []), ...list]));
    }
    // A tool's companions (its declaring module's `tools.companions`) come with it.
    for (const [c, ts] of held) {
      const companions = [...admitted.values()].map((m) => m.manifest.connections?.[c]?.tools?.companions).find((x) => x !== undefined) ?? {};
      for (const t of [...ts]) for (const x of companions[t] ?? []) if ((await tools(c))?.some((y) => y.tool === x && y.grants === "any")) ts.add(x);
    }
    // `web_search` is the declaration's own (model-tools' web grant is `unless: { fields: { web_search: disabled } }`).
    const view = { tools: new Set([...held].flatMap(([c, ts]) => [...ts].map((t) => `${c}.${t}`))), modules, fields: { profile: "crew", ...a, ...(decl.web_search ? { web_search: decl.web_search } : {}) } };
    for (const owner of admitted.values()) {
      for (const g of owner.manifest.default_grants ?? []) {
        if (g.listed && !(await listedAgents(tx, ws, owner, g.listed)).has(a.key)) continue;
        if (!applies({ ...(g.when ? { when: g.when } : {}), ...(g.unless ? { unless: g.unless } : {}) }, view)) continue;
        for (const t of g.tools) {
          const [c = "", tool = ""] = t.split(/\.(.*)/s);
          const have = await tools(c);
          if (!have?.some((x) => x.tool === tool && x.grants === "any")) continue;
          const ts = held.get(c) ?? new Set<string>();
          for (const x of expand(c, [tool], have)) ts.add(x);
          held.set(c, ts);
        }
      }
    }
    for (const [c, ts] of held) {
      const drop = decl.read_only ? new Set(changing(c, [...ts], (await tools(c)) ?? [])) : undefined;
      const list = [...ts].filter((t) => !drop?.has(t)).sort();
      if (list.length) desired.set(`${a.id}\0${c}`, list);
    }
  }
  // An agent whose module is in this load but not admitted yet keeps its seeded grants until its own publish: only a
  // module refused or gone loses them.
  if (publishing) await checkCallsAs(publishing, rows, desired, tools);
  const pending = new Set(rows.filter((a) => !admitted.has(a.module) && l.all.has(a.module)).map((a) => a.id));
  const seeded = (await tx.query("select agent_id, connection, tools from core.grant_seeds where workspace_id = $1", [ws])).rows.map((r) =>
    z.object({ agent_id: AgentId, connection: z.string(), tools: z.array(z.string()) }).parse(r),
  );
  const before = new Map(seeded.map((s) => [`${s.agent_id}\0${s.connection}`, s.tools]));
  // What seeding a grant would find already so (the same seeded value, nobody's save over it, the grants as listed) is not
  // written again: every module's publish seeds every module agent, so a load of sixty modules would write each one sixty times.
  const same = (a: unknown, b: string[]) => Array.isArray(a) && a.length === b.length && a.every((t, i) => t === b[i]);
  const seededRevs = new Map((await tx.query("select subject_key, seeded, overridden from core.subject_revs where workspace_id = $1 and subject_key like 'grant:%'", [ws])).rows.map((r) => [String(r.subject_key), r]));
  const heldNow = new Map<string, string[]>();
  for (const r of (await tx.query("select agent_id, connection, tool from core.grants where workspace_id = $1", [ws])).rows) {
    const k = `${String(r.agent_id)}\0${String(r.connection)}`;
    heldNow.set(k, [...(heldNow.get(k) ?? []), String(r.tool)]);
  }
  for (const [k, list] of desired) {
    // Seeded every load, so a default recorded before settings kept defaults is recorded now (seeding never bumps a revision).
    const [agent = "", connection = ""] = k.split("\0");
    const rev = seededRevs.get(`grant:${agent.toLowerCase()}:${connection}`);
    const settled = rev?.overridden === false && same(rev.seeded, list) && same(heldNow.get(k)?.sort(), list);
    const kept = !settled && (await seed(tx, ws, { kind: "grant", agent: AgentId.parse(agent), connection }, list)) === "kept";
    if (kept) await restoreUnseen(tx, ws, AgentId.parse(agent), connection, list);
    if (JSON.stringify(before.get(k)) === JSON.stringify(list)) continue;
    await tx.query("insert into core.grant_seeds (workspace_id, agent_id, connection, tools) values ($1, $2, $3, $4) on conflict (workspace_id, agent_id, connection) do update set tools = excluded.tools", [ws, agent, connection, list]);
  }
  for (const s of seeded) {
    if (desired.has(`${s.agent_id}\0${s.connection}`) || pending.has(s.agent_id)) continue;
    await seed(tx, ws, { kind: "grant", agent: s.agent_id, connection: s.connection }, []);
    await tx.query("delete from core.grant_seeds where workspace_id = $1 and agent_id = $2 and connection = $3", [ws, s.agent_id, s.connection]);
  }
  // Team members (the `teams` setting) copy their templates as every grant pass leaves them.
  await syncTeams(tx, ws, seed);
}

// A module's own calls outside an attempt run as its `calls.as` agent, through that agent's grants (authorizeAgent): when the
// module declares that agent, its seeded grants hold every tool `calls.tools` lists on a loaded connection, or each such call would be
// refused at run time. (An agent the module does not declare is refused at run time by name; the shipped modules' gate test
// holds each to an agent of its own.)
async function checkCallsAs(m: LoadedModule, rows: z.infer<typeof AgentRow>[], desired: Map<string, string[]>, tools: (c: string) => Promise<ToolRow[] | undefined>) {
  const as = m.manifest.calls?.as;
  if (as === undefined || !m.manifest.agents?.[as]) return;
  const agent = rows.find((a) => a.key === as && a.module === m.name && !a.template);
  if (!agent) return;
  for (const [c, listed] of Object.entries(m.manifest.calls?.tools ?? {})) {
    if (!(await tools(c))) continue;
    const held = new Set(desired.get(`${agent?.id}\0${c}`) ?? []);
    const missing = listed.filter((t) => !held.has(t));
    if (missing.length) refuse(`calls.tools.${c} lists ${missing.join(", ")}, which agent ${as} (calls.as) is not granted: grant it under the agent's connections`);
  }
}

// A skill names the tools its steps call (`tools:` in its frontmatter): an agent listing it must reach each one.
// A tool of an optional connection (`name?`) with no tools loaded is not checked: the connection's module is off, or
// not published yet (the order modules publish in, a hard cycle can force it, never refuses the agent).
async function checkSkillTools(l: Load, key: string, a: AgentDecl, skills: SkillIndex) {
  const { tx, ws } = l;
  if (!a.skills?.length) return;
  // What the manifest grants (the seeds just written) as well as what the agent holds now: a grant the owner saved, or one imported
  // from before the tool existed, is the owner's to edit and never refuses the module whose skill needs the tool.
  const { rows } = await tx.query(
    `select g.connection || '.' || g.tool as t from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id where g.workspace_id = $1 and a.key = $2
     union select s.connection || '.' || x as t from core.grant_seeds s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id, unnest(s.tools) as x where s.workspace_id = $1 and a.key = $2`,
    [ws, key],
  );
  const reach = new Set(rows.map((r) => String(r.t)));
  const loaded = new Map<string, boolean>();
  for (const conn of Object.keys(a.connections ?? {}).filter(optional).map(bare)) loaded.set(conn, (await toolsOn(l, conn, true)) !== undefined);
  const awaited = (conn: string) => loaded.get(conn) === false;
  for (const id of heldSkills(a.skills, skills)) {
    const file = skills.get(id)?.file;
    if (!file) continue;
    for (const t of skillTools(id, file)) {
      if (t.startsWith("core.") || reach.has(t) || awaited(t.split(".")[0] ?? "")) continue;
      refuse(`agent ${key} lists skill ${id}, which calls ${t}: grant ${key} that tool under connections, or drop the skill`);
    }
  }
}

/** Retracts what a refused or removed module declared: its routines, ticks, prompts, labels and contributions; its agents stop. */
export async function retractDeclarations(tx: Tx, ws: WorkspaceId, module: string) {
  await stampStandingModule(tx, ws, module);
  await tx.query("delete from core.schedules where workspace_id = $1 and module = $2", [ws, module]);
  await tx.query("delete from core.module_ticks where workspace_id = $1 and module = $2", [ws, module]);
  await tx.query("delete from core.module_prompts where workspace_id = $1 and module = $2", [ws, module]);
  await tx.query("delete from core.module_labels where workspace_id = $1 and module = $2", [ws, module]);
  await tx.query("delete from core.module_contributions where workspace_id = $1 and contributor = $2", [ws, module]);
  const off = await tx.query("update core.agents set enabled = false where workspace_id = $1 and module = $2 returning id", [ws, module]);
  for (const r of off.rows) await revokePolicies(tx, ws, { agent: AgentId.parse(r.id) });
  // Its offer rows stay (its agents are off, so nothing resolves): when the module returns, an offer already declared is not new.
}

// ---- Teams

// A team's members (the `teams` setting) as agents: each a copy of the template agent with the team's defaults, then its
// own fields, over it. Written when the template's module publishes and when the setting changes, through the loader's
// seed, so a field the owner saved on a member stays.

const TeamTemplate = z.object({
  id: AgentId,
  key: z.string(),
  module: z.string(),
  model: z.string(),
  effort: z.string().nullable(),
  skills: z.array(z.string()),
  description: z.string(),
  title: z.string(),
  handbook: z.string(),
  rules: z.string().nullable(),
  models: z.unknown(),
  max_parallel: z.coerce.number(),
  enabled: z.boolean(),
  reports_to: AgentId.nullable(),
  read_only: z.boolean(),
});

/** Writes every team's members; a member no longer listed stops. */
export async function syncTeams(tx: Tx, ws: WorkspaceId, seed: Seed): Promise<void> {
  const teams = await readTeams(tx, ws);
  const listed = new Map<string, string[]>();
  for (const team of Object.values(teams)) {
    const [mod = "", key = ""] = team.template.split(".");
    const got = (await tx.query("select id, key, module, model, effort, skills, description, title, handbook, rules, models, max_parallel, enabled, reports_to, read_only from core.agents where workspace_id = $1 and key = $2 and module = $3 and template is null", [ws, key, mod])).rows[0];
    // The template's module isn't loaded: its members wait for its publish.
    if (!got) continue;
    const tpl = TeamTemplate.parse(got);
    listed.set(`${mod}.${key}`, Object.keys(team.members));
    // A tool the owner grants directly (`by_owner`) is given to each member the same way, never copied.
    const grants = (await tx.query("select connection, array_agg(tool order by tool) as tools from core.grants where workspace_id = $1 and agent_id = $2 and not by_owner group by connection", [ws, tpl.id])).rows.map((r) =>
      z.object({ connection: z.string(), tools: z.array(z.string()) }).parse(r),
    );
    for (const [k, m] of Object.entries(team.members)) {
      // A null field is one left out: it inherits like an absent one.
      const set = (o: object | null | undefined) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== null && v !== undefined));
      const own: TeamMember = { ...set(team.defaults), ...set(m) };
      // A member key an earlier import left as a plain, disabled agent is adopted; an agent in use, or another module's, never.
      const up = await tx.query(
        `insert into core.agents (workspace_id, key, name, model, effort, skills, module, description, template) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (workspace_id, key) do update set model = excluded.model, effort = excluded.effort, skills = excluded.skills,
           module = excluded.module, template = excluded.template
         where (core.agents.module = excluded.module and core.agents.template = excluded.template) or (core.agents.module is null and core.agents.template is null and not core.agents.enabled)
         returning id`,
        [ws, k, own.name ?? k, tpl.model, tpl.effort, tpl.skills, tpl.module, tpl.description, tpl.key],
      );
      const row = up.rows[0];
      if (!row) continue;
      const id = AgentId.parse(row.id);
      const handbook = [tpl.handbook, own.handbook?.trim()].filter(Boolean).join("\n\n");
      // A member's own model or effort is its OpenRouter pick over the template's.
      const models = AgentModels.parse(tpl.models ?? {});
      const or = models.openrouter;
      // Only a concrete model: an effort alone over a role default (`role:…`) leaves the template's picks as they are.
      const base = own.model ?? or?.model ?? (tpl.model.startsWith("role:") ? undefined : tpl.model);
      const picks =
        (own.model || own.reasoning_effort) && base
          ? { ...models, openrouter: { model: base.replace(/^openrouter\//, ""), effort: own.reasoning_effort ?? or?.effort ?? tpl.effort ?? "high" } }
          : models;
      for (const [field, value] of [["name", own.name ?? k], ["models", picks], ["enabled", tpl.enabled], ["handbook", handbook], ["rules", tpl.rules], ["max_parallel", own.max_parallel ?? tpl.max_parallel], ["title", own.title?.trim() ?? tpl.title], ["description", own.description?.trim() ?? tpl.description]] as const)
        await seed(tx, ws, { kind: "agent", agent: id, field }, value);
      await tx.query("update core.agents set reports_to = $3, read_only = $4 where workspace_id = $1 and id = $2", [ws, id, tpl.reports_to, tpl.read_only]);
      for (const g of grants) await seed(tx, ws, { kind: "grant", agent: id, connection: g.connection }, g.tools);
      // Nothing beyond its template's connections: an adopted agent's own grants go.
      const held = (await tx.query("select distinct connection from core.grants where workspace_id = $1 and agent_id = $2", [ws, id])).rows.map((r) => String(r.connection));
      for (const c of held.filter((x) => !grants.some((g) => g.connection === x))) await seed(tx, ws, { kind: "grant", agent: id, connection: c }, []);
      // Whatever was saved on it before, a member holds no more than its template: an adopted agent's other grants go now.
      const removed = await tx.query("delete from core.grants g where g.workspace_id = $1 and g.agent_id = $2 and not exists (select 1 from core.grants t where t.workspace_id = $1 and t.agent_id = $3 and t.connection = g.connection and t.tool = g.tool) returning connection, tool", [ws, id, tpl.id]);
      for (const g of removed.rows) await revokePolicies(tx, ws, { agent: AgentId.parse(id), connection: String(g.connection), tool: String(g.tool) });
    }
  }
  // A member of a team that no longer lists it, or of a team that is gone, stops (it keeps its key and history).
  const { rows } = await tx.query("select id, key, module, template from core.agents where workspace_id = $1 and template is not null and enabled", [ws]);
  for (const r of rows.map((x) => z.object({ id: AgentId, key: z.string(), module: z.string(), template: z.string() }).parse(x))) {
    if (listed.get(`${r.module}.${r.template}`)?.includes(r.key)) continue;
    // Off whatever was saved on it: a member gone from its team takes no more work.
    await seed(tx, ws, { kind: "agent", agent: r.id, field: "enabled" }, false);
    await tx.query("update core.agents set enabled = false where workspace_id = $1 and id = $2", [ws, r.id]);
    await revokePolicies(tx, ws, { agent: AgentId.parse(r.id) });
  }
}

// ---- Offers (the services an agent gives people outside the team)

/** The longest brief a module may give an offer (characters): it rides into every bound run's context. */
const BRIEF_MAX = 4_000;

/** A tool's `outside` as its module or the kernel declares it: undefined when no loaded module declares the connection (it may be absent). */
function outsideOfTool(c: Pick<Load, "admitted">, connection: string, tool: string): { found: boolean; max?: "team" | "anyone" } {
  if (connection === "core" || connection === "web") {
    const row = [...localToolRows(), ...webToolRows()].find((r) => r.connection === connection && r.tool === tool);
    const max = ToolOutside.safeParse(row?.outside);
    return { found: true, ...(max.success ? { max: max.data.max } : {}) };
  }
  for (const x of c.admitted.values()) {
    const conn = x.manifest.connections?.[connection];
    if (conn) return { found: true, ...(conn.outside?.[tool] ? { max: conn.outside[tool].max } : {}) };
  }
  return { found: false };
}

/** Checks one module agent's offers and returns them as ceilings with their brief text. */
function checkOffers(c: Pick<Load, "admitted">, m: LoadedModule, key: string, a: AgentDecl): Map<string, Declared & { version: number; when: string; gate: string; context: string; brief: string }> {
  const out = new Map<string, Declared & { version: number; when: string; gate: string; context: string; brief: string }>();
  for (const [name, d] of Object.entries(a.offers ?? {})) {
    const at = `agent ${key}'s offer ${name}`;
    const brief = readFileSync(inside(m, d.brief, `${at}'s brief`), "utf8").trim();
    if (!brief) refuse(`${at}'s brief ${d.brief} is empty: say in a few lines what the agent does for the person who asks`);
    if (brief.length > BRIEF_MAX) refuse(`${at}'s brief ${d.brief} is ${brief.length} characters: keep it under ${BRIEF_MAX}`);
    for (const [use, cell] of Object.entries(d.uses)) {
      const dot = use.indexOf(".");
      const conn = use.slice(0, dot);
      const tool = use.slice(dot + 1);
      const o = outsideOfTool(c, conn, tool);
      // A connection no loaded module declares may only be absent for now (its module is off): its capability waits.
      if (!o.found) continue;
      if (!o.max) return refuse(`${at} uses ${use}, which declares no outside capability: add connections.${conn}.outside.${tool}, or drop it`);
      if (wider(cell, o.max)) refuse(`${at} lets ${use} reach ${cell}, wider than its outside.max ${o.max}: narrow the cell`);
    }
    out.set(name, { to: d.to, uses: d.uses, version: d.version, when: d.when, gate: d.gate, context: d.context, brief });
  }
  return out;
}

/**
 * Writes this revision's offers to `core.offers` and keeps the owner's cells from ever widening. Until the services are
 * introduced on the install (settleOffers: the first start with an offer), every offer opens with its module's defaults. After
 * it, a new offer starts off and a wider audience, wider cell or new capability keeps its old value, and one `info` line says so.
 */
async function writeOffers(c: Load, m: LoadedModule, agents: [string, AgentDecl][], preview: boolean): Promise<void> {
  const { tx, ws } = c;
  const opened = await introduced(tx, ws);
  const ids = new Map((await tx.query("select id, key, name from core.agents where workspace_id = $1 and module = $2 and template is null", [ws, m.name])).rows.map((r) => [String(r.key), { id: AgentId.parse(r.id), name: String(r.name) }]));
  const fresh: string[] = [];
  const held: string[] = [];
  const PrevRow = z.object({ to_: Tier, uses: z.record(z.string(), Cell) });
  const prevOf = (r: unknown): Declared | undefined => {
    const p = PrevRow.safeParse(r);
    return p.success ? { to: p.data.to_, uses: p.data.uses } : undefined;
  };
  const declared = agents.map(([key, a]) => ({ key, offers: checkOffers(c, m, key, a) }));
  for (const { key, offers } of declared) {
    // One agent per install speaks for the owner: another enabled agent's owner_addressed offer refuses this one.
    for (const [name, o] of offers) {
      if (o.when !== "owner_addressed") continue;
      const other = await tx.query("select a.key, a.module from core.offers x join core.agents a on a.workspace_id = x.workspace_id and a.id = x.agent_id where x.workspace_id = $1 and x.when_ = 'owner_addressed' and a.enabled and a.template is null and a.module <> $2", [ws, m.name]);
      if (other.rows[0]) refuse(`agent ${key}'s offer ${name} is owner_addressed, which agent ${String(other.rows[0].key)} (module ${String(other.rows[0].module)}) already is: one agent speaks for the owner`);
    }
  }
  for (const { key, offers } of declared) {
    const agent = ids.get(key);
    if (!agent) continue;
    const prev = new Map((await tx.query("select offer, version, to_, uses, gate, context, when_ from core.offers where workspace_id = $1 and agent_id = $2", [ws, agent.id])).rows.map((r) => [String(r.offer), r]));
    for (const [name, o] of offers) {
      const before = prev.get(name);
      const next: Declared = { to: o.to, uses: o.uses };
      if (opened) {
        const pin = pinFor(prevOf(before), next);
        await pinOffer(tx, ws, key, name, pin);
        if (Object.keys(pin).length) (before ? held : fresh).push(`${agent.name}: ${name.replace(/_/g, " ")}`);
      }
      await tx.query(
        `insert into core.offers (workspace_id, agent_id, offer, version, module, when_, to_, brief, gate, context, uses) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (workspace_id, agent_id, offer) do update set version = excluded.version, module = excluded.module, when_ = excluded.when_, to_ = excluded.to_, brief = excluded.brief, gate = excluded.gate, context = excluded.context, uses = excluded.uses`,
        [ws, agent.id, name, o.version, m.name, o.when, o.to, o.brief, o.gate, o.context, JSON.stringify(o.uses)],
      );
      // A narrower declaration ends what the wider one let through.
      const was = prevOf(before);
      const narrowed = before && was && (before.version !== o.version || wider(was.to, o.to) || before.gate !== o.gate || before.context !== o.context || Object.entries(was.uses).some(([t, cell]) => (o.uses[t] ?? "off") !== cell));
      if (narrowed) await revokeOffer(tx, ws, key, name);
    }
    const gone = [...prev.keys()].filter((n) => !offers.has(n));
    for (const n of gone) {
      await tx.query("delete from core.offers where workspace_id = $1 and agent_id = $2 and offer = $3", [ws, agent.id, n]);
      await revokeOffer(tx, ws, key, n);
    }
  }
  // An agent this revision no longer declares gives nothing.
  await tx.query("delete from core.offers where workspace_id = $1 and module = $2 and agent_id not in (select id from core.agents where workspace_id = $1 and module = $2 and key = any($3))", [ws, m.name, declared.map((d) => d.key)]);
  if ((fresh.length || held.length) && TIER[m.tier].ownerNotices && !preview) {
    const text = [
      fresh.length ? `${fresh.length === 1 ? "A new service your agents could offer people outside your team is" : "New services your agents could offer people outside your team are"} off until you turn ${fresh.length === 1 ? "it" : "them"} on: ${fresh.join("; ")}.` : "",
      held.length ? `A module widened who may use ${held.join("; ")}: it stays as you had it until you widen it.` : "",
      "Open the agent's page to choose.",
    ].filter(Boolean).join(" ");
    await recordNotice(tx, ws, { source: "core", key: `services:available:${m.name}:${sha256(text).slice(0, 16)}`, actor: { kind: "system" }, notice: { kind: "info", text } });
  }
}

/** The audience a person reads: who may use a service. */
const WHO = { team: "your team", anyone: "anyone" } as const;

/**
 * The boot's last pass: the first start with at least one offer opens them all with their module defaults (they already stand
 * so: no owner narrowing) and, on an install already set up, says so once; from then on a new offer starts off (writeOffers). With no offer nothing is marked,
 * so the release that ships the first offers is the one that opens them.
 */
export async function settleOffers(tx: Tx, ws: WorkspaceId): Promise<void> {
  if (await introduced(tx, ws)) return;
  const { rows } = await tx.query("select a.id, a.name from core.agents a where a.workspace_id = $1 and a.enabled and a.template is null and exists (select 1 from core.offers o where o.workspace_id = a.workspace_id and o.agent_id = a.id) order by a.name", [ws]);
  const lines: string[] = [];
  for (const r of rows) for (const s of await offerStates(tx, ws, AgentId.parse(r.id))) lines.push(`${String(r.name)}: ${s.name.replace(/_/g, " ")} (${WHO[s.now.to]})`);
  if (!lines.length) return;
  const text = `Your agents now offer services to people outside your team, each to the audience shown: ${lines.join("; ")}. Open an agent's page to narrow or switch one off.`;
  // The notice is news to an install that existed before services did. On a new one they are just how it is.
  const onboarded = (await tx.query("select 1 from core.workspaces where id = $1 and onboarded_at is not null", [ws])).rows.length > 0;
  if (onboarded) await recordNotice(tx, ws, { source: "core", key: "services:introduced", actor: { kind: "system" }, notice: { kind: "info", text } });
  await markIntroduced(tx, ws);
}

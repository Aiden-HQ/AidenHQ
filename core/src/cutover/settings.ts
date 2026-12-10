import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { nextSlot } from "../schedule/index.ts";
import { scheduleCrons } from "./port-schedule.ts";
import pg from "pg";
import { z } from "zod";
import { AgentId } from "../kinds/index.ts";
import { HOST_KEYS, typeOf, type Change, type Settings, type SettingDecl } from "../settings/index.ts";
import type { Subject } from "../settings/index.ts";
import { listed } from "./idmap.ts";
import { withSqlite } from "./legacy.ts";
import { TOOL_RENAMES } from "./map.ts";
import { AGENT_DROPPED, HEARTBEAT_HOURS, checkInCron } from "./port-map.ts";
import type { Counts, StepCtx } from "./step.ts";

// Plan Decision 8: only what differs from the new manifests' defaults is saved (`via: "import"`). Saving every value
// would mark every subject `overridden`, and no later manifest change would ever reach it again. Everything dropped or
// refused is listed in the import report, so an owner setting never disappears quietly.

const BY = { kind: "system" } as const;
const empty = (): Counts => ({ legacy: 0, imported: 0, dropped: {} });
const dropped = (c: Counts, why: string) => void (c.dropped[why] = (c.dropped[why] ?? 0) + 1);

/** Saves `value` for one subject when it differs from what the new core holds now; returns whether a revision was written. */
export async function saveIfDiffers(ctx: StepCtx, subject: Subject, value: unknown): Promise<"saved" | "same" | { refused: string } | { missing: true }> {
  const s = ctx.settings;
  const [cur] = await s.read(ctx.ws, [subject]);
  if (!cur) return { missing: true };
  if (isDeepStrictEqual(cur.value, value)) return "same";
  const change: Change = { subject, value, base: cur.rev };
  const saved = await s.save(ctx.ws, { changes: [change], by: BY, authority: "owner", via: "import" });
  return "kind" in saved ? { refused: saved.why } : "saved";
}

// ---- legacy files

const ModulesJson = z.array(z.object({ name: z.string(), enabled: z.boolean() }));
const Instance = z.object({ product_fork: z.unknown().optional(), modules: z.array(z.unknown()).nullish(), settings: z.record(z.string(), z.unknown()).optional(), apps: z.record(z.string(), z.unknown()).optional(), teams: z.record(z.string(), z.unknown()).nullish(), overrides: z.object({ agents: z.record(z.string(), z.record(z.string(), z.unknown()).nullish()).nullish(), routines: z.record(z.string(), z.object({ schedules: z.array(z.unknown()).nullish() }).loose().nullish()).nullish() }).loose().nullish() });
export const GrantsJson = z.object({
  agents: z.record(z.string(), z.object({ key: z.string(), tools: z.record(z.string(), z.array(z.string())).default({}) })).default({}),
  routine_keys: z.record(z.string(), z.string()).default({}),
});
/** The connections legacy had: the compiled config's `mcp_servers` and every connection a legacy agent held tools on. */
export function legacyConnections(root: string, legacy: z.infer<typeof GrantsJson>): Set<string> {
  const file = join(root, "config/paperclip.yaml");
  const installed = z.object({ mcp_servers: z.record(z.string(), z.unknown()).optional() }).parse(existsSync(file) ? Bun.YAML.parse(readFileSync(file, "utf8")) : {});
  return new Set([...Object.keys(installed.mcp_servers ?? {}), ...Object.values(legacy.agents).flatMap((g) => Object.keys(g.tools))]);
}
/**
 * The tools each connection offered in legacy, from every `modules/<name>/module.yaml` of the legacy checkout and of the instance
 * repository: read, write, destructive and named tools alike. A connection absent here is one legacy's files do not describe.
 */
export function legacyOffered(root: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const dirs = [join(root, "modules"), ...[instanceDir(root)].flatMap((d) => (d ? [join(d, "modules")] : []))];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const file = join(dir, name, "module.yaml");
      if (!existsSync(file)) continue;
      const doc = z.object({ connections: z.record(z.string(), z.object({ tools: z.record(z.string(), z.unknown()).optional() }).loose()).optional() }).loose().safeParse(Bun.YAML.parse(readFileSync(file, "utf8")));
      if (!doc.success) continue;
      for (const [connection, c] of Object.entries(doc.data.connections ?? {})) {
        const set = out.get(connection) ?? new Set<string>();
        for (const list of Object.values(c.tools ?? {})) if (Array.isArray(list)) for (const t of list) if (typeof t === "string") set.add(t);
        out.set(connection, set);
      }
    }
  }
  return out;
}
const RENAME_TARGETS = new Set(Object.values(TOOL_RENAMES));
/**
 * A tool the manifest gives that legacy's own definition of the connection never offered, and that no legacy tool was renamed into:
 * new in the core, so an owner's list (made before it existed) cannot have left it out. The import keeps it granted and the
 * verification accepts it.
 */
export const newInCore = (offered: Map<string, Set<string>>, connection: string, tool: string): boolean => {
  const old = offered.get(connection);
  return old !== undefined && !old.has(tool) && !RENAME_TARGETS.has(key(connection, tool));
};
const RENAMED_CONNECTIONS: Record<string, string> = { "server-manager": "server_manager" };
/**
 * The grants the owner made themselves: an agent's connection that `overrides.agents.<key>.connections` names (a `name?` key is
 * the connection `name`). Everything else in legacy's compiled grants is the legacy modules' own default, which the new
 * manifests replace, so a tool they give an agent that legacy never did (an Engineer's PR tools, which legacy ran through its
 * runner) is not held back by a copy of the old default saved as the owner's.
 */
export function ownerGrants(root: string): Set<string> {
  const agents = readInstance(root)?.overrides?.agents ?? {};
  const out = new Set<string>();
  for (const [key, o] of Object.entries(agents)) {
    const c = o?.["connections"];
    // The legacy compiler read an override under a renamed connection's new name (scripts/modules.ts RENAMED_CONNECTIONS).
    if (c && typeof c === "object" && !Array.isArray(c)) for (const name of Object.keys(c)) out.add(`${key}\0${RENAMED_CONNECTIONS[name] ?? name.replace(/\?$/, "")}`);
  }
  return out;
}
/** The `ci_runners` value the cutover verb passes: space-separated `org:count` (the verb's own check is the same). */
export const CI_RUNNERS = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}:[1-9][0-9]{0,2}( [A-Za-z0-9][A-Za-z0-9-]{0,38}:[1-9][0-9]{0,2})*$/;
/** Legacy settings whose default the new core changed: an install that never set one ran legacy's default, which is carried. */
export const LEGACY_DEFAULTS: Record<string, unknown> = { primer_mode: "self-host" };
/** Legacy settings the new core declares under another name: the product repo is the github module's own (legacy's `@product`
 * runner grant and the product-bug destination alike). */
const SETTING_RENAMES: Record<string, string> = { product_repo: "github_product_repo" };
/** Legacy settings the new core deliberately has no setting for, each with why (listed in the report instead of the generic reason). */
const SETTING_DROPPED: Record<string, string> = {
  primer_host: "legacy's shared host for Primer (people beyond the admins) is not ported: the self-hosted Primer opens for admins at the board's own host name (docs/design/app-doors.md)",
  primer_host_aud: "legacy's shared host for Primer (people beyond the admins) is not ported: the self-hosted Primer opens for admins at the board's own host name (docs/design/app-doors.md)",
};
/**
 * A legacy value in the form its setting is declared in: a list where the setting is one text (a comma-separated line) and the
 * reverse, whichever the legacy compiler accepted. Any other value passes through; the setting's own check refuses what does not fit.
 */
function fitDeclared(value: unknown, d: SettingDecl): unknown {
  const type = typeOf(d);
  const scalar = (x: unknown) => typeof x === "string" || typeof x === "number";
  if (type === "string" && Array.isArray(value) && value.every(scalar)) return value.join(",");
  if (type === "array" && typeof value === "string") return value.split(",").map((x) => x.trim()).filter(Boolean);
  return value;
}

/** Legacy settings whose value changed shape in the new core: each converts legacy's value, and a value that is not legacy's shape
 * passes through unchanged (the setting's own check then refuses it, listed in the report). The github module's `maintainer_repos`
 * was a bare list of entries in legacy and is `{ repos: [...] }` now; the module's validate hook checks every entry on save. */
const SETTING_SHAPES: Record<string, (v: unknown) => unknown> = {
  maintainer_repos: (v) => (Array.isArray(v) ? { repos: v.map(legacyRepoEntry) } : v),
};
/** The forms legacy's parser read as the default or as text, which the new one refuses: a null `actions` or cap, a non-string `fix_label` (legacy took `String(value)`). */
function legacyRepoEntry(e: unknown): unknown {
  if (!e || typeof e !== "object" || Array.isArray(e)) return e;
  // as: a legacy entry is a plain YAML mapping, checked above; its fields are only moved, never read as a type
  const { actions, triage_cap_per_author_day: cap, fix_label: label, ...rest } = e as Record<string, unknown>;
  return { ...rest, ...(actions == null ? {} : { actions }), ...(cap == null ? {} : { triage_cap_per_author_day: cap }), ...(label === undefined ? {} : { fix_label: String(label) }) };
}
/** Legacy `settings.edge` fields the new core keeps as settings of its own, each as that setting's value. */
const EDGE_SETTINGS: Record<string, [string, (v: unknown) => unknown]> = {
  identity: ["app_identity", (v) => v],
  team_domain: ["access_team", (v) => v],
  // { host, aud? } in both (legacy's password mode allowed a null aud: none): the host the gate lists My apps on.
  my_apps: ["my_apps", (v) => (v && typeof v === "object" && !Array.isArray(v) && "aud" in v && v.aud == null ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "aud")) : v)],
  // { address, port } in legacy, `<address>:<port>` in the new core (a value that isn't legacy's shape is refused as it is).
  front: ["app_front", (v) => { const f = z.object({ address: z.string(), port: z.number() }).safeParse(v); return f.success ? `${f.data.address}:${f.data.port}` : v; }],
  // `true` or absent in legacy (compile refused anything else).
  previews: ["app_previews", (v) => v === true],
  // { email, apps } in both: the identity app_page_canary signs in as, and the shared apps it may open.
  test_user: ["test_user", (v) => v],
};
/** Legacy's model step state: the provider and its picks (the rest is the sign-in's own state). */
const PROVIDER_STATE = "data/kernel/provider.json";
const ProviderState = z.object({ provider: z.string(), picks: z.record(z.string(), z.unknown()).default({}) }).loose();
/** Host settings the cutover verb does not carry, saved like any setting (the host follows the saved value): legacy read
 * `auto_update` as on unless it was "off". */
const HOST_CARRIED: Record<string, (v: unknown) => unknown> = { timezone: (v) => v, auto_update: (v) => (v === "off" ? "off" : "on") };
/** Why each other `edge` field is not carried. */
const EDGE_DROPPED: Record<string, string> = {
  tunnel_id: "legacy's own Cloudflare tunnel for shared apps: the new core runs a tunnel only in its cloudflare exposure, linked by the owner",
};

export const readJson = <T>(path: string, schema: z.ZodType<T>): T | undefined => (existsSync(path) ? schema.parse(JSON.parse(readFileSync(path, "utf8"))) : undefined);

/**
 * The instance checkout the legacy compile read: `AIDENHQ_INSTANCE_DIR` from the legacy root's `.env`, relative to the root
 * when it is not absolute (a staged copy names its own `instance` folder).
 */
export function instanceDir(root: string): string | undefined {
  const dir = legacyEnv(root, "AIDENHQ_INSTANCE_DIR");
  return dir ? resolve(root, dir) : undefined;
}
/** A value of the legacy root's `.env` (the last assignment, unquoted); undefined when unset or empty. */
export function legacyEnv(root: string, name: string): string | undefined {
  const env = join(root, ".env");
  if (!existsSync(env)) return undefined;
  const m = [...readFileSync(env, "utf8").matchAll(new RegExp(`^\\s*${name}=(.*)$`, "gm"))].pop();
  // A quoted value is what the quotes hold; an unquoted one ends at an inline ` #` comment (as Compose reads it).
  const raw = m?.[1]?.trim() ?? "";
  const quoted = /^(["'])(.*)\1(?:\s+#.*)?$/.exec(raw);
  return (quoted ? quoted[2] : raw.replace(/\s+#.*$/, ""))?.trim() || undefined;
}
/** The repositories legacy's kernel read from its `.env`, as the core's settings: the instance repo (`instance_repo`) and the
 * product repo (`github_product_repo`, unless instance.yaml's `product_repo` already carries it). The agents org is
 * `github_fleet_org`, carried with the instance's other settings. */
export const ENV_REPO_SETTINGS: [setting: string, env: string, unless?: string][] = [["instance_repo", "AIDENHQ_INSTANCE_REPO"], ["github_product_repo", "AIDENHQ_PRODUCT_REPO", "product_repo"]];
// ---- teams

export const readInstance = (root: string) => {
  const dir = instanceDir(root);
  return dir && existsSync(join(dir, "instance.yaml")) ? Instance.parse(Bun.YAML.parse(readFileSync(join(dir, "instance.yaml"), "utf8")) ?? {}) : undefined;
};

/**
 * instance.yaml `teams` as the `teams` setting, before the agents and tasks: saving it writes the members as agents of
 * their template's module, so the agents step maps each legacy member to its own row and its open tasks keep it.
 */
export async function teamsFinal(ctx: StepCtx): Promise<Counts> {
  const counts = empty();
  const teams = readInstance(ctx.src.root)?.teams;
  if (!teams) return counts;
  counts.legacy = Object.keys(teams).length;
  // A team whose template no new-core module declares is listed and left out; the rest carry. Legacy's `caps` is gone
  // (one install spend limit).
  const value: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(teams)) {
    const t = z.object({ template: z.string() }).loose().safeParse(raw);
    const [module = "", key = ""] = t.success ? t.data.template.split(".") : [];
    const found = t.success && (await ctx.owner.pool.query("select 1 from core.agents where workspace_id = $1 and key = $2 and module = $3 and template is null", [ctx.ws, key, module])).rowCount;
    if (!t.success || !found) {
      await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "team", ref: name, why: "its template is no new-core module agent: not carried" }));
      dropped(counts, "no_template");
      continue;
    }
    value[name] = Object.fromEntries(Object.entries(t.data).filter(([f]) => f !== "caps"));
  }
  if (!Object.keys(value).length) return counts;
  const r = await saveIfDiffers(ctx, { kind: "setting", key: "teams" }, value);
  if (r === "saved" || r === "same") counts.imported = Object.keys(value).length;
  else {
    const why = "refused" in r ? r.refused : "the core declares no teams setting";
    await ctx.owner.tx((tx) => listed(tx, ctx.ws, ctx.stage, { kind: "setting", ref: "teams", why }));
    counts.dropped.refused = (counts.dropped.refused ?? 0) + Object.keys(value).length;
  }
  return counts;
}

/** Legacy `overrides.agents` fields the new core holds as the agent's own field of the same name. */
const AgentField = z.enum(["name", "title", "description", "max_parallel"]);
/** Why each legacy override the new core has no place for is not carried (port-map's reasons for the same agent keys). */
const OVERRIDE_DROPPED: Record<string, string> = {
  ...AGENT_DROPPED,
  handbook_fork: "forks are dropped in the new core, which runs the module's handbook (the instance's rules for the agent are carried)",
};
const AgentRow = z.object({ id: AgentId, model: z.string(), effort: z.string().nullable(), skills: z.array(z.string()).nullable(), models: z.unknown() });

/**
 * An instance's own `overrides.agents.<key>` fields carry as the agent's own overrides (the module's value stays its Reset
 * default): its name, title, description and max_parallel; its model and reasoning effort as its OpenRouter pick (legacy ran
 * OpenRouter only); its heartbeat as its check-in's time or pause. Its skills were added by the instance's library, which the
 * local-modules step ported: a skill change not in effect on the agent is listed. Every other field is listed with why. After the
 * teams step, so a team member's fields land on its row; `connections` is the grants step's.
 */
export async function agentOverridesFinal(ctx: StepCtx): Promise<Counts> {
  const counts = empty();
  const issues: { ref: string; why: string }[] = [];
  const agents = readInstance(ctx.src.root)?.overrides?.agents ?? {};
  /** Saves each change in turn; the first refusal is why the field is not carried. */
  const save = async (...changes: [Subject, unknown][]): Promise<string | undefined> => {
    for (const [subject, value] of changes) {
      const r = await saveIfDiffers(ctx, subject, value);
      if (r !== "saved" && r !== "same") return "refused" in r ? r.refused : "the core has no such field";
    }
    return undefined;
  };
  // `overrides.all.skills` was the skills every agent got: the `agent_skills_all` setting now.
  const every = z.object({ skills: z.object({ add: z.array(z.string()).default([]), remove: z.array(z.string()).default([]) }).nullish() }).loose().nullish().catch(undefined).parse(readInstance(ctx.src.root)?.overrides?.["all"])?.skills;
  if (every) {
    counts.legacy++;
    const why = await save([{ kind: "setting", key: "agent_skills_all" }, every.add]);
    if (why === undefined && !every.remove.length) counts.imported++;
    else {
      issues.push({ ref: "overrides.all.skills", why: why ?? `remove ${every.remove.join(", ")}: the new core has no skill removal for every agent` });
      dropped(counts, "not_carried");
    }
  }
  for (const [key, raw] of Object.entries(agents)) {
    const fields = raw ?? {};
    const found = (await ctx.owner.pool.query("select id, model, effort, skills, models from core.agents where workspace_id = $1 and key = $2", [ctx.ws, key])).rows[0];
    const row = found ? AgentRow.parse(found) : undefined;
    for (const [field, value] of Object.entries(fields)) {
      // The model and its effort are one pick, carried on the model when both are set; connections are the grants step's.
      if (field === "connections" || value == null || (field === "reasoning_effort" && fields.model != null)) continue;
      counts.legacy++;
      const why = !row ? "the core has no such agent" : await carryOverride(ctx, key, row, field, value, fields, save);
      if (why === undefined) counts.imported++;
      else {
        issues.push({ ref: `overrides.agents.${key}.${field}`, why });
        dropped(counts, row ? "not_carried" : "no_agent");
      }
    }
  }
  await ctx.owner.tx(async (tx) => {
    for (const i of issues) await listed(tx, ctx.ws, ctx.stage, { kind: "setting", ...i });
  });
  return counts;
}

/** One override field onto the agent: undefined when it is in effect, else why not. */
async function carryOverride(ctx: StepCtx, key: string, row: z.infer<typeof AgentRow>, field: string, value: unknown, fields: Record<string, unknown>, save: (...changes: [Subject, unknown][]) => Promise<string | undefined>): Promise<string | undefined> {
  const own = AgentField.safeParse(field);
  if (own.success) return save([{ kind: "agent", agent: row.id, field: own.data }, typeof value === "string" ? value.trim() : value]);
  if (field === "model" || field === "reasoning_effort") {
    const model = String(fields.model ?? row.model).replace(/^openrouter\//, "");
    if (model.startsWith("role:")) return `the agent runs its role's pick (${model}): choose its model in the agent's Models`;
    const picks = z.record(z.string(), z.unknown()).catch({}).parse(row.models);
    return save([{ kind: "agent", agent: row.id, field: "models" }, { ...picks, openrouter: { model, effort: String(fields.reasoning_effort ?? row.effort ?? "high") } }]);
  }
  if (field === "heartbeat") {
    const hours = value === true ? 4 : value === false ? 0 : typeof value === "number" && HEARTBEAT_HOURS.includes(value) ? value : undefined;
    if (hours === undefined) return `${JSON.stringify(value)} is not true, false or a number of hours dividing 24`;
    const [line] = (await ctx.owner.pool.query("select id from core.schedules where workspace_id = $1 and agent_id = $2 and key ~ ('^[a-z0-9_-]+\\.' || $3 || '-check-in$')", [ctx.ws, row.id, key])).rows;
    if (!line) return "the agent has no check-in in the new core";
    const schedule = z.uuid().parse(line.id);
    return hours ? save([{ kind: "schedule", schedule, field: "cron" }, checkInCron(key, hours)], [{ kind: "schedule", schedule, field: "paused" }, false]) : save([{ kind: "schedule", schedule, field: "paused" }, true]);
  }
  if (field === "skills") {
    const s = z.object({ add: z.array(z.string()).default([]), remove: z.array(z.string()).default([]) }).catch({ add: [], remove: [] }).parse(value);
    // The skills every agent gets join the agent's own: one removed there is still the agent's.
    const [every] = await ctx.settings.read(ctx.ws, [{ kind: "setting", key: "agent_skills_all" }]);
    const has = new Set([...(row.skills ?? []), ...z.array(z.string()).catch([]).parse(every?.value)]);
    const off = [...s.add.filter((id) => !has.has(id)), ...s.remove.filter((id) => has.has(id))];
    return off.length ? `${off.join(", ")}: the new core adds a skill to an agent through a module's agent_skills (a library skill: the instance library's, which the agent changes with library_change), not an override` : undefined;
  }
  return `${JSON.stringify(value)}: ${OVERRIDE_DROPPED[field] ?? "the new core has no such agent field"}`;
}

// ---- organisation

const BOARD = "data/board/board.sqlite";

/**
 * The tail step before the credentials: the organisation legacy's board had chosen becomes the `organisation` setting. Saving it
 * runs the one switch, which writes the catalogue's shared clients into the vault (setting them aside as there being no own
 * value yet). The credentials step then carries what legacy's vault held: an organisation's client is the same value (nothing
 * changes), an own app the owner pasted over it is saved as the owner's own value, as it was in legacy.
 */
export async function organisationTail(ctx: StepCtx): Promise<Counts> {
  const counts = empty();
  const id = await withSqlite(ctx.src.root, [BOARD], async (dbs) => dbs.get(BOARD)?.rows(z.object({ value: z.string() }), "select value from meta where key = 'organisation'")[0]?.value);
  if (!id) return counts;
  counts.legacy = 1;
  const r = await saveIfDiffers(ctx, { kind: "setting", key: "organisation" }, id);
  if (r === "saved" || r === "same") counts.imported = 1;
  else {
    const why = "refused" in r ? r.refused : "the core declares no organisation setting";
    await ctx.owner.tx((tx) => listed(tx, ctx.ws, "tail", { kind: "setting", ref: "organisation", why: `${id}: ${why}; choose it again in Settings → Connections` }));
    dropped(counts, "refused");
  }
  return counts;
}

// ---- module enablement and owner settings

export async function settingsFinal(ctx: StepCtx): Promise<Counts> {
  const { owner, ws, src } = ctx;
  const s = ctx.settings;
  const counts = empty();
  const issues: { kind: string; ref: string; why: string }[] = [];
  const list = (kind: string, ref: string, why: string, drop: string) => (issues.push({ kind, ref, why }), dropped(counts, drop));
  // A value saved, or one the new core already holds, is carried; a refused or undeclared one is listed with why.
  const carry = (r: Awaited<ReturnType<typeof saveIfDiffers>>, kind: string, ref: string, prefix = "") => {
    if (r === "saved" || r === "same") counts.imported++;
    else if ("refused" in r) list(kind, ref, `${prefix}${r.refused}`, "refused");
    else list(kind, ref, `${prefix}no module declares this ${kind} in the new core: not carried`, "unknown_key");
  };

  const modules = readJson(join(src.root, "config/modules.json"), ModulesJson) ?? [];
  for (const m of modules) {
    counts.legacy++;
    const subject: Subject = { kind: "module", module: m.name };
    // A local module the cutover left off stays off and is listed already, with its reason (local-modules.ts).
    if ((await owner.pool.query("select 1 from cutover.report where workspace_id = $1 and kind = 'local_module' and ref = $2", [ws, m.name])).rowCount) {
      dropped(counts, "local_module");
      continue;
    }
    const [cur] = await s.read(ws, [subject]);
    if (!cur) {
      if (m.enabled) list("module", m.name, "no module of this name in the new core: not enabled", "no_module");
      else dropped(counts, "no_module");
      continue;
    }
    const value = z.object({ on: z.boolean() }).loose().parse(cur.value);
    carry(await saveIfDiffers(ctx, subject, { ...value, on: m.enabled }), "module", m.name);
  }

  const dir = instanceDir(src.root);
  const instance = readInstance(src.root);
  const catalog = s.catalog(ws);
  // A legacy default the new core does not share is carried as the value legacy ran (its self-hosted Primer).
  const legacySettings: Record<string, unknown> = { ...LEGACY_DEFAULTS, ...(instance?.settings ?? {}) };
  // Legacy's per-channel approval settings (WhatsApp's and the Telegram bot's `<channel>_decide`) are one setting in the new core,
  // `push_decide`, that every channel's Approve and Reject obey: it takes the narrowest of legacy's, so no channel decides more.
  const RANK = ["none", "standard", "all"];
  for (const k of CHANNEL_DECIDE) {
    const v = legacySettings[k];
    if (v === undefined) continue;
    delete legacySettings[k];
    const was = String(legacySettings.push_decide ?? catalog.decl("push_decide")?.decl.default ?? "all");
    if (!RANK.includes(String(v)) || !RANK.includes(was)) {
      list("setting", k, "not carried: not a value push_decide takes (all, standard or none)", "folded");
      continue;
    }
    const narrowest = RANK[Math.min(RANK.indexOf(was), RANK.indexOf(String(v)))] ?? "none";
    if (narrowest !== was) {
      legacySettings.push_decide = narrowest;
      list("setting", k, `carried into push_decide as ${narrowest}: in the new core one setting decides every channel's approvals, the phone's too`, "folded");
    } else dropped(counts, "folded");
  }
  for (const [legacyKey, value] of Object.entries(legacySettings)) {
    if (legacyKey === "edge") continue;
    const key = SETTING_RENAMES[legacyKey] ?? legacyKey;
    counts.legacy++;
    if (HOST_KEYS.some((h) => h === key) && !(key in HOST_CARRIED)) {
      list("host_setting", key, "a host setting: the cutover verb carries the host's own configuration", "host");
      continue;
    }
    const declared = catalog.decl(key);
    if (!declared) {
      list("setting", key, SETTING_DROPPED[key] ?? "no module declares this setting in the new core: not carried", "unknown_key");
      continue;
    }
    // Lists under a pattern hold text; legacy installs stored unquoted numeric chat ids there.
    const was = fitDeclared(HOST_CARRIED[key]?.(value) ?? SETTING_SHAPES[key]?.(value) ?? value, declared.decl);
    const carried = declared.decl.pattern !== undefined && Array.isArray(was) ? was.map((x) => (Number.isInteger(x) ? BigInt(x).toString() : x)) : was;
    carry(await saveIfDiffers(ctx, { kind: "setting", key }, carried), "setting", key);
  }

  for (const [key, name, unless] of ENV_REPO_SETTINGS) {
    const value = legacyEnv(src.root, name);
    if (!value || (unless && legacySettings[unless] !== undefined)) continue;
    counts.legacy++;
    carry(await saveIfDiffers(ctx, { kind: "setting", key }, value), "setting", key, `${name}: `);
  }

  // The owner's profile and standing decisions: legacy read `owner/profile.md` from the instance repo into every crew handbook.
  const profile = dir ? join(dir, "owner/profile.md") : undefined;
  if (profile && existsSync(profile)) {
    counts.legacy++;
    const r = await saveIfDiffers(ctx, { kind: "setting", key: "owner_profile" }, readFileSync(profile, "utf8"));
    // Carried: the startup repair (profile-repair.ts) has nothing to do, so it never puts back a decision the owner removes later.
    if (r === "saved" || r === "same") await ctx.owner.pool.query("insert into cutover.report (workspace_id, kind, ref, why, stage) values ($1, 'repair', 'owner_profile', 'carried by the import', $2) on conflict do nothing", [ctx.ws, ctx.stage]);
    // Never silent: a core that holds no such setting fails verification's `profile` check too.
    carry(r, "setting", "owner_profile");
  }

  // The shared apps' front door: legacy kept it in `edge` (scripts/edge.ts), the new core in settings of its own. Legacy's
  // sign-in for shared apps was Cloudflare Access when `app_login` was unset; the new default is the password.
  const edge = z.record(z.string(), z.unknown()).catch({}).parse(legacySettings.edge ?? {});
  const door: [string, unknown][] = [];
  for (const [from, [to, as]] of Object.entries(EDGE_SETTINGS)) if (edge[from] !== undefined) door.push([to, as(edge[from])]);
  if (legacySettings.edge !== undefined && legacySettings.app_login === undefined) door.unshift(["app_login", "access"]);
  for (const [key, value] of door) {
    counts.legacy++;
    carry(await saveIfDiffers(ctx, { kind: "setting", key }, value), "setting", key);
  }
  for (const key of Object.keys(edge).filter((k) => !(k in EDGE_SETTINGS))) {
    counts.legacy++;
    list("setting", `edge.${key}`, EDGE_DROPPED[key] ?? "no setting of the new core holds it: not carried", "edge");
  }
  // Forks are dropped (owner, 2026-12-08): the core runs official code only, so a legacy `product_fork:` or a module's `fork:`
  // is not carried and is listed with the commit it ran.
  // Legacy kept the product fork's upstream PR inside `product_fork:`, and a module fork's beside its `fork:`.
  const Fork = z.object({ sha: z.string().catch(""), upstream_pr: z.unknown().optional() }).loose();
  const forks: { ref: string; fork: unknown; pr: unknown }[] = [];
  if (instance?.product_fork != null) forks.push({ ref: "product", fork: instance.product_fork, pr: Fork.safeParse(instance.product_fork).data?.upstream_pr });
  for (const m of instance?.modules ?? []) {
    const e = z.object({ id: z.string(), fork: z.unknown(), upstream_pr: z.unknown() }).loose().safeParse(m).data;
    if (e && e.fork != null) forks.push({ ref: e.id, fork: e.fork, pr: e.upstream_pr });
  }
  for (const { ref, fork, pr } of forks) {
    counts.legacy++;
    const sha = Fork.safeParse(fork).data?.sha ?? "";
    const upstream = z.string().nullish().catch(null).parse(pr);
    list("fork", ref, `ran a fork${sha ? ` at ${sha.slice(0, 12)}` : ""}${upstream ? ` (upstream ${upstream})` : ""}: forks are dropped in the new core, which runs the official code`, "fork");
  }
  // Legacy's CI runners: not an instance setting but the runner units the host had enabled, counted per org by the cutover verb.
  if (ctx.ciRunners) {
    counts.legacy++;
    if (!catalog.decl("ci_runners")) list("setting", "ci_runners", `no module declares ci_runners in the new core: legacy's runners (${ctx.ciRunners}) are not carried`, "unknown_key");
    else {
      carry(await saveIfDiffers(ctx, { kind: "setting", key: "ci_runners" }, ctx.ciRunners), "setting", "ci_runners");
    }
  }
  // Each app's own state (its share, secrets and volume) is the tail's `apps` step, which lists every app.

  await owner.tx(async (tx) => {
    for (const i of issues) await listed(tx, ws, "final", i);
  });
  return counts;
}

// ---- models

/**
 * The tail step after the credentials: legacy's model step state (kernel/provider.json). The chosen provider and its per-role picks
 * are the owner's, carried as the `model_provider` and `model_picks` settings once the provider's sign-in is carried (the new core
 * refuses a provider that isn't connected); the sign-in's probe, privacy acknowledgement and pauses are the new core's own.
 */
export async function modelsTail(ctx: StepCtx): Promise<Counts> {
  const counts = empty();
  const provider = readJson(join(ctx.src.root, PROVIDER_STATE), ProviderState);
  if (!provider) return counts;
  for (const [key, value] of [["model_picks", provider.picks], ["model_provider", provider.provider]] as const) {
    counts.legacy++;
    const r = await saveIfDiffers(ctx, { kind: "setting", key }, value);
    if (r === "saved" || r === "same") counts.imported++;
    else {
      const why = "refused" in r ? r.refused : "the core declares no such setting";
      await ctx.owner.tx((tx) => listed(tx, ctx.ws, "tail", { kind: "setting", ref: key, why: `${why}; choose it again in Settings → Models` }));
      dropped(counts, "refused");
    }
  }
  return counts;
}

// ---- grants

const key = (connection: string, tool: string) => `${connection}.${tool}`;

/**
 * A legacy tool as the new core names it: the rename table first, else the same name when the connection has it. A tool
 * neither finds is dropped (and listed by the caller).
 */
export function renamed(connection: string, tool: string, known: Map<string, Set<string>>): { connection: string; tool: string } | undefined {
  const to = TOOL_RENAMES[key(connection, tool)];
  if (to) {
    const at = to.indexOf(".");
    const c = to.slice(0, at);
    const t = to.slice(at + 1);
    return known.get(c)?.has(t) ? { connection: c, tool: t } : undefined;
  }
  return known.get(connection)?.has(tool) ? { connection, tool } : undefined;
}

export async function grantsFinal(ctx: StepCtx): Promise<Counts> {
  const { owner, ws, src } = ctx;
  const counts = empty();
  const legacy = readJson(join(src.root, "config/grants/grants.json"), GrantsJson);
  if (!legacy) return counts;

  const { known, agents, held } = await owner.tx(async (tx) => {
    const tools = new Map<string, Set<string>>();
    for (const r of (await tx.query("select connection, tool from core.tools where workspace_id = $1", [ws])).rows.map((x) => z.object({ connection: z.string(), tool: z.string() }).parse(x)))
      tools.set(r.connection, (tools.get(r.connection) ?? new Set()).add(r.tool));
    // An agent's grants come from its module's manifest: one whose module is not loaded (off, refused, or none) holds none.
    const ids = new Map<string, { id: AgentId; loaded: boolean }>();
    const AgentLoaded = z.object({ key: z.string(), id: AgentId, loaded: z.boolean() });
    const q = "select a.key, a.id, coalesce(m.enabled and m.state = 'loaded', false) as loaded from core.agents a left join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module where a.workspace_id = $1";
    for (const r of (await tx.query(q, [ws])).rows.map((x) => AgentLoaded.parse(x))) ids.set(r.key, { id: r.id, loaded: r.loaded });
    const current = new Map<string, Set<string>>();
    for (const r of (await tx.query("select agent_id, connection, tool from core.grants where workspace_id = $1", [ws])).rows.map((x) => z.object({ agent_id: z.string(), connection: z.string(), tool: z.string() }).parse(x)))
      current.set(`${r.agent_id}\0${r.connection}`, (current.get(`${r.agent_id}\0${r.connection}`) ?? new Set()).add(r.tool));
    return { known: tools, agents: ids, held: current };
  });

  // `kept`: how many of the agent's legacy tools on the connection the new grant holds, carried once the plan saves (or matched as is).
  const plan: { agent: AgentId; connection: string; tools: string[]; key: string; kept: number }[] = [];
  const issues: { kind: string; ref: string; why: string }[] = [];
  // A connection some legacy agent held tools on: an agent with none of them there had none, so its new grants narrow to
  // nothing. A connection legacy never had stays as the new manifests give it.
  // Legacy's installed connections (compiled `mcp_servers`): the compiler drops an agent's empty tool list, so the grants
  // alone cannot tell a connection with no grants from one legacy never had.
  const legacyConns = legacyConnections(ctx.src.root, legacy);
  const owners = ownerGrants(ctx.src.root);
  const offered = legacyOffered(ctx.src.root);
  for (const g of Object.values(legacy.agents)) {
    const found = agents.get(g.key);
    if (!found) {
      counts.legacy++;
      dropped(counts, "no_agent");
      issues.push({ kind: "grant", ref: g.key, why: "no agent of this key in the new core: its grants are not carried" });
      continue;
    }
    if (!found.loaded) {
      counts.legacy++;
      dropped(counts, "module_off");
      issues.push({ kind: "grant", ref: g.key, why: "its module is not loaded in the new core: its grants are not carried (the module's manifest gives them once it is on)" });
      continue;
    }
    const agent = found.id;
    const mine = new Map<string, Set<string>>();
    // Each legacy tool (by the connection and name it has in the new core), counted once per legacy line.
    const fromLegacy = new Map<string, string[]>();
    // A tool the manifests moved to another connection: the owner's list decides that tool alone (kept, or revoked by leaving
    // it out), never the rest of the connection it moved into, which legacy's list did not cover.
    const moved = new Map<string, { keep: Set<string>; revoke: Set<string> }>();
    const move = (connection: string) => moved.get(connection) ?? moved.set(connection, { keep: new Set(), revoke: new Set() }).get(connection)!;
    for (const [connection, tools] of Object.entries(g.tools)) {
      // The legacy modules' own default is not carried (see ownerGrants): the new manifests are the default.
      if (!owners.has(`${g.key}\0${connection}`)) continue;
      for (const tool of tools) {
        counts.legacy++;
        const to = renamed(connection, tool, known);
        if (!to) {
          dropped(counts, "unknown_tool");
          issues.push({ kind: "grant", ref: `${g.key}:${key(connection, tool)}`, why: "the new manifests have no such tool: the grant is dropped" });
          continue;
        }
        fromLegacy.set(to.connection, [...(fromLegacy.get(to.connection) ?? []), to.tool]);
        if (to.connection !== connection) move(to.connection).keep.add(to.tool);
        else (mine.get(to.connection) ?? mine.set(to.connection, new Set()).get(to.connection))?.add(to.tool);
      }
      for (const [from, to] of Object.entries(TOOL_RENAMES)) {
        const at = to.indexOf(".");
        if (from.startsWith(`${connection}.`) && !tools.includes(from.slice(connection.length + 1)) && to.slice(0, at) !== connection) move(to.slice(0, at)).revoke.add(to.slice(at + 1));
      }
    }
    for (const [connection, m] of moved) {
      const base = mine.get(connection) ?? new Set([...(held.get(`${agent}\0${connection}`) ?? [])].filter((t) => !m.revoke.has(t)));
      for (const t of m.keep) base.add(t);
      mine.set(connection, base);
    }
    for (const [k] of held) {
      const [a, connection = ""] = k.split("\0");
      if (a === agent && legacyConns.has(connection) && owners.has(`${g.key}\0${connection}`) && !mine.has(connection)) mine.set(connection, new Set());
    }
    for (const [connection, all] of mine) {
      const has = held.get(`${agent}\0${connection}`) ?? new Set<string>();
      // Never wider than the new manifests give: a legacy tool beyond them is listed and not carried.
      const tools = new Set([...all].filter((t) => has.has(t)));
      // A tool the manifest gives that legacy's own definition of the connection never offered is new in the core, so the owner's list
      // (made before it existed) cannot have left it out: it stays granted. Narrowing it away would hide it from the agent for good
      // (Intake's `intake_rule_learn` was cut off this way).
      for (const t of has) if (!all.has(t) && newInCore(offered, connection, t)) tools.add(t);
      for (const t of all) {
        if (has.has(t)) continue;
        issues.push({ kind: "grant", ref: `${g.key}:${key(connection, t)}`, why: "the new manifests don't give this agent the tool: the grant is not carried (grant it in Settings if the agent still needs it)" });
      }
      const legacyTools = fromLegacy.get(connection) ?? [];
      for (const t of legacyTools) if (!has.has(t)) dropped(counts, "beyond_manifest");
      const kept = legacyTools.filter((t) => has.has(t)).length;
      // Only a narrower set differs from the default; an equal one is left to the loader's seed, which holds every legacy tool.
      if (tools.size !== has.size) plan.push({ agent, connection, tools: [...tools].sort(), key: g.key, kept });
      else counts.imported += kept;
    }
  }

  for (const p of plan) {
    const r = await saveIfDiffers(ctx, { kind: "grant", agent: p.agent, connection: p.connection }, p.tools);
    if (r === "saved" || r === "same") counts.imported += p.kept;
    else {
      counts.dropped.refused = (counts.dropped.refused ?? 0) + p.kept;
      issues.push({ kind: "grant", ref: `${p.key}:${p.connection}`, why: "refused" in r ? r.refused : "the core holds no grant of this agent on the connection" });
    }
  }
  await owner.tx(async (tx) => {
    for (const i of issues) await listed(tx, ws, "final", i);
  });
  return counts;
}

// ---- schedules

/** Legacy's per-channel approval settings, all folded into `push_decide`. */
const CHANNEL_DECIDE = ["whatsapp_decide", "telegram_decide"];
/** Legacy routines the new core runs under another key: Intake's day 0 and judgment are one standing routine; Meetings' Drive routine is its work routine. */
export const ROUTINE_RENAMES: Record<string, string> = { "inbox-day0": "intake.intake-work", "intake-judgment": "intake.intake-work", "meeting-drive": "meetings.meeting-work" };
/** Legacy routines the new core does not run, each with why. */
export const ROUTINES_RETIRED: Record<string, string> = {
  "routing-review": "dropped deliberately in the core rebuild",
  "fork-switchback": "the new core runs no forks: it runs the official code",
  "meeting-scan": "Meetings learns of Meet documents from the Drive log, and recovery re-announces what it missed",
  "maintainer-triage": "the Maintainer's daily sweep runs in code (its daily tick)",
  "meeting-actions": "Meetings' code files each publication's actions as tasks",
  "open-loops-sweep": "Open Loops' dispatcher schedules each loop in code",
  "follow-up-chaser": "deleted: Open Loops owns every chase",
};
const PcRoutine = z.object({ id: z.string(), status: z.string(), triggers: z.array(z.object({ cron: z.string().nullable(), last_fired: z.coerce.date().nullable() })) });
// A routine with no cron (an event or after-connect routine) has no slot to carry.
const SchedRow = z.object({ id: z.uuid(), cron: z.string().nullable(), tz: z.string().nullable() }).loose();

const zoneReads = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** An instance's own times for a routine (`overrides.routines.<key>.schedules`) as the cron lines legacy ran and their one zone, or why they can't be said. */
function cadenceOf(entries: unknown[]): { crons: string[]; tz?: string } | { why: string } {
  const crons: string[] = [];
  const zones = new Set<string>();
  for (const e of entries) {
    const line = z.object({ schedule: z.string().optional(), cron: z.string().optional(), timezone: z.string().nullish() }).safeParse(e);
    const text = line.success ? (line.data.schedule ?? line.data.cron) : undefined;
    if (!line.success || text === undefined) return { why: "a schedule entry says no `schedule`" };
    const c = scheduleCrons(text);
    if ("error" in c) return { why: c.error };
    crons.push(...c.crons);
    if (line.data.timezone && line.data.timezone !== "${settings.timezone}") zones.add(line.data.timezone);
  }
  if (zones.size > 1) return { why: "its schedules name different time zones" };
  const [tz] = zones;
  // A zone the clock can't read is refused before anything is saved, so a routine never takes the override's hour in its old zone.
  if (tz !== undefined && !zoneReads(tz)) return { why: `${tz} is not a time zone` };
  return { crons, ...(tz === undefined ? {} : { tz }) };
}

/**
 * The schedule rows of one routine as the instance's own times leave them. The routine's lines take the override's cron lines in
 * order (`<key>`, `<key>#2`, ...), and its zone when the override names one; a different number of lines, or times that can't be
 * read, are listed and leave the manifest's.
 */
async function carryCadence(ctx: StepCtx, o: { ids: string[]; entries: unknown[]; at: string }, issues: { kind: string; ref: string; why: string }[]): Promise<Map<string, { cron: string | null; tz: string | null }>> {
  const rows = (await ctx.owner.pool.query("select id, key, cron, tz from core.schedules where workspace_id = $1 and id = any($2)", [ctx.ws, o.ids])).rows.map((r) => z.object({ id: z.uuid(), key: z.string(), cron: z.string().nullable(), tz: z.string().nullable() }).parse(r));
  const line = (key: string) => Number(/#(\d+)$/.exec(key)?.[1] ?? 1);
  rows.sort((a, b) => line(a.key) - line(b.key));
  const out = new Map(rows.map((r) => [r.id, { cron: r.cron, tz: r.tz }]));
  const c = cadenceOf(o.entries);
  const refuse = (why: string) => issues.push({ kind: "schedule", ref: o.at, why: `${why}: the times the instance set are not carried` });
  if ("why" in c) return (refuse(c.why), out);
  if (c.crons.length !== rows.length) return (refuse(`it ran ${c.crons.length} schedule line(s) and the new routine has ${rows.length}`), out);
  for (const [i, row] of rows.entries()) {
    const cron = c.crons[i];
    if (cron === undefined) continue;
    const cs = await saveIfDiffers(ctx, { kind: "schedule", schedule: row.id, field: "cron" }, cron);
    const ts = c.tz && row.tz !== null ? await saveIfDiffers(ctx, { kind: "schedule", schedule: row.id, field: "tz" }, c.tz) : "same";
    const refused = [cs, ts].find((r) => typeof r === "object");
    if (refused) refuse("refused" in refused ? refused.refused : "the routine has no time of its own");
    else out.set(row.id, { cron, tz: c.tz && row.tz !== null ? c.tz : row.tz });
  }
  return out;
}

/**
 * The loader seeds `core.schedules`; this carries what legacy had: whether each routine ran (`paused`, in both directions: a
 * manifest that ships a routine paused is resumed for an install that ran it), the times the instance set in
 * `overrides.routines.<key>.schedules`, and where each routine stood, so a slot missed in the freeze fires once and a slot
 * legacy already fired does not fire again (Review Focus 3). Owner edits of a routine's cron in Paperclip's UI never survived
 * an apply, so they are not a source.
 */
export async function schedulesFinal(ctx: StepCtx): Promise<Counts> {
  const { owner, ws, src } = ctx;
  const counts = empty();
  const legacy = readJson(join(src.root, "config/grants/grants.json"), GrantsJson);
  if (!legacy) return counts;
  const pc = pg.escapeIdentifier(src.pcSchema);
  const routines = await owner.tx(async (tx) =>
    (
      await tx.query(
        `select r.id::text as id, r.status,
                coalesce((select json_agg(json_build_object('cron', t.cron_expression, 'last_fired', t.last_fired_at)) from ${pc}.routine_triggers t
                          where t.routine_id = r.id and t.kind = 'schedule'), '[]') as triggers
         from ${pc}.routines r`,
      )
    ).rows.map((x) => PcRoutine.parse(x)),
  );
  const issues: { kind: string; ref: string; why: string }[] = [];
  const overrides = readInstance(src.root)?.overrides?.routines;
  // Where each legacy routine runs now; a routine two legacy ones became stays paused only if both were.
  const target = (key: string) => (Object.hasOwn(ROUTINE_RENAMES, key) ? (ROUTINE_RENAMES[key] ?? key) : key);
  const running = new Set(routines.filter((r) => r.status !== "paused").flatMap((r) => (legacy.routine_keys[r.id] ? [target(legacy.routine_keys[r.id] ?? "")] : [])));
  for (const r of routines) {
    const legacyKey = legacy.routine_keys[r.id];
    if (!legacyKey) continue;
    counts.legacy++;
    const retired = Object.hasOwn(ROUTINES_RETIRED, legacyKey) ? ROUTINES_RETIRED[legacyKey] : undefined;
    if (retired) {
      dropped(counts, "retired");
      issues.push({ kind: "schedule", ref: legacyKey, why: `retired: ${retired}` });
      continue;
    }
    // Legacy keyed a routine bare (`brief`); the new core keys it `<module>.<key>`, a second schedule line `<module>.<key>#2`. A
    // renamed routine's target is already the new core's full key.
    const routineKey = target(legacyKey);
    // Legacy compiled an agent's `heartbeat` as `heartbeat-<agent>`; the new core declares it as `<module>.<agent>-check-in`.
    const heartbeat = /(?:^|\.)heartbeat-([a-z0-9][a-z0-9_-]*)$/.exec(routineKey)?.[1];
    const lines = await owner.tx(async (tx) => {
      const declared = (await tx.query(
        `select id, cron, tz, module from core.schedules where workspace_id = $1 and module is not null
          and (key in ($2, module || '.' || $2) or starts_with(key, $2 || '#') or starts_with(key, module || '.' || $2 || '#'))`,
        [ws, routineKey],
      )).rows;
      if (declared.length || !heartbeat) return declared;
      // The one check-in of that agent (an agent key holds no regex character but - and _, which are literal here).
      return (await tx.query(
        `select s.id, s.cron, s.tz, s.module from core.schedules s join core.agents a on a.workspace_id = s.workspace_id and a.id = s.agent_id
          where s.workspace_id = $1 and a.key = $2 and s.key ~ ('^[a-z0-9_-]+\\.' || $2 || '-check-in$')`,
        [ws, heartbeat],
      )).rows;
    });
    const modules = new Set(lines.map((l) => String(l.module)));
    if (!lines.length || modules.size !== 1) {
      dropped(counts, "no_schedule");
      issues.push({ kind: "schedule", ref: routineKey, why: lines.length ? `routines of this key in modules ${[...modules].sort().join(", ")}: not carried` : "no schedule of this key in the new core: not carried" });
      continue;
    }
    // The routine's own state carries either way (a manifest that ships it paused resumes for an install that ran it): legacy also
    // disabled triggers while a needed connection was missing, which the new scheduler decides by itself, so only `status` is read.
    // A routine two legacy ones became stays paused only if both were.
    const own = overrides?.[legacyKey]?.schedules;
    // An override of no lines (empty or null) removed the routine's timed runs in legacy: its schedule lines stay paused, which
    // stops only the timed runs (events and asks still start it).
    const removed = own === null || (own !== undefined && !own.length);
    if (removed) issues.push({ kind: "schedule", ref: routineKey, why: "the instance removed its scheduled runs: its timed runs stay paused" });
    const paused = removed || (r.status === "paused" && !running.has(routineKey));
    const ids = lines.map((l) => SchedRow.parse(l).id);
    const set = own?.length ? await carryCadence(ctx, { ids, entries: own, at: routineKey }, issues) : undefined;
    for (const line of lines) {
      const s = SchedRow.parse(line);
      const out = await saveIfDiffers(ctx, { kind: "schedule", schedule: s.id, field: "paused" }, paused);
      if (typeof out === "object" && "refused" in out) issues.push({ kind: "schedule", ref: routineKey, why: out.refused });
      const now = set?.get(s.id);
      const [cron, tz] = now ? [now.cron, now.tz] : [s.cron, s.tz];
      // Each line stands where its own legacy trigger (the same cron) stood; a lone line, where the routine's lone trigger did. A
      // trigger that never fired, or a line with none of its own, starts as a new line does.
      // Legacy kept a replaced trigger (disabled, same cron): among those of one cron the latest firing is where the line stood.
      const same = r.triggers.filter((t) => t.cron === cron);
      const mine = same.length ? same : lines.length === 1 && r.triggers.length === 1 ? r.triggers : [];
      const fired = mine.map((t) => t.last_fired).reduce<Date | null>((a, b) => (b && (!a || b > a) ? b : a), null);
      if (fired && cron && tz) {
        const next = nextSlot(cron, tz, fired);
        await ctx.store.tx((tx) => tx.query("update core.schedules set last_slot = $3, next_at = $4 where workspace_id = $1 and id = $2", [ws, s.id, fired, next]));
      }
    }
    counts.imported++;
  }
  await owner.tx(async (tx) => {
    for (const i of issues) await listed(tx, ws, "final", i);
  });
  return counts;
}

// ---- agent pauses

const PcPause = z.object({ id: z.string(), status: z.string(), lifecycle_holds: z.array(z.unknown()).nullable() });
/**
 * An agent the owner held paused in legacy stays off: Paperclip's lifecycle holds, or a terminated agent (kernel
 * `agentPaused`), never its runtime `status` alone. Saved as the agent's `enabled` setting, after the agents step mapped it.
 */
export async function pausesFinal(ctx: StepCtx): Promise<Counts> {
  const counts = empty();
  const pc = pg.escapeIdentifier(ctx.src.pcSchema);
  const rows = await ctx.owner.tx(async (tx) =>
    (await tx.query(`select id::text as id, status, lifecycle_holds from ${pc}.agents`)).rows.map((r) => PcPause.parse(r)),
  );
  for (const a of rows) {
    if (a.status !== "terminated" && !(a.lifecycle_holds?.length ?? 0)) continue;
    counts.legacy++;
    const agent = await ctx.owner.tx(async (tx) => AgentId.optional().parse((await tx.query("select new_id from cutover.idmap where workspace_id = $1 and kind = 'agent' and legacy_id = $2", [ctx.ws, a.id])).rows[0]?.new_id));
    if (!agent) {
      dropped(counts, "no_agent");
      continue;
    }
    const r = await saveIfDiffers(ctx, { kind: "agent", agent, field: "enabled" }, false);
    // The owner's pause is never dropped quietly: an agent that would run against it stops the cutover by name.
    if (r !== "saved" && r !== "same") throw new Error(`the legacy pause of agent ${a.id} could not be carried: ${"refused" in r ? r.refused : "no enabled setting"}`);
    counts.imported++;
  }
  return counts;
}

import { teammateNameProblem } from "../../sdk/src/setting-checks.ts";
import { offersProblem, offersSaved, revokePolicies } from "../policy/index.ts";
import { cronProblem, nextSlot, validZone } from "../schedule/index.ts";
import { z } from "zod";
import { AgentId, refuse, type Actor, type Refusal, type UserId, type WorkspaceId } from "../kinds/index.ts";
import { AppIdentity, MyApps, TestUser } from "../modhost/index.ts";
import { AgentModels, ModelPicksSetting } from "../models/index.ts";
import type { Tx } from "../store/index.ts";
import { agentTextProblem, type AgentTextField } from "../text/index.ts";
import { resumeRoutineSubscriptions, teamsProblems } from "../work/index.ts";
import type { Catalog, ModuleFacts } from "./catalog.ts";
import { needsProblem } from "./needs.ts";
import { MarketplaceValue, ModuleValue, normaliseRepos, validateValue, type Subject } from "./decide.ts";

/** The ports settings reads through: the registry and its third-party grant ceiling. */
/** An organisation that runs shared sign-in apps (a marketplace's `organisations`): each client is a module secret's public value. */
export type Organisation = { id: string; name: string; domains: string[]; clients: { module: string; secret: string; value: string }[] };
export type SettingsPorts = {
  modules(ws: WorkspaceId): ModuleFacts[];
  // The organisations' shared sign-in apps, and the all-or-nothing write of their values over the owner's own (`unset`
  // gives the owner's own back). Every change to `organisation` runs `switchOrganisation` through these, whatever path saved it.
  organisations?(ws: WorkspaceId): Organisation[];
  shareSecrets?(set: { module: string; secret: string; value: string }[], unset: { module: string; secret: string }[]): Promise<{ ok: true } | Refusal>;
  // The module's own check (`hook:validate`): setting values, or a secret's name and operation, never its value.
  // The fetch a module's declared secret probe goes through (the global one when unset).
  fetch?: typeof fetch;
  // Whether an off module is one only the owner turns on (it declares `tools.owner_granted`); a loaded one says so in its facts.
  ownerTurnsOn?(module: string): boolean;
  // How `name` compares with the owner's password, under a guess budget, for the owner's own save only: it reaches every agent's prompt.
  ownerNameGuess?(tx: Tx, ws: WorkspaceId, user: UserId, name: string): Promise<"password" | "other" | "limited">;
  validate?(ws: WorkspaceId, module: string, input: { settings: Record<string, unknown> } | { secret: { name: string; key?: string; op: "set" | "clear" } }): Promise<{ ok: true } | { ok: false; errors: { field: string; message: string }[] }>;
};
type SaveAct = { by: Actor; via: string };
// `save` is set only while a save's checks run, so a check can tell the owner's own save from an agent's or the system's.
export type KindCtx = { catalog: Catalog; ports: SettingsPorts; now: Date; save?: SaveAct };

/**
 * How one subject kind stores its value. `row` kinds (settings) inherit by having no row; `home` kinds inherit while
 * `subject_revs.overridden` is false, and a reset writes the manifest's seeded value, else `blank`.
 */
type SubjectKind = {
  stored: "row" | "home";
  schema(s: Subject, ctx: KindCtx): z.ZodType | Refusal;
  // undefined: no such subject.
  read(tx: Tx, ws: WorkspaceId, s: Subject, ctx: KindCtx): Promise<{ value: unknown } | undefined>;
  // `row` kinds get null for a reset (the row goes); `home` kinds always get the value to store.
  // `by`: who saves it; none for the loader's seed.
  write(tx: Tx, ws: WorkspaceId, s: Subject, v: unknown, by?: SaveAct): Promise<void>;
  // The value a reset stores when no manifest seeded one; none means the subject has no reset.
  blank?(s: Subject): { value: unknown } | undefined;
  // After the locks and before any write: rules that need the database (the grant ceiling, tools that exist).
  check?(tx: Tx, ws: WorkspaceId, s: Subject, after: unknown, ctx: KindCtx, batch: { subject: Subject; value: unknown }[]): Promise<Refusal | undefined>;
  effect?(tx: Tx, ws: WorkspaceId, s: Subject, before: unknown, after: unknown, ctx: KindCtx): Promise<void>;
};

const one = async (tx: Tx, sql: string, params: unknown[]) => (await tx.query(sql, params)).rows[0];

type CoreCheck = (tx: Tx, ws: WorkspaceId, after: unknown, ctx: KindCtx) => Promise<Refusal | undefined> | Refusal | undefined;

// A value that must parse as `schema` (a reset to null is always fine): refused with `hint` and the first issue.
const shaped = (schema: z.ZodType, hint: string): CoreCheck => (_tx, _ws, after) => {
  if (after === null) return undefined;
  const r = schema.safeParse(after);
  if (r.success) return undefined;
  return refuse("invalid", `${hint} (${r.error.issues[0]?.path.join(".") || "value"}: ${r.error.issues[0]?.message ?? "invalid"})`);
};

const testUser = shaped(TestUser, "test_user must be { email, apps }: an email address and a non-empty list of app names, each once");

// The rules a core setting needs beyond its declared type, by key: shapes the gateway or the apps platform read, and the checks that need the database.
const CORE_CHECKS = new Map<string, CoreCheck>(Object.entries<CoreCheck>({
  teams: (tx, ws, after) => teamsProblem(tx, ws, after),
  async owner_name(tx, ws, after, ctx) {
    // Only the owner's own save may check a candidate: an agent's change_settings must not become a password oracle.
    const act = ctx.save;
    if (typeof after !== "string" || !act || act.by.kind !== "user" || (act.via !== "board" && act.via !== "mcp" && act.via !== "page")) return undefined;
    const guess = await ctx.ports.ownerNameGuess?.(tx, ws, act.by.user, after);
    if (guess === "limited") return refuse("rate_limited", "too many name checks; try again in a few minutes");
    return guess === "password" ? refuse("invalid", "That looks like your password. Enter your name.") : undefined;
  },
  async agent_offers(tx, ws, after) {
    const why = await offersProblem(tx, ws, after);
    return why ? refuse("invalid", why) : undefined;
  },
  app_identity: shaped(AppIdentity, "app_identity must be { header, issuer, jwks_url, auth_method? }: a lowercase header name and https issuer and jwks_url"),
  my_apps: shaped(MyApps, "my_apps must be { host, aud? }: a lowercase DNS name and, when set, a non-empty audience"),
  async test_user(tx, ws, after, ctx) {
    const bad = await testUser(tx, ws, after, ctx);
    if (bad || after === null) return bad;
    // The test user is never a real person: not the owner, not any account.
    if (await one(tx, "select 1 from core.users where workspace_id = $1 and lower(email) = $2", [ws, TestUser.parse(after).email])) return refuse("invalid", "test_user's email is an account's: give the test user an address no account has (e.g. canary@aidenhq.test)");
    return undefined;
  },
  // The gateway reads every call's model from this map: a value it can't read would stop every agent on the provider.
  model_picks: shaped(ModelPicksSetting, "model_picks must be { <provider>: { <role>: { model, effort } } }, roles default, checker, advisor, vision, chat"),
  organisation: (tx, ws, after, ctx) => switchOrganisation(tx, ws, after, ctx),
  // A plan provider that isn't signed in can't run the agents: choosing it is refused.
  async model_provider(tx, ws, after) {
    if (after !== "chatgpt" && after !== "claude") return undefined;
    const row = await one(tx, "select status from core.connections where workspace_id = $1 and name = $2", [ws, after]);
    return row?.status === "connected" ? undefined : refuse("not_connected", `sign in to ${after === "chatgpt" ? "ChatGPT" : "Claude"} first: it isn't connected`);
  },
}));

const setting: SubjectKind = {
  stored: "row",
  schema(s, ctx) {
    if (s.kind !== "setting") throw new Error("setting kind given another subject");
    const d = ctx.catalog.decl(s.key);
    if (!d) return refuse("not_found", `there is no setting ${s.key}`);
    return z.unknown().transform((v) => normaliseRepos(d.decl, v)).superRefine((v, c) => {
      const bad = validateValue(s.key, d.decl, v);
      if (bad) c.addIssue({ code: "custom", message: bad.why });
    });
  },
  async read(tx, ws, s, ctx) {
    if (s.kind !== "setting") return undefined;
    const row = await one(tx, "select value from core.settings where workspace_id = $1 and key = $2", [ws, s.key]);
    return row ? { value: row.value } : { value: ctx.catalog.decl(s.key)?.decl.default ?? null };
  },
  async check(tx, ws, s, after, ctx) {
    return s.kind === "setting" ? CORE_CHECKS.get(s.key)?.(tx, ws, after, ctx) : undefined;
  },
  // A narrowed or switched-off service ends the conversations it was giving, in the save's transaction.
  async effect(tx, ws, s, before, after) {
    if (s.kind === "setting" && s.key === "agent_offers") await offersSaved(tx, ws, before, after);
    // Representing the owner switched off ends what the representative was answering, so no reply of it is sent.
    if (s.kind === "setting" && s.key === "represent" && before === "on" && after !== "on") {
      const { rows } = await tx.query("select agent_id from core.offers where workspace_id = $1 and when_ = 'owner_addressed'", [ws]);
      for (const r of rows) await revokePolicies(tx, ws, { agent: AgentId.parse(r.agent_id), kind: "represent" });
    }
  },
  async write(tx, ws, s, v) {
    if (s.kind !== "setting") return;
    if (v === null) await tx.query("delete from core.settings where workspace_id = $1 and key = $2", [ws, s.key]);
    else await tx.query("insert into core.settings (workspace_id, key, value) values ($1, $2, $3) on conflict (workspace_id, key) do update set value = excluded.value", [ws, s.key, JSON.stringify(v)]);
  },
};

/**
 * The one organisation switch: the new organisation's shared apps become the sign-in clients, all or nothing over the
 * owner's own values (kept aside), and the previous organisation's values it doesn't replace give way to the owner's own
 * again. The previous one is the value saved now, so every change (the Board's step, a settings save, an owner card, an
 * undo, a reset) runs it here, under the setting's lock and before the value is written. Only the catalogue's values
 * reach the vault, never anything from the request but the id.
 */
async function switchOrganisation(tx: Tx, ws: WorkspaceId, after: unknown, ctx: KindCtx): Promise<Refusal | undefined> {
  const next = typeof after === "string" ? after : "";
  const cur = (await one(tx, "select value from core.settings where workspace_id = $1 and key = 'organisation'", [ws]))?.value;
  const was = typeof cur === "string" ? cur : "";
  const orgs = ctx.ports.organisations?.(ws) ?? [];
  const org = next === "" ? undefined : orgs.find((o) => o.id === next);
  if (next !== "" && !org) return refuse("not_found", `no organisation ${next}`);
  const prev = was === next ? undefined : orgs.find((o) => o.id === was);
  const set = org?.clients ?? [];
  const unset = (prev?.clients ?? []).filter((c) => !set.some((n) => n.module === c.module && n.secret === c.secret)).map((c) => ({ module: c.module, secret: c.secret }));
  if (!set.length && !unset.length) return undefined;
  if (!ctx.ports.shareSecrets) return refuse("not_wired", "secret storage is not wired here");
  const r = await ctx.ports.shareSecrets(set, unset);
  return "kind" in r ? r : undefined;
}

// Each team well formed, its template a module agent that is no other team's, its member keys new or already its members
// (or plain, disabled agents an import left, which the team adopts).
async function teamsProblem(tx: Tx, ws: WorkspaceId, after: unknown): Promise<Refusal | undefined> {
  if (after === null || after === undefined) return undefined;
  const problems = teamsProblems(after);
  if (problems.length) return refuse("invalid", problems.join("; "));
  const teams = z.record(z.string(), z.unknown()).parse(after);
  const Shape = z.object({ template: z.string(), members: z.record(z.string(), z.unknown()) });
  const seen = new Map<string, string>();
  for (const [name, raw] of Object.entries(teams)) {
    const t = Shape.parse(raw);
    const [module = "", key = ""] = t.template.split(".");
    if (seen.has(t.template)) return refuse("invalid", `teams.${name}.template: ${t.template} is already team ${seen.get(t.template)}'s`);
    seen.set(t.template, name);
    if (!(await one(tx, "select 1 from core.agents where workspace_id = $1 and key = $2 and module = $3 and template is null", [ws, key, module]))) return refuse("invalid", `teams.${name}.template: ${t.template} isn't a module agent`);
    for (const k of Object.keys(t.members)) {
      const row = await one(tx, "select module, template, enabled from core.agents where workspace_id = $1 and key = $2", [ws, k]);
      const ok = !row || (row.module === null && row.template === null && row.enabled === false) || (row.module === module && row.template === key);
      if (!ok) return refuse("invalid", `teams.${name}.members.${k}: the key is already another agent's`);
    }
  }
  return undefined;
}

const agentText = (field: AgentTextField) =>
  z
    .string()
    .superRefine((v, c) => {
      // Blank is accepted so Undo can restore the empty text an agent made by hand started with; the Board's editor never sends it.
      const why = v.trim() ? agentTextProblem(field, v) : null;
      if (why) c.addIssue({ code: "custom", message: why });
    })
    .transform((v) => v.trim());
const AGENT_SCHEMA = {
  name: z.string().trim().superRefine((v, c) => {
    const why = teammateNameProblem(v, "", {});
    if (why) c.addIssue({ code: "custom", message: why });
  }),
  models: AgentModels,
  enabled: z.boolean(),
  handbook: z.string().max(120_000),
  rules: z.string().max(20_000).nullable(),
  max_parallel: z.number().int().min(1).max(2_147_483_647),
  // How the agent is described (and routed to): the module's text unless the instance overrides it; a reset restores the module's.
  title: agentText("title"),
  description: agentText("description"),
};
const AGENT_BLANK: Partial<Record<keyof typeof AGENT_SCHEMA, { value: unknown }>> = { models: { value: {} }, handbook: { value: "" }, rules: { value: null }, max_parallel: { value: 1 } };
// Column names are fixed here, never taken from input: the field enum above is the only way in.
const AGENT_COLUMN: Record<keyof typeof AGENT_SCHEMA, string> = { name: "name", models: "models", enabled: "enabled", handbook: "handbook", rules: "rules", max_parallel: "max_parallel", title: "title", description: "description" };

const agent: SubjectKind = {
  stored: "home",
  schema: (s) => (s.kind === "agent" ? AGENT_SCHEMA[s.field] : refuse("invalid", "not an agent field")),
  // A field with no blank (name, enabled) has no reset unless a manifest seeded it.
  blank: (s) => (s.kind === "agent" ? AGENT_BLANK[s.field] : undefined),
  async read(tx, ws, s) {
    if (s.kind !== "agent") return undefined;
    const row = await one(tx, `select ${AGENT_COLUMN[s.field]} as v from core.agents where workspace_id = $1 and id = $2`, [ws, s.agent]);
    return row ? { value: row.v } : undefined;
  },
  // A name another agent holds (as its name or key) is refused, under the save's locks and against the roster as the whole revision leaves it (two renames to one name, or a swap, are judged together); a save that leaves the name alone is not re-checked.
  async check(tx, ws, s, after, _ctx, batch) {
    if (s.kind !== "agent" || s.field !== "name") return undefined;
    const { rows } = await tx.query("select id, key, name from core.agents where workspace_id = $1", [ws]);
    const all = rows.map((r) => z.object({ id: z.string(), key: z.string(), name: z.string() }).parse(r));
    const me = all.find((a) => a.id === s.agent);
    if (!me || me.name === after) return undefined;
    const renamed = new Map<string, string>();
    for (const c of batch) if (c.subject.kind === "agent" && c.subject.field === "name" && typeof c.value === "string") renamed.set(c.subject.agent, c.value.trim());
    const why = teammateNameProblem(after, me.key, Object.fromEntries(all.map((a) => [a.key, { name: renamed.get(a.id) ?? a.name }])));
    return why ? refuse("invalid", why) : undefined;
  },
  async write(tx, ws, s, v) {
    if (s.kind !== "agent") return;
    await tx.query(`update core.agents set ${AGENT_COLUMN[s.field]} = $3 where workspace_id = $1 and id = $2`, [ws, s.agent, s.field === "models" ? JSON.stringify(v) : v]);
    // An agent turned off ends the services it was giving, in this transaction.
    if (s.field === "enabled" && v === false) await revokePolicies(tx, ws, { agent: s.agent });
  },
};

const ToolList = z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)).max(500).transform((l) => [...new Set(l)].sort());

/**
 * Why a save may not add these tools to an agent: the owner's own page action goes to no agent (`tools.owner_only`), and a tool that
 * runs with no review is given by the owner directly, never on an agent's change or a card (`tools.owner_granted`). What the
 * agent already holds stays.
 */
export async function notGrantable(tx: Tx, ws: WorkspaceId, s: Extract<Subject, { kind: "grant" }>, after: unknown, by: Actor | undefined): Promise<Refusal | undefined> {
  const { rows } = await tx.query(
    `select t.tool, t.grants from core.tools t where t.workspace_id = $1 and t.connection = $2 and t.tool = any($3) and t.grants <> 'any'
       and not exists (select 1 from core.grants g where g.workspace_id = t.workspace_id and g.agent_id = $4 and g.connection = t.connection and g.tool = t.tool) order by t.tool`,
    [ws, s.connection, ToolList.catch([]).parse(after), s.agent],
  );
  const of = (grants: string) => rows.filter((r) => r.grants === grants).map((r) => String(r.tool)).join(", ");
  if (of("none")) return refuse("owner_only", `${s.connection} ${of("none")}: the owner's own page actions, which no agent holds`);
  if (of("owner") && by?.kind !== "user") return refuse("owner_grants", `${s.connection} ${of("owner")}: only the owner gives an agent this, on the agent's page`);
  return undefined;
}

const grant: SubjectKind = {
  stored: "home",
  blank: () => ({ value: [] }),
  schema: () => ToolList,
  async read(tx, ws, s) {
    if (s.kind !== "grant") return undefined;
    const exists = await one(tx, "select 1 from core.agents where workspace_id = $1 and id = $2", [ws, s.agent]);
    if (!exists) return undefined;
    const { rows } = await tx.query("select tool from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 order by tool", [ws, s.agent, s.connection]);
    return { value: rows.map((r) => z.string().parse(r.tool)) };
  },
  // Every tool exists on the connection: the owner's grant decides, whatever the agent's module.
  async check(tx, ws, s, after, ctx) {
    if (s.kind !== "grant") return undefined;
    const tools = ToolList.parse(after);
    if (!tools.length) return undefined;
    const kept = await notGrantable(tx, ws, s, tools, ctx.save?.by);
    if (kept) return kept;
    const changes = s.connection === "core" ? [] : (await tx.query("select t.tool from core.tools t join core.agents a on a.workspace_id = t.workspace_id and a.id = $4 and a.read_only where t.workspace_id = $1 and t.connection = $2 and t.tool = any($3) and t.access <> 'read' order by t.tool", [ws, s.connection, tools, s.agent])).rows;
    if (changes.length) return refuse("read_only", `this agent only reads, and ${s.connection} ${changes.map((r) => String(r.tool)).join(", ")} can change something: ask the Agent Architect to let it do more`);
    const { rows } = await tx.query("select tool from core.tools where workspace_id = $1 and connection = $2 and tool = any($3)", [ws, s.connection, tools]);
    const known = new Set(rows.map((r) => z.string().parse(r.tool)));
    const unknown = tools.filter((t) => !known.has(t));
    if (unknown.length) return refuse("invalid", `${s.connection} has no tool ${unknown.join(", ")}`);
    return undefined;
  },
  async write(tx, ws, s, v, act) {
    if (s.kind !== "grant") return;
    const tools = ToolList.parse(v);
    const removed = await tx.query("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and not (tool = any($4)) returning tool", [ws, s.agent, s.connection, tools]);
    for (const r of removed.rows) await revokePolicies(tx, ws, { agent: s.agent, connection: s.connection, tool: String(r.tool) });
    await tx.query(
      `insert into core.grants (workspace_id, agent_id, connection, tool, by_owner)
       select $1, $2, $3, x, $5 and coalesce(t.grants = 'owner', false) from unnest($4::text[]) x left join core.tools t on t.workspace_id = $1 and t.connection = $3 and t.tool = x
       on conflict (workspace_id, agent_id, connection, tool) do update set by_owner = true where excluded.by_owner and not core.grants.by_owner`,
      [ws, s.agent, s.connection, tools, act?.by.kind === "user"],
    );
  },
};

const SCHEDULE_SCHEMA = {
  cron: z.string().max(200).refine((c) => cronProblem(c) === undefined, "not a cron line that runs (minute hour day month weekday)"),
  tz: z.string().max(64).refine(validZone, "not a time zone"),
  paused: z.boolean(),
  // The model its runs use in place of the agent's (a model id or `role:<name>`); null leaves the agent's.
  model: z.string().regex(/^\S{1,200}$/, "a model id or role:<name>, with no spaces").nullable(),
};
/** Why a cron or time zone can't be a schedule's (the rules a save of the schedule subject applies), or undefined. */
export const scheduleProblem = (field: "cron" | "tz", value: string): string | undefined => {
  const r = SCHEDULE_SCHEMA[field].safeParse(value);
  return r.success ? undefined : r.error.issues.map((i) => i.message).join("; ");
};
const SCHEDULE_COLUMN: Record<keyof typeof SCHEDULE_SCHEMA, string> = { cron: "cron", tz: "tz", paused: "paused", model: "model" };
// A one-off routine has no cron and no zone: resuming it changes nothing about when it runs.
const ScheduleRow = z.object({ cron: z.string().nullable(), tz: z.string().nullable(), paused: z.boolean() });

const schedule: SubjectKind = {
  stored: "home",
  schema: (s) => (s.kind === "schedule" ? SCHEDULE_SCHEMA[s.field] : refuse("invalid", "not a schedule field")),
  blank: (s) => (s.kind === "schedule" ? (s.field === "paused" ? { value: false } : s.field === "model" ? { value: null } : undefined) : undefined),
  async read(tx, ws, s) {
    if (s.kind !== "schedule") return undefined;
    const row = await one(tx, `select ${SCHEDULE_COLUMN[s.field]} as v from core.schedules where workspace_id = $1 and id = $2`, [ws, s.schedule]);
    return row ? { value: row.v } : undefined;
  },
  // A cron needs a zone and a zone a cron: a one-off or event routine (neither) is given a time only in its manifest.
  async check(tx, ws, s) {
    if (s.kind !== "schedule" || s.field === "paused" || s.field === "model") return undefined;
    const row = await one(tx, "select cron, tz, paused from core.schedules where workspace_id = $1 and id = $2", [ws, s.schedule]);
    if (!row) return undefined;
    const r = ScheduleRow.parse(row);
    return (s.field === "cron" ? r.tz : r.cron) === null ? refuse("invalid", "this repeating task runs only when started or on its events: it has no time to change") : undefined;
  },
  async write(tx, ws, s, v) {
    if (s.kind !== "schedule") return;
    await tx.query(`update core.schedules set ${SCHEDULE_COLUMN[s.field]} = $3 where workspace_id = $1 and id = $2`, [ws, s.schedule, v]);
  },
  // A new cron or zone, or a resumed schedule, runs from now: the next slot is recomputed here and missed ones are not owed.
  async effect(tx, ws, s, before, after, ctx) {
    if (s.kind !== "schedule" || s.field === "model" || (s.field === "paused" && !(before === true && after === false))) return;
    if (s.field === "paused") await resumeRoutineSubscriptions(tx, ws, s.schedule);
    const r = ScheduleRow.parse(await one(tx, "select cron, tz, paused from core.schedules where workspace_id = $1 and id = $2", [ws, s.schedule]));
    // Resuming a routine with no cron line (an event routine, one-off runs) has no slot to move.
    if (s.field === "paused" && r.cron === null) return;
    const next = nextSlot(r.cron, r.tz, ctx.now);
    await tx.query("update core.schedules set next_at = $3, last_slot = null where workspace_id = $1 and id = $2", [ws, s.schedule, next]);
  },
};

const Tier = z.enum(["official", "local", "third-party"]);
/** A module's tier as its `core.modules` row records it for a module the registry hasn't loaded. */
export async function rowTier(tx: Tx, ws: WorkspaceId, name: string) {
  const t = Tier.safeParse((await one(tx, "select tier from core.modules where workspace_id = $1 and name = $2", [ws, name]))?.tier);
  return t.success ? t.data : undefined;
}

const module: SubjectKind = {
  stored: "home",
  blank: () => ({ value: { on: false } }),
  schema: () => ModuleValue,
  async read(tx, ws, s) {
    if (s.kind !== "module") return undefined;
    const row = await one(tx, "select enabled, source from core.modules where workspace_id = $1 and name = $2", [ws, s.module]);
    return row ? { value: ModuleValue.parse({ on: row.enabled, ...(row.source ? { source: row.source } : {}) }) } : undefined;
  },
  // The source form follows the tier: a marketplace pin for third-party code, an instance-repo pin for a local module.
  async check(tx, ws, s, after, ctx, batch) {
    if (s.kind !== "module") return undefined;
    const needs = await needsProblem(tx, ws, s.module, after, batch);
    if (needs) return needs;
    const v = ModuleValue.parse(after);
    if (!v.on && !v.source) return undefined;
    // A module installed but not yet loaded is known only by its row.
    const tier = ctx.ports.modules(ws).find((m) => m.name === s.module)?.tier ?? (await rowTier(tx, ws, s.module));
    if (!v.source) return tier === "third-party" ? refuse("invalid", `${s.module} is third-party: it runs only at a pinned marketplace source`) : undefined;
    const want = tier === "third-party" ? "marketplace" : tier === "local" ? "repo" : undefined;
    if (!want || !(want in v.source)) return refuse("invalid", `${s.module} is ${tier ?? "unknown"}: its source is ${want === "marketplace" ? "{ marketplace, sha }" : want === "repo" ? "{ repo, path, sha, digest }" : "not pinned"}`);
    return undefined;
  },
  async write(tx, ws, s, v) {
    if (s.kind !== "module") return;
    const m = ModuleValue.parse(v);
    await tx.query("update core.modules set enabled = $3, source = $4 where workspace_id = $1 and name = $2", [ws, s.module, m.on, m.source ? JSON.stringify(m.source) : null]);
    // Switching a module off retires its apps' caller credentials at once; switched on, each app gets a fresh one.
    if (!m.on) await tx.query("delete from core.app_tokens t using core.apps a where a.workspace_id = $1 and a.module = $2 and t.workspace_id = a.workspace_id and t.app = a.name", [ws, s.module]);
  },
};

const marketplace: SubjectKind = {
  stored: "home",
  blank: () => ({ value: null }),
  schema: () => MarketplaceValue,
  // A marketplace an enabled module runs from stays saved, so its advisories keep being read.
  async check(tx, ws, s, after) {
    if (s.kind !== "marketplace" || after !== null) return undefined;
    const used = await one(tx, "select name from core.modules where workspace_id = $1 and enabled and source->>'marketplace' = $2 limit 1", [ws, s.name]);
    return used ? refuse("in_use", `${String(used.name)} runs from ${s.name}: turn it off before removing the source`) : undefined;
  },
  async read(tx, ws, s) {
    if (s.kind !== "marketplace") return undefined;
    const row = await one(tx, "select url, sha from core.marketplaces where workspace_id = $1 and name = $2", [ws, s.name]);
    return { value: row ? { url: row.url, sha: row.sha } : null };
  },
  async write(tx, ws, s, v) {
    if (s.kind !== "marketplace") return;
    const m = MarketplaceValue.parse(v);
    if (!m) await tx.query("delete from core.marketplaces where workspace_id = $1 and name = $2", [ws, s.name]);
    else await tx.query("insert into core.marketplaces (workspace_id, name, url, sha) values ($1, $2, $3, $4) on conflict (workspace_id, name) do update set url = excluded.url, sha = excluded.sha", [ws, s.name, m.url, m.sha]);
  },
};

export const KINDS: Record<Subject["kind"], SubjectKind> = { setting, agent, grant, schedule, module, marketplace };
export const kindOf = (s: Subject): SubjectKind => KINDS[s.kind];

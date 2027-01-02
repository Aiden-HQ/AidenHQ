import { z } from "zod";
import { log } from "./log.ts";

export { log, onErrorReport, reportBoardError, type ErrorReport } from "./log.ts";
export { onRefresh, reportRefresh, type RefreshResult } from "./refresh-report.ts";
export { AGENT_ENDED, AGENT_FAILED, ARMED, CLOSED_TASK, ELIGIBLE_SQL, FAILED, FEED_TASK, OPEN_TASK, OWED, PARKED, RETRIED, SLOTS, STANDING } from "./sql.ts";
export { MASK, literalCredential, maskAssignments, maskLog, maskOwnerText, maskValues, maskVendorTokens, secretIn, secretValues } from "./secrets.ts";

/**
 * The JSON Schema a tool publishes for its input, generated from its zod type so a union (a discriminated `kind`) lists each
 * variant's properties: a hand-written `{ type: "object" }` leaves strict MCP clients nothing to keep and they send `{}`.
 */
export function inputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema);
  return rest;
}

/** A gate that opens once every `ms` by `clock`: the first ask is due, then the first ask `ms` after the one that opened it. A
 *  clock set back before that opening is due at once rather than shut until it catches up. */
export function onceEvery(ms: number, clock: () => number = Date.now): () => boolean {
  let last: number | undefined;
  return () => {
    const now = clock();
    if (last !== undefined && now >= last && now - last < ms) return false;
    last = now;
    return true;
  };
}

/** How long spend rows (and the other run records) are kept: the Board's cost windows reach no further. */
export const RECORD_DAYS = 62;
/** The catalog's sections, as `fleet_catalog` takes them. */
/** The key `code_agent` (the agent that takes code work) holds until the owner sets another: the setting's default, and what the fleet catalog names before that. */
export const CODE_AGENT_DEFAULT = "engineer";
export const CATALOG_SECTIONS = ["agents", "modules", "apps", "connections"] as const;
// `filed`: task references (an identifier, a number with or without its hash).
export const REF_ID = /^[A-Za-z0-9_.#/-]{1,80}$/;

// The coding tools' connection, served by the core itself (its sandbox), not a module.
export const CODE = "code";

// The reviewer reads a write's arguments whole in one call up to REVIEW_WRITE_MAX characters; a pin's whole change (a module
// reviewed from the empty tree when its running pin is gone) is read in bounded parts instead: each part's serialized
// arguments fit REVIEW_PART_MAX characters, and a pinning write never needs more than REVIEW_PARTS_MAX parts.
export const REVIEW_WRITE_MAX = 200_000;
export const REVIEW_PART_MAX = 190_000;
export const REVIEW_PARTS_MAX = 24;

/** The core's first migration: the files of a stop release squashed into one (ADR 0042); the squash script renames it each time.
 * The store's runner and the updater's schema read both name it. */
export const BASELINE_MIGRATION = "0001_baseline.sql";

/** The app boxes an update is holding down: the names the updater stopped, and when it wrote them. The kernel's health tick
 *  reads it so a stopped app is not judged as an outage; one older than its bound is ignored. `started` names the boxes the
 *  update brought back, and when, so each is held only through its own startup grace rather than until the marker ages out. */
export const HeldApps = z.object({
  at: z.number().finite(),
  apps: z.array(z.string()),
  started: z.object({ at: z.number().finite(), apps: z.array(z.string()) }).optional(),
});
export type HeldApps = z.infer<typeof HeldApps>;
export const HELD_APPS_MAX_AGE_MS = 2 * 60 * 60_000;
/** The kernel's grace for its in-flight steps when it stops (its SIGTERM drain), and the updater's `draining` deadline. */
export const DRAIN_MS = 20_000;
export const HELD_APPS_FILE = "held-apps.json";

export const WorkspaceId = z.uuid().brand<"WorkspaceId">();
export const AgentId = z.uuid().brand<"AgentId">();
export const TaskId = z.uuid().brand<"TaskId">();
export const UserId = z.uuid().brand<"UserId">();
export const AttemptId = z.string().min(1).brand<"AttemptId">();
export const WriteId = z.uuid().brand<"WriteId">();
export type WorkspaceId = z.infer<typeof WorkspaceId>;
export type AgentId = z.infer<typeof AgentId>;
export type TaskId = z.infer<typeof TaskId>;
/** A task's identifier as people read it (`T-12`). */
export const taskIdentifier = (number: number) => `T-${number}`;
export type UserId = z.infer<typeof UserId>;
export type AttemptId = z.infer<typeof AttemptId>;
export type WriteId = z.infer<typeof WriteId>;

const RESERVE_MIN = 15_000_000_000;
/** The disk every host step leaves free: max(15 GB, 10 % of the disk). The updater's floor and the volume reclaim's trigger. */
export const reserveBytes = (total: number): number => Math.max(RESERVE_MIN, Math.ceil(total / 10));

export const Authority = z.enum(["owner", "external"]);
export type Authority = z.infer<typeof Authority>;

export const Actor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), user: UserId }),
  // `standing` marks a task its agent filed for itself and keeps open between runs (a log), never a one-off task.
  z.object({ kind: z.literal("agent"), agent: AgentId, attempt: AttemptId, standing: z.boolean().optional() }),
  z.object({ kind: z.literal("connector"), connection: z.string(), externalId: z.string(), attestedOwner: z.boolean() }),
  // `standing` marks the open task an event routine's feed waits on, so a run of that routine is never taken for it.
  z.object({ kind: z.literal("schedule"), schedule: z.string(), standing: z.boolean().optional() }),
  z.object({ kind: z.literal("system") }),
]);
export type Actor = z.infer<typeof Actor>;
/** Whether an actor is the owner speaking by shape: a user, or a connector the connection attests as the owner. Who the user is
 *  (and that the connection may attest) is `policy.isOwnerPrincipal`'s to check; `OWNER_AUTHOR_SQL` is this rule over a JSON column. */
export const ownerSaid = (a: Actor): boolean => a.kind === "user" || (a.kind === "connector" && a.attestedOwner === true);
/** `ownerSaid` over an `Actor` JSON column (`col` is the column's SQL name). */
export const OWNER_AUTHOR_SQL = (col: string): string => `(${col}->>'kind' = 'user' or (${col}->>'kind' = 'connector' and ${col}->>'attestedOwner' = 'true'))`;

export const Input = z.object({ sender: Actor, authority: Authority, body: z.unknown() });
export type Input = z.infer<typeof Input>;

export type Refusal = { kind: "refused"; code: string; why: string; retryAt?: number };
/** The most text of one tool result a model is handed (the loop cuts beyond it); a merged sweep budgets within it. */
export const TOOL_RESULT_MAX = 16_000;
export const refuse = (code: string, why: string, retryAt?: number): Refusal => ({ kind: "refused", code, why, ...(retryAt === undefined ? {} : { retryAt }) });


/** A plain JSON object (not null, not an array). */
export const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
/** A repository as `owner/name`: each part up to 100 letters, digits, `_`, `.` or `-`. */
export const Repo = z.string().regex(REPO, "owner/name");
export const isRepo = (v: string): boolean => REPO.test(v);
/** The github module's setting listing the repos whose agent commits, branches and pull requests go out as the owner's sign-in, unsigned (docs/design/github-identity.md). */
export const OWNER_REPOS_SETTING = "github_human_repos";
/** The repos a saved `OWNER_REPOS_SETTING` value lists. */
export const ownerRepoList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((r): r is string => typeof r === "string" && isRepo(r)) : []);
/** Whether `repo` is one of `repos` (compared case-insensitively). */
export const ownerListed = (repos: readonly string[], repo: string): boolean => repos.some((r) => r.toLowerCase() === repo.toLowerCase());
/** What a caught value says: an Error's message, anything else as text. */
export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Order of two core release names, part by part as numbers (core-2026.12.20 < core-2026.12.20.1 < core-2026.12.21). */
export function compareCore(a: string, b: string): number {
  const [x, y] = [a, b].map((s) => s.replace(/^core-/, "").split(".").map(Number));
  for (let i = 0; i < 4; i++) {
    const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

// `box`: the call comes from an agent box (ADR 0024), which acts for the attempt only while it is at that generation.
export type AttemptRef = { ws: WorkspaceId; agent: AgentId; task: TaskId; attempt: AttemptId; fence: number; authority: Authority; box?: { sandbox: string; gen: number } };

// One source scope: the source (its `src_<source>` schema), the connection it reads with, the account and the scope.
export type SourceKey = { source: string; connection: string; account: string; scope: string };

// A sandbox's id: the launcher names and labels its containers by it, and every restart finds the sandbox by it.
export const SandboxId = z.string().regex(/^[a-z0-9_-]{1,64}$/).brand<"SandboxId">();
export type SandboxId = z.infer<typeof SandboxId>;

// One entry of a repository folder at a commit: its path inside the folder, its git mode, and, for a regular file, its
// size and its bytes (left out when the folder is over the read's bound). Sandbox `gitCache.tree`, read by the share export.
export type TreeEntry = { path: string; mode: string; size?: number; bytes?: Buffer };

/** The key of a module's `foreign_env` that names, comma-separated, its services nobody has set up yet (on demand). The updater leaves
 * them out; with no key every service runs, so an updater rendering a config pushed before the kernel knew of any keeps them all. */
export const IDLE_SERVICES = "@idle";
export const idleServices = (env: Record<string, string> | undefined): ReadonlySet<string> => new Set(env?.[IDLE_SERVICES]?.split(","));

// A local or third-party module's foreign-runtime container, as the kernel hands it to the updater in the host-apply
// body's `module_services` (phase 3b Task 10; official modules' containers stay the release's `foreign`). Closed on
// purpose: it names no mount, socket, secret or network, so a renderer has nothing to widen. The updater derives the rest:
// the container `serviceName` (the kernel's address for it), the network `aidenhq-mod-<module>` the kernel joins, the one
// volume `/var/lib/aidenhq/modules/<module>/<service>` when `volume`, and the runtime from `placement`.
export const ModuleServiceSpec = z.strictObject({
  module: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  service: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  tier: z.enum(["local", "third-party"]),
  image: z.string().regex(/^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/),
  port: z.number().int().min(1).max(65535),
  command: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()),
  volume: z.boolean(),
  limits: z.strictObject({ memoryMb: z.number().int().positive(), cpus: z.number().positive().optional(), pids: z.number().int().positive() }),
});
export type ModuleServiceSpec = z.infer<typeof ModuleServiceSpec>;

// FNV-1a over 64 bits: a pure, stable digest for a name suffix (not a security boundary).
const fnv64 = (text: string): string => {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(text)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h.toString(16).padStart(16, "0");
};
/**
 * A module's service container, which is also the kernel's address for it on the module's network: a readable prefix
 * and a digest of the exact pair, so `alpha-beta`/`echo` and `alpha`/`beta-echo` never share a name, within one DNS label.
 */
export const serviceName = (module: string, service: string) => `aidenhq-${`${module}-${service}`.slice(0, 30)}-${fnv64(`${module}\0${service}`)}`;
/** The vault file holding the bearer of an official service declared with `credential`: made by the updater, read by the kernel. */
export const serviceTokenFile = (module: string, service: string) => `${module}_${service}_token`.replaceAll("-", "_");

// The updater's settings contract (`PUT /config` and its answer), shared by the kernel and the standalone updater. The
// kernel sends one revision's host values; the updater answers for exactly that revision.
export const HostConfig = z.strictObject({
  revision: z.string().min(1),
  auto_update: z.enum(["on", "off"]).nullable(),
  timezone: z.string().nullable(),
  exposure: z.enum(["public", "tailscale", "local", "gateway"]).nullable(),
  // Sent only to an updater that lists the "telemetry" capability: an older one refuses a body with an unknown key.
  telemetry: z.boolean().optional(),
  // The id of the owner's latest telemetry change: a new one tells the updater consent moved even when the value is the same.
  telemetry_cut: z.string().optional(),
  app_front: z.string().optional(),
  deadman_url: z.string().optional(),
  // Official modules' foreign runtimes on (the release's `foreign`), by module name.
  foreign_enabled: z.array(z.string()),
  // The environment each enabled official adapter gets from its module's settings (`adapter_env`), by module then variable name.
  foreign_env: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  // A module door exists (an enabled official module serves a `share` service): 8447 is published, routed and opened only then.
  module_door: z.boolean().default(false),
  // Local and third-party modules' own containers, placed by the updater (phase 3b Task 10).
  module_services: z.array(ModuleServiceSpec),
  // Enabled modules the kernel has not loaded (still loading, or refused): their runtime is no desired state of this push, so the updater
  // leaves whatever of theirs it runs as it is, and only an owner turning the module off removes it.
  foreign_hold: z.array(z.string()).default([]),
});
export type HostConfig = z.infer<typeof HostConfig>;
export const HostResult = z.strictObject({ revision: z.string().min(1), state: z.enum(["applied", "failed"]), detail: z.string().optional() });
export type HostResult = z.infer<typeof HostResult>;

/**
 * The runtime a module's service gets on a host (owner decision, decisions.md 2026-12-06): a third-party service needs
 * gVisor (runsc) and stays off without it, with the fix; a trusted local one uses runsc when the host has it, else runc.
 */
export function placement(spec: Pick<ModuleServiceSpec, "tier">, host: { runsc: boolean }): { runtime: "runsc" | "runc" } | { disabled: string } {
  if (host.runsc) return { runtime: "runsc" };
  if (spec.tier === "third-party") return { disabled: "install gVisor (runsc) to run this module's service; see the install guide" };
  return { runtime: "runc" };
}

// A third-party module's pin: the repository and folder its marketplace resolved at install, approved with the sha, so
// a later fetch never asks the marketplace again.
/** A git repository a module source may name: https, or an absolute local path (the owner's own only). */
export const PIN_URL = /^(?:https:\/\/[\w.-]+(?::\d+)?\/[\w./~-]+|\/[\w./-]+)$/;
const pinPath = (p: string) => p === "" || p.split("/").every((x) => /^[\w.-]+$/.test(x) && x !== "." && x !== "..");
export const MarketplacePin = z.strictObject({
  marketplace: z.string().min(1).max(200),
  url: z.string().max(300).regex(PIN_URL, "an https URL or an absolute local path"),
  path: z.string().max(300).refine(pinPath, "a relative folder inside the repository"),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  // What the owner was shown at install or update (the effective-access preview): each agent key's tools as
  // `<connection>.<tool>:<access>`. A publish that would hand out more is refused until the owner reviews it again.
  consent: z.record(z.string().max(64), z.array(z.string().max(200).regex(/^[^:]+:(read|write|destructive)$/)).max(20_000)).optional(),
});
export type MarketplacePin = z.infer<typeof MarketplacePin>;

/** A tool's name as a model calls it: `<connection>__<tool>`, 1-64 of a-z, A-Z, 0-9, _ and -. */
export const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
export const modelToolName = (connection: string, tool: string) => `${connection}__${tool}`;

// One converted validator per distinct schema text, so a schema is compiled once however often its tool is called.
const validators = new Map<string, z.ZodType | { unreadable: string }>();
// JSON Schema patterns are ECMA-262 regexes; Zod 4 compiles them without `u`, so unicode property escapes match literal text.
function unicodePatterns(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object" || value instanceof RegExp || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) unicodePatterns(item, seen);
    return;
  }
  if (!isMap(value)) return;
  const zod = value._zod;
  const def = isMap(zod) && isMap(zod.def) ? zod.def : undefined;
  if (def && def.check === "string_format" && def.format === "regex" && def.pattern instanceof RegExp) {
    const pattern = def.pattern;
    if (!pattern.flags.includes("u")) {
      try {
        def.pattern = new RegExp(pattern.source, `${pattern.flags}u`);
      } catch {
        // A legacy pattern that is valid only without `u` keeps its original regex.
      }
    }
  }
  for (const item of Object.values(value)) unicodePatterns(item, seen);
}
/** The validator for a tool's JSON input schema, or why it cannot be read. The loop and the module host share it. */
export function inputValidator(schema: Record<string, unknown>): z.ZodType | { unreadable: string } {
  const key = JSON.stringify(schema);
  let v = validators.get(key);
  if (v === undefined) validators.set(key, (v = schemaValidator(schema)));
  return v;
}
/** The same, not kept: for a schema made for one call. */
export function schemaValidator(schema: Record<string, unknown>): z.ZodType | { unreadable: string } {
  try {
    const compiled = z.fromJSONSchema(schema);
    unicodePatterns(compiled);
    return compiled;
  } catch (err) {
    return { unreadable: `its input schema cannot be read (${err instanceof Error ? err.message.slice(0, 200) : "unreadable"})` };
  }
}

/**
 * Glean's search tools require a `_user_goal` (the user's request, for its own telemetry): a model is never asked for it, since it
 * cannot know what Glean wants and a call without it fails. The schema a model sees leaves it out (`withoutGoalArg`) and the module
 * host fills it in on the call (`wantsGoalArg`), from the call's own query.
 */
export const GOAL_ARG = "_user_goal";
export const wantsGoalArg = (schema: unknown): boolean => isMap(schema) && isMap(schema.properties) && Object.hasOwn(schema.properties, GOAL_ARG);
export function withoutGoalArg(schema: Record<string, unknown>): Record<string, unknown> {
  if (!wantsGoalArg(schema) || !isMap(schema.properties)) return schema;
  const rest = Object.fromEntries(Object.entries(schema).filter(([k]) => k !== "properties" && k !== "required"));
  const required = Array.isArray(schema.required) ? schema.required.filter((k) => k !== GOAL_ARG) : [];
  return { ...rest, properties: Object.fromEntries(Object.entries(schema.properties).filter(([k]) => k !== GOAL_ARG)), ...(required.length ? { required } : {}) };
}

/**
 * The functions in one request at which OpenRouter's managed tool search would stand every tool behind its own search, and some
 * upstreams then answer the model's call with its arguments gone (the model's call arrives as `{}` in OpenRouter's own response).
 * Its deferral protocol takes no higher floor than this, so a request under it carries `deferred_tools` asking for none.
 */
export const TOOL_SEARCH_LIMIT = 100;
/**
 * The functions of ours a run lists directly, in all (the harness's own built-ins are not ours and not counted): every core tool,
 * then its connection tools by use (its own calls, then the fleet's, then the ones its definition names), and the tail tools
 * (`core__tool_call`, `_find`, `_schema`) when connection tools are left over; those are reached by name through them.
 */
export const DIRECT_TOOLS = 80;
/** Why a catalog tool can't be offered to a model, if it can't: its model name, or an input schema it has but can't be read. */
export function toolUnavailable(connection: string, tool: string, schema: unknown): string | undefined {
  const name = modelToolName(connection, tool);
  if (!TOOL_NAME.test(name)) return `tool ${tool}: its model name ${name} is not 1-64 of a-z, A-Z, 0-9, _ and -`;
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return undefined;
  const v = inputValidator(Object.fromEntries(Object.entries(schema)));
  return "unreadable" in v ? `tool ${tool}: ${v.unreadable}` : undefined;
}
export const TOOL_LIST_UNREAD = "its module did not answer its tool list, so it is unavailable until a refresh reads it";
export const unreadToolDrift = (tool: string) => `tool ${tool}: ${TOOL_LIST_UNREAD}`;

/** The staged-file key (under the asking module) a check's uploaded input is kept under: its sha256, which an `input` spec field names. */
export const CHECK_INPUT_PREFIX = "check-input:";
export const checkInputKey = (sha256: string) => `${CHECK_INPUT_PREFIX}${sha256}`;

type AskQuestion = { question: string; options: string[]; multi?: boolean };

// The form an ask offers: `<!-- aidenhq-questions:[{"question","options","multi"?}] -->` in its question, at most four
// questions of five options. An option that reads like an approval is dropped (only a card or the owner's own words
// approve), and a question left without options goes with it.
const QUESTIONS = /<!-- aidenhq-questions:(\[[^\n]*?\]) -->/;
const RawQuestion = z.object({ question: z.string().min(1), options: z.array(z.unknown()), multi: z.boolean().optional() });
// `options` are the ask's first question's own, for one-tap answers; none when that question was dropped.
export function askForm(body: string): { text: string; options: string[]; questions: AskQuestion[] } {
  const m = QUESTIONS.exec(body);
  const text = body.replace(QUESTIONS, "").trim();
  let raw: unknown;
  try {
    raw = m?.[1] ? JSON.parse(m[1]) : undefined;
  } catch {
    raw = undefined;
  }
  const kept = (Array.isArray(raw) ? raw : []).slice(0, 4).map((q): AskQuestion | undefined => {
    const r = RawQuestion.safeParse(q);
    if (!r.success) return undefined;
    const options = r.data.options.filter((o): o is string => typeof o === "string" && o.length > 0 && !/^\s*(apply|approve|reject)\b/i.test(o)).slice(0, 5);
    return options.length ? { question: r.data.question, options, ...(r.data.multi ? { multi: true } : {}) } : undefined;
  });
  const questions = kept.filter((q): q is AskQuestion => q !== undefined);
  return { text, options: kept[0]?.options ?? [], questions: questions.length ? questions : [{ question: text, options: [] }] };
}


// ---- The owner profile's "Owner decisions": one standing decision per `- ` line under that heading (settings keeps them).

export const DECISIONS_HEAD = /^#{1,6}\s+Owner decisions\s*$/i;
export const DECISIONS_HEADING = /^#{1,6}\s/;
export const DECISIONS_INTRO = "The owner's standing decisions: rules you follow, and the first place you look before asking anyone. `owner_profile` has their whole profile.";
/** The decision lines under the profile's "Owner decisions" heading, as written (each a `- ` line). */
export function ownerDecisions(profile: string): string[] {
  const lines = profile.split("\n");
  const head = lines.findIndex((l) => DECISIONS_HEAD.test(l));
  if (head < 0) return [];
  const end = lines.findIndex((l, i) => i > head && DECISIONS_HEADING.test(l));
  return lines.slice(head + 1, end < 0 ? undefined : end).map((l) => l.trim()).filter((l) => /^-\s/.test(l));
}

// The block every agent run carries. The decisions are
// the owner's own words (record_decision takes nothing else), so a runtime places it unfenced; the newest are kept when
// they run long, and `owner_profile` has the rest.
export const DECISIONS_MAX = 6_000;
/** The owner's decisions as one prompt block, or "" when there are none. */
export function ownerDecisionsBlock(profile: string): string {
  const lines = ownerDecisions(profile);
  const kept: string[] = [];
  let size = 0;
  for (const l of [...lines].reverse()) {
    if (size + l.length + 1 > DECISIONS_MAX) break;
    kept.unshift(l);
    size += l.length + 1;
  }
  if (!kept.length) return "";
  const more = lines.length - kept.length;
  return [
    "## Owner decisions",
    DECISIONS_INTRO,
    kept.join("\n"),
    more ? `(${more} older decision${more === 1 ? "" : "s"} in \`owner_profile\`.)` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// A module prompt's selectors, as today's manifests write them: every `when` test holds and no `unless` test does.
// `tools` and `tools_any` name `<connection>.<tool>`; `modules` names loaded modules; `fields` tests the agent's fields
// (`true` means set and not false, anything else equal; `module` is the module the agent belongs to). Strict, so an
// unknown selector fails instead of matching more; `roles` is gone (roles became grants) and its error names the fix.
const Test = z.strictObject({
  tools: z.array(z.string()).optional(),
  tools_any: z.array(z.string()).optional(),
  modules: z.array(z.string()).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
  roles: z.never({ error: "roles selectors are gone (roles became grants): select on a tool instead, with tools or tools_any" }).optional(),
});
export const PromptApplies = z.strictObject({ when: Test.optional(), unless: Test.optional() });
export type PromptApplies = z.infer<typeof PromptApplies>;
export type AgentView = { tools: ReadonlySet<string>; modules: readonly string[]; fields: Readonly<Record<string, unknown>> };

const holds = (t: z.infer<typeof Test>, a: AgentView): boolean[] => [
  ...(t.tools ?? []).map((x) => a.tools.has(x)),
  ...(t.tools_any ? [t.tools_any.some((x) => a.tools.has(x))] : []),
  ...(t.modules ?? []).map((m) => a.modules.includes(m)),
  ...Object.entries(t.fields ?? {}).map(([f, v]) => (v === true ? a.fields[f] != null && a.fields[f] !== false : a.fields[f] === v)),
];
export const applies = (p: PromptApplies, a: AgentView) => holds(p.when ?? {}, a).every(Boolean) && !holds(p.unless ?? {}, a).some(Boolean);
/** The prompts whose selectors hold for the agent: the only ones its context renders or ranks its tools by. */
export const selectPrompts = <P extends { applies: PromptApplies }>(prompts: readonly P[], a: AgentView): P[] => prompts.filter((p) => applies(p.applies, a));

// HTML comments are invisible on the Board, so text hidden in them never reaches the model as if a person had shown it.
export const stripHidden = (text: string) => text.replace(/<!--[\s\S]*?-->/g, "");

/** The first `max` UTF-16 units at most, never splitting a surrogate pair (Postgres refuses a lone one in jsonb). */
export const head = (text: string, max: number) => text.slice(0, text.length > max && /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max);

/** At most `max` UTF-16 units, saying how many code cut. */
export function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = head(text, max);
  return `${kept}…(cut ${text.length - kept.length} chars)`;
}

/** Runs `fn` now and then every `ms`, never two at once (a slow run makes the next one wait rather than stack up); a failure is
 *  logged under `name`, once per cause until a run succeeds. */
export function every(name: string, ms: number, fn: () => Promise<unknown>): { stop(): void } {
  let busy = false;
  let last = "";
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await fn();
      last = "";
    } catch (e) {
      const text = errText(e);
      if (text !== last) {
        // `name` is usually `component: what` (the updater's jobs, the kernel's loops).
        const at = name.indexOf(": ");
        log("error", at < 0 ? "kernel" : name.slice(0, at), `${at < 0 ? name : name.slice(at + 2)} failed:`, text);
      }
      last = text;
    } finally {
      busy = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), ms);
  return { stop: () => clearInterval(timer) };
}

/** Asks `probe` (given the time left) every `every` ms until it says yes; past `ms` it throws `<what> did not happen within N s`. */
export async function until(what: string, ms: number, probe: (leftMs: number) => Promise<boolean>, o: { every?: number; now?: () => number; sleep?: (ms: number) => Promise<unknown> } = {}): Promise<void> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((t: number) => new Promise((r) => setTimeout(r, t)));
  const end = now() + ms;
  for (;;) {
    if (await probe(Math.max(end - now(), 1_000))) return;
    if (now() >= end) throw new Error(`${what} did not happen within ${Math.round(ms / 1000)} s`);
    await sleep(o.every ?? 500);
  }
}

/** The kernel's `GET /ready` answer (lifecycle/open.ts `mountLifecycle` writes it): held, with the release it is prepared as once
 *  its checks passed; the database down; or ready, with its release and install id. The one reader every probe compares fields of. */
type ReadyState = { state: "held"; prepared?: string } | { state: "db-down"; release: string } | { state: "ready"; release: string; install?: string } | { state: "unknown" };
export function readyState(status: number, body: string): ReadyState {
  const [mark, a, b] = body.trim().split(" ");
  if (status >= 200 && status < 300 && mark === "aidenhq-ready" && a) return { state: "ready", release: a, ...(b ? { install: b } : {}) };
  if (status === 503 && mark === "aidenhq-held") return a === "prepared" && b ? { state: "held", prepared: b } : { state: "held" };
  if (status === 503 && mark === "aidenhq-db-down" && a) return { state: "db-down", release: a };
  return { state: "unknown" };
}
export type { RunEndCode, ToolFailure } from "./telemetry.ts";
export { AnswerVerdict, Capability, EligibleOffer, isBound, Principal, RequestPolicy, Visibility, ToolOutside, type Delivery, type PolicyCall, type Provenance, type Release, type RequestCode, type RequestFacts, type RequestRefusal, UNBOUND } from "./request.ts";
export { AskAudience, Cell, PrincipalFacts, POLICY_KINDS, REQUEST_CODES, Tier } from "./request.ts"; // test seam: Lane 0 contract; the services card (L3) and the decision log (L1, L8) read them; L4 writes ask_audiences and principal_facts, L5 reads them

/** A declared browser sign-in a chat may ask the owner to connect: the scopes each optional group adds, and what the module says about using it for a kind of access. */
/** `setup`: the module's own setup flow, and whether Connect still needs it to make its sign-in app first. */
export type ConnectOffer = { connection: string; module: string; label: string; setup: "needed" | "done" | "none"; groups: Record<string, readonly string[]>; access?: Record<string, { label: string; scopes?: string[] | undefined; before?: string | undefined }> };
/** Whether a connection holds a usable sign-in for what was asked: `no_access` is signed in without the access. */
export type Holding = "held" | "no_access" | "none";
export type ConnectSignins = { offers(): ConnectOffer[]; holds(connection: string, o?: { account?: string; scopes?: readonly string[] }): Promise<Holding> };

/** An account's name on a connection, as Connections lists it: not an email address. */
export const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export { NOT_A_DEFECT, RUN_CAUSE_SAYS, runCause } from "./run-cause.ts";
export { type ChangeWords, changeWords, HIDDEN_CHARS, outline, plainWords } from "./change-words.ts";

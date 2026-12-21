// Ship's per-repo settings (the one `ship` setting): presets, a repo's effective settings, validation, and what a change
// loosens. Every knob is per repo with no floor in code; a `null` cap is unlimited.
// A saved value's workflow `actions` and caps `same_check_heads`, `usd` and `requeue_on_timeout` are ignored.
import { z, isMap, REPO_NAME, type HostApi } from "@aidenhq/core-sdk";

export const CAP_KEYS = ["wakes_per_head", "ci_rounds", "rounds"] as const;
const RETIRED_CAPS = ["same_check_heads", "usd", "requeue_on_timeout"];
export const TIERS = ["skip", "trivial", "standard", "sensitive"] as const;
export const FIX = ["conflicts", "ci", "review"] as const;
const HANDOFF = ["none", "label", "all"] as const;
const REBASE = ["conflict", "behind"] as const;
const MERGE = ["off", "ready"] as const;
/** The repo's stop label, or `ship:stop` (the hold `pr_hold` puts on): GitHub treats label names as one whatever their case, as the code host's merge rule does. */
export const isStopLabel = (name: string, s: { stop_label: string }): boolean => ["ship:stop", s.stop_label].some((l) => name.toLowerCase() === l.toLowerCase());
export const APPROVE = ["off", "observe", "on"] as const;
const DEPENDABOT = ["off", "failing", "all"] as const;
const WORKFLOW = /^[\w.-]{1,100}\.ya?ml$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(\[bot\])?$/;

const count = z.union([z.null(), z.number().int().min(0)]);
const Caps = z.strictObject(Object.fromEntries(CAP_KEYS.map((k) => [k, count.optional()])));
const Tier = z.strictObject({ approve: z.enum(APPROVE).optional(), merge: z.enum(MERGE).optional() });
// `skip` has no review to approve on, and a repo code review doesn't watch has no tier.
const MergeOnly = z.strictObject({ merge: z.enum(MERGE).optional() });
const Generated = z
  .strictObject({ globs: z.array(z.string().min(1).max(300)).optional(), command: z.string().max(500).optional(), ci: z.string().regex(WORKFLOW, "the file name in .github/workflows of the workflow that regenerates these paths").optional() })
  .refine((g) => !(g.ci && g.command), "a command or a ci workflow, not both");

const Entry = z.strictObject({
  preset: z.enum(["cautious", "full"]).optional(),
  enabled: z.boolean().optional(),
  handoff: z.enum(HANDOFF).optional(),
  rebase: z.enum(REBASE).optional(),
  generated: z.union([z.null(), Generated]).optional(),
  fix: z.array(z.enum(FIX)).optional(),
  protected: z.array(z.string().min(1).max(300)).optional(),
  caps: Caps.optional(),
  by_tier: z.strictObject({ skip: MergeOnly.optional(), trivial: Tier.optional(), standard: Tier.optional(), sensitive: Tier.optional() }).optional(),
  unwatched: MergeOnly.optional(),
  stop_label: z.string().min(1).max(50).optional(),
  ignore_authors: z.array(z.string().regex(LOGIN)).max(50).optional(),
  dependabot: z.enum(DEPENDABOT).optional(),
  quiet_pr_days: z.union([z.null(), z.number().int().min(1).max(365)]).optional(),
});
// A value saved before the cut keeps working: its retired keys are dropped before it is read.
const retired = (e: unknown): unknown => {
  if (!isMap(e)) return e;
  const { actions: _actions, ...rest } = e;
  return isMap(rest.caps) ? { ...rest, caps: Object.fromEntries(Object.entries(rest.caps).filter(([k]) => !RETIRED_CAPS.includes(k))) } : rest;
};
const EntryOrPreset = z.preprocess(retired, z.union([z.enum(["cautious", "full"]), Entry]));
const Raw = z.strictObject({ defaults: EntryOrPreset.optional(), repos: z.record(z.string(), EntryOrPreset).optional() });

export type Tier = (typeof TIERS)[number];
export type Settings = {
  enabled: boolean;
  handoff: (typeof HANDOFF)[number];
  rebase: (typeof REBASE)[number];
  generated: { globs: string[]; command: string; ci?: string } | null;
  fix: (typeof FIX)[number][];
  protected: string[];
  caps: Record<(typeof CAP_KEYS)[number], number | null>;
  /** Per risk tier: whether the GitHub App approves a PR the branch rules need a review on (`skip` has no review to approve on, so its approve is always off) and whether Ship merges. */
  by_tier: Record<Tier, { approve: (typeof APPROVE)[number]; merge: (typeof MERGE)[number] }>;
  unwatched: { merge: (typeof MERGE)[number] };
  stop_label: string;
  ignore_authors: string[];
  dependabot: (typeof DEPENDABOT)[number];
  quiet_pr_days: number | null;
};

// Protected paths bind the model's fixes only: the deterministic repair may regenerate lockfiles.
const PROTECTED = ["**/package-lock.json", "**/bun.lock", "**/pnpm-lock.yaml", "**/yarn.lock", ".github/**", "**/.eslintrc*", "**/eslint.config.*", "**/.oxlintrc*", "**/oxlint.config.*", "**/oxlint-plugin.*", "**/oxlint-suppressions.json", "**/vitest.config.*", "**/jest.config.*", "**/tsconfig*.json", "**/CODEOWNERS"];
// One object per tier (a preset never shares one between tiers or with `unwatched`).
const ready = () => ({ approve: "off", merge: "ready" }) as const;
const CAUTIOUS: Settings = {
  enabled: true,
  handoff: "label",
  rebase: "conflict",
  generated: null,
  fix: ["conflicts", "ci", "review"],
  protected: PROTECTED,
  caps: { wakes_per_head: 3, ci_rounds: 3, rounds: 30 },
  by_tier: { skip: ready(), trivial: { ...ready(), approve: "on" }, standard: { ...ready(), approve: "observe" }, sensitive: ready() },
  unwatched: { merge: "ready" },
  stop_label: "ship:stop",
  ignore_authors: [],
  dependabot: "off",
  quiet_pr_days: null,
};
// Unguarded at Ship's own policy layer once handed a PR (a person's PR still waits for `ship` or `/ship`); host rules,
// code-owner reviews and kernel authority still apply.
const FULL: Settings = { ...CAUTIOUS, protected: [], caps: { wakes_per_head: null, ci_rounds: null, rounds: null }, by_tier: { skip: ready(), trivial: { ...ready(), approve: "on" }, standard: { ...ready(), approve: "on" }, sensitive: { ...ready(), approve: "on" } }, unwatched: { merge: "ready" } };
export const PRESETS = { cautious: CAUTIOUS, full: FULL };

type Entry = z.infer<typeof Entry>;
const entryOf = (e: z.infer<typeof EntryOrPreset> | undefined): Entry => (typeof e === "string" ? { preset: e } : (e ?? {}));
const lower = (s: string) => s.toLowerCase();

/** A preset with an entry's own fields over it. The generated block's absent parts take their empty values. */
function resolve(preset: "cautious" | "full", over: Entry): Settings {
  const s: Settings = structuredClone(PRESETS[preset]);
  const { preset: _p, caps, by_tier, unwatched, generated, ...plain } = over;
  for (const [k, v] of Object.entries(caps ?? {})) if (v !== undefined && z.enum(CAP_KEYS).safeParse(k).success) Object.assign(s.caps, { [k]: v });
  for (const t of TIERS) {
    const own = by_tier?.[t];
    // The tier's object is replaced, never changed in place.
    s.by_tier[t] = { ...s.by_tier[t], ...(own?.merge ? { merge: own.merge } : {}), ...(own && "approve" in own && own.approve ? { approve: own.approve } : {}) };
  }
  if (unwatched?.merge) s.unwatched = { merge: unwatched.merge };
  if (generated !== undefined) s.generated = generated === null ? null : { globs: generated.globs ?? [], command: generated.command ?? "", ...(generated.ci ? { ci: generated.ci } : {}) };
  Object.assign(s, Object.fromEntries(Object.entries(plain).filter(([, v]) => v !== undefined)));
  return s;
}

function parsed(raw: unknown): z.infer<typeof Raw> {
  const r = Raw.safeParse(raw ?? {});
  return r.success ? r.data : {};
}

/** The fleet's own repos (`org/*` or one `owner/name`): Ship works them with no entry of its own. */
const covers = (fleet: string[], repo: string) =>
  fleet.some((c) => {
    const [a, b] = lower(c).split("/");
    const [r, n] = lower(repo).split("/");
    return (a === "*" || a === r) && (b === "*" || b === n);
  });

/** An entry of its own can be dropped from Ship only where the fleet doesn't cover the repo anyway. */
export const removable = (repo: string, fleet: string[], hasEntry: boolean) => hasEntry && !covers(fleet, repo);

/** A repo's effective settings, or null when it is not Ship's (no entry of its own and outside the fleet). */
export function effective(raw: unknown, repo: string, fleet: string[]): Settings | null {
  const r = parsed(raw);
  const key = Object.keys(r.repos ?? {}).find((k) => lower(k) === lower(repo));
  if (!key && !covers(fleet, repo)) return null;
  const d = entryOf(r.defaults);
  const base = d.preset ?? "cautious";
  if (!key) return resolve(base, d);
  const e = entryOf(r.repos?.[key]);
  // An entry that names no preset inherits the defaults' own fields; one that names a preset starts from it.
  if (e.preset) return resolve(e.preset, e);
  // A tier's fields merge one by one: a repo's merge-only override keeps the defaults' approve for that tier.
  const tiers = Object.fromEntries(TIERS.map((t) => [t, { ...d.by_tier?.[t], ...e.by_tier?.[t] }]));
  return resolve(base, { ...d, ...e, caps: { ...d.caps, ...e.caps }, by_tier: tiers, unwatched: { ...d.unwatched, ...e.unwatched } });
}

/** One sentence per problem: the raw setting must be `{ defaults?, repos? }` of presets or maps of known fields. */
export function validate(raw: unknown): string[] {
  const r = Raw.safeParse(raw ?? {});
  const bad = Object.keys(isMap(raw) && isMap(raw.repos) ? raw.repos : {}).filter((k) => !REPO_NAME.test(k)).map((k) => `${k.slice(0, 100)} isn't owner/name, for example acme/api`);
  return [...(r.success ? [] : r.error.issues.map((i) => `${i.path.join(".") || "ship"}: ${i.message}`)), ...bad];
}

const rank = (list: readonly string[], v: string) => list.indexOf(v);
const raised = (a: number | null, b: number | null) => (b === null ? a !== null : a !== null && b > a);

/** What `after` loosens against `before`: each is the owner's to approve, never an agent's. */
export function loosens(before: unknown, after: unknown, fleet: string[]): string[] {
  const b = parsed(before), a = parsed(after);
  const out: string[] = [];
  const diff = (name: string, x: Settings, y: Settings) => {
    const add = (f: string) => out.push(`${name}.${f}`);
    if (y.enabled && !x.enabled) add("enabled");
    if (rank(HANDOFF, y.handoff) > rank(HANDOFF, x.handoff)) add("handoff");
    if (y.rebase === "behind" && x.rebase !== "behind") add("rebase");
    // `failing` merges green bumps unasked and `all` files a task for each; closing quiet human PRs too: the owner's.
    if (y.dependabot !== "off" && y.dependabot !== x.dependabot) add("dependabot");
    if (y.quiet_pr_days !== null && (x.quiet_pr_days === null || y.quiet_pr_days < x.quiet_pr_days)) add("quiet_pr_days");
    for (const t of TIERS) {
      if (rank(APPROVE, y.by_tier[t].approve) > rank(APPROVE, x.by_tier[t].approve)) add(`by_tier.${t}.approve`);
      if (y.by_tier[t].merge === "ready" && x.by_tier[t].merge !== "ready") add(`by_tier.${t}.merge`);
    }
    if (y.unwatched.merge === "ready" && x.unwatched.merge !== "ready") add("unwatched.merge");
    if (y.fix.some((f) => !x.fix.includes(f))) add("fix");
    if (x.protected.some((p) => !y.protected.includes(p))) add("protected");
    for (const k of CAP_KEYS) if (raised(x.caps[k], y.caps[k])) add(`caps.${k}`);
    if ((y.generated?.globs ?? []).some((g) => !(x.generated?.globs ?? []).includes(g))) add("generated.globs");
    if (x.generated && !y.generated) add("generated");
    const ignored = new Set(x.ignore_authors.map(lower));
    if (y.ignore_authors.some((l) => !ignored.has(lower(l)))) add("ignore_authors");
  };
  const dx = resolve(entryOf(b.defaults).preset ?? "cautious", entryOf(b.defaults));
  const dy = resolve(entryOf(a.defaults).preset ?? "cautious", entryOf(a.defaults));
  diff("defaults", dx, dy);
  const repos = new Set([...Object.keys(b.repos ?? {}), ...Object.keys(a.repos ?? {})].map(lower));
  for (const r of [...repos].sort()) {
    const x = effective(before, r, fleet), y = effective(after, r, fleet);
    // A new entry (a repo added to Ship) is the owner's.
    if (!x && y) out.push(`${r}.enabled`);
    else if (x && y) diff(r, x, y);
    // An entry of its own also lists the repo for fleet work (the git reach `repos` declares), even where a fleet pattern already covered it.
    const had = Object.keys(b.repos ?? {}).some((k) => lower(k) === r), has = Object.keys(a.repos ?? {}).some((k) => lower(k) === r);
    if (!had && has && !out.includes(`${r}.enabled`)) out.push(`${r}.listed`);
  }
  return out;
}

/** The preset a repo's effective settings start from: its own entry's, else the defaults'. */
export function presetOf(raw: unknown, repo: string): "cautious" | "full" {
  const r = parsed(raw);
  const key = Object.keys(r.repos ?? {}).find((k) => lower(k) === lower(repo));
  const d = entryOf(r.defaults).preset ?? "cautious";
  return (key ? entryOf(r.repos?.[key]).preset : undefined) ?? d;
}

const Value = z.object({ value: z.unknown(), rev: z.number().optional() }).optional();
/** Ship's settings from one read: the values, the revisions they are at (a change computed from them is pinned to those), and each
 *  repo's effective settings (`of`), resolved once a read. */
export async function readConfig(ctx: HostApi): Promise<{ raw: unknown; paused: boolean; codeAgent: string; fleet: string[]; revs: Record<string, number>; of: (repo: string) => Settings | null }> {
  const got = z.record(z.string(), Value).parse(await ctx.host("settings.read", { keys: ["ship", "ship_paused", "ship_fleet", "github_fleet_org", "code_agent"] }));
  // The fleet's own repos are Ship's with no entry: the agents org (the github module's `github_fleet_org`, whose repos the change feed watches), and what the owner lists.
  const text = (key: string) => z.string().trim().min(1).catch("").parse(got[key]?.value);
  const own = text("github_fleet_org") ? [`${text("github_fleet_org")}/*`] : [];
  const raw = got.ship?.value;
  const fleet = [...z.array(z.string()).catch([]).parse(got.ship_fleet?.value), ...own];
  const known = new Map<string, Settings | null>();
  const of = (repo: string) => {
    const k = lower(repo);
    if (!known.has(k)) known.set(k, effective(raw, k, fleet));
    return known.get(k) ?? null;
  };
  // The agent that takes code work (the core setting `code_agent`): read each pass, so a change files new work to the new agent at once.
  return { raw, paused: got.ship_paused?.value === true, codeAgent: z.string().min(1).parse(got.code_agent?.value), fleet, revs: Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v?.rev ?? 0])), of };
}
export type Cfg = Awaited<ReturnType<typeof readConfig>>;

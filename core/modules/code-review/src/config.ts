// settings.code_review as the module reads it: the watched repos, each with its class, risk-tier rules and the combos each
// tier runs at each moment (a preset with by_tier over it). A repo that does not validate is dropped loudly (its error is
// listed), never half-used. A combo's model resolves at run time through core's model roles.
import { createHash } from "node:crypto";
import { authorKind, DEFAULT_RULES, parseRules, REPO_CLASSES, TIERS, type AuthorKind, type RepoClass, type Rule, type Tier } from "../recipe/tiers.ts";
import { isMap, REPO_NAME, text } from "@aidenhq/core-sdk";
import { ENGINE_NAMES, ENGINES, isEngine, MODEL, type Engine } from "../recipe/engine-types.ts";

/** The efforts each engine a combo may name takes, as the board and the tools list them. */
export const comboEfforts = (): Record<string, readonly string[]> => Object.fromEntries(ENGINE_NAMES.map((e) => [e, ENGINES[e].efforts]));

/** One review run's reviewer. A mandatory combo's review gates the repo's merges. */
export type Combo = { engine: Engine; model: string; effort: string; mandatory: boolean };
const MOMENTS = ["on_open", "on_push"] as const;
export type Moment = "open" | "push";
export type TierCfg = {
  on_open: Combo[];
  on_push: Combo[];
  /** How many pushes of a PR in this tier get an on_push review; later heads are gated by the opening review and the findings still open. null: every push. */
  push_rounds: number | null;
};
export type Entry = {
  repo: string;
  preset: Preset;
  repo_class: RepoClass;
  rules: Rule[];
  tiers: Record<Tier, TierCfg>;
  drafts: boolean;
  /** manual: a fork PR is reviewed only when someone with write access asks; auto: like any other. */
  forks: "manual" | "auto";
  ignore: string[];
  max_nits: number;
  /** A hash of the repo class and rules: with the author kind, `tierStamp` keys a stored tier. */
  hash: string;
};
/** `fleet`: the fleet's GitHub org (lower case, or ""): a repo of it the setting doesn't name yet is added to it (`awaitsAdd`). `named`: every repo the setting names, stopped ones (`off`) included. */
export type Config = { repos: Entry[]; errors: string[]; fleet: string; named: string[]; notices: string[] };

/** Whether the module reviews a head by itself: a draft only when the entry reviews drafts, a fork only when it reviews forks automatically. */
export const reviewsItself = (entry: Entry, p: { draft: boolean; fork: boolean }): boolean => !(p.draft && !entry.drafts) && !(p.fork && entry.forks === "manual");

/** The author kind a stored PR row was classified with, from the facts the row keeps. */
export const rowAuthorKind = (r: { author?: unknown; association?: unknown; own?: unknown; fork?: unknown }): AuthorKind =>
  authorKind(text(r.author), text(r.association), r.own === true, r.fork === true);

/** A stored tier's cache key: the entry hash (repo class and rules) and the author kind it was classified with. */
export const tierStamp = (entry: Entry, author: AuthorKind): string => `${entry.hash}:${author}`;

/** The tier a PR row stored for `head`, when it was read under the entry's present rules (and, unless `author` says otherwise, the row's own author kind). */
export function storedTier(entry: Entry, row: Record<string, unknown> | undefined, head: string, author: AuthorKind = rowAuthorKind(row ?? {})): { name: Tier; cfg: TierCfg } | undefined {
  return row?.tier_head === head && row.tier_config === tierStamp(entry, author) ? tierOf(entry, text(row.tier)) : undefined;
}

/** The repo's entry in the setting, or none (not reviewed). */
export function entryOf(cfg: Config, repo: string): Entry | undefined {
  const name = repo.toLowerCase();
  return cfg.repos.find((r) => r.repo === name);
}

/** A repo of the fleet's org the setting doesn't name yet, neither listed nor stopped: the module adds it (settings.ts `addFleetRepos`). */
export const awaitsAdd = (cfg: Config, repo: string): boolean => {
  const name = repo.toLowerCase();
  return Boolean(cfg.fleet) && name.startsWith(`${cfg.fleet}/`) && REPO_NAME.test(name) && !cfg.named.includes(name);
};

export const DEFAULT_MODEL = "~deepseek/deepseek-flash-latest";
const TERRA = "~openai/gpt-terra-latest";
const LUNA = "~openai/gpt-luna-latest";
const HAIKU = "anthropic/claude-haiku-5.5";
const m = (engine: Engine, model: string, effort: string): Combo => ({ engine, model, effort, mandatory: true });
const NONE: TierCfg = { on_open: [], on_push: [], push_rounds: 0 };
/** The presets a repo starts from (default standard): what each tier runs. Every combo is mandatory (ship approves only on a review that covers the head). */
export const PRESETS = {
  light: {
    skip: NONE,
    trivial: { on_open: [m("codex", DEFAULT_MODEL, "low")], on_push: [], push_rounds: 0 },
    standard: { on_open: [m("codex", DEFAULT_MODEL, "medium")], on_push: [], push_rounds: 0 },
    sensitive: { on_open: [m("codex", TERRA, "medium")], on_push: [m("codex", TERRA, "low")], push_rounds: 1 },
  },
  standard: {
    skip: NONE,
    trivial: { on_open: [m("codex", LUNA, "medium")], on_push: [], push_rounds: 0 },
    standard: { on_open: [m("codex", TERRA, "medium")], on_push: [m("claude-code", HAIKU, "low")], push_rounds: 1 },
    sensitive: { on_open: [m("codex", TERRA, "medium")], on_push: [m("claude-code", HAIKU, "low")], push_rounds: 2 },
  },
  thorough: {
    skip: NONE,
    trivial: { on_open: [m("codex", DEFAULT_MODEL, "medium")], on_push: [m("codex", TERRA, "low")], push_rounds: 1 },
    standard: { on_open: [m("codex", TERRA, "medium"), m("codex", DEFAULT_MODEL, "medium")], on_push: [m("codex", TERRA, "low")], push_rounds: 2 },
    sensitive: { on_open: [m("codex", TERRA, "high"), m("claude-code", "anthropic/claude-sonnet-5.5", "high")], on_push: [m("codex", TERRA, "medium")], push_rounds: 3 },
  },
} satisfies Record<string, Record<Tier, TierCfg>>;
export type Preset = keyof typeof PRESETS;

const isPreset = (v: unknown): v is Preset => typeof v === "string" && Object.hasOwn(PRESETS, v);
const isClass = (v: unknown): v is RepoClass => REPO_CLASSES.some((c) => c === v);
const isTier = (v: unknown): v is Tier => TIERS.some((t) => t === v);

export const gated = (t: Pick<TierCfg, "on_open" | "on_push">) => [...t.on_open, ...t.on_push].some((c) => c.mandatory);
/** A gated tier whose on_push has no mandatory combo: the PR's opening review stands for every later head. */
export const openOnly = (t: Pick<TierCfg, "on_open" | "on_push">) => t.on_open.some((c) => c.mandatory) && !t.on_push.some((c) => c.mandatory);
/** The tier named `name` as the rubric's pair, or undefined when it is not a tier. */
export const tierOf = (e: Entry, name: string): { name: Tier; cfg: TierCfg } | undefined => {
  const t = TIERS.find((x) => x === name);
  return t ? { name: t, cfg: e.tiers[t] } : undefined;
};
/** Whether any tier of the repo has a mandatory combo: the repo's merges wait on code review, so its heads carry the status. */
export const gatesAny = (e: Entry) => TIERS.some((t) => gated(e.tiers[t]));
export const label = (c: { engine: string; model: string; effort: string }) => `${c.engine} · ${c.model} · ${c.effort}`;
export const sameCombo = (a: Pick<Combo, "engine" | "model" | "effort">, b: Pick<Combo, "engine" | "model" | "effort">) => a.engine === b.engine && a.model === b.model && a.effort === b.effort;

const MAX_COMBOS = 4;

/** The engine's old name, renamed `codex` (2026-12-12). A file we can't edit may still name it: it reads as `codex`, with a notice from readConfig. */
const RENAMED_ENGINE = "codex-native";

/** The setting with every reviewer combo's old engine name renamed (what a save writes); `renamed` says whether any was. Reads only the by_tier combos `entry` reads. */
export function canonicalSetting(doc: unknown): { value: unknown; renamed: boolean } {
  let renamed = false;
  const fix = (v: unknown): unknown => {
    if (!isMap(v) || v.engine !== RENAMED_ENGINE) return v;
    renamed = true;
    return { ...v, engine: "codex" };
  };
  if (!isMap(doc) || !Array.isArray(doc.repos)) return { value: doc, renamed };
  const repos = doc.repos.map((r) => {
    if (!isMap(r) || !isMap(r.by_tier)) return r;
    const by = Object.fromEntries(Object.entries(r.by_tier).map(([t, v]) => [t, !isMap(v) ? v : Object.fromEntries(Object.entries(v).map(([k, c]) => [k, Array.isArray(c) ? c.map(fix) : c]))]));
    return { ...r, by_tier: by };
  });
  return { value: { ...doc, repos }, renamed };
}

export function combo(given: unknown): Combo | { error: string } {
  if (!isMap(given)) return { error: "a combo is { engine, model, effort }" };
  const raw = given.engine === RENAMED_ENGINE ? { ...given, engine: "codex" } : given;
  const extra = Object.keys(raw).filter((k) => !["engine", "model", "effort", "mandatory"].includes(k));
  if (extra.length) return { error: `unknown field ${extra.join(", ")} (a combo is engine, model, effort and optionally mandatory)` };
  if (!isEngine(raw.engine)) return { error: `engine is one of ${ENGINE_NAMES.join(", ")}` };
  if (typeof raw.model !== "string" || !MODEL.test(raw.model)) return { error: "model is a model id such as ~deepseek/deepseek-flash-latest, or a role (role:checker)" };
  const efforts: readonly string[] = ENGINES[raw.engine].efforts;
  if (typeof raw.effort !== "string" || !efforts.includes(raw.effort)) return { error: `effort for ${raw.engine} is one of ${efforts.join(", ")}` };
  if (raw.mandatory !== undefined && typeof raw.mandatory !== "boolean") return { error: "mandatory is true or false" };
  return { engine: raw.engine, model: raw.model, effort: raw.effort, mandatory: raw.mandatory === true };
}

export function combos(raw: unknown, what: string): Combo[] | { error: string } {
  if (!Array.isArray(raw)) return { error: `${what} is a list of { engine, model, effort }` };
  if (raw.length > MAX_COMBOS) return { error: `${what} holds at most ${MAX_COMBOS} combos` };
  const out: Combo[] = [];
  for (const [i, r] of raw.entries()) {
    const c = combo(r);
    if ("error" in c) return { error: `${what}[${i}]: ${c.error}` };
    out.push(c);
  }
  return out;
}

function tier(name: Tier, base: TierCfg, raw: unknown): TierCfg | { error: string } {
  const at = `by_tier.${name}`;
  if (raw === undefined || raw === null) return base;
  if (!isMap(raw)) return { error: `${at} is { on_open?, on_push?, push_rounds? }` };
  const extra = Object.keys(raw).filter((k) => !["on_open", "on_push", "push_rounds"].includes(k));
  if (extra.length) return { error: `${at}: unknown field ${extra.join(", ")}` };
  if (name === "skip" && Object.keys(raw).length) return { error: "by_tier.skip runs no review: point the rules at another tier instead" };
  const out: TierCfg = { ...base };
  for (const k of MOMENTS) {
    if (raw[k] === undefined) continue;
    const c = combos(raw[k], `${at}.${k}`);
    if ("error" in c) return c;
    out[k] = c;
  }
  if (raw.push_rounds !== undefined) {
    const n = raw.push_rounds;
    if (n !== null && !(typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 100)) return { error: `${at}.push_rounds is a whole number of pushes reviewed (0 to 100), or null for every push` };
    out.push_rounds = n;
  }
  // A mandatory on_push combo needs one in on_open: a PR's first head in the tier is reviewed by on_open's.
  if (out.on_push.some((c) => c.mandatory) && !out.on_open.some((c) => c.mandatory)) return { error: `${at}: a mandatory on_push combo needs a mandatory on_open one` };
  return out;
}

const FIELDS = ["repo", "preset", "repo_class", "rules", "by_tier", "drafts", "forks", "ignore", "max_nits"];

function entry(raw: unknown): Entry | { error: string } {
  if (!isMap(raw)) return { error: "a repo is { repo: owner/name, … }" };
  if (typeof raw.repo !== "string" || !REPO_NAME.test(raw.repo)) return { error: "repo is owner/name, for example acme/api" };
  const extra = Object.keys(raw).filter((k) => !FIELDS.includes(k));
  if (extra.length) return { error: `unknown field ${extra.join(", ")}` };
  const preset = raw.preset ?? "standard";
  if (!isPreset(preset)) return { error: `preset is one of ${Object.keys(PRESETS).join(", ")}` };
  const repo_class = raw.repo_class ?? "standard";
  if (!isClass(repo_class)) return { error: `repo_class is one of ${REPO_CLASSES.join(", ")}` };
  const rules = raw.rules === undefined ? DEFAULT_RULES : parseRules(raw.rules);
  if ("error" in rules) return rules;
  const by = raw.by_tier ?? {};
  if (!isMap(by)) return { error: "by_tier is a map of tier to { on_open?, on_push?, push_rounds? }" };
  const unknown = Object.keys(by).filter((k) => !isTier(k));
  if (unknown.length) return { error: `by_tier: unknown tier ${unknown.join(", ")} (one of ${TIERS.join(", ")})` };
  const tiers: Record<string, TierCfg> = {};
  for (const t of TIERS) {
    const v = tier(t, PRESETS[preset][t], by[t]);
    if ("error" in v) return v;
    tiers[t] = v;
  }
  const drafts = raw.drafts ?? false;
  if (typeof drafts !== "boolean") return { error: "drafts is true or false" };
  const forks = raw.forks ?? "manual";
  if (forks !== "manual" && forks !== "auto") return { error: "forks is manual or auto" };
  const max_nits = raw.max_nits ?? 5;
  if (typeof max_nits !== "number" || !Number.isFinite(max_nits) || max_nits < 0 || max_nits > 100_000) return { error: "max_nits is a number" };
  const ignore = raw.ignore ?? [];
  if (!Array.isArray(ignore) || !ignore.every((g): g is string => typeof g === "string" && g.length <= 200)) return { error: "ignore is a list of globs" };
  const hash = createHash("sha256").update(JSON.stringify([repo_class, rules])).digest("hex").slice(0, 16);
  return { repo: raw.repo.toLowerCase(), preset, repo_class, rules, tiers: { skip: tiers.skip ?? NONE, trivial: tiers.trivial ?? NONE, standard: tiers.standard ?? NONE, sensitive: tiers.sensitive ?? NONE }, drafts, forks, ignore, max_nits, hash };
}

/** The setting (an object, as `settings.get` returns it) as a config; every problem is listed in `errors`. */
export function readConfig(raw: unknown, fleet = ""): Config {
  const errors: string[] = [];
  const repos: Entry[] = [];
  const doc = raw === undefined || raw === null || raw === "" ? {} : raw;
  if (!isMap(doc)) return { repos, errors: ["settings.code_review is a map"], fleet: fleet.toLowerCase(), named: [], notices: [] };
  if (doc.repos !== undefined && !Array.isArray(doc.repos)) errors.push("settings.code_review.repos is a list of { repo: owner/name, … }");
  const given = Array.isArray(doc.repos) ? doc.repos : [];
  // A repo listed twice is refused whole: which entry counts would be a guess.
  const names = given.map((r) => (isMap(r) ? String(r.repo ?? "").toLowerCase() : ""));
  const twice = new Set(names.filter((k, i) => k && names.indexOf(k) !== i));
  for (const [i, r] of given.entries()) {
    const v = entry(r);
    if ("error" in v) errors.push(`repos[${i}]: ${v.error}`);
    else if (twice.has(v.repo)) errors.push(`repos[${i}]: ${v.repo} is listed more than once`);
    else repos.push(v);
  }
  // `off`: the repos the owner stopped reviewing, kept so the fleet's org's repos are not added again.
  const off = doc.off ?? [];
  if (!Array.isArray(off) || !off.every((r): r is string => typeof r === "string" && REPO_NAME.test(r))) errors.push("settings.code_review.off is a list of owner/name");
  const stopped = Array.isArray(off) ? off.filter((r): r is string => typeof r === "string").map((r) => r.toLowerCase()) : [];
  for (const r of stopped.filter((r) => names.includes(r))) errors.push(`${r} is both reviewed and stopped`);
  const notices = canonicalSetting(doc).renamed ? [`The reviewer engine "${RENAMED_ENGINE}" is now called "codex"; the setting is read that way. Save the setting to use the new name.`] : [];
  return { repos, errors, fleet: fleet.toLowerCase(), named: [...names.filter(Boolean), ...stopped], notices };
}

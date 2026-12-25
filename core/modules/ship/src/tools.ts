// Ship's tools on its worker connection `ship`. The owner's Fleet page reads (`ship_config`, `ship_status`) and proposes
// (`ship_propose`, a read: a typed change the Board shows in its Save bar); an agent's `ship_configure` saves
// through the kernel's `settings.save` and may only tighten (what loosens is the owner's).
import { z, type HostApi, isMap, REPO_NAME, RepoInput, repoArg, repoName } from "@aidenhq/core-sdk";
import { isWaitCode, waitOf } from "./round.ts";
import { CAP_KEYS, effective, presetOf, loosens, PRESETS, readConfig, removable, TIERS, validate } from "./settings.ts";

type Dict = Record<string, unknown>;

const Input = z.strictObject({
  repo: z.literal("defaults").or(RepoInput).optional(),
  change: z.unknown().optional(),
  paused: z.boolean().optional(),
  // Several repos' changes (and the kill switch) together: the Fleet page's pending edits.
  edits: z.strictObject({ repos: z.record(z.string(), z.unknown()).optional(), paused: z.boolean().optional() }).optional(),
  // The owner's: give a repo its own entry, or drop it (a fleet repo stays covered).
  add: z.boolean().optional(),
  remove: z.boolean().optional(),
  // Set by `hook:args`: the whole values the change computes to, and the revisions they were computed from.
  settings: z.record(z.string(), z.unknown()).optional(),
  base: z.record(z.string(), z.number()).optional(),
});

const RESETTABLE = new Set([
  "enabled", "handoff", "rebase", "generated", "fix", "protected", "stop_label", "ignore_authors", "dependabot", "quiet_pr_days",
  ...CAP_KEYS.map((k) => `caps.${k}`), ...TIERS.flatMap((t) => (t === "skip" ? [`by_tier.${t}.merge`] : [`by_tier.${t}.approve`, `by_tier.${t}.merge`])), "unwatched.merge",
]);

/** `path` ("caps.rounds", "by_tier.trivial.merge") dropped from `m`; a map it leaves empty goes with it. */
function drop(m: Dict, path: string[]): Dict {
  const [k, ...rest] = path;
  const out = { ...m };
  if (k === undefined) return out;
  const sub = m[k];
  if (!rest.length) delete out[k];
  else if (isMap(sub)) {
    const left = drop({ ...sub }, rest);
    if (Object.keys(left).length) out[k] = left; else delete out[k];
  }
  return out;
}

/** One entry of the raw setting changed: a preset, a map of fields merged into the entry (caps and tiers field by field; `reset` drops fields back to the preset), or null to drop it. */
export function applyChange(raw: unknown, repo: string, change: unknown): Dict {
  const value: Dict = structuredClone(isMap(raw) ? raw : {});
  const repos = isMap(value.repos) ? value.repos : {};
  const key = repo === "defaults" ? "defaults" : (Object.keys(repos).find((k) => k.toLowerCase() === repo.toLowerCase()) ?? repo);
  const holder = repo === "defaults" ? value : repos;
  const old = holder[key];
  if (change === null) delete holder[key];
  else if (typeof change === "string") holder[key] = change;
  else if (isMap(change)) {
    const base: Dict = typeof old === "string" ? { preset: old } : isMap(old) ? old : {};
    const { reset: asked, ...fields } = change;
    const reset = z.array(z.string()).optional().safeParse(asked);
    if (!reset.success) throw new Error('reset is a list of fields, such as ["caps.rounds", "by_tier.trivial.merge"]');
    const nested = (k: string) => (isMap(fields[k]) ? { [k]: { ...(isMap(base[k]) ? base[k] : {}), ...fields[k] } } : {});
    const tiers = isMap(fields.by_tier) ? { by_tier: Object.fromEntries([...Object.keys(isMap(base.by_tier) ? base.by_tier : {}), ...Object.keys(fields.by_tier)].map((t) => [t, { ...(isMap(base.by_tier) && isMap(base.by_tier[t]) ? base.by_tier[t] : {}), ...(isMap(fields.by_tier) && isMap(fields.by_tier[t]) ? fields.by_tier[t] : {}) }])) } : {};
    let entry: Dict = { ...base, ...fields, ...nested("caps"), ...nested("unwatched"), ...tiers };
    for (const p of reset.data ?? []) {
      if (!RESETTABLE.has(p)) throw new Error(`can't reset ${p.slice(0, 40)} (one of ${[...RESETTABLE].join(", ")})`);
      entry = drop(entry, p.split("."));
    }
    holder[key] = entry;
  } else throw new Error("change is a preset name (cautious or full), a map of fields, or null");
  if (repo !== "defaults") value.repos = repos;
  return value;
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const entryKey = (raw: unknown, repo: string) => Object.keys(isMap(raw) && isMap(raw.repos) ? raw.repos : {}).find((k) => sameRepo(k, repo));

/** What one `ship_configure` or `ship_propose` call computes to against the live setting: the new value, its problems, what it loosens. Adding or removing a repo's entry is the owner's (`byOwner`: the Fleet page's proposal). */
export function plan(input: unknown, raw: unknown, paused: boolean, fleet: string[], byOwner = false): { changes: Dict; summary: string[]; loosened: string[]; problems: string[] } {
  const a = Input.parse(input);
  const changes: Dict = {};
  const summary: string[] = [];
  let loosened: string[] = [];
  let problems: string[] = [];
  const ownerOnly = (what: string) => new Error(`${what} is the owner's: ask them to do it from the Fleet page`);
  const repoPaused = a.edits ? a.edits.paused : a.paused;
  if (a.remove === true || a.add === true) {
    if (a.repo === undefined || a.repo === "defaults") throw new Error("add and remove take a repo (owner/name or its GitHub address)");
    if (a.remove && a.add) throw new Error("add and remove are separate changes");
    if (a.edits || repoPaused !== undefined) throw new Error("adding or removing a repo is its own change: pause separately");
    if (!byOwner) throw ownerOnly(a.remove ? "removing a repo" : "adding a repo");
    const key = entryKey(raw, a.repo);
    let value: Dict;
    if (a.remove) {
      if (!removable(a.repo, fleet, key !== undefined)) throw new Error(`${a.repo} has no entry of its own to remove (a fleet repo stays covered)`);
      const repo = a.repo;
      const base: Dict = structuredClone(isMap(raw) ? raw : {});
      base.repos = Object.fromEntries(Object.entries(isMap(base.repos) ? base.repos : {}).filter(([k]) => !sameRepo(k, repo)));
      value = base;
      summary.push(`${a.repo}: removed from Ship`);
    } else {
      if (key !== undefined) throw new Error(`${a.repo} is already on Ship: change it in the table`);
      // No `change` is an empty entry that follows the defaults.
      value = applyChange(raw, a.repo, a.change ?? {});
      summary.push(`${a.repo}: added to Ship`);
    }
    changes.ship = value;
    return { changes, summary, loosened: [], problems: validate(value) };
  }
  const repos: [string, unknown][] = a.edits ? Object.entries(a.edits.repos ?? {}).map(([k, v]) => [k === "defaults" ? k : (repoName(k) ?? k), v]) : a.repo !== undefined ? [[a.repo, a.change]] : [];
  if (!repos.length && repoPaused === undefined) throw new Error("say what to change: a repo and its change, or paused");
  if (a.edits && (a.repo !== undefined || a.paused !== undefined)) throw new Error("use edits (its own paused too) or repo, change and paused, not both");
  if (repos.length) {
    let value: unknown = raw;
    for (const [r, change] of repos) {
      if (r !== "defaults" && !REPO_NAME.test(r)) throw new Error(`${r.slice(0, 100)} isn't owner/name, for example acme/api`);
      // Dropping a repo's entry takes it off Ship: the owner's, like Remove.
      if (!byOwner && change === null && r !== "defaults" && removable(r, fleet, entryKey(value, r) !== undefined)) throw ownerOnly("removing a repo");
      value = applyChange(value, r, change);
      summary.push(`${r} changed`);
    }
    problems = validate(value);
    changes.ship = value;
    loosened = loosens(raw, value, fleet);
  }
  if (repoPaused !== undefined) {
    changes.ship_paused = repoPaused;
    summary.push(repoPaused ? "ship paused" : "ship resumed");
    // Resuming the kill switch is the owner's, whatever an agent last saw.
    if (!repoPaused && paused) loosened.push("paused");
  }
  return { changes, summary, loosened, problems };
}

/** The owner page's proposal: the change, and what saving it would make every repo's and the defaults' settings (`preview`), so
 *  the page shows them without resolving anything itself. An empty call takes back the last edit: the Board's bar goes away. */
export function proposal(input: unknown, raw: unknown, paused: boolean, fleet: string[]) {
  if (isMap(input) && Object.keys(input).length === 0) return { changes: [], _aidenhq: { settings_change: [] } };
  const p = plan(input, raw, paused, fleet, true);
  if (p.problems.length) throw new Error(`that setting wouldn't work: ${p.problems.join("; ")}`);
  const value = "ship" in p.changes ? p.changes.ship : raw;
  const listed = (v: unknown) => (isMap(v) && isMap(v.repos) ? Object.keys(v.repos) : []);
  const names = [...new Set([...listed(raw), ...listed(value)])];
  const preview = { defaults: effective(value, "*/*", ["*/*"]), ...Object.fromEntries(names.map((r) => [r, effective(value, r, fleet)])) };
  return { changes: p.summary, preview, _aidenhq: { settings_change: Object.entries(p.changes).map(([key, value]) => ({ kind: "setting", key, value })) } };
}

export const shipTools = {
  ship_config: async (_input: unknown, ctx: HostApi) => {
    const { raw, paused, fleet } = await readConfig(ctx);
    const repos = isMap(raw) && isMap(raw.repos) ? Object.keys(raw.repos) : [];
    return { setting: raw ?? {}, paused, fleet, problems: validate(raw), presets: PRESETS, repos: Object.fromEntries(repos.map((r) => [r, effective(raw, r, fleet)])), defaults: effective(raw, "*/*", ["*/*"]) };
  },

  ship_status: async (input: unknown, ctx: HostApi) => {
    const only = isMap(input) && input.repo !== undefined && input.repo !== "" ? repoArg(input.repo).toLowerCase() : undefined;
    const { raw, paused, fleet } = await readConfig(ctx);
    // The PRs that need someone: stopped, held for a person (round.ts `WAITS`), late past a machine wait's bound, or whose merge GitHub refuses. `owner` says who acts.
    const { rows: all } = await ctx.db.query("select repo, number, state, via, refused, wait_code, wait_why, needs_handoff, at, (extract(epoch from now() - wait_since) * 1000)::float8 as age from adoptions where state <> 'closed' and ($1::text is null or repo = $1) order by at", [only ?? null]);
    const rows = all.flatMap((x) => {
      if (x.state === "stopped") return [{ repo: x.repo, number: x.number, state: "stopped", why: "a draft or the stop label", owner: "person" }];
      if (x.refused !== null) return [{ repo: x.repo, number: x.number, state: String(x.state), why: `GitHub refused the merge; Ship asks again, at most hourly: ${String(x.refused)}`, owner: "github" }];
      const w = isWaitCode(x.wait_code) ? waitOf(x.wait_code) : undefined;
      if (w?.hold) return [{ repo: x.repo, number: x.number, state: "held", why: String(x.wait_why ?? ""), owner: String(w.owner) }];
      // A machine's wait past its bound: late, said with who it waits on (only while Ship works the PR: a wait stored before a
      // pause or a repo turned off is not read again, so its age says nothing).
      const working = !paused && effective(raw, String(x.repo), fleet)?.enabled === true;
      return working && w && w.bound !== null && Number(x.age) > w.bound ? [{ repo: x.repo, number: x.number, state: "late", why: String(x.wait_why ?? ""), owner: String(w.owner) }] : [];
    });
    const r = isMap(raw) && isMap(raw.repos) ? raw.repos : {};
    // Each listed repo (an entry of its own, or one of the fleet's named repos): its preset, whether it follows the defaults, and the headline settings.
    const names = [...new Set([...Object.keys(r), ...fleet.filter((f) => !f.includes("*"))])].filter((n) => !only || n.toLowerCase() === only);
    const repos = names.map((n) => {
      const key = entryKey(raw, n);
      const entry = key === undefined ? undefined : r[key];
      const own = isMap(entry) ? Object.fromEntries(Object.entries(entry).filter(([k]) => k !== "preset")) : {};
      const s = effective(raw, n, fleet);
      return { repo: n, removable: removable(n, fleet, key !== undefined), preset: presetOf(raw, n), enabled: !!s?.enabled, handoff: s?.handoff, by_tier: s?.by_tier, unwatched: s?.unwatched, settings: s, own, inherits: !(isMap(entry) && "preset" in entry) && typeof entry !== "string", over: Object.keys(own) };
    });
    const defaults = isMap(raw) ? raw.defaults : undefined;
    return {
      paused,
      repos,
      defaults: { preset: presetOf(raw, "*/*"), own: isMap(defaults) ? Object.fromEntries(Object.entries(defaults).filter(([k]) => k !== "preset")) : {}, settings: effective(raw, "*/*", ["*/*"]) },
      holds: rows.map((x) => ({ repo: x.repo, number: x.number, state: x.state, why: x.why, owner: x.owner })),
    };
  },

  ship_propose: async (input: unknown, ctx: HostApi) => {
    const { raw, paused, fleet } = await readConfig(ctx);
    return proposal(input, raw, paused, fleet);
  },

  ship_configure: async (input: unknown, ctx: HostApi) => {
    // An agent's call saves exactly what `hook:args` pinned and review saw.
    const a = Input.parse(input);
    const keys = Object.keys(a.settings ?? {});
    const saved = await ctx.host("settings.save", { changes: keys.map((k) => ({ key: k, value: a.settings?.[k], ...(a.base?.[k] === undefined ? {} : { base: a.base[k] }) })) });
    return { saved, changes: keys.map((k) => `${k} changed`) };
  },
};

/** `hook:args`: an agent's setting change is computed and checked before it is recorded, so review sees the whole value. */
export async function checkArgs(input: unknown, ctx: HostApi): Promise<{ refuse: string } | { args: unknown } | undefined> {
  const c = isMap(input) ? input : {};
  if (c.connection !== "ship" || c.tool !== "ship_configure" || !ctx.call.ref) return undefined;
  try {
    // One settings snapshot: the change is computed from these values and pinned to these revisions.
    const { raw, paused, fleet, revs } = await readConfig(ctx);
    const p = plan(c.args, raw, paused, fleet);
    if (p.problems.length) return { refuse: `that setting wouldn't work: ${p.problems.join("; ")}` };
    if (p.loosened.length) return { refuse: `that change loosens ${p.loosened.join(", ")}: the owner's to approve; ask them to make it from the Fleet page` };
    return { args: { settings: p.changes, base: Object.fromEntries(Object.keys(p.changes).map((k) => [k, revs[k] ?? 0])) } };
  } catch (err) {
    return { refuse: err instanceof Error ? err.message : String(err) };
  }
}

/** `hook:validate`: the module's own check of a settings save from any path. */
export function validateSettings(input: unknown): { ok: true } | { ok: false; errors: { field: string; message: string }[] } {
  const settings = isMap(input) && isMap(input.settings) ? input.settings : {};
  const errors = "ship" in settings && settings.ship !== null ? validate(settings.ship).map((message) => ({ field: "ship", message })) : [];
  return errors.length ? { ok: false, errors } : { ok: true };
}

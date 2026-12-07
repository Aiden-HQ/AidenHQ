// Ship's tools on its worker connection `ship`. The owner's Fleet page reads (`ship_config`, `ship_status`) and proposes
// (`ship_configure` with no attempt: a typed change the Board shows in its Save bar); an agent's `ship_configure` saves
// through the kernel's `settings.save` and may only tighten (what loosens is the owner's). `ship_quiet` lists the quiet
// PRs the daily duty acts on, and `ship_quiet_done` records each nudge or close.
import { z, type HostApi } from "@aidenhq/core-sdk";
import { readConfig } from "./subscriber.ts";
import { effective, loosens, PRESETS, validate } from "./settings.ts";

type Dict = Record<string, unknown>;
const isMap = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const DAY = 86_400_000;
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

const Input = z.strictObject({
  repo: z.string().regex(REPO).or(z.literal("defaults")).optional(),
  change: z.unknown().optional(),
  paused: z.boolean().optional(),
  // Set by `hook:args`: the whole values the change computes to, and the revisions they were computed from.
  settings: z.record(z.string(), z.unknown()).optional(),
  base: z.record(z.string(), z.number()).optional(),
});

/** One entry of the raw setting changed: a preset, a map of fields merged into the entry (caps and tiers field by field), or null to drop it. */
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
    const nested = (k: string) => (isMap(change[k]) ? { [k]: { ...(isMap(base[k]) ? base[k] : {}), ...change[k] } } : {});
    const tiers = isMap(change.by_tier) ? { by_tier: Object.fromEntries([...Object.keys(isMap(base.by_tier) ? base.by_tier : {}), ...Object.keys(change.by_tier)].map((t) => [t, { ...(isMap(base.by_tier) && isMap(base.by_tier[t]) ? base.by_tier[t] : {}), ...(isMap(change.by_tier) && isMap(change.by_tier[t]) ? change.by_tier[t] : {}) }])) } : {};
    holder[key] = { ...base, ...change, ...nested("caps"), ...nested("unwatched"), ...tiers };
  } else throw new Error("change is a preset name (cautious or full), a map of fields, or null");
  if (repo !== "defaults") value.repos = repos;
  return value;
}

/** What one `ship_configure` call computes to against the live setting: the new value, its problems, what it loosens. */
export function plan(input: unknown, raw: unknown, paused: boolean, fleet: string[]): { changes: Dict; summary: string[]; loosened: string[]; problems: string[] } {
  const a = Input.parse(input);
  if (a.repo === undefined && a.paused === undefined) throw new Error("say what to change: a repo and its change, or paused");
  const changes: Dict = {};
  const summary: string[] = [];
  let loosened: string[] = [];
  let problems: string[] = [];
  if (a.repo !== undefined) {
    const value = applyChange(raw, a.repo, a.change);
    problems = validate(value);
    changes.ship = value;
    loosened = loosens(raw, value, fleet);
    summary.push(`${a.repo} changed`);
  }
  if (a.paused !== undefined) {
    changes.ship_paused = a.paused;
    summary.push(a.paused ? "ship paused" : "ship resumed");
    // Resuming the kill switch is the owner's, whatever an agent last saw.
    if (!a.paused && paused) loosened.push("paused");
  }
  return { changes, summary, loosened, problems };
}

export const shipTools = {
  ship_config: async (_input: unknown, ctx: HostApi) => {
    const { raw, paused, fleet } = await readConfig(ctx);
    const repos = isMap(raw) && isMap(raw.repos) ? Object.keys(raw.repos) : [];
    return { setting: raw ?? {}, paused, fleet, problems: validate(raw), presets: PRESETS, repos: Object.fromEntries(repos.map((r) => [r, effective(raw, r, fleet)])) };
  },

  ship_status: async (input: unknown, ctx: HostApi) => {
    const only = isMap(input) && typeof input.repo === "string" ? input.repo.toLowerCase() : undefined;
    const { paused } = await readConfig(ctx);
    const { rows } = await ctx.db.query("select repo, number, state, via, held_why, at from adoptions where state in ('held', 'stopped') and ($1::text is null or repo = $1) order by at", [only ?? null]);
    return { paused, holds: rows.map((r) => ({ repo: r.repo, number: r.number, state: r.state, why: r.held_why })) };
  },

  ship_configure: async (input: unknown, ctx: HostApi) => {
    const { raw, paused, fleet } = await readConfig(ctx);
    if (ctx.call.ref) {
      // An agent's call saves exactly what `hook:args` pinned and review saw.
      const a = Input.parse(input);
      const keys = Object.keys(a.settings ?? {});
      const saved = await ctx.host("settings.save", { changes: keys.map((k) => ({ key: k, value: a.settings?.[k], ...(a.base?.[k] === undefined ? {} : { base: a.base[k] }) })) });
      return { saved, changes: keys.map((k) => `${k} changed`) };
    }
    // The owner's page takes back its last edit with an empty call: the proposal clears, the Board's bar goes away.
    if (isMap(input) && Object.keys(input).length === 0) return { changes: [], _aidenhq: { settings_change: [] } };
    const p = plan(input, raw, paused, fleet);
    if (p.problems.length) throw new Error(`that setting wouldn't work: ${p.problems.join("; ")}`);
    return { changes: p.summary, _aidenhq: { settings_change: Object.entries(p.changes).map(([key, value]) => ({ kind: "setting", key, value })) } };
  },

  ship_quiet: async (_input: unknown, ctx: HostApi) => {
    const { raw, fleet, paused } = await readConfig(ctx);
    // Nothing is acted on while Ship is paused, and a repo Ship is off for is left alone.
    if (paused) return { nudge: [], close: [] };
    const { rows } = await ctx.db.query("select repo, number, author, draft, activity, nudged_at from watched order by activity");
    const now = Date.now();
    const nudge: Dict[] = [];
    const close: Dict[] = [];
    for (const r of rows) {
      const s = effective(raw, String(r.repo), fleet);
      const days = s?.enabled ? s.quiet_pr_days : null;
      if (days === null || days === undefined) continue;
      // A draft waits twice as long; the close comes as many days after the nudge as the nudge came after the activity.
      const window = days * DAY * (r.draft === true ? 2 : 1);
      const last = new Date(String(r.activity)).getTime();
      const nudged = r.nudged_at ? new Date(String(r.nudged_at)).getTime() : undefined;
      const row = { repo: r.repo, number: r.number, author: r.author, quiet_days: Math.floor((now - last) / DAY), close_after_days: days };
      if (nudged === undefined && now - last >= window) nudge.push(row);
      else if (nudged !== undefined && now - nudged >= window) close.push(row);
    }
    return { nudge, close };
  },

  ship_quiet_done: async (input: unknown, ctx: HostApi) => {
    const a = z.strictObject({ repo: z.string().regex(REPO), number: z.number().int().min(1), action: z.enum(["nudged", "closed"]) }).parse(input);
    const repo = a.repo.toLowerCase();
    if (a.action === "closed") await ctx.db.query("delete from watched where repo = $1 and number = $2", [repo, a.number]);
    else await ctx.db.query("update watched set nudged_at = now() where repo = $1 and number = $2", [repo, a.number]);
    return { repo: a.repo, number: a.number, action: a.action };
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

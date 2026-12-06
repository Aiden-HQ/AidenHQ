// Aria's tools on her worker connection `aria`. The owner's page reads (`aria_config`) and proposes (`aria_configure`
// with no attempt: a typed change the Board shows in its Save bar); an agent's `aria_configure` saves through the
// kernel's `settings.save`, which holds it to the settings that name it as their writer. `aria_suggest` keeps the
// proposal Aria made from the owner's calendar in mod_aria.
import type { HostApi } from "@aidenhq/core-sdk";
import { suggest, teamDomainOf, type Meeting, type Suggestion } from "./prefill.ts";
import { DEFAULTS, KEYS, problem, problems, type Key } from "./settings.ts";

type Dict = Record<string, unknown>;
const isMap = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const CORE = ["timezone", "time_format", "owner_email"] as const;
const isMeeting = (v: unknown): v is Meeting => isMap(v) && typeof v.start === "string" && typeof v.end === "string" && (v.all_day === undefined || typeof v.all_day === "boolean");

/** Aria's settings and the core settings she phrases answers in, as the install holds them now. */
async function read(ctx: HostApi): Promise<{ settings: Record<string, unknown>; revs: Record<string, number>; env: { timezone: string; time_format: string; owner_email: string } }> {
  const got = await ctx.host("settings.read", { keys: [...KEYS, ...CORE] });
  const row = (k: string): Dict | undefined => (isMap(got) && isMap(got[k]) ? got[k] : undefined);
  const at = (k: string): unknown => row(k)?.value;
  const str = (k: string, d: string) => (typeof at(k) === "string" && at(k) !== "" ? String(at(k)) : d);
  const settings = Object.fromEntries(KEYS.map((k) => [k, at(k) ?? structuredClone(DEFAULTS[k])]));
  const revs = Object.fromEntries(KEYS.map((k) => [k, typeof row(k)?.rev === "number" ? Number(row(k)?.rev) : 0]));
  return { settings, revs, env: { timezone: str("timezone", "UTC"), time_format: str("time_format", "12h"), owner_email: str("owner_email", "") } };
}

const merged = (current: unknown, change: unknown): unknown => (isMap(current) && isMap(change) ? { ...current, ...change } : change);

async function suggestion(ctx: HostApi): Promise<unknown> {
  const { rows } = await ctx.db.query("select body, at from suggestion");
  const r = rows[0];
  return r && isMap(r.body) ? { ...r.body, at: r.at instanceof Date ? r.at.toISOString() : String(r.at) } : null;
}

export const ariaTools = {
  aria_config: async (_input: unknown, ctx: HostApi) => {
    const { settings, env } = await read(ctx);
    return { settings, defaults: DEFAULTS, problems: problems(settings), timezone: env.timezone, time_format: env.time_format, owner_team_domain: teamDomainOf(env.owner_email) ?? null, suggestion: await suggestion(ctx) };
  },

  aria_configure: async (input: unknown, ctx: HostApi) => {
    // An agent's call runs in its attempt; the owner's page has none.
    if (ctx.call.ref) {
      // Exactly what `hook:args` pinned and review saw: every value whole, each with the revision it was computed from,
      // so a change made since to any of them refuses the whole save instead of being overwritten or skipped.
      const changes = isMap(input) && isMap(input.changes) ? input.changes : {};
      const base = isMap(input) && isMap(input.base) ? input.base : {};
      const keys = KEYS.filter((k) => k in changes);
      const saved = await ctx.host("settings.save", { changes: keys.map((k) => ({ key: k, value: changes[k], ...(typeof base[k] === "number" ? { base: base[k] } : {}) })) });
      return { saved, changes: keys.map((k) => `${k} changed`) };
    }
    const { out, invalid, altered } = planChange(input, (await read(ctx)).settings, true);
    const trouble = Object.keys(invalid).length ? { problems: invalid } : {};
    if (altered) return { changes: Object.values(invalid), ...trouble, _aidenhq: { settings_change: [] } };
    if (!out.length) return { changes: ["no changes"], ...trouble, _aidenhq: { settings_change: [] } };
    return { changes: out.map((o) => `${o.key} changed`), ...trouble, _aidenhq: { settings_change: out.map((o) => ({ kind: "setting", ...o })) } };
  },

  aria_suggest: async (input: unknown, ctx: HostApi) => {
    const s = planSuggest(input, (await read(ctx)).env.timezone);
    await ctx.db.query("insert into suggestion (id, body, at) values (true, $1, now()) on conflict (id) do update set body = excluded.body, at = excluded.at", [JSON.stringify(s)]);
    return { saved: true, ...s };
  },
};

/**
 * One settings change against the current values. The page proposes every setting at once: a saved value Aria can't use
 * must not make the others unsavable, so for the owner it is left out and named. A value this change alters has to be
 * valid: the draft is refused whole (`altered`), so the page never partly saves and the Board's bar can't keep an older
 * draft. An agent's change must be valid whole, or it throws the refusal. A reset (null) stays a reset, so the setting
 * follows its declared default again.
 */
function planChange(input: unknown, now: Record<string, unknown>, owner: boolean): { out: { key: Key; value: unknown }[]; invalid: Partial<Record<Key, string>>; altered: boolean } {
  const changes = isMap(input) ? input.changes : undefined;
  if (!isMap(changes) || !Object.keys(changes).length) throw new Error("say what to change: { changes: { <setting>: <value> } }");
  const out: { key: Key; value: unknown }[] = [];
  const invalid: Partial<Record<Key, string>> = {};
  let altered = false;
  for (const [k, v] of Object.entries(changes)) {
    const key = KEYS.find((x) => x === k);
    if (!key) throw new Error(`there is no setting ${k.slice(0, 40)} (${KEYS.join(", ")})`);
    if (v === null) {
      out.push({ key, value: null });
      continue;
    }
    const next = merged(now[key], v);
    const same = JSON.stringify(next) === JSON.stringify(now[key]);
    const bad = problem(key, next);
    if (bad && owner) {
      invalid[key] = bad;
      if (!same) altered = true;
      continue;
    }
    if (bad) throw new Error(`that wouldn't work: ${bad}`);
    if (!same) out.push({ key, value: next });
  }
  return { out, invalid, altered };
}

function planSuggest(input: unknown, timeZone: string): Suggestion {
  const a = isMap(input) ? input : {};
  if (!Array.isArray(a.meetings) || a.meetings.length > 2000) throw new Error("send up to 2000 meetings");
  const s = suggest(a.meetings.filter(isMeeting), { timeZone, calendars: Array.isArray(a.calendars) ? a.calendars.map(String) : [] });
  if (!s.based_on.meetings) throw new Error("none of those are timed meetings: send each one's start and end instants");
  const bad = problem("aria_working_hours", s.working_hours) ?? problem("aria_blocking_calendars", s.blocking_calendars);
  if (bad) throw new Error(`that calendar gave a proposal the settings can't hold: ${bad}`);
  return s;
}

/**
 * `hook:args`: an agent's write is checked before it is recorded, so a change Aria can't hold is refused with its reason
 * and never becomes a write. Her settings change is pinned to the whole values it sets, which is what review sees, and to
 * the revisions it was computed from.
 */
export async function checkArgs(input: unknown, ctx: HostApi): Promise<{ refuse: string } | { args: unknown } | undefined> {
  const c = isMap(input) ? input : {};
  if (c.connection !== "aria" || !ctx.call.ref) return undefined;
  try {
    if (c.tool === "aria_configure") {
      // Her settings are the owner's: only work the owner asked for may change them, never a request from someone else.
      if (ctx.call.ref.authority !== "owner") return { refuse: "only the owner can change Aria's settings: ask them" };
      const { settings, revs } = await read(ctx);
      const { out } = planChange(c.args, settings, false);
      // A request that changes nothing is refused here: recorded as a write, a later owner edit would make it one.
      if (!out.length) return { refuse: "nothing to change: those values are already in effect" };
      return { args: { changes: Object.fromEntries(out.map((o) => [o.key, o.value])), base: Object.fromEntries(out.map((o) => [o.key, revs[o.key] ?? 0])) } };
    }
    if (c.tool === "aria_suggest") planSuggest(c.args, (await read(ctx)).env.timezone);
  } catch (err) {
    return { refuse: err instanceof Error ? err.message : String(err) };
  }
  return undefined;
}

/** The module's own check of a settings save from any path (`hook:validate`): one sentence per field it can't hold. */
export function validate(input: unknown): { ok: true } | { ok: false; errors: { field: string; message: string }[] } {
  const settings = isMap(input) && isMap(input.settings) ? input.settings : {};
  const errors = KEYS.flatMap((k) => {
    // A reset (null) puts the declared default back, which always holds.
    const p = k in settings && settings[k] !== null ? problem(k, settings[k]) : undefined;
    return p ? [{ field: k, message: p }] : [];
  });
  return errors.length ? { ok: false, errors } : { ok: true };
}

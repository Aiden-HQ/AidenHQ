import { randomUUID } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import { z, isMap } from "@aidenhq/core-sdk";
import { Refused, parse, who } from "./util.ts";

// The build record: one row per app (or new teammate) being built or changed, the Studio's single source of stages. The App
// builder and the UI designer write it as they work, an app's owner for its changes, the Agent Architect a teammate's; app_list
// and the board read it. Ported from apps-mcp builds.ts.

export const STAGES = ["plan", "design", "build", "live"] as const;
/** A finished build is history this long after its last update. */
export const LIVE_KEPT_MS = 7 * 24 * 3600_000;
const link = z.string().max(500).regex(/^https?:\/\//, "a link starts with http:// or https://");

const BuildUpdate = z.strictObject({
  kind: z.enum(["app", "teammate"]).optional(),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  title: z.string().min(1).max(80).optional(),
  does: z.string().max(200).optional(),
  task: z.string().min(1).max(64).optional(),
  builder: z.enum(["fleet", "claude"]).optional(),
  stage: z.enum(STAGES).optional(),
  plan_url: link.optional(),
  designs: z.array(z.strictObject({ name: z.string().min(1).max(60), does: z.string().max(200), image: z.string().max(500) })).max(6).optional(),
  design_task: z.string().max(64).optional(),
  picked: z.string().max(60).optional(),
  pr: link.optional(),
  checks: z.strictObject({ code: z.boolean(), review: z.boolean(), setup: z.boolean(), live: z.boolean() }).partial().optional(),
});

const Row = z.object({
  kind: z.enum(["app", "teammate"]),
  name: z.string(),
  title: z.string(),
  does: z.string().optional(),
  task: z.string(),
  builder: z.enum(["fleet", "claude"]),
  stage: z.enum(STAGES),
  plan_url: z.string().optional(),
  designs: z.array(z.object({ name: z.string(), does: z.string(), image: z.string() })).optional(),
  design_task: z.string().optional(),
  picked: z.string().optional(),
  pr: z.string().optional(),
  checks: z.object({ code: z.boolean(), review: z.boolean(), setup: z.boolean(), live: z.boolean() }).optional(),
  updated_at: z.number(),
});
export type BuildRow = z.infer<typeof Row>;

/** The record after a merge-update; refuses a second builder on one name and a pick that is not one of the designs. */
function mergeBuild(prev: BuildRow | undefined, raw: unknown, now = Date.now()): BuildRow {
  const u = parse(BuildUpdate, raw, "app_build_update");
  const kind = u.kind ?? "app";
  if (kind === "app" && !/^[a-z][a-z0-9-]{1,30}$/.test(u.name)) throw new Refused(`${u.name} is not an app name: kebab, starts with a letter, 2 to 31 characters`);
  // A finished build is history, and one untouched for a week is abandoned: a request under another task starts a new record,
  // while the same task resumes its own (a design review can wait longer than a week).
  if (prev && now - prev.updated_at > LIVE_KEPT_MS && (prev.stage === "live" || (u.task && u.task !== prev.task))) prev = undefined;
  if (prev?.stage === "live" && u.task && u.task !== prev.task) prev = undefined;
  if (prev && prev.stage !== "live" && u.task && u.task !== prev.task) throw new Refused(`${u.name} is already being built under ${prev.task}: one active build per app`);
  if (prev?.builder && u.builder && u.builder !== prev.builder) throw new Refused(`${u.name} is already being built by ${prev.builder === "claude" ? "the owner's Claude" : "the fleet"}: one builder per app`);
  const set = Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined));
  const checks = u.checks || prev?.checks ? { checks: { code: false, review: false, setup: false, live: false, ...prev?.checks, ...u.checks } } : {};
  const next = { ...prev, ...set, ...checks, kind, stage: u.stage ?? prev?.stage ?? "plan", updated_at: now };
  for (const k of ["title", "task", "builder"] as const) if (!next[k]) throw new Refused(`${k} is required on the first update of ${u.name}`);
  const done = Row.parse(next);
  if (done.picked && !done.designs?.some((d) => d.name === done.picked)) throw new Refused(`picked ${done.picked} is not one of the designs`);
  return done;
}

const keyOf = (name: string, kind: string) => (kind === "teammate" ? `teammate:${name}` : name);
const TEAMMATE_WRITERS = ["architect"];
const APP_WRITERS = ["app-maintainer", "ui-designer"];

// The owner's own call (the kernel's OWNER_CALL; no agent key holds an @): the owner's Claude, building in Claude Code.
const OWNER = "@owner";

/**
 * Creates or updates a build record (a merge). Who may: the Agent Architect for a teammate's; for an app's, the app builder, the
 * UI designer and the app's owner; and the owner's own Claude (the owner MCP's app_build_update) for either, always as builder `claude`.
 */
export async function buildUpdate(input: unknown, ctx: HostApi): Promise<unknown> {
  const me = await who(ctx);
  const owner = me.key === OWNER;
  if (owner && isMap(input)) input = { ...input, builder: "claude" };
  const u = parse(BuildUpdate, input, "app_build_update");
  const teammate = u.kind === "teammate";
  const { apps } = z.object({ apps: z.array(z.object({ name: z.string(), owner: z.string().optional() }).loose()) }).loose().parse(await ctx.host("apps.list", {}));
  const owned = !teammate && apps.some((a) => a.name === u.name && a.owner === me.key);
  const allowed = owner || (teammate ? TEAMMATE_WRITERS.includes(me.key) : APP_WRITERS.includes(me.key));
  if (!owned && !allowed) throw new Refused(teammate ? `${me.key} can't change ${u.name}'s build record: the Agent Architect writes a teammate's` : `${me.key} can't change ${u.name}'s build record: the app builder, the UI designer and the app's owner write it`);
  const key = keyOf(u.name, u.kind ?? "app");
  return ctx.db.tx(async ({ query }) => {
    // Two first updates of one name wait for each other here (a row lock cannot: there is no row yet).
    await query("select pg_advisory_xact_lock(hashtext($1))", [`build:${key}`]);
    const prev = (await query("select body from builds where key = $1", [key])).rows[0];
    const b = mergeBuild(prev && isMap(prev.body) ? Row.parse(prev.body) : undefined, input);
    await query("insert into builds (key, body, stage, updated_at) values ($1, $2, $3, $4) on conflict (key) do update set body = excluded.body, stage = excluded.stage, updated_at = excluded.updated_at", [keyOf(b.name, b.kind), JSON.stringify(b), b.stage, b.updated_at]);
    return b;
  }).then(async (b) => {
    // The Apps page reads the record again: a teammate's is not on it, and each write is its own change.
    if (b.kind !== "teammate") await ctx.events.append({ kind: "app.changed", sourceId: `build:${key}:${randomUUID()}`, body: { app: b.name } });
    return b;
  });
}

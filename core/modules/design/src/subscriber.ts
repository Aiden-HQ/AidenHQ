// Design's subscribers. A deploy (`app.deployed`), a push to an app's repo and a requested pass (`design.pass`) each ask for
// one UI review pass of an app. A pass is a run holding the app's one slot plus one keyed task for the UI Reviewer: while a pass
// holds the slot a second event files nothing (the reviewer reads the app as it stands when it opens it). Rows and effects of
// one event are recorded together under its position, so a replayed batch returns what it returned before.
import { z, type HostApi } from "@aidenhq/core-sdk";
import { budgetOf, ceiling, DEPTHS, depthOf, MODES, readApps, type App, type Depth, type Mode } from "./apps.ts";
import { claimPass } from "./store.ts";

type Query = HostApi["db"]["query"];
export const AGENT = "ui-reviewer";
export type Effect = { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] };

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
type Delivered = { position: string; body: unknown };
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string";

/** The owner's apps under UI testing, as the setting holds them now. */
export async function appsOf(ctx: HostApi): Promise<App[]> {
  const got = await ctx.host("settings.read", { keys: ["ui_testing"] });
  const value = isMap(got) && isMap(got.ui_testing) ? got.ui_testing.value : undefined;
  return readApps(value).apps;
}

/** What a requested pass asks for (design_pass_start's event data). */
const Ask = z.object({ depth: z.enum(DEPTHS).optional(), mode: z.enum(MODES).optional(), model: z.string().optional() });
type PassOpts = { trigger: string; depth?: Depth | undefined; mode?: Mode | undefined; model?: string | undefined };

/** One pass of `app` for `trigger`: its task, or nothing when a pass already holds the app's slot. */
async function passEffects(q: Query, position: string, a: App, o: PassOpts): Promise<Effect[]> {
  const depth = o.depth ?? depthOf(a);
  // The app's current ceiling bounds what a queued request asked for.
  const mode = o.mode !== undefined && MODES.indexOf(o.mode) < MODES.indexOf(ceiling(a)) ? o.mode : ceiling(a);
  const trigger = o.trigger;
  const model = o.model ?? a.models.design ?? "role:advisor";
  const target = a.url;
  const r = await claimPass(q, { app: a.name, target, model, depth, mode, trigger, capUsd: a.day_cap_usd });
  if ("running" in r || "capped" in r) return [];
  const budget = budgetOf(a, depth);
  const body = [
    `Review the UI of app ${a.name} (${a.url}${a.repo ? `, repo ${a.repo}, default branch only` : ""}) as your skill design.ui-review says.`,
    `Pass run ${r.run}: start your run with design_run_start (app ${a.name}, kind pass, target ${target}), put the evidence with design_evidence_put and finish with design_run_finish. Depth ${depth}; the most a pass may do on the live app is ${mode}${a.aidenhq_app === true ? " (an AidenHQ app: always read-only)" : ""}.`,
    `Spend: ${a.spend}: fix the top ${budget.fixes} improvement${budget.fixes === 1 ? "" : "s"}, ${budget.clicking} clicking pass${budget.clicking === 1 ? "" : "es"}.`,
    `Triggered by ${trigger}. Models: design ${model}${a.models.fixes ? `, fixes ${a.models.fixes}` : ""}${a.models.clicking ? `, clicking ${a.models.clicking}` : ""}. Recording ${a.recording ? "on" : "off"}.`,
  ].join("\n\n");
  return [{ position, kind: "create_task", agent: AGENT, title: `UI review pass: ${a.name}`, body, markers: [`design:pass:${a.name}:${r.run}`] }];
}

function asEffect(x: Record<string, unknown>): Effect[] {
  return x.kind === "create_task" && typeof x.position === "string" && typeof x.agent === "string" && typeof x.title === "string" && typeof x.body === "string" && Array.isArray(x.markers)
    ? [{ position: x.position, kind: "create_task", agent: x.agent, title: x.title, body: x.body, markers: x.markers.filter((m): m is string => typeof m === "string") }]
    : [];
}

export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  if (handler !== "on_apps" && handler !== "on_github" && handler !== "on_pass") throw new Error(`design has no subscriber ${handler}`);
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const apps = await appsOf(ctx);
  return ctx.db.tx(async ({ query }) => {
    const out: Effect[] = [];
    for (const e of events) {
      const prior = (await query("select effects from deliveries where handler = $1 and position = $2", [handler, e.position])).rows[0];
      let mine: Effect[];
      if (prior) mine = Array.isArray(prior.effects) ? prior.effects.filter(isMap).flatMap(asEffect) : [];
      else {
        mine = [];
        const resource = (isMap(e.body) ? text(e.body.resource) : "").toLowerCase();
        for (const a of apps) {
          if (handler === "on_pass") {
            const asked = Ask.safeParse(isMap(e.body) ? e.body.data : undefined);
            if (a.name === resource) mine.push(...(await passEffects(query, e.position, a, { trigger: "request", ...(asked.success ? asked.data : {}) })));
          } else if (a.schedule === "after-deploy" && (handler === "on_apps" ? a.name === resource : a.repo?.toLowerCase() === resource)) {
            mine.push(...(await passEffects(query, e.position, a, { trigger: "deploy" })));
          }
        }
        await query("insert into deliveries (handler, position, effects) values ($1, $2, $3)", [handler, e.position, JSON.stringify(mine)]);
      }
      out.push(...mine);
    }
    return out;
  });
}

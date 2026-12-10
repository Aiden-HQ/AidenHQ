import { z } from "zod";
import type { Http } from "../http/index.ts";
import { AgentModels, ROLES, type Models, type ProviderId } from "../models/index.ts";
import { probeAuthorized } from "../modhost/index.ts";
import type { CanaryReport, CanaryTarget, ReviewTarget } from "../sandbox/index.ts";
import { openIncidents, raiseIncident, resolveIncident, type IncidentPort } from "../work/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";

// The post-update model canary's wiring (`sandbox/canary.ts` sends the requests): which models to probe, when, and how what it finds
// becomes the fleet's incidents.

const Row = z.object({ model: z.string(), models: z.unknown() });

/**
 * Every distinct model this install has configured, with the provider whose gateway path calls it: each role's pick, each enabled
 * agent's own pick and declared model (on the provider in use; the Claude plan's agents call Anthropic themselves and are left out),
 * and the models code review runs (OpenRouter's, whatever runs the agents), each on its engine's route and on Responses where that
 * route differs. A pick the provider no longer lists is not asked here: the loop runs its role's model instead.
 */
export async function configuredModels(d: { store: Store; ws: WorkspaceId; models: Pick<Models, "resolve" | "resolveAgent" | "provider">; review?(): Promise<ReviewTarget[]> }): Promise<CanaryTarget[]> {
  const provider = d.models.provider();
  const out: CanaryTarget[] = [];
  const add = (pick: () => string | undefined) => {
    try {
      const model = pick();
      if (model && provider !== "claude") out.push({ model, provider });
    } catch {
      // unlisted or unreadable: left to the call that would use it
    }
  };
  for (const role of ROLES) add(() => d.models.resolve(`role:${role}`).model);
  const { rows } = await d.store.pool.query("select model, models from core.agents where workspace_id = $1 and enabled", [d.ws]);
  for (const r of rows.map((x) => Row.parse(x))) {
    add(() => d.models.resolveAgent(AgentModels.parse(r.models ?? {}), "default").model);
    const id = r.model.trim().replace(/^openrouter\//, "");
    // A model id is OpenRouter's; a role is whatever the provider in use picks for it.
    if (id.startsWith("role:")) add(() => d.models.resolve(id).model);
    else if (id && provider === "openrouter") add(() => d.models.resolveAgent({ openrouter: { model: id, effort: "" } }, "default").model);
  }
  for (const t of await (d.review?.() ?? Promise.resolve([])).catch(() => [])) {
    out.push({ model: t.model, provider: "openrouter", engine: t.engine, route: t.route });
    // Engineer self-review and CodeGenie's finding rechecks call review models over Responses whatever the engine's finder route.
    if (t.route !== "responses") out.push({ model: t.model, provider: "openrouter", route: "responses" });
  }
  return out;
}

/** Waits until the price lists of these providers have loaded (a probe sent before its list is cold goes nowhere), at most `timeoutMs`; the probes run either way. */
export async function catalogsLoaded(models: Pick<Models, "catalog">, providers: ProviderId[], o: { timeoutMs?: number; pollMs?: number } = {}): Promise<void> {
  const end = Date.now() + (o.timeoutMs ?? 60_000);
  while (Date.now() < end && providers.some((p) => models.catalog(p) === "cold")) await Bun.sleep(o.pollMs ?? 500);
}

const CANARY = "core:canary";
const RECHECK_MS = 60 * 60_000;
const causeOf = (t: { provider: string; route: string; model: string }) => `model:${t.provider}:${t.route}:${t.model}`;
const Facts = z.object({ model: z.string(), provider: z.enum(["openrouter", "chatgpt", "claude"]), route: z.enum(["responses", "chat/completions", "messages"]) });

/** `GET /v1/busy`: how much work is running now (agent attempts that are not parked, and live sandboxes), for the updater's idle reboot (the probe key). */
export function mountBusy(http: Http, o: { probeKey: string | undefined; store: Store; ws: WorkspaceId }): void {
  http.route("GET", "/v1/busy", async (req) => {
    if (!probeAuthorized(req, o.probeKey)) return new Response("not found", { status: 404 });
    const { rows } = await o.store.pool.query(
      "select (select count(*) from core.attempts where workspace_id = $1 and state = 'running' and waiting is null)::int as attempts, (select count(*) from core.sandboxes where workspace_id = $1 and state in ('launching', 'running', 'stopping'))::int as sandboxes",
      [o.ws],
    );
    const r = z.object({ attempts: z.number(), sandboxes: z.number() }).parse(rows[0]);
    return Response.json({ busy: r.attempts + r.sandboxes, ...r }, { headers: { "cache-control": "no-store" } });
  });
}

/** `POST /v1/drain`: the kernel stops starting new work (what runs goes on), for the updater's reboot of a host that stayed busy (the probe key). */
export function mountDrain(http: Http, o: { probeKey: string | undefined; pause(): void }): void {
  http.route("POST", "/v1/drain", (req) => {
    if (!probeAuthorized(req, o.probeKey)) return new Response("not found", { status: 404 });
    o.pause();
    return Response.json({ draining: true });
  });
}

/**
 * The canary's findings as the fleet's incidents (`core:canary`), raised and resolved by the kernel itself, so every install (with or
 * without a host updater) hears of a model a release broke: one incident per provider, route and model, opened when first refused,
 * resolved only when a later probe on that same route answers with output (a probe that says nothing, a limit or a 5xx, resolves
 * nothing).
 */
export async function settleCanary(run: IncidentPort, ws: WorkspaceId, r: CanaryReport): Promise<void> {
  await run(ws, async (w) => {
    const open = new Map((await openIncidents(w, CANARY)).map((i) => [i.cause, i.episode]));
    for (const p of r.problems) {
      const cause = causeOf(p);
      if (open.has(cause)) continue;
      await raiseIncident(w, CANARY, {
        cause,
        episode: String(w.now().getTime()),
        title: `The model ${p.model} refuses requests after the update to ${r.release}`.slice(0, 200),
        body: `After updating to ${r.release}, the model ${p.model} refuses requests on its ${p.route} route through ${p.provider} (HTTP ${p.status}): ${p.error}. Agents set to it fail until it is fixed: choose another model in Settings, or get the fix released. The kernel probes it again every hour.`,
        facts: { model: p.model, provider: p.provider, route: p.route },
      });
    }
    for (const k of r.ok) {
      const episode = open.get(causeOf(k));
      if (episode !== undefined) await resolveIncident(w, CANARY, { cause: causeOf(k), episode, evidence: `the canary of ${r.release} had ${k.model} answer on its ${k.route} route.` });
    }
  });
}

/** The targets of the open canary incidents, probed again hourly until each answers (or its agent closes it). */
export async function openCanaryTargets(run: IncidentPort, ws: WorkspaceId): Promise<CanaryTarget[]> {
  const open = await run(ws, (w) => openIncidents(w, CANARY));
  return open.flatMap((i) => {
    const f = Facts.safeParse(i.facts);
    return f.success ? [{ model: f.data.model, provider: f.data.provider, route: f.data.route }] : [];
  });
}

/** Runs the canary once the release is open, then hourly over the models still refusing; each report settles its incidents. */
export function startCanary(d: { run(targets?: CanaryTarget[]): Promise<CanaryReport>; settle(r: CanaryReport): Promise<void>; open(): Promise<CanaryTarget[]>; log(msg: string, fields?: Record<string, unknown>): void; everyMs?: number }): { stop(): void } {
  const fail = (e: unknown) => d.log("model canary: failed to run", { err: String(e instanceof Error ? e.message : e).slice(0, 300) });
  let busy = false;
  const pass = async (targets?: CanaryTarget[]) => {
    if (busy) return;
    busy = true;
    try {
      if (targets && !targets.length) return;
      await d.settle(await d.run(targets));
    } finally {
      busy = false;
    }
  };
  void pass().catch(fail);
  const timer = setInterval(() => void d.open().then((t) => pass(t)).catch(fail), d.everyMs ?? RECHECK_MS);
  return { stop: () => clearInterval(timer) };
}

import { z } from "zod";
import type { Http } from "../http/index.ts";
import { AgentModels, ROLES, type Models, type ProviderId } from "../models/index.ts";
import { probeAuthorized } from "../modhost/index.ts";
import { reviewRoute, type CanaryReport, type CanaryTarget, type ReviewTarget } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";

// The post-update model canary's wiring (`sandbox/canary.ts` sends the requests): which models to probe, when, and where the
// updater's health loop reads the result.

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
    const route = reviewRoute(t.engine, t.harness);
    out.push({ model: t.model, provider: "openrouter", engine: t.engine, route });
    // Engineer self-review and CodeGenie's finding rechecks call review models over Responses whatever the engine's finder route.
    if (route !== "responses") out.push({ model: t.model, provider: "openrouter", route: "responses" });
  }
  return out;
}

/** Waits until the price lists of these providers have loaded (a probe sent before its list is cold goes nowhere), at most `timeoutMs`; the probes run either way. */
export async function catalogsLoaded(models: Pick<Models, "catalog">, providers: ProviderId[], o: { timeoutMs?: number; pollMs?: number } = {}): Promise<void> {
  const end = Date.now() + (o.timeoutMs ?? 60_000);
  while (Date.now() < end && providers.some((p) => models.catalog(p) === "cold")) await Bun.sleep(o.pollMs ?? 500);
}

/** Runs the canary once, in the background, and keeps its report for `mountCanary`; a run that fails is logged and reports nothing. */
export function startCanary(d: { run(): Promise<CanaryReport>; log(msg: string, fields?: Record<string, unknown>): void }): { report(): CanaryReport | undefined } {
  let report: CanaryReport | undefined;
  void d.run().then((r) => void (report = r), (e: unknown) => d.log("model canary: failed to run", { err: String(e instanceof Error ? e.message : e).slice(0, 300) }));
  return { report: () => report };
}

/** `GET /v1/canary`: the report, for the updater alone (the probe key), 404 until the canary has run. */
export function mountCanary(http: Http, o: { probeKey: string | undefined; report(): CanaryReport | undefined }): void {
  http.route("GET", "/v1/canary", (req) => {
    const r = o.report();
    if (!probeAuthorized(req, o.probeKey) || !r) return new Response("not found", { status: 404 });
    return Response.json(r, { headers: { "cache-control": "no-store" } });
  });
}

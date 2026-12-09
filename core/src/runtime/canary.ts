import { z } from "zod";
import type { Http } from "../http/index.ts";
import { AgentModels, ROLES, type Models } from "../models/index.ts";
import { probeAuthorized } from "../modhost/index.ts";
import type { CanaryReport } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";

// The post-update model canary's wiring (`sandbox/canary.ts` sends the requests): which models to probe, when, and where the
// updater's health loop reads the result.

const Row = z.object({ model: z.string(), models: z.unknown() });

/**
 * Every distinct model this install has configured: each role's pick on the provider in use, each agent's own pick and declared model,
 * and the models code review runs. A pick the provider no longer lists is not asked here: the call that uses it says so.
 */
export async function configuredModels(d: { store: Store; ws: WorkspaceId; models: Pick<Models, "resolve" | "provider">; review?(): Promise<string[]> }): Promise<string[]> {
  const out = new Set<string>();
  const add = (pick: () => string | undefined) => {
    try {
      const m = pick();
      if (m) out.add(m);
    } catch {
      // unlisted or unreadable: left to the call that would use it
    }
  };
  for (const role of ROLES) add(() => d.models.resolve(`role:${role}`).model);
  const provider = d.models.provider();
  const { rows } = await d.store.pool.query("select model, models from core.agents where workspace_id = $1 and enabled", [d.ws]);
  for (const r of rows.map((x) => Row.parse(x))) {
    add(() => AgentModels.parse(r.models ?? {})[provider]?.model);
    const id = r.model.trim().replace(/^openrouter\//, "");
    // A model id is OpenRouter's; a role is whatever the provider in use picks for it.
    if (id.startsWith("role:")) add(() => d.models.resolve(id).model);
    else if (id && provider === "openrouter") out.add(id);
  }
  for (const m of await (d.review?.() ?? Promise.resolve([])).catch(() => [])) out.add(m);
  return [...out];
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

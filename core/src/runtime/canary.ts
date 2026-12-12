import { z } from "zod";
import type { Http } from "../http/index.ts";
import { ProviderIdSchema, type Models, type ProviderId } from "../models/index.ts";
import { probeAuthorized } from "../modhost/index.ts";
import { singleFlight } from "../proc/index.ts";
import type { CanaryReport, CanaryTarget, ReviewTarget } from "../sandbox/index.ts";
import { CANARY, openIncidents, raiseIncident, resolveIncident, type IncidentPort } from "../work/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { errText } from "../kinds/index.ts";

// The post-update model canary's wiring (`sandbox/canary.ts` sends the requests): which models to probe, when, and how what it finds
// becomes the fleet's incidents.

/**
 * The models code review runs (OpenRouter's, whatever runs the agents), each on its engine's route and on Responses where that route
 * differs: the routes no agent box takes. The agents' own routes are proved by a real run (`box-proof.ts`).
 */
export async function configuredModels(d: { review?(): Promise<ReviewTarget[]> }): Promise<CanaryTarget[]> {
  const out: CanaryTarget[] = [];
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
  // Asked, not awaited: a refresh that fails leaves the list cold and says so to no one, and each ask starts the next refresh.
  while (Date.now() < end && providers.some((p) => models.catalog(p) === "cold")) await Bun.sleep(o.pollMs ?? 500);
}

const RECHECK_MS = 60 * 60_000;
const causeOf = (t: { provider: string; route: string; model: string }) => `model:${t.provider}:${t.route}:${t.model}`;
const Facts = z.object({ model: z.string(), provider: ProviderIdSchema, route: z.enum(["responses", "chat/completions", "messages"]) });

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
  const open = (await run(ws, (w) => openIncidents(w, CANARY))).filter((i) => i.cause.startsWith("model:"));
  return open.flatMap((i) => {
    const f = Facts.safeParse(i.facts);
    return f.success ? [{ model: f.data.model, provider: f.data.provider, route: f.data.route }] : [];
  });
}

/** Runs the canary once the release is open, then hourly over the models still refusing; each report settles its incidents. */
export function startCanary(d: { run(targets?: CanaryTarget[]): Promise<CanaryReport>; settle(r: CanaryReport): Promise<void>; open(): Promise<CanaryTarget[]>; log(msg: string, fields?: Record<string, unknown>): void; everyMs?: number }): { stop(): void } {
  const fail = (e: unknown) => d.log("model canary: failed to run", { err: errText(e).slice(0, 300) });
  const pass = singleFlight(async (targets?: CanaryTarget[]) => {
    if (targets && !targets.length) return;
    await d.settle(await d.run(targets));
  });
  void pass.run().catch(fail);
  const timer = setInterval(() => void d.open().then((t) => pass.run(t)).catch(fail), d.everyMs ?? RECHECK_MS);
  return { stop: () => clearInterval(timer) };
}

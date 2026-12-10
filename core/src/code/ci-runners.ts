import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { openIncidents, raiseIncident, resolveIncident, type IncidentPort } from "../work/index.ts";
import { reportNeed, type ModuleHost } from "../modhost/index.ts";
import { mintRunnerToken, RunnerPlan, startRunners, type LauncherClient } from "../sandbox/index.ts";
import type { SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";

// The kernel's self-hosted CI runners bound to the module host: the plan from the module that provides `ci_runners`, the orgs
// from the github settings, the registration token minted with the GitHub connection's own sign-in (the owner's: GitHub mints
// org runner tokens only for an org owner with admin:org), and the owner told through the GitHub card's lines.
const PLAN_MS = 10_000;
const NEED_KEY = "ci-runners:";
const Lines = z.array(z.object({ key: z.string().optional(), time: z.string().optional() }).loose()).nullable();
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);


const RUNNERS = "core:runners";

export function startCiRunners(d: { store: Store; host: ModuleHost; ws: WorkspaceId; incidents: IncidentPort; view: SettingsView; launcher: LauncherClient; whenOpen(): Promise<void>; productRepo(): string | undefined; api?: string }) {
  // The module that answers the plan (the official ci until another has): when it is on but did not load (a failed build or
  // migration), no plan is read and nothing stops.
  let provider = "ci";
  return startRunners({
    store: d.store,
    launcher: d.launcher,
    async plan() {
      const m = [...d.host.registry.modules.values()].find((x) => x.manifest.provides?.includes("ci_runners"));
      if (!m) {
        const { rows } = await d.store.pool.query("select 1 from core.modules where workspace_id = $1 and name = $2 and enabled and state <> 'loaded'", [d.ws, provider]);
        if (rows.length) throw new Error(`module ${provider} is on but not loaded`);
        return undefined;
      }
      provider = m.name;
      const r = await d.host.workers.invoke(m.name, "runners:plan", {}, PLAN_MS);
      if (!("ok" in r)) throw new Error(`${m.name} could not give its runner plan: ${r.why}`);
      return RunnerPlan.parse(r.value);
    },
    async orgs() {
      // The product repo (legacy's `@product`, settings.product_repo, carried by the cutover as the owner-only github_product_repo).
      const product = (d.productRepo() || text(d.view.get(d.ws, "github_product_repo"))).split("/")[0] ?? "";
      return { fleet: text(d.view.get(d.ws, "github_fleet_org")), trusted: [...list(d.view.get(d.ws, "github_orgs")), ...(product ? [product] : [])] };
    },
    mint: (org) =>
      mintRunnerToken({
        org,
        bearer: async () => {
          const c = await d.host.credentials.get("github");
          return c && c.kind === "bearer" ? c.value : undefined;
        },
        ...(d.api ? { api: d.api } : {}),
      }),
    async need(org, need, since) {
      const withSince = need && since !== undefined ? { ...need, time: new Date(since).toISOString() } : need;
      const r = await d.store.tx((tx) => reportNeed(tx, d.ws, "github", `${NEED_KEY}${org.toLowerCase()}`, withSince));
      if ("kind" in r) throw new Error(r.why);
    },
    alert: (org, since, text) => d.incidents(d.ws, (w) => raiseIncident(w, RUNNERS, { cause: `ci-runners:${org.toLowerCase()}`, episode: String(since), title: `CI runners for ${org} are down`, body: text })).then(() => undefined),
    outages: async () =>
      (await d.incidents(d.ws, (w) => openIncidents(w, RUNNERS))).flatMap((i) => {
        const org = i.cause.startsWith("ci-runners:") ? i.cause.slice("ci-runners:".length) : "";
        return org && /^\d+$/.test(i.episode) ? [{ org, since: Number(i.episode) }] : [];
      }),
    recovered: (org, since, evidence) => d.incidents(d.ws, (w) => resolveIncident(w, RUNNERS, { cause: `ci-runners:${org.toLowerCase()}`, episode: String(since), evidence: evidence ?? `${org}'s runners registered and stayed up.` })).then((r) => r !== "blocked"),
    async raisedOrgs() {
      const { rows } = await d.store.pool.query("select lines from core.connections where workspace_id = $1 and name = 'github'", [d.ws]);
      return (Lines.parse(rows[0]?.lines ?? null) ?? []).flatMap((l) => {
        if (!l.key?.startsWith(NEED_KEY)) return [];
        const at = l.time ? Date.parse(l.time) : Number.NaN;
        return [{ org: l.key.slice(NEED_KEY.length), ...(Number.isFinite(at) ? { since: at } : {}) }];
      });
    },
    whenOpen: d.whenOpen,
    now: () => Date.now(),
  });
}

import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { reportNeed, type ModuleHost } from "../modhost/index.ts";
import { mintRunnerToken, RunnerPlan, startRunners, type LauncherClient } from "../sandbox/index.ts";
import type { SettingsView } from "../settings/index.ts";
import type { Store } from "../store/index.ts";

// The kernel's self-hosted CI runners bound to the module host: the plan from the module that provides `ci_runners`, the orgs
// from the github settings, the registration token minted with the GitHub connection's own sign-in (the owner's: GitHub mints
// org runner tokens only for an org owner with admin:org), and the owner told through the GitHub card's lines.
const PLAN_MS = 10_000;
const NEED_KEY = "ci-runners:";
const Lines = z.array(z.object({ key: z.string().optional() }).loose()).nullable();
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The op the kernel asks the `ci_runners` provider: registered with the module host whether or not this install runs runners. */
export const registerRunnerOps = (host: ModuleHost) => host.registerOpNamespace("runners", z.literal("plan"));

export function startCiRunners(d: { store: Store; host: ModuleHost; ws: WorkspaceId; view: SettingsView; launcher: LauncherClient; whenOpen(): Promise<void>; productRepo(): string | undefined; api?: string }) {
  return startRunners({
    store: d.store,
    launcher: d.launcher,
    async plan() {
      const m = [...d.host.registry.modules.values()].find((x) => x.manifest.provides?.includes("ci_runners"));
      if (!m) {
        // A module that is on but did not load (a failed build or migration) may be the provider: no plan is read, and nothing stops.
        const { rows } = await d.store.pool.query("select name from core.modules where workspace_id = $1 and enabled and state <> 'loaded'", [d.ws]);
        if (rows.length) throw new Error(`module ${rows.map((r) => String(r.name)).join(", ")} is on but not loaded`);
        return undefined;
      }
      const r = await d.host.workers.invoke(m.name, "runners:plan", {}, PLAN_MS);
      if (!("ok" in r)) throw new Error(`${m.name} could not give its runner plan: ${r.why}`);
      return RunnerPlan.parse(r.value);
    },
    async orgs() {
      // The product repo the install runs (legacy's `@product`), not where bug reports go.
      const product = (d.productRepo() ?? "").split("/")[0] ?? "";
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
    async need(org, need) {
      const r = await d.store.tx((tx) => reportNeed(tx, d.ws, "github", `${NEED_KEY}${org.toLowerCase()}`, need));
      if ("kind" in r) throw new Error(r.why);
    },
    async raisedOrgs() {
      const { rows } = await d.store.pool.query("select lines from core.connections where workspace_id = $1 and name = 'github'", [d.ws]);
      return (Lines.parse(rows[0]?.lines ?? null) ?? []).flatMap((l) => (l.key?.startsWith(NEED_KEY) ? [l.key.slice(NEED_KEY.length)] : []));
    },
    whenOpen: d.whenOpen,
    now: () => Date.now(),
  });
}

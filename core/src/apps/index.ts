// The apps platform's kernel side: deploys, images, previews, an app's data and requests, bound into the module host.
import { inOrgs } from "@aidenhq/core-sdk";
import type { Http } from "../http/index.ts";
import { appUrl, appUrls, gateSecret, identityKeys, type GateDeps, type ModuleHost } from "../modhost/index.ts";
import { authorize, type LimitsOf } from "../policy/index.ts";
import type { GitCache } from "../sandbox/index.ts";
import type { warehouseReader } from "../sources/index.ts";
import type { WorkDeps } from "../work/index.ts";
import { moduleEffectKey, type Writes } from "../writes/index.ts";
import { appImages, joinedPulls, launcherBuilds } from "./app-images.ts";
import { bindPreviewHostFns } from "./app-previews.ts";
import { mountAppRequests } from "./app-requests.ts";
import { bindAppDataHostFns, gateDoor, type AppDoor, type AppsData, type ExportAuthority, type WorkspaceFiles } from "./apps-data.ts";
import { bindAppHostFns, retireApps, type AppsHost } from "./apps.ts";

export { type AppImages } from "./apps.ts";
export { runOf } from "./apps.ts"; // test seam: the Linux-only Docker app-build e2e and the compose tests start the real image source and read a run directly
export { appImages, BuildFailed, joinedPulls, launcherBuilds, type Pulls, type AppImage, type AppSource } from "./app-images.ts"; // test seam: only startCore builds the real image source; the Docker e2e build, compose-YAML, pull-dedupe and never-build tests construct it directly

export { identityProbes, judgeIdentity } from "./app-identity.ts";

/** What the kernel hands the apps platform: its deploy port and the parts of the install the platform reads. */
export type AppsStart = {
  host: ModuleHost;
  gate: GateDeps;
  // The deploy port and its options; absent (no launcher), no `apps.*` host function is registered and no app runs.
  apps?: Pick<AppsHost, "port" | "images" | "dataDir" | "toolsUrl" | "identityKeys" | "appUrl" | "jobs" | "renderImage" | "lookup" | "agentsOrgs" | "watchMs" | "restoredLookMs" | "onFiling"> & { runWaitMs?: number; workspace?: WorkspaceFiles; door?: AppDoor };
  limits: LimitsOf;
  reader: ReturnType<typeof warehouseReader>;
  notKept: AppsData["notKept"];
  // The kernel's writes once the engine has started them; a deploy filed before then is refused and filed again on the next tick.
  writes(): Writes | undefined;
  closed(): boolean;
  // Where an export file is written when the caller names none: the computers launcher's workspace, where computers run.
  workspace?: WorkspaceFiles;
  // App images built from source on the computers launcher, from the kernel's git cache: an app from `orgs()` or local/*, never
  // one from `never`.
  build?: { git: GitCache; launcher: { url: string; key(): string }; orgs(): string[]; never(repo: string): boolean };
};

/**
 * The apps platform bound into the module host: deploys, previews and an app's data as host functions. `retire` reconciles the
 * apps' logins and stops the apps whose module is off or gone; `mount` serves the app requests the gate relays.
 */
export async function startApps(d: AppsStart) {
  const { host, gate: g } = d;
  const ws = host.registry.ws;
  const store = g.store;
  const bound = d.apps ? await bindApps(d, d.apps) : undefined;
  return {
    deployBranches: bound?.deployBranches ?? (async () => []),
    // An app whose module was switched off, or that its module dropped, stops running too (its data is kept).
    retire: async () => {
      await host.apps.reconcile();
      if (d.apps) await retireApps({ ws, store, port: d.apps.port });
    },
    mount: (http: Http, fromGate: (req: Request) => boolean, work: WorkDeps) => mountAppRequests(http, { fromGate, gate: g, host, work }),
  };
}

async function bindApps(d: AppsStart, o: NonNullable<AppsStart["apps"]>) {
  const { host, gate: g } = d;
  const ws = host.registry.ws;
  const store = g.store;
  const database = String((await store.pool.query("select current_database() as db")).rows[0]?.db);
  const pulls = joinedPulls((ref) => o.port.pull(ref));
  const images =
    o.images ??
    (d.build
      ? appImages({ ws, git: d.build.git, builds: launcherBuilds(d.build.launcher), pulls, buildable: (repo) => inOrgs(repo, ["local", ...d.build!.orgs()]), never: d.build.never })
      : undefined);
  const moduleWrite: AppsHost["moduleWrite"] = (w) => {
    const writes = d.writes();
    const filing = writes ? writes.moduleWrite(ws, { ...w, authority: "external" }) : Promise.reject(new Error("the kernel's writes are not up yet"));
    o.onFiling?.(filing);
    return filing;
  };
  const filed: AppsHost["filed"] = async (module, key) => ((await store.pool.query("select 1 from core.writes where workspace_id = $1 and effect_key = $2", [ws, moduleEffectKey(module, key)])).rowCount ?? 0) > 0;
  const appsHost: AppsHost = { passes: g.passes, identityKeys: async () => identityKeys(g.vault), appUrl: (name: string) => appUrl(g, name), appUrls: () => appUrls(g), boardOrigin: g.signin, setting: g.setting, ...o, ...(images ? { images } : {}), moduleWrite, filed, closed: d.closed, ws, store, vault: g.vault, database, pulls };
  const bound = bindAppHostFns(host, appsHost);
  bindPreviewHostFns(host, appsHost);
  // A grant revoked before the write withholds the file; one revoked during the launcher call removes it and refuses the
  // result, so no cursor advances. Both checks are short transactions: no pooled connection or lock is held across the write.
  const exportAuthority: ExportAuthority = async (ref, write) => {
    const check = () => store.tx(async (tx) => authorize(tx, ref, { connection: "apps", tool: "source_export" }, await d.limits(tx, ref.ws)));
    const before = await check();
    if (before.kind === "refused") return { refused: before.why };
    await write();
    const after = await check();
    if (after.kind === "refused") return { refused: after.why };
    return { ok: true } as const;
  };
  // An export file has nowhere to write without a workspace (tests, or a kernel with no computers): source_new stays the path.
  const workspace = o.workspace ?? d.workspace;
  bindAppDataHostFns(host, { ws, store, vault: g.vault, port: o.port, door: o.door ?? gateDoor({ url: g.url, secret: () => gateSecret(g.vault) }), reader: d.reader, notKept: d.notKept, exportAuthority, ...(workspace ? { workspace } : {}), ...(o.runWaitMs === undefined ? {} : { runWaitMs: o.runWaitMs }) });
  return bound;
}

/** The apps platform as the kernel composes it (`startCore`'s `parts.apps`). */
export const appsPart = { start: startApps };
export type AppsPart = typeof appsPart;

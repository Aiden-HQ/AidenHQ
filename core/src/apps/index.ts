// The apps platform's kernel side: deploys, images, previews, an app's data and requests, bound into the module host.
import { appImages, launcherBuilds } from "./app-images.ts";
import { bindPreviewHostFns } from "./app-previews.ts";
import { mountAppRequests } from "./app-requests.ts";
import { bindAppDataHostFns } from "./apps-data.ts";
import { bindAppHostFns, retireApps } from "./apps.ts";

export { confinement, Decl as AppDecl, readHeldApps, retireApps, runOf, type AppImages, type AppsHost } from "./apps.ts";
export { appImages, BuildFailed, launcherBuilds, type AppImage, type AppSource } from "./app-images.ts";
export { CANARY_DISCOVERY, CANARY_SCRIPT } from "./canary.ts";
export { authorize, checkRead, parseRoute, plainPath, type ApiDecl } from "./app-api.ts";
export type { AppsData, ExportAuthority, WorkspaceFiles } from "./apps-data.ts";
export { identityProbes, judgeIdentity } from "./app-identity.ts";

/** The apps platform as the kernel composes it (`startCore`'s `parts.apps`). */
export const appsPart = { appImages, launcherBuilds, bindAppHostFns, bindPreviewHostFns, bindAppDataHostFns, mountAppRequests, retireApps };
export type AppsPart = typeof appsPart;

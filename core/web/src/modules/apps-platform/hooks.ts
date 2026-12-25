// What the Apps pages share: their cached reads (the Board's own cache, keyed like its queries).
import type { Query } from "../../cache";
import { appsApi } from "./apps-api";

const q = <T,>(key: string, fetch: () => Promise<T>, persist = false): Query<T> => ({ key, fetch, persist });

export const APP_QUERIES = {
  // A deploy, an outage or a recovery is an event: the apps are read again then, never on a timer.
  apps: { ...q("apps", appsApi.list), on: ["apps" as const] },
  // Who may open each app (emails): memory only.
  access: q("app-access", appsApi.access),
  // The agents that build (the App builder, the agent builder), by role: New app and the hire Studio open their page.
  builders: q("build-builders", appsApi.builders),
  // Teammates being hired (the agent builder's build records): each write to one is an `apps` event. Memory only.
  teammateBuilds: { ...q("teammate-builds", appsApi.teammateBuilds), on: ["apps" as const] },
};

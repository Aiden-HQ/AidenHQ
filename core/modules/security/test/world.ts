// Loads the real security module beside stand-ins for the modules it names, with a stand-in for each agent it grants.
import { CHIEF_OF_STAFF, moduleWorld, type Stub } from "../../../test/module-world.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";

export const STUBS: Record<string, Stub> = {
  "chief-of-staff": CHIEF_OF_STAFF,
  tasks: { manifest: "", skills: ["delegate-work", "owner-triage"] },
  apps: {
    manifest: `connections:
  apps:
    transport: { kind: worker }
    tools: { read: [app_list, app_status, app_view, app_page_canary, web_view, warehouse_query], write: [app_api] }
    sends: { app_api: { none: "a stand-in that sends nothing" } }
worker: { entry: src/main.ts }`,
  },
  github: {
    // The Maintainer's list: fleet/closed takes no security fix PRs. With the fleet org set to "down" it can't be read.
    main: `export default { tools: { github: { github_maintained_repos: async (_a, ctx) => {
  const org = (await ctx.host("settings.read", { keys: ["github_fleet_org"] })).github_fleet_org?.value;
  if (org === "down") throw new Error("the list can't be read");
  return { set: [], repos: [{ repo: "fleet/closed", security_prs: false }], defaults: {} };
} } } };`,
    manifest: `connections:
  github:
    transport: { kind: worker }
    tools: { read: [github_maintained_repos] }
worker: { entry: src/main.ts }
settings:
  github_fleet_org:
    title: Fleet org
    default: ""
    read_by: [security, github]
    writers: [owner]
  github_product_repo:
    title: Product repo for bug reports
    pattern: ^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$
    read_by: [security]
    writers: [owner]`,
  },
};

export const securityWorld = (): Promise<HostWorld> => moduleWorld({ module: "security", stubs: STUBS });

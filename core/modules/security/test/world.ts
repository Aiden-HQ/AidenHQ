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
    tools: { read: [app_list, app_status, app_view, app_page_canary, web_view, warehouse_query, source_new, source_export], write: [app_api, source_ack] }
    sends: { app_api: { none: "a stand-in that sends nothing" }, source_ack: { none: "a stand-in that sends nothing" } }
worker: { entry: src/main.ts }`,
  },
  github: {
    manifest: `settings:
  github_fleet_org:
    title: Fleet org
    default: ""
    read_by: [security]
    writers: [owner]
  github_product_repo:
    title: Product repo for bug reports
    pattern: ^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$
    read_by: [security]
    writers: [owner]`,
  },
  maintainer: { manifest: `connections:\n  maintainer:\n    transport: { kind: worker }\n    tools: { read: [maintainer_config] }\nworker: { entry: src/main.ts }` },
};

export const securityWorld = (): Promise<HostWorld> => moduleWorld({ module: "security", stubs: STUBS });

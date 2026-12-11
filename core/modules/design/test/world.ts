// Loads the real design module beside stand-ins for the modules it names (the chief of staff, apps, github and the skills
// its agents hold), whose own ports land in their phases.
import type { AppPort } from "../../../launcher/protocol.ts";
import type { SandboxOpts } from "../../../src/code/index.ts";
import type { JobPort } from "../../../src/sandbox/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { CHIEF_OF_STAFF, moduleWorld, type Stub } from "../../../test/module-world.ts";
import { appsPart } from "../../../src/apps/index.ts";
import { codePart } from "../../../src/code/index.ts";

// No app runs here: the apps platform's port answers that nothing is running.
const idlePort: AppPort = { start: async () => { throw new Error("no apps in this world"); }, stop: async () => {}, status: async () => null, pull: async (ref) => ref, logs: async () => "", restore: async () => Promise.reject(new Error("nothing kept")), release: async () => undefined, request: async () => ({ status: 401, headers: {}, body: "" }) };

export const STUBS: Record<string, Stub> = {
  "chief-of-staff": CHIEF_OF_STAFF,
  "apps-platform": { manifest: "", skills: ["design-system"] },
  apps: {
    manifest: `connections:
  apps:
    transport: { kind: worker }
    tools: { read: [app_list, app_status, app_view, app_check, web_view], write: [app_build_update] }
    sends: { app_build_update: { none: "a stand-in that sends nothing" } }
worker: { entry: src/main.ts }`,
  },
  github: {
    manifest: `connections:
  github:
    transport: { kind: worker }
    tools: { read: [github_whoami, github_issue_read, github_search_issues, github_wait], destructive: [github_issue_comment, github_issue_create, github_issue_update], review: { github_issue_comment: none, github_issue_create: none, github_issue_update: none } }
    sends: { github_issue_comment: { none: "a stand-in that sends nothing" }, github_issue_create: { none: "a stand-in that sends nothing" }, github_issue_update: { none: "a stand-in that sends nothing" } }
worker: { entry: src/main.ts }`,
  },
  engineering: { manifest: "", skills: ["supply-chain", "engineering-standards", "write-code"] },
  tasks: { manifest: "", skills: ["delegate-work"] },
  board: { manifest: "" },
};

// `jobs`: the kernel's one-shot jobs (a sign-in runs as one), with the computer image they run.
export async function designWorld(o: { code?: SandboxOpts; edit?: Record<string, (text: string) => string>; jobs?: JobPort } = {}): Promise<HostWorld> {
  const apps = o.jobs ? { apps: { port: idlePort, jobs: o.jobs, renderImage: "aidenhq-computer:test" } } : {};
  const parts = { ...(o.jobs ? { apps: appsPart } : {}), ...(o.code ? { code: codePart } : {}) };
  return moduleWorld({ module: "design", stubs: STUBS, ...(o.edit ? { edit: o.edit } : {}), parts, ...(o.code ? { code: o.code } : {}), ...apps });
}

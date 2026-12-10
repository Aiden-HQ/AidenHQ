// Loads the real design module beside stand-ins for the modules it names (the chief of staff, apps, github and the skills
// its agents hold), whose own ports land in their phases.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort } from "../../../launcher/protocol.ts";
import type { SandboxOpts } from "../../../src/code/index.ts";
import type { JobPort } from "../../../src/sandbox/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { appsPart } from "../../../src/apps/index.ts";
import { codePart } from "../../../src/code/index.ts";

const here = new URL("..", import.meta.url).pathname;
// No app runs here: the apps platform's port answers that nothing is running.
const idlePort: AppPort = { start: async () => { throw new Error("no apps in this world"); }, stop: async () => {}, status: async () => null, logs: async () => "", restore: async () => Promise.reject(new Error("nothing kept")), release: async () => undefined, request: async () => ({ status: 401, headers: {}, body: "" }) };

const STUBS: Record<string, { manifest: string; skills?: string[]; agent?: string }> = {
  "chief-of-staff": { manifest: `agents:\n  chief-of-staff: { name: Aiden }`, agent: "chief-of-staff" },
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
    tools: { read: [github_whoami, github_issue_read, github_search_issues, github_wait], write: [github_issue_comment, github_issue_create, github_issue_update] }
    sends: { github_issue_comment: { none: "a stand-in that sends nothing" }, github_issue_create: { none: "a stand-in that sends nothing" }, github_issue_update: { none: "a stand-in that sends nothing" } }
worker: { entry: src/main.ts }`,
  },
  engineering: { manifest: "", skills: ["supply-chain", "engineering-standards", "write-code"] },
  tasks: { manifest: "", skills: ["delegate-work"] },
  board: { manifest: "" },
};

// `edit`: a file of the module's copy (by path inside it) rewritten before it loads.
function root(edit: Record<string, (text: string) => string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-design-"));
  cpSync(here, join(dir, "design"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [file, f] of Object.entries(edit)) writeFileSync(join(dir, "design", file), f(readFileSync(join(dir, "design", file), "utf8")));
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    writeFileSync(join(dir, name, "src", "main.ts"), "export default { tools: {} };\n");
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
    for (const skill of s.skills ?? []) {
      mkdirSync(join(dir, name, "skills", skill), { recursive: true });
      writeFileSync(join(dir, name, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: A stand-in skill.\n---\nStand-in.\n`);
    }
  }
  return dir;
}

// `jobs`: the kernel's one-shot jobs (a sign-in runs as one), with the computer image they run.
export async function designWorld(o: { code?: SandboxOpts; edit?: Record<string, (text: string) => string>; jobs?: JobPort } = {}): Promise<HostWorld> {
  const apps = o.jobs ? { apps: { port: idlePort, jobs: o.jobs, renderImage: "aidenhq-computer:test" } } : {};
  const parts = { ...(o.jobs ? { apps: appsPart } : {}), ...(o.code ? { code: codePart } : {}) };
  const h = await hostWorld({ dirs: { official: root(o.edit) }, livenessMs: 5_000, parts, ...(o.code ? { code: o.code } : {}), ...apps });
  const refused = h.host.registry.refused.get("design");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("design")) throw new Error(`design did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  return h;
}

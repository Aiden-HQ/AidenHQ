// Loads the real security module beside stand-ins for the modules it names, with a stand-in for each agent it grants.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

const STUBS: Record<string, { manifest: string; skills?: string[]; agent?: string }> = {
  "chief-of-staff": { manifest: `agents:\n  chief-of-staff: { name: Aiden }`, agent: "chief-of-staff" },
  tasks: { manifest: "", skills: ["delegate-work", "owner-triage"] },
  apps: {
    manifest: `connections:
  apps:
    transport: { kind: worker }
    tools: { read: [app_list, app_status, app_view, app_page_canary, app_api, web_view, warehouse_query, source_new, source_export, source_ack] }
worker: { entry: src/main.ts }`,
  },
  github: { manifest: `settings:\n  github_fleet_org:\n    title: Fleet org\n    default: ""\n    read_by: [security]\n    writers: [owner]` },
  maintainer: { manifest: `connections:\n  maintainer:\n    transport: { kind: worker }\n    tools: { read: [maintainer_config] }\nworker: { entry: src/main.ts }` },
};

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-security-"));
  cpSync(here, join(dir, "security"), { recursive: true, filter: (p) => !p.includes("/test") });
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

export async function securityWorld(): Promise<HostWorld> {
  const h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000 });
  const refused = h.host.registry.refused.get("security");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("security")) throw new Error(`security did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  return h;
}

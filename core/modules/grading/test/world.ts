// Loads the real grading module beside a stand-in for the chief of staff, whom the grader reports to.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

export async function gradingWorld(): Promise<HostWorld> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-grading-"));
  cpSync(here, join(dir, "grading"), { recursive: true, filter: (p) => !p.includes("/test") });
  mkdirSync(join(dir, "chief-of-staff", "agents", "chief-of-staff"), { recursive: true });
  writeFileSync(join(dir, "chief-of-staff", "manifest.yaml"), "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: chief-of-staff\ntitle: Chief of staff\ndescription: A stand-in.\nagents:\n  chief-of-staff: { name: Aiden }\n");
  writeFileSync(join(dir, "chief-of-staff", "agents", "chief-of-staff", "AGENTS.md"), "A stand-in agent.\n");
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  if (h.host.registry.refused.size || !h.host.registry.modules.has("grading")) throw new Error(`grading did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  return h;
}

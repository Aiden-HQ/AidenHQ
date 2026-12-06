// Loads the real ci module beside stand-ins for the modules it names (github, engineering), and a `settings.get` host
// function over a mutable map, which the settings phase registers for real.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

const STUBS: Record<string, { manifest: string; main?: string; agent?: string }> = {
  github: {
    manifest: `connections:
  github:
    transport: { kind: worker }
    tools: { write: [runner_registration_token] }
    sends: { runner_registration_token: { none: "a runner registration token; no message" } }
worker: { entry: src/main.ts }`,
    main: `export default { tools: { github: { runner_registration_token: () => ({}) } } };`,
  },
  engineering: { manifest: `agents:\n  engineer: { name: Engineer }`, agent: "engineer" },
};

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-ci-"));
  cpSync(here, join(dir, "ci"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    if (s.main) writeFileSync(join(dir, name, "src", "main.ts"), s.main);
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
  }
  return dir;
}

export type CiWorld = HostWorld & { settings: Record<string, unknown> };

export async function ciWorld(settings: Record<string, unknown>): Promise<CiWorld> {
  const h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000 });
  const refused = h.host.registry.refused.get("ci");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("ci")) throw new Error(`ci did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  h.host.registerOpNamespace("subscriber", z.string().min(1));
  h.host.registerHostFn("settings.get", z.strictObject({ key: z.string() }), async (_call, a) => settings[z.strictObject({ key: z.string() }).parse(a).key] ?? null, () => true);
  return Object.assign(h, { settings });
}

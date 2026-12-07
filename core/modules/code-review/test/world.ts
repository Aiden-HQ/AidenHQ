// Loads the real code-review module beside stand-ins for the modules it names, a `settings.get` host function over a
// mutable map, and a github stand-in whose `github_pr_files` answers from a file the test writes.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

const STUBS: Record<string, { manifest: string; main?: string; skills?: string[]; agent?: string }> = {
  "chief-of-staff": { manifest: "agents:\n  chief-of-staff: { name: Aiden }", agent: "chief-of-staff" },
  tasks: { manifest: "", skills: ["delegate-work"] },
  apps: { manifest: "connections:\n  apps:\n    transport: { kind: worker }\n    tools: { read: [app_view] }\nworker: { entry: src/main.ts }" },
  github: {
    manifest: `connections:
  github:
    transport: { kind: worker }
    tools:
      read: [github_pr_files, github_pr_threads]
      write: [github_pr_review, github_issue_comment]
    sends:
      github_pr_review: { none: "a stand-in with no effect" }
      github_issue_comment: { none: "a stand-in with no effect" }
worker: { entry: src/main.ts }`,
    main: `import { readFileSync } from "node:fs";
export default { tools: { github: {
  github_pr_files: () => JSON.parse(readFileSync(new URL("./files.json", import.meta.url), "utf8")),
  github_pr_threads: () => ({}), github_pr_review: () => ({}), github_issue_comment: () => ({}),
} } };`,
  },
};

export type ReviewWorld = HostWorld & { settings: Record<string, unknown>; files(files: { filename: string; additions: number; deletions: number }[]): void };

export async function reviewWorld(settings: Record<string, unknown>): Promise<ReviewWorld> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-code-review-"));
  cpSync(here, join(dir, "code-review"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    writeFileSync(join(dir, name, "src", "main.ts"), s.main ?? "export default { tools: {} };\n");
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
    for (const skill of s.skills ?? []) {
      mkdirSync(join(dir, name, "skills", skill), { recursive: true });
      writeFileSync(join(dir, name, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: A stand-in skill.\n---\nStand-in.\n`);
    }
  }
  const files = (list: { filename: string; additions: number; deletions: number }[]) => writeFileSync(join(dir, "github", "src", "files.json"), JSON.stringify({ files: list }));
  files([]);
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  const refused = h.host.registry.refused.get("code-review");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("code-review")) throw new Error(`code-review did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  const Key = z.strictObject({ key: z.string() });
  h.host.registerHostFn("settings.get", Key, async (_call, a) => settings[Key.parse(a).key] ?? null, () => true);
  return Object.assign(h, { settings, files });
}

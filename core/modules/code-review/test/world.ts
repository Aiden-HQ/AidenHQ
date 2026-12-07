// Loads the real code-review module beside stand-ins for the modules it names, the owner's saved `code_review` setting, and a github stand-in whose `github_pr_files` answers from a file the test writes.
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
      read: [github_pr_files, github_pr_threads, github_issue_read]
      write: [github_pr_review, github_issue_comment, github_commit_status]
    sends:
      github_pr_review: { none: "a stand-in with no effect" }
      github_issue_comment: { none: "a stand-in with no effect" }
      github_commit_status: { none: "a stand-in with no effect" }
worker: { entry: src/main.ts }`,
    main: `export default { tools: { github: {
  github_pr_files: () => (__FILES__),
  github_pr_threads: () => ({}), github_issue_read: () => ({}), github_pr_review: () => ({}), github_issue_comment: () => ({}), github_commit_status: () => ({}),
} } };`,
  },
};

export type ReviewWorld = HostWorld;

type FileStat = { filename: string; additions: number; deletions: number; patch?: string };

/** `files`: what the github stand-in answers for every PR (the module reads them to classify the head). */
export async function reviewWorld(settings: Record<string, unknown>, files: FileStat[] = []): Promise<ReviewWorld> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-code-review-"));
  cpSync(here, join(dir, "code-review"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    writeFileSync(join(dir, name, "src", "main.ts"), (s.main ?? "export default { tools: {} };\n").replace("__FILES__", JSON.stringify({ files })));
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
    for (const skill of s.skills ?? []) {
      mkdirSync(join(dir, name, "skills", skill), { recursive: true });
      writeFileSync(join(dir, name, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: A stand-in skill.\n---\nStand-in.\n`);
    }
  }
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  const refused = h.host.registry.refused.get("code-review");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("code-review")) throw new Error(`code-review did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  // The owner's save is the real settings path: the module reads its setting through `settings.read`.
  const current = (await h.core.settings.read(h.ws, [{ kind: "setting", key: "code_review" }]))[0];
  const saved = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "setting", key: "code_review" }, value: settings.code_review ?? { repos: [] }, base: current?.rev ?? 0 }], "board");
  if ("code" in saved) throw new Error(`could not save code_review: ${saved.code}`);
  h.host.registerOpNamespace("review", z.literal("gate"));
  // The Board registers `page` with its page routes; this world has no Board.
  h.host.registerOpNamespace("page", z.string().regex(/^[a-z][a-z0-9-]{0,30}$/));
  return h;
}

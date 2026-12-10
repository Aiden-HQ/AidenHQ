// Loads the real Maintainer beside stand-ins for the modules it names. The github stand-in answers the three trust reads from a
// table the test sets, so the subscriber's rules are under test, not GitHub's.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

// Trust is by number so a test needs no state: an odd issue number's label event is trusted, an even comment id's author is.
const GITHUB = `const repos = [{ repo: "acme/api", fixes: true, triage: "new", features: true, fix_label: "agent-fix", triage_cap_per_author_day: 2 }];
export default {
  tools: { github: {
    github_maintained_repos: () => ({ set: repos, repos, defaults: {} }),
    github_label_events: (a) => ({ repo: a.repo, number: a.number, events: [{ label: a.label, action: "labeled", trusted: a.number % 2 === 1 }] }),
    github_decision_comment: (a) => ({ trusted: a.comment % 2 === 0 }),
  } },
  hooks: { validate: () => ({ ok: true }) },
};`;

/** `github`: the github stand-in's source (default GITHUB above); the evals' replay passes one answering from recorded traffic. */
export async function maintainerWorld(github = GITHUB): Promise<HostWorld> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-maintainer-"));
  cpSync(here, join(dir, "maintainer"), { recursive: true, filter: (p) => !p.includes("/test") });
  const stub = (name: string, manifest: string, extra: (d: string) => void = () => undefined) => {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${manifest}\n`);
    extra(join(dir, name));
  };
  stub("board", "");
  stub("chief-of-staff", "agents:\n  chief-of-staff: { name: Aiden }", (d) => {
    mkdirSync(join(d, "agents", "chief-of-staff"), { recursive: true });
    writeFileSync(join(d, "agents", "chief-of-staff", "AGENTS.md"), "A stand-in agent.\n");
  });
  stub("tasks", "", (d) => {
    mkdirSync(join(d, "skills", "delegate-work"), { recursive: true });
    writeFileSync(join(d, "skills", "delegate-work", "SKILL.md"), "---\nname: delegate-work\ndescription: A stand-in skill.\n---\nStand-in.\n");
  });
  stub("apps", "connections:\n  apps:\n    transport: { kind: worker }\n    tools: { read: [app_status, app_logs, app_view, web_view] }\nworker: { entry: src/main.ts }", (d) => writeFileSync(join(d, "src", "main.ts"), "export default { tools: {} };\n"));
  stub(
    "github",
    `connections:
  github:
    transport: { kind: worker }
    tools:
      read: [github_maintained_repos, github_label_events, github_decision_comment, github_issue_read, github_search_issues, github_product_issue_status, github_issue_list, github_repo_tree, github_repo_file, github_wait]
      write: []
      destructive: [github_product_issue, github_issue_comment, github_issue_label, github_issue_state, github_release_graduate]
      review: { github_issue_label: none, github_issue_state: none, github_issue_comment: none, github_product_issue: none, github_release_graduate: none }
    sends:
      github_product_issue: { none: "a stand-in write that sends nothing" }
      github_issue_comment: { none: "a stand-in write that sends nothing" }
      github_issue_label: { none: "a stand-in write that sends nothing" }
      github_issue_state: { none: "a stand-in write that sends nothing" }
      github_release_graduate: { none: "a stand-in write that sends nothing" }
worker: { entry: src/main.ts }`,
    (d) => writeFileSync(join(d, "src", "main.ts"), github),
  );
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  if (h.host.registry.refused.size || !h.host.registry.modules.has("maintainer")) throw new Error(`maintainer did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  return h;
}

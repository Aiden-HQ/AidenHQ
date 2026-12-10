// Loads the real Maintainer beside stand-ins for the modules it names. The github stand-in answers the three trust reads from a
// table the test sets, so the subscriber's rules are under test, not GitHub's.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

// The stand-in answers by number so a test needs no state: an odd issue number's label event is trusted (13's timeline is too
// long to read; 15's read fails), an even comment id's author is; issues 100 and up have an open fixing PR (500); PR 1000 + n
// merged into the default branch and fixes issue n (closed), PR 2000 + n closed unmerged and names issue n (open); issue 31's newest comment is the Maintainer's own.
const DAY = 86_400_000;
const GITHUB = `const repos = [{ repo: "acme/api", fixes: true, triage: "new+backlog", features: true, fix_label: "agent-fix", triage_cap_per_author_day: 2, no_reply_days: 3, inactive_issue_days: null, protected_labels: ["wip"] }];
const ago = (d) => new Date(Date.now() - d * ${DAY}).toISOString().replace(/\\.\\d{3}Z$/, "Z");
export default {
  tools: { github: {
    github_maintained_repos: () => ({ set: repos, repos, defaults: {} }),
    github_label_events: (a) => {
      if (a.number === 15) throw new Error("GitHub 502");
      if (a.number === 13) return { repo: a.repo, number: a.number, events: [], unreadable: "#13's timeline is longer than 1000 events" };
      const labels = a.label ? [a.label] : ["agent-fix", "agent-build", "needs-decision"];
      return { repo: a.repo, number: a.number, events: labels.map((label) => ({ label, action: "labeled", trusted: a.number % 2 === 1 })) };
    },
    github_decision_comment: (a) => ({ trusted: a.comment % 2 === 0 }),
    github_issue_fixes: (a) => ({ repo: a.repo, number: a.number, state: "open", labels: ["agent-fix"], updated_at: ago(1), last: a.number === 31 ? { ours: true, marker: "real", at: ago(1) } : null, ...(a.prs ? { open_prs: a.number >= 100 ? [500] : [] } : {}) }),
    github_pr_fixes: (a) => ({ repo: a.repo, number: a.number, merged: a.number < 2000, merge_sha: a.number < 2000 ? "c".repeat(40) : null, into_default: true, fixes: a.number > 1000 ? [{ number: a.number % 1000, state: a.number < 2000 ? "closed" : "open" }] : [] }),
    github_maintained_issues: () => ({ repo: "acme/api", complete: true, issues: [
      { number: 21, author: "ann", member: false, labels: [], created_at: ago(2), updated_at: ago(1) },
      { number: 23, author: "bo", member: true, labels: ["agent-fix"], created_at: ago(2), updated_at: ago(1) },
      { number: 25, author: "cy", member: false, labels: ["needs-decision"], created_at: ago(9), updated_at: ago(1) },
      { number: 31, author: "di", member: false, labels: ["agent-fix"], created_at: ago(9), updated_at: ago(1) },
      { number: 40, author: "ed", member: false, labels: ["question"], created_at: ago(30), updated_at: "2026-11-01T00:00:00Z" },
      { number: 42, author: "fa", member: false, labels: ["wip"], created_at: ago(30), updated_at: "2026-11-01T00:00:00Z" },
    ] }),
    github_issue_verdict: () => ({ requests: [] }),
  } },
  hooks: { validate: () => ({ ok: true }) },
};`;

/** `github`: the github stand-in's source (default GITHUB above); the evals' replay passes one answering from recorded traffic. */
export async function maintainerWorld(github = GITHUB): Promise<HostWorld> {
  const dir = mkdtempSync(join(tmpdir(), "ahq-maintainer-"));
  cpSync(here, join(dir, "maintainer"), { recursive: true, filter: (p) => !p.includes("/test") });
  const stub = (name: string, manifest: string, extra: (d: string) => void = () => undefined) => {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${manifest}\n`);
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
      read: [github_maintained_repos, github_maintained_issues, github_label_events, github_decision_comment, github_issue_fixes, github_pr_fixes, github_issue_read, github_search_issues, github_product_issue_status, github_issue_list, github_repo_tree, github_repo_file, github_wait]
      write: []
      destructive: [github_product_issue, github_issue_comment, github_issue_label, github_issue_state, github_issue_verdict, github_release_graduate]
      review: { github_issue_label: none, github_issue_state: none, github_issue_comment: none, github_issue_verdict: none, github_product_issue: none, github_release_graduate: none }
    sends:
      github_product_issue: { none: "a stand-in write that sends nothing" }
      github_issue_comment: { none: "a stand-in write that sends nothing" }
      github_issue_label: { none: "a stand-in write that sends nothing" }
      github_issue_state: { none: "a stand-in write that sends nothing" }
      github_issue_verdict: { none: "a stand-in write that sends nothing" }
      github_release_graduate: { none: "a stand-in write that sends nothing" }
worker: { entry: src/main.ts }`,
    (d) => writeFileSync(join(d, "src", "main.ts"), github),
  );
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000 });
  if (h.host.registry.refused.size || !h.host.registry.modules.has("maintainer")) throw new Error(`maintainer did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  return h;
}

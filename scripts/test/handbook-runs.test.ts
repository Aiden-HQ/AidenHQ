// A handbook per kind of run: a section tagged `<!-- runs: … -->` stays out of the other runs' handbooks (scripts/handbook.ts forRun).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { forRun, handbookParts, publishHandbooks, RUNS } from "../handbook.ts";

const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (f: string) => readFileSync(join(product, f), "utf8");

test("the chief of staff's chat and brief sections stay out of a heartbeat, the heartbeat's out of a chat", () => {
  const book = ["modules/chief-of-staff/agents/chief-of-staff/AGENTS.md", "modules/chief-of-staff/prompts/replying.md", "modules/chief-of-staff/prompts/heartbeat.md"].map(read).join("\n\n");
  const heading = (t: string, h: string) => t.includes(`\n## ${h}\n`);
  const task = forRun(book, "task"), routine = forRun(book, "routine"), heartbeat = forRun(book, "heartbeat"), all = forRun(book);
  assert.ok(heading(task, "Chat with the owner") && heading(task, "Delegating") && heading(task, "Replying") && !heading(task, "Heartbeats") && !heading(task, "Daily brief"));
  assert.ok(heading(routine, "Daily brief") && heading(routine, "Replying") && !heading(routine, "Heartbeats"));
  assert.ok(heading(heartbeat, "Heartbeats") && heading(heartbeat, "Security rules (non-negotiable)") && !heading(heartbeat, "Chat with the owner") && !heading(heartbeat, "Daily brief") && !heading(heartbeat, "Replying"));
  assert.ok(heading(all, "Heartbeats") && heading(all, "Daily brief"));
  assert.ok(![task, routine, heartbeat, all].some((t) => t.includes("<!-- runs:")), "the tag never reaches an agent");
});

// A host-only step (host Docker, sudo, a root unit) is a gap in automation: it is reported as a product defect, with the
// open issues searched first, never filed as a task for the owner or another agent. The rule lives once, in the shared
// approvals section every crew agent's handbook carries; asking.md links to it for the chief of staff, and security-watch
// points a host step there instead of handing it to the owner. Those sentences that assigned the step are gone.
test("the host-only-step rule lives once in the shared approvals section, and the manual-step wording is gone from the others", () => {
  const approvals = read("scripts/prompts/approvals.md");
  const asking = read("modules/chief-of-staff/prompts/asking.md");
  const watch = read("modules/security/agents/security-watch/AGENTS.md");
  assert.match(approvals, /A step only AidenHQ's host can run/);
  assert.match(approvals, /\(host Docker, `sudo`, a root unit\) is a gap in automation/);
  assert.match(approvals, /search\s+the open issues first/, "a recurring gap attaches to the issue already there");
  assert.match(approvals, /Never file a task\s+for another agent or for the/);
  assert.match(approvals, /Fleet issues/, "the route for an agent with no GitHub write tool");
  // With no Fleet Steward and no "Fleet issues" task (an install without that optional module), the same shared rule names a
  // reachable route: the chief of staff files it, or a chief of staff with no GitHub write tool reports it in its result.
  assert.match(approvals, /With neither a Fleet Steward nor a "Fleet issues" task[^.]*chief of staff[^.]*files it on the\s+product repo/);
  assert.match(approvals, /a chief of staff with no GitHub write tool reports it in its own result/);
  // One source: the full rule is stated in the shared section; asking.md points to it, and security-watch names the same
  // product-issue route where it used to hand the step to the owner (never a second copy of the instructions).
  assert.match(asking, /the product defect the approvals section describes/, "asking.md links to the approvals section");
  assert.match(watch, /separate gap in\s+automation and goes to a product issue/);
  // A pending reboot is still the owner's own step (its timing is theirs); only the automation gap goes to an issue.
  assert.match(watch, /so a pending reboot is the owner's step/);
  assert.match(watch, /goes to a product issue/);
  // The reboot task has its own marker: a fix task for the same target holds `security:target:<target>`, and task_create's
  // dedupe would answer with that task, leaving the owner's reboot never filed.
  assert.match(watch, /marker `security:reboot:<target>`/);
  assert.match(watch, /never the `security:target:<target>` a fix task holds/);
  // The host-step route and the reboot exception are told apart in the same paragraph: a pending reboot stays the owner's
  // timing (their task), and only the automation gap becomes an issue, so the two never read as one instruction.
  assert.match(watch, /A\s+pending `host` reboot is the exception[^.]*\./);
  assert.match(watch, /Any other\s+step that only the host can run[^.]*\./);
  for (const [name, text] of [["asking.md", asking], ["security-watch", watch]] as const) {
    assert.doesNotMatch(text, /Never file a task for another agent/, name);
  }
  // The contradicting text is gone: a host step as the owner's command, or handed to the owner as a chore.
  assert.doesNotMatch(watch, /its step is the operator's/);
  assert.doesNotMatch(watch, /sudo apt-get update && sudo apt-get upgrade/);
  assert.doesNotMatch(watch, /hands a `host` step to the owner/);
  assert.doesNotMatch(asking, /file it as a task for the agent that can take it/);
});

// The files a kernel job's engine home gets (config/handbooks/<paperclip id>.<run>.md), written by compile before an apply restarts
// the kernel and by setup once Paperclip has each agent's id: a job admitted in the window between must not fail `no-handbook`.
test("publishHandbooks writes each crew agent's handbook per kind of run under the id it is given, and skips one it cannot build", () => {
  const dir = mkdtempSync(join(tmpdir(), "handbooks-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "agents"), { recursive: true });
  const market = JSON.parse(read("modules/marketplace.json"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: market.bundle, settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com", product_repo: "acme/aidenhq" } }));
  const cfg = compile(product, dir).paperclip;
  const out = join(dir, "config");
  publishHandbooks(cfg, { configDir: out, by: (key) => `pc-${key}`, repo: product, instanceDir: dir, fleetIssues: "WOR-0" });
  const books = readdirSync(join(out, "handbooks")).sort();
  const crew = Object.keys(cfg.agents).filter((k) => ["crew", "engineer", "session"].includes(cfg.agents[k].profile));
  assert.deepEqual(books, crew.flatMap((k) => RUNS.map((r) => `pc-${k}.${r}.md`)).sort());
  assert.ok(!books.some((f) => /^chief-of-staff\./.test(f)), "the compiled key is not a file name: jobs are admitted by Paperclip id");
  assert.equal(readFileSync(join(out, "handbooks", "pc-chief-of-staff.task.md"), "utf8"), forRun(handbookParts(cfg, "chief-of-staff", cfg.agents["chief-of-staff"], { repo: product, instanceDir: dir, fleetIssues: "WOR-0" }).map(([, t]) => t).join(""), "task"));
  // A handbook whose section needs the Fleet issues task this run does not know is skipped, not written half-built; setup, which
  // has the identifier, writes it.
  rmSync(join(out, "handbooks"), { recursive: true, force: true });
  publishHandbooks(cfg, { configDir: out, by: (key) => `pc-${key}`, repo: product, instanceDir: dir });
  assert.equal(existsSync(join(out, "handbooks", "pc-chief-of-staff.task.md")), false);
});

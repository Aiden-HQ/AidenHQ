// A handbook per kind of run: a section tagged `<!-- runs: … -->` stays out of the other runs' handbooks (scripts/handbook.ts forRun).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { section } from "../prompts.ts";
import { forRun, handbookParts, publishHandbooks, RUNS } from "../handbook.ts";

const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (f: string) => readFileSync(join(product, f), "utf8");

test("the chief of staff's chat section stays out of a heartbeat, the heartbeat's out of a chat", () => {
  const book = ["modules/chief-of-staff/agents/chief-of-staff/AGENTS.md", "modules/chief-of-staff/prompts/replying.md", "modules/chief-of-staff/prompts/heartbeat.md"].map(read).join("\n\n");
  const heading = (t: string, h: string) => t.includes(`\n## ${h}\n`);
  const task = forRun(book, "task"), routine = forRun(book, "routine"), heartbeat = forRun(book, "heartbeat"), all = forRun(book);
  assert.ok(heading(task, "Chat with the owner") && heading(task, "Delegating") && heading(task, "Replying") && !heading(task, "Heartbeats"));
  assert.ok(heading(routine, "Replying") && !heading(routine, "Heartbeats"));
  assert.ok(heading(heartbeat, "Heartbeats") && heading(heartbeat, "Security rules (non-negotiable)") && !heading(heartbeat, "Chat with the owner") && !heading(heartbeat, "Replying"));
  assert.ok(heading(all, "Heartbeats"));
  assert.ok(![task, routine, heartbeat, all].some((t) => t.includes("<!-- runs:")), "the tag never reaches an agent");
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
  // The Approvals section names the Fleet issues log by the identifier the grants table records, so an agent comments on that
  // task and not another carrying the title.
  const written = (f: string) => readFileSync(join(out, "handbooks", f), "utf8");
  assert.match(written("pc-assistant.task.md"), /Fleet issues[\s\S]*?log is `WOR-0`/, "the grants identifier is named");
  // Without one (no heartbeat agents, so no log) the section still reads: no throw, no empty slot, no raw token.
  rmSync(join(out, "handbooks"), { recursive: true, force: true });
  publishHandbooks(cfg, { configDir: out, by: (key) => `pc-${key}`, repo: product, instanceDir: dir });
  const approvalsOf = (book: string) => /## Approvals\n([\s\S]*?)(?=\n## )/.exec(book)?.[1] ?? "";
  const approvals = approvalsOf(written("pc-assistant.task.md"));
  assert.ok(approvals, "the Approvals section is in the handbook");
  assert.ok(!approvals.includes("{{"), "no raw placeholder is left");
  // No identifier: the section is the template with the placeholder and its note removed, so no raw token or empty slot is left.
  const template = section("approvals").replace("{{fleet_issues}}", "");
  assert.equal(approvals.trim(), template.slice(template.indexOf("Approvals are")).trim(), "the section is the template, with no identifier and no note");
  // A handbook whose section needs the Fleet issues task this run does not know is skipped, not written half-built; setup, which
  // has the identifier, writes it.
  rmSync(join(out, "handbooks"), { recursive: true, force: true });
  publishHandbooks(cfg, { configDir: out, by: (key) => `pc-${key}`, repo: product, instanceDir: dir });
  assert.equal(existsSync(join(out, "handbooks", "pc-chief-of-staff.task.md")), false);
});

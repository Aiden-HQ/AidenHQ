// One effective skill list per agent: (skills ∪ overrides.agents.<k>.skills.add) − remove, nothing implicit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile, READING_MAX } from "../modules.ts";
import { BUNDLE } from "./bundle.ts";

const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const PRIMER_DOCS = ["primer_create_document", "primer_add_version", "primer_reply_to_thread", "primer_get_doc", "primer_list_versions", "primer_get_comments", "primer_list_suggestions", "primer_withdraw_suggestion", "primer_apply_ops"];
const settings = { timezone: "UTC", owner_name: "Sam", owner_email: "o@example.com", product_repo: "acme/aidenhq" };

/** An instance with the local module `acme` (agent review-chaser, its `skills`) and its own skill acme.nudge (`skillMeta` frontmatter). */
function instance({ skills, overrides, skillMeta = "", skillBody = "Nudge kindly.\n" }: { skills?: string[]; overrides?: object; skillMeta?: string; skillBody?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "skills-"));
  const write = (p: string, t: string) => (mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), t));
  write("instance.yaml", YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, "github"], settings, ...(overrides ? { overrides } : {}) }));
  const def = { name: "Review Chaser", description: "Chases pull requests waiting on review.", reports_to: "chief-of-staff", model: "~deepseek/deepseek-flash-latest", connections: { primer: PRIMER_DOCS, github: "read" }, ...(skills ? { skills } : {}) };
  write("modules/acme/module.yaml", YAML.stringify({ name: "acme", description: "Chases reviews.", agents: { "review-chaser": def } }));
  write("modules/acme/agents/review-chaser/AGENTS.md", "# Review Chaser\n\nYou chase reviews.\n");
  write("modules/acme/skills/nudge/SKILL.md", `---\nname: nudge\ndescription: How to nudge a reviewer.\n${skillMeta}---\n\n${skillBody}`);
  return dir;
}
const skillsOf = (dir: string, key: string) => compile(product, dir).paperclip.agents[key].skills ?? [];

test("an agent gets exactly its effective list", () => {
  // Its own module's skill and a grant on primer's connection give nothing: only what it lists.
  assert.deepEqual(skillsOf(instance(), "review-chaser"), []);
  assert.deepEqual(skillsOf(instance({ skills: ["acme.nudge", "primer.primer-docs"] }), "review-chaser"), ["acme.nudge", "primer.primer-docs"]);
  // An override adds to a local agent and removes from a product agent, through the one shape.
  const over = instance({ overrides: { agents: { "review-chaser": { skills: { add: ["acme.nudge"] } }, "chief-of-staff": { skills: { remove: ["tasks.delegate-work", "chief-of-staff.library", "chief-of-staff.connect-something", "chief-of-staff.daily-brief", "tasks.look-first", "tasks.owner-triage"] } } } } });
  assert.deepEqual(skillsOf(over, "review-chaser"), ["acme.nudge"]);
  assert.deepEqual(skillsOf(over, "chief-of-staff"), []);
  // A skill of an available module that isn't enabled (maintainer isn't in the bundle) is dropped; an unknown id fails.
  assert.deepEqual(skillsOf(instance({ skills: ["acme.nudge", "maintainer.report-product-bug"] }), "review-chaser"), ["acme.nudge"]);
  assert.throws(() => compile(product, instance({ skills: ["acme.nope"] })), /agents\.review-chaser\.skills: unknown skill acme\.nope/);
  assert.throws(() => compile(product, instance({ overrides: { agents: { "chief-of-staff": { skills: { add: ["nowhere.x"] } } } } })), /agents\.chief-of-staff\.skills: unknown skill nowhere\.x/);
  assert.throws(() => compile(product, instance({ overrides: { agents: { "chief-of-staff": { skills: ["tasks.delegate-work"] } } } })), /overrides\.agents\.chief-of-staff\.skills: \{ add\?: \[ids\], remove\?: \[ids\] \}/);
});

test("overrides.all.skills.add gives a skill to every agent, and a per-agent remove still wins", () => {
  const all = (extra: object = {}) => instance({ overrides: { all: { skills: { add: ["acme.nudge"] } }, ...extra } });
  const agents = compile(product, all()).paperclip.agents;
  const keys = Object.keys(agents);
  assert.ok(keys.length > 5);
  for (const k of keys) assert.ok(agents[k].skills.includes("acme.nudge"), `${k} gets acme.nudge`);
  const removed = compile(product, all({ agents: { "chief-of-staff": { skills: { remove: ["acme.nudge"] } } } })).paperclip;
  assert.ok(!removed.agents["chief-of-staff"].skills.includes("acme.nudge"));
  assert.ok(removed.agents["review-chaser"].skills.includes("acme.nudge"));
  assert.deepEqual(removed.all_skills, ["acme.nudge"]);
  // A saved skill of a module that is off stays on the list the board shows, so it can be removed.
  assert.deepEqual(compile(product, instance({ overrides: { all: { skills: { add: ["acme.nudge", "maintainer.report-product-bug"] } } } })).paperclip.all_skills, ["acme.nudge", "maintainer.report-product-bug"]);
  // A skill calling connection tools fails compile naming it, unless every agent holds them.
  assert.throws(() => compile(product, instance({ skillMeta: "tools: [ primer.primer_add_collaborator ]\n", overrides: { all: { skills: { add: ["acme.nudge"] } } } })), /skill acme\.nudge calls primer\.primer_add_collaborator.*every-agent list/);
  assert.throws(() => compile(product, instance({ overrides: { all: { skills: { add: ["nowhere.x"] } } } })), /overrides\.all\.skills\.add: unknown skill nowhere\.x/);
});

test("a retired skill in a saved override is dropped with a warning, not an upgrade failure", () => {
  // A release removed chief-of-staff.ideas: an owner who opted out of it (or added it) keeps compiling.
  const removed = instance({ overrides: { agents: { "chief-of-staff": { skills: { remove: ["chief-of-staff.ideas"] } } } } });
  assert.deepEqual(compile(product, removed).paperclip.agents["chief-of-staff"].skills, ["chief-of-staff.connect-something", "chief-of-staff.daily-brief", "chief-of-staff.library", "tasks.delegate-work", "tasks.look-first", "tasks.owner-triage"]);
  assert.match(compile(product, removed).warnings.join("\n"), /overrides\.agents\.chief-of-staff\.skills\.remove: chief-of-staff\.ideas was retired/);
  // Adding it is the same: a no-op now that it is gone.
  const added = instance({ overrides: { agents: { "chief-of-staff": { skills: { add: ["chief-of-staff.ideas"] } } } } });
  assert.deepEqual(compile(product, added).paperclip.agents["chief-of-staff"].skills, ["chief-of-staff.connect-something", "chief-of-staff.daily-brief", "chief-of-staff.library", "tasks.delegate-work", "tasks.look-first", "tasks.owner-triage"]);
  assert.match(compile(product, added).warnings.join("\n"), /chief-of-staff\.ideas was retired/);
  // A skill no release ever had is still an error, in the override and in the agent's own list.
  assert.throws(() => compile(product, instance({ overrides: { agents: { "chief-of-staff": { skills: { remove: ["chief-of-staff.nope"] } } } } })), /unknown skill chief-of-staff\.nope/);
});

test("when on a skill fails compile", () => {
  assert.throws(() => compile(product, instance({ skillMeta: "when: { fields: { name: Review Chaser } }\n" })), /module acme: skill nudge: unknown frontmatter when/);
});

test("a skill's tools must be granted to every agent that lists it", () => {
  const meta = "tools: [ primer.primer_add_collaborator ]\n";
  // a destructive tool is reached only by a grant naming it: listing the skill without a grant naming it fails compile.
  assert.throws(() => compile(product, instance({ skills: ["acme.nudge"], skillMeta: meta })), /agent review-chaser: skill acme\.nudge calls primer\.primer_add_collaborator, which the agent is not granted/);
  assert.deepEqual(skillsOf(instance({ skillMeta: meta }), "review-chaser"), []);
});

test("a local skill longer than agents can read whole is named in the compile's warnings (an official one fails compile: official-modules.test.ts)", () => {
  const warned = (body: string) => compile(product, instance({ skillBody: body })).warnings.filter((w: string) => w.startsWith("acme.nudge"));
  assert.deepEqual(warned("Nudge kindly.\n"), []);
  assert.match(warned("x".repeat(READING_MAX + 1)).join("\n"), /acme\.nudge \(nudge\/SKILL\.md\): \d+ characters; required reading stays under 10000 .*references\/<name>\.md/);
});

// Recipes (module.yaml `kind: recipe`): one routine on an existing agent, no agents or services of its own, and the tools its
// run calls (`uses`) checked against what that agent holds and written into its grants entry for the kernel's admission.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile, grantEntry } from "../modules.ts";

const mods = join(dirname(fileURLToPath(import.meta.url)), "fixtures/mods");

/** The fixture product plus one official module `digest` with this manifest. */
function product(def: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "product-"));
  cpSync(mods, dir, { recursive: true });
  mkdirSync(join(dir, "modules", "digest"));
  writeFileSync(join(dir, "modules", "digest", "module.yaml"), YAML.stringify({ name: "digest", description: "A digest", ...def }));
  const file = join(dir, "modules", "marketplace.json");
  const m = JSON.parse(readFileSync(file, "utf8"));
  m.plugins.push({ name: "digest", source: "./digest" });
  writeFileSync(file, JSON.stringify(m));
  return dir;
}
function instance(settings: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["core", "digest"], settings: { timezone: "UTC", owner_name: "Sam", owner_email: "me@example.com", ...settings } }));
  mkdirSync(join(dir, "agents"));
  return dir;
}
const recipe = (extra: Record<string, unknown> = {}) => ({
  kind: "recipe", requires: ["core"], needs: ["core"], uses: { tasks: "read" }, group: "start-your-day", sample: "3 tasks need you today.",
  routines: { digest: { title: "Digest", agent: "boss", description: "Read the tasks; send one message.", schedules: [{ schedule: "every weekday at 8:00", label: "d" }] } },
  ...extra,
});

test("a recipe compiles to one routine with its run's tools, carried into its agent's grants entry and the catalog", () => {
  const out = compile(product(recipe()), instance());
  const r = out.paperclip.routines.digest;
  assert.deepEqual(r.tools, { tasks: ["t"] }, "read: the agent's own read tools there");
  // Web search is the recipe's to declare: none without web_search: true, and its grants entry carries it when declared.
  assert.equal(grantEntry("boss", out.paperclip.agents.boss, out.paperclip.routines).routines?.digest?.web, undefined);
  const web = compile(product(recipe({ web_search: true })), instance()).paperclip;
  assert.equal(grantEntry("boss", web.agents.boss, web.routines).routines?.digest?.web, true);
  // Its English schedule compiles to the cron trigger Paperclip's setup creates, in the instance's timezone.
  assert.deepEqual(r.schedules, [{ cron: "0 8 * * 1-5", timezone: "UTC", label: "d" }]);
  assert.equal(r.uses, undefined);
  // No model of its own: its grants entry still carries its tools, so the kernel scopes its runs.
  assert.deepEqual(grantEntry("boss", out.paperclip.agents.boss, out.paperclip.routines).routines?.digest, { tools: { tasks: ["t"] } });
  const row = out.catalog.find((m: { name: string }) => m.name === "digest");
  assert.deepEqual([row.kind, row.needs, row.group, row.sample], ["recipe", ["core"], "start-your-day", "3 tasks need you today."]);
});

test("a recipe that brings its own agent, names a tool its agent lacks, or has no sample (official) fails compile", () => {
  assert.throws(() => compile(product(recipe({ agents: { x: {} } })), instance()), /a recipe has no agents of its own/);
  assert.throws(() => compile(product(recipe({ uses: { tasks: ["t2"] } })), instance()), /uses tasks\.t2, which boss doesn't hold/);
  assert.throws(() => compile(product(recipe({ sample: undefined })), instance()), /official recipe shows a sample/);
  assert.throws(() => compile(product(recipe({ uses: { mail: "read" } })), instance()), /boss holds no mail tools/);
  // A recipe on events declares the one tool its run reads them with.
  assert.throws(() => compile(product(recipe({ routines: { digest: { title: "Digest", agent: "boss", description: "x", event: { connection: "tasks", resource: "r" } } } })), instance()), /a recipe on events lists paperclip_tasks: \[routine_events\]/);
  // An optional connection the agent doesn't hold is dropped.
  assert.deepEqual(compile(product(recipe({ uses: { tasks: "read", "mail?": "read" } })), instance()).paperclip.routines.digest.tools, { tasks: ["t"] });
});

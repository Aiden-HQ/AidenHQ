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
import { authorityDiff } from "../compiler/authority.ts";
import { BUNDLE } from "./bundle.ts";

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
  // An optional connection the agent doesn't hold is dropped.
  assert.deepEqual(compile(product(recipe({ uses: { tasks: "read", "mail?": "read" } })), instance()).paperclip.routines.digest.tools, { tasks: ["t"] });
});

// A recipe's event read: the official Inbox Zero (Gmail `message` events on its schedule), and local copies that break one rule each.
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const inboxZero = YAML.parse(readFileSync(join(root, "modules/inbox-zero/module.yaml"), "utf8"));
function withInboxZero(change: (d: any) => void = () => {}, official = false) {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  const local = structuredClone(inboxZero);
  change(local);
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: [...BUNDLE, "google", ...(official ? ["inbox-zero"] : [])], settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "o@x", product_repo: "acme/aidenhq" } }));
  if (!official) { mkdirSync(join(dir, "modules", "my-inbox"), { recursive: true }); writeFileSync(join(dir, "modules", "my-inbox", "module.yaml"), YAML.stringify({ ...local, name: "my-inbox" })); }
  return dir;
}

test("Inbox Zero reads Gmail messages on its schedule: its run gets routine_events, the plan line says so", () => {
  const out = compile(root, withInboxZero(undefined, true));
  const r = out.paperclip.routines["inbox-zero"];
  assert.equal(r.event.connection, "google_workspace");
  assert.ok(r.schedules.length && !r.live, "read on its schedule, never live");
  assert.ok(r.tools.paperclip_tasks.includes("routine_events") && r.tools.google_workspace.includes("gmail_read_thread"));
  const lines = authorityDiff("inbox-zero", undefined, inboxZero, true).changes.map((c) => c.what);
  assert.ok(lines.includes("its run reads new google_workspace message events, a first install starting from the oldest the log kept, since its last run"), lines.join("\n"));
  // On an installed recipe, a new selector is the owner's.
  const { event, ...bare } = inboxZero.routines["inbox-zero"];
  const was = { ...inboxZero, routines: { "inbox-zero": bare } };
  assert.ok(authorityDiff("inbox-zero", was, inboxZero, true).changes.some((c) => c.owner && /reads new google_workspace/.test(c.what)));
});

test("a settings-driven resource that widens is an owner line on an installed recipe, even with `event:` untouched", () => {
  // The selector names a setting's list; a new version's default carries a second mailbox, so the compiled resource grows.
  const sel = (d: string[]) => ({ ...inboxZero, settings: { ...inboxZero.settings, mailboxes: { title: "Mailboxes", type: "array", default: d } }, routines: { "inbox-zero": { ...inboxZero.routines["inbox-zero"], event: { connection: "google_workspace", resource: { setting: "mailboxes" }, kind: "message" } } } });
  const one = sel(["a@x"]), two = sel(["a@x", "b@x"]);
  const lines = authorityDiff("inbox-zero", one, two, false).changes.filter((c) => c.owner).map((c) => c.what);
  assert.ok(lines.some((l) => /reads new google_workspace message events of the resources mailboxes names \(a@x, b@x\)/.test(l)), lines.join("\n"));
  // A switch to another setting (even one with the same default) is a change: the declaration is kept, not only its values.
  const ref = (d: string[]) => { const x = sel(d); return { ...x, routines: { "inbox-zero": { ...x.routines["inbox-zero"], event: { connection: "google_workspace", resource: { setting: "other" }, kind: "message" } } } }; };
  assert.ok(authorityDiff("inbox-zero", one, ref(["a@x"]), false).changes.some((c) => c.owner && /resources other names/.test(c.what)));
  // A setting with no default (the instance supplies it) is not resolved to [] and lost; its declaration compares.
  const blank = (setting: string) => ({ ...inboxZero, routines: { "inbox-zero": { ...inboxZero.routines["inbox-zero"], event: { connection: "google_workspace", resource: { setting }, kind: "message" } } } });
  assert.ok(authorityDiff("inbox-zero", blank("mailboxes"), blank("other"), false).changes.some((c) => c.owner && /resources other names/.test(c.what)));
});

test("a recipe's event read stays inside its needs and its uses, and on its schedule", () => {
  compile(root, withInboxZero());
  const refuses = (change: (d: any) => void, re: RegExp) => assert.throws(() => compile(root, withInboxZero(change)), re);
  refuses((d) => { d.needs = []; }, /reads a connection of a module in its needs/);
  refuses((d) => { d.routines["inbox-zero"].event.connection = "tasks"; }, /reads a connection of a module in its needs/);
  refuses((d) => { d.routines["inbox-zero"].wake = "live"; }, /read on its schedule/);
  refuses((d) => { d.routines["inbox-zero"].after_connect = "google_workspace"; }, /read on its schedule/);
  refuses((d) => { delete d.routines["inbox-zero"].schedules; }, /read on its schedule/);
  refuses((d) => { d.uses.google_workspace = ["gmail_search"]; }, /its uses lists one of gmail_read_thread/);
  refuses((d) => { d.uses.paperclip_tasks.push("routine_events"); }, /leave paperclip_tasks: read and routine_events out of uses/);
});

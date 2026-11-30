// The Library's install (settings-change.ts libraryPlan / install): the plan is a real compile of the instance with the
// install written in, listing a recipe's declared tools as its run gets them; the owner's install is refused (409) when what
// it would install moved since his dialog read the plan, and otherwise written on that base and filed as his own save.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile } from "../../scripts/modules.ts";
import { imageChanges } from "../../scripts/compiler/authority.ts";
import { createSettingsChanges } from "../src/settings-change.ts";

const mods = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/test/fixtures/mods");
const TASK = "00000000-0000-4000-8000-0000000000aa";

function setup() {
  const product = mkdtempSync(join(tmpdir(), "product-"));
  cpSync(mods, product, { recursive: true });
  const recipe = { name: "digest", description: "A digest", kind: "recipe", requires: ["core"], needs: ["core"], uses: { tasks: "read" }, web_search: true, group: "start-your-day", sample: "3 tasks need you.",
    settings: { digest_project: { title: "Project", required: true, pattern: "^[A-Z]{2,10}$" }, digest_days: { title: "Days", required: true, min: 1, whole: true } },
    routines: { digest: { title: "Digest", agent: "boss", description: "Read the tasks; send one message.", schedules: [{ schedule: "every weekday at 8:00", label: "d" }] } } };
  mkdirSync(join(product, "modules/digest"));
  // Each setting carries the comment above it (its help on the board).
  writeFileSync(join(product, "modules/digest/module.yaml"), YAML.stringify(recipe).replace(/^  (digest_\w+):/gm, "  # The $1.\n  $1:"));
  const m = JSON.parse(readFileSync(join(product, "modules/marketplace.json"), "utf8"));
  m.plugins.push({ name: "digest", source: "./digest" });
  writeFileSync(join(product, "modules/marketplace.json"), JSON.stringify(m));
  const inst = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["core"], settings: { timezone: "UTC", owner_name: "Sam", owner_email: "me@example.com" } }));
  mkdirSync(join(inst, "agents"));
  // The live config, as this host compiled it before the install.
  const config = mkdtempSync(join(tmpdir(), "config-"));
  const live = compile(product, inst);
  writeFileSync(join(config, "paperclip.yaml"), YAML.stringify(live.paperclip));
  writeFileSync(join(config, "modules.json"), JSON.stringify(live.catalog));
  const written: { files: Record<string, string | null> }[] = [], filed: unknown[] = [];
  const sc = createSettingsChanges({
    product, configDir: config, instanceRepo: () => "local/acme-instance",
    main: async () => ({ base: "b".repeat(40), texts: new Map() }), tree: async (_b, to) => cpSync(inst, to, { recursive: true }),
    task: async (id) => ({ id, identifier: "WOR-1", createdByUserId: "owner", labels: [{ name: "settings-change" }], status: "todo" }), owner: async () => "owner", filed: () => false,
    write: async (w) => (written.push(w as never), { sha: "c".repeat(40) }),
    file: async (args, task, requester, owner) => (filed.push({ args, task, owner }), { id: "k-1", tier: 2, state: "approved" }),
    credentialAccount: async () => "acct-1",
  });
  return { sc, product, inst, written, filed };
}

test("a recipe's plan lists exactly its declared tools; a moved plan is 409; the install is the owner's own save", async () => {
  const { sc, inst, written, filed } = setup();
  // Required settings first; a value is checked against its declaration as a board save is, before anything is planned.
  assert.equal(((await sc.libraryPlan("digest")) as any).needsSettings, true);
  await assert.rejects(sc.libraryPlan("digest", { digest_project: "not upper", digest_days: 2 }), /must match/);
  await assert.rejects(sc.libraryPlan("digest", { digest_project: "WOR", digest_days: "2" }), /digest_days must be/);
  const asked = ((await sc.libraryPlan("digest")) as any).settingsNeeded.map((x: any) => [x.key, x.type]);
  assert.deepEqual(asked, [["digest_project", "text"], ["digest_days", "number"]]);
  const settings = { digest_project: "WOR", digest_days: 2 };
  const plan = (await sc.libraryPlan("digest", settings)) as any;
  assert.ok(plan.authority.lines.some((l: any) => l.text === "Boss searches the public web" || /searches the public web$/.test(l.text)), "web search is disclosed");
  assert.deepEqual(plan.authority.routines.map((r: any) => [r.key, r.agent, r.tools, r.schedule]), [["digest", "boss", { tasks: ["t"] }, "0 8 * * 1-5"]]);
  assert.ok(plan.authority.lines.some((l: any) => l.class === "notable" && /reads tasks: t$/.test(l.text)), JSON.stringify(plan.authority.lines));
  assert.ok(!plan.authority.lines.some((l: any) => /every tool/.test(l.text)), "a recipe never runs with its agent's whole grant");
  assert.deepEqual(plan.tuple.path, "modules/digest");

  // A digest that is not this plan's (what the dialog read has since moved): refused, nothing written.
  await assert.rejects(sc.install(TASK, { entry: "digest", digest: "0".repeat(64), settings }, { board: "session" }), (e: any) => e.status === 409);
  assert.equal(written.length, 0);

  const out = await sc.install(TASK, { entry: "digest", digest: plan.digest, settings }, { board: "session" });
  assert.equal(out.record, "k-1");
  assert.deepEqual(YAML.parse(written[0]!.files["instance.yaml"]!).modules, ["core", "digest"]);
  assert.deepEqual((filed[0] as any).owner, { account: "acct-1", via: "save" });
  assert.ok(readFileSync(join(inst, "instance.yaml"), "utf8").includes("core"));
});

test("a required setting instance.yaml already sets is not asked again", async () => {
  const { sc, inst } = setup();
  const y = YAML.parse(readFileSync(join(inst, "instance.yaml"), "utf8"));
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ ...y, settings: { ...y.settings, digest_project: "WOR" } }));
  const asked = (await sc.libraryPlan("digest")) as any;
  assert.deepEqual([asked.needsSettings, asked.settingsNeeded.map((x: any) => x.key)], [true, ["digest_days"]]);
  const plan = (await sc.libraryPlan("digest", { digest_days: 2 })) as any;
  assert.deepEqual([plan.needsSettings, plan.settingsNeeded.map((x: any) => x.key)], [undefined, ["digest_days"]]);
});

test("a marketplace module's services: the plan names each image digest the box built, the install saves it, and another build needs a fresh save", async () => {
  process.env.AIDENHQ_SOURCES_DIR = mkdtempSync(join(tmpdir(), "sources-"));
  // A marketplace holding `notes`, whose service builds from its own folder.
  const mkt = mkdtempSync(join(tmpdir(), "mkt-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", mkt, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();
  mkdirSync(join(mkt, "notes/web"), { recursive: true });
  writeFileSync(join(mkt, "notes/module.yaml"), YAML.stringify({ name: "notes", description: "Notes", services: { run: { web: { build: "./web", port: 8080 } } } }));
  writeFileSync(join(mkt, "notes/web/Dockerfile"), `FROM node:24.22.3-bookworm-slim@sha256:${"d".repeat(64)}\nCOPY . /app\n`);
  writeFileSync(join(mkt, "marketplace.json"), JSON.stringify({ name: "acme", plugins: [{ name: "notes", source: "./notes" }] }));
  git("init", "-q"); git("add", "."); git("commit", "-qm", "notes");
  const sha = git("rev-parse", "HEAD");
  const product = mkdtempSync(join(tmpdir(), "product-"));
  cpSync(mods, product, { recursive: true });
  const inst = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["core"], marketplaces: [{ name: "acme", source: { source: "url", url: mkt }, sha }], settings: { timezone: "UTC", owner_name: "Sam", owner_email: "me@example.com" } }));
  mkdirSync(join(inst, "agents"));
  const config = mkdtempSync(join(tmpdir(), "config-"));
  const live = compile(product, inst, { browse: true });
  writeFileSync(join(config, "paperclip.yaml"), YAML.stringify(live.paperclip));
  writeFileSync(join(config, "modules.json"), JSON.stringify(live.catalog));
  // The build box, stood in: each image's digest by tag; a rebuild comes out as another image.
  let built = `sha256:${"a".repeat(64)}`;
  const written: { files: Record<string, string | null> }[] = [];
  const sc = createSettingsChanges({
    product, configDir: config, instanceRepo: () => "local/acme-instance",
    main: async () => ({ base: "b".repeat(40), texts: new Map() }), tree: async (_b, to) => cpSync(inst, to, { recursive: true }),
    task: async (id) => ({ id, identifier: "WOR-1", createdByUserId: "owner", labels: [{ name: "settings-change" }], status: "todo" }), owner: async () => "owner", filed: () => false,
    write: async (w) => (written.push(w as never), { sha: "c".repeat(40) }),
    file: async () => ({ id: "k-1", tier: 2, state: "approved" }),
    credentialAccount: async () => "acct-1",
    images: async (plan) => Object.fromEntries(plan.builds.map((b) => [b.tag, built])),
  });
  const plan = (await sc.libraryPlan("notes@acme")) as any;
  assert.equal(plan.authority.lines[0].class, "serious");
  assert.equal(plan.authority.lines[0].text, `service web: runs image ${built}, built in a build box from its commit ${sha.slice(0, 12)}`);
  // Built again before the save, it is another image: the save of what the owner read is refused (409), nothing written.
  built = `sha256:${"b".repeat(64)}`;
  await assert.rejects(sc.install(TASK, { entry: "notes@acme", digest: plan.digest }, { board: "session" }), (e: any) => e.status === 409);
  assert.equal(written.length, 0);
  const again = (await sc.libraryPlan("notes@acme")) as any;
  await sc.install(TASK, { entry: "notes@acme", digest: again.digest }, { board: "session" });
  const entry = YAML.parse(written[0]!.files["instance.yaml"]!).modules.find((m: any) => m.id === "notes@acme");
  assert.deepEqual([entry.sha, entry.images], [sha, { web: built }]);
  // The apply runs exactly that digest; saving another is the owner's line (after the reviewer), whoever files it.
  const head = YAML.parse(written[0]!.files["instance.yaml"]!);
  writeFileSync(join(inst, "instance.yaml"), written[0]!.files["instance.yaml"]!);
  assert.deepEqual(compile(product, inst).localBuilds.builds.map((b) => [b.service, b.from?.sha, b.digest]), [["notes-web", sha, built]]);
  const moved = { ...head, modules: head.modules.map((m: any) => (m.id === "notes@acme" ? { ...m, images: { web: `sha256:${"c".repeat(64)}` } } : m)) };
  assert.deepEqual(imageChanges(head, moved).flatMap((d) => d.changes), [{ what: `service web: runs image sha256:${"c".repeat(64)}, built in a build box from its commit ${sha.slice(0, 12)}`, owner: true, ownerOnly: true }]);
  // A fresh save once it is installed: the plan builds again at the commit its marketplace lists and saves the new image.
  writeFileSync(join(config, "modules.json"), JSON.stringify(compile(product, inst).catalog));
  await assert.rejects(sc.libraryPlan("notes@acme"), /already runs the images you saved/);
  built = `sha256:${"e".repeat(64)}`;
  const resave = (await sc.libraryPlan("notes@acme")) as any;
  await sc.install(TASK, { entry: "notes@acme", digest: resave.digest }, { board: "session" });
  assert.deepEqual(YAML.parse(written[1]!.files["instance.yaml"]!).modules.find((m: any) => m.id === "notes@acme").images, { web: built });
});

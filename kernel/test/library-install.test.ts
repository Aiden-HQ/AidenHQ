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
import { inputChanges } from "../../scripts/compiler/authority.ts";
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

test("a marketplace module's services: the plan names the source each builds from, the install saves it, and a new source needs a fresh save", async () => {
  process.env.AIDENHQ_SOURCES_DIR = mkdtempSync(join(tmpdir(), "sources-"));
  // A marketplace holding `notes`, whose services build from its own folders (`worker` only once a setting turns it on).
  const mkt = mkdtempSync(join(tmpdir(), "mkt-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", mkt, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();
  const manifest = { name: "notes", description: "Notes", settings: { notes_mode: { default: "cloud" } }, services: { run: { web: { build: "./web", port: 8080 }, worker: { build: "./worker", when: { notes_mode: "self-host" } } } } };
  for (const svc of ["web", "worker"]) {
    mkdirSync(join(mkt, "notes", svc), { recursive: true });
    writeFileSync(join(mkt, "notes", svc, "Dockerfile"), `FROM node:24.22.3-bookworm-slim@sha256:${"d".repeat(64)}\nCOPY . /app\n`);
  }
  writeFileSync(join(mkt, "notes/module.yaml"), YAML.stringify(manifest));
  writeFileSync(join(mkt, "marketplace.json"), JSON.stringify({ name: "acme", plugins: [{ name: "notes", source: "./notes" }] }));
  git("init", "-q"); git("add", "."); git("commit", "-qm", "notes");
  const sha = git("rev-parse", "HEAD");
  const product = mkdtempSync(join(tmpdir(), "product-"));
  cpSync(mods, product, { recursive: true });
  const inst = mkdtempSync(join(tmpdir(), "inst-"));
  const marketplaces = (at: string) => [{ name: "acme", source: { source: "url", url: mkt }, sha: at }];
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["core"], marketplaces: marketplaces(sha), settings: { timezone: "UTC", owner_name: "Sam", owner_email: "me@example.com" } }));
  mkdirSync(join(inst, "agents"));
  const config = mkdtempSync(join(tmpdir(), "config-"));
  const relive = (browse = false) => { const live = compile(product, inst, { browse }); writeFileSync(join(config, "paperclip.yaml"), YAML.stringify(live.paperclip)); writeFileSync(join(config, "modules.json"), JSON.stringify(live.catalog)); return live; };
  relive(true);
  const written: { files: Record<string, string | null> }[] = [];
  const sc = createSettingsChanges({
    product, configDir: config, instanceRepo: () => "local/acme-instance",
    main: async () => ({ base: "b".repeat(40), texts: new Map() }), tree: async (_b, to) => cpSync(inst, to, { recursive: true }),
    task: async (id) => ({ id, identifier: "WOR-1", createdByUserId: "owner", labels: [{ name: "settings-change" }], status: "todo" }), owner: async () => "owner", filed: () => false,
    write: async (w) => (written.push(w as never), { sha: "c".repeat(40) }),
    file: async () => ({ id: "k-1", tier: 2, state: "approved" }),
    credentialAccount: async () => "acct-1",
  });
  const plan = (await sc.libraryPlan("notes@acme")) as any;
  const serious = plan.authority.lines.filter((l: any) => l.class === "serious").map((l: any) => l.text);
  assert.match(serious[0], new RegExp(`^service web: builds and runs source [0-9a-f]{12} from its commit ${sha.slice(0, 12)}, in a build box$`));
  assert.match(serious[1], /^service worker: builds and runs source/, "a service a setting turns on later is saved too");
  await sc.install(TASK, { entry: "notes@acme", digest: plan.digest }, { board: "session" });
  const head = YAML.parse(written[0]!.files["instance.yaml"]!);
  const entry = head.modules.find((m: any) => m.id === "notes@acme");
  assert.deepEqual([entry.sha, Object.keys(entry.inputs)], [sha, ["web", "worker"]]);
  writeFileSync(join(inst, "instance.yaml"), written[0]!.files["instance.yaml"]!);
  // The importer's compile builds exactly the saved source in the box (any builder); turning the mode on needs no new save.
  assert.deepEqual(relive().localBuilds.builds.map((b) => [b.service, b.from?.sha, b.hash]), [["notes-web", sha, entry.inputs.web]]);
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ ...head, settings: { ...head.settings, notes_mode: "self-host" } }));
  assert.deepEqual(compile(product, inst).localBuilds.builds.map((b) => b.service), ["notes-web", "notes-worker"]);
  writeFileSync(join(inst, "instance.yaml"), written[0]!.files["instance.yaml"]!);
  // Another saved source is the owner's line (after the reviewer), whoever files it.
  const moved = { ...head, modules: head.modules.map((m: any) => (m.id === "notes@acme" ? { ...m, inputs: { ...m.inputs, web: "c".repeat(64) } } : m)) };
  assert.deepEqual(inputChanges(head, moved).flatMap((d) => d.changes), [{ what: `service web: builds and runs source cccccccccccc from its commit ${sha.slice(0, 12)}, in a build box`, owner: true, ownerOnly: true }]);
  // Nothing new listed: no update. A new version, with a new requires: the update shows the new source and what it turns on.
  await assert.rejects(sc.libraryPlan("notes@acme"), /already runs the source its marketplace lists/);
  writeFileSync(join(mkt, "notes/web/server.ts"), "console.log('v2')\n");
  writeFileSync(join(mkt, "notes/module.yaml"), YAML.stringify({ ...manifest, requires: ["b"] }));
  git("add", "."); git("commit", "-qm", "v2");
  const v2 = git("rev-parse", "HEAD");
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ ...head, marketplaces: marketplaces(v2) }));
  relive();
  const update = (await sc.libraryPlan("notes@acme")) as any;
  assert.ok(update.authority.lines.some((l: any) => l.text === "Also turns on b" && l.class === "serious"), JSON.stringify(update.authority.lines));
  assert.ok(update.authority.lines.some((l: any) => new RegExp(`^service web: builds and runs source [0-9a-f]{12} from its commit ${v2.slice(0, 12)}`).test(l.text)));
  await sc.install(TASK, { entry: "notes@acme", digest: update.digest }, { board: "session" });
  const after = YAML.parse(written[1]!.files["instance.yaml"]!).modules.find((m: any) => m.id === "notes@acme");
  assert.equal(after.sha, v2);
  assert.notEqual(after.inputs.web, entry.inputs.web);
  assert.equal(after.inputs.worker, entry.inputs.worker);
});

test("a retry of an install whose config commit landed but whose module never came up names the state, and commits nothing", async () => {
  // The half-landed state a failed install leaves: instance.yaml at main already lists the module, but the compiled catalog (the
  // last apply) still has it off. A module with nothing left to write (`b` declares no settings) would re-plan the same text, so
  // the code host refuses an empty commit (`files: instance config paths, each a text or null`). The plan refuses first, naming
  // the module and the state.
  const { sc, inst, written } = setup();
  const y = YAML.parse(readFileSync(join(inst, "instance.yaml"), "utf8"));
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ ...y, modules: [...y.modules, "b"] }));
  await assert.rejects(
    sc.libraryPlan("b"),
    (e: any) => e.status === 422 && /b is already listed in instance\.yaml modules:/.test(e.message) && /last apply did not bring it up/.test(e.message) && /--force/.test(e.message) && !/files: instance config paths/.test(e.message),
  );
  assert.equal(written.length, 0, "nothing was committed: no empty map reached the code host");
});

test("a retry that carries the required setting the stranded install lacked writes it, instead of refusing as already listed", async () => {
  // The half-landed state can also be a listed module with a required setting missing: the apply refuses, so the catalog keeps it
  // off. The retry's settings are the repair, so it must plan them (a real commit), not stop at "already listed" or fall through to
  // an empty map.
  const { sc, inst, written } = setup();
  const y = YAML.parse(readFileSync(join(inst, "instance.yaml"), "utf8"));
  writeFileSync(join(inst, "instance.yaml"), YAML.stringify({ ...y, modules: [...y.modules, "digest"] }));
  // The dialog's first, bare read still names the fields to fill: the stranded state doesn't hide the repair's inputs.
  const bare = (await sc.libraryPlan("digest")) as any;
  assert.deepEqual([bare.needsSettings, bare.settingsNeeded.map((x: any) => x.key)], [true, ["digest_project", "digest_days"]]);
  const plan = (await sc.libraryPlan("digest", { digest_project: "WOR", digest_days: 2 })) as any;
  assert.deepEqual(plan.settingsNeeded.map((x: any) => x.key), ["digest_project", "digest_days"]);
  await sc.install(TASK, { entry: "digest", digest: plan.digest, settings: { digest_project: "WOR", digest_days: 2 } }, { board: "session" });
  assert.equal(written.length, 1, "a real change was committed");
  assert.deepEqual(YAML.parse(written[0]!.files["instance.yaml"]!).settings.digest_project, "WOR");
  assert.deepEqual(YAML.parse(written[0]!.files["instance.yaml"]!).modules, ["core", "digest"]);
});

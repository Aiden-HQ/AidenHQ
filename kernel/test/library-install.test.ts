// The Library's install (settings-change.ts libraryPlan / install): the plan is a real compile of the instance with the
// install written in, listing a recipe's declared tools as its run gets them; the owner's install is refused (409) when what
// it would install moved since his dialog read the plan, and otherwise written on that base and filed as his own save.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile } from "../../scripts/modules.ts";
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

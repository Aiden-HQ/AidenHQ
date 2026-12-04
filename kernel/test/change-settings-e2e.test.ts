// The chief of staff's change_settings: any change the owner's Save takes, through the tasks connection to the kernel, checked
// by the owner's own rule, written on Aiden's task by the code host and filed with Aiden as requester. The planner tiers it like
// any agent's change: the AI reviewer's, and the owner's card for what only he grants. Another agent is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { TASKS, rig } from "./self-change-rig.ts";
import { testGit as git } from "./git.ts";

test("Aiden files the owner's kinds on his own task, tiered on their merits; an owner-held setting goes to the owner; another agent is refused", async (t) => {
  const { dir, bare, k, call, applies } = await rig(t);
  // The live compiled config and catalog the owner's path checks a change against.
  writeFileSync(join(dir, "config", "paperclip.yaml"), YAML.stringify({ agents: { "chief-of-staff": { module: "chief-of-staff" } }, skills: { "library.brand": {} } }));
  writeFileSync(join(dir, "config", "modules.json"), JSON.stringify([
    { name: "kernel", enabled: true, settings: { spend_day_usd: { default: 50, min: 0, max: 100000, exclusiveMin: true, writers: ["owner"] } } },
    { name: "glean", enabled: true, chosen: true },
    { name: "code-review", enabled: true, chosen: true, settings: { code_review: { type: "object", writers: ["reviewer-manager"] } } },
  ]));
  const change = (who: string, changes: object[]) => call(who, "change_settings", { changes, why: "the owner asked on WOR-1" });

  const kit = await change("aiden", [{ kind: "all_skills", add: ["library.brand"] }]);
  assert.deepEqual([kit.status, kit.body.tier, kit.body.state], [200, 1, "review"], JSON.stringify(kit.body));
  const off = await change("aiden", [{ kind: "module", name: "glean", on: false }]);
  assert.deepEqual([off.status, off.body.tier, off.body.state], [200, 1, "review"], JSON.stringify(off.body));
  const recs = applies();
  assert.deepEqual(recs.map((r: any) => [r.requester.key, r.requester.task, r.tier, r.rule ?? null]), [["chief-of-staff", TASKS.aiden, 1, null], ["chief-of-staff", TASKS.aiden, 1, null]]);
  const at = (r: any) => YAML.parse(git(bare, "show", `${r.args.sha}:instance.yaml`));
  assert.deepEqual(at(recs.find((r: any) => r.id === kit.body.record)).overrides.all.skills.add, ["library.brand"]);
  assert.equal(at(recs.find((r: any) => r.id === off.body.record)).modules.includes("glean"), false);

  // What only the owner grants: the reviewer reads it, then the owner decides.
  const spend = await change("aiden", [{ kind: "setting", key: "spend_day_usd", value: 500 }]);
  assert.equal(spend.status, 200, JSON.stringify(spend.body));
  const held = applies().find((r: any) => r.id === spend.body.record);
  assert.deepEqual([held.tier, held.merit, held.rule, held.cap?.by, held.state], [1, 2, "owner-authority", "foreign-authority", "review"]);
  assert.ok(held.args.authority.includes("settings: changes spend_day_usd (owner)"));
  // The reviewer's yes is a note: the owner decides.
  const reviewed = await k.writes.review(held.id, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/model-a" }, request: {} });
  assert.equal(reviewed.record.state, "owner");

  // A setting its module lets only its own role change goes through that module's tool; another agent has no change_settings.
  assert.match(JSON.stringify(await change("aiden", [{ kind: "setting", key: "code_review", value: { repos: [] } }])), /code_review changes through code-review's own tool/);
  const chaser = await change("chaser", [{ kind: "all_skills", add: ["library.brand"] }]);
  assert.notEqual(chaser.status, 200);
  assert.match(JSON.stringify(chaser.body), /change_settings is the chief of staff's/);
  assert.equal(applies().length, 3);
});

test("the same unchanged change_settings twice on one task is one open card, not two, and writes no second commit branch", async (t) => {
  const { dir, call, applies, branches } = await rig(t);
  writeFileSync(join(dir, "config", "paperclip.yaml"), YAML.stringify({ agents: { "chief-of-staff": { module: "chief-of-staff" } }, skills: {} }));
  writeFileSync(join(dir, "config", "modules.json"), JSON.stringify([
    { name: "kernel", enabled: true, settings: { spend_day_usd: { default: 50, min: 0, max: 100000, exclusiveMin: true, writers: ["owner"] } } },
  ]));
  const changes = [{ kind: "setting", key: "spend_day_usd", value: 500 }];
  const first = await call("aiden", "change_settings", { changes, why: "the owner asked on WOR-1" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await call("aiden", "change_settings", { changes, why: "the owner asked on WOR-1" });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  // Not a refusal: the open card comes back, so the caller sees the one it already has.
  assert.equal(second.body.state, first.body.state);
  assert.equal(second.body.sha, first.body.sha);
  // The same card, returned: one record carrying the change's content key, and only one settings branch on the code host.
  assert.equal(second.body.record, first.body.record);
  assert.deepEqual(applies().map((r: any) => r.id), [first.body.record]);
  assert.ok(applies()[0].content, "the record carries the change's own content key");
  assert.equal(branches().length, 1);
  // A different content on the same task is its own card (the guard is on the change's own content, not the task).
  const other = await call("aiden", "change_settings", { changes: [{ kind: "setting", key: "spend_day_usd", value: 600 }], why: "the owner asked on WOR-1" });
  assert.notEqual(other.body.record, first.body.record);
  assert.equal(branches().length, 2);
});

test("a card whose base moved on is superseded and the unchanged change is filed again on the new main, so the retry can land", async (t) => {
  const { dir, bare, k, call, applies, branches } = await rig(t);
  writeFileSync(join(dir, "config", "paperclip.yaml"), YAML.stringify({ agents: { "chief-of-staff": { module: "chief-of-staff" } }, skills: {} }));
  writeFileSync(join(dir, "config", "modules.json"), JSON.stringify([
    { name: "kernel", enabled: true, settings: { spend_day_usd: { default: 50, min: 0, max: 100000, exclusiveMin: true, writers: ["owner"] } } },
  ]));
  const changes = [{ kind: "setting", key: "spend_day_usd", value: 500 }];
  const first = await call("aiden", "change_settings", { changes, why: "the owner asked on WOR-1" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const base = (applies()[0] as any).targets.base;
  assert.match(String(base), /^[0-9a-f]{40}$/, "the card records the main it was written on");
  // An unrelated commit lands on main while the card waits: the card's base is no longer main, so approving it could not land.
  const w = join(dir, "owner-edit");
  git(dir, "clone", "-q", bare, w);
  writeFileSync(join(w, "notes.md"), "owner notes\n");
  git(w, "add", "-A");
  git(w, "commit", "-qm", "an owner's edit");
  git(w, "push", "-q", "origin", "HEAD:main");
  const second = await call("aiden", "change_settings", { changes, why: "the owner asked on WOR-1" });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  // Not the unlandable card: a new one on the main this call read, and the old one closed, never left waiting.
  assert.notEqual(second.body.record, first.body.record);
  assert.notEqual(second.body.sha, first.body.sha);
  assert.equal(k.records.get(first.body.record).state, "cancelled");
  const filed = applies().find((r: any) => r.id === second.body.record);
  assert.equal((filed as any).targets.base, git(bare, "rev-parse", "main"));
  assert.notEqual(branches().length, 0);
});

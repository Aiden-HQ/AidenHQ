// V2: an agent changes itself. A job's tool call (the tasks module's self_change and memory_note, here a stand-in module server)
// reaches the kernel with its in-flight assertion; memory is written at once and is the next job's fenced section; a self
// change is checked at the instance main the kernel fetched (compiled there before and after with the real product), written on
// that base by codehost-local and filed as the one Tier 1 kernel.apply with the job as requester. Every refusal comes before
// a branch is written. (The chat lane's hand-off to the agent's own job is lane-caller.test.ts.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { planFiles } from "../src/settings-change.ts";
import { kernel } from "./helpers.ts";
import { RC, COS, rig } from "./self-change-rig.ts";

// Each refusal is a full self-change: a fetch, two compiles and a plan, about a quarter second; the list is long enough that
// the 5 s default is close, so it gets its own ceiling (the e2e test's reason).
test("V2: every self-change refusal comes before any branch; the live grants row decides", { timeout: 60_000 }, async (t) => {
  const { k, call, branches, applies, self } = await rig(t);
  const skillText = "---\nname: nudge\ndescription: How to nudge a reviewer kindly.\n---\n\nAsk once, with the PR link.\n";
  const n0 = applies().length;
  // Refusals: each before any branch is written.
  const before = branches();
  const refused = async (who: string, changes: object[], why: RegExp, tool = "self_change") => {
    const r = await call(who, tool, { changes, why: "x" });
    assert.ok(r.status >= 400, `${JSON.stringify(changes)} was accepted`);
    assert.match(r.body.error.message, why);
  };
  await refused("chaser", [{ kind: "rules", agent: "daily", text: "# Daily\n\nYou write nothing.\n" }], /review-chaser changes only itself/);
  await refused("chaser", [{ kind: "skills", agent: "chief-of-staff", remove: ["tasks.delegate-work"] }], /review-chaser changes only itself/);
  await refused("chaser", [{ kind: "routine_def", key: "sweep", routine: { title: "Mine", description: "Sweep, then close this task.", schedules: [{ schedule: "every day at 10am", label: "x" }] } }], /routine review-chaser-sweep belongs to chief-of-staff/);
  await refused("daily", [{ kind: "routine_def", key: "brief", routine: { title: "Mine", description: "Brief, then close this task.", schedules: [{ schedule: "every day at 10am", label: "x" }] } }], /routine key daily-brief is a product routine/);
  // A key with `_` is the seed compile's own shape (an "Improve <name>" routine): it joins the same way and another agent's routine stays theirs.
  await refused("chaser", [{ kind: "routine_def", key: "held_key", routine: { title: "Mine", description: "Read it, then close this task.", schedules: [{ schedule: "every day at 10am", label: "x" }] } }], /routine review-chaser-held_key belongs to chief-of-staff/);
  // The 40-character cap stays: a 41-character key is refused before any branch.
  await refused("chaser", [{ kind: "routine_def", key: "a".repeat(41), routine: { title: "Long", description: "Read it, then close this task.", schedules: [{ schedule: "every day at 10am", label: "x" }] } }], /isn't a routine key/);
  // A `_`-keyed routine another agent holds in a local module stays that agent's: the entry's `agent` (daily) decides, so chaser is refused.
  await refused("chaser", [{ kind: "routine_def", key: "held_local", routine: { title: "Mine", description: "Read it, then close this task.", schedules: [{ schedule: "every day at 10am", label: "x" }] } }], /routine review-chaser-held_local belongs to daily/);
  // A dormant declaration (`when` names a module not run, so the compile leaves it out) is still daily's: chaser may not take it.
  await refused("chaser", [{ kind: "routine_def", key: "dormant", routine: { title: "Mine", description: "Read it, then close this task.", schedules: [{ schedule: "every day at 10am", label: "x" }] } }], /routine review-chaser-dormant belongs to daily/);
  await refused("chaser", [{ kind: "profile", text: "# Owner\n" }], /only kernel.fleet-admin \(Aiden\) changes the owner profile: ask Aiden/);
  await refused("chaser", [{ kind: "rules", agent: "review-chaser", text: "---\nname: Review Chaser\n---\n# Review Chaser\n" }], /a handbook has no frontmatter/);
  // A rules change replaces the whole handbook: a section-only payload is refused at the instance main, before any branch.
  await refused("chaser", [{ kind: "rules", agent: "review-chaser", text: "# Review Chaser\n" }], /under half your current handbook's \d+ characters: a rules change sends the whole file with the one line changed, never only the new section/);
  await refused("chaser", [{ kind: "skill", name: "nudge2", text: "---\nname: other\ndescription: x\n---\n" }], /it doesn't compile: .*SKILL.md name must be its folder name/);
  await refused("chaser", [{ kind: "routine_def", key: "often", routine: { title: "Often", description: "Check, then close this task.", schedules: [{ schedule: "every 5 minutes", label: "x" }] } }], /it doesn't compile: .*at most every 15 minutes/);
  // The same change through a tool that isn't self_change is the setting path: refused.
  await refused("chaser", [{ kind: "rules", agent: "review-chaser", text: "# Review Chaser\n" }], /tasks files settings changes only for agents holding a role/, "task_get");
  // Roles are the live grants row's: Aiden's row loses fleet-admin after its job started, and its profile change is refused.
  const g = JSON.parse(readFileSync(k.grantsFile, "utf8"));
  g.agents[COS].roles = [];
  writeFileSync(k.grantsFile, JSON.stringify(g));
  await refused("aiden", [{ kind: "profile", text: "# Owner\n" }], /only kernel.fleet-admin \(Aiden\) changes the owner profile/);
  // An untrusted agent's row: refused, whatever its grants say.
  g.agents[RC].isolation = "untrusted";
  writeFileSync(k.grantsFile, JSON.stringify(g));
  await refused("chaser", [{ kind: "rules", agent: "review-chaser", text: "# Review Chaser\n\nYou chase reviews, twice a week.\n" }], /an untrusted agent changes no settings/);
  delete g.agents[RC].isolation;
  writeFileSync(k.grantsFile, JSON.stringify(g));
  // A run of an event routine read outside text: its self_change is refused before any branch, even with no range bound
  // yet (the job's routine reads the event log); the same agent's run of a plain routine is not refused for it.
  k.records.db.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, routine TEXT)");
  k.records.db.prepare("INSERT OR REPLACE INTO jobs (id, routine) VALUES ('job-chaser', 'review-chaser-watch')").run();
  g.routine_events = { "r-watch": { key: "review-chaser-watch", agent: RC, live: true, selector: { connection: "github", resource: ["acme/widgets"], kind: ["issues.opened"] } } };
  writeFileSync(k.grantsFile, JSON.stringify(g));
  await refused("chaser", [{ kind: "rules", agent: "review-chaser", text: "# Review Chaser\n\nYou chase reviews, twice a week.\n" }], /a run fired by events changes no settings/);
  assert.deepEqual(branches(), before);
  assert.equal(applies().length, n0);
  g.routine_events = {};
  writeFileSync(k.grantsFile, JSON.stringify(g));
  const plain = await self("chaser", [{ kind: "rules", agent: "review-chaser", text: "# Review Chaser\n\nYou chase reviews, twice a week.\n" }]);
  assert.deepEqual([plain.status, plain.body.tier], [200, 1]);
  assert.equal(applies().length, n0 + 1);
  k.records.db.prepare("DELETE FROM jobs WHERE id = 'job-chaser'").run();
  assert.equal(applies().length, n0 + 1);
  // A fresh install has no library module: the first skill writes its module.yaml too.
  const fresh = planFiles([{ kind: "skill", name: "nudge", text: skillText }], { read: () => undefined, localOf: () => undefined, teamOf: () => undefined, moduleHandbook: () => undefined, bundle: [] });
  assert.deepEqual([...fresh.keys()].sort(), ["modules/library/module.yaml", "modules/library/skills/nudge/SKILL.md"]);
  assert.equal(fresh.get("modules/library/module.yaml"), "name: library\ndescription: The agents' own skills and routines.\n");
});

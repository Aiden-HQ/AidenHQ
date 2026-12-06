// kernel.apply (apply.ts): what may land, and the executor end to end through the write records: land, queue the apply
// once, follow it to the generation that applied the commit, and carry on after the restart the apply itself causes without
// ever launching it again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createApply, readDigest } from "../src/apply.ts";
import { providerRemovalRefusal } from "../src/apply-tier.ts";
import { SETTINGS_PATHS, strayFiles } from "../sdk/src/instance-paths.ts";
import { openRecords } from "../src/records.ts";
import { createWrites } from "../src/writes.ts";

test("apply lands instance config and a local module's files; build output, hidden files and other trees never", () => {
  assert.deepEqual(strayFiles(["instance.yaml", "apps.yaml", "owner/profile.md", "agents/chief-of-staff.md", "agents/chief-of-staff/AGENTS.md", "modules/review-chaser/module.yaml", "modules/review-chaser/agents/review-chaser/AGENTS.md", "modules/library/skills/triage-notes/SKILL.md", "modules/library/skills/triage-notes/references/detail.md"]), []);
  assert.deepEqual(strayFiles(["modules/echo/service/src/main.ts", "modules/echo/service/bun.lock", "modules/echo/service/Dockerfile", "modules/echo/service/.dockerignore", "modules/x/skills/s/run.sh"]), []);
  const out = ["agents/x/agent.yaml", "agents/x/memory.md", "ops/apply-config.sh", "agents/x/evil.md", "agents/x/y/AGENTS.md", "modules/X/module.yaml", "modules/echo/service/node_modules/x.js", "modules/echo/dist/a.js", "modules/echo/.env", "modules/echo/../x", "scripts/x.ts"];
  assert.deepEqual(strayFiles(out), out);
});
test("the settings writer still takes only config paths", () => {
  assert.ok(!SETTINGS_PATHS.test("modules/echo/service/src/main.ts"));
  assert.ok(SETTINGS_PATHS.test("modules/echo/module.yaml"));
});
const SHA = "d".repeat(40);
const until = async (fn) => { for (let i = 0; i < 300 && !(await fn()); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(await fn()); };
/** This host as the executor sees it: the code host, systemd, the generations file and the instance's history, all fakes that count. */
const READ = (files = ["instance.yaml"]) => ({ files, texts: { base: { "instance.yaml": "product: x\n" }, head: { "instance.yaml": "product: y\n" } }, diff: "" });
function fakeHost({ files = ["instance.yaml"] } = {}) {
  const h = {
    launches: [], lands: [], units: {}, gens: [{ n: 1, instance: "e".repeat(40), health: "good" }], hang: false,
    // commit → the commits it contains besides itself.
    history: {},
    read: READ(files),
    codehost: { read: async () => h.read, land: async (s) => (h.lands.push(s), { landed: s.sha }) },
    launch: async (u) => { h.launches.push(u); h.units[u] = { loaded: true, active: "active", sub: "running", result: "success" }; },
    // A kernel that hangs here is one the apply has just restarted: it never sees the unit end.
    unit: (u) => (h.hang ? new Promise(() => {}) : Promise.resolve(h.units[u] ?? { loaded: false, active: "inactive", sub: "dead", result: "success" })),
    generations: () => h.gens, contains: async (sha, c) => c === sha || (h.history[c] ?? []).includes(sha), tail: async () => "apply-config: the health check failed",
  };
  return h;
}
/** One kernel process: its records on `db` and the writes lifecycle with kernel.apply executed natively (as after the switch). */
function kernel(db, h) {
  const records = openRecords(db);
  const applies = createApply({ db: records.db, ...h, pollMs: 5 });
  const notices = [];
  const writes = createWrites({
    records, registry: () => ({ "kernel.apply": { module: "kernel", floor: 1, tools: [] } }), connections: () => ({}), secret: () => "", resolver: {},
    onTask: { open: async () => true, notify: async (task, text) => void notices.push(text) }, replay: async () => ({ ok: false, text: "" }),
    native: { "kernel.apply": applies.execute }, peek: { "kernel.apply": applies.peek }, resume: ["kernel.apply"],
  });
  return { records, applies, writes, notices };
}
const claimed = (records, files = ["instance.yaml"]) => records.file({
  kind: "kernel.apply", module: "kernel", args: { repo: "acme/aidenhq-instance", branch: "fleet/edit", sha: SHA, files }, targets: { content: readDigest(READ(files)) }, executor: { module: "kernel" }, policy: "p",
  card: { sentence: "Apply.", changes: "", reads: "", cost: "", details: "" }, requester: { agent: "", key: "", name: "the runner", roles: [], kind: "runner" },
  task: "TASK-1", identifier: "ACME-1", tier: 1, state: "claimed",
});
const dbFile = () => join(mkdtempSync(join(tmpdir(), "apply-")), "kernel.db");

test("an apply lands its commit from the task's workspace, queues its apply once and is done when a generation applies it", async () => {
  const h = fakeHost();
  const k = kernel(dbFile(), h);
  const r = claimed(k.records);
  const done = k.applies.execute(r);
  await until(() => h.launches.length === 1);
  h.gens.push({ n: 2, instance: SHA, health: "good" });
  delete h.units[h.launches[0]];
  const o = await done;
  assert.equal(o.ok, true, o.text);
  assert.deepEqual(h.lands, [{ repo: "acme/aidenhq-instance", branch: "fleet/edit", sha: SHA, workspace: "ACME-1", official: { from: null, to: null } }]);
  assert.deepEqual(h.launches, [`aidenhq-apply-${r.id}`]);
  // A commit that no longer changes the approved files lands nothing.
  const h2 = fakeHost({ files: ["instance.yaml", "ops/apply-config.sh"] });
  const k2 = kernel(dbFile(), h2);
  assert.match((await k2.applies.execute(claimed(k2.records))).text, /no longer changes the files that were approved/);
  assert.deepEqual([h2.lands.length, h2.launches.length], [0, 0]);
  // Nor does one whose content moved under the same files (the workspace rewrote what the sha resolves to, say): the land
  // re-reads the commit and lands only exactly what was reviewed.
  const h3 = fakeHost();
  h3.read = { ...READ(), texts: { base: { "instance.yaml": "product: x\n" }, head: { "instance.yaml": "product: z\n" } }, diff: "-product: x\n+product: z\n" };
  const k3 = kernel(dbFile(), h3);
  assert.match((await k3.applies.execute(claimed(k3.records))).text, /no longer exactly what was approved/);
  assert.deepEqual([h3.lands.length, h3.launches.length], [0, 0]);
});

test("an apply that would turn off the now-active provider's module is refused at the apply boundary, not landed", async () => {
  // The owner switched to a provider after this module-removal commit was approved: the same rule the settings write checked
  // is read again here, against the live provider, so the kernel never restarts without an adapter (503 no_provider).
  const h = fakeHost();
  // No generation contains this commit, so a land that went through would wait on its unit; the guard is what stops it first.
  h.gens = [];
  h.history = {};
  const removal = { files: ["instance.yaml"], texts: { base: { "instance.yaml": "modules: [core, models-chatgpt]\n" }, head: { "instance.yaml": "modules: [core]\nmodules_removed: [models-chatgpt]\n" } }, diff: "-models-chatgpt\n" };
  h.read = removal;
  const k = kernel(dbFile(), h);
  const applies = createApply({ db: k.records.db, ...h, pollMs: 5, providerRefusal: (headText) => (String(headText).includes("modules_removed: [models-chatgpt]") ? "models-chatgpt provides the active model provider (chatgpt): switch providers first (Settings, Model), then turn it off" : undefined) });
  // The record was approved over exactly this commit (its content digest), so the guard, not the digest, is what stops it.
  const r = k.records.file({
    kind: "kernel.apply", module: "kernel", args: { repo: "acme/aidenhq-instance", branch: "fleet/edit", sha: SHA, files: ["instance.yaml"] }, targets: { content: readDigest(removal) }, executor: { module: "kernel" }, policy: "p",
    card: { sentence: "Apply.", changes: "", reads: "", cost: "", details: "" }, requester: { agent: "", key: "", name: "the runner", roles: [], kind: "runner" },
    task: "TASK-1", identifier: "ACME-1", tier: 1, state: "claimed",
  });
  const o = await applies.execute(r);
  assert.equal(o.ok, false);
  assert.match(o.text, /Not applied: models-chatgpt provides the active model provider \(chatgpt\)/);
  assert.deepEqual([h.lands.length, h.launches.length], [0, 0], "nothing landed, nothing applied");
});

test("an unrelated apply on an instance whose active provider is a bundle member still lands", async () => {
  // models-openrouter comes from the default bundle: it is enabled in memory and never listed in instance.yaml modules:, so a
  // head that doesn't list it is not a removal. The live rule is the real one here, not a stand-in.
  const h = fakeHost();
  const change = { files: ["instance.yaml"], texts: { base: { "instance.yaml": "modules: [core]\nsettings: { timezone: Dubai }\n" }, head: { "instance.yaml": "modules: [core]\nsettings: { timezone: UTC }\n" } }, diff: "-timezone: Dubai\n+timezone: UTC\n" };
  h.read = change;
  const k = kernel(dbFile(), h);
  const applies = createApply({ db: k.records.db, ...h, pollMs: 5, providerRefusal: (head, base) => providerRemovalRefusal(head, base, "openrouter", "models-openrouter") });
  const r = k.records.file({
    kind: "kernel.apply", module: "kernel", args: { repo: "acme/aidenhq-instance", branch: "fleet/edit", sha: SHA, files: ["instance.yaml"] }, targets: { content: readDigest(change) }, executor: { module: "kernel" }, policy: "p",
    card: { sentence: "Apply.", changes: "", reads: "", cost: "", details: "" }, requester: { agent: "", key: "", name: "the runner", roles: [], kind: "runner" },
    task: "TASK-1", identifier: "ACME-1", tier: 1, state: "claimed",
  });
  const done = applies.execute(r);
  await until(() => h.launches.length === 1);
  h.gens.push({ n: 2, instance: SHA, health: "good" });
  delete h.units[h.launches[0]];
  const o = await done;
  assert.equal(o.ok, true, `the unrelated change lands: ${o.text ?? ""}`);
  assert.equal(h.lands.length, 1);
});

test("a crash between launching the unit and recording its outcome never starts a second apply", async () => {
  const db = dbFile();
  const h = fakeHost();
  h.hang = true;
  const a = kernel(db, h);
  const r = claimed(a.records);
  void a.applies.execute(r); // the apply restarts this kernel right after systemd-run returns
  await until(() => h.launches.length === 1);
  // The next kernel: the unit is still running, then ends well. Its start's reconcile follows the record, never launches it.
  h.hang = false;
  const b = kernel(db, h);
  await b.writes.reconcile();
  await new Promise((ok) => setTimeout(ok, 30));
  assert.equal(b.records.get(r.id).state, "claimed", "still running: followed, not settled");
  h.gens.push({ n: 2, instance: SHA, health: "good" });
  delete h.units[h.launches[0]];
  await until(() => b.records.get(r.id).state === "done");
  assert.equal(h.launches.length, 1);
  assert.equal(h.lands.length, 1);
  // A kernel that died after writing the launch intent but before systemd started anything: the unit is unknown to systemd
  // and no generation applied the commit, so it fails, and nothing launches it again.
  const db2 = dbFile();
  const h2 = fakeHost();
  h2.launch = async () => new Promise(() => {});
  const c = kernel(db2, h2);
  const r2 = claimed(c.records);
  void c.applies.execute(r2);
  await until(() => c.records.db.prepare("SELECT unit FROM applies WHERE record = ?").get(r2.id)?.unit);
  const h3 = fakeHost();
  const d = kernel(db2, h3);
  await d.writes.reconcile();
  await until(() => d.records.get(r2.id).state === "failed");
  assert.match(d.records.get(r2.id).outcome.text, /no apply applied it.*not started again/s);
  assert.equal(h3.launches.length, 0);
});

test("a cutover freeze follows an interrupted apply read-only: running stays claimed, ended settles, never launched again", async () => {
  const db = dbFile();
  const h = fakeHost();
  h.hang = true;
  const a = kernel(db, h);
  const r = claimed(a.records);
  void a.applies.execute(r);
  await until(() => h.launches.length === 1);
  const frozen = new Date(Date.now() + 60_000).toISOString();
  h.hang = false;
  const b = kernel(db, h);
  assert.deepEqual(await b.writes.reconcile(undefined, frozen, true), []);
  assert.equal(b.records.get(r.id).state, "claimed", "its unit still runs: the drain waits for it");
  h.gens.push({ n: 2, instance: SHA, health: "good" });
  delete h.units[h.launches[0]];
  assert.deepEqual(await b.writes.reconcile(undefined, frozen, true), []);
  assert.equal(b.records.get(r.id).state, "done");
  assert.equal(h.launches.length, 1);
  // systemd unreadable: still waited on, until it has been unreadable for the whole window since its first failed read.
  const d = claimed(b.records);
  const hd = fakeHost();
  hd.hang = true;
  const e = kernel(db, hd);
  void e.applies.execute(d);
  await until(() => hd.launches.length === 1);
  const unread = { ...hd, unit: () => Promise.reject(new Error("busy")), launch: hd.launch };
  const f = createApply({ db: b.records.db, ...unread, pollMs: 5, unitWaitMs: 40 });
  assert.equal(await f.peek(b.records.get(d.id)), "running");
  await new Promise((ok) => setTimeout(ok, 60));
  assert.equal(await f.peek(b.records.get(d.id)), undefined, "unreadable past the window: unknown, not launched");
  assert.equal(hd.launches.length, 1);
  b.records.close(d.id, "cancelled", "test");
  // A claim nothing was launched for settles as unknown, never run: the drain can finish.
  const c = claimed(b.records);
  assert.deepEqual(await b.writes.reconcile(undefined, frozen, true), [`${c.id} kernel.apply unknown`]);
  assert.equal(b.records.get(c.id).state, "unknown");
  assert.equal(h.launches.length, 1);
});

test("an apply is done by the first good generation whose instance contains its commit, never by an auto-revert's", async () => {
  // Main has moved past the approved commit since (a newer commit on top, F): the commit has landed, the apply is queued, and
  // whichever apply runs main first applies it.
  const F = "f".repeat(40), R = "a".repeat(40);
  const h = fakeHost();
  h.codehost.read = async () => ({ files: [], texts: { base: {}, head: {} }, diff: "", base: SHA, main: F });
  h.history = { [F]: [SHA], [R]: [SHA] };
  h.gens.push({ n: 2, instance: "b".repeat(40), health: "good" }); // an apply of a main from before the commit
  const records = openRecords(dbFile());
  const done = createApply({ db: records.db, ...h, pollMs: 5 }).execute(claimed(records));
  await until(() => h.launches.length === 1);
  assert.equal(h.lands.length, 0, "already on main: nothing to land");
  // An apply queued earlier runs F and fails; its auto-revert (built on F, so containing the commit too) is good. Neither
  // is this record's outcome while its own apply is still queued.
  h.gens.push({ n: 3, instance: F, health: "failed", reason: "the kernel is down" }, { n: 4, instance: R, health: "good", revert_of: 3 });
  await new Promise((ok) => setTimeout(ok, 30));
  let settled = false;
  void done.then(() => (settled = true));
  await new Promise((ok) => setTimeout(ok, 30));
  assert.equal(settled, false, "a failed generation and a revert don't settle a record whose apply is still queued");
  // Its own apply (or any later one) runs main and is good.
  h.gens.push({ n: 5, instance: F, health: "good" });
  const o = await done;
  assert.equal(o.ok, true, o.text);
  assert.match(o.text, /generation 5 runs the instance's main at `fffffffff`, which contains `ddddddddd`/);
  assert.equal(h.launches.length, 1);
  // Found already on main and already applied (its land's answer was lost, and a queued apply ran main meanwhile): that
  // generation is the outcome, though it came before this record recorded the landing (its own apply adds none).
  const h2 = fakeHost();
  h2.codehost.read = async () => ({ files: [], texts: { base: {}, head: {} }, diff: "", base: SHA, main: F });
  h2.history = { [F]: [SHA] };
  h2.gens.push({ n: 2, instance: F, health: "good" });
  const r2 = openRecords(dbFile());
  const o2 = await createApply({ db: r2.db, ...h2, pollMs: 5 }).execute(claimed(r2));
  assert.equal(o2.ok, true, o2.text);
  assert.match(o2.text, /generation 2 runs/);
});

test("a failed apply marks the record failed, though the auto-revert left the host healthy", async () => {
  for (const reboot of [false, true]) {
    const db = dbFile();
    const h = fakeHost();
    h.hang = true;
    const a = kernel(db, h);
    const r = claimed(a.records);
    void a.applies.execute(r);
    await until(() => h.launches.length === 1);
    // Generation 2 applied this commit and failed its health check; the auto-revert (3) re-applied the last known good.
    h.gens.push({ n: 2, instance: SHA, health: "failed", reason: "the kernel is down", log: "/state/apply-2.log" }, { n: 3, instance: "e".repeat(40), health: "good", revert_of: 2, lkg: 1 });
    h.units[h.launches[0]] = reboot ? undefined : { loaded: true, active: "failed", sub: "failed", result: "exit-code" };
    h.hang = false;
    const b = kernel(db, h);
    await b.writes.reconcile();
    await until(() => b.records.get(r.id).state === "failed");
    assert.match(b.records.get(r.id).outcome.text, /the apply failed.*generation 2: failed, the kernel is down; log \/state\/apply-2\.log/s, reboot ? "after a reboot: read from the generations" : "from the unit");
    assert.equal(h.launches.length, 1);
    assert.match(b.notices.join("\n"), /\*\*Failed\*\*/);
  }
});

// `node apply.ts setting <instance.yaml> <key>` is ops/apply-config-work.sh's reader for settings.exposure on a revert. It
// must see the value as the compiler does (YAML), so a four-space setting, a quoted one and a trailing comment all read the
// same, and anything that is not a scalar reads as nothing. A two-space grep missed the four-space form and the revert
// then wrote .env to a mode the instance did not name, which compile refused.
test("apply.ts setting reads one settings key as YAML, whatever the indent or quoting", () => {
  const d = mkdtempSync(join(tmpdir(), "setting-"));
  const read = (yaml: string, key = "exposure") => {
    writeFileSync(join(d, "instance.yaml"), yaml);
    return execFileSync("node", [join(dirname(new URL(import.meta.url).pathname), "../src/apply.ts"), "setting", join(d, "instance.yaml"), key], { encoding: "utf8" });
  };
  assert.equal(read("settings:\n  exposure: public\n"), "public");
  assert.equal(read("settings:\n    exposure: local\n"), "local", "four-space indentation");
  assert.equal(read("settings:\n  exposure: 'public'\n"), "public", "single quotes are YAML, not part of the value");
  assert.equal(read('settings:\n  exposure: "cloudflare"\n'), "cloudflare");
  assert.equal(read("settings:\n  exposure: public # the host's mode\n"), "public", "a trailing comment");
  assert.equal(read("settings:\n  exposure: local\nother: 1\n", "missing"), "", "an absent key is nothing");
  assert.equal(read("settings:\n  edge: { tunnel_id: x }\n", "edge"), "", "an object is not a scalar setting");
});
